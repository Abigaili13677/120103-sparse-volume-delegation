'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadScenario } = require('../src/index.cjs');
const { SourceStore } = require('../src/volume.cjs');
const { Policy } = require('../src/policy.cjs');
const { Engine } = require('../src/engine.cjs');

function freshScenario() {
  const store = new SourceStore();
  store.putBlock({ id: 'shared', owner: 'line-a', bytes: 'AAAAAAAA' });
  store.createVolume({
    id: 'v1',
    owner: 'line-a',
    page_bytes: 8,
    pages: { 0: 'shared', 1: null, 2: { block: 'shared', offset: 0 } },
    epoch: 4,
  });
  store.saveVersion('v1');
  const policy = new Policy({
    grants: [{
      id: 'g1', volume: 'v1', audience: 'support', pages: [0, 1, 2], until: 22, media_budget_bytes: 16,
    }],
  });
  return { store, policy, engine: new Engine({ store, policy }) };
}

test('空洞保留稀疏，不写成零值正文', () => {
  const { engine } = freshScenario();
  const { package: pkg, report } = engine.exportAndDeliver({ grantId: 'g1', versionId: 'v1@4', at: 10 });
  assert.deepEqual(report.delivered.find((item) => item.page === 1), { page: 1, state: 'hole' });
  const hole = pkg.pages.find((item) => item.page === 1);
  assert.equal(hole.state, 'hole');
  assert.equal(hole.bytes, null);
  assert.equal(report.bytes_used, 16); // 只计正文页
});

test('媒体预算只计正文，空洞不占预算', () => {
  const { engine } = freshScenario();
  const { report } = engine.exportAndDeliver({ grantId: 'g1', versionId: 'v1@4', at: 10 });
  assert.deepEqual(report.delivered.map((item) => item.page), [0, 1, 2]);
  assert.equal(report.bytes_used, 16);
  assert.deepEqual(report.skipped, []);
});
test('超出预算的页被略过而不是被截断', () => {
  const { store, policy, engine } = freshScenario();
  policy.grants.get('g1').media_budget_bytes = 8;
  const { report } = engine.exportAndDeliver({ grantId: 'g1', versionId: 'v1@4', at: 10 });
  assert.deepEqual(report.delivered.map((item) => item.page), [0, 1]);
  assert.deepEqual(report.skipped, [{ page: 2, reason: 'media-budget-exceeded' }]);
});

test('同一底层块被多页引用时，每页只封装自己的窗口', () => {
  const store = new SourceStore();
  store.putBlock({ id: 'multi', owner: 'line-a', bytes: 'PAGE0001PAGE0002PAGE0003' });
  store.createVolume({
    id: 'v1', owner: 'line-a', page_bytes: 8,
    pages: { 0: { block: 'multi', offset: 0 }, 1: { block: 'multi', offset: 8 } },
    epoch: 1,
  });
  store.saveVersion('v1');
  const policy = new Policy({ grants: [{ id: 'g', volume: 'v1', audience: 'x', pages: [0], until: 10 }] });
  const engine = new Engine({ store, policy });
  const { package: pkg } = engine.exportAndDeliver({ grantId: 'g', versionId: 'v1@1', at: 1 });
  const [record] = pkg.pages;
  assert.equal(record.page, 0);
  assert.equal(Buffer.from(record.bytes, 'base64').toString('utf8'), 'PAGE0001');
  // 包内没有块号，也不会带出页 1 或第三段。
  assert.equal(JSON.stringify(pkg).includes('multi'), false);
  assert.equal(JSON.stringify(pkg).includes('PAGE0002'), false);
});

test('块复用后，已保存版本的页进入待补证；审计中确认页与待补证页分开', () => {
  const { store, policy, engine } = freshScenario();
  store.overwriteBlock('shared', 'NEW00000');
  const audit = policy.audit('g1', store, { versionId: 'v1@4', at: 10 });
  assert.deepEqual(audit.confirmed, []);
  assert.deepEqual(audit.holes, [1]);
  assert.deepEqual(audit.proof_needed, [0, 2]);
  // 正文页都待补证时，包里只剩空洞，不会用零值补上。
  const { package: pkg, report } = engine.exportAndDeliver({ grantId: 'g1', versionId: 'v1@4', at: 10 });
  assert.deepEqual(report.delivered.map((item) => item.page), [1]);
  assert.deepEqual(pkg.pending, [{ page: 0, reason: 'digest-mismatch' }, { page: 2, reason: 'digest-mismatch' }]);
  assert.equal(pkg.pages.some((item) => item.page === 0), false);
});

test('撤销后尚未领取的页不随新包交付，已交付范围保留', () => {
  const { store, policy, engine } = freshScenario();
  policy.addGrant({ id: 'g2', volume: 'v1', audience: 'support', pages: [0, 2], until: 30 });
  const prepared = engine.prepareExport({ grantId: 'g2', versionId: 'v1@4', at: 11 });
  policy.withdrawPage('v1', 2, 12);
  const { package: pkg, report } = engine.deliver(prepared.package, { at: 12 });
  assert.deepEqual(report.delivered.map((item) => item.page), [0]);
  assert.deepEqual(report.withheld, [{ page: 2, reason: 'page-withdrawn' }]);
  assert.deepEqual(policy.deliveredPages('g2'), [0]);
  // 撤销后不再随包发出的页不能假装成空页或正文。
  assert.equal(pkg.pages.some((item) => item.page === 2), false);
  assert.deepEqual(pkg.pending.find((item) => item.page === 2),
    { page: 2, reason: 'page-withdrawn', withheld: true });

  // 另一次导出即使重新组包，也拿不到已撤销的页；已领页仍在台账中。
  assert.deepEqual(policy.deliveredPages('g2'), [0]);
  assert.throws(
    () => engine.exportAndDeliver({ grantId: 'g2', versionId: 'v1@4', at: 13 }),
    /没有可交付的页/,
  );
  // 页 2 现在只能以待补证/收回状态出现，不能作为空页。
  assert.deepEqual(policy.audit('g2', store, { versionId: 'v1@4', at: 12 }).excluded
    .map((item) => [item.page, item.state]), [[2, 'withdrawn']]);
});

