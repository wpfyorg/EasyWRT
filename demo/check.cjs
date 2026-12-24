// Run after python3 demo/build.py. Exercise the bundle without a browser or router.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const bundle = fs.readFileSync(`${__dirname}/../dist/demo/demo.js`, 'utf8');
const clock = { now: () => 1700000000000 };
class DemoDate extends Date { static now() { return clock.now(); } }
const { modules, snap, pages, rates, health } = vm.runInNewContext(
  bundle.replace(/start\(\);\s*$/, '({ modules, snap, pages, rates, health })'), { Date: DemoDate });
const menu = require('../overlay/usr/share/luci/menu.d/easywrt.json');
for (const [route, item] of Object.entries(menu)) {
  if (item.action.type !== 'view') continue;
  const [, name] = pages[route.slice('admin/'.length)];
  assert.equal(typeof modules[name].render, 'function', route);
}
for (const name of ['cortex.activity', 'cortex.accesspoints', 'cortex.nlbw'])
  assert.equal(typeof modules[name], 'object', `demo bundle missing ${name}`);
const connected = [...snap.ports, ...snap.wifaces].flatMap(link => link.clients);
assert.equal(connected.length, snap.clients.length);
assert(snap.clients.every(client => connected.includes(client)));
assert.equal(new Set(connected.map(client => client.mac)).size, connected.length);
const samples = Array.from({ length: 300 }, (_, i) => rates(1700000000 + i));
assert(samples.every(pair => pair.every(value => Number.isFinite(value) && value > 0)));
assert(samples.some(([down, up]) => up > down));
assert(samples.some(([down]) => down > 40e6));

async function simulate() {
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
}
simulate().catch(err => { console.error(err); process.exitCode = 1; });
