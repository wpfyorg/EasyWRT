// NODE_PATH=.work/tests/node_modules node --test tests/core-optional.test.cjs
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
  'cortex/dashw.js',
  'cortex/data.js',
  'cortex/recognition.js'
];
const OPTIONAL = [ 'nlbw.js', 'latency.js', 'activity.js', 'storage.js', 'history.js', 'sqm.js', 'chanai.js' ];
const tick = () => new Promise(resolve => setImmediate(resolve));
const format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
String.prototype.format ||= format;

function copyResources(remove = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-core-'));
  const copy = path.join(dir, 'resources');
  fs.cpSync(resources, copy, { recursive: true });
  for (const file of remove) fs.rmSync(path.join(copy, 'cortex', file), { force: true });
  return { dir, copy, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function makeDom(url = 'https://router.test/admin/dashboard') {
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
      else if (val != null && val !== false) el.setAttribute(key, val);
    }
    el.append(...[children].flat(Infinity).filter(x => x != null && x !== false));
    return el;
  }
  return { window, document, E };
}

function makeLoader(copy, modules = {}) {
  const required = [];
  return {
    required, env: {}, url: s => '/' + s,
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    toArray: v => v ?? [],
    require(name) {
      required.push(name);
      const file = path.join(copy, name.replace(/\./g, '/') + '.js');
      if (!fs.existsSync(file) || !Object.prototype.hasOwnProperty.call(modules, name))
        return Promise.reject(new Error(`HTTP error 404 while loading class file "${name}"`));
      return Promise.resolve(modules[name]);
    }
  };
}

test('core files compile with optional helpers physically absent and keep no top-level optional imports', () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    for (const file of owned) {
      const source = fs.readFileSync(path.join(copy, file), 'utf8');
      assert.doesNotMatch(source, /^'require cortex\.(?:nlbw|latency|activity|storage|history|sqm|chanai|clientid)\b/m, file);
      assert.doesNotThrow(() => Function(source), file);
      for (const match of source.matchAll(/'require (cortex\.[^']+?)(?: as [^']+)?'/g))
        assert.ok(fs.existsSync(path.join(copy, match[1].replaceAll('.', '/') + '.js')), `${file} imports ${match[1]}`);
    }
  } finally { cleanup(); }
});

function dashboardEnv(copy, modules, routes = {}) {
  const { window, document, E } = makeDom();
  const element = () => E('div');
  const calls = [];
  const timers = [];
  const pollers = [];
  const settings = {};
  for (const [ name, allowed ] of Object.entries(routes)) settings[name] = { satisfied: allowed !== false, readonly: allowed === 'readonly' };
  const tree = { children: { admin: { children: { settings: { children: settings } } } } };
  const snap = {
    board: { hostname: 'Gateway', model: 'Test', release: { distribution: 'OpenWrt', version: '25.12.6', revision: 'r1' } },
    info: { uptime: 100 },
    clients: [{ mac: 'AA:BB:CC:DD:EE:FF', display: 'Laptop', online: true, rx_bytes: 100, tx_bytes: 50 }],
    radios: [], ports: [], wans: [], ifaces: [], wifaces: [], uplink: null, lan: { device: 'br-lan' }, netcfg: {}
  };
  const chart = {
    RANGES: { '1h': { label: '1H' } },
    create: () => ({ tip: element(), legend: element(), node: element(), update() {}, hide() {} }),
    spark() {}, sparkScroll() {}, labels: () => [],
    rrd: async () => { calls.push(['chart.rrd']); return null; }
  };
  const L = makeLoader(copy, modules);
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    loadOpt: async (names) => { calls.push(['loadOpt', ...names]); return names; },
    useStyles: async () => {}, load: async () => snap, loadCss: async () => {},
    isp: async () => null, poll: (fn, interval) => pollers.push([fn, interval]), info: async () => snap.info,
    netLabel: s => s, fmtDuration: String, fmtRate: String, fmtMs: String, fmtBytes: String,
    fmtMbit: String, DATETIME: {}, BAND: {}, svgEl: () => element(), icon: () => element(),
    isLinkLocal: () => false, isULA: () => false
  };
  const env = {
    view: { extend: obj => obj },
    rpc: { declare: ({ object, method }) => async (...args) => {
      calls.push(['rpc', object, method, ...args]);
      if (object === 'easywrt' && method === 'health') return {};
      return method === 'history' ? [] : {};
    } },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    _: s => s, E, window, document, L,
    ui: { menu: { load: async () => tree }, showModal() {}, hideModal() {} },
    uci: { get_first: () => null, sections: (...a) => { calls.push(['uci.sections', ...a]); return []; } },
    data,
    cui: {
      store: () => null, icon: () => element(), glyph: () => element(),
      kv: rows => E('div', {}, rows.map(([k, v]) => E('div', {}, [k, v]))),
      cap: () => element(), Panel: function () { this.open = () => {}; this.close = () => {}; }
    },
    chart,
    dashw: { period: () => null, tooltip: () => '', box: (t, body) => E('section', {}, body), draw() {}, customize() {} }
  };
  window.setTimeout = (fn) => { timers.push(fn); return timers.length; };
  window.clearTimeout = () => {};
  return { env, calls, timers, pollers, E, document, window };
}

async function loadDashboard(copy, modules, routes) {
  const ctx = dashboardEnv(copy, modules, routes);
  const source = fs.readFileSync(path.join(copy, 'view/cortex/dashboard.js'), 'utf8');
  const view = Function(...Object.keys(ctx.env), source)(...Object.values(ctx.env));
  const loaded = await view.load();
  const root = view.render(loaded);
  ctx.document.body.append(root);
  await tick(); await tick();
  return { view, root, ...ctx };
}

