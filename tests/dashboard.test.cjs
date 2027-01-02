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
    dom: { content(n, kids) { if (n && kids) n.textContent = [].concat(kids).filter((k) => typeof k == 'string').join(''); } }, _: s => s, E: () => ({}), cui: { store() {}, icon() {} },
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
    data: { rrdPath: () => 'wan', netLabel: (s) => s }, L: { resolveDefault: p => p } });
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
    data: { rrdPath: () => 'wan', netLabel: (s) => s },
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

test('port history follows the old graph, and only for the default uplink', async () => {
  const hour = Math.floor(Date.now() / 3600000) * 3600000;
  const times = [5, 4, 3, 2].map((h) => hour - h * 3600000);
  const archive = { times, cols: [[1, 2, 3, 4], [5, 6, 7, 8]] };
  for (const up of ['wan', 'wan2']) {
    const { d, frame } = historyMock({ archive, cloud: async () => ({ dev: 'wan', rows: [] }) });
    Object.assign(d, { chartView: 'internet', cloudNoThroughput: true });
    Object.assign(d.snap, { offload: true, wans: [{ name: up, device: up, l3_device: up, up: true }], ports: [],
      usage: { offload: true, since: hour / 1000 - 9000, days: {}, hb: [[hour / 1000 - 7200, 180000, 360000], [hour / 1000 - 3600, 360000, 720000]] } });
    await d.history();
    assert.deepEqual(frame().values[0].map(Math.round), up == 'wan' ? [8, 16, 24, 400, 800] : [8, 16, 24, 32], up);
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

test('offload warning shows only on the live graph', () => {
  const d = liveMock({ L: { url: (p) => p } });
  d.offloadNote = { hidden: true, textContent: '' };
  d.range = 'live';
  d.offloadWarn = true;
  d.showOffloadNote();
  assert.equal(d.offloadNote.hidden, false);
  assert.match(d.offloadNote.textContent, /ethtool/);
  d.range = '1d';
  d.showOffloadNote();
  assert.equal(d.offloadNote.hidden, true);
});

function liveBuilds() {
  const path = require('node:path');
  const root = path.resolve(__dirname, '..');
  return [ process.env.UCODE_BUILD || '.work/ctest25', '.work/ctest' ]
    .map(b => path.join(root, b))
    .filter(d => fs.existsSync(path.join(d, 'ucode')) && fs.existsSync(path.join(d, 'fs.so')));
}
const liveSkip = liveBuilds().length ? false : 'requires local ucode build with fs.so';

function liveTestEnv({ ethtool = true } = {}) {
  const os = require('node:os'), path = require('node:path');
  const root = path.resolve(__dirname, '..');
  const builds = liveBuilds();
  assert.ok(builds.length, 'requires local ucode build with fs.so');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ew-live-'));
  const net = path.join(tmp, 'net');
  fs.mkdirSync(net);
  const firewall = path.join(tmp, 'firewall');
  const clock = path.join(tmp, 'clock');
  const hwout = path.join(tmp, 'ethtool.out');
  const hwlog = path.join(tmp, 'ethtool.log');
  const route4 = path.join(tmp, 'route4');
  const route6 = path.join(tmp, 'route6');
  const usageFile = path.join(tmp, 'usage.json');
  const portState = path.join(tmp, 'port.json');
  fs.writeFileSync(firewall, '');
  fs.writeFileSync(clock, '0');
  fs.writeFileSync(hwout, '');
  fs.writeFileSync(hwlog, '');
  fs.writeFileSync(route4, '');
  fs.writeFileSync(route6, '');
  fs.writeFileSync(path.join(tmp, 'uci.uc'), `import * as fs from 'fs';
export function cursor() {
  return { foreach: function(pkg, type, cb) {
    if (pkg != 'firewall' || type != 'defaults') return;
    let o = {};
    for (let raw in split(fs.readfile(${JSON.stringify(firewall)}) ?? '', '\\n')) {
      let m = match(trim(raw), /^option\\s+(\\S+)\\s+(.+)$/);
      if (!m) continue;
      let v = trim(m[2]), q = substr(v, 0, 1);
      if (q == "'" || q == '"') { let r = substr(v, 1), e = index(r, q); v = e >= 0 ? substr(r, 0, e) : r; }
      o[m[1]] = v;
    }
    cb(o);
  } };
}
`);
  const ethtoolPath = path.join(tmp, 'ethtool');
  if (ethtool) {
    fs.writeFileSync(ethtoolPath, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${hwlog}'\ncat '${hwout}'\n`);
    fs.chmodSync(ethtoolPath, 0o755);
  }
  const missingTool = path.join(tmp, 'no-ethtool');
  const env = {
    tmp, net, firewall, clock, hwout, hwlog, route4, route6, ethtoolPath, missingTool,
    dev(name) {
      const dir = path.join(net, name);
      fs.mkdirSync(path.join(dir, 'statistics'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'statistics/rx_bytes'), '0');
      fs.writeFileSync(path.join(dir, 'statistics/tx_bytes'), '0');
      return dir;
    },
    dsaPort(name, conduit = 'eth0') {
      env.dev(conduit);
      const dir = env.dev(name);
      fs.writeFileSync(path.join(dir, 'phys_switch_id'), 'mt7530\n');
      fs.symlinkSync(`../${conduit}`, path.join(dir, `lower_${conduit}`), 'dir');
    },
    upper(name, lower) {
      const dir = env.dev(name);
      fs.symlinkSync(`../${lower}`, path.join(dir, `lower_${lower}`), 'dir');
      fs.symlinkSync(`../${name}`, path.join(net, lower, `upper_${name}`), 'dir');
    },
    bridge(port, br = 'br-lan') {
      const b = env.dev(br);
      fs.mkdirSync(path.join(b, 'bridge'));
      fs.symlinkSync(`../${br}`, path.join(net, port, 'master'), 'dir');
    },
    driver(name, driver) {
      const device = path.join(net, name, 'device');
      fs.mkdirSync(device, { recursive: true });
      fs.symlinkSync(`/drivers/${driver}`, path.join(device, 'driver'), 'dir');
    },
    run(body) {
      const path = require('node:path');
      const prelude = `
function set_sw(dev, rx, tx) {
  fs.writefile(SYS_NET + '/' + dev + '/statistics/rx_bytes', '' + rx);
  fs.writefile(SYS_NET + '/' + dev + '/statistics/tx_bytes', '' + tx);
}
function set_hw(text) { fs.writefile(${JSON.stringify(hwout)}, text); }
function set_clock(ms) { fs.writefile(${JSON.stringify(clock)}, '' + ms); }
function set_fw(flow, hwOn) { fs.writefile(${JSON.stringify(firewall)}, "config defaults\\n\\toption flow_offloading '" + flow + "'\\n\\toption flow_offloading_hw '" + hwOn + "'\\n"); }
function set_route(dev) { fs.writefile(ROUTE4, "Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT\\n" + dev + " 00000000 00000000 0003 0 0 0 00000000 0 0 0\\n"); }
function ethtool_calls() {
  let n = 0;
  for (let l in split(fs.readfile(${JSON.stringify(hwlog)}) ?? '', '\\n'))
    if (length(trim(l))) n++;
  return n;
}
`;
      let src = fs.readFileSync(path.join(root, 'overlay/usr/sbin/cortex-live'), 'utf8');
      src = src.replace("import * as ubus from 'ubus';", '').replace("import * as uloop from 'uloop';", '');
      src = src.replace("const SYS_NET = '/sys/class/net', ETHTOOL = '/usr/sbin/ethtool', ETHTOOL_ALT = '/sbin/ethtool';",
        `const SYS_NET = ${JSON.stringify(net)}, ETHTOOL = ${JSON.stringify(ethtoolPath)}, ETHTOOL_ALT = ${JSON.stringify(missingTool)};`);
      src = src.replace("const ROUTE4 = '/proc/net/route', ROUTE6 = '/proc/net/ipv6_route', CHECK_MS = 60000;",
        `const ROUTE4 = ${JSON.stringify(route4)}, ROUTE6 = ${JSON.stringify(route6)}, CHECK_MS = 60000;`);
      src = src.replace("const USAGE_FILE = '/etc/easywrt/nlbwmon-port-usage.json', PORT_STATE = '/tmp/cortex-live-port';",
        `const USAGE_FILE = ${JSON.stringify(usageFile)}, PORT_STATE = ${JSON.stringify(portState)};`);
      src = src.replace(/function now_ms\(\) \{[^}]*\}/,
        `function now_ms() {\n\treturn +trim(fs.readfile(${JSON.stringify(clock)}) ?? '0');\n}`);
      src = src.slice(0, src.indexOf('uloop.init();')) + prelude + "let RESULT;\n" + body + "\nprint(sprintf('%J', RESULT));\n";
      const script = path.join(tmp, 'live.uc');
      fs.writeFileSync(script, src);
      const res = require('node:child_process').spawnSync(
        path.join(builds[0], 'ucode'),
        [ '-L', path.join(builds[0], '*.so'), '-L', path.join(tmp, '*.uc'), script ],
        { encoding: 'utf8', timeout: 10000 });
      if (res.status !== 0)
        throw new Error(`cortex-live test failed: ${res.stderr}\n${res.stdout}`);
      const lines = res.stdout.trim().split('\n');
      return JSON.parse(lines[lines.length - 1]);
    },
    cleanup() { fs.rmSync(tmp, { recursive: true, force: true }); }
  };
  return env;
}

test('cortex-live uses DSA port hardware counters while hardware offloading is on', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dsaPort('wan');
    const r = e.run(`
set_fw('1', '1'); set_route('wan'); set_clock(1000);
set_sw('wan', 1000, 200);
set_hw('     rx_bytes: 1000\\n     tx_bytes: 200\\n     RxBytes: 50000\\n     TxBytes: 60000\\n');
let a = sample();
set_clock(3000); set_sw('wan', 1100, 250);
set_hw('     rx_bytes: 1100\\n     tx_bytes: 250\\n     RxBytes: 52000\\n     TxBytes: 63000\\n');
let b = sample();
RESULT = { a: a.d.wan, b: b.d.wan, calls: ethtool_calls() };
`);
    assert.deepEqual(r.a, [50000, 60000]);
    assert.deepEqual(r.b, [52000, 63000]);
    assert.equal(r.calls, 2);
  } finally { e.cleanup(); }
});

test('cortex-live keeps software counters when hardware offloading is off', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dsaPort('wan');
    const r = e.run(`
set_fw('0', '0'); set_route('wan'); set_clock(1000);
set_sw('wan', 1000, 200);
set_hw('     RxBytes: 50000\\n     TxBytes: 60000\\n');
let a = sample();
set_clock(3000); set_sw('wan', 1100, 250);
let b = sample();
RESULT = { a: a.d.wan, b: b.d.wan, calls: ethtool_calls() };
`);
    assert.deepEqual(r.a, [1000, 200]);
    assert.deepEqual(r.b, [1100, 250]);
    assert.equal(r.calls, 0);
  } finally { e.cleanup(); }
});

