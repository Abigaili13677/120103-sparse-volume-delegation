'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Receiver } = require('../src/receiver.cjs');

const CLI = join(__dirname, '..', 'src', 'cli.cjs');
const RECORDS = join(__dirname, '..', 'records');
const NODE = process.execPath;

function run(args) {
  return execFileSync(NODE, [CLI, ...args], { encoding: 'utf8' });
}

test('CLI 导出后由独立进程接收只读获准页', () => {
  // 登记来件已声称在 19/21 分钟领过页 0、1，所以这里另建一条面向同一收方的审计授权，
  // 避免把“重发已交付页”当成正常演练；授权仍只覆盖原快照的页 0、1、3。
  const out = mkdtempSync(join(tmpdir(), 'delegate-'));
  const records = mkdtempSync(join(tmpdir(), 'records-'));
  try {
    for (const name of ['volumes', 'grants', 'receipts']) {
      writeFileSync(
        join(records, `${name}.json`),
        readFileSync(join(RECORDS, `${name}.json`)),
      );
    }
    const grants = JSON.parse(readFileSync(join(records, 'grants.json'), 'utf8'));
    grants.push({
      id: 'drill', volume: 'v1', audience: 'drill-team', version: 'v1@4',
      pages: [0, 1, 3], until: 40, media_budget_bytes: 16,
    });
    writeFileSync(join(records, 'grants.json'), JSON.stringify(grants));

    const report = JSON.parse(run([
      'export', '--grant', 'drill', '--at', '18', '--out', out, '--directory', records,
    ]));
    assert.deepEqual(report.delivered, [
      { page: 0, state: 'data' },
      { page: 1, state: 'hole' },
      { page: 3, state: 'data' },
    ]);
    assert.deepEqual(report.skipped, []);
    assert.equal(report.bytes_used, 16);

    // 出件目录只有包、范围和报告，没有源端资料或别卷内容。
    assert.deepEqual(readdirSync(out).sort(), ['package.json', 'report.json', 'scope.json']);
    const all = ['package.json', 'scope.json', 'report.json']
      .map((name) => readFileSync(join(out, name), 'utf8')).join('\n');
    for (const secret of ['block-a', 'block-b', 'block-c', 'v2', 'EVN05501', 'line-b']) {
      assert.equal(all.includes(secret), false, `出件不应包含 ${secret}`);
    }
    for (const name of readdirSync(out)) {
      assert.equal(statSync(join(out, name)).mode & 0o077, 0, `${name} 不应对其他用户可读`);
    }

    // 接收进程只拿到包和范围，按明确列出的页读取。
    const received = JSON.parse(run([
      'receive', '--package', join(out, 'package.json'), '--scope', join(out, 'scope.json'),
      '--pages', '0,1,3', '--audience', 'drill-team', '--now', '19',
    ]));
    assert.deepEqual(received.pages, [
      { page: 0, state: 'data', bytes: 'ODD04401' },
      { page: 1, state: 'hole', bytes: null },
      { page: 3, state: 'data', bytes: 'ODD04402' },
    ]);

    // 不在范围的页不能读；包也不能被用来探测它。
    const denied = JSON.parse(run([
      'receive', '--package', join(out, 'package.json'), '--scope', join(out, 'scope.json'),
      '--pages', '2', '--audience', 'drill-team', '--now', '19',
    ]));
    assert.equal(denied.pages[0].error, 'page-not-allowed');
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(records, { recursive: true, force: true });
  }
});

test('CLI 导出会被媒体预算限制，只写选中页', () => {
  const out = mkdtempSync(join(tmpdir(), 'budget-'));
  const records = mkdtempSync(join(tmpdir(), 'budget-rec-'));
  try {
    for (const name of ['volumes', 'grants', 'receipts']) {
      writeFileSync(join(records, `${name}.json`), readFileSync(join(RECORDS, `${name}.json`)));
    }
    const grants = JSON.parse(readFileSync(join(records, 'grants.json'), 'utf8'));
    grants.push({ id: 'budget', volume: 'v1', audience: 'budget-team', pages: [0, 1, 3], until: 20, media_budget_bytes: 8 });
    writeFileSync(join(records, 'grants.json'), JSON.stringify(grants));
    const report = JSON.parse(run([
      'export', '--grant', 'budget', '--at', '18', '--out', out, '--directory', records,
    ]));
    // 诊断授权预算 16 字节，正文为页 0 与页 3 共 16 字节。
    const pkg = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8'));
    const bodyBytes = pkg.pages
      .filter((item) => item.state === 'data')
      .reduce((sum, item) => sum + Buffer.from(item.bytes, 'base64').length, 0);
    assert.ok(bodyBytes <= 8);
    assert.equal(bodyBytes, report.bytes_used);
    assert.deepEqual(report.skipped, [{ page: 3, reason: 'media-budget-exceeded' }]);
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(records, { recursive: true, force: true });
  }
});

