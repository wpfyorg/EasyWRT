'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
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

const LEASES = [
  { hostname: 'Kids tablet', ipaddr: '192.168.1.26', macaddr: '02:00:00:00:00:06', expires: 3600 },
  { hostname: 'Living Room TV', ipaddr: '192.168.1.22', macaddr: '02:00:00:00:00:02', expires: 3600 }
];

function emptyModel(over = {}) {
  return {
    schema: 2, enabled: false, people: [], lists: [], rules: [],
    pauses: {}, allows: {}, pause_set: [], pause_boot: [], pause_uptime: [],
    ...over
  };
}

function sampleModel(over = {}) {
  return {
    schema: 2, enabled: true,
    people: [
      { id: 'ram', name: 'Ram', macs: [ '02:00:00:00:00:06', '02:00:00:00:00:02' ] },
      { id: 'sita', name: 'Sita', macs: [ '02:00:00:00:00:07' ] }
    ],
    lists: [
      { id: 'builtin-standard', name: 'Standard', builtin: 'standard', apps: [], domains: [] },
      { id: 'games', name: 'Games after school', preset: 'gaming', apps: [ 'steam', 'discord' ], domains: [ 'roblox.com' ] }
    ],
    rules: [
      { id: 'r1', name: 'school nights', who: 'person', person: 'ram', macs: [], network: '', what: 'internet', lists: [], always: false, days: [ 'mon', 'tue' ], start: '21:00', end: '07:00', enabled: true },
      { id: 'r2', name: '', who: 'person', person: 'sita', macs: [], network: '', what: 'lists', lists: [ 'games' ], always: true, days: [], start: '', end: '', enabled: true }
    ],
    pauses: {}, allows: {}, pause_set: [], pause_boot: [], pause_uptime: [],
    ...over
  };
}

function baseStatus(over = {}) {
  const model = over.model === undefined ? sampleModel() : over.model;
  return {
    ok: true, present: true, enabled: model ? !!model.enabled : false, generation: 'abc',
    model,
    migration: null, drift: false, boot: true, recovery: false, checked: true,
    active: [], paused: [], pauses: {}, allows: {}, active_networks: [],
    runtime: { last_ok: 1, last_error: null, active: [], generation: 'abc', updated: 1 },
    dns: { available: true, installed: true, paired: true, applied: true, state: 'ok' },
    networks: [ { name: 'lan', device: 'br-lan' } ],
    offload: { software: false, hardware: false, live: false, active: false },
    blockers: [], warnings: [], notices: [],
    table: { exists: true, owned: true, error: null }, cron: { present: true },
    time: 1767652200, clock: { hour: 22, min: 30, wday: 1, mday: 5, mon: 1, year: 2026 },
    ...over
  };
}

function setup({ status = baseStatus(), review, readonly = false, leases = LEASES, handlers: extra = {} } = {}) {
  const { window, document, E } = makeDom();
  document.head.append(E('meta', { name: 'cx-remote', content: '192.168.1.50' }));
  const calls = [];
  calls.callerIps = [];
  let current = status;
  const handlers = {
    status: async () => { calls.push([ 'status' ]); return current; },
    review: async (config, enabled, callerIp) => {
      calls.callerIps.push(callerIp);
      calls.push([ 'review', config, enabled ]);
      if (review) return typeof review === 'function' ? review(config, enabled) : review;
      return { ok: true, fingerprint: 'f'.repeat(64), blockers: [], notices: [],
        draft: config, changes: { people: (config.people || []).length, rules: (config.rules || []).length } };
    },
    apply: async (config, enabled, confirm, fingerprint, callerIp) => {
      calls.callerIps.push(callerIp);
      calls.push([ 'apply', config, enabled, confirm, fingerprint ]);
      current = { ...current, ok: true, enabled, model: { ...config, enabled } };
      return { ...current };
    },
    pause: async (target, minutes, confirm, callerIp) => {
      calls.callerIps.push(callerIp);
      calls.push([ 'pause', target, minutes, confirm ]);
      const exp = current.time + minutes * 60;
      current = { ...current, pauses: { ...current.pauses, [target]: exp }, allows: { ...current.allows },
        paused: [ target ], active: [ { profile: target, reasons: [ 'manual' ], manual_expires: exp, schedule: false } ] };
      return { ...current };
    },
    resume: async (target, confirm, callerIp) => {
      calls.callerIps.push(callerIp);
      calls.push([ 'resume', target, confirm ]);
      const pauses = { ...current.pauses }; delete pauses[target];
      const allows = { ...current.allows }; delete allows[target];
      current = { ...current, pauses, allows, paused: [], active: [] };
      return { ...current, resumed_profile: target, still_paused: false };
    },
    allow: async (target, minutes, confirm, callerIp) => {
      calls.callerIps.push(callerIp);
      calls.push([ 'allow', target, minutes, confirm ]);
      const exp = current.time + minutes * 60;
      const stillPaused = current.pauses && current.pauses[target] > current.time;
      current = { ...current, allows: { ...current.allows, [target]: exp },
        active: stillPaused ? current.active : [], paused: stillPaused ? current.paused : [] };
      return { ...current };
    }
  };
  Object.assign(handlers, extra);
  const tree = { children: { admin: { children: { settings: { children: { parental: { satisfied: true, readonly } } } } } } };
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
    },
    hideModal() { document.body.classList.remove('modal-overlay-active'); document.querySelectorAll('.test-modal').forEach((n) => n.remove()); },
    changes: { init: async () => { calls.push([ 'changes.init' ]); }, apply: () => {} },
    addNotification: (t, m, kind) => { calls.push([ 'notification', kind ]); }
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
  const uci = { load: async () => {}, save: async () => {}, sections: () => [], get: () => null, set: () => {}, unset: () => {}, add: () => 'x', remove: () => {} };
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
  const marks = window.Function('baseclass', fs.readFileSync(path.join(resources, 'cortex/marks.js'), 'utf8'))(baseclass);
  const env = {
    window, document, E, _: (s) => s, view: { extend: (x) => x }, marks,
    rpc: { declare: ({ object, method }) => {
      if (object !== 'easywrt.parental') return async () => ({ ok: true });
      return handlers[method] || (async () => ({ ok: true }));
    } },
    ui, uci, dom, baseclass, data, L, cui,
    Event: window.Event, HTMLElement: window.HTMLElement,
    poll: { add: (fn, ms) => { window.__intervals.push({ fn, ms, active: true }); } }
  };
  const set = window.Function(...Object.keys(env), fs.readFileSync(setPath, 'utf8'))(...Object.values(env));
  env.set = set;
  const mod = window.Function(...Object.keys(env), fs.readFileSync(viewPath, 'utf8'))(...Object.values(env));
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
      buttons(scope).find((b) => b.getAttribute('aria-label') === label) ||
      buttons(scope).find((b) => b.textContent.includes(label));
    assert.ok(btn, `missing button ${label}; buttons: ${buttons(scope).map((b) => b.textContent).join('|')}`);
    btn.click();
    await tick(25);
  };
  const fire = (el, type = 'input') => el.dispatchEvent(new window.Event(type, { bubbles: true }));
  const row = (label) => [ ...drawerEl.querySelectorAll('.u-frow') ].find((r) => r.querySelector('.u-flabel')?.textContent === label);
  const text = () => document.body.textContent;
  const modal = () => find('.test-modal');
  return {
    mod, document, window, E, calls, handlers, mount, find, click, buttons, fire, row, text, modal,
    getStatus: () => current, setStatus: (s) => { current = s; },
    drawer: drawerEl, drawerState,
    input: (label) => find(`[aria-label="${label}"]`)
  };
}

