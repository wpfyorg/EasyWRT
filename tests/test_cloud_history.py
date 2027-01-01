"""Encrypted cloud history: real cloud.uc + EWB1 crypto against a local fake server."""
import fcntl
import hashlib
import http.server
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
BUILDS = sorted(ROOT.glob('.work/ctest*/ucode'))
OPENSSL = Path('/opt/homebrew/bin/openssl')
if not OPENSSL.exists():
    OPENSSL = Path('/usr/bin/openssl')


class Store:
    def __init__(self, token):
        self.token = token
        self.lock = threading.Lock()
        self.enabled = False
        self.days = 30
        self.epoch = 0
        self.keep_days = 90
        self.pieces = {}
        self.shas = {}
        self.requests = []
        self.unavailable = False
        self.expire_once = False

    def meta(self):
        pieces = []
        for (kind, day), body in sorted(self.pieces.items()):
            pieces.append({'kind': kind, 'day': day, 'size': len(body),
                           'sha256': self.shas.get((kind, day), hashlib.sha256(body).hexdigest())})
        return {'enabled': self.enabled, 'epoch': self.epoch, 'days': self.days,
                'keepDays': self.keep_days, 'used': sum(len(x) for x in self.pieces.values()),
                'max': 24 * 1024 * 1024, 'pieces': pieces}


def make_handler(store):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def send_json(self, status, body):
            raw = json.dumps(body).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def read_body(self):
            n = int(self.headers.get('Content-Length') or 0)
            return self.rfile.read(n) if n else b''

        def handle_one(self, method):
            path = self.path.split('?')[0]
            body = self.read_body()
            auth = self.headers.get('Authorization')
            with store.lock:
                store.requests.append({'method': method, 'path': path,
                                       'epoch': self.headers.get('X-History-Epoch')})
                if store.unavailable and path.startswith('/v1/history-store'):
                    return self.send_json(404, {'ok': False})
                if auth != 'Bearer ' + store.token:
                    return self.send_json(401, {'ok': False})
                if method == 'GET' and path == '/v1/history-store':
                    return self.send_json(200, store.meta())
                if method == 'POST' and path == '/v1/history-store/settings':
                    data = json.loads(body or b'{}')
                    if 'enabled' in data:
                        store.enabled = data['enabled']
                    if 'days' in data:
                        store.days = data['days']
                    return self.send_json(200, {'ok': True, 'enabled': store.enabled,
                                                'days': store.days, 'epoch': store.epoch})
                if method == 'POST' and path == '/v1/history-store/clear':
                    data = json.loads(body or b'{}')
                    if data.get('epoch', -1) < store.epoch:
                        return self.send_json(409, {'ok': False, 'epoch': store.epoch})
                    store.pieces = {}
                    store.shas = {}
                    store.epoch = max(store.epoch, data['epoch']) + 1
                    return self.send_json(200, {'ok': True, 'epoch': store.epoch})
                if method == 'DELETE' and path == '/v1/history-store':
                    store.pieces = {}
                    store.shas = {}
                    store.enabled = False
                    store.epoch += 1
                    return self.send_json(200, {'ok': True})
                if path.startswith('/v1/history-store/'):
                    _, _, _, kind, day = path.split('/')
                    key = (kind, day)
                    if method == 'PUT':
                        if store.expire_once:
                            store.expire_once = False
                            return self.send_json(409, {'ok': False, 'code': 'history_day_expired',
                                                        'keepDays': store.keep_days})
                        try:
                            epoch = int(self.headers.get('X-History-Epoch', ''))
                        except ValueError:
                            return self.send_json(400, {'ok': False})
                        if self.headers.get('X-History-Days') not in ('7', '30', '90'):
                            return self.send_json(400, {'ok': False})
                        if not store.enabled:
                            return self.send_json(409, {'ok': False})
                        if epoch < store.epoch:
                            return self.send_json(409, {'ok': False, 'epoch': store.epoch})
                        if len(body) > 2 * 1024 * 1024:
                            return self.send_json(413, {'ok': False})
                        store.pieces[key] = body
                        sha = hashlib.sha256(body).hexdigest()
                        store.shas[key] = sha
                        return self.send_json(200, {'ok': True, 'size': len(body), 'sha256': sha})
                    if method == 'GET':
                        if key not in store.pieces:
                            return self.send_json(404, {'ok': False})
                        raw = store.pieces[key]
                        self.send_response(200)
                        self.send_header('Content-Type', 'application/octet-stream')
                        self.send_header('Content-Length', str(len(raw)))
                        self.end_headers()
                        self.wfile.write(raw)
                        return
                return self.send_json(404, {'ok': False})

        def do_GET(self):
            self.handle_one('GET')

        def do_PUT(self):
            self.handle_one('PUT')

        def do_POST(self):
            self.handle_one('POST')

        def do_DELETE(self):
            self.handle_one('DELETE')
    return Handler


