'use strict';
const fs = require('fs'), path = require('path'), test = require('node:test'), assert = require('node:assert');
const root = path.join(__dirname, '..', 'overlay/www/luci-static/resources');

function fakeDocument() {
  const listeners = new Map();
  return {
    hidden: false,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    listenerCount(type) { return listeners.get(type)?.size ?? 0; },
    fire(type) { for (const fn of [...(listeners.get(type) || [])]) fn(); }
  };
}

function fakePoll() {
  const timers = new Map();
  let active = true;
  return {
    add(fn, seconds) { timers.set(fn, seconds); },
    remove(fn) { timers.delete(fn); },
    active: () => active,
    setActive(v) { active = v; },
    count: () => timers.size,
    tick() { return Promise.all([...timers.keys()].map((fn) => fn())); }
  };
}

function loadData(overrides = {}) {
  let now = 0;
  class FakeDate extends Date {
    constructor(...a) { super(...(a.length ? a : [ now ])); }
    static now() { return now; }
  }
  const calls = [];
  const fixtures = {
    'session.access': { access: false },
    'system.board': { hostname: 'Gateway' },
    'system.info': { uptime: 10 },
    'network.interface.dump': [],
    'network.wireless.status': {},
    'network.device.status': { up: true, statistics: {} },
    'luci-rpc.getNetworkDevices': {},
    'luci-rpc.getWirelessDevices': {},
    'luci-rpc.getHostHints': {},
    'luci-rpc.getDHCPLeases': { dhcp_leases: [], dhcp6_leases: [] },
    'luci.getBuiltinEthernetPorts': [],
    'uci.get': { values: {} },
    'file.list': { entries: [] },
    'file.read': { data: '' },
    'file.exec': { code: 0, stdout: '{"columns":[],"data":[]}' },
    'easywrt.wireless.status': {},
    'cortex.clientid.list': { clients: {}, rates: {}, now: 0, token: 't1' },
    'cortex.clientid.list_lite': { rates: {}, now: 0, token: 't1' },
    'cortex.clientid.get_settings': { device_icons: false },
    'cortex.clientid.set_alias': { ok: true },
    ...overrides
  };
  const rpc = { declare: (spec) => async (...args) => {
    let m = `${spec.object}.${spec.method}`;
    if (m === 'cortex.clientid.list' && args[0] === 1) m = 'cortex.clientid.list_lite';
    calls.push({ m, args });
    const f = fixtures[m];
    if (typeof f === 'function') return f(...args);
    return JSON.parse(JSON.stringify(f ?? {}));
  } };
  const baseclass = { extend: (obj) => { const C = function () { return obj; }; Object.assign(C, obj); return C; } };
  const L = { env: { resource: '/resources', resource_version: '1' }, require: () => Promise.reject(new Error('optional')) };
  const document = fakeDocument();
  const poll = overrides.poll || fakePoll();
  const env = {
    baseclass, models: { lookup: () => null }, rpc, poll, uci: {}, L, window: {}, document, Date: FakeDate,
    _: (s) => s, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: () => 0,
    getComputedStyle: () => ({ getPropertyValue: () => '' }), confirm: () => false,
    Intl, Math, JSON, Object, Array, String, Number, RegExp, Promise, Set, Map, Error, isNaN, parseInt, parseFloat
  };
  const src = fs.readFileSync(path.join(root, 'cortex/data.js'), 'utf8')
    .replace(/^'require [^']+';$/gm, '')
    .replace(/^'require ([^']+) as ([^']+)$/gm, '');
  const names = Object.keys(env), vals = Object.values(env);
  const data = Function(...names, src)(...vals);
  return { data, calls, fixtures, document, poll, setNow: (t) => { now = t; }, count: (m) => calls.filter((c) => c.m === m).length };
}

test('concurrent callers share one answer and slow fields use the 60 s TTL', async () => {
  const h = loadData();
  const [ a, b ] = await Promise.all([ h.data.info(), h.data.info() ]);
  assert.deepEqual(a, b);
  assert.equal(h.count('system.info'), 1, 'two callers, one request');
  await h.data.info();
  assert.equal(h.count('system.info'), 2, 'system info is never cached between calls');

  h.setNow(0);
  await Promise.all([ h.data.load(true, { bandwidth: false }), h.data.load(true, { bandwidth: false }) ]);
  assert.equal(h.count('luci-rpc.getHostHints'), 1, 'concurrent loads share hints');
  h.setNow(5000);
  await h.data.load(true, { bandwidth: false });
  assert.equal(h.count('luci-rpc.getHostHints'), 1, 'hints cached within 60 s');
  h.setNow(60000);
  await h.data.load(true, { bandwidth: false });
  assert.equal(h.count('luci-rpc.getHostHints'), 2, 'hints refetched after 60 s');
});

test('a save during a running poll starts a fresh request and old answers do not overwrite the cache', async () => {
  let releaseOld;
  const oldBoard = new Promise((resolve) => { releaseOld = resolve; });
  let boardCalls = 0;
  const h = loadData({
    'system.board': () => (++boardCalls === 1 ? oldBoard : { hostname: 'new' })
  });
  const pollP = h.data.load(true, { bandwidth: false });
  while (boardCalls === 0) await new Promise((r) => setImmediate(r));

  const freshP = h.data.load(false, { bandwidth: false });
  const fresh = await freshP;
  assert.equal(fresh.board.hostname, 'new', 'non-polling load does not join the earlier poll');
  assert.equal(boardCalls, 2, 'non-polling load started its own request');

  releaseOld({ hostname: 'old' });
  const old = await pollP;
  assert.equal(old.board.hostname, 'old', 'old poll still answers its caller');

  const cached = await h.data.load(true, { bandwidth: false });
  assert.equal(cached.board.hostname, 'new', 'old answer did not overwrite the cache');
  assert.equal(boardCalls, 2, 'fresh answer stayed cached');
});

test('a save during a poll does not join stale hints and old answers stay out of the cache', async () => {
  let releaseOld;
  const oldHints = new Promise((resolve) => { releaseOld = resolve; });
  let calls = 0;
  const h = loadData({
    'luci-rpc.getHostHints': () => (++calls === 1 ? oldHints : { 'aa:bb:cc:dd:ee:01': { name: 'new' } })
  });
  const pollP = h.data.load(true, { bandwidth: false });
  while (calls === 0) await new Promise((r) => setImmediate(r));
  await h.data.load(false, { bandwidth: false });
  assert.equal(calls, 2, 'fresh load did not join the old poll');
  releaseOld({ 'aa:bb:cc:dd:ee:01': { name: 'old' } });
  await pollP;
  const cached = await h.data.hints(true);
  assert.equal(cached['aa:bb:cc:dd:ee:01'].name, 'new', 'old poll did not overwrite the fresh hints');
  assert.equal(calls, 2, 'fresh hints stayed cached');
});

test('data.load and data.ports share one ports request', async () => {
  let release;
  const h = loadData({ 'luci.getBuiltinEthernetPorts': () => new Promise((resolve) => { release = resolve; }) });
  const loadP = h.data.load(true, { bandwidth: false });
  while (h.count('luci.getBuiltinEthernetPorts') === 0) await new Promise((r) => setImmediate(r));
  const portsP = h.data.ports();
  release([]);
  await Promise.all([ loadP, portsP ]);
  assert.equal(h.count('luci.getBuiltinEthernetPorts'), 1, 'concurrent callers share ports');
});

test('saving an alias invalidates identity immediately and lite polls are not cached', async () => {
  const h = loadData({
    'session.access': { access: true },
    'luci-rpc.getHostHints': { 'aa:bb:cc:dd:ee:01': { name: 'old', ipaddrs: [ '192.168.1.2' ] } },
    'cortex.clientid.list': () => ({ clients: { 'AA:BB:CC:DD:EE:01': { name: 'old' } }, rates: {}, now: 0, token: 't1' }),
    'cortex.clientid.list_lite': () => ({ rates: {}, now: 0, token: 't1' })
  });
  const first = await h.data.load(true, { bandwidth: false });
  assert.equal(first.clients.find((c) => c.mac === 'AA:BB:CC:DD:EE:01').name, 'old');
  assert.equal(h.count('cortex.clientid.list'), 1, 'full identity list fetched once');
  await h.data.load(true, { bandwidth: false });
  h.setNow(15000);
  await h.data.load(true, { bandwidth: false });
  assert.equal(h.count('cortex.clientid.list_lite'), 2, 'lite poll fetched on every poll');

  h.fixtures['cortex.clientid.list'] = () => ({ clients: { 'AA:BB:CC:DD:EE:01': { name: 'new' } }, rates: {}, now: 0, token: 't2' });
  h.fixtures['cortex.clientid.list_lite'] = () => ({ rates: {}, now: 0, token: 't2' });
  await h.data.setAlias('AA:BB:CC:DD:EE:01', 'new', {});
  const after = await h.data.load(true, { bandwidth: false });
  assert.equal(after.clients.find((c) => c.mac === 'AA:BB:CC:DD:EE:01').name, 'new', 'new alias shown at once');
  assert.equal(h.count('cortex.clientid.list'), 2, 'save invalidated the full list cache');

  const before = h.count('system.info');
  await h.data.info();
  assert.equal(h.count('system.info'), before + 1, 'non-polling info always asks the router');
});

test('a failed call is not cached and the next caller retries', async () => {
  let fail = true;
  const h = loadData({
    'system.info': () => {
      if (fail) throw new Error('rpcd busy');
      return { uptime: 99 };
    }
  });
  assert.deepEqual(await h.data.info(), {}, 'failure falls back for this caller');
  assert.equal(h.count('system.info'), 1);
  fail = false;
  const ok = await h.data.info();
  assert.equal(ok.uptime, 99, 'next call retries instead of returning the cached failure');
  assert.equal(h.count('system.info'), 2);
});

test('data.poll returns a handle that stops the poller and removes its visibility listener', async () => {
  const h = loadData();
  let calls = 0;
  const handle = h.data.poll(() => { calls++; }, 5);
  assert.equal(h.poll.count(), 1);
  assert.equal(h.document.listenerCount('visibilitychange'), 1);

  h.document.hidden = true;
  h.setNow(10000);
  await h.poll.tick();
  assert.equal(calls, 0, 'hidden tick does nothing');
  h.document.hidden = false;
  h.setNow(11000);
  h.document.fire('visibilitychange');
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, 'becoming visible refreshes once');

  handle.stop();
  assert.equal(h.poll.count(), 0, 'poller removed');
  assert.equal(h.document.listenerCount('visibilitychange'), 0, 'visibility listener removed');
  h.document.fire('visibilitychange');
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, 'stopped poll does not run when the tab changes');
});