test('cortex-live changes source without a spike or negative rate', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dsaPort('wan');
    const r = e.run(`
set_fw('0', '0'); set_route('wan'); set_clock(1000);
set_sw('wan', 1000, 200);
set_hw('     RxBytes: 50000\\n     TxBytes: 60000\\n');
let a = sample();
set_clock(3000); set_sw('wan', 1100, 250);
let b = sample();
set_clock(63000); set_fw('1', '1'); set_sw('wan', 1200, 300);
set_hw('     RxBytes: 54000\\n     TxBytes: 66000\\n');
let c = sample();
set_clock(65000); set_sw('wan', 1300, 350);
set_hw('     RxBytes: 56000\\n     TxBytes: 69000\\n');
let d = sample();
set_clock(126000); set_fw('0', '0'); set_sw('wan', 1400, 400);
let f = sample();
set_clock(128000); set_sw('wan', 1500, 450);
let g = sample();
RESULT = { a: a.d.wan, b: b.d.wan, c: c.d.wan, d: d.d.wan, f: f.d.wan, g: g.d.wan };
`);
    assert.deepEqual(r.a, [1000, 200]);
    assert.deepEqual(r.b, [1100, 250]);
    assert.deepEqual(r.c, r.b, 'switch to hardware keeps the previous total');
    assert.deepEqual(r.d, [3100, 3250]);
    assert.deepEqual(r.f, r.d, 'switch back to software keeps the previous total');
    assert.deepEqual(r.g, [3200, 3300]);
    const seq = [r.a, r.b, r.c, r.d, r.f, r.g];
    for (let i = 1; i < seq.length; i++) {
      assert.ok(seq[i][0] >= seq[i - 1][0] && seq[i][1] >= seq[i - 1][1], 'no negative delta');
      assert.ok(seq[i][0] - seq[i - 1][0] <= 5000 && seq[i][1] - seq[i - 1][1] <= 5000, 'no false spike');
    }
  } finally { e.cleanup(); }
});

