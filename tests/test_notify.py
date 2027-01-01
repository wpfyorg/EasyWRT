"""Exercise the optional webhook notifier against isolated files and a local HTTP server."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import unittest

from tests.test_latency import FAKE_UCI

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
CORTEX = OVERLAY / 'usr/share/ucode/cortex'
BUILDS = [p for p in sorted(ROOT.glob('.work/ctest*/ucode')) if (p.parent / 'fs.so').exists()]
CURL = shutil.which('curl')
NOW = 1798480000
TOKEN = 'tk_Very.Secret-Value~1'
PHONE = '02:00:00:00:00:01'
LAPTOP = '02:00:00:00:00:02'
AP = '0a1b2c3d4e5f'


def log(at, tag, message):
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(at)) + f' router {tag}: {message}'


def wan(at, state, iface='wan'):
    return log(at, 'netifd', f"Interface '{iface}' {state}")


def lease(at, mac, ip='192.168.1.50'):
    return log(at, 'dnsmasq-dhcp[1]', f'DHCPACK(br-lan) {ip} {mac} device')


class Webhook(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(('127.0.0.1', 0), Handler)
        self.requests = []
        self.status = 200
        self.location = None
        threading.Thread(target=self.serve_forever, daemon=True).start()

    @property
    def url(self):
        return f'http://127.0.0.1:{self.server_port}/hook'

    @property
    def events(self):
        return [json.loads(body)['event'] for _, _, body in self.requests]


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers['Content-Length']))
        self.server.requests.append((self.path, dict(self.headers), body))
        self.send_response(self.server.status)
        if self.server.location:
            self.send_header('Location', self.server.location)
        self.send_header('Content-Length', '2')
        self.end_headers()
        self.wfile.write(b'ok')

    def log_message(self, *args):
        pass


@unittest.skipUnless(BUILDS and CURL, 'requires local ucode with fs.so and curl')
class NotifyTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / 'root'
        self.modules = self.base / 'modules'
        for d in ('etc/config', 'etc/init.d', 'etc/easywrt', 'etc/easywrt-aps', 'etc/cortex-clientid', 'usr/bin',
                  'tmp/easywrt-aps', 'tmp/easywrt-update', 'var/run', 'sbin', 'proc/net', 'proc/sys/kernel'):
            (self.root / d).mkdir(parents=True)
        (self.modules / 'cortex').mkdir(parents=True)
        (self.modules / 'uci.uc').write_text(FAKE_UCI)

        def rewrite(source):
            text = source.read_text()
            # Rewrite /tmp first so Linux's own temporary path isn't prefixed twice.
            for prefix in ('/tmp/', '/etc/', '/var/', '/sbin/', '/usr/bin/curl', '/usr/share/'):
                text = text.replace(f"'{prefix}", f"'{self.root}{prefix}")
            return (text.replace("PROC = '/proc'", f"PROC = '{self.root}/proc'")
                    .replace('st.uid == 0', f'st.uid == {os.getuid()}')
                    .replace('st.uid != 0', f'st.uid != {os.getuid()}'))

        for name in ('notify', 'timeline', 'update'):
            (self.modules / f'cortex/{name}.uc').write_text(rewrite(CORTEX / f'{name}.uc'))
        self.rpc_plugin = self.base / 'easywrt-notify-rpc.uc'
        self.rpc_plugin.write_text((OVERLAY / 'usr/share/rpcd/ucode/easywrt-notify.uc').read_text())
        self.daemon = self.base / 'daemon.uc'
        self.daemon.write_text((OVERLAY / 'usr/sbin/easywrt-notify').read_text())

        self.config = self.root / 'etc/config/easywrt-notify'
        self.config.write_text((OVERLAY / 'etc/config/easywrt-notify').read_text())
        self.secret = self.root / 'etc/easywrt-notify.secret'
        self.run_dir = self.root / 'var/run/easywrt-notify'
        self.state = self.run_dir / 'state.json'
        self.service_log = self.base / 'service.log'
        self.argv = self.base / 'curl.argv'
        self.log_file = self.base / 'log'
        self.set_log()
        (self.root / 'proc/sys/kernel/hostname').write_text('gateway\n')
        self.uptime(86400)

        self.script(self.root / 'sbin/logread', f'echo read >> "{self.base}/logread.called"\ncat "{self.log_file}"')
        self.script(self.root / 'etc/init.d/easywrt-notify', f'echo "$1" >> "{self.service_log}"')
        # Record exactly what other processes could see, then run real curl.
        self.curl = self.root / 'usr/bin/curl'
        self.script(self.curl, f'''printf '%s\\n' "$*" >> "{self.argv}"
cp "$3" "{self.base}/curl.config"
ls -ld "${{3%/*}}" "$3" "${{3%/*}}/body" | cut -c1-10 > "{self.base}/curl.modes"
exec "{CURL}" "$@"''')

        self.hook = Webhook()
        self.addCleanup(self.hook.server_close)
        self.addCleanup(self.hook.shutdown)

    def script(self, path, body):
        path.write_text('#!/bin/sh\n' + body + '\n')
        path.chmod(0o755)

    def uptime(self, seconds):
        (self.root / 'proc/uptime').write_text(f'{seconds}.00 1.00\n')

    def set_log(self, *lines):
        self.log_file.write_text(''.join(line + '\n' for line in lines))

    def set_leases(self, *rows):
        (self.root / 'tmp/dhcp.leases').write_text(
            ''.join(f'{NOW} {mac} {ip} {name} *\n' for mac, ip, name in rows))

    def set_ap(self, online, ts, name='Upstairs'):
        d = self.root / f'etc/easywrt-aps/{AP}'
        d.mkdir(exist_ok=True)
        (d / 'enabled').touch()
        (d / 'name').write_text(name + '\n')
        (self.root / f'tmp/easywrt-aps/{AP}.json').write_text(json.dumps({'ts': ts, 'online': online, 'clients': []}))

    def set_job(self, job_id, ok, **extra):
        (self.root / 'tmp/easywrt-update/job.json').write_text(json.dumps(
            {'id': job_id, 'done': True, 'ok': ok, 'from': '1.1.0-r28', 'to': '1.1.0-r29', 'steps': [], **extra}))

    def cmd(self, *args, exe=None):
        exe = exe or BUILDS[-1]
        return [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'), *args]

    def env(self):
        return {**os.environ, 'TZ': 'UTC', 'LAT_UCI_FILE': str(self.config)}

    def ucode(self, expr):
        r = subprocess.run(self.cmd('-e', expr), env=self.env(), capture_output=True, text=True, timeout=20)
        self.assertEqual((r.returncode, r.stderr), (0, ''), r.stdout)
        return json.loads(r.stdout)

    def tick(self, now=NOW, mono=None):
        return self.ucode('import { tick } from "cortex.notify"; '
                          f'print(tick({now}, {mono if mono is not None else now - NOW + 1000}));')

    def rpc(self, method, **args):
        call = self.base / 'args.json'
        call.write_text(json.dumps(args))
        reply = self.ucode(f'import * as fs from "fs"; let plugin = loadfile("{self.rpc_plugin}")(); '
                           f'print(plugin["easywrt.notify"]["{method}"].call({{ args: json(fs.readfile("{call}")) }}));')
        self.assertNotIn(TOKEN, json.dumps(reply))
        return reply

    def enable(self, url=None, **args):
        events = dict.fromkeys(('wan_restored', 'ap_offline', 'new_device', 'update_failed'), True)
        reply = self.rpc('save', **{'enabled': True, 'url': url or self.hook.url, **events, **args})
        self.assertTrue(reply['ok'], reply)
        return reply

    def queue(self):
        return json.loads(self.state.read_text())['queue']

    # ---- default state ----

    def test_disabled_by_default_does_nothing(self):
        self.set_log(wan(NOW - 60, 'is now down'), wan(NOW - 5, 'is now up'))
        self.assertIs(self.tick(), False)
        self.assertFalse(self.run_dir.exists())
        self.assertFalse(self.argv.exists())
        self.assertFalse((self.base / 'logread.called').exists())
        started = time.monotonic()
        subprocess.run(self.cmd(str(self.daemon)), env=self.env(), check=True, timeout=5)
        self.assertLess(time.monotonic() - started, 5)
        status = self.rpc('status')
        self.assertEqual((status['enabled'], status['url'], status['has_secret'], status['queued'], status['last']),
                         (False, '', False, 0, None))
        self.assertEqual(status['events'], dict.fromkeys(
            ('wan_restored', 'ap_offline', 'new_device', 'update_failed'), True))
        # Enabled without a usable address is still a no-op.
        self.config.write_text("config notify 'main'\n\toption enabled '1'\n\toption url 'file:///etc/shadow'\n")
        self.assertIs(self.tick(), False)
        self.assertEqual(self.rpc('status')['url'], '')
        self.assertFalse(self.argv.exists())

    # ---- cursor ----

    def test_fresh_start_seeds_the_cursor_and_restart_does_not_repeat(self):
        self.enable()
        self.set_job('old-job', False, reason='Old failure.')
        self.set_ap(False, NOW)
        history = [wan(NOW - 300, 'is now down'), wan(NOW - 200, 'is now up'), lease(NOW - 100, PHONE)]
        self.set_log(*history)
        self.assertIs(self.tick(), True)
        self.assertIs(self.tick(NOW + 30), True)
        self.assertEqual(self.hook.requests, [])
        # Same second as the newest seeded entry, but a different event.
        self.set_leases((LAPTOP, '192.168.1.51', 'laptop'))
        self.set_log(*history, lease(NOW - 100, LAPTOP, '192.168.1.51'))
        for step in (60, 90, 120):
            self.tick(NOW + step)
        self.assertEqual(self.hook.events, ['new_device'])
        self.assertEqual(self.state.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.run_dir.stat().st_mode & 0o777, 0o700)

    def test_clock_corrections_do_not_replay_or_block_events(self):
        self.enable()
        future = [wan(NOW + 9000, 'is now down'), wan(NOW + 9001, 'is now up')]
        self.set_log(*future)
        self.tick(NOW + 9002, 1000)
        for n in range(3):
            self.tick(NOW + 30 * n, 1030 + 30 * n)
        self.assertEqual(self.hook.requests, [])
        self.set_log(*future, wan(NOW + 70, 'is now down'), wan(NOW + 80, 'is now up'))
        self.tick(NOW + 90, 1120)
        self.assertEqual(self.hook.events, ['wan_restored'])

    def test_two_ticks_without_new_log_lines_reuse_parsed_events(self):
        self.enable()
        self.set_leases((PHONE, '192.168.1.50', 'phone'))
        # Count calls to timeline.parse() across both ticks in one process.
        tl = self.modules / 'cortex/timeline.uc'
        text = tl.read_text()
        text = text.replace('function parse(line) {', 'let parse_calls = 0;\nfunction parse(line) {\n\tparse_calls++;')
        text += '\nexport function parse_calls_count() { return parse_calls; };\n'
        tl.write_text(text)

        log2 = self.base / 'log2'
        log2.write_text(''.join(line + '\n' for line in (
            wan(NOW + 10, 'is now down'), wan(NOW + 20, 'is now up'))))
        script = self.base / 'two_ticks.uc'
        script.write_text(f'''import * as fs from 'fs';
import {{ tick }} from 'cortex.notify';
import * as timeline from 'cortex.timeline';
tick({NOW}, 1000);
let p0 = timeline.parse_calls_count();
fs.writefile({json.dumps(str(self.log_file))}, fs.readfile({json.dumps(str(log2))}));
let a = tick({NOW + 30}, 1030);
let st1 = json(fs.readfile({json.dumps(str(self.state))}));
let p1 = timeline.parse_calls_count();
let b = tick({NOW + 60}, 1060);
let st2 = json(fs.readfile({json.dumps(str(self.state))}));
let p2 = timeline.parse_calls_count();
print(sprintf('%J', {{ a, b, st1, st2, p0, p1, p2 }}));
''')
        r = subprocess.run(self.cmd(str(script)), env=self.env(), capture_output=True, text=True, timeout=20)
        self.assertEqual((r.returncode, r.stderr), (0, ''), r.stdout)
        out = json.loads(r.stdout)
        self.assertTrue(out['a'])
        self.assertTrue(out['b'])
        self.assertEqual(out['p0'], 0)
        self.assertEqual(out['p1'], 2, 'first tick parses the log once')
        self.assertEqual(out['p2'], 2, 'second tick parses no new lines')
        self.assertEqual(out['st1'], out['st2'])
        self.assertEqual(self.hook.events, ['wan_restored'])

    def test_events_older_than_an_hour_are_not_sent(self):
        self.enable()
        self.tick()
        self.set_log(lease(NOW + 10, PHONE))
        self.tick(NOW + 7200)
        self.assertEqual(self.hook.requests, [])

    # ---- events ----

    def test_all_four_events_and_payload(self):
        self.enable(secret=TOKEN)
        self.set_ap(True, NOW)
        self.set_leases((PHONE, '192.168.1.50', 'phone'))
        self.tick()

        self.set_log(wan(NOW + 10, 'is now down'), wan(NOW + 11, 'is now down', 'wan6'))
        self.tick(NOW + 30)
        self.assertEqual(self.hook.requests, [])
        self.set_leases((PHONE, '192.168.1.50', 'phone'), (LAPTOP, '192.168.1.51', 'laptop'))
        self.set_log(wan(NOW + 10, 'is now down'), wan(NOW + 11, 'is now down', 'wan6'),
                     wan(NOW + 250, 'is now up'), wan(NOW + 251, 'is now up', 'wan6'),
                     lease(NOW + 252, PHONE), lease(NOW + 253, LAPTOP, '192.168.1.51'))
        self.set_ap(False, NOW + 250)
        self.set_job('job-1', False, reason='The package manager failed.', error='install', rolled_back=True)
        self.tick(NOW + 260)
        self.set_ap(False, NOW + 280)
        self.tick(NOW + 290)

        docs = {json.loads(body)['event']: json.loads(body) for _, _, body in self.hook.requests}
        self.assertEqual(sorted(self.hook.events), ['ap_offline', 'new_device', 'update_failed', 'wan_restored'])
        for doc in docs.values():
            self.assertEqual(set(doc), {'source', 'host', 'event', 'severity', 'title', 'message', 'timestamp', 'details'})
            self.assertEqual((doc['source'], doc['host']), ('easywrt', 'gateway'))
        self.assertEqual(docs['wan_restored']['details'], {'interface': 'wan', 'outage_seconds': 240})
        self.assertIn('after 4 min', docs['wan_restored']['message'])
        self.assertEqual(docs['wan_restored']['timestamp'],
                         time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(NOW + 250)))
        self.assertEqual(docs['new_device']['details'], {'mac': LAPTOP, 'name': 'laptop', 'ip': '192.168.1.51'})
        self.assertEqual(docs['ap_offline']['details'], {'id': AP, 'name': 'Upstairs'})
        self.assertEqual(docs['ap_offline']['severity'], 'warning')
        self.assertEqual(docs['update_failed']['message'], 'The package manager failed.')
        self.assertEqual(docs['update_failed']['details'],
                         {'from': '1.1.0-r28', 'to': '1.1.0-r29', 'error': 'install', 'rolled_back': True})
        headers = self.hook.requests[0][1]
        self.assertEqual(headers['Authorization'], f'Bearer {TOKEN}')
        self.assertEqual(headers['Content-Type'], 'application/json')

    def test_each_event_can_be_turned_off(self):
        self.enable(wan_restored=False, ap_offline=False, new_device=False, update_failed=False)
        self.set_ap(True, NOW)
        self.tick()
        self.set_log(wan(NOW + 1, 'is now down'), wan(NOW + 9, 'is now up'), lease(NOW + 9, PHONE))
        self.set_job('job-1', False)
        for step in (30, 60, 90):
            self.set_ap(False, NOW + step)
            self.tick(NOW + step)
        self.assertEqual(self.hook.requests, [])
        self.assertEqual(self.queue(), [])

    def test_lost_dhcp_lease_counts_as_an_outage_but_first_connection_does_not(self):
        self.enable()
        self.tick()
        self.set_log(wan(NOW + 1, 'is now up'))
        self.tick(NOW + 30)
        self.assertEqual(self.hook.requests, [])
        self.set_log(wan(NOW + 1, 'is now up'), wan(NOW + 40, 'has lost the connection'), wan(NOW + 55, 'is now up'))
        self.tick(NOW + 60)
        self.assertEqual(self.hook.events, ['wan_restored'])

    def test_wwan_backup_outage_triggers_wan_restored(self):
        self.enable()
        self.tick()
        self.set_log(wan(NOW + 10, 'is now down', 'wwan_backup'), wan(NOW + 40, 'is now up', 'wwan_backup'))
        self.tick(NOW + 50)
        self.assertEqual(self.hook.events, ['wan_restored'])
        doc = json.loads(self.hook.requests[0][2])
        self.assertEqual(doc['details'], {'interface': 'wwan_backup', 'outage_seconds': 30})

    def test_access_point_needs_two_fresh_failures(self):
        self.enable()
        self.set_ap(True, NOW)
        self.tick()
        self.set_ap(False, NOW + 30)
        self.tick(NOW + 30)
        self.tick(NOW + 60)   # the same failed check read twice
        self.set_ap(True, NOW + 90)
        self.tick(NOW + 90)
        self.set_ap(False, NOW + 120)
        self.tick(NOW + 120)
        self.tick(NOW + 600)  # polling stopped: stale, not offline
        self.assertEqual(self.hook.requests, [])
        self.set_ap(False, NOW + 630)
        self.tick(NOW + 630)
        self.assertEqual(self.hook.requests, [], 'stale poll must reset consecutive miss count')
        self.set_ap(False, NOW + 660)
        self.tick(NOW + 660)
        self.assertEqual(self.hook.events, ['ap_offline'])

    def test_ap_alert_marker_follows_config(self):
        marker = self.root / 'tmp/easywrt-ap-alerts'
        self.assertIs(self.tick(), False)
        self.assertFalse(marker.exists())
        self.enable()
        self.assertIs(self.tick(), True)
        self.assertTrue(marker.exists())
        self.enable(ap_offline=False)
        self.assertIs(self.tick(), True)
        self.assertFalse(marker.exists())

    def test_ap_alert_marker_never_follows_a_link(self):
        marker = self.root / 'tmp/easywrt-ap-alerts'
        target = self.base / 'outside'
        target.write_text('keep')
        marker.symlink_to(target)
        self.enable()
        self.assertIs(self.tick(), True)
        self.assertEqual(target.read_text(), 'keep')
        self.assertTrue(marker.is_symlink())
        marker.unlink()
        self.assertIs(self.tick(), True)
        self.assertEqual(marker.read_text(), '1\n')
        self.assertEqual(marker.stat().st_mode & 0o777, 0o600)

    def test_known_devices_come_from_existing_records(self):
        cache = self.root / 'etc/cortex-clientid/cache.json'
        cache.write_text(json.dumps({'clients': {PHONE.upper(): {}}}))
        self.enable()
        with self.config.open('a') as f:
            f.write(f"\nconfig host 'printer'\n\toption mac '02:00:00:00:00:03'\n")
        self.uptime(60)
        self.tick()
        self.set_log(lease(NOW + 1, PHONE), lease(NOW + 2, '02:00:00:00:00:03'), lease(NOW + 3, LAPTOP))
        self.tick(NOW + 30)
        self.assertEqual([json.loads(b)['details']['mac'] for _, _, b in self.hook.requests], [LAPTOP])

    def test_devices_rejoining_after_a_boot_are_learned_quietly(self):
        self.enable()
        self.uptime(60)
        self.tick()
        self.set_log(lease(NOW + 1, PHONE))
        self.tick(NOW + 30)
        self.uptime(3700)
        self.set_log(lease(NOW + 1, PHONE), lease(NOW + 3640, PHONE), lease(NOW + 3641, LAPTOP))
        self.tick(NOW + 3650)
        self.assertEqual([json.loads(b)['details']['mac'] for _, _, b in self.hook.requests], [LAPTOP])

    def test_failed_update_checks_ignore_an_unreachable_feed(self):
        self.enable()
        self.tick()
        state = self.root / 'etc/easywrt/update.json'
        for step, error in ((30, 'unreachable'), (60, 'signature'), (90, 'unreachable'), (120, 'signature')):
            state.write_text(json.dumps({'status': 'error', 'error': error}))
            self.tick(NOW + step)
        self.assertEqual(self.hook.events, ['update_failed'])
        self.assertEqual(json.loads(self.hook.requests[0][2])['details'], {'error': 'signature'})
        self.set_job('job-ok', True)
        self.tick(NOW + 150)
        self.assertEqual(len(self.hook.requests), 1)

    # ---- dedup, queue, retry ----

    def test_flapping_wan_is_deduplicated_within_the_cooldown(self):
        self.enable()
        self.tick()
        lines = []
        for n in range(5):
            lines += [wan(NOW + 60 * n + 1, 'is now down'), wan(NOW + 60 * n + 20, 'is now up')]
            self.set_log(*lines)
            self.tick(NOW + 60 * n + 30)
        self.assertEqual(self.hook.events, ['wan_restored'])
        lines += [wan(NOW + 1000, 'is now down'), wan(NOW + 1010, 'is now up')]
        self.set_log(*lines)
        self.tick(NOW + 1020)
        self.assertEqual(self.hook.events, ['wan_restored'] * 2)

    def test_events_during_an_outage_are_delivered_when_wan_returns(self):
        self.enable()
        self.set_ap(True, NOW)
        self.tick()
        port, handler = self.hook.server_port, self.hook
        handler.shutdown()
        handler.server_close()
        self.set_log(wan(NOW + 1, 'is now down'), lease(NOW + 2, PHONE))
        for step in (30, 60, 90, 180, 330):
            self.set_ap(False, NOW + step)
            self.tick(NOW + step)
        self.assertEqual([i['event'] for i in self.queue()], ['new_device', 'ap_offline'])
        self.assertEqual({i['tries'] for i in self.queue()}, {0}, 'an outage must not use up attempts')
        status = self.rpc('status')
        self.assertEqual((status['queued'], status['last']['ok'], status['last']['error']), (2, False, 'connect'))
        attempts = len(self.argv.read_text().splitlines())
        self.tick(NOW + 340)
        self.assertEqual(len(self.argv.read_text().splitlines()), attempts, 'retry waits for the backoff')

        class Again(Webhook):
            def __init__(inner):
                ThreadingHTTPServer.__init__(inner, ('127.0.0.1', port), Handler)
                inner.requests, inner.status, inner.location = [], 200, None
                threading.Thread(target=inner.serve_forever, daemon=True).start()
        self.hook = Again()
        self.addCleanup(self.hook.server_close)
        self.addCleanup(self.hook.shutdown)
        self.set_log(wan(NOW + 1, 'is now down'), lease(NOW + 2, PHONE), wan(NOW + 341, 'is now up'))
        self.tick(NOW + 345)
        self.assertEqual(self.hook.events, ['new_device', 'ap_offline', 'wan_restored'])
        self.assertEqual(self.queue(), [])
        self.tick(NOW + 700)
        self.assertEqual(len(self.hook.requests), 3)

    def test_retries_respect_event_and_destination_changes(self):
        self.enable(secret=TOKEN)
        self.hook.status = 500
        self.tick()
        self.set_log(lease(NOW + 1, PHONE))
        self.tick(NOW + 30)
        self.assertTrue(self.queue())
        self.enable(new_device=False)
        self.tick(NOW + 330)
        self.assertFalse(self.queue())
        self.assertEqual(len(self.hook.requests), 1)
        self.assertTrue(self.enable(self.hook.url + '/next')['has_secret'])
        self.assertFalse(self.state.exists())
        self.assertFalse(self.enable('https://example.org/hook')['has_secret'])
        self.assertTrue(self.enable(secret=TOKEN)['has_secret'])

    def test_queue_attempts_and_age_are_bounded(self):
        self.enable()
        self.hook.status = 500
        self.tick()
        self.set_log(*[lease(NOW + 1, f'02:00:00:00:01:{n:02x}') for n in range(40)])
        self.tick(NOW + 30)
        queue = self.queue()
        self.assertEqual(len(queue), 32)
        self.assertEqual(queue[-1]['details']['mac'], '02:00:00:00:01:27')
        self.assertEqual(len(self.hook.requests), 1, 'one failure ends the round')
        for n in range(1, 9):
            self.tick(NOW + 30 + 301 * n)
        self.assertEqual(len(self.queue()), 31, 'dropped after eight answers')
        self.tick(NOW + 90000)
        self.assertEqual(self.queue(), [])

    # ---- webhook safety ----

    def test_url_validation(self):
        good = ['https://ntfy.sh/topic', 'https://hooks.example.com:8443/a/b?c=d&e=%20', 'https://[2001:db8::1]/x',
                'http://192.168.1.10:8123/api/webhook/abc', 'http://10.0.0.2', 'http://172.31.0.1/x',
                'http://100.100.1.1/x', 'http://[fd00::5]:80/x', 'http://ntfy/alerts', 'http://ha.home.arpa/x',
                'http://homeassistant.local:8123/x']
        for url in good:
            with self.subTest(url=url):
                self.assertTrue(self.rpc('save', enabled=False, url=url)['ok'])
                self.assertEqual(self.rpc('status')['url'], url)
        bad = ['file:///etc/passwd', 'gopher://10.0.0.1/', 'ftp://10.0.0.1/', 'HTTPS//x', 'https://', 'javascript:1',
               'https://user:pass@example.com/', 'https://example.com/a b', 'https://example.com/"\nurl="file:///x',
               'https://example.com/\\', 'https://example.com/\0', 'https://example.com:0/', 'https://example.com:99999/',
               'https://example.com/\n', 'https://example.com/#x', 'https://example.com/' + 'a' * 1024, 7]
        for url in bad:
            with self.subTest(url=url):
                self.assertEqual(self.rpc('save', enabled=True, url=url), {'ok': False, 'error': 'url'})
        for url in ('http://example.com/x', 'http://8.8.8.8/x', 'http://172.32.0.1/', 'http://134744072/',
                    'http://[2001:db8::1]/', 'http://[::ffff:8.8.8.8]/', 'http://0x08080808/'):
            with self.subTest(url=url):
                self.assertEqual(self.rpc('save', enabled=True, url=url), {'ok': False, 'error': 'insecure'})
        self.assertEqual(self.rpc('save', enabled=True, url=''), {'ok': False, 'error': 'url_required'})
        self.assertEqual(self.rpc('status')['url'], good[-1], 'rejected settings change nothing')

    def test_secret_is_private_and_never_exposed(self):
        self.assertTrue(self.enable(secret=TOKEN)['has_secret'])
        self.assertEqual(self.secret.read_text(), TOKEN)
        self.assertEqual(self.secret.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(TOKEN, self.config.read_text())
        self.assertTrue(self.rpc('test')['ok'])
        argv = self.argv.read_text()
        self.assertNotIn(TOKEN, argv)
        self.assertNotIn(self.hook.url, argv)
        self.assertEqual(argv.split()[:2], ['-q', '--config'])
        self.assertEqual((self.base / 'curl.modes').read_text().split(), ['drwx------', '-rw-------', '-rw-------'])
        config = (self.base / 'curl.config').read_text()
        self.assertIn(f'header = "Authorization: Bearer {TOKEN}"', config)
        for line in ('proto = "=http"', 'max-redirs = 0', 'connect-timeout = 4', 'max-time = 8', 'max-filesize = 65536'):
            self.assertIn(line, config)
        self.assertNotIn('location', config)
        self.assertNotIn('insecure', config)
        for path in self.run_dir.rglob('*'):
            self.assertTrue(path.is_file(), path)
            self.assertNotIn(TOKEN, path.read_text())

        self.assertTrue(self.enable()['has_secret'], 'blank keeps the saved token')
        self.assertEqual(self.secret.read_text(), TOKEN)
        for bad in ('with space', 'quote"', 'back\\slash', 'line\nbreak', 'x' * 513):
            reply = self.rpc('save', enabled=True, url=self.hook.url, secret=bad)
            self.assertEqual(reply, {'ok': False, 'error': 'secret'})
        self.assertEqual(self.secret.read_text(), TOKEN)
        self.secret.chmod(0o644)
        self.assertFalse(self.rpc('status')['has_secret'], 'a readable token file is not used')
        self.assertFalse(self.enable(clear_secret=True)['has_secret'])
        self.assertFalse(self.secret.exists())
        self.assertTrue(self.rpc('test')['ok'])
        self.assertNotIn('Authorization', self.hook.requests[-1][1])

    def test_test_notification_reports_the_result(self):
        self.assertEqual(self.rpc('test'), {'ok': False, 'error': 'url_required'})
        self.enable(enabled=False)
        self.assertEqual(self.rpc('test'), {'ok': True, 'status': 200})
        self.assertEqual(self.hook.events, ['test'])
        last = self.rpc('status')['last']
        self.assertEqual((last['ok'], last['status'], last['event']), (True, 200, 'test'))
        for code, error in ((401, 'http'), (500, 'http')):
            self.hook.status = code
            self.assertEqual(self.rpc('test'), {'ok': False, 'status': code, 'error': error})
        other = Webhook()
        self.addCleanup(other.server_close)
        self.addCleanup(other.shutdown)
        self.hook.status, self.hook.location = 307, other.url
        self.assertEqual(self.rpc('test'), {'ok': False, 'status': 307, 'error': 'redirect'})
        self.assertEqual(other.requests, [], 'redirects are not followed')
        self.enable(url='http://127.0.0.1:1/', enabled=False)
        self.assertEqual(self.rpc('test'), {'ok': False, 'error': 'connect'})
        for rc, error in ((6, 'dns'), (28, 'timeout'), (60, 'tls'), (56, 'transport')):
            self.script(self.curl, f'printf 000; exit {rc}')
            self.assertEqual(self.rpc('test'), {'ok': False, 'error': error})
        self.curl.unlink()
        self.assertEqual(self.rpc('test'), {'ok': False, 'error': 'curl_missing'})
        self.assertFalse(self.rpc('status')['curl'])

    def test_leftovers_of_an_interrupted_request_do_not_block_the_next(self):
        self.enable()
        stale = self.run_dir / 'req-test'
        stale.mkdir(parents=True, mode=0o700)
        self.run_dir.chmod(0o700)
        (stale / 'curl.new').write_text(TOKEN)
        self.assertTrue(self.rpc('test')['ok'])
        self.assertFalse(stale.exists())

    # ---- service ----

    def test_save_controls_the_service_and_forgets_old_state(self):
        self.enable()
        self.assertEqual(self.service_log.read_text().split(), ['enable', 'restart'])
        self.tick()
        self.assertTrue(self.state.exists())
        self.enable()
        self.assertTrue(self.state.exists(), 'changing settings keeps the cursor')
        self.assertTrue(self.rpc('save', enabled=False, url=self.hook.url)['ok'])
        self.assertEqual(self.service_log.read_text().split()[-2:], ['stop', 'disable'])
        self.assertFalse(self.state.exists())
        self.script(self.root / 'etc/init.d/easywrt-notify', 'exit 1')
        self.assertEqual(self.rpc('save', enabled=True, url=self.hook.url), {'ok': False, 'error': 'service'})

    def test_daemon_stops_promptly_and_leaves_no_request_files(self):
        self.enable(secret=TOKEN)
        proc = subprocess.Popen(self.cmd(str(self.daemon)), env=self.env(), stderr=subprocess.PIPE, text=True)
        try:
            deadline = time.monotonic() + 10
            while not self.state.exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue(self.state.exists())
            proc.send_signal(signal.SIGTERM)
            _, err = proc.communicate(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        self.assertEqual((proc.returncode, err), (0, ''))
        self.assertEqual(list(self.run_dir.glob('req-*')), [])

    def test_init_script_starts_only_when_configured(self):
        init = (OVERLAY / 'etc/init.d/easywrt-notify').read_text().replace('/var/run/', f'{self.root}/var/run/')
        script = self.base / 'init.sh'
        harness = '''
uci() { case "$3" in *.enabled) echo "$ENABLED";; *.url) echo "$URL";; esac; }
for f in procd_open_instance procd_set_param procd_close_instance procd_add_reload_trigger; do
    eval "$f() { echo $f \\"\\$@\\"; }"
done
'''
        script.write_text(harness + init + '\n"$1"\n')

        def run(action, enabled, url):
            return subprocess.run(['/bin/sh', str(script), action], capture_output=True, text=True, check=True,
                                  env={**os.environ, 'ENABLED': enabled, 'URL': url}).stdout
        self.run_dir.mkdir()
        for enabled, url in (('0', 'https://example.com'), ('1', ''), ('', '')):
            self.state.write_text('{}')
            self.assertEqual(run('start_service', enabled, url), '')
            self.assertFalse(self.state.exists())
        self.state.write_text('{}')
        self.assertIn('command /usr/sbin/easywrt-notify', run('start_service', '1', 'https://example.com'))
        self.assertTrue(self.state.exists())
        (self.run_dir / 'req-daemon').mkdir()
        (self.run_dir / 'req-daemon/curl').write_text(TOKEN)
        run('service_stopped', '1', 'https://example.com')
        self.assertFalse((self.run_dir / 'req-daemon').exists())
        self.assertTrue(self.state.exists(), 'a restart keeps the cursor')


    def test_all_ucode_builds_compile_and_load_notify(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                syntax = subprocess.run(self.cmd('-c', '-o', os.devnull, str(self.daemon), exe=exe),
                                        cwd=self.root, env=self.env(),
                                        capture_output=True, text=True, timeout=20)
                self.assertEqual((syntax.returncode, syntax.stderr), (0, ''), syntax.stdout)
                r = subprocess.run(
                    self.cmd('-e', f'let p = loadfile("{self.rpc_plugin}")(); '
                             'print(p["easywrt.notify"].status.call({ args: {} }));', exe=exe),
                    env=self.env(), capture_output=True, text=True, timeout=20)
                self.assertEqual((r.returncode, r.stderr), (0, ''), r.stdout)
                st = json.loads(r.stdout)
                self.assertEqual(st['enabled'], False)
                self.assertEqual(st['url'], '')


class NotifyBoundaryTest(unittest.TestCase):
    def test_acl_and_defaults(self):
        acl = json.loads((OVERLAY / 'usr/share/rpcd/acl.d/easywrt-notify.json').read_text())['easywrt-notify']
        self.assertEqual(acl['read'], {'ubus': {'easywrt.notify': ['status']}})
        self.assertEqual(acl['write'], {'ubus': {'easywrt.notify': ['save', 'test']}})
        self.assertIn("option enabled '0'", (OVERLAY / 'etc/config/easywrt-notify').read_text())


if __name__ == '__main__':
    unittest.main()
