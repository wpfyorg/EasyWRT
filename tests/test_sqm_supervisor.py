"""Host tests for the Automatic speed supervisor process lifecycle."""
import contextlib
import os
import signal
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SUPERVISOR = ROOT / 'overlay/usr/libexec/easywrt-cake-autorate'


class SupervisorTest(unittest.TestCase):
    def make_supervisor(self, child_body, wan_ready=True, ifup_marker=True):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        conf = base / 'conf'
        run = base / 'run'
        lib = base / 'lib'
        bin_dir = base / 'bin'
        for d in (conf, run, lib, bin_dir):
            d.mkdir()
        init_log = base / 'init.log'
        init = base / 'sqm-init'
        init.write_text(f'#!/bin/sh\necho "$*" >> {init_log}\n')
        init.chmod(0o755)
        tc = base / 'tc'
        tc.write_text("#!/bin/sh\necho 'qdisc cake 8001:'\n")
        tc.chmod(0o755)
        ip = bin_dir / 'ip'
        if wan_ready:
            ip.write_text("#!/bin/sh\necho '5: eth0    inet 192.0.2.1/24 scope global eth0'\n")
        else:
            ip.write_text(
                "#!/bin/sh\n"
                f"[ -e '{base}/wan-up' ] && echo '5: eth0    inet 192.0.2.1/24 scope global eth0'\n"
                "exit 0\n")
        ip.chmod(0o755)
        child_log = base / 'child.log'
        child = lib / 'cake-autorate.sh'
        child.write_text(f'#!/bin/sh\necho "$$" >> {child_log}\n{child_body}\n')
        child.chmod(0o755)
        src = SUPERVISOR.read_text()
        for old, new in [
            ('CONF_DIR=/etc/easywrt-cake-autorate', f'CONF_DIR={conf}'),
            ('RUN_DIR=/var/run/easywrt-cake-autorate', f'RUN_DIR={run}'),
            ('LIB_DIR=/usr/lib/easywrt-cake-autorate', f'LIB_DIR={lib}'),
            ('SQM_INIT=/etc/init.d/sqm', f'SQM_INIT={init}'),
            ('EXT_INIT=/etc/init.d/cake-autorate', f'EXT_INIT={base}/no-ext'),
            ('TC=/sbin/tc', f'TC={tc}'),
            ('[ -x "$TC" ] || TC=/usr/sbin/tc', ':'),
            ('/usr/bin/setsid /usr/bin/env bash "$LIB_DIR/cake-autorate.sh" "$conf"',
             '/bin/sh "$LIB_DIR/cake-autorate.sh" "$conf"'),
            ('sleep 5 &', 'sleep 0.05 &'),
            ('sleep 0.1 2>/dev/null || sleep 1', 'sleep 0.05'),
            ('IFUP_WAIT=15', 'IFUP_WAIT=2'),
            ('1) delay=2 ;;', '1) delay=0 ;;'),
            ('2) delay=6 ;;', '2) delay=0 ;;'),
            ('3) delay=12 ;;', '3) delay=0 ;;'),
            ('*) delay=60 ;;', '*) delay=0 ;;'),
        ]:
            self.assertIn(old, src)
            src = src.replace(old, new)
        sup = base / 'supervisor'
        sup.write_text(src)
        sup.chmod(0o755)
        (conf / 'config.ew_wan.sh').write_text("ul_if='eth0'\ndl_if='ifb4eth0'\n")
        if ifup_marker:
            (run / 'ifup-wan').write_text('')
        env = os.environ.copy()
        env['PATH'] = f'{bin_dir}:{env["PATH"]}'
        proc = subprocess.Popen(['/bin/sh', str(sup)], env=env,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.base = base
        self.addCleanup(self.stop_proc, proc)
        return proc, base, conf, run, init_log, child_log

    def stop_proc(self, proc):
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        for pidfile in (self.base / 'run').glob('*.pid'):
            with contextlib.suppress(OSError, ValueError):
                os.kill(int(pidfile.read_text().strip()), signal.SIGKILL)

    def wait_for(self, predicate, timeout=5):
        end = time.time() + timeout
        while time.time() < end:
            if predicate():
                return True
            time.sleep(0.05)
        return predicate()

    def lines(self, path):
        return path.read_text().splitlines() if path.exists() else []

    def test_waits_for_wan_address_before_starting_child(self):
        proc, base, conf, run, init_log, child_log = self.make_supervisor(
            'while :; do sleep 1; done', wan_ready=False)
        time.sleep(0.4)
        self.assertEqual(self.lines(child_log), [], 'started without a WAN address')
        self.assertFalse((run / 'ew_wan.pid').exists(), 'started without a WAN address')
        (base / 'wan-up').touch()
        self.assertTrue(self.wait_for(
            lambda: self.lines(child_log)), 'child did not start after WAN address appeared')

    def test_waits_for_ifup_hook_after_wan_address(self):
        proc, base, conf, run, init_log, child_log = self.make_supervisor(
            'while :; do sleep 1; done', ifup_marker=False)
        time.sleep(0.4)
        self.assertEqual(self.lines(child_log), [], 'started before the ifup hook ran')
        self.assertFalse((run / 'ew_wan.pid').exists(), 'started before the ifup hook ran')
        (run / 'ifup-wan').touch()
        self.assertTrue(self.wait_for(
            lambda: self.lines(child_log)), 'child did not start after the ifup hook ran')

    def test_starts_without_the_ifup_hook_after_a_wait(self):
        proc, base, conf, run, init_log, child_log = self.make_supervisor(
            'while :; do sleep 1; done', ifup_marker=False)
        self.assertTrue(self.wait_for(
            lambda: self.lines(child_log), timeout=5),
            'child waited forever without the ifup hook')

    def test_wan_ifup_hook_tracks_interface_state(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        run = base / 'run'
        src = (ROOT / 'overlay/etc/hotplug.d/iface/99-easywrt-cake-autorate').read_text()
        hook = base / 'hook'
        hook.write_text(src.replace('/var/run/easywrt-cake-autorate', str(run)))
        hook.chmod(0o755)
        env = os.environ.copy()
        env.update(ACTION='ifup', INTERFACE='wan')
        subprocess.run(['/bin/sh', str(hook)], env=env, check=True)
        self.assertTrue((run / 'ifup-wan').exists())
        env['ACTION'] = 'ifdown'
        subprocess.run(['/bin/sh', str(hook)], env=env, check=True)
        self.assertFalse((run / 'ifup-wan').exists())

    def test_stop_does_not_wait_forever_for_stuck_child(self):
        proc, base, conf, run, init_log, child_log = self.make_supervisor(
            "trap '' TERM\nwhile :; do sleep 1; done")
        self.assertTrue(self.wait_for(
            lambda: (run / 'ew_wan.state').exists()), 'child did not start')
        (conf / 'config.ew_wan.sh').unlink()
        self.assertTrue(self.wait_for(
            lambda: not (run / 'ew_wan.state').exists(), timeout=4),
            'supervisor stuck stopping a child that ignores TERM')

    def test_failed_retry_restores_fixed_speeds_again(self):
        proc, base, conf, run, init_log, child_log = self.make_supervisor('exit 1')
        self.assertTrue(self.wait_for(
            lambda: len(self.lines(child_log)) >= 3), 'child did not retry')
        self.assertTrue(self.wait_for(
            lambda: len(self.lines(init_log)) >= 3), 'fixed speeds not restored on every failure')


if __name__ == '__main__':
    unittest.main()
