// NODE_PATH=.work/tests/node_modules node --test tests/hardware-r25.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const read = (rel) => fs.readFileSync(path.join(resources, rel), 'utf8');
const tick = async () => { for (let i = 0; i < 6; i++) await new Promise(setImmediate); };

if (!String.prototype.format)
  String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

function makeDom(url = 'https://router.test/admin/ports') {
  const dom = new JSDOM('<!doctype html><body></body>', { url });
  const { window } = dom;
  const { document } = window;
  window.String.prototype.format = String.prototype.format;
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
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
  const svgEl = (tag, attrs) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
    return el;
  };
  return { window, document, E, content, svgEl };
}

function dataMock(svgEl) {
  return {
    svgEl,
    loadCss: async () => {},
    useStyles: async () => {},
    icon: () => svgEl('svg'),
    linkSpeed: (n) => n >= 1000 ? `${n / 1000} GbE` : `${n} Mbps`,
    fmtBytes: (n) => {
      n = +n || 0; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
      while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
      return `${n >= 100 || i == 0 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
    },
    fmtRate: (n) => {
      n = +n || 0; const u = ['bps', 'Kbps', 'Mbps', 'Gbps']; let i = 0;
      while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
      return `${n >= 100 || i == 0 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
    },
    ago: () => 'just now',
    fmtDuration: String,
    rrdPath: (h, d) => `/rrd/${h}/${d}`,
    devStatus: async () => null
  };
}

function loadHardwareModule(env, callHardware, callStorage, callProcesses = async () => null) {
  const source = read('cortex/hardware.js');
  const rpc = {
    declare: ({ method }) => method === 'hardware' ? callHardware : method === 'processes' ? callProcesses : callStorage
  };
  const baseclass = { extend: (o) => o };
  const names = ['baseclass', 'rpc', 'data', 'E', '_', 'L', 'window', 'document'];
  const values = [baseclass, rpc, env.data, env.E, env._, env.L, env.window, env.document];
  return Function(...names, source)(...values);
}

function makeTable(E, content) {
  return class Table {
    constructor(cols, opts = {}) {
      this.cols = cols; this.opts = opts; this.rows = [];
      this.node = E('div', { class: 'u-tbl-wrap' }); this.foot = E('div');
      this.status = E('div');
    }
    update(rows, filtered = false) {
      this.rows = rows; this.filtered = filtered;
      content(this.node, rows.length ? E('table', {}, [E('tbody', {}, rows.map(r => E('tr', {}, [
        E('td', {}, [r.label || r.device || ''])
      ])))]) : E('div', {}, ['No ports']));
    }
    customize() {}
    select(k) { this.selected = k; }
  };
}

function makePanel(E, content) {
  return class Panel {
    constructor(opts = {}) { this.opts = opts; this.node = E('aside'); this.isOpen = false; this.tabs = []; this.active = null; }
    open(title, tabs, active) {
      this.title = title; this.tabs = tabs; this.active = active || tabs[0]?.id; this.isOpen = true;
      content(this.node, E('div', {}, tabs.map(t => E('div', { 'data-tab': t.id }, [typeof t.render === 'function' ? t.render() : '']))));
    }
    draw() { if (this.isOpen) this.open(this.title, this.tabs, this.active); }
    close() { if (!this.isOpen) return; this.isOpen = false; this.opts.onclose?.(); }
  };
}

function makeCui(env) {
  const { E, content, window, document } = env;
  return {
    store: () => null,
    svgEl: env.svgEl,
    icon: () => env.svgEl('svg'),
    client: (c) => E('span', {}, [c.display || c.mac]),
    Table: makeTable(E, content),
    Panel: makePanel(E, content),
    side: (items) => E('div', { class: 'u-side-inline' }, items),
    links: (items) => E('div', {}, items.filter(Boolean).map(([label]) => E('button', {}, [label]))),
    toggle: (label) => E('label', {}, [label]),
    search: () => E('div', {}, [E('input')]),
    group: (id, title, children) => E('div', { 'data-group': id }, [title, ...children]),
    check: (label, count) => E('label', {}, [E('input', { type: 'checkbox' }), label, String(count)]),
    section: (title, body) => E('section', {}, [title, body]),
    note: (text) => E('p', {}, [text]),
    kv: (rows) => rows.map(([k, v]) => E('div', {}, [k, v])),
    card: (children) => E('div', {}, children),
    ident: () => E('div')
  };
}

function routeTree() {
  return { children: { admin: { children: {
    topology: { satisfied: true },
    timeline: { satisfied: true },
    settings: { children: {
      accesspoints: { satisfied: true },
      storage: { satisfied: true },
      wifi: { satisfied: true, children: { chanai: { satisfied: true } } }
    } }
  } } } };
}

async function mount(opts = {}) {
  const dom = makeDom(opts.url);
  const { window, document, E, content, svgEl } = dom;
  const env = { window, document, E, content, svgEl, _: (s) => s };
  const L = {
    env: { resource: '/luci-static/resources/', resource_version: 'test' },
    url: (...parts) => '/cgi-bin/luci/' + parts.join('/'),
    resource: (p) => '/luci-static/resources/' + p,
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [v],
    required: [],
    async require(name) {
      this.required.push(name);
      if (name === 'cortex.hardware') return hwModule;
      if (name === 'cortex.accesspoints') return apModule;
      throw new Error('missing ' + name);
    }
  };
  env.L = L;
  const data = dataMock(svgEl);
  let hw = opts.hardware === undefined ? null : opts.hardware;
  let storage = opts.storage === undefined ? null : opts.storage;
  let snap = opts.snap;
  let processes = opts.processes === undefined ? null : opts.processes;
  const procCalls = [];
  const hwCalls = [];
  const storageCalls = [];
  let loadCalls = 0;
  const hwMod = loadHardwareModule({ ...env, data },
    async () => { hwCalls.push(1); if (opts.hardwareDenied) throw new Error('Access denied'); return hw; },
    async () => { storageCalls.push(1); if (opts.storageDenied) throw new Error('Access denied'); return storage; },
    async () => { procCalls.push(1); if (opts.processesDenied) throw new Error('Access denied'); return processes; });
  let hwModule = opts.missingHardware ? null : hwMod;
  const apModule = opts.apSnapshot ? { snapshot: async () => opts.apSnapshot } : null;
  const pollers = [];
  data.load = async () => { loadCalls++; return snap; };
  data.poll = (fn) => { pollers.push(fn); };
  const cui = makeCui({ ...env, svgEl });
  const chart = { card: () => { const el = E('div', {}, ['Throughput']); el.resume = () => {}; return el; }, rrd: async () => null };
  const vui = { fromSnap: () => ({ bridge: { ports: [] } }), summary: () => null, portForm: () => E('div', {}, ['Port Manager']) };
  const ui = { menu: { load: async () => routeTree() } };
  const viewEnv = {
    view: { extend: o => o },
    ui,
    dom: { content },
    data, cui, chart, vui, L, E, _: env._, window, document,
    location: window.location, history: window.history
  };
  const view = Function(...Object.keys(viewEnv), read('view/cortex/ports.js'))(...Object.values(viewEnv));
  const loaded = await view.load();
  const root = view.render(loaded);
  document.body.append(root);
  await tick();
  return {
    view, root, document, window, pollers, hwCalls, storageCalls, procCalls, data,
    get loadCalls() { return loadCalls; },
    setHardware(next) { hw = next; },
    setStorage(next) { storage = next; },
    setSnap(next) { snap = next; },
    setProcesses(next) { processes = next; },
    async poll() { for (const fn of pollers) await fn(); await tick(); }
  };
}

function localSnap(overrides = {}) {
  const base = {
    board: { hostname: 'Gateway', model: 'Test Router', board_name: 'test,router',
      release: { distribution: 'OpenWrt', version: '25.12.6', description: 'OpenWrt 25.12.6' } },
    info: { uptime: 100, memory: { total: 1000, available: 400 } },
    ports: [
      { device: 'lan1', label: 'LAN 1', role: 'lan', up: true, speed: 1000, duplex: 'full',
        stats: { tx_bytes: 1000, rx_bytes: 2000, tx_errors: 0, rx_errors: 1, tx_dropped: 0, rx_dropped: 0 },
        clients: [{ mac: '02:AA:BB:CC:DD:EF', display: 'Garage' }] },
      { device: 'lan2', label: 'LAN 2', role: 'lan', up: false, speed: null, duplex: null,
        stats: { tx_bytes: 0, rx_bytes: 0, tx_errors: 0, rx_errors: 0, tx_dropped: 0, rx_dropped: 0 }, clients: [] }
    ],
    radios: [], wifaces: [], clients: [], devices: {}, netcfg: {},
    aps: [{ id: 'ap1', name: 'Garage', online: true, pending: false, mac: '02:AA:BB:CC:DD:EE',
      uplink: { confirmed: true, kind: 'ethernet', device: 'lan1', peer: '02:AA:BB:CC:DD:EF' } }]
  };
  return { ...base, ...overrides };
}

function localHardware(overrides = {}) {
  return {
    model: 'JioRouter AX6000', cpu: 'MediaTek MT7986', temperature: 52,
    memoryUsed: 289 * 1048576, memoryTotal: 484 * 1048576, overlayFree: 55 * 1048576,
    release: 'OpenWrt 25.12.7', kernel: '6.12.122',
    radios: [
      { device: 'phy0-ap0', band: '2.4 GHz', channel: 11, width: 20, noise: -92, busy: 27, clients: 4 },
      { device: 'phy1-ap0', band: '5 GHz', channel: 149, width: 80, noise: -96, busy: 18, clients: 8 }
    ],
    mesh: [{ device: 'mesh0', peer: '02:AA:BB:CC:DD:EE', signal: -62 }],
    crc: { lan1: 3 },
    ...overrides
  };
}

function storageStatus() {
  return {
    mode: 'uuid-1', choices: { 'uuid-1': '/tmp/easywrt-log-drive/volume' },
    volumes: [{ name: 'sda1', kind: 'ext4', bytes: 57e9, id: 'uuid-1', mounted: true }],
    saved: 1700000000, attached: true
  };
}

test('Hardware overview renders sockets, specs, trend, radios, connections and USB from snapshots', async () => {
  const ctx = await mount({
    snap: localSnap(),
    hardware: localHardware(),
    storage: storageStatus(),
    apSnapshot: { aps: localSnap().aps }
  });
  const { view, root, document } = ctx;
  assert.match(root.textContent, /Hardware/);
  assert.match(root.textContent, /Main/);
  assert.match(root.textContent, /Garage/);
  assert.match(root.textContent, /JioRouter AX6000/);
  assert.match(root.textContent, /52 °C/);
  assert.match(root.textContent, /MediaTek MT7986/);
  assert.match(root.textContent, /303 MB of 508 MB/);
  assert.match(root.textContent, /57\.7 MB/);
  assert.match(root.textContent, /25\.12\.7/);
  assert.match(root.textContent, /6\.12\.122/);
  assert.match(root.textContent, /2\.4 GHz/);
  assert.match(root.textContent, /27%/);
  assert.match(root.textContent, /−92 dBm/);
  assert.match(root.textContent, /sda1/);
  assert.equal(root.querySelector('.u-tl'), null, 'embedded port timeline is gone');
  assert.equal(root.querySelector('.u-hw-sock.up') !== null, true);
  assert.match(root.textContent, /1 GbE, full duplex/);
  assert.match(root.textContent, /CRC errors/);
  assert.equal(root.querySelectorAll('.u-hw-sock').length, 2);
  assert.equal(root.querySelectorAll('.u-hw-jack .u-hw-led.link').length, 2, 'each jack has a link LED');
  assert.equal(root.querySelectorAll('.u-hw-jack .u-hw-led.act').length, 2, 'each jack has an activity LED');
  assert.equal(root.querySelector('.u-hw-jack.slow'), null, 'a 1 GbE link is not amber');
  assert.equal(view.timelineLink.getAttribute('href'), '/cgi-bin/luci/admin/timeline#port=lan1');
  assert.equal(view.selector.querySelectorAll('option').length, 2);
  assert.equal(ctx.hwCalls.length, 1);
  assert.equal(ctx.storageCalls.length, 1);
  assert.equal(document.body.classList.contains('u-hw-overview'), true);

  // Selecting a socket updates the summary and timeline port link.
  view.selectedPort = 'lan1';
  root.querySelectorAll('.u-hw-sock')[1].click();
  await tick();
  assert.equal(view.selectedPort, 'lan2');
  assert.match(root.textContent, /LAN 2/);
  assert.match(root.textContent, /Not connected/);
  assert.equal(view.timelineLink.getAttribute('href'), '/cgi-bin/luci/admin/timeline#port=lan2');

  // All ports keeps the table and switches the events link to the port list.
  const all = [...root.querySelectorAll('button')].find(b => b.textContent === 'All ports');
  all.click();
  await tick();
  assert.equal(view.mode, 'ports');
  assert.equal(view.hwBox.hidden, true);
  assert.equal(view.allPortsBox.hidden, false);
  assert.equal(view.table.rows.length, 2);
  assert.equal(view.timelineLink.getAttribute('href'), '/cgi-bin/luci/admin/timeline#ports');
  assert.match(root.textContent, /1 of 2 connected/);
  const back = [...root.querySelectorAll('button')].find(b => b.textContent === 'Hardware overview');
  back.click();
  await tick();
  assert.equal(view.mode, 'overview');
  assert.equal(view.hwBox.hidden, false);
});

test('Hash navigation to a port tab keeps the requested tab after the old panel closes', async () => {
  const { view, window } = await mount({ snap: localSnap(), hardware: localHardware() });
  assert.equal(view.mode, 'overview');
  view.open('lan1');
  assert.equal(view.panel.active, 'settings');

  window.history.replaceState(null, '', '#ports&port=lan1&tab=overview');
  view.onHashChange();
  assert.equal(view.mode, 'ports');
  assert.equal(view.panel.isOpen, true);
  assert.equal(view.panel.active, 'overview');

  window.history.replaceState(null, '', '#ports&port=lan1');
  view.onHashChange();
  assert.equal(view.panel.isOpen, true);
  assert.equal(view.panel.active, 'settings');
});

test('port details keep settings, overview chart and VLAN form, and hashes still open them', async () => {
  const ctx = await mount({ url: 'https://router.test/admin/ports#port=lan1', snap: localSnap(), apSnapshot: { aps: localSnap().aps }, hardware: localHardware() });
  const { view, document } = ctx;
  assert.equal(view.panel.isOpen, true);
  assert.equal(view.panel.title, 'LAN 1');
  assert.deepEqual(view.panel.tabs.map(t => t.id), ['settings', 'overview']);
  assert.equal(view.panel.active, 'settings');
  const settings = view.panel.tabs[0].render();
  assert.match(settings[0].textContent, /Port Manager/);
  const overview = view.panel.tabs[1].render();
  assert.match(overview.map(n => n.textContent || '').join(' '), /Throughput/);
  assert.equal(ctx.window.location.hash, '#port=lan1');

  // Remote AP ports stay read only and use the AP hash format.
  ctx.view.scope = 'ap1';
  ctx.view.scopePorts();
  ctx.view.snap.aps[0].ports = [{ device: 'lan1', label: 'lan1', up: true, speed: 1000, duplex: 'full', rx_bytes: 14, tx_bytes: 7 }];
  ctx.view.scopePorts();
  ctx.view.open('lan1');
  assert.equal(ctx.window.location.hash, '#ap=ap1&port=lan1');
  assert.deepEqual(view.panel.tabs.map(t => t.id), ['overview']);
  assert.equal(view.rate(view.ports[0], 0), null);
});

test('AP hardware comes from report.hardware, and an older AP without it still renders', async () => {
  const apHardware = {
    model: 'AX3000', cpu: 'MediaTek MT7981', temperature: 48,
    memoryUsed: 132 * 1048576, memoryTotal: 256 * 1048576, overlayFree: 76 * 1048576,
    release: '25.12.6', kernel: '6.12.122',
    radios: [{ device: 'phy0-ap0', band: '2.4 GHz', channel: 6, width: 20, noise: -90, busy: 12, clients: 3 }],
    mesh: [{ device: 'mesh0', peer: '02:AA:BB:CC:DD:EE', signal: -55 }], crc: { lan1: 0 }
  };
  const ap = {
    id: 'ap1', name: 'Garage', address: '192.168.1.5', board: 'AX3000', version: '25.12.6',
    online: true, pending: false, clients: [], hardware: apHardware,
    ports: [{ device: 'lan1', label: 'lan1', up: true, speed: 1000, duplex: 'full', rx_bytes: 14, tx_bytes: 7 }],
    uplink: { confirmed: true, kind: 'ethernet', device: 'lan1', peer: '02:AA:BB:CC:DD:EF' }
  };
  const meshAp = {
    id: 'ap2', name: 'Garage-2', online: true, pending: false, clients: [],
    hardware: { mesh: [{ device: 'mesh0', peer: '02:AA:BB:CC:DD:EE', signal: -55 }] },
    uplink: { confirmed: true, kind: 'mesh', device: 'mesh0', peer: '02:AA:BB:CC:DD:EE' }
  };
  const ctx = await mount({
    url: 'https://router.test/admin/ports#ap=ap1',
    snap: localSnap({ aps: [ap, meshAp] }),
    apSnapshot: { aps: [ap, meshAp] },
    hardware: localHardware()
  });
  assert.match(ctx.root.textContent, /48 °C/);
  assert.match(ctx.root.textContent, /MediaTek MT7981/);
  assert.match(ctx.root.textContent, /Read only/);
  assert.match(ctx.root.textContent, /Mesh · −55 dBm/);
  assert.equal(ctx.root.querySelector('.u-hw-usb'), null, 'no local USB card on an AP scope');

  const old = { ...ap, board: undefined, version: undefined, hardware: undefined, radios: [{ name: 'radio0', band: '2g', channel: 6, htmode: 'HT20', disabled: false, ssids: [] }] };
  const ctx2 = await mount({
    url: 'https://router.test/admin/ports#ap=ap1',
    snap: localSnap({ aps: [old] }),
    apSnapshot: { aps: [old] },
    hardware: localHardware()
  });
  assert.doesNotMatch(ctx2.root.textContent, /Test Router|25\.12\.6/);
  assert.match(ctx2.root.textContent, /Detailed hardware readings are not reported/);
  assert.match(ctx2.root.textContent, /2\.4 GHz/);
  assert.doesNotMatch(ctx2.root.textContent, /°C/);
});

test('Hardware tolerates denied or absent readings without inventing values', async () => {
  const ctx = await mount({
    snap: localSnap(),
    hardwareDenied: true,
    storageDenied: true
  });
  assert.equal(ctx.view.snap.hardware, null);
  assert.equal(ctx.view.snap.storage, null);
  assert.match(ctx.root.textContent, /Hardware/);
  assert.match(ctx.root.textContent, /LAN 1/);
  assert.doesNotMatch(ctx.root.textContent, /°C/);
  assert.equal(ctx.root.querySelector('.u-hw-usb'), null);
  assert.equal(ctx.hwCalls.length, 1);
  assert.equal(ctx.storageCalls.length, 1);
});

function freezeNow(start = 1000000) {
  const real = Date.now;
  let now = start;
  Date.now = () => now;
  return {
    advance(ms) { now += ms; },
    restore() { Date.now = real; }
  };
}

test('Local hardware and USB loads are throttled to 20s while ports refresh every 5s', async () => {
  const clock = freezeNow();
  try {
    const ctx = await mount({
      snap: localSnap(),
      hardware: localHardware({ temperature: 50 }),
      storage: storageStatus()
    });
    assert.equal(ctx.root.querySelectorAll('.u-hw-temp .u-hw-trendline').length, 1);
    assert.equal(ctx.hwCalls.length, 1);
    assert.equal(ctx.storageCalls.length, 1);
    assert.match(ctx.root.textContent, /50 °C/);
    assert.match(ctx.root.textContent, /sda1/);
    assert.match(ctx.root.textContent, /3/);
    assert.equal(ctx.loadCalls, 1);

    clock.advance(5000);
    ctx.setHardware(localHardware({ temperature: 55 }));
    ctx.setStorage({ ...storageStatus(), volumes: [{ ...storageStatus().volumes[0], name: 'sdb1' }] });
    const next = localSnap();
    next.ports[0].stats = { ...next.ports[0].stats, tx_bytes: 1000 + 1250000, rx_bytes: 2000 + 2500000 };
    ctx.setSnap(next);
    await ctx.poll();

    assert.equal(ctx.loadCalls, 2, 'port data still refreshes every 5s');
    assert.equal(ctx.hwCalls.length, 1, 'hardware RPC is throttled');
    assert.equal(ctx.storageCalls.length, 1, 'storage RPC is throttled');
    assert.equal(ctx.view.rates.lan1[0], 2000000, 'live port rates still update');
    assert.match(ctx.root.textContent, /50 °C/);
    assert.match(ctx.root.textContent, /sda1/);
    assert.match(ctx.root.textContent, /CRC errors/);

    clock.advance(15000);
    await ctx.poll();
    assert.equal(ctx.loadCalls, 3);
    assert.equal(ctx.hwCalls.length, 2);
    assert.equal(ctx.storageCalls.length, 2);
    assert.match(ctx.root.textContent, /55 °C/);
    assert.match(ctx.root.textContent, /sdb1/);
    assert.ok(ctx.root.querySelector('.u-hw-trendline polyline'));
    const samples = ctx.view.samples.get('');
    assert.ok(samples.length >= 2);
    assert.equal(samples[samples.length - 1].v, 55);
  } finally {
    clock.restore();
  }
});

test('Hash changes to another AP scope replace or close the port panel', async () => {
  const ap = (id, name, device, label) => ({
    id, name, online: true, pending: false, clients: [],
    ports: [{ device, label, up: true, speed: 1000, duplex: 'full', rx_bytes: 14, tx_bytes: 7 }]
  });
  const aps = [ ap('ap1', 'One', 'lan1', 'AP1 LAN'), ap('ap2', 'Two', 'lan2', 'AP2 LAN') ];
  const ctx = await mount({
    url: 'https://router.test/admin/ports#ap=ap1&port=lan1',
    snap: localSnap({ aps }),
    apSnapshot: { aps },
    hardware: localHardware()
  });
  assert.equal(ctx.view.panel.isOpen, true);
  assert.equal(ctx.view.panel.title, 'AP1 LAN');

  ctx.window.history.replaceState(null, '', '#ap=ap2&port=lan2');
  ctx.view.onHashChange();
  await tick();
  assert.equal(ctx.view.scope, 'ap2');
  assert.equal(ctx.view.panel.isOpen, true);
  assert.equal(ctx.view.panel.title, 'AP2 LAN');
  assert.deepEqual(ctx.view.panel.tabs.map(t => t.id), ['overview']);
  assert.equal(ctx.window.location.hash, '#ap=ap2&port=lan2');

  ctx.window.history.replaceState(null, '', '#ap=ap2');
  ctx.view.onHashChange();
  await tick();
  assert.equal(ctx.view.panel.isOpen, false);
});

test('Missing hardware module falls back to All ports without a dead overview action', async () => {
  const ctx = await mount({ snap: localSnap(), missingHardware: true });
  assert.equal(ctx.view.mode, 'ports');
  assert.equal(ctx.view.hwBox.hidden, true);
  assert.equal(ctx.view.allPortsBox.hidden, false);
  assert.equal(ctx.view.table.rows.length, 2);
  assert.equal([...ctx.root.querySelectorAll('button')].some(b => b.textContent === 'Hardware overview'), false);
  assert.match(ctx.root.textContent, /All ports/);
  assert.match(ctx.root.textContent, /LAN 1/);

  ctx.view.showOverview();
  assert.equal(ctx.view.mode, 'ports');
  assert.equal(ctx.view.allPortsBox.hidden, false);
});

test('Hardware styles keep socket labels visible and contain the all-ports table', () => {
  const css = read('cortex/hardware.css');
  const sock = css.match(/\.u-hw-sock\s*\{([^}]*)\}/);
  assert.ok(sock && /height:\s*auto/.test(sock[1]), 'socket height must not stay at the theme button height');
  assert.match(css, /\.u-hw-all\s+\.u-tbl-viewport\s*\{[^}]*max-width:\s*100%/);
  assert.match(css, /\.u-hw-all\s+\.u-tbl-viewport\s*\{[^}]*overflow-x:\s*auto/);
});

