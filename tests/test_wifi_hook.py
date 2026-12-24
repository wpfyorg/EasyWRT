"""Exercise the isolated Wi-Fi pilot lifecycle hook with temp roots."""
from pathlib import Path
import os
import shlex
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / 'packaging/pilot/wifi-hook.sh'


class PilotWifiHookTest(unittest.TestCase):
    def make_root(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'root'
        bin_dir = Path(tmp.name) / 'bin'
        log = Path(tmp.name) / 'log'
        root.mkdir()
        bin_dir.mkdir()
        log.mkdir()
        rm = shutil.which('rm')
        self.assertIsNotNone(rm)
        os.symlink(rm, bin_dir / 'rm')
        for command in ('uci', 'wifi', 'iw', 'ubus', 'opkg', 'apk'):
            script = bin_dir / command
            script.write_text(f'#!/bin/sh\necho "{command} $*" >> "$PILOT_TEST_LOG/mutation.log"\nexit 1\n')
            os.chmod(script, 0o755)
        for directory in ('etc/config', 'etc/init.d', 'tmp/luci-modulecache'):
            (root / directory).mkdir(parents=True)
        (root / 'etc/config/wireless').write_text(
            "config wifi-device 'radio0'\n\toption channel '36'\n\toption htmode 'VHT80'\n")
        rpcd = root / 'etc/init.d/rpcd'
        rpcd.write_text('#!/bin/sh\necho "rpcd $*" >> "$PILOT_TEST_LOG/rpcd.log"\n')
        os.chmod(rpcd, 0o755)
        for name in ('network', 'wireless'):
            script = root / 'etc/init.d' / name
            script.write_text(f'#!/bin/sh\necho "{name} $*" >> "$PILOT_TEST_LOG/mutation.log"\n')
            os.chmod(script, 0o755)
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

    def assert_preserved(self, root, log):
        self.assertEqual((root / 'etc/config/wireless').read_text(),
                         "config wifi-device 'radio0'\n\toption channel '36'\n\toption htmode 'VHT80'\n")
        self.assertFalse((log / 'mutation.log').exists())

    def test_actions_reload_luci_without_touching_wireless_config(self):
        for action in ('install', 'upgrade', 'remove', 'post-remove'):
            with self.subTest(action=action):
                root, log, env, wrapper = self.make_root()
                result = self.run_hook(action, env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('reload', (log / 'rpcd.log').read_text())
                self.assertFalse((root / 'tmp/luci-indexcache.1').exists())
                self.assertFalse((root / 'tmp/luci-modulecache/a').exists())
                self.assert_preserved(root, log)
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
        self.assert_preserved(root, log)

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
                self.assert_preserved(root, log)

    def test_unknown_action_fails(self):
        _, log, env, wrapper = self.make_root()
        result = self.run_hook('bogus', env, wrapper)
        self.assertEqual(result.returncode, 2)
        self.assertIn('unknown action', result.stderr)
        self.assertEqual(list(log.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
