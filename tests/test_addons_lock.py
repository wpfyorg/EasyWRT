"""Shared lock contention between signed add-on apply and updater jobs."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

from tests.test_addons_ops import Fixture, BINS

ROOT = Path(__file__).resolve().parents[1]
UPDATE_SOURCE = ROOT / 'overlay/usr/share/ucode/cortex/update.uc'


def q(path):
    return "'" + str(path).replace("'", "'\\''") + "'"


class UpdateFixture:
    """Run the real updater module with temp paths and fake host tools."""

    def __init__(self, tmp, fx, exe):
        self.tmp = tmp
        self.fx = fx
        self.exe = exe
        self.dir = tmp / 'update-run'
        self.dir.mkdir(parents=True, exist_ok=True)
        fx.update_job = self.dir / 'job.json'
        self.config = tmp / 'update-config'
        self.config.write_text("config update 'update'\n\toption auto '0'\n")
        self.pubkey = tmp / 'update.pub'
        self.pubkey.write_text('test-key')
        self.state = tmp / 'update-state.json'
        self.state.write_text(json.dumps({
            'schema': 1, 'status': 'ok', 'checked': 100, 'tried': 100,
            'latest': '1.1.0-r19', 'available': ['1.1.0-r18', '1.1.0-r19'],
            'changelog': '',
        }))
        self.pmc = tmp / 'pmc'
        self.pmc.write_text(
            f'#!{sys.executable}\n'
            'print(\'[{"name":"luci-theme-easywrt","version":"1.1.0-r18"}]\')\n')
        self.pmc.chmod(0o700)
        self.mock = tmp / 'mock-bin'
        self.mock.mkdir(parents=True, exist_ok=True)
        self.ready_file = tmp / 'wget-ready'
        self.release_file = tmp / 'wget-release'
        self.wget = self.mock / 'wget'
        self.wget.write_text(f'''#!{sys.executable}
import os, sys, time
from pathlib import Path
if os.environ.get('BLOCK_WGET') != '1':
    sys.exit(1)
Path(os.environ['WGET_READY']).write_text('ready')
deadline = time.time() + 10
while not Path(os.environ['WGET_RELEASE']).exists() and time.time() < deadline:
    time.sleep(0.02)
sys.exit(1)
''')
        self.wget.chmod(0o700)
        fake_opkg = tmp / 'fake-opkg'
        fake_opkg.write_text('#!/bin/sh\n')
        fake_opkg.chmod(0o700)
        missing_apk = tmp / 'missing-apk'
        missing_opkg = tmp / 'missing-opkg'
        src = UPDATE_SOURCE.read_text()
        src = src.replace("'/usr/bin/apk'", q(missing_apk))
        src = src.replace("'/bin/opkg'", q(fake_opkg))
        src = src.replace("'/usr/bin/opkg'", q(missing_opkg))
        self.module = tmp / 'update-module'
        (self.module / 'cortex').mkdir(parents=True, exist_ok=True)
        (self.module / 'cortex/update.uc').write_text(src)
        self.harness = tmp / 'update_harness.uc'
        self.harness.write_text("""'use strict';
