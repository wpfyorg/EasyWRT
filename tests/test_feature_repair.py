"""Safe feature-level package repair RPC with fixed package allowlist."""
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
import unittest

from tests.test_addons_ops import BINS, Fixture

ROOT = Path(__file__).resolve().parents[1]
SHARE = ROOT / 'overlay/usr/share'

FEATURE_PACKAGES = {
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
    'offload': ['ethtool'],
    'wol': ['etherwake'],
}


class FeatureFixture(Fixture):
    def __init__(self, tmp):
        super().__init__(tmp)
        self.feed_apk = self.etc / 'apk/repositories'
        self.feed_apk.parent.mkdir(parents=True, exist_ok=True)
        self.feed_apk.write_text('https://downloads.openwrt.org/releases/25.12.6/packages/x86_64/base\n')
        self.feed_apk_dir = self.etc / 'apk/repositories.d'
        self.feed_opkg = self.etc / 'opkg/distfeeds.conf'
        self.feed_opkg.parent.mkdir(parents=True, exist_ok=True)
        self.feed_opkg.write_text('src/gz base https://downloads.openwrt.org/releases/24.10.5/packages/x86_64/base\n')
        self.rpcd_init = self.etc / 'init.d/rpcd'
        self.rpcd_init.parent.mkdir(parents=True, exist_ok=True)
        self.rpcd_log = tmp / 'rpcd.log'
        self.rpcd_fail = tmp / 'rpcd-fail'
        self.rpcd_init.write_text(
            '#!/bin/sh\n'
            f'echo "$1" >> {self.rpcd_log}\n'
            f'[ -f {self.rpcd_fail} ] && exit 1\n'
            'exit 0\n')
        self.rpcd_init.chmod(0o700)

    def _write_manager(self, path, kind):
        body = f'''#!{sys.executable}
import json, sys
from pathlib import Path
KIND = {kind!r}
CALLS = Path({str(self.calls)!r})
MUTATED = Path({str(self.mutated)!r})
STATE = Path({str(self.state)!r})
CONTROL = Path({str(self.control)!r})

def load_state():
    try: return json.loads(STATE.read_text())
    except Exception: return {{}}
def save_state(s):
    STATE.write_text(json.dumps(s))
def control():
    try: return json.loads(CONTROL.read_text())
    except Exception: return {{}}
def log(args):
    with CALLS.open('a') as f: f.write(' '.join(args) + '\\n')
def mutate(args):
    with MUTATED.open('a') as f: f.write(' '.join(args) + '\\n')

args = sys.argv[1:]
log(args)
state = load_state()
if args[:1] == ['update'] and len(args) == 1:
    if control().get('update') == 'fail':
        sys.exit(1)
    Path(str(CONTROL) + '.updated').write_text('ok')
    sys.exit(0)
if KIND == 'apk' and args[:1] == ['info'] and len(args) >= 2 and args[1] == '-s':
    print('installed size:')
    print('256 KiB')
    sys.exit(0)
if KIND == 'apk' and args[:1] == ['info']:
    if len(args) < 3 or args[1] not in ('-e', '-v'):
        mutate(args); sys.exit(2)
    pkg = args[2]
    if pkg not in state:
        sys.exit(1)
    if args[1] == '-e':
        print(pkg)
    else:
        print(pkg + '-' + state[pkg])
    sys.exit(0)
if KIND == 'apk' and args[:2] == ['list', '-I'] and len(args) == 3:
    pkg = args[2]
    if pkg in state:
        print(pkg + '-' + state[pkg] + ' noarch {{' + pkg + '}} [installed]')
    sys.exit(0)
if KIND == 'opkg' and args[:1] == ['info'] and len(args) == 2:
    print('Package: ' + args[1])
    print('Installed-Size: 256')
    sys.exit(0)
if KIND == 'opkg' and args[:1] == ['status'] and len(args) == 2:
    pkg = args[1]
    if pkg in state:
        print('Package: ' + pkg)
        print('Version: ' + state[pkg])
        print('Status: install user installed')
    else:
        print('Package: ' + pkg)
        print('Status: deinstall ok config-files')
    sys.exit(0)
if (KIND == 'apk' and args[:1] == ['--simulate']) or (KIND == 'opkg' and args[:1] == ['--noaction']):
    if control().get('simulate') == 'fail':
        sys.exit(1)
    print(control().get('simulate_output', ''))
    sys.exit(0)
if KIND == 'apk' and args[:1] == ['add'] and len(args) >= 2:
    action, pkgs = 'install', args[1:]
elif KIND == 'opkg' and args[:1] == ['install'] and len(args) >= 2:
    action, pkgs = 'install', args[1:]
elif KIND == 'apk' and args[:1] == ['del'] and len(args) == 2:
    action, pkgs = 'remove', args[1:]
elif KIND == 'opkg' and args[:1] == ['remove'] and len(args) == 2:
    action, pkgs = 'remove', args[1:]
else:
    mutate(args); sys.exit(2)
if action == 'install' and control().get('require_update') and not Path(str(CONTROL) + '.updated').exists():
    sys.exit(1)
mutate(args)
mode = control().get('mutation')
if mode == 'fail':
    sys.exit(1)
if mode == 'noop':
    sys.exit(0)
if action == 'install':
    for pkg in pkgs:
        state[pkg] = state.get(pkg, '1.0.0-r1')
else:
    for pkg in pkgs:
        state.pop(pkg, None)
save_state(state)
sys.exit(0)
'''
        path.write_text(body)
        path.chmod(0o700)

    def source(self):
        src = super().source()
        q = lambda p: "'" + str(p) + "'"
        for old, new in [
            ("'/etc/apk/repositories'", q(self.feed_apk)),
            ("'/etc/apk/repositories.d'", q(self.feed_apk_dir)),
            ("'/etc/opkg/distfeeds.conf'", q(self.feed_opkg)),
            ("'/etc/init.d/rpcd'", q(self.rpcd_init)),
        ]:
            src = src.replace(old, new)
        return src


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class FeatureRepairTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.fx = FeatureFixture(self.tmp)
        self.exe = BINS[-1]

    def tearDown(self):
        self.fx.close()
        for p in [self.fx.config, self.fx.lock_parent, self.fx.etc / 'init.d']:
            try:
                p.chmod(0o755)
            except OSError:
                pass
        self.folder.cleanup()

    def ready(self, packages=None, **catalog):
        if packages is not None:
            self.fx.set_packages(packages)
        self.fx.df_tool()
        doc = self.fx.build_catalog(**catalog)
        self.fx.write_catalog(doc)
        return doc

    def review(self, feature, **extra):
        args = {'feature': feature}
        args.update(extra)
        return self.fx.run(self.exe, 'feature_review', **args)

    def apply_feature(self, feature, confirm=True, extra=None, timeout=30):
        args = {'feature': feature, 'confirm': confirm}
        if extra:
            args.update(extra)
        self.fx.write_script(self.exe)
        res = self.fx.invoke(self.exe, 'feature_apply', args)
        if res.get('accepted') is True:
            job_id = res['job']['id']
            deadline = time.monotonic() + timeout
            while True:
                status = self.fx.invoke(self.exe, 'job_status', {'id': job_id}, timeout=5)
                if status.get('done'):
                    return status
                if time.monotonic() >= deadline:
                    raise AssertionError(f'feature job {job_id} did not finish: {status}')
                time.sleep(0.02)
        return res

    def assert_no_mutation(self):
        self.assertEqual(self.fx.mutation_calls(), [])
        self.assertFalse(self.fx.lock_dir.exists())

    def test_acl_scoped_to_addons_and_cortex_only(self):
        addons = json.loads((SHARE / 'rpcd/acl.d/easywrt-addons.json').read_text())['easywrt-addons']
        self.assertEqual(addons['read'], {'ubus': {'easywrt.addons': [
            'inventory', 'review', 'mode_review', 'job_status',
            'adguard_service_state', 'onboarding', 'feature_review']}})
        self.assertEqual(addons['write'], {'ubus': {'easywrt.addons': [
            'apply', 'mode_apply', 'onboarding_save', 'feature_apply']}})
        for key in ('file', 'exec', 'uci', 'cgi-io'):
            self.assertNotIn(key, addons['read'])
            self.assertNotIn(key, addons['write'])
        self.assertNotIn('file', addons)
        self.assertNotIn('exec', addons)
        self.assertNotIn('uci', addons)
        cortex = json.loads((SHARE / 'rpcd/acl.d/luci-app-cortex.json').read_text())['luci-app-cortex']
        self.assertEqual(cortex['read']['ubus']['easywrt.addons'],
                         ['inventory', 'mode_review', 'job_status', 'feature_review'])
        self.assertEqual(cortex['write']['ubus']['easywrt.addons'],
                         ['mode_apply', 'feature_apply'])
        protection = json.loads((SHARE / 'rpcd/acl.d/easywrt-protection.json').read_text())['easywrt-protection']
        self.assertEqual(protection['read']['ubus']['easywrt.addons'],
                         ['adguard_service_state', 'adguard_service_review', 'adguard_job_status'])
        self.assertEqual(protection['write']['ubus']['easywrt.addons'], ['adguard_service_apply'])
        activity = json.loads((SHARE / 'rpcd/acl.d/easywrt-activity.json').read_text())['easywrt-activity']
        self.assertNotIn('feature_review', json.dumps(activity))
        self.assertNotIn('feature_apply', json.dumps(activity))

    def test_feature_review_allowlist_is_read_only_and_unknown_is_exact(self):
        self.ready()
        before = self.fx.packages()
        for feature, packages in FEATURE_PACKAGES.items():
            with self.subTest(feature=feature):
                data = self.review(feature)
                self.assertTrue(data['ok'], data)
                self.assertEqual(data['feature'], feature)
                self.assertEqual(data['packages'], packages)
                self.assertEqual(data['missing'], packages)
                self.assertEqual(data['blockers'], [])
                self.assertTrue(data['can_apply'])
                self.assertIsNone(data['reason'])
                self.assertEqual([s['id'] for s in data['steps']], ['feeds', 'packages', 'reload'])
                self.assertIn('Refresh', data['steps'][0]['text'])
                self.assertIn('Install', data['steps'][1]['text'])
        unknown = self.review('bogus')
        self.assertEqual(unknown, {
            'ok': False, 'error': 'unknown_feature', 'reason': 'Unknown feature.',
            'blockers': ['Unknown feature.'], 'can_apply': False})
        for bad in ('', None, 123, [], {}):
            data = self.fx.run(self.exe, 'feature_review', feature=bad)
            self.assertEqual(data['error'], 'unknown_feature')
            self.assertFalse(data['can_apply'])
        extra = self.review('activity', packages=['evil-package'], url='http://evil', path='/etc/shadow')
        self.assertEqual(extra['packages'], ['nlbwmon', 'luci-app-nlbwmon'])
        self.assertEqual(extra['missing'], ['nlbwmon', 'luci-app-nlbwmon'])
        self.assert_no_mutation()
        self.assertEqual(self.fx.packages(), before)
        self.assertFalse(self.fx.jobs_dir.exists())

    def test_missing_catalog_allows_feature_repair_but_not_addons(self):
        self.fx.set_packages({})
        self.fx.df_tool()
        review = self.review('activity')
        self.assertTrue(review['ok'], review)
        self.assertTrue(review['can_apply'])
        self.assertEqual(review['blockers'], [])
        res = self.apply_feature('activity')
        self.assertTrue(res['ok'], res)
        self.assertEqual(res['result']['packages'], ['nlbwmon', 'luci-app-nlbwmon'])
        self.assertEqual(self.fx.mutation_calls(), ['add nlbwmon luci-app-nlbwmon'])
        self.assertFalse(self.fx.lock_dir.exists())

        addon_review = self.fx.run(self.exe, 'review', ids=['speedtest'])
        self.assertFalse(addon_review['ok'])
        self.assertFalse(addon_review['can_apply'])
        self.assertIn('signed', ' '.join(addon_review['blockers']).lower())
        addon_apply = self.fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertFalse(addon_apply['ok'])
        self.assertEqual(addon_apply['error'], 'install_unavailable')
        self.assertEqual(self.fx.mutation_calls(), ['add nlbwmon luci-app-nlbwmon'])
        self.assertFalse(self.fx.lock_dir.exists())

    def test_missing_and_empty_feeds_block_without_mutation(self):
        self.ready()
        self.fx.feed_apk.unlink()
        review = self.review('activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('feed' in b.lower() for b in review['blockers']), review)
        res = self.apply_feature('activity')
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'blocked')
        self.assert_no_mutation()
        self.fx.feed_apk.write_text('  \n')
        review = self.review('activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('feed' in b.lower() for b in review['blockers']), review)
        self.assert_no_mutation()
        # OpenWrt 25.x: feeds live in repositories.d; comment-only lists do not count.
        self.fx.feed_apk.unlink()
        self.fx.feed_apk_dir.mkdir()
        (self.fx.feed_apk_dir / 'customfeeds.list').write_text('# Add your custom feeds here\n')
        review = self.review('activity')
        self.assertTrue(any('feed' in b.lower() for b in review['blockers']), review)
        (self.fx.feed_apk_dir / 'distfeeds.list').write_text(
            '# auto-generated\nhttps://downloads.openwrt.org/releases/25.12.7/packages/x86_64/base/packages.adb\n')
        review = self.review('activity')
        self.assertFalse(any('feed' in b.lower() for b in review['blockers']), review)
        self.assert_no_mutation()
        self.fx.apk.unlink()
        self.fx.feed_opkg.unlink()
        review = self.review('activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('feed' in b.lower() for b in review['blockers']), review)
        self.assert_no_mutation()

    def test_offline_and_permission_block_without_mutation(self):
        self.ready()
        self.fx.offline.write_text('offline\n')
        review = self.review('activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('offline' in b.lower() for b in review['blockers']), review)
        res = self.apply_feature('activity')
        self.assertFalse(res['ok'])
        self.assert_no_mutation()
        self.fx.offline.unlink()
        if os.getuid() != 0:
            self.fx.lock_parent.chmod(0o555)
            review = self.review('activity')
            self.assertFalse(review['ok'])
            self.assertTrue(any('not permitted' in b.lower() for b in review['blockers']), review)
            res = self.apply_feature('activity')
            self.assertFalse(res['ok'])
            self.assert_no_mutation()
            self.fx.lock_parent.chmod(0o755)

    def test_low_and_unknown_space_block_without_mutation(self):
        self.ready()
        self.fx.df_tool(storage=4095, tmp=100000)
        review = self.review('activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('free space' in b.lower() for b in review['blockers']), review)
        res = self.apply_feature('activity')
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'blocked')
        self.assert_no_mutation()
        self.fx.df_tool(storage=100000, tmp=4095)
        review = self.review('activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('/tmp' in b for b in review['blockers']), review)
        self.fx.df.unlink()
        review = self.review('activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('could not be determined' in b for b in review['blockers']), review)
        res = self.apply_feature('activity')
        self.assertFalse(res['ok'])
        self.assert_no_mutation()

    def test_busy_manager_operation_and_update_locks_block(self):
        self.ready()
        self.fx.hold_apk_lock()
        review = self.review('activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('package manager is busy' in b.lower() for b in review['blockers']), review)
        res = self.apply_feature('activity')
        self.assertFalse(res['ok'])
        self.assert_no_mutation()
        self.fx.close()
        self.fx.lock_dir.mkdir()
        review = self.review('activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('operation is in progress' in b.lower() for b in review['blockers']), review)
        res = self.apply_feature('activity')
        self.assertFalse(res['ok'])
        self.assertEqual(self.fx.mutation_calls(), [])
        self.assertTrue(self.fx.lock_dir.exists())
        shutil.rmtree(self.fx.lock_dir)
        self.fx.update_job.write_text(json.dumps({'id': 'u1', 'done': False}))
        review = self.review('activity')
        self.assertFalse(review['ok'])
        self.assertTrue(any('update is in progress' in b.lower() for b in review['blockers']), review)
        res = self.apply_feature('activity')
        self.assertFalse(res['ok'])
        self.assert_no_mutation()

    def test_confirmation_unknown_and_extra_args(self):
        self.ready()
        for confirm in (None, False, 'true', 1):
            with self.subTest(confirm=confirm):
                if confirm is None:
                    res = self.fx.run(self.exe, 'feature_apply', feature='activity')
                else:
                    res = self.apply_feature('activity', confirm=confirm)
                self.assertFalse(res['ok'])
                self.assertEqual(res['error'], 'confirmation_required')
                self.assert_no_mutation()
        unknown = self.apply_feature('bogus')
        self.assertFalse(unknown['ok'])
        self.assertEqual(unknown['error'], 'unknown_feature')
        self.assert_no_mutation()
        res = self.apply_feature('activity', extra={
            'packages': ['evil-package'], 'url': 'http://evil', 'path': '/etc/shadow'})
        self.assertTrue(res['ok'], res)
        self.assertEqual(self.fx.mutation_calls(), ['add nlbwmon luci-app-nlbwmon'])
        self.assertNotIn('evil', json.dumps(res))
        self.assertNotIn('/etc/shadow', json.dumps(res))

    def test_apk_happy_path_activity_and_protection(self):
        self.ready()
        (self.fx.tmpdir / 'luci-indexcache.1').write_text('cache')
        modcache = self.fx.tmpdir / 'luci-modulecache'
        modcache.mkdir()
        (modcache / 'a').write_text('cache')
        res = self.apply_feature('activity')
        self.assertTrue(res['ok'], res)
        self.assertEqual(res['kind'], 'feature')
        self.assertEqual(res['feature'], 'activity')
        self.assertEqual(res['result']['feature'], 'activity')
        self.assertEqual(res['result']['packages'], ['nlbwmon', 'luci-app-nlbwmon'])
        self.assertTrue(res['result']['applied'])
        self.assertTrue(res['result']['reloaded'])
        self.assertEqual(len(res['result']['results']), 2)
        self.assertTrue(all(r['ok'] for r in res['result']['results']))
        self.assertEqual(self.fx.mutation_calls(), ['add nlbwmon luci-app-nlbwmon'])
        self.assertIn('nlbwmon', self.fx.packages())
        self.assertIn('luci-app-nlbwmon', self.fx.packages())
        self.assertFalse((self.fx.tmpdir / 'luci-indexcache.1').exists())
        self.assertFalse((modcache / 'a').exists())
        self.assertEqual(self.fx.rpcd_log.read_text().splitlines(), ['reload'])
        self.assertFalse(self.fx.lock_dir.exists())

        res = self.apply_feature('protection')
        self.assertTrue(res['ok'], res)
        self.assertEqual(res['result']['packages'], ['ucode-mod-socket'])
        self.assertEqual(self.fx.mutation_calls(),
                         ['add nlbwmon luci-app-nlbwmon', 'add ucode-mod-socket'])
        self.assertIn('ucode-mod-socket', self.fx.packages())

    def test_opkg_happy_path_activity_and_protection_pairing_only_missing(self):
        self.fx.apk.unlink()
        self.ready(packages={'luci-theme-easywrt': '1.1.0-r19', 'curl': '8.0-r1'})
        res = self.apply_feature('protection_pairing')
        self.assertTrue(res['ok'], res)
        self.assertEqual(res['result']['packages'],
                         ['python3-light', 'python3-bcrypt', 'coreutils-stat'])
        self.assertEqual(len(res['result']['results']), 3)
        self.assertEqual(self.fx.mutation_calls(),
                         ['install python3-light python3-bcrypt coreutils-stat'])
        res = self.apply_feature('activity')
        self.assertTrue(res['ok'], res)
        self.assertEqual(res['result']['packages'], ['nlbwmon', 'luci-app-nlbwmon'])
        self.assertEqual(self.fx.mutation_calls(),
                         ['install python3-light python3-bcrypt coreutils-stat',
                          'install nlbwmon luci-app-nlbwmon'])
        self.assertTrue(res['result']['reloaded'])

    def test_existing_external_services_are_not_adopted_or_restarted(self):
        self.ready()
        events = self.tmp / 'service-events'
        scripts = {
            self.fx.adguard_init: 'adguardhome',
            self.fx.etc / 'init.d/nlbwmon': 'nlbwmon',
            self.fx.etc / 'init.d/collectd': 'collectd',
            self.fx.usteer_init: 'usteer',
        }
        for script, name in scripts.items():
            script.parent.mkdir(parents=True, exist_ok=True)
            script.write_text(f'#!/bin/sh\necho "{name} $1" >> {events}\nexit 0\n')
            script.chmod(0o700)
        adguard_config = self.fx.adguard_config
        adguard_config.parent.mkdir(parents=True, exist_ok=True)
        adguard_config.write_text('http:\n  address: 0.0.0.0:3000\n')
        uci_config = self.fx.config / 'adguardhome'
        uci_config.write_text("config adguardhome 'main'\n\toption enabled '1'\n")
        ownership = self.fx.ownership_state
        ownership.write_text('{"schema":1,"services":{"adguard":{"mode":"external"}}}\n')
        ownership.chmod(0o600)
        before_config = {p: p.read_bytes() for p in self.fx.config.iterdir() if p.is_file()}
        before_adguard = adguard_config.read_bytes()
        before_ownership = ownership.read_bytes()
        res = self.apply_feature('activity')
        self.assertTrue(res['ok'], res)
        res = self.apply_feature('protection')
        self.assertTrue(res['ok'], res)
        self.assertFalse(events.exists())
        self.assertEqual(adguard_config.read_bytes(), before_adguard)
        self.assertEqual(ownership.read_bytes(), before_ownership)
        self.assertEqual({p: p.read_bytes() for p in self.fx.config.iterdir() if p.is_file()},
                         before_config)
        self.assertEqual(self.fx.rpcd_log.read_text().splitlines(), ['reload', 'reload'])

    def test_postcondition_failure_is_reported_and_never_success(self):
        self.ready()
        self.fx.control.write_text(json.dumps({'mutation': 'noop'}))
        res = self.apply_feature('activity')
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'postcondition_failed')
        self.assertFalse(res['result']['applied'])
        self.assertFalse(res['result']['reloaded'])
        self.assertEqual(res['result']['packages'], [])
        self.assertTrue(all(not r['ok'] for r in res['result']['results']))
        self.assertFalse(self.fx.rpcd_log.exists())
        self.assertFalse(self.fx.lock_dir.exists())

    def test_package_manager_failure_is_reported_and_never_success(self):
        self.ready()
        self.fx.control.write_text(json.dumps({'mutation': 'fail'}))
        res = self.apply_feature('activity')
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'package_manager_failed')
        self.assertFalse(res['result']['applied'])
        self.assertFalse(res['result']['reloaded'])
        self.assertTrue(all(not r['ok'] for r in res['result']['results']))
        self.assertFalse(self.fx.rpcd_log.exists())
        self.assertFalse(self.fx.lock_dir.exists())

    def test_uncached_feeds_require_update_before_install_apk_and_opkg(self):
        for kind in ('apk', 'opkg'):
            with self.subTest(kind=kind):
                self.fx.close()
                folder = tempfile.TemporaryDirectory()
                self.addCleanup(folder.cleanup)
                tmp = Path(folder.name)
                self.fx = FeatureFixture(tmp)
                if kind == 'opkg':
                    self.fx.apk.unlink()
                self.fx.set_packages({})
                self.fx.df_tool()
                self.fx.control.write_text(json.dumps({'require_update': True}))
                res = self.apply_feature('activity')
                self.assertTrue(res['ok'], res)
                self.assertEqual(res['result']['packages'], ['nlbwmon', 'luci-app-nlbwmon'])
                calls = self.fx.calls.read_text().splitlines()
                self.assertIn('update', calls)
                self.assertLess(calls.index('update'), calls.index(
                    'add nlbwmon luci-app-nlbwmon' if kind == 'apk'
                    else 'install nlbwmon luci-app-nlbwmon'))
                expected = ('add nlbwmon luci-app-nlbwmon' if kind == 'apk'
                            else 'install nlbwmon luci-app-nlbwmon')
                self.assertEqual(self.fx.mutation_calls(), [expected])
                self.assertEqual([s['id'] for s in res['steps']], ['feeds', 'packages', 'reload'])
                self.assertTrue(all(s['status'] == 'ok' for s in res['steps']))

    def test_feed_refresh_failure_still_tries_install_apk_and_opkg(self):
        # One bad feed fails `update`; packages from the other feeds still install.
        for kind in ('apk', 'opkg'):
            for needs_update in (False, True):
                with self.subTest(kind=kind, needs_update=needs_update):
                    self.fx.close()
                    folder = tempfile.TemporaryDirectory()
                    self.addCleanup(folder.cleanup)
                    tmp = Path(folder.name)
                    self.fx = FeatureFixture(tmp)
                    if kind == 'opkg':
                        self.fx.apk.unlink()
                    self.fx.set_packages({})
                    self.fx.df_tool()
                    self.fx.control.write_text(json.dumps({'update': 'fail', 'require_update': needs_update}))
                    res = self.apply_feature('activity')
                    self.assertFalse(self.fx.lock_dir.exists())
                    self.assertEqual([s['id'] for s in res['steps']], ['feeds', 'packages', 'reload'])
                    self.assertEqual(res['steps'][0]['detail'], 'Some package feeds could not be refreshed.')
                    if needs_update:
                        self.assertFalse(res['ok'])
                        self.assertEqual(res['error'], 'package_manager_failed')
                        self.assertIn('Some package feeds could not be refreshed.', res['reason'])
                        self.assertFalse(res['result']['applied'])
                        self.assertNotIn('nlbwmon', self.fx.packages())
                    else:
                        self.assertTrue(res['ok'], res)
                        self.assertEqual(res['result']['packages'], ['nlbwmon', 'luci-app-nlbwmon'])
                        self.assertEqual(res['warnings'], ['Some package feeds could not be refreshed.'])

    def test_reload_failure_fails_job_and_missing_rpcd_is_tolerated(self):
        self.ready()
        self.fx.rpcd_fail.write_text('fail\n')
        res = self.apply_feature('activity')
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'reload_failed')
        self.assertFalse(res['result']['applied'])
        self.assertFalse(res['result']['reloaded'])
        self.assertEqual(res['result']['packages'], ['nlbwmon', 'luci-app-nlbwmon'])
        self.assertIn('nlbwmon', self.fx.packages())
        self.assertFalse(self.fx.lock_dir.exists())
        self.fx.rpcd_init.unlink()
        res = self.apply_feature('protection')
        self.assertTrue(res['ok'], res)
        self.assertFalse(res['result']['reloaded'])
        self.assertIn('ucode-mod-socket', self.fx.packages())