test('cortex-live falls back to software when ethtool is missing and warns', { skip: liveSkip }, () => {
  const e = liveTestEnv({ ethtool: false });
  try {
    e.dsaPort('wan');
    const r = e.run(`
set_fw('1', '1'); set_route('wan'); set_clock(1000);
set_sw('wan', 1000, 200);
let a = sample();
set_clock(3000); set_sw('wan', 1100, 250);
let b = sample();
RESULT = { a: a.d.wan, b: b.d.wan, warn: a.warn, calls: ethtool_calls() };
`);
    assert.deepEqual(r.a, [1000, 200]);
    assert.deepEqual(r.b, [1100, 250]);
    assert.equal(r.warn, 'no-ethtool');
    assert.equal(r.calls, 0);
  } finally { e.cleanup(); }
});

test('cortex-live ignores unknown stat names until the next check', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dsaPort('wan');
    const r = e.run(`
set_fw('1', '1'); set_route('wan'); set_clock(1000);
set_sw('wan', 1000, 200);
set_hw('     rx_bytes: 1000\\n     tx_bytes: 200\\n     SomeOther: 1\\n');
let a = sample();
set_clock(3000); set_sw('wan', 1100, 250);
let b = sample();
set_clock(62000); set_sw('wan', 1200, 300);
let c = sample();
RESULT = { a: a.d.wan, b: b.d.wan, c: c.d.wan, calls: ethtool_calls(), warn: a.warn };
`);
    assert.deepEqual(r.a, [1000, 200]);
    assert.deepEqual(r.b, [1100, 250]);
    assert.equal(r.calls, 2, 'not asked again until the next minute');
    assert.equal(r.warn, null);
  } finally { e.cleanup(); }
});

