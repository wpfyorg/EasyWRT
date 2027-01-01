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


def make_archive(path, content):
    src = path.parent / ('archive-src-' + str(time.time_ns()))
    cfg = src / 'etc' / 'config'
    cfg.mkdir(parents=True)
    (cfg / 'network').write_text(content)
    with tarfile.open(path, 'w:gz', format=tarfile.USTAR_FORMAT) as tf:
        tf.add(cfg, arcname='etc/config')
    shutil.rmtree(src)


def pending_text(token='tok', boot='old-boot', end=None):
    return f'{token}\n{boot}\n{int(end if end is not None else time.time() + 60)}\n'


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
        self.bootid.write_text('new-boot\n')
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
        text = text.replace('/etc/cortex-rollback', str(self.rollback))
        text = text.replace('/proc/sys/kernel/random/boot_id', str(self.bootid))
        text = text.replace('restore_config_archive "$backup" /etc/config "$tmp"', f'restore_config_archive "$backup" {self.etc}/config "$tmp"')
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
        lines = self.log.read_text().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertIn('restored the old settings', lines[0])

    def test_does_not_restore_after_confirmation_limit(self):
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        (self.rollback / 'pending').write_text(pending_text(end=time.time() - 1))
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertFalse((self.rollback / 'config.tar.gz').exists())
        self.assertFalse((self.rollback / 'pending').exists())
        self.assertFalse(self.log.exists())

    def test_does_not_restore_in_same_boot(self):
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        (self.rollback / 'pending').write_text(pending_text(boot='new-boot'))
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertTrue((self.rollback / 'config.tar.gz').exists())

    def test_damaged_archive_leaves_current_config_alone(self):
        (self.rollback / 'config.tar.gz').write_bytes(b'not a tar archive')
        (self.rollback / 'pending').write_text(pending_text())
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertFalse((self.rollback / 'config.tar.gz').exists())
        lines = self.log.read_text().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertIn('could not be read', lines[0])

    def test_restore_marker_has_priority(self):
        self.marker.parent.mkdir(parents=True)
        self.marker.write_text('pending\n')
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        (self.rollback / 'pending').write_text(pending_text())
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertFalse((self.rollback / 'config.tar.gz').exists())
        self.assertTrue(self.marker.exists())
        self.assertFalse(self.log.exists())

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
        text = WATCHER.read_text()
        text = text.replace('/usr/share/easywrt/cortex-restore-config.sh', str(HELPER))
        text = text.replace('DIR=/etc/cortex-rollback', f'DIR={self.dir}')
        text = text.replace('ETC_CONFIG=/etc/config', f'ETC_CONFIG={self.etc}/config')
        text = text.replace('STATE=/var/run/rpcd/snapshot-files', f'STATE={self.state}')
        text = text.replace('RUNTIME=/var/run/rpcd', f'RUNTIME={self.runtime}')
        text = text.replace('RELOAD=/sbin/reload_config', f'RELOAD={self.reload}')
        p = self.tmp / 'watcher.sh'
        p.write_text(text)
        return p

    def write_pending(self, token='tok', end=None):
        (self.dir / 'pending').write_text(pending_text(token=token, end=end))

    def test_deletes_copy_when_apply_never_starts(self):
        self.write_pending(end=time.time() + 1)
        subprocess.run(['/bin/sh', str(self.script()), 'tok', '1'], env=self.env, timeout=6, check=True)
        self.assertFalse((self.dir / 'config.tar.gz').exists())
        self.assertFalse((self.dir / 'pending').exists())

    def test_keeps_copy_while_applying_and_deletes_when_state_ends(self):
        self.pidfile.write_text('4242\n')
        self.write_pending()
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), 'tok', '10'], env=self.env)
        try:
            time.sleep(1.4)
            self.assertTrue((self.dir / 'config.tar.gz').exists(), 'copy kept while rpcd is applying')
            shutil.rmtree(self.state)
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertFalse((self.dir / 'config.tar.gz').exists())
        self.assertFalse((self.dir / 'pending').exists())
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')

    def test_clears_staged_changes_when_apply_state_ends(self):
        self.pidfile.write_text('4242\n')
        sid = '0123456789abcdef0123456789abcdef'
        (self.dir / 'pending').write_text(
            f'tok\nold-boot\n{int(time.time() + 60)}\n192.168.78.1\n{sid}\n')
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        delta = self.runtime / 'uci-test' / 'network'
        delta.parent.mkdir()
        delta.write_text("network.lan.ipaddr='192.168.78.1'\n")
        proc = subprocess.Popen(['/bin/sh', str(self.script()), 'tok', '10'], env=self.env)
        try:
            time.sleep(1.2)
            shutil.rmtree(self.state)
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertIn(f'ubus call uci revert {{"ubus_rpc_session":"{sid}","config":"network"}}',
                      self.log.read_text())
        self.assertFalse((self.dir / 'pending').exists())

    def test_rpcd_restart_restores_old_settings_at_limit(self):
        self.pidfile.write_text('4242\n')
        self.write_pending(end=time.time() + 2)
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), 'tok', '2'], env=self.env)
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
        self.assertIn('reload', self.log.read_text())

    def test_shutdown_while_unconfirmed_keeps_copy_for_boot(self):
        self.pidfile.write_text('4242\n')
        self.write_pending()
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        proc = subprocess.Popen(['/bin/sh', str(self.script()), 'tok', '10'], env=self.env)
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
        self.write_pending(token='tok')
        subprocess.run(['/bin/sh', str(self.script()), 'other-token', '1'], env=self.env, timeout=5, check=True)
        self.assertTrue((self.dir / 'config.tar.gz').exists())
        self.assertTrue((self.dir / 'pending').read_text().startswith('tok\n'))


