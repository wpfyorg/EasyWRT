// NODE_PATH=.work/tests/node_modules node --test tests/r25-analytics-rpc-host.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const overlay = path.join(root, 'overlay');
const backendPath = path.join(overlay, 'usr/share/rpcd/ucode/easywrt-analytics.uc');
const cortex = path.join(overlay, 'usr/share/ucode/cortex');
const exe = path.join(root, '.work/ctest25/ucode');
const fsSo = path.join(root, '.work/ctest25/fs.so');
const hasUcode = fs.existsSync(exe) && fs.existsSync(fsSo);
const uid = process.getuid();

function rewrite(src, mapping) {
  const ordered = Object.entries(mapping).sort((a, b) => b[0].length - a[0].length);
  for (let i = 0; i < ordered.length; i++) src = src.split(ordered[i][0]).join(`__EWPATH_${i}__`);
  for (let i = 0; i < ordered.length; i++) src = src.split(`__EWPATH_${i}__`).join(ordered[i][1]);
  return src;
}

function geoIndex(dir) {
  // EWGEO2 boundary list: 8.8.8.8 is US, everything else unknown.
  const data = Buffer.alloc(17 + 2 + 8 + 2);
  Buffer.from('EWGEO2').copy(data, 0);
  data.writeUInt32BE(2, 8);
  data.writeUInt8(1, 16);
  data.write('US', 17, 'ascii');
  Buffer.from([ 8, 8, 8, 8, 8, 8, 8, 9, 1, 0 ]).copy(data, 19);
  fs.writeFileSync(path.join(dir, 'geoip.bin'), data, { mode: 0o600 });
}

