const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const root = `${__dirname}/../overlay/www/luci-static/resources`;
const code = fs.readFileSync(root + '/view/cortex/dashboard.js', 'utf8');

function dashboard(facing) {
  const mod = Function('view', 'rpc', 'dom', '_', code)(
    { extend: obj => obj }, { declare: () => () => {} }, { content() {} }, s => s);
  return Object.assign(mod, { last: {}, samples: [], testing: true,
    dev: { name: 'uplink', facing }, rate2: r => r });
}

test('live counters track elapsed time, direction and counter resets', () => {
  for (const facing of [false, true]) {
    const d = dashboard(facing);
    const sample = (time, rx, tx) => d.count('uplink', time, rx, tx, time, d.dev);
    sample(1000, 100, 20);
    assert.equal(d.samples.length, 0);
    sample(1500, 200, 30);
    assert.deepEqual(d.live, facing ? [160, 1600] : [1600, 160]);
    assert.deepEqual(d.recent.at(-1).latest, d.live);
    sample(1500, 220, 35);
    sample(2000, 0, 0);
    assert.equal(d.live, null);
    sample(30000, 300, 100);
    assert.equal(d.samples.length, 0);
    assert.equal(d.unavailable, true);
    sample(30500, '400', '110');
    assert.deepEqual(d.live, facing ? [160, 1600] : [1600, 160]);
  }
});

test('stream and fallback default to two seconds, with a point per tick despite jitter', () => {
  const d = dashboard(false);
  const service = fs.readFileSync(root + '/../../../usr/sbin/cortex-live', 'utf8');
  assert.match(service, /const PERIOD = 2000;/);
  for (const method of ['sample', 'history'])
    assert.match(service, new RegExp(method + ':\\s*{\\s*args: {[^}]*ubus_rpc_session'));
  assert.equal(d.delay(), 2150); // includes the sparkline's 150 ms rendering delay
  for (const t of [1001, 3002, 4999, 7001, 11002])
    d.count('uplink', t, t * 100, t * 10, t, d.dev);
  assert.deepEqual(d.recent.map(b => b.t), [3002, 5002, 7002, 11002]);
  assert.deepEqual(d.recent.at(-1).latest, d.live);
});

test('five-minute chart bounds samples, distinguishes peaks and resets per interface', () => {
  const d = dashboard(false);
  d.recordLive(d.dev, [1000, 20, 60]);
  d.recordLive(d.dev, [1250, 40, 30]);
  assert.deepEqual(d.recent[0].avg, [30, 45]);
  assert.deepEqual(d.recent[0].peak, [40, 60]);
  for (let i = 1; i <= 152; i++) d.recordLive(d.dev, [1000 + 2000 * i, i, 1]);
  assert.equal(d.recent.length, 150);
  assert.equal(d.recent[0].t, 7000);
  d.recordLive({ name: 'wlan0', facing: true }, [306000, 8, 16]);
  assert.equal(d.recent.length, 1);
  assert.deepEqual(d.recent[0].avg, [8, 16]);
});

function liveMock(overrides = {}) {
  const env = {
    view: { extend: obj => obj }, rpc: { declare: () => async () => null },
    dom: { content() {} }, _: s => s, E: () => ({}), cui: { store() {}, icon() {} },
    data: { netLabel: s => s, fmtDuration: String }, ...overrides
  };
  const mod = Function(...Object.keys(env), code.replace('return view.extend({',
    'return view.extend({ uplinkDev,'))(...Object.values(env));
  return Object.assign(mod, { snap: {}, last: {}, samples: [], testing: true,
    sourceMenu: {}, chartView: 'internet', dev: { name: 'wan', facing: false },
    chartDev() { return this.dev; }, rate2: r => r });
}

