// NODE_PATH=.work/tests/node_modules node --test tests/guest-preset.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
String.prototype.format ||= format;

function makeDom(hash = '') {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: `https://router.test/cgi-bin/luci/admin/wifi${hash}`,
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
      else if (val != null) el.setAttribute(key, val);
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
  let seq = 0;
  let saves = 0;
  for (const [cfg, secs] of Object.entries(initial)) {
    store[cfg] = secs.map((s, idx) => ({ ...s, '.index': idx }));
  }
  const list = (cfg) => (store[cfg] ||= []);
  const find = (cfg, sid) => list(cfg).find((s) => s['.name'] === sid);

  return {
    store,
    get saves() { return saves; },
    async load(cfgs) { return [].concat(cfgs); },
    sections(cfg, type) {
      return list(cfg).filter((s) => !type || s['.type'] === type);
    },
    get(cfg, sid, opt) {
      const s = find(cfg, sid);
      if (!s) return null;
      return opt == null ? s : (s[opt] ?? null);
    },
    set(cfg, sid, opt, val) {
      const s = find(cfg, sid);
      if (!s) throw new Error(`Missing section ${cfg}.${sid}`);
      s[opt] = Array.isArray(val) ? val.slice() : val;
    },
    unset(cfg, sid, opt) {
      const s = find(cfg, sid);
      if (s) delete s[opt];
    },
    add(cfg, type, name) {
      const sid = name || `cfg${String(++seq).padStart(6, '0')}`;
      list(cfg).push({ '.type': type, '.name': sid, '.index': list(cfg).length });
      return sid;
    },
    remove(cfg, sid) {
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
        function Ctor(...args) { proto.__init__.apply(this, args); }
        Object.assign(Ctor.prototype, proto);
        return Ctor;
      }
      return proto;
    },
  };
}

