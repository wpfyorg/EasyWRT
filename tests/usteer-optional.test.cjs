// NODE_PATH=.work/tests/node_modules node --test tests/usteer-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const overlay = path.join(__dirname, '../overlay');
const resources = path.join(overlay, 'www/luci-static/resources');
const USTEEER_FILES = [
  'usr/share/luci/menu.d/easywrt-usteer.json',
  'usr/share/rpcd/acl.d/easywrt-profiles.json',
  'usr/share/rpcd/ucode/easywrt-usteer.uc',
  'www/luci-static/resources/cortex/profiles.js',
  'www/luci-static/resources/cortex/steering-form.css',
  'www/luci-static/resources/view/cortex/set/profiles.js',
];
const USTEEER_RESOURCES = USTEEER_FILES
  .filter(file => file.startsWith('www/luci-static/resources/'))
  .map(file => file.slice('www/luci-static/resources/'.length));

function copyResources(remove = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-usteer-'));
  const copy = path.join(dir, 'resources');
  fs.cpSync(resources, copy, { recursive: true });
  for (const file of remove) fs.rmSync(path.join(copy, file), { force: true });
  return { dir, copy, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function read(file) {
  return fs.readFileSync(path.join(overlay, file), 'utf8');
}

function readResource(file) {
  return fs.readFileSync(path.join(resources, file), 'utf8');
}

function makeDom(url = 'https://router.test/admin/settings/profiles') {
  const dom = new JSDOM('<!doctype html><body></body>', { url });
  const { window } = dom;
  const { document } = window;
  window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null) el.setAttribute(key, val);
    }
    el.append(...[children].flat(Infinity).filter(x => x != null && x !== false));
    return el;
  }
  return { window, document, E };
}

function menuTree(settings = {}) {
  const { wifi, chanai, ...rest } = settings;
  const admin = { settings: { children: rest } };
  if (wifi) admin.wifi = { ...wifi, children: chanai ? { chanai } : [] };
  return { children: { admin: { children: admin } } };
}

function makeLoader(modules = {}) {
  const required = [];
  return {
    required,
    env: {},
    url: s => '/' + s,
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    toArray: v => v ?? [],
    require(name) {
      required.push(name);
      if (Object.prototype.hasOwnProperty.call(modules, name)) {
        const value = modules[name];
        return Promise.resolve(value);
      }
      return Promise.reject(new Error(`HTTP error 404 while loading class file "${name}"`));
    },
  };
}