function setup({ delay = 0, stopWait = null, barrier = false } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ew-analytics-host-')));
  const etc = path.join(tmp, 'etc');
  const dir = path.join(etc, 'easywrt-analytics');
  const init = path.join(etc, 'init.d/easywrt-analytics');
  const ram = path.join(tmp, 'ram');
  const activity = path.join(tmp, 'activity');
  const mod = path.join(tmp, 'mod');
  const base = path.join(tmp, 'private');
  const point = path.join(base, 'volume');
  const marker = path.join(base, 'owner');
  const mounts = path.join(tmp, 'mounts');
  const log = path.join(tmp, 'service.log');
  const trafficDir = path.join(etc, 'easywrt/nlbwmon');
  const trafficHelper = path.join(tmp, 'easywrt-traffic-persist');
  const watchdogInit = path.join(etc, 'init.d/easywrt-nlbwmon-watchdog');
  const nlbwmonInit = path.join(etc, 'init.d/nlbwmon');
  const nlbwmonLog = path.join(tmp, 'nlbwmon.log');
  const initEntered = path.join(tmp, 'init.entered');
  const initRelease = path.join(tmp, 'init.release');
  const logread = path.join(tmp, 'logread');
  const uci = path.join(tmp, 'uci');
  const trafficLog = path.join(tmp, 'traffic.log');
  const wdLog = path.join(tmp, 'watchdog.log');
  const logfile = path.join(tmp, 'messages.log');
  const helperRc = path.join(tmp, 'helper.rc');
  const helperOut = path.join(tmp, 'helper.out');
  const wdRc = path.join(tmp, 'watchdog.rc');
  for (const p of [ path.join(etc, 'init.d'), dir, ram, activity, path.join(mod, 'cortex'), point, trafficDir ])
    fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(trafficDir, '20261201.db'), 'traffic-data!');
  fs.writeFileSync(uci,
    `#!/bin/sh\n[ -f '${tmp}/uci.out' ] || exit 1\ncat '${tmp}/uci.out'\n`);
  fs.writeFileSync(trafficHelper,
    `#!/bin/sh\necho "$1" >> '${trafficLog}'\n` +
    `rc=$(cat '${helperRc}' 2>/dev/null || echo 0)\n` +
    `if [ "$rc" = 0 ]; then\n` +
    `  if [ "$1" = enable ]; then printf '%s\\n' '${trafficDir}' > '${tmp}/uci.out'; else rm -f '${tmp}/uci.out'; fi\n` +
    `fi\ncat '${helperOut}' 2>/dev/null\nexit "$rc"\n`);
  fs.writeFileSync(watchdogInit,
    `#!/bin/sh\necho "$1" >> '${wdLog}'\nexit $(cat '${wdRc}' 2>/dev/null || echo 0)\n`);
  fs.writeFileSync(nlbwmonInit,
    `#!/bin/sh\ncase "$1" in\n  enabled) exit 0;;\n  running) exit 1;;\n  *) echo "$1" >> '${nlbwmonLog}'; exit 0;;\nesac\n`);
  fs.writeFileSync(logread, `#!/bin/sh\ncat '${logfile}' 2>/dev/null\nexit 0\n`);
  for (const p of [ uci, trafficHelper, watchdogInit, nlbwmonInit, logread ]) fs.chmodSync(p, 0o755);
  for (const p of [ dir, ram, activity, base, point, mod ]) fs.chmodSync(p, 0o700);
  fs.symlinkSync(fsSo, path.join(mod, 'fs.so'));
  const lockProbe = path.join(tmp, 'lockprobe.uc');
  fs.writeFileSync(lockProbe,
    `import * as fs from 'fs';\n` +
    `let f = fs.open('${dir}', 'r');\n` +
    `if (!f || !f.lock('xn')) exit(1);\n` +
    `f.close();\n`);
  fs.writeFileSync(init,
    `#!/bin/sh\n` +
    `echo "$1 start" >> '${log}'\n` +
    (barrier ? `touch '${initEntered}'\nwhile [ ! -e '${initRelease}' ]; do sleep 0.02; done\n` : '') +
    `"${exe}" -L "${path.dirname(fsSo)}/*.so" "${lockProbe}" || exit 1\n` +
    (delay ? `sleep ${delay}\n` : '') +
    `echo "$1 end" >> '${log}'\nexit 0\n`);
  fs.chmodSync(init, 0o755);

  const geo = rewrite(fs.readFileSync(path.join(cortex, 'geoip.uc'), 'utf8'), {
    "const DIR = '/etc/easywrt-analytics';": `const DIR = '${dir}';`,
    "const WORK = '/tmp/easywrt-geoip';": `const WORK = '${path.join(tmp, 'geoip-work')}';`
  }).replaceAll('st.uid == 0', `st.uid == ${uid}`).replaceAll('st.uid != 0', `st.uid != ${uid}`);
  fs.writeFileSync(path.join(mod, 'cortex/geoip.uc'), geo);

  const regional = fs.readFileSync(path.join(cortex, 'regional.uc'), 'utf8');
  fs.writeFileSync(path.join(mod, 'cortex/regional.uc'), regional);

  const identifier = '11111111-2222-3333-4444-555555555555';
  const devstr = spawnSync(exe, [ '-L', path.dirname(fsSo) + '/*.so', '-e',
    `import * as fs from 'fs'; let st = fs.stat('${point}'); print(st.dev.major + ':' + st.dev.minor);` ],
    { encoding: 'utf8' }).stdout.trim();
  assert.match(devstr, /^\d+:\d+$/);
  const nodes = path.join(tmp, 'sys/class/block');
  const real = path.join(tmp, 'usb1/sda/sda1');
  const scsi = path.join(tmp, 'usb1/sda/port:1.0/host0/target0/0:0:0:0');
  for (const p of [ nodes, path.join(tmp, 'sys/dev/block'), real, scsi ])
    fs.mkdirSync(p, { recursive: true });
  fs.symlinkSync(real, path.join(nodes, 'sda1'));
  fs.symlinkSync(path.dirname(real), path.join(nodes, 'sda'));
  fs.symlinkSync(real, path.join(tmp, 'sys/dev/block', devstr));
  fs.writeFileSync(path.join(real, 'dev'), devstr);
  fs.writeFileSync(path.join(real, 'size'), '200000');
  fs.writeFileSync(path.join(real, 'ro'), '0');
  fs.mkdirSync(path.join(real, 'holders'));
  fs.writeFileSync(path.join(path.dirname(real), 'diskseq'), '42');
  fs.symlinkSync(scsi, path.join(path.dirname(real), 'device'));
  fs.writeFileSync(path.join(path.dirname(real), 'serial'), 'drive-1');
  const approval = path.join(activity, 'reattach.json');
  fs.writeFileSync(approval, JSON.stringify({
    id: identifier, identity: `drive-1:200000:ext4:${identifier}` }), { mode: 0o600 });
  fs.chmodSync(approval, 0o600);

  let usb = fs.readFileSync(path.join(cortex, 'usb.uc'), 'utf8');
  usb = usb.replace('\\/tmp\\/easywrt-log-drive\\/volume', point.replace(/\//g, '\\/'));
  usb = usb.replace("fs.lstat('/dev/' + name)?.type", "'block'")
    .replace("'/sbin/block info /dev/' + name + ' 2>/dev/null'",
      "`echo '/dev/sda1: UUID=\"" + identifier + "\" TYPE=\"ext4\"'`")
    .replace('fs.realpath(m[3]) != m[3]', 'false')
    .replace("fs.access(m[3], 'w')", 'true');
  usb = rewrite(usb, {
    '/tmp/easywrt-log-drive': base,
    '/proc/self/mountinfo': mounts,
    '/sys/': path.join(tmp, 'sys') + '/'
  }).replaceAll('st.uid == 0', `st.uid == ${uid}`).replaceAll('st?.uid == 0', `st?.uid == ${uid}`);
  fs.writeFileSync(path.join(mod, 'cortex/usb.uc'), usb);

  const store = rewrite(fs.readFileSync(path.join(cortex, 'analyticsstore.uc'), 'utf8'), {
    '/tmp/easywrt-analytics': ram,
    '/etc/easywrt-analytics': dir,
    '/etc/easywrt-activity': activity,
    '/tmp/easywrt-log-drive/volume': point,
    '/sys/class/block/': nodes + '/'
  }).replaceAll('st.uid == 0', `st.uid == ${uid}`).replaceAll('st.uid != 0', `st.uid != ${uid}`);
  fs.writeFileSync(path.join(mod, 'cortex/analyticsstore.uc'), store);

  const storage = rewrite(fs.readFileSync(path.join(cortex, 'storage.uc'), 'utf8'), {
    '/etc/easywrt-activity': activity,
    '/etc/easywrt-analytics': dir,
    '/tmp/easywrt-analytics': ram,
    '/tmp/easywrt-log-drive/volume': point,
    '/sys/': path.join(tmp, 'sys') + '/'
  }).replaceAll("fs.stat('/etc').uid", String(uid))
    .replaceAll('st.uid != 0', `st.uid != ${uid}`)
    .replaceAll('file.uid != 0', `file.uid != ${uid}`);
  fs.writeFileSync(path.join(mod, 'cortex/storage.uc'), storage);

  fs.writeFileSync(marker, '36:' + devstr);
  fs.writeFileSync(mounts, `36 35 ${devstr} / ${point} rw - ext4 /dev/sda1 rw\n`);

  const script = path.join(tmp, 'analytics.uc');
  const wrapper = path.join(tmp, 'ucode-wrapper');
  fs.writeFileSync(wrapper,
    `#!/bin/sh\nexec "${exe}" -L "${path.dirname(fsSo)}/*.so" -L "${mod}/*.uc" "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  fs.writeFileSync(path.join(mod, 'ubus.uc'),
    `import * as fs from 'fs';\n` +
    `function q(s) { return "'" + s + "'"; }\n` +
    `function connect(a, b) { if (b != null) fs.writefile('${tmp}/connect-timeout', sprintf('%s', b)); return { call: () => null, disconnect: () => {}, defer: (obj, method, params, cb) => {\n` +
    `  if (obj != 'file' || method != 'exec' || !params || !params.command) return null;\n` +
    `  let cmd = q(params.command);\n` +
    `  for (let a in params.params || []) cmd += ' ' + q(a);\n` +
    `  let out = '${tmp}/defer.out', err = '${tmp}/defer.err', rc = '${tmp}/defer.rc';\n` +
    `  let p = fs.popen(cmd + ' >' + q(out) + ' 2>' + q(err) + '; echo $? >' + q(rc), 'r');\n` +
    `  if (p) { p.read(); p.close(); }\n` +
    `  let code = int(trim(fs.readfile(rc) ?? '-1'));\n` +
    `  cb(0, { code: code, stdout: fs.readfile(out) ?? '', stderr: fs.readfile(err) ?? '' });\n` +
    `  return true;\n` +
    `} }; }\n` +
    `return { connect };\n`);

  let source = rewrite(fs.readFileSync(backendPath, 'utf8'), {
    '/etc/easywrt-analytics': dir,
    '/etc/init.d/easywrt-analytics': init,
    '/etc/easywrt/nlbwmon': trafficDir,
    '/usr/libexec/easywrt-traffic-persist': trafficHelper,
    '/etc/init.d/easywrt-nlbwmon-watchdog': watchdogInit,
    '/etc/init.d/nlbwmon': nlbwmonInit,
    '/sbin/logread': logread,
    "const uciBin = 'uci';": `const uciBin = '${uci}';`,
    "const ucodeBin = '/usr/bin/ucode';": `const ucodeBin = '${wrapper}';`,
    "const analyticsScript = '/usr/share/rpcd/ucode/easywrt-analytics.uc';": `const analyticsScript = '${script}';`
  });
  source = source.replace('const owner = 0;', 'const owner = ' + process.getuid() + ';');
  if (stopWait != null) source = source.replace('const stopWait = 5000;', `const stopWait = ${stopWait};`);
  source = source.replace("return { 'easywrt.analytics':", "const obj = { 'easywrt.analytics':");
  source += `\nlet request = json(ARGV[1]); let reply = null; let ret = obj['easywrt.analytics'][ARGV[0]].call({ args: request, reply: (v) => { reply = v; } }); print(sprintf('%J', reply !== null ? reply : ret));\n`;
  fs.writeFileSync(script, source);

  function args() {
    return [ '-L', path.join(mod, '*.so'), '-L', path.join(mod, '*.uc'), script ];
  }
  function call(method, data = {}) {
    const res = spawnSync(exe, [ ...args(), method, JSON.stringify(data) ], { encoding: 'utf8', timeout: 10000 });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }
  function callAsync(method, data = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(exe, [ ...args(), method, JSON.stringify(data) ], { stdio: [ 'ignore', 'pipe', 'pipe' ] });
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err || `exit ${code}`)));
    });
  }
  function actions() {
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
  }
  function cleanup() { fs.rmSync(tmp, { recursive: true, force: true }); }
  return { tmp, dir, init, ram, activity, mod, marker, mounts, point, log, trafficDir, trafficHelper, watchdogInit, nlbwmonInit, nlbwmonLog, initEntered, initRelease, logread, uci, trafficLog, wdLog, logfile, helperRc, helperOut, wdRc, call, callAsync, actions, cleanup };
}

test('analytics RPC uses real geoip and regional modules', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    assert.deepEqual(fx.call('status'), { events: false, regions: false, usb: false, days: 90, driveApproved: true, geoip: false, running: false, stored: { ram: 0, flash: 0 } });
    assert.deepEqual(fx.call('geoip_status'), { present: false, size: null, download: fx.call('geoip_status').download, job: null });
    assert.ok(fx.call('geoip_status').download > 0);
    geoIndex(fx.dir);
    assert.equal(fx.call('status').geoip, true);
    assert.equal(fx.call('geoip_status').size, 29);
    assert.deepEqual(fx.call('lookup', { ips: [ '8.8.8.8', '8.8.8.8', 'not-an-ip' ] }),
      { countries: { '8.8.8.8': 'US' } });
    const csv = path.join(fx.tmp, 'asn.csv');
    fs.writeFileSync(csv, '8.8.8.0,8.8.8.255,15169,Google LLC\n');
    const build = spawnSync('python3', [path.join(root, 'tools/build-geoip.py'), '--asn', csv, fx.dir]);
    assert.equal(build.status, 0, String(build.stderr));
    assert.equal(fx.call('status').providers, true);
    assert.deepEqual(fx.call('lookup', { ips: [ '8.8.8.8', 'ff02::4150' ] }),
      { countries: { '8.8.8.8': 'US' }, providers: { '8.8.8.8': 'Google' } });

    const now = Math.floor(Date.now() / 1000);
    const day = Math.floor((now - 86400) / 86400) * 86400;
    const state = {
      v: 1, since: day, hourly: {},
      daily: {
        [String(day)]: {
          US: {
            direct: 100, vpn: 20, unknown: 0, connections: 2,
            devices: { '192.168.1.5': { direct: 100, vpn: 20, unknown: 0, connections: 2 } }
          }
        }
      }
    };
    fs.writeFileSync(path.join(fx.ram, 'regions.json'), JSON.stringify(state), { mode: 0o600 });
    const summary = fx.call('summary', { days: 7 });
    assert.equal(summary.available, true);
    assert.equal(fx.call('summary', { days: 1 }).available, true);
    assert.ok(Array.isArray(summary.regions));
    const us = summary.regions.find(r => r.code === 'US');
    assert.ok(us);
    assert.equal(us.direct, 100);
    assert.equal(us.vpn, 20);
    assert.equal(us.connections, 2);
    assert.equal(us.devices[0].device, '192.168.1.5');
    assert.deepEqual(fx.call('summary', { days: 2 }), { error: 'invalid' });
  } finally { fx.cleanup(); }
});

test('analytics RPC accepts only a helper-managed USB mount from storage', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    const ok = fx.call('configure', { events: true, usb: true });
    assert.equal(ok.events, true);
    assert.equal(ok.usb, true);
    assert.equal(ok.usbReady, true);
    let st = fx.call('status');
    assert.equal(st.usbReady, true);
    assert.equal(st.pending, false);
    assert.equal('saved' in st, false);
    const saved = 1700003600;
    for (const name of [ 'events.json', 'regions.json' ]) {
      const p = path.join(fx.point, name);
      fs.writeFileSync(p, name === 'events.json' ? '[]' : '{}', { mode: 0o600 });
      fs.utimesSync(p, saved, saved);
    }
    fs.writeFileSync(path.join(fx.ram, 'pending.json'), '{"events":""}', { mode: 0o600 });
    st = fx.call('status');
    assert.equal(st.pending, true);
    assert.equal(st.saved, saved);
    const mountsText = fs.readFileSync(fx.mounts, 'utf8');
    fs.writeFileSync(fx.mounts, '');
    st = fx.call('status');
    assert.equal(st.usbReady, false);
    assert.equal(st.pending, true);
    assert.equal('saved' in st, false);
    fs.writeFileSync(fx.mounts, mountsText);
    assert.deepEqual(fx.actions(), [ 'enable start', 'enable end', 'restart start', 'restart end' ]);
    const off = fx.call('configure', { usb: false });
    assert.equal(off.usb, false);
    assert.equal('usbReady' in off, false);

    fs.writeFileSync(fx.marker, 'wrong');
    const rejected = fx.call('configure', { usb: true });
    assert.deepEqual(rejected, { error: 'usb' });
    assert.equal(fs.existsSync(path.join(fx.dir, 'usb.enabled')), false);
    assert.equal(fs.existsSync(path.join(fx.dir, 'events.enabled')), true);
  } finally { fx.cleanup(); }
});

test('analytics RPC rejects USB enable without storage approval', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    fs.rmSync(path.join(fx.activity, 'reattach.json'));
    assert.deepEqual(fx.call('configure', { events: true, usb: true }), { error: 'usb' });
    assert.equal(fs.existsSync(path.join(fx.dir, 'usb.enabled')), false);
    assert.equal(fs.existsSync(path.join(fx.dir, 'events.enabled')), false);
    assert.deepEqual(fx.actions(), []);
  } finally { fx.cleanup(); }
});

test('analytics RPC answers busy instead of waiting for concurrent configure writes', async (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup({ barrier: true });
  try {
    const first = fx.callAsync('configure', { events: true });
    await waitForFile(fx.initEntered);
    const second = await fx.callAsync('configure', { regions: true });
    fs.writeFileSync(fx.initRelease, '1');
    const a = await first;
    const b = second;
    const ok = [ a, b ].filter(x => !x.error);
    const busy = [ a, b ].filter(x => x.error === 'lock');
    assert.equal(ok.length, 1, JSON.stringify([ a, b ]));
    assert.equal(busy.length, 1, JSON.stringify([ a, b ]));
    assert.deepEqual(b, { error: 'lock' });
    const final = fx.call('status');
    assert.equal(Number(final.events) + Number(final.regions), 1);
    const lines = fx.actions();
    assert.equal(lines.length, 4);
    for (let i = 0; i < lines.length; i += 2) {
      const [ action, phase ] = lines[i].split(' ');
      assert.equal(phase, 'start');
      assert.equal(lines[i + 1], `${action} end`);
    }
  } finally { fx.cleanup(); }
});

test('analytics RPC fails without an init script instead of reporting success', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    fs.rmSync(fx.init);
    assert.deepEqual(fx.call('configure', { events: true }), { error: 'service' });
    assert.equal(fs.existsSync(path.join(fx.dir, 'events.enabled')), false);
  } finally { fx.cleanup(); }
});

test('analytics RPC flushes old storage before marker change and refuses conflicting history', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    fs.writeFileSync(path.join(fx.dir, 'regions.json'), JSON.stringify([ { t: 30 } ]), { mode: 0o600 });
    fs.writeFileSync(path.join(fx.ram, 'regions.json'), JSON.stringify([ { t: 30 } ]), { mode: 0o600 });
    fs.writeFileSync(path.join(fx.point, 'regions.json'), JSON.stringify([ { t: 10 }, { t: 20 } ]), { mode: 0o600 });
    fs.writeFileSync(path.join(fx.dir, 'events.enabled'), '');
    const flushLog = path.join(fx.tmp, 'flush.log');
    const flushScript = path.join(fx.tmp, 'flush.uc');
    fs.writeFileSync(flushScript,
      `import * as fs from 'fs';\n` +
      `import * as s from 'cortex.analyticsstore';\n` +
      `let m = fs.lstat('${fx.dir}/usb.enabled') ? 'usb' : 'flash';\n` +
      `let r = s.checkpoint(true);\n` +
      `print(sprintf('%J', { marker: m, result: r }));\n`);
    fs.writeFileSync(fx.init,
      `#!/bin/sh\n` +
      `if [ "$1" = stop ]; then\n` +
      `  "${exe}" -L "${path.dirname(fsSo)}/*.so" -L "${fx.mod}/*.so" -L "${fx.mod}/*.uc" "${flushScript}" >> "${flushLog}" 2>&1\n` +
      `fi\n` +
      `echo "$1" >> "${fx.log}"\nexit 0\n`);
    fs.chmodSync(fx.init, 0o755);

    const result = fx.call('configure', { usb: true });
    assert.deepEqual(result, { error: 'conflict' });
    assert.equal(fs.existsSync(path.join(fx.dir, 'usb.enabled')), false);
    assert.equal(fs.existsSync(path.join(fx.dir, 'events.enabled')), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.point, 'regions.json'), 'utf8')), [ { t: 10 }, { t: 20 } ]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.dir, 'regions.json'), 'utf8')), [ { t: 30 } ]);
    const flush = fs.readFileSync(flushLog, 'utf8').trim();
    assert.match(flush, /"marker":\s*"flash"/);
    assert.match(flush, /"ok":\s*true/);
    assert.ok(fx.actions().includes('stop'));

    // Once the new target has no conflicting saved history, switching works.
    fs.unlinkSync(path.join(fx.point, 'regions.json'));
    fs.writeFileSync(fx.log, '');
    const ok = fx.call('configure', { usb: true });
    assert.equal(ok.usb, true);
    assert.equal(fs.existsSync(path.join(fx.dir, 'usb.enabled')), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.dir, 'regions.json'), 'utf8')), [ { t: 30 } ]);
  } finally { fx.cleanup(); }
});


