'use strict';

const { canonicalJson, digest } = require('./bytes.cjs');

/**
 * 导出包。
 *
 * 只封装被授权页的“页内窗口”。包本身不含块号、同卷其他版本或页外内容；
 * 接收方即使拿到原始包，也只能看到选中页与空页占位。
 * 完整性由包级摘要覆盖（规范 JSON 后取 SHA-256）。
 */
const PACKAGE_FORMAT = 'sparse-page-package/1';

class ExportError extends Error {
  /** @param {string} message @param {string} code */
  constructor(message, code) {
    super(message);
    this.name = 'ExportError';
    this.code = code;
  }
}

/**
 * 把源端读取结果封装成可独立传递的包。
 * @param {object} input
 * @param {import('./policy.cjs').Policy} input.policy
 * @param {import('./volume.cjs').SourceStore} input.store
 * @param {string} input.grantId
 * @param {string} input.versionId
 * @param {number} input.at
 * @param {string} input.packageId
 * @returns {{package: object, report: object}}
 */
function buildExportPackage({ policy, store, grantId, versionId, at, packageId }) {
  const grant = policy.grant(grantId);
  const version = store.version(versionId);
  if (version.volume !== grant.volume) throw new ExportError('快照与授权卷不一致', 'volume-mismatch');
  if (grant.version !== null && grant.version !== versionId) {
    throw new ExportError(`授权绑定快照 ${grant.version}，不能导出 ${versionId}`, 'version-not-allowed');
  }
  if (store.volumes.get(version.volume)?.owner !== version.owner) {
    throw new ExportError('快照属主异常', 'owner-mismatch');
  }
  if (policy.isGrantRevoked(grantId, at)) {
    throw new ExportError(`授权 ${grantId} 已被撤销`, 'grant-revoked');
  }
  if (at >= grant.until) throw new ExportError(`授权 ${grantId} 已到期`, 'grant-expired');

  const budget = grant.media_budget_bytes ?? Infinity;
  const records = [];
  const skipped = [];
  const pending = [];
  let bytesUsed = 0;

  for (const page of grant.pages) {
    const decision = policy.checkPage(grantId, page, at);
    if (!decision.ok) {
      skipped.push({ page, reason: decision.reason });
      continue;
    }
    const read = store.readVersionPage(versionId, page);
    if (read.state === 'absent') {
      pending.push({ page, reason: 'not-in-snapshot' });
      continue;
    }
    if (read.state === 'hole') {
      // 空洞保留稀疏效果：只给页号和状态，不给正文。
      records.push({
        page,
        state: 'hole',
        length: 0,
        digest: null,
        bytes: null,
      });
      continue;
    }
    if (read.state === 'unproven') {
      pending.push({ page, reason: read.reason });
      continue;
    }
    const length = read.bytes.length;
    if (bytesUsed + length > budget) {
      skipped.push({ page, reason: 'media-budget-exceeded' });
      continue;
    }
    bytesUsed += length;
    records.push({
      page,
      state: 'data',
      length,
      digest: read.digest,
      // 包内只出现本页窗口，绝不带块号，避免接收方顺着块号探到页外。
      bytes: read.bytes.toString('base64'),
    });
  }

  if (records.length === 0) {
    throw new ExportError('没有可交付的页（全部未获授权、待补证或已交付）', 'empty-package');
  }

  const body = {
    format: PACKAGE_FORMAT,
    package_id: packageId,
    grant: {
      id: grant.id,
      volume: grant.volume,
      audience: grant.audience,
      until: grant.until,
      media_budget_bytes: grant.media_budget_bytes ?? null,
      version: version.id,
      purpose: grant.purpose,
    },
    page_bytes: version.page_bytes,
    at,
    pages: records,
    // 待补证页只声明“未证明”，不发正文；接收方据此拒绝把其当空页。
    pending: pending.map((item) => ({ page: item.page, reason: item.reason })),
    // 未随包交付的授权页也随包可查，避免接收方误以为它们本来就是空页。
    skipped: skipped.map((item) => ({ page: item.page, reason: item.reason })),
  };
  const packageDigest = digest(canonicalJson(body));

  const exported = {
    ...body,
    digest: packageDigest,
    scope: policy.scopeFor(grantId, version),
  };
  const report = {
    grant: grantId,
    version: versionId,
    package_id: packageId,
    at,
    delivered: records.map(({ page, state }) => ({ page, state })),
    pending,
    skipped,
    bytes_used: bytesUsed,
    media_budget_bytes: grant.media_budget_bytes ?? null,
  };
  return { package: exported, report };
}
module.exports = { buildExportPackage, ExportError, PACKAGE_FORMAT };
