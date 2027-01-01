// NODE_PATH=.work/tests/node_modules node --test tests/review-catchup.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('menu keyword table has no duplicate keys', () => {
  const src = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/menu-easywrt.js'), 'utf8');
  const block = src.slice(src.indexOf('const KEYWORDS = {'), src.indexOf('\n};', src.indexOf('const KEYWORDS = {')));
  const keys = [...block.matchAll(/^\t'([^']+)':/gm)].map((m) => m[1]);
  assert.equal(new Set(keys).size, keys.length, keys.join(', '));
});
