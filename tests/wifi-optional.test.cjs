// NODE_PATH=.work/tests/node_modules node --test tests/wifi-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const overlay = path.join(__dirname, '../overlay');
const resources = path.join(overlay, 'www/luci-static/resources');
const tick = () => new Promise(resolve => setImmediate(resolve));
const format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
String.prototype.format ||= format;

const WIFI_FILES = [
  'etc/config/easywrt-wifi',
  'etc/init.d/easywrt-wifi-schedule',
  'usr/sbin/easywrt-wifi-schedule',
  'usr/share/luci/menu.d/easywrt-wifi.json',
  'usr/share/rpcd/acl.d/easywrt-wifi.json',
  'usr/share/rpcd/ucode/easywrt-wifi.uc',
  'usr/share/ucode/cortex/wifischedule.uc',
  'www/luci-static/resources/cortex/radio.js',
  'www/luci-static/resources/cortex/repeater.js',
  'www/luci-static/resources/cortex/repeaterui.js',
  'www/luci-static/resources/cortex/wifiwan.js',
  'www/luci-static/resources/cortex/wifiwanui.js',
  'www/luci-static/resources/view/cortex/set/wifi.js',
];
const WIFI_RESOURCES = WIFI_FILES
  .filter(file => file.startsWith('www/luci-static/resources/'))
  .map(file => file.slice('www/luci-static/resources/'.length));
const WIFI_REQUIRES = ['cortex.radio', 'cortex.repeater', 'cortex.repeaterui', 'cortex.wifiwan', 'cortex.wifiwanui', 'view.cortex.set.wifi'];

function copyResources(remove = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-wifi-'));
  const copy = path.join(dir, 'resources');
  fs.cpSync(resources, copy, { recursive: true });
  for (const file of remove) fs.rmSync(path.join(copy, file), { force: true });
  return { dir, copy, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function read(file) {
  return fs.readFileSync(path.join(overlay, file), 'utf8');
}

function acl(name) {
  return JSON.parse(read(`usr/share/rpcd/acl.d/${name}.json`))[name];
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
        if (value && typeof value === 'object' && value.__calls) { value.__calls.push(name); return Promise.resolve(value.value); }
        return Promise.resolve(value);
      }
      return Promise.reject(new Error(`HTTP error 404 while loading class file "${name}"`));
    },
  };
}

function menuTree({ wifi = false, accesspoints = false } = {}) {
  const settings = {};
  if (accesspoints) settings.accesspoints = { satisfied: true };
  const admin = { settings: { children: settings } };
  if (wifi) admin.wifi = { satisfied: true };
  return { children: { admin: { children: admin } } };
}

function links(root) {
  return [...root.querySelectorAll('a')].map(a => a.getAttribute('href')).filter(Boolean);
}

function viewModule(source, env) {
  return Function(...Object.keys(env), source)(...Object.values(env));
}

