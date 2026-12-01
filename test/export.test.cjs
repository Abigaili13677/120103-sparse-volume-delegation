'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const { Receiver } = require('../src/receiver.cjs');
const { loadScenario } = require('../src/index.cjs');
const { buildExportPackage } = require('../src/exporter.cjs');

const RECORDS = join(__dirname, '..', 'records');
const CLI = join(__dirname, '..', 'src', 'cli.cjs');

/** 在临时目录里追加一条干净授权，避免与登记来件中已交付的页混在一起。 */
function exportOne(grant, at, extra = [], purpose) {
  const out = mkdtempSync(join(tmpdir(), 'ex-'));
  const records = mkdtempSync(join(tmpdir(), 'rec-'));
  try {
    for (const name of ['volumes', 'grants', 'receipts']) {
      writeFileSync(join(records, `${name}.json`), readFileSync(join(RECORDS, `${name}.json`)));
    }
    const grants = JSON.parse(readFileSync(join(records, 'grants.json'), 'utf8'));
    grants.push({
      id: grant, volume: 'v1', audience: 'diag-team', pages: [0, 1, 3], until: 40,
      media_budget_bytes: 16, purpose: purpose ?? null,
    });
    writeFileSync(join(records, 'grants.json'), JSON.stringify(grants));
    execFileSync(process.execPath, [
      CLI, 'export', '--grant', grant, '--at', String(at), '--out', out,
      '--directory', records, ...extra,
    ], { encoding: 'utf8' });
    return JSON.parse(readFileSync(join(out, 'package.json'), 'utf8'));
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(records, { recursive: true, force: true });
  }
}

test('导出包的字段是封闭集合，不携带块号、其他版本或页外正文', () => {
  const pkg = exportOne('diag', 18);
  assert.deepEqual(Object.keys(pkg).sort(), [
    'at', 'delivered_at', 'digest', 'format', 'grant', 'package_id', 'page_bytes',
    'pages', 'pending', 'scope', 'skipped',
  ]);
  const serialized = JSON.stringify(pkg);
  for (const forbidden of ['block-a', 'block-b', 'block-c', 'v2', 'EVN05501', 'block']) {
    assert.equal(serialized.includes(forbidden), false, `不应出现 ${forbidden}`);
  }
  // 包内只列授权页；同卷未授权的页 2 不在任何清单里。
  for (const list of ['pages', 'pending', 'skipped']) {
    assert.equal(pkg[list].some((item) => item.page === 2), false);
  }
});

test('空洞页没有正文，接收方不会把空洞读成零字节正文', () => {
  const pkg = exportOne('diag', 18);
  const hole = pkg.pages.find((item) => item.page === 1);
  assert.deepEqual(hole, { page: 1, state: 'hole', length: 0, digest: null, bytes: null });
  const receiver = new Receiver(pkg.scope, { now: 19 }).accept(pkg);
  assert.deepEqual(receiver.readPage(1), { page: 1, state: 'hole', bytes: null });
  assert.equal(receiver.readPage(1).bytes === '', false);
});

test('包正文改动会被包摘要拦下，不进页级解析', () => {
  const pkg = exportOne('diag', 18);
  const broken = { ...pkg, pages: pkg.pages.map((item) => (
    item.page === 0 ? { ...item, bytes: Buffer.from('ZERO0000').toString('base64') } : item
  )) };
  assert.throws(
    () => new Receiver(pkg.scope).accept(broken),
    (error) => error.code === 'digest-mismatch',
  );
});

test('同一快照可重复读取不同授权，但同一收方已交付页不重复发', () => {
  const { store, policy, engine } = loadScenario(RECORDS, { replayReceipts: false });
  policy.addGrant({ id: 'a', volume: 'v1', audience: 'team-a', pages: [0], until: 30 });
  policy.addGrant({ id: 'b', volume: 'v1', audience: 'team-b', pages: [0], until: 30 });
  const first = engine.exportAndDeliver({ grantId: 'a', versionId: 'v1@4', at: 1 });
  const second = engine.exportAndDeliver({ grantId: 'b', versionId: 'v1@4', at: 2 });
  // 不同收方的授权各自计量，互不占额度。
  assert.deepEqual(first.report.delivered.map((item) => item.page), [0]);
  assert.deepEqual(second.report.delivered.map((item) => item.page), [0]);
  // 但同一收方不能重复领同一页。
  assert.throws(
    () => engine.exportAndDeliver({ grantId: 'a', versionId: 'v1@4', at: 3 }),
    /没有可交付的页/,
  );
});

test('读取目的不符时接收方拒绝', () => {
  const pkg = exportOne('diag', 18, [], 'diagnostic-read');
  assert.equal(pkg.grant.purpose, 'diagnostic-read');
  assert.throws(
    () => new Receiver(pkg.scope, { expectedPurpose: 'debug' }).accept(pkg),
    (error) => error.code === 'wrong-purpose',
  );
  // 目的相符时可读。
  assert.equal(new Receiver(pkg.scope, { expectedPurpose: 'diagnostic-read' }).accept(pkg).readPage(0).bytes,
    'ODD04401');
});

test('导出不修改源端已保存版本', () => {
  const { store, policy, engine } = loadScenario(RECORDS, { replayReceipts: false });
  const before = JSON.stringify(store.version('v1@4'));
  policy.addGrant({ id: 'ro', volume: 'v1', audience: 'reader', pages: [0, 1, 3], until: 30 });
  engine.exportAndDeliver({ grantId: 'ro', versionId: 'v1@4', at: 5 });
  assert.equal(JSON.stringify(store.version('v1@4')), before);
});

test('版本固定后新写入不改变旧版本，但新版本可导出', () => {
  const { store, policy, engine } = loadScenario(RECORDS, { replayReceipts: false });
  const old = store.readVersionPage('v1@4', 0).bytes.toString('utf8');
  store.putBlock({ id: 'fresh', owner: 'line-a', bytes: 'LATER001' });
  store.writePage('v1', 0, 'fresh');
  store.saveVersion('v1');
  assert.equal(store.latestVersion('v1').id, 'v1@5');
  assert.equal(store.readVersionPage('v1@4', 0).bytes.toString('utf8'), old);

  policy.addGrant({ id: 'now', volume: 'v1', audience: 'x', pages: [0], until: 30, version: 'v1@5' });
  const { report } = engine.exportAndDeliver({ grantId: 'now', versionId: 'v1@5', at: 1 });
  assert.deepEqual(report.delivered, [{ page: 0, state: 'data' }]);
  // 绑定新版本的授权不能拿旧快照出包。
  assert.throws(
    () => buildExportPackage({ policy, store, grantId: 'now', versionId: 'v1@4', at: 1, packageId: 'x' }),
    /绑定快照/,
  );
});

test('授权绑定的快照之外不能导出别的版本或别的卷', () => {
  const { store, policy } = loadScenario(RECORDS, { replayReceipts: false });
  policy.grants.get('diagnostic').version = 'v1@4';
  // 正确绑定时可以出包。
  const { package: pkg } = buildExportPackage({
    policy, store, grantId: 'diagnostic', versionId: 'v1@4', at: 5, packageId: 'ok',
  });
  assert.deepEqual(pkg.pages.map((item) => item.page), [0, 1, 3]);
  // 别卷的快照即使页号相同也不能拿来用。
  policy.addGrant({ id: 'cross', volume: 'v2', audience: 'x', pages: [0], until: 30 });
  assert.throws(
    () => buildExportPackage({ policy, store, grantId: 'cross', versionId: 'v1@4', at: 5, packageId: 'x' }),
    /不一致/,
  );
});