const LAST_APPLY = (calls) => calls.filter((c) => c[0] === 'apply').pop();

test('static contract: ACL and menu path match the easywrt.parental RPC', () => {
  const acl = JSON.parse(fs.readFileSync(path.join(root, 'overlay/usr/share/rpcd/acl.d/easywrt-parental.json'), 'utf8'));
  const rule = acl['easywrt-parental'];
  assert.deepEqual(rule.read.ubus['easywrt.parental'], [ 'status', 'review' ]);
  assert.deepEqual(rule.write.ubus['easywrt.parental'], [ 'apply', 'pause', 'resume', 'allow', 'disable', 'recover' ]);
  const menu = JSON.parse(fs.readFileSync(path.join(root, 'overlay/usr/share/luci/menu.d/easywrt-parental.json'), 'utf8'));
  assert.equal(menu['admin/settings/parental'].action.path, 'cortex/set/parental');
  assert.deepEqual(menu['admin/settings/parental'].depends.acl, [ 'easywrt-parental' ]);
  assert.match(fs.readFileSync(viewPath, 'utf8'), /object: 'easywrt\.parental'/);
  assert.doesNotMatch(fs.readFileSync(viewPath, 'utf8'), /object: 'cortex\.parental'/);
});

test('every preset app id exists in the AdGuard Home service catalog', () => {
  const catalog = new Set(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/adguard-service-ids.json'), 'utf8')));
  const source = fs.readFileSync(viewPath, 'utf8');
  const ids = new Set();
  for (const m of source.matchAll(/apps:\s*\[([^\]]*)\]/g)) {
    for (const id of m[1].matchAll(/'([^']+)'/g)) ids.add(id[1]);
  }
  assert.ok(ids.size > 0);
  const unknown = [ ...ids ].filter((id) => !catalog.has(id));
  assert.deepEqual(unknown, []);
  const uc = fs.readFileSync(path.join(root, 'overlay/usr/share/ucode/cortex/parental.uc'), 'utf8');
  const preset = /const PRESET_SERVICES\s*=\s*\{([\s\S]*?)\n\};/.exec(uc);
  if (preset) {
    const ucIds = new Set();
    for (const m of preset[1].matchAll(/\[([^\]]*)\]/g)) {
      for (const id of m[1].matchAll(/'([^']+)'/g)) ucIds.add(id[1]);
    }
    assert.deepEqual([ ...ucIds ].filter((id) => !catalog.has(id)), []);
  }
});

