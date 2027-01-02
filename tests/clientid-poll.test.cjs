// NODE_PATH=.work/tests/node_modules node --test tests/clientid-poll.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const overlay = path.join(root, 'overlay');
const MAC = 'AA:BB:CC:DD:EE:FF';

function ucodeBuilds() {
  const work = path.join(root, '.work');
  if (!fs.existsSync(work)) return [];
  return fs.readdirSync(work).filter(n => /^ctest/.test(n)).sort().flatMap(name => {
    const dir = path.join(work, name);
    const exe = path.join(dir, 'ucode');
    return fs.existsSync(exe) && fs.existsSync(path.join(dir, 'fs.so')) ? [{ dir, exe }] : [];
  });
}

function runList(build, tmp, driver) {
  const source = fs.readFileSync(path.join(overlay, 'usr/share/rpcd/ucode/cortex-clientid.uc'), 'utf8')
    .replace("const CONFIG = '/etc/config/cortex';", `const CONFIG = '${tmp}/cortex';`)
    .replace("return { 'cortex.clientid': methods };", driver);
  const runner = path.join(tmp, 'run.uc');
  fs.writeFileSync(runner, source);
  const res = spawnSync(build.exe, [
    '-L', path.join(build.dir, '*.so'),
    '-L', path.join(tmp, 'lib/*.uc'),
    '-L', path.join(root, 'overlay/usr/share/ucode/*.uc'),
    '-L', path.join(tmp, 'stub/*.uc'),
    runner,
  ], { encoding: 'utf8', timeout: 5000 });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim().split('\n').pop());
}

