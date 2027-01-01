'use strict';
const fs = require('fs'), path = require('path'), test = require('node:test'), assert = require('node:assert');
const { JSDOM } = require('jsdom');
const root = path.join(__dirname, '..', 'overlay/www/luci-static/resources');

test('dashboard initial load makes each shared RPC call once', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/dashboard' });
  const { window } = dom, { document } = window;
  window.matchMedia = () => ({ matches: true, addEventListener() {} });
  window.requestAnimationFrame = () => 0;
  Object.defineProperty(document, 'hidden', { value: true, configurable: true });
  String.prototype.format ||= function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
  const tick0 = (fn) => Promise.resolve().then(fn);
  const E = (tag, attrs, children = []) => {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null && val !== false) el.setAttribute(key, val);
    }
    el.append(...[children].flat(Infinity).filter(x => x != null && x !== false));
    if (tag === 'link') tick0(() => el.onload && el.onload());
    return el;
  };
  const calls = [];
  const rpc = { declare: (spec) => async () => {
    const { object, method } = spec;
    calls.push(`${object}.${method}`);
    if (object === 'session' && method === 'access') return { access: true };
    if (object === 'cortex.clientid') {
      if (method === 'list') return { clients: {} };
      if (method === 'get_settings') return { device_icons: false };
      return { ok: true };
    }
    if (object === 'file' && method === 'exec') return { code: 0, stdout: '{"columns":[],"data":[]}' };
    if (object === 'file' && method === 'list') return [];
    if (object === 'file' && method === 'read') return '';
    if (object === 'system' && method === 'board') return { hostname: 'Gateway', model: 'Test' };
    if (object === 'system' && method === 'info') return { uptime: 10 };
    if (object === 'luci-rpc' && method === 'getDHCPLeases') return { dhcp_leases: [] };
    if (object === 'luci-rpc' && method === 'getHostHints') return {};
    if (object === 'luci-rpc' && method === 'getNetworkDevices') return {};
    if (object === 'luci-rpc' && method === 'getWirelessDevices') return {};
    if (object === 'network.interface' && method === 'dump') return [];
    if (object === 'network.wireless' && method === 'status') return {};
    if (object === 'luci' && method === 'getBuiltinEthernetPorts') return [];
    if (object === 'uci' && method === 'get') return {};
    if (object === 'easywrt' && method === 'health') return {};
    if (object === 'cortex.latency' && method === 'status') return { targets: [], enabled: true };
    if (object === 'cortex.latency' && method === 'history') return { points: [] };
    if (object === 'cortex.chanai' && method === 'status') return { radios: [] };
    if (object === 'easywrt.activity' && method === 'snapshot') return null;
    return {};
  } };
  const poll = { add() { return { stop() {} }; } };
  const uci = { load: async () => {}, loadPackage: async () => {}, get_first: () => null, get: () => null, sections: () => [], add() {}, set() {}, remove() {}, save: async () => {}, changes: { init() {} } };
  const node = { satisfied: true };
  const ui = { menu: { load: async () => ({ children: { admin: { children: { wifi: { satisfied: true, children: { chanai: node } }, settings: { children: { accesspoints: node, protection: node, management: node, activity: node, storage: node } } } } } }) }, showModal() {}, hideModal() {} };
  const domm = { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) };
  const fsm = { exec_direct: async () => '{"columns":[],"data":[]}', read: async () => '' };
  const storage = new Map();
  const ls = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) };
  const ss = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
  Object.defineProperty(window, 'localStorage', { value: ls });
  Object.defineProperty(window, 'sessionStorage', { value: ss });
  const baseclass = { extend: obj => { const C = function (...a) { return obj.__init__ ? obj.__init__.apply(this, a) : this; }; Object.assign(C, obj); C.prototype = Object.assign(Object.create(null), obj); return C; } };
  const modules = {
    /* accesspoints.js is outside this change's scope and has its own getHostHints call */
    'cortex.accesspoints': { snapshot: async () => { calls.push('easywrt.aps.list'); return { aps: [] }; } }
  };
  const L = {
    env: { resource_version: '1', sessionid: 'x', resource: '/resources' }, resource: p => '/' + p, url: s => '/' + s,
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    toArray: v => v ?? [],
    require(name) {
      if (!name.startsWith('cortex.')) return Promise.reject(new Error('no ' + name));
      try { return Promise.resolve(loadModule(name)); } catch (e) { return Promise.reject(e); }
    }
  };
  window.L = L;
  const baseEnv = { baseclass, rpc, poll, uci, ui, fs: fsm, dom: domm, L, window, document, E,
    _: s => s, localStorage: ls, sessionStorage: ss, location: window.location, history: window.history,
    setTimeout: () => 0, clearTimeout() {}, setInterval() {}, clearInterval() {},
    requestAnimationFrame: () => 0, getComputedStyle: () => ({ getPropertyValue: () => '#fff' }), confirm: () => false, fetch: () => new Promise(() => {}),
    ReadableStream: window.ReadableStream, AbortController: window.AbortController, TextDecoder: window.TextDecoder,
    Intl, Date, Math, JSON, Object, Array, String, Number, RegExp, Promise, Set, Map, Error, isNaN, parseInt, parseFloat };
  function loadModule(name) {
    if (modules[name]) return modules[name];
    const file = path.join(root, name.replace(/\./g, '/') + '.js');
    let src = fs.readFileSync(file, 'utf8');
    const deps = {};
    const re = /^'require ([^']+?)(?: as ([^']+))?';$/gm;
    let m;
    while ((m = re.exec(src))) {
      const mod = m[1], alias = m[2] || mod.split('.').pop().replace(/-/g, '_');
      let val;
      if (mod === 'baseclass') val = baseclass;
      else if (mod === 'rpc') val = rpc;
      else if (mod === 'poll') val = poll;
      else if (mod === 'uci') val = uci;
      else if (mod === 'ui') val = ui;
      else if (mod === 'fs') val = fsm;
      else if (mod === 'dom') val = domm;
      else if (mod === 'view') val = { extend: obj => { const C = function () { return obj; }; Object.assign(C, obj); return C; } };
      else if (mod.startsWith('cortex.')) val = loadModule(mod);
      else throw new Error('unknown dep ' + mod + ' in ' + name);
      deps[alias] = val;
    }
    src = src.replace(re, '');
    const names = Object.keys(Object.assign({}, baseEnv, deps));
    const vals = Object.values(Object.assign({}, baseEnv, deps));
    const out = Function(...names, src)(...vals);
    modules[name] = out;
    return out;
  }
  try {
    const view = loadModule('view.cortex.dashboard');
    const loaded = await view.load();
    const rootEl = view.render(loaded);
    document.body.append(rootEl);
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    for (const method of [
      'luci-rpc.getHostHints', 'system.info', 'easywrt.aps.list', 'cortex.chanai.status',
      'cortex.latency.status', 'cortex.clientid.list', 'luci-rpc.getNetworkDevices',
      'luci-rpc.getDHCPLeases', 'file.read', 'easywrt.activity.snapshot'
    ]) {
      assert.equal(calls.filter(c => c === method).length, 1, method);
    }
    assert.equal(calls.filter(c => c === 'file.list').length, 2);
  } finally { dom.window.close(); }
});