test('Main router connection prefers the active uplink over the WAN port fallback', () => {
  const dom = makeDom();
  const { window, document, E, svgEl } = dom;
  const env = { window, document, E, svgEl, _: (s) => s };
  const hw = loadHardwareModule({ ...env, data: dataMock(svgEl) }, async () => null, async () => null);
  const aps = [{ id: 'ap1', name: 'Garage', online: true, pending: false }];
  const ports = [
    { device: 'lan1', label: 'LAN 1', role: 'lan', up: true, speed: 1000 },
    { device: 'wan', label: 'WAN', role: 'wan', up: false, speed: null }
  ];
  const rows = (snap) => hw.connectionRows({ ap: aps[0], snap: { ...snap, aps } });

  assert.equal(rows({ ports, uplink: { kind: 'wifi', device: 'phy0-sta0', port: 'phy0-sta0' } })[0].detail, 'Wi-Fi');
  assert.equal(rows({ ports, uplink: { kind: 'wan', device: 'lan1', port: 'lan1' } })[0].detail, 'LAN 1 · 1 GbE');
  assert.equal(rows({ ports, uplink: { kind: 'wan', device: 'wan', port: 'wan' } })[0].detail, 'WAN');
  assert.equal(rows({ ports, uplink: null })[0].detail, 'WAN');
});

