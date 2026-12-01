'use strict';

const { canonicalJson, digest } = require('./bytes.cjs');
const { PACKAGE_FORMAT } = require('./exporter.cjs');

/**
 * 独立接收方。只持有导出包与随包收到的授权范围，不接触源端存储。
 *
 * 校验顺序：包结构 -> 包级摘要 -> 授权范围身份/对象/快照 ->
 * 逐页窗口长度/摘要 -> 撤销与到期时点 -> 媒体预算。
 * 任何一项不通过都给出稳定原因码；待补证页绝不当空页读。
 */
class RejectError extends Error {
  /** @param {string} message @param {string} code */
  constructor(message, code) {
    super(message);
    this.name = 'RejectError';
    this.code = code;
  }
}

class Receiver {
  /**
   * @param {object} scope 源端给出的授权范围；接收方独立核对，不盲信包内自述。
   * @param {{expectedAudience?: string, expectedPurpose?: string, now?: number}} [options]
   *   expectedPurpose 非空时，包声明的读取目的必须完全一致。
   */
  constructor(scope, { expectedAudience, expectedPurpose, now } = {}) {
    if (!scope || typeof scope !== 'object') throw new RejectError('缺少授权范围', 'missing-scope');
    this.scope = scope;
    this.expectedAudience = expectedAudience ?? null;
    this.expectedPurpose = expectedPurpose ?? null;
    this.now = now ?? null;
    /** @type {Map<number, {state: string, bytes: string|null, reason: string|null}>} */
    this.pages = new Map();
    this.packageId = null;
    this.accepted = false;
    this.pending = [];
    this.bytesUsed = 0;
  }

