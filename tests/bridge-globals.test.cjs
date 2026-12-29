// NODE_PATH=.work/tests/node_modules node --test tests/bridge-globals.test.cjs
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
    url: 'https://router.test/cgi-bin/luci/admin/settings/networks',
  });
  const { window } = dom;
  const { document } = window;
  window.String.prototype.format = format;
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

function makeUci(initial = {}, opts = {}) {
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
      ops.push(['set', cfg, sid, opt, val]);
      s[opt] = Array.isArray(val) ? val.slice() : val;
    },
    unset(cfg, sid, opt) {
      const s = find(cfg, sid);
      ops.push(['unset', cfg, sid, opt]);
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
      if (opts.onSave) await opts.onSave();
      if (opts.failSave) throw new Error(opts.failSave);
      saves += 1;
    },
  };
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

function evalModule(relPath, env) {
  const source = fs.readFileSync(path.join(resources, relPath), 'utf8');
  return Function(...Object.keys(env), source)(...Object.values(env));
}

async function makeHarness({
  bridge = { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1', 'lan2'], igmp_snooping: '1', macaddr: '02:00:00:00:00:01' },
  extraDevices = [],
  lan = null,
  readOnly = false,
  hasViewPermission = null,
  menuLoad = null,
  omitMenu = false,
  failSave = null,
  onSave = null,
  failChangesInit = false,
} = {}) {
  const { window, document, E, dom } = makeDom();
  const baseclass = makeBaseclass();
  const lanSec = lan
    ? { '.type': 'interface', '.name': 'lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0', ...lan }
    : { '.type': 'interface', '.name': 'lan', device: bridge ? bridge.name : 'eth1', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' };
  const network = [
    { '.type': 'interface', '.name': 'loopback', device: 'lo', proto: 'static', ipaddr: '127.0.0.1', netmask: '255.0.0.0' },
    ...(bridge ? [bridge] : []),
    ...extraDevices,
    lanSec,
    { '.type': 'interface', '.name': 'wan', device: 'eth0', proto: 'dhcp' },
  ];
  const uci = makeUci({
    network,
    dhcp: [{ '.type': 'dhcp', '.name': 'lan', interface: 'lan', start: '100', limit: '150', leasetime: '12h' }],
    firewall: [
      { '.type': 'zone', '.name': 'z_lan', name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' },
      { '.type': 'zone', '.name': 'z_wan', name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' },
    ],
    system: [{ '.type': 'system', '.name': '@system[0]', hostname: 'Router' }],
  }, { failSave, onSave });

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
    HOSTNAME: /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/,
    RELAY_PROTO: 'relay',
    TAILNET4: '100.64.0.0/10',
    TAILNET6: 'fd7a:115c:a1e0::/48',
    ip2n, n2ip, maskOf, netOf, inCidr,
    isIp6: () => false,
    isIp: (a) => IP4.test(a),
    isLinkLocal: () => false,
    v6expand: () => '',
    splitList: (v) => String(v || '').split(/[\s,]+/).filter(Boolean),
    netLabel: (n) => n.toUpperCase(),
    portLabel: (p) => p,
    chip: (t) => E('span', { class: 'u-chip' }, [t]),
    icon: (name) => E('span', { class: `i-${name}` }),
    loadCss: async () => {},
    useStyles: async () => {},
    loadOpt: async () => [],
    ifaces: async () => [{ interface: 'lan', up: true, 'ipv4-address': [{ address: '192.168.1.1', mask: 24 }] }],
    leases: async () => ({ dhcp_leases: [] }),
    netDevices: async () => ({}),
    radios: async () => ({}),
    ports: async () => [],
  };

  const L = {
    env: { sessionid: 'test', token: 'tok' },
    url: (s) => `/cgi-bin/luci/${s}`,
    toArray: (v) => (v == null ? [] : Array.isArray(v) ? v : [v]),
    ...(hasViewPermission ? { hasViewPermission } : {}),
  };

  const calls = { changesInit: 0 };
  const ui = {
    ...(omitMenu ? {} : {
      menu: {
        load: menuLoad || (async () => ({
          children: {
            admin: {
              children: {
                settings: {
                  children: {
                    networks: { satisfied: true, readonly: readOnly },
                  },
                },
              },
            },
          },
        })),
      },
    }),
    changes: {
      init: async () => {
        if (failChangesInit) throw new Error('rpc timeout');
        calls.changesInit += 1;
      },
    },
    addNotification: () => {},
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
  const netView = evalModule('view/cortex/set/networks.js', {
    view: { extend: (o) => o },
    dom, uci, ui, set, data, vlan, vui,
    cui: { drawer: () => {} },
    L, E, _: (s) => s, window, document, location: window.location, history: window.history,
  });

  const loaded = await netView.load();
  const root = netView.render(loaded);
  document.body.appendChild(root);

  const curGlob = () => root.querySelector('.u-nw-glob');
  const rowByLabel = (txt) => Array.from(curGlob().querySelectorAll('.u-frow'))
    .find((r) => r.querySelector('.u-flabel')?.textContent.trim() === txt);
  const stpRadio = (val) => curGlob().querySelector(`input[type="radio"][name="nw-stp"][value="${val}"]`);
  const jumboRow = () => rowByLabel('Jumbo Frames');
  const jumboCheck = () => jumboRow().querySelector('input[type="checkbox"]');
  const mtuInput = () => jumboRow().querySelector('input.u-nw-mtu');
  const mtuWrap = () => jumboRow().querySelector('.u-nw-mtu-wrap');
  const jumboErr = () => jumboRow().querySelector('.u-ferr');
  const saveBtn = () => Array.from(curGlob().querySelectorAll('button')).find((b) => b.textContent.trim() === 'Save');
  const statusMsg = () => curGlob().querySelector('.u-ebar-msg');

  return {
    window, document, uci, calls, netView, root,
    get glob() { return curGlob(); },
    rowByLabel, stpRadio, jumboRow, jumboCheck, mtuInput, mtuWrap, jumboErr, saveBtn, statusMsg,
  };
}

function selectRadio(el, window) {
  el.checked = true;
  el.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function toggleCheck(el, checked, window) {
  el.checked = checked;
  el.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function typeValue(el, val, window) {
  el.value = val;
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

test('reads current stp and mtu from br-lan config device', async () => {
  const h1 = await makeHarness();
  assert.equal(h1.stpRadio('stp').checked, false);
  assert.equal(h1.stpRadio('stp').disabled, false);
  assert.equal(h1.stpRadio('off').checked, true);
  assert.equal(h1.stpRadio('off').disabled, false);
  assert.equal(h1.stpRadio('rstp').disabled, true);
  assert.equal(
    h1.stpRadio('rstp').closest('label').getAttribute('data-tip'),
    "OpenWrt's Linux bridge implements STP; RSTP is not available here."
  );
  assert.equal(h1.jumboCheck().checked, false);
  assert.equal(h1.jumboCheck().disabled, false);
  assert.match(h1.jumboRow().textContent, /MTU 1500/);
  assert.equal(h1.mtuWrap().hidden, true);
  assert.equal(h1.saveBtn().disabled, true);
  assert.match(
    h1.glob.textContent,
    /Changing STP or MTU briefly interrupts LAN connections\. All switches and devices on the LAN must support the configured MTU\./
  );

  const h2 = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'], stp: '1', mtu: '4088' },
  });
  assert.equal(h2.stpRadio('stp').checked, true);
  assert.equal(h2.stpRadio('off').checked, false);
  assert.equal(h2.jumboCheck().checked, true);
  assert.equal(h2.mtuWrap().hidden, false);
  assert.equal(h2.mtuInput().value, '4088');
  assert.equal(h2.saveBtn().disabled, true);
});

test('enabling and disabling STP stages network.<br>.stp without touching unrelated bridge options', async () => {
  const h = await makeHarness();

  selectRadio(h.stpRadio('stp'), h.window);
  assert.equal(h.saveBtn().disabled, false);

  h.saveBtn().click();
  await tick();

  assert.equal(h.uci.get('network', 'br_lan_dev', 'stp'), '1');
  assert.deepEqual(h.uci.ops, [['set', 'network', 'br_lan_dev', 'stp', '1']]);
  assert.equal(h.uci.saves, 1);
  assert.equal(h.calls.changesInit, 1);
  assert.deepEqual(h.uci.get('network', 'br_lan_dev', 'ports'), ['lan1', 'lan2']);
  assert.equal(h.uci.get('network', 'br_lan_dev', 'igmp_snooping'), '1');
  assert.equal(h.uci.get('network', 'br_lan_dev', 'macaddr'), '02:00:00:00:00:01');
  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), null);
  assert.equal(h.saveBtn().disabled, true);
  assert.match(h.statusMsg().textContent, /Saved/);

  h.uci.ops.length = 0;
  selectRadio(h.stpRadio('off'), h.window);
  assert.equal(h.saveBtn().disabled, false);

  h.saveBtn().click();
  await tick();

  assert.equal(h.uci.get('network', 'br_lan_dev', 'stp'), null);
  assert.deepEqual(h.uci.ops, [['unset', 'network', 'br_lan_dev', 'stp']]);
  assert.equal(h.uci.saves, 2);
  assert.deepEqual(h.uci.get('network', 'br_lan_dev', 'ports'), ['lan1', 'lan2']);
  assert.equal(h.uci.get('network', 'br_lan_dev', 'igmp_snooping'), '1');
  assert.equal(h.uci.get('network', 'br_lan_dev', 'macaddr'), '02:00:00:00:00:01');
  assert.equal(h.saveBtn().disabled, true);
});

test('enabling Jumbo Frames stages default 9000 and custom 4088, disabling clears mtu', async () => {
  const h = await makeHarness();

  toggleCheck(h.jumboCheck(), true, h.window);
  assert.equal(h.mtuWrap().hidden, false);
  assert.equal(h.mtuInput().value, '9000');
  assert.equal(h.saveBtn().disabled, false);

  h.saveBtn().click();
  await tick();

  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), '9000');
  assert.deepEqual(h.uci.ops, [['set', 'network', 'br_lan_dev', 'mtu', '9000']]);
  assert.equal(h.uci.saves, 1);
  assert.equal(h.saveBtn().disabled, true);

  h.uci.ops.length = 0;
  typeValue(h.mtuInput(), '4088', h.window);
  assert.equal(h.saveBtn().disabled, false);

  h.saveBtn().click();
  await tick();

  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), '4088');
  assert.deepEqual(h.uci.ops, [['set', 'network', 'br_lan_dev', 'mtu', '4088']]);
  assert.equal(h.uci.saves, 2);
  assert.equal(h.saveBtn().disabled, true);

  h.uci.ops.length = 0;
  toggleCheck(h.jumboCheck(), false, h.window);
  assert.equal(h.mtuWrap().hidden, true);
  assert.match(h.jumboRow().textContent, /MTU 1500/);
  assert.equal(h.saveBtn().disabled, false);

  h.saveBtn().click();
  await tick();

  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), null);
  assert.deepEqual(h.uci.ops, [['unset', 'network', 'br_lan_dev', 'mtu']]);
  assert.equal(h.uci.saves, 3);
  assert.equal(h.saveBtn().disabled, true);
});

