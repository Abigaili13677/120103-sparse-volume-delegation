'use strict';

const { mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } = require('node:fs');
const { join } = require('node:path');

/**
 * 发件目录。可以是一个共用父目录，下辖每次交付一个子目录。
 *
 * 目录本身不做访问控制，能读文件系统的人仍能读文件；这里保证的是
 * 工具行为：列举只返回本租户的交付，不把别的租户的目录名或包内容
 * 列出来，也不会覆盖已有归属的目录。
 */

class DirectoryError extends Error {
  /** @param {string} message @param {string} code */
  constructor(message, code) {
    super(message);
    this.name = 'DirectoryError';
    this.code = code;
  }
}

/** @param {string} path */
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * 读取一个交付目录的归属。损坏或缺字段时返回 null，不向外抛细节。
 * @param {string} directory
 */
function ownerOf(directory) {
  try {
    const pkg = readJson(join(directory, 'package.json'));
    if (typeof pkg?.grant?.audience !== 'string') return null;
    return { audience: pkg.grant.audience, packageId: pkg.package_id ?? null };
  } catch {
    return null;
  }
}

/**
 * 写出一次交付。目录已属他人时拒绝；已属同一租户时拒绝覆盖。
 * @param {string} directory
 * @param {object} delivered
 * @param {object} report
 */
function writeDelivery(directory, delivered, report) {
  const audience = delivered?.grant?.audience;
  if (typeof audience !== 'string' || audience.length === 0) {
    throw new DirectoryError('交付包缺少受众', 'missing-audience');
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const owner = ownerOf(directory);
  if (owner !== null && owner.audience !== audience) {
    throw new DirectoryError('目标目录属于另一租户，拒绝写入', 'tenant-mismatch');
  }
  if (owner !== null) {
    throw new DirectoryError('目标目录已有交付，拒绝覆盖', 'already-exists');
  }
  for (const [name, value] of [
    ['package.json', delivered],
    ['scope.json', delivered.scope],
    ['report.json', report],
  ]) {
    writeFileSync(join(directory, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  }
  return report;
}

/**
 * 在共用父目录下创建本次交付子目录并写出。
 * @param {string} root @param {string} packageId
 * @param {object} delivered @param {object} report
 */
function writeDeliveryIn(root, packageId, delivered, report) {
  if (typeof packageId !== 'string' || packageId.length === 0) {
    throw new DirectoryError('交付包缺少编号', 'missing-package-id');
  }
  if (!/^[A-Za-z0-9._-]+$/.test(packageId)) {
    throw new DirectoryError('交付包编号含非法字符', 'invalid-package-id');
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const directory = join(root, packageId);
  const written = writeDelivery(directory, delivered, report);
  return { directory, report: written };
}

/**
 * 列举父目录中属于某租户的交付。
 * 不属于该租户的目录、损坏的目录、普通文件都不出现；返回的条目只有
 * 本租户的包编号、时间和页清单，不含别租户的任何信息。
 * @param {string} root @param {string} audience
 */
function listDeliveries(root, audience) {
  if (typeof audience !== 'string' || audience.length === 0) {
    throw new DirectoryError('列举需要租户', 'missing-audience');
  }
  let names;
  try {
    names = readdirSync(root);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const entries = [];
  for (const name of names.sort()) {
    const directory = join(root, name);
    let isDirectory = false;
    try {
      isDirectory = statSync(directory).isDirectory();
    } catch {
      continue;
    }
    if (!isDirectory) continue;
    const owner = ownerOf(directory);
    if (owner === null || owner.audience !== audience) continue;
    let pkg;
    try {
      pkg = readJson(join(directory, 'package.json'));
    } catch {
      continue;
    }
    entries.push({
      directory: name,
      package_id: pkg.package_id ?? owner.packageId,
      delivered_at: pkg.delivered_at ?? null,
      pages: (pkg.pages ?? []).map((item) => ({ page: item.page, state: item.state })),
    });
  }
  return entries;
}

/**
 * 按租户打开一个交付目录。归属不明或属于其他租户时拒绝。
 * @param {string} directory @param {string} audience
 */
function openDelivery(directory, audience) {
  const owner = ownerOf(directory);
  if (owner === null) throw new DirectoryError('目录不是有效交付', 'invalid-delivery');
  if (owner.audience !== audience) {
    throw new DirectoryError('目录属于另一租户', 'tenant-mismatch');
  }
  return {
    package: readJson(join(directory, 'package.json')),
    scope: readJson(join(directory, 'scope.json')),
    report: readJson(join(directory, 'report.json')),
  };
}

module.exports = {
  DirectoryError,
  writeDelivery,
  writeDeliveryIn,
  listDeliveries,
  openDelivery,
  ownerOf,
};
