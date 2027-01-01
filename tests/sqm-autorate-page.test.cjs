// NODE_PATH=.work/tests/node_modules node --test tests/sqm-autorate-page.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const tick = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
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
  window.requestAnimationFrame = (fn) => { if (typeof fn === 'function') fn(); return 0; };
  window.String.prototype.format = format;
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null && val !== false) el.setAttribute(key, val);
    }
    el.append(...[children].flat(Infinity).filter((x) => x != null && x !== false));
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
    Form.instances.push(this);
  }
  Form.instances = [];
  Form.prototype.add = function (f, label) {
    f.label = label;
    if (!f.ctl) f.ctl = E('div');
    if (!f.err) f.err = E('div');
    if (!f.row) f.row = E('div', { 'class': 'u-frow' }, [ label ? E('div', { 'class': 'u-flabel' }, [ label ]) : '', f.ctl, f.err ]);
    f.init = JSON.stringify(f.get ? f.get() : null);
    this.node.appendChild(f.row);
    this.rows.push(f);
    return f;
  };
  Form.prototype.input = function (key, label, val, o = {}) {
    const i = E('input', { 'type': o.type || 'text', 'aria-label': label, 'value': val ?? '' });
    const f = this.add({ key, ctl: i, o, get: () => i.value.trim(), set: (v) => { i.value = v ?? ''; } }, label);
    if (o.help) f.row.appendChild(E('div', { 'class': 'u-fhelp' }, [ o.help ]));
    return f;
  };
  Form.prototype.check = function (key, label, val, text, o = {}) {
    const input = E('input', { 'type': 'checkbox' });
    input.checked = !!val;
    const ctl = E('label', { 'class': 'u-fcheck u-ftoggle' }, [ E('span', {}, [ text || '' ]), input ]);
    return this.add({ key, ctl, o, get: () => input.checked }, label);
  };
  Form.prototype.text = function (label, node, o = {}) { return this.add({ ctl: node, o }, label); };
  Form.prototype.values = function () {
    const v = {};
    this.rows.forEach((f) => { if (f.key && f.get) v[f.key] = f.get(); });
    return v;
  };
  Form.prototype.validate = function () {
    const v = this.values();
    let ok = true;
    this.rows.forEach((f) => {
      const msg = f.o?.validate ? f.o.validate(v[f.key], v) : null;
      if (f.err) f.err.textContent = msg || '';
      if (msg) ok = false;
    });
    return ok;
  };
  Form.prototype.refresh = function () {};
  Form.prototype.changed = function () {};
  Form.prototype.dirty = function () {
    return this.rows.some((f) => f.key && f.get && JSON.stringify(f.get()) != f.init);
  };
  return Form;
}

function makeSet(E) {
  const Form = fakeForm(E);
  const set = {
    Form,
    forms: Form.instances,
    loadOpt: async () => [],
    box(title, icon, body) {
      return E('section', { 'class': 'u-sbox' }, [
        E('div', { 'class': 'u-sbox-h' }, [ E('span', {}, [ title ]) ]),
        E('div', { 'class': 'u-sbox-b' }, [].concat(body))
      ]);
    }
  };
  return set;
}

function autoOptions(dl = {}, ul = {}) {
  return {
    download: { min: dl.min ?? '30', base: dl.base ?? '80', max: dl.max ?? '100' },
    upload: { min: ul.min ?? '6', base: ul.base ?? '16', max: ul.max ?? '20' }
  };
}

function autoSuggested(dl = {}, ul = {}) {
  return {
    download: { lowest: dl.lowest ?? '30', normal: dl.normal ?? '80', highest: dl.highest ?? '100' },
    upload: { lowest: ul.lowest ?? '6', normal: ul.normal ?? '16', highest: ul.highest ?? '20' }
  };
}

function autoAfter(o) {
  return {
    download_min: String(Math.round(Number(o.download_min) * 1000)),
    download_base: String(Math.round(Number(o.download_base) * 1000)),
    download_max: String(Math.round(Number(o.download_max) * 1000)),
    upload_min: String(Math.round(Number(o.upload_min) * 1000)),
    upload_base: String(Math.round(Number(o.upload_base) * 1000)),
    upload_max: String(Math.round(Number(o.upload_max) * 1000))
  };
}

function autoStatus(entryOverrides = {}, extra = {}) {
  const entry = Object.assign({
    wan: 'wan', interface: 'eth0', instance: 'ew_wan', section: 'ew_wan',
    state: 'off', managed: true, enabled: false, external: null,
    rates: { download_kbps: 0, upload_kbps: 0 },
    options: null,
    suggested: autoSuggested(),
    last_error: null, requirement: null
  }, entryOverrides);
  return Object.assign({
    ok: true,
    packages: { required: [ 'bash', 'fping', 'sqm-scripts', 'kmod-sched-cake' ], present: [ 'sqm-scripts' ], missing: [] },
    wans: [ entry ],
    problem: null, recoverable: false, base: 'base1'
  }, extra);
}

function findAll(node, pred, out = []) {
  if (!node) return out;
  const list = Array.isArray(node) ? node : [ node ];
  for (const n of list) {
    if (n && n.nodeType === 1 && pred(n)) out.push(n);
    if (n && n.childNodes) for (const c of n.childNodes) findAll(c, pred, out);
  }
  return out;
}

function buttonByText(root, text) {
  return findAll(root, (el) => el.tagName === 'BUTTON' && el.textContent.trim() === text)[0] || null;
}

function inputByLabel(root, label) {
  return root.querySelector(`input[aria-label="${label}"]`);
}

function makeContext({ status, handlers = {}, featureOk = true } = {}) {
  const { window, document, E } = makeDom();
  const calls = { rpc: [], modal: null, install: [], titles: [] };
  let modalNode = null;
  const state = { status };
  const timers = new Map();
  let nextTimer = 1;
  window.setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  window.clearTimeout = (id) => { timers.delete(id); };
  const set = makeSet(E);
  const uci = {
    sections: () => [],
    get: () => null
  };
  const data = { icon: () => E('span'), splitList: () => [] };
  const ui = {
    showModal(title, content) {
      calls.titles.push(title);
      calls.modal = { title, content: [].concat(content) };
      modalNode = E('div', { 'class': 'modal' }, calls.modal.content);
      document.body.appendChild(modalNode);
    },
    hideModal() { calls.modal = null; if (modalNode) { modalNode.remove(); modalNode = null; } }
  };
  const featureinstall = {
    reviewInstall(feature, label) { calls.install.push([ feature, label ]); return Promise.resolve({ ok: featureOk }); }
  };
  const rpc = {
    declare(o) {
      return async (...args) => {
        calls.rpc.push([ o.object, o.method, ...args ]);
        const key = `${o.object}.${o.method}`;
        if (handlers[key]) return handlers[key](...args);
        if (key === 'easywrt.autorate.status') return state.status;
        return null;
      };
    }
  };
  const env = {
    baseclass: { extend: (o) => o },
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter((x) => x != null && x !== false)) },
    uci, set, data, ui, rpc, featureinstall,
    E, _: (s) => s, window, document,
    L: { url: (s) => '/' + s, resolveDefault: (p, f) => Promise.resolve(p).catch(() => f), toArray: (v) => v ?? [] },
    cui: { icon: () => E('span') }
  };
  const mod = loadModule('cortex/sqm.js', env);
  const s = { '.name': 'wan', proto: 'dhcp', device: 'eth0' };
  const open = (readonly = false) => {
    const form = mod.direct(s, 'wan', null, readonly);
    return { form, auto: form.autoNode };
  };
  const refresh = async (n = 4) => { await tick(n); };
  return { mod, s, open, refresh, calls, timers, window, document, state, E, ui, set };
}