test('validation rejects < 1501, > 9000, leading zeros, scientific notation, decimals, empty, and badInput', async () => {
  const h = await makeHarness();
  toggleCheck(h.jumboCheck(), true, h.window);

  for (const bad of ['1500', '1280', '0', '-9000', '9001', '10000', '09000', '001501', '9000.5', '4088.5', '1501.1', '1e4', '2e3', 'NaN', 'abc', '']) {
    typeValue(h.mtuInput(), bad, h.window);
    assert.equal(h.saveBtn().disabled, false, `Save enabled for invalid value "${bad}" so user gets feedback`);
    h.saveBtn().click();
    await tick();

    assert.equal(h.jumboRow().classList.contains('u-invalid'), true, `row marked invalid for "${bad}"`);
    assert.equal(h.mtuInput().getAttribute('aria-invalid'), 'true', `aria-invalid set for "${bad}"`);
    assert.match(h.jumboErr().textContent, /1501.*9000/, `error message shown for "${bad}"`);
    assert.equal(h.uci.ops.length, 0, `no UCI ops staged for "${bad}"`);
    assert.equal(h.uci.saves, 0, `no uci.save for "${bad}"`);
  }

  // Also test browser badInput state (e.g. "12e" in number input)
  Object.defineProperty(h.mtuInput(), 'validity', { value: { badInput: true }, configurable: true });
  h.saveBtn().click();
  await tick();
  assert.equal(h.jumboRow().classList.contains('u-invalid'), true);
  assert.equal(h.uci.ops.length, 0);

  // Fixing to a valid boundary value clears error and aria-invalid, and saves cleanly
  Object.defineProperty(h.mtuInput(), 'validity', { value: { badInput: false }, configurable: true });
  typeValue(h.mtuInput(), '1501', h.window);
  assert.equal(h.jumboRow().classList.contains('u-invalid'), false);
  assert.equal(h.mtuInput().hasAttribute('aria-invalid'), false);
  assert.equal(h.jumboErr().textContent, '');

  h.saveBtn().click();
  await tick();
  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), '1501');
  assert.equal(h.uci.saves, 1);

  // Leading-zero input matching current numeric value is still dirty and rejected
  const h9 = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'], mtu: '9000' },
  });
  typeValue(h9.mtuInput(), '09000', h9.window);
  assert.equal(h9.saveBtn().disabled, false);
  h9.saveBtn().click();
  await tick();
  assert.equal(h9.jumboRow().classList.contains('u-invalid'), true);
  assert.equal(h9.uci.saves, 0);

  // Whitespace-padded valid MTU trims cleanly and stages canonical integer string
  const hWs = await makeHarness();
  toggleCheck(hWs.jumboCheck(), true, hWs.window);
  Object.defineProperty(hWs.mtuInput(), 'value', { value: ' 9000 ', writable: true, configurable: true });
  hWs.mtuInput().dispatchEvent(new hWs.window.Event('input', { bubbles: true }));
  hWs.saveBtn().click();
  await tick();
  assert.equal(hWs.uci.get('network', 'br_lan_dev', 'mtu'), '9000');
  assert.equal(hWs.uci.saves, 1);
});