test('dashboard works with all optional modules absent, hides their UI and makes no optional calls', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const { view, root, calls, timers, pollers } = await loadDashboard(copy, {});
    assert.ok(root.classList.contains('u-dash'));
    assert.ok(root.textContent.includes('Gateway'));
    assert.ok(view.liveEl);
    assert.equal(root.textContent.includes('Data Usage'), false);
    assert.equal(root.textContent.includes('Not installed'), false);
    assert.equal(root.textContent.includes('Traffic Prioritization'), false);
    assert.equal(root.textContent.includes('Internet Latency'), false);
    assert.equal(root.textContent.includes('WAN Failover'), false);
    assert.equal(calls.some(c => c[0] === 'loadOpt' && c.includes('sqm')), false);
    assert.equal(calls.some(c => c[0] === 'loadOpt' && c.includes('nlbwmon')), false);
    assert.equal(calls.some(c => c[0] === 'chart.rrd'), false);
    for (const fn of timers) fn();
    for (const [ fn ] of pollers) await fn();
    assert.equal(calls.some(c => c[0] === 'rpc' && ['cortex.latency', 'cortex.multiwan', 'cortex.nlbw', 'cortex.clientid', 'easywrt.activity', 'easywrt.storage', 'cortex.chanai', 'easywrt.aps'].includes(c[1])), false);
    assert.equal(calls.some(c => c[0] === 'uci.sections' && c[1] === 'sqm'), false);
  } finally { cleanup(); }
});

test('dashboard still loads and uses optional modules when present', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const { E } = makeDom();
    const calls = [];
    const nlbw = {
      periods: async () => { calls.push('nlbw.periods'); return { periods: [] }; },
      names: async () => { calls.push('nlbw.names'); return {}; },
      dependencies: async () => { calls.push('nlbw.deps'); return { ok: true, missing: {} }; },
      run: async () => { calls.push('nlbw.run'); return { columns: [], data: [] }; },
      runState: async () => { calls.push('nlbw.runState'); return { ok: true, data: { columns: [], data: [] } }; },
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
      key: (p, port) => `${p} ${port || 0}`
    };
    const latency = {
      GOOD: 50,
      status: async () => { calls.push('latency.status'); return { targets: [] }; },
      widget: () => ({ node: E('div'), bar: E('div'), load() { calls.push('latency.load'); return latency.status(); }, history: async () => null }),
      fmt: { level: () => 'good', label: () => 'Good' }
    };
    const activity = { snapshot: async () => { calls.push('activity.snapshot'); return null; }, guardTotals: () => E('div'), message: () => '' };
    const storage = { prompt() { calls.push('storage.prompt'); } };
    const history = { rrd: async () => { calls.push('history.rrd'); return null; } };
    const sqm = { have: true, load: async () => { calls.push('sqm.load'); return true; }, widget: (v) => E('section', { class: 'u-qos' }, ['Traffic Prioritization']) };
    const modules = { 'cortex.nlbw': nlbw, 'cortex.latency': latency, 'cortex.activity': activity, 'cortex.storage': storage, 'cortex.history': history, 'cortex.sqm': sqm };
    const { root, calls: envCalls, timers, pollers } = await loadDashboard(copy, modules, { activity: true, storage: true });
    for (const fn of timers) fn();
    for (const [ fn ] of pollers) await fn();
    assert.ok(calls.includes('nlbw.periods'));
    assert.ok(calls.includes('nlbw.names'));
    assert.ok(calls.includes('nlbw.deps'));
    assert.ok(calls.includes('latency.status'));
    assert.ok(calls.includes('activity.snapshot'));
    assert.ok(calls.includes('storage.prompt'));
    assert.ok(calls.includes('sqm.load'));
    assert.ok(root.textContent.includes('Traffic Prioritization'));
    assert.ok(envCalls.some(c => c[0] === 'loadOpt' && c.includes('nlbwmon')));
  } finally { cleanup(); }
});

function dataModule(copy, modules, access, hints, opts = {}) {
  const calls = [];
  const specs = [];
  const rpc = {
    declare: (spec) => { specs.push(spec); return async (...args) => {
      const { object, method } = spec;
      calls.push([object, method, ...args]);
      if (object === 'session' && method === 'access') return typeof access === 'function' ? access() : { access: access === true };
      if (object === 'cortex.clientid') {
        if (method === 'list') return opts.ident ?? { clients: { 'AA:BB:CC:DD:EE:FF': { name: 'Alias', alias: { name: 'Work' }, class: 'laptop' } } };
        if (method === 'get_settings') return { device_icons: false };
        return { ok: true };
      }
      if (object === 'file' && method === 'exec') return opts.exec ? opts.exec(...args) : { code: 0, stdout: '{"columns":["mac","rx_bytes","tx_bytes","conns"],"data":[]}' };
      if (object === 'file' && method === 'list') return [];
      if (object === 'file' && method === 'read') return '';
      if (object === 'system' && method === 'board') return { hostname: 'Gateway' };
      if (object === 'system' && method === 'info') return { uptime: 10 };
      if (object === 'luci-rpc' && method === 'getDHCPLeases') return opts.leases ?? { dhcp_leases: [{ macaddr: 'AA:BB:CC:DD:EE:FF', hostname: 'Laptop', ipaddr: '192.168.1.2' }] };
      if (object === 'luci-rpc' && method === 'getHostHints') return hints || { 'AA:BB:CC:DD:EE:FF': { name: 'Laptop' } };
      if (object === 'luci-rpc' && method === 'getNetworkDevices') return opts.devices ?? {};
      if (object === 'network.interface' && method === 'dump') return opts.ifaces ?? [];
      if (object === 'network.wireless' && method === 'status') return {};
      if (object === 'luci' && method === 'getBuiltinEthernetPorts') return [];
      if (object === 'uci' && method === 'get') return {};
      return {};
    }; }
  };
  const env = {
    baseclass: { extend: x => x }, rpc, poll: {}, uci: {},
    models: { lookup: () => null }, _: s => s, localStorage: opts.storage, sessionStorage: opts.session,
    L: makeLoader(copy, modules), window: new JSDOM('').window, document: new JSDOM('').window.document,
    E: (t, a, c) => ({ t, a, c })
  };
  const data = Function(...Object.keys(env), fs.readFileSync(path.join(copy, 'cortex/data.js'), 'utf8'))(...Object.values(env));
  return { data, calls, specs };
}