test('Automatic speed off state explains the feature and says what to do first when Smart Queues is off', async () => {
  const ctx = makeContext({ status: autoStatus({ requirement: 'Turn on Smart Queues for this connection with CAKE first.' }) });
  const { auto } = ctx.open();
  await ctx.refresh();
  const text = auto.textContent;
  assert.match(text, /Automatic speed/);
  assert.match(text, /Follows your line when its speed changes/);
  assert.match(text, /Turn on Smart Queues for this connection with CAKE first\./);
  const toggle = auto.querySelector('input[type="checkbox"]');
  assert.ok(toggle);
  assert.equal(toggle.checked, false);
  assert.equal(toggle.disabled, true);
});

test('turning Automatic speed on prefills suggested rates, explains pings and idle speed, and applies after review', async () => {
  let applied = false;
  const running = autoStatus({
    state: 'running', enabled: true, options: autoOptions(),
    rates: { download_kbps: 97000, upload_kbps: 31000 }
  });
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options),
        steps: [ 'Save Automatic speed for wan on eth0' ], warnings: []
      }),
      'easywrt.autorate.apply': async (action, options) => {
        applied = true;
        assert.equal(action, 'enable');
        assert.equal(options.confirm, true);
        assert.equal(options.base, 'base1');
        return { ok: true, status: running };
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  let toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  const text = auto.textContent;
  assert.match(text, /about 20 small pings a second/);
  assert.match(text, /Used when the line is idle\./);
  assert.match(text, /Never goes below this speed\./);
  assert.match(text, /Never goes above this speed\./);
  assert.equal(inputByLabel(auto, 'Lowest download (Mbit/s)').value, '30');
  assert.equal(inputByLabel(auto, 'Normal download (Mbit/s)').value, '80');
  assert.equal(inputByLabel(auto, 'Highest download (Mbit/s)').value, '100');
  assert.equal(inputByLabel(auto, 'Lowest upload (Mbit/s)').value, '6');
  assert.equal(inputByLabel(auto, 'Normal upload (Mbit/s)').value, '16');
  assert.equal(inputByLabel(auto, 'Highest upload (Mbit/s)').value, '20');
  const review = buttonByText(auto, 'Review and turn on');
  assert.ok(review);
  review.click();
  await ctx.refresh();
  assert.ok(ctx.calls.modal);
  assert.match(ctx.calls.modal.content.map((n) => n.textContent).join(' '), /Download: 30 to 100 Mbit\/s, normal 80\. Upload: 6 to 20 Mbit\/s, normal 16\./);
  const confirm = buttonByText(ctx.calls.modal.content, 'Turn on');
  assert.ok(confirm);
  confirm.click();
  await ctx.refresh();
  assert.equal(applied, true);
  assert.match(auto.textContent, /Running/);
  assert.match(auto.textContent, /Download now: 97 Mbit\/s/);
});