  /**
   * 验证并装入一个导出包。成功返回本身；失败抛出带原因码的 RejectError。
   * @param {any} pkg
   */
  accept(pkg) {
    if (this.accepted) throw new RejectError('本接收会话已装入过包', 'already-accepted');
    if (!pkg || typeof pkg !== 'object') throw new RejectError('包不是对象', 'malformed-package');
    if (pkg.format !== PACKAGE_FORMAT) throw new RejectError(`未知包格式 ${String(pkg.format)}`, 'unknown-format');
    if (typeof pkg.digest !== 'string') throw new RejectError('缺少包摘要', 'missing-digest');

    // 1) 包级摘要：覆盖除 digest/scope 外的规范化正文。
    const { digest: claimed, scope: embeddedScope, ...body } = pkg;
    if (digest(canonicalJson(body)) !== claimed) {
      throw new RejectError('包摘要不符，正文可能被改动', 'digest-mismatch');
    }

    // 2) 随包范围必须与接收方持有的范围逐字节等价，且是自身结构的完整副本。
    if (!embeddedScope || canonicalJson(embeddedScope) !== canonicalJson(this.scope)) {
      throw new RejectError('包内授权范围与接收方持有的范围不一致', 'scope-mismatch');
    }
    const scope = this.scope;
    const grant = scope.grant;
    const snapshot = scope.version;
    if (!grant || !snapshot || !Array.isArray(grant.pages) || !Array.isArray(snapshot.pages)) {
      throw new RejectError('授权范围结构不完整', 'malformed-scope');
    }
    if (this.expectedAudience !== null && grant.audience !== this.expectedAudience) {
      throw new RejectError(`包面向 ${String(grant.audience)}，不是本接收方`, 'wrong-audience');
    }
    if (!pkg.grant || pkg.grant.id !== grant.id || pkg.grant.volume !== grant.volume) {
      throw new RejectError('包声明与授权范围的授权编号/卷不一致', 'grant-mismatch');
    }
    if (pkg.grant.audience !== grant.audience) {
      throw new RejectError('包声明的受众与授权范围不一致', 'wrong-audience');
    }
    if (this.expectedPurpose !== null && pkg.grant.purpose !== this.expectedPurpose) {
      throw new RejectError(`包声明的读取目的 ${String(pkg.grant.purpose)} 与预期不符`, 'wrong-purpose');
    }
    if (pkg.grant.version !== snapshot.id || pkg.grant.until !== grant.until) {
      throw new RejectError('包声明与授权范围的快照/到期不一致', 'version-mismatch');
    }
    if (!Number.isInteger(pkg.at) || pkg.at < 0) throw new RejectError('包缺少导出时点', 'malformed-package');
    if (pkg.at >= grant.until) throw new RejectError('导出时点已越过授权到期', 'grant-expired');
    if (this.now !== null && this.now < pkg.at) {
      // 包声称的导出时点在未来，不是正常交付。
      throw new RejectError('包时点晚于当前时刻', 'invalid-timestamp');
    }

    const allowed = new Set(grant.pages);
    const expected = new Map(snapshot.pages.map((page) => [page.page, page]));
    const seen = new Set();
    const data = new Map();
    const holes = new Set();
    const unproven = new Map();
    let bytesUsed = 0;

    for (const record of pkg.pages ?? []) {
      if (!Number.isInteger(record?.page) || !allowed.has(record.page)) {
        throw new RejectError(`页 ${String(record?.page)} 不在授权范围`, 'page-not-allowed');
      }
      if (seen.has(record.page)) throw new RejectError(`页 ${record.page} 重复`, 'duplicate-page');
      seen.add(record.page);

      const expectedPage = expected.get(record.page);
      if (!expectedPage) throw new RejectError(`页 ${record.page} 不在快照范围`, 'page-not-in-snapshot');

      if (record.state === 'hole') {
        if (expectedPage.state !== 'hole') {
          throw new RejectError(`页 ${record.page} 在快照中是正文，包却声明空洞`, 'hole-state-mismatch');
        }
        if (record.length !== 0 || record.bytes !== null || record.digest !== null) {
          throw new RejectError(`页 ${record.page} 的空洞声明夹带正文`, 'hole-with-bytes');
        }
        holes.add(record.page);
        continue;
      }
      if (record.state !== 'data') throw new RejectError(`页 ${record.page} 状态未知`, 'unknown-page-state');
      if (expectedPage.state !== 'data') {
        throw new RejectError(`页 ${record.page} 在快照中不是正文`, 'data-state-mismatch');
      }
      if (typeof record.bytes !== 'string') throw new RejectError(`页 ${record.page} 缺少正文`, 'missing-bytes');
      const raw = Buffer.from(record.bytes, 'base64');
      if (raw.toString('base64') !== record.bytes) {
        throw new RejectError(`页 ${record.page} 正文不是规范 base64`, 'malformed-bytes');
      }
      const size = Buffer.byteLength(raw, 'utf8');
      if (size !== pkg.page_bytes || size !== expectedPage.length) {
        throw new RejectError(`页 ${record.page} 窗口长度不符`, 'length-mismatch');
      }
      if (record.length !== size) throw new RejectError(`页 ${record.page} 声明长度不符`, 'length-mismatch');
      const actual = digest(raw);
      if (actual !== record.digest) throw new RejectError(`页 ${record.page} 正文摘要不符`, 'page-digest-mismatch');
      if (actual !== expectedPage.digest) {
        throw new RejectError(`页 ${record.page} 与被授权快照不一致`, 'page-not-proven');
      }
      bytesUsed += size;
      data.set(record.page, { state: 'data', bytes: raw.toString('utf8'), reason: null });
    }

    // 3) 待补证页：只允许授权范围内、且未同时作为正文/空洞出现的页。
    for (const record of pkg.pending ?? []) {
      if (!Number.isInteger(record?.page) || !allowed.has(record.page)) {
        throw new RejectError(`待补证页 ${String(record?.page)} 不在授权范围`, 'page-not-allowed');
      }
      if (seen.has(record.page)) {
        throw new RejectError(`页 ${record.page} 既待补证又随包交付`, 'conflicting-page');
      }
      if (typeof record.reason !== 'string' || record.reason.length === 0) {
        throw new RejectError(`待补证页 ${record.page} 缺少原因`, 'malformed-package');
      }
      seen.add(record.page);
      unproven.set(record.page, record.reason);
      this.pending.push({ page: record.page, reason: record.reason });
    }

    // 3b) 未随包交付的页同样要落在授权范围内，且不得与已交付页冲突。
    //     接收方由此能把“没领到”和“本来就是空页”分开。
    for (const record of pkg.skipped ?? []) {
      if (!Number.isInteger(record?.page) || !allowed.has(record.page)) {
        throw new RejectError(`未交付页 ${String(record?.page)} 不在授权范围`, 'page-not-allowed');
      }
      if (typeof record.reason !== 'string' || record.reason.length === 0) {
        throw new RejectError(`未交付页 ${record.page} 缺少原因`, 'malformed-package');
      }
      if (seen.has(record.page)) {
        throw new RejectError(`页 ${record.page} 同时出现在多个页清单中`, 'conflicting-page');
      }
    }

    // 4) 撤销/拒绝：撤销时点以实际交付时点为准；没有交付时点时按组包时点，
    //    这样即使有人手改正文把页塞回撤销之后的包，也会被拦下。
    let effectiveAt = pkg.at;
    if (pkg.delivered_at !== null && pkg.delivered_at !== undefined) {
      if (!Number.isInteger(pkg.delivered_at)) {
        throw new RejectError('交付时点不是整数分钟', 'invalid-timestamp');
      }
      if (pkg.delivered_at < pkg.at) throw new RejectError('交付时点早于组包时点', 'invalid-timestamp');
      effectiveAt = pkg.delivered_at;
    }
    for (const withdrawal of scope.withdrawals ?? []) {
      if (!allowed.has(withdrawal.page)) continue;
      const included = data.has(withdrawal.page) || holes.has(withdrawal.page);
      if (included && effectiveAt >= withdrawal.at) {
        throw new RejectError(
          `页 ${withdrawal.page} 自第 ${withdrawal.at} 分钟起已收回，不能随此包领取`,
          'page-withdrawn',
        );
      }
    }
    for (const denial of scope.denied ?? []) {
      if (data.has(denial.page) || holes.has(denial.page)) {
        throw new RejectError(`页 ${denial.page} 属拒绝范围 ${denial.scope}`, 'denied-page');
      }
    }

    const budget = grant.media_budget_bytes;
    if (budget !== null && budget !== undefined && bytesUsed > budget) {
      throw new RejectError('正文超出媒体预算', 'media-budget-exceeded');
    }

    // 装入只读视图：授权内但未随包出现的页明确为“未交付”；待补证页为“未证明”。
    for (const page of grant.pages) {
      if (data.has(page)) continue;
      if (holes.has(page)) this.pages.set(page, { state: 'hole', bytes: null, reason: null });
      else if (unproven.has(page)) {
        this.pages.set(page, { state: 'unproven', bytes: null, reason: unproven.get(page) });
      } else this.pages.set(page, { state: 'not-delivered', bytes: null, reason: null });
    }
    for (const [page, value] of data) this.pages.set(page, value);

    this.packageId = pkg.package_id;
    this.accepted = true;
    this.bytesUsed = bytesUsed;
    return this;
  }