test('AP connections match Ethernet ports by AP MAC and mesh signals by uplink peer', () => {
  const dom = makeDom();
  const { window, document, E, svgEl } = dom;
  const hw = loadHardwareModule({ window, document, E, svgEl, _: (s) => s, data: dataMock(svgEl) },
    async () => null, async () => null);
  const port = (device, label, speed, macs) => ({
    device, label, up: true, speed, clients: macs.map((mac) => ({ mac }))
  });
  const ap = (id, extra) => ({ id, name: id, online: true, pending: false, ...extra });
  const rows = (aps, ports) => hw.connectionRows({ snap: { ports, aps } });
  const detail = (list, id) => list.find((r) => r.name === id).detail;

  // The controller port is keyed by the AP MAC, not the gateway MAC.
  const ethernet = ap('eth', {
    mac: '02:AA:BB:CC:DD:EE',
    uplink: { confirmed: true, kind: 'ethernet', device: 'lan1', peer: '02:AA:BB:CC:DD:EF' }
  });
  const ports = [
    port('lan1', 'LAN 1', 1000, ['02:AA:BB:CC:DD:EE']),
    port('lan2', 'LAN 2', 2500, ['02:AA:BB:CC:DD:EF'])
  ];
  assert.equal(detail(rows([ ethernet ], ports), 'eth'), 'LAN 1 · 1 GbE');
  assert.doesNotMatch(detail(rows([ ethernet ], ports), 'eth'), /:/);
  assert.equal(detail(rows([ { ...ethernet, mac: undefined } ], ports), 'eth'), 'lan1 · Ethernet');

  // Duplicate port claims are ambiguous: keep the AP-side name instead of guessing.
  const duplicate = [
    port('lan1', 'LAN 1', 1000, ['02:AA:BB:CC:DD:EE']),
    port('lan2', 'LAN 2', 2500, ['02:AA:BB:CC:DD:EE'])
  ];
  assert.equal(detail(rows([ ethernet ], duplicate), 'eth'), 'lan1 · Ethernet');

  // With several mesh peers, show the confirmed uplink peer's signal, not the strongest.
  const mesh = (id, meshList, peer = '02:00:00:00:00:05') => ap(id, {
    hardware: { mesh: meshList },
    uplink: { confirmed: true, kind: 'mesh', device: 'mesh0', peer }
  });
  const peers = [
    { device: 'mesh0', peer: '02:00:00:00:00:05', signal: -60 },
    { device: 'mesh0', peer: '02:00:00:00:00:06', signal: -55 }
  ];
  assert.equal(detail(rows([ mesh('weak', peers) ], []), 'weak'), 'Mesh · −60 dBm');
  assert.equal(detail(rows([ mesh('strong', peers, '02:00:00:00:00:06') ], []), 'strong'), 'Mesh · −55 dBm');
  assert.doesNotMatch(detail(rows([ mesh('weak', peers) ], []), 'weak'), /:/);

  const other = { ...peers[0], device: 'mesh1', signal: -42 };
  assert.equal(detail(rows([ mesh('wrong', [other]) ], []), 'wrong'), 'Mesh');
  assert.equal(detail(rows([ mesh('both', [...peers, other]) ], []), 'both'), 'Mesh · −60 dBm');

  // Missing or conflicting entries fail closed without a signal.
  assert.equal(detail(rows([ mesh('none', [ peers[0] ], '02:00:00:00:00:06') ], []), 'none'), 'Mesh');
  assert.equal(detail(rows([ mesh('conflict', [ peers[0], { ...peers[0], signal: -61 } ]) ], []), 'conflict'), 'Mesh');
  assert.equal(detail(rows([ mesh('legacy', [{ device: 'mesh0', signal: -55 }]) ], []), 'legacy'), 'Mesh');
  assert.equal(detail(rows([ mesh('no-peer', [ peers[0] ], null) ], []), 'no-peer'), 'Mesh');
});

