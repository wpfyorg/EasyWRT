'use strict';
const fs = require('fs'), path = require('path'), test = require('node:test'), assert = require('node:assert');
const root = path.join(__dirname, '..', 'overlay/www/luci-static/resources');

test('poll ticks reuse slow snapshot fields and share host hints across modules', async () => {
  const calls = [];
  const fixtures = {
    'system.board': { hostname: 'Gateway' },
    'system.info': { uptime: 10 },
    'network.interface.dump': [],
    'network.wireless.status': {},
    'network.device.status': { up: true, statistics: {} },
    'luci-rpc.getNetworkDevices': {},
    'luci-rpc.getWirelessDevices': {},
    'luci-rpc.getHostHints': { 'aa:bb:cc:dd:ee:01': { name: 'pc', ipaddrs: [ '192.168.1.2' ] } },
    'luci-rpc.getDHCPLeases': { dhcp_leases: [] },
    'luci.getBuiltinEthernetPorts': [],
    'uci.get': { values: {} },
    'file.read': { data: '' },
    'file.list': { entries: [] },
    'file.exec': { code: 0, stdout: '{"columns":[],"data":[]}' },
    'session.access': { access: false },
    'easywrt.aps.list': { aps: [] }
  };
  const rpc = { declare: spec => async () => {
    const key = `${spec.object}.${spec.method}`;
    calls.push(key);
    return fixtures[key] ?? {};
  } };
  const L = {
    env: { resource_version: '1', resource: '/resources' }, resource: p => '/' + p,
    toArray: v => v ?? [],
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    require: () => Promise.reject(new Error('optional module absent'))
  };
  const baseclass = { extend: obj => obj };
  const models = { lookup: () => null };
  const poll = { add() { return { stop() {} }; } };
  const uci = { load: async () => {}, loadPackage: async () => {} };
  const env = {
    baseclass, models, rpc, poll, uci, L, window: { L }, document: {},
    _: s => s, E: () => ({}), getComputedStyle: () => ({ getPropertyValue: () => '' }),
    setTimeout, clearTimeout
  };
  const load = (file, args) => {
    let src = fs.readFileSync(path.join(root, file), 'utf8');
    src = src.replace(/^'require ([^']+?)(?: as ([^']+))?';$/gm, '');
    const names = Object.keys(args), vals = Object.values(args);
    return Function(...names, src)(...vals);
  };
  const data = load('cortex/data.js', env);
  const ap = load('cortex/accesspoints.js', { ...env, data });

  for (let tick = 0; tick < 2; tick++) {
    await Promise.all([ data.load(true), ap.snapshot(true) ]);
    const count = key => calls.filter(c => c === key).length;
    assert.equal(count('luci-rpc.getHostHints'), tick === 0 ? 1 : 0, `tick ${tick}: hints once across both modules`);
    assert.equal(count('luci-rpc.getDHCPLeases'), tick === 0 ? 1 : 0, `tick ${tick}: leases cached`);
    assert.equal(count('luci-rpc.getWirelessDevices'), tick === 0 ? 1 : 0, `tick ${tick}: Wi-Fi devices cached while polling`);
    assert.equal(count('uci.get'), tick === 0 ? 1 : 0, `tick ${tick}: network config cached`);
    assert.equal(count('luci-rpc.getNetworkDevices'), 1, `tick ${tick}: device counters fresh`);
    assert.equal(count('network.interface.dump'), 1, `tick ${tick}: interface state fresh`);
    assert.equal(count('system.info'), tick === 0 ? 1 : 0, `tick ${tick}: system info cached`);
    calls.length = 0;
  }
});
