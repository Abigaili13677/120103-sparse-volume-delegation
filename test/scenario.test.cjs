'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadScenario } = require('../src/index.cjs');

test('登记资料可装载为源端存储与策略', () => {
  const { store, policy } = loadScenario(`${__dirname}/../records`);
  const version = store.latestVersion('v1');
  assert.equal(version.id, 'v1@4');
  assert.equal(policy.grant('diagnostic').audience, 'support');
  // 页 0、1 在早期来件中有效；页 3 在 later 来件时已被收回。
  const claims = policy.claimLog;
  assert.deepEqual(
    claims.map((item) => [item.receipt, item.page, item.ok, item.reason]),
    [
      ['early', 0, true, null],
      ['later', 1, true, null],
      ['later', 3, false, 'page-withdrawn'],
    ],
  );
});

test('快照版本只固定页内窗口，不随块复用而改变', () => {
  const { store } = loadScenario(`${__dirname}/../records`, { replayReceipts: false });
  const before = store.readVersionPage('v1@4', 3);
  assert.equal(before.state, 'data');
  assert.equal(before.bytes.toString('utf8'), 'ODD04402');

  store.overwriteBlock('block-b', 'NEW06603');
  const after = store.readVersionPage('v1@4', 3);
  assert.equal(after.state, 'unproven');
  assert.equal(after.reason, 'digest-mismatch');
  // 不能以零值或新内容冒充旧页。
  assert.equal(after.bytes, null);

  store.releaseBlock('block-b', { changeTo: 'NEW06603', newOwner: 'line-b' });
  const released = store.readVersionPage('v1@4', 3);
  assert.equal(released.state, 'unproven');
  assert.equal(released.reason, 'block-unavailable');
});