test('cortex-live maps a PPPoE upper on the port only when it is the sole upper', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dsaPort('wan');
    e.upper('pppoe-wan', 'wan');
    const r = e.run(`
set_fw('1', '1'); set_route('pppoe-wan'); set_clock(1000);
set_sw('wan', 1000, 200); set_sw('pppoe-wan', 900, 150);
set_hw('     RxBytes: 50000\\n     TxBytes: 60000\\n');
let a = sample();
set_clock(3000); set_sw('wan', 1010, 210); set_sw('pppoe-wan', 910, 160);
set_hw('     RxBytes: 52000\\n     TxBytes: 63000\\n');
let b = sample();
RESULT = { a: a.d.wan, ap: a.d['pppoe-wan'], b: b.d['pppoe-wan'], calls: ethtool_calls() };
`);
    assert.deepEqual(r.a, [50000, 60000]);
    assert.deepEqual(r.ap, [50000, 60000]);
    assert.deepEqual(r.b, [52000, 63000]);
    assert.equal(r.calls, 2, 'one ethtool call per sample for both devices');
  } finally { e.cleanup(); }
});

test('cortex-live keeps software counters when the port is in a bridge', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dsaPort('wan');
    e.upper('pppoe-wan', 'wan');
    e.bridge('wan');
    const r = e.run(`
set_fw('1', '1'); set_route('pppoe-wan'); set_clock(1000);
set_sw('wan', 1000, 200); set_sw('pppoe-wan', 900, 150);
set_hw('     RxBytes: 50000\\n     TxBytes: 60000\\n');
let a = sample();
RESULT = { w: a.d.wan, p: a.d['pppoe-wan'], calls: ethtool_calls() };
`);
    assert.deepEqual(r.w, [1000, 200]);
    assert.deepEqual(r.p, [900, 150]);
    assert.equal(r.calls, 0);
  } finally { e.cleanup(); }
});

