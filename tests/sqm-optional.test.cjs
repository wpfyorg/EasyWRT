// NODE_PATH=.work/tests/node_modules node --test tests/sqm-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const tick = () => new Promise(resolve => setImmediate(resolve));
const format = function (...args) {
  return this.replace(/%(?:\.\d+)?[sd]|%\.\d+f/g, (m) => {
    const v = args.shift();
    if (m.endsWith('f')) return Number(v).toFixed(Number(m.match(/\.(\d+)f/)[1]));
    return v;
  });
};
String.prototype.format ||= format;

function makeDom() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/internet' });
  const { window } = dom;
  const { document } = window;
  window.matchMedia = () => ({ matches: true, addEventListener() {} });
  window.requestAnimationFrame = () => 0;
  window.String.prototype.format = format;
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null && val !== false) el.setAttribute(key, val);
    }
    el.append(...[children].flat(Infinity).filter(x => x != null && x !== false));
    return el;
  }
  return { window, document, E };
}

function loadModule(file, env) {
  return Function(...Object.keys(env), fs.readFileSync(path.join(resources, file), 'utf8'))(...Object.values(env));
}

function fakeForm(E) {
  function Form() {
    this.rows = [];
    this.node = E('div');
  }
  const field = (key, label, val, o = {}) => ({
    key, label, val, o,
    ctl: E('input', {}),
    row: E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-fhelp' }) ]),
    err: E('div', { 'class': 'u-ferr' })
  });
  Form.prototype.input = function (key, label, val, o) { const f = field(key, label, val, o); f.set = (v) => { f.val = v; }; f.get = () => f.val; this.rows.push(f); return f; };
  Form.prototype.check = function (key, label, val, text, o) { const f = field(key, label, val, o); f.ctl = E('label', {}, [f.ctl]); f.text = text; f.get = () => f.val; this.rows.push(f); return f; };
  Form.prototype.select = function (key, label, val, choices, o) { const f = field(key, label, val, o); this.rows.push(f); return f; };
  Form.prototype.radios = function (key, label, val, choices, o) { const f = field(key, label, val, o); this.rows.push(f); return f; };
  Form.prototype.text = function (label, node, o) { const f = field(null, label, null, o); f.ctl = node; this.rows.push(f); return f; };
  Form.prototype.head = function (title, o) { const f = field(null, title, null, o); this.rows.push(f); return f; };
  Form.prototype.add = function (f, label) {
    if (!f.row) f.row = E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-fhelp' }) ]);
    if (!f.err) f.err = E('div', { 'class': 'u-ferr' });
    if (f.ctl == null) f.ctl = E('div');
    f.label = label;
    this.rows.push(f);
    return f;
  };
  Form.prototype.changed = function () {};
  Form.prototype.values = function () {
    const v = {};
    this.rows.forEach((f) => { if (f.key && f.get) v[f.key] = f.get(); });
    return v;
  };
  return Form;
}

function ownedStatus(overrides = {}) {
  const q = {
    id: 'ew_wan', interface: 'eth0', enabled: true, download: '100000', upload: '20000',
    qdisc: 'cake', script: 'piece_of_cake.qos', owned: true, drifted: false, external: false
  };
  const status = {
    ok: true,
    configured: { queues: [q], owned: true, external: false, mixed: false, orphans: [] },
    ownership: { mode: 'managed', origin: 'new', enabled_by_us: true },
    observed: { tc: true, offload: { sw: false, hw: false, risk: false }, queues: [{ id: 'ew_wan', interface: 'eth0', root: true, ingress: true, ifb: 'ifb4eth0', ifb_live: true, live: true, traffic: true }] },
    problem: null, recoverable: true, base: 'base1'
  };
  return Object.assign(status, overrides);
}

