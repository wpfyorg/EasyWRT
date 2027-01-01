// NODE_PATH=.work/tests/node_modules node --test tests/shared-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const source = (name) => fs.readFileSync(path.join(resources, name), 'utf8');
const tick = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise(setImmediate); };

if (!String.prototype.format)
  String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

function makeDom(url = 'https://router.test/') {
  const dom = new JSDOM('<!doctype html><body></body>', { url });
  const { window } = dom;
  const { document } = window;
  window.String.prototype.format = String.prototype.format;
  window.requestAnimationFrame = () => 0;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null && val !== false) {
        el.setAttribute(key, val === true ? '' : val);
        if (key === 'checked' || key === 'disabled' || key === 'selected') el[key] = val !== false && val != null;
      }
    }
    const add = (item) => {
      if (item == null || item === false) return;
      if (Array.isArray(item)) return item.forEach(add);
      if (item instanceof window.Node) return el.appendChild(item);
      el.appendChild(document.createTextNode(String(item)));
    };
    add(children);
    return el;
  }
  const content = (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false));
  return { window, document, E, content };
}

function loader(modules = {}) {
  const required = [];
  return {
    required,
    env: {},
    url: (s) => '/' + s,
    toURL: (s) => '/' + s,
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [v],
    require(name) {
      required.push(name);
      if (Object.prototype.hasOwnProperty.call(modules, name))
        return Promise.resolve(modules[name]);
      return Promise.reject(new Error(`HTTP error 404 while loading class file "${name}"`));
    }
  };
}

function makeTable(E, content) {
  return class Table {
    constructor(cols, opts = {}) {
      this.cols = cols; this.opts = opts; this.sort = opts.sort || { key: null, dir: 1 };
      this.rows = []; this.shown = null; this.content = E('div'); this.status = E('div');
      this.node = E('div', {}, [this.content, this.status]); this.foot = E('div');
    }
    update(rows, filtered = false) {
      this.rows = rows; this.filtered = filtered;
      if (!rows.length) {
        if (this.opts.empty) content(this.status, this.opts.empty());
        else { const [title, text] = this.opts.unavailable?.() || this.opts.noData || ['No data', '']; content(this.status, [E('strong', {}, [title]), text || '']); }
        return;
      }
      this.status.replaceChildren();
      const visible = this.cols.filter(c => c.fixed || !c.hidden);
      content(this.content, E('table', {}, [E('tbody', {}, rows.map(r => E('tr', {}, visible.map(c => E('td', {}, [c.render ? c.render(r) : r[c.key]])))))]));
    }
    customize() {}
  };
}

/* ---------- Insights ---------- */

async function insights(modules = {}, store = () => null) {
  const { window, document, E, content } = makeDom();
  const calls = { rpc: [], nlbw: [], rrd: 0, cap: 0, toggle: 0, polls: [] };
  const L = loader(modules);
  const rpc = {
    declare: (spec) => async (...args) => {
      calls.rpc.push([spec.object, spec.method, ...args]);
      if (spec.object === 'luci' && spec.method === 'getConntrackList')
        return { result: [{ src: '1.2.3.4', dst: '5.6.7.8', layer4: 'tcp', bytes: 10, packets: 1 }] };
      return {};
    }
  };
  const nlbw = {
    periods: async () => { calls.nlbw.push('periods'); return { periods: ['2026-01-01'] }; },
    names: async () => { calls.nlbw.push('names'); return {}; },
    dependencies: async () => { calls.nlbw.push('dependencies'); return { ok: true, missing: {} }; },
    runState: async () => { calls.nlbw.push('runState'); return { ok: true, data: { columns: ['mac', 'proto', 'port', 'conns', 'rx_bytes', 'tx_bytes'], data: [['AA:BB:CC:DD:EE:FF', 'TCP', 443, 1, 100, 20]] } }; },
    key: (p, port) => `${p} ${port}`
  };
  const chart = {
    RANGES: { '1h': { every: 1, axis: {} }, '1d': { every: 1, axis: {} }, '1w': { every: 1, axis: {} }, '1m': { every: 1, axis: {} } },
    create: () => ({ node: E('div'), update() {}, hide() {} }),
    rrd: async () => { calls.rrd++; return { times: [1, 2, 3, 4], cols: [[10, 20, 30, 40], [5, 6, 7, 8]] }; },
    labels: () => []
  };
  const data = {
    useStyles: async () => {}, load: async () => ({ board: { hostname: 'router' }, clients: [{ mac: 'AA:BB:CC:DD:EE:FF', display: 'Laptop' }], devices: {}, wans: [{ up: true, l3_device: 'wan', device: 'wan' }], lan: { l3_device: 'br-lan' } }),
    poll: (fn, interval) => calls.polls.push(interval), fmtBytes: n => `${n} B`, fmtRate: n => `${n} bit/s`,
    icon: () => E('span'), rrdPath: (h, d) => `/rrd/${h}/${d}`, isPrivate4: () => false, isLinkLocal: () => false, isULA: () => false
  };
  const Table = makeTable(E, content);
  const cui = {
    store, search: () => E('div', {}, [E('input', { type: 'search' })]), side: (x) => E('div', {}, x),
    cap: (items) => { calls.cap++; return E('div', {}, items.map(i => E('span', {}, [i.label]))); },
    Table, toggle: () => { calls.toggle++; return E('button'); },
    group: (id, title, body) => E('section', {}, [title, body]),
    links: (items) => E('div', {}, items.filter(Boolean).map(([label]) => E('button', {}, [label]))),
    empty: (icon, title, text) => E('div', {}, [E('strong', {}, [title]), text || '']),
    client: c => E('span', {}, [c.display || '']), check: () => E('span'), downloadCSV: () => {}
  };
  const ui = { menu: { load: async () => ({ children: { admin: { children: { settings: { children: { management: { satisfied: true } } } } } } }) } };
  const env = {
    view: { extend: o => o }, rpc, dom: { content }, ui, data, cui, chart, E,
    _: s => s, L, location: { href: '' }, window, document
  };
  env.liveView = Function('baseclass', 'dom', 'data', 'E', '_', 'L', 'document', source('cortex/connections.js'))(env.view, env.dom, data, E, env._, L, document);
  const view = Function(...Object.keys(env), source('view/cortex/insights.js'))(...Object.values(env));
  const loaded = await view.load();
  const root = view.render(loaded);
  await tick();
  return { view, root, calls, L };
}