test('preserves pre-existing sub-1500 MTU (1400) when only toggling STP', async () => {
  const h = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1', 'lan2'], mtu: '1400' },
  });

  assert.equal(h.jumboCheck().checked, false);
  assert.equal(h.mtuWrap().hidden, true);
  assert.match(h.jumboRow().textContent, /MTU 1400/);

  // Toggle STP only and save -> MTU 1400 must remain untouched
  selectRadio(h.stpRadio('stp'), h.window);
  h.saveBtn().click();
  await tick();

  assert.equal(h.uci.get('network', 'br_lan_dev', 'stp'), '1');
  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), '1400');
  assert.deepEqual(h.uci.ops, [['set', 'network', 'br_lan_dev', 'stp', '1']]);
  assert.match(h.jumboRow().textContent, /MTU 1400/);

  // Toggling Jumbo on then back off without saving preserves MTU 1400 and stays clean
  h.uci.ops.length = 0;
  toggleCheck(h.jumboCheck(), true, h.window);
  assert.equal(h.mtuInput().value, '9000');
  assert.equal(h.saveBtn().disabled, false);
  toggleCheck(h.jumboCheck(), false, h.window);
  assert.equal(h.saveBtn().disabled, true);
  assert.match(h.jumboRow().textContent, /MTU 1400/);
  assert.equal(h.uci.ops.length, 0);

  // Explicitly enabling Jumbo Frames and saving replaces MTU with 9000
  toggleCheck(h.jumboCheck(), true, h.window);
  h.saveBtn().click();
  await tick();
  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), '9000');
  assert.deepEqual(h.uci.ops, [['set', 'network', 'br_lan_dev', 'mtu', '9000']]);
});

