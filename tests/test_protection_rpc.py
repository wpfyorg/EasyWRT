"""easywrt.protection RPC must load without the optional ucode socket module."""
import base64
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[1]
SHARE = ROOT / 'overlay/usr/share'
BACKEND = SHARE / 'rpcd/ucode/easywrt-protection.uc'
OWNERSHIP = SHARE / 'ucode/cortex/service_ownership.uc'
LIFECYCLE = SHARE / 'ucode/cortex/adguard_lifecycle.uc'
DNS_LIFECYCLE = SHARE / 'ucode/cortex/dns_lifecycle.uc'

BINS = [p for p in sorted((ROOT / '.work').glob('ctest*/ucode'), reverse=True)
        if p.is_file() and (p.parent / 'fs.so').is_file() and (p.parent / 'socket.so').is_file()]


def rewrite(src, mapping):
    ordered = sorted(mapping.items(), key=lambda kv: -len(kv[0]))
    for i, (old, _) in enumerate(ordered):
        src = src.replace(old, f'__EWPATH_{i}__')
    for i, (_, new) in enumerate(ordered):
        src = src.replace(f'__EWPATH_{i}__', new)
    return src


class ProtectionFixture:
    def __init__(self, tmp, exe, *, socket_present=True, running=False,
                 installed=False, profile=None):
        self.tmp = tmp
        self.exe = exe
        self.mod = tmp / 'mod'
        (self.mod / 'cortex').mkdir(parents=True)
        os.symlink(exe.parent / 'fs.so', self.mod / 'fs.so')
        if socket_present:
            os.symlink(exe.parent / 'socket.so', self.mod / 'socket.so')

        self.config_path = tmp / 'etc/adguardhome/adguardhome.yaml'
        self.config_path.parent.mkdir(parents=True)
        self.access_dir = tmp / 'etc/easywrt-protection'
        self.state_path = tmp / 'etc/easywrt/service-ownership.json'
        self.state_path.parent.mkdir(parents=True)
        self.bin_path = tmp / 'usr/bin/AdGuardHome'
        self.bin_path.parent.mkdir(parents=True)
        self.init_path = tmp / 'etc/init.d/adguardhome'
        self.init_path.parent.mkdir(parents=True)
        self.banip_init = tmp / 'etc/init.d/banip'
        self.banip_service = tmp / 'usr/bin/banip-service.sh'
        self.banip_runtime = tmp / 'var/run/banIP/banIP.runtime.json'
        self.banip_luci = tmp / 'usr/share/luci/menu.d/luci-app-banip.json'
        if installed:
            self.bin_path.write_text('#!/bin/sh\n')
            self.bin_path.chmod(0o755)

        if running:
            (self.mod / 'ubus.uc').write_text(
                "return { connect: function() { return { call: function() { "
                "return { adguardhome: { instances: { x: { running: true } } } }; }, "
                "disconnect: function() {} }; } };\n")

        blocking = profile or {'profile': 'none', 'enabled': None, 'available': False}
        (self.mod / 'cortex/blocking.uc').write_text(
            "'use strict';\n"
            f"export function blocking(action, enabled) {{ return {json.dumps(blocking)}; }}\n")

        ownership_paths = {
            '/etc/easywrt/service-ownership.json': str(self.state_path),
            '/etc/easywrt/backups': str(tmp / 'etc/easywrt/backups'),
            '/etc/easywrt/transactions': str(tmp / 'etc/easywrt/transactions'),
            '/etc/adguardhome/adguardhome.yaml': str(self.config_path),
            '/etc/easywrt-protection/access.json': str(self.access_dir / 'access.json'),
            '/etc/init.d/adguardhome': str(self.init_path),
            '/usr/bin/AdGuardHome': str(self.bin_path),
        }
        (self.mod / 'cortex/service_ownership.uc').write_text(
            rewrite(OWNERSHIP.read_text(), ownership_paths))
        shutil.copy2(LIFECYCLE, self.mod / 'cortex/adguard_lifecycle.uc')
        shutil.copy2(DNS_LIFECYCLE, self.mod / 'cortex/dns_lifecycle.uc')

        mapping = {
            '/etc/adguardhome/adguardhome.yaml': str(self.config_path),
            '/etc/adguardhome/.easywrt-pauses.json': str(tmp / 'etc/adguardhome/.easywrt-pauses.json'),
            '/etc/easywrt-protection': str(self.access_dir),
            '/etc/easywrt/service-ownership.json': str(self.state_path),
            '/usr/bin/AdGuardHome': str(self.bin_path),
            '/etc/init.d/adguardhome': str(self.init_path),
            '/etc/init.d/banip': str(self.banip_init),
            '/usr/bin/banip-service.sh': str(self.banip_service),
            '/var/run/banIP/banIP.runtime.json': str(self.banip_runtime),
            '/var/run/banip_runtime.json': str(self.banip_runtime.parent.parent / 'banip_runtime.json'),
            '/usr/share/luci/menu.d/luci-app-banip.json': str(self.banip_luci),
        }
        source = rewrite(BACKEND.read_text(), mapping)
        source = source.replace('st.uid == 0', f'st.uid == {os.getuid()}')
        source = source.replace('st.uid != 0', f'st.uid != {os.getuid()}')
        source = source.replace("return { 'easywrt.protection':", "const obj = { 'easywrt.protection':")
        self.plugin_source = source
        source += ("\nlet request = json(ARGV[1]); "
                   "print(sprintf('%J', obj['easywrt.protection'][ARGV[0]].call({ args: request })));\n")
        self.script = tmp / 'protection.uc'
        self.script.write_text(source)

    def write_config(self, port=3000, host='127.0.0.1', protection=True):
        self.config_path.write_text(
            f"http:\n  address: {host}:{port}\n"
            f"filtering:\n  protection_enabled: {'true' if protection else 'false'}\n")

    def save_access(self, managed=False):
        self.access_dir.mkdir(parents=True, exist_ok=True)
        self.access_dir.chmod(0o700)
        access = self.access_dir / 'access.json'
        access.write_text(json.dumps({
            'user': 'admin', 'password': 'dummy', 'host': '127.0.0.1',
            'port': 3000, 'managed': managed}))
        access.chmod(0o600)
        return access

    def write_ownership(self, mode='managed', origin='new'):
        self.state_path.parent.chmod(0o700)
        self.state_path.write_text(json.dumps({
            'schema': 1, 'services': {'adguard': {
                'mode': mode, 'origin': origin, 'account_owned': True}}}))
        self.state_path.chmod(0o600)

    def install_banip(self, *, via='init', luci=True, runtime=None):
        target = self.banip_init if via == 'init' else self.banip_service
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text('#!/bin/sh\n')
        target.chmod(0o755)
        if luci:
            self.banip_luci.parent.mkdir(parents=True, exist_ok=True)
            self.banip_luci.write_text('{"admin/services/banip":{}}\n')
        if runtime is not None:
            self.banip_runtime.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(runtime, str):
                self.banip_runtime.write_text(runtime)
            else:
                self.banip_runtime.write_text(json.dumps(runtime))

    def call(self, method, **args):
        return self.run_script(self.script, method, args)

    def run_script(self, script, method, args):
        result = subprocess.run(
            [str(self.exe), '-L', str(self.mod / '*.so'), '-L', str(self.mod / '*.uc'),
             str(script), method, json.dumps(args)],
            capture_output=True, text=True, timeout=15)
        if result.returncode != 0:
            raise AssertionError(result.stderr)
        return json.loads(result.stdout)

    def run_source(self, suffix):
        script = self.tmp / 'custom.uc'
        script.write_text(self.plugin_source + suffix)
        result = subprocess.run(
            [str(self.exe), '-L', str(self.mod / '*.so'), '-L', str(self.mod / '*.uc'),
             str(script)],
            capture_output=True, text=True, timeout=15)
        if result.returncode != 0:
            raise AssertionError(result.stderr)
        return result.stdout