test('data loads basic clients without optional modules and makes no absent-module RPC/file calls', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const { data, calls } = dataModule(copy, {}, false);
    const snap = await data.load();
    assert.equal(snap.clients.length, 1);
    assert.equal(snap.clients[0].display, 'Laptop');
    assert.equal(snap.identify, false);
    assert.equal(snap.clientidAvailable, false);
    assert.equal(calls.some(c => c[0] === 'cortex.clientid'), false);
    assert.equal(calls.some(c => c[0] === 'file' && c[1] === 'exec'), false);
    await data.setAlias('AA:BB:CC:DD:EE:FF', 'Work');
    await data.deviceIcons();
    await data.searchDevices('', '', 10);
    assert.equal(calls.some(c => c[0] === 'cortex.clientid'), false);
  } finally { cleanup(); }
});

test('data keeps static host entries offline and hides nameless hosts no LAN bridge has seen', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const { data } = dataModule(copy, {}, false, {
      'AA:BB:CC:DD:EE:FF': { name: 'Laptop', ipaddrs: ['192.168.1.2'] },
      '11:22:33:44:55:66': { name: 'Old phone', ipaddrs: [], ip6addrs: [] },
      'A6:EE:F4:93:D4:BF': { ipaddrs: ['10.98.0.1'], ip6addrs: [] }
    });
    data.loadFdb = async () => ({ 'AA:BB:CC:DD:EE:FF': { port: 'lan1' } });
    const snap = await data.load();
    const byMac = Object.fromEntries(snap.clients.map((c) => [c.mac, c]));
    assert.equal(byMac['AA:BB:CC:DD:EE:FF'].online, true);
    assert.equal(byMac['11:22:33:44:55:66'].online, false);
    assert.equal(byMac['A6:EE:F4:93:D4:BF'], undefined);
  } finally { cleanup(); }
});

const ONLINE_MAC = 'AA:BB:CC:DD:EE:FF';
const LAN_IFACES = [ { interface: 'lan', 'ipv4-address': [ { address: '192.168.1.1', mask: 24 } ] } ];
const onlineOpts = (over = {}) => ({
  ifaces: LAN_IFACES,
  leases: { dhcp_leases: [ { macaddr: ONLINE_MAC, hostname: 'Laptop', ipaddr: '192.168.1.2', expires: 4102444800 } ] },
  hints: { [ONLINE_MAC]: { name: 'Laptop', ipaddrs: [ '192.168.1.2' ] } },
  ...over
});

test('data ignores valid lease and address hint alone for an unplugged wired client', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const opts = onlineOpts({ ident: { now: 2000, clients: { [ONLINE_MAC]: { name: 'Laptop', last_seen: 1000 } } } });
    const { data } = dataModule(copy, {}, true, opts.hints, opts);
    data.loadFdb = async () => ({});
    let snap = await data.load();
    assert.equal(snap.clients[0].online, false);
    data.loadFdb = async () => ({ [ONLINE_MAC]: { port: 'lan1', age: 301 } });
    snap = await data.load();
    assert.equal(snap.clients[0].online, false);
    data.loadFdb = async () => ({ [ONLINE_MAC]: { port: 'lan1', age: 10 } });
    snap = await data.load();
    assert.equal(snap.clients[0].online, true);
  } finally { cleanup(); }
});

test('data remembers only observed uplinks across disconnects and reloads', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const storage = new JSDOM('', { url: 'https://router.test' }).window.localStorage;
    const opts = onlineOpts({ storage });
    const loadData = () => dataModule(copy, {}, true, opts.hints, opts).data;
    const data = loadData();
    const client = async (source = data) => (await source.load()).clients[0];
    assert.equal((await client()).via, '—');
    data.wireless = async () => ({ radios: [], wifaces: [ {
      ssid: 'Home', radio: { band: '5 GHz' }, clients: [ { mac: ONLINE_MAC, signal: -55 } ]
    } ] });
    assert.equal((await client()).via, 'Home · 5 GHz');
    const offline = await client(loadData());
    assert.equal(offline.online, false);
    assert.equal(offline.via, 'Home · 5 GHz');
    assert.equal(offline.signal, undefined);
    data.wireless = async () => ({ radios: [], wifaces: [] });
    data.loadFdb = async () => ({ [ONLINE_MAC]: { port: 'lan1', age: 10 } });
    assert.equal((await client()).via, 'LAN 1');
    assert.equal((await client(loadData())).via, 'LAN 1');
  } finally { cleanup(); }
});

test('AP transit does not replace Wi-Fi history, but a new wired connection does', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const { localStorage: storage, sessionStorage: session } = new JSDOM('', { url: 'https://router.test' }).window;
    const load = (opts = onlineOpts()) => dataModule(copy, {}, true, opts.hints, { ...opts, storage, session }).data;
    const data = load();
    const port = { port: 'lan3', age: 10 };
    data.loadFdb = async () => ({ [ONLINE_MAC]: port });
    const client = async () => (await data.load()).clients[0];
    assert.equal((await client()).via, 'LAN 3');
    data.clientUplink(ONLINE_MAC, 'Home · 5 GHz', 'lan3');
    const retained = await client();
    assert.equal(retained.online, true);
    assert.equal(retained.stalePort, true);
    assert.equal(retained.via, 'Home · 5 GHz');
    port.age = 301;
    assert.equal((await client()).via, 'Home · 5 GHz');
    const sessionOnly = (await load({ hints: {} }).load()).clients[0];
    assert.equal(sessionOnly.online, false);
    assert.equal(sessionOnly.via, 'Home · 5 GHz');
    port.age = 1;
    assert.equal((await client()).via, 'LAN 3');
    data.clientUplink(ONLINE_MAC, 'Home · 5 GHz', 'lan3');
    port.port = 'lan4';
    assert.equal((await client()).via, 'LAN 4');
    assert.equal((await load({ hints: {} }).load()).clients[0].via, 'LAN 4');
  } finally { cleanup(); }
});

