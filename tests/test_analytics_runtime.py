"""Isolated host runtime smoke test for the optional analytics add-on (r25).

Runs the real ucode ES modules copied into a private temporary root. Only
absolute fixture paths and the host uid ownership check are substituted, so
no state or marker file is written outside the temporary directory.
"""
import json
import os
import re
import shlex
import shutil
import socket
import struct
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
UCODE = ROOT / '.work/ctest25/ucode'
CORTEX = ROOT / 'overlay/usr/share/ucode/cortex'
SERVICE = ROOT / 'overlay/usr/libexec/easywrt-analytics.uc'
BINS = [UCODE] if UCODE.is_file() and (UCODE.parent / 'fs.so').exists() else []


def make_geoip(etc_dir):
    # EWGEO2 boundary list: 1.1.1.1 AU, 8.8.8.8 US, unknown elsewhere.
    starts = ['1.1.1.1', '1.1.1.2', '8.8.8.8', '8.8.8.9']
    data = (b'EWGEO2\0\0' + struct.pack('>IIB', len(starts), 0, 2) + b'AUUS' +
            b''.join(socket.inet_aton(s) for s in starts) + bytes([1, 0, 2, 0]))
    path = etc_dir / 'geoip.bin'
    path.write_bytes(data)
    path.chmod(0o600)


def rewrite(text, mapping):
    for old, new in sorted(mapping.items(), key=lambda item: -len(item[0])):
        text = text.replace(old, str(new))
    uid = os.getuid()
    return (text.replace('st.uid == 0', f'st.uid == {uid}')
                .replace('st.uid != 0', f'st.uid != {uid}')
                .replace('?.uid == 0', f'?.uid == {uid}'))


