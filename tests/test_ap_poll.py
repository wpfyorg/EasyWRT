import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
LIB = ROOT / 'overlay/usr/libexec'
BUILDS = sorted(ROOT.glob('.work/ctest*/ucode'))
AP = 'abcdef123456'
PAIR = '{"ssid":"Home","channel":6}\n{"clients":{"aa:bb:cc:dd:ee:ff":{"assoc":true,"signal":-54},"00:11:22:33:44:55":{"assoc":false}}}\n'


@unittest.skipUnless(BUILDS, 'requires local ucode builds with fs.so')
class PollTest(unittest.TestCase):
    def test_poll(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ap = base / 'aps' / AP
                ap.mkdir(parents=True, mode=0o700)
                cache = base / 'cache' / (AP + '.json')
                for name, value in dict(address='192.168.1.5', port='2222', key='test',
                                        known_hosts=f'easywrt-{AP} ssh-ed25519 AAAA').items():
                    (ap / name).write_text(value)
                ssh = base / 'mock'
                ssh.write_text('''#!/bin/sh
if [ "$1" = -V ]; then echo "$VERSION" >&2; exit; fi
echo "$@" > "$BASE/log"
case "$MODE" in
    remove) rm enabled;;
    fail) exit 1;;
    slow) exec sleep 3;;
    flood) exec dd if=/dev/zero bs=1024 count=512;;
esac
cat "$BASE/data"
''')
                ssh.chmod(0o700)
                cmd = shlex.join([str(binary), '-L', str(binary.parent / '*.so'), str(LIB / 'easywrt-ap-report.uc')])
                script = (LIB / 'easywrt-ap-poll').read_text().split('while :; do')[0] + 'cycle\n'
                script = (script.replace('/etc/easywrt-aps', str(base / 'aps'))
                          .replace('/tmp/easywrt-aps', str(cache.parent))
                          .replace('/usr/bin/ssh-openssh /usr/bin/ssh', str(ssh))
                          .replace('"$report"', cmd).replace('sleep 8', 'sleep 1'))
                log = base / 'log'

                def run(data=PAIR, mode='', version='OpenSSH_9'):
                    (base / 'data').write_text(data)
                    log.unlink(missing_ok=True)
                    subprocess.run(['sh', '-c', script], check=True, timeout=5,
                                   env=dict(os.environ, BASE=tmp, MODE=mode, VERSION=version))
                    if cache.exists():
                        self.assertEqual(cache.stat().st_mode & 0o777, 0o600)
                        return json.loads(cache.read_text())

                self.assertIsNone(run())
                self.assertFalse(log.exists())
                (ap / 'enabled').touch()
                self.assertEqual(run(version='Dropbear')['error'], 'no_openssh')
                self.assertFalse(log.exists())
                out = run(PAIR + PAIR.replace('aa:bb:cc:dd:ee:ff', 'AA:BB:CC:DD:EE:FF'))
                self.assertTrue(out['online'])
                mac = 'AA:BB:CC:DD:EE:FF'
                self.assertEqual(out['clients'], [dict(mac=mac, name=mac, ssid='Home', channel=6, signal=-54)])
                for arg in ['-F /dev/null', 'StrictHostKeyChecking=yes', 'HostKeyAlias=easywrt-' + AP,
                            'GlobalKnownHostsFile=/dev/null', 'PasswordAuthentication=no', '-p 2222']:
                    self.assertIn(arg, log.read_text())
                self.assertTrue(log.read_text().strip().endswith('root@192.168.1.5 exit 1'))
                self.assertTrue(run('EMPTY\n')['online'])
                self.assertEqual(run()['ports'], [])
                ports = PAIR + 'NET\nP lan1 1 1000 full 12345678901 20 02:aa:bb:cc:dd:ee\nP lan2 0 - - 0 0 -\n'
                gateway = 'G br-lan 02:aa:bb:cc:dd:ef\n'
                out = run(ports + gateway + 'F lan1\n')
                self.assertEqual(out['ports'][0], dict(device='lan1', label='lan1', up=True, speed=1000,
                    duplex='full', rx_bytes=12345678901, tx_bytes=20, mac='02:AA:BB:CC:DD:EE'))
                self.assertIsNone(out['ports'][1]['speed'])
                self.assertEqual(out['uplink'], dict(device='lan1', kind='ethernet', peer='02:AA:BB:CC:DD:EF', confirmed=True))
                for extra in ['', 'F lan1\nF lan2\n', 'F lan2\n', 'M mesh0 02:aa:bb:cc:dd:ee\nM mesh0 02:aa:bb:cc:dd:fa\nF mesh0\n']:
                    self.assertNotIn('uplink', run(ports + gateway + extra))
                mesh = run(ports + gateway + 'M mesh0 02:aa:bb:cc:dd:ee\nF mesh0\n')
                self.assertEqual(mesh['uplink']['peer'], '02:AA:BB:CC:DD:EE')
                for tag, kind in [('M', 'mesh'), ('W', 'wifi')]:
                    out = run('EMPTY\nNET\n' + gateway + tag + ' wlan0 02:aa:bb:cc:dd:ef\nF wlan0\n')
                    self.assertEqual(out['uplink']['kind'], kind)
                for bad in ['', '{}\n', PAIR + 'EMPTY\n', PAIR.replace('true', '1'), PAIR.replace('aa:', 'xx:')]:
                    self.assertEqual(run(bad)['error'], 'malformed')
                for mode, error in [('fail', 'ssh'), ('slow', 'timeout'), ('flood', 'ssh')]:
                    self.assertEqual(run(mode=mode)['error'], error)
                (ap / 'address').write_text('8.8.8.8')
                self.assertEqual(run()['error'], 'config')
                self.assertFalse(log.exists())
                (ap / 'address').write_text('10.0.0.1')
                for name, value in [('address', '10.0.0.1\n10.0.0.2'), ('port', '22\n23'),
                                    ('port', '0'), ('port', '65536'), ('port', '22x')]:
                    old_value = (ap / name).read_text()
                    (ap / name).write_text(value)
                    self.assertEqual(run()['error'], 'config')
                    self.assertFalse(log.exists())
                    (ap / name).write_text(old_value)
                cache.unlink()
                self.assertIsNone(run(mode='remove'))
                cache.touch()
                self.assertIsNone(run())
                (ap / 'enabled').touch()
                (base / 'aps' / 'poll-disabled').write_text('1\n')
                cache.unlink(missing_ok=True)
                log.unlink(missing_ok=True)
                self.assertIsNone(run())
                self.assertFalse(log.exists())
                (base / 'aps' / 'poll-disabled').unlink()
                self.assertTrue(run()['online'])

    def test_cadence_follows_ui_marker(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ap = base / 'aps' / AP
                ap.mkdir(parents=True, mode=0o700)
                for name, value in dict(address='192.168.1.5', port='2222', key='test',
                                        known_hosts=f'easywrt-{AP} ssh-ed25519 AAAA').items():
                    (ap / name).write_text(value)
                (ap / 'address').write_text('192.168.1.5')
                (ap / 'enabled').touch()
                (base / 'data').write_text(PAIR)
                ssh = base / 'mock'
                ssh.write_text('#!/bin/sh\n'
                               'if [ "$1" = -V ]; then echo OpenSSH_9 >&2; exit; fi\n'
                               'cat "$BASE/data"\n')
                ssh.chmod(0o700)
                (base / 'plan').write_text('100\n100\n101\n101\n101\n101\n')
                sleep = base / 'sleep'
                sleep.write_text('#!/bin/sh\n'
                                 'echo "$1" >> "$BASE/delays"\n'
                                 'n=$(wc -l < "$BASE/delays")\n'
                                 'v=$(sed -n "${n}p" "$BASE/plan")\n'
                                 '[ -n "$v" ] && mkdir -p "$BASE/cache" && printf "%s\\n" "$v" > "$BASE/cache/active"\n'
                                 '[ "$n" -ge 7 ] && kill -TERM "$PPID"\n')
                sleep.chmod(0o700)
                cmd = shlex.join([str(binary), '-L', str(binary.parent / '*.so'), str(LIB / 'easywrt-ap-report.uc')])
                script = (LIB / 'easywrt-ap-poll').read_text()
                script = (script.replace('/etc/easywrt-aps', str(base / 'aps'))
                          .replace('/tmp/easywrt-aps', str(base / 'cache'))
                          .replace('/tmp/easywrt-ap-alerts', str(base / 'alerts'))
                          .replace('/etc/easywrt-analytics/events.enabled', str(base / 'events.enabled'))
                          .replace('/usr/bin/ssh-openssh /usr/bin/ssh', str(ssh))
                          .replace('"$report"', cmd).replace('sleep 8', 'sleep 0.2')
                          .replace('    sleep "$delay"', '    "$BASE/sleep" "$delay"'))
                subprocess.run(['sh', '-c', script], timeout=20,
                               env=dict(os.environ, BASE=tmp))
                self.assertEqual((base / 'delays').read_text().split(),
                                 ['150', '15', '15', '15', '15', '150', '150'])
                self.assertTrue((base / 'cache' / (AP + '.json')).exists())

    def test_cadence_keeps_fast_for_notify_and_history(self):
        cases = [
            ('notify', 'alerts', ['15', '15', '15']),
            ('notify-off', None, ['150', '150', '150']),
            ('history', 'events.enabled', ['15', '15', '15']),
        ]
        for binary in BUILDS:
            for name, cfg, expected in cases:
                with self.subTest(binary=binary, case=name), tempfile.TemporaryDirectory() as tmp:
                    base = Path(tmp)
                    ap = base / 'aps' / AP
                    ap.mkdir(parents=True, mode=0o700)
                    for key, value in dict(address='192.168.1.5', port='2222', key='test',
                                           known_hosts=f'easywrt-{AP} ssh-ed25519 AAAA').items():
                        (ap / key).write_text(value)
                    (ap / 'enabled').touch()
                    (base / 'data').write_text(PAIR)
                    if cfg is not None:
                        (base / cfg).write_text('1\n')
                    ssh = base / 'mock'
                    ssh.write_text('#!/bin/sh\n'
                                   'if [ "$1" = -V ]; then echo OpenSSH_9 >&2; exit; fi\n'
                                   '/bin/cat "$BASE/data"\n')
                    ssh.chmod(0o700)
                    sleep = base / 'sleep'
                    sleep.write_text('#!/bin/sh\n'
                                     'echo "$1" >> "$BASE/delays"\n'
                                     'n=$(wc -l < "$BASE/delays")\n'
                                     '[ "$n" -ge 3 ] && kill -TERM "$PPID"\n')
                    sleep.chmod(0o700)
                    cmd = shlex.join([str(binary), '-L', str(binary.parent / '*.so'), str(LIB / 'easywrt-ap-report.uc')])
                    script = (LIB / 'easywrt-ap-poll').read_text()
                    script = (script.replace('/etc/easywrt-aps', str(base / 'aps'))
                              .replace('/tmp/easywrt-aps', str(base / 'cache'))
                              .replace('/tmp/easywrt-ap-alerts', str(base / 'alerts'))
                              .replace('/etc/easywrt-analytics/events.enabled', str(base / 'events.enabled'))
                              .replace('/usr/bin/ssh-openssh /usr/bin/ssh', str(ssh))
                              .replace('"$report"', cmd).replace('sleep 8', 'sleep 0.2')
                              .replace('    sleep "$delay"', '    "$BASE/sleep" "$delay"'))
                    subprocess.run(['sh', '-c', script], timeout=20, env=dict(os.environ, BASE=tmp))
                    self.assertEqual((base / 'delays').read_text().split(), expected)

class ManagePollTest(unittest.TestCase):
    def test_manage_actions_and_path_checks(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            ap = base / 'aps' / AP
            ap.mkdir(parents=True, mode=0o700)
            cache = base / 'cache'
            cache.mkdir()
            (ap / 'enabled').touch()
            for name, value in dict(address='192.168.1.5', port='22', key='test',
                                    known_hosts=f'easywrt-{AP} ssh-ed25519 AAAA').items():
                (ap / name).write_text(value)
            ssh = base / 'mock'
            ssh.write_text('''#!/bin/sh
if [ "$1" = -V ]; then echo "$VERSION" >&2; exit; fi
echo "$@" >> "$BASE/log"
case "$*" in
    *easywrt-ctl:backup) printf "config wifi-device 'radio0'\n";;
    *easywrt-ctl:log) printf "log line\n";;
    *easywrt-ctl:reboot) echo STARTED;;
    *easywrt-ctl:apply) cat > "$BASE/stdin"; echo "OK 1 0";;
    *easywrt-ctl:rollback) cat > "$BASE/stdin"; echo OK;;
    *) exit 1;;
esac
''')
            ssh.chmod(0o700)
            script = (LIB / 'easywrt-ap-poll').read_text().split('while :; do')[0]
            script = (script.replace('/etc/easywrt-aps', str(base / 'aps'))
                      .replace('/tmp/easywrt-aps', str(cache))
                      .replace('/usr/bin/ssh', str(ssh)))
            poll = base / 'poll'
            poll.write_text(script)
            poll.chmod(0o700)
            env = dict(os.environ, BASE=tmp, VERSION='OpenSSH_9')

            def run(*args):
                return subprocess.run(['sh', str(poll), *args], capture_output=True, text=True, timeout=5, env=env)

            def assert_pinned(action):
                args = (base / 'log').read_text().splitlines()[-1]
                self.assertTrue(args.endswith(f'root@192.168.1.5 easywrt-ctl:{action}'), args)
                self.assertIn('-o StrictHostKeyChecking=yes -o UserKnownHostsFile=./known_hosts ', args)

            out = run('manage', AP, 'backup')
            self.assertEqual(out.returncode, 0)
            self.assertIn("config wifi-device 'radio0'", out.stdout)
            self.assertEqual(run('manage', AP, 'log').stdout, 'log line\n')
            self.assertEqual(run('manage', AP, 'reboot').stdout, 'STARTED\n')
            payload = cache / '.req-test'
            payload.write_text('EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpks2\tOffice\tpassword1\n')
            out = run('manage', AP, 'apply', str(payload))
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertIn('OK 1 0', out.stdout)
            self.assertEqual((base / 'stdin').read_text(), payload.read_text())
            assert_pinned('apply')
            # Apply only accepts request files under the cache directory.
            bad = base / 'outside'
            bad.write_text(payload.read_text())
            self.assertNotEqual(run('manage', AP, 'apply', str(bad)).returncode, 0)
            # Rollback only accepts saved backups for this AP.
            bdir = base / 'aps' / 'backups' / AP
            bdir.mkdir(parents=True)
            backup = bdir / '123456789.conf'
            backup.write_text("config wifi-device 'radio0'\n")
            out = run('manage', AP, 'rollback', str(backup))
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertEqual(out.stdout, 'OK\n')
            self.assertEqual((base / 'stdin').read_text(), backup.read_text())
            assert_pinned('rollback')
            self.assertNotEqual(run('manage', AP, 'rollback', str(bad)).returncode, 0)
            self.assertNotEqual(run('manage', AP, 'apply', str(backup)).returncode, 0)
            self.assertNotEqual(run('manage', AP, 'bogus').returncode, 0)