test('data switches a wired client online when it joins Wi-Fi', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const opts = onlineOpts({ ident: { now: 2000, clients: { [ONLINE_MAC]: { name: 'Laptop', last_seen: 1000 } } } });
    const { data } = dataModule(copy, {}, true, opts.hints, opts);
    data.loadFdb = async () => ({ [ONLINE_MAC]: { port: 'lan1', age: 301 } });
    data.wireless = async () => ({ radios: [], wifaces: [ {
      ifname: 'phy0-ap0', ssid: 'Home', radio: { band: '5 GHz', bandId: '5g' },
      clients: [ { mac: ONLINE_MAC, signal: -55, connected_time: 10 } ]
    } ] });
    const snap = await data.load();
    assert.equal(snap.clients[0].online, true);
    assert.equal(snap.clients[0].port, null);
  } finally { cleanup(); }
});

test('data keeps sleeping clients online for 300 s of last_seen activity then marks them offline', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const mac2 = '11:22:33:44:55:66';
    const opts = {
      ifaces: LAN_IFACES,
      hints: {
        [ONLINE_MAC]: { name: 'Recent', ipaddrs: [ '192.168.1.2' ] },
        [mac2]: { name: 'Sleeping', ipaddrs: [ '192.168.1.3' ] }
      },
      leases: { dhcp_leases: [
        { macaddr: ONLINE_MAC, hostname: 'Recent', ipaddr: '192.168.1.2', expires: 4102444800 },
        { macaddr: mac2, hostname: 'Sleeping', ipaddr: '192.168.1.3', expires: 4102444800 }
      ] },
      // Router clock deliberately unlike the browser's Date.now().
      ident: { now: 2000, clients: {
        [ONLINE_MAC]: { name: 'Recent', last_seen: 1800 },
        [mac2]: { name: 'Sleeping', last_seen: 1699 }
      } }
    };
    const { data } = dataModule(copy, {}, true, opts.hints, opts);
    data.loadFdb = async () => ({});
    const snap = await data.load();
    const byMac = Object.fromEntries(snap.clients.map((c) => [ c.mac, c ]));
    assert.equal(byMac[ONLINE_MAC].online, true);
    assert.equal(byMac[mac2].online, false);
  } finally { cleanup(); }
});

test('data keeps static-IP clients online only with live evidence', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const mac2 = '11:22:33:44:55:66';
    const opts = {
      ifaces: LAN_IFACES,
      hints: {
        [ONLINE_MAC]: { name: 'Static', ipaddrs: [ '192.168.1.50' ] },
        [mac2]: { name: 'Static old', ipaddrs: [ '192.168.1.51' ] }
      },
      leases: { dhcp_leases: [] },
      ident: { now: 2000, clients: {} }
    };
    const { data } = dataModule(copy, {}, true, opts.hints, opts);
    data.loadFdb = async () => ({ [ONLINE_MAC]: { port: 'lan2', age: 30 } });
    const snap = await data.load();
    const byMac = Object.fromEntries(snap.clients.map((c) => [ c.mac, c ]));
    assert.equal(byMac[ONLINE_MAC].online, true);
    assert.equal(byMac[mac2].online, false);
  } finally { cleanup(); }
});

test('data keeps routed clients conservatively online without L2 evidence', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const opts = {
      ifaces: LAN_IFACES,
      hints: { [ONLINE_MAC]: { name: 'Downstream', ipaddrs: [ '10.10.0.5' ] } },
      leases: { dhcp_leases: [ { macaddr: ONLINE_MAC, hostname: 'Downstream', ipaddr: '10.10.0.5', expires: 4102444800 } ] },
      ident: { now: 2000, clients: {} }
    };
    const { data } = dataModule(copy, {}, true, opts.hints, opts);
    data.loadFdb = async () => ({});
    const snap = await data.load();
    assert.equal(snap.clients[0].online, true);
  } finally { cleanup(); }
});

test('data preserves clients on a directly connected non-bridge interface', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const opts = onlineOpts({ ifaces: [{ ...LAN_IFACES[0], device: 'eth1' }], devices: { eth1: { devtype: 'ethernet' } } });
    const { data } = dataModule(copy, {}, false, opts.hints, opts);
    assert.equal((await data.load()).clients[0].online, true);
  } finally { cleanup(); }
});