test('Wi-Fi package files, menu route and least-privilege ACL stay intact in the full overlay', () => {
  for (const file of WIFI_FILES) assert.ok(fs.existsSync(path.join(overlay, file)), file);
  const hook = path.join(overlay, '../packaging/pilot/wifi-hook.sh');
  assert.ok(fs.existsSync(hook), 'wifi-hook.sh');
  assert.ok(fs.statSync(hook).mode & 0o111, 'wifi-hook.sh executable');

  const coreMenu = JSON.parse(read('usr/share/luci/menu.d/easywrt.json'));
  assert.equal(coreMenu['admin/wifi'], undefined);
  const wifiMenu = JSON.parse(read('usr/share/luci/menu.d/easywrt-wifi.json'));
  assert.deepEqual(Object.keys(wifiMenu).sort(), ['admin/channels', 'admin/settings/wifi', 'admin/wifi']);
  const chanaiMenu = JSON.parse(read('usr/share/luci/menu.d/easywrt-chanai.json'));
  assert.ok(chanaiMenu['admin/wifi/chanai']);
  assert.equal(wifiMenu['admin/wifi'].title, 'WiFi');
  assert.equal(wifiMenu['admin/wifi'].action.path, 'cortex/set/wifi');
  assert.deepEqual(wifiMenu['admin/wifi'].depends.acl, ['easywrt-wifi']);
  assert.equal(chanaiMenu['admin/wifi/chanai'].action.path, 'cortex/set/chanai');
  assert.ok(chanaiMenu['admin/wifi/chanai'].depends.acl.includes('easywrt-wifi'));
  assert.deepEqual(wifiMenu['admin/settings/wifi'].action, { type: 'alias', path: 'admin/wifi' });
  assert.deepEqual(chanaiMenu['admin/settings/wifi/chanai'].action, { type: 'alias', path: 'admin/wifi/chanai' });
  assert.equal(coreMenu['admin/wifi/chanai'], undefined);
  assert.ok(coreMenu['admin/settings/management'], 'core routes remain');

  const coreAcl = acl('luci-app-cortex');
  const wifiAcl = acl('easywrt-wifi');
  assert.ok(coreAcl.read.uci.includes('wireless'), 'core keeps read-only wireless visibility');
  assert.ok(coreAcl.read.ubus.iwinfo.includes('assoclist'));
  assert.equal(coreAcl.write.uci.includes('wireless'), false, 'core no longer owns wireless writes');
  assert.equal(coreAcl.write.ubus.iwinfo, undefined, 'core no longer owns Wi-Fi scans');
  assert.ok(wifiAcl.write.uci.includes('wireless'));
  assert.ok(wifiAcl.write.ubus.iwinfo.includes('scan'));
  assert.ok(wifiAcl.read.uci.includes('wireless'));
  assert.ok(wifiAcl.read.ubus['network.wireless'].includes('status'));
  assert.equal(wifiAcl.write.uci.includes('network'), false, 'Wi-Fi ACL cannot rewrite WAN/LAN');
  assert.equal(wifiAcl.write.uci.includes('firewall'), false);

  const allMenu = {};
  for (const file of fs.readdirSync(path.join(overlay, 'usr/share/luci/menu.d'))) {
    Object.assign(allMenu, JSON.parse(read(`usr/share/luci/menu.d/${file}`)));
  }
  assert.equal(allMenu['admin/wifi'].action.path, 'cortex/set/wifi');
  assert.equal(allMenu['admin/settings/accesspoints'].action.path, 'cortex/set/accesspoints');
});

test('core views compile with all Wi-Fi helpers and view physically absent', () => {
  const { copy, cleanup } = copyResources(WIFI_RESOURCES);
  try {
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
      entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
    for (const file of walk(path.join(copy, 'cortex')).concat(walk(path.join(copy, 'view/cortex')))) {
      if (!file.endsWith('.js')) continue;
      const rel = path.relative(copy, file).replaceAll('\\', '/');
      if (WIFI_RESOURCES.includes(rel)) continue;
      const source = fs.readFileSync(file, 'utf8');
      for (const name of WIFI_REQUIRES)
        assert.doesNotMatch(source, new RegExp(`^'require ${name.replaceAll('.', '\\.')}\\b`, 'm'), `${rel} imports ${name}`);
      assert.doesNotThrow(() => Function(source), rel);
      for (const match of source.matchAll(/'require (cortex\.[^']+?)(?: as [^']+)?'/g))
        assert.ok(fs.existsSync(path.join(copy, match[1].replaceAll('.', '/') + '.js')), `${rel} imports missing ${match[1]}`);
    }
  } finally { cleanup(); }
});