test('kept settings from a removed add-on prefill the previous limits when turning on again', async () => {
  const ctx = makeContext({
    status: autoStatus({
      kept: true,
      options: autoOptions({ min: '25', base: '90', max: '110' }, { min: '5', base: '18', max: '22' })
    })
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  assert.equal(inputByLabel(auto, 'Lowest download (Mbit/s)').value, '25');
  assert.equal(inputByLabel(auto, 'Normal download (Mbit/s)').value, '90');
  assert.equal(inputByLabel(auto, 'Highest download (Mbit/s)').value, '110');
  assert.equal(inputByLabel(auto, 'Lowest upload (Mbit/s)').value, '5');
  assert.equal(inputByLabel(auto, 'Normal upload (Mbit/s)').value, '18');
  assert.equal(inputByLabel(auto, 'Highest upload (Mbit/s)').value, '22');
  assert.match(auto.textContent, /saved Automatic speed limits/);
  assert.doesNotMatch(auto.textContent, /Filled in from your fixed speeds/);
});

test('missing packages show an install action and continue to the rate form after install', async () => {
  const missing = autoStatus({}, { packages: { required: [ 'bash', 'fping', 'sqm-scripts', 'kmod-sched-cake' ], present: [ 'sqm-scripts' ], missing: [ 'bash', 'fping' ] } });
  const ready = autoStatus();
  let installed = false;
  const ctx = makeContext({
    status: missing,
    handlers: {
      'easywrt.autorate.status': async () => installed ? ready : missing
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  let toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  assert.match(auto.textContent, /needs 2 small packages: bash and fping/);
  assert.match(auto.textContent, /official OpenWrt feed/);
  const install = buttonByText(auto, 'Install and continue');
  assert.ok(install);
  installed = true;
  install.click();
  await ctx.refresh(6);
  assert.deepEqual(ctx.calls.install[0], [ 'autorate', 'Automatic speed' ]);
  assert.ok(inputByLabel(auto, 'Lowest download (Mbit/s)'));
  assert.equal(inputByLabel(auto, 'Lowest download (Mbit/s)').value, '30');
  assert.equal(buttonByText(auto, 'Review and turn on') !== null, true);
});

test('running state shows live speeds, polls no faster than 3 seconds only while visible and open, and can be turned off', async () => {
  const running = autoStatus({
    state: 'running', enabled: true, options: autoOptions(),
    rates: { download_kbps: 97000, upload_kbps: 31000 }
  });
  let stopped = false;
  let applied = false;
  const ctx = makeContext({
    status: running,
    handlers: {
      'easywrt.autorate.status': async () => stopped ? autoStatus() : running,
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: []
      }),
      'easywrt.autorate.disable': async (options) => {
        applied = true;
        assert.equal(options.confirm, true);
        assert.equal(options.base, 'base1');
        return { ok: true, status: autoStatus() };
      }
    }
  });
  const { form, auto } = ctx.open();
  await ctx.refresh();
  assert.match(auto.textContent, /Running/);
  assert.match(auto.textContent, /Download now: 97 Mbit\/s/);
  assert.match(auto.textContent, /Upload now: 31 Mbit\/s/);
  assert.match(auto.textContent, /Limits: 30 to 100 Mbit\/s down · 6 to 20 Mbit\/s up/);
  assert.equal(ctx.timers.size, 1);
  const first = [ ...ctx.timers.values() ][0];
  assert.ok(first.ms >= 3000);

  Object.defineProperty(ctx.document, 'visibilityState', { value: 'hidden', configurable: true });
  ctx.document.dispatchEvent(new ctx.window.Event('visibilitychange'));
  assert.equal(ctx.timers.size, 0);

  Object.defineProperty(ctx.document, 'visibilityState', { value: 'visible', configurable: true });
  ctx.document.dispatchEvent(new ctx.window.Event('visibilitychange'));
  assert.equal(ctx.timers.size, 1);

  running.wans[0].rates = { download_kbps: 120000, upload_kbps: 35000 };
  const [ pollId, poll ] = [ ...ctx.timers.entries() ][0];
  ctx.timers.delete(pollId);
  poll.fn();
  await ctx.refresh(6);
  assert.match(auto.textContent, /Download now: 120 Mbit\/s/);
  assert.match(auto.textContent, /Upload now: 35 Mbit\/s/);
  assert.equal(ctx.timers.size, 1);
  assert.ok([ ...ctx.timers.values() ][0].ms >= 3000);

  stopped = true;
  buttonByText(auto, 'Turn off').click();
  await ctx.refresh();
  const confirm = buttonByText(ctx.calls.modal.content, 'Turn off');
  assert.ok(confirm);
  confirm.click();
  await ctx.refresh(6);
  assert.equal(applied, true);
  assert.match(auto.textContent, /Follows your line when its speed changes/);
  form.stopAutorate();
  assert.equal(ctx.timers.size, 0);
});

test('running Change limits edits current limits and reviews an update', async () => {
  const running = autoStatus({
    state: 'running', enabled: true,
    options: autoOptions({ min: '25', base: '90', max: '110' }, { min: '5', base: '18', max: '22' }),
    rates: { download_kbps: 90000, upload_kbps: 18000 }
  });
  let reviewArgs = null;
  const ctx = makeContext({
    status: running,
    handlers: {
      'easywrt.autorate.review': async (action, options) => {
        reviewArgs = [ action, options ];
        return { ok: false, can_apply: false, blockers: [ 'Download speeds must be in order from lowest to highest.' ] };
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  buttonByText(auto, 'Change limits').click();
  await ctx.refresh(1);
  assert.equal(inputByLabel(auto, 'Lowest download (Mbit/s)').value, '25');
  assert.equal(inputByLabel(auto, 'Normal download (Mbit/s)').value, '90');
  assert.equal(inputByLabel(auto, 'Highest download (Mbit/s)').value, '110');
  buttonByText(auto, 'Review and save changes').click();
  await ctx.refresh(2);
  assert.deepEqual(reviewArgs[0], 'update');
  assert.equal(reviewArgs[1].download_min, '25');
  assert.match(auto.textContent, /Download speeds must be in order/);
  assert.equal(ctx.calls.modal, null);
});

test('stopped state says why and offers Try again and Turn off', async () => {
  const stopped = autoStatus({
    state: 'stopped', enabled: true,
    options: autoOptions(),
    rates: { download_kbps: 324000, upload_kbps: 30800 },
    last_error: 'ping check failed five times'
  });
  let reviewArgs = null;
  let disabled = false;
  const ctx = makeContext({
    status: stopped,
    handlers: {
      'easywrt.autorate.review': async (action, options) => {
        reviewArgs = [ action, options ];
        if (action === 'disable') return { ok: true, can_apply: true, action, options, base: 'base1', steps: [], warnings: [] };
        return { ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: [] };
      },
      'easywrt.autorate.disable': async (options) => {
        disabled = true;
        assert.equal(options.confirm, true);
        return { ok: true, status: autoStatus() };
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const text = auto.textContent;
  assert.match(text, /Stopped/);
  assert.match(text, /stopped after repeated failures/);
  assert.match(text, /324 \/ 30\.8 Mbit\/s/);
  assert.doesNotMatch(text, /Last error: ping check failed five times/);
  assert.ok(buttonByText(auto, 'Try again'));
  assert.ok(buttonByText(auto, 'Turn off'));
  buttonByText(auto, 'Try again').click();
  await ctx.refresh(2);
  assert.deepEqual(reviewArgs[0], 'update');
  assert.equal(reviewArgs[1].download_base, '80');
  assert.ok(ctx.calls.modal);
  ctx.ui.hideModal();
  reviewArgs = null;
  buttonByText(auto, 'Turn off').click();
  await ctx.refresh(2);
  assert.equal(reviewArgs[0], 'disable');
  const confirm = buttonByText(ctx.calls.modal.content, 'Turn off');
  assert.ok(confirm);
  confirm.click();
  await ctx.refresh(6);
  assert.equal(disabled, true);
  assert.match(auto.textContent, /Follows your line when its speed changes/);
});

test('refused input is shown on the page without calling review', async () => {
  let reviewCalls = 0;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.review': async () => { reviewCalls++; return null; }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);

  inputByLabel(auto, 'Lowest download (Mbit/s)').value = '0';
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(1);
  assert.match(auto.textContent, /Enter a speed from 1 to 10000 Mbit\/s\./);
  assert.equal(reviewCalls, 0);

  inputByLabel(auto, 'Lowest download (Mbit/s)').value = '90';
  inputByLabel(auto, 'Normal download (Mbit/s)').value = '80';
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(1);
  assert.match(auto.textContent, /Download speeds must be in order from lowest to highest\./);
  assert.equal(reviewCalls, 0);

  inputByLabel(auto, 'Lowest download (Mbit/s)').value = '30';
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(2);
  assert.equal(reviewCalls, 1);
  assert.equal(ctx.calls.modal, null);
});

test('read-only users see Automatic speed state and cannot change it', async () => {
  const off = makeContext({ status: autoStatus({ requirement: 'Turn on Smart Queues for this connection with CAKE first.' }) });
  const offView = off.open(true);
  await off.refresh();
  const offToggle = offView.auto.querySelector('input[type="checkbox"]');
  assert.equal(offToggle.disabled, true);
  assert.match(offView.auto.textContent, /Turn on Smart Queues/);

  const running = makeContext({
    status: autoStatus({
      state: 'running', enabled: true, options: autoOptions(),
      rates: { download_kbps: 97000, upload_kbps: 31000 }
    })
  });
  const runView = running.open(true);
  await running.refresh();
  assert.match(runView.auto.textContent, /Running/);
  const buttons = findAll(runView.auto, (el) => el.tagName === 'BUTTON');
  assert.ok(buttons.length >= 2);
  assert.equal(buttons.every((b) => b.disabled), true);
  assert.equal(running.timers.size, 1);
});


test('stopped state shows a specific last error but hides the generic ping failure', async () => {
  const specific = makeContext({
    status: autoStatus({
      state: 'stopped', enabled: true, options: autoOptions(),
      rates: { download_kbps: 324000, upload_kbps: 30800 },
      last_error: "ping: bad address 'dns.example'"
    })
  });
  const view = specific.open();
  await specific.refresh();
  assert.match(view.auto.textContent, /Stopped/);
  assert.match(view.auto.textContent, /Last error: ping: bad address 'dns\.example'/);
});

test('read-only polling still updates live speeds', async () => {
  const running = autoStatus({
    state: 'running', enabled: true, options: autoOptions(),
    rates: { download_kbps: 97000, upload_kbps: 31000 }
  });
  const ctx = makeContext({ status: running });
  const { auto } = ctx.open(true);
  await ctx.refresh();
  assert.equal(ctx.timers.size, 1);
  running.wans[0].rates = { download_kbps: 120000, upload_kbps: 35000 };
  const [ id, poll ] = [ ...ctx.timers.entries() ][0];
  ctx.timers.delete(id);
  poll.fn();
  await ctx.refresh(6);
  assert.match(auto.textContent, /Download now: 120 Mbit\/s/);
  assert.match(auto.textContent, /Upload now: 35 Mbit\/s/);
  assert.equal(ctx.timers.size, 1);
  assert.ok([ ...ctx.timers.values() ][0].ms >= 3000);
});

test('managed Smart Queues field points to Automatic speed instead of fixed rates', () => {
  const ctx = makeContext({ status: autoStatus() });
  const seen = [];
  const f = { text(label, node) { seen.push([ label, node.textContent ]); } };
  ctx.mod.status = { ok: true };
  ctx.mod.fields(f, { autorate: { managed: true } }, null, { direct: true, n: 'wan', s: ctx.s });
  assert.deepEqual(seen, [[ 'Smart Queues', 'Speeds are set by Automatic speed below.' ]]);
  seen.length = 0;
  ctx.mod.fields(f, { autorate: { managed: true } }, null, { direct: false, n: 'wan', s: ctx.s });
  assert.deepEqual(seen, [[ 'Smart Queues', 'Speeds are set by Automatic speed.' ]]);
});

test('exact suggested and saved option fields are used', async () => {
  const suggested = autoStatus();
  suggested.wans[0].suggested = {
    download: { lowest: '11.111', normal: '22.222', highest: '33.333' },
    upload: { lowest: '4.444', normal: '5.555', highest: '6.666' }
  };
  const ctx = makeContext({ status: suggested });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  assert.equal(inputByLabel(auto, 'Lowest download (Mbit/s)').value, '11.111');
  assert.equal(inputByLabel(auto, 'Normal download (Mbit/s)').value, '22.222');
  assert.equal(inputByLabel(auto, 'Highest download (Mbit/s)').value, '33.333');
  assert.equal(inputByLabel(auto, 'Lowest upload (Mbit/s)').value, '4.444');
  assert.equal(inputByLabel(auto, 'Normal upload (Mbit/s)').value, '5.555');
  assert.equal(inputByLabel(auto, 'Highest upload (Mbit/s)').value, '6.666');
  for (const label of [ 'Lowest download (Mbit/s)', 'Normal download (Mbit/s)', 'Highest download (Mbit/s)', 'Lowest upload (Mbit/s)', 'Normal upload (Mbit/s)', 'Highest upload (Mbit/s)' ])
    assert.equal(inputByLabel(auto, label).type, 'number', label);

  const saved = makeContext({
    status: autoStatus({
      state: 'running', enabled: true,
      options: autoOptions({ min: '12.345', base: '23.456', max: '34.567' }, { min: '4.567', base: '5.678', max: '6.789' }),
      rates: { download_kbps: 20000, upload_kbps: 5000 }
    })
  });
  const savedView = saved.open();
  await saved.refresh();
  buttonByText(savedView.auto, 'Change limits').click();
  await saved.refresh(1);
  assert.equal(inputByLabel(savedView.auto, 'Lowest download (Mbit/s)').value, '12.345');
  assert.equal(inputByLabel(savedView.auto, 'Normal download (Mbit/s)').value, '23.456');
  assert.equal(inputByLabel(savedView.auto, 'Highest download (Mbit/s)').value, '34.567');
  assert.equal(inputByLabel(savedView.auto, 'Lowest upload (Mbit/s)').value, '4.567');
  assert.equal(inputByLabel(savedView.auto, 'Normal upload (Mbit/s)').value, '5.678');
  assert.equal(inputByLabel(savedView.auto, 'Highest upload (Mbit/s)').value, '6.789');
  assert.equal(savedView.auto.querySelector('input[type="checkbox"]'), null);
});

test('limit inputs round raw suggested values and rounding alone keeps the form clean', async () => {
  const raw = autoStatus();
  raw.wans[0].suggested = autoSuggested({ lowest: '5.400000095367432', normal: '14.400000095367432', highest: '60.0000001' }, { lowest: '1.2000000476837158', normal: '3.6000001430511475', highest: '9.9999999' });
  const ctx = makeContext({ status: raw });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  assert.equal(inputByLabel(auto, 'Lowest download (Mbit/s)').value, '5.4');
  assert.equal(inputByLabel(auto, 'Normal download (Mbit/s)').value, '14.4');
  assert.equal(inputByLabel(auto, 'Highest download (Mbit/s)').value, '60');
  assert.equal(inputByLabel(auto, 'Lowest upload (Mbit/s)').value, '1.2');
  assert.equal(inputByLabel(auto, 'Normal upload (Mbit/s)').value, '3.6');
  assert.equal(inputByLabel(auto, 'Highest upload (Mbit/s)').value, '10');
  const form = ctx.set.forms.find((f) => f.rows.some((r) => r.key === 'download_min'));
  assert.ok(form);
  assert.equal(form.dirty(), false);
  inputByLabel(auto, 'Lowest download (Mbit/s)').value = '5.5';
  assert.equal(form.dirty(), true);
});

test('a missing package while Automatic speed is on shows Install and continue with Turn off', async () => {
  for (const state of [ 'running', 'stopped' ]) {
    const missing = autoStatus({ state, enabled: true, options: autoOptions(), rates: { download_kbps: 97000, upload_kbps: 31000 } }, {
      packages: { required: [ 'bash', 'fping', 'sqm-scripts', 'kmod-sched-cake' ], present: [ 'bash', 'sqm-scripts', 'kmod-sched-cake' ], missing: [ 'fping' ] }
    });
    const ctx = makeContext({ status: missing });
    const { auto } = ctx.open();
    await ctx.refresh();
    assert.match(auto.textContent, /needs 1 small package: fping\./);
    assert.ok(buttonByText(auto, 'Install and continue'), state);
    assert.ok(buttonByText(auto, 'Turn off'), state);
    assert.equal(buttonByText(auto, 'Install missing packages'), null, state);
  }
});

test('one missing package uses singular wording', async () => {
  const missing = autoStatus({}, { packages: { required: [ 'bash', 'fping', 'sqm-scripts', 'kmod-sched-cake' ], present: [ 'bash', 'sqm-scripts', 'kmod-sched-cake' ], missing: [ 'fping' ] } });
  const ctx = makeContext({ status: missing });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  assert.match(auto.textContent, /needs 1 small package: fping\./);
});

test('packages installed but status still failing offers Retry without losing the state', async () => {
  const missing = autoStatus({}, { packages: { required: [ 'bash', 'fping', 'sqm-scripts', 'kmod-sched-cake' ], present: [ 'sqm-scripts' ], missing: [ 'bash', 'fping' ] } });
  let installed = false, ready = false;
  const ctx = makeContext({
    status: missing,
    handlers: {
      'easywrt.autorate.status': async () => ready ? autoStatus() : (installed ? {} : missing)
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  installed = true;
  buttonByText(auto, 'Install and continue').click();
  await ctx.refresh(3);
  for (let i = 0; i < 6 && ctx.timers.size; i++) {
    const [ id, timer ] = [ ...ctx.timers.entries() ][0];
    ctx.timers.delete(id);
    timer.fn();
    await ctx.refresh(2);
  }
  assert.match(auto.textContent, /The packages are installed\. Retry to check again\./);
  const retry = buttonByText(auto, 'Retry');
  assert.ok(retry);
  ready = true;
  retry.click();
  await ctx.refresh(6);
  assert.ok(inputByLabel(auto, 'Lowest download (Mbit/s)'));
});

test('a needed package removed while running still offers Install and continue', async () => {
  const missing = autoStatus({
    state: 'running', enabled: true, options: autoOptions(),
    rates: { download_kbps: 97000, upload_kbps: 31000 }
  }, { packages: { required: [ 'bash', 'fping', 'sqm-scripts', 'kmod-sched-cake' ], present: [ 'bash', 'sqm-scripts', 'kmod-sched-cake' ], missing: [ 'fping' ] } });
  const ready = autoStatus({
    state: 'running', enabled: true, options: autoOptions(),
    rates: { download_kbps: 97000, upload_kbps: 31000 }
  });
  let installed = false;
  const ctx = makeContext({
    status: missing,
    handlers: {
      'easywrt.autorate.status': async () => installed ? ready : missing
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  assert.match(auto.textContent, /needs 1 small package: fping\./);
  assert.ok(buttonByText(auto, 'Turn off'));
  const install = buttonByText(auto, 'Install and continue');
  assert.ok(install);
  installed = true;
  install.click();
  await ctx.refresh(6);
  assert.deepEqual(ctx.calls.install[0], [ 'autorate', 'Automatic speed' ]);
  assert.doesNotMatch(auto.textContent, /needs 1 small package/);
  assert.match(auto.textContent, /Running/);
});

test('cancel and Escape clean up the review busy guard and restore the button', async () => {
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: []
      })
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  const review = buttonByText(auto, 'Review and turn on');
  review.click();
  await ctx.refresh(2);
  assert.ok(ctx.calls.modal);
  const cancel = buttonByText(ctx.calls.modal.content, 'Cancel');
  assert.ok(cancel);
  assert.equal(ctx.document.activeElement, cancel);
  ctx.document.dispatchEvent(new ctx.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await ctx.refresh(1);
  assert.equal(ctx.calls.modal, null);
  assert.equal(review.disabled, false);

  review.click();
  await ctx.refresh(2);
  assert.ok(ctx.calls.modal);
  buttonByText(ctx.calls.modal.content, 'Cancel').click();
  await ctx.refresh(1);
  assert.equal(review.disabled, false);
  review.click();
  await ctx.refresh(2);
  assert.ok(ctx.calls.modal);
});

test('double-clicking confirm applies only once', async () => {
  let resolveApply;
  let applyCalls = 0;
  const running = autoStatus({ state: 'running', enabled: true, options: autoOptions(), rates: { download_kbps: 97000, upload_kbps: 31000 } });
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: []
      }),
      'easywrt.autorate.apply': async () => {
        applyCalls++;
        return new Promise((resolve) => { resolveApply = resolve; });
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(2);
  const confirm = buttonByText(ctx.calls.modal.content, 'Turn on');
  confirm.click();
  confirm.click();
  assert.equal(applyCalls, 1);
  resolveApply({ ok: true, status: running });
  await ctx.refresh(6);
  assert.match(auto.textContent, /Running/);
});

test('partial apply failure keeps its error text and re-reads status', async () => {
  const running = autoStatus({ state: 'running', enabled: true, options: autoOptions(), rates: { download_kbps: 97000, upload_kbps: 31000 } });
  let applied = false;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.status': async () => applied ? running : autoStatus(),
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: []
      }),
      'easywrt.autorate.apply': async () => {
        applied = true;
        return { ok: false, blockers: [ 'Could not restart the service.' ] };
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(2);
  buttonByText(ctx.calls.modal.content, 'Turn on').click();
  await ctx.refresh(6);
  assert.match(auto.textContent, /Could not restart the service\./);
  assert.match(auto.textContent, /Running/);
});

test('rejected apply and disable re-read status and keep the error', async () => {
  const running = autoStatus({ state: 'running', enabled: true, options: autoOptions(), rates: { download_kbps: 97000, upload_kbps: 31000 } });
  let applied = false;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.status': async () => applied ? running : autoStatus(),
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: []
      }),
      'easywrt.autorate.apply': async () => {
        applied = true;
        throw new Error('The request timed out.');
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(2);
  buttonByText(ctx.calls.modal.content, 'Turn on').click();
  await ctx.refresh(6);
  assert.match(auto.textContent, /The request timed out\./);
  assert.match(auto.textContent, /Running/);

  let off = false;
  const disableCtx = makeContext({
    status: running,
    handlers: {
      'easywrt.autorate.status': async () => off ? autoStatus() : running,
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', steps: [], warnings: []
      }),
      'easywrt.autorate.disable': async () => {
        off = true;
        throw new Error('The router did not answer.');
      }
    }
  });
  const view = disableCtx.open();
  await disableCtx.refresh();
  buttonByText(view.auto, 'Turn off').click();
  await disableCtx.refresh(2);
  buttonByText(disableCtx.calls.modal.content, 'Turn off').click();
  await disableCtx.refresh(6);
  assert.match(view.auto.textContent, /The router did not answer\./);
  assert.match(view.auto.textContent, /Follows your line when its speed changes/);
});

test('apply and disable follow a background job until the new state is settled', async () => {
  const running = autoStatus({ state: 'running', enabled: true, options: autoOptions(), rates: { download_kbps: 97000, upload_kbps: 31000 } });
  const job = { id: 'j0', op: 'autorate-apply', wan: 'wan', action: 'enable', state: 'running', done: false, ok: null };
  let statusCalls = 0, phase = 'off';
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.status': async () => {
        if (phase === 'off') return autoStatus();
        statusCalls++;
        if (statusCalls === 1) return autoStatus({}, { busy: true, job });
        return Object.assign({}, running, { job: { ...job, state: 'done', done: true, ok: true } });
      },
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: []
      }),
      'easywrt.autorate.apply': async () => { phase = 'apply'; return { ok: true, pending: true, job }; }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(2);
  buttonByText(ctx.calls.modal.content, 'Turn on').click();
  await ctx.refresh(3);
  assert.match(auto.textContent, /Applying/);
  for (let i = 0; i < 4 && ctx.timers.size; i++) {
    const [ id, timer ] = [ ...ctx.timers.entries() ][0];
    ctx.timers.delete(id);
    timer.fn();
    await ctx.refresh(4);
  }
  assert.match(auto.textContent, /Running/);
});

test('a refused review keeps the review error visible on the page', async () => {
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.review': async () => ({ ok: false, can_apply: false, blockers: [ 'The router is busy.' ] })
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(3);
  assert.match(auto.textContent, /The router is busy\./);
});

test('a null review response shows a fallback error', async () => {
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.review': async () => null
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(3);
  assert.match(auto.textContent, /The change could not be reviewed\./);
});

test('a background apply job shows busy controls and follows status until it settles', async () => {
  const running = autoStatus({
    state: 'running', enabled: true, options: autoOptions(),
    rates: { download_kbps: 97000, upload_kbps: 31000 }
  });
  const job = { id: 'j1', op: 'autorate', wan: 'wan', action: 'enable', state: 'running', done: false, ok: null };
  let applied = false, callsAfterApply = 0;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: []
      }),
      'easywrt.autorate.apply': async () => { applied = true; return { ok: true, pending: true, job }; },
      'easywrt.autorate.status': async () => {
        if (!applied) return autoStatus();
        callsAfterApply++;
        if (callsAfterApply === 1) return autoStatus({}, { busy: true, job });
        if (callsAfterApply === 2) return autoStatus({}, { busy: false, job: { ...job, state: 'done', done: true, ok: true } });
        return running;
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(2);
  buttonByText(ctx.calls.modal.content, 'Turn on').click();
  await ctx.refresh(4);
  assert.match(auto.textContent, /Applying/);
  assert.equal([...auto.querySelectorAll('button,input,select')].every((el) => el.disabled), true);
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer);
  ctx.timers.delete(timer[0]);
  timer[1].fn();
  await ctx.refresh(6);
  assert.match(auto.textContent, /Running/);
  assert.match(auto.textContent, /Download now: 97 Mbit\/s/);
});

test('a failed background job shows its blockers and refreshes the card state', async () => {
  const job = { id: 'j2', op: 'autorate', wan: 'wan', action: 'enable', state: 'running', done: false, ok: null };
  let applied = false, callsAfterApply = 0;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: []
      }),
      'easywrt.autorate.apply': async () => { applied = true; return { ok: true, pending: true, job }; },
      'easywrt.autorate.status': async () => {
        if (!applied) return autoStatus();
        callsAfterApply++;
        if (callsAfterApply === 1) return autoStatus({}, { busy: true, job });
        if (callsAfterApply === 2) return autoStatus({}, { busy: false, job: { ...job, state: 'failed', done: true, ok: false, blockers: ['Could not restart the service.'] } });
        return autoStatus();
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(2);
  buttonByText(ctx.calls.modal.content, 'Turn on').click();
  await ctx.refresh(4);
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer);
  ctx.timers.delete(timer[0]);
  timer[1].fn();
  await ctx.refresh(6);
  assert.match(auto.textContent, /Could not restart the service\./);
  assert.match(auto.textContent, /Follows your line when its speed changes/);
});

test('a busy apply response shows that another change is running and lets the user retry', async () => {
  const other = { id: 'j3', op: 'autorate', wan: 'wan', action: 'enable', state: 'running', done: false, ok: null };
  const own = { id: 'j6', op: 'autorate', wan: 'wan', action: 'enable', state: 'running', done: false, ok: null };
  let attempts = 0, otherDone = false, ownDone = false;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: []
      }),
      'easywrt.autorate.apply': async () => {
        attempts++;
        if (attempts === 1)
          return {
            ok: false, error: 'busy', reason: 'Another Smart Queue change is still running.',
            blockers: [ 'Another Smart Queue change is still running.' ],
            status: autoStatus({}, { busy: true, job: other })
          };
        return { ok: true, pending: true, job: own };
      },
      'easywrt.autorate.status': async () => {
        if (attempts === 0) return autoStatus();
        if (attempts === 1) return autoStatus({}, { busy: !otherDone, job: otherDone ? { ...other, state: 'done', done: true, ok: true } : other });
        if (!ownDone) return autoStatus({}, { busy: true, job: own });
        return autoStatus({ state: 'running', enabled: true, options: autoOptions(), rates: { download_kbps: 97000, upload_kbps: 31000 } }, { busy: false, job: { ...own, state: 'done', done: true, ok: true } });
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  let toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(2);
  buttonByText(ctx.calls.modal.content, 'Turn on').click();
  await ctx.refresh(4);
  assert.match(auto.textContent, /Another Smart Queue change is still running\./);
  assert.doesNotMatch(auto.textContent, /Applying/);
  assert.equal([...auto.querySelectorAll('button,input,select')].every((el) => el.disabled), true);
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer);
  ctx.timers.delete(timer[0]);
  otherDone = true;
  timer[1].fn();
  await ctx.refresh(6);
  assert.doesNotMatch(auto.textContent, /Another Smart Queue change is still running\./);
  assert.equal(inputByLabel(auto, 'Lowest download (Mbit/s)').value, '30');
  const review = buttonByText(auto, 'Review and turn on');
  assert.ok(review);
  assert.equal(review.disabled, false);
  review.click();
  await ctx.refresh(2);
  buttonByText(ctx.calls.modal.content, 'Turn on').click();
  await ctx.refresh(4);
  assert.match(auto.textContent, /Applying/);
  const ownTimer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(ownTimer);
  ctx.timers.delete(ownTimer[0]);
  ownDone = true;
  ownTimer[1].fn();
  await ctx.refresh(6);
  assert.match(auto.textContent, /Running/);
});

test('a failed job left by another connection is not shown on a fresh card', async () => {
  const job = { id: 'jold', op: 'autorate', wan: 'wan2', action: 'enable', state: 'failed', done: true, ok: false, blockers: [ 'Old failure from another connection.' ] };
  const ctx = makeContext({ status: autoStatus({}, { busy: false, job }) });
  const { auto } = ctx.open();
  await ctx.refresh();
  assert.doesNotMatch(auto.textContent, /Old failure from another connection\./);
  assert.match(auto.textContent, /Follows your line when its speed changes/);
});

test('opening the drawer while a background job runs then fails shows its error', async () => {
  const job = { id: 'j7', op: 'autorate', wan: 'wan', action: 'enable', state: 'running', done: false, ok: null };
  let statusCalls = 0;
  const ctx = makeContext({
    status: autoStatus({}, { busy: true, job }),
    handlers: {
      'easywrt.autorate.status': async () => {
        statusCalls++;
        if (statusCalls === 1) return autoStatus({}, { busy: true, job });
        if (statusCalls === 2) return autoStatus({}, { busy: false, job: { ...job, state: 'failed', done: true, ok: false, blockers: [ 'Could not restart the service.' ] } });
        return autoStatus();
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  assert.match(auto.textContent, /Applying/);
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer);
  ctx.timers.delete(timer[0]);
  timer[1].fn();
  await ctx.refresh(6);
  assert.match(auto.textContent, /Could not restart the service\./);
});

test('a job replaced by another job ends waiting at once with a clear message', async () => {
  const own = { id: 'j8', op: 'autorate', wan: 'wan', action: 'enable', state: 'running', done: false, ok: null };
  const other = { id: 'j9', op: 'autorate', wan: 'wan', action: 'disable', state: 'running', done: false, ok: null };
  let applied = false, statusCalls = 0;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: []
      }),
      'easywrt.autorate.apply': async () => { applied = true; return { ok: true, pending: true, job: own }; },
      'easywrt.autorate.status': async () => {
        if (!applied) return autoStatus();
        statusCalls++;
        return autoStatus({}, { busy: true, job: other });
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  const toggle = auto.querySelector('input[type="checkbox"]');
  toggle.checked = true;
  toggle.dispatchEvent(new ctx.window.Event('change'));
  await ctx.refresh(1);
  buttonByText(auto, 'Review and turn on').click();
  await ctx.refresh(2);
  buttonByText(ctx.calls.modal.content, 'Turn on').click();
  await ctx.refresh(6);
  assert.match(auto.textContent, /Another Smart Queue change replaced this one\./);
  assert.ok(statusCalls <= 3, 'waiting ended at once instead of polling for 90 tries');
  assert.ok(ctx.timers.size <= 1, 'only the replacement job may be polled');
});

test('opening the drawer while a background job runs shows a disabled busy card and settles', async () => {
  const running = autoStatus({
    state: 'running', enabled: true, options: autoOptions(),
    rates: { download_kbps: 97000, upload_kbps: 31000 }
  });
  const job = { id: 'j4', op: 'autorate', wan: 'wan', action: 'enable', state: 'running', done: false, ok: null };
  let statusCalls = 0;
  const ctx = makeContext({
    status: autoStatus({}, { busy: true, job }),
    handlers: {
      'easywrt.autorate.status': async () => {
        statusCalls++;
        if (statusCalls === 1) return autoStatus({}, { busy: true, job });
        if (statusCalls === 2) return autoStatus({}, { busy: false, job: { ...job, state: 'done', done: true, ok: true } });
        return running;
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  assert.match(auto.textContent, /Applying/);
  assert.equal(auto.querySelectorAll('button,input,select').length, 0);
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer);
  ctx.timers.delete(timer[0]);
  timer[1].fn();
  await ctx.refresh(6);
  assert.match(auto.textContent, /Running/);
  assert.match(auto.textContent, /Download now: 97 Mbit\/s/);
});

test('a background disable job shows turning off and returns to the off state', async () => {
  const stopped = autoStatus({
    state: 'stopped', enabled: true, options: autoOptions(),
    rates: { download_kbps: 324000, upload_kbps: 30800 }
  });
  const job = { id: 'j5', op: 'autorate', wan: 'wan', action: 'disable', state: 'running', done: false, ok: null };
  let applied = false, callsAfterApply = 0;
  const ctx = makeContext({
    status: stopped,
    handlers: {
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', steps: [], warnings: []
      }),
      'easywrt.autorate.disable': async () => { applied = true; return { ok: true, pending: true, job }; },
      'easywrt.autorate.status': async () => {
        if (!applied) return stopped;
        callsAfterApply++;
        if (callsAfterApply === 1) return autoStatus({}, { busy: true, job });
        if (callsAfterApply === 2) return autoStatus({}, { busy: false, job: { ...job, state: 'done', done: true, ok: true } });
        return autoStatus();
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh();
  buttonByText(auto, 'Turn off').click();
  await ctx.refresh(2);
  buttonByText(ctx.calls.modal.content, 'Turn off').click();
  await ctx.refresh(4);
  assert.match(auto.textContent, /Turning off/);
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer);
  ctx.timers.delete(timer[0]);
  timer[1].fn();
  await ctx.refresh(6);
  assert.match(auto.textContent, /Follows your line when its speed changes/);
});


function sqmStatus(extra = {}) {
  return Object.assign({
    ok: true,
    configured: { queues: [ { id: 'ew_wan', interface: 'eth0', enabled: true, download: '90000', upload: '20000', owned: true, drifted: false, external: false, autorate: null } ] },
    observed: { tc: true, offload: { risk: false }, queues: [ { id: 'ew_wan', live: true, traffic: true } ] },
    recoverable: false, base: 'base1'
  }, extra);
}

test('reviewAndApply keeps its button disabled while a job runs and stops polling when the drawer closes', async () => {
  const job = { id: 's1', op: 'sqm', action: 'update', state: 'running', done: false, ok: null };
  let applied = false, statusCalls = 0;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.sqm.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: { interface: 'eth0', download: 90000, upload: 20000 }, steps: [], warnings: []
      }),
      'easywrt.sqm.apply': async () => { applied = true; return { ok: true, pending: true, job }; },
      'easywrt.sqm.status': async () => {
        statusCalls++;
        return Object.assign(sqmStatus({ busy: true, job }), { job });
      }
    }
  });
  ctx.mod.status = sqmStatus();
  const { form } = ctx.open();
  await ctx.refresh();
  const btn = buttonByText(form.node, 'Review Smart Queues changes');
  assert.ok(btn);
  btn.click();
  await ctx.refresh(2);
  assert.ok(ctx.calls.modal);
  buttonByText(ctx.calls.modal.content, 'Apply').click();
  await ctx.refresh(4);
  assert.equal(applied, true);
  assert.equal(btn.disabled, true, 'button stays disabled while the job runs');
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer, 'job polling timer is active');
  const beforeClose = statusCalls;
  form.stopAutorate();
  assert.equal([...ctx.timers.values()].some((t) => t.ms === 1000), false, 'drawer close cancels the wait timer');
  await ctx.refresh(4);
  assert.equal(statusCalls, beforeClose, 'drawer close stops polling');
});

test('recover keeps its button disabled while a job runs and stops polling when the drawer closes', async () => {
  const job = { id: 's2', op: 'sqm', action: 'recover', state: 'running', done: false, ok: null };
  let recovered = false, statusCalls = 0;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.sqm.recover': async () => { recovered = true; return { ok: true, pending: true, job }; },
      'easywrt.sqm.status': async () => {
        statusCalls++;
        return Object.assign(sqmStatus({ busy: true, job, recoverable: true, restore_wan: 'wan' }), { job });
      }
    }
  });
  ctx.mod.status = sqmStatus({ recoverable: true, restore_wan: 'wan' });
  const { form } = ctx.open();
  await ctx.refresh();
  const btn = buttonByText(form.node, 'Restore previous settings');
  assert.ok(btn);
  assert.equal(btn.hidden, false);
  btn.click();
  await ctx.refresh(2);
  assert.ok(ctx.calls.modal);
  buttonByText(ctx.calls.modal.content, 'Restore').click();
  await ctx.refresh(4);
  assert.equal(recovered, true);
  assert.equal(btn.disabled, true, 'button stays disabled while the job runs');
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer, 'job polling timer is active');
  const beforeClose = statusCalls;
  form.stopAutorate();
  assert.equal([...ctx.timers.values()].some((t) => t.ms === 1000), false, 'drawer close cancels the wait timer');
  await ctx.refresh(4);
  assert.equal(statusCalls, beforeClose, 'drawer close stops polling');
});