test('stages nothing when unchanged', async () => {
  const h = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'], stp: '0', mtu: '4088' },
  });

  assert.equal(h.saveBtn().disabled, true);
  // Even if forced clickable, handler is a no-op
  h.saveBtn().disabled = false;
  h.saveBtn().click();
  await tick();
  assert.equal(h.uci.ops.length, 0);
  assert.equal(h.uci.saves, 0);

  // Toggle STP on then back off -> returns to clean, stages nothing
  selectRadio(h.stpRadio('stp'), h.window);
  assert.equal(h.saveBtn().disabled, false);
  selectRadio(h.stpRadio('off'), h.window);
  assert.equal(h.saveBtn().disabled, true);

  // Uncheck Jumbo then re-check -> keeps 4088, returns to clean, stages nothing
  toggleCheck(h.jumboCheck(), false, h.window);
  assert.equal(h.saveBtn().disabled, false);
  toggleCheck(h.jumboCheck(), true, h.window);
  assert.equal(h.mtuInput().value, '4088');
  assert.equal(h.saveBtn().disabled, true);
  assert.equal(h.uci.ops.length, 0);
  assert.equal(h.uci.saves, 0);
});

test('read-only session disables controls cleanly with no Save button', async () => {
  const h = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'], stp: '1', mtu: '9000' },
    readOnly: true,
  });

  assert.equal(h.stpRadio('stp').checked, true);
  assert.equal(h.stpRadio('stp').disabled, true);
  assert.equal(h.stpRadio('rstp').disabled, true);
  assert.equal(h.stpRadio('off').disabled, true);
  assert.equal(h.jumboCheck().checked, true);
  assert.equal(h.jumboCheck().disabled, true);
  assert.match(h.jumboRow().textContent, /MTU 9000/);
  assert.equal(h.mtuInput(), null);
  assert.equal(h.saveBtn(), undefined);

  // Also check L.hasViewPermission() === false
  const h2 = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'], mtu: '1400' },
    readOnly: false,
    hasViewPermission: () => false,
  });
  assert.equal(h2.stpRadio('stp').disabled, true);
  assert.equal(h2.jumboCheck().disabled, true);
  assert.match(h2.jumboRow().textContent, /MTU 1400/);
  assert.equal(h2.saveBtn(), undefined);
});

test('missing LAN bridge disables controls cleanly with zero errors and no Save button', async () => {
  const h = await makeHarness({ bridge: null });

  assert.equal(h.stpRadio('off').checked, true);
  assert.equal(h.stpRadio('stp').disabled, true);
  assert.equal(h.stpRadio('rstp').disabled, true);
  assert.equal(h.stpRadio('off').disabled, true);
  assert.equal(h.jumboCheck().checked, false);
  assert.equal(h.jumboCheck().disabled, true);
  assert.match(h.jumboRow().textContent, /MTU 1500/);
  assert.equal(h.mtuInput(), null);
  assert.equal(h.saveBtn(), undefined);
});

