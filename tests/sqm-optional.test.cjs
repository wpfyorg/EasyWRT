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
  Form.prototype.input = function (key, label, val, o) { const f = field(key, label, val, o); this.rows.push(f); return f; };
  Form.prototype.check = function (key, label, val, text, o) { const f = field(key, label, val, o); f.text = text; this.rows.push(f); return f; };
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

function makeContext({ present = false, haveSqm = true, sqmSections = [], speed = null } = {}) {
  const { window, document, E } = makeDom();
  const calls = { required: [], loadOpt: [], uci: [], put: [], add: [], wanSave: [], icon: [], url: [] };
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
  const env = {
    baseclass: { extend: (o) => o },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    uci, set, data, wan,
    rpc: { declare: () => async () => null },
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

const wanSection = { '.name': 'wan', proto: 'dhcp', device: 'eth0' };
const ctxFor = (overrides = {}) => ({ ports: ['eth0'], br: null, up: () => true, guarded: () => null, ...overrides });

test('WAN form has no top-level sqm import and loads cortex.sqm dynamically', () => {
  const source = fs.readFileSync(path.join(resources, 'cortex/wanform.js'), 'utf8');
  assert.doesNotMatch(source, /^'require cortex\.sqm\b/m);
  assert.match(source, /L\.require\('cortex\.sqm'\)/);
  const sqmSource = fs.readFileSync(path.join(resources, 'cortex/sqm.js'), 'utf8');
  assert.match(sqmSource, /widget\(v\)/);
  assert.match(sqmSource, /dashboardWidget\(v\)/);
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

test('WAN form keeps Smart Queue fields and staging when cortex.sqm is present', async () => {
  const queue = [{ '.name': 'wanq', interface: 'eth0', enabled: '1', download: '100000', upload: '20000' }];
  const ctx = makeContext({ present: true, sqmSections: queue });
  const have = await ctx.mod.load();
  assert.equal(have, true);
  assert.equal(ctx.mod.have.sqm, true);
  assert.equal(ctx.mod.sqm, ctx.sqm);
  assert.deepEqual(ctx.calls.loadOpt, [['sqm']]);

  const { form, before } = ctx.mod.build(wanSection, ctxFor({ speed: { down: 50, up: 10 } }));
  assert.deepEqual(before, { q: 'wanq', sqm: true, sqmdown: '100', sqmup: '20' });
  const keys = form.rows.map((r) => r.key);
  assert.ok(keys.includes('sqm'));
  assert.ok(keys.includes('sqmdown'));
  assert.ok(keys.includes('sqmup'));
  const down = form.rows.find((r) => r.key === 'sqmdown');
  assert.equal(down.o.placeholder, '45');
  assert.equal(down.o.validate('45', { sqm: true }), null);
  assert.match(down.o.validate('49', { sqm: true }), /At or above the measured 50\.0 Mbit\/s/);

  ctx.mod.save('wan', { ...wanSection, advmode: 'manual', sqm: false }, ['eth0'], before);
  assert.deepEqual(ctx.calls.put.at(-1), ['sqm', 'wanq', 'enabled', '0']);

  ctx.calls.put = [];
  ctx.mod.removeExtras('wan');
  assert.ok(ctx.calls.put.some(([conf, sid, opt, val]) => conf === 'sqm' && sid === 'wanq' && opt === 'enabled' && val === '0'));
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

test('sqm helper reads queues and stages enable, disable, rates and removal', async () => {
  const ctx = makeContext({ present: true, sqmSections: [{ '.name': 'q1', interface: 'pppoe-wan', enabled: '1', download: '50000', upload: '10000' }] });
  const sqm = ctx.sqm;
  assert.equal(await sqm.load(), true);
  assert.deepEqual(sqm.extras({ proto: 'pppoe', device: 'eth0' }, 'wan'), { q: 'q1', sqm: true, sqmdown: '50', sqmup: '10' });

  // new queue: cake defaults, interface, rates and enabled
  const fresh = makeContext({ present: true, sqmSections: [] });
  await fresh.sqm.load();
  fresh.sqm.save('wan', { proto: 'pppoe', sqm: true, sqmdown: '90', sqmup: '10' }, { q: null, sqm: false, sqmdown: '', sqmup: '' });
  assert.deepEqual(fresh.calls.put, [
    ['sqm', 'pppoe_wan', 'qdisc', 'cake'],
    ['sqm', 'pppoe_wan', 'script', 'piece_of_cake.qos'],
    ['sqm', 'pppoe_wan', 'interface', 'pppoe-wan'],
    ['sqm', 'pppoe_wan', 'download', '90000'],
    ['sqm', 'pppoe_wan', 'upload', '10000'],
    ['sqm', 'pppoe_wan', 'enabled', '1']
  ]);

  // disable existing queue
  ctx.calls.put.length = 0;
  sqm.save('wan', { proto: 'pppoe', sqm: false }, { q: 'q1', sqm: true, sqmdown: '50', sqmup: '10' });
  assert.deepEqual(ctx.calls.put, [['sqm', 'q1', 'enabled', '0']]);

  // remove connection disables its active queue
  ctx.state.network.wan = { '.name': 'wan', proto: 'pppoe', device: 'eth0' };
  ctx.calls.put.length = 0;
  sqm.remove('wan');
  assert.deepEqual(ctx.calls.put, [['sqm', 'q1', 'enabled', '0']]);
});

test('sqm dashboard widget renders active/off cards and stays silent without config', async () => {
  const active = makeContext({ present: true, sqmSections: [{ '.name': 'q1', interface: 'eth0', enabled: '1', download: '100000', upload: '20000' }] });
  await active.sqm.load();
  const card = active.sqm.widget({ haveSqm: true });
  assert.ok(card);
  assert.equal(card.getAttribute('class'), 'u-box u-console');
  assert.match(card.textContent, /Traffic Prioritization/);
  assert.match(card.textContent, /Active/);
  assert.match(card.textContent, /Smart Queues on eth0: ↓ 100, ↑ 20 Mbit\/s/);
  assert.equal(card.querySelector('a').getAttribute('href'), '/admin/settings/internet');
  assert.equal(active.calls.icon.length, 5);
  assert.equal(active.sqm.dashboardWidget({ haveSqm: true }).getAttribute('class'), 'u-box u-console');

  const off = makeContext({ present: true, sqmSections: [{ '.name': 'q1', interface: 'eth0', enabled: '0', download: '100000', upload: '20000' }] });
  await off.sqm.load();
  const offCard = off.sqm.widget();
  assert.match(offCard.textContent, /Off/);
  assert.match(offCard.textContent, /Turn on Smart Queues/);

  const absent = makeContext({ present: true, sqmSections: [] });
  assert.equal(absent.sqm.widget(), '');
  const before = absent.calls.uci.length;
  assert.equal(absent.sqm.widget({ haveSqm: false }), '');
  assert.equal(absent.calls.uci.length, before, 'no sqm UCI read when the card is absent');
});
