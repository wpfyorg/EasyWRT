// NODE_PATH=.work/tests/node_modules node --test tests/parental.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const resources = path.join(root, 'overlay/www/luci-static/resources');
const viewPath = path.join(resources, 'view/cortex/set/parental.js');
const setPath = path.join(resources, 'cortex/set.js');
const tick = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(setImmediate); };

if (!String.prototype.format) {
  String.prototype.format = function (...args) {
    return this.replace(/%[sd]/g, (m) => m === '%d' ? Number(args.shift()) : args.shift());
  };
}

function makeDom() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/parental' });
  const { window } = dom;
  const { document } = window;
  window.__intervals = [];
  window.setInterval = (fn, ms) => { window.__intervals.push({ fn, ms, active: true }); return window.__intervals.length; };
  window.clearInterval = (id) => { if (window.__intervals[id - 1]) window.__intervals[id - 1].active = false; };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null && val !== false) {
        el.setAttribute(key, val === true ? '' : val);
        if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'hidden')
          el[key] = val !== false && val != null;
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
  return { window, document, E };
}

function baseStatus(over = {}) {
  return {
    present: true, enabled: true, generation: 'abc', coverage: 'network_bidirectional_device_outbound',
    config: { profiles: [{ id: 'kids', name: 'Kids Wi-Fi', network: 'kids' }],
      windows: [{ id: 'school', profile: 'kids', days: ['mon', 'tue'], start: '22:00', end: '07:00', enabled: true }] },
    networks: [{ name: 'lan', device: 'br-lan' }, { name: 'kids', device: 'br-lan.20' }],
    active: [], paused: [], active_networks: [], pauses: {}, allows: {},
    runtime: { last_ok: 1, last_error: null, active: [], generation: 'abc', updated: 1 },
    offload: { software: false, hardware: false, live: false, active: false },
    blockers: [], table: { exists: true, owned: true, error: null }, cron: { present: true },
    time: 1767652200, clock: { hour: 22, min: 30, wday: 1, mday: 5, mon: 1, year: 2026 },
    drift: false, boot: true, recovery: false, checked: true,
    ...over
  };
}

const DEFAULT_LEASES = [
  { hostname: 'Kids tablet', ipaddr: '192.168.1.26', macaddr: '02:00:00:00:00:06', expires: 3600 },
  { hostname: 'Living Room TV', ipaddr: '192.168.1.22', macaddr: '02:00:00:00:00:02', expires: 3600 }
];

function setup({ status = baseStatus(), review, readonly = false, leases = DEFAULT_LEASES, handlers: extra = {} } = {}) {
  const { window, document, E } = makeDom();
  document.head.append(E('meta', { name: 'cx-remote', content: '192.168.1.50' }));
  const calls = [];
  calls.callerIps = [];
  let current = status;
  const handlers = {
    status: async () => { calls.push(['status']); return current; },
    review: async (config, enabled, callerIp) => {
      calls.callerIps.push(callerIp);
      calls.push(['review', config, enabled]);
      if (review) return typeof review === 'function' ? review(config, enabled) : review;
      return { ok: true, fingerprint: 'f'.repeat(64), blockers: [],
        draft: { enabled, profiles: config.profiles, windows: config.windows },
        changes: { profiles: config.profiles.length, windows: config.windows.length } };
    },
    apply: async (config, enabled, confirm, fingerprint, callerIp) => {
      calls.callerIps.push(callerIp);
      calls.push(['apply', config, enabled, confirm, fingerprint]);
      current = { ...current, enabled, config: { profiles: config.profiles, windows: config.windows } };
      return { ok: true, ...current };
    },
    pause: async (profile, minutes, confirm, callerIp) => {
      calls.callerIps.push(callerIp);
      calls.push(['pause', profile, minutes, confirm]);
      const exp = current.time + minutes * 60;
      current = { ...current, pauses: { ...current.pauses, [profile]: exp },
        active: [{ profile, reasons: ['manual'], manual_expires: exp, schedule: false }], paused: [profile] };
      return { ok: true, ...current };
    },
    resume: async (profile, confirm, minutes) => {
      calls.push(['resume', profile, confirm, minutes]);
      current.allows = minutes ? { [profile]: current.time + minutes * 60 } : {};
      current = { ...current, pauses: {}, active: [], paused: [], still_paused: false };
      return { ok: true, ...current, resumed_profile: profile, still_paused: false };
    },
    allow: async (profile, minutes, confirm, callerIp) => {
      calls.callerIps.push(callerIp);
      calls.push(['allow', profile, minutes, confirm]);
      const paused = current.paused || [];
      current = { ...current, allows: { ...current.allows, [profile]: current.time + minutes * 60 },
        active: paused.includes(profile) ? current.active : [], paused };
      return { ok: true, ...current };
    },
    disable: async (confirm) => {
      calls.push(['disable', confirm]);
      current = { ...current, enabled: false, table: { exists: false, owned: false, error: null }, cron: { present: false } };
      return { ok: true, ...current };
    },
    recover: async () => { calls.push(['recover']); return { ok: true, ...current }; }
  };
  Object.assign(handlers, extra);
  const tree = { children: { admin: { children: { settings: { children: {
    parental: { satisfied: true, readonly }
  } } } } } };
  const modalNodes = [];
  const ui = {
    menu: { load: async () => tree },
    showModal(title, children) {
      const modal = E('div', { class: 'modal test-modal' });
      modal.append(E('h4', {}, [ title ]));
      for (const item of [ children ].flat(Infinity)) {
        if (item == null || item === false) continue;
        modal.append(item instanceof window.Node ? item : document.createTextNode(String(item)));
      }
      document.body.append(modal);
      document.body.classList.add('modal-overlay-active');
      modalNodes.push(modal);
    },
    hideModal() { document.body.classList.remove('modal-overlay-active'); document.querySelectorAll('.test-modal').forEach((n) => n.remove()); },
    changes: { init: async () => { calls.push(['changes.init']); }, apply: () => {} },
    addNotification: (t, m, kind) => { calls.push(['notification', kind]); }
  };
  const drawerEl = document.createElement('aside');
  drawerEl.className = 'test-drawer u-psec-form';
  const drawerState = { title: null, open: false, close: null };
  const cui = {
    drawer(title, build, onclose) {
      drawerEl.replaceChildren();
      drawerState.title = title;
      let open = true;
      const close = () => {
        if (!open) return;
        open = false;
        drawerEl.replaceChildren();
        drawerState.open = false;
        if (onclose) onclose();
      };
      const node = build(close);
      drawerEl.append(node);
      drawerState.open = true;
      drawerState.close = close;
      return { close };
    }
  };
  const uci = {
    load: async () => {}, save: async () => { calls.push(['uci.save']); },
    sections: () => [], get: () => null, set: () => {}, unset: () => {}, add: () => 'x', remove: () => {}
  };
  const MAC = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
  const HHMM = /^([01]?[0-9]|2[0-3]):[0-5][0-9]$/;
  const dom = {
    content(node, children) {
      node.replaceChildren(...[ children ].flat(Infinity).filter((x) => x != null && x !== false && x !== '')
        .map((x) => x instanceof window.Node ? x : document.createTextNode(String(x))));
      return node;
    }
  };
  const L = { url: (s) => '/' + s, toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [ v ], hasViewPermission: () => true };
  const data = {
    IP4: /^(?:\d{1,3}\.){3}\d{1,3}$/, MAC, HHMM, HOSTNAME: /^[A-Za-z0-9-]+$/,
    splitList: (v) => L.toArray(v).join(' ').split(/[ \t\r\n,]+/).filter(Boolean),
    vHHMM: (v) => HHMM.test(String(v ?? '').trim()) ? null : 'Enter a time (HH:MM).',
    icon: () => E('span', { class: 'cx-icon' }),
    loadCss: async () => {}, useStyles: async () => {}, store: () => null,
    chip: (t, cls) => E('span', { class: `u-chip${cls ? ' ' + cls : ''}` }, [ t ]),
    leases: async () => ({ dhcp_leases: leases }),
    ip2n: () => 0, n2ip: () => '0.0.0.0', v6expand: (s) => s,
    isIp: () => false, isIp6: () => false, netOf: () => 0, RELAY_PROTO: 'relay',
    loadOpt: async () => {}, ifaces: async () => [], radios: async () => [], ports: async () => []
  };
  const baseclass = {
    extend(methods) {
      if (!methods.__init__) return methods;
      function Widget(...args) { this.__init__(...args); }
      Widget.prototype = methods;
      return Widget;
    }
  };
  const env = {
    window, document, E, _: (s) => s, view: { extend: (x) => x },
    rpc: { declare: ({ method }) => handlers[method] || (async () => ({ ok: true })) },
    ui, uci, dom, baseclass, data, L, cui,
    Event: window.Event, HTMLElement: window.HTMLElement
  };
  const set = window.Function(...Object.keys(env), fs.readFileSync(setPath, 'utf8'))(...Object.values(env));
  env.set = set;
  const source = fs.readFileSync(viewPath, 'utf8');
  const mod = window.Function(...Object.keys(env), source)(...Object.values(env));
  const mount = async () => {
    const loaded = await mod.load();
    const node = mod.render(loaded);
    document.body.replaceChildren(node, drawerEl);
    await tick(20);
    return node;
  };
  const find = (sel) => document.querySelector(sel);
  const buttons = (scope = document) => [ ...scope.querySelectorAll('button') ];
  const click = async (label, scope = document) => {
    const btn = buttons(scope).find((b) => b.textContent.trim() === label) ||
      buttons(scope).find((b) => b.textContent.includes(label));
    assert.ok(btn, `missing button ${label}; buttons: ${buttons(scope).map((b) => b.textContent).join('|')}`);
    btn.click();
    await tick(25);
  };
  const fire = (el, type = 'input') => el.dispatchEvent(new window.Event(type, { bubbles: true }));
  const row = (label) => [ ...drawerEl.querySelectorAll('.u-frow') ].find((r) => r.querySelector('.u-flabel')?.textContent === label);
  return {
    mod, document, window, E, calls, handlers, mount, find, click, buttons, fire, row,
    getStatus: () => current, setStatus: (s) => { current = s; },
    text: () => document.body.textContent,
    modal: () => find('.test-modal'),
    drawer: drawerEl, drawerState,
    input: (label) => find(`[aria-label="${label}"]`)
  };
}

