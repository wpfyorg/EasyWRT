// NODE_PATH=.work/tests/node_modules node --test tests/speedtest-optional.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const dashboardSource = fs.readFileSync(path.join(resources, 'view/cortex/dashboard.js'), 'utf8');
const internetSource = fs.readFileSync(path.join(resources, 'view/cortex/set/internet.js'), 'utf8');

const tick = () => new Promise(resolve => setImmediate(resolve));

function format(...args) {
  return this.replace(/%[sd]/g, () => args.shift());
}
String.prototype.format ||= format;

function makeDom() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/internet' });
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

function viewModule(source, env) {
  return Function(...Object.keys(env), source)(...Object.values(env));
}

function baseRpc(calls = []) {
  return {
    declare: ({ object, method }) => {
      calls.push([object, method]);
      if (object === 'easywrt' && method === 'health') return async () => ({});
      if (object === 'cortex.speedtest') return async (...args) => {
        calls.push([`call:${object}`, method, ...args]);
        return method === 'history' ? [] : {};
      };
      return async () => null;
    }
  };
}

function speedtestModule(record = {}) {
  record.widget = 0;
  record.settings = 0;
  return {
    widget(o) {
      record.widget++;
      record.onMode = o.onMode;
      return {
        values: null, info: null, node: null,
        load() { record.loaded = (record.loaded || 0) + 1; }
      };
    },
    schedule: async () => { record.schedule = (record.schedule || 0) + 1; return { enabled: true, interval: 'daily' }; },
    history: async (n) => { record.history = (record.history || 0) + 1; record.limit = n; return [{ time: 100, down: 50, up: 10 }]; },
    settings(set, sched, hist) {
      record.settings++;
      record.hist = hist;
      return E('div', { id: 'mock-speed-settings' });
    }
  };
}

function loader(present, record = {}, modules = {}) {
  record.required = [];
  return {
    require(name) {
      record.required.push(name);
      if (Object.prototype.hasOwnProperty.call(modules, name)) return Promise.resolve(modules[name]);
      return present ? Promise.resolve(speedtestModule(record)) : Promise.reject(new Error(`HTTP error 404 while loading class file "${name}"`));
    },
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    url: s => '/' + s,
    toArray: v => v ?? [],
    env: {}
  };
}

async function loadDashboard(opts = {}) {
  const { present, record = {}, snap: extraSnap = {}, radio: radioMock, modules = {}, L: loaderOverride, render = true } = opts;
  const hasLoader = Object.prototype.hasOwnProperty.call(opts, 'L');
  const { window, document, E } = makeDom();
  const calls = [];
  const snap = {
    board: { hostname: 'Gateway', model: 'Test', release: { distribution: 'OpenWrt', version: '25.12.6', revision: 'r1' } },
    info: { uptime: 100 }, clients: [], radios: [], ports: [], wans: [], ifaces: [], wifaces: [],
    uplink: null, lan: { device: 'br-lan' }, netcfg: {}, ...extraSnap
  };
  const element = () => E('div');
  const chart = {
    RANGES: {},
    create: () => ({ tip: element(), legend: element(), node: element(), update() {}, hide() {} }),
    spark() {}, sparkScroll() {}, rrd: async () => null, labels: () => []
  };
  const latency = {
    GOOD: 50,
    status: async () => ({ targets: [] }),
    widget: () => ({ node: element(), bar: element(), load() {}, history: async () => null })
  };
  const env = {
    view: { extend: obj => obj },
    rpc: baseRpc(calls),
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    _: s => s,
    E, window, document,
    L: hasLoader ? loaderOverride : loader(present, record, modules),
    uci: { get_first: () => null, sections: () => [] },
    data: {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
      loadOpt: async () => [], useStyles: async () => {}, load: async () => snap, loadCss: async () => {},
      isp: async () => null, poll() {}, info: async () => snap.info,
      netLabel: s => s, fmtDuration: String, fmtRate: String, fmtMs: String, fmtBytes: String,
      fmtMbit: String, DATETIME: {}, BAND: {}, svgEl: () => element(), icon: () => element(),
      isLinkLocal: () => false, isULA: () => false
    },
    cui: {
      store: () => null, icon: () => element(), glyph: () => element(), kv: rows => E('div', {}, rows.map(([k, v]) => E('div', {}, [k, v]))),
      cap: () => element(), Panel: function () { this.open = () => {}; }
    },
    chart,
    latency,
    dashw: {
      period: () => null, tooltip: () => '', box: (t, body) => E('section', {}, body),
      draw() {}, customize() {}
    },
    dnsActivity: { snapshot: async () => null },
    storage: { prompt() {} },
    accesspoints: { snapshot: async () => null },
    chanai: { status: async () => null, radio: () => null, w160Ok: () => true, dfsOk: () => true },
    radio: radioMock || { widthOf: () => 80 },
    nlbw: { periods: async () => ({}), names: async () => ({}), run: async () => ({ columns: [], data: [] }) }
  };
  const view = viewModule(dashboardSource, env);
  const loaded = await view.load();
  if (!render) return { view, root: null, loaded, record, calls, env };
  const root = view.render(loaded);
  await tick(); await tick();
  return { view, root, record, calls, env };
}

