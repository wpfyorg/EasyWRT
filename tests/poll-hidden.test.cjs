'use strict';
const fs = require('fs'), path = require('path'), test = require('node:test'), assert = require('node:assert');
const { JSDOM } = require('jsdom');
const root = path.join(__dirname, '..', 'overlay/www/luci-static/resources');

test('data.poll skips ticks while the document is hidden and refreshes once when visible', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/cortex/devices' });
  const { window } = dom, { document } = window;
  let hidden = true, now = 100000;
  Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });
  class FakeDate extends Date { static now() { return now; } }
  let tickFn = null, active = true;
  const poll = { add(fn) { tickFn = fn; return { stop() {} }; }, active: () => active };
  const rpc = { declare: () => async () => ({}) };
  const baseclass = { extend: (o) => o };
  const L = { require: () => Promise.reject(new Error('absent')) };
  let src = fs.readFileSync(path.join(root, 'cortex/data.js'), 'utf8');
  const deps = { baseclass, models: {}, rpc, poll, uci: {}, L };
  const re = /^'require ([^']+?)(?: as ([^']+))?';$/gm;
  let m;
  while ((m = re.exec(src))) {
    const alias = m[2] || m[1].split('.').pop().replace(/-/g, '_');
    deps[alias] = deps[m[1]] ?? {};
  }
  src = src.replace(re, '');
  const data = Function('window', 'document', '_', 'Date', 'Promise', ...Object.keys(deps), src)(
    window, document, (s) => s, FakeDate, Promise, ...Object.values(deps));

  let calls = 0;
  data.poll(() => { calls++; }, 5);
  now += 10000;
  await tickFn();
  assert.equal(calls, 0, 'hidden tick does nothing');

  hidden = false;
  now += 1000;
  document.dispatchEvent(new window.Event('visibilitychange'));
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, 'becoming visible refreshes once');

  now += 5000;
  await tickFn();
  assert.equal(calls, 2, 'visible tick resumes polling');

  active = false;
  hidden = true;
  document.dispatchEvent(new window.Event('visibilitychange'));
  hidden = false;
  document.dispatchEvent(new window.Event('visibilitychange'));
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 2, 'stopped polling stays stopped when the tab is shown');
  dom.window.close();
});
