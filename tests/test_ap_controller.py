"""APController-style device management through the restricted SSH helpers."""
import hashlib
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

config wifi-iface 'ew_other_2g'
\toption device 'radio0'
\toption network 'lan'
\toption mode 'ap'
\toption ssid 'Keep'
\toption encryption 'none'
"""

FAKE_UCI = r'''#!__PY__
import os, re, sys
args = sys.argv[1:]
with open(os.environ['UCI_LOG'], 'a') as f:
    f.write(' '.join(args) + '\n')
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


def report(online=True, manage=True, **over):
    data = {
        'ts': int(time.time()), 'online': online, 'error': '' if online else 'ssh',
        'clients': [
            {'mac': '02:00:00:00:00:01', 'name': 'Laptop', 'ssid': 'Office', 'channel': 6, 'signal': -52, 'rx_rate': 433000, 'tx_rate': 390000},
            {'mac': '02:00:00:00:00:02', 'name': 'Phone', 'ssid': 'Office', 'channel': 6, 'signal': -78}
        ] if online else [],
        'chanai': True, 'manage': manage, 'version': '25.12.6', 'upgrade': 'ready',
        'target': 'mediatek/filogic', 'board': 'vendor,ap', 'channels': [ 6 ],
        'stats': {'uptime': 90061, 'memory': {'total': 256 * 1048576, 'available': 100 * 1048576},
                  'load': [ 0.18, 0.12, 0.08 ], 'root': {'used': 10 * 1048576, 'total': 100 * 1048576},
                  'tmp': {'used': 1 * 1048576, 'total': 50 * 1048576}},
        'radios': [
            {'name': 'radio0', 'band': '2g', 'channel': 6, 'htmode': 'HT20', 'disabled': False,
             'ssids': [ {'ssid': 'Office', 'disabled': False} ]},
            {'name': 'radio1', 'band': '5g', 'channel': 36, 'htmode': 'VHT80', 'disabled': False,
             'ssids': [ {'ssid': 'Office', 'disabled': False}, {'ssid': 'Guest', 'disabled': True} ]}
        ],
        'ports': [
            {'device': 'lan1', 'label': 'lan1', 'up': True, 'speed': 1000, 'duplex': 'full',
             'rx_bytes': 1234567, 'tx_bytes': 765432, 'mac': '02:aa:bb:cc:dd:ef'},
            {'device': 'lan2', 'label': 'lan2', 'up': False, 'speed': None, 'duplex': None,
             'rx_bytes': 0, 'tx_bytes': 0, 'mac': None}
        ],
        'uplink': {'device': 'lan1', 'kind': 'ethernet', 'peer': '02:aa:bb:cc:dd:ef', 'confirmed': True}
    }
    data.update(over)
    return data


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class ControllerRpcTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.base = self.tmp / 'private'
        self.cache = self.tmp / 'cache'
        self.cache.mkdir()
        ap = self.base / ID
        ap.mkdir(parents=True, mode=0o700)
        (ap / 'enabled').write_text('1\n')
        for name, value in dict(address='192.168.1.5', port='22', name='Office', key='test',
                                known_hosts=f'easywrt-{ID} ssh-ed25519 AAAA').items():
            (ap / name).write_text(value + '\n')
        (ap / 'key.pub').write_text('ssh-ed25519 ' + 'A' * 68 + '\n')
        initial = report()
        (self.cache / (ID + '.json')).write_text(json.dumps(initial))
        self.report_ts = initial['ts']
        self.calls = self.tmp / 'calls'
        self.applied = self.tmp / 'applied'
        self.rolled = self.tmp / 'rolled'
        self.wireless = self.tmp / 'wireless'
        self.wireless.write_text(WIRELESS)
        poll = self.tmp / 'poll'
        poll.write_text(f'''#!/bin/sh
echo "$@" >> "{self.calls}"
case "$3" in
  backup) cat "{self.wireless}";;
  apply) cp "$4" "{self.applied}" && echo 'OK 2 0';;
  rollback) cp "$4" "{self.rolled}" && echo OK;;
  log) printf 'log line one\\nlog line two\\n';;
  reboot) echo STARTED;;
  *) exit 1;;
esac
''')
        poll.chmod(0o700)
        source = (SHARE / 'rpcd/ucode/easywrt-aps.uc').read_text()
        source = source.replace("import { private_dir } from 'cortex.common';", PRIVATE_DIR)
        source = source.replace('/etc/easywrt-aps', str(self.base)).replace('/tmp/easywrt-aps', str(self.cache))
        source = source.replace('/usr/share/easywrt', str(SHARE / 'easywrt'))
        source = source.replace('/usr/libexec/easywrt-ap-poll', str(poll))
        source = source.replace('/bin/ping', 'false')
        source = source.replace("return { 'easywrt.aps':", "const obj = { 'easywrt.aps':")
        self.script = self.tmp / 'controller.uc'
        self.script.write_text(source + "\nprint(obj['easywrt.aps'][ARGV[0]].call({args: json(ARGV[1])}));")
        self.exe = BINS[-1]

    def tearDown(self):
        self.folder.cleanup()

    def run_rpc(self, method, **args):
        out = subprocess.check_output([str(self.exe), '-L', str(self.exe.parent / '*.so'), str(self.script), method, json.dumps(args)])
        return json.loads(out)

    def test_wifi_definitions_groups_and_validation(self):
        self.assertEqual(self.run_rpc('wifi_list'), {'definitions': []})
        bad = [
            dict(name='', ssid='Office', encryption='psk2', key='password1', network='lan', bands=['2g']),
            dict(name='Office', ssid='x' * 33, encryption='psk2', key='password1', network='lan', bands=['2g']),
            dict(name='Office', ssid='Office', encryption='psk2', key='short', network='lan', bands=['2g']),
            dict(name='Office', ssid='Office', encryption='bogus', key='password1', network='lan', bands=['2g']),
            dict(name='Office', ssid='Office', encryption='psk2', key='password1', network='bad net', bands=['2g']),
            dict(name='Office', ssid='Office', encryption='psk2', key='password1', network='lan', bands=[]),
        ]
        for args in bad:
            self.assertEqual(self.run_rpc('wifi_save', **args), {'error': 'key'} if args['key'] == 'short' else {'error': 'invalid'})
        saved = self.run_rpc('wifi_save', name='Office Wi-Fi', ssid='Office', encryption='psk2', key='password1', network='lan', bands=['2g', '5g'])
        self.assertTrue(saved['ok'])
        self.assertEqual(saved['definition']['id'], 'wifi1')
        self.assertTrue(saved['definition']['has_key'])
        self.assertNotIn('password1', json.dumps(saved))
        listing = self.run_rpc('wifi_list')
        self.assertNotIn('password1', json.dumps(listing))
        edited = self.run_rpc('wifi_save', id='wifi1', name='Office', ssid='Office 2', encryption='psk2', key='', network='lan', bands=['5g'])
        self.assertTrue(edited['ok'])
        stored = json.loads((self.base / 'wifi.json').read_text())
        self.assertEqual(stored['items'][0]['key'], 'password1')
        self.assertEqual(stored['items'][0]['bands'], [ '5g' ])
        opened = self.run_rpc('wifi_save', name='Guest', ssid='Guest', encryption='none', key='', network='guest', bands=['2g'])
        self.assertEqual(opened['definition']['id'], 'wifi2')
        self.assertFalse(opened['definition']['has_key'])
        self.assertEqual(self.run_rpc('wifi_remove', id='missing'), {'error': 'not_found'})
        self.assertTrue(self.run_rpc('wifi_remove', id='wifi2')['ok'])
        reused = self.run_rpc('wifi_save', name='Lab', ssid='Lab', encryption='none', key='', network='lan', bands=['2g'])
        self.assertEqual(reused['definition']['id'], 'wifi3')
        self.assertEqual(json.loads((self.base / 'wifi.json').read_text())['next'], 4)
        self.assertEqual(self.run_rpc('groups_list'), {'groups': []})
        self.assertEqual(self.run_rpc('group_save', name='Office', members=[]), {'error': 'invalid'})
        self.assertEqual(self.run_rpc('group_save', name='Office', members=['01:00:00:00:00:00']), {'error': 'invalid'})
        group = self.run_rpc('group_save', name='Office', members=[MAC])
        self.assertTrue(group['ok'])
        self.assertEqual(group['group']['id'], 'group1')
        self.assertEqual(group['group']['members'], [ ID ])
        self.assertEqual(len(self.run_rpc('groups_list')['groups']), 1)
        self.assertTrue(self.run_rpc('group_remove', id='group1')['ok'])

    def test_line_breaks_rejected_in_shell_and_payload_fields(self):
        def breaks(value):
            return [value + '\nx', value + '\n', '\n' + value]
        base = {'name': 'Office', 'ssid': 'Office', 'encryption': 'psk2', 'key': 'password1', 'network': 'lan', 'bands': ['2g']}
        for v in breaks('wifi1'):
            self.assertEqual(self.run_rpc('wifi_save', id=v, **base), {'error': 'invalid'})
        for v in breaks('lan'):
            self.assertEqual(self.run_rpc('wifi_save', **{**base, 'network': v}), {'error': 'invalid'})
        for v in breaks('wifi1'):
            self.assertEqual(self.run_rpc('wifi_remove', id=v), {'error': 'invalid'})
        for v in breaks('group1'):
            self.assertEqual(self.run_rpc('group_save', id=v, name='Office', members=[MAC]), {'error': 'invalid'})
            self.assertEqual(self.run_rpc('group_remove', id=v), {'error': 'invalid'})
        for v in breaks('192.168.1.5'):
            self.assertEqual(self.run_rpc('prepare', name='Office', address=v, port=22, mac=MAC), {'error': 'invalid'})
        for v in breaks(MAC):
            self.assertEqual(self.run_rpc('ping', mac=v), {'error': 'invalid'})
        for v in breaks('123456789'):
            self.assertEqual(self.run_rpc('rollback', mac=MAC, ts=v, confirm=True), {'error': 'invalid'})
        for v in breaks('02:00:00:00:00:01'):
            self.assertEqual(self.run_rpc('kick_client', mac=MAC, client=v), {'error': 'invalid'})
        for v in breaks('radio0'):
            self.assertEqual(self.run_rpc('channel_write', mac=MAC, action='apply', radio=v, plan_id='radio0-1'), {'error': 'invalid'})
        for v in breaks('radio0-1'):
            self.assertEqual(self.run_rpc('channel_write', mac=MAC, action='apply', radio='radio0', plan_id=v), {'error': 'invalid'})

    def test_device_details_actions_and_permissions(self):
        state = self.run_rpc('list')
        ap = state['aps'][0]
        self.assertTrue(ap['online'])
        self.assertTrue(ap['manage'])
        self.assertEqual(ap['radios'][0]['name'], 'radio0')
        self.assertEqual(ap['stats']['uptime'], 90061)
        self.assertEqual(ap['updated'], self.report_ts)
        ping = self.run_rpc('ping', mac=MAC)
        self.assertFalse(ping['ok'])
        self.assertEqual(self.run_rpc('log', mac=MAC)['log'], 'log line one\nlog line two\n')
        self.assertEqual(self.run_rpc('reboot', mac=MAC), {'error': 'confirm'})
        self.assertEqual(self.run_rpc('reboot', mac=MAC, confirm=True), {'ok': True})
        backup = self.run_rpc('backup', mac=MAC)
        self.assertTrue(backup['ok'])
        ts = backup['backup']['ts']
        self.assertEqual(self.run_rpc('backups', mac=MAC)['backups'][0]['ts'], ts)
        self.assertEqual(self.run_rpc('rollback', mac=MAC, ts=ts), {'error': 'confirm'})
        self.assertEqual(self.run_rpc('rollback', mac=MAC, ts=ts, confirm=True), {'ok': True})
        self.assertEqual(self.rolled.read_text(), WIRELESS)
        self.assertEqual(self.run_rpc('rollback', mac=MAC, ts=123456789, confirm=True), {'error': 'not_found'})
        (self.cache / (ID + '.json')).write_text(json.dumps(report(manage=False)))
        for method in ['log', 'backup']:
            self.assertEqual(self.run_rpc(method, mac=MAC), {'error': 'unavailable'})
        self.assertEqual(self.run_rpc('reboot', mac=MAC, confirm=True), {'error': 'unavailable'})
        self.assertEqual(self.run_rpc('rollback', mac=MAC, ts=ts, confirm=True), {'error': 'unavailable'})
        self.assertFalse(self.run_rpc('ping', mac=MAC)['ok'])
        (self.cache / (ID + '.json')).write_text(json.dumps(report(online=False)))
        self.assertEqual(self.run_rpc('log', mac=MAC), {'error': 'unavailable'})

    def test_light_list_returns_only_channel_fields(self):
        full = self.run_rpc('list')
        light = self.run_rpc('list', light=True)
        self.assertEqual(light['aps'][0], {
            'id': ID, 'mac': MAC.upper(), 'name': 'Office', 'source': 'native', 'pending': False,
            'online': True, 'chanai': True, 'channels': [6]})
        self.assertEqual(set(light), {'aps'})
        self.assertEqual(set(light['aps'][0]), {'id', 'mac', 'name', 'source', 'pending', 'online', 'chanai', 'channels'})
        self.assertTrue(full['ready'])
        self.assertIn('clients', full['aps'][0])
        self.assertIn('ports', full['aps'][0])
        (self.cache / (ID + '.json')).write_text(json.dumps(report(online=False)))
        off = self.run_rpc('list', light=True)['aps'][0]
        self.assertEqual((off['online'], off['chanai'], off['channels']), (False, False, []))

    def test_preview_apply_backup_and_rollback(self):
        self.run_rpc('wifi_save', name='Office Wi-Fi', ssid='Office', encryption='psk2', key='password1', network='lan', bands=['2g', '5g'])
        self.run_rpc('wifi_save', name='Guest', ssid='Guest', encryption='none', key='', network='guest', bands=['2g'])
        self.run_rpc('group_save', name='Office APs', members=[MAC])
        preview = self.run_rpc('deploy_preview', defs=['wifi1', 'wifi2'], groups=['group1'], aps=[])
        self.assertTrue(preview['ok'])
        self.assertEqual(preview['eligible'], 1)
        target = preview['plan']['targets'][0]
        self.assertTrue(target['eligible'])
        self.assertEqual(len(target['sections']), 3)
        self.assertEqual(target['changes']['added'], ['ew_wifi1_2g', 'ew_wifi1_5g', 'ew_wifi2_2g'])
        self.assertEqual(target['changes']['changed'], [])
        self.assertNotIn('password1', json.dumps(preview))
        self.assertEqual(self.run_rpc('deploy_apply', defs=['wifi1'], aps=[MAC]), {'error': 'confirm'})
        applied = self.run_rpc('deploy_apply', defs=['wifi1', 'wifi2'], groups=['group1'], aps=[], confirm=True)
        self.assertTrue(applied['ok'])
        self.assertTrue(applied['results'][0]['ok'])
        self.assertTrue(applied['results'][0]['backup'])
        payload = self.applied.read_text().splitlines()
        self.assertEqual(payload[0], 'EASYWRT-WIFI 1')
        self.assertEqual(payload[1].split('\t'), ['D', 'wifi1', '2g', 'lan', 'psk2', 'Office', 'password1'])
        self.assertEqual(payload[3].split('\t'), ['D', 'wifi2', '2g', 'guest', 'none', 'Guest', ''])
        self.assertTrue((self.base / 'backups' / ID / f"{applied['results'][0]['backup']}.conf").is_file())
        self.assertTrue((self.base / ID / 'deployed.json').is_file())
        second = self.run_rpc('deploy_preview', defs=['wifi1'], aps=[MAC])
        self.assertEqual(second['plan']['targets'][0]['changes'], {'added': [], 'changed': []})
        self.run_rpc('deploy_apply', defs=['wifi1'], aps=[MAC], confirm=True)
        third = self.run_rpc('deploy_preview', defs=['wifi1', 'wifi2'], aps=[MAC])
        self.assertEqual(third['plan']['targets'][0]['changes'], {'added': [], 'changed': []})
        deployed = json.loads((self.base / ID / 'deployed.json').read_text())
        self.assertEqual(sorted(x['section'] for x in deployed['sections']),
                         ['ew_wifi1_2g', 'ew_wifi1_5g', 'ew_wifi2_2g'])
        calls_before = self.calls.read_text()
        (self.cache / (ID + '.json')).write_text(json.dumps(report(online=False)))
        offline = self.run_rpc('deploy_apply', defs=['wifi1'], aps=[MAC], confirm=True)
        self.assertFalse(offline['ok'])
        self.assertEqual(offline['results'][0]['error'], 'offline')
        self.assertEqual(self.calls.read_text(), calls_before)
        self.assertTrue(self.run_rpc('remove', mac=MAC)['ok'])
        self.assertFalse((self.base / ID).exists())
        self.assertFalse((self.base / 'backups' / ID).exists())


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class ReadyCacheTest(unittest.TestCase):
    def test_ready_cache(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            base, cache, counter = tmp / 'base', tmp / 'cache', tmp / 'count'
            cache.mkdir()
            keygen, ssh = tmp / 'ssh-keygen', tmp / 'ssh'
            keygen.write_text('#!/bin/sh\nexit 0\n')
            keygen.chmod(0o700)
            ssh.write_text(f'#!/bin/sh\necho x >> {counter}\necho OpenSSH_9.0 >&2\n')
            ssh.chmod(0o700)
            template = tmp / 'ssh.template'
            template.write_text(ssh.read_text())
            source = (SHARE / 'rpcd/ucode/easywrt-aps.uc').read_text()
            source = source.replace("import { private_dir } from 'cortex.common';", PRIVATE_DIR)
            source = source.replace('/etc/easywrt-aps', str(base)).replace('/tmp/easywrt-aps', str(cache))  # noqa: S108 - replace router path with fixture
            source = source.replace('/usr/bin/ssh-keygen', str(keygen)).replace('/usr/bin/ssh', str(ssh))
            source = source.replace('/bin/ping', 'false')
            source = source.replace('system(', 'counted(')
            source = source.replace("import * as fs from 'fs';",
                "import * as fs from 'fs';\nconst realSystem = system;\nlet spawns = 0;\n"
                "function counted(cmd) { spawns++; return realSystem(cmd); }", 1)
            source = source.replace("return { 'easywrt.aps':", "const obj = { 'easywrt.aps':")
            script = tmp / 'ready.uc'
            script.write_text(source + f'''
let out = [];
for (let i = 0; i < 3; i++) {{ let r = obj['easywrt.aps'].list.call({{args:{{}}}}); push(out, [r.ready, spawns]); }}
fs.unlink({json.dumps(str(ssh))});
for (let i = 0; i < 2; i++) {{ let r = obj['easywrt.aps'].list.call({{args:{{}}}}); push(out, [r.ready, spawns]); }}
fs.writefile({json.dumps(str(ssh))}, fs.readfile({json.dumps(str(template))}));
fs.chmod({json.dumps(str(ssh))}, 0o700);
for (let i = 0; i < 2; i++) {{ let r = obj['easywrt.aps'].list.call({{args:{{}}}}); push(out, [r.ready, spawns]); }}
print(sprintf('%J\\n', out));
''')
            out = json.loads(subprocess.check_output(
                [str(BINS[-1]), '-L', str(BINS[-1].parent / '*.so'), str(script)]))
            self.assertEqual(out, [[True, 1], [True, 1], [True, 1],
                                   [False, 2], [False, 3],
                                   [True, 4], [True, 4]])


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class ReportParserTest(unittest.TestCase):
    def test_stats_radios_manage_and_client_rates(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            raw = tmp / 'raw'
            raw.write_text('CTL 1\n'
                           'S 3600 1000 400 0.10 0.20 0.30 2048 8192 512 4096\n'
                           'R radio0 2g 6 HT20 0\nR radio1 5g 36 VHT80 0\nI radio0 0 Office Wi-Fi\n'
                           '{"ssid":"Office Wi-Fi","channel":6}\n'
                           '{"clients":{"aa:bb:cc:dd:ee:ff":{"assoc":true,"signal":-55,"rate":{"rx":433000,"tx":390000}}}}\n'
                           'NET\nV 25.12.6 ready mediatek/filogic vendor,ap\n')
            out = subprocess.check_output([str(BINS[-1]), '-L', str(BINS[-1].parent / '*.so'), str(LIB / 'easywrt-ap-report.uc'), str(raw)])
            data = json.loads(out)
            self.assertTrue(data['manage'])
            self.assertEqual(data['stats']['uptime'], 3600)
            self.assertEqual(data['stats']['memory'], {'total': 1024000, 'available': 409600})
            self.assertEqual(data['stats']['root'], {'used': 2097152, 'total': 8388608})
            self.assertEqual(data['radios'][0], {'name': 'radio0', 'band': '2g', 'channel': 6, 'htmode': 'HT20',
                                                 'disabled': False, 'ssids': [ {'ssid': 'Office Wi-Fi', 'disabled': False} ]})
            self.assertEqual(data['radios'][1]['ssids'], [])
            client = data['clients'][0]
            self.assertEqual(client['rx_rate'], 433000)
            self.assertEqual(client['tx_rate'], 390000)
            raw.write_text('S bad\nR radio0 9g 999 HT20 2\nI radio0 0 x\nEMPTY\n')
            data = json.loads(subprocess.check_output([str(BINS[-1]), '-L', str(BINS[-1].parent / '*.so'), str(LIB / 'easywrt-ap-report.uc'), str(raw)]))
            self.assertTrue(data['online'])
            self.assertNotIn('stats', data)
            self.assertNotIn('radios', data)


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class ManageHelperTest(unittest.TestCase):
    def test_apply_restore_ownership_network_and_reload_rollback(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            config = tmp / 'config'
            config.mkdir()
            wireless = config / 'wireless'
            wireless.write_text(WIRELESS)
            network = config / 'network'
            network.write_text("config interface 'lan'\n\toption proto 'static'\n\nconfig device 'guest'\n\toption name 'br-guest'\n")
            (tmp / 'keys').write_text('')
            bin_dir = tmp / 'bin'
            bin_dir.mkdir()
            uci_log = tmp / 'uci-calls'
            wifi_log = tmp / 'wifi-calls'
            wifi_fail = tmp / 'wifi-fail'
            fake_uci = bin_dir / 'uci'
            fake_uci.write_text(FAKE_UCI.replace('__PY__', sys.executable))
            fake_uci.chmod(0o700)

            def tool(name, body):
                p = bin_dir / name
                p.write_text('#!/bin/sh\n' + body)
                p.chmod(0o700)

            tool('wifi', f'echo "$@" >> "{wifi_log}"\n[ ! -f "{wifi_fail}" ] || exit 1\n')
            tool('logread', 'printf "line one\\nline two\\n"\n')
            tool('reboot', 'echo rebooted > "' + str(tmp / 'rebooted') + '"\n')
            template = (SHARE / 'easywrt/ap-enroll.sh').read_text()
            install = 'set -eu; keys=' + str(tmp / 'keys') + '\n' + template[template.index("proof='"):].rsplit(')', 1)[0]
            install = (install.replace('@PROOF@', '').replace('@ID@', ID).replace('@PUBLIC@', 'ssh-ed25519 ' + 'A' * 68)
                       .replace('@UPDATES@', '0').replace('@CHANAI@', '0').replace('@MANAGE@', '1')
                       .replace('/etc/dropbear/', str(tmp) + '/').replace('/etc/config/', str(config) + '/')
                       .replace('/sbin/logread', str(bin_dir / 'logread')).replace('/sbin/reboot', str(bin_dir / 'reboot')))
            env = dict(os.environ, PATH=str(bin_dir) + ':/sbin:/usr/sbin:/bin:/usr/bin', UCI_LOG=str(uci_log))
            subprocess.check_output(['sh', '-c', install], cwd=tmp, env=env)
            helper = tmp / f'easywrt-ctl-{ID}'
            self.assertTrue(helper.is_file())
            self.assertTrue((tmp / f'easywrt-report-{ID}').is_file())
            allow = tmp / f'easywrt-ctl-{ID}.backups'
            owned = tmp / f'easywrt-ctl-{ID}.owned'
            entry = (tmp / 'keys').read_text().strip()
            self.assertLess(len(entry), 3000)
            self.assertIn('easywrt-ctl-' + ID, entry)
            self.assertIn('easywrt-report-' + ID, entry)

            def run(command, stdin=''):
                return subprocess.run(['sh', str(helper)], cwd=tmp, input=stdin, capture_output=True, text=True,
                                      env=dict(env, SSH_ORIGINAL_COMMAND=command))

            self.assertEqual(run('easywrt-ctl:log').stdout, 'line one\nline two\n')
            self.assertEqual(run('easywrt-ctl:reboot').stdout, 'STARTED\n')
            for _ in range(30):
                if (tmp / 'rebooted').is_file():
                    break
                time.sleep(0.1)
            self.assertTrue((tmp / 'rebooted').is_file())
            self.assertEqual(run('easywrt-ctl:backup').stdout, WIRELESS)
            digest = hashlib.sha256(WIRELESS.encode()).hexdigest()
            self.assertEqual(allow.read_text().strip(), digest)
            self.assertNotEqual(run('easywrt-ctl:apply; id').returncode, 0)
            self.assertNotEqual(run('easywrt-ctl:log extra').returncode, 0)
            before = wireless.read_text()
            for bad in ['', 'wrong\n', 'EASYWRT-WIFI 1\n',
                        'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tshort\n',
                        'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\t' + 'x' * 33 + '\tpassword1\n',
                        'EASYWRT-WIFI 1\nD\twifi1\t2g\tbad net\tpsk2\tOffice\tpassword1\n',
                        'EASYWRT-WIFI 1\nD\twifi1\t9g\tlan\tpsk2\tOffice\tpassword1\n',
                        'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tnone\tOffice\tpassword1\n',
                        'EASYWRT-WIFI 1\nD\twifi1\t2g\tmissing\tpsk2\tOffice\tpassword1\n',
                        'EASYWRT-WIFI 1\nD\twifi1\t2g\tguest\tpsk2\tOffice\tpassword1\n',
                        'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\n']:
                self.assertNotEqual(run('easywrt-ctl:apply', bad).returncode, 0, bad)
            self.assertEqual(wireless.read_text(), before)
            collision = before + "\nconfig wifi-iface 'ew_wifi1_2g'\n\toption ssid 'Mine'\n"
            wireless.write_text(collision)
            good = 'EASYWRT-WIFI 1\nD\twifi1\t2g\tlan\tpsk2\tOffice\tpassword1\n'
            self.assertNotEqual(run('easywrt-ctl:apply', good).returncode, 0)
            self.assertEqual(wireless.read_text(), collision)
            wireless.write_text(before)
            result = run('easywrt-ctl:apply', good)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertRegex(result.stdout.strip(), r'^OK 1 0 [0-9a-f]{64}$')
            after_first = wireless.read_text()
            self.assertIn("config wifi-iface 'ew_wifi1_2g'", after_first)
            self.assertIn("option ssid 'Office'", after_first)
            self.assertIn("config wifi-iface 'ew_other_2g'", after_first)
            self.assertIn("config wifi-iface 'default_radio0'", after_first)
            self.assertEqual(owned.read_text().splitlines(), ['ew_wifi1_2g'])
            good2 = 'EASYWRT-WIFI 1\nD\twifi2\t2g\tlan\tnone\tGuest\t\n'
            result = run('easywrt-ctl:apply', good2)
            self.assertEqual(result.returncode, 0, result.stderr)
            after_second = wireless.read_text()
            self.assertIn("config wifi-iface 'ew_wifi1_2g'", after_second)
            self.assertIn("config wifi-iface 'ew_wifi2_2g'", after_second)
            self.assertEqual(sorted(owned.read_text().splitlines()), ['ew_wifi1_2g', 'ew_wifi2_2g'])
            wifi_fail.write_text('1')
            good3 = 'EASYWRT-WIFI 1\nD\twifi3\t2g\tlan\tpsk2\tOffice\tpassword1\n'
            result = run('easywrt-ctl:apply', good3)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(wireless.read_text(), after_second)
            self.assertEqual(sorted(owned.read_text().splitlines()), ['ew_wifi1_2g', 'ew_wifi2_2g'])
            wifi_fail.unlink()
            arbitrary = "config wifi-device 'radio0'\n\toption band '2g'\n\toption channel '11'\n"
            self.assertNotEqual(run('easywrt-ctl:rollback', arbitrary).returncode, 0)
            self.assertEqual(wireless.read_text(), after_second)
            self.assertEqual(run('easywrt-ctl:rollback', WIRELESS).stdout, 'OK\n')
            self.assertEqual(wireless.read_text(), WIRELESS)
            result = run('easywrt-ctl:apply', good)
            self.assertEqual(result.returncode, 0, result.stderr)
            applied_now = wireless.read_text()
            wifi_fail.write_text('1')
            self.assertNotEqual(run('easywrt-ctl:rollback', WIRELESS).returncode, 0)
            self.assertEqual(wireless.read_text(), applied_now)
            wifi_fail.unlink()
            self.assertEqual(run('easywrt-ctl:rollback', WIRELESS).stdout, 'OK\n')
            self.assertEqual(wireless.read_text(), WIRELESS)
            calls = uci_log.read_text().splitlines()
            self.assertTrue(calls)
            self.assertTrue(all('-c ' in c and '-t ' in c for c in calls))
            self.assertTrue(any('commit wireless' in c for c in calls))


if __name__ == '__main__':
    unittest.main()
