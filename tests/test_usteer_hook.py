"""Exercise the isolated uSteer pilot lifecycle hook with temp roots."""
from pathlib import Path
import os
import shlex
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / 'packaging/pilot/usteer-hook.sh'


class PilotUsteerHookTest(unittest.TestCase):
    def make_root(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'root'
        bin_dir = Path(tmp.name) / 'bin'
        log = Path(tmp.name) / 'log'
        root.mkdir()
        bin_dir.mkdir()
        log.mkdir()
        for name in ('rm', 'sh'):
            path = shutil.which(name)
            self.assertIsNotNone(path, name)
            os.symlink(path, bin_dir / name)
        for command in ('uci', 'ubus', 'opkg', 'apk'):
            script = bin_dir / command
            script.write_text(f'#!/bin/sh\necho "{command} $*" >> "$PILOT_TEST_LOG/mutation.log"\nexit 1\n')
            os.chmod(script, 0o755)
        for directory in ('etc/config', 'etc/init.d', 'tmp/luci-modulecache'):
            (root / directory).mkdir(parents=True)
        (root / 'etc/config/usteer').write_text(
            "config usteer 'usteer'\n\toption enabled '1'\n\toption network 'lan'\n")
        (root / 'etc/config/dawn').write_text(
            "config dawn 'dawn'\n\toption enabled '1'\n")
        usteer_init = root / 'etc/init.d/usteer'
        usteer_init.write_text('#!/bin/sh\necho "usteer $*" >> "$PILOT_TEST_LOG/usteer.log"\n')
        os.chmod(usteer_init, 0o755)
        rpcd = root / 'etc/init.d/rpcd'
        rpcd.write_text('#!/bin/sh\necho "rpcd $*" >> "$PILOT_TEST_LOG/rpcd.log"\n')
        os.chmod(rpcd, 0o755)
        (root / 'tmp/luci-indexcache.1').write_text('cache')
        (root / 'tmp/luci-modulecache/a').write_text('cache')
        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(root),
            'PATH': str(bin_dir),
            'PILOT_TEST_LOG': str(log),
            'EASYWRT_PILOT_LIB': str(ROOT / 'packaging/pilot/hook-lib.sh'),
        })
        wrapper = Path(tmp.name) / 'hook-wrapper.sh'
        wrapper.write_text('#!/bin/sh\n' f'. {shlex.quote(str(HOOK))}\n')
        os.chmod(wrapper, 0o755)
        return root, log, env, wrapper

    def run_hook(self, action, env, wrapper=None):
        if wrapper is None:
            wrapper = Path(env['EASYWRT_ROOT']).parent / 'hook-wrapper.sh'
        return subprocess.run(['/bin/sh', str(wrapper), action], env=env,
                              capture_output=True, text=True)

    def run_hook_direct(self, action, env):
        return subprocess.run(['/bin/sh', str(HOOK), action], env=env,
                              capture_output=True, text=True)

    def assert_untouched(self, root, log):
        self.assertEqual((root / 'etc/config/usteer').read_text(),
                         "config usteer 'usteer'\n\toption enabled '1'\n\toption network 'lan'\n")
        self.assertEqual((root / 'etc/config/dawn').read_text(),
                         "config dawn 'dawn'\n\toption enabled '1'\n")
        self.assertTrue((root / 'etc/init.d/usteer').is_file())
        self.assertFalse((log / 'mutation.log').exists())
        self.assertFalse((log / 'usteer.log').exists())

    def test_install_and_upgrade_never_activate_or_touch_usteer(self):
        for action in ('install', 'upgrade'):
            with self.subTest(action=action):
                root, log, env, wrapper = self.make_root()
                result = self.run_hook(action, env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('reload', (log / 'rpcd.log').read_text())
                self.assertFalse((root / 'tmp/luci-indexcache.1').exists())
                self.assertFalse((root / 'tmp/luci-modulecache/a').exists())
                self.assert_untouched(root, log)
                if action == 'upgrade':
                    self.assertIn('updated', result.stderr)
                else:
                    self.assertNotIn('updated', result.stderr)

    def test_remove_preserves_external_daemon_and_config(self):
        for action in ('remove', 'post-remove'):
            with self.subTest(action=action):
                root, log, env, wrapper = self.make_root()
                result = self.run_hook(action, env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('reload', (log / 'rpcd.log').read_text())
                self.assert_untouched(root, log)

    def test_pre_upgrade_is_a_noop(self):
        root, log, env, wrapper = self.make_root()
        result = self.run_hook('pre-upgrade', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(list(log.iterdir()), [])
        self.assertTrue((root / 'tmp/luci-indexcache.1').exists())
        self.assertTrue((root / 'tmp/luci-modulecache/a').exists())
        self.assert_untouched(root, log)

    def test_missing_external_service_is_never_created(self):
        for action in ('install', 'upgrade', 'remove', 'post-remove'):
            with self.subTest(action=action):
                root, log, env, wrapper = self.make_root()
                (root / 'etc/config/usteer').unlink()
                (root / 'etc/config/dawn').unlink()
                (root / 'etc/init.d/usteer').unlink()
                result = self.run_hook(action, env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('reload', (log / 'rpcd.log').read_text())
                self.assertFalse((root / 'etc/config/usteer').exists())
                self.assertFalse((root / 'etc/config/dawn').exists())
                self.assertFalse((root / 'etc/init.d/usteer').exists())
                self.assertFalse((log / 'mutation.log').exists())

    def test_read_only_external_config_is_preserved(self):
        for action in ('install', 'remove'):
            with self.subTest(action=action):
                root, log, env, wrapper = self.make_root()
                cfg = root / 'etc/config/usteer'
                cfg.chmod(0o400)
                before = cfg.read_bytes()
                try:
                    result = self.run_hook(action, env, wrapper)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(cfg.read_bytes(), before)
                    self.assertEqual(cfg.stat().st_mode & 0o777, 0o400)
                    self.assertFalse((log / 'mutation.log').exists())
                    self.assertFalse((log / 'usteer.log').exists())
                finally:
                    cfg.chmod(0o600)

    def test_offline_root_does_nothing_when_sourced_or_executed(self):
        for sourced in (True, False):
            with self.subTest(sourced=sourced):
                root, log, env, wrapper = self.make_root()
                offline_env = env.copy()
                offline_env['IPKG_INSTROOT'] = str(root.parent / 'offline')
                if sourced:
                    result = self.run_hook('remove', offline_env, wrapper)
                else:
                    result = self.run_hook_direct('remove', offline_env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(list(log.iterdir()), [])
                self.assertTrue((root / 'tmp/luci-indexcache.1').exists())
                self.assertTrue((root / 'tmp/luci-modulecache/a').exists())
                self.assert_untouched(root, log)

    def write_ownership(self, root, mode):
        path = root / 'etc/easywrt/service-ownership.json'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('{"schema":1,"services":{"adguard":{"mode":"unknown"},'
                        '"usteer":{"mode":"%s","origin":"import"}}}' % mode)
        return path

    def test_remove_refuses_managed_or_connected_state_without_touching_service(self):
        for mode in ('managed', 'connected'):
            for action in ('remove', 'post-remove'):
                with self.subTest(mode=mode, action=action):
                    root, log, env, wrapper = self.make_root()
                    self.write_ownership(root, mode)
                    result = self.run_hook(action, env, wrapper)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('still manages', result.stderr)
                    self.assert_untouched(root, log)
                    self.assertFalse((log / 'rpcd.log').exists())

    def test_remove_refuses_unfinished_transaction(self):
        for action in ('remove', 'post-remove'):
            with self.subTest(action=action):
                root, log, env, wrapper = self.make_root()
                tx = root / 'etc/easywrt/transactions/usteer.json'
                tx.parent.mkdir(parents=True, exist_ok=True)
                tx.write_text('{"action":"configure"}')
                result = self.run_hook(action, env, wrapper)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('did not finish', result.stderr)
                self.assert_untouched(root, log)
                self.assertFalse((log / 'rpcd.log').exists())

    def write_tx(self, root, content):
        tx = root / 'etc/easywrt/transactions/usteer.json'
        tx.parent.mkdir(parents=True, exist_ok=True)
        tx.write_text(content)
        return tx

    def test_finished_baseline_records_do_not_block_but_still_require_managed_release(self):
        baseline = ('{"action":"import","snapshot":"abc","owned":{"etc/config/usteer":"sha"},'
                    '"completed":true}')
        for content in (
            '{"action":"import","snapshot":"abc","owned":{"etc/config/usteer":"sha"}}',
            '{"action":"install","snapshot":"abc","owned":{}}',
            baseline,
            '{"action":"configure","completed":true}',
            '{"action":"configure","snapshot":"abc","owned":{},"rollback":null}',
            # The router's own formatting.
            '{ "action": "import", "origin": "import", "snapshot": "1-0", "owned": { "/etc/config/usteer": "ab" } }',
        ):
            with self.subTest(content=content):
                root, log, env, wrapper = self.make_root()
                self.write_ownership(root, 'managed')
                self.write_tx(root, content)
                result = self.run_hook('remove', env, wrapper)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('still manages', result.stderr)
                self.assertIn('Settings > Wi-Fi Optimization', result.stderr)
                self.assertIn('Remove', result.stderr)
                self.assertNotIn('did not finish', result.stderr)
                self.assert_untouched(root, log)
        root, log, env, wrapper = self.make_root()
        self.write_ownership(root, 'unknown')
        self.write_tx(root, baseline)
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_untouched(root, log)

    def test_interrupted_or_unmarked_legacy_transaction_still_blocks(self):
        for content in (
            '{"action":"configure","completed":false}',
            '{"action":"configure","completed":true,',
            '{"action":"import","snapshot":"abc"}',
            '{"action":"import","snapshot":"abc","owned":{},"rollback":{}}',
            '{ "action": "configure", "snapshot": "1-0", "owned": { }, "rollback": "1-1" }',
            '{}',
        ):
            with self.subTest(content=content):
                root, log, env, wrapper = self.make_root()
                self.write_ownership(root, 'unknown')
                self.write_tx(root, content)
                result = self.run_hook('remove', env, wrapper)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('did not finish', result.stderr)
                self.assert_untouched(root, log)

    def test_removed_transaction_and_released_ownership_allow_removal(self):
        root, log, env, wrapper = self.make_root()
        self.write_ownership(root, 'unknown')
        self.write_tx(root, '{ "action": "removed", "retained_hash": "x" }')
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('reload', (log / 'rpcd.log').read_text())
        self.assert_untouched(root, log)

    def test_released_ownership_allows_package_removal_without_daemon_changes(self):
        root, log, env, wrapper = self.make_root()
        self.write_ownership(root, 'unknown')
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('reload', (log / 'rpcd.log').read_text())
        self.assert_untouched(root, log)

    def test_unknown_action_fails(self):
        _, log, env, wrapper = self.make_root()
        result = self.run_hook('bogus', env, wrapper)
        self.assertEqual(result.returncode, 2)
        self.assertIn('unknown action', result.stderr)
        self.assertEqual(list(log.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