test('cortex-live rejects hardware counters that stand still while software moves', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dsaPort('wan');
    const r = e.run(`
set_fw('1', '1'); set_route('wan'); set_clock(1000);
set_sw('wan', 1000, 200);
set_hw('     RxBytes: 50000\\n     TxBytes: 60000\\n');
let a = sample();
set_clock(3000); set_sw('wan', 1200, 300);
let b = sample();
set_clock(5000); set_sw('wan', 1400, 400);
let c = sample();
set_clock(7000); set_sw('wan', 1600, 500);
let d = sample();
set_clock(9000); set_sw('wan', 1800, 600);
let f = sample();
RESULT = { a: a.d.wan, b: b.d.wan, c: c.d.wan, d: d.d.wan, f: f.d.wan, calls: ethtool_calls() };
`);
    assert.deepEqual(r.a, [50000, 60000]);
    assert.deepEqual(r.b, r.a, 'one mismatch does not fall back');
    assert.deepEqual(r.c, r.a, 'second mismatch keeps the previous total on fallback');
    assert.deepEqual(r.d, [50200, 60100]);
    assert.deepEqual(r.f, [50400, 60200]);
    assert.equal(r.calls, 3, 'stopped asking after the standstill');
  } finally { e.cleanup(); }
});

test('cortex-live reads mtk_soc_eth hardware counters without a DSA port', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dev('eth1');
    e.driver('eth1', 'mtk_soc_eth');
    const r = e.run(`
set_fw('1', '1'); set_route('eth1'); set_clock(1000);
set_sw('eth1', 1000, 200);
set_hw('     rx_bytes: 50000\\n     tx_bytes: 60000\\n');
let a = sample();
set_clock(3000); set_sw('eth1', 1100, 250);
set_hw('     rx_bytes: 52000\\n     tx_bytes: 63000\\n');
let b = sample();
RESULT = { a: a.d.eth1, b: b.d.eth1, calls: ethtool_calls() };
`);
    assert.deepEqual(r.a, [50000, 60000]);
    assert.deepEqual(r.b, [52000, 63000]);
    assert.equal(r.calls, 2);
  } finally { e.cleanup(); }
});

test('cortex-live does not use rx_bytes from other drivers or as DSA stats', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dev('eth2');
    e.driver('eth2', 'other_driver');
    e.dsaPort('wan');
    const r = e.run(`
set_fw('1', '1'); set_route('eth2'); set_clock(1000);
set_sw('eth2', 1000, 200); set_sw('wan', 1000, 200);
set_hw('     rx_bytes: 50000\\n     tx_bytes: 60000\\n');
let a = sample();
RESULT = { e: a.d.eth2, w: a.d.wan, calls: ethtool_calls() };
`);
    assert.deepEqual(r.e, [1000, 200]);
    assert.deepEqual(r.w, [1000, 200]);
    assert.equal(r.calls, 0, 'only the route device chain is probed');
  } finally { e.cleanup(); }
});

