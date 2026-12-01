'use strict';

const { assertNonNegativeInteger, assertText } = require('./bytes.cjs');

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * 授权、撤销与交付台账。
 *
 * 时间语义（分钟，左闭右开区间）：
 * - 授权在 [0, until) 内有效，到达 until 即失效；
 * - 撤销/收回从 at 开始生效，at 及以后不再可领；
 * - 交付来件按其发生分钟、按当时策略判定；有效交付进入台账，之后不再回滚。
 * - 未在发生当时成立的来件（例如撤权后仍声称交付）记为无效，不占额度。
 *
 * 授权可带 purpose（读取目的），导出时作为独立字段随包给出，
 * 接收方按自己的预期目的核对；不按目的解释导出材料不算获准读取。
 */
class Policy {
  /**
   * @param {{grants?: any[], receipts?: any[], denials?: any[], withdrawals?: any[]}} input
   */
  constructor(input = {}) {
    /** @type {Map<string, any>} */
    this.grants = new Map();
    /** @type {Array<{volume: string, page: number, scope: string}>} */
    this.denials = [];
    /** @type {Array<{volume: string, page: number, at: number, by: string|null}>} */
    this.withdrawals = [];
    /** @type {any[]} */
    this.receipts = [];
    /** @type {Map<string, number>} 运行时整授权撤销，不写回登记资料 */
    this.revocations = new Map();
    /** @type {Map<string, Array<{recipient: string, page: number, at: number, source: string}>>} */
    this.delivered = new Map();
    /** @type {Array<{grant: string, volume: string, recipient: string, pages: number[], at: number, package_id: string}>} */
    this.packageLog = [];
    /** @type {Array<{receipt: string, volume: string, recipient: string, page: number, at: number, ok: boolean, reason: string|null, grant: string|null}>} */
    this.claimLog = [];

    for (const grant of input.grants ?? []) this.addGrant(grant);
    for (const denial of input.denials ?? []) this.addDenial(denial);
    for (const withdrawal of input.withdrawals ?? []) this.addWithdrawal(withdrawal);
    for (const receipt of input.receipts ?? []) this.addReceipt(receipt);
  }

  /** @param {any} grant */
  addGrant(grant) {
    assertText(grant?.id, '授权编号');
    assertText(grant?.volume, '授权卷');
    assertText(grant?.audience, '授权对象');
    if (!Array.isArray(grant.pages)) throw new Error(`授权 ${grant.id} 必须给出 pages`);
    const pages = [...new Set(grant.pages)];
    for (const page of pages) assertNonNegativeInteger(page, `授权 ${grant.id} 的页号`);
    assertNonNegativeInteger(grant.until, `授权 ${grant.id} 的到期分钟`);
    if (grant.media_budget_bytes !== undefined) {
      assertNonNegativeInteger(grant.media_budget_bytes, `授权 ${grant.id} 的媒体预算`);
    }
    if (grant.version !== undefined) assertText(grant.version, `授权 ${grant.id} 的快照`);
    if (grant.purpose !== undefined && grant.purpose !== null) {
      assertText(grant.purpose, `授权 ${grant.id} 的读取目的`);
    }
    if (this.grants.has(grant.id)) throw new Error(`授权 ${grant.id} 重复`);
    this.grants.set(grant.id, {
      ...grant,
      pages: pages.sort((a, b) => a - b),
      version: grant.version ?? null,
      purpose: grant.purpose ?? null,
    });
    return this.grants.get(grant.id);
  }

  /** `{volume, page, scope}`：该页对该范围永久不予授权。 */
  addDenial(record) {
    assertText(record?.volume, '拒绝记录卷');
    assertNonNegativeInteger(record?.page, '拒绝记录页号');
    assertText(record?.scope, '拒绝记录范围');
    this.denials.push({ volume: record.volume, page: record.page, scope: record.scope });
  }

  /** `{volume, page, at}`：从 at 起收回该页。 */
  addWithdrawal(record) {
    assertText(record?.volume, '收回记录卷');
    assertNonNegativeInteger(record?.page, '收回记录页号');
    assertNonNegativeInteger(record?.at, '收回记录时间');
    this.withdrawals.push({
      volume: record.volume,
      page: record.page,
      at: record.at,
      by: typeof record.by === 'string' ? record.by : null,
    });
  }

  /**
   * 登记格式的交付来件：`{volume, recipient, pages, at}`。
   * 只作为“声称交付”的输入；是否成立由回放时逐页判定。
   */
  addReceipt(record) {
    if (record?.block !== undefined) return; // 块复用类来件不属于交付台账
    assertText(record?.volume, '交付来件卷');
    assertText(record?.recipient, '交付来件对象');
    if (!Array.isArray(record.pages)) throw new Error(`交付来件 ${record.id} 必须给出 pages`);
    for (const page of record.pages) assertNonNegativeInteger(page, '交付来件页号');
    assertNonNegativeInteger(record.at, '交付来件时间');
    this.receipts.push(record);
  }

