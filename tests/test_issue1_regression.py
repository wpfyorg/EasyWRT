"""Issue #1 regressions: missing ucode socket.so, dependency report and repair preflight.

Host tests use the real OpenWrt 25.12 ucode build in .work/ctest25 with its
native fs.so/socket.so. They do not load a real AdGuard Home daemon; HTTP
responses are local fixtures. Guest coverage lives in runtime/lifecycle-guest.sh.
"""
import base64
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from tests.test_addons_ops import BINS as ADDON_BINS

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
SHARE = OVERLAY / 'usr/share'
CTEST25 = ROOT / '.work/ctest25'
UCODE25 = CTEST25 / 'ucode'
SOCKET_SO = CTEST25 / 'socket.so'
FS_SO = CTEST25 / 'fs.so'
PROTECTION = SHARE / 'rpcd/ucode/easywrt-protection.uc'
EASYWRT = SHARE / 'rpcd/ucode/easywrt.uc'

EXPECTED_FEATURES = {
    'live': ['ucode-mod-uloop'],
    'clients': ['ucode-mod-socket', 'ucode-mod-uloop', 'ucode-mod-rtnl', 'ucode-mod-digest'],
    'activity': ['nlbwmon', 'luci-app-nlbwmon'],
    'history': ['luci-app-statistics', 'rrdtool1', 'collectd-mod-interface', 'collectd-mod-rrdtool'],
    'measurements': ['ucode-mod-socket', 'curl'],
    'channels': ['ucode-mod-uloop', 'ucode-mod-nl80211'],
    'protection': ['ucode-mod-socket'],
    'protection_pairing': ['python3-light', 'python3-bcrypt', 'coreutils-stat', 'curl'],
    'vpn': ['luci-proto-wireguard', 'wireguard-tools'],
    'wifi_qr': ['luci-lib-uqr'],
    'wol': ['etherwake'],
}
HOST_REQUIRES = 'requires .work/ctest25 ucode with real socket.so and fs.so'


def rewrite_paths(src, mapping):
    ordered = sorted(mapping.items(), key=lambda kv: -len(kv[0]))
    for i, (old, _) in enumerate(ordered):
        src = src.replace(old, f'__EWP_{i}__')
    for i, (_, new) in enumerate(ordered):
        src = src.replace(f'__EWP_{i}__', str(new))
    return src