test('data.poll also works with demo-style poll.add returning a timer id', async () => {
  const h = loadData({
    poll: { add: () => 42 }
  });
  // clearInterval comes from the Function environment; the demo's numeric timer must not throw.
  const handle = h.data.poll(() => {}, 5);
  assert.equal(typeof handle.stop, 'function');
  handle.stop();
  assert.equal(h.document.listenerCount('visibilitychange'), 0);
});

test('chart cards poll through data.poll and stop through its handle', () => {
  const src = fs.readFileSync(path.join(root, 'cortex/chart.js'), 'utf8');
  assert.match(src, /handle\s*=\s*data\.poll\(fn, opts\.poll\)/);
  assert.match(src, /handle\?\.stop\(\)/);
  assert.doesNotMatch(src, /poll\.add\(/);
});

test('stale identity answers do not change device picture settings after a save', async () => {
  for (const viaLoad of [false, true]) {
    let release, listCalls = 0;
    const h = loadData({
      'session.access': { access: true },
      'cortex.clientid.list': () => {
        listCalls++;
        if (listCalls === 1) return new Promise((r) => { release = r; });
        return { clients: {}, rates: {}, now: 0, token: 't2' };
      }
    });
    const pending = viaLoad
      ? h.data.load(true, { bandwidth: false })
      : h.data.deviceIconsInfo();
    while (listCalls === 0) await new Promise((r) => setImmediate(r));
    await h.data.setIconOverride('AA:BB:CC:DD:EE:01', {});
    release({ clients: {}, rates: {}, now: 0, token: 't1', device_icons: true, fp_ok: true });
    if (viaLoad) await pending;
    else {
      const info = await pending;
      assert.equal(info.on, false, 'stale answer left pictures off');
      assert.equal(info.ready, false, 'stale answer left picture index not ready');
    }
    const after = await h.data.deviceIconsInfo();
    assert.equal(after.on, false, 'stale answer did not turn pictures on');
    assert.equal(after.ready, false, 'stale answer did not mark pictures ready');
  }
});

test('slow snapshot fields refresh after 15 s and a user refresh bypasses the cache', async () => {
  const h = loadData();
  await h.data.load(true, { bandwidth: false, slow: true });
  await h.data.load(true, { bandwidth: false, slow: true });
  assert.equal(h.count('system.info'), 1, 'polling reuses the slow info field');
  assert.equal(h.count('network.interface.dump'), 1, 'polling reuses slow interface fields');
  const devices = h.count('luci-rpc.getNetworkDevices');
  h.setNow(15000);
  await h.data.load(true, { bandwidth: false, slow: true });
  assert.equal(h.count('system.info'), 2, 'polling refreshes slow fields after 15 s');
  await h.data.load(false, { bandwidth: false, slow: true });
  assert.equal(h.count('system.info'), 3, 'non-polling load always reads fresh info');
  assert.equal(h.count('network.interface.dump'), 3, 'non-polling load always reads fresh interfaces');
  assert.ok(h.count('luci-rpc.getNetworkDevices') > devices, 'non-polling load also reads live counters');
});

test('Devices caches slow snapshot fields only on the periodic poll', () => {
  const src = fs.readFileSync(path.join(root, 'view/cortex/devices.js'), 'utf8');
  assert.equal((src.match(/snapshot\(true\)/g) || []).length, 1, 'only the poll passes true');
  assert.match(src, /data\.poll\(\(\) => snapshot\(true\)/);
  assert.match(src, /this\.snap = await snapshot\(false\)/, 'disconnect refreshes fresh data');
});
