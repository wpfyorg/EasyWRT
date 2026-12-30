"""Host tests for parental controls validation, schedules, nft batches and recovery."""
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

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

    def write_module(self, crontab_install=None, nft_path=None):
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
            '/etc/config/network': str(self.etc / 'config/network'),
            '/etc/config/firewall': str(self.etc / 'config/firewall'),
            '/etc/easywrt-parental': str(self.etc / 'easywrt-parental'),
            '/tmp/easywrt-parental': str(self.root / 'tmp/easywrt-parental'),
            '/usr/libexec/easywrt-parental': str(self.root / 'usr/libexec/easywrt-parental'),
            '/etc/crontabs/root': str(self.crontab_target),
            '/var/lock/cortex-crontab.lock': str(self.root / 'var/lock/cortex-crontab.lock'),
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
else if (op == 'disable') r = p.disable(args[0]);
else if (op == 'recover') r = p.recover();
else if (op == 'reconcile') r = p.reconcile();
else if (op == 'start') r = p.start();
else if (op == 'stop') r = p.stop();
else if (op == 'validate') r = p.validate_config(args[0], args[1], args[2], args[3]);
else if (op == 'render_config') r = p.render_config(args[0]);
else if (op == 'parse_config') r = p.parse_config_text(args[0]);
else if (op == 'evaluate') r = p.evaluate(args[0], args[1], args[2]);
else if (op == 'memberships') r = p.device_memberships(args[0], args[1], args[2], args[3]);
else if (op == 'render_table') r = p.render_table(args[0]);
else if (op == 'build_batch') r = p.build_batch(args[0], args[1]);
else if (op == 'is_owned') r = p.is_owned_table(args[0]);
else if (op == 'window_active') r = p.window_active(args[0], args[1]);
else if (op == 'read_offload') r = p.read_offload();
else if (op == 'read_networks') r = p.read_networks();
else if (op == 'cron_line') r = p.cron_line();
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
            "config defaults\n\toption syn_flood '1'\n\toption flow_offloading '%s'\n\toption flow_offloading_hw '%s'\n" % (sw, hw))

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
    def state_dir(self):
        return self.etc / 'easywrt-parental'

    @property
    def runtime_path(self):
        return self.root / 'tmp/easywrt-parental/state.json'

    def draft(self, enabled=True, network='kids', windows=None, name='Kids Wi-Fi'):
        return {
            'enabled': enabled,
            'profiles': [{'id': network, 'name': name, 'network': network}],
            'windows': windows if windows is not None else [
                {'id': 'school', 'profile': network, 'days': ['mon', 'tue'],
                 'start': '22:00', 'end': '07:00', 'enabled': True}
            ]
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
class ParentalPureTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fx = Fixture(tmp.name, self.addCleanup)

    def test_validation_and_roundtrip(self):
        draft = self.fx.draft()
        val = self.fx.run('validate', draft, NETWORKS, OFF, True)
        self.assertTrue(val['ok'], val)
        self.assertEqual(val['config']['windows'][0]['start'], '22:00')
        text = self.fx.run('render_config', val['config'])
        self.assertIn('config policy \'main\'', text)
        self.assertIn('option enabled \'1\'', text)
        parsed = self.fx.run('parse_config', text)
        self.assertTrue(parsed['enabled'])
        self.assertEqual(parsed['profiles'][0]['network'], 'kids')
        self.assertEqual(parsed['windows'][0]['days'], ['mon', 'tue'])

    def test_rejects_bad_windows_networks_and_device_scope(self):
        bad = self.fx.draft(windows=[{'profile': 'kids', 'days': ['mon'], 'start': '22:00', 'end': '22:00'}])
        r = self.fx.run('validate', bad, NETWORKS, OFF, True)
        self.assertIn('equal_endpoints', [b['code'] for b in r['blockers']])
        bad = self.fx.draft(windows=[{'profile': 'kids', 'days': [], 'start': '22:00', 'end': '07:00'}])
        self.assertIn('window_days', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft(windows=[{'profile': 'kids', 'days': ['mon'], 'start': '25:00', 'end': '07:00'}])
        self.assertIn('window_time', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft(network='nope')
        self.assertIn('unknown_network', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft()
        bad['profiles'][0]['macs'] = ['02:00:00:00:00:21']
        self.assertIn('scope', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft()
        bad['profiles'].append({'id': 'kids2', 'name': 'Other', 'network': 'kids'})
        self.assertIn('duplicate_network', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft(windows=[{'id': 'w%d' % i, 'profile': 'kids', 'days': ['mon'],
                                       'start': '22:00', 'end': '07:00'} for i in range(9)])
        self.assertIn('too_many_windows', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])

    def test_rejects_offload_only_when_enabled(self):
        off = {'software': True, 'hardware': False, 'active': True}
        r = self.fx.run('validate', self.fx.draft(), NETWORKS, off, True)
        self.assertIn('offload', [b['code'] for b in r['blockers']])
        r = self.fx.run('validate', self.fx.draft(enabled=False), NETWORKS, off, False)
        self.assertTrue(r['ok'], r)

    def test_window_evaluation_overnight_and_weekday(self):
        w = {'profile': 'kids', 'days': ['mon', 'tue'], 'start': '22:00', 'end': '07:00', 'enabled': True}
        # 2026-01-05 is Monday. 22:30 UTC = 1767652200
        mon2230 = 1767652200
        self.assertTrue(self.fx.run('window_active', w, mon2230))
        self.assertFalse(self.fx.run('window_active', w, mon2230 - 31 * 60))  # 21:59 Monday
        self.assertTrue(self.fx.run('window_active', w, mon2230 + 8 * 3600))  # Tue 06:30
        self.assertFalse(self.fx.run('window_active', w, mon2230 + 8 * 3600 + 1800))  # Tue 07:00
        self.assertFalse(self.fx.run('window_active', w, mon2230 + 48 * 3600))  # Wed 22:30
        # Sunday 22:00 start carries into Monday morning.
        sun2200 = mon2230 - 24 * 3600
        w2 = {'profile': 'kids', 'days': ['sun'], 'start': '22:00', 'end': '07:00', 'enabled': True}
        self.assertTrue(self.fx.run('window_active', w2, sun2200))
        self.assertTrue(self.fx.run('window_active', w2, sun2200 + 8 * 3600))
        self.assertFalse(self.fx.run('window_active', w2, sun2200 + 9 * 3600))

    def test_precedence_and_membership_timeouts(self):
        cfg = {'enabled': True,
               'profiles': [{'id': 'kids', 'name': 'Kids', 'network': 'kids'}],
               'windows': [{'id': 's', 'profile': 'kids', 'days': ['mon'], 'start': '22:00', 'end': '07:00', 'enabled': True}]}
        now = 1767652200
        states = self.fx.run('evaluate', cfg, now, {'kids': now + 600})
        self.assertEqual(states[0]['reasons'], ['manual', 'schedule'])
        m = self.fx.run('memberships', cfg, NETWORKS, now, {'kids': now + 30})
        self.assertEqual(m[0]['device'], 'br-lan.20')
        self.assertEqual(m[0]['timeout'], 180)  # schedule keeps the membership refreshed
        m = self.fx.run('memberships', cfg, NETWORKS, now, {'kids': now + 600})
        self.assertEqual(m[0]['timeout'], 180)
        m = self.fx.run('memberships', cfg, NETWORKS, now, {'kids': now - 1})
        self.assertEqual(m[0]['timeout'], 180)  # schedule still active
        manual_only = {'enabled': True, 'profiles': cfg['profiles'], 'windows': []}
        m = self.fx.run('memberships', manual_only, NETWORKS, now, {'kids': now + 30})
        self.assertEqual(m[0]['timeout'], 30)
        m = self.fx.run('memberships', manual_only, NETWORKS, now, {'kids': now + 600})
        self.assertEqual(m[0]['timeout'], 180)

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


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class ParentalRuntimeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fx = Fixture(tmp.name, self.addCleanup)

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
        self.assertEqual(stat.S_IMODE(self.fx.config_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.fx.state_dir.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((self.fx.state_dir / 'state.json').stat().st_mode), 0o600)
        self.assertIn('start', (self.fx.root / 'fake-init.log').read_text().splitlines())
        self.assertFalse((self.fx.root / 'fake-init.start-locked').exists())
        self.assertIn('table inet easywrt_parental', self.fx.table_text())
        self.assertIn('# easywrt-parental', self.fx.cron_text())
        st = self.fx.run('status')
        self.assertTrue(st['enabled'])
        self.assertEqual(st['config']['profiles'][0]['id'], 'kids')

    def test_device_groups_are_scoped_and_never_escalate_to_a_whole_network(self):
        draft = self.fx.draft(windows=[])
        profile = draft['profiles'][0]
        profile.update(scope='devices', macs=['02:00:00:00:00:AB', '02:00:00:00:00:cd'])
        self.fx.apply_draft(draft)
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        table = self.fx.table_text()
        self.assertIn('"br-lan.20" . 02:00:00:00:00:ab timeout', table)
        self.assertNotIn('"br-lan.20" timeout', table)
        self.assertIn('ether saddr @client_macs counter drop', table)
        for bad in ([], ['ff:00:00:00:00:00'], ['00:00:00:00:00:00'], ['malformed'],
                    ['02:00:00:00:00:cd', '02:00:00:00:00:CD']):
            profile['macs'] = bad
            self.assertFalse(self.fx.run('review', {'config': draft, 'enabled': True})['ok'])

    def test_external_change_and_foreign_rule_are_never_overwritten(self):
        self.fx.apply_draft()
        self.assertTrue((self.fx.root / 'fake-init.on').exists())
        extra = self.fx.table_text().replace('counter drop', 'counter accept', 1)
        self.fx.nft_state.write_text(extra)
        self.assertFalse(self.fx.run('reconcile')['ok'])
        self.assertEqual(self.fx.table_text(), extra)
        self.fx.config_path.write_text('# Changed outside EasyWRT\n')
        self.assertFalse(self.fx.run('review', {'config': self.fx.draft(), 'enabled': True})['ok'])
        self.assertFalse(self.fx.run('disable', {'confirm': True})['ok'])
        self.assertFalse(self.fx.run('recover')['ok'])
        self.assertEqual(self.fx.config_path.read_text(), '# Changed outside EasyWRT\n')

    def test_temporary_access_ends_on_pause(self):
        self.fx.apply_draft()
        args = {'profile': 'kids', 'minutes': 15, 'confirm': True}
        allowed = self.fx.run('resume', args)
        self.assertIn('kids', allowed['allows'])
        self.assertFalse(allowed['still_paused'])
        paused = self.fx.run('pause', args)
        self.assertNotIn('kids', paused['allows'])
        self.assertTrue(paused['still_paused'])

    def test_manual_pause_and_resume(self):
        self.fx.apply_draft(self.fx.draft(windows=[]))
        bad = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': False})
        self.assertEqual(bad['error'], 'confirm')
        bad = self.fx.run('pause', {'profile': 'kids', 'minutes': 0, 'confirm': True})
        self.assertEqual(bad['error'], 'minutes')
        bad = self.fx.run('pause', {'profile': 'missing', 'minutes': 60, 'confirm': True})
        self.assertEqual(bad['error'], 'not_found')
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertIn('kids', r['paused'])
        self.assertIn('"br-lan.20" timeout', self.fx.table_text())
        rt = json.loads(self.fx.runtime_path.read_text())
        self.assertIn('kids', rt['pauses'])
        self.assertEqual(stat.S_IMODE(self.fx.runtime_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.fx.runtime_path.parent.stat().st_mode), 0o700)
        r = self.fx.run('resume', {'profile': 'kids', 'confirm': False})
        self.assertEqual(r['error'], 'confirm')
        r = self.fx.run('resume', {'profile': 'kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['paused'], [])
        self.assertFalse(r['still_paused'])
        self.assertNotIn('"br-lan.20"', self.fx.table_text())
        self.assertIn('table inet easywrt_parental', self.fx.table_text())

    def test_disable_keeps_config_and_cleans_owned_state(self):
        self.fx.apply_draft()
        self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        bad = self.fx.run('disable', {'confirm': False})
        self.assertEqual(bad['error'], 'confirm')
        r = self.fx.run('disable', {'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertFalse(r['enabled'])
        self.assertIsNone(self.fx.table_text())
        self.assertNotIn('# easywrt-parental', self.fx.cron_text())
        self.assertTrue(self.fx.config_path.exists())
        self.assertIn('option enabled \'0\'', self.fx.config_path.read_text())
        self.assertIn('config profile "kids"', self.fx.config_path.read_text())
        self.assertIn('config window "school"', self.fx.config_path.read_text())
        self.assertFalse(self.fx.runtime_path.exists())
        self.assertFalse((self.fx.root / 'fake-init.on').exists())

    def test_stop_quiesces_and_retains_config_and_fails_loudly(self):
        self.fx.apply_draft()
        r = self.fx.run('stop')
        self.assertTrue(r['ok'], r)
        self.assertIsNone(self.fx.table_text())
        self.assertNotIn('# easywrt-parental', self.fx.cron_text())
        self.assertTrue(self.fx.config_path.exists())
        # Failure path: cron write fails and nft delete fails.
        self.fx.apply_draft()
        self.fx.write_module(crontab_install=self.fx.fail_crontab)
        res = self.fx.run_helper('stop', env={'PARENTAL_TEST_FAIL_DELETE': '1'})
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        # Owned table is still there because deletion failed; config retained.
        self.assertIn('table inet easywrt_parental', self.fx.table_text())
        self.assertTrue(self.fx.config_path.exists())

    def test_inactive_reinstall_needs_a_new_review(self):
        self.fx.apply_draft()
        self.assertTrue(self.fx.run('stop')['ok'])
        (self.fx.root / 'fake-init.on').unlink()
        self.assertFalse(self.fx.run('status')['boot'])
        self.assertFalse(self.fx.run('recover')['ok'])
        self.assertFalse(self.fx.run('pause', {'profile': 'kids', 'minutes': 30, 'confirm': True})['ok'])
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
        self.assertFalse(self.fx.config_path.exists())
        # Create valid state, then turn on offload; reconcile must quiesce the owned table.
        self.fx.write_firewall(sw='0')
        self.fx.apply_draft()
        self.assertIsNotNone(self.fx.table_text())
        self.fx.write_firewall(hw='1')
        r = self.fx.run('reconcile')
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'offload')
        self.assertIsNone(self.fx.table_text())
        self.assertTrue(self.fx.config_path.exists())

    def test_reconcile_retries_when_a_network_device_is_missing(self):
        draft = {
            'enabled': True,
            'profiles': [
                {'id': 'kids', 'name': 'Kids', 'network': 'kids'},
                {'id': 'guest', 'name': 'Guest', 'network': 'guest'},
            ],
            'windows': []
        }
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
        r = self.fx.run('pause', {'profile': 'guest', 'minutes': 60, 'confirm': True})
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
        self.assertFalse(self.fx.config_path.exists())
        r = self.fx.run('stop')
        self.assertFalse(r['ok'])
        self.assertIn('collision', r['failures'])
        self.assertEqual(self.fx.table_text(), foreign)

    def test_invalid_batch_rolls_back_config_and_keeps_old_table(self):
        self.fx.apply_draft()
        old_config = self.fx.config_path.read_text()
        old_table = self.fx.table_text()
        # Pause first so the old table has a membership.
        self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        old_table = self.fx.table_text()
        draft = self.fx.draft(windows=[{'id': 'new', 'profile': 'kids', 'days': ['sat'],
                                        'start': '10:00', 'end': '11:00', 'enabled': True}])
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        r = self.fx.run('apply', {'config': draft, 'enabled': True, 'confirm': True,
                                  'fingerprint': rev['fingerprint']},
                        env={'PARENTAL_TEST_FAIL_VALIDATE': '1'})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'nft_validate')
        self.assertEqual(r['rollback'], 'restored')
        self.assertEqual(self.fx.config_path.read_text(), old_config)
        self.assertEqual(self.fx.table_text(), old_table)

    def test_failed_pause_restores_previous_runtime_and_table(self):
        self.fx.apply_draft(self.fx.draft(windows=[]))
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True},
                        env={'PARENTAL_TEST_FAIL_VALIDATE': '1'})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'nft_validate')
        rt = json.loads(self.fx.runtime_path.read_text())
        self.assertNotIn('kids', rt['pauses'])
        self.assertNotIn('"br-lan.20"', self.fx.table_text())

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

    def test_absent_config_is_safe_noop(self):
        st = self.fx.run('status')
        self.assertFalse(st['present'])
        self.assertFalse(st['enabled'])
        self.assertEqual(st['config']['profiles'], [])
        r = self.fx.run('disable', {'confirm': True})
        self.assertTrue(r['ok'])
        r = self.fx.run('stop')
        self.assertTrue(r['ok'])
        r = self.fx.run('recover')
        self.assertTrue(r['ok'])
        self.assertFalse(self.fx.config_path.exists())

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


if __name__ == '__main__':
    unittest.main()