function dashboardEnv({ modules = {}, wifiRoute = false, snap: extra = {} } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/dashboard');
  const snap = {
    board: { hostname: 'Gateway', model: 'Test', release: { distribution: 'OpenWrt', version: '25.12.6', revision: 'r1' } },
    info: { uptime: 100 }, clients: [], radios: [{ name: 'radio0', band: '2.4 GHz', htmode: 'HT20', disabled: false, ifaces: [] }],
    ports: [], wans: [], ifaces: [], wifaces: [], uplink: null, lan: { device: 'br-lan' }, netcfg: {}, ...extra,
  };
  const element = () => E('div');
  const chart = {
    RANGES: {}, create: () => ({ tip: element(), legend: element(), node: element(), update() {}, hide() {} }),
    spark() {}, sparkScroll() {}, rrd: async () => null, labels: () => [],
  };
  const latency = { GOOD: 50, status: async () => ({ targets: [] }), widget: () => ({ node: element(), bar: element(), load() {}, history: async () => null }) };
  const calls = [];
  const L = makeLoader(modules);
  const env = {
    view: { extend: obj => obj },
    rpc: { declare: ({ object, method }) => async () => {
      if (object === 'easywrt' && method === 'health') return {};
      return method === 'history' ? [] : {};
    } },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    _: s => s, E, window, document, L,
    ui: { menu: { load: async () => menuTree({ wifi: wifiRoute }) } },
    uci: { get_first: () => null, sections: () => [] },
    data: {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
      loadOpt: async () => [], useStyles: async () => {}, load: async () => snap, loadCss: async () => {},
      isp: async () => null, poll() {}, info: async () => snap.info,
      netLabel: s => s, fmtDuration: String, fmtRate: String, fmtBitRate: String, fmtMs: String, fmtBytes: String,
      fmtMbit: String, DATETIME: {}, BAND: {}, svgEl: () => element(), icon: () => element(),
      isLinkLocal: () => false, isULA: () => false,
    },
    cui: {
      store: () => null, icon: () => element(), glyph: () => element(), kv: rows => E('div', {}, rows.map(([k, v]) => E('div', {}, [k, v]))),
      cap: () => element(), Panel: function () { this.open = () => {}; },
    },
    chart, latency,
    dashw: { period: () => null, tooltip: () => '', box: (t, body) => E('section', {}, body), draw() {}, customize() {} },
    dnsActivity: { snapshot: async () => null },
    storage: { prompt() {} },
    nlbw: { periods: async () => ({}), names: async () => ({}), run: async () => ({ columns: [], data: [] }) },
  };
  return { env, window, document, E, calls, snap, L };
}

async function loadDashboard(opts = {}) {
  const { env } = dashboardEnv(opts);
  const source = fs.readFileSync(path.join(resources, 'view/cortex/dashboard.js'), 'utf8');
  const view = viewModule(source, env);
  const loaded = await view.load();
  const root = view.render(loaded);
  await tick(); await tick();
  return { view, root, env };
}

test('dashboard renders without Wi-Fi files and hides Wi-Fi speeds card and links', async () => {
  const { view, root, env } = await loadDashboard({ wifiRoute: false });
  assert.equal(view.wifiRoute, false);
  assert.ok(root.classList.contains('u-dash'));
  assert.equal(root.querySelector('.u-wspeed'), null);
  assert.equal(root.textContent.includes('Default WiFi Speeds'), false);
  assert.equal(links(root).some(href => href.includes('admin/wifi')), false);
  assert.equal(env.L.required.some(name => name === 'cortex.radio'), false, 'dashboard must not require the Wi-Fi radio helper');
});

