const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM} = require('jsdom');
const root = path.join(__dirname, '../overlay/www/luci-static/resources/cortex');
const {window} = new JSDOM('<!doctype html><body></body>');
const {document} = window;
function tag(name, attrs, children=[], ns) {
  const el = ns ? document.createElementNS(ns, name) : document.createElement(name);
  for (const [k,v] of Object.entries(attrs || {})) if (typeof v === 'function') el.addEventListener(k,v); else if (v != null) el.setAttribute(k, v);
  el.append(...[].concat(children));
  return el;
}
const env = {baseclass: {extend: x=>x}, E:tag, L:{url: x=>x}, _:x=>x,
  data:{BAND:{},svgEl: (name,attrs) => tag(name,attrs,[],'http://www.w3.org/2000/svg')}, cui:{icon: () => tag('svg')}};
function load(name, deps = env) {
  return new Function(...Object.keys(deps), `String.prototype.format ||= function (n) { return this.replace(/%[sd]/, n); };\n` + fs.readFileSync(path.join(root,name+'.js'),'utf8'))(...Object.values(deps));
}
env.marks = load('marks');
env.brands = load('brands');
env.recognition = load('recognition');
const api = {};
env.rpc = {declare: ({method}) => (...args) => api[method](...args)};
env.window = window;
env.dom = {content: (node,children) => node.replaceChildren(...children)};
env.cui.svgEl = env.data.svgEl;
env.dnsActivity = load('activity');
const widgets = load('dashw');
test('latency uses bundled marks for known hosts even without a favicon', () => {
  const source = fs.readFileSync(path.join(root, 'latency.js'), 'utf8');
  const avatar = new Function(...Object.keys(env), source.slice(0, source.indexOf('return baseclass.extend({')) + 'return avatar;')(...Object.values(env));
  for (const host of ['1.1.1.1', 'cloudflare.com', '8.8.8.8', 'google.com', 'microsoft.com']) {
    const node = avatar({ host, icon: { state: 'failed' } });
    assert.ok(node.querySelector('.ew-mark'), host);
  }
  assert.equal(avatar({ host: 'other.example', name: 'Google' }).textContent, 'G');
});
test('a selected device image falls back to its glyph on failure', () => {
  const data = { ...env.data, icon: name => tag('span', {}, [name]), devImage: dev => dev?.id ? { src: '/device.png' } : null,
    artName: kind => kind == 'generic' ? 'unknown' : kind, deviceArt: kind => tag('span', {}, [`p-${kind}`]) };
  const ui = load('ui', { ...env, data });
  const client = { kind: 'tablet', ident: { override: true }, dev: { id: 7 } };
  const box = tag('div', {}, [ui.client(client)]);
  assert.equal(box.firstChild.getAttribute('referrerpolicy'), 'no-referrer');
  box.firstChild.dispatchEvent(new window.Event('error'));
  assert.equal(box.textContent, 'p-tablet');
  assert.equal(ui.client({ ...client, dev: null }).textContent, 'p-tablet');
  assert.equal(ui.client({ ...client, dev: null }, 16).textContent, 'd-tablet');
});
test('old device widget becomes AdGuard totals without turning missing data into zero', () => {
  env.cui.store = () => ['devices','apps','sites'];
  assert.deepEqual(widgets.layout(), ['adguard','apps']);
  const card = widgets.guardCard({source:'adguard',available:true,guard:{since:1000,queries:200,blocked:30}});
  assert.deepEqual([...card.querySelectorAll('dd')].map(e => e.textContent),['200','30','15.0%']);
  assert.equal(card.querySelector('header a'),null);
  assert.equal(card.querySelectorAll('dt svg').length,3);
  assert.equal(widgets.guardCard({source:'adguard',stale:true}).querySelectorAll('dd').length,0);
});
test('dashboard uses connected AdGuard totals instead of mixing in logged counts', () => {
  const stats = {queries: 240, blocked: 60, adult: 0, threats: 1, history: {queries: Array(24).fill(10)}};
  const card = widgets.guardCard({source:'adguard',available:true,guard:{queries:50,blocked:20}}, {info:{profile:'adguardhome',stats}});
  assert.deepEqual([...card.querySelectorAll('.ew-total strong')].map(n => n.textContent), ['240','60','1','0']);
  assert.equal(card.querySelectorAll('.ew-spark span').length,24);
  assert.equal(card.querySelector('a').getAttribute('href'),'admin/settings/protection');
  assert.match(card.textContent,/25%/);
  assert.doesNotMatch(card.textContent,/Logged since/);
});
test('dashboard uses local artwork and actual DNS queries rather than invented device counts', () => {
  const apps = ['Google','GitHub','Microsoft','ChatGPT','YouTube','WhatsApp','Apple'].map((name,i)=>({name,queries:i+1}));
  const card = widgets.topCard({snap:{},activity:{available:true,apps}}, 'apps', [], widgets.names());
  const tiles = [...card.querySelectorAll('.u-tile-i')];
  assert.equal(tiles.length,7);
  tiles.forEach((tile,i) => {
    assert.ok(tile.querySelector('.ew-mark'));
    assert.equal(tile.querySelector('.u-tile-l').textContent, apps[i].name);
    assert.equal(tile.querySelector('.u-tile-stat').textContent, i ? `${i+1} queries` : '1 query');
    assert.equal(tile.getAttribute('href'),'admin/settings/activity#apps');
    if (tile.querySelector('img')) assert.match(tile.querySelector('img').src,/\/luci-static\/easywrt\/marks\/[0-9a-f]{12}\.png$/);
  });
  assert.equal(tiles[0].querySelectorAll('svg path').length,4);
  assert.equal(tiles[4].querySelector('.ew-mark').style.background,'rgb(255, 0, 0)');
});
test('independent cards share protection reads and confirm changes', async () => {
  const v = {snap:{clients:[],radios:[]},widgets:tag('div')};
  const tick = () => new Promise(resolve => setImmediate(resolve));
  let reads = 0, enabled = true;
  const changes = [];
  api.engine = async () => { reads++; return {profile:'adguardhome',available:true,enabled}; };
  api.toggle = async value => { changes.push(value); enabled = value; return {ok:true}; };
  env.cui.store = () => ['aps','clients','apps','adguard'];
  widgets.draw(v); widgets.draw(v); await tick(); widgets.draw(v);
  assert.equal(reads,1);
  assert.deepEqual([...v.widgets.querySelectorAll('.u-w-half header > span')].map(e => e.textContent),
    ['Top APs','Top Devices','Top Apps ›','AdGuard Home']);
  const button = () => v.widgets.querySelector('header [role=switch]');
  assert.ok(button().querySelector('.ew-guard-track'));
  assert.equal(v.widgets.querySelector('.ew-guard header a'),null);
  window.confirm = () => false;
  button().click(); assert.deepEqual(changes,[]);
  window.confirm = () => true;
  button().click(); button().click(); await tick();
  assert.deepEqual(changes,[false]);
  assert.equal(button().getAttribute('aria-checked'),'false');
  assert.equal(reads,2);
  env.cui.store = () => ['clients','aps'];
  widgets.draw(v);
  assert.equal(v.widgets.children.length,2);
  assert.equal(v.widgets.firstChild.querySelector('header').textContent,'Top Devices');
});
test('only available blocking engines have a switch', () => {
  const card = (profile,enabled,available=true) => widgets.guardCard(null,{info:{profile,enabled,available}});
  assert.ok(card('adblock-fast',false).querySelector('header svg'));
  assert.ok(card('adblock-fast',false).querySelector('button'));
  assert.equal(card('adguardhome',null).querySelector('button'),null);
  assert.equal(card('adguardhome',true,false).querySelector('button'),null);
  for (const profile of ['dnsproxy','https-dns-proxy']) assert.ok(card(profile,true).querySelector('button'));
  assert.equal(card('none',true).querySelector('button'),null);
});

