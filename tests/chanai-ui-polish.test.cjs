// NODE_PATH=.work/tests/node_modules node --test tests/chanai-ui-polish.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const read = (rel) => fs.readFileSync(path.join(resources, rel), 'utf8');
String.prototype.format ||= function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

function makeDom() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/wifi/chanai' });
  const { window } = dom;
  const { document } = window;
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

function menuTree(settings = {}) {
  return { children: { admin: { children: { settings: { children: settings } } } } };
}

function chanaiViewEnv({ status, route = false } = {}) {
  const { window, document, E } = makeDom();
  const localStatus = status === undefined
    ? { running: true, enabled: true, radios: [{ name: 'radio0', band: '2g', state: 'idle', up: true, enabled_ai: true, channels: [] }] }
    : status;
  const calls = [];
  const chanai = {
    fmt: { ago: s => s, when: s => s, full: s => s, pct: s => String(s), dbm: s => String(s), score: s => String(s), sentence: s => String(s) },
    BAND: { '2g': '2.4 GHz', '5g': '5 GHz' }, STATE: {}, CHAN_REASON: { plan: 'Left out in your channel plan', dfs: 'DFS: needs radar detection' }, TRIGGER: {},
    status: async () => localStatus, history: async () => [], settings: async () => null,
    optimize: async radio => { calls.push(['optimize', radio]); return { queued: true, id: 'x' }; },
    apply: async () => ({ queued: true, id: 'a' }), dismiss: async () => ({ queued: true, id: 'd' }),
    caps: () => null, radio: (st, name) => (Array.isArray(st?.radios) ? st.radios : []).find(r => r && r.name === name) || null,
    tabs: () => E('div'), default2g: () => [1, 6, 11], error: (c, f) => f || c || 'unavailable',
  };
  const set = {
    useStyles: async () => {}, radios: async () => ({}),
    box: (title, icon, body) => E('section', {}, [E('div', { class: 'u-sbox-h' }, [E('span', {}, [title])]), ...body]),
    table: () => E('div'), info: text => E('p', {}, [text]),
    chip: (text, cls, attrs) => E('span', Object.assign({ class: `u-chip ${cls || ''}`.trim() }, attrs || {}), [text]),
    Form: function () { this.node = E('div'); },
  };
  const data = { loadCss: async () => {}, poll() {}, bandOf: () => '2g' };
  const uci = { load: async () => {}, sections: () => [] };
  const cui = { cap: () => E('div'), dot: () => E('span') };
  const dom = { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) };
  const ui = { menu: { load: async () => menuTree(route ? { accesspoints: { satisfied: true } } : {}) }, showModal() {}, hideModal() {} };
  const L = { url: s => '/' + s, resolveDefault: (p, f) => Promise.resolve(p).catch(() => f) };
  const rpc = { declare: () => async () => ({}) };
  const location = { search: '', hash: '', href: window.location.href };
  const env = { view: { extend: o => o }, dom, ui, uci, data, cui, set, chanai, rpc, _: s => s, L, E, window, document, location };
  const view = Function(...Object.keys(env), read('view/cortex/set/chanai.js'))(...Object.values(env));
  return { view, env, calls, document };
}

test('Channel AI title and tabs say Channel AI, steering keeps Wi-Fi Optimization', () => {
  const { window, E } = makeDom();
  const mod = Function('baseclass', 'rpc', 'ui', 'cui', 'location', 'L', 'E', '_', read('cortex/chanai.js'))(
    { extend: o => o }, { declare: () => async () => ({}) }, { menu: { load: async () => menuTree() } }, { cap: () => E('div') },
    window.location, { url: s => '/' + s }, E, s => s);
  assert.equal(mod.tabs('chanai').querySelector('h2').textContent, 'Channel AI');
  assert.equal(mod.tabs('steering').querySelector('h2').textContent, 'Wi-Fi Optimization');
});

test('Channel AI plain DFS explanation no longer uses internal jargon', () => {
  const { window, E } = makeDom();
  const mod = Function('baseclass', 'rpc', 'ui', 'cui', 'location', 'L', 'E', '_', read('cortex/chanai.js'))(
    { extend: o => o }, { declare: () => async () => ({}) }, { menu: { load: async () => menuTree() } }, {},
    window.location, { url: s => '/' + s }, E, s => s);
  const caps = mod.caps({ band: '5g', running: true, channels: [] }, null, '5g', true);
  assert.match(caps.dfs.text, /Channel AI could not check this radio for radar detection/);
  assert.doesNotMatch(caps.dfs.text, /not used\. Channel AI could not read/);
});

