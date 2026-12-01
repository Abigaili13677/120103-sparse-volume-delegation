'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildExportPackage } = require('../src/exporter.cjs');
const { Receiver, RejectError } = require('../src/receiver.cjs');
const { loadScenario } = require('../src/index.cjs');

function realPackage() {
  const { store, policy } = loadScenario(`${__dirname}/../records`, { replayReceipts: false });
  // 用未占用的新授权，保证页 0、1、3 都可领。
  policy.addGrant({ id: 'audit-view', volume: 'v1', audience: 'support', pages: [0, 1, 3], until: 30 });
  const { package: pkg } = buildExportPackage({
    policy, store, grantId: 'audit-view', versionId: 'v1@4', at: 5, packageId: 'p-real',
  });
  return { pkg, scope: pkg.scope, policy, store };
}

function tamper(pkg, mutate) {
  const copy = JSON.parse(JSON.stringify(pkg));
  const { digest: _old, ...body } = copy;
  const scope = body.scope;
  delete body.scope;
  mutate(body);
  const { digest } = require('../src/bytes.cjs');
  return { ...body, digest: digest(require('../src/bytes.cjs').canonicalJson(body)), scope };
}

test('接收方独立验证正文、空洞和窗口摘要', () => {
  const { pkg, scope } = realPackage();
  const receiver = new Receiver(scope, { expectedAudience: 'support' }).accept(pkg);
  assert.deepEqual(receiver.readPage(0), { page: 0, state: 'data', bytes: 'ODD04401' });
  assert.deepEqual(receiver.readPage(1), { page: 1, state: 'hole', bytes: null });
  assert.deepEqual(receiver.readPage(3), { page: 3, state: 'data', bytes: 'ODD04402' });
  assert.deepEqual(receiver.list().map((item) => item.page), [0, 1, 3]);
});

test('未获授权的页不能读，也不会被当成空页', () => {
  const { pkg, scope } = realPackage();
  const receiver = new Receiver(scope).accept(pkg);
  assert.throws(() => receiver.readPage(2), (error) => {
    assert.equal(error.code, 'page-not-allowed');
    return true;
  });
});

test('包缺页时读取明确报“未交付”而不是零值', () => {
  const { pkg, scope } = realPackage();
  const partial = tamper(pkg, (body) => {
    body.pages = body.pages.filter((item) => item.page !== 3);
    body.skipped.push({ page: 3, reason: 'media-budget-exceeded' });
  });
  const receiver = new Receiver(scope).accept(partial);
  assert.equal(receiver.readPage(0).bytes, 'ODD04401');
  assert.throws(() => receiver.readPage(3), (error) => {
    assert.equal(error.code, 'not-delivered');
    return true;
  });
});

test('待补证页读取时报错，不能以零值冒充', () => {
  const { pkg, scope } = realPackage();
  const withPending = tamper(pkg, (body) => {
    body.pages = body.pages.filter((item) => item.page !== 3);
    body.pending.push({ page: 3, reason: 'digest-mismatch' });
  });
  const receiver = new Receiver(scope).accept(withPending);
  assert.throws(() => receiver.readPage(3), (error) => {
    assert.equal(error.code, 'page-unproven');
    return true;
  });
});

test('改动正文会导致摘要不符', () => {
  const { pkg, scope } = realPackage();
  const broken = JSON.parse(JSON.stringify(pkg));
  broken.pages[0].bytes = Buffer.from('EVIL0001').toString('base64');
  assert.throws(
    () => new Receiver(scope).accept(broken),
    (error) => error.code === 'digest-mismatch',
  );
});

test('摘要自洽但正文不属于被授权快照的包被拒', () => {
  const { pkg, scope } = realPackage();
  const forged = tamper(pkg, (body) => {
    const record = body.pages.find((item) => item.page === 0);
    const bytes = Buffer.from('EVIL0001');
    record.bytes = bytes.toString('base64');
    record.digest = require('../src/bytes.cjs').digest(bytes);
  });
  assert.throws(
    () => new Receiver(scope).accept(forged),
    (error) => error.code === 'page-not-proven',
  );
});

test('把正文页伪造成空洞会被拒', () => {
  const { pkg, scope } = realPackage();
  const forged = tamper(pkg, (body) => {
    const index = body.pages.findIndex((item) => item.page === 0);
    body.pages[index] = { page: 0, state: 'hole', length: 0, digest: null, bytes: null };
  });
  assert.throws(
    () => new Receiver(scope).accept(forged),
    (error) => error.code === 'hole-state-mismatch',
  );
});