function installAsyncStop(fx, ms) {
  const helper = path.join(fx.tmp, 'old-sampler.uc');
  const started = path.join(fx.tmp, 'helper.started');
  const done = path.join(fx.tmp, 'helper.done');
  fs.writeFileSync(helper,
    `import * as fs from 'fs';\n` +
    `import * as store from 'cortex.analyticsstore';\n` +
    `let lock = fs.open('${fx.dir}/.sampler.lock', 'a', 0o600);\n` +
    `if (!lock || !lock.lock('xn')) exit(2);\n` +
    `fs.writefile('${started}', '1');\n` +
    `sleep(${ms});\n` +
    `store.write('events', [ { time: 99 } ]);\n` +
    `fs.writefile('${done}', '1');\n` +
    `lock.close();\n`);
  fs.writeFileSync(fx.init,
    `#!/bin/sh\n` +
    `echo "$1" >> '${fx.log}'\n` +
    `if [ "$1" = stop ]; then\n` +
    `  "${exe}" -L "${path.dirname(fsSo)}/*.so" -L "${fx.mod}/*.so" -L "${fx.mod}/*.uc" "${helper}" >/dev/null 2>&1 </dev/null &\n` +
    `  while [ ! -f '${started}' ]; do sleep 0.01; done\n` +
    `fi\n` +
    `exit 0\n`);
  fs.chmodSync(fx.init, 0o755);
  return { helper, started, done };
}