for (const ipv6 of [false, true]) {
  test(`data uses the most specific IPv${ipv6 ? 6 : 4} subnet for non-bridge presence`, async () => {
    const { copy, cleanup } = copyResources(OPTIONAL);
    try {
      const other = '02:00:00:00:00:22';
      const field = ipv6 ? 'ip6addrs' : 'ipaddrs';
      const opts = {
        devices: { 'br-lan': { bridge: true }, eth1: { devtype: 'ethernet' } },
        ifaces: [
          { interface: 'lan', device: 'br-lan', [ipv6 ? 'ipv6-prefix-assignment' : 'ipv4-address']:
            [{ address: ipv6 ? 'fd00::' : '192.168.0.1', mask: ipv6 ? 48 : 16 }] },
          { interface: 'guest', l3_device: 'eth1', [ipv6 ? 'ipv6-address' : 'ipv4-address']:
            [{ address: ipv6 ? 'fd00:0:0:1::1' : '192.168.1.1', mask: ipv6 ? 64 : 24 }] }
        ],
        leases: {}
      };
      const hints = {
        [ONLINE_MAC]: { name: 'Routed', [field]: [ipv6 ? 'fd00:0:0:1::2' : '192.168.1.2'] },
        [other]: { name: 'Bridged', [field]: [ipv6 ? 'fd00::2' : '192.168.2.2'] }
      };
      const { data } = dataModule(copy, {}, false, hints, opts);
      const { clients } = await data.load();
      assert.equal(clients.find(c => c.mac === ONLINE_MAC).online, true);
      assert.equal(clients.find(c => c.mac === other).online, false);
    } finally { cleanup(); }
  });
}

test('data reconnects a client when live evidence returns', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const opts = onlineOpts({ ident: { now: 2000, clients: { [ONLINE_MAC]: { name: 'Laptop', last_seen: 1000 } } } });
    const { data } = dataModule(copy, {}, true, opts.hints, opts);
    data.loadFdb = async () => ({ [ONLINE_MAC]: { port: 'lan1', age: 301 } });
    let snap = await data.load();
    assert.equal(snap.clients[0].online, false);
    data.loadFdb = async () => ({ [ONLINE_MAC]: { port: 'lan1', age: 5 } });
    snap = await data.load();
    assert.equal(snap.clients[0].online, true);
    data.loadFdb = async () => ({});
    opts.ident.clients[ONLINE_MAC].last_seen = 1900;
    snap = await data.load();
    assert.equal(snap.clients[0].online, true);
  } finally { cleanup(); }
});

test('data keeps clientid enrichment and traffic counters when those modules are present', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const opts = { ident: { running: true, clients: { 'AA:BB:CC:DD:EE:FF': { name: 'Alias', alias: { name: 'Work' }, class: 'laptop' } } } };
    const { data, calls } = dataModule(copy, { 'cortex.nlbw': { periods() {} } }, true, undefined, opts);
    const snap = await data.load();
    assert.equal(snap.clients.length, 1);
    assert.equal(snap.clients[0].ident.name, 'Alias');
    assert.equal(snap.identify, true);
    assert.equal(snap.clientidAvailable, true);
    assert.ok(calls.some(c => c[0] === 'cortex.clientid' && c[1] === 'list'));
    assert.equal(calls.some(c => c[0] === 'file' && c[1] === 'exec' && c[2] === '/usr/sbin/nlbw'), false);
    assert.equal(snap.nlbwState.map, null);
    assert.equal(snap.nlbwState.state, 'unavailable');
  } finally { cleanup(); }
});

test('data paints without waiting for a stalled nlbw fallback and does not pile it up', async () => {
  const { copy, cleanup } = copyResources();
  try {
    let release, execs = 0;
    const storage = { data: {}, getItem(k) { return this.data[k] ?? null; }, setItem(k, v) { this.data[k] = String(v); }, removeItem(k) { delete this.data[k]; } };
    const opts = { storage, exec: () => { execs++; return new Promise(r => { release = r; }); } };
    const { data, calls } = dataModule(copy, { 'cortex.nlbw': { periods() {} } }, true, undefined, opts);
    const started = Date.now();
    const snap = await data.load();
    assert.ok(Date.now() - started < 1000, 'page load is not blocked by nlbw');
    assert.equal(snap.nlbwState.state, 'unavailable');
    assert.equal(snap.nlbwState.map, null);
    assert.equal(execs, 0, 'fallback does not start before the first render');
    await new Promise(r => setTimeout(r, 10));
    assert.equal(execs, 1);
    await data.load();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(execs, 1, 'only one nlbw process at a time');
    const reloaded = dataModule(copy, { 'cortex.nlbw': { periods() {} } }, true, undefined, opts);
    await reloaded.data.load();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(execs, 1, 'a reload does not start a second nlbw while one is running');
    release({ code: 0, stdout: JSON.stringify({ columns: [ 'mac', 'rx_bytes', 'tx_bytes', 'conns' ], data: [ [ 'AA:BB:CC:DD:EE:FF', 1000, 500, 1 ] ] }) });
    await new Promise(r => setTimeout(r, 20));
    const snap2 = await data.load();
    assert.equal(snap2.nlbwState.state, 'ok');
    assert.equal(snap2.nlbwState.map['AA:BB:CC:DD:EE:FF'].rx, 1000);
    assert.ok(calls.some(c => c[0] === 'file' && c[1] === 'exec' && c[2] === '/bin/sh' && String(c[3][1]).includes('/usr/sbin/nlbw')));
  } finally { cleanup(); }
});

test('data reports traffic rates once the collector has them without running nlbw', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const opts = { ident: { now: 2000, clients: { 'AA:BB:CC:DD:EE:FF': { name: 'Alias' } }, rates: { 'aa:bb:cc:dd:ee:ff': { rx: 120, tx: 30, conns: 2 } } } };
    const { data, calls } = dataModule(copy, { 'cortex.nlbw': { periods() {} } }, true, undefined, opts);
    const snap = await data.load();
    assert.equal(snap.nlbwState.state, 'ok');
    assert.deepEqual(snap.nlbwState.map['AA:BB:CC:DD:EE:FF'], { rx: 120, tx: 30, conns: 2 });
    assert.equal(calls.some(c => c[0] === 'file' && c[1] === 'exec'), false);
  } finally { cleanup(); }
});