test('a failed background job is shown only for its own service, WAN and age', async () => {
  const now = Math.floor(Date.now() / 1000);
  const failed = (extra) => Object.assign({
    id: 'f1', op: 'autorate-apply', action: 'enable', done: true, ok: false, t1: now,
    blockers: [ 'Could not apply on this WAN.' ]
  }, extra);
  const cases = [
    { name: 'another WAN', job: failed({ wan: 'wan2' }), shown: false },
    { name: 'another service', job: failed({ op: 'sqm-apply', wan: 'wan' }), shown: false },
    { name: 'result from another WAN', job: failed({ result: { wan: 'wan2' } }), shown: false },
    { name: 'same WAN but old', job: failed({ wan: 'wan', t1: now - 301 }), shown: false },
    { name: 'same WAN on the job', job: failed({ wan: 'wan' }), shown: true },
    { name: 'same WAN in the result', job: failed({ result: { wan: 'wan' } }), shown: true }
  ];
  for (const c of cases) {
    const ctx = makeContext({ status: autoStatus({}, { busy: false, job: c.job }) });
    const { auto } = ctx.open();
    await ctx.refresh(3);
    if (c.shown) {
      assert.match(auto.textContent, /Could not apply on this WAN\./, c.name);
    } else {
      assert.doesNotMatch(auto.textContent, /Could not apply on this WAN\./, c.name);
    }
    assert.match(auto.textContent, /Follows your line when its speed changes/, c.name + ' still shows the card');
    assert.ok(auto.querySelector('input[type="checkbox"]'), c.name + ' still offers the switch');
  }
});

