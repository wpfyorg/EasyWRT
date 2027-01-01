// NODE_PATH=.work/tests/node_modules node --test tests/ap-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const owned = [
  'view/cortex/dashboard.js',
  'view/cortex/clients.js',
  'view/cortex/devices.js',
  'view/cortex/ports.js',
  'view/cortex/topology.js',
  'view/cortex/set/profiles.js',
  'cortex/profiles.js'
];
const tick = () => new Promise(resolve => setImmediate(resolve));
const routeTree = (accesspoints = { satisfied: true }) => ({ children: { admin: { children: { settings: { children: accesspoints ? { accesspoints } : {} } } } } });

function format(...args) {
  return this.replace(/%[sd]/g, () => args.shift());
}
String.prototype.format ||= format;

function copyResources(remove = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-ap-'));
  const copy = path.join(dir, 'resources');
  fs.cpSync(resources, copy, { recursive: true });
  for (const file of remove) fs.rmSync(path.join(copy, 'cortex', file), { force: true });
  return { dir, copy, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function moduleLoader(copy, modules = {}) {
  const required = [], calls = [];
  return {
    required, calls,
    url: s => '/' + s,
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    toArray: v => v ?? [],
    env: {},
    require(name) {
      required.push(name);
      const file = path.join(copy, name.replace(/\./g, '/') + '.js');
      if (!fs.existsSync(file)) return Promise.reject(new Error(`HTTP error 404 while loading class file "${name}"`));
      const mod = modules[name];
      if (mod && typeof mod === 'object' && mod.__calls) {
        mod.__calls.push(name);
        return Promise.resolve(mod.value);
      }
      return Promise.resolve(mod || null);
    }
  };
}

function makeDom(url = 'https://router.test/admin/settings/internet') {
  const dom = new JSDOM('<!doctype html><body></body>', { url });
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
    el.append(...[children].flat(Infinity).filter(x => x != null && x !== false));
    return el;
  }
  return { window, document, E };
}

test('core views have no mandatory AP or Channel AI imports and compile without those files', () => {
  for (const file of owned) {
    const source = fs.readFileSync(path.join(resources, file), 'utf8');
    assert.doesNotMatch(source, /^'require cortex\.(?:accesspoints|chanai)\b/m, file);
    assert.doesNotThrow(() => Function(source), file);
  }

  const { copy, cleanup } = copyResources(['accesspoints.js', 'chanai.js']);
  try {
    for (const file of owned) {
      const source = fs.readFileSync(path.join(copy, file), 'utf8');
      for (const match of source.matchAll(/'require (cortex\.[^']+?)(?: as [^']+)?'/g))
        assert.ok(fs.existsSync(path.join(copy, match[1].replaceAll('.', '/') + '.js')), `${file} imports ${match[1]}`);
    }
  } finally {
    cleanup();
  }
});

function dashboardEnv(copy, modules) {
  const { window, document, E } = makeDom();
  const snap = {
    board: { hostname: 'Gateway', model: 'Test', release: { distribution: 'OpenWrt', version: '25.12.6', revision: 'r1' } },
    info: { uptime: 100 }, clients: [], radios: [], ports: [], wans: [], ifaces: [], wifaces: [],
    uplink: null, lan: { device: 'br-lan' }, netcfg: {}
  };
  const element = () => E('div');
  const chart = {
    RANGES: {}, create: () => ({ tip: element(), legend: element(), node: element(), update() {}, hide() {} }),
    spark() {}, sparkScroll() {}, rrd: async () => null, labels: () => []
  };
  const latency = { GOOD: 50, status: async () => ({ targets: [] }), widget: () => ({ node: element(), bar: element(), load() {}, history: async () => null }) };
  const calls = [];
  const L = moduleLoader(copy, modules);
  const env = {
    view: { extend: obj => obj },
    rpc: { declare: ({ object, method }) => async (...args) => {
      if (object === 'easywrt.aps' || object === 'usteer' || object === 'cortex.chanai') calls.push([object, method]);
      if (object === 'easywrt' && method === 'health') return {};
      return method === 'history' ? [] : {};
    } },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    _: s => s, E, window, document, L,
    uci: { get_first: () => null, sections: () => [] },
    data: {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
      loadOpt: async () => [], useStyles: async () => {}, load: async () => snap, loadCss: async () => {},
      isp: async () => null, poll() {}, info: async () => snap.info,
      netLabel: s => s, fmtDuration: String, fmtRate: String, fmtMs: String, fmtBytes: String,
      fmtMbit: String, DATETIME: {}, BAND: {}, svgEl: () => element(), icon: () => element(),
      isLinkLocal: () => false, isULA: () => false, devImage: () => null, ispLogo: () => null,
      signalLevel: () => ({ tone: 'ok', word: 'Good' })
    },
    cui: {
      store: () => null, icon: () => element(), glyph: () => element(),
      kv: rows => rows.map(([k, v]) => E('div', {}, [k, v])),
      cap: () => element(), Panel: function () { this.open = () => {}; }
    },
    chart, latency,
    dashw: {
      period: () => null, tooltip: () => '', box: (t, body) => E('section', {}, body),
      draw() {}, customize() {}, layout: () => []
    },
    dnsActivity: { snapshot: async () => null },
    storage: { prompt() {} },
    radio: { widthOf: () => 80 },
    nlbw: { periods: async () => ({}), names: async () => ({}), run: async () => ({ columns: [], data: [] }) }
  };
  return { env, calls, E, document, window, L };
}

async function loadDashboard(copy, modules) {
  const { env, calls, L } = dashboardEnv(copy, modules);
  const source = fs.readFileSync(path.join(copy, 'view/cortex/dashboard.js'), 'utf8');
  const view = Function(...Object.keys(env), source)(...Object.values(env));
  const loaded = await view.load();
  const root = view.render(loaded);
  await tick(); await tick(); await tick();
  return { view, root, calls, env, L };
}

test('dashboard works with AP and Channel AI files physically absent and skips their APIs', async () => {
  const { copy, cleanup } = copyResources(['accesspoints.js', 'chanai.js']);
  try {
    const apCalls = [], chanaiCalls = [];
    const { view, root, calls, L } = await loadDashboard(copy, {
      'cortex.accesspoints': { __calls: apCalls, value: { snapshot: async () => ({ aps: [] }) } },
      'cortex.chanai': { __calls: chanaiCalls, value: { status: async () => null, radio: () => null, w160Ok: () => true, dfsOk: () => true } }
    });
    assert.ok(root.classList.contains('u-dash'));
    assert.equal(view.speed, null);
    assert.equal(apCalls.length, 0);
    assert.equal(chanaiCalls.length, 0);
    assert.deepEqual(calls.filter(([object]) => object === 'easywrt.aps' || object === 'cortex.chanai'), []);
    assert.ok(L.required.includes('cortex.accesspoints'));
    assert.ok(L.required.includes('cortex.chanai'));
  } finally { cleanup(); }
});

test('dashboard uses AP and Channel AI when their files are present', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const apCalls = [], chanaiCalls = [], snapshots = [];
    const ap = { snapshot: async () => { snapshots.push(1); return { aps: [{ id: 'ap1', name: 'Office', online: true, clients: [] }] }; } };
    const chanai = { status: async () => ({ radios: [] }), radio: () => null, w160Ok: () => true, dfsOk: () => true };
    const { view, L } = await loadDashboard(copy, {
      'cortex.accesspoints': { __calls: apCalls, value: ap },
      'cortex.chanai': { __calls: chanaiCalls, value: chanai }
    });
    assert.ok(apCalls.length >= 1);
    assert.ok(chanaiCalls.length >= 1);
    assert.ok(snapshots.length >= 1);
    assert.deepEqual(view.aps.map(a => a.name), ['Office']);
  } finally { cleanup(); }
});

