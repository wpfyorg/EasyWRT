import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INIT = ROOT / 'overlay/etc/init.d/easywrt-lockout-rollback'
WATCHER = ROOT / 'overlay/usr/share/easywrt/cortex-rollback.sh'


def make_archive(path, content):
    src = path.parent / 'archive-src'
    cfg = src / 'etc' / 'config'
    cfg.mkdir(parents=True)
    (cfg / 'network').write_text(content)
    with tarfile.open(path, 'w:gz', format=tarfile.USTAR_FORMAT) as tf:
        tf.add(cfg, arcname='etc/config')


class BootRollbackTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='lockout-boot-'))
        self.etc = self.tmp / 'etc'
        (self.etc / 'config').mkdir(parents=True)
        (self.etc / 'config' / 'network').write_text('current\n')
        self.rollback = self.etc / 'cortex-rollback'
        self.rollback.mkdir(mode=0o700)
        self.marker = self.etc / 'easywrt-backups' / '.restore-pending'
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
        text = text.replace('/etc/easywrt-backups', f'{self.etc}/easywrt-backups')
        text = text.replace('/etc/cortex-rollback', str(self.rollback))
        text = text.replace('rm -rf /etc/config', f'rm -rf {self.etc}/config')
        text = text.replace('mv "$tmp/etc/config" /etc/config', f'mv "$tmp/etc/config" {self.etc}/config')
        script = self.tmp / 'boot.sh'
        script.write_text(text + '\nboot\n')
        return subprocess.run(['/bin/sh', str(script)], env=self.env, capture_output=True, text=True, timeout=10)

    def test_restores_old_config_syncs_and_deletes_copy(self):
        make_archive(self.rollback / 'config.tar.gz', 'old\n')
        (self.rollback / 'pending').write_text('token\n')
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'old\n')
        self.assertFalse((self.rollback / 'config.tar.gz').exists())
        self.assertFalse((self.rollback / 'pending').exists())
        self.assertFalse((self.rollback / 'restore.tmp').exists())
        lines = self.log.read_text().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertIn('restored the old settings', lines[0])

    def test_damaged_archive_leaves_current_config_alone(self):
        (self.rollback / 'config.tar.gz').write_bytes(b'not a tar archive')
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
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertFalse((self.rollback / 'config.tar.gz').exists(), 'stale lockout copy cannot override backup restore later')
        self.assertTrue(self.marker.exists())
        self.assertFalse(self.log.exists())

    def test_no_copy_does_nothing(self):
        r = self.run_boot()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.etc / 'config' / 'network').read_text(), 'current\n')
        self.assertFalse(self.log.exists())


class WatcherTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='lockout-watch-'))
        self.dir = self.tmp / 'rollback'
        self.dir.mkdir()
        (self.dir / 'config.tar.gz').write_bytes(b'saved')
        (self.dir / 'pending').write_text('tok\n')
        self.state = self.tmp / 'snapshot-files'

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def script(self, never_start_short=False):
        text = WATCHER.read_text()
        text = text.replace('DIR=/etc/cortex-rollback', f'DIR={self.dir}')
        text = text.replace('STATE=/var/run/rpcd/snapshot-files', f'STATE={self.state}')
        text = text.replace('/var/run/rpcd', f'{self.tmp}/runtime')
        (self.tmp / 'runtime').mkdir(exist_ok=True)
        if sys.platform == 'darwin':
            text = text.replace("stat -c '%i %Y %Z %s'", "stat -f '%i %m %c %z'")
        if never_start_short:
            text = text.replace('while [ "$i" -lt 20 ]', 'while [ "$i" -lt 1 ]')
        p = self.tmp / 'watcher.sh'
        p.write_text(text)
        return p

    def test_deletes_copy_when_apply_never_starts(self):
        p = self.script(never_start_short=True)
        subprocess.run(['/bin/sh', str(p), 'tok', '1'], timeout=8, check=True)
        self.assertFalse((self.dir / 'config.tar.gz').exists())
        self.assertFalse((self.dir / 'pending').exists())

    def test_keeps_copy_while_rpcd_applies_then_deletes_when_state_ends(self):
        self.state.mkdir()
        f = self.state / 'network'
        f.write_text('one')
        p = self.script()
        proc = subprocess.Popen(['/bin/sh', str(p), 'tok', '2'])
        try:
            time.sleep(0.3)
            f.write_text('two-longer')
            time.sleep(0.3)
            self.assertTrue((self.dir / 'config.tar.gz').exists(), 'copy kept while rpcd is applying')
            shutil.rmtree(self.state)
            proc.wait(timeout=8)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertFalse((self.dir / 'config.tar.gz').exists())
        self.assertFalse((self.dir / 'pending').exists())

    def test_keeps_copy_when_runtime_disappears_during_shutdown(self):
        self.state.mkdir()
        (self.state / 'network').write_text('one')
        p = self.script()
        proc = subprocess.Popen(['/bin/sh', str(p), 'tok', '2'])
        try:
            time.sleep(0.3)
            shutil.rmtree(self.state)
            shutil.rmtree(self.tmp / 'runtime')
            proc.wait(timeout=8)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertTrue((self.dir / 'config.tar.gz').exists())
        self.assertTrue((self.dir / 'pending').exists())

    def test_leaves_newer_copy_alone(self):
        p = self.script(never_start_short=True)
        subprocess.run(['/bin/sh', str(p), 'other-token', '1'], timeout=8, check=True)
        self.assertTrue((self.dir / 'config.tar.gz').exists())
        self.assertEqual((self.dir / 'pending').read_text(), 'tok\n')


if __name__ == '__main__':
    unittest.main()