test('uSteer files are self-contained and core has no top-level uSteer imports or steering RPCs', () => {
  for (const file of USTEEER_FILES) assert.ok(fs.existsSync(path.join(overlay, file)), file);
  const hook = path.join(overlay, '../packaging/pilot/usteer-hook.sh');
  assert.ok(fs.existsSync(hook));
  assert.ok(fs.statSync(hook).mode & 0o111);

  const coreMenu = JSON.parse(read('usr/share/luci/menu.d/easywrt.json'));
  assert.equal(coreMenu['admin/settings/profiles'], undefined);
  const menu = JSON.parse(read('usr/share/luci/menu.d/easywrt-usteer.json'));
  assert.deepEqual(Object.keys(menu), ['admin/settings/profiles']);
  assert.equal(menu['admin/settings/profiles'].action.path, 'cortex/set/profiles');
  assert.deepEqual(menu['admin/settings/profiles'].depends.acl, ['easywrt-profiles']);

  const { copy, cleanup } = copyResources(USTEEER_RESOURCES);
  try {
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
      entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
    for (const file of walk(path.join(copy, 'cortex')).concat(walk(path.join(copy, 'view/cortex')))) {
      if (!file.endsWith('.js')) continue;
      const rel = path.relative(copy, file).replaceAll('\\', '/');
      if (USTEEER_RESOURCES.includes(rel)) continue;
      const source = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(source, /^'require cortex\.profiles\b/m, rel);
      assert.doesNotMatch(source, /^'require view\.cortex\.set\.profiles\b/m, rel);
      assert.doesNotMatch(source, /\bcall\('usteer'/, rel);
      assert.doesNotThrow(() => Function(source), rel);
    }
  } finally {
    cleanup();
  }
});

function chanaiEnv({ steeringRoute = false } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/wifi/chanai');
  const L = makeLoader({});
  const chanai = {
    fmt: { ago: s => s, when: s => s, full: s => s, pct: s => String(s), dbm: s => String(s), score: s => String(s), sentence: s => String(s) },
    BAND: {}, STATE: {}, CHAN_REASON: {},
    status: async () => null, history: async () => [], settings: async () => ({}),
    caps: () => null, radio: () => null, tabs: null,
  };
  const set = {
    useStyles: async () => {}, radios: async () => [],
    box: (title, icon, body) => E('section', {}, [E('div', { class: 'u-sbox-h' }, [E('span', {}, [title])]), ...body]),
    table: () => E('div'), info: text => E('p', {}, [text]),
  };
  const data = { loadCss: async () => {}, poll() {}, bandOf: () => '2g' };
  const uci = { load: async () => {}, sections: () => [] };
  const cui = { cap: () => E('div'), dot: () => E('span') };
  const dom = { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) };
  const settings = { wifi: { satisfied: true }, chanai: { satisfied: true } };
  if (steeringRoute) settings.profiles = { satisfied: true };
  const ui = { menu: { load: async () => menuTree(settings) }, showModal() {}, hideModal() {} };
  const env = {
    view: { extend: o => o }, dom, ui, uci, data, cui, set, chanai,
    rpc: { declare: () => async () => ({}) }, _: s => s, L, E, window, document,
    location: { search: '', hash: '', href: window.location.href },
  };
  return { env, L, document };
}

test('Channel AI stays reachable without uSteer and hides the Steering tab and link', async () => {
  const { copy, cleanup } = copyResources(USTEEER_RESOURCES);
  try {
    const source = fs.readFileSync(path.join(copy, 'view/cortex/set/chanai.js'), 'utf8');
    const chanaiSource = fs.readFileSync(path.join(copy, 'cortex/chanai.js'), 'utf8');
    const tabCalls = [];
    const chanai = {
      fmt: { ago: s => s, when: s => s, full: s => s, pct: s => String(s), dbm: s => String(s), score: s => String(s), sentence: s => String(s) },
      BAND: {}, STATE: {}, CHAN_REASON: {},
      status: async () => null, history: async () => [], settings: async () => ({}),
      caps: () => null, radio: () => null,
    };
    const { env } = chanaiEnv({ steeringRoute: false });
    env.cui.cap = (items, active, onchange) => env.E('div', {}, items.map(i => env.E('button', { click: () => onchange(i.id) }, [i.label])));
    env.chanai = chanai;
    const chanaiMod = Function('baseclass', 'rpc', 'ui', 'cui', 'location', 'L', 'E', '_', chanaiSource)(
      { extend: o => o }, env.rpc, env.ui, env.cui, env.location, env.L, env.E, s => s);
    const originalTabs = chanaiMod.tabs;
    env.chanai.tabs = originalTabs;
    env.chanai.tabs = (...args) => { tabCalls.push(args); return originalTabs(...args); };
    const view = Function(...Object.keys(env), source)(...Object.values(env));
    const loaded = await view.load();
    assert.equal(view.steeringRoute, false);
    const root = view.render(loaded);
    assert.equal(root.querySelector('a[href="/admin/settings/profiles"]'), null);
    assert.equal(root.textContent.includes('Steering & Roaming'), false);
    assert.ok(root.textContent.includes('No WiFi radios were detected.'));
    assert.deepEqual(tabCalls.map(args => args.slice(1)), [[true, false]]);

    const withSteering = chanaiEnv({ steeringRoute: true });
    withSteering.env.cui.cap = (items, active, onchange) => withSteering.env.E('div', {}, items.map(i => withSteering.env.E('button', { click: () => onchange(i.id) }, [i.label])));
    const view2 = Function(...Object.keys(withSteering.env), source)(...Object.values(withSteering.env));
    const loaded2 = await view2.load();
    assert.equal(view2.steeringRoute, true);
    const tabs = Function('baseclass', 'rpc', 'ui', 'cui', 'location', 'L', 'E', '_', chanaiSource)(
      { extend: o => o }, withSteering.env.rpc, withSteering.env.ui, withSteering.env.cui,
      withSteering.env.location, withSteering.env.L, withSteering.env.E, s => s).tabs('chanai', true, true);
    assert.ok(tabs.textContent.includes('Steering & Roaming'));
    const steeringTab = [...tabs.querySelectorAll('button')].find(b => b.textContent === 'Steering & Roaming');
    assert.ok(steeringTab);
    steeringTab.click();
    assert.equal(withSteering.env.location.href, '/admin/settings/profiles');
    assert.ok(view2);
    assert.ok(loaded2);
  } finally {
    cleanup();
  }
});

function profilesHelper(copy, responses) {
  const called = [];
  const rpc = { declare: ({ object, method }) => async (...args) => {
    called.push([object, method, ...args]);
    return responses[`${object}.${method}`] ?? null;
  } };
  const L = { resolveDefault: (promise, fallback) => Promise.resolve(promise).catch(() => fallback) };
  const uci = { sections: () => [] };
  const ui = {};
  const { document, E } = makeDom();
  const source = fs.readFileSync(path.join(copy, 'cortex/profiles.js'), 'utf8');
  const helper = Function('baseclass', 'ui', 'uci', 'rpc', 'L', '_', 'E', 'document', source)(
    { extend: o => o }, ui, uci, rpc, L, s => s, E, document);
  return { helper, called };
}

test('profiles helper refuses DAWN conflict and reads status through easywrt.usteer', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const { helper, called } = profilesHelper(copy, {
      'easywrt.usteer.status': { config: true, service: true, conflict: 'dawn' },
      'easywrt.usteer.roams': { ts: 1, moves: [] },
      'usteer.local_info': {}, 'usteer.remote_info': {}, 'usteer.get_clients': {},
      'usteer.get_config': {}, 'luci-rpc.getHostHints': {},
    });
    const snapshot = await helper.steering();
    assert.equal(snapshot.conflict, 'dawn');
    assert.ok(called.some(([object, method]) => object === 'easywrt.usteer' && method === 'status'));
    const { document, E } = makeDom();
    const host = E('div');
    const status = E('p', { role: 'status' });
    host.append(status);
    helper.review(host, { conflict: 'dawn', peers: false }, 'Review steering changes', []);
    assert.match(status.textContent, /DAWN is active/);
    assert.deepEqual(await helper.roams(), { ts: 1, moves: [] });
    assert.ok(called.some(([object, method]) => object === 'easywrt.usteer' && method === 'roams'));
  } finally {
    cleanup();
  }
});