test('夹带页外或未授权页会被拒', () => {
  const { pkg, scope } = realPackage();
  const forged = tamper(pkg, (body) => {
    body.pages.push({
      page: 2, state: 'data', length: 8, digest: require('../src/bytes.cjs').digest(Buffer.from('ODD04401')),
      bytes: Buffer.from('ODD04401').toString('base64'),
    });
  });
  assert.throws(() => new Receiver(scope).accept(forged), (error) => error.code === 'page-not-allowed');
});

test('拿别的授权范围配包会被拒', () => {
  const { pkg, scope, store, policy } = realPackage();
  policy.addGrant({ id: 'other', volume: 'v1', audience: 'line-b', pages: [0], until: 30 });
  const otherScope = policy.scopeFor('other', store.version('v1@4'));
  assert.throws(
    () => new Receiver(otherScope).accept(pkg),
    (error) => error.code === 'scope-mismatch',
  );
  assert.throws(
    () => new Receiver(scope, { expectedAudience: 'line-b' }).accept(pkg),
    (error) => error.code === 'wrong-audience',
  );
});

test('超预算包被拒', () => {
  const { pkg, scope } = realPackage();
  const forged = JSON.parse(JSON.stringify(pkg));
  forged.scope.grant.media_budget_bytes = 8;
  // 接收方持有同一份范围，所以包内范围也同步改动；包摘要覆盖范围之外的部分，仍能走到预算检查。
  const { canonicalJson, digest } = require('../src/bytes.cjs');
  const { digest: _d, scope: _s, ...body } = forged;
  forged.digest = digest(canonicalJson(body));
  assert.throws(
    () => new Receiver(forged.scope).accept(forged),
    (error) => error.code === 'media-budget-exceeded',
  );
});

test('撤销后发出的包被拒；撤销前交付的包仍可读', () => {
  const { store, policy } = loadScenario(`${__dirname}/../records`, { replayReceipts: false });
  policy.addGrant({ id: 'w', volume: 'v1', audience: 'support', pages: [0, 3], until: 30 });
  policy.withdrawPage('v1', 3, 12);
  const before = buildExportPackage({
    policy, store, grantId: 'w', versionId: 'v1@4', at: 11, packageId: 'p-before',
  }).package;
  const receiver = new Receiver(before.scope, { now: 13 }).accept(before);
  assert.equal(receiver.readPage(3).bytes, 'ODD04402');

  const late = buildExportPackage({
    policy, store, grantId: 'w', versionId: 'v1@4', at: 12, packageId: 'p-late',
  }).package;
  // 组包时撤销已生效，页 3 不会进包；即使手工塞回也会被拒。
  assert.equal(late.pages.some((item) => item.page === 3), false);
  const sneaky = tamper(late, (body) => {
    body.pages = body.pages.filter((item) => item.page !== 3);
    body.skipped = body.skipped.filter((item) => item.page !== 3);
    body.pending = body.pending.filter((item) => item.page !== 3);
    body.pages.push({
      page: 3, state: 'data', length: 8, digest: before.pages[1].digest, bytes: before.pages[1].bytes,
    });
  });
  assert.throws(
    () => new Receiver(sneaky.scope, { now: 13 }).accept(sneaky),
    (error) => error.code === 'page-withdrawn',
  );
});

test('拒绝范围里的页永远不能出包', () => {
  const { store, policy } = loadScenario(`${__dirname}/../records`, { replayReceipts: false });
  policy.addGrant({ id: 'd', volume: 'v1', audience: 'x', pages: [2], until: 30 });
  assert.throws(
    () => buildExportPackage({ policy, store, grantId: 'd', versionId: 'v1@4', at: 5, packageId: 'p' }),
    /没有可交付的页/,
  );
  assert.deepEqual(policy.audit('d', store, { versionId: 'v1@4', at: 5 }).excluded,
    [{ page: 2, state: 'denied', reason: 'denied-page' }]);
});

test('非法包给出稳定原因，不泄露它是否含其他页', () => {
  const { scope } = realPackage();
  for (const [pkg, code] of [
    [null, 'malformed-package'],
    [{ format: 'other/1' }, 'unknown-format'],
    [{ format: 'sparse-page-package/1' }, 'missing-digest'],
  ]) {
    assert.throws(() => new Receiver(scope).accept(pkg), (error) => {
      assert.ok(error instanceof RejectError);
      assert.equal(error.code, code);
      return true;
    });
  }
});
