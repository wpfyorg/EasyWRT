// NODE_PATH=.work/tests/node_modules node --test tests/ports-lldp.test.cjs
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

function makeDom(url = 'https://router.test/admin/ports#ports') {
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

function makeTable(E, content, store) {
  return class Table {
    constructor(cols, opts = {}) {
      this.cols = cols; this.opts = opts; this.rows = [];
      this.shown = store ? store(`cortex.cols.${this.opts.id}`) : null;
      this.pickerClosed = 0;
      this.node = E('div', { class: 'u-tbl-wrap' });
      this.foot = E('div');
      this.status = E('div');
    }
    visible(c) { return c.fixed || (this.shown ? this.shown.includes(c.key) : !c.hidden); }
    value(c, r) {
      const v = c.value ? c.value(r) : r[c.key];
      return (v == null || v === '') ? null : v;
    }
    update(rows, filtered = false) {
      this.rows = rows; this.filtered = filtered;
      const cols = this.cols.filter((c) => this.visible(c));
      const head = E('tr', {}, cols.map((c) => E('th', {
        'data-col': c.key,
        'style': c.w ? `width:${c.w}px;min-width:${c.w}px` : null
      }, [c.title || ''])));
      const body = rows.map((r) => E('tr', { 'data-key': r[this.opts.rowKey || 'id'] }, cols.map((c) => {
        const v = c.render ? c.render(r) : this.value(c, r);
        return E('td', { 'data-col': c.key, 'style': c.w ? `max-width:${c.w}px` : null }, [v == null || v === '' ? '-' : v]);
      })));
      content(this.node, E('table', { class: 'u-tbl' }, [E('thead', {}, head), E('tbody', {}, body)]));
    }
    customize() {}
    closePicker() { this.pickerClosed++; }
    select(k) { this.selected = k; }
  };
}

function makePanel(E, content) {
  return class Panel {
    constructor(opts = {}) {
      this.opts = opts; this.node = E('aside'); this.isOpen = false; this.tabs = []; this.active = null;
    }
    open(title, tabs, active) {
      this.title = title; this.tabs = tabs; this.active = active || tabs[0]?.id; this.isOpen = true;
      const t = tabs.find((x) => x.id === this.active) || tabs[0];
      content(this.node, E('div', { 'data-tab': t?.id || '' }, [typeof t?.render === 'function' ? t.render() : '']));
    }
    close() { if (!this.isOpen) return; this.isOpen = false; this.opts.onclose?.(); }
  };
}

function loadRealTable(env, store) {
  const { window, document, E, content, svgEl } = env;
  const CSS = window.CSS || { escape: (s) => String(s).replace(/["\\]/g, '\\$&') };
  const extend = (obj) => obj.__init__
    ? class { constructor(...args) { Object.assign(this, obj); this.__init__(...args); } }
    : obj;
  const realCui = Function(
    'baseclass', 'dom', 'fs', 'data', 'recognition', 'cchart', 'E', '_', 'window', 'document', 'innerHeight', 'CSS',
    read('cortex/ui.js')
  )(
    { extend },
    { content },
    {},
    { svgEl, store, icon: (n) => svgEl('svg', { 'data-icon': n }) },
    {},
    {},
    E,
    env._,
    window,
    document,
    window.innerHeight || 900,
    CSS
  );
  return realCui.Table;
}

function makeCui(env, storage = {}, opts = {}) {
  const { E, content } = env;
  function store(k, v) {
    if (arguments.length > 1) { storage[k] = v; return v; }
    return Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null;
  }
  return {
    store,
    svgEl: env.svgEl,
    icon: () => env.svgEl('svg'),
    client: (c) => E('span', {}, [c.display || c.mac]),
    Table: opts.realTable ? loadRealTable(env, store) : makeTable(E, content, store),
    Panel: makePanel(E, content),
    side: (items) => E('div', { class: 'u-side-inline' }, items),
    links: (items) => E('div', {}, items.filter(Boolean).map(([label]) => E('button', {}, [label]))),
    toggle: (label) => E('label', {}, [label]),
    search: () => E('div', {}, [E('input')]),
    group: (id, title, children) => E('div', { 'data-group': id }, [title, ...children]),
    check: (label, count) => E('label', {}, [E('input', { type: 'checkbox' }), label, String(count)]),
    section: (title, body) => E('section', { class: 'u-psec' }, [
      title ? E('div', { class: 'u-psec-t' }, [title]) : '',
      E('div', { class: 'u-psec-b' }, body)
    ]),
    note: (text) => E('p', {}, [text]),
    kv: (rows) => rows.filter((r) => r && r[1] != null && r[1] !== '').map(([k, v]) =>
      E('div', { class: 'u-kv' }, [E('span', {}, [k]), E('span', {}, [v])])),
    card: (children) => E('div', {}, children),
    ident: () => E('div')
  };
}

function baseSnap() {
  return {
    board: { hostname: 'Gateway', model: 'Router', release: { version: '25.12.6' } },
    info: { uptime: 100 },
    ports: [
      {
        device: 'lan1', label: 'LAN 1', role: 'lan', up: true, speed: 1000, duplex: 'full',
        stats: { tx_bytes: 1000, rx_bytes: 2000, tx_errors: 0, rx_errors: 0, tx_dropped: 0, rx_dropped: 0 },
        clients: []
      },
      {
        device: 'lan2', label: 'LAN 2', role: 'lan', up: true, speed: 1000, duplex: 'full',
        stats: { tx_bytes: 500, rx_bytes: 600, tx_errors: 0, rx_errors: 0, tx_dropped: 0, rx_dropped: 0 },
        clients: []
      }
    ],
    radios: [], wifaces: [], clients: [], devices: {}, netcfg: {}
  };
}

function routeTree() {
  return {
    children: {
      admin: {
        children: {
          settings: { children: { accesspoints: { satisfied: true } } }
        }
      }
    }
  };
}

async function mountPorts(opts = {}) {
  const dom = makeDom(opts.url || 'https://router.test/admin/ports#ports');
  const { window, document, E, content, svgEl } = dom;
  const env = { window, document, E, content, svgEl, _: (s) => s };
  const lldpCalls = [];
  const rpcDeclared = [];
  const rpc = {
    declare(spec) {
      rpcDeclared.push(spec);
      return async () => {
        lldpCalls.push(spec);
        if (opts.lldpError) throw opts.lldpError;
        return typeof opts.lldp === 'function' ? opts.lldp() : opts.lldp;
      };
    }
  };
  const apModule = opts.aps ? { snapshot: async () => ({ aps: opts.aps }) } : null;
  const L = {
    url: (...parts) => '/cgi-bin/luci/' + parts.join('/'),
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    async require(name) {
      if (name === 'cortex.accesspoints') return apModule;
      throw new Error('missing ' + name);
    }
  };
  const pollers = [];
  let loadCalls = 0;
  let savedHandler = null;
  let currentSnap = opts.snap || baseSnap();
  const data = {
    svgEl,
    useStyles: async () => {},
    icon: (name) => svgEl('svg', { 'data-icon': name }),
    linkSpeed: (n) => n >= 1000 ? `${n / 1000} GbE` : `${n} Mbps`,
    fmtBytes: (n) => `${n || 0} B`,
    fmtRate: (n) => `${n || 0} bps`,
    ago: () => 'just now',
    rrdPath: (h, d) => `/rrd/${h}/${d}`,
    devStatus: async () => null,
    load: async () => { loadCalls++; return typeof currentSnap === 'function' ? currentSnap() : currentSnap; },
    poll: (fn) => { pollers.push(fn); }
  };
  const storage = opts.storage ? { ...opts.storage } : {};
  const cui = makeCui(env, storage, { realTable: !!opts.realTable });
  const chart = { card: () => { const el = E('div'); el.resume = () => {}; return el; }, rrd: async () => null };
  const vui = {
    fromSnap: () => ({ bridge: { ports: [] } }),
    summary: () => null,
    portForm: (cfg) => { savedHandler = cfg.saved; return E('div'); }
  };
  const ui = { menu: { load: async () => routeTree() } };
  const viewEnv = {
    view: { extend: (o) => o },
    ui, dom: { content }, rpc, data, cui, chart, vui, L, E, _: env._,
    window, document, location: window.location, history: window.history
  };
  const view = Function(...Object.keys(viewEnv), read('view/cortex/ports.js'))(...Object.values(viewEnv));
  const loaded = await view.load();
  const root = view.render(loaded);
  document.body.append(root, view.panel.node);
  await tick();
  return {
    view, root, window, document, storage, lldpCalls, rpcDeclared,
    get loadCalls() { return loadCalls; },
    get savedHandler() { return savedHandler; },
    setSnap(next) { currentSnap = next; },
    setLldp(next) { opts.lldp = next; },
    async poll() { for (const fn of pollers) await fn(); await tick(); }
  };
}

test('declares cortex.hw lldp RPC and hides Neighbor column & drawer block when unavailable', async () => {
  const { view, root, rpcDeclared } = await mountPorts({
    lldp: { available: false, neighbors: {} }
  });
  assert.deepEqual(rpcDeclared, [{ object: 'cortex.hw', method: 'lldp', expect: { '': {} } }]);
  assert.equal(root.querySelector('th[data-col="lldp"]'), null);
  assert.equal(root.textContent.includes('Neighbor'), false);

  view.open('lan1', false, 'overview');
  await tick();
  assert.equal(view.panel.node.textContent.includes('LLDP Neighbor'), false);
});

test('handles cortex.hw lldp RPC failure cleanly with zero clutter', async () => {
  const { view, root } = await mountPorts({
    lldpError: new Error('Object not found')
  });
  assert.equal(root.querySelector('th[data-col="lldp"]'), null);
  view.open('lan1', false, 'overview');
  await tick();
  assert.equal(view.panel.node.textContent.includes('LLDP Neighbor'), false);
});

test('hides Neighbor column when lldp is available but no main-router port has a neighbor', async () => {
  const { root } = await mountPorts({
    lldp: {
      available: true,
      neighbors: {
        eth99: [{ sysname: 'UnrelatedSwitch', port_id: 'p1', port_desc: '', chassis_id: '', sysdescr: '', mgmt_ips: [], capabilities: [] }]
      }
    }
  });
  assert.equal(root.querySelector('th[data-col="lldp"]'), null);
});

test('renders Neighbor column and Port Detail Overview LLDP Neighbor block safely', async () => {
  const { view, root } = await mountPorts({
    lldp: {
      available: true,
      neighbors: {
        lan1: [{
          sysname: 'switch-core',
          sysdescr: 'Cisco IOS C2960X',
          chassis_id: 'aa:bb:cc:dd:ee:ff',
          port_id: 'Gi1/0/1',
          port_desc: 'Uplink',
          mgmt_ips: ['192.168.1.2', 'fe80::1'],
          capabilities: ['Bridge', 'Router']
        }],
        lan2: [{
          sysname: '',
          sysdescr: '',
          chassis_id: '<img src=x onerror=alert(1)>',
          port_id: 'eth0',
          port_desc: 'eth0',
          mgmt_ips: [],
          capabilities: []
        }]
      }
    }
  });

  const th = root.querySelector('th[data-col="lldp"]');
  assert.ok(th, 'Neighbor column header should exist');
  assert.equal(th.textContent, 'Neighbor');

  const lan1Cell = root.querySelector('tr[data-key="lan1"] td[data-col="lldp"]');
  assert.ok(lan1Cell);
  assert.match(lan1Cell.textContent, /switch-core/);
  assert.match(lan1Cell.textContent, /Gi1\/0\/1 · Uplink/);

  // Fallback to chassis_id when sysname is empty, and render HTML payloads strictly as text nodes.
  const lan2Cell = root.querySelector('tr[data-key="lan2"] td[data-col="lldp"]');
  assert.ok(lan2Cell);
  assert.equal(lan2Cell.querySelector('img'), null, 'must never interpret LLDP fields as HTML');
  assert.match(lan2Cell.textContent, /<img src=x onerror=alert\(1\)>/);
  assert.match(lan2Cell.textContent, /eth0/);
  assert.equal(lan2Cell.textContent.includes('eth0 · eth0'), false, 'must not duplicate identical port_id and port_desc');

  // Port Detail Overview tab for lan1 shows all populated fields.
  view.open('lan1', false, 'overview');
  await tick();
  const panelText = view.panel.node.textContent;
  assert.match(panelText, /LLDP Neighbor/);
  assert.match(panelText, /System Name.*switch-core/);
  assert.match(panelText, /Remote Port.*Gi1\/0\/1 · Uplink/);
  assert.match(panelText, /Management IP.*192\.168\.1\.2, fe80::1/);
  assert.match(panelText, /Chassis ID.*aa:bb:cc:dd:ee:ff/);
  assert.match(panelText, /Capabilities.*Bridge, Router/);
  assert.match(panelText, /Description.*Cisco IOS C2960X/);

  // Port Detail Overview tab for lan2 omits empty fields (System Name, Management IP, Capabilities, Description).
  view.open('lan2', false, 'overview');
  await tick();
  const lan2Panel = view.panel.node.textContent;
  assert.match(lan2Panel, /LLDP Neighbor/);
  assert.match(lan2Panel, /Remote Port.*eth0/);
  assert.match(lan2Panel, /Chassis ID.*<img src=x onerror=alert\(1\)>/);
  assert.equal(view.panel.node.querySelector('img'), null);
  assert.equal(lan2Panel.includes('System Name'), false);
  assert.equal(lan2Panel.includes('Management IP'), false);
  assert.equal(lan2Panel.includes('Capabilities'), false);
  assert.equal(lan2Panel.includes('Description'), false);
});

test('renders multiple LLDP neighbors on one port in table and Port Detail drawer', async () => {
  const { view, root } = await mountPorts({
    lldp: {
      available: true,
      neighbors: {
        lan1: [
          {
            sysname: 'sw-edge',
            sysdescr: '',
            chassis_id: '00:11:22:33:44:55',
            port_id: 'Gi0/1',
            port_desc: '',
            mgmt_ips: ['192.168.1.3'],
            capabilities: ['Bridge']
          },
          {
            sysname: 'voip-phone',
            sysdescr: 'Desk Phone',
            chassis_id: '00:11:22:33:44:66',
            port_id: 'eth0',
            port_desc: '',
            mgmt_ips: [],
            capabilities: ['Tel']
          }
        ]
      }
    }
  });

  const cell = root.querySelector('tr[data-key="lan1"] td[data-col="lldp"]');
  assert.match(cell.textContent, /sw-edge \+1/);

  view.open('lan1', false, 'overview');
  await tick();
  const text = view.panel.node.textContent;
  assert.match(text, /LLDP Neighbor 1/);
  assert.match(text, /sw-edge/);
  assert.match(text, /LLDP Neighbor 2/);
  assert.match(text, /voip-phone/);
  assert.match(text, /Desk Phone/);
});

test('does NOT leak main-router LLDP neighbors onto paired AP ports with matching port names', async () => {
  const { view, root } = await mountPorts({
    lldp: {
      available: true,
      neighbors: {
        lan1: [{
          sysname: 'MainRouterSwitch',
          sysdescr: 'Main-only switch',
          chassis_id: 'aa:bb:cc:dd:ee:01',
          port_id: 'Gi1/0/24',
          port_desc: 'Router Link',
          mgmt_ips: ['192.168.1.2'],
          capabilities: ['Bridge']
        }]
      }
    },
    aps: [
      {
        id: 'ap-office',
        name: 'Office AP',
        online: true,
        pending: false,
        ports: [
          { device: 'lan1', label: 'LAN 1', up: true, speed: 1000, duplex: 'full', rx_bytes: 10, tx_bytes: 20 }
        ]
      }
    ]
  });

  // Main router shows Neighbor column and MainRouterSwitch.
  assert.ok(root.querySelector('th[data-col="lldp"]'));
  assert.match(root.textContent, /MainRouterSwitch/);

  // Switch to paired AP whose port is ALSO named `lan1`.
  view.setScope('ap-office');
  await tick();
  assert.equal(root.querySelector('th[data-col="lldp"]'), null, 'AP port table must not show main-router Neighbor column');
  assert.equal(root.textContent.includes('MainRouterSwitch'), false, 'AP table must never leak main-router LLDP neighbor');
  assert.equal(root.textContent.includes('Gi1/0/24'), false);

  // Opening AP `lan1` port drawer must not show main-router LLDP neighbor.
  view.open('lan1', false, 'overview');
  await tick();
  assert.equal(view.panel.node.textContent.includes('MainRouterSwitch'), false);
  assert.equal(view.panel.node.textContent.includes('LLDP Neighbor'), false);
  assert.match(view.panel.node.textContent, /AP port · Read only/);

  // Switching back to Main restores main-router LLDP display.
  view.setScope(null);
  await tick();
  assert.ok(root.querySelector('th[data-col="lldp"]'));
  assert.match(root.textContent, /MainRouterSwitch/);
});

function freezeNow(start = 2000000) {
  const real = Date.now;
  let now = start;
  Date.now = () => now;
  return {
    advance(ms) { now += ms; },
    restore() { Date.now = real; }
  };
}

test('throttles cortex.hw lldp RPC to 20s while ports refresh every 5s and skips AP scope polls', async () => {
  const clock = freezeNow();
  try {
    const ctx = await mountPorts({
      lldp: {
        available: true,
        neighbors: {
          lan1: [{
            sysname: 'switch-alpha',
            sysdescr: '',
            chassis_id: 'aa:bb:cc:dd:ee:01',
            port_id: 'Gi1/0/1',
            port_desc: 'Uplink',
            mgmt_ips: ['10.0.0.2'],
            capabilities: ['Bridge']
          }]
        }
      },
      aps: [{
        id: 'ap-office',
        name: 'Office AP',
        online: true,
        pending: false,
        ports: [{ device: 'lan1', label: 'LAN 1', up: true, speed: 1000, duplex: 'full', rx_bytes: 10, tx_bytes: 20 }]
      }]
    });

    assert.equal(ctx.loadCalls, 1);
    assert.equal(ctx.lldpCalls.length, 1);
    assert.match(ctx.root.textContent, /switch-alpha/);

    // 5s poll: ports refresh, LLDP stays throttled.
    clock.advance(5000);
    ctx.setLldp({
      available: true,
      neighbors: {
        lan1: [{
          sysname: 'switch-beta',
          sysdescr: '',
          chassis_id: 'aa:bb:cc:dd:ee:02',
          port_id: 'Gi1/0/2',
          port_desc: 'Gi1/0/2',
          mgmt_ips: ['10.0.0.3'],
          capabilities: ['Bridge']
        }]
      }
    });
    const nextSnap = baseSnap();
    nextSnap.ports[0].stats.tx_bytes += 1250000;
    ctx.setSnap(nextSnap);
    await ctx.poll();
    assert.equal(ctx.loadCalls, 2);
    assert.equal(ctx.lldpCalls.length, 1, 'cortex.hw lldp must be throttled to 20s');
    assert.match(ctx.root.textContent, /switch-alpha/);

    // 15s more (20s elapsed): LLDP refreshes on main router.
    clock.advance(15000);
    ctx.view.open('lan1', false, 'overview');
    await tick();
    await ctx.poll();
    assert.equal(ctx.loadCalls, 3);
    assert.equal(ctx.lldpCalls.length, 2, 'cortex.hw lldp refreshes after 20s');
    assert.match(ctx.root.textContent, /switch-beta/);
    assert.match(ctx.view.panel.node.textContent, /switch-beta/);
    assert.equal(ctx.view.panel.node.textContent.includes('Gi1/0/2 · Gi1/0/2'), false);

    // Polling while viewing a paired AP does NOT call cortex.hw lldp even after 20s.
    ctx.view.setScope('ap-office');
    await tick();
    clock.advance(25000);
    ctx.setLldp({
      available: true,
      neighbors: {
        lan1: [{
          sysname: 'switch-gamma',
          sysdescr: '',
          chassis_id: 'aa:bb:cc:dd:ee:03',
          port_id: 'Gi1/0/3',
          port_desc: '',
          mgmt_ips: [],
          capabilities: ['Bridge']
        }]
      }
    });
    await ctx.poll();
    assert.equal(ctx.lldpCalls.length, 2, 'AP scope poll must not call main-router lldp');

    // Switching back to Main after 20s refreshes LLDP cleanly without zeroing existing port rates.
    const rateBefore = ctx.view.rates.lan1?.[0];
    ctx.view.setScope(null);
    await tick();
    assert.equal(ctx.lldpCalls.length, 3, 'returning to Main after TTL expiry refreshes lldp');
    assert.match(ctx.root.textContent, /switch-gamma/);
    assert.equal(ctx.view.rates.lan1?.[0], rateBefore);

    const closed = ctx.view.table.pickerClosed;
    clock.advance(-60000);
    ctx.setLldp({ available: false, neighbors: {} });
    await ctx.poll();
    assert.equal(ctx.lldpCalls.length, 4, 'a backwards clock step expires the cache');
    assert.ok(ctx.view.table.pickerClosed > closed, 'close stale picker when neighbors disappear');
  } finally {
    clock.restore();
  }
});

test('Neighbor column uses visible two-line classes with width cap and no hidden .u-sub', async () => {
  const { root } = await mountPorts({
    lldp: {
      available: true,
      neighbors: {
        lan1: [{
          sysname: 'switch-very-long-hostname-for-narrow-screens',
          sysdescr: '',
          chassis_id: 'aa:bb:cc:dd:ee:01',
          port_id: 'Gi1/0/1',
          port_desc: 'Uplink to Lab',
          mgmt_ips: [],
          capabilities: ['Bridge']
        }]
      }
    }
  });
  const th = root.querySelector('th[data-col="lldp"]');
  const td = root.querySelector('tr[data-key="lan1"] td[data-col="lldp"]');
  assert.match(th.getAttribute('style') || '', /width:180px/);
  assert.match(td.getAttribute('style') || '', /max-width:180px/);
  assert.equal(td.querySelector('.u-sub'), null, 'must not use .u-sub which is display:none in app.css');
  assert.ok(td.querySelector('.u-cl-two'), 'must use visible .u-cl-two stack');
  assert.equal(td.querySelector('.u-cl-sub')?.textContent, 'Gi1/0/1 · Uplink to Lab');

  const css = read('cortex/app.css');
  assert.match(css, /\.u-cl-two\s*\{[^}]*max-width:\s*100%/);
});

test('hash navigation to AP and back isolates LLDP state, closes picker, and VLAN save preserves LLDP', async () => {
  const ctx = await mountPorts({
    lldp: {
      available: true,
      neighbors: {
        lan1: [{
          sysname: 'MainSwitch',
          sysdescr: '',
          chassis_id: 'aa:bb:cc:dd:ee:01',
          port_id: 'Gi1/0/1',
          port_desc: 'Gi1/0/1',
          mgmt_ips: ['10.0.0.2'],
          capabilities: ['Bridge']
        }]
      }
    },
    aps: [{
      id: 'ap-lab',
      name: 'Lab AP',
      online: true,
      pending: false,
      ports: [{ device: 'lan1', label: 'LAN 1', up: true, speed: 1000, duplex: 'full', rx_bytes: 1, tx_bytes: 2 }]
    }]
  });

  // Open Main port settings so portManager registers saved handler.
  ctx.view.open('lan1', false, 'settings');
  await tick();
  assert.equal(typeof ctx.savedHandler, 'function');
  await ctx.savedHandler();
  await tick();
  assert.ok(ctx.root.querySelector('th[data-col="lldp"]'), 'VLAN save must preserve LLDP column');
  assert.match(ctx.root.textContent, /MainSwitch/);

  // Navigate via hash to AP with same port device name `lan1`.
  ctx.window.history.replaceState(null, '', '#ports&ap=ap-lab&port=lan1');
  ctx.view.onHashChange();
  await tick();
  assert.ok(ctx.view.table.pickerClosed >= 1, 'scope change closes column picker');
  assert.equal(ctx.root.querySelector('th[data-col="lldp"]'), null);
  assert.equal(ctx.root.textContent.includes('MainSwitch'), false);
  assert.equal(ctx.view.panel.node.textContent.includes('LLDP Neighbor'), false);
  assert.match(ctx.view.panel.node.textContent, /AP port · Read only/);

  // Navigate back to Main via hash.
  ctx.window.history.replaceState(null, '', '#ports&port=lan1&tab=overview');
  ctx.view.onHashChange();
  await tick();
  assert.ok(ctx.root.querySelector('th[data-col="lldp"]'));
  assert.match(ctx.view.panel.node.textContent, /LLDP Neighbor/);
  assert.equal(ctx.view.panel.node.textContent.includes('Gi1/0/1 · Gi1/0/1'), false);
});

test('migrates older saved Ports column lists once to include lldp while respecting explicit hide', async () => {
  const neighborPayload = {
    available: true,
    neighbors: {
      lan1: [{
        sysname: 'CoreSw',
        sysdescr: '',
        chassis_id: 'aa:bb:cc:dd:ee:01',
        port_id: 'p1',
        port_desc: '',
        mgmt_ips: [],
        capabilities: ['Bridge']
      }]
    }
  };
  const migrated = await mountPorts({
    lldp: neighborPayload,
    storage: { 'cortex.cols.ports': ['name', 'conn', 'speed'], 'cortex.cols.ports.v2': 1 }
  });
  assert.ok(migrated.root.querySelector('th[data-col="lldp"]'), 'older saved column list should be migrated once to include lldp');

  const hiddenByUser = await mountPorts({
    lldp: neighborPayload,
    storage: { 'cortex.cols.ports': ['name', 'conn', 'speed'], 'cortex.cols.ports.v2': 1, 'cortex.cols.ports.v3': 1 }
  });
  assert.equal(hiddenByUser.root.querySelector('th[data-col="lldp"]'), null, 'explicit user choice to hide lldp after v3 must be respected');
});

function pickerCheckbox(root, labelText) {
  const labels = [...root.querySelectorAll('.u-colpick label.u-check')];
  const label = labels.find((l) => l.textContent.trim() === labelText);
  return label ? label.querySelector('input[type="checkbox"]') : null;
}

function toggleCheckbox(window, box, checked) {
  box.checked = checked;
  box.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function hasColHeader(root, key) {
  return !!root.querySelector(`th button[data-table-focus="sort:${key}"]`);
}

function lldpFixture() {
  return {
    available: true,
    neighbors: {
      lan1: [{
        sysname: 'CoreSwitch',
        sysdescr: 'Managed Switch',
        chassis_id: 'aa:bb:cc:dd:ee:01',
        port_id: 'Gi1/0/1',
        port_desc: 'Uplink',
        mgmt_ips: ['192.168.1.2'],
        capabilities: ['Bridge']
      }]
    }
  };
}

function apFixture() {
  return [{
    id: 'ap-office',
    name: 'Office AP',
    online: true,
    pending: false,
    ports: [{ device: 'lan1', label: 'LAN 1', up: true, speed: 1000, duplex: 'full', rx_bytes: 10, tx_bytes: 20 }]
  }];
}

test('Customize Columns on AP preserves visible Neighbor choice when returning to router', async () => {
  const ctx = await mountPorts({
    realTable: true,
    lldp: lldpFixture(),
    aps: apFixture(),
    storage: {
      'cortex.cols.ports': ['name', 'conn', 'lldp', 'speed'],
      'cortex.cols.ports.v2': 1,
      'cortex.cols.ports.v3': 1
    }
  });

  // Neighbor is visible on main router.
  assert.equal(hasColHeader(ctx.root, 'lldp'), true);
  assert.match(ctx.root.textContent, /CoreSwitch/);

  // Switch to AP: Neighbor is unavailable and absent from Customize Columns picker.
  ctx.view.setScope('ap-office');
  await tick();
  assert.equal(hasColHeader(ctx.root, 'lldp'), false);

  ctx.view.table.customize();
  assert.equal(pickerCheckbox(ctx.root, 'Neighbor'), null, 'Neighbor must not appear in AP picker');

  // Toggle Duplex ON and Speed OFF while on AP.
  const duplex = pickerCheckbox(ctx.root, 'Duplex');
  const speed = pickerCheckbox(ctx.root, 'Speed');
  assert.ok(duplex && speed);
  toggleCheckbox(ctx.window, duplex, true);
  toggleCheckbox(ctx.window, speed, false);
  ctx.view.table.closePicker();

  assert.ok(ctx.storage['cortex.cols.ports'].includes('lldp'), 'lldp must stay preserved in cortex.cols.ports');
  assert.ok(ctx.storage['cortex.cols.ports'].includes('duplex'));
  assert.equal(ctx.storage['cortex.cols.ports'].includes('speed'), false);

  // Returning to main router keeps Neighbor visible alongside the updated column choices.
  ctx.view.setScope(null);
  await tick();
  assert.equal(hasColHeader(ctx.root, 'lldp'), true);
  assert.equal(hasColHeader(ctx.root, 'duplex'), true);
  assert.equal(hasColHeader(ctx.root, 'speed'), false);
  assert.match(ctx.root.textContent, /CoreSwitch/);

  // Reloading Ports with the persisted storage still shows Neighbor.
  const reloaded = await mountPorts({
    realTable: true,
    lldp: lldpFixture(),
    aps: apFixture(),
    storage: ctx.storage
  });
  assert.equal(hasColHeader(reloaded.root, 'lldp'), true);
  assert.equal(hasColHeader(reloaded.root, 'duplex'), true);
  assert.equal(hasColHeader(reloaded.root, 'speed'), false);
});

test('Customize Columns on AP preserves explicit user hide of Neighbor when returning to router', async () => {
  const ctx = await mountPorts({
    realTable: true,
    lldp: lldpFixture(),
    aps: apFixture()
  });

  // Explicitly hide Neighbor on router.
  assert.equal(hasColHeader(ctx.root, 'lldp'), true);
  ctx.view.table.customize();
  const neighbor = pickerCheckbox(ctx.root, 'Neighbor');
  assert.ok(neighbor && neighbor.checked === true);
  toggleCheckbox(ctx.window, neighbor, false);
  ctx.view.table.closePicker();
  assert.equal(hasColHeader(ctx.root, 'lldp'), false);
  assert.equal(ctx.storage['cortex.cols.ports'].includes('lldp'), false);

  // Switch to AP and toggle another column (and toggle All on/off).
  ctx.view.setScope('ap-office');
  await tick();
  ctx.view.table.customize();
  const duplex = pickerCheckbox(ctx.root, 'Duplex');
  assert.ok(duplex);
  toggleCheckbox(ctx.window, duplex, true);
  const all = pickerCheckbox(ctx.root, 'All');
  assert.ok(all);
  toggleCheckbox(ctx.window, all, true);
  ctx.view.table.closePicker();

  assert.equal(ctx.storage['cortex.cols.ports'].includes('lldp'), false, 'explicit hide of lldp must stay hidden');

  // Returning to router keeps Neighbor hidden.
  ctx.view.setScope(null);
  await tick();
  assert.equal(hasColHeader(ctx.root, 'lldp'), false);
  assert.equal(hasColHeader(ctx.root, 'duplex'), true);

  // Reloading Ports with the persisted storage still keeps Neighbor hidden.
  const reloaded = await mountPorts({
    realTable: true,
    lldp: lldpFixture(),
    aps: apFixture(),
    storage: ctx.storage
  });
  assert.equal(hasColHeader(reloaded.root, 'lldp'), false);
});

test('Customize Columns on AP before ever saving cortex.cols.ports preserves default-on Neighbor', async () => {
  const ctx = await mountPorts({
    realTable: true,
    url: 'https://router.test/admin/ports#ports&ap=ap-office',
    lldp: lldpFixture(),
    aps: apFixture()
  });

  assert.equal(ctx.storage['cortex.cols.ports'], undefined, 'starts with fresh unsaved defaults');
  assert.equal(hasColHeader(ctx.root, 'lldp'), false);

  // Toggle Duplex ON and Name OFF on AP before ever having customized on router.
  ctx.view.table.customize();
  assert.equal(pickerCheckbox(ctx.root, 'Neighbor'), null);
  const duplex = pickerCheckbox(ctx.root, 'Duplex');
  const name = pickerCheckbox(ctx.root, 'Name');
  assert.ok(duplex && name);
  toggleCheckbox(ctx.window, duplex, true);
  toggleCheckbox(ctx.window, name, false);
  ctx.view.table.closePicker();

  assert.ok(Array.isArray(ctx.storage['cortex.cols.ports']));
  assert.ok(ctx.storage['cortex.cols.ports'].includes('lldp'), 'default-on lldp must be preserved on first save from AP');
  assert.ok(ctx.storage['cortex.cols.ports'].includes('duplex'));
  assert.equal(ctx.storage['cortex.cols.ports'].includes('name'), false);

  // Switch back to router: Neighbor is visible by default while AP column edits apply.
  ctx.view.setScope(null);
  await tick();
  assert.equal(hasColHeader(ctx.root, 'lldp'), true);
  assert.equal(hasColHeader(ctx.root, 'duplex'), true);
  assert.equal(hasColHeader(ctx.root, 'name'), false);
  assert.match(ctx.root.textContent, /CoreSwitch/);

  // Reloading Ports with the persisted storage keeps Neighbor visible.
  const reloaded = await mountPorts({
    realTable: true,
    lldp: lldpFixture(),
    aps: apFixture(),
    storage: ctx.storage
  });
  assert.equal(hasColHeader(reloaded.root, 'lldp'), true);
  assert.equal(hasColHeader(reloaded.root, 'duplex'), true);
  assert.equal(hasColHeader(reloaded.root, 'name'), false);
});

test('Customize Columns while router lldp is unavailable preserves default-on Neighbor and Restore resets', async () => {
  const ctx = await mountPorts({
    realTable: true,
    lldp: { available: false, neighbors: {} },
    aps: apFixture()
  });

  assert.equal(hasColHeader(ctx.root, 'lldp'), false);
  ctx.view.table.customize();
  assert.equal(pickerCheckbox(ctx.root, 'Neighbor'), null);
  toggleCheckbox(ctx.window, pickerCheckbox(ctx.root, 'Duplex'), true);
  ctx.view.table.closePicker();

  assert.ok(ctx.storage['cortex.cols.ports'].includes('lldp'));

  // Later when LLDP becomes available, Neighbor is visible.
  const withLldp = await mountPorts({
    realTable: true,
    lldp: lldpFixture(),
    aps: apFixture(),
    storage: ctx.storage
  });
  assert.equal(hasColHeader(withLldp.root, 'lldp'), true);
  assert.equal(hasColHeader(withLldp.root, 'duplex'), true);

  // Clicking Restore clears saved customization back to null defaults.
  withLldp.view.setScope('ap-office');
  await tick();
  withLldp.view.table.customize();
  const restore = [...withLldp.root.querySelectorAll('.u-colpick button')].find((b) => b.textContent === 'Restore');
  assert.ok(restore);
  restore.click();
  withLldp.view.table.closePicker();
  assert.equal(withLldp.storage['cortex.cols.ports'], null);

  withLldp.view.setScope(null);
  await tick();
  assert.equal(hasColHeader(withLldp.root, 'lldp'), true);
  assert.equal(hasColHeader(withLldp.root, 'duplex'), false);
});