  /** 批量识别 records/grants.json 的三种记录形状。 */
  static fromRecords({ grants = [], receipts = [] } = {}) {
    const policy = new Policy();
    for (const grant of grants) {
      if (hasOwn(grant, 'pages')) policy.addGrant(grant);
      else if (hasOwn(grant, 'scope')) policy.addDenial(grant);
      else if (hasOwn(grant, 'at')) policy.addWithdrawal(grant);
      else throw new Error(`无法识别的授权记录 ${grant?.id ?? '(无编号)'}`);
    }
    for (const receipt of receipts) policy.addReceipt(receipt);
    return policy;
  }

  /** @param {string} grantId */
  grant(grantId) {
    const grant = this.grants.get(grantId);
    if (!grant) throw new Error(`授权 ${grantId} 不存在`);
    return grant;
  }

  /** @param {string} grantId @param {number} at */
  isGrantRevoked(grantId, at) {
    this.grant(grantId);
    const revokedAt = this.revocations.get(grantId);
    return revokedAt !== undefined && at >= revokedAt;
  }

  /** 整条撤销授权，从 at 起不可再领取任何页。 */
  revokeGrant(grantId, at) {
    this.grant(grantId);
    assertNonNegativeInteger(at, '撤销时间');
    this.revocations.set(grantId, at);
    return { grant: grantId, revoked_at: at };
  }

  /** 收回单页，从 at 起不可再领取。 */
  withdrawPage(volume, page, at, by = null) {
    assertNonNegativeInteger(page, '收回页号');
    assertNonNegativeInteger(at, '收回时间');
    this.addWithdrawal({ volume, page, at, by });
    return { volume, page, at };
  }

  /** @param {string} volume @param {number} page */
  isDenied(volume, page) {
    return this.denials.find((item) => item.volume === volume && item.page === page) ?? null;
  }

  /** @param {string} volume @param {number} page @param {number} at */
  withdrawalAt(volume, page, at) {
    return this.withdrawals.find(
      (item) => item.volume === volume && item.page === page && at >= item.at,
    ) ?? null;
  }

  /**
   * 某授权在 at 时刻对该页的判定（是否仍可领取、是否已交付）。
   * @returns {{ok: boolean, reason: string|null}}
   */
  checkPage(grantId, page, at, { ignoreDelivered = false } = {}) {
    const grant = this.grant(grantId);
    if (!Number.isInteger(page) || !grant.pages.includes(page)) {
      return { ok: false, reason: 'not-in-grant' };
    }
    const revokedAt = this.revocations.get(grantId);
    if (revokedAt !== undefined && at >= revokedAt) return { ok: false, reason: 'grant-revoked' };
    if (at >= grant.until) return { ok: false, reason: 'grant-expired' };
    if (this.isDenied(grant.volume, page)) return { ok: false, reason: 'denied-page' };
    if (this.withdrawalAt(grant.volume, page, at)) return { ok: false, reason: 'page-withdrawn' };
    if (!ignoreDelivered && this.wasDelivered(grant.volume, grant.audience, page, at)) {
      return { ok: false, reason: 'already-delivered' };
    }
    return { ok: true, reason: null };
  }

  /**
   * 来件声称的“卷 + 收方 + 页”在 at 时刻是否能由某条面向该收方的授权覆盖。
   * @returns {{ok: boolean, reason: string|null, grant: string|null}}
   */
  checkClaim(volume, recipient, page, at) {
    const candidates = [...this.grants.values()].filter(
      (grant) => grant.volume === volume && grant.audience === recipient && grant.pages.includes(page),
    );
    for (const grant of candidates) {
      const decision = this.#checkAgainst(grant, page, at);
      if (decision.ok) return { ...decision, grant: grant.id };
    }
    let reason;
    if (this.isDenied(volume, page)) reason = 'denied-page';
    else if (this.withdrawalAt(volume, page, at)) reason = 'page-withdrawn';
    else if (candidates.length === 0) reason = 'not-in-grant';
    else {
      const expired = candidates.every((grant) => at >= grant.until);
      const revoked = candidates.every((grant) => {
        const revokedAt = this.revocations.get(grant.id);
        return revokedAt !== undefined && at >= revokedAt;
      });
      reason = expired ? 'grant-expired' : revoked ? 'grant-revoked' : 'outside-window';
    }
    return { ok: false, reason, grant: null };
  }

