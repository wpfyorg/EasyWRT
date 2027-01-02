"""Runtime feature dependency reporting for easywrt.dependencies."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'overlay/usr/share/rpcd/ucode/easywrt.uc'
BINS = sorted(p for p in (ROOT / '.work').glob('ctest*/ucode')
              if p.is_file() and (p.parent / 'fs.so').is_file() and (p.parent / 'socket.so').is_file())

PATHS = [
    '/usr/share/rpcd/ucode/easywrt-protection.uc',
    '/usr/bin/curl',
    '/usr/sbin/ethtool',
    '/sbin/ethtool',
    '/usr/bin/python3',
    '/usr/bin/stat',
    '/bin/stat',
    '/usr/sbin/nlbwmon',
    '/usr/libexec/nlbwmon-action',
    '/etc/config/luci_statistics',
    '/usr/share/luci/menu.d/luci-app-statistics.json',
    '/usr/bin/rrdtool',
    '/usr/lib/collectd/interface.so',
    '/usr/lib/collectd/rrdtool.so',
    '/usr/bin/AdGuardHome',
    '/etc/init.d/adguardhome',
    '/etc/adguardhome/adguardhome.yaml',
    '/www/luci-static/resources/cortex/nlbw.js',
    '/usr/sbin/cortex-latency',
    '/usr/sbin/cortex-clientid',
    '/usr/sbin/cortex-chanai',
    '/usr/share/rpcd/ucode/easywrt-activity.uc',
    '/www/luci-static/resources/cortex/history.js',
    '/usr/share/rpcd/ucode/easywrt-cloud.uc',
    '/usr/share/rpcd/ucode/easywrt-storage.uc',
    '/www/luci-static/resources/cortex/sqm.js',
    '/usr/share/rpcd/ucode/easywrt-parental.uc',
    '/etc/init.d/sqm',
    '/usr/lib/sqm/piece_of_cake.qos',
    '/sbin/fw4',
    '/usr/sbin/nft',
    '/sbin/nft',
    '/www/luci-static/resources/cortex/wg.js',
    '/www/luci-static/resources/protocol/wireguard.js',
    '/usr/bin/wg',
    '/usr/bin/etherwake',
    '/usr/sbin/etherwake',
    '/www/luci-static/resources/view/cortex/set/wifi.js',
    '/www/luci-static/resources/uqr.js',
]
KEYS = {'live', 'clients', 'activity', 'history', 'measurements', 'channels', 'protection', 'protection_pairing', 'vpn'}
PAIRING = {'python3-light', 'python3-bcrypt', 'coreutils-stat', 'curl'}
STAT_SCRIPT = """#!/bin/sh
[ "$1" = "-c" ] && [ "$2" = "%u:%a" ] || exit 1
exit 0
"""
PYTHON_SCRIPT = """#!/bin/sh
case "$*" in
  *"import bcrypt"*) exit 0;;
