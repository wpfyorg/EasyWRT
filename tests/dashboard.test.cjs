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
    sourceMenu: {}, historyNote: {}, chartView: 'internet', dev: { name: 'wan', facing: false },
    chartDev() { return this.dev; }, rate2: r => r });
}

function liveFrame(d) {
  let frame;
  const chart = { RANGES: {}, labels: () => [], legend: { children: [], hidden: false }, node: {},
    update(f) { frame = f; }, hide() {} };
  Object.assign(d, { range: 'live', metricMenu: { value: 'average' }, chartBody: { firstChild: chart.node },
    healthEl: {}, chart, unavailable: false });
  d.drawRecent();
  return frame;
}

test('live graph counts only the part of a sample inside the 8 seconds', () => {
  const d = liveMock({ chart: { labels: () => [] } });
  d.recordLive(d.dev, [3000, 100, 1], 4);
  d.recordLive(d.dev, [9000, 0, 1], 6);
  /* the window holds 2 s at 100 and 6 s at 0 */
  assert.equal(liveFrame(d).plot[0].at(-1), 25);
});

test('live graph averages the last 8 seconds by time and keeps gaps and old points', () => {
  const d = liveMock({ chart: { labels: () => [] } });
  d.recordLive(d.dev, [1000, 10, 1], 2);
  d.recordLive(d.dev, [3000, 20, 1], 2);
  d.recordLive(d.dev, [7000, 30, 1], 4);
  const before = liveFrame(d);
  const round = (a) => a.map(v => v == null ? null : +v.toFixed(1));
  assert.deepEqual(round(before.plot[0].slice(-4)), [10, 15, null, 22.5]);
  d.recordLive(d.dev, [9000, 100, 1], 2);
  const after = liveFrame(d);
  assert.deepEqual(round(after.plot[0].slice(-5)), [10, 15, null, 22.5, 45]);
  assert.equal(after.plot[0].at(-2), before.plot[0].at(-1));
  assert.deepEqual(after.values[0].slice(-5), [10, 20, null, 30, 100]);
  assert.equal(after.gaps, true);
  assert.deepEqual(after.scale, { min: 250000 * 8, unit: 1000 * 8, hold: 30000, key: 'wan:false' });
  assert.equal(Math.max(...after.plot[0].filter(v => v != null)) <= Math.max(...after.values[0].filter(v => v != null)), true);
});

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

test('464XLAT uses its own WAN for addresses and counters, not an unrelated backup', () => {
  const data = Function('baseclass', 'rpc', '_', fs.readFileSync(root + '/cortex/data.js', 'utf8'))(
    { extend: o => o }, { declare: () => () => {} }, s => s);
  const d = liveMock({ data, cui: { store: () => '464-clat' } });
  const route = metric => [{ target: '0.0.0.0', mask: 0, metric }];
  const clat = { interface: 'clat', up: true, proto: '464xlat', l3_device: '464-clat', route: route(10) };
  const backup = { interface: 'backup', up: true, device: 'eth2', route: route(20) };
  const wan = { interface: 'wan', up: true, device: 'wan', route: route(3000), 'ipv4-address': [{ address: '192.0.2.5' }] };
  const six = { interface: 'wan_6', up: true, l3_device: 'wan', 'ipv6-address': [{ address: '2001:db8::1' }],
    route: [{ target: '::', mask: 0, metric: 384 }] };
  function refresh(...ifaces) {
    d.snap = data.build({ ifaces, netcfg: { clat: { tunlink: 'wan_6' } }, devices: {}, hints: {}, leases: {}, wifaces: [], fdb: {} });
    d.dev = d.uplinkDev(d.snap);
    d.updateSources();
    return d.snap.uplink.iface;
  }
  assert.equal(refresh(clat, backup, wan, six), wan);
  assert.equal(d.uplinkIp6(d.snap, wan), '2001:db8::1');
  assert.equal(d.dev.name, 'wan');
  assert.equal(d.sourceMenu.value, 'wan');
  d.feed({ t: 10, d: { wan: [100, 30] } });
  d.feed({ t: 510, d: { wan: [200, 50] } });
  assert.deepEqual(d.live, [1600, 320]);
  assert.equal(refresh(clat, backup, six), six);
  assert.equal(d.sources.has('464-clat'), false);
  refresh(clat, { ...six, proto: 'wireguard', l3_device: 'vpn' });
  assert.deepEqual([...d.sources.keys()], ['464-clat']);
  assert.equal(d.sourceMenu.value, '464-clat');
  assert.equal(d.dev.name, '464-clat');
  d.feed({ t: 1010, d: { '464-clat': [100, 30] } });
  d.feed({ t: 1510, d: { '464-clat': [150, 40] } });
  assert.deepEqual(d.live, [800, 160]);
  assert.equal(refresh(clat, backup, { ...six, up: false }), clat);
  assert.equal(refresh(clat, wan, { ...six, route: [{ target: '::', mask: 0, table: 200 }] }), clat);
  assert.equal(refresh(clat), clat);
  assert.equal(d.sourceMenu.value, '464-clat');
  assert.equal(refresh(backup, wan, six), backup);
});

