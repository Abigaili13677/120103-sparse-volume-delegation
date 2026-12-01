'use strict';

const { canonicalJson, digest } = require('./bytes.cjs');
const { buildExportPackage, ExportError } = require('./exporter.cjs');

/**
 * 候选包与当前授权的“身份”一致：授权编号、卷、受众、快照、页集合、到期。
 * 撤销/拒绝清单属于随时间变化的策略事实，由 deliver 在交付时重新判定，
 * 因此不参与候选包的同一性核对。
 */
function sameScopeIdentity(a, b) {
  const pick = (scope) => ({
    grant: {
      id: scope.grant?.id,
      volume: scope.grant?.volume,
      audience: scope.grant?.audience,
      pages: scope.grant?.pages,
      until: scope.grant?.until,
      purpose: scope.grant?.purpose ?? null,
    },
    version: scope.version?.id,
  });
  return canonicalJson(pick(a)) === canonicalJson(pick(b));
}

/**
 * 把源端存储、授权策略和导出包串起来。
 *
 * 导出分两步，故意留给撤销一个生效窗口：
 *  - prepareExport 在 at 时刻按当时策略组包；
 *  - deliver 在实际交付时刻重新判定，撤销后尚未领取的页会被剔除，
 *    已实际交付的页则写入台账、后续包不得重复交付。
 */
class Engine {
  /** @param {{store: import('./volume.cjs').SourceStore, policy: import('./policy.cjs').Policy}} input */
  constructor({ store, policy }) {
    this.store = store;
    this.policy = policy;
  }

  /**
   * 组一个尚未交付的候选包。
   * @param {{grantId: string, versionId: string, at: number, packageId?: string}} input
   */
  prepareExport({ grantId, versionId, at, packageId }) {
    const id = packageId ?? `pkg-${digest(`${grantId}|${versionId}|${at}`).slice(0, 12)}`;
    const { package: built, report } = buildExportPackage({
      policy: this.policy,
      store: this.store,
      grantId,
      versionId,
      at,
      packageId: id,
    });
    // 候选包先不带交付时点；deliver 时再落定，避免把“已组包”当“已交付”。
    // 摘要只覆盖正文，不覆盖随包范围（范围另有逐项核对）。
    const { digest: _ignored, scope, ...body } = built;
    const bodyWithNull = { ...body, delivered_at: null };
    const provisional = { ...bodyWithNull, digest: digest(canonicalJson(bodyWithNull)), scope };
    return { package: provisional, report };
  }

  /**
   * 实际交付：按交付时刻剔除已撤销/到期的页，重新封装并登记台账。
   * @param {object} pkg prepareExport 得到的包
   * @param {{at: number}} input
   */
  deliver(pkg, { at }) {
    if (!pkg || typeof pkg !== 'object') throw new ExportError('包不是对象', 'malformed-package');
    if (pkg.delivered_at !== null) throw new ExportError('该包已经交付过', 'already-delivered');
    if (pkg.package_id === undefined) throw new ExportError('包缺少编号', 'malformed-package');
    if (!Number.isInteger(at) || at < 0) throw new ExportError('交付时点无效', 'invalid-timestamp');
    if (at < pkg.at) throw new ExportError('交付时点早于组包时点', 'invalid-timestamp');
    // 候选包在交付前必须完整未改动；页正文会在下面按快照重新核对。
    const { digest: claimed, scope: _scope, ...preparedBody } = pkg;
    if (typeof claimed !== 'string' || digest(canonicalJson(preparedBody)) !== claimed) {
      throw new ExportError('候选包摘要不符，不能交付', 'digest-mismatch');
    }
    const knownVersion = this.store.versions.has(pkg.grant.version);
    if (!knownVersion) throw new ExportError(`快照 ${pkg.grant.version} 不存在`, 'version-not-allowed');
    if (!pkg.scope || !sameScopeIdentity(pkg.scope, this.policy.scopeFor(
      pkg.grant.id, this.store.version(pkg.grant.version),
    ))) {
      throw new ExportError('候选包的授权范围与当前授权不一致', 'scope-mismatch');
    }
    const grant = this.policy.grant(pkg.grant.id);
    // 包声明的快照必须是授权已绑定的那一个，不能借候选包换版本。
    if (grant.version === null || pkg.grant.version !== grant.version) {
      throw new ExportError(`授权 ${grant.id} 未绑定快照 ${pkg.grant.version}`, 'version-not-allowed');
    }

    const kept = [];
    const dropped = [];
    // 交付时必须回到快照重新读页：组包之后源卷可能已释放或改写了块，
    // 沿用组包时的正文会把已经无法证明的旧页发出去。
    for (const record of pkg.pages) {
      const decision = this.policy.checkPage(grant.id, record.page, at);
      if (!decision.ok) {
        dropped.push({ page: record.page, reason: decision.reason });
        continue;
      }
      const read = this.store.readVersionPage(pkg.grant.version, record.page);
      if (read.state === 'hole') {
        kept.push(record);
        continue;
      }
      if (read.state !== 'data' || read.digest !== record.digest) {
        // 不能重新证明的页不随包交付，也不得改写成空洞或零值。
        dropped.push({ page: record.page, reason: read.reason ?? 'digest-mismatch' });
        continue;
      }
      kept.push({ ...record, bytes: read.bytes.toString('base64'), digest: read.digest });
    }
    const pending = [
      ...(pkg.pending ?? []),
      ...dropped.filter((item) => item.reason !== 'already-delivered').map((item) => ({
        page: item.page,
        reason: item.reason,
        withheld: true,
      })),
    ];
    // 已交付的页不能再发；其余未交付的授权页保留在 skipped 里可查。
    const skipped = [
      ...(pkg.skipped ?? []),
      ...dropped.filter((item) => item.reason === 'already-delivered').map((item) => ({
        page: item.page,
        reason: 'already-delivered',
      })),
    ];
    if (kept.length === 0) {
      throw new ExportError('交付时已无可交付页（授权已撤销或全部到期）', 'nothing-to-deliver');
    }
    const { digest: _ignored, scope, ...body } = pkg;
    const nextBody = {
      ...body,
      pages: kept,
      pending,
      skipped,
      delivered_at: at,
    };
    const deliveredPackage = {
      ...nextBody,
      digest: digest(canonicalJson(nextBody)),
      scope,
    };
    const digests = Object.fromEntries(kept.map((record) => [record.page, record.digest]));
    this.policy.recordDelivery({
      grant: grant.id,
      volume: grant.volume,
      recipient: grant.audience,
      pages: kept.map((record) => record.page),
      at,
      packageId: pkg.package_id,
      digests,
    });
    return {
      package: deliveredPackage,
      report: {
        grant: grant.id,
        version: pkg.grant.version,
        package_id: pkg.package_id,
        prepared_at: pkg.at,
        delivered_at: at,
        delivered: kept.map(({ page, state }) => ({ page, state })),
        withheld: dropped,
        pending,
        skipped,
        bytes_used: kept.reduce(
          (sum, record) => sum + (record.state === 'data' ? (record.length ?? 0) : 0),
          0,
        ),
      },
    };
  }

  /** 一次性完成组包与交付（无撤销窗口）。 */
  exportAndDeliver({ grantId, versionId, at, packageId }) {
    const prepared = this.prepareExport({ grantId, versionId, at, packageId });
    return this.deliver(prepared.package, { at });
  }
}

module.exports = { Engine, ExportError };
