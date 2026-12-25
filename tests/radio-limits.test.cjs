// NODE_PATH=.work/tests/node_modules node --test tests/radio-limits.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const tick = () => new Promise(resolve => setImmediate(resolve));
const OPTIONAL = new Set(['cortex.chanai', 'cortex.accesspoints', 'cortex.speedtest', 'cortex.sqm', 'cortex.history']);
const OPTIONAL_FILES = ['chanai.js', 'accesspoints.js', 'speedtest.js', 'sqm.js', 'history.js'];

if (!String.prototype.format)
  String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

function makeDom() {
  const dom = new JSDOM('<!doctype html><body></body>');
  const { window } = dom;
  const { document } = window;
  window.String.prototype.format = String.prototype.format;
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null) el.setAttribute(key, val);
    }
    el.append(...[children].flat(Infinity).filter(x => x != null && x !== false));
    return el;
  }
  return { window, document, E };
}

function loadRadio(overrides = {}) {
  const { window, document, E } = makeDom();
  const env = {
    baseclass: { extend: o => o },
    uci: { sections: () => [] },
    data: { BAND: { '2g': '2.4 GHz', '5g': '5 GHz' } },
    set: { freqs: async () => [], powers: async () => [], put() {} },
    E, _: s => s, window, document,
    ...overrides
  };
  const source = fs.readFileSync(path.join(resources, 'cortex/radio.js'), 'utf8');
  return Function(...Object.keys(env), source)(...Object.values(env));
}

