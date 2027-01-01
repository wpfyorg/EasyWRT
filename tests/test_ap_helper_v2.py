"""Tests for Multi-AP Helper v2 (CTL 2 dead-man's rollback + remote client kick)."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

PRIVATE_DIR = (
    "function private_dir(path) {\n"
    " let st = fs.lstat(path);\n"
    " if (!st) { fs.mkdir(path, 0o700); st = fs.lstat(path); }\n"
    f" if (!st || st.type != 'directory' || st.uid != {os.getuid()}) return false;\n"
    " if ((st.mode & 0o077) != 0 && !fs.chmod(path, 0o700)) return false;\n"
    " st = fs.lstat(path);\n"
    f" return !!st && st.type == 'directory' && st.uid == {os.getuid()} && (st.mode & 0o077) == 0;\n"
    "}")

ROOT = Path(__file__).resolve().parents[1]
SHARE = ROOT / 'overlay/usr/share'
LIB = ROOT / 'overlay/usr/libexec'
BINS = [p for p in (ROOT / '.work').glob('ctest*/ucode') if p.is_file()]
if ucode := shutil.which('ucode'):
    BINS.append(Path(ucode))

MAC = '02:aa:bb:cc:dd:ee'
ID = '02aabbccddee'
CLIENT_MAC = '02:11:22:33:44:55'

WIRELESS = """config wifi-device 'radio0'
\toption type 'mac80211'
\toption band '2g'
\toption channel '6'
\toption htmode 'HT20'