function internetEnv({ modules = {}, wifiRoute = false, hash = '' } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/settings/internet' + hash);
  const element = () => E('div');
  const calls = { uciLoad: [], uciWrite: [], setRadios: 0, cards: [], wwui: { clash: 0, build: 0 }, repeater: { find: 0 }, rpui: { pending: 0 }, wifiwan: { uplink: 0, radios: 0 } };
  const snap = { board: { hostname: 'Gateway' }, uplink: { iface: { interface: 'wan' } }, ports: [], wans: [], ifaces: [], netcfg: {}, wifaces: [] };
  const L = makeLoader(modules);
  function Form() { this.node = element(); this.rows = []; }
  Form.prototype.cards = function (key, title, value, cards) { calls.cards.push({ key, title, value, cards }); };
  Form.prototype.addEventListener = function () {};
  const uci = {
    load: async name => { calls.uciLoad.push(name); },
    sections: () => [], get: () => null,
    put: (...args) => calls.uciWrite.push(['put', ...args]),
    add: (...args) => calls.uciWrite.push(['add', ...args]),
    set: (...args) => calls.uciWrite.push(['set', ...args]),
    save: async () => calls.uciWrite.push(['save']),
    remove: (...args) => calls.uciWrite.push(['remove', ...args]),
  };
  const set = {
    PROTO_LABEL: { dhcp: 'DHCP' }, EDITABLE_PROTO: ['dhcp'],
    loadOpt: async names => { for (const n of names) await uci.load(n); return names; },
    useStyles: async () => {},
    quiet: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    ifaces: async () => [{ interface: 'wan', up: true, device: 'eth0', l3_device: 'eth0', 'ipv4-address': [] }],
    ports: async () => [],
    radios: async () => { calls.setRadios++; return {}; },
    status: (up, label) => E('span', {}, [label || '']),
    box: (title, icon, body, actions, cls) => E('section', { 'class': cls || '' }, [E('h3', {}, [title || '']), body, actions || '']),
    table: () => E('table'),
    info: text => E('div', { 'class': 'info' }, [text]),
    links: rows => E('div', {}, rows.map(([t]) => E('a', {}, [t]))),
    editor: () => element(),
    Form,
  };
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    load: async () => snap, isp: async () => null, icon: () => element(),
    netLabel: s => s, linkSpeed: s => String(s), fmtDuration: String,
    fmtMbit: v => `${(+v).toFixed(1)} Mbit/s`, fmtBitRate: String, fmtBytes: String, fmtMs: String, BAND: {},
    isLinkLocal: () => false, rrdPath: (host, dev) => `/rrd/${host}/${dev}`,
  };
  const wifiwan = { radios: () => { calls.wifiwan.radios++; return []; }, uplink: () => { calls.wifiwan.uplink++; return null; }, isUplink: () => false, remove() {} };
  const wwui = { build: () => { calls.wwui.build++; return { form: element(), save() {} }; }, clashBoxes: () => { calls.wwui.clash++; return []; }, noRadios: () => element() };
  const repeater = { available: () => false, find: () => { calls.repeater.find++; return null; }, hasAp: () => false, syncAp() {}, want() {} };
  const rpui = { box: () => element(), pending: () => { calls.rpui.pending++; return ''; }, extend() {} };
  const env = {
    view: { extend: obj => obj },
    rpc: { declare: () => async () => null },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    _: s => s, E, window, document,
    location: { hash, pathname: '/cgi-bin/luci/admin/settings/internet' },
    history: { replaceState() {} },
    requestAnimationFrame: fn => fn(),
    ui: { menu: { load: async () => menuTree({ wifi: wifiRoute }) }, changes: { init() {} } },
    L, uci, data, set,
    vui: { wanGuard: () => null },
    wan: { wanZone: () => '', wans: () => [{ '.name': 'wan', proto: 'dhcp', device: 'eth0' }], bridge: () => ({ ports: [] }), baseDev: d => String(d || '').split('.')[0], downWhy: () => null },
    wanform: { load: async () => {}, build: () => ({ form: element(), before: null }), portLabel: d => d },
    latency: { status: async () => null, settings: () => element() },
    chart: { rrd: async () => null },
    cui: { drawer: () => {} },
    chanai: { status: async () => null },
  };
  return { env, calls, element };
}

async function loadInternet(opts = {}) {
  const { env, calls, element } = internetEnv(opts);
  const source = fs.readFileSync(path.join(resources, 'view/cortex/set/internet.js'), 'utf8');
  const view = viewModule(source, env);
  const loaded = await view.load();
  const root = view.render(loaded);
  await tick();
  return { view, root, env, calls, element };
}

