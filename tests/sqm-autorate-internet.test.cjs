// NODE_PATH=.work/tests/node_modules node --test tests/sqm-autorate-internet.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const format = function (...args) {
  return this.replace(/%(?:\.\d+)?[sd]|%\.\d+f/g, (m) => {
    const v = args.shift();
    if (m.endsWith('f')) return Number(v).toFixed(Number(m.match(/\.(\d+)f/)[1]));
    return v;
  });
};
String.prototype.format ||= format;

function makeHarness({ sqmStatus, handlers = {} } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://router.test/admin/settings/internet' });
  const { window } = dom;
  const { document } = window;
  window.matchMedia = () => ({ matches: true, addEventListener() {} });
  window.requestAnimationFrame = (fn) => { if (typeof fn === 'function') fn(); return 0; };
  window.String.prototype.format = format;
  window.HTMLElement.prototype.scrollIntoView = () => {};

  function E(tag, attrs, children = []) {
    if (attrs != null && (typeof attrs !== 'object' || Array.isArray(attrs) || attrs instanceof window.Node)) {
      children = attrs;
      attrs = {};
    }
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null && val !== false) {
        el.setAttribute(key, val === true ? '' : val);
        if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'hidden') el[key] = true;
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

  const calls = { rpc: [], modal: null, modals: [] };
  let modalNode = null;
  const ui = {
    showModal(title, content) {
      calls.modals.push({ title, content: [].concat(content) });
      calls.modal = { title, content: [].concat(content) };
      modalNode = E('div', { 'class': 'modal' }, calls.modal.content);
      document.body.appendChild(modalNode);
    },
    hideModal() { calls.modal = null; if (modalNode) { modalNode.remove(); modalNode = null; } },
    changes: { init() {}, apply() {} },
    menu: { load: async () => ({ children: { admin: { children: { settings: { children: { internet: { satisfied: true } } } } } } }) },
    addNotification() {}
  };

  const timers = new Map();
  let nextTimer = 1;
  window.setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  window.clearTimeout = (id) => { timers.delete(id); };

  const listeners = new Map();
  const origAdd = document.addEventListener.bind(document);
  const origRemove = document.removeEventListener.bind(document);
  document.addEventListener = (type, fn, opts) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
    return origAdd(type, fn, opts);
  };
  document.removeEventListener = (type, fn, opts) => {
    listeners.get(type)?.delete(fn);
    return origRemove(type, fn, opts);
  };

  const rpc = {
    declare(o) {
      return async (...args) => {
        calls.rpc.push([ o.object, o.method, ...args ]);
        const key = `${o.object}.${o.method}`;
        if (handlers[key]) return handlers[key](...args);
        if (key === 'easywrt.sqm.status') return sqmStatus;
        if (key === 'easywrt.autorate.status') return null;
        return null;
      };
    }
  };

  const data = {
    IP4: /^(?:\d{1,3}\.){3}\d{1,3}$/,
    ip2n: () => 0,
    n2ip: () => '0.0.0.0',
    v6expand: (s) => s,
    splitList: (s) => String(s || '').split(/[\s,]+/).filter(Boolean),
    icon: () => E('span'),
    store: () => null,
    svgEl: () => E('svg'),
    netLabel: (n) => n,
    loadOpt: async () => ['sqm']
  };

  const baseclass = {
    extend: (x) => x.__init__
      ? Object.assign(function (...args) { x.__init__.apply(this, args); }, { prototype: x })
      : x
  };
  const domApi = {
    content: (el, children) => {
      if (!el) return;
      el.replaceChildren();
      const add = (item) => {
        if (item == null || item === false) return;
        if (Array.isArray(item)) return item.forEach(add);
        if (item instanceof window.Node) return el.appendChild(item);
        el.appendChild(document.createTextNode(String(item)));
      };
      add(children);
    }
  };

  const modules = {};
  const L = {
    env: { cgi_base: '/cgi-bin' },
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    url: (...parts) => '/' + parts.flat().filter(Boolean).join('/'),
    toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [ v ],
    require: async (name) => {
      if (modules[name]) return modules[name];
      throw new Error(`Module not installed: ${name}`);
    }
  };

  const env = {
    baseclass,
    dom: domApi,
    rpc,
    ui,
    data,
    E,
    _: (s) => s,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    L,
    location: window.location,
    history: window.history,
    requestAnimationFrame: window.requestAnimationFrame,
    uci: {
      load: async () => undefined,
      sections: () => [],
      get: () => null
    },
    view: { extend: (x) => x }
  };

  const load = (name, extra = {}) => Function(...Object.keys(Object.assign({}, env, extra)), fs.readFileSync(path.join(resources, `${name}.js`), 'utf8'))(...Object.values(Object.assign({}, env, extra)));
  modules['cortex.vlan'] = load('cortex/vlan');
  modules['cortex.set'] = load('cortex/set');
  env.set = modules['cortex.set'];
  modules['cortex.wan'] = load('cortex/wan', { vui: {} });
  env.wan = modules['cortex.wan'];
  modules['cortex.sqm'] = load('cortex/sqm', { set: env.set, featureinstall: { reviewInstall: async () => ({ ok: false }) } });
  env.sqm = modules['cortex.sqm'];
  env.wanform = load('cortex/wanform', { set: env.set, wan: env.wan });
  modules['cortex.wanform'] = env.wanform;
  modules['cortex.ui'] = load('cortex/ui', { recognition: {}, chart: {}, fs: {} });
  env.cui = modules['cortex.ui'];
  env.chart = { line: () => E('div') };
  env.vui = {};
  env.featureinstall = { reviewInstall: async () => ({ ok: false }) };
  env.wan = Object.assign({ wans: () => [], meta: () => ({}), protoLabel: () => 'DHCP', downWhy: () => '', baseDev: (d) => d || 'wan', vid: () => null, ip: () => '' }, env.wan);
  const internet = load('view/cortex/set/internet', { set: env.set, wan: env.wan, wanform: env.wanform, chart: env.chart, vui: env.vui, featureinstall: env.featureinstall });
  const ctx = { writable: true, sqmAvailable: true, speedForWan: () => null, list() {} };
  const open = async (name) => {
    internet.openSqm.call(ctx, { '.name': name, proto: 'dhcp', device: name === 'wan' ? 'eth0' : 'eth1' });
    await tick();
  };
  return { window, document, E, ui, calls, timers, listeners, modules, internet, ctx, open, env };
}