test('Radio rows show Off for explicit disabled, keep missing distinct, and reject 80+80 htmode widths', async () => {
  const ctx = await mount({
    snap: localSnap(),
    hardware: localHardware({
      radios: [
        { device: 'radio0', band: '6 GHz', channel: 37, width: 160, disabled: true },
        { device: 'radio1', band: '5 GHz', channel: null, htmode: 'VHT80P80' },
        { device: 'radio2', band: '5 GHz', channel: 40, htmode: 'HE80+80' },
        { device: 'radio3', band: '2.4 GHz', channel: 6, htmode: 'HT20' }
      ]
    })
  });
  const rows = [...ctx.root.querySelectorAll('.u-hw-rtable tbody tr')];
  assert.equal(rows.length, 4);
  const cells = (row) => [...row.querySelectorAll('td')].map((td) => td.textContent.trim());
  assert.equal(cells(rows[0])[1], 'Off');
  assert.equal(cells(rows[1])[1], '-');
  assert.equal(cells(rows[1])[2], '-');
  assert.equal(cells(rows[2])[2], '-');
  assert.equal(cells(rows[3])[2], '20 MHz');

  const dom = makeDom();
  const { window, document, E, svgEl } = dom;
  const hw = loadHardwareModule({ window, document, E, svgEl, _: (s) => s, data: dataMock(svgEl) },
    async () => null, async () => null);
  const apRadios = hw.radiosFor({ ap: { radios: [
    { name: 'r0', band: '2g', channel: 6, htmode: 'VHT80P80' },
    { name: 'r1', band: '2g', channel: 6, htmode: 'HE80+80', disabled: true }
  ] } });
  assert.equal(apRadios[0].width, null);
  assert.equal(apRadios[0].disabled, false);
  assert.equal(apRadios[1].width, null);
  assert.equal(apRadios[1].disabled, true);
});