test('a busy apply response keeps typed limits and clears its error when the other job finishes', async () => {
  const entry = { state: 'running', enabled: true, options: autoOptions(), rates: { download_kbps: 97000, upload_kbps: 31000 } };
  const running = autoStatus(entry);
  const other = { id: 'other1', op: 'autorate-apply', wan: 'wan', action: 'update', done: false, ok: null };
  const doneOther = Object.assign({}, other, { done: true, ok: true });
  const busyStatus = autoStatus(entry, { busy: true, job: other });
  const doneStatus = autoStatus(entry, { busy: false, job: doneOther });
  let applied = 0, otherDone = false;
  const ctx = makeContext({
    status: running,
    handlers: {
      'easywrt.autorate.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: autoAfter(options), steps: [], warnings: []
      }),
      'easywrt.autorate.apply': async () => {
        applied++;
        if (applied === 1) return { ok: false, status: busyStatus, reason: 'Another change is already running.' };
        return { ok: true, status: doneStatus };
      },
      'easywrt.autorate.status': async () => {
        if (applied === 1) return otherDone ? doneStatus : busyStatus;
        return running;
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh(4);
  const change = buttonByText(auto, 'Change limits');
  assert.ok(change);
  change.click();
  await ctx.refresh(2);
  inputByLabel(auto, 'Lowest download (Mbit/s)').value = '45';
  inputByLabel(auto, 'Normal download (Mbit/s)').value = '85';
  buttonByText(auto, 'Review and save changes').click();
  await ctx.refresh(2);
  assert.ok(ctx.calls.modal);
  buttonByText(ctx.calls.modal.content, 'Save changes').click();
  await ctx.refresh(4);
  assert.equal(applied, 1);
  assert.match(auto.textContent, /Another change is already running\./);
  assert.equal(inputByLabel(auto, 'Lowest download (Mbit/s)').value, '45', 'typed limits survive a busy answer');
  assert.equal(inputByLabel(auto, 'Normal download (Mbit/s)').value, '85');
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer, 'the busy job is polled');
  otherDone = true;
  ctx.timers.delete(timer[0]);
  timer[1].fn();
  await ctx.refresh(8);
  assert.doesNotMatch(auto.textContent, /Another change is already running\./);
  assert.equal(inputByLabel(auto, 'Lowest download (Mbit/s)').value, '45', 'typed limits survive the other job finishing');
  assert.equal(inputByLabel(auto, 'Normal download (Mbit/s)').value, '85');
  assert.equal(buttonByText(auto, 'Review and save changes').disabled, false);
});

test('Restore previous settings appears only when recovery is for this WAN and recovers through a job', async () => {
  const stopped = autoStatus({ state: 'stopped', enabled: true, options: autoOptions(), rates: { download_kbps: 89000, upload_kbps: 19000 } },
    { recoverable: true, restore_wan: 'wan', base: 'base9' });
  for (const extra of [ { recoverable: true, restore_wan: 'wan2' }, { recoverable: false, restore_wan: 'wan' } ]) {
    const other = makeContext({ status: autoStatus({ state: 'stopped', enabled: true, options: autoOptions() }, extra) });
    const { auto } = other.open();
    await other.refresh();
    assert.equal(buttonByText(auto, 'Restore previous settings'), null, 'no restore button: ' + JSON.stringify(extra));
  }
  const job = { id: 'rec1', op: 'autorate-recover', wan: 'wan', action: 'recover', state: 'running', done: false, ok: null };
  const doneJob = Object.assign({}, job, { state: 'done', done: true, ok: true });
  let started = false, done = false, recoverArgs = null;
  const ctx = makeContext({
    status: stopped,
    handlers: {
      'easywrt.autorate.recover': async (options) => { recoverArgs = options; started = true; return { ok: true, pending: true, job }; },
      'easywrt.autorate.status': async () => {
        if (!started) return stopped;
        if (!done) return autoStatus({}, { busy: true, job });
        return autoStatus({}, { job: doneJob });
      }
    }
  });
  const { auto } = ctx.open();
  await ctx.refresh(4);
  const restore = buttonByText(auto, 'Restore previous settings');
  assert.ok(restore);
  restore.click();
  await ctx.refresh(2);
  assert.ok(ctx.calls.modal, 'restore asks for confirmation');
  buttonByText(ctx.calls.modal.content, 'Restore').click();
  await ctx.refresh(4);
  assert.deepEqual(recoverArgs, { confirm: true, wan: 'wan', base: 'base9' });
  assert.ok([...ctx.timers.values()].some((t) => t.ms === 1000), 'recover job is polled');
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  done = true;
  ctx.timers.delete(timer[0]);
  timer[1].fn();
  await ctx.refresh(8);
  assert.equal(buttonByText(auto, 'Restore previous settings'), null, 'restore disappears after recovery');
  const toggle = auto.querySelector('input[type="checkbox"]');
  assert.ok(toggle);
  assert.equal(toggle.checked, false);
});

test('a running Smart Queues job disables Automatic speed controls and restores them when it finishes', async () => {
  const job = { id: 's3', op: 'sqm-apply', wan: 'wan', action: 'update', state: 'running', done: false, ok: null };
  const doneJob = Object.assign({}, job, { state: 'done', done: true, ok: true });
  let done = false;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.sqm.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: { interface: 'eth0', download: 90000, upload: 20000 }, steps: [], warnings: []
      }),
      'easywrt.sqm.apply': async () => ({ ok: true, pending: true, job }),
      'easywrt.sqm.status': async () => {
        const currentJob = done ? doneJob : job;
        return Object.assign(sqmStatus({ busy: !done, job: currentJob }), { job: currentJob });
      }
    }
  });
  ctx.mod.status = sqmStatus();
  const { form, auto } = ctx.open();
  await ctx.refresh(4);
  const sqmBtn = buttonByText(form.node, 'Review Smart Queues changes');
  const autoToggle = auto.querySelector('input[type="checkbox"]');
  assert.ok(sqmBtn && autoToggle);
  assert.equal(autoToggle.disabled, false);
  sqmBtn.click();
  await ctx.refresh(2);
  buttonByText(ctx.calls.modal.content, 'Apply').click();
  await ctx.refresh(4);
  assert.equal(sqmBtn.disabled, true);
  assert.equal(autoToggle.disabled, true, 'a Smart Queues job disables the Automatic speed switch');
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer);
  done = true;
  ctx.timers.delete(timer[0]);
  timer[1].fn();
  await ctx.refresh(10);
  assert.equal(sqmBtn.disabled, false, 'Smart Queues button is enabled after the job');
  const newToggle = auto.querySelector('input[type="checkbox"]');
  assert.ok(newToggle);
  assert.equal(newToggle.disabled, false, 'Automatic speed switch is enabled after the job');
});