test('整条授权撤销后组包被拒，已有台账不回滚', () => {
  const { policy, engine } = freshScenario();
  engine.exportAndDeliver({ grantId: 'g1', versionId: 'v1@4', at: 10 });
  policy.revokeGrant('g1', 12);
  assert.throws(
    () => engine.prepareExport({ grantId: 'g1', versionId: 'v1@4', at: 12 }),
    /已被撤销/,
  );
  assert.deepEqual(policy.deliveredPages('g1'), [0, 1, 2]);
});

test('快照外的页即使被授权也不出包', () => {
  const { policy, engine } = freshScenario();
  policy.addGrant({ id: 'g3', volume: 'v1', audience: 'x', pages: [0, 9], until: 10 });
  const result = engine.prepareExport({ grantId: 'g3', versionId: 'v1@4', at: 1 });
  assert.deepEqual(result.package.pending, [{ page: 9, reason: 'not-in-snapshot' }]);
  assert.deepEqual(result.package.pages.map((item) => item.page), [0]);
});

test('组包后、交付前块被释放或改写，该页不再随包交付', () => {
  const store = new SourceStore();
  store.putBlock({ id: 'keep', owner: 'line-a', bytes: 'KEEP0001' });
  store.putBlock({ id: 'gone', owner: 'line-a', bytes: 'GONE0001' });
  store.putBlock({ id: 'edit', owner: 'line-a', bytes: 'EDIT0001' });
  store.createVolume({ id: 'v1', owner: 'line-a', page_bytes: 8, pages: { 0: 'keep', 1: 'gone', 2: 'edit' }, epoch: 1 });
  store.saveVersion('v1');
  const policy = new Policy({ grants: [{ id: 'g', volume: 'v1', audience: 'x', pages: [0, 1, 2], until: 20 }] });
  const engine = new Engine({ store, policy });

  const prepared = engine.prepareExport({ grantId: 'g', versionId: 'v1@1', at: 5 });
  assert.deepEqual(prepared.package.pages.map((item) => item.page), [0, 1, 2]);
  store.releaseBlock('gone', { changeTo: 'NEW00001', newOwner: 'line-b' });
  store.overwriteBlock('edit', 'EVIL0001');

  const { package: pkg, report } = engine.deliver(prepared.package, { at: 6 });
  assert.deepEqual(report.delivered, [{ page: 0, state: 'data' }]);
  assert.deepEqual(report.withheld, [
    { page: 1, reason: 'block-unavailable' },
    { page: 2, reason: 'digest-mismatch' },
  ]);
  // 被释放/改写的页既不在正文里，也没有被改写成空洞或零值。
  assert.deepEqual(pkg.pages.map((item) => item.page), [0]);
  assert.deepEqual(pkg.pending, [
    { page: 1, reason: 'block-unavailable', withheld: true },
    { page: 2, reason: 'digest-mismatch', withheld: true },
  ]);
  const audit = policy.audit('g', store, { versionId: 'v1@1', at: 6 });
  assert.deepEqual(audit.confirmed, [0]);
  assert.deepEqual(audit.proof_needed, [1, 2]);
});

test('候选包被改动或冒充别版本时不能交付', () => {
  const { store, policy, engine } = (() => {
    const s = new SourceStore();
    s.putBlock({ id: 'b1', owner: 'line-a', bytes: 'AAAA0001' });
    s.peek = null;
    s.createVolume({ id: 'v1', owner: 'line-a', page_bytes: 8, pages: { 0: 'b1' }, epoch: 1 });
    s.saveVersion('v1');
    const p = new Policy({ grants: [{ id: 'g', volume: 'v1', audience: 'x', pages: [0], until: 20 }] });
    return { store: s, policy: p, engine: new Engine({ store: s, policy: p }) };
  })();
  const prepared = engine.prepareExport({ grantId: 'g', versionId: 'v1@1', at: 5 });
  // 改动候选包正文。
  const tampered = { ...prepared.package, pages: prepared.package.pages.map((item) => ({
    ...item, bytes: Buffer.from('EVIL0001').toString('base64'),
  })) };
  assert.throws(() => engine.deliver(tampered, { at: 6 }), (error) => error.code === 'digest-mismatch');

  // 冒充另一个快照号，并重算摘要让完整性检查通过，仍应按版本不匹配拒绝。
  const { canonicalJson, digest } = require('../src/bytes.cjs');
  const { digest: _d, scope, ...body } = prepared.package;
  const relabeledBody = { ...body, grant: { ...body.grant, version: 'v1@1-fake' } };
  const relabeled = { ...relabeledBody, digest: digest(canonicalJson(relabeledBody)), scope };
  assert.throws(() => engine.deliver(relabeled, { at: 6 }), (error) => error.code === 'version-not-allowed');
});
