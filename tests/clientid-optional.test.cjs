// NODE_PATH=.work/tests/node_modules node --test tests/clientid-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const overlay = path.join(root, 'overlay');
const clientidDir = 'usr/share/ucode/cortex/clientid';
const SCRIPTS = [ 'etc/init.d/cortex-clientid', 'usr/sbin/cortex-clientid' ];
const FILES = [
  ...SCRIPTS,
  'usr/share/rpcd/acl.d/cortex-clientid.json',
  'usr/share/rpcd/ucode/cortex-clientid.uc',
  ...fs.readdirSync(path.join(overlay, clientidDir)).filter(f => f.endsWith('.uc')).map(f => `${clientidDir}/${f}`),
];

function read(rel) {
  return fs.readFileSync(path.join(overlay, rel), 'utf8');
}

function ucodeBuilds() {
  const work = path.join(root, '.work');
  if (!fs.existsSync(work)) return [];
  return fs.readdirSync(work).filter(n => /^ctest/.test(n)).sort().flatMap(name => {
    const dir = path.join(work, name);
    const exe = path.join(dir, 'ucode');
    return fs.existsSync(exe) && fs.existsSync(path.join(dir, 'fs.so')) ? [{ dir, exe }] : [];
  });
}

function withStubs() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-clientid-'));
  fs.writeFileSync(path.join(tmp, 'ubus.uc'), "export function connect() { return null; };\n");
  fs.writeFileSync(path.join(tmp, 'uci.uc'), "export function cursor() { return null; };\n");
  return { tmp, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

test('clientid module files are present with expected executable permissions', () => {
  for (const rel of FILES) assert.ok(fs.existsSync(path.join(overlay, rel)), rel);
  for (const rel of SCRIPTS) assert.ok(fs.statSync(path.join(overlay, rel)).mode & 0o111, `${rel} executable`);
  for (const rel of FILES.filter(f => !SCRIPTS.includes(f)))
    assert.equal(fs.statSync(path.join(overlay, rel)).mode & 0o111, 0, `${rel} not executable`);
});

test('clientid ACL and backend schema stay self-contained and aligned', () => {
  const aclFile = JSON.parse(read('usr/share/rpcd/acl.d/cortex-clientid.json'));
  assert.deepEqual(Object.keys(aclFile), ['cortex-clientid']);
  const acl = aclFile['cortex-clientid'];
  const readMethods = [ ...acl.read.ubus['cortex.clientid'] ].sort();
  const writeMethods = [ ...acl.write.ubus['cortex.clientid'] ].sort();
  assert.deepEqual(readMethods, [ 'get_override', 'get_settings', 'history', 'list', 'schema', 'search_devices' ]);
  assert.deepEqual(writeMethods, [ 'del_alias', 'refresh', 'set_alias', 'set_override', 'set_settings' ]);
  assert.deepEqual(acl.write.uci, [ 'cortex' ]);
  assert.equal(acl.write.file, undefined);

  const plugin = read('usr/share/rpcd/ucode/cortex-clientid.uc');
  for (const name of [ ...readMethods, ...writeMethods ])
    assert.match(plugin, new RegExp(`\\b${name}:\\s*\\{`), `backend method ${name}`);
  for (const rel of FILES) {
    const source = read(rel);
    for (const match of source.matchAll(/from 'cortex\.clientid\.([^']+)'/g))
      assert.ok(FILES.includes(`${clientidDir}/${match[1]}.uc`), `${rel} imports missing ${match[1]}`);
  }
});

test('clientid samples traffic asynchronously with one bounded child process', () => {
  const source = read('usr/sbin/cortex-clientid');
  const start = source.indexOf('function sample_traffic');
  const end = source.indexOf('\nfunction traffic_tick', start);
  assert.ok(start > 0 && end > start, 'sample_traffic is present');
  const body = source.slice(start, end);
  assert.match(body, /traffic_busy/);
  assert.match(body, /uloop\.process\('\/bin\/sh'/);
  assert.match(body, /uloop\.timer\(5000/);
  assert.match(body, /traffic_signal\(handle, pid, 'TERM'\)/);
  assert.match(body, /traffic_signal\(handle, pid, 'KILL'\)/);
  assert.match(source, /uloop\.timer\(1000, \(\) => traffic_signal\(handle, pid, sig\)\)/);
  assert.match(body, /traffic_child === handle/);
  assert.match(body, /traffic_child = null/);
  assert.match(body, /stop_traffic_timers\(\)/);
  assert.doesNotMatch(body, /sleep\s+5/);
  assert.doesNotMatch(body, /fs\.popen\('\/usr\/sbin\/nlbw/);
});

test('clientid stops a running sampler and removes its temp file on shutdown', () => {
  const source = read('usr/sbin/cortex-clientid');
  const stop = source.indexOf('const stop = () =>');
  const end = source.indexOf('uloop.signal', stop);
  assert.ok(stop > 0 && end > stop, 'shutdown handler is present');
  const body = source.slice(stop, end);
  assert.match(body, /stop_traffic\(\)/);
  assert.ok(body.indexOf('stop_traffic()') < body.indexOf('uloop.end()'));
  const helper = source.slice(source.indexOf('function stop_traffic'), source.indexOf('function sample_traffic'));
  assert.match(helper, /signal_traffic\(child\.pid, 'TERM'\)/);
  assert.match(helper, /signal_traffic\(child\.pid, 'KILL'\)/);
  assert.match(helper, /stop_traffic_timers\(\)/);
  assert.match(helper, /fs\.unlink\(RATES \+ '\.sample'\)/);
});

test('clientid backend never accesses network or cloud', () => {
  for (const rel of FILES) {
    const source = read(rel);
    assert.doesNotMatch(source, /uclient-fetch|wget|\bcurl\b|https?:\/\/|system\s*\(/i, rel);
  }
  assert.doesNotMatch(read(`${clientidDir}/fingerprint.uc`), /export function fetch\b/);
});

test('clientid backend degrades safely without optional socket/rtnl/digest/uloop modules', (t) => {
  const builds = ucodeBuilds();
  if (!builds.length) return t.skip('ucode build unavailable');
  for (const build of builds) {
    const { tmp, cleanup } = withStubs();
    try {
      const lib = path.join(tmp, 'lib');
      fs.mkdirSync(lib);
      // Only core fs is available; socket, rtnl, digest and uloop are absent.
      fs.copyFileSync(path.join(build.dir, 'fs.so'), path.join(lib, 'fs.so'));
      const res = spawnSync(build.exe, [
        '-L', path.join(lib, '*.so'),
        '-L', path.join(root, 'overlay/usr/share/ucode/*.uc'),
        '-L', path.join(tmp, '*.uc'),
        path.join(overlay, 'usr/sbin/cortex-clientid'),
      ], { encoding: 'utf8', timeout: 5000 });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stderr, /optional ucode modules missing/);
    } finally { cleanup(); }
  }
});

test('clientid rpcd plugin loads and exposes the ACL schema without optional modules', (t) => {
  const builds = ucodeBuilds();
  if (!builds.length) return t.skip('ucode build unavailable');
  for (const build of builds) {
    const { tmp, cleanup } = withStubs();
    try {
      const source = read('usr/share/rpcd/ucode/cortex-clientid.uc')
        .replace("return { 'cortex.clientid': methods };", "print(sprintf('%J\\n', methods));");
      const runner = path.join(tmp, 'run.uc');
      fs.writeFileSync(runner, source);
      const res = spawnSync(build.exe, [
        '-L', path.join(build.dir, '*.so'),
        '-L', path.join(root, 'overlay/usr/share/ucode/*.uc'),
        '-L', path.join(tmp, '*.uc'),
        runner,
      ], { encoding: 'utf8', timeout: 5000 });
      assert.equal(res.status, 0, res.stderr);
      const methods = JSON.parse(res.stdout);
      assert.deepEqual(Object.keys(methods).sort(), [
        'del_alias', 'get_override', 'get_settings', 'history', 'list', 'refresh',
        'schema', 'search_devices', 'set_alias', 'set_override', 'set_settings',
      ]);
      assert.deepEqual(Object.keys(methods.set_alias.args), [ 'mac', 'name', 'icon', 'class', 'note', 'vendor', 'model' ]);
      assert.deepEqual(Object.keys(methods.history.args), [ 'mac', 'range' ]);
      assert.deepEqual(Object.keys(methods.set_override.args), [ 'mac', 'dev_id', 'glyph' ]);
      assert.deepEqual(Object.keys(methods.set_settings.args), [ 'device_icons' ]);
    } finally { cleanup(); }
  }
});

test('clientid removal and service lifecycle preserve user configuration and cache', () => {
  const init = read('etc/init.d/cortex-clientid');
  assert.doesNotMatch(init, /\brm\b|unlink|delete/);
  assert.match(init, /\/etc\/config\/cortex|config_load cortex/);
  const plugin = read('usr/share/rpcd/ucode/cortex-clientid.uc');
  assert.match(plugin, /load\('cortex'\)/);
  assert.match(plugin, /'client'/);
  assert.match(plugin, /'client_icon'/);
  assert.doesNotMatch(plugin, /unlink|writefile\([^)]*PERSIST|rm -/);
  const state = read(`${clientidDir}/state.uc`);
  assert.match(state, /PERSIST_DIR = '\/etc\/cortex-clientid'/);
  assert.match(state, /PERSIST = PERSIST_DIR \+ '\/cache\.json'/);
  const daemon = read('usr/sbin/cortex-clientid');
  assert.match(daemon, /fs\.rename\(PERSIST \+ '\.new', PERSIST\)/);
  assert.doesNotMatch(daemon, /fs\.unlink\((?:PERSIST|OUT)|fs\.unlink\([^)]*\/etc\//);
});

test('local devicelist.json builds fp.idx and picker for the daemon', t => {
  const builds = ucodeBuilds();
  if (!builds.length) return t.skip('ucode build unavailable');
  const { tmp, cleanup } = withStubs();
  try {
    const lib = path.join(tmp, 'lib');
    fs.mkdirSync(path.join(lib, 'cortex'), { recursive: true });
    fs.cpSync(path.join(overlay, 'usr/share/ucode/cortex/clientid'),
      path.join(lib, 'cortex/clientid'), { recursive: true });
    const run = path.join(tmp, 'run');
    fs.mkdirSync(run);
    const stateFile = path.join(lib, 'cortex/clientid/state.uc');
    fs.writeFileSync(stateFile, fs.readFileSync(stateFile, 'utf8')
      .replace("export const RUNDIR = '/tmp/cortex-clientid';", `export const RUNDIR = '${run}';`));
    const devices = {
      dev_ids: {}, vendor_ids: { '1': 'Others' },
      family_ids: { '9': 'Smartphone' }, dev_type_ids: { '6': 'Smartphone' },
    };
    for (let i = 1; i <= 11; i++)
      devices.dev_ids[i] = { name: `Device ${i}`, vendor_id: '1', family_id: '9', dev_type_id: '6' };
    fs.writeFileSync(path.join(run, 'devicelist.json'), JSON.stringify(devices));
    for (const build of builds) {
      const runCli = arg => spawnSync(build.exe, [
        '-L', path.join(build.dir, '*.so'),
        '-L', path.join(lib, '*.uc'),
        '-L', path.join(tmp, '*.uc'),
        path.join(overlay, 'usr/sbin/cortex-clientid'), arg,
      ], { encoding: 'utf8', timeout: 5000 });
      let res = runCli('fp-build');
      assert.equal(res.status, 0, res.stderr);
      assert.match(fs.readFileSync(path.join(run, 'fp.idx'), 'utf8'),
        /^#cortex-fp 1\nV\t1\tOthers\nD\t1\t1\thandheld\tDevice 1\n/m);
      res = runCli('fp-index');
      assert.equal(res.status, 0, res.stderr);
      const picker = JSON.parse(fs.readFileSync(path.join(run, 'fp-picker.json'), 'utf8'));
      assert.ok(picker.devs.some(d => d.id === 1 && d.name === 'Device 1'));
      fs.rmSync(path.join(run, 'fp.idx'), { force: true });
      fs.rmSync(path.join(run, 'fp-picker.json'), { force: true });
    }
    const daemon = read('usr/sbin/cortex-clientid');
    assert.match(daemon, /fp_child\('fp-build'/);
    assert.match(daemon, /fs\.stat\(RUNDIR \+ '\/' \+ fp\.DEVICE_LIST\)/);
    assert.match(daemon, /src\.mtime > st\.mtime/);
  } finally { cleanup(); }
});

test('the picture switch is offered before the index exists', () => {
  // The daemon builds fp.idx only while pictures are on, so the switch must not wait for it.
  const plugin = read('usr/share/rpcd/ucode/cortex-clientid.uc');
  const ready = plugin.match(/function fp_ready\(\) \{[\s\S]*?\n\}/)[0];
  assert.match(ready, /fp\.DEVICE_LIST/);
  assert.match(plugin.match(/function change_token\(\) \{[\s\S]*?\n\}/)[0], /fp\.DEVICE_LIST/);
});