test('Internet sources follow the active WAN, not a VPN, LAN or stale selection', () => {
  const d = liveMock({ cui: { store: () => 'br-vlan.1' } });
  const wan = { interface: 'wan', up: true, device: 'wan', 'ipv4-address': [{ address: '192.168.225.59' }] };
  const backup = { interface: 'wan2', up: true, l3_device: 'br-vlan.1999' };
  const vpn = { interface: 'wg', up: true, proto: 'wireguard', device: 'wg0' };
  const refresh = iface => {
    d.snap = { uplink: iface && { kind: 'wan', iface }, wans: [vpn, backup, wan],
      lan: { device: 'br-vlan.1' }, ports: [{ up: true, device: 'lan1' }] };
    d.dev = d.uplinkDev(d.snap);
    d.updateSources();
  };
  refresh(vpn);
  assert.deepEqual([...d.sources.keys()], ['wan', 'br-vlan.1999']);
  assert.equal(d.sourceMenu.value, 'wan');
  refresh(backup);
  assert.equal(d.sourceMenu.value, 'br-vlan.1999');
  wan.up = backup.up = false;
  refresh(null);
  assert.equal(d.dev, null);
  assert.equal(d.sourceMenu.disabled, true);
});

test('stalled subscription aborts and falls back to polling; malformed counters do not keep it alive', () => {
  const timers = new Map();
  const d = liveMock({ window: { ReadableStream, AbortController,
    setTimeout(fn, ms) { timers.set(ms, fn); return ms; }, clearTimeout(ms) { timers.delete(ms); } },
    document: { hidden: false }, L: { env: { sessionid: 'mock' } }, fetch: () => new Promise(() => {}) });
  d.root = { isConnected: true };
  let polls = 0;
  d.runPoll = () => polls++;
  d.openStream();
  const signal = d.stream.signal;
  assert.equal(d.feed({ t: 10, d: { wan: [null, 30] } }), false);
  assert.equal(d.feed({ t: 10, d: { wan: [100, 30] } }), true);
  assert.equal(d.feed({ t: 10, d: { wan: [200, 50] } }), false);
  assert.equal(d.feed({ t: 510, d: { wan: [200, 50] } }), true);
  assert.deepEqual(d.live, [1600, 320]);
  timers.get(5000)();
  assert.ok(signal.aborted);
  assert.equal(polls, 1);
  assert.ok(timers.has(30000));
  assert.deepEqual(d.last, {});
});

test('polling uses sample backup, marks unavailable, recovers and rejects late results', async () => {
  let backup = { d: { wan: [0, 0] } }, status = null;
  const d = liveMock({ rpc: { declare: () => async () => backup },
    data: { fmtDuration: String, devStatus: async () => status } });
  await d.tick();
  assert.equal(d.last.wan.origin, 'sample');
  backup = null;
  await d.tick();
  assert.equal(d.unavailable, true);
  assert.equal(d.live, null);
  status = { statistics: { rx_bytes: '100', tx_bytes: '10' } };
  await d.tick();
  d.last.wan.t -= 500;
  await d.tick();
  assert.deepEqual(d.live, [0, 0]);
  assert.equal(d.unavailable, false);
  const pending = d.tick();
  d.last = {};
  await pending;
  assert.deepEqual(d.last, {});
});

test('live five-minute chart renders without collectd and leaves gaps empty', async () => {
  const d = liveMock({ chart: { RANGES: {}, labels: () => [] } });
  let frame;
  Object.assign(d, { range: 'live', metricMenu: { value: 'peak' }, chartBody: {}, healthEl: {},
    chart: { legend: { children: [] }, update(f) { frame = f; } }, historyRequest: 0, selectedKey: 'wan:false' });
  d.recordLive(d.dev, [1000, 1, 2]);
  d.recordLive(d.dev, [5000, 3, 4]);
  d.recordLive(d.dev, [5250, 5, 6]);
  await d.history();
  assert.equal(frame.times.length, 150);
  assert.deepEqual(frame.values[0].slice(-3), [1, null, 5]);
  assert.deepEqual(frame.detail.avg[1].slice(-3), [2, null, 5]);
});