test('surfaces save errors cleanly and keeps state dirty for retry', async () => {
  const h = await makeHarness({ failSave: 'disk full' });

  selectRadio(h.stpRadio('stp'), h.window);
  h.saveBtn().click();
  await tick();

  assert.match(h.statusMsg().textContent, /disk full/);
  assert.equal(h.statusMsg().classList.contains('u-bad'), true);
  assert.equal(h.saveBtn().disabled, false);

  const h2 = await makeHarness({ failChangesInit: true });
  selectRadio(h2.stpRadio('stp'), h2.window);
  h2.saveBtn().click();
  await tick();

  assert.equal(h2.uci.saves, 1);
  assert.match(h2.statusMsg().textContent, /Reload this page/);
  assert.equal(h2.saveBtn().disabled, true);
});

test('preserves explicit stp=0 and explicit mtu=1500 when only the other option changes', async () => {
  const h = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'], stp: '0', mtu: '1500' },
  });

  assert.equal(h.stpRadio('off').checked, true);
  assert.equal(h.jumboCheck().checked, false);
  assert.match(h.jumboRow().textContent, /MTU 1500/);

  // Enable Jumbo only -> explicit stp='0' must not be needlessly unset
  toggleCheck(h.jumboCheck(), true, h.window);
  h.saveBtn().click();
  await tick();
  assert.equal(h.uci.get('network', 'br_lan_dev', 'stp'), '0');
  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), '9000');
  assert.deepEqual(h.uci.ops, [['set', 'network', 'br_lan_dev', 'mtu', '9000']]);

  // Separate harness: enable STP only -> explicit mtu='1500' must stay untouched
  const h2 = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'], stp: '0', mtu: '1500' },
  });
  selectRadio(h2.stpRadio('stp'), h2.window);
  h2.saveBtn().click();
  await tick();
  assert.equal(h2.uci.get('network', 'br_lan_dev', 'stp'), '1');
  assert.equal(h2.uci.get('network', 'br_lan_dev', 'mtu'), '1500');
  assert.deepEqual(h2.uci.ops, [['set', 'network', 'br_lan_dev', 'stp', '1']]);
});

test('preserves pre-existing out-of-range jumbo MTU (9216) when only toggling STP', async () => {
  const h = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'], mtu: '9216' },
  });

  assert.equal(h.jumboCheck().checked, true);
  assert.equal(h.mtuInput().value, '9216');
  assert.equal(h.saveBtn().disabled, true);

  // Toggling STP alone must succeed and preserve 9216
  selectRadio(h.stpRadio('stp'), h.window);
  h.saveBtn().click();
  await tick();
  assert.equal(h.uci.get('network', 'br_lan_dev', 'stp'), '1');
  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), '9216');
  assert.deepEqual(h.uci.ops, [['set', 'network', 'br_lan_dev', 'stp', '1']]);

  // Editing MTU to a different out-of-range value is rejected
  h.uci.ops.length = 0;
  typeValue(h.mtuInput(), '9500', h.window);
  h.saveBtn().click();
  await tick();
  assert.equal(h.jumboRow().classList.contains('u-invalid'), true);
  assert.equal(h.uci.ops.length, 0);

  // Restoring it back to 9216 clears invalid state and returns clean
  typeValue(h.mtuInput(), '9216', h.window);
  assert.equal(h.jumboRow().classList.contains('u-invalid'), false);
  assert.equal(h.saveBtn().disabled, true);
});

test('failed uci.save rolls back in-memory UCI mutations and retries cleanly', async () => {
  let shouldFail = true;
  const h = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'], stp: '0', mtu: '1400' },
    onSave: async () => {
      if (shouldFail) throw new Error('rpc write failed');
    },
  });

  selectRadio(h.stpRadio('stp'), h.window);
  toggleCheck(h.jumboCheck(), true, h.window);
  h.saveBtn().click();
  await tick();

  assert.match(h.statusMsg().textContent, /rpc write failed/);
  assert.equal(h.statusMsg().classList.contains('u-bad'), true);
  // In-memory UCI must be rolled back to prior values so failed edits never leak
  assert.equal(h.uci.get('network', 'br_lan_dev', 'stp'), '0');
  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), '1400');
  assert.equal(h.uci.saves, 0);
  // Controls are re-enabled and state remains dirty for retry
  assert.equal(h.stpRadio('stp').disabled, false);
  assert.equal(h.stpRadio('rstp').disabled, true);
  assert.equal(h.jumboCheck().disabled, false);
  assert.equal(h.mtuInput().disabled, false);
  assert.equal(h.saveBtn().disabled, false);

  // Retry succeeds once error clears
  shouldFail = false;
  h.uci.ops.length = 0;
  h.saveBtn().click();
  await tick();

  assert.equal(h.uci.get('network', 'br_lan_dev', 'stp'), '1');
  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), '9000');
  assert.equal(h.uci.saves, 1);
  assert.equal(h.saveBtn().disabled, true);
  assert.equal(h.statusMsg().classList.contains('u-ok'), true);
});