test('Internet settings work without Wi-Fi files and make no wireless UCI reads or writes', async () => {
  const { view, root, calls } = await loadInternet({ wifiRoute: false, hash: '#wifi' });
  assert.equal(view.wifi, null);
  assert.equal(calls.uciLoad.includes('wireless'), false);
  assert.deepEqual(calls.uciWrite.filter(([, cfg]) => cfg === 'wireless'), []);
  assert.equal(calls.setRadios, 0);
  assert.equal(root.textContent.includes('Join another WiFi network'), false);
  assert.equal(root.textContent.includes('WiFi Repeater'), false);
  assert.equal(links(root).some(href => href.includes('admin/wifi')), false);

  view.edit(null);
  const cards = calls.cards.at(-1);
  assert.ok(cards);
  assert.equal(cards.value, 'port');
  assert.deepEqual(cards.cards.map(card => card[0]), ['port']);
  assert.equal(calls.wifiwan.radios, 0);
  assert.equal(calls.repeater.find, 0);
  assert.equal(calls.wwui.clash, 0);
  view.editWifi(null);
  await tick();
  assert.deepEqual(calls.uciWrite.filter(([, cfg]) => cfg === 'wireless'), []);
});

test('Internet settings keep the Wi-Fi connection choices when the Wi-Fi helpers are present', async () => {
  const wifiwan = { radios: () => [], uplink: () => null, isUplink: () => false, remove() {} };
  const wwui = { build: () => ({ form: null, save() {} }), clashBoxes: () => [], noRadios: () => null };
  const repeater = { available: () => false, find: () => null };
  const rpui = { box: () => null, pending: () => '', extend() {} };
  const modules = {
    'cortex.wifiwan': wifiwan, 'cortex.wifiwanui': wwui,
    'cortex.repeater': repeater, 'cortex.repeaterui': rpui,
  };
  const { view, calls } = await loadInternet({ modules, wifiRoute: true });
  assert.equal(view.wifi.wifiwan, wifiwan);
  assert.equal(view.wifi.wwui, wwui);
  view.edit(null);
  const cards = calls.cards.at(-1);
  assert.deepEqual(cards.cards.map(card => card[0]), ['port', 'wifi']);
  assert.equal(view.wifi.repeater, repeater);
});

function clientsEnv({ modules = {}, wifiRoute = false, accesspointsRoute = true } = {}) {
  const L = makeLoader(modules);
  const tree = menuTree({ wifi: wifiRoute, accesspoints: accesspointsRoute });
  const native = [
    { mac: 'A', display: 'Alias', port: 'lan1', tech: '1 Gbps' },
    { mac: 'B', display: 'Phone', wireless: { sta: { signal: -55 }, iface: { ssid: 'Home', radio: { band: '2.4 GHz', channel: 6 } } }, online: true, via: 'Home', signal: -55 },
  ];
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    CLASS_GROUP: {}, CLASS_NAME: {}, SIGNAL_TIERS: [], useStyles() {}, poll() {}, icon() {}, experience: () => 'Good',
    load: () => ({ clients: native }), fmtBytes: String, fmtDuration: String, fmtRate: String, fmtBitRate: String,
    signalLevel: () => ({ tone: 'ok', word: 'Good' }), bandLabel: b => b || '', isLinkLocal: () => false,
  };
  const E = (tag, attrs, children) => ({ tag, attrs: attrs || {}, children: children == null ? [] : [].concat(children) });
  const dom = { content(node, children) { node.children = children; } };
  const cap = fs.readFileSync(path.join(resources, 'cortex/ui.js'), 'utf8').match(/\tcap\(items,[\s\S]*?\n\t\},/)[0];
  const cui = {
    ...new Function('E', 'dom', 'data', `return ({${cap}})`)(E, dom, data),
    Table: class { update(rows) { this.rows = rows; } }, Panel: class {},
    group: (id, title, children) => ({ id, children }), check: (name, count, checked, click) => ({ name, count, checked, click }),
    search: () => ({ querySelector: () => ({}) }), links: items => items, side: items => items, ticks() {}, toggle: (label, checked, click) => ({ label, checked, click }),
    client: c => E('span', {}, [c.display || c.mac]),
    section: (title, body, opts) => E('section', {}, [title, body]),
    ident: o => E('div', {}, [o.title, o.link]),
    kv: rows => rows.map(([k, v]) => E('div', {}, [k, v])),
    cardAction: () => E('div'),
    dot: () => E('span'),
    store: () => null,
  };
  const env = {
    view: { extend: x => x }, data, rpc: { declare() {} }, cui, dom, E, _: x => x,
    window: { addEventListener() {}, setTimeout() {}, confirm: () => true }, document: { querySelector: () => null },
    location: { hash: '', pathname: '/cgi-bin/luci/admin/clients' }, history: { replaceState() {} },
    L, ui: { menu: { load: async () => tree } },
  };
  return { env, L, tree };
}

