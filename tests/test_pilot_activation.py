"""Exercise isolated pilot activation and the positive fresh-install marker."""
from pathlib import Path
import os
import shlex
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'packaging/pilot/activate.sh'
PREINSTALL = ROOT / 'packaging/pilot/preinstall.sh'
COMMANDS = ('awk', 'cp', 'mv', 'rm')
DEFAULT_CONFIG = "config update 'update'\n\toption auto '1'\n"


class PilotActivationTest(unittest.TestCase):
    def make_root(self, config=DEFAULT_CONFIG, uci=True, defaults=True, rpcd=True):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        root = base / 'root'
        bin_dir = base / 'bin'
        log = base / 'log'
        root.mkdir()
        bin_dir.mkdir()
        log.mkdir()
        for name in COMMANDS:
            path = shutil.which(name)
            self.assertIsNotNone(path, name)
            os.symlink(path, bin_dir / name)

        for directory in ('etc/config', 'etc/uci-defaults', 'etc/init.d',
                          'tmp/luci-modulecache', 'sbin'):
            (root / directory).mkdir(parents=True)
        if config is not None:
            (root / 'etc/config/easywrt').write_text(config)
        if uci:
            path = root / 'sbin/uci'
            path.write_text('#!/bin/sh\nexit 0\n')
            os.chmod(path, 0o755)
        if defaults:
            path = root / 'etc/uci-defaults/99-easywrt'
            path.write_text(
                '#!/bin/sh\n'
                'echo "defaults $*" >> "$PILOT_TEST_LOG/defaults.log"\n')
            os.chmod(path, 0o755)
        if rpcd:
            path = root / 'etc/init.d/rpcd'
            path.write_text(
                '#!/bin/sh\n'
                'echo "rpcd $*" >> "$PILOT_TEST_LOG/rpcd.log"\n')
            os.chmod(path, 0o755)
        (root / 'tmp/luci-indexcache.1').write_text('cache')
        (root / 'tmp/luci-modulecache/a').write_text('cache')

        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(root),
            'PATH': str(bin_dir),
            'PILOT_TEST_LOG': str(log),
        })
        env.pop('IPKG_INSTROOT', None)
        env.pop('EASYWRT_PILOT_ACTION', None)
        env.pop('EASYWRT_PILOT_EVIDENCE', None)
        return root, log, env

    def run_script(self, action, evidence=None, env=None):
        env = env.copy()
        if action is not None:
            env['EASYWRT_PILOT_ACTION'] = action
        if evidence is not None:
            env['EASYWRT_PILOT_EVIDENCE'] = evidence
        return subprocess.run(['/bin/sh', str(SCRIPT)], env=env,
                              capture_output=True, text=True)

    def read_config(self, root):
        return (root / 'etc/config/easywrt').read_text()

    def assert_activated(self, root, log):
        self.assertIn('defaults', (log / 'defaults.log').read_text())
        self.assertIn('reload', (log / 'rpcd.log').read_text())
        self.assertFalse((root / 'etc/uci-defaults/99-easywrt').exists())
        self.assertFalse((root / 'tmp/luci-indexcache.1').exists())
        self.assertFalse((root / 'tmp/luci-modulecache/a').exists())

    def test_upgrade_renews_live_service_links_only_when_enabled(self):
        for state, expected in ((0, ['enabled', 'enable']), (1, ['enabled'])):
            with self.subTest(state=state):
                root, log, env = self.make_root()
                live = root / 'etc/init.d/cortex-live'
                live.write_text('#!/bin/sh\necho "$1" >> "$PILOT_TEST_LOG/live.log"\n'
                                f'[ "$1" != enabled ] || exit {state}\n')
                os.chmod(live, 0o755)
                result = self.run_script('upgrade', env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((log / 'live.log').read_text().split(), expected)

    def test_menu_acl_migration_runs_before_defaults_and_is_removed(self):
        root, log, env = self.make_root()
        order = log / 'order.log'
        migration = root / 'etc/uci-defaults/97-easywrt-menu-acl'
        migration.write_text(
            '#!/bin/sh\n'
            'echo "migration" >> "$PILOT_TEST_LOG/order.log"\n')
        os.chmod(migration, 0o755)
        defaults = root / 'etc/uci-defaults/99-easywrt'
        defaults.write_text(defaults.read_text() +
                            'echo "defaults" >> "$PILOT_TEST_LOG/order.log"\n')
        result = self.run_script('upgrade', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(order.read_text().splitlines(), ['migration', 'defaults'])
        self.assertFalse(migration.exists())
        self.assert_activated(root, log)

    def test_menu_acl_migration_failure_keeps_caches_and_defaults(self):
        root, log, env = self.make_root()
        migration = root / 'etc/uci-defaults/97-easywrt-menu-acl'
        migration.write_text('#!/bin/sh\nexit 1\n')
        os.chmod(migration, 0o755)
        result = self.run_script('upgrade', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(migration.exists())
        self.assertTrue((root / 'etc/uci-defaults/99-easywrt').exists())
        self.assertTrue((root / 'tmp/luci-indexcache.1').exists())
        self.assertTrue((root / 'tmp/luci-modulecache/a').exists())
        self.assertFalse((log / 'rpcd.log').exists())

    def test_known_fresh_install_activates_and_writes_pending_once(self):
        config = DEFAULT_CONFIG + "\nconfig custom 'custom'\n\toption keep 'yes'\n"
        root, log, env = self.make_root(config=config)
        result = self.run_script('install', 'fresh', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_activated(root, log)
        text = self.read_config(root)
        self.assertIn("config update 'update'", text)
        self.assertIn("\toption auto '1'", text)
        self.assertIn("config custom 'custom'", text)
        self.assertIn("\toption keep 'yes'", text)
        self.assertEqual(text.count("config onboarding 'onboarding'"), 1)
        self.assertIn("\toption state 'pending'", text)

        # A repeat with fresh evidence must preserve the existing marker.
        path = root / 'etc/uci-defaults/99-easywrt'
        path.write_text('#!/bin/sh\n')
        os.chmod(path, 0o755)
        result = self.run_script('install', 'fresh', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.read_config(root), text)

    def test_existing_states_are_preserved_byte_for_byte(self):
        for state in ('pending', 'in_progress', 'complete', 'skipped'):
            with self.subTest(state=state):
                config = (DEFAULT_CONFIG +
                          f"\nconfig onboarding 'onboarding'\n"
                          f"\toption state '{state}'\n"
                          "\toption step '4'\n")
                root, log, env = self.make_root(config=config)
                result = self.run_script('install', 'fresh', env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assert_activated(root, log)
                self.assertEqual(self.read_config(root), config)

    def test_upgrade_reinstall_restore_and_ambiguous_evidence_skip_marker(self):
        cases = (
            ('upgrade', 'fresh'),
            ('reinstall', 'fresh'),
            ('restore', 'fresh'),
            ('install', None),
            ('install', ''),
            ('install', 'existing'),
            ('install', 'restored'),
            ('install', 'unknown'),
        )
        for action, evidence in cases:
            with self.subTest(action=action, evidence=evidence):
                root, log, env = self.make_root()
                result = self.run_script(action, evidence, env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assert_activated(root, log)
                self.assertEqual(self.read_config(root), DEFAULT_CONFIG)

    def test_ambiguous_existing_onboarding_sections_skip_marker(self):
        configs = (
            DEFAULT_CONFIG + "\nconfig onboarding\n",
            DEFAULT_CONFIG + "\nconfig other 'onboarding'\n",
            DEFAULT_CONFIG + "\nconfig onboarding 'onboarding'\n\toption state 'bogus'\n",
        )
        for config in configs:
            with self.subTest(config=config):
                root, log, env = self.make_root(config=config)
                result = self.run_script('install', 'fresh', env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assert_activated(root, log)
                self.assertEqual(self.read_config(root), config)

    def test_offline_image_root_is_a_noop_when_sourced_or_executed(self):
        for sourced in (True, False):
            with self.subTest(sourced=sourced):
                root, log, env = self.make_root()
                env['IPKG_INSTROOT'] = str(root.parent / 'offline')
                env['EASYWRT_PILOT_ACTION'] = 'install'
                env['EASYWRT_PILOT_EVIDENCE'] = 'fresh'
                if sourced:
                    wrapper = root.parent / 'wrapper.sh'
                    wrapper.write_text(f'#!/bin/sh\n. {shlex.quote(str(SCRIPT))}\n')
                    os.chmod(wrapper, 0o755)
                    result = subprocess.run(['/bin/sh', str(wrapper)], env=env,
                                            capture_output=True, text=True)
                else:
                    result = subprocess.run(['/bin/sh', str(SCRIPT)], env=env,
                                            capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.read_config(root), DEFAULT_CONFIG)
                self.assertTrue((root / 'etc/uci-defaults/99-easywrt').exists())
                self.assertTrue((root / 'tmp/luci-indexcache.1').exists())
                self.assertFalse((log / 'defaults.log').exists())
                self.assertFalse((log / 'rpcd.log').exists())

    def test_missing_config_is_not_created(self):
        root, log, env = self.make_root(config=None)
        result = self.run_script('install', 'fresh', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_activated(root, log)
        self.assertFalse((root / 'etc/config/easywrt').exists())

    def test_missing_uci_or_failed_defaults_never_writes_marker(self):
        root, log, env = self.make_root(uci=False)
        result = self.run_script('install', 'fresh', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.read_config(root), DEFAULT_CONFIG)
        self.assertFalse((log / 'defaults.log').exists())

        root, log, env = self.make_root()
        path = root / 'etc/uci-defaults/99-easywrt'
        path.write_text('#!/bin/sh\nexit 1\n')
        os.chmod(path, 0o755)
        result = self.run_script('install', 'fresh', env)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.read_config(root), DEFAULT_CONFIG)
        self.assertTrue(path.exists())
        self.assertTrue((root / 'tmp/luci-indexcache.1').exists())
        self.assertFalse((log / 'rpcd.log').exists())

    def test_repeat_activation_with_consumed_defaults_preserves_config(self):
        config = (DEFAULT_CONFIG +
                  "\nconfig onboarding 'onboarding'\n\toption state 'complete'\n")
        root, log, env = self.make_root(config=config)
        result = self.run_script('install', 'fresh', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_activated(root, log)
        self.assertFalse((root / 'etc/uci-defaults/99-easywrt').exists())
        before = self.read_config(root)
        self.assertEqual((log / 'defaults.log').read_text().count('defaults'), 1)
        for action, evidence in (('install', 'fresh'), ('upgrade', 'fresh'),
                                 ('reinstall', 'fresh'), ('restore', 'fresh'),
                                 ('upgrade', None), ('restore', None)):
            with self.subTest(action=action, evidence=evidence):
                result = self.run_script(action, evidence, env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.read_config(root), before)
                self.assertFalse((root / 'etc/uci-defaults/99-easywrt').exists())
                self.assertFalse((root / 'tmp/luci-indexcache.1').exists())
                self.assertFalse((root / 'tmp/luci-modulecache/a').exists())
                self.assertEqual((log / 'defaults.log').read_text().count('defaults'), 1)

    def test_consumed_defaults_do_not_reopen_onboarding(self):
        root, log, env = self.make_root()
        result = self.run_script('install', 'fresh', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((root / 'etc/uci-defaults/99-easywrt').exists())
        # An existing config without an onboarding section must not get a new
        # pending marker when defaults were already consumed.
        (root / 'etc/config/easywrt').write_text(DEFAULT_CONFIG)
        for action in ('install', 'upgrade', 'reinstall', 'restore'):
            with self.subTest(action=action):
                result = self.run_script(action, 'fresh', env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.read_config(root), DEFAULT_CONFIG)
                self.assertEqual((log / 'defaults.log').read_text().count('defaults'), 1)

    def test_preinstall_repeat_and_offline_roots(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'root with spaces'
        (root / 'tmp').mkdir(parents=True)
        marker = root / 'tmp/.easywrt-pilot-fresh'
        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(root),
            'EASYWRT_PILOT_VERSION': '1.1.0-r20',
        })
        env.pop('IPKG_INSTROOT', None)
        def run_preinstall(action, extra_env=None):
            run_env = env.copy()
            run_env['EASYWRT_PILOT_ACTION'] = action
            if extra_env:
                run_env.update(extra_env)
            return subprocess.run(['/bin/sh', str(PREINSTALL)], env=run_env,
                                  capture_output=True, text=True)
        # Fresh root install records the version marker once.
        result = run_preinstall('install')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(marker.read_text(), '1.1.0-r20\n')
        # Repeated install over existing config/state never records fresh.
        for path in ('etc/config/easywrt', 'etc/config/cortex-latency',
                     'etc/config/cortex-speedtest', 'etc/easywrt',
                     'etc/easywrt-aps', 'etc/cortex'):
            with self.subTest(existing=path):
                state = Path(tmp.name) / ('state-' + path.replace('/', '-'))
                state_root = state / 'root with spaces'
                (state_root / 'tmp').mkdir(parents=True)
                (state_root / path).parent.mkdir(parents=True, exist_ok=True)
                (state_root / path).write_text('keep\n')
                run_env = env.copy()
                run_env['EASYWRT_ROOT'] = str(state_root)
                run_env['EASYWRT_PILOT_ACTION'] = 'install'
                result = subprocess.run(['/bin/sh', str(PREINSTALL)], env=run_env,
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse((state_root / 'tmp/.easywrt-pilot-fresh').exists())
        # Non-install actions remove a stale marker and never create one.
        for action in ('upgrade', 'reinstall', 'restore'):
            with self.subTest(action=action):
                marker.write_text('stale\n')
                result = run_preinstall(action)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse(marker.exists())
        # Offline roots do nothing.
        marker.write_text('stale\n')
        result = run_preinstall('install', {'IPKG_INSTROOT': str(root.parent / 'offline')})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(marker.read_text(), 'stale\n')

    def test_unknown_action_fails_without_activation(self):
        root, log, env = self.make_root()
        result = self.run_script('bogus', 'fresh', env)
        self.assertEqual(result.returncode, 2)
        self.assertIn('unknown action', result.stderr)
        self.assertEqual(self.read_config(root), DEFAULT_CONFIG)
        self.assertFalse((log / 'defaults.log').exists())


if __name__ == '__main__':
    unittest.main()