test('data.loadOpt loads only configs that exist and may be read', async () => {
  const source = fs.readFileSync(path.join(resources, 'cortex/data.js'), 'utf8');
  const calls = [];
  let flakyCalls = 0;
  const rpc = { declare: ({ object, method }) => async (...args) => {
    if (object === 'uci' && method === 'get') {
      calls.push(`get ${args[0]}`);
      if (args[0] === 'flaky') return ++flakyCalls === 1 ? 5 : { main: {} };
      return { network: { main: {} }, firewall: 6, wireless: 4, missing: 4 }[args[0]];
    }
    throw new Error(`unexpected ${object}.${method}`);
  } };
  const loaded = [];
  const uci = { load: async (names) => { loaded.push(...[].concat(names)); } };
  const env = {
    baseclass: { extend: x => x }, models: {}, rpc, poll: {}, uci, _: s => s,
    L: {}, window: new JSDOM('').window, document: new JSDOM('').window.document, E: () => ({}),
  };
  const data = Function(...Object.keys(env), source)(...Object.values(env));
  assert.deepEqual(await data.loadOpt([ 'network', 'firewall', 'wireless', 'missing' ]), [ 'network' ]);
  assert.deepEqual(loaded, [ 'network' ]);
  assert.deepEqual(calls, [ 'get network', 'get firewall', 'get wireless', 'get missing' ]);
  assert.deepEqual(await data.loadOpt([ 'network' ]), [ 'network' ]);
  assert.deepEqual(calls, [ 'get network', 'get firewall', 'get wireless', 'get missing' ], 'config checks are cached');

  assert.deepEqual(await data.loadOpt([ 'flaky' ]), [], 'transient error hides config on first check');
  assert.deepEqual(await data.loadOpt([ 'flaky' ]), [ 'flaky' ], 'transient error is retried on a later check');
  assert.deepEqual(calls.slice(-2), [ 'get flaky', 'get flaky' ]);
  assert.deepEqual(await data.loadOpt([ 'missing' ]), [], 'not-found config stays cached');
  assert.deepEqual(calls.slice(-2), [ 'get flaky', 'get flaky' ], 'cached statuses make no new calls');
});

function clientsView(copy, modules, snap) {
  const { window, document, E } = makeDom('https://router.test/admin/clients');
  const calls = [];
  const L = makeLoader(copy, modules);
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    CLASS_GROUP: {}, CLASS_NAME: {}, SIGNAL_TIERS: [], useStyles() {}, poll() {}, experience: () => 'Good',
    load: async () => snap, fmtRate: String, fmtDuration: String, fmtBytes: String, ip2n: () => 1, isULA: () => false,
    icon: () => E('span'), devImage: () => null, classGlyph: () => 'generic', signalLevel: () => ({ tone: 'ok', word: 'Good' }),
    setAlias: async () => ({ ok: true })
  };
  const cui = {
    Table: class { constructor(cols, opts) { this.cols = cols; this.opts = opts; this.node = E('div'); this.foot = E('div'); this.rows = []; } update(rows) { this.rows = rows; } customize() {} select() {} },
    Panel: class { constructor() { this.node = E('div'); this.isOpen = false; } open(title, tabs, active) { this.title = title; this.tabs = tabs; this.active = active; this.isOpen = true; } close() { this.isOpen = false; } },
    group: () => E('div'), check: () => E('label'), search: () => E('div', {}, [E('input')]),
    links: items => E('div', {}, items.filter(Boolean).map(([label, click]) => E('button', { click }, [label]))),
    side: items => E('div', {}, items), ticks() {}, toggle: () => E('div'),
    cap: (items) => E('div', {}, items.map(i => E('button', {}, [i.label]))),
    client: (c) => E('span', {}, [c.display || c.mac]), dot: () => E('span'), quick: () => E('div'), store: () => null,
    section: (title, body) => E('section', {}, [title, body]), kv: rows => rows.map(([k, v]) => E('div', {}, [k, v])),
    danger: () => E('div'), note: text => E('p', {}, [text]), ident: o => E('div', {}, [o.title]),
    cardAction: () => E('button')
  };
  const tree = { children: { admin: { children: { clients: { satisfied: true }, ports: { satisfied: true }, network: { children: { dhcp: { satisfied: true } } }, settings: { children: {} } } } } };
  const env = {
    view: { extend: o => o }, dom: { content: (el, c) => el.replaceChildren(...[c].flat(Infinity).filter(x => x != null && x !== false)) },
    E, window, document, L, data, cui,
    rpc: { declare: (spec) => { calls.push(['declare', spec.object, spec.method]); return async (...args) => { calls.push(['rpc', spec.object, spec.method, ...args]); return []; }; } },
    fs: { exec_direct: async () => '' }, chart: { card: () => E('div') },
    uci: { load: async () => {}, sections: () => [], add() {}, set() {}, remove() {}, save: async () => {} },
    ui: { menu: { load: async () => tree }, showModal() {}, hideModal() {}, changes: { init() {} } },
    _: s => s, location: window.location, history: window.history
  };
  const source = fs.readFileSync(path.join(copy, 'view/cortex/clients.js'), 'utf8');
  return { env, calls, source };
}

test('data retries clientid access after rejected session.access and caches explicit denial', async () => {
  const { copy, cleanup } = copyResources();
  try {
    let attempts = 0, mode = 'reject';
    const access = () => {
      attempts++;
      if (mode === 'reject') throw new Error('rpc unavailable');
      return { access: mode === 'allow' };
    };
    const first = dataModule(copy, { 'cortex.nlbw': { periods() {} } }, access);
    let snap = await first.data.load();
    assert.equal(snap.clientidAvailable, false);
    assert.equal(attempts, 1);
    mode = 'allow';
    snap = await first.data.load();
    assert.equal(snap.clientidAvailable, true);
    assert.equal(attempts, 2);

    let denied = 0;
    const second = dataModule(copy, { 'cortex.nlbw': { periods() {} } }, () => { denied++; return { access: false }; });
    assert.equal((await second.data.load()).clientidAvailable, false);
    assert.equal((await second.data.load()).clientidAvailable, false);
    assert.equal(denied, 1);
  } finally { cleanup(); }
});

