"""Native controller pairing with temporary keys and no network or real AP."""
import json
import os
from pathlib import Path
import shutil
import subprocess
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
BINS = [p for p in (ROOT / '.work').glob('ctest*/ucode') if p.is_file()]
if ucode := shutil.which('ucode'):
    BINS.append(Path(ucode))


class AdoptionTest(unittest.TestCase):
    def test_acl(self):
        acl = json.loads((SHARE / 'rpcd/acl.d/easywrt-aps.json').read_text())['easywrt-aps']
        self.assertEqual(set(acl['read']['ubus']['easywrt.aps']),
                         {'list', 'roams', 'ping', 'backups', 'wifi_list', 'groups_list', 'deploy_preview'})
        self.assertEqual(set(acl['read']['ubus']['usteer']), {'local_info', 'remote_info', 'get_clients', 'get_config'})
        self.assertEqual(set(acl['write']['ubus']['easywrt.aps']),
                         {'prepare', 'confirm', 'upgrade', 'revoke', 'remove', 'log', 'reboot', 'backup', 'rollback', 'kick_client',
                          'wifi_save', 'wifi_remove', 'group_save', 'group_remove', 'deploy_apply', 'deploy_confirm'})

    def test_ap_upgrade_command(self):
        # Exercise the actual Dropbear command with a fake release and owut, without ucode or SSH.
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            keys, owut, lock = tmp / 'keys', tmp / 'owut', tmp / 'lock'
            (tmp / 'release').write_text('DISTRIB_ID=OpenWrt\nDISTRIB_RELEASE=25.12.6\nDISTRIB_TARGET=mediatek/filogic\n')
            (tmp / 'board').write_text('vendor,ap\n')
            owut.write_text('#!/bin/sh\necho "$@" > "$PWD/called"\nexit 1\n')
            owut.chmod(0o700)
            template = (SHARE / 'easywrt/ap-enroll.sh').read_text()
            install = 'set -eu; keys=' + str(keys) + '\n' + template[template.index("proof='"):].rsplit(')', 1)[0]
            install = (install.replace('@PROOF@', '').replace('@ID@', '02aabbccddee').replace('@PUBLIC@', 'ssh-ed25519 ' + 'A'*68)
                       .replace('@MANAGE@', '0').replace('/etc/dropbear/', folder + '/')
                       .replace('/usr/bin/owut', './owut').replace('/usr/libexec/easywrt-ap-poll', './controller'))

            def setup(updates):
                subprocess.check_output(['sh', '-c', install.replace('@UPDATES@', str(updates))], cwd=tmp)
                entry = keys.read_text()
                self.assertEqual(len(entry.splitlines()), 1)
                original = entry.replace('./owut', '/usr/bin/owut').replace('./controller', '/usr/libexec/easywrt-ap-poll')
                self.assertLessEqual(len(original), 3000)
                self.assertEqual(entry.count('"'), 2)
                helper = tmp / 'easywrt-report-02aabbccddee'
                helper.write_text(helper.read_text().replace('/bin/ubus', 'true').replace('/sys/class/net', './none')
                                  .replace('/etc/openwrt_release', './release').replace('/tmp/sysinfo/board_name', './board')  # noqa: S108 - router fixture
                                  .replace('/tmp/easywrt-owut', './lock').replace('ip -4 route show default', 'true'))  # noqa: S108 - router fixture
                return entry.split('"')[1]

            def run(command='exit 1'):
                return subprocess.run(['sh', '-c', forced], cwd=tmp, env={'PATH': '/bin:/usr/bin', 'SSH_ORIGINAL_COMMAND': command},
                                      capture_output=True, text=True, timeout=3)

            ubus = tmp / 'ubus'
            ubus.write_text('#!/bin/sh\necho "$@"\n')
            ubus.chmod(0o700)
            original_install = install
            install = install.replace('@CHANAI@', '1').replace('@MANAGE@', '0').replace('/bin/ubus', './ubus')
            forced = setup(0)
            self.assertIn('cortex.chanai status', run('easywrt-ai:status').stdout)
            self.assertIn('cortex.chanai optimize', run('easywrt-ai:optimize:radio0').stdout)
            self.assertIn('"plan_id":"radio1-123"', run('easywrt-ai:apply:radio1:radio1-123').stdout)
            for bad in ['apply:radio0:radio1-123', 'optimize:radio0;id', 'set_settings:radio0', 'apply:radio0:radio0-123:force']:
                self.assertNotEqual(run('easywrt-ai:' + bad).returncode, 0)
            install = original_install
            valid = 'easywrt-upgrade:25.12.6:25.12.7'
            forced = setup(0)
            self.assertIn('V 25.12.6 readonly mediatek/filogic vendor,ap', run(valid).stdout)
            self.assertNotIn('owut', forced)
            forced = setup(1)
            self.assertIn('V 25.12.6 ready', run().stdout)
            for bad in ['25.12.6:25.12.5', '25.12.6:25.12.6', '25.12.5:25.12.7', '25.12.6:26.01.1', '25.12.6:25.12.7;true']:
                self.assertNotEqual(run('easywrt-upgrade:' + bad).returncode, 0)
            lock.mkdir()
            self.assertNotEqual(run(valid).returncode, 0)
            self.assertIn('V 25.12.6 running', run().stdout)
            lock.rmdir()
            self.assertFalse((tmp / 'called').exists())
            self.assertEqual(run(valid).stdout, 'STARTED\n')
            deadline = time.monotonic() + 5
            while lock.exists():
                if time.monotonic() >= deadline:
                    self.fail('The upgrade worker did not release its lock')
                time.sleep(0.01)
            self.assertEqual((tmp / 'called').read_text(), 'upgrade --version-to 25.12.7\n')
            self.assertIn('V 25.12.6 failed', run().stdout)
            (tmp / 'controller').touch()
            self.assertNotEqual(run(valid).returncode, 0)
            self.assertIn('V 25.12.6 readonly', run().stdout)
            self.assertNotIn('owut', setup(0))

    @unittest.skipUnless(BINS and Path('/usr/bin/ssh-keygen').exists(), 'needs ucode and OpenSSH')
    def test_pair(self):
        for exe in BINS:
            with self.subTest(exe=exe), tempfile.TemporaryDirectory() as folder:
                tmp = Path(folder)
                base = tmp / 'private'
                cache = tmp / 'cache'
                cache.mkdir()
                source = (SHARE / 'rpcd/ucode/easywrt-aps.uc').read_text()
                source = source.replace("import { private_dir } from 'cortex.common';", PRIVATE_DIR)
                source = source.replace('/etc/easywrt-aps', str(base)).replace('/tmp/easywrt-aps', str(cache))
                source = source.replace('/usr/share/easywrt', str(SHARE / 'easywrt'))
                source = source.replace('/tmp/lookout/state.json', str(tmp / 'state.json'))  # noqa: S108 - replace router path with fixture
                source = source.replace("return { 'easywrt.aps':", "const obj = { 'easywrt.aps':")
                source = source.replace('/bin/ping', 'false').replace('/proc/net/arp', str(tmp / 'arp'))
                poll = (SHARE.parent / 'libexec/easywrt-ap-poll').read_text()
                poll = poll.replace('/etc/easywrt-aps', str(base)).replace('/tmp/easywrt-aps', str(cache))
                (tmp / 'poll').write_text(poll.replace('ssh=/usr/bin/ssh', 'ssh=' + str(tmp / 'ssh')))
                (tmp / 'poll').chmod(0o700)
                source = source.replace('/usr/libexec/easywrt-ap-poll', str(tmp / 'poll'))
                script = tmp / 'pair.uc'
                script.write_text(source + "\nprint(obj['easywrt.aps'][ARGV[0]].call({args: json(ARGV[1])}));")

                def run(method, **args):
                    return json.loads(subprocess.check_output([exe, '-L', str(exe.parent / '*.so'), script, method, json.dumps(args)]))

                mac = '02:aa:bb:cc:dd:ee'
                self.assertEqual(run('roams'), {})
                (tmp / 'state.json').write_text(json.dumps({'ts': 20, 'nodes': [{'id': 'a', 'name': 'Office'}, {'id': 'b', 'name': 'Den'}],
                    'devices': [{'mac': mac, 'dns': 'private', 'roams': [[15, 'a', 'b'], [17, 'a', 'a'], [21, 'b', 'a']]}]}))
                self.assertEqual(run('roams'), {'ts': 20, 'moves': [{'ts': 15, 'mac': mac.upper(), 'from': 'Office', 'to': 'Den'}]})
                args = dict(name='Office', mac=mac, address='192.168.1.2', port=22)
                for bad in [dict(mac='01:00:00:00:00:00'), dict(address='8.8.8.8'), dict(address='10.1.1.1;'), dict(port=0)]:
                    self.assertEqual(run('prepare', **{**args, **bad}), {'error': 'invalid'})
                self.assertFalse(base.exists())
                manual = {**args, 'mac': ''}
                self.assertEqual(run('prepare', **manual), {'error': 'mac'})
                (tmp / 'arp').write_text(f'192.168.1.2  0x1  0x2  {mac}  *  br-lan\n')
                first = run('prepare', **manual)
                self.assertEqual(first['mac'], mac)
                self.assertEqual(first, run('prepare', **args))
                for opt in ['no-pty', 'no-port-forwarding', 'no-agent-forwarding', 'command="', 'get_clients']:
                    self.assertIn(opt, first['command'])
                self.assertNotIn('PRIVATE KEY', str(first))
                self.assertTrue(run('list')['aps'][0]['pending'])
                directory = base / '02aabbccddee'
                self.assertFalse((directory / 'enabled').exists())
                self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
                self.assertEqual((directory / 'key').stat().st_mode & 0o077, 0)
                subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(tmp / 'host')], check=True)
                host = ' '.join((tmp / 'host.pub').read_text().split()[:2])
                # Fake SSH records the negotiated key but only the installed forced command knows the proof.
                ssh = tmp / 'ssh'
                ssh.write_text(f"""#!/bin/sh
for arg do
    case $arg in UserKnownHostsFile=*) echo 'easywrt-02aabbccddee {host}' > "${{arg#*=}}";; esac
done
[ "$arg" = easywrt-pair ] || exit 1
SSH_ORIGINAL_COMMAND=$arg exec sh {tmp}/forced
""")
                ssh.chmod(0o700)
                (tmp / 'forced').write_text('echo wrong')
                self.assertEqual(run('confirm', mac=mac), {'error': 'verify'})
                self.assertFalse((directory / 'known_hosts').exists())
                self.assertFalse((directory / 'enabled').exists())
                keys = tmp / 'authorized_keys'
                install = 'set -eu; umask 077; keys=' + str(keys) + '\n' + first['command'][first['command'].index("proof='"):].rsplit(')', 1)[0].replace('/etc/dropbear/', str(tmp) + '/')
                suffix = install.split("suffix='")[1].split("'")[0]
                other = 'ssh-ed25519 AAAAother easywrt-ap-02aabbccddee\n'
                keys.write_text(other + 'command="old",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding' + suffix + '\n')
                lines = []
                for _ in range(2):
                    self.assertEqual(subprocess.check_output(['sh', '-c', install]), b'Ready to pair\n')
                    lines = keys.read_text().splitlines()
                    self.assertEqual(len(lines), 2)
                    self.assertEqual(lines[0], other.strip())
                    self.assertTrue(lines[1].endswith(suffix))
                    self.assertEqual(lines[1].count('"'), 2)
                    subprocess.run(['sh', '-n', '-c', lines[1].split('"')[1]], check=True)
                (tmp / 'forced').write_text(lines[1].split('"')[1])
                self.assertTrue(run('confirm', mac=mac)['ok'])
                self.assertFalse((directory / 'proof').exists())
                self.assertEqual(run('confirm', mac=mac), {'error': 'pending'})
                update = run('prepare', **args)
                self.assertTrue(update['paired'])
                self.assertIn("proof=''", update['command'])
                self.assertIn(suffix, update['command'])
                self.assertIn("updates='0'", update['command'])
                self.assertIn("updates='1'", run('prepare', updates=True, **args)['command'])
                request = {'mac': mac, 'current': '25.12.6', 'target': '25.12.7'}
                self.assertEqual(run('upgrade', **request), {'error': 'unavailable'})
                for bad in ['25.12.6', '25.12.7;', '25.12.5', '26.01.1']:
                    self.assertEqual(run('upgrade', **{**request, 'target': bad}), {'error': 'version'})
                self.assertIn('error', run('prepare', **{**args, 'port': 23}))
                self.assertTrue((directory / 'enabled').exists())
                self.assertEqual((directory / 'known_hosts').read_text().strip(), 'easywrt-02aabbccddee ' + host)
                net = tmp / 'net'
                port = net / 'lan1'
                (port / 'device').mkdir(parents=True)
                (port / 'statistics').mkdir()
                for name, value in {'type': '1', 'carrier': '1', 'speed': '1000', 'duplex': 'full',
                                    'statistics/rx_bytes': '123', 'statistics/tx_bytes': '456', 'address': mac}.items():
                    (port / name).write_text(value)
                (tmp / 'arp').write_text('192.168.1.1 0x1 0x2 02:11:22:33:44:55 * br-lan\n')
                forced = lines[1].split('"')[1]
                helper = tmp / 'easywrt-report-02aabbccddee'
                helper.write_text(helper.read_text().replace('/bin/ubus', 'true').replace('/sys/class/net', str(net))
                                  .replace('/proc/net/arp', str(tmp / 'arp'))
                                  .replace('/proc/', str(tmp / 'proc') + '/')
                                  .replace('/sys/class/', str(tmp / 'sys') + '/'))
                ip = tmp / 'ip'
                ip.write_text('#!/bin/sh\necho default via 192.168.1.1 dev br-lan\n')
                ip.chmod(0o700)
                bridge = tmp / 'bridge'
                bridge.write_text('#!/bin/sh\necho 02:11:22:33:44:55 dev lan1 master br-lan\n')
                bridge.chmod(0o700)
                helper.write_text(helper.read_text().replace('ip -4 route show default', str(ip)).replace('bridge fdb show', str(bridge)))
                output = subprocess.check_output(['sh', '-c', forced], text=True, env={'PATH': str(tmp) + ':/bin:/usr/bin'})
                lines_out = output.splitlines()
                lines_out = [l for l in lines_out if not l.startswith(('S ', 'R ', 'I '))]
                self.assertEqual(lines_out, ['EMPTY', 'NET', 'P lan1 1 1000 full 123 456 ' + mac,
                                             'G br-lan 02:11:22:33:44:55', 'F lan1'])
                report = cache / '02aabbccddee.json'
                for age in (0, 200):
                    report.write_text(json.dumps(dict(ts=int(time.time())-age, online=True, ports=[dict(device='lan1')], uplink=dict(confirmed=True), clients=[dict(mac='02:00:00:00:00:01')])))
                    ap = run('list')['aps'][0]
                    self.assertEqual(ap['online'], age == 0)
                    self.assertEqual(len(ap['clients']), int(age == 0))
                    self.assertEqual(len(ap['ports']), int(age == 0))
                    self.assertEqual('uplink' in ap, age == 0)
                raw = tmp / 'raw'
                parser = SHARE.parent / 'libexec/easywrt-ap-report.uc'
                for state in ['readonly', 'running', 'ready']:
                    raw.write_text(f'EMPTY\nNET\nV 25.12.6 {state} mediatek/filogic vendor,ap\n')
                    report.write_bytes(subprocess.check_output([exe, '-L', str(exe.parent / '*.so'), parser, raw]))
                    ap = run('list')['aps'][0]
                    self.assertEqual([ap[k] for k in ('version', 'upgrade', 'target', 'board')],
                                     ['25.12.6', state, 'mediatek/filogic', 'vendor,ap'])
                    if state != 'ready':
                        self.assertEqual(run('upgrade', **request), {'error': 'unavailable'})
                self.assertEqual(run('upgrade', **{**request, 'current': '25.12.4'}), {'error': 'unavailable'})
                ssh.write_text('#!/bin/sh\necho "$@" > ' + str(tmp / 'args') + '\necho STARTED\n')
                self.assertEqual(run('upgrade', **request), {'ok': True})
                args = (tmp / 'args').read_text()
                self.assertIn('StrictHostKeyChecking=yes', args)
                self.assertIn('UserKnownHostsFile=./known_hosts', args)
                self.assertTrue(args.strip().endswith('root@192.168.1.2 easywrt-upgrade:25.12.6:25.12.7'))
                self.assertEqual(run('revoke', mac=mac)['remove'], first['remove'])
                self.assertTrue(run('remove', mac=mac)['ok'])
                self.assertFalse(directory.exists())
                self.assertFalse(report.exists())
                self.assertEqual(run('list')['aps'], [])
