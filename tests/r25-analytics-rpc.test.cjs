// NODE_PATH=.work/tests/node_modules node --test tests/r25-analytics-rpc.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const overlay = path.join(root, 'overlay');
const backendPath = path.join(overlay, 'usr/share/rpcd/ucode/easywrt-analytics.uc');
const aclPath = path.join(overlay, 'usr/share/rpcd/acl.d/easywrt-analytics.json');
const exe = path.join(root, '.work/ctest25/ucode');
const hasUcode = fs.existsSync(exe) && fs.existsSync(path.join(root, '.work/ctest25/fs.so'));

function rewrite(src, mapping) {
  const ordered = Object.entries(mapping).sort((a, b) => b[0].length - a[0].length);
  for (let i = 0; i < ordered.length; i++) src = src.split(ordered[i][0]).join(`__EWPATH_${i}__`);
  for (let i = 0; i < ordered.length; i++) src = src.split(`__EWPATH_${i}__`).join(ordered[i][1]);
  return src;
}

function fixture({ usbInfo = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ew-analytics-'));
  const etc = path.join(tmp, 'etc');
  const dir = path.join(etc, 'easywrt-analytics');
  const init = path.join(etc, 'init.d/easywrt-analytics');
  const log = path.join(tmp, 'service.log');
  const fail = path.join(tmp, 'service.fail');
  const usb = path.join(tmp, 'usb.managed');
  const running = path.join(tmp, 'service.running');
  const mod = path.join(tmp, 'mod');
  fs.mkdirSync(path.join(etc, 'init.d'), { recursive: true });
  fs.mkdirSync(path.join(mod, 'cortex'), { recursive: true });
  fs.symlinkSync(path.join(root, '.work/ctest25/fs.so'), path.join(mod, 'fs.so'));
  fs.writeFileSync(init, `#!/bin/sh\necho "$1" >> '${log}'\nif [ -f '${fail}' ] && [ "$(cat '${fail}')" = "$1" ]; then exit 1; fi\nexit 0\n`);
  fs.chmodSync(init, 0o755);
  fs.writeFileSync(usb, '1:8:1');
  fs.writeFileSync(running, '1');
  fs.writeFileSync(path.join(mod, 'ubus.uc'),
    `let fs = require('fs');\n` +
    `return { connect: function() { let r = trim(fs.readfile('${running}', 16) || '') == '1'; return { ` +
    `call: function() { return { 'easywrt-analytics': { instances: { main: { running: r } } } }; }, disconnect: function() {} }; } };\n`);
  fs.writeFileSync(path.join(mod, 'cortex/geoip.uc'),
    `'use strict';\nexport function available() { return true; }\n` +
    `export function lookup(ip) { return ip == '8.8.8.8' ? 'us' : (ip == '1.1.1.1' ? 'AU' : null); }\n`);
  fs.writeFileSync(path.join(mod, 'cortex/regional.uc'),
    `'use strict';\nexport function summary(days) { return { days: days, rows: [ { region: 'US', n: days } ] }; }\n` +
    `export function flows(opts) { return { args: opts, rows: [], total: 0, matched: 0, capped: false, routeCounts: { all: 0, direct: 0, vpn: 0, unknown: 0 }, protocolsByRoute: { all: {}, direct: {}, vpn: {}, unknown: {} } }; }\n`);
  fs.writeFileSync(path.join(mod, 'cortex/storage.uc'),
    `'use strict'; import * as fs from 'fs';\n` +
    `export function storage(action) { let m = trim(fs.readfile('${usb}', 64) || ''); return action == 'status' ? { managed: m } : {}; }\n`);
  fs.writeFileSync(path.join(mod, 'cortex/analyticsstore.uc'),
    `'use strict'; import * as fs from 'fs';\n` +
    `export function usbReady() { return trim(fs.readfile('${usb}', 64) || '') != ''; }\n` +
    (usbInfo ? `export function usbInfo() { let raw = fs.readfile('${tmp}/usbinfo.json', 1024); return raw ? json(raw) : {}; }\n` : '') +
    `export function switchCheck() { return { ok: true }; };\n` +
    `export function clear() { fs.writefile('${tmp}/cleared', '1'); return { ok: true }; };\n`);

  let source = fs.readFileSync(backendPath, 'utf8');
  source = rewrite(source, {
    '/etc/easywrt-analytics': dir,
    '/etc/init.d/easywrt-analytics': init
  });
  source = source.replace('const owner = 0;', 'const owner = ' + process.getuid() + ';');
  source = source.replace("return { 'easywrt.analytics':", "const obj = { 'easywrt.analytics':");
  source += `\nlet request = json(ARGV[1]); print(sprintf('%J', obj['easywrt.analytics'][ARGV[0]].call({ args: request })));\n`;
  const script = path.join(tmp, 'analytics.uc');
  fs.writeFileSync(script, source);

  function call(method, args = {}) {
    const res = spawnSync(exe, [
      '-L', path.join(mod, '*.so'), '-L', path.join(mod, '*.uc'),
      script, method, JSON.stringify(args)
    ], { encoding: 'utf8', timeout: 10000 });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }
  function actions() {
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
  }
  function cleanup() { fs.rmSync(tmp, { recursive: true, force: true }); }
  return { tmp, etc, dir, init, log, fail, usb, running, mod, script, call, actions, cleanup };
}

test('analytics ACL keeps read and write methods separate', () => {
  const acl = JSON.parse(fs.readFileSync(aclPath, 'utf8'))['easywrt-analytics'];
  assert.deepEqual(acl.read, { ubus: { 'easywrt.analytics': [ 'status', 'summary', 'lookup', 'routes', 'flows', 'geoip_status', 'traffic_status' ] } });
  assert.deepEqual(acl.write, { ubus: { 'easywrt.analytics': [ 'configure', 'clear', 'geoip_download', 'approve_drive', 'traffic_switch' ] } });
  for (const method of [ 'configure', 'clear', 'geoip_download', 'approve_drive', 'traffic_switch' ]) {
    assert.equal(acl.read.ubus['easywrt.analytics'].includes(method), false, `read-only users must not get ${method}`);
  }
});

test('analytics RPC argument declarations use typed defaults', () => {
  const src = fs.readFileSync(backendPath, 'utf8');
  const blocks = [ ...src.matchAll(/args:\s*\{([^}]*)\}/g) ].map(m => m[1]);
  assert.equal(blocks.length, 5);
  for (const block of blocks) assert.doesNotMatch(block, /\bnull\b/);
  assert.match(src, /configure:\s*\{\s*args:\s*\{[^}]*events:\s*false[^}]*regions:\s*false[^}]*usb:\s*false/);
  assert.match(src, /flows:\s*\{\s*args:\s*\{[^}]*q:\s*''[^}]*geoip:\s*false[^}]*providers:\s*false/);
});

