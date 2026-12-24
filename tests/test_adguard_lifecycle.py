"""Host ucode fixtures for the ownership-aware AdGuard Home lifecycle."""
import json
import os
from pathlib import Path
import shlex
import shutil
import sys
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
BINS = [p for p in (ROOT / '.work/ctest25/ucode', ROOT / '.work/ctest/ucode') if p.is_file()]
LIFE = ROOT / 'overlay/usr/share/ucode/cortex/adguard_lifecycle.uc'
OWN = ROOT / 'overlay/usr/share/ucode/cortex/service_ownership.uc'
CONFIG = ('http:\n  address: 0.0.0.0:3081\nusers:\n  - name: admin\n'
          '    password: $2a$10$' + 'A' * 53 + '\ndns:\n  port: 53\n'
          '  upstream_dns:\n    - https://dns.example/dns-query\nfiltering:\n'
          '  protection_enabled: true\n  filtering_enabled: true\n  filters:\n'
          '    - enabled: true\n      url: https://filters.example/list.txt\n')


class Fixture:
    def __init__(self, tmp):
        self.tmp = tmp
        self.root = tmp / 'root'
        self.root.mkdir()
        self.events = self.root / 'events'
        self.pmc_log = self.root / 'pmc.log'
        self.helper_log = self.root / 'helper.log'
        self.dns_state = self.root / 'dns-state.json'
        self.packages = self.root / 'packages.json'
        self.packages.write_text('{}')
        self.dns_state.write_text(json.dumps({'owned': False, 'prior': 'dhcp', 'known': True}))
        self.cfg = self.root / 'etc/adguardhome/adguardhome.yaml'
        self.access_dir = self.root / 'etc/easywrt-protection'
        self.access = self.access_dir / 'access.json'
        self.init = self.root / 'etc/init.d/adguardhome'
        self.bin = self.root / 'usr/bin/AdGuardHome'
        self.helper = self.root / 'usr/libexec/easywrt-adguard-account'
        self.pmc = self.root / 'usr/libexec/package-manager-call'
        self.lock = self.root / 'var/lock/easywrt-adguard.lock'
        self.df = self.root / 'bin/df'
        self.feed = self.root / 'etc/apk/repositories'
        self.feed.parent.mkdir(parents=True, exist_ok=True)
        self.feed.write_text('https://downloads.openwrt.org/releases/25.12.6/packages/x86_64/base\n')
        self.offline = self.root / 'etc/easywrt/offline'
        for d in (self.cfg.parent, self.root / 'etc/init.d', self.root / 'usr/bin',
                  self.root / 'usr/libexec', self.root / 'var/lock', self.root / 'bin',
                  self.root / 'etc/easywrt', self.root / 'rc.d'):
            d.mkdir(parents=True, exist_ok=True)
        self.df.write_text('#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\n'
                           'echo "overlay 1000000 100000 900000 10% /"\n')
        self.df.chmod(0o755)
        self.write_helper()
        self.write_pmc()
        self.chown = self.root / 'chown'
        self.chown.write_text('#!/bin/sh\nexit 0\n')
        self.chown.chmod(0o755)
        self.own_fail = self.root / 'own-fail.json'
        self.moddir = tmp / 'mod'
        (self.moddir / 'cortex').mkdir(parents=True)

    def write_init(self):
        body = f'''#!/bin/sh
echo "$1" >> {str(self.events)!r}
case "$1" in
  running)
    if [ -f {str(self.root / 'stop-pending')!r} ]; then
      n=$(cat {str(self.root / 'stop-pending')!r})
      if [ "$n" -le 0 ]; then rm -f {str(self.root / 'stop-pending')!r} {str(self.root / 'running')!r}; else echo $((n-1)) > {str(self.root / 'stop-pending')!r}; fi
    fi
    test -f {str(self.root / 'running')!r};;
  start) touch {str(self.root / 'running')!r};;
  stop) if [ -f {str(self.root / 'stop-delay')!r} ]; then cp {str(self.root / 'stop-delay')!r} {str(self.root / 'stop-pending')!r}; else rm -f {str(self.root / 'running')!r}; fi;;
  enable) if [ -f {str(self.root / 'enable-fail')!r} ]; then exit 1; fi; touch {str(self.root / 'rc.d/S90adguardhome')!r};;
  disable) rm -f {str(self.root / 'rc.d/S90adguardhome')!r};;
esac
'''
        self.init.write_text(body)
        self.init.chmod(0o755)

    def write_helper(self):
        body = f'''#!/bin/sh
echo "$1" >> {str(self.helper_log)!r}
echo "helper $1" >> {str(self.events)!r}
if [ -f {str(self.root / 'helper-fail')!r} ]; then exit 1; fi
case "$1" in
  create)
    if [ "$2" = "--bootstrap" ] && [ -f {str(self.root / 'running')!r} ]; then exit 1; fi
    if [ "$2" != "--bootstrap" ] && ! grep -q '^  - name:' {str(self.cfg)!r}; then exit 1; fi
    mkdir -p {str(self.access_dir)!r} && chmod 700 {str(self.access_dir)!r}
    printf '{{"user":"easywrt_0123456789abcdef0123456789abcdef","password":"private","managed":true,"host":"127.0.0.1","port":3081}}\\n' > {str(self.access)!r}
    chmod 600 {str(self.access)!r}
    {shlex.quote(sys.executable)} -c 'import sys; p=sys.argv[1]; s=open(p).read(); n=chr(10); s=s.replace("users:"+n, "users:"+n+"  - name: easywrt_0123456789abcdef0123456789abcdef"+n+"    password: $2a$10$"+"B"*53+n, 1) if "easywrt_" not in s else s; open(p,"w").write(s)' {str(self.cfg)!r}
    echo ok;;
  remove)
    test -f {str(self.access)!r} || exit 1
    rm -f {str(self.access)!r}
    {shlex.quote(sys.executable)} -c 'import re,sys; p=sys.argv[1]; s=open(p).read(); s=re.sub(r"^  - name: easywrt_[0-9a-f]+\\n    password: .*\\n", "", s, flags=re.M); open(p,"w").write(s)' {str(self.cfg)!r}
    echo ok;;
  *) exit 1;;
esac
'''
        self.helper.write_text(body)
        self.helper.chmod(0o755)

    def write_pmc(self):
        body = f'''#!/bin/sh
echo "$*" >> {str(self.pmc_log)!r}
[ "$1" = install ] || [ "$1" = remove ] || exit 2
if [ -f {str(self.root / 'pmc-fail')!r} ]; then exit 1; fi
case "$1" in
  install)
    mkdir -p {str(self.cfg.parent)!r}
    touch {str(self.bin)!r} && chmod 755 {str(self.bin)!r}
    cp {str(self.tmp / 'init-template')!r} {str(self.init)!r} && chmod 755 {str(self.init)!r}
    echo '{{"code":0}}';;
  remove)
    rm -f {str(self.bin)!r} {str(self.init)!r}
    echo '{{"code":0}}';;
esac
'''
        self.pmc.write_text(body)
        self.pmc.chmod(0o755)
        # The install stub restores a simple init script.
        tpl = self.tmp / 'init-template'
        tpl.write_text(f'''#!/bin/sh
echo "$1" >> {str(self.events)!r}
case "$1" in
  running)
    if [ -f {str(self.root / 'stop-pending')!r} ]; then
      n=$(cat {str(self.root / 'stop-pending')!r})
      if [ "$n" -le 0 ]; then rm -f {str(self.root / 'stop-pending')!r} {str(self.root / 'running')!r}; else echo $((n-1)) > {str(self.root / 'stop-pending')!r}; fi
    fi
    test -f {str(self.root / 'running')!r};;
  start) touch {str(self.root / 'running')!r};;
  stop) if [ -f {str(self.root / 'stop-delay')!r} ]; then cp {str(self.root / 'stop-delay')!r} {str(self.root / 'stop-pending')!r}; else rm -f {str(self.root / 'running')!r}; fi;;
  enable) if [ -f {str(self.root / 'enable-fail')!r} ]; then exit 1; fi; touch {str(self.root / 'rc.d/S90adguardhome')!r};;
  disable) rm -f {str(self.root / 'rc.d/S90adguardhome')!r};;
esac
''')
        tpl.chmod(0o755)

    def install_existing(self, config=CONFIG, running=True):
        self.cfg.write_text(config)
        self.bin.write_text('#!/bin/sh\n')
        self.bin.chmod(0o755)
        self.write_init()
        if running:
            (self.root / 'running').touch()
        (self.root / 'rc.d/S90adguardhome').touch()

    def saved(self, managed=True):
        self.access_dir.mkdir(parents=True, exist_ok=True)
        self.access_dir.chmod(0o700)
        self.access.write_text(json.dumps({'user': 'easywrt_0123456789abcdef0123456789abcdef',
                                           'password': 'private', 'managed': managed,
                                           'host': '127.0.0.1', 'port': 3081}))
        self.access.chmod(0o600)

    def set_dns(self, **state):
        current = json.loads(self.dns_state.read_text())
        current.update(state)
        self.dns_state.write_text(json.dumps(current))

    def dns(self):
        return json.loads(self.dns_state.read_text())

    def ownership_path(self):
        return self.root / 'etc/easywrt/service-ownership.json'

    def seed_ownership(self, **entry):
        path = self.ownership_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({'schema': 1, 'services': {'adguard': entry, 'usteer': {}}}))
        path.chmod(0o600)

    def ownership_entry(self):
        return json.loads(self.ownership_path().read_text())['services']['adguard']

    def replace_paths(self, src):
        src = src.replace('dir.uid != 0', f'dir.uid != {os.getuid()}').replace('st.uid != 0', f'st.uid != {os.getuid()}')
        pairs = [
            ("'/etc/adguardhome/adguardhome.yaml'", "'" + str(self.cfg) + "'"),
            ("'/etc/adguardhome/'", "'" + str(self.cfg.parent) + "/'"),
            ("'/etc/adguardhome'", "'" + str(self.cfg.parent) + "'"),
            ("'/etc/init.d/adguardhome'", "'" + str(self.init) + "'"),
            ("'/usr/bin/AdGuardHome'", "'" + str(self.bin) + "'"),
            ("'/etc/easywrt-protection/access.json'", "'" + str(self.access) + "'"),
            ("'/etc/easywrt-protection/'", "'" + str(self.access_dir) + "/'"),
            ("'/etc/easywrt-protection'", "'" + str(self.access_dir) + "'"),
            ("'/usr/libexec/easywrt-adguard-account'", "'" + str(self.helper) + "'"),
            ("'/usr/libexec/package-manager-call'", "'" + str(self.pmc) + "'"),
            ("'/usr/bin/apk'", "'" + str(self.root / 'missing-apk') + "'"),
            ("'/bin/opkg'", "'" + str(self.root / 'missing-opkg') + "'"),
            ("'/bin/df'", "'" + str(self.df) + "'"),
            ("'/etc/apk/repositories'", "'" + str(self.feed) + "'"),
            ("'/etc/opkg/distfeeds.conf'", "'" + str(self.root / 'etc/opkg/distfeeds.conf') + "'"),
            ("'/etc/easywrt/offline'", "'" + str(self.offline) + "'"),
            ("'/var/lock/easywrt-adguard.lock'", "'" + str(self.lock) + "'"),
            ("/etc/rc.d/", str(self.root / 'rc.d') + '/'),
            ("'/etc/easywrt/service-ownership.json'", "'" + str(self.root / 'etc/easywrt/service-ownership.json') + "'"),
            ("'/etc/easywrt/backups'", "'" + str(self.root / 'etc/easywrt/backups') + "'"),
            ("'/etc/easywrt/transactions'", "'" + str(self.root / 'etc/easywrt/transactions') + "'"),
            ("'/etc/config/'", "'" + str(self.root / 'etc/config') + "/'"),
            ("'/etc/adguardhome/'", "'" + str(self.cfg.parent) + "/'"),
            ("'/etc/easywrt-protection/'", "'" + str(self.access_dir) + "/'"),
        ]
        for old, new in pairs:
            src = src.replace(old, new)
        return src

    def prepare(self):
        life = self.replace_paths(LIFE.read_text())
        (self.moddir / 'cortex/adguard_lifecycle.uc').write_text(life)
        own = self.replace_paths(OWN.read_text())
        fail_path = json.dumps(str(self.own_fail))
        hook = """export function set_service(name, entry) {
	let __st = fs.lstat(__FAIL_PATH__);
	if (__st) {
		let __rule = null;
		try { __rule = json(fs.readfile(__FAIL_PATH__, 4096) ?? '{}'); } catch (e) { __rule = null; }
		if (type(__rule) == 'object') {
			let __hit = true;
			for (let __k in keys(__rule)) {
				if (__k == 'mode' || __k == 'origin') {
					if ((entry?.[__k] ?? null) != __rule[__k]) __hit = false;
				} else if (__k == 'account_owned' || __k == 'config_owned' || __k == 'dns_owned') {
					if ((entry?.[__k] === true) != __rule[__k]) __hit = false;
				}
			}
			if (__hit) return { ok: false, error: 'write' };
		}
	}""".replace('__FAIL_PATH__', fail_path)
        own = own.replace('export function set_service(name, entry) {', hook, 1)
        (self.moddir / 'cortex/service_ownership.uc').write_text(own)
        dns = f'''import * as fs from 'fs';
const PATH = {str(self.dns_state)!r};
const CONFIG = {str(self.cfg)!r};
function read() {{ try {{ return json(fs.readfile(PATH, 65536)); }} catch (e) {{ return {{}}; }} }}
function save(d) {{ fs.writefile(PATH, sprintf('%J', d)); }}
function config_port() {{
  let text = fs.readfile(CONFIG, 524288) || '';
  let m = match(text, /port:[ \t]*([0-9]+)/);
  return m ? int(m[1], 10) : 3053;
}}
export function detect() {{ return read(); }}
export function plan_enable() {{
  let d = read();
  let blockers = d.plan_blockers || [];
  return {{ ok: !blockers.length, will_change: true, steps: ['route DNS'], blockers: blockers, reason: blockers[0] || null }};
}}
export function capture_and_apply() {{
  let d = read();
  let call = (d.capture_calls || 0) + 1;
  d.capture_calls = call; save(d);
  if (d.fail_capture_call == call) return {{ ok: false, error: 'verify', rolled_back: true, verification: {{ ok: false, detail: 'forwarding' }} }};
  if (d.fail_enable) return {{ ok: false, error: 'dns_failed' }};
  if (d.fail_enable_rollback) return {{ ok: false, error: 'write', rolled_back: false }};
  if (d.fail_enable_rolled_back) return {{ ok: false, error: 'verify', rolled_back: true }};
  let port = config_port();
  if (!d.owned) d.backup_id = d.backup_id || 'wan-backup';
  d.owned = true; d.current = 'adguard'; d.managed_port = port;
  d.capture_ports = d.capture_ports || []; push(d.capture_ports, port);
  d.applies = (d.applies || 0) + 1; save(d);
  return {{ ok: true }};
}}
export function verify() {{
  let d = read();
  if (d.verify_result) return d.verify_result;
  return d.verify === false ? {{ ok: false, error: 'verify' }} : {{ ok: true }};
}}
export function verify_resolution() {{
  let d = read();
  if (d.resolution_result) return d.resolution_result;
  if (d.verify_result) return d.verify_result;
  return d.verify === false ? {{ ok: false, error: 'verify' }} : {{ ok: true, local_resolution: true, lan_resolution: true }};
}}
export function plan_restore() {{
  let d = read();
  return {{ ok: true, known: d.known !== false, will_change: !!d.owned, blockers: [] }};
}}
export function restore_prior() {{
  let d = read();
  if (d.fail_restore) return {{ ok: false, error: 'restore', partial: d.restore_partial === true, recovery: d.restore_recovery || null }};
  d.owned = false; d.current = d.prior || 'dhcp'; d.managed_port = null; d.backup_id = null; save(d);
  let out = {{ ok: true }};
  for (let k in keys(d.restore_result || {{}})) out[k] = d.restore_result[k];
  return out;
}}
'''
        (self.moddir / 'cortex/dns_lifecycle.uc').write_text(dns)

    def call(self, method, *args):
        self.prepare()
        script = ('import * as life from "cortex.adguard_lifecycle";\n'
                  f'print(sprintf("%J", life.{method}({", ".join(json.dumps(a) for a in args)})));\n')
        exe = BINS[0]
        cmd = [str(exe), '-L', str(exe.parent), '-L', str(self.moddir), '-e', script]
        env = os.environ.copy()
        env['PATH'] = str(self.root) + ':' + env.get('PATH', '')
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=15, env=env)
        if result.returncode != 0:
            raise AssertionError(f'ucode failed: {result.stderr}\n{result.stdout}')
        return json.loads(result.stdout)

    def detect(self):
        return self.call('detect')

    def review(self, action, choice=None, options=None):
        return self.call('review', action, choice, options or {})

    def apply(self, action, choice=None, **options):
        return self.call('apply', action, choice, options)

    def pmc_calls(self):
        return self.pmc_log.read_text().splitlines() if self.pmc_log.exists() else []

    def helper_calls(self):
        return self.helper_log.read_text().splitlines() if self.helper_log.exists() else []


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class AdguardLifecycleTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.fx = Fixture(self.tmp)

    def tearDown(self):
        for p in [self.fx.cfg.parent, self.fx.access_dir]:
            try:
                p.chmod(0o755)
            except OSError:
                pass
        self.folder.cleanup()

    def test_new_install_is_managed_by_default_with_local_listener(self):
        det = self.fx.detect()
        self.assertEqual(det['ownership']['mode'], 'none')
        self.assertFalse(det['installed'])
        r = self.fx.review('install', None, {})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['action'], 'install')
        self.assertTrue(r['requires_confirm'])
        self.assertEqual(r['ownership']['mode'], 'none')
        applied = self.fx.apply('install', None, confirm=True)
        self.assertTrue(applied['ok'], applied)
        self.assertEqual(applied['ownership']['mode'], 'managed')
        self.assertEqual(applied['ownership']['origin'], 'new')
        self.assertTrue(self.fx.cfg.exists())
        text = self.fx.cfg.read_text()
        self.assertIn('127.0.0.1:3081', text)
        self.assertIn('  port: 3053', text)
        self.assertNotIn('port: 53', text)
        self.assertNotIn('0.0.0.0', text)
        self.assertIn('user_rules:', text)
        self.assertIn('||ads.doubleclick.net^', text)
        self.assertTrue(self.fx.access.exists())
        self.assertEqual(self.fx.helper_calls(), ['create'])
        self.assertEqual(len(self.fx.pmc_calls()), 1)
        self.assertIn('install adguardhome ucode-mod-socket python3-light python3-bcrypt coreutils-stat curl', self.fx.pmc_calls()[0])
        self.assertTrue(self.fx.dns()['owned'])
        self.assertFalse(self.fx.lock.exists())
        det = self.fx.detect()
        self.assertTrue(det['ready'])
        self.assertFalse(det['setup'])
        self.assertEqual(det['listener']['host'], '127.0.0.1')
        self.assertNotIn('private', json.dumps(applied))

    def test_existing_service_requires_explicit_import_or_connect(self):
        self.fx.install_existing()
        self.fx.saved(managed=False)
        det = self.fx.detect()
        self.assertEqual(det['ownership']['mode'], 'external')
        self.assertTrue(det['detected']['saved_account'])
        self.assertTrue(self.fx.review('install', None, {})['blockers'])
        self.assertFalse(self.fx.apply('install', None, confirm=True)['ok'])
        self.assertEqual(self.fx.pmc_calls(), [])
        self.assertEqual(self.fx.helper_calls(), [])
        self.assertFalse(self.fx.dns()['owned'])
        before = self.fx.cfg.read_text()
        con = self.fx.apply('connect', 'connect', confirm=True)
        self.assertTrue(con['ok'], con)
        self.assertEqual(con['ownership'], {'mode': 'connected', 'origin': 'existing'})
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertEqual(self.fx.pmc_calls(), [])
        self.assertEqual(self.fx.helper_calls(), [])
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertTrue(imp['ok'], imp)
        self.assertEqual(imp['ownership'], {'mode': 'managed', 'origin': 'import'})
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertEqual(self.fx.pmc_calls(), [])
        self.assertEqual(self.fx.helper_calls(), [])
        self.assertFalse(self.fx.dns()['owned'])
        self.assertFalse(self.fx.apply('purge', None, confirm=True, confirm_purge=True)['ok'])
        blocked_connect = self.fx.apply('connect', 'connect', confirm=True)
        self.assertFalse(blocked_connect['ok'])
        self.assertEqual(blocked_connect['error'], 'blocked')
        self.assertEqual(self.fx.detect()['ownership'], {'mode': 'managed', 'origin': 'import'})

    def test_saved_easywrt_account_is_not_service_ownership(self):
        self.fx.saved(managed=True)
        det = self.fx.detect()
        self.assertTrue(det['account']['saved'])
        self.assertTrue(det['account']['managed'])
        self.assertNotEqual(det['ownership']['mode'], 'managed')
        self.assertEqual(det['ownership']['mode'], 'none')

    def test_r21_upgrade_existing_external_is_never_auto_adopted(self):
        self.fx.install_existing()
        self.fx.saved(managed=True)
        det = self.fx.detect()
        self.assertEqual(det['ownership']['mode'], 'external')
        self.assertIsNone(det['ownership']['origin'])
        r = self.fx.review('install', None, {})
        self.assertFalse(r['ok'])
        self.assertIn('Import and manage', r['reason'])
        blocked = self.fx.apply('remove', None, confirm=True)
        self.assertFalse(blocked['ok'])
        self.assertEqual(blocked['error'], 'blocked')
        self.assertTrue(self.fx.cfg.exists())
        self.assertEqual(self.fx.pmc_calls(), [])

    def test_setup_localizes_public_listener_and_preserves_upstream(self):
        self.fx.install_existing()
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertTrue(imp['ok'], imp)
        r = self.fx.review('setup', None, {})
        self.assertTrue(r['ok'], r)
        self.assertTrue(any('public' in w for w in r['warnings']))
        applied = self.fx.apply('setup', None, confirm=True)
        self.assertTrue(applied['ok'], applied)
        text = self.fx.cfg.read_text()
        self.assertIn('127.0.0.1:3081', text)
        self.assertNotIn('0.0.0.0', text)
        self.assertIn('https://dns.example/dns-query', text)
        self.assertIn('filters.example', text)
        self.assertEqual(self.fx.helper_calls(), ['create'])
        events = self.fx.events.read_text().splitlines()
        self.assertIn('reload', events)
        self.assertLess(events.index('reload'), events.index('helper create'))
        self.assertTrue(self.fx.dns()['owned'])
        self.assertFalse(self.fx.detect()['setup'])

    def test_setup_bootstraps_userless_imported_managed_config(self):
        cfg = CONFIG.replace('  - name: admin\n    password: $2a$10$' + 'A' * 53 + '\n', '')
        self.fx.install_existing(config=cfg, running=True)
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        review = self.fx.review('setup', None, {})
        self.assertTrue(review['ok'], review)
        applied = self.fx.apply('setup', None, confirm=True)
        self.assertTrue(applied['ok'], applied)
        events = self.fx.events.read_text().splitlines()
        self.assertLess(events.index('stop'), events.index('helper create'))
        self.assertLess(events.index('helper create'), events.index('start'))
        self.assertIn('easywrt_', self.fx.cfg.read_text())
        self.assertIn('https://dns.example/dns-query', self.fx.cfg.read_text())
        self.assertFalse(self.fx.detect()['setup'])

    def test_managed_disconnect_is_blocked_and_remove_preserves_service(self):
        self.tearDown()
        for missing in (False, True):
            with self.subTest(missing=missing):
                self.setUp()
                self.fx.install_existing(running=False)
                self.fx.saved(managed=True)
                self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
                before = self.fx.cfg.read_text()
                review = self.fx.review('disconnect', None, {})
                self.assertFalse(review['ok'])
                self.assertIn('Remove', review['reason'])
                blocked = self.fx.apply('disconnect', None, confirm=True)
                self.assertFalse(blocked['ok'])
                self.assertEqual(blocked['error'], 'blocked')
                self.assertTrue(self.fx.access.exists())
                self.assertEqual(self.fx.helper_calls(), [])
                self.assertEqual(self.fx.cfg.read_text(), before)
                self.assertEqual(self.fx.detect()['ownership']['mode'], 'managed')
                if missing:
                    self.fx.init.unlink()
                    self.fx.bin.unlink()
                res = self.fx.apply('remove', None, confirm=True)
                self.assertTrue(res['ok'], res)
                self.assertFalse(self.fx.access.exists())
                self.assertEqual(self.fx.helper_calls(), ['remove'])
                self.assertFalse(self.fx.lock.exists())
                self.assertTrue(self.fx.cfg.exists())
                self.assertEqual(self.fx.cfg.read_text(), before)
                self.assertEqual(res['ownership']['mode'], 'external')
                self.tearDown()

    def test_disconnect_connect_only_forgets_saved_login_and_preserves_external(self):
        self.fx.install_existing()
        self.fx.saved(managed=False)
        self.assertTrue(self.fx.apply('connect', 'connect', confirm=True)['ok'])
        before = self.fx.cfg.read_text()
        res = self.fx.apply('disconnect', None, confirm=True)
        self.assertTrue(res['ok'], res)
        self.assertFalse(self.fx.access.exists())
        self.assertEqual(self.fx.helper_calls(), [])
        self.assertEqual(self.fx.cfg.read_text(), before)

    def test_existing_ownership_fields_survive_import_connect_and_setup(self):
        self.fx.install_existing()
        self.fx.saved(managed=True)
        self.fx.seed_ownership(mode='managed', origin='new', account_owned=True,
                               config_owned=True, dns_owned=True)
        con = self.fx.apply('connect', 'connect', confirm=True)
        self.assertFalse(con['ok'])
        self.assertEqual(con['error'], 'blocked')
        entry = self.fx.ownership_entry()
        self.assertEqual(entry['mode'], 'managed')
        self.assertEqual(entry['origin'], 'new')
        self.assertTrue(entry['dns_owned'])
        self.assertTrue(entry['account_owned'])
        self.assertTrue(entry['config_owned'])
        self.fx.seed_ownership(mode='external', origin=None, account_owned=False,
                               config_owned=False, dns_owned=True)
        con2 = self.fx.apply('connect', 'connect', confirm=True)
        self.assertTrue(con2['ok'], con2)
        entry = self.fx.ownership_entry()
        self.assertEqual(entry['mode'], 'connected')
        self.assertEqual(entry['origin'], 'existing')
        self.assertTrue(entry['dns_owned'])
        self.assertFalse(entry['account_owned'])
        self.assertFalse(entry['config_owned'])
        self.fx.seed_ownership(mode='external', origin=None, account_owned=False,
                               config_owned=False, dns_owned=True)
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertTrue(imp['ok'], imp)
        entry = self.fx.ownership_entry()
        self.assertEqual(entry['mode'], 'managed')
        self.assertEqual(entry['origin'], 'import')
        self.assertTrue(entry['dns_owned'])
        self.assertTrue(entry['config_owned'])
        self.assertFalse(entry['account_owned'])

    def test_dns_verify_failure_rolls_back_dns_and_install(self):
        self.fx.set_dns(verify=False)
        res = self.fx.apply('install', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns_verify')
        self.assertFalse(self.fx.cfg.exists())
        self.assertFalse(self.fx.bin.exists())
        self.assertFalse(self.fx.dns()['owned'])
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'none')

    def test_remove_fallback_accepts_resolution_only_verification(self):
        self.fx.install_existing()
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        self.fx.set_dns(restore_result={'restored': False, 'verified': True, 'preserved_external': True})
        self.fx.set_dns(verify_result={'ok': False, 'local_resolution': True, 'lan_resolution': True,
                                       'filtering': False, 'detail': 'filtering'})
        res = self.fx.apply('remove', None, confirm=True, fallback=True)
        self.assertTrue(res['ok'], res)
        self.assertFalse(self.fx.dns()['owned'])
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'external')

        self.fx.install_existing()
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        self.fx.set_dns(restore_result={'restored': False, 'verified': True, 'preserved_external': True})
        self.fx.set_dns(verify_result={'ok': False, 'local_resolution': False, 'lan_resolution': True,
                                       'filtering': False, 'detail': 'local'})
        bad = self.fx.apply('remove', None, confirm=True, fallback=True)
        self.assertFalse(bad['ok'])
        self.assertEqual(bad['error'], 'dns_verify')
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'managed')

    def test_remove_normal_restore_accepts_resolution_only_verification(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.fx.set_dns(verify_result={'ok': False, 'local_resolution': True, 'lan_resolution': True,
                                       'filtering': False, 'detail': 'filtering'})
        res = self.fx.apply('remove', None, confirm=True)
        self.assertTrue(res['ok'], res)
        self.assertFalse(self.fx.dns()['owned'])
        self.assertEqual(self.fx.pmc_calls()[-1], 'remove adguardhome')
        self.assertNotEqual(self.fx.detect()['ownership']['mode'], 'managed')

    def test_remove_snapshot_failure_aborts_before_changes(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        backups = self.fx.root / 'etc/easywrt/backups'
        if backups.exists():
            shutil.rmtree(backups)
        backups.write_text('not a directory')
        before = self.fx.cfg.read_text()
        res = self.fx.apply('remove', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'snapshot')
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertTrue(self.fx.access.exists())
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'managed')
        self.assertTrue(self.fx.dns()['owned'])
        self.assertEqual(self.fx.pmc_calls(), ['install adguardhome ucode-mod-socket python3-light python3-bcrypt coreutils-stat curl'])

    def test_restore_reloads_running_service_and_restores_config(self):
        self.fx.install_existing()
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertTrue(imp['ok'], imp)
        snap = imp['result']['snapshot']
        self.fx.cfg.write_text(CONFIG.replace('0.0.0.0', '127.0.0.1'))
        self.fx.events.write_text('')
        res = self.fx.apply('restore', None, snapshot=snap, confirm=True)
        self.assertTrue(res['ok'], res)
        self.assertEqual(self.fx.cfg.read_text(), CONFIG)
        self.assertIn('reload', self.fx.events.read_text().splitlines())

    def test_restore_blocked_for_external_service(self):
        self.fx.install_existing()
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertTrue(imp['ok'], imp)
        snap = imp['result']['snapshot']
        removed = self.fx.apply('remove', None, confirm=True)
        self.assertTrue(removed['ok'], removed)
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'external')
        before = self.fx.cfg.read_text()
        review = self.fx.review('restore', None, {'snapshot': snap})
        self.assertFalse(review['ok'])
        res = self.fx.apply('restore', None, snapshot=snap, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(self.fx.cfg.read_text(), before)

    def test_dns_enable_failure_rolls_back_new_install(self):
        self.fx.set_dns(fail_enable=True)
        res = self.fx.apply('install', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns_enable')
        self.assertFalse(res['partial'])
        self.assertFalse(self.fx.cfg.exists())
        self.assertFalse(self.fx.access.exists())
        self.assertFalse(self.fx.bin.exists())
        self.assertFalse(self.fx.init.exists())
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'none')
        self.assertFalse(self.fx.dns()['owned'])
        self.assertFalse(self.fx.lock.exists())

    def test_removal_retains_settings_and_history_until_explicit_purge(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.assertTrue(self.fx.cfg.exists())
        removed = self.fx.apply('remove', None, confirm=True)
        self.assertTrue(removed['ok'], removed)
        self.assertTrue(removed['result']['retained'])
        self.assertTrue(self.fx.cfg.exists())
        self.assertFalse(self.fx.access.exists())
        self.assertFalse(self.fx.dns()['owned'])
        self.assertNotEqual(removed['ownership']['mode'], 'managed')
        self.assertEqual(self.fx.pmc_calls()[-1], 'remove adguardhome')
        self.assertFalse(self.fx.bin.exists())

        shutil.rmtree(self.fx.cfg.parent)
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.assertFalse(self.fx.apply('purge', None, confirm=True)['ok'])
        self.assertTrue(self.fx.cfg.exists())
        purged = self.fx.apply('purge', None, confirm=True, confirm_purge=True)
        self.assertTrue(purged['ok'], purged)
        self.assertFalse(self.fx.cfg.parent.exists())

    def test_import_without_known_prior_dns_blocks_remove_until_verified_fallback(self):
        self.fx.install_existing()
        self.fx.set_dns(known=False, verify=False)
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        r = self.fx.review('remove', None, {})
        self.assertFalse(r['ok'])
        self.assertIn('fallback resolver', r['reason'])
        self.fx.set_dns(verify=True)
        r = self.fx.review('remove', None, {})
        self.assertTrue(r['ok'], r)
        res = self.fx.apply('remove', None, confirm=True)
        self.assertTrue(res['ok'], res)

    def test_import_remove_preserves_existing_service_and_package(self):
        self.fx.install_existing()
        self.fx.saved(managed=True)
        before = self.fx.cfg.read_text()
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        res = self.fx.apply('remove', None, confirm=True)
        self.assertTrue(res['ok'], res)
        self.assertTrue(res['result']['service_preserved'])
        self.assertTrue(self.fx.cfg.exists())
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertFalse(self.fx.access.exists())
        self.assertEqual(self.fx.helper_calls(), ['remove'])
        self.assertEqual(self.fx.pmc_calls(), [])
        self.assertTrue((self.fx.root / 'running').exists())
        self.assertTrue((self.fx.root / 'rc.d/S90adguardhome').exists())
        self.assertTrue(self.fx.bin.exists())
        self.assertTrue(self.fx.init.exists())
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'external')

        self.fx.saved(managed=False)
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        res2 = self.fx.apply('remove', None, confirm=True)
        self.assertTrue(res2['ok'], res2)
        self.assertFalse(self.fx.access.exists())
        self.assertEqual(self.fx.helper_calls(), ['remove'])
        self.assertEqual(self.fx.pmc_calls(), [])
        self.assertTrue((self.fx.root / 'running').exists())

    def test_imported_managed_disconnect_blocked_and_remove_forgets_login(self):
        self.fx.install_existing()
        self.fx.saved(managed=False)
        before = self.fx.cfg.read_text()
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        review = self.fx.review('disconnect', None, {})
        self.assertFalse(review['ok'])
        self.assertIn('Remove', review['reason'])
        blocked = self.fx.apply('disconnect', None, confirm=True)
        self.assertFalse(blocked['ok'])
        self.assertTrue(self.fx.access.exists())
        self.assertTrue((self.fx.root / 'running').exists())
        res = self.fx.apply('remove', None, confirm=True)
        self.assertTrue(res['ok'], res)
        self.assertFalse(self.fx.access.exists())
        self.assertEqual(self.fx.helper_calls(), [])
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertTrue((self.fx.root / 'running').exists())
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'external')

    def test_disconnect_blocked_when_removing_account_leaves_dns_on_adguard(self):
        self.fx.install_existing()
        self.fx.saved(managed=True)
        self.fx.seed_ownership(mode='connected', origin='existing', dns_owned=False)
        self.fx.set_dns(servers=['127.0.0.1#53'])
        review = self.fx.review('disconnect', None, {})
        self.assertFalse(review['ok'])
        blocked = self.fx.apply('disconnect', None, confirm=True)
        self.assertFalse(blocked['ok'])
        self.assertTrue(self.fx.access.exists())
        self.assertEqual(self.fx.cfg.read_text(), CONFIG)

    def test_remove_aborts_and_restarts_service_when_dns_fails_after_stop(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.fx.set_dns(resolution_result={'ok': False, 'local_resolution': False,
                                           'lan_resolution': True})
        res = self.fx.apply('remove', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns_verify')
        self.assertTrue((self.fx.root / 'running').exists())
        self.assertTrue(self.fx.bin.exists())
        self.assertTrue(self.fx.init.exists())
        self.assertTrue(self.fx.cfg.exists())
        self.assertTrue(self.fx.access.exists())
        self.assertEqual(self.fx.pmc_calls(), [
            'install adguardhome ucode-mod-socket python3-light python3-bcrypt coreutils-stat curl'])
        self.assertEqual(self.fx.helper_calls(), ['create'])
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'managed')
        actions = [s['action'] for s in res['steps']]
        self.assertIn('verify_dns_after_stop', actions)
        self.assertIn('restart_service', actions)
        events = self.fx.events.read_text().splitlines()
        self.assertIn('stop', events)
        self.assertIn('start', events)

    def test_stale_lifecycle_lock_recovers_and_live_lock_is_kept(self):
        self.fx.lock.mkdir(parents=True)
        old = time.time() - 60
        os.utime(self.fx.lock, (old, old))
        res = self.fx.apply('install', None, confirm=True)
        self.assertTrue(res['ok'], res)
        self.assertFalse(self.fx.lock.exists())

        self.fx.lock.mkdir(parents=True)
        (self.fx.lock / 'owner').write_text('adguard:999999:1')
        res2 = self.fx.apply('setup', None, confirm=True)
        self.assertTrue(res2['ok'], res2)
        self.assertFalse(self.fx.lock.exists())

        self.fx.lock.mkdir(parents=True)
        live = f'adguard:{os.getpid()}:1'
        (self.fx.lock / 'owner').write_text(live)
        busy = self.fx.apply('setup', None, confirm=True)
        self.assertFalse(busy['ok'])
        self.assertEqual(busy['error'], 'busy')
        self.assertTrue(self.fx.lock.exists())
        self.assertEqual((self.fx.lock / 'owner').read_text(), live)

    def test_no_arbitrary_package_url_or_path_inputs(self):
        for action in ('bogus', 'install'):
            r = self.fx.review(action, 'bogus-choice', {'package': 'evil', 'url': 'http://evil', 'path': '/etc/passwd'})
            self.assertFalse(r['ok'])
        applied = self.fx.apply('install', None, confirm=True,
                                package='evil-package', url='http://evil.example/pkg.apk', path='/etc/shadow')
        self.assertTrue(applied['ok'], applied)
        self.assertEqual(self.fx.pmc_calls(), [
            'install adguardhome ucode-mod-socket python3-light python3-bcrypt coreutils-stat curl'])
        self.assertNotIn('evil', json.dumps(applied))
        self.assertNotIn('/etc/shadow', json.dumps(applied))


    def test_fresh_install_provisions_account_before_start_and_refuses_symlink_dir(self):
        self.fx.install_existing()
        self.fx.cfg.unlink()
        self.fx.bin.unlink()
        self.fx.init.unlink()
        shutil.rmtree(self.fx.cfg.parent)
        outside = self.tmp / 'outside-adguard'
        outside.mkdir()
        self.fx.cfg.parent.symlink_to(outside, target_is_directory=True)
        res = self.fx.apply('install', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'config')
        self.assertFalse((outside / 'adguardhome.yaml').exists())
        self.assertFalse(self.fx.cfg.parent.is_dir())
        self.assertFalse(self.fx.bin.exists())

    def test_fresh_install_uses_bootstrap_account_before_service_start(self):
        self.fx.write_helper()
        applied = self.fx.apply('install', None, confirm=True)
        self.assertTrue(applied['ok'], applied)
        events = self.fx.events.read_text().splitlines()
        helper_index = events.index('helper create')
        start_index = events.index('start')
        self.assertLess(helper_index, start_index)
        self.assertIn('127.0.0.1:3081', self.fx.cfg.read_text())
        self.assertNotIn('0.0.0.0', self.fx.cfg.read_text())

    def test_install_ownership_write_failure_rolls_back(self):
        self.fx.own_fail.write_text(json.dumps({'mode': 'managed', 'origin': 'new'}))
        res = self.fx.apply('install', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'ownership')
        self.assertFalse(res['partial'])
        self.assertFalse(self.fx.cfg.exists())
        self.assertFalse(self.fx.access.exists())
        self.assertFalse(self.fx.bin.exists())
        self.assertFalse(self.fx.init.exists())
        self.assertFalse(self.fx.dns()['owned'])
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'none')
        self.assertFalse(self.fx.lock.exists())
        self.assertEqual(self.fx.helper_calls(), ['create', 'remove'])
        self.assertEqual(self.fx.pmc_calls()[-1], 'remove adguardhome')

    def test_setup_ownership_write_failure_rolls_back_and_reloads_running_service(self):
        self.fx.install_existing()
        before = self.fx.cfg.read_text()
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        self.fx.own_fail.write_text(json.dumps({'account_owned': True}))
        res = self.fx.apply('setup', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'ownership')
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertFalse(self.fx.access.exists())
        self.assertTrue((self.fx.root / 'running').exists())
        events = self.fx.events.read_text().splitlines()
        self.assertIn('reload', events)
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'managed')
        self.assertFalse(self.fx.dns()['owned'])

    def test_import_and_connect_ownership_write_failures_are_not_success(self):
        self.fx.install_existing()
        self.fx.saved(managed=False)
        before = self.fx.cfg.read_text()
        self.fx.own_fail.write_text(json.dumps({'mode': 'managed', 'origin': 'import'}))
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertFalse(imp['ok'])
        self.assertEqual(imp['error'], 'ownership')
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'external')
        self.fx.own_fail.write_text(json.dumps({'mode': 'connected'}))
        con = self.fx.apply('connect', 'connect', confirm=True)
        self.assertFalse(con['ok'])
        self.assertEqual(con['error'], 'ownership')
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'external')

    def test_remove_clear_ownership_failure_rolls_back_imported_service(self):
        self.fx.install_existing()
        self.fx.saved(managed=True)
        before = self.fx.cfg.read_text()
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        self.fx.own_fail.write_text(json.dumps({'mode': 'unknown'}))
        res = self.fx.apply('remove', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'ownership')
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertTrue(self.fx.access.exists())
        self.assertTrue((self.fx.root / 'running').exists())
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'managed')
        self.assertEqual(self.fx.detect()['ownership']['origin'], 'import')
        self.assertEqual(self.fx.pmc_calls(), [])
        self.assertIn('reload', self.fx.events.read_text().splitlines())

    def test_remove_clear_ownership_failure_rolls_back_fresh_install(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.fx.own_fail.write_text(json.dumps({'mode': 'unknown'}))
        res = self.fx.apply('remove', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'ownership')
        self.assertTrue(self.fx.bin.exists())
        self.assertTrue(self.fx.init.exists())
        self.assertTrue(self.fx.cfg.exists())
        self.assertTrue(self.fx.access.exists())
        self.assertTrue((self.fx.root / 'running').exists())
        self.assertTrue(self.fx.dns()['owned'])
        entry = self.fx.ownership_entry()
        self.assertEqual(entry['mode'], 'managed')
        self.assertEqual(entry['origin'], 'new')
        self.assertTrue(entry['dns_owned'])
        self.assertEqual(self.fx.pmc_calls(), [
            'install adguardhome ucode-mod-socket python3-light python3-bcrypt coreutils-stat curl'])
        events = self.fx.events.read_text().splitlines()
        self.assertIn('stop', events)
        self.assertIn('start', events)

    def test_remove_package_failure_rolls_back_service_and_dns(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        (self.fx.root / 'pmc-fail').touch()
        res = self.fx.apply('remove', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'package_manager')
        self.assertTrue(self.fx.cfg.exists())
        self.assertTrue(self.fx.access.exists())
        self.assertTrue((self.fx.root / 'running').exists())
        self.assertTrue(self.fx.dns()['owned'])
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'managed')

    def test_disconnect_clear_ownership_failure_keeps_saved_login(self):
        self.fx.install_existing()
        self.fx.saved(managed=False)
        self.assertTrue(self.fx.apply('connect', 'connect', confirm=True)['ok'])
        before = self.fx.cfg.read_text()
        self.fx.own_fail.write_text(json.dumps({'mode': 'unknown'}))
        res = self.fx.apply('disconnect', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'ownership')
        self.assertTrue(self.fx.access.exists())
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'connected')

    def _configure_genuine_admin(self):
        text = self.fx.cfg.read_text()
        text = text.replace('users:\n', 'users:\n  - name: owner\n    password: $2a$10$' + 'C' * 53 + '\n', 1)
        text = text.replace('https://dns.quad9.net/dns-query', 'https://dns.owner.example/dns-query')
        self.fx.cfg.write_text(text)
        self.assertTrue(self.fx.apply('setup', None, confirm=True)['ok'])
        return self.fx.cfg.read_text()

    def test_retained_reinstall_reuses_configured_settings_and_restores_credentials(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        configured = self._configure_genuine_admin()
        self.assertIn('owner', configured)
        self.assertIn('easywrt_', configured)
        removed = self.fx.apply('remove', None, confirm=True)
        self.assertTrue(removed['ok'], removed)
        self.assertTrue(removed['result']['retained'])
        self.assertTrue(self.fx.cfg.exists())
        self.assertNotIn('easywrt_', self.fx.cfg.read_text())
        self.assertIn('owner', self.fx.cfg.read_text())
        self.assertIn('dns.owner.example', self.fx.cfg.read_text())
        self.assertFalse(self.fx.access.exists())
        self.assertFalse(self.fx.dns()['owned'])
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'external')
        self.assertEqual(self.fx.ownership_entry()['origin'], 'new')
        self.assertTrue(self.fx.ownership_entry()['config_owned'])

        review = self.fx.review('install', 'managed', {})
        self.assertTrue(review['ok'], review)
        self.assertTrue(review.get('reinstall'))
        self.assertTrue(review['requires_confirm'])
        self.assertIn('Retained AdGuard Home settings and history will be reused.', review['warnings'])
        reinstalled = self.fx.apply('install', 'managed', confirm=True)
        self.assertTrue(reinstalled['ok'], reinstalled)
        self.assertEqual(reinstalled['ownership'], {'mode': 'managed', 'origin': 'new'})
        self.assertTrue(reinstalled['result']['reinstalled'])
        self.assertIn('owner', self.fx.cfg.read_text())
        self.assertIn('dns.owner.example', self.fx.cfg.read_text())
        self.assertIn('easywrt_', self.fx.cfg.read_text())
        self.assertTrue(self.fx.access.exists())
        self.assertIn('easywrt_', self.fx.access.read_text())
        self.assertTrue(self.fx.dns()['owned'])
        self.assertTrue(self.fx.bin.exists())
        self.assertTrue(self.fx.init.exists())
        self.assertEqual(self.fx.pmc_calls()[-1],
                         'install adguardhome ucode-mod-socket python3-light python3-bcrypt coreutils-stat curl')
        self.assertEqual(self.fx.helper_calls()[-1], 'create')

        removed2 = self.fx.apply('remove', None, confirm=True)
        self.assertTrue(removed2['ok'], removed2)
        self.assertNotIn('easywrt_', self.fx.cfg.read_text())
        self.assertIn('owner', self.fx.cfg.read_text())
        self.assertFalse(self.fx.access.exists())
        purged = self.fx.apply('purge', None, confirm=True, confirm_purge=True)
        self.assertFalse(purged['ok'])
        self.assertTrue(self.fx.cfg.exists())
        self.assertTrue(self.fx.apply('reinstall', None, confirm=True)['ok'])
        self.assertTrue(self.fx.apply('purge', None, confirm=True, confirm_purge=True)['ok'])
        self.assertFalse(self.fx.cfg.parent.exists())
        self.assertFalse(self.fx.access.exists())
        self.assertFalse(self.fx.dns()['owned'])
        self.assertNotEqual(self.fx.detect()['ownership']['mode'], 'managed')
        self.assertEqual(self.fx.pmc_calls()[-1], 'remove adguardhome')

    def test_changed_or_unknown_retained_config_is_not_adopted_automatically(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self._configure_genuine_admin()
        self.assertTrue(self.fx.apply('remove', None, confirm=True)['ok'])
        before = self.fx.cfg.read_text()
        self.fx.cfg.write_text(before.replace('dns.owner.example', 'dns.changed.example'))
        changed = self.fx.apply('install', 'managed', confirm=True)
        self.assertFalse(changed['ok'])
        self.assertEqual(changed['error'], 'blocked')
        self.assertIn('changed after removal', changed['reason'])
        self.assertEqual(self.fx.pmc_calls(), [
            'install adguardhome ucode-mod-socket python3-light python3-bcrypt coreutils-stat curl',
            'remove adguardhome'])
        self.assertNotIn('easywrt_', self.fx.cfg.read_text())
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'external')
        self.assertFalse(self.fx.dns()['owned'])

        # Unknown/external config with no retained proof is never auto-adopted.
        self.fx.cfg.write_text(CONFIG)
        self.fx.seed_ownership(mode='unknown', origin=None, account_owned=False,
                               config_owned=False, dns_owned=False)
        unknown = self.fx.apply('install', 'managed', confirm=True)
        self.assertFalse(unknown['ok'])
        self.assertEqual(unknown['error'], 'blocked')
        self.assertEqual(self.fx.cfg.read_text(), CONFIG)
        self.assertFalse(self.fx.bin.exists())
        self.assertFalse(self.fx.dns()['owned'])

    def test_remove_restoring_config_after_package_deletion_keeps_real_users_only(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self._configure_genuine_admin()
        pmc = self.fx.pmc.read_text()
        self.fx.pmc.write_text(pmc.replace(
            f'rm -f {str(self.fx.bin)!r} {str(self.fx.init)!r}',
            f'rm -f {str(self.fx.bin)!r} {str(self.fx.init)!r} {str(self.fx.cfg)!r}'))
        self.fx.pmc.chmod(0o755)
        removed = self.fx.apply('remove', None, confirm=True)
        self.assertTrue(removed['ok'], removed)
        self.assertIn('retain_config', [s['action'] for s in removed['steps']])
        self.assertTrue(self.fx.cfg.exists())
        text = self.fx.cfg.read_text()
        self.assertIn('owner', text)
        self.assertIn('dns.owner.example', text)
        self.assertNotIn('easywrt_', text)
        reinstalled = self.fx.apply('install', 'managed', confirm=True)
        self.assertTrue(reinstalled['ok'], reinstalled)
        self.assertIn('owner', self.fx.cfg.read_text())
        self.assertIn('dns.owner.example', self.fx.cfg.read_text())

    def test_reinstall_failures_roll_back_package_config_dns_and_keep_retained_proof(self):
        for failure in ('helper', 'dns', 'ownership', 'enable'):
            with self.subTest(failure=failure):
                self.tearDown()
                self.setUp()
                self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
                configured = self._configure_genuine_admin()
                self.assertTrue(self.fx.apply('remove', None, confirm=True)['ok'])
                before = self.fx.cfg.read_text()
                self.assertIn('owner', before)
                if failure == 'helper':
                    (self.fx.root / 'helper-fail').touch()
                elif failure == 'dns':
                    self.fx.set_dns(fail_enable=True)
                elif failure == 'enable':
                    (self.fx.root / 'enable-fail').touch()
                else:
                    self.fx.own_fail.write_text(json.dumps({'mode': 'managed', 'origin': 'new'}))
                res = self.fx.apply('install', 'managed', confirm=True)
                self.assertFalse(res['ok'], res)
                self.assertEqual(res['error'], {'helper': 'create', 'dns': 'dns_enable',
                                                'ownership': 'ownership', 'enable': 'service'}[failure])
                self.assertTrue(self.fx.cfg.exists())
                self.assertEqual(self.fx.cfg.read_text(), before)
                self.assertNotIn('easywrt_', self.fx.cfg.read_text())
                self.assertFalse(self.fx.access.exists())
                self.assertFalse(self.fx.bin.exists())
                self.assertFalse(self.fx.init.exists())
                self.assertFalse(self.fx.dns()['owned'])
                self.assertFalse(self.fx.lock.exists())
                self.assertEqual(self.fx.detect()['ownership']['mode'], 'external')
                self.assertEqual(self.fx.ownership_entry()['origin'], 'new')
                self.assertTrue(self.fx.ownership_entry()['config_owned'])
                (self.fx.root / 'helper-fail').unlink(missing_ok=True)
                (self.fx.root / 'enable-fail').unlink(missing_ok=True)
                self.fx.set_dns(fail_enable=False)
                self.fx.own_fail.unlink(missing_ok=True)
                retry = self.fx.apply('install', 'managed', confirm=True)
                self.assertTrue(retry['ok'], retry)
                self.assertIn('owner', self.fx.cfg.read_text())
                self.assertIn('dns.owner.example', self.fx.cfg.read_text())
                self.assertTrue(self.fx.access.exists())
                self.assertEqual(retry['ownership']['mode'], 'managed')
                self.tearDown()
                self.setUp()

    def test_imported_remove_still_releases_ownership_without_retained_proof(self):
        self.fx.install_existing()
        self.fx.saved(managed=True)
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        res = self.fx.apply('remove', None, confirm=True)
        self.assertTrue(res['ok'], res)
        self.assertTrue(res['result']['service_preserved'])
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'external')
        self.assertIsNone(self.fx.detect()['ownership']['origin'])
        self.assertFalse(self.fx.ownership_entry()['config_owned'])
        self.assertTrue(self.fx.cfg.exists())
        self.assertTrue(self.fx.bin.exists())
        self.assertFalse(self.fx.dns()['owned'])

    def test_connect_requires_saved_account_and_rejects_supplied_credentials(self):
        self.fx.install_existing()
        before = self.fx.cfg.read_text()
        review = self.fx.review('connect', 'connect', {'user': 'admin', 'password': 'secret'})
        self.assertFalse(review['ok'])
        self.assertTrue(any('not available' in b for b in review['blockers']), review)
        res = self.fx.apply('connect', 'connect', confirm=True, user='admin', password='secret')
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'blocked')
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertEqual(self.fx.helper_calls(), [])
        self.assertEqual(self.fx.pmc_calls(), [])
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'external')
        self.assertFalse(self.fx.lock.exists())

    def test_setup_snapshot_failure_keeps_preexisting_saved_account(self):
        self.fx.install_existing()
        self.fx.saved(managed=True)
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        backups = self.fx.root / 'etc/easywrt/backups'
        if backups.exists():
            shutil.rmtree(backups)
        backups.write_text('not a directory')
        before = self.fx.cfg.read_text()
        res = self.fx.apply('setup', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'snapshot')
        self.assertTrue(self.fx.access.exists())
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertEqual(self.fx.helper_calls(), [])
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'managed')

    def test_apply_rechecks_review_after_lock(self):
        marker = self.fx.root / 'concurrent-change'
        orig_prepare = self.fx.prepare

        def prepare_hook():
            orig_prepare()
            path = self.fx.moddir / 'cortex/adguard_lifecycle.uc'
            src = path.read_text()
            inject = (
                "if (fs.lstat(" + json.dumps(str(marker)) + ")) {\n"
                "\t\tfs.unlink(" + json.dumps(str(marker)) + ");\n"
                "\t\tfs.writefile(" + json.dumps(str(self.fx.cfg)) + ", " + json.dumps(CONFIG) + ");\n"
                "\t}\n\tlet lock_token = lock_acquire();")
            self.assertIn('let lock_token = lock_acquire();', src)
            path.write_text(src.replace('let lock_token = lock_acquire();', inject, 1))

        self.fx.prepare = prepare_hook
        marker.write_text('x')
        res = self.fx.apply('install', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'blocked')
        self.assertEqual(self.fx.cfg.read_text(), CONFIG)
        self.assertEqual(self.fx.pmc_calls(), [])
        self.assertEqual(self.fx.helper_calls(), [])
        self.assertNotEqual(self.fx.detect()['ownership']['mode'], 'managed')
        self.assertFalse(self.fx.lock.exists())

    def test_setup_enable_failure_rolls_back_and_keeps_preexisting_account(self):
        self.fx.install_existing()
        self.fx.saved(managed=True)
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        before = self.fx.cfg.read_text()
        (self.fx.root / 'enable-fail').touch()
        res = self.fx.apply('setup', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'service')
        self.assertEqual(self.fx.cfg.read_text(), before)
        self.assertTrue(self.fx.access.exists())
        self.assertEqual(self.fx.helper_calls(), [])
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'managed')

    def test_fresh_install_enable_failure_rolls_back(self):
        (self.fx.root / 'enable-fail').touch()
        res = self.fx.apply('install', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'service')
        self.assertFalse(self.fx.cfg.exists())
        self.assertFalse(self.fx.access.exists())
        self.assertFalse(self.fx.bin.exists())
        self.assertFalse(self.fx.init.exists())
        self.assertFalse(self.fx.dns()['owned'])
        self.assertEqual(self.fx.helper_calls(), ['create', 'remove'])
        self.assertEqual(self.fx.detect()['ownership']['mode'], 'none')
        self.assertFalse(self.fx.lock.exists())

    def test_dns_rollback_failure_keeps_install_for_recovery(self):
        self.fx.set_dns(verify=False, fail_restore=True)
        res = self.fx.apply('install', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns_verify')
        self.assertTrue(res['partial'])
        self.assertIn('kept for recovery', res['reason'])
        self.assertTrue(self.fx.cfg.exists())
        self.assertTrue(self.fx.access.exists())
        self.assertTrue(self.fx.bin.exists())
        self.assertTrue(self.fx.init.exists())
        self.assertTrue(self.fx.dns()['owned'])
        self.assertEqual(self.fx.pmc_calls(), [
            'install adguardhome ucode-mod-socket python3-light python3-bcrypt coreutils-stat curl'])
        self.assertEqual(self.fx.helper_calls(), ['create'])
        self.assertFalse(self.fx.lock.exists())

    def test_setup_dns_rollback_failure_keeps_service(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.fx.set_dns(verify=False, fail_restore=True)
        res = self.fx.apply('setup', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns_verify')
        self.assertTrue(res['partial'])
        self.assertIn('kept for recovery', res['reason'])
        self.assertTrue(self.fx.cfg.exists())
        self.assertTrue(self.fx.access.exists())
        self.assertTrue((self.fx.root / 'running').exists())
        self.assertEqual(self.fx.helper_calls(), ['create'])
        self.assertFalse(self.fx.lock.exists())

    def test_detected_filters_count_filtering_and_top_level_lists(self):
        top = CONFIG + ('filters:\n  - enabled: true\n    url: https://top.example/list.txt\n')
        self.fx.install_existing(config=top)
        det = self.fx.detect()
        self.assertEqual(det['filter']['count'], 2)
        self.assertTrue(det['filter']['configured'])
        self.assertEqual(det['detected']['filters']['count'], 2)
        only_top = (CONFIG.split('filtering:\n')[0] +
                    'filtering:\n  filtering_enabled: true\nfilters:\n'
                    '  - enabled: true\n    url: https://top.example/list.txt\n')
        self.fx.cfg.write_text(only_top)
        det = self.fx.detect()
        self.assertEqual(det['filter']['count'], 1)
        self.assertTrue(det['filter']['configured'])
        self.assertTrue(det['filter']['enabled'])

    def test_restore_snapshot_different_dns_port_updates_forwarding(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.fx.cfg.write_text(self.fx.cfg.read_text().replace('  port: 3053', '  port: 5353'))
        setup = self.fx.apply('setup', None, confirm=True)
        self.assertTrue(setup['ok'], setup)
        snap = setup['result']['snapshot']
        self.assertTrue(snap)
        self.fx.cfg.write_text(self.fx.cfg.read_text().replace('  port: 5353', '  port: 3053'))
        self.fx.set_dns(servers=['127.0.0.1#3053'])
        before_applies = self.fx.dns().get('applies', 0)
        res = self.fx.apply('restore', None, snapshot=snap, confirm=True)
        self.assertTrue(res['ok'], res)
        self.assertIn('  port: 5353', self.fx.cfg.read_text())
        self.assertGreater(self.fx.dns().get('applies', 0), before_applies)
        self.assertIn('update_dns_port', [s['action'] for s in res['steps']])
        self.assertTrue(self.fx.dns()['owned'])

    def test_restore_snapshot_different_dns_port_failure_rolls_back_config(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.fx.cfg.write_text(self.fx.cfg.read_text().replace('  port: 3053', '  port: 5353'))
        setup = self.fx.apply('setup', None, confirm=True)
        self.assertTrue(setup['ok'], setup)
        snap = setup['result']['snapshot']
        self.fx.cfg.write_text(self.fx.cfg.read_text().replace('  port: 5353', '  port: 3053'))
        self.fx.set_dns(servers=['127.0.0.1#3053'], fail_enable=True)
        res = self.fx.apply('restore', None, snapshot=snap, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns')
        self.assertFalse(res['partial'])
        self.assertIn('  port: 3053', self.fx.cfg.read_text())
        self.assertNotIn('  port: 5353', self.fx.cfg.read_text())
        steps = [s['action'] for s in res['steps']]
        self.assertIn('update_dns_port', steps)
        self.assertIn('rollback_config', steps)

    def test_restore_snapshot_dns_rollback_failure_marks_partial_and_preserves_result(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.fx.cfg.write_text(self.fx.cfg.read_text().replace('  port: 3053', '  port: 5353'))
        setup = self.fx.apply('setup', None, confirm=True)
        self.assertTrue(setup['ok'], setup)
        snap = setup['result']['snapshot']
        self.fx.cfg.write_text(self.fx.cfg.read_text().replace('  port: 5353', '  port: 3053'))
        self.fx.set_dns(servers=['127.0.0.1#3053'], fail_enable_rollback=True)
        res = self.fx.apply('restore', None, snapshot=snap, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns')
        self.assertTrue(res['partial'])
        self.assertIn('  port: 3053', self.fx.cfg.read_text())
        self.assertNotIn('  port: 5353', self.fx.cfg.read_text())
        self.assertIs(res['dns']['rolled_back'], False)
        self.assertIs(res['dns']['result']['rolled_back'], False)
        self.assertEqual(res['dns']['result']['error'], 'write')
        self.assertIs(res['dns']['recovered'], False)

    def test_restore_access_rollback_restores_dns_forwarding(self):
        self.fx.install_existing(config=CONFIG.replace('  port: 53', '  port: 5353'))
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertTrue(imp['ok'], imp)
        snap = imp['result']['snapshot']
        self.assertTrue(self.fx.apply('setup', None, confirm=True)['ok'])
        self.fx.cfg.write_text(self.fx.cfg.read_text().replace('  port: 5353', '  port: 3053'))
        self.fx.set_dns(servers=['127.0.0.1#3053'], owned=True)
        self.fx.own_fail.write_text(json.dumps({'account_owned': False}))
        res = self.fx.apply('restore', None, snapshot=snap, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'ownership')
        self.assertFalse(res['partial'])
        self.assertIn('  port: 3053', self.fx.cfg.read_text())
        self.assertNotIn('  port: 5353', self.fx.cfg.read_text())
        self.assertTrue(self.fx.dns()['owned'])
        self.assertEqual(self.fx.dns()['current'], 'adguard')
        self.assertEqual(self.fx.dns()['managed_port'], 3053)
        self.assertEqual(self.fx.dns()['capture_ports'][-2:], [5353, 3053])
        self.assertEqual(self.fx.dns()['backup_id'], 'wan-backup')
        steps = {s['action']: s['ok'] for s in res['steps']}
        self.assertTrue(steps['rollback_config'])
        self.assertTrue(steps['rollback_dns'])
        self.assertIs(res['dns']['restored'], True)

    def test_restore_access_rollback_dns_failure_marks_partial(self):
        self.fx.install_existing(config=CONFIG.replace('  port: 53', '  port: 5353'))
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertTrue(imp['ok'], imp)
        snap = imp['result']['snapshot']
        self.assertTrue(self.fx.apply('setup', None, confirm=True)['ok'])
        self.fx.cfg.write_text(self.fx.cfg.read_text().replace('  port: 5353', '  port: 3053'))
        self.fx.set_dns(servers=['127.0.0.1#3053'], owned=True)
        self.fx.set_dns(fail_capture_call=self.fx.dns()['capture_calls'] + 2)
        self.fx.own_fail.write_text(json.dumps({'account_owned': False}))
        res = self.fx.apply('restore', None, snapshot=snap, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'ownership')
        self.assertTrue(res['partial'])
        self.assertIn('  port: 3053', self.fx.cfg.read_text())
        self.assertNotIn('  port: 5353', self.fx.cfg.read_text())
        steps = {s['action']: s['ok'] for s in res['steps']}
        self.assertTrue(steps['rollback_config'])
        self.assertFalse(steps['rollback_dns'])
        self.assertIs(res['dns']['restored'], False)
        self.assertEqual(res['dns']['result']['error'], 'verify')
        self.assertEqual(self.fx.dns()['backup_id'], 'wan-backup')

    def test_remove_dns_restore_failure_propagates_partial_and_recovery(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        recovery = [{'target': str(self.fx.cfg.parent / 'dhcp'), 'backup': str(self.fx.cfg.parent / 'dhcp.old')}]
        self.fx.set_dns(fail_restore=True, restore_partial=True, restore_recovery=recovery)
        res = self.fx.apply('remove', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns_restore')
        self.assertTrue(res['partial'])
        self.assertEqual(res['recovery'], recovery)
        self.assertTrue(self.fx.dns()['owned'])
        tx = json.loads((self.fx.root / 'etc/easywrt/transactions/adguard.json').read_text())
        self.assertEqual(tx['failed'], 'dns_restore')
        self.assertFalse(tx['rolled_back'])
        self.assertTrue(tx['snapshot'])
        self.assertEqual(tx['recovery'], recovery)

    def test_remove_dns_failure_without_partial_recovery_clears_transaction(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.fx.set_dns(fail_restore=True)
        res = self.fx.apply('remove', None, confirm=True)
        self.assertEqual(res['error'], 'dns_restore')
        self.assertFalse(res['partial'])
        self.assertFalse((self.fx.root / 'etc/easywrt/transactions/adguard.json').exists())

    def test_purge_failure_keeps_ownership_for_retry(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        orig_prepare = self.fx.prepare
        data_dir = str(self.fx.cfg.parent)

        def prepare_fail_remove():
            orig_prepare()
            path = self.fx.moddir / 'cortex/adguard_lifecycle.uc'
            src = path.read_text()
            needle = 'function remove_tree(path) {\n'
            inject = needle + '\tif (path == ' + json.dumps(data_dir) + ') return false;\n'
            self.assertIn(needle, src)
            path.write_text(src.replace(needle, inject, 1))

        self.fx.prepare = prepare_fail_remove
        res = self.fx.apply('purge', None, confirm=True, confirm_purge=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'purge_data')
        self.assertTrue(res['partial'])
        self.assertEqual(self.fx.ownership_entry()['mode'], 'managed')
        self.fx.prepare = orig_prepare
        retry = self.fx.apply('purge', None, confirm=True, confirm_purge=True)
        self.assertTrue(retry['ok'], retry)
        self.assertFalse(self.fx.cfg.parent.exists())
        self.assertFalse(self.fx.access_dir.exists())
        self.assertNotEqual(self.fx.detect()['ownership']['mode'], 'managed')


    def test_prospective_dns_review_allows_adguard_state_blockers(self):
        self.fx.set_dns(plan_blockers=['adguard_inactive', 'adguard_config'])
        review = self.fx.review('install', None, {})
        self.assertTrue(review['ok'], review)
        self.assertEqual(review['dns_impact']['plan']['blockers'], [])
        self.fx.set_dns(plan_blockers=['unsupported'])
        blocked = self.fx.review('install', None, {})
        self.assertFalse(blocked['ok'])
        self.assertIn('unsupported', blocked['blockers'])

        self.fx.set_dns(plan_blockers=[])
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.fx.set_dns(plan_blockers=['adguard_inactive'])
        setup = self.fx.review('setup', None, {})
        self.assertTrue(setup['ok'], setup)
        self.assertEqual(setup['dns_impact']['plan']['blockers'], [])

        self.fx.set_dns(plan_blockers=[])
        self._configure_genuine_admin()
        self.assertTrue(self.fx.apply('remove', None, confirm=True)['ok'])
        self.fx.set_dns(plan_blockers=['adguard_inactive', 'adguard_config'])
        reinstall = self.fx.review('reinstall', None, {})
        self.assertTrue(reinstall['ok'], reinstall)
        self.assertEqual(reinstall['dns_impact']['plan']['blockers'], [])

    def test_full_dns_plan_still_blocks_immediately_before_mutation(self):
        self.fx.set_dns(plan_blockers=['adguard_inactive'])
        review = self.fx.review('install', None, {})
        self.assertTrue(review['ok'], review)
        res = self.fx.apply('install', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns_plan')
        self.assertFalse(res['partial'])
        self.assertFalse(self.fx.cfg.exists())
        self.assertFalse(self.fx.access.exists())
        self.assertFalse(self.fx.bin.exists())
        self.assertFalse(self.fx.init.exists())
        self.assertFalse(self.fx.dns()['owned'])

    def test_dns_failed_rollback_keeps_install_for_recovery(self):
        self.fx.set_dns(fail_enable_rollback=True)
        res = self.fx.apply('install', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns_enable')
        self.assertTrue(res['partial'])
        self.assertIn('kept for recovery', res['reason'])
        self.assertTrue(self.fx.cfg.exists())
        self.assertTrue(self.fx.access.exists())
        self.assertTrue(self.fx.bin.exists())
        self.assertTrue(self.fx.init.exists())
        self.assertEqual(self.fx.helper_calls(), ['create'])
        self.assertEqual(self.fx.pmc_calls(), [
            'install adguardhome ucode-mod-socket python3-light python3-bcrypt coreutils-stat curl'])

    def test_dns_failed_rollback_keeps_setup_for_recovery(self):
        self.assertTrue(self.fx.apply('install', None, confirm=True)['ok'])
        self.fx.set_dns(fail_enable_rollback=True)
        res = self.fx.apply('setup', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns_enable')
        self.assertTrue(res['partial'])
        self.assertIn('kept for recovery', res['reason'])
        self.assertTrue(self.fx.cfg.exists())
        self.assertTrue(self.fx.access.exists())
        self.assertTrue((self.fx.root / 'running').exists())
        self.assertEqual(self.fx.helper_calls(), ['create'])

    def test_dns_failed_with_successful_rollback_still_rolls_back(self):
        self.fx.set_dns(fail_enable_rolled_back=True)
        res = self.fx.apply('install', None, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'dns_enable')
        self.assertFalse(res['partial'])
        self.assertFalse(self.fx.cfg.exists())
        self.assertFalse(self.fx.access.exists())
        self.assertFalse(self.fx.bin.exists())
        self.assertFalse(self.fx.init.exists())

    def test_restore_config_only_snapshot_removes_stale_saved_access(self):
        self.fx.install_existing()
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertTrue(imp['ok'], imp)
        snap = imp['result']['snapshot']
        self.assertTrue(self.fx.apply('setup', None, confirm=True)['ok'])
        self.assertTrue(self.fx.access.exists())
        self.assertIn('easywrt_', self.fx.cfg.read_text())
        self.assertTrue(self.fx.ownership_entry()['account_owned'])
        res = self.fx.apply('restore', None, snapshot=snap, confirm=True)
        self.assertTrue(res['ok'], res)
        self.assertFalse(self.fx.access.exists())
        self.assertNotIn('easywrt_', self.fx.cfg.read_text())
        self.assertFalse(self.fx.ownership_entry()['account_owned'])

    def test_restore_snapshot_with_access_preserves_credentials(self):
        self.fx.install_existing()
        self.fx.saved(managed=True)
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertTrue(imp['ok'], imp)
        snap = imp['result']['snapshot']
        saved_text = self.fx.access.read_text()
        self.fx.access.unlink()
        res = self.fx.apply('restore', None, snapshot=snap, confirm=True)
        self.assertTrue(res['ok'], res)
        self.assertTrue(self.fx.access.exists())
        self.assertEqual(self.fx.access.read_text(), saved_text)

    def test_setup_waits_for_stop_before_bootstrap(self):
        cfg = CONFIG.replace('  - name: admin\n    password: $2a$10$' + 'A' * 53 + '\n', '')
        self.fx.install_existing(config=cfg, running=True)
        self.assertTrue(self.fx.apply('import', 'import', confirm=True)['ok'])
        (self.fx.root / 'stop-delay').write_text('1\n')
        res = self.fx.apply('setup', None, confirm=True)
        self.assertTrue(res['ok'], res)
        events = self.fx.events.read_text().splitlines()
        self.assertLess(events.index('stop'), events.index('helper create'))

    def test_restore_failure_propagates_partial_and_recovery(self):
        self.fx.install_existing()
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertTrue(imp['ok'], imp)
        snap = imp['result']['snapshot']
        orig_prepare = self.fx.prepare
        recovery = [{'target': str(self.fx.cfg)}]

        def prepare_fail_restore():
            orig_prepare()
            path = self.fx.moddir / 'cortex/service_ownership.uc'
            src = path.read_text()
            needle = 'export function restore_snapshot(name, id) {\n'
            inject = (needle + '\tif (id == ' + json.dumps(snap) +
                      ') return { ok: false, error: \'target\', partial: true, recovery: ' +
                      json.dumps(recovery) + ' };\n')
            self.assertIn(needle, src)
            path.write_text(src.replace(needle, inject, 1))

        self.fx.prepare = prepare_fail_restore
        res = self.fx.apply('restore', None, snapshot=snap, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'target')
        self.assertTrue(res['partial'])
        self.assertEqual(res['recovery'], recovery)

    def test_restore_rollback_failure_propagates_recovery(self):
        self.fx.install_existing()
        imp = self.fx.apply('import', 'import', confirm=True)
        self.assertTrue(imp['ok'], imp)
        snap = imp['result']['snapshot']
        init_text = self.fx.init.read_text()
        self.fx.init.write_text(init_text.replace('case "$1" in\n',
                                                  'case "$1" in\n  reload|restart) exit 1;;\n', 1))
        orig_prepare = self.fx.prepare
        recovery = [{'target': str(self.fx.cfg), 'backup': str(self.fx.cfg) + '.old'}]

        def prepare_fail_rollback():
            orig_prepare()
            path = self.fx.moddir / 'cortex/service_ownership.uc'
            src = path.read_text()
            needle = 'export function restore_snapshot(name, id) {\n'
            inject = ('let __restore_calls = 0;\n' + needle +
                      '\t__restore_calls++;\n\tif (__restore_calls > 1) return ' +
                      json.dumps({'ok': False, 'error': 'write', 'partial': True,
                                  'recovery': recovery}).replace('false', 'false') + ';\n')
            self.assertIn(needle, src)
            path.write_text(src.replace(needle, inject, 1))

        self.fx.prepare = prepare_fail_rollback
        res = self.fx.apply('restore', None, snapshot=snap, confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'service')
        self.assertTrue(res['partial'])
        self.assertEqual(res['recovery'], recovery)

if __name__ == '__main__':
    unittest.main()