test('Insights without traffic or history keeps core Flows and makes no nlbw or rrd calls', async () => {
  const ctx = await insights({});
  assert.equal(ctx.view.traffic, false);
  assert.equal(ctx.view.body.hidden, true, 'Activity section hidden when traffic module is absent');
  assert.equal(ctx.calls.cap, 0, 'no Activity tab when traffic module is absent');
  assert.equal(ctx.calls.toggle, 0);
  assert.equal(ctx.calls.rrd, 0);
  assert.deepEqual(ctx.calls.nlbw, []);
  assert.ok(ctx.calls.rpc.some(c => c[0] === 'luci' && c[1] === 'getConntrackList'));
  assert.match(ctx.root.textContent, /1\.2\.3\.4/);
  assert.equal(ctx.view.sideBox.textContent, '');
});

test('Insights traffic present and history absent/present follow module presence', async () => {
  const { window, document, E, content } = makeDom();
  const calls = { nlbw: [], rrd: 0, toggle: 0 };
  const nlbwMod = {
    periods: async () => { calls.nlbw.push('periods'); return { periods: [] }; },
    names: async () => { calls.nlbw.push('names'); return {}; },
    dependencies: async () => { calls.nlbw.push('dependencies'); return { ok: true, missing: {} }; },
    runState: async () => { calls.nlbw.push('runState'); return { ok: true, data: { columns: ['mac', 'proto', 'port', 'conns', 'rx_bytes', 'tx_bytes'], data: [['AA:BB:CC:DD:EE:FF', 'TCP', 443, 1, 100, 20]] } }; },
    key: (p, port) => `${p} ${port}`
  };
  const chart = {
    RANGES: { '1h': { every: 1, axis: {} } }, create: () => ({ node: E('div'), update() {}, hide() {} }),
    rrd: async () => { calls.rrd++; return { times: [1, 2, 3, 4], cols: [[10, 20, 30, 40], [5, 6, 7, 8]] }; }, labels: () => []
  };
  const data = {
    useStyles: async () => {}, load: async () => ({ board: { hostname: 'router' }, clients: [], devices: {}, wans: [{ up: true, l3_device: 'wan', device: 'wan' }], lan: {} }),
    poll() {}, fmtBytes: n => `${n} B`, fmtRate: String, icon: () => E('span'), rrdPath: () => '/rrd', isPrivate4: () => false, isLinkLocal: () => false, isULA: () => false
  };
  const Table = makeTable(E, content);
  const cui = {
    store: () => null, search: () => E('div', {}, [E('input')]), side: x => E('div', {}, x), cap: () => E('div'), Table,
    toggle: () => { calls.toggle++; return E('button'); }, group: (i, t, b) => E('section', {}, [t, b]),
    links: () => E('div'), empty: (i, t, x) => E('div', {}, [t, x || '']), client: c => E('span', {}, [c.display || '']),
    check: () => E('span'), downloadCSV: () => {}
  };
  const ui = { menu: { load: async () => ({ children: { admin: { children: { settings: { children: { management: { satisfied: true } } } } } } }) } };
  const build = async (modules) => {
    calls.nlbw = []; calls.rrd = 0; calls.toggle = 0;
    const env = { view: { extend: o => o }, rpc: { declare: () => async () => ({ result: [] }) }, dom: { content }, ui, data, cui, chart, E, _: s => s, L: loader(modules), location: { href: '' }, window, document };
    env.liveView = Function('baseclass', 'dom', 'data', 'E', '_', 'L', 'document', source('cortex/connections.js'))(env.view, env.dom, data, E, env._, env.L, document);
    const view = Function(...Object.keys(env), source('view/cortex/insights.js'))(...Object.values(env));
    const root = view.render(await view.load());
    await tick();
    return { view, root, calls };
  };
  const absentHistory = await build({ 'cortex.nlbw': nlbwMod });
  assert.equal(absentHistory.view.traffic, true);
  assert.deepEqual([...absentHistory.calls.nlbw].sort(), ['dependencies', 'names', 'periods', 'runState']);
  assert.equal(absentHistory.calls.rrd, 0);
  assert.equal(absentHistory.calls.toggle, 0);
  assert.equal(absentHistory.root.textContent.includes('Stats'), false);
  assert.match(absentHistory.root.textContent, /100 B/);

  const present = await build({ 'cortex.nlbw': nlbwMod, 'cortex.history': {} });
  assert.equal(present.calls.rrd, 0);
  assert.equal(present.calls.toggle, 0);

  const aps = [{ mac: 'AA:AA:AA:AA:AA:01' }];
  const paired = await build({ 'cortex.nlbw': nlbwMod, 'cortex.accesspoints': { snapshot: async () => ({ aps }) } });
  assert.deepEqual(paired.view.aps, aps, 'paired access points reach the client rankings');
});