test('static contract: ACL is narrow, menu path matches view, helper and init are executable', () => {
  const acl = JSON.parse(fs.readFileSync(path.join(root, 'overlay/usr/share/rpcd/acl.d/easywrt-parental.json'), 'utf8'));
  const rule = acl['easywrt-parental'];
  assert.ok(rule);
  assert.deepEqual(rule.read.ubus['easywrt.parental'], ['status', 'review']);
  assert.deepEqual(rule.write.ubus['easywrt.parental'], ['apply', 'pause', 'resume', 'allow', 'disable', 'recover']);
  assert.equal(rule.write.uci, undefined);
  assert.equal(rule.write.file, undefined);
  const menu = JSON.parse(fs.readFileSync(path.join(root, 'overlay/usr/share/luci/menu.d/easywrt-parental.json'), 'utf8'));
  assert.equal(menu['admin/settings/parental'].action.path, 'cortex/set/parental');
  assert.deepEqual(menu['admin/settings/parental'].depends.acl, ['easywrt-parental']);
  const rpcd = fs.readFileSync(path.join(root, 'overlay/usr/share/rpcd/ucode/easywrt-parental.uc'), 'utf8');
  for (const m of ['status', 'review', 'apply', 'pause', 'resume', 'allow', 'disable', 'recover'])
    assert.match(rpcd, new RegExp(`\\b${m}:`));
  assert.ok(fs.statSync(path.join(root, 'overlay/usr/libexec/easywrt-parental')).mode & 0o111);
  assert.ok(fs.statSync(path.join(root, 'overlay/etc/init.d/easywrt-parental')).mode & 0o111);
  const init = fs.readFileSync(path.join(root, 'overlay/etc/init.d/easywrt-parental'), 'utf8');
  assert.match(init, /easywrt-parental stop/);
  assert.doesNotMatch(init, /procd_open_instance/);
});

test('absent add-on renders an honest unavailable message', async () => {
  const c = setup({ status: null });
  await c.mount();
  assert.match(c.text(), /not available on this router/);
  assert.equal(c.find('button'), null);
});

test('status failure stays failed through a failed retry, then Refresh recovers', async () => {
  let attempts = 0;
  const c = setup({ handlers: { status: async () => { c.calls.push(['status']); attempts++; if (attempts <= 2) throw new Error('offline'); return baseStatus(); } } });
  await c.mount();
  assert.ok(c.find('[role=alert]'));
  assert.match(c.text(), /Could not read parental controls state/);
  assert.ok(c.buttons().some((b) => b.textContent === 'Refresh'));
  await c.click('Refresh');
  assert.ok(c.find('[role=alert]'));
  assert.match(c.text(), /Could not read parental controls state/);
  assert.ok(c.buttons().some((b) => b.textContent === 'Refresh'));
  await c.click('Refresh');
  await tick(20);
  assert.match(c.text(), /Kids Wi-Fi/);
});

