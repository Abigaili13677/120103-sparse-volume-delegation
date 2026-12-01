'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { SourceStore, loadSourceStore } = require('./volume.cjs');
const { Policy } = require('./policy.cjs');
const { Engine } = require('./engine.cjs');
const { Receiver } = require('./receiver.cjs');

/** @param {string} path */
function readRecords(path) {
  const records = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(records)) throw new Error(`${path} 应包含记录数组`);
  return records;
}

/**
 * 从登记目录装载完整的源端场景。
 * 目录可以是 records/，也可以是任意相同格式的目录。
 * @param {string} directory
 * @param {{replayReceipts?: boolean}} [options]
 */
function loadScenario(directory, { replayReceipts = true } = {}) {
  const read = (name) => {
    try {
      return readRecords(join(directory, `${name}.json`));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  const volumes = read('volumes');
  const grants = read('grants');
  const receipts = read('receipts');
  const store = loadSourceStore(volumes);
  const policy = Policy.fromRecords({ grants, receipts });
  if (replayReceipts) policy.replayReceipts();
  return { store, policy, engine: new Engine({ store, policy }) };
}

/**
 * 接收进程的入口：读包文件 + 授权范围文件，验证后按页输出。
 * 只依赖包与范围，不装载源端资料。
 * @param {{packagePath: string, scopePath: string, pages?: number[], audience?: string, purpose?: string, now?: number}} input
 */
function receiveFiles({ packagePath, scopePath, pages, audience, purpose, now }) {
  const scope = readFileSync(scopePath, 'utf8');
  const parsedScope = JSON.parse(scope);
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
  const receiver = new Receiver(parsedScope, { expectedAudience: audience, expectedPurpose: purpose, now });
  receiver.accept(pkg);
  const targets = pages ?? receiver.list().map((item) => item.page);
  return {
    package_id: receiver.packageId,
    bytes_used: receiver.bytesUsed,
    pages: targets.map((page) => {
      try {
        return receiver.readPage(page);
      } catch (error) {
        return { page, error: error.code ?? 'error', message: error.message };
      }
    }),
  };
}

module.exports = {
  loadScenario,
  receiveFiles,
  SourceStore,
  loadSourceStore,
  Policy,
  Engine,
  Receiver,
};
