'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { SourceStore } = require('./volume.cjs');
const { Policy } = require('./policy.cjs');
const { Engine } = require('./engine.cjs');

/**
 * 源端工作区：把“已保存的快照版本 + 当前块内容 + 交付台账”持久化成
 * 一个纯数据文件，重新打开时源卷的旧版本、已释放块和已交付记录都还在。
 *
 * 与 `npm run inventory` 的登记资料不同，工作区是源卷方自己的运行状态，
 * 不对外分发；导出包只带选中页的范围，不带工作区。
 */
const WORKSPACE_FORMAT = 'sparse-source-workspace/1';

class Workspace {
  /** @param {{store: SourceStore, policy: Policy}} input */
  constructor({ store, policy }) {
    this.store = store;
    this.policy = policy;
    this.engine = new Engine({ store, policy });
  }

  static create() {
    return new Workspace({ store: new SourceStore(), policy: new Policy() });
  }

  /** @param {string} path */
  static open(path) {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (data.format !== WORKSPACE_FORMAT) throw new Error(`未知工作区格式 ${String(data.format)}`);
    const store = SourceStore.fromJSON(data.store);
    const policy = Policy.fromJSON(data.policy);
    return new Workspace({ store, policy });
  }

  toJSON() {
    return {
      format: WORKSPACE_FORMAT,
      store: this.store.toJSON(),
      policy: this.policy.toJSON(),
    };
  }

  /** @param {string} path */
  write(path) {
    require('node:fs').writeFileSync(path, `${JSON.stringify(this.toJSON(), null, 2)}\n`, { mode: 0o600 });
    return path;
  }

  /** 新建卷并立刻保存一个版本。 */
  createVolume(spec) {
    this.store.createVolume(spec);
    return this.store.saveVersion(spec.id);
  }

  /** 改页后立刻保存新版本。 */
  updatePage(volumeId, page, ref) {
    this.store.writePage(volumeId, page, ref);
    return this.store.saveVersion(volumeId);
  }

  /** @param {string} blockId @param {string} bytes */
  overwriteBlock(blockId, bytes) {
    return this.store.overwriteBlock(blockId, bytes);
  }

  /** @param {string} blockId @param {{changeTo?: string, newOwner?: string}} [options] */
  releaseBlock(blockId, options) {
    return this.store.releaseBlock(blockId, options);
  }

  /** @param {any} grant */
  grant(record) {
    return this.policy.addGrant(record);
  }

  /** @param {string} grantId @param {string} versionId @param {number} at */
  exportAndDeliver({ grantId, versionId, at, packageId }) {
    return this.engine.exportAndDeliver({ grantId, versionId, at, packageId });
  }
}

module.exports = { Workspace, WORKSPACE_FORMAT };