test('Main router shows live processor and memory charts and what uses them, every 5s', async () => {
  const clock = freezeNow();
  try {
    const first = {
      cores: 2, load: [0.42, 0.3, 0.25], memoryUsed: 200 * 1e6, memoryTotal: 500 * 1e6,
      processes: [
        { name: 'AdGuardHome', memory: 60e6 }, { name: 'dnsmasq', memory: 4e6 }, { name: 'uhttpd', memory: 2e6 }
      ]
    };
    const ctx = await mount({ snap: localSnap(), hardware: localHardware(), processes: first });
    const { root } = ctx;
    const live = root.querySelector('.u-hw-specs .u-hw-live');
    assert.ok(live, 'charts are in the router card');
    assert.match(live.textContent, /Processor/);
    assert.match(live.textContent, /Load average 0\.42, 0\.30, 0\.25 · 2 cores/);
    assert.match(live.textContent, /Memory40%.*200 MB of 500 MB/);
    assert.doesNotMatch(root.textContent, /CPU usage|Memory used/);
    for (const label of ['Free space', 'OpenWrt', 'Kernel'])
      assert.ok([...root.querySelectorAll('.u-hw-kv-r span')].some(s => s.textContent === label), label);

    const perf = root.querySelector('.u-hw-perf');
    assert.ok(perf);
    assert.ok(root.querySelector('.u-hw-cards.has-perf'));
    assert.match(perf.querySelector('h2').textContent, /What uses the processor and memory/);
    const [cpuCol, memCol] = perf.querySelectorAll('.u-hw-perf-col');
    assert.match(cpuCol.textContent, /Measuring…/, 'first call has no CPU figures yet');
    assert.deepEqual([...memCol.querySelectorAll('.u-hw-connname')].map(n => n.textContent), ['AdGuardHome', 'dnsmasq', 'uhttpd']);
    assert.match(memCol.textContent, /60\.0 MB/);

    clock.advance(5000);
    const many = Array.from({ length: 8 }, (_, i) => ({ name: `p${i}`, memory: (i + 1) * 1e6, cpu: i }));
    ctx.setProcesses({ ...first, cpu: 37, memoryUsed: 250 * 1e6, processes: many });
    await ctx.poll();
    assert.equal(ctx.procCalls.length, 2, 'processes are read on every poll');
    assert.equal(ctx.hwCalls.length, 1);
    const live2 = root.querySelector('.u-hw-live');
    assert.match(live2.textContent, /Processor37%/);
    assert.match(live2.textContent, /Memory50%/);
    assert.equal(live2.querySelectorAll('.u-hw-trendline polyline').length, 1, 'memory has two points, CPU one');
    assert.equal(ctx.view.perf.cpu.length, 1);
    assert.equal(ctx.view.perf.mem.length, 2);
    const [cpu2, mem2] = root.querySelectorAll('.u-hw-perf-col');
    assert.deepEqual([...cpu2.querySelectorAll('.u-hw-connname')].map(n => n.textContent), ['p7', 'p6', 'p5', 'p4', 'p3', 'p2']);
    assert.match(cpu2.textContent, /7\.0%/);
    assert.equal(mem2.querySelectorAll('.u-hw-connrow').length, 6);

    // Samples older than 10 minutes drop out.
    for (let i = 0; i < 130; i++) { clock.advance(5000); ctx.view.samplePerf(null, { cpu: 5, memoryUsed: 1, memoryTotal: 2 }); }
    assert.equal(ctx.view.perf.cpu.length, 120);
    assert.ok(ctx.view.perf.cpu[0].t >= Date.now() - 600000);
  } finally {
    clock.restore();
  }
});

