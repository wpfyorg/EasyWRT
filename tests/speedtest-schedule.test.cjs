// NODE_PATH=.work/tests/node_modules node --test tests/speedtest-schedule.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/cortex/speedtest.js'), 'utf8');
String.prototype.format ||= function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

function load(serverSchedule, servers) {
  const { window } = new JSDOM('<!doctype html><body></body>');
  const { document } = window;
  const E = (tag, attrs, children = []) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
    el.append(...[children].flat(Infinity).filter((x) => x != null && x !== false));
    return el;
  };
  const staged = [];
  const impl = {
    get_schedule: () => serverSchedule(),
    set_schedule: (...args) => { staged.push(args); return { ok: true, staged: true }; },
    servers: servers || (() => ({ servers: [ { id: '15525', name: 'Bhubaneswar', sponsor: 'Jio', distance: 2 }, { id: '29482', name: 'Bhubaneswar', sponsor: 'Wefe', distance: 0 } ] }))
  };
  const rpc = { declare: ({ method, expect }) => (...args) => Promise.resolve().then(() => impl[method]?.(...args)).then((r) => { const k = expect && Object.keys(expect)[0]; return k && k !== '' && r && typeof r === 'object' ? r[k] : r; }) };
  const dom = { content: (el, c) => el.replaceChildren(...[c].flat().filter((x) => x != null)) };
  const baseclass = { extend: (o) => o };
  const data = { fmtMbit: String, ago: String, fmtDateTime: String, vHHMM: () => true };
  const mod = Function('baseclass', 'dom', 'rpc', 'data', 'E', '_', 'window', 'document', source)(
    baseclass, dom, rpc, data, E, (s) => s, window, document);
  /* a minimal stand-in for cortex.set Form: values can be changed by the test */
  class Form {
    constructor() { this.v = {}; this.node = E('div'); }
    check(k, _l, v) { this.v[k] = v; }
    fold() { this.foldButton = document.createElement('button'); }
    select(k, _l, v, choices, o) { const ctl = E('select'); for (const [val, text] of choices || []) ctl.append(E('option', { value: val }, [ text ])); ctl.value = v; this.ctls = { ...(this.ctls || {}), [k]: ctl }; this.v[k] = v; this.node.append(ctl); if (o?.help) this.node.append(o.help); return { ctl }; }
    input(k, _l, v) { this.v[k] = v; }
    values() { return { ...this.v }; }
    validate() { return true; }
    refresh() {}
  }
  let form;
  const set = { Form: class extends Form { constructor() { super(); form = this; } }, info: (c) => E('div', {}, [c]), table: () => E('div') };
  return { mod, set, staged, form: () => form, document };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const base = { enabled: true, interval: 'daily', hours: 6, time: '05:30', weekday: 0 };

test('Save stages the schedule when the router still has the loaded one', async () => {
  const t = load(() => ({ ...base }));
  const nodes = t.mod.settings(t.set, { ...base }, [], () => {});
  t.form().v.time = '09:00';
  const row = nodes.find((n) => n && n.querySelector && n.querySelector('button'));
  const btn = row.querySelector('button');
  btn.click();
  await flush(); await flush();
  assert.equal(t.staged.length, 1);
  assert.equal(t.staged[0][3], '09:00');
});

test('Save refuses to overwrite a schedule changed in another tab', async () => {
  const t = load(() => ({ ...base, time: '08:00' }));
  const nodes = t.mod.settings(t.set, { ...base }, [], () => {});
  t.form().v.time = '09:00';
  const row = nodes.find((n) => n && n.querySelector && n.querySelector('button'));
  const btn = row.querySelector('button');
  btn.click();
  await flush(); await flush();
  assert.equal(t.staged.length, 0);
  assert.match(row.textContent, /changed somewhere else/);
});

test('a damaged settings file is reported and Save does not stage over it', async () => {
  const t = load(() => ({ ...base, damaged: true }));
  const nodes = t.mod.settings(t.set, { ...base, damaged: true }, [], () => {});
  assert.match(nodes[0].textContent, /cannot be read/);
  t.form().v.time = '09:00';
  nodes.find((n) => n && n.querySelector && n.querySelector('button')).querySelector('button').click();
  await flush(); await flush();
  assert.equal(t.staged.length, 0);
  assert.match(nodes.find((n) => n && n.querySelector && n.querySelector('button')).textContent, /cannot be saved/);
});