function makeContext({ present = false, haveSqm = true, sqmSections = [], status = null, handlers = {}, speed = null } = {}) {
  const { window, document, E } = makeDom();
  const calls = { required: [], loadOpt: [], uci: [], put: [], add: [], wanSave: [], icon: [], url: [], rpc: [], modal: null };
  const state = {
    sqmSections: sqmSections.map((x) => ({ ...x })),
    sqmGet: Object.fromEntries(sqmSections.map((x) => [x['.name'], { ...x }])),
    network: { wan: { '.name': 'wan', proto: 'dhcp', device: 'eth0' } }
  };
  const uci = {
    load: async () => {},
    loadPackage: async () => {},
    sections(conf, type) {
      calls.uci.push([conf, type]);
      if (conf === 'sqm') return state.sqmSections;
      if (conf === 'network') return Object.values(state.network);
      return [];
    },
    get(conf, sid, opt) {
      calls.uci.push([conf, sid, opt]);
      if (conf === 'sqm') return state.sqmGet[sid] || null;
      if (conf === 'network') {
        const s = state.network[sid];
        return s ? (opt ? s[opt] : s) : null;
      }
      return null;
    },
    add(conf, type, name) {
      calls.add.push([conf, type, name]);
      return name || 'queue';
    }
  };
  const set = {
    loadOpt(names) {
      calls.loadOpt.push(names);
      return Promise.resolve(haveSqm ? names : []);
    },
    put(conf, sid, opt, val) { calls.put.push([conf, sid, opt, val]); },
    Form: fakeForm(E),
    IP4: /^\d+\.\d+\.\d+\.\d+$/,
    VLAN_MIN: 1, VLAN_MAX: 4094,
    EDITABLE_PROTO: ['dhcp', 'static', 'pppoe'],
    PROTO_LABEL: { dhcp: 'DHCP', static: 'Static IP', pppoe: 'PPPoE' },
    isIp6: () => true,
    vName: () => null, vVlan: () => null, vMtu: () => null, vIp: () => null,
    mask2bits: () => 24, bits2mask: () => '255.255.255.0'
  };
  const data = {
    splitList: (s) => String(s || '').trim() ? String(s).trim().split(/\s+/) : [],
    MAC: /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i,
    portLabel: (p) => p,
    icon: () => E('span')
  };
  const wan = {
    PPPOE_MTU: 1492,
    read(s) {
      return {
        proto: s?.proto || 'dhcp', device: s?.device || 'eth0', port: s?.device || 'eth0',
        macaddr: '', mtu1500: true, mtu: '', service: '', ac: '', hostuniq: '', demand: '',
        padiattempts: '', paditimeout: '', pppdopts: '', hostname: '', vendorid: '', clientid: '',
        lcpfail: '5', lcpint: '1', lcpadaptive: true, vlan: '', tagged: false,
        address: '', netmask: '', gateway: '', user: '', pass: '', extraips: [],
        sendopts: [], dns4auto: true, dns1: '', dns2: '', v6mode: 'off', v6opts: [],
        pdauto: true, pdsize: '', dns6auto: true, ip6addr: '', ip6gw: '', ip6prefix: '',
        dns6a: '', dns6b: '', metric: ''
      };
    },
    companion: () => null,
    wans: () => Object.values(state.network),
    shared: () => false,
    freeName: () => 'wan2',
    save(n, w, ports) { calls.wanSave.push([n, w, ports]); }
  };
  const ui = {
    showModal(title, content) { calls.modal = { title, content }; },
    hideModal() { calls.modal = null; }
  };
  const rpc = {
    declare(o) {
      return async (...args) => {
        calls.rpc.push([o.method, ...args]);
        if (handlers[o.method]) return handlers[o.method](...args);
        if (o.method === 'status') return status;
        return null;
      };
    }
  };
  const env = {
    baseclass: { extend: (o) => o },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    uci, set, data, wan, ui, rpc,
    E, _: (s) => s, window, document
  };
  const L = {
    require(name) {
      calls.required.push(name);
      if (name === 'cortex.sqm')
        return present ? Promise.resolve(sqmMod) : Promise.reject(new Error(`HTTP error 404 while loading class file "${name}"`));
      return Promise.reject(new Error(`missing ${name}`));
    },
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    toArray: (v) => v ?? [],
    url: (s) => { calls.url.push(s); return '/' + s; }
  };
  env.L = L;
  const cui = { icon: (name) => { calls.icon.push(name); return E('span', { 'data-icon': name }); } };
  env.cui = cui;
  const sqmMod = loadModule('cortex/sqm.js', env);
  const mod = loadModule('cortex/wanform.js', env);
  return { mod, sqm: sqmMod, env, calls, state, E, window, document, speed };
}

const wanSection = { '.name': 'wan', proto: 'dhcp', device: 'eth0', port: 'eth0', tagged: false };
const ctxFor = (overrides = {}) => ({ ports: ['eth0'], br: null, up: () => true, guarded: () => null, ...overrides });

