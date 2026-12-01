#!/usr/bin/env node
'use strict';

/**
 * 合成演练：少量页、真实建卷、保存版本、更新共享块、导出，最后由
 * 独立进程只凭包与范围验读。所有数据均为合成 ASCII。
 *
 *   node examples/drill.cjs [工作目录]
 *
 * 退出码 0 表示演练全部断言成立；任何一步不符会以非零退出。
 */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { Workspace } = require('../src/workspace.cjs');
const { Receiver } = require('../src/receiver.cjs');
const { writeDeliveryIn, listDeliveries } = require('../src/directory.cjs');

const root = process.argv[2] ? process.argv[2] : mkdtempSync(join(tmpdir(), 'drill-'));
const keep = Boolean(process.argv[2]);
const node = process.execPath;

function banner(text) {
  process.stdout.write(`\n== ${text}\n`);
}

try {
  const workspacePath = join(root, 'workspace.json');

  banner('新建卷：3 个逻辑页，其中 1 页是空洞，2 页共享同一底层块的不同窗口');
  const ws = Workspace.create();
  ws.store.putBlock({ id: 'blk-a', owner: 'line-a', bytes: 'AAA00001' });
  ws.store.putBlock({ id: 'blk-dup', owner: 'line-a', bytes: 'DUP00001DUP00002' });
  ws.store.putBlock({ id: 'blk-c', owner: 'line-a', bytes: 'CCC00001' });
  const v1 = ws.createVolume({
    id: 'vol', owner: 'line-a', page_bytes: 8,
    pages: { 0: 'blk-a', 1: null, 2: { block: 'blk-dup', offset: 0 }, 3: { block: 'blk-dup', offset: 8 } },
    epoch: 1,
  });
  assert.equal(v1.id, 'vol@1');
  assert.equal(Buffer.byteLength(ws.store.readVersionPage('vol@1', 2).bytes), 8);
  assert.notEqual(
    ws.store.readVersionPage('vol@1', 2).bytes.toString(),
    ws.store.readVersionPage('vol@1', 3).bytes.toString(),
  );
  process.stdout.write(`版本 ${v1.id}：页 2/3 同块不同窗口\n`);

  banner('授权：只给 diag-team，页 0..3，24 字节预算，读取目的 diagnostic');
  ws.grant({
    id: 'diag', volume: 'vol', audience: 'diag-team', version: 'vol@1',
    pages: [0, 1, 2, 3], until: 100, media_budget_bytes: 24, purpose: 'diagnostic',
  });
  ws.write(workspacePath);

  banner('导出 1：此时块都还在，四页全部可证明');
  const prepared = ws.engine.prepareExport({ grantId: 'diag', versionId: 'vol@1', at: 10 });
  const delivered = ws.engine.deliver(prepared.package, { at: 11 });
  assert.deepEqual(delivered.report.delivered, [
    { page: 0, state: 'data' },
    { page: 1, state: 'hole' },
    { page: 2, state: 'data' },
    { page: 3, state: 'data' },
  ]);
  assert.equal(delivered.report.bytes_used, 24);
  ws.write(workspacePath);
  const first = writeDeliveryIn(join(root, 'inbox'), delivered.package.package_id,
    delivered.package, delivered.report);
  process.stdout.write(`交付目录 ${first.directory}\n`);

  banner('独立进程验读：只凭包与范围');
  const receiveScript = `
    const { readFileSync } = require('node:fs');
    const { Receiver } = require(${JSON.stringify(join(__dirname, '..', 'src', 'receiver.cjs'))});
    const dir = ${JSON.stringify(first.directory)};
    const pkg = JSON.parse(readFileSync(dir + '/package.json', 'utf8'));
    const scope = JSON.parse(readFileSync(dir + '/scope.json', 'utf8'));
    const r = new Receiver(scope, { expectedAudience: 'diag-team', expectedPurpose: 'diagnostic', now: 12 });
    r.accept(pkg);
    const out = {};
    for (const page of [0, 1, 2, 3]) out[page] = r.readPage(page);
    try { r.readPage(4); } catch (e) { out.denied = e.code; }
    process.stdout.write(JSON.stringify(out));
  `;
  const received = JSON.parse(execFileSync(node, ['-e', receiveScript], { encoding: 'utf8' }));
  assert.deepEqual(received[0], { page: 0, state: 'data', bytes: 'AAA00001' });
  assert.deepEqual(received[1], { page: 1, state: 'hole', bytes: null });
  assert.deepEqual(received[2], { page: 2, state: 'data', bytes: 'DUP00001' });
  assert.deepEqual(received[3], { page: 3, state: 'data', bytes: 'DUP00002' });
  assert.equal(received.denied, 'page-not-allowed');
  process.stdout.write('页 0/2/3 正文与页 1 空洞均符合快照；页 4 被拒\n');

  banner('共享块被释放并改派：再做一次授权，旧页不能冒充新内容');
  ws.store.putBlock({ id: 'blk-new', owner: 'line-a', bytes: 'NEW00001' });
  ws.releaseBlock('blk-a', { changeTo: 'REUSED01', newOwner: 'line-b' });
  ws.store.writePage('vol', 0, 'blk-new');
  const v2 = ws.store.saveVersion('vol');
  assert.equal(v2.id, 'vol@2');
  // 换一个团队接手；同一团队先前已领过的页不能重发。
  ws.grant({
    id: 'after', volume: 'vol', audience: 'handoff-team', version: 'vol@2',
    pages: [0, 1], until: 100, purpose: 'diagnostic',
  });
  const second = ws.engine.exportAndDeliver({ grantId: 'after', versionId: 'vol@2', at: 20 });
  assert.deepEqual(second.report.delivered, [
    { page: 0, state: 'data' }, { page: 1, state: 'hole' },
  ]);
  const secondDir = writeDeliveryIn(join(root, 'inbox'), second.package.package_id,
    second.package, second.report);
  const secondReceived = JSON.parse(execFileSync(node, ['-e', `
    const { readFileSync } = require('node:fs');
    const { Receiver } = require(${JSON.stringify(join(__dirname, '..', 'src', 'receiver.cjs'))});
    const pkg = JSON.parse(readFileSync(${JSON.stringify(join(secondDir.directory, 'package.json'))}, 'utf8'));
    const scope = JSON.parse(readFileSync(${JSON.stringify(join(secondDir.directory, 'scope.json'))}, 'utf8'));
    const r = new Receiver(scope, { expectedAudience: 'handoff-team', expectedPurpose: 'diagnostic', now: 21 }).accept(pkg);
    process.stdout.write(JSON.stringify({ p0: r.readPage(0), p1: r.readPage(1) }));
  `], { encoding: 'utf8' }));
  assert.equal(secondReceived.p0.bytes, 'NEW00001');
  assert.equal(secondReceived.p1.state, 'hole');
  process.stdout.write('新版本页 0 为 NEW00001，旧内容与改派内容都没有漏出\n');

  banner('旧快照 vol@1 的页 0 现已不可证明，审计单列待补证');
  const audit = ws.policy.audit('diag', ws.store, { versionId: 'vol@1', at: 30 });
  assert.deepEqual(audit.proof_needed, [0]);
  assert.deepEqual(audit.holes, [1]);
  assert.deepEqual(audit.confirmed, [2, 3]);
  process.stdout.write(`待补证 ${audit.proof_needed}，空洞 ${audit.holes}，已确认 ${audit.confirmed}\n`);

  banner('重开工作区：版本、块释放与交付台账都保留');
  ws.write(workspacePath);
  const reopened = Workspace.open(workspacePath);
  assert.deepEqual(reopened.policy.deliveredPages('diag'), [0, 1, 2, 3]);
  assert.equal(reopened.store.readVersionPage('vol@2', 0).bytes.toString(), 'NEW00001');
  assert.equal(reopened.store.readVersionPage('vol@1', 0).state, 'unproven');
  assert.deepEqual(listDeliveries(join(root, 'inbox'), 'diag-team').map((item) => item.directory),
    [first.directory.split('/').pop()]);
  assert.deepEqual(listDeliveries(join(root, 'inbox'), 'handoff-team').map((item) => item.directory),
    [secondDir.directory.split('/').pop()]);
  process.stdout.write('重开后旧版本仍待补证，已交付范围未回滚\n');

  banner('演练完成');
  if (!keep) rmSync(root, { recursive: true, force: true });
  else process.stdout.write(`保留在 ${root}\n`);
} catch (error) {
  process.stderr.write(`演练失败：${error.message}\n`);
  if (!keep) rmSync(root, { recursive: true, force: true });
  process.exitCode = 1;
}