  /**
   * 只读实际获准且随包交付的页。空洞返回 state=hole、bytes=null；
   * 未交付或待补证一律报错，绝不返回零值。
   * @param {number} page
   * @returns {{page: number, state: 'data'|'hole', bytes: string|null}}
   */
  readPage(page) {
    if (!this.accepted) throw new RejectError('尚未装入导出包', 'no-package');
    const entry = this.pages.get(page);
    if (!entry) throw new RejectError(`页 ${page} 未获授权`, 'page-not-allowed');
    if (entry.state === 'not-delivered') {
      throw new RejectError(`页 ${page} 未随本包交付`, 'not-delivered');
    }
    if (entry.state === 'unproven') {
      throw new RejectError(`页 ${page} 未得到证明（${entry.reason}）`, 'page-unproven');
    }
    if (entry.state === 'hole') return { page, state: 'hole', bytes: null };
    return { page, state: 'data', bytes: entry.bytes };
  }

  /** 已交付页清单，便于对账。 */
  list() {
    if (!this.accepted) throw new RejectError('尚未装入导出包', 'no-package');
    return [...this.pages.entries()]
      .sort(([a], [b]) => a - b)
      .map(([page, entry]) => ({ page, state: entry.state }));
  }
}

module.exports = { Receiver, RejectError };
