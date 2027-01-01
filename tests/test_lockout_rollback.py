import hashlib
import os
import shutil
import subprocess
import tarfile
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INIT = ROOT / 'overlay/etc/init.d/easywrt-lockout-rollback'
WATCHER = ROOT / 'overlay/usr/share/easywrt/cortex-rollback.sh'
HELPER = ROOT / 'overlay/usr/share/easywrt/cortex-restore-config.sh'
PENDING_ID = 'abc123'
BOOT = '11111111-1111-1111-1111-111111111111'
CURRENT_BOOT = '22222222-2222-2222-2222-222222222222'
SID = '0123456789abcdef0123456789abcdef'


def make_archive(path, files):
    if isinstance(files, str):
        files = { 'network': files }
    src = path.parent / ('archive-src-' + str(time.time_ns()))
    cfg = src / 'etc' / 'config'
    cfg.mkdir(parents=True)
    for name, content in files.items():
        (cfg / name).write_text(content)
    with tarfile.open(path, 'w:gz', format=tarfile.USTAR_FORMAT) as tf:
        tf.add(cfg, arcname='etc/config')
    shutil.rmtree(src)


def pending_text(token=PENDING_ID, boot=BOOT, end=None, configs='network', pid='4242'):
    return (f'{token}\n{boot}\n{int(end if end is not None else time.time() + 60)}\n'
            f'192.168.2.1\n{SID}\n\n{configs}\n{pid}\n')


def md5(path):
    return hashlib.new('md5', path.read_bytes(), usedforsecurity=False).hexdigest()


class BootRollbackTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='lockout-boot-'))
        self.etc = self.tmp / 'etc'
        (self.etc / 'config').mkdir(parents=True)
        (self.etc / 'config' / 'network').write_text('current\n')
        self.rollback = self.etc / 'cortex-rollback'
        self.rollback.mkdir(mode=0o700)
        self.marker = self.etc / 'easywrt-backups' / '.restore-pending'
        self.bootid = self.tmp / 'boot_id'
        self.bootid.write_text(CURRENT_BOOT + '\n')
        self.log = self.tmp / 'log'
        bindir = self.tmp / 'bin'
        bindir.mkdir()
        logger = bindir / 'logger'
        logger.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$LOGFILE"\n')
        logger.chmod(0o755)
        self.env = dict(os.environ, PATH=f'{bindir}:{os.environ["PATH"]}', LOGFILE=str(self.log))

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def run_boot(self):
        text = INIT.read_text().split('\n', 1)[1]
        text = text.replace('/usr/share/easywrt/cortex-restore-config.sh', str(HELPER))
        text = text.replace('/etc/easywrt-backups', f'{self.etc}/easywrt-backups')
        text = text.replace('dir=/etc/cortex-rollback', f'dir={self.rollback}')
        text = text.replace('/proc/sys/kernel/random/boot_id', str(self.bootid))
        text = text.replace('restore_config_archive "$backup" /etc/config "$dir/restore.tmp"',
                            f'restore_config_archive "$backup" {self.etc}/config "$dir/restore.tmp"')
        script = self.tmp / 'boot.sh'
        script.write_text(text + '\nboot\n')
        return subprocess.run(['/bin/sh', str(script)], env=self.env, capture_output=True, text=True, timeout=10)

    def test_restores_old_config_after_unconfirmed_restart(self):
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        (self.rollback / 'pending').write_text(pending_text())
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'old\n')
        self.assertFalse((self.rollback / 'config.tar.gz').exists())
        self.assertFalse((self.rollback / 'pending').exists())
        self.assertFalse((self.rollback / 'restore.tmp').exists())
        self.assertIn('restored the old settings', self.log.read_text())

    def test_restores_even_after_the_timer_ran_out(self):
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        (self.rollback / 'pending').write_text(pending_text(end=time.time() - 1))
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'old\n')
        self.assertFalse((self.rollback / 'config.tar.gz').exists())

    def test_does_not_restore_in_same_boot(self):
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        (self.rollback / 'pending').write_text(pending_text(boot=CURRENT_BOOT))
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertTrue((self.rollback / 'config.tar.gz').exists())

    def test_confirmed_change_is_kept(self):
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        (self.rollback / 'pending').write_text(pending_text())
        (self.rollback / 'confirmed').write_text(PENDING_ID + '\n')
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertFalse((self.rollback / 'config.tar.gz').exists())
        self.assertFalse((self.rollback / 'pending').exists())

    def test_damaged_archive_leaves_current_config_alone(self):
        (self.rollback / 'config.tar.gz').write_bytes(b'not a tar archive')
        (self.rollback / 'pending').write_text(pending_text())
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertFalse((self.rollback / 'config.tar.gz').exists())
        self.assertIn('could not be read', self.log.read_text())

    def test_restore_marker_has_priority(self):
        self.marker.parent.mkdir(parents=True)
        self.marker.write_text('pending\n')
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        (self.rollback / 'pending').write_text(pending_text())
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertTrue((self.rollback / 'config.tar.gz').exists())
        self.assertTrue((self.rollback / 'pending').exists())
        self.assertFalse(self.log.exists())

    def test_stale_archive_from_older_boot_is_discarded(self):
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        (self.rollback / 'pending').write_text(pending_text(boot='33333333-3333-3333-3333-333333333333'))
        (self.rollback / 'boot-seen').write_text('44444444-4444-4444-4444-444444444444\n')
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertFalse((self.rollback / 'config.tar.gz').exists())
        self.assertIn('discarded old saved settings', self.log.read_text())

    def test_stops_retrying_after_two_failed_restores(self):
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        (self.rollback / 'pending').write_text(pending_text())
        (self.rollback / 'attempts').write_text(PENDING_ID + '\n2\n')
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertTrue((self.rollback / 'config.tar.gz').exists())
        self.assertIn('stopped retrying', self.log.read_text())

    def test_restores_only_the_selected_config_files(self):
        (self.etc / 'config' / 'dhcp').write_text('current-dhcp\n')
        (self.etc / 'config' / 'firewall').write_text('keep-firewall\n')
        make_archive(self.rollback / 'config.tar.gz', {
            'network': 'old-network\n', 'dhcp': 'old-dhcp\n', 'firewall': 'old-firewall\n',
        })
        (self.rollback / 'pending').write_text(pending_text(configs='network,dhcp'))
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'old-network\n')
        self.assertEqual((self.etc / 'config' / 'dhcp').read_text(), 'old-dhcp\n')
        self.assertEqual((self.etc / 'config' / 'firewall').read_text(), 'keep-firewall\n')

    def test_records_a_conflict_notice_for_a_later_saved_change(self):
        (self.etc / 'config' / 'dhcp').write_text('later-dhcp\n')
        make_archive(self.rollback / 'config.tar.gz', { 'network': 'old-network\n', 'dhcp': 'old-dhcp\n' })
        (self.rollback / 'pending').write_text(pending_text(configs='network,dhcp'))
        (self.rollback / 'applied.sha').write_text(f'{md5(self.etc / "config" / "network")}  /etc/config/network\n'
                                                      f'{"0" * 32}  /etc/config/dhcp\n')
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        notice = (self.rollback / 'notice').read_text()
        self.assertIn('dhcp', notice)
        self.assertIn('replaced that later change', notice)

    def test_old_archive_without_pending_is_discarded(self):
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertFalse((self.rollback / 'config.tar.gz').exists())

    def test_no_copy_does_nothing(self):
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertFalse(self.log.exists())


class WatcherTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='lockout-watch-'))
        self.etc = self.tmp / 'etc'
        (self.etc / 'config').mkdir(parents=True)
        (self.etc / 'config' / 'network').write_text('current\n')
        self.dir = self.tmp / 'rollback'
        self.dir.mkdir()
        make_archive(self.dir / 'config.tar.gz', 'old\n')
        self.state = self.tmp / 'snapshot-files'
        self.runtime = self.tmp / 'runtime'
        self.runtime.mkdir()
        self.pidfile = self.tmp / 'rpcd.pid'
        self.log = self.tmp / 'log'
        bindir = self.tmp / 'bin'
        bindir.mkdir()
        pidof = bindir / 'pidof'
        pidof.write_text('#!/bin/sh\ncat "$PIDFILE" 2>/dev/null\n')
        pidof.chmod(0o755)
        logger = bindir / 'logger'
        logger.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$LOGFILE"\n')
        logger.chmod(0o755)
        ubus = bindir / 'ubus'
        ubus.write_text('#!/bin/sh\nprintf "ubus %s\\n" "$*" >> "$LOGFILE"\n')
        ubus.chmod(0o755)
        self.reload = self.tmp / 'reload'
        self.reload.write_text('#!/bin/sh\necho reload >> "$LOGFILE"\n')
        self.reload.chmod(0o755)
        self.env = dict(os.environ, PATH=f'{bindir}:{os.environ["PATH"]}',
                        PIDFILE=str(self.pidfile), LOGFILE=str(self.log))

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def script(self):
        helper = self.tmp / 'helper.sh'
        helper.write_text(HELPER.read_text().replace('"/etc/config/', '"' + str(self.etc / 'config') + '/'))
        text = WATCHER.read_text()
        text = text.replace('/usr/share/easywrt/cortex-restore-config.sh', str(helper))
        text = text.replace('DIR=/etc/cortex-rollback', f'DIR={self.dir}')
        text = text.replace('ETC_CONFIG=/etc/config', f'ETC_CONFIG={self.etc}/config')
        text = text.replace('STATE=/var/run/rpcd/snapshot-files', f'STATE={self.state}')
        text = text.replace('RUNTIME=/var/run/rpcd', f'RUNTIME={self.runtime}')
        text = text.replace('RELOAD=/sbin/reload_config', f'RELOAD={self.reload}')
        text = text.replace('/' + 'tmp/' + 'easywrt-rollback-old.XXXXXX', str(self.tmp / 'ram-old.XXXXXX'))
        p = self.tmp / 'watcher.sh'
        p.write_text(text)
        return p

    def write_pending(self, pending_id=PENDING_ID, end=None, configs='network'):
        (self.dir / 'pending').write_text(pending_text(token=pending_id, end=end, configs=configs))

    def wait_applied(self, timeout=5):
        deadline = time.time() + timeout
        applied = self.dir / 'applied.sha'
        while time.time() < deadline:
            if applied.exists():
                return
            time.sleep(0.02)
        self.fail('watcher did not record the applied checksums')

    def test_deletes_copy_when_apply_never_starts(self):
        self.write_pending(end=time.time() + 1)
        subprocess.run(['/bin/sh', str(self.script()), PENDING_ID, '1'], env=self.env, timeout=6, check=True)
        self.assertFalse((self.dir / 'config.tar.gz').exists())
        self.assertFalse((self.dir / 'pending').exists())

    def test_keeps_copy_while_applying_and_deletes_when_state_ends(self):
        self.pidfile.write_text('4242\n')
        self.write_pending()
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), PENDING_ID, '10'], env=self.env)
        try:
            self.wait_applied()
            self.assertTrue((self.dir / 'config.tar.gz').exists(), 'copy kept while rpcd is applying')
            shutil.rmtree(self.state)
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertFalse((self.dir / 'config.tar.gz').exists())
        self.assertFalse((self.dir / 'pending').exists())
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')

    def test_clears_staged_changes_when_old_config_returns(self):
        self.pidfile.write_text('4242\n')
        self.write_pending()
        (self.etc / 'config' / 'network').write_text('old\n')
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        delta = self.runtime / 'uci-test' / 'network'
        delta.parent.mkdir()
        delta.write_text("network.lan.ipaddr='192.168.78.1'\n")
        proc = subprocess.Popen(['/bin/sh', str(self.script()), PENDING_ID, '10'], env=self.env)
        try:
            self.wait_applied()
            shutil.rmtree(self.state)
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertIn(f'ubus call uci revert {{"ubus_rpc_session":"{SID}","config":"network"}}',
                      self.log.read_text())
        self.assertFalse((self.dir / 'pending').exists())

    def test_rpcd_restart_restores_old_settings_at_limit(self):
        self.pidfile.write_text('4242\n')
        self.write_pending(end=time.time() + 2)
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), PENDING_ID, '2'], env=self.env)
        try:
            time.sleep(0.4)
            self.pidfile.write_text('5555\n')
            proc.wait(timeout=6)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'old\n')
        self.assertFalse((self.dir / 'config.tar.gz').exists())
        self.assertFalse((self.dir / 'pending').exists())
        self.assertFalse((self.dir / 'notice').exists())
        self.assertIn('reload', self.log.read_text())

    def test_timeout_rollback_without_other_change_writes_no_notice(self):
        self.pidfile.write_text('4242\n')
        self.write_pending(end=time.time() + 5)
        (self.etc / 'config' / 'network').write_text('new\n')
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), PENDING_ID, '5'], env=self.env)
        try:
            self.wait_applied()
            # rpcd has put the old files back, but its snapshot directory is
            # still there: the watcher must not call this a later change.
            (self.etc / 'config' / 'network').write_text('old\n')
            proc.wait(timeout=10)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'old\n')
        self.assertFalse((self.dir / 'notice').exists())
        self.assertFalse((self.dir / 'conflict').exists())
        self.assertEqual(list(self.tmp.glob('ram-old.*')), [])

    def test_timeout_rollback_with_real_other_change_keeps_notice(self):
        self.pidfile.write_text('4242\n')
        self.write_pending(end=time.time() + 5)
        (self.etc / 'config' / 'network').write_text('new\n')
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), PENDING_ID, '5'], env=self.env)
        try:
            self.wait_applied()
            (self.etc / 'config' / 'network').write_text('later\n')
            proc.wait(timeout=10)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'old\n')
        notice = (self.dir / 'notice').read_text()
        self.assertIn('network', notice)
        self.assertIn('replaced that later change', notice)
        self.assertIn('record_later_conflicts', WATCHER.read_text())

    def test_watcher_only_records_conflicts_when_old_files_differ(self):
        text = WATCHER.read_text()
        self.assertNotIn('check.tmp', text)
        self.assertIn('prepare_old', text)
        self.assertIn('record_later_conflicts', text)
        self.assertIn('cleanup_old', text)

    def test_timeout_rollback_with_one_file_already_restored_writes_no_notice(self):
        self.pidfile.write_text('4242\n')
        self.write_pending(end=time.time() + 5, configs='network,dhcp')
        make_archive(self.dir / 'config.tar.gz', { 'network': 'old-network\n', 'dhcp': 'old-dhcp\n' })
        (self.etc / 'config' / 'network').write_text('new-network\n')
        (self.etc / 'config' / 'dhcp').write_text('new-dhcp\n')
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), PENDING_ID, '5'], env=self.env)
        try:
            self.wait_applied()
            # rpcd has put back the first of two files; the second is still new.
            (self.etc / 'config' / 'network').write_text('old-network\n')
            proc.wait(timeout=10)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'old-network\n')
        self.assertEqual((self.etc / 'config' / 'dhcp').read_text(), 'old-dhcp\n')
        self.assertFalse((self.dir / 'notice').exists())
        self.assertEqual(list(self.tmp.glob('ram-old.*')), [])

    def test_empty_file_during_rewrite_is_not_a_conflict(self):
        self.pidfile.write_text('4242\n')
        self.write_pending(end=time.time() + 5)
        (self.etc / 'config' / 'network').write_text('new\n')
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), PENDING_ID, '5'], env=self.env)
        try:
            self.wait_applied()
            cfg = self.etc / 'config' / 'network'
            cfg.write_text('')
            time.sleep(0.5)
            cfg.write_text('old\n')
            proc.wait(timeout=10)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'old\n')
        self.assertFalse((self.dir / 'notice').exists())
        self.assertFalse((self.dir / 'conflict').exists())
        self.assertEqual(list(self.tmp.glob('ram-old.*')), [])

    def test_confirmed_during_final_wait_keeps_new_settings(self):
        self.pidfile.write_text('4242\n')
        # Slow disks need a few seconds for the sync calls before the limit.
        end = int(time.time()) + 6
        self.write_pending(end=end)
        (self.etc / 'config' / 'network').write_text('new\n')
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), PENDING_ID, '6'], env=self.env)
        try:
            self.wait_applied()
            time.sleep(max(0, end + 0.4 - time.time()))
            (self.dir / 'confirmed').write_text(PENDING_ID + '\n')
            proc.wait(timeout=8)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'new\n')
        self.assertFalse((self.dir / 'config.tar.gz').exists())
        self.assertFalse((self.dir / 'pending').exists())
        self.assertEqual(list(self.tmp.glob('ram-old.*')), [])

    def test_removes_ram_copy_when_kept(self):
        self.pidfile.write_text('4242\n')
        self.write_pending()
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), PENDING_ID, '10'], env=self.env)
        try:
            time.sleep(0.6)
            self.assertTrue(list(self.tmp.glob('ram-old.*')), 'old copy was not unpacked in RAM')
            (self.dir / 'confirmed').write_text(PENDING_ID + '\n')
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual(list(self.tmp.glob('ram-old.*')), [])

    def test_removes_ram_copy_when_undo_clears_saved_files(self):
        self.pidfile.write_text('4242\n')
        self.write_pending(end=time.time() + 10)
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), PENDING_ID, '10'], env=self.env)
        try:
            time.sleep(0.6)
            self.assertTrue(list(self.tmp.glob('ram-old.*')), 'old copy was not unpacked in RAM')
            (self.dir / 'pending').unlink()
            (self.dir / 'config.tar.gz').unlink()
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual(list(self.tmp.glob('ram-old.*')), [])
        self.assertFalse((self.dir / 'notice').exists())

    def test_shutdown_while_unconfirmed_keeps_copy_for_boot(self):
        self.pidfile.write_text('4242\n')
        self.write_pending()
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), PENDING_ID, '10'], env=self.env)
        try:
            time.sleep(0.4)
            shutil.rmtree(self.state)
            shutil.rmtree(self.runtime)
            proc.terminate()
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertTrue((self.dir / 'config.tar.gz').exists())
        self.assertTrue((self.dir / 'pending').exists())

    def test_leaves_newer_copy_alone(self):
        self.write_pending(pending_id='tok')
        subprocess.run(['/bin/sh', str(self.script()), 'other-token', '1'], env=self.env, timeout=5, check=True)
        self.assertTrue((self.dir / 'config.tar.gz').exists())
        self.assertTrue((self.dir / 'pending').read_text().startswith('tok\n'))


class HelperTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='lockout-helper-'))
        self.etc = self.tmp / 'etc'
        (self.etc / 'config').mkdir(parents=True)
        self.archive = self.tmp / 'config.tar.gz'
        self.work = self.tmp / 'work'

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def run_helper(self, command):
        text = HELPER.read_text().replace('"/etc/config/', '"' + str(self.etc / 'config') + '/')
        script = self.tmp / 'helper.sh'
        script.write_text(text + '\n' + command + '\n')
        return subprocess.run(['/bin/sh', str(script)], capture_output=True, text=True, timeout=10)

    def test_restore_replaces_only_named_files(self):
        (self.etc / 'config' / 'network').write_text('new-network\n')
        (self.etc / 'config' / 'dhcp').write_text('keep-dhcp\n')
        make_archive(self.archive, { 'network': 'old-network\n', 'dhcp': 'old-dhcp\n' })
        r = self.run_helper(f'restore_config_archive {self.archive} {self.etc / "config"} {self.work} network')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'old-network\n')
        self.assertEqual((self.etc / 'config' / 'dhcp').read_text(), 'keep-dhcp\n')

    def test_conflict_notice_names_the_later_changed_file(self):
        (self.etc / 'config' / 'network').write_text('new-network\n')
        (self.etc / 'config' / 'dhcp').write_text('later-dhcp\n')
        baseline = self.tmp / 'baseline'
        baseline.write_text(
            f'{md5(self.etc / "config" / "network")}  {self.etc / "config" / "network"}\n'
            f'{"0" * 32}  {self.etc / "config" / "dhcp"}\n')
        conflict = self.tmp / 'conflict'
        notice = self.tmp / 'notice'
        r = self.run_helper(
            f'record_conflicts "network dhcp" {baseline} {conflict}; '
            f'write_conflict_notice {conflict} {notice}')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('dhcp', notice.read_text())
        self.assertIn('replaced that later change', notice.read_text())