import * as upd from 'cortex.update';
let cfg = upd.config();
let cmd = ARGV[0] ?? '';
if (cmd == 'start') print(sprintf('%J\\n', upd.start_job(cfg)));
else if (cmd == 'run') {
	upd.run_job(cfg, ARGV[1] ?? '');
	print(sprintf('%J\\n', upd.view(cfg)));
}
else if (cmd == 'view') print(sprintf('%J\\n', upd.view(cfg)));
""")
        self.env = dict(os.environ,
            PATH=str(self.mock) + ':' + os.environ['PATH'],
            EASYWRT_UPDATE_PMC=str(self.pmc),
            EASYWRT_UPDATE_CONFIG=str(self.config),
            EASYWRT_UPDATE_PUBKEY=str(self.pubkey),
            EASYWRT_UPDATE_STATE=str(self.state),
            EASYWRT_UPDATE_DIR=str(self.dir),
            EASYWRT_UPDATE_LOCK=str(fx.lock_dir),
            EASYWRT_UPDATE_CATALOG=str(fx.catalog),
            EASYWRT_UPDATE_HEALTH_S='0',
            WGET_READY=str(self.ready_file),
            WGET_RELEASE=str(self.release_file))

    def command(self, cmd, *args):
        return [
            str(self.exe), '-L', str(self.exe.parent / '*.so'),
            '-L', str(self.module / '*.uc'),
            '-L', str(ROOT / 'overlay/usr/share/ucode/*.uc'),
            str(self.harness), cmd, *args
        ]

    def run(self, cmd, *args, env=None, timeout=10):
        with tempfile.TemporaryFile(mode='w+', encoding='utf-8') as out_f, \
                tempfile.TemporaryFile(mode='w+', encoding='utf-8') as err_f:
            try:
                result = subprocess.run(self.command(cmd, *args), env=env or self.env,
                                        stdout=out_f, stderr=err_f, timeout=timeout)
            except subprocess.TimeoutExpired as e:
                out_f.seek(0)
                err_f.seek(0)
                raise AssertionError(
                    f'updater {cmd} timed out after {timeout}s\n'
                    f'stdout:\n{out_f.read()}\nstderr:\n{err_f.read()}') from e
            out_f.seek(0)
            err_f.seek(0)
            stdout = out_f.read()
            stderr = err_f.read()
        self.assert_ok(subprocess.CompletedProcess(
            self.command(cmd, *args), result.returncode, stdout, stderr))
        return json.loads(stdout)

    def spawn(self, cmd, *args, env=None):
        return subprocess.Popen(self.command(cmd, *args), env=env or self.env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def assert_ok(self, result):
        if result.returncode != 0:
            raise AssertionError(result.stderr + result.stdout)


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class AddonsUpdateLockTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.exe = BINS[-1]
        self._spawned = []
        self.fx, self.up = self.make(self.tmp)

    def spawn(self, up, cmd, *args, env=None):
        proc = up.spawn(cmd, *args, env=env)
        self._spawned.append(proc)
        return proc

    def track(self, proc):
        self._spawned.append(proc)
        return proc

    def tearDown(self):
        for proc in self._spawned:
            if proc.poll() is None:
                proc.kill()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            for stream in (proc.stdout, proc.stderr):
                if stream:
                    try:
                        stream.close()
                    except OSError:
                        pass
        for p in [self.tmp / 'lock', self.tmp / 'config', self.tmp / 'addons']:
            try:
                p.chmod(0o755)
            except OSError:
                pass
        self.folder.cleanup()

    def make(self, tmp):
        fx = Fixture(tmp)
        fx.df_tool()
        fx.write_catalog(fx.build_catalog())
        up = UpdateFixture(tmp, fx, self.exe)
        return fx, up

    def lock_owner(self, fx):
        try:
            return (fx.lock_dir / 'owner').read_text().strip()
        except OSError:
            return ''

    def set_lock(self, fx, owner=None):
        fx.lock_dir.mkdir(exist_ok=True)
        if owner is not None:
            (fx.lock_dir / 'owner').write_text(owner)

    def write_update_job(self, up, job_id, done=False, **extra):
        job = {
            'schema': 1, 'id': job_id, 'from': '1.1.0-r18', 'to': '1.1.0-r19',
            't0': int(time.time()), 'done': done, 'ok': None, 'pid': None, 'steps': [],
        }
        job.update(extra)
        (up.dir / 'job.json').write_text(json.dumps(job))
        return job

    def test_addon_apply_blocked_by_updater_handoff_and_released_after_job(self):
        started = self.up.run('start')
        self.assertTrue(started['ok'], started)
        job_id = started['job']['id']
        owner = 'job:' + job_id
        self.assertEqual(self.lock_owner(self.fx), owner)
        self.assertFalse(json.loads((self.up.dir / 'job.json').read_text())['done'])

        inv = self.fx.run(self.exe, 'inventory')
        self.assertFalse(inv['capabilities']['install'])
        self.assertIn('Another package operation is in progress.',
                      inv['capabilities']['reason'])
        review = self.fx.run(self.exe, 'review', ids=['speedtest'])
        self.assertFalse(review['can_apply'])
        self.assertTrue(any('in progress' in b for b in review['blockers']),
                        review['blockers'])

        applied = self.fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertFalse(applied['ok'])
        self.assertEqual(applied['error'], 'busy')
        self.assertEqual(self.fx.mutation_calls(), [])
        self.assertEqual(self.lock_owner(self.fx), owner)

        # Detached job runs, fails before changing packages, and releases its lock.
        finished = self.up.run('run', job_id)
        self.assertFalse(self.fx.lock_dir.exists())
        self.assertTrue(finished['job']['done'])
        self.assertEqual(finished['job']['error'], 'metadata')

        applied = self.fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(applied['ok'], applied)
        self.assertFalse(self.fx.lock_dir.exists())
        self.assertEqual(len(self.fx.mutation_calls()), 1)

    def test_updater_start_blocked_by_addon_and_unknown_locks(self):
        owner = f'addon:{os.getpid()}:1'
        self.set_lock(self.fx, owner)
        started = self.up.run('start')
        self.assertFalse(started['ok'])
        self.assertEqual(started['error'], 'running')
        self.assertFalse((self.up.dir / 'job.json').exists())
        self.assertEqual(self.lock_owner(self.fx), owner)

        applied = self.fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertFalse(applied['ok'])
        self.assertEqual(applied['error'], 'busy')
        self.assertEqual(self.fx.mutation_calls(), [])
        self.assertEqual(self.lock_owner(self.fx), owner)

        (self.fx.lock_dir / 'owner').unlink()
        self.fx.lock_dir.rmdir()
        # A lock without an owner is never treated as stale or removed.
        self.set_lock(self.fx)
        self.assertFalse(self.up.run('start')['ok'])
        self.assertFalse(self.fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)['ok'])
        self.assertTrue(self.fx.lock_dir.exists())
        self.assertEqual(self.lock_owner(self.fx), '')

    def test_run_job_holds_lock_until_failure_and_keeps_foreign_lock(self):
        started = self.up.run('start')
        job_id = started['job']['id']
        owner = 'job:' + job_id
        env = dict(self.up.env, BLOCK_WGET='1')
        proc = self.spawn(self.up, 'run', job_id, env=env)
        deadline = time.time() + 5
        while not self.up.ready_file.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(self.up.ready_file.exists(), 'run_job did not reach metadata download')
        self.assertEqual(self.lock_owner(self.fx), owner)
        applied = self.fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertFalse(applied['ok'])
        self.assertEqual(applied['error'], 'busy')
        self.assertEqual(self.fx.mutation_calls(), [])
        self.assertEqual(self.lock_owner(self.fx), owner)
        self.up.release_file.write_text('go')
        out, err = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0, err + out)
        finished = json.loads(out)
        self.assertTrue(finished['job']['done'])
        self.assertEqual(finished['job']['error'], 'metadata')
        self.assertFalse(self.fx.lock_dir.exists())

        # A direct run_job call with a different lock owner must not remove it.
        sub = self.tmp / 'foreign'
        sub.mkdir()
        fx, up = self.make(sub)
        self.write_update_job(up, 'u-foreign-1', done=False)
        addon_owner = f'addon:{os.getpid()}:2'
        self.set_lock(fx, addon_owner)
        out = up.run('run', 'u-foreign-1')
        self.assertTrue(out['job']['done'])
        self.assertEqual(out['job']['error'], 'running')
        self.assertEqual(self.lock_owner(fx), addon_owner)
        self.assertTrue(fx.lock_dir.exists())
        self.assertFalse(fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)['ok'])
        self.assertEqual(fx.mutation_calls(), [])
        self.assertEqual(self.lock_owner(fx), addon_owner)

    def test_stale_locks_recover_and_live_locks_are_preserved(self):
        # Stale updater lock: matching finished job is cleaned by add-on apply.
        sub = self.tmp / 'stale-addon'
        sub.mkdir()
        fx, up = self.make(sub)
        self.set_lock(fx, 'job:u-old')
        self.write_update_job(up, 'u-old', done=True)
        inv = fx.run(self.exe, 'inventory')
        self.assertTrue(inv['capabilities']['install'], inv['capabilities'])
        applied = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(applied['ok'], applied)
        self.assertFalse(fx.lock_dir.exists())

        # Stale updater lock is also recovered by start_job before writing a job.
        sub = self.tmp / 'stale-updater'
        sub.mkdir()
        fx, up = self.make(sub)
        self.set_lock(fx, 'job:u-old')
        self.write_update_job(up, 'u-old', done=True)
        view = up.run('view')
        self.assertTrue(view['can_install'], view)
        started = up.run('start')
        self.assertTrue(started['ok'], started)
        new_owner = self.lock_owner(fx)
        self.assertTrue(new_owner.startswith('job:'))
        self.assertNotEqual(new_owner, 'job:u-old')
        self.assertEqual(started['job']['id'], new_owner[4:])
        up.run('run', started['job']['id'])
        self.assertFalse(fx.lock_dir.exists())

        # Stale add-on lock from a dead process is recovered by add-on apply.
        sub = self.tmp / 'stale-dead-addon'
        sub.mkdir()
        fx, up = self.make(sub)
        fake_proc = sub / 'proc'
        fake_proc.mkdir()
        original = fx.source
        fx.source = lambda: original().replace(
            "stat('/proc')", 'stat(' + q(str(fake_proc)) + ')'
        ).replace("'/proc/'", q(str(fake_proc) + '/'))
        self.set_lock(fx, 'addon:999999:1')
        applied = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(applied['ok'], applied)
        self.assertFalse(fx.lock_dir.exists())

        # A live add-on owner is never mistaken for stale by either side.
        sub = self.tmp / 'live-addon'
        sub.mkdir()
        fx, up = self.make(sub)
        live = f'addon:{os.getpid()}:3'
        self.set_lock(fx, live)
        self.assertEqual(self.lock_owner(fx), live)
        self.assertFalse(up.run('start')['ok'])
        self.assertFalse(fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)['ok'])
        self.assertEqual(self.lock_owner(fx), live)


    def age(self, path, seconds=60):
        old = time.time() - seconds
        os.utime(path, (old, old))

    def test_ownerless_lock_crash_recovers_only_after_grace(self):
        # Add-on side: fresh ownerless lock blocks, aged ownerless lock recovers.
        sub = self.tmp / 'ownerless-addon'
        sub.mkdir()
        fx, up = self.make(sub)
        self.set_lock(fx)
        self.assertFalse(fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)['ok'])
        self.assertFalse(up.run('start')['ok'])
        self.assertTrue(fx.lock_dir.exists())
        self.age(fx.lock_dir)
        inv = fx.run(self.exe, 'inventory')
        self.assertTrue(inv['capabilities']['install'], inv['capabilities'])
        applied = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(applied['ok'], applied)
        self.assertFalse(fx.lock_dir.exists())

        # Updater side: fresh ownerless lock blocks, aged ownerless lock recovers.
        sub = self.tmp / 'ownerless-updater'
        sub.mkdir()
        fx, up = self.make(sub)
        self.set_lock(fx)
        self.assertFalse(up.run('start')['ok'])
        self.age(fx.lock_dir)
        view = up.run('view')
        self.assertTrue(view['can_install'], view)
        started = up.run('start')
        self.assertTrue(started['ok'], started)
        self.assertEqual(self.lock_owner(fx), 'job:' + started['job']['id'])
        up.run('run', started['job']['id'])
        self.assertFalse(fx.lock_dir.exists())

    def test_job_token_before_job_json_recovers_after_grace(self):
        # Add-on side.
        sub = self.tmp / 'token-addon'
        sub.mkdir()
        fx, up = self.make(sub)
        self.set_lock(fx, 'job:u-missing')
        self.assertFalse(fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)['ok'])
        self.assertFalse(up.run('start')['ok'])
        self.assertEqual(self.lock_owner(fx), 'job:u-missing')
        self.age(fx.lock_dir / 'owner')
        self.age(fx.lock_dir)
        self.assertTrue(fx.run(self.exe, 'inventory')['capabilities']['install'])
        applied = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(applied['ok'], applied)
        self.assertFalse(fx.lock_dir.exists())

        # Updater side.
        sub = self.tmp / 'token-updater'
        sub.mkdir()
        fx, up = self.make(sub)
        self.set_lock(fx, 'job:u-missing')
        self.assertFalse(up.run('start')['ok'])
        self.age(fx.lock_dir / 'owner')
        self.age(fx.lock_dir)
        self.assertTrue(up.run('view')['can_install'])
        started = up.run('start')
        self.assertTrue(started['ok'], started)
        self.assertNotEqual(self.lock_owner(fx), 'job:u-missing')
        up.run('run', started['job']['id'])
        self.assertFalse(fx.lock_dir.exists())

    def test_crashed_detached_job_is_not_busy_and_launch_grace_is_honored(self):
        # Crashed job with dead PID and stale lock: both sides recover.
        sub = self.tmp / 'crashed-job'
        sub.mkdir()
        fx, up = self.make(sub)
        self.write_update_job(up, 'u-dead', done=False, pid=999999, t0=int(time.time()))
        self.set_lock(fx, 'job:u-dead')
        inv = fx.run(self.exe, 'inventory')
        self.assertTrue(inv['capabilities']['install'], inv['capabilities'])
        view = up.run('view')
        self.assertTrue(view['can_install'], view)
        self.assertTrue(view['job']['done'])
        self.assertEqual(view['job']['error'], 'stopped')
        started = up.run('start')
        self.assertTrue(started['ok'], started)
        self.assertNotEqual(started['job']['id'], 'u-dead')
        up.run('run', started['job']['id'])
        self.assertFalse(fx.lock_dir.exists())

        # Crashed job whose lock was already removed is still not falsely busy.
        sub = self.tmp / 'crashed-no-lock'
        sub.mkdir()
        fx, up = self.make(sub)
        self.write_update_job(up, 'u-dead', done=False, pid=999999, t0=int(time.time()))
        inv = fx.run(self.exe, 'inventory')
        self.assertTrue(inv['capabilities']['install'], inv['capabilities'])
        self.assertTrue(up.run('view')['can_install'])
        applied = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(applied['ok'], applied)
        self.assertFalse(fx.lock_dir.exists())

        # Fresh no-PID launch/handoff stays busy; an aged one is recovered.
        sub = self.tmp / 'launch-grace'
        sub.mkdir()
        fx, up = self.make(sub)
        self.write_update_job(up, 'u-launch', done=False, pid=None, t0=int(time.time()))
        self.set_lock(fx, 'job:u-launch')
        self.assertFalse(fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)['ok'])
        self.assertFalse(up.run('start')['ok'])
        self.assertEqual(self.lock_owner(fx), 'job:u-launch')
        self.write_update_job(up, 'u-launch', done=False, pid=None, t0=int(time.time()) - 60)
        self.assertTrue(fx.run(self.exe, 'inventory')['capabilities']['install'])
        applied = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(applied['ok'], applied)
        self.assertFalse(fx.lock_dir.exists())

    def test_public_updater_without_catalog_leaves_pilot_lock_untouched(self):
        sub = self.tmp / 'public-updater'
        sub.mkdir()
        fx = Fixture(sub)
        fx.df_tool()
        up = UpdateFixture(sub, fx, self.exe)
        started = up.run('start')
        self.assertTrue(started['ok'], started)
        self.assertFalse(fx.lock_dir.exists())
        self.assertFalse(Path(str(fx.lock_dir) + '.guard').exists())
        finished = up.run('run', started['job']['id'])
        self.assertTrue(finished['job']['done'])
        self.assertFalse(fx.lock_dir.exists())
        self.assertFalse(Path(str(fx.lock_dir) + '.guard').exists())


    def signal_release_retry(self, module, fs):
        signal = module.parent / 'release-retry'
        # After the first failure, block on the real guard instead of exhausting retries.
        src = module.read_text().replace("f.lock('x')", f"f.lock({fs}stat({q(signal)}) ? 'x' : 'xn')")
        retry = 'sleep(10);'
        self.assertEqual(src.count(retry), 1)
        module.write_text(src.replace(retry, f'{fs}writefile({q(signal)}, "retry"); {retry}'))
        return signal

    def wait_for_retry(self, signal):
        deadline = time.monotonic() + 5
        while not signal.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(signal.exists(), 'worker did not retry the contended release')

    def test_addon_apply_release_retries_while_guard_contended(self):
        sub = self.tmp / 'guard-contended-addon'
        sub.mkdir()
        fx, up = self.make(sub)
        ready = sub / 'mutation-ready'
        go = sub / 'mutation-go'
        fx.control.write_text(json.dumps({
            'mutation_block': {'ready': str(ready), 'go': str(go)},
        }))
        fx.write_script(self.exe)
        retry = self.signal_release_retry(sub / 'addons.uc', '')
        started = fx.invoke(self.exe, 'apply', {'ids': ['speedtest'], 'confirm': True})
        self.assertTrue(started.get('accepted'), started)
        job_id = started['job']['id']
        deadline = time.time() + 5
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready.exists(), 'apply job did not reach package mutation')
        guard = Path(str(fx.lock_dir) + '.guard')
        handle = guard.open('a')
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            go.write_text('go')
            self.wait_for_retry(retry)
            mid = fx.invoke(self.exe, 'job_status', {'id': job_id})
            self.assertFalse(mid['done'], 'worker should wait for the contended guard to release')
            self.assertTrue(fx.lock_dir.exists())
        finally:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
            handle.close()
        deadline = time.time() + 10
        while time.time() < deadline:
            applied = fx.invoke(self.exe, 'job_status', {'id': job_id})
            if applied['done']:
                break
            time.sleep(0.02)
        self.assertTrue(applied['done'], applied)
        self.assertTrue(applied['ok'], applied)
        self.assertFalse(fx.lock_dir.exists())

    def test_update_job_release_retries_while_guard_contended(self):
        sub = self.tmp / 'guard-contended-update'
        sub.mkdir()
        fx, up = self.make(sub)
        retry = self.signal_release_retry(up.module / 'cortex/update.uc', 'fs.')
        started = up.run('start')
        self.assertTrue(started['ok'], started)
        job_id = started['job']['id']
        env = dict(up.env, BLOCK_WGET='1')
        proc = self.spawn(up, 'run', job_id, env=env)
        deadline = time.time() + 5
        while not up.ready_file.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(up.ready_file.exists(), 'run_job did not reach metadata download')
        guard = Path(str(fx.lock_dir) + '.guard')
        handle = guard.open('a')
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            up.release_file.write_text('go')
            self.wait_for_retry(retry)
            self.assertIsNone(proc.poll(), 'updater should wait for the contended guard to release')
        finally:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
            handle.close()
        out, err = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0, err + out)
        finished = json.loads(out)
        self.assertTrue(finished['job']['done'])
        self.assertEqual(finished['job']['error'], 'metadata')
        self.assertFalse(fx.lock_dir.exists())

    def test_concurrent_stale_recovery_hands_off_without_stealing_live_lock(self):
        sub = self.tmp / 'handoff-race'
        sub.mkdir()
        fx, up = self.make(sub)
        self.set_lock(fx, 'job:u-old')
        self.write_update_job(up, 'u-old', done=True)
        procs = [self.spawn(up, 'start'), self.spawn(up, 'start')]
        results = []
        for proc in procs:
            out, err = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 0, err + out)
            results.append(json.loads(out))
        winners = [r for r in results if r['ok']]
        losers = [r for r in results if not r['ok']]
        self.assertEqual(len(winners), 1, results)
        self.assertEqual(len(losers), 1, results)
        self.assertEqual(losers[0]['error'], 'running')
        winner_id = winners[0]['job']['id']
        self.assertNotEqual(winner_id, 'u-old')
        self.assertEqual(self.lock_owner(fx), 'job:' + winner_id)
        finished = up.run('run', winner_id)
        self.assertTrue(finished['job']['done'])
        self.assertFalse(fx.lock_dir.exists())

if __name__ == '__main__':
    unittest.main()