/* ---------- Internet ---------- */

async function internet({ modules = {}, sqm = true, hash = '', sqmStatus = null } = {}) {
  const { window, document, E, content } = makeDom('https://router.test/admin/settings/internet' + hash);
  const calls = { latencyStatus: 0, latencySettings: 0, speedSchedule: 0, speedHistory: 0, speedSettings: 0, sqmLoad: 0, rrd: 0, wanform: 0, save: [] };
  const L = loader(modules);
  const set = {
    PROTO_LABEL: { dhcp: 'DHCP' }, EDITABLE_PROTO: ['dhcp'], useStyles: async () => {},
    quiet: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    loadOpt: async (names) => { calls.sqmLoad++; return sqm ? ['sqm'] : []; },
    ifaces: async () => [{ interface: 'wan', up: true, device: 'eth0', l3_device: 'eth0', 'ipv4-address': [] }],
    ports: async () => [], status: (up, label) => E('span', {}, [label || '']),
    box: (title, icon, body, actions) => E('section', {}, [E('h3', {}, [title || '']), body, actions || '']),
    table: (cols, rows) => E('table', {}, rows.map(r => E('tr', {}, cols.map(([t, fn]) => E('td', {}, [fn(r)]))))),
    info: t => E('div', {}, [t]), links: rows => E('div', {}, rows.map(([t, h]) => E('a', { href: h }, [t]))),
    editor: () => E('div'), Form: function () { this.node = E('div'); }
  };
  const wanform = { have: { sqm: true }, sqm: sqmStatus ? { status: sqmStatus } : undefined, load: async () => { calls.wanform++; }, build: () => ({ form: E('div'), before: null }), portLabel: d => d };
  const data = {
    load: async () => ({ board: { hostname: 'Gateway' }, uplink: { iface: { interface: 'wan' } }, ports: [], ifaces: [], netcfg: {}, wifaces: [] }),
    isp: async () => null, icon: () => E('span'), netLabel: s => s, linkSpeed: String, fmtDuration: String,
    fmtMbit: v => `${(+v).toFixed(1)} Mbit/s`, fmtBytes: String, fmtMs: String, BAND: {}, isLinkLocal: () => false,
    rrdPath: (h, d) => `/rrd/${h}/${d}`
  };
  const uci = { load: async () => {}, sections: () => [{ enabled: '1', interface: 'eth0', download: '2000', upload: '1000' }] };
  const chart = { rrd: async () => { calls.rrd++; return { cols: [[125000], [62500]] }; } };
  const ui = { changes: { init() {} }, menu: { load: async () => ({ children: { admin: { children: { wifi: { satisfied: true }, settings: { children: {} } } } } }) } };
  const env = {
    view: { extend: o => o }, rpc: { declare: () => async () => null }, dom: { content }, _: s => s, E, window, document,
    location: { hash, pathname: '/cgi-bin/luci/admin/settings/internet' }, history: { replaceState() {} }, requestAnimationFrame: fn => fn(),
    L, uci, data, set, wanform, chart, vui: { wanGuard: () => null },
    wan: { wanZone: () => '', wans: () => [{ '.name': 'wan', proto: 'dhcp', device: 'eth0' }], bridge: () => ({ ports: [] }), baseDev: d => String(d || '').split('.')[0], downWhy: () => null },
    cui: { drawer: () => {} }, ui
  };
  const view = Function(...Object.keys(env), source('view/cortex/set/internet.js'))(...Object.values(env));
  const root = view.render(await view.load());
  await tick();
  return { view, root, calls, env, E };
}