esac
exit 1
"""
PYTHON_NO_BCRYPT = """#!/bin/sh
exit 1
"""


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so and socket.so')
class DependenciesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.root = self.base / 'root'
        self.root.mkdir()

    def reset_root(self):
        if self.root.exists():
            shutil.rmtree(self.root)
        self.root.mkdir()

    def add(self, path, executable=False, content='', root=None):
        target = (root or self.root) / path.lstrip('/')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
        target.chmod(0o755 if executable else 0o644)
        return target

    def remove(self, path):
        target = self.root / path.lstrip('/')
        if target.exists():
            target.unlink()

    def full_runtime(self, protection=False, adguard=False):
        self.add('/etc/init.d/sqm', True)
        self.add('/usr/lib/sqm/piece_of_cake.qos')
        self.add('/sbin/fw4', True)
        self.add('/usr/sbin/nft', True)
        self.add('/usr/share/rpcd/ucode/easywrt-parental.uc')
        self.add('/usr/bin/curl', True)
        self.add('/usr/sbin/nlbwmon', True)
        self.add('/usr/libexec/nlbwmon-action', True)
        self.add('/etc/config/luci_statistics')
        self.add('/usr/bin/rrdtool', True)
        self.add('/usr/lib/collectd/interface.so')
        self.add('/usr/lib/collectd/rrdtool.so')
        self.add('/usr/bin/python3', True, PYTHON_SCRIPT)
        self.add('/usr/bin/stat', True, STAT_SCRIPT)
        for path in ('/www/luci-static/resources/cortex/nlbw.js',
                     '/usr/sbin/cortex-latency', '/usr/sbin/cortex-clientid',
                     '/usr/sbin/cortex-chanai',
                     '/usr/share/rpcd/ucode/easywrt-activity.uc',
                     '/www/luci-static/resources/cortex/history.js',
                     '/usr/share/rpcd/ucode/easywrt-cloud.uc',
                     '/usr/share/rpcd/ucode/easywrt-storage.uc',
                     '/www/luci-static/resources/cortex/sqm.js',
                     '/www/luci-static/resources/cortex/wg.js',
                     '/www/luci-static/resources/protocol/wireguard.js'):
            self.add(path)
        self.add('/usr/bin/wg', True)
        self.add('/usr/bin/etherwake', True)
        if protection:
            self.add('/usr/share/rpcd/ucode/easywrt-protection.uc')
        if adguard:
            self.add('/etc/adguardhome/adguardhome.yaml')

    def make_lib(self, exe, socket='present', modules=None):
        lib = self.base / 'lib'
        if lib.exists():
            shutil.rmtree(lib)
        lib.mkdir()
        shutil.copy2(exe.parent / 'fs.so', lib / 'fs.so')
        if socket == 'present':
            shutil.copy2(exe.parent / 'socket.so', lib / 'socket.so')
        elif socket == 'broken':
            (lib / 'socket.so').write_bytes(b'not a loadable ucode module')
        for name in (modules if modules is not None else ['uloop', 'rtnl', 'digest', 'nl80211']):
            (lib / f'{name}.uc').write_text('export const ok = true;\n')
        return lib

    def run_deps(self, exe, lib, patch=None, req=None, calls=1, count=False):
        source = SOURCE.read_text()
        replacements = {}
        for i, path in enumerate(sorted(PATHS, key=len, reverse=True)):
            marker = f'@@PATH{i}@@'
            source = source.replace(path, marker)
            replacements[marker] = str(self.root / path.lstrip('/'))
        for marker, value in replacements.items():
            source = source.replace(marker, value)
        source = source.replace("return { 'easywrt':", "const obj = { 'easywrt':")
        if count:
            source = source.replace(
                "import { stat, readfile, access, popen } from 'fs';",
                "import { stat, readfile, access, popen as real_popen } from 'fs';\n"
                "let spawns = 0;\n"
                "function popen(c, m) { spawns++; return real_popen(c, m); }")
        if patch:
            source = patch(source)
        script = self.base / 'dependencies.uc'
        req_expr = json.dumps(req) if req is not None else 'null'
        if count:
            script.write_text(source +
                f"\nlet req = {req_expr}, r;\n"
                f"for (let i = 0; i < {calls}; i++) r = obj['easywrt']['dependencies'].call(req);\n"
                "print({ result: r, spawns });")
        else:
            script.write_text(source + f"\nprint(obj['easywrt']['dependencies'].call({req_expr}));")
        out = subprocess.check_output(
            [str(exe), '-L', str(lib / '*.so'), '-L', str(lib / '*.uc'), str(script)],
            timeout=15)
        return json.loads(out)

    def test_all_keys_and_all_present(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime(protection=True, adguard=True)
                lib = self.make_lib(exe)
                missing = self.run_deps(exe, lib)['missing']
                self.assertEqual(set(missing), KEYS)
                self.assertEqual(missing, {key: [] for key in KEYS})

    def test_missing_and_present_runtime_checks(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime(protection=True, adguard=True)
                self.remove('/usr/bin/curl')
                self.remove('/usr/sbin/nlbwmon')
                self.remove('/usr/lib/collectd/interface.so')
                self.remove('/etc/config/luci_statistics')
                lib = self.make_lib(exe)
                missing = self.run_deps(exe, lib)['missing']
                self.assertEqual(set(missing), KEYS)
                self.assertEqual(missing['activity'], ['nlbwmon'])
                self.assertEqual(missing['history'],
                                 ['luci-app-statistics', 'collectd-mod-interface'])
                self.assertEqual(missing['measurements'], ['curl'])
                self.assertEqual(missing['protection_pairing'], ['curl'])
                self.assertEqual(missing['live'], [])
                self.assertEqual(missing['channels'], [])
                self.assertEqual(missing['clients'], [])
                self.remove('/usr/bin/etherwake')
                missing = self.run_deps(exe, lib)['missing']
                self.assertNotIn('wol', missing)
                self.add('/usr/sbin/etherwake', True)
                missing = self.run_deps(exe, lib)['missing']
                self.assertNotIn('wol', missing)

    def test_non_executable_tool_is_missing(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime()
                self.add('/usr/bin/curl', False, '')
                lib = self.make_lib(exe)
                missing = self.run_deps(exe, lib)['missing']
                self.assertIn('curl', missing['measurements'])

    def test_socket_abi_or_import_failure_is_missing(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime(protection=True, adguard=True)
                lib = self.make_lib(exe, socket='broken')
                missing = self.run_deps(exe, lib)['missing']
                self.assertIn('ucode-mod-socket', missing['clients'])
                self.assertIn('ucode-mod-socket', missing['measurements'])
                self.assertEqual(missing['protection'], ['ucode-mod-socket'])
                self.assertIn('ucode-mod-socket', missing['clients'])
                self.assertNotIn('ucode-mod-uloop', missing['clients'])
                self.assertNotIn('ucode-mod-rtnl', missing['clients'])
                self.assertNotIn('ucode-mod-digest', missing['clients'])

    def test_absent_protection_integration_is_not_reported(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime(protection=False, adguard=True)
                lib = self.make_lib(exe, socket='missing')
                missing = self.run_deps(exe, lib)['missing']
                self.assertEqual(missing['protection'], [])
                self.assertEqual(missing['protection_pairing'], [])
                self.assertIn('ucode-mod-socket', missing['clients'])

    def test_present_protection_reports_socket_and_pairing_regardless_of_adguard(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime(protection=True, adguard=False)
                for path in ('/usr/bin/curl', '/usr/bin/python3', '/usr/bin/stat', '/bin/stat'):
                    self.remove(path)
                lib = self.make_lib(exe, socket='missing')
                missing = self.run_deps(exe, lib)['missing']
                self.assertEqual(missing['protection'], ['ucode-mod-socket'])
                self.assertEqual(set(missing['protection_pairing']), PAIRING)

                self.add('/usr/bin/curl', True)
                self.add('/usr/bin/python3', True, PYTHON_SCRIPT)
                self.add('/usr/bin/stat', True, STAT_SCRIPT)
                missing = self.run_deps(exe, lib)['missing']
                self.assertEqual(missing['protection'], ['ucode-mod-socket'])
                self.assertEqual(missing['protection_pairing'], [])

                for adguard_path in ('/usr/bin/AdGuardHome', '/etc/init.d/adguardhome',
                                     '/etc/adguardhome/adguardhome.yaml'):
                    with self.subTest(adguard=adguard_path):
                        for p in ('/usr/bin/AdGuardHome', '/etc/init.d/adguardhome',
                                  '/etc/adguardhome/adguardhome.yaml'):
                            self.remove(p)
                        self.add(adguard_path)
                        self.remove('/usr/bin/curl')
                        missing = self.run_deps(exe, lib)['missing']
                        self.assertEqual(missing['protection'], ['ucode-mod-socket'])
                        self.assertEqual(missing['protection_pairing'], ['curl'])
                        self.add('/usr/bin/curl', True)

    def test_python_bcrypt_runtime_failure_and_missing(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime(protection=True, adguard=True)
                self.add('/usr/bin/python3', True, PYTHON_NO_BCRYPT)
                lib = self.make_lib(exe)
                missing = self.run_deps(exe, lib)['missing']
                self.assertEqual(missing['protection_pairing'], ['python3-bcrypt'])

                self.remove('/usr/bin/python3')
                missing = self.run_deps(exe, lib)['missing']
                self.assertEqual(set(missing['protection_pairing']),
                                 {'python3-light', 'python3-bcrypt'})

    def test_bcrypt_runtime_import_with_pyc_only_module(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime(protection=True, adguard=True)
                pyc = self.root / 'usr/lib/python3/bcrypt/__pycache__/__init__.cpython-312.pyc'
                pyc.parent.mkdir(parents=True, exist_ok=True)
                pyc.write_bytes(b'compiled')
                source_py = self.root / 'usr/lib/python3/bcrypt/__init__.py'
                self.assertFalse(source_py.exists())
                script = (
                    '#!/bin/sh\n'
                    'case "$*" in\n'
                    f'  *"import bcrypt"*) [ -f "{pyc}" ] && [ ! -f "{source_py}" ] && exit 0;;\n'
                    'esac\n'
                    'exit 1\n')
                self.add('/usr/bin/python3', True, script)
                lib = self.make_lib(exe)
                missing = self.run_deps(exe, lib)['missing']
                self.assertEqual(missing['protection_pairing'], [])

                pyc.unlink()
                missing = self.run_deps(exe, lib)['missing']
                self.assertEqual(missing['protection_pairing'], ['python3-bcrypt'])

    def test_stat_and_collectd_runtime_checks(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime(protection=True, adguard=True)
                self.add('/usr/bin/python3', True, PYTHON_SCRIPT)
                self.remove('/usr/bin/stat')
                self.add('/bin/stat', True, STAT_SCRIPT)
                lib = self.make_lib(exe)
                missing = self.run_deps(exe, lib)['missing']
                self.assertNotIn('coreutils-stat', missing['protection_pairing'])

                self.add('/bin/stat', True, '#!/bin/sh\nexit 1\n')
                missing = self.run_deps(exe, lib)['missing']
                self.assertIn('coreutils-stat', missing['protection_pairing'])

                self.remove('/usr/lib/collectd/interface.so')
                self.remove('/usr/lib/collectd/rrdtool.so')
                missing = self.run_deps(exe, lib)['missing']
                self.assertEqual(missing['history'],
                                 ['collectd-mod-interface', 'collectd-mod-rrdtool'])

    def test_vpn_packages_are_reported_only_with_the_vpn_add_on(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime()
                self.remove('/usr/bin/wg')
                self.remove('/www/luci-static/resources/protocol/wireguard.js')
                lib = self.make_lib(exe)
                result = self.run_deps(exe, lib)
                packages = ['luci-proto-wireguard', 'wireguard-tools']
                self.assertEqual(result['missing']['vpn'], packages)
                self.assertEqual(result['modules']['vpn'],
                                 {'installed': True, 'healthy': False, 'missing': packages})

                self.remove('/www/luci-static/resources/cortex/wg.js')
                result = self.run_deps(exe, lib)
                self.assertNotIn('vpn', result['missing'])
                self.assertEqual(result['modules']['vpn'],
                                 {'installed': False, 'healthy': False, 'missing': []})

    def test_wifi_qr_library_is_reported_only_with_the_wifi_add_on(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime()
                lib = self.make_lib(exe)
                self.assertNotIn('wifi_qr', self.run_deps(exe, lib)['missing'])
                self.add('/www/luci-static/resources/view/cortex/set/wifi.js')
                self.assertEqual(self.run_deps(exe, lib)['missing']['wifi_qr'], ['luci-lib-uqr'])
                self.add('/www/luci-static/resources/uqr.js')
                self.assertEqual(self.run_deps(exe, lib)['missing']['wifi_qr'], [])

    def test_ethtool_is_asked_for_only_with_hardware_offloading(self):
        def offload(hw):
            values = "{ flow_offloading: '1', flow_offloading_hw: '%s' }" % hw
            return lambda s: s.replace("require('uci')", "({ cursor: () => ({ get_all: () => (%s) }) })" % values)
        for exe in BINS:
            with self.subTest(exe=exe):
                self.assertNotIn('offload', self.run_deps(exe, exe.parent, offload('0'))['missing'])
                self.assertEqual(self.run_deps(exe, exe.parent, offload('1'))['missing']['offload'], ['ethtool'])
                self.add('/usr/sbin/ethtool', True)
                self.assertEqual(self.run_deps(exe, exe.parent, offload('1'))['missing']['offload'], [])
                self.remove('/usr/sbin/ethtool')

    def test_optional_modules_report_presence_and_no_phantom_missing(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime(protection=True, adguard=True)
                lib = self.make_lib(exe)
                result = self.run_deps(exe, lib)
                self.assertEqual(set(result['missing']), KEYS)
                modules = result['modules']
                self.assertEqual(set(modules), {
                    'traffic', 'latency', 'clientid', 'chanai', 'dns-activity',
                    'history', 'cloud', 'storage', 'sqm', 'parental', 'vpn'})
                for name, status in modules.items():
                    self.assertTrue(status['installed'], name)
                    self.assertTrue(status['healthy'], name)
                    self.assertEqual(status['missing'], [], name)

                self.remove('/usr/bin/curl')
                modules = self.run_deps(exe, lib)['modules']
                self.assertEqual(modules['latency']['missing'], ['curl'])
                self.assertEqual(modules['cloud']['missing'], ['curl'])
                self.assertFalse(modules['latency']['healthy'])
                self.assertEqual(modules['traffic']['missing'], [])
                self.remove('/usr/lib/sqm/piece_of_cake.qos')
                self.remove('/usr/sbin/nft')
                modules = self.run_deps(exe, lib)['modules']
                self.assertEqual(modules['sqm']['missing'], ['sqm-scripts'])
                self.assertEqual(modules['parental']['missing'], ['nftables'])

                self.remove('/www/luci-static/resources/cortex/nlbw.js')
                self.remove('/usr/sbin/nlbwmon')
                modules = self.run_deps(exe, lib)['modules']
                self.assertFalse(modules['traffic']['installed'])
                self.assertEqual(modules['traffic']['missing'], [])
                self.assertFalse(modules['traffic']['healthy'])

    def test_pairing_opt_out_spawns_nothing_and_install_is_seen_next_call(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime(protection=True, adguard=True)
                lib = self.make_lib(exe)
                opt_out = self.run_deps(exe, lib, req={'args': {'pairing': False}}, calls=2, count=True)
                self.assertEqual(opt_out['spawns'], 0)
                self.assertEqual(opt_out['result']['missing']['protection_pairing'], [])

                self.add('/usr/bin/python3', True, PYTHON_NO_BCRYPT)
                missing = self.run_deps(exe, lib, req={'args': {'pairing': True}}, count=True)
                self.assertEqual(missing['spawns'], 2)
                self.assertEqual(missing['result']['missing']['protection_pairing'], ['python3-bcrypt'])

                self.add('/usr/bin/python3', True, PYTHON_SCRIPT)
                missing = self.run_deps(exe, lib, req={'args': {'pairing': True}})
                self.assertEqual(missing['missing']['protection_pairing'], [])

                self.remove('/usr/bin/python3')
                missing = self.run_deps(exe, lib, req={'args': {'pairing': True}})
                self.assertEqual(set(missing['missing']['protection_pairing']),
                                 {'python3-light', 'python3-bcrypt'})

    def test_malformed_or_throwing_check_is_not_ready(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                self.reset_root()
                self.full_runtime()
                lib = self.make_lib(exe, modules=['rtnl', 'digest', 'nl80211'])
                (lib / 'uloop.uc').write_text('this is not valid ucode {{{\n')
                missing = self.run_deps(exe, lib)['missing']
                self.assertEqual(missing['live'], ['ucode-mod-uloop'])
                self.assertIn('ucode-mod-uloop', missing['clients'])
                self.assertIn('ucode-mod-uloop', missing['channels'])

                def throw_on_rrdtool(source):
                    return source.replace(
                        'function package_ok(name) {',
                        "function package_ok(name) { if (name == 'rrdtool1') die('broken check');")

                missing = self.run_deps(exe, lib, patch=throw_on_rrdtool)['missing']
                self.assertEqual(missing['history'], ['rrdtool1'])


if __name__ == '__main__':
    unittest.main()
