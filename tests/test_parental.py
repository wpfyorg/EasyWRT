"""Host tests for parental controls validation, schedules, nft batches and recovery."""
import base64
import copy
import fcntl
import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
BINS = [p / 'ucode' for p in sorted((ROOT / '.work').glob('ctest*'))
        if (p / 'ucode').is_file() and (p / 'fs.so').is_file()]


FAKE_NFT = r'''#!/usr/bin/env python3
import os, sys
state = os.environ.get('PARENTAL_TEST_NFT_STATE')
log = os.environ.get('PARENTAL_TEST_NFT_LOG')
args = sys.argv[1:]
if log:
    with open(log, 'a') as f: f.write(' '.join(args) + '\n')

def read_state():
    if state and os.path.exists(state):
        return open(state).read()
    return None

def write_state(text):
    if text is None:
        if state and os.path.exists(state): os.unlink(state)
    else:
        open(state, 'w').write(text)

def flag(name):
    return bool(os.environ.get(name))

def validate(text, apply=False):
    if flag('PARENTAL_TEST_FAIL_VALIDATE'):
        print('Error: synthetic validate failure', file=sys.stderr)
        return 1
    lines = text.splitlines()
    has_delete = False
    table_start = None
    for i, line in enumerate(lines):
        if line.strip() == 'delete table inet easywrt_parental':
            has_delete = True
        if line.startswith('table inet easywrt_parental'):
            table_start = i
            break
    cur = read_state()
    if has_delete and cur is None:
        print('Error: Could not process rule: No such file or directory', file=sys.stderr)
        return 1
    if not has_delete and cur is not None and table_start is not None:
        print('Error: File exists', file=sys.stderr)
        return 1
    if table_start is None:
        print('Error: syntax error', file=sys.stderr)
        return 1
    table = '\n'.join(lines[table_start:]) + '\n'
    if 'type filter hook forward priority -10; policy accept;' not in table:
        print('Error: bad hook', file=sys.stderr)
        return 1
    if 'iifname @net_ifaces counter drop' not in table or 'oifname @net_ifaces counter drop' not in table:
        print('Error: missing rules', file=sys.stderr)
        return 1
    for line in table.splitlines():
        line = line.strip()
        if line.startswith('elements = {'):
            inner = line[len('elements = {'):].rstrip(' }')
            entries = [e.strip() for e in inner.split(',') if e.strip()]
            keys = [e.split(' timeout ')[0] for e in entries]
            if len(keys) != len(set(keys)):
                print('Error: duplicate set element', file=sys.stderr)
                return 1
    if apply:
        if flag('PARENTAL_TEST_FAIL_APPLY'):
            print('Error: synthetic apply failure', file=sys.stderr)
            return 1
        write_state(table)
    return 0

if args == ['list', 'tables']:
    if read_state(): print('table inet easywrt_parental')
    sys.exit(0)
if args[:2] == ['list', 'flowtables']:
    if flag('PARENTAL_TEST_LIVE_FLOWTABLE'):
        print('flowtable inet filter f { hook ingress priority filter; devices = { eth0 }; }')
    sys.exit(0)
if args[:3] == ['list', 'table', 'inet'] and args[3:] == ['easywrt_parental']:
    cur = read_state()
    if cur is None:
        sys.exit(1)
    sys.stdout.write(cur)
    sys.exit(0)
if args[:3] == ['delete', 'table', 'inet'] and args[3:] == ['easywrt_parental']:
    if flag('PARENTAL_TEST_FAIL_DELETE'):
        print('Error: synthetic delete failure', file=sys.stderr)
        sys.exit(1)
    if read_state() is None:
        print('Error: No such file or directory', file=sys.stderr)
        sys.exit(1)
    write_state(None)
    sys.exit(0)
if len(args) == 3 and args[0] == '-c' and args[1] == '-f':
    sys.exit(validate(open(args[2]).read(), False))
if len(args) == 2 and args[0] == '-f':
    step = os.environ.get('PARENTAL_TEST_STEP_CLOCK_FILE')
    if step:
        open(step, 'w').write(os.environ.get('PARENTAL_TEST_STEP_CLOCK_VALUE', ''))
    sys.exit(validate(open(args[1]).read(), True))
print('Error: unsupported fake nft args: ' + ' '.join(args), file=sys.stderr)
sys.exit(1)
'''


def q(path):
    return str(path).replace('\\', '\\\\').replace("'", "\\'")


class Fixture:
    def __init__(self, tmp, add_cleanup):
        self.add_cleanup = add_cleanup
        self.root = Path(tmp)
        self.mod = self.root / 'mod/cortex'
        self.mod.mkdir(parents=True)
        self.etc = self.root / 'etc'
        (self.etc / 'config').mkdir(parents=True)
        (self.etc / 'crontabs').mkdir(parents=True)
        (self.root / 'var/lock').mkdir(parents=True)
        (self.root / 'tmp').mkdir(parents=True)
        boot = self.root / 'proc/sys/kernel/random/boot_id'
        boot.parent.mkdir(parents=True)
        boot.write_text('test-boot\n')
        self.nft_state = self.root / 'nft-state.txt'
        self.nft_log = self.root / 'nft-log.txt'
        self.cron_log = self.root / 'cron-log.txt'
        self.nft = self.root / 'fake-nft'
        self.nft.write_text(FAKE_NFT)
        self.nft.chmod(0o755)
        self.crontab_script = self.root / 'fake-crontab'
        self.crontab_target = self.etc / 'crontabs/root'
        self.crontab_script.write_text(
            '#!/bin/sh\ncat > ' + q(self.crontab_target) + '\nprintf "%s\\n" "$$" >> ' + q(self.cron_log) + '\n')
        self.crontab_script.chmod(0o755)
        self.fail_crontab = self.root / 'fail-crontab'
        self.fail_crontab.write_text('#!/bin/sh\ncat >/dev/null\nexit 1\n')
        self.fail_crontab.chmod(0o755)
        (self.root / 'sbin').mkdir(parents=True, exist_ok=True)
        self.fake_ip = self.root / 'sbin/ip'
        self.fake_ip.write_text(
            '#!/bin/sh\n'
            'case "$*" in\n'
            '  *neigh*) cat ' + q(self.root / 'ip-neigh.txt') + ' 2>/dev/null ;;\n'
            '  *addr*) cat ' + q(self.root / 'ip-addr.txt') + ' 2>/dev/null ;;\n'
            'esac\n')
        self.fake_ip.chmod(0o755)
        override = os.environ.get('PARENTAL_TEST_UCODE')
        self.exe = Path(override).resolve() if override else BINS[-1]
        self.copy_support()
        self.write_network()
        self.write_firewall()
        self.write_module()

    def copy_support(self):
        common = (OVERLAY / 'usr/share/ucode/cortex/common.uc').read_text()
        (self.mod / 'common.uc').write_text(common)
        own = (OVERLAY / 'usr/share/ucode/cortex/service_ownership.uc').read_text()
        for old in ['/etc/easywrt/service-ownership.json', '/etc/easywrt/backups',
                    '/etc/easywrt/transactions', '/etc/init.d/adguardhome', '/usr/bin/AdGuardHome',
                    '/etc/init.d/usteer', '/usr/sbin/usteer']:
            own = own.replace(old, str(self.root) + old)
        for old in ["'/etc/config/'", "'/etc/adguardhome/'", "'/etc/easywrt-protection/'"]:
            own = own.replace(old, "'" + str(self.root) + old[1:-1] + "'")
        (self.mod / 'service_ownership.uc').write_text(own)
        ag = (OVERLAY / 'usr/share/ucode/cortex/parental_adguard.uc').read_text()
        for old in ['/etc/adguardhome/adguardhome.yaml', '/etc/easywrt-protection',
                    '/usr/bin/AdGuardHome', '/etc/init.d/adguardhome',
                    '/etc/config/dhcp', '/sbin/ip', '/tmp/dhcp.leases',  # noqa: S108
                    '/tmp/odhcpd.leases', '/var/lib/odhcpd/dhcp.leases', '/tmp/hosts/odhcpd']:  # noqa: S108
            ag = ag.replace(old, str(self.root) + old)
        ag = ag.replace('const skip_perm = opts.skip_perm_check === true;',
                        'const skip_perm = opts.skip_perm_check !== false;')
        (self.mod / 'parental_adguard.uc').write_text(ag)

    def write_module(self, crontab_install=None, nft_path=None, fake_clock=False):
        src = (OVERLAY / 'usr/share/ucode/cortex/parental.uc').read_text()
        init = self.root / 'fake-init'
        init.write_text(
            f'#!{sys.executable}\n'
            'import fcntl, os, sys\n'
            'from pathlib import Path\n'
            f'root = Path({str(self.root)!r})\n'
            "action = sys.argv[1] if len(sys.argv) > 1 else ''\n"
            "with open(root / 'fake-init.log', 'a') as f:\n"
            "    f.write(action + '\\n')\n"
            "if action == 'enabled':\n"
            "    sys.exit(0 if (root / 'fake-init.on').exists() else 1)\n"
            "if action == 'enable':\n"
            "    (root / 'fake-init.on').touch(); sys.exit(0)\n"
            "if action == 'disable':\n"
            "    (root / 'fake-init.on').unlink(missing_ok=True); sys.exit(0)\n"
            "if action == 'start':\n"
            "    d = root / 'tmp/easywrt-parental'\n"
            '    d.mkdir(parents=True, exist_ok=True)\n'
            '    fd = os.open(d, os.O_RDONLY)\n'
            '    try:\n'
            '        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n'
            '    except BlockingIOError:\n'
            "        (root / 'fake-init.start-locked').write_text('locked')\n"
            '        sys.exit(1)\n'
            '    finally:\n'
            '        os.close(fd)\n'
            '    sys.exit(0)\n'
            'sys.exit(0)\n')
        init.chmod(0o755)
        repl = {
            '/etc/init.d/easywrt-parental': str(init),
            '/etc/config/easywrt_parental': str(self.etc / 'config/easywrt_parental'),
            '/etc/config/easywrt_people': str(self.etc / 'config/easywrt_people'),
            '/etc/config/network': str(self.etc / 'config/network'),
            '/etc/config/firewall': str(self.etc / 'config/firewall'),
            '/etc/easywrt-parental': str(self.etc / 'easywrt-parental'),
            '/tmp/easywrt-parental': str(self.root / 'tmp/easywrt-parental'),  # noqa: S108
            '/usr/libexec/easywrt-parental': str(self.root / 'usr/libexec/easywrt-parental'),
            '/etc/crontabs/root': str(self.crontab_target),
            '/etc/init.d/cron': str(self.root / 'fake-cron'),
            '/var/lock/cortex-crontab.lock': str(self.root / 'var/lock/cortex-crontab.lock'),
            '/sys/class/net': str(self.root / 'sys/class/net'),
            '/etc/easywrt-aps': str(self.root / 'etc/easywrt-aps'),
            '/tmp/easywrt-aps': str(self.root / 'tmp/easywrt-aps'),  # noqa: S108
            '/proc/net/arp': str(self.root / 'proc/net/arp'),
            '/proc/sys/kernel/random/boot_id': str(self.root / 'proc/sys/kernel/random/boot_id'),
        }
        for old, new in repl.items():
            src = src.replace(old, new)
        nft = str(nft_path or self.nft)
        src = src.replace("const NFT_PATHS = [ '/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft' ];",
                          "const NFT_PATHS = [ '" + nft + "' ];")
        src = src.replace("const UBUS_PATHS = [ '/sbin/ubus', '/usr/bin/ubus', '/bin/ubus' ];",
                          "const UBUS_PATHS = [ '/nonexistent/ubus' ];")
        inst = str(crontab_install or self.crontab_script)
        src = src.replace("const CRONTAB_INSTALL = 'crontab -';", "const CRONTAB_INSTALL = '" + inst + "';")
        if fake_clock:
            wall = str(self.root / 'clock-wall')
            mono = str(self.root / 'clock-mono')
            wrapper = (
                "function __test_now() {\n"
                f"\tlet raw = null;\n\ttry {{ raw = fs.readfile({wall!r}, 64); }} catch (e) {{ raw = null; }}\n"
                "\tif (raw != null && match(trim(raw), /^-?[0-9]+$/)) return int(trim(raw));\n"
                "\treturn time();\n};\n"
                "function __test_mono() {\n"
                f"\tlet raw = null;\n\ttry {{ raw = fs.readfile({mono!r}, 64); }} catch (e) {{ raw = null; }}\n"
                "\tif (raw != null && match(trim(raw), /^-?[0-9]+$/)) return int(trim(raw));\n"
                "\treturn clock(true)[0];\n};\n"
            )
            src = src.replace('time()', '__test_now()').replace('clock(true)[0]', '__test_mono()')
            src = src.replace('const CONFIG_PATH =', wrapper + 'const CONFIG_PATH =')
        (self.mod / 'parental.uc').write_text(src)
        self.harness = self.root / 'harness.uc'
        self.harness.write_text(r"""'use strict';
import * as p from 'cortex.parental';
const op = ARGV[0];
const args = [];
for (let i = 1; i < length(ARGV); i++) push(args, json(ARGV[i]));
let r;
if (op == 'status') r = p.status();
else if (op == 'review') r = p.review(args[0]);
else if (op == 'apply') r = p.apply(args[0]);
else if (op == 'pause') r = p.pause(args[0]);
else if (op == 'resume') r = p.resume(args[0]);
else if (op == 'allow') r = p.allow(args[0]);
else if (op == 'disable') r = p.disable(args[0]);
else if (op == 'recover') r = p.recover();
else if (op == 'reconcile') r = p.reconcile();
else if (op == 'start') r = p.start();
else if (op == 'stop') r = p.stop();
else if (op == 'validate') r = p.validate_config(args[0], args[1], args[2], args[3]);
else if (op == 'render_config') r = p.render_config(args[0]);
else if (op == 'parse_config') r = p.parse_config_text(args[0]);
else if (op == 'evaluate') r = p.evaluate(args[0], args[1], args[2], args[3]);
else if (op == 'evaluate_model') r = p.evaluate_model(args[0], args[1], args[2], args[3]);
else if (op == 'memberships') r = p.device_memberships(args[0], args[1], args[2], args[3]);
else if (op == 'render_table') r = p.render_table(args[0]);
else if (op == 'build_batch') r = p.build_batch(args[0], args[1]);
else if (op == 'is_owned') r = p.is_owned_table(args[0]);
else if (op == 'window_active') r = p.window_active(args[0], args[1]);
else if (op == 'read_offload') r = p.read_offload();
else if (op == 'read_networks') r = p.read_networks();
else if (op == 'cron_line') r = p.cron_line();
else if (op == 'normalize_mac') r = p.normalize_mac(args[0]);
else if (op == 'router_macs') r = p.router_macs(args[0]);
else if (op == 'enrolled_ap_macs') r = p.enrolled_ap_macs(args[0], args[1]);
else if (op == 'arp_mac_for_ip') r = p.arp_mac_for_ip(args[0], args[1]);
else if (op == 'check_protected_macs') r = p.check_protected_macs(args[0], args[1]);
else if (op == 'lockout_blockers') r = p.lockout_blockers(args[0], args[1]);
else if (op == 'dns_sync') r = p.dns_sync(args[0]);
else if (op == 'dns_cleanup') r = p.dns_cleanup(args[0]);
else if (op == 'dns_profiles') r = p.dns_profiles(args[0]);
else { print('{"error":"op"}\n'); exit(1); }
print(sprintf('%J\n', r));
""")

    def write_network(self):
        (self.etc / 'config/network').write_text("""
config interface 'loopback'
\toption device 'lo'

config interface 'lan'
\toption device 'br-lan'

config interface 'kids'
\toption device 'br-lan.20'

config interface 'guest'
\toption device 'br-lan.30'
""")

    def write_firewall(self, sw='0', hw='0'):
        (self.etc / 'config/firewall').write_text(
            f"config defaults\n\toption syn_flood '1'\n\toption flow_offloading '{sw}'\n\toption flow_offloading_hw '{hw}'\n")

    def env(self, **extra):
        env = os.environ.copy()
        env['TZ'] = 'UTC'
        env['PARENTAL_TEST_NFT_STATE'] = str(self.nft_state)
        env['PARENTAL_TEST_NFT_LOG'] = str(self.nft_log)
        env.update(extra)
        return env

    def run(self, op, *args, env=None):
        cmd = [str(self.exe), '-L', str(self.exe.parent / '*.so'), '-L', str(self.root / 'mod/*.uc'), str(self.harness), op]
        cmd += [json.dumps(a) for a in args]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=20,
                             env=self.env(**(env or {})))
        if res.returncode != 0:
            raise AssertionError(f'{op} failed rc={res.returncode}: {res.stderr}\n{res.stdout}')
        return json.loads(res.stdout.strip().splitlines()[-1])

    def run_helper(self, cmd, env=None):
        helper = self.root / 'usr/libexec/easywrt-parental'
        helper.parent.mkdir(parents=True, exist_ok=True)
        helper.write_text((OVERLAY / 'usr/libexec/easywrt-parental').read_text())
        helper.chmod(0o755)
        run_cmd = [str(self.exe), '-L', str(self.exe.parent / '*.so'), '-L', str(self.root / 'mod/*.uc'), str(helper), cmd]
        return subprocess.run(run_cmd, capture_output=True, text=True, timeout=20,
                              env=self.env(**(env or {})))

    @property
    def config_path(self):
        return self.etc / 'config/easywrt_parental'

    @property
    def people_path(self):
        return self.etc / 'config/easywrt_people'

    @property
    def state_dir(self):
        return self.etc / 'easywrt-parental'

    @property
    def runtime_path(self):
        return self.root / 'tmp/easywrt-parental/state.json'

    def draft(self, enabled=True, name='Kids', macs=None, rules=None, lists=None):
        macs = macs if macs is not None else ['aa:bb:cc:dd:ee:01']
        return {
            'schema': 2,
            'enabled': enabled,
            'people': [{'id': 'p_kids', 'name': name, 'macs': macs}],
            'lists': lists if lists is not None else [],
            'rules': rules if rules is not None else [
                {'id': 'r_school', 'name': name, 'who': 'person', 'person': 'p_kids',
                 'what': 'internet', 'always': False, 'days': ['mon', 'tue'],
                 'start': '22:00', 'end': '07:00', 'enabled': True}
            ],
            'pauses': {}, 'allows': {}, 'pause_set': {}, 'pause_boot': {}, 'pause_uptime': {}
        }

    def apply_draft(self, draft=None, enabled=None):
        draft = draft or self.draft()
        if enabled is None:
            enabled = draft.get('enabled', True)
        rev = self.run('review', {'config': draft, 'enabled': enabled})
        assert rev['ok'], rev
        return self.run('apply', {'config': draft, 'enabled': enabled,
                                  'confirm': True, 'fingerprint': rev['fingerprint']})

    def table_text(self):
        return self.nft_state.read_text() if self.nft_state.exists() else None

    def cron_text(self):
        return self.crontab_target.read_text() if self.crontab_target.exists() else ''


