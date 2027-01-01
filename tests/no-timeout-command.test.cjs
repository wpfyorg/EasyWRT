'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../overlay');
const command = /(?:^|[\s;|&(`])\/?(?:usr\/bin\/)?timeout\s+-/;

function files(dir) {
  let out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out = out.concat(files(p));
    else if (/\.(uc|js|sh|py|init)$/.test(ent.name) || ent.name.startsWith('cortex-') || ent.name.startsWith('easywrt-'))
      out.push(p);
  }
  return out;
}

test('overlay does not call the timeout command', () => {
  const bad = [];
  for (const file of files(root)) {
    const text = fs.readFileSync(file, 'utf8');
    if (command.test(text))
      bad.push(path.relative(root, file));
  }
  assert.deepEqual(bad, [], 'timeout command is not available in release images');
});