test('read-only mode shows saved details and warnings without write controls', async () => {
  const off = baseStatus({ offload: { software: true, hardware: false, live: false, active: true } });
  const c = setup({ status: off, readonly: true });
  c.document.defaultView.location.hash = '#device=02%3A00%3A00%3A00%3A00%3A06';
  await c.mount();
  assert.match(c.text(), /Kids Wi-Fi/);
  assert.match(c.text(), /kids \(br-lan\.20\)/);
  assert.match(c.text(), /Mon–Tue · 22:00–07:00/);
  assert.match(c.text(), /Router time: Monday 22:30/);
  assert.match(c.text(), /Flow offloading is on/);
  assert.match(c.text(), /Read-only access/);
  assert.equal(c.find('button'), null);
  assert.equal(c.find('.u-set input, .u-set select'), null);
  assert.equal(c.drawer.children.length, 0);
});

test('empty list has a clear message and create action', async () => {
  const c = setup({ status: baseStatus({ enabled: false, config: { profiles: [], windows: [] }, table: { exists: false, owned: false, error: null }, cron: { present: false }, checked: false }) });
  await c.mount();
  assert.match(c.text(), /No profiles yet/);
  assert.ok(c.buttons(c.find('.ew-parental-status-card')).some((b) => b.textContent.includes('Add person or group')));
  assert.match(c.text(), /0 profiles saved/);
  assert.match(c.text(), /Add a person, a group of devices, or a whole network/);
  await c.click('Add person or group');
  assert.equal(c.drawer.querySelector('input[type=radio][value="person"]').checked, true);
  assert.equal(c.input('Name').placeholder, "e.g. a child's name");
  assert.match(c.drawer.textContent, /Adding the first profile turns parental controls on/);
});

test('table lists profile state and keeps Pause separate from Remove', async () => {
  const c = setup();
  await c.mount();
  const table = c.find('.u-stbl');
  assert.ok(table);
  assert.match(table.textContent, /Kids Wi-Fi/);
  assert.match(table.textContent, /Active/);
  assert.match(table.textContent, /Whole network/);
  assert.match(table.textContent, /Mon–Tue · 22:00–07:00/);
  const pauseBtn = c.buttons(table).find((b) => b.textContent.includes('Pause'));
  assert.ok(pauseBtn);
  assert.match(pauseBtn.className, /ew-parental-btn-pause/);
  assert.ok(pauseBtn.querySelector('.cx-icon'));
  assert.ok(!c.buttons(table).some((b) => /Remove/.test(b.textContent)));
  table.querySelector('tbody tr').click();
  await tick(20);
  assert.equal(c.drawerState.open, true);
  assert.ok(c.buttons(c.drawer).some((b) => b.textContent === 'Remove Profile'));
});

test('table groups schedules and shows device names with the top status card', async () => {
  const c = setup({ status: baseStatus({
    config: {
      profiles: [
        { id: 'kids', name: 'Kids Wi-Fi', network: 'kids', scope: 'network', macs: [] },
        { id: 'tablet', name: 'Kids tablet', network: 'lan', scope: 'devices', macs: ['02:00:00:00:00:06', '02:00:00:00:00:99'] }
      ],
      windows: [
        { id: 'wd', profile: 'kids', days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '21:00', end: '07:00', enabled: true },
        { id: 'we', profile: 'kids', days: ['sat', 'sun'], start: '22:30', end: '08:00', enabled: true },
        { id: 'daily', profile: 'tablet', days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], start: '20:00', end: '07:00', enabled: true }
      ]
    }
  }) });
  await c.mount();
  assert.match(c.text(), /Parental controls are on/);
  assert.ok(c.find('input[aria-label="Parental controls"]'));
  const table = c.find('.u-stbl');
  assert.match(table.textContent, /Weekdays · 21:00–07:00/);
  assert.match(table.textContent, /Weekends · 22:30–08:00/);
  assert.match(table.textContent, /Every day · 20:00–07:00/);
  assert.match(table.textContent, /Kids tablet, 02:00:00:00:00:99/);
});

test('empty schedule time stays empty and is rejected before review', async () => {
  const c = setup();
  await c.mount();
  c.find('.u-stbl tbody tr').click();
  await tick(20);
  const start = c.drawer.querySelector('.ew-parental-times input[type=time]');
  start.value = '';
  c.fire(start, 'input');
  await c.click('Apply Changes', c.drawer);
  assert.match(c.drawer.textContent, /Enter a time \(HH:MM\) for each schedule/);
  assert.ok(!c.calls.some((x) => x[0] === 'review'));
});

test('day selector rejects a schedule with no days before review', async () => {
  const c = setup();
  await c.mount();
  c.find('.u-stbl tbody tr').click();
  await tick(20);
  const block = c.drawer.querySelector('.ew-parental-schedule');
  const selected = [ ...block.querySelectorAll('.ew-parental-day[aria-pressed="true"]') ].map((b) => b.textContent);
  for (const day of selected) await c.click(day, c.drawer.querySelector('.ew-parental-schedule'));
  await c.click('Apply Changes', c.drawer);
  assert.match(c.drawer.textContent, /Choose at least one day for each schedule/);
  assert.ok(!c.calls.some((x) => x[0] === 'review'));
});

test('turn on reviews, confirms with fingerprint, and applies', async () => {
  const c = setup({ status: baseStatus({ enabled: false, config: { profiles: [{ id: 'kids', name: 'Kids Wi-Fi', network: 'kids' }], windows: [] }, table: { exists: false, owned: false, error: null }, cron: { present: false } }) });
  await c.mount();
  const sw = c.find('input[aria-label="Parental controls"]');
  assert.ok(sw);
  sw.checked = true;
  c.fire(sw, 'change');
  await tick(25);
  assert.equal(c.calls.filter((x) => x[0] === 'review').length, 1);
  const modal = c.modal();
  assert.ok(modal);
  assert.match(modal.textContent, /Review changes/);
  assert.match(modal.textContent, /Turn on parental controls for 1 profile and 0 schedules/);
  await c.click('Turn on parental controls', modal);
  const apply = c.calls.find((x) => x[0] === 'apply');
  assert.ok(apply);
  assert.equal(apply[1].profiles[0].id, 'kids');
  assert.equal(apply[2], true);
  assert.equal(apply[3], true);
  assert.equal(apply[4], 'f'.repeat(64));
  assert.match(c.text(), /Parental controls are on/);
});