class Sandbox:
    def __init__(self, base):
        self.base = Path(base).resolve()
        self.root = self.base / 'root'
        self.modules = self.root / 'usr/share/ucode/cortex'
        self.service = self.root / 'usr/libexec/easywrt-analytics.uc'
        self.etc_dir = self.root / 'etc/easywrt-analytics'
        self.ram_dir = self.root / 'tmp/easywrt-analytics'
        self.activity_dir = self.root / 'etc/easywrt-activity'
        self.logread = self.root / 'sbin/logread'
        self.log_fixture = self.base / 'logread.fixture'
        self.called = self.base / 'logread.called'
        self.proc = self.root / 'proc/net'
        self.conntrack = self.proc / 'nf_conntrack'

        self.modules.mkdir(parents=True)
        self.service.parent.mkdir(parents=True, exist_ok=True)
        (self.root / 'etc').mkdir(parents=True, exist_ok=True)
        (self.root / 'tmp').mkdir(parents=True, exist_ok=True)
        self.proc.mkdir(parents=True, exist_ok=True)
        (self.root / 'proc/uptime').write_text('5000.00 20.00\n')
        self.boot_id = self.root / 'proc/boot_id'
        self.boot_id.parent.mkdir(parents=True, exist_ok=True)
        self.boot_id.write_text('boot-1\n')
        self.logread.parent.mkdir(parents=True, exist_ok=True)
        (self.root / 'sys/class/block').mkdir(parents=True, exist_ok=True)

        mapping = {
            '/usr/share/ucode/cortex/eventhistory.uc': self.modules / 'eventhistory.uc',
            '/usr/libexec/easywrt-storage.uc': self.root / 'usr/libexec/easywrt-storage.uc',
            '/etc/easywrt-analytics': self.etc_dir,
            '/etc/easywrt-activity': self.activity_dir,
            '/tmp/easywrt-analytics': self.ram_dir,  # noqa: S108
            '/tmp/easywrt-log-drive': self.root / 'tmp/easywrt-log-drive',  # noqa: S108
            '/sbin/logread': self.logread,
            '/proc/net/': str(self.proc) + '/',
            '/proc/uptime': self.root / 'proc/uptime',
            '/proc/sys/kernel/random/boot_id': self.boot_id,
            '/sys/': str(self.root / 'sys') + '/',
        }
        for src in sorted(CORTEX.glob('*.uc')):
            (self.modules / src.name).write_text(rewrite(src.read_text(), mapping))
        self.service.write_text(rewrite(SERVICE.read_text(), mapping))

        self.log_fixture.write_text('')
        self.logread.write_text(
            '#!/bin/sh\n'
            f'printf called > {shlex.quote(str(self.called))}\n'
            f'cat {shlex.quote(str(self.log_fixture))}\n')
        self.logread.chmod(0o700)
        # The real sync flushes the whole machine and can outlast a test timeout.
        self.bin = self.base / 'bin'
        self.bin.mkdir()
        (self.bin / 'sync').write_text('#!/bin/sh\n')
        (self.bin / 'sync').chmod(0o700)
        for name in ('nf_conntrack', 'ip_conntrack', 'fib_trie', 'if_inet6'):
            (self.proc / name).write_text('')

        # Guard against a missed path rewrite writing outside the sandbox.
        for path in list(self.modules.glob('*.uc')) + [self.service]:
            text = path.read_text()
            for prefix in ('/etc/easywrt-analytics', '/etc/easywrt-activity',
                           '/tmp/easywrt-analytics', '/tmp/easywrt-log-drive',  # noqa: S108
                           '/sbin/logread', '/proc/net/',
                           '/usr/share/ucode/cortex/eventhistory.uc'):
                self.assert_absent(text, prefix, path)

    @staticmethod
    def assert_absent(text, needle, path):
        if ("'" + needle) in text or ('"' + needle) in text:
            raise AssertionError(f'unrewritten path {needle!r} in {path}')

    def env(self):
        env = os.environ.copy()
        env['TZ'] = 'UTC'
        env['PATH'] = f"{self.bin}{os.pathsep}{env['PATH']}"
        return env

    def cmd(self, *args):
        return [str(UCODE), '-L', str(UCODE.parent / '*.so'),
                '-L', str(self.root / 'usr/share/ucode' / '*.uc'), *args]

    def run_expr(self, expr, timeout=8):
        result = subprocess.run(self.cmd('-e', expr), env=self.env(),
                                capture_output=True, text=True, timeout=timeout)
        if result.returncode != 0:
            raise AssertionError(f'ucode failed ({result.returncode}): {result.stderr}')
        return json.loads(result.stdout.strip().splitlines()[-1])

    def start_service(self):
        return subprocess.Popen(self.cmd(str(self.service)), env=self.env(),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True)

    def wait_for(self, predicate, timeout=6):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if predicate():
                return
            time.sleep(0.05)
        raise AssertionError('timed out waiting for runtime state')

    def stop_service(self, proc, marker=None):
        if marker is not None and marker.exists():
            marker.unlink()
        try:
            out, err = proc.communicate(timeout=6)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                out, err = proc.communicate(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                out, err = proc.communicate()
                raise AssertionError('service did not exit') from None
        if proc.returncode != 0:
            raise AssertionError(f'service exited {proc.returncode}: {err}')
        return err


USB_ID = '11111111-2222-3333-4444-555555555555'


def fast_service(fx):
    text = fx.service.read_text()
    text = text.replace('sleep(1000)', 'sleep(20)')
    text = text.replace('const INTERVAL = 30;', 'const INTERVAL = 2;')
    fx.service.write_text(text)


def setup_usb(fx, present):
    point = fx.root / 'tmp/easywrt-log-drive/volume'
    point.mkdir(parents=True, mode=0o700)
    flag = fx.base / 'present'
    if present:
        flag.write_text('1')
    (fx.root / 'sys/class/block/sda/device').mkdir(parents=True, exist_ok=True)
    (fx.root / 'sys/serial').write_text('SER1')
    (fx.modules / 'usb.uc').write_text(f"""import * as fs from 'fs';
export function scan() {{
 if (!fs.access('{flag}')) return {{media:{{}},volumes:[]}};
 let s = fs.stat('{point}'), d = s.dev.major + ':' + s.dev.minor;
 return {{managed: '99:' + d, volumes: [], media: {{
  '{USB_ID}': {{path: '{point}', dev: d, identity: 'sda1:' + d + ':5:1000:ext4:{USB_ID}'}}
 }}}};
}};
export function change() {{ return {{error: 'x'}}; }};
export function detectUSB() {{ return {{}}; }};
""")
    fx.etc_dir.mkdir(mode=0o700, exist_ok=True)
    fx.activity_dir.mkdir(mode=0o700, exist_ok=True)
    approval = fx.activity_dir / 'reattach.json'
    approval.write_text(json.dumps({'id': USB_ID, 'identity': f'SER1:1000:ext4:{USB_ID}'}))
    approval.chmod(0o600)
    return point, flag


def marker(path, text='1'):
    path.parent.mkdir(mode=0o700, exist_ok=True)
    path.write_text(text)
    path.chmod(0o600)


def seed_events(path, events):
    path.parent.mkdir(mode=0o700, exist_ok=True)
    path.write_text(json.dumps(events))
    path.chmod(0o600)


def old_event(time_value, action):
    return {'time': time_value, 'category': 'system', 'device': 'router',
            'action': action, 'detail': '', 'signal': None, 'source': 'timeline'}


@unittest.skipUnless(BINS, 'requires local .work/ctest25/ucode with fs.so')
class AnalyticsRuntimeTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.fx = Sandbox(self._tmp.name)

    def test_actual_imports_and_disabled_startup_write_nothing(self):
        types = self.fx.run_expr('''
import * as store from 'cortex.analyticsstore';
import * as history from 'cortex.eventhistory';
import * as timeline from 'cortex.timeline';
import * as regional from 'cortex.regional';
import * as geoip from 'cortex.geoip';
print(sprintf('%J', {
  store: [type(store.read), type(store.write), type(store.restore), type(store.checkpoint)],
  history: [type(history.history), type(history.capture)],
  timeline: [type(timeline.recent), type(timeline.snapshot)],
  regional: [type(regional.sample), type(regional.summary)],
  geoip: [type(geoip.lookup), type(geoip.available)]
}));
''')
        self.assertEqual(types, {
            'store': ['function'] * 4,
            'history': ['function'] * 2,
            'timeline': ['function'] * 2,
            'regional': ['function'] * 2,
            'geoip': ['function'] * 2,
        })
        # Module imports and a snapshot without markers must not create state.
        self.fx.called.unlink(missing_ok=True)
        snap = self.fx.run_expr(
            "import * as t from 'cortex.timeline'; print(sprintf('%J', t.snapshot()));")
        self.assertIsInstance(snap.pop('time'), int)
        self.assertEqual(snap, {'events': [], 'persistent': False, 'truncated': False})
        self.assertFalse(self.fx.ram_dir.exists())
        self.assertFalse(self.fx.etc_dir.exists())

        # Actual sampler script exits immediately when no marker exists.
        self.fx.called.unlink(missing_ok=True)
        proc = self.fx.start_service()
        try:
            out, err = proc.communicate(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        self.assertEqual(proc.returncode, 0, err)
        self.assertEqual(out, '')
        self.assertFalse(self.fx.called.exists())
        self.assertFalse(self.fx.ram_dir.exists())
        self.assertFalse(self.fx.etc_dir.exists())

        # An existing but empty marker directory still leaves collection off.
        self.fx.etc_dir.mkdir(mode=0o700)
        proc = self.fx.start_service()
        try:
            out, err = proc.communicate(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        self.assertEqual(proc.returncode, 0, err)
        self.assertFalse(self.fx.called.exists())
        self.assertFalse(self.fx.ram_dir.exists())
        self.assertEqual(list(self.fx.etc_dir.iterdir()), [])

    def test_event_persistence_restart_and_snapshot(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        marker = self.fx.etc_dir / 'events.enabled'
        marker.write_text('1\n')
        marker.chmod(0o600)
        lines = [
            'Mon Jan  1 10:00:00 2026 daemon.info hostapd: wlan0: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff signal -55 dBm',
            'Mon Jan  1 10:00:00 2026 daemon.info hostapd: wlan0: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff signal -55 dBm',
            "Mon Jan  1 10:00:01 2026 daemon.notice netifd: Interface 'wan' is up",
            'Mon Jan  1 10:00:02 2026 daemon.err evil: token=supersecret',
        ]
        self.fx.log_fixture.write_text('\n'.join(lines) + '\n')

        proc = self.fx.start_service()
        flash = self.fx.etc_dir / 'events.json'
        ram = self.fx.ram_dir / 'events.json'
        try:
            self.fx.wait_for(lambda: flash.exists() and json.loads(flash.read_text()))
            self.fx.stop_service(proc, marker)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()

        stored = json.loads(flash.read_text())
        self.assertEqual(len(stored), 2)
        self.assertEqual([e['action'] for e in stored], ['Connected', 'WAN up'])
        self.assertEqual(stored[0]['time'], 1767261600)
        self.assertEqual(stored[0]['signal'], -55)
        self.assertEqual(stored[0]['device'], 'aa:bb:cc:dd:ee:ff')
        self.assertNotIn('supersecret', flash.read_text())
        self.assertEqual(flash.stat().st_mode & 0o777, 0o600)
        self.assertEqual(ram.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.fx.ram_dir.stat().st_mode & 0o777, 0o700)
        self.assertEqual(sorted(p.name for p in self.fx.etc_dir.iterdir()), ['.sampler.lock', 'events.json', 'states.json'])

        # timeline.snapshot exposes persisted history only with the marker.
        self.fx.log_fixture.write_text('')
        marker.write_text('1\n')
        marker.chmod(0o600)
        snap = self.fx.run_expr(
            "import * as t from 'cortex.timeline'; print(sprintf('%J', t.snapshot()));")
        self.assertTrue(snap['persistent'])
        self.assertFalse(snap['truncated'])
        self.assertEqual([e['action'] for e in snap['events']], ['WAN up', 'Connected'])

        # Simulate reboot: RAM is gone, the service restores flash before capture.
        shutil.rmtree(self.fx.ram_dir)
        self.fx.log_fixture.write_text('')
        proc = self.fx.start_service()
        try:
            self.fx.wait_for(lambda: ram.exists() and json.loads(ram.read_text()))
            self.fx.wait_for(lambda: len(json.loads(flash.read_text())) == 2)
            self.fx.stop_service(proc, marker)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        self.assertEqual([e['action'] for e in json.loads(ram.read_text())],
                         ['Connected', 'WAN up'])
        self.assertEqual([e['action'] for e in json.loads(flash.read_text())],
                         ['Connected', 'WAN up'])

    def test_history_days_limit_and_default_unchanged(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker(self.fx.etc_dir / 'events.enabled')
        history = self.fx.etc_dir / 'history.json'
        now = int(time.time())
        day = now // 86400 * 86400

        def set_days(value):
            if value is None:
                if history.exists():
                    history.unlink()
                return
            history.write_text(json.dumps({'days': value}))
            history.chmod(0o600)

        old = old_event(now - 40 * 86400, 'WAN up')
        recent = old_event(now - 3600, 'Connected')
        events_expr = ("import * as h from 'cortex.eventhistory';"
                       f"print(sprintf('%J', h.merge([{json.dumps(old)}, {json.dumps(recent)}], [])));")
        self.assertEqual([e['action'] for e in self.fx.run_expr(events_expr)],
                         ['WAN up', 'Connected'])
        set_days(7)
        self.assertEqual([e['action'] for e in self.fx.run_expr(events_expr)],
                         ['Connected'])
        set_days(5)
        self.assertEqual([e['action'] for e in self.fx.run_expr(events_expr)],
                         ['WAN up', 'Connected'])

        bucket = {'US': {'direct': 5, 'vpn': 0, 'unknown': 0, 'connections': 1, 'devices': {}}}
        saved = {'v': 1, 'since': day - 80 * 86400, 'hourly': {},
                 'daily': {str(day - 80 * 86400): bucket, str(day - 3 * 86400): bucket}}
        regional_expr = ("import * as r from 'cortex.regional';"
                         f"print(sprintf('%J', r.merge({json.dumps(saved)}, {{v: 1, since: 0, hourly: {{}}, daily: {{}}}})));")
        set_days(None)
        self.assertEqual(sorted(self.fx.run_expr(regional_expr)['daily'].keys()),
                         sorted([str(day - 80 * 86400), str(day - 3 * 86400)]))
        set_days(7)
        self.assertEqual(list(self.fx.run_expr(regional_expr)['daily'].keys()),
                         [str(day - 3 * 86400)])

        mac = 'aa:bb:cc:dd:ee:ff'
        old_t = now - 40 * 86400
        recent_t = now - 3 * 86400
        client = {'name': 'Phone', 'online': True, 'ip': '192.168.1.2', 'since': old_t}
        states = {'v': 1, 'first': old_t, 'last': recent_t,
                  'key': {'clients': {mac: client}, 'aps': {}},
                  'd': [{'t': old_t, 'c': {mac: client}, 'a': {}},
                        {'t': recent_t, 'c': {mac: {'name': 'Phone', 'online': False, 'ip': '192.168.1.2', 'since': old_t}}, 'a': {}}]}
        states_path = self.fx.ram_dir / 'states.json'
        capture_expr = ("import * as d from 'cortex.devicestate';"
                        f"print(sprintf('%J', d.capture({now})));")

        def seed_states():
            seed_events(states_path, states)

        set_days(None)
        seed_states()
        self.fx.run_expr(capture_expr)
        kept = [d['t'] for d in json.loads(states_path.read_text())['d']]
        self.assertIn(old_t, kept)
        set_days(7)
        seed_states()
        self.fx.run_expr(capture_expr)
        aged = json.loads(states_path.read_text())
        self.assertTrue(all(d['t'] >= now - 7 * 86400 for d in aged['d']))
        self.assertNotIn(old_t, [d['t'] for d in aged['d']])

    def test_clear_history_does_not_return_after_sampler_restart(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker(self.fx.etc_dir / 'events.enabled')
        old = old_event(int(time.time()) - 3600, 'WAN up')
        seed_events(self.fx.ram_dir / 'events.json', [old])
        seed_events(self.fx.etc_dir / 'events.json', [old])
        for folder in (self.fx.ram_dir, self.fx.etc_dir):
            seed_events(folder / 'regions.json', {'v': 1, 'since': 1, 'hourly': {}, 'daily': {}})
            seed_events(folder / 'states.json', {'v': 1, 'first': 1, 'last': 1,
                                                 'key': {'clients': {}, 'aps': {}}, 'd': []})
        self.fx.log_fixture.write_text('')
        proc = self.fx.start_service()
        try:
            self.fx.wait_for(lambda: (self.fx.etc_dir / 'events.json').exists())
            self.fx.stop_service(proc)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        cleared = self.fx.run_expr(
            "import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.clear(false)));")
        self.assertEqual(cleared, {'ok': True})
        for folder in (self.fx.ram_dir, self.fx.etc_dir):
            for name in ('events.json', 'regions.json', 'states.json'):
                self.assertFalse((folder / name).exists())
        proc = self.fx.start_service()
        try:
            self.fx.wait_for(lambda: (self.fx.etc_dir / 'events.json').exists())
            self.fx.stop_service(proc)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        for folder in (self.fx.ram_dir, self.fx.etc_dir):
            path = folder / 'events.json'
            if path.exists():
                self.assertNotIn('WAN up', path.read_text())


    def test_clear_and_days_change_invalidate_recorder_caches(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker(self.fx.etc_dir / 'events.enabled')
        now = int(time.time())
        day = now // 86400 * 86400
        old = old_event(now - 3600, 'WAN up')
        new = old_event(now, 'Connected')
        seed_events(self.fx.ram_dir / 'events.json', [old])
        seed_events(self.fx.etc_dir / 'events.json', [old])
        self.fx.log_fixture.write_text('')

        out = self.fx.run_expr(f"""
import * as s from 'cortex.analyticsstore';
import * as t from 'cortex.timeline';
let before = map(t.snapshot().events, e => e.action);
let cleared = s.clear(false);
let wrote = s.write('events', [{json.dumps(new)}]);
let after = map(t.snapshot().events, e => e.action);
print(sprintf('%J', {{ before: before, cleared: cleared, wrote: wrote, after: after }}));
""")
        self.assertIn('WAN up', out['before'])
        self.assertEqual(out['cleared'], {'ok': True})
        self.assertTrue(out['wrote'])
        self.assertNotIn('WAN up', out['after'])
        self.assertIn('Connected', out['after'])

        make_geoip(self.fx.etc_dir)
        self.fx.conntrack.write_text(
            'ipv4     2 tcp      6 100 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 '
            'sport=12345 dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 '
            'dport=12345 [ASSURED] mark=0 packets=1 bytes=1000 packets=1 bytes=1000 use=1\n')
        bucket = {'US': {'direct': 5, 'vpn': 0, 'unknown': 0, 'connections': 1, 'devices': {}}}
        saved = {'v': 1, 'since': day - 80 * 86400, 'hourly': {},
                 'daily': {str(day - 80 * 86400): bucket, str(day - 3 * 86400): bucket}}
        old_day = str(day - 80 * 86400)
        recent_day = str(day - 3 * 86400)
        out = self.fx.run_expr(f"""
import * as s from 'cortex.analyticsstore';
import {{ sample }} from 'cortex.regional';
s.setRetention(90);
s.write('regions', {json.dumps(saved)});
sample();
let before = keys(s.read('regions').daily);
let changed = s.setRetention(7);
sample();
let after = keys(s.read('regions').daily);
print(sprintf('%J', {{ before: before, changed: changed, after: after }}));
""")
        self.assertIn(old_day, out['before'])
        self.assertTrue(out['changed'])
        self.assertNotIn(old_day, out['after'])
        self.assertIn(recent_day, out['after'])

        old_mac = 'aa:bb:cc:dd:ee:ff'
        new_mac = '11:22:33:44:55:66'
        old_client = {'name': 'Old', 'online': True, 'ip': '192.168.1.2', 'since': now - 3600}
        new_client = {'name': 'New', 'online': True, 'ip': '192.168.1.3', 'since': now}
        old_doc = {'v': 1, 'first': now - 3600, 'last': now, 'key': {'clients': {old_mac: old_client}, 'aps': {}},
                   'd': [{'t': now - 3600, 'c': {old_mac: old_client}, 'a': {}}]}
        new_doc = {'v': 1, 'first': now, 'last': now, 'key': {'clients': {new_mac: new_client}, 'aps': {}},
                   'd': [{'t': now, 'c': {new_mac: new_client}, 'a': {}}]}
        seed_events(self.fx.ram_dir / 'states.json', old_doc)
        out = self.fx.run_expr(f"""
import * as s from 'cortex.analyticsstore';
import * as d from 'cortex.devicestate';
s.setRetention(90);
d.capture({now});
let cleared = s.clear(false);
let wrote = s.write('states', {json.dumps(new_doc)});
d.capture({now + 1});
let stored = s.read('states');
print(sprintf('%J', {{ cleared: cleared, wrote: wrote, clients: keys(stored.key.clients) }}));
""")
        self.assertEqual(out['cleared'], {'ok': True})
        self.assertTrue(out['wrote'])
        self.assertNotIn(old_mac, out['clients'])
        self.assertIn(new_mac, out['clients'])

    def test_clear_succeeds_when_recorder_already_removed_the_files(self):
        """The recorder can finish a pending clear between the check and the delete."""
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        now = int(time.time())
        for base in (self.fx.ram_dir, self.fx.etc_dir):
            seed_events(base / 'events.json', [old_event(now - 3600, 'WAN up')])
        module = self.fx.modules / 'analyticsstore.uc'
        text = module.read_text()
        # Remove each file just before the store does, as the other process would.
        for name in ('unlinkPrivate(path, max)', 'removeClearMarker()'):
            head, tail = text.split('function ' + name + ' {', 1)
            body, rest = tail.split('\n}', 1)
            at = body.rindex('\treturn ')
            text = (head + 'function ' + name + ' {' + body[:at] + '\tfs.unlink(path);\n'
                    + body[at:] + '\n}' + rest)
        module.write_text(text)
        cleared = self.fx.run_expr(
            "import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.clear(false)));")
        self.assertEqual(cleared, {'ok': True})
        self.assertFalse((self.fx.ram_dir / 'events.json').exists())
        self.assertFalse((self.fx.etc_dir / 'events.json').exists())

    def test_clear_reports_a_drive_that_stopped_answering(self):
        """A failed delete is not a finished one, even when the file cannot be seen."""
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        seed_events(self.fx.etc_dir / 'events.json', [old_event(int(time.time()) - 3600, 'WAN up')])
        module = self.fx.modules / 'analyticsstore.uc'
        text = module.read_text()
        head = 'function gone(path) {\n'
        self.assertEqual(text.count(head), 1)
        # Below a regular file both unlink and lstat fail, but not with "missing".
        text = text.replace(head, head + f"\tpath = '{self.fx.log_fixture}/x';\n")
        module.write_text(text)
        cleared = self.fx.run_expr(
            "import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.clear(false)));")
        self.assertEqual(cleared, {'error': 'storage'})

    def test_running_recorder_clear_drops_cached_history_and_keeps_new_events(self):
        fast_service(self.fx)
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker_path = self.fx.etc_dir / 'events.enabled'
        marker(marker_path)
        now = int(time.time())
        old = old_event(now - 3600, 'WAN up')
        seed_events(self.fx.ram_dir / 'events.json', [old])
        seed_events(self.fx.etc_dir / 'events.json', [old])
        self.fx.log_fixture.write_text('')
        ram = self.fx.ram_dir / 'events.json'
        flash = self.fx.etc_dir / 'events.json'

        def stored():
            if not ram.exists():
                return []
            try:
                return json.loads(ram.read_text())
            except ValueError:
                return []

        proc = self.fx.start_service()
        try:
            self.fx.wait_for(lambda: any(e['action'] == 'WAN up' for e in stored()))
            self.fx.wait_for(lambda: (self.fx.ram_dir / 'states.json').exists())
            cleared = self.fx.run_expr(
                "import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.clear(false)));")
            self.assertEqual(cleared, {'ok': True})
            self.fx.wait_for(lambda: not any(e['action'] == 'WAN up' for e in stored()), timeout=10)
            stamp = time.strftime('%a %b %e %H:%M:%S %Y', time.gmtime(int(time.time())))
            self.fx.log_fixture.write_text(
                stamp + ' daemon.info hostapd: wlan0: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff signal -55 dBm\n')
            self.fx.wait_for(lambda: any(e['action'] == 'Connected' for e in stored()), timeout=10)
            self.assertFalse(any(e['action'] == 'WAN up' for e in stored()))
            time.sleep(2.5)
            self.assertFalse(any(e['action'] == 'WAN up' for e in stored()))
            self.assertTrue(any(e['action'] == 'Connected' for e in stored()))
            self.fx.stop_service(proc, marker_path)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        final = json.loads(flash.read_text())
        self.assertFalse(any(e['action'] == 'WAN up' for e in final))
        self.assertTrue(any(e['action'] == 'Connected' for e in final))

    def test_running_recorder_days_change_drops_cached_history_and_keeps_new_events(self):
        fast_service(self.fx)
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker_path = self.fx.etc_dir / 'events.enabled'
        marker(marker_path)
        now = int(time.time())
        old = old_event(now - 20 * 86400, 'WAN up')
        seed_events(self.fx.ram_dir / 'events.json', [old])
        seed_events(self.fx.etc_dir / 'events.json', [old])
        self.fx.log_fixture.write_text('')
        ram = self.fx.ram_dir / 'events.json'
        flash = self.fx.etc_dir / 'events.json'

        def stored():
            if not ram.exists():
                return []
            try:
                return json.loads(ram.read_text())
            except ValueError:
                return []

        proc = self.fx.start_service()
        try:
            self.fx.wait_for(lambda: any(e['action'] == 'WAN up' for e in stored()))
            self.fx.wait_for(lambda: (self.fx.ram_dir / 'states.json').exists())
            lowered = self.fx.run_expr("""
import * as s from 'cortex.analyticsstore';
import * as h from 'cortex.eventhistory';
import * as r from 'cortex.regional';
import * as d from 'cortex.devicestate';
let set = s.setRetention(7);
let pruned = h.prune() && r.prune() && d.pruneHistory();
print(sprintf('%J', { set: set, pruned: pruned }));
""")
            self.assertEqual(lowered, {'set': True, 'pruned': True})
            self.fx.wait_for(lambda: not any(e['action'] == 'WAN up' for e in stored()), timeout=10)
            stamp = time.strftime('%a %b %e %H:%M:%S %Y', time.gmtime(int(time.time())))
            self.fx.log_fixture.write_text(
                stamp + ' daemon.info hostapd: wlan0: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff signal -55 dBm\n')
            self.fx.wait_for(lambda: any(e['action'] == 'Connected' for e in stored()), timeout=10)
            self.assertFalse(any(e['action'] == 'WAN up' for e in stored()))
            time.sleep(2.5)
            self.assertFalse(any(e['action'] == 'WAN up' for e in stored()))
            self.assertTrue(any(e['action'] == 'Connected' for e in stored()))
            self.fx.stop_service(proc, marker_path)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        final = json.loads(flash.read_text())
        self.assertFalse(any(e['action'] == 'WAN up' for e in final))
        self.assertTrue(any(e['action'] == 'Connected' for e in final))

    def test_idle_events_not_rewritten_and_same_second_line_captured(self):
        fast_service(self.fx)
        self.fx.etc_dir.mkdir(mode=0o700)
        marker_path = self.fx.etc_dir / 'events.enabled'
        marker_path.write_text('1\n')
        marker_path.chmod(0o600)
        self.fx.log_fixture.write_text(
            'Mon Jan  1 10:00:00 2026 daemon.notice netifd: Interface \'wan\' is up\n')
        ram = self.fx.ram_dir / 'events.json'
        flash = self.fx.etc_dir / 'events.json'
        proc = self.fx.start_service()
        try:
            self.fx.wait_for(lambda: ram.exists() and len(json.loads(ram.read_text())) == 1)
            before = ram.stat()
            time.sleep(0.35)
            after = ram.stat()
            self.assertEqual((before.st_ino, before.st_mtime_ns),
                             (after.st_ino, after.st_mtime_ns))
            self.fx.log_fixture.write_text(
                'Mon Jan  1 10:00:00 2026 daemon.notice netifd: Interface \'wan\' is up\n'
                'Mon Jan  1 10:00:00 2026 daemon.notice netifd: Interface \'wan\' has lost the connection\n')
            self.fx.wait_for(lambda: len(json.loads(ram.read_text())) == 2)
            self.fx.stop_service(proc, marker_path)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        self.assertEqual([e['action'] for e in json.loads(ram.read_text())],
                         ['WAN up', 'WAN down'])
        self.assertEqual([e['action'] for e in json.loads(flash.read_text())],
                         ['WAN up', 'WAN down'])

    def test_changed_middle_event_is_captured_when_ends_stay_same(self):
        fast_service(self.fx)
        self.fx.etc_dir.mkdir(mode=0o700)
        marker_path = self.fx.etc_dir / 'events.enabled'
        marker_path.write_text('1\n')
        marker_path.chmod(0o600)
        first = "Mon Jan  1 10:00:00 2026 daemon.notice netifd: Interface 'wan' is up\n"
        middle_up = "Mon Jan  1 10:00:01 2026 daemon.notice netifd: Interface 'wan' is up\n"
        middle_down = "Mon Jan  1 10:00:01 2026 daemon.notice netifd: Interface 'wan' has lost the connection\n"
        last = "Mon Jan  1 10:00:02 2026 daemon.notice netifd: Interface 'wan' is up\n"
        self.fx.log_fixture.write_text(first + middle_up + last)
        ram = self.fx.ram_dir / 'events.json'
        proc = self.fx.start_service()
        try:
            self.fx.wait_for(lambda: ram.exists() and len(json.loads(ram.read_text())) == 3)
            before = ram.stat()
            time.sleep(0.35)
            after = ram.stat()
            self.assertEqual((before.st_ino, before.st_mtime_ns),
                             (after.st_ino, after.st_mtime_ns))
            self.fx.log_fixture.write_text(first + middle_down + last)
            self.fx.wait_for(lambda: ram.exists() and any(
                e['action'] == 'WAN down' and e['time'] == 1767261601
                for e in json.loads(ram.read_text())))
            self.fx.stop_service(proc, marker_path)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        actions = [(e['time'], e['action']) for e in json.loads(ram.read_text())]
        self.assertIn((1767261601, 'WAN down'), actions)


    def test_regional_sample_and_regions_only_service(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        make_geoip(self.fx.etc_dir)
        self.fx.conntrack.write_text(
            'ipv4     2 tcp      6 100 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 '
            'sport=12345 dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 '
            'dport=12345 [ASSURED] mark=0 packets=1 bytes=1000 packets=1 bytes=1000 use=1\n')
        next_line = (
            'ipv4     2 tcp      6 100 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 '
            'sport=12345 dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 '
            'dport=12345 [ASSURED] mark=0 packets=1 bytes=1500 packets=1 bytes=1500 use=1\n')
        result = self.fx.run_expr(f'''
import * as fs from 'fs';
import * as store from 'cortex.analyticsstore';
import {{ sample, summary }} from 'cortex.regional';
let first = sample();
fs.writefile('{self.fx.conntrack}', {json.dumps(next_line)});
let second = sample();
print(sprintf('%J', {{
  first: first, second: second, summary: summary(1), stored: store.read('regions')
}}));
''')
        self.assertTrue(result['first'])
        self.assertTrue(result['second'])
        summary = result['summary']
        self.assertTrue(summary['available'])
        self.assertEqual(summary['regions'][0]['code'], 'US')
        self.assertEqual(summary['regions'][0]['unknown'], 1000)
        self.assertEqual(summary['regions'][0]['direct'], 0)
        self.assertEqual(summary['regions'][0]['vpn'], 0)
        self.assertEqual(summary['regions'][0]['connections'], 1)
        device = summary['regions'][0]['devices'][0]
        self.assertEqual(device['device'], '192.168.1.10')
        self.assertEqual(device['unknown'], 1000)
        raw = json.dumps(result['stored'])
        self.assertIn('192.168.1.10', raw)
        self.assertNotIn('8.8.8.8', raw)

        # The real service samples regions without enabling event capture.
        shutil.rmtree(self.fx.ram_dir)
        self.fx.called.unlink(missing_ok=True)
        self.fx.conntrack.write_text(
            'ipv4     2 tcp      6 100 ESTABLISHED src=192.168.1.20 dst=1.1.1.1 '
            'sport=12345 dport=443 src=1.1.1.1 dst=192.168.1.20 sport=443 '
            'dport=12345 [ASSURED] mark=0 packets=1 bytes=500 packets=1 bytes=500 use=1\n')
        marker = self.fx.etc_dir / 'regions.enabled'
        marker.write_text('1\n')
        marker.chmod(0o600)
        flash = self.fx.etc_dir / 'regions.json'
        proc = self.fx.start_service()
        try:
            self.fx.wait_for(lambda: flash.exists() and json.loads(flash.read_text()))
            self.fx.stop_service(proc, marker)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        self.assertFalse(self.fx.called.exists())
        persisted = flash.read_text()
        self.assertIn('AU', persisted)
        self.assertIn('192.168.1.20', persisted)
        self.assertNotIn('1.1.1.1', persisted)
        self.assertEqual(flash.stat().st_mode & 0o777, 0o600)


    def test_sampler_requests_reattach_when_usb_missing_and_after_unplug(self):
        fast_service(self.fx)
        point, flag = setup_usb(self.fx, present=False)
        usb_events = point / 'events.json'
        seed_events(usb_events, [old_event(1767261500, 'Boot')])
        marker(self.fx.etc_dir / 'usb.enabled')
        events_marker = self.fx.etc_dir / 'events.enabled'
        marker(events_marker)
        calls = self.fx.base / 'reattach.calls'
        cli = self.fx.root / 'usr/libexec/easywrt-storage.uc'
        cli.write_text(f"#!/bin/sh\necho \"$1\" >> '{calls}'\n")
        cli.chmod(0o700)
        first = ('Mon Jan  1 10:00:00 2026 daemon.info hostapd: wlan0: AP-STA-CONNECTED '
                 'aa:bb:cc:dd:ee:ff signal -55 dBm\n')
        second = "Mon Jan  1 10:00:01 2026 daemon.notice netifd: Interface 'wan' is up\n"
        self.fx.log_fixture.write_text(first)
        ram = self.fx.ram_dir / 'events.json'
        proc = self.fx.start_service()
        try:
            # Drive is missing at start: the sampler asks storage to remount it.
            self.fx.wait_for(lambda: calls.exists() and 'reattach' in calls.read_text())
            self.fx.wait_for(lambda: ram.exists() and len(json.loads(ram.read_text())) == 1)
            flag.write_text('1')
            self.fx.wait_for(
                lambda: len(json.loads(usb_events.read_text())) == 2)
            # Mid-run unplug: a failing checkpoint also asks for a remount.
            before = calls.read_text().count('reattach')
            flag.unlink()
            self.fx.wait_for(lambda: calls.read_text().count('reattach') > before)
            self.fx.log_fixture.write_text(first + second)
            flag.write_text('1')
            self.fx.wait_for(
                lambda: ram.exists() and len(json.loads(ram.read_text())) == 3)
            self.fx.stop_service(proc, events_marker)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        saved = json.loads(usb_events.read_text())
        self.assertEqual([e['action'] for e in saved], ['Boot', 'Connected', 'WAN up'])

    def test_usb_missing_start_captures_ram_and_merges_when_drive_returns(self):
        fast_service(self.fx)
        point, flag = setup_usb(self.fx, present=False)
        usb_events = point / 'events.json'
        seed_events(usb_events, [old_event(1767261500, 'Boot')])
        marker(self.fx.etc_dir / 'usb.enabled')
        events_marker = self.fx.etc_dir / 'events.enabled'
        marker(events_marker)
        self.fx.log_fixture.write_text(
            'Mon Jan  1 10:00:00 2026 daemon.info hostapd: wlan0: AP-STA-CONNECTED '
            'aa:bb:cc:dd:ee:ff signal -55 dBm\n')
        ram = self.fx.ram_dir / 'events.json'
        flash = self.fx.etc_dir / 'events.json'
        proc = self.fx.start_service()
        try:
            self.fx.wait_for(lambda: ram.exists() and len(json.loads(ram.read_text())) == 1)
            self.assertEqual([e['action'] for e in json.loads(ram.read_text())], ['Connected'])
            self.assertFalse(flash.exists())
            self.assertEqual([e['action'] for e in json.loads(usb_events.read_text())], ['Boot'])
            self.assertTrue((self.fx.ram_dir / 'pending.json').exists())

            flag.write_text('1')
            self.fx.wait_for(
                lambda: usb_events.exists() and len(json.loads(usb_events.read_text())) == 2)
            self.fx.stop_service(proc, events_marker)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        saved = json.loads(usb_events.read_text())
        self.assertEqual([e['action'] for e in saved], ['Boot', 'Connected'])
        self.assertFalse(flash.exists())
        self.assertEqual(len(json.loads(ram.read_text())), 2)

    def test_failed_action_logs_recovery_once(self):
        fast_service(self.fx)
        point, flag = setup_usb(self.fx, present=False)
        usb_events = point / 'events.json'
        seed_events(usb_events, [old_event(1767261500, 'Boot')])
        marker(self.fx.etc_dir / 'usb.enabled')
        events_marker = self.fx.etc_dir / 'events.enabled'
        marker(events_marker)
        self.fx.log_fixture.write_text(
            'Mon Jan  1 10:00:00 2026 daemon.info hostapd: wlan0: AP-STA-CONNECTED '
            'aa:bb:cc:dd:ee:ff signal -55 dBm\n')
        proc = self.fx.start_service()
        try:
            pending = self.fx.ram_dir / 'pending.json'
            self.fx.wait_for(lambda: pending.exists())
            time.sleep(0.1)
            flag.write_text('1')
            self.fx.wait_for(
                lambda: len(json.loads(usb_events.read_text())) == 2)
            err = self.fx.stop_service(proc, events_marker)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        lines = re.findall(r'easywrt-analytics: \w+ (?:failed|recovered)', err)
        self.assertEqual(lines, [
            'easywrt-analytics: restore failed',
            'easywrt-analytics: restore recovered',
        ])

    def test_usb_unplug_and_return_keeps_data_without_doubling_regions(self):
        fast_service(self.fx)
        point, flag = setup_usb(self.fx, present=True)
        marker(self.fx.etc_dir / 'usb.enabled')
        regions_marker = self.fx.etc_dir / 'regions.enabled'
        marker(regions_marker)
        now = int(time.time())
        hour = now // 3600 * 3600
        day = now // 86400 * 86400
        old_region = {'direct': 0, 'vpn': 0, 'unknown': 100, 'connections': 1,
                      'devices': {'192.168.1.10': {'direct': 0, 'vpn': 0,
                                                    'unknown': 100, 'connections': 1}}}
        old_state = {'v': 1, 'since': now - 100,
                     'hourly': {str(hour): {'ZZ': old_region}},
                     'daily': {str(day): {'ZZ': old_region}},
                     'trimmed': False}
        usb_regions = point / 'regions.json'
        usb_regions.parent.mkdir(mode=0o700, exist_ok=True)
        usb_regions.write_text(json.dumps(old_state))
        usb_regions.chmod(0o600)
        line = ('ipv4     2 tcp      6 100 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 '
                'sport=12345 dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 '
                'dport=12345 [ASSURED] mark=0 packets=1 bytes={} use=1\n')
        self.fx.conntrack.write_text(line.format(1000))
        ram = self.fx.ram_dir / 'regions.json'

        def region_unknown(path):
            data = json.loads(path.read_text())
            return sum(b['ZZ']['unknown'] for b in data['hourly'].values() if 'ZZ' in b)

        def region_connections(path):
            data = json.loads(path.read_text())
            return sum(b['ZZ']['connections'] for b in data['hourly'].values() if 'ZZ' in b)

        proc = self.fx.start_service()
        try:
            self.fx.wait_for(lambda: ram.exists() and region_connections(ram) == 2)
            flag.unlink()
            self.fx.conntrack.write_text(line.format(1500))
            self.fx.wait_for(lambda: ram.exists() and region_unknown(ram) == 600)
            self.assertEqual(region_unknown(usb_regions), 100)
            flag.write_text('1')
            self.fx.wait_for(lambda: True)
            time.sleep(0.1)
            self.fx.stop_service(proc, regions_marker)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        self.assertEqual(region_unknown(usb_regions), 600)
        self.assertEqual(region_connections(usb_regions), 2)
        data = json.loads(usb_regions.read_text())
        for field, total in (('unknown', 600), ('connections', 2)):
            self.assertEqual(sum(b['ZZ'][field] for b in data['daily'].values() if 'ZZ' in b), total)

    def test_sampler_restart_while_pending_still_merges(self):
        fast_service(self.fx)
        point, flag = setup_usb(self.fx, present=False)
        usb_events = point / 'events.json'
        seed_events(usb_events, [old_event(1767261500, 'Boot')])
        marker(self.fx.etc_dir / 'usb.enabled')
        events_marker = self.fx.etc_dir / 'events.enabled'
        marker(events_marker)
        self.fx.log_fixture.write_text(
            'Mon Jan  1 10:00:00 2026 daemon.info hostapd: wlan0: AP-STA-CONNECTED '
            'aa:bb:cc:dd:ee:ff signal -55 dBm\n')
        ram = self.fx.ram_dir / 'events.json'
        proc = self.fx.start_service()
        try:
            self.fx.wait_for(lambda: ram.exists() and len(json.loads(ram.read_text())) == 1)
            self.fx.stop_service(proc, events_marker)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        self.assertTrue((self.fx.ram_dir / 'pending.json').exists())
        self.assertEqual(len(json.loads(usb_events.read_text())), 1)

        marker(events_marker)
        proc = self.fx.start_service()
        try:
            flag.write_text('1')
            self.fx.wait_for(
                lambda: len(json.loads(usb_events.read_text())) == 2)
            self.fx.stop_service(proc, events_marker)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        self.assertEqual([e['action'] for e in json.loads(usb_events.read_text())],
                         ['Boot', 'Connected'])

    def reboot(self):
        shutil.rmtree(self.fx.ram_dir)
        self.fx.boot_id.write_text(f'boot-{time.time_ns()}\n')

    def run_service(self, enabled, ready):
        marker(enabled)
        proc = self.fx.start_service()
        try:
            self.fx.wait_for(ready)
            # procd stops the service with TERM on an orderly reboot.
            proc.terminate()
            return proc.communicate(timeout=6)[1]
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()

    def test_reboot_with_the_drive_missing_keeps_new_events(self):
        fast_service(self.fx)
        point, flag = setup_usb(self.fx, present=False)
        usb = point / 'events.json'
        seed_events(usb, [old_event(1767261500, 'Boot')])
        marker(self.fx.etc_dir / 'usb.enabled')
        enabled = self.fx.etc_dir / 'events.enabled'
        ram = self.fx.ram_dir / 'events.json'
        copy = self.fx.etc_dir / 'unsaved-events.json'
        log = ('Mon Jan  1 10:0{}:00 2026 daemon.info hostapd: wlan0: AP-STA-CONNECTED '
               'aa:bb:cc:dd:ee:ff signal -55 dBm\n')
        # Two reboots in a row, each with a fresh system log.
        for n in (1, 2):
            self.fx.log_fixture.write_text(log.format(n))
            self.run_service(enabled, lambda n=n: ram.exists() and len(json.loads(ram.read_text())) == n)
            self.assertEqual(copy.stat().st_mode & 0o777, 0o600)
            self.assertEqual(len(json.loads(copy.read_text())['data']), n)
            self.assertEqual(len(json.loads(usb.read_text())), 1)
            self.reboot()

        self.fx.log_fixture.write_text('')
        flag.write_text('1')
        self.run_service(enabled, lambda: len(json.loads(usb.read_text())) == 3)
        self.assertEqual([e['action'] for e in json.loads(usb.read_text())],
                         ['Boot', 'Connected', 'Connected'])
        self.assertFalse(copy.exists())
        self.assertFalse((self.fx.etc_dir / 'events.json').exists())

    def region_total(self, path):
        hourly = json.loads(path.read_text())['hourly']
        return sum(r['unknown'] for b in hourly.values() for r in b.values())

    def test_unplug_then_reboot_keeps_traffic_without_doubling_it(self):
        path, flag = self.pending_fixture('regions', self.saved_region(1000))
        flag.write_text('1')
        copy = self.fx.etc_dir / 'unsaved-regions.json'
        code = """
import * as fs from 'fs';
import * as store from 'cortex.analyticsstore';
import * as regional from 'cortex.regional';
let mergers = { regions: regional.merge };
"""
        # RAM already includes the drive's 1000 when it is pulled at 1500.
        kept = self.fx.run_expr(code + f"""
store.pin(); store.restore(mergers);
fs.unlink('{flag}');
let s = {json.dumps(self.saved_region(1500))};
store.write('regions', s);
print(sprintf('%J', [store.checkpoint().error, store.keepUnsaved(true)]));
""")
        self.assertEqual(kept, ['usb', True])
        self.assertFalse(json.loads(copy.read_text())['pending'])
        self.reboot()
        flag.write_text('1')
        self.assertEqual(self.fx.run_expr(code + """
store.pin();
print(sprintf('%J', [store.loadUnsaved(), store.restore(mergers), store.checkpoint(true)]));
"""), [{'ok': True}] * 3)
        self.assertEqual(self.region_total(path), 1500)
        self.assertFalse(copy.exists())

    def test_missing_at_boot_then_reboot_adds_traffic_once(self):
        path, flag = self.pending_fixture('regions', self.saved_region(1000))
        copy = self.fx.etc_dir / 'unsaved-regions.json'
        code = """
import * as store from 'cortex.analyticsstore';
import * as regional from 'cortex.regional';
let mergers = { regions: regional.merge };
store.pin();
"""
        self.assertTrue(self.fx.run_expr(code + f"""
store.markPending();
store.write('regions', {json.dumps(self.saved_region(500))});
print(sprintf('%J', store.keepUnsaved()));
"""))
        flag.write_text('1')
        for _ in range(2):
            self.reboot()
            self.assertEqual(self.fx.run_expr(code + """
print(sprintf('%J', [store.loadUnsaved(), store.restore(mergers)]));
"""), [{'ok': True}] * 2)
            self.assertEqual(self.region_total(path), 1500)
            self.assertFalse(copy.exists())

    def test_router_copy_is_kept_until_memory_can_be_written(self):
        fast_service(self.fx)
        path, flag = self.pending_fixture('events', [old_event(1767261500, 'Boot')])
        code = "import * as store from 'cortex.analyticsstore'; store.pin();"
        new = json.dumps([old_event(1767261600, 'New')])
        self.assertTrue(self.fx.run_expr(
            code + f"store.markPending(); store.write('events', {new}); print(sprintf('%J', store.keepUnsaved()));"))
        copy = self.fx.etc_dir / 'unsaved-events.json'
        self.reboot()
        flag.write_text('1')
        # A file in place of the RAM directory makes every write fail.
        self.fx.ram_dir.write_text('')
        proc = self.fx.start_service()
        try:
            time.sleep(0.5)
            self.assertTrue(copy.exists())
            self.fx.ram_dir.unlink()
            self.fx.wait_for(lambda: len(json.loads(path.read_text())) == 2)
        finally:
            proc.terminate()
            proc.communicate(timeout=6)
        self.assertEqual([e['action'] for e in json.loads(path.read_text())], ['Boot', 'New'])
        self.assertFalse(copy.exists())

    def test_full_size_history_fits_in_the_router_copy(self):
        self.pending_fixture('events', [])
        code = "import * as store from 'cortex.analyticsstore'; store.pin();"
        self.assertEqual(self.fx.run_expr(code + """
let pad = 'x'; while (length(pad) < 524288) pad += pad;
let empty = length(sprintf('%J', ['']));
print(sprintf('%J', [store.write('events', [substr(pad, 0, 524288 - empty)]), store.keepUnsaved()]));
"""), [True, True])
        self.reboot()
        self.assertEqual(self.fx.run_expr(code + """
let r = store.loadUnsaved();
print(sprintf('%J', [r, length(sprintf('%J', store.read('events')))]));
"""), [{'ok': True}, 524288])

    def test_router_copy_is_only_for_its_own_drive_and_survives_a_failed_save(self):
        path, flag = self.pending_fixture('events', [old_event(1767261500, 'Boot')])
        copy = self.fx.etc_dir / 'unsaved-events.json'
        code = "import * as store from 'cortex.analyticsstore'; store.pin();"
        new = json.dumps([old_event(1767261600, 'New')])
        self.assertTrue(self.fx.run_expr(
            code + f"store.markPending(); store.write('events', {new}); print(sprintf('%J', store.keepUnsaved()));"))
        first = copy.stat().st_mtime_ns
        self.assertTrue(self.fx.run_expr(code + "print(sprintf('%J', store.keepUnsaved()));"))
        self.assertEqual(copy.stat().st_mtime_ns, first)  # At most once a day.

        # A read-only drive must not use up the copy.
        self.reboot()
        flag.write_text('1')
        point = path.parent
        point.chmod(0o500)
        try:
            self.assertEqual(self.fx.run_expr(
                code + f"store.write('events', {new}); print(sprintf('%J', store.checkpoint(true)));"),
                {'error': 'write'})
        finally:
            point.chmod(0o700)
        self.assertTrue(copy.exists())

        self.reboot()
        approval = self.fx.activity_dir / 'reattach.json'
        approval.write_text(json.dumps({'id': USB_ID, 'identity': f'OTHER:1000:ext4:{USB_ID}'}))
        self.assertEqual(self.fx.run_expr(
            code + "print(sprintf('%J', [store.loadUnsaved(), store.read('events')]));"),
            [{'ok': True}, None])
        self.assertTrue(copy.exists())

    def test_mergers_event_dedupe_cap_regional_add_and_device_bridge(self):
        result = self.fx.run_expr('''
import * as history from 'cortex.eventhistory';
import * as regional from 'cortex.regional';
import * as devicestate from 'cortex.devicestate';
function ev(t, d) {
 return { time: t, category: 'wifi', device: d, action: 'Connected',
  detail: '', signal: -50, source: 'timeline' };
}
let saved = [ ev(100, 'aa:aa:aa:aa:aa:01'), ev(100, 'aa:aa:aa:aa:aa:01'), ev(200, 'aa:aa:aa:aa:aa:02') ];
let live = [ ev(200, 'aa:aa:aa:aa:aa:02'), ev(50, 'aa:aa:aa:aa:aa:03') ];
let mergedEvents = history.merge(saved, live);
let manyA = [], manyB = [];
for (let i = 0; i < 2000; i++) push(manyA, ev(1000 + i, sprintf('aa:aa:aa:aa:aa:%02x', i % 200)));
for (let i = 0; i < 2000; i++) push(manyB, ev(3000 + i, sprintf('aa:aa:aa:aa:aa:%02x', i % 200)));
let capped = history.merge(manyA, manyB);
let now = int(time()), hour = int(now / 3600) * 3600, day = int(now / 86400) * 86400;
function bucketState(unknown, devs, providers) {
 let devices = {};
 for (let d in devs) devices[d] = { direct: 0, vpn: 0, unknown: devs[d], connections: 1 };
 let r = { direct: 0, vpn: 0, unknown: unknown, connections: 1, devices: devices, providers: providers };
 return { v: 1, since: 0, hourly: { ['' + hour]: { US: r } }, daily: { ['' + day]: { US: r } }, trimmed: false };
}
let devsA = {}, devsB = {}, provA = {}, provB = {};
for (let i = 0; i < 40; i++) { devsA['192.168.1.' + i] = 10; devsB['192.168.2.' + i] = 5; }
for (let i = 0; i < 20; i++) { provA['p' + i] = 10; provB['p' + (i + 20)] = 5; }
let regionSaved = bucketState(100, { '192.168.1.10': 100 }, { p1: 50 });
let regionLive = bucketState(50, { '192.168.1.10': 50, '192.168.1.11': 25 }, { p1: 20, p2: 30 });
regionLive.since = now - 50;
let mergedRegion = regional.merge(regionSaved, regionLive);
let cappedRegion = regional.merge(bucketState(100, devsA, provA), bucketState(100, devsB, provB));
let a = { name: 'A', online: true, ip: '192.168.1.10', uplink: null, band: '5', ssid: 'x', signal: -50, since: 100 };
let b = { name: 'B', online: true, ip: '192.168.1.11', uplink: null, band: '5', ssid: 'x', signal: -40, since: 100 };
let c = { name: 'C', online: true, ip: '192.168.1.12', uplink: null, band: '2.4', ssid: 'y', signal: -60, since: 70 };
let savedDoc = { v: 1, first: 100, last: 110, key: { clients: { a: a, b: b }, aps: { ap1: { name: 'AP', online: true } } },
 d: [ { t: 110, c: { b: b }, a: {} } ] };
let liveDoc = { v: 1, first: 50, last: 70, key: { clients: { c: c }, aps: { ap2: { name: 'AP2', online: true } } },
 d: [ { t: 70, c: { c: c }, a: {} } ] };
let mergedDoc = devicestate.merge(savedDoc, liveDoc);
let times = [];
for (let d in mergedDoc.d) push(times, d.t);
let bridge = mergedDoc.d[1];
let order = true;
for (let i = 1; i < length(times); i++) if (times[i] < times[i - 1]) order = false;
print(sprintf('%J', {
 events: [length(mergedEvents), mergedEvents[0].time, mergedEvents[2].time],
 cappedEvents: [length(capped), capped[0].time, capped[length(capped) - 1].time],
 region: [mergedRegion.hourly['' + hour].US.unknown,
  mergedRegion.hourly['' + hour].US.devices['192.168.1.10'].unknown,
  mergedRegion.hourly['' + hour].US.devices['192.168.1.11'].unknown,
  mergedRegion.hourly['' + hour].US.providers.p1,
  mergedRegion.hourly['' + hour].US.providers.p2,
  mergedRegion.since],
 cappedRegion: [length(keys(cappedRegion.hourly['' + hour].US.devices)),
  length(keys(cappedRegion.hourly['' + hour].US.providers)),
  cappedRegion.trimmed],
 device: { times: times, order: order,
  aOnline: bridge.c.a.online, bOnline: bridge.c.b.online,
  cOnline: bridge.c.c.online, cSignal: bridge.c.c.signal,
  ap1Kept: !exists(bridge.a, 'ap1'), ap2: bridge.a.ap2,
  last: mergedDoc.last, first: mergedDoc.first }
}));
''')
        self.assertEqual(result['events'], [3, 50, 200])
        self.assertEqual(result['cappedEvents'], [3000, 2000, 4999])
        self.assertEqual(result['region'], [150, 150, 25, 70, 30, result['region'][5]])
        self.assertLessEqual(result['region'][5], int(time.time()))
        self.assertEqual(result['cappedRegion'], [64, 24, True])
        device = result['device']
        self.assertTrue(device['order'])
        self.assertFalse(device['aOnline'])
        self.assertFalse(device['bOnline'])
        self.assertTrue(device['cOnline'])
        self.assertEqual(device['cSignal'], -60)
        self.assertTrue(device['ap1Kept'])
        self.assertEqual(device['ap2'], {'name': 'AP2', 'online': True})
        self.assertEqual(device['first'], 100)
        self.assertGreaterEqual(device['last'], 110)

    def test_interrupted_regional_merge_replay_does_not_double_counters(self):
        point, flag = setup_usb(self.fx, present=True)
        marker(self.fx.etc_dir / 'usb.enabled')
        now = int(time.time())
        hour = now // 3600 * 3600
        day = now // 86400 * 86400
        def state(unknown):
            r = {'direct': 0, 'vpn': 0, 'unknown': unknown, 'connections': 1,
                 'devices': {'192.168.1.10': {'direct': 0, 'vpn': 0,
                                               'unknown': unknown, 'connections': 1}}}
            return {'v': 1, 'since': now - 100,
                    'hourly': {str(hour): {'US': r}},
                    'daily': {str(day): {'US': r}}, 'trimmed': False}
        usb_regions = point / 'regions.json'
        usb_regions.write_text(json.dumps(state(100)))
        usb_regions.chmod(0o600)
        self.fx.ram_dir.mkdir(mode=0o700)
        ram_regions = self.fx.ram_dir / 'regions.json'
        ram_regions.write_text(json.dumps(state(150)))
        ram_regions.chmod(0o600)
        # Recorded stamp differs from the merged RAM file: the write already landed.
        pending = self.fx.ram_dir / 'pending.json'
        pending.write_text(json.dumps({'regions': '1:1:1'}))
        pending.chmod(0o600)
        result = self.fx.run_expr('''
import * as store from 'cortex.analyticsstore';
import * as regional from 'cortex.regional';
let r = store.restore({ regions: regional.merge });
let s = store.read('regions');
print(sprintf('%J', { r: r, unknown: s.hourly[keys(s.hourly)[0]].US.unknown,
 connections: s.hourly[keys(s.hourly)[0]].US.connections }));
''')
        self.assertEqual(result['r'], {'ok': True})
        self.assertEqual(result['unknown'], 150)
        self.assertEqual(result['connections'], 1)
        saved = json.loads(usb_regions.read_text())
        self.assertEqual(saved['hourly'][str(hour)]['US']['unknown'], 150)
        self.assertEqual(saved['hourly'][str(hour)]['US']['connections'], 1)

        # Matching stamp means the merge did not land, so it retries and adds once.
        usb_regions.write_text(json.dumps(state(100)))
        ram_regions.write_text(json.dumps(state(50)))
        ram_regions.chmod(0o600)
        stamp = self.fx.run_expr(
            "import * as store from 'cortex.analyticsstore'; print(sprintf('%J', store.stamp('regions')));")
        pending.write_text(json.dumps({'regions': stamp}))
        pending.chmod(0o600)
        result = self.fx.run_expr('''
import * as store from 'cortex.analyticsstore';
import * as regional from 'cortex.regional';
let r = store.restore({ regions: regional.merge });
let s = store.read('regions');
print(sprintf('%J', { r: r, unknown: s.hourly[keys(s.hourly)[0]].US.unknown }));
''')
        self.assertEqual(result['r'], {'ok': True})
        self.assertEqual(result['unknown'], 150)

    def saved_region(self, unknown, ahead=0):
        now = int(time.time()) + ahead
        r = {'direct': 0, 'vpn': 0, 'unknown': unknown, 'connections': 1, 'devices': {}}
        return {'v': 1, 'since': now - 100, 'hourly': {str(now // 3600 * 3600): {'US': r}},
                'daily': {str(now // 86400 * 86400): {'US': r}}, 'trimmed': False}

    def pending_fixture(self, name, saved):
        point, flag = setup_usb(self.fx, present=False)
        marker(self.fx.etc_dir / 'usb.enabled')
        marker(self.fx.etc_dir / f'{name}.enabled')
        path = point / f'{name}.json'
        path.write_text(json.dumps(saved))
        path.chmod(0o600)
        return path, flag

    def test_interrupted_restore_then_capture_keeps_saved_history(self):
        # The restore stopped after recording its stamp and before writing RAM.
        path, flag = self.pending_fixture('events', [old_event(1767261500, 'Boot')])
        self.fx.ram_dir.mkdir(mode=0o700)
        marker(self.fx.ram_dir / 'pending.json', '{"events": "none"}')
        code = """
import * as store from 'cortex.analyticsstore';
import * as history from 'cortex.eventhistory';
"""
        self.fx.log_fixture.write_text(
            'Mon Jan  1 10:00:00 2026 daemon.info hostapd: wlan0: AP-STA-CONNECTED '
            'aa:bb:cc:dd:ee:ff signal -55 dBm\n')
        self.assertTrue(self.fx.run_expr(
            code + "let ok = store.markPending(); history.capture(); print(sprintf('%J', ok));"))
        flag.write_text('1')
        self.assertEqual(self.fx.run_expr(
            code + "print(sprintf('%J', store.restore({ events: history.merge })));"), {'ok': True})
        self.assertEqual([e['action'] for e in json.loads(path.read_text())], ['Boot', 'Connected'])

    def test_unsaved_regional_sample_does_not_replace_restored_history(self):
        path, flag = self.pending_fixture('regions', self.saved_region(1000))
        # A file in place of the RAM directory makes the first sample fail to save.
        self.fx.ram_dir.write_text('')
        self.fx.run_expr(f"""
import * as fs from 'fs';
import * as store from 'cortex.analyticsstore';
import * as regional from 'cortex.regional';
regional.sample();
fs.unlink('{self.fx.ram_dir}');
fs.writefile('{flag}', '1');
let r = store.restore({{ regions: regional.merge }});
regional.sample();
store.checkpoint(true);
print(sprintf('%J', r));
""")
        hourly = json.loads(path.read_text())['hourly']
        self.assertEqual([b['US']['unknown'] for b in hourly.values() if 'US' in b], [1000])

    def test_merge_includes_a_regional_sample_that_failed_to_save(self):
        path, flag = self.pending_fixture('regions', self.saved_region(1000))
        line = ('ipv4     2 tcp      6 100 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 '
                'sport=12345 dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 '
                'dport=12345 [ASSURED] mark=0 packets=1 bytes={} use=1\\n')
        self.fx.run_expr(f"""
import * as fs from 'fs';
import * as store from 'cortex.analyticsstore';
import * as regional from 'cortex.regional';
function sample(line) {{ fs.writefile('{self.fx.conntrack}', line); return regional.sample(); }}
store.markPending();
sample('{line.format(1000)}');
sample('{line.format(1050)}');
fs.chmod('{self.fx.ram_dir}', 0o777);
sample('{line.format(1070)}');
fs.chmod('{self.fx.ram_dir}', 0o700);
fs.writefile('{flag}', '1');
print(sprintf('%J', store.restore({{ regions: regional.merge }})));
""")
        hourly = json.loads(path.read_text())['hourly']
        self.assertEqual(sum(r['unknown'] for b in hourly.values() for r in b.values()), 1070)

    def test_restore_includes_regional_samples_that_never_reached_memory(self):
        path, flag = self.pending_fixture('regions', self.saved_region(1000))
        line = ('ipv4     2 tcp      6 100 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 '
                'sport=12345 dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 '
                'dport=12345 [ASSURED] mark=0 packets=1 bytes={} use=1\\n')
        self.fx.run_expr(f"""
import * as fs from 'fs';
import * as store from 'cortex.analyticsstore';
import * as regional from 'cortex.regional';
function sample(line) {{ fs.writefile('{self.fx.conntrack}', line); return regional.sample(); }}
store.markPending();
fs.chmod('{self.fx.ram_dir}', 0o777);
sample('{line.format(1000)}');
sample('{line.format(1070)}');
fs.chmod('{self.fx.ram_dir}', 0o700);
fs.writefile('{flag}', '1');
print(sprintf('%J', store.restore({{ regions: regional.merge }})));
""")
        hourly = json.loads(path.read_text())['hourly']
        self.assertEqual(sum(r['unknown'] for b in hourly.values() for r in b.values()), 1070)

    def test_restore_waits_for_the_clock_after_boot(self):
        path, flag = self.pending_fixture('regions', self.saved_region(1000, ahead=7200))
        flag.write_text('1')
        ahead = time.time() + 7200
        os.utime(path, (ahead, ahead))
        uptime = self.fx.root / 'proc/uptime'
        code = """
import * as store from 'cortex.analyticsstore';
import * as regional from 'cortex.regional';
print(sprintf('%J', store.restore({ regions: regional.merge })));
"""
        uptime.write_text('30.00 20.00\n')
        before = path.read_text()
        self.assertEqual(self.fx.run_expr(code), {'error': 'clock'})
        self.assertEqual(path.read_text(), before)
        # A clock that never syncs must not block saving for good.
        uptime.write_text('900.00 20.00\n')
        self.assertEqual(self.fx.run_expr(code), {'ok': True})

    def test_merge_refuses_saved_data_of_the_wrong_type(self):
        self.assertEqual(self.fx.run_expr("""
import * as history from 'cortex.eventhistory';
import * as regional from 'cortex.regional';
print(sprintf('%J', [ history.merge({}, []), regional.merge([], {}) ]));
"""), [None, None])

    def test_leaving_a_missing_drive_merges_older_router_history(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        flash = self.fx.etc_dir / 'events.json'
        seed_events(flash, [old_event(1767261500, 'Boot')])
        live = json.dumps([old_event(1767261600, 'Live')])
        result = self.fx.run_expr(f"""
import * as store from 'cortex.analyticsstore';
import * as history from 'cortex.eventhistory';
store.markPending();
store.write('events', {live});
print(sprintf('%J', [ store.switchCheck(), store.restore({{ events: history.merge }}) ]));
""")
        self.assertEqual(result, [{'ok': True}, {'ok': True}])
        self.assertEqual([e['action'] for e in json.loads(flash.read_text())], ['Boot', 'Live'])
        # An interrupted merge may already be in RAM, so it is still a conflict.
        seed_events(flash, [old_event(1767261500, 'Boot')])
        marker(self.fx.ram_dir / 'pending.json', '{"events": "1:1:1"}')
        self.assertEqual(self.fx.run_expr(
            "import * as store from 'cortex.analyticsstore'; print(sprintf('%J', store.switchCheck()));"),
            {'error': 'conflict'})


    def test_clear_boundary_excludes_old_log_events_and_keeps_later_ones(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker(self.fx.etc_dir / 'events.enabled')
        now = int(time.time())
        old_t = now - 100
        def line(t, action):
            stamp = time.strftime('%a %b %e %H:%M:%S %Y', time.gmtime(t))
            if action == 'Connected':
                return f'{stamp} daemon.info hostapd: wlan0: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff signal -55 dBm'
            return f"{stamp} daemon.notice netifd: Interface 'wan' is up"
        self.fx.log_fixture.write_text(line(old_t, 'Connected') + '\n')
        before = self.fx.run_expr("""
import * as s from 'cortex.analyticsstore';
import * as t from 'cortex.timeline';
let before = map(t.recent(), e => e.action);
let cleared = s.clear(false);
print(sprintf('%J', { before: before, cleared: cleared }));
""")
        self.assertIn('Connected', before['before'])
        self.assertEqual(before['cleared'], {'ok': True})
        # New log lines appear after the clear, even if the wall clock moved back.
        self.fx.log_fixture.write_text(line(old_t, 'Connected') + '\n' + line(old_t, 'WAN up') + '\n')
        out = self.fx.run_expr("""
import * as t from 'cortex.timeline';
print(sprintf('%J', { after: map(t.recent(), e => e.action) }));
""")
        self.assertNotIn('Connected', out['after'])
        self.assertIn('WAN up', out['after'])

    def test_clear_anchor_missing_falls_back_to_clear_time_same_boot(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker(self.fx.etc_dir / 'events.enabled')
        now = int(time.time())
        old_t = now - 100

        def line(t, action):
            stamp = time.strftime('%a %b %e %H:%M:%S %Y', time.gmtime(t))
            if action == 'Connected':
                return f'{stamp} daemon.info hostapd: wlan0: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff signal -55 dBm'
            return f"{stamp} daemon.notice netifd: Interface 'wan' is up"

        # The saved anchor is a log line that is not a timeline event.
        self.fx.log_fixture.write_text('Thu Jan  1 00:00:00 2026 daemon.info kernel: anchor\n')
        self.assertEqual(self.fx.run_expr(
            "import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.clear(false)));"),
            {'ok': True})
        # The log rotated or was cut, so the saved anchor is gone from this boot.
        self.fx.log_fixture.write_text(line(old_t, 'Connected') + '\n' + line(now + 1, 'WAN up') + '\n')
        after = self.fx.run_expr(
            "import * as t from 'cortex.timeline'; print(sprintf('%J', map(t.recent(), e => e.action)));")
        self.assertNotIn('Connected', after)
        self.assertIn('WAN up', after)

    def test_interrupted_clear_recovers_saved_position_without_hiding_new_events(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker(self.fx.etc_dir / 'events.enabled')
        now = int(time.time())
        old_t = now - 100

        def line(t, action):
            stamp = time.strftime('%a %b %e %H:%M:%S %Y', time.gmtime(t))
            if action == 'Connected':
                return f'{stamp} daemon.info hostapd: wlan0: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff signal -55 dBm'
            return f"{stamp} daemon.notice netifd: Interface 'wan' is up"

        old_line = line(old_t, 'Connected')
        self.fx.log_fixture.write_text(old_line + '\n')
        seed_events(self.fx.ram_dir / 'events.json', [old_event(old_t, 'Connected')])
        seed_events(self.fx.etc_dir / 'events.json', [old_event(old_t, 'Connected')])
        stop = self.fx.base / 'stop-boundary'
        mod = self.fx.modules / 'analyticsstore.uc'
        text = mod.read_text()
        text = text.replace("function boundaryAtLeast(t, seq, pos) {",
                            f"function boundaryAtLeast(t, seq, pos) {{\n\tif (fs.access('{stop.as_posix()}')) return false;", 1)
        mod.write_text(text)
        stop.write_text('1')
        failed = self.fx.run_expr(
            "import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.clear(false)));")
        self.assertEqual(failed, {'error': 'storage'})
        clear_file = self.fx.etc_dir / 'clear.json'
        saved = json.loads(clear_file.read_text())
        self.assertEqual(saved['count'], 1)
        self.assertEqual(saved['boot'], 'boot-1')
        # New events arrive after the clear marker was saved but before recovery.
        stop.unlink()
        self.fx.log_fixture.write_text(old_line + '\n' + line(old_t, 'WAN up') + '\n')
        self.fx.run_expr("import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.verify()));")
        self.assertFalse(clear_file.exists())
        boundary = json.loads((self.fx.etc_dir / 'cleared.json').read_text())
        self.assertEqual(boundary['anchor'], saved['anchor'])
        self.assertEqual(boundary['count'], saved['count'])
        self.assertFalse((self.fx.ram_dir / 'events.json').exists())
        self.assertFalse((self.fx.etc_dir / 'events.json').exists())
        after = self.fx.run_expr(
            "import * as t from 'cortex.timeline'; print(sprintf('%J', map(t.recent(), e => e.action)));")
        self.assertNotIn('Connected', after)
        self.assertIn('WAN up', after)

    def test_interrupted_clear_after_reboot_keeps_new_log_events(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker(self.fx.etc_dir / 'events.enabled')
        now = int(time.time())
        old_t = now - 100

        def line(t, action):
            stamp = time.strftime('%a %b %e %H:%M:%S %Y', time.gmtime(t))
            if action == 'Connected':
                return f'{stamp} daemon.info hostapd: wlan0: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff signal -55 dBm'
            return f"{stamp} daemon.notice netifd: Interface 'wan' is up"

        self.fx.log_fixture.write_text(line(old_t, 'Connected') + '\n')
        seed_events(self.fx.etc_dir / 'events.json', [old_event(old_t, 'Connected')])
        stop = self.fx.base / 'stop-boundary'
        mod = self.fx.modules / 'analyticsstore.uc'
        text = mod.read_text()
        text = text.replace("function boundaryAtLeast(t, seq, pos) {",
                            f"function boundaryAtLeast(t, seq, pos) {{\n\tif (fs.access('{stop.as_posix()}')) return false;", 1)
        mod.write_text(text)
        stop.write_text('1')
        failed = self.fx.run_expr(
            "import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.clear(false)));")
        self.assertEqual(failed, {'error': 'storage'})
        clear_file = self.fx.etc_dir / 'clear.json'
        saved = json.loads(clear_file.read_text())
        self.assertEqual(saved['boot'], 'boot-1')
        stop.unlink()
        # Power loss: the RAM log is empty and the next boot has a new id.
        self.reboot()
        self.fx.log_fixture.write_text(line(now, 'WAN up') + '\n')
        self.fx.run_expr("import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.verify()));")
        self.assertFalse(clear_file.exists())
        boundary = json.loads((self.fx.etc_dir / 'cleared.json').read_text())
        self.assertNotEqual(boundary['boot'], saved['boot'])
        self.assertEqual(boundary['anchor'], '')
        self.assertEqual(boundary['count'], 0)
        self.assertFalse((self.fx.etc_dir / 'events.json').exists())
        after = self.fx.run_expr(
            "import * as t from 'cortex.timeline'; print(sprintf('%J', map(t.recent(), e => e.action)));")
        self.assertIn('WAN up', after)

    def test_clear_after_wrong_future_clock_hides_new_log_events(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker(self.fx.etc_dir / 'events.enabled')
        now = int(time.time())
        old_t = now - 100
        def line(t, action):
            stamp = time.strftime('%a %b %e %H:%M:%S %Y', time.gmtime(t))
            if action == 'Connected':
                return f'{stamp} daemon.info hostapd: wlan0: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff signal -55 dBm'
            return f"{stamp} daemon.notice netifd: Interface 'wan' is up"
        self.fx.log_fixture.write_text(line(old_t, 'Connected') + '\n')
        self.assertEqual(self.fx.run_expr(
            "import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.clear(false)));"),
            {'ok': True})
        boundary = self.fx.etc_dir / 'cleared.json'
        saved = json.loads(boundary.read_text())
        self.assertEqual(saved['v'], 2)
        # The clock was wrong at the first clear. After it is corrected, a new
        # clear must advance the log position even though the old time is later.
        saved['t'] = now + 3600
        boundary.write_text(json.dumps(saved))
        os.chmod(boundary, 0o600)
        self.fx.log_fixture.write_text(line(old_t, 'Connected') + '\n' + line(old_t, 'WAN up') + '\n')
        self.assertEqual(self.fx.run_expr(
            "import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.clear(false)));"),
            {'ok': True})
        after = self.fx.run_expr("import * as t from 'cortex.timeline'; print(sprintf('%J', map(t.recent(), e => e.action)));")
        self.assertNotIn('Connected', after)
        self.assertNotIn('WAN up', after)
        # A legacy time-only boundary in the future must not be trusted either.
        boundary.write_text(json.dumps({'t': now + 7200}))
        os.chmod(boundary, 0o600)
        self.fx.log_fixture.write_text(line(old_t, 'Connected') + '\n' + line(old_t, 'WAN up') + '\n' +
                                       f"{time.strftime('%a %b %e %H:%M:%S %Y', time.gmtime(old_t))} daemon.notice netifd: Interface 'wan' is down\n")
        self.assertEqual(self.fx.run_expr(
            "import * as s from 'cortex.analyticsstore'; print(sprintf('%J', s.clear(false)));"),
            {'ok': True})
        after = self.fx.run_expr("import * as t from 'cortex.timeline'; print(sprintf('%J', map(t.recent(), e => e.action)));")
        self.assertNotIn('Connected', after)
        self.assertNotIn('WAN up', after)
        self.assertNotIn('WAN down', after)

    def test_device_state_first_boundary_and_state_cutoff(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker(self.fx.etc_dir / 'events.enabled')
        hist = self.fx.etc_dir / 'history.json'
        hist.write_text('{"days": 7}')
        hist.chmod(0o600)
        now = int(time.time())
        old_t = now - 40 * 86400
        mac = 'aa:bb:cc:dd:ee:ff'
        client = {'name': 'Phone', 'online': True, 'ip': '192.168.1.2', 'since': old_t}
        states = {'v': 1, 'first': old_t, 'last': now,
                  'key': {'clients': {mac: client}, 'aps': {}},
                  'd': [{'t': now - 3600, 'c': {mac: {'name': 'Phone', 'online': False, 'ip': '192.168.1.2', 'since': old_t}}, 'a': {}}]}
        seed_events(self.fx.ram_dir / 'states.json', states)
        out = self.fx.run_expr(f"""
import * as d from 'cortex.devicestate';
let cap = d.capture({now});
let s = d.state({{time: {old_t + 10}}});
print(sprintf('%J', {{ cap: cap, first: s.first, clients: length(s.clients) }}));
""")
        self.assertTrue(out['cap'])
        self.assertGreaterEqual(out['first'], now - 7 * 86400)
        self.assertEqual(out['clients'], 0)



    def test_device_state_without_time_returns_latest_after_lowering(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        self.fx.ram_dir.mkdir(mode=0o700)
        marker(self.fx.etc_dir / 'events.enabled')
        hist = self.fx.etc_dir / 'history.json'
        hist.write_text('{"days": 7}')
        hist.chmod(0o600)
        now = int(time.time())
        old_t = now - 40 * 86400
        mac = 'aa:bb:cc:dd:ee:ff'
        client = {'name': 'Phone', 'online': True, 'ip': '192.168.1.2', 'since': old_t}
        states = {'v': 1, 'first': old_t, 'last': old_t,
                  'key': {'clients': {mac: client}, 'aps': {}}, 'd': []}
        seed_events(self.fx.ram_dir / 'states.json', states)
        out = self.fx.run_expr(f"""
import * as d from 'cortex.devicestate';
let latest = d.state({{}});
let older = d.state({{time: {old_t}}});
print(sprintf('%J', {{ latest: map(latest.clients, c => c.mac), older: length(older.clients) }}));
""")
        self.assertEqual(out['latest'], [mac])
        self.assertEqual(out['older'], 0)


if __name__ == '__main__':
    unittest.main()
