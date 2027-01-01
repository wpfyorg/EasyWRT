// NODE_PATH=.work/tests/node_modules node --test tests/wifi-schedule.test.cjs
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
    unload() {},
    sections(cfg, type) { return list(cfg).filter((s) => !type || s['.type'] === type); },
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
    async save() { saves += 1; },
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
  schedules = [],
  cronOk = true,
  rpcAvailable = true,
  readOnly = false,
  menuReadOnly = false,
  setScheduleHandler = null,
  deleteScheduleHandler = null,
} = {}) {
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
      { '.type': 'wifi-iface', '.name': 'wif_kids', device: 'radio0', mode: 'ap', network: 'lan', ssid: 'Kids', encryption: 'sae-mixed', key: 'kidspass123' },
      { '.type': 'wifi-iface', '.name': 'wif_guest', device: 'radio1', mode: 'ap', network: 'lan', ssid: 'Guest', encryption: 'sae-mixed', key: 'guestpass123', disabled: '1' },
    ],
  });

  let currentSchedules = schedules.map((s) => ({ ...s, days: (s.days || []).slice() }));
  const rpcCalls = [];
  const rpc = {
    declare({ object, method }) {
      if (object !== 'easywrt.wifi')
        return async () => [];
      return async (...args) => {
        rpcCalls.push({ method, args });
        if (!rpcAvailable)
          throw new Error('Object not found');
        if (method === 'schedules')
          return { schedules: currentSchedules.map((s) => ({ ...s, days: s.days.slice() })), cron_ok: cronOk };
        if (method === 'set_schedule') {
          if (setScheduleHandler) return setScheduleHandler(...args);
          const [ssid, enabled, days, pause_start, pause_end] = args;
          const next = { ssid, enabled, days: days.slice().sort((a, b) => a - b), pause_start, pause_end, paused: false };
          currentSchedules = currentSchedules.filter((s) => s.ssid !== ssid).concat([next]);
          return { ok: true, schedule: next, schedules: currentSchedules, cron_ok: cronOk };
        }
        if (method === 'delete_schedule') {
          if (deleteScheduleHandler) return deleteScheduleHandler(...args);
          const [ssid] = args;
          const had = currentSchedules.some((s) => s.ssid === ssid);
          currentSchedules = currentSchedules.filter((s) => s.ssid !== ssid);
          return { ok: true, deleted: had, schedules: currentSchedules, cron_ok: cronOk };
        }
        return {};
      };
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
    store: (() => { const saved = {}; return (k, v) => v === undefined ? saved[k] : (saved[k] = v); })(),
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
    hasViewPermission: () => !readOnly,
    require: async () => { throw new Error('optional module absent'); },
  };

  const calls = { apply: [], changesInit: 0, notifications: [], modalConfirm: null };
  const ui = {
    menu: {
      load: async () => ({
        children: { admin: { children: { wifi: { satisfied: true, readonly: readOnly || menuReadOnly }, settings: { children: {} } } } },
      }),
    },
    changes: {
      init: async () => { calls.changesInit += 1; },
      apply: (checked) => { calls.apply.push(checked); },
    },
    addNotification: (title, body, type) => calls.notifications.push({ title, text: body?.textContent || '', type }),
    showModal: (title, body) => {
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

  return { window, document, uci, ui, wifi, calls, rpcCalls, get drawer() { return drawerState; }, mount };
}

function findButton(root, label) {
  return [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
}

function findRowByText(root, label) {
  return [...root.querySelectorAll('.u-frow')].find((r) => r.querySelector('.u-flabel')?.textContent.trim() === label);
}

function setInput(el, value) {
  el.value = value;
  el.dispatchEvent(new el.ownerDocument.defaultView.Event('input', { bubbles: true }));
}

test('SSID list shows quiet indicator only for enabled schedules (Scheduled / Paused by schedule)', async () => {
  const h = makeHarness({
    schedules: [
      { ssid: 'Kids', enabled: true, days: [1, 2, 3, 4, 5], pause_start: '23:00', pause_end: '07:00', paused: false },
      { ssid: 'Guest', enabled: true, days: [0, 6], pause_start: '22:00', pause_end: '08:00', paused: true },
    ],
  });
  const root = await h.mount();
  const rows = [...root.querySelectorAll('tbody tr')];
  const byName = Object.fromEntries(rows.map((tr) => [tr.querySelector('strong').textContent, tr]));

  // Unscheduled SSID has no chip in its Name cell
  assert.equal(byName.Home.querySelector('td.u-wfc-n .u-chip'), null);

  // Scheduled active (not currently paused) shows "Scheduled"
  const kidsChip = byName.Kids.querySelector('td.u-wfc-n .u-chip');
  assert.ok(kidsChip);
  assert.equal(kidsChip.textContent, 'Scheduled');
  assert.equal(kidsChip.classList.contains('off'), false);

  // Paused by schedule shows "Paused by schedule" with quiet off chip
  const guestChip = byName.Guest.querySelector('td.u-wfc-n .u-chip');
  assert.ok(guestChip);
  assert.equal(guestChip.textContent, 'Paused by schedule');
  assert.equal(guestChip.classList.contains('off'), true);
});

test('Edit drawer saves, validates, updates, renames and deletes Wi-Fi schedules cleanly', async () => {
  const h = makeHarness();
  const root = await h.mount();

  // Open Home (no existing schedule)
  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Home'));
  assert.match(h.drawer.box.textContent, /WiFi Schedule/);

  const toggle = findRowByText(h.drawer.box, 'Pause Schedule').querySelector('input[type="checkbox"]');
  const daysRow = findRowByText(h.drawer.box, 'Days');
  const startRow = findRowByText(h.drawer.box, 'Pause at');
  const endRow = findRowByText(h.drawer.box, 'Resume at');

  // Off by default -> fields hidden
  assert.equal(toggle.checked, false);
  assert.equal(daysRow.hidden, true);
  assert.equal(startRow.hidden, true);
  assert.equal(endRow.hidden, true);

  // Toggle ON -> reveals Mon-Sun checkboxes, time inputs and honest note
  toggle.click();
  assert.equal(daysRow.hidden, false);
  assert.equal(startRow.hidden, false);
  assert.equal(endRow.hidden, false);
  assert.deepEqual(
    [...daysRow.querySelectorAll('label span')].map((s) => s.textContent),
    ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  );
  assert.match(
    h.drawer.box.textContent,
    /Turns off this local router WiFi during the chosen hours\. Reloads the radio briefly at each change; remote access points are not affected\./,
  );

  // Validation: identical start & end time rejected
  const startInput = startRow.querySelector('input');
  const endInput = endRow.querySelector('input');
  setInput(startInput, '23:00');
  setInput(endInput, '23:00');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  assert.match(h.drawer.box.textContent, /Pause and resume times must differ/);
  assert.equal(h.rpcCalls.filter((c) => c.method === 'set_schedule').length, 0);

  // Validation: unchecking all days rejected
  setInput(endInput, '07:00');
  const dayBoxes = [...daysRow.querySelectorAll('input[type="checkbox"]')];
  for (const box of dayBoxes) box.click();
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  assert.match(h.drawer.box.textContent, /Select at least one day/);
  assert.equal(h.rpcCalls.filter((c) => c.method === 'set_schedule').length, 0);

  // Select Mon..Fri (first 5 checkboxes) and save
  for (let i = 0; i < 5; i++) dayBoxes[i].click();
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  await tick();

  const setCalls = h.rpcCalls.filter((c) => c.method === 'set_schedule');
  assert.equal(setCalls.length, 1);
  assert.deepEqual(setCalls[0].args, ['Home', true, [1, 2, 3, 4, 5], '23:00', '07:00']);
  assert.equal(h.drawer.closed, true);
  // Schedule-only edit commits via RPC immediately and must NOT trigger spurious UCI save/apply
  assert.equal(h.uci.saves, 0);
  assert.deepEqual(h.calls.apply, []);

  // SSID list now displays "Scheduled" chip on Home
  const homeRow = [...root.querySelectorAll('tbody tr')].find((tr) => tr.querySelector('strong').textContent === 'Home');
  assert.equal(homeRow.querySelector('td.u-wfc-n .u-chip')?.textContent, 'Scheduled');

  // Reopen Home, turn schedule OFF and save -> calls delete_schedule and removes chip
  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Home'));
  const toggle2 = findRowByText(h.drawer.box, 'Pause Schedule').querySelector('input[type="checkbox"]');
  assert.equal(toggle2.checked, true);
  toggle2.click();
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  await tick();

  const delCalls = h.rpcCalls.filter((c) => c.method === 'delete_schedule');
  assert.equal(delCalls.length, 1);
  assert.deepEqual(delCalls[0].args, ['Home']);
  const homeRowAfter = [...root.querySelectorAll('tbody tr')].find((tr) => tr.querySelector('strong').textContent === 'Home');
  assert.equal(homeRowAfter.querySelector('td.u-wfc-n .u-chip'), null);
});

test('Removing a scheduled Wi-Fi network deletes its schedule too', async () => {
  const h = makeHarness({
    schedules: [
      { ssid: 'Kids', enabled: true, days: [1, 2, 3, 4, 5], pause_start: '23:00', pause_end: '07:00', paused: false },
    ],
  });
  await h.mount();

  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Kids'));
  findButton(h.drawer.box, 'Remove WiFi').click();
  const confirmBtn = findButton(h.calls.modal, 'Remove WiFi');
  confirmBtn.click();
  await tick();
  await tick();

  const delCalls = h.rpcCalls.filter((c) => c.method === 'delete_schedule');
  assert.equal(delCalls.length, 1);
  assert.deepEqual(delCalls[0].args, ['Kids']);
});

test('Read-only session hides editable schedule controls and never mutates schedules', async () => {
  const h = makeHarness({
    readOnly: true,
    schedules: [
      { ssid: 'Kids', enabled: true, days: [1, 2, 3, 4, 5], pause_start: '23:00', pause_end: '07:00', paused: false },
    ],
  });
  await h.mount();

  // Existing scheduled SSID shows static summary only, no schedule toggle or time inputs
  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Kids'));
  assert.match(h.drawer.box.textContent, /23:00–07:00/);
  assert.equal(h.drawer.box.querySelector('input[type="time"]'), null);
  assert.equal(findRowByText(h.drawer.box, 'Days'), undefined);

  // Unscheduled SSID hides WiFi Schedule section entirely in read-only mode
  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Home'));
  assert.doesNotMatch(h.drawer.box.textContent, /WiFi Schedule/);
  assert.equal(h.rpcCalls.filter((c) => c.method !== 'schedules').length, 0);
});

test('Gracefully degrades when easywrt.wifi RPC is unavailable or set_schedule fails', async () => {
  // 1. RPC unavailable on load
  const hAbsent = makeHarness({ rpcAvailable: false });
  const root = await hAbsent.mount();
  assert.ok(root.querySelector('table'));
  hAbsent.wifi.edit(hAbsent.wifi.groups().find((g) => g.ssid === 'Home'));
  assert.doesNotMatch(hAbsent.drawer.box.textContent, /WiFi Schedule/);

  // 2. set_schedule failure surfaces error without staging UCI changes
  const hFail = makeHarness({
    cronOk: false,
    setScheduleHandler: async () => ({ ok: false, error: 'could not update root crontab' }),
  });
  await hFail.mount();
  hFail.wifi.edit(hFail.wifi.groups().find((g) => g.ssid === 'Home'));
  const toggle = findRowByText(hFail.drawer.box, 'Pause Schedule').querySelector('input[type="checkbox"]');
  toggle.click();
  assert.match(hFail.drawer.box.textContent, /cron/);

  findButton(hFail.drawer.box, 'Apply Changes').click();
  await tick();
  await tick();

  assert.equal(hFail.drawer.closed, false, 'drawer stays open on RPC failure');
  assert.match(hFail.drawer.box.querySelector('.u-ebar-msg')?.textContent || '', /could not update root crontab/);
  assert.equal(hFail.uci.saves, 0);
  assert.deepEqual(hFail.calls.apply, []);
});

test('Turning off a currently paused schedule resumes wireless state in UI without staging UCI', async () => {
  const h = makeHarness({
    schedules: [
      { ssid: 'Guest', enabled: true, days: [0, 6], pause_start: '22:00', pause_end: '08:00', paused: true },
    ],
    deleteScheduleHandler: async () => {
      delete backend.find((s) => s['.name'] === 'wif_guest').disabled;
      return { ok: true, deleted: true, resumed: true, schedules: [], cron_ok: true };
    },
  });
  const root = await h.mount();

  const backend = structuredClone(h.uci.store.wireless);
  h.uci.unload = () => { h.uci.store.wireless = []; };
  h.uci.load = async () => { h.uci.store.wireless = structuredClone(backend); };
  const guestBefore = [...root.querySelectorAll('tbody tr')].find((tr) => tr.querySelector('strong').textContent === 'Guest');
  assert.equal(guestBefore.querySelector('td.u-wfc-n .u-chip')?.textContent, 'Paused by schedule');
  assert.equal(guestBefore.querySelector('td.u-wfc-b .u-chip')?.classList.contains('off'), true);

  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Guest'));
  const toggle = findRowByText(h.drawer.box, 'Pause Schedule').querySelector('input[type="checkbox"]');
  toggle.click();
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  await tick();

  assert.equal(h.drawer.closed, true);
  assert.equal(h.uci.saves, 0);
  assert.deepEqual(h.calls.apply, []);
  const guestAfter = [...root.querySelectorAll('tbody tr')].find((tr) => tr.querySelector('strong').textContent === 'Guest');
  assert.equal(guestAfter.querySelector('td.u-wfc-n .u-chip'), null);
  assert.equal(guestAfter.querySelector('td.u-wfc-b .u-chip')?.classList.contains('off'), false);
});

test('retry compares against the persisted schedule and retries failed wireless loads', async () => {
  const h = makeHarness({ deleteScheduleHandler: async () => ({ ok: true, resumed: true, schedules: [] }) });
  await h.mount();
  const home = h.wifi.groups().find((g) => g.ssid === 'Home');
  const v = { sched_enabled: true, sched_start: '22:00', sched_end: '08:00', sched_days: ['1'] };
  await h.wifi.saveSchedule(home, v);
  await h.wifi.saveSchedule(home, v);
  let unloaded = 0;
  h.uci.unload = () => { unloaded++; };
  h.uci.load = async () => { if (unloaded < 2) throw new Error('load failed'); };
  v.sched_enabled = false;
  await assert.rejects(h.wifi.saveSchedule(home, v), /load failed/);
  await h.wifi.saveSchedule(home, v);
  assert.equal(unloaded, 2);
  assert.deepEqual(h.rpcCalls.map((c) => c.method), ['schedules', 'set_schedule', 'delete_schedule']);
});

test('an immediate pause prevents staging a newly enabled band', async () => {
  const h = makeHarness({ setScheduleHandler: async () => ({ ok: true, reloaded: true,
    schedules: [{ ssid: 'Home', enabled: true, paused: true }] }) });
  await h.mount();
  const home = h.wifi.groups().find((g) => g.ssid === 'Home');
  await assert.rejects(h.wifi.save(home, { sched_enabled: true, radios: ['radio0', 'radio1'] }, {}), /Resume it/);
  assert.equal(h.wifi.groups().find((g) => g.ssid === 'Home').ifaces.length, 1);
});

test('another SSID resuming does not override a manually disabled network', async () => {
  const h = makeHarness({
    schedules: [{ ssid: 'Guest', enabled: true, days: [1], pause_start: '22:00', pause_end: '08:00', paused: false }],
    deleteScheduleHandler: async () => ({ ok: true, resumed: true, schedules: [] }),
  });
  await h.mount();
  const guest = h.wifi.groups().find((g) => g.ssid === 'Guest');
  assert.equal(await h.wifi.saveSchedule(guest, { sched_enabled: false }), false);
  assert.equal(h.uci.get('wireless', 'wif_guest', 'disabled'), '1');
});

test('Simultaneous SSID rename and schedule change is blocked; Cancel leaves both untouched', async () => {
  const h = makeHarness({
    schedules: [
      { ssid: 'Kids', enabled: true, days: [1, 2, 3, 4, 5], pause_start: '23:00', pause_end: '07:00', paused: false },
    ],
  });
  await h.mount();

  // 1. Renaming an SSID that has an active schedule is blocked until schedule is turned off
  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Kids'));
  const ssidInput = findRowByText(h.drawer.box, 'WiFi Name').querySelector('input');
  setInput(ssidInput, 'Kids 2');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  assert.match(h.drawer.box.textContent, /Turn off the pause schedule before renaming this WiFi network/);
  assert.equal(h.rpcCalls.filter((c) => c.method !== 'schedules').length, 0);
  assert.equal(h.uci.saves, 0);
  findButton(h.drawer.box, 'Cancel').click();
  assert.equal(h.drawer.closed, true);

  // 2. Renaming an unscheduled SSID while enabling a schedule in the same step is blocked
  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Home'));
  setInput(findRowByText(h.drawer.box, 'WiFi Name').querySelector('input'), 'Home 2');
  findRowByText(h.drawer.box, 'Pause Schedule').querySelector('input[type="checkbox"]').click();
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  assert.match(h.drawer.box.textContent, /Apply the WiFi name change first, then enable a pause schedule/);
  assert.equal(h.rpcCalls.filter((c) => c.method !== 'schedules').length, 0);
  assert.equal(h.uci.saves, 0);
});

test('Creating a new SSID hides immediate-commit schedule controls and disabled schedules stay intact on unrelated edits', async () => {
  const h = makeHarness({
    schedules: [
      { ssid: 'Home', enabled: false, days: [1], pause_start: '23:00', pause_end: '07:00', paused: false },
    ],
  });
  await h.mount();

  // Create New / Guest drawers hide WiFi Schedule so Save for Later + Revert cannot orphan schedules
  h.wifi.edit(null);
  assert.doesNotMatch(h.drawer.box.textContent, /WiFi Schedule/);
  h.wifi.edit(null, 'guest');
  assert.doesNotMatch(h.drawer.box.textContent, /WiFi Schedule/);

  // Editing password on Home with a pre-existing disabled schedule must NOT delete that schedule
  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Home'));
  setInput(findRowByText(h.drawer.box, 'Password').querySelector('input'), 'newhomepass123');
  findButton(h.drawer.box, 'Apply Changes').click();
  await tick();
  await tick();

  assert.equal(h.rpcCalls.filter((c) => c.method === 'delete_schedule').length, 0);
  assert.equal(h.rpcCalls.filter((c) => c.method === 'set_schedule').length, 0);
  assert.equal(h.uci.saves, 1);
  assert.deepEqual(h.calls.apply, [true]);
});

test('Remove WiFi warns of immediate schedule deletion and aborts uci.remove if delete_schedule fails', async () => {
  const h = makeHarness({
    schedules: [
      { ssid: 'Kids', enabled: true, days: [1, 2, 3, 4, 5], pause_start: '23:00', pause_end: '07:00', paused: false },
    ],
    deleteScheduleHandler: async () => ({ ok: false, error: 'crontab busy' }),
  });
  await h.mount();

  h.wifi.edit(h.wifi.groups().find((g) => g.ssid === 'Kids'));
  findButton(h.drawer.box, 'Remove WiFi').click();
  assert.match(h.calls.modal.textContent, /Its pause schedule will be removed immediately\./);
  findButton(h.calls.modal, 'Remove WiFi').click();
  await tick();
  await tick();

  assert.equal(h.drawer.closed, false);
  assert.match(h.drawer.box.querySelector('.u-ebar-msg')?.textContent || '', /crontab busy/);
  assert.ok(h.uci.get('wireless', 'wif_kids'), 'wireless section must remain intact when schedule deletion fails');
  assert.equal(h.uci.saves, 0);
});

test('Turn Off asks first, then really saves and applies with rollback', async () => {
  const h = makeHarness();
  const root = await h.mount();
  const row = (name) => [...root.querySelectorAll('tbody tr')].find((tr) => tr.querySelector('strong').textContent === name);

  findButton(row('Home'), 'Turn Off').click();
  assert.match(h.calls.modal.textContent, /No devices are connected to it now/);
  assert.equal(h.uci.saves, 0);
  findButton(h.calls.modal, 'Cancel').click();
  assert.equal(h.uci.get('wireless', 'wif_home', 'disabled'), null, 'cancel changes nothing');

  findButton(row('Home'), 'Turn Off').click();
  findButton(h.calls.modal, 'Turn Off').click();
  await tick();
  assert.equal(h.uci.get('wireless', 'wif_home', 'disabled'), '1');
  assert.equal(h.uci.saves, 1);
  assert.deepEqual(h.calls.apply, [true]);

  findButton(row('Guest'), 'Turn On').click();
  findButton(h.calls.modal, 'Turn On').click();
  await tick();
  assert.equal(h.uci.get('wireless', 'wif_guest', 'disabled'), null);
});

test('a network whose radio is off says so and still offers Turn Off', async () => {
  const h = makeHarness();
  h.uci.set('wireless', 'radio0', 'disabled', '1');
  const root = await h.mount();
  const home = [...root.querySelectorAll('tbody tr')].find((tr) => tr.querySelector('strong').textContent === 'Home');
  assert.match(home.querySelector('td.u-wfc-st').textContent, /Radio off/);
  assert.ok(findButton(home, 'Turn Off'));
});

test('Turn Off does not apply unsaved changes from another page', async () => {
  const h = makeHarness();
  const root = await h.mount();
  h.ui.changes.changes = { firewall: [['set', 'x', 'y', 'z']] };
  const home = [...root.querySelectorAll('tbody tr')].find((tr) => tr.querySelector('strong').textContent === 'Home');
  findButton(home, 'Turn Off').click();
  assert.match(h.calls.modal.textContent, /unsaved changes from another page/);
  assert.ok(!/Turn Off/.test(h.calls.modal.textContent));
  assert.equal(h.uci.saves, 0);
});
