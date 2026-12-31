// NODE_PATH=.work/tests/node_modules node --test tests/latency-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const source = fs.readFileSync(path.join(resources, 'cortex/latency.js'), 'utf8');

function format(...args) {
  return this.replace(/%[sd]/g, () => args.shift());
}
String.prototype.format ||= format;

function makeDom() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/dashboard' });
  const { window } = dom;
  const { document } = window;
  window.matchMedia = () => ({ matches: true, addEventListener() {} });
  window.requestAnimationFrame = () => 0;
  Object.defineProperty(document, 'hidden', { value: true, configurable: true });
  window.String.prototype.format = format;
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null) el.setAttribute(key, val);
    }
    el.append(...[children].flat(Infinity).filter((x) => x != null && x !== false));
    return el;
  }
  return { window, document, E };
}

function loadLatency({ status, history, icons, setTargets, refreshIcon } = {}) {
  const { window, document, E } = makeDom();
  const calls = [];
  const impl = {
    status: status || (() => Promise.resolve({ targets: [] })),
    history: history || (() => Promise.resolve({ points: [] })),
    icons: icons || (() => Promise.resolve({ icons: {} })),
    set_targets: setTargets || (() => Promise.resolve({ ok: true, targets: [] })),
    refresh_icon: refreshIcon || (() => Promise.resolve({ ok: true, pending: true })),
  };
  const rpc = {
    declare: ({ object, method }) => {
      calls.push(['declare', object, method]);
      return (...args) => {
        calls.push(['call', object, method, ...args]);
        return Promise.resolve().then(() => impl[method](...args));
      };
    },
  };
  const element = () => E('div');
  const data = {
    fmtMs: (v) => v == null ? '-' : `${v} ms`,
    ago: (t, fallback) => t ? `${t}s ago` : (fallback ?? '-'),
    icon: () => element(),
    store: () => null,
    IP4: /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/,
    HOSTNAME: /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i,
    isIp6: (h) => h.includes(':'),
    DATETIME: {},
  };
  const chart = {
    create: () => ({ node: element(), update() {}, tip: element(), legend: element() }),
  };
  const recognition = { app: () => E('span', { class: 'ew-mark' }) };
  const dom = {
    content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter((x) => x != null && x !== false)),
  };
  const poll = { add() {} };
  const ui = { showModal: () => E('div'), hideModal() {} };
  const set = {
    info: (text) => E('div', { class: 'info' }, [text]),
  };
  const baseclass = {
    extend: (o) => {
      function C(...args) { if (typeof this.__init__ == 'function') this.__init__(...args); }
      Object.assign(C, o);
      Object.assign(C.prototype, o);
      return C;
    },
  };
  const env = {
    baseclass,
    dom, rpc, poll, ui, data, chart, recognition, E, window, document,
    _: (s) => s,
    L: { url: (x) => '/' + x },
  };
  const mod = Function(...Object.keys(env), source)(...Object.values(env));
  return { mod, env, E, window, document, calls, set };
}