test('dashboard skips AP and Channel AI polling when their routes are not permitted', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const apCalls = [], chanaiCalls = [];
    const { env, calls, L } = dashboardEnv(copy, {
      'cortex.accesspoints': { __calls: apCalls, value: { snapshot: async () => ({ aps: [] }) } },
      'cortex.chanai': { __calls: chanaiCalls, value: { status: async () => ({ radios: [] }) } }
    });
    env.ui = { menu: { load: async () => ({ children: { admin: { children: {
      wifi: { satisfied: true, children: { chanai: { satisfied: false } } },
      settings: { children: { accesspoints: { satisfied: false } } }
    } } } }) } };
    const source = fs.readFileSync(path.join(copy, 'view/cortex/dashboard.js'), 'utf8');
    const view = Function(...Object.keys(env), source)(...Object.values(env));
    await view.load();
    assert.equal(view.apRoute, false);
    assert.equal(view.chanaiRoute, false);
    assert.equal(apCalls.length, 0);
    assert.equal(chanaiCalls.length, 0);
    assert.equal(L.required.includes('cortex.accesspoints'), false);
    assert.equal(L.required.includes('cortex.chanai'), false);
    assert.deepEqual(calls.filter(([object]) => object === 'easywrt.aps' || object === 'cortex.chanai'), []);
  } finally { cleanup(); }
});

function clientsEnv(copy, modules, remote, permission, options = {}) {
  const calls = [];
  const pollers = [];
  const native = [
    { mac: 'AA:00:00:00:00:01', display: 'Local', port: 'lan1', via: 'LAN 1', ipaddrs: ['192.168.1.2'], online: true },
    { mac: 'AA:00:00:00:00:02', display: 'WiFi', wireless: { iface: { ssid: 'Home' } }, online: true }
  ];
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    CLASS_GROUP: {}, CLASS_NAME: {}, SIGNAL_TIERS: [], useStyles() {}, poll: fn => pollers.push(fn),
    load: async () => ({ clients: native, llonly: [], identify: options.identify !== false }), experience: () => 'Good',
    fmtRate: String, fmtDuration: String, fmtBytes: String, ip2n: () => 1, isULA: () => false,
    icon: () => ({}), devImage: () => null, classGlyph: () => 'generic', signalLevel: () => ({ tone: 'ok', word: 'Good' })
  };
  const { window, document, E } = makeDom('https://router.test/admin/clients');
  const dom = { content: (node, children) => { node.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)); } };
  const L = moduleLoader(copy, modules);
  const cui = {
    Table: class {
      constructor(cols, opts) { this.cols = cols; this.opts = opts; this.node = E('div'); this.foot = E('div'); this.rows = []; }
      update(rows) { this.rows = rows; }
      customize() {}
      select() {}
    },
    Panel: class {
      constructor() { this.node = E('div'); this.isOpen = false; }
      open(title, tabs, active) { this.title = title; this.tabs = tabs; this.active = active; this.isOpen = true; }
      close() { this.isOpen = false; }
    },
    group: (id, title, children) => E('div', { 'data-group': id }, children),
    check: (name, count, checked, click) => E('label', {}, [name, String(count)]),
    search: () => E('div', {}, [E('input')]),
    links: items => E('div', {}, items.filter(Boolean).map(([label, click]) => E('button', { click }, [label]))),
    side: items => E('div', {}, items),
    ticks() {}, toggle: () => E('div'), cap: (items, active, click) => E('div', {}, items.map(i => E('button', {}, [i.label]))),
    client: (c) => E('span', {}, [c.display || c.mac]),
    dot: () => E('span'), quick: () => E('div'), section: (title, body) => E('section', {}, [title, body]),
    kv: rows => rows.map(([k, v]) => E('div', {}, [k, v])),
    danger: items => E('div', {}, items.filter(Boolean).map(([label, click, disabled, why]) => E('button', { disabled: disabled ? '' : null, 'data-tip': why || null, click }, [label]))),
    note: text => E('p', {}, [text]),
    ident: o => E('div', {}, [o.glyph, o.title, o.sub, o.link, o.when, o.action]),
    cardAction: (icon, label, click) => E('button', { click }, [label]),
    store: () => null
  };
  const tree = routeTree(permission === undefined ? { satisfied: true } : permission);
  const admin = tree.children.admin.children;
  admin.clients = options.clients || { satisfied: true };
  admin.ports = options.ports || { satisfied: true };
  admin.network = { children: { dhcp: options.dhcp || { satisfied: true } } };
  admin.settings.children.networks = options.networks || { satisfied: true };
  if (options.wifi) admin.wifi = options.wifi;
  const env = {
    view: { extend: o => o }, dom, E, window, document, L, data, cui,
    rpc: { declare: () => async () => [] },
    fs: { exec_direct: async () => '' },
    chart: { card: () => E('div') },
    uci: { load: async () => {}, sections: () => [], add() {}, set() {}, remove() {}, save: async () => {} },
    ui: { menu: { load: async () => tree }, showModal() {}, hideModal() {}, changes: { init() {} } },
    _: s => s, location: window.location, history: window.history
  };
  return { env, calls, pollers, L, native };
}