test('clientid list lite poll returns rates and a token, full reply keeps clients and old callers work', (t) => {
  const builds = ucodeBuilds();
  if (!builds.length) return t.skip('ucode build unavailable');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-clientid-poll-'));
  try {
    const run = path.join(tmp, 'run');
    fs.mkdirSync(run);
    fs.mkdirSync(path.join(tmp, 'stub'));
    fs.writeFileSync(path.join(tmp, 'stub/ubus.uc'), 'export function connect() { return null; };\n');
    fs.writeFileSync(path.join(tmp, 'stub/uci.uc'), 'export function cursor() { return { load: function() {}, foreach: function() {}, get: function() { return null; }, commit: function() { return true; } }; };\n');
    const lib = path.join(tmp, 'lib/cortex/clientid');
    fs.cpSync(path.join(overlay, 'usr/share/ucode/cortex/clientid'), lib, { recursive: true });
    const stateFile = path.join(lib, 'state.uc');
    fs.writeFileSync(stateFile, fs.readFileSync(stateFile, 'utf8')
      .replace("export const RUNDIR = '/tmp/cortex-clientid';", `export const RUNDIR = '${run}';`));
    const now = Math.floor(Date.now() / 1000);
    const rates = { [MAC]: { conns: 2, rx: 100, tx: 200, down: 300, up: 400 } };
    const history = { [MAC]: [ [ 300, 400 ], [ 500, 600 ] ] };
    fs.writeFileSync(path.join(run, 'clients.json'), JSON.stringify({
      updated: now - 5, clients: { [MAC]: { name: 'Phone', class: 'phone', last_seen: now } }
    }));
    fs.writeFileSync(path.join(run, 'rates.json'), JSON.stringify({ updated: now, rates, history }));
    fs.writeFileSync(path.join(tmp, 'cortex'), "config client\n\toption mac 'aa:bb:cc:dd:ee:ff'\n\toption name 'OldName'\n");

    const out = runList(builds[0], tmp, `
      let full = methods.list.call({});
      let old = methods.list.call({ args: {} });
      let lite = methods.list.call({ args: { lite: 1 } });
      print(sprintf('%J\\n', { full: full, old: old, lite: lite }));
    `);
    assert.deepEqual(out.lite.rates, rates);
    assert.deepEqual(Object.keys(out.lite).sort(), [ 'now', 'rates', 'token' ]);
    assert.equal('rate_history' in out.lite, false, 'lite poll does not carry rate history');
    assert.equal(typeof out.lite.token, 'string');
    assert.equal(Object.values(out.full.clients)[0].name, 'Phone');
    assert.deepEqual(out.full.rates, rates);
    assert.deepEqual(out.full.rate_history, history);
    assert.equal(typeof out.full.token, 'string');
    assert.ok(out.old.clients && Object.keys(out.old.clients).length === 1, 'old no-arg caller still gets clients');

    const token0 = out.lite.token;
    // Another browser commits the alias config by rename in the same second, same size.
    const cfg = fs.readFileSync(path.join(tmp, 'cortex'), 'utf8');
    fs.writeFileSync(path.join(tmp, 'cortex.tmp'), cfg.replace('OldName', 'NewName'));
    fs.renameSync(path.join(tmp, 'cortex.tmp'), path.join(tmp, 'cortex'));
    const afterCfg = runList(builds[0], tmp, "print(sprintf('%J\\n', methods.list.call({ args: { lite: 1 } })));");
    assert.notEqual(afterCfg.token, token0, 'config edit changes token');
    assert.deepEqual(Object.keys(afterCfg).sort(), [ 'now', 'rates', 'token' ]);
    assert.equal('rate_history' in afterCfg, false);

    // The daemon rewrites clients.json by rename, as it does on a new client.
    fs.writeFileSync(path.join(run, 'clients.json.new'), JSON.stringify({
      updated: now, clients: { [MAC]: { name: 'Phone', class: 'phone' }, 'AA:BB:CC:DD:EE:01': { name: 'Tablet', class: 'tablet' } }
    }));
    fs.renameSync(path.join(run, 'clients.json.new'), path.join(run, 'clients.json'));
    const afterClients = runList(builds[0], tmp, "print(sprintf('%J\\n', methods.list.call({ args: { lite: 1 } })));");
    assert.notEqual(afterClients.token, afterCfg.token, 'clients file change changes token');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

function dataEnv(listImpl) {
  const calls = [];
  const rpc = { declare: (spec) => async (...args) => {
    const { object, method } = spec;
    calls.push({ object, method, args, params: spec.params || [] });
    if (object === 'session' && method === 'access') return { access: true };
    if (object === 'cortex.clientid') {
      if (method === 'list') return listImpl(spec, args);
      if (method === 'get_settings') return { device_icons: false };
      if (method === 'set_alias' || method === 'del_alias' || method === 'set_override') return { ok: true };
      return {};
    }
    if (object === 'file' && method === 'exec') return { code: 0, stdout: '{"columns":["mac","rx_bytes","tx_bytes","conns"],"data":[]}' };
    if (object === 'file' && method === 'list') return [];
    if (object === 'file' && method === 'read') return '';
    if (object === 'system' && method === 'board') return { hostname: 'Gateway' };
    if (object === 'system' && method === 'info') return { uptime: 10 };
    if (object === 'luci-rpc' && method === 'getDHCPLeases') return { dhcp_leases: [ { macaddr: MAC, hostname: 'Laptop', ipaddr: '192.168.1.2' } ] };
    if (object === 'luci-rpc' && method === 'getHostHints') return { [MAC]: { name: 'Laptop' } };
    if (object === 'luci-rpc' && method === 'getNetworkDevices') return {};
    if (object === 'network.interface' && method === 'dump') return [];
    if (object === 'network.wireless' && method === 'status') return {};
    if (object === 'luci' && method === 'getBuiltinEthernetPorts') return [];
    if (object === 'uci' && method === 'get') return {};
    return {};
  } };
  const win = new JSDOM('').window;
  const env = {
    baseclass: { extend: x => x }, rpc, poll: {}, uci: {},
    models: { lookup: () => null }, _: s => s,
    L: { require: (name) => name === 'cortex.nlbw' ? Promise.resolve({}) : Promise.reject(new Error('absent')),
      toArray: v => v ?? [], resolveDefault: (p, f) => Promise.resolve(p).catch(() => f) },
    window: win, document: win.document, E: (t, a, c) => ({ t, a, c })
  };
  const data = Function(...Object.keys(env), fs.readFileSync(path.join(overlay, 'www/luci-static/resources/cortex/data.js'), 'utf8'))(...Object.values(env));
  return { data, calls };
}

const listCalls = (calls) => calls.filter(c => c.object === 'cortex.clientid' && c.method === 'list');

test('data formatters use bytes for live rates and bits for link speeds', () => {
  const { data } = dataEnv(() => ({}));
  assert.equal(data.fmtRate(0), '0 B/s');
  assert.equal(data.fmtRate(8 * 999), '999 B/s');
  assert.equal(data.fmtRate(8 * 1500), '1.5 KB/s');
  assert.equal(data.fmtRate(8 * 250000), '250 KB/s');
  assert.equal(data.fmtRate(8 * 1500000), '1.5 MB/s');
  assert.equal(data.fmtBitRate(1000), '1.0 Kbps');
  assert.equal(data.fmtMbit(100), '100 Mbps');
  assert.equal(data.fmtKbit(500), '500 Kbps');
});

test('data.liveRates makes one lite-only call and returns its rates', async () => {
  const { data, calls } = dataEnv((spec) => {
    assert.ok(spec.params && spec.params.includes('lite'), 'full list must not be requested');
    return { rates: { [MAC]: { conns: 1, rx: 10, tx: 20, down: 900, up: 800 } }, token: 't1', now: 110 };
  });
  const lite = await data.liveRates();
  assert.equal(lite.rates[MAC].down, 900);
  assert.equal(listCalls(calls).length, 1);
  assert.equal(listCalls(calls)[0].params.includes('lite'), true);
  assert.equal(calls.filter(c => c.method === 'list' && !c.params.includes('lite')).length, 0);
});

test('history keeps at most 40 live rate samples per client in memory', (t) => {
  const builds = ucodeBuilds();
  if (!builds.length) return t.skip('ucode build unavailable');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-history-live-ring-'));
  try {
    const runner = path.join(tmp, 'run.uc');
    fs.writeFileSync(runner, `
      import * as h from 'cortex.clientid.history';
      let st = h.create({ max_clients: 2 });
      for (let i = 1; i <= 45; i++)
        h.remember(st, i, { A: { up: i, down: 2 * i }, B: { up: null, down: null } }, 40);
      h.remember(st, 46, { C: { up: 7, down: 8 } }, 40);
      let out = h.live_history(st);
      print(sprintf('%J', { a: out.A, b: out.B, c: out.C, keys: sort(keys(out)) }));
    `);
    const res = spawnSync(builds[0].exe, [
      '-L', path.join(builds[0].dir, '*.so'),
      '-L', path.join(root, 'overlay/usr/share/ucode/*.uc'),
      runner
    ], { encoding: 'utf8', timeout: 5000 });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.equal(out.a.length, 40);
    assert.deepEqual(out.a[0], [ 6, 12 ]);
    assert.deepEqual(out.a[39], [ 45, 90 ]);
    assert.equal(out.b, null);
    assert.deepEqual(out.c, [ [ 7, 8 ] ]);
    assert.deepEqual(out.keys, [ 'A', 'C' ], 'a new client evicts the least recently active ring');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('history live rates use the 2 s period for the stale cutoff', (t) => {
  const builds = ucodeBuilds();
  if (!builds.length) return t.skip('ucode build unavailable');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-history-live-'));
  try {
    const runner = path.join(tmp, 'run.uc');
    fs.writeFileSync(runner, `
      import * as h from 'cortex.clientid.history';
      let st = {};
      let first = h.rates(st, 100, [['AA:BB:CC:DD:EE:FF', 0, 0]], undefined, h.LIVE_S);
      let second = h.rates(st, 102, [['AA:BB:CC:DD:EE:FF', 1000, 2000]], undefined, h.LIVE_S);
      let stale = h.rates(st, 112, [['AA:BB:CC:DD:EE:FF', 1000, 2000]], undefined, h.LIVE_S);
      print(sprintf('%J', { live: h.LIVE_S, first: first['AA:BB:CC:DD:EE:FF'], second: second['AA:BB:CC:DD:EE:FF'], stale: stale['AA:BB:CC:DD:EE:FF'] }));
    `);
    const res = spawnSync(builds[0].exe, [
      '-L', path.join(builds[0].dir, '*.so'),
      '-L', path.join(root, 'overlay/usr/share/ucode/*.uc'),
      runner
    ], { encoding: 'utf8', timeout: 5000 });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.equal(out.live, 2);
    assert.equal(out.first.down, null);
    assert.equal(out.second.down, 4000);
    assert.equal(out.second.up, 8000);
    assert.equal(out.stale.down, 0, 'unchanged counters are stale after 2 * 2 s + 5 s');
    assert.equal(out.stale.up, 0);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('history picks the sampling period from the last light poll and uses it for the stale cutoff', (t) => {
  const builds = ucodeBuilds();
  if (!builds.length) return t.skip('ucode build unavailable');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-history-period-'));
  try {
    const runner = path.join(tmp, 'run.uc');
    fs.writeFileSync(runner, `
      import * as h from 'cortex.clientid.history';
      let st = {};
      let first = h.rates(st, 100, [['AA:BB:CC:DD:EE:FF', 0, 0]], undefined, h.SAMPLE_S);
      let second = h.rates(st, 130, [['AA:BB:CC:DD:EE:FF', 1000, 2000]], undefined, h.SAMPLE_S);
      let kept = h.rates(st, 194, [['AA:BB:CC:DD:EE:FF', 1000, 2000]], undefined, h.SAMPLE_S);
      let stale = h.rates(st, 196, [['AA:BB:CC:DD:EE:FF', 1000, 2000]], undefined, h.SAMPLE_S);
      print(sprintf('%J', {
        periods: [h.live_period(null, 100), h.live_period(80, 100), h.live_period(79, 100), h.live_period(101, 100)],
        due: [h.due(0, 100, 30), h.due(71, 100, 30), h.due(70, 100, 30), h.due(5000, 100, 30)],
        first: first['AA:BB:CC:DD:EE:FF'], second: second['AA:BB:CC:DD:EE:FF'],
        kept: kept['AA:BB:CC:DD:EE:FF'], stale: stale['AA:BB:CC:DD:EE:FF']
      }));
    `);
    const res = spawnSync(builds[0].exe, [
      '-L', path.join(builds[0].dir, '*.so'),
      '-L', path.join(root, 'overlay/usr/share/ucode/*.uc'),
      runner
    ], { encoding: 'utf8', timeout: 5000 });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.deepEqual(out.periods, [ 30, 2, 30, 30 ]);
    assert.deepEqual(out.due, [ true, false, true, true ], 'a clock set back must not stop sampling');
    assert.equal(out.first.down, null);
    assert.equal(out.second.down, 266, 'the rate uses the 30 s gap between slow samples');
    assert.equal(out.kept.down, 266, 'a slow sample stays valid for 2 * 30 s + 5 s');
    assert.equal(out.stale.down, 0, 'a slow sample goes stale after 2 * 30 s + 5 s');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('clientid list keeps rates fresh for the period in use and light polls touch rates.wanted at most every 5 s', (t) => {
  const builds = ucodeBuilds();
  if (!builds.length) return t.skip('ucode build unavailable');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-clientid-wanted-'));
  try {
    const run = path.join(tmp, 'run');
    fs.mkdirSync(run);
    fs.mkdirSync(path.join(tmp, 'stub'));
    fs.writeFileSync(path.join(tmp, 'stub/ubus.uc'), 'export function connect() { return null; };\n');
    fs.writeFileSync(path.join(tmp, 'stub/uci.uc'), 'export function cursor() { return { load: function() {}, foreach: function() {}, get: function() { return null; }, commit: function() { return true; } }; };\n');
    const lib = path.join(tmp, 'lib/cortex/clientid');
    fs.cpSync(path.join(overlay, 'usr/share/ucode/cortex/clientid'), lib, { recursive: true });
    const stateFile = path.join(lib, 'state.uc');
    fs.writeFileSync(stateFile, fs.readFileSync(stateFile, 'utf8')
      .replace("export const RUNDIR = '/tmp/cortex-clientid';", `export const RUNDIR = '${run}';`));
    fs.writeFileSync(path.join(tmp, 'cortex'), 'config client\n');
    const now = Math.floor(Date.now() / 1000);
    const rates = { [MAC]: { conns: 2, rx: 100, tx: 200, down: 300, up: 400 } };
    const history = { [MAC]: [ [ 300, 400 ] ] };
    const wanted = path.join(run, 'rates.wanted');

    fs.writeFileSync(path.join(run, 'rates.json'), JSON.stringify({ updated: now - 10, period: 2, rates, history }));
    const fastStale = runList(builds[0], tmp, `
      print(sprintf('%J\\n', { lite: methods.list.call({ args: { lite: 1 } }), full: methods.list.call({}) }));
    `);
    assert.equal(fastStale.lite.rates, null, 'a fast sample older than 3 * 2 s is stale');
    assert.equal(fastStale.full.rate_history, null);

    fs.writeFileSync(path.join(run, 'rates.json'), JSON.stringify({ updated: now - 60, period: 30, rates, history }));
    const slowFresh = runList(builds[0], tmp, `
      print(sprintf('%J\\n', { lite: methods.list.call({ args: { lite: 1 } }), full: methods.list.call({}) }));
    `);
    assert.deepEqual(slowFresh.lite.rates, rates, 'a slow sample stays fresh for 3 * 30 s');
    assert.deepEqual(slowFresh.full.rate_history, history);
    assert.equal(fs.existsSync(wanted), true, 'a lite poll touches rates.wanted');

    fs.writeFileSync(wanted, 'keep');
    fs.utimesSync(wanted, now - 2, now - 2);
    runList(builds[0], tmp, "methods.list.call({ args: { lite: 1 } }); print(sprintf('%J\\n', {}));");
    assert.equal(fs.readFileSync(wanted, 'utf8'), 'keep', 'a second lite poll within 5 s does not rewrite rates.wanted');

    fs.utimesSync(wanted, now - 10, now - 10);
    runList(builds[0], tmp, "methods.list.call({ args: { lite: 1 } }); print(sprintf('%J\\n', {}));");
    assert.notEqual(fs.readFileSync(wanted, 'utf8'), 'keep', 'a lite poll after 5 s refreshes rates.wanted');
    assert.ok(Math.abs(Number(fs.readFileSync(wanted, 'utf8')) - now) <= 2);

    fs.rmSync(wanted, { force: true });
    runList(builds[0], tmp, "methods.list.call({}); print(sprintf('%J\\n', {}));");
    assert.equal(fs.existsSync(wanted), false, 'a full list call does not ask for the fast period');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('data poll asks for lite rates and reuses the cached list while the token matches', async () => {
  let full = 0;
  const { data, calls } = dataEnv((spec, args) => {
    if (spec.params && spec.params.includes('lite')) {
      assert.equal(args[0], 1);
      return { rates: { [MAC]: { conns: 1, rx: 10, tx: 20, down: 900, up: 800 } }, token: 't1', now: 110 };
    }
    full++;
    return {
      clients: { [MAC]: { name: 'Alias', alias: { name: 'Work' }, class: 'laptop' } },
      rates: { [MAC]: { conns: 1, rx: 1, tx: 2, down: 100, up: 200 } },
      updated: 1, now: 100, running: true, token: 't1'
    };
  });
  const first = await data.load();
  assert.equal(first.clients[0].name, 'Work');
  assert.equal(first.clients[0].down, 100);
  const polled = await data.load(true);
  assert.equal(polled.clients[0].name, 'Work');
  assert.equal(polled.clients[0].ident.alias.name, 'Work');
  assert.equal(polled.clients[0].down, 900);
  assert.equal(polled.clients[0].up, 800);
  assert.equal(full, 1);
  assert.equal(listCalls(calls).filter(c => c.params.includes('lite')).length, 1);
});

test('data poll refetches the full list when the change token differs', async () => {
  let full = 0;
  const { data, calls } = dataEnv((spec) => {
    if (spec.params && spec.params.includes('lite'))
      return { rates: { [MAC]: { conns: 1, rx: 10, tx: 20, down: 900, up: 800 } }, token: 't2', now: 110 };
    full++;
    return {
      clients: { [MAC]: { name: full === 1 ? 'Old' : 'New', alias: { name: full === 1 ? 'Old' : 'New' }, class: 'laptop' } },
      rates: { [MAC]: { conns: 1, rx: 1, tx: 2, down: 100, up: 200 } },
      updated: full, now: 100, running: true, token: full === 1 ? 't1' : 't2'
    };
  });
  const first = await data.load();
  assert.equal(first.clients[0].name, 'Old');
  const polled = await data.load(true);
  assert.equal(full, 2);
  assert.equal(polled.clients[0].name, 'New');
  assert.equal(polled.clients[0].down, 100);
  assert.equal(listCalls(calls).filter(c => c.params.includes('lite')).length, 1);
});

test('local alias and icon edits invalidate the cached list immediately', async () => {
  let full = 0;
  const { data, calls } = dataEnv((spec) => {
    if (spec.params && spec.params.includes('lite'))
      return { rates: {}, token: 't1', now: 110 };
    full++;
    return {
      clients: { [MAC]: { name: full === 1 ? 'Old' : 'Saved', alias: { name: full === 1 ? 'Old' : 'Saved' }, class: 'laptop' } },
      rates: {}, updated: 1, now: 100, running: true, token: 't1'
    };
  });
  await data.load();
  await data.load(true);
  assert.equal(full, 1, 'unchanged token uses cached list');
  await data.setAlias(MAC, 'Saved', { class: 'laptop' }, '');
  const afterAlias = await data.load(true);
  assert.equal(full, 2, 'alias edit forces a full refetch on the next poll');
  assert.equal(afterAlias.clients[0].name, 'Saved');
  await data.setIconOverride(MAC, { glyph: 'tv' });
  await data.load(true);
  assert.equal(full, 3, 'icon edit forces a full refetch on the next poll');
  assert.equal(listCalls(calls).filter(c => c.params.includes('lite')).length, 1);
});

test('alias edit in another browser changes the token and refetches the full list', async () => {
  let full = 0, token = 't1';
  const { data } = dataEnv((spec) => {
    if (spec.params && spec.params.includes('lite'))
      return { rates: { [MAC]: { conns: 1, rx: 10, tx: 20, down: 900, up: 800 } }, token, now: 110 };
    full++;
    return {
      clients: { [MAC]: { name: full === 1 ? 'Old' : 'OtherBrowser', alias: { name: full === 1 ? 'Old' : 'OtherBrowser' }, class: 'laptop' } },
      rates: { [MAC]: { conns: 1, rx: 1, tx: 2, down: 100, up: 200 } },
      updated: full, now: 100, running: true, token
    };
  });
  await data.load();
  token = 't2';
  const polled = await data.load(true);
  assert.equal(full, 2);
  assert.equal(polled.clients[0].name, 'OtherBrowser');
  assert.equal(polled.clients[0].down, 100);
});


test('clientid growth cap follows port traffic marks for lumps, trickles and offload off', (t) => {
  const builds = ucodeBuilds();
  if (!builds.length) return t.skip('ucode build unavailable');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-cap-'));
  try {
    const runner = path.join(tmp, 'run.uc');
    fs.writeFileSync(runner, `
      import * as h from 'cortex.clientid.history';
      const st = {};
      const M = 'AA:BB:CC:DD:EE:FF';
      const p0 = { rx: 0, tx: 0 };
      const a = h.cap(st, M, 0, 0, p0);
      const b = h.cap(st, M, 110000000, 0, { rx: 57000000, tx: 0 });
      const c = h.cap(st, M, 220000000, 0, { rx: 57000000, tx: 0 });
      const d = h.cap(st, M, 220000000 + 1000, 0, { rx: 57000000, tx: 0 });
      const e = h.cap(st, M, 220000000 + 110000000, 0, { rx: 57000000 + 20000000, tx: 0 });
      const f = h.cap(st, M, 1000000, 0, { rx: 57000000 + 20000000, tx: 0 });
      const st2 = {};
      const off1 = h.cap(st2, M, 1000, 2000, null);
      const off2 = h.cap(st2, M, 1100, 2500, null);
      const st3 = {};
      h.cap(st3, M, 0, 0, p0);
      const tx = h.cap(st3, M, 0, 110000000, { rx: 0, tx: 57000000 });
      const reset = h.cap(st, M, 1000000 + 100000, 0, { rx: 0, tx: 0 });
      const st4 = {};
      h.cap(st4, M, 0, 0, p0);
      h.cap(st4, M, 110000000, 0, { rx: 57000000, tx: 0 });
      const drop = h.cap(st4, M, 100000000, 0, { rx: 57000000, tx: 0 });
      const st5 = {};
      h.cap(st5, M, 0, 0, { rx: 1, tx: 0, port: 'wan' });
      const moved = h.cap(st5, M, 500000, 0, { rx: 900000000, tx: 0, port: 'lan4' });
      print(sprintf('%J', { a, b, c, d, e, f, off1, off2, tx, reset, drop, moved }));
    `);
    const res = spawnSync(builds[0].exe, [
      '-L', path.join(builds[0].dir, '*.so'),
      '-L', path.join(root, 'overlay/usr/share/ucode/*.uc'),
      runner
    ], { encoding: 'utf8', timeout: 5000 });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.deepEqual(out.a, [ 0, 0 ]);
    assert.deepEqual(out.b, [ 57000000, 0 ], '110 MB lump capped to 57 MB port traffic');
    assert.deepEqual(out.c, [ 57000000, 0 ], 'second lump with no port traffic adds nothing');
    assert.deepEqual(out.d, [ 57001000, 0 ], 'trickle under 64 KB is added as is');
    assert.deepEqual(out.e, [ 77001000, 0 ], 'next lump capped by port traffic since mark');
    assert.deepEqual(out.f, [ 1000000, 0 ], 'smaller raw value starts a new period');
    assert.deepEqual(out.drop, [ 57000000, 0 ], 'a slightly lower counter must not raise the capped total');
    assert.deepEqual(out.moved, [ 500000, 0 ], 'another port starts a new mark');
    assert.deepEqual(out.off1, [ 1000, 2000 ]);
    assert.deepEqual(out.off2, [ 1100, 2500 ], 'offloading off output equals input');
    assert.deepEqual(out.tx, [ 0, 57000000 ], 'tx is capped separately');
    assert.deepEqual(out.reset, [ 1100000, 0 ], 'port reset adds growth unchanged');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