test('review blockers are shown and no confirm button appears', async () => {
  const c = setup({ status: baseStatus({ enabled: false }), review: { ok: false, blockers: [{ code: 'offload', message: 'Turn off flow offloading in Firewall settings before using parental controls.' }], draft: {}, changes: {} } });
  await c.mount();
  const sw = c.find('input[aria-label="Parental controls"]');
  sw.checked = true;
  c.fire(sw, 'change');
  await tick(25);
  assert.match(c.text(), /Turn off flow offloading/);
  assert.equal(c.modal(), null);
  assert.ok(!c.buttons().some((b) => b.textContent === 'Turn on parental controls'));
  assert.ok(!c.calls.some((x) => x[0] === 'apply'));
});

test('dialogs take focus and Escape answers no', async () => {
  const c = setup();
  await c.mount();
  await c.click('Pause', c.find('.u-stbl'));
  const modal = c.modal(), doc = modal.ownerDocument;
  assert.equal(doc.activeElement, modal.querySelector('select'));
  doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await tick(20);
  assert.equal(c.modal(), null);
  assert.ok(!c.calls.some((x) => x[0] === 'pause'));
});

test('a cancelled dialog returns focus and never answers for the next one', async () => {
  const c = setup();
  await c.mount();
  const pause = () => c.buttons(c.find('.u-stbl')).find((b) => b.textContent.includes('Pause'));
  pause().focus();
  pause().click();
  const doc = c.modal().ownerDocument;
  await c.click('Cancel', c.modal());
  await tick(20);
  assert.equal(doc.activeElement, pause());
  pause().click();
  const esc = new doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  doc.dispatchEvent(esc);
  await tick(20);
  assert.equal(c.modal(), null);
  assert.equal(doc.activeElement, pause());
  await c.click('Pause', c.find('.u-stbl'));
  await c.click('Pause', c.modal());
  assert.ok(c.calls.some((x) => x[0] === 'pause'), 'the page still answers after both dialogs closed');
});

test('a pause can run until the next morning by the router clock', async () => {
  const c = setup();
  await c.mount();
  await c.click('Pause', c.find('.u-stbl'));
  const modal = c.modal(), select = modal.querySelector('select');
  assert.equal(select.value, '60');
  select.value = 'morning';
  c.fire(select, 'change');
  assert.match(modal.textContent, /Kids Wi-Fi until 07:00\?/);
  // Ten minutes pass on the router while the dialog is open.
  c.setStatus({ ...c.getStatus(), clock: { ...c.getStatus().clock, min: 40 } });
  await c.click('Pause', modal);
  await tick(20);
  assert.deepEqual(c.calls.find((x) => x[0] === 'pause'), ['pause', 'kids', 500, true]);
});

test('a morning pause is not sent when the router clock cannot be read', async () => {
  let down = false;
  const c = setup({ handlers: { status: async () => { if (down) throw new Error('offline'); return baseStatus(); } } });
  await c.mount();
  await c.click('Pause', c.find('.u-stbl'));
  const select = c.modal().querySelector('select');
  select.value = 'morning';
  c.fire(select, 'change');
  down = true;
  await c.click('Pause', c.modal());
  await tick(20);
  assert.ok(!c.calls.some((x) => x[0] === 'pause'));
  assert.match(c.text(), /The router did not answer/);
});

test('manual pause and resume require confirmation and explain a remaining schedule', async () => {
  const c = setup();
  await c.mount();
  await c.click('Pause', c.find('.u-stbl'));
  const modal = c.modal();
  assert.ok(modal);
  assert.match(modal.textContent, /Pause routed traffic on Kids Wi-Fi for 1 hour/);
  assert.equal(modal.querySelector('.ew-parental-modal-title').textContent, 'Pause access?');
  assert.ok(modal.querySelector('.ew-parental-modal-icon .cx-icon'));
  assert.ok(modal.querySelector('select option[value="480"]'));
  await c.click('Pause', modal);
  const pause = c.calls.find((x) => x[0] === 'pause');
  assert.deepEqual(pause, ['pause', 'kids', 60, true]);
  await tick(20);
  assert.match(c.text(), /Until 23:30/);
  const rowButtons = c.buttons(c.find('.u-stbl'));
  const resumeBtn = rowButtons.find((b) => b.textContent.includes('Resume'));
  assert.ok(resumeBtn);
  assert.ok(!rowButtons.some((b) => b.textContent.includes('Allow')));
  assert.match(resumeBtn.className, /ew-parental-btn-resume/);
  assert.ok(resumeBtn.querySelector('.cx-icon'));
  await c.click('Resume', c.find('.u-stbl'));
  const modal2 = c.modal();
  assert.match(modal2.textContent, /If a schedule is active/);
  await c.click('Confirm', modal2);
  assert.deepEqual(c.calls.find((x) => x[0] === 'resume'), ['resume', 'kids', true, 0]);
  assert.match(c.text(), /Resumed Kids Wi-Fi/);
});

test('pause offers an overnight length and passes it to the router', async () => {
  const c = setup();
  await c.mount();
  await c.click('Pause', c.find('.u-stbl'));
  const modal = c.modal();
  const select = modal.querySelector('select');
  select.value = '480';
  c.fire(select, 'change');
  assert.match(modal.textContent, /for 8 hours/);
  await c.click('Pause', modal);
  assert.deepEqual(c.calls.find((x) => x[0] === 'pause'), ['pause', 'kids', 480, true]);
});

test('a scheduled profile allows temporary access only after confirmation', async () => {
  const c = setup({ status: baseStatus({ active: [{ profile: 'kids', reasons: ['schedule'], schedule: true }] }) });
  await c.mount();
  await c.click('Allow temporarily', c.find('.u-stbl'));
  assert.ok(!c.calls.some(([op]) => op === 'resume'));
  assert.equal(c.modal().querySelector('.ew-parental-modal-title').textContent, 'Allow temporary access?');
  assert.match(c.modal().querySelector('.ew-parental-modal-icon').className, /ew-parental-modal-icon-allow/);
  await c.click('Allow', c.modal());
  assert.deepEqual(c.calls.find(([op]) => op === 'allow'), ['allow', 'kids', 60, true]);
  assert.equal(c.calls.callerIps[c.calls.callerIps.length - 1], '192.168.1.50');
  await tick(20);
  assert.match(c.text(), /Allowed until 23:30/);
  assert.ok(c.buttons(c.find('.u-stbl')).some((b) => b.textContent === 'End temporary access'));
});