test('cortex-live does not fall back for one packet between software and hardware reads', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dsaPort('wan');
    const r = e.run(`
set_fw('1', '1'); set_route('wan'); set_clock(1000);
set_sw('wan', 1000, 200);
set_hw('     RxBytes: 50000\\n     TxBytes: 60000\\n');
let a = sample();
set_clock(3000); set_sw('wan', 1000, 200);
set_hw('     RxBytes: 51000\\n     TxBytes: 61000\\n');
let b = sample();
set_clock(5000); set_sw('wan', 1100, 250);
set_hw('     RxBytes: 51000\\n     TxBytes: 61000\\n');
let c = sample();
set_clock(7000); set_sw('wan', 1100, 250);
set_hw('     RxBytes: 51000\\n     TxBytes: 61000\\n');
let d = sample();
set_clock(9000); set_sw('wan', 1200, 300);
set_hw('     RxBytes: 53000\\n     TxBytes: 63000\\n');
let f = sample();
RESULT = { a: a.d.wan, b: b.d.wan, c: c.d.wan, d: d.d.wan, f: f.d.wan, calls: ethtool_calls() };
`);
    assert.deepEqual(r.a, [50000, 60000]);
    assert.deepEqual(r.b, [51000, 61000]);
    assert.deepEqual(r.c, [51000, 61000]);
    assert.deepEqual(r.d, [51000, 61000]);
    assert.deepEqual(r.f, [53000, 63000]);
    assert.equal(r.calls, 5);
  } finally { e.cleanup(); }
});


test('cortex-live stores port totals, survives resets and exposes usage', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dsaPort('wan');
    const r = e.run(`
set_fw('1', '1'); set_route('wan'); set_clock(1000);
set_sw('wan', 1000, 200); set_hw('     RxBytes: 50000\\n     TxBytes: 60000\\n');
let a = sample();
set_clock(3000); set_sw('wan', 1100, 250); set_hw('     RxBytes: 52000\\n     TxBytes: 63000\\n');
let b = sample();
set_clock(5000); set_sw('wan', 1200, 300); set_hw('     RxBytes: 1000\\n     TxBytes: 2000\\n');
let c = sample();
set_clock(7000); set_sw('wan', 1300, 350); set_hw('     RxBytes: 3000\\n     TxBytes: 5000\\n');
let d = sample();
save_usage(time());
let u = json(fs.readfile(${JSON.stringify(e.tmp + '/usage.json')}) ?? 'null');
RESULT = { offload: a.offload, days: u?.days, since: u?.since, port: json(fs.readfile(${JSON.stringify(e.tmp + '/port.json')}) ?? 'null') };
`);
    assert.equal(r.offload, true);
    assert.ok(r.since > 0);
    const days = Object.values(r.days);
    const sum = days.reduce((n, v) => [ n[0] + v[0], n[1] + v[1] ], [ 0, 0 ]);
    assert.deepEqual(sum, [4000, 6000]);
    assert.equal(r.port.rx, 3000);
  } finally { e.cleanup(); }
});