function makeHarness({
  uciData,
  ifaces = [],
  radios = {
    radio0: { up: true, iwinfo: { htmodes: ['HT20', 'HT40'], country: 'US' } },
    radio1: { up: true, iwinfo: { htmodes: ['VHT20', 'VHT40', 'VHT80'], country: 'US' } },
  },
  features = { sae: true, owe: true, '11r': true, '11k': true, '11v': true },
  hash = '',
} = {}) {
  const { window, document, E, dom } = makeDom(hash);
  const baseclass = makeBaseclass();
  const uci = makeUci(uciData || {
    network: [
      { '.type': 'interface', '.name': 'loopback', device: 'lo', proto: 'static', ipaddr: '127.0.0.1', netmask: '255.0.0.0' },
      { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1', 'lan2', 'lan3', 'lan4'] },
      { '.type': 'interface', '.name': 'lan', device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
      { '.type': 'interface', '.name': 'wan', device: 'eth0', proto: 'dhcp' },
    ],
    dhcp: [
      { '.type': 'dhcp', '.name': 'lan', interface: 'lan', start: '100', limit: '150', leasetime: '12h' },
    ],
    firewall: [
      { '.type': 'defaults', '.name': 'def0', input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
      { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
      { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT', masq: '1' },
      { '.type': 'forwarding', '.name': 'f_lw', src: 'lan', dest: 'wan' },
    ],
    wireless: [
      { '.type': 'wifi-device', '.name': 'radio0', type: 'mac80211', band: '2g', htmode: 'HT20', channel: '6' },
      { '.type': 'wifi-device', '.name': 'radio1', type: 'mac80211', band: '5g', htmode: 'VHT80', channel: '36' },
      { '.type': 'wifi-iface', '.name': 'wif_lan0', device: 'radio0', mode: 'ap', network: 'lan', ssid: 'Home', encryption: 'sae-mixed', key: 'homepass123' },
      { '.type': 'wifi-iface', '.name': 'wif_lan1', device: 'radio1', mode: 'ap', network: 'lan', ssid: 'Home', encryption: 'sae-mixed', key: 'homepass123' },
    ],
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
  const data = {
    IP4,
    MAC: /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/,
    HOSTNAME: /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/,
    BAND: { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' },
    RELAY_PROTO: 'relay',
    CH5_BLOCKS: { 40: [36, 44], 80: [36], 160: [36] },
    ip2n, n2ip, maskOf, netOf, inCidr,
    isIp6: (a) => typeof a === 'string' && a.includes(':'),
    isIp: (a) => IP4.test(a) || (typeof a === 'string' && a.includes(':')),
    v6expand: () => '',
    splitList: (v) => (Array.isArray(v) ? v : String(v || '').split(/[\s,]+/)).map((s) => String(s).trim()).filter(Boolean),
    netLabel: (n) => (n.length <= 4 || /^(wan|lan)/i.test(n) ? n.toUpperCase() : n),
    portLabel: (p) => p,
    chip: (text, cls) => E('span', { class: `u-chip ${cls || ''}` }, [text]),
    icon: (name) => E('span', { class: `i-${name}` }),
    loadCss: async () => {},
    useStyles: async () => {},
    loadOpt: async () => [],
    ifaces: async () => ifaces,
    leases: async () => ({ dhcp_leases: [] }),
    radios: async () => radios,
    ports: async () => [],
    load: async () => ({ ifaces, wifaces: [], clients: [], netcfg: {} }),
    bandOf: (d) => d.band || '2g',
  };

  const L = {
    env: { sessionid: 'test', token: 'tok', resource: '/luci-static/resources' },
    url: (s) => `/cgi-bin/luci/${s}`,
    toArray: (v) => (v == null ? [] : Array.isArray(v) ? v : [v]),
    hasSystemFeature: (mod, feat) => mod === 'hostapd' && !!features[feat],
    require: async () => { throw new Error('optional module absent'); },
  };

  const calls = { apply: [], changesInit: 0, notifications: [] };
  const ui = {
    changes: {
      init: async () => { calls.changesInit += 1; },
      apply: (checked) => { calls.apply.push(checked); },
    },
    addNotification: (title, body, type) => calls.notifications.push({ title, text: body?.textContent || '', type }),
    showModal: () => {},
    hideModal: () => {},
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
  const radio = evalModule('cortex/radio.js', {
    baseclass, uci, data, set, E, _: (s) => s, window, document,
  });
  const fw = evalModule('cortex/fw.js', {
    baseclass, dom, uci, ui, rpc, data, set,
    cui: { chip: (t) => E('span', {}, [t]), drawer: () => {} },
    L, E, _: (s) => s, window, document, location: window.location,
  });

  let drawerState = null;
  const cui = {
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

  const wifi = evalModule('view/cortex/set/wifi.js', {
    view: { extend: (o) => o },
    dom, uci, ui, data, set, cui, radio, vlan, vui,
    wifiwan: { uplinkRadios: () => [] },
    repeater: { radios: () => [], find: () => null },
    L, E, _: (s) => s, window, document,
    location: window.location,
    history: { replaceState() {} },
    requestAnimationFrame: window.requestAnimationFrame,
  });

  async function mount() {
    const loaded = await wifi.load();
    const root = wifi.render(loaded);
    document.body.appendChild(root);
    return root;
  }

  return {
    window, document, uci, set, vlan, vui, fw, wifi, calls,
    get drawer() { return drawerState; },
    mount,
  };
}

function setInput(el, value) {
  el.value = value;
  el.dispatchEvent(new el.ownerDocument.defaultView.Event('input', { bubbles: true }));
}

function findButton(root, label) {
  return [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
}

test('set.freeSubnet avoids LAN, static/live WAN, VPN addresses, routes and supernets', () => {
  const h = makeHarness({
    uciData: {
      network: [
        { '.type': 'interface', '.name': 'loopback', proto: 'static', ipaddr: '127.0.0.1', netmask: '255.0.0.0' },
        { '.type': 'interface', '.name': 'lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
        { '.type': 'interface', '.name': 'iot', proto: 'static', ipaddr: '192.168.10.1/24' },
        { '.type': 'interface', '.name': 'wg0', proto: 'wireguard', addresses: ['192.168.12.1/24', 'fd00::1/64'] },
        { '.type': 'interface', '.name': 'small', proto: 'static', ipaddr: '192.168.13.1/25' },
        { '.type': 'route', '.name': 'r_def', target: '0.0.0.0', netmask: '0.0.0.0' },
        { '.type': 'route', '.name': 'r_vpn', target: '192.168.14.0', netmask: '255.255.255.0' },
      ],
    },
    ifaces: [
      { interface: 'wan', 'ipv4-address': [{ address: '192.168.11.42', mask: 24 }] },
      { interface: 'wg_site', route: [{ target: '0.0.0.0', mask: 0 }, { target: '192.168.15.0', mask: 24 }] },
    ],
  });

  const live = [
    { interface: 'wan', 'ipv4-address': [{ address: '192.168.11.42', mask: 24 }] },
    { interface: 'wg_site', route: [{ target: '0.0.0.0', mask: 0 }, { target: '192.168.15.0', mask: 24 }] },
  ];
  const used = h.set.usedSubnets(live);
  assert.ok(used.includes('192.168.1.0/24'));
  assert.ok(used.includes('192.168.10.0/24'));
  assert.ok(used.includes('192.168.11.0/24'));
  assert.ok(used.includes('192.168.12.0/24'));
  assert.ok(used.includes('192.168.13.0/25'));
  assert.ok(used.includes('192.168.14.0/24'));
  assert.ok(used.includes('192.168.15.0/24'), 'live interface routes (e.g. WireGuard allowed_ips) are tracked');
  assert.equal(used.includes('127.0.0.0/8'), false);
  assert.equal(used.includes('0.0.0.0/0'), false);

  assert.equal(
    h.set.freeSubnet(live),
    '192.168.16.1/24',
  );

  // If all of 192.168.0.0/16 is taken, falls back cleanly to 172.16.x.1/24
  const h16 = makeHarness({
    uciData: {
      network: [{ '.type': 'interface', '.name': 'lan', proto: 'static', ipaddr: '192.168.0.1/16' }],
    },
  });
  assert.equal(h16.set.freeSubnet([]), '172.16.10.1/24');

  // If both 192.168/16 and 172.16/12 are taken, falls back cleanly to 10.x.y.1/24
  const h10 = makeHarness({
    uciData: {
      network: [
        { '.type': 'interface', '.name': 'lan', proto: 'static', ipaddr: '192.168.0.1/16' },
        { '.type': 'interface', '.name': 'corp', proto: 'static', ipaddr: '172.16.0.1/12' },
      ],
    },
  });
  assert.equal(h10.set.freeSubnet([]), '10.10.0.1/24');
});

test('Guest preset stages network, bridge, DHCP, isolated fw4 zone and Guest Wi-Fi in one transaction', async () => {
  const h = makeHarness();
  const root = await h.mount();

  const guestBtn = findButton(root, 'Create Guest Network');
  assert.ok(guestBtn, 'Create Guest Network action is shown');
  assert.ok(findButton(root, 'Create IoT Network'), 'existing Create IoT Network stays');

  guestBtn.click();
  assert.equal(h.drawer.title, 'Create Guest Network');

  const note = h.drawer.box.querySelector('.u-sinfo')?.textContent || '';
  assert.equal(note, 'Set up on this router only. Other access points need this network added separately.');

  const ssidInput = h.drawer.box.querySelector('input[aria-label="WiFi Name"]');
  const passInput = h.drawer.box.querySelector('input[aria-label="Password"]');
  assert.equal(ssidInput.value, 'Guest');
  assert.match(h.drawer.box.textContent, /guest · 192\.168\.10\.0\/24 · Isolated \(Internet only\)/);

  // Client Device Isolation defaults to checked
  const isoBox = [...h.drawer.box.querySelectorAll('.u-frow')]
    .find((row) => row.textContent.includes('Client Device Isolation'))
    .querySelector('input[type="checkbox"]');
  assert.equal(isoBox.checked, true);

  setInput(passInput, 'guestpass123');
  const createBtn = findButton(h.drawer.box, 'Create');
  createBtn.click();
  await tick();
  await tick();

  // Single staged UCI transaction + LuCI apply with rollback
  assert.equal(h.uci.saves, 1);
  assert.equal(h.calls.changesInit, 1);
  assert.deepEqual(h.calls.apply, [true]);

  // 1. Network: br-guest bridge + static guest interface, br-lan untouched
  const brGuest = h.uci.sections('network', 'device').find((d) => d.name === 'br-guest');
  assert.ok(brGuest, 'br-guest bridge device created');
  assert.equal(brGuest.type, 'bridge');
  assert.equal(brGuest.bridge_empty, '1');
  assert.equal(h.uci.sections('network', 'bridge-vlan').length, 0, 'br-lan VLAN filtering untouched');

  const guestIf = h.uci.get('network', 'guest');
  assert.ok(guestIf);
  assert.equal(guestIf.proto, 'static');
  assert.equal(guestIf.device, 'br-guest');
  assert.equal(guestIf.ipaddr, '192.168.10.1');
  assert.equal(guestIf.netmask, '255.255.255.0');

  // 2. DHCP server
  const guestDhcp = h.uci.get('dhcp', 'guest');
  assert.ok(guestDhcp);
  assert.equal(guestDhcp.interface, 'guest');
  assert.equal(guestDhcp.start, '100');
  assert.equal(guestDhcp.limit, '150');
  assert.equal(guestDhcp.leasetime, '1h');
  assert.equal(guestDhcp.ra, 'disabled');
  assert.equal(guestDhcp.dhcpv6, 'disabled');

  // 3. Isolated fw4 zone + WAN forwarding + DHCP/DNS input rules
  const guestZone = h.uci.sections('firewall', 'zone').find((z) => z.name === 'net_guest');
  assert.ok(guestZone, 'net_guest zone created');
  assert.deepEqual(guestZone.network, ['guest']);
  assert.equal(guestZone.input, 'REJECT');
  assert.equal(guestZone.output, 'ACCEPT');
  assert.equal(guestZone.forward, 'REJECT');

  const fwds = h.uci.sections('firewall', 'forwarding').filter((f) => f.src === 'net_guest');
  assert.equal(fwds.length, 1);
  assert.equal(fwds[0].dest, 'wan');

  const rules = h.uci.sections('firewall', 'rule').filter((r) => r.src === 'net_guest');
  assert.equal(rules.length, 2);
  const dhcpRule = rules.find((r) => r.dest_port === '67');
  const dnsRule = rules.find((r) => r.dest_port === '53');
  assert.ok(dhcpRule);
  assert.equal(dhcpRule.proto, 'udp');
  assert.equal(dhcpRule.family, 'ipv4');
  assert.equal(dhcpRule.target, 'ACCEPT');
  assert.equal(dhcpRule.dest, undefined);
  assert.ok(dnsRule);
  assert.equal(dnsRule.proto, 'tcp udp');
  assert.equal(dnsRule.target, 'ACCEPT');
  assert.equal(dnsRule.dest, undefined);

  // Verify firewall semantics through EasyWRT's real fw.js Model
  const fwModel = new h.fw.Model([]);
  assert.equal(fwModel.base('net_guest', 'wan'), 'ACCEPT', 'guest forwards to WAN');
  assert.equal(fwModel.result('net_guest', 'wan'), 'allow', 'guest reaches WAN');
  assert.equal(fwModel.base('net_guest', 'lan'), 'REJECT', 'guest cannot forward to LAN');
  assert.equal(fwModel.result('net_guest', 'lan'), 'block', 'guest blocked from LAN');
  assert.equal(fwModel.result('lan', 'net_guest'), 'block', 'LAN isolated from guest by default');
  assert.equal(fwModel.base('net_guest', '@gw'), 'REJECT', 'new connections to router admin UI/SSH rejected');
  assert.equal(fwModel.result('net_guest', '@gw'), 'ret', 'only return traffic allowed to router besides DHCP/DNS rules');
  assert.equal(fwModel.base('net_guest', 'net_guest'), 'REJECT', 'intra-zone forwarding rejected');
  assert.equal(fwModel.result('net_guest', 'net_guest'), 'block', 'intra-zone forwarding blocked');

  // 4. Wireless: Guest AP on both enabled radios with isolate='1' and WPA2/WPA3
  const guestWifs = h.uci.sections('wireless', 'wifi-iface').filter((w) => w.ssid === 'Guest');
  assert.equal(guestWifs.length, 2);
  assert.deepEqual(guestWifs.map((w) => w.device).sort(), ['radio0', 'radio1']);
  for (const w of guestWifs) {
    assert.equal(w.mode, 'ap');
    assert.equal(w.network, 'guest');
    assert.equal(w.encryption, 'sae-mixed');
    assert.equal(w.key, 'guestpass123');
    assert.equal(w.isolate, '1');
    assert.equal(w.bridge_isolate, '1');
  }

  // Disabling Client Device Isolation later clears both isolate and bridge_isolate
  const guestGroup = h.wifi.groups().find((g) => g.ssid === 'Guest');
  h.wifi.edit(guestGroup);
  const editIso = [...h.drawer.box.querySelectorAll('.u-frow')]
    .find((row) => row.textContent.includes('Client Device Isolation'))
    .querySelector('input[type="checkbox"]');
  editIso.checked = false;
  editIso.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  findButton(h.drawer.box, 'Save for Later').click();
  await tick();
  await tick();
  for (const w of h.uci.sections('wireless', 'wifi-iface').filter((x) => x.ssid === 'Guest')) {
    assert.equal(w.isolate, undefined);
    assert.equal(w.bridge_isolate, undefined);
  }

  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Guest'));
  [...h.drawer.box.querySelectorAll('.u-frow')].find((r) => r.textContent.includes('Client Device Isolation'))
    .querySelector('input[type="checkbox"]').click();
  findButton(h.drawer.box, 'Save for Later').click();
  await tick();
  for (const w of h.uci.sections('wireless', 'wifi-iface').filter((x) => x.ssid === 'Guest')) {
    assert.equal(w.isolate, '1');
    assert.equal(w.bridge_isolate, '1');
  }

  // Verify vlan.unisolate cleans up the Guest firewall zone cleanly (as networks.js remove() does)
  h.vlan.unisolate(h.vui.io, 'guest');
  assert.equal(h.uci.sections('firewall', 'zone').some((z) => z.name === 'net_guest'), false);
  assert.equal(h.uci.sections('firewall', 'forwarding').some((f) => f.src === 'net_guest'), false);
  assert.equal(h.uci.sections('firewall', 'rule').some((r) => r.src === 'net_guest'), false);
});

test('Guest preset refuses default Allow, isolates from multiple zones, and preserves DHCP section names', async () => {
  const h = makeHarness({
    uciData: {
      network: [
        { '.type': 'interface', '.name': 'loopback', device: 'lo', proto: 'static', ipaddr: '127.0.0.1', netmask: '255.0.0.0' },
        { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1', 'lan2', 'lan3', 'lan4'] },
        { '.type': 'interface', '.name': 'lan', device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
        { '.type': 'interface', '.name': 'iot', device: 'br-iot', proto: 'static', ipaddr: '192.168.20.1', netmask: '255.255.255.0' },
        { '.type': 'interface', '.name': 'wg0', proto: 'wireguard', addresses: ['192.168.30.1/24'] },
        { '.type': 'interface', '.name': 'wan', device: 'eth0', proto: 'dhcp' },
      ],
      dhcp: [
        { '.type': 'dhcp', '.name': 'lan', interface: 'lan', start: '100', limit: '150', leasetime: '12h' },
        { '.type': 'dhcp', '.name': 'guest', interface: 'iot', start: '100', limit: '150', leasetime: '12h' },
      ],
      firewall: [
        { '.type': 'defaults', '.name': 'def0', input: 'REJECT', output: 'ACCEPT', forward: 'ACCEPT' },
        { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
        { '.type': 'zone', '.name': 'z_iot', name: 'iot', network: ['iot'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
        { '.type': 'zone', '.name': 'z_vpn', name: 'vpn', network: ['wg0'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
        { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT', masq: '1' },
      ],
      wireless: [
        { '.type': 'wifi-device', '.name': 'radio0', type: 'mac80211', band: '2g', htmode: 'HT20', channel: '6' },
      ],
    },
  });
  const root = await h.mount();

  // Global defaults.forward=ACCEPT refuses to stage the guest preset
  h.wifi.edit(null, 'guest');
  assert.equal(h.drawer, null);
  assert.match(h.calls.notifications.at(-1).text, /default forwarding/);
  assert.equal(h.uci.saves, 0);

  // With defaults.forward=REJECT, staging creates guest2 (preserving dhcp.guest for iot) and blocks lan/iot/vpn while allowing wan
  h.uci.set('firewall', 'def0', 'forward', 'REJECT');
  assert.equal(h.wifi.guestDefaults().net, 'guest2');
  const stale = h.uci.add('firewall', 'forwarding');
  h.uci.set('firewall', stale, 'src', 'net_guest2');
  h.uci.set('firewall', stale, 'dest', 'lan');
  findButton(root, 'Create Guest Network').click();
  setInput(h.drawer.box.querySelector('input[aria-label="Password"]'), 'multizone123');
  findButton(h.drawer.box, 'Create').click();
  await tick();
  await tick();

  assert.equal(h.uci.saves, 1);
  assert.equal(h.uci.get('dhcp', 'guest', 'interface'), 'iot', 'existing dhcp.guest section preserved');
  assert.equal(h.uci.get('dhcp', 'guest2', 'interface'), 'guest2', 'new guest DHCP uses free section name');

  const fwModel = new h.fw.Model([]);
  const zone = h.uci.sections('firewall', 'zone').find(z => z.network.includes('guest2')).name;
  assert.notEqual(zone, 'net_guest2');
  assert.equal(fwModel.base(zone, 'wan'), 'ACCEPT');
  assert.equal(fwModel.base(zone, 'lan'), 'REJECT');
  assert.equal(fwModel.base(zone, 'iot'), 'REJECT');
  assert.equal(fwModel.base(zone, 'vpn'), 'REJECT');
});

test('Adding another radio to an isolated guest SSID and moving SSIDs onto/off guest keeps bridge_isolate in sync', async () => {
  const h = makeHarness({
    uciData: {
      network: [
        { '.type': 'interface', '.name': 'loopback', device: 'lo', proto: 'static', ipaddr: '127.0.0.1', netmask: '255.0.0.0' },
        { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1', 'lan2'] },
        { '.type': 'interface', '.name': 'lan', device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
        { '.type': 'interface', '.name': 'wan', device: 'eth0', proto: 'dhcp' },
      ],
      dhcp: [],
      firewall: [
        { '.type': 'defaults', '.name': 'def0', input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
        { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
        { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
      ],
      wireless: [
        { '.type': 'wifi-device', '.name': 'radio0', type: 'mac80211', band: '2g', htmode: 'HT20', channel: '6' },
        { '.type': 'wifi-device', '.name': 'radio1', type: 'mac80211', band: '5g', htmode: 'VHT80', channel: '36', disabled: '1' },
        { '.type': 'wifi-iface', '.name': 'wif_iso', device: 'radio0', mode: 'ap', network: 'lan', ssid: 'Extra', encryption: 'sae-mixed', key: 'extrapass123', isolate: '1' },
      ],
    },
  });
  const root = await h.mount();

  // Create Guest network initially on radio0 only (radio1 is disabled, so unchecked by default)
  findButton(root, 'Create Guest Network').click();
  setInput(h.drawer.box.querySelector('input[aria-label="Password"]'), 'guestpass123');
  findButton(h.drawer.box, 'Save for Later').click();
  await tick();
  await tick();

  const initialWifs = h.uci.sections('wireless', 'wifi-iface').filter((w) => w.ssid === 'Guest');
  assert.deepEqual(initialWifs.map((w) => w.device), ['radio0']);
  assert.equal(initialWifs[0].bridge_isolate, '1');

  // Add radio1 to the already-isolated Guest SSID -> radio1 must also get bridge_isolate='1'
  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Guest'));
  const radioBoxes = [...h.drawer.box.querySelectorAll('.u-frow')]
    .find((r) => r.textContent.includes('Radio Band'))
    .querySelectorAll('input[type="checkbox"]');
  radioBoxes[1].click();
  findButton(h.drawer.box, 'Save for Later').click();
  await tick();
  await tick();

  const addedWifs = h.uci.sections('wireless', 'wifi-iface').filter((w) => w.ssid === 'Guest');
  assert.deepEqual(addedWifs.map((w) => w.device).sort(), ['radio0', 'radio1']);
  for (const w of addedWifs) {
    assert.equal(w.isolate, '1');
    assert.equal(w.bridge_isolate, '1', `${w.device} gets bridge_isolate when added to isolated guest SSID`);
  }

  // Moving an already-isolated LAN SSID onto the guest network sets bridge_isolate='1'
  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Extra'));
  const netSel = h.drawer.box.querySelector('select[aria-label="Local Network"]');
  netSel.value = 'guest';
  netSel.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  findButton(h.drawer.box, 'Save for Later').click();
  await tick();
  await tick();
  assert.equal(h.uci.get('wireless', 'wif_iso', 'bridge_isolate'), '1');

  // Moving it back off the guest network to lan clears bridge_isolate while keeping isolate='1'
  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Extra'));
  const netSelBack = h.drawer.box.querySelector('select[aria-label="Local Network"]');
  netSelBack.value = 'lan';
  netSelBack.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  findButton(h.drawer.box, 'Save for Later').click();
  await tick();
  await tick();
  assert.equal(h.uci.get('wireless', 'wif_iso', 'isolate'), '1');
  assert.equal(h.uci.get('wireless', 'wif_iso', 'bridge_isolate'), null);
});

test('Creating a second Guest network picks unique SSID, interface, bridge, zone and subnet', async () => {
  const h = makeHarness();
  const root = await h.mount();

  // First Guest network via Save for Later
  findButton(root, 'Create Guest Network').click();
  setInput(h.drawer.box.querySelector('input[aria-label="Password"]'), 'firstguest1');
  findButton(h.drawer.box, 'Save for Later').click();
  await tick();
  await tick();

  assert.equal(h.uci.saves, 1);
  assert.deepEqual(h.calls.apply, [], 'Save for Later does not trigger apply');
  assert.ok(root.textContent.includes('Guest'), 'Wi-Fi list redraws with new Guest row');

  // Second Guest network
  findButton(root, 'Create Guest Network').click();
  assert.equal(h.drawer.box.querySelector('input[aria-label="WiFi Name"]').value, 'Guest 2');
  assert.match(h.drawer.box.textContent, /guest2 · 192\.168\.11\.0\/24 · Isolated \(Internet only\)/);

  setInput(h.drawer.box.querySelector('input[aria-label="Password"]'), 'secondguest2');
  findButton(h.drawer.box, 'Create').click();
  await tick();
  await tick();

  assert.equal(h.uci.saves, 2);
  assert.equal(h.uci.get('network', 'guest2').ipaddr, '192.168.11.1');
  assert.equal(h.uci.get('network', 'guest2').device, 'br-guest2');
  assert.ok(h.uci.sections('network', 'device').some((d) => d.name === 'br-guest2' && d.type === 'bridge'));
  assert.ok(h.uci.get('dhcp', 'guest2'));
  assert.ok(h.uci.sections('firewall', 'zone').some((z) => z.name === 'net_guest2'));
  const wifs2 = h.uci.sections('wireless', 'wifi-iface').filter((w) => w.ssid === 'Guest 2');
  assert.equal(wifs2.length, 2);
  assert.ok(wifs2.every((w) => w.network === 'guest2' && w.isolate === '1'));
});

test('Guest preset validates custom CIDR overlap, network/broadcast IPs, and smaller DHCP pools', async () => {
  const h = makeHarness({
    ifaces: [{ interface: 'wan', 'ipv4-address': [{ address: '192.168.50.2', mask: 24 }] }],
  });
  const root = await h.mount();

  findButton(root, 'Create Guest Network').click();
  setInput(h.drawer.box.querySelector('input[aria-label="Password"]'), 'guestpass123');
  const cidrInput = h.drawer.box.querySelector('input[aria-label="Gateway IP/Subnet"]');

  // Overlapping with LAN fails validation and stages nothing
  setInput(cidrInput, '192.168.1.1/24');
  findButton(h.drawer.box, 'Create').click();
  await tick();
  assert.equal(h.uci.saves, 0);
  assert.equal(h.uci.get('network', 'guest'), null);
  assert.match(h.drawer.box.textContent, /overlaps 192\.168\.1\.0\/24/);

  // Overlapping with live WAN fails validation
  setInput(cidrInput, '192.168.50.1/24');
  findButton(h.drawer.box, 'Create').click();
  await tick();
  assert.equal(h.uci.saves, 0);
  assert.match(h.drawer.box.textContent, /overlaps 192\.168\.50\.0\/24/);

  // Network address (.0) fails validation
  setInput(cidrInput, '192.168.25.0/24');
  findButton(h.drawer.box, 'Create').click();
  await tick();
  assert.equal(h.uci.saves, 0);
  assert.match(h.drawer.box.textContent, /not the network or broadcast address/);

  // Valid smaller /28 updates summary and stages a safe DHCP pool inside /28
  setInput(cidrInput, '192.168.25.1/28');
  assert.match(h.drawer.box.textContent, /guest · 192\.168\.25\.0\/28 · Isolated \(Internet only\)/);
  findButton(h.drawer.box, 'Create').click();
  await tick();
  await tick();

  assert.equal(h.uci.saves, 1);
  assert.equal(h.uci.get('network', 'guest').ipaddr, '192.168.25.1');
  assert.equal(h.uci.get('network', 'guest').netmask, '255.255.255.240');
  assert.equal(h.uci.get('dhcp', 'guest').start, '2');
  assert.equal(h.uci.get('dhcp', 'guest').limit, '13');
});

test('Guest preset falls back to WPA2 without SAE and avoids 6 GHz conflict on tri-band routers', async () => {
  const h = makeHarness({
    features: { sae: false, owe: false },
    uciData: {
      network: [
        { '.type': 'interface', '.name': 'lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
      ],
      dhcp: [],
      firewall: [
        { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
        { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
      ],
      wireless: [
        { '.type': 'wifi-device', '.name': 'radio0', type: 'mac80211', band: '2g' },
        { '.type': 'wifi-device', '.name': 'radio1', type: 'mac80211', band: '5g' },
        { '.type': 'wifi-device', '.name': 'radio2', type: 'mac80211', band: '6g' },
      ],
    },
    radios: {
      radio0: { up: true, iwinfo: {} },
      radio1: { up: true, iwinfo: {} },
      radio2: { up: true, iwinfo: {} },
    },
    hash: '#guest',
  });

  await h.mount();
  findButton(h.document.body, 'Create Guest Network').click();
  assert.equal(h.drawer.title, 'Create Guest Network');

  setInput(h.drawer.box.querySelector('input[aria-label="Password"]'), 'wpa2guest99');
  findButton(h.drawer.box, 'Create').click();
  await tick();
  await tick();

  assert.equal(h.uci.saves, 1);
  const wifs = h.uci.sections('wireless', 'wifi-iface').filter((w) => w.ssid === 'Guest');
  assert.deepEqual(wifs.map((w) => w.device).sort(), ['radio0', 'radio1'], '6 GHz excluded by default for WPA2/WPA3 compatibility');
  assert.ok(wifs.every((w) => w.encryption === 'psk2' && w.isolate === '1' && w.bridge_isolate === '1'));
});

test('Guest preset avoids reusing bridges with wired ports, stale zone/WiFi names, and gates on wan zone', async () => {
  // 1. Existing br-guest with a wired port must NOT be reused
  const hPort = makeHarness({
    uciData: {
      network: [
        { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1', 'lan2', 'lan3'] },
        { '.type': 'device', '.name': 'br_guest_wired', name: 'br-guest', type: 'bridge', ports: ['lan4'] },
        { '.type': 'interface', '.name': 'lan', device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
        { '.type': 'interface', '.name': 'wan', device: 'eth0', proto: 'dhcp' },
      ],
      dhcp: [],
      firewall: [
        { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
        { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
      ],
      wireless: [
        { '.type': 'wifi-device', '.name': 'radio0', type: 'mac80211', band: '2g' },
      ],
    },
  });
  const rootPort = await hPort.mount();
  findButton(rootPort, 'Create Guest Network').click();
  setInput(hPort.drawer.box.querySelector('input[aria-label="Password"]'), 'portpass123');
  findButton(hPort.drawer.box, 'Create').click();
  await tick();
  await tick();
  assert.equal(hPort.uci.get('network', 'guest').device, 'br-guest2', 'skipped br-guest that holds lan4');
  assert.deepEqual(hPort.uci.get('network', 'br_guest_wired').ports, ['lan4'], 'existing bridge untouched');

  // 2. Stale firewall zone listing 'guest' skips 'guest' name
  const hZone = makeHarness({
    uciData: {
      network: [
        { '.type': 'interface', '.name': 'lan', device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
        { '.type': 'interface', '.name': 'wan', device: 'eth0', proto: 'dhcp' },
      ],
      dhcp: [],
      firewall: [
        { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan', 'guest'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
        { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
      ],
      wireless: [
        { '.type': 'wifi-device', '.name': 'radio0', type: 'mac80211', band: '2g' },
      ],
    },
  });
  await hZone.mount();
  assert.equal(hZone.wifi.guestDefaults().net, 'guest2', 'stale zone reference prevents reusing guest');

  // 3. Stale wifi-iface still referencing 'guest' skips 'guest' name
  const hWifi = makeHarness({
    uciData: {
      network: [
        { '.type': 'interface', '.name': 'lan', device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
        { '.type': 'interface', '.name': 'wan', device: 'eth0', proto: 'dhcp' },
      ],
      dhcp: [],
      firewall: [
        { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
        { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
      ],
      wireless: [
        { '.type': 'wifi-device', '.name': 'radio0', type: 'mac80211', band: '2g' },
        { '.type': 'wifi-iface', '.name': 'old_guest', device: 'radio0', mode: 'ap', network: 'guest', ssid: 'OldGuest', encryption: 'psk2', key: 'oldpass123' },
      ],
    },
  });
  await hWifi.mount();
  assert.equal(hWifi.wifi.guestDefaults().net, 'guest2', 'stale wifi-iface reference prevents reusing guest');

  // 4. Missing wan zone hides Create Guest Network button and refuses preset
  const hNoWan = makeHarness({
    uciData: {
      network: [
        { '.type': 'interface', '.name': 'lan', device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
      ],
      dhcp: [],
      firewall: [
        { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
      ],
      wireless: [
        { '.type': 'wifi-device', '.name': 'radio0', type: 'mac80211', band: '2g' },
      ],
    },
  });
  const rootNoWan = await hNoWan.mount();
  assert.equal(findButton(rootNoWan, 'Create Guest Network'), undefined, 'hidden without wan zone');
  hNoWan.wifi.edit(null, 'guest');
  assert.equal(hNoWan.drawer, null, 'direct guest preset call refused without wan zone');
});