test('editing one profile in the drawer uses Form fields, device names, native times and several schedules', async () => {
  const status = baseStatus({
    config: {
      profiles: [
        { id: 'kids', name: 'Kids Wi-Fi', network: 'kids', scope: 'network', macs: [] },
        { id: 'tablet', name: 'Kids tablet', network: 'lan', scope: 'devices', macs: ['02:00:00:00:00:09'] }
      ],
      windows: [
        { id: 'school', profile: 'kids', days: ['mon', 'tue'], start: '22:00', end: '07:00', enabled: true },
        { id: 'weekend', profile: 'kids', days: ['sat', 'sun'], start: '23:00', end: '08:00', enabled: true },
        { id: 'bed', profile: 'tablet', days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], start: '20:00', end: '07:00', enabled: true }
      ]
    }
  });
  const c = setup({ status });
  await c.mount();
  c.find('.u-stbl tbody tr').click();
  await tick(20);
  assert.equal(c.drawerState.open, true);
  assert.equal(c.drawerState.title, 'Kids Wi-Fi');
  assert.equal(c.input('Name').value, 'Kids Wi-Fi');
  assert.equal(c.input('Network').tagName, 'SELECT');
  const scheduleBlocks = c.drawer.querySelectorAll('.ew-parental-schedule');
  assert.equal(scheduleBlocks.length, 2);
  assert.equal(c.row('Days').querySelector('.ew-parental-days').children.length, 7);
  assert.ok(c.drawer.querySelector('.ew-parental-schedules-head .btn .cx-icon'));
  assert.ok(scheduleBlocks[0].querySelector('.ew-parental-schedule-head .btn .cx-icon'));
  assert.equal(scheduleBlocks[0].querySelector('input[type=time]').value, '22:00');
  assert.equal(scheduleBlocks[0].querySelectorAll('input[type=time]')[1].value, '07:00');
  assert.equal(scheduleBlocks[1].querySelector('input[type=time]').value, '23:00');
  const selectedDays = [ ...scheduleBlocks[0].querySelectorAll('.ew-parental-day[aria-pressed="true"]') ].map((b) => b.textContent);
  assert.deepEqual(selectedDays, [ 'Mon', 'Tue' ]);
  await c.click('Fri', scheduleBlocks[0]);
  const daysAfter = [ ...c.drawer.querySelectorAll('.ew-parental-schedule')[0].querySelectorAll('.ew-parental-day[aria-pressed="true"]') ].map((b) => b.textContent);
  assert.deepEqual(daysAfter, [ 'Mon', 'Tue', 'Fri' ]);
  // Add and remove schedules without leaving the drawer.
  await c.click('Add', c.drawer);
  assert.equal(c.drawer.querySelectorAll('.ew-parental-schedule').length, 3);
  await c.click('Remove', c.drawer.querySelectorAll('.ew-parental-schedule')[2]);
  assert.equal(c.drawer.querySelectorAll('.ew-parental-schedule').length, 2);
  const times = c.drawer.querySelector('.ew-parental-times');
  assert.ok(times);
  assert.equal(times.querySelectorAll('input[type=time]').length, 2);
  const start = times.querySelector('input[type=time]');
  start.value = '21:30';
  c.fire(start, 'input');
  // Save changes through review and confirmation.
  c.input('Name').value = 'Kids Wi-Fi Updated';
  c.fire(c.input('Name'), 'input');
  await c.click('Apply Changes', c.drawer);
  const review = c.calls.find((x) => x[0] === 'review');
  assert.ok(review);
  assert.equal(review[1].profiles.find((p) => p.id === 'kids').name, 'Kids Wi-Fi Updated');
  assert.equal(review[1].windows.filter((w) => w.profile === 'kids').length, 2);
  assert.equal(review[1].windows.find((w) => w.id === 'school').start, '21:30');
  assert.deepEqual(review[1].windows.find((w) => w.id === 'school').days, [ 'sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat' ].filter((d) => [ 'mon', 'tue', 'fri' ].includes(d)));
  await c.click('Save changes', c.modal());
  const apply = c.calls.find((x) => x[0] === 'apply');
  assert.ok(apply);
  assert.equal(apply[3], true);
  assert.equal(apply[4], 'f'.repeat(64));
  assert.ok(!c.calls.some((x) => x[0] === 'uci.save'));
  assert.equal(c.drawer.children.length, 0);
  assert.match(c.text(), /Changes saved/);
});

test('device picker keeps saved offline devices and offers a typed MAC fallback', async () => {
  const status = baseStatus({
    config: {
      profiles: [{ id: 'tablet', name: 'Kids tablet', network: 'lan', scope: 'devices', macs: ['02:00:00:00:00:09'] }],
      windows: [{ id: 'bed', profile: 'tablet', days: ['mon'], start: '20:00', end: '07:00', enabled: true }]
    }
  });
  const c = setup({ status });
  await c.mount();
  c.find('.u-stbl tbody tr').click();
  await tick(20);
  const group = c.drawer.querySelector('[role=group][aria-label="Devices"]');
  assert.ok(group);
  const labels = [ ...group.querySelectorAll('label') ].map((l) => l.textContent);
  assert.ok(labels.some((l) => /Kids tablet/.test(l) && /02:00:00:00:00:06/.test(l)));
  assert.ok(labels.some((l) => /02:00:00:00:00:09/.test(l) && /Offline/.test(l)));
  assert.ok(group.querySelectorAll('label .cx-icon').length >= 2);
  const offline = [ ...group.querySelectorAll('label') ].find((l) => /Offline/.test(l.textContent));
  assert.equal(offline.querySelector('input').checked, true);
  const search = c.input('Search devices');
  search.value = 'kids';
  c.fire(search, 'input');
  assert.equal(group.querySelectorAll('label').length, 1);
  assert.match(group.querySelector('label').textContent, /Kids tablet/);
  search.value = '';
  c.fire(search, 'input');
  assert.ok(group.querySelectorAll('label').length >= 2);
  assert.equal(c.input('Other MAC addresses').type, 'text');
});

