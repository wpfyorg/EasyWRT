"""Native controller pairing with temporary keys and no network or real AP."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
SHARE = ROOT / 'overlay/usr/share'
BINS = [p for p in (ROOT / '.work').glob('ctest*/ucode') if p.is_file()]
if shutil.which('ucode'):
    BINS.append(Path(shutil.which('ucode')))


class AdoptionTest(unittest.TestCase):
    def test_acl(self):
        acl = json.loads((SHARE / 'rpcd/acl.d/easywrt-aps.json').read_text())['easywrt-aps']
        self.assertEqual(acl['read']['ubus']['easywrt.aps'], ['list', 'roams'])
        self.assertEqual(set(acl['read']['ubus']['usteer']), {'local_info', 'remote_info', 'get_clients', 'get_config'})
        self.assertEqual(set(acl['write']['ubus']['easywrt.aps']), {'prepare', 'confirm', 'revoke', 'remove'})

    @unittest.skipUnless(BINS and Path('/usr/bin/ssh-keygen').exists(), 'needs ucode and OpenSSH')
    def test_pair(self):
        for exe in BINS:
            with self.subTest(exe=exe), tempfile.TemporaryDirectory() as folder:
                tmp = Path(folder)
                base = tmp / 'private'
                cache = tmp / 'cache'
                cache.mkdir()
                source = (SHARE / 'rpcd/ucode/easywrt-aps.uc').read_text()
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
                forced = lines[1].split('"')[1].replace('/bin/ubus', 'true').replace('/sys/class/net', str(net))
                forced = forced.replace('/proc/net/arp', str(tmp / 'arp'))
                mocks = "ip() { echo default via 192.168.1.1 dev br-lan; }; bridge() { echo 02:11:22:33:44:55 dev lan1 master br-lan; }; "
                output = subprocess.check_output(['sh', '-c', mocks + forced], text=True)
                self.assertEqual(output.splitlines(), ['EMPTY', 'NET', 'P lan1 1 1000 full 123 456 ' + mac,
                                                       'G br-lan 02:11:22:33:44:55', 'F lan1'])
                report = cache / '02aabbccddee.json'
                for age in (0, 120):
                    report.write_text(json.dumps(dict(ts=int(time.time())-age, online=True, ports=[dict(device='lan1')], uplink=dict(confirmed=True), clients=[dict(mac='02:00:00:00:00:01')])))
                    ap = run('list')['aps'][0]
                    self.assertEqual(ap['online'], age == 0)
                    self.assertEqual(len(ap['clients']), int(age == 0))
                    self.assertEqual(len(ap['ports']), int(age == 0))
                    self.assertEqual('uplink' in ap, age == 0)
                self.assertEqual(run('revoke', mac=mac)['remove'], first['remove'])
                self.assertTrue(run('remove', mac=mac)['ok'])
                self.assertFalse(directory.exists())
                self.assertFalse(report.exists())
                self.assertEqual(run('list')['aps'], [])
