"""Host tests for the Smart Queues ownership, review, apply and recovery RPC."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from tests.test_usteer_lifecycle import FAKE_CURSOR

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
SQM = OVERLAY / 'usr/share/ucode/cortex/sqm.uc'
OWNERSHIP = OVERLAY / 'usr/share/ucode/cortex/service_ownership.uc'
RPCD = OVERLAY / 'usr/share/rpcd/ucode/easywrt-sqm.uc'
ACL = OVERLAY / 'usr/share/rpcd/acl.d/easywrt-sqm.json'

BINS = [p / 'ucode' for p in sorted((ROOT / '.work').glob('ctest*'))
        if (p / 'ucode').is_file() and (p / 'fs.so').is_file()]
BIN = BINS[-1] if BINS else None


def rewrite(src, mapping):
    ordered = sorted(mapping.items(), key=lambda kv: -len(kv[0]))
    for i, (old, _) in enumerate(ordered):
        src = src.replace(old, f'__EWPATH_{i}__')
    for i, (_, new) in enumerate(ordered):
        src = src.replace(f'__EWPATH_{i}__', new)
    return src


class Fixture:
    def __init__(self, tmp):
        self.root = Path(tmp)
        self.etc = self.root / 'etc'
        self.config = self.etc / 'config'
        self.initd = self.etc / 'init.d'
        self.rcd = self.etc / 'rc.d'
        self.mod = self.root / 'mod'
        for d in (self.config, self.initd, self.rcd, self.mod / 'cortex', self.etc / 'easywrt'):
            d.mkdir(parents=True, exist_ok=True)
        self.sqm_config = self.config / 'sqm'
        self.network_config = self.config / 'network'
        self.firewall_config = self.config / 'firewall'
        self.sqm_init = self.initd / 'sqm'
        self.tc_state = self.root / 'tc-state'
        self.tc_log = self.root / 'tc.log'
        self.init_log = self.root / 'init.log'
        self.fail_tc = self.root / 'fail-tc'
        self.tc = self.root / 'bin/tc'
        self.tc.parent.mkdir(parents=True, exist_ok=True)
        self.write_scripts()
        self.write_network()
        self.write_modules()
        self.harness = self.root / 'harness.uc'
        self.harness.write_text("""'use strict';
import * as sqm from 'cortex.sqm';
const op = ARGV[0];
const args = [];
for (let i = 1; i < length(ARGV); i++) push(args, json(ARGV[i]));
let r;
if (op == 'status') r = sqm.status();
else if (op == 'review') r = sqm.review(args[0], args[1]);
else if (op == 'apply') r = sqm.apply(args[0], args[1]);
else if (op == 'disable') r = sqm.disable(args[0]);
else if (op == 'recover') r = sqm.recover(args[0]);
else { print('{"error":"op"}\\n'); exit(1); }
print(sprintf('%J\\n', r));
""")
        self.exe = BIN

    def write_scripts(self):
        self.sqm_init.write_text(f"""#!{sys.executable}
import sys
from pathlib import Path
root = Path({str(self.root)!r})
action = sys.argv[1] if len(sys.argv) > 1 else ''
with open({str(self.init_log)!r}, 'a') as f:
    f.write(action + '\\n')
if action == 'enable':
    Path({str(self.rcd)!r}, 'S95sqm').write_text('')
elif action == 'disable':
    p = Path({str(self.rcd)!r}, 'S95sqm')
    if p.exists(): p.unlink()
elif action == 'restart':
    cfg = Path({str(self.sqm_config)!r})
    text = cfg.read_text() if cfg.exists() else ''
    iface = ''
    enabled = ''
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("option interface '"):
            iface = line.split("'")[1]
        if line.startswith("option enabled '"):
            enabled = line.split("'")[1]
    state = root / 'tc-state'
    if enabled == '1' and iface:
        state.write_text('on ' + iface + ' ifb4' + iface)
    else:
        state.write_text('off')
sys.exit(0)
""")
        self.sqm_init.chmod(0o755)
        self.tc.write_text(f"""#!{sys.executable}
import sys
from pathlib import Path
args = sys.argv[1:]
root = Path({str(self.root)!r})
with open({str(self.tc_log)!r}, 'a') as f:
    f.write(' '.join(args) + '\\n')
