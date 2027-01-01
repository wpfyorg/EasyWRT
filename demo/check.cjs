// Run after python3 demo/build.py. Exercise the bundle without a browser or router.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const bundle = fs.readFileSync(`${__dirname}/../dist/demo/demo.js`, 'utf8');
const theme = fs.readFileSync(`${__dirname}/../dist/demo/theme.js`, 'utf8');
for (const saved of ['true', 'false', null]) {
  const document = { documentElement: { dataset: {} } };
  vm.runInNewContext(theme, { document, localStorage: { getItem: key => key === 'demo.dark' ? saved : null } });
  assert.equal(document.documentElement.dataset.darkmode, String(saved === 'true'));
}
vm.runInNewContext(theme, { document: { documentElement: {} } }); // Storage unavailable.
const clock = { now: () => 1700000000000 };
class DemoDate extends Date { static now() { return clock.now(); } }
const { modules, snap, pages, rates, health, L } = vm.runInNewContext(
  bundle.replace(/start\(\);\s*$/, '({ modules, snap, pages, rates, health, L })'), { Date: DemoDate });
const menu = require('../overlay/usr/share/luci/menu.d/easywrt.json');
for (const [route, item] of Object.entries(menu)) {
  if (item.action.type !== 'view') continue;
  const [, name] = pages[route.slice('admin/'.length)];
  assert.equal(typeof modules[name].render, 'function', route);
}
for (const name of ['cortex.activity', 'cortex.accesspoints', 'cortex.nlbw', 'cortex.history'])
  assert.equal(typeof modules[name], 'object', `demo bundle missing ${name}`);
assert.equal(menu['admin/ports'].title, 'Hardware');
assert.ok(pages.timeline, 'demo bundle missing timeline view');
const connected = [...snap.ports, ...snap.wifaces].flatMap(link => link.clients);
assert.equal(connected.length, snap.clients.length);
assert(snap.clients.every(client => connected.includes(client)));
assert.equal(new Set(connected.map(client => client.mac)).size, connected.length);
const samples = Array.from({ length: 300 }, (_, i) => rates(1700000000 + i));
assert(samples.every(pair => pair.every(value => Number.isFinite(value) && value > 0)));
assert(samples.some(([down, up]) => up > down));
assert(samples.some(([down]) => down > 40e6));

async function simulate() {
  const timeline = await modules.rpc.declare({ object: 'easywrt.timeline', method: 'events' })();
  assert(timeline.events.length >= 6);
  assert(timeline.events.every(event => event.time > 0 && event.category && event.action));
  assert(['port', 'wifi', 'internet', 'vpn', 'system', 'device'].every(cat => timeline.events.some(event => event.category === cat)));
  const hw = await modules.rpc.declare({ object: 'cortex.hw', method: 'hardware' })();
  assert.equal(hw.model, snap.board.model);
  assert.equal(hw.memoryTotal, snap.info.memory.total);
  assert(hw.radios.length === snap.radios.length);
  const summary = await modules.rpc.declare({ object: 'easywrt.analytics', method: 'summary' })(7);
  assert.equal(summary.days, 7);
  assert(summary.regions.every(region => /^[A-Z]{2}$/.test(region.code)));
  assert.equal(typeof (await L.require('cortex.nlbw')).periods, 'function');
  const call = method => modules.rpc.declare({ object: 'cortex.speedtest', method })();
  assert.equal((await call('status')).state, 'idle');
  await call('start');
  assert.equal((await call('status')).phase, 'latency');
  const before = health(), memory = snap.info.memory.available;
  clock.now = () => 1700000003000;
  assert.equal((await call('status')).phase, 'download');
  const during = health();
  assert(during.idle - before.idle < before.idle);
  assert.notEqual(snap.info.memory.available, memory);
  clock.now = () => 1700000006000;
  assert.equal((await call('status')).phase, 'upload');
  clock.now = () => 1700000010000;
  assert.equal((await call('status')).state, 'done');
  await call('start');
  await call('cancel');
  assert.equal((await call('status')).state, 'cancelled');
  assert.equal((await call('set_schedule')).ok, false);
  assert.equal(L.url('admin/network/wireless'), '?wifi');
  assert.equal(L.url('admin/network/diagnostics'), '?settings/internet#latency');
  assert.equal(L.url('admin/network/network', '#lan'), '?settings/networks#lan');
  assert.equal(L.url('admin/status/channel_analysis'), '?wifi/chanai');
  const rpc = (object, method, ...args) => modules.rpc.declare({ object, method })(...args);
  const update = await rpc('easywrt.update', 'status');
  assert.equal(update.current, '25.12.6-r29');
  assert.equal(update.latest, '25.12.6-r26');
  assert.equal((await rpc('easywrt.update', 'install')).ok, false);
  assert.equal((await rpc('easywrt.addons', 'install', 'wifi')).ok, false);
  assert.equal((await rpc('easywrt.addons', 'onboarding', 'skip')).ok, false);
  assert.equal((await rpc('easywrt.storage', 'clear')).ok, false);
  const proc = await rpc('cortex.hw', 'processes');
  assert(proc.processes.some(p => p.name === 'hostapd' && p.cpu > 0));
  assert.equal(proc.cores, 4);
  assert.equal((await rpc('cortex.speedtest', 'set_schedule', { enabled: true })).ok, false);
  const events = await rpc('easywrt.timeline', 'events');
  assert(events.events.length >= 10);
  assert(events.events.some(e => e.action === 'Service started'));
}
simulate().catch(err => { console.error(err); process.exitCode = 1; });
