// NODE_PATH=.work/tests/node_modules node --test tests/network-bandwidth.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const format = function (...args) {
  return this.replace(/%(?:\.\d+)?[sd]|%\.\d+f/g, (m) => {
    const v = args.shift();
    if (m.endsWith('f')) return Number(v).toFixed(Number(m.match(/\.(\d+)f/)[1]));
    return v;
  });
};
String.prototype.format ||= format;

function makeDom() {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://router.test/cgi-bin/luci/admin/settings/networks',
  });
  const { window } = dom;
  const { document } = window;
  window.String.prototype.format = format;
  window.requestAnimationFrame = (fn) => { fn(); return 0; };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null && val !== false) el.setAttribute(key, val);
    }
    el.append(...[children].flat(Infinity).filter((x) => x != null && x !== false));
    return el;
  }
  const domHelper = {
    content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter((x) => x != null && x !== false)),
  };
  return { window, document, E, dom: domHelper };
}

function makeUci(initial = {}) {
  const store = {};
  const ops = [];
  let seq = 0;
  let saves = 0;
  for (const [cfg, secs] of Object.entries(initial)) {
    store[cfg] = secs.map((s, idx) => ({ ...s, '.index': idx }));
  }
  const list = (cfg) => (store[cfg] ||= []);
  const find = (cfg, sid) => list(cfg).find((s) => s['.name'] === sid);

  return {
    store,
    ops,
    get saves() { return saves; },
    async load(cfgs) {
      ops.push(['load', cfgs]);
      return [].concat(cfgs);
    },
    sections(cfg, type) {
      ops.push(['sections', cfg, type]);
      return list(cfg).filter((s) => !type || s['.type'] === type);
    },
    get(cfg, sid, opt) {
      ops.push(['get', cfg, sid, opt]);
      const s = find(cfg, sid);
      if (!s) return null;
      return opt == null ? s : (s[opt] ?? null);
    },
    set(cfg, sid, opt, val) {
      ops.push(['set', cfg, sid, opt, val]);
      const s = find(cfg, sid);
      if (!s) throw new Error(`Missing section ${cfg}.${sid}`);
      s[opt] = Array.isArray(val) ? val.slice() : val;
    },
    unset(cfg, sid, opt) {
      ops.push(['unset', cfg, sid, opt]);
      const s = find(cfg, sid);
      if (s) delete s[opt];
    },
    add(cfg, type, name) {
      const sid = name || `cfg${String(++seq).padStart(6, '0')}`;
      ops.push(['add', cfg, type, sid]);
      list(cfg).push({ '.type': type, '.name': sid, '.index': list(cfg).length });
      return sid;
    },
    remove(cfg, sid) {
      ops.push(['remove', cfg, sid]);
      const arr = list(cfg);
      const idx = arr.findIndex((s) => s['.name'] === sid);
      if (idx >= 0) arr.splice(idx, 1);
    },
    async save() {
      saves += 1;
    },
  };
}

function evalModule(relPath, env) {
  const source = fs.readFileSync(path.join(resources, relPath), 'utf8');
  return Function(...Object.keys(env), source)(...Object.values(env));
}

function makeBaseclass() {
  return {
    extend(proto) {
      if (typeof proto.__init__ === 'function') {
        const Ctor = function (...args) { proto.__init__.apply(this, args); };
        Object.assign(Ctor.prototype, proto);
        return Ctor;
      }
      return proto;
    },
  };
}