function autoEntry(wan, overrides = {}) {
  return Object.assign({
    wan, interface: wan === 'wan' ? 'eth0' : 'eth1', instance: `ew_${wan}`, section: `ew_${wan}`,
    state: 'off', managed: true, enabled: false, external: null,
    rates: { download_kbps: 0, upload_kbps: 0 },
    options: null,
    suggested: {
      download: { lowest: '30', normal: '80', highest: '100' },
      upload: { lowest: '6', normal: '16', highest: '20' }
    },
    last_error: null, requirement: null
  }, overrides);
}

function autoStatus(entries) {
  return {
    ok: true,
    packages: { required: [ 'bash', 'fping', 'sqm-scripts', 'kmod-sched-cake' ], present: [ 'bash', 'fping', 'sqm-scripts', 'kmod-sched-cake' ], missing: [] },
    wans: entries,
    problem: null, recoverable: false, base: 'base1'
  };
}

function autoOptions() {
  return {
    download: { min: '30', base: '80', max: '100' },
    upload: { min: '6', base: '16', max: '20' }
  };
}

function fixedSqmStatus(extra = {}) {
  return Object.assign({
    ok: true,
    configured: { queues: [ { id: 'ew_wan', interface: 'eth0', enabled: true, download: '90000', upload: '20000', owned: true, drifted: false, external: false, autorate: null } ] },
    observed: { tc: true, offload: { risk: false }, queues: [ { id: 'ew_wan', live: true, traffic: true } ] },
    recoverable: false
  }, extra);
}

function inputByLabel(root, label) {
  return root.querySelector(`input[aria-label="${label}"]`);
}

function buttonByText(root, text) {
  return [ ...root.querySelectorAll('button') ].find((el) => el.textContent.trim() === text) || null;
}

