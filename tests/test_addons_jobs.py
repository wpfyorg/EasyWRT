"""Detached add-on apply/mode jobs: lifecycle, replay, stale recovery and errors."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

from tests.test_addons_ops import Fixture, BINS

CORE = 'luci-theme-easywrt'
VERSION = '1.1.0-r19'


class ProcFixture(Fixture):
    """Fixture with a fake /proc root for deterministic stale pid checks."""

    def __init__(self, tmp):
        super().__init__(tmp)
        self.fake_proc = tmp / 'fake-proc'
        self.fake_proc.mkdir(parents=True, exist_ok=True)

    def source(self):
        src = super().source()
        q = lambda p: "'" + str(p) + "'"
        src = src.replace("const JOB_PROC = '/proc';", 'const JOB_PROC = ' + q(self.fake_proc) + ';')
        src = src.replace("stat('/proc')", 'stat(' + q(self.fake_proc) + ')')
        src = src.replace("'/proc/'", q(str(self.fake_proc) + '/'))
        return src


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class AddonsJobsTest(unittest.TestCase):
    def setUp(self):
        self.exe = BINS[-1]

    def new_fixture(self, packages=None, catalog_ids=('speedtest', 'adguard', 'usteer', 'wifi', 'multiap'),
                    manager='apk', cls=Fixture, radios=True):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        fx = cls(Path(folder.name))
        self.addCleanup(fx.close)
        if manager == 'opkg':
            fx.apk.unlink()
        if radios:
            (fx.config / 'wireless').write_text("config wifi-device 'radio0'\n\toption band '2g'\n")
        if packages is not None:
            fx.set_packages(packages)
        fx.df_tool()
        fx.write_catalog(fx.build_catalog(packages=catalog_ids))
        return fx

    def wait_job(self, fx, job_id, timeout=10):
        deadline = time.monotonic() + timeout
        while True:
            status = fx.invoke(self.exe, 'job_status', {'id': job_id})
            if status['done']:
                return status
            if time.monotonic() >= deadline:
                self.fail(f'job {job_id} did not finish: {status}')
            time.sleep(0.02)

    def test_apply_job_contract_progress_replay_and_id_validation(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest',))
        ready = fx.tmp / 'mutation-ready'
        go = fx.tmp / 'mutation-go'
        fx.control.write_text(json.dumps({'mutation_block': {'ready': str(ready), 'go': str(go)}}))
        started = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True, wait=False)
        self.assertTrue(started['ok'], started)
        self.assertTrue(started['accepted'])
        job = started['job']
        self.assertEqual(job['kind'], 'apply')
        self.assertEqual(job['operation'], 'install')
        self.assertEqual(job['service'], 'speedtest')
        self.assertEqual(job['action'], 'install')
        self.assertFalse(job['done'])
        job_id = job['id']
        self.assertRegex(job_id, r'^[a-z0-9][a-z0-9-]{0,63}$')
        deadline = time.time() + 5
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready.exists(), 'job did not reach package mutation')
        running = fx.invoke(self.exe, 'job_status', {'id': job_id})
        self.assertFalse(running['done'], running)
        self.assertIsNone(running['ok'])
        self.assertEqual(running['kind'], 'apply')
        self.assertEqual(running['steps'][0]['status'], 'running')
        self.assertTrue(fx.lock_dir.exists())
        owner = (fx.lock_dir / 'owner').read_text().strip()
        self.assertTrue(owner.startswith('addon:'), owner)
        self.assertTrue(owner.endswith(':' + job_id), owner)
        go.write_text('go')
        done = self.wait_job(fx, job_id)
        self.assertTrue(done['done'])
        self.assertTrue(done['ok'], done)
        self.assertTrue(done['result']['applied'])
        self.assertEqual(done['result']['results'], [{'id': 'speedtest', 'action': 'install', 'ok': True}])
        self.assertEqual(done['steps'][0]['status'], 'ok')
        self.assertFalse(fx.lock_dir.exists())
        self.assertEqual(len(fx.mutation_calls()), 1)

        # Replaying the worker for a finished job never applies twice.
        script = fx.tmp / 'addons.uc'
        replay = subprocess.run(
            [str(self.exe), '-L', str(self.exe.parent / '*.so'), str(script), '__run_job', job_id],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
        self.assertEqual(replay.returncode, 0, replay.stderr)
        self.assertEqual(len(fx.mutation_calls()), 1)
        self.assertFalse(fx.lock_dir.exists())

        for bad in ('', '../escape', 'a b', 'UPPER', 'a' * 80, 'not/json'):
            with self.subTest(id=bad):
                status = fx.run(self.exe, 'job_status', id=bad)
                self.assertEqual(status['error'], 'invalid_id')
                self.assertTrue(status['done'])
                self.assertFalse(status['ok'])
        missing = fx.run(self.exe, 'job_status', id='missing-job')
        self.assertEqual(missing['error'], 'not_found')
        self.assertTrue(missing['done'])
        self.assertFalse(missing['ok'])

    def test_history_install_runs_the_history_hook_without_waiting(self):
        class HookFixture(Fixture):
            def source(self):
                hook = str(self.etc / 'hotplug.d/iface/95-easywrt-history')
                return super().source().replace("'" + hook + "'",
                                                "'" + str(self.tmp / 'history-hook') + "'")
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('history', 'speedtest'), cls=HookFixture)
        marker = fx.tmp / 'hook-ran'
        (fx.tmp / 'history-hook').write_text(f'echo "$ACTION" >> {marker}\nexit 1\n')
        for addon in ('speedtest', 'history'):
            started = fx.run(self.exe, 'apply', ids=[addon], confirm=True, wait=False)
            self.assertTrue(self.wait_job(fx, started['job']['id'])['ok'])
        # Only History runs it, as an interface update (no sample wait), and a hook failure is not a job failure.
        self.assertEqual(marker.read_text(), 'setup\n')

    def test_job_runs_the_rpcd_reload_a_package_hook_asked_for(self):
        class ReloadFixture(Fixture):
            def source(self):
                return super().source().replace("'/var/run/easywrt/.easywrt-rpcd-reload'",
                                                "'" + str(self.tmp / 'reload-marker') + "'")
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest', 'adguard'), cls=ReloadFixture)
        log = fx.tmp / 'rpcd.log'
        rpcd = fx.etc / 'init.d/rpcd'
        rpcd.parent.mkdir(parents=True, exist_ok=True)
        rpcd.write_text(f'#!/bin/sh\necho "$1" >> {log}\n')
        rpcd.chmod(0o700)
        # Without a marker nothing is reloaded.
        done = self.wait_job(fx, fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True, wait=False)['job']['id'])
        self.assertTrue(done['ok'], done)
        self.assertFalse(log.exists())
        (fx.tmp / 'reload-marker').write_text('')
        (fx.tmp / 'reload-marker.worker').mkdir()
        done = self.wait_job(fx, fx.run(self.exe, 'apply', ids=['adguard'], confirm=True, wait=False)['job']['id'])
        self.assertTrue(done['ok'], done)
        self.assertEqual(log.read_text(), 'reload\n')
        self.assertFalse((fx.tmp / 'reload-marker').exists())
        self.assertFalse((fx.tmp / 'reload-marker.worker').exists())

    def test_apply_failure_and_permission_confirm_gates(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest',))
        for args in ({'ids': ['speedtest']}, {'ids': ['speedtest'], 'confirm': False}):
            res = fx.run(self.exe, 'apply', wait=False, **args)
            self.assertFalse(res['ok'])
            self.assertEqual(res['error'], 'confirmation_required')
            self.assertFalse(res.get('accepted'))
        self.assertFalse(fx.lock_dir.exists())
        self.assertFalse(fx.jobs_dir.exists() and any(fx.jobs_dir.iterdir()))
        fx.control.write_text(json.dumps({'mutation': 'fail'}))
        started = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True, wait=False)
        self.assertTrue(started['accepted'], started)
        done = self.wait_job(fx, started['job']['id'])
        self.assertFalse(done['ok'])
        self.assertEqual(done['error'], 'package_manager_failed')
        self.assertFalse(done['result']['applied'])
        self.assertFalse(done['result']['results'][0]['ok'])
        self.assertEqual(done['steps'][0]['status'], 'failed')
        self.assertFalse(fx.lock_dir.exists())
        self.assertEqual(len(fx.mutation_calls()), 1)

    def test_mode_job_success_partial_failure_and_steps(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('wifi', 'multiap'))
        started = fx.run(self.exe, 'mode_apply', mode='multiap', confirm=True, wait=False)
        self.assertTrue(started['accepted'], started)
        self.assertEqual(started['job']['kind'], 'mode')
        # A list, not NaN: ucode's `array + array` is NaN, which broke the JSON reply on the router.
        self.assertEqual(started['job']['ids'], ['wifi', 'multiap'])
        done = self.wait_job(fx, started['job']['id'])
        self.assertTrue(done['ok'], done)
        self.assertEqual(done['ids'], ['wifi', 'multiap'])
        self.assertTrue(done['result']['applied'])
        self.assertEqual(done['result']['current'], 'multiap')
        self.assertEqual([r['id'] for r in done['result']['results']], ['wifi', 'multiap'])
        self.assertTrue(all(r['ok'] for r in done['result']['results']))
        self.assertTrue(all(s['status'] == 'ok' for s in done['steps']))
        self.assertFalse(fx.lock_dir.exists())

        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('wifi', 'multiap'))
        fx.control.write_text(json.dumps({'fail_package': 'easywrt-multiap'}))
        started = fx.run(self.exe, 'mode_apply', mode='multiap', confirm=True, wait=False)
        self.assertTrue(started['accepted'], started)
        done = self.wait_job(fx, started['job']['id'])
        self.assertFalse(done['ok'])
        self.assertEqual(done['error'], 'package_manager_failed')
        self.assertFalse(done['result']['applied'])
        self.assertEqual(done['result']['current'], 'single')
        self.assertEqual(len(done['result']['results']), 2)
        self.assertTrue(done['result']['results'][0]['ok'])
        self.assertFalse(done['result']['results'][1]['ok'])
        self.assertEqual(done['steps'][0]['status'], 'ok')
        self.assertEqual(done['steps'][1]['status'], 'failed')
        self.assertEqual(fx.packages(), {CORE: VERSION, 'easywrt-wifi': VERSION})
        self.assertFalse(fx.lock_dir.exists())

    def test_stale_job_status_recovers_dead_lock_and_reports_stopped(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest',), cls=ProcFixture)
        job_id = 'a-stale-dead'
        fx.jobs_dir.mkdir(parents=True, exist_ok=True)
        fx.jobs_dir.chmod(0o700)
        old = int(time.time()) - 60
        job = {
            'schema': 1, 'id': job_id, 'kind': 'apply', 'operation': 'install',
            'service': 'speedtest', 'action': 'install', 'ids': ['speedtest'],
            't0': old, 'done': False, 'ok': None, 'pid': 999999,
            'steps': [{'id': 'speedtest', 'text': 'Install Speed Test', 'status': 'running', 'detail': None}],
            'result': None, 'owner': 'addon:999999:' + job_id
        }
        (fx.jobs_dir / (job_id + '.json')).write_text(json.dumps(job))
        fx.lock_dir.mkdir()
        (fx.lock_dir / 'owner').write_text('addon:999999:' + job_id)
        status = fx.run(self.exe, 'job_status', id=job_id)
        self.assertTrue(status['done'])
        self.assertFalse(status['ok'])
        self.assertEqual(status['error'], 'stopped')
        self.assertIn('stopped before it finished', status['reason'])
        self.assertFalse(fx.lock_dir.exists())

        # A job that never recorded a worker pid is stopped after the launch grace.
        job_id2 = 'a-never-started'
        job['id'] = job_id2
        job['pid'] = None
        job['owner'] = 'addon:999999:' + job_id2
        job['t0'] = old
        (fx.jobs_dir / (job_id2 + '.json')).write_text(json.dumps(job))
        fx.lock_dir.mkdir()
        (fx.lock_dir / 'owner').write_text('addon:999999:' + job_id2)
        status = fx.run(self.exe, 'job_status', id=job_id2)
        self.assertTrue(status['done'])
        self.assertEqual(status['error'], 'stopped')
        self.assertIn('did not start', status['reason'])
        self.assertFalse(fx.lock_dir.exists())

    def test_reported_stopped_job_cannot_be_started_by_a_late_worker(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest',), cls=ProcFixture)
        job_id = 'a-late-start'
        fx.jobs_dir.mkdir(parents=True, exist_ok=True)
        fx.jobs_dir.chmod(0o700)
        old = int(time.time()) - 60
        job = {
            'schema': 1, 'id': job_id, 'kind': 'apply', 'operation': 'install',
            'service': 'speedtest', 'action': 'install', 'ids': ['speedtest'],
            't0': old, 'done': False, 'ok': None, 'pid': None,
            'steps': [{'id': 'speedtest', 'text': 'Install Speed Test', 'status': 'pending', 'detail': None}],
            'result': None, 'owner': 'addon:999999:' + job_id
        }
        (fx.jobs_dir / (job_id + '.json')).write_text(json.dumps(job))
        fx.lock_dir.mkdir()
        (fx.lock_dir / 'owner').write_text('addon:999999:' + job_id)

        fx.write_script(self.exe)
        status = fx.invoke(self.exe, 'job_status', {'id': job_id})
        self.assertTrue(status['done'])
        self.assertEqual(status['error'], 'stopped')
        self.assertIn('did not start', status['reason'])
        self.assertFalse(fx.lock_dir.exists())
        stored = json.loads((fx.jobs_dir / (job_id + '.json')).read_text())
        self.assertTrue(stored['done'])
        self.assertFalse(stored['ok'])
        self.assertEqual(stored['error'], 'stopped')
        self.assertIn('did not start', stored['reason'])

        script = fx.tmp / 'addons.uc'
        replay = subprocess.run(
            [str(self.exe), '-L', str(self.exe.parent / '*.so'), str(script), '__run_job', job_id],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
        self.assertEqual(replay.returncode, 0, replay.stderr)
        self.assertEqual(fx.mutation_calls(), [])
        self.assertFalse(fx.lock_dir.exists())
        status = fx.invoke(self.exe, 'job_status', {'id': job_id})
        self.assertTrue(status['done'])
        self.assertEqual(status['error'], 'stopped')
        self.assertIn('did not start', status['reason'])

    def test_worker_rejects_expired_unstarted_job_without_a_status_call(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest',), cls=ProcFixture)
        job_id = 'a-late-claim'
        fx.jobs_dir.mkdir(parents=True, exist_ok=True)
        fx.jobs_dir.chmod(0o700)
        old = int(time.time()) - 60
        job = {
            'schema': 1, 'id': job_id, 'kind': 'apply', 'operation': 'install',
            'service': 'speedtest', 'action': 'install', 'ids': ['speedtest'],
            't0': old, 'done': False, 'ok': None, 'pid': None,
            'steps': [{'id': 'speedtest', 'text': 'Install Speed Test', 'status': 'pending', 'detail': None}],
            'result': None, 'owner': 'addon:999999:' + job_id
        }
        (fx.jobs_dir / (job_id + '.json')).write_text(json.dumps(job))
        fx.write_script(self.exe)
        script = fx.tmp / 'addons.uc'
        replay = subprocess.run(
            [str(self.exe), '-L', str(self.exe.parent / '*.so'), str(script), '__run_job', job_id],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
        self.assertEqual(replay.returncode, 0, replay.stderr)
        self.assertEqual(fx.mutation_calls(), [])
        self.assertFalse(fx.lock_dir.exists())
        stored = json.loads((fx.jobs_dir / (job_id + '.json')).read_text())
        self.assertTrue(stored['done'])
        self.assertEqual(stored['error'], 'stopped')
        self.assertIn('did not start', stored['reason'])

    def test_stopped_decision_requires_guard_and_persisted_record(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest',), cls=ProcFixture)
        job_id = 'a-guard-contended'
        fx.jobs_dir.mkdir(parents=True, exist_ok=True)
        fx.jobs_dir.chmod(0o700)
        old = int(time.time()) - 60
        job = {
            'schema': 1, 'id': job_id, 'kind': 'apply', 'operation': 'install',
            'service': 'speedtest', 'action': 'install', 'ids': ['speedtest'],
            't0': old, 'done': False, 'ok': None, 'pid': None,
            'steps': [], 'result': None, 'owner': 'addon:999999:' + job_id
        }
        path = fx.jobs_dir / (job_id + '.json')
        path.write_text(json.dumps(job))
        fx.lock_dir.mkdir()
        (fx.lock_dir / 'owner').write_text('addon:999999:' + job_id)
        fx.write_script(self.exe)

        guard = Path(str(fx.lock_dir) + '.guard')
        guard.mkdir()
        try:
            contended = fx.invoke(self.exe, 'job_status', {'id': job_id})
        finally:
            guard.rmdir()
        self.assertFalse(contended['done'])
        self.assertIsNone(contended['ok'])
        self.assertFalse(json.loads(path.read_text())['done'])
        self.assertTrue(fx.lock_dir.exists())

        status = fx.invoke(self.exe, 'job_status', {'id': job_id})
        self.assertTrue(status['done'])
        self.assertEqual(status['error'], 'stopped')
        self.assertFalse(fx.lock_dir.exists())

        # A failed stopped-record write must not report a terminal stopped job.
        if os.geteuid() != 0:
            job_id2 = 'a-write-failed'
            job['id'] = job_id2
            job['owner'] = 'addon:999999:' + job_id2
            path2 = fx.jobs_dir / (job_id2 + '.json')
            path2.write_text(json.dumps(job))
            fx.jobs_dir.chmod(0o555)
            try:
                failed = fx.invoke(self.exe, 'job_status', {'id': job_id2})
            finally:
                fx.jobs_dir.chmod(0o700)
            self.assertFalse(failed['done'])
            self.assertIsNone(failed['ok'])
            self.assertFalse(json.loads(path2.read_text())['done'])

    def test_job_status_passes_only_safe_lifecycle_recovery(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest',))
        job_id = 'a-lifecycle-recovery'
        fx.jobs_dir.mkdir(parents=True, exist_ok=True)
        fx.jobs_dir.chmod(0o700)
        recovery = [
            {'target': '/etc/config/dhcp', 'backup': '/etc/config/dhcp.old', 'password': 'secret-one'},
            'Rollback incomplete; remaining: saved snapshot.',
            {'password': 'secret-two'},
        ]
        job = {
            'schema': 1, 'id': job_id, 'kind': 'service', 'operation': 'remove',
            'service': 'adguard', 'action': 'remove', 'choice': 'remove',
            't0': int(time.time()), 'done': True, 'ok': False, 'error': 'dns_restore',
            'reason': 'DNS restore failed.', 'blockers': [], 'warnings': [], 'steps': [],
            'result': {
                'ok': False, 'error': 'dns_restore', 'reason': 'DNS restore failed.',
                'partial': True, 'recovery': recovery,
                'ownership': {'mode': 'managed', 'origin': 'new'}
            }
        }
        (fx.jobs_dir / (job_id + '.json')).write_text(json.dumps(job))
        fx.write_script(self.exe)
        status = fx.invoke(self.exe, 'adguard_job_status', {'id': job_id})
        expected = [
            {'target': '/etc/config/dhcp', 'backup': '/etc/config/dhcp.old'},
            'Rollback incomplete; remaining: saved snapshot.',
        ]
        self.assertTrue(status['done'])
        self.assertFalse(status['ok'])
        self.assertTrue(status['partial'])
        self.assertEqual(status['recovery'], expected)
        self.assertEqual(status['result']['recovery'], expected)
        text = json.dumps(status)
        self.assertNotIn('secret-one', text)
        self.assertNotIn('secret-two', text)
        self.assertNotIn('"password"', text)

    def test_insecure_job_directory_and_world_writable_record_are_rejected(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest',))
        fx.jobs_dir.mkdir(parents=True, exist_ok=True)
        fx.jobs_dir.chmod(0o777)
        started = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True, wait=False)
        self.assertFalse(started['ok'], started)
        self.assertEqual(started['error'], 'storage')
        self.assertFalse(started.get('accepted'))
        self.assertFalse(fx.lock_dir.exists())
        self.assertFalse(any(fx.jobs_dir.iterdir()))
        fx.jobs_dir.chmod(0o700)
        job_id = 'a-world-writable'
        path = fx.jobs_dir / (job_id + '.json')
        path.write_text(json.dumps({
            'schema': 1, 'id': job_id, 'kind': 'apply', 'operation': 'install',
            'service': 'speedtest', 'action': 'install', 'ids': ['speedtest'],
            't0': int(time.time()), 'done': True, 'ok': True, 'pid': None,
            'steps': [], 'result': None
        }))
        path.chmod(0o666)
        status = fx.run(self.exe, 'job_status', id=job_id)
        self.assertEqual(status['error'], 'not_found')

    def test_worker_never_steals_live_foreign_lock(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest',))
        job_id = 'a-foreign'
        fx.jobs_dir.mkdir(parents=True, exist_ok=True)
        fx.jobs_dir.chmod(0o700)
        job = {
            'schema': 1, 'id': job_id, 'kind': 'apply', 'operation': 'install',
            'service': 'speedtest', 'action': 'install', 'ids': ['speedtest'],
            't0': int(time.time()), 'done': False, 'ok': None, 'pid': None,
            'steps': [{'id': 'speedtest', 'text': 'Install Speed Test', 'status': 'pending', 'detail': None}],
            'result': None, 'owner': 'addon:' + str(os.getpid()) + ':' + job_id
        }
        (fx.jobs_dir / (job_id + '.json')).write_text(json.dumps(job))
        fx.lock_dir.mkdir()
        foreign = 'addon:' + str(os.getpid()) + ':foreign'
        (fx.lock_dir / 'owner').write_text(foreign)
        fx.write_script(self.exe)
        script = fx.tmp / 'addons.uc'
        replay = subprocess.run(
            [str(self.exe), '-L', str(self.exe.parent / '*.so'), str(script), '__run_job', job_id],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
        self.assertEqual(replay.returncode, 0, replay.stderr)
        self.assertEqual((fx.lock_dir / 'owner').read_text().strip(), foreign)
        self.assertEqual(fx.mutation_calls(), [])
        status = fx.invoke(self.exe, 'job_status', {'id': job_id})
        self.assertTrue(status['done'])
        self.assertEqual(status['error'], 'running')


    def test_launch_failure_releases_lock_and_next_operation_succeeds(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest',))
        fx.write_script(self.exe)
        fx.job_helper.unlink()
        started = fx.invoke(self.exe, 'apply', {'ids': ['speedtest'], 'confirm': True})
        self.assertFalse(started['ok'])
        self.assertEqual(started['error'], 'launch_failed')
        self.assertFalse(fx.lock_dir.exists())
        records = list(fx.jobs_dir.glob('*.json'))
        self.assertEqual(len(records), 1)
        job = json.loads(records[0].read_text())
        self.assertTrue(job['done'])
        self.assertEqual(job['error'], 'launch_failed')
        self.assertEqual(fx.mutation_calls(), [])
        finished = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(finished['ok'], finished)
        self.assertFalse(fx.lock_dir.exists())
        self.assertEqual(len(fx.mutation_calls()), 1)

    def test_addon_job_lock_recovers_done_missing_and_aged_no_pid_jobs(self):
        fx = self.new_fixture(packages={CORE: VERSION}, catalog_ids=('speedtest',))
        live_pid = os.getpid()
        fx.jobs_dir.mkdir(parents=True, exist_ok=True)
        fx.jobs_dir.chmod(0o700)

        def write_job(job_id, done=False, pid=None, t0=None):
            job = {
                'schema': 1, 'id': job_id, 'kind': 'apply', 'operation': 'install',
                'service': 'speedtest', 'action': 'install', 'ids': ['speedtest'],
                't0': int(time.time()) if t0 is None else t0, 'done': done, 'ok': None,
                'pid': pid, 'steps': [], 'result': None,
                'owner': f'addon:{live_pid}:{job_id}'
            }
            (fx.jobs_dir / (job_id + '.json')).write_text(json.dumps(job))

        def set_lock(job_id):
            fx.lock_dir.mkdir(exist_ok=True)
            (fx.lock_dir / 'owner').write_text(f'addon:{live_pid}:{job_id}')

        def age_owner(seconds=60):
            old = time.time() - seconds
            os.utime(fx.lock_dir / 'owner', (old, old))

        # Finished job with a live rpcd pid is stale.
        write_job('a-done', done=True, t0=int(time.time()) - 60)
        set_lock('a-done')
        done = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(done['ok'], done)
        self.assertFalse(fx.lock_dir.exists())

        # Missing job record is recovered once the owner token is past grace.
        set_lock('a-missing')
        age_owner()
        missing = fx.run(self.exe, 'apply', ids=['speedtest'], operation='remove', confirm=True)
        self.assertTrue(missing['ok'], missing)
        self.assertFalse(fx.lock_dir.exists())

        # Job record without a worker pid is stale past the launch grace.
        write_job('a-nopid', done=False, pid=None, t0=int(time.time()) - 60)
        set_lock('a-nopid')
        aged = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(aged['ok'], aged)
        self.assertFalse(fx.lock_dir.exists())

        # Fresh no-pid job remains busy and is not stolen.
        write_job('a-fresh', done=False, pid=None, t0=int(time.time()))
        set_lock('a-fresh')
        fresh = fx.run(self.exe, 'apply', ids=['speedtest'], operation='remove', confirm=True)
        self.assertFalse(fresh['ok'])
        self.assertEqual(fresh['error'], 'busy')
        self.assertEqual((fx.lock_dir / 'owner').read_text().strip(), f'addon:{live_pid}:a-fresh')

        # job_status recovers an aged missing job lock too.
        (fx.lock_dir / 'owner').unlink()
        fx.lock_dir.rmdir()
        set_lock('a-status-missing')
        age_owner()
        status = fx.run(self.exe, 'job_status', id='a-status-missing')
        self.assertEqual(status['error'], 'not_found')
        self.assertFalse(fx.lock_dir.exists())


if __name__ == '__main__':
    unittest.main()