test('AdGuard dependency errors name the missing router package instead of asking to connect', () => {
  const card = widgets.guardCard(null, { info: {
    profile: 'adguardhome', configured: true, enabled: null, available: false,
    error: 'dependency', missing: ['ucode-mod-socket']
  } });
  assert.match(card.textContent, /ucode-mod-socket/);
  assert.match(card.textContent, /missing router package/i);
  assert.match(card.textContent, /Configured on/);
  assert.doesNotMatch(card.textContent, /connect to manage/);
  assert.equal(card.querySelector('button'), null);
});

test('read-only protection shows state without a switch or toggle RPC', async () => {
  const tick = () => new Promise(resolve => setImmediate(resolve));
  let reads = 0, toggles = 0;
  api.engine = async () => {
    reads++;
    return { profile: 'adguardhome', available: true, enabled: true,
      stats: { queries: 240, blocked: 60, adult: 0, threats: 1, history: { queries: Array(24).fill(10) } } };
  };
  api.toggle = async () => { toggles++; return { ok: true }; };
  env.cui.store = () => ['adguard'];
  const v = { snap: { clients: [], radios: [] }, widgets: tag('div'), protectionRoute: true, protectionWritable: false };
  widgets.draw(v); await tick(); widgets.draw(v);
  assert.ok(v.widgets.querySelector('.ew-guard'));
  assert.equal(v.widgets.querySelector('.ew-guard-switch'), null);
  assert.equal(v.widgets.querySelector('[role=switch]'), null);
  assert.match(v.widgets.textContent, /Protection on/);
  assert.equal(toggles, 0);
  assert.ok(reads >= 1);
  const fast = widgets.guardCard(null, { info: { profile: 'adblock-fast', enabled: false, available: true } }, () => {}, false);
  assert.equal(fast.querySelector('button'), null);
  assert.match(fast.textContent, /Protection off/);
});