test('internet.js closes the previous Smart Queues drawer, clears its timer and listener, and ignores its late answers', async () => {
  let oldPoll = null;
  let resolveOldPoll;
  const deferred = new Promise((resolve) => { resolveOldPoll = resolve; });
  const running = (dl, ul) => autoStatus([
    autoEntry('wan', { state: 'running', enabled: true, options: autoOptions(), rates: { download_kbps: dl, upload_kbps: ul } }),
    autoEntry('wan2', { state: 'running', enabled: true, options: autoOptions(), rates: { download_kbps: 50000, upload_kbps: 10000 } })
  ]);
  let statusCalls = 0;
  const h = makeHarness({
    sqmStatus: fixedSqmStatus(),
    handlers: {
      'easywrt.autorate.status': () => {
        statusCalls++;
        if (statusCalls === 1) return running(97000, 31000);
        if (statusCalls === 2) { oldPoll = true; return deferred; }
        return running(50000, 10000);
      }
    }
  });
  await h.env.wanform.load();
  await h.open('wan');
  const oldBody = h.document.querySelector('.u-pnl-body');
  const oldAuto = [ ...oldBody.children ].find((el) => /Download now/.test(el.textContent));
  assert.ok(oldAuto);
  assert.match(oldAuto.textContent, /Download now: 97 Mbit\/s/);
  assert.equal(h.timers.size, 1, 'running card starts one poll timer');
  assert.equal(h.listeners.get('visibilitychange')?.size, 1, 'open card adds one visibility listener');

  const [ pollId, poll ] = [ ...h.timers.entries() ][0];
  h.timers.delete(pollId);
  poll.fn();
  await tick(1);
  assert.equal(oldPoll, true, 'old poll is in flight');

  await h.open('wan2');
  assert.equal(h.timers.size, 1, 'only the new drawer has a poll timer');
  assert.equal(h.listeners.get('visibilitychange')?.size, 1, 'only the new drawer has a visibility listener');
  assert.equal([ ...h.timers.values() ][0].ms, 3000);
  assert.match(h.document.querySelector('.u-pnl-body').textContent, /Download now: 50 Mbit\/s/);

  resolveOldPoll(running(120000, 35000));
  await tick();
  assert.match(oldAuto.textContent, /Download now: 97 Mbit\/s/, 'late answer does not change the old card');
  assert.match(h.document.querySelector('.u-pnl-body').textContent, /Download now: 50 Mbit\/s/);
  assert.equal(h.timers.size, 1, 'late answer does not restart the old timer');
  assert.equal(h.listeners.get('visibilitychange')?.size, 1);
});

test('unsaved Smart Queues rate edits survive an Automatic speed change through internet.js', async () => {
  let applied = false;
  const off = autoStatus([ autoEntry('wan') ]);
  const running = autoStatus([ autoEntry('wan', {
    state: 'running', enabled: true, options: autoOptions(), rates: { download_kbps: 80000, upload_kbps: 16000 }
  }) ]);
  const h = makeHarness({
    sqmStatus: fixedSqmStatus(),
    handlers: {
      'easywrt.autorate.status': () => applied ? running : off,
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1',
        after: {
          download_min: '30000', download_base: '80000', download_max: '100000',
          upload_min: '6000', upload_base: '16000', upload_max: '20000'
        },
        steps: [], warnings: []
      }),
      'easywrt.autorate.apply': async (action, options) => {
        applied = true;
        assert.equal(action, 'enable');
        assert.equal(options.confirm, true);
        return { ok: true, status: running };
      }
    }
  });
  await h.env.wanform.load();
  await h.open('wan');
  const body = h.document.querySelector('.u-pnl-body');
  const dl = inputByLabel(body, 'Download (Mbit/s)');
  assert.equal(dl.value, '90');
  dl.value = '77';
  dl.dispatchEvent(new h.window.Event('input', { bubbles: true }));

  const toggle = inputByLabel(body, 'Automatic speed');
  toggle.checked = true;
  toggle.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  await tick();
  const review = buttonByText(h.document.querySelector('.u-pnl-body'), 'Review and turn on');
  assert.ok(review);
  review.click();
  await tick();
  const confirm = buttonByText(h.document.querySelector('.modal'), 'Turn on');
  assert.ok(confirm);
  confirm.click();
  await tick(10);

  assert.equal(applied, true);
  const after = h.document.querySelector('.u-pnl-body');
  assert.match(after.textContent, /Running/);
  assert.equal(inputByLabel(after, 'Download (Mbit/s)').value, '77', 'unsaved download edit survives rebuild');
});