class ProtectionFixture:
    """Isolated copy of the protection plugin with fixture modules and paths."""

    def __init__(self, tmp):
        self.tmp = tmp
        self.root = tmp / 'root'
        self.root.mkdir()
        self.config = self.root / 'etc/adguardhome/adguardhome.yaml'
        self.agdir = self.config.parent
        self.access_dir = self.root / 'etc/easywrt-protection'
        self.access = self.access_dir / 'access.json'
        self.ownership = self.root / 'etc/easywrt/service-ownership.json'
        self.bin = self.root / 'usr/bin/AdGuardHome'
        self.init = self.root / 'etc/init.d/adguardhome'
        for d in (self.agdir, self.root / 'etc/easywrt', self.root / 'etc/init.d',
                  self.root / 'usr/bin'):
            d.mkdir(parents=True, exist_ok=True)
        self.profile_file = self.root / 'blocking-profile'
        self.profile_file.write_text('none\n')
        self.mod = tmp / 'mod'
        (self.mod / 'cortex').mkdir(parents=True)
        self.write_modules()
        self.script = tmp / 'plugin.uc'
        self.script.write_text(self.source())
        self.missing_lib = tmp / 'missing-lib'
        self.missing_lib.mkdir()
        (self.missing_lib / 'fs.so').symlink_to(FS_SO)
        self.fake_lib = tmp / 'fake-lib'
        self.fake_lib.mkdir()
        (self.fake_lib / 'fs.so').symlink_to(FS_SO)
        (self.fake_lib / 'socket.so').write_bytes(b'')

    def source(self):
        src = rewrite_paths(PROTECTION.read_text(), {
            '/etc/adguardhome/adguardhome.yaml': self.config,
            '/etc/adguardhome/': str(self.agdir) + '/',
            '/etc/adguardhome': self.agdir,
            '/etc/easywrt-protection/access.json': self.access,
            '/etc/easywrt-protection/': str(self.access_dir) + '/',
            '/etc/easywrt-protection': self.access_dir,
            '/etc/easywrt/service-ownership.json': self.ownership,
            '/usr/bin/AdGuardHome': self.bin,
            '/etc/init.d/adguardhome': self.init,
        })
        src = src.replace('st.uid == 0', f'st.uid == {os.getuid()}')
        src = src.replace('st.uid != 0', f'st.uid != {os.getuid()}')
        src = src.replace("return { 'easywrt.protection':", "const __exported = { 'easywrt.protection':")
        src += """
let __method = ARGV[0], __args = json(ARGV[1] ?? '{}');
let __entry = __exported['easywrt.protection'][__method];
let __result = __entry.call({ args: __args });
print(sprintf('%J', { keys: sort(keys(__exported['easywrt.protection'])), result: __result }));
"""
        return src

    def write_modules(self):
        (self.mod / 'cortex/blocking.uc').write_text(f"""'use strict';
import * as fs from 'fs';
const PROFILE = '{self.profile_file}';
export function blocking(action, enabled) {{
	let p = trim(fs.readfile(PROFILE) ?? '');
	if (!length(p) || p == 'none') return {{}};
	return {{ profile: p, enabled: null, available: false }};
}}
""")
        (self.mod / 'cortex/service_ownership.uc').write_text(f"""'use strict';
import * as fs from 'fs';
const PATH = '{self.ownership}';
function read() {{
	try {{ return json(fs.readfile(PATH, 65536) ?? '{{}}'); }} catch (e) {{ return {{}}; }}
}}
function write(d) {{
	let f = fs.open(PATH, 'w', 0o600);
	if (!f) return false;
	f.write(sprintf('%J', d));
	f.close();
	return true;
}}
export function service(name) {{
	let d = read();
	return (d.services && d.services[name]) || {{}};
}}
export function set_service(name, entry) {{
	let d = read();
	if (!d.services) d.services = {{}};
	d.services[name] = entry;
	return write(d) ? {{ ok: true }} : {{ ok: false, error: 'write' }};
}}
""")

    def setup(self, installed=True, config=True, saved=None, ownership=None):
        if config:
            self.agdir.mkdir(parents=True, exist_ok=True)
            self.config.write_text(
                'http:\n  address: 127.0.0.1:3081\nusers:\n  - name: admin\n'
                '    password: $2a$10$' + 'A' * 53 + '\ndns:\n  port: 53\n')
        if installed:
            self.bin.write_text('#!/bin/sh\n')
            self.bin.chmod(0o755)
            self.init.write_text('#!/bin/sh\n')
            self.init.chmod(0o755)
        if saved is not None:
            self.access_dir.mkdir(parents=True, exist_ok=True)
            self.access_dir.chmod(0o700)
            self.access.write_text(json.dumps(saved))
            self.access.chmod(0o600)
        if ownership is not None:
            self.ownership.parent.mkdir(parents=True, exist_ok=True)
            self.ownership.write_text(json.dumps({'schema': 1, 'services': {'adguard': ownership}}))
            self.ownership.chmod(0o600)

    def run(self, method, args=None, lib=None):
        lib = lib or self.missing_lib
        cmd = [str(UCODE25), '-L', str(lib / '*.so'), '-L', str(self.mod / '*.uc'),
               str(self.script), method, json.dumps(args or {})]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
        if result.returncode != 0:
            raise AssertionError(f'{method} failed rc={result.returncode}\nstdout={result.stdout}\nstderr={result.stderr}')
        return json.loads(result.stdout)