async function loadClients(copy, modules, permission, options) {
  const { env, L, native, pollers } = clientsEnv(copy, modules, null, permission, options);
  const source = fs.readFileSync(path.join(copy, 'view/cortex/clients.js'), 'utf8');
  const view = Function(...Object.keys(env), source)(...Object.values(env));
  const snap = await view.load();
  const root = view.render(snap);
  env.document.body.append(root);
  await tick();
  return { view, snap, root, env, L, native, pollers };
}

function overviewBox(view, client, env) {
  const box = env.document.createElement('div');
  box.append(...[view.head(client), view.overview(client)].flat(Infinity).filter(x => x != null && x !== false));
  env.document.body.append(box);
  return box;
}

test('clients works with accesspoints.js physically absent and keeps local clients', async () => {
  const { copy, cleanup } = copyResources(['accesspoints.js']);
  try {
    const apCalls = [];
    const { view, snap, root, env, L, native } = await loadClients(copy, {
      'cortex.accesspoints': { __calls: apCalls, value: { snapshot: async () => ({ aps: [{ id: 'ap1', name: 'Office', online: true, clients: [{ mac: 'AA:00:00:00:00:03', ssid: 'Home' }] }] }) } }
    });
    assert.equal(apCalls.length, 0);
    assert.deepEqual(snap.clients.map(c => c.mac), native.map(c => c.mac));
    assert.ok(root);
    assert.equal(L.required.includes('cortex.accesspoints'), true);
    assert.equal(env.document.querySelector('a[href="/admin/settings/accesspoints"]'), null);
  } finally { cleanup(); }
});

test('clients merges remote AP associations when accesspoints.js is present', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const apCalls = [];
    const { view, snap, env, L } = await loadClients(copy, {
      'cortex.accesspoints': { __calls: apCalls, value: { snapshot: async () => ({ aps: [{ id: 'ap1', name: 'Office', online: true, clients: [{ mac: 'AA:00:00:00:00:03', ssid: 'Home', signal: -55 }] }] }) } }
    });
    assert.equal(apCalls.length, 1);
    const remote = snap.clients.find(c => c.mac === 'AA:00:00:00:00:03');
    assert.ok(remote);
    assert.equal(remote.ap, 'Office');
    assert.equal(L.required.includes('cortex.accesspoints'), true);
    const box = overviewBox(view, remote, env);
    assert.ok(box.querySelector('a[href="/admin/settings/accesspoints"]'));
  } finally { cleanup(); }
});

test('clients hides AP data and links when the Access Points route is denied', async () => {
  const { copy, cleanup } = copyResources();
  try {
    let snapshots = 0;
    const { snap, root, env, L } = await loadClients(copy, {
      'cortex.accesspoints': { __calls: [], value: { snapshot: async () => { snapshots++; return { aps: [{ id: 'ap1', name: 'Office', online: true, clients: [{ mac: 'AA:00:00:00:00:03', ssid: 'Home' }] }] }; } } }
    }, { satisfied: false });
    assert.equal(snapshots, 0);
    assert.equal(snap.clients.some(c => c.mac === 'AA:00:00:00:00:03'), false);
    assert.equal(root.isConnected, true);
    assert.equal(env.document.querySelector('a[href="/admin/settings/accesspoints"]'), null);
    assert.equal(L.required.includes('cortex.accesspoints'), true);
  } finally { cleanup(); }
});