test('device enrolment via #device= opens a person profile with the device ticked and keeps that scope through review', async () => {
  const c = setup();
  c.document.defaultView.location.hash = '#device=02%3A00%3A00%3A00%3A00%3A06';
  await c.mount();
  assert.equal(c.drawerState.open, true);
  assert.equal(c.drawerState.title, 'Add person or group');
  assert.equal(c.drawer.querySelector('input[aria-label="Applies to"]'), null);
  const scope = c.drawer.querySelector('input[type=radio][value="person"]');
  assert.equal(scope.checked, true);
  const group = c.drawer.querySelector('[role=group][aria-label="Their devices"]');
  const tablet = [ ...group.querySelectorAll('label') ].find((l) => /Kids tablet/.test(l.textContent));
  assert.equal(tablet.querySelector('input').checked, true);
  assert.match(c.drawer.textContent, /whichever network they use/);
  c.input('Name').value = 'Tablet';
  c.fire(c.input('Name'), 'input');
  await c.click('Add profile', c.drawer);
  const profile = c.calls.find((x) => x[0] === 'review')[1].profiles.at(-1);
  assert.equal(profile.scope, 'person');
  assert.equal(profile.network, '');
  assert.equal(profile.macs[0], '02:00:00:00:00:06');
  assert.match(c.modal().textContent, /Tablet \(a person, on any network\): 02:00:00:00:00:06/);
  assert.ok(!c.calls.some((x) => x[0] === 'apply'));
  await c.click('Add profile', c.modal());
  const apply = c.calls.find((x) => x[0] === 'apply');
  assert.ok(apply);
  assert.equal(apply[4], 'f'.repeat(64));
});

test('device already in a profile opens that profile and moves it to an existing person', async () => {
  const status = baseStatus({ config: { profiles: [
    { id: 'tablet', name: 'Tablet rules', network: 'lan', scope: 'devices', macs: ['02:00:00:00:00:06', '02:00:00:00:00:07'] },
    { id: 'alice', name: 'Alice', network: '', scope: 'person', macs: ['02:00:00:00:00:02'] }
  ], windows: [] } });
  const c = setup({ status });
  c.document.defaultView.location.hash = '#device=02%3A00%3A00%3A00%3A00%3A06';
  await c.mount();
  assert.equal(c.drawerState.open, true);
  assert.equal(c.drawerState.title, 'Tablet rules');
  assert.match(c.drawer.textContent, /This device is in Tablet rules/);
  const offer = c.buttons(c.drawer).find((b) => b.textContent.includes('Move to Alice'));
  assert.ok(offer);
  offer.click();
  await tick();
  assert.equal(c.drawerState.title, 'Alice');
  assert.match(c.drawer.textContent, /Saving moves this device from Tablet rules to Alice/);
  assert.equal(c.drawer.querySelector('input[type=radio][value="person"]').checked, true);
  const group = c.drawer.querySelector('[role=group][aria-label="Their devices"]');
  const tablet = [ ...group.querySelectorAll('label') ].find((l) => /Kids tablet/.test(l.textContent));
  assert.equal(tablet.querySelector('input').checked, true);
  await c.click('Apply Changes', c.drawer);
  const config = c.calls.find((x) => x[0] === 'review')[1];
  assert.equal(config.profiles.length, 2);
  assert.deepEqual(config.profiles.find((p) => p.id === 'alice').macs, ['02:00:00:00:00:06', '02:00:00:00:00:02']);
  assert.deepEqual(config.profiles.find((p) => p.id === 'tablet').macs, ['02:00:00:00:00:07']);
});

test('the only device of a profile is not offered for a move that would empty the profile', async () => {
  const c = setup({ status: baseStatus({ config: { profiles: [
    { id: 'tablet', name: 'Tablet rules', network: 'lan', scope: 'devices', macs: ['02:00:00:00:00:06'] },
    { id: 'alice', name: 'Alice', network: '', scope: 'person', macs: ['02:00:00:00:00:02'] }
  ], windows: [] } }) });
  c.document.defaultView.location.hash = '#device=02%3A00%3A00%3A00%3A00%3A06';
  await c.mount();
  assert.match(c.drawer.textContent, /This is the only device in Tablet rules/);
  assert.equal(c.buttons(c.drawer).some((b) => b.textContent.includes('Move to')), false);
});