test('writable protection still toggles for an authorized admin', async () => {
  const tick = () => new Promise(resolve => setImmediate(resolve));
  let enabled = true;
  const changes = [];
  api.engine = async () => ({ profile: 'adguardhome', available: true, enabled });
  api.toggle = async value => { changes.push(value); enabled = value; return { ok: true }; };
  env.cui.store = () => ['adguard'];
  const v = { snap: { clients: [], radios: [] }, widgets: tag('div'), protectionRoute: true, protectionWritable: true };
  widgets.draw(v); await tick(); widgets.draw(v);
  const button = () => v.widgets.querySelector('header [role=switch]');
  assert.ok(button());
  window.confirm = () => true;
  button().click(); await tick();
  assert.deepEqual(changes, [false]);
  assert.equal(button().getAttribute('aria-checked'), 'false');
});


test('protection card keeps status and dependency warning without DNS activity', () => {
  const enabled = widgets.guardCard(null, { info: { profile: 'adguardhome', enabled: true, available: true } }, () => {}, true, { dnsActivity: null });
  assert.match(enabled.textContent, /Protection on/);
  assert.ok(enabled.querySelector('button[role=switch]'));
  const readOnly = widgets.guardCard(null, { info: { profile: 'adguardhome', enabled: true, available: true } }, () => {}, false, { dnsActivity: null });
  assert.match(readOnly.textContent, /Protection on/);
  assert.equal(readOnly.querySelector('button'), null);
  const dependency = widgets.guardCard(null, { info: {
    profile: 'adguardhome', configured: true, enabled: null, available: false,
    error: 'dependency', missing: ['ucode-mod-socket']
  } }, () => {}, true, { dnsActivity: null });
  assert.match(dependency.textContent, /ucode-mod-socket/);
  assert.match(dependency.textContent, /Configured on/);
});
