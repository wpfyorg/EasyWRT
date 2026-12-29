// NODE_PATH=.work/tests/node_modules node --test tests/chanai-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');

function makeDom(url = 'https://router.test/admin/settings/wifi/chanai') {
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
  return { children: { admin: { children: { settings: { children: settings } } } } };
}

function chanaiEnv({ route = false, status, settings = null, menu = true, listReply = null } = {}) {
  const { window, document, E } = makeDom();
  const calls = [];
  const localStatus = status === undefined
    ? { running: true, enabled: true, radios: [{ name: 'radio0', band: '2g', state: 'idle', up: true, enabled_ai: true, channels: [] }] }
    : status;
  const chanai = {
    fmt: { ago: s => s, when: s => s, full: s => s, pct: s => String(s), dbm: s => String(s), score: s => String(s), sentence: s => String(s) },
    BAND: { '2g': '2.4 GHz', '5g': '5 GHz' }, STATE: {}, CHAN_REASON: {}, TRIGGER: {},
    status: async () => localStatus,
    history: async () => [],
    settings: async () => settings,
    optimize: async radio => {
      calls.push(['chanai.optimize', radio]);
      const id = 'local-1';
      const r = Array.isArray(localStatus?.radios) ? localStatus.radios[0] : null;
      if (r) r.last_request = { id, ok: true };
      return { queued: true, id };
    },
    apply: async () => ({ queued: true, id: 'apply-1' }),
    dismiss: async () => ({ queued: true, id: 'dismiss-1' }),
    caps: () => null,
    radio: (st, name) => (Array.isArray(st?.radios) ? st.radios : []).find(r => r && r.name === name) || null,
    tabs: () => E('div'),
    default2g: () => [1, 6, 11],
    error: (code, fallback) => fallback || code || 'unavailable',
  };
  const set = {
    useStyles: async () => {}, radios: async () => ({}),
    box: (title, icon, body) => E('section', {}, [E('div', { class: 'u-sbox-h' }, [E('span', {}, [title])]), ...body]),
    table: () => E('div'), info: text => E('p', {}, [text]),
    chip: (text, cls, attrs) => E('span', attrs || {}, [text]),
    Form: function () { this.node = E('div'); },
  };
  const data = { loadCss: async () => {}, poll() {}, bandOf: () => '2g' };
  const uci = { load: async () => {}, sections: () => [] };
  const cui = { cap: () => E('div'), dot: () => E('span') };
  const dom = { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) };
  const ui = {
    menu: menu ? { load: async () => menuTree(route ? { accesspoints: { satisfied: true } } : {}) } : undefined,
    showModal() {}, hideModal() {},
  };
  const L = { url: s => '/' + s, resolveDefault: (p, f) => Promise.resolve(p).catch(() => f) };
  const rpc = {
    declare: ({ object, method }) => async (...args) => {
      calls.push([object, method, ...args]);
      if (object === 'easywrt.aps' && method === 'list') return listReply || { aps: [{ id: 'ap1', mac: '02:aa:bb:cc:dd:ee', name: 'Office', source: 'native', pending: false, online: true, chanai: true, clients: [] }] };
      if (object === 'easywrt.aps' && method === 'channel_read') return { radios: [{ name: 'radio0', band: '5g', up: true, enabled_ai: true, channels: [] }] };
      if (object === 'easywrt.aps' && method === 'channel_write') return { queued: true, id: 'remote-1' };
      return {};
    },
  };
  const location = { search: '', hash: '', href: window.location.href };
  const env = { view: { extend: o => o }, dom, ui, uci, data, cui, set, chanai, rpc, _: s => s, L, E, window, document, location };
  const source = fs.readFileSync(path.join(resources, 'view/cortex/set/chanai.js'), 'utf8');
  const view = Function(...Object.keys(env), source)(...Object.values(env));
  return { view, calls, env, document };
}

test('Channel AI helper rejects malformed or absent status and history', async () => {
  const source = fs.readFileSync(path.join(resources, 'cortex/chanai.js'), 'utf8');
  let statusReply = { radios: 'bad' };
  const rpc = { declare: ({ method }) => async () => method === 'status' ? statusReply : method === 'history' ? { events: [null, { t: 1 }] } : {} };
  const ui = { menu: { load: async () => menuTree({}) } };
  const cui = {};
  const { window, document, E } = makeDom();
  const mod = Function('baseclass', 'rpc', 'ui', 'cui', 'location', 'L', 'E', '_', source)(
    { extend: o => o }, rpc, ui, cui, { href: window.location.href }, { url: s => '/' + s }, E, s => s);
  assert.equal(await mod.status(), null);
  statusReply = null;
  assert.equal(await mod.status(), null);
  statusReply = { radios: [null, { name: 'radio0' }], tz_offset: 0 };
  assert.equal(await mod.status(), null);
  statusReply = { radios: [{ name: 'radio0' }], tz_offset: 0 };
  const ok = await mod.status();
  assert.deepEqual(ok.radios, [{ name: 'radio0' }]);
  assert.equal(mod.radio({ radios: 'bad' }, 'radio0'), null);
  assert.deepEqual(await mod.history('24h'), [{ t: 1 }]);
  statusReply = { radios: [] };
});

