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

function activityView({ storageRoute = false, protectionRoute = false, adguard = true, source = 'dnsmasq', state, menuReject = false, uploaded } = {}) {
  const { window, document, E } = makeDom();
  const calls = { configure: 0 };
  let modal = null;
  const tree = menuTree({
    ...(storageRoute ? { storage: { satisfied: true } } : {}),
    ...(protectionRoute ? { protection: { satisfied: true } } : {})
  });
  const snap = state === null ? null : {
    enabled: true, source, available: true, total: 10, unique: 2, since: 1,
    adguard, apps: [], sites: [], domains: [], ...state
  };
  const env = {
    view: { extend: o => o }, E, _: s => s, window, document,
    location: { hash: '' }, history: { replaceState() {} },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    poll: { add() {} },
    ui: {
      menu: { load: menuReject ? async () => { throw new Error('menu unavailable'); } : async () => tree },
      showModal(title, content) { modal = content; }, hideModal() {}, addNotification() {}
    },
    L: { url: (...parts) => '/' + parts.join('/') },
    recognition: { ranking: () => [], app: () => E('span') },
    activity: {
      snapshot: async () => snap,
      ...(uploaded ? { withUploaded: async () => ({ ...snap, ...uploaded }) } : {}),
      configure: async () => { calls.configure++; return { ok: true }; },
      message: () => 'ok'
    },
    set: {
      useStyles: async () => {},
      status: (live, text) => E('span', {}, [text]),
      box: (title, icon, body, actions) => E('section', {}, [
        E('h3', {}, [title]), ...(body || []),
        ...((actions || []).filter(Boolean).map(a => Array.isArray(a) ? E('a', { href: typeof a[1] === 'string' ? a[1] : null, click: typeof a[1] === 'function' ? a[1] : null }, [a[0]]) : a))
      ]),
      table: () => E('table')
    }
  };
  const view = new Function(...Object.keys(env), readResource('view/cortex/set/activity.js'))(...Object.values(env));
  return { view, E, window, document, calls, modal: () => modal };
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

test('DNS Activity shows uploaded Cloudflare history when the module provides it', async () => {
  const local = activityView();
  assert.match(local.view.render(await local.view.load()).textContent, /10 queries · 2 domains · since/);
  const up = activityView({ uploaded: { uploaded: true, total: 900 } });
  assert.match(up.view.render(await up.view.load()).textContent, /900 queries · uploaded history from Cloudflare/);
});

test('DNS Activity reset shows the new local counters, not uploaded history', async () => {
  const v = activityView({ uploaded: { uploaded: true, total: 900 } });
  const root = v.view.render(await v.view.load());
  assert.match(root.textContent, /900 queries · uploaded history from Cloudflare/);
  const reset = [...root.querySelectorAll('a')].find(a => a.textContent === 'Reset counts');
  reset.dispatchEvent(new v.window.Event('click'));
  const submit = v.modal().flatMap(el => [...el.querySelectorAll('button')]).find(b => b.className.includes('cbi-button-positive'));
  submit.dispatchEvent(new v.window.Event('click'));
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(v.calls.configure, 1);
  assert.match(root.textContent, /10 queries · 2 domains · since/);
  assert.doesNotMatch(root.textContent, /uploaded history/);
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


test('an opted-in collector without a snapshot can be resumed without resetting counts', async () => {
  for (const source of ['adguard', 'dnsmasq']) {
    const v = activityView({ source, state: { available: false } });
    const root = v.view.render(await v.view.load());
    const resume = [...root.querySelectorAll('a')].find(a => a.textContent === 'Resume collection');
    assert.ok(resume);
    assert.equal(v.calls.configure, 0);
    resume.click();
    const submit = v.modal().flatMap(el => [...el.querySelectorAll('button')]).at(-1);
    assert.equal(submit.textContent, source === 'adguard' ? 'Collect from AdGuard Home' : 'Collect from dnsmasq');
  }
});

test('DNS Activity shows the AdGuard log note only for AdGuard and no dnsmasq lecture', async () => {
  const adguard = activityView({ source: 'adguard', adguard: false });
  const adguardRoot = adguard.view.render(await adguard.view.load());
  assert.match(adguardRoot.textContent, /Counts update when AdGuard Home writes its log/);
  assert.doesNotMatch(adguardRoot.textContent, /Enable dnsmasq query logging/);

  const dnsmasq = activityView({ source: 'dnsmasq', adguard: true });
  const dnsmasqRoot = dnsmasq.view.render(await dnsmasq.view.load());
  assert.doesNotMatch(dnsmasqRoot.textContent, /Enable dnsmasq query logging/);
  assert.doesNotMatch(dnsmasqRoot.textContent, /Counts update when AdGuard Home writes its log/);
});
