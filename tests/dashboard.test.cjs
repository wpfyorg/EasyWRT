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

test('stream and fallback default to one second, with a point per tick despite jitter', () => {
  const d = dashboard(false);
  const service = fs.readFileSync(root + '/../../../usr/sbin/cortex-live', 'utf8');
  assert.match(service, /const PERIOD = 1000;/);
  assert.equal(d.delay(), 1150); // includes the sparkline's 150 ms rendering delay
  for (const t of [1001, 2002, 2999, 4001, 6002])
    d.count('uplink', t, t * 100, t * 10, t, d.dev);
  assert.deepEqual(d.recent.map(b => b.t), [2002, 3002, 4002, 6002]);
  assert.deepEqual(d.recent.at(-1).latest, d.live);
});

test('five-minute chart bounds samples, distinguishes peaks and resets per interface', () => {
  const d = dashboard(false);
  d.recordLive(d.dev, [1000, 20, 60]);
  d.recordLive(d.dev, [1250, 40, 30]);
  assert.deepEqual(d.recent[0].avg, [30, 45]);
  assert.deepEqual(d.recent[0].peak, [40, 60]);
  for (let i = 2; i <= 305; i++) d.recordLive(d.dev, [1000 * i, i, 1]);
  assert.equal(d.recent.length, 300);
  assert.equal(d.recent[0].t, 6000);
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
  timers.get(3000)();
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
  d.recordLive(d.dev, [3000, 3, 4]);
  d.recordLive(d.dev, [3250, 5, 6]);
  await d.history();
  assert.equal(frame.times.length, 300);
  assert.deepEqual(frame.values[0].slice(-3), [1, null, 5]);
  assert.deepEqual(frame.detail.avg[1].slice(-3), [2, null, 5]);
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
  assert.deepEqual(children.map(c => c.lastChild.textContent), ['Now 16000', 'Now 1600', '']);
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
