// NODE_PATH=.work/tests/node_modules node --test tests/editor-save.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const tick = () => new Promise(setImmediate);
const flush = async () => { for (let i = 0; i < 6; i++) await tick(); };
const clone = (v) => JSON.parse(JSON.stringify(v));

function setup(initial, pendingChanges = {}) {
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/management' });
  const { document } = window;
  window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [ key, val ] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null) el.setAttribute(key, val);
    }
    el.append(...[ children ].flat(Infinity).filter((x) => x != null && x !== false));
    return el;
  }

  const server = clone(initial);
  let local = clone(initial);
  const dirty = {};
  const writes = [];
  const saves = [];
  const uci = {
    get(conf, sid, opt) {
      const s = local[conf]?.[sid];
      if (!s) return null;
      return opt == null ? s : (s[opt] ?? null);
    },
    sections(conf, type) {
      return Object.values(local[conf] || {}).filter((s) => !type || s['.type'] == type);
    },
    set(conf, sid, opt, val) {
      const s = local[conf]?.[sid];
      if (!s) return;
      writes.push([ conf, sid, opt, val ]);
      s[opt] = Array.isArray(val) ? val.slice() : val;
      ((dirty[conf] ??= {})[sid] ??= {})[opt] = s[opt];
    },
    unset(conf, sid, opt) {
      const s = local[conf]?.[sid];
      if (!s) return;
      writes.push([ conf, sid, opt, null ]);
      delete s[opt];
      ((dirty[conf] ??= {})[sid] ??= {})[opt] = null;
    },
    async load(conf) {
      local[conf] = clone(server[conf] || {});
      return [ conf ];
    },
    unload(conf) {
      delete local[conf];
    },
    async save() {
      saves.push(clone(dirty));
      for (const [ conf, secs ] of Object.entries(dirty)) {
        for (const [ sid, opts ] of Object.entries(secs)) {
          if (!server[conf]?.[sid]) continue;
          for (const [ opt, val ] of Object.entries(opts)) {
            if (val == null) delete server[conf][sid][opt];
            else server[conf][sid][opt] = val;
          }
        }
        local[conf] = clone(server[conf] || {});
      }
      for (const conf of Object.keys(dirty)) delete dirty[conf];
    }
  };

  const calls = { apply: 0, saves };
  const notifications = [];
  const ui = {
    changes: { init: async () => {}, apply: () => { calls.apply++; } },
    addNotification: (title, node) => notifications.push(node.textContent),
    showModal: () => {}, hideModal: () => {}
  };
  const rpc = {
    declare: ({ object, method }) => {
      if (object === 'uci' && method === 'changes') return async () => pendingChanges;
      return async () => ({});
    }
  };
  const env = {
    E, _: s => s, window, document, HTMLElement: window.HTMLElement, Event: window.Event,
    baseclass: { extend: (x) => x.__init__ ? Object.assign(function (...args) { x.__init__.apply(this, args); }, { prototype: x }) : x },
    dom: { content: (el, children) => el.replaceChildren(...[ children ].flat(Infinity).filter((x) => x != null && x !== false)) },
    uci, ui, rpc,
    L: { toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [ v ], url: (s) => `/${s}` },
    data: { IP4: /^$/, ip2n: () => null, n2ip: () => '', v6expand: () => '', isIp6: () => false, isIp: () => false,
      HOSTNAME: /.*/, icon: () => '', netOf: () => 0 }
  };
  const set = window.Function(...Object.keys(env), fs.readFileSync(path.join(resources, 'cortex/set.js'), 'utf8'))(...Object.values(env));

  function open(section, creating = false) {
    const form = new set.Form();
    form.input('hostname', 'Router name', uci.get('system', 'main', 'hostname') || '');
    let n = 0;
    const save = async (v) => {
      n++;
      uci.set('system', 'main', 'hostname', v.hostname);
    };
    const ed = set.editor({ flat: true, form, section, creating, setup: creating, save, back: () => {} });
    document.body.replaceChildren(ed);
    return { form, ed, get saves() { return n; } };
  }

  return {
    window, document, uci, server, writes, calls, notifications, open,
    input: (ed) => ed.querySelector('input'),
    button: (ed, text) => [ ...ed.querySelectorAll('button') ].find((b) => b.textContent === text),
    msg: (ed) => ed.querySelector('.u-ebar-msg')
  };
}

test('applying an editor refuses when another page has unsaved changes; Save for Later still works', async () => {
  const h = setup({ system: { main: { '.type': 'system', '.name': 'main', hostname: 'old' } } },
    { network: [ [ 'set', 'lan', 'proto', 'static' ] ] });
  let e = h.open(null, true);
  let input = h.input(e.ed);
  input.value = 'first';
  input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.button(e.ed, 'Save for Later').click();
  await flush();
  assert.equal(e.saves, 1);
  assert.equal(h.calls.apply, 0);
  assert.equal(h.server.system.main.hostname, 'first');

  e = h.open(null, true);
  input = h.input(e.ed);
  input.value = 'second';
  input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.button(e.ed, 'Save for Later').click();
  await flush();
  assert.equal(e.saves, 1, 'Save for Later works again with another page waiting');
  assert.equal(h.calls.apply, 0);
  assert.equal(h.server.system.main.hostname, 'second');

  e = h.open(null, true);
  input = h.input(e.ed);
  input.value = 'third';
  input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.button(e.ed, 'Apply Changes').click();
  await flush();
  assert.equal(e.saves, 0, 'nothing is saved or applied while another page has waiting changes');
  assert.equal(h.calls.apply, 0);
  assert.equal(h.server.system.main.hostname, 'second');
  assert.match(h.msg(e.ed).textContent, /unsaved changes from another page/i);
});
test('an editor refuses to overwrite a section changed or removed in another tab; its own saves do not conflict', async () => {
  const initial = { system: { main: { '.type': 'system', '.name': 'main', hostname: 'old' } } };
  const h = setup(initial);
  // An earlier Save for Later in this tab is already stored; reopening sees it, not a conflict.
  const first = h.open(null, true);
  const firstInput = h.input(first.ed);
  firstInput.value = 'mine';
  firstInput.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.button(first.ed, 'Save for Later').click();
  await flush();
  assert.equal(first.saves, 1);
  assert.equal(h.server.system.main.hostname, 'mine');

  const e = h.open([ 'system', 'main' ]);
  const input = h.input(e.ed);
  input.value = 'mine again';
  input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.button(e.ed, 'Apply Changes').click();
  await flush();
  assert.equal(e.saves, 1, 'own earlier Save for Later changes are not a conflict');
  assert.equal(h.calls.apply, 1);
  assert.equal(h.server.system.main.hostname, 'mine again');

  // Tab A changes the same section and saves it.
  h.server.system.main.hostname = 'other tab';
  input.value = 'stale tab';
  input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  const before = h.writes.length;
  h.button(e.ed, 'Apply Changes').click();
  await flush();
  assert.equal(e.saves, 1, 'the stale form saves nothing');
  assert.equal(h.calls.apply, 1);
  assert.equal(h.writes.length, before);
  assert.equal(h.server.system.main.hostname, 'other tab');
  assert.match(h.msg(e.ed).textContent, /changed somewhere else.*reopen/i);

  // Another tab removes the section before this form saves.
  delete h.server.system.main;
  input.value = 'recreate';
  input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.button(e.ed, 'Apply Changes').click();
  await flush();
  assert.equal(e.saves, 1, 'a removed section is not saved or recreated');
  assert.equal(h.server.system.main, undefined);
  assert.equal(h.writes.length, before);
});
