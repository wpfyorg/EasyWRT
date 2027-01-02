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

function makeCap(items, active, onchange) {
  const group = tag('div', { class: 'u-cap', role: 'group' });
  items.forEach((it) => {
    const button = tag('button', { type: 'button', class: it.id == active ? 'active' : '', 'aria-pressed': String(it.id == active), click: () => {
      Array.from(group.children).forEach((b, i) => {
        const selected = items[i].id == it.id;
        b.classList.toggle('active', selected);
        b.setAttribute('aria-pressed', String(selected));
      });
      onchange(it.id);
    } }, [ it.label ]);
    group.append(button);
  });
  return group;
}

function withClientEnv(fn) {
  const saved = { cap: env.cui.cap, client: env.cui.client, store: env.cui.store, fmtBytes: env.data.fmtBytes, fmtRate: env.data.fmtRate };
  env.cui.cap = makeCap;
  env.cui.client = c => tag('span', { class: 'u-client-glyph' }, [ c.display || c.mac || '' ]);
  env.cui.store = () => ['clients'];
  env.data.fmtBytes = n => `${n} B`;
  env.data.fmtRate = n => `${n} bps`;
  try { return fn(); } finally {
    Object.assign(env.cui, { cap: saved.cap, client: saved.client, store: saved.store });
    env.data.fmtBytes = saved.fmtBytes;
    env.data.fmtRate = saved.fmtRate;
  }
}

