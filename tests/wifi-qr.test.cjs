// NODE_PATH=.work/tests/node_modules node --test tests/wifi-qr.test.cjs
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

function makeDom() {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://router.test/cgi-bin/luci/admin/wifi',
  });
  const { window } = dom;
  const { document } = window;
  window.String.prototype.format = format;
  window.requestAnimationFrame = (fn) => { fn(); return 0; };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  function E(tag, attrs, children = []) {
    if (tag.startsWith('<')) return new window.DOMParser().parseFromString(tag, 'text/html').body.firstChild;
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

function makeUci(initial) {
  const store = {};
  let seq = 0;
  for (const [cfg, secs] of Object.entries(initial)) {
    store[cfg] = secs.map((s, idx) => ({ ...s, '.index': idx }));
  }
  const list = (cfg) => (store[cfg] ||= []);
  const find = (cfg, sid) => list(cfg).find((s) => s['.name'] === sid);
  return {
    store,
    async load(cfgs) { return [].concat(cfgs); },
    unload() {},
    sections(cfg, type) { return list(cfg).filter((s) => !type || s['.type'] === type); },
    get(cfg, sid, opt) {
      const s = find(cfg, sid);
      if (!s) return null;
      return opt == null ? s : (s[opt] ?? null);
    },
    set(cfg, sid, opt, val) { find(cfg, sid)[opt] = Array.isArray(val) ? val.slice() : val; },
    unset(cfg, sid, opt) { const s = find(cfg, sid); if (s) delete s[opt]; },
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
    async save() {},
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

function makeHarness({ uqr = true, pendingWireless = 0, changesFail = false } = {}) {
  const { window, document, E, dom } = makeDom();
  const baseclass = makeBaseclass();
  const uci = makeUci({
    network: [
      { '.type': 'interface', '.name': 'loopback', device: 'lo', proto: 'static', ipaddr: '127.0.0.1', netmask: '255.0.0.0' },
      { '.type': 'interface', '.name': 'lan', device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' },
      { '.type': 'interface', '.name': 'wan', device: 'eth0', proto: 'dhcp' },
    ],
    dhcp: [{ '.type': 'dhcp', '.name': 'lan', interface: 'lan', start: '100', limit: '150' }],
    firewall: [
      { '.type': 'defaults', '.name': 'def0', input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
      { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
      { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
    ],
    wireless: [
      { '.type': 'wifi-device', '.name': 'radio0', type: 'mac80211', band: '2g', htmode: 'HT20', channel: '6' },
      { '.type': 'wifi-device', '.name': 'radio1', type: 'mac80211', band: '5g', htmode: 'VHT80', channel: '36' },
      { '.type': 'wifi-iface', '.name': 'wif_home', device: 'radio0', mode: 'ap', network: 'lan', ssid: 'Home', encryption: 'sae-mixed', key: 'homepass123' },
      { '.type': 'wifi-iface', '.name': 'wif_corp', device: 'radio0', mode: 'ap', network: 'lan', ssid: 'Corp', encryption: 'wpa2', key: 'corppass123' },
    ],
  });

  const calls = { require: [], payloads: [], modal: null };
  const rpc = {
    declare({ object, method }) {
      if (object === 'uci' && method === 'changes')
        return async () => { if (changesFail) throw new Error('no reply'); return { wireless: Array.from({ length: pendingWireless }, (_, i) => ({ section: 'wif_home', option: `o${i}` })) }; };
      if (object !== 'easywrt.wifi')
        return async () => [];
      return async () => ({ schedules: [], cron_ok: true });
    },
  };

  const IP4 = /^(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])){3}$/;
  const ip2n = (ip) => (IP4.test(ip) ? String(ip).split('.').reduce((n, o) => n * 256 + +o, 0) : null);
  const n2ip = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  const maskOf = (bits) => (bits > 0 ? (0xffffffff << (32 - Math.min(32, bits))) >>> 0 : 0);
  const netOf = (ip, bits) => {
    const n = typeof ip === 'number' ? ip : ip2n(ip);
    return n == null ? null : (n & maskOf(bits)) >>> 0;
  };
  const data = {
    IP4, MAC: /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/, HOSTNAME: /^[a-zA-Z0-9-]+$/,
    BAND: { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' },
    RELAY_PROTO: 'relay', CH5_BLOCKS: { 40: [36, 44], 80: [36], 160: [36] },
    ip2n, n2ip, maskOf, netOf, inCidr: () => false, isIp6: () => false, isIp: () => false, v6expand: () => '',
    splitList: (v) => String(v || '').split(/[\s,]+/).filter(Boolean),
    netLabel: (n) => n.toUpperCase(), portLabel: (p) => p,
    chip: (text, cls) => E('span', { class: `u-chip${cls ? ` ${cls}` : ''}` }, [text]),
    icon: (name) => E('span', { class: `i-${name}` }),
    loadCss: async () => {}, useStyles: async () => {}, loadOpt: async () => [],
    ifaces: async () => [], leases: async () => ({ dhcp_leases: [] }),
    radios: async () => ({
      radio0: { up: true, iwinfo: { htmodes: ['HT20', 'HT40'], country: 'US' } },
      radio1: { up: true, iwinfo: { htmodes: ['VHT20', 'VHT40', 'VHT80'], country: 'US' } },
    }),
    ports: async () => [],
    load: async () => ({ ifaces: [], wifaces: [], clients: [], netcfg: {} }),
    bandOf: (d) => d.band || '2g',
  };

  const L = {
    env: { sessionid: 'test', token: 'tok', resource: '/luci-static/resources' },
    url: (s) => `/cgi-bin/luci/${s}`,
    toArray: (v) => (v == null ? [] : Array.isArray(v) ? v : [v]),
    hasSystemFeature: () => true,
    hasViewPermission: () => true,
    require: async (name) => {
      calls.require.push(name);
      if (name === 'uqr' && uqr) {
        return {
          renderSVG: (text) => {
            calls.payloads.push(text);
            return '<svg width="124" height="124"></svg>';
          },
        };
      }
      throw new Error('optional module absent');
    },
  };

  const ui = {
    menu: {
      load: async () => ({
        children: { admin: { children: { wifi: { satisfied: true }, settings: { children: {} } } } },
      }),
    },
    changes: { init: async () => {}, apply: () => {} },
    addNotification: () => {},
    showModal: (title, body) => {
      document.querySelector('.u-modal')?.remove();
      const box = E('div', { class: 'u-modal' }, body);
      document.body.appendChild(box);
      calls.modal = box;
    },
    hideModal: () => { calls.modal?.remove(); calls.modal = null; },
  };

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

  let drawerState = null;
  const cui = {
    drawer(title, build) {
      const box = E('div', { class: 'u-drawer' });
      const close = () => { drawerState.closed = true; box.remove(); };
      box.appendChild(build(close));
      document.body.appendChild(box);
      drawerState = { title, box, closed: false };
      return box;
    },
  };

  const wifi = evalModule('view/cortex/set/wifi.js', {
    view: { extend: (o) => o },
    dom, uci, ui, rpc, data, set, cui, radio, vlan, vui,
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

  return { window, document, uci, wifi, calls, get drawer() { return drawerState; }, mount };
}

function findButton(root, label) {
  return [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
}

test('qrPayload escapes WIFI characters and keeps raw 64-hex PSK', () => {
  const h = makeHarness();
  const sec = { ssid: 'Cafe;Guest:1,2"3\\4', encryption: 'psk2', key: 'p;a,s:s"w\\o' };
  assert.equal(h.wifi.qrPayload(sec),
    'WIFI:T:WPA;S:Cafe\\;Guest\\:1\\,2\\"3\\\\4;P:p\\;a\\,s\\:s\\"w\\\\o;;');

  const raw = 'A'.repeat(64);
  assert.equal(h.wifi.qrPayload({ ssid: 'Raw', encryption: 'psk2', key: raw }),
    `WIFI:T:WPA;S:Raw;P:${raw};;`);
  assert.equal(h.wifi.qrPayload({ ssid: 'Mixed', encryption: 'sae-mixed', key: raw }),
    `WIFI:T:WPA;S:Mixed;P:${raw};;`);
});

test('qrPayload uses nopass for open and OWE, and H only when hidden', () => {
  const h = makeHarness();
  assert.equal(h.wifi.qrPayload({ ssid: 'Open', encryption: 'none' }), 'WIFI:T:nopass;S:Open;;');
  assert.equal(h.wifi.qrPayload({ ssid: 'OWE', encryption: 'owe', key: 'ignored' }), 'WIFI:T:nopass;S:OWE;;');
  assert.equal(h.wifi.qrPayload({ ssid: 'Home', encryption: 'psk2', key: 'homepass123', hidden: '0' }),
    'WIFI:T:WPA;S:Home;P:homepass123;;');
  assert.equal(h.wifi.qrPayload({ ssid: 'Home', encryption: 'psk2', key: 'homepass123', hidden: '1' }),
    'WIFI:T:WPA;S:Home;P:homepass123;H:true;;');
});

test('enterprise, WEP and WPA1 get no QR action', async () => {
  const h = makeHarness();
  for (const encryption of ['wpa2', 'wpa3', 'wep-open', 'psk'])
    assert.equal(h.wifi.qrPayload({ ssid: 'Corp', encryption, key: 'corppass123' }), null);

  await h.mount();
  const corp = h.wifi.groups().find((g) => g.ssid === 'Corp');
  h.wifi.edit(corp);
  assert.equal(findButton(h.drawer.box, 'Show QR Code'), undefined);
  assert.doesNotMatch(h.drawer.box.textContent, /Share WiFi/);
});

test('QR is shown only on request, from saved settings, with a white background and label', async () => {
  const h = makeHarness();
  await h.mount();
  const home = h.wifi.groups().find((g) => g.ssid === 'Home');
  h.wifi.edit(home);
  assert.deepEqual(h.calls.require.filter((n) => n === 'uqr'), []);
  assert.equal(h.calls.modal, null);

  const keyInput = [...h.drawer.box.querySelectorAll('input')].find((i) => i.value === 'homepass123');
  keyInput.value = 'draftpass999';
  keyInput.dispatchEvent(new h.window.Event('input', { bubbles: true }));

  findButton(h.drawer.box, 'Show QR Code').click();
  await tick();
  await tick();

  assert.deepEqual(h.calls.payloads, ['WIFI:T:WPA;S:Home;P:homepass123;;']);
  const svg = h.calls.modal.querySelector('svg');
  assert.equal(svg.getAttribute('viewBox'), '0 0 124 124');
  assert.ok(svg);
  assert.equal(svg.getAttribute('role'), 'img');
  assert.match(svg.getAttribute('aria-label'), /Home/);
  const box = svg.parentElement;
  assert.match(box.getAttribute('style'), /background:#fff/);
  assert.match(box.getAttribute('style'), /max-width:240px/);
});

test('missing uqr shows a plain message and leaves the page working', async () => {
  const h = makeHarness({ uqr: false });
  const root = await h.mount();
  const home = h.wifi.groups().find((g) => g.ssid === 'Home');
  h.wifi.edit(home);
  findButton(h.drawer.box, 'Show QR Code').click();
  await tick();
  await tick();

  assert.ok(h.calls.modal);
  assert.equal(h.calls.modal.querySelector('svg'), null);
  assert.match(h.calls.modal.textContent, /QR codes need the luci-lib-uqr package\./);
  assert.match(h.calls.modal.querySelector('a').getAttribute('href'), /admin\/settings\/management$/);
  assert.ok(root.querySelector('table'));
  assert.ok(h.wifi.groups().length > 0);
});

test('pending wireless changes block the QR until applied', async () => {
  const h = makeHarness({ pendingWireless: 1 });
  await h.mount();
  const home = h.wifi.groups().find((g) => g.ssid === 'Home');
  h.wifi.edit(home);
  findButton(h.drawer.box, 'Show QR Code').click();
  await tick();
  await tick();

  assert.deepEqual(h.calls.payloads, []);
  assert.equal(h.calls.modal.querySelector('svg'), null);
  assert.match(h.calls.modal.textContent, /Apply pending WiFi changes before showing the QR code\./);
});

test('a failed pending-changes check does not show a code', async () => {
  const h = makeHarness({ changesFail: true });
  await h.mount();
  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Home'));
  findButton(h.drawer.box, 'Show QR Code').click();
  await tick();
  await tick();

  assert.deepEqual(h.calls.payloads, []);
  assert.equal(h.calls.modal.querySelector('svg'), null);
  assert.match(h.calls.modal.textContent, /Could not check for pending WiFi changes/);
});