test('latency helper loads independently and only declares its own RPC object', () => {
  const { mod, calls } = loadLatency();
  assert.deepEqual(calls.map((c) => c.slice(1)), [
    ['cortex.latency', 'status'],
    ['cortex.latency', 'history'],
    ['cortex.latency', 'icons'],
    ['cortex.latency', 'set_targets'],
    ['cortex.latency', 'refresh_icon'],
  ]);
  for (const key of ['widget', 'status', 'history', 'settings', 'fmt', 'GOOD', 'FAIR'])
    assert.ok(key in mod, key);
  assert.equal(mod.GOOD, 50);
  assert.equal(mod.FAIR, 150);
  assert.equal(mod.fmt.level({ current: 40, loss: 0 }), 'good');
  assert.equal(mod.fmt.level({ current: 100, loss: 0 }), 'fair');
  assert.equal(mod.fmt.level({ current: 200, loss: 0 }), 'poor');
  assert.equal(mod.fmt.level({ current: 40, loss: 12 }), 'poor');
  assert.equal(mod.fmt.level(null), 'none');
  assert.equal(mod.fmt.label('good'), 'Good');
  assert.doesNotMatch(source, /^'require (cortex\.speedtest|cortex\.accesspoints|cortex\.chanai|cortex\.nlbw|cortex\.storage|cortex\.activity)\b/m);
  assert.doesNotMatch(source, /\b(fetch|XMLHttpRequest|sendBeacon)\s*\(/);
});

test('status handles missing RPC and malformed responses safely', async () => {
  let result = await loadLatency({ status: () => Promise.reject(new Error('RPC unavailable')) }).mod.status();
  assert.equal(result, null);

  for (const bad of [null, undefined, [], 'nope', {}, { targets: 'bad' }, { targets: null }]) {
    const { mod } = loadLatency({ status: () => Promise.resolve(bad) });
    assert.equal(await mod.status(), null, JSON.stringify(bad));
  }

  const { mod } = loadLatency({
    status: () => Promise.resolve({
      targets: [null, 5, { id: 'bad' }, {
        id: 'ok', host: 'example.com', name: '', enabled: true, method: 'bogus',
        current: 'bad', avg: 'bad', min: null, max: 'bad', jitter: 'bad', loss: 'bad',
        samples: 'bad', spark: 'bad', icon: { state: 'bogus', mtime: 'bad' },
      }],
      intervals: 'bad', interval: 'bad', max: 'bad', tcp_port: 'bad',
      enabled: '1', running: 'yes', defaults: [null, { id: 'g', name: 'Google', host: 'google.com' }],
    }),
  });
  const st = await mod.status();
  assert.ok(st);
  assert.equal(st.enabled, true);
  assert.equal(st.running, false);
  assert.equal(st.interval, 60);
  assert.deepEqual(st.intervals, [30, 60, 120, 300]);
  assert.equal(st.max, 6);
  assert.equal(st.tcp_port, 443);
  assert.equal(st.targets.length, 1);
  assert.deepEqual(st.defaults.map((t) => t.id), ['g']);
  const t = st.targets[0];
  assert.equal(t.name, 'example.com');
  assert.equal(t.method, 'auto');
  assert.equal(t.current, null);
  assert.equal(t.samples, 0);
  assert.deepEqual(t.spark, []);
  assert.deepEqual(t.icon, { state: 'none', mtime: null, type: null, error: null, stale: false });
});

test('widget stays hidden without a usable status and does not poll', async () => {
  for (const status of [
    () => Promise.reject(new Error('missing daemon RPC')),
    () => Promise.resolve(null),
    () => Promise.resolve({ targets: 'bad' }),
  ]) {
    const { mod } = loadLatency({ status });
    const w = mod.widget();
    assert.equal(await w.load(), false);
    assert.equal(w.node.hidden, true);
    assert.equal(w.bar.hidden, true);
    assert.equal(w.list.children.length, 0);
  }
});

test('widget tolerates malformed targets, stopped daemon and malformed history', async () => {
  let current = {
    targets: [
      null,
      {
        id: 'ok', host: 'example.com', name: 'Example', enabled: true,
        current: 'bad', loss: 'bad', samples: 'bad', spark: 'bad',
        icon: { state: 'ok', mtime: 'bad' },
      },
    ],
    intervals: [60], interval: 60, max: 6, tcp_port: 443,
    enabled: false, running: false, updated: 'bad',
  };
  const { mod } = loadLatency({
    status: () => Promise.resolve(current),
    history: () => Promise.resolve({ points: 'bad' }),
  });
  const w = mod.widget();
  assert.equal(await w.load(), true);
  assert.equal(w.node.hidden, false);
  assert.equal(w.bar.hidden, false);
  assert.match(w.list.textContent, /Example/);
  assert.match(w.list.textContent, /Periodic latency probes are off/);
  assert.match(w.list.textContent, /Off/);
  assert.doesNotMatch(w.list.textContent, /Collecting…/);
  assert.match(w.bar.textContent, /Latency monitoring is off/);
  assert.doesNotMatch(w.bar.textContent, /Example/);

  w.range = '24h';
  await w.loadHist(true);
  assert.deepEqual(w.hist.ok.points, []);
  assert.doesNotThrow(() => w.draw());

  current = {
    targets: [{ id: 'ok', host: 'example.com', name: 'Example', enabled: true, current: 12.3, loss: 0, samples: 1, spark: [[1700000000, 12.3, 0]] }],
    intervals: [60], interval: 60, max: 6, tcp_port: 443, enabled: true, running: true,
  };
  assert.equal(await w.refresh(), true);
  assert.match(w.bar.textContent, /Example/);
});

test('settings and editor tolerate absent or malformed status', () => {
  const { mod, set } = loadLatency();
  const empty = mod.settings(set, null);
  assert.ok(empty.classList.contains('u-lat-ed') === false);
  assert.ok(empty.querySelector('.u-lat-ed'));
  assert.equal(empty.querySelectorAll('.u-lat-erow').length, 0);
  assert.match(empty.textContent, /No targets/);

  const malformed = mod.settings(set, {
    targets: [null, { id: 'ok', host: 'example.com', name: 'Example', enabled: true }],
    intervals: [60], interval: 60, max: 6, tcp_port: 443, defaults: [],
  });
  assert.equal(malformed.querySelectorAll('.u-lat-erow').length, 1);
  assert.equal(malformed.querySelector('.u-lat-ef-host input').value, 'example.com');
});

test('latency method is under a collapsed Advanced section per target and saves', async () => {
  const saved = [];
  const status = {
    targets: [{ id: 'ok', name: 'Example', host: 'example.com', enabled: true, method: 'auto' }],
    intervals: [60], interval: 60, max: 6, tcp_port: 443, enabled: true, defaults: [],
  };
  const { mod, set, document } = loadLatency({
    status: () => Promise.resolve(status),
    setTargets: (targets) => { saved.push(targets); return Promise.resolve({ ok: true, targets }); },
  });
  const wrap = mod.settings(set, status);
  const details = wrap.querySelector('.u-lat-erow details.u-lat-adv');
  assert.ok(details);
  assert.equal(details.open, false);
  assert.match(details.querySelector('summary').textContent, /Advanced/);
  assert.match(details.textContent, /host ignores ping/);
  const sel = details.querySelector('select');
  assert.equal(sel.value, 'auto');
  assert.deepEqual([...sel.options].map((o) => o.value), ['auto', 'icmp', 'tcp']);
  assert.match(sel.options[2].textContent, /Connection test \(TCP 443\)/);
  sel.value = 'tcp';
  sel.dispatchEvent(new document.defaultView.Event('change', { bubbles: true }));
  wrap.querySelector('.u-sacts button').click();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(saved.length, 1);
  assert.equal(saved[0][0].method, 'tcp');
});

test('latency details show the method the router really used', async () => {
  const status = {
    targets: [{ id: 'ok', name: 'Example', host: 'example.com', enabled: true, method: 'auto', probe: 'tcp',
      current: 12, samples: 1, spark: [[1700000000, 12, 0]] }],
    intervals: [60], interval: 60, max: 6, tcp_port: 443, enabled: true, running: true,
  };
  const { mod } = loadLatency({ status: () => Promise.resolve(status) });
  const w = mod.widget();
  assert.equal(await w.load(), true);
  w.toggle('ok');
  assert.match(w.list.textContent, /Method used/);
  assert.match(w.list.textContent, /TCP handshake to port 443/);
});
