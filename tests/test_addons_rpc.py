"""Add-on inventory/review/apply and onboarding RPC with least-privilege ACLs."""
import json
from pathlib import Path
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
SHARE = ROOT / 'overlay/usr/share'
def _supports_lazy_import(path):
    try:
        result = subprocess.run(
            [str(path), '-L', str(path.parent / '*.so'), '-e', "let x = import('fs');"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        return result.returncode == 0
    except Exception:
        return False


BINS = [p for p in sorted((ROOT / '.work').glob('ctest*/ucode'))
        if p.is_file() and _supports_lazy_import(p)]
if ucode := shutil.which('ucode'):
    if Path(ucode) not in BINS and _supports_lazy_import(Path(ucode)):
        BINS.append(Path(ucode))

FAKE_UCI = r'''
function cursor(dir) {
	let real = require('fs');
	let path = dir + '/easywrt';
	function parse() {
		let sections = [], cur = null;
		let text = real.readfile(path) ?? '';
		for (let raw in split(text, '\n')) {
			let line = trim(raw);
			if (!line || substr(line, 0, 1) == '#') continue;
			let m = match(line, /^config\s+([^ \t]+)/);
			if (m) {
				let n = match(line, /^config\s+[^ \t]+\s+'([^']*)'/);
				cur = { type: m[1], name: n ? n[1] : '', items: [] };
				push(sections, cur);
				continue;
			}
			m = match(line, /^(option|list)\s+([^ \t]+)\s+'([^']*)'$/);
			if (m && cur) push(cur.items, { kind: m[1], key: m[2], val: m[3] });
		}
		return sections;
	}
	function find(sections, name) {
		for (let s in sections) if (s.name == name) return s;
		return null;
	}
	function save(sections) {
		let out = '';
		for (let s in sections) {
			out += "config " + s.type + " '" + s.name + "'\n";
			for (let it in s.items)
				out += "\t" + it.kind + " " + it.key + " '" + it.val + "'\n";
			out += '\n';
		}
		return real.writefile(path, out);
	}
	return {
		load: function() { return false; },
		foreach: function() {},
		get_all: function(conf, section) {
			let s = find(parse(), section);
			if (!s) return null;
			let out = {};
			for (let it in s.items) {
				if (it.kind == 'list') {
					if (type(out[it.key]) != 'array') out[it.key] = [];
					push(out[it.key], it.val);
				} else out[it.key] = it.val;
			}
			return out;
		},
		get: function(conf, section) {
			let s = find(parse(), section);
			return s ? s.type : null;
		},
		set: function(conf, section, key, value) {
			let sections = parse(), s = find(sections, section);
			if (value == null) {
				if (!s) {
					s = { type: key, name: section, items: [] };
					push(sections, s);
				} else s.type = key;
				save(sections);
				return true;
			}
			if (!s) return null;
			let kept = [];
			for (let it in s.items) if (it.key != key) push(kept, it);
			s.items = kept;
			if (type(value) == 'array') {
				for (let v in value) push(s.items, { kind: 'list', key: key, val: '' + v });
			} else {
				push(s.items, { kind: 'option', key: key, val: '' + value });
			}
			save(sections);
			return true;
		},
		delete: function(conf, section) {
			let sections = parse(), kept = [];
			for (let s in sections) if (s.name != section) push(kept, s);
			save(kept);
			return true;
		},
		commit: function(conf) { return true; }
	};
}
'''


def fake_tool(path, body, executable=True):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('#!/bin/sh\n' + body)
    path.chmod(0o700 if executable else 0o600)
    return path


class Fixture:
    def __init__(self, tmp):
        self.tmp = tmp
        self.www = tmp / 'www'
        self.rpcd = tmp / 'rpcd'
        self.config = tmp / 'config'
        self.config.mkdir(parents=True, exist_ok=True)
        self.bin = tmp / 'bin'
        self.bin.mkdir(parents=True, exist_ok=True)
        self.calls = tmp / 'calls.log'
        self.mutated = tmp / 'mutated'
        self.offline = tmp / 'offline-flag'
        self.overlay = tmp / 'overlay-dir'
        self.overlay.mkdir(parents=True, exist_ok=True)
        self.tmpdir = tmp / 'tmp-dir'
        self.tmpdir.mkdir(parents=True, exist_ok=True)
        self.adguard_config = tmp / 'adguardhome.yaml'
        self.adguard_init = tmp / 'adguardhome-init'
        self.adguard_bin = tmp / 'AdGuardHome'
        self.adguard_access = tmp / 'easywrt-protection/access.json'
        self.usteer_config = tmp / 'usteer-config'
        self.usteer_init = tmp / 'usteer-init'
        self.usteer_bin = tmp / 'usteer-bin'
        self.ownership_state = tmp / 'service-ownership.json'
        self.transactions = tmp / 'transactions'
        self.apk = self.bin / 'apk'
        self.opkg = self.bin / 'opkg'
        self.df = self.bin / 'df'
        self.missing = self.bin / 'missing'

    def path_for(self, rel):
        if rel.startswith('www/'):
            return self.www / rel[4:]
        if rel.startswith('rpcd/'):
            return self.rpcd / rel[5:]
        if rel.startswith('etc/'):
            return self.tmp / rel
        if rel.startswith('usr/'):
            return self.tmp / rel
        raise ValueError(rel)

    def install(self, rel):
        p = self.path_for(rel)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text('// fixture\n')
        return p

    def install_speedtest(self):
        for rel in ('www/cortex/speedtest.js', 'rpcd/acl.d/cortex-speedtest.json',
                    'rpcd/ucode/cortex-speedtest.uc', 'usr/share/ucode/cortex/speedtest.uc',
                    'etc/config/cortex-speedtest', 'etc/init.d/cortex-speedtest',
                    'usr/sbin/cortex-speedtest'):
            self.install(rel)

    def install_multiap(self):
        for rel in ('etc/init.d/easywrt-aps', 'usr/libexec/easywrt-ap-poll',
                    'usr/libexec/easywrt-mesh-recover',
                    'usr/libexec/easywrt-ap-report.uc', 'usr/share/easywrt/ap-enroll.sh',
                    'usr/share/easywrt/ap-revoke.sh', 'usr/share/luci/menu.d/easywrt-multiap.json',
                    'rpcd/acl.d/easywrt-aps.json', 'rpcd/ucode/easywrt-aps.uc',
                    'www/cortex/accesspoints.js', 'www/view/cortex/set/accesspoints.js'):
            self.install(rel)

    def install_wifi(self):
        for rel in ('etc/config/easywrt-wifi', 'etc/init.d/easywrt-wifi-schedule',
                    'usr/sbin/easywrt-wifi-schedule', 'usr/share/luci/menu.d/easywrt-wifi.json',
                    'rpcd/acl.d/easywrt-wifi.json', 'rpcd/ucode/easywrt-wifi.uc',
                    'usr/share/ucode/cortex/wifischedule.uc',
                    'www/cortex/radio.js', 'www/cortex/repeater.js', 'www/cortex/repeaterui.js',
                    'www/cortex/wifiwan.js', 'www/cortex/wifiwanui.js',
                    'www/view/cortex/set/wifi.js'):
            self.install(rel)

    def install_adguard(self):
        for rel in ('usr/libexec/easywrt-adguard-account',
                    'usr/share/luci/menu.d/easywrt-adguard.json',
                    'www/view/cortex/set/protection.js', 'rpcd/acl.d/easywrt-protection.json',
                    'rpcd/ucode/easywrt-protection.uc', 'usr/share/ucode/cortex/blocking.uc',
                    'usr/share/ucode/cortex/adguard_lifecycle.uc', 'usr/share/ucode/cortex/dns_lifecycle.uc'):
            self.install(rel)

    def install_usteer(self):
        for rel in ('usr/share/luci/menu.d/easywrt-usteer.json',
                    'rpcd/acl.d/easywrt-profiles.json', 'rpcd/ucode/easywrt-usteer.uc',
                    'usr/share/ucode/cortex/usteer_lifecycle.uc',
                    'www/cortex/profiles.js', 'www/cortex/steering-form.css',
                    'www/view/cortex/set/profiles.js'):
            self.install(rel)

    def write_config(self, text="config update 'update'\n\toption auto '1'\n"):
        (self.config / 'easywrt').write_text(text)

    def apk_tool(self, packages=None, version=None, raw=None):
        packages = packages or {}
        version = version or {}
        calls = shlex.quote(str(self.calls))
        mutated = shlex.quote(str(self.mutated))
        if raw is not None:
            body = f'''printf '%s\\n' "$*" >> {calls}
printf '%s\\n' {shlex.quote(raw)}
exit 0
'''
            return fake_tool(self.apk, body)
        patterns = '\n'.join(f'    {shlex.quote(k)}) return 0 ;;' for k in packages)
        version_cases = '\n'.join(
            f'    {shlex.quote(k)}) printf \'%s\\n\' {shlex.quote(k + "-" + v)}; exit 0 ;;'
            for k, v in version.items())
        body = f'''printf '%s\\n' "$*" >> {calls}
# `list -I pkg` (read-only) is answered like `info -v pkg`
if [ "$#" -eq 3 ] && [ "$1" = "list" ] && [ "$2" = "-I" ]; then set -- info -v "$3"; fi
if [ "$#" -lt 3 ] || [ "$1" != "info" ] || {{ [ "$2" != "-e" ] && [ "$2" != "-v" ]; }}; then
  printf '%s' "$*" > {mutated}
  exit 2
fi
pkg=$3
installed() {{
  case "$1" in
{patterns}
    *) return 1 ;;
  esac
}}
installed "$pkg" || exit 1
if [ "$2" = "-e" ]; then
  printf '%s\\n' "$pkg"
else
  case "$pkg" in
{version_cases}
    *) printf '%s-%s\\n' "$pkg" '1.0.0-r1' ;;
  esac
fi
exit 0
'''
        return fake_tool(self.apk, body)

    def opkg_tool(self, packages=None):
        packages = packages or {}
        calls = shlex.quote(str(self.calls))
        mutated = shlex.quote(str(self.mutated))
        cases = '\n'.join(
            f'    {shlex.quote(k)}) printf \'Package: %s\\nVersion: %s\\nStatus: install user installed\\n\\n\' "$pkg" {shlex.quote(v)} ;;'
            for k, v in packages.items())
        body = f'''printf '%s\\n' "$*" >> {calls}
if [ "$#" -ne 2 ] || [ "$1" != "status" ]; then
  printf '%s' "$*" > {mutated}
  exit 2
fi
pkg=$2
case "$pkg" in
{cases}
    *) printf 'Package: %s\\nStatus: deinstall ok config-files\\n' "$pkg" ;;
esac
exit 0
'''
        return fake_tool(self.opkg, body)

    def df_tool(self, storage=123456, tmp=654321):
        calls = shlex.quote(str(self.calls))
        mutated = shlex.quote(str(self.mutated))
        body = f'''printf '%s\\n' "$*" >> {calls}
if [ "$#" -ne 2 ] || [ "$1" != "-Pk" ]; then
  printf '%s' "$*" > {mutated}
  exit 2
fi
if [ "$2" = {shlex.quote(str(self.overlay))} ]; then avail={int(storage)}; else avail={int(tmp)}; fi
printf 'Filesystem     1024-blocks    Used Available Capacity Mounted on\\n'
printf 'overlayfs       1000000   %s   %s  50%% /\\n' "$((500000 - avail))" "$avail"
exit 0
'''
        return fake_tool(self.df, body)

    def apk_malformed(self):
        calls = shlex.quote(str(self.calls))
        mutated = shlex.quote(str(self.mutated))
        body = f'''printf '%s\\n' "$*" >> {calls}
if [ "$#" -eq 3 ] && [ "$1" = "info" ] && [ "$2" = "-e" ]; then
  if [ "$3" = "easywrt-multiap" ]; then printf '%s\\n' 'easywrt-multiap'; exit 0; fi
  exit 1
fi
if [ "$#" -eq 3 ] && [ "$1" = "info" ] && [ "$2" = "-v" ]; then
  printf '%s\\n' 'not a package version'
  exit 0
fi
printf '%s' "$*" > {mutated}
exit 2
'''
        return fake_tool(self.apk, body)

    def df_malformed(self):
        calls = shlex.quote(str(self.calls))
        body = f'''printf '%s\\n' "$*" >> {calls}
printf 'not a df table\\n'
exit 0
'''
        return fake_tool(self.df, body)

    def source(self):
        src = (SHARE / 'rpcd/ucode/easywrt-addons.uc').read_text()
        q = lambda p: "'" + str(p) + "'"
        src = src.replace("'/etc/config/cortex-speedtest'", q(self.tmp / 'etc/config/cortex-speedtest'))
        src = src.replace("'/etc/init.d/cortex-speedtest'", q(self.tmp / 'etc/init.d/cortex-speedtest'))
        src = src.replace("'/etc/init.d/easywrt-aps'", q(self.tmp / 'etc/init.d/easywrt-aps'))
        src = src.replace("'/usr/sbin/cortex-speedtest'", q(self.tmp / 'usr/sbin/cortex-speedtest'))
        src = src.replace("'/usr/libexec/easywrt-ap-poll'", q(self.tmp / 'usr/libexec/easywrt-ap-poll'))
        src = src.replace("'/usr/libexec/easywrt-mesh-recover'", q(self.tmp / 'usr/libexec/easywrt-mesh-recover'))
        src = src.replace("'/usr/libexec/easywrt-ap-report.uc'", q(self.tmp / 'usr/libexec/easywrt-ap-report.uc'))
        src = src.replace("'/usr/share/easywrt/ap-enroll.sh'", q(self.tmp / 'usr/share/easywrt/ap-enroll.sh'))
        src = src.replace("'/usr/share/easywrt/ap-revoke.sh'", q(self.tmp / 'usr/share/easywrt/ap-revoke.sh'))
        src = src.replace("'/usr/share/luci/menu.d/easywrt-multiap.json'", q(self.tmp / 'usr/share/luci/menu.d/easywrt-multiap.json'))
        src = src.replace("'/etc/config/easywrt-wifi'", q(self.tmp / 'etc/config/easywrt-wifi'))
        src = src.replace("'/etc/init.d/easywrt-wifi-schedule'", q(self.tmp / 'etc/init.d/easywrt-wifi-schedule'))
        src = src.replace("'/usr/sbin/easywrt-wifi-schedule'", q(self.tmp / 'usr/sbin/easywrt-wifi-schedule'))
        src = src.replace("'/usr/share/luci/menu.d/easywrt-wifi.json'", q(self.tmp / 'usr/share/luci/menu.d/easywrt-wifi.json'))
        src = src.replace("'/usr/share/luci/menu.d/easywrt-adguard.json'", q(self.tmp / 'usr/share/luci/menu.d/easywrt-adguard.json'))
        src = src.replace("'/usr/share/luci/menu.d/easywrt-usteer.json'", q(self.tmp / 'usr/share/luci/menu.d/easywrt-usteer.json'))
        src = src.replace("'/usr/libexec/easywrt-adguard-account'", q(self.tmp / 'usr/libexec/easywrt-adguard-account'))
        src = src.replace("'/usr/share/ucode/cortex/", "'" + str(self.tmp / 'usr/share/ucode/cortex') + '/')
        src = src.replace("'/etc/config'", q(self.config))
        src = src.replace("'/www/luci-static/resources'", q(self.www))
        src = src.replace("'/usr/share/rpcd'", q(self.rpcd))
        src = src.replace("'/usr/bin/apk'", q(self.apk))
        src = src.replace("'/bin/apk'", q(self.missing))
        src = src.replace("'/bin/opkg'", q(self.opkg))
        src = src.replace("'/usr/bin/opkg'", q(self.missing))
        src = src.replace("'/bin/df'", q(self.df))
        src = src.replace("'/usr/bin/df'", q(self.missing))
        src = src.replace("'/etc/easywrt/offline'", q(self.offline))
        src = src.replace("'/overlay'", q(self.overlay))
        src = src.replace("'/tmp'", q(self.tmpdir))
        src = src.replace("'/etc/config'", q(self.config))
        src = src.replace("'/etc/adguardhome/adguardhome.yaml'", q(self.adguard_config))
        src = src.replace("'/etc/init.d/adguardhome'", q(self.adguard_init))
        src = src.replace("'/usr/bin/AdGuardHome'", q(self.adguard_bin))
        src = src.replace("'/etc/easywrt-protection/access.json'", q(self.adguard_access))
        src = src.replace('dst.uid != 0', f'dst.uid != {os.getuid()}')
        src = src.replace('st.uid != 0', f'st.uid != {os.getuid()}')
        src = src.replace("'/etc/config/usteer'", q(self.usteer_config))
        src = src.replace("'/etc/init.d/usteer'", q(self.usteer_init))
        src = src.replace("'/usr/sbin/usteer'", q(self.usteer_bin))
        src = src.replace("'/etc/easywrt/service-ownership.json'", q(self.ownership_state))
        src = src.replace("'/etc/easywrt/transactions'", q(self.transactions))
        src = src.replace("import { cursor } from 'uci';", FAKE_UCI)
        src = src.replace("return { 'easywrt.addons': methods };",
                          "print(sprintf('%J', methods[ARGV[0]].call({args: json(ARGV[1])})));")
        return src

    def run(self, exe, method, *, timeout=30, **args):
        script = self.tmp / 'addons.uc'
        script.write_text(self.source())
        cmd = [str(exe), '-L', str(exe.parent / '*.so'), str(script), method, json.dumps(args)]
        with tempfile.TemporaryFile(mode='w+', encoding='utf-8') as out_f, \
                tempfile.TemporaryFile(mode='w+', encoding='utf-8') as err_f:
            try:
                result = subprocess.run(cmd, stdout=out_f, stderr=err_f, timeout=timeout)
            except subprocess.TimeoutExpired as e:
                out_f.seek(0)
                err_f.seek(0)
                raise AssertionError(
                    f'addons {method} timed out after {timeout}s\n'
                    f'stdout:\n{out_f.read()}\nstderr:\n{err_f.read()}') from e
            out_f.seek(0)
            err_f.seek(0)
            stdout = out_f.read()
            stderr = err_f.read()
        if result.returncode != 0:
            raise AssertionError(
                f'addons {method} failed with status {result.returncode}\n'
                f'stdout:\n{stdout}\nstderr:\n{stderr}')
        return json.loads(stdout)


class AddonsAclMenuTest(unittest.TestCase):
    def test_rpcd_args_use_typed_defaults_without_null_type_hints(self):
        src = (SHARE / 'rpcd/ucode/easywrt-addons.uc').read_text()
        args = re.findall(r'args:\s*\{([^}]*)\}', src)
        self.assertGreaterEqual(len(args), 3)
        for block in args:
            self.assertNotIn('null', block)
        self.assertIn('operation:', src)
        self.assertIn('step: -1', src)

    def test_acl_is_restricted_and_menu_routes_are_scoped(self):
        doc = json.loads((SHARE / 'rpcd/acl.d/easywrt-addons.json').read_text())
        self.assertEqual(list(doc), ['easywrt-addons'])
        acl = doc['easywrt-addons']
        self.assertEqual(acl['read'], {'ubus': {'easywrt.addons': ['inventory', 'review', 'mode_review', 'job_status', 'adguard_service_state', 'onboarding', 'feature_review']}})
        self.assertEqual(acl['write'], {'ubus': {'easywrt.addons': ['apply', 'mode_apply', 'onboarding_save', 'feature_apply']}})
        for key in ('file', 'exec', 'uci', 'cgi-io', 'ubus'):
            if key == 'ubus':
                continue
            self.assertNotIn(key, acl['read'])
            self.assertNotIn(key, acl['write'])
        self.assertNotIn('file', acl)
        self.assertNotIn('exec', acl)
        self.assertNotIn('uci', acl)
        write_methods = set(acl['write']['ubus']['easywrt.addons'])
        read_methods = set(acl['read']['ubus']['easywrt.addons'])
        self.assertFalse(write_methods & read_methods)

        menu = json.loads((SHARE / 'luci/menu.d/easywrt-manage.json').read_text())
        self.assertEqual(set(menu), {'admin/settings/addons', 'admin/settings/onboarding'})
        addons = menu['admin/settings/addons']
        self.assertEqual(addons['action'], {'type': 'view', 'path': 'cortex/set/addons'})
        self.assertEqual(addons['depends'], {'acl': ['easywrt-addons']})
        self.assertIn('title', addons)
        self.assertIn('order', addons)
        onboarding = menu['admin/settings/onboarding']
        self.assertEqual(onboarding['action'], {'type': 'view', 'path': 'cortex/onboarding'})
        self.assertEqual(onboarding['depends'], {'acl': ['easywrt-addons']})
        self.assertNotIn('title', onboarding)
        self.assertNotIn('order', onboarding)


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class AddonsRpcTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.fx = Fixture(self.tmp)
        self.exe = BINS[-1]

    def tearDown(self):
        self.folder.cleanup()

    def test_missing_tools_and_integration_are_unavailable_without_writes(self):
        for exe in BINS:
            with self.subTest(exe=exe), tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                fx.write_config()
                before = {p: p.read_bytes() for p in fx.config.iterdir() if p.is_file()}
                data = fx.run(exe, 'inventory')
                self.assertEqual(data['mode'], 'core')
                self.assertEqual(data['capabilities'], {
                    'package_manager': False, 'manager': None, 'install': False,
                    'reason': 'No supported package manager was found.',
                    'writable': True, 'free_kb': None, 'tmp_kb': None, 'offline': False,
                })
                self.assertEqual([p['id'] for p in data['packages']],
                                 ['multiap', 'wifi', 'speedtest', 'adguard', 'usteer'])
                for p in data['packages']:
                    self.assertFalse(p['installed'])
                    self.assertFalse(p['available'])
                    self.assertEqual(p['state'], 'unavailable')
                    self.assertFalse(p['update_available'])
                    self.assertEqual(p['action'], 'unavailable')
                    self.assertIsNone(p['version'])
                    self.assertIsNone(p['route'])
                    self.assertIn('package manager', p['reason'])
                    self.assertIsInstance(p['dependencies'], list)
                self.assertEqual({p: p.read_bytes() for p in fx.config.iterdir() if p.is_file()}, before)
                self.assertFalse(fx.calls.exists())
                self.assertFalse(fx.mutated.exists())

    def test_offline_marker_is_reported_without_network_probe(self):
        self.fx.write_config()
        self.fx.offline.write_text('offline\n')
        self.fx.df_tool()
        data = self.fx.run(self.exe, 'inventory')
        self.assertTrue(data['capabilities']['offline'])
        self.assertFalse(data['capabilities']['install'])
        self.assertFalse(data['capabilities']['package_manager'])
        self.assertEqual(data['capabilities']['free_kb'], 123456)
        self.assertEqual(data['capabilities']['tmp_kb'], 654321)
        # Only the read-only df tool was invoked; no package manager exists.
        self.assertEqual(self.fx.calls.read_text().splitlines(),
                         ['-Pk ' + str(self.fx.overlay), '-Pk ' + str(self.fx.tmpdir)])
        self.assertFalse(self.fx.mutated.exists())

    def test_apk_inventory_versions_routes_modes_and_setup_actions(self):
        self.fx.write_config()
        self.fx.install_wifi()
        self.fx.install_multiap()
        self.fx.install_speedtest()
        self.fx.install_adguard()
        self.fx.install_usteer()
        self.fx.apk_tool(packages={'easywrt-multiap': True, 'easywrt-addon-speedtest': True},
                         version={'easywrt-multiap': '1.2.3-r4', 'easywrt-addon-speedtest': '1.0.0-r1'})
        self.fx.df_tool(storage=222, tmp=333)
        data = self.fx.run(self.exe, 'inventory')
        self.assertEqual(data['mode'], 'multiap')
        self.assertEqual(data['capabilities']['manager'], 'apk')
        self.assertTrue(data['capabilities']['package_manager'])
        self.assertEqual(data['capabilities']['free_kb'], 222)
        self.assertEqual(data['capabilities']['tmp_kb'], 333)
        self.assertTrue(data['capabilities']['writable'])
        by_id = {p['id']: p for p in data['packages']}
        self.assertEqual(by_id['multiap']['state'], 'installed')
        self.assertEqual(by_id['multiap']['version'], '1.2.3-r4')
        self.assertEqual(by_id['multiap']['action'], 'open')
        self.assertEqual(by_id['multiap']['route'], 'admin/settings/accesspoints')
        self.assertEqual(by_id['wifi']['action'], 'open')
        self.assertEqual(by_id['wifi']['route'], 'admin/wifi')
        self.assertEqual(by_id['speedtest']['action'], 'open')
        self.assertEqual(by_id['speedtest']['route'], 'admin/settings/internet#speedtest')
        self.assertEqual(by_id['speedtest']['version'], '1.0.0-r1')
        self.assertEqual(by_id['adguard']['action'], 'setup')
        self.assertEqual(by_id['adguard']['route'], 'admin/settings/protection')
        self.assertIn('service or configuration', by_id['adguard']['reason'])
        self.assertEqual(by_id['usteer']['action'], 'setup')
        self.assertEqual(by_id['usteer']['route'], 'admin/settings/profiles')
        self.assertIn('service or configuration', by_id['usteer']['reason'])
        for p in data['packages']:
            self.assertFalse(p['available'])
            self.assertFalse(p['update_available'])
            self.assertEqual(p['state'], 'installed')
        calls = self.fx.calls.read_text().splitlines()
        self.assertTrue(calls)
        self.assertTrue(all(c.startswith(('info -e ', 'info -v ', 'list -I ')) for c in calls if not c.startswith('-Pk ')), calls)
        self.assertFalse(self.fx.mutated.exists())

        # Service/config present switches setup to open.
        self.fx.adguard_config.write_text('http:\n')
        self.fx.adguard_init.write_text('#!/bin/sh\n')
        self.fx.adguard_init.chmod(0o700)
        self.fx.usteer_config.write_text("config usteer 'usteer'\n")
        self.fx.usteer_bin.write_text('#!/bin/sh\n')
        self.fx.usteer_bin.chmod(0o700)
        data = self.fx.run(self.exe, 'inventory')
        by_id = {p['id']: p for p in data['packages']}
        self.assertEqual(by_id['adguard']['action'], 'open')
        self.assertIsNone(by_id['adguard']['reason'])
        self.assertEqual(by_id['usteer']['action'], 'open')
        self.assertIsNone(by_id['usteer']['reason'])

    def test_adguard_inventory_requires_saved_access_when_auth_is_configured(self):
        self.fx.write_config()
        self.fx.install_adguard()
        self.fx.apk_tool(packages={'easywrt-addon-adguard': True},
                         version={'easywrt-addon-adguard': '1.0.0-r1'})
        self.fx.adguard_config.write_text(
            'http:\n  address: 127.0.0.1:3000\nusers:\n  - name: admin\n')
        self.fx.adguard_init.write_text('#!/bin/sh\n')
        self.fx.adguard_init.chmod(0o700)

        def adguard():
            data = self.fx.run(self.exe, 'inventory')
            return {p['id']: p for p in data['packages']}['adguard']

        item = adguard()
        self.assertEqual(item['action'], 'setup')
        self.assertEqual(item['route'], 'admin/settings/protection')
        self.assertIn('Connect EasyWRT', item['reason'])
        self.assertNotIn('secret-user', json.dumps(item))
        self.assertNotIn('secret-password', json.dumps(item))

        # No configured users needs no saved login.
        self.fx.adguard_config.write_text('http:\n  address: 127.0.0.1:3000\n')
        self.assertEqual(adguard()['action'], 'open')
        self.fx.adguard_config.write_text(
            'http:\n  address: 127.0.0.1:3000\nusers:\n  - name: admin\n')

        # Malformed, insecure or mismatched saved access is not authenticated.
        self.fx.adguard_access.parent.mkdir(parents=True, exist_ok=True)
        self.fx.adguard_access.parent.chmod(0o755)
        self.fx.adguard_access.write_text(
            '{"user":"secret-user","password":"secret-password","host":"127.0.0.1","port":3000}\n')
        self.fx.adguard_access.chmod(0o600)
        self.assertEqual(adguard()['action'], 'setup')

        self.fx.adguard_access.parent.chmod(0o700)
        self.fx.adguard_access.chmod(0o644)
        self.assertEqual(adguard()['action'], 'setup')

        self.fx.adguard_access.chmod(0o600)
        self.assertEqual(adguard()['action'], 'open')
        self.assertIsNone(adguard()['reason'])

        self.fx.adguard_access.write_text('{"user":"secret-user"}\n')
        self.assertEqual(adguard()['action'], 'setup')
        self.fx.adguard_access.write_text('not json\n')
        self.assertEqual(adguard()['action'], 'setup')
        self.assertFalse(self.fx.mutated.exists())

    def test_wifi_only_mode_and_package_only_integration_state(self):
        self.fx.write_config()
        self.fx.install_wifi()
        # Installed package without its integration files is visible but not usable.
        self.fx.apk_tool(packages={'easywrt-multiap': True}, version={'easywrt-multiap': '1.0.0-r1'})
        data = self.fx.run(self.exe, 'inventory')
        self.assertEqual(data['mode'], 'multiap')
        by_id = {p['id']: p for p in data['packages']}
        self.assertEqual(by_id['wifi']['state'], 'installed')
        self.assertEqual(by_id['wifi']['action'], 'open')
        self.assertIsNone(by_id['wifi']['version'])
        self.assertEqual(by_id['multiap']['state'], 'installed')
        self.assertEqual(by_id['multiap']['version'], '1.0.0-r1')
        self.assertEqual(by_id['multiap']['action'], 'unavailable')
        self.assertIsNone(by_id['multiap']['route'])
        self.assertIn('Files are missing. Update EasyWRT to restore them.', by_id['multiap']['reason'])

        with tempfile.TemporaryDirectory() as folder:
            fx = Fixture(Path(folder))
            fx.write_config()
            fx.install_wifi()
            data = fx.run(self.exe, 'inventory')
            self.assertEqual(data['mode'], 'wifi')
            self.assertTrue(data['capabilities']['package_manager'] is False)

    def test_installed_speedtest_with_missing_helper_is_not_usable(self):
        self.fx.write_config()
        self.fx.install('www/cortex/speedtest.js')
        self.fx.apk_tool(packages={'easywrt-addon-speedtest': True},
                         version={'easywrt-addon-speedtest': '1.0.0-r1'})
        data = self.fx.run(self.exe, 'inventory')
        by_id = {p['id']: p for p in data['packages']}
        self.assertTrue(by_id['speedtest']['installed'])
        self.assertEqual(by_id['speedtest']['action'], 'unavailable')
        self.assertIsNone(by_id['speedtest']['route'])
        self.assertIn('Integration files', by_id['speedtest']['reason'])

    def test_opkg_detection_and_malformed_tool_output_resilience(self):
        self.fx.write_config()
        self.fx.opkg_tool({'easywrt-multiap': '2.0.0-r1', 'easywrt-addon-speedtest': '1.1.0-r2'})
        self.fx.install_multiap()
        data = self.fx.run(self.exe, 'inventory')
        self.assertEqual(data['capabilities']['manager'], 'opkg')
        by_id = {p['id']: p for p in data['packages']}
        self.assertEqual(by_id['multiap']['version'], '2.0.0-r1')
        self.assertEqual(by_id['multiap']['action'], 'open')
        self.assertEqual(data['mode'], 'multiap')
        self.assertTrue(all(c.startswith('status ') for c in self.fx.calls.read_text().splitlines()))
        self.assertFalse(self.fx.mutated.exists())

        # Malformed df and package manager output must not crash or invent versions.
        fx = Fixture(self.tmp / 'bad')
        fx.write_config()
        fx.apk_malformed()
        fx.df_malformed()
        data = fx.run(self.exe, 'inventory')
        self.assertTrue(data['capabilities']['package_manager'])
        self.assertEqual(data['capabilities']['manager'], 'apk')
        self.assertIsNone(data['capabilities']['free_kb'])
        self.assertIsNone(data['capabilities']['tmp_kb'])
        by_id = {p['id']: p for p in data['packages']}
        self.assertTrue(by_id['multiap']['installed'])
        self.assertIsNone(by_id['multiap']['version'])
        self.assertEqual(by_id['multiap']['action'], 'unavailable')
        self.assertIsNone(by_id['multiap']['route'])
        for p in data['packages']:
            self.assertIsNone(p['version'])
            if p['id'] != 'multiap':
                self.assertFalse(p['installed'])
                self.assertEqual(p['state'], 'unavailable')
                self.assertEqual(p['action'], 'unavailable')
            else:
                self.assertTrue(p['installed'])
                self.assertEqual(p['state'], 'installed')

    def test_review_is_read_only_and_apply_never_mutates(self):
        self.fx.write_config()
        self.fx.install_speedtest()
        self.fx.apk_tool(packages={'easywrt-addon-speedtest': True},
                         version={'easywrt-addon-speedtest': '1.0.0-r1'})
        before = (self.fx.config / 'easywrt').read_bytes()

        empty = self.fx.run(self.exe, 'review', ids=[])
        self.assertEqual(empty['ids'], [])
        self.assertEqual(empty['items'], [])
        self.assertEqual(empty['blockers'], [])
        self.assertEqual(empty['warnings'], [])
        self.assertTrue(empty['ok'])
        self.assertFalse(empty['can_apply'])
        self.assertIn('metadata', empty['reason'])

        bad = self.fx.run(self.exe, 'review', ids=['bogus', 1, None])
        self.assertFalse(bad['ok'])
        self.assertEqual(bad['ids'], [])
        self.assertEqual(bad['items'], [])
        self.assertGreaterEqual(len(bad['blockers']), 3)
        self.assertFalse(bad['can_apply'])

        malformed = self.fx.run(self.exe, 'review', ids='speedtest')
        self.assertFalse(malformed['ok'])
        self.assertFalse(malformed['can_apply'])
        self.assertEqual(malformed['ids'], [])

        review = self.fx.run(self.exe, 'review', ids=['speedtest', 'speedtest', 'adguard'])
        self.assertFalse(review['ok'])
        self.assertEqual(review['ids'], ['speedtest', 'adguard'])
        self.assertEqual([i['id'] for i in review['items']], ['speedtest', 'adguard'])
        self.assertEqual(review['items'][0]['action'], 'open')
        self.assertEqual(review['items'][1]['action'], 'unavailable')
        self.assertIn(review['reason'], review['blockers'])
        self.assertFalse(review['can_apply'])

        calls_before = self.fx.calls.read_text() if self.fx.calls.exists() else ''
        applied = self.fx.run(self.exe, 'apply', ids=['speedtest'])
        self.assertEqual(applied, {'ok': False, 'error': 'install_unavailable',
                                   'reason': 'Signed compatible release metadata is unavailable.',
                                   'blockers': ['Signed compatible release metadata is unavailable.']})
        unknown = self.fx.run(self.exe, 'apply', ids=['bogus'])
        self.assertFalse(unknown['ok'])
        self.assertEqual(unknown['error'], 'install_unavailable')
        self.assertIn('metadata', unknown['reason'])
        self.assertEqual(self.fx.calls.read_text() if self.fx.calls.exists() else '', calls_before)
        self.assertEqual((self.fx.config / 'easywrt').read_bytes(), before)
        self.assertFalse(self.fx.mutated.exists())

    def test_omitted_typed_args_are_normalized(self):
        self.fx.write_config()
        review = self.fx.run(self.exe, 'review', ids=['speedtest'])
        self.assertEqual(review['operation'], 'install')
        self.fx.write_config()
        saved = self.fx.run(self.exe, 'onboarding_save', state='pending')
        self.assertTrue(saved['ok'])
        self.assertEqual(saved['onboarding']['step'], None)
        self.assertEqual(saved['onboarding']['mode'], None)
        self.assertEqual(saved['onboarding']['addons'], [])

    def test_onboarding_validation_persistence_resume_and_no_secrets(self):
        self.fx.write_config("config update 'update'\n\toption auto '1'\n\nconfig other 'keep'\n\toption value 'x'\n")
        cfg = self.fx.config / 'easywrt'
        before = cfg.read_bytes()

        # Absent marker reads as none and never creates or changes the config.
        self.assertEqual(self.fx.run(self.exe, 'onboarding'),
                         {'state': 'none', 'step': None, 'mode': None, 'addons': []})
        self.assertEqual(cfg.read_bytes(), before)

        bad_args = [
            {'state': 'none'},
            {'state': 'bogus'},
            {'state': ''},
            {'state': None},
            {},
            {'state': 'pending', 'step': 0},
            {'state': 'pending', 'step': 10},
            {'state': 'pending', 'step': '2'},
            {'state': 'pending', 'step': 1.5},
            {'state': 'pending', 'mode': 'wifi'},
            {'state': 'pending', 'mode': 1},
            {'state': 'pending', 'addons': 'speedtest'},
            {'state': 'pending', 'addons': ['bogus']},
            {'state': 'pending', 'addons': ['speedtest', 1]},
            {'state': 'pending', 'addons': [None]},
        ]
        for args in bad_args:
            with self.subTest(args=args):
                self.assertEqual(self.fx.run(self.exe, 'onboarding_save', **args),
                                 {'ok': False, 'error': 'invalid'})
                self.assertEqual(cfg.read_bytes(), before)

        saved = self.fx.run(self.exe, 'onboarding_save', state='pending', step=2, mode='multiap',
                            addons=['speedtest', 'adguard', 'speedtest'],
                            password='super-secret', token='secret-token', private_key='KEY')
        self.assertTrue(saved['ok'])
        self.assertEqual(saved['onboarding'], {
            'state': 'pending', 'step': 2, 'mode': 'multiap', 'addons': ['speedtest', 'adguard']})
        text = cfg.read_text()
        for secret in ('super-secret', 'secret-token', 'KEY'):
            self.assertNotIn(secret, text)
        self.assertIn("config update 'update'", text)
        self.assertIn("option auto '1'", text)
        self.assertIn("config other 'keep'", text)
        self.assertIn("config onboarding 'onboarding'", text)
        self.assertEqual(self.fx.run(self.exe, 'onboarding'), saved['onboarding'])

        progress = self.fx.run(self.exe, 'onboarding_save', state='in_progress', step=4,
                               mode='single', addons=['usteer'])
        self.assertTrue(progress['ok'])
        self.assertEqual(progress['onboarding'],
                         {'state': 'in_progress', 'step': 4, 'mode': 'single', 'addons': ['usteer']})
        self.assertEqual(self.fx.run(self.exe, 'onboarding'), progress['onboarding'])
        self.assertIn("config update 'update'", cfg.read_text())

        # Omitted fields and rpcd's -1 step default preserve saved progress.
        preserved = self.fx.run(self.exe, 'onboarding_save', state='in_progress')
        self.assertTrue(preserved['ok'])
        self.assertEqual(preserved['onboarding'], progress['onboarding'])
        self.assertEqual(self.fx.run(self.exe, 'onboarding_save', state='in_progress', step=-1)['onboarding'],
                         progress['onboarding'])
        self.assertNotIn('option step -1', cfg.read_text())

        cleared = self.fx.run(self.exe, 'onboarding_save', state='pending', step=None, mode=None, addons=[])
        self.assertTrue(cleared['ok'])
        self.assertEqual(cleared['onboarding'],
                         {'state': 'pending', 'step': None, 'mode': None, 'addons': []})
        onboarding_text = cfg.read_text().split("config onboarding 'onboarding'", 1)[1]
        self.assertNotIn('option step', onboarding_text)
        self.assertNotIn('option mode', onboarding_text)
        self.assertNotIn('list addons', onboarding_text)

        complete = self.fx.run(self.exe, 'onboarding_save', state='complete', step=9,
                               mode='router', addons=['speedtest'], secret='nope')
        self.assertTrue(complete['ok'])
        self.assertEqual(complete['onboarding'],
                         {'state': 'complete', 'step': None, 'mode': None, 'addons': []})
        self.assertNotIn('nope', cfg.read_text())
        self.assertIn("config update 'update'", cfg.read_text())
        self.assertIn("config other 'keep'", cfg.read_text())
        self.assertEqual(self.fx.run(self.exe, 'onboarding'),
                         {'state': 'complete', 'step': None, 'mode': None, 'addons': []})

        skipped = self.fx.run(self.exe, 'onboarding_save', state='skipped')
        self.assertTrue(skipped['ok'])
        self.assertEqual(skipped['onboarding'],
                         {'state': 'skipped', 'step': None, 'mode': None, 'addons': []})

        # Reopening/resuming after completion is a draft, not a reset of other config.
        resumed = self.fx.run(self.exe, 'onboarding_save', state='in_progress', step=3,
                              mode='router', addons=['adguard'])
        self.assertTrue(resumed['ok'])
        self.assertEqual(self.fx.run(self.exe, 'onboarding'), {
            'state': 'in_progress', 'step': 3, 'mode': 'router', 'addons': ['adguard']})
        final = cfg.read_text()
        self.assertIn("config update 'update'", final)
        self.assertIn("config other 'keep'", final)

        # Missing config: read stays absent, save reports save error without inventing config.
        (self.fx.config / 'easywrt').unlink()
        self.assertEqual(self.fx.run(self.exe, 'onboarding'),
                         {'state': 'none', 'step': None, 'mode': None, 'addons': []})
        self.assertFalse((self.fx.config / 'easywrt').exists())



    def test_removal_guard_rejects_insecure_or_malformed_state_and_stale_legacy_unpair(self):
        for addon in ('adguard', 'usteer'):
            with self.subTest(addon=addon, case='permissive'):
                self.fx.ownership_state.unlink(missing_ok=True)
                self.fx.transactions = self.tmp / ('transactions-perm-' + addon)
                result = self._removal_blockers(addon, state={'schema': 1, 'services': {addon: {'mode': 'unknown'}}})
                self.assertFalse(result['can_apply'])
                self.assertNotIn('ownership state could not be checked', ' '.join(result['blockers']))
                self.fx.ownership_state.chmod(0o644)
                result = self._removal_blockers(addon)
                self.assertTrue(any('ownership state could not be checked' in b for b in result['blockers']), result['blockers'])
            for state in ({'schema': 2, 'services': {addon: {'mode': 'unknown'}}},
                          {'schema': 1, 'services': {addon: {'mode': 'bogus'}}},
                          {'schema': 1, 'services': {addon: 'bad'}}):
                with self.subTest(addon=addon, state=state):
                    self.fx.transactions = self.tmp / ('transactions-bad2-' + addon)
                    result = self._removal_blockers(addon, state=state)
                    self.assertFalse(result['can_apply'])
                    self.assertTrue(any('ownership state could not be checked' in b for b in result['blockers']), result['blockers'])

        # A legacy unpair removed only the saved AdGuard login; stale connected state must not block removal.
        self.fx.transactions = self.tmp / 'transactions-unpair'
        result = self._removal_blockers('adguard', state={'schema': 1, 'services': {'adguard': {'mode': 'connected', 'origin': 'existing'}}})
        joined = ' '.join(result['blockers'])
        self.assertNotIn('still manages the connection', joined)
        self.assertNotIn('ownership state could not be checked', joined)
        self.fx.adguard_access.parent.mkdir(parents=True, exist_ok=True)
        self.fx.adguard_access.write_text('{"user":"admin","password":"x"}\n')
        self.fx.adguard_access.chmod(0o600)
        result = self._removal_blockers('adguard', state={'schema': 1, 'services': {'adguard': {'mode': 'connected', 'origin': 'existing'}}})
        self.assertTrue(any('still manages the connection' in b for b in result['blockers']), result['blockers'])
        # Managed state remains guarded even without saved access.
        self.fx.adguard_access.unlink()
        result = self._removal_blockers('adguard', state={'schema': 1, 'services': {'adguard': {'mode': 'managed', 'origin': 'new'}}})
        self.assertTrue(any('still manages the connection' in b for b in result['blockers']), result['blockers'])

    def test_integration_removal_and_reinstall_preserves_ownership_state(self):
        self.fx.write_config()
        self.fx.install_adguard()
        self.fx.apk_tool(packages={'easywrt-addon-adguard': True},
                         version={'easywrt-addon-adguard': '1.0.0-r1'})
        self.fx.ownership_state.write_text(json.dumps({
            'schema': 1, 'services': {'adguard': {'mode': 'unknown', 'origin': None},
                                      'usteer': {'mode': 'unknown', 'origin': None}}}))
        self.fx.ownership_state.chmod(0o600)
        before = self.fx.ownership_state.read_bytes()
        review = self.fx.run(self.exe, 'review', ids=['adguard'], operation='remove')
        joined = ' '.join(review['blockers'])
        self.assertNotIn('still manages the connection', joined)
        self.assertNotIn('ownership state could not be checked', joined)

        # Removing the integration leaves the shared ownership record untouched.
        for rel in ('usr/libexec/easywrt-adguard-account',
                    'usr/share/luci/menu.d/easywrt-adguard.json',
                    'www/view/cortex/set/protection.js',
                    'rpcd/acl.d/easywrt-protection.json',
                    'rpcd/ucode/easywrt-protection.uc',
                    'usr/share/ucode/cortex/blocking.uc',
                    'usr/share/ucode/cortex/adguard_lifecycle.uc', 'usr/share/ucode/cortex/dns_lifecycle.uc'):
            self.fx.path_for(rel).unlink()
        self.fx.apk_tool(packages={})
        self.assertEqual(self.fx.ownership_state.read_bytes(), before)
        inv = self.fx.run(self.exe, 'inventory')
        self.assertFalse({p['id']: p for p in inv['packages']}['adguard']['installed'])

        # Reinstalling the integration reuses the same released ownership record.
        self.fx.install_adguard()
        self.fx.apk_tool(packages={'easywrt-addon-adguard': True},
                         version={'easywrt-addon-adguard': '1.0.0-r1'})
        self.assertEqual(self.fx.ownership_state.read_bytes(), before)
        inv = self.fx.run(self.exe, 'inventory')
        item = {p['id']: p for p in inv['packages']}['adguard']
        self.assertTrue(item['installed'])
        self.assertEqual(item['action'], 'setup')
        review = self.fx.run(self.exe, 'review', ids=['adguard'], operation='remove')
        joined = ' '.join(review['blockers'])
        self.assertNotIn('still manages the connection', joined)
        self.assertNotIn('ownership state could not be checked', joined)

    def test_removal_guard_recognizes_finished_usteer_baseline_but_still_blocks_managed(self):
        baseline = {'action': 'import', 'snapshot': 'abc', 'owned': {'etc/config/usteer': 'sha'}}
        for tx in (baseline, {**baseline, 'completed': True}, {'action': 'configure', 'completed': True}):
            with self.subTest(tx=tx):
                self.fx.ownership_state.unlink(missing_ok=True)
                self.fx.transactions = self.tmp / ('transactions-baseline-' + str(len(str(tx))))
                self.fx.transactions.mkdir(parents=True, exist_ok=True)
                (self.fx.transactions / 'usteer.json').write_text(json.dumps(tx))
                result = self._removal_blockers('usteer', state={'schema': 1, 'services': {
                    'usteer': {'mode': 'managed', 'origin': 'import'}}})
                joined = ' '.join(result['blockers'])
                self.assertFalse(result['can_apply'])
                self.assertNotIn('operation did not finish', joined)
                self.assertIn('still manages the connection', joined)
                self.assertIn('Settings > Wi-Fi Optimization', joined)
                self.assertIn('Remove', joined)
                self.assertIn('restores your own settings', joined)
        # Once the user chooses Remove, the lifecycle clears ownership and finishes the baseline record.
        self.fx.transactions = self.tmp / 'transactions-baseline-released'
        self.fx.transactions.mkdir(parents=True, exist_ok=True)
        result = self._removal_blockers('usteer', state={'schema': 1, 'services': {
            'usteer': {'mode': 'external', 'origin': 'import'}}})
        joined = ' '.join(result['blockers'])
        self.assertNotIn('operation did not finish', joined)
        self.assertNotIn('still manages the connection', joined)

    def test_removal_guard_still_blocks_interrupted_and_unmarked_legacy_transactions(self):
        for tx in ({'action': 'configure', 'completed': False},
                   {'action': 'import', 'snapshot': 'abc'},
                   {'action': 'import', 'snapshot': 'abc', 'owned': {}, 'rollback': {}},
                   {}):
            with self.subTest(tx=tx):
                self.fx.ownership_state.unlink(missing_ok=True)
                self.fx.transactions = self.tmp / ('transactions-interrupted-' + str(len(str(tx))))
                self.fx.transactions.mkdir(parents=True, exist_ok=True)
                (self.fx.transactions / 'usteer.json').write_text(json.dumps(tx))
                result = self._removal_blockers('usteer', state={'schema': 1, 'services': {
                    'usteer': {'mode': 'unknown'}}})
                self.assertFalse(result['can_apply'])
                self.assertTrue(any('operation did not finish' in b for b in result['blockers']), result['blockers'])

    def test_removal_guard_allows_finished_removed_transaction(self):
        for addon in ('adguard', 'usteer'):
            with self.subTest(addon=addon):
                self.fx.ownership_state.unlink(missing_ok=True)
                self.fx.transactions = self.tmp / ('transactions-removed-' + addon)
                self.fx.transactions.mkdir(parents=True, exist_ok=True)
                (self.fx.transactions / (addon + '.json')).write_text('{"action":"removed","retained_hash":"x"}')
                result = self._removal_blockers(addon)
                self.assertNotIn('operation did not finish', ' '.join(result['blockers']))

    def _removal_blockers(self, addon, state=None, transaction=False):
        self.fx.write_config()
        self.fx.install_adguard()
        self.fx.install_usteer()
        self.fx.apk_tool(packages={'easywrt-addon-adguard': True, 'easywrt-addon-usteer': True},
                         version={'easywrt-addon-adguard': '1.0.0-r1', 'easywrt-addon-usteer': '1.0.0-r1'})
        self.fx.df_tool()
        if state is not None:
            self.fx.ownership_state.write_text(json.dumps(state))
            self.fx.ownership_state.chmod(0o600)
        if transaction:
            self.fx.transactions.mkdir(parents=True, exist_ok=True)
            (self.fx.transactions / (addon + '.json')).write_text('{}')
        result = self.fx.run(self.exe, 'review', ids=[addon], operation='remove')
        return result

    def test_removal_guard_blocks_managed_connected_and_unfinished_transactions(self):
        for addon, label in (('adguard', 'AdGuard Home'), ('usteer', 'uSteer')):
            for mode in ('managed', 'connected'):
                with self.subTest(addon=addon, mode=mode):
                    self.fx.ownership_state.unlink(missing_ok=True)
                    self.fx.transactions = self.tmp / ('transactions-' + addon + '-' + mode)
                    if addon == 'adguard' and mode == 'connected':
                        self.fx.adguard_access.parent.mkdir(parents=True, exist_ok=True)
                        self.fx.adguard_access.write_text('{"user":"admin","password":"x"}\n')
                        self.fx.adguard_access.chmod(0o600)
                    result = self._removal_blockers(addon, state={'schema': 1, 'services': {addon: {'mode': mode}}})
                    self.fx.adguard_access.unlink(missing_ok=True)
                    self.assertFalse(result['can_apply'])
                    self.assertTrue(any('still manages the connection' in b for b in result['blockers']), result['blockers'])
                    self.assertIn(label, ' '.join(result['blockers']))
                    # No saved EasyWRT access or account lock is required for the ownership block.
                    self.assertFalse(self.fx.adguard_access.exists())
            with self.subTest(addon=addon, transaction=True):
                self.fx.ownership_state.unlink(missing_ok=True)
                self.fx.transactions = self.tmp / ('transactions-tx-' + addon)
                result = self._removal_blockers(addon, transaction=True)
                self.assertFalse(result['can_apply'])
                self.assertTrue(any('operation did not finish' in b for b in result['blockers']), result['blockers'])

    def test_removal_guard_fails_closed_on_unreadable_state_and_allows_released_ownership(self):
        for addon in ('adguard', 'usteer'):
            with self.subTest(addon=addon, unreadable=True):
                self.fx.ownership_state.unlink(missing_ok=True)
                self.fx.transactions = self.tmp / ('transactions-bad-' + addon)
                self.fx.ownership_state.write_text('not json')
                result = self._removal_blockers(addon)
                self.assertFalse(result['can_apply'])
                self.assertTrue(any('ownership state could not be checked' in b for b in result['blockers']), result['blockers'])
            with self.subTest(addon=addon, released=True):
                self.fx.transactions = self.tmp / ('transactions-ok-' + addon)
                result = self._removal_blockers(addon, state={'schema': 1, 'services': {addon: {'mode': 'unknown'}}})
                joined = ' '.join(result['blockers'])
                self.assertNotIn('still manages the connection', joined)
                self.assertNotIn('ownership state could not be checked', joined)
                self.assertNotIn('operation did not finish', joined)
                # With no catalog, review still reports the catalog reason, not an ownership guard.
                self.assertIn('Signed compatible release metadata', joined)


if __name__ == '__main__':
    unittest.main()
