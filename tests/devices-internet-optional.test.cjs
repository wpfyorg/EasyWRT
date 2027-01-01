// NODE_PATH=.work/tests/node_modules node --test tests/devices-internet-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const tick = () => new Promise(resolve => setImmediate(resolve));

if (!String.prototype.format)
  String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

function makeDom(url = 'https://router.test/') {
  const dom = new JSDOM('<!doctype html><body></body>', { url });
  const { window } = dom;
  const { document } = window;
  window.matchMedia = () => ({ matches: true, addEventListener() {} });
  window.requestAnimationFrame = () => 0;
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

function makeLoader(modules = {}) {
  const required = [];
  return {
    required,
    env: {},
    url: s => '/' + s,
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    toArray: v => v ?? [],
    require(name) {
      required.push(name);
      if (Object.prototype.hasOwnProperty.call(modules, name)) {
        const value = modules[name];
        if (value && typeof value === 'object' && value.__calls) {
          value.__calls.push(name);
          return Promise.resolve(value.value);
        }
        return Promise.resolve(value);
      }
      return Promise.reject(new Error(`HTTP error 404 while loading class file "${name}"`));
    }
  };
}

function devicesEnv({ modules = {}, wifiRoute = false, apModule } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/devices');
  const pollers = [];
  const settings = { accesspoints: { satisfied: true } };
  const admin = { settings: { children: settings }, system: { children: { flash: { satisfied: true } } } };
  if (wifiRoute) admin.wifi = { satisfied: true };
  const tree = { children: { admin: { children: admin } } };
  const snap = {
    board: { hostname: 'Gateway', model: 'Test', board_name: 'test,board', release: { distribution: 'OpenWrt', version: '25.12.6', description: 'OpenWrt 25.12.6', target: 'test/target' } },
    clients: [], radios: [], ports: [], devices: {}, lan: { 'ipv4-address': [{ address: '192.168.1.1' }] }, info: { uptime: 100 }
  };
  const calls = { setRadios: 0, wirelessOpt: 0, chanai: 0 };
  const data = {
    BAND: { '2g': '2.4 GHz', '5g': '5 GHz' }, HOSTNAME: /^[a-z0-9-]+$/i,
    icon: () => E('span'), store: () => null, useStyles: async () => {}, poll: fn => pollers.push(fn),
    load: async () => snap, loadOpt: async name => { if (name === 'wireless' || (Array.isArray(name) && name.includes('wireless'))) calls.wirelessOpt++; return []; },
    fmtDuration: String, fmtBytes: String, fmtRate: String, linkSpeed: s => `${s} Mbps`,
    signalLevel: () => ({ tone: 'ok', word: 'Good' }), trafficDevice: () => null, rrdPath: (h, d) => `/rrd/${h}/${d}`, ago: () => null
  };
  const cui = {
    Table: class {
      constructor(cols, opts) { this.cols = cols; this.opts = opts; this.node = E('div'); this.foot = E('div'); this.rows = []; }
      update(rows) { this.rows = rows; }
      customize() {} select() {}
    },
    Panel: class { constructor() { this.node = E('div'); this.isOpen = false; } open() {} close() {} draw() {} },
    group: (id, title, children) => E('div', { 'data-group': id }, [title, ...children]),
    check: (label, count) => E('label', {}, [E('input'), label, String(count)]),
    ticks: () => E('div'),
    search: () => E('div', {}, [E('input')]),
    links: items => E('div', {}, items.filter(Boolean).map(([label]) => E('button', {}, [label]))),
    side: items => E('div', {}, items),
    toggle: label => E('label', {}, [label]),
    section: (title, body) => E('section', {}, [title, body]),
    note: text => E('p', {}, [text]),
    kv: rows => E('div', {}, rows.map(([k, v]) => E('div', {}, [k, v]))),
    cap: (items) => E('div', {}, items.map(i => E('span', {}, [i.label]))),
    card: children => E('div', {}, children), cardAction: () => E('div'),
    dot: () => E('span'), glyph: () => E('span'), ident: () => E('div')
  };
  const chart = { card: () => E('div'), rrd: async () => null };
  const uci = { load: async () => {}, unload() {}, sections: () => [], get: () => ({}) };
  function Form() { this.node = E('div'); this.rows = []; }
  Form.prototype.input = function () { return { ctl: E('input'), row: E('div', {}, [E('input')]) }; };
  Form.prototype.check = function (key) { this.rows.push({ key, row: E('div', {}, [E('input')]) }); };
  Form.prototype.text = function () {};
  Form.prototype.head = function () {};
  const set = {
    loadOpt: (...a) => data.loadOpt(...a),
    useStyles: async () => {}, canWrite: async () => true, radios: async () => { calls.setRadios++; return {}; },
    MTU_MIN: 576, MTU_MAX: 9000, Form, editor: () => E('div'), put() {}, delete() {}, has() {}, add() {}, cidr: () => ''
  };
  const radio = { devices: () => [], load: async () => ({}), rows: () => {} };
  const releases = { openwrt: async () => ({ updates: new Map() }) };
  let modal = null;
  const ui = {
    menu: { load: async () => tree },
    showModal: (title, body) => { modal = document.createElement('div'); modal.replaceChildren(...body); },
    hideModal() {}
  };
  const L = makeLoader(modules);
  const env = {
    view: { extend: o => o }, ui, L,
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    data, cui, chart, uci, set, radio, releases, vui: { lanBridge: () => null },
    E, _: s => s, window, document, location: window.location, history: window.history, pollers
  };
  return { env, calls, L, document, getModal: () => modal };
}

async function loadDevices(opts = {}) {
  const ctx = devicesEnv(opts);
  const source = fs.readFileSync(path.join(resources, 'view/cortex/devices.js'), 'utf8');
  const view = Function(...Object.keys(ctx.env), source)(...Object.values(ctx.env));
  const snap = await view.load();
  const root = view.render(snap);
  ctx.env.document.body.append(root);
  await tick(); await tick();
  return { view, root, ...ctx };
}

test('devices keeps missing group members by default and removes them only by explicit choice', async () => {
  const saves = [];
  const ap = {
    snapshot: async () => ({ inventory: true, ready: true, aps: [{ id: 'a', mac: '02:00:00:00:00:0a', name: 'A', source: 'native', online: true, clients: [] }] }),
    groupSave: async (...args) => { saves.push(args); return { ok: true }; }
  };
  const { view, getModal } = await loadDevices({
    modules: { 'cortex.accesspoints': ap, 'cortex.chanai': { status: async () => null } }
  });

  view.groupDialog({ id: 'group1', name: 'Upstairs', members: ['a', 'b'] }, () => {});
  const modal = getModal();
  const missingLabel = [...modal.querySelectorAll('label.u-check')].find(l => l.textContent.includes('not in current inventory'));
  assert.ok(missingLabel, 'missing member is shown');
  assert.match(missingLabel.textContent, /b/);
  const missingBox = missingLabel.querySelector('input[type=checkbox]');
  assert.equal(missingBox.checked, true, 'missing member is kept by default');

  let save = [...modal.querySelectorAll('button')].find(b => b.textContent === 'Save group');
  save.click();
  await tick();
  assert.deepEqual(saves, [], 'saving without an explicit removal must not drop missing members');
  assert.match(modal.textContent, /missing from the current inventory/);

  missingBox.checked = false;
  save.click();
  await tick();
  assert.deepEqual(saves, [['group1', 'Upstairs', ['02:00:00:00:00:0a']]]);
});

test('devices refuses group saves when AP inventory is unavailable', async () => {
  const saves = [];
  const ap = {
    snapshot: async () => { throw new Error('offline'); },
    groupSave: async (...args) => { saves.push(args); return { ok: true }; }
  };
  const { view, getModal } = await loadDevices({
    modules: { 'cortex.accesspoints': ap, 'cortex.chanai': { status: async () => null } }
  });
  view.groupDialog({ id: 'group1', name: 'Upstairs', members: ['a'] }, () => {});
  const modal = getModal();
  const save = [...modal.querySelectorAll('button')].find(b => b.textContent === 'Save group');
  save.click();
  await tick();
  assert.deepEqual(saves, []);
  assert.match(modal.textContent, /inventory is unavailable/);
});

test('devices settings skips Channel AI and radio calls when loadRadio is false', async () => {
  const statusCalls = [];
  const { view, calls, getModal } = await loadDevices({
    wifiRoute: false,
    modules: {
      'cortex.accesspoints': { snapshot: async () => ({ inventory: true, ready: true, aps: [] }) },
      'cortex.chanai': { status: async () => { statusCalls.push(1); return null; } },
      'cortex.radio': { devices: () => [], load: async () => ({}), rows: () => {} }
    }
  });
  view.settings();
  await tick(); await tick();
  assert.equal(statusCalls.length, 0);
  assert.equal(calls.setRadios, 0);
  assert.equal(calls.wirelessOpt, 0);
  assert.equal(getModal(), null);
});

test('devices settings still reads Channel AI when radios and Wi-Fi route are available', async () => {
  let statusCalls = 0;
  const { view, calls } = await loadDevices({
    wifiRoute: true,
    modules: {
      'cortex.accesspoints': { snapshot: async () => ({ inventory: true, ready: true, aps: [] }) },
      'cortex.chanai': { status: async () => { statusCalls++; return null; } },
      'cortex.radio': { devices: () => [], load: async () => ({}), rows: () => {} }
    }
  });
  view.settings();
  await tick(); await tick();
  assert.equal(statusCalls, 1);
  assert.equal(calls.setRadios, 1);
  assert.equal(calls.wirelessOpt, 1);
});

function internetEnv({ modules = {}, wifiRoute = false, wans = [] } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/settings/internet');
  const admin = { settings: { children: {} } };
  if (wifiRoute) admin.wifi = { satisfied: true };
  const tree = { children: { admin: { children: admin } } };
  const calls = { uciLoad: [], setRadios: 0, build: [], wanformBuild: [], drawer: [], freqs: 0, chanai: 0 };
  const snap = { board: { hostname: 'Gateway' }, uplink: { iface: { interface: 'wan' } }, ports: [], ifaces: [], netcfg: {}, wifaces: [] };
  const L = makeLoader(modules);
  const state = { wans };
  function Form() { this.node = E('div'); this.rows = []; }
  Form.prototype.cards = function (key, title, value, cards) { calls.cards = { key, title, value, cards }; };
  Form.prototype.addEventListener = function () {};
  const uci = {
    load: async name => { calls.uciLoad.push(name); },
    sections: () => [], get: () => null,
    put() {}, add() {}, set() {}, save: async () => {}, remove() {}
  };
  const set = {
    loadOpt: (...a) => data.loadOpt(...a),
    PROTO_LABEL: { dhcp: 'DHCP' }, EDITABLE_PROTO: ['dhcp', 'static', 'pppoe'],
    useStyles: async () => {}, canWrite: async () => true,
    quiet: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    ifaces: async () => [{ interface: 'wan', up: true, device: 'eth0', l3_device: 'eth0', 'ipv4-address': [] }],
    ports: async () => [],
    radios: async () => { calls.setRadios++; return {}; },
    freqs: async () => { calls.freqs++; return []; },
    status: (up, label) => E('span', {}, [label || '']),
    box: (title, icon, body, actions, cls) => E('section', { 'class': cls || '' }, [E('h3', {}, [title || '']), body, actions || '']),
    table: () => E('table'),
    info: text => E('div', { 'class': 'info' }, [text]),
    links: rows => E('div', {}, rows.map(([t, href]) => E('a', { href }, [t]))),
    editor: () => E('div'),
    Form
  };
  const data = {
    load: async () => snap, loadOpt: async names => { for (const n of names) await uci.load(n); return names; }, isp: async () => null, icon: () => E('span'),
    netLabel: s => s, linkSpeed: s => String(s), fmtDuration: String,
    fmtMbit: v => `${(+v).toFixed(1)} Mbit/s`, fmtBytes: String, fmtMs: String, BAND: {},
    isLinkLocal: () => false, rrdPath: (host, dev) => `/rrd/${host}/${dev}`
  };
  const wan = {
    wanZone: () => ({ network: [ 'wan', 'wwan' ] }), wans: () => state.wans,
    bridge: () => ({ ports: [] }), baseDev: d => String(d || '').split('.')[0], downWhy: () => null,
    remove: async () => {}
  };
  const wanform = {
    load: async () => {},
    build: (s, ctx) => { calls.wanformBuild.push({ s, ctx }); return { form: E('div'), before: null }; },
    portLabel: d => d, removeExtras() {}
  };
  const env = {
    view: { extend: obj => obj },
    rpc: { declare: () => async () => null },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    _: s => s, E, window, document,
    location: { hash: '', pathname: '/cgi-bin/luci/admin/settings/internet' },
    history: { replaceState() {} },
    requestAnimationFrame: fn => fn(),
    ui: { menu: { load: async () => tree }, changes: { init() {} } },
    L, uci, data, set, wan, wanform,
    vui: { wanGuard: () => null },
    latency: { status: async () => null, settings: () => E('div') },
    chart: { rrd: async () => null },
    cui: { drawer: (title, body) => { calls.drawer.push({ title, body }); } },
  };
  return { env, calls, state, E, L };
}

async function loadInternet(opts = {}) {
  const ctx = internetEnv(opts);
  const source = fs.readFileSync(path.join(resources, 'view/cortex/set/internet.js'), 'utf8');
  const view = Function(...Object.keys(ctx.env), source)(...Object.values(ctx.env));
  const loaded = await view.load();
  const root = view.render(loaded);
  await tick();
  return { view, root, ...ctx };
}

test('Internet settings gate Channel AI and Wi-Fi links when optional Wi-Fi helpers are absent', async () => {
  const wifiwan = { radios: () => [], uplink: () => null, isUplink: () => false, remove() {} };
  let statusCalls = 0;
  const { view, root, calls, env } = await loadInternet({
    modules: {
      'cortex.wifiwan': wifiwan,
      'cortex.chanai': { status: async () => { statusCalls++; return null; } }
    }
  });
  assert.equal(view.wifi, null);
  const links = [...root.querySelectorAll('a')].map(a => a.getAttribute('href'));
  assert.equal(links.some(href => /admin\/(wifi|settings\/wifi)/.test(href || '')), false);

  view.editWifi(null);
  await tick();
  assert.equal(statusCalls, 0);
  assert.equal(calls.setRadios, 0);
  assert.equal(calls.uciLoad.includes('wireless'), false);
  assert.equal(calls.uciLoad.includes('chanai'), false);
  assert.equal(env.document.querySelector('.u-bad'), null);
});

test('Internet settings do not open the Ethernet editor for a WiFi WAN when Wi-Fi helpers are absent', async () => {
  const wirelessWan = { '.name': 'wwan', proto: 'dhcp' };
  let statusCalls = 0;
  const { view, calls, env } = await loadInternet({
    wans: [wirelessWan],
    modules: { 'cortex.chanai': { status: async () => { statusCalls++; return null; } } }
  });
  view.edit(wirelessWan);
  assert.equal(calls.wanformBuild.length, 0, 'must not fall through to the Ethernet editor');
  assert.equal(statusCalls, 0);
  assert.equal(calls.setRadios, 0);
  assert.equal(calls.drawer.length, 1);
  const body = calls.drawer[0].body(() => {});
  assert.match(body.textContent, /uses WiFi/);
  assert.match(body.textContent, /WiFi management is not installed/);
  const links = [...body.querySelectorAll('a')].map(a => a.getAttribute('href'));
  assert.equal(links.some(href => /admin\/(wifi|settings\/wifi)/.test(href || '')), false);
  assert.equal(env.document.querySelector('.u-bad'), null);
});

test('Internet settings still use the WiFi editor and Channel AI when Wi-Fi helpers are present', async () => {
  const { E } = makeDom();
  const u = { sid: 'sta0', s: { ssid: 'Home', device: 'radio0' }, net: 'wwan', radio: 'radio0' };
  const wifiwan = {
    radios: () => [{ name: 'radio0', band: '2g', disabled: false }],
    uplink: n => n === 'wwan' ? u : null,
    isUplink: n => n === 'wwan',
    remove() {}
  };
  const wwui = {
    build: (uplink, ctx) => { calls.build.push({ uplink, ctx }); return { form: E('div'), save() {} }; },
    clashBoxes: () => [], noRadios: () => E('div')
  };
  const repeater = { find: () => null, available: () => false };
  const rpui = { box: () => E('div'), pending: () => '', extend() {} };
  let statusCalls = 0;
  const ctx = await loadInternet({
    wifiRoute: true,
    modules: {
      'cortex.wifiwan': wifiwan, 'cortex.wifiwanui': wwui,
      'cortex.repeater': repeater, 'cortex.repeaterui': rpui,
      'cortex.chanai': { status: async () => { statusCalls++; return { radios: [] }; } }
    }
  });
  const calls = ctx.calls;
  assert.ok(ctx.view.wifi);
  const wirelessWan = { '.name': 'wwan', proto: 'dhcp' };
  ctx.state.wans = [wirelessWan];
  ctx.view.edit(wirelessWan);
  await tick(); await tick(); await tick();
  assert.equal(calls.wanformBuild.length, 0);
  assert.equal(calls.build.length, 1);
  assert.equal(calls.build[0].uplink, u);
  assert.equal(statusCalls, 1);
  assert.equal(calls.setRadios, 1);
  assert.equal(calls.drawer.length, 1);
  assert.equal(calls.drawer[0].title, 'wwan');
});

test('devices table shows AP channels, model, readable uplinks and named parents', async () => {
  const ap = {
    snapshot: async () => ({ inventory: true, ready: true, aps: [
      { id: 'a', mac: '02:00:00:00:00:0A', name: 'Hall', source: 'native', online: true, clients: [], hardware: { model: 'AP One' },
        radios: [{ band: '2g', channel: 6 }, { band: '5g', channel: 36, disabled: true }],
        uplink: { kind: 'ethernet', peer: '02:00:00:00:00:01', confirmed: true } },
      { id: 'b', mac: '02:00:00:00:00:0B', name: 'Study', source: 'native', online: true, clients: [], radios: [],
        uplink: { kind: 'mesh', peer: '02:00:00:00:00:0a', confirmed: true } }
    ] })
  };
  const { view, root } = await loadDevices({ modules: { 'cortex.accesspoints': ap, 'cortex.chanai': { status: async () => null } } });
  view.snap.devices = { 'br-lan': { mac: '02:00:00:00:00:01' } };
  const [gw, hall, study] = view.inventory();
  assert.equal(gw.ch6, null);
  assert.deepEqual([hall.model, hall.ch2, hall.ch5, hall.ch6], ['AP One', '6', 'Off', null]);
  assert.deepEqual([hall.uplink, hall.parent], ['Ethernet', 'Gateway']);
  assert.deepEqual([study.uplink, study.parent], ['Mesh', 'Hall']);
  assert.equal(view.status(hall), 'Online', 'the default state is plain text');
  assert.equal(view.table.cols.find(c => c.key === 'ch6').hidden, true, 'no 6 GHz radio: column hidden');
  assert.doesNotMatch(root.textContent, /Install Date|PoE Recovery|Switch/);
});

test('devices table resolves mesh_macs parent, tri-band channels, and AP uptime', async () => {
  const ap = {
    snapshot: async () => ({ inventory: true, ready: true, aps: [
      { id: 'r', mac: '02:00:00:00:00:0A', mesh_macs: ['02:00:00:00:00:1A'], name: 'Root AP', source: 'native', online: true,
        clients: [], stats: { uptime: 172800 },
        radios: [{ band: '2g', channel: 1 }, { band: '5g', channel: 36, disabled: false }, { band: '5g', channel: 149, disabled: false }],
        uplink: { kind: 'ethernet', peer: '02:00:00:00:00:01', confirmed: true } },
      { id: 'm', mac: '02:00:00:00:00:0B', mesh_macs: ['02:00:00:00:00:1B'], name: 'Mesh AP', source: 'native', online: true,
        clients: [], stats: { uptime: 3600 },
        radios: [{ band: '5g', channel: 44, disabled: true }, { band: '5g', channel: 149, disabled: false }],
        uplink: { kind: 'mesh', peer: '02:00:00:00:00:1a', confirmed: true } },
      { id: 'o', mac: '02:00:00:00:00:0C', name: 'Offline AP', source: 'native', online: false, clients: [] }
    ] })
  };
  const { view } = await loadDevices({ modules: { 'cortex.accesspoints': ap, 'cortex.chanai': { status: async () => null } } });
  view.snap.devices = { 'br-lan': { mac: '02:00:00:00:00:01' } };
  const [, rootAp, meshAp, offAp] = view.inventory();
  assert.equal(rootAp.ch5, '36, 149');
  assert.equal(rootAp.uptime, 172800);
  assert.equal(meshAp.ch5, '149');
  assert.equal(meshAp.parent, 'Root AP');
  assert.equal(meshAp.uptime, 3600);
  assert.equal(offAp.uptime, null);
  const uptimeCol = view.table.cols.find(c => c.key === 'uptime');
  assert.ok(uptimeCol.render(rootAp));
  assert.equal(uptimeCol.render(offAp), null);
});