function findObjects(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach(child => findObjects(child, predicate, out)); return out; }
  if (predicate(node)) out.push(node);
  for (const child of [].concat(node.children || []).flat(Infinity)) findObjects(child, predicate, out);
  return out;
}

test('clients keep read-only Wi-Fi visibility without a Wi-Fi link and Multi AP still works without Wi-Fi files', async () => {
  const apCalls = [];
  const apModule = { snapshot: async () => ({ aps: [{ online: true, name: 'Office', clients: [{ mac: 'C', ssid: 'Guest', signal: -60, channel: 36 }] }] }) };
  const { env, L } = clientsEnv({
    wifiRoute: false,
    modules: { 'cortex.accesspoints': { __calls: apCalls, value: apModule } },
  });
  const source = fs.readFileSync(path.join(resources, 'view/cortex/clients.js'), 'utf8');
  const view = viewModule(source, env);
  const snap = await view.load();
  const root = view.render(snap);
  assert.ok(apCalls.length >= 1, 'controller snapshot is used');
  assert.ok(view.table.rows.some(c => c.mac === 'C' && c.ap === 'Office'), 'remote AP client is listed');
  assert.ok(view.table.rows.some(c => c.mac === 'B' && c.wireless), 'local wireless client remains visible');
  const local = view.snap.clients.find(c => c.mac === 'B');
  const remote = view.snap.clients.find(c => c.mac === 'C');
  const localOverview = view.overview(local);
  const remoteOverview = view.overview(remote);
  const localLinks = findObjects(localOverview, n => n.tag === 'a').map(n => n.attrs.href);
  const remoteLinks = findObjects(remoteOverview, n => n.tag === 'a').map(n => n.attrs.href);
  assert.equal(localLinks.some(href => href && href.includes('admin/wifi')), false);
  assert.equal(remoteLinks.some(href => href && href.includes('admin/wifi')), false);
  assert.ok(remoteLinks.includes('/admin/settings/accesspoints'));
  assert.equal(JSON.stringify(localOverview).includes('Home'), true);
  assert.equal(JSON.stringify(remoteOverview).includes('Office'), true);
  assert.ok(root);
  assert.equal(L.required.includes('cortex.accesspoints'), true);
});

function profilesEnv({ wifiRoute = false } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/settings/profiles');
  const L = makeLoader({});
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    BAND: {}, loadCss: async () => {}, load: async () => ({ clients: [] }), poll: () => {},
    bandLabel: b => b || '', icon: () => E('span'), signalLevel: () => ({ tone: 'ok', word: 'Good' }),
  };
  const set = {
    useStyles: async () => {}, canWrite: async () => true, loadOpt: async () => [],
    status: (live, text) => E('span', {}, [text]),
    box: (title, icon, body) => E('section', { 'class': 'u-sbox' }, [E('div', { 'class': 'u-sbox-h' }, [E('span', {}, [title])]), ...body]),
    table: (cols, rows, foot, empty) => E('div', { 'class': 'u-table' }, rows.length ? rows.map(r => E('div', {}, cols.map(([, fn]) => fn(r)))) : [E('div', {}, [empty || ''])]),
    editor: () => E('div'),
  };
  const groups = [[{ ap: { ssid: 'home', ieee80211k: '1', bss_transition: '1' }, band: '2.4 GHz', off: false }]];
  const profiles = {
    networks: () => groups,
    steeringState: () => ({ preset: 'normal', values: { band_steering_interval: '120000' }, peers: false, scope: [] }),
    issues: () => [], hasPeer: () => false, preset: () => ({}), tuning: [],
    review: () => {}, roams: async () => ({}), steering: async () => ({ here: {}, peers: {}, clients: {}, hosts: {}, saved: {}, live: null }),
  };
  const uci = { sections: (c, t) => c === 'usteer' && t === 'usteer' ? [{ '.name': 'main', network: 'lan', enabled: '1', band_steering_interval: '120000' }] : [] };
  const env = {
    view: { extend: o => o }, ui: { menu: { load: async () => menuTree({ wifi: wifiRoute }) } },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    uci, set, profiles, data, cui: { client: c => E('span', {}, [c.display || c.mac]) },
    L, E, _: s => s, window, document, location: window.location, history: window.history,
  };
  return env;
}