config wifi-iface 'default_radio0'
\toption device 'radio0'
\toption network 'lan'
\toption mode 'ap'
\toption ssid 'Office'
\toption encryption 'psk2'
\toption key 'old-password'
"""

FAKE_UCI = r'''#!__PY__
import os, re, sys
args = sys.argv[1:]
confdir = '/etc/config'
rest = []
i = 0
while i < len(args):
    if args[i] == '-q':
        i += 1
    elif args[i] in ('-c', '-t'):
        if args[i] == '-c':
            confdir = args[i + 1]
        i += 2
    else:
        rest = args[i:]
        break
if len(rest) < 2:
    sys.exit(1)
cmd, target = rest[0], rest[1]
parts = target.split('.')
name = parts[0]
path = os.path.join(confdir, name)

def parse(p):
    out = []
    cur = None
    if not os.path.exists(p):
        return out
    for line in open(p):
        s = line.strip()
        if not s or s.startswith('#'):
            continue
        m = re.match(r"config\s+(\S+)(?:\s+'([^']*)')?", s)
        if m:
            cur = {'type': m.group(1), 'name': m.group(2) or '', 'opts': {}}
            out.append(cur)
            continue
        m = re.match(r"(?:option|list)\s+(\S+)\s+'?([^']*)'?$", s)
        if m and cur:
            cur['opts'][m.group(1)] = m.group(2)
    return out

def write(p, sections):
    with open(p, 'w') as f:
        for sec in sections:
            f.write("config %s '%s'\n" % (sec['type'], sec['name']))
            for k, v in sec['opts'].items():
                f.write("\toption %s '%s'\n" % (k, v))
            f.write('\n')

sections = parse(path)

def find(n):
    for sec in sections:
        if sec['name'] == n:
            return sec
    return None

if cmd == 'show':
    for sec in sections:
        print('%s.%s=%s' % (name, sec['name'], sec['type']))
    sys.exit(0)
if cmd == 'get':
    if len(parts) == 2:
        sec = find(parts[1])
        if not sec:
            sys.exit(1)
        print(sec['type'])
        sys.exit(0)
    if len(parts) == 3:
        sec = find(parts[1])
        if not sec or parts[2] not in sec['opts']:
            sys.exit(1)
        print(sec['opts'][parts[2]])
        sys.exit(0)
    sys.exit(1)
if cmd == 'set':
    kv = rest[1].split('=', 1)
    key = kv[0].split('.')
    val = kv[1] if len(kv) > 1 else ''
    if len(key) == 2:
        sec = find(key[1])
        if not sec:
            sec = {'type': val, 'name': key[1], 'opts': {}}
            sections.append(sec)
        else:
            sec['type'] = val
    elif len(key) == 3:
        sec = find(key[1])
        if not sec:
            sec = {'type': 'wifi-iface', 'name': key[1], 'opts': {}}
            sections.append(sec)
        sec['opts'][key[2]] = val
    else:
        sys.exit(1)
    write(path, sections)
    sys.exit(0)
if cmd == 'delete':
    key = rest[1].split('.')
    sec = find(key[1])
    if sec:
        if len(key) == 2:
            sections.remove(sec)
        elif len(key) == 3:
            sec['opts'].pop(key[2], None)
        write(path, sections)
    sys.exit(0)
if cmd in ('commit', 'revert'):
    sys.exit(0)
sys.exit(1)
'''


def make_report(online=True, manage=True, ctl=2, **over):
    data = {
        'ts': int(time.time()), 'online': online, 'error': '' if online else 'ssh',
        'clients': [
            {'mac': CLIENT_MAC.upper(), 'name': 'Phone', 'ssid': 'Office', 'channel': 6, 'signal': -55}
        ] if online else [],
        'chanai': False, 'manage': manage, 'version': '25.12.6', 'upgrade': 'ready',
        'target': 'mediatek/filogic', 'board': 'vendor,ap', 'channels': [6],
        'radios': [
            {'name': 'radio0', 'band': '2g', 'channel': 6, 'htmode': 'HT20', 'disabled': False,
             'ssids': [{'ssid': 'Office', 'disabled': False}]}
        ],
        'ports': [],
    }
    if ctl is not None:
        data['ctl'] = ctl
    data.update(over)
    return data


class ApHelperV2ScriptTest(unittest.TestCase):
    def setup_helper(self, tmp, timeout=2):
        config = tmp / 'config'
        config.mkdir()
        wireless = config / 'wireless'
        wireless.write_text(WIRELESS)
        (config / 'network').write_text("config interface 'lan'\n\toption proto 'static'\n")
        keys = tmp / 'keys'
        keys.write_text('')
        bin_dir = tmp / 'bin'
        bin_dir.mkdir()
        wifi_log = tmp / 'wifi-calls'
        ubus_log = tmp / 'ubus-calls'
        ubus_del_fail = tmp / 'ubus-del-fail'

        fake_uci = bin_dir / 'uci'
        fake_uci.write_text(FAKE_UCI.replace('__PY__', sys.executable))
        fake_uci.chmod(0o700)

        def tool(name, body):
            p = bin_dir / name
            p.write_text('#!/bin/sh\n' + body)
            p.chmod(0o700)

        tool('wifi', f'echo "$@" >> "{wifi_log}"\n')
        tool('logread', 'echo log\n')
        tool('reboot', 'echo reboot\n')
        tool('ubus', f'''echo "$@" >> "{ubus_log}"
if [ "$1" = list ]; then
    printf "hostapd.wlan0\\nhostapd.wlan1\\n"
    exit 0
fi
if [ "$1" = -S ] && [ "$2" = call ]; then
    iface=$3; method=$4
    if [ "$method" = get_clients ]; then
        if [ "$iface" = hostapd.wlan1 ]; then
            printf '{{"clients":{{"%s":{{"assoc":true}}}}}}\\n' "{CLIENT_MAC}"
        else
            printf '{{"clients":{{}}}}\\n'
        fi
        exit 0
    fi
    if [ "$method" = del_client ]; then
        [ ! -f "{ubus_del_fail}" ] || exit 1
        echo '{{}}'
        exit 0
    fi
fi
exit 1
''')

        template = (SHARE / 'easywrt/ap-enroll.sh').read_text()
        install = 'set -eu; keys=' + str(keys) + '\n' + template[template.index("proof='"):].rsplit(')', 1)[0]
        install = (install.replace('@PROOF@', '').replace('@ID@', ID).replace('@PUBLIC@', 'ssh-ed25519 ' + 'A' * 68)
                   .replace('@UPDATES@', '0').replace('@CHANAI@', '0').replace('@MANAGE@', '1')
                   .replace('/etc/dropbear/', str(tmp) + '/').replace('/etc/config/', str(config) + '/')
                   .replace('/tmp/easywrt-ctl-', str(tmp) + '/state-ctl-')
                   .replace('/sbin/logread', str(bin_dir / 'logread')).replace('/sbin/reboot', str(bin_dir / 'reboot'))
                   .replace('/bin/ubus', str(bin_dir / 'ubus')))
        env = dict(os.environ, PATH=str(bin_dir) + ':/sbin:/usr/sbin:/bin:/usr/bin')
        subprocess.check_output(['sh', '-c', install], cwd=tmp, env=env)
        helper = tmp / f'easywrt-ctl-{ID}'
        helper.write_text(helper.read_text().replace('confirm_timeout=90', f'confirm_timeout={timeout}'))
        report_sh = tmp / f'easywrt-report-{ID}'
        return dict(helper=helper, report=report_sh, wireless=wireless, owned=tmp / f'easywrt-ctl-{ID}.owned',
                    confirm=tmp / f'state-ctl-{ID}.confirm', prev_wifi=tmp / f'state-ctl-{ID}.prev-wifi',
                    prev_owned=tmp / f'state-ctl-{ID}.prev-owned', rolledback=tmp / f'state-ctl-{ID}.rolledback',
                    wifi_bin=bin_dir / 'wifi', wifi_log=wifi_log, ubus_log=ubus_log,
                    ubus_del_fail=ubus_del_fail, keys=keys, env=env)

    def run_ctl(self, ctx, command, stdin=''):
        return subprocess.run(['sh', str(ctx['helper'])], input=stdin, capture_output=True, text=True,
                              timeout=20, env=dict(ctx['env'], SSH_ORIGINAL_COMMAND=command))

    def wait_for_rollback(self, ctx):
        # The timer removes confirm before restoring Wi-Fi and deleting the backups.
        lock = ctx['confirm'].with_suffix('.confirm.lock')
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if not ctx['confirm'].exists() and not lock.exists():
                return
            time.sleep(0.1)
        self.fail('Rollback did not finish')

    def test_report_advertises_ctl_2_and_authorized_keys_size(self):
        with tempfile.TemporaryDirectory() as folder:
            ctx = self.setup_helper(Path(folder))
            self.assertIn("echo 'CTL 2'", ctx['report'].read_text())
            entry = ctx['keys'].read_text().strip()
            self.assertLess(len(entry), 3000)

    def test_deadmans_switch_auto_rollback_when_keep_missing(self):
        with tempfile.TemporaryDirectory() as folder:
            ctx = self.setup_helper(Path(folder), timeout=2)
            payload = 'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tNewSSID\tpassword1\n'
            res = self.run_ctl(ctx, 'easywrt-ctl:apply', payload)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertRegex(res.stdout.strip(), r'^OK 1 0 [0-9a-f]{64}$')
            self.assertIn("option ssid 'NewSSID'", ctx['wireless'].read_text())
            self.assertTrue(ctx['confirm'].is_file())
            self.assertTrue(ctx['owned'].is_file())

            self.wait_for_rollback(ctx)

            self.assertEqual(ctx['wireless'].read_text(), WIRELESS)
            self.assertFalse(ctx['owned'].exists())
            self.assertFalse(ctx['confirm'].exists())
            self.assertFalse(ctx['prev_wifi'].exists())
            self.assertFalse(ctx['prev_owned'].exists())
            self.assertTrue(ctx['rolledback'].is_file())
            self.assertGreaterEqual(len(ctx['wifi_log'].read_text().splitlines()), 2)
            self.assertNotEqual(self.run_ctl(ctx, 'easywrt-ctl:keep').returncode, 0)

    def test_keep_cancels_timer_and_never_kills_unrelated_pid(self):
        with tempfile.TemporaryDirectory() as folder:
            ctx = self.setup_helper(Path(folder), timeout=3)
            payload = 'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tKeptSSID\tpassword1\n'
            res = self.run_ctl(ctx, 'easywrt-ctl:apply', payload)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertTrue(ctx['confirm'].is_file())

            keep = 'easywrt-ctl:keep:' + res.stdout.split()[-1]
            lock = Path(str(ctx['confirm']) + '.lock')
            lock.mkdir()
            self.assertNotEqual(self.run_ctl(ctx, keep).returncode, 0)
            self.assertTrue(ctx['confirm'].exists())
            lock.rmdir()
            kept = self.run_ctl(ctx, keep)
            self.assertEqual(kept.returncode, 0, kept.stderr)
            self.assertEqual(kept.stdout.strip(), 'KEPT')
            self.assertFalse(ctx['confirm'].exists())
            self.assertFalse(ctx['prev_wifi'].exists())
            self.assertFalse(ctx['prev_owned'].exists())

            # Duplicate keep must be idempotent so a lost KEPT reply can be retried.
            kept2 = self.run_ctl(ctx, keep)
            self.assertEqual(kept2.returncode, 0, kept2.stderr)
            self.assertEqual(kept2.stdout.strip(), 'KEPT')

            time.sleep(3.4)
            self.assertIn("option ssid 'KeptSSID'", ctx['wireless'].read_text())
            self.assertEqual(len(ctx['wifi_log'].read_text().splitlines()), 1)

            bystander = subprocess.Popen(['sleep', '30'])
            try:
                ctx['confirm'].write_text(f'{bystander.pid} ' + 'a' * 64 + '\n')
                Path(str(ctx['confirm']) + '.kept').unlink()
                res = self.run_ctl(ctx, 'easywrt-ctl:keep:' + 'a' * 64)
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(res.stdout.strip(), 'KEPT')
                self.assertFalse(ctx['confirm'].exists())
                time.sleep(0.1)
                self.assertIsNone(bystander.poll(), 'unrelated process was killed')
            finally:
                bystander.terminate()
                bystander.wait(timeout=2)

    def test_rollback_cancels_armed_timer_without_second_rollback(self):
        with tempfile.TemporaryDirectory() as folder:
            ctx = self.setup_helper(Path(folder), timeout=3)
            backup = self.run_ctl(ctx, 'easywrt-ctl:backup')
            self.assertEqual(backup.returncode, 0)
            payload = 'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tTempSSID\tpassword1\n'
            self.assertEqual(self.run_ctl(ctx, 'easywrt-ctl:apply', payload).returncode, 0)
            self.assertTrue(ctx['confirm'].is_file())

            rb = self.run_ctl(ctx, 'easywrt-ctl:rollback', backup.stdout)
            self.assertEqual(rb.returncode, 0, rb.stderr)
            self.assertEqual(rb.stdout.strip(), 'OK')
            self.assertFalse(ctx['confirm'].exists())
            self.assertEqual(ctx['wireless'].read_text(), WIRELESS)
            reloads_after_rb = len(ctx['wifi_log'].read_text().splitlines())
            time.sleep(3.4)
            self.assertEqual(len(ctx['wifi_log'].read_text().splitlines()), reloads_after_rb)

    def test_double_apply_before_keep_rolls_back_to_original_baseline(self):
        with tempfile.TemporaryDirectory() as folder:
            ctx = self.setup_helper(Path(folder), timeout=4)
            # Case 1: empty initial .owned; apply SSID1 then apply SSID2 without keep.
            p1 = 'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tSSIDOne\tpassword1\n'
            p2 = 'EASYWRT-WIFI 1\nD\twifi2\t2g\tlan\tpsk2\tSSIDTwo\tpassword2\n'
            r1 = self.run_ctl(ctx, 'easywrt-ctl:apply', p1)
            self.assertEqual(r1.returncode, 0, r1.stderr)
            self.assertTrue(ctx['confirm'].is_file())
            r2 = self.run_ctl(ctx, 'easywrt-ctl:apply', p2)
            self.assertNotEqual(self.run_ctl(ctx, 'easywrt-ctl:keep:' + r1.stdout.split()[-1]).returncode, 0)
            self.assertEqual(r2.returncode, 0, r2.stderr)
            self.assertIn("option ssid 'SSIDOne'", ctx['wireless'].read_text())
            self.assertIn("option ssid 'SSIDTwo'", ctx['wireless'].read_text())

            self.wait_for_rollback(ctx)

            self.assertEqual(ctx['wireless'].read_text(), WIRELESS)
            self.assertFalse(ctx['owned'].exists())
            self.assertFalse(ctx['confirm'].exists())
            self.assertFalse(ctx['prev_wifi'].exists())
            self.assertFalse(ctx['prev_owned'].exists())

        with tempfile.TemporaryDirectory() as folder:
            ctx = self.setup_helper(Path(folder), timeout=4)
            # Case 2: pre-existing confirmed deployment + .owned preserved across double apply.
            p0 = 'EASYWRT-WIFI 1\nD\twifi0\t2g\tlan\tpsk2\tBaseSSID\tpassword0\n'
            first = self.run_ctl(ctx, 'easywrt-ctl:apply', p0)
            self.assertEqual(self.run_ctl(ctx, 'easywrt-ctl:keep:' + first.stdout.split()[-1]).returncode, 0)
            baseline_wifi = ctx['wireless'].read_text()
            self.assertEqual(ctx['owned'].read_text().splitlines(), ['ew_wifi0_2g'])

            p1 = 'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tTempOne\tpassword1\n'
            p2 = 'EASYWRT-WIFI 1\nD\twifi2\t2g\tlan\tpsk2\tTempTwo\tpassword2\n'
            self.assertEqual(self.run_ctl(ctx, 'easywrt-ctl:apply', p1).returncode, 0)
            self.assertEqual(self.run_ctl(ctx, 'easywrt-ctl:apply', p2).returncode, 0)
            self.assertIn("option ssid 'TempTwo'", ctx['wireless'].read_text())

            self.wait_for_rollback(ctx)

            self.assertEqual(ctx['wireless'].read_text(), baseline_wifi)
            self.assertEqual(ctx['owned'].read_text().splitlines(), ['ew_wifi0_2g'])

    def test_timer_armed_before_wifi_reload_rolls_back_on_reload_kill(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            ctx = self.setup_helper(tmp, timeout=2)
            hang_marker = tmp / 'reload-started'
            had_confirm = tmp / 'had-confirm'
            hang_once = tmp / 'hang-once'
            hang_once.write_text('1')
            ctx['wifi_bin'].write_text(f'''#!/bin/sh
echo "$@" >> "{ctx['wifi_log']}"
if [ -f "{hang_once}" ]; then
    rm -f "{hang_once}"
    [ -f "{ctx['confirm']}" ] && : > "{had_confirm}"
    : > "{hang_marker}"
    sleep 30
fi
''')
            ctx['wifi_bin'].chmod(0o700)
            payload = 'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tHangSSID\tpassword1\n'
            with subprocess.Popen(['sh', str(ctx['helper'])], stdin=subprocess.PIPE,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, text=True,
                                  env=dict(ctx['env'], SSH_ORIGINAL_COMMAND='easywrt-ctl:apply')) as proc:
                proc.stdin.write(payload)
                proc.stdin.close()
                deadline = time.time() + 15.0
                while time.time() < deadline and not hang_marker.exists():
                    time.sleep(0.05)
                self.assertTrue(hang_marker.exists(), 'wifi reload never started')
                self.assertTrue(had_confirm.exists(), 'rollback timer was not armed before wifi reload')
                proc.kill()
                proc.wait(timeout=5)

            self.wait_for_rollback(ctx)

            self.assertEqual(ctx['wireless'].read_text(), WIRELESS)
            self.assertFalse(ctx['owned'].exists())

    def test_failed_rollback_preserves_armed_timer(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            ctx = self.setup_helper(tmp, timeout=3)
            wifi_fail = tmp / 'wifi-fail'
            ctx['wifi_bin'].write_text(f'''#!/bin/sh
echo "$@" >> "{ctx['wifi_log']}"
[ ! -f "{wifi_fail}" ] || exit 1
''')
            ctx['wifi_bin'].chmod(0o700)
            backup = self.run_ctl(ctx, 'easywrt-ctl:backup')
            self.assertEqual(backup.returncode, 0)
            payload = 'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tProtectedSSID\tpassword1\n'
            self.assertEqual(self.run_ctl(ctx, 'easywrt-ctl:apply', payload).returncode, 0)
            self.assertTrue(ctx['confirm'].is_file())

            wifi_fail.write_text('1')
            rb = self.run_ctl(ctx, 'easywrt-ctl:rollback', backup.stdout)
            self.assertNotEqual(rb.returncode, 0)
            self.assertTrue(ctx['confirm'].is_file(), 'failed manual rollback cleared armed timer')
            wifi_fail.unlink()

            self.wait_for_rollback(ctx)

            self.assertEqual(ctx['wireless'].read_text(), WIRELESS)
            self.assertFalse(ctx['owned'].exists())

    def test_keep_rejects_when_rolledback_marker_already_present_with_confirm(self):
        with tempfile.TemporaryDirectory() as folder:
            ctx = self.setup_helper(Path(folder), timeout=30)
            ctx['confirm'].write_text('999999 ' + 'a' * 64 + '\n')
            ctx['rolledback'].write_text('')
            res = self.run_ctl(ctx, 'easywrt-ctl:keep:' + 'a' * 64)
            self.assertNotEqual(res.returncode, 0)
            self.assertNotIn('KEPT', res.stdout)
            self.assertTrue(ctx['rolledback'].is_file())

    def test_revoke_cleans_up_deadmans_state_files(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            ctx = self.setup_helper(tmp, timeout=30)
            for f in (ctx['confirm'], ctx['prev_wifi'], ctx['prev_owned'], ctx['rolledback']):
                f.write_text('state\n')
            revoke = (SHARE / 'easywrt/ap-revoke.sh').read_text()
            revoke = (revoke.replace('@ID@', ID).replace('@PUBLIC@', 'ssh-ed25519 ' + 'A' * 68)
                      .replace('/etc/dropbear/authorized_keys', str(ctx['keys']))
                      .replace('/etc/dropbear/', str(tmp) + '/')
                      .replace('/tmp/easywrt-ctl-', str(tmp) + '/state-ctl-'))
            subprocess.check_output(['sh', '-c', revoke], cwd=tmp)
            for f in (ctx['helper'], ctx['report'], ctx['confirm'], ctx['prev_wifi'], ctx['prev_owned'], ctx['rolledback']):
                self.assertFalse(f.exists(), str(f))

    def test_kick_client_validation_and_ubus_calls(self):
        with tempfile.TemporaryDirectory() as folder:
            ctx = self.setup_helper(Path(folder))
            for bad in [
                '',
                'not-a-mac',
                'aa:bb:cc:dd:ee',
                'aa:bb:cc:dd:ee:ff:00',
                'gg:bb:cc:dd:ee:ff',
                '00:00:00:00:00:00',
                'ff:ff:ff:ff:ff:ff',
                'aa:bb:cc:dd:ee:ff;id',
                'aa:bb:cc:dd:ee:ff$(id)',
                'aa:bb:cc:dd:ee:ff extra',
            ]:
                res = self.run_ctl(ctx, 'easywrt-ctl:kick:' + bad)
                self.assertNotEqual(res.returncode, 0, bad)
            self.assertFalse(ctx['ubus_log'].exists())

            res = self.run_ctl(ctx, 'easywrt-ctl:kick:' + CLIENT_MAC.upper())
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stdout.strip(), 'KICKED')
            log = ctx['ubus_log'].read_text()
            self.assertIn('list hostapd.*', log)
            self.assertIn(f'-S call hostapd.wlan1 del_client {{"addr":"{CLIENT_MAC}","reason":5,"deauth":true,"ban_time":0}}', log)

            ctx['ubus_log'].unlink()
            res = self.run_ctl(ctx, 'easywrt-ctl:kick:02:99:88:77:66:55')
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stdout.strip(), 'NOT_FOUND')
            self.assertNotIn('del_client', ctx['ubus_log'].read_text())

            ctx['ubus_del_fail'].write_text('1')
            res = self.run_ctl(ctx, 'easywrt-ctl:kick:' + CLIENT_MAC)
            self.assertNotEqual(res.returncode, 0)

    def test_apply_wifi_kv_and_isolate_and_reject_unknown_options(self):
        with tempfile.TemporaryDirectory() as folder:
            ctx = self.setup_helper(Path(folder), timeout=3)
            # Apply WPA2 + Open Guest SSIDs with isolate + 802.11k/v, plus a skipped 5g band.
            payload = (
                'EASYWRT-WIFI 1\n'
                'D\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\n'
                'O\twifi1\t2g\tisolate\t1\n'
                'O\twifi1\t2g\tieee80211k\t1\n'
                'O\twifi1\t2g\tbss_transition\t1\n'
                'D\twifi1\t5g\tlan\tpsk2\tOffice\tpassword1\n'
                'O\twifi1\t5g\tisolate\t1\n'
                'D\twifi2\t2g\tlan\tnone\tGuest Wi-Fi\t\n'
                'O\twifi2\t2g\tisolate\t1\n'
                'O\twifi2\t2g\tieee80211k\t1\n'
                'O\twifi2\t2g\tbss_transition\t1\n'
            )
            res = self.run_ctl(ctx, 'easywrt-ctl:apply', payload)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertRegex(res.stdout.strip(), r'^OK 2 1 [0-9a-f]{64}$')
            keep = 'easywrt-ctl:keep:' + res.stdout.split()[-1]
            self.assertEqual(self.run_ctl(ctx, keep).stdout.strip(), 'KEPT')

            wl = ctx['wireless'].read_text()
            self.assertIn("config wifi-iface 'default_radio0'", wl)
            self.assertNotIn("config wifi-iface 'ew_wifi1_5g'", wl)
            sec1 = wl.split("config wifi-iface 'ew_wifi1_2g'")[1].split("config wifi-iface 'ew_wifi2_2g'")[0]
            sec2 = wl.split("config wifi-iface 'ew_wifi2_2g'")[1]
            for sec in (sec1, sec2):
                self.assertIn("option isolate '1'", sec)
                self.assertIn("option ieee80211k '1'", sec)
                self.assertIn("option bss_transition '1'", sec)
            self.assertIn("option ssid 'Guest Wi-Fi'", sec2)
            self.assertIn("option encryption 'none'", sec2)
            self.assertNotIn("option key ", sec2)

            # Toggling options off clears them on wifi1 while leaving wifi2 and default_radio0 untouched.
            clear_payload = 'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\n'
            res2 = self.run_ctl(ctx, 'easywrt-ctl:apply', clear_payload)
            self.assertEqual(res2.returncode, 0, res2.stderr)
            self.assertEqual(self.run_ctl(ctx, 'easywrt-ctl:keep:' + res2.stdout.split()[-1]).stdout.strip(), 'KEPT')
            wl2 = ctx['wireless'].read_text()
            sec1_after = wl2.split("config wifi-iface 'ew_wifi1_2g'")[1].split("config wifi-iface 'ew_wifi2_2g'")[0]
            sec2_after = wl2.split("config wifi-iface 'ew_wifi2_2g'")[1]
            self.assertNotIn('isolate', sec1_after)
            self.assertNotIn('ieee80211k', sec1_after)
            self.assertNotIn('bss_transition', sec1_after)
            self.assertIn("option isolate '1'", sec2_after)

            # Explicit 0 values also clear options.
            partial = (
                'EASYWRT-WIFI 1\n'
                'D\twifi2\t2g\tlan\tnone\tGuest Wi-Fi\t\n'
                'O\twifi2\t2g\tisolate\t0\n'
                'O\twifi2\t2g\tieee80211k\t1\n'
                'O\twifi2\t2g\tbss_transition\t0\n'
            )
            res3 = self.run_ctl(ctx, 'easywrt-ctl:apply', partial)
            self.assertEqual(res3.returncode, 0, res3.stderr)
            self.assertEqual(self.run_ctl(ctx, 'easywrt-ctl:keep:' + res3.stdout.split()[-1]).stdout.strip(), 'KEPT')
            sec2_partial = ctx['wireless'].read_text().split("config wifi-iface 'ew_wifi2_2g'")[1]
            self.assertNotIn('isolate', sec2_partial)
            self.assertIn("option ieee80211k '1'", sec2_partial)
            self.assertNotIn('bss_transition', sec2_partial)

            # Strict validation rejects hidden, dtim_period, arbitrary keys, bad values, duplicates, and orphans.
            before_bad = ctx['wireless'].read_text()
            for bad in [
                clear_payload + 'O\twifi1\t2g\tisolate\t1',
                clear_payload + 'O\twifi1\t2g\tisolate\t\t1\n',
                clear_payload + 'O\twifi1\t2g\tisolate\t1\t\n',
                clear_payload.rstrip('\n') + '\t\n',
                'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\nO\twifi1\t2g\thidden\t1\n',
                'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\nO\twifi1\t2g\tdtim_period\t3\n',
                'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\nO\twifi1\t2g\tmacfilter\tallow\n',
                'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\nO\twifi1\t2g\tisolate\t2\n',
                'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\nO\twifi1\t2g\tisolate\ttrue\n',
                'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\nO\twifi1\t2g\tisolate\t\n',
                'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\nO\twifi1\t2g\tisolate\t1\textra\n',
                'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\nO\tother\t2g\tisolate\t1\n',
                'EASYWRT-WIFI 1\nO\twifi1\t2g\tisolate\t1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\n',
                'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\nO\twifi1\t2g\tisolate\t1\nO\twifi1\t2g\tisolate\t0\n',
                'EASYWRT-WIFI 1\nX\twifi1\t2g\tisolate\t1\n',
                'EASYWRT-WIFI 1\nO\twifi1\t2g\tisolate\t1\n',
            ]:
                r = self.run_ctl(ctx, 'easywrt-ctl:apply', bad)
                self.assertNotEqual(r.returncode, 0, bad)
            self.assertEqual(ctx['wireless'].read_text(), before_bad)

            # Dead-man's rollback restores previous wireless config when keep is missed after enabling options.
            rb_payload = (
                'EASYWRT-WIFI 1\n'
                'D\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\n'
                'O\twifi1\t2g\tisolate\t1\n'
                'O\twifi1\t2g\tieee80211k\t1\n'
                'O\twifi1\t2g\tbss_transition\t1\n'
            )
            res4 = self.run_ctl(ctx, 'easywrt-ctl:apply', rb_payload)
            self.assertEqual(res4.returncode, 0, res4.stderr)
            self.assertIn("option bss_transition '1'", ctx['wireless'].read_text())
            self.wait_for_rollback(ctx)
            self.assertEqual(ctx['wireless'].read_text(), before_bad)


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class HelperV2ControllerAndPollTest(unittest.TestCase):
    def test_report_parser_parses_ctl_versions(self):
        exe = BINS[-1]
        with tempfile.TemporaryDirectory() as folder:
            raw = Path(folder) / 'raw'
            for line, expected in [('CTL 1', 1), ('CTL 2', 2)]:
                raw.write_text(f'{line}\nEMPTY\n')
                out = json.loads(subprocess.check_output([str(exe), '-L', str(exe.parent / '*.so'),
                                                          str(LIB / 'easywrt-ap-report.uc'), str(raw)]))
                self.assertTrue(out['manage'])
                self.assertEqual(out['ctl'], expected)
            for bad in ['CTL 0', 'CTL abc', 'CTL 2 extra']:
                raw.write_text(f'{bad}\nEMPTY\n')
                out = json.loads(subprocess.check_output([str(exe), '-L', str(exe.parent / '*.so'),
                                                          str(LIB / 'easywrt-ap-report.uc'), str(raw)]))
                self.assertNotIn('manage', out)
                self.assertNotIn('ctl', out)

    def test_ap_poll_keep_and_kick_commands(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            ap = base / 'aps' / ID
            ap.mkdir(parents=True, mode=0o700)
            cache = base / 'cache'
            cache.mkdir()
            (ap / 'enabled').touch()
            for name, value in dict(address='192.168.1.5', port='22', key='test',
                                    known_hosts=f'easywrt-{ID} ssh-ed25519 AAAA').items():
                (ap / name).write_text(value)
            ssh = base / 'mock-ssh'
            ssh.write_text('''#!/bin/sh
echo "$@" >> "$BASE/ssh.log"
case "$*" in
    *easywrt-ctl:keep:*)
        [ ! -f "$BASE/keep-fail" ] || exit 1
        echo KEPT;;
    *easywrt-ctl:kick:02:11:22:33:44:55) echo KICKED;;
    *easywrt-ctl:kick:02:99:88:77:66:55) echo NOT_FOUND;;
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
            env = dict(os.environ, BASE=folder)

            def run(*args):
                return subprocess.run(['sh', str(poll), *args], capture_output=True, text=True, timeout=5, env=env)

            for bad in ['', 'bad', '02:11:22:33:44:55;id', '00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff']:
                self.assertNotEqual(run('manage', ID, 'kick', bad).returncode, 0, bad)
            self.assertFalse((base / 'ssh.log').exists())

            out = run('manage', ID, 'keep', 'a' * 64)
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertEqual(out.stdout.strip(), 'KEPT')

            (base / 'keep-fail').write_text('1')
            self.assertNotEqual(run('manage', ID, 'keep', 'a' * 64).returncode, 0)

            out = run('manage', ID, 'kick', CLIENT_MAC.upper())
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertEqual(out.stdout.strip(), 'KICKED')

            out = run('manage', ID, 'kick', '02:99:88:77:66:55')
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertEqual(out.stdout.strip(), 'NOT_FOUND')

            ssh_log = (base / 'ssh.log').read_text()
            self.assertIn('StrictHostKeyChecking=yes', ssh_log)
            self.assertIn('root@192.168.1.5 easywrt-ctl:keep', ssh_log)
            self.assertIn(f'root@192.168.1.5 easywrt-ctl:kick:{CLIENT_MAC}', ssh_log)

    def test_rpc_ctl2_deploy_keep_and_ctl1_backward_compat_and_kick(self):
        exe = BINS[-1]
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            base = tmp / 'private'
            cache = tmp / 'cache'
            cache.mkdir()
            ap = base / ID
            ap.mkdir(parents=True, mode=0o700)
            (ap / 'enabled').write_text('1\n')
            for name, value in dict(address='192.168.1.5', port='22', name='Office', key='test',
                                    known_hosts=f'easywrt-{ID} ssh-ed25519 AAAA').items():
                (ap / name).write_text(value + '\n')
            (ap / 'key.pub').write_text('ssh-ed25519 ' + 'A' * 68 + '\n')
            calls = tmp / 'calls'
            keep_fail = tmp / 'keep-fail'
            wireless = tmp / 'wireless'
            wireless.write_text(WIRELESS)
            poll = tmp / 'poll'
            poll.write_text(f'''#!/bin/sh
echo "$@" >> "{calls}"
case "$3" in
  backup) cat "{wireless}";;
  apply) echo 'OK 1 0 {'a' * 64}';;
  keep) [ ! -f "{keep_fail}" ] || exit 1; echo KEPT;;
  kick)
    if [ "$4" = "{CLIENT_MAC}" ]; then echo KICKED
    elif [ "$4" = "02:99:88:77:66:55" ]; then echo NOT_FOUND
    else exit 1; fi;;
  *) exit 1;;
esac
''')
            poll.chmod(0o700)
            source = (SHARE / 'rpcd/ucode/easywrt-aps.uc').read_text()
            source = source.replace("import { private_dir } from 'cortex.common';", PRIVATE_DIR)
            source = (source.replace('/etc/easywrt-aps', str(base)).replace('/tmp/easywrt-aps', str(cache))
                      .replace('/usr/share/easywrt', str(SHARE / 'easywrt'))
                      .replace('/usr/libexec/easywrt-ap-poll', str(poll))
                      .replace('/bin/ping', 'false')
                      .replace("return { 'easywrt.aps':", "const obj = { 'easywrt.aps':"))
            script = tmp / 'controller.uc'
            script.write_text(source + "\nprint(obj['easywrt.aps'][ARGV[0]].call({args: json(ARGV[1])}));")

            def rpc(method, env_extra=None, **args):
                env = dict(os.environ, EASYWRT_AP_KEEP_SETTLE='0')
                if env_extra:
                    env.update(env_extra)
                out = subprocess.check_output([str(exe), '-L', str(exe.parent / '*.so'), str(script), method, json.dumps(args)], env=env)
                return json.loads(out)

            rpc('wifi_save', name='Office', ssid='Office', encryption='psk2', key='password1', network='lan', bands=['2g'])

            # CTL 2: deploy_apply does NOT call keep immediately and stages pending-deploy.json instead of deployed.json.
            (cache / (ID + '.json')).write_text(json.dumps(make_report(ctl=2)))
            self.assertEqual(rpc('list')['aps'][0]['ctl'], 2)
            pending = ap / 'pending-deploy.json'
            pending.mkdir()
            failed = rpc('deploy_apply', defs=['wifi1'], aps=[MAC], confirm=True)
            self.assertEqual(failed['results'][0]['error'], 'save')
            pending.rmdir()
            self.assertIn('error', rpc('deploy_confirm', mac=MAC, deployment='a' * 64))
            res = rpc('deploy_apply', defs=['wifi1'], aps=[MAC], confirm=True)
            self.assertTrue(res['ok'])
            self.assertTrue(res['results'][0]['pending_confirm'])
            self.assertEqual(res['results'][0]['ctl'], 2)
            call_lines = calls.read_text().splitlines()
            self.assertTrue(any(' apply ' in l for l in call_lines))
            self.assertFalse(any(l.endswith(' keep') for l in call_lines), 'keep must not run immediately inside deploy_apply')
            self.assertFalse((ap / 'deployed.json').exists(), 'deployed.json must not be written before confirm')
            self.assertTrue((ap / 'pending-deploy.json').is_file())

            # Briefly restarting wireless-uplink AP: first confirm fails (even while poll cache says offline), retry succeeds.
            keep_fail.write_text('1')
            (cache / (ID + '.json')).write_text(json.dumps(make_report(online=False, ctl=2)))
            deployment = res['results'][0]['deployment']
            self.assertIn('error', rpc('deploy_confirm', mac=MAC, deployment='b' * 64))
            retry1 = rpc('deploy_confirm', mac=MAC, deployment=deployment)
            self.assertEqual(retry1, {'ok': False, 'error': 'keep'})
            self.assertFalse((ap / 'deployed.json').exists())
            self.assertTrue((ap / 'pending-deploy.json').is_file())

            keep_fail.unlink()
            retry2 = rpc('deploy_confirm', mac=MAC, deployment=deployment)
            self.assertEqual(retry2, {'ok': True, 'confirmed': True})
            self.assertTrue((ap / 'deployed.json').is_file())
            self.assertFalse((ap / 'pending-deploy.json').exists())

            # Duplicate deploy_confirm succeeds idempotently.
            (cache / (ID + '.json')).write_text(json.dumps(make_report(ctl=2)))
            self.assertEqual(rpc('deploy_confirm', mac=MAC, deployment=deployment), {'ok': True, 'confirmed': True})

            # Dying link after apply: settle wait delays keep so link drop is caught and deployed.json stays untouched.
            (ap / 'deployed.json').unlink()
            calls.write_text('')
            t_apply = time.monotonic()
            res2 = rpc('deploy_apply', env_extra={'EASYWRT_AP_KEEP_SETTLE': '1'}, defs=['wifi1'], aps=[MAC], confirm=True)
            self.assertTrue(res2['ok'])
            self.assertEqual(res2['results'][0]['settle'], 1)
            self.assertFalse(any(l.endswith(' keep') for l in calls.read_text().splitlines()))
            keep_fail.write_text('1')
            failed = rpc('deploy_confirm', env_extra={'EASYWRT_AP_KEEP_SETTLE': '1'}, mac=MAC, deployment=res2['results'][0]['deployment'])
            elapsed = time.monotonic() - t_apply
            self.assertGreaterEqual(elapsed, 0.9, 'deploy_confirm did not honor settle wait')
            self.assertEqual(failed, {'ok': False, 'error': 'keep'})
            self.assertFalse((ap / 'deployed.json').exists())
            keep_fail.unlink()
            (ap / 'pending-deploy.json').unlink(missing_ok=True)

            self.assertEqual(rpc('kick_client', mac=MAC, client='bad'), {'error': 'invalid'})
            self.assertEqual(rpc('kick_client', mac=MAC, client='02:11:22:33:44:55;id'), {'error': 'invalid'})
            self.assertEqual(rpc('kick_client', mac=MAC, client='00:00:00:00:00:00'), {'error': 'invalid'})
            self.assertEqual(rpc('kick_client', mac=MAC, client=CLIENT_MAC.upper()), {'ok': True, 'kicked': True})
            self.assertEqual(rpc('list')['aps'][0]['clients'], [], 'kicked client should be pruned from cached list')
            self.assertEqual(rpc('kick_client', mac=MAC, client='02:99:88:77:66:55'), {'ok': False, 'error': 'not_found'})

            for ctl_val in (1, None):
                calls.write_text('')
                (ap / 'deployed.json').unlink(missing_ok=True)
                (cache / (ID + '.json')).write_text(json.dumps(make_report(ctl=ctl_val)))
                self.assertEqual(rpc('list')['aps'][0]['ctl'], 1)
                dep = rpc('deploy_apply', defs=['wifi1'], aps=[MAC], confirm=True)
                self.assertTrue(dep['ok'])
                self.assertNotIn('confirmed', dep['results'][0])
                self.assertNotIn('pending_confirm', dep['results'][0])
                self.assertTrue((ap / 'deployed.json').is_file())
                self.assertFalse(any(' keep' in l for l in calls.read_text().splitlines()))
                kick_v1 = rpc('kick_client', mac=MAC, client=CLIENT_MAC)
                self.assertEqual(kick_v1, {'error': 'helper_upgrade', 'ctl': 1, 'required': 2})
                self.assertEqual(rpc('deploy_confirm', mac=MAC), {'error': 'unavailable'})

            (cache / (ID + '.json')).write_text(json.dumps(make_report(manage=False, ctl=None)))
            self.assertEqual(rpc('kick_client', mac=MAC, client=CLIENT_MAC), {'error': 'unavailable'})
            (cache / (ID + '.json')).write_text(json.dumps(make_report(online=False, ctl=2)))
            self.assertEqual(rpc('kick_client', mac=MAC, client=CLIENT_MAC), {'error': 'unavailable'})

    def test_rpc_shared_wifi_kv_isolate_ctl1_compat_and_ctl2_deploy(self):
        exe = BINS[-1]
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            base = tmp / 'private'
            cache = tmp / 'cache'
            cache.mkdir()
            ap = base / ID
            ap.mkdir(parents=True, mode=0o700)
            (ap / 'enabled').write_text('1\n')
            for name, value in dict(address='192.168.1.5', port='22', name='Office', key='test',
                                    known_hosts=f'easywrt-{ID} ssh-ed25519 AAAA').items():
                (ap / name).write_text(value + '\n')
            (ap / 'key.pub').write_text('ssh-ed25519 ' + 'A' * 68 + '\n')
            calls = tmp / 'calls'
            applied = tmp / 'applied'
            wireless = tmp / 'wireless'
            wireless.write_text(WIRELESS)
            poll = tmp / 'poll'
            poll.write_text(f'''#!/bin/sh
echo "$@" >> "{calls}"
case "$3" in
  backup) cat "{wireless}";;
  apply) cp "$4" "{applied}" && echo 'OK 1 0 {'b' * 64}';;
  keep) echo KEPT;;
  *) exit 1;;
esac
''')
            poll.chmod(0o700)
            source = (SHARE / 'rpcd/ucode/easywrt-aps.uc').read_text()
            source = source.replace("import { private_dir } from 'cortex.common';", PRIVATE_DIR)
            source = (source.replace('/etc/easywrt-aps', str(base)).replace('/tmp/easywrt-aps', str(cache))
                      .replace('/usr/share/easywrt', str(SHARE / 'easywrt'))
                      .replace('/usr/libexec/easywrt-ap-poll', str(poll))
                      .replace('/bin/ping', 'false')
                      .replace("return { 'easywrt.aps':", "const obj = { 'easywrt.aps':"))
            script = tmp / 'controller.uc'
            script.write_text(source + "\nprint(obj['easywrt.aps'][ARGV[0]].call({args: json(ARGV[1])}));")

            def rpc(method, **args):
                env = dict(os.environ, EASYWRT_AP_KEEP_SETTLE='0')
                out = subprocess.check_output([str(exe), '-L', str(exe.parent / '*.so'), str(script), method, json.dumps(args)], env=env)
                return json.loads(out)

            # Existing legacy wifi.json without isolate/ieee80211k/bss_transition loads untouched and applies to CTL 1 without O lines.
            legacy_doc = {'items': [{'id': 'wifi1', 'name': 'Legacy', 'ssid': 'Office', 'encryption': 'psk2',
                                     'key': 'password1', 'network': 'lan', 'bands': ['2g']}], 'next': 2}
            legacy_raw = json.dumps(legacy_doc) + '\n'
            (base / 'wifi.json').write_text(legacy_raw)
            listed = rpc('wifi_list')['definitions'][0]
            self.assertFalse(listed['isolate'])
            self.assertFalse(listed['ieee80211k'])
            self.assertFalse(listed['bss_transition'])
            self.assertEqual((base / 'wifi.json').read_text(), legacy_raw)

            (cache / (ID + '.json')).write_text(json.dumps(make_report(ctl=1)))
            prev_v1 = rpc('deploy_preview', defs=['wifi1'], aps=[MAC])
            self.assertTrue(prev_v1['plan']['targets'][0]['eligible'])
            dep_v1 = rpc('deploy_apply', defs=['wifi1'], aps=[MAC], confirm=True)
            self.assertTrue(dep_v1['ok'])
            self.assertEqual(applied.read_text().splitlines(), [
                'EASYWRT-WIFI 1',
                'D\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1',
            ])
            # Re-preview legacy definition shows no spurious diff.
            prev_again = rpc('deploy_preview', defs=['wifi1'], aps=[MAC])
            self.assertEqual(prev_again['plan']['targets'][0]['changes'], {'added': [], 'changed': []})

            # Non-boolean option types are rejected cleanly.
            for bad_opt in [{'isolate': '1'}, {'ieee80211k': 1}, {'bss_transition': 'yes'}]:
                self.assertEqual(rpc('wifi_save', name='Bad', ssid='Bad', encryption='none', key='',
                                     network='lan', bands=['2g'], **bad_opt), {'error': 'invalid'})

            # Save a definition with isolate + 802.11k/v enabled.
            saved = rpc('wifi_save', name='Guest', ssid='Guest', encryption='none', key='', network='lan',
                        bands=['2g'], isolate=True, ieee80211k=True, bss_transition=True)
            self.assertTrue(saved['ok'])
            self.assertTrue(saved['definition']['isolate'])
            self.assertTrue(saved['definition']['ieee80211k'])
            self.assertTrue(saved['definition']['bss_transition'])

            # CTL 1 AP refuses v2 Wi-Fi options cleanly in preview and apply with zero SSH calls.
            calls.write_text('')
            prev_blocked = rpc('deploy_preview', defs=['wifi2'], aps=[MAC])
            self.assertEqual(prev_blocked['eligible'], 0)
            t_blocked = prev_blocked['plan']['targets'][0]
            self.assertFalse(t_blocked['eligible'])
            self.assertEqual(t_blocked['reason'], 'helper_upgrade')
            self.assertEqual(t_blocked['ctl'], 1)
            apply_blocked = rpc('deploy_apply', defs=['wifi2'], aps=[MAC], confirm=True)
            self.assertFalse(apply_blocked['ok'])
            self.assertEqual(apply_blocked['results'][0]['error'], 'helper_upgrade')
            self.assertEqual(apply_blocked['results'][0]['ctl'], 1)
            self.assertEqual(apply_blocked['results'][0]['required'], 2)
            self.assertEqual(calls.read_text(), '')

            # CTL 2 AP that rejects O records (earlier CTL 2 helper from main) reports helper_refresh on apply failure.
            (cache / (ID + '.json')).write_text(json.dumps(make_report(ctl=2)))
            apply_fail = tmp / 'apply-fail'
            poll.write_text(f'''#!/bin/sh
echo "$@" >> "{calls}"
case "$3" in
  backup) cat "{wireless}";;
  apply) [ ! -f "{apply_fail}" ] || exit 1; cp "$4" "{applied}" && echo 'OK 1 0 {'b' * 64}';;
  keep) echo KEPT;;
  *) exit 1;;
esac
''')
            poll.chmod(0o700)
            apply_fail.write_text('1')
            legacy_ctl2_fail = rpc('deploy_apply', defs=['wifi2'], aps=[MAC], confirm=True)
            self.assertFalse(legacy_ctl2_fail['ok'])
            self.assertEqual(legacy_ctl2_fail['results'][0]['error'], 'apply')
            self.assertTrue(legacy_ctl2_fail['results'][0].get('helper_refresh'))
            plain_fail = rpc('deploy_apply', defs=['wifi1'], aps=[MAC], confirm=True)
            self.assertFalse(plain_fail['ok'])
            self.assertEqual(plain_fail['results'][0]['error'], 'apply')
            self.assertNotIn('helper_refresh', plain_fail['results'][0])
            apply_fail.unlink()

            # CTL 2 AP deploys isolate + 802.11k/v end-to-end with deploy_confirm.
            prev_v2 = rpc('deploy_preview', defs=['wifi2'], aps=[MAC])
            self.assertEqual(prev_v2['eligible'], 1)
            dep_v2 = rpc('deploy_apply', defs=['wifi2'], aps=[MAC], confirm=True)
            self.assertTrue(dep_v2['ok'])
            self.assertTrue(dep_v2['results'][0]['pending_confirm'])
            self.assertEqual(applied.read_text().splitlines(), [
                'EASYWRT-WIFI 1',
                'D\twifi2\t2g\tlan\tnone\tGuest\t',
                'O\twifi2\t2g\tisolate\t1',
                'O\twifi2\t2g\tieee80211k\t1',
                'O\twifi2\t2g\tbss_transition\t1',
            ])
            conf = rpc('deploy_confirm', mac=MAC, deployment=dep_v2['results'][0]['deployment'])
            self.assertEqual(conf, {'ok': True, 'confirmed': True})
            prev_clean = rpc('deploy_preview', defs=['wifi2'], aps=[MAC])
            self.assertEqual(prev_clean['plan']['targets'][0]['changes'], {'added': [], 'changed': []})

            # Require explicit clears until the AP confirms the options are gone.
            off = rpc('wifi_save', id='wifi2', name='Guest', ssid='Guest', encryption='none', key='', network='lan',
                      bands=['2g'], isolate=False, ieee80211k=False, bss_transition=False)
            self.assertTrue(off['ok'])
            self.assertFalse(off['definition']['isolate'])
            prev_diff = rpc('deploy_preview', defs=['wifi2'], aps=[MAC])
            self.assertEqual(prev_diff['plan']['targets'][0]['changes'], {'added': [], 'changed': ['ew_wifi2_2g']})
            (cache / (ID + '.json')).write_text(json.dumps(make_report(ctl=1)))
            self.assertEqual(rpc('deploy_preview', defs=['wifi2'], aps=[MAC])['eligible'], 0)
            (cache / (ID + '.json')).write_text(json.dumps(make_report(ctl=2)))
            apply_fail.write_text('1')
            self.assertTrue(rpc('deploy_apply', defs=['wifi2'], aps=[MAC], confirm=True)['results'][0]['helper_refresh'])
            apply_fail.unlink()
            dep_off = rpc('deploy_apply', defs=['wifi2'], aps=[MAC], confirm=True)
            self.assertTrue(dep_off['ok'])
            self.assertEqual(applied.read_text().splitlines(), [
                'EASYWRT-WIFI 1',
                'D\twifi2\t2g\tlan\tnone\tGuest\t',
                'O\twifi2\t2g\tisolate\t0',
                'O\twifi2\t2g\tieee80211k\t0',
                'O\twifi2\t2g\tbss_transition\t0',
            ])
            self.assertEqual(rpc('deploy_confirm', mac=MAC, deployment=dep_off['results'][0]['deployment']),
                             {'ok': True, 'confirmed': True})
            (cache / (ID + '.json')).write_text(json.dumps(make_report(ctl=1)))
            self.assertEqual(rpc('deploy_preview', defs=['wifi2'], aps=[MAC])['eligible'], 1)


if __name__ == '__main__':
    unittest.main()
