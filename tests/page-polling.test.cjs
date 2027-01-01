'use strict';
const fs = require('fs'), path = require('path'), test = require('node:test'), assert = require('node:assert');
const root = path.join(__dirname, '..', 'overlay/www/luci-static/resources');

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
    'luci-rpc.getHostHints': { 'aa:bb:cc:dd:ee:01': { name: 'old', ipaddrs: [ '192.168.1.2' ] } },
    'luci-rpc.getDHCPLeases': { dhcp_leases: [], dhcp6_leases: [] },
    'luci.getBuiltinEthernetPorts': [],
    'uci.get': { values: {} },
    'file.list': { entries: [] },
    'file.read': { data: '' },
    'file.exec': { code: 0, stdout: '{"columns":[],"data":[]}' },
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
  const env = {
    baseclass, models: { lookup: () => null }, rpc, poll: { add: () => ({ stop() {} }) }, uci: {}, L, window: {}, document: {}, Date: FakeDate,
    _: (s) => s, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: () => 0,
    getComputedStyle: () => ({ getPropertyValue: () => '' }), confirm: () => false,
    Intl, Math, JSON, Object, Array, String, Number, RegExp, Promise, Set, Map, Error, isNaN, parseInt, parseFloat
  };
  const src = fs.readFileSync(path.join(root, 'cortex/data.js'), 'utf8')
    .replace(/^'require [^']+';$/gm, '')
    .replace(/^'require ([^']+) as ([^']+)';$/gm, '');
  const names = Object.keys(env), vals = Object.values(env);
  const data = Function(...names, src)(...vals);
  return { data, calls, fixtures, setNow: (t) => { now = t; }, count: (m) => calls.filter((c) => c.m === m).length };
}

test('concurrent callers share one answer and polling reuses it until the slow TTL', async () => {
  const h = loadData();
  const [ a, b ] = await Promise.all([ h.data.info(true), h.data.info(true) ]);
  assert.deepEqual(a, b);
  assert.equal(h.count('system.info'), 1, 'two callers, one request');
  await h.data.info(true);
  assert.equal(h.count('system.info'), 1, 'poll reuses cached system info');
  h.setNow(15000);
  await h.data.info(true);
  assert.equal(h.count('system.info'), 1, 'still cached at 15 s');
  h.setNow(30000);
  const c = await h.data.info(true);
  assert.equal(h.count('system.info'), 2, 'refetched at 30 s');
  assert.deepEqual(c, a);
});

test('concurrent page loads share slow fields in flight', async () => {
  const h = loadData();
  await Promise.all([
    h.data.load(true, { bandwidth: false }),
    h.data.load(true, { bandwidth: false })
  ]);
  for (const m of [ 'system.info', 'system.board', 'luci-rpc.getNetworkDevices', 'luci-rpc.getDHCPLeases', 'luci-rpc.getHostHints' ])
    assert.equal(h.count(m), 1, `${m} fetched once for two concurrent loads`);
});

test('saving an alias invalidates identity and non-polling loads bypass cached fields', async () => {
  const h = loadData({
    'session.access': { access: true },
    'cortex.clientid.list': () => ({ clients: { 'AA:BB:CC:DD:EE:01': { name: 'old' } }, rates: {}, now: 0, token: 't1' }),
    'cortex.clientid.list_lite': () => ({ rates: {}, now: 0, token: 't1' })
  });
  const first = await h.data.load(true, { bandwidth: false });
  assert.equal(first.clients.find((c) => c.mac === 'AA:BB:CC:DD:EE:01').name, 'old');
  assert.equal(h.count('cortex.clientid.list'), 1, 'full identity list fetched once');
  await h.data.load(true, { bandwidth: false });
  h.setNow(15000);
  await h.data.load(true, { bandwidth: false });
  assert.equal(h.count('cortex.clientid.list_lite'), 1, 'lite poll cached for 20 s');
  h.setNow(20000);
  await h.data.load(true, { bandwidth: false });
  assert.equal(h.count('cortex.clientid.list_lite'), 2, 'lite poll refetched after 20 s');

  h.fixtures['cortex.clientid.list'] = () => ({ clients: { 'AA:BB:CC:DD:EE:01': { name: 'new' } }, rates: {}, now: 0, token: 't2' });
  h.fixtures['cortex.clientid.list_lite'] = () => ({ rates: {}, now: 0, token: 't2' });
  await h.data.setAlias('AA:BB:CC:DD:EE:01', 'new', {});
  const after = await h.data.load(true, { bandwidth: false });
  assert.equal(after.clients.find((c) => c.mac === 'AA:BB:CC:DD:EE:01').name, 'new', 'new alias shown at once');
  assert.equal(h.count('cortex.clientid.list'), 2, 'save invalidated the full list cache');

  const before = h.count('system.info');
  await h.data.info(false);
  assert.equal(h.count('system.info'), before + 1, 'non-polling load always asks the router');
});

test('a failed call is not cached and the next caller retries', async () => {
  let fail = true;
  const h = loadData({
    'system.info': () => {
      if (fail) throw new Error('rpcd busy');
      return { uptime: 99 };
    }
  });
  assert.deepEqual(await h.data.info(true), {}, 'failure falls back for this caller');
  assert.equal(h.count('system.info'), 1);
  fail = false;
  const ok = await h.data.info(true);
  assert.equal(ok.uptime, 99, 'next call retries instead of returning the cached failure');
  assert.equal(h.count('system.info'), 2);
});

test('chart card polls through data.poll so hidden tabs stop asking', () => {
  const src = fs.readFileSync(path.join(root, 'cortex/chart.js'), 'utf8');
  assert.match(src, /handle\s*=\s*data\.poll\(fn, opts\.poll\)/);
  assert.doesNotMatch(src, /poll\.add\(/);
});