test('off state points to the real Channel AI control and explains disabled Scan now', async () => {
  const { view } = chanaiViewEnv({ status: { running: false, enabled: false, radios: [
    { name: 'radio0', band: '2g', state: 'off', up: true, enabled_ai: true, channels: [] }
  ] } });
  const root = view.render(await view.load());
  assert.match(root.textContent, /Channel AI is off\. Turn on Channel AI under Scan settings/);
  assert.ok(root.textContent.includes('Open Scan settings'));
  const scan = root.querySelector('#chanai-scan-btn');
  assert.equal(scan.disabled, true);
  assert.equal(scan.getAttribute('aria-describedby'), 'chanai-scan-help');
  assert.match(root.querySelector('#chanai-scan-help').textContent, /Turn on Channel AI under Scan settings/);
});

test('Channel plan chips expose distinct states, labels and legend swatches', async () => {
  const { view } = chanaiViewEnv();
  await view.load();
  view.rinfo = {}; view.sel = 'radio0'; view.wifiRoute = true; view.ap = null;
  const radio = {
    name: 'radio0', band: '5g', running: true, up: true, channel: 1, width: 20,
    channels: [
      { channel: 1, freq: 2412, usable: true },
      { channel: 6, freq: 2437, usable: true, dfs: true },
      { channel: 11, freq: 2462, usable: false, reason: 'plan' },
      { channel: 36, freq: 5180, usable: false, reason: 'dfs' }
    ]
  };
  const box = view.chanBox(radio, '5g', false);
  const chips = [...box.querySelectorAll('.ew-ai-channels .u-chip')];
  assert.equal(chips.length, 4);
  assert.deepEqual(chips.map(c => c.getAttribute('data-state')), ['now', 'dfs', 'off', 'na']);
  assert.match(chips[0].className, /u-ai-now/);
  assert.match(chips[1].className, /u-ai-dfs/);
  assert.match(chips[2].className, /u-ai-off/);
  assert.match(chips[3].className, /u-ai-na/);
  assert.match(chips[0].getAttribute('aria-label'), /In use/);
  assert.match(chips[1].getAttribute('aria-label'), /DFS/);
  assert.match(chips[2].getAttribute('aria-label'), /Left out/);
  assert.match(chips[3].getAttribute('aria-label'), /Not available/);
  assert.equal(box.querySelectorAll('.ew-ai-swatch').length, 5);
});

test('WiFi settings explains disabled controls and separates Restore with confirmation', async () => {
  const { window, document, E } = makeDom();
  const modals = [];
  const chanai = {
    status: async () => null, available: async () => true,
    radio: () => null, caps: () => null, dfsOk: () => false, isDfs: () => false,
    edge: () => null, blocks: () => null, default2g: () => [1, 6, 11],
  };
  const set = {
    useStyles: async () => {}, radios: async () => ({}), freqs: async () => [], powers: async () => [],
    box: (title, icon, body) => E('section', { id: 'u-plan' }, [E('div', { class: 'u-sbox-h' }, [E('span', {}, [title])]), ...body]),
    table: () => E('div'), chip: (t, cls, attrs) => E('span', Object.assign({ class: `u-chip ${cls || ''}`.trim() }, attrs || {}), [t]),
    links: () => E('div'), put() {}, enc: () => 'none', personal: () => false,
  };
  const ui = { showModal: (title, body) => modals.push({ title, body }), hideModal() {}, addNotification() {} };
  const env = {
    view: { extend: o => o }, dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    uci: { load: async () => {}, sections: () => [] }, ui, _: s => s, E, window, document,
    data: { BAND: { '2g': '2.4 GHz', '5g': '5 GHz' }, load: async () => ({}), loadCss: async () => {}, CH5_BLOCKS: {} },
    set, cui: { drawer() {} }, radio: { devices: () => [], widthOf: () => 20, widths: () => [20, 40], isDfs: () => false, famOf: () => 'HT' },
    vlan: {}, vlanui: {}, vui: {}, wifiwan: { uplinkRadios: () => [] }, repeater: { radios: () => [] },
    L: { require: async () => chanai, url: s => '/' + s, toArray: v => v ?? [] },
  };
  const view = Function(...Object.keys(env), read('view/cortex/set/wifi.js'))(...Object.values(env));
  await view.load();
  view.rinfo = {}; view.ai = null; view.aiPage = true; view.cpEdit = {}; view.cpMsg = null;
  view.widths = () => [20, 40];
  view.caps = () => ({ dfs: { available: false, text: 'DFS plain' }, w160: { available: false, text: '160 plain' } });
  view.uplinkNote = () => null;
  view.note2g = () => '';
  view.list = () => {};
  view.aiRadio = () => null;
  view.freq = { radio0: [{ channel: 1, mhz: 2412 }, { channel: 6, mhz: 2437 }] };
  const dev = { '.name': 'radio0', band: '5g', channel: 'auto', htmode: 'HT20', disabled: '0', channels: ['1'] };

  const globals = view.globals([dev]);
  const speedHelp = globals.querySelector('#wf-speed-help');
  const dfsHelp = globals.querySelector('#wf-dfs-help');
  assert.ok(speedHelp && speedHelp.textContent.includes('Channel width is set for each band below'));
  assert.ok(dfsHelp && dfsHelp.textContent.includes('not offered on this firmware'));
  const speedInput = globals.querySelector('input[name="wf-speed"]');
  assert.equal(speedInput.disabled, true);
  assert.equal(speedInput.getAttribute('aria-describedby'), 'wf-speed-help');
  assert.ok(speedInput.getAttribute('title').includes('Channel width is set'));
  const dfsInput = globals.querySelector('input[type="checkbox"][disabled]');
  assert.equal(dfsInput.getAttribute('aria-describedby'), 'wf-dfs-help');

  const plan = view.plan([dev]);
  assert.ok(plan.querySelector('a[href="/admin/wifi/chanai"]').textContent.includes('Open Channel AI'));
  const restore = [...plan.querySelectorAll('button')].find(b => b.textContent.includes('Restore to Defaults'));
  assert.ok(restore);
  assert.ok(restore.closest('.u-cp-restore'));
  restore.click();
  assert.equal(modals.length, 1);
  assert.match(modals[0].title, /Restore all channels/);
  assert.match(modals[0].body[0].textContent, /clears every channel left out/);
  const confirm = modals[0].body[1].querySelectorAll('button')[1];
  confirm.click();
  assert.equal(view.cpEdit.radio0.size, 0);
});

