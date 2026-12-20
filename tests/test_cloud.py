import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
BUILDS = sorted(ROOT.glob('.work/ctest*/ucode'))


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class CloudTest(unittest.TestCase):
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
                (base / 'cloud.uc').write_text(module.replace('/usr/bin/curl', str(curl))
                    .replace('/etc/easywrt-cloud', str(conf.parent))
                    .replace('/tmp/easywrt-cloud-', str(base / 'ram-'))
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

                self.assertEqual(run('status'), dict(configured=False, origin='', curl=False))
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
                self.assertEqual(run('status'), dict(configured=True, origin=origin, curl=True))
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
                self.assertEqual(json.loads(conf.read_text()), creds)
                self.assertEqual(run('disconnect'), {'ok': True})
                self.assertFalse(conf.exists())
                self.assertIn('error', run('history', days=7))

                # Exercise the actual storage state machine and RAM outbox with the
                # same fake curl. No router, resolver or Cloudflare is contacted.
                import time
                modules = base/'cortex'
                modules.mkdir()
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
                counts = dict(since=now-360, ts=now, domains={'example.org':3}, dropped=0, position=789,
                              guard={'blocked':1}, client='sensitive')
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
                self.assertFalse(store('sync')['ok'])
                self.assertTrue(store('cloudStatus')['lastError'])
                self.assertTrue(store('seal')['ok'])
                counts.update(since=now, domains={'next.example':1})
                state.write_text(json.dumps(counts))
                code.write_text('200')
                self.assertTrue(store('sync')['pending'])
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
                self.assertTrue(store('sync')['pending'])
                self.assertNotIn('next.example', (base/'received').read_text())
                self.assertTrue(store('sync')['ok'])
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