test('Internet offers the package install when sqm-scripts was removed but its settings stayed', async () => {
  const ctx = await internet({ modules: {}, sqm: true, sqmStatus: { available: true, installed: false } });
  assert.equal(ctx.view.sqmAvailable, false);
  assert.equal(ctx.view.sqmMissing, true);
  assert.match(ctx.root.textContent, /Needs sqm-scripts/);
});

test('Internet hides latency and speed test when absent and disables Smart Queues without breaking manual WAN', async () => {
  const ctx = await internet({ modules: {}, sqm: false, hash: '#latency' });
  assert.equal(ctx.view.latency, null);
  assert.equal(ctx.view.lat, null);
  assert.equal(ctx.view.speedtest, null);
  assert.equal(ctx.view.sqmAvailable, false);
  assert.equal(ctx.calls.latencyStatus, 0);
  assert.equal(ctx.calls.speedSchedule, 0);
  assert.equal(ctx.calls.speedHistory, 0);
  assert.equal(ctx.root.querySelector('#u-latency'), null);
  assert.equal(ctx.root.querySelector('#u-speedtest'), null);
  assert.equal(ctx.root.querySelector('.u-it-adv').hidden, true);
  assert.equal(ctx.env.wanform.have.sqm, false, 'Smart Queue controls hidden when sqm module is absent');
  assert.match(ctx.root.textContent, /Internet connections/);

  ctx.view.snap = { board: { hostname: 'Gateway' }, uplink: { iface: { interface: 'wan' } } };
  ctx.view.live = { wan: { up: true, device: 'eth0', l3_device: 'eth0' } };
  ctx.view.hist = [];
  const cell = ctx.view.peakUtil({ '.name': 'wan' });
  await tick();
  assert.equal(cell.textContent, '1.0 Mbit/s / 0.5 Mbit/s');
  assert.doesNotMatch(cell.dataset.tip, /Smart Queue/i);
});

test('Internet keeps latency and SQM capacity when their modules are present', async () => {
  const calls = { latencyStatus: 0, latencySettings: 0 };
  const latency = {
    status: async () => { calls.latencyStatus++; return { targets: [] }; },
    settings: () => { calls.latencySettings++; return 'latency-settings'; }
  };
  const ctx = await internet({
    modules: { 'cortex.latency': latency },
    sqm: true,
    hash: '#latency'
  });
  assert.equal(ctx.view.latency, latency);
  assert.equal(calls.latencyStatus, 1);
  assert.equal(calls.latencySettings, 1);
  assert.match(ctx.root.textContent, /latency-settings/);
  assert.equal(ctx.env.wanform.have.sqm, true);
  ctx.view.snap = { board: { hostname: 'Gateway' }, uplink: { iface: { interface: 'wan' } } };
  ctx.view.live = { wan: { up: true, device: 'eth0', l3_device: 'eth0' } };
  ctx.view.hist = [];
  const cell = ctx.view.peakUtil({ '.name': 'wan' });
  await tick();
  assert.equal(cell.textContent, '50% / 50%');
  assert.match(cell.dataset.tip, /Smart Queues rates/);
});

test('Internet ignores malformed latency export before calling status', async () => {
  const ctx = await internet({ modules: { 'cortex.latency': {} }, hash: '#latency' });
  assert.equal(ctx.view.latency, null);
  assert.equal(ctx.view.lat, null);
  assert.equal(ctx.root.querySelector('#u-latency'), null);
});

/* ---------- Management ---------- */