@unittest.skipUnless(UCODE25.is_file() and FS_SO.is_file() and SOCKET_SO.is_file(), HOST_REQUIRES)
class MissingSocketProtectionTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.fx = ProtectionFixture(self.tmp)

    def tearDown(self):
        self.folder.cleanup()

    def test_plugin_registers_without_socket_and_degrades_with_status_preserved(self):
        ownership = {'mode': 'managed', 'origin': 'new', 'account_owned': True,
                     'config_owned': True, 'dns_owned': False}
        self.fx.setup(installed=True, saved={
            'user': 'easywrt_fixture', 'password': 'fixture-not-secret',
            'host': '127.0.0.1', 'port': 3081}, ownership=ownership)
        out = self.fx.run('engine', {'summary': False})
        for method in ('engine', 'toggle', 'pair', 'unpair', 'snapshot', 'configure'):
            self.assertIn(method, out['keys'])
        res = out['result']
        self.assertEqual(res.get('error'), 'dependency', res)
        self.assertEqual(res.get('missing'), ['ucode-mod-socket'], res)
        self.assertTrue(res['installed'])
        self.assertFalse(res['running'])
        self.assertTrue(res['saved'])
        self.assertFalse(res['managed'])
        self.assertEqual(res['ownership']['mode'], 'managed')
        self.assertEqual(res['ownership']['origin'], 'new')
        self.assertTrue(res['ownership']['account_owned'])
        self.assertTrue(res['status']['installed'])
        self.assertTrue(res['status']['saved'])
        self.assertFalse(res['status']['running'])

    def test_snapshot_configure_pair_return_dependency_error_not_auth(self):
        self.fx.setup(installed=True, saved=None)
        cases = [
            ('snapshot', {'user': 'admin', 'password': 'fixture'}),
            ('snapshot', {'user': '', 'password': ''}),
            ('configure', {'user': 'admin', 'password': 'fixture', 'action': 'protection', 'value': 'on'}),
            ('pair', {'user': 'admin', 'password': 'fixture'}),
            ('pair', {'user': '', 'password': ''}),
        ]
        for method, args in cases:
            with self.subTest(method=method, args=args):
                res = self.fx.run(method, args)['result']
                self.assertEqual(res.get('error'), 'dependency', res)
                self.assertEqual(res.get('missing'), ['ucode-mod-socket'], res)
                self.assertNotIn('auth', json.dumps(res))
                self.assertNotEqual(res.get('error'), 'credentials')

    def test_unpair_works_without_socket_and_clears_connected_ownership(self):
        self.fx.setup(installed=True, saved={
            'user': 'easywrt_fixture', 'password': 'fixture-not-secret',
            'host': '127.0.0.1', 'port': 3081},
            ownership={'mode': 'connected', 'origin': 'existing'})
        res = self.fx.run('unpair')['result']
        self.assertEqual(res, {'ok': True})
        self.assertFalse(self.fx.access.exists())
        data = json.loads(self.fx.ownership.read_text())
        self.assertEqual(data['services']['adguard']['mode'], 'unknown')

    def test_non_socket_lightweight_profile_still_works(self):
        self.fx.setup(installed=True)
        self.fx.profile_file.write_text('adblock-fast\n')
        res = self.fx.run('engine', {'summary': False})['result']
        self.assertEqual(res.get('profile'), 'adblock-fast')
        self.assertNotIn('missing', res)
        self.assertNotEqual(res.get('error'), 'dependency')

    def test_empty_fake_socket_so_does_not_fake_success(self):
        self.fx.setup(installed=True, saved={
            'user': 'easywrt_fixture', 'password': 'fixture-not-secret',
            'host': '127.0.0.1', 'port': 3081})
        res = self.fx.run('engine', {'summary': False}, lib=self.fx.fake_lib)['result']
        self.assertEqual(res.get('error'), 'dependency', res)
        self.assertEqual(res.get('missing'), ['ucode-mod-socket'], res)
        snapshot = self.fx.run('snapshot', {'user': 'admin', 'password': 'x'},
                               lib=self.fx.fake_lib)['result']
        self.assertEqual(snapshot.get('error'), 'dependency', snapshot)
        self.assertEqual(snapshot.get('missing'), ['ucode-mod-socket'], snapshot)