class ServerRollbackTest(unittest.TestCase):
    plugin = (ROOT / 'overlay/usr/share/rpcd/ucode/cortex-wan.uc').read_text()

    def block(self, name, end):
        start = self.plugin.index(name + ': {')
        return self.plugin[start:self.plugin.index(end, start)]

    def test_arm_saves_detached_rollback_copy_and_watcher(self):
        arm = self.block('rollback_arm', 'rollback_status')
        self.assertIn("const sid = trim(req.args?.sid ?? '')", arm)
        self.assertIn('/^[0-9a-fA-F]{16,64}$/', arm)
        self.assertIn("'/bin/tar', '-czf', tmp, '-C', '/', 'etc/config'", arm)
        self.assertIn('rename(tmp, RB_ARCHIVE)', arm)
        self.assertIn('rename(ptmp, RB_PENDING)', arm)
        self.assertIn("token + '\\n' + boot", arm)
        self.assertIn("+ sid + '\\n'", arm)
        self.assertIn('/usr/bin/setsid /bin/sh ', arm)
        self.assertIn('RB_START', arm)
        self.assertIn('</dev/null >/dev/null 2>&1 &', arm)
        self.assertNotIn('rb_call(', arm)
        self.assertNotIn('cron', arm)

    def test_confirm_uses_stock_uci_confirm_from_rpcd_without_from(self):
        confirm = self.block('rollback_confirm', 'rollback_undo')
        self.assertIn('const p = pending_active();', confirm)
        self.assertIn('const confirm = { ubus_rpc_session: p.sid };', confirm)
        self.assertIn("ubus call uci confirm ", confirm)
        self.assertIn("const cmd = '/usr/bin/setsid /bin/sh -c '", confirm)
        self.assertIn("sprintf('%J', confirm)", confirm)
        self.assertNotIn('json(confirm)', confirm)
        self.assertIn('&& rm -f ', confirm)
        self.assertNotIn('p.from', confirm)
        self.assertNotIn('rb_call(', confirm)

    def test_status_reads_pending_without_ubus(self):
        status = self.block('rollback_status', 'rollback_undo')
        self.assertIn('const p = pending_active();', status)
        self.assertIn('return { ok: true, active: true, from: p.from, remaining: remaining };', status)
        self.assertNotIn('token', status)
        self.assertNotIn('rb_call', status)
        self.assertNotIn('root_rollback', status)

    def test_undo_uses_detached_stock_rollback_and_clears_root_session(self):
        undo = self.block('rollback_undo', 'certs')
        self.assertIn('ubus call uci rollback', undo)
        self.assertIn('ubus call session set', undo)
        self.assertIn("sprintf('%J', rollback)", undo)
        self.assertIn("sprintf('%J', clear)", undo)
        self.assertIn("'/usr/bin/setsid /bin/sh -c ' + q(script)", undo)
        self.assertNotIn('/bin/sh -c "', undo)
        self.assertNotIn('rm -f', undo)
        self.assertNotIn('rb_call(', undo)
        self.assertNotIn('tar', undo)
        self.assertNotIn('restore_config_archive', undo)

    def test_panel_does_not_override_stock_controller_and_uses_stock_rpc(self):
        self.assertFalse((ROOT / 'overlay/usr/share/ucode/luci/controller/admin/uci.uc').exists())
        pending = (ROOT / 'overlay/www/luci-static/resources/cortex/pending.js').read_text()
        self.assertNotIn('admin/uci/confirm', pending)
        self.assertIn("method: 'rollback_confirm'", pending)
        self.assertIn('callConfirm()', pending)
        setjs = (ROOT / 'overlay/www/luci-static/resources/cortex/set.js').read_text()
        self.assertIn("object: 'uci', method: 'apply', params: [ 'timeout', 'rollback' ]", setjs)
        self.assertIn("method: 'rollback_confirm'", setjs)
        self.assertNotIn('admin/uci/apply_rollback', setjs)
        self.assertNotIn('admin/uci/confirm', setjs)

    def test_only_administrators_can_use_the_bar_calls(self):
        import json
        for name in ('easywrt-network.json', 'luci-app-cortex.json'):
            acl = json.loads((ROOT / 'overlay/usr/share/rpcd/acl.d' / name).read_text())
            group = next(iter(acl.values()))
            self.assertTrue({'rollback_arm', 'rollback_confirm', 'rollback_status', 'rollback_undo'}
                            <= set(group['write']['ubus']['cortex.wan']), name)
            self.assertNotIn('rollback_remember', group['write']['ubus']['cortex.wan'], name)
            self.assertTrue({'apply', 'confirm'} <= set(group['write']['ubus']['uci']), name)
            self.assertEqual(group['read']['ubus']['cortex.wan'], ['certs'], name)


if __name__ == '__main__':
    unittest.main()
