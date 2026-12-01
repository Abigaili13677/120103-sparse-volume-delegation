'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Workspace } = require('../src/workspace.cjs');
const { Receiver } = require('../src/receiver.cjs');

const NODE = process.execPath;

test('新建卷、保存版本、更新共享块后重新打开仍可导出旧版本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-'));
  const path = join(dir, 'workspace.json');
  try {
    const ws = Workspace.create();
    ws.store.putBlock({ id: 'b1', owner: 'line-a', bytes: 'AAAAAAAA' });
    ws.store.putBlock({ id: 'b2', owner: 'line-a', bytes: 'BBBBBBBB' });
    // 两个逻辑页引用同一个块的不同窗口，页 2 是空洞。
    ws.store.putBlock({ id: 'wide', owner: 'line-a', bytes: 'CCCCCCCCDDDDDDDD' });
    const v1 = ws.createVolume({
      id: 'v1', owner: 'line-a', page_bytes: 8,
      pages: { 0: 'b1', 1: null, 2: { block: 'wide', offset: 8 } },
      epoch: 1,
    });
    assert.equal(v1.id, 'v1@1');

    ws.grant({
      id: 'g1', volume: 'v1', audience: 'team', pages: [0, 1, 2], until: 20,
      media_budget_bytes: 16, version: 'v1@1',
    });
    const first = ws.exportAndDeliver({ grantId: 'g1', versionId: 'v1@1', at: 5 });
    assert.deepEqual(first.report.delivered, [
      { page: 0, state: 'data' }, { page: 1, state: 'hole' }, { page: 2, state: 'data' },
    ]);
    assert.equal(first.report.bytes_used, 16);
    ws.write(path);

    // 重开：版本、块、交付台账都还在。
    const reopened = Workspace.open(path);
    assert.equal(reopened.store.version('v1@1').id, 'v1@1');
    assert.deepEqual(reopened.policy.deliveredPages('g1'), [0, 1, 2]);
    // 已交付的页重开后仍是已交付，不能借重开再领一次。
    assert.throws(
      () => reopened.engine.prepareExport({ grantId: 'g1', versionId: 'v1@1', at: 6 }),
      /没有可交付的页/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('更新共享块后旧版本待补证、新版本可读，重开后结论不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws2-'));
  const path = join(dir, 'workspace.json');
  try {
    const ws = Workspace.create();
    ws.store.putBlock({ id: 'b1', owner: 'line-a', bytes: 'OLD00001' });
    ws.createVolume({ id: 'v1', owner: 'line-a', page_bytes: 8, pages: { 0: 'b1' }, epoch: 1 });
    ws.grant({ id: 'old', volume: 'v1', audience: 'team', pages: [0], until: 30, version: 'v1@1' });
    ws.grant({ id: 'new', volume: 'v1', audience: 'team', pages: [0], until: 30 });

    ws.store.putBlock({ id: 'b2', owner: 'line-a', bytes: 'NEW00001' });
    const v2 = ws.updatePage('v1', 0, 'b2');
    assert.equal(v2.id, 'v1@2');

    // 旧版本固定的是旧页，块仍在时不符也要显式证明；此处旧块未变，仍可读。
    assert.equal(ws.store.readVersionPage('v1@1', 0).bytes.toString('utf8'), 'OLD00001');
    // 原地改写旧块：旧版本立即待补证。
    ws.overwriteBlock('b1', 'EVIL0001');
    const audit = ws.policy.audit('old', ws.store, { versionId: 'v1@1', at: 5 });
    assert.deepEqual(audit.proof_needed, [0]);
    assert.deepEqual(audit.confirmed, []);

    ws.write(path);
    const reopened = Workspace.open(path);
    assert.equal(reopened.store.readVersionPage('v1@1', 0).state, 'unproven');
    assert.equal(reopened.store.readVersionPage('v1@2', 0).bytes.toString('utf8'), 'NEW00001');
    assert.equal(reopened.policy.audit('old', reopened.store, { versionId: 'v1@1', at: 5 }).proof_needed[0], 0);

    // 新版本授权可以正常交付，旧版本授权只能得到待补证，不能零值填充。
    const { package: pkg, report } = reopened.engine.exportAndDeliver({
      grantId: 'new', versionId: 'v1@2', at: 5,
    });
    assert.deepEqual(report.delivered, [{ page: 0, state: 'data' }]);
    const receiver = new Receiver(pkg.scope, { now: 6 }).accept(pkg);
    assert.equal(receiver.readPage(0).bytes, 'NEW00001');
    assert.throws(
      () => reopened.engine.exportAndDeliver({ grantId: 'old', versionId: 'v1@1', at: 6 }),
      /没有可交付的页/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('工作区可被另一个进程打开并导出，接收进程独立验读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws3-'));
  try {
    const path = join(dir, 'workspace.json');
    const ws = Workspace.create();
    ws.store.putBlock({ id: 'b1', owner: 'line-a', bytes: 'PROC0001' });
    ws.createVolume({ id: 'v1', owner: 'line-a', page_bytes: 8, pages: { 0: 'b1', 1: null }, epoch: 1 });
    ws.grant({ id: 'g', volume: 'v1', audience: 'team', pages: [0, 1], until: 20, version: 'v1@1' });
    ws.write(path);

    const script = `
      const { Workspace } = require(${JSON.stringify(join(__dirname, '..', 'src', 'workspace.cjs'))});
      const ws = Workspace.open(${JSON.stringify(path)});
      const { package: pkg, report } = ws.exportAndDeliver({ grantId: 'g', versionId: 'v1@1', at: 5 });
      process.stdout.write(JSON.stringify({ pkg, report }));
    `;
    const { pkg, report } = JSON.parse(execFileSync(NODE, ['-e', script], { encoding: 'utf8' }));
    assert.deepEqual(report.delivered, [
      { page: 0, state: 'data' }, { page: 1, state: 'hole' },
    ]);

    // 另起一个进程，只拿包与范围读取。
    const receiveScript = `
      const { Receiver } = require(${JSON.stringify(join(__dirname, '..', 'src', 'receiver.cjs'))});
      const pkg = ${JSON.stringify(pkg)};
      const r = new Receiver(pkg.scope, { now: 6 }).accept(pkg);
      process.stdout.write(JSON.stringify({ p0: r.readPage(0), p1: r.readPage(1) }));
    `;
    const received = JSON.parse(execFileSync(NODE, ['-e', receiveScript], { encoding: 'utf8' }));
    assert.deepEqual(received.p0, { page: 0, state: 'data', bytes: 'PROC0001' });
    assert.deepEqual(received.p1, { page: 1, state: 'hole', bytes: null });
    assert.equal(existsSync(join(dir, 'workspace.json')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('工作区文件不放进导出目录，接收方只看到包与范围', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws4-'));
  try {
    const ws = Workspace.create();
    ws.store.putBlock({ id: 'b1', owner: 'line-a', bytes: 'ONLY0001' });
    ws.createVolume({ id: 'v1', owner: 'line-a', page_bytes: 8, pages: { 0: 'b1' }, epoch: 1 });
    ws.grant({ id: 'g', volume: 'v1', audience: 'team', pages: [0], until: 20 });
    const { package: pkg, report } = ws.exportAndDeliver({ grantId: 'g', versionId: 'v1@1', at: 1 });
    ws.write(join(dir, 'workspace.json'));
    require('node:fs').writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
    require('node:fs').writeFileSync(join(dir, 'report.json'), JSON.stringify(report));
    const pkgText = readFileSync(join(dir, 'package.json'), 'utf8');
    assert.equal(pkgText.includes('workspace'), false);
    assert.equal(pkgText.includes('b1'), false);
    assert.deepEqual(report.delivered, [{ page: 0, state: 'data' }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