test('a review answer that arrives after the drawer closes opens no dialog', async () => {
  let resolveReview;
  const review = new Promise((resolve) => { resolveReview = resolve; });
  const off = autoStatus([ autoEntry('wan') ]);
  const h = makeHarness({
    sqmStatus: fixedSqmStatus(),
    handlers: {
      'easywrt.autorate.status': async () => off,
      'easywrt.autorate.review': () => review
    }
  });
  await h.env.wanform.load();
  await h.open('wan');
  let body = h.document.querySelector('.u-pnl-body');
  const toggle = inputByLabel(body, 'Automatic speed');
  toggle.checked = true;
  toggle.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  await tick();
  buttonByText(h.document.querySelector('.u-pnl-body'), 'Review and turn on').click();
  await tick(1);

  h.document.querySelector('.u-pnl-x').click();
  assert.equal(h.document.querySelector('.u-pnl').getAttribute('aria-hidden'), 'true');

  resolveReview({
    ok: true, can_apply: true, action: 'enable', base: 'base1',
    after: {
      download_min: '30000', download_base: '80000', download_max: '100000',
      upload_min: '6000', upload_base: '16000', upload_max: '20000'
    },
    steps: [], warnings: []
  });
  await tick();
  assert.equal(h.calls.modals.length, 0, 'late review answer opens no dialog');
});

test('read-only user sees View, opens the drawer without change controls, and live speeds update', async () => {
  const status = (dl, ul) => autoStatus([ autoEntry('wan', {
    state: 'running', enabled: true, options: autoOptions(), rates: { download_kbps: dl, upload_kbps: ul }
  }) ]);
  let calls = 0;
  const h = makeHarness({
    sqmStatus: fixedSqmStatus(),
    handlers: {
      'easywrt.autorate.status': async () => { calls++; return calls === 1 ? status(97000, 31000) : status(42000, 12000); }
    }
  });
  h.env.wanform.portLabel = (d) => d;
  await h.env.wanform.load();
  const s = { '.name': 'wan', proto: 'dhcp', device: 'eth0' };
  Object.assign(h.ctx, {
    openSqm: h.internet.openSqm,
    writable: false, sqmAvailable: true,
    wans: () => [ s ],
    live: { wan: { up: true } },
    isUplink: () => true,
    ispCell: () => '-', peakUtil: () => '-',
    root: h.E('div'),
    advanced: false, speedtest: null, sched: null, latency: null, lat: null, hist: [],
    snap: { ports: [] }, wifi: null, multiwan: null, mwan: null
  });
  h.internet.list.call(h.ctx);
  await tick(4);
  const view = buttonByText(h.ctx.root, 'View');
  assert.ok(view);
  assert.equal(buttonByText(h.ctx.root, 'Edit'), null);
  view.click();
  await tick(6);
  const auto = h.document.querySelector('.u-pnl-body');
  assert.ok(auto);
  assert.match(auto.textContent, /Download now: 97 Mbit\/s/);
  const controls = [ ...auto.querySelectorAll('input,button,select') ].filter((el) => el.tagName !== 'A');
  assert.ok(controls.length > 0);
  assert.ok(controls.every((el) => el.disabled), 'read-only drawer shows state but no enabled change controls');
  assert.equal(h.listeners.get('visibilitychange')?.size, 1);
  assert.equal(h.timers.size, 1);
  const [ pollId, poll ] = [ ...h.timers.entries() ][0];
  h.timers.delete(pollId);
  poll.fn();
  await tick(4);
  assert.match(h.document.querySelector('.u-pnl-body').textContent, /Download now: 42 Mbit\/s/);
});