test('a running Automatic speed job disables Smart Queues controls and restores them when it finishes', async () => {
  const job = { id: 'a3', op: 'autorate-apply', wan: 'wan', action: 'update', state: 'running', done: false, ok: null };
  const doneJob = Object.assign({}, job, { state: 'done', done: true, ok: true });
  let done = false;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.autorate.status': async () => done
        ? autoStatus({}, { job: doneJob })
        : autoStatus({}, { busy: true, job })
    }
  });
  ctx.mod.status = sqmStatus();
  const { form, auto } = ctx.open();
  await ctx.refresh(4);
  const sqmBtn = buttonByText(form.node, 'Review Smart Queues changes');
  assert.ok(sqmBtn);
  assert.equal(sqmBtn.disabled, true, 'an Automatic speed job disables the Smart Queues review button');
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer, 'the Automatic speed job is polled');
  done = true;
  ctx.timers.delete(timer[0]);
  timer[1].fn();
  await ctx.refresh(8);
  assert.equal(sqmBtn.disabled, false, 'Smart Queues review button is enabled after the job');
  const toggle = auto.querySelector('input[type="checkbox"]');
  assert.ok(toggle);
  assert.equal(toggle.disabled, false);
});

test('a completed Smart Queues job waits for readable status before saying it was applied', async () => {
  const job = { id: 's5', op: 'sqm-apply', wan: 'wan', action: 'update', state: 'running', done: false, ok: null };
  const doneJob = Object.assign({}, job, { state: 'done', done: true, ok: true });
  let started = false, done = false, calls = 0, releaseRead;
  const ctx = makeContext({
    status: autoStatus(),
    handlers: {
      'easywrt.sqm.review': async (action, options) => ({
        ok: true, can_apply: true, action, options, base: 'base1', after: { interface: 'eth0', download: 90000, upload: 20000 }, steps: [], warnings: []
      }),
      'easywrt.sqm.apply': async () => { started = true; return { ok: true, pending: true, job }; },
      'easywrt.sqm.status': async () => {
        if (!started) return sqmStatus();
        calls++;
        if (!done) return Object.assign(sqmStatus({ busy: true, job }), { job });
        if (calls <= 2) return Object.assign(sqmStatus({ busy: false, job: doneJob }), { job: doneJob });
        if (calls === 3) return { ok: false, reason: 'status unavailable' };
        if (calls === 4) {
          return new Promise((resolve) => {
            releaseRead = () => resolve(Object.assign(sqmStatus({ busy: false, job: doneJob }), { job: doneJob }));
          });
        }
        return Object.assign(sqmStatus({ busy: false, job: doneJob }), { job: doneJob });
      }
    }
  });
  ctx.mod.status = sqmStatus();
  const { form } = ctx.open();
  await ctx.refresh();
  buttonByText(form.node, 'Review Smart Queues changes').click();
  await ctx.refresh(2);
  buttonByText(ctx.calls.modal.content, 'Apply').click();
  await ctx.refresh(4);
  const timer = [...ctx.timers.entries()].find(([, t]) => t.ms === 1000);
  assert.ok(timer);
  done = true;
  ctx.timers.delete(timer[0]);
  timer[1].fn();
  await ctx.refresh(4);
  assert.ok(releaseRead, 'a retry reads status after the first failure');
  assert.match(form.node.textContent, /The change was applied, but the new state could not be read\./);
  assert.doesNotMatch(form.node.textContent, /Smart Queue settings applied and checked\./);
  releaseRead();
  await ctx.refresh(4);
  assert.match(form.node.textContent, /Smart Queue settings applied and checked\./);
  assert.doesNotMatch(form.node.textContent, /could not be read/);
});
