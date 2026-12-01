'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  listDeliveries, openDelivery, ownerOf, writeDelivery, writeDeliveryIn,
} = require('../src/directory.cjs');

function fakeDelivery(audience, packageId, pages = [0]) {
  return {
    package_id: packageId,
    grant: { audience },
    delivered_at: 5,
    scope: { grant: { audience } },
    pages: pages.map((page) => ({ page, state: 'data', bytes: null, digest: null, length: 0 })),
  };
}

test('共用父目录按租户列举，不列另一租户的目录名或包内容', () => {
  const root = mkdtempSync(join(tmpdir(), 'dirs-'));
  try {
    writeDeliveryIn(root, 'pkg-alpha-1', fakeDelivery('alpha', 'pkg-alpha-1', [0, 1]), { grant: 'a' });
    writeDeliveryIn(root, 'pkg-alpha-2', fakeDelivery('alpha', 'pkg-alpha-2', [2]), { grant: 'a' });
    writeDeliveryIn(root, 'pkg-beta-1', fakeDelivery('beta', 'pkg-beta-1', [9]), { grant: 'b' });
    mkdirSync(join(root, 'stray'));

    const alpha = listDeliveries(root, 'alpha');
    assert.deepEqual(alpha.map((item) => item.directory), ['pkg-alpha-1', 'pkg-alpha-2']);
    const serialized = JSON.stringify(alpha);
    assert.equal(serialized.includes('beta'), false);
    assert.equal(serialized.includes('pkg-beta-1'), false);
    assert.equal(serialized.includes('stray'), false);

    assert.deepEqual(listDeliveries(root, 'nobody'), []);
    assert.deepEqual(listDeliveries(join(root, 'missing'), 'alpha'), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('按租户打开交付，另一租户或损坏目录被拒', () => {
  const root = mkdtempSync(join(tmpdir(), 'dirs2-'));
  try {
    writeDelivery(join(root, 'ok'), fakeDelivery('alpha', 'pkg-1'), {});
    const opened = openDelivery(join(root, 'ok'), 'alpha');
    assert.equal(opened.package.package_id, 'pkg-1');
    assert.throws(() => openDelivery(join(root, 'ok'), 'beta'), (error) => error.code === 'tenant-mismatch');

    mkdirSync(join(root, 'broken'));
    assert.throws(() => openDelivery(join(root, 'broken'), 'alpha'), (error) => error.code === 'invalid-delivery');
    assert.equal(ownerOf(join(root, 'broken')), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('已归属的交付目录拒绝覆盖，避免把别人领过的包换掉', () => {
  const root = mkdtempSync(join(tmpdir(), 'dirs3-'));
  try {
    writeDelivery(join(root, 'one'), fakeDelivery('alpha', 'pkg-1'), {});
    const before = readFileSync(join(root, 'one', 'package.json'), 'utf8');
    assert.throws(
      () => writeDelivery(join(root, 'one'), fakeDelivery('alpha', 'pkg-1'), {}),
      (error) => error.code === 'already-exists',
    );
    assert.throws(
      () => writeDelivery(join(root, 'one'), fakeDelivery('beta', 'pkg-9'), {}),
      (error) => error.code === 'tenant-mismatch',
    );
    assert.equal(readFileSync(join(root, 'one', 'package.json'), 'utf8'), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('包编号不能借路径跳出交付目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'dirs4-'));
  try {
    assert.throws(
      () => writeDeliveryIn(root, '../escape', fakeDelivery('alpha', 'pkg'), {}),
      (error) => error.code === 'invalid-package-id',
    );
    assert.throws(
      () => writeDeliveryIn(root, 'a/b', fakeDelivery('alpha', 'pkg'), {}),
      (error) => error.code === 'invalid-package-id',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('普通文件与无归属目录不会被当成交付', () => {
  const root = mkdtempSync(join(tmpdir(), 'dirs5-'));
  try {
    writeFileSync(join(root, 'note.txt'), 'alpha');
    mkdirSync(join(root, 'plain'));
    writeFileSync(join(root, 'plain', 'package.json'), '{not json');
    writeFileSync(join(root, 'plain', 'scope.json'), '{}');
    assert.deepEqual(listDeliveries(root, 'alpha'), []);
    assert.throws(() => openDelivery(join(root, 'plain'), 'alpha'), /不是有效交付/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