@unittest.skipUnless(UCODE25.is_file() and FS_SO.is_file() and SOCKET_SO.is_file(), HOST_REQUIRES)
class PresentSocketProtectionTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.fx = ProtectionFixture(self.tmp)
        self.requests = []
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                fixture.requests.append((self.path, self.headers.get('Authorization')))
                if self.path != '/control/status':
                    self.send_response(404)
                    self.end_headers()
                    return
                expected = 'Basic ' + base64.b64encode(b'admin:correct-pass').decode()
                if self.headers.get('Authorization') != expected:
                    body = b'{"error":"unauthorized"}'
                    self.send_response(401)
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                body = b'{"protection_enabled":true}'
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = HTTPServer(('127.0.0.1', 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop_server)

    def _stop_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

    def configure(self, installed=True):
        self.fx.setup(installed=installed, config=False)
        self.fx.agdir.mkdir(parents=True, exist_ok=True)
        self.fx.config.write_text(
            f'http:\n  address: 127.0.0.1:{self.port}\nusers:\n  - name: admin\n'
            '    password: $2a$10$' + 'A' * 53 + '\ndns:\n  port: 53\n')

    def test_present_socket_has_no_dependency_error_and_reports_real_auth(self):
        self.configure(installed=True)
        # Present socket: engine reports status without the dependency error.
        res = self.fx.run('engine', {'summary': False}, lib=CTEST25)['result']
        self.assertNotEqual(res.get('error'), 'dependency', res)
        self.assertNotIn('missing', res)
        self.assertTrue(res['installed'])
        self.assertFalse(res['running'])
        self.assertFalse(res['saved'])

        # Real HTTP 401 is reported as auth, not dependency/credentials.
        wrong = self.fx.run('snapshot', {'user': 'admin', 'password': 'wrong'},
                            lib=CTEST25)['result']
        self.assertEqual(wrong.get('error'), 'auth', wrong)
        self.assertNotIn('missing', wrong)
        self.assertFalse(self.fx.access.exists())

        no_saved = self.fx.run('snapshot', {'user': '', 'password': ''},
                               lib=CTEST25)['result']
        self.assertEqual(no_saved.get('error'), 'auth', no_saved)
        self.assertNotIn('missing', no_saved)

        wrong_pair = self.fx.run('pair', {'user': 'admin', 'password': 'wrong'},
                                 lib=CTEST25)['result']
        self.assertEqual(wrong_pair.get('error'), 'auth', wrong_pair)
        self.assertNotIn('missing', wrong_pair)

        # Correct credentials pair and save access with the real socket module.
        paired = self.fx.run('pair', {'user': 'admin', 'password': 'correct-pass'},
                             lib=CTEST25)['result']
        self.assertEqual(paired, {'ok': True})
        saved = json.loads(self.fx.access.read_text())
        self.assertEqual(saved['user'], 'admin')
        self.assertEqual(saved['port'], self.port)
        self.assertTrue(any(path == '/control/status' for path, _ in self.requests))
        unpaired = self.fx.run('unpair', lib=CTEST25)['result']
        self.assertEqual(unpaired, {'ok': True})
        self.assertFalse(self.fx.access.exists())


class DependencyReportFixture:
    def __init__(self, tmp):
        self.tmp = tmp
        self.protection = tmp / 'easywrt-protection.uc'
        self.adguard = tmp / 'AdGuardHome'
        self.adguard_init = tmp / 'adguardhome-init'
        self.adguard_config = tmp / 'adguardhome.yaml'
        self.python = tmp / 'python3'
        self.bcrypt_marker = tmp / 'bcrypt-ok'
        self.stat = tmp / 'stat'
        self.curl = tmp / 'curl'
        self.nlbwmon = tmp / 'nlbwmon'
        self.rrdtool = tmp / 'rrdtool'
        self.nlbwmon_action = tmp / 'nlbwmon-action'
        self.luci_statistics = tmp / 'luci_statistics'
        self.collectd_interface = tmp / 'collectd-interface.so'
        self.collectd_rrdtool = tmp / 'collectd-rrdtool.so'
        self.etherwake = tmp / 'etherwake'
        mapping = {
            '/usr/share/rpcd/ucode/easywrt-protection.uc': self.protection,
            '/usr/bin/AdGuardHome': self.adguard,
            '/etc/init.d/adguardhome': self.adguard_init,
            '/etc/adguardhome/adguardhome.yaml': self.adguard_config,
            '/usr/bin/python3': self.python,
            '/usr/bin/stat': self.stat,
            '/bin/stat': self.stat,
            '/usr/bin/curl': self.curl,
            '/usr/sbin/nlbwmon': self.nlbwmon,
            '/usr/libexec/nlbwmon-action': self.nlbwmon_action,
            '/etc/config/luci_statistics': self.luci_statistics,
            '/usr/bin/rrdtool': self.rrdtool,
            '/usr/lib/collectd/interface.so': self.collectd_interface,
            '/usr/lib/collectd/rrdtool.so': self.collectd_rrdtool,
            '/usr/bin/etherwake': self.etherwake,
            '/usr/sbin/etherwake': self.etherwake,
        }
        src = rewrite_paths(EASYWRT.read_text(), mapping)
        src = src.replace("return { 'easywrt':", "const __exported = { 'easywrt':")
        src += """
print(sprintf('%J', __exported['easywrt'].dependencies.call({ args: {} })));
"""
        self.script = tmp / 'easywrt.uc'
        self.script.write_text(src)
        self.missing_lib = tmp / 'missing-lib'
        self.missing_lib.mkdir()
        (self.missing_lib / 'fs.so').symlink_to(FS_SO)
        self.fake_lib = tmp / 'fake-lib'
        self.fake_lib.mkdir()
        (self.fake_lib / 'fs.so').symlink_to(FS_SO)
        (self.fake_lib / 'socket.so').write_bytes(b'')

    def set_installed(self, protection=True, adguard=True):
        for path, present in ((self.protection, protection), (self.adguard, adguard)):
            if present:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('// fixture installed marker\n')
            elif path.exists():
                path.unlink()

    def set_present(self, names):
        for path in (self.python, self.bcrypt_marker, self.stat, self.curl,
                     self.nlbwmon, self.rrdtool, self.nlbwmon_action,
                     self.luci_statistics, self.collectd_interface,
                     self.collectd_rrdtool, self.etherwake):
            if path.exists():
                path.unlink()
        if 'python3-light' in names:
            self.python.write_text(
                '#!/bin/sh\n'
                f'if [ "$1" = "-I" ] && [ -f {self.bcrypt_marker} ]; then exit 0; fi\n'
                'exit 1\n')
            self.python.chmod(0o755)
        if 'python3-bcrypt' in names:
            self.bcrypt_marker.write_text('ok\n')
        if 'coreutils-stat' in names:
            self.stat.write_text('#!/bin/sh\nexit 0\n')
            self.stat.chmod(0o755)
        for name, path in (('curl', self.curl), ('nlbwmon', self.nlbwmon),
                           ('rrdtool1', self.rrdtool), ('etherwake', self.etherwake)):
            if name in names:
                path.write_text('#!/bin/sh\nexit 0\n')
                path.chmod(0o755)
        for name, path in (('luci-app-nlbwmon', self.nlbwmon_action),
                           ('luci-app-statistics', self.luci_statistics),
                           ('collectd-mod-interface', self.collectd_interface),
                           ('collectd-mod-rrdtool', self.collectd_rrdtool)):
            if name in names:
                path.write_text('fixture\n')

    def run(self, lib=None):
        lib = lib or self.missing_lib
        cmd = [str(UCODE25), '-L', str(lib / '*.so'), str(self.script)]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
        if result.returncode != 0:
            raise AssertionError(f'dependencies failed rc={result.returncode}\n{result.stdout}\n{result.stderr}')
        return json.loads(result.stdout)['missing']


@unittest.skipUnless(UCODE25.is_file() and FS_SO.is_file() and SOCKET_SO.is_file(), HOST_REQUIRES)
class DependencyReportTest(unittest.TestCase):
    FILE_PACKAGES = (
        'activity', 'history',
    )
    NON_MODULE_PACKAGES = (
        'curl', 'python3-light', 'python3-bcrypt', 'coreutils-stat',
        'nlbwmon', 'luci-app-nlbwmon', 'luci-app-statistics', 'rrdtool1',
        'collectd-mod-interface', 'collectd-mod-rrdtool', 'etherwake',
    )

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.fx = DependencyReportFixture(self.tmp)

    def tearDown(self):
        self.folder.cleanup()

    def test_exact_feature_keys_and_package_names_when_all_missing(self):
        self.fx.set_installed()
        self.fx.set_present([])
        missing = self.fx.run()
        # VPN and Wi-Fi QR packages are reported only with their add-on installed.
        reported = {k: v for k, v in EXPECTED_FEATURES.items() if k not in ('vpn', 'wifi_qr')}
        self.assertEqual(set(missing), set(reported))
        for feature, packages in reported.items():
            self.assertEqual(sorted(missing[feature]), sorted(packages), feature)

    def test_protection_keys_exist_without_plugin_or_adguard(self):
        self.fx.set_installed(protection=False, adguard=False)
        missing = self.fx.run()
        self.assertEqual(set(missing), set(EXPECTED_FEATURES) - {'vpn', 'wifi_qr'})
        self.assertEqual(missing['protection'], [])
        self.assertEqual(missing['protection_pairing'], [])

    def test_socket_repair_clears_socket_but_not_other_native_modules(self):
        self.fx.set_installed()
        self.fx.set_present(self.NON_MODULE_PACKAGES)
        missing = self.fx.run(lib=CTEST25)
        self.assertEqual(missing['clients'],
                         ['ucode-mod-uloop', 'ucode-mod-rtnl', 'ucode-mod-digest'])
        self.assertEqual(missing['measurements'], [])
        self.assertEqual(missing['protection'], [])
        self.assertEqual(missing['protection_pairing'], [])
        self.assertEqual(missing['live'], ['ucode-mod-uloop'])
        self.assertEqual(missing['activity'], [])
        self.assertEqual(missing['history'], [])
        self.assertEqual(missing['channels'], ['ucode-mod-uloop', 'ucode-mod-nl80211'])

    def test_empty_fake_socket_so_does_not_satisfy_runtime_dependency(self):
        self.fx.set_installed()
        self.fx.set_present(self.NON_MODULE_PACKAGES)
        missing = self.fx.run(lib=self.fx.fake_lib)
        self.assertEqual(missing['protection'], ['ucode-mod-socket'])
        self.assertEqual(missing['measurements'], ['ucode-mod-socket'])
        self.assertIn('ucode-mod-socket', missing['clients'])

    def test_repaired_dependency_report_is_distinct_from_service_unavailable(self):
        self.fx.set_installed()
        self.fx.set_present(self.NON_MODULE_PACKAGES)
        repaired = self.fx.run(lib=CTEST25)
        self.assertEqual(repaired['protection'], [])
        self.assertEqual(repaired['protection_pairing'], [])

        pdir = self.tmp / 'protection'
        pdir.mkdir()
        fx = ProtectionFixture(pdir)
        fx.setup(installed=False, config=False)
        unavailable = fx.run('engine', {'summary': False}, lib=CTEST25)['result']
        self.assertFalse(unavailable['installed'])
        self.assertNotEqual(unavailable.get('error'), 'dependency')
        self.assertNotIn('missing', unavailable)


class FeatureFixtureMixin:
    def source(self):
        src = super().source()
        q = lambda p: "'" + str(p) + "'"
        src = src.replace("'/etc/apk/repositories'", q(self.feed_apk))
        src = src.replace("'/etc/opkg/distfeeds.conf'", q(self.feed_opkg))
        src = src.replace("const JOB_PROC = '/proc';", "const JOB_PROC = " + q(self.proc) + ";")
        src = src.replace("stat('/proc/' + pid + '/stat')", "stat(" + q(self.proc) + " + '/' + pid + '/stat')")
        return src


def feature_fixture(tmp):
    from tests.test_addons_ops import Fixture as AddonsFixture

    class FeatureFixture(FeatureFixtureMixin, AddonsFixture):
        def __init__(self, folder):
            super().__init__(folder)
            self.feed_apk = folder / 'apk-repositories'
            self.feed_opkg = folder / 'opkg-distfeeds'
            self.feed_apk.parent.mkdir(parents=True, exist_ok=True)
            self.feed_apk.write_text(
                'https://downloads.openwrt.org/releases/25.12.6/packages/x86_64/base\n')
            self.feed_opkg.write_text(
                'src/gz openwrt_base https://downloads.openwrt.org/releases/24.10.5/packages/x86_64/base\n')

        def _write_manager(self, path, kind):
            super()._write_manager(path, kind)
            body = path.read_text()
            patch = (
                "if args[:1] == ['update'] and len(args) == 1:\n"
                "    if control().get('update') == 'fail':\n"
                "        sys.exit(1)\n"
                "    Path(str(CONTROL) + '.updated').write_text('ok')\n"
                "    sys.exit(0)\n"
            )
            marker = "if KIND == 'apk' and 'add' in args:"
            body = body.replace(marker, patch + marker, 1)
            path.write_text(body)
            path.chmod(0o700)

    return FeatureFixture(tmp)


@unittest.skipUnless(ADDON_BINS, 'requires local ucode builds with fs.so')
class FeatureRepairPreflightTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.fx = feature_fixture(self.tmp)
        self.exe = ADDON_BINS[-1]
        (self.fx.config / 'easywrt').write_text("config update 'update'\n\toption auto '1'\n")

    def tearDown(self):
        self.fx.close()
        for p in (self.fx.config, self.fx.lock_parent, self.fx.addons_dir):
            try:
                p.chmod(0o755)
            except OSError:
                pass
        self.folder.cleanup()

    def ready(self):
        self.fx.df_tool()
        self.fx.write_catalog(self.fx.build_catalog())

    def call(self, method, **args):
        self.fx.write_script(self.exe)
        return self.fx.invoke(self.exe, method, args)

    def assert_no_mutation(self):
        self.assertEqual(self.fx.mutation_calls(), [])
        self.assertFalse(self.fx.lock_dir.exists())

    def test_feature_acl_scopes_read_review_and_write_apply(self):
        acl = json.loads((SHARE / 'rpcd/acl.d/easywrt-addons.json').read_text())['easywrt-addons']
        read = acl['read']['ubus']['easywrt.addons']
        write = acl['write']['ubus']['easywrt.addons']
        self.assertIn('feature_review', read)
        self.assertIn('feature_apply', write)
        self.assertNotIn('feature_apply', read)
        self.assertNotIn('feature_review', write)
        self.assertFalse(set(read) & set(write))
        for role in ('easywrt-protection.json', 'easywrt-profiles.json'):
            data = (SHARE / 'rpcd/acl.d' / role).read_text()
            self.assertNotIn('feature_apply', data)
            self.assertNotIn('feature_review', data)

    def test_feature_allowlist_and_unknown_feature(self):
        self.ready()
        unknown = self.call('feature_review', feature='bogus')
        self.assertFalse(unknown['ok'])
        self.assertEqual(unknown['error'], 'unknown_feature')
        self.assertFalse(unknown['can_apply'])
        applied = self.call('feature_apply', feature='bogus', confirm=True)
        self.assertFalse(applied['ok'])
        self.assertEqual(applied['error'], 'unknown_feature')
        for feature, packages in EXPECTED_FEATURES.items():
            with self.subTest(feature=feature):
                review = self.call('feature_review', feature=feature)
                self.assertTrue(review['ok'], review)
                self.assertEqual(review['feature'], feature)
                self.assertEqual(review['packages'], packages)
                self.assertEqual(sorted(review['missing']), sorted(packages))
                self.assertTrue(review['can_apply'])
                self.assertEqual([s['id'] for s in review['steps']], ['feeds', 'packages', 'reload'])
                self.assertNotIn('service', review)
                self.assertNotIn('uci', review)
        self.assert_no_mutation()

    def test_missing_catalog_allows_feature_repair_but_not_addons(self):
        self.fx.df_tool()
        review = self.call('feature_review', feature='activity')
        self.assertTrue(review['ok'], review)
        self.assertTrue(review['can_apply'])
        self.assertEqual(review['blockers'], [])
        applied = self.call('feature_apply', feature='activity')
        self.assertFalse(applied['ok'])
        self.assertEqual(applied['error'], 'confirmation_required')
        self.assert_no_mutation()

        addon_review = self.call('review', ids=['speedtest'])
        self.assertFalse(addon_review['ok'])
        self.assertFalse(addon_review['can_apply'])
        self.assertTrue(any('metadata' in b or 'catalog' in b or 'unavailable' in b
                            for b in addon_review['blockers']), addon_review)
        addon_apply = self.call('apply', ids=['speedtest'], confirm=True)
        self.assertFalse(addon_apply['ok'])
        self.assertEqual(addon_apply['error'], 'install_unavailable')
        self.assert_no_mutation()

    def test_confirmation_required_before_repair_job(self):
        self.ready()
        res = self.call('feature_apply', feature='activity')
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'confirmation_required')
        self.assert_no_mutation()

    def test_missing_feeds_offline_and_low_space_block_preflight(self):
        self.ready()
        self.fx.feed_apk.unlink()
        self.fx.feed_opkg.unlink()
        review = self.call('feature_review', feature='history')
        self.assertFalse(review['ok'])
        self.assertTrue(any('feed' in b.lower() for b in review['blockers']), review)
        applied = self.call('feature_apply', feature='history', confirm=True)
        self.assertEqual(applied['error'], 'blocked')
        self.assertTrue(any('feed' in b.lower() for b in applied['blockers']), applied)
        self.assert_no_mutation()

        self.fx.feed_apk.write_text('https://downloads.openwrt.org/releases/25.12.6/packages/x86_64/base\n')
        self.fx.feed_opkg.write_text('src/gz openwrt_base https://downloads.openwrt.org/releases/24.10.5/packages/x86_64/base\n')
        self.fx.offline.write_text('offline\n')
        review = self.call('feature_review', feature='protection_pairing')
        self.assertFalse(review['ok'])
        self.assertTrue(any('offline' in b.lower() for b in review['blockers']), review)
        applied = self.call('feature_apply', feature='protection_pairing', confirm=True)
        self.assertEqual(applied['error'], 'blocked')
        self.assertTrue(any('offline' in b.lower() for b in applied['blockers']), applied)
        self.assert_no_mutation()
        self.fx.offline.unlink()

        self.fx.df_tool(storage=1000, tmp=100000)
        review = self.call('feature_review', feature='protection')
        self.assertFalse(review['ok'])
        self.assertTrue(any('space' in b.lower() for b in review['blockers']), review)
        applied = self.call('feature_apply', feature='protection', confirm=True)
        self.assertEqual(applied['error'], 'blocked')
        self.assertTrue(any('space' in b.lower() for b in applied['blockers']), applied)
        self.assert_no_mutation()

    def test_busy_locks_block_preflight_without_mutation(self):
        self.ready()
        self.fx.hold_apk_lock()
        try:
            review = self.call('feature_review', feature='activity')
            self.assertFalse(review['ok'])
            self.assertTrue(any('busy' in b.lower() for b in review['blockers']), review)
            applied = self.call('feature_apply', feature='activity', confirm=True)
            self.assertEqual(applied['error'], 'blocked')
            self.assertTrue(any('busy' in b.lower() for b in applied['blockers']), applied)
            self.assert_no_mutation()
        finally:
            self.fx.close()

        proc = self.fx.proc / str(os.getpid())
        proc.mkdir(parents=True, exist_ok=True)
        (proc / 'stat').write_text('fixture\n')
        self.fx.lock_dir.mkdir(parents=True)
        (self.fx.lock_dir / 'owner').write_text(
            f'addon:{os.getpid()}:{int(__import__("time").time())}\n')
        review = self.call('feature_review', feature='activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('another add-on' in b.lower() for b in review['blockers']), review)
        applied = self.call('feature_apply', feature='activity', confirm=True)
        self.assertEqual(applied['error'], 'blocked')
        self.assertEqual(self.fx.mutation_calls(), [])
        shutil.rmtree(self.fx.lock_dir)

        self.fx.update_job.write_text(json.dumps({
            'id': 'issue1-update', 'done': False, 'pid': os.getpid(),
            't0': int(__import__('time').time())}))
        review = self.call('feature_review', feature='activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('update' in b.lower() for b in review['blockers']), review)
        applied = self.call('feature_apply', feature='activity', confirm=True)
        self.assertEqual(applied['error'], 'blocked')
        self.assert_no_mutation()
        self.fx.update_job.unlink()

    def test_blocked_repair_does_not_overwrite_uci_or_services(self):
        self.ready()
        cfg = self.fx.config / 'easywrt'
        before = cfg.read_bytes()
        self.fx.offline.write_text('offline\n')
        res = self.call('feature_apply', feature='activity', confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(cfg.read_bytes(), before)
        self.assert_no_mutation()
        self.assertFalse((self.fx.etc / 'config/usteer').exists())
        self.assertFalse((self.fx.etc / 'config/dawn').exists())


if __name__ == '__main__':
    unittest.main()