test('WAN form has no top-level sqm import and loads cortex.sqm dynamically', () => {
  const source = fs.readFileSync(path.join(resources, 'cortex/wanform.js'), 'utf8');
  assert.doesNotMatch(source, /^'require cortex\.sqm\b/m);
  assert.match(source, /L\.require\('cortex\.sqm'\)/);
  const sqmSource = fs.readFileSync(path.join(resources, 'cortex/sqm.js'), 'utf8');
  assert.match(sqmSource, /widget\(v\)/);
  assert.match(sqmSource, /dashboardWidget\(v\)/);
  assert.doesNotMatch(sqmSource, /Calls and games go first/);
  assert.doesNotMatch(sqmSource, /set\.put\('sqm'/);
});

test('WAN form works without cortex.sqm and makes no sqm UCI calls or fields', async () => {
  const ctx = makeContext({ present: false });
  const have = await ctx.mod.load();
  assert.equal(have, false);
  assert.equal(ctx.mod.have.sqm, false);
  assert.equal(ctx.mod.sqm, null);
  assert.deepEqual(ctx.calls.required, ['cortex.sqm']);
  assert.equal(ctx.calls.loadOpt.some((names) => names.includes('sqm')), false);

  const { form, before } = ctx.mod.build(wanSection, ctxFor());
  assert.equal(before.q, null);
  assert.equal(before.sqm, false);
  assert.equal(form.rows.some((r) => ['sqm', 'sqmdown', 'sqmup'].includes(r.key)), false);

  ctx.mod.save('wan', { ...wanSection, advmode: 'manual', sqm: true, sqmdown: '100', sqmup: '20' }, ['eth0'], before);
  ctx.mod.removeExtras('wan');
  await tick();

  assert.equal(ctx.calls.wanSave.length, 1);
  assert.equal(ctx.calls.put.some(([conf]) => conf === 'sqm'), false);
  assert.equal(ctx.calls.add.some(([conf]) => conf === 'sqm'), false);
  assert.equal(ctx.calls.uci.some(([conf]) => conf === 'sqm'), false);
});

test('owned queue fields use decimals, safe 90% suggestion and never veto manual rates', async () => {
  const status = ownedStatus();
  const ctx = makeContext({ present: true, status });
  assert.equal(await ctx.mod.load(), true);
  assert.equal(ctx.mod.have.sqm, true);
  assert.deepEqual(ctx.calls.loadOpt, [['sqm']]);
  assert.ok(ctx.calls.rpc.some(([m]) => m === 'status'));

  const { form, before } = ctx.mod.build(wanSection, ctxFor({ speed: { down: 50, up: 10, iface: 'eth0' } }));
  assert.equal(before.q, 'ew_wan');
  assert.equal(before.sqm, true);
  assert.equal(before.owned, true);
  assert.equal(before.sqmdown, '100');
  assert.equal(before.sqmup, '20');
  const down = form.rows.find((r) => r.key === 'sqmdown');
  assert.equal(down.o.placeholder, '100', 'an active queue can cap the speed test');
  assert.equal(down.o.validate('45', { sqm: true }), null);
  assert.equal(down.o.validate('49', { sqm: true }), null, 'manual correction is not vetoed by a speed test');
  assert.match(down.o.validate('1.2345', { sqm: true }), /Enter a rate/);
  assert.match(down.o.validate('10001', { sqm: true }), /Enter a rate/);

  // an unrelated or shaped test is not a suggestion source
  const unsafe = ctx.sqm.safeSpeed({ down: 50, up: 10, iface: 'eth9' }, 'eth0', before);
  assert.equal(unsafe, null);
  assert.equal(ctx.sqm.safeSpeed({ down: 50, up: 10, iface: 'eth0', shaped: true }, 'eth0', {}), null);

  // staged draft changes are rejected before network UCI is touched
  ctx.calls.wanSave.length = 0;
  assert.throws(() => ctx.mod.save('wan', { ...wanSection, advmode: 'manual', sqm: false }, ['eth0'], before), /Turn off Smart Queues separately/);
  assert.equal(ctx.calls.wanSave.length, 0);
  assert.equal(ctx.calls.put.length, 0);

  for (const changed of [{ port: 'eth2' }, { tagged: true, vlan: '111' }, { proto: 'pppoe' }]) {
    assert.throws(() => ctx.mod.save('wan', { ...wanSection, sqm: true, sqmdown: '100', sqmup: '20', ...changed }, ['eth0', 'eth2'], before), /Turn off Smart Queues before changing/);
  }
  assert.equal(ctx.calls.wanSave.length, 0);

  // unchanged draft is allowed and writes nothing to sqm
  ctx.mod.save('wan', { ...wanSection, advmode: 'manual', sqm: true, sqmdown: '100', sqmup: '20' }, ['eth0'], before);
  assert.equal(ctx.calls.put.some(([conf]) => conf === 'sqm'), false);
});

test('external queues stay read-only in WAN form and removal never writes them', async () => {
  const status = {
    ok: true,
    configured: { queues: [{ id: 'wanq', interface: 'eth0', enabled: true, download: '100000', upload: '20000', owned: false, drifted: false, external: true }], owned: false, external: true, mixed: false, orphans: [] },
    observed: { tc: true, offload: { sw: false, hw: false, risk: false }, queues: [{ id: 'wanq', interface: 'eth0', live: true, traffic: false }] },
    problem: 'external', recoverable: false, base: 'b'
  };
  const ctx = makeContext({ present: true, sqmSections: [{ '.name': 'wanq', interface: 'eth0', enabled: '1', download: '100000', upload: '20000' }], status });
  await ctx.mod.load();
  const { form, before } = ctx.mod.build(wanSection, ctxFor());
  assert.equal(before.external, true);
  assert.equal(before.owned, false);
  assert.equal(before.sqm, false);
  assert.equal(before.sqmdown, '100');
  assert.equal(form.rows.some((r) => r.key === 'sqm'), false);
  const textRow = form.rows.find((r) => r.key === null && r.ctl?.textContent?.includes('read-only'));
  assert.ok(textRow);
  assert.match(textRow.ctl.textContent, /Open SQM settings/);

  ctx.mod.save('wan', { ...wanSection, advmode: 'manual', sqm: true, sqmdown: '90', sqmup: '18' }, ['eth0'], before);
  ctx.mod.removeExtras('wan');
  assert.equal(ctx.calls.put.some(([conf]) => conf === 'sqm'), false);
  assert.equal(ctx.calls.add.some(([conf]) => conf === 'sqm'), false);
});

test('owned queue removal and unreviewed enable are blocked without implicit writes', async () => {
  const ctx = makeContext({ present: true, status: ownedStatus() });
  await ctx.mod.load();
  const { before } = ctx.mod.build(wanSection, ctxFor());
  assert.throws(() => ctx.mod.removeExtras('wan'), /Turn off the Smart Queue/);
  const fresh = makeContext({ present: true, status: { ok: true, configured: { queues: [], owned: false, external: false, mixed: false, orphans: [] }, observed: { tc: true, offload: { risk: false }, queues: [] }, problem: null, recoverable: false, base: 'b' } });
  await fresh.mod.load();
  const built = fresh.mod.build(wanSection, ctxFor());
  assert.throws(() => fresh.mod.save('wan', { ...wanSection, advmode: 'manual', sqm: true, sqmdown: '90', sqmup: '18' }, ['eth0'], built.before), /Review and apply the Smart Queue/);
  assert.equal(fresh.calls.put.some(([conf]) => conf === 'sqm'), false);
  assert.equal(fresh.calls.wanSave.length, 0);
});

test('decimal kbit conversion and 90% suggestion keep precision', async () => {
  const status = ownedStatus();
  status.configured.queues[0].download = '90500';
  status.configured.queues[0].upload = '500';
  const ctx = makeContext({ present: true, status });
  await ctx.mod.load();
  const x = ctx.sqm.extras(wanSection, 'wan');
  assert.equal(x.sqmdown, '90.5');
  assert.equal(x.sqmup, '0.5');
  status.configured.queues[0].enabled = false;
  status.configured.queues[0].external = true;
  status.configured.queues[0].owned = false;
  status.configured.queues[0].id = 'example';
  const built = ctx.mod.build(wanSection, ctxFor({ speed: { down: 100.5, up: 20.25, iface: 'eth0' } }));
  const down = built.form.rows.find((r) => r.key === 'sqmdown');
  assert.equal(down.o.placeholder, '90.45');
});

test('WAN review button confirms through rpc and updates local applied state', async () => {
  const status = ownedStatus();
  let applied = null;
  const handlers = {
    review: async (action, opts) => ({ ok: true, can_apply: true, action, base: 'newbase', before: { download: '100000', upload: '20000' }, after: { download: '90000', upload: '18000' }, steps: ['Save the Smart Queue settings'], warnings: [], blockers: [] }),
    apply: async (action, opts) => {
      applied = [action, opts];
      status.configured.queues[0].download = '90000';
      status.configured.queues[0].upload = '18000';
      status.restore_wan = 'wan';
      return { ok: true, status };
    }
  };
  const ctx = makeContext({ present: true, status, handlers });
  await ctx.mod.load();
  const { form } = ctx.mod.build(wanSection, ctxFor());
  form.values = () => ({ advmode: 'manual', proto: 'dhcp', port: 'eth0', tagged: false, vlan: '', sqm: true, sqmdown: '90', sqmup: '18' });
  const row = form.rows.find((r) => r.key === 'sqmact');
  const btn = row.ctl.querySelector('button');
  btn.dispatchEvent(new ctx.window.Event('click'));
  await tick(); await tick(); await tick();
  assert.ok(ctx.calls.rpc.some(([m, a]) => m === 'review' && a === 'update'));
  assert.equal(applied, null, 'apply waits for confirmation');
  assert.ok(ctx.calls.modal);
  const wrap = ctx.E('div', {}, ctx.calls.modal.content);
  const confirm = [...wrap.querySelectorAll('button')].find((n) => n.textContent === 'Apply');
  confirm.dispatchEvent(new ctx.window.Event('click'));
  await tick(); await tick(); await tick();
  assert.deepEqual(applied[0], 'update');
  assert.equal(applied[1].confirm, true);
  assert.equal(applied[1].download, '90');
  assert.match(row.ctl.textContent, /applied and checked/);
  assert.equal(form.rows.find((r) => r.key === 'sqmdown').init, '"90"');
  assert.equal(row.ctl.querySelector('.u-link').hidden, false);
});

test('partial apply failure refreshes status so recovery becomes available', async () => {
  const status = ownedStatus({ recoverable: false, restore_wan: null });
  const updated = ownedStatus({ recoverable: true, restore_wan: 'wan' });
  let statusCalls = 0;
  const handlers = {
    review: async (action) => ({ ok: true, can_apply: true, action, base: 'newbase', before: { download: '100000', upload: '20000' }, after: { download: '90000', upload: '18000' }, steps: [], warnings: [], blockers: [] }),
    apply: async () => ({ ok: false, partial: true, error: 'verify', blockers: ['Settings restored. Retry to clear the recovery record.'] }),
    status: async () => { statusCalls++; return statusCalls === 1 ? status : updated; }
  };
  const ctx = makeContext({ present: true, status, handlers });
  await ctx.mod.load();
  const { form } = ctx.mod.build(wanSection, ctxFor());
  form.values = () => ({ advmode: 'manual', proto: 'dhcp', port: 'eth0', tagged: false, vlan: '', sqm: true, sqmdown: '90', sqmup: '18' });
  const row = form.rows.find((r) => r.key === 'sqmact');
  row.ctl.querySelector('button').dispatchEvent(new ctx.window.Event('click'));
  await tick(); await tick(); await tick();
  const wrap = ctx.E('div', {}, ctx.calls.modal.content);
  [...wrap.querySelectorAll('button')].find((n) => n.textContent === 'Apply').dispatchEvent(new ctx.window.Event('click'));
  await tick(); await tick(); await tick();
  assert.equal(statusCalls, 2);
  assert.equal(row.ctl.querySelectorAll('button')[1].hidden, false);
});

test('extras prefers an enabled external queue over a disabled owned queue on the same interface', async () => {
  const status = ownedStatus({
    configured: { queues: [
      { id: 'ew_wan', interface: 'eth0', enabled: false, download: '100000', upload: '20000', owned: true, drifted: false, external: false },
      { id: 'wanq', interface: 'eth0', enabled: true, download: '50000', upload: '10000', owned: false, drifted: false, external: true }
    ], owned: false, external: false, mixed: true, orphans: [] },
    problem: 'external'
  });
  const ctx = makeContext({ present: true, status });
  await ctx.mod.load();
  const x = ctx.sqm.extras(wanSection, 'wan');
  assert.equal(x.q, 'wanq');
  assert.equal(x.external, true);
  assert.equal(x.configuredEnabled, true);
});

test('dashboard widget distinguishes configured, live, traffic, offload and external states', async () => {
  const live = makeContext({ present: true, status: ownedStatus({ observed: { tc: true, offload: { sw: false, hw: false, risk: false }, queues: [{ id: 'ew_wan', interface: 'eth0', root: true, ingress: true, ifb: 'ifb4eth0', ifb_live: true, live: true, traffic: false }] } }) });
  await live.sqm.load();
  const card = live.sqm.widget({ haveSqm: true });
  assert.equal(card.getAttribute('class'), 'u-box u-console');
  assert.match(card.textContent, /Traffic Prioritization/);
  assert.match(card.textContent, /Running/);
  assert.match(card.textContent, /Smart Queues on eth0: ↓ 100, ↑ 20 Mbit\/s/);
  assert.match(card.textContent, /No traffic observed yet/);
  assert.doesNotMatch(card.textContent, /Calls and games/);
  assert.equal(live.calls.icon.length, 1);
  assert.equal(card.querySelector('a').getAttribute('href'), '/admin/settings/internet');

  const notLive = makeContext({ present: true, status: ownedStatus({ observed: { tc: true, offload: { sw: true, hw: false, risk: true }, queues: [{ id: 'ew_wan', live: false, traffic: false }] }, problem: 'not_running' }) });
  await notLive.sqm.load();
  const missing = notLive.sqm.widget({ haveSqm: true });
  assert.match(missing.textContent, /Queue not found/);
  assert.match(missing.textContent, /live queue was not found/);
  assert.match(missing.textContent, /offloading is on/);

  const external = makeContext({ present: true, status: { ok: true, configured: { queues: [{ id: 'q', interface: 'eth0', enabled: true, download: '1000', upload: '1000', owned: false, external: true, drifted: false }] }, observed: { offload: { risk: false }, queues: [] }, problem: 'external' } });
  await external.sqm.load();
  assert.match(external.sqm.widget({ haveSqm: true }).textContent, /Managed outside EasyWRT/);

  const fallback = makeContext({ present: true, sqmSections: [{ '.name': 'q1', interface: 'eth0', enabled: '1', download: '100000', upload: '20000' }], status: null });
  await fallback.sqm.load();
  const noRpc = fallback.sqm.widget({ haveSqm: true });
  assert.match(noRpc.textContent, /Configured/);
  assert.match(noRpc.textContent, /Live queue status is unavailable/);
  assert.doesNotMatch(noRpc.textContent, /Active/);

  const off = makeContext({ present: true, status: ownedStatus({ configured: { queues: [{ id: 'ew_wan', interface: 'eth0', enabled: false, download: '100000', upload: '20000', owned: true, drifted: false, external: false }], owned: true, external: false, mixed: false, orphans: [] }, observed: { tc: true, offload: { risk: false }, queues: [{ id: 'ew_wan', live: false, traffic: false }] } }) });
  await off.sqm.load();
  const offCard = off.sqm.widget();
  assert.match(offCard.textContent, /Off/);
  assert.doesNotMatch(offCard.textContent, /↓ 100/);

  const partialLive = makeContext({ present: true, status: ownedStatus({
    configured: { queues: [
      { id: 'ew_wan', interface: 'eth0', enabled: true, download: '100000', upload: '20000', owned: true, drifted: false, external: false },
      { id: 'ew_wan2', interface: 'eth1', enabled: true, download: '50000', upload: '10000', owned: true, drifted: false, external: false }
    ], owned: true, external: false, mixed: false, orphans: [] },
    observed: { tc: true, offload: { risk: false }, queues: [{ id: 'ew_wan', live: true, traffic: true }, { id: 'ew_wan2', live: false, traffic: false }] },
    problem: 'not_running'
  }) });
  await partialLive.sqm.load();
  assert.match(partialLive.sqm.widget().textContent, /Queue not found/);

  const absent = makeContext({ present: true, sqmSections: [] });
  assert.equal(absent.sqm.widget(), '');
  const before = absent.calls.uci.length;
  assert.equal(absent.sqm.widget({ haveSqm: false }), '');
  assert.equal(absent.calls.uci.length, before, 'no sqm UCI read when the card is absent');
});

test('WAN form drops the sqm helper when present but the sqm config is missing or malformed', async () => {
  const missing = makeContext({ present: true, haveSqm: false });
  assert.equal(await missing.mod.load(), false);
  assert.equal(missing.mod.sqm, null);
  assert.equal(missing.mod.build(wanSection, ctxFor()).form.rows.some((r) => r.key === 'sqm'), false);

  const ctx2 = makeContext({ present: false });
  ctx2.env.L.require = () => Promise.resolve({ load: async () => true });
  ctx2.mod = loadModule('cortex/wanform.js', ctx2.env);
  assert.equal(await ctx2.mod.load(), false);
  assert.equal(ctx2.mod.sqm, null);
});