test('CLI 审计在块复用后把页归入待补证', () => {
  // 用登记资料的真实形状构造一份临时目录：块复用记录由 receipts 描述。
  const out = execFileSync(NODE, ['-e', `
    const { loadScenario } = require(${JSON.stringify(join(__dirname, '..', 'src', 'index.cjs'))});
    const s = loadScenario(${JSON.stringify(RECORDS)}, { replayReceipts: false });
    s.store.overwriteBlock('block-b', 'NEW06603');
    console.log(JSON.stringify(s.policy.audit('diagnostic', s.store, { versionId: 'v1@4', at: 18 })));
  `], { encoding: 'utf8' });
  const audit = JSON.parse(out);
  assert.deepEqual(audit.confirmed, [0]);
  assert.deepEqual(audit.holes, [1]);
  assert.deepEqual(audit.proof_needed, [3]);
});

test('接收端读取超出范围时给出原因而不是数据', () => {
  const out = mkdtempSync(join(tmpdir(), 'scope-'));
  const records = mkdtempSync(join(tmpdir(), 'scope-rec-'));
  try {
    for (const name of ['volumes', 'grants', 'receipts']) {
      writeFileSync(join(records, `${name}.json`), readFileSync(join(RECORDS, `${name}.json`)));
    }
    const grants = JSON.parse(readFileSync(join(records, 'grants.json'), 'utf8'));
    grants.push({ id: 'scope', volume: 'v1', audience: 'scope-team', pages: [0, 1, 3], until: 20, media_budget_bytes: 16 });
    writeFileSync(join(records, 'grants.json'), JSON.stringify(grants));
    run(['export', '--grant', 'scope', '--at', '18', '--out', out, '--directory', records]);
    const pkg = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8'));
    const scope = JSON.parse(readFileSync(join(out, 'scope.json'), 'utf8'));
    // 用自己的范围装入 A 包，再把页 2 塞进去：完整性先被包摘要拦下。
    const receiver = new Receiver(scope);
    assert.throws(() => receiver.accept({ ...pkg, pages: [...pkg.pages, { page: 2, state: 'hole', length: 0, digest: null, bytes: null }] }));
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(records, { recursive: true, force: true });
  }
});

test('交付目录按租户列举，另一租户看不到', () => {
  const root = mkdtempSync(join(tmpdir(), 'root-'));
  const records = mkdtempSync(join(tmpdir(), 'root-rec-'));
  try {
    for (const name of ['volumes', 'grants', 'receipts']) {
      writeFileSync(join(records, `${name}.json`), readFileSync(join(RECORDS, `${name}.json`)));
    }
    const grants = JSON.parse(readFileSync(join(records, 'grants.json'), 'utf8'));
    grants.push({ id: 'mine', volume: 'v1', audience: 'mine', pages: [0], until: 20 });
    grants.push({ id: 'theirs', volume: 'v1', audience: 'theirs', pages: [3], until: 20 });
    writeFileSync(join(records, 'grants.json'), JSON.stringify(grants));
    run(['export', '--grant', 'mine', '--at', '5', '--out', join(root, 'mine'), '--directory', records]);
    run(['export', '--grant', 'theirs', '--at', '5', '--out', join(root, 'theirs'), '--directory', records]);

    const mine = JSON.parse(run(['list', '--root', root, '--audience', 'mine']));
    assert.equal(mine.length, 1);
    assert.equal(mine[0].directory, 'mine');
    const serialized = JSON.stringify(mine);
    assert.equal(serialized.includes('theirs'), false);
    assert.equal(serialized.includes('ODD04402'), false);

    // 拿别租户的目录名来读也不行。
    assert.throws(() => run(['receive', '--delivery', join(root, 'theirs'), '--audience', 'mine', '--pages', '3', '--now', '6']));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(records, { recursive: true, force: true });
  }
});
