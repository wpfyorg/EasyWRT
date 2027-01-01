import gzip
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
HELPER = ROOT / 'overlay/usr/libexec/easywrt-traffic-persist'


class TrafficPersistTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.src = self.root / 'tmp/lib/nlbwmon'
        self.dest = self.root / 'etc/easywrt/nlbwmon'
        self.file = '20261201.db.gz'
        self.src.mkdir(parents=True)
        self.dest.parent.mkdir(parents=True)
        (self.root / 'var').symlink_to('tmp')
        (self.root / 'etc/config').mkdir()
        (self.root / 'etc/config/nlbwmon').touch()
        (self.src / self.file).write_bytes(gzip.compress(b'original'))
        (self.root / 'running').touch()
        (self.root / 'db').write_text('/var/lib/nlbwmon')
        for name, script in {
            'uci': '''case "$1 $2" in
 'changes nlbwmon') echo "${pending:-}";;
 '-q get') case "$3" in
    'nlbwmon.@nlbwmon[0]') echo nlbwmon;;
    'nlbwmon.@nlbwmon[0].database_directory') cat db;;
    'nlbwmon.@nlbwmon[0].commit_interval') echo 24h;;
    *) exit 1;; esac;;
 'set '*) printf %s "${2#*=}" > db;;
 '-q delete') [ -z "${delete_fail:-}" ] || exit 1; : > db;;
 'commit nlbwmon') if [ -n "$rollback_commit_fail" ] && [ "$(cat db)" = /var/lib/nlbwmon ]; then exit 1; fi;;
 *) exit 1;; esac''',
            'service': '''case "$1" in
 enabled) test -z "$disabled";;
 running) echo running >> checks.log; test -f running;;
 stop) rm -f running; echo stop >> service.log
    if [ -n "$stop_hang" ]; then touch "$stop_marker"; exec /bin/sleep 30; fi;;
 start) echo start >> service.log
    if [ -n "$rollback_start_fail" ] && [ "$(cat db)" = /var/lib/nlbwmon ]; then
        : > checks.log
        exit 1
    fi
    touch running;; esac''',
            'nlbw': '''case "$2" in
 commit) test -z "$commit_fail" || exit 1; [ -n "${keep_commit:-}" ] || echo committed | gzip > tmp/lib/nlbwmon/20261201.db.gz;;
 list) if [ -n "${bad_start:-}" ] && grep -q easywrt db; then exit 1; fi
    if [ -n "${bad_ram_start:-}" ] && ! grep -q easywrt db; then exit 1; fi;; esac''',
            'flock': 'exit 0',
            'mv': '''if [ -n "${fail_aside_replace:-}" ]; then
  case "$2" in */nlbwmon.ram) case "$1" in */.nlbwmon.ram.*) exit 1;; esac;; esac
fi
exec /bin/mv "$@"''',
            'sleep': '[ "$1" = 6 ] && exec /bin/sleep 1; exit 0',
        }.items():
            path = self.root / name
            path.write_text('#!/bin/sh\n' + script + '\n')
            path.chmod(0o755)
        self.script = (HELPER.read_text().replace('/etc/init.d/nlbwmon', './service')
                       .replace('/usr/sbin/nlbw', './nlbw').replace('/etc/', str(self.root / 'etc') + '/')
                       .replace('src=/var/', f'src={self.root}/var/').replace('= /tmp/lib/', f'= {self.root}/tmp/lib/')
                       .replace('"${old:-$src}" = "$src"', '"${old:-/var/lib/nlbwmon}" = /var/lib/nlbwmon'))

    def run_helper(self, action, **env):
        return subprocess.run(['sh', '-c', self.script, 'test', action], cwd=self.root,
                              env=dict(env, PATH=f'{self.root}:{os.environ["PATH"]}'),
                              capture_output=True, text=True, timeout=10)

    def enable(self, **env):
        return self.run_helper('enable', **env)

    def disable(self, **env):
        return self.run_helper('disable', **env)

    def test_migrates_committed_history_and_preserves_original(self):
        result = self.enable()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / 'db').read_text(), str(self.dest))
        self.assertEqual(gzip.decompress((self.dest / self.file).read_bytes()), b'committed\n')
        self.assertEqual((self.dest / self.file).read_bytes(), (self.src / self.file).read_bytes())
        self.assertEqual((self.dest / self.file).stat().st_mode & 0o777, 0o600)
        self.assertTrue((self.root / 'running').exists())
        self.assertEqual(self.enable().returncode, 0)

    def test_rejects_disabled_pending_failed_and_external(self):
        for flag in ['disabled', 'pending', 'commit_fail']:
            with self.subTest(flag=flag):
                self.assertNotEqual(self.enable(**{flag: '1'}).returncode, 0)
                self.assertFalse(self.dest.exists())
        (self.root / 'db').write_text('/mnt/external')
        self.assertNotEqual(self.enable().returncode, 0)
        self.assertEqual((self.root / 'db').read_text(), '/mnt/external')

    def test_never_overwrites_or_follows_links(self):
        link = self.src / '20261101.db'
        link.symlink_to(self.root / 'db')
        self.assertNotEqual(self.enable().returncode, 0)
        self.assertFalse(self.dest.exists())
        self.assertTrue((self.root / 'running').exists())
        link.unlink()
        self.dest.symlink_to(self.src)
        self.assertNotEqual(self.enable().returncode, 0)
        self.assertTrue(self.dest.is_symlink())
        self.dest.unlink()
        self.dest.mkdir()
        (self.dest / 'notes.txt').write_text('mine')
        self.assertNotEqual(self.enable().returncode, 0)
        self.assertEqual([p.name for p in self.dest.iterdir()], ['notes.txt'])

    def test_failed_start_restores_ram_configuration_and_keeps_both_copies(self):
        self.assertNotEqual(self.enable(bad_start='1').returncode, 0)
        self.assertEqual((self.root / 'db').read_text(), '/var/lib/nlbwmon')
        self.assertTrue((self.root / 'running').exists())
        self.assertEqual((self.dest / self.file).read_bytes(), (self.src / self.file).read_bytes())

    def test_rollback_checks_health_even_if_restart_fails(self):
        result = self.enable(bad_start='1', rollback_commit_fail='1', rollback_start_fail='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('rollback configuration was not saved', result.stderr)
        self.assertIn('automatic recovery failed', result.stderr)
        self.assertIn('running', (self.root / 'checks.log').read_text())

    def test_rollback_commit_failure_still_restarts_and_reports(self):
        result = self.enable(bad_start='1', rollback_commit_fail='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Check nlbwmon configuration', result.stderr)
        self.assertTrue((self.root / 'running').exists())
        self.assertEqual((self.dest / self.file).read_bytes(), (self.src / self.file).read_bytes())
        self.assertEqual((self.root / 'service.log').read_text().splitlines(),
                         ['stop', 'start', 'stop', 'start'])

    def test_disable_returns_to_ram_and_keeps_saved_copy(self):
        self.assertEqual(self.enable().returncode, 0)
        saved = (self.dest / self.file).read_bytes()
        result = self.disable()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / 'db').read_text(), '')
        self.assertEqual((self.dest / self.file).read_bytes(), saved)
        self.assertEqual((self.src / self.file).read_bytes(), saved)
        self.assertEqual((self.src / self.file).stat().st_mode & 0o777, 0o600)
        self.assertTrue((self.root / 'running').exists())
        self.assertFalse(list((self.root / 'tmp/lib').glob('.nlbwmon.*')))
        self.assertEqual(self.disable().returncode, 1)

    def test_can_be_turned_on_again_and_keeps_the_ram_continuation(self):
        self.assertEqual(self.enable().returncode, 0)
        self.assertEqual(self.disable().returncode, 0)
        (self.dest / '20261101.db.gz').write_bytes(gzip.compress(b'november'))
        # The saved copy is larger, but RAM continued from it after disable.
        big = gzip.compress(bytes(range(256)))
        continued = gzip.compress(b'continued')
        (self.dest / self.file).write_bytes(big)
        (self.src / self.file).write_bytes(continued)
        result = self.enable(keep_commit='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / 'db').read_text(), str(self.dest))
        self.assertEqual(gzip.decompress((self.dest / '20261101.db.gz').read_bytes()), b'november')
        self.assertEqual((self.dest / self.file).read_bytes(), continued)
        self.assertEqual((self.dest.parent / 'nlbwmon.previous' / self.file).read_bytes(), big)
        self.assertTrue((self.dest.parent / 'nlbwmon.previous' / '20261101.db.gz').exists())
        self.assertFalse((self.dest / 'nlbwmon').exists())
        for _ in range(2):
            self.assertEqual(self.disable().returncode, 0)
            self.assertEqual(self.enable(keep_commit='1').returncode, 0)
        self.assertEqual((self.dest / self.file).read_bytes(), continued)

    def test_same_month_after_restart_keeps_saved_and_sets_ram_aside(self):
        self.assertEqual(self.enable().returncode, 0)
        self.assertEqual(self.disable().returncode, 0)
        saved = gzip.compress(b'saved before restart')
        ram = gzip.compress(b'recorded after restart')
        (self.dest / self.file).write_bytes(saved)
        (self.src / self.file).write_bytes(ram)
        (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').unlink()
        result = self.enable(keep_commit='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('RAM history not merged', result.stdout)
        self.assertEqual((self.root / 'db').read_text(), str(self.dest))
        self.assertEqual((self.dest / self.file).read_bytes(), saved)
        aside = self.dest.parent / 'nlbwmon.ram'
        self.assertEqual((aside / self.file).read_bytes(), ram)
        self.assertEqual((self.src / self.file).read_bytes(), ram)
        self.assertTrue((self.root / 'running').exists())
        self.assertFalse(list((self.dest.parent).glob('.nlbwmon.old.*')))

    def test_three_off_restart_on_rounds_keep_only_latest_ram_set(self):
        self.assertEqual(self.enable().returncode, 0)
        saved = gzip.compress(b'saved before restart')
        (self.dest / self.file).write_bytes(saved)
        aside = self.dest.parent / 'nlbwmon.ram'
        for round_no in range(1, 4):
            self.assertEqual(self.disable().returncode, 0)
            ram = gzip.compress(f'recorded after restart {round_no}'.encode())
            (self.src / self.file).write_bytes(ram)
            (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').unlink()
            result = self.enable(keep_commit='1')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('RAM history not merged', result.stdout)
            self.assertEqual((self.root / 'db').read_text(), str(self.dest))
            self.assertEqual((self.dest / self.file).read_bytes(), saved)
            self.assertEqual((aside / self.file).read_bytes(), ram)
            self.assertEqual([p.name for p in aside.iterdir()], [self.file])
            self.assertEqual((self.src / self.file).read_bytes(), ram)
            self.assertTrue((self.root / 'running').exists())
            self.assertFalse(list(self.dest.parent.glob('.nlbwmon.ram.*')))
            self.assertFalse(list(self.dest.parent.glob('.nlbwmon.ramold.*')))

    def test_same_month_different_extension_is_one_active_file(self):
        self.assertEqual(self.enable().returncode, 0)
        self.assertEqual(self.disable().returncode, 0)
        saved = b'saved plain database'
        ram = gzip.compress(b'ram compressed database')
        (self.dest / self.file).unlink()
        (self.dest / '20261201.db').write_bytes(saved)
        (self.src / self.file).write_bytes(ram)
        (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').unlink()
        result = self.enable(keep_commit='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('RAM history not merged', result.stdout)
        self.assertEqual(sorted(p.name for p in self.dest.iterdir()), ['20261201.db'])
        self.assertEqual((self.dest / '20261201.db').read_bytes(), saved)
        self.assertFalse((self.dest / self.file).exists())
        aside = self.dest.parent / 'nlbwmon.ram'
        self.assertEqual((aside / self.file).read_bytes(), ram)
        self.assertEqual(self.disable().returncode, 0)
        (self.src / '20261201.db').unlink()
        continued = gzip.compress(b'ram continued compressed')
        (self.src / self.file).write_bytes(continued)
        result = self.enable(keep_commit='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('RAM history not merged', result.stdout)
        self.assertEqual(sorted(p.name for p in self.dest.iterdir()), [self.file])
        self.assertEqual((self.dest / self.file).read_bytes(), continued)
        self.assertFalse((self.dest / '20261201.db').exists())
        previous = self.dest.parent / 'nlbwmon.previous'
        self.assertEqual((previous / '20261201.db').read_bytes(), saved)

    def test_duplicate_source_periods_are_rejected_without_changes(self):
        self.assertEqual(self.enable().returncode, 0)
        self.assertEqual(self.disable().returncode, 0)
        saved = gzip.compress(b'saved before duplicate')
        (self.dest / self.file).write_bytes(saved)
        (self.src / '20261201.db').write_bytes(b'plain duplicate')
        (self.src / self.file).write_bytes(gzip.compress(b'gzip duplicate'))
        if (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').exists():
            (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').unlink()
        result = self.enable(keep_commit='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Multiple database files for one period', result.stderr)
        self.assertEqual((self.dest / self.file).read_bytes(), saved)
        self.assertTrue((self.src / '20261201.db').exists())
        self.assertTrue((self.src / self.file).exists())
        self.assertTrue((self.root / 'running').exists())

    def test_unsafe_ram_aside_warns_when_no_conflict_omitted_ram(self):
        self.assertEqual(self.enable().returncode, 0)
        self.assertEqual(self.disable().returncode, 0)
        saved = gzip.compress(b'saved before restart')
        (self.dest / self.file).write_bytes(saved)
        aside = self.dest.parent / 'nlbwmon.ram'
        aside.mkdir()
        (aside / 'notes.txt').write_text('mine')
        (self.src / self.file).unlink()
        (self.src / '20261101.db.gz').write_bytes(gzip.compress(b'other ram month'))
        if (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').exists():
            (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').unlink()
        result = self.enable(keep_commit='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('RAM history not merged', result.stdout)
        self.assertIn('earlier RAM copy was not recognized', result.stderr)
        self.assertIn(str(aside), result.stderr)
        self.assertEqual((aside / 'notes.txt').read_text(), 'mine')
        self.assertEqual((self.dest / self.file).read_bytes(), saved)

    def test_saved_duplicate_periods_do_not_replace_ram_aside(self):
        self.assertEqual(self.enable().returncode, 0)
        self.assertEqual(self.disable().returncode, 0)
        saved_plain = b'saved plain duplicate'
        saved_gz = gzip.compress(b'saved compressed duplicate')
        earlier = gzip.compress(b'earlier ram set')
        (self.dest / '20261201.db').write_bytes(saved_plain)
        (self.dest / self.file).write_bytes(saved_gz)
        aside = self.dest.parent / 'nlbwmon.ram'
        aside.mkdir()
        (aside / self.file).write_bytes(earlier)
        (self.src / self.file).unlink()
        (self.src / '20261101.db.gz').write_bytes(gzip.compress(b'other ram month'))
        (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').unlink()
        result = self.enable(keep_commit='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('RAM history not merged', result.stdout)
        self.assertEqual((aside / self.file).read_bytes(), earlier)
        self.assertEqual([p.name for p in aside.iterdir()], [self.file])
        self.assertEqual((self.dest / '20261201.db').read_bytes(), saved_plain)
        self.assertFalse((self.dest / self.file).exists())

    def test_failed_ram_aside_replacement_keeps_earlier_set(self):
        self.assertEqual(self.enable().returncode, 0)
        self.assertEqual(self.disable().returncode, 0)
        saved = gzip.compress(b'saved before restart')
        first = gzip.compress(b'first ram set')
        second = gzip.compress(b'second ram set')
        (self.dest / self.file).write_bytes(saved)
        (self.src / self.file).write_bytes(first)
        (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').unlink()
        result = self.enable(keep_commit='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        aside = self.dest.parent / 'nlbwmon.ram'
        self.assertEqual((aside / self.file).read_bytes(), first)
        self.assertEqual(self.disable().returncode, 0)
        (self.src / self.file).write_bytes(second)
        (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').unlink()
        result = self.enable(keep_commit='1', fail_aside_replace='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.root / 'db').read_text(), '')
        self.assertEqual((self.dest / self.file).read_bytes(), saved)
        self.assertEqual((self.src / self.file).read_bytes(), second)
        self.assertEqual((aside / self.file).read_bytes(), first)
        self.assertTrue((self.root / 'running').exists())
        self.assertFalse(list(self.dest.parent.glob('.nlbwmon.ram.*')))
        self.assertFalse(list(self.dest.parent.glob('.nlbwmon.ramold.*')))
        self.assertFalse(list(self.dest.parent.glob('.nlbwmon.old.*')))

    def test_unsafe_ram_aside_is_left_untouched_and_switch_succeeds(self):
        self.assertEqual(self.enable().returncode, 0)
        self.assertEqual(self.disable().returncode, 0)
        saved = gzip.compress(b'saved before restart')
        (self.dest / self.file).write_bytes(saved)
        aside = self.dest.parent / 'nlbwmon.ram'
        outside = self.root / 'outside'
        outside.write_bytes(b'outside')
        aside.mkdir()
        link = aside / 'link'
        link.symlink_to(outside)
        for round_no in range(1, 3):
            ram = gzip.compress(f'ram {round_no}'.encode())
            (self.src / self.file).write_bytes(ram)
            if (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').exists():
                (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').unlink()
            result = self.enable(keep_commit='1')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('RAM history not merged', result.stdout)
            self.assertNotIn('kept at', result.stdout)
            self.assertEqual((self.root / 'db').read_text(), str(self.dest))
            self.assertEqual((self.dest / self.file).read_bytes(), saved)
            self.assertTrue(link.is_symlink())
            self.assertEqual([p.name for p in aside.iterdir()], ['link'])
            self.assertEqual(outside.read_bytes(), b'outside')
            self.assertEqual(self.disable().returncode, 0)
        link.unlink()
        (aside / 'notes.txt').write_text('mine')
        (self.src / self.file).write_bytes(gzip.compress(b'ram odd'))
        (self.root / 'tmp/lib/.easywrt-nlbwmon-continued').unlink()
        result = self.enable(keep_commit='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('RAM history not merged', result.stdout)
        self.assertNotIn('kept at', result.stdout)
        self.assertEqual((aside / 'notes.txt').read_text(), 'mine')
        self.assertEqual([p.name for p in aside.iterdir()], ['notes.txt'])
        self.assertEqual((self.dest / self.file).read_bytes(), saved)

    def test_failed_enable_restores_saved_copy_and_keeps_previous(self):
        self.assertEqual(self.enable().returncode, 0)
        self.assertEqual(self.disable().returncode, 0)
        self.assertEqual(self.enable().returncode, 0)
        self.assertEqual(self.disable().returncode, 0)
        previous = self.dest.parent / 'nlbwmon.previous'
        old_previous = (previous / self.file).read_bytes()
        saved = gzip.compress(b'saved copy')
        ram = gzip.compress(b'ram continuation')
        (self.dest / self.file).write_bytes(saved)
        (self.src / self.file).write_bytes(ram)
        result = self.enable(bad_start='1', keep_commit='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.root / 'db').read_text(), '')
        self.assertEqual((self.dest / self.file).read_bytes(), saved)
        self.assertEqual((previous / self.file).read_bytes(), old_previous)
        self.assertTrue((self.root / 'running').exists())
        self.assertFalse(list((self.dest.parent).glob('.nlbwmon.old.*')))
        result = self.enable(keep_commit='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.dest / self.file).read_bytes(), ram)
        self.assertEqual((previous / self.file).read_bytes(), saved)

    def test_disable_refuses_when_not_enabled_and_keeps_destination(self):
        self.dest.mkdir()
        (self.dest / self.file).write_bytes(gzip.compress(b'kept'))
        result = self.disable()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.root / 'db').read_text(), '/var/lib/nlbwmon')
        self.assertTrue((self.dest / self.file).exists())
        self.assertTrue((self.root / 'running').exists())

    def test_disable_rejects_hostile_saved_entries_and_keeps_everything(self):
        self.assertEqual(self.enable().returncode, 0)
        saved = (self.dest / self.file).read_bytes()
        (self.root / 'outside').write_bytes(b'outside')
        bad = self.dest / '20261101.db'
        bad.symlink_to(self.root / 'outside')
        result = self.disable()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe database entry', result.stderr)
        self.assertEqual((self.root / 'db').read_text(), str(self.dest))
        self.assertEqual((self.dest / self.file).read_bytes(), saved)
        self.assertEqual((self.root / 'outside').read_bytes(), b'outside')
        self.assertTrue((self.root / 'running').exists())
        self.assertFalse(list((self.root / 'tmp/lib').glob('.nlbwmon.*')))
        bad.unlink()
        (self.dest / '20261101.db.gz').write_bytes(b'not gzip')
        result = self.disable()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Invalid compressed database', result.stderr)
        self.assertEqual((self.root / 'db').read_text(), str(self.dest))
        self.assertEqual((self.dest / self.file).read_bytes(), saved)

    def test_killed_helper_during_move_releases_lock_and_keeps_history(self):
        self.assertEqual(self.enable().returncode, 0)
        self.assertEqual(self.disable().returncode, 0)
        saved = (self.dest / self.file).read_bytes()
        ram = (self.src / self.file).read_bytes()
        (self.root / 'flock').write_text('''#!/usr/bin/env python3
import fcntl, os, sys
args = sys.argv[1:]
unlock = any('u' in a[1:] for a in args if a.startswith('-'))
fd = int(args[-1])
try:
    fcntl.flock(fd, fcntl.LOCK_UN if unlock else fcntl.LOCK_EX | fcntl.LOCK_NB)
except OSError:
    sys.exit(1)
''')
        (self.root / 'flock').chmod(0o755)
        marker = self.root / 'stopped'
        env = dict(os.environ, PATH=f'{self.root}:{os.environ["PATH"]}',
                   stop_hang='1', stop_marker=str(marker), keep_commit='1')
        proc = subprocess.Popen(['sh', '-c', self.script, 'test', 'enable'], cwd=self.root,
                                env=env, start_new_session=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        deadline = __import__('time').monotonic() + 5
        while not marker.exists():
            if proc.poll() is not None or __import__('time').monotonic() > deadline:
                proc.kill()
                self.fail('helper did not stop nlbwmon')
            __import__('time').sleep(0.05)
        lock_fd = os.open(self.dest.parent, os.O_RDONLY)
        try:
            with self.assertRaises(OSError):
                __import__('fcntl').flock(lock_fd, __import__('fcntl').LOCK_EX | __import__('fcntl').LOCK_NB)
        finally:
            os.close(lock_fd)
        __import__('os').killpg(proc.pid, __import__('signal').SIGKILL)
        proc.wait(timeout=5)
        self.assertFalse((self.root / 'running').exists())
        lock_fd = os.open(self.dest.parent, os.O_RDONLY)
        try:
            __import__('fcntl').flock(lock_fd, __import__('fcntl').LOCK_EX | __import__('fcntl').LOCK_NB)
            __import__('fcntl').flock(lock_fd, __import__('fcntl').LOCK_UN)
        finally:
            os.close(lock_fd)
        self.assertEqual((self.dest / self.file).read_bytes(), saved)
        self.assertEqual((self.src / self.file).read_bytes(), ram)
        start = subprocess.run([str(self.root / 'service'), 'start'], cwd=self.root,
                               env=dict(os.environ, PATH=f'{self.root}:{os.environ["PATH"]}'),
                               capture_output=True, text=True, timeout=5)
        self.assertEqual(start.returncode, 0)
        self.assertTrue((self.root / 'running').exists())
        self.assertEqual((self.dest / self.file).read_bytes(), saved)
        self.assertEqual((self.src / self.file).read_bytes(), ram)

    def test_disable_failed_ram_start_restores_saved_configuration(self):
        self.assertEqual(self.enable().returncode, 0)
        saved = (self.dest / self.file).read_bytes()
        result = self.disable(bad_ram_start='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('RAM database did not start', result.stderr)
        self.assertIn('Previous traffic history setting restored', result.stderr)
        self.assertEqual((self.root / 'db').read_text(), str(self.dest))
        self.assertEqual((self.dest / self.file).read_bytes(), saved)
        self.assertTrue((self.root / 'running').exists())

    def test_disable_configuration_failure_restores_service_and_keeps_copy(self):
        self.assertEqual(self.enable().returncode, 0)
        saved = (self.dest / self.file).read_bytes()
        result = self.disable(delete_fail='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.root / 'db').read_text(), str(self.dest))
        self.assertEqual((self.dest / self.file).read_bytes(), saved)
        self.assertTrue((self.root / 'running').exists())
        self.assertFalse(list((self.root / 'tmp/lib').glob('.nlbwmon.*')))
