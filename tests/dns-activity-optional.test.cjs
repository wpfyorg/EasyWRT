// NODE_PATH=.work/tests/node_modules node --test tests/dns-activity-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const overlay = path.join(__dirname, '../overlay');
const resources = path.join(overlay, 'www/luci-static/resources');
const read = file => fs.readFileSync(path.join(overlay, file), 'utf8');
const readResource = file => fs.readFileSync(path.join(resources, file), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
String.prototype.format ||= format;

function makeDom(url = 'https://router.test/admin/settings/activity') {
  const dom = new JSDOM('<!doctype html><body></body>', { url });
  const { window } = dom;
  const { document } = window;
  window.String.prototype.format = format;
  function E(tag, attrs = {}, children = []) {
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

function menuTree(settings = {}) {
  return { children: { admin: { children: { settings: { children: settings } } } } };
}

function activityView({ storageRoute = false, protectionRoute = false, adguard = true, source = 'dnsmasq', state, menuReject = false } = {}) {
  const { window, document, E } = makeDom();
  const calls = { configure: 0 };
  const tree = menuTree({
    ...(storageRoute ? { storage: { satisfied: true } } : {}),
    ...(protectionRoute ? { protection: { satisfied: true } } : {})
  });
  const snap = state === null ? null : {
    enabled: true, source, available: true, total: 10, unique: 2, since: 1,
    adguard, apps: [], sites: [], domains: []
  };
  const env = {
    view: { extend: o => o }, E, _: s => s, window, document,
    location: { hash: '' }, history: { replaceState() {} },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    poll: { add() {} },
    ui: {
      menu: { load: menuReject ? async () => { throw new Error('menu unavailable'); } : async () => tree },
      showModal() {}, hideModal() {}, addNotification() {}
    },
    L: { url: (...parts) => '/' + parts.join('/') },
    recognition: { ranking: () => [], app: () => E('span') },
    activity: {
      snapshot: async () => snap,
      configure: async () => { calls.configure++; return { ok: true }; },
      message: () => 'ok'
    },
    set: {
      useStyles: async () => {},
      status: (live, text) => E('span', {}, [text]),
      box: (title, icon, body, actions) => E('section', {}, [
        E('h3', {}, [title]), ...(body || []),
        ...((actions || []).filter(Boolean).map(a => Array.isArray(a) ? E('a', { href: typeof a[1] === 'string' ? a[1] : null }, [a[0]]) : a))
      ]),
      table: () => E('table')
    }
  };
  const view = new Function(...Object.keys(env), readResource('view/cortex/set/activity.js'))(...Object.values(env));
  return { view, E, window, document, calls };
}

test('DNS Activity files stay self-contained and never write the AdGuard log or service config', () => {
  const files = [
    'etc/init.d/easywrt-activity',
    'usr/libexec/easywrt-activity.uc',
    'usr/libexec/easywrt-adguard.uc',
    'usr/libexec/easywrt-dns-control',
    'usr/share/easywrt/activity.json',
    'usr/share/easywrt/activity-notices.txt',
    'usr/share/rpcd/acl.d/easywrt-activity.json',
    'usr/share/rpcd/ucode/easywrt-activity.uc',
    'www/luci-static/resources/cortex/activity.js',
    'www/luci-static/resources/view/cortex/set/activity.js'
  ];
  for (const file of files) assert.ok(fs.existsSync(path.join(overlay, file)), file);

  const activity = readResource('cortex/activity.js');
  for (const match of activity.matchAll(/^'require ([^']+)'/gm))
    assert.ok(['baseclass', 'rpc'].includes(match[1]), `activity.js requires ${match[1]}`);

  const view = readResource('view/cortex/set/activity.js');
  for (const match of view.matchAll(/^'require ([^']+)'/gm))
    assert.ok(!/storage|protection|blocking|cloud/.test(match[1]), `activity view requires ${match[1]}`);

  const collector = read('usr/libexec/easywrt-adguard.uc');
  assert.match(collector, /fs\.open\(src, 'r'\)/);
  assert.doesNotMatch(collector, /writefile\(src|adguardhome\.yaml|\/etc\/adguardhome|init\.d\/adguardhome/);
  const control = read('usr/libexec/easywrt-dns-control');
  assert.doesNotMatch(control, /adguardhome\.yaml|init\.d\/adguardhome|uci |uci\./);
  assert.match(control, /Never reconfigure DNS, logging or the firewall/);
});

test('activity.js works without optional modules or L helpers', async () => {
  let reject = true;
  const rpc = {
    declare: ({ method }) => async (...args) => {
      if (method === 'snapshot' && reject) throw new Error('unavailable');
      return method === 'snapshot' ? { enabled: false } : { ok: true, args };
    }
  };
  const activity = Function('baseclass', 'rpc', '_', readResource('cortex/activity.js'))(
    { extend: o => o }, rpc, s => s);
  assert.equal(activity.share(1, 2), '50%');
  assert.equal(activity.message(null), 'DNS activity unavailable');
  assert.equal(activity.message({ enabled: false }), 'Set up DNS activity');
  assert.equal(await activity.snapshot(), null);
  reject = false;
  assert.deepEqual(await activity.snapshot(), { enabled: false });
  assert.deepEqual(await activity.configure('off'), { ok: true, args: ['off'] });
});

test('DNS Activity hides absent storage and protection routes while keeping the AdGuard collector', async () => {
  const absent = activityView({ storageRoute: false, protectionRoute: false });
  const root = absent.view.render(await absent.view.load());
  const hrefs = [...root.querySelectorAll('a')].map(a => a.getAttribute('href')).filter(Boolean);
  assert.equal(hrefs.some(href => href.includes('admin/settings/storage')), false);
  assert.equal(hrefs.some(href => href.includes('admin/settings/protection')), false);
  assert.ok(root.textContent.includes('Use AdGuard Home'));
  assert.equal(absent.calls.configure, 0);

  const storage = activityView({ storageRoute: true, protectionRoute: false });
  const storageRoot = storage.view.render(await storage.view.load());
  const storageHrefs = [...storageRoot.querySelectorAll('a')].map(a => a.getAttribute('href')).filter(Boolean);
  assert.ok(storageHrefs.some(href => href.includes('admin/settings/storage')));
  assert.equal(storageHrefs.some(href => href.includes('admin/settings/protection')), false);

  const both = activityView({ storageRoute: true, protectionRoute: true });
  const bothRoot = both.view.render(await both.view.load());
  const bothHrefs = [...bothRoot.querySelectorAll('a')].map(a => a.getAttribute('href')).filter(Boolean);
  assert.ok(bothHrefs.some(href => href.includes('admin/settings/storage')));
  assert.ok(bothHrefs.some(href => href.includes('admin/settings/protection')));
});

test('DNS Activity renders safely when the menu or snapshot is unavailable', async () => {
  const menuError = activityView({ menuReject: true });
  const errorRoot = menuError.view.render(await menuError.view.load());
  const errorHrefs = [...errorRoot.querySelectorAll('a')].map(a => a.getAttribute('href')).filter(Boolean);
  assert.equal(errorHrefs.length, 0);
  assert.ok(errorRoot.textContent.includes('Use AdGuard Home'));

  const unavailable = activityView({ state: null });
  const loaded = await unavailable.view.load();
  assert.equal(loaded[1], null);
  const root = unavailable.view.render(loaded);
  const hrefs = [...root.querySelectorAll('a')].map(a => a.getAttribute('href')).filter(Boolean);
  assert.equal(hrefs.some(href => href.includes('admin/settings/storage') || href.includes('admin/settings/protection')), false);
  assert.ok(root.textContent.includes('DNS Activity'));
  assert.equal(unavailable.calls.configure, 0);
});


test('DNS Activity guidance follows the selected source rather than the AdGuard capability flag', async () => {
  const adguard = activityView({ source: 'adguard', adguard: false });
  const adguardRoot = adguard.view.render(await adguard.view.load());
  assert.match(adguardRoot.textContent, /Counts update when AdGuard Home writes its log/);
  assert.doesNotMatch(adguardRoot.textContent, /Enable dnsmasq query logging/);

  const dnsmasq = activityView({ source: 'dnsmasq', adguard: true });
  const dnsmasqRoot = dnsmasq.view.render(await dnsmasq.view.load());
  assert.match(dnsmasqRoot.textContent, /Enable dnsmasq query logging/);
  assert.doesNotMatch(dnsmasqRoot.textContent, /Counts update when AdGuard Home writes its log/);
});
