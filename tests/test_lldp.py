"""cortex.lldp & cortex.hw.lldp: read-only LLDP neighbor parsing and RPC contract."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
LLDP_MOD = ROOT / 'overlay/usr/share/ucode/cortex/lldp.uc'
NETDEV_MOD = ROOT / 'overlay/usr/share/ucode/cortex/netdev.uc'
COMMON_MOD = ROOT / 'overlay/usr/share/ucode/cortex/common.uc'
PLUGIN = ROOT / 'overlay/usr/share/rpcd/ucode/cortex-hw.uc'
ACL = ROOT / 'overlay/usr/share/rpcd/acl.d/luci-app-cortex.json'


def discover_bins():
    found = []
    seen = set()
    candidates = list(sorted((ROOT / '.work').glob('ctest*/ucode'), reverse=True))
    candidates.append(ROOT / '.work/ucode-src/build/ucode')
    which_bin = shutil.which('ucode')
    if which_bin:
        candidates.append(Path(which_bin))
    for p in candidates:
        if p.is_file() and (p.parent / 'fs.so').is_file():
            key = str(p.resolve())
            if key not in seen:
                found.append(p)
                seen.add(key)
    return found


BINS = discover_bins()
ALLOWED_KEYS = {'sysname', 'sysdescr', 'chassis_id', 'port_id', 'port_desc', 'mgmt_ips', 'capabilities'}


def make_mod_dir(tmp):
    mod = Path(tmp) / 'mod'
    (mod / 'cortex').mkdir(parents=True, exist_ok=True)
    (mod / 'cortex/netdev.uc').write_text(NETDEV_MOD.read_text())
    (mod / 'cortex/common.uc').write_text(COMMON_MOD.read_text())
    (mod / 'cortex/lldp.uc').write_text(LLDP_MOD.read_text())
    return mod


def run_ucode(exe, mod, code, args=(), env=None):
    with tempfile.NamedTemporaryFile('w', suffix='.uc', delete=False) as tf:
        tf.write(code)
        script = tf.name
    try:
        res = subprocess.run(
            [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(mod / '*.uc'), script, *args],
            capture_output=True, text=True, timeout=15, env=env)
        if res.returncode != 0:
            raise AssertionError(f'{exe}: {res.stderr}\n{res.stdout}')
        return json.loads(res.stdout)
    finally:
        os.unlink(script)


def run_hw_lldp(exe, tmp, sbin_path, bin_path, extra_env=None):
    mod = make_mod_dir(tmp)
    src = PLUGIN.read_text()
    assert "'/usr/sbin/lldpcli'" in src
    assert "'/usr/bin/lldpcli'" in src
    src = src.replace("'/usr/sbin/lldpcli'", repr(str(sbin_path)))
    src = src.replace("'/usr/bin/lldpcli'", repr(str(bin_path)))
    src = src.replace("return { 'cortex.hw': methods };", "const obj = { 'cortex.hw': methods };")
    src += "\nprint(sprintf('%J', obj['cortex.hw'].lldp.call({})));\n"
    script = Path(tmp) / 'run-hw-lldp.uc'
    script.write_text(src)
    env = dict(os.environ)
    if extra_env:
        env.update(extra_env)
    res = subprocess.run(
        [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(mod / '*.uc'), str(script)],
        capture_output=True, text=True, timeout=15, env=env)
    if res.returncode != 0:
        raise AssertionError(f'{exe}: {res.stderr}\n{res.stdout}')
    if res.stderr:
        raise AssertionError(f'unexpected stderr from {exe}: {res.stderr!r}')
    return json.loads(res.stdout)


def write_fake_lldpcli(path, stdout='', stderr='', rc=0, marker=None, expect_args=('-f', 'json', 'show', 'neighbors')):
    body = [
        '#!' + sys.executable,
        'import sys',
    ]
    if marker:
        body.append(f'open({str(marker)!r}, "w").write(" ".join(sys.argv[1:]))')
    if expect_args is not None:
        body.append(f'if tuple(sys.argv[1:]) != {tuple(expect_args)!r}: sys.exit(99)')
    if stderr:
        body.append(f'sys.stderr.write({stderr!r})')
    if stdout:
        body.append(f'sys.stdout.write({stdout!r})')
    body.append(f'sys.exit({rc})')
    p = Path(path)
    p.write_text('\n'.join(body) + '\n')
    p.chmod(0o755)
    return p


class LldpStaticContractTest(unittest.TestCase):
    def test_acl_grants_lldp_read_only(self):
        acl = json.loads(ACL.read_text())['luci-app-cortex']
        self.assertIn('lldp', acl['read']['ubus']['cortex.hw'])
        self.assertNotIn('cortex.hw', acl.get('write', {}).get('ubus', {}))

    def test_openwrt_24_10_export_function_semicolons(self):
        src = LLDP_MOD.read_text()
        exports = re.findall(r'^export function [A-Za-z0-9_]+\([^)]*\)\s*\{', src, re.M)
        self.assertGreaterEqual(len(exports), 4)
        # Every top-level export function block must terminate with `};`
        blocks = re.findall(r'^export function [A-Za-z0-9_]+\([^)]*\)\s*\{.*?\n(\};?)', src, re.M | re.S)
        self.assertEqual(len(blocks), len(exports))
        for closing in blocks:
            self.assertEqual(closing, '};', 'OpenWrt 24.10.5 ucode requires export function ... { ... };')


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class LldpUcodeTest(unittest.TestCase):
    def test_missing_lldpcli_returns_unavailable_without_spawning(self):
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                marker = base / 'spawned'
                # Place a spy lldpcli on PATH to prove cortex.hw.lldp never searches PATH or spawns.
                spy_dir = base / 'spybin'
                spy_dir.mkdir()
                write_fake_lldpcli(spy_dir / 'lldpcli', stdout='{}', rc=0, marker=marker, expect_args=None)
                res = run_hw_lldp(
                    exe, base, base / 'missing-sbin', base / 'missing-bin',
                    extra_env={'PATH': str(spy_dir) + os.pathsep + os.environ.get('PATH', '')},
                )
                self.assertEqual(res, {'available': False, 'neighbors': {}})
                self.assertFalse(marker.exists(), 'lldpcli must not be spawned when binary paths are absent')

    def test_non_executable_lldpcli_is_ignored(self):
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                non_exec = base / 'lldpcli'
                non_exec.write_text('#!/bin/sh\necho "{}"\n')
                non_exec.chmod(0o644)
                res = run_hw_lldp(exe, base, non_exec, base / 'missing-bin')
                self.assertEqual(res, {'available': False, 'neighbors': {}})

    def test_json_single_port_single_neighbor(self):
        payload = json.dumps({
            'lldp': {
                'interface': {
                    'lan1': {
                        'via': 'LLDP',
                        'rid': '1',
                        'age': '0 day, 01:02:03',
                        'chassis': {
                            'switch-core': {
                                'id': {'type': 'mac', 'value': 'aa:bb:cc:dd:ee:ff'},
                                'descr': 'Cisco IOS Software,\nC2960X\tSwitch',
                                'mgmt-ip': '192.168.1.2',
                                'capability': [
                                    {'type': 'Bridge', 'enabled': True},
                                    {'type': 'Router', 'enabled': False},
                                    {'type': 'WLAN', 'enabled': True},
                                ],
                            }
                        },
                        'port': {
                            'id': {'type': 'ifname', 'value': 'Gi1/0/1'},
                            'descr': 'Uplink to Router',
                            'ttl': '120',
                        },
                        'vlan': {'vlan-id': '10'},
                    }
                }
            }
        })
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                fake = write_fake_lldpcli(base / 'lldpcli', stdout=payload, rc=0)
                # Exercise /usr/bin/lldpcli fallback when /usr/sbin/lldpcli is missing.
                res = run_hw_lldp(exe, base, base / 'no-sbin', fake)
                self.assertTrue(res['available'])
                self.assertEqual(list(res['neighbors'].keys()), ['lan1'])
                n = res['neighbors']['lan1'][0]
                self.assertEqual(set(n.keys()), ALLOWED_KEYS)
                self.assertEqual(n, {
                    'sysname': 'switch-core',
                    'sysdescr': 'Cisco IOS Software, C2960X Switch',
                    'chassis_id': 'aa:bb:cc:dd:ee:ff',
                    'port_id': 'Gi1/0/1',
                    'port_desc': 'Uplink to Router',
                    'mgmt_ips': ['192.168.1.2'],
                    'capabilities': ['Bridge', 'WLAN'],
                })

    def test_json_multi_port_multi_neighbor_and_unnamed_chassis(self):
        payload = json.dumps({
            'lldp': {
                'interface': [
                    {
                        'lan1': {
                            'chassis': {
                                'sw-a': {
                                    'id': {'type': 'mac', 'value': '00:11:22:33:44:55'},
                                    'mgmt-ip': ['192.168.1.2', 'fe80::1', '192.168.1.2'],
                                    'capability': {'type': 'Bridge', 'enabled': True},
                                }
                            },
                            'port': {'id': {'type': 'ifname', 'value': 'eth0'}, 'descr': 'Port 1'},
                        }
                    },
                    {
                        'lan1': {
                            'chassis': {
                                'phone-desk': {
                                    'id': {'type': 'mac', 'value': '00:11:22:33:44:66'},
                                    'capability': {'type': 'Tel', 'enabled': True},
                                }
                            },
                            'port': {'id': {'type': 'mac', 'value': '00:11:22:33:44:66'}},
                        }
                    },
                    {
                        'wan': {
                            'chassis': {
                                'id': {'type': 'mac', 'value': '11:22:33:44:55:66'},
                                'descr': 'ISP ONT',
                            },
                            'port': {'id': {'type': 'local', 'value': 'PON1'}},
                        }
                    },
                    {
                        '../bad': {
                            'chassis': {'evil': {'id': {'type': 'mac', 'value': 'ff:ff:ff:ff:ff:ff'}}},
                            'port': {'id': {'type': 'local', 'value': 'p0'}},
                        }
                    },
                ]
            }
        })
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                mod = make_mod_dir(tmp)
                res = run_ucode(
                    exe, mod,
                    "import { parse_lldp } from 'cortex.lldp'; print(sprintf('%J', parse_lldp(ARGV[0])));",
                    args=[payload],
                )
                self.assertEqual(set(res.keys()), {'lan1', 'wan'})
                self.assertEqual(len(res['lan1']), 2)
                self.assertEqual(res['lan1'][0]['sysname'], 'sw-a')
                self.assertEqual(res['lan1'][0]['mgmt_ips'], ['192.168.1.2', 'fe80::1'])
                self.assertEqual(res['lan1'][0]['capabilities'], ['Bridge'])
                self.assertEqual(res['lan1'][1]['sysname'], 'phone-desk')
                self.assertEqual(res['lan1'][1]['capabilities'], ['Tel'])
                self.assertEqual(res['wan'][0], {
                    'sysname': '',
                    'sysdescr': 'ISP ONT',
                    'chassis_id': '11:22:33:44:55:66',
                    'port_id': 'PON1',
                    'port_desc': '',
                    'mgmt_ips': [],
                    'capabilities': [],
                })

    def test_json0_format(self):
        payload = json.dumps({
            'lldp': [
                {
                    'interface': [
                        {
                            'name': 'lan2',
                            'via': 'LLDP',
                            'rid': '1',
                            'chassis': [
                                {
                                    'id': [{'type': 'mac', 'value': 'aa:00:bb:11:cc:22'}],
                                    'name': [{'value': 'ap-livingroom'}],
                                    'descr': [{'value': 'OpenWrt 25.12 AP'}],
                                    'mgmt-ip': [{'value': '192.168.1.20'}, {'value': 'fd00::20'}],
                                    'capability': [
                                        {'type': 'Bridge', 'enabled': True},
                                        {'type': 'WLAN', 'enabled': 'on'},
                                        {'type': 'Router', 'enabled': False},
                                    ],
                                }
                            ],
                            'port': [
                                {
                                    'id': [{'type': 'ifname', 'value': 'eth0'}],
                                    'descr': [{'value': 'LAN Uplink'}],
                                }
                            ],
                        }
                    ]
                }
            ]
        })
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                fake = write_fake_lldpcli(base / 'lldpcli', stdout=payload, rc=0)
                res = run_hw_lldp(exe, base, fake, base / 'no-bin')
                self.assertEqual(res, {
                    'available': True,
                    'neighbors': {
                        'lan2': [{
                            'sysname': 'ap-livingroom',
                            'sysdescr': 'OpenWrt 25.12 AP',
                            'chassis_id': 'aa:00:bb:11:cc:22',
                            'port_id': 'eth0',
                            'port_desc': 'LAN Uplink',
                            'mgmt_ips': ['192.168.1.20', 'fd00::20'],
                            'capabilities': ['Bridge', 'WLAN'],
                        }]
                    }
                })

    def test_empty_neighbors_reports_available_true(self):
        for payload in ('{"lldp": {}}', '{"lldp": {"interface": []}}', '{"lldp": {"interface": {}}}', '{"lldp": [{}]}'):
            for exe in BINS:
                with self.subTest(binary=exe, payload=payload), tempfile.TemporaryDirectory() as tmp:
                    base = Path(tmp)
                    fake = write_fake_lldpcli(base / 'lldpcli', stdout=payload, rc=0)
                    res = run_hw_lldp(exe, base, fake, base / 'no-bin')
                    self.assertEqual(res, {'available': True, 'neighbors': {}})

    def test_stalled_lldpcli_times_out(self):
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                fake = base / 'lldpcli'
                fake.write_text('#!/bin/sh\nexec sleep 30\n')
                fake.chmod(0o755)
                self.assertEqual(run_hw_lldp(exe, base, fake, base / 'no-bin'), {'available': False, 'neighbors': {}})

    def test_malformed_truncated_and_failing_lldpcli(self):
        cases = [
            ('{"lldp": {"interface":', 0),
            ('not json at all', 0),
            ('\n' * 4096 + '{"lldp": {}}', 0),
            ('[]', 0),
            ('{"error": "daemon not running"}', 0),
            ('', 0),
            ('{"lldp": {}}', 1),
        ]
        for out, rc in cases:
            for exe in BINS:
                with self.subTest(binary=exe, out=out, rc=rc), tempfile.TemporaryDirectory() as tmp:
                    base = Path(tmp)
                    fake = write_fake_lldpcli(base / 'lldpcli', stdout=out, rc=rc)
                    res = run_hw_lldp(exe, base, fake, base / 'no-bin')
                    self.assertEqual(res, {'available': False, 'neighbors': {}})

    def test_sanitization_length_bounds_and_neighbor_cap(self):
        long_name = 'S' * 200
        long_descr = 'D' * 400
        long_port = 'P' * 200
        many_ips = [f'192.0.2.{i}' for i in range(1, 15)]
        many_caps = [{'type': f'Cap{i}' + 'x' * 40, 'enabled': True} for i in range(25)]
        many_neighbors = [
            {
                'lan1': {
                    'chassis': {
                        f'sw-{i}\x00\x07\x1b[31m\x7f': {
                            'id': {'type': 'mac', 'value': f'aa:bb:cc:dd:ee:{i:02x}\x01'},
                            'descr': f'Line1\r\nLine2\t\x00\x1bEnd {long_descr}',
                            'mgmt-ip': many_ips,
                            'capability': many_caps,
                        }
                    },
                    'port': {
                        'id': {'type': 'ifname', 'value': f'Gi0/{i}\x00\x07{long_port}'},
                        'descr': f'Desc\x1b{long_port}',
                    },
                }
            }
            for i in range(12)
        ]
        # Also include a long sysname directly in json0 format.
        many_neighbors[0]['lan1']['chassis'] = {
            f'{long_name}\x00\x07\x1b\x7f': list(many_neighbors[0]['lan1']['chassis'].values())[0]
        }
        payload = json.dumps({'lldp': {'interface': many_neighbors}})

        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                mod = make_mod_dir(tmp)
                res = run_ucode(
                    exe, mod,
                    "import { parse_lldp } from 'cortex.lldp'; print(sprintf('%J', parse_lldp(ARGV[0])));",
                    args=[payload],
                )
                items = res['lan1']
                self.assertEqual(len(items), 8, 'must cap neighbors per port at 8')
                first = items[0]
                self.assertEqual(len(first['sysname']), 128)
                self.assertEqual(first['sysname'], 'S' * 128)
                self.assertEqual(len(first['sysdescr']), 256)
                self.assertTrue(first['sysdescr'].startswith('Line1 Line2 End '))
                self.assertEqual(len(first['port_id']), 128)
                self.assertEqual(len(first['port_desc']), 128)
                self.assertEqual(len(first['mgmt_ips']), 8)
                self.assertEqual(len(first['capabilities']), 16)
                self.assertTrue(all(len(c) <= 32 for c in first['capabilities']))
                for item in items:
                    self.assertEqual(set(item.keys()), ALLOWED_KEYS)
                    for field in ('sysname', 'sysdescr', 'chassis_id', 'port_id', 'port_desc'):
                        self.assertFalse(any(ord(ch) < 32 or ord(ch) == 127 for ch in item[field]),
                                         f'control char remained in {field}: {item[field]!r}')


    def test_directory_at_lldpcli_path_is_ignored(self):
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                fake_dir = base / 'lldpcli'
                fake_dir.mkdir()
                fake_dir.chmod(0o755)
                res = run_hw_lldp(exe, base, fake_dir, base / 'missing-bin')
                self.assertEqual(res, {'available': False, 'neighbors': {}})

    def test_stopped_lldpd_stderr_is_suppressed_and_reports_unavailable(self):
        err_msg = 'Unable to connect to socket /var/run/lldpd.socket: No such file or directory\n'
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                fake = write_fake_lldpcli(base / 'lldpcli', stdout='', stderr=err_msg, rc=1)
                res = run_hw_lldp(exe, base, fake, base / 'no-bin')
                self.assertEqual(res, {'available': False, 'neighbors': {}})

                # Warning on stderr with rc=0 and valid JSON on stdout must not corrupt stdout.
                warn = write_fake_lldpcli(
                    base / 'lldpcli-warn',
                    stdout='{"lldp": {"interface": []}}',
                    stderr='lldpcli: warning: minor socket retry\n',
                    rc=0,
                )
                res_ok = run_hw_lldp(exe, base, warn, base / 'no-bin')
                self.assertEqual(res_ok, {'available': True, 'neighbors': {}})

    def test_disabled_capabilities_excluded_and_identical_port_fields_preserved(self):
        payload = json.dumps({
            'lldp': {
                'interface': {
                    'lan1': {
                        'chassis': {
                            'switch-1': {
                                'id': {'type': 'mac', 'value': 'aa:bb:cc:dd:ee:01'},
                                'descr': 'Managed Switch',
                                'mgmt-ip': ['10.0.0.2'],
                                'capability': [
                                    {'type': 'Bridge', 'enabled': True},
                                    {'type': 'Router', 'enabled': False},
                                    {'type': 'Station', 'enabled': 'off'},
                                    {'type': 'Docsis', 'enabled': 'false'},
                                    {'type': 'Repeater', 'enabled': 0},
                                    {'type': 'Other'},
                                    {'type': 'WLAN', 'enabled': 'on'},
                                    {'type': 'Tel', 'enabled': 'true'},
                                ],
                            }
                        },
                        'port': {
                            'id': {'type': 'ifname', 'value': 'Gi1/0/1'},
                            'descr': 'Gi1/0/1',
                        },
                    }
                }
            }
        })
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                fake = write_fake_lldpcli(base / 'lldpcli', stdout=payload, rc=0)
                res = run_hw_lldp(exe, base, fake, base / 'no-bin')
                self.assertTrue(res['available'])
                n = res['neighbors']['lan1'][0]
                self.assertEqual(n['capabilities'], ['Bridge', 'WLAN', 'Tel'])
                self.assertEqual(n['port_id'], 'Gi1/0/1')
                self.assertEqual(n['port_desc'], 'Gi1/0/1')
                self.assertEqual(n['mgmt_ips'], ['10.0.0.2'])

if __name__ == '__main__':
    unittest.main()