test('profiles view disables editing and explains an active DAWN conflict', async () => {
  const { copy, cleanup } = copyResources();
  try {
    const { window, document, E } = makeDom();
    const groups = [[{ ap: { ssid: 'home', ieee80211k: '1', bss_transition: '1' }, band: '2.4 GHz', off: false }]];
    let conflict = null;
    const profiles = {
      networks: () => groups,
      steeringState: () => ({ preset: 'normal', values: { band_steering_interval: '120000' }, peers: false, scope: [] }),
      issues: () => [], hasPeer: () => false, preset: () => ({}), tuning: [],
      review: () => {}, roams: async () => ({}),
      serviceState: async () => ({ ownership: { mode: 'managed' } }),
      steering: async () => ({ here: {}, peers: {}, clients: {}, hosts: {}, saved: {}, live: null, conflict }),
      apData: async () => ({}),
    };
    const L = makeLoader();
    const env = {
      view: { extend: o => o }, ui: { menu: { load: async () => menuTree({ profiles: { satisfied: true } }) } },
      dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
      uci: { sections: (c, t) => c === 'usteer' && t === 'usteer' ? [{ '.name': 'main', network: 'lan', enabled: '1', band_steering_interval: '120000' }] : [] },
      set: {
        useStyles: async () => {}, loadOpt: async () => [],
        status: (live, text) => E('span', {}, [text]),
        box: (title, icon, body) => E('section', { class: 'u-sbox' }, [E('div', { class: 'u-sbox-h' }, [E('span', {}, [title])]), ...body]),
        table: (cols, rows, foot, empty) => E('div', { class: 'u-table' }, rows.length ? rows.map(r => E('div', {}, cols.map(([, fn]) => fn(r)))) : [E('div', {}, [empty || ''])]),
      },
      profiles,
      data: { BAND: {}, loadCss: async () => {}, load: async () => ({ clients: [] }), poll() {}, bandLabel: b => b || '', icon: () => E('span'), signalLevel: () => ({ tone: 'ok', word: 'Good' }) },
      cui: { client: c => E('span', {}, [c.display || c.mac]) },
      L, E, _: s => s, window, document, location: window.location, history: window.history,
    };
    const source = fs.readFileSync(path.join(copy, 'view/cortex/set/profiles.js'), 'utf8');
    const view = Function(...Object.keys(env), source)(...Object.values(env));
    const loaded = await view.load();
    const root = view.render(loaded);
    let edit = [...root.querySelectorAll('button')].find(b => /Edit settings|Set up/.test(b.textContent));
    assert.ok(edit);
    assert.equal(edit.disabled, false);
    conflict = 'dawn';
    const conflicted = view.render(await view.load());
    assert.ok(conflicted.textContent.includes('DAWN is active. Disable DAWN before changing uSteer settings.'));
    edit = [...conflicted.querySelectorAll('button')].find(b => /Edit settings|Set up/.test(b.textContent));
    assert.ok(edit);
    assert.equal(edit.disabled, true);
  } finally {
    cleanup();
  }
});

