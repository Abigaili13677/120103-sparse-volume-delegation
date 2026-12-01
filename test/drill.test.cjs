'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');

test('合成演练可重复通过', () => {
  const output = execFileSync(process.execPath, [join(__dirname, '..', 'examples', 'drill.cjs')], {
    encoding: 'utf8',
  });
  assert.match(output, /演练完成/);
  assert.match(output, /待补证 0/);
  assert.match(output, /页 4 被拒/);
});