test('Top Devices widget toggles Data and Live Speed in the existing card', () => {
  withClientEnv(() => {
    const modes = [];
    const v = {
      topDevModeChanged: (mode) => modes.push(mode),
      snap: { radios: [], clients: [
        { mac: 'AA:00:00:00:00:01', display: 'Alpha', online: true, kind: 'laptop', rx_bytes: 100, tx_bytes: 50, down: 8, up: 2 },
        { mac: 'AA:00:00:00:00:02', display: 'Beta', online: true, kind: 'phone', rx_bytes: 20, tx_bytes: 30, down: 100, up: 50 },
        { mac: 'AA:00:00:00:00:03', display: 'Offline', online: false, kind: 'tv', rx_bytes: 999, tx_bytes: 999, down: 999, up: 999 }
      ] },
      widgets: tag('div')
    };
    widgets.draw(v);
    const cards = v.widgets.querySelectorAll('.u-dtop.clients');
    assert.equal(cards.length, 1);
    const card = cards[0];
    const cap = card.querySelector('header .u-cap');
    assert.ok(cap);
    assert.equal(cap.getAttribute('aria-label'), 'Top Devices mode');
    const [ dataBtn, liveBtn ] = [ ...cap.querySelectorAll('button') ];
    assert.equal(dataBtn.textContent, 'Data');
    assert.equal(liveBtn.textContent, 'Live Speed');
    assert.equal(dataBtn.classList.contains('active'), true);
    assert.equal(dataBtn.getAttribute('aria-pressed'), 'true');
    const names = () => [ ...card.querySelectorAll('.u-tile-l') ].map(x => x.textContent);
    const stats = () => [ ...card.querySelectorAll('.u-tile-stat') ].map(x => x.textContent);
    assert.deepEqual(names(), ['Alpha', 'Beta']);
    assert.deepEqual(stats(), ['150 B', '50 B']);
    assert.equal(card.querySelector('.u-tile-i').getAttribute('href'), 'admin/clients#client=AA:00:00:00:00:01');
    assert.equal(card.querySelector('.u-tile-i').getAttribute('data-mac'), 'AA:00:00:00:00:01');

    liveBtn.click();
    assert.equal(v.topDevMode, 'live');
    assert.deepEqual(modes, ['live']);
    assert.equal(liveBtn.classList.contains('active'), true);
    assert.equal(liveBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(dataBtn.classList.contains('active'), false);
    assert.deepEqual(names(), ['Beta', 'Alpha']);
    assert.deepEqual(stats(), ['150 bps', '10 bps']);
    assert.equal(v.widgets.querySelectorAll('.u-dtop.clients').length, 1);
  });
});

test('Top Devices says Approximate in its title with hardware offloading', () => {
  withClientEnv(() => {
    const v = { snap: { radios: [], clients: [], offload: true }, widgets: tag('div') };
    widgets.draw(v);
    assert.equal(v.widgets.querySelector('.u-dtop.clients header > span').textContent, 'Top Devices · Approximate');
  });
});

test('Top Devices shows empty, unavailable, measuring and idle states', () => {
  withClientEnv(() => {
    const render = (extra, clients) => {
      const v = { snap: { radios: [], clients: clients || [] }, widgets: tag('div'), ...extra };
      widgets.draw(v);
      return v.widgets.querySelector('.u-dtop.clients');
    };
    assert.match(render({ topDevMode: 'data' }, []).textContent, /No Active Clients/);
    assert.match(render({ topDevMode: 'live' }, []).textContent, /No Active Clients/);
    const online = [{ mac: 'AA:00:00:00:00:01', display: 'Alpha', online: true, rx_bytes: 10, tx_bytes: 5, down: null, up: null }];
    assert.match(render({ topDevMode: 'live', trafficAvailable: false }, online).textContent, /Traffic usage reporting is not installed/);
    assert.match(render({ topDevMode: 'live', nlbwMissing: [ 'nlbwmon' ] }, online).textContent, /Traffic usage reporting is not installed/);
    assert.match(render({ topDevMode: 'live', trafficAvailable: true }, online).textContent, /Measuring live speed…/);
    const idle = [{ mac: 'AA:00:00:00:00:01', display: 'Alpha', online: true, rx_bytes: 10, tx_bytes: 5, down: 0, up: 0 }];
    const idleCard = render({ topDevMode: 'live', trafficAvailable: true }, idle);
    assert.equal(idleCard.querySelectorAll('.u-tile-i').length, 1);
    assert.equal(idleCard.querySelector('.u-tile-stat').textContent, '0 bps');
    const noMac = [{ display: 'Mystery', online: true, rx_bytes: 10, tx_bytes: 5 }];
    const card = render({ topDevMode: 'data' }, noMac);
    const tile = card.querySelector('.u-tile-i');
    assert.equal(tile.getAttribute('href'), 'admin/clients');
    assert.equal(tile.getAttribute('data-mac'), null);
  });
});

test('Top Devices keeps tile focus and skips unchanged DOM updates', () => {
  withClientEnv(() => {
    const client = { mac: 'AA:00:00:00:00:01', display: 'Alpha', online: true, kind: 'laptop', rx_bytes: 100, tx_bytes: 50, down: 10, up: 5 };
    const v = { topDevMode: 'live', snap: { radios: [], clients: [ client ] }, widgets: tag('div') };
    window.document.body.append(v.widgets);
    widgets.draw(v);
    const body = v.clientsBody;
    const tile = body.querySelector('.u-tile-i');
    tile.focus();
    assert.equal(window.document.activeElement, tile);
    const writes = [];
    const original = env.dom.content;
    env.dom.content = (node, children) => { writes.push(node); return original(node, children); };
    try {
      widgets.updateClients(v);
      assert.equal(writes.length, 0);
      assert.equal(body.querySelector('.u-tile-i'), tile);
      client.rx_bytes = 200;
      client.down = 20;
      widgets.updateClients(v);
      assert.equal(writes.length, 1);
      const next = body.querySelector('.u-tile-i');
      assert.notEqual(next, tile);
      assert.equal(next.querySelector('.u-tile-stat').textContent, '25 bps');
      assert.equal(window.document.activeElement, next);
      assert.equal(window.document.activeElement.getAttribute('data-mac'), client.mac);
      client.kind = 'phone';
      widgets.updateClients(v);
      assert.equal(writes.length, 2);
    } finally { env.dom.content = original; v.widgets.remove(); }
  });
});

test('Top Devices moves focus to the selected mode when a focused client leaves', () => {
  withClientEnv(() => {
    const client = { mac: 'AA:00:00:00:00:01', display: 'Alpha', online: true, kind: 'laptop', rx_bytes: 100, tx_bytes: 50, down: 10, up: 5 };
    const v = { topDevMode: 'live', snap: { radios: [], clients: [ client ] }, widgets: tag('div') };
    window.document.body.append(v.widgets);
    try {
      widgets.draw(v);
      const tile = v.clientsBody.querySelector('.u-tile-i');
      tile.focus();
      client.online = false;
      widgets.updateClients(v);
      const liveBtn = v.widgets.querySelector('[data-topdev-mode="live"]');
      assert.equal(window.document.activeElement, liveBtn);
      assert.equal(liveBtn.getAttribute('aria-pressed'), 'true');
    } finally { v.widgets.remove(); }
  });
});

test('Top Devices keeps toggle button focus across redraws', () => {
  withClientEnv(() => {
    const v = { snap: { radios: [], clients: [
      { mac: 'AA:00:00:00:00:01', display: 'Alpha', online: true, kind: 'laptop', rx_bytes: 100, tx_bytes: 50, down: 8, up: 2 }
    ] }, widgets: tag('div') };
    window.document.body.append(v.widgets);
    try {
      widgets.draw(v);
      const liveBtn = [...v.widgets.querySelectorAll('.u-dtop.clients .u-cap button')].find(b => b.textContent === 'Live Speed');
      liveBtn.focus();
      assert.equal(window.document.activeElement, liveBtn);
      widgets.draw(v);
      const next = [...v.widgets.querySelectorAll('.u-dtop.clients .u-cap button')].find(b => b.textContent === 'Live Speed');
      assert.notEqual(next, liveBtn);
      assert.equal(window.document.activeElement, next);
      assert.equal(next.getAttribute('data-topdev-mode'), 'live');
    } finally { v.widgets.remove(); }
  });
});

test('Top Devices shows live speed unavailable instead of stale rates', () => {
  withClientEnv(() => {
    const online = [{ mac: 'AA:00:00:00:00:01', display: 'Alpha', online: true, rx_bytes: 10, tx_bytes: 5, down: 800, up: 200 }];
    const v = { topDevMode: 'live', trafficAvailable: true, liveRatesFailed: true, snap: { radios: [], clients: online }, widgets: tag('div') };
    widgets.draw(v);
    const card = v.widgets.querySelector('.u-dtop.clients');
    assert.match(card.textContent, /Live speed unavailable/);
    assert.equal(card.querySelectorAll('.u-tile-i').length, 0);
  });
});

test('Top Devices notices a client kind change even when the vendor is set', () => {
  withClientEnv(() => {
    const client = { mac: 'AA:00:00:00:00:01', display: 'Alpha', online: true, vendor: 'Acme', kind: 'laptop', rx_bytes: 10, tx_bytes: 5 };
    const v = { topDevMode: 'data', snap: { radios: [], clients: [ client ] }, widgets: tag('div') };
    widgets.draw(v);
    const writes = [];
    const original = env.dom.content;
    env.dom.content = (node, children) => { writes.push(node); return original(node, children); };
    try {
      widgets.updateClients(v);
      assert.equal(writes.length, 0);
      client.kind = 'phone';
      widgets.updateClients(v);
      assert.equal(writes.length, 1);
    } finally { env.dom.content = original; }
  });
});