test('clients keep read-only data without edit, settings or add-client actions', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const { view, snap, root, env, pollers } = await loadClients(copy, {}, undefined, {
      identify: true,
      clients: { satisfied: true, readonly: true },
      dhcp: { satisfied: true, readonly: true },
      networks: { satisfied: true, readonly: true },
      ports: { satisfied: true, readonly: true },
      wifi: { satisfied: true, readonly: true }
    });
    assert.equal(snap.identify, true);
    assert.deepEqual(snap.clients.map(c => c.mac), ['AA:00:00:00:00:01', 'AA:00:00:00:00:02']);
    assert.equal(root.isConnected, true);
    assert.ok(view.table.rows.some(c => c.display === 'Local'));
    assert.equal(root.textContent.includes('Add Client'), false);
    assert.equal(pollers.length, 2);
    view.open('AA:00:00:00:00:01');
    assert.deepEqual(view.panel.tabs.map(t => t.id), ['overview', 'insights']);
    const box = overviewBox(view, snap.clients[0], env);
    assert.equal(box.querySelector('.u-icon-edit'), null);
    assert.ok(box.querySelector('a[href="/admin/ports"]'));
  } finally { cleanup(); }
});

test('clients preserve data and polling when settings routes are missing or denied', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const { view, snap, root, env, pollers } = await loadClients(copy, {}, undefined, {
      identify: true,
      dhcp: { satisfied: false },
      ports: { satisfied: false },
      wifi: { satisfied: false }
    });
    assert.equal(snap.identify, true);
    assert.equal(snap.clients.length, 2);
    assert.equal(root.isConnected, true);
    assert.equal(root.textContent.includes('Add Client'), false);
    assert.equal(pollers.length, 2);
    view.open('AA:00:00:00:00:01');
    assert.deepEqual(view.panel.tabs.map(t => t.id), ['overview', 'insights']);
    const box = overviewBox(view, snap.clients[0], env);
    assert.equal(box.querySelector('a[href="/admin/ports"]'), null);
    const identity = env.document.createElement('div');
    identity.append(...view.identity(snap.clients[0]));
    assert.equal(identity.textContent.includes('unavailable'), false);
  } finally { cleanup(); }
});

test('clients keep settings actions when writable', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const { view, snap, root, env } = await loadClients(copy, {}, undefined, { identify: true });
    assert.equal(root.isConnected, true);
    assert.ok(root.textContent.includes('Add Client'));
    view.open('AA:00:00:00:00:01');
    assert.deepEqual(view.panel.tabs.map(t => t.id), ['overview', 'insights', 'settings']);
    const box = overviewBox(view, snap.clients[0], env);
    assert.ok(box.querySelector('.u-icon-edit'));
  } finally { cleanup(); }
});

function topologyEnv(copy, modules, permission, stored = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/topology');
  window.setTimeout = () => 0;
  const pollers = [];
  const clients = [
    { mac: 'AA:00:00:00:00:01', display: 'Laptop', port: 'lan1', online: true, ip: '192.168.1.2' },
    { mac: 'AA:00:00:00:00:02', display: 'Phone', wireless: { iface: { radio: { name: 'local' }, ssid: 'Home' } }, online: true, signal: -50 }
  ];
  const snap = {
    board: { hostname: 'Gateway', model: 'Test' },
    clients, ports: [{ device: 'lan1', label: 'LAN 1', up: true, speed: 1000, clients }],
    radios: [{ name: 'local', band: '2.4 GHz', channel: 6, disabled: false }],
    aps: [], managed: new Set(), local: new Map(), wifaces: [], devices: {}
  };
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    load: async () => snap, useStyles: async () => {}, isp: async () => null, poll: fn => pollers.push(fn),
    kindName: k => k, artName: () => null, devImage: () => null, ispLogo: () => null, fmtRate: String, fmtDuration: String,
    fmtBytes: String, linkSpeed: s => `${s} Mbps`, bridgeText: () => '', icon: () => E('span'), signalLevel: () => ({ tone: 'ok', word: 'Good' })
  };
  const svgEl = (tag, attrs) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
    return el;
  };
  const cui = {
    store: k => stored[k] ?? null,
    svgEl,
    icon: () => E('svg'),
    side: items => E('div', {}, items),
    cap: (items, active, click) => E('div', {}, items.map(i => E('button', {}, [i.label]))),
    links: items => E('div', {}, items.filter(Boolean).map(([label]) => E('button', {}, [label]))),
    toggle: (label) => E('label', {}, [label]),
    group: (id, title, children) => E('div', { 'data-group': id }, [title, ...children]),
    check: (label) => E('label', {}, [label]),
    Timeline: class { constructor() { this.node = E('div'); } load() {} }
  };
  const L = moduleLoader(copy, modules);
  L.env = { resource: '/luci-static/resources/', resource_version: 'test' };
  const env = {
    view: { extend: o => o }, rpc: { declare: () => async () => null },
    ui: { menu: { load: async () => routeTree(permission === undefined ? { satisfied: true } : permission) } },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    data, recognition: { glyph: c => c.kind || 'generic', device: () => null, mark: () => null },
    cui, vui: { fromSnap: () => ({ bridge: { ports: [] } }) },
    L, E, _: s => s, window, document, location: window.location,
    pollers
  };
  return { env, pollers, L, document };
}

async function loadTopology(copy, modules, permission, stored) {
  const { env, L } = topologyEnv(copy, modules, permission, stored);
  const source = fs.readFileSync(path.join(copy, 'view/cortex/topology.js'), 'utf8');
  const view = Function(...Object.keys(env), source)(...Object.values(env));
  const snap = await view.load();
  const root = view.render(snap);
  env.document.body.append(root);
  return { view, root, env, L };
}