test('analytics RPC status reports flags, geoip and running state', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = fixture();
  try {
    assert.deepEqual(fx.call('status'), { events: false, regions: false, usb: false, days: 90, driveApproved: false, geoip: true, running: true });
    fs.writeFileSync(fx.running, '0');
    assert.equal(fx.call('status').running, false);
  } finally { fx.cleanup(); }
});

test('analytics RPC reports pending and saved state when the store provides it', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = fixture();
  try {
    fs.mkdirSync(fx.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fx.dir, 'usb.enabled'), '');
    assert.deepEqual(fx.call('status'), {
      events: false, regions: false, usb: true, days: 90, driveApproved: false, geoip: true, running: true, usbReady: true
    });
    fs.writeFileSync(path.join(fx.tmp, 'usbinfo.json'), JSON.stringify({ pending: true, saved: 1700003600 }));
    assert.deepEqual(fx.call('status'), {
      events: false, regions: false, usb: true, days: 90, driveApproved: false, geoip: true, running: true, usbReady: true,
      pending: true, saved: 1700003600
    });
    fs.writeFileSync(path.join(fx.tmp, 'usbinfo.json'), JSON.stringify({ pending: false, saved: 'bad' }));
    assert.deepEqual(fx.call('status'), {
      events: false, regions: false, usb: true, days: 90, driveApproved: false, geoip: true, running: true, usbReady: true,
      pending: false
    });
  } finally { fx.cleanup(); }
});

test('analytics RPC still works when the store lacks usbInfo', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = fixture({ usbInfo: false });
  try {
    fs.mkdirSync(fx.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fx.dir, 'usb.enabled'), '');
    assert.deepEqual(fx.call('status'), {
      events: false, regions: false, usb: true, days: 90, driveApproved: false, geoip: true, running: true, usbReady: true
    });
  } finally { fx.cleanup(); }
});

test('analytics RPC clear runs the clear method, restarts the recorder and reports restart failure', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = fixture();
  try {
    let result = fx.call('clear');
    assert.equal(typeof result.events, 'boolean');
    assert.equal(fs.existsSync(path.join(fx.tmp, 'cleared')), true);
    assert.deepEqual(fx.actions().slice(-2), [ 'stop', 'disable' ]);
    fs.writeFileSync(path.join(fx.tmp, 'cleared'), '0');
    fs.writeFileSync(fx.fail, 'disable');
    result = fx.call('clear');
    assert.deepEqual(result, { error: 'restart' });
  } finally { fx.cleanup(); }
});