function makeHarness({
  sqmPresent = true,
  haveSqmConfig = true,
  uciData,
  ifaces = [],
  devs = {},
} = {}) {
  const { window, document, E, dom } = makeDom();
  const baseclass = makeBaseclass();
  const uci = makeUci(uciData || {
    system: [{ '.type': 'system', '.name': 'cfg01', hostname: 'Gateway' }],
    network: [
      { '.type': 'interface', '.name': 'loopback', device: 'lo', proto: 'static', ipaddr: '127.0.0.1', netmask: '255.0.0.0' },
      { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1', 'lan2', 'lan3', 'lan4'] },
      { '.type': 'device', '.name': 'br_guest_dev', name: 'br-guest', type: 'bridge', bridge_empty: '1' },
      { '.type': 'interface', '.name': 'lan', device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
      { '.type': 'interface', '.name': 'guest', device: 'br-guest', proto: 'static', ipaddr: '192.168.10.1', netmask: '255.255.255.0' },
      { '.type': 'interface', '.name': 'iot', device: 'br-lan.20', proto: 'static', ipaddr: '192.168.20.1', netmask: '255.255.255.0' },
      { '.type': 'interface', '.name': 'wan', device: 'eth0', proto: 'dhcp' },
      { '.type': 'bridge-vlan', '.name': 'bv_1', device: 'br-lan', vlan: '1', ports: ['lan1:u*', 'lan2:u*'], local_pvid: '1' },
      { '.type': 'bridge-vlan', '.name': 'bv_20', device: 'br-lan', vlan: '20', ports: ['lan1:t', 'lan2:t'] },
    ],
    dhcp: [
      { '.type': 'dhcp', '.name': 'lan', interface: 'lan', start: '100', limit: '150', leasetime: '12h' },
      { '.type': 'dhcp', '.name': 'guest', interface: 'guest', start: '100', limit: '150', leasetime: '1h' },
    ],
    firewall: [
      { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
      { '.type': 'zone', '.name': 'z_guest', name: 'net_guest', network: ['guest'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
      { '.type': 'zone', '.name': 'z_iot', name: 'net_20', network: ['iot'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
      { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
    ],
    sqm: [],
  });

  const IP4 = /^(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])){3}$/;
  const ip2n = (ip) => (IP4.test(ip) ? String(ip).split('.').reduce((n, o) => n * 256 + +o, 0) : null);
  const n2ip = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  const maskOf = (bits) => (bits > 0 ? (0xffffffff << (32 - Math.min(32, bits))) >>> 0 : 0);
  const netOf = (ip, bits) => {
    const n = typeof ip === 'number' ? ip : ip2n(ip);
    return n == null ? null : (n & maskOf(bits)) >>> 0;
  };
  const inCidr = (ip, cidr) => {
    const m = /^([0-9.]+)\/([0-9]{1,2})$/.exec(String(cidr || ''));
    const n = typeof ip === 'number' ? ip : ip2n(ip);
    return !!m && n != null && +m[2] <= 32 && ip2n(m[1]) != null && netOf(n, +m[2]) === netOf(m[1], +m[2]);
  };

  const calls = { required: [], loadOpt: [], apply: [], modal: null };
  const data = {
    IP4,
    MAC: /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/,
    HOSTNAME: /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/,
    RELAY_PROTO: 'relay',
    TAILNET4: '100.64.0.0/10',
    TAILNET6: 'fd7a:115c:a1e0::/48',
    ip2n, n2ip, maskOf, netOf, inCidr,
    isIp6: (a) => typeof a === 'string' && a.includes(':'),
    isIp: (a) => IP4.test(a) || (typeof a === 'string' && a.includes(':')),
    isLinkLocal: () => false,
    v6expand: () => '',
    splitList: (v) => (Array.isArray(v) ? v : String(v || '').split(/[\s,]+/)).map((s) => String(s).trim()).filter(Boolean),
    netLabel: (n) => (n === 'lan' ? 'Default' : n),
    portLabel: (p) => p,
    chip: (t) => E('span', {}, [t]),
    icon: (name) => E('span', { class: `i-${name}` }),
    loadCss: async () => {},
    useStyles: async () => {},
    loadOpt: async (names) => {
      calls.loadOpt.push(names.slice());
      return haveSqmConfig ? names.slice() : names.filter((n) => n !== 'sqm');
    },
    ifaces: async () => ifaces,
    leases: async () => ({ dhcp_leases: [] }),
    netDevices: async () => devs,
  };

  let sqmMod = null;
  const L = {
    env: { sessionid: 'test', token: 'tok', resource: '/luci-static/resources' },
    url: (s) => `/cgi-bin/luci/${s}`,
    toArray: (v) => [v ?? []].flat(),
    resolveDefault: (p, fb) => Promise.resolve(p).catch(() => fb),
    require(name) {
      calls.required.push(name);
      if (name === 'cortex.sqm') {
        return sqmPresent
          ? Promise.resolve(sqmMod)
          : Promise.reject(new Error(`HTTP error 404 while loading class file "${name}"`));
      }
      return Promise.reject(new Error(`missing ${name}`));
    },
  };

  let drawerState = null;
  const cui = {
    icon: (name) => E('span', { 'data-icon': name }),
    drawer(title, build) {
      const box = E('div', { class: 'u-drawer' });
      const close = () => { drawerState.closed = true; box.remove(); };
      const body = build(close);
      box.appendChild(body);
      document.body.appendChild(box);
      drawerState = { title, box, closed: false };
      return box;
    },
  };

  const ui = {
    changes: {
      init: async () => {},
      apply: (checked) => { calls.apply.push(checked); },
    },
    addNotification: () => {},
    showModal: (title, body) => { calls.modal = { title, body }; },
    hideModal: () => { calls.modal = null; },
  };
  const rpc = { declare: () => async () => [] };

  const set = evalModule('cortex/set.js', {
    baseclass, dom, uci, ui, rpc, data, L, E, _: (s) => s, window, document,
    HTMLElement: window.HTMLElement, Event: window.Event, TextEncoder,
  });
  const vlan = evalModule('cortex/vlan.js', { baseclass });
  const vui = evalModule('cortex/vlanui.js', {
    baseclass, dom, uci, ui, data, set, vlan, L, E, _: (s) => s, window, document, location: window.location,
  });
  sqmMod = evalModule('cortex/sqm.js', {
    baseclass, uci, set, cui, L, E, _: (s) => s, window, document,
  });

  const networks = evalModule('view/cortex/set/networks.js', {
    view: { extend: (o) => o },
    dom, uci, set, data, vlan, vui, cui, L, E, _: (s) => s, window, document,
    location: window.location,
    history: { replaceState() {} },
  });

  async function mount() {
    const loaded = await networks.load();
    const root = networks.render(loaded);
    document.body.appendChild(root);
    return root;
  }

  return {
    window, document, uci, set, sqm: sqmMod, networks, calls,
    get drawer() { return drawerState; },
    mount,
  };
}

function setInput(el, value) {
  el.value = value;
  el.dispatchEvent(new el.ownerDocument.defaultView.Event('input', { bubbles: true }));
}

function setCheck(el, checked) {
  el.checked = checked;
  el.dispatchEvent(new el.ownerDocument.defaultView.Event('change', { bubbles: true }));
}

function findRow(box, labelText) {
  return [...box.querySelectorAll('.u-frow')].find((r) => r.querySelector('.u-flabel')?.textContent.trim() === labelText);
}

function findButton(box, text) {
  return [...box.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
}

test('networks.js has no top-level cortex.sqm import and compiles when sqm.js is physically absent', () => {
  const source = fs.readFileSync(path.join(resources, 'view/cortex/set/networks.js'), 'utf8');
  assert.doesNotMatch(source, /^'require cortex\.sqm\b/m);
  assert.match(source, /require\('cortex\.sqm'\)/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-net-bw-'));
  try {
    const copy = path.join(tmp, 'resources');
    fs.cpSync(resources, copy, { recursive: true });
    fs.rmSync(path.join(copy, 'cortex/sqm.js'), { force: true });
    const netSource = fs.readFileSync(path.join(copy, 'view/cortex/set/networks.js'), 'utf8');
    assert.doesNotThrow(() => Function(netSource));
    for (const match of netSource.matchAll(/'require (cortex\.[^']+?)(?: as [^']+)?'/g)) {
      assert.ok(fs.existsSync(path.join(copy, `${match[1].replaceAll('.', '/')}.js`)), `missing ${match[1]}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sqm.netIface resolves local devices, handles legacy type=bridge, and skips device-less/VPN/Tailscale/unmanaged', () => {
  const { sqm } = makeHarness();

  assert.equal(sqm.netIface({ '.name': 'lan', proto: 'static', device: 'br-lan' }, 'lan'), 'br-lan');
  assert.equal(sqm.netIface({ '.name': 'guest', proto: 'static', device: 'br-guest' }, 'guest'), 'br-guest');
  assert.equal(sqm.netIface({ '.name': 'iot', proto: 'static', device: 'br-lan.20' }, 'iot'), 'br-lan.20');
  assert.equal(sqm.netIface({ '.name': 'legacy_br', proto: 'static', type: 'bridge' }, 'legacy_br'), 'br-legacy_br');
  assert.equal(sqm.netIface({ '.name': 'very_long_network', proto: 'static', type: 'bridge' }, 'very_long_network'), 'br-very_long_ne');

  // Skipped interfaces (including device-less non-bridge static nets and whitespace devices)
  assert.equal(sqm.netIface(null, null), null);
  assert.equal(sqm.netIface({ '.name': 'wifi_only', proto: 'static' }, 'wifi_only'), null);
  assert.equal(sqm.netIface({ '.name': 'bad_dev', proto: 'static', device: 'eth0 eth1' }, 'bad_dev'), null);
  assert.equal(sqm.netIface({ '.name': 'loopback', proto: 'static', device: 'lo' }, 'loopback'), null);
  assert.equal(sqm.netIface({ '.name': 'ts', proto: 'none', device: 'tailscale0' }, 'ts'), null);
  assert.equal(sqm.netIface({ '.name': 'ts2', proto: 'static', device: 'tailscale0' }, 'ts2'), null);
  assert.equal(sqm.netIface({ '.name': 'unmanaged', proto: 'none' }, 'unmanaged'), null);
  assert.equal(sqm.netIface({ '.name': 'wg0', proto: 'wireguard', device: 'wg0' }, 'wg0'), null);
  assert.equal(sqm.netIface({ '.name': 'awg0', proto: 'amneziawg', device: 'awg0' }, 'awg0'), null);
  assert.equal(sqm.netIface({ '.name': 'ovpn', proto: 'openvpn', device: 'tun0' }, 'ovpn'), null);
  assert.equal(sqm.netIface({ '.name': 'gre0', proto: 'gre', device: 'gre-gre0' }, 'gre0'), null);
  assert.equal(sqm.netIface({ '.name': 'rel', proto: 'relay' }, 'rel'), null);
  assert.equal(sqm.netIface({ '.name': 'alias', proto: 'static', device: '@lan' }, 'alias'), null);
  assert.equal(sqm.netIface({ '.name': 'wan', proto: 'dhcp', device: 'eth0' }, 'wan'), null);
  assert.equal(sqm.netIface({ '.name': 'wan', proto: 'pppoe', device: 'eth0' }, 'wan'), null);
});

test('LAN direction inversion: bwDown maps to UCI upload (egress) and bwUp maps to UCI download (ingress)', async () => {
  const h = makeHarness();
  await h.mount();

  const guest = h.uci.get('network', 'guest');
  h.networks.edit(guest);

  // Open Advanced fold
  findButton(h.drawer.box, 'Advanced').click();

  const bwRow = findRow(h.drawer.box, 'Bandwidth Limit');
  assert.ok(bwRow, 'Bandwidth Limit row is rendered');
  assert.match(bwRow.textContent, /Caps shared speed for devices on this network\./);
  assert.match(bwRow.textContent, /Hardware flow offloading skips software queues, so offloaded traffic is not capped\./);
  assert.doesNotMatch(bwRow.textContent, /\(cake\)/, 'UI copy avoids kernel qdisc jargon');

  const toggle = bwRow.querySelector('input[type="checkbox"]');
  const downInput = findRow(h.drawer.box, 'Download limit (Mbit/s)').querySelector('input');
  const upInput = findRow(h.drawer.box, 'Upload limit (Mbit/s)').querySelector('input');
  assert.equal(toggle.checked, false);
  assert.equal(findRow(h.drawer.box, 'Download limit (Mbit/s)').hidden, true);
  assert.equal(findRow(h.drawer.box, 'Upload limit (Mbit/s)').hidden, true);

  setCheck(toggle, true);
  assert.equal(findRow(h.drawer.box, 'Download limit (Mbit/s)').hidden, false);
  assert.equal(findRow(h.drawer.box, 'Upload limit (Mbit/s)').hidden, false);

  setInput(downInput, '25.5');
  setInput(upInput, '10');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  const q = h.uci.get('sqm', 'br_guest');
  assert.ok(q, 'sqm queue created for br-guest');
  assert.equal(q.qdisc, 'cake');
  assert.equal(q.script, 'piece_of_cake.qos');
  assert.equal(q.interface, 'br-guest');
  assert.equal(q.enabled, '1');
  assert.equal(q.upload, '25500', 'client Download (egress on LAN bridge) -> UCI upload');
  assert.equal(q.download, '10000', 'client Upload (ingress on LAN bridge) -> UCI download');

  // Re-reading via netExtras inverts back accurately
  assert.deepEqual(h.sqm.netExtras(guest, 'guest'), {
    q: 'br_guest',
    bwLimit: true,
    bwDown: '25.5',
    bwUp: '10',
  });
});

test('asymmetric / single-direction caps store 0 for unlimited and read back blank', async () => {
  const h = makeHarness();
  await h.mount();
  const guest = h.uci.get('network', 'guest');

  // Download-only cap (upload blank -> '0')
  h.networks.edit(guest);
  findButton(h.drawer.box, 'Advanced').click();
  setCheck(findRow(h.drawer.box, 'Bandwidth Limit').querySelector('input'), true);
  setInput(findRow(h.drawer.box, 'Download limit (Mbit/s)').querySelector('input'), '30');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(h.uci.get('sqm', 'br_guest', 'upload'), '30000');
  assert.equal(h.uci.get('sqm', 'br_guest', 'download'), '0');
  assert.deepEqual(h.sqm.netExtras(guest, 'guest'), {
    q: 'br_guest',
    bwLimit: true,
    bwDown: '30',
    bwUp: '',
  });

  // Switch to upload-only cap (download blank -> '0', upload -> '5000')
  h.networks.edit(guest);
  findButton(h.drawer.box, 'Advanced').click();
  setInput(findRow(h.drawer.box, 'Download limit (Mbit/s)').querySelector('input'), '');
  setInput(findRow(h.drawer.box, 'Upload limit (Mbit/s)').querySelector('input'), '5');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(h.uci.get('sqm', 'br_guest', 'upload'), '0');
  assert.equal(h.uci.get('sqm', 'br_guest', 'download'), '5000');
  assert.deepEqual(h.sqm.netExtras(guest, 'guest'), {
    q: 'br_guest',
    bwLimit: true,
    bwDown: '',
    bwUp: '5',
  });
});

test('edit preserves untouched SQM options, stages nothing when unchanged, disables on toggle off, and cleans up on delete', async () => {
  const h = makeHarness();
  h.uci.store.sqm = [
    {
      '.type': 'queue', '.name': 'custom_guest', interface: 'br-guest',
      enabled: '1', upload: '40000', download: '15000',
      qdisc: 'fq_codel', script: 'simple.qos', linklayer: 'ethernet', overhead: '44',
    },
    {
      '.type': 'queue', '.name': 'wan_q', interface: 'eth0',
      enabled: '1', upload: '20000', download: '100000',
    },
  ];
  await h.mount();

  const guest = h.uci.get('network', 'guest');

  // 1. Edit unrelated field (lease time) -> zero sqm writes!
  h.networks.edit(guest);
  h.uci.ops.length = 0;
  setInput(findRow(h.drawer.box, 'Lease Time').querySelector('input'), '2h');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  assert.equal(
    h.uci.ops.some(([op, cfg]) => (op === 'set' || op === 'unset' || op === 'add' || op === 'remove') && cfg === 'sqm'),
    false,
    'unchanged bandwidth limit stages nothing to sqm'
  );

  // 2. Edit only Download limit -> untouched options and download rate preserved
  h.networks.edit(guest);
  findButton(h.drawer.box, 'Advanced').click();
  h.uci.ops.length = 0;
  setInput(findRow(h.drawer.box, 'Download limit (Mbit/s)').querySelector('input'), '50');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  const q = h.uci.get('sqm', 'custom_guest');
  assert.equal(q.upload, '50000');
  assert.equal(q.download, '15000');
  assert.equal(q.qdisc, 'fq_codel');
  assert.equal(q.script, 'simple.qos');
  assert.equal(q.linklayer, 'ethernet');
  assert.equal(q.overhead, '44');
  assert.deepEqual(
    h.uci.ops.filter(([op, cfg]) => op === 'set' && cfg === 'sqm'),
    [['set', 'sqm', 'custom_guest', 'upload', '50000']]
  );

  // 3. Toggle off -> disables queue without deleting rates
  h.networks.edit(guest);
  findButton(h.drawer.box, 'Advanced').click();
  setCheck(findRow(h.drawer.box, 'Bandwidth Limit').querySelector('input'), false);
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(h.uci.get('sqm', 'custom_guest', 'enabled'), '0');
  assert.equal(h.uci.get('sqm', 'custom_guest', 'upload'), '50000');
  assert.equal(h.uci.get('sqm', 'custom_guest', 'download'), '15000');

  // 4. Re-enable, then delete network -> disables guest queue, leaves WAN queue active
  h.networks.edit(guest);
  findButton(h.drawer.box, 'Advanced').click();
  setCheck(findRow(h.drawer.box, 'Bandwidth Limit').querySelector('input'), true);
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  assert.equal(h.uci.get('sqm', 'custom_guest', 'enabled'), '1');

  h.networks.remove('guest');
  assert.equal(h.uci.get('network', 'br_guest_dev'), null);
  assert.equal(h.uci.get('sqm', 'custom_guest', 'enabled'), '0');
  assert.equal(h.uci.get('sqm', 'wan_q', 'enabled'), '1', 'unrelated WAN queue untouched');
});

test('VLAN device rename migrates sqm queue interface (both enabled and disabled) and works with DHCP/IPv6 off', async () => {
  const h = makeHarness();
  h.uci.store.sqm = [
    { '.type': 'queue', '.name': 'br_lan_20', interface: 'br-lan.20', enabled: '1', upload: '20000', download: '5000' },
  ];
  await h.mount();

  // iot has no DHCP section and no IPv6 -> triggers early return after network staging in save()
  const iot = h.uci.get('network', 'iot');
  h.networks.edit(iot);
  setInput(findRow(h.drawer.box, 'VLAN ID').querySelector('input'), '30');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(h.uci.get('network', 'iot', 'device'), 'br-lan.30');
  assert.equal(h.uci.get('sqm', 'br_lan_20', 'interface'), 'br-lan.30');
  assert.equal(h.uci.get('sqm', 'br_lan_20', 'enabled'), '1');
  assert.equal(h.uci.get('sqm', 'br_lan_20', 'upload'), '20000');

  // Also migrate interface when queue is disabled and VLAN changes again (30 -> 40)
  h.uci.set('sqm', 'br_lan_20', 'enabled', '0');
  h.networks.edit(h.uci.get('network', 'iot'));
  setInput(findRow(h.drawer.box, 'VLAN ID').querySelector('input'), '40');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(h.uci.get('network', 'iot', 'device'), 'br-lan.40');
  assert.equal(h.uci.get('sqm', 'br_lan_20', 'interface'), 'br-lan.40');
  assert.equal(h.uci.get('sqm', 'br_lan_20', 'enabled'), '0');
});

test('creating a new network with Bandwidth Limit stages the queue on its resolved device', async () => {
  const h = makeHarness();
  await h.mount();

  h.networks.edit(null);
  setInput(findRow(h.drawer.box, 'Name').querySelector('input'), 'kids');
  setInput(findRow(h.drawer.box, 'Gateway IP/Subnet').querySelector('input'), '192.168.30.1/24');
  setInput(findRow(h.drawer.box, 'VLAN ID').querySelector('input'), '30');
  findButton(h.drawer.box, 'Advanced').click();
  setCheck(findRow(h.drawer.box, 'Bandwidth Limit').querySelector('input'), true);
  setInput(findRow(h.drawer.box, 'Download limit (Mbit/s)').querySelector('input'), '15');
  setInput(findRow(h.drawer.box, 'Upload limit (Mbit/s)').querySelector('input'), '5');
  findButton(h.drawer.box, 'Create').click();
  await tick();

  assert.equal(h.uci.get('network', 'kids', 'device'), 'br-lan.30');
  const q = h.uci.get('sqm', 'br_lan_30');
  assert.ok(q);
  assert.equal(q.interface, 'br-lan.30');
  assert.equal(q.upload, '15000');
  assert.equal(q.download, '5000');
  assert.equal(q.enabled, '1');
});

test('validation rejects blank pair, zero, negative, out-of-range, and invalid strings; accepts 0.1..10000', async () => {
  const h = makeHarness();
  await h.mount();

  h.networks.edit(h.uci.get('network', 'guest'));
  findButton(h.drawer.box, 'Advanced').click();

  const toggle = findRow(h.drawer.box, 'Bandwidth Limit').querySelector('input');
  const downRow = findRow(h.drawer.box, 'Download limit (Mbit/s)');
  const upRow = findRow(h.drawer.box, 'Upload limit (Mbit/s)');
  const downInput = downRow.querySelector('input');
  const upInput = upRow.querySelector('input');
  const apply = findButton(h.drawer.box, 'Apply Changes');

  setCheck(toggle, true);

  // 1. Both blank -> rejected
  apply.click();
  await tick();
  assert.equal(h.uci.saves, 0);
  assert.ok(downRow.classList.contains('u-invalid'));
  assert.match(downRow.querySelector('.u-ferr').textContent, /at least one/i);

  // 2. Invalid rate values -> rejected
  for (const bad of ['0', '0.05', '-10', '10000.1', '10001', 'abc', '25m', '1.2345']) {
    setInput(downInput, bad);
    setInput(upInput, '');
    apply.click();
    await tick();
    assert.equal(h.uci.saves, 0, `expected "${bad}" to fail validation`);
    assert.ok(downRow.classList.contains('u-invalid'), `expected u-invalid for "${bad}"`);
  }

  // 3. Lower bound 0.1 and upper bound 10000 -> accepted
  setInput(downInput, '0.1');
  setInput(upInput, '10000');
  apply.click();
  await tick();
  assert.equal(h.uci.saves, 1);
  assert.equal(h.uci.get('sqm', 'br_guest', 'upload'), '100');
  assert.equal(h.uci.get('sqm', 'br_guest', 'download'), '10000000');
});

test('gracefully hides Bandwidth Limit when cortex.sqm is absent, sqm config missing, or interface is Tailscale', async () => {
  // 1. cortex.sqm physically absent
  const absent = makeHarness({ sqmPresent: false });
  await absent.mount();
  assert.equal(absent.networks.haveSqm, false);
  assert.equal(absent.networks.sqm, null);
  assert.equal(absent.calls.loadOpt.some((names) => names.includes('sqm')), false);

  absent.networks.edit(absent.uci.get('network', 'guest'));
  assert.equal(findRow(absent.drawer.box, 'Bandwidth Limit'), undefined);
  setInput(findRow(absent.drawer.box, 'Lease Time').querySelector('input'), '3h');
  findButton(absent.drawer.box, 'Apply Changes').click();
  await tick();
  absent.networks.remove('guest');
  assert.equal(absent.uci.ops.some(([, cfg]) => cfg === 'sqm'), false, 'zero sqm UCI calls when absent');

  // 2. cortex.sqm present, but /etc/config/sqm missing
  const noCfg = makeHarness({ sqmPresent: true, haveSqmConfig: false });
  await noCfg.mount();
  assert.equal(noCfg.networks.haveSqm, false);
  assert.equal(noCfg.networks.sqm, null);
  noCfg.networks.edit(noCfg.uci.get('network', 'guest'));
  assert.equal(findRow(noCfg.drawer.box, 'Bandwidth Limit'), undefined);

  // 3. Tailscale / unmanaged interface hidden even when sqm is available
  const ts = makeHarness({ sqmPresent: true, haveSqmConfig: true });
  ts.uci.store.network.push({ '.type': 'interface', '.name': 'tailscale', proto: 'none', device: 'tailscale0' });
  await ts.mount();
  assert.equal(ts.networks.haveSqm, true);
  ts.networks.edit(ts.uci.get('network', 'tailscale'));
  assert.equal(findRow(ts.drawer.box, 'Bandwidth Limit'), undefined);
});

test('Dashboard sqm.widget() isolates WAN queues from Guest/LAN bandwidth caps', async () => {
  // 1. Only a Guest LAN cap active -> Dashboard card shows Off (not mislabeled as WAN)
  const guestOnly = makeHarness();
  guestOnly.uci.store.sqm = [
    { '.type': 'queue', '.name': 'br_guest', interface: 'br-guest', enabled: '1', upload: '25000', download: '10000' },
  ];
  await guestOnly.sqm.load();
  const dashSnap = {
    wans: [{ interface: 'wan', proto: 'dhcp', device: 'eth0', l3_device: 'eth0', up: true }],
    lan: { interface: 'lan', device: 'br-lan', l3_device: 'br-lan' },
    ifaces: [
      { interface: 'wan', proto: 'dhcp', device: 'eth0', l3_device: 'eth0' },
      { interface: 'lan', proto: 'static', device: 'br-lan', l3_device: 'br-lan' },
      { interface: 'guest', proto: 'static', device: 'br-guest', l3_device: 'br-guest' },
    ],
    netcfg: {
      wan: { '.type': 'interface', '.name': 'wan', proto: 'dhcp', device: 'eth0' },
      lan: { '.type': 'interface', '.name': 'lan', proto: 'static', device: 'br-lan' },
      guest: { '.type': 'interface', '.name': 'guest', proto: 'static', device: 'br-guest' },
    },
  };
  const offCard = guestOnly.sqm.widget({ haveSqm: true, snap: dashSnap });
  assert.match(offCard.textContent, /Off/);
  assert.match(offCard.textContent, /Turn on Smart Queues/);
  assert.doesNotMatch(offCard.textContent, /br-guest/);

  // 2. Guest LAN cap listed FIRST + WAN PPPoE queue listed SECOND -> picks WAN queue
  const both = makeHarness();
  both.uci.store.sqm = [
    { '.type': 'queue', '.name': 'br_guest', interface: 'br-guest', enabled: '1', upload: '25000', download: '10000' },
    { '.type': 'queue', '.name': 'pppoe_wan', interface: 'pppoe-wan', enabled: '1', download: '100000', upload: '20000' },
  ];
  await both.sqm.load();
  const pppSnap = {
    wans: [{ interface: 'wan', proto: 'pppoe', device: 'eth0', l3_device: 'pppoe-wan', up: true }],
    ifaces: [
      { interface: 'wan', proto: 'pppoe', device: 'eth0', l3_device: 'pppoe-wan' },
      { interface: 'guest', proto: 'static', device: 'br-guest', l3_device: 'br-guest' },
    ],
    netcfg: {
      wan: { '.type': 'interface', '.name': 'wan', proto: 'pppoe', device: 'eth0' },
      guest: { '.type': 'interface', '.name': 'guest', proto: 'static', device: 'br-guest' },
    },
  };
  const wanCard = both.sqm.widget({ haveSqm: true, snap: pppSnap });
  assert.match(wanCard.textContent, /Active/);
  assert.match(wanCard.textContent, /Smart Queues on pppoe-wan: ↓ 100, ↑ 20 Mbit\/s/);

  // 3. Non-bridge LAN device (eth2 static) capped, no WAN queue -> Dashboard card shows Off
  const ethLan = makeHarness({
    uciData: {
      network: [
        { '.type': 'interface', '.name': 'wan', proto: 'dhcp', device: 'eth0' },
        { '.type': 'interface', '.name': 'iot', proto: 'static', device: 'eth2' },
      ],
      firewall: [
        { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'] },
      ],
      sqm: [
        { '.type': 'queue', '.name': 'eth2', interface: 'eth2', enabled: '1', upload: '15000', download: '5000' },
      ],
    },
  });
  await ethLan.sqm.load();
  const ethLanCard = ethLan.sqm.widget({ haveSqm: true });
  assert.match(ethLanCard.textContent, /Off/);
  assert.doesNotMatch(ethLanCard.textContent, /eth2/);

  // 4. Bridged WAN (br-wan) with SQM enabled -> still recognized as WAN Active
  const bridgedWan = makeHarness({
    uciData: {
      network: [],
      firewall: [],
      sqm: [
        { '.type': 'queue', '.name': 'br_guest', interface: 'br-guest', enabled: '1', upload: '10000', download: '5000' },
        { '.type': 'queue', '.name': 'br_wan', interface: 'br-wan', enabled: '1', download: '200000', upload: '50000' },
      ],
    },
  });
  await bridgedWan.sqm.load();
  const brWanCard = bridgedWan.sqm.widget({
    haveSqm: true,
    snap: {
      wans: [{ interface: 'wan', proto: 'dhcp', device: 'br-wan', l3_device: 'br-wan', up: true }],
      ifaces: [],
      netcfg: {},
    },
  });
  assert.match(brWanCard.textContent, /Active/);
  assert.match(brWanCard.textContent, /Smart Queues on br-wan: ↓ 200, ↑ 50 Mbit\/s/);
});


test('WiFi-only networks (new, existing, or VLAN cleared) stage a real empty bridge only when Bandwidth Limit is enabled', async () => {
  // 1. Brand-new WiFi-only network (empty VLAN ID) with Bandwidth Limit ON -> creates br-kids bridge + binds device + shapes br-kids
  const h = makeHarness();
  await h.mount();

  h.networks.edit(null);
  setInput(findRow(h.drawer.box, 'Name').querySelector('input'), 'kids');
  setInput(findRow(h.drawer.box, 'Gateway IP/Subnet').querySelector('input'), '192.168.30.1/24');
  findButton(h.drawer.box, 'Advanced').click();
  setCheck(findRow(h.drawer.box, 'Bandwidth Limit').querySelector('input'), true);
  setInput(findRow(h.drawer.box, 'Download limit (Mbit/s)').querySelector('input'), '15');
  setInput(findRow(h.drawer.box, 'Upload limit (Mbit/s)').querySelector('input'), '5');
  findButton(h.drawer.box, 'Create').click();
  await tick();

  assert.equal(h.uci.get('network', 'kids', 'device'), 'br-kids');
  const brKids = h.uci.sections('network', 'device').find((d) => d.name === 'br-kids');
  assert.ok(brKids, 'real bridge device created for WiFi-only network');
  assert.equal(brKids.type, 'bridge');
  assert.equal(brKids.bridge_empty, '1');
  const qKids = h.uci.get('sqm', 'br_kids');
  assert.ok(qKids);
  assert.equal(qKids.interface, 'br-kids');
  assert.equal(qKids.upload, '15000');
  assert.equal(qKids.download, '5000');
  assert.equal(qKids.enabled, '1');

  // 2. Brand-new WiFi-only network with Bandwidth Limit OFF -> leaves device unset and creates no bridge/sqm
  h.networks.edit(null);
  setInput(findRow(h.drawer.box, 'Name').querySelector('input'), 'plain');
  setInput(findRow(h.drawer.box, 'Gateway IP/Subnet').querySelector('input'), '192.168.31.1/24');
  findButton(h.drawer.box, 'Create').click();
  await tick();

  assert.equal(h.uci.get('network', 'plain', 'device'), null);
  assert.equal(h.uci.sections('network', 'device').some((d) => d.name === 'br-plain'), false);
  assert.equal(h.uci.sections('sqm', 'queue').some((q) => q.interface === 'br-plain'), false);

  // 3. Existing device-less static network enabling Bandwidth Limit skips wired br-plain and picks br-plain2
  h.uci.store.network.push({ '.type': 'device', '.name': 'wired_plain', name: 'br-plain', type: 'bridge', ports: ['lan4'] });
  h.networks.edit(h.uci.get('network', 'plain'));
  findButton(h.drawer.box, 'Advanced').click();
  setCheck(findRow(h.drawer.box, 'Bandwidth Limit').querySelector('input'), true);
  setInput(findRow(h.drawer.box, 'Download limit (Mbit/s)').querySelector('input'), '12');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(h.uci.get('network', 'plain', 'device'), 'br-plain2');
  assert.deepEqual(h.uci.get('network', 'wired_plain', 'ports'), ['lan4'], 'wired bridge untouched');
  assert.equal(h.uci.get('sqm', 'br_plain2', 'interface'), 'br-plain2');
  assert.equal(h.uci.get('sqm', 'br_plain2', 'upload'), '12000');
  assert.equal(h.uci.get('sqm', 'br_plain2', 'download'), '0');

  // 4. Clearing VLAN ID on an active capped network creates a real bridge and migrates its queue
  const hClear = makeHarness();
  hClear.uci.store.sqm = [
    { '.type': 'queue', '.name': 'br_lan_20', interface: 'br-lan.20', enabled: '1', upload: '20000', download: '5000' },
  ];
  await hClear.mount();
  hClear.networks.edit(hClear.uci.get('network', 'iot'));
  setInput(findRow(hClear.drawer.box, 'VLAN ID').querySelector('input'), '');
  findButton(hClear.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(hClear.uci.get('network', 'iot', 'device'), 'br-iot');
  assert.ok(hClear.uci.sections('network', 'device').some((d) => d.name === 'br-iot' && d.type === 'bridge' && d.bridge_empty === '1'));
  assert.equal(hClear.uci.get('sqm', 'br_lan_20', 'interface'), 'br-iot');
  assert.equal(hClear.uci.get('sqm', 'br_lan_20', 'enabled'), '1');
});

test('moving a capped VLAN keeps the source queue for other networks', async () => {
  const h = makeHarness();
  h.uci.store.network.push({ '.type': 'interface', '.name': 'iot2', device: 'br-lan.20', proto: 'static' });
  const source = { '.type': 'queue', '.name': 'shared', interface: 'br-lan.20', enabled: '1', upload: '20000', download: '5000' };
  h.uci.store.sqm = [{ ...source }];
  await h.mount();
  h.networks.edit(h.uci.get('network', 'iot'));
  setInput(findRow(h.drawer.box, 'VLAN ID').querySelector('input'), '');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  assert.deepEqual(h.uci.get('sqm', 'shared'), source);
  assert.equal(h.uci.get('sqm', 'br_iot', 'upload'), '20000');
  h.sqm.netSave('iot', 'br-iot', { bwLimit: false }, { q: 'shared', bwLimit: true });
  assert.deepEqual(h.uci.get('sqm', 'shared'), source);
});

test('disabling a cap while removing its bridge leaves no orphan queue', async () => {
  const h = makeHarness();
  h.uci.store.sqm = [
    { '.type': 'queue', '.name': 'old', interface: 'br-guest', enabled: '1', upload: '20000' },
    { '.type': 'queue', '.name': 'dest', interface: 'br-lan.30', enabled: '0', upload: '5000' },
  ];
  await h.mount();
  h.networks.edit(h.uci.get('network', 'guest'));
  setInput(findRow(h.drawer.box, 'VLAN ID').querySelector('input'), '30');
  findButton(h.drawer.box, 'Advanced').click();
  setCheck(findRow(h.drawer.box, 'Bandwidth Limit').querySelector('input'), false);
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  assert.equal(h.uci.get('network', 'br_guest_dev'), null);
  assert.equal(h.uci.get('sqm', 'old'), null);
  assert.equal(h.uci.get('sqm', 'dest', 'upload'), '5000');
});

test('custom bridges and parents of implicit VLANs are not disposable', async () => {
  const h = makeHarness();
  await h.mount();
  const guest = h.uci.get('network', 'guest');
  h.uci.store.network.push({ '.type': 'interface', '.name': 'child', device: 'br-guest.10' });
  assert.equal(h.networks.emptyBridgeOf(guest), null);
  h.uci.store.network.pop();
  h.uci.set('network', 'br_guest_dev', 'stp', '1');
  assert.equal(h.networks.emptyBridgeOf(guest), null);
  h.uci.unset('network', 'guest', 'device');
  h.uci.store.network.push({ '.type': 'bridge-vlan', device: 'br-guest2', vlan: '7' });
  assert.equal(h.networks.ensureBridge('guest'), 'br-guest3');
  h.uci.store.network.push({ '.type': 'interface', '.name': 'shared', device: 'br-guest3' });
  h.networks.remove('guest');
  assert.ok(h.uci.sections('network', 'device').some((d) => d.name === 'br-guest3'));
});

test('netSave handles disabled queue with missing direction, equivalent formatting, stale b.q, duplicate queues, and sid collisions', async () => {
  // 1. Existing disabled queue with upload='25000' and MISSING download -> toggling ON writes download='0' and enabled='1' without touching upload
  const h = makeHarness();
  h.uci.store.sqm = [
    { '.type': 'queue', '.name': 'br_guest', interface: 'br-guest', enabled: '0', upload: '25000' },
  ];
  await h.mount();

  const guest = h.uci.get('network', 'guest');
  assert.deepEqual(h.sqm.netExtras(guest, 'guest'), { q: 'br_guest', bwLimit: false, bwDown: '25', bwUp: '' });

  h.networks.edit(guest);
  findButton(h.drawer.box, 'Advanced').click();
  h.uci.ops.length = 0;
  setCheck(findRow(h.drawer.box, 'Bandwidth Limit').querySelector('input'), true);
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(h.uci.get('sqm', 'br_guest', 'enabled'), '1');
  assert.equal(h.uci.get('sqm', 'br_guest', 'upload'), '25000');
  assert.equal(h.uci.get('sqm', 'br_guest', 'download'), '0');
  assert.deepEqual(
    h.uci.ops.filter(([op, cfg]) => op === 'set' && cfg === 'sqm'),
    [
      ['set', 'sqm', 'br_guest', 'download', '0'],
      ['set', 'sqm', 'br_guest', 'enabled', '1'],
    ]
  );

  // 2. Saving with numerically equivalent rate ('25.0' vs '25') stages zero sqm writes
  h.networks.edit(guest);
  findButton(h.drawer.box, 'Advanced').click();
  h.uci.ops.length = 0;
  setInput(findRow(h.drawer.box, 'Download limit (Mbit/s)').querySelector('input'), '25.0');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  assert.equal(h.uci.ops.some(([op, cfg]) => op === 'set' && cfg === 'sqm'), false);

  // 3. Multiple enabled queues on same interface -> toggling OFF disables ALL of them
  h.uci.store.sqm.push({ '.type': 'queue', '.name': 'extra_guest', interface: 'br-guest', enabled: '1', upload: '9000', download: '9000' });
  h.networks.edit(guest);
  findButton(h.drawer.box, 'Advanced').click();
  setCheck(findRow(h.drawer.box, 'Bandwidth Limit').querySelector('input'), false);
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  assert.equal(h.uci.get('sqm', 'br_guest', 'enabled'), '0');
  assert.equal(h.uci.get('sqm', 'extra_guest', 'enabled'), '0');

  // 4. Stale b.q deleted before save does not throw and falls back cleanly
  const hStale = makeHarness();
  await hStale.mount();
  assert.doesNotThrow(() => {
    hStale.sqm.netSave('guest', 'br-guest', { bwLimit: true, bwDown: '20', bwUp: '' }, { q: 'deleted_sid', bwLimit: false, bwDown: '', bwUp: '' });
  });
  assert.equal(hStale.uci.get('sqm', 'br_guest', 'enabled'), '1');
  assert.equal(hStale.uci.get('sqm', 'br_guest', 'upload'), '20000');

  // 5. VLAN migration disables competing active queue on target, avoids duplicating disabled queues, and sid collision uses anonymous sid
  const hMig = makeHarness();
  hMig.uci.store.sqm = [
    { '.type': 'queue', '.name': 'br_lan_20', interface: 'br-lan.20', enabled: '1', upload: '20000', download: '5000' },
    { '.type': 'queue', '.name': 'stale_30', interface: 'br-lan.30', enabled: '1', upload: '99000', download: '99000' },
  ];
  await hMig.mount();
  hMig.networks.edit(hMig.uci.get('network', 'iot'));
  setInput(findRow(hMig.drawer.box, 'VLAN ID').querySelector('input'), '30');
  findButton(hMig.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(hMig.uci.get('sqm', 'br_lan_20', 'interface'), 'br-lan.30');
  assert.equal(hMig.uci.get('sqm', 'br_lan_20', 'enabled'), '1');
  assert.equal(hMig.uci.get('sqm', 'stale_30', 'enabled'), '0', 'competing active queue on target VLAN disabled');

  // Creating a new VLAN 20 network now collides with sid 'br_lan_20' (which now owns br-lan.30) -> allocates anonymous sid without clobbering br_lan_20
  hMig.networks.edit(null);
  setInput(findRow(hMig.drawer.box, 'Name').querySelector('input'), 'cam');
  setInput(findRow(hMig.drawer.box, 'Gateway IP/Subnet').querySelector('input'), '192.168.40.1/24');
  setInput(findRow(hMig.drawer.box, 'VLAN ID').querySelector('input'), '20');
  findButton(hMig.drawer.box, 'Advanced').click();
  setCheck(findRow(hMig.drawer.box, 'Bandwidth Limit').querySelector('input'), true);
  setInput(findRow(hMig.drawer.box, 'Download limit (Mbit/s)').querySelector('input'), '8');
  findButton(hMig.drawer.box, 'Create').click();
  await tick();

  assert.equal(hMig.uci.get('sqm', 'br_lan_20', 'interface'), 'br-lan.30', 'existing migrated section untouched');
  const camQ = hMig.uci.sections('sqm', 'queue').find((x) => x.interface === 'br-lan.20');
  assert.ok(camQ && camQ['.name'] !== 'br_lan_20', 'allocated non-colliding anonymous sid');
  assert.equal(camQ.upload, '8000');
  assert.equal(camQ.download, '0');
  assert.equal(camQ.enabled, '1');

  // Migrating a disabled queue onto a target that already has a queue does not create a duplicate disabled orphan
  const hDup = makeHarness();
  hDup.uci.store.sqm = [
    { '.type': 'queue', '.name': 'br_lan_20', interface: 'br-lan.20', enabled: '0', upload: '20000', download: '5000' },
    { '.type': 'queue', '.name': 'br_lan_30', interface: 'br-lan.30', enabled: '0', upload: '10000', download: '2000' },
  ];
  await hDup.mount();
  hDup.networks.edit(hDup.uci.get('network', 'iot'));
  setInput(findRow(hDup.drawer.box, 'VLAN ID').querySelector('input'), '30');
  findButton(hDup.drawer.box, 'Apply Changes').click();
  await tick();
  assert.equal(hDup.uci.sections('sqm', 'queue').filter((x) => x.interface === 'br-lan.30').length, 1);
});

test('Dashboard sqm.widget() recognizes Wi-Fi WAN, VLAN WAN, and custom static uplink while ignoring LAN VLAN caps', async () => {
  // 1. Wi-Fi WAN (wwan on phy0-sta0) + Guest cap -> picks phy0-sta0
  const wifiWan = makeHarness({
    uciData: {
      network: [],
      firewall: [],
      sqm: [
        { '.type': 'queue', '.name': 'br_guest', interface: 'br-guest', enabled: '1', upload: '20000', download: '10000' },
        { '.type': 'queue', '.name': 'wwan_q', interface: 'phy0-sta0', enabled: '1', download: '80000', upload: '15000' },
      ],
    },
  });
  await wifiWan.sqm.load();
  const wifiCard = wifiWan.sqm.widget({
    haveSqm: true,
    snap: {
      wans: [{ interface: 'wwan', proto: 'dhcp', device: 'phy0-sta0', l3_device: 'phy0-sta0', up: true }],
      uplink: { kind: 'wifi', device: 'phy0-sta0', iface: { interface: 'wwan', l3_device: 'phy0-sta0' } },
      ifaces: [
        { interface: 'wwan', proto: 'dhcp', device: 'phy0-sta0', l3_device: 'phy0-sta0' },
        { interface: 'guest', proto: 'static', device: 'br-guest', l3_device: 'br-guest' },
      ],
      netcfg: {
        wwan: { '.type': 'interface', proto: 'dhcp' },
        guest: { '.type': 'interface', proto: 'static', device: 'br-guest' },
      },
    },
  });
  assert.match(wifiCard.textContent, /Active/);
  assert.match(wifiCard.textContent, /Smart Queues on phy0-sta0: ↓ 80, ↑ 15 Mbit\/s/);

  // 2. WAN VLAN (eth0.20) + LAN VLAN cap (br-lan.20) -> Active on eth0.20; with WAN queue off -> Off
  const vlanWan = makeHarness({
    uciData: {
      network: [],
      firewall: [],
      sqm: [
        { '.type': 'queue', '.name': 'br_lan_20', interface: 'br-lan.20', enabled: '1', upload: '10000', download: '5000' },
        { '.type': 'queue', '.name': 'eth0_20', interface: 'eth0.20', enabled: '1', download: '300000', upload: '100000' },
      ],
    },
  });
  await vlanWan.sqm.load();
  const vlanSnap = {
    wans: [{ interface: 'wan', proto: 'dhcp', device: 'eth0.20', l3_device: 'eth0.20', up: true }],
    ifaces: [
      { interface: 'wan', proto: 'dhcp', device: 'eth0.20', l3_device: 'eth0.20' },
      { interface: 'iot', proto: 'static', device: 'br-lan.20', l3_device: 'br-lan.20' },
    ],
    netcfg: {
      wan: { '.type': 'interface', '.name': 'wan', proto: 'dhcp', device: 'eth0.20' },
      iot: { '.type': 'interface', '.name': 'iot', proto: 'static', device: 'br-lan.20' },
    },
  };
  assert.match(vlanWan.sqm.widget({ haveSqm: true, snap: vlanSnap }).textContent, /Smart Queues on eth0\.20: ↓ 300, ↑ 100 Mbit\/s/);

  vlanWan.uci.set('sqm', 'eth0_20', 'enabled', '0');
  const vlanOff = vlanWan.sqm.widget({ haveSqm: true, snap: vlanSnap });
  assert.match(vlanOff.textContent, /Off/);
  assert.doesNotMatch(vlanOff.textContent, /br-lan\.20/);

  const local = { interface: 'wan_6', device: 'eth1.6', proto: 'static' };
  const snap = { wans: [local], ifaces: [local], netcfg: { wan_6: { ...local, '.type': 'interface' } } };
  const cap = { interface: 'eth1.6', enabled: '1' };
  assert.equal(vlanWan.sqm._wanQueue([cap], { snap }), null);
  snap.netcfg.wan_6.gateway = '192.0.2.1';
  assert.equal(vlanWan.sqm._wanQueue([cap], { snap }), cap);

  // 3. Custom-named static WAN recognized via snap.uplink even without firewall UCI loaded
  const staticWan = makeHarness({
    uciData: {
      network: [],
      firewall: [],
      sqm: [
        { '.type': 'queue', '.name': 'br_guest', interface: 'br-guest', enabled: '1', upload: '10000', download: '5000' },
        { '.type': 'queue', '.name': 'fiber_q', interface: 'eth0.100', enabled: '1', download: '500000', upload: '250000' },
      ],
    },
  });
  await staticWan.sqm.load();
  const staticCard = staticWan.sqm.widget({
    haveSqm: true,
    snap: {
      wans: [],
      uplink: { kind: 'wan', device: 'eth0.100', iface: { interface: 'fiber', device: 'eth0.100', l3_device: 'eth0.100' } },
      ifaces: [
        { interface: 'fiber', proto: 'static', device: 'eth0.100', l3_device: 'eth0.100' },
      ],
      netcfg: {
        fiber: { '.type': 'interface', proto: 'static', device: 'eth0.100', gateway: '198.51.100.1' },
      },
    },
  });
  assert.match(staticCard.textContent, /Active/);
  assert.match(staticCard.textContent, /Smart Queues on eth0\.100: ↓ 500, ↑ 250 Mbit\/s/);
});


test('legacy ifname bindings: single ifname shapes directly without creating a bridge; multi/unsupported ifname hides control', async () => {
  const h = makeHarness();

  // Unit coverage on sqm.netIface
  assert.equal(h.sqm.netIface({ '.name': 'guest', proto: 'static', ifname: 'eth0.30' }, 'guest'), 'eth0.30');
  assert.equal(h.sqm.netIface({ '.name': 'guest', proto: 'static', ifname: ['eth0.30'] }, 'guest'), 'eth0.30');
  assert.equal(h.sqm.netIface({ '.name': 'guest', proto: 'static', device: 'br-guest', ifname: 'eth0.30' }, 'guest'), 'br-guest');
  assert.equal(h.sqm.netIface({ '.name': 'guest', proto: 'static', type: 'bridge', ifname: 'eth0.30 eth0.31' }, 'guest'), 'br-guest');
  assert.equal(h.sqm.netIface({ '.name': 'guest', proto: 'static', ifname: 'eth0.30 eth0.31' }, 'guest'), null);
  assert.equal(h.sqm.netIface({ '.name': 'guest', proto: 'static', ifname: ['eth0.30', 'eth0.31'] }, 'guest'), null);
  assert.equal(h.sqm.netIface({ '.name': 'guest', proto: 'static', ifname: '@lan' }, 'guest'), null);
  assert.equal(h.sqm.netIface({ '.name': 'guest', proto: 'static', ifname: 'tailscale0' }, 'guest'), null);
  assert.equal(h.sqm.netIface({ '.name': 'guest', proto: 'static', ifname: 'lo' }, 'guest'), null);

  // 1. Static wired guest with legacy single ifname='eth0.30' and no device
  const hSingle = makeHarness({
    uciData: {
      system: [{ '.type': 'system', '.name': 'cfg01', hostname: 'Gateway' }],
      network: [
        { '.type': 'interface', '.name': 'loopback', device: 'lo', proto: 'static', ipaddr: '127.0.0.1', netmask: '255.0.0.0' },
        { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1', 'lan2'] },
        { '.type': 'interface', '.name': 'lan', device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
        { '.type': 'interface', '.name': 'guest', ifname: 'eth0.30', proto: 'static', ipaddr: '192.168.30.1', netmask: '255.255.255.0' },
        { '.type': 'interface', '.name': 'wan', device: 'eth0', proto: 'dhcp' },
      ],
      dhcp: [
        { '.type': 'dhcp', '.name': 'guest', interface: 'guest', start: '100', limit: '150', leasetime: '1h' },
      ],
      firewall: [
        { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
        { '.type': 'zone', '.name': 'z_guest', name: 'net_guest', network: ['guest'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
        { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
      ],
      sqm: [],
    },
  });
  await hSingle.mount();

  hSingle.networks.edit(hSingle.uci.get('network', 'guest'));
  assert.equal(findRow(hSingle.drawer.box, 'VLAN ID'), undefined, 'legacy wired ifname network is not treated as WiFi-only');
  findButton(hSingle.drawer.box, 'Advanced').click();
  const bwRow = findRow(hSingle.drawer.box, 'Bandwidth Limit');
  assert.ok(bwRow, 'Bandwidth Limit shown for single legacy ifname');
  setCheck(bwRow.querySelector('input'), true);
  setInput(findRow(hSingle.drawer.box, 'Download limit (Mbit/s)').querySelector('input'), '25');
  setInput(findRow(hSingle.drawer.box, 'Upload limit (Mbit/s)').querySelector('input'), '10');
  findButton(hSingle.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(hSingle.uci.get('network', 'guest', 'device'), null, 'must NOT overwrite device with br-guest');
  assert.equal(hSingle.uci.get('network', 'guest', 'ifname'), 'eth0.30', 'existing ifname preserved');
  assert.equal(hSingle.uci.sections('network', 'device').some((d) => d.name === 'br-guest'), false, 'no empty bridge created');
  const q = hSingle.uci.get('sqm', 'eth0_30');
  assert.ok(q, 'sqm queue targets eth0.30 directly');
  assert.equal(q.interface, 'eth0.30');
  assert.equal(q.upload, '25000');
  assert.equal(q.download, '10000');
  assert.equal(q.enabled, '1');

  // Reopen reads back the queue on eth0.30, Dashboard ignores it as LAN, and remove disables it
  assert.deepEqual(hSingle.sqm.netExtras(hSingle.uci.get('network', 'guest'), 'guest'), {
    q: 'eth0_30', bwLimit: true, bwDown: '25', bwUp: '10',
  });
  assert.match(hSingle.sqm.widget({ haveSqm: true }).textContent, /Off/);
  hSingle.networks.remove('guest');
  assert.equal(hSingle.uci.get('sqm', 'eth0_30', 'enabled'), '0');

  // 2. Unsupported multi-ifname legacy bindings (space-separated string and array) hide Bandwidth Limit and never create a bridge
  for (const multiIfname of ['eth0.30 eth0.31', ['eth0.30', 'eth0.31']]) {
    const hMulti = makeHarness({
      uciData: {
        system: [{ '.type': 'system', '.name': 'cfg01', hostname: 'Gateway' }],
        network: [
          { '.type': 'interface', '.name': 'loopback', device: 'lo', proto: 'static', ipaddr: '127.0.0.1', netmask: '255.0.0.0' },
          { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1', 'lan2'] },
          { '.type': 'interface', '.name': 'lan', device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
          { '.type': 'interface', '.name': 'legacy', ifname: multiIfname, proto: 'static', ipaddr: '192.168.40.1', netmask: '255.255.255.0' },
        ],
        dhcp: [
          { '.type': 'dhcp', '.name': 'legacy', interface: 'legacy', start: '100', limit: '150', leasetime: '1h' },
        ],
        firewall: [
          { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
        ],
        sqm: [],
      },
    });
    await hMulti.mount();
    hMulti.networks.edit(hMulti.uci.get('network', 'legacy'));
    assert.equal(findRow(hMulti.drawer.box, 'Bandwidth Limit'), undefined, 'hidden for multi-ifname legacy binding');
    setInput(findRow(hMulti.drawer.box, 'Lease Time').querySelector('input'), '2h');
    findButton(hMulti.drawer.box, 'Apply Changes').click();
    await tick();
    assert.equal(hMulti.uci.get('network', 'legacy', 'device'), null);
    assert.equal(hMulti.uci.sections('network', 'device').some((d) => d.name === 'br-legacy'), false);

    // Defensive save() guard: even direct call with bwLimit=true must not clobber device
    hMulti.networks.save('legacy', {
      cidr: '192.168.40.1/24', dhcp: 'server', start: '', end: '', dnsmode: 'auto', dns: '', lease: '2h',
      v6: 'off', gateway: '', rdns: '', bwLimit: true, bwDown: '10', bwUp: '',
    });
    assert.equal(hMulti.uci.get('network', 'legacy', 'device'), null);
    assert.equal(hMulti.uci.sections('network', 'device').some((d) => d.name === 'br-legacy'), false);
    assert.equal(hMulti.uci.sections('sqm', 'queue').length, 0);
  }
});

test('clearing VLAN with a cap keeps VLAN ID editable on reopen and cleans up empty bridge when reassigned back to a VLAN', async () => {
  const h = makeHarness();
  h.uci.store.sqm = [
    { '.type': 'queue', '.name': 'br_lan_20', interface: 'br-lan.20', enabled: '1', upload: '20000', download: '5000' },
  ];
  await h.mount();

  // 1. Clear VLAN 20 on capped iot -> creates empty br-iot and migrates SQM queue to br-iot
  h.networks.edit(h.uci.get('network', 'iot'));
  setInput(findRow(h.drawer.box, 'VLAN ID').querySelector('input'), '');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(h.uci.get('network', 'iot', 'device'), 'br-iot');
  assert.ok(h.uci.sections('network', 'device').some((d) => d.name === 'br-iot' && d.type === 'bridge' && d.bridge_empty === '1'));
  assert.equal(h.uci.get('sqm', 'br_lan_20', 'interface'), 'br-iot');
  assert.equal(h.uci.get('sqm', 'br_lan_20', 'enabled'), '1');

  // 2. Reopen iot -> VLAN ID input MUST still be visible and editable
  h.networks.edit(h.uci.get('network', 'iot'));
  const vlanRow = findRow(h.drawer.box, 'VLAN ID');
  assert.ok(vlanRow, 'VLAN ID field remains visible for empty WiFi-only bridge');
  const vlanInput = vlanRow.querySelector('input');
  assert.ok(vlanInput, 'VLAN ID is an editable input');
  assert.equal(vlanInput.value, '');

  // 3. Reassign VLAN 25 -> moves device to br-lan.25, migrates SQM queue, writes bridge-vlan 25, removes orphaned br-iot
  setInput(vlanInput, '25');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(h.uci.get('network', 'iot', 'device'), 'br-lan.25');
  assert.equal(h.uci.sections('network', 'device').some((d) => d.name === 'br-iot'), false, 'orphaned empty br-iot cleaned up');
  assert.ok(h.uci.sections('network', 'bridge-vlan').some((bv) => bv.device === 'br-lan' && bv.vlan === '25'), 'bridge-vlan 25 created');
  assert.equal(h.uci.get('sqm', 'br_lan_20', 'interface'), 'br-lan.25', 'SQM queue migrated to br-lan.25');
  assert.equal(h.uci.get('sqm', 'br_lan_20', 'enabled'), '1');
  assert.equal(h.uci.get('sqm', 'br_lan_20', 'upload'), '20000');
  assert.equal(h.uci.get('sqm', 'br_lan_20', 'download'), '5000');

  // 4. Non-empty (wired) bridge, LAN bridge, and shared empty bridge do NOT expose editable VLAN ID
  h.uci.store.network.push(
    { '.type': 'device', '.name': 'br_wired_dev', name: 'br-wired', type: 'bridge', bridge_empty: '1', ports: ['lan4'] },
    { '.type': 'interface', '.name': 'wired', device: 'br-wired', proto: 'static', ipaddr: '192.168.50.1', netmask: '255.255.255.0' },
    { '.type': 'device', '.name': 'br_shared_dev', name: 'br-shared', type: 'bridge', bridge_empty: '1' },
    { '.type': 'interface', '.name': 'sh1', device: 'br-shared', proto: 'static', ipaddr: '192.168.51.1', netmask: '255.255.255.0' },
    { '.type': 'interface', '.name': 'sh2', device: 'br-shared', proto: 'static', ipaddr: '192.168.52.1', netmask: '255.255.255.0' },
  );

  h.networks.edit(h.uci.get('network', 'wired'));
  assert.equal(findRow(h.drawer.box, 'VLAN ID'), undefined, 'wired bridge with ports has no VLAN ID input');

  h.networks.edit(h.uci.get('network', 'sh1'));
  assert.equal(findRow(h.drawer.box, 'VLAN ID'), undefined, 'shared empty bridge has no VLAN ID input');

  h.networks.edit(h.uci.get('network', 'lan'));
  assert.equal(findRow(h.drawer.box, 'VLAN ID').querySelector('input'), null, 'LAN bridge keeps read-only Default VLAN label');

  // Editing an empty-bridge network (guest on br-guest) without changing VLAN ID preserves br-guest
  h.networks.edit(h.uci.get('network', 'guest'));
  assert.ok(findRow(h.drawer.box, 'VLAN ID')?.querySelector('input'));
  setInput(findRow(h.drawer.box, 'Lease Time').querySelector('input'), '3h');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  assert.equal(h.uci.get('network', 'guest', 'device'), 'br-guest');
  assert.ok(h.uci.sections('network', 'device').some((d) => d.name === 'br-guest'));
});

test('existing out-of-range rate (e.g. upload=50 kbit/s) does not block unrelated edits, preserves exact kbit/s, and still validates edits or re-enabling', async () => {
  // 1. Enabled br-guest queue at upload='50' kbit/s (0.05 Mbit/s): changing only DHCP Lease Time to 2h succeeds with zero sqm writes
  const h = makeHarness();
  h.uci.store.sqm = [
    { '.type': 'queue', '.name': 'br_guest', interface: 'br-guest', enabled: '1', upload: '50', download: '0' },
  ];
  await h.mount();

  h.networks.edit(h.uci.get('network', 'guest'));
  h.uci.ops.length = 0;
  setInput(findRow(h.drawer.box, 'Lease Time').querySelector('input'), '2h');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(h.uci.saves, 1, 'unrelated DHCP edit saves cleanly with untouched 0.05 Mbit/s rate');
  assert.equal(h.uci.get('dhcp', 'guest', 'leasetime'), '2h');
  assert.equal(h.uci.get('sqm', 'br_guest', 'upload'), '50', 'exact original kbit/s preserved');
  assert.equal(h.uci.ops.some(([op, cfg]) => (op === 'set' || op === 'unset') && cfg === 'sqm'), false);

  // 2. Editing only Upload limit while leaving low Download limit (0.05) untouched succeeds and keeps upload='50'
  h.networks.edit(h.uci.get('network', 'guest'));
  findButton(h.drawer.box, 'Advanced').click();
  h.uci.ops.length = 0;
  setInput(findRow(h.drawer.box, 'Upload limit (Mbit/s)').querySelector('input'), '10');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();

  assert.equal(h.uci.saves, 2);
  assert.equal(h.uci.get('sqm', 'br_guest', 'upload'), '50', 'untouched low rate stays exactly 50 kbit/s');
  assert.equal(h.uci.get('sqm', 'br_guest', 'download'), '10000');

  // 3. Editing the low rate itself (to 0.04 or reformatted 0.050) still fails validation
  h.networks.edit(h.uci.get('network', 'guest'));
  findButton(h.drawer.box, 'Advanced').click();
  const downRow = findRow(h.drawer.box, 'Download limit (Mbit/s)');
  const downInput = downRow.querySelector('input');
  for (const edited of ['0.04', '0.050']) {
    setInput(downInput, edited);
    findButton(h.drawer.box, 'Apply Changes').click();
    await tick();
    assert.equal(h.uci.saves, 2, `edited rate "${edited}" must still be rejected`);
    assert.ok(downRow.classList.contains('u-invalid'));
  }

  // 4. Clearing the only set rate (upload='50', download='0') to blank still fails validation
  const hBlank = makeHarness();
  hBlank.uci.store.sqm = [
    { '.type': 'queue', '.name': 'br_guest', interface: 'br-guest', enabled: '1', upload: '50', download: '0' },
  ];
  await hBlank.mount();
  hBlank.networks.edit(hBlank.uci.get('network', 'guest'));
  findButton(hBlank.drawer.box, 'Advanced').click();
  setInput(findRow(hBlank.drawer.box, 'Download limit (Mbit/s)').querySelector('input'), '');
  findButton(hBlank.drawer.box, 'Apply Changes').click();
  await tick();
  assert.equal(hBlank.uci.saves, 0, 'clearing the only rate fails validation');
  assert.ok(findRow(hBlank.drawer.box, 'Download limit (Mbit/s)').classList.contains('u-invalid'));

  // 5. Disabled queue with upload='50' kbit/s: turning Bandwidth Limit ON from disabled MUST validate and reject 0.05
  const hDis = makeHarness();
  hDis.uci.store.sqm = [
    { '.type': 'queue', '.name': 'br_guest', interface: 'br-guest', enabled: '0', upload: '50', download: '0' },
  ];
  await hDis.mount();
  hDis.networks.edit(hDis.uci.get('network', 'guest'));
  findButton(hDis.drawer.box, 'Advanced').click();
  setCheck(findRow(hDis.drawer.box, 'Bandwidth Limit').querySelector('input'), true);
  findButton(hDis.drawer.box, 'Apply Changes').click();
  await tick();
  assert.equal(hDis.uci.saves, 0, 'enabling SQM from disabled validates low rate');
  assert.ok(findRow(hDis.drawer.box, 'Download limit (Mbit/s)').classList.contains('u-invalid'));

  // Fixing to 0.1 Mbit/s allows enabling
  setInput(findRow(hDis.drawer.box, 'Download limit (Mbit/s)').querySelector('input'), '0.1');
  findButton(hDis.drawer.box, 'Apply Changes').click();
  await tick();
  assert.equal(hDis.uci.saves, 1);
  assert.equal(hDis.uci.get('sqm', 'br_guest', 'enabled'), '1');
  assert.equal(hDis.uci.get('sqm', 'br_guest', 'upload'), '100');
});