test('topology works with accesspoints.js physically absent and hides AP controls', async () => {
  const { copy, cleanup } = copyResources(['accesspoints.js']);
  try {
    const apCalls = [];
    const { view, root, env, L } = await loadTopology(copy, {
      'cortex.accesspoints': { __calls: apCalls, value: { snapshot: async () => ({ aps: [{ id: 'ap1', name: 'Office', mac: 'AA:11:22:33:44:55', online: true, clients: [] }] }) } }
    });
    assert.equal(apCalls.length, 0);
    assert.equal(view.snap.aps.length, 0);
    assert.equal(root.querySelector('a[href="/admin/settings/accesspoints"]'), null);
    assert.equal(root.textContent.includes('Access Points'), false);
    assert.equal(root.textContent.includes('Adopt access point'), false);
    assert.equal(root.textContent.includes('Pending Adoption'), false);
    assert.equal(L.required.includes('cortex.accesspoints'), true);
    view.mode = 'infra';
    view.drawSide();
    assert.equal(env.document.body.textContent.includes('Adopt access point'), false);
  } finally { cleanup(); }
});

test('topology shows AP controls and data when accesspoints.js is present', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const apCalls = [];
    const { view, root, env } = await loadTopology(copy, {
      'cortex.accesspoints': { __calls: apCalls, value: { snapshot: async () => ({ aps: [{ id: 'ap1', name: 'Office', mac: 'AA:11:22:33:44:55', online: true, clients: [] }] }) } }
    });
    assert.ok(apCalls.length >= 1);
    assert.equal(view.snap.aps.length, 1);
    assert.ok(root.querySelector('a[href="/admin/settings/accesspoints"]'));
    assert.equal(root.textContent.includes('Access Points'), true);
    view.mode = 'infra';
    view.drawSide();
    assert.equal(env.document.body.textContent.includes('Adopt access point'), true);
  } finally { cleanup(); }
});

test('topology hides AP controls when the Access Points route is denied', async () => {
  const { copy, cleanup } = copyResources();
  try {
    let snapshots = 0;
    const { view, root, L } = await loadTopology(copy, {
      'cortex.accesspoints': { __calls: [], value: { snapshot: async () => { snapshots++; return { aps: [{ id: 'ap1', name: 'Office', mac: 'AA:11:22:33:44:55', online: true, clients: [] }] }; } } }
    }, { satisfied: false });
    assert.equal(snapshots, 0);
    assert.equal(view.snap.aps.length, 0);
    assert.equal(root.querySelector('a[href="/admin/settings/accesspoints"]'), null);
    assert.equal(root.textContent.includes('Pending Adoption'), false);
    assert.equal(L.required.includes('cortex.accesspoints'), true);
  } finally { cleanup(); }
});

test('topology ignores a persisted pending filter when accesspoints.js is absent', async () => {
  const { copy, cleanup } = copyResources(['accesspoints.js']);
  try {
    const { view } = await loadTopology(copy, {}, { satisfied: false }, { 'cortex.topo.opts': { pending: true, clients: true } });
    assert.equal(view.opts.pending, false);
    const tree = view.tree();
    const port = tree.children[0].children.find(n => n.id === 'port:lan1');
    assert.ok(port && port.children.some(c => c.id === 'AA:00:00:00:00:01'));
  } finally { cleanup(); }
});

function portsEnv(copy, modules, permission) {
  const { window, document, E } = makeDom('https://router.test/admin/ports');
  const pollers = [];
  const snap = {
    board: { hostname: 'Gateway' },
    info: { uptime: 100 },
    ports: [{ device: 'lan1', label: 'LAN 1', up: true, speed: 1000, stats: {}, clients: [] }],
    radios: [], clients: [], devices: {}
  };
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    load: async () => snap, useStyles: async () => {}, poll: fn => pollers.push(fn),
    icon: () => E('span'), linkSpeed: s => `${s} Mbps`, fmtBytes: String, fmtRate: String,
    rrdPath: (h, d) => `/rrd/${h}/${d}`
  };
  const svgEl = (tag, attrs) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
    return el;
  };
  const cui = {
    store: () => null,
    svgEl,
    icon: () => E('svg'),
    client: c => E('span', {}, [c.display || c.mac]),
    Table: class {
      constructor(cols, opts) { this.cols = cols; this.opts = opts; this.node = E('div'); this.foot = E('div'); this.rows = []; }
      update(rows) { this.rows = rows; }
      customize() {} select() {}
    },
    Panel: class { constructor() { this.node = E('div'); this.isOpen = false; } open() {} close() {} },
    Timeline: class { constructor() { this.node = E('div'); } load() {} },
    side: items => E('div', {}, items),
    links: items => E('div', {}, items.filter(Boolean).map(([label]) => E('button', {}, [label]))),
    toggle: label => E('label', {}, [label]),
    search: () => E('div', {}, [E('input')]),
    group: (id, title, children) => E('div', { 'data-group': id }, [title, ...children]),
    check: (label, count) => E('label', {}, [E('input'), label, String(count)]),
    section: (title, body) => E('section', {}, [title, body]),
    note: text => E('p', {}, [text]),
    kv: rows => rows.map(([k, v]) => E('div', {}, [k, v])),
    card: (children) => E('div', {}, children),
    ident: () => E('div')
  };
  const chart = { card: () => E('div'), rrd: async () => null };
  const L = moduleLoader(copy, modules);
  const env = {
    view: { extend: o => o }, dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    ui: { menu: { load: async () => routeTree(permission === undefined ? { satisfied: true } : permission) } },
    data, cui, chart, vui: { fromSnap: () => ({ bridge: { ports: [] } }), summary: () => null, portForm: () => E('div') },
    L, E, _: s => s, window, document, location: window.location, history: window.history, pollers
  };
  return { env, pollers, L, document };
}