async function management({ modules = {}, tree, missing, packages = [] } = {}) {
  const { window, document, E } = makeDom('https://router.test/management');
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const calls = { feature_review: 0 };
  const menuTree = tree || { children: { admin: { children: {
    wifi: { satisfied: true, readonly: false, children: { chanai: { satisfied: true, readonly: false } } },
    settings: { children: {
    management: { satisfied: true, readonly: false },
    onboarding: { satisfied: true, readonly: false },
    internet: { satisfied: true, readonly: false }
  } } } } } };
  const missingMap = missing || { live: ['ucode-mod-uloop'], clients: ['ucode-mod-socket'], activity: ['nlbwmon'], history: ['rrdtool1'], measurements: ['curl'], channels: ['ucode-mod-nl80211'], protection: ['ucode-mod-socket'], protection_pairing: ['ucode-mod-socket'] };
  const env = {
    E, _: s => s, view: { extend: x => x }, window, document, location: window.location, history: window.history,
    HTMLElement: window.HTMLElement, Node: window.Node,
    rpc: {
      declare: ({ object, method }) => {
        if (method === 'set_settings') return async () => ({ enabled: true });
        if (object === 'easywrt' && method === 'dependencies') return async () => ({ missing: missingMap });
        if (object === 'easywrt.update') return async () => null;
        if (object === 'easywrt.addons' && method === 'inventory') return async () => ({ mode: 'core', capabilities: {}, packages });
        if (object === 'easywrt.addons' && method === 'feature_review') return async () => { calls.feature_review++; return { ok: false, can_apply: false, reason: 'not needed' }; };
        return async () => null;
      },
      getSessionID: () => 'test-session'
    },
    ui: { menu: { load: async () => menuTree, flushCache: () => {} }, showModal() {}, hideModal() {}, addNotification() {} },
    baseclass: { extend: x => x.__init__ ? Object.assign(function (...args) { x.__init__.apply(this, args); }, { prototype: x }) : x },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat()) },
    data: { icon: () => '', store: () => null, fmtBytes: n => `${n} B`, loadCss: async () => {}, useStyles: async () => {}, loadOpt: async () => [], info: async () => ({ memory: { total: 100, available: 40 }, root: { total: 4, avail: 1 } }), board: async () => ({ model: 'Test Router' }), isp: async () => null },
    uci: { load: async () => null, unload: () => {}, sections: () => [], get: () => null },
    L: Object.assign(loader(modules), { env: { cgi_base: '/cgi-bin' } }),
    requestAnimationFrame: fn => window.queueMicrotask(fn)
  };
  const load = (name) => window.Function(...Object.keys(env), fs.readFileSync(`overlay/${name.startsWith('cortex') ? 'www/luci-static/resources/' : ''}${name}.js`, 'utf8'))(...Object.values(env));
  env.set = window.Function(...Object.keys(env), source('cortex/set.js'))(...Object.values(env));
  const view = window.Function(...Object.keys(env), source('view/cortex/set/management.js'))(...Object.values(env));
  const root = view.render(await view.load());
  document.body.append(root);
  await tick();
  return { view, root, document, calls, env };
}

test('Management hides dependency rows for intentionally absent optional packages but keeps Issue #1 diagnostics', async () => {
  const ctx = await management({
    modules: {},
    tree: { children: { admin: { children: { wifi: { satisfied: true }, settings: { children: {
      management: { satisfied: true }, onboarding: { satisfied: true }
    } } } } } },
    packages: [ { id: 'wifi', installed: false }, { id: 'clientid', installed: false } ]
  });
  const row = (id) => ctx.root.querySelector(`[data-feature="${id}"]`);
  assert.ok(row('live'));
  assert.ok(row('protection'));
  assert.ok(row('protection_pairing'));
  for (const id of ['activity', 'history', 'measurements', 'channels', 'clients'])
    assert.equal(row(id), null, id);
  assert.doesNotMatch(ctx.root.textContent, /Traffic accounting|Historical throughput|Speed tests and latency|Channel AI|Client identification/);
  assert.equal(ctx.calls.feature_review, 0);
});

test('Management shows optional dependency rows when their modules are present and routes allow', async () => {
  const modules = {
    'cortex.nlbw': { periods: () => {}, names: () => {}, run: () => {}, key: () => '' },
    'cortex.history': {},
    'cortex.latency': { status: () => {}, settings: () => {} },
    'cortex.chanai': { status: () => {} }
  };
  const ctx = await management({ modules, packages: [ { id: 'clientid', installed: true } ] });
  for (const id of ['live', 'clients', 'activity', 'history', 'measurements', 'channels', 'protection', 'protection_pairing'])
    assert.ok(ctx.root.querySelector(`[data-feature="${id}"]`), id);
  assert.match(ctx.root.querySelector('[data-feature="activity"]').textContent, /Needs extra packages/);
  assert.match(ctx.root.querySelector('[data-feature="activity"]').textContent, /Packages: nlbwmon/);
  assert.equal(ctx.root.querySelector('[data-feature="activity"] [data-tip]'), null);

  const restrictedTree = { children: { admin: { children: {
    wifi: { satisfied: true, children: { chanai: { satisfied: false } } },
    settings: { children: {
    management: { satisfied: true }, onboarding: { satisfied: true },
    internet: { satisfied: false }
  } } } } } };
  const restricted = await management({ modules, tree: restrictedTree, packages: [ { id: 'clientid', installed: true } ] });
  assert.equal(restricted.root.querySelector('[data-feature="channels"]'), null);
  assert.equal(restricted.root.querySelector('[data-feature="measurements"]'), null);
  assert.ok(restricted.root.querySelector('[data-feature="activity"]'));
});

/* ---------- Protection ---------- */

