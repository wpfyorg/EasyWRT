"""Exercise the isolated Speed Test pilot lifecycle hook with temp roots."""
from pathlib import Path
import os
import shlex
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / 'packaging/pilot/addon-hook.sh'
MULTIAP_HOOK = ROOT / 'packaging/pilot/multiap-hook.sh'
COMMANDS = ('awk', 'cmp', 'cat', 'cp', 'rm', 'mkdir', 'chmod', 'tr', 'grep', 'mv',
            'date', 'stat', 'sed', 'head')


class PilotHookTest(unittest.TestCase):
    def make_root(self, *, curl=True, socket=True):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'root'
        bin_dir = Path(tmp.name) / 'bin'
        log = Path(tmp.name) / 'log'
        root.mkdir()
        bin_dir.mkdir()
        log.mkdir()
        for name in COMMANDS:
            path = shutil.which(name)
            self.assertIsNotNone(path, name)
            os.symlink(path, bin_dir / name)
        (bin_dir / 'sleep').write_text(
            '#!/bin/sh\n'
            'echo "sleep $*" >> "$PILOT_TEST_LOG/sleep.log"\n'
            'exit 0\n')
        os.chmod(bin_dir / 'sleep', 0o755)
        # Guard: the hook must edit the isolated crontab file itself, never
        # invoke the host crontab command.
        (bin_dir / 'crontab').write_text(
            '#!/bin/sh\n'
            'echo "crontab $*" >> "$PILOT_TEST_LOG/crontab.log"\n'
            'exit 1\n')
        os.chmod(bin_dir / 'crontab', 0o755)
        if curl:
            (bin_dir / 'curl').write_text('#!/bin/sh\nexit 0\n')
            os.chmod(bin_dir / 'curl', 0o755)

        for directory in ('etc/config', 'etc/cortex', 'etc/crontabs', 'etc/init.d',
                          'usr/sbin', 'usr/lib/ucode', 'tmp'):
            (root / directory).mkdir(parents=True)
        config = root / 'etc/config/cortex-speedtest'
        config.write_text("config schedule 'schedule'\n\toption enabled '0'\n")
        history = root / 'etc/cortex/speedtest.jsonl'
        history.write_text('{"id":"one","down":100}\n')
        if socket:
            (root / 'usr/lib/ucode/socket.so').write_bytes(b'socket')
        init = root / 'etc/init.d/cortex-speedtest'
        init.write_text('#!/bin/sh\necho "init $*" >> "$PILOT_TEST_LOG/init.log"\n')
        os.chmod(init, 0o755)
        rpcd = root / 'etc/init.d/rpcd'
        rpcd.write_text('#!/bin/sh\necho "rpcd $*" >> "$PILOT_TEST_LOG/rpcd.log"\n')
        os.chmod(rpcd, 0o755)
        speedtest = root / 'usr/sbin/cortex-speedtest'
        speedtest.write_text(
            '#!/bin/sh\n'
            'echo "speedtest $*" >> "$PILOT_TEST_LOG/speedtest.log"\n'
            'if [ "${1:-}" = cron ] && [ -f "$EASYWRT_ROOT/etc/crontabs/root" ]; then\n'
            '  awk \'!/# cortex-speedtest[[:space:]]*$/\' "$EASYWRT_ROOT/etc/crontabs/root" > "$EASYWRT_ROOT/etc/crontabs/root.tmp"\n'
            '  if ! cmp -s "$EASYWRT_ROOT/etc/crontabs/root" "$EASYWRT_ROOT/etc/crontabs/root.tmp"; then\n'
            '    mv "$EASYWRT_ROOT/etc/crontabs/root.tmp" "$EASYWRT_ROOT/etc/crontabs/root"\n'
            '  fi\n'
            '  rm -f "$EASYWRT_ROOT/etc/crontabs/root.tmp"\n'
            'fi\n')
        os.chmod(speedtest, 0o755)
        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(root),
            'PATH': str(bin_dir),
            'PILOT_TEST_LOG': str(log),
        })
        wrapper = Path(tmp.name) / 'hook-wrapper.sh'
        wrapper.write_text(
            '#!/bin/sh\n'
            'kill() {\n'
            '    echo "kill $*" >> "$PILOT_TEST_LOG/kill.log"\n'
            '    if [ "${1:-}" = "-0" ]; then\n'
            '        /bin/kill -0 "$2" 2>/dev/null\n'
            '        return $?\n'
            '    fi\n'
            '    rm -rf "$EASYWRT_ROOT/proc/$1"\n'
            '}\n'
            f'. {shlex.quote(str(HOOK))}\n')
        os.chmod(wrapper, 0o755)
        return root, bin_dir, log, env, wrapper

    def run_hook(self, action, env, wrapper=None):
        if wrapper is None:
            wrapper = Path(env['EASYWRT_ROOT']).parent / 'hook-wrapper.sh'
        return subprocess.run(['/bin/sh', str(wrapper), action], env=env,
                              capture_output=True, text=True)

    def run_hook_direct(self, action, env):
        return subprocess.run(['/bin/sh', str(HOOK), action], env=env,
                              capture_output=True, text=True)

    def write_crontab(self, root, text):
        (root / 'etc/crontabs/root').write_text(text)

    def read_crontab(self, root):
        return (root / 'etc/crontabs/root').read_text()

    def test_install_and_upgrade_with_tools(self):
        root, _, log, env, wrapper = self.make_root()
        original = ('*/5 * * * * /bin/keep # other\n'
                    '0 3 * * * /usr/sbin/cortex-speedtest start --trigger schedule >/dev/null 2>&1 # cortex-speedtest\n')
        self.write_crontab(root, original)
        config = (root / 'etc/config/cortex-speedtest').read_bytes()
        history = (root / 'etc/cortex/speedtest.jsonl').read_bytes()

        result = self.run_hook('install', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('enable', (log / 'init.log').read_text())
        self.assertIn('cron', (log / 'speedtest.log').read_text())
        self.assertIn('reload', (log / 'rpcd.log').read_text())
        self.assertEqual(self.read_crontab(root), '*/5 * * * * /bin/keep # other\n')
        self.assertEqual((root / 'etc/config/cortex-speedtest').read_bytes(), config)
        self.assertEqual((root / 'etc/cortex/speedtest.jsonl').read_bytes(), history)
        self.assertFalse((log / 'crontab.log').exists())

        result = self.run_hook('upgrade', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((log / 'init.log').read_text().count('enable'), 2)
        self.assertEqual((log / 'speedtest.log').read_text().count('cron'), 2)
        self.assertEqual(self.read_crontab(root), '*/5 * * * * /bin/keep # other\n')
        self.assertEqual((root / 'etc/config/cortex-speedtest').read_bytes(), config)
        self.assertEqual((root / 'etc/cortex/speedtest.jsonl').read_bytes(), history)
        self.assertFalse((root / 'var/run/easywrt/.easywrt-speedtest-config').exists())
        self.assertFalse((log / 'crontab.log').exists())

    def test_install_without_tools_disables_and_cleans_tag(self):
        for curl, socket in ((False, True), (True, False)):
            with self.subTest(curl=curl, socket=socket):
                root, _, log, env, wrapper = self.make_root(curl=curl, socket=socket)
                self.write_crontab(root,
                    '*/5 * * * * /bin/keep # other\n'
                    '0 3 * * * cmd # cortex-speedtest\n')
                config = (root / 'etc/config/cortex-speedtest').read_bytes()
                history = (root / 'etc/cortex/speedtest.jsonl').read_bytes()
                result = self.run_hook('install', env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('unavailable', result.stderr)
                init_log = (log / 'init.log').read_text()
                self.assertIn('disable', init_log)
                self.assertNotIn('enable', init_log)
                self.assertFalse((log / 'speedtest.log').exists())
                self.assertEqual(self.read_crontab(root), '*/5 * * * * /bin/keep # other\n')
                self.assertEqual((root / 'etc/config/cortex-speedtest').read_bytes(), config)
                self.assertEqual((root / 'etc/cortex/speedtest.jsonl').read_bytes(), history)
                self.assertFalse((log / 'crontab.log').exists())

    def test_remove_cancels_active_test_and_preserves_unrelated_cron(self):
        root, _, log, env, wrapper = self.make_root()
        run = root / 'tmp/cortex-speedtest'
        run.mkdir()
        (run / 'status.json').write_text('{"state":"running","job":"j"}')
        (run / 'pid').write_text('4242')
        proc = root / 'proc/4242'
        proc.mkdir(parents=True)
        (proc / 'cmdline').write_bytes(b'/usr/sbin/cortex-speedtest\0run\0')
        self.write_crontab(root,
            '* * * * * /bin/keep # other\n'
            '0 3 * * * cmd # cortex-speedtest\n'
            '* * * * * echo \'# cortex-speedtest\' trailing\n'
            '# cortex-speedtest\n')
        config = (root / 'etc/config/cortex-speedtest').read_bytes()
        history = (root / 'etc/cortex/speedtest.jsonl').read_bytes()
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((run / 'cancel').exists())
        self.assertIn('kill 4242', (log / 'kill.log').read_text())
        init_log = (log / 'init.log').read_text()
        self.assertIn('stop', init_log)
        self.assertIn('disable', init_log)
        self.assertEqual(self.read_crontab(root),
            '* * * * * /bin/keep # other\n'
            '* * * * * echo \'# cortex-speedtest\' trailing\n')
        self.assertEqual((root / 'etc/config/cortex-speedtest').read_bytes(), config)
        self.assertEqual((root / 'etc/cortex/speedtest.jsonl').read_bytes(), history)
        self.assertFalse((log / 'crontab.log').exists())

    def test_cancel_graceful_exit_skips_signal(self):
        root, bin_dir, log, env, wrapper = self.make_root()
        run = root / 'tmp/cortex-speedtest'
        run.mkdir()
        (run / 'status.json').write_text('{"state":"running","job":"j"}')
        (run / 'pid').write_text('4242')
        proc = root / 'proc/4242'
        proc.mkdir(parents=True)
        (proc / 'cmdline').write_bytes(b'/usr/sbin/cortex-speedtest\0run\0')
        (bin_dir / 'sleep').write_text('#!/bin/sh\nrm -rf "$EASYWRT_ROOT/proc/4242"\n')
        os.chmod(bin_dir / 'sleep', 0o755)
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((run / 'cancel').exists())
        self.assertFalse((log / 'kill.log').exists())

    def test_remove_ignores_reused_or_unrelated_pid(self):
        cases = (
            b'/bin/sleep\0 300\0',
            b'/usr/sbin/cortex-speedtest\0status\0',
            b'/usr/sbin/other\0run\0',
        )
        for cmdline in cases:
            with self.subTest(cmdline=cmdline):
                root, _, log, env, wrapper = self.make_root()
                run = root / 'tmp/cortex-speedtest'
                run.mkdir()
                (run / 'status.json').write_text('{"state":"running","job":"j"}')
                (run / 'pid').write_text('4242')
                (run / 'cancel').write_text('stale')
                proc = root / 'proc/4242'
                proc.mkdir(parents=True)
                (proc / 'cmdline').write_bytes(cmdline)
                self.write_crontab(root, '* * * * * /bin/keep # other\n')
                result = self.run_hook('remove', env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse((run / 'cancel').exists())
                self.assertFalse((log / 'kill.log').exists())
                self.assertFalse((log / 'sleep.log').exists())
                self.assertFalse((log / 'crontab.log').exists())

    def test_offline_root_does_nothing_when_sourced_or_executed(self):
        for sourced in (True, False):
            with self.subTest(sourced=sourced):
                root, _, log, env, wrapper = self.make_root()
                self.write_crontab(root,
                    '*/5 * * * * /bin/keep # other\n'
                    '0 3 * * * cmd # cortex-speedtest\n')
                crontab = self.read_crontab(root)
                run = root / 'tmp/cortex-speedtest'
                run.mkdir()
                (run / 'status.json').write_text('{"state":"running","job":"j"}')
                (run / 'pid').write_text('4242')
                proc = root / 'proc/4242'
                proc.mkdir(parents=True)
                (proc / 'cmdline').write_bytes(b'/usr/sbin/cortex-speedtest\0run\0')
                offline_env = env.copy()
                offline_env['IPKG_INSTROOT'] = str(root.parent / 'offline')
                if sourced:
                    result = self.run_hook('remove', offline_env, wrapper)
                else:
                    result = self.run_hook_direct('remove', offline_env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.read_crontab(root), crontab)
                self.assertFalse((run / 'cancel').exists())
                self.assertFalse((root / 'var/run/easywrt/.easywrt-speedtest-config').exists())
                self.assertFalse((log / 'init.log').exists())
                self.assertFalse((log / 'rpcd.log').exists())
                self.assertFalse((log / 'kill.log').exists())
                self.assertFalse((log / 'crontab.log').exists())

    def test_cron_cleanup_failure_is_reported(self):
        root, bin_dir, log, env, wrapper = self.make_root()
        crontab = ('*/5 * * * * /bin/keep # other\n'
                   '0 3 * * * cmd # cortex-speedtest\n')
        self.write_crontab(root, crontab)
        awk = bin_dir / 'awk'
        awk.unlink()
        awk.write_text('#!/bin/sh\nexit 1\n')
        os.chmod(awk, 0o755)
        result = self.run_hook('remove', env, wrapper)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('could not update the Speed Test schedule', result.stderr)
        self.assertEqual(self.read_crontab(root), crontab)
        self.assertEqual(list((root / 'etc/crontabs').glob('root.easywrt.*')), [])
        self.assertFalse((log / 'crontab.log').exists())

    def test_remove_skips_cron_cleanup_when_tag_is_absent(self):
        root, bin_dir, log, env, wrapper = self.make_root()
        self.write_crontab(root, '*/5 * * * * /bin/keep # other\n')
        awk = bin_dir / 'awk'
        awk.unlink()
        awk.write_text('#!/bin/sh\nexit 1\n')
        os.chmod(awk, 0o755)
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((log / 'crontab.log').exists())
        self.assertEqual(self.read_crontab(root), '*/5 * * * * /bin/keep # other\n')

    def test_post_remove_restores_config_and_keeps_history(self):
        root, _, log, env, wrapper = self.make_root()
        self.write_crontab(root, '*/5 * * * * /bin/keep # other\n')
        config = (root / 'etc/config/cortex-speedtest').read_bytes()
        history = (root / 'etc/cortex/speedtest.jsonl').read_bytes()
        self.assertEqual(self.run_hook('remove', env, wrapper).returncode, 0)
        (root / 'etc/config/cortex-speedtest').unlink()
        (root / 'tmp/luci-indexcache.1').write_text('cache')
        (root / 'tmp/luci-modulecache').mkdir()
        (root / 'tmp/luci-modulecache/a').write_text('cache')
        result = self.run_hook('post-remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((root / 'etc/config/cortex-speedtest').read_bytes(), config)
        self.assertEqual((root / 'etc/cortex/speedtest.jsonl').read_bytes(), history)
        self.assertFalse((root / 'tmp/luci-indexcache.1').exists())
        self.assertFalse((root / 'tmp/luci-modulecache/a').exists())
        self.assertIn('reload', (log / 'rpcd.log').read_text())
        self.assertFalse((root / 'var/run/easywrt/.easywrt-speedtest-config').exists())

    def test_post_remove_keeps_backup_when_restore_fails(self):
        root, bin_dir, log, env, wrapper = self.make_root()
        self.write_crontab(root, '*/5 * * * * /bin/keep # other\n')
        config_path = root / 'etc/config/cortex-speedtest'
        original = config_path.read_bytes()
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        backup = root / 'var/run/easywrt/.easywrt-speedtest-config'
        self.assertEqual(backup.read_bytes(), original)
        config_path.unlink()
        cp = bin_dir / 'cp'
        cp.unlink()
        cp.write_text('#!/bin/sh\nfor last; do :; done\nprintf partial > "$last"\nexit 1\n')
        cp.chmod(0o755)
        result = self.run_hook('post-remove', env, wrapper)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('could not restore Speed Test settings', result.stderr)
        self.assertEqual(backup.read_bytes(), original)
        self.assertFalse(config_path.exists())
        self.assertEqual(list(config_path.parent.glob('cortex-speedtest.easywrt.*')), [])

        cp.unlink()
        os.symlink(shutil.which('cp'), cp)
        result = self.run_hook('post-remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(config_path.read_bytes(), original)
        self.assertFalse(backup.exists())

    def test_deferred_reload_guards_stale_worker_and_locks(self):
        root, bin_dir, log, env, wrapper = self.make_root()
        (root / 'proc').mkdir()
        (root / 'var/lock').mkdir(parents=True)
        (root / 'var/run/easywrt').mkdir(parents=True)
        sleep = bin_dir / 'sleep'
        sleep.unlink()
        sleep.write_text('#!/bin/sh\nexec /bin/sleep 0.05\n')
        sleep.chmod(0o755)
        env['EASYWRT_RPCD_DEFER'] = '1'
        worker = root / 'var/run/easywrt/.easywrt-rpcd-reload.worker'
        marker = root / 'var/run/easywrt/.easywrt-rpcd-reload'
        lock = root / 'var/lock/easywrt-addons.lock'
        reload_log = log / 'rpcd.log'

        def wait_reload(count, timeout=5):
            deadline = time.time() + timeout
            while time.time() < deadline:
                if reload_log.exists() and reload_log.read_text().count('reload') >= count:
                    return True
                time.sleep(0.02)
            return False

        def wait_worker_gone(timeout=5):
            deadline = time.time() + timeout
            while worker.exists() and time.time() < deadline:
                time.sleep(0.02)
            return not worker.exists()

        # A stale worker directory with a dead PID must not strand reloads.
        worker.mkdir()
        (worker / 'pid').write_text('999999')
        live_pid = 4242
        (root / 'proc' / str(live_pid)).mkdir()
        lock.mkdir()
        (lock / 'owner').write_text(f'addon:{live_pid}:1')
        result = self.run_hook('post-remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        time.sleep(0.2)
        self.assertFalse(reload_log.exists())
        self.assertTrue(worker.exists())
        (lock / 'owner').unlink()
        lock.rmdir()
        self.assertTrue(wait_reload(1), 'reload did not run after live lock release')
        self.assertTrue(wait_worker_gone())
        self.assertFalse(marker.exists())

        # A stale lock owned by a dead process must not starve reload.
        (root / 'proc' / str(live_pid)).rmdir()
        lock.mkdir()
        (lock / 'owner').write_text('addon:999999:1')
        result = self.run_hook('post-remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(wait_reload(2), 'stale addon lock starved reload')
        self.assertTrue(wait_worker_gone())

        # An aged ownerless lock is also treated as stale.
        (lock / 'owner').unlink()
        old = time.time() - 60
        os.utime(lock, (old, old))
        result = self.run_hook('post-remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(wait_reload(3), 'stale ownerless lock starved reload')
        self.assertTrue(wait_worker_gone())

    def test_deferred_reload_coalesces_requests_while_locked(self):
        root, bin_dir, log, env, wrapper = self.make_root()
        (root / 'proc').mkdir()
        (root / 'var/lock').mkdir(parents=True)
        (root / 'var/run/easywrt').mkdir(parents=True)
        sleep = bin_dir / 'sleep'
        sleep.unlink()
        sleep.write_text('#!/bin/sh\nexec /bin/sleep 0.05\n')
        sleep.chmod(0o755)
        env['EASYWRT_RPCD_DEFER'] = '1'
        lock = root / 'var/lock/easywrt-addons.lock'
        (root / 'proc/4242').mkdir()
        lock.mkdir()
        (lock / 'owner').write_text('addon:4242:1')
        for _ in range(2):
            result = self.run_hook('post-remove', env, wrapper)
            self.assertEqual(result.returncode, 0, result.stderr)
        time.sleep(0.2)
        self.assertFalse((log / 'rpcd.log').exists())
        (lock / 'owner').unlink()
        lock.rmdir()
        reload_log = log / 'rpcd.log'
        deadline = time.time() + 5
        while time.time() < deadline and not reload_log.exists():
            time.sleep(0.02)
        self.assertTrue(reload_log.exists())
        time.sleep(0.2)
        self.assertEqual(reload_log.read_text().count('reload'), 1)
        worker = root / 'var/run/easywrt/.easywrt-rpcd-reload.worker'
        deadline = time.time() + 5
        while worker.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertFalse(worker.exists())

    def test_private_dir_rejects_symlinked_marker_and_backup(self):
        root, _, log, env, wrapper = self.make_root()
        (root / 'var/run/easywrt').mkdir(parents=True)
        victim = root / 'etc/config/victim'
        victim.write_text('keep\n')
        (root / 'var/run/easywrt/.easywrt-rpcd-reload').symlink_to(victim)
        env['EASYWRT_RPCD_DEFER'] = '1'
        result = self.run_hook('post-remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(victim.read_text(), 'keep\n')
        self.assertEqual((root / 'var/run/easywrt').stat().st_mode & 0o777, 0o700)

        (root / 'var/run/easywrt/.easywrt-speedtest-config').symlink_to(victim)
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(victim.read_text(), 'keep\n')

    def test_mismatched_done_job_keeps_fresh_lock_busy(self):
        root, bin_dir, log, env, wrapper = self.make_root()
        (root / 'proc').mkdir()
        (root / 'var/lock').mkdir(parents=True)
        sleep = bin_dir / 'sleep'
        sleep.unlink()
        sleep.write_text('#!/bin/sh\nexec /bin/sleep 0.05\n')
        sleep.chmod(0o755)
        env['EASYWRT_RPCD_DEFER'] = '1'
        lock = root / 'var/lock/easywrt-addons.lock'
        lock.mkdir()
        (lock / 'owner').write_text('job:mine')
        job = root / 'tmp/easywrt-update/job.json'
        job.parent.mkdir(parents=True)
        job.write_text('{"id":"other","done":true}\n')
        result = self.run_hook('post-remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        time.sleep(0.2)
        self.assertFalse((log / 'rpcd.log').exists())
        job.write_text('{"id":"mine","done":true}\n')
        deadline = time.time() + 5
        while time.time() < deadline and not (log / 'rpcd.log').exists():
            time.sleep(0.02)
        self.assertTrue((log / 'rpcd.log').exists())

    def test_fresh_pidless_worker_schedules_retry(self):
        root, bin_dir, log, env, wrapper = self.make_root()
        (root / 'proc').mkdir()
        (root / 'var/run/easywrt').mkdir(parents=True)
        sleep = bin_dir / 'sleep'
        sleep.unlink()
        sleep.write_text('#!/bin/sh\nexec /bin/sleep 0.05\n')
        sleep.chmod(0o755)
        env['EASYWRT_RPCD_DEFER'] = '1'
        worker = root / 'var/run/easywrt/.easywrt-rpcd-reload.worker'
        worker.mkdir()
        result = self.run_hook('post-remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        time.sleep(0.2)
        self.assertTrue(worker.exists(), 'fresh pidless worker lost its grace period')
        self.assertFalse((log / 'rpcd.log').exists())
        worker.rmdir()
        reload_log = log / 'rpcd.log'
        deadline = time.time() + 5
        while time.time() < deadline and not reload_log.exists():
            time.sleep(0.02)
        self.assertTrue(reload_log.exists(), 'skipped request had no scheduled retry')

    def test_pre_upgrade_is_a_noop(self):
        root, _, log, env, wrapper = self.make_root()
        crontab = '0 3 * * * cmd # cortex-speedtest\n'
        self.write_crontab(root, crontab)
        result = self.run_hook('pre-upgrade', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.read_crontab(root), crontab)
        self.assertEqual(list(log.iterdir()), [])

    def test_unknown_action_fails(self):
        _, _, _, env, wrapper = self.make_root()
        result = self.run_hook('bogus', env, wrapper)
        self.assertEqual(result.returncode, 2)
        self.assertIn('unknown action', result.stderr)


class PilotMultiAPHookTest(unittest.TestCase):
    def make_root(self, *, poll=True, ssh=True, keygen=True, init=True, rpcd=True):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'root'
        bin_dir = Path(tmp.name) / 'bin'
        log = Path(tmp.name) / 'log'
        root.mkdir()
        bin_dir.mkdir()
        log.mkdir()
        for name in ('rm', 'awk'):
            path = shutil.which(name)
            self.assertIsNotNone(path, name)
            os.symlink(path, bin_dir / name)
        # Guard: the hook must never touch the host crontab or host services.
        (bin_dir / 'crontab').write_text(
            '#!/bin/sh\n'
            'echo "crontab $*" >> "$PILOT_TEST_LOG/crontab.log"\n'
            'exit 1\n')
        os.chmod(bin_dir / 'crontab', 0o755)

        for directory in ('etc/config', 'etc/init.d', 'usr/libexec', 'usr/bin',
                          'etc/easywrt-aps/abcdef123456', 'tmp/easywrt-aps',
                          'tmp/luci-modulecache'):
            (root / directory).mkdir(parents=True)
        trust = root / 'etc/easywrt-aps/abcdef123456'
        (trust / 'enabled').write_text('1\n')
        (trust / 'address').write_text('192.168.1.5\n')
        (trust / 'key').write_text('private-key\n')
        (root / 'etc/easywrt-aps/wifi.json').write_text('{"items":[]}\n')
        (root / 'etc/easywrt-aps/groups.json').write_text('{"groups":[]}\n')
        (root / 'tmp/easywrt-aps/abcdef123456.json').write_text('{"online":true}\n')

        if init:
            script = root / 'etc/init.d/easywrt-aps'
            script.write_text('#!/bin/sh\necho "init $*" >> "$PILOT_TEST_LOG/init.log"\n')
            os.chmod(script, 0o755)
        if rpcd:
            script = root / 'etc/init.d/rpcd'
            script.write_text('#!/bin/sh\necho "rpcd $*" >> "$PILOT_TEST_LOG/rpcd.log"\n')
            os.chmod(script, 0o755)
        if poll:
            script = root / 'usr/libexec/easywrt-ap-poll'
            script.write_text('#!/bin/sh\nexit 0\n')
            os.chmod(script, 0o755)
        (root / 'usr/libexec/easywrt-ap-report.uc').write_text('#!/usr/bin/ucode\n')
        for name, enabled in (('ssh', ssh), ('ssh-keygen', keygen)):
            if enabled:
                script = root / 'usr/bin' / name
                script.write_text('#!/bin/sh\nexit 0\n')
                os.chmod(script, 0o755)

        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(root),
            'PATH': str(bin_dir),
            'PILOT_TEST_LOG': str(log),
            'EASYWRT_PILOT_LIB': str(ROOT / 'packaging/pilot/hook-lib.sh'),
        })
        wrapper = Path(tmp.name) / 'hook-wrapper.sh'
        wrapper.write_text('#!/bin/sh\n' f'. {shlex.quote(str(MULTIAP_HOOK))}\n')
        os.chmod(wrapper, 0o755)
        return root, log, env, wrapper

    def run_hook(self, action, env, wrapper):
        return subprocess.run(['/bin/sh', str(wrapper), action], env=env,
                              capture_output=True, text=True)

    def run_hook_direct(self, action, env):
        return subprocess.run(['/bin/sh', str(MULTIAP_HOOK), action], env=env,
                              capture_output=True, text=True)

    def snapshot(self, root):
        base = root / 'etc/easywrt-aps'
        cache = root / 'tmp/easywrt-aps'
        return ({p.relative_to(base).as_posix(): p.read_bytes()
                 for p in sorted(base.rglob('*')) if p.is_file()},
                {p.relative_to(cache).as_posix(): p.read_bytes()
                 for p in sorted(cache.rglob('*')) if p.is_file()})

    def test_install_and_upgrade_enable_polling_and_preserve_state(self):
        root, log, env, wrapper = self.make_root()
        before = self.snapshot(root)
        result = self.run_hook('install', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        init_log = (log / 'init.log').read_text()
        self.assertIn('enable', init_log)
        self.assertIn('restart', init_log)
        self.assertIn('reload', (log / 'rpcd.log').read_text())
        self.assertEqual(self.snapshot(root), before)
        self.assertFalse((log / 'crontab.log').exists())

        result = self.run_hook('upgrade', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('updated', result.stderr)
        self.assertEqual((log / 'init.log').read_text().count('enable'), 2)
        self.assertEqual((log / 'init.log').read_text().count('restart'), 2)
        self.assertEqual(self.snapshot(root), before)
        self.assertFalse((log / 'crontab.log').exists())

    def test_install_without_tools_disables_and_preserves_state(self):
        for missing in ('poll', 'ssh', 'keygen'):
            with self.subTest(missing=missing):
                kwargs = {missing: False}
                root, log, env, wrapper = self.make_root(**kwargs)
                before = self.snapshot(root)
                result = self.run_hook('install', env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('unavailable', result.stderr)
                init_log = (log / 'init.log').read_text()
                self.assertIn('disable', init_log)
                self.assertNotIn('enable', init_log)
                self.assertNotIn('restart', init_log)
                self.assertEqual(self.snapshot(root), before)
                self.assertFalse((log / 'crontab.log').exists())

    def test_polling_failure_is_reported_without_touching_state(self):
        for failing in ('enable', 'restart'):
            with self.subTest(failing=failing):
                root, log, env, wrapper = self.make_root()
                before = self.snapshot(root)
                init = root / 'etc/init.d/easywrt-aps'
                init.write_text(
                    '#!/bin/sh\n'
                    'echo "init $*" >> "$PILOT_TEST_LOG/init.log"\n'
                    f'[ "$1" = {failing} ] && exit 1\n'
                    'exit 0\n')
                init.chmod(0o755)
                result = self.run_hook('install', env, wrapper)
                if failing == 'enable':
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('Multi AP service could not be enabled', result.stderr)
                else:
                    # Optional polling restart failure must not leave the
                    # package unconfigured.
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn('Multi AP polling not started', result.stderr)
                init_log = (log / 'init.log').read_text()
                self.assertIn('enable', init_log)
                self.assertIn('restart', init_log)
                self.assertEqual(self.snapshot(root), before)
                self.assertFalse((log / 'crontab.log').exists())

    def test_remove_stops_disables_and_keeps_trust_and_cache(self):
        root, log, env, wrapper = self.make_root()
        before = self.snapshot(root)
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        init_log = (log / 'init.log').read_text()
        self.assertIn('stop', init_log)
        self.assertIn('disable', init_log)
        self.assertEqual(self.snapshot(root), before)
        self.assertTrue((root / 'etc/easywrt-aps/abcdef123456/enabled').is_file())
        self.assertTrue((root / 'tmp/easywrt-aps/abcdef123456.json').is_file())
        self.assertFalse((log / 'crontab.log').exists())

    def test_post_remove_reloads_luci_and_keeps_state(self):
        root, log, env, wrapper = self.make_root()
        (root / 'tmp/luci-indexcache.1').write_text('cache')
        (root / 'tmp/luci-modulecache/a').write_text('cache')
        before = self.snapshot(root)
        result = self.run_hook('post-remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((root / 'tmp/luci-indexcache.1').exists())
        self.assertFalse((root / 'tmp/luci-modulecache/a').exists())
        self.assertIn('reload', (log / 'rpcd.log').read_text())
        self.assertEqual(self.snapshot(root), before)
        self.assertFalse((log / 'crontab.log').exists())

    def test_pre_upgrade_is_a_noop(self):
        root, log, env, wrapper = self.make_root()
        before = self.snapshot(root)
        result = self.run_hook('pre-upgrade', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(list(log.iterdir()), [])
        self.assertEqual(self.snapshot(root), before)

    def test_migration_and_upgrade_repair_boot_link_with_enrolled_trust(self):
        for enabled in (False, True):
            with self.subTest(enabled=enabled):
                root, log, env, wrapper = self.make_root()
                rc = root / 'etc/rc.d'
                rc.mkdir()
                if enabled:
                    os.symlink('../init.d/easywrt-aps', rc / 'S96easywrt-aps')
                before = self.snapshot(root)
                result = self.run_hook('pre-install', env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse((root / 'tmp/.easywrt-multiap-state').exists())
                result = self.run_hook('install', env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                init_log = (log / 'init.log').read_text() if (log / 'init.log').exists() else ''
                self.assertIn('enable', init_log)
                self.assertIn('restart', init_log)
                self.assertEqual(self.snapshot(root), before)

    def test_migration_disabled_without_trust_keeps_existing_onboarding_disabled(self):
        for state in ('complete', 'skipped'):
            with self.subTest(state=state):
                root, log, env, wrapper = self.make_root()
                (root / 'etc/init.d/easywrt-aps').unlink()
                shutil.rmtree(root / 'etc/easywrt-aps')
                (root / 'etc/config/easywrt').write_text(
                    "config update 'update'\n\toption auto '1'\n"
                    f"\nconfig onboarding 'onboarding'\n\toption state '{state}'\n")
                result = self.run_hook('pre-install', env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse((root / 'tmp/.easywrt-multiap-state').exists())
                init = root / 'etc/init.d/easywrt-aps'
                init.write_text('#!/bin/sh\necho "init $*" >> "$PILOT_TEST_LOG/init.log"\n')
                init.chmod(0o755)
                result = self.run_hook('install', env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                init_log = (log / 'init.log').read_text() if (log / 'init.log').exists() else ''
                self.assertIn('disable', init_log)
                self.assertNotIn('enable', init_log)
                self.assertNotIn('restart', init_log)
                self.assertFalse((root / 'tmp/.easywrt-multiap-state').exists())

    def test_fresh_core_draft_pending_onboarding_without_enrolled_ap_does_not_poll(self):
        for state in ('pending', 'in_progress'):
            with self.subTest(state=state):
                root, log, env, wrapper = self.make_root()
                (root / 'etc/init.d/easywrt-aps').unlink()
                shutil.rmtree(root / 'etc/easywrt-aps')
                (root / 'etc/config/easywrt').write_text(
                    "config update 'update'\n\toption auto '1'\n"
                    f"\nconfig onboarding 'onboarding'\n\toption state '{state}'\n")
                result = self.run_hook('pre-install', env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse((root / 'tmp/.easywrt-multiap-state').exists())
                init = root / 'etc/init.d/easywrt-aps'
                init.write_text('#!/bin/sh\necho "init $*" >> "$PILOT_TEST_LOG/init.log"\n')
                init.chmod(0o755)
                result = self.run_hook('install', env, wrapper)
                self.assertEqual(result.returncode, 0, result.stderr)
                init_log = (log / 'init.log').read_text()
                self.assertIn('disable', init_log)
                self.assertNotIn('enable', init_log)
                self.assertNotIn('restart', init_log)

    def test_offline_root_does_nothing_when_sourced_or_executed(self):
        for sourced in (True, False):
            with self.subTest(sourced=sourced):
                root, log, env, wrapper = self.make_root()
                before = self.snapshot(root)
                offline_env = env.copy()
                offline_env['IPKG_INSTROOT'] = str(root.parent / 'offline')
                if sourced:
                    result = self.run_hook('remove', offline_env, wrapper)
                else:
                    result = self.run_hook_direct('remove', offline_env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.snapshot(root), before)
                self.assertEqual(list(log.iterdir()), [])

    def test_unknown_action_fails(self):
        _, _, env, wrapper = self.make_root()
        result = self.run_hook('bogus', env, wrapper)
        self.assertEqual(result.returncode, 2)
        self.assertIn('unknown action', result.stderr)


class PilotAdGuardOwnershipTest(unittest.TestCase):
    def make_root(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'root'
        bin_dir = Path(tmp.name) / 'bin'
        root.mkdir()
        bin_dir.mkdir()
        for name in ('rm', 'grep'):
            path = shutil.which(name)
            self.assertIsNotNone(path, name)
            os.symlink(path, bin_dir / name)
        (root / 'etc/easywrt').mkdir(parents=True)
        env = os.environ.copy()
        env.update({'EASYWRT_ROOT': str(root), 'PATH': str(bin_dir)})
        return root, env

    def run_hook(self, action, env):
        env = env.copy()
        env['EASYWRT_PILOT_ACTION'] = action
        return subprocess.run(['/bin/sh', str(ROOT / 'packaging/pilot/adguard-hook.sh')],
                              env=env, capture_output=True, text=True)

    def write_ownership(self, root, mode):
        (root / 'etc/easywrt/service-ownership.json').write_text(
            '{"schema":1,"services":{"adguard":{"mode":"%s","origin":"import"},'
            '"usteer":{"mode":"unknown"}}}' % mode)

    def test_remove_refuses_managed_or_connected_ownership(self):
        for mode in ('managed', 'connected'):
            for action in ('remove', 'post-remove'):
                with self.subTest(mode=mode, action=action):
                    root, env = self.make_root()
                    self.write_ownership(root, mode)
                    result = self.run_hook(action, env)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('cannot remove the AdGuard Home integration', result.stderr)
                    self.assertIn('still manages', result.stderr)

    def test_remove_refuses_unfinished_transaction(self):
        for action in ('remove', 'post-remove'):
            with self.subTest(action=action):
                root, env = self.make_root()
                tx = root / 'etc/easywrt/transactions/adguard.json'
                tx.parent.mkdir(parents=True)
                tx.write_text('{"action":"connect"}')
                result = self.run_hook(action, env)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('cannot remove the AdGuard Home integration', result.stderr)
                self.assertIn('did not finish', result.stderr)

    def test_remove_refuses_unreadable_ownership_state(self):
        root, env = self.make_root()
        state = root / 'etc/easywrt/service-ownership.json'
        state.mkdir()
        result = self.run_hook('remove', env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('ownership state could not be checked', result.stderr)

    def test_released_ownership_allows_remove(self):
        root, env = self.make_root()
        self.write_ownership(root, 'unknown')
        result = self.run_hook('remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == '__main__':
    unittest.main()
