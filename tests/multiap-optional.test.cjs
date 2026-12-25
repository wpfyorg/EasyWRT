// NODE_PATH=.work/tests/node_modules node --test tests/multiap-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '../overlay');
const resources = path.join(root, 'www/luci-static/resources');
const AP_FILES = [
  'etc/init.d/easywrt-aps',
  'usr/libexec/easywrt-ap-poll',
  'usr/libexec/easywrt-mesh-recover',
  'usr/libexec/easywrt-ap-report.uc',
  'usr/share/easywrt/ap-enroll.sh',
  'usr/share/easywrt/ap-revoke.sh',
  'usr/share/luci/menu.d/easywrt-multiap.json',
  'usr/share/rpcd/acl.d/easywrt-aps.json',
  'usr/share/rpcd/ucode/easywrt-aps.uc',
  'www/luci-static/resources/cortex/accesspoints.js',
  'www/luci-static/resources/view/cortex/set/accesspoints.js',
];
const AP_RESOURCES = ['cortex/accesspoints.js', 'view/cortex/set/accesspoints.js'];

function makeDom(search = '') {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/wifi/chanai' + search });
  const { window } = dom;
  const { document } = window;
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

test('Multi AP pilot inventory matches the builder and owns the Access Points menu route', () => {
  const build = fs.readFileSync(path.join(__dirname, '../packaging/build-pilot.py'), 'utf8');
  const block = build.match(/MULTIAP = frozenset\(\{([\s\S]*?)\}\)/);
  assert.ok(block, 'MULTIAP manifest not found in build-pilot.py');
  const built = [...block[1].matchAll(/'([^']+)'/g)].map(m => m[1]).sort();
  assert.deepEqual(built, [...AP_FILES].sort());
  for (const file of AP_FILES) assert.ok(fs.existsSync(path.join(root, file)), file);

  const coreMenu = JSON.parse(fs.readFileSync(path.join(root, 'usr/share/luci/menu.d/easywrt.json'), 'utf8'));
  assert.equal(coreMenu['admin/settings/accesspoints'], undefined);
  const apMenu = JSON.parse(fs.readFileSync(path.join(root, 'usr/share/luci/menu.d/easywrt-multiap.json'), 'utf8'));
  assert.deepEqual(Object.keys(apMenu), ['admin/settings/accesspoints']);
  assert.equal(apMenu['admin/settings/accesspoints'].action.path, 'cortex/set/accesspoints');
  assert.deepEqual(apMenu['admin/settings/accesspoints'].depends.acl, ['luci-app-cortex', 'easywrt-aps']);
});

test('core views have no hard AP-only imports and parse with AP files physically absent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-multiap-'));
  const copy = path.join(dir, 'resources');
  fs.cpSync(resources, copy, { recursive: true });
  try {
    for (const file of AP_RESOURCES) fs.rmSync(path.join(copy, file), { force: true });
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
      entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
    for (const file of walk(path.join(copy, 'cortex')).concat(walk(path.join(copy, 'view/cortex')))) {
      if (!file.endsWith('.js')) continue;
      const rel = path.relative(copy, file).replaceAll('\\', '/');
      if (AP_RESOURCES.includes(rel)) continue;
      const source = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(source, /^'require cortex\.accesspoints\b/m, rel);
      assert.doesNotMatch(source, /^'require view\.cortex\.set\.accesspoints\b/m, rel);
      assert.doesNotThrow(() => Function(source), rel);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function chanaiEnv({ route = true, aps = [], search = '' } = {}) {
  const { window, document, E } = makeDom(search);
  const calls = [];
  const rpc = {
    declare: ({ object, method }) => async (...args) => {
      calls.push([object, method, ...args]);
      if (object === 'easywrt.aps') {
        if (method === 'list') return { aps };
        if (method === 'channel_read') return { radios: [] };
        return {};
      }
      return {};
    }
  };
  const chanai = {
    fmt: { ago: s => s, when: s => s, full: s => s, pct: s => s, dbm: s => s, score: s => s, sentence: s => s },
    BAND: {}, STATE: {}, TRIGGER: {}, FORCEABLE: {},
    status: async () => null,
    history: async () => [],
    settings: async () => ({}),
    tabs: () => E('div'),
    available: async () => true,
    caps: () => null,
    radio: () => null,
    optimize: async () => ({}),
  };
  const set = {
    useStyles: async () => {}, radios: async () => [],
    box: (title, icon, body) => E('section', {}, [title, ...body]),
    table: () => E('div'), info: text => E('p', {}, [text]),
    loadOpt: async () => [],
  };
  const data = { loadCss: async () => {}, poll() {}, bandOf: () => '2g' };
  const uci = { load: async () => {}, sections: () => [] };
  const cui = { cap: () => E('div'), dot: () => E('span') };
  const dom = { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) };
  const ui = {
    menu: { load: async () => ({ children: { admin: { children: { settings: { children:
      route ? { accesspoints: { satisfied: true } } : {} } } } } }) },
    showModal() {}, hideModal() {},
  };
  const L = { url: s => '/' + s, resolveDefault: (p, f) => Promise.resolve(p).catch(() => f) };
  const location = { search, href: window.location.href, hash: '' };
  const source = fs.readFileSync(path.join(resources, 'view/cortex/set/chanai.js'), 'utf8');
  const env = { view: { extend: o => o }, dom, ui, uci, data, cui, set, chanai, rpc, _: s => s, L, E, window, document, location };
  const view = Function(...Object.keys(env), source)(...Object.values(env));
  return { view, calls, env };
}

test('Channel AI works with Multi AP absent, makes no AP RPC calls and hides the AP link', async () => {
  const { view, calls } = chanaiEnv({ route: false, search: '?ap=deadbeef' });
  await view.load();
  assert.equal(view.apRoute, false);
  assert.equal(view.aps.length, 0);
  assert.equal(view.invalidTarget, true);
  assert.deepEqual(calls.filter(([object]) => object === 'easywrt.aps'), []);
  const chooser = view.networkChooser();
  assert.equal(chooser.querySelector('a[href="/admin/settings/accesspoints"]'), null);
  assert.equal(chooser.textContent.includes('Manage access points'), false);

  view.drawLive = () => {};
  await view.refresh();
  assert.deepEqual(calls.filter(([object]) => object === 'easywrt.aps'), []);
});

test('Channel AI lists paired APs and keeps the Manage link when Multi AP is installed', async () => {
  const aps = [{ id: 'ap1', mac: '02:aa:bb:cc:dd:ee', name: 'Office', source: 'native', pending: false, online: true, chanai: true, clients: [] }];
  const { view, calls } = chanaiEnv({ route: true, aps });
  await view.load();
  assert.equal(view.apRoute, true);
  assert.deepEqual(view.aps.map(ap => ap.name), ['Office']);
  assert.equal(calls.filter(([object, method]) => object === 'easywrt.aps' && method === 'list').length, 1);
  const chooser = view.networkChooser();
  assert.ok(chooser.querySelector('a[href="/admin/settings/accesspoints"]'));
  assert.ok([...chooser.querySelectorAll('option')].some(option => option.textContent.includes('Office')));
});