async function protection({ modules = {}, activityRoute = false, adguard = true } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/settings/protection');
  const calls = { engine: 0, snapshot: 0, activity: 0 };
  const tree = { children: { admin: { children: { settings: { children: {
    protection: { satisfied: true, readonly: false },
    ...(activityRoute ? { activity: { satisfied: true } } : {})
  } } } } } };
  const handlers = {
    engine: async () => { calls.engine++; return { profile: adguard ? 'adguardhome' : 'none', installed: adguard, running: adguard, configured: adguard }; },
    snapshot: async () => { calls.snapshot++; return { protection: true, filtering: true, domains: [], allowed: [], stats: { queries: 10, blocked: 2 }, blocks: [], lists: [], clients: [] }; },
    adguard_service_state: async () => ({ ok: true, ownership: { mode: 'managed', origin: 'new' }, installed: adguard, ready: adguard, setup: false, snapshots: [] }),
    dependencies: async () => ({ missing: {} }),
    adguard_job_status: async (id) => ({ id, done: true, ok: true, steps: [] }),
    job_status: async (id) => ({ id, done: true, ok: true, steps: [] })
  };
  const activity = {
    snapshot: async () => { calls.activity++; return { available: true, source: 'adguard', total: 10, apps: [] }; },
    guardTotals: () => E('div', { class: 'mock-totals' }, ['Totals']),
    message: () => 'activity message', share: () => '50%'
  };
  const env = {
    window, E, _: s => s, view: { extend: x => x }, dom: { content: (n, c) => n.replaceChildren(...[c].flat(Infinity).filter(x => x != null && x !== false)) },
    ui: { menu: { load: async () => tree }, showModal() {}, hideModal() {} },
    recognition: { app: () => '', device: () => '' }, cui: { icon: () => '', client: () => '' },
    network: { load: async () => ({ clients: [] }), fmtBytes: n => n + ' B' },
    set: { box: (title, icon, items) => E('section', {}, [E('h3', {}, [title]), ...(items || [])]), useStyles: async () => {} },
    rpc: { declare: ({ method }) => handlers[method] || (async () => ({ ok: true })) },
    L: loader(modules)
  };
  if (modules.__injectActivity) env.dnsActivity = activity;
  const view = window.Function(...Object.keys(env), source('view/cortex/set/protection.js'))(...Object.values(env));
  await view.load();
  const root = view.render();
  document.body.append(root);
  await tick(20);
  return { view, root, calls, document };
}

test('Protection renders without DNS Activity module and skips its snapshot call', async () => {
  const ctx = await protection({ modules: {} });
  assert.equal(ctx.calls.activity, 0);
  assert.equal(ctx.calls.snapshot, 1);
  assert.match(ctx.root.textContent, /DNS queries/);
  assert.match(ctx.root.textContent, /Top apps/);
  assert.match(ctx.root.textContent, /DNS Activity is not installed/);
});

test('Protection skips DNS Activity snapshot when its route is restricted and uses it when allowed', async () => {
  let snapshots = 0;
  const activityModule = {
    snapshot: async () => { snapshots++; return { available: true, source: 'adguard', total: 10, apps: [] }; },
    guardTotals: () => ({ tag: 'totals' }), message: () => 'activity message', share: () => '50%'
  };
  const restricted = await protection({ modules: { 'cortex.activity': activityModule }, activityRoute: false });
  assert.equal(snapshots, 0);
  assert.doesNotMatch(restricted.root.textContent, /activity message/);
  const allowed = await protection({ modules: { 'cortex.activity': activityModule }, activityRoute: true });
  assert.ok(snapshots >= 1);
  assert.match(allowed.root.textContent, /activity message/);
});

/* ---------- Storage ---------- */

async function storageView({ modules = {}, routes = {}, state = { mode: 'ram' } } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/settings/storage');
  const calls = { status: 0, editor: 0, transfer: 0, cloudStatus: 0, save: 0, cloudDisconnect: 0 };
  const storageMod = {
    status: async () => { calls.status++; return state; },
    styles: async () => null,
    editor: () => {
      calls.editor++;
      const root = E('div', { class: 'ew-storage-editor' }, [
        E('label', { class: 'ew-location' }, [E('input', { type: 'radio', value: 'ram' }), 'Temporary memory']),
        E('label', { class: 'ew-location' }, [E('input', { type: 'radio', value: 'cloud' }), 'Cloudflare'])
      ]);
      return root;
    },
    transfer: () => { calls.transfer++; return E('div', { class: 'ew-files' }); }
  };
  if (modules.__storage) modules = Object.assign({}, modules, { 'cortex.storage': storageMod });
  const tree = { children: { admin: { children: { settings: { children: Object.assign({ storage: { satisfied: true } }, routes) } } } } };
  const env = {
    E, _: s => s, view: { extend: x => x }, window, document,
    ui: { menu: { load: async () => tree } },
    set: { useStyles: async () => null },
    L: loader(modules)
  };
  const view = window.Function(...Object.keys(env), source('view/cortex/set/storage.js'))(...Object.values(env));
  const root = view.render(await view.load());
  document.body.append(root);
  await tick();
  return { view, root, calls, document };
}