class OneShotServer(threading.Thread):
    def __init__(self, response, host='127.0.0.1'):
        super().__init__(daemon=True)
        self.response = response
        self.received = b''
        family = socket.AF_INET6 if ':' in host else socket.AF_INET
        self.sock = socket.socket(family)
        try:
            self.sock.bind((host, 0))
            self.sock.listen(1)
        except OSError:
            self.sock.close()
            raise
        self.port = self.sock.getsockname()[1]

    def run(self):
        conn, _ = self.sock.accept()
        conn.settimeout(3)
        data = b''
        while b'\r\n\r\n' not in data:
            chunk = conn.recv(4096)
            if not chunk:
                break
            data += chunk
        self.received = data
        conn.sendall(self.response)
        conn.close()
        self.sock.close()


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so and socket.so')
class ProtectionRpcTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.exe = BINS[0]

    def tearDown(self):
        self.folder.cleanup()

    def test_missing_socket_registers_and_engine_reports_dependency(self):
        for installed, expected_profile, expected_mode in (
                (False, 'none', 'none'), (True, 'adguardhome', 'external')):
            with self.subTest(installed=installed):
                folder = tempfile.TemporaryDirectory()
                self.addCleanup(folder.cleanup)
                fx = ProtectionFixture(Path(folder.name), self.exe,
                                       socket_present=False, installed=installed)
                fx.write_config()
                result = fx.call('engine', summary=False)
                self.assertEqual(result['error'], 'dependency')
                self.assertEqual(result['missing'], ['ucode-mod-socket'])
                self.assertEqual(result['profile'], expected_profile)
                self.assertEqual(result['installed'], installed)
                self.assertFalse(result['running'])
                self.assertFalse(result['available'])
                self.assertIsNone(result['enabled'])
                self.assertFalse(result['saved'])
                self.assertFalse(result['managed'])
                self.assertEqual(result['ownership']['mode'], expected_mode)
                self.assertEqual(result['status']['installed'], installed)
                self.assertFalse(result['status']['running'])
                self.assertFalse(result['status']['saved'])
                self.assertFalse(result['status']['managed'])
                self.assertEqual(result['status']['setup'], installed)

    def test_missing_socket_running_engine_preserves_status_and_ownership(self):
        fx = ProtectionFixture(self.tmp, self.exe, socket_present=False,
                               running=True, installed=True)
        fx.write_config(protection=True)
        fx.save_access(managed=True)
        fx.write_ownership(mode='managed', origin='new')
        result = fx.call('engine', summary=False)
        self.assertEqual(result['error'], 'dependency')
        self.assertEqual(result['missing'], ['ucode-mod-socket'])
        self.assertEqual(result['profile'], 'adguardhome')
        self.assertTrue(result['installed'])
        self.assertTrue(result['running'])
        self.assertTrue(result['saved'])
        self.assertTrue(result['managed'])
        self.assertFalse(result['available'])
        self.assertIsNone(result['enabled'])
        self.assertTrue(result['configured'])
        self.assertEqual(result['ownership']['mode'], 'managed')
        self.assertEqual(result['ownership']['origin'], 'new')
        self.assertTrue(result['ownership']['account_owned'])
        self.assertEqual(result['status'], {
            'installed': True, 'running': True, 'saved': True,
            'managed': True, 'setup': False})

        dependency = {'error': 'dependency', 'missing': ['ucode-mod-socket']}
        self.assertEqual(fx.call('toggle', enabled=True), dependency)
        self.assertEqual(fx.call('snapshot', user='admin', password='dummy'), dependency)
        self.assertEqual(fx.call('configure', user='admin', password='dummy',
                                 action='protection', value='off'), dependency)
        self.assertEqual(fx.call('pair', user='admin', password='dummy'), dependency)

    def test_missing_socket_unpair_and_lightweight_profile_still_work(self):
        fx = ProtectionFixture(self.tmp, self.exe, socket_present=False, installed=True)
        access = fx.save_access(managed=False)
        fx.write_ownership(mode='connected', origin='existing')
        result = fx.call('unpair')
        self.assertEqual(result, {'ok': True})
        self.assertFalse(access.exists())
        state = json.loads(fx.state_path.read_text())
        self.assertEqual(state['services']['adguard']['mode'], 'unknown')

        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        light = ProtectionFixture(
            Path(folder.name), self.exe, socket_present=False,
            profile={'profile': 'adblock-fast', 'enabled': True, 'available': True})
        result = light.call('engine', summary=False)
        self.assertEqual(result, {'profile': 'adblock-fast', 'enabled': True, 'available': True})
        self.assertNotIn('error', result)
        result = light.call('toggle', enabled=True)
        self.assertEqual(result['profile'], 'adblock-fast')
        self.assertNotIn('error', result)

    def test_registration_args_defaults_have_no_null_and_lifecycle_choice_defaults(self):
        fx = ProtectionFixture(self.tmp, self.exe, socket_present=False, installed=True)
        output = fx.run_source(
            "\nlet defaults = {};\n"
            "for (let name, entry in obj['easywrt.protection']) defaults[name] = entry.args ?? {};\n"
            "print(sprintf('%J', defaults));\n")
        defaults = json.loads(output)
        self.assertEqual(set(defaults), {
            'engine', 'toggle', 'pair', 'unpair', 'snapshot', 'services', 'configure',
            'detect', 'review', 'apply', 'lifecycle_detect', 'lifecycle_review', 'lifecycle_apply'})
        for method, args in defaults.items():
            with self.subTest(method=method):
                stack = [args]
                while stack:
                    value = stack.pop()
                    if isinstance(value, dict):
                        stack.extend(value.values())
                    elif isinstance(value, list):
                        stack.extend(value)
                    else:
                        self.assertIsNotNone(value, (method, args))
        for method in ('review', 'apply', 'lifecycle_review', 'lifecycle_apply'):
            self.assertEqual(defaults[method]['choice'], '')
            self.assertEqual(defaults[method]['action'], '')
            self.assertEqual(defaults[method]['options'], {})

        (fx.mod / 'cortex/adguard_lifecycle.uc').write_text(
            "'use strict';\n"
            "export function detect() { return { service: 'adguard' }; }\n"
            "export function review(action, choice, options) { return { method: 'review', action, choice, options }; }\n"
            "export function apply(action, choice, options) { return { method: 'apply', action, choice, options }; }\n")
        for method in ('review', 'apply', 'lifecycle_review', 'lifecycle_apply'):
            with self.subTest(method=method):
                result = fx.call(method, action='import')
                self.assertEqual(result['choice'], None)
                self.assertEqual(result['action'], 'import')
                self.assertEqual(result['options'], {})
                result = fx.call(method, action='import', choice='')
                self.assertEqual(result['choice'], None)
                result = fx.call(method, action='import', choice='managed')
                self.assertEqual(result['choice'], 'managed')

    def test_missing_socket_priority_across_config_and_daemon_states(self):
        configs = (
            ('missing_config', None, False),
            ('users_present', "http:\n  address: 127.0.0.1:3000\nusers:\n  - name: admin\n", False),
            ('lan_listener', "http:\n  address: 192.168.1.10:3000\n", False),
            ('stopped_daemon', "http:\n  address: 127.0.0.1:3000\n", False),
            ('running_daemon', "http:\n  address: 127.0.0.1:3000\n", True),
        )
        dependency = {'error': 'dependency', 'missing': ['ucode-mod-socket']}
        for name, config, running in configs:
            for method, args in (
                    ('snapshot', {'user': 'admin', 'password': 'dummy'}),
                    ('snapshot', {'user': '', 'password': ''}),
                    ('configure', {'user': 'admin', 'password': 'dummy',
                                   'action': 'protection', 'value': 'on'}),
                    ('toggle', {'enabled': True}),
                    ('toggle', {'enabled': False}),
                    ('pair', {'user': 'admin', 'password': 'dummy'}),
                    ('pair', {'user': '', 'password': ''})):
                with self.subTest(state=name, method=method, args=args):
                    folder = tempfile.TemporaryDirectory()
                    self.addCleanup(folder.cleanup)
                    fx = ProtectionFixture(Path(folder.name), self.exe,
                                           socket_present=False, running=running,
                                           installed=True)
                    if config is not None:
                        fx.config_path.write_text(config)
                    self.assertEqual(fx.call(method, **args), dependency)

    def test_socket_retry_after_install_in_same_process(self):
        fx = ProtectionFixture(self.tmp, self.exe, socket_present=False, installed=True)
        staged = fx.mod / 'socket.staged'
        shutil.copy2(self.exe.parent / 'socket.so', staged)
        output = fx.run_source(
            "\nlet first = socket_module();\n"
            f"fs.rename({json.dumps(str(staged))}, {json.dumps(str(fx.mod / 'socket.so'))});\n"
            "let second = socket_module();\n"
            "print(sprintf('%J', { first: first == null ? null : type(first), "
            "second: second == null ? null : type(second) }));\n")
        result = json.loads(output)
        self.assertIsNone(result['first'])
        self.assertEqual(result['second'], 'object')

    def test_missing_socket_lifecycle_detect_still_loads(self):
        fx = ProtectionFixture(self.tmp, self.exe, socket_present=False, installed=True)
        script = self.tmp / 'lifecycle.uc'
        script.write_text(
            "import * as lifecycle from 'cortex.adguard_lifecycle';\n"
            "print(sprintf('%J', lifecycle.detect()));\n")
        result = subprocess.run(
            [str(self.exe), '-L', str(fx.mod / '*.so'), '-L', str(fx.mod / '*.uc'),
             str(script)], capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout).get('service'), 'adguard')

    def test_present_socket_keeps_auth_and_listener_behavior(self):
        server = OneShotServer(b'HTTP/1.0 401 Unauthorized\r\n\r\n')
        server.start()
        fx = ProtectionFixture(self.tmp, self.exe, socket_present=True, installed=True)
        fx.write_config(port=server.port)
        result = fx.call('snapshot', user='admin', password='dummy')
        server.join(5)
        self.assertEqual(result, {'error': 'auth'})
        self.assertIn(b'GET /control/status HTTP/1.0', server.received)
        self.assertIn(b'Authorization: Basic ' + base64.b64encode(b'admin:dummy'),
                      server.received)

        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        bad = ProtectionFixture(Path(folder.name), self.exe, socket_present=True, installed=True)
        bad.write_config(port=3000, host='192.168.254.253')
        self.assertEqual(bad.call('snapshot', user='admin', password='dummy'),
                         {'error': 'listener'})

    def test_bracketed_ipv6_loopback_listener_and_client(self):
        fx = ProtectionFixture(self.tmp, self.exe, socket_present=True, installed=True)
        for raw, expected in (
                ("'[::1]:3081'", {'host': '::1', 'port': 3081}),
                ('"[::1]:3081"', {'host': '::1', 'port': 3081}),
                ('[::1]:3081', {'host': '::1', 'port': 3081}),
                ("'[::]:3081'", None),
                ("'[2001:db8::1]:3081'", None)):
            with self.subTest(address=raw):
                config = "http:\n  address: " + raw + "\n"
                output = fx.run_source(
                    f"print(sprintf('%J', listener({json.dumps(config)})));\n")
                self.assertEqual(json.loads(output), expected)

        try:
            server = OneShotServer(
                b'HTTP/1.0 200 OK\r\n\r\n{"protection_enabled":true}', host='::1')
        except OSError:
            self.skipTest('IPv6 loopback unavailable')
        server.start()
        fx.config_path.write_text(f"http:\n  address: '[::1]:{server.port}'\n")
        result = fx.call('pair', user='admin', password='dummy')
        server.join(5)
        self.assertEqual(result, {'ok': True})
        self.assertIn(f'Host: [::1]:{server.port}'.encode(), server.received)
        saved = json.loads(fx.access_dir.joinpath('access.json').read_text())
        self.assertEqual((saved['host'], saved['port']), ('::1', server.port))

    def test_present_socket_engine_reports_normal_status(self):
        server = OneShotServer(
            b'HTTP/1.0 200 OK\r\n\r\n{"protection_enabled":true}')
        server.start()
        fx = ProtectionFixture(self.tmp, self.exe, socket_present=True,
                               running=True, installed=True)
        fx.write_config(port=server.port)
        result = fx.call('engine', summary=False)
        server.join(5)
        self.assertNotIn('error', result)
        self.assertEqual(result['profile'], 'adguardhome')
        self.assertTrue(result['available'])
        self.assertTrue(result['enabled'])
        self.assertNotIn('banip', result)

    def test_banip_active_runtime_fixture_and_summary_exclusion(self):
        live_runtime = {
            'status': 'active',
            'frontend_ver': '2.0.1-r3',
            'backend_ver': '2.0.1-r2',
            'element_count': '1 622 (chains: 7, sets: 13, rules: 42)',
            'active_feeds': [
                'allowlist.v4MAC', 'allowlist.v6MAC', 'allowlist.v4', 'allowlist.v6',
                'allowlist.local.v4', 'allowlist.local.v6',
                'spamhaus.v6', 'feodo.v4', 'spamhaus.v4', 'dshield.v4', 'threat.v4',
                'blocklist.v4MAC', 'blocklist.v6MAC', 'blocklist.v4', 'blocklist.v6',
            ],
            'trigger_interfaces': ['wan'],
            'wan_devices': ['wan'],
            'wan_interfaces': ['wan', 'wan6'],
            'vlan_allow': ['-'],
            'vlan_block': ['-'],
            'active_uplink': ['198.51.100.10/24', '2001:db8:1::1/64'],
            'nft_info': 'ver: 1.1.7-r1, priority: -100',
            'run_info': 'base: /tmp, backup: /tmp/banIP-backup',
            'run_flags': 'auto: no, proto (4/6): yes/yes',
            'last_run': 'mode: restart, date / time: 2026-12-28 07:38:49, duration: 0m 2s, memory: 247.07 MB available',
            'system_info': 'cores: 2, Test Router, OpenWrt SNAPSHOT',
        }
        for via, luci in (('init', True), ('service', False)):
            with self.subTest(via=via, luci=luci):
                folder = tempfile.TemporaryDirectory()
                self.addCleanup(folder.cleanup)
                fx = ProtectionFixture(Path(folder.name), self.exe, socket_present=False, installed=False)
                fx.install_banip(via=via, luci=luci, runtime=live_runtime)
                if via == 'init':  # OpenWrt 24.10
                    fx.banip_runtime.rename(fx.banip_runtime.parent.parent / 'banip_runtime.json')
                result = fx.call('engine', summary=False)
                self.assertEqual(result['banip'], {
                    'installed': True,
                    'available': True,
                    'status': 'active',
                    'entries': 1622,
                    'feeds': ['dshield', 'feodo', 'spamhaus', 'threat'],
                    'local_lists': ['allowlist', 'blocklist'],
                    'last_run': {
                        'at': '2026-12-28 07:38:49',
                        'mode': 'restart',
                        'duration': '0m 2s',
                    },
                    'luci': luci,
                })
                serialized = json.dumps(result['banip'])
                for private in ('198.51.100.10', '2001:db8', '247.07', 'Test Router', 'wan_devices'):
                    self.assertNotIn(private, serialized)
                # Dashboard summary=True must omit banip.
                dash = fx.call('engine', summary=True)
                self.assertNotIn('banip', dash)

    def test_banip_missing_or_invalid_runtime_reports_unavailable_never_zero(self):
        cases = (
            ('missing_file', None),
            ('empty_file', ''),
            ('invalid_json', '{not json'),
            ('json_array', '[]'),
            ('missing_status', {'element_count': '500 (chains: 1)'}),
            ('dash_status', {'status': '-', 'element_count': '0 (chains: 0)'}),
            ('oversized_file', '{"status":"active","pad":"' + 'x' * 70000 + '"}'),
        )
        for name, payload in cases:
            with self.subTest(case=name):
                folder = tempfile.TemporaryDirectory()
                self.addCleanup(folder.cleanup)
                fx = ProtectionFixture(Path(folder.name), self.exe, socket_present=False, installed=False)
                fx.install_banip(via='init', luci=True, runtime=payload)
                result = fx.call('engine', summary=False)
                self.assertEqual(result['banip'], {
                    'installed': True,
                    'available': False,
                    'status': 'unavailable',
                    'entries': None,
                    'feeds': None,
                    'local_lists': None,
                    'last_run': None,
                    'luci': True,
                })

        # Symlink runtime file must be rejected by lstat.
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        fx = ProtectionFixture(Path(folder.name), self.exe, socket_present=False, installed=False)
        fx.install_banip(via='init', luci=False, runtime=None)
        target = Path(folder.name) / 'real.json'
        target.write_text(json.dumps({'status': 'active', 'element_count': '42'}))
        fx.banip_runtime.parent.mkdir(parents=True, exist_ok=True)
        os.symlink(target, fx.banip_runtime)
        result = fx.call('engine', summary=False)
        self.assertEqual(result['banip']['status'], 'unavailable')
        self.assertIsNone(result['banip']['entries'])

    def test_banip_stopped_edge_cases_and_lightweight_profile(self):
        fx = ProtectionFixture(
            self.tmp, self.exe, socket_present=False,
            profile={'profile': 'adblock-fast', 'enabled': True, 'available': True})
        fx.install_banip(via='init', luci=False, runtime={
            'status': 'stopped',
            'element_count': '-',
            'active_feeds': ['-'],
            'last_run': '-',
        })
        result = fx.call('engine', summary=False)
        self.assertEqual(result['profile'], 'adblock-fast')
        self.assertEqual(result['banip'], {
            'installed': True,
            'available': True,
            'status': 'stopped',
            'entries': None,
            'feeds': [],
            'local_lists': [],
            'last_run': None,
            'luci': False,
        })

        # Verify element_count parser edge cases directly.
        out = fx.run_source(
            "print(sprintf('%J', {\n"
            "  spaced: banip_entries('1 622 (chains: 7, sets: 13, rules: 42)'),\n"
            "  comma: banip_entries('12,345 (chains: 7)'),\n"
            "  zero: banip_entries('0 (chains: 0, sets: 0, rules: 0)'),\n"
            "  plain: banip_entries('9876'),\n"
            "  num: banip_entries(42),\n"
            "  bad: banip_entries('1 62 (chains: 1)'),\n"
            "  dash: banip_entries('-')\n"
            "}));\n")
        self.assertEqual(json.loads(out), {
            'spaced': 1622, 'comma': 12345, 'zero': 0,
            'plain': 9876, 'num': 42, 'bad': None, 'dash': None,
        })

        # allowlist.local.v4/v6 (ban_allowlistonly + ban_monitorallowed) classify as local allowlist.
        feeds_out = fx.run_source(
            "print(sprintf('%J', banip_feeds(['allowlist.local.v4', 'allowlist.local.v6', 'spamhaus.v4'])));\n")
        self.assertEqual(json.loads(feeds_out), {
            'feeds': ['spamhaus'],
            'local_lists': ['allowlist'],
        })


if __name__ == '__main__':
    unittest.main()