test('router history fills both graphs on resume and rolls forward with the next stream sample', async () => {
  let end = 300000, draws = 0, spark;
  const rows = () => Array.from({ length: 151 }, (_, i) => {
    const t = end - (150 - i) * 2000;
    return [t, [t, t / 2], [t / 4, t * 2]];
  });
  const d = liveMock({
    Date: { now: () => end + 10000 },
    rpc: { declare: ({ method }) => async (...args) => {
      assert.equal(method, 'history');
      assert.deepEqual(args, ['wan', 'wifi']);
      return { t: end, rows: rows() };
    } },
    chart: { spark(el, points, span) { spark = [points.length, span]; } }
  });
  Object.assign(d, { stream: {}, range: 'live', testing: false, chartDev: () => ({ name: 'wifi', facing: true }),
    drawRecent() { draws++; } });
  await d.backfill();
  assert.equal(draws, 1);
  assert.deepEqual(spark, [150, 300000]);
  assert.deepEqual(d.live, [8000, 4000]);
  assert.equal(d.recent.length, 150);
  assert.deepEqual(d.recent[0].avg, [16000, 2000]);

  d.missing(d.chartDev());
  end += 600000;
  d.tOff = null;
  await d.backfill();
  assert.equal(d.samples.length, 150);
  assert.equal(d.last.wan.t, end);
  const first = d.recent[0].t;
  const next = { wan: [end + 100, end / 2 + 50], wifi: [end / 4 + 25, end * 2 + 200] };
  end += 2000;
  d.feed({ t: end, d: next });
  assert.deepEqual(d.live, [400, 200]);
  assert.deepEqual(d.recent.at(-1).latest, [800, 100]);
  assert.equal(d.recent.length, 150);
  assert.equal(d.recent[0].t, first + 2000);
});

test('history retries a failed wake-up request without interrupting the live stream', async () => {
  let calls = 0, retry;
  const d = liveMock({ window: { setTimeout(fn) { retry = fn; } }, document: { hidden: false },
    rpc: { declare: () => async () => {
      if (++calls === 1) throw Error('offline');
      return { t: 4000, rows: [[0, [0, 0]], [2000, [10, 20]], [4000, [30, 40]]] };
    } } });
  d.stream = {};
  const pending = d.backfill();
  await new Promise(setImmediate);
  d.feed({ t: 6000, d: { wan: [60, 80] } });
  retry();
  await pending;
  assert.equal(calls, 2);
  assert.equal(d.recent.length, 3);
  assert.deepEqual(d.live, [120, 160]);
});

test('history ignores stale requests, keeps the polling baseline and skips missing counters', async () => {
  const d = liveMock({ rpc: { declare: () => async (uplink, source) => {
    assert.equal(uplink, 'wan');
    assert.equal(source, '');
    return { t: 8000, rows: [[0, [0, 0]], [2000, [10, 20]], [4000, null], [6000, [50, 70]], [8000, [70, 80]]] };
  } } });
  const stale = d.backfill();
  d.last = { wan: { origin: 'status', t: 9000, rx: 70, tx: 80 } };
  await stale;
  assert.equal(d.samples.length, 0);
  await d.backfill();
  assert.equal(d.samples.length, 2);
  assert.equal(d.recent.length, 2);
  assert.deepEqual(d.live, [80, 40]);
  assert.equal(d.last.wan.origin, 'status');
});

test('a counter reset at the end of history is not shown as the current speed', async () => {
  const d = liveMock({ rpc: { declare: () => async () => ({
    t: 4000, rows: [[0, [0, 0]], [2000, [10, 20]], [4000, [0, 0]]]
  }) } });
  await d.backfill();
  assert.equal(d.live, null);
  assert.equal(d.unavailable, true);
});

test('live legend tracks the last interval even when averages and peaks differ', () => {
  const d = liveMock({ data: { fmtRate: String } });
  const children = [0, 1, 2].map(() => ({ lastChild: {} }));
  Object.assign(d, { chart: { legend: { children } } });
  d.count('wan', 1000, 0, 0, 1000, d.dev);
  d.count('wan', 1250, 50000, 100, 1250, d.dev);
  d.count('wan', 1750, 51000, 200, 1750, d.dev);
  const b = d.recent[0];
  assert.equal(b.avg[0], 544000);
  assert.equal(b.peak[0], 1600000);
  d.showLegend(b.latest);
  assert.deepEqual(children.map(c => c.lastChild.textContent), ['16000', '1600', '']);
  assert.deepEqual(d.live, b.latest);
  d.showLegend(null);
  assert.equal(children[0].lastChild.textContent, '');
});