CURL = r'''#!/usr/bin/env python3
import sys, http.client, pathlib, traceback
sys.excepthook = lambda t, v, tb: pathlib.Path(__file__).with_name('curlerr').write_text(''.join(traceback.format_exception(t, v, tb)))
a = sys.argv[1:]
pathlib.Path(__file__).with_name('curlargs').open('a').write(' '.join(a) + '\n')
if pathlib.Path(__file__).with_name('down').exists():
    sys.exit(7)
cfg = pathlib.Path(a[a.index('--config') + 1]).read_text()
auth = cfg.split('Authorization: ', 1)[1].split('"', 1)[0]
method = a[a.index('-X') + 1] if '-X' in a else 'GET'
headers = {'Authorization': auth}
for i, x in enumerate(a):
    if x == '-H':
        k, v = a[i + 1].split(': ', 1)
        headers[k] = v
data = None
if '--data-binary' in a:
    spec = a[a.index('--data-binary') + 1]
    data = pathlib.Path(spec[1:]).read_bytes() if spec.startswith('@') else spec.encode()
url = a[-1]
hp = url.split('/')[2]
try:
    conn = http.client.HTTPConnection(hp.split(':')[0], int(hp.split(':')[1]), timeout=10)
    conn.request(method, '/' + '/'.join(url.split('/')[3:]), body=data, headers=headers)
    r = conn.getresponse()
    body = r.read()
    pathlib.Path(a[a.index('-o') + 1]).write_bytes(body)
    print(r.status, end='')
except Exception:
    import traceback
    pathlib.Path(__file__).with_name('curlerr').write_text(traceback.format_exc())
    raise
'''


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class CloudHistoryTest(unittest.TestCase):
    def test_history_store_end_to_end(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                token = secrets.token_hex(32)
                passphrase = 'correct-horse-' + secrets.token_hex(6)
                store = Store(token)
                httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), make_handler(store))
                thread = threading.Thread(target=httpd.serve_forever, daemon=True)
                thread.start()
                origin = f'http://127.0.0.1:{httpd.server_port}'
                try:
                    self.run_flow(base, binary, store, origin, token, passphrase)
                finally:
                    httpd.shutdown()
                    httpd.server_close()

    def run_flow(self, base, binary, store, origin, token, passphrase):
        etc = base / 'etc'
        etc.mkdir(mode=0o700)
        cortex = base / 'cortex'
        cortex.mkdir()
        curl = base / 'curl'
        curl.write_text(CURL)
        curl.chmod(0o700)
        common = (ROOT / 'overlay/usr/share/ucode/cortex/common.uc').read_text()
        update = (ROOT / 'overlay/usr/share/ucode/cortex/update.uc').read_text()
        (cortex / 'common.uc').write_text(common)
        (cortex / 'update.uc').write_text(update)
        cloud = (ROOT / 'overlay/usr/share/ucode/cortex/cloud.uc').read_text()
        for old, new in [
            ("const DIR = '/etc/easywrt-cloud';", f"const DIR = '{etc}';"),
            ("const CURL = '/usr/bin/curl';", f"const CURL = '{curl}';"),
            ("const EASY_ORIGIN = 'https://' + 'easywrt.bricksgenius.com';", f"const EASY_ORIGIN = '{origin}';"),
            ("const OPENSSL = '/usr/bin/openssl';", f"const OPENSSL = '{OPENSSL}';"),
            ("const VSTATE = '/tmp/easywrt-cloud.state.json';", f"const VSTATE = '{base / 'vstate.json'}';"),
            ("const HISTORY_LOCK = '/tmp/easywrt-cloud-history.lock';", f"const HISTORY_LOCK = '{base / 'lock'}';"),
            ("const HISTORY_JOB = '/tmp/easywrt-cloud-history-job.json';", f"const HISTORY_JOB = '{base / 'job.json'}';"),
            ('/tmp/easywrt-cloud-', str(base / 'ram-')),
            ('/proc/sys/kernel/random/uuid', str(base / 'id')),
            ('st.uid == 0', f'st.uid == {os.getuid()}'),
            ('st.uid != 0', f'st.uid != {os.getuid()}'),
        ]:
            cloud = cloud.replace(old, new)
        old_uuid = "function random_uuid() {\n\tlet id = trim(fs.readfile('" + str(base / 'id') + "') || '');\n\treturn match(id, /^[0-9a-f-]{36}$/) ? id : null;\n}"
        new_uuid = ("function random_uuid() {\n\tlet f = '" + str(base / 'counter') + "';\n\tlet n = 0;\n"
                    "\ttry { n = int(trim(fs.readfile(f) || '0')); } catch (e) {}\n\tn++;\n"
                    "\ttry { fs.writefile(f, '' + n); } catch (e) {}\n"
                    "\treturn sprintf('12345678-1234-1234-1234-%012d', n);\n}")
        self.assertIn(old_uuid, cloud)
        cloud = cloud.replace(old_uuid, new_uuid)
        (base / 'cloud.uc').write_text(cloud)
        def set_openssl(path):
            (base / 'cloud.uc').write_text(cloud.replace(f"const OPENSSL = '{OPENSSL}';", f"const OPENSSL = '{path}';"))
        hs = (ROOT / 'overlay/usr/share/ucode/cortex/historystore.uc').read_text()
        hs = hs.replace("const DIR = '/etc/easywrt-cloud';", f"const DIR = '{etc}';")
        hs = hs.replace('st.uid != 0', f'st.uid != {os.getuid()}').replace('st.uid == 0', f'st.uid == {os.getuid()}')
        (cortex / 'historystore.uc').write_text(hs)
        datafile = base / 'data.json'
        (cortex / 'analyticsstore.uc').write_text(f'''
import * as fs from 'fs';
const F = '{datafile}';
export function clockOk() {{
  try {{ let c = json(fs.readfile('{base}/clock.json')); if (c && c.ok === false) return false; }} catch (e) {{}}
  return true;
}}
export function read(kind) {{
  try {{ let d = json(fs.readfile(F)); return d ? d[kind] : null; }} catch (e) {{ return null; }}
}}
export function limit(kind) {{ return 1048576; }}
export function mergeCloud(saved, merges) {{
  let d = {{}};
  try {{ d = json(fs.readfile(F)) || {{}}; }} catch (e) {{}}
  if (saved.events) d.events = d.events == null ? saved.events : merges.events(d.events, saved.events);
  if (saved.states) d.states = d.states == null ? saved.states : merges.states(d.states, saved.states);
  if (saved.regions) d.regions = d.regions == null ? saved.regions : merges.regions(d.regions, saved.regions);
  try {{ fs.writefile(F, sprintf('%J', d)); return {{ ok: true }}; }} catch (e) {{ return {{ error: 'storage' }}; }}
}}
''')
        (cortex / 'devicestate.uc').write_text((ROOT / 'overlay/usr/share/ucode/cortex/devicestate.uc').read_text())
        (cortex / 'eventhistory.uc').write_text('''
export function merge(a, b) {
  let out = [], seen = {};
  for (let list in [ a || [], b || [] ]) {
    for (let x in list) {
      let k = sprintf('%J', x);
      if (!seen[k]) { seen[k] = 1; push(out, x); }
    }
  }
  return out;
}
''')
        (cortex / 'regional.uc').write_text('''
export function merge(a, b) {
  let out = { v: 1, kind: 'regions', day: b.day, hourly: {}, daily: {} };
  for (let k, v in (a?.hourly || {})) out.hourly[k] = v;
  for (let k, v in (b?.hourly || {})) out.hourly[k] = v;
  for (let k, v in (a?.daily || {})) out.daily[k] = v;
  for (let k, v in (b?.daily || {})) out.daily[k] = v;
  return out;
}
''')
        (base / 'id').write_text('12345678-1234-1234-1234-123456789abc')
        conf = etc / 'config.json'
        conf.write_text(json.dumps({'provider': 'easywrt', 'token': token}))
        conf.chmod(0o600)
        passfile = etc / 'passphrase'
        passfile.write_text(passphrase)
        passfile.chmod(0o600)

        outputs = []

        def ucode(script):
            r = subprocess.run(
                [str(binary), '-L', str(binary.parent / '*.so'), '-L', str(base / '*.uc'), '-L', str(base), '-e', script],
                cwd=base, text=True, timeout=30, capture_output=True)
            if r.returncode != 0:
                raise AssertionError(r.stderr + r.stdout)
            out = r.stdout
            outputs.append(out)
            self.assertNotIn(token, out)
            self.assertNotIn(passphrase, out)
            self.assertFalse(list(base.glob('ram-*')), 'temporary files left behind')
            return json.loads(out)

        def action(name, args=None):
            (base / 'args.json').write_text(json.dumps({'action': name, 'args': args or {}}))
            return ucode('import {cloud} from "cloud"; import * as fs from "fs"; '
                         'let a = json(fs.readfile("args.json")); print(sprintf("%J", cloud(a.action, a.args)));')

        def sync():
            return ucode('import {history_run} from "cloud"; print(sprintf("%J", history_run("sync")));')

        def restore():
            return ucode('import {history_run} from "cloud"; print(sprintf("%J", history_run("restore")));')

        def clear_epoch():
            return ucode('import * as h from "cortex.historystore"; print(sprintf("%J", h.clearEpoch()));')

        now = int(time.time())
        def write_data(data):
            datafile.write_text(json.dumps(data))

        def reset_attempt():
            p = etc / 'history.json'
            st = json.loads(p.read_text())
            st['next_attempt'] = 0
            p.write_text(json.dumps(st))
            p.chmod(0o600)

        def state():
            return json.loads((etc / 'history.json').read_text())

        def requests_since(n):
            return store.requests[n:]

        # 1. Off by default: no history request at all.
        write_data({'events': [], 'states': None, 'regions': None})
        res0 = sync()
        self.assertEqual(res0.get('skipped'), 'off', res0)
        self.assertEqual(store.requests, [])

        # 8. Switch cannot be enabled without a passphrase; status explains why.
        passfile.unlink()
        self.assertEqual(action('history_settings', {'enabled': True, 'days': 30}).get('error'),
                         'needs_passphrase')
        status = action('history_status')
        self.assertEqual(status['state'], 'off')
        self.assertFalse(status['passphrase'])
        passfile.write_text(passphrase)
        passfile.chmod(0o600)
        # Missing or old OpenSSL cannot be turned on and never uploads.
        old = base / 'old-openssl'
        old.write_text('#!/bin/sh\nif [ "$1" = version ]; then echo "OpenSSL 1.1.1 11 Sep 2018"; exit 0; fi\nexit 1\n')
        old.chmod(0o700)
        set_openssl(old)
        self.assertEqual(action('history_settings', {'enabled': True, 'days': 30}).get('error'), 'needs_encryption')
        self.assertEqual(action('history_status')['backup_reason'], 'old')
        (etc / 'history.json').write_text(json.dumps({'enabled': True, 'days': 90}))
        (etc / 'history.json').chmod(0o600)
        store.requests.clear()
        self.assertEqual(sync().get('skipped'), 'unavailable')
        self.assertFalse([r for r in store.requests if r['method'] == 'PUT'])
        (etc / 'history.json').unlink()
        set_openssl(OPENSSL)

        # Enable and upload the three kinds of history.
        write_data({
            'events': [{'time': now - 60, 'id': 'e1', 'kind': 'x'}],
            'states': {'first': now - 60, 'key': {'clients': {}, 'aps': {}},
                       'd': [{'t': now - 60, 'c': {}}]},
            'regions': {'hourly': {str(now): [1, 2]}, 'daily': {str(now): [1, 2]}},
        })
        r_enable = action('history_settings', {'enabled': True, 'days': 30})
        self.assertTrue(r_enable.get('enabled'), r_enable)
        store.requests.clear()
        res = sync()
        self.assertTrue(res.get('ok'), res)
        self.assertEqual(store.requests[0]['method'], 'GET')
        puts = [r for r in store.requests if r['method'] == 'PUT']
        self.assertEqual(sorted(r['path'].rsplit('/', 2)[1] for r in puts),
                         ['events', 'regions', 'states'])
        self.assertEqual(store.days, 30)
        self.assertTrue(store.enabled)
        self.assertTrue(all(r['epoch'] is not None for r in puts))
        self.assertEqual(len(store.pieces), 3)
        # Uploaded bytes are encrypted, not the plain JSON.
        for body in store.pieces.values():
            self.assertTrue(body.startswith(b'EWB1'))
            self.assertNotIn(b'e1', body)

        # 2. At most once an hour: immediate second run sends nothing at all.
        store.requests.clear()
        self.assertEqual(sync().get('skipped'), 'wait')
        self.assertEqual(store.requests, [])
        # Even when forced due, unchanged history sends no piece.
        reset_attempt()
        store.requests.clear()
        res = sync()
        self.assertTrue(res.get('ok'), res)
        self.assertFalse([r for r in store.requests if r['method'] == 'PUT'])
        self.assertEqual([r['method'] for r in store.requests], ['GET'])

        # Changed piece only.
        data = json.loads(datafile.read_text())
        data['events'].append({'time': now - 30, 'id': 'e2', 'kind': 'y'})
        write_data(data)
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        puts = [r for r in store.requests if r['method'] == 'PUT']
        self.assertEqual(len(puts), 1)
        self.assertIn('/events/', puts[0]['path'])

        # 3. Lowering the days limit reaches the cloud.
        r7 = action('history_settings', {'enabled': True, 'days': 7})
        self.assertTrue(r7['days'] == 7, (r7, state()))
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        settings = [r for r in store.requests if r['path'].endswith('/settings')]
        self.assertEqual(len(settings), 1)
        self.assertEqual(store.days, 7)

        # keepDays from the plan is shown, and an expired PUT is skipped, not a failure.
        data = json.loads(datafile.read_text())
        data['events'].append({'time': now - 15, 'id': 'e2b', 'kind': 'y'})
        write_data(data)
        store.keep_days = 7
        store.expire_once = True
        reset_attempt()
        res = sync()
        self.assertTrue(res.get('ok'), res)
        self.assertIsNone(state()['last_error'])
        status = action('history_status')
        self.assertEqual(status['keep_days'], 7)

        # 6/7. Clock not set: no upload.
        (base / 'clock.json').write_text(json.dumps({'ok': False}))
        reset_attempt()
        store.requests.clear()
        self.assertEqual(sync().get('skipped'), 'clock')
        self.assertEqual(store.requests, [])
        (base / 'clock.json').unlink()

        # 6. Only one job at a time.
        with open(base / 'lock', 'a+') as lockf:
            fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(sync().get('error'), 'busy')
            fcntl.flock(lockf, fcntl.LOCK_UN)

        # 1. Older server without the API: not available, local history unaffected.
        store.unavailable = True
        reset_attempt()
        res = sync()
        self.assertEqual(res.get('error'), 'not_available')
        status = action('history_status')
        self.assertEqual(status['state'], 'unavailable')
        self.assertTrue(datafile.exists())
        store.unavailable = False

        # 2. Clear while offline: local clears now, epoch kept in flash, sent before upload.
        before = state()
        self.assertTrue(clear_epoch())
        after = state()
        self.assertGreater(after['epoch'], before['epoch'])
        self.assertTrue(after['pending_clear'])
        write_data({'events': [], 'states': None, 'regions': None})
        (base / 'down').write_text('1')
        reset_attempt()
        res = sync()
        self.assertTrue(res.get('error'))
        st = state()
        self.assertTrue(st['pending_clear'])
        self.assertEqual(st['epoch'], after['epoch'])
        self.assertFalse(list(base.glob('ram-*')))
        # "Reboot": a fresh process still holds the pending clear and sends it first,
        # even when the clock is not set, but it sends no uploads.
        (base / 'down').unlink()
        (base / 'clock.json').write_text(json.dumps({'ok': False}))
        reset_attempt()
        store.requests.clear()
        old_epoch = store.epoch
        self.assertEqual(sync().get('skipped'), 'clock')
        self.assertFalse(state()['pending_clear'])
        self.assertEqual(state()['epoch'], store.epoch)
        self.assertGreater(store.epoch, old_epoch)
        self.assertEqual(store.pieces, {})
        self.assertEqual(store.shas, {})
        self.assertEqual(state()['last_size'], 0)
        methods = [(r['method'], r['path']) for r in store.requests]
        self.assertIn(('POST', '/v1/history-store/clear'), methods)
        self.assertFalse([m for m in methods if m[0] == 'PUT'], 'upload with clock unset')
        (base / 'clock.json').unlink()
        # Cleared data does not return after another run.
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        self.assertEqual(store.pieces, {})
        self.assertFalse([m for m in store.requests if m['method'] == 'PUT'])

        # Re-upload fresh history for restore tests.
        write_data({'events': [{'time': now - 20, 'id': 'e3', 'kind': 'z'}],
                    'states': None, 'regions': None})
        reset_attempt()
        r_up = sync()
        self.assertTrue(r_up.get('ok'), (r_up, state(), store.requests))
        self.assertTrue(store.pieces, (r_up, state(), store.requests))

        # States are split by day and merged back through the real devicestate.merge.
        day1 = time.gmtime(now - 86400)
        day2 = time.gmtime(now)
        d1 = time.strftime('%Y%m%d', day1)
        d2 = time.strftime('%Y%m%d', day2)
        t1 = (now // 86400 - 1) * 86400 + 12 * 3600
        t2 = (now // 86400) * 86400 + 12 * 3600
        write_data({'events': [], 'regions': None, 'states': {
            'first': t1 - 100, 'last': t2 + 100,
            'key': {'clients': {}, 'aps': {}},
            'd': [{'t': t1, 'c': {'aa:bb:cc:dd:ee:01': {'name': 'one', 'online': True, 'since': t1}}, 'a': {}},
                  {'t': t2, 'c': {'aa:bb:cc:dd:ee:02': {'name': 'two', 'online': True, 'since': t2}}, 'a': {}}]}})
        reset_attempt()
        store.requests.clear()
        r_states = sync()
        self.assertTrue(r_states.get('ok'), (r_states, state(), store.requests))
        state_paths = sorted(r['path'] for r in store.requests if r['method'] == 'PUT' and '/states/' in r['path'])
        self.assertEqual(state_paths, [f'/v1/history-store/states/{d1}', f'/v1/history-store/states/{d2}'])
        self.assertEqual(len([r for r in store.requests if r['method'] == 'PUT']), 2)
        write_data({'events': [], 'states': None, 'regions': None})
        r_restore_states = restore()
        self.assertTrue(r_restore_states.get('ok'), (r_restore_states, state()))
        merged_states = json.loads(datafile.read_text())['states']
        seen_macs = set()
        for delta in merged_states['d']:
            seen_macs.update(delta.get('c', {}))
        self.assertEqual(sorted(seen_macs), ['aa:bb:cc:dd:ee:01', 'aa:bb:cc:dd:ee:02'])

        # 4. Restore after local history is lost (and re-pair), merges through existing merge.
        write_data({'events': [{'time': now - 10, 'id': 'local', 'kind': 'l'}],
                    'states': None, 'regions': None})
        conf.unlink()
        conf.write_text(json.dumps({'provider': 'easywrt', 'token': token}))
        conf.chmod(0o600)
        store.requests.clear()
        res = restore()
        self.assertTrue(res.get('ok'), res)
        restored = json.loads(datafile.read_text())
        ids = sorted(e['id'] for e in restored['events'])
        self.assertEqual(ids, ['e3', 'local'])
        self.assertIsInstance(restored['states'], dict)
        self.assertNotIn('kind', restored['states'])
        self.assertNotIn('day', restored['states'])
        self.assertTrue([r for r in store.requests if r['method'] == 'GET' and '/history-store/' in r['path']])

        # Wrong passphrase: nothing local or remote changes, page says why.
        write_data({'events': [{'time': now - 10, 'id': 'local', 'kind': 'l'}],
                    'states': None, 'regions': None})
        local_before = datafile.read_text()
        remote_before = dict(store.pieces)
        passfile.write_text('wrong passphrase')
        passfile.chmod(0o600)
        self.assertEqual(restore().get('error'), 'wrong_passphrase')
        self.assertEqual(datafile.read_text(), local_before)
        self.assertEqual(store.pieces, remote_before)
        self.assertEqual(action('history_status')['job']['error'], 'wrong_passphrase')

        # Damaged piece: same guarantees.
        passfile.write_text(passphrase)
        passfile.chmod(0o600)
        key = next(iter(store.pieces))
        good = store.pieces[key]
        bad = bytearray(good)
        bad[-1] ^= 0xff
        store.pieces[key] = bytes(bad)
        self.assertEqual(restore().get('error'), 'damaged')
        self.assertEqual(datafile.read_text(), local_before)
        self.assertEqual(store.pieces[key], bytes(bad))
        store.pieces[key] = good

        # 8. Delete cloud copy turns storage off locally after the server accepts.
        self.assertTrue(action('history_delete').get('ok'))
        # delete runs in a spawned job on a router; call history_run('delete') directly for the result.
        res = ucode('import {history_run} from "cloud"; print(sprintf("%J", history_run("delete")));')
        self.assertTrue(res.get('ok'), res)
        self.assertFalse(store.enabled)
        self.assertEqual(store.pieces, {})
        self.assertFalse(state()['enabled'])

        # 7. Secrets never appear in process arguments or logs.
        args_log = (base / 'curlargs').read_text() if (base / 'curlargs').exists() else ''
        for text in [args_log] + outputs:
            self.assertNotIn(token, text)
            self.assertNotIn(passphrase, text)


if __name__ == '__main__':
    unittest.main()