async function loadPorts(copy, modules, permission) {
  const { env, L } = portsEnv(copy, modules, permission);
  const source = fs.readFileSync(path.join(copy, 'view/cortex/ports.js'), 'utf8');
  const view = Function(...Object.keys(env), source)(...Object.values(env));
  const snap = await view.load();
  const root = view.render(snap);
  return { view, root, env, L };
}

test('ports works with accesspoints.js physically absent and hides AP choices and links', async () => {
  const { copy, cleanup } = copyResources(['accesspoints.js']);
  try {
    const apCalls = [];
    const { view, root, L } = await loadPorts(copy, {
      'cortex.accesspoints': { __calls: apCalls, value: { snapshot: async () => ({ aps: [{ id: 'ap1', name: 'Office', online: true, ports: [] }] }) } }
    });
    assert.equal(apCalls.length, 0);
    assert.equal(view.snap.aps.length, 0);
    assert.equal(view.selector.querySelectorAll('option').length, 1);
    assert.equal(root.querySelector('a[href^="/admin/settings/accesspoints"]'), null);
    assert.equal(root.textContent.includes('Manage access points'), false);
    assert.equal(L.required.includes('cortex.accesspoints'), true);
  } finally { cleanup(); }
});

test('ports shows AP choices when accesspoints.js is present', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const apCalls = [];
    const { view, root } = await loadPorts(copy, {
      'cortex.accesspoints': { __calls: apCalls, value: { snapshot: async () => ({ aps: [{ id: 'ap1', name: 'Office', online: true, ports: [] }] }) } }
    });
    assert.ok(apCalls.length >= 1);
    assert.equal(view.snap.aps.length, 1);
    assert.equal(view.selector.querySelectorAll('option').length, 2);
    assert.ok(root.textContent.includes('Office'));
  } finally { cleanup(); }
});

test('ports hides AP choices and links when the Access Points route is denied', async () => {
  const { copy, cleanup } = copyResources();
  try {
    let snapshots = 0;
    const { view, root, L } = await loadPorts(copy, {
      'cortex.accesspoints': { __calls: [], value: { snapshot: async () => { snapshots++; return { aps: [{ id: 'ap1', name: 'Office', online: true, ports: [] }] }; } } }
    }, { satisfied: false });
    assert.equal(snapshots, 0);
    assert.equal(view.snap.aps.length, 0);
    assert.equal(view.selector.querySelectorAll('option').length, 1);
    assert.equal(root.querySelector('a[href^="/admin/settings/accesspoints"]'), null);
    assert.equal(L.required.includes('cortex.accesspoints'), true);
  } finally { cleanup(); }
});

function profilesEnv(copy, modules, permission, overrides = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/settings/profiles');
  const pollers = [];
  const L = moduleLoader(copy, modules);
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    BAND: {}, loadCss: async () => {}, load: async () => ({ clients: [] }), poll: fn => pollers.push(fn),
    bandLabel: b => b || '', icon: () => E('span'), signalLevel: () => ({ tone: 'ok', word: 'Good' })
  };
  const set = {
    useStyles: async () => {}, canWrite: async () => true, loadOpt: async () => [],
    status: (live, text) => E('span', {}, [text]),
    box: (title, icon, body) => {
      const el = E('section', { 'class': 'u-sbox' }, [E('div', { 'class': 'u-sbox-h' }, [E('span', {}, [title])]), ...body]);
      return el;
    },
    table: (cols, rows, foot, empty) => E('div', { 'class': 'u-table' }, rows.length ? rows.map(r => E('div', {}, cols.map(([, fn]) => fn(r)))) : [E('div', {}, [empty || ''])]),
    editor: () => E('div')
  };
  const groups = [[{ ap: { ssid: 'home', ieee80211k: '1', bss_transition: '1' }, band: '2.4 GHz', off: false }]];
  const profiles = Object.assign({
    networks: () => groups,
    steeringState: () => ({ preset: 'normal', values: { band_steering_interval: '120000' }, peers: false, scope: [] }),
    issues: () => [], hasPeer: () => false, preset: () => ({}), tuning: [],
    review: () => {}, roams: async () => ({}), steering: async () => ({ here: {}, peers: {}, clients: {}, hosts: {}, saved: {}, live: null })
  }, overrides);
  const uci = { sections: (c, t) => c === 'usteer' && t === 'usteer' ? [{ '.name': 'main', network: 'lan', enabled: '1', band_steering_interval: '120000' }] : [] };
  const env = {
    view: { extend: o => o },
    ui: { menu: { load: async () => routeTree(permission === undefined ? { satisfied: true } : permission) } },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    uci, set, profiles, data,
    cui: { client: c => E('span', {}, [c.display || c.mac]) },
    L, E, _: s => s, window, document, location: window.location, history: window.history, pollers
  };
  return { env, pollers, L, document, E };
}

async function loadProfiles(copy, modules, permission, overrides) {
  const { env, L, document } = profilesEnv(copy, modules, permission, overrides);
  const source = fs.readFileSync(path.join(copy, 'view/cortex/set/profiles.js'), 'utf8');
  const view = Function(...Object.keys(env), source)(...Object.values(env));
  const loaded = await view.load();
  const root = view.render(loaded);
  return { view, root, env, L, document };
}