function waitForFile(file, ms = 3000) {
  const end = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (fs.existsSync(file)) return resolve();
      if (Date.now() > end) return reject(new Error('timeout waiting for ' + file));
      setTimeout(check, 25);
    };
    check();
  });
}

test('analytics RPC waits for an async sampler stop before validating the destination', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    fs.writeFileSync(path.join(fx.dir, 'events.enabled'), '');
    fs.writeFileSync(path.join(fx.point, 'events.json'), JSON.stringify([ { time: 10 } ]), { mode: 0o600 });
    installAsyncStop(fx, 400);
    const result = fx.call('configure', { usb: true });
    assert.deepEqual(result, { error: 'conflict' });
    assert.equal(fs.existsSync(path.join(fx.dir, 'usb.enabled')), false);
    assert.equal(fs.existsSync(path.join(fx.dir, 'events.enabled')), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.point, 'events.json'), 'utf8')), [ { time: 10 } ]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.ram, 'events.json'), 'utf8')), [ { time: 99 } ]);
  } finally { fx.cleanup(); }
});

test('analytics RPC keeps traffic details out of status and reads them on demand', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    const st = fx.call('status');
    assert.equal('traffic' in st, false);
    assert.equal(fs.existsSync(fx.wdLog), false);
    assert.equal(fs.existsSync(fx.trafficLog), false);
    assert.deepEqual(fx.call('traffic_status'), { enabled: false, present: true, size: 13, watchdog: true, lastRestart: null });
    assert.equal(fs.existsSync(fx.nlbwmonLog), false, 'status must not start nlbwmon');
    assert.equal(fs.readFileSync(fx.wdLog, 'utf8').trim(), 'running');
    fs.writeFileSync(fx.logfile, 'Thu Jan  1 01:23:45 2027 daemon.info easywrt-nlbwmon-watchdog: restarting service\n');
    assert.equal(fx.call('traffic_status').lastRestart, 'Thu Jan  1 01:23:45 2027');
    const on = fx.call('traffic_switch', { on: true });
    assert.deepEqual(Object.keys(on), [ 'traffic' ]);
    assert.equal(on.traffic.enabled, true);
    assert.equal(fs.readFileSync(fx.trafficLog, 'utf8').trim(), 'enable');
    assert.deepEqual(fx.call('traffic_switch', { on: 'yes' }), { error: 'invalid' });
    fs.writeFileSync(fx.helperRc, '1');
    fs.writeFileSync(fx.helperOut, 'Traffic history: Existing destination; not replacing it\n');
    const failed = fx.call('traffic_switch', { on: false });
    assert.deepEqual(failed, { error: 'failed', detail: 'Traffic history: Existing destination; not replacing it' });
    assert.equal(fs.existsSync(fx.nlbwmonLog), false, 'failed switch must leave recovery to the watchdog');
    fs.writeFileSync(fx.helperRc, '0');
    fs.writeFileSync(fx.helperOut, 'Traffic history: RAM history not merged; traffic counted since restart was not added to this month (kept at /etc/easywrt/nlbwmon.ram)\nTraffic history enabled at /etc/easywrt/nlbwmon\n');
    const aside = fx.call('traffic_switch', { on: true });
    assert.equal(aside.traffic.enabled, true);
    assert.equal(aside.notice, 'ram_not_merged');
    assert.equal(fs.readFileSync(path.join(fx.tmp, 'connect-timeout'), 'utf8'), '130');
  } finally { fx.cleanup(); }
});