test('Channel AI works local-only without Multi AP and makes no easywrt.aps calls', async () => {
  const { view, calls } = chanaiEnv({ route: false });
  await view.load();
  assert.equal(view.apRoute, false);
  assert.deepEqual(view.aps, []);
  const root = view.render(await view.load());
  assert.ok(root.classList.contains('ew-ai'));
  assert.equal(root.querySelector('a[href="/admin/settings/accesspoints"]'), null);
  view.root = { isConnected: true };
  view.progress = { textContent: '' };
  view.drawLive = () => {};
  view.aps = [];
  const timer = global.setTimeout;
  global.setTimeout = fn => { fn(); return 0; };
  try { await view.scanNetwork({}, {}); } finally { global.setTimeout = timer; }
  assert.deepEqual(calls.filter(([object]) => object === 'easywrt.aps'), []);
  assert.deepEqual(calls.filter(([name]) => name === 'chanai.optimize'), [['chanai.optimize', 'radio0']]);
});

test('Channel AI without menu access treats AP route as absent', async () => {
  const { view, calls } = chanaiEnv({ menu: false });
  await view.load();
  assert.equal(view.apRoute, false);
  assert.deepEqual(view.aps, []);
  assert.deepEqual(calls.filter(([object]) => object === 'easywrt.aps'), []);
});

test('Channel AI guards remote writes if the AP route disappears', async () => {
  const { view, calls } = chanaiEnv({ route: false });
  await view.load();
  view.ap = { id: 'ap1', mac: '02:aa:bb:cc:dd:ee', chanai: true, name: 'Office' };
  view.root = view.render([, view.st, null, [], {}, null, null, null, null]);
  view.drawLive = () => {};
  await view.send('radio0', 'optimize', () => view.env.chanai.optimize('radio0', false));
  assert.deepEqual(calls.filter(([object]) => object === 'easywrt.aps'), []);
  assert.equal(view.note.error, 'unavailable');
});

test('Channel AI shows an honest unavailable page when the service is absent or malformed', async () => {
  for (const status of [null, { running: true, radios: 'bad' }, { running: true, radios: [null] }]) {
    const { view } = chanaiEnv({ route: false, status, settings: null });
    const loaded = await view.load();
    const root = view.render(loaded);
    assert.ok(root.textContent.includes('Channel AI is not answering'), JSON.stringify(status));
    assert.equal(root.querySelector('.ew-ai-live'), null);
  }
});

test('Channel AI keeps local status usable when settings are unavailable', async () => {
  const { view } = chanaiEnv({ route: false, settings: null });
  const loaded = await view.load();
  const root = view.render(loaded);
  assert.ok(root.classList.contains('ew-ai'));
  assert.ok(root.textContent.includes('Channel AI is monitoring'));
  assert.equal(root.textContent.includes('Channel AI is not answering'), false);
});

test('Channel tab asks for the light AP reply and renders the same', async () => {
  const full = { ready: true, aps: [{ id: 'ap1', mac: '02:aa:bb:cc:dd:ee', name: 'Office', address: '10.0.0.2', port: 22, source: 'native', pending: false, online: true, chanai: true, channels: [6, 36], clients: [{ mac: '02:00:00:00:00:01', channel: 6 }], ports: [{ device: 'lan1' }] }] };
  const light = { aps: [{ id: 'ap1', mac: '02:aa:bb:cc:dd:ee', name: 'Office', source: 'native', pending: false, online: true, chanai: true, channels: [6, 36] }] };
  const a = chanaiEnv({ route: true, listReply: full });
  const b = chanaiEnv({ route: true, listReply: light });
  const ha = a.view.render(await a.view.load()).outerHTML;
  const hb = b.view.render(await b.view.load()).outerHTML;
  assert.equal(hb, ha);
  assert.deepEqual(a.calls.find(([object, method]) => object === 'easywrt.aps' && method === 'list'), ['easywrt.aps', 'list', true]);
  assert.deepEqual(b.calls.find(([object, method]) => object === 'easywrt.aps' && method === 'list'), ['easywrt.aps', 'list', true]);
});