test('caller address comes from the real shell cx-remote meta and protects the device', async () => {
  const header = fs.readFileSync(path.join(root, 'overlay/usr/share/ucode/luci/template/themes/easywrt/header.ut'), 'utf8');
  const m = /<meta\s+name="([^"]+)"\s+content="\{\{\s*replace\(http\.getenv\('REMOTE_ADDR'\)/.exec(header);
  assert.ok(m);
  assert.equal(m[1], 'cx-remote');
  assert.match(fs.readFileSync(viewPath, 'utf8'), new RegExp(`meta\\[name="${m[1]}"\\]`));
  const h = setup();
  await h.mount();
  await h.click('Pause', h.find('.ew-parental-actions'));
  await h.click('Pause now', h.modal());
  assert.ok(h.calls.callerIps.includes('192.168.1.50'));
});

test('first visit shows a short empty state and adding a person saves it', async () => {
  const h = setup({ status: baseStatus({ enabled: false, model: emptyModel() }) });
  await h.mount();
  assert.match(h.text(), /No one is set up yet/);
  assert.match(h.text(), /Off — add a person to begin\./);
  assert.equal(h.buttons().filter((b) => b.getAttribute('role') === 'tab').length, 0);
  await h.click('Add a person');
  assert.equal(h.drawerState.title, 'Add a person');
  const name = h.input('Name');
  name.value = 'New kid';
  h.fire(name);
  const devLabel = [ ...h.drawer.querySelectorAll('.ew-parental-device') ].find((l) => l.textContent.includes('Kids tablet'));
  assert.ok(devLabel);
  const dev = devLabel.querySelector('input');
  dev.checked = true;
  h.fire(dev, 'change');
  await h.click('Save person', h.drawer);
  const applied = LAST_APPLY(h.calls);
  assert.ok(applied);
  assert.equal(applied[2], true);
  assert.deepEqual(applied[1].people, [ { id: applied[1].people[0].id, name: 'New kid', macs: [ '02:00:00:00:00:06' ] } ]);
  assert.equal(applied[1].enabled, true);
  assert.equal(h.drawerState.open, false);
  assert.match(h.text(), /New kid/);
  assert.equal(h.buttons().filter((b) => b.getAttribute('role') === 'tab').length, 3);
});

test('People tab: Pause, Resume, Allow and Stop allowing call the RPCs', async () => {
  const h = setup();
  await h.mount();
  assert.match(h.text(), /Ram/);
  assert.match(h.text(), /Blocked until 07:00/);
  await h.click('Pause', h.find('.ew-parental-actions'));
  assert.match(h.modal().textContent, /Pause Ram/);
  await h.click('Pause now', h.modal());
  let call = h.calls.filter((c) => c[0] === 'pause').pop();
  assert.deepEqual(call, [ 'pause', 'person:ram', 60, true ]);
  await h.click('Resume', h.find('.ew-parental-actions'));
  call = h.calls.filter((c) => c[0] === 'resume').pop();
  assert.deepEqual(call, [ 'resume', 'person:ram', true ]);
  assert.ok(h.text().includes('Pause'));
  await h.click('Allow', h.find('.ew-parental-actions'));
  assert.match(h.modal().textContent, /Allow Ram/);
  await h.click('Allow now', h.modal());
  call = h.calls.filter((c) => c[0] === 'allow').pop();
  assert.deepEqual(call, [ 'allow', 'person:ram', 60, true ]);
  assert.match(h.text(), /Stop allowing/);
  await h.click('Stop allowing', h.find('.ew-parental-actions'));
  assert.equal(h.calls.filter((c) => c[0] === 'resume').length, 2);
});

test('moving a device says from whom and takes it from the other person; the only device is locked', async () => {
  const h = setup();
  await h.mount();
  await h.click('Edit Ram');
  assert.equal(h.drawerState.title, 'Edit person');
  assert.match(h.drawer.textContent, /Only device for Sita/);
  const sitaDev = [ ...h.drawer.querySelectorAll('.ew-parental-device input') ].find((cb) => cb.disabled);
  assert.ok(sitaDev);
  await h.click('Cancel', h.drawer);
  // Add a second device to Sita so Ram's device can move.
  await h.click('Edit Sita');
  const manual = h.input('MAC address');
  manual.value = '02:00:00:00:00:08';
  await h.click('Add by hand', h.drawer);
  const ramDev = [ ...h.drawer.querySelectorAll('.ew-parental-device') ].find((l) => l.textContent.includes('Kids tablet'));
  const ramCb = ramDev.querySelector('input');
  ramCb.checked = true;
  h.fire(ramCb, 'change');
  assert.match(h.drawer.textContent, /Moving from Ram\./);
  await h.click('Save person', h.drawer);
  const cfg = LAST_APPLY(h.calls)[1];
  const ram = cfg.people.find((p) => p.id === 'ram');
  const sita = cfg.people.find((p) => p.id === 'sita');
  assert.deepEqual(ram.macs, [ '02:00:00:00:00:02' ]);
  assert.ok(sita.macs.includes('02:00:00:00:00:06'));
  assert.ok(sita.macs.includes('02:00:00:00:00:08'));
});

test('removing a person deletes their rules too after confirmation', async () => {
  const h = setup();
  await h.mount();
  await h.click('Edit Ram');
  assert.match(h.drawer.textContent, /Remove person/);
  await h.click('Remove person', h.drawer);
  assert.match(h.modal().textContent, /Remove Ram\?/);
  await h.click('Remove person', h.modal());
  const cfg = LAST_APPLY(h.calls)[1];
  assert.deepEqual(cfg.people.map((p) => p.id), [ 'sita' ]);
  assert.deepEqual(cfg.rules.map((r) => r.id), [ 'r2' ]);
});

test('Block lists: presets, apps and own domains save and are listed; deleting removes rules that use it', async () => {
  const h = setup();
  await h.mount();
  await h.click('Block lists');
  assert.match(h.text(), /Games after school/);
  assert.doesNotMatch(h.text(), /Standard/);
  assert.deepEqual([ ...h.find('.ew-parental-listblocks').querySelectorAll('.u-chip') ].map((c) => c.textContent), [ 'Steam', 'Discord', 'roblox.com' ]);
  await h.click('Make a block list');
  assert.equal(h.drawerState.title, 'Make a block list');
  const name = h.input('List name');
  name.value = 'After homework';
  h.fire(name);
  const domain = h.input('Website or link');
  domain.value = 'https://www.Example.com/path';
  await h.click('Add website', h.drawer);
  assert.match(h.drawer.textContent, /example\.com/);
  await h.click('Save list', h.drawer);
  let cfg = LAST_APPLY(h.calls)[1];
  const made = cfg.lists.find((l) => l.name === 'After homework');
  assert.ok(made);
  assert.deepEqual(made.domains, [ 'example.com' ]);
  assert.ok(made.apps.length > 0);
  assert.match(h.text(), /After homework/);
  await h.click('Edit Games after school');
  await h.click('Delete list', h.drawer);
  assert.match(h.modal().textContent, /Delete Games after school\?/);
  assert.match(h.modal().textContent, /This list is used by 1 rule\(s\)/);
  await h.click('Delete list', h.modal());
  cfg = LAST_APPLY(h.calls)[1];
  assert.deepEqual(cfg.lists.map((l) => l.id), [ 'builtin-standard', made.id ]);
  assert.deepEqual(cfg.rules.map((r) => r.id), [ 'r1' ]);
});

test('without AdGuard Home the lists tab explains it in one line with a link and rules keep internet working', async () => {
  const h = setup({ status: baseStatus({ dns: { available: false } }) });
  await h.mount();
  await h.click('Block lists');
  const note = h.find('.ew-parental-note');
  assert.ok(note);
  assert.match(note.textContent, /Block lists need AdGuard Home/);
  assert.match(note.textContent, /Internet blocking works without it/);
  const link = note.querySelector('a');
  assert.equal(link.getAttribute('href'), '/admin/settings/protection');
  await h.click('Rules');
  await h.click('Make a rule');
  await h.click('Next', h.drawer);
  assert.match(h.drawer.textContent, /Block lists need AdGuard Home with DNS filtering/);
  const blocked = [ ...h.drawer.querySelectorAll('.u-card input') ].find((r) => r.value === 'lists');
  assert.ok(blocked.disabled);
  const internet = [ ...h.drawer.querySelectorAll('.u-card input') ].find((r) => r.value === 'internet');
  assert.ok(!internet.disabled && internet.checked);
});

test('Rules wizard builds an internet rule with a schedule and shows a plain sentence', async () => {
  const h = setup();
  await h.mount();
  await h.click('Rules');
  assert.match(h.text(), /Ram can't use the internet\./);
  assert.doesNotMatch(h.find('.ew-parental-rulecell').textContent, /school nights/);
  assert.match(h.text(), /Mon, Tue, 21:00 to 07:00/);
  await h.click('Make a rule');
  assert.equal(h.drawerState.title, 'Make a rule');
  // Step 1: who
  assert.match(h.drawer.textContent, /Who is this rule for\?/);
  const person = h.drawer.querySelector('select[aria-label="Person"]');
  assert.ok(person);
  await h.click('Next', h.drawer);
  // Step 2: what
  assert.match(h.drawer.textContent, /What should be blocked\?/);
  const internet = [ ...h.drawer.querySelectorAll('.u-card input') ].find((r) => r.value === 'internet');
  assert.ok(internet.checked);
  await h.click('Next', h.drawer);
  // Step 3: when
  assert.match(h.drawer.textContent, /When\?/);
  const sched = [ ...h.drawer.querySelectorAll('.u-card input') ].find((r) => r.value === 'schedule');
  sched.checked = true;
  h.fire(sched, 'change');
  await tick(5);
  const start = h.input('Starts');
  const end = h.input('Ends');
  start.value = '20:00'; h.fire(start);
  end.value = '06:30'; h.fire(end);
  await h.click('Next', h.drawer);
  // Summary sentence
  assert.match(h.drawer.textContent, /Check and save/);
  const sentence = h.drawer.querySelector('.ew-parental-sentence').textContent;
  assert.equal(sentence, "Ram can't use the internet.");
  assert.match(h.drawer.querySelector('.ew-parental-summary-list').textContent, /20:00 to 06:30/);
  assert.doesNotMatch(h.drawer.textContent, /object HTMLElement/);
  assert.match(h.drawer.querySelector('.ew-parental-summary-list').textContent, /Ram/);
  await h.click('Save rule', h.drawer);
  const cfg = LAST_APPLY(h.calls)[1];
  const rule = cfg.rules.find((r) => r.id !== 'r1' && r.id !== 'r2');
  assert.ok(rule);
  assert.equal(rule.who, 'person');
  assert.equal(rule.person, 'ram');
  assert.equal(rule.what, 'internet');
  assert.equal(rule.always, false);
  assert.equal(rule.start, '20:00');
  assert.equal(rule.end, '06:30');
  assert.ok(rule.days.length > 0);
});

test('rules tab shows Off instead of Blocking now when the main switch is off', async () => {
  const model = sampleModel({
    enabled: false,
    rules: [ { id: 'r1', name: 'Rule', who: 'person', person: 'ram', macs: [], network: '',
      what: 'internet', lists: [], always: true, days: [], start: '', end: '', enabled: true } ]
  });
  const h = setup({ status: baseStatus({ model }) });
  await h.mount();
  await h.click('Rules');
  assert.doesNotMatch(h.find('tbody').textContent, /Blocking now/);
  assert.ok([ ...h.find('tbody').querySelectorAll('.u-chip') ].find((c) => c.textContent.trim() === 'Off'));
});

test('rules that need AdGuard Home never claim a block when it is missing', async () => {
  const model = sampleModel({
    people: [ { id: 'sita', name: 'Sita', macs: [ '02:00:00:00:00:07' ] } ],
    rules: [ sampleModel().rules[1] ]
  });
  const h = setup({ status: baseStatus({ model, dns: { available: false } }) });
  await h.mount();
  assert.match(h.text(), /Sita is not blocked: a rule needs AdGuard Home\./);
  assert.doesNotMatch(h.text(), /Sita is blocked/);
  assert.doesNotMatch(h.text(), /Blocked now/);
  let chip = [ ...h.find('tbody').querySelectorAll('.u-chip') ].find((c) => c.textContent.includes('Not working: needs AdGuard Home'));
  assert.ok(chip);
  assert.ok(chip.classList.contains('warn'));
  await h.click('Rules');
  const row = [ ...h.find('tbody').querySelectorAll('tr') ].find((tr) => tr.textContent.includes("Sita can't use Games after school"));
  assert.ok(row);
  assert.match(row.textContent, /Not working: needs AdGuard Home/);
  assert.doesNotMatch(row.textContent, /Blocking now/);
  chip = [ ...row.querySelectorAll('.u-chip') ].find((c) => c.textContent.includes('Not working'));
  assert.ok(chip.classList.contains('warn'));
});

test('Allow skips schedules but keeps always-on list rules blocking', async () => {
  const model = sampleModel({
    people: [ { id: 'sita', name: 'Sita', macs: [ '02:00:00:00:00:07' ] } ],
    rules: [ sampleModel().rules[1] ]
  });
  const h = setup({ status: baseStatus({ model, allows: { 'person:sita': 1767655800 } }) });
  await h.mount();
  assert.match(h.text(), /Sita: Games after school blocked by a rule\./);
  assert.doesNotMatch(h.text(), /Everything is allowed right now/);
  let chip = [ ...h.find('tbody').querySelectorAll('.u-chip') ].find((c) => c.textContent.includes('Blocked now'));
  assert.ok(chip);
  await h.click('Rules');
  const row = [ ...h.find('tbody').querySelectorAll('tr') ].find((tr) => tr.textContent.includes("Sita can't use Games after school"));
  assert.ok(row);
  assert.match(row.textContent, /Blocking now/);
  assert.doesNotMatch(row.textContent, /Allowed until/);
});

test('a paused disabled rule shows Paused and has a Resume button', async () => {
  const model = sampleModel({
    people: [ { id: 'sita', name: 'Sita', macs: [ '02:00:00:00:00:07' ] } ],
    rules: [ { id: 'r_old', name: 'Old', who: 'person', person: 'sita', macs: [], network: '',
      what: 'internet', lists: [], always: true, days: [], start: '', end: '', enabled: false } ],
    pauses: { 'rule:r_old': 1767655800 }
  });
  const h = setup({ status: baseStatus({ model, pauses: { 'rule:r_old': 1767655800 } }) });
  await h.mount();
  await h.click('Rules');
  const row = [ ...h.find('tbody').querySelectorAll('tr') ].find((tr) => tr.textContent.includes("Sita can't use the internet."));
  assert.ok(row);
  assert.ok([ ...row.querySelectorAll('.u-chip') ].find((c) => c.textContent.trim() === 'Paused'));
  assert.doesNotMatch(row.textContent, /\bOff\b/);
  await h.click('Resume', row);
  const call = h.calls.filter((c) => c[0] === 'resume').pop();
  assert.deepEqual(call, [ 'resume', 'rule:r_old', true ]);
});
test('imported DNS levels say what filter is used', async () => {
  const cases = [
    [ 'kids', 'Ram uses the family-safe filter (kids level).' ],
    [ 'standard', 'Ram uses the standard filter (standard level).' ],
    [ 'strict', 'Ram uses the strict filter (strict level).' ]
  ];
  for (const [ level, expected ] of cases) {
    const model = sampleModel({
      people: [ { id: 'ram', name: 'Ram', macs: [] } ],
      lists: [ { id: 'b_' + level, name: 'DNS ' + level, builtin: level, preset: '', apps: [], domains: [] } ],
      rules: [ { id: 'r', name: '', who: 'person', person: 'ram', macs: [], network: '', what: 'lists', lists: [ 'b_' + level ], always: true, days: [], start: '', end: '', enabled: true } ]
    });
    const h = setup({ status: baseStatus({ model }) });
    await h.mount();
    await h.click('Rules');
    assert.ok(h.text().includes(expected), level);
    assert.doesNotMatch(h.text(), /can't use DNS/);
  }
});

test('rule sentences leave out the name and show the schedule below', async () => {
  const cases = [
    { days: [ 'sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat' ], start: '00:00', end: '23:59', when: 'Every day, all day' },
    { days: [ 'mon', 'tue', 'wed', 'thu', 'fri' ], start: '21:00', end: '07:00', when: 'Mon to Fri, 21:00 to 07:00' }
  ];
  for (const c of cases) {
    const base = sampleModel().rules[0];
    const model = sampleModel({
      people: [ { id: 'ram', name: 'Ram', macs: [] } ],
      rules: [ { ...base, name: 'Kid schedule', days: c.days, start: c.start, end: c.end } ]
    });
    const h = setup({ status: baseStatus({ model }) });
    await h.mount();
    await h.click('Rules');
    const cell = h.find('.ew-parental-rulecell');
    assert.equal(cell.querySelector('button').textContent.trim(), "Ram can't use the internet.");
    assert.equal(cell.querySelector('small').textContent.trim(), c.when);
    assert.doesNotMatch(cell.textContent, /Kid schedule/);
    if (c.when === 'Every day, all day') {
      const chip = h.find('.ew-parental-col-status .u-chip');
      assert.equal(chip.textContent.trim(), 'Blocking now');
      assert.doesNotMatch(chip.textContent, /23:59/);
    }
  }
});

test('app names use the panel app table', async () => {
  const model = sampleModel({
    lists: [
      { id: 'apps', name: 'Apps', preset: '', apps: [ 'instagram', 'tiktok', 'youtube', 'epic_games' ], domains: [] },
      { id: 'chat', name: 'Chat', preset: '', apps: [ 'whatsapp' ], domains: [] }
    ],
    rules: []
  });
  const h = setup({ status: baseStatus({ model }) });
  await h.mount();
  await h.click('Block lists');
  const chips = [ ...h.find('tbody').querySelectorAll('.u-chip') ].map((c) => c.textContent);
  assert.deepEqual(chips, [ 'Instagram', 'TikTok', '+2', 'WhatsApp' ]);
  await h.click('Edit Apps');
  assert.match(h.drawer.textContent, /Epic Games/);
  assert.match(h.drawer.textContent, /YouTube/);
  assert.doesNotMatch(h.drawer.textContent, /epic-games/);
});

test('editing a migrated device rule keeps its network', async () => {
  const model = sampleModel({
    people: [ { id: 'sita', name: 'Sita', macs: [ '02:00:00:00:00:07' ] } ],
    rules: [ { id: 'r_dev', name: 'Device', who: 'devices', person: '', macs: [ '02:00:00:00:00:07' ],
      network: 'kids', what: 'internet', lists: [], always: true, days: [], start: '', end: '', enabled: true } ]
  });
  const h = setup({ status: baseStatus({ model, networks: [ { name: 'kids', device: 'br-lan.20' } ] }) });
  await h.mount();
  await h.click('Rules');
  const row = h.find('tbody tr');
  row.querySelector('.ew-parental-name').click();
  await tick(25);
  await h.click('Next', h.drawer);
  await h.click('Next', h.drawer);
  await h.click('Next', h.drawer);
  await h.click('Save rule', h.drawer);
  const cfg = LAST_APPLY(h.calls)[1];
  const rule = cfg.rules.find((r) => r.id === 'r_dev');
  assert.ok(rule);
  assert.equal(rule.network, 'kids');
  assert.deepEqual(rule.macs, [ '02:00:00:00:00:07' ]);
});

test('a whole-network rule always blocks all internet and never app lists', async () => {
  const h = setup();
  await h.mount();
  await h.click('Rules');
  await h.click('Make a rule');
  const network = [ ...h.drawer.querySelectorAll('.u-card input') ].find((r) => r.value === 'network');
  network.checked = true;
  h.fire(network, 'change');
  await tick(5);
  await h.click('Next', h.drawer);
  assert.match(h.drawer.textContent, /always blocks all internet/);
  const listsCard = [ ...h.drawer.querySelectorAll('.u-card input') ].find((r) => r.value === 'lists');
  assert.ok(listsCard.disabled);
  const internet = [ ...h.drawer.querySelectorAll('.u-card input') ].find((r) => r.value === 'internet');
  assert.ok(internet.checked);
  await h.click('Next', h.drawer);
  await h.click('Next', h.drawer);
  assert.match(h.drawer.querySelector('.ew-parental-sentence').textContent, /All internet is blocked for everyone on the network\./);
  assert.match(h.drawer.querySelector('.ew-parental-summary-list').textContent, /All the time/);
  await h.click('Save rule', h.drawer);
  const cfg = LAST_APPLY(h.calls)[1];
  const rule = cfg.rules.find((r) => r.id !== 'r1' && r.id !== 'r2');
  assert.equal(rule.who, 'network');
  assert.equal(rule.what, 'internet');
  assert.deepEqual(rule.lists, []);
  assert.equal(rule.network, 'lan');
});

test('person status counts device rules but treats whole-network rules as neutral', async () => {
  const twoNets = [ { name: 'lan', device: 'br-lan' }, { name: 'kids', device: 'br-lan.20' } ];
  const person = { id: 'sita', name: 'Sita', macs: [ '02:00:00:00:00:07' ] };
  const devRule = { id: 'r_dev', name: 'Tablet block', who: 'devices', person: '', macs: [ '02:00:00:00:00:07' ],
    network: 'kids', what: 'internet', lists: [], always: true, days: [], start: '', end: '', enabled: true };
  const netRule = { id: 'r_net', name: 'Network block', who: 'network', person: '', macs: [], network: 'kids',
    what: 'internet', lists: [], always: true, days: [], start: '', end: '', enabled: true };

  const devModel = sampleModel({ people: [ person ], rules: [ devRule ] });
  const devH = setup({ status: baseStatus({ model: devModel, networks: twoNets }) });
  await devH.mount();
  const devRow = [ ...devH.find('tbody').querySelectorAll('tr') ].find((tr) => tr.textContent.includes('Sita'));
  assert.ok(devRow);
  assert.match(devRow.textContent, /Blocked now/);
  assert.match(devH.text(), /Sita: internet blocked by the rule Tablet block\./);

  const netModel = sampleModel({ people: [ person ], rules: [ netRule ] });
  const netH = setup({ status: baseStatus({ model: netModel, networks: twoNets }) });
  await netH.mount();
  const netRow = [ ...netH.find('tbody').querySelectorAll('tr') ].find((tr) => tr.textContent.includes('Sita'));
  assert.ok(netRow);
  assert.ok([ ...netRow.querySelectorAll('.u-chip') ].find((c) => c.textContent.trim() === 'Network rule active'));
  assert.doesNotMatch(netRow.textContent, /Blocked now/);
  assert.doesNotMatch(netRow.textContent, /Free/);
  assert.match(netH.text(), /Network rule active: Network block\./);
  assert.doesNotMatch(netH.text(), /Everything is allowed right now/);
});

test('review warnings are shown only when present and cancel stops apply', async () => {
  const h = setup({ review: async (config) => ({ ok: true, fingerprint: 'f'.repeat(64), blockers: [], notices: [ 'This change restarts the firewall.' ], draft: config }) });
  await h.mount();
  await h.click('Edit Ram');
  const name = h.input('Name');
  name.value = 'Ram Kumar';
  h.fire(name);
  await h.click('Save person', h.drawer);
  assert.ok(h.modal());
  assert.match(h.modal().textContent, /Check before saving/);
  assert.match(h.modal().textContent, /This change restarts the firewall\./);
  assert.equal(h.calls.filter((c) => c[0] === 'apply').length, 0);
  await h.click('Cancel', h.modal());
  assert.equal(h.calls.filter((c) => c[0] === 'apply').length, 0);
  await h.click('Save person', h.drawer);
  await h.click('Save anyway', h.modal());
  assert.equal(h.calls.filter((c) => c[0] === 'apply').length, 1);
});

test('plain errors are shown in the drawer and nothing is applied', async () => {
  const h = setup({ handlers: { review: async () => ({ ok: false, error: 'drift', blockers: [] }) } });
  await h.mount();
  await h.click('Edit Ram');
  await h.click('Save person', h.drawer);
  const errEl = [ ...h.drawer.querySelectorAll('.ew-parental-formerr') ].pop();
  assert.match(errEl.textContent, /changed on the router|reload|try again/i, JSON.stringify({ err: errEl.textContent, drawer: h.drawer.textContent, calls: h.calls }));
  assert.equal(h.calls.filter((c) => c[0] === 'apply').length, 0);
});

test('read-only accounts see everything and can change nothing', async () => {
  const h = setup({ readonly: true });
  await h.mount();
  assert.ok(h.text().includes('Read only'));
  assert.ok(h.text().includes('Ram'));
  assert.equal(h.buttons().some((b) => b.textContent.includes('Pause')), false);
  assert.equal(h.buttons().some((b) => b.textContent.includes('Add a person')), false);
  const master = h.find('.ew-parental-switch input');
  assert.ok(master.disabled);
  // Person drawer opens for viewing but has no save or remove.
  await h.click('Edit Ram');
  assert.equal(h.buttons(h.drawer).some((b) => b.textContent.includes('Save person')), false);
  assert.equal(h.buttons(h.drawer).some((b) => b.textContent.includes('Remove person')), false);
  await h.click('Cancel', h.drawer);
  await h.click('Rules');
  assert.equal(h.buttons().some((b) => b.textContent.includes('Make a rule')), false);
  assert.equal(h.buttons().some((b) => b.getAttribute('aria-label') === 'Delete rule'), false);
  const sw = h.find('.ew-parental-col-actions input');
  assert.ok(sw.disabled);
  await h.click('Block lists');
  assert.equal(h.buttons().some((b) => b.textContent.includes('Make a block list')), false);
  assert.equal(h.calls.filter((c) => c[0] === 'apply' || c[0] === 'pause' || c[0] === 'resume' || c[0] === 'allow').length, 0);
});

test('a legacy config waiting to be migrated never looks like an empty policy', async () => {
  const h = setup({ status: baseStatus({
    model: null, present: true, enabled: true,
    migration: { needed: true, ok: true, blockers: [], notes: [ { code: 'shared_device', message: 'Old settings are waiting to be upgraded.' } ] }
  }) });
  await h.mount();
  assert.match(h.text(), /Old settings are waiting to be upgraded\./);
  assert.doesNotMatch(h.text(), /No one is set up yet/);
  assert.doesNotMatch(h.text(), /Add a person/);
  assert.equal(h.buttons().filter((b) => b.getAttribute('role') === 'tab').length, 0);
  assert.ok(h.find('.ew-parental-switch input').disabled);
});

test('DNS list rules only count as blocking when the sync reports them applied', async () => {
  const model = sampleModel({
    people: [ { id: 'sita', name: 'Sita', macs: [ '02:00:00:00:00:07' ] } ],
    rules: [ sampleModel().rules[1] ]
  });
  const failed = baseStatus({ model, dns: {
    available: true, installed: true, paired: true, applied: false, state: 'failed',
    error: 'rejected', message: 'DNS filtering could not be applied (rejected).'
  } });
  const h = setup({ status: failed });
  await h.mount();
  assert.match(h.text(), /Sita is not blocked: DNS filtering could not be applied \(rejected\)\./);
  assert.doesNotMatch(h.text(), /Sita is blocked/);
  assert.doesNotMatch(h.text(), /Blocked now/);
  let chip = [ ...h.find('tbody').querySelectorAll('.u-chip') ].find((c) => c.textContent.includes('Not working: DNS filtering could not be applied (rejected).'));
  assert.ok(chip);
  await h.click('Rules');
  const row = [ ...h.find('tbody').querySelectorAll('tr') ].find((tr) => tr.textContent.includes("Sita can't use Games after school"));
  assert.ok(row);
  assert.match(row.textContent, /Not working: DNS filtering could not be applied \(rejected\)\./);
});

test('poll refreshes pause and allow labels when only runtime state changes', async () => {
  const model = sampleModel();
  const h = setup({ status: baseStatus({ model, pauses: { 'person:ram': 1767655800 } }) });
  Object.defineProperty(h.document, 'hidden', { value: false, configurable: true });
  await h.mount();
  assert.match(h.text(), /Paused until/);
  const poll = h.window.__intervals.find((i) => i.ms === 5).fn;
  h.setStatus(baseStatus({ model, pauses: {}, allows: { 'person:ram': 1767655800 } }));
  await poll();
  assert.match(h.text(), /Allowed until/);
  assert.match(h.text(), /Stop allowing/);
  assert.doesNotMatch(h.text(), /Paused until/);
});

test('a failed legacy import shows the reason and lets the user start with new rules', async () => {
  const h = setup({ status: baseStatus({
    model: null, present: true, enabled: true,
    migration: { needed: true, ok: false, error: 'unknown_network', notes: [],
      blockers: [ { code: 'unknown_network', message: 'The selected network has no usable routed interface.' } ] },
    runtime: { last_ok: null, last_error: 'offload', active: [], generation: null, updated: 0 }
  }) });
  await h.mount();
  assert.match(h.text(), /The selected network has no usable routed interface\./);
  assert.match(h.text(), /Turn off flow offloading in Firewall settings first\./);
  await h.click('Start with new rules');
  assert.match(h.text(), /No one is set up yet/);
  assert.doesNotMatch(h.text(), /Saved controls need an upgrade/);
  await h.click('Add a person');
  const name = h.input('Name');
  name.value = 'New kid';
  h.fire(name);
  const dev = [ ...h.drawer.querySelectorAll('.ew-parental-device input') ].find((cb) => !cb.disabled);
  dev.checked = true;
  h.fire(dev, 'change');
  await h.click('Save person', h.drawer);
  const applied = LAST_APPLY(h.calls);
  assert.ok(applied);
  assert.equal(applied[2], true);
  assert.deepEqual(applied[1].people.map((p) => p.name), [ 'New kid' ]);
});


test('a failed status load shows no switch or save controls and offers Try again', async () => {
  const h = setup({ status: null });
  await h.mount();
  assert.match(h.text(), /Could not load the parental controls settings\./);
  assert.equal(h.find('.ew-parental-switch'), null);
  assert.equal(h.buttons().some((b) => /Save|Add a person|Make a rule/.test(b.textContent)), false);
  h.setStatus(baseStatus());
  await h.click('Try again');
  assert.ok(h.find('.ew-parental-switch'));
  assert.match(h.text(), /Ram/);
});

test('failed enforcement shows Not working instead of Blocked now or Blocking', async () => {
  const cases = [
    { checked: false, runtime: { last_ok: 1, last_error: null, active: [], generation: 'abc', updated: 1 } },
    { table: { exists: false, owned: false, error: null } },
    { drift: true }
  ];
  for (const over of cases) {
    const h = setup({ status: baseStatus(over) });
    await h.mount();
    const personRow = [ ...h.find('tbody').querySelectorAll('tr') ].find((tr) => tr.textContent.includes('Ram'));
    assert.ok(personRow);
    assert.match(personRow.textContent, /Not working:/);
    assert.doesNotMatch(personRow.textContent, /Blocked now/);
    assert.doesNotMatch(h.text(), /Ram is blocked by/);
    await h.click('Rules');
    assert.doesNotMatch(h.find('tbody').textContent, /Blocking/);
    assert.match(h.find('tbody').textContent, /Not working:/);
  }
});
test('failed saves show the backend blocker reason and the Firewall link for offloading', async () => {
  const blocker = { code: 'offload', message: 'Turn off software flow offloading in Firewall settings before using parental controls.' };
  const h = setup({
    status: baseStatus({ model: sampleModel({ enabled: false }), enabled: false }),
    review: async (config) => ({ ok: false, blockers: [ blocker ], notices: [], draft: config })
  });
  await h.mount();
  const master = h.find('.ew-parental-switch input');
  master.checked = true;
  h.fire(master, 'change');
  await tick(25);
  assert.match(h.text(), /Turn off software flow offloading in Firewall settings before using parental controls\./);
  assert.doesNotMatch(h.text(), /The router could not finish the change\. Nothing was saved\./);
  const link = [ ...h.find('.ew-parental-alert').querySelectorAll('a') ].find((a) => /Firewall settings/.test(a.textContent));
  assert.ok(link);
  assert.equal(link.getAttribute('href'), '/admin/network/firewall/zones');

  await h.click('Edit Ram');
  await h.click('Save person', h.drawer);
  const err = [ ...h.drawer.querySelectorAll('.ew-parental-formerr') ].pop();
  assert.match(err.textContent, /Turn off software flow offloading in Firewall settings before using parental controls\./);
  assert.ok([ ...err.querySelectorAll('a') ].some((a) => a.getAttribute('href') === '/admin/network/firewall/zones'));
});

test('a person and a rule with the same name stay clear', async () => {
  const model = sampleModel({
    people: [ { id: 'test', name: 'Test', macs: [ '02:00:00:00:00:07' ] } ],
    rules: [ { id: 'r_test', name: 'Test', who: 'person', person: 'test', macs: [], network: '',
      what: 'internet', lists: [], always: true, days: [], start: '', end: '', enabled: true } ]
  });
  const h = setup({ status: baseStatus({ model }) });
  await h.mount();
  assert.match(h.text(), /Test: internet blocked by the rule Test\./);
  assert.doesNotMatch(h.text(), /Test is blocked by Test\./);
});