async function loadProfiles({ wifiRoute = false } = {}) {
  const env = profilesEnv({ wifiRoute });
  const source = fs.readFileSync(path.join(resources, 'view/cortex/set/profiles.js'), 'utf8');
  const view = viewModule(source, env);
  const loaded = await view.load();
  const root = view.render(loaded);
  return { view, root };
}

test('profiles hides its Edit Wi-Fi links when the Wi-Fi route is absent and keeps them in the full bundle', async () => {
  const absent = await loadProfiles({ wifiRoute: false });
  assert.equal(absent.root.querySelector('a[href="/admin/wifi"]'), null);
  assert.equal(absent.root.textContent.includes('WiFi Optimization'), true);
  assert.equal(absent.root.textContent.includes('Steering'), true);
  const present = await loadProfiles({ wifiRoute: true });
  assert.ok(present.root.querySelector('a[href="/admin/wifi"]'));
});

function devicesEnv({ wifiRoute = false } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/devices');
  const L = makeLoader({});
  const calls = { uciLoad: [], loadOpt: [], setRadios: 0 };
  const snap = {
    board: { hostname: 'Gateway', model: 'Test', release: { distribution: 'OpenWrt', version: '25.12.6', target: 'test/target' } },
    clients: [], radios: [], ports: [], devices: {}, lan: { 'ipv4-address': [{ address: '192.168.1.1' }] }, info: { uptime: 100 },
  };
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    BAND: { '2g': '2.4 GHz', '5g': '5 GHz' }, HOSTNAME: /^[a-z0-9-]+$/i,
    icon: () => E('span'), store: () => null, useStyles: async () => {}, poll: () => {},
    load: async () => snap, loadOpt: async names => { calls.loadOpt.push(...names); return []; },
    fmtDuration: String, fmtBytes: String, fmtRate: String, fmtBitRate: String, linkSpeed: s => `${s} Mbps`,
    signalLevel: () => ({ tone: 'ok', word: 'Good' }), trafficDevice: () => null, rrdPath: (h, d) => `/rrd/${h}/${d}`, ago: () => null,
  };
  const uci = {
    load: async names => calls.uciLoad.push(...[].concat(names)),
    sections: () => [], get: () => ({}), unload() {}, put() {}, add() {}, delete() {}, has() {},
  };
  function Form() { this.node = E('div'); this.rows = []; }
  Form.prototype.input = function () {};
  Form.prototype.head = function () {};
  Form.prototype.check = function () {};
  Form.prototype.text = function () {};
  Form.prototype.select = function () {};
  Form.prototype.values = () => ({});
  const set = {
    useStyles: async () => {}, canWrite: async () => true, MTU_MIN: 576, MTU_MAX: 9000, Form,
    radios: async () => { calls.setRadios++; return {}; },
    editor: () => E('div'), put() {}, delete() {}, has() {}, add() {}, cidr: () => '',
  };
  const env = {
    view: { extend: o => o }, ui: { menu: { load: async () => menuTree({ wifi: wifiRoute }) }, showModal() {}, hideModal() {} },
    L, dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    data, uci, set, vui: { lanBridge: () => null },
    cui: { section: (title, body) => E('section', {}, [title || '', ...body]), note: t => E('p', {}, [t]), kv: () => E('div') },
    chart: {}, releases: {}, E, _: s => s, window, document, location: window.location, history: window.history,
  };
  return { env, calls };
}