state = (root / 'tc-state').read_text().strip().split() if (root / 'tc-state').exists() else []
if (root / 'fail-tc').exists():
    state = []
if 'qdisc' in args:
    dev = args[-1]
    if state and state[0] == 'on' and dev == state[1]:
        print('qdisc cake 8001: root refcnt 2 bandwidth 90Mbit besteffort')
        print('qdisc ingress ffff: parent ffff:fff1 ----------------')
        print('Sent 1234 bytes 10 pkt (dropped 0, overlimits 0 requeues 0)')
    elif state and state[0] == 'on' and dev == state[2]:
        print('qdisc cake 8002: root refcnt 2 bandwidth 18Mbit besteffort')
        print('Sent 100 bytes 1 pkt')
    else:
        print('qdisc noqueue 0: root refcnt 2')
elif 'filter' in args:
    dev = args[args.index('dev') + 1] if 'dev' in args else ''
    if state and state[0] == 'on' and dev == state[1]:
        print('filter protocol all pref 49152 u32 chain 0')
        print('\\taction order 1: mirred (Egress Redirect to device ' + state[2] + ') stolen')
""")
        self.tc.chmod(0o755)

    def write_network(self, extra=''):
        self.network_config.write_text(
            "config interface 'wan'\n\toption proto 'dhcp'\n\toption device 'eth0'\n\n"
            "config interface 'wan2'\n\toption proto 'pppoe'\n\toption device 'eth1'\n"
            + extra)
        self.firewall_config.write_text(
            "config defaults\n\toption flow_offloading '0'\n\toption flow_offloading_hw '0'\n"
            "config zone\n\toption name 'wan'\n\tlist network 'wan'\n\tlist network 'wan2'\n\tlist network 'wan3'\n")

    def ownership_paths(self):
        return {
            '/etc/easywrt/service-ownership.json': str(self.etc / 'easywrt/service-ownership.json'),
            '/etc/easywrt/backups': str(self.etc / 'easywrt/backups'),
            '/etc/easywrt/transactions': str(self.etc / 'easywrt/transactions'),
            '/etc/config/': str(self.config) + '/',
            '/etc/adguardhome/': str(self.etc / 'adguardhome') + '/',
            '/etc/easywrt-protection': str(self.etc / 'easywrt-protection'),
            '/etc/init.d/adguardhome': str(self.etc / 'init.d/adguardhome'),
            '/usr/bin/AdGuardHome': str(self.root / 'usr/bin/AdGuardHome'),
            '/etc/init.d/usteer': str(self.etc / 'init.d/usteer'),
            '/usr/sbin/usteer': str(self.root / 'usr/sbin/usteer'),
        }

    def write_modules(self):
        own = rewrite(OWNERSHIP.read_text(), self.ownership_paths())
        (self.mod / 'cortex/service_ownership.uc').write_text(own)
        tx_dir = str(self.etc / 'easywrt/transactions')
        cursor_src = FAKE_CURSOR.replace(
            'function cursor(dir) {',
            'function cursor(dir, savedir) {\n'
            f'\tif (dir == {json.dumps(tx_dir)}) {{\n'
            "\t\tlet st = savedir ? require('fs').lstat(savedir) : null;\n"
            "\t\tif (!savedir || substr(savedir, 0, length(dir) + 1) != dir + '/' || !st ||\n"
            "\t\t    st.type != 'directory' || (st.mode & 0o077)) die('private savedir required');\n"
            '\t}\n')
        mapping = {
            "import { cursor } from 'uci';": cursor_src,
            "const CONFIG_DIR = '/etc/config';": f"const CONFIG_DIR = {str(self.config)!r};",
            "const RPCD_UCI_DIR = '/var/run/rpcd';": f"const RPCD_UCI_DIR = {str(self.root / 'var/run/rpcd')!r};",
            "const SQM_CONFIG = '/etc/config/sqm';": f"const SQM_CONFIG = {str(self.sqm_config)!r};",
            "const NETWORK_CONFIG = '/etc/config/network';": f"const NETWORK_CONFIG = {str(self.network_config)!r};",
            "const FIREWALL_CONFIG = '/etc/config/firewall';": f"const FIREWALL_CONFIG = {str(self.firewall_config)!r};",
            "const SQM_INIT = '/etc/init.d/sqm';": f"const SQM_INIT = {str(self.sqm_init)!r};",
            "const RC_DIR = '/etc/rc.d';": f"const RC_DIR = {str(self.rcd)!r};",
            "const TC_PATHS = [ '/sbin/tc', '/usr/sbin/tc', '/usr/bin/tc', '/bin/tc' ];": f"const TC_PATHS = [ {str(self.tc)!r} ];",
        }
        src = rewrite(SQM.read_text(), mapping)
        (self.mod / 'cortex/sqm.uc').write_text(src)

    def write_queue(self, sid='ew_wan', iface='eth0', enabled='1', download='90000', upload='18000', extra=''):
        self.sqm_config.write_text(
            f"config queue '{sid}'\n\toption interface '{iface}'\n\toption enabled '{enabled}'\n"
            f"\toption download '{download}'\n\toption upload '{upload}'\n"
            f"\toption qdisc 'cake'\n\toption script 'piece_of_cake.qos'\n{extra}\n")

    def ownership(self):
        p = self.etc / 'easywrt/service-ownership.json'
        return json.loads(p.read_text()) if p.exists() else None

    def start(self, op, *args):
        cmd = [str(self.exe), '-L', str(self.exe.parent / '*.so'),
               '-L', str(self.mod / '*.uc'), str(self.harness), op]
        cmd += [json.dumps(a) for a in args]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        return proc

    def run(self, op, *args):
        proc = self.start(op, *args)
        out, err = proc.communicate(timeout=20)
        if proc.returncode != 0:
            raise AssertionError(f'{op} failed rc={proc.returncode}: {err}\n{out}')
        return json.loads(out.strip().splitlines()[-1])


@unittest.skipUnless(BIN, 'requires local ucode with fs.so')
class SqmRpcTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fx = Fixture(tmp.name)

    def test_acl_and_rpcd_are_narrow(self):
        acl = json.loads(ACL.read_text())['easywrt-sqm']
        self.assertEqual(acl['read']['ubus']['easywrt.sqm'], ['status'])
        self.assertEqual(acl['read']['uci'], ['sqm'])
        self.assertNotIn('uci', acl['write'])
        self.assertEqual(acl['write']['ubus']['easywrt.sqm'],
                         ['review', 'apply', 'disable', 'recover'])
        src = RPCD.read_text()
        for fn in ('status', 'review', 'apply', 'disable', 'recover'):
            self.assertIn(fn, src)

    def test_enable_decimal_rates_ownership_live_and_recover(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '0.5', 'upload': '0.25'})
        self.assertTrue(r['can_apply'], r)
        self.assertEqual(r['after']['download'], '500')
        self.assertEqual(r['after']['upload'], '250')
        a = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '0.5', 'upload': '0.25',
                                            'base': r['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        self.assertIn("option download '500'", self.fx.sqm_config.read_text())
        self.assertIn("option upload '250'", self.fx.sqm_config.read_text())
        self.assertIn("option qdisc 'cake'", self.fx.sqm_config.read_text())
        self.assertIn("option script 'piece_of_cake.qos'", self.fx.sqm_config.read_text())
        own = self.fx.ownership()['services']['sqm']
        self.assertEqual(own['mode'], 'managed')
        self.assertTrue(own['enabled_by_us'])
        self.assertIn('ew_wan', own['queues'])
        self.assertRegex(own['queues']['ew_wan'], r'^[0-9a-f]{64}$')
        self.assertEqual(self.fx.sqm_config.stat().st_mode & 0o777, 0o600)
        delta = self.fx.etc / 'easywrt/transactions/sqm-uci'
        self.assertEqual(delta.stat().st_mode & 0o777, 0o700)
        st = self.fx.run('status')
        self.assertTrue(st['configured']['owned'])
        self.assertFalse(st['configured']['external'])
        q = st['configured']['queues'][0]
        self.assertTrue(q['owned'])
        self.assertFalse(q['drifted'])
        self.assertTrue(q['observed']['live'])
        self.assertTrue(q['observed']['traffic'])
        self.assertTrue(st['recoverable'])

        # update keeps the same section and snapshots the prior state
        r2 = self.fx.run('review', 'update', {'wan': 'wan', 'download': '90.5', 'upload': '18.25'})
        self.assertTrue(r2['can_apply'], r2)
        self.assertEqual(r2['before']['download'], '500')
        a2 = self.fx.run('apply', 'update', {'wan': 'wan', 'download': '90.5', 'upload': '18.25',
                                             'base': r2['base'], 'confirm': True})
        self.assertTrue(a2['ok'], a2)
        self.assertIn("option download '90500'", self.fx.sqm_config.read_text())

        # recovery restores the snapshot and previous ownership only when unchanged
        rec = self.fx.run('recover', {'confirm': True})
        self.assertTrue(rec['ok'], rec)
        self.assertIn("option download '500'", self.fx.sqm_config.read_text())
        self.assertEqual(self.fx.run('status')['configured']['queues'][0]['download'], '500')

    def test_first_enable_recover_removes_new_config(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        a = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18',
                                            'base': r['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        self.assertTrue(self.fx.sqm_config.exists())
        rec = self.fx.run('recover', {'confirm': True})
        self.assertTrue(rec['ok'], rec)
        self.assertFalse(self.fx.sqm_config.exists())
        self.assertFalse(self.fx.run('status')['configured']['owned'])

    def test_external_queue_is_read_only_and_never_written(self):
        self.fx.write_queue(sid='wanq', iface='eth0', enabled='1')
        before = self.fx.sqm_config.read_text()
        st = self.fx.run('status')
        self.assertTrue(st['configured']['external'])
        self.assertFalse(st['configured']['owned'])
        for action, opts in [
            ('enable', {'wan': 'wan', 'download': '90', 'upload': '18'}),
            ('update', {'wan': 'wan', 'download': '80', 'upload': '15'}),
            ('disable', {'wan': 'wan'}),
        ]:
            r = self.fx.run('review', action, opts)
            self.assertFalse(r['can_apply'], r)
            a = self.fx.run('apply', action, dict(opts, confirm=True))
            self.assertFalse(a['ok'], a)
        self.assertEqual(self.fx.sqm_config.read_text(), before)
        self.assertIsNone(self.fx.ownership())

    def test_duplicate_interface_is_rejected(self):
        self.fx.write_network(extra="\nconfig interface 'wan3'\n\toption proto 'dhcp'\n\toption device 'eth0'\n")
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(r['can_apply'])
        a = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        before = self.fx.sqm_config.read_text()
        r2 = self.fx.run('review', 'enable', {'wan': 'wan3', 'download': '50', 'upload': '10'})
        self.assertFalse(r2['can_apply'])
        self.assertTrue(any('already uses eth0' in b for b in r2['blockers']), r2)
        self.assertEqual(self.fx.sqm_config.read_text(), before)

    def test_staged_rpcd_changes_block_review_and_apply(self):
        opts = {'wan': 'wan', 'download': '90', 'upload': '18'}
        r = self.fx.run('review', 'enable', opts)
        self.assertTrue(r['can_apply'], r)
        session = self.fx.root / 'var/run/rpcd/uci-test'
        session.mkdir(parents=True)
        (session / 'network').write_text("network.wan.proto='pppoe'\n")
        r2 = self.fx.run('review', 'enable', opts)
        self.assertFalse(r2['can_apply'])
        self.assertTrue(any('pending' in b for b in r2['blockers']), r2)
        a = self.fx.run('apply', 'enable', dict(opts, base=r['base'], confirm=True))
        self.assertFalse(a['ok'])
        self.assertFalse(self.fx.sqm_config.exists())

    def test_disable_and_verify_rollback(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})['ok'])
        d = self.fx.run('review', 'disable', {'wan': 'wan'})
        self.assertTrue(d['can_apply'], d)
        a = self.fx.run('disable', {'wan': 'wan', 'base': d['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        self.assertIn("option enabled '0'", self.fx.sqm_config.read_text())
        own = self.fx.ownership()['services']['sqm']
        self.assertFalse(own['enabled_by_us'])
        self.assertIn('ew_wan', own['queues'])
        self.assertFalse(self.fx.run('status')['configured']['queues'][0]['observed']['live'])

        # verification failure restores the previous enabled section
        self.fx.fail_tc.write_text('1')
        r2 = self.fx.run('review', 'update', {'wan': 'wan', 'download': '50', 'upload': '10'})
        # currently disabled, so use enable
        r2 = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '50', 'upload': '10'})
        self.assertTrue(r2['can_apply'], r2)
        before_text = self.fx.sqm_config.read_text()
        a2 = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '50', 'upload': '10',
                                             'base': r2['base'], 'confirm': True})
        self.assertFalse(a2['ok'], a2)
        self.assertFalse(a2['partial'])
        self.assertEqual(self.fx.sqm_config.read_text(), before_text)
        self.assertFalse(self.fx.ownership()['services']['sqm']['enabled_by_us'])

    def test_interrupted_change_can_be_recovered_on_both_sides_of_rename(self):
        mod = self.fx.mod / 'cortex/sqm.uc'
        src = mod.read_text()
        for marker, changed in [('tx.after_hash = file_state(path);', False),
                                ('let after_hash = tx.after_hash;', True)]:
            with self.subTest(changed=changed):
                opts = {'wan': 'wan', 'download': '90', 'upload': '18'}
                review = self.fx.run('review', 'enable', opts)
                mod.write_text(src.replace(marker, 'exit(91); ' + marker))
                child = self.fx.start('apply', 'enable', dict(opts, confirm=True, base=review['base']))
                _, err = child.communicate(timeout=20)
                self.assertEqual(child.returncode, 91, err)
                mod.write_text(src)
                self.assertEqual(self.fx.sqm_config.exists(), changed)
                self.assertTrue(self.fx.run('status')['recoverable'])
                self.assertTrue(self.fx.run('recover', {'confirm': True})['ok'])
                self.assertFalse(self.fx.sqm_config.exists())

    def test_retry_restored_queue_after_verification_or_cleanup_failure(self):
        for action, rate in [('enable', '90'), ('update', '75')]:
            opts = {'wan': 'wan', 'download': rate, 'upload': '18'}
            review = self.fx.run('review', action, opts)
            self.assertTrue(self.fx.run('apply', action, dict(opts, confirm=True, base=review['base']))['ok'])
        self.fx.fail_tc.touch()
        self.assertEqual(self.fx.run('recover', {'confirm': True})['error'], 'verify')
        self.fx.fail_tc.unlink()
        self.assertTrue(self.fx.run('status')['recoverable'])
        before = self.fx.sqm_config.read_text()
        self.assertIn("option download '90000'", before)
        self.fx.sqm_config.write_text(before + '# external edit\\n')
        self.assertEqual(self.fx.run('recover', {'confirm': True})['error'], 'drift')
        self.fx.sqm_config.write_text(before)
        mod = self.fx.mod / 'cortex/service_ownership.uc'
        src = mod.read_text()
        marker = 'export function finish_tx(name) {'
        mod.write_text(src.replace(marker, marker + ' return { ok: false };'))
        self.assertEqual(self.fx.run('recover', {'confirm': True})['error'], 'transaction')
        tx = json.loads((self.fx.etc / 'easywrt/transactions/sqm.json').read_text())
        self.assertTrue((self.fx.etc / 'easywrt/backups/sqm' / tx['snapshot']).is_dir())
        mod.write_text(src)
        self.assertTrue(self.fx.run('recover', {'confirm': True})['ok'])
        self.assertFalse(self.fx.run('status')['recoverable'])

    def test_drift_and_recovery_refuse_to_overwrite_external_edits(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})['ok'])
        self.fx.write_queue(sid='ew_wan', iface='eth0', enabled='1', download='50', upload='10')
        edited = self.fx.sqm_config.read_text()
        st = self.fx.run('status')
        self.assertTrue(st['configured']['queues'][0]['drifted'])
        self.assertEqual(st['problem'], 'drift')
        r2 = self.fx.run('review', 'update', {'wan': 'wan', 'download': '80', 'upload': '15'})
        self.assertFalse(r2['can_apply'])
        rec = self.fx.run('recover', {'confirm': True})
        self.assertFalse(rec['ok'])
        self.assertEqual(rec['error'], 'drift')
        self.assertEqual(self.fx.sqm_config.read_text(), edited)

    def test_confirmation_and_stale_base_are_required(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        no = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base']})
        self.assertFalse(no['ok'])
        self.assertEqual(no['error'], 'confirmation_required')
        self.assertFalse(self.fx.sqm_config.exists())
        stale = self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18',
                                                'base': '0' * 64, 'confirm': True})
        self.assertFalse(stale['ok'])
        self.assertEqual(stale['error'], 'stale')
        self.assertFalse(self.fx.sqm_config.exists())

    def test_inactive_example_survives_and_review_binds_rates_and_zone(self):
        self.fx.write_queue(sid='example', enabled='0')
        opts = {'wan': 'wan', 'download': '90', 'upload': '18'}
        reviewed = self.fx.run('review', 'enable', opts)
        self.assertTrue(reviewed['can_apply'], reviewed)
        self.assertEqual(self.fx.run('apply', 'enable', dict(opts, confirm=True))['error'], 'stale')
        args = dict(opts, confirm=True, base=reviewed['base'])
        self.assertEqual(self.fx.run('apply', 'enable', dict(args, upload='20'))['error'], 'stale')
        res = self.fx.run('apply', 'enable', args)
        self.assertTrue(res['ok'], res)
        self.assertIn("config queue 'example'", self.fx.sqm_config.read_text())
        self.assertTrue(res['status']['configured']['queues'][0]['external'])
        self.fx.firewall_config.write_text("config zone\n\toption name 'lan'\n\tlist network 'wan'\n")
        self.assertFalse(self.fx.run('review', 'update', opts)['can_apply'])

    def test_invalid_rates_and_zero_rejected(self):
        for down, up in [('', '18'), ('1.2345', '18'), ('10001', '18'), ('abc', '18'), ('0', '0'), ('-1', '18')]:
            r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': down, 'upload': up})
            self.assertFalse(r['can_apply'], (down, up, r))

    def test_wan_move_updates_owned_interface_only_after_review(self):
        r = self.fx.run('review', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(self.fx.run('apply', 'enable', {'wan': 'wan', 'download': '90', 'upload': '18', 'base': r['base'], 'confirm': True})['ok'])
        # change the committed WAN device, as LuCI Apply would
        self.fx.network_config.write_text(
            "config interface 'wan'\n\toption proto 'dhcp'\n\toption device 'eth2'\n\n"
            "config interface 'wan2'\n\toption proto 'pppoe'\n\toption device 'eth1'\n")
        st = self.fx.run('status')
        self.assertEqual(st['configured']['queues'][0]['interface'], 'eth0')
        self.assertEqual(st['configured']['queues'][0]['download'], '90000')
        r2 = self.fx.run('review', 'update', {'wan': 'wan', 'download': '90', 'upload': '18'})
        self.assertTrue(r2['can_apply'], r2)
        self.assertEqual(r2['before']['interface'], 'eth0')
        self.assertEqual(r2['after']['interface'], 'eth2')
        a2 = self.fx.run('apply', 'update', {'wan': 'wan', 'download': '90', 'upload': '18',
                                             'base': r2['base'], 'confirm': True})
        self.assertTrue(a2['ok'], a2)
        self.assertIn("option interface 'eth2'", self.fx.sqm_config.read_text())
        self.assertTrue(self.fx.run('status')['configured']['queues'][0]['observed']['live'])

    def test_offload_risk_and_pppoe_interface(self):
        self.fx.firewall_config.write_text(
            "config defaults\n\toption flow_offloading '1'\n\toption flow_offloading_hw '1'\n"
            "config zone\n\toption name 'wan'\n\tlist network 'wan'\n\tlist network 'wan2'\n\tlist network 'wan3'\n")
        r = self.fx.run('review', 'enable', {'wan': 'wan2', 'download': '90', 'upload': '18'})
        self.assertTrue(r['can_apply'], r)
        self.assertTrue(any('offloading' in w for w in r['warnings']))
        self.assertEqual(r['interface'], 'pppoe-wan2')
        a = self.fx.run('apply', 'enable', {'wan': 'wan2', 'download': '90', 'upload': '18',
                                            'base': r['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        st = self.fx.run('status')
        self.assertTrue(st['observed']['offload']['risk'])
        self.assertTrue(st['configured']['queues'][0]['observed']['live'])


if __name__ == '__main__':
    unittest.main()