NETWORKS = [{'name': 'lan', 'device': 'br-lan'},
            {'name': 'kids', 'device': 'br-lan.20'},
            {'name': 'guest', 'device': 'br-lan.30'}]
OFF = {'software': False, 'hardware': False, 'active': False}


def model(rules=None, people=None, lists=None, enabled=True):
    return {'schema': 2, 'enabled': enabled, 'people': people or [], 'lists': lists or [],
            'rules': rules or [], 'pauses': {}, 'allows': {}, 'pause_set': {},
            'pause_boot': {}, 'pause_uptime': {}}


def net_rule(id='r_net', network='kids', always=True, **kw):
    r = {'id': id, 'name': 'Network', 'who': 'network', 'network': network,
         'what': 'internet', 'always': always, 'enabled': True}
    r.update(kw)
    return r


def sched(id='r_school', who='person', person='p_kids', network='', macs=None,
          days=None, start='22:00', end='07:00', enabled=True, what='internet', lists=None):
    return {'id': id, 'name': 'Rule', 'who': who, 'person': person, 'network': network,
            'macs': macs or [], 'what': what, 'lists': lists or [], 'always': False,
            'days': ['mon', 'tue'] if days is None else days, 'start': start, 'end': end,
            'enabled': enabled}


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class ParentalPureTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fx = Fixture(tmp.name, self.addCleanup)

    def test_validation_and_roundtrip(self):
        draft = self.fx.draft()
        val = self.fx.run('validate', draft, NETWORKS, OFF, True)
        self.assertTrue(val['ok'], val)
        self.assertEqual(val['config']['rules'][0]['start'], '22:00')
        text = self.fx.run('render_config', val['config'])
        self.assertIn('config person "p_kids"', text)
        self.assertIn('config rule "r_school"', text)
        parsed = self.fx.run('parse_config', text)
        self.assertTrue(parsed['enabled'])
        self.assertEqual(parsed['people'][0]['macs'], ['aa:bb:cc:dd:ee:01'])
        self.assertEqual(parsed['rules'][0]['days'], ['mon', 'tue'])

    def test_rejects_line_breaks_in_config_fields(self):
        def breaks(value):
            return [value + '\nx', value + '\n', '\n' + value]
        for v in breaks('p1'):
            draft = self.fx.draft()
            draft['people'][0]['id'] = v
            r = self.fx.run('validate', draft, NETWORKS, OFF, True)
            self.assertIn('person_id', [b['code'] for b in r['blockers']])
        for v in breaks('02:00:00:00:00:21'):
            draft = self.fx.draft()
            draft['people'][0]['macs'] = [v]
            r = self.fx.run('validate', draft, NETWORKS, OFF, True)
            self.assertIn('device', [b['code'] for b in r['blockers']])
        for v in breaks('r1'):
            draft = self.fx.draft()
            draft['rules'][0]['id'] = v
            r = self.fx.run('validate', draft, NETWORKS, OFF, True)
            self.assertIn('rule_id', [b['code'] for b in r['blockers']])
        for v in breaks('kids'):
            draft = self.fx.draft()
            draft['rules'][0] = net_rule(network=v)
            r = self.fx.run('validate', draft, NETWORKS, OFF, True)
            self.assertIn('network_required', [b['code'] for b in r['blockers']])

    def test_rejects_bad_rules_lists_and_networks(self):
        bad = self.fx.draft()
        bad['rules'][0].update(start='22:00', end='22:00')
        self.assertIn('equal_endpoints', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft()
        bad['rules'][0]['days'] = []
        self.assertIn('rule_days', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft()
        bad['rules'][0]['start'] = '25:00'
        self.assertIn('rule_time', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft()
        bad['rules'][0] = net_rule(network='nope')
        self.assertIn('unknown_network', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft()
        bad['people'][0]['macs'] = ['02:00:00:00:00:21\n']
        self.assertIn('device', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft()
        bad['rules'].append({'id': 'r_bad', 'name': 'Bad', 'who': 'network', 'network': 'kids',
                             'what': 'lists', 'lists': ['b1'], 'always': True})
        bad['lists'] = [{'id': 'b1', 'name': 'L', 'builtin': 'kids'}]
        self.assertIn('network_what', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft(lists=[{'id': 'b1', 'name': 'L', 'builtin': 'kids'}])
        bad['rules'][0].update(what='lists', lists=['b1'])
        bad['rules'] = [bad['rules'][0], sched(id='r2')]
        self.assertTrue(self.fx.run('validate', bad, NETWORKS, OFF, True)['ok'])
        bad['lists'] = [{'id': 'b1', 'name': 'L', 'builtin': 'kids', 'preset': 'social'}]
        self.assertIn('list_kind', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft()
        bad['people'] = [{'id': 'p%d' % i, 'name': 'P', 'macs': ['02:00:00:00:00:%02x' % i]} for i in range(33)]
        self.assertIn('too_many_people', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])

    def test_rejects_offload_only_when_enabled(self):
        off = {'software': True, 'hardware': False, 'active': True}
        r = self.fx.run('validate', self.fx.draft(), NETWORKS, off, True)
        self.assertIn('offload', [b['code'] for b in r['blockers']])
        r = self.fx.run('validate', self.fx.draft(enabled=False), NETWORKS, off, False)
        self.assertTrue(r['ok'], r)

    def test_window_evaluation_overnight_and_weekday(self):
        w = {'profile': 'kids', 'days': ['mon', 'tue'], 'start': '22:00', 'end': '07:00', 'enabled': True}
        mon2230 = 1767652200
        self.assertTrue(self.fx.run('window_active', w, mon2230))
        self.assertFalse(self.fx.run('window_active', w, mon2230 - 31 * 60))
        self.assertTrue(self.fx.run('window_active', w, mon2230 + 8 * 3600))
        self.assertFalse(self.fx.run('window_active', w, mon2230 + 8 * 3600 + 1800))
        self.assertFalse(self.fx.run('window_active', w, mon2230 + 48 * 3600))
        sun2200 = mon2230 - 24 * 3600
        w2 = {'profile': 'kids', 'days': ['sun'], 'start': '22:00', 'end': '07:00', 'enabled': True}
        self.assertTrue(self.fx.run('window_active', w2, sun2200))
        self.assertTrue(self.fx.run('window_active', w2, sun2200 + 8 * 3600))
        self.assertFalse(self.fx.run('window_active', w2, sun2200 + 9 * 3600))

    def test_precedence_and_membership_timeouts(self):
        cfg = model(people=[{'id': 'p_kids', 'name': 'Kids', 'macs': ['aa:bb:cc:dd:ee:01']}],
                    rules=[sched()])
        now = 1767652200
        states = self.fx.run('evaluate', cfg, now, {'person:p_kids': now + 600})
        self.assertEqual(states[0]['reasons'], ['manual', 'schedule'])
        m = self.fx.run('memberships', cfg, NETWORKS, now, {'person:p_kids': now + 30})
        self.assertEqual(sorted(x['device'] for x in m), ['br-lan', 'br-lan.20', 'br-lan.30'])
        self.assertEqual(m[0]['timeout'], 180)
        m = self.fx.run('memberships', cfg, NETWORKS, now, {'person:p_kids': now + 600})
        self.assertEqual(m[0]['timeout'], 180)
        m = self.fx.run('memberships', cfg, NETWORKS, now, {'person:p_kids': now - 1})
        self.assertEqual(m[0]['timeout'], 180)
        manual_only = model(people=cfg['people'], rules=[])
        m = self.fx.run('memberships', manual_only, NETWORKS, now, {'person:p_kids': now + 30})
        self.assertEqual(m[0]['timeout'], 30)
        m = self.fx.run('memberships', manual_only, NETWORKS, now, {'person:p_kids': now + 600})
        self.assertEqual(m[0]['timeout'], 180)
        # Allow skips a schedule but never a manual pause.
        cfg['pauses'] = {'person:p_kids': now + 600}
        self.assertEqual(self.fx.run('evaluate', cfg, now, cfg['pauses'], {'person:p_kids': now + 60})[0]['reasons'], ['manual'])
        self.assertEqual(self.fx.run('evaluate', cfg, now, {}, {'person:p_kids': now + 60}), [])

    def test_nft_rendering_and_ownership(self):
        table = self.fx.run('render_table', [{'device': 'br-lan.20', 'timeout': 180}])
        self.assertIn('table inet easywrt_parental', table)
        self.assertIn('type ifname', table)
        self.assertIn('flags timeout', table)
        self.assertIn('type filter hook forward priority -10; policy accept;', table)
        self.assertIn('iifname @net_ifaces counter drop', table)
        self.assertIn('oifname @net_ifaces counter drop', table)
        self.assertIn('"br-lan.20" timeout 180s', table)
        batch = self.fx.run('build_batch', True, [{'device': 'br-lan.20', 'timeout': 180}])
        self.assertTrue(batch.startswith('delete table inet easywrt_parental\n'))
        self.assertTrue(self.fx.run('is_owned', table))
        self.assertFalse(self.fx.run('is_owned', 'table inet easywrt_parental { chain input { } }'))
        self.assertFalse(self.fx.run('is_owned', 'table inet other { }'))

    def test_read_networks_and_offload(self):
        nets = self.fx.run('read_networks')
        self.assertEqual([n['name'] for n in nets], ['lan', 'kids', 'guest'])
        self.assertEqual(nets[1]['device'], 'br-lan.20')
        self.assertFalse(self.fx.run('read_offload')['active'])
        self.fx.write_firewall(sw='1')
        o = self.fx.run('read_offload')
        self.assertTrue(o['active'] and o['software'])

    def test_cron_line_is_guarded(self):
        line = self.fx.run('cron_line')
        self.assertIn('[ -x ', line)
        self.assertIn(' cron >/dev/null 2>&1 # easywrt-parental', line)

    def test_person_scope_validation_render_and_memberships(self):
        person = {'id': 'alice', 'name': 'Alice', 'macs': ['02:00:00:00:00:aa']}
        draft = model(people=[person], rules=[net_rule(id='r_net', network='kids')])
        val = self.fx.run('validate', draft, NETWORKS, OFF, True)
        self.assertTrue(val['ok'], val)
        text = self.fx.run('render_config', val['config'])
        self.assertIn('config person "alice"', text)
        parsed = self.fx.run('parse_config', text)
        self.assertEqual(parsed['people'][0]['id'], 'alice')
        self.assertEqual(parsed['people'][0]['macs'], ['02:00:00:00:00:aa'])

        bad = model(people=[dict(person, macs=[])])
        self.assertIn('person_devices', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = model(people=[dict(person), {'id': 'bob', 'name': 'Bob', 'macs': ['02:00:00:00:00:aa']}])
        self.assertIn('device', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = model(people=[dict(person)], rules=[{'id': 'r1', 'name': 'R', 'who': 'person', 'person': 'missing',
                                                   'what': 'internet', 'always': True}])
        self.assertIn('rule_person', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])

        now = 1767652200
        cfg = model(people=[person], rules=[])
        states = self.fx.run('evaluate', cfg, now, {'person:alice': now + 600})
        self.assertEqual(states[0]['scope'], 'person')
        m = self.fx.run('memberships', cfg, NETWORKS, now, {'person:alice': now + 600})
        self.assertEqual(sorted(x['device'] for x in m), ['br-lan', 'br-lan.20', 'br-lan.30'])
        for x in m:
            self.assertEqual(x['macs'], ['02:00:00:00:00:aa'])
        combined = m + self.fx.run('memberships', self.fx.draft(), NETWORKS, now, {'person:p_kids': now + 600})
        table = self.fx.run('render_table', combined)
        self.assertIn('"br-lan.20" . 02:00:00:00:00:aa timeout', table)
        self.assertIn('"br-lan" . 02:00:00:00:00:aa timeout', table)

    def test_list_rule_never_blocks_firewall_or_internet(self):
        cfg = model(people=[{'id': 'p1', 'name': 'Kid', 'macs': ['02:00:00:00:00:aa']}],
                    lists=[{'id': 'b1', 'name': 'Apps', 'builtin': '', 'preset': 'social',
                            'apps': ['tiktok'], 'domains': ['example.com']}],
                    rules=[{'id': 'r_list', 'name': 'Lists', 'who': 'person', 'person': 'p1',
                            'what': 'lists', 'lists': ['b1'], 'always': True, 'enabled': True}])
        now = 1767652200
        self.assertEqual(self.fx.run('evaluate', cfg, now, {}), [])
        self.assertEqual(self.fx.run('memberships', cfg, NETWORKS, now, {}), [])

    def test_device_identity_helpers_read_real_files(self):
        root = self.fx.root
        sysdir = root / 'sys/class/net'
        (sysdir / 'eth0').mkdir(parents=True)
        (sysdir / 'wlan0').mkdir(parents=True)
        (sysdir / 'eth0/address').write_text('AA:BB:CC:DD:EE:01\n')
        (sysdir / 'wlan0/address').write_text('02:00:00:00:00:02\n')
        self.assertEqual(self.fx.run('router_macs', str(sysdir)),
                         ['02:00:00:00:00:02', 'aa:bb:cc:dd:ee:01'])
        self.assertEqual(self.fx.run('normalize_mac', 'AA:BB:CC:DD:EE:01'), 'aa:bb:cc:dd:ee:01')
        self.assertIsNone(self.fx.run('normalize_mac', 'ff:00:00:00:00:00'))
        aps = root / 'aps'
        cache = root / 'apscache'
        (aps / '102233445567').mkdir(parents=True)
        (aps / '102233445567/enabled').write_text('1')
        cache.mkdir()
        (cache / '102233445566.json').write_text(json.dumps({
            'mac': '10:22:33:44:55:66',
            'mesh_macs': ['10:22:33:44:55:77'],
            'ports': [{'mac': '10:22:33:44:55:88'}],
        }))
        got = self.fx.run('enrolled_ap_macs', str(aps), str(cache))
        self.assertEqual(got, ['10:22:33:44:55:66', '10:22:33:44:55:67',
                               '10:22:33:44:55:77', '10:22:33:44:55:88'])
        arp = root / 'arp'
        arp.write_text(
            'IP address       HW type     Flags       HW address            Mask     Device\n'
            '192.168.1.50     0x1         0x2         02:00:00:00:00:99     *        br-lan\n'
            '192.168.1.51     0x1         0x0         02:00:00:00:00:98     *        br-lan\n'
            '192.168.1.52     0x1         0x2         02:00:00:00:00:97     *        br-lan\n'
            '192.168.1.52     0x1         0x2         02:00:00:00:00:96     *        br-lan\n')
        self.assertEqual(self.fx.run('arp_mac_for_ip', '192.168.1.50', str(arp)), '02:00:00:00:00:99')
        self.assertIsNone(self.fx.run('arp_mac_for_ip', '192.168.1.51', str(arp)))
        self.assertIsNone(self.fx.run('arp_mac_for_ip', '192.168.1.52', str(arp)))
        base_opts = {'sys_net_dir': str(sysdir), 'aps_dir': str(aps), 'aps_cache_dir': str(cache)}
        r = self.fx.run('check_protected_macs', ['aa:bb:cc:dd:ee:01'], base_opts)
        self.assertTrue(r['protected'])
        self.assertEqual(r['kind'], 'router')
        r = self.fx.run('check_protected_macs', ['10:22:33:44:55:66'], base_opts)
        self.assertEqual(r['kind'], 'ap')
        r = self.fx.run('check_protected_macs', ['02:00:00:00:00:99'],
                        dict(base_opts, caller_ip='192.168.1.50', arp_path=str(arp)))
        self.assertEqual(r['kind'], 'caller')
        blockers = self.fx.run('lockout_blockers', model(
            people=[{'id': 'alice', 'name': 'Alice', 'macs': ['aa:bb:cc:dd:ee:01']}],
            rules=[{'id': 'bob', 'name': 'Bob', 'who': 'devices', 'network': 'kids',
                    'macs': ['10:22:33:44:55:66'], 'what': 'internet', 'always': True},
                   net_rule(id='kids', network='kids')]), base_opts)
        self.assertEqual([b['code'] for b in blockers], ['protected_device', 'protected_device'])
        self.assertEqual([b['mac'] for b in blockers], ['aa:bb:cc:dd:ee:01', '10:22:33:44:55:66'])

@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class ParentalRuntimeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fx = Fixture(tmp.name, self.addCleanup)

    def rule(self, id='r_school', who='person', person='p_kids', what='internet', network='',
             macs=None, lists=None, always=False, days=None, start='22:00', end='07:00', enabled=True):
        r = {'id': id, 'name': id, 'who': who, 'what': what, 'always': always,
             'days': days if days is not None else ['mon', 'tue'], 'start': start, 'end': end, 'enabled': enabled}
        if who == 'person': r['person'] = person
        elif who == 'network': r['network'] = network
        elif who == 'devices':
            r['macs'] = macs or []
            if network: r['network'] = network
        if what == 'lists': r['lists'] = lists or []
        return r

    def pause(self, target='person:p_kids', minutes=60, **kw):
        return self.fx.run('pause', dict(target=target, minutes=minutes, confirm=True, **kw))

    def test_review_apply_creates_private_config_table_and_cron(self):
        rev = self.fx.run('review', {'config': self.fx.draft(), 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        self.assertRegex(rev['fingerprint'], r'^[0-9a-f]{64}$')
        bad = self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True,
                                    'confirm': False, 'fingerprint': rev['fingerprint']})
        self.assertEqual(bad['error'], 'confirm')
        stale = self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True,
                                      'confirm': True, 'fingerprint': '0' * 64})
        self.assertEqual(stale['error'], 'stale')
        r = self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True,
                                  'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(r['ok'], r)
        self.assertTrue(r['enabled'])
        self.assertTrue(r['table']['exists'] and r['table']['owned'])
        self.assertTrue(r['cron']['present'])
        self.assertEqual(stat.S_IMODE(self.fx.people_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.fx.state_dir.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((self.fx.state_dir / 'model-state.json').stat().st_mode), 0o600)
        self.assertIn('start', (self.fx.root / 'fake-init.log').read_text().splitlines())
        self.assertFalse((self.fx.root / 'fake-init.start-locked').exists())
        self.assertIn('table inet easywrt_parental', self.fx.table_text())
        self.assertIn('# easywrt-parental', self.fx.cron_text())
        st = self.fx.run('status')
        self.assertTrue(st['enabled'])
        self.assertEqual(st['model']['people'][0]['id'], 'p_kids')

    def test_device_groups_are_scoped_and_never_escalate_to_a_whole_network(self):
        draft = self.fx.draft(rules=[self.rule(who='devices', network='kids',
                                               macs=['02:00:00:00:00:AB', '02:00:00:00:00:cd'],
                                               always=True)])
        draft['people'] = []
        self.fx.apply_draft(draft)
        r = self.pause('rule:r_school')
        self.assertTrue(r['ok'], r)
        table = self.fx.table_text()
        self.assertIn('"br-lan.20" . 02:00:00:00:00:ab timeout', table)
        self.assertNotIn('"br-lan.20" timeout', table)
        self.assertIn('ether saddr @client_macs counter drop', table)
        for bad in ([], ['ff:00:00:00:00:00'], ['00:00:00:00:00:00'], ['malformed'],
                    ['02:00:00:00:00:cd', '02:00:00:00:00:CD']):
            draft['rules'][0]['macs'] = bad
            self.assertFalse(self.fx.run('review', {'config': draft, 'enabled': True})['ok'])

    def test_external_change_and_foreign_rule_are_never_overwritten(self):
        self.fx.apply_draft()
        self.assertTrue((self.fx.root / 'fake-init.on').exists())
        extra = self.fx.table_text().replace('counter drop', 'counter accept', 1)
        self.fx.nft_state.write_text(extra)
        self.assertFalse(self.fx.run('reconcile')['ok'])
        self.assertEqual(self.fx.table_text(), extra)
        self.fx.people_path.write_text('# Changed outside EasyWRT\n')
        self.assertFalse(self.fx.run('review', {'config': self.fx.draft(), 'enabled': True})['ok'])
        self.assertFalse(self.fx.run('disable', {'confirm': True})['ok'])
        self.assertFalse(self.fx.run('recover')['ok'])
        self.assertEqual(self.fx.people_path.read_text(), '# Changed outside EasyWRT\n')

    def test_temporary_access_ends_on_pause(self):
        self.fx.apply_draft(self.fx.draft(rules=[]))
        allowed = self.fx.run('allow', {'target': 'person:p_kids', 'minutes': 15, 'confirm': True})
        self.assertTrue(allowed['ok'], allowed)
        self.assertIn('person:p_kids', allowed['allows'])
        self.assertFalse(allowed['still_paused'])
        paused = self.pause()
        self.assertNotIn('person:p_kids', paused['allows'])
        self.assertTrue(paused['still_paused'])
        # Allow never lifts a manual pause.
        allowed = self.fx.run('allow', {'target': 'person:p_kids', 'minutes': 15, 'confirm': True})
        self.assertTrue(allowed['ok'], allowed)
        self.assertTrue(allowed['still_paused'])
        r = self.fx.run('resume', {'target': 'person:p_kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['paused'], [])

    def test_resume_keeps_still_paused_when_a_schedule_is_active(self):
        draft = self.fx.draft(rules=[{
            'id': 'r_now', 'name': 'Now', 'who': 'person', 'person': 'p_kids',
            'what': 'internet', 'always': True, 'enabled': True}])
        self.fx.apply_draft(draft)
        r = self.pause()
        self.assertTrue(r['ok'], r)
        r = self.fx.run('resume', {'target': 'person:p_kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertTrue(r['still_paused'])

    def test_legacy_pause_only_profile_stays_paused_and_is_otherwise_inactive(self):
        legacy = (
            "config policy 'main'\n"
            "\toption enabled '1'\n"
            "config profile 'kid'\n"
            "\toption name 'Kid'\n"
            "\toption network 'kids'\n"
            "\toption scope 'devices'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:01'\n"
            "config profile 'other'\n"
            "\toption name 'Other'\n"
            "\toption network 'kids'\n"
            "\toption scope 'devices'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:02'\n"
        )
        self.fx.config_path.write_text(legacy)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        gen = hashlib.sha256(legacy.encode()).hexdigest()
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': gen, 'enabled': True, 'updated': int(time.time())}))
        (self.fx.state_dir / 'state.json').chmod(0o600)
        (self.fx.root / 'fake-init.on').touch()
        self.fx.runtime_path.parent.mkdir(parents=True, exist_ok=True)
        self.fx.runtime_path.parent.chmod(0o700)
        self.fx.runtime_path.write_text(json.dumps({
            'schema': 1, 'pauses': {'kid': int(time.time()) + 3600}, 'allows': {}}))
        self.fx.runtime_path.chmod(0o600)
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        rules = st['model']['rules']
        self.assertEqual(len(rules), 2)
        for rule in rules:
            self.assertFalse(rule['enabled'], rule)
            self.assertTrue(rule['always'], rule)
        kid_rule = next(rule for rule in rules if 'aa:bb:cc:dd:ee:01' in rule['macs'])
        other_rule = next(rule for rule in rules if 'aa:bb:cc:dd:ee:02' in rule['macs'])
        self.assertEqual(st['model']['pauses'], {'rule:' + kid_rule['id']: st['model']['pauses'].get('rule:' + kid_rule['id'])})
        self.assertNotIn('rule:' + other_rule['id'], st['model']['pauses'])
        self.assertEqual([x['profile'] for x in st['active']], ['rule:' + kid_rule['id']])
        self.assertIn('aa:bb:cc:dd:ee:01', self.fx.table_text())
        self.assertNotIn('aa:bb:cc:dd:ee:02', self.fx.table_text())
        r = self.fx.run('resume', {'target': 'rule:' + kid_rule['id'], 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['paused'], [])
        self.assertNotIn('aa:bb:cc:dd:ee:01', self.fx.table_text())

    def test_legacy_pause_and_allow_map_only_to_their_own_profile(self):
        legacy = (
            "config policy 'main'\n"
            "\toption enabled '1'\n"
            "config profile 'kid'\n"
            "\toption name 'Kid'\n"
            "\toption network 'kids'\n"
            "\toption scope 'devices'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:01'\n"
            "config profile 'kid_2'\n"
            "\toption name 'Kid Two'\n"
            "\toption network 'kids'\n"
            "\toption scope 'devices'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:02'\n"
            "config window 'w'\n"
            "\toption profile 'kid'\n"
            "\toption start '22:00'\n"
            "\toption end '07:00'\n"
            "\tlist day 'mon'\n"
            "config window 'w_2'\n"
            "\toption profile 'kid_2'\n"
            "\toption start '22:00'\n"
            "\toption end '07:00'\n"
            "\tlist day 'mon'\n"
        )
        self.fx.config_path.write_text(legacy)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        gen = hashlib.sha256(legacy.encode()).hexdigest()
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': gen, 'enabled': True, 'updated': int(time.time())}))
        (self.fx.state_dir / 'state.json').chmod(0o600)
        (self.fx.root / 'fake-init.on').touch()
        self.fx.runtime_path.parent.mkdir(parents=True, exist_ok=True)
        self.fx.runtime_path.parent.chmod(0o700)
        exp = int(time.time()) + 3600
        self.fx.runtime_path.write_text(json.dumps({
            'schema': 1, 'pauses': {'kid': exp}, 'allows': {'kid_2': exp}}))
        self.fx.runtime_path.chmod(0o600)
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        self.assertEqual(sorted(st['model']['pauses']), ['rule:r_w'])
        self.assertEqual(sorted(st['model']['allows']), ['rule:r_w_2'])

    def test_recover_settles_interrupted_transaction_before_legacy_import(self):
        legacy = (
            "config policy 'main'\n"
            "\toption enabled '1'\n"
            "config profile 'kid'\n"
            "\toption name 'Kid'\n"
            "\toption network 'kids'\n"
            "\toption scope 'devices'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:01'\n"
            "config window 'w1'\n"
            "\toption profile 'kid'\n"
            "\toption start '22:00'\n"
            "\toption end '07:00'\n"
            "\tlist day 'mon'\n"
        )
        self.fx.config_path.write_text(legacy)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        gen = hashlib.sha256(legacy.encode()).hexdigest()
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': gen, 'enabled': True, 'updated': int(time.time())}))
        (self.fx.state_dir / 'state.json').chmod(0o600)
        (self.fx.root / 'fake-init.on').touch()
        txdir = self.fx.root / 'etc/easywrt/transactions'
        txdir.mkdir(parents=True, exist_ok=True)
        txdir.chmod(0o700)
        (txdir / 'parental.json').write_text(json.dumps({
            'generation': gen, 'after': 'b' * 64, 'had_people': False,
            'had_runtime': False, 'boot': True}))
        (txdir / 'parental.json').chmod(0o600)
        r = self.fx.run('recover')
        self.assertTrue(r['ok'], r)
        self.assertFalse((txdir / 'parental.json').exists())
        self.assertIsNone(self.fx.run('status')['migration'])
        self.assertIn('config rule "r_w1"', self.fx.people_path.read_text())

    def test_saving_after_removing_person_or_rule_drops_their_pauses_and_allows(self):
        draft = self.fx.draft(rules=[self.rule(id='r_kids', person='p_kids'),
                                     self.rule(id='r_teen', person='p_teen')])
        draft['people'] = [{'id': 'p_kids', 'name': 'Kids', 'macs': ['aa:bb:cc:dd:ee:01']},
                           {'id': 'p_teen', 'name': 'Teen', 'macs': ['aa:bb:cc:dd:ee:02']}]
        self.fx.apply_draft(draft)
        self.assertTrue(self.pause('person:p_kids')['ok'])
        self.assertTrue(self.pause('person:p_teen')['ok'])
        self.assertTrue(self.fx.run('allow', {'target': 'rule:r_kids', 'minutes': 60, 'confirm': True})['ok'])
        self.assertTrue(self.fx.run('allow', {'target': 'rule:r_teen', 'minutes': 60, 'confirm': True})['ok'])
        new = copy.deepcopy(draft)
        new['people'] = [new['people'][0]]
        new['rules'] = [new['rules'][0]]
        r = self.fx.apply_draft(new)
        self.assertTrue(r['ok'], r)
        saved = self.fx.run('status')['model']
        self.assertEqual(list(saved['pauses']), ['person:p_kids'])
        self.assertNotIn('person:p_teen', saved['pause_set'])
        self.assertEqual(list(saved['allows']), ['rule:r_kids'])

    def test_switched_off_legacy_config_imports_and_stays_off(self):
        legacy = (
            "config policy 'main'\n"
            "\toption enabled '1'\n"
            "config profile 'kid'\n"
            "\toption name 'Kid'\n"
            "\toption network 'kids'\n"
            "\toption scope 'devices'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:01'\n"
            "config window 'w1'\n"
            "\toption profile 'kid'\n"
            "\toption start '22:00'\n"
            "\toption end '07:00'\n"
            "\tlist day 'mon'\n"
        )
        self.fx.config_path.write_text(legacy)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        gen = hashlib.sha256(legacy.encode()).hexdigest()
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': gen, 'enabled': True, 'updated': int(time.time())}))
        (self.fx.state_dir / 'state.json').chmod(0o600)
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertFalse(r['enabled'], r)
        st = self.fx.run('status')
        self.assertIsNone(st['migration'])
        self.assertFalse(st['enabled'])
        self.assertFalse(st['model']['enabled'])
        self.assertEqual(len(st['model']['rules']), 1)
        self.assertFalse((self.fx.root / 'fake-init.on').exists())
        self.assertIsNone(self.fx.table_text())
        self.assertNotIn('# easywrt-parental', self.fx.cron_text())
        self.assertEqual(self.fx.config_path.read_text(), legacy)

    def test_legacy_person_pause_maps_only_to_the_person_target(self):
        legacy = (
            "config policy 'main'\n"
            "\toption enabled '1'\n"
            "config profile 'kid'\n"
            "\toption name 'Kid'\n"
            "\toption scope 'person'\n"
            "\toption dns 'kids'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:01'\n"
        )
        self.fx.config_path.write_text(legacy)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        gen = hashlib.sha256(legacy.encode()).hexdigest()
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': gen, 'enabled': True, 'updated': int(time.time())}))
        (self.fx.state_dir / 'state.json').chmod(0o600)
        (self.fx.root / 'fake-init.on').touch()
        self.fx.runtime_path.parent.mkdir(parents=True, exist_ok=True)
        self.fx.runtime_path.parent.chmod(0o700)
        self.fx.runtime_path.write_text(json.dumps({
            'schema': 1, 'pauses': {'kid': int(time.time()) + 3600}, 'allows': {}}))
        self.fx.runtime_path.chmod(0o600)
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        self.assertEqual(list(st['model']['pauses']), ['person:p_kid'])
        self.assertNotIn('rule:r_kid_all', st['model']['pauses'])
        r = self.fx.run('resume', {'target': 'person:p_kid', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.fx.run('status')['model']['pauses'], {})
        self.assertNotIn('aa:bb:cc:dd:ee:01', self.fx.table_text() or '')

    def test_upgrade_leaves_legacy_state_for_downgrade_and_keeps_model_state(self):
        legacy = (
            "config policy 'main'\n"
            "\toption enabled '1'\n"
            "config profile 'kid'\n"
            "\toption name 'Kid'\n"
            "\toption network 'kids'\n"
            "\toption scope 'devices'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:01'\n"
            "config window 'w1'\n"
            "\toption profile 'kid'\n"
            "\toption start '22:00'\n"
            "\toption end '07:00'\n"
            "\tlist day 'mon'\n"
        )
        self.fx.config_path.write_text(legacy)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        gen = hashlib.sha256(legacy.encode()).hexdigest()
        old_state = json.dumps({'schema': 1, 'generation': gen, 'enabled': True, 'updated': 1})
        (self.fx.state_dir / 'state.json').write_text(old_state)
        (self.fx.state_dir / 'state.json').chmod(0o600)
        (self.fx.root / 'fake-init.on').touch()
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertEqual((self.fx.state_dir / 'state.json').read_text(), old_state)
        model_state = self.fx.state_dir / 'model-state.json'
        self.assertTrue(model_state.exists())
        self.assertEqual(stat.S_IMODE(model_state.stat().st_mode), 0o600)
        self.assertEqual(json.loads(model_state.read_text())['generation'],
                         hashlib.sha256(self.fx.people_path.read_bytes()).hexdigest())
        self.assertEqual(self.fx.config_path.read_text(), legacy)
        # Simulate an old version editing its legacy config after downgrade.
        legacy2 = legacy.replace("option name 'Kid'", "option name 'Kid old'")
        self.fx.config_path.write_text(legacy2)
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': hashlib.sha256(legacy2.encode()).hexdigest(),
            'enabled': True, 'updated': 2}))
        st = self.fx.run('status')
        self.assertFalse(st['drift'])
        self.assertEqual(st['model']['rules'][0]['name'], 'Kid')
        self.assertTrue(self.fx.run('reconcile')['ok'])
        st = self.fx.run('status')
        self.assertFalse(st['drift'])
        self.assertEqual(st['model']['rules'][0]['name'], 'Kid')

    def test_disable_imports_a_legacy_policy_as_disabled(self):
        legacy = (
            "config policy 'main'\n"
            "\toption enabled '1'\n"
            "config profile 'kid'\n"
            "\toption name 'Kid'\n"
            "\toption network 'kids'\n"
            "\toption scope 'devices'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:01'\n"
            "config window 'w1'\n"
            "\toption profile 'kid'\n"
            "\toption start '22:00'\n"
            "\toption end '07:00'\n"
            "\tlist day 'mon'\n"
        )
        self.fx.config_path.write_text(legacy)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        gen = hashlib.sha256(legacy.encode()).hexdigest()
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': gen, 'enabled': True, 'updated': int(time.time())}))
        (self.fx.state_dir / 'state.json').chmod(0o600)
        (self.fx.root / 'fake-init.on').touch()
        r = self.fx.run('disable', {'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertFalse(r['enabled'])
        st = self.fx.run('status')
        self.assertIsNone(st['migration'])
        self.assertFalse(st['enabled'])
        self.assertEqual(self.fx.config_path.read_text(), legacy)
        self.assertIsNone(self.fx.table_text())
        self.assertFalse((self.fx.root / 'fake-init.on').exists())

    def test_start_with_new_rules_saves_enabled_model_over_legacy(self):
        legacy = (
            "config policy 'main'\n"
            "\toption enabled '1'\n"
            "config profile 'kid'\n"
            "\toption name 'Kid'\n"
            "\toption network 'kids'\n"
            "\toption scope 'devices'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:01'\n"
            "config window 'w1'\n"
            "\toption profile 'kid'\n"
            "\toption start '22:00'\n"
            "\toption end '07:00'\n"
            "\tlist day 'mon'\n"
        )
        self.fx.config_path.write_text(legacy)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        gen = hashlib.sha256(legacy.encode()).hexdigest()
        old_state = json.dumps({'schema': 1, 'generation': gen, 'enabled': True, 'updated': 1})
        (self.fx.state_dir / 'state.json').write_text(old_state)
        (self.fx.state_dir / 'state.json').chmod(0o600)
        (self.fx.root / 'fake-init.on').touch()
        draft = self.fx.draft()
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        refused = self.fx.run('apply', {'config': draft, 'enabled': True, 'confirm': True,
                                        'fingerprint': rev['fingerprint']})
        self.assertFalse(refused['ok'])
        self.assertEqual(refused['error'], 'v2_config')
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        r = self.fx.run('apply', {'config': draft, 'enabled': True, 'confirm': True,
                                  'fingerprint': rev['fingerprint'], 'replace_legacy': True})
        self.assertTrue(r['ok'], r)
        self.assertTrue(r['enabled'])
        st = self.fx.run('status')
        self.assertIsNone(st['migration'])
        self.assertEqual(st['model']['people'][0]['id'], 'p_kids')
        self.assertEqual(self.fx.config_path.read_text(), legacy)
        self.assertEqual((self.fx.state_dir / 'state.json').read_text(), old_state)
        self.assertIn('table inet easywrt_parental', self.fx.table_text())

    def test_legacy_devices_profile_keeps_its_network(self):
        legacy = (
            "config policy 'main'\n"
            "\toption enabled '1'\n"
            "config profile 'kid'\n"
            "\toption name 'Kid'\n"
            "\toption network 'kids'\n"
            "\toption scope 'devices'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:01'\n"
            "config window 'w1'\n"
            "\toption profile 'kid'\n"
            "\toption start '22:00'\n"
            "\toption end '07:00'\n"
            "\tlist day 'mon'\n"
        )
        self.fx.config_path.write_text(legacy)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': hashlib.sha256(legacy.encode()).hexdigest(),
            'enabled': True, 'updated': int(time.time())}))
        (self.fx.state_dir / 'state.json').chmod(0o600)
        (self.fx.root / 'fake-init.on').touch()
        st = self.fx.run('status')
        self.assertTrue(st['migration']['needed'])
        self.assertTrue(st['migration']['ok'], st['migration'])
        self.assertIn('devices_network_kept', [n['code'] for n in st['migration']['notes']])
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        self.assertIsNone(st['migration'])
        rule = st['model']['rules'][0]
        self.assertEqual(rule['who'], 'devices')
        self.assertEqual(rule['network'], 'kids')
        self.assertEqual(rule['macs'], ['aa:bb:cc:dd:ee:01'])

    def test_missing_legacy_network_does_not_stop_the_import(self):
        legacy = (
            "config policy 'main'\n"
            "\toption enabled '1'\n"
            "config profile 'bad'\n"
            "\toption name 'Bad'\n"
            "\toption network 'gone'\n"
            "\toption scope 'network'\n"
            "config profile 'kid'\n"
            "\toption name 'Kid'\n"
            "\toption network 'kids'\n"
            "\toption scope 'devices'\n"
            "\tlist mac 'aa:bb:cc:dd:ee:01'\n"
            "config window 'w_bad'\n"
            "\toption profile 'bad'\n"
            "\toption start '22:00'\n"
            "\toption end '07:00'\n"
            "\tlist day 'mon'\n"
            "config window 'w_kid'\n"
            "\toption profile 'kid'\n"
            "\toption start '22:00'\n"
            "\toption end '07:00'\n"
            "\tlist day 'mon'\n"
        )
        self.fx.config_path.write_text(legacy)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        gen = hashlib.sha256(legacy.encode()).hexdigest()
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': gen, 'enabled': True, 'updated': int(time.time())}))
        (self.fx.state_dir / 'state.json').chmod(0o600)
        (self.fx.root / 'fake-init.on').touch()
        self.fx.runtime_path.parent.mkdir(parents=True, exist_ok=True)
        self.fx.runtime_path.parent.chmod(0o700)
        self.fx.runtime_path.write_text(json.dumps({
            'schema': 1, 'pauses': {'kid': int(time.time()) + 3600}, 'allows': {}}))
        self.fx.runtime_path.chmod(0o600)
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        self.assertIsNone(st['migration'])
        self.assertEqual(len(st['model']['rules']), 2)
        self.assertIn('aa:bb:cc:dd:ee:01', self.fx.table_text())

    def test_manual_pause_and_resume(self):
        self.fx.apply_draft(self.fx.draft(rules=[]))
        bad = self.fx.run('pause', {'target': 'person:p_kids', 'minutes': 60, 'confirm': False})
        self.assertEqual(bad['error'], 'confirm')
        bad = self.fx.run('pause', {'target': 'person:p_kids', 'minutes': 0, 'confirm': True})
        self.assertEqual(bad['error'], 'minutes')
        bad = self.fx.run('pause', {'target': 'person:missing', 'minutes': 60, 'confirm': True})
        self.assertEqual(bad['error'], 'not_found')
        r = self.pause()
        self.assertTrue(r['ok'], r)
        self.assertIn('person:p_kids', r['paused'])
        self.assertIn('"br-lan.20" . aa:bb:cc:dd:ee:01 timeout', self.fx.table_text())
        self.assertIn('person:p_kids', self.fx.run('status')['model']['pauses'])
        self.assertEqual(stat.S_IMODE(self.fx.runtime_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.fx.runtime_path.parent.stat().st_mode), 0o700)
        r = self.fx.run('resume', {'target': 'person:p_kids', 'confirm': False})
        self.assertEqual(r['error'], 'confirm')
        r = self.fx.run('resume', {'target': 'person:p_kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['paused'], [])
        self.assertFalse(r['still_paused'])
        self.assertNotIn('aa:bb:cc:dd:ee:01', self.fx.table_text())
        self.assertIn('table inet easywrt_parental', self.fx.table_text())

    def test_disable_keeps_config_and_cleans_owned_state(self):
        self.fx.apply_draft()
        self.pause()
        bad = self.fx.run('disable', {'confirm': False})
        self.assertEqual(bad['error'], 'confirm')
        r = self.fx.run('disable', {'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertFalse(r['enabled'])
        self.assertIsNone(self.fx.table_text())
        self.assertNotIn('# easywrt-parental', self.fx.cron_text())
        self.assertTrue(self.fx.people_path.exists())
        self.assertIn("option enabled '0'", self.fx.people_path.read_text())
        self.assertIn('config person "p_kids"', self.fx.people_path.read_text())
        self.assertIn('config rule "r_school"', self.fx.people_path.read_text())
        self.assertFalse(self.fx.runtime_path.exists())
        self.assertFalse((self.fx.root / 'fake-init.on').exists())

    def test_stop_quiesces_and_retains_config_and_fails_loudly(self):
        self.fx.apply_draft()
        r = self.fx.run('stop')
        self.assertTrue(r['ok'], r)
        self.assertIsNone(self.fx.table_text())
        self.assertNotIn('# easywrt-parental', self.fx.cron_text())
        self.assertTrue(self.fx.people_path.exists())
        self.fx.apply_draft()
        self.fx.write_module(crontab_install=self.fx.fail_crontab)
        res = self.fx.run_helper('stop', env={'PARENTAL_TEST_FAIL_DELETE': '1'})
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('table inet easywrt_parental', self.fx.table_text())
        self.assertTrue(self.fx.people_path.exists())

    def test_inactive_reinstall_needs_a_new_review(self):
        self.fx.apply_draft()
        self.assertTrue(self.fx.run('stop')['ok'])
        (self.fx.root / 'fake-init.on').unlink()
        self.assertFalse(self.fx.run('status')['boot'])
        self.assertFalse(self.fx.run('recover')['ok'])
        self.assertFalse(self.pause(minutes=30)['ok'])
        self.fx.run('reconcile')
        self.assertIsNone(self.fx.table_text())
        self.assertTrue(self.fx.apply_draft()['ok'])
        self.assertTrue(self.fx.run('status')['boot'])

    def test_offload_rejected_and_quiesces_owned_table(self):
        self.fx.write_firewall(sw='1')
        rev = self.fx.run('review', {'config': self.fx.draft(), 'enabled': True})
        self.assertFalse(rev['ok'])
        self.assertIn('offload', [b['code'] for b in rev['blockers']])
        r = self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True,
                                  'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'offload')
        self.assertFalse(self.fx.people_path.exists())
        self.fx.write_firewall(sw='0')
        self.fx.apply_draft()
        self.assertIsNotNone(self.fx.table_text())
        self.fx.write_firewall(hw='1')
        r = self.fx.run('reconcile')
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'offload')
        self.assertIsNone(self.fx.table_text())
        self.assertTrue(self.fx.people_path.exists())

    def test_reconcile_retries_when_a_network_device_is_missing(self):
        draft = self.fx.draft(rules=[self.rule(id='rk', who='network', network='kids'),
                                     self.rule(id='rg', who='network', network='guest')])
        draft['people'] = []
        self.assertTrue(self.fx.apply_draft(draft)['ok'])
        self.assertTrue(self.fx.run('stop')['ok'])
        (self.fx.etc / 'config/network').write_text(
            "config interface 'loopback'\n\toption device 'lo'\n\n"
            "config interface 'lan'\n\toption device 'br-lan'\n\n"
            "config interface 'kids'\n\n"
            "config interface 'guest'\n\toption device 'br-lan.30'\n")
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertTrue(r['enabled'])
        self.assertIn('# easywrt-parental', self.fx.cron_text())
        r = self.pause('rule:rg')
        self.assertTrue(r['ok'], r)
        self.assertIn('"br-lan.30" timeout', self.fx.table_text())
        self.assertNotIn('"br-lan.20"', self.fx.table_text())
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertFalse(rev['ok'])
        self.assertIn('network_device', [b['code'] for b in rev['blockers']])

    def test_reconcile_keeps_cron_after_validation_or_apply_errors(self):
        self.fx.apply_draft()
        self.fx.run('stop')
        self.fx.write_firewall(sw='1')
        r = self.fx.run('reconcile')
        self.assertEqual(r['error'], 'offload')
        self.assertIn('# easywrt-parental', self.fx.cron_text())
        self.fx.write_firewall(sw='0')
        r = self.fx.run('reconcile', env={'PARENTAL_TEST_FAIL_APPLY': '1'})
        self.assertEqual(r['error'], 'nft_apply')
        self.assertIn('# easywrt-parental', self.fx.cron_text())

    def test_live_flowtable_also_rejects(self):
        rev = self.fx.run('review', {'config': self.fx.draft(), 'enabled': True},
                          env={'PARENTAL_TEST_LIVE_FLOWTABLE': '1'})
        self.assertFalse(rev['ok'])
        self.assertTrue(rev['offload']['live'])
        self.assertIn('offload', [b['code'] for b in rev['blockers']])

    def test_foreign_table_collision_is_not_deleted(self):
        foreign = 'table inet easywrt_parental {\n\tchain custom {\n\t\ttype filter hook forward priority 0; policy accept;\n\t}\n}\n'
        self.fx.nft_state.write_text(foreign)
        rev = self.fx.run('review', {'config': self.fx.draft(), 'enabled': True})
        r = self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True,
                                  'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'collision')
        self.assertEqual(self.fx.table_text(), foreign)
        self.assertFalse(self.fx.people_path.exists())
        r = self.fx.run('stop')
        self.assertFalse(r['ok'])
        self.assertIn('collision', r['failures'])
        self.assertEqual(self.fx.table_text(), foreign)

    def test_invalid_batch_rolls_back_config_and_keeps_old_table(self):
        self.fx.apply_draft()
        self.pause()
        old_config = self.fx.people_path.read_text()
        old_table = self.fx.table_text()
        draft = self.fx.draft(rules=[self.rule(id='r_new', days=['sat'], start='10:00', end='11:00')])
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        r = self.fx.run('apply', {'config': draft, 'enabled': True, 'confirm': True,
                                  'fingerprint': rev['fingerprint']},
                        env={'PARENTAL_TEST_FAIL_VALIDATE': '1'})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'nft_validate')
        self.assertEqual(r['rollback'], 'restored')
        self.assertEqual(self.fx.people_path.read_text(), old_config)
        self.assertEqual(self.fx.table_text(), old_table)

    def test_failed_pause_restores_previous_runtime_and_table(self):
        self.fx.apply_draft(self.fx.draft(rules=[]))
        r = self.fx.run('pause', {'target': 'person:p_kids', 'minutes': 60, 'confirm': True},
                        env={'PARENTAL_TEST_FAIL_VALIDATE': '1'})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'nft_validate')
        self.assertNotIn('person:p_kids', self.fx.run('status')['model']['pauses'])
        self.assertNotIn('aa:bb:cc:dd:ee:01', self.fx.table_text())

    def test_recover_rebuilds_after_manual_deletion(self):
        self.fx.apply_draft()
        self.fx.nft_state.unlink()
        st = self.fx.run('status')
        self.assertTrue(st['enabled'])
        self.assertFalse(st['table']['exists'])
        r = self.fx.run('recover')
        self.assertTrue(r['ok'], r)
        self.assertTrue(r['table']['exists'])
        self.assertTrue(r['cron']['present'])

    def test_a_save_cut_short_by_power_loss_is_settled_at_the_next_start(self):
        module = self.fx.mod / 'parental.uc'
        source = module.read_text()
        self.assertTrue(self.fx.apply_draft()['ok'])
        old = self.fx.people_path.read_text()
        draft = self.fx.draft(name='Children')
        cuts = {
            'let error = null;\n\tif (current_generation() !== gen': 'old',
            "let result = model.enabled ? reconcile_model(model, { sync: 'always' }) : cleanup_disabled();": 'old',
            "if (!finish_tx('parental').ok) return { ok: false, error: 'recovery' };\n\tif (snap.id)": 'new',
        }
        for line, kept in cuts.items():
            with self.subTest(line=line):
                self.assertEqual(source.count(line), 1)
                rev = self.fx.run('review', {'config': draft, 'enabled': True})
                module.write_text(source.replace(line, 'exit(9);\n' + line))
                with self.assertRaisesRegex(AssertionError, 'rc=9'):
                    self.fx.run('apply', {'config': draft, 'enabled': True, 'confirm': True,
                                          'fingerprint': rev['fingerprint']})
                module.write_text(source)
                self.fx.nft_state.unlink(missing_ok=True)
                self.assertTrue(self.fx.run('status')['recovery'])
                started = self.fx.run('start')
                self.assertTrue(started['ok'], started)
                status = self.fx.run('status')
                self.assertFalse(status['recovery'])
                self.assertTrue(status['enabled'] and status['table']['exists'] and status['cron']['present'])
                self.assertEqual(self.fx.people_path.read_text() == old, kept == 'old')
                self.assertTrue(self.fx.apply_draft(self.fx.draft())['ok'], 'saving works again')
                self.assertEqual(self.fx.people_path.read_text(), old)

    def test_turning_unchanged_controls_back_on_survives_a_power_loss(self):
        module = self.fx.mod / 'parental.uc'
        source = module.read_text()
        self.assertTrue(self.fx.apply_draft()['ok'])
        for line, on in {
            "let result = model.enabled ? reconcile_model(model, { sync: 'always' }) : cleanup_disabled();": False,
            "if (!finish_tx('parental').ok) return { ok: false, error: 'recovery' };\n\tif (snap.id)": True,
        }.items():
            with self.subTest(on=on):
                (self.fx.root / 'fake-init.on').unlink()
                rev = self.fx.run('review', {'config': self.fx.draft(), 'enabled': True})
                module.write_text(source.replace(line, 'exit(9);\n' + line))
                with self.assertRaisesRegex(AssertionError, 'rc=9'):
                    self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True, 'confirm': True,
                                          'fingerprint': rev['fingerprint']})
                module.write_text(source)
                self.assertTrue(self.fx.run('start')['ok'])
                status = self.fx.run('status')
                self.assertFalse(status['recovery'])
                self.assertEqual((self.fx.root / 'fake-init.on').exists(), on)
                self.assertEqual(status['table']['exists'], on)
                self.assertTrue(self.fx.apply_draft()['ok'])

    def test_absent_config_is_safe_noop(self):
        st = self.fx.run('status')
        self.assertFalse(st['present'])
        self.assertFalse(st['enabled'])
        self.assertEqual(st['model']['people'], [])
        r = self.fx.run('disable', {'confirm': True})
        self.assertTrue(r['ok'])
        r = self.fx.run('stop')
        self.assertTrue(r['ok'])
        r = self.fx.run('recover')
        self.assertTrue(r['ok'])
        self.assertFalse(self.fx.people_path.exists())

    def test_init_and_helper_are_executable_and_stop_returns_status(self):
        helper = OVERLAY / 'usr/libexec/easywrt-parental'
        init = OVERLAY / 'etc/init.d/easywrt-parental'
        self.assertTrue(os.access(helper, os.X_OK))
        self.assertTrue(os.access(init, os.X_OK))
        text = init.read_text()
        self.assertIn('/usr/libexec/easywrt-parental stop', text)
        self.assertNotIn('procd_open_instance', text)
        res = self.fx.run_helper('stop')
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)

    def test_failed_stop_preserves_active_pause_runtime_and_cron(self):
        self.fx.apply_draft(self.fx.draft(rules=[]))
        r = self.pause()
        self.assertTrue(r['ok'], r)
        before = self.fx.people_path.read_text()
        res = self.fx.run_helper('stop', env={'PARENTAL_TEST_FAIL_DELETE': '1'})
        self.assertNotEqual(res.returncode, 0)
        self.assertEqual(self.fx.people_path.read_text(), before)
        self.assertIn('# easywrt-parental', self.fx.cron_text())
        self.assertIn('table inet easywrt_parental', self.fx.table_text())

    def test_removal_lock_blocks_parental_changes_until_released(self):
        self.fx.apply_draft(self.fx.draft(rules=[]))
        runtime = self.fx.root / 'tmp/easywrt-parental'
        runtime.mkdir(parents=True, exist_ok=True)
        runtime.chmod(0o700)
        lock = runtime / 'removal.lock'
        fd = os.open(lock, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            r = self.pause(minutes=30)
            self.assertFalse(r['ok'])
            self.assertEqual(r['error'], 'lock')
            r = self.fx.run('reconcile')
            self.assertFalse(r['ok'])
            self.assertEqual(r['error'], 'lock')
        finally:
            os.close(fd)
        r = self.pause(minutes=30)
        self.assertTrue(r['ok'], r)

    def test_runtime_remaining_time_does_not_increase_on_backward_clock_step(self):
        wall, mono = 2000000000, 1000
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text(str(mono))
        self.fx.write_module(fake_clock=True)
        self.fx.apply_draft(self.fx.draft(rules=[]))
        r = self.pause()
        self.assertTrue(r['ok'], r)
        env = {
            'PARENTAL_TEST_STEP_CLOCK_FILE': str(self.fx.root / 'clock-wall'),
            'PARENTAL_TEST_STEP_CLOCK_VALUE': str(wall - 3600),
        }
        r = self.fx.run('reconcile', env=env)
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        left = st['pauses']['person:p_kids'] - st['time']
        self.assertLessEqual(left, 3600)
        self.assertGreater(left, 3500)

    def test_runtime_remaining_time_falls_after_backward_clock_step(self):
        wall, mono = 2000000000, 1000
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text(str(mono))
        self.fx.write_module(fake_clock=True)
        self.fx.apply_draft(self.fx.draft(rules=[]))
        r = self.pause()
        self.assertTrue(r['ok'], r)
        (self.fx.root / 'clock-wall').write_text(str(wall - 3600))
        (self.fx.root / 'clock-mono').write_text(str(mono + 600))
        st = self.fx.run('status')
        left = st['pauses']['person:p_kids'] - st['time']
        self.assertLessEqual(left, 3000)
        self.assertGreater(left, 2900)

    def test_runtime_failure_branch_does_not_extend_pause_on_backward_clock(self):
        wall, mono = 2000000000, 1000
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text(str(mono))
        self.fx.write_module(fake_clock=True)
        self.fx.apply_draft(self.fx.draft(rules=[]))
        r = self.pause()
        self.assertTrue(r['ok'], r)
        env = {
            'PARENTAL_TEST_STEP_CLOCK_FILE': str(self.fx.root / 'clock-wall'),
            'PARENTAL_TEST_STEP_CLOCK_VALUE': str(wall - 3600),
            'PARENTAL_TEST_FAIL_APPLY': '1',
        }
        r = self.fx.run('reconcile', env=env)
        self.assertEqual(r['error'], 'nft_apply')
        st = self.fx.run('status')
        left = st['pauses']['person:p_kids'] - st['time']
        self.assertLessEqual(left, 3600)
        self.assertGreater(left, 3500)

    def _write_protected_fixture(self):
        sysdir = self.fx.root / 'sys/class/net/eth0'
        sysdir.mkdir(parents=True)
        (sysdir / 'address').write_text('aa:bb:cc:dd:ee:01\n')
        aps = self.fx.root / 'etc/easywrt-aps/102233445566'
        aps.mkdir(parents=True)
        (aps / 'enabled').write_text('1')

    def test_person_blocks_on_every_network_and_follows_a_new_network(self):
        draft = self.fx.draft(rules=[])
        draft['people'] = [{'id': 'alice', 'name': 'Alice', 'macs': ['02:00:00:00:00:aa']}]
        self.fx.apply_draft(draft)
        r = self.pause('person:alice')
        self.assertTrue(r['ok'], r)
        table = self.fx.table_text()
        for dev in ('br-lan', 'br-lan.20', 'br-lan.30'):
            self.assertIn(f'"{dev}" . 02:00:00:00:00:aa timeout', table)
        with open(self.fx.etc / 'config/network', 'a') as f:
            f.write("\nconfig interface 'iot'\n\toption device 'br-lan.40'\n")
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertIn('"br-lan.40" . 02:00:00:00:00:aa timeout', self.fx.table_text())

    def test_lockout_refuses_router_ap_and_reports_unknown_caller(self):
        self._write_protected_fixture()
        draft = self.fx.draft(rules=[])
        draft['people'] = [{'id': 'alice', 'name': 'Alice', 'macs': ['aa:bb:cc:dd:ee:01']}]
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertFalse(rev['ok'])
        self.assertEqual(rev['blockers'][0]['code'], 'protected_device')
        self.assertIn('aa:bb:cc:dd:ee:01', rev['blockers'][0]['message'])
        draft['people'] = []
        draft['rules'] = [self.rule(who='devices', network='kids', macs=['10:22:33:44:55:66'], always=True)]
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertFalse(rev['ok'])
        self.assertIn('10:22:33:44:55:66', rev['blockers'][0]['message'])
        draft['people'] = [{'id': 'alice', 'name': 'Alice', 'macs': ['02:00:00:00:00:aa']}]
        draft['rules'] = []
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        self.assertIn('caller_unknown', [n['code'] for n in rev['notices']])
        applied = self.fx.run('apply', {'config': draft, 'enabled': True,
                                        'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(applied['ok'], applied)
        self.assertIn('caller_unknown', [n['code'] for n in applied.get('notices', [])])

    def test_lockout_refuses_the_device_showing_the_page(self):
        arp = self.fx.root / 'proc/net/arp'
        arp.parent.mkdir(parents=True)
        arp.write_text(
            'IP address       HW type     Flags       HW address            Mask     Device\n'
            '192.168.1.50     0x1         0x2         02:00:00:00:00:aa     *        br-lan\n'
            '192.168.1.51     0x1         0x2         02:00:00:00:00:bb     *        br-lan\n')
        draft = self.fx.draft(rules=[])
        draft['people'] = [{'id': 'alice', 'name': 'Alice', 'macs': ['02:00:00:00:00:aa']}]
        for ip in ('192.168.1.50', '::ffff:192.168.1.50'):
            rev = self.fx.run('review', {'config': draft, 'enabled': True, 'caller_ip': ip})
            self.assertFalse(rev['ok'])
            self.assertEqual(rev['blockers'][0]['kind'], 'caller')
            self.assertEqual(rev['notices'], [])
        rev = self.fx.run('review', {'config': draft, 'enabled': True, 'caller_ip': '192.168.1.51'})
        self.assertTrue(rev['ok'], rev)
        self.assertEqual(rev['notices'], [])
        r = self.fx.run('apply', {'config': draft, 'enabled': True, 'confirm': True,
                                  'fingerprint': rev['fingerprint'], 'caller_ip': '192.168.1.51'})
        self.assertTrue(r['ok'], r)
        r = self.fx.run('pause', {'target': 'person:alice', 'minutes': 60, 'confirm': True, 'caller_ip': '192.168.1.50'})
        self.assertEqual(r['error'], 'protected_device')
        r = self.fx.run('pause', {'target': 'person:alice', 'minutes': 60, 'confirm': True, 'caller_ip': '192.168.1.51'})
        self.assertTrue(r['ok'], r)

    def test_person_on_two_networks_with_one_interface_is_added_once(self):
        with open(self.fx.etc / 'config/network', 'a') as f:
            f.write("\nconfig interface 'lan_alias'\n\toption device 'br-lan'\n")
        draft = self.fx.draft(rules=[])
        draft['people'] = [{'id': 'alice', 'name': 'Alice', 'macs': ['02:00:00:00:00:aa']}]
        self.fx.apply_draft(draft)
        r = self.pause('person:alice')
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.fx.table_text().count('"br-lan" . 02:00:00:00:00:aa timeout'), 1)

    def test_saved_protected_profile_warns_but_still_enforces(self):
        self._write_protected_fixture()
        normal = '02:00:00:00:00:aa'
        draft = self.fx.draft(rules=[])
        draft['people'] = [{'id': 'alice', 'name': 'Alice', 'macs': [normal]}]
        self.fx.apply_draft(draft)
        r = self.pause('person:alice')
        self.assertTrue(r['ok'], r)
        text = self.fx.people_path.read_text().replace(normal, 'aa:bb:cc:dd:ee:01')
        self.fx.people_path.write_text(text)
        state_path = self.fx.state_dir / 'model-state.json'
        state = json.loads(state_path.read_text())
        state['generation'] = hashlib.sha256(text.encode()).hexdigest()
        state_path.write_text(json.dumps(state))
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertIn('"br-lan.20" . aa:bb:cc:dd:ee:01 timeout', self.fx.table_text())
        st = self.fx.run('status')
        self.assertTrue(st['enabled'])
        self.assertIn('protected_device', [w['code'] for w in st['warnings']])
        self.assertIn('aa:bb:cc:dd:ee:01', st['warnings'][0]['message'])
        self.assertIn('Its restrictions still apply', st['warnings'][0]['message'])
        self.assertNotIn('Cannot block', st['warnings'][0]['message'])
        r = self.pause('person:alice')
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'protected_device')

    def test_several_saved_protected_profiles_can_be_cleaned_one_by_one(self):
        self._write_protected_fixture()
        one, two = 'aa:bb:cc:dd:ee:01', '10:22:33:44:55:66'
        draft = self.fx.draft(rules=[])
        draft['people'] = [
            {'id': 'alice', 'name': 'Alice', 'macs': ['02:00:00:00:00:aa', '02:00:00:00:00:01']},
            {'id': 'bob', 'name': 'Bob', 'macs': ['02:00:00:00:00:bb', '02:00:00:00:00:02']}]
        self.fx.apply_draft(draft)
        text = self.fx.people_path.read_text().replace('02:00:00:00:00:01', one).replace('02:00:00:00:00:02', two)
        self.fx.people_path.write_text(text)
        state_path = self.fx.state_dir / 'model-state.json'
        state = json.loads(state_path.read_text())
        state['generation'] = hashlib.sha256(text.encode()).hexdigest()
        state_path.write_text(json.dumps(state))
        draft['people'][0]['macs'] = ['02:00:00:00:00:aa']
        draft['people'][1]['macs'] = ['02:00:00:00:00:bb', two]
        self.fx.apply_draft(draft)
        self.assertEqual([w['mac'] for w in self.fx.run('status')['warnings']], [two])
        draft['people'][0]['macs'] = ['02:00:00:00:00:aa', one]
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertEqual([b.get('mac') for b in rev['blockers']], [one])
        self.assertTrue(self.fx.run('disable', {'confirm': True})['ok'])
        warning = self.fx.run('status')['warnings'][0]['message']
        self.assertNotIn('still apply', warning)
        draft['people'][0]['macs'] = ['02:00:00:00:00:aa']
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertEqual([b.get('mac') for b in rev['blockers']], [two])

class FakeAdGuardHandler(BaseHTTPRequestHandler):
    def _auth(self):
        expected = self.server.expected_auth
        if not expected or self.headers.get('Authorization', '') == expected:
            return True
        self._reply(401, {'message': 'unauthorized'})
        return False

    def _reply(self, code, payload=None):
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        if payload is not None:
            try:
                self.wfile.write(json.dumps(payload).encode())
            except BrokenPipeError:
                pass

    def do_GET(self):
        self.server.requests.append(('GET', self.path, None))
        if self.server.delay:
            time.sleep(self.server.delay)
        if not self._auth():
            return
        if self.path == '/control/status':
            return self._reply(200, {'protection_enabled': True})
        if self.path == '/control/clients':
            return self._reply(200, {'clients': copy.deepcopy(self.server.clients)})
        if self.path == '/control/blocked_services/all':
            if self.server.catalog is None:
                return self._reply(404, {})
            return self._reply(200, self.server.catalog)
        if self.path == '/control/filtering/status':
            if self.server.filtering_status == 'null':
                return self._reply(200, None)
            if isinstance(self.server.filtering_status, dict):
                return self._reply(200, copy.deepcopy(self.server.filtering_status))
            return self._reply(200, {'user_rules': copy.deepcopy(self.server.user_rules)})
        return self._reply(404, {})

    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = json.loads(self.rfile.read(n).decode()) if n else {}
        self.server.requests.append(('POST', self.path, body))
        if self.server.delay:
            time.sleep(self.server.delay)
        if not self._auth():
            return
        if self.path == '/control/clients/add':
            if body.get('name') in self.server.fail_names:
                return self._reply(500, {'message': 'failed'})
            ids = set(x.lower() for x in body.get('ids', []))
            for c in self.server.clients:
                if c['name'] == body.get('name') or ids & set(x.lower() for x in c.get('ids', [])):
                    return self._reply(400, {'message': 'already used'})
            self.server.clients.append(copy.deepcopy(body))
            return self._reply(200)
        if self.path == '/control/clients/update':
            name = body.get('name')
            if name in self.server.fail_names:
                return self._reply(500, {'message': 'failed'})
            data = body.get('data') or {}
            ids = set(x.lower() for x in data.get('ids', []))
            for i, c in enumerate(self.server.clients):
                if c['name'] != name and ids & set(x.lower() for x in c.get('ids', [])):
                    return self._reply(400, {'message': 'already used'})
            for i, c in enumerate(self.server.clients):
                if c['name'] == name:
                    self.server.clients[i] = copy.deepcopy(data)
                    return self._reply(200)
            return self._reply(400, {'message': 'not found'})
        if self.path == '/control/clients/delete':
            if body.get('name') in self.server.fail_names:
                return self._reply(500, {'message': 'failed'})
            before = len(self.server.clients)
            self.server.clients = [c for c in self.server.clients if c['name'] != body.get('name')]
            return self._reply(200 if len(self.server.clients) < before else 400, {})
        if self.path == '/control/filtering/set_rules':
            self.server.user_rules = copy.deepcopy(body.get('rules') or [])
            return self._reply(200)
        return self._reply(404, {})

    def log_message(self, *args):
        pass


class FakeAdGuardServer(HTTPServer):
    def __init__(self, password='secret'):
        super().__init__(('127.0.0.1', 0), FakeAdGuardHandler)
        token = base64.b64encode(f'admin:{password}'.encode()).decode()
        self.expected_auth = f'Basic {token}'
        self.clients = []
        self.catalog = {'blocked_services': [
            {'id': 'tiktok'}, {'id': 'instagram'}, {'id': 'discord'}, {'id': 'roblox'}]}
        self.user_rules = []
        self.filtering_status = 'normal'
        self.delay = 0
        self.requests = []
        self.fail_names = set()


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class ParentalDnsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.fx = Fixture(self._tmp.name, self.addCleanup)

    def write_leases(self, macs, base=10):
        lines = []
        for i, mac in enumerate(macs):
            lines.append(f'{int(time.time()) + 3600} {mac} 192.168.1.{base + i} * *')
        (self.fx.root / 'tmp/dhcp.leases').write_text('\n'.join(lines) + '\n')

    def write_neigh(self, lines):
        (self.fx.root / 'ip-neigh.txt').write_text('\n'.join(lines) + '\n')

    def write_addrs(self, lines):
        (self.fx.root / 'ip-addr.txt').write_text('\n'.join(lines) + '\n')

    def fake_adguard(self, password='secret'):
        srv = FakeAdGuardServer(password=password)
        t = threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
        t.start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        root = self.fx.root
        (root / 'usr/bin').mkdir(parents=True, exist_ok=True)
        (root / 'usr/bin/AdGuardHome').write_text('#!/bin/sh\n')
        (root / 'usr/bin/AdGuardHome').chmod(0o755)
        (root / 'etc/adguardhome').mkdir(parents=True, exist_ok=True)
        (root / 'etc/adguardhome/adguardhome.yaml').write_text(
            f'http:\n  address: 127.0.0.1:{srv.server_port}\n')
        (root / 'etc/easywrt-protection').mkdir(parents=True, exist_ok=True)
        (root / 'etc/easywrt-protection').chmod(0o700)
        (root / 'etc/easywrt-protection/access.json').write_text(json.dumps({
            'user': 'admin', 'password': password, 'host': '127.0.0.1', 'port': srv.server_port}))
        (root / 'etc/easywrt-protection/access.json').chmod(0o600)
        return srv

    def dns_draft(self, profiles, enabled=True):
        lists, rules = [], []
        for p in profiles:
            level = p.get('dns', '')
            if not level or level == 'off':
                continue
            lid = 'l_' + p['id']
            lists.append({'id': lid, 'name': level, 'builtin': level})
            rules.append({'id': p['id'], 'name': p.get('name', ''), 'who': 'devices',
                          'macs': p.get('macs', []), 'what': 'lists', 'lists': [lid],
                          'always': True, 'enabled': True})
        return {'schema': 2, 'enabled': enabled, 'people': [], 'lists': lists, 'rules': rules}

    def apply(self, draft):
        rev = self.fx.run('review', {'config': draft, 'enabled': draft['enabled']})
        self.assertTrue(rev['ok'], rev)
        r = self.fx.run('apply', {'config': draft, 'enabled': draft['enabled'],
                                  'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(r['ok'], r)
        return r

    def test_dns_validation_and_render(self):
        def model(level, who='devices'):
            r = {'id': 'r1', 'name': 'R', 'who': who, 'what': 'lists', 'lists': ['l1'],
                 'always': True, 'enabled': True}
            if who == 'devices':
                r['macs'] = ['02:00:00:00:00:01']
            if who == 'network':
                r['network'] = 'kids'
            return {'schema': 2, 'enabled': True, 'people': [], 'rules': [r],
                    'lists': [{'id': 'l1', 'name': 'DNS', 'builtin': level}]}
        nets = [{'name': 'kids', 'device': 'br-lan.20'}]
        for level in ('standard', 'kids', 'strict'):
            r = self.fx.run('validate', model(level), nets, None, True)
            self.assertTrue(r['ok'], (level, r))
            out = self.fx.run('render_config', r['config'])
            self.assertIn(f'\toption builtin "{level}"', out)
        r = self.fx.run('validate', model('ultra'), nets, None, True)
        self.assertFalse(r['ok'])
        self.assertIn('list_builtin', [b['code'] for b in r['blockers']])
        r = self.fx.run('validate', model('kids', 'network'), nets, None, True)
        self.assertFalse(r['ok'])
        self.assertIn('network_what', [b['code'] for b in r['blockers']])
        parsed = self.fx.run('parse_config', "config profile 'p1'\n\toption name 'Old'\n\toption network 'kids'\n")
        self.assertEqual(parsed['profiles'][0]['dns'], '')
        for raw, level in (('Kids', 'kids'), (' STRICT ', 'strict'), ('OFF', ''), ('off', ''), ('ultra', 'ultra')):
            text = f"config profile 'p1'\n\toption name 'P'\n\toption dns '{raw}'\n"
            self.assertEqual(self.fx.run('parse_config', text)['profiles'][0]['dns'], level)

    def test_sync_levels_preserves_foreign_and_cleanup(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01', '02:00:00:00:00:02',
                           '02:00:00:00:00:03', '02:00:00:00:00:04'])
        srv.clients = [{'name': 'My Laptop', 'ids': ['02:00:00:00:00:99'], 'filtering_enabled': False}]
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:02', '02:00:00:00:00:01'], 'dns': 'kids'},
            {'id': 'teen', 'name': 'Teen', 'network': '', 'scope': 'person',
             'macs': ['02:00:00:00:00:03'], 'dns': 'strict'},
            {'id': 'guest', 'name': 'Guest', 'network': 'guest', 'scope': 'devices',
             'macs': ['02:00:00:00:00:04'], 'dns': 'standard'},
            {'id': 'plain', 'name': 'Plain', 'network': 'lan', 'scope': 'devices',
             'macs': ['02:00:00:00:00:05'], 'dns': 'off'}
        ])
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['state'], 'ok')
        by = {c['name']: c for c in srv.clients}
        self.assertIn('My Laptop', by)
        self.assertEqual(by['My Laptop']['ids'], ['02:00:00:00:00:99'])
        kid = by['easywrt-parental:kid']
        self.assertEqual(kid['ids'], ['02:00:00:00:00:01', '02:00:00:00:00:02',
                                      '192.168.1.10', '192.168.1.11'])
        self.assertTrue(kid['filtering_enabled'] and kid['safebrowsing_enabled'])
        self.assertTrue(kid['parental_enabled'])
        self.assertTrue(kid['safe_search']['enabled'])
        self.assertEqual(kid['blocked_services'], [])
        teen = by['easywrt-parental:teen']
        self.assertEqual(teen['blocked_services'], ['tiktok', 'instagram', 'discord', 'roblox'])
        self.assertFalse(teen['use_global_blocked_services'])
        self.assertEqual(teen['ids'], ['02:00:00:00:00:03', '192.168.1.12'])
        guest = by['easywrt-parental:guest']
        self.assertTrue(guest['use_global_blocked_services'])
        self.assertTrue(kid['use_global_blocked_services'])
        self.assertTrue(guest['filtering_enabled'])
        self.assertFalse(guest['parental_enabled'])
        self.assertFalse(guest['safe_search']['enabled'])
        self.assertNotIn('easywrt-parental:plain', by)
        st = self.fx.run('status')
        self.assertTrue(st['dns']['applied'], st['dns'])
        self.assertEqual(st['dns']['state'], 'ok')
        # Remove DNS levels and disable: managed clients are deleted, foreign kept.
        r = self.fx.run('apply', {'config': self.dns_draft([], enabled=False), 'enabled': False,
                                  'confirm': True, 'fingerprint': self.fx.run('review', {
                                      'config': self.dns_draft([], enabled=False), 'enabled': False})['fingerprint']})
        self.assertTrue(r['ok'], r)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['state'], 'off')
        self.assertEqual([c['name'] for c in srv.clients], ['My Laptop'])
        st = self.fx.run('status')
        self.assertTrue(st['dns']['applied'], st['dns'])
        self.assertEqual(st['dns']['state'], 'off')

    def test_foreign_mac_conflict_is_reported_not_taken_over(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        srv.clients = [{'name': 'My Tablet', 'ids': ['02:00:00:00:00:01'], 'filtering_enabled': False}]
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['state'], 'failed')
        self.assertEqual(r['error'], 'conflict')
        self.assertEqual(r['conflicts'], [{'profile': 'kid', 'mac': '02:00:00:00:00:01', 'client': 'My Tablet'}])
        self.assertEqual([c['name'] for c in srv.clients], ['My Tablet'])
        st = self.fx.run('status')
        self.assertFalse(st['dns']['applied'])
        self.assertEqual(st['dns']['state'], 'failed')
        self.assertIn('02:00:00:00:00:01', st['dns']['message'])
        self.assertIn('My Tablet', st['dns']['message'])

    def test_auth_offline_slow_and_missing_catalog(self):
        self.write_leases(['02:00:00:00:00:01'])
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'strict'}])
        self.apply(draft)
        # Wrong saved password -> auth failure, save still succeeded.
        srv = self.fake_adguard()
        acc = self.fx.root / 'etc/easywrt-protection/access.json'
        data = json.loads(acc.read_text())
        data['password'] = 'wrong'
        acc.write_text(json.dumps(data))
        acc.chmod(0o600)
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'auth')
        self.assertIn('auth', self.fx.run('status')['dns']['message'])
        # Old AdGuard catalog 404 falls back to the curated strict list.
        srv.server_close()
        srv.shutdown()
        srv2 = self.fake_adguard()
        srv2.catalog = None
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        strict = [c for c in srv2.clients if c['name'] == 'easywrt-parental:kid'][0]
        self.assertEqual(len(strict['blocked_services']), 7)
        self.assertIn('tiktok', strict['blocked_services'])
        # Slow server times out without hanging; status says not applied.
        srv2.delay = 3
        start = time.monotonic()
        r = self.fx.run('dns_sync', {'io_timeout_sec': 1})
        self.assertLess(time.monotonic() - start, 5)
        self.assertFalse(r['ok'])
        self.assertIn(r['error'], ('response', 'offline'))
        srv2.delay = 0
        # Unreachable listener -> offline/response, never an exception.
        srv2.server_close()
        srv2.shutdown()
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertIn(r['error'], ('offline', 'response'))
        self.assertFalse(self.fx.run('status')['dns']['applied'])

    def test_missing_adguard_does_not_block_apply_and_reports_reason(self):
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        self.apply(draft)
        st = self.fx.run('status')
        self.assertEqual(st['dns']['state'], 'not_installed')
        self.assertFalse(st['dns']['applied'])
        self.assertIn('not installed', st['dns']['message'])
        # Disabling and cleanup still work when AdGuard is absent.
        rev = self.fx.run('review', {'config': self.dns_draft([], enabled=False), 'enabled': False})
        r = self.fx.run('apply', {'config': self.dns_draft([], enabled=False), 'enabled': False,
                                  'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(r['ok'], r)
        # Nothing was ever created, so there is nothing to warn about.
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.fx.run('status')['dns']['state'], 'off')
        self.assertIsNone(self.fx.run('status')['dns']['message'])
        self.assertTrue(self.fx.run('dns_cleanup', {})['ok'])

    def test_unreachable_adguard_leaves_nothing_to_clean_up(self):
        srv = self.fake_adguard()
        srv.shutdown()
        srv.server_close()
        self.apply(self.one_kid())
        self.assertFalse(self.fx.run('dns_sync', {})['ok'])
        self.assertFalse((self.fx.root / 'etc/easywrt-parental/dns-clients').exists())
        self.apply(self.dns_draft([], enabled=False))
        self.assertTrue(self.fx.run('dns_sync', {})['ok'])
        self.assertIsNone(self.fx.run('status')['dns']['message'])

    def test_block_lists_services_domains_and_foreign_untouched(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        srv.clients = [{'name': 'My Laptop', 'ids': ['02:00:00:00:00:99'],
                        'filtering_enabled': False, 'use_global_blocked_services': False,
                        'blocked_services': ['youtube']}]
        srv.user_rules = ["||keep.example^$client='My Laptop'"]
        draft = {
            'schema': 2, 'enabled': True, 'people': [],
            'lists': [
                {'id': 'l_social', 'name': 'Social', 'preset': 'social', 'apps': ['tiktok', 'instagram', 'discord', 'roblox']},
                {'id': 'l_apps', 'name': 'Apps', 'preset': 'manual', 'apps': ['roblox', 'not_in_catalog']},
                {'id': 'l_dom', 'name': 'Domains', 'preset': 'manual', 'domains': ['example.com', 'games.example.org']}
            ],
            'rules': [
                {'id': 'r1', 'name': 'Kid', 'who': 'devices',
                 'macs': ['02:00:00:00:00:01'], 'what': 'lists',
                 'lists': ['l_social', 'l_apps', 'l_dom'], 'always': True, 'enabled': True}
            ]
        }
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['My Laptop']['blocked_services'], ['youtube'])
        self.assertFalse(by['My Laptop']['use_global_blocked_services'])
        kid = by['easywrt-parental:r1']
        self.assertFalse(kid['use_global_blocked_services'])
        self.assertEqual(set(kid['blocked_services']), {'tiktok', 'instagram', 'discord', 'roblox'})
        self.assertNotIn('not_in_catalog', kid['blocked_services'])
        self.assertEqual(srv.user_rules, [
            "||keep.example^$client='My Laptop'",
            "||example.com^$client='easywrt-parental:r1'",
            "||games.example.org^$client='easywrt-parental:r1'"
        ])

    def test_preset_list_only_blocks_its_saved_apps(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        draft = {
            'schema': 2, 'enabled': True, 'people': [],
            'lists': [{'id': 'l_social', 'name': 'Social', 'preset': 'social', 'apps': ['tiktok']}],
            'rules': [{'id': 'r1', 'name': 'Kid', 'who': 'devices',
                       'macs': ['02:00:00:00:00:01'], 'what': 'lists',
                       'lists': ['l_social'], 'always': True, 'enabled': True}]
        }
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:r1']['blocked_services'], ['tiktok'])
        draft['lists'][0]['apps'] = []
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:r1']['blocked_services'], [])

    def test_user_exception_rule_is_not_treated_as_managed(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        exception = "@@||example.com^$client='easywrt-parental:kid'"
        srv.user_rules = [exception]
        self.apply(self.one_kid())
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertIn(exception, srv.user_rules)
        self.apply(self.dns_draft([], enabled=False))
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertIn(exception, srv.user_rules)

    def test_block_lists_cleanup_on_allow_and_remove(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        srv.user_rules = ["||keep.example^$client='My Laptop'"]
        now = time.gmtime()
        start_min = (now.tm_hour * 60 + now.tm_min - 60) % (24 * 60)
        end_min = (now.tm_hour * 60 + now.tm_min + 60) % (24 * 60)
        days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
        def sched_draft(allows=None, rules=True):
            return {
                'schema': 2, 'enabled': True, 'people': [],
                'lists': [
                    {'id': 'l_social', 'name': 'Social', 'preset': 'social'},
                    {'id': 'l_dom', 'name': 'Domains', 'preset': 'manual', 'domains': ['example.com']}
                ] if rules else [],
                'rules': [
                    {'id': 'r_sched', 'name': 'Scheduled', 'who': 'devices',
                     'macs': ['02:00:00:00:00:01'], 'what': 'lists',
                     'lists': ['l_social', 'l_dom'], 'always': False,
                     'days': days,
                     'start': f'{start_min // 60:02d}:{start_min % 60:02d}',
                     'end': f'{end_min // 60:02d}:{end_min % 60:02d}',
                     'enabled': True}
                ] if rules else [],
                'allows': allows or {}
            }
        self.apply(sched_draft())
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertIn('easywrt-parental:r_sched', by)
        self.assertIn("||example.com^$client='easywrt-parental:r_sched'", srv.user_rules)
        # Allowing the scheduled rule removes its client and domain rules.
        a = self.fx.run('allow', {'target': 'rule:r_sched', 'minutes': 60, 'confirm': True})
        self.assertTrue(a.get('ok'), a)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertNotIn('easywrt-parental:r_sched', [c['name'] for c in srv.clients])
        self.assertEqual(srv.user_rules, ["||keep.example^$client='My Laptop'"])
        # Resume brings it back; removing the rule/list cleans up again.
        a = self.fx.run('resume', {'target': 'rule:r_sched', 'confirm': True})
        self.assertTrue(a.get('ok'), a)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertIn('easywrt-parental:r_sched', [c['name'] for c in srv.clients])
        self.apply(sched_draft(rules=False))
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertNotIn('easywrt-parental:r_sched', [c['name'] for c in srv.clients])
        self.assertEqual(srv.user_rules, ["||keep.example^$client='My Laptop'"])
        # AdGuard down: sync reports failure and keeps the saved rule.
        srv.shutdown()
        srv.server_close()
        self.apply(sched_draft())
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertIn(r['error'], ('offline', 'response'))

    def one_kid(self):
        return self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])

    def dns_state(self, **change):
        path = self.fx.root / 'tmp/easywrt-parental/dns.json'
        data = json.loads(path.read_text())
        data.update(change)
        path.write_text(json.dumps(data))
        path.chmod(0o600)

    def dns_helper(self, body=''):
        helper = self.fx.root / 'usr/libexec/easywrt-parental'
        helper.parent.mkdir(parents=True, exist_ok=True)
        log = self.fx.root / 'dns-helper.log'
        helper.write_text(f'#!/bin/sh\necho "$@" >> "{log}"\n{body}\n')
        helper.chmod(0o755)
        return log

    def test_failed_cleanup_keeps_retrying_after_controls_are_off(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        self.apply(self.one_kid())
        self.assertTrue(self.fx.run('dns_sync', {})['ok'])
        access = self.fx.root / 'etc/easywrt-protection/access.json'
        saved = access.read_text()
        access.unlink()
        self.apply(self.dns_draft([], enabled=False))
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        st = self.fx.run('status')
        self.assertIn('could not be removed', st['dns']['message'])
        self.assertTrue(st['cron']['present'])
        self.assertFalse(self.fx.run('dns_cleanup', {})['ok'])
        (self.fx.root / 'etc/easywrt-parental/dns-removed').unlink()
        access.write_text(saved)
        access.chmod(0o600)
        self.assertTrue(self.fx.run('reconcile')['ok'])
        self.assertTrue(self.fx.run('status')['cron']['present'])
        self.assertTrue(self.fx.run('dns_sync', {})['ok'])
        self.assertEqual(srv.clients, [])
        self.assertTrue(self.fx.run('reconcile')['ok'])
        self.assertFalse(self.fx.run('status')['cron']['present'])

    def test_old_result_is_not_reported_as_applied(self):
        self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        self.apply(self.one_kid())
        self.assertTrue(self.fx.run('dns_sync', {})['ok'])
        self.assertTrue(self.fx.run('status')['dns']['applied'])
        self.dns_state(last_attempt=int(time.time()) - 600)
        dns = self.fx.run('status')['dns']
        self.assertFalse(dns['applied'])
        self.assertEqual(dns['state'], 'stale')

    def test_refused_login_is_not_retried_every_minute(self):
        self.fake_adguard()
        self.apply(self.one_kid())
        access = self.fx.root / 'etc/easywrt-protection/access.json'
        access.write_text(access.read_text().replace('secret', 'wrong'))
        self.assertEqual(self.fx.run('dns_sync', {})['error'], 'auth')
        log = self.dns_helper()
        self.fx.run('reconcile')
        time.sleep(0.4)
        self.dns_state(state='layout', error='layout', cleanup_error='auth')
        self.fx.run('reconcile')
        time.sleep(0.4)
        self.assertFalse(log.exists())
        self.dns_state(last_attempt=int(time.time()) - 1000)
        self.fx.run('reconcile')
        for _ in range(50):
            if log.exists():
                break
            time.sleep(0.05)
        self.assertTrue(log.exists())

    def test_background_sync_does_not_hold_the_save_lock(self):
        log = self.dns_helper('sleep 3')
        self.apply(self.one_kid())
        for _ in range(50):
            if log.exists():
                break
            time.sleep(0.05)
        self.assertTrue(log.exists())
        with open(self.fx.root / 'tmp/easywrt-parental/dns.lock', 'w'):
            pass
        fd = os.open(self.fx.root / 'tmp/easywrt-parental', os.O_RDONLY)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_first_schedule_starts_a_stopped_crond(self):
        cron, log, up = (self.fx.root / n for n in ('fake-cron', 'fake-cron.log', 'fake-cron.up'))
        cron.write_text('#!/bin/sh\n'
                        f'case "$1" in running) [ -e "{up}" ];; '
                        f'start) echo start >> "{log}"; : > "{up}";; esac\n')
        cron.chmod(0o755)
        self.apply(self.one_kid())
        self.fx.run('reconcile')
        self.assertEqual(log.read_text().split(), ['start'])

    def test_live_neighbour_beats_an_old_lease_for_the_same_address(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        self.write_neigh(['192.168.1.10 dev br-lan.30 lladdr 02:00:00:00:00:02 REACHABLE'])
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'macs': ['02:00:00:00:00:01'], 'dns': 'kids'},
            {'id': 'teen', 'name': 'Teen', 'macs': ['02:00:00:00:00:02'], 'dns': 'standard'}])
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c['ids'] for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid'], ['02:00:00:00:00:01'])
        self.assertEqual(by['easywrt-parental:teen'], ['02:00:00:00:00:02', '192.168.1.10'])

    def test_apply_spawns_background_sync_and_reconcile_retries_limited(self):
        helper = self.fx.root / 'usr/libexec/easywrt-parental'
        helper.parent.mkdir(parents=True, exist_ok=True)
        log = self.fx.root / 'dns-helper.log'
        helper.write_text(f'#!/bin/sh\necho "$@" >> "{log}"\nsleep 8\n')
        helper.chmod(0o755)
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        start = time.monotonic()
        self.apply(draft)
        self.assertLess(time.monotonic() - start, 7)
        for _ in range(50):
            if log.exists() and 'dns-sync' in log.read_text():
                break
            time.sleep(0.05)
        self.assertIn('dns-sync', log.read_text())
        # Reconcile runs the sync worker every minute while DNS filtering is
        # wanted so address changes apply without editing a profile.
        state = self.fx.root / 'tmp/easywrt-parental/dns.json'
        state.parent.chmod(0o700)
        state.write_text(json.dumps({'schema': 1, 'state': 'ok', 'wanted': True,
            'synced': True, 'generation': hashlib.sha256(self.fx.people_path.read_bytes()).hexdigest(),
            'last_attempt': int(time.time()), 'updated': int(time.time())}))
        state.chmod(0o600)
        log.write_text('')
        self.fx.run('reconcile')
        for _ in range(50):
            if log.exists() and 'dns-sync' in log.read_text():
                break
            time.sleep(0.05)
        self.assertIn('dns-sync', log.read_text())
        log.write_text('')
        self.fx.run('recover')
        for _ in range(50):
            if log.exists() and 'dns-sync' in log.read_text():
                break
            time.sleep(0.05)
        self.assertIn('dns-sync', log.read_text())


    def test_addresses_follow_leases_neigh_changes_and_swaps(self):
        srv = self.fake_adguard()
        self.write_addrs(['inet 192.168.1.1/24 dev br-lan'])
        self.write_leases(['02:00:00:00:00:01', '02:00:00:00:00:02'])
        kid = {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
               'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}
        teen = {'id': 'teen', 'name': 'Teen', 'network': '', 'scope': 'person',
                'macs': ['02:00:00:00:00:02'], 'dns': 'standard'}
        self.apply(self.dns_draft([kid, teen]))
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:01', '192.168.1.10'])
        self.assertEqual(by['easywrt-parental:teen']['ids'],
                         ['02:00:00:00:00:02', '192.168.1.11'])

        # AdGuard may return client ids in a different order than sent; an
        # unchanged client must not be rewritten on the next sync.
        for c in srv.clients:
            c['ids'] = list(reversed(c['ids']))
        srv.requests.clear()
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual([m for m, _, _ in srv.requests if m != 'GET'], [])
        self.assertEqual({c['name']: sorted(c['ids']) for c in srv.clients},
                         {'easywrt-parental:kid': ['02:00:00:00:00:01', '192.168.1.10'],
                          'easywrt-parental:teen': ['02:00:00:00:00:02', '192.168.1.11']})

        # Address changes without editing any profile.
        self.write_leases(['02:00:00:00:00:01', '02:00:00:00:00:02'], base=20)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:01', '192.168.1.20'])
        self.assertEqual(by['easywrt-parental:teen']['ids'],
                         ['02:00:00:00:00:02', '192.168.1.21'])

        # Device moves to another network: neighbour entry wins and the old
        # address is dropped; the router's own address is never added.
        self.write_leases(['02:00:00:00:00:01', '02:00:00:00:00:02'])
        (self.fx.root / 'tmp/dhcp.leases').write_text(
            f'{int(time.time()) + 3600} 02:00:00:00:00:01 192.168.1.1 * *\n')
        self.write_neigh([
            '192.168.30.7 dev br-lan.30 lladdr 02:00:00:00:00:01 REACHABLE',
            '192.168.30.8 dev br-lan.30 lladdr 02:00:00:00:00:02 STALE',
        ])
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:01', '192.168.30.7'])
        self.assertEqual(by['easywrt-parental:teen']['ids'],
                         ['02:00:00:00:00:02', '192.168.30.8'])

        # Swap the MACs between two profiles in one save.
        kid['macs'], teen['macs'] = teen['macs'], kid['macs']
        self.apply(self.dns_draft([kid, teen]))
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['error'] if 'error' in r else None, None)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:02', '192.168.30.8'])
        self.assertEqual(by['easywrt-parental:teen']['ids'],
                         ['02:00:00:00:00:01', '192.168.30.7'])

        # A release that fails half way through a swap heals on the next sync.
        kid['macs'], teen['macs'] = teen['macs'], kid['macs']
        self.apply(self.dns_draft([kid, teen]))
        srv.fail_names = {'easywrt-parental:teen'}
        self.assertFalse(self.fx.run('dns_sync', {})['ok'])
        srv.fail_names = set()
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:01', '192.168.30.7'])
        self.assertEqual(by['easywrt-parental:teen']['ids'],
                         ['02:00:00:00:00:02', '192.168.30.8'])
        kid['macs'], teen['macs'] = teen['macs'], kid['macs']
        self.apply(self.dns_draft([kid, teen]))

        # A new address on another network is picked up by the next sync.
        self.write_neigh([
            '192.168.20.9 dev br-lan.20 lladdr 02:00:00:00:00:02 REACHABLE',
        ])
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:02', '192.168.20.9'])

    def test_overlapping_dns_rules_put_each_mac_in_one_client_with_union(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01', '02:00:00:00:00:02'])
        draft = {
            'schema': 2, 'enabled': True,
            'people': [{'id': 'p_kid', 'name': 'Kid', 'macs': ['02:00:00:00:00:01']}],
            'lists': [
                {'id': 'l_kids', 'name': 'Kids', 'builtin': 'kids'},
                {'id': 'l_social', 'name': 'Social', 'preset': 'social', 'apps': ['tiktok']},
            ],
            'rules': [
                {'id': 'r_person', 'name': 'Person', 'who': 'person', 'person': 'p_kid',
                 'what': 'lists', 'lists': ['l_kids'], 'always': True, 'enabled': True},
                {'id': 'r_devices', 'name': 'Devices', 'who': 'devices',
                 'macs': ['02:00:00:00:00:01', '02:00:00:00:00:02'],
                 'what': 'lists', 'lists': ['l_social'], 'always': True, 'enabled': True},
            ],
            'pauses': {}, 'allows': {}, 'pause_set': {}, 'pause_boot': {}, 'pause_uptime': {},
        }
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        clients = [c for c in srv.clients if c['name'].startswith('easywrt-parental:')]
        self.assertEqual(len(clients), 2)
        mac_counts = {}
        for c in clients:
            for mid in c['ids']:
                if mid.startswith('02:00:00:00:00:'):
                    mac_counts[mid] = mac_counts.get(mid, 0) + 1
        self.assertEqual(mac_counts, {'02:00:00:00:00:01': 1, '02:00:00:00:00:02': 1})
        by_mac = {}
        for c in clients:
            for mid in c['ids']:
                if mid.startswith('02:00:00:00:00:'):
                    by_mac[mid] = c
        self.assertIn('tiktok', by_mac['02:00:00:00:00:01']['blocked_services'])
        self.assertIn('tiktok', by_mac['02:00:00:00:00:02']['blocked_services'])
        self.assertTrue(by_mac['02:00:00:00:00:01']['parental_enabled'])
        self.assertFalse(by_mac['02:00:00:00:00:02']['parental_enabled'])

    def test_one_failed_client_does_not_stop_the_others(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01', '02:00:00:00:00:02'])
        srv.fail_names = {'easywrt-parental:bad'}
        draft = self.dns_draft([
            {'id': 'bad', 'name': 'Bad', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'strict'},
            {'id': 'good', 'name': 'Good', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:02'], 'dns': 'kids'},
        ])
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'rejected')
        self.assertEqual([f['name'] for f in r['failures']], ['easywrt-parental:bad'])
        names = [c['name'] for c in srv.clients]
        self.assertIn('easywrt-parental:good', names)
        self.assertNotIn('easywrt-parental:bad', names)

    def test_waiting_without_address_then_applies_when_address_appears(self):
        srv = self.fake_adguard()
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['state'], 'waiting')
        self.assertEqual(r['error'], 'waiting')
        self.assertTrue(r['waiting'])
        self.assertEqual([c['name'] for c in srv.clients], ['easywrt-parental:kid'])
        self.assertEqual(srv.clients[0]['ids'], ['02:00:00:00:00:01'])
        st = self.fx.run('status')
        self.assertFalse(st['dns']['applied'])
        self.assertEqual(st['dns']['state'], 'waiting')
        self.assertIn('Waiting', st['dns']['message'])
        self.write_leases(['02:00:00:00:00:01'])
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['state'], 'ok')
        self.assertIn('192.168.1.10', srv.clients[0]['ids'])
        self.assertTrue(self.fx.run('status')['dns']['applied'])

    def test_layout_behind_dnsmasq_refuses_sync_and_cleans_up(self):
        srv = self.fake_adguard()
        yaml = self.fx.root / 'etc/adguardhome/adguardhome.yaml'
        yaml.write_text(yaml.read_text() + 'dns:\n  port: 3053\n')
        dhcp = self.fx.root / 'etc/config/dhcp'
        dhcp.write_text("config dnsmasq 'main'\n\toption port '5353'\n"
                        "\tlist server '127.0.0.1#3053'\n")
        self.write_leases(['02:00:00:00:00:01'])
        srv.clients = [
            {'name': 'easywrt-parental:stale', 'ids': ['02:00:00:00:00:77'],
             'filtering_enabled': True},
            {'name': 'My Laptop', 'ids': ['02:00:00:00:00:99'], 'filtering_enabled': False},
        ]
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        self.apply(draft)
        # AdGuard owns 53 directly (dnsmasq moved to 5353): layout is fine.
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertIn('easywrt-parental:kid', [c['name'] for c in srv.clients])

        # dnsmasq now owns 53 and forwards to AdGuard: refuse and remove managed.
        dhcp.write_text("config dnsmasq 'main'\n\toption port '53'\n"
                        "\tlist server '127.0.0.1#3053'\n")
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['state'], 'layout')
        self.assertEqual(r['error'], 'layout')
        self.assertEqual(r['layout'], 'behind_dnsmasq')
        self.assertIn('behind dnsmasq', r['message'])
        self.assertEqual([c['name'] for c in srv.clients], ['My Laptop'])
        st = self.fx.run('status')
        self.assertFalse(st['dns']['applied'])
        self.assertEqual(st['dns']['state'], 'layout')
        self.assertIn('cannot tell devices apart', st['dns']['message'])

    def test_layout_finds_every_form_of_the_adguard_address(self):
        self.fake_adguard()
        yaml = self.fx.root / 'etc/adguardhome/adguardhome.yaml'
        yaml.write_text(yaml.read_text() + 'dns:\n  port: 3053\n')
        self.write_leases(['02:00:00:00:00:01'])
        self.write_addrs(['2: br-lan inet 192.168.1.1/24 scope global br-lan'])
        self.apply(self.one_kid())
        dhcp = self.fx.root / 'etc/config/dhcp'
        for server, state in (('::1#3053', 'layout'), ('[::1]#3053', 'layout'),
                              ('192.168.1.1#3053', 'layout'), ('192.168.1.2#3053', 'ok'),
                              ('2606:4700::1111', 'ok'), ('::1#5353', 'ok')):
            with self.subTest(server=server):
                dhcp.write_text(f"config dnsmasq\n\tlist server '{server}'\n")
                self.assertEqual(self.fx.run('dns_sync', {})['state'], state)

    def test_removal_marker_blocks_workers_and_cleanup_waits_for_lock(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertIn('easywrt-parental:kid', [c['name'] for c in srv.clients])

        lock_path = self.fx.root / 'tmp/easywrt-parental/dns.lock'
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        lock_path.parent.chmod(0o700)
        held = open(lock_path, 'w')
        fcntl.flock(held, fcntl.LOCK_EX)
        timer = threading.Timer(1.2, lambda: (fcntl.flock(held, fcntl.LOCK_UN), held.close()))
        timer.start()
        self.addCleanup(lambda: held.close() if not held.closed else None)
        c = self.fx.run('dns_cleanup', {})
        timer.join()
        self.assertTrue(c['ok'], c)
        self.assertEqual([c['name'] for c in srv.clients], [])
        marker = self.fx.root / 'etc/easywrt-parental/dns-removed'
        self.assertTrue(marker.exists())

        # A queued sync worker must not recreate clients after removal.
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['state'], 'removed')
        self.assertEqual([c['name'] for c in srv.clients], [])

        # Applying again clears the removal marker and resumes syncing.
        draft['lists'][0]['builtin'] = 'strict'
        self.apply(draft)
        self.assertFalse(marker.exists())
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertIn('easywrt-parental:kid', [c['name'] for c in srv.clients])


    def test_cleanup_fails_when_filtering_status_is_incomplete(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        self.apply(self.one_kid())
        self.assertTrue(self.fx.run('dns_sync', {})['ok'])
        marker = self.fx.root / 'etc/easywrt-parental/dns-clients'
        self.assertTrue(marker.exists())
        for bad in ('null', {}, {'user_rules': None}):
            with self.subTest(bad=bad):
                srv.filtering_status = bad
                r = self.fx.run('dns_cleanup', {})
                self.assertFalse(r['ok'], r)
                self.assertTrue(marker.exists())
        srv.filtering_status = 'normal'
        r = self.fx.run('dns_cleanup', {})
        self.assertTrue(r['ok'], r)
        self.assertFalse(marker.exists())


if __name__ == '__main__':
    unittest.main()