test('device settings do not read wireless UCI or radio helpers when Wi-Fi files are absent', async () => {
  const { env, calls } = devicesEnv({ wifiRoute: false });
  const source = fs.readFileSync(path.join(resources, 'view/cortex/devices.js'), 'utf8');
  const view = viewModule(source, env);
  await view.load();
  assert.equal(view.wifiRoute, false);
  const box = view.settings();
  await tick(); await tick();
  assert.equal(calls.uciLoad.includes('wireless'), false);
  assert.equal(calls.loadOpt.includes('wireless'), false);
  assert.equal(calls.setRadios, 0);
  assert.equal(box.textContent.includes('Radios'), false);
});

function chanaiEnv({ wifiRoute = false } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/wifi/chanai');
  const L = { url: s => '/' + s, resolveDefault: (p, f) => Promise.resolve(p).catch(() => f) };
  const chanai = {
    fmt: { ago: s => s, when: s => s, full: s => s, pct: s => String(s), dbm: s => String(s), score: s => String(s), sentence: s => String(s) },
    BAND: {}, CHAN_REASON: {},
    status: async () => null, history: async () => [], settings: async () => ({}),
    caps: () => null, radio: () => null,
  };
  const set = {
    useStyles: async () => {}, canWrite: async () => true, radios: async () => [],
    box: (title, icon, body) => E('section', {}, [E('div', { class: 'u-sbox-h' }, [E('span', {}, [title])]), ...body]),
    table: () => E('div'), info: text => E('p', {}, [text]),
    chip: (text, cls, attrs) => E('span', attrs || {}, [text]),
  };
  const data = { loadCss: async () => {}, poll() {}, bandOf: () => '2g' };
  const uci = { load: async () => {}, sections: () => [] };
  const cui = { cap: () => E('div'), dot: () => E('span') };
  const dom = { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) };
  const ui = { menu: { load: async () => menuTree({ wifi: wifiRoute }) }, showModal() {}, hideModal() {} };
  const env = {
    view: { extend: o => o }, dom, ui, uci, data, cui, set, chanai,
    rpc: { declare: () => async () => ({}) }, _: s => s, L, E, window, document,
    location: { search: '', hash: '', href: window.location.href },
  };
  return { env };
}

test('Channel AI hides the Channel Plan link when the Wi-Fi route is absent', async () => {
  const absent = chanaiEnv({ wifiRoute: false });
  const source = fs.readFileSync(path.join(resources, 'view/cortex/set/chanai.js'), 'utf8');
  const view = viewModule(source, absent.env);
  await view.load();
  assert.equal(view.wifiRoute, false);
  view.rinfo = {};
  view.sel = 'radio0';
  const radio = { name: 'radio0', channels: [{ channel: 36, usable: true, freq: 5180 }], width: 80, running: true, up: true, channel: 36 };
  const box = view.chanBox(radio, '5g', false);
  assert.equal(box.querySelector('a[href^="/admin/wifi"]'), null);

  const present = chanaiEnv({ wifiRoute: true });
  const view2 = viewModule(source, present.env);
  await view2.load();
  assert.equal(view2.wifiRoute, true);
  view2.rinfo = {};
  view2.sel = 'radio0';
  const box2 = view2.chanBox(radio, '5g', false);
  assert.ok(box2.querySelector('a[href^="/admin/wifi"]'));
});

test('old WiFi addresses redirect to the sidebar routes', () => {
  const wifi = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/view/cortex/set/wifi.js'), 'utf8');
  const chanai = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/view/cortex/set/chanai.js'), 'utf8');
  assert.match(wifi, /replaceState\([^\n]*location\.pathname\.replace\('\/admin\/settings\/wifi', '\/admin\/wifi'\)[^\n]*location\.hash/);
  assert.match(chanai, /replaceState\([^\n]*location\.pathname\.replace\('\/admin\/settings\/wifi\/chanai', '\/admin\/wifi\/chanai'\)[^\n]*location\.hash/);
});

