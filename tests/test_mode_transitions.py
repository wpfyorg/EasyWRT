"""Safe mode transitions through the signed add-on catalog."""
import json
import os
from pathlib import Path
import tempfile
import unittest

from tests.test_addons_ops import Fixture, BINS, ADDON_PACKAGES

CORE = 'luci-theme-easywrt'
VERSION = '1.1.0-r19'
ALL_IDS = ('speedtest', 'adguard', 'usteer', 'wifi', 'multiap')
PKG = ADDON_PACKAGES


class ModeFixture(Fixture):
    def __init__(self, tmp):
        super().__init__(tmp)
        self.ap_trust_dir = tmp / 'etc/easywrt-aps'
        self.ap_cache_dir = tmp / 'tmp/easywrt-aps'

    def source(self):
        src = super().source()
        q = lambda p: "'" + str(p) + "'"
        src = src.replace("'/etc/easywrt-aps'", q(self.ap_trust_dir))
        src = src.replace("'/tmp/easywrt-aps'", q(self.ap_cache_dir))
        return src


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class ModeTransitionsTest(unittest.TestCase):
    def setUp(self):
        self.exe = BINS[-1]

    def new_fixture(self, packages=None, catalog_ids=ALL_IDS, manager='apk', catalog=True,
                    radios=True, **catalog_kw):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        fx = ModeFixture(Path(folder.name))
        if radios:
            (fx.config / 'wireless').write_text(
                "config wifi-device 'radio0'\n\toption band '2g'\n")
        if manager == 'opkg':
            fx.apk.unlink()
        if packages is not None:
            fx.set_packages(packages)
        fx.df_tool()
        if catalog:
            fx.write_catalog(fx.build_catalog(packages=catalog_ids, **catalog_kw))
        def relax():
            for p in (fx.config, fx.lock_parent, fx.addons_dir, fx.ap_trust_dir, fx.ap_cache_dir):
                try:
                    if p.exists() and not p.is_symlink():
                        p.chmod(0o755)
                except OSError:
                    pass
        self.addCleanup(relax)
        return fx

    def setup_mode(self, fx, mode):
        if mode in ('single', 'multiap'):
            fx.install_addon('wifi')
        if mode == 'multiap':
            fx.install_addon('multiap')

    def packages_for(self, mode):
        pkgs = {CORE: VERSION}
        if mode in ('single', 'multiap'):
            pkgs['easywrt-wifi'] = VERSION
        if mode == 'multiap':
            pkgs['easywrt-multiap'] = VERSION
        return pkgs

    def assert_clean(self, fx, lock_preexisting=False):
        self.assertEqual(fx.mutation_calls(), [])
        if lock_preexisting:
            self.assertTrue(fx.lock_dir.exists())
        else:
            self.assertFalse(fx.lock_dir.exists())

    def test_all_transitions_apk_and_opkg(self):
        transitions = [
            ('router', 'single', ['wifi'], []),
            ('router', 'multiap', ['wifi', 'multiap'], []),
            ('single', 'multiap', ['multiap'], []),
            ('multiap', 'single', [], ['multiap']),
            ('multiap', 'router', [], ['multiap', 'wifi']),
            ('single', 'router', [], ['wifi']),
        ]
        cases = [('apk', t) for t in transitions] + [
            ('opkg', ('router', 'multiap', ['wifi', 'multiap'], [])),
            ('opkg', ('multiap', 'router', [], ['multiap', 'wifi'])),
        ]
        for manager, (current, target, install_ids, remove_ids) in cases:
            with self.subTest(manager=manager, transition=f'{current}->{target}'):
                fx = self.new_fixture(packages={CORE: VERSION}, manager=manager)
                self.setup_mode(fx, current)
                before_pkgs = fx.packages()

                review = fx.run(self.exe, 'mode_review', mode=target)
                self.assertTrue(review['ok'], review['blockers'])
                self.assertEqual(review['operation'], 'mode')
                self.assertEqual(review['current'], current)
                self.assertEqual(review['target'], target)
                self.assertEqual(review['install_ids'], install_ids)
                self.assertEqual(review['remove_ids'], remove_ids)
                self.assertTrue(review['can_apply'])
                self.assertIsNone(review['reason'])
                by_id = {i['id']: i for i in review['items']}
                self.assertEqual(set(by_id), {'wifi', 'multiap'})
                for iid in install_ids:
                    self.assertEqual(by_id[iid]['action'], 'install')
                for iid in remove_ids:
                    self.assertEqual(by_id[iid]['action'], 'remove')
                for iid in set(('wifi', 'multiap')) - set(install_ids) - set(remove_ids):
                    self.assertEqual(by_id[iid]['action'], 'keep')
                self.assert_clean(fx)
                self.assertEqual(fx.packages(), before_pkgs)

                applied = fx.run(self.exe, 'mode_apply', mode=target, confirm=True)
                self.assertTrue(applied['ok'], applied)
                self.assertTrue(applied['applied'])
                self.assertEqual(applied['mode'], target)
                self.assertEqual(applied['current'], target)
                self.assertEqual(applied['blockers'], [])
                self.assertFalse(fx.lock_dir.exists())
                self.assertEqual(fx.packages(), self.packages_for(target))
                for iid in install_ids:
                    for p in fx.addon_files[iid]:
                        self.assertTrue(p.exists(), p)
                for iid in remove_ids:
                    for p in fx.addon_files[iid]:
                        self.assertFalse(p.exists(), p)

                calls = fx.mutation_calls()
                expected = []
                for iid in install_ids:
                    pkg = PKG[iid]
                    expected.append((pkg, 'install'))
                for iid in remove_ids:
                    pkg = PKG[iid]
                    expected.append((pkg, 'remove'))
                self.assertEqual(len(calls), len(expected))
                for call, (pkg, action) in zip(calls, expected):
                    if manager == 'apk':
                        if action == 'install':
                            self.assertIn('add', call)
                            self.assertIn(f'{pkg}-{VERSION}.apk', call)
                        else:
                            self.assertTrue(call.endswith(f'del {pkg}'))
                    else:
                        if action == 'install':
                            self.assertIn('install', call)
                            self.assertIn(f'{pkg}_{VERSION}_all.ipk', call)
                        else:
                            self.assertTrue(call.endswith(f'remove {pkg}'))

    def test_same_mode_is_a_noop_without_mutation(self):
        for mode in ('router', 'single', 'multiap'):
            with self.subTest(mode=mode):
                fx = self.new_fixture(packages={CORE: VERSION})
                self.setup_mode(fx, mode)
                before = fx.packages()
                review = fx.run(self.exe, 'mode_review', mode=mode)
                self.assertTrue(review['ok'])
                self.assertEqual(review['current'], mode)
                self.assertEqual(review['target'], mode)
                self.assertFalse(review['can_apply'])
                self.assertEqual(review['install_ids'], [])
                self.assertEqual(review['remove_ids'], [])
                self.assertIn('Already in', review['reason'])
                self.assertTrue(all(i['action'] == 'keep' for i in review['items']))
                self.assert_clean(fx)
                if mode == 'single':
                    applied = fx.run(self.exe, 'mode_apply', mode=mode, confirm=True)
                    self.assertFalse(applied['ok'])
                    self.assertEqual(applied['error'], 'no_change')
                    self.assertFalse(applied['applied'])
                    self.assertIn('Already in', applied['reason'])
                    self.assert_clean(fx)
                self.assertEqual(fx.packages(), before)

    def assert_blocked(self, fx, target, expected, error=None, apply=True):
        before = fx.packages()
        review = fx.run(self.exe, 'mode_review', mode=target)
        self.assertFalse(review['ok'], review)
        self.assertFalse(review['can_apply'])
        self.assertTrue(any(expected in b for b in review['blockers']),
                        (expected, review['blockers']))
        self.assert_clean(fx)
        if apply:
            applied = fx.run(self.exe, 'mode_apply', mode=target, confirm=True)
            self.assertFalse(applied['ok'], applied)
            self.assertFalse(applied['applied'])
            if error:
                self.assertEqual(applied['error'], error)
            self.assertTrue(any(expected in b for b in applied['blockers']) or expected in (applied.get('reason') or ''),
                            (expected, applied))
            self.assert_clean(fx)
        self.assertEqual(fx.packages(), before)

    def test_signed_catalog_core_and_artifact_gates(self):
        with self.subTest('missing catalog'):
            fx = self.new_fixture(packages={CORE: VERSION}, catalog=False)
            self.assert_blocked(fx, 'single', 'metadata', 'install_unavailable')

        with self.subTest('bad signature'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.write_catalog(fx.build_catalog(packages=ALL_IDS), sig='bad-signature')
            self.assert_blocked(fx, 'single', 'signature is not valid', 'install_unavailable')

        with self.subTest('missing key'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.pubkey.unlink()
            self.assert_blocked(fx, 'single', 'signing key', 'install_unavailable', apply=False)

        with self.subTest('tampered wifi artifact on install'):
            fx = self.new_fixture(packages={CORE: VERSION})
            artifact = fx.addons_dir / f'easywrt-wifi-{VERSION}.apk'
            data = bytearray(artifact.read_bytes())
            data[-1] ^= 1
            artifact.write_bytes(bytes(data))
            self.assert_blocked(fx, 'single', 'does not match the signed catalog', 'blocked')

        with self.subTest('missing multiap artifact on install'):
            fx = self.new_fixture(packages={CORE: VERSION})
            (fx.addons_dir / f'easywrt-multiap-{VERSION}.apk').unlink()
            self.assert_blocked(fx, 'multiap', 'package file is unavailable', 'blocked', apply=False)

        with self.subTest('tampered multiap artifact on removal'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'multiap')
            artifact = fx.addons_dir / f'easywrt-multiap-{VERSION}.apk'
            data = bytearray(artifact.read_bytes())
            data[-1] ^= 1
            artifact.write_bytes(bytes(data))
            self.assert_blocked(fx, 'single', 'does not match the signed catalog', 'blocked')

        with self.subTest('missing recovery artifact on removal'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'single')
            (fx.addons_dir / f'luci-theme-easywrt-{VERSION}.apk').unlink()
            self.assert_blocked(fx, 'router', 'recovery package is unavailable', 'blocked')

        with self.subTest('core version mismatch'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.set_packages({CORE: '1.1.0-r18'})
            self.assert_blocked(fx, 'single', 'requires EasyWRT core 1.1.0-r19', 'blocked', apply=False)

        with self.subTest('incompatible architecture'):
            fx = self.new_fixture(packages={CORE: VERSION})
            doc = fx.build_catalog(packages=ALL_IDS)
            doc['packages']['wifi']['apk']['arch'] = 'x86_64'
            doc['packages']['wifi']['ipk']['arch'] = 'x86_64'
            fx.write_catalog(doc)
            self.assert_blocked(fx, 'single', 'architecture is not compatible', 'blocked')

        with self.subTest('catalog lacks required mode package'):
            fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('multiap',))
            self.assert_blocked(fx, 'multiap', 'not available in the signed pilot catalog', 'blocked')

        with self.subTest('opkg tampered artifact'):
            fx = self.new_fixture(packages={CORE: VERSION}, manager='opkg')
            artifact = fx.addons_dir / f'easywrt-wifi_{VERSION}_all.ipk'
            artifact.write_bytes(artifact.read_bytes() + b'x')
            self.assert_blocked(fx, 'single', 'does not match the signed catalog', 'blocked')

    def test_preconditions_locks_and_permissions_block_without_mutation(self):
        with self.subTest('offline'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.offline.write_text('offline\n')
            self.assert_blocked(fx, 'single', 'offline', 'blocked')

        with self.subTest('read-only storage'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.config.chmod(0o555)
            self.assert_blocked(fx, 'single', 'not writable', 'blocked')

        with self.subTest('no package manager'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.apk.unlink()
            fx.opkg.unlink()
            self.assert_blocked(fx, 'single', 'No supported package manager', 'blocked')

        with self.subTest('opkg lock busy'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.hold_opkg_lock()
            self.assert_blocked(fx, 'single', 'package manager is busy', 'blocked')

        with self.subTest('apk lock busy on removal'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'single')
            fx.hold_apk_lock()
            self.assert_blocked(fx, 'router', 'package manager is busy', 'blocked')

        with self.subTest('update job busy'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.update_job.write_text(json.dumps({'id': 'u1', 'done': False}))
            self.assert_blocked(fx, 'single', 'update is in progress', 'blocked')

        with self.subTest('existing add-on lock'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.lock_dir.mkdir()
            review = fx.run(self.exe, 'mode_review', mode='single')
            self.assertFalse(review['ok'])
            self.assertTrue(any('add-on operation is in progress' in b for b in review['blockers']))
            applied = fx.run(self.exe, 'mode_apply', mode='single', confirm=True)
            self.assertFalse(applied['ok'])
            self.assertEqual(applied['error'], 'busy')
            self.assert_clean(fx, lock_preexisting=True)

        with self.subTest('active speed test blocks removal'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'single')
            fx.speedtest_live()
            self.assert_blocked(fx, 'router', 'speed test is running', 'blocked')

        with self.subTest('active AP deployment blocks removal'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'multiap')
            fx.ap_cache_dir.mkdir(parents=True, exist_ok=True)
            (fx.ap_cache_dir / '.req-test').write_text('pending\n')
            self.assert_blocked(fx, 'single', 'deployment is in progress', 'blocked')

        with self.subTest('low space blocks install but not removal'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.df_tool(storage=0, tmp=100000)
            self.assert_blocked(fx, 'single', 'Not enough free space on /overlay', 'blocked')
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'single')
            fx.df_tool(storage=0, tmp=0, root=0)
            review = fx.run(self.exe, 'mode_review', mode='router')
            self.assertTrue(review['ok'], review['blockers'])
            self.assertTrue(review['can_apply'])
            applied = fx.run(self.exe, 'mode_apply', mode='router', confirm=True)
            self.assertTrue(applied['ok'], applied)
            self.assertEqual(fx.packages(), {CORE: VERSION})

    def test_dependency_blockers_and_generic_remove_allowlist(self):
        with self.subTest('usteer blocks removing wifi'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'single')
            fx.install_usteer()
            self.assert_blocked(fx, 'router', 'uSteer depends on Wi-Fi', 'blocked')
            self.assertIn('easywrt-wifi', fx.packages())
            self.assertIn('easywrt-addon-usteer', fx.packages())

        with self.subTest('usteer blocks multiap to router'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'multiap')
            fx.install_usteer()
            self.assert_blocked(fx, 'router', 'uSteer depends on Wi-Fi', 'blocked')
            self.assertIn('easywrt-multiap', fx.packages())

        with self.subTest('chanai blocks removing wifi'):
            fx = self.new_fixture(packages={CORE: VERSION},
                                  catalog_ids=ALL_IDS + ('chanai',))
            self.setup_mode(fx, 'single')
            fx.install_addon('chanai')
            self.assert_blocked(fx, 'router', 'Channel AI depends on Wi-Fi', 'blocked')
            self.assertIn('easywrt-wifi', fx.packages())
            self.assertIn('easywrt-addon-chanai', fx.packages())

        with self.subTest('usteer allows multiap to single because wifi remains'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'multiap')
            fx.install_usteer()
            review = fx.run(self.exe, 'mode_review', mode='single')
            self.assertTrue(review['ok'], review['blockers'])
            self.assertEqual(review['remove_ids'], ['multiap'])
            applied = fx.run(self.exe, 'mode_apply', mode='single', confirm=True)
            self.assertTrue(applied['ok'], applied)
            self.assertIn('easywrt-wifi', fx.packages())
            self.assertIn('easywrt-addon-usteer', fx.packages())
            self.assertNotIn('easywrt-multiap', fx.packages())

        with self.subTest('multiap without wifi is inconsistent'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.set_packages({CORE: VERSION, 'easywrt-multiap': VERSION})
            fx.install_integration('multiap')
            self.assert_blocked(fx, 'router', 'Multi AP is installed without Wi-Fi', 'blocked')
            self.assert_blocked(fx, 'single', 'Multi AP is installed without Wi-Fi', 'blocked')

        with self.subTest('catalog dependent package blocks wifi removal'):
            fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=ALL_IDS)
            doc = fx.build_catalog(packages=ALL_IDS,
                                   depends=['luci-theme-easywrt', 'easywrt-wifi'])
            fx.write_catalog(doc)
            self.setup_mode(fx, 'single')
            fx.install_speedtest()
            self.assert_blocked(fx, 'router', 'Speed Test depends on Wi-Fi', 'blocked')

        with self.subTest('generic apply remove still rejects wifi and multiap'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'multiap')
            before = fx.packages()
            for addon in ('wifi', 'multiap'):
                review = fx.run(self.exe, 'review', ids=[addon], operation='remove')
                self.assertFalse(review['ok'])
                self.assertTrue(any('Only Speed Test' in b for b in review['blockers']))
                applied = fx.run(self.exe, 'apply', ids=[addon], operation='remove', confirm=True)
                self.assertFalse(applied['ok'])
                self.assertEqual(applied['error'], 'invalid_id')
                self.assertIn('Only Speed Test', applied['reason'])
                self.assert_clean(fx)
                self.assertEqual(fx.packages(), before)

    def test_managed_ap_trust_and_deployment_blockers(self):
        with self.subTest('managed AP trust blocks multiap removal'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'multiap')
            ap = fx.ap_trust_dir / 'abcdef123456'
            ap.mkdir(parents=True)
            (ap / 'enabled').write_text('1\n')
            (ap / 'key').write_text('private-key\n')
            self.assert_blocked(fx, 'single', 'Managed AP trust data', 'blocked')
            self.assert_blocked(fx, 'router', 'Managed AP trust data', 'blocked')
            self.assertIn('easywrt-multiap', fx.packages())
            self.assertTrue((ap / 'key').exists())

        with self.subTest('loose trust file blocks wifi removal'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'single')
            fx.ap_trust_dir.mkdir(parents=True)
            (fx.ap_trust_dir / 'trust-test').write_text('trusted-ap-fingerprint\n')
            self.assert_blocked(fx, 'router', 'Managed AP trust data', 'blocked')
            self.assertIn('easywrt-wifi', fx.packages())

        with self.subTest('non-directory trust path is uncertain'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'multiap')
            fx.ap_trust_dir.parent.mkdir(parents=True, exist_ok=True)
            fx.ap_trust_dir.write_text('not a directory\n')
            self.assert_blocked(fx, 'single', 'Managed AP trust data', 'blocked')

        with self.subTest('empty trust directory allows removal'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'multiap')
            fx.ap_trust_dir.mkdir(parents=True)
            review = fx.run(self.exe, 'mode_review', mode='single')
            self.assertTrue(review['ok'], review['blockers'])
            self.assertTrue(review['can_apply'])
            applied = fx.run(self.exe, 'mode_apply', mode='single', confirm=True)
            self.assertTrue(applied['ok'], applied)
            self.assertEqual(fx.packages(), {CORE: VERSION, 'easywrt-wifi': VERSION})

    def test_partial_uncertain_and_postcondition_failures_are_honest(self):
        with self.subTest('partial wifi files block all transitions'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'single')
            fx.wifi_files[-1].unlink()
            self.assert_blocked(fx, 'multiap', 'Integration files are incomplete', 'blocked')
            self.assert_blocked(fx, 'router', 'Integration files are incomplete', 'blocked')

        with self.subTest('files without package are partial'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.install_integration('wifi')
            self.assert_blocked(fx, 'single', 'Integration files are present', 'blocked')
            self.assert_blocked(fx, 'single', 'package is not installed', 'blocked')

        with self.subTest('partial multiap files block removal'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'multiap')
            fx.multiap_files[-1].unlink()
            self.assert_blocked(fx, 'single', 'Integration files are incomplete', 'blocked')
            self.assert_blocked(fx, 'router', 'Integration files are incomplete', 'blocked')

        with self.subTest('second install failure reports partial results honestly'):
            fx = self.new_fixture(packages={CORE: VERSION})
            fx.control.write_text(json.dumps({'fail_package': 'easywrt-multiap'}))
            applied = fx.run(self.exe, 'mode_apply', mode='multiap', confirm=True)
            self.assertFalse(applied['ok'])
            self.assertEqual(applied['error'], 'package_manager_failed')
            self.assertFalse(applied['applied'])
            self.assertEqual(applied['current'], 'single')
            self.assertEqual(len(applied['results']), 2)
            self.assertTrue(applied['results'][0]['ok'])
            self.assertEqual(applied['results'][0]['id'], 'wifi')
            self.assertFalse(applied['results'][1]['ok'])
            self.assertEqual(applied['results'][1]['id'], 'multiap')
            self.assertEqual(fx.packages(), {CORE: VERSION, 'easywrt-wifi': VERSION})
            for p in fx.wifi_files:
                self.assertTrue(p.exists())
            self.assertFalse(fx.lock_dir.exists())
            self.assertEqual(len(fx.mutation_calls()), 2)

        with self.subTest('noop package manager reports postcondition failure'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'single')
            fx.control.write_text(json.dumps({'mutation': 'noop'}))
            applied = fx.run(self.exe, 'mode_apply', mode='multiap', confirm=True)
            self.assertFalse(applied['ok'])
            self.assertEqual(applied['error'], 'postcondition_failed')
            self.assertFalse(applied['applied'])
            self.assertEqual(applied['current'], 'single')
            self.assertEqual(fx.packages(), {CORE: VERSION, 'easywrt-wifi': VERSION})
            self.assertFalse(fx.lock_dir.exists())

        with self.subTest('removal failure keeps installed packages and files'):
            fx = self.new_fixture(packages={CORE: VERSION})
            self.setup_mode(fx, 'multiap')
            fx.control.write_text(json.dumps({'mutation': 'fail'}))
            applied = fx.run(self.exe, 'mode_apply', mode='router', confirm=True)
            self.assertFalse(applied['ok'])
            self.assertEqual(applied['error'], 'package_manager_failed')
            self.assertFalse(applied['applied'])
            self.assertEqual(applied['current'], 'multiap')
            self.assertEqual(len(applied['results']), 1)
            self.assertEqual(applied['results'][0]['id'], 'multiap')
            self.assertFalse(applied['results'][0]['ok'])
            self.assertEqual(fx.packages(), self.packages_for('multiap'))
            for p in fx.multiap_files + fx.wifi_files:
                self.assertTrue(p.exists())
            self.assertFalse(fx.lock_dir.exists())

    def test_single_ap_requires_local_radio_evidence_and_multiap_allows_wired(self):
        with self.subTest('no wireless device in readable config blocks single'):
            fx = self.new_fixture(packages={CORE: VERSION}, radios=False)
            (fx.config / 'wireless').write_text("# no radios\n")
            self.assert_blocked(fx, 'single', 'No local Wi-Fi radios', 'blocked')
            review = fx.run(self.exe, 'mode_review', mode='single')
            self.assertFalse(review['ok'])
            self.assertTrue(any('Single AP mode is unavailable' in b for b in review['blockers']),
                            review['blockers'])

        with self.subTest('quoted wifi-device section types allow single'):
            for text in ("config 'wifi-device' 'radio0'\n", 'config "wifi-device" "radio0"\n'):
                fx = self.new_fixture(packages={CORE: VERSION}, radios=False)
                (fx.config / 'wireless').write_text(text)
                review = fx.run(self.exe, 'mode_review', mode='single')
                self.assertTrue(review['ok'], (text, review['blockers']))
                self.assertTrue(review['can_apply'])
                applied = fx.run(self.exe, 'mode_apply', mode='single', confirm=True)
                self.assertTrue(applied['ok'], (text, applied))
                self.assertTrue(applied['applied'])
                self.assertEqual(applied['current'], 'single')

        with self.subTest('board explicit empty wifi blocks single'):
            fx = self.new_fixture(packages={CORE: VERSION}, radios=False)
            fx.board_json.write_text(json.dumps({'model': 'wired', 'wifi': {}}))
            self.assert_blocked(fx, 'single', 'No local Wi-Fi radios', 'blocked')

        with self.subTest('board radios allow single without wireless config'):
            fx = self.new_fixture(packages={CORE: VERSION}, radios=False)
            fx.board_json.write_text(json.dumps({'wifi': {'radio0': {'type': 'mac80211'}}}))
            review = fx.run(self.exe, 'mode_review', mode='single')
            self.assertTrue(review['ok'], review['blockers'])
            self.assertTrue(review['can_apply'])
            applied = fx.run(self.exe, 'mode_apply', mode='single', confirm=True)
            self.assertTrue(applied['ok'], applied)
            self.assertTrue(applied['applied'])
            self.assertEqual(applied['current'], 'single')

        with self.subTest('uncertain evidence fails closed'):
            fx = self.new_fixture(packages={CORE: VERSION}, radios=False)
            fx.board_json.write_text('{not json')
            self.assert_blocked(fx, 'single', 'could not be checked', 'blocked')
            fx = self.new_fixture(packages={CORE: VERSION}, radios=False)
            self.assert_blocked(fx, 'single', 'could not be checked', 'blocked')

        with self.subTest('wired Multi AP controller remains allowed without radios'):
            fx = self.new_fixture(packages={CORE: VERSION}, radios=False)
            (fx.config / 'wireless').write_text("# no radios\n")
            review = fx.run(self.exe, 'mode_review', mode='multiap')
            self.assertTrue(review['ok'], review['blockers'])
            self.assertTrue(review['can_apply'])
            applied = fx.run(self.exe, 'mode_apply', mode='multiap', confirm=True)
            self.assertTrue(applied['ok'], applied)
            self.assertTrue(applied['applied'])
            self.assertEqual(applied['current'], 'multiap')
            self.assertIn('easywrt-multiap', fx.packages())

        with self.subTest('single AP review stays blocked on installed no-radio router'):
            fx = self.new_fixture(packages={CORE: VERSION}, radios=False)
            (fx.config / 'wireless').write_text("# no radios\n")
            fx.install_addon('wifi')
            review = fx.run(self.exe, 'mode_review', mode='single')
            self.assertFalse(review['ok'])
            self.assertTrue(any('No local Wi-Fi radios' in b for b in review['blockers']))
            applied = fx.run(self.exe, 'mode_apply', mode='single', confirm=True)
            self.assertFalse(applied['ok'])
            self.assertEqual(applied['error'], 'blocked')
            self.assert_clean(fx)

    def test_input_validation_confirm_and_read_only_review(self):
        fx = self.new_fixture(packages={CORE: VERSION})
        for bad in ('', 'wifi', 'Single', 1, None):
            with self.subTest(review_mode=bad):
                r = fx.run(self.exe, 'mode_review', mode=bad)
                self.assertFalse(r['ok'])
                self.assertFalse(r['can_apply'])
                self.assertEqual(r['operation'], 'mode')
                self.assertIsNone(r['target'])
                self.assertIn('Unknown mode.', r['blockers'])
                self.assertEqual(r['install_ids'], [])
                self.assertEqual(r['remove_ids'], [])
                self.assert_clean(fx)
            with self.subTest(apply_mode=bad):
                a = fx.run(self.exe, 'mode_apply', mode=bad, confirm=True)
                self.assertFalse(a['ok'])
                self.assertEqual(a['error'], 'invalid_mode')
                self.assertFalse(a['applied'])
                self.assertIsNone(a['mode'])
                self.assertIn('Unknown mode.', a['blockers'])
                self.assert_clean(fx)

        for args in ({'mode': 'single'}, {'mode': 'single', 'confirm': False},
                     {'mode': 'single', 'confirm': 'true'}):
            with self.subTest(confirm=args):
                a = fx.run(self.exe, 'mode_apply', **args)
                self.assertFalse(a['ok'])
                self.assertEqual(a['error'], 'confirmation_required')
                self.assertFalse(a['applied'])
                self.assertEqual(a['mode'], 'single')
                self.assert_clean(fx)

        before_state = fx.state.read_bytes()
        config_before = {p.name: p.read_bytes() for p in fx.config.iterdir() if p.is_file()}
        for target in ('router', 'single', 'multiap'):
            r = fx.run(self.exe, 'mode_review', mode=target)
            self.assertEqual(r['operation'], 'mode')
        self.assertEqual(fx.state.read_bytes(), before_state)
        self.assertEqual({p.name: p.read_bytes() for p in fx.config.iterdir() if p.is_file()}, config_before)
        self.assert_clean(fx)
        calls = fx.calls.read_text().splitlines()
        self.assertTrue(calls)
        self.assertTrue(all(c.startswith(('info ', 'list -I ', 'status ', '-Pk ')) for c in calls), calls)

    def test_config_and_services_are_preserved_across_mode_changes(self):
        fx = self.new_fixture(packages={CORE: VERSION})
        files = {
            fx.config / 'wireless': "config wifi-device 'radio0'\n\toption channel '36'\n",
            fx.config / 'network': "config interface 'wan'\n\toption proto 'dhcp'\n",
            fx.config / 'firewall': "config zone 'wan'\n\toption name 'wan'\n",
            fx.config / 'easywrt': "config onboarding 'onboarding'\n\toption state 'complete'\n",
        }
        for path, text in files.items():
            path.write_text(text)
        snapshot = {p.name: p.read_bytes() for p in fx.config.iterdir() if p.is_file()}

        applied = fx.run(self.exe, 'mode_apply', mode='multiap', confirm=True)
        self.assertTrue(applied['ok'], applied)
        after_multiap = {p.name: p.read_bytes() for p in fx.config.iterdir() if p.is_file()}
        # easywrt-wifi ships its own conffile; all pre-existing configs stay untouched.
        self.assertEqual({k: v for k, v in after_multiap.items() if k != 'easywrt-wifi'}, snapshot)
        self.assertIn('easywrt-wifi', after_multiap)

        applied = fx.run(self.exe, 'mode_apply', mode='router', confirm=True)
        self.assertTrue(applied['ok'], applied)
        self.assertEqual({p.name: p.read_bytes() for p in fx.config.iterdir() if p.is_file()}, snapshot)
        self.assertEqual(fx.packages(), {CORE: VERSION})
        for p in fx.wifi_files + fx.multiap_files:
            self.assertFalse(p.exists(), p)

        # Only package manager commands were executed; no service or UCI calls.
        calls = fx.calls.read_text().splitlines()
        self.assertTrue(any(c.startswith(('info ', 'status ')) for c in calls))
        self.assertFalse(any('init.d' in c or 'uci ' in c or 'service ' in c for c in calls), calls)


if __name__ == '__main__':
    unittest.main()