test('a failed reload after staging cannot retry against an unloaded network', async () => {
  const h = await makeHarness({ onSave: async () => {
    h.uci.store.network = [];
    throw new Error('reload failed');
  } });
  selectRadio(h.stpRadio('stp'), h.window);
  h.saveBtn().click();
  await tick();
  assert.match(h.statusMsg().textContent, /Reload this page and check Unsaved Changes/);
  assert.equal(h.stpRadio('stp').disabled, true);
  assert.equal(h.saveBtn().disabled, true);
});

test('disables editable controls while save is in flight and keeps RSTP disabled afterward', async () => {
  let releaseSave;
  const h = await makeHarness({
    onSave: () => new Promise((resolve) => { releaseSave = resolve; }),
  });

  selectRadio(h.stpRadio('stp'), h.window);
  toggleCheck(h.jumboCheck(), true, h.window);
  h.saveBtn().click();

  assert.equal(h.saveBtn().disabled, true);
  assert.equal(h.stpRadio('stp').disabled, true);
  assert.equal(h.stpRadio('off').disabled, true);
  assert.equal(h.stpRadio('rstp').disabled, true);
  assert.equal(h.jumboCheck().disabled, true);
  assert.equal(h.mtuInput().disabled, true);

  h.netView.list();
  assert.equal(h.stpRadio('off').disabled, true);
  releaseSave();
  await tick();

  assert.equal(h.stpRadio('stp').disabled, false);
  assert.equal(h.stpRadio('off').disabled, false);
  assert.equal(h.stpRadio('rstp').disabled, true);
  assert.equal(h.jumboCheck().disabled, false);
  assert.equal(h.mtuInput().disabled, false);
  assert.equal(h.saveBtn().disabled, true);
  assert.equal(h.uci.get('network', 'br_lan_dev', 'stp'), '1');
  assert.equal(h.uci.get('network', 'br_lan_dev', 'mtu'), '9000');
});

test('list() re-render reflects staged UCI values and reverted state', async () => {
  const h = await makeHarness();

  selectRadio(h.stpRadio('stp'), h.window);
  toggleCheck(h.jumboCheck(), true, h.window);
  typeValue(h.mtuInput(), '4088', h.window);
  h.saveBtn().click();
  await tick();

  assert.equal(h.calls.changesInit, 1);

  // Re-render via list() -> freshly built globals() reflects staged values
  h.netView.list();
  assert.equal(h.stpRadio('stp').checked, true);
  assert.equal(h.jumboCheck().checked, true);
  assert.equal(h.mtuInput().value, '4088');
  assert.equal(h.saveBtn().disabled, true);

  // Simulate LuCI Revert clearing pending changes in UCI, followed by re-render
  h.uci.unset('network', 'br_lan_dev', 'stp');
  h.uci.unset('network', 'br_lan_dev', 'mtu');
  h.netView.list();
  assert.equal(h.stpRadio('off').checked, true);
  assert.equal(h.jumboCheck().checked, false);
  assert.match(h.jumboRow().textContent, /MTU 1500/);
  assert.equal(h.saveBtn().disabled, true);
});

test('routeWritable fails closed on menu errors, missing node, or satisfied=false, and works without ui.menu', async () => {
  // menu.load rejects -> fail closed
  const hErr = await makeHarness({
    menuLoad: async () => { throw new Error('acl fetch failed'); },
  });
  assert.equal(hErr.stpRadio('stp').disabled, true);
  assert.equal(hErr.saveBtn(), undefined);

  // missing admin.settings.networks node -> fail closed
  const hMissing = await makeHarness({
    menuLoad: async () => ({ children: { admin: { children: {} } } }),
  });
  assert.equal(hMissing.stpRadio('stp').disabled, true);
  assert.equal(hMissing.saveBtn(), undefined);

  // satisfied: false -> fail closed
  const hUnsat = await makeHarness({
    menuLoad: async () => ({
      children: { admin: { children: { settings: { children: { networks: { satisfied: false, readonly: false } } } } } },
    }),
  });
  assert.equal(hUnsat.stpRadio('stp').disabled, true);
  assert.equal(hUnsat.saveBtn(), undefined);

  // ui.menu absent -> writable unless L.hasViewPermission() === false
  const hNoMenu = await makeHarness({ omitMenu: true });
  assert.equal(hNoMenu.stpRadio('stp').disabled, false);
  assert.ok(hNoMenu.saveBtn());

  const hNoMenuRo = await makeHarness({ omitMenu: true, hasViewPermission: () => false });
  assert.equal(hNoMenuRo.stpRadio('stp').disabled, true);
  assert.equal(hNoMenuRo.saveBtn(), undefined);
});