test('profiles works without accesspoints.js and chanai.js, hides Manage link and Channel AI tab, keeps steering', async () => {
  const { copy, cleanup } = copyResources(['accesspoints.js', 'chanai.js']);
  try {
    const chanaiCalls = [];
    const { root, L, document } = await loadProfiles(copy, {
      'cortex.chanai': { __calls: chanaiCalls, value: { available: async () => { chanaiCalls.push('available'); return true; }, tabs: () => { chanaiCalls.push('tabs'); return document.createElement('div'); } } },
      'cortex.accesspoints': { __calls: [], value: { snapshot: async () => ({ aps: [] }) } }
    });
    assert.equal(chanaiCalls.length, 0);
    assert.equal(root.querySelector('a[href="/admin/settings/accesspoints"]'), null);
    assert.equal(root.textContent.includes('Channel AI'), false);
    assert.equal(root.textContent.includes('WiFi Optimization'), true);
    assert.equal(root.textContent.includes('Steering'), true);
    assert.equal(root.textContent.includes('Devices'), true);
    assert.equal(L.required.includes('cortex.accesspoints'), true);
    assert.equal(L.required.includes('cortex.chanai'), true);
  } finally { cleanup(); }
});

test('profiles shows Manage link and Channel AI tab when files are present', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const chanaiCalls = [];
    const doc = new JSDOM().window.document;
    const { root } = await loadProfiles(copy, {
      'cortex.chanai': { __calls: chanaiCalls, value: {
        available: async () => { chanaiCalls.push('available'); return true; },
        tabs: (active, available) => { chanaiCalls.push('tabs'); return doc.createElement('div'); }
      } },
      'cortex.accesspoints': { __calls: [], value: { snapshot: async () => ({ aps: [] }) } }
    });
    assert.ok(chanaiCalls.includes('available'));
    assert.ok(chanaiCalls.includes('tabs'));
    assert.ok(root.querySelector('a[href="/admin/settings/accesspoints"]'));
  } finally { cleanup(); }
});

test('profiles hides the Access Points link when its route is denied', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const { root } = await loadProfiles(copy, {
      'cortex.accesspoints': { __calls: [], value: { snapshot: async () => ({ aps: [] }) } },
      'cortex.chanai': { __calls: [], value: { available: async () => false, tabs: () => new JSDOM().window.document.createElement('div') } }
    }, { satisfied: false });
    assert.equal(root.querySelector('a[href="/admin/settings/accesspoints"]'), null);
  } finally { cleanup(); }
});

test('profiles renders when roams returns null or malformed data', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const { root } = await loadProfiles(copy, {
      'cortex.accesspoints': { __calls: [], value: { snapshot: async () => ({ aps: [] }) } }
    }, undefined, { roams: async () => null });
    assert.equal(root.textContent.includes('Only switches observed while this page is open.'), true);
  } finally { cleanup(); }
});

function devicesEnv(copy, modules, permission) {
  const { window, document, E } = makeDom('https://router.test/admin/devices');
  const pollers = [];
  const tree = routeTree(permission === undefined ? { satisfied: true } : permission);
  tree.children.admin.children.system = { children: { flash: { satisfied: true } } };
  const snap = {
    board: { hostname: 'Gateway', model: 'Test', board_name: 'test,board', release: { distribution: 'OpenWrt', version: '25.12.6', description: 'OpenWrt 25.12.6', target: 'test/target' } },
    clients: [], radios: [], ports: [], devices: {}, lan: { 'ipv4-address': [{ address: '192.168.1.1' }] }, info: { uptime: 100 }
  };
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    BAND: { '2g': '2.4 GHz', '5g': '5 GHz' }, HOSTNAME: /^[a-z0-9-]+$/i,
    icon: () => E('span'), store: () => null, useStyles: async () => {}, poll: fn => pollers.push(fn),
    load: async () => snap, loadOpt: async () => [], fmtDuration: String, fmtBytes: String, fmtRate: String,
    linkSpeed: s => `${s} Mbps`, signalLevel: () => ({ tone: 'ok', word: 'Good' }),
    trafficDevice: () => null, rrdPath: (h, d) => `/rrd/${h}/${d}`, ago: () => null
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
    kv: rows => rows.map(([k, v]) => E('div', {}, [k, v])),
    cap: (items) => E('div', {}, items.map(i => E('span', {}, [i.label]))),
    card: children => E('div', {}, children), cardAction: () => E('div'),
    dot: () => E('span'), glyph: () => E('span'), ident: () => E('div')
  };
  const chart = { card: () => E('div'), rrd: async () => null };
  const uci = { load: async () => {}, sections: () => [], get: () => ({}) };
  const set = {
    useStyles: async () => {}, canWrite: async () => true, radios: async () => [], MTU_MIN: 576, MTU_MAX: 9000,
    Form: function () { this.node = E('div'); }, editor: () => E('div'), put() {}, delete() {}, has() {}, add() {}, cidr: () => ''
  };
  const radio = { devices: () => [], load: async () => ({}), rows: () => {} };
  const releases = { openwrt: async () => ({ updates: new Map() }) };
  const ui = { menu: { load: async () => tree }, showModal() {}, hideModal() {} };
  const L = moduleLoader(copy, modules);
  const env = {
    view: { extend: o => o }, ui, L,
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    data, cui, chart, uci, set, radio, releases, vui: { lanBridge: () => null },
    E, _: s => s, window, document, location: window.location, history: window.history, pollers
  };
  return { env, pollers, L, document };
}

async function loadDevices(copy, modules, permission) {
  const { env, L } = devicesEnv(copy, modules, permission);
  const source = fs.readFileSync(path.join(copy, 'view/cortex/devices.js'), 'utf8');
  const view = Function(...Object.keys(env), source)(...Object.values(env));
  const snap = await view.load();
  const root = view.render(snap);
  env.document.body.append(root);
  await tick(); await tick();
  return { view, root, env, L };
}