class ServerRollbackTest(unittest.TestCase):
    plugin = (ROOT / 'overlay/usr/share/rpcd/ucode/cortex-wan.uc').read_text()

    def block(self, name, end):
        start = self.plugin.index(name + ': {')
        return self.plugin[start:self.plugin.index(end, start)]

    def test_arm_saves_selected_configs_and_starts_detached_watcher(self):
        arm = self.block('rollback_arm', 'rollback_status')
        self.assertIn("const RB_CONFIGS = [ 'network', 'dhcp', 'firewall', 'wireless' ];", self.plugin)
        self.assertIn("const sid = trim(req.args?.sid ?? '');", arm)
        self.assertIn('/^[0-9a-fA-F]{16,64}$/', arm)
        self.assertIn("for (let c in configs) if (access('/etc/config/' + c))", arm)
        self.assertIn("join(',', configs)", arm)
        self.assertIn('/usr/bin/setsid /bin/sh ', arm)
        self.assertIn('</dev/null >/dev/null 2>&1 &', arm)
        self.assertIn('boot-seen', arm)
        self.assertNotIn('rb_call(', arm)
        self.assertNotIn('cron', arm)

    def test_confirm_uses_stock_uci_confirm_with_the_armed_session(self):
        confirm = self.block('rollback_confirm', 'rollback_undo')
        self.assertIn("require('ubus').connect().defer('uci', 'confirm'", confirm)
        self.assertIn("require('ubus').connect().defer('uci', 'confirm', { ubus_rpc_session: active.sid }", confirm)
        self.assertIn('RB_CONFIRMED', confirm)
        self.assertIn('rm_saved()', confirm)
        self.assertIn('if (code != 0)', confirm)
        self.assertNotIn('admin/uci/confirm', confirm)
        self.assertNotIn('rb_call(', confirm)

    def test_status_reads_pending_without_ubus(self):
        status = self.block('rollback_status', 'rollback_confirm')
        self.assertIn('const p = pending_active();', status)
        self.assertIn('return { ok: true, active: true, from: p.from, remaining: remaining };', status)
        self.assertIn('notice', status)
        self.assertNotIn('require(\'ubus\')', status)
        self.assertNotIn('rb_call', status)

    def test_undo_uses_stock_uci_rollback_and_restores_old_files(self):
        undo = self.block('rollback_undo', 'certs')
        self.assertIn("require('ubus').connect().defer('uci', 'rollback', { ubus_rpc_session: p.sid }", undo)
        self.assertIn('restore_old(p)', undo)
        self.assertIn("require('ubus').connect().defer('session', 'set', clear", undo)
        self.assertIn('RB_ROOT', undo)
        self.assertNotIn('rb_call(', undo)
        self.assertNotIn('/bin/tar', undo)

    def test_undo_records_conflicts_before_rollback_and_not_after(self):
        undo = self.block('rollback_undo', 'certs')
        restore = self.plugin[self.plugin.index('function restore_old('):self.plugin.index('function dfping()')]
        self.assertNotIn('record_conflicts', restore)
        self.assertIn('record_conflicts', undo)
        self.assertLess(undo.index('record_conflicts'), undo.index("defer('uci', 'rollback'"))
        self.assertIn('&& record_conflicts', undo)

    def test_undo_without_other_change_gives_no_notice(self):
        undo = self.block('rollback_undo', 'certs')
        restore = self.plugin[self.plugin.index('function restore_old('):self.plugin.index('function dfping()')]
        # Conflicts are taken against the applied baseline before rollback.
        # With no later change the baseline still matches, so no conflict is
        # recorded and write_conflict_notice has nothing to write.
        self.assertLess(undo.index('record_conflicts'), undo.index("defer('uci', 'rollback'"))
        self.assertIn('write_conflict_notice', restore)
        self.assertNotIn('record_conflicts', restore)

    def test_undo_with_real_other_change_records_conflict_before_rollback(self):
        undo = self.block('rollback_undo', 'certs')
        self.assertIn('record_conflicts', undo)
        self.assertLess(undo.index('record_conflicts'), undo.index("defer('uci', 'rollback'"))
        self.assertIn('write_conflict_notice', self.plugin[self.plugin.index('function restore_old('):self.plugin.index('function dfping()')])

    def test_undo_removes_saved_copy_before_reply_ok(self):
        undo = self.block('rollback_undo', 'certs')
        self.assertIn('const removed = rm_saved();', undo)
        self.assertLess(undo.index('rm_saved()'), undo.index('ok: true, from: p.from'))
        self.assertIn('The old settings are back, but the saved copy could not be removed.', undo)

    def test_panel_does_not_override_stock_controller_and_uses_stock_rpc(self):
        self.assertFalse((ROOT / 'overlay/usr/share/ucode/luci/controller/admin/uci.uc').exists())
        pending = (ROOT / 'overlay/www/luci-static/resources/cortex/pending.js').read_text()
        self.assertNotIn('admin/uci/confirm', pending)
        self.assertIn("method: 'rollback_confirm'", pending)
        self.assertIn("method: 'rollback_status'", pending)
        self.assertIn('notice', pending)
        setjs = (ROOT / 'overlay/www/luci-static/resources/cortex/set.js').read_text()
        self.assertIn("params: [ 'timeout', 'from', 'sid', 'configs' ]", setjs)
        self.assertIn("const touched = configs || [ 'network', 'dhcp', 'firewall' ]", setjs)
        repeater = (ROOT / 'overlay/www/luci-static/resources/cortex/repeaterui.js').read_text()
        self.assertIn("set.applyRollback(to, [ 'network', 'dhcp', 'firewall', 'wireless' ])", repeater)
        wan = (ROOT / 'overlay/www/luci-static/resources/cortex/wifiwanui.js').read_text()
        self.assertIn("set.applyRollback(t.address, [ 'network', 'dhcp', 'firewall' ])", wan)

    def test_boot_hook_runs_after_snapshot_and_restore_state_is_cleaned_by_backup(self):
        init = INIT.read_text()
        self.assertIn('START=13', init)
        self.assertIn('.restore-pending', init)
        backup = (ROOT / 'overlay/usr/share/ucode/cortex/backup.uc').read_text()
        self.assertIn('/etc/cortex-rollback/config.tar.gz', backup)
        self.assertIn('/etc/cortex-rollback/pending', backup)
        deactivate = (ROOT / 'packaging/deactivate.sh').read_text()
        self.assertIn('.restore-pending', deactivate)


if __name__ == '__main__':
    unittest.main()