test('analytics RPC fails closed when the old sampler does not exit in time', async (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup({ stopWait: 200 });
  try {
    fs.writeFileSync(path.join(fx.dir, 'events.enabled'), '');
    const h = installAsyncStop(fx, 600);
    const result = fx.call('configure', { usb: true });
    assert.deepEqual(result, { error: 'service' });
    assert.equal(fs.existsSync(path.join(fx.dir, 'usb.enabled')), false);
    assert.equal(fs.existsSync(path.join(fx.dir, 'events.enabled')), true);
    const actions = fx.actions();
    assert.ok(actions.includes('stop'));
    assert.ok(actions.includes('enable') && actions.includes('restart'));
    assert.equal(fs.existsSync(h.done), false);
    await waitForFile(h.done);
  } finally { fx.cleanup(); }
});


test('analytics RPC lowering days prunes flash-only history after restoring it', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    const now = Math.floor(Date.now() / 1000);
    const old = now - 40 * 86400, fresh = now - 3600;
    fs.writeFileSync(path.join(fx.dir, 'events.json'),
      JSON.stringify([ { time: old, action: 'Old' }, { time: fresh, action: 'Fresh' } ]), { mode: 0o600 });
    fs.chmodSync(path.join(fx.dir, 'events.json'), 0o600);
    fs.writeFileSync(path.join(fx.mod, 'cortex/eventhistory.uc'),
      `import * as store from 'cortex.analyticsstore';
export function merge(saved, live) { return type(live) == 'array' ? live : saved; };
export function prune() {
 let list = store.read('events');
 if (type(list) != 'array') return true;
 let out = [], cutoff = time() - 30 * 86400;
 for (let e in list) if (e.time >= cutoff) push(out, e);
 return store.write('events', out);
};
`);
    fs.writeFileSync(path.join(fx.mod, 'cortex/devicestate.uc'),
      `export function merge(saved, live) { return type(live) == 'object' ? live : saved; };
export function pruneHistory() { return true; };
`);
    const result = fx.call('configure', { events: true, days: 30 });
    assert.equal(result.days, 30);
    assert.equal(result.events, true);
    const saved = JSON.parse(fs.readFileSync(path.join(fx.dir, 'events.json'), 'utf8'));
    assert.deepEqual(saved.map(e => e.action), [ 'Fresh' ]);
  } finally { fx.cleanup(); }
});