test('dashboard port totals, label and history use hardware offload usage', () => {
  const d = liveMock({ data: { fmtBytes: String, netLabel: s => s, fmtDuration: String } });
  const h = Math.floor(Date.now() / 3600000) * 3600;
  const key = (ms) => { const t = new Date(ms), pad = (n) => String(n).padStart(2, '0'); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; };
  const today = new Date(); today.setHours(0, 0, 0, 0);
  d.snap = { offload: true, usage: { offload: true, since: Math.floor((today.getTime() - 3600000) / 1000), hb: [[h - 3600, 3600, 7200], [h, 7200, 14400]], days: { [key(today.getTime() - 86400000)]: [100, 200], [key(today.getTime())]: [300, 400] } } };
  d.periodStart = today.getTime() - 86400000;
  d.range = '1d'; d.metricMenu = { value: 'average' }; d.historyRequest = 0; d.chartView = 'internet'; d.historyMod = {};
  d.selectedKey = ''; d.dev = { name: 'wan', facing: false }; d.chartDev = () => ({ name: 'wan', facing: false });
  d.showOffloadNote = () => {};
  const pt = d.portTotals();
  assert.deepEqual([pt.rx, pt.tx], [400, 600]);
  assert.equal(pt.incomplete, true);
  assert.match(d.usageLabel({ info: {} }, d.periodStart, '/etc/easywrt/nlbwmon', Date.now(), true, null, pt.since), /Data Usage since/);
  assert.ok(d.usageNode());
  const series = d.portHistory('1d');
  assert.ok(series.times.length >= 2);
  const nowS = Math.floor(Date.now() / 1000), elapsed = Math.max(1, nowS - h);
  assert.deepEqual(series.cols[0], [1, 7200 / elapsed]);
  const monthly = d.portHistory('1w');
  assert.equal(monthly.times[0], today.getTime() - 3600000, 'the first point starts with the counter');
  assert.deepEqual(monthly.cols[0], [100 / 3600, 300 / Math.max(1, nowS - Math.floor(today.getTime() / 1000))]);
});


test('cortex-live saves on clock rollback and keeps hourly buckets sorted and unique', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dsaPort('wan');
    const r = e.run(`
set_fw('1', '1'); set_route('wan'); set_clock(1000);
set_sw('wan', 1000, 200); set_hw('     RxBytes: 50000\\n     TxBytes: 60000\\n');
sample();
set_clock(3000); set_sw('wan', 1100, 250); set_hw('     RxBytes: 52000\\n     TxBytes: 63000\\n');
sample();
usage.flush = time() + 7200;
const h = int(time() / 3600) * 3600;
usage.hb = [[h + 7200, 9, 9], [h, 1, 1], [h, 2, 2]];
set_clock(5000); set_sw('wan', 1200, 300); set_hw('     RxBytes: 54000\\n     TxBytes: 66000\\n');
sample();
let u = json(fs.readfile(${JSON.stringify(e.tmp + '/usage.json')}) ?? 'null');
RESULT = { flush: u.flush, hb: u.hb, now: time() };
`);
    assert.ok(r.flush <= r.now, 'future flush timestamp was repaired');
    const times = r.hb.map((x) => x[0]);
    assert.deepEqual(times, [ ...new Set(times) ].sort((a, b) => a - b));
    assert.ok(r.hb.every((x) => x[0] <= r.now));
    assert.equal(r.hb.find((x) => x[0] === Math.floor(r.now / 3600) * 3600)[1] >= 2000, true);
  } finally { e.cleanup(); }
});