function internetEnv(opts = {}) {
  const { present, record = {}, hash = '', speed = null, L: loaderOverride } = opts;
  const hasLoader = Object.prototype.hasOwnProperty.call(opts, 'L');
  const { window, document, E } = makeDom();
  const calls = [];
  const element = () => E('div');
  const snap = {
    board: { hostname: 'Gateway' }, uplink: { iface: { interface: 'wan' } }, ports: [],
    wans: [], ifaces: [], netcfg: {}, wifaces: []
  };
  const set = {
    PROTO_LABEL: { dhcp: 'DHCP', pppoe: 'PPPoE' }, EDITABLE_PROTO: ['dhcp', 'pppoe'],
    loadOpt: async names => names,
    useStyles: async () => {},
    quiet: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    ifaces: async () => [{ interface: 'wan', up: true, device: 'eth0', l3_device: 'eth0', 'ipv4-address': [] }],
    ports: async () => [],
    status: (up, label) => E('span', {}, [label || '']),
    box: (title, icon, body, actions, cls) => E('section', { 'class': cls || '' }, [E('h3', {}, [title || '']), body, actions || '']),
    table: () => E('table'),
    info: text => E('div', { 'class': 'info' }, [text]),
    links: rows => E('div', {}, rows.map(([t]) => E('a', {}, [t]))),
    editor: () => element(),
    Form: function () { this.node = element(); }
  };
  const chart = { rrd: async () => null };
  const latency = { status: async () => null, settings: () => element() };
  const env = {
    view: { extend: obj => obj },
    rpc: baseRpc(calls),
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    _: s => s,
    E, window, document,
    location: { hash, pathname: '/cgi-bin/luci/admin/settings/internet' },
    history: { replaceState() {} },
    requestAnimationFrame: fn => fn(),
    L: hasLoader ? loaderOverride : loader(present, record),
    uci: { load: async () => {}, sections: () => [] },
    data: {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
      load: async () => snap, isp: async () => null, icon: () => element(),
      netLabel: s => s, linkSpeed: s => String(s), fmtDuration: String,
      fmtMbit: v => `${(+v).toFixed(1)} Mbit/s`,
      fmtBytes: String, fmtMs: String, BAND: {}, isLinkLocal: () => false,
      rrdPath: (host, dev) => `/rrd/${host}/${dev}`
    },
    set,
    vui: { wanGuard: () => null },
    wan: {
      wanZone: () => '', wans: () => [{ '.name': 'wan', proto: 'dhcp', device: 'eth0' }],
      bridge: () => ({ ports: [] }), baseDev: d => String(d || '').split('.')[0], downWhy: () => null
    },
    wanform: { load: async () => {}, build: () => ({ form: element(), before: null }), portLabel: d => d },
    latency,
    chart,
    wifiwan: { uplink: () => null, radios: () => [], isUplink: () => false },
    wwui: { clashBoxes: () => [], noRadios: () => element() },
    repeater: { find: () => null },
    rpui: { pending: () => '' },
    chanai: { status: async () => null },
    cui: { drawer: () => {} },
    ui: { changes: { init() {} } }
  };
  if (speed) env.L.require = name => {
    record.required = record.required || [];
    record.required.push(name);
    return Promise.resolve(speed);
  };
  return { env, calls, element, record };
}

async function loadInternet(opts = {}) {
  const { env, calls, record } = internetEnv(opts);
  const view = viewModule(internetSource, env);
  const loaded = await view.load();
  if (opts.render === false) return { view, root: null, loaded, env, calls, record, E: env.E };
  const root = view.render(loaded);
  await tick();
  return { view, root, env, calls, record, E: env.E };
}