test('keeps STP and Jumbo Frames read-only when network.lan.device points to a non-bridge device despite an unrelated br-lan section', async () => {
  const h = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'], stp: '1', mtu: '4088', igmp_snooping: '1' },
    lan: { device: 'eth1' },
  });

  assert.equal(h.stpRadio('stp').disabled, true);
  assert.equal(h.stpRadio('rstp').disabled, true);
  assert.equal(h.stpRadio('off').disabled, true);
  assert.equal(h.stpRadio('off').checked, true);
  assert.equal(h.jumboCheck().disabled, true);
  assert.equal(h.jumboCheck().checked, false);
  assert.match(h.jumboRow().textContent, /MTU 1500/);
  assert.equal(h.mtuInput(), null);
  assert.equal(h.saveBtn(), undefined);
  assert.equal(h.uci.ops.length, 0);
  assert.equal(h.uci.saves, 0);

  // Dotted VLAN on non-bridge device also stays read-only
  const hVlan = await makeHarness({
    bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'] },
    lan: { device: 'eth0.10' },
  });
  assert.equal(hVlan.stpRadio('stp').disabled, true);
  assert.equal(hVlan.jumboCheck().disabled, true);
  assert.equal(hVlan.saveBtn(), undefined);
  assert.equal(hVlan.uci.ops.length, 0);

  // Invalid dotted VLAN ID on br-lan stays read-only
  for (const badDev of ['br-lan.0', 'br-lan.4095', 'br-lan.abc']) {
    const hBad = await makeHarness({
      bridge: { '.type': 'device', '.name': 'br_lan_dev', name: 'br-lan', type: 'bridge', ports: ['lan1'] },
      lan: { device: badDev },
    });
    assert.equal(hBad.stpRadio('stp').disabled, true, `expected read-only for ${badDev}`);
    assert.equal(hBad.saveBtn(), undefined, `expected no Save button for ${badDev}`);
  }
});

test('allows editing when network.lan.device points to br-lan directly or via dotted VLAN br-lan.10', async () => {
  const hDirect = await makeHarness({
    lan: { device: 'br-lan' },
  });
  assert.equal(hDirect.stpRadio('stp').disabled, false);
  assert.equal(hDirect.jumboCheck().disabled, false);
  selectRadio(hDirect.stpRadio('stp'), hDirect.window);
  hDirect.saveBtn().click();
  await tick();
  assert.equal(hDirect.uci.get('network', 'br_lan_dev', 'stp'), '1');
  assert.equal(hDirect.uci.saves, 1);

  const hDotVlan = await makeHarness({
    lan: { device: 'br-lan.10' },
  });
  assert.equal(hDotVlan.stpRadio('stp').disabled, false);
  assert.equal(hDotVlan.jumboCheck().disabled, false);
  selectRadio(hDotVlan.stpRadio('stp'), hDotVlan.window);
  toggleCheck(hDotVlan.jumboCheck(), true, hDotVlan.window);
  hDotVlan.saveBtn().click();
  await tick();
  assert.equal(hDotVlan.uci.get('network', 'br_lan_dev', 'stp'), '1');
  assert.equal(hDotVlan.uci.get('network', 'br_lan_dev', 'mtu'), '9000');
  assert.equal(hDotVlan.uci.saves, 1);
});

test('resolves 8021q and 8021ad VLAN devices to their underlying bridge and blocks non-bridge VLAN parents', async () => {
  // 8021q device on br-lan -> editable, writes to br-lan
  const h8021q = await makeHarness({
    extraDevices: [
      { '.type': 'device', '.name': 'lan_vlan_dev', name: 'lan_vlan', type: '8021q', ifname: 'br-lan', vid: '10' },
    ],
    lan: { device: 'lan_vlan' },
  });
  assert.equal(h8021q.stpRadio('stp').disabled, false);
  selectRadio(h8021q.stpRadio('stp'), h8021q.window);
  h8021q.saveBtn().click();
  await tick();
  assert.equal(h8021q.uci.get('network', 'br_lan_dev', 'stp'), '1');
  assert.equal(h8021q.uci.saves, 1);

  // 8021ad device on br-other while br-lan also exists -> writes to br-other only
  const h8021ad = await makeHarness({
    extraDevices: [
      { '.type': 'device', '.name': 'br_other_dev', name: 'br-other', type: 'bridge', ports: ['lan3'] },
      { '.type': 'device', '.name': 'lan_qinq_dev', name: 'lan_qinq', type: '8021ad', ifname: 'br-other', vid: '20' },
    ],
    lan: { device: 'lan_qinq' },
  });
  assert.equal(h8021ad.stpRadio('stp').disabled, false);
  selectRadio(h8021ad.stpRadio('stp'), h8021ad.window);
  h8021ad.saveBtn().click();
  await tick();
  assert.equal(h8021ad.uci.get('network', 'br_other_dev', 'stp'), '1');
  assert.equal(h8021ad.uci.get('network', 'br_lan_dev', 'stp'), null);
  assert.equal(h8021ad.uci.saves, 1);

  // 8021q device whose ifname is eth1 (even if named br-lan.10) -> read-only, never writes br-lan
  for (const vName of ['lan_vlan', 'br-lan.10']) {
    const hNonBr = await makeHarness({
      extraDevices: [
        { '.type': 'device', '.name': 'v_dev', name: vName, type: '8021q', ifname: 'eth1', vid: '10' },
      ],
      lan: { device: vName },
    });
    assert.equal(hNonBr.stpRadio('stp').disabled, true, `expected read-only for 8021q ${vName} on eth1`);
    assert.equal(hNonBr.saveBtn(), undefined);
    assert.equal(hNonBr.uci.ops.length, 0);
  }
});