function accesspointsModule(moduleLoader, rpcImpl) {
  const calls = [];
  const rpc = { declare: ({ object, method }) => (...args) => {
    calls.push([object, method, ...args]);
    return rpcImpl(object, method, ...args);
  } };
  const L = {
    require: name => moduleLoader.require(name),
    resolveDefault: (p, f) => Promise.resolve(p).catch(() => f),
  };
  const data = { hints: () => rpc.declare({ object: 'luci-rpc', method: 'getHostHints' })() };
  const source = readResource('cortex/accesspoints.js');
  const mod = Function('baseclass', 'rpc', 'L', 'data', source)({ extend: o => o }, rpc, L, data);
  return { mod, calls, L };
}

test('AP controller works without uSteer files and makes no steering calls', async () => {
  const saved = { aps: [{ id: 'ap1', mac: '02:aa:bb:cc:dd:ee', name: 'Office', source: 'native', online: true, clients: [] }], ready: true };
  const loader = makeLoader();
  const { mod, calls } = accesspointsModule(loader, (object, method) => {
    if (object === 'easywrt.aps' && method === 'list') return Promise.resolve(saved);
    if (object === 'luci-rpc' && method === 'getHostHints') return Promise.resolve({});
    return Promise.resolve(null);
  });
  const result = await mod.snapshot();
  assert.equal(result.aps.length, 1);
  assert.equal(result.aps[0].name, 'Office');
  assert.deepEqual(calls.map(([object, method]) => `${object}.${method}`), ['easywrt.aps.list', 'luci-rpc.getHostHints']);
  assert.equal(calls.some(([object]) => object === 'usteer'), false);
});

test('AP controller still merges uSteer-discovered APs when the uSteer helper is present', async () => {
  const loader = makeLoader({
    'cortex.profiles': { apData: async () => ({
      radios: { '192.168.1.2#radio0': { ssid: 'Home', channel: 6 } },
      clients: { '02:00:00:00:00:02': { '192.168.1.2#radio0': { connected: true, signal: -55 } } },
    }) },
  });
  const { mod, calls } = accesspointsModule(loader, (object, method) => {
    if (object === 'easywrt.aps' && method === 'list') return Promise.resolve({ aps: [], ready: true });
    if (object === 'luci-rpc' && method === 'getHostHints') return Promise.resolve({
      '02:00:00:00:00:01': { name: 'Office', ipaddrs: ['192.168.1.2'] },
      '02:00:00:00:00:02': { name: 'Phone' },
    });
    return Promise.resolve(null);
  });
  const result = await mod.snapshot();
  assert.equal(result.aps.length, 1);
  assert.equal(result.aps[0].source, 'usteer');
  assert.equal(result.aps[0].name, 'Office');
  assert.equal(result.aps[0].clients[0].mac, '02:00:00:00:00:02');
  assert.equal(result.aps[0].clients[0].signal, -55);
  assert.equal(calls.some(([object]) => object === 'usteer'), false);
  assert.ok(loader.required.includes('cortex.profiles'));
});