test('dashboard and Internet views have no top-level Speed Test import', () => {
  for (const source of [dashboardSource, internetSource])
    assert.doesNotMatch(source, /^'require cortex\.speedtest\b/m);
  assert.match(dashboardSource, /L\.require\('cortex\.speedtest'\)/);
  assert.match(internetSource, /L\.require\('cortex\.speedtest'\)/);
});

test('dashboard renders without the Speed Test helper and skips its RPC calls', async () => {
  const { view, root, record, calls } = await loadDashboard({ present: false });
  assert.ok(record.required.includes('cortex.speedtest'));
  assert.equal(view.speed, null);
  assert.equal(record.widget, undefined);
  assert.equal(record.schedule, undefined);
  assert.equal(record.history, undefined);
  assert.ok(root.classList.contains('u-dash'));
  assert.equal(root.querySelector('.u-st'), null);
  assert.deepEqual(calls.filter(([object]) => object === 'cortex.speedtest'), []);
  assert.equal(root.textContent.includes('Speed Test'), false);
});

test('dashboard keeps the Speed Test widget when the helper is present', async () => {
  const record = {};
  const { view, record: rec, calls } = await loadDashboard({ present: true, record });
  assert.ok(rec.required.includes('cortex.speedtest'));
  assert.ok(view.speed);
  assert.equal(rec.widget, 1);
  assert.equal(rec.loaded, 1);
  assert.deepEqual(calls.filter(([object]) => object === 'cortex.speedtest'), []);
});

test('Internet settings render without the helper, skip schedule/history and drop stale speed-test copy', async () => {
  const { view, root, record, calls } = await loadInternet({ present: false, hash: '#speedtest' });
  assert.ok(record.required.includes('cortex.speedtest'));
  assert.equal(view.speedtest, null);
  assert.equal(view.sched, null);
  assert.deepEqual(view.hist, []);
  assert.equal(record.schedule, undefined);
  assert.equal(record.history, undefined);
  assert.equal(root.querySelector('#u-speedtest'), null);
  assert.equal(root.querySelector('.u-it-adv').hidden, true);
  assert.equal(root.textContent.includes('Speed Test'), false);
  assert.deepEqual(calls.filter(([object]) => object === 'cortex.speedtest'), []);
});

test('Internet settings keep schedule and history when the helper is present', async () => {
  const record = {};
  const E = makeDom().E;
  const speed = {
    schedule: async () => { record.schedule = (record.schedule || 0) + 1; return { enabled: true, interval: 'daily', choices: {} }; },
    history: async (n) => { record.history = (record.history || 0) + 1; record.limit = n; return [{ time: 100, down: 50, up: 10 }]; },
    settings: (set, sched, hist) => { record.settings = (record.settings || 0) + 1; record.hist = hist; return E('div', { id: 'mock-speed-settings' }); }
  };
  const { view, root } = await loadInternet({ present: true, record, speed });
  assert.ok(view.speedtest);
  assert.equal(record.schedule, 1);
  assert.equal(record.history, 1);
  assert.equal(record.limit, 20);
  assert.equal(record.settings, 1);
  assert.deepEqual(record.hist, [{ time: 100, down: 50, up: 10 }]);
  assert.ok(root.querySelector('#u-speedtest'));
  assert.ok(root.querySelector('#mock-speed-settings'));
  assert.match(root.textContent, /Automatic speed tests are on/);
});

test('Internet manual SQM rates and peak fallback survive without Speed Test', async () => {
  const record = {};
  const { view, env } = await loadInternet({ present: false, record });
  view.snap = { board: { hostname: 'Gateway' }, uplink: { iface: { interface: 'wan' } } };
  view.live = { wan: { up: true, device: 'eth0', l3_device: 'eth0' } };
  view.hist = [];
  let queue = [{ enabled: '1', interface: 'eth0', download: '2000', upload: '1000' }];
  env.uci.sections = () => queue;
  env.chart.rrd = async () => ({ cols: [[125000], [62500]] });
  const cell = view.peakUtil({ '.name': 'wan' });
  await tick();
  assert.equal(cell.textContent, '50% / 50%');
  assert.match(cell.dataset.tip, /Smart Queues rates/);

  queue = [];
  env.chart.rrd = async () => ({ cols: [[125000], [62500]] });
  const fallback = view.peakUtil({ '.name': 'wan' });
  await tick();
  assert.equal(fallback.textContent, '1.0 Mbit/s / 0.5 Mbit/s');
  assert.doesNotMatch(fallback.dataset.tip, /Run a speed test/);
  assert.match(fallback.dataset.tip, /Set Smart Queues rates/);

  const withSpeed = await loadInternet({ present: true, speed: {
    schedule: async () => ({ enabled: false }), history: async () => [], settings: () => makeDom().E('div')
  }});
  withSpeed.view.snap = view.snap;
  withSpeed.view.live = view.live;
  withSpeed.view.hist = [];
  withSpeed.env.uci.sections = () => [];
  withSpeed.env.chart.rrd = async () => ({ cols: [[125000], [62500]] });
  const tip = withSpeed.view.peakUtil({ '.name': 'wan' });
  await tick();
  assert.match(tip.dataset.tip, /Run a speed test/);
});

test('Internet passes only the newest speed result from the edited WAN to wanform', async () => {
  const record = {};
  let captured = null;
  const { view, env } = await loadInternet({ present: false, record });
  env.wanform.build = (s, ctx) => { captured = ctx; return { form: env.E('div'), before: null }; };
  view.hist = [];
  view.edit({ '.name': 'wan', proto: 'dhcp', device: 'eth0' });
  assert.equal(captured.speed, undefined);

  const withSpeed = await loadInternet({ present: true, speed: {
    schedule: async () => ({ enabled: false }),
    history: async () => [{ time: 10, down: 20, up: 5 }, { time: 30, down: 90, up: 30 }, { time: 20, down: 40, up: 10 }],
    settings: () => env.E('div')
  }});
  withSpeed.env.wanform.build = (s, ctx) => { captured = ctx; return { form: withSpeed.env.E('div'), before: null }; };
  withSpeed.view.hist = [
    { time: 40, down: 150, up: 40 }, { time: 30, down: 90, up: 30, iface: 'eth1' },
    { time: 20, down: 40, up: 10, iface: 'eth0' }, { time: 10, down: 20, up: 5, iface: 'eth0' }
  ];
  withSpeed.view.edit({ '.name': 'wan', proto: 'dhcp', device: 'eth0' });
  assert.deepEqual(captured.speed, { time: 20, down: 40, up: 10, iface: 'eth0' });
  withSpeed.view.edit({ '.name': 'wan', proto: 'pppoe', device: 'eth0' });
  assert.equal(captured.speed, undefined);
});

test('Speed Test helper is ignored when the loader or its require is absent or null', async () => {
  for (const L of [null, undefined]) {
    const dash = await loadDashboard({ present: false, L, snap: {}, render: false });
    assert.equal(dash.env.L, L);
    assert.equal(dash.loaded.at(-1), null);
    assert.deepEqual(dash.calls.filter(([object]) => object === 'cortex.speedtest'), []);

    const net = await loadInternet({ present: false, L, render: false });
    assert.equal(net.env.L, L);
    assert.equal(net.loaded.at(-1), null);
    assert.equal(net.record.schedule, undefined);
    assert.equal(net.record.history, undefined);
    assert.deepEqual(net.calls.filter(([object]) => object === 'cortex.speedtest'), []);
  }
  const dashRecord = {}, netRecord = {};
  const dashL = loader(false, dashRecord); dashL.require = null;
  const netL = loader(false, netRecord); netL.require = null;
  const dash = await loadDashboard({ present: false, L: dashL });
  assert.equal(dash.view.speed, null);
  const net = await loadInternet({ present: false, L: netL });
  assert.equal(net.view.speedtest, null);
  assert.equal(net.view.sched, null);
  assert.deepEqual(dash.calls.filter(([object]) => object === 'cortex.speedtest'), []);
  assert.deepEqual(net.calls.filter(([object]) => object === 'cortex.speedtest'), []);
});

test('Dashboard ignores malformed Speed Test exports and a synchronous loader error', async () => {
  const cases = [
    { make: () => null, widgetCalls: undefined },
    { make: () => ({}), widgetCalls: undefined },
    { make: () => ({ widget: 'nope' }), widgetCalls: undefined },
    { make: (record) => ({ widget: () => { record.widget = (record.widget || 0) + 1; return null; } }), widgetCalls: 1 }
  ];
  for (const { make, widgetCalls } of cases) {
    const record = {};
    const mod = make(record);
    const L = loader(false, record);
    L.require = name => name === 'cortex.speedtest' ? Promise.resolve(mod) : Promise.reject(new Error('missing'));
    const { view, root, calls } = await loadDashboard({ present: false, L, record });
    assert.equal(view.speed, null);
    assert.equal(record.widget, widgetCalls);
    assert.ok(root.classList.contains('u-dash'));
    assert.deepEqual(calls.filter(([object]) => object === 'cortex.speedtest'), []);
  }
  const throwing = loader(false, {});
  throwing.require = () => { throw new Error('loader failure'); };
  const { view, calls } = await loadDashboard({ present: false, L: throwing });
  assert.equal(view.speed, null);
  assert.deepEqual(calls.filter(([object]) => object === 'cortex.speedtest'), []);
});

test('Internet ignores malformed Speed Test exports before any schedule or history call', async () => {
  const cases = [
    () => null,
    () => ({}),
    (record) => ({ schedule: async () => { record.schedule = (record.schedule || 0) + 1; return {}; } }),
    (record) => ({
      schedule: async () => { record.schedule = (record.schedule || 0) + 1; return {}; },
      history: async (n) => { record.history = (record.history || 0) + 1; record.limit = n; return []; },
      settings: null
    })
  ];
  for (const make of cases) {
    const record = {};
    const mod = make(record);
    const L = loader(false, record);
    L.require = name => name === 'cortex.speedtest' ? Promise.resolve(mod) : Promise.reject(new Error('missing'));
    const { view, root, calls } = await loadInternet({ present: false, L, record, hash: '#speedtest' });
    assert.equal(view.speedtest, null);
    assert.equal(view.sched, null);
    assert.equal(record.schedule, undefined);
    assert.equal(record.history, undefined);
    assert.equal(root.querySelector('#u-speedtest'), null);
    assert.equal(root.querySelector('.u-it-adv').hidden, true);
    assert.deepEqual(calls.filter(([object]) => object === 'cortex.speedtest'), []);
  }
  const throwing = loader(false, {});
  throwing.require = () => { throw new Error('loader failure'); };
  const { view, record, calls } = await loadInternet({ present: false, L: throwing });
  assert.equal(view.speedtest, null);
  assert.equal(record.schedule, undefined);
  assert.equal(record.history, undefined);
  assert.deepEqual(calls.filter(([object]) => object === 'cortex.speedtest'), []);
});

test('Dashboard only marks 160 MHz and DFS unsupported when the radio data proves it', async () => {
  const radio = {
    widthOf: h => (/(\d+)$/.exec(h || '') || [])[1],
    radioStatus: (st, name) => {
      const r = (st?.radios || []).find(x => x.name === name);
      return r ? { ...r, running: !!st.enabled && !!st.running } : null;
    },
    dfsState: r => !r || !r.running || !r.dfs || typeof r.dfs.available !== 'boolean' ? null : r.dfs.available,
    w160State: r => !r || !r.running || !r.width160 || typeof r.width160.available !== 'boolean' ? null : r.width160.available
  };
  const snap = { radios: [{ name: 'radio0', band: '5 GHz', htmode: 'VHT80', disabled: false }] };

  const unknown = await loadDashboard({ present: false, snap, radio });
  const unknown160 = [...unknown.root.querySelectorAll('.u-wspeed-w')].find(n => n.textContent === '160');
  const unknownDfs = unknown.root.querySelector('.u-wspeed-w.dfs');
  assert.ok(unknown160 && !unknown160.classList.contains('na'));
  assert.equal(unknown160.getAttribute('data-tip'), null);
  assert.ok(unknownDfs && !unknownDfs.classList.contains('na'));
  assert.equal(unknownDfs.getAttribute('data-tip'), null);

  const proven = await loadDashboard({
    present: false, snap, radio,
    modules: { 'cortex.chanai': { status: async () => ({
      enabled: true, running: true,
      radios: [{ name: 'radio0', width160: { available: false }, dfs: { available: false } }]
    }) } }
  });
  const proven160 = [...proven.root.querySelectorAll('.u-wspeed-w')].find(n => n.textContent === '160');
  const provenDfs = proven.root.querySelector('.u-wspeed-w.dfs');
  assert.ok(proven160.classList.contains('na'));
  assert.match(proven160.getAttribute('data-tip'), /not available/);
  assert.ok(provenDfs.classList.contains('na'));
  assert.match(provenDfs.getAttribute('data-tip'), /not available/);
});