test('devices works without accesspoints.js and chanai.js and hides AP links', async () => {
  const { copy, cleanup } = copyResources(['accesspoints.js', 'chanai.js']);
  try {
    const apCalls = [], chanaiCalls = [];
    const { view, root, L } = await loadDevices(copy, {
      'cortex.accesspoints': { __calls: apCalls, value: { snapshot: async () => ({ ready: true, aps: [{ id: 'ap1', name: 'Office', mac: 'AA:11:22:33:44:55', source: 'native', online: true, clients: [] }] }) } },
      'cortex.chanai': { __calls: chanaiCalls, value: { status: async () => null } }
    });
    assert.equal(apCalls.length, 0);
    assert.equal(chanaiCalls.length, 0);
    assert.equal(view.snap.aps.length, 0);
    assert.equal(view.table.rows.length, 1);
    assert.equal(view.table.rows[0].type, 'Gateway');
    assert.equal(root.textContent.includes('Manage access points'), false);
    assert.equal(root.querySelector('a[href="/admin/settings/accesspoints"]'), null);
    assert.equal(root.textContent.includes('Access Point'), false);
    assert.equal(L.required.includes('cortex.accesspoints'), true);
    assert.equal(L.required.includes('cortex.chanai'), true);
  } finally { cleanup(); }
});

test('devices shows AP inventory and links when files are present', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const apCalls = [];
    const { view, root } = await loadDevices(copy, {
      'cortex.accesspoints': { __calls: apCalls, value: { snapshot: async () => ({ ready: true, aps: [{ id: 'ap1', name: 'Office', mac: 'AA:11:22:33:44:55', source: 'native', online: true, clients: [] }] }) } },
      'cortex.chanai': { __calls: [], value: { status: async () => null } }
    });
    assert.ok(apCalls.length >= 1);
    assert.equal(view.snap.aps.length, 1);
    assert.equal(view.table.rows.length, 2);
    assert.equal(root.textContent.includes('Manage access points'), true);
    assert.ok(root.querySelector('a[href="/admin/settings/accesspoints"]'));
  } finally { cleanup(); }
});


test('devices hides AP data and Manage link when the Access Points route is denied', async () => {
  const { copy, cleanup } = copyResources();
  try {
    let snapshots = 0;
    const { view, root, L } = await loadDevices(copy, {
      'cortex.accesspoints': { __calls: [], value: { snapshot: async () => { snapshots++; return { ready: true, inventory: true, aps: [{ id: 'ap1', name: 'Office', mac: 'AA:11:22:33:44:55', source: 'native', online: true, clients: [] }] }; } } },
      'cortex.chanai': { __calls: [], value: { status: async () => null } }
    }, { satisfied: false });
    assert.equal(snapshots, 0);
    assert.equal(view.snap.aps.length, 0);
    assert.equal(view.apRoute, false);
    assert.equal(view.manageAPs, false);
    assert.equal(view.table.rows.length, 1);
    assert.equal(root.textContent.includes('Manage access points'), false);
    assert.equal(L.required.includes('cortex.accesspoints'), true);
  } finally { cleanup(); }
});

async function openGroupDialog(module, permission, group) {
  const { copy, cleanup } = copyResources();
  try {
    const { view, env } = await loadDevices(copy, {
      'cortex.accesspoints': { __calls: [], value: module },
      'cortex.chanai': { __calls: [], value: { status: async () => null } }
    }, permission);
    const modal = env.document.createElement('div');
    env.ui.showModal = (title, body) => modal.replaceChildren(...body);
    env.ui.hideModal = () => {};
    view.groupDialog(group, () => {});
    const save = [...modal.querySelectorAll('button')].find(b => b.textContent === 'Save group');
    return { modal, save, view, env };
  } finally { cleanup(); }
}

test('group editor refuses to save when AP inventory is unavailable', async () => {
  const calls = [];
  const module = { snapshot: async () => { throw new Error('offline'); }, groupSave: async (...args) => { calls.push(args); return { ok: true }; } };
  const { modal, save } = await openGroupDialog(module, { satisfied: true }, { id: 'group1', name: 'Upstairs', members: ['a'] });
  save.click();
  await tick();
  assert.deepEqual(calls, []);
  assert.match(modal.textContent, /inventory is unavailable/);
});

test('group editor refuses to drop members missing from partial inventory', async () => {
  const calls = [];
  const module = {
    snapshot: async () => ({ inventory: true, ready: true, aps: [{ id: 'a', mac: '02:00:00:00:00:0a', name: 'A', source: 'native', online: true, clients: [] }] }),
    groupSave: async (...args) => { calls.push(args); return { ok: true }; }
  };
  const { modal, save } = await openGroupDialog(module, { satisfied: true }, { id: 'group1', name: 'Upstairs', members: ['a', 'b'] });
  save.click();
  await tick();
  assert.deepEqual(calls, []);
  assert.match(modal.textContent, /missing from the current inventory/);
});

test('group editor still allows an intentional empty selection with complete inventory', async () => {
  const calls = [];
  const module = {
    snapshot: async () => ({ inventory: true, ready: true, aps: [{ id: 'a', mac: '02:00:00:00:00:0a', name: 'A', source: 'native', online: true, clients: [] }] }),
    groupSave: async (...args) => { calls.push(args); return { ok: true }; }
  };
  const { modal, save } = await openGroupDialog(module, { satisfied: true }, { id: 'group1', name: 'Upstairs', members: ['a'] });
  const box = modal.querySelector('input[type=checkbox]');
  box.checked = false;
  save.click();
  await tick();
  assert.deepEqual(calls, [['group1', 'Upstairs', []]]);
});
