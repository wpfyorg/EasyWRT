"""Exercise the isolated AdGuard Home pilot lifecycle hook with temp roots."""
from pathlib import Path
import os
import shlex
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / 'packaging/pilot/adguard-hook.sh'
CONFIG = ('http:\n  address: 0.0.0.0:3081\nusers:\n  - name: admin\n'
          '    password: $2a$10$' + 'A' * 53 + '\ndns:\n  port: 53\n')
MANAGED_USER = 'easywrt_0123456789abcdef0123456789abcdef'


class AdGuardHookTest(unittest.TestCase):
    def make_root(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'root'
        bin_dir = Path(tmp.name) / 'bin'
        log = Path(tmp.name) / 'log'
        root.mkdir()
        bin_dir.mkdir()
        log.mkdir()
        for name in ('rm', 'grep'):
            path = shutil.which(name)
            self.assertIsNotNone(path, name)
            os.symlink(path, bin_dir / name)
        for command in ('uci', 'opkg', 'apk', 'ucode'):
            script = bin_dir / command
            script.write_text(f'#!/bin/sh\necho "{command} $*" >> "$PILOT_TEST_LOG/mutation.log"\nexit 1\n')
            os.chmod(script, 0o755)
        for directory in ('etc/adguardhome', 'etc/init.d', 'tmp/luci-modulecache'):
            (root / directory).mkdir(parents=True)
        (root / 'etc/adguardhome/adguardhome.yaml').write_text(CONFIG)
        rpcd = root / 'etc/init.d/rpcd'
        rpcd.write_text('#!/bin/sh\necho "rpcd $*" >> "$PILOT_TEST_LOG/rpcd.log"\n')
        os.chmod(rpcd, 0o755)
        adguard = root / 'etc/init.d/adguardhome'
        adguard.write_text('#!/bin/sh\necho "adguardhome $*" >> "$PILOT_TEST_LOG/mutation.log"\n')
        os.chmod(adguard, 0o755)
        (root / 'tmp/luci-indexcache.1').write_text('cache')
        (root / 'tmp/luci-modulecache/a').write_text('cache')
        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(root),
            'PATH': str(bin_dir),
            'PILOT_TEST_LOG': str(log),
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

    def assert_no_mutation(self, root, log, config=CONFIG):
        self.assertEqual((root / 'etc/adguardhome/adguardhome.yaml').read_text(), config)
        self.assertFalse((log / 'mutation.log').exists())

    def write_access(self, root, managed=True):
        private = root / 'etc/easywrt-protection'
        private.mkdir(parents=True, exist_ok=True)
        private.chmod(0o700)
        access = private / 'access.json'
        access.write_text('{"user":"easywrt_x","password":"secret","managed":%s}\n'
                          % ('true' if managed else 'false'))
        return access

    def test_install_upgrade_and_post_remove_only_reload_luci(self):
        for action in ('install', 'upgrade', 'post-remove'):
            with self.subTest(action=action):
                root, log, env, wrapper = self.make_root()
                result = self.run_hook(action, env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('reload', (log / 'rpcd.log').read_text())
                self.assertFalse((root / 'tmp/luci-indexcache.1').exists())
                self.assertFalse((root / 'tmp/luci-modulecache/a').exists())
                self.assertFalse((root / 'etc/easywrt-protection').exists())
                self.assert_no_mutation(root, log)
                if action == 'upgrade':
                    self.assertIn('updated', result.stderr)
                else:
                    self.assertNotIn('updated', result.stderr)

    def test_pre_upgrade_is_a_noop(self):
        root, log, env, wrapper = self.make_root()
        result = self.run_hook('pre-upgrade', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(list(log.iterdir()), [])
        self.assertTrue((root / 'tmp/luci-indexcache.1').exists())
        self.assertTrue((root / 'tmp/luci-modulecache/a').exists())
        self.assert_no_mutation(root, log)

    def test_remove_without_access_preserves_daemon_and_config(self):
        root, log, env, wrapper = self.make_root()
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_no_mutation(root, log)
        self.assertFalse((log / 'rpcd.log').exists())
        self.assertTrue((root / 'tmp/luci-indexcache.1').exists())
        self.assertFalse((root / 'etc/easywrt-protection').exists())
        result = self.run_hook('post-remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('reload', (log / 'rpcd.log').read_text())
        self.assertFalse((root / 'tmp/luci-indexcache.1').exists())
        self.assert_no_mutation(root, log)

    def test_remove_refuses_saved_or_managed_access_with_recovery(self):
        for managed in (True, False):
            with self.subTest(managed=managed):
                root, log, env, wrapper = self.make_root()
                access = self.write_access(root, managed)
                before = access.read_bytes()
                result = self.run_hook('remove', env, wrapper)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('cannot remove the AdGuard Home integration', result.stderr)
                if managed:
                    self.assertIn('disconnect EasyWRT', result.stderr)
                else:
                    self.assertIn('forget the saved login', result.stderr)
                self.assertIn('start its service and retry', result.stderr)
                self.assertEqual(access.read_bytes(), before)
                self.assert_no_mutation(root, log)
                self.assertFalse((log / 'rpcd.log').exists())

    def test_remove_refuses_unfinished_account_transaction(self):
        root, log, env, wrapper = self.make_root()
        lock = root / 'etc/easywrt-protection/.account-lock'
        lock.mkdir(parents=True)
        result = self.run_hook('remove', env, wrapper)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('account change did not finish', result.stderr)
        self.assertIn('.account-lock', result.stderr)
        self.assert_no_mutation(root, log)

    def test_remove_refuses_unreadable_or_non_file_config(self):
        cases = ['directory', 'broken-symlink']
        if hasattr(os, 'geteuid') and os.geteuid() != 0:
            cases.append('unreadable')
        for case in cases:
            with self.subTest(case=case):
                root, log, env, wrapper = self.make_root()
                cfg = root / 'etc/adguardhome/adguardhome.yaml'
                if case == 'directory':
                    cfg.unlink()
                    cfg.mkdir()
                elif case == 'broken-symlink':
                    cfg.unlink()
                    os.symlink(str(root / 'missing-yaml'), cfg)
                else:
                    cfg.chmod(0)
                try:
                    result = self.run_hook('remove', env, wrapper)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('configuration could not be checked', result.stderr)
                    self.assertTrue(cfg.exists() or cfg.is_symlink())
                    self.assertFalse((log / 'mutation.log').exists())
                    self.assertFalse((log / 'rpcd.log').exists())
                    self.assertFalse((root / 'etc/easywrt-protection').exists())
                finally:
                    if cfg.is_file():
                        cfg.chmod(0o600)

    def test_remove_with_missing_config_and_service_is_noop(self):
        root, log, env, wrapper = self.make_root()
        (root / 'etc/adguardhome/adguardhome.yaml').unlink()
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((root / 'etc/adguardhome/adguardhome.yaml').exists())
        self.assertFalse((log / 'mutation.log').exists())
        self.assertFalse((log / 'rpcd.log').exists())

    def test_remove_refuses_easywrt_account_left_in_config(self):
        root, log, env, wrapper = self.make_root()
        cfg = ('http:\n  address: 0.0.0.0:3081\nusers:\n'
               f'  - name: {MANAGED_USER}\n    password: $2a$10$' + 'A' * 53 +
               '\ndns:\n  port: 53\n')
        (root / 'etc/adguardhome/adguardhome.yaml').write_text(cfg)
        result = self.run_hook('remove', env, wrapper)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('EasyWRT-created AdGuard Home account is still present', result.stderr)
        self.assertIn('configuration backup', result.stderr)
        self.assert_no_mutation(root, log, cfg)

    def test_offline_root_does_nothing_when_sourced_or_executed(self):
        for sourced in (True, False):
            with self.subTest(sourced=sourced):
                root, log, env, wrapper = self.make_root()
                access = self.write_access(root, True)
                offline_env = env.copy()
                offline_env['IPKG_INSTROOT'] = str(root.parent / 'offline')
                if sourced:
                    result = self.run_hook('remove', offline_env, wrapper)
                else:
                    result = self.run_hook_direct('remove', offline_env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(list(log.iterdir()), [])
                self.assertTrue(access.exists())
                self.assertTrue((root / 'tmp/luci-indexcache.1').exists())
                self.assert_no_mutation(root, log)

    def test_unknown_action_fails(self):
        _, log, env, wrapper = self.make_root()
        result = self.run_hook('bogus', env, wrapper)
        self.assertEqual(result.returncode, 2)
        self.assertIn('unknown action', result.stderr)
        self.assertEqual(list(log.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