test('analytics RPC changes storage and lowers days in one save', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    const on = fx.call('configure', { events: true, usb: true, days: 30 });
    assert.equal(on.error, undefined, JSON.stringify(on));
    assert.equal(on.events, true);
    assert.equal(on.usb, true);
    assert.equal(on.days, 30);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fx.dir, 'history.json'), 'utf8')).days, 30);
    const off = fx.call('configure', { events: true, usb: false, days: 7 });
    assert.equal(off.error, undefined, JSON.stringify(off));
    assert.equal(off.events, true);
    assert.equal(off.usb, false);
    assert.equal(off.days, 7);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fx.dir, 'history.json'), 'utf8')).days, 7);
    assert.equal(fs.existsSync(path.join(fx.dir, 'usb.enabled')), false);
  } finally { fx.cleanup(); }
});

test('analytics RPC lowering days merges unsaved drive history before checkpointing', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    const now = Math.floor(Date.now() / 1000);
    const identity = 'drive-1:200000:ext4:11111111-2222-3333-4444-555555555555';
    fs.writeFileSync(path.join(fx.dir, 'usb.enabled'), '1\n', { mode: 0o600 });
    fs.writeFileSync(path.join(fx.dir, 'events.enabled'), '1\n', { mode: 0o600 });
    fs.writeFileSync(path.join(fx.ram, 'events.json'),
      JSON.stringify([ { time: now - 3600, action: 'Live' } ]), { mode: 0o600 });
    const unsaved = path.join(fx.dir, 'unsaved-events.json');
    fs.writeFileSync(unsaved,
      JSON.stringify({ drive: identity, pending: false, data: [ { time: now - 3600, action: 'Kept' } ] }),
      { mode: 0o600 });
    fs.utimesSync(unsaved, 1, 1);
    fs.writeFileSync(path.join(fx.mod, 'cortex/eventhistory.uc'),
      `export function merge(saved, live) {\n` +
      ` let out = [];\n` +
      ` if (type(live) == 'array') for (let e in live) push(out, e);\n` +
      ` if (type(saved) == 'array') for (let e in saved) push(out, e);\n` +
      ` return out;\n` +
      `};\n`);
    const result = fx.call('configure', { days: 30 });
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.days, 30);
    const saved = JSON.parse(fs.readFileSync(path.join(fx.point, 'events.json'), 'utf8'));
    assert.deepEqual(saved.map(e => e.action).sort(), [ 'Kept', 'Live' ]);
    assert.equal(fs.existsSync(unsaved), false);
  } finally { fx.cleanup(); }
});