test('Topology shows title, legend, instructions and 44px controls', () => {
  const source = read('view/cortex/topology.js');
  assert.match(source, /Network topology/);
  assert.match(source, /Click a blue dot to fold or expand a branch/);
  assert.match(source, /Reset view fits the whole tree on screen/);
  assert.match(source, /width:44px;height:44px;min-width:44px;min-height:44px/);
  assert.match(source, /'r': 22/);
  assert.match(source, /Reset view: fit the whole tree/);
});

test('Policy table counts All, fixes empty states and labels regions accessibly', async () => {
  const { window, document, E } = makeDom();
  const m = {
    policies: () => [], zones: () => [], nets: () => [], label: s => s, protoText: () => '',
    zone: z => z, zoneOfIp: () => 'lan', counterNameCounts: () => new Map(),
  };
  const fw = {
    load: async () => m, on: () => true, PROTO: [], PROTO_DEFAULT: 'tcp', ACTION: {}, pager: (rows) => [rows, E('div')],
    editRule() {}, pairHash: () => '', hitsHead: () => E('span'), hitsCell: () => '',
  };
  const set = {
    quiet: async (p) => p, info: (x) => E('div', {}, [x]),
    table: (cols, rows, onclick, empty) => rows.length ? E('table') : E('div', { class: 'u-sempty' }, [empty]),
    mask2bits: () => 24, isOpen: () => false, links: () => E('div'),
  };
  const data = { splitList: v => v ? [].concat(v) : [], isMainTable: () => true, netLabel: s => s };
  const cui = {
    group: (id, title, body) => E('section', {}, [E('button', { type: 'button' }, [title]), body]),
    check: (label, count) => E('label', {}, [E('input', { type: 'checkbox' }), E('span', {}, [label]), count != null ? E('span', {}, [`(${count})`]) : '']),
    icon: () => E('span'),
  };
  const env = {
    view: { extend: o => o }, dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    uci: { sections: () => [], add: () => 'x' }, ui: { showModal() {}, hideModal() {} }, _: s => s, E, window, document,
    set, data, cui, fw, rpc: { declare: () => async () => null }, L: { url: s => s }, location: { hash: '' },
  };
  const view = Function(...Object.keys(env), read('view/cortex/set/policytable.js'))(...Object.values(env));
  view.render(m);
  assert.ok(view.root.textContent.includes('All Policies (0)'));
  assert.ok(view.root.textContent.includes('No policies configured.'));
  const region = view.root.querySelector('[role="region"][aria-label="Policies"]');
  assert.ok(region);
  assert.equal(region.querySelector('.u-sempty').textContent, 'No policies configured.');

  // A matching filter with existing policies says no match, not no policies.
  m.policies = () => [{ kind: 'rule', name: 'Allow DNS', enabled: true, action: 'ACCEPT', protoText: 'TCP', srcAddr: [], destAddr: [], destPort: [], s: {} }];
  view.list();
  assert.ok(view.root.textContent.includes('All Policies (1)'));
  assert.ok(view.root.textContent.includes('Firewall (1)'));
  view.sel = { action: new Set(['NOPE']) };
  view.list();
  assert.ok(view.root.textContent.includes('No matching policies.'));
  assert.equal(view.root.textContent.includes('No policies configured.'), false);

  // Routing view distinguishes configured vs matching as well.
  view.type = 'pbr'; view.sel = {};
  view.list();
  assert.ok(view.root.textContent.includes('No routing rules configured.'));
});
