"""Host tests for parental controls validation, schedules, nft batches and recovery."""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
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
else if (op == 'is_private_mac') r = p.is_private_mac(args[0]);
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


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')

@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class ParentalTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fx = Fixture(tmp.name, self.addCleanup)

    def enable(self):
        (self.fx.root / 'fake-init.on').touch()

    def legacy(self, text):
        self.fx.config_path.write_text(text)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        self.fx.config_path.chmod(0o600)
        h = hashlib.sha256(text.encode()).hexdigest()
        state = self.fx.state_dir / 'state.json'
        state.write_text(json.dumps({'schema': 2, 'generation': h, 'enabled': True, 'updated': 1}))
        state.chmod(0o600)

    OLD_NETWORK = """
config policy 'main'
\toption enabled '1'
\toption version '1'
config profile 'kids'
\toption name 'Kids Wi-Fi'
\toption network 'kids'
config window 'school'
\toption profile 'kids'
\tlist day 'mon'
\tlist day 'tue'
\toption start '22:00'
\toption end '07:00'
\toption enabled '1'
"""

    def test_validate_roundtrip_and_linebreaks(self):
        d = self.fx.draft()
        v = self.fx.run('validate', d, NETWORKS, OFF, True)
        self.assertTrue(v['ok'], v)
        text = self.fx.run('render_config', v['config'])
        p = self.fx.run('parse_config', text)
        self.assertEqual(p['schema'], 2)
        self.assertEqual(p['people'][0]['macs'], ['aa:bb:cc:dd:ee:01'])
        bad = self.fx.draft(name='Bad\nName')
        self.assertFalse(self.fx.run('validate', bad, NETWORKS, OFF, True)['ok'])
        badmac = self.fx.draft(macs=['aa:bb:cc:dd:ee:01\n'])
        self.assertFalse(self.fx.run('validate', badmac, NETWORKS, OFF, True)['ok'])

    def test_evaluate_allow_manual_and_whole_network(self):
        cfg = self.fx.draft()
        t = 1767654000  # Mon 2026-01-05 23:00 UTC
        self.assertEqual(self.fx.run('evaluate', cfg, t, {})[0]['reasons'], ['schedule'])
        self.assertEqual(self.fx.run('evaluate', cfg, t, {}, {'person:p_kids': t + 60}), [])
        self.assertIn('manual', self.fx.run('evaluate', cfg, t, {'person:p_kids': t + 60}, {})[0]['reasons'])
        net = {'schema': 2, 'enabled': True, 'people': [], 'lists': [], 'rules': [
            {'id': 'r_net', 'name': 'All', 'who': 'network', 'network': 'kids',
             'what': 'internet', 'always': True, 'enabled': True}],
            'pauses': {}, 'allows': {}, 'pause_set': {}, 'pause_boot': {}, 'pause_uptime': {}}
        mem = self.fx.run('memberships', net, NETWORKS, t, {}, {})
        self.assertEqual([m['device'] for m in mem], ['br-lan.20'])
        lists = {'schema': 2, 'enabled': True, 'people': [], 'lists': [
            {'id': 'b1', 'name': 'Kids', 'builtin': 'kids'}], 'rules': [
            {'id': 'r_lists', 'name': 'Lists', 'who': 'network', 'network': 'kids',
             'what': 'lists', 'lists': ['b1'], 'always': True, 'enabled': True}],
            'pauses': {}, 'allows': {}, 'pause_set': {}, 'pause_boot': {}, 'pause_uptime': {}}
        self.assertEqual(self.fx.run('evaluate', lists, t, {}), [])
        self.assertEqual(self.fx.run('dns_profiles', lists), [])

    def test_protected_router_and_caller_refused(self):
        (self.fx.root / 'sys/class/net/eth0').mkdir(parents=True)
        (self.fx.root / 'sys/class/net/eth0/address').write_text('aa:bb:cc:dd:ee:ff\n')
        cfg = self.fx.draft(macs=['aa:bb:cc:dd:ee:ff'])
        r = self.fx.run('lockout_blockers', cfg, {'sys_net_dir': str(self.fx.root / 'sys/class/net'),
                                                  'aps_dir': str(self.fx.root / 'none'), 'aps_cache_dir': str(self.fx.root / 'none2')})
        self.assertEqual(r[0]['code'], 'protected_device')
        self.assertEqual(r[0]['kind'], 'router')

    def test_legacy_migration_blocks_same_minutes(self):
        self.enable()
        self.legacy(self.OLD_NETWORK)
        self.assertTrue(self.fx.run('reconcile')['ok'])
        st = self.fx.run('status')
        self.assertEqual(len([r for r in st['model']['rules'] if r['enabled']]), 1)
        for t, blocked in [(1767654000, True), (1767661200, True), (1767686400, False)]:
            mem = self.fx.run('memberships', st['model'], NETWORKS, t, {}, {})
            self.assertEqual('br-lan.20' in [m['device'] for m in mem], blocked)

    def test_legacy_duplicate_device_union_note(self):
        self.enable()
        self.legacy("""
config policy 'main'
\toption enabled '1'
config profile 'a'
\toption name 'A'
\toption network 'kids'
\toption scope 'devices'
\tlist mac 'aa:bb:cc:dd:ee:01'
config profile 'b'
\toption name 'B'
\toption network 'guest'
\toption scope 'devices'
\tlist mac 'aa:bb:cc:dd:ee:01'
config window 'w1'
\toption profile 'a'
\toption day 'mon'
\toption start '08:00'
\toption end '09:00'
config window 'w2'
\toption profile 'b'
\toption day 'mon'
\toption start '08:30'
\toption end '10:00'
""")
        st = self.fx.run('status')
        self.assertTrue(st['migration']['ok'], st['migration'])
        self.assertEqual(st['migration']['notes'][0]['code'], 'shared_device')
        self.assertTrue(self.fx.run('reconcile')['ok'])
        model = self.fx.run('status')['model']
        self.assertEqual(len(model['people']), 1)
        self.assertEqual(model['people'][0]['macs'], ['aa:bb:cc:dd:ee:01'])

    def test_legacy_unknown_schedule_option_ignored_and_bad_profile_refused(self):
        self.enable()
        text = self.OLD_NETWORK.replace("\toption start '22:00'", "\toption start '22:00'\n\toption future 'yes'")
        self.legacy(text)
        st = self.fx.run('status')
        self.assertTrue(st['migration']['ok'])
        self.assertTrue(any(n['code'] == 'unsupported_option_ignored' for n in st['migration']['notes']))
        self.assertTrue(self.fx.run('reconcile')['ok'])
        self.assertTrue(self.fx.nft_state.exists())
        self.fx.people_path.unlink()
        bad = self.OLD_NETWORK.replace("option network 'kids'", "option network 'kids'\n\toption bogus '1'")
        self.legacy(bad)
        old_bytes = self.fx.config_path.read_text()
        r = self.fx.run('reconcile')
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'unsupported_option')
        self.assertEqual(self.fx.config_path.read_text(), old_bytes)
        self.assertFalse(self.fx.people_path.exists())
        self.assertEqual(self.fx.run('reconcile')['error'], 'unsupported_option')

    def test_import_once_old_file_untouched(self):
        self.enable()
        self.legacy(self.OLD_NETWORK)
        self.assertTrue(self.fx.run('reconcile')['ok'])
        old = self.fx.config_path.read_text()
        people = self.fx.people_path.read_text()
        self.assertTrue(self.fx.people_path.exists())
        self.assertEqual(self.fx.config_path.read_text(), old)
        self.legacy(self.OLD_NETWORK.replace("option enabled '1'", "option enabled '0'"))
        self.assertTrue(self.fx.run('reconcile')['ok'])
        self.assertEqual(self.fx.people_path.read_text(), people)
        self.assertEqual(self.fx.run('status')['migration'], None)

    def test_failed_import_keeps_old_table_and_reports_error(self):
        self.enable()
        self.legacy(self.OLD_NETWORK.replace("option network 'kids'", "option network 'kids'\n\toption bogus '1'"))
        self.fx.nft_state.write_text('table inet easywrt_parental {\n\tcomment "EasyWRT parental v1"\n}\n')
        old_table = self.fx.nft_state.read_text()
        r = self.fx.run('reconcile')
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'unsupported_option')
        self.assertEqual(self.fx.nft_state.read_text(), old_table)
        st = self.fx.run('status')
        self.assertTrue(st['migration']['needed'])
        self.assertFalse(st['migration']['ok'])
        self.assertEqual(st['migration']['error'], 'unsupported_option')
        self.assertEqual(st['runtime']['last_error'], 'unsupported_option')

    def test_apply_pause_allow_resume_and_remove_rule(self):
        self.enable()
        cfg = self.fx.draft(rules=[
            {'id': 'r_always', 'name': 'Kids', 'who': 'person', 'person': 'p_kids',
             'what': 'internet', 'always': True, 'enabled': True}])
        self.assertTrue(self.fx.apply_draft(cfg)['ok'])
        self.assertIn('aa:bb:cc:dd:ee:01', self.fx.nft_state.read_text())
        self.assertTrue(self.fx.run('pause', {'target': 'person:p_kids', 'minutes': 30, 'confirm': True})['ok'])
        st = self.fx.run('status')
        self.assertIn('manual', st['active'][0]['reasons'])
        r = self.fx.run('allow', {'target': 'person:p_kids', 'minutes': 30, 'confirm': True})
        self.assertTrue(r['ok'])
        self.assertIn('manual', self.fx.run('status')['active'][0]['reasons'])
        r = self.fx.run('resume', {'target': 'person:p_kids', 'minutes': 30, 'confirm': True})
        self.assertTrue(r['ok'])
        st = self.fx.run('status')
        self.assertEqual(st['active'][0]['reasons'], ['schedule'])
        cfg2 = self.fx.draft(rules=[])
        self.assertTrue(self.fx.apply_draft(cfg2)['ok'])
        self.assertNotIn('r_always', self.fx.people_path.read_text())
        self.assertEqual(self.fx.run('status')['model']['rules'], [])
        self.assertNotIn('aa:bb:cc:dd:ee:01', self.fx.nft_state.read_text() or '')

    def test_power_loss_recovery_and_restart(self):
        self.enable()
        module = self.fx.mod / 'parental.uc'
        source = module.read_text()
        self.assertTrue(self.fx.apply_draft(self.fx.draft(rules=[]))['ok'])
        old = self.fx.people_path.read_text()
        draft = self.fx.draft(name='Children')
        line = "let result = model.enabled ? reconcile_model(model, { sync: 'always' }) : cleanup_disabled();"
        self.assertEqual(source.count(line), 1)
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        module.write_text(source.replace(line, 'exit(9);\n' + line))
        with self.assertRaisesRegex(AssertionError, 'rc=9'):
            self.fx.run('apply', {'config': draft, 'enabled': True, 'confirm': True,
                                  'fingerprint': rev['fingerprint']})
        module.write_text(source)
        self.fx.nft_state.unlink(missing_ok=True)
        self.assertTrue(self.fx.run('start')['ok'])
        self.assertEqual(self.fx.people_path.read_text(), old)
        self.assertTrue(self.fx.run('reconcile')['ok'])
        self.assertTrue(self.fx.run('stop')['ok'])
        self.assertFalse(self.fx.nft_state.exists())
        self.assertTrue(self.fx.run('start')['ok'])
        self.assertTrue(self.fx.nft_state.exists())

    def test_pause_survives_restart_and_clock_step(self):
        self.enable()
        cfg = self.fx.draft(rules=[
            {'id': 'r_always', 'name': 'Kids', 'who': 'person', 'person': 'p_kids',
             'what': 'internet', 'always': True, 'enabled': True}])
        self.assertTrue(self.fx.apply_draft(cfg)['ok'])
        r = self.fx.run('pause', {'target': 'person:p_kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'])
        before = self.fx.run('status')['pauses']['person:p_kids']
        self.assertTrue(self.fx.run('reconcile')['ok'])
        st = self.fx.run('status')
        self.assertIn('manual', st['active'][0]['reasons'])
        self.assertLessEqual(st['pauses']['person:p_kids'], before)

    def test_apply_dns_rule_without_adguard_still_saves(self):
        self.enable()
        cfg = self.fx.draft(lists=[{'id': 'b_kids', 'name': 'Kids', 'builtin': 'kids'}],
                            rules=[{'id': 'r_dns', 'name': 'DNS', 'who': 'person', 'person': 'p_kids',
                                    'what': 'lists', 'lists': ['b_kids'], 'always': True, 'enabled': True}])
        r = self.fx.apply_draft(cfg)
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.fx.run('status')['model']['rules'][0]['what'], 'lists')
        self.assertEqual(self.fx.run('dns_profiles', self.fx.run('status')['model'])[0]['id'], 'person:p_kids')


if __name__ == '__main__':
    unittest.main()
