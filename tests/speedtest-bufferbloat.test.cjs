// NODE_PATH=.work/tests/node_modules node --test tests/speedtest-bufferbloat.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/cortex/speedtest.js'), 'utf8');
String.prototype.format ||= function (...args) { return this.replace(/%%|%[sd]/g, (m) => m === '%%' ? '%' : args.shift()); };

function load() {
  const { window } = new JSDOM('<!doctype html><body></body>');
  const { document } = window;
  const E = (tag, attrs, children = []) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) if (typeof v === 'function') el.addEventListener(k, v); else if (v != null) el.setAttribute(k, v);
    el.append(...[children].flat(Infinity).filter((x) => x != null && x !== false));
    return el;
  };
  const rpc = { declare: () => () => Promise.resolve({}) };
  const dom = { content: (el, c) => el.replaceChildren(...[c].flat().filter((x) => x != null)) };
  const baseclass = { extend: (o) => o };
  const data = { fmtMbit: String, ago: String, fmtDateTime: String, vHHMM: () => true };
  const L = { url: (p) => '/' + p };
  const mod = Function('baseclass', 'dom', 'rpc', 'data', 'E', '_', 'window', 'document', 'L', source)(
    baseclass, dom, rpc, data, E, (s) => s, window, document, L);
  class Form {
    constructor() { this.v = {}; this.node = E('div'); }
    check(k, _l, v) { this.v[k] = v; }
    fold() { this.foldButton = document.createElement('button'); }
    select(k, _l, v) { this.v[k] = v; return { ctl: E('select') }; }
    input(k, _l, v) { this.v[k] = v; }
    values() { return { ...this.v }; }
    validate() { return true; }
    refresh() {}
  }
  const set = {
    Form,
    info: (c) => E('div', { class: 'u-sinfo' }, [ c ]),
    table: (cols, rows) => E('div', { class: 'table' }, rows.map((r) => E('div', {},
      cols.map(([h, fn]) => E('div', {}, [ E('span', {}, [ h ]), ' ', fn(r) ])))))
  };
  const sched = { enabled: false, interval: 'daily', hours: 6, time: '05:30', weekday: 0 };
  return { mod, set, sched };
}

const base = {
  time: 1700000000, down: 100, up: 20, latency: 10, downLatency: 20, upLatency: 60,
  server: { name: 'Metro', sponsor: 'Example' }, iface: 'eth0'
};
const wan = { '.name': 'wan', proto: 'dhcp', device: 'eth0' };
function sqm(over = {}) {
  return {
    extras: () => ({ configuredEnabled: false, offload: false, ...over }),
    sqmIface: (proto, n, dev) => proto === 'pppoe' ? `pppoe-${n}` : dev,
    safeSpeed: (r, iface, x) => x.configuredEnabled || r.iface !== iface ? null : { down: r.down, up: r.up },
    nine: (r) => Math.max(0.001, Math.floor(r * 0.9 * 1000) / 1000)
  };
}
function settings(hist, advice, opts) {
  const t = load();
  return { t, nodes: t.mod.settings(t.set, t.sched, hist, () => {}, advice, opts) };
}
function textOf(nodes) {
  return nodes.map((n) => typeof n === 'string' ? n : n?.textContent || '').join(' ');
}

test('added delay thresholds and labels live in one place', () => {
  const { mod } = load();
  assert.equal(mod.fmt.DELAY.low, 10);
  assert.equal(mod.fmt.DELAY.high, 30);
  assert.deepEqual(
    [ [ 10, 19, 15, 'low' ], [ 10, 20, 15, 'moderate' ], [ 10, 39.9, 15, 'moderate' ], [ 10, 40, 15, 'high' ] ]
      .map(([ lat, down, up ]) => mod.fmt.delay({ latency: lat, downLatency: down, upLatency: up }).level),
    [ 'low', 'moderate', 'moderate', 'high' ]);
  assert.equal(mod.fmt.delay({ latency: 10, downLatency: 19, upLatency: 15 }).label, 'Low (9 ms)');
  assert.equal(mod.fmt.delay({ latency: 10, downLatency: 40, upLatency: 15 }).label, 'High (30 ms)');
  assert.equal(mod.fmt.delay({ latency: 20, downLatency: 10, upLatency: 15 }).ms, 0);
});

test('missing or failed probes mean not measured, never zero', () => {
  const { mod } = load();
  assert.equal(mod.fmt.delay({ latency: 10, downLatency: null, upLatency: null }), null);
  assert.equal(mod.fmt.delay({ latency: 10 }), null);
  assert.equal(mod.fmt.delay({ latency: null, downLatency: 30, upLatency: 40 }), null);
  assert.equal(mod.fmt.delay({ latency: 10, downLatency: null, upLatency: 50 }).ms, 40);
});