test('server choice is under Advanced, saved with the schedule and survives reload', async () => {
  const t = load(() => ({ ...base, server: '29482' }));
  const nodes = t.mod.settings(t.set, { ...base, server: '29482' }, [], () => {});
  t.form().foldButton.click();
  await flush(); await flush();
  const ctl = t.form().ctls.server;
  assert.ok(ctl);
  assert.equal(ctl.value, '29482');
  assert.ok([...ctl.options].some((o) => o.value === '15525' && /Jio/.test(o.textContent) && /2 km/.test(o.textContent)));
  t.form().v.time = '09:00';
  const btn = nodes.find((n) => n && n.querySelector && n.querySelector('button')).querySelector('button');
  btn.click();
  await flush(); await flush();
  assert.equal(t.staged.length, 1);
  assert.equal(t.staged[0][5], '29482');
});

test('a saved server missing from the list falls back to Automatic with a note', async () => {
  const t = load(() => ({ ...base, server: '99999' }));
  const nodes = t.mod.settings(t.set, { ...base, server: '99999' }, [{ time: 1, down: 10, up: 5, serverFallback: '99999' }], () => {});
  t.form().foldButton.click();
  await flush(); await flush();
  assert.match(nodes.map((n) => n?.textContent || '').join(' '), /not in the current list/);
  assert.match(nodes.map((n) => n?.textContent || '').join(' '), /automatic server was used/);
});

test('server list failure is reported and only Automatic is offered', async () => {
  const t = load(() => ({ ...base }), () => { throw new Error('offline'); });
  t.mod.settings(t.set, { ...base }, [], () => {});
  t.form().foldButton.click();
  await flush(); await flush();
  assert.match(t.form().node.textContent, /server list could not be loaded/);
});

test('the server list is not requested until Advanced is opened', async () => {
  let asked = 0;
  const t = load(() => ({ ...base }), () => { asked++; return { servers: [] }; });
  t.mod.settings(t.set, { ...base }, [], () => {});
  await flush();
  assert.equal(asked, 0);
  t.form().foldButton.click();
  t.form().foldButton.click();
  await flush();
  assert.equal(asked, 1);
});


test('a server picked while the list loads is not overwritten', async () => {
  let release;
  const pending = new Promise((r) => { release = r; });
  const t = load(() => ({ ...base, server: '29482' }), () => pending);
  t.mod.settings(t.set, { ...base, server: '29482' }, [], () => {});
  t.form().foldButton.click();
  const ctl = t.form().ctls.server;
  ctl.value = '';
  release({ servers: [ { id: '15525', name: 'Bhubaneswar', sponsor: 'Jio', distance: 2 }, { id: '29482', name: 'Bhubaneswar', sponsor: 'Wefe', distance: 0 } ] });
  await flush(); await flush();
  assert.equal(ctl.value, '');
});

test('a failed server list is retried when Advanced is opened again', async () => {
  let asked = 0;
  const t = load(() => ({ ...base }), () => {
    asked++;
    if (asked == 1) throw new Error('offline');
    if (asked == 2) return { servers: [] };
    return { servers: [ { id: '15525', name: 'Bhubaneswar', sponsor: 'Jio', distance: 2 } ] };
  });
  t.mod.settings(t.set, { ...base }, [], () => {});
  t.form().foldButton.click();
  await flush(); await flush();
  assert.match(t.form().node.textContent, /server list could not be loaded/);
  t.form().foldButton.click();
  await flush(); await flush();
  assert.equal(asked, 2);
  assert.match(t.form().node.textContent, /server list could not be loaded/);
  t.form().foldButton.click();
  await flush(); await flush();
  assert.equal(asked, 3);
  t.form().foldButton.click();
  await flush();
  assert.equal(asked, 3);
  assert.ok([...t.form().ctls.server.options].some((o) => o.value === '15525'));
});