test('cortex-live publishes every cortex.live method the pages and ACL use', { skip: liveSkip }, () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const root = path.resolve(__dirname, '..');
  const builds = liveBuilds();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ew-live-pub-'));
  try {
    const out = path.join(tmp, 'published.json');
    fs.writeFileSync(path.join(tmp, 'ubus.uc'), `import * as fs from 'fs';
export function connect() {
  return { publish: function(name, obj) {
    let res = { name: name, methods: keys(obj) };
    if (obj.usage) res.usage = obj.usage.call({ args: {} });
    fs.writefile(${JSON.stringify(out)}, sprintf('%J', res));
    return { subscribed: function() { return false; }, notify: function() {} };
  } };
}
export function error() { return ''; }
`);
    fs.writeFileSync(path.join(tmp, 'uloop.uc'), `export function init() {}
export function timer() { return { set: function() {} }; }
export function run() {}
export function end() {}
export function signal() {}
`);
    fs.writeFileSync(path.join(tmp, 'uci.uc'), `export function cursor() { return { foreach: function() {} }; }\n`);
    let src = fs.readFileSync(path.join(root, 'overlay/usr/sbin/cortex-live'), 'utf8');
    src = src.replace("const USAGE_FILE = '/etc/easywrt/nlbwmon-port-usage.json', PORT_STATE = '/tmp/cortex-live-port';",
      `const USAGE_FILE = ${JSON.stringify(path.join(tmp, 'usage.json'))}, PORT_STATE = ${JSON.stringify(path.join(tmp, 'port.json'))};`);
    fs.writeFileSync(path.join(tmp, 'usage.json'), JSON.stringify({ since: 1700000000, hb: [], days: {} }));
    const script = path.join(tmp, 'live.uc');
    fs.writeFileSync(script, src);
    const res = require('node:child_process').spawnSync(
      path.join(builds[0], 'ucode'),
      [ '-L', path.join(builds[0], '*.so'), '-L', path.join(tmp, '*.uc'), script ],
      { encoding: 'utf8', timeout: 5000 });
    assert.equal(res.status, 0, res.stderr);
    const pub = JSON.parse(fs.readFileSync(out, 'utf8'));
    const expected = new Set();
    const scan = (file, re) => {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      for (const m of text.matchAll(re)) expected.add(m[1]);
    };
    scan('overlay/www/luci-static/resources/cortex/data.js', /object:\s*'cortex\.live',\s*method:\s*'([^']+)'/g);
    scan('overlay/www/luci-static/resources/view/cortex/dashboard.js', /object:\s*'cortex\.live',\s*method:\s*'([^']+)'/g);
    for (const f of ['luci-app-cortex.json', 'easywrt-monitoring.json']) {
      const acl = JSON.parse(fs.readFileSync(path.join(root, 'overlay/usr/share/rpcd/acl.d', f), 'utf8'));
      const entry = Object.values(acl)[0];
      for (const m of entry.read.ubus['cortex.live'] || []) if (!m.startsWith(':')) expected.add(m);
    }
    assert.equal(pub.name, 'cortex.live');
    for (const m of expected) assert.ok(pub.methods.includes(m), `published cortex.live.${m}`);
    assert.deepEqual(Object.keys(pub.usage).sort(), [ 'days', 'hb', 'offload', 'since' ]);
    assert.equal(pub.usage.since, 0, 'no readable port: the page keeps its normal total');
    assert.equal('raw' in pub.usage || 'port' in pub.usage, false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('cortex-live starts a new baseline when the port changes', { skip: liveSkip }, () => {
  const e = liveTestEnv();
  try {
    e.dsaPort('wan');
    const r = e.run(`
set_fw('1', '1'); set_route('wan'); set_clock(1000);
set_sw('wan', 1000, 200); set_hw('     RxBytes: 50000\\n     TxBytes: 60000\\n');
sample();
set_clock(3000); set_sw('wan', 1100, 250); set_hw('     RxBytes: 52000\\n     TxBytes: 63000\\n');
sample();
let before = 0; for (let k in keys(usage.days)) before += usage.days[k][0] + usage.days[k][1];
add_usage([ 900000, 900000 ], time(), 'wan2');
let mid = 0; for (let k in keys(usage.days)) mid += usage.days[k][0] + usage.days[k][1];
add_usage([ 901000, 902000 ], time() + 1, 'wan2');
save_usage(time());
let after = 0; for (let k in keys(usage.days)) after += usage.days[k][0] + usage.days[k][1];
RESULT = { before: before, mid: mid, after: after, port: usage.port };
`);
    assert.equal(r.mid, r.before, 'new port adds nothing');
    assert.equal(r.after, r.mid + 3000, 'new port counts from its new baseline');
    assert.equal(r.port, 'wan2');
  } finally { e.cleanup(); }
});