test('analytics RPC lowering days accepts an older stored copy of the same history', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    const now = Math.floor(Date.now() / 1000);
    const older = now - 2 * 3600, fresh = now - 3600;
    fs.writeFileSync(path.join(fx.ram, 'events.json'),
      JSON.stringify([ { time: older, action: 'Old' }, { time: fresh, action: 'Fresh' } ]), { mode: 0o600 });
    fs.chmodSync(path.join(fx.ram, 'events.json'), 0o600);
    fs.writeFileSync(path.join(fx.dir, 'events.json'),
      JSON.stringify([ { time: older, action: 'Old' } ]), { mode: 0o600 });
    fs.chmodSync(path.join(fx.dir, 'events.json'), 0o600);
    fs.writeFileSync(path.join(fx.mod, 'cortex/eventhistory.uc'),
      `export function merge(saved, live) { return type(live) == 'array' ? live : saved; };\n` +
      `export function prune() { return true; };\n`);
    fs.writeFileSync(path.join(fx.mod, 'cortex/devicestate.uc'),
      `export function merge(saved, live) { return type(live) == 'object' ? live : saved; };\n` +
      `export function pruneHistory() { return true; };\n`);
    const result = fx.call('configure', { events: true, days: 30 });
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.days, 30);
    assert.equal(fs.readFileSync(path.join(fx.tmp, 'connect-timeout'), 'utf8'), '130');
    const saved = JSON.parse(fs.readFileSync(path.join(fx.dir, 'events.json'), 'utf8'));
    assert.deepEqual(saved.map(e => e.action), [ 'Old', 'Fresh' ]);
    fs.unlinkSync(path.join(fx.tmp, 'connect-timeout'));
    const cleared = fx.call('clear');
    assert.equal(typeof cleared.events, 'boolean');
    assert.equal(fs.readFileSync(path.join(fx.tmp, 'connect-timeout'), 'utf8'), '130');
  } finally { fx.cleanup(); }
});