test('history shows idle, download and upload latency and keeps old results working', () => {
  const { nodes } = settings([ base ], null);
  const text = textOf(nodes);
  assert.match(text, /idle 10 ms/);
  assert.match(text, /download 20 ms/);
  assert.match(text, /upload 60 ms/);
  assert.match(text, /High \(50 ms\)/);

  const old = { time: 1600000000, down: 50, up: 10, latency: 12 };
  const oldText = textOf(settings([ old ], null).nodes);
  assert.match(oldText, /idle 12 ms/);
  assert.doesNotMatch(oldText, /download/);
  assert.doesNotMatch(oldText, /Smart Queues/);
  assert.match(oldText, /Added delay -/);
});

test('high added delay suggests Smart Queues with the 90% rates and opens the connection', () => {
  const opened = [];
  const { nodes } = settings([ base ], { sqm: sqm(), wan: () => wan, edit: (s) => opened.push(s) });
  const text = textOf(nodes);
  assert.match(text, /High added delay: 50 ms/);
  assert.match(text, /Suggested 90% of the measured rates: ↓ 90 \/ ↑ 18 Mbit\/s/);
  assert.doesNotMatch(text, /will fix/);
  const buttons = nodes.flatMap((n) => n?.querySelectorAll ? [ ...n.querySelectorAll('button') ] : [])
    .filter((x) => x.textContent === 'Set up Smart Queues');
  assert.equal(buttons.length, 1);
  buttons[0].click();
  assert.deepEqual(opened, [ wan ]);

  const ro = settings([ base ], { sqm: sqm(), wan: () => wan, edit: (s) => opened.push(s) }, { readonly: true });
  const roText = textOf(ro.nodes);
  assert.match(roText, /High added delay: 50 ms/);
  assert.doesNotMatch(roText, /Set up Smart Queues/);
});

test('low or moderate added delay does not suggest Smart Queues', () => {
  for (const rec of [
    { ...base, downLatency: 12, upLatency: 15 },
    { ...base, downLatency: 25, upLatency: 39 }
  ]) {
    const text = textOf(settings([ rec ], { sqm: sqm(), wan: () => wan }).nodes);
    assert.doesNotMatch(text, /Smart Queues/);
    assert.doesNotMatch(text, /Set up Smart Queues/);
  }
});

test('Smart Queues already on is not told to turn on again', () => {
  const text = textOf(settings([ base ], { sqm: sqm({ configuredEnabled: true }), wan: () => wan }).nodes);
  assert.match(text, /Smart Queues is already on for this connection/);
  assert.doesNotMatch(text, /can reduce delays/);
  assert.doesNotMatch(text, /Suggested 90%/);
  assert.doesNotMatch(text, /Set up Smart Queues/);
});

test('cake-autorate queues are not told to set up fixed Smart Queues rates', () => {
  for (const ar of [ { instance: 'wan', running: true }, { instance: 'wan', running: false } ]) {
    const text = textOf(settings([ base ], {
      sqm: sqm({ configuredEnabled: ar.running, autorate: ar }), wan: () => wan, edit: () => { throw new Error('must not open the fixed-rate editor'); }
    }).nodes);
    assert.match(text, /cake-autorate/);
    assert.doesNotMatch(text, /Smart Queues is already on/);
    assert.doesNotMatch(text, /can reduce delays/);
    assert.doesNotMatch(text, /Suggested 90%/);
    assert.doesNotMatch(text, /Set up Smart Queues/);
  }
});

test('firewall offloading warns that traffic may skip Smart Queues', () => {
  const text = textOf(settings([ base ], { sqm: sqm({ offload: true }), wan: () => wan }).nodes);
  assert.match(text, /Firewall offloading is on, so some traffic may skip Smart Queues/);
  assert.match(text, /Suggested 90%/);
});

test('missing Smart Queues add-on still links to set up Smart Queues', () => {
  const opened = [];
  const { nodes } = settings([ base ], { sqm: null, wan: () => wan, edit: (s) => opened.push(s) });
  const text = textOf(nodes);
  assert.match(text, /High added delay: 50 ms/);
  const buttons = nodes.flatMap((n) => n?.querySelectorAll ? [ ...n.querySelectorAll('button') ] : []);
  const btn = buttons.find((b) => b.textContent === 'Set up Smart Queues');
  assert.ok(btn);
  btn.click();
  assert.equal(opened.length, 1);
});

test('failed probes show no suggestion', () => {
  const rec = { ...base, downLatency: null, upLatency: null };
  const text = textOf(settings([ rec ], { sqm: sqm(), wan: () => wan }).nodes);
  assert.match(text, /Added delay -/);
  assert.doesNotMatch(text, /Smart Queues/);
});

test('Smart Queue row buttons open Smart Queues without also opening the connection editor', () => {
  const internet = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/view/cortex/set/internet.js'), 'utf8');
  const clicks = internet.match(/click: \(ev\) => \{ ev\.stopPropagation\(\); this\.openSqm\(s\); \}/g) || [];
  assert.equal(clicks.length, 2);
});