test('data access check rejects ubus errors and defaults missing access to false', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const { data, specs } = dataModule(copy, {}, () => ({}));
    const accessSpec = specs.find(s => s.object === 'session' && s.method === 'access');
    assert.ok(accessSpec);
    assert.equal(accessSpec.reject, true);
    assert.deepEqual(accessSpec.expect, { access: false });
    assert.equal((await data.load()).clientidAvailable, false);
  } finally { cleanup(); }
});

test('clients hides traffic and clientid features when absent and makes no their calls', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const snap = { clients: [{ mac: 'AA:BB:CC:DD:EE:FF', display: 'Laptop', online: true, ipaddrs: ['192.168.1.2'] }], llonly: [], identify: false, clientidAvailable: false };
    const { env, calls, source } = clientsView(copy, {}, snap);
    const view = Function(...Object.keys(env), source)(...Object.values(env));
    const loaded = await view.load();
    const root = view.render(loaded);
    env.document.body.append(root);
    await tick();
    assert.equal(view.table.rows.length, 1);
    assert.equal(view.table.cols.some(c => [ 'live', 'total', 'activity', 'down', 'up', 'usage' ].includes(c.key)), false);
    assert.equal(calls.some(c => c[0] === 'rpc' && c[1] === 'cortex.clientid'), false);
    assert.equal(calls.some(c => c[1] === 'cortex.clientid'), false);
    const identity = env.document.createElement('div');
    identity.append(...view.identity(snap.clients[0]));
    assert.equal(identity.textContent.includes('unavailable'), false);
    view.open('AA:BB:CC:DD:EE:FF');
    const insights = env.document.createElement('div');
    insights.append(...[view.insights(snap.clients[0])].flat(Infinity).filter(Boolean));
    assert.equal(calls.some(c => c[0] === 'rpc' && c[1] === 'cortex.clientid'), false);
    assert.equal(insights.textContent.includes('Traffic Activity'), false);
  } finally { cleanup(); }
});

test('clients keeps traffic and clientid features when present', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const snap = { clients: [{ mac: 'AA:BB:CC:DD:EE:FF', display: 'Work', online: true, ipaddrs: ['192.168.1.2'], rx_bytes: 10, tx_bytes: 5 }], llonly: [], identify: true, clientidAvailable: true };
    const modules = { 'cortex.nlbw': { dependencies: async () => ({ ok: true, missing: {} }) } };
    const { env, calls, source } = clientsView(copy, modules, snap);
    const view = Function(...Object.keys(env), source)(...Object.values(env));
    const loaded = await view.load();
    view.render(loaded);
    assert.ok(view.table.cols.some(c => c.key === 'usage'));
    assert.ok(view.table.cols.some(c => c.key === 'activity'));
    assert.ok(view.table.cols.some(c => c.key === 'live'));
    assert.ok(view.table.cols.some(c => c.key === 'total'));
    const identity = env.document.createElement('div');
    identity.append(...view.identity(snap.clients[0]));
    assert.ok(identity.querySelector('input'));
  } finally { cleanup(); }
});

function devicesView(copy, modules, routes = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/devices');
  const L = makeLoader(copy, modules);
  const settings = { accesspoints: { satisfied: true }, ...routes };
  const admin = { wifi: { satisfied: true }, settings: { children: settings }, system: { children: { flash: { satisfied: true } } } };
  const tree = { children: { admin: { children: admin } } };
  const snap = {
    board: { hostname: 'Gateway', model: 'Test', release: { distribution: 'OpenWrt', version: '25.12.6' } },
    clients: [], radios: [{ name: 'radio0', band: '2.4 GHz', channel: 6, disabled: false, ifaces: [{ ifname: 'wlan0', ssid: 'Home', clients: [] }] }],
    ports: [], devices: {}, lan: { 'ipv4-address': [{ address: '192.168.1.1' }] }, info: { uptime: 100 }
  };
  const calls = [];
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    BAND: { '2g': '2.4 GHz', '5g': '5 GHz' }, HOSTNAME: /^[a-z0-9-]+$/i, icon: () => E('span'), store: () => null,
    useStyles: async () => {}, poll() {}, load: async () => snap, loadOpt: async () => [], fmtDuration: String, fmtBytes: String, fmtRate: String,
    linkSpeed: s => `${s} Mbps`, signalLevel: () => ({ tone: 'ok', word: 'Good' }), trafficDevice: () => null, rrdPath: (h, d) => `/rrd/${h}/${d}`, ago: () => null
  };
  const cui = {
    Table: class { constructor(cols, opts) { this.cols = cols; this.opts = opts; this.node = E('div'); this.foot = E('div'); this.rows = []; } update(rows) { this.rows = rows; } customize() {} select() {} },
    Panel: class { constructor() { this.node = E('div'); this.isOpen = false; } open() {} close() {} draw() {} },
    group: () => E('div'), check: () => E('label'), ticks: () => E('div'), search: () => E('div', {}, [E('input')]),
    links: items => E('div', {}, items.filter(Boolean).map(([label]) => E('button', {}, [label]))),
    side: items => E('div', {}, items), toggle: label => E('label', {}, [label]), section: (t, b) => E('section', {}, [t, b]),
    note: text => E('p', {}, [text]), kv: rows => E('div', {}, rows.map(([k, v]) => E('div', {}, [k, v]))),
    cap: () => E('div'), card: children => E('div', {}, children), cardAction: () => E('div'),
    dot: () => E('span'), glyph: () => E('span'), ident: () => E('div')
  };
  const chart = {
    card: (opts) => { calls.push(['chart.card', opts.title]); return { resume() {}, load: opts.load }; },
    rrd: async (...args) => { calls.push(['chart.rrd', ...args]); return null; }
  };
  const uci = { load: async () => {}, sections: () => [], get: () => ({}) };
  function Form() { this.node = E('div'); }
  Form.prototype.input = () => ({ ctl: E('input'), row: E('div') });
  Form.prototype.check = () => {};
  Form.prototype.text = () => {};
  Form.prototype.head = () => {};
  const set = { useStyles: async () => {}, canWrite: async () => true, radios: async () => [], MTU_MIN: 576, MTU_MAX: 9000, Form, editor: () => E('div'), put() {}, delete() {}, has() {}, add() {}, cidr: () => '' };
  const env = {
    view: { extend: o => o }, ui: { menu: { load: async () => tree }, showModal() {}, hideModal() {} },
    dom: { content: (el, c) => el.replaceChildren(...[c].flat(Infinity).filter(x => x != null && x !== false)) },
    data, cui, chart, uci, set, radio: { devices: () => [], load: async () => ({}), rows: () => {} },
    releases: { openwrt: async () => ({ updates: new Map() }) }, vui: { lanBridge: () => null },
    L, E, _: s => s, window, document, location: window.location, history: window.history
  };
  return { env, calls, source: fs.readFileSync(path.join(copy, 'view/cortex/devices.js'), 'utf8') };
}