test('Storage renders without its helper and hides missing cloud controls while preserving settings', async () => {
  const absent = await storageView({ modules: {} });
  assert.match(absent.root.textContent, /Log storage is not available/);

  const hidden = await storageView({ modules: { __storage: true }, routes: {} });
  assert.equal(hidden.calls.editor, 1);
  assert.ok(hidden.root.querySelector('input[value="ram"]'));
  assert.equal(hidden.root.querySelector('input[value="cloud"]'), null);
  assert.equal(hidden.root.textContent.includes('DNS Activity'), false);
  assert.equal(hidden.root.textContent.includes('System events'), false);

  const linked = await storageView({
    modules: { __storage: true },
    routes: { activity: { satisfied: true }, 'logs/events': { satisfied: true } }
  });
  // The events route lives under admin/status/logs/events, not settings.
  assert.ok(linked.root.querySelector('a[href="/admin/settings/activity"]'));

  const present = await storageView({ modules: { __storage: true, 'cortex.cloud': {} } });
  assert.ok(present.root.querySelector('input[value="cloud"]'));

  const cloudMode = await storageView({ modules: { __storage: true }, state: { mode: 'cloud' } });
  assert.equal(cloudMode.calls.editor, 0);
  assert.match(cloudMode.root.textContent, /Cloud storage controls require the Cloud module\. Existing storage settings are kept\./);
  assert.equal(cloudMode.root.querySelector('a[href="/admin/settings/addons"]')?.textContent, 'Open Add-ons');
  assert.equal(cloudMode.calls.cloudStatus, 0);
  assert.equal(cloudMode.calls.save, 0);
  assert.equal(cloudMode.calls.cloudDisconnect, 0);
});

/* ---------- Onboarding ---------- */

async function onboarding(inventory, onboardingState = { state: 'in_progress', step: 3, mode: 'single', addons: [] }) {
  const { window, document, E } = makeDom('https://router.test/admin/settings/onboarding');
  class Form {
    constructor() { this.rows = []; this.node = E('div', { class: 'u-form' }); }
    head(title) { this.node.append(E('div', { class: 'u-fhead' }, [title])); }
    add(f) { f.err = E('div', { class: 'u-ferr' }); f.row = E('div', { class: 'u-frow' }, [f.ctl]); this.rows.push(f); this.node.append(f.row); }
    input(key, label, val, o = {}) { const i = E('input', { 'aria-label': label }); i.value = val ?? ''; const f = { key, ctl: i, get: () => i.value }; this.add(f); return f; }
    select(key, label, val, choices) { const s = E('select', { 'aria-label': label }); s.value = val ?? ''; const f = { key, ctl: s, get: () => s.value }; this.add(f); return f; }
    values() { return {}; }
    validate() { return true; }
  }
  const env = {
    E, _: s => s, view: { extend: x => x }, window,
    rpc: { declare: () => async () => null },
    uci: { sections: () => [], get: () => null },
    data: { icon: () => '', fmtBytes: n => `${n} B`, info: async () => ({}), board: async () => ({ model: 'Router' }), radios: async () => ({ radio0: {} }), ifaces: async () => [] },
    set: { useStyles: async () => null, loadOpt: async () => ['system', 'network', 'wireless', 'firewall'], timezones: async () => ({}), wans: () => [{ '.name': 'wan', proto: 'dhcp' }], PROTO_LABEL: { dhcp: 'DHCP' }, ADMIN_PW_MIN: 8, vHost: () => null, vAdminPw: () => null, Form },
    ui: { menu: { load: async () => ({ children: { admin: { children: { settings: { children: {
      onboarding: { satisfied: true, readonly: false },
      wifi: { satisfied: true }, accesspoints: { satisfied: true }, profiles: { satisfied: true }, protection: { satisfied: true }, internet: { satisfied: true }
    } } } } } }), flushCache() {} } },
    location: { href: '' },
    L: { url: p => '/' + p, toArray: v => v == null ? [] : Array.isArray(v) ? v : [v] }
  };
  const view = window.Function(...Object.keys(env), source('view/cortex/onboarding.js'))(...Object.values(env));
  const root = view.render([ , [ 'system', 'network', 'wireless', 'firewall' ], {}, {}, { model: 'Router' }, { radio0: {} }, [], inventory, onboardingState, true ]);
  document.body.append(root);
  await tick();
  return { view, root, window };
}

function baseInventory(extra = []) {
  return {
    mode: 'core', capabilities: { install: true, offline: false, writable: true, free_kb: 1000, tmp_kb: 1000 },
    packages: [
      { id: 'wifi', name: 'Wi-Fi', installed: false, available: true, action: 'install', dependencies: [] },
      { id: 'multiap', name: 'Multi AP', installed: false, available: true, action: 'install', dependencies: ['wifi'] },
      { id: 'speedtest', name: 'Speed Test', installed: false, available: true, action: 'install', dependencies: [] },
      { id: 'adguard', name: 'AdGuard Home', installed: false, available: true, action: 'install', dependencies: [] },
      { id: 'usteer', name: 'uSteer', installed: false, available: true, action: 'install', dependencies: ['wifi'] },
      ...extra
    ]
  };
}