test('targets br-other when network.lan.device = br-other (bridge) and stays read-only if br-other is not a bridge', async () => {
  // br-other is a bridge while br-lan also exists -> writes ONLY to br-other
  const hOtherBr = await makeHarness({
    extraDevices: [
      { '.type': 'device', '.name': 'br_other_dev', name: 'br-other', type: 'bridge', ports: ['lan3'], stp: '0', mtu: '1500' },
    ],
    lan: { device: 'br-other' },
  });
  assert.equal(hOtherBr.stpRadio('stp').disabled, false);
  selectRadio(hOtherBr.stpRadio('stp'), hOtherBr.window);
  toggleCheck(hOtherBr.jumboCheck(), true, hOtherBr.window);
  hOtherBr.saveBtn().click();
  await tick();
  assert.equal(hOtherBr.uci.get('network', 'br_other_dev', 'stp'), '1');
  assert.equal(hOtherBr.uci.get('network', 'br_other_dev', 'mtu'), '9000');
  assert.equal(hOtherBr.uci.get('network', 'br_lan_dev', 'stp'), null);
  assert.equal(hOtherBr.uci.get('network', 'br_lan_dev', 'mtu'), null);
  assert.equal(hOtherBr.uci.saves, 1);

  // br-other is missing while br-lan exists -> read-only, never writes to br-lan
  const hMissingOther = await makeHarness({
    lan: { device: 'br-other' },
  });
  assert.equal(hMissingOther.stpRadio('stp').disabled, true);
  assert.equal(hMissingOther.jumboCheck().disabled, true);
  assert.equal(hMissingOther.saveBtn(), undefined);
  assert.equal(hMissingOther.uci.ops.length, 0);

  // br-other exists as non-bridge (macvlan) while br-lan exists -> read-only, never writes to br-lan
  const hNonBridgeOther = await makeHarness({
    extraDevices: [
      { '.type': 'device', '.name': 'br_other_dev', name: 'br-other', type: 'macvlan', ifname: 'eth1' },
    ],
    lan: { device: 'br-other' },
  });
  assert.equal(hNonBridgeOther.stpRadio('stp').disabled, true);
  assert.equal(hNonBridgeOther.jumboCheck().disabled, true);
  assert.equal(hNonBridgeOther.saveBtn(), undefined);
  assert.equal(hNonBridgeOther.uci.ops.length, 0);
});

test('handles legacy network.lan configs (ifname, inline type=bridge, and omitted device)', async () => {
  // Legacy ifname='eth1' without device -> read-only despite unrelated br-lan
  const hLegacyEth = await makeHarness({
    lan: { ifname: 'eth1' },
  });
  assert.equal(hLegacyEth.stpRadio('stp').disabled, true);
  assert.equal(hLegacyEth.saveBtn(), undefined);
  assert.equal(hLegacyEth.uci.ops.length, 0);

  // Legacy ifname='br-lan' without device -> editable, writes to br-lan
  const hLegacyBr = await makeHarness({
    lan: { ifname: 'br-lan' },
  });
  assert.equal(hLegacyBr.stpRadio('stp').disabled, false);
  selectRadio(hLegacyBr.stpRadio('stp'), hLegacyBr.window);
  hLegacyBr.saveBtn().click();
  await tick();
  assert.equal(hLegacyBr.uci.get('network', 'br_lan_dev', 'stp'), '1');
  assert.equal(hLegacyBr.uci.saves, 1);

  // Legacy inline bridge (type='bridge', ifname='lan1 lan2') with br-lan device present -> editable
  const hInline = await makeHarness({
    lan: { type: 'bridge', ifname: 'lan1 lan2' },
  });
  assert.equal(hInline.stpRadio('stp').disabled, false);

  // Omitted device and ifname with br-lan device present -> falls back to br-lan
  const hOmitted = await makeHarness({
    lan: {},
  });
  assert.equal(hOmitted.stpRadio('stp').disabled, false);
});