test('devices hides history charts and activity links when absent and keeps local devices', async () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const { env, calls, source } = devicesView(copy, {}, {});
    const view = Function(...Object.keys(env), source)(...Object.values(env));
    const snap = await view.load();
    const root = view.render(snap);
    env.document.body.append(root);
    await tick();
    assert.ok(view.table.rows.length >= 1);
    assert.equal(view.activityRoute, false);
    assert.equal(calls.some(c => c[0] === 'chart.rrd'), false);
    assert.equal(calls.some(c => c[0] === 'chart.card'), false);
    assert.equal(root.querySelector('a[href^="/admin/settings/activity"]'), null);
  } finally { cleanup(); }
});

test('devices keeps history charts and activity links when modules and routes are present', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const modules = {
      'cortex.history': { rrd: async () => null },
      'cortex.activity': { snapshot: async () => null }
    };
    const { env, calls, source } = devicesView(copy, modules, { activity: { satisfied: true } });
    const view = Function(...Object.keys(env), source)(...Object.values(env));
    const snap = await view.load();
    view.render(snap);
    await tick();
    assert.equal(view.activityRoute, true);
    assert.equal(view.activityAvailable, true);
    const wifi = view.wifi();
    assert.ok(wifi.some(n => n && n.classList && n.classList.contains('u-cx-wcard')) || calls.some(c => c[0] === 'chart.card'));
    assert.ok(calls.some(c => c[0] === 'chart.card'));
    const card = calls.find(c => c[0] === 'chart.card');
    assert.ok(card);
  } finally { cleanup(); }
});

test('dashw hides DNS activity and traffic widgets when their modules are absent', () => {
  const { copy, cleanup } = copyResources(OPTIONAL);
  try {
    const node = (tag, attrs) => ({ tag, attrs, children: [], appendChild(child) { this.children.push(child); return child; } });
    const env = {
      baseclass: { extend: x => x }, dom: { content() {} }, rpc: { declare: () => async () => null },
      L: { url: x => x }, _: s => s, E: (t, a, c) => node(t, a),
      data: { BAND: {}, fmtBytes: String, fmtRate: String, fmtMs: String, signalLevel: () => null, block5: () => null, svgEl: node },
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
      cui: { icon: () => node('svg'), svgEl: node, store: () => null, Panel: function () {} },
      recognition: { ranking: () => [], app: () => node('span'), device: () => null }
    };
    const widgets = Function(...Object.keys(env), fs.readFileSync(path.join(copy, 'cortex/dashw.js'), 'utf8'))(...Object.values(env));
    const names = widgets.names({ activityAvailable: false, dnsActivity: null, trafficAvailable: false, protectionRoute: false });
    assert.equal(names.apps, undefined);
    assert.equal(names.traffic, undefined);
    assert.equal(names.adguard, undefined);
    assert.ok(names.clients);
    const card = widgets.guardCard(null, { info: { profile: 'adguardhome', configured: true, enabled: true, available: true } });
    assert.equal(card.tag, 'section');
  } finally { cleanup(); }
});

test('no other file refers to the Notifications add-on, apart from the add-on registry', () => {
  const overlay = path.join(__dirname, '../overlay');
  const own = new Set([
    'etc/config/easywrt-notify', 'etc/init.d/easywrt-notify', 'usr/sbin/easywrt-notify',
    'usr/share/luci/menu.d/easywrt-notify.json', 'usr/share/rpcd/acl.d/easywrt-notify.json',
    'usr/share/rpcd/ucode/easywrt-notify.uc', 'usr/share/ucode/cortex/notify.uc',
    'www/luci-static/resources/view/cortex/set/notify.js'
  ]);
  const registry = [ 'usr/share/rpcd/ucode/easywrt-addons.uc', 'usr/share/ucode/cortex/admins.uc', 'usr/share/ucode/cortex/update.uc' ];
  const found = [];
  for (const file of fs.readdirSync(overlay, { recursive: true }).map(f => f.replaceAll(path.sep, '/'))) {
    const full = path.join(overlay, file);
    if (!fs.statSync(full).isFile()) continue;
    if (own.delete(file)) continue;
    if (/easywrt[.-]notify|easywrt-addon-notify|cortex[./]notify|settings\/notify|set\/notify/.test(fs.readFileSync(full, 'latin1'))) found.push(file);
  }
  assert.deepEqual([ ...own ], []);
  assert.deepEqual(found.sort(), registry);
});
