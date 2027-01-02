import base64
import io
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import time
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
BUILDS = sorted(ROOT.glob('.work/ctest*/ucode'))


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class CloudTest(unittest.TestCase):
    def test_cloud_service_lifecycle(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                (base / 'cortex').mkdir()
                (base / 'cortex/cloud.uc').write_text('export function cloud() { return { ok: true }; }; export function usage_extra() {};')
                (base / 'cortex/prepare.uc').write_text('export function preparation() {};')
                (base / 'cortex/storage.uc').write_text('''
export function storage(action) {
    print(action, "\\n");
    if (getenv('FAIL') == action) return { error: 'credentials' };
    return { ok: true, stopped: action == 'save' };
};''')
                service = base / 'service'
                service.write_text('''#!/bin/sh
echo "$1" >> calls
if [ "$1" = enabled ]; then [ "$ENABLED" = yes ]; else [ "$1" != "$FAIL" ]; fi
''')
                service.chmod(0o755)
                for plugin in ('cloud', 'storage'):
                    src = (ROOT / f'overlay/usr/share/rpcd/ucode/easywrt-{plugin}.uc').read_text()
                    (base / f'{plugin}.uc').write_text(src.replace('/etc/init.d/easywrt-cloud', str(service)))

                def run(method, fail='', enabled='no'):
                    plugin = 'storage' if method == 'save' else 'cloud'
                    (base / 'calls').write_text('')
                    expr = f'''let p = loadfile('{plugin}.uc')()['easywrt.{plugin}'];
                        print(p.{method}.call({{ args: {{ mode: 'ram' }} }}));'''
                    out = subprocess.check_output([binary, '-L', str(binary.parent / '*.so'), '-L', str(base / '*.uc'),
                        '-e', expr], cwd=base, env=dict(os.environ, FAIL=fail, ENABLED=enabled), text=True, timeout=3)
                    return (base / 'calls').read_text().split(), out

                self.assertEqual(run('connect')[0], ['enabled', 'enable', 'start'])
                self.assertEqual(run('connect', 'connect')[0], [])
                for failure, calls in [('enable', ['enabled', 'enable']), ('start', ['enabled', 'enable', 'start', 'disable'])]:
                    actual, out = run('connect', failure)
                    self.assertEqual(actual, calls)
                    self.assertIn('cloudDisconnect', out)
                    self.assertIn('service', out)
                self.assertEqual(run('connect', 'start', 'yes')[0], ['enabled', 'start'])
                self.assertEqual(run('disconnect', 'cloudDisconnect')[0], [])
                for method in ('disconnect', 'save'):
                    self.assertEqual(run(method)[0], ['stop', 'disable'])
                    calls, out = run(method, 'stop')
                    self.assertEqual(calls, ['stop', 'disable'])
                    self.assertIn('service_stop', out)

    def test_rpcd_summary_hides_pairing_and_secrets(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                (base / 'cortex').mkdir()
                (base / 'cortex/cloud.uc').write_text(
                    "export function cloud() { return {}; }; export function usage_extra() {};\n")
                (base / 'cortex/storage.uc').write_text(
                    "export function storage(action) {\n"
                    "  if (action == 'cloudStatus') return { configured: true, provider: 'easywrt', interval: 30,"
                    " active: true, lastUpload: 1700000000, lastError: null,"
                    " pairing: { code: 'PAIR-CODE', url: 'https://pair.example/PAIR-CODE', expires: 99 },"
                    " options: { dns: false }, passphrase: true, origin: 'https://secret.example',"
                    " url: 'https://secret.example', curl: true };\n"
                    "  return { ok: true };\n"
                    "};\n")
                (base / 'cloud.uc').write_text(
                    (ROOT / 'overlay/usr/share/rpcd/ucode/easywrt-cloud.uc').read_text())
                expr = ("let p = loadfile('cloud.uc')()['easywrt.cloud']; "
                        "print(sprintf('%J', p.summary.call()));")
                out = subprocess.check_output(
                    [binary, '-L', str(binary.parent / '*.so'), '-L', str(base / '*.uc'), '-e', expr],
                    cwd=base, text=True, timeout=10)
                self.assertEqual(json.loads(out), {
                    'configured': True, 'provider': 'easywrt', 'interval': 30,
                    'active': True, 'lastUpload': 1700000000, 'lastError': False,
                })
                for secret in ('PAIR-CODE', 'pair.example', 'secret.example'):
                    self.assertNotIn(secret, out)

    def test_rpcd_usage_uses_session_access_and_is_cache_only_for_monitors(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                (base / 'cortex').mkdir()
                (base / 'cortex/cloud.uc').write_text(
                    "let n = 0; export function cloud() { return {}; }; "
                    "export function usage_extra() { n++; return { calls: n, extra: 42 }; };\n")
                (base / 'cortex/storage.uc').write_text(
                    "export function storage() { return { ok: true }; };\n")
                (base / 'ubus.uc').write_text(r"""'use strict';
let calls = [];
let bus = {
	defer: (obj, method, params, cb) => {
		push(calls, { obj: obj, method: method, params: params });
		if (obj == 'session' && method == 'get')
			cb(0, { values: {} });
		else if (obj == 'session' && method == 'access')
			cb(0, { access: params?.ubus_rpc_session == 'sid_admin' });
		else
			cb(1, null);
		return true;
	}
};
return { connect: () => bus, recorded_calls: () => calls };
""")
                (base / 'cloud.uc').write_text(
                    (ROOT / 'overlay/usr/share/rpcd/ucode/easywrt-cloud.uc').read_text())
                expr = r"""
let ubus = require('ubus');
let p = loadfile('cloud.uc')()['easywrt.cloud'];
function call(sid) {
	let out = null;
	p.usage.call({ args: { ubus_rpc_session: sid }, reply: (r) => { out = r; } });
	return out;
}
let monitor_empty = call('sid_monitor');
let admin_first = call('sid_admin');
let monitor_cached = call('sid_monitor');
let admin_cached = call('sid_admin');
let access = [];
for (let c in ubus.recorded_calls())
	if (c.method == 'access') push(access, c);
print(sprintf('%J', { monitor_empty, admin_first, monitor_cached, admin_cached, access }));
"""
                out = subprocess.check_output(
                    [binary, '-L', str(binary.parent / '*.so'), '-L', str(base / '*.uc'), '-e', expr],
                    cwd=base, text=True, timeout=10)
                got = json.loads(out)
                self.assertEqual(got['monitor_empty'], {'error': 'not_ready'})
                self.assertEqual(got['admin_first'], {'calls': 1, 'extra': 42})
                self.assertEqual(got['monitor_cached'], {'calls': 1, 'extra': 42})
                self.assertEqual(got['admin_cached'], {'calls': 1, 'extra': 42})
                self.assertEqual(len(got['access']), 4)
                for c in got['access']:
                    self.assertEqual(c['obj'], 'session')
                    self.assertEqual(c['params']['scope'], 'access-group')
                    self.assertEqual(c['params']['object'], 'luci-app-cortex')
                    self.assertEqual(c['params']['function'], 'read')

    def test_rpcd_throughput_is_cache_only_and_opt_in(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                (base / 'cortex').mkdir()
                (base / 'cortex/cloud.uc').write_text(r"""import * as fs from 'fs';
export function cloud(action) {
    let p = fs.popen("echo " + action + " >> cloud_calls", 'r');
    if (p) p.close();
    if (action == 'status') return { throughput: fs.access('enabled') };
    return { ok: true };
};
export function usage_extra() { return { error: 'not_ready' }; };
""")
                (base / 'cortex/storage.uc').write_text("export function storage() { return { ok: true }; };\n")
                cache = base / 'throughput-cache.json'
                cache.write_text(json.dumps({'updated': 1700000000, 'devs': {'wan': {'fetched': 1700000000,
                    'rows': [[1000, 10.5, 20], [1300, 1, 2], [1600, 3, 4]]}}}))
                src = (ROOT / 'overlay/usr/share/rpcd/ucode/easywrt-cloud.uc').read_text()
                src = src.replace("const TP_CACHE = '/tmp/easywrt-cloud-throughput-cache.json';",
                                  f"const TP_CACHE = '{cache}';")
                src = src.replace('st.uid != 0', f'st.uid != {os.getuid()}')
                (base / 'cloud.uc').write_text(src)

                def run(expr):
                    return json.loads(subprocess.check_output(
                        [binary, '-L', str(binary.parent / '*.so'), '-L', str(base / '*.uc'), '-e', expr],
                        cwd=base, text=True, timeout=10))

                got = run("let p = loadfile('cloud.uc')()['easywrt.cloud']; "
                          "print(sprintf('%J', { invalid: p.throughput.call({ args: { dev: 'bad/name' } }), "
                          "disabled: p.throughput.call({ args: { dev: 'wan', since: 1000, until: 2000 } }) }));")
                self.assertEqual(got['invalid'], {'error': 'invalid_throughput'})
                self.assertEqual(got['disabled'], {'error': 'disabled'})
                self.assertNotIn('throughput_get', (base / 'cloud_calls').read_text())
                (base / 'cloud_calls').unlink()
                (base / 'enabled').write_text('1')
                got = run("let p = loadfile('cloud.uc')()['easywrt.cloud']; "
                          "print(sprintf('%J', { all: p.throughput.call({ args: { dev: 'wan', since: 1000, until: 1600 } }), "
                          "range: p.throughput.call({ args: { dev: 'wan', since: 1300, until: 2000 } }), "
                          "missing: p.throughput.call({ args: { dev: 'eth0', since: 1000, until: 2000 } }) }));")
                self.assertEqual(got['all'], {'dev': 'wan', 'rows': [[1000, 10.5, 20], [1300, 1, 2], [1600, 3, 4]],
                                              'cached': True})
                self.assertEqual(got['range'], {'dev': 'wan', 'rows': [[1300, 1, 2], [1600, 3, 4]], 'cached': True})
                self.assertEqual(got['missing'], {'error': 'not_ready'})
                calls = (base / 'cloud_calls').read_text().split()
                self.assertTrue(calls and all(c == 'status' for c in calls))

    def test_cloud(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                conf = base / 'conf/config.json'
                curl = base / 'curl'
                calls = base / 'calls'
                response = base / 'response'
                code = base / 'code'
                token = secrets.token_hex(32)
                origin = 'https://my-worker.my-account.workers.dev'
                creds = dict(origin=origin, token=token)
                module = (ROOT / 'overlay/usr/share/ucode/cortex/cloud.uc').read_text()
                common = (ROOT / 'overlay/usr/share/ucode/cortex/common.uc').read_text()
                modules = base / 'cortex'
                modules.mkdir(exist_ok=True)
                (modules / 'common.uc').write_text(common)
                (modules / 'update.uc').write_text((ROOT / 'overlay/usr/share/ucode/cortex/update.uc').read_text())
                (base / 'cloud.uc').write_text(module.replace('/usr/bin/curl', str(curl))
                    .replace('/etc/easywrt-cloud', str(conf.parent))
                    .replace('/tmp/easywrt-cloud-', str(base / 'ram-'))
                    .replace("const VSTATE = '/tmp/easywrt-cloud.state.json';", f"const VSTATE = '{base / 'vstate.json'}';")
                    .replace("const CRONTAB_LOCK = '/var/lock/cortex-crontab.lock';", f"const CRONTAB_LOCK = '{base / 'cronlock'}';")
                    .replace("const CRON_INIT = '/etc/init.d/cron';", f"const CRON_INIT = '{base / 'cron-init'}';")
                    .replace('/proc/sys/kernel/random/uuid', str(base / 'id'))
                    .replace('st.uid == 0', f'st.uid == {os.getuid()}')
                    .replace('st.uid != 0', f'st.uid != {os.getuid()}'))

                def run(action, **args):
                    (base / 'id').write_text(str(uuid.uuid4()))
                    (base / 'args').write_text(json.dumps(args))
                    expr = ('import {cloud} from "cloud"; import * as fs from "fs"; '
                            f'print(cloud("{action}", json(fs.readfile("args"))));')
                    out = subprocess.check_output([binary, '-L', str(binary.parent / '*.so'),
                        '-L', str(base / '*.uc'), '-e', expr], cwd=base, timeout=5)
                    self.assertFalse(list(base.glob('ram-*')))
                    self.assertNotIn(token, out.decode())
                    return json.loads(out)

                self.assertEqual(run('status'), {'configured': False, 'provider': 'cloudflare',
                    'interval': 30, 'origin': '', 'url': '', 'curl': False, 'throughput': False, 'throughputUpgrade': False})
                (base / 'expected').write_text(token)
                curl.write_text('''#!/usr/bin/env python3
import sys
from pathlib import Path
a = sys.argv[1:]
t = Path('expected').read_text()
assert t not in ' '.join(a) and a[0] == '-q' and '-k' not in a and '-L' not in a
assert a[a.index('--proto')+1] == '=https'
assert a[a.index('--max-time')+1] == ('20' if '-X' in a else '4')
f = Path(a[a.index('--config')+1])
assert f.stat().st_mode & 0o777 == 0o600 and f.parent.stat().st_mode & 0o777 == 0o700
assert 'Authorization: Bearer ' + t in f.read_text()
if '-X' in a:
    assert a[a.index('-X')+1] == 'PUT'
    Path('received').write_bytes(Path(a[a.index('--data-binary')+1][1:]).read_bytes())
with open('calls', 'a') as log: print(a[-1], file=log)
Path(a[a.index('-o')+1]).write_bytes(Path('response').read_bytes())
print(Path('code').read_text(), end='')
''')
                curl.chmod(0o700)
                response.write_text('{"ok":true}')
                code.write_text('200')
                for bad in [origin+'/', origin+'?x', origin+'.evil', origin+'\n', origin+'\0evil',
                            origin.replace('https:', 'http:'), origin.replace('//', '//a@')]:
                    self.assertIn('error', run('connect', origin=bad, token=token))
                self.assertIn('error', run('connect', origin=origin, token='A'*64))
                self.assertFalse(calls.exists())
                self.assertEqual(run('connect', **creds), {'ok': True})
                self.assertEqual(conf.stat().st_mode & 0o777, 0o600)
                self.assertEqual(run('status'), {'configured': True, 'provider': 'cloudflare',
                    'interval': 30, 'origin': origin, 'url': '', 'curl': True, 'throughput': False, 'throughputUpgrade': False})
                self.assertEqual(calls.read_text(), origin+'/v1/status\n')
                code.write_text('302')
                self.assertIn('error', run('connect', origin=origin.replace('my-', 'other-'), token=token))
                code.write_text('200')
                self.assertIn('error', run('upload', snapshot={'x': 'x'*600000}))
                self.assertEqual(run('upload', snapshot={'x': 1}), {'ok': True})
                self.assertEqual(json.loads((base/'received').read_text()), {'x': 1})
                self.assertIn('error', run('history', days=2))
                self.assertEqual(len(calls.read_text().splitlines()), 3)
                data = dict(days=7, windows=1, total=4, dropped=0, domains=[dict(name='example.org', queries=4)])
                response.write_text(json.dumps(dict(data, extra=token)))
                self.assertEqual(run('history', days=7), data)
                self.assertTrue(calls.read_text().endswith(origin+'/v1/history?days=7\n'))
                for bad in [dict(days=1), dict(total=-1), dict(domains=[dict(name='<img>', queries=1)])]:
                    response.write_text(json.dumps(dict(data, **bad)))
                    self.assertEqual(run('history', days=7), {'error': 'invalid_response'})
                response.write_text('{"ok":1}')
                self.assertEqual(run('upload', snapshot={'x': 1}), {'error': 'invalid_response'})
                response.write_text('not JSON')
                self.assertEqual(run('connect', origin=origin.replace('my-', 'other-'), token=token),
                                 {'error': 'invalid_response'})
                self.assertEqual(json.loads(conf.read_text()),
                                 dict(provider='cloudflare', interval=30, **creds))
                self.assertEqual(run('disconnect'), {'ok': True})
                self.assertFalse(conf.exists())
                self.assertIn('error', run('history', days=7))
                response.write_text('{"ok":true}')
                self.assertEqual(run('connect', origin=origin, token=token, interval=None), {'ok': True})
                self.assertEqual(run('status')['interval'], 30)
                self.assertEqual(run('disconnect'), {'ok': True})
                response.write_text('not JSON')

                # Exercise the actual storage state machine and RAM outbox with the
                # same fake curl. No router, resolver or Cloudflare is contacted.
                import time
                modules = base/'cortex'
                (modules/'cloud.uc').write_bytes((base/'cloud.uc').read_bytes())
                local, ram = base/'local', base/'ram'
                local.mkdir(mode=0o700)
                ram.mkdir(mode=0o700)
                for name in ['storage', 'sync', 'usb']:
                    src = (ROOT/'overlay/usr/share/ucode/cortex'/f'{name}.uc').read_text()
                    (modules/f'{name}.uc').write_text(src.replace('/tmp/easywrt-activity', str(ram))
                        .replace('/etc/easywrt-activity', str(local))
                        .replace('/proc/sys/kernel/random/uuid', str(base/'id'))
                        .replace("fs.stat('/etc').uid", str(os.getuid())))

                def store(action, mode=None):
                    (base/'id').write_text(str(uuid.uuid4()))
                    (base/'args').write_text(json.dumps(mode))
                    script = ('import {storage} from "cortex.storage"; import * as fs from "fs"; '
                              f'print(storage("{action}", json(fs.readfile("args"))));')
                    out = subprocess.check_output([binary, '-L', str(binary.parent/'*.so'),
                        '-L', str(base/'*.uc'), '-e', script], cwd=base, timeout=5)
                    self.assertNotIn(token, out.decode())
                    return json.loads(out)

                calls.unlink()
                now = int(time.time())
                (local/'enabled').write_text('adguard')
                counts: dict = {'since': now-360, 'ts': now, 'domains': {'example.org': 3}, 'dropped': 0,
                                'position': 789, 'guard': {'blocked': 1}, 'client': 'sensitive'}
                state = ram/'state.json'
                state.write_text(json.dumps(counts))
                self.assertIn('error', store('save', 'cloud'))
                self.assertTrue(store('sync')['idle'])
                self.assertFalse(calls.exists())
                self.assertIn('error', store('connect', creds))
                self.assertFalse(conf.exists())
                response.write_text('{"ok":true}')
                self.assertTrue(store('save','flash')['ok'])
                self.assertTrue(store('checkpoint')['ok'])
                self.assertIn('error', store('connect',dict(creds,scope='raw')))
                self.assertTrue(store('connect',dict(creds,scope='domains'))['ok'])
                self.assertEqual(store('cloudStatus')['scope'],'domains')
                self.assertFalse(list(local.glob('counts-*')))
                self.assertTrue(store('cloudStatus')['active'])
                self.assertIn('error',store('connect',creds))
                self.assertEqual(store('checkpoint'), {})
                self.assertTrue(store('sync')['ok'])
                first = json.loads((base/'received').read_text())
                self.assertEqual(set(first), {'id','since','at','domains','dropped'})
                self.assertEqual(first['domains'], counts['domains'])
                self.assertTrue(store('sync')['idle'])
                counts['domains']['example.org'] = 10
                state.write_text(json.dumps(counts))
                code.write_text('503')
                self.assertTrue(store('seal')['ok'])
                self.assertFalse(store('sync')['ok'])
                self.assertTrue(store('cloudStatus')['lastError'])
                counts.update(since=now, domains={'next.example':1})
                state.write_text(json.dumps(counts))
                code.write_text('200')
                drained = store('sync')
                self.assertTrue(drained['ok'])
                self.assertFalse(drained['pending'])
                final = json.loads((base/'received').read_text())
                self.assertEqual(final['id'],first['id'])
                self.assertEqual(final['domains'], {'example.org':10})
                self.assertTrue(store('sync')['ok'])
                self.assertNotEqual(json.loads((base/'received').read_text())['id'],first['id'])
                self.assertIsNone(store('cloudStatus')['lastError'])
                self.assertTrue(store('seal')['ok'])
                self.assertIn('error', store('cloudScope','raw'))
                self.assertTrue(store('cloudScope','totals')['ok'])
                self.assertEqual(store('cloudStatus')['scope'],'totals')
                drained = store('sync')
                self.assertTrue(drained['ok'])
                self.assertFalse(drained['pending'])
                self.assertNotIn('next.example', (base/'received').read_text())
                self.assertTrue(store('sync')['idle'])
                hidden = json.loads((base/'received').read_text())
                self.assertEqual(hidden['scope'],'totals')
                self.assertEqual(hidden['domains'],{})
                self.assertEqual(hidden['total'],1)
                self.assertTrue(store('sync')['idle'])
                response.write_text(json.dumps(data))
                self.assertEqual(store('history', {'days':7}), data)
                (local/'enabled').unlink()
                self.assertFalse(store('cloudStatus')['active'])
                self.assertTrue(store('sync')['idle'])
                self.assertTrue(store('cloudDisconnect')['ok'])
                self.assertFalse(conf.exists())
                self.assertEqual(store('status')['mode'],'ram')
                self.assertFalse((ram/'pending.json').exists())
                self.assertNotIn('example.org', (local/'storage.json').read_text())
                self.assertIn('error',store('history',{'days':7}))

    def test_turso(self):
        import time
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                conf = base / 'conf/config.json'
                curl = base / 'curl'
                calls = base / 'calls'
                response = base / 'response'
                code = base / 'code'
                token = 'aaa.bbb.ccc'
                host = 'my-db.turso.io'
                origin = 'https://my-worker.my-account.workers.dev'
                module = (ROOT / 'overlay/usr/share/ucode/cortex/cloud.uc').read_text()
                common = (ROOT / 'overlay/usr/share/ucode/cortex/common.uc').read_text()
                modules = base / 'cortex'
                modules.mkdir(exist_ok=True)
                (modules / 'common.uc').write_text(common)
                (modules / 'update.uc').write_text((ROOT / 'overlay/usr/share/ucode/cortex/update.uc').read_text())
                (base / 'cloud.uc').write_text(module.replace('/usr/bin/curl', str(curl))
                    .replace('/etc/easywrt-cloud', str(conf.parent))
                    .replace('/tmp/easywrt-cloud-', str(base / 'ram-'))
                    .replace("const VSTATE = '/tmp/easywrt-cloud.state.json';", f"const VSTATE = '{base / 'vstate.json'}';")
                    .replace("const CRONTAB_LOCK = '/var/lock/cortex-crontab.lock';", f"const CRONTAB_LOCK = '{base / 'cronlock'}';")
                    .replace("const CRON_INIT = '/etc/init.d/cron';", f"const CRON_INIT = '{base / 'cron-init'}';")
                    .replace('/proc/sys/kernel/random/uuid', str(base / 'id'))
                    .replace('st.uid == 0', f'st.uid == {os.getuid()}')
                    .replace('st.uid != 0', f'st.uid != {os.getuid()}'))

                def run(action, **args):
                    (base / 'id').write_text(str(uuid.uuid4()))
                    (base / 'args').write_text(json.dumps(args))
                    expr = ('import {cloud} from "cloud"; import * as fs from "fs"; '
                            f'print(cloud("{action}", json(fs.readfile("args"))));')
                    out = subprocess.check_output([binary, '-L', str(binary.parent / '*.so'),
                        '-L', str(base / '*.uc'), '-e', expr], cwd=base, timeout=5)
                    self.assertFalse(list(base.glob('ram-*')))
                    self.assertNotIn(token, out.decode())
                    return json.loads(out)

                (base / 'expected').write_text(token)
                curl.write_text('''#!/usr/bin/env python3
import sys
from pathlib import Path
a = sys.argv[1:]
t = Path('expected').read_text()
assert t not in ' '.join(a) and a[0] == '-q' and '-k' not in a and '-L' not in a
assert a[a.index('--proto')+1] == '=https'
f = Path(a[a.index('--config')+1])
assert f.stat().st_mode & 0o777 == 0o600 and f.parent.stat().st_mode & 0o777 == 0o700
assert 'Authorization: Bearer ' + t in f.read_text()
with open('calls', 'a') as log: log.write(a[-1] + '\\n')
if '--data-binary' in a:
    Path('last_body').write_bytes(Path(a[a.index('--data-binary')+1][1:]).read_bytes())
Path(a[a.index('-o')+1]).write_bytes(Path('response').read_bytes())
print(Path('code').read_text(), end='')
''')
                curl.chmod(0o700)
                code.write_text('200')
                response.write_text('{"results": []}')

                creds = dict(provider='turso', url='libsql://' + host, token=token)
                bad_urls = ['http://' + host, 'https://' + host + '/x', 'https://' + host + '.evil',
                            'https://bad-.turso.io', 'https://' + 'a' * 64 + '.turso.io',
                            'https://x.turso.io.evil', 'https://x@y.turso.io']
                for bad in bad_urls:
                    self.assertIn('error', run('connect', **dict(creds, url=bad)))
                for bad_token in ['abc', 'a.b', 'a.b.c.d', token + '!', 'a' * 2046 + '.b.c', token + '\n', token + '\0']:
                    self.assertIn('error', run('connect', **dict(creds, token=bad_token)))
                self.assertIn('error', run('connect', **dict(creds, provider='other')))
                self.assertIn('error', run('connect', **dict(creds, interval=2)))
                self.assertFalse(calls.exists())
                self.assertFalse(conf.exists())

                conf.parent.mkdir(mode=0o700)
                conf.write_text(json.dumps(dict(origin=origin, token='a' * 64)))
                conf.chmod(0o600)
                self.assertEqual(run('status'), {'configured': True, 'provider': 'cloudflare',
                    'interval': 5, 'origin': origin, 'url': '', 'curl': True, 'throughput': False, 'throughputUpgrade': False})
                conf.unlink()

                connect_reply = {'results': [
                    {'type': 'ok', 'response': {'type': 'execute', 'result': {'cols': [], 'rows': []}}},
                    {'type': 'ok', 'response': {'type': 'execute', 'result': {'cols': [], 'rows': []}}},
                    {'type': 'ok', 'response': {'type': 'execute', 'result': {'cols': [], 'rows': []}}},
                    {'type': 'ok', 'response': {'type': 'execute', 'result': {'cols': [], 'rows': []}}},
                    {'type': 'ok', 'response': {'type': 'execute', 'result': {
                        'cols': [{'name': 'windows'}], 'rows': [[{'type': 'integer', 'value': '0'}]]}}},
                    {'type': 'ok', 'response': {'type': 'close'}},
                ]}
                response.write_text(json.dumps(connect_reply))
                self.assertEqual(run('connect', **dict(creds, interval=60)), {'ok': True})
                self.assertEqual(json.loads(conf.read_text()), dict(provider='turso',
                    url='https://' + host, token=token, interval=60))
                self.assertEqual(calls.read_text(), 'https://' + host + '/v2/pipeline\n')
                body = json.loads((base / 'last_body').read_text())
                reqs = body['requests']
                self.assertEqual(len(reqs), 6)
                self.assertTrue(reqs[0]['stmt']['sql'].startswith('CREATE TABLE'))
                self.assertTrue(reqs[1]['stmt']['sql'].startswith('CREATE INDEX'))
                self.assertTrue(reqs[2]['stmt']['sql'].startswith('CREATE INDEX'))
                self.assertTrue(reqs[3]['stmt']['sql'].startswith('CREATE TABLE IF NOT EXISTS usage'))
                self.assertTrue(reqs[4]['stmt']['sql'].startswith('SELECT count(*)'))
                self.assertEqual(reqs[5], {'type': 'close'})
                self.assertEqual(run('status'), {'configured': True, 'provider': 'turso',
                    'interval': 60, 'origin': '', 'url': 'https://' + host, 'curl': True, 'throughput': False, 'throughputUpgrade': False})
                self.assertIn('error', run('interval', interval=7))
                self.assertEqual(run('interval', interval=5), {'ok': True})
                self.assertEqual(run('status')['interval'], 5)
                self.assertIn('error', run('interval', interval=0))

                now = int(time.time())
                upload_reply = {'results': [
                    {'type': 'ok', 'response': {'type': 'execute', 'result': {'cols': [], 'rows': []}}},
                    {'type': 'ok', 'response': {'type': 'execute', 'result': {'cols': [], 'rows': []}}},
                    {'type': 'ok', 'response': {'type': 'close'}},
                ]}
                response.write_text(json.dumps(upload_reply))
                snap = dict(id=str(uuid.uuid4()), since=now - 60, at=now, dropped=0,
                            domains={'example.org': 3})
                before = int(time.time())
                self.assertEqual(run('upload', snapshot=snap), {'ok': True})
                after = int(time.time())
                body = json.loads((base / 'last_body').read_text())
                reqs = body['requests']
                self.assertEqual(len(reqs), 3)
                self.assertIn('INSERT INTO snapshots', reqs[0]['stmt']['sql'])
                upsert = reqs[0]['stmt']['sql']
                args = reqs[0]['stmt']['args']
                self.assertEqual([a['type'] for a in args],
                                 ['text', 'integer', 'integer', 'text', 'integer', 'integer'])
                self.assertEqual(args[0]['value'], snap['id'])
                self.assertEqual(args[1]['value'], str(now - 60))
                self.assertEqual(args[2]['value'], str(now))
                self.assertEqual(json.loads(args[3]['value']), snap['domains'])
                self.assertEqual(args[4]['value'], '3')
                self.assertEqual(args[5]['value'], '0')
                self.assertIn('DELETE FROM snapshots WHERE at < ?', reqs[1]['stmt']['sql'])
                cutoff = int(reqs[1]['stmt']['args'][0]['value'])
                self.assertTrue(before - 365 * 86400 - 2 <= cutoff <= after - 365 * 86400 + 2)
                self.assertEqual(reqs[2], {'type': 'close'})

                totals = dict(snap, scope='totals', total=3, domains={})
                self.assertEqual(run('upload', snapshot=totals), {'ok': True})
                body = json.loads((base / 'last_body').read_text())
                self.assertEqual(body['requests'][0]['stmt']['args'][3]['value'], '{"scope":"totals"}')
                self.assertEqual(body['requests'][0]['stmt']['args'][4]['value'], '3')
                db = sqlite3.connect(':memory:')
                db.executescript((ROOT / 'cloudflare/schema.sql').read_text())
                for values in (args, body['requests'][0]['stmt']['args'], args):
                    db.execute(upsert, [a['value'] for a in values])
                self.assertEqual(db.execute('SELECT domains FROM snapshots').fetchone()[0], '{"scope":"totals"}')
                db.close()
                call_count = len(calls.read_text().splitlines())
                self.assertIn('error', run('upload', snapshot=dict(snap, id='bad')))
                self.assertIn('error', run('upload', snapshot=dict(snap, domains={'bad_host': 1})))
                self.assertIn('error', run('upload', snapshot=dict(snap, since=now + 1)))
                self.assertEqual(len(calls.read_text().splitlines()), call_count)

                history_reply = {'results': [
                    {'type': 'ok', 'response': {'type': 'execute', 'result': {
                        'cols': [{'name': 'windows'}, {'name': 'total'}, {'name': 'dropped'}],
                        'rows': [[{'type': 'integer', 'value': '7'},
                                  {'type': 'integer', 'value': '42'},
                                  {'type': 'integer', 'value': '2'}]]}}},
                    {'type': 'ok', 'response': {'type': 'execute', 'result': {
                        'cols': [{'name': 'name'}, {'name': 'queries'}],
                        'rows': [[{'type': 'text', 'value': 'example.org'}, {'type': 'integer', 'value': '40'}],
                                 [{'type': 'text', 'value': 'a.test'}, {'type': 'integer', 'value': '2'}]]}}},
                    {'type': 'ok', 'response': {'type': 'close'}},
                ]}
                response.write_text(json.dumps(history_reply))
                expected = dict(days=90, windows=7, total=42, dropped=2,
                                domains=[dict(name='example.org', queries=40), dict(name='a.test', queries=2)])
                before = int(time.time())
                self.assertEqual(run('history', days=90), expected)
                after = int(time.time())
                body = json.loads((base / 'last_body').read_text())
                reqs = body['requests']
                self.assertEqual(len(reqs), 3)
                self.assertIn('FROM snapshots WHERE at >= ?', reqs[0]['stmt']['sql'])
                self.assertIn('json_each(s.domains)', reqs[1]['stmt']['sql'])
                self.assertEqual(reqs[0]['stmt']['args'][0]['type'], 'integer')
                cutoff = int(reqs[0]['stmt']['args'][0]['value'])
                self.assertTrue(before - 90 * 86400 <= cutoff <= after - 90 * 86400)
                self.assertEqual(reqs[2], {'type': 'close'})
                self.assertIn('error', run('history', days=2))
                self.assertIn('error', run('history', days=31))
                self.assertIn('error', run('history', days=366))
                bad_reply = json.loads(json.dumps(history_reply))
                bad_reply['results'][0]['response']['result']['rows'][0][1] = {'type': 'text', 'value': '42'}
                response.write_text(json.dumps(bad_reply))
                self.assertEqual(run('history', days=365), {'error': 'invalid_response'})

                self.assertEqual(run('disconnect'), {'ok': True})
                response.write_text(json.dumps({'results': [{'type': 'error'}]}))
                self.assertIn('error', run('connect', **creds))
                self.assertFalse(conf.exists())

    def test_sync_interval_and_queue(self):
        import time
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                conf = base / 'conf/config.json'
                ram = base / 'ram'
                ram.mkdir(mode=0o700)
                curl = base / 'curl'
                calls = base / 'calls'
                uploads = base / 'uploads'
                response = base / 'response'
                code = base / 'code'
                token = secrets.token_hex(32)
                origin = 'https://my-worker.my-account.workers.dev'
                cloud_src = (ROOT / 'overlay/usr/share/ucode/cortex/cloud.uc').read_text()
                sync_src = (ROOT / 'overlay/usr/share/ucode/cortex/sync.uc').read_text()
                modules = base / 'cortex'
                modules.mkdir()
                (modules / 'common.uc').write_text((ROOT / 'overlay/usr/share/ucode/cortex/common.uc').read_text())
                (modules / 'update.uc').write_text((ROOT / 'overlay/usr/share/ucode/cortex/update.uc').read_text())
                (modules / 'cloud.uc').write_text(cloud_src.replace('/usr/bin/curl', str(curl))
                    .replace('/etc/easywrt-cloud', str(conf.parent))
                    .replace('/tmp/easywrt-cloud-', str(base / 'ram-cloud-'))
                    .replace("const VSTATE = '/tmp/easywrt-cloud.state.json';", f"const VSTATE = '{base / 'vstate.json'}';")
                    .replace("const CRONTAB_LOCK = '/var/lock/cortex-crontab.lock';", f"const CRONTAB_LOCK = '{base / 'cronlock'}';")
                    .replace("const CRON_INIT = '/etc/init.d/cron';", f"const CRON_INIT = '{base / 'cron-init'}';")
                    .replace('/proc/sys/kernel/random/uuid', str(base / 'id'))
                    .replace('st.uid == 0', f'st.uid == {os.getuid()}')
                    .replace('st.uid != 0', f'st.uid != {os.getuid()}'))
                (modules / 'sync.uc').write_text(sync_src.replace('/tmp/easywrt-activity', str(ram))
                    .replace('/proc/sys/kernel/random/uuid', str(base / 'id'))
                    .replace("fs.stat('/etc').uid", str(os.getuid())))
                conf.parent.mkdir(mode=0o700)
                conf.write_text(json.dumps(dict(provider='cloudflare', origin=origin,
                    token=token, interval=60)))
                conf.chmod(0o600)
                curl.write_text('''#!/usr/bin/env python3
import sys
from pathlib import Path
a = sys.argv[1:]
with open('calls', 'a') as f: f.write(a[-1] + '\\n')
if '--data-binary' in a:
    with open('uploads', 'a') as f:
        f.write(Path(a[a.index('--data-binary')+1][1:]).read_text() + '\\n')
Path(a[a.index('-o')+1]).write_bytes(Path('response').read_bytes())
print(Path('code').read_text(), end='')
''')
                curl.chmod(0o700)
                response.write_text('{"ok": true}')
                code.write_text('200')

                def run(action, counts):
                    (base / 'id').write_text(str(uuid.uuid4()))
                    (base / 'counts.json').write_text(json.dumps(counts))
                    script = ('import {sync} from "cortex.sync"; import * as fs from "fs"; '
                              f'print(sync("{action}", json(fs.readfile("counts.json", 2000000)), "testkey", "domains"));')
                    out = subprocess.check_output([binary, '-L', str(binary.parent / '*.so'),
                        '-L', str(base / '*.uc'), '-e', script], cwd=base, timeout=20)
                    self.assertNotIn(token, out.decode())
                    return json.loads(out)

                def uploaded():
                    if not uploads.exists():
                        return []
                    return [json.loads(line) for line in uploads.read_text().splitlines()]

                def pending():
                    if not (ram / 'pending.json').exists():
                        return []
                    return json.loads((ram / 'pending.json').read_text())['queue']

                now = int(time.time())
                counts = dict(since=now - 100, ts=now, domains={'example.org': 3},
                              dropped=0, total=3)
                first = run('sync', counts)
                self.assertTrue(first['ok'])
                self.assertFalse(first.get('idle'))
                self.assertEqual(len(uploaded()), 1)
                self.assertEqual(uploaded()[-1]['domains'], counts['domains'])
                self.assertTrue(run('sync', counts)['idle'])
                self.assertEqual(len(uploaded()), 1)

                # A queue from another connection or a legacy bare array is discarded.
                foreign = dict(id=str(uuid.uuid4()), since=now - 100, at=now, dropped=0,
                               domains={'stale.example': 1})
                (ram / 'pending.json').write_text(json.dumps({'key': 'otherkey', 'queue': [foreign]}))
                self.assertTrue(run('sync', counts)['idle'])
                self.assertFalse((ram / 'pending.json').exists())
                (ram / 'pending.json').write_text(json.dumps([foreign]))
                self.assertTrue(run('sync', counts)['idle'])
                self.assertFalse((ram / 'pending.json').exists())
                self.assertEqual(len(uploaded()), 1)

                counts.update(total=2003, domains={'example.org': 2003})
                early = run('sync', counts)
                self.assertTrue(early['ok'])
                self.assertFalse(early.get('idle'))
                self.assertEqual(len(uploaded()), 2)
                self.assertEqual(uploaded()[-1]['domains'], counts['domains'])
                counts.update(total=2004, domains={'example.org': 2004})
                self.assertTrue(run('sync', counts)['idle'])
                self.assertEqual(len(uploaded()), 2)

                status = json.loads((ram / 'sync.json').read_text())
                status['lastUpload'] = now - 61 * 60
                (ram / 'sync.json').write_text(json.dumps(status))
                self.assertTrue(run('sync', counts)['ok'])
                self.assertEqual(len(uploaded()), 3)

                # A lastUpload in the future must not suppress uploads.
                status = json.loads((ram / 'sync.json').read_text())
                status['lastUpload'] = now + 3600
                (ram / 'sync.json').write_text(json.dumps(status))
                counts.update(total=2005, domains={'example.org': 2005})
                self.assertTrue(run('sync', counts)['ok'])
                self.assertEqual(len(uploaded()), 4)

                counts.update(since=now, domains={'next.example': 1}, total=1)
                self.assertTrue(run('sync', counts)['ok'])
                self.assertEqual(len(uploaded()), 5)
                self.assertEqual(uploaded()[-1]['domains'], {'next.example': 1})

                # Three queued snapshots upload one per sync call.
                code.write_text('503')
                for i in range(3):
                    counts['since'] = now + 10 + i
                    self.assertTrue(run('seal', counts)['ok'])
                code.write_text('200')
                queue = pending()
                self.assertEqual(len(queue), 3)
                uploads.unlink()
                first = run('sync', counts)
                self.assertTrue(first['ok'])
                self.assertTrue(first['pending'])
                self.assertEqual(len(uploaded()), 1)
                second = run('sync', counts)
                self.assertTrue(second['ok'])
                self.assertTrue(second['pending'])
                self.assertEqual(len(uploaded()), 2)
                third = run('sync', counts)
                self.assertTrue(third['ok'])
                self.assertFalse(third['pending'])
                self.assertEqual([s['id'] for s in uploaded()], [s['id'] for s in queue])
                self.assertFalse((ram / 'pending.json').exists())

                # A permanent rejection drops the queued snapshot; the next one uploads.
                code.write_text('503')
                counts['since'] = now + 20
                self.assertTrue(run('seal', counts)['ok'])
                kept = pending()
                self.assertEqual(len(kept), 1)
                failed = run('sync', counts)
                self.assertFalse(failed['ok'])
                self.assertTrue(failed['pending'])
                self.assertEqual(pending(), kept)
                code.write_text('400')
                counts['since'] = now + 21
                self.assertTrue(run('seal', counts)['ok'])
                queued = pending()
                self.assertEqual(len(queued), 2)
                rejected = run('sync', counts)
                self.assertFalse(rejected['ok'])
                self.assertEqual(rejected['error'], 'rejected')
                self.assertTrue(rejected['pending'])
                self.assertEqual(pending(), [queued[1]])
                self.assertEqual(json.loads((ram / 'sync.json').read_text())['lastError'], 'rejected')
                code.write_text('200')
                uploads.unlink()
                next_upload = run('sync', counts)
                self.assertTrue(next_upload['ok'])
                self.assertFalse(next_upload['pending'])
                self.assertEqual([s['id'] for s in uploaded()], [queued[1]['id']])
                self.assertFalse((ram / 'pending.json').exists())
                counts['since'] = now - 100

                # Nine ~490 KB sealed windows exceed the 4 MB RAM queue cap.
                host = '.'.join(['a' * 60, 'b' * 60, 'c' * 60, 'd' * 40])
                big = {f'{host}.{i}.example.org': 1 for i in range(2000)}
                counts = dict(since=now - 1000, ts=now, domains=big, dropped=0, total=2000)
                sealed = []
                for i in range(9):
                    counts['since'] = now - 1000 + i
                    self.assertTrue(run('seal', counts)['ok'])
                    window = json.loads((ram / 'window.json').read_text())
                    sealed.append(window['id'])
                pending_list = pending()
                self.assertLess(len(pending_list), len(sealed))
                self.assertGreater(len(pending_list), 0)
                self.assertLessEqual((ram / 'pending.json').stat().st_size, 4194304)
                self.assertNotIn(sealed[0], [s['id'] for s in pending_list])
                self.assertEqual([s['id'] for s in pending_list], sealed[-len(pending_list):])

                calls_before = len(calls.read_text().splitlines())
                code.write_text('503')
                failed = run('sync', counts)
                self.assertFalse(failed['ok'])
                self.assertTrue(failed['pending'])
                self.assertEqual(len(calls.read_text().splitlines()), calls_before + 1)
                self.assertEqual([s['id'] for s in pending()],
                                 [s['id'] for s in pending_list])

                code.write_text('200')
                uploads.unlink()
                for i in range(len(pending_list)):
                    result = run('sync', counts)
                    self.assertTrue(result['ok'])
                    self.assertEqual(result['pending'], i < len(pending_list) - 1)
                    self.assertEqual([s['id'] for s in uploaded()], [s['id'] for s in pending_list[:i + 1]])
                self.assertFalse((ram / 'pending.json').exists())


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class CloudUsageTest(unittest.TestCase):
    """Data usage segments: RAM database restarts, counter resets, a stored database and period changes."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = self.base = Path(self.tmp.name)
        self.token = secrets.token_hex(32)
        conf = base / 'conf'
        conf.mkdir(mode=0o700)
        (conf / 'config.json').write_text(json.dumps(dict(origin='https://w.a.workers.dev', token=self.token)))
        (conf / 'config.json').chmod(0o600)
        (base / 'nlbwmon').write_text('config nlbwmon\n')
        bin_dir = base / 'bin'
        bin_dir.mkdir()
        # fake uci: database_interval and database_directory from files
        (bin_dir / 'uci').write_text('#!/bin/sh\nk=${3##*.}\n[ -f "$EW/uci.$k" ] && cat "$EW/uci.$k"\n')
        # fake nlbw: per-MAC rows from a file
        (base / 'nlbw').write_text('#!/bin/sh\ncat "$EW/nlbw.json"\n')
        # fake curl: record PUT bodies, answer GETs from a file
        (base / 'curl').write_text('#!/bin/sh\nout=; body=; while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift;; '
                                   '--data-binary) body=${2#@}; shift;; esac; shift; done\n'
                                   '[ -n "$body" ] && cat "$body" >> "$EW/puts" && echo \'{"ok":true}\' > "$out" '
                                   '|| cat "$EW/get.json" > "$out"\nprintf 200\n')
        for f in (bin_dir / 'uci', base / 'nlbw', base / 'curl'):
            f.chmod(0o755)
        (base / 'cortex').mkdir()
        (base / 'cortex' / 'common.uc').write_text((ROOT / 'overlay/usr/share/ucode/cortex/common.uc').read_text())
        (base / 'cortex' / 'update.uc').write_text((ROOT / 'overlay/usr/share/ucode/cortex/update.uc').read_text())
        module = (ROOT / 'overlay/usr/share/ucode/cortex/cloud.uc').read_text()
        (base / 'cloud.uc').write_text(module.replace('/usr/bin/curl', str(base / 'curl'))
            .replace('/usr/sbin/nlbw', str(base / 'nlbw'))
            .replace('/etc/config/nlbwmon', str(base / 'nlbwmon'))
            .replace('/tmp/easywrt-cloud-usage.json', str(base / 'usage.json'))
            .replace('/etc/easywrt-cloud', str(conf))
            .replace('/tmp/easywrt-cloud-', str(base / 'ram-'))
            .replace('/proc/sys/kernel/random/uuid', str(base / 'id'))
            .replace('st.uid == 0', f'st.uid == {os.getuid()}')
            .replace('st.uid != 0', f'st.uid != {os.getuid()}'))
        self.env = dict(os.environ, EW=str(base), PATH=f'{bin_dir}:/usr/bin:/bin')

    def tearDown(self):
        self.tmp.cleanup()

    def counts(self, rx, tx):
        (self.base / 'nlbw.json').write_text(json.dumps(dict(columns=['mac', 'rx_bytes', 'tx_bytes'],
            data=[['aa', rx - 1, tx - 1], ['bb', 1, 1]])))

    def call(self, fn, now):
        (self.base / 'id').write_text(str(uuid.uuid4()))
        out = subprocess.check_output([BUILDS[0], '-L', str(BUILDS[0].parent / '*.so'), '-L', str(self.base / '*.uc'),
            '-e', f'import {{ {fn} }} from "cloud"; print({fn}({now}));'], cwd=self.base, env=self.env, timeout=5)
        self.assertNotIn(self.token, out.decode())
        return json.loads(out)

    def puts(self):
        f = self.base / 'puts'
        rows = [json.loads(line) for line in f.read_text().replace('}{', '}\n{').splitlines()] if f.exists() else []
        f.unlink(missing_ok=True)
        return rows

    def action(self, name, **args):
        (self.base / 'id').write_text(str(uuid.uuid4()))
        (self.base / 'args').write_text(json.dumps(args))
        expr = ('import { cloud } from "cloud"; import * as fs from "fs"; '
                f'print(cloud("{name}", json(fs.readfile("args"))));')
        out = subprocess.check_output([BUILDS[0], '-L', str(BUILDS[0].parent / '*.so'), '-L', str(self.base / '*.uc'),
            '-e', expr], cwd=self.base, env=self.env, timeout=5)
        self.assertNotIn(self.token, out.decode())
        return json.loads(out)

    def test_ram_database_restart_starts_a_new_segment_from_zero(self):
        import time as t
        now = int(t.mktime((2026, 12, 20, 12, 0, 0, 0, 0, -1)))
        self.counts(1000, 100)
        self.assertEqual(self.call('usage_sync', now), {'ok': True})
        first = self.puts()[0]
        self.assertEqual((first['period'], first['rx'], first['tx']), ('2026-12-01', 1000, 100))
        self.counts(3000, 300)
        self.call('usage_sync', now + 300)
        again = self.puts()[0]
        self.assertEqual((again['segment'], again['rx']), (first['segment'], 3000))
        # nlbwmon restarted and lost its RAM counts: a new segment, counted from zero
        self.counts(50, 5)
        self.call('usage_sync', now + 600)
        reset = self.puts()[0]
        self.assertNotEqual(reset['segment'], first['segment'])
        self.assertEqual((reset['rx'], reset['tx']), (50, 5))
        # a reboot clears /tmp: also a new segment from zero
        (self.base / 'usage.json').unlink()
        self.counts(20, 2)
        self.call('usage_sync', now + 900)
        boot = self.puts()[0]
        self.assertNotIn(boot['segment'], (first['segment'], reset['segment']))
        self.assertEqual(boot['rx'], 20)
        # the dashboard adds the other segments, read from the cloud
        (self.base / 'get.json').write_text(json.dumps(dict(period='2026-12-01', segments=2, rx=3050, tx=305)))
        self.assertEqual(self.call('usage_extra', 0), {'period': '2026-12-01', 'segments': 2, 'extra': 3355})

    def test_stored_database_starts_from_its_counts_and_a_new_period_starts_over(self):
        import time as t
        (self.base / 'conf/config.json').write_text(json.dumps(
            dict(origin='https://w.a.workers.dev', token=self.token, interval=15)))
        (self.base / 'conf/config.json').chmod(0o600)
        (self.base / 'uci.database_directory').write_text('/etc/easywrt/nlbwmon\n')
        (self.base / 'uci.database_interval').write_text('15\n')
        now = int(t.mktime((2026, 12, 20, 12, 0, 0, 0, 0, -1)))
        self.counts(5000, 500)
        self.call('usage_sync', now)
        first = self.puts()[0]
        self.assertEqual((first['period'], first['rx'], first['tx']), ('2026-12-15', 0, 0))
        self.counts(5600, 560)
        # the upload interval is respected: no second upload before it is due
        self.assertEqual(self.call('usage_sync', now + 300), {'idle': True})
        self.assertEqual(self.puts(), [])
        self.call('usage_sync', now + 900)
        self.assertEqual(self.puts()[0]['rx'], 600)
        # earlier boots are already in the stored database: nothing extra
        (self.base / 'get.json').write_text(json.dumps(dict(period='2026-12-15', segments=1, rx=4000, tx=400)))
        self.assertEqual(self.call('usage_extra', 0)['extra'], 0)
        # a database on a USB drive mounted under /tmp is stored, not RAM
        (self.base / 'usage.json').unlink()
        (self.base / 'uci.database_directory').write_text('/tmp/easywrt-log-drive/volume/nlbwmon\n')
        self.counts(7000, 700)
        self.call('usage_sync', now + 600)
        self.assertEqual(self.puts()[0]['rx'], 0)
        later = int(t.mktime((2027, 1, 15, 0, 10, 0, 0, 0, -1)))
        self.call('usage_sync', later)
        nxt = self.puts()[0]
        self.assertEqual(nxt['period'], '2027-01-15')
        self.assertNotEqual(nxt['segment'], first['segment'])

    def test_no_upload_without_cloud_config_or_nlbwmon(self):
        self.counts(10, 10)
        (self.base / 'nlbwmon').unlink()
        self.assertEqual(self.call('usage_sync', 1798000000), {'idle': True})
        (self.base / 'nlbwmon').write_text('config nlbwmon\n')
        (self.base / 'conf/config.json').unlink()
        self.assertEqual(self.call('usage_sync', 1798000000), {'idle': True})
        self.assertEqual(self.puts(), [])

    def test_cloudflare_usage_request_shape_and_reply_parsing(self):
        import time as t
        now = int(t.time())
        seg = str(uuid.uuid4())
        (self.base / 'get.json').write_text(json.dumps(dict(period='2026-12-01', segments=2, rx=150, tx=15)))
        self.assertEqual(self.action('usage_get', period='2026-12-01', exclude=seg),
                         {'period': '2026-12-01', 'segments': 2, 'rx': 150, 'tx': 15})
        usage = dict(period='2026-12-01', segment=seg, at=now, rx=100, tx=10)
        self.assertEqual(self.action('usage_put', usage=usage), {'ok': True})
        self.assertEqual(self.puts()[0], usage)
        (self.base / 'get.json').write_text(json.dumps(dict(period='2026-12-01', segments=-1, rx=1, tx=1)))
        self.assertEqual(self.action('usage_get', period='2026-12-01', exclude=seg), {'error': 'invalid_response'})

    def test_cloudflare_throughput_request_shape_and_reply_parsing(self):
        import time as t
        now = int(t.time())
        rows = [[now - 300, 10.5, 20], [now, 1, 2]]
        self.assertEqual(self.action('throughput_put', dev='wan', rows=rows), {'ok': True})
        self.assertEqual(self.puts()[0], {'dev': 'wan', 'rows': rows})
        (self.base / 'get.json').write_text(json.dumps({'dev': 'wan', 'rows': rows}))
        self.assertEqual(self.action('throughput_get', dev='wan', since=now - 300, until=now),
                         {'dev': 'wan', 'rows': rows})
        (self.base / 'get.json').write_text(json.dumps({'dev': 'wan', 'rows': [[now, -1, 2]]}))
        self.assertEqual(self.action('throughput_get', dev='wan', since=now - 300, until=now),
                         {'error': 'invalid_response'})
        for bad in [dict(dev='bad/name', rows=rows), dict(dev='wan', rows=[]),
                    dict(dev='wan', rows=[[now, -1, 2]]), dict(dev='wan', rows=[[now, 1]])]:
            self.assertEqual(self.action('throughput_put', **bad), {'error': 'invalid_throughput'})
        self.assertEqual(self.action('throughput_get', dev='bad/name', since=now - 300, until=now),
                         {'error': 'invalid_throughput'})

    def test_throughput_opt_is_opt_in_and_defaults_off(self):
        st = self.action('status')
        self.assertFalse(st['throughput'])
        self.assertFalse(st['throughputUpgrade'])
        state = self.base / 'ram-throughput.json'
        state.write_text(json.dumps({'last_upload': 0, 'next_try': 0, 'devs': {}, 'upgrade_needed': True}))
        self.assertTrue(self.action('status')['throughputUpgrade'])
        self.assertEqual(self.action('throughput_opt', enabled=True), {'ok': True, 'throughput': True})
        cfg = json.loads((self.base / 'conf/config.json').read_text())
        self.assertTrue(cfg['throughput'])
        self.assertTrue(self.action('status')['throughput'])
        self.assertFalse(self.action('status')['throughputUpgrade'])
        self.assertEqual(self.action('throughput_opt', enabled=False), {'ok': True, 'throughput': False})
        cfg = json.loads((self.base / 'conf/config.json').read_text())
        self.assertFalse(cfg['throughput'])
        self.assertFalse(self.action('status')['throughput'])
        (self.base / 'conf/config.json').write_text(json.dumps(dict(
            provider='turso', url='https://my-db.turso.io', token='aaa.bbb.ccc', interval=5)))
        (self.base / 'conf/config.json').chmod(0o600)
        self.assertEqual(self.action('throughput_opt', enabled=True), {'error': 'not_configured'})

    def test_turso_usage_put_and_get_request_shape_and_reply_parsing(self):
        import time as t
        base = self.base
        conf = base / 'conf/config.json'
        conf.write_text(json.dumps(dict(provider='turso', url='https://my-db.turso.io',
                                        token='aaa.bbb.ccc', interval=5)))
        conf.chmod(0o600)
        (base / 'curl').write_text('''#!/usr/bin/env python3
import sys
from pathlib import Path
a = sys.argv[1:]
if '--data-binary' in a:
    Path('last_body').write_bytes(Path(a[a.index('--data-binary')+1][1:]).read_bytes())
Path(a[a.index('-o')+1]).write_bytes(Path('response').read_bytes())
print('200', end='')
''')
        (base / 'curl').chmod(0o755)
        reply = base / 'response'
        now = int(t.time())
        seg = str(uuid.uuid4())

        reply.write_text(json.dumps({'results': [
            {'type': 'ok', 'response': {'type': 'execute', 'result': {'cols': [], 'rows': []}}},
            {'type': 'ok', 'response': {'type': 'execute', 'result': {'cols': [], 'rows': []}}},
            {'type': 'ok', 'response': {'type': 'execute', 'result': {'cols': [], 'rows': []}}},
            {'type': 'ok', 'response': {'type': 'close'}},
        ]}))
        usage = dict(period='2026-12-01', segment=seg, at=now, rx=100, tx=10)
        self.assertEqual(self.action('usage_put', usage=usage), {'ok': True})
        reqs = json.loads((base / 'last_body').read_text())['requests']
        self.assertEqual(len(reqs), 4)
        self.assertTrue(reqs[0]['stmt']['sql'].startswith('CREATE TABLE IF NOT EXISTS usage'))
        self.assertIn('ON CONFLICT(period, segment) DO UPDATE', reqs[1]['stmt']['sql'])
        self.assertIn('WHERE excluded.at > usage.at', reqs[1]['stmt']['sql'])
        args = reqs[1]['stmt']['args']
        self.assertEqual([a['type'] for a in args], ['text', 'text', 'integer', 'integer', 'integer'])
        self.assertEqual([a['value'] for a in args],
                         ['2026-12-01', seg, str(now), '100', '10'])
        self.assertIn('DELETE FROM usage WHERE at < ?', reqs[2]['stmt']['sql'])
        cutoff = int(reqs[2]['stmt']['args'][0]['value'])
        self.assertTrue(now - 400 * 86400 - 2 <= cutoff <= now - 400 * 86400 + 2)
        self.assertEqual(reqs[3], {'type': 'close'})
        bad = dict(usage, period='2026-12')
        # invalid input never reaches the network
        (base / 'last_body').unlink()
        self.assertEqual(self.action('usage_put', usage=bad), {'error': 'invalid_usage'})
        self.assertFalse((base / 'last_body').exists())

        reply.write_text(json.dumps({'results': [
            {'type': 'ok', 'response': {'type': 'execute', 'result': {
                'cols': [], 'rows': [[{'type': 'integer', 'value': '2'},
                                      {'type': 'integer', 'value': '150'},
                                      {'type': 'integer', 'value': '15'}]]}}},
            {'type': 'ok', 'response': {'type': 'close'}},
        ]}))
        self.assertEqual(self.action('usage_get', period='2026-12-01', exclude=seg),
                         {'period': '2026-12-01', 'segments': 2, 'rx': 150, 'tx': 15})
        reqs = json.loads((base / 'last_body').read_text())['requests']
        self.assertEqual(len(reqs), 2)
        self.assertIn('SELECT count(*), coalesce(sum(rx),0), coalesce(sum(tx),0) FROM usage WHERE period = ? AND segment != ?',
                      reqs[0]['stmt']['sql'])
        self.assertEqual([a['value'] for a in reqs[0]['stmt']['args']], ['2026-12-01', seg])
        self.assertEqual(reqs[1], {'type': 'close'})


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class StorageCloudPairingTest(unittest.TestCase):
    def test_cloud_paired_cleans_up_previous_storage(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                conf = base / 'conf'
                conf.mkdir(mode=0o700)
                ram = base / 'ram'
                ram.mkdir(mode=0o700)
                key = str(uuid.uuid4())
                (base / 'id').write_text(key)
                (conf / 'enabled').write_text('adguard')
                (conf / 'storage.json').write_text(json.dumps({'mode': 'flash', 'key': key}))
                old = conf / ('counts-' + key)
                old.write_text('{}')
                approval = conf / 'reattach.json'
                approval.write_text(json.dumps({'id': key, 'identity': 'x'}))
                modules = base / 'cortex'
                modules.mkdir()
                (modules / 'cloud.uc').write_text(
                    'export function cloud(action, args) { return action == "status" ? { configured: true } : { ok: true }; };\n')
                (modules / 'sync.uc').write_text(
                    "import * as fs from 'fs'; export function sync(action, args) { fs.writefile('"
                    + str(base / 'sync.log') + "', action); return { ok: true }; };\n")
                (modules / 'usb.uc').write_text(
                    'export function scan() { return { media: {}, volumes: [] }; };\n'
                    'export function change() { return { ok: true }; };\n'
                    'export function detectUSB() { return {}; };\n')
                module = (ROOT / 'overlay/usr/share/ucode/cortex/storage.uc').read_text()
                module = (module.replace('/etc/easywrt-activity', str(conf))
                    .replace('/tmp/easywrt-activity/state.json', str(ram / 'state.json'))
                    .replace('/proc/sys/kernel/random/uuid', str(base / 'id'))
                    .replace("fs.stat('/etc').uid", str(os.getuid())))
                (base / 'store.uc').write_text(module)
                script = ('import {storage} from "store"; print(storage("cloudPaired", null));')
                out = subprocess.check_output([binary, '-L', str(binary.parent / '*.so'),
                    '-L', str(base / '*.uc'), '-e', script], cwd=base, timeout=5)
                result = json.loads(out)
                self.assertTrue(result['ok'])
                saved = json.loads((conf / 'storage.json').read_text())
                self.assertEqual(saved, {'mode': 'cloud', 'key': key, 'scope': 'totals'})
                self.assertFalse(approval.exists())
                self.assertFalse(old.exists())
                self.assertEqual((base / 'sync.log').read_text(), 'forget')

@unittest.skipUnless(BUILDS and shutil.which('openssl'), 'requires local ucode with fs.so and openssl')
class RouterCloudTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.binary = BUILDS[0]
        self.openssl = shutil.which('openssl') or ''
        self.token = secrets.token_hex(32)
        (self.base / 'token').write_text(self.token)
        self.conf = self.base / 'conf'
        self.conf.mkdir(mode=0o700)
        self.cron = self.base / 'crontab'
        self.cron.write_text('')
        self.curl = self.base / 'curl'
        self.vstate = self.base / 'vstate.json'
        self.cron_init = self.base / 'cron-init'
        self.cron_init.write_text('#!/bin/sh\necho "$@" >> ' + str(self.base / 'cron.log')
            + '\nif [ "$1" = running ]; then [ -f ' + str(self.base / 'cron.running') + ' ]; exit $?; fi'
            + '\nif [ "$1" = start ]; then touch ' + str(self.base / 'cron.running') + '; fi\nexit 0\n')
        self.cron_init.chmod(0o700)
        self.sysupgrade = self.base / 'sysupgrade'
        self.reboot = self.base / 'reboot'
        self.wifi = self.base / 'wifi'
        self.ubus = self.base / 'ubus'
        self.nlbw = self.base / 'nlbw'
        self.apk = self.base / 'apk'
        self.opkg = self.base / 'opkg'
        self.df = self.base / 'df'
        self.release = self.base / 'release'
        self.no_os = self.base / 'no-os-release'
        self.uptime = self.base / 'uptime'
        self.stat = self.base / 'stat'
        self.meminfo = self.base / 'meminfo'
        self.thermal = self.base / 'thermal'
        self.hwmon = self.base / 'hwmon'
        self.route = self.base / 'route'
        self.netdev = self.base / 'netdev'
        self.clients = self.base / 'clients.json'
        self.lat_cfg = self.base / 'latcfg'
        self.lat_status = self.base / 'latstatus'
        self.nlbw_counts = self.base / 'nlbw_counts'
        self.response = self.base / 'response'
        self.code = self.base / 'code'
        (self.thermal / 'thermal_zone0').mkdir(parents=True)
        self.hwmon.mkdir()
        self.release.write_text("DISTRIB_DESCRIPTION='EasyWRT 1.1'\n")
        self.uptime.write_text('1234.56 100.0\n')
        self.stat.write_text('cpu  100 0 100 800 0 0 0 0 0 0\n')
        self.meminfo.write_text('MemTotal: 1000 kB\nMemAvailable: 250 kB\n')
        (self.thermal / 'thermal_zone0' / 'temp').write_text('42000\n')
        self.route.write_text('Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n'
                             'eth0\t00000000\t00000000\t0000\t0\t0\t0\t00000000\t0\t0\t0\n')
        self.dev_write(100000, 50000)
        self.clients.write_text(json.dumps({'clients': {
            'aa:bb:cc:dd:ee:01': {'name': 'Laptop'},
            'aa:bb:cc:dd:ee:02': {'name': 'Phone'}}}))
        self.lat_cfg.write_text("config settings\n\toption enabled '1'\n")
        self.lat_status.write_text(json.dumps({'updated': int(time.time()), 'targets': {
            'a': {'stats': {'avg': 20, 'loss': 0}}}}))
        self.nlbw_counts.write_text(json.dumps({
            'aa:bb:cc:dd:ee:01': [1000, 2000], 'aa:bb:cc:dd:ee:02': [500, 600]}))
        self.write_scripts()
        self.synth()
        self.respond({'ok': True})

    def write_scripts(self):
        self.curl.write_text(r'''#!/usr/bin/env python3
import base64, json, sys
from pathlib import Path
a = sys.argv[1:]
assert a[0] == '-q' and '-k' not in a and '-L' not in a
assert a[a.index('--proto') + 1] == '=https'
url = a[-1]
assert url.startswith('https://easywrt.bricksgenius.com/')
assert Path('token').read_text() not in ' '.join(a)
method = a[a.index('-X') + 1] if '-X' in a else 'GET'
body = None
mime = None
if '--data-binary' in a:
    body = Path(a[a.index('--data-binary') + 1][1:]).read_bytes()
    mime = a[a.index('-H') + 1].split(':', 1)[1].strip()
if '--config' in a:
    cfg = Path(a[a.index('--config') + 1])
    assert cfg.stat().st_mode & 0o777 == 0o600
    assert ('Bearer ' + Path('token').read_text()) in cfg.read_text()
path = url.split('easywrt.bricksgenius.com', 1)[1]
with open('calls.jsonl', 'a') as f:
    f.write(json.dumps({'method': method, 'path': path,
        'max_time': a[a.index('--max-time') + 1],
        'mime': mime, 'body': base64.b64encode(body).decode() if body is not None else None}) + '\n')
out = Path(a[a.index('-o') + 1])
if Path('backups_off_checkin').exists():
    opts = Path(Path('backups_off_checkin').read_text())
    opts.write_text(opts.read_text().replace('"backups": true', '"backups": false'))
if Path('drop_config').exists():
    Path('conf/config.json').unlink()
if method == 'GET' and path.startswith('/v1/backups/') and Path('backup_bytes').exists():
    out.write_bytes(Path('backup_bytes').read_bytes())
elif method == 'PUT' and path.startswith('/v1/backups'):
    Path('uploaded_backup').write_bytes(body)
    out.write_bytes(Path('response').read_bytes())
else:
    out.write_bytes(Path('response').read_bytes())
print(Path('code').read_text(), end='')
''')
        self.sysupgrade.write_text(r'''#!/usr/bin/env python3
import io, sys, tarfile
from pathlib import Path
a = sys.argv[1:]
if a[:1] == ['-b']:
    out = Path(a[1])
    if Path('backups_off_archive').exists():
        opts = Path(Path('backups_off_archive').read_text())
        opts.write_text(opts.read_text().replace('"backups": true', '"backups": false'))
    members = [('etc/config/test', 'test=1\n'),
               ('etc/easywrt-cloud/config.json', '{"provider":"easywrt"}'),
               ('etc/easywrt-cloud/passphrase', 'secret\n')]
    if Path('bad_sysupgrade').exists():
        members = [('opt/foo', 'x')]
    with tarfile.open(out, 'w:gz') as tf:
        for name, data in members:
            b = data.encode()
            info = tarfile.TarInfo(name)
            info.size = len(b)
            tf.addfile(info, io.BytesIO(b))
elif a[:1] == ['-r']:
    src = Path(a[1])
    Path('restored').write_bytes(src.read_bytes())
    with tarfile.open(src, 'r:gz') as tf:
        Path('restored_files').write_text('\n'.join(tf.getnames()))
else:
    sys.exit(2)
''')
        self.reboot.write_text(r'''#!/usr/bin/env python3
from pathlib import Path
Path('rebooted').write_text('yes')
''')
        self.wifi.write_text(r'''#!/usr/bin/env python3
from pathlib import Path
Path('wifi.log').write_text('reload')
''')
        self.ubus.write_text(r'''#!/usr/bin/env python3
import json, sys
from pathlib import Path
a = sys.argv[1:]
if a[:2] == ['-t', '5']:
    a = a[2:]
assert a[0] == 'call'
with open('ubus.log', 'a') as f:
    f.write(json.dumps(a[1:]) + '\n')
if a[1] == 'cortex.speedtest':
    print(json.dumps({'ok': True}))
else:
    p = json.loads(a[3]) if len(a) > 3 else {}
    v = p.get('value')
    if p.get('action') == 'fail' or v == 'fail':
        print(json.dumps({'ok': False, 'error': 'nope'}))
    elif v == 'missing':
        print(json.dumps({'ok': False, 'error': 'missing'}))
    elif v == 'unsupported':
        print(json.dumps({'ok': False, 'error': 'unsupported'}))
    else:
        print(json.dumps({'ok': True}))
''')
        self.nlbw.write_text(r'''#!/usr/bin/env python3
import json
from pathlib import Path
d = json.loads(Path('nlbw_counts').read_text())
print(json.dumps({'columns': ['mac', 'rx_bytes', 'tx_bytes'],
    'data': [[m, v[0], v[1]] for m, v in d.items()]}))
''')
        self.apk.write_text(r'''#!/usr/bin/env python3
import os, shutil, sys
from pathlib import Path
a = sys.argv[1:]
if Path('use_opkg').exists():
    sys.exit(1)
if a[:2] == ['info', '-e']:
    sys.exit(0)
if a[:1] == ['update']:
    with open('pm_calls', 'a') as f: f.write('apk update\n')
    if Path('index_fail').exists():
        print('ERROR: unable to fetch package lists'); sys.exit(1)
    sys.exit(0)
if a[:2] == ['add', '--simulate']:
    with open('pm_calls', 'a') as f: f.write('apk simulate\n')
    if Path('plan_source').exists():
        print('ERROR: unable to fetch package'); sys.exit(1)
    if Path('plan_not_offered').exists():
        print('ERROR: unable to select packages:\n  openssl-util (no such package)'); sys.exit(1)
    if Path('plan_unsafe').exists():
        print('(1/2) Upgrading libopenssl (3.0.0-r1)'); print('(2/2) Installing openssl-util (3.0.0-r1)'); sys.exit(0)
    if Path('plan_real_unsafe').exists():
        print('(1/2) Upgrading libopenssl (3.5.0-r0 -> 3.5.1-r1)'); print('(2/2) Installing openssl-util (3.5.1-r1)'); sys.exit(0)
    print('(1/1) Installing openssl-util (3.0.0-r1)'); sys.exit(0)
if a[:1] == ['add']:
    if Path('install_fail').exists():
        print('ERROR: failed to install package'); sys.exit(1)
    Path('installed').write_text('yes')
    dest = Path(Path('openssl_path').read_text())
    if not dest.exists() and Path('openssl_real').exists():
        dest.symlink_to(Path('openssl_real').read_text())
    sys.exit(0)
sys.exit(2)
''')
        self.opkg.write_text(r'''#!/usr/bin/env python3
import os, sys
from pathlib import Path
a = sys.argv[1:]
if a[:1] == ['update']:
    with open('pm_calls', 'a') as f: f.write('opkg update\n')
    if Path('index_fail').exists():
        print('Collected errors:\n * opkg_download: Failed to download'); sys.exit(1)
    sys.exit(0)
if a[:1] == ['--noaction']:
    with open('pm_calls', 'a') as f: f.write('opkg simulate\n')
    if Path('plan_source').exists():
        print('Collected errors:\n * opkg_download: Failed to download'); sys.exit(1)
    if Path('plan_not_offered').exists():
        print("Unknown package 'openssl-util'.\nCollected errors:\n * opkg_install_cmd: Cannot install package openssl-util."); sys.exit(1)
    if Path('plan_unsafe').exists():
        print('Upgrading libopenssl from 1 to 2'); print('Installing openssl-util (3.0.0-1)'); sys.exit(0)
    if Path('plan_real_unsafe').exists():
        print('Upgrading libopenssl on root from 3.5.0-r0 to 3.5.1-r1...'); print('Installing openssl-util (3.5.1-r1) to root...'); sys.exit(0)
    print('Installing openssl-util (3.0.0-1)'); sys.exit(0)
if a[:1] == ['install']:
    if Path('install_fail').exists():
        print('Collected errors:\n * opkg_download: Failed to download'); sys.exit(1)
    dest = Path(Path('openssl_path').read_text())
    if not dest.exists() and Path('openssl_real').exists():
        dest.symlink_to(Path('openssl_real').read_text())
    sys.exit(0)
sys.exit(2)
''')
        self.df.write_text(r'''#!/usr/bin/env python3
import sys
from pathlib import Path
avail = '100' if Path('low_space').exists() else '200000'
print('Filesystem     1K-blocks    Used Available Use% Mounted on')
print('/dev/root 1000000 1000 ' + avail + ' 1% /overlay')
''')
        for path in [self.curl, self.sysupgrade, self.reboot, self.wifi, self.ubus, self.nlbw,
                     self.apk, self.opkg, self.df]:
            path.chmod(0o700)

    def synth(self, openssl_path=None, clock=None):
        module = (ROOT / 'overlay/usr/share/ucode/cortex/cloud.uc').read_text()
        subs = [
            ('/usr/bin/curl', str(self.curl)),
            ('/etc/easywrt-cloud', str(self.conf)),
            ('/tmp/easywrt-cloud-', str(self.base / 'ram-')),
            ('/proc/sys/kernel/random/uuid', str(self.base / 'id')),
            ('st.uid == 0', f'st.uid == {os.getuid()}'),
            ('st.uid != 0', f'st.uid != {os.getuid()}'),
            ('/usr/bin/openssl', openssl_path or self.openssl),
            ('/sbin/sysupgrade', str(self.sysupgrade)),
            ('/bin/tar', shutil.which('tar')),
            ('/sbin/reboot', str(self.reboot)),
            ('/sbin/wifi', str(self.wifi)),
            ('/bin/ubus', str(self.ubus)),
            ('/usr/sbin/nlbw', str(self.nlbw)),
            ('/usr/share/ucode/cortex/update.uc', str(self.base / 'cortex' / 'update.uc')),
            ('/usr/bin/apk', str(self.apk)),
            ('/bin/opkg', str(self.opkg)),
            ('/usr/bin/opkg', str(self.opkg)),
            ('/var/lock/opkg.lock', str(self.base / 'opkg.lock')),
            ('/lib/apk/db/lock', str(self.base / 'apk.lock')),
            ('/var/lock/easywrt-addons.lock', str(self.base / 'addon.lock')),
            ('/etc/crontabs/root', str(self.cron)),
            ("const VSTATE = '/tmp/easywrt-cloud.state.json';", "const VSTATE = '" + str(self.vstate) + "';"),
            ("const CRONTAB_LOCK = '/var/lock/cortex-crontab.lock';", "const CRONTAB_LOCK = '" + str(self.base / 'cronlock') + "';"),
            ("const CRON_INIT = '/etc/init.d/cron';", "const CRON_INIT = '" + str(self.cron_init) + "';"),
            ("const CRONTAB_INSTALL = 'crontab -';",
             "const CRONTAB_INSTALL = 'cat > " + str(self.cron) + "';"),
            ('sleep 2; ', 'sleep 0; '),
            ('/etc/openwrt_release', str(self.release)),
            ('/etc/os-release', str(self.no_os)),
            ('/proc/uptime', str(self.uptime)),
            ('/proc/stat', str(self.stat)),
            ('/proc/meminfo', str(self.meminfo)),
            ('/sys/class/thermal', str(self.thermal)),
            ('/sys/class/hwmon', str(self.hwmon)),
            ('/proc/net/route', str(self.route)),
            ('/proc/net/dev', str(self.netdev)),
            ('/tmp/sysinfo/model', str(self.base / 'model')),
            ('/tmp/cortex-clientid/clients.json', str(self.clients)),
            ('/etc/config/cortex-latency', str(self.lat_cfg)),
            ('/tmp/cortex-latency/status.json', str(self.lat_status)),
        ]
        for old, new in subs:
            module = module.replace(old, new)
        if clock is not None:
            module = re.sub(r'(?<![A-Za-z0-9_])time\(\)', str(int(clock)), module)
        (self.base / 'cortex').mkdir(exist_ok=True)
        (self.base / 'cortex' / 'common.uc').write_text(
            (ROOT / 'overlay/usr/share/ucode/cortex/common.uc').read_text())
        upd = (ROOT / 'overlay/usr/share/ucode/cortex/update.uc').read_text()
        usubs = [
            ('/usr/bin/apk', str(self.apk)),
            ('/bin/opkg', str(self.opkg)),
            ('/usr/bin/opkg', str(self.opkg)),
            ('/var/lock/opkg.lock', str(self.base / 'opkg.lock')),
            ('/lib/apk/db/lock', str(self.base / 'apk.lock')),
            ('/var/lock/easywrt-addons.lock', str(self.base / 'addon.lock')),
            ('df -Pk ', str(self.df) + ' -Pk '),
        ]
        for old, new in usubs:
            upd = upd.replace(old, new)
        (self.base / 'cortex' / 'update.uc').write_text(upd)
        (self.base / 'cloud.uc').write_text(module)
        (self.base / 'openssl_path').write_text(openssl_path or self.openssl)
        if not (self.base / 'openssl_real').exists():
            (self.base / 'openssl_real').write_text(self.openssl)

    def dev_write(self, rx, tx):
        self.netdev.write_text('Inter-|   Receive |  Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n'
                               f'  eth0: {rx} 10 0 0 0 0 0 0 {tx} 5 0 0 0 0 0 0\n'
                               '    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0\n')

    def respond(self, data, code=200):
        (self.base / 'response').write_text(data if isinstance(data, str) else json.dumps(data))
        (self.base / 'code').write_text(str(code))

    def uc(self, action, **args):
        (self.base / 'id').write_text(str(uuid.uuid4()))
        (self.base / 'args').write_text(json.dumps(args))
        if action == 'backup_install_run':
            expr = ('import {backup_install_run} from "cloud"; import * as fs from "fs"; '
                    'print(backup_install_run(json(fs.readfile("args"))));')
        else:
            expr = ('import {cloud} from "cloud"; import * as fs from "fs"; '
                    f'print(cloud("{action}", json(fs.readfile("args"))));')
        out = subprocess.check_output([self.binary, '-L', str(self.binary.parent / '*.so'),
            '-L', str(self.base / '*.uc'), '-e', expr], cwd=self.base, timeout=20)
        self.assertFalse(list(self.base.glob('ram-*')))
        self.assertNotIn(self.token, out.decode())
        return json.loads(out)

    def calls(self):
        path = self.base / 'calls.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def json_calls(self):
        out = []
        for c in self.calls():
            if c['mime'] == 'application/json':
                out.append(dict(c, payload=json.loads(base64.b64decode(c['body']))))
        return out

    def write_state(self, data):
        path = self.conf / 'state.json'
        path.write_text(json.dumps({k: data[k] for k in ('results', 'reboot', 'resumes') if k in data}))
        path.chmod(0o600)
        self.vstate.write_text(json.dumps({k: data[k] for k in ('wan', 'rates', 'cpu', 'devices') if k in data}))
        self.vstate.chmod(0o600)

    def read_state(self):
        path = self.conf / 'state.json'
        durable = json.loads(path.read_text()) if path.exists() else {}
        volatile = json.loads(self.vstate.read_text()) if self.vstate.exists() else {}
        return {**durable, **volatile}

    def wait_reboot(self):
        for _ in range(40):
            if (self.base / 'rebooted').exists():
                return True
            time.sleep(0.05)
        return False

    def test_pairing_state(self):
        poll_token = 'b' * 64
        pair_reply = {'code': 'ABCD-EFGH', 'poll': 'a' * 64,
                      'url': 'https://easywrt.bricksgenius.com/pair?code=ABCD-EFGH', 'expires': 600}
        self.respond(pair_reply)
        started = self.uc('pair_start')
        self.assertEqual(started, {'ok': True, 'status': 'pending', 'code': 'ABCD-EFGH',
            'url': pair_reply['url'], 'expires': 600})
        pair_file = self.conf / 'pair.json'
        self.assertTrue(pair_file.exists())
        self.assertEqual(pair_file.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.conf.stat().st_mode & 0o777, 0o700)
        status = self.uc('status')
        self.assertEqual(status['provider'], 'easywrt')
        self.assertEqual(status['origin'], 'https://easywrt.bricksgenius.com')
        self.assertFalse(status['configured'])
        self.assertEqual(status['pairing']['code'], 'ABCD-EFGH')
        self.assertGreater(status['pairing']['expires'], int(time.time()))
        self.assertEqual(self.json_calls()[0]['method'], 'POST')
        self.assertEqual(self.json_calls()[0]['path'], '/v1/pair')
        self.assertEqual(self.json_calls()[0]['payload'], {'model': 'EasyWRT 1.1', 'version': 'EasyWRT 1.1'})

        self.respond({'status': 'pending'})
        pending = self.uc('pair_poll')
        self.assertTrue(pending['ok'])
        self.assertEqual(pending['status'], 'pending')
        self.assertNotIn('token', pending)
        self.assertFalse((self.conf / 'config.json').exists())

        self.respond('', 404)
        self.assertEqual(self.uc('pair_poll'), {'ok': True, 'status': 'expired'})
        self.assertFalse(pair_file.exists())
        self.assertEqual(self.uc('status'), {'configured': False, 'provider': 'cloudflare',
            'interval': 30, 'origin': '', 'url': '', 'curl': True, 'throughput': False, 'throughputUpgrade': False})

        self.respond(pair_reply)
        self.assertTrue(self.uc('pair_start')['ok'])
        self.respond({'status': 'ok', 'token': poll_token, 'router_id': 7})
        polled = self.uc('pair_poll')
        self.assertEqual(polled, {'ok': True, 'status': 'ok', 'router_id': 7})
        self.assertFalse(pair_file.exists())
        conf = self.conf / 'config.json'
        self.assertEqual(conf.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(conf.read_text()), {'provider': 'easywrt', 'token': poll_token, 'interval': 30})
        options = self.conf / 'options.json'
        self.assertEqual(options.stat().st_mode & 0o777, 0o600)
        lines = self.cron.read_text().splitlines()
        self.assertIn('* * * * * /usr/libexec/easywrt-cloud.uc checkin # easywrt-cloud-checkin', lines)
        backups = [l for l in lines if 'easywrt-cloud-backup' in l]
        self.assertEqual(len(backups), 1)
        m = re.match(r'^(\d+) (\d+) \* \* \* /usr/libexec/easywrt-cloud\.uc backup # easywrt-cloud-backup$', backups[0])
        if m is None:
            self.fail('backup cron line not scheduled')
        self.assertLess(int(m.group(1)), 60)
        self.assertLess(int(m.group(2)), 24)
        status = self.uc('status')
        self.assertTrue(status['configured'])
        self.assertEqual(status['provider'], 'easywrt')
        self.assertTrue(status['paired'])
        self.assertEqual(status['options'], {'checkin': True, 'dns': True, 'devices': True, 'backups': True})
        self.assertTrue(status['dns'])
        self.assertTrue(status['backup_available'])
        self.assertFalse(status['passphrase'])
        self.assertNotIn('pairing', status)
        self.assertEqual(self.uc('pair_start'), {'error': 'already_configured'})
        self.assertEqual(self.uc('disconnect'), {'ok': True})
        self.assertFalse(conf.exists())
        for name in ['pair.json', 'options.json', 'passphrase', 'state.json']:
            self.assertFalse((self.conf / name).exists())
        self.assertEqual(self.cron.read_text().strip(), '')
        self.assertEqual(self.uc('status'), {'configured': False, 'provider': 'cloudflare',
            'interval': 30, 'origin': '', 'url': '', 'curl': True, 'throughput': False, 'throughputUpgrade': False})

    def test_checkin_actions_and_devices(self):
        now = 1797220800
        self.synth(clock=now)
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        self.respond({'ok': True})
        first = self.uc('checkin')
        self.assertEqual(first, {'ok': True})
        calls = self.json_calls()
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]['method'], 'POST')
        self.assertEqual(calls[0]['path'], '/v1/checkin')
        payload = calls[0]['payload']
        self.assertEqual(set(payload), {'version', 'uptime', 'cpu', 'mem', 'temp', 'clients',
            'latency_ms', 'loss', 'wan'})
        self.assertEqual(payload['version'], 'EasyWRT 1.1')
        self.assertEqual(payload['uptime'], 1234)
        self.assertEqual(payload['cpu'], 20)
        self.assertEqual(payload['mem'], 75)
        self.assertEqual(payload['temp'], 42)
        self.assertEqual(payload['clients'], 2)
        self.assertEqual(payload['latency_ms'], 20)
        self.assertEqual(payload['loss'], 0)
        self.assertEqual(payload['wan'], {'up': True})

        st = self.read_state()
        st['rates'] = {'dev': 'eth0', 'at': now - 60, 'rx': 100000, 'tx': 50000}
        st['devices']['next'] = now - 1
        self.write_state(st)
        self.dev_write(160000, 65000)
        self.stat.write_text('cpu  300 0 100 1000 0 0 0 0 0 0\n')
        self.nlbw_counts.write_text(json.dumps({
            'aa:bb:cc:dd:ee:01': [2000, 2500], 'aa:bb:cc:dd:ee:02': [2500, 600]}))
        actions = [
            {'id': 1, 'type': 'reboot', 'args': {}},
            {'id': 2, 'type': 'wifi_restart', 'args': {}},
            {'id': 3, 'type': 'speedtest', 'args': {}},
            {'id': 4, 'type': 'adguard_pause', 'args': {'minutes': 15, 'client': 'Pixel'}},
            {'id': 5, 'type': 'adguard_pause', 'args': {'minutes': 15}},
            {'id': 6, 'type': 'adguard_pause', 'args': {'minutes': 4}},
            {'id': 7, 'type': 'adguard_pause', 'args': {'minutes': 15, 'client': 'x' * 65}},
            {'id': 8, 'type': 'block_device', 'args': {'mac': 'aa:bb:cc:dd:ee:01'}},
            {'id': 9, 'type': 'bogus_action', 'args': {}},
            {'id': 10, 'type': 'reboot', 'args': {'extra': 1}},
        ]
        self.respond({'ok': True, 'next': 60, 'actions': actions})
        second = self.uc('checkin')
        self.assertEqual(second, {'ok': True})
        calls = self.json_calls()
        self.assertEqual(len(calls), 2)
        payload = calls[1]['payload']
        self.assertNotIn('results', payload)
        self.assertIn(payload['rx_bps'], {int(480000 / dt) for dt in (60, 61)})
        self.assertIn(payload['tx_bps'], {int(120000 / dt) for dt in (60, 61)})
        self.assertEqual(payload['cpu'], 50)
        self.assertEqual(payload['devices'], [
            {'mac': 'aa:bb:cc:dd:ee:02', 'name': 'Phone', 'rx': 2000, 'tx': 0},
            {'mac': 'aa:bb:cc:dd:ee:01', 'name': 'Laptop', 'rx': 1000, 'tx': 500}])
        st = self.read_state()
        results = {r['id']: (r['ok'], r['detail']) for r in st['results']}
        self.assertEqual(results, {
            1: (True, 'rebooting'), 2: (True, 'WiFi restarted'), 3: (True, 'Speed test started'),
            4: (True, 'Paused for 15 minutes'), 5: (True, 'Paused for 15 minutes'),
            6: (False, 'invalid arguments'), 7: (False, 'invalid arguments'),
            8: (False, 'not supported on this router'), 9: (False, 'unsupported action'),
            10: (False, 'invalid arguments')})
        self.assertEqual(st['reboot'], 1)
        self.assertEqual(len(st['resumes']), 2)
        self.assertEqual(st['resumes'][0]['action'], 'resume')
        self.assertEqual(st['resumes'][0]['value'], 'Pixel')
        self.assertEqual(st['resumes'][1], {'at': st['resumes'][1]['at'], 'action': 'protection', 'value': 'on'})
        self.assertTrue((self.base / 'wifi.log').exists())
        ubus = [json.loads(line) for line in (self.base / 'ubus.log').read_text().splitlines()]
        self.assertIn(['cortex.speedtest', 'start', '{}'], ubus)
        prot = [json.loads(a[2]) for a in ubus if a[0] == 'easywrt.protection']
        self.assertTrue(any(p['action'] == 'pause' and p['value'] == 'Pixel' for p in prot))
        self.assertTrue(any(p['action'] == 'protection' and p['value'] == 'off' for p in prot))
        self.assertFalse((self.base / 'rebooted').exists())

        st = self.read_state()
        st['resumes'] = [
            {'at': now - 1, 'action': 'resume', 'value': 'Pixel'},
            {'at': now - 1, 'action': 'protection', 'value': 'on'}]
        self.write_state(st)
        self.respond({'ok': True})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        payload = self.json_calls()[2]['payload']
        self.assertEqual(len(payload['results']), 10)
        self.assertEqual(payload['results'][0], {'id': 1, 'ok': True, 'detail': 'rebooting'})
        st = self.read_state()
        self.assertEqual(st['results'], [])
        self.assertEqual(st['resumes'], [])
        self.assertIsNone(st['reboot'])
        ubus = [json.loads(line) for line in (self.base / 'ubus.log').read_text().splitlines()]
        prot = [json.loads(a[2]) for a in ubus if a[0] == 'easywrt.protection']
        self.assertTrue(any(p['action'] == 'resume' and p['value'] == 'Pixel' for p in prot))
        self.assertTrue(any(p['action'] == 'protection' and p['value'] == 'on' for p in prot))
        self.assertTrue(self.wait_reboot())

        before = len(self.calls())
        off = self.uc('options', checkin=False)
        self.assertTrue(off['ok'])
        self.assertFalse(off['options']['checkin'])
        self.assertEqual(self.uc('checkin'), {'ok': True, 'skipped': True})
        self.assertEqual(len(self.calls()), before)
        self.assertEqual(self.uc('options', bogus=True), {'error': 'invalid_args'})
        self.assertEqual(self.uc('options', checkin='no'), {'error': 'invalid_args'})
        self.assertTrue(self.uc('options', checkin=True, dns=True, devices=True, backups=True)['ok'])

        self.clients.unlink()
        self.lat_cfg.write_text("config settings\n\toption enabled '0'\n")
        self.nlbw.chmod(0o600)
        st = self.read_state()
        st['devices']['next'] = now - 1
        st['wan'] = {'up': False, 'down_since': now - 200}
        st['rates'] = {'dev': 'eth0', 'at': now - 60, 'rx': 160000, 'tx': 65000}
        self.write_state(st)
        self.respond({'ok': True})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        payload = self.json_calls()[-1]['payload']
        for key in ['clients', 'latency_ms', 'loss', 'devices', 'results']:
            self.assertNotIn(key, payload)
        for key in ['version', 'uptime', 'cpu', 'mem', 'temp', 'rx_bps', 'tx_bps', 'wan']:
            self.assertIn(key, payload)
        self.assertTrue(payload['wan']['up'])
        self.assertEqual(payload['wan']['last_outage'], [now - 200, now])
        self.assertIsNone(self.read_state()['wan'].get('report'))

    def test_backup_install_apk_and_opkg(self):
        for use_opkg in (False, True):
            with self.subTest(use_opkg=use_opkg):
                if use_opkg:
                    (self.base / 'use_opkg').write_text('yes')
                else:
                    (self.base / 'use_opkg').unlink(missing_ok=True)
                missing = self.base / 'missing-openssl'
                missing.unlink(missing_ok=True)
                (self.base / 'installed').unlink(missing_ok=True)
                self.synth(openssl_path=str(missing))
                self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
                self.assertEqual(self.uc('status')['backup_reason'], 'missing')
                started = self.uc('backup_install', pkg='evil')
                self.assertTrue(started['ok'])
                self.assertFalse(started['available'])
                job_id = started['job']['id']
                self.assertRegex(job_id, r'^[0-9a-f-]{36}$')
                self.assertEqual(self.uc('backup_install'), {'error': 'busy'})
                self.assertTrue(self.uc('backup_install_run', id=job_id))
                status = self.uc('backup_install_status')
                for _ in range(40):
                    if (self.base / 'ubus.log').exists():
                        break
                    time.sleep(0.05)
                ubus = [json.loads(line) for line in (self.base / 'ubus.log').read_text().splitlines()]
                sets = [a for a in ubus if a[:2] == ['service', 'set']]
                self.assertTrue(sets)
                self.assertIn('install-backup ' + job_id, sets[-1][2])
                self.assertNotIn('evil', sets[-1][2])
                self.assertTrue(status['ok'])
                self.assertTrue(status['available'])
                self.assertTrue(status['job']['done'])
                self.assertTrue(status['job']['ok'])
                self.assertIsNone(self.uc('status')['backup_reason'])
                self.assertTrue(self.uc('backup_install_run', id='bad'))
                self.assertEqual(self.uc('backup_install'), {'ok': True, 'available': True, 'job': None})

    def test_backup_install_safety_errors(self):
        missing = self.base / 'missing-openssl'
        self.synth(openssl_path=str(missing))
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        cases = [
            ('low_space', 'space'),
            ('index_fail', 'source'),
            ('plan_source', 'source'),
            ('plan_not_offered', 'not_offered'),
            ('plan_unsafe', 'would_change'),
            ('plan_real_unsafe', 'would_change'),
            ('install_fail', 'install'),
        ]
        markers = [m for m, _ in cases]
        for marker, error in cases:
            with self.subTest(marker=marker):
                for f in markers:
                    (self.base / f).unlink(missing_ok=True)
                (self.base / 'pm_calls').unlink(missing_ok=True)
                missing.unlink(missing_ok=True)
                (self.base / marker).write_text('yes')
                started = self.uc('backup_install')
                self.assertTrue(started['ok'])
                self.uc('backup_install_run', id=started['job']['id'])
                job = self.uc('backup_install_status')
                self.assertTrue(job['job']['done'])
                self.assertFalse(job['job']['ok'])
                self.assertEqual(job['job']['error'], error)
                self.assertFalse(job['available'])
                self.assertEqual(self.uc('status')['backup_reason'], 'missing')
                if marker != 'low_space':
                    calls = (self.base / 'pm_calls').read_text().splitlines()
                    self.assertTrue(calls and calls[0].endswith(' update'), calls)
                    if marker != 'index_fail':
                        self.assertTrue(calls[1].endswith(' simulate'), calls)
        for f in markers:
            (self.base / f).unlink(missing_ok=True)
        (self.base / 'pm_calls').unlink(missing_ok=True)
        # native package manager lock held
        (self.base / 'opkg.lock').mkdir()
        self.assertEqual(self.uc('backup_install'), {'error': 'busy'})
        (self.base / 'opkg.lock').rmdir()
        # a fresh add-on lock refuses, one left by a dead process does not
        addon_lock = self.base / 'addon.lock'
        addon_lock.mkdir()
        self.assertEqual(self.uc('backup_install'), {'error': 'busy'})
        os.utime(addon_lock, (1, 1))
        started = self.uc('backup_install')
        self.assertTrue(started.get('ok'), started)
        self.uc('backup_install_run', id=started['job']['id'])
        self.assertNotEqual(self.uc('backup_install_status')['job']['error'], 'busy')
        self.assertFalse(addon_lock.exists())
        missing.unlink(missing_ok=True)
        (self.base / 'installed').unlink(missing_ok=True)
        # installed package is still too old
        old = self.base / 'old-openssl'
        old.write_text('#!/bin/sh\nif [ "$1" = version ]; then echo "OpenSSL 1.1.1w 11 Sep 2023"; exit 0; fi\nexec '
                       + self.openssl + ' "$@"\n')
        old.chmod(0o700)
        self.synth(openssl_path=str(old))
        started = self.uc('backup_install')
        self.assertTrue(started['ok'])
        self.uc('backup_install_run', id=started['job']['id'])
        job = self.uc('backup_install_status')
        self.assertEqual(job['job']['error'], 'too_old')
        self.assertEqual(self.uc('status')['backup_reason'], 'old')

    def test_rpcd_backup_install_status_and_write_acl(self):
        rpc_src = (ROOT / 'overlay/usr/share/rpcd/ucode/easywrt-cloud.uc').read_text()
        self.assertIn('backup_install: { call: () => cloud(\'backup_install\') }', rpc_src)
        self.assertIn('backup_install_status: { call: () => cloud(\'backup_install_status\') }', rpc_src)
        acl = json.loads((ROOT / 'overlay/usr/share/rpcd/acl.d/easywrt-cloud.json').read_text())['easywrt-cloud']
        self.assertIn('backup_install', acl['write']['ubus']['easywrt.cloud'])
        self.assertIn('backup_install_status', acl['write']['ubus']['easywrt.cloud'])

    def test_rpcd_options_ignores_session(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        cortex = self.base / 'cortex'
        (cortex / 'cloud.uc').write_text((self.base / 'cloud.uc').read_text())
        (cortex / 'storage.uc').write_text('export function storage(action, args) { return { ok: true }; };\n')
        rpc_src = (ROOT / 'overlay/usr/share/rpcd/ucode/easywrt-cloud.uc').read_text()
        marker = "return { 'easywrt.cloud': {"
        self.assertIn("args: { checkin: true, dns: true, devices: true, backups: true }", rpc_src)
        self.assertIn(marker, rpc_src)
        rpc_src = "import * as fs from 'fs';\n" + rpc_src.replace(
            marker, "let api = { 'easywrt.cloud': {", 1)
        rpc_src += '\nprint(api["easywrt.cloud"].options.call({ args: json(fs.readfile("args")) }));\n'
        script = self.base / 'rpc-test.uc'
        script.write_text(rpc_src)
        (self.base / 'args').write_text(json.dumps({'ubus_rpc_session': 'deadbeef', 'checkin': False}))
        out = subprocess.check_output([self.binary, '-L', str(self.binary.parent / '*.so'),
            '-L', str(self.base / '*.uc'), str(script)], cwd=self.base, timeout=20)
        result = json.loads(out)
        self.assertTrue(result['ok'])
        self.assertFalse(result['options']['checkin'])
        (self.base / 'args').write_text(json.dumps({'ubus_rpc_session': 'deadbeef', 'bogus': True}))
        out = subprocess.check_output([self.binary, '-L', str(self.binary.parent / '*.so'),
            '-L', str(self.base / '*.uc'), str(script)], cwd=self.base, timeout=20)
        self.assertEqual(json.loads(out), {'error': 'invalid_args'})

    def test_backup_hour_default_unchanged_and_survives_option_changes(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        options = json.loads((self.conf / 'options.json').read_text())
        self.assertIsInstance(options['backup_hour'], int)
        self.assertIsInstance(options['backup_min'], int)
        self.assertTrue(0 <= options['backup_hour'] < 24)
        self.assertTrue(0 <= options['backup_min'] < 60)
        line = next(l for l in self.cron.read_text().splitlines() if l.endswith('# easywrt-cloud-backup'))
        self.assertEqual(line, f"{options['backup_min']} {options['backup_hour']} * * * /usr/libexec/easywrt-cloud.uc backup # easywrt-cloud-backup")
        status = self.uc('status')
        self.assertEqual(status['backup_hour'], options['backup_hour'])
        self.assertEqual(status['backup_minute'], options['backup_min'])
        self.assertTrue(status['timezone'])
        self.assertEqual(self.uc('options', checkin=False), {'ok': True, 'options': {
            'checkin': False, 'dns': True, 'devices': True, 'backups': True}, 'dns': True})
        options2 = json.loads((self.conf / 'options.json').read_text())
        self.assertEqual((options2['backup_hour'], options2['backup_min']),
                         (options['backup_hour'], options['backup_min']))
        self.assertEqual(next(l for l in self.cron.read_text().splitlines() if l.endswith('# easywrt-cloud-backup')), line)

    def test_backup_hour_change_updates_only_its_cron_line_and_keeps_the_minute(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        before = json.loads((self.conf / 'options.json').read_text())
        minute, hour = before['backup_min'], (before['backup_hour'] + 5) % 24
        others = ['5 4 * * * /bin/other', '# a comment', '* * * * * /usr/bin/other # easywrt-cloud-backup-extra']
        self.cron.write_text('\n'.join(others) + '\n' + self.cron.read_text())
        reply = {'ok': True, 'backup_hour': hour, 'backup_minute': minute}
        self.assertEqual(self.uc('backup_hour', hour=hour), reply)
        lines = self.cron.read_text().splitlines()
        for other in others:
            self.assertIn(other, lines)
        self.assertEqual([l for l in lines if l.endswith('# easywrt-cloud-backup')],
                         [f'{minute} {hour} * * * /usr/libexec/easywrt-cloud.uc backup # easywrt-cloud-backup'])
        self.assertEqual(sum(l.endswith('# easywrt-cloud-checkin') for l in lines), 1)
        self.assertEqual(json.loads((self.conf / 'options.json').read_text()), {**before, 'backup_hour': hour})
        status = self.uc('status')
        self.assertEqual((status['backup_hour'], status['backup_minute']), (hour, minute))

    def test_backup_hour_rejects_invalid_values(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        before = self.cron.read_text()
        options_before = (self.conf / 'options.json').read_text()
        restarts_before = (self.base / 'cron.log').read_text().count('restart')
        for args in ({}, {'hour': -1}, {'hour': 24}, {'hour': '5'}, {'hour': 5.5},
                     {'hour': True}, {'hour': None}, {'hour': 5, 'extra': 1}):
            with self.subTest(args=args):
                self.assertEqual(self.uc('backup_hour', **args), {'error': 'invalid_hour'})
        self.assertEqual(self.cron.read_text(), before)
        self.assertEqual((self.conf / 'options.json').read_text(), options_before)
        self.assertEqual((self.base / 'cron.log').read_text().count('restart'), restarts_before)

    def test_backup_hour_failed_write_keeps_old_schedule(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        old_cron, options = self.cron.read_text(), (self.conf / 'options.json').read_text()
        hour = (json.loads(options)['backup_hour'] + 5) % 24
        module_path = self.base / 'cloud.uc'
        source = module_path.read_text()
        for needle, broken in (
            ('if (!cron_backup(next))', 'if (true)'),
            ("if (!save_private(OPTIONS, sprintf('%J', next)))", 'if (true)'),
        ):
            with self.subTest(needle=needle):
                self.assertIn(needle, source)
                module_path.write_text(source.replace(needle, broken))
                try:
                    self.assertEqual(self.uc('backup_hour', hour=hour), {'error': 'storage'})
                finally:
                    module_path.write_text(source)
                self.assertEqual(sorted(self.cron.read_text().splitlines()), sorted(old_cron.splitlines()))
                self.assertEqual((self.conf / 'options.json').read_text(), options)

    def test_last_backup_result_is_saved_without_changing_existing_status(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        self.assertIsNone(self.uc('status')['last_backup'])
        self.assertEqual(self.uc('set_passphrase', passphrase='correct horse battery staple'), {'ok': True})
        self.respond({'id': 7})
        self.assertEqual(self.uc('backup_now'), {'ok': True, 'id': 7})
        last = self.uc('status')['last_backup']
        self.assertTrue(last['ok'])
        self.assertIsInstance(last['at'], int)
        self.respond({'error': 'nope'}, 500)
        self.assertEqual(self.uc('backup_now'), {'error': 'http'})
        last = self.uc('status')['last_backup']
        self.assertEqual((last['ok'], last['error']), (False, 'http'))
        self.assertFalse((self.conf / 'backup.json').stat().st_mode & 0o077)

    def test_cron_install_preserves_jobs_and_starts_cron(self):
        self.cron.write_text('5 4 * * * /bin/other\n')
        lock = self.base / 'cronlock'
        lock.mkdir()
        old = time.time() - 60
        os.utime(lock, (old, old))
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        lines = self.cron.read_text().splitlines()
        self.assertIn('5 4 * * * /bin/other', lines)
        self.assertIn('* * * * * /usr/libexec/easywrt-cloud.uc checkin # easywrt-cloud-checkin', lines)
        self.assertEqual(len([l for l in lines if 'easywrt-cloud-backup' in l]), 1)
        self.assertFalse(lock.exists())
        self.assertIn('start', (self.base / 'cron.log').read_text())

    def test_pair_start_fixed_url_and_model(self):
        (self.base / 'model').write_text('GL.iNet MT3000\n')
        reply = {'code': 'ABCD-EFGH', 'poll': 'a' * 64,
                 'url': 'https://evil.example/pair?code=ABCD-EFGH', 'expires': 600}
        self.respond(reply)
        started = self.uc('pair_start')
        self.assertEqual(started, {'ok': True, 'status': 'pending', 'code': 'ABCD-EFGH',
            'url': 'https://easywrt.bricksgenius.com/pair?code=ABCD-EFGH', 'expires': 600})
        self.assertEqual(self.json_calls()[-1]['payload'],
            {'model': 'GL.iNet MT3000', 'version': 'EasyWRT 1.1'})

        self.respond('', 404)
        self.assertEqual(self.uc('pair_poll'), {'ok': True, 'status': 'expired'})
        (self.base / 'model').unlink()
        self.respond(reply)
        self.assertTrue(self.uc('pair_start')['ok'])
        self.assertEqual(self.json_calls()[-1]['payload']['model'], 'EasyWRT 1.1')

        self.respond('', 404)
        self.uc('pair_poll')
        self.respond(dict(reply, code='bad code'))
        self.assertEqual(self.uc('pair_start'), {'error': 'invalid_response'})

    def test_read_text_limits_content(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        self.respond({'ok': True})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        self.assertEqual(self.json_calls()[-1]['payload']['temp'], 42)
        (self.thermal / 'thermal_zone0' / 'temp').write_text('42000' + ' ' * 60)
        self.assertEqual(self.uc('checkin'), {'ok': True})
        self.assertNotIn('temp', self.json_calls()[-1]['payload'])

    def test_device_counts_accept_large_numeric_counters(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        now = int(time.time())
        self.write_state({'results': [], 'reboot': None, 'resumes': [], 'devices': {'next': now - 1, 'mac': {
            'aa:bb:cc:dd:ee:01': {'rx': 1000, 'tx': 2000}}}})
        self.nlbw_counts.write_text(json.dumps({
            'aa:bb:cc:dd:ee:01': [2_000_000_000_001, 2_000_000_000_002]}))
        self.respond({'ok': True})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        self.assertEqual(self.json_calls()[-1]['payload']['devices'], [{
            'mac': 'aa:bb:cc:dd:ee:01', 'name': 'Laptop',
            'rx': 1_999_999_999_001, 'tx': 1_999_999_998_002}])

    def test_resume_failures_retry_beyond_a_day(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        now = int(time.time())
        self.write_state({'results': [], 'reboot': None, 'resumes': [
            {'at': now - 100000, 'action': 'resume', 'value': 'fail'},
            {'at': now - 100000, 'action': 'resume', 'value': 'missing'}]})
        self.respond({'ok': True})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        self.assertEqual(self.read_state()['resumes'], [{'at': now - 100000, 'action': 'resume', 'value': 'fail'}])

    def test_adguard_pause_requires_saved_resume(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        earlier = {'at': int(time.time()) + 600, 'action': 'protection', 'value': 'on'}
        self.write_state({'results': [], 'reboot': None, 'resumes': [earlier]})
        self.vstate.unlink()
        self.vstate.mkdir()
        self.respond({'ok': True, 'actions': [
            {'id': 1, 'type': 'adguard_pause', 'args': {'minutes': 15}}]})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        state = json.loads((self.conf / 'state.json').read_text())
        self.assertEqual(state['results'], [
            {'id': 1, 'ok': False, 'detail': 'AdGuard pause failed: storage'}])
        self.assertEqual(state['resumes'], [earlier])
        ubus = self.base / 'ubus.log'
        self.assertFalse(ubus.exists())

    def test_pause_extension_requires_saved_deadline(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        now = int(time.time())
        self.write_state({'resumes': [{'at': now + 600, 'action': 'protection', 'value': 'on'}]})
        # Block only the confirmation write, then let check-in save the action results.
        self.ubus.write_text('#!/bin/sh\nmkdir conf/state.json.new\necho \'{"ok":true}\'\n')
        self.wifi.write_text('#!/bin/sh\nrmdir conf/state.json.new\n')
        self.respond({'actions': [
            {'id': 1, 'type': 'adguard_pause', 'args': {'minutes': 30}},
            {'id': 2, 'type': 'wifi_restart'}]})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        state = self.read_state()
        self.assertEqual(state['results'][0], {
            'id': 1, 'ok': False, 'detail': 'AdGuard pause failed: storage'})
        self.assertGreaterEqual(state['resumes'][0]['at'], now + 1800)

    def test_rejected_pause_restores_previous_resumes(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        earlier = {'at': int(time.time()) + 600, 'action': 'resume', 'value': 'Pixel'}
        self.write_state({'resumes': [earlier]})
        self.ubus.write_text('#!/bin/sh\necho \'{"error":"duplicate"}\'\n')
        self.respond({'actions': [
            {'id': 1, 'type': 'adguard_pause', 'args': {'minutes': 5, 'client': 'Pixel'}},
            {'id': 2, 'type': 'adguard_pause', 'args': {'minutes': 15, 'client': 'Phone'}}]})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        state = self.read_state()
        self.assertEqual(state['resumes'], [earlier])
        self.assertEqual([r['ok'] for r in state['results']], [False, False])

    def test_uncertain_pause_keeps_earliest_recovery_for_each_target(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        self.respond({'actions': [
            {'id': 1, 'type': 'adguard_pause', 'args': {'minutes': 30}},
            {'id': 2, 'type': 'adguard_pause', 'args': {'minutes': 15, 'client': 'Pixel'}}]})
        for reply in ['exit 1', 'echo invalid', 'echo \'{"error":"response"}\'']:
            with self.subTest(reply=reply):
                self.ubus.write_text('#!/bin/sh\n' + reply + '\n')
                now = int(time.time())
                earlier = {'at': now + 600, 'action': 'protection', 'value': 'on'}
                self.write_state({'resumes': [earlier]})
                self.assertEqual(self.uc('checkin'), {'ok': True})
                state = self.read_state()
                self.assertEqual([r['ok'] for r in state['results']], [False, False])
                self.assertEqual(len(state['resumes']), 2)
                self.assertIn(earlier, state['resumes'])
                pixel, = [r for r in state['resumes'] if r['action'] == 'resume' and r['value'] == 'Pixel']
                self.assertLessEqual(now + 900, pixel['at'])
                self.assertLessEqual(pixel['at'], int(time.time()) + 900)

    def test_checkin_backup_action(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})

        def run(response=None, args=None):
            self.respond({'ok': True, 'id': 7, **(response or {}),
                'actions': [{'id': 1, 'type': 'backup', 'args': args or {}}]})
            before = len(self.calls())
            self.assertEqual(self.uc('checkin'), {'ok': True})
            st = self.read_state()
            result, = st['results']
            self.write_state({**st, 'results': []})
            return (result['ok'], result['detail'], [c['path'] for c in self.calls()[before:]])

        self.assertEqual(run(), (False, 'Set a backup passphrase on the router first', ['/v1/checkin']))
        self.assertEqual(self.uc('set_passphrase', passphrase='correct horse battery staple'), {'ok': True})
        self.assertEqual(run(), (True, 'Backup uploaded', ['/v1/checkin', '/v1/backups']))
        self.assertEqual((self.base / 'uploaded_backup').read_bytes()[:4], b'EWB1')
        self.assertEqual(run({'id': 0}), (False, 'Backup failed: invalid_response', ['/v1/checkin', '/v1/backups']))
        self.assertEqual(run(args={'x': 1}), (False, 'invalid arguments', ['/v1/checkin']))
        # Turned off while the check-in or the archive is under way: nothing is uploaded.
        for moment in ('checkin', 'archive'):
            marker = self.base / f'backups_off_{moment}'
            marker.write_text(str(self.conf / 'options.json'))
            self.assertEqual(run(), (False, 'Backups are turned off on this router', ['/v1/checkin']), moment)
            marker.unlink()
            self.assertTrue(self.uc('options', backups=True)['ok'])
        self.assertTrue(self.uc('options', backups=False)['ok'])
        self.assertEqual(run(), (False, 'Backups are turned off on this router', ['/v1/checkin']))
        self.assertTrue(self.uc('options', backups=True)['ok'])
        old = self.base / 'old-openssl'
        old.write_text('#!/bin/sh\nif [ "$1" = version ]; then echo "OpenSSL 1.1.1w 11 Sep 2023"; exit 0; fi\nexec '
                       + self.openssl + ' "$@"\n')
        old.chmod(0o700)
        self.synth(openssl_path=str(old))
        self.assertEqual(run(), (False, 'Backup failed: OpenSSL 3 is required', ['/v1/checkin']))
        self.synth(openssl_path=str(self.base / 'no-openssl'))
        self.assertEqual(run(), (False, 'Backup failed: openssl-util is not installed', ['/v1/checkin']))

    def test_checkin_skips_actions_when_disconnected_during_request(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        self.respond({'ok': True, 'actions': [
            {'id': 1, 'type': 'adguard_pause', 'args': {'minutes': 15}}]})
        (self.base / 'drop_config').write_text('1')
        self.assertEqual(self.uc('checkin'), {'ok': True, 'skipped': True})
        self.assertFalse((self.base / 'ubus.log').exists())
        self.assertFalse((self.conf / 'state.json').exists())

    def test_cron_start_failure_removes_cloud_jobs(self):
        self.cron.write_text('5 4 * * * /bin/other\n')
        for check, action in [('enabled', 'enable'), ('running', 'start')]:
            self.cron_init.write_text('#!/bin/sh\necho "$@" >> ' + str(self.base / 'cron.log')
                + f'\n[ "$1" = {check} ] && exit 1\n[ "$1" = {action} ] && exit 1\nexit 0\n')
            self.cron_init.chmod(0o700)
            self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'error': 'cron'})
            self.assertEqual(self.cron.read_text().splitlines(), ['5 4 * * * /bin/other'])

    def test_checkin_state_split_and_failed_devices(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        self.respond({'ok': True})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        self.assertTrue(self.vstate.exists())
        self.assertFalse((self.conf / 'state.json').exists())

        now = int(time.time())
        self.write_state({'results': [], 'reboot': None, 'resumes': [], 'wan': {'up': True},
            'rates': {'dev': 'eth0', 'at': now - 60, 'rx': 100000, 'tx': 50000},
            'cpu': None,
            'devices': {'next': now - 1, 'mac': {
                'aa:bb:cc:dd:ee:01': {'rx': 1000, 'tx': 2000},
                'aa:bb:cc:dd:ee:02': {'rx': 500, 'tx': 600}}}})
        durable = self.conf / 'state.json'
        mtime = durable.stat().st_mtime_ns
        devices = self.read_state()['devices']
        self.dev_write(160000, 65000)
        self.nlbw_counts.write_text(json.dumps({
            'aa:bb:cc:dd:ee:01': [2000, 2500], 'aa:bb:cc:dd:ee:02': [2500, 600]}))
        self.respond({'ok': True}, 500)
        self.assertEqual(self.uc('checkin'), {'error': 'http'})
        self.assertEqual(self.read_state()['devices'], devices)
        self.assertEqual(durable.stat().st_mtime_ns, mtime)

        self.respond({'ok': True})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        self.assertEqual(durable.stat().st_mtime_ns, mtime)
        self.assertIn(self.read_state()['devices']['next'], {now + 300, now + 301, now + 302})

    def test_legacy_state_file_drops_volatile_keys(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        now = int(time.time())
        path = self.conf / 'state.json'
        path.write_text(json.dumps({'results': [], 'reboot': None, 'resumes': [],
            'wan': {'up': False, 'down_since': now - 900},
            'rates': {'dev': 'eth0', 'at': now - 60, 'rx': 1, 'tx': 2},
            'cpu': {'total': 10, 'idle': 5}, 'devices': {'next': now - 1, 'mac': {}}}))
        path.chmod(0o600)
        self.assertFalse(self.vstate.exists())
        self.respond({'ok': True})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        self.assertEqual(set(json.loads(path.read_text())), {'results', 'reboot', 'resumes'})
        self.assertEqual(set(json.loads(self.vstate.read_text())), {'wan', 'rates', 'cpu', 'devices'})

    def test_resume_rules_and_disconnect(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        self.respond({'ok': True, 'actions': [
            {'id': 1, 'type': 'adguard_pause', 'args': {'minutes': 15, 'client': 'Pixel'}},
            {'id': 2, 'type': 'adguard_pause', 'args': {'minutes': 30, 'client': 'Pixel'}}]})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        resumes = [r for r in self.read_state()['resumes'] if r['action'] == 'resume']
        self.assertEqual(len(resumes), 1)
        self.assertEqual(resumes[0]['value'], 'Pixel')
        self.assertGreater(resumes[0]['at'], int(time.time()) + 1500)

        now = int(time.time())
        st = self.read_state()
        st['resumes'] = [
            {'at': now - 1, 'action': 'resume', 'value': 'missing'},
            {'at': now - 1, 'action': 'protection', 'value': 'unsupported'},
            {'at': now - 1, 'action': 'resume', 'value': 'Pixel'}]
        self.write_state(st)
        self.respond({'ok': True})
        self.assertEqual(self.uc('checkin'), {'ok': True})
        self.assertEqual(self.read_state()['resumes'], [])

        st = self.read_state()
        st['resumes'] = [
            {'at': now - 1, 'action': 'resume', 'value': 'Pixel'},
            {'at': now - 1, 'action': 'resume', 'value': 'fail'}]
        self.write_state(st)
        log = self.base / 'ubus.log'
        before = len(log.read_text().splitlines()) if log.exists() else 0
        self.assertEqual(self.uc('disconnect'), {'ok': True, 'resume_failures': ['resume fail: nope']})
        calls = [json.loads(l) for l in log.read_text().splitlines()[before:]]
        prot = [json.loads(c[2]) for c in calls if c[0] == 'easywrt.protection']
        self.assertIn({'user': '', 'password': '', 'action': 'resume', 'value': 'Pixel'}, prot)
        self.assertIn({'user': '', 'password': '', 'action': 'resume', 'value': 'fail'}, prot)
        for name in ['state.json', 'options.json', 'pair.json', 'passphrase']:
            self.assertFalse((self.conf / name).exists())
        self.assertFalse(self.vstate.exists())

    def test_backups_format_tamper_restore(self):
        self.assertEqual(self.uc('connect', provider='easywrt', token=self.token), {'ok': True})
        self.assertEqual(self.uc('status')['passphrase'], False)
        self.assertEqual(self.uc('backup_now'), {'error': 'no_passphrase'})
        self.assertEqual(self.uc('set_passphrase', passphrase='short'), {'error': 'invalid_passphrase'})
        self.assertEqual(self.uc('set_passphrase', passphrase='line1\nline2'), {'error': 'invalid_passphrase'})
        passphrase = 'correct horse battery staple'
        self.assertEqual(self.uc('set_passphrase', passphrase=passphrase), {'ok': True})
        pass_file = self.conf / 'passphrase'
        self.assertEqual(pass_file.stat().st_mode & 0o777, 0o600)
        self.assertEqual(pass_file.read_text(), passphrase + '\n')

        self.respond({'id': 7})
        self.assertEqual(self.uc('backup_now'), {'ok': True, 'id': 7})
        call = self.calls()[-1]
        self.assertEqual(call['method'], 'PUT')
        self.assertEqual(call['path'], '/v1/backups')
        self.assertEqual(call['max_time'], '20')
        self.assertEqual(call['mime'], 'application/octet-stream')
        raw = (self.base / 'uploaded_backup').read_bytes()
        self.assertEqual(base64.b64decode(call['body']), raw)
        self.assertEqual(raw[:4], b'EWB1')
        salt, iv, ct, mac = raw[4:20], raw[20:36], raw[36:-32], raw[-32:]
        self.assertEqual(len(salt), 16)
        self.assertEqual(len(iv), 16)
        self.assertEqual(len(ct) % 16, 0)
        self.assertEqual(len(mac), 32)
        kdf = subprocess.check_output([self.openssl, 'kdf', '-keylen', '64',
            '-kdfopt', 'digest:SHA256', '-kdfopt', 'pass:' + passphrase,
            '-kdfopt', 'hexsalt:' + salt.hex(), '-kdfopt', 'iter:200000', 'PBKDF2']).decode()
        hexkey = re.sub(r'[^0-9a-fA-F]', '', kdf)
        self.assertEqual(len(hexkey), 128)
        keys = bytes.fromhex(hexkey)
        expected_mac = subprocess.check_output([self.openssl, 'dgst', '-sha256', '-mac', 'HMAC',
            '-macopt', 'hexkey:' + keys[32:].hex(), '-binary'], input=raw[:-32])
        self.assertEqual(mac, expected_mac)
        dec = subprocess.run([self.openssl, 'enc', '-d', '-aes-256-cbc', '-K', keys[:32].hex(),
            '-iv', iv.hex(), '-nosalt'], input=ct, capture_output=True)
        self.assertEqual(dec.returncode, 0)
        with tarfile.open(fileobj=io.BytesIO(dec.stdout), mode='r:gz') as tf:
            names = [n[2:] if n.startswith('./') else n for n in tf.getnames()]
        self.assertTrue(any(n.startswith('etc/config/') for n in names))
        self.assertFalse(any('easywrt-cloud' in n for n in names))

        self.respond([{'id': 7, 'at': 1700000000, 'size': len(raw)}])
        self.assertEqual(self.uc('backups'), {'ok': True, 'available': True, 'reason': None,
            'backups': [{'id': 7, 'at': 1700000000, 'size': len(raw)}]})

        (self.base / 'backup_bytes').write_bytes(raw)
        self.respond({'ok': True})
        self.assertEqual(self.uc('restore', id=7), {'ok': True, 'reboot': True})
        self.assertEqual(self.calls()[-1]['max_time'], '40')
        restored = (self.base / 'restored').read_bytes()
        with tarfile.open(fileobj=io.BytesIO(restored), mode='r:gz') as tf:
            restored_names = [n[2:] if n.startswith('./') else n for n in tf.getnames()]
        self.assertIn('etc/config/test', restored_names)
        self.assertFalse(any('easywrt-cloud' in n for n in restored_names))
        self.assertTrue((self.base / 'wifi.log').exists() is False)
        self.assertTrue(self.wait_reboot())

        (self.base / 'rebooted').unlink()
        (self.base / 'restored').unlink()
        tampered = raw[:-1] + bytes([raw[-1] ^ 1])
        (self.base / 'backup_bytes').write_bytes(tampered)
        self.assertEqual(self.uc('restore', id=7), {'error': 'invalid_mac'})
        self.assertFalse((self.base / 'restored').exists())
        (self.base / 'backup_bytes').write_bytes(b'EWB2' + raw[4:])
        self.assertEqual(self.uc('restore', id=7), {'error': 'invalid_backup'})
        self.assertFalse((self.base / 'restored').exists())
        self.assertEqual(self.uc('restore', id=0), {'error': 'invalid_id'})

        old = self.base / 'old-openssl'
        old.write_text('#!/bin/sh\nif [ "$1" = version ]; then echo "OpenSSL 1.1.1w 11 Sep 2023"; exit 0; fi\nexec '
                       + self.openssl + ' "$@"\n')
        old.chmod(0o700)
        self.synth(openssl_path=str(old))
        self.respond([])
        self.assertFalse(self.uc('status')['backup_available'])
        self.assertEqual(self.uc('status')['backup_reason'], 'old')
        self.assertEqual(self.uc('backups')['reason'], 'old')
        self.assertEqual(self.uc('backup_now'), {'error': 'unavailable'})
        self.assertEqual(self.uc('restore', id=7), {'error': 'unavailable'})
        self.synth(openssl_path=str(self.base / 'no-openssl'))
        self.assertFalse(self.uc('status')['backup_available'])
        self.assertEqual(self.uc('status')['backup_reason'], 'missing')
        self.assertEqual(self.uc('backups')['reason'], 'missing')
        self.assertEqual(self.uc('backup_now'), {'error': 'unavailable'})


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class CloudThroughputSyncTest(unittest.TestCase):
    """1D throughput sync: WAN priority and rotation, hourly clamp, 404 backoff, cache fetch and prune."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = self.base = Path(self.tmp.name)
        self.token = secrets.token_hex(32)
        conf = base / 'conf'
        conf.mkdir(mode=0o700)
        (conf / 'config.json').write_text(json.dumps(dict(
            provider='cloudflare', origin='https://w.a.workers.dev', token=self.token,
            interval=60, throughput=True)))
        (conf / 'config.json').chmod(0o600)

        (base / 'curl').write_text('''#!/usr/bin/env python3
import json, sys, urllib.parse
from pathlib import Path
a = sys.argv[1:]
url = a[-1]
out = a[a.index('-o') + 1]
if '-X' in a:
    body_path = a[a.index('--data-binary') + 1][1:]
    with open('puts', 'a') as f:
        f.write(Path(body_path).read_text() + '\\n')
    with open('calls', 'a') as f:
        f.write('PUT ' + url + '\\n')
    resp = Path('put_response').read_text() if Path('put_response').exists() else '{"ok":true}'
    code = Path('put_code').read_text().strip() if Path('put_code').exists() else '200'
else:
    with open('calls', 'a') as f:
        f.write('GET ' + url + '\\n')
    dev = urllib.parse.parse_qs(urllib.parse.urlparse(url).query).get('dev', [''])[0]
    data = json.loads(Path('get.json').read_text()) if Path('get.json').exists() else {}
    if isinstance(data, dict) and 'dev' not in data and dev:
        data['dev'] = dev
    resp = json.dumps(data)
    code = Path('get_code').read_text().strip() if Path('get_code').exists() else '200'
Path(out).write_text(resp)
print(code, end='')
''')
        (base / 'rrdtool').write_text('''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
a = sys.argv[1:]
with open('rrdtool.log', 'a') as f:
    f.write(json.dumps(a) + '\\n')
if a and a[0] == 'fetch':
    now = int(os.environ['EW_NOW'])
    dev = Path(a[1]).parent.name[len('interface-'):]
    cfg = json.loads(Path('rrd.json').read_text()).get(dev, {})
    since = a[a.index('-s') + 1]
    print('                              if_octets')
    if since.startswith('-'):
        off = cfg.get('oldest_offset')
        if off is None:
            print(f'{now - 86400}: nan nan')
        else:
            print(f'{now - 86400}: nan nan')
            print(f'{now + off}: 1.0e+00 2.0e+00')
    else:
        since_i = int(since)
        for row in cfg.get('rows', []):
            ts = now + row[0]
            if ts < since_i or ts > now - 300:
                continue
            print(f'{ts}: {row[1]} {row[2]}')
''')
        (base / 'ubus').write_text('''#!/usr/bin/env python3
import json, sys
from pathlib import Path
with open('ubus.log', 'a') as f:
    f.write(json.dumps(sys.argv[1:]) + '\\n')
if sys.argv[1:4] == ['call', 'network.interface', 'dump']:
    print(Path('ubus.json').read_text())
''')
        for f in (base / 'curl', base / 'rrdtool', base / 'ubus'):
            f.chmod(0o755)

        (base / 'cortex').mkdir()
        (base / 'cortex' / 'common.uc').write_text((ROOT / 'overlay/usr/share/ucode/cortex/common.uc').read_text())
        (base / 'cortex' / 'update.uc').write_text((ROOT / 'overlay/usr/share/ucode/cortex/update.uc').read_text())
        module = (ROOT / 'overlay/usr/share/ucode/cortex/cloud.uc').read_text()
        (base / 'cloud.uc').write_text(module.replace('/usr/bin/curl', str(base / 'curl'))
            .replace('/usr/bin/rrdtool', str(base / 'rrdtool'))
            .replace('/bin/ubus', str(base / 'ubus'))
            .replace('/tmp/rrd', str(base / 'rrd'))
            .replace('/etc/easywrt-cloud', str(base / 'conf'))
            .replace('/tmp/easywrt-cloud-', str(base / 'ram-'))
            .replace('/proc/sys/kernel/random/uuid', str(base / 'id'))
            .replace('st.uid == 0', f'st.uid == {os.getuid()}')
            .replace('st.uid != 0', f'st.uid != {os.getuid()}'))
        self.env = dict(os.environ, EW=str(base), PATH=f'/usr/bin:/bin')

    def tearDown(self):
        self.tmp.cleanup()

    def add_rrd(self, dev):
        d = self.base / 'rrd' / 'host' / f'interface-{dev}'
        d.mkdir(parents=True, exist_ok=True)
        (d / 'if_octets.rrd').write_bytes(b'x')

    def set_rrd(self, mapping):
        (self.base / 'rrd.json').write_text(json.dumps(mapping))

    def set_ubus(self, interfaces):
        (self.base / 'ubus.json').write_text(json.dumps({'interface': interfaces}))

    def wan_iface(self, name, l3_device, target='0.0.0.0'):
        return dict(interface=name, up=True, l3_device=l3_device, device='eth9',
                    route=[dict(target=target, mask=0)])

    def write_state(self, st):
        (self.base / 'ram-throughput.json').write_text(json.dumps(st))

    def sync(self, now):
        (self.base / 'id').write_text(str(uuid.uuid4()))
        env = dict(self.env, EW_NOW=str(now))
        out = subprocess.check_output([BUILDS[0], '-L', str(BUILDS[0].parent / '*.so'),
            '-L', str(self.base / '*.uc'), '-e',
            f'import {{ throughput_sync }} from "cloud"; print(throughput_sync({now}));'],
            cwd=self.base, env=env, timeout=10)
        self.assertNotIn(self.token, out.decode())
        return json.loads(out)

    def puts(self, clear=True):
        f = self.base / 'puts'
        rows = [json.loads(line) for line in f.read_text().splitlines()] if f.exists() else []
        if clear:
            f.unlink(missing_ok=True)
        return rows

    def calls(self, clear=False):
        f = self.base / 'calls'
        rows = f.read_text().splitlines() if f.exists() else []
        if clear:
            f.unlink(missing_ok=True)
        return rows

    def test_active_wan_is_first_and_interfaces_rotate(self):
        now = 1800000000
        devs = ['pppoe-wan'] + [f'eth{i}' for i in range(7)]
        for dev in devs:
            self.add_rrd(dev)
        self.set_rrd({dev: dict(oldest_offset=-86400,
                                rows=[[-3600, 10.5, 20.0], [-3300, 1, 2]])
                      for dev in devs})
        self.set_ubus([
            self.wan_iface('wan', 'pppoe-wan'),
            dict(interface='lan', up=True, l3_device='br-lan', device='br-lan',
                 route=[dict(target='192.168.1.0', mask=24)]),
        ])

        self.assertEqual(self.sync(now), {'ok': True, 'uploaded': 4})
        self.assertEqual([p['dev'] for p in self.puts()],
                         ['pppoe-wan', 'eth0', 'eth1', 'eth2'])

        self.assertEqual(self.sync(now + 3600), {'ok': True, 'uploaded': 4})
        self.assertEqual([p['dev'] for p in self.puts()],
                         ['pppoe-wan', 'eth3', 'eth4', 'eth5'])

        self.assertEqual(self.sync(now + 7200), {'ok': True, 'uploaded': 4})
        self.assertEqual([p['dev'] for p in self.puts()],
                         ['pppoe-wan', 'eth6', 'eth0', 'eth1'])

        ubus_calls = [json.loads(line) for line in (self.base / 'ubus.log').read_text().splitlines()]
        self.assertEqual(len(ubus_calls), 3)
        for call in ubus_calls:
            self.assertEqual(call, ['call', 'network.interface', 'dump'])

    def test_old_device_fetch_is_clamped_to_65_minutes(self):
        now = 1800000000
        self.add_rrd('wan')
        self.set_rrd({'wan': dict(oldest_offset=-86400, rows=[[-1800, 1, 2]])})
        self.set_ubus([self.wan_iface('wan', 'wan')])
        self.write_state(dict(last_upload=now - 3600, next_try=0,
                              devs={'wan': now - 9000}, cursor=0, upgrade_needed=False))

        self.assertEqual(self.sync(now), {'ok': True, 'uploaded': 1})
        fetches = [json.loads(line) for line in (self.base / 'rrdtool.log').read_text().splitlines()
                   if json.loads(line)[0] == 'fetch']
        since_values = [a[a.index('-s') + 1] for a in fetches]
        self.assertIn(str(now - 3900), since_values)
        self.assertNotIn(str(now - 9300), since_values)

    def test_404_breaks_first_interface_and_sets_one_hour_backoff(self):
        now = 1800000000
        devs = ['wan', 'eth0', 'eth1', 'eth2', 'eth3']
        for dev in devs:
            self.add_rrd(dev)
        self.set_rrd({dev: dict(oldest_offset=-86400, rows=[[-1800, 1, 2]]) for dev in devs})
        self.set_ubus([self.wan_iface('wan', 'wan')])
        (self.base / 'put_code').write_text('404')
        (self.base / 'put_response').write_text('{"error":"not_found"}')

        self.assertEqual(self.sync(now), {'ok': True, 'uploaded': 0, 'upgrade_needed': True})
        puts = self.puts()
        self.assertEqual(len(puts), 1)
        self.assertEqual(puts[0]['dev'], 'wan')
        state = json.loads((self.base / 'ram-throughput.json').read_text())
        self.assertTrue(state['upgrade_needed'])
        self.assertEqual(state['next_try'], now + 3600)
        self.assertEqual([c.split()[0] for c in self.calls()], ['PUT'])

    def test_cache_fetches_short_rrd_and_prunes_full_and_stale_entries(self):
        now = 1800000000
        for dev in ('wan', 'eth8', 'eth9'):
            self.add_rrd(dev)
        self.set_rrd({
            'wan': dict(oldest_offset=-80000, rows=[]),
            'eth8': dict(oldest_offset=-86400, rows=[]),
            'eth9': dict(oldest_offset=-80000, rows=[]),
        })
        self.set_ubus([self.wan_iface('wan', 'wan')])
        (self.base / 'ram-throughput-cache.json').write_text(json.dumps({
            'updated': now - 1000,
            'devs': {
                'wan': {'fetched': now - 1000, 'rows': [[now - 90000, 1, 2]]},
                'eth8': {'fetched': now - 1000, 'rows': [[now - 1000, 1, 2]]},
                'eth9': {'fetched': now - 1000,
                         'rows': [[now - 90000, 5, 6], [now - 1000, 7, 8]]},
                'gone': {'fetched': now - 1000, 'rows': [[now - 1000, 9, 10]]},
            },
        }))
        self.write_state(dict(last_upload=now, next_try=0, devs={}, cursor=0,
                              upgrade_needed=False))
        fetched_rows = [[now - 7200, 10.5, 20.0], [now - 3600, 1, 2]]
        (self.base / 'get.json').write_text(json.dumps({'rows': fetched_rows}))

        self.assertEqual(self.sync(now), {'ok': True, 'uploaded': 0})
        gets = [c for c in self.calls() if c.startswith('GET ')]
        self.assertEqual(len(gets), 1)
        self.assertIn('dev=wan', gets[0])
        cache = json.loads((self.base / 'ram-throughput-cache.json').read_text())
        self.assertEqual(cache['updated'], now)
        self.assertEqual(set(cache['devs']), {'wan', 'eth9'})
        self.assertEqual(cache['devs']['wan']['rows'], fetched_rows)
        self.assertEqual(cache['devs']['eth9']['rows'], [[now - 1000, 7, 8]])

        # Once the local RRD covers 24h, the cached device is pruned and no fetch runs.
        now2 = now + 400
        self.set_rrd({
            'wan': dict(oldest_offset=-86400, rows=[]),
            'eth8': dict(oldest_offset=-86400, rows=[]),
            'eth9': dict(oldest_offset=-86400, rows=[]),
        })
        self.calls(clear=True)
        self.assertEqual(self.sync(now2), {'ok': True, 'uploaded': 0})
        self.assertFalse([c for c in self.calls() if c.startswith('GET ')])
        cache = json.loads((self.base / 'ram-throughput-cache.json').read_text())
        self.assertEqual(cache['updated'], now2)
        self.assertEqual(cache['devs'], {})

    def test_503_old_table_backs_off_and_clock_unset_skips_work(self):
        now = 1800000000
        self.add_rrd('wan')
        self.set_rrd({'wan': dict(oldest_offset=-86400, rows=[[-1800, 1, 2]])})
        self.set_ubus([self.wan_iface('wan', 'wan')])
        (self.base / 'put_code').write_text('503')
        self.assertEqual(self.sync(now), {'ok': True, 'uploaded': 0, 'upgrade_needed': True})
        state = json.loads((self.base / 'ram-throughput.json').read_text())
        self.assertTrue(state['upgrade_needed'])
        self.assertEqual(state['next_try'], now + 3600)
        self.assertEqual([c.split()[0] for c in self.calls()], ['PUT'])

        (self.base / 'calls').unlink()
        (self.base / 'ubus.log').unlink(missing_ok=True)
        self.assertEqual(self.sync(1000), {'ok': True, 'skipped': 'clock'})
        self.assertFalse((self.base / 'calls').exists())
        self.assertFalse((self.base / 'ubus.log').exists())

    def test_off_and_busy_lock_do_no_network_work(self):
        import fcntl
        now = 1800000000
        self.add_rrd('wan')
        self.set_rrd({'wan': dict(oldest_offset=-86400, rows=[[-1800, 1, 2]])})
        self.set_ubus([self.wan_iface('wan', 'wan')])
        cfg = self.base / 'conf/config.json'
        cfg.write_text(json.dumps(dict(provider='cloudflare', origin='https://w.a.workers.dev',
            token=self.token, interval=60, throughput=False)))
        cfg.chmod(0o600)
        self.assertEqual(self.sync(now), {'idle': True})
        self.assertFalse((self.base / 'calls').exists())
        cfg.write_text(json.dumps(dict(provider='turso', url='https://my-db.turso.io',
            token='aaa.bbb.ccc', interval=60, throughput=True)))
        cfg.chmod(0o600)
        self.assertEqual(self.sync(now), {'idle': True})
        self.assertFalse((self.base / 'calls').exists())
        cfg.write_text(json.dumps(dict(provider='cloudflare', origin='https://w.a.workers.dev',
            token=self.token, interval=60, throughput=True)))
        cfg.chmod(0o600)
        with open(self.base / 'ram-history.lock', 'w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.sync(now), {'error': 'busy'})
        self.assertFalse((self.base / 'calls').exists())

    def test_disconnect_removes_local_state_and_cache(self):
        state = self.base / 'ram-throughput.json'
        cache = self.base / 'ram-throughput-cache.json'
        state.write_text('{}')
        cache.write_text('{}')
        out = subprocess.check_output([BUILDS[0], '-L', str(BUILDS[0].parent / '*.so'),
            '-L', str(self.base / '*.uc'), '-e',
            'import { cloud } from "cloud"; print(cloud("disconnect"));'],
            cwd=self.base, env=self.env, text=True, timeout=10)
        self.assertEqual(json.loads(out), {'ok': True})
        self.assertFalse(state.exists())
        self.assertFalse(cache.exists())
