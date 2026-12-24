// NODE_PATH=.work/tests/node_modules node --test tests/adguard-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const overlay = path.join(__dirname, '../overlay');
const resources = path.join(overlay, 'www/luci-static/resources');
const tick = () => new Promise(resolve => setImmediate(resolve));
const format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
String.prototype.format ||= format;

const ADGUARD_FILES = [
  'usr/libexec/easywrt-adguard-account',
  'usr/share/luci/menu.d/easywrt-adguard.json',
  'usr/share/rpcd/acl.d/easywrt-protection.json',
  'usr/share/rpcd/ucode/easywrt-protection.uc',
  'usr/share/ucode/cortex/blocking.uc',
  'www/luci-static/resources/view/cortex/set/protection.js',
];
const ADGUARD_RESOURCES = ['view/cortex/set/protection.js'];

function read(file) {
  return fs.readFileSync(path.join(overlay, file), 'utf8');
}

function copyResources(remove = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-adguard-'));
  const copy = path.join(dir, 'resources');
  fs.cpSync(resources, copy, { recursive: true });
  for (const file of remove) fs.rmSync(path.join(copy, file), { force: true });
  return { dir, copy, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function makeDom(url = 'https://router.test/admin/dashboard') {
  const dom = new JSDOM('<!doctype html><body></body>', { url });
  const { window } = dom;
  const { document } = window;
  window.matchMedia = () => ({ matches: true, addEventListener() {} });
  window.requestAnimationFrame = () => 0;
  Object.defineProperty(document, 'hidden', { value: true, configurable: true });
  window.String.prototype.format = format;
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

test('AdGuard package files, owned menu route and ACL stay intact in the full overlay', () => {
  for (const file of ADGUARD_FILES) assert.ok(fs.existsSync(path.join(overlay, file)), file);
  const hook = path.join(overlay, '../packaging/pilot/adguard-hook.sh');
  assert.ok(fs.existsSync(hook), 'adguard-hook.sh');
  assert.ok(fs.statSync(hook).mode & 0o111, 'adguard-hook.sh executable');

  const coreMenu = JSON.parse(read('usr/share/luci/menu.d/easywrt.json'));
  assert.equal(coreMenu['admin/settings/protection'], undefined);
  assert.equal(coreMenu['admin/settings/activity'], undefined);
  const activityMenu = JSON.parse(read('usr/share/luci/menu.d/easywrt-dns-activity.json'));
  assert.equal(activityMenu['admin/settings/activity'].action.path, 'cortex/set/activity');
  const adguardMenu = JSON.parse(read('usr/share/luci/menu.d/easywrt-adguard.json'));
  assert.deepEqual(Object.keys(adguardMenu), ['admin/settings/protection']);
  assert.equal(adguardMenu['admin/settings/protection'].action.path, 'cortex/set/protection');
  assert.deepEqual(adguardMenu['admin/settings/protection'].depends.acl,
    ['luci-app-cortex', 'easywrt-protection']);

  const acl = JSON.parse(read('usr/share/rpcd/acl.d/easywrt-protection.json'))['easywrt-protection'];
  assert.deepEqual(acl.read, { ubus: {
    'easywrt.protection': ['engine'],
    'easywrt.addons': ['adguard_service_state', 'adguard_service_review', 'adguard_job_status'],
  } });
  assert.deepEqual(acl.write.ubus['easywrt.protection'],
    ['snapshot', 'configure', 'toggle', 'pair', 'unpair']);
  assert.deepEqual(acl.write.ubus['easywrt.addons'], ['adguard_service_apply']);
  assert.equal(acl.write.file, undefined);

  // DNS activity is an independent optional module with its AdGuard query-log collector.
  assert.ok(fs.existsSync(path.join(overlay, 'usr/libexec/easywrt-adguard.uc')));
  assert.ok(fs.existsSync(path.join(overlay, 'usr/libexec/easywrt-dns-control')));
  assert.ok(fs.existsSync(path.join(overlay, 'usr/share/rpcd/ucode/easywrt-activity.uc')));
});

test('core views compile with the AdGuard protection view physically absent', () => {
  const { copy, cleanup } = copyResources(ADGUARD_RESOURCES);
  try {
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
      entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
    for (const file of walk(path.join(copy, 'cortex')).concat(walk(path.join(copy, 'view/cortex')))) {
      if (!file.endsWith('.js')) continue;
      const rel = path.relative(copy, file).replaceAll('\\', '/');
      if (ADGUARD_RESOURCES.includes(rel)) continue;
      const source = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(source, /^'require (view\.cortex\.set\.protection|cortex\.blocking)\b/m, rel);
      assert.doesNotThrow(() => Function(source), rel);
      for (const match of source.matchAll(/'require (cortex\.[^']+?)(?: as [^']+)?'/g))
        assert.ok(fs.existsSync(path.join(copy, match[1].replaceAll('.', '/') + '.js')), `${rel} imports missing ${match[1]}`);
    }
  } finally { cleanup(); }
});

function dashwEnv({ protectionRoute = false } = {}) {
  const { window, document, E } = makeDom();
  const calls = { engine: 0, toggle: 0 };
  const element = () => E('div');
  const api = {
    engine: async () => {
      calls.engine++;
      return { profile: 'adguardhome', available: true, enabled: true,
        stats: { queries: 10, blocked: 2, threats: 0, adult: 0 } };
    },
    toggle: async () => { calls.toggle++; return { ok: true }; },
  };
  const env = {
    baseclass: { extend: x => x },
    E, L: { url: x => '/' + x }, _: s => s,
    window, document,
    dom: { content: (node, children) => node.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    rpc: { declare: ({ method }) => (...args) => api[method](...args) },
    data: { BAND: {}, fmtBytes: String, fmtRate: String, fmtMs: String, signalLevel: () => null, block5: () => null },
    cui: {
      store: () => ['adguard'], icon: () => element(), svgEl: () => element(),
      Panel: function () { this.open = () => {}; },
    },
    recognition: { ranking: () => [], app: () => element(), device: () => null },
    dnsActivity: null,
  };
  env.dnsActivity = new Function(...Object.keys(env),
    fs.readFileSync(path.join(resources, 'cortex/activity.js'), 'utf8'))(...Object.values(env));
  const widgets = new Function(...Object.keys(env),
    fs.readFileSync(path.join(resources, 'cortex/dashw.js'), 'utf8'))(...Object.values(env));
  return { widgets, window, document, E, calls, protectionRoute };
}

test('dashboard widgets omit AdGuard without its route and make no protection RPC calls', async () => {
  const absent = dashwEnv({ protectionRoute: false });
  const widgetsEl = absent.document.createElement('div');
  const v = { snap: { clients: [], radios: [] }, widgets: widgetsEl, protectionRoute: false };
  absent.widgets.draw(v);
  await tick(); await tick();
  assert.equal(absent.calls.engine, 0);
  assert.equal(widgetsEl.querySelector('.ew-guard'), null);
  assert.equal(widgetsEl.textContent.includes('AdGuard'), false);
  assert.equal([...widgetsEl.querySelectorAll('a')].some(a => (a.getAttribute('href') || '').includes('admin/settings/protection')), false);
  assert.deepEqual(Object.keys(absent.widgets.names({ protectionRoute: false })).includes('adguard'), false);

  const present = dashwEnv({ protectionRoute: true });
  const presentEl = present.document.createElement('div');
  const pv = { snap: { clients: [], radios: [] }, widgets: presentEl, protectionRoute: true };
  present.widgets.draw(pv);
  await tick(); await tick(); present.widgets.draw(pv);
  assert.ok(present.calls.engine >= 1);
  assert.ok(presentEl.querySelector('.ew-guard'));
  assert.ok([...presentEl.querySelectorAll('a')].some(a => (a.getAttribute('href') || '').includes('admin/settings/protection')));
});

function activityView({ protectionRoute = false, adguard = true } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/settings/activity');
  const state = {
    enabled: true, source: 'dnsmasq', available: true, total: 10, unique: 2, since: 1,
    adguard, apps: [], sites: [], domains: [],
  };
  const tree = { children: { admin: { children: { settings: { children: {} } } } } };
  if (protectionRoute) tree.children.admin.children.settings.children.protection = { satisfied: true };
  const env = {
    view: { extend: o => o }, E, _: s => s, window, document,
    location: { hash: '' }, history: { replaceState() {} },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    poll: { add() {} },
    ui: { menu: { load: async () => tree }, showModal() {}, hideModal() {}, addNotification() {} },
    L: { url: (...parts) => '/' + parts.join('/') },
    recognition: { ranking: () => [], app: () => E('span') },
    activity: { snapshot: async () => state, configure: async () => ({ ok: true }), message: () => 'ok' },
    set: {
      useStyles: async () => {},
      status: (live, text) => E('span', {}, [text]),
      box: (title, icon, body, actions) => E('section', {}, [
        E('h3', {}, [title]), ...(body || []),
        ...((actions || []).filter(Boolean).map(a => Array.isArray(a) ? E('a', { href: typeof a[1] === 'string' ? a[1] : null }, [a[0]]) : a)),
      ]),
      table: () => E('table'),
    },
  };
  const view = new Function(...Object.keys(env),
    fs.readFileSync(path.join(resources, 'view/cortex/set/activity.js'), 'utf8'))(...Object.values(env));
  return { view, E, window, document };
}

test('DNS Activity hides its AdGuard Home link without the route but keeps the collector source', async () => {
  const absent = activityView({ protectionRoute: false });
  const loaded = await absent.view.load();
  const root = absent.view.render(loaded);
  const hrefs = [...root.querySelectorAll('a')].map(a => a.getAttribute('href')).filter(Boolean);
  assert.equal(hrefs.some(href => href.includes('admin/settings/protection')), false);
  assert.ok(root.textContent.includes('Use AdGuard Home'));

  const present = activityView({ protectionRoute: true });
  const shown = present.view.render(await present.view.load());
  const shownHrefs = [...shown.querySelectorAll('a')].map(a => a.getAttribute('href')).filter(Boolean);
  assert.ok(shownHrefs.some(href => href.includes('admin/settings/protection')));
  assert.ok(shown.textContent.includes('AdGuard Home'));
});