test('Onboarding only offers known packages unless catalog inventory reports new modules, and never auto-selects them', async () => {
  const known = await onboarding(baseInventory());
  const labels = () => [...known.root.querySelectorAll('label.u-wiz-plugin')].map(l => l.textContent);
  assert.ok(labels().some(t => /Speed Test/.test(t)));
  assert.ok(labels().some(t => /AdGuard Home/.test(t)));
  assert.ok(labels().some(t => /uSteer/.test(t)));
  assert.equal(labels().some(t => /Traffic/.test(t)), false);

  const reported = await onboarding(baseInventory([
    { id: 'traffic', name: 'Traffic Analytics', summary: 'Bandwidth accounting.', installed: false, available: true, action: 'install', dependencies: [] }
  ]));
  const traffic = [...reported.root.querySelectorAll('label.u-wiz-plugin')].find(l => /Traffic Analytics/.test(l.textContent));
  assert.ok(traffic, 'reported catalog module is offered');
  const input = traffic.querySelector('input[type=checkbox]');
  assert.equal(input.checked, false, 'new optional module is not auto-selected');
  assert.deepEqual(reported.view.addons, []);
  input.checked = true;
  input.dispatchEvent(new reported.window.Event('change'));
  assert.ok(reported.view.addons.includes('traffic'), 'user can still select a reported module');

  const saved = await onboarding(baseInventory([
    { id: 'traffic', name: 'Traffic Analytics', installed: false, available: true, action: 'install', dependencies: [] }
  ]), { state: 'pending', step: null, mode: null, addons: ['traffic', 'unknown'] });
  assert.deepEqual(saved.view.addons, ['traffic'], 'restore only explicit selections still in inventory');
});

/* ---------- Topology ---------- */

async function topology(modules = {}, routeSatisfied = true) {
  const { window, document, E, content } = makeDom('https://router.test/admin/topology');
  const calls = { aps: 0, chanai: 0 };
  const snap = {
    board: { hostname: 'Gateway', model: 'Test' }, clients: [{ mac: 'A', display: 'Laptop', online: true, port: 'lan1', kind: 'laptop' }],
    radios: [], ports: [{ device: 'lan1', label: 'LAN 1', up: true, clients: [] }], devices: {}, wans: [], lan: { 'ipv4-address': [{ address: '192.168.1.1' }] },
    aps: [], managed: new Set(), local: new Map(), uplink: null
  };
  const modulesWithSpy = Object.assign({}, modules);
  if (modulesWithSpy['cortex.accesspoints']) {
    modulesWithSpy['cortex.accesspoints'] = { snapshot: async () => { calls.aps++; return { aps: [] }; } };
  }
  if (modulesWithSpy['cortex.chanai']) {
    modulesWithSpy['cortex.chanai'] = { status: async () => { calls.chanai++; return null; } };
  }
  const L = loader(modulesWithSpy);
  const env = {
    view: { extend: o => o }, E, _: s => s, L, window, document, dom: { content },
    rpc: { declare: ({ object, method }) => async () => { calls[object + '.' + method] = (calls[object + '.' + method] || 0) + 1; return null; } },
    ui: { menu: { load: async () => ({ children: { admin: { children: { settings: { children: {
      accesspoints: { satisfied: routeSatisfied }
    } } } } } }) } },
    data: { load: async () => snap, kindName: k => k, artName: () => null, isp: async () => null, useStyles: async () => {}, devImage: () => null, ispLogo: () => null, fmtRate: String, signalLevel: () => null },
    recognition: { glyph: c => c.kind || 'generic', device: () => null, mark: () => null },
    vui: { fromSnap: () => ({ bridge: { ports: [] } }) },
    cui: { store: () => null, svgEl: (name, attrs) => E(name, attrs || {}), icon: () => E('span'), links: () => E('div'), check: () => E('label', {}, [E('input')]), toggle: () => E('label'), group: (i, t, b) => E('section', {}, [t, b]), side: x => E('div', {}, x), cap: () => E('div'), Timeline: function () { this.node = E('div'); this.load = () => {}; } }
  };
  const view = window.Function(...Object.keys(env), source('view/cortex/topology.js'))(...Object.values(env));
  const loaded = await view.load();
  return { view, snap: loaded, calls, L };
}

test('Topology keeps local tree working without Multi AP or Channel AI and skips their modules', async () => {
  const ctx = await topology({});
  assert.deepEqual(ctx.calls, { aps: 0, chanai: 0, 'easywrt.timeline.changes': 1 });
  assert.equal(ctx.L.required.includes('cortex.accesspoints'), true);
  ctx.view.snap = ctx.snap;
  ctx.view.opts = { clients: true, ip: true, signal: true, ssid: true, channel: true, pending: false };
  const tree = ctx.view.tree();
  assert.equal(tree.id, 'net');
  const self = tree.children[0];
  assert.equal(self.id, 'self');
  assert.ok(self.children.some(n => n.id === 'port:lan1'));

  const present = await topology({ 'cortex.accesspoints': {} });
  assert.equal(present.calls.aps, 1);
  const denied = await topology({ 'cortex.accesspoints': {} }, false);
  assert.equal(denied.calls.aps, 0);
});