test('switching tabs resets the live baseline without reporting a counter failure', () => {
  let changed;
  const document = { hidden: false, addEventListener(name, fn) { if (name === 'visibilitychange') changed = fn; } };
  const d = liveMock({ document, window: { clearTimeout() {} } });
  d.openStream = d.stopStream = d.glide = () => {};
  d.startLive();
  d.feed({ t: 10, d: { wan: [100, 30] } });
  d.feed({ t: 510, d: { wan: [200, 50] } });
  document.hidden = true;
  changed();
  document.hidden = false;
  changed();
  assert.deepEqual(d.last, {});
  assert.equal(d.live, null);
  assert.equal(d.unavailable, false);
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

test('missing or sparse archives show live traffic until three samples are available', async () => {
  let archive = null, frame;
  const d = liveMock({ chart: { RANGES: { '1h': {} }, labels: () => [], rrd: async () => archive },
    data: { rrdPath: () => 'wan' }, L: { resolveDefault: p => p } });
  Object.assign(d, { range: '1h', historyMod: {}, snap: { board: { hostname: 'router' } },
    metricMenu: { value: 'average' }, chartBody: {}, healthEl: {}, historyRequest: 0,
    chart: { legend: { children: [] }, update(f) { frame = f; } }, selectedKey: 'wan:false',
    drawHealth() {}, latHist: async () => [], alignLat: () => [] });
  d.recordLive(d.dev, [1000, 1, 2]);
  await d.history();
  assert.match(d.historyNote.textContent, /5 minutes live/);
  assert.equal(frame.values[0].at(-1), 1);
  archive = { times: [1, 2, 3], cols: [[1, 2, null], [4, 5, null]] };
  await d.history();
  assert.equal(d.liveFallback, true);
  archive.cols[0][2] = 3;
  archive.cols[1][2] = 6;
  await d.history();
  assert.equal(d.historyNote.hidden, true);
  assert.equal(d.liveFallback, false);
  assert.deepEqual(frame.values[0], [8, 16, 24]);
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

test('usage label only says since restart for a RAM database and a valid uptime', () => {
  String.prototype.format ||= function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
  const d = dashboard(false);
  const periodStart = Date.UTC(2026, 11, 1);
  const snapAt = Date.UTC(2026, 11, 20, 12);
  const ram = { info: { uptime: 5 * 86400 } };
  assert.match(d.usageLabel(ram, periodStart, '/var/lib/nlbwmon', snapAt, false), /since restart/);
  assert.match(d.usageLabel(ram, periodStart, '/tmp/lib/nlbwmon/', snapAt, false), /since restart/);
  assert.match(d.usageLabel(ram, periodStart, undefined, snapAt, false), /since restart/);
  assert.equal(d.usageLabel(ram, periodStart, '/tmp/easywrt-log-drive/volume', snapAt, false), 'Data Usage since Dec 1');
  assert.equal(d.usageLabel({ info: {} }, periodStart, '/var/lib/nlbwmon', snapAt, false), 'Data Usage since Dec 1');
  assert.equal(d.usageLabel({ info: { uptime: -1 } }, periodStart, '/var/lib/nlbwmon', snapAt, false), 'Data Usage since Dec 1');
  assert.equal(d.usageLabel({ info: { uptime: '60' } }, periodStart, '/var/lib/nlbwmon', snapAt, false), 'Data Usage since Dec 1');
  assert.equal(d.usageLabel(ram, periodStart, '/tmp/easywrt-log-drive/volume', snapAt, true), 'Monthly Data Usage');
});

test('usage label drops the restart note when cloud data exists for the period', () => {
  String.prototype.format ||= function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
  const d = dashboard(false);
  const periodStart = new Date(2026, 11, 1).getTime();
  const snapAt = new Date(2026, 11, 20, 12).getTime();
  const ram = { info: { uptime: 5 * 86400 } };
  assert.equal(d.usageLabel(ram, periodStart, '/var/lib/nlbwmon', snapAt, false, 0), 'Data Usage since Dec 1');
  assert.equal(d.usageLabel(ram, periodStart, '/var/lib/nlbwmon', snapAt, false, 1234), 'Data Usage since Dec 1');
  assert.match(d.usageLabel(ram, periodStart, '/var/lib/nlbwmon', snapAt, false, null), /since restart/);
  assert.match(d.usageLabel(ram, periodStart, '/var/lib/nlbwmon', snapAt, false), /since restart/);
});


test('chain counts expose their meaning and number to assistive tech and touch', () => {
  const env = { view: { extend: obj => obj }, rpc: { declare: () => () => {} }, dom: { content() {} }, _: s => s,
    E: (tag, attrs, children) => ({ tag, attrs, children }), cui: { icon: () => ({}) }, data: {} };
  const mod = Function(...Object.keys(env), code.replace('return view.extend({', 'return view.extend({ chainItem,'))(...Object.values(env));
  const item = mod.chainItem('wifi', 2, 'Clients online');
  assert.equal(item.attrs.tabindex, '0');
  assert.match(item.attrs['aria-label'], /Clients online/);
  assert.match(item.attrs['aria-label'], /2/);
  assert.match(item.attrs['data-tip'], /Clients online/);
  assert.match(item.attrs['data-tip'], /2/);
  const css = fs.readFileSync(`${root}/../easywrt/cascade.css`, 'utf8');
  assert.match(css, /\[data-tip\]:focus::after/);
});

function historyMock({ range = '1d', facing = false, archive, cloud, cloudUse } = {}) {
  const calls = [];
  let frame;
  const d = liveMock({
    rpc: { declare: (opts) => {
      if (opts?.method === 'throughput') return async (...args) => {
        calls.push(args);
        return typeof cloud === 'function' ? cloud(...args) : cloud;
      };
      return async () => null;
    } },
    chart: { RANGES: { '1h': {}, '1d': {} }, labels: () => [], rrd: async () => archive },
    data: { rrdPath: () => 'wan' },
    L: { resolveDefault: p => p }
  });
  d.dev = { name: 'wan', facing };
  let draws = 0;
  Object.assign(d, {
    range, historyMod: {}, snap: { board: { hostname: 'router' } },
    metricMenu: { value: 'average' }, chartBody: {}, healthEl: {}, historyRequest: 0,
    chart: { legend: { children: [] }, update(f) { frame = f; } },
    selectedKey: `wan:${!!facing}`, drawHealth() {}, latHist: async () => [], alignLat: () => [],
    drawRecent() { draws++; }, cloudUse
  });
  return { d, calls, frame: () => frame, draws: () => draws };
}

test('1D history fills null buckets from Cloudflare, preserves local points and renders', async () => {
  const base = 1700000000000, step = 300000;
  const times = Array.from({ length: 5 }, (_, i) => base + i * step);
  const archive = { times, cols: [[null, null, null, 3, 4], [null, null, null, 6, 7]] };
  const rows = times.map((t, i) => [t / 1000, 10 + i, 20 + i]);
  const { d, calls, frame } = historyMock({ archive, cloud: async () => ({ dev: 'wan', rows }) });
  await d.history();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['wan', base / 1000, (base + 4 * step) / 1000]);
  assert.equal(d.liveFallback, false);
  assert.equal(d.historyNote.hidden, true);
  assert.deepEqual(frame().values[0], [80, 88, 96, 24, 32]);
  assert.deepEqual(frame().values[1], [160, 168, 176, 48, 56]);
  assert.deepEqual(frame().detail.avg[0], [80, 88, 96, 24, 32]);
});

test('1D cloud gap-fill respects facing direction', async () => {
  const base = 1700000000000, step = 300000;
  const times = Array.from({ length: 4 }, (_, i) => base + i * step);
  const archive = { times, cols: [[null, 2, 3, 4], [null, 5, 6, 7]] };
  const rows = times.map((t, i) => [t / 1000, 10 + i, 20 + i]);
  const { d, frame } = historyMock({ facing: true, archive, cloud: async () => ({ dev: 'wan', rows }) });
  await d.history();
  assert.equal(d.liveFallback, false);
  assert.deepEqual(frame().values[0], [160, 40, 48, 56]);
  assert.deepEqual(frame().values[1], [80, 16, 24, 32]);
});

test('1D history ignores cloud errors and keeps the live fallback', async () => {
  const base = 1700000000000, step = 300000;
  const times = Array.from({ length: 5 }, (_, i) => base + i * step);
  const archive = { times, cols: [[null, null, null, 1, null], [null, null, null, 2, null]] };
  for (const cloud of [() => Promise.reject(Error('offline')), async () => ({ error: 'not_configured' })]) {
    const { d, calls, draws } = historyMock({ archive, cloud });
    await d.history();
    assert.equal(calls.length, 1);
    assert.equal(d.liveFallback, true);
    assert.equal(d.historyNote.hidden, false);
    assert.equal(draws(), 1);
  }
});

test('1D history skips the cloud RPC when local RRD has no gaps', async () => {
  const base = 1700000000000, step = 300000;
  const times = Array.from({ length: 5 }, (_, i) => base + i * step);
  const archive = { times, cols: [[1, 2, 3, 4, 5], [6, 7, 8, 9, 10]] };
  let called = 0;
  const { d, frame } = historyMock({
    archive,
    cloud: async () => { called++; return { dev: 'wan', rows: [] }; }
  });
  await d.history();
  assert.equal(called, 0);
  assert.equal(d.liveFallback, false);
  assert.deepEqual(frame().values[0], [8, 16, 24, 32, 40]);
});

test('1D history skips cloud RPC for a single trailing null bucket', async () => {
  const base = 1700000000000, step = 300000;
  const times = Array.from({ length: 5 }, (_, i) => base + i * step);
  const archive = { times, cols: [[1, 2, 3, 4, null], [5, 6, 7, 8, null]] };
  let called = 0;
  const { d, frame } = historyMock({
    archive,
    cloud: async () => { called++; return { dev: 'wan', rows: [] }; }
  });
  await d.history();
  assert.equal(called, 0);
  assert.equal(d.liveFallback, false);
  assert.deepEqual(frame().values[0], [8, 16, 24, 32, null]);
});

test('1W history skips the cloud RPC even when local RRD has gaps', async () => {
  const base = 1700000000000, step = 300000;
  const times = Array.from({ length: 5 }, (_, i) => base + i * step);
  const archive = { times, cols: [[null, null, null, 1, 2], [null, null, null, 3, 4]] };
  let called = 0;
  const { d } = historyMock({
    range: '1w', archive,
    cloud: async () => { called++; return { dev: 'wan', rows: [] }; }
  });
  await d.history();
  assert.equal(called, 0);
});

test('1D history remembers not_configured and disabled and skips later cloud RPCs', async () => {
  const base = 1700000000000, step = 300000;
  const times = Array.from({ length: 5 }, (_, i) => base + i * step);
  const archive = { times, cols: [[null, null, null, 1, 2], [null, null, null, 3, 4]] };
  for (const error of ['not_configured', 'disabled']) {
    let called = 0;
    const { d } = historyMock({
      archive,
      cloud: async () => { called++; return { error }; }
    });
    await d.history();
    assert.equal(called, 1);
    assert.equal(d.cloudNoThroughput, true);
    await d.history();
    assert.equal(called, 1);
  }
});

test('1D cloud gap-fill leaves the peak series null on filled slots', async () => {
  const base = 1700000000000, step = 300000;
  const times = Array.from({ length: 5 }, (_, i) => base + i * step);
  const archive = { times, cols: [[null, null, null, 3, 4], [null, null, null, 6, 7]] };
  const rows = times.map((t, i) => [t / 1000, 10 + i, 20 + i]);
  const { d, frame } = historyMock({ archive, cloud: async () => ({ dev: 'wan', rows }) });
  await d.history();
  assert.deepEqual(frame().detail.avg[0], [80, 88, 96, 24, 32]);
  assert.deepEqual(frame().detail.peak[0], [null, null, null, 24, 32]);
  assert.deepEqual(frame().detail.peak[1], [null, null, null, 48, 56]);
});

test('Top Devices Live Speed polls client rates only while active', async () => {
  const polls = [], updates = [];
  let stopped = 0, liveCalls = 0, layout = ['clients'];
  const liveRates = async () => {
    liveCalls++;
    return { rates: { 'aa:bb:cc:dd:ee:ff': { down: 800, up: 200, activity: 1000 } }, token: 't', now: 1 };
  };
  const d = liveMock({
    data: { netLabel: s => s, fmtDuration: String, liveRates,
      poll: (fn, interval) => { const entry = { fn, interval, stop() { stopped++; } }; polls.push(entry); return entry; } },
    dashw: { layout: () => layout, updateClients: () => updates.push(1) }
  });
  d.snap = { clients: [{ mac: 'AA:BB:CC:DD:EE:FF', display: 'Laptop', online: true, down: null, up: null }] };
  d.topDevMode = 'data';
  await d.fetchClientRates();
  assert.equal(liveCalls, 0);
  assert.equal(polls.length, 0);

  d.topDevMode = 'live';
  d.topDevModeChanged('live');
  assert.equal(polls.length, 1);
  assert.equal(polls[0].interval, 2);
  await new Promise(setImmediate);
  assert.equal(liveCalls, 1);
  assert.equal(d.snap.clients[0].down, 800);
  assert.equal(d.snap.clients[0].up, 200);
  assert.equal(d.snap.clients[0].activity, 1000);
  assert.equal(updates.length, 1);

  await polls[0].fn();
  assert.equal(liveCalls, 2);

  d.topDevMode = 'data';
  d.topDevModeChanged('data');
  assert.equal(stopped, 1);
  assert.equal(d.clientRatePoll, null);
  await polls[0].fn();
  assert.equal(liveCalls, 2);

  d.topDevMode = 'live';
  d.topDevModeChanged('live');
  await new Promise(setImmediate);
  const before = liveCalls;
  layout = [];
  await d.fetchClientRates();
  assert.equal(liveCalls, before);
  assert.equal(stopped, 2);
  assert.equal(d.clientRatePoll, null);
});

test('Top Devices Live Speed stops polling when disconnected, hidden or unavailable', async () => {
  const polls = [];
  let stopped = 0, liveCalls = 0, layout = ['clients'];
  const liveRates = async () => {
    liveCalls++;
    return { rates: {}, token: 't', now: 1 };
  };
  const d = liveMock({
    data: { netLabel: s => s, fmtDuration: String, liveRates,
      poll: (fn, interval) => { const entry = { fn, interval, stop() { stopped++; } }; polls.push(entry); return entry; } },
    dashw: { layout: () => layout, updateClients: () => {} }
  });
  d.snap = { clients: [] };
  d.root = { isConnected: true };
  d.shown = true;
  d.topDevMode = 'live';
  d.trafficAvailable = false;
  d.topDevModeChanged('live');
  assert.equal(polls.length, 0);
  assert.equal(liveCalls, 0);

  d.trafficAvailable = true;
  d.topDevModeChanged('live');
  assert.equal(polls.length, 1);
  await new Promise(setImmediate);
  assert.equal(liveCalls, 1);

  d.root.isConnected = false;
  await d.fetchClientRates();
  assert.equal(stopped, 1);
  assert.equal(d.clientRatePoll, null);
  assert.equal(liveCalls, 1);

  d.root.isConnected = true;
  d.topDevModeChanged('live');
  assert.equal(polls.length, 2);
  layout = [];
  d.syncClientRates();
  assert.equal(stopped, 2);
  assert.equal(d.clientRatePoll, null);
});

test('Top Devices Live Speed clears stale client rates dropped from lite rates', async () => {
  let response = { rates: { 'aa:bb:cc:dd:ee:ff': { down: 800, up: 200, activity: 1000 } }, token: 't', now: 1 };
  const d = liveMock({
    data: { netLabel: s => s, fmtDuration: String, liveRates: async () => response, poll: () => ({ stop() {} }) },
    dashw: { layout: () => ['clients'], updateClients: () => {} }
  });
  d.snap = { clients: [
    { mac: 'AA:BB:CC:DD:EE:FF', display: 'Laptop', online: true, down: null, up: null },
    { display: 'No MAC', online: true, down: null, up: null }
  ] };
  d.topDevMode = 'live';
  d.trafficAvailable = true;
  d.root = { isConnected: true };
  d.shown = true;
  await d.fetchClientRates();
  assert.equal(d.snap.clients[0].down, 800);
  assert.equal(d.snap.clients[0].up, 200);
  assert.equal(d.snap.clients[0].activity, 1000);

  response = { rates: {}, token: 't', now: 2 };
  await d.fetchClientRates();
  assert.equal(d.snap.clients[0].down, 0);
  assert.equal(d.snap.clients[0].up, 0);
  assert.equal(d.snap.clients[0].activity, 0);
});

test('Top Devices Live Speed forgives one missed read, fails twice and recovers', async () => {
  let response = null, updates = 0, fail = false;
  const d = liveMock({
    data: { netLabel: s => s, fmtDuration: String, liveRates: async () => {
      if (fail) throw new Error('offline');
      return response;
    }, poll: () => ({ stop() {} }) },
    dashw: { layout: () => ['clients'], updateClients: () => updates++ }
  });
  d.snap = { clients: [{ mac: 'AA:BB:CC:DD:EE:FF', display: 'Laptop', online: true, down: null, up: null }] };
  d.topDevMode = 'live';
  d.trafficAvailable = true;
  d.root = { isConnected: true };
  d.shown = true;

  /* one missed read keeps the card as is */
  await d.fetchClientRates();
  assert.equal(d.liveRatesFailed, false);
  assert.equal(updates, 0);
  await d.fetchClientRates();
  assert.equal(d.liveRatesFailed, true);
  assert.equal(updates, 1);

  /* recovery shows rates again */
  response = { rates: { 'aa:bb:cc:dd:ee:ff': { down: 800, up: 200 } }, token: 't', now: 1 };
  await d.fetchClientRates();
  assert.equal(d.liveRatesFailed, false);
  assert.equal(d.snap.clients[0].down, 800);
  assert.equal(d.snap.clients[0].up, 200);
  assert.equal(updates, 2);

  /* a rejected read is a failure too */
  fail = true;
  await d.fetchClientRates();
  assert.equal(d.liveRatesFailed, false);
  await d.fetchClientRates();
  assert.equal(d.liveRatesFailed, true);
  assert.equal(updates, 3);

  fail = false;
  response = { rates: { 'aa:bb:cc:dd:ee:ff': { down: 10, up: 5 } }, token: 't', now: 2 };
  await d.fetchClientRates();
  assert.equal(d.liveRatesFailed, false);
  assert.equal(d.snap.clients[0].down, 10);
  assert.equal(updates, 4);
});

test('Top Devices Live Speed does not start a second read while one is slow', async () => {
  let resolve, liveCalls = 0;
  const d = liveMock({
    data: { netLabel: s => s, fmtDuration: String, liveRates: () => {
      liveCalls++;
      return new Promise((r) => { resolve = r; });
    }, poll: () => ({ stop() {} }) },
    dashw: { layout: () => ['clients'], updateClients: () => {} }
  });
  d.snap = { clients: [] };
  d.topDevMode = 'live';
  d.trafficAvailable = true;
  d.root = { isConnected: true };
  d.shown = true;
  const first = d.fetchClientRates();
  const second = d.fetchClientRates();
  await Promise.resolve();
  assert.equal(first, second);
  assert.equal(liveCalls, 1);
  resolve({ rates: {}, token: 't', now: 1 });
  await first;
  assert.equal(d.clientRateFetch, null);
});