test('analytics configure enables, restarts, stops and disables the service', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = fixture();
  try {
    let result = fx.call('configure', { events: true, days: 0 });
    assert.equal(result.events, true);
    assert.equal(result.regions, false);
    assert.deepEqual(fx.actions(), [ 'enable', 'restart' ]);
    const st = fs.lstatSync(path.join(fx.dir, 'events.enabled'));
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(fs.statSync(fx.dir).mode & 0o777, 0o700);

    fs.writeFileSync(fx.log, '');
    result = fx.call('configure', { regions: true, events: false });
    assert.equal(result.events, false);
    assert.equal(result.regions, true);
    assert.deepEqual(fx.actions(), [ 'enable', 'restart' ]);

    fs.writeFileSync(fx.log, '');
    result = fx.call('configure', { regions: false });
    assert.equal(result.regions, false);
    assert.deepEqual(fx.actions(), [ 'stop', 'disable' ]);
  } finally { fx.cleanup(); }
});

test('analytics configure validates USB and rolls back marker and service failures', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = fixture();
  try {
    fs.writeFileSync(fx.usb, '');
    let result = fx.call('configure', { events: true, usb: true });
    assert.deepEqual(result, { error: 'usb' });
    assert.equal(fs.existsSync(path.join(fx.dir, 'events.enabled')), false);
    assert.deepEqual(fx.actions(), []);

    fs.writeFileSync(fx.usb, '1:8:1');
    result = fx.call('configure', { usb: true });
    assert.equal(result.usb, true);
    assert.equal(result.usbReady, true);
    assert.equal(fx.call('status').usbReady, true);

    fs.writeFileSync(fx.fail, 'restart');
    fs.writeFileSync(fx.log, '');
    result = fx.call('configure', { events: true });
    assert.deepEqual(result, { error: 'service' });
    assert.equal(fs.existsSync(path.join(fx.dir, 'events.enabled')), false);
    assert.equal(fs.existsSync(path.join(fx.dir, 'usb.enabled')), true);

    fs.unlinkSync(fx.fail);
    result = fx.call('configure', { events: true, usb: false });
    assert.equal(result.events, true);
    assert.equal(result.usb, false);
  } finally { fx.cleanup(); }
});

test('analytics RPC validates summary days and bounds geoip lookups', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = fixture();
  try {
    assert.deepEqual(fx.call('summary', { days: 7 }), { days: 7, rows: [ { region: 'US', n: 7 } ] });
    assert.deepEqual(fx.call('summary', { days: 1 }), { days: 1, rows: [ { region: 'US', n: 1 } ] });
    for (const days of [ 0, 2, 31, '7' ]) assert.deepEqual(fx.call('summary', { days }), { error: 'invalid' });

    const ok = fx.call('lookup', { ips: [ '8.8.8.8', '1.1.1.1', '9.9.9.9', 'not-an-ip', '8.8.8.8' ] });
    assert.deepEqual(ok, { countries: { '8.8.8.8': 'US', '1.1.1.1': 'AU' } });
    const many = Array.from({ length: 257 }, () => '8.8.8.8');
    assert.deepEqual(fx.call('lookup', { ips: many }), { error: 'limit' });
    assert.deepEqual(fx.call('lookup', { ips: '8.8.8.8' }), { error: 'invalid' });
  } finally { fx.cleanup(); }
});

test('analytics flows validates args and forwards geoip/provider gating', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = fixture();
  try {
    assert.deepEqual(fx.call('flows', { q: '8.8.8.8', geoip: true, providers: true }).args,
      { q: '8.8.8.8', geoip: true, providers: false });
    assert.deepEqual(fx.call('flows', {}).args, { q: '', geoip: false, providers: false });
    const filters = { clients: { '192.168.1.5': 'laptop' }, countries: { US: 'united states' }, scopes: { private: 'private network' } };
    assert.deepEqual(fx.call('flows', { q: '8.8.8.8', filters }).args,
      { q: '8.8.8.8', geoip: false, providers: false, filters });
    assert.deepEqual(fx.call('flows', { q: 'x'.repeat(257) }), { error: 'invalid' });
    assert.deepEqual(fx.call('flows', { q: 5 }), { error: 'invalid' });
    assert.deepEqual(fx.call('flows', { geoip: 'yes' }), { error: 'invalid' });
  } finally { fx.cleanup(); }
});
