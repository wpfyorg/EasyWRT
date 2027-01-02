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
            ("const ANALYTICS_LOCK = '/etc/easywrt-analytics/.lock';", f"const ANALYTICS_LOCK = '{base / 'analytics.lock'}';"),
            ("const ANALYTICS_SAMPLER_LOCK = '/etc/easywrt-analytics/.sampler.lock';", f"const ANALYTICS_SAMPLER_LOCK = '{base / 'sampler.lock'}';"),
            ("const ANALYTICS_INIT = '/etc/init.d/easywrt-analytics';", f"const ANALYTICS_INIT = '{base / 'analytics.init'}';"),
            ("const HISTORY_PLAIN = 4 * 1024 * 1024;", "const HISTORY_PLAIN = 262144;"),
            ('/tmp/easywrt-cloud-', str(base / 'ram-')),
            ('/proc/sys/kernel/random/uuid', str(base / 'id')),
            ('/proc/sys/kernel/random/boot_id', str(base / 'boot_id')),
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
        hs = hs.replace('export function save(st) {', "export function save(st) {\n\ttry { let f = fs.open('" + str(base / 'saves') + "', 'a', 0o600); if (f) { f.write('x'); f.close(); } } catch (e) {}", 1)
        (cortex / 'historystore.uc').write_text(hs)
        datafile = base / 'data.json'
        (cortex / 'analyticsstore.uc').write_text(f'''
import * as fs from 'fs';
import * as h from 'cortex.historystore';
const F = '{datafile}';
export function clockOk() {{
  try {{ let c = json(fs.readfile('{base}/clock.json')); if (c && c.ok === false) return false; }} catch (e) {{}}
  return true;
}};
export function read(kind) {{
  if (fs.access('{base}/throw_on_read')) die('boom');
  let d = null;
  try {{ d = json(fs.readfile(F)); }} catch (e) {{ d = null; }}
  try {{ if (fs.access('{base}/clear_on_read')) {{ fs.unlink('{base}/clear_on_read'); h.clearEpoch(); }} }} catch (e) {{}}
  return d ? d[kind] : null;
}};
export function limit(kind) {{ return 1048576; }};
export function mergeCloud(saved, merges) {{
  if (fs.access('{base}/throw_on_merge')) {{ fs.unlink('{base}/throw_on_merge'); die('boom'); }}
  let d = {{}};
  try {{ d = json(fs.readfile(F)) || {{}}; }} catch (e) {{}}
  if (saved.events) d.events = d.events == null ? saved.events : merges.events(saved.events, d.events);
  if (saved.states) d.states = d.states == null ? saved.states : merges.states(saved.states, d.states);
  if (saved.regions) d.regions = d.regions == null ? saved.regions : merges.regions(saved.regions, d.regions);
  try {{ fs.writefile(F, sprintf('%J', d)); return {{ ok: true }}; }} catch (e) {{ return {{ error: 'storage' }}; }}
}};
''')
        (cortex / 'devicestate.uc').write_text((ROOT / 'overlay/usr/share/ucode/cortex/devicestate.uc').read_text())
        (cortex / 'eventhistory.uc').write_text('''
import * as fs from 'fs';
import * as h from 'cortex.historystore';
export function merge(a, b) {
  try { if (fs.access(''' + json.dumps(str(base / 'clear_on_merge')) + ''')) { fs.unlink(''' + json.dumps(str(base / 'clear_on_merge')) + '''); h.clearEpoch(); } } catch (e) {}
  let out = [], seen = {};
  for (let list in [ a || [], b || [] ]) {
    for (let x in list) {
      let k = sprintf('%J', x);
      if (!seen[k]) { seen[k] = 1; push(out, x); }
    }
  }
  return out;
};
''')
        (cortex / 'regional.uc').write_text('''
export function merge(a, b) {
  let out = { v: 1, kind: 'regions', day: b.day, hourly: {}, daily: {} };
  for (let k, v in (a?.hourly || {})) out.hourly[k] = v;
  for (let k, v in (b?.hourly || {})) out.hourly[k] = v;
  for (let k, v in (a?.daily || {})) out.daily[k] = v;
  for (let k, v in (b?.daily || {})) out.daily[k] = v;
  return out;
};
''')
        (base / 'id').write_text('12345678-1234-1234-1234-123456789abc')
        (base / 'boot_id').write_text('11111111-1111-1111-1111-111111111111')
        conf = etc / 'config.json'
        conf.write_text(json.dumps({'provider': 'easywrt', 'token': token}))
        conf.chmod(0o600)
        passfile = etc / 'passphrase'
        passfile.write_text(passphrase)
        passfile.chmod(0o600)
        init = base / 'analytics.init'
        init.write_text("""#!/bin/sh
echo "$1" >> '"""+str(base / 'service.log')+"""'
case "$1" in
  running) [ -f '"""+str(base / 'service.running')+"""' ] ;;
  stop) rm -f '"""+str(base / 'service.running')+"""' ;;
  start) touch '"""+str(base / 'service.running')+"""' ;;
  *) exit 1 ;;
esac
""")
        init.chmod(0o700)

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
        # The first missing step is shown in order: pair, encryption, passphrase.
        (etc / 'history.json').write_text(json.dumps({'enabled': True, 'days': 30}))
        (etc / 'history.json').chmod(0o600)
        passfile.unlink()
        conf.unlink()
        status = action('history_status')
        self.assertEqual(status['state'], 'not_paired')
        self.assertFalse(status['paired'])
        self.assertFalse(status['passphrase'])
        conf.write_text(json.dumps({'provider': 'easywrt', 'token': token}))
        conf.chmod(0o600)
        self.assertEqual(action('history_settings', {'enabled': True, 'days': 30}).get('error'),
                         'needs_passphrase')
        status = action('history_status')
        self.assertEqual(status['state'], 'needs_passphrase')
        passfile.write_text(passphrase)
        passfile.chmod(0o600)
        (etc / 'history.json').unlink()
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
        res_old = sync()
        self.assertEqual(res_old.get('skipped'), 'unavailable', res_old)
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
            self.assertGreater(len(body), 84)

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
        # While the clear still removes local data, the sync does not run at all.
        (base / 'down').unlink()
        reset_attempt()
        store.requests.clear()
        with open(base / 'analytics.lock', 'a+') as lockf:
            fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(sync().get('error'), 'busy')
        self.assertEqual(store.requests, [])
        self.assertTrue(state()['pending_clear'])

        # "Reboot": a fresh process still holds the pending clear and sends it first,
        # even when the clock is not set, but it sends no uploads.
        (base / 'clock.json').write_text(json.dumps({'ok': False}))
        reset_attempt()
        store.requests.clear()
        old_epoch = store.epoch
        self.assertEqual(sync().get('skipped'), 'cleared')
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

        # Existing local states win from their first capture; older cloud deltas still merge.
        write_data({'events': [], 'regions': None, 'states': {
            'first': t2, 'last': t2 + 100, 'key': {'clients': {}, 'aps': {}},
            'd': [{'t': t2, 'c': {'aa:bb:cc:dd:ee:03': {'name': 'three', 'online': True, 'since': t2}}, 'a': {}}]}})
        res = restore()
        self.assertTrue(res.get('ok'), res)
        filtered = json.loads(datafile.read_text())['states']
        filtered_macs = set()
        for delta in filtered['d']:
            filtered_macs.update(delta.get('c', {}))
        self.assertIn('aa:bb:cc:dd:ee:01', filtered_macs)
        self.assertIn('aa:bb:cc:dd:ee:03', filtered_macs)
        self.assertNotIn('aa:bb:cc:dd:ee:02', filtered_macs)
        once_states = datafile.read_text()
        res = restore()
        self.assertTrue(res.get('ok'), res)
        self.assertEqual(json.loads(datafile.read_text()), json.loads(once_states))

        # 4. Restore on a router that already records: re-pair, merge, repeat without duplicates.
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
        after_once = datafile.read_text()
        store.requests.clear()
        res = restore()
        self.assertTrue(res.get('ok'), res)
        self.assertEqual(json.loads(datafile.read_text()), json.loads(after_once))

        # Wrong passphrase: nothing local or remote changes, page says why.
        write_data({'events': [], 'states': None, 'regions': None})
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

        # 9. Save once per sync: 20 uploaded pieces produce one state write.
        store.keep_days = 90
        write_data({'events': [], 'states': None, 'regions': None})
        r_enable = action('history_settings', {'enabled': True, 'days': 90})
        self.assertTrue(r_enable.get('enabled'), r_enable)
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        evs = [{'time': now - i * 86400 - 60, 'id': f'd{i}', 'kind': 'x'} for i in range(20)]
        write_data({'events': evs, 'states': None, 'regions': None})
        saves = base / 'saves'
        if saves.exists():
            saves.unlink()
        reset_attempt()
        store.requests.clear()
        res = sync()
        self.assertTrue(res.get('ok'), res)
        self.assertEqual(len([r for r in store.requests if r['method'] == 'PUT']), 20, (res, state(), store.requests))
        self.assertEqual(saves.read_text().count('x'), 1)

        # 10. Clear between reading local history and uploading: no piece is sent.
        (base / 'clear_on_read').touch()
        reset_attempt()
        store.requests.clear()
        res = sync()
        self.assertTrue(res.get('ok'), res)
        self.assertFalse([r for r in store.requests if r['method'] == 'PUT'])
        self.assertTrue(state()['pending_clear'])
        # Clear is sent before any later upload.
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        self.assertFalse(state()['pending_clear'])
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        self.assertTrue(store.pieces)

        # A job that fails after such a clear does not drop it with its older state.
        old = state()
        self.assertTrue(clear_epoch())
        cleared = state()
        self.assertTrue(ucode('import * as h from "cortex.historystore"; '
                              f'print(sprintf("%J", h.save(json({json.dumps(json.dumps(old))}))));'))
        self.assertTrue(state()['pending_clear'])
        self.assertEqual(state()['epoch'], cleared['epoch'])
        self.assertEqual(state()['pieces'], {})
        reset_attempt()
        self.assertTrue(sync().get('ok'))
        self.assertFalse(state()['pending_clear'])
        reset_attempt()
        self.assertTrue(sync().get('ok'))

        # 11. Clear between download and merge: local history is untouched.
        write_data({'events': [], 'states': None, 'regions': None})
        local_before = datafile.read_text()
        (base / 'clear_on_merge').touch()
        res = restore()
        self.assertEqual(res.get('error'), 'cleared', res)
        self.assertEqual(datafile.read_text(), local_before)
        self.assertTrue(state()['pending_clear'])
        # Send that clear, then upload fresh history for the service checks.
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        write_data({'events': [{'time': now - 5, 'id': 'fresh', 'kind': 'l'}],
                    'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        self.assertTrue(store.pieces)

        # 12. Restore does not start a service that was not running.
        write_data({'events': [], 'states': None, 'regions': None})
        service_log = base / 'service.log'
        if service_log.exists():
            service_log.unlink()
        if (base / 'service.running').exists():
            (base / 'service.running').unlink()
        res = restore()
        self.assertTrue(res.get('ok'), res)
        self.assertEqual(service_log.read_text().splitlines(), ['running'])
        self.assertFalse((base / 'service.running').exists())

        # 13. Restore restarts a running service even when merge throws.
        write_data({'events': [], 'states': None, 'regions': None})
        (base / 'service.running').touch()
        if service_log.exists():
            service_log.unlink()
        (base / 'throw_on_merge').touch()
        res = restore()
        self.assertEqual(res.get('error'), 'storage', res)
        self.assertEqual(service_log.read_text().splitlines(), ['running', 'stop', 'start'])
        self.assertTrue((base / 'service.running').exists())

        # 14. Regional restore into empty local history keeps cloud values.
        r_en = action('history_settings', {'enabled': True, 'days': 90})
        self.assertTrue(r_en.get('enabled'), r_en)
        reg_cloud = {'since': now - 1000, 'trimmed': False,
                     'hourly': {str(now): {'US': {'direct': 300, 'vpn': 5, 'unknown': 0, 'connections': 2, 'devices': {}}}},
                     'daily': {}}
        write_data({'events': [], 'states': None, 'regions': reg_cloud})
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        self.assertTrue([r for r in store.requests if r['method'] == 'PUT' and '/regions/' in r['path']])
        write_data({'events': [], 'states': None, 'regions': None})
        res = restore()
        self.assertTrue(res.get('ok'), res)
        reg_out = json.loads(datafile.read_text())['regions']
        bucket = reg_out['hourly'][str(now)]['US']
        self.assertEqual(bucket['direct'], 300)
        self.assertEqual(bucket['vpn'], 5)
        self.assertEqual(bucket['connections'], 2)
        self.assertEqual(reg_out['since'], now - 1000)

        # Local bucket with less traffic keeps the cloud value; more traffic replaces it; no summing.
        local_reg = {'since': now - 900, 'trimmed': False,
                     'hourly': {str(now): {'US': {'direct': 100, 'vpn': 0, 'unknown': 0, 'connections': 1, 'devices': {}}}},
                     'daily': {}}
        write_data({'events': [], 'states': None, 'regions': local_reg})
        res = restore()
        self.assertTrue(res.get('ok'), res)
        reg_out = json.loads(datafile.read_text())['regions']
        self.assertEqual(reg_out['hourly'][str(now)]['US']['direct'], 300)
        self.assertEqual(reg_out['since'], now - 1000)
        once_reg = datafile.read_text()
        self.assertTrue(restore().get('ok'))
        self.assertEqual(json.loads(datafile.read_text()), json.loads(once_reg))
        local_reg['hourly'][str(now)]['US']['direct'] = 500
        write_data({'events': [], 'states': None, 'regions': local_reg})
        res = restore()
        self.assertTrue(res.get('ok'), res)
        reg_out = json.loads(datafile.read_text())['regions']
        self.assertEqual(reg_out['hourly'][str(now)]['US']['direct'], 500)
        once_reg = datafile.read_text()
        self.assertTrue(restore().get('ok'))
        self.assertEqual(json.loads(datafile.read_text()), json.loads(once_reg))

        # 15. Changing the passphrase re-uploads pieces under the new passphrase.
        old_pass = passphrase
        new_pass = 'new-horse-' + secrets.token_hex(4)
        write_data({'events': [{'time': now - 15, 'id': 'pp', 'kind': 'x'}], 'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        before_bodies = dict(store.pieces)
        passfile.write_text(new_pass)
        passfile.chmod(0o600)
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        puts = [r for r in store.requests if r['method'] == 'PUT']
        self.assertTrue(puts)
        self.assertTrue(any(store.pieces[k] != before_bodies.get(k) for k in store.pieces))
        write_data({'events': [], 'states': None, 'regions': None})
        res = restore()
        self.assertTrue(res.get('ok'), res)
        self.assertIn('pp', [e['id'] for e in json.loads(datafile.read_text())['events']])
        passphrase = new_pass

        # 16. Expired piece records are pruned before saving.
        st_path = etc / 'history.json'
        st = state()
        st['pieces']['events/20000101'] = {'sha256': '0' * 64, 'plain': '0' * 64, 'size': 1,
                                           'kind': 'events', 'day': '20000101'}
        st_path.write_text(json.dumps(st))
        st_path.chmod(0o600)
        write_data({'events': [{'time': now - 5, 'id': 'prune', 'kind': 'x'}], 'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        self.assertNotIn('events/20000101', state()['pieces'])

        # 17. Unreadable and oversized pieces are reported, not silently skipped.
        (base / 'throw_on_read').touch()
        reset_attempt()
        store.requests.clear()
        res = sync()
        (base / 'throw_on_read').unlink()
        self.assertEqual(res.get('error'), 'unreadable')
        self.assertEqual(state()['last_error'], 'unreadable')
        self.assertFalse([r for r in store.requests if r['method'] == 'PUT'])
        write_data({'events': [{'time': now - 5, 'id': 'big', 'kind': 'x' * 300000}],
                    'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        res = sync()
        self.assertEqual(res.get('error'), 'too_large')
        self.assertFalse([r for r in store.requests if r['method'] == 'PUT'])

        # 18. Settings refuse while a job holds the lock.
        with open(base / 'lock', 'a+') as lockf:
            fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(action('history_settings', {'enabled': False, 'days': 30}).get('error'), 'busy')
            # A new job would end the running one, possibly with the recorder stopped.
            for name in ('history_sync', 'history_delete', 'history_restore'):
                self.assertEqual(action(name).get('error'), 'busy', name)
            fcntl.flock(lockf, fcntl.LOCK_UN)

        # 19. Clear is sent even while storage is off; no uploads follow.
        r_en = action('history_settings', {'enabled': True, 'days': 90})
        self.assertTrue(r_en.get('enabled'), r_en)
        write_data({'events': [{'time': now - 5, 'id': 'offclear', 'kind': 'x'}],
                    'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        self.assertTrue(store.pieces)
        r_off = action('history_settings', {'enabled': False, 'days': 90})
        self.assertFalse(r_off.get('enabled'), r_off)
        self.assertTrue(clear_epoch())
        write_data({'events': [], 'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        res = sync()
        self.assertEqual(res.get('skipped'), 'off', res)
        self.assertFalse(state()['pending_clear'])
        self.assertEqual(store.pieces, {})
        self.assertFalse([r for r in store.requests if r['method'] == 'PUT'])

        # 20. Restore refuses to merge while the sampler holds its lock, and restarts service.
        r_en = action('history_settings', {'enabled': True, 'days': 90})
        self.assertTrue(r_en.get('enabled'), r_en)
        write_data({'events': [{'time': now - 5, 'id': 'samp', 'kind': 'x'}],
                    'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        write_data({'events': [], 'states': None, 'regions': None})
        (base / 'service.running').touch()
        if service_log.exists():
            service_log.unlink()
        lockf = open(base / 'sampler.lock', 'a+')
        fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            res = restore()
        finally:
            fcntl.flock(lockf, fcntl.LOCK_UN)
            lockf.close()
        self.assertEqual(res.get('error'), 'service', res)
        self.assertEqual(service_log.read_text().splitlines(), ['running', 'stop', 'start'])
        self.assertTrue((base / 'service.running').exists())

        # 21. The first states piece starts at the first capture, not midnight.
        write_data({'events': [], 'regions': None, 'states': {
            'first': t1 - 100, 'last': t1 + 100, 'key': {'clients': {}, 'aps': {}},
            'd': [{'t': t1, 'c': {}, 'a': {}}]}})
        out = ucode('import * as h from "cortex.historystore"; import * as fs from "fs"; '
                    'let raw = json(fs.readfile("data.json")); '
                    'let ps = h.pieces("states", raw.states, 90, ' + str(now) + '); '
                    'print(sprintf("%J", ps));')
        self.assertEqual(out[0]['data']['first'], t1 - 100)

        # statesPieces: each day's key is the state at the start of that day, even
        # for days outside the kept range.
        dA = (now // 86400 - 2) * 86400
        dB = dA + 86400
        dC = dB + 86400
        tA, tB, tC = dA + 3600, dB + 3600, dC + 3600
        dayA = time.strftime('%Y%m%d', time.gmtime(dA))
        dayB = time.strftime('%Y%m%d', time.gmtime(dB))
        dayC = time.strftime('%Y%m%d', time.gmtime(dC))
        write_data({'events': [], 'regions': None, 'states': {
            'first': tA - 100, 'last': tC + 100, 'key': {'clients': {}, 'aps': {}},
            'd': [
                {'t': tA, 'c': {'aa:bb:cc:dd:ee:0a': {'name': 'a', 'online': True, 'since': tA}}, 'a': {}},
                {'t': tB, 'c': {'aa:bb:cc:dd:ee:0b': {'name': 'b', 'online': True, 'since': tB}}, 'a': {}},
                {'t': tC, 'c': {'aa:bb:cc:dd:ee:0c': {'name': 'c', 'online': True, 'since': tC}}, 'a': {}}]}})
        out = ucode('import * as h from "cortex.historystore"; import * as fs from "fs"; '
                    'let raw = json(fs.readfile("data.json")); '
                    'let ps = h.pieces("states", raw.states, 2, ' + str(now) + '); '
                    'print(sprintf("%J", ps));')
        self.assertEqual(sorted(p['day'] for p in out), [dayB, dayC])
        pieceC = [p for p in out if p['day'] == dayC][0]
        self.assertEqual(sorted(pieceC['data']['key']['clients']),
                         ['aa:bb:cc:dd:ee:0a', 'aa:bb:cc:dd:ee:0b'])
        out = ucode('import * as h from "cortex.historystore"; import * as fs from "fs"; '
                    'let raw = json(fs.readfile("data.json")); '
                    'let ps = h.pieces("states", raw.states, 90, ' + str(now) + '); '
                    'print(sprintf("%J", ps));')
        by_day = {p['day']: p for p in out}
        self.assertEqual(by_day[dayA]['data']['key']['clients'], {})
        self.assertEqual(sorted(by_day[dayB]['data']['key']['clients']), ['aa:bb:cc:dd:ee:0a'])
        self.assertEqual(sorted(by_day[dayC]['data']['key']['clients']),
                         ['aa:bb:cc:dd:ee:0a', 'aa:bb:cc:dd:ee:0b'])

        # save() keeps a pending server settings change written by another process.
        out = ucode('import * as h from "cortex.historystore"; '
                    'let a = h.load(); a.days = 30; a.pending_settings = false; h.save(a); '
                    'let b = h.load(); b.days = 7; b.pending_settings = true; h.save(b); '
                    'let c = h.load(); c.days = 30; c.pending_settings = false; h.save(c); '
                    'let r = h.load(); print(sprintf("%J", {days: r.days, pending: r.pending_settings}));')
        self.assertEqual(out, {'days': 7, 'pending': True})


        # 22. Off with a shorter day limit sends only settings, never a piece.
        action('history_settings', {'enabled': False, 'days': 90})
        reset_attempt()
        store.requests.clear()
        sync()
        r_off = action('history_settings', {'enabled': False, 'days': 7})
        self.assertFalse(r_off.get('enabled'), r_off)
        self.assertTrue(state()['pending_settings'])
        reset_attempt()
        store.requests.clear()
        res = sync()
        self.assertEqual(res.get('skipped'), 'off', res)
        settings = [r for r in store.requests if r['path'].endswith('/settings')]
        self.assertEqual(len(settings), 1)
        self.assertFalse(store.enabled)
        self.assertEqual(store.days, 7)
        self.assertFalse(state()['pending_settings'])
        self.assertFalse([r for r in store.requests if r['method'] == 'PUT'])
        # Clear pending while off: clear then settings(false), still no upload.
        action('history_settings', {'enabled': False, 'days': 30})
        self.assertTrue(clear_epoch())
        write_data({'events': [], 'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        res = sync()
        self.assertEqual(res.get('skipped'), 'off', res)
        paths = [(r['method'], r['path']) for r in store.requests]
        self.assertIn(('POST', '/v1/history-store/clear'), paths)
        self.assertIn(('POST', '/v1/history-store/settings'), paths)
        self.assertFalse(store.enabled)
        self.assertEqual(store.days, 30)
        self.assertFalse(state()['pending_clear'])
        self.assertFalse(state()['pending_settings'])
        self.assertFalse([r for r in store.requests if r['method'] == 'PUT'])

        # 23. Local size-limit trim never replaces a larger cloud piece.
        r_en = action('history_settings', {'enabled': True, 'days': 90})
        self.assertTrue(r_en.get('enabled'), r_en)
        write_data({'events': [{'time': now - 30 - i, 'id': f'trim{i}', 'kind': 'x'} for i in range(3)],
                    'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        today = time.strftime('%Y%m%d', time.gmtime(now))
        key = ('events', today)
        self.assertIn(key, store.pieces)
        fuller = store.pieces[key]
        write_data({'events': [{'time': now - 30, 'id': 'trim0', 'kind': 'x'}],
                    'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        self.assertEqual(store.pieces[key], fuller)
        self.assertFalse([r for r in store.requests if r['method'] == 'PUT'])
        write_data({'events': [{'time': now - 30 - i, 'id': f'trim{i}', 'kind': 'x'} for i in range(4)],
                    'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        self.assertNotEqual(store.pieces[key], fuller)
        self.assertEqual(len([r for r in store.requests if r['method'] == 'PUT']), 1)

        # 24. First sync after a new boot restores the cloud day before uploading.
        self.assertTrue(clear_epoch())
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        self.assertEqual(store.pieces, {})
        write_data({'events': [{'time': now - 40, 'id': 'old1', 'kind': 'x'},
                               {'time': now - 35, 'id': 'old2', 'kind': 'x'}],
                    'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        (base / 'boot_id').write_text('22222222-2222-2222-2222-222222222222')
        write_data({'events': [{'time': now - 20, 'id': 'new1', 'kind': 'x'}],
                    'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        res = sync()
        self.assertTrue(res.get('ok'), (res, state()))
        ids = sorted(e['id'] for e in json.loads(datafile.read_text())['events'])
        self.assertEqual(ids, ['new1', 'old1', 'old2'])
        self.assertTrue([r for r in store.requests if r['method'] == 'PUT'])
        # Wipe again and restore from the cloud to prove the uploaded piece has all three.
        write_data({'events': [], 'states': None, 'regions': None})
        res = restore()
        self.assertTrue(res.get('ok'), res)
        ids = sorted(e['id'] for e in json.loads(datafile.read_text())['events'])
        self.assertEqual(ids, ['new1', 'old1', 'old2'])

        # Network failure during that restore uploads nothing and retries next run.
        (base / 'boot_id').write_text('33333333-3333-3333-3333-333333333333')
        write_data({'events': [{'time': now - 10, 'id': 'new2', 'kind': 'x'}],
                    'states': None, 'regions': None})
        (base / 'down').write_text('1')
        reset_attempt()
        store.requests.clear()
        res = sync()
        self.assertTrue(res.get('error'), res)
        self.assertFalse([r for r in store.requests if r['method'] == 'PUT'])
        self.assertNotEqual(state().get('boot_id'), '33333333-3333-3333-3333-333333333333')
        (base / 'down').unlink()
        reset_attempt()
        store.requests.clear()
        res = sync()
        self.assertTrue(res.get('ok'), (res, state()))
        ids = sorted(e['id'] for e in json.loads(datafile.read_text())['events'])
        self.assertEqual(ids, ['new1', 'new2', 'old1', 'old2'])

        # A damaged piece does not stop the others; the error is reported.
        write_data({'events': [{'time': now - 45, 'id': 'old1', 'kind': 'x'},
                               {'time': now - 44, 'id': 'old2', 'kind': 'x'},
                               {'time': now - 43, 'id': 'new1', 'kind': 'x'},
                               {'time': now - 42, 'id': 'new2', 'kind': 'x'},
                               {'time': now - 30, 'id': 'keepme', 'kind': 'x'}],
                    'states': {'first': now - 60, 'key': {'clients': {}, 'aps': {}},
                               'd': [{'t': now - 60, 'c': {}, 'a': {}}]},
                    'regions': None})
        reset_attempt()
        store.requests.clear()
        self.assertTrue(sync().get('ok'))
        states_key = ('states', today)
        self.assertIn(states_key, store.pieces)
        good_states = store.pieces[states_key]
        bad_states = bytearray(good_states)
        bad_states[-1] ^= 0xff
        store.pieces[states_key] = bytes(bad_states)
        (base / 'boot_id').write_text('44444444-4444-4444-4444-444444444444')
        write_data({'events': [{'time': now - 5, 'id': 'after', 'kind': 'x'}],
                    'states': None, 'regions': None})
        reset_attempt()
        store.requests.clear()
        res = sync()
        self.assertTrue(res.get('ok'), (res, state()))
        ids = sorted(e['id'] for e in json.loads(datafile.read_text())['events'])
        self.assertIn('after', ids)
        self.assertIn('keepme', ids)
        self.assertEqual(state()['last_error'], 'damaged')
        store.pieces[states_key] = good_states

        # 7. Secrets never appear in process arguments or logs.
        args_log = (base / 'curlargs').read_text() if (base / 'curlargs').exists() else ''
        for text in [args_log] + outputs:
            self.assertNotIn(token, text)
            self.assertNotIn(old_pass, text)
            self.assertNotIn(passphrase, text)


if __name__ == '__main__':
    unittest.main()
