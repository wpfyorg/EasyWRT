"""Isolated host runtime smoke test for the optional analytics add-on (r25).

Runs the real ucode ES modules copied into a private temporary root. Only
absolute fixture paths and the host uid ownership check are substituted, so
no state or marker file is written outside the temporary directory.
"""
import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import struct
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
UCODE = ROOT / '.work/ctest25/ucode'
CORTEX = ROOT / 'overlay/usr/share/ucode/cortex'
SERVICE = ROOT / 'overlay/usr/libexec/easywrt-analytics.uc'
BINS = [UCODE] if UCODE.is_file() and (UCODE.parent / 'fs.so').exists() else []


def geoip_header(count):
    return b'EWGEO1\0\0' + struct.pack('>I', count)


def make_geoip(etc_dir):
    records = [
        (socket.inet_aton('1.1.1.1'), socket.inet_aton('1.1.1.1'), b'AU'),
        (socket.inet_aton('8.8.8.8'), socket.inet_aton('8.8.8.8'), b'US'),
    ]
    v4 = geoip_header(len(records)) + b''.join(a + b + c for a, b, c in records)
    v6 = geoip_header(0)
    for name, data in (('geoip4.bin', v4), ('geoip6.bin', v6)):
        path = etc_dir / name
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
        self.logread.parent.mkdir(parents=True, exist_ok=True)
        (self.root / 'sys/class/block').mkdir(parents=True, exist_ok=True)

        mapping = {
            '/usr/share/ucode/cortex/eventhistory.uc': self.modules / 'eventhistory.uc',
            '/etc/easywrt-analytics': self.etc_dir,
            '/etc/easywrt-activity': self.activity_dir,
            '/tmp/easywrt-analytics': self.ram_dir,
            '/tmp/easywrt-log-drive': self.root / 'tmp/easywrt-log-drive',
            '/sbin/logread': self.logread,
            '/proc/net/': str(self.proc) + '/',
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
        for name in ('nf_conntrack', 'ip_conntrack', 'fib_trie', 'if_inet6'):
            (self.proc / name).write_text('')

        # Guard against a missed path rewrite writing outside the sandbox.
        for path in list(self.modules.glob('*.uc')) + [self.service]:
            text = path.read_text()
            for prefix in ('/etc/easywrt-analytics', '/etc/easywrt-activity',
                           '/tmp/easywrt-analytics', '/tmp/easywrt-log-drive',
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
                raise AssertionError('service did not exit')
        if proc.returncode != 0:
            raise AssertionError(f'service exited {proc.returncode}: {err}')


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
        self.assertEqual(sorted(p.name for p in self.fx.etc_dir.iterdir()), ['.sampler.lock', 'events.json'])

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

    def test_regional_sample_and_regions_only_service(self):
        self.fx.etc_dir.mkdir(mode=0o700)
        make_geoip(self.fx.etc_dir)
        self.fx.conntrack.write_text(
            'ipv4 2 tcp 6 100 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 '
            'sport=12345 dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 '
            'dport=12345 [ASSURED] mark=0 packets=1 bytes=1000 packets=1 bytes=1000 use=1\n')
        next_line = (
            'ipv4 2 tcp 6 100 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 '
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
            'ipv4 2 tcp 6 100 ESTABLISHED src=192.168.1.20 dst=1.1.1.1 '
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


if __name__ == '__main__':
    unittest.main()