test('backup uses router elapsed milliseconds, not RPC arrival spacing', async () => {
  let backup = { t: 500, d: { wan: [0, 0] } };
  const d = liveMock({ rpc: { declare: () => async () => backup },
    data: { fmtDuration: String, devStatus: async () => null } });
  await d.tick();
  backup = { t: 750, d: { wan: [31250, 75000] } };
  await d.tick();
  assert.deepEqual(d.live, [1000000, 2400000]);
});

test('dashboard and topology resolve the installed sprite below the LuCI prefix', () => {
  const { JSDOM } = require('jsdom');
  const { document } = new JSDOM().window;
  const L = { env: { resource: '/router/luci-static/resources/', resource_version: 'test' } };
  const topology = fs.readFileSync(root + '/view/cortex/topology.js', 'utf8');
  const sprite = Function('L', topology.slice(0, topology.indexOf('return view.extend')) + 'return sprite;')(L);
  const source = fs.readFileSync(root + '/cortex/data.js', 'utf8');
  const iconMethod = source.slice(source.indexOf('\n\ticon(name, cls) {'), source.indexOf('\n\t},', source.indexOf('\n\ticon(name, cls) {')) + 3);
  const data = Function('L', 'document', 'SVG_NS', 'return ({' + iconMethod + '});')(L, document, 'http://www.w3.org/2000/svg');
  const expected = '/router/luci-static/easywrt/icons.svg?v=test#i-wifi';
  assert.equal(sprite('i-wifi'), expected);
  assert.equal(data.icon('wifi').querySelector('use').getAttribute('href'), expected);
  assert.match(fs.readFileSync(`${root}/../easywrt/icons.svg`, 'utf8'), /id="i-wifi"/);
});

test('Cortex views compile and every local module import resolves', () => {
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
  for (const path of walk(root).filter(p => p.endsWith('.js'))) {
    const source = fs.readFileSync(path, 'utf8');
    assert.doesNotThrow(() => Function(source), path);
    for (const [, name] of source.matchAll(/'require cortex\.(\w+)/g))
      assert.ok(fs.existsSync(`${root}/cortex/${name}.js`), `${path} imports ${name}`);
  }
});

function dashboardWithMenu(menu) {
  const element = () => ({});
  const env = {
    view: { extend: o => o }, rpc: { declare: () => async () => ({}) },
    dom: { content() {} }, _: s => s, E: element,
    ui: { menu: { load: async () => menu } },
    uci: { get_first: () => null },
    data: { loadOpt: async () => [], useStyles: async () => {}, load: async () => ({}), loadCss: async () => {}, isp: async () => null },
    nlbw: { periods: async () => ({}), names: async () => ({}) },
    latency: { status: async () => ({}) },
    chart: {}, dashw: {}, dnsActivity: {}, storage: {},
    L: { env: {}, require: async () => null }, window: {}, document: {},
  };
  return Function(...Object.keys(env), code)(...Object.values(env));
}

test('dashboard derives protection read/write permission from its route', async () => {
  const tree = (protection) => ({ children: { admin: { children: { settings: { children: protection ? { protection } : {} } } } } });
  const missing = dashboardWithMenu(tree(null));
  await missing.load();
  assert.equal(missing.protectionRoute, false);
  assert.equal(missing.protectionWritable, false);

  const readonly = dashboardWithMenu(tree({ satisfied: true, readonly: true }));
  await readonly.load();
  assert.equal(readonly.protectionRoute, true);
  assert.equal(readonly.protectionWritable, false);

  const admin = dashboardWithMenu(tree({ satisfied: true, readonly: false }));
  await admin.load();
  assert.equal(admin.protectionRoute, true);
  assert.equal(admin.protectionWritable, true);
});