test('Dashboard, Internet and Devices have no hard transitive Channel AI or optional add-on imports', () => {
  const entries = ['view/cortex/dashboard.js', 'view/cortex/set/internet.js', 'view/cortex/devices.js'];
  const headerRequires = (file) => [...fs.readFileSync(path.join(resources, file), 'utf8')
    .matchAll(/^'require\s+([^'\s]+)(?:\s+as\s+\w+)?'/gm)].map(m => m[1]);
  const local = (name) => name.startsWith('cortex.') ? `cortex/${name.slice(7).replaceAll('.', '/')}.js` : null;

  const hard = new Set(), dynamic = new Set();
  const visit = (file) => {
    if (hard.has(file)) return;
    hard.add(file);
    const source = fs.readFileSync(path.join(resources, file), 'utf8');
    for (const match of source.matchAll(/L\.require\(['"](cortex\.[^'"]+)['"]\)/g)) dynamic.add(match[1]);
    for (const name of headerRequires(file)) {
      const next = local(name);
      if (next) visit(next);
    }
  };
  entries.forEach(visit);

  for (const name of OPTIONAL) {
    assert.equal(hard.has(`cortex/${name.slice(7).replaceAll('.', '/')}.js`), false, `${name} must not be a hard transitive import`);
  }
  for (const name of dynamic) assert.ok(OPTIONAL.has(name), `unexpected dynamic import ${name}`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-radio-'));
  const copy = path.join(dir, 'resources');
  fs.cpSync(resources, copy, { recursive: true });
  try {
    for (const file of OPTIONAL_FILES) fs.rmSync(path.join(copy, 'cortex', file), { force: true });
    for (const file of hard) assert.ok(fs.existsSync(path.join(copy, file)), `${file} must load without optional files`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wi-Fi still loads without the Channel AI package', async () => {
  const source = fs.readFileSync(path.join(resources, 'view/cortex/set/wifi.js'), 'utf8');
  assert.doesNotMatch(source, /'require cortex\.chanai/);
  const env = {
    view: { extend: o => o }, radio: loadRadio(), _: s => s,
    L: { require: async () => { throw new Error('missing module'); } },
    uci: { load: async () => {}, sections: () => [] },
    set: { useStyles() {}, radios: () => ({}) }, data: { load: () => ({}) }
  };
  const wifi = Function(...Object.keys(env), source)(...Object.values(env));
  const result = await wifi.load();
  assert.deepEqual(result.slice(4), [null, false, []]);
  wifi.rinfo = {};
  assert.equal(wifi.caps({ band: '5g' }), null);
});

test('radio limits distinguish proven unsupported from unknown data', () => {
  const radio = loadRadio();
  const unknown = radio.radioStatus(null, 'radio0');
  assert.equal(radio.dfsState(unknown), null);
  assert.equal(radio.w160State(unknown, ['VHT20', 'VHT40', 'VHT80', 'VHT160']), null);
  assert.equal(radio.w160State(unknown, ['VHT20', 'VHT40', 'VHT80']), false);
  assert.equal(radio.w160State(unknown, []), null);

  const stopped = radio.radioStatus({ enabled: false, running: false, radios: [{ name: 'radio0', dfs: { available: false }, width160: { available: false } }] }, 'radio0');
  assert.equal(radio.dfsState(stopped), null);
  assert.equal(radio.w160State(stopped, ['VHT160']), null);

  const off = radio.radioStatus({ enabled: true, running: true, radios: [{ name: 'radio0', dfs: { available: false }, width160: { available: false } }] }, 'radio0');
  assert.equal(radio.dfsState(off), false);
  assert.equal(radio.w160State(off, ['VHT160']), false);
  assert.equal(radio.w160State(off, []), false);

  const on = radio.radioStatus({ enabled: true, running: true, radios: [{ name: 'radio0', dfs: { available: true }, width160: { available: true } }] }, 'radio0');
  assert.equal(radio.dfsState(on), true);
  assert.equal(radio.w160State(on, ['VHT160']), true);
  assert.equal(radio.w160State(on, []), true);

  assert.deepEqual(radio.widths(['VHT20', 'VHT40', 'VHT80', 'VHT160'], 'VHT80', null), ['20', '40', '80', '160']);
  assert.deepEqual(radio.widths(['VHT20', 'VHT40', 'VHT80', 'VHT160'], 'VHT80', false), ['20', '40', '80']);
  assert.deepEqual(radio.widths(['VHT20', 'VHT40', 'VHT80', 'VHT160'], 'VHT80', true), ['20', '40', '80', '160']);
});

test('radio rows keep 160 MHz and DFS choices when data is unknown, and remove only proven unsupported ones', () => {
  const radio = loadRadio();
  const d = { '.name': 'radio0', band: '5g', htmode: 'VHT80', channel: 'auto', txpower: '', disabled: false };
  const rinfo = { radio0: { iwinfo: { htmodes: ['VHT20', 'VHT40', 'VHT80', 'VHT160'] } } };
  const lists = { freqs: [{ channel: 36, mhz: 5180 }, { channel: 52, mhz: 5260 }], powers: [{ dbm: 20 }] };
  const fields = () => {
    const out = [];
    const f = {
      head() {},
      chips(name, label, val, choices) { out.push({ type: 'chips', name, choices }); },
      select(name, label, val, choices) { out.push({ type: 'select', name, choices }); },
      input(name) { out.push({ type: 'input', name }); return { ctl: {} }; },
      check(name) { out.push({ type: 'check', name }); }
    };
    return { f, out };
  };

  const unknown = fields();
  radio.rows(unknown.f, d, { rinfo, ai: null, lists });
  assert.ok(unknown.out.find(x => x.type === 'chips' && x.name === 'radio0.width').choices.some(([w]) => w === '160'));
  assert.ok(unknown.out.find(x => x.type === 'select' && x.name === 'radio0.channel').choices.some(([c]) => c === '52'));

  const unsupported = fields();
  radio.rows(unsupported.f, d, {
    rinfo, lists,
    ai: { enabled: true, running: true, radios: [{ name: 'radio0', width160: { available: false }, dfs: { available: false } }] }
  });
  assert.equal(unsupported.out.find(x => x.type === 'chips' && x.name === 'radio0.width').choices.some(([w]) => w === '160'), false);
  assert.equal(unsupported.out.find(x => x.type === 'select' && x.name === 'radio0.channel').choices.some(([c]) => c === '52'), false);
});

function loadWifiwanui(scanResult) {
  const { window, document, E } = makeDom();
  const dom = { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) };
  const fields = [];
  const values = { radio: 'radio1', ssid: 'Home', enc: 'psk2', key: '', mode: 'routed', v6: false, lock: false };
  let pick = null;

  function Form() {
    return {
      node: E('div'),
      text(label, node, opts) { fields.push({ type: 'text', label, node, opts }); },
      radios() {},
      input() { return { ctl: E('input'), set() {} }; },
      select() { return { ctl: E('select') }; },
      check() {},
      add(field) { fields.push({ type: 'add', field }); },
      values: () => values,
      changed() {}
    };
  }
  const set = {
    Form,
    info: text => E('div', { class: 'u-sinfo' }, [text]),
    table: (cols, rows, foot) => { pick = foot; return E('table'); },
    lans: () => [],
    SEC_NAME: { psk2: 'WPA2', none: 'Open' },
    vSSID: () => null,
    isOpen: enc => enc === 'none',
    vPSK: () => null
  };
  const wifiwan = {
    ENC_CHOICES: ['psk2', 'none'],
    read: () => ({ ssid: 'Home', bssid: '', radio: 'radio1', enc: 'psk2', key: '', v6: false }),
    radios: () => [{ name: 'radio1', band: '5g', disabled: false }],
    scan: async () => scanResult,
    save() {}, hasAp: () => false, want() {}
  };
  const repeater = { available: () => false, find: () => null, hasAp: () => false, syncAp() {}, want() {} };
  const data = { BAND: { '2g': '2.4 GHz', '5g': '5 GHz' }, signalLevel: () => ({ tone: 'ok', word: 'Good' }), icon: () => E('span') };
  const env = {
    baseclass: { extend: o => o }, dom, uci: {}, ui: {}, data, set,
    radio: loadRadio(), wifiwan, repeater, E, _: s => s, window, document
  };
  const source = fs.readFileSync(path.join(resources, 'cortex/wifiwanui.js'), 'utf8');
  const wwui = Function(...Object.keys(env), source)(...Object.values(env));
  return { wwui, fields, E, pick: () => pick };
}

async function buildWithAi(ai) {
  const ui = loadWifiwanui([{ ssid: 'Home', enc: 'psk2', channel: 52, mhz: 5260, band: '5g', signal: -55 }]);
  const built = ui.wwui.build(null, { rinfo: {}, ai, freqs: { radio1: [{ channel: 52, mhz: 5260 }] }, repeater: false });
  const scanField = ui.fields.find(f => f.type === 'add');
  scanField.field.ctl.querySelector('button').click();
  await tick(); await tick();
  ui.pick()({ ssid: 'Home', enc: 'psk2', channel: 52, mhz: 5260, band: '5g', signal: -55 });
  const warning = ui.fields.find(f => f.type === 'text' && f.opts?.show && f.node.classList.contains('warn'));
  assert.ok(warning);
  const shown = warning.opts.show(built.form.values());
  return { shown, node: warning.node, built };
}

test('WiFi uplink warns about DFS only when radar detection is proven unavailable', async () => {
  const unknown = await buildWithAi(null);
  assert.equal(unknown.shown, false);
  assert.doesNotMatch(unknown.node.textContent, /cannot use radar channels/);

  const noDfs = await buildWithAi({ enabled: true, running: true, radios: [{ name: 'radio1', dfs: { available: false } }] });
  assert.equal(noDfs.shown, true);
  assert.match(noDfs.node.textContent, /cannot use radar channels/);

  const available = await buildWithAi({ enabled: true, running: true, radios: [{ name: 'radio1', dfs: { available: true } }] });
  assert.equal(available.shown, false);

  const missing = await buildWithAi({ enabled: true, running: true, radios: [{ name: 'radio1' }] });
  assert.equal(missing.shown, false);
});