test('analytics RPC checks a switch destination before lowering days writes to it', (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    const now = Math.floor(Date.now() / 1000);
    const fresh = now - 3600;
    fs.writeFileSync(path.join(fx.ram, 'events.json'),
      JSON.stringify([ { time: fresh, action: 'Live' } ]), { mode: 0o600 });
    fs.chmodSync(path.join(fx.ram, 'events.json'), 0o600);
    fs.writeFileSync(path.join(fx.point, 'events.json'),
      JSON.stringify([ { time: fresh, action: 'Other' } ]), { mode: 0o600 });
    fs.chmodSync(path.join(fx.point, 'events.json'), 0o600);
    const result = fx.call('configure', { events: true, usb: true, days: 30 });
    assert.deepEqual(result, { error: 'conflict' });
    assert.equal(fs.existsSync(path.join(fx.dir, 'history.json')), false);
    assert.equal(fs.existsSync(path.join(fx.dir, 'usb.enabled')), false);
    assert.equal(fs.existsSync(path.join(fx.dir, 'events.enabled')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.point, 'events.json'), 'utf8')),
      [ { time: fresh, action: 'Other' } ]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.ram, 'events.json'), 'utf8')),
      [ { time: fresh, action: 'Live' } ]);
  } finally { fx.cleanup(); }
});

test('analytics RPC answers busy immediately for approve_drive and defers approval', async (t) => {
  if (!hasUcode) return t.skip('ucode build unavailable');
  const fx = setup();
  try {
    // Hold the same non-blocking lock a configure or another approval would take.
    const held = path.join(fx.tmp, 'held');
    const holder = spawn(exe, [ '-L', path.dirname(fsSo) + '/*.so', '-e',
      `import * as fs from 'fs'; let f = fs.open('${fx.dir}/.lock', 'a', 0o600);` +
      `if (!f || !f.lock('x')) exit(2); fs.writefile('${held}', '1'); sleep(5000);` ],
      { stdio: 'ignore' });
    const deadline = Date.now() + 2000;
    while (!fs.existsSync(held)) {
      if (Date.now() > deadline) throw new Error('lock holder did not start');
      await new Promise(r => setTimeout(r, 10));
    }
    let started = Date.now();
    assert.deepEqual(fx.call('configure', { events: true }), { error: 'lock' });
    assert.ok(Date.now() - started < 500, 'configure busy answer must not wait');
    started = Date.now();
    assert.deepEqual(fx.call('approve_drive'), { error: 'busy' });
    assert.ok(Date.now() - started < 500, 'busy answer must not wait');
    assert.equal(fs.existsSync(path.join(fx.tmp, 'defer.out')), true);
    holder.kill('SIGKILL');
    await new Promise(resolve => holder.on('close', resolve));

    fs.writeFileSync(path.join(fx.dir, 'usb.enabled'), '1\n', { mode: 0o600 });
    const approved = fx.call('approve_drive');
    assert.equal(approved.usb, true, JSON.stringify(approved));
    assert.equal(approved.usbReady, true);
    assert.equal(fs.existsSync(path.join(fx.tmp, 'defer.out')), true);
    assert.equal(fs.readFileSync(path.join(fx.tmp, 'connect-timeout'), 'utf8'), '130');
    // The deferred child is independent and leaves the lock free.
    assert.equal(fx.call('approve_drive').usb, true);
  } finally { fx.cleanup(); }
});