  #checkAgainst(grant, page, at) {
    const revokedAt = this.revocations.get(grant.id);
    if (revokedAt !== undefined && at >= revokedAt) return { ok: false, reason: 'grant-revoked' };
    if (at >= grant.until) return { ok: false, reason: 'grant-expired' };
    if (this.isDenied(grant.volume, page)) return { ok: false, reason: 'denied-page' };
    if (this.withdrawalAt(grant.volume, page, at)) return { ok: false, reason: 'page-withdrawn' };
    return { ok: true, reason: null };
  }

  /**
   * 该卷该页是否已有有效交付。
   * 指定 at 时只看 at 及之前的交付（交付分钟即生效，同一分钟不能再领）；
   * 不指定时看全部历史交付（用于审计与去重）。
   * @param {string} volume @param {string} recipient @param {number} page @param {number} [at]
   */
  wasDelivered(volume, recipient, page, at) {
    return (this.delivered.get(volume) ?? []).some(
      (item) => item.recipient === recipient && item.page === page
        && (at === undefined || item.at <= at),
    );
  }

  /** 工作区持久化用的纯数据表示。 */
  toJSON() {
    return {
      grants: [...this.grants.values()].map((grant) => ({ ...grant, pages: [...grant.pages] })),
      denials: this.denials.map((item) => ({ ...item })),
      withdrawals: this.withdrawals.map((item) => ({ ...item })),
      receipts: this.receipts.map((item) => ({ ...item })),
      revocations: [...this.revocations.entries()],
      delivered: [...this.delivered.entries()].map(([volume, entries]) => [
        volume, entries.map((entry) => ({ ...entry })),
      ]),
      package_log: this.packageLog.map((item) => ({ ...item, pages: [...item.pages] })),
      claim_log: this.claimLog.map((item) => ({ ...item })),
    };
  }

  /** 从 toJSON 的表示恢复；保留撤销、已交付与台账。 */
  static fromJSON(data) {
    const policy = new Policy();
    for (const grant of data.grants ?? []) {
      policy.grants.set(grant.id, { ...grant, pages: [...grant.pages] });
    }
    policy.denials = (data.denials ?? []).map((item) => ({ ...item }));
    policy.withdrawals = (data.withdrawals ?? []).map((item) => ({ ...item }));
    policy.receipts = (data.receipts ?? []).map((item) => ({ ...item }));
    policy.revocations = new Map(data.revocations ?? []);
    policy.delivered = new Map(
      (data.delivered ?? []).map(([volume, entries]) => [volume, entries.map((entry) => ({ ...entry }))]),
    );
    policy.packageLog = (data.package_log ?? []).map((item) => ({ ...item, pages: [...item.pages] }));
    policy.claimLog = (data.claim_log ?? []).map((item) => ({ ...item }));
    return policy;
  }

  /** 回放登记来件，建立“实际有效交付”台账；无效声称保留在 claimLog 中可查。 */
  replayReceipts() {
    this.delivered = new Map();
    this.claimLog = [];
    for (const receipt of this.receipts) {
      for (const page of receipt.pages) {
        const decision = this.checkClaim(receipt.volume, receipt.recipient, page, receipt.at);
        this.claimLog.push({
          receipt: receipt.id,
          volume: receipt.volume,
          recipient: receipt.recipient,
          page,
          at: receipt.at,
          ok: decision.ok,
          reason: decision.reason,
          grant: decision.grant,
        });
        if (!decision.ok) continue;
        this.#appendDelivered(receipt.volume, {
          recipient: receipt.recipient,
          page,
          at: receipt.at,
          source: `receipt:${receipt.id}`,
        });
      }
    }
    return this.claimLog;
  }

  /** 引擎实际发包后登记交付，防止同一页在后续包中重复交付给同一收方。 */
  recordDelivery({ grant, volume, recipient, pages, at, packageId, digests = {} }) {
    for (const page of pages) {
      if (this.wasDelivered(volume, recipient, page, at)) {
        throw new Error(`页 ${page} 已经交付给 ${recipient}`);
      }
      this.#appendDelivered(volume, {
        recipient,
        page,
        at,
        source: `package:${packageId}`,
        digest: digests[page] ?? null,
      });
    }
    this.packageLog.push({ grant, volume, recipient, pages: [...pages], at, package_id: packageId });
  }

  #appendDelivered(volume, entry) {
    const list = this.delivered.get(volume) ?? [];
    list.push(entry);
    this.delivered.set(volume, list);
  }

  /**
   * 某授权在 at 时刻仍可领取的页。
   * @param {string} grantId @param {number} at
   */
  exportablePages(grantId, at, { excludeDelivered = true } = {}) {
    const grant = this.grant(grantId);
    return grant.pages.filter((page) => this.checkPage(grantId, page, at, {
      ignoreDelivered: !excludeDelivered,
    }).ok);
  }

  /** @param {string} grantId */
  deliveredPages(grantId) {
    const grant = this.grant(grantId);
    return grant.pages.filter((page) => this.wasDelivered(grant.volume, grant.audience, page));
  }

  /** 面向接收方的授权范围副本：只含该授权自己的事实，不夹带别卷别版本。 */
  scopeFor(grantId, version) {
    const grant = this.grant(grantId);
    if (version.volume !== grant.volume) throw new Error('授权卷与快照卷不一致');
    if (grant.version === null) {
      // 授权若不指定快照，就只能用于当前最新且属主的快照；随包把选定的
      // 快照号固定下来，接收方据此核对，不能换成同卷其他版本。
      grant.version = version.id;
    }
    if (grant.version !== version.id) {
      throw new Error(`授权 ${grantId} 绑定快照 ${grant.version}，不能导出 ${version.id}`);
    }
    const digestByPage = new Map(version.pages.map((page) => [page.page, page]));
    return {
      grant: {
        id: grant.id,
        volume: grant.volume,
        audience: grant.audience,
        pages: [...grant.pages],
        until: grant.until,
        media_budget_bytes: grant.media_budget_bytes ?? null,
        purpose: grant.purpose,
      },
      version: {
        id: version.id,
        volume: version.volume,
        epoch: version.epoch,
        page_bytes: version.page_bytes,
        // 接收方用它核对收到的正文确实属于被授权快照，而不是源端临时拼凑。
        pages: grant.pages.map((page) => {
          const entry = digestByPage.get(page);
          return {
            page,
            state: !entry ? 'absent' : entry.kind === 'hole' ? 'hole' : 'data',
            digest: entry?.digest ?? null,
            length: entry?.kind === 'hole' ? 0 : entry?.length ?? 0,
          };
        }),
      },
      withdrawals: this.withdrawals
        .filter((item) => item.volume === grant.volume && grant.pages.includes(item.page))
        .map(({ page, at }) => ({ page, at })),
      denied: this.denials
        .filter((item) => item.volume === grant.volume && grant.pages.includes(item.page))
        .map(({ page, scope }) => ({ page, scope })),
    };
  }

  /**
   * 审计视图：已确认页、待补证页、排除页各自可查。
   * 以已保存版本为准逐页读取；底层块被释放或改写时该页进入待补证，
   * 既不算已确认，也绝不以零值代替。
   * @param {string} grantId
   * @param {import('./volume.cjs').SourceStore} store
   * @param {{versionId?: string, at?: number}} options
   */
  audit(grantId, store, { versionId, at } = {}) {
    const grant = this.grant(grantId);
    const version = versionId ? store.version(versionId) : store.latestVersion(grant.volume);
    if (!version) throw new Error(`卷 ${grant.volume} 没有已保存版本`);
    if (version.volume !== grant.volume) throw new Error('审计的快照与授权卷不一致');
    if (grant.version !== null && grant.version !== version.id) {
      throw new Error(`授权 ${grantId} 绑定快照 ${grant.version}，不能审计 ${version.id}`);
    }
    const now = at ?? Math.max(0, grant.until - 1);
    assertNonNegativeInteger(now, '审计时间');

    const rows = grant.pages.map((page) => {
      const decision = this.checkPage(grantId, page, now, { ignoreDelivered: true });
      const delivered = this.wasDelivered(grant.volume, grant.audience, page);
      const read = store.readVersionPage(version.id, page);
      let state;
      if (decision.reason === 'denied-page') state = 'denied';
      else if (decision.reason === 'page-withdrawn') state = 'withdrawn';
      else if (decision.reason === 'grant-expired' || decision.reason === 'grant-revoked') state = 'expired-or-revoked';
      else if (read.state === 'absent') state = 'absent';
      else if (read.state === 'hole') state = 'hole';
      else if (read.state === 'data') state = 'confirmed';
      else state = 'proof-needed';
      return {
        page,
        state,
        delivered,
        snapshot: read.state,
        digest: read.digest ?? null,
        expected_digest: read.expected_digest ?? null,
        reason: decision.ok ? read.reason ?? null : decision.reason,
      };
    });
    const pagesOf = (states) => rows.filter((row) => states.includes(row.state)).map((row) => row.page);
    return {
      grant: grantId,
      volume: grant.volume,
      audience: grant.audience,
      version: version.id,
      epoch: version.epoch,
      at: now,
      confirmed: pagesOf(['confirmed']),
      holes: pagesOf(['hole']),
      proof_needed: pagesOf(['proof-needed']),
      excluded: rows
        .filter((row) => ['denied', 'withdrawn', 'expired-or-revoked', 'absent'].includes(row.state))
        .map((row) => ({ page: row.page, state: row.state, reason: row.reason })),
      delivered: rows.filter((row) => row.delivered).map((row) => row.page),
      rows,
    };
  }
}

module.exports = { Policy };