test('Paired AP scope and a denied processes call keep the plain rows', async () => {
  const proc = { cpu: 10, memoryUsed: 1, memoryTotal: 2, processes: [{ name: 'dnsmasq', memory: 1e6, cpu: 1 }] };
  const ap = {
    id: 'ap1', name: 'Garage', online: true, pending: false, clients: [],
    hardware: { model: 'AX3000', cpu: 12, memoryUsed: 100e6, memoryTotal: 200e6 }, ports: [],
    uplink: { confirmed: true, kind: 'ethernet', device: 'lan1', peer: '02:AA:BB:CC:DD:EF' }
  };
  const ctx = await mount({
    url: 'https://router.test/admin/ports#ap=ap1',
    snap: localSnap({ aps: [ap] }), apSnapshot: { aps: [ap] },
    hardware: localHardware(), processes: proc
  });
  assert.equal(ctx.root.querySelector('.u-hw-live'), null);
  assert.equal(ctx.root.querySelector('.u-hw-perf'), null);
  assert.match(ctx.root.textContent, /CPU usage12%/);
  assert.match(ctx.root.textContent, /Memory used100 MB of 200 MB/);

  const denied = await mount({ snap: localSnap(), hardware: localHardware({ cpu: 20 }), processesDenied: true });
  assert.equal(denied.root.querySelector('.u-hw-perf'), null, 'no list without the processes method');
  assert.match(denied.root.querySelector('.u-hw-live').textContent, /Processor20%/, 'charts fall back to the hardware reading');
});