test('person profile hides network, picks known devices, allows typed MACs and warns on private addresses', async () => {
  const c = setup();
  await c.mount();
  await c.click('Add person or group');
  c.input('Name').value = 'Alice';
  c.fire(c.input('Name'), 'input');
  const person = c.drawer.querySelector('input[type=radio][value="person"]');
  assert.ok(person);
  assert.equal(person.checked, true);
  assert.equal(c.drawer.querySelector('[role=group][aria-label="Their devices"]'), c.drawer.querySelector('.ew-parental-picker'));
  assert.equal(c.input('Name').placeholder, "e.g. a child's name");
  assert.ok(c.drawer.querySelector('input[type=radio][value="network"]'));
  assert.match(c.drawer.textContent, /Devices on one network/);
  assert.match(c.drawer.textContent, /A person's devices/);
  const group = c.drawer.querySelector('[role=group][aria-label="Their devices"]');
  assert.ok(group);
  assert.match(group.textContent, /Private address — this device may change it\./);
  assert.match(c.drawer.textContent, /whichever network they use/);
  const tablet = [ ...group.querySelectorAll('label') ].find((l) => /Kids tablet/.test(l.textContent));
  tablet.querySelector('input').checked = true;
  c.fire(tablet.querySelector('input'), 'change');
  const more = c.input('Other MAC addresses');
  more.value = '02:00:00:00:00:aa';
  c.fire(more, 'input');
  await c.click('Add profile', c.drawer);
  const profile = c.calls.find((x) => x[0] === 'review')[1].profiles.at(-1);
  assert.deepEqual(c.calls.callerIps, [ '192.168.1.50' ]);
  assert.equal(profile.scope, 'person');
  assert.equal(profile.network, '');
  assert.deepEqual(profile.macs, ['02:00:00:00:00:06', '02:00:00:00:00:aa']);
  assert.match(c.modal().textContent, /Alice \(a person, on any network\): 02:00:00:00:00:06, 02:00:00:00:00:aa/);
});

test('person profile table shows Any network and saved protected warnings in read-only mode', async () => {
  const status = baseStatus({
    config: { profiles: [{ id: 'alice', name: 'Alice', network: '', scope: 'person', macs: ['02:00:00:00:00:06'] }], windows: [] },
    warnings: [{ code: 'protected_device', message: 'Cannot block aa:bb:cc:dd:ee:01 because it is this router\'s own address.' }]
  });
  const c = setup({ status, readonly: true });
  await c.mount();
  assert.match(c.find('.u-stbl').textContent, /Any network/);
  assert.match(c.text(), /Alice/);
  assert.match(c.text(), /Cannot block aa:bb:cc:dd:ee:01/);
  assert.equal(c.find('button'), null);
});

test('typed MAC fallback validates input and is only used when no device is picked', async () => {
  const c = setup();
  await c.mount();
  await c.click('Add person or group');
  c.input('Name').value = 'Spare';
  c.fire(c.input('Name'), 'input');
  const scope = c.drawer.querySelector('input[type=radio][value="devices"]');
  scope.checked = true;
  c.fire(scope, 'change');
  await tick();
  const more = c.input('Other MAC addresses');
  assert.ok(more);
  more.value = 'not-a-mac';
  c.fire(more, 'input');
  await c.click('Add profile', c.drawer);
  assert.match(c.drawer.textContent, /Enter valid MAC addresses/);
  assert.ok(!c.calls.some((x) => x[0] === 'review'));
  more.value = '02:00:00:00:00:aa';
  c.fire(more, 'input');
  await c.click('Add profile', c.drawer);
  const profile = c.calls.find((x) => x[0] === 'review')[1].profiles.at(-1);
  assert.deepEqual(profile.macs, ['02:00:00:00:00:aa']);
});

test('remove profile is in the editor footer, uses review/apply and never calls uci.save', async () => {
  const c = setup();
  await c.mount();
  c.find('.u-stbl tbody tr').click();
  await tick(20);
  await c.click('Remove Profile', c.drawer);
  const modal = c.modal();
  assert.ok(modal);
  assert.match(modal.textContent, /Remove Kids Wi-Fi/);
  assert.match(modal.textContent, /last profile, so parental controls will turn off/);
  await c.click('Remove Profile', modal);
  await tick(25);
  const review = c.calls.find((x) => x[0] === 'review');
  assert.ok(review);
  assert.equal(review[1].profiles.length, 0);
  assert.equal(review[1].windows.length, 0);
  assert.equal(review[2], false);
  const apply = c.calls.find((x) => x[0] === 'apply');
  assert.ok(apply);
  assert.equal(apply[4], 'f'.repeat(64));
  assert.ok(!c.calls.some((x) => x[0] === 'uci.save'));
  assert.ok(!c.calls.some((x) => x[0] === 'changes.init'));
  assert.equal(c.drawer.children.length, 0);
  assert.match(c.text(), /Removed Kids Wi-Fi/);
  assert.match(c.text(), /No profiles yet/);
});

test('delayed review response cannot show confirmation for a changed draft', async () => {
  let resolveReview;
  const c = setup({
    handlers: {
      review: (config, enabled) => {
        c.calls.push(['review', config, enabled]);
        return new Promise((resolve) => { resolveReview = resolve; });
      }
    }
  });
  await c.mount();
  c.find('.u-stbl tbody tr').click();
  await tick(20);
  const name = c.input('Name');
  name.value = 'First';
  c.fire(name, 'input');
  c.buttons(c.drawer).find((b) => b.textContent === 'Apply Changes').click();
  await tick(5);
  const edited = c.input('Name');
  edited.value = 'Second';
  c.fire(edited, 'input');
  resolveReview({ ok: true, fingerprint: 'f'.repeat(64), blockers: [],
    draft: { enabled: true, profiles: [{ id: 'kids', name: 'First', network: 'kids', scope: 'network', macs: [] }], windows: [] },
    changes: { profiles: 1, windows: 0 } });
  await tick(25);
  assert.equal(c.modal(), null);
  assert.equal(c.input('Name').value, 'Second');
  assert.match(c.drawer.textContent, /configuration changed/);
  assert.ok(!c.calls.some((x) => x[0] === 'apply'));
});

test('prototype-named profile IDs render as ordinary profiles', async () => {
  const c = setup({ status: baseStatus({
    config: { profiles: [{ id: 'constructor', name: 'Constructor', network: 'kids' }], windows: [] },
    active: []
  }) });
  await c.mount();
  assert.match(c.text(), /Constructor/);
  assert.match(c.text(), /Active/);
  assert.doesNotMatch(c.text(), /function Object/);
});

test('rejected apply keeps the drawer and its edited fields open', async () => {
  const c = setup({
    handlers: {
      apply: async (...args) => {
        c.calls.push(['apply', ...args]);
        return { ok: false, blockers: [{ code: 'write', message: 'Could not save' }] };
      }
    }
  });
  await c.mount();
  c.find('.u-stbl tbody tr').click();
  await tick(20);
  const name = c.input('Name');
  name.value = 'Unsaved';
  c.fire(name, 'input');
  await c.click('Apply Changes', c.drawer);
  await c.click('Save changes', c.modal());
  await tick(20);
  assert.equal(c.drawerState.open, true);
  assert.equal(c.input('Name').value, 'Unsaved');
  assert.match(c.drawer.textContent, /Could not save/);
  await c.click('Cancel', c.drawer);
  await tick(20);
  assert.equal(c.drawer.children.length, 0);
});

test('periodic status refresh keeps focus and updates observed state after blur', async () => {
  const c = setup();
  await c.mount();
  const pause = c.buttons(c.find('.u-stbl')).find((b) => b.textContent === 'Pause');
  pause.focus();
  assert.equal(c.document.activeElement, pause);
  const win = c.document.defaultView;
  const timer = win.__intervals.at(-1);
  assert.ok(timer && timer.ms <= 60000);
  const exp = 1767652260 + 3600;
  c.setStatus(baseStatus({
    time: 1767652260,
    pauses: { kids: exp },
    active: [{ profile: 'kids', reasons: ['manual'], manual_expires: exp, schedule: false }]
  }));
  await timer.fn();
  await tick(10);
  assert.equal(c.document.activeElement, pause);
  assert.match(c.find('.u-stbl').textContent, /Active/);
  pause.blur();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await tick(10);
  assert.match(c.text(), /Until 23:30/);
});

test('periodic refresh leaves an open editor draft untouched', async () => {
  const c = setup();
  await c.mount();
  c.find('.u-stbl tbody tr').click();
  await tick(20);
  const name = c.input('Name');
  name.value = 'Draft';
  c.fire(name, 'input');
  name.focus();
  const timer = c.document.defaultView.__intervals.at(-1);
  c.setStatus(baseStatus({ enabled: false }));
  await timer.fn();
  await tick(10);
  assert.equal(c.drawerState.open, true);
  assert.equal(c.input('Name').value, 'Draft');
  assert.equal(c.document.activeElement, name);
});

test('closing the drawer externally clears open state and lets the overview refresh', async () => {
  const c = setup();
  await c.mount();
  c.find('.u-stbl tbody tr').click();
  await tick(20);
  assert.equal(c.drawerState.open, true);
  c.drawerState.close();
  await tick(10);
  assert.equal(c.drawerState.open, false);
  const exp = 1767652260 + 3600;
  c.setStatus(baseStatus({
    time: 1767652260,
    pauses: { kids: exp },
    active: [{ profile: 'kids', reasons: ['manual'], manual_expires: exp, schedule: false }]
  }));
  const timer = c.document.defaultView.__intervals.at(-1);
  await timer.fn();
  await tick(10);
  assert.match(c.text(), /Paused/);
  assert.match(c.text(), /Until 23:30/);
});

test('turn off requires confirmation and keeps profiles visible', async () => {
  const c = setup();
  await c.mount();
  const sw = c.find('input[aria-label="Parental controls"]');
  assert.equal(sw.checked, true);
  sw.checked = false;
  c.fire(sw, 'change');
  await tick(25);
  const modal = c.modal();
  assert.match(modal.textContent, /Saved profiles and schedules are kept/);
  await c.click('Turn off', modal);
  assert.deepEqual(c.calls.find((x) => x[0] === 'disable'), ['disable', true]);
  assert.match(c.text(), /Parental controls are off/);
  assert.match(c.find('.u-stbl').textContent, /Kids Wi-Fi/);
  assert.equal(c.find('.u-stbl input'), null);
});

test('drift, recovery and repair are surfaced', async () => {
  const drift = setup({ status: baseStatus({ drift: true }) });
  await drift.mount();
  assert.match(drift.text(), /changed outside EasyWRT/);
  const recovery = setup({ status: baseStatus({ recovery: true }) });
  await recovery.mount();
  assert.match(recovery.text(), /previous change did not finish/);
  assert.ok(recovery.buttons().some((b) => b.textContent === 'Repair'));
  await recovery.click('Repair');
  assert.ok(recovery.calls.some((x) => x[0] === 'recover'));
});

test('DNS filter select follows scope, explains levels and saves the chosen level', async () => {
  const status = baseStatus({
    dns: { installed: true, paired: true, available: true, applied: true, state: 'ok' },
    config: { profiles: [{ id: 'tablet', name: 'Kids tablet', network: 'lan', scope: 'devices',
      macs: ['02:00:00:00:00:06'], dns: 'kids' }], windows: [] }
  });
  const c = setup({ status });
  await c.mount();
  c.find('.u-stbl tbody tr').click();
  await tick(20);
  const select = c.input('DNS filter');
  assert.ok(select);
  assert.equal(select.disabled, false);
  assert.equal(select.value, 'kids');
  assert.match(c.row('DNS filter').textContent, /adult content/);
  select.value = 'strict';
  c.fire(select, 'change');
  await tick();
  assert.match(c.row('DNS filter').textContent, /social media and video/);
  await c.click('Apply Changes', c.drawer);
  const profile = c.calls.find((x) => x[0] === 'review')[1].profiles[0];
  assert.equal(profile.dns, 'strict');
  assert.equal(c.calls.callerIps[0], '192.168.1.50');

  await c.click('Add person or group');
  assert.equal(c.row('DNS filter').hidden, false);
  const devices = c.drawer.querySelector('input[type=radio][value="devices"]');
  devices.checked = true;
  c.fire(devices, 'change');
  await tick();
  assert.equal(c.row('DNS filter').hidden, false);
  assert.equal(c.input('DNS filter').value, 'off');
  assert.match(c.row('DNS filter').textContent, /No DNS filter for this profile/);
  assert.match(c.row('DNS filter').textContent, /within about a minute/);
});

test('DNS filter is disabled with one warning and link when AdGuard is missing, stopped or unpaired', async () => {
  for (const dns of [
    { installed: false, paired: false, available: false, applied: false, state: 'not_installed' },
    { installed: true, paired: false, available: false, applied: false, state: 'not_paired' },
    { installed: true, paired: true, available: false, applied: false, state: 'stopped' }
  ]) {
    const c = setup({ status: baseStatus({ dns }) });
    await c.mount();
    await c.click('Add person or group');
    const devices = c.drawer.querySelector('input[type=radio][value="devices"]');
    devices.checked = true;
    c.fire(devices, 'change');
    await tick();
    const select = c.input('DNS filter');
    assert.equal(select.disabled, true);
    const row = c.row('DNS filter');
    assert.match(row.textContent, /saved DNS filter level is not applied now/);
    assert.match(row.textContent, /needs AdGuard Home/);
    assert.doesNotMatch(row.textContent, /adult content/);
    const link = row.querySelector('a');
    assert.ok(link);
    assert.equal(link.textContent, 'Open Protection');
    assert.equal(link.getAttribute('href'), '/admin/settings/protection');
  }
});

test('DNS filter status warning is visible in read-only mode without edit controls', async () => {
  const status = baseStatus({
    dns: { installed: true, paired: true, applied: false, state: 'failed', error: 'conflict',
      message: 'DNS filtering was not applied: 02:00:00:00:00:01 is already used by AdGuard client "My Tablet".' },
    config: { profiles: [{ id: 'kid', name: 'Kid', network: 'kids', scope: 'devices',
      macs: ['02:00:00:00:00:01'], dns: 'kids' }], windows: [] }
  });
  const c = setup({ status, readonly: true });
  await c.mount();
  assert.match(c.text(), /already used by AdGuard client "My Tablet"/);
  assert.equal(c.find('button'), null);
  assert.equal(c.find('.u-set input, .u-set select'), null);
});

test('Parental phone layout gives day buttons and the page toggle a 44px tap area', () => {
  const css = fs.readFileSync(path.join(resources, 'cortex/set.css'), 'utf8');
  assert.match(css, /\.ew-parental-days \{ gap: 4px; \}/);
  assert.match(css, /\.ew-parental-day \{ min-width: 44px; height: 44px; min-height: 44px; padding: 0 2px; \}/);
  assert.match(css, /\.ew-parental-switch \{ min-height: 44px; min-width: 44px;/);
});
