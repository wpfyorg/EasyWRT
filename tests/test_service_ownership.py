"""Host tests for durable AdGuard/uSteer ownership, transactions and backups."""
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'overlay/usr/share/ucode/cortex/service_ownership.uc'
OVERLAY = ROOT / 'overlay/usr/share/ucode'
BINS = [p / 'ucode' for p in sorted((ROOT / '.work').glob('ctest*'))
        if (p / 'ucode').is_file() and (p / 'fs.so').is_file()]

PATHS = [
    '/etc/easywrt/service-ownership.json',
    '/etc/easywrt/backups',
    '/etc/easywrt/transactions',
    '/etc/config/',
    '/etc/adguardhome/',
    '/etc/easywrt-protection',
    '/etc/init.d/adguardhome',
    '/usr/bin/AdGuardHome',
    '/etc/init.d/usteer',
    '/usr/sbin/usteer',
]


class Fixture:
    def __init__(self, tmp, add_cleanup):
        self.add_cleanup = add_cleanup
        self.root = Path(tmp)
        self.etc = self.root / 'etc'
        self.module = self.root / 'mod/cortex/service_ownership.uc'
        self.module.parent.mkdir(parents=True)
        src = SOURCE.read_text()
        for old in PATHS:
            src = src.replace(old, str(self.root) + old)
        self.module.write_text(src)
        self.harness = self.root / 'harness.uc'
        self.harness.write_text("""'use strict';
import * as own from 'cortex.service_ownership';
const op = ARGV[0];
const args = [];
for (let i = 1; i < length(ARGV); i++) push(args, json(ARGV[i]));
let r;
if (op == 'detect_adguard') r = own.detect_adguard();
else if (op == 'detect_usteer') r = own.detect_usteer();
else if (op == 'read_state') r = own.read_state();
else if (op == 'service') r = own.service(args[0]);
else if (op == 'set_service') r = own.set_service(args[0], args[1]);
else if (op == 'effective_mode') r = own.effective_mode(args[0], args[1]);
else if (op == 'read_tx') r = own.read_tx(args[0]);
else if (op == 'begin_tx') r = own.begin_tx(args[0], args[1]);
else if (op == 'update_tx') r = own.update_tx(args[0], args[1]);
else if (op == 'finish_tx') r = own.finish_tx(args[0]);
else if (op == 'snapshot') r = own.snapshot(args[0], args[1], args[2]);
else if (op == 'verify_snapshot') r = own.verify_snapshot(args[0], args[1]);
else if (op == 'restore_snapshot') r = own.restore_snapshot(args[0], args[1]);
else if (op == 'delete_snapshot') r = own.delete_snapshot(args[0], args[1]);
else if (op == 'list_snapshots') r = own.list_snapshots(args[0]);
else if (op == 'exports') r = { SERVICES: own.SERVICES, STATE_PATH: own.STATE_PATH,
    BACKUP_ROOT: own.BACKUP_ROOT, TX_DIR: own.TX_DIR, ALLOWED_PREFIXES: own.ALLOWED_PREFIXES };
else { print('{"error":"op"}\n'); exit(1); }
print(sprintf('%J\\n', r));
""")
        self.exe = BINS[0]

    @property
    def state_path(self):
        return self.etc / 'easywrt/service-ownership.json'

    @property
    def tx_dir(self):
        return self.etc / 'easywrt/transactions'

    @property
    def backup_root(self):
        return self.etc / 'easywrt/backups'

    def start(self, op, *args):
        cmd = [str(self.exe), '-L', str(self.exe.parent / '*.so'),
               '-L', str(self.root / 'mod/*.uc'), str(self.harness), op]
        cmd += [json.dumps(a) for a in args]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.add_cleanup(self.stop, proc)
        return proc

    @staticmethod
    def stop(proc):
        if proc.returncode is None:
            proc.kill()
            proc.communicate()

    def run(self, op, *args):
        proc = self.start(op, *args)
        out, err = proc.communicate(timeout=15)
        if proc.returncode != 0:
            raise AssertionError(f'{op} failed rc={proc.returncode}: {err}')
        return json.loads(out.strip().splitlines()[-1])

    def file(self, rel, text='x', mode=0o600):
        p = self.etc / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)
        p.chmod(mode)
        return p


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class ServiceOwnershipTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fx = Fixture(tmp.name, self.addCleanup)

    def test_exports_contract(self):
        harness = self.fx.root / 'orig.uc'
        harness.write_text("""'use strict';
import * as own from 'cortex.service_ownership';
print(sprintf('%J\\n', { SERVICES: own.SERVICES, STATE_PATH: own.STATE_PATH,
    BACKUP_ROOT: own.BACKUP_ROOT, TX_DIR: own.TX_DIR, ALLOWED_PREFIXES: own.ALLOWED_PREFIXES }));
""")
        cmd = [str(self.fx.exe), '-L', str(self.fx.exe.parent / '*.so'),
               '-L', str(OVERLAY / '*.uc'), str(harness)]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        self.assertEqual(res.returncode, 0, res.stderr)
        r = json.loads(res.stdout.strip().splitlines()[-1])
        self.assertEqual(r['SERVICES'], ['adguard', 'usteer', 'sqm', 'parental', 'autorate'])
        self.assertEqual(r['STATE_PATH'], '/etc/easywrt/service-ownership.json')
        self.assertEqual(r['BACKUP_ROOT'], '/etc/easywrt/backups')
        self.assertEqual(r['TX_DIR'], '/etc/easywrt/transactions')
        self.assertEqual(r['ALLOWED_PREFIXES'],
                         ['/etc/config/', '/etc/adguardhome/', '/etc/easywrt-protection/'])

    def test_new_install_unknown_and_explicit_import_connect(self):
        det = self.fx.run('detect_adguard')
        self.assertFalse(det['present'])
        self.assertFalse(det['config'])
        self.assertFalse(det['account'])
        self.assertIsNone(det['listener'])
        self.assertEqual(self.fx.run('effective_mode', 'adguard', det), 'unknown')
        self.assertEqual(self.fx.run('effective_mode', 'usteer', self.fx.run('detect_usteer')), 'unknown')
        st = self.fx.run('read_state')
        self.assertEqual(st['schema'], 1)
        self.assertEqual(st['services']['adguard']['mode'], 'unknown')
        self.assertFalse(st['services']['adguard']['account_owned'])

        r = self.fx.run('set_service', 'adguard', {
            'mode': 'managed', 'origin': 'import', 'account_owned': True,
            'config_owned': True, 'dns_owned': True})
        self.assertTrue(r['ok'])
        self.assertEqual(self.fx.run('service', 'adguard')['mode'], 'managed')
        self.assertEqual(self.fx.run('effective_mode', 'adguard', {'present': False}), 'managed')
        self.assertEqual(self.fx.run('read_state')['services']['usteer']['mode'], 'unknown')

        r = self.fx.run('set_service', 'usteer', {'mode': 'connected', 'origin': 'connect', 'config_owned': True})
        self.assertTrue(r['ok'])
        self.assertEqual(self.fx.run('effective_mode', 'usteer', {'present': True}), 'connected')
        self.assertEqual(self.fx.run('service', 'adguard')['mode'], 'managed')
        self.assertEqual(self.fx.run('set_service', 'bad', {'mode': 'managed'})['error'], 'service')

    def test_sqm_only_keeps_named_queue_digests_and_separate_service_consent(self):
        entry = {'mode': 'managed', 'enabled_by_us': True,
                 'queues': {'ew_wan': 'a' * 64, 'wan.1': 'b' * 64, 'bad': 'not a digest'}}
        self.assertTrue(self.fx.run('set_service', 'sqm', entry)['ok'])
        self.assertTrue(self.fx.run('set_service', 'parental', entry)['ok'])
        services = self.fx.run('read_state')['services']
        self.assertEqual(services['sqm']['queues'], {'ew_wan': 'a' * 64})
        self.assertTrue(services['sqm']['enabled_by_us'])
        self.assertNotIn('queues', services['parental'])
        self.assertNotIn('enabled_by_us', services['parental'])
        self.assertTrue(self.fx.run('set_service', 'sqm', {'mode': 'unknown'})['ok'])
        self.assertNotIn('queues', self.fx.run('service', 'sqm'))

    def test_set_service_serializes_concurrent_writers(self):
        old = "\tlet state = read_state();\n"
        src = self.fx.module.read_text()
        self.assertEqual(src.count(old), 1)
        self.fx.module.write_text(src.replace(old, old + "\tsleep(400);\n"))
        p1 = self.fx.start('set_service', 'adguard', {
            'mode': 'managed', 'origin': 'new', 'account_owned': True})
        p2 = self.fx.start('set_service', 'usteer', {
            'mode': 'connected', 'origin': 'connect'})
        out1, err1 = p1.communicate(timeout=15)
        out2, err2 = p2.communicate(timeout=15)
        self.assertEqual(p1.returncode, 0, err1)
        self.assertEqual(p2.returncode, 0, err2)
        self.assertTrue(json.loads(out1.strip().splitlines()[-1])['ok'])
        self.assertTrue(json.loads(out2.strip().splitlines()[-1])['ok'])
        state = self.fx.run('read_state')
        self.assertEqual(state['services']['adguard']['mode'], 'managed')
        self.assertEqual(state['services']['usteer']['mode'], 'connected')
        self.assertEqual([x.name for x in self.fx.state_path.parent.iterdir()],
                         ['service-ownership.json'])

    def test_adguard_listener_accepts_quoted_ipv4_and_rejects_legacy_or_ipv6(self):
        cases = [
            ("http:\n  address: '127.0.0.1:3081'\n", {'host': '127.0.0.1', 'port': 3081}),
            ('http:\n  address: "0.0.0.0:3081"\n', {'host': '127.0.0.1', 'port': 3081}),
            ("http:\n  address: '127.0.0.1:3081\"\n", None),
            ('bind_port: 3081\n', None),
            ('bind_host: 127.0.0.1\nbind_port: 3081\n', None),
            ("http:\n  address: '[::1]:3081'\n", None),
            ('http:\n  address: "[::]:3081"\n', None),
            ('http:\n  address: 127.0.0.1\n', None),
        ]
        for cfg, expected in cases:
            with self.subTest(cfg=cfg):
                self.fx.file('adguardhome/adguardhome.yaml', cfg)
                self.assertEqual(self.fx.run('detect_adguard')['listener'], expected)

    def test_existing_service_without_state_is_external(self):
        self.fx.file('adguardhome/adguardhome.yaml',
                     'http:\n  address: 0.0.0.0:3080\ndns:\n  port: 53\n')
        init = self.fx.file('init.d/adguardhome', '#!/bin/sh\n', 0o700)
        init.chmod(0o700)
        det = self.fx.run('detect_adguard')
        self.assertTrue(det['present'])
        self.assertTrue(det['config'])
        self.assertTrue(det['init'])
        self.assertTrue(det['service'])
        self.assertEqual(det['listener'], {'host': '127.0.0.1', 'port': 3080})
        self.assertEqual(self.fx.run('effective_mode', 'adguard', det), 'external')
        self.assertEqual(self.fx.run('service', 'adguard')['mode'], 'unknown')

        self.fx.file('config/usteer', "config usteer 'usteer'\n\toption enabled '1'\n")
        self.fx.file('config/dawn', "config dawn 'dawn'\n\toption enabled '1'\n")
        udet = self.fx.run('detect_usteer')
        self.assertTrue(udet['present'])
        self.assertTrue(udet['config'])
        self.assertTrue(udet['dawn_conflict'])
        self.assertEqual(self.fx.run('effective_mode', 'usteer', udet), 'external')

    def test_saved_account_alone_is_not_owned(self):
        self.fx.file('easywrt-protection/access.json',
                     json.dumps({'user': 'easywrt_x', 'password': 'TOPSECRET', 'managed': True}))
        det = self.fx.run('detect_adguard')
        self.assertTrue(det['account'])
        self.assertFalse(det['present'])
        self.assertEqual(self.fx.run('effective_mode', 'adguard', det), 'unknown')
        self.assertEqual(self.fx.run('service', 'adguard')['mode'], 'unknown')
        self.assertFalse(self.fx.run('read_state')['services']['adguard']['account_owned'])

        self.fx.file('adguardhome/adguardhome.yaml', 'http:\n  address: 127.0.0.1:3000\n')
        det = self.fx.run('detect_adguard')
        self.assertTrue(det['present'])
        self.assertTrue(det['account'])
        self.assertEqual(self.fx.run('effective_mode', 'adguard', det), 'external')

    def test_malformed_or_unsafe_state_is_unknown(self):
        p = self.fx.file('easywrt/service-ownership.json', '{broken')
        self.assertEqual(self.fx.run('service', 'adguard')['mode'], 'unknown')
        p.write_text(json.dumps({'schema': 2, 'services': {'adguard': {'mode': 'managed'}}}))
        self.assertEqual(self.fx.run('service', 'adguard')['mode'], 'unknown')
        p.write_text(json.dumps({'schema': 1, 'services': {'adguard': {'mode': 'managed'}}}))
        self.assertEqual(self.fx.run('service', 'adguard')['mode'], 'managed')
        p.write_text(json.dumps({'schema': 1, 'services': {'adguard': {'mode': 'bogus'}}}))
        self.assertEqual(self.fx.run('service', 'adguard')['mode'], 'unknown')
        p.write_text(json.dumps({'schema': 1, 'services': {'adguard': {'mode': 'managed'}}}))
        p.chmod(0o644)
        self.assertEqual(self.fx.run('service', 'adguard')['mode'], 'unknown')
        p.chmod(0o600)
        outside = self.fx.root / 'outside-state.json'
        outside.write_text(json.dumps({'schema': 1, 'services': {'adguard': {'mode': 'managed'}}}))
        p.unlink()
        p.symlink_to(outside)
        self.assertEqual(self.fx.run('service', 'adguard')['mode'], 'unknown')


    def test_legacy_unpair_stale_connected_is_not_active(self):
        self.fx.file('config/usteer', "config usteer 'usteer'\n")
        self.assertTrue(self.fx.run('set_service', 'adguard', {
            'mode': 'connected', 'origin': 'existing'})['ok'])
        self.assertEqual(self.fx.run('effective_mode', 'adguard',
                                     {'present': True, 'account': True}), 'connected')
        self.assertEqual(self.fx.run('effective_mode', 'adguard',
                                     {'present': True, 'account': False}), 'external')
        self.assertEqual(self.fx.run('effective_mode', 'adguard',
                                     {'present': False, 'account': False}), 'unknown')
        self.assertTrue(self.fx.run('set_service', 'adguard', {
            'mode': 'managed', 'origin': 'new', 'account_owned': True})['ok'])
        self.assertEqual(self.fx.run('effective_mode', 'adguard',
                                     {'present': True, 'account': False}), 'managed')
        self.assertTrue(self.fx.run('set_service', 'usteer', {
            'mode': 'connected', 'origin': 'connect'})['ok'])
        self.assertEqual(self.fx.run('effective_mode', 'usteer',
                                     {'present': True, 'account': False}), 'connected')

    def test_existing_tx_secrets_are_not_returned_and_insecure_tx_dir_rejected(self):
        self.fx.tx_dir.mkdir(parents=True, exist_ok=True)
        self.fx.tx_dir.chmod(0o700)
        p = self.fx.tx_dir / 'adguard.json'
        p.write_text(json.dumps({'action': 'connect', 'step': 1,
                                 'password': 'TX-SECRET', 'nested': {'token': 'TX-TOKEN', 'keep': 'yes'}}))
        p.chmod(0o600)
        tx = self.fx.run('read_tx', 'adguard')
        self.assertEqual(tx, {'action': 'connect', 'step': 1, 'nested': {'keep': 'yes'}})
        self.assertNotIn('SECRET', json.dumps(tx))
        self.fx.tx_dir.chmod(0o755)
        self.assertIsNone(self.fx.run('read_tx', 'adguard'))
        self.assertEqual(self.fx.run('finish_tx', 'adguard')['error'], 'directory')
        self.assertTrue(p.exists())
        self.fx.tx_dir.chmod(0o700)
        self.assertTrue(self.fx.run('finish_tx', 'adguard')['ok'])

    def test_state_permissions_atomic_and_no_secrets(self):
        self.fx.run('set_service', 'adguard', {
            'mode': 'managed', 'origin': 'import', 'account_owned': True,
            'password': 'STATE-SECRET', 'token': 'STATE-TOKEN', 'config_owned': 'yes'})
        p = self.fx.state_path
        self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(p.parent.stat().st_mode) & 0o077, 0)
        text = p.read_text()
        self.assertNotIn('STATE-SECRET', text)
        self.assertNotIn('STATE-TOKEN', text)
        self.assertNotIn('password', text)
        self.assertEqual([x.name for x in p.parent.iterdir()], ['service-ownership.json'])
        self.assertIs(self.fx.run('service', 'adguard')['config_owned'], False)

    def test_dawn_conflict_parsing(self):
        self.assertFalse(self.fx.run('detect_usteer')['dawn_conflict'])
        self.fx.file('config/dawn', "config dawn 'dawn'\n\toption enabled '0'\n")
        self.assertFalse(self.fx.run('detect_usteer')['dawn_conflict'])
        self.fx.file('config/dawn', "config dawn 'dawn'\n\toption enabled '1'\n")
        self.assertTrue(self.fx.run('detect_usteer')['dawn_conflict'])
        self.fx.file('config/dawn', "config dawn 'dawn'\n")
        self.assertTrue(self.fx.run('detect_usteer')['dawn_conflict'])
        self.fx.file('config/dawn', "config other 'x'\n")
        self.assertTrue(self.fx.run('detect_usteer')['dawn_conflict'])
        self.fx.file('config/usteer', "config usteer 'usteer'\n")
        self.fx.file('init.d/usteer', '#!/bin/sh\n', 0o700).chmod(0o700)
        det = self.fx.run('detect_usteer')
        self.assertTrue(det['present'])
        self.assertTrue(det['init'])
        self.assertTrue(det['service'])

    def test_transactions_lifecycle_interruption_and_secrets(self):
        self.assertEqual(self.fx.run('read_tx', 'adguard'), None)
        self.assertEqual(self.fx.run('update_tx', 'adguard', {'step': 2})['error'], 'missing')
        r = self.fx.run('begin_tx', 'adguard', {
            'step': 1, 'action': 'import', 'password': 'TX-SECRET',
            'nested': {'token': 'TX-TOKEN', 'keep': 'yes'}})
        self.assertTrue(r['ok'])
        tx = self.fx.run('read_tx', 'adguard')
        self.assertEqual(tx['step'], 1)
        self.assertEqual(tx['nested'], {'keep': 'yes'})
        self.assertNotIn('password', tx)
        self.assertNotIn('token', json.dumps(tx))
        p = self.fx.tx_dir / 'adguard.json'
        self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.fx.tx_dir.stat().st_mode), 0o700)
        self.assertNotIn('TX-SECRET', p.read_text())
        self.assertNotIn('TX-TOKEN', p.read_text())
        self.assertEqual([x.name for x in self.fx.tx_dir.iterdir()], ['adguard.json'])

        self.assertTrue(self.fx.run('update_tx', 'adguard', {'step': 2, 'secret': 'NO'})['ok'])
        tx = self.fx.run('read_tx', 'adguard')
        self.assertEqual(tx['step'], 2)
        self.assertEqual(tx['action'], 'import')
        self.assertNotIn('secret', tx)

        # A separate process sees the journal after the writer exits (interruption).
        self.assertTrue(self.fx.run('finish_tx', 'adguard')['ok'])
        self.assertIsNone(self.fx.run('read_tx', 'adguard'))
        self.assertTrue(self.fx.run('finish_tx', 'adguard')['ok'])
        self.assertEqual(self.fx.run('begin_tx', '../bad', {'a': 1})['error'], 'name')
        self.assertEqual(self.fx.run('begin_tx', 'usteer', 'not-object')['error'], 'tx')

        self.fx.tx_dir.mkdir(parents=True, exist_ok=True)
        (self.fx.tx_dir / 'usteer.json').write_text('{bad')
        (self.fx.tx_dir / 'usteer.json').chmod(0o600)
        self.assertIsNone(self.fx.run('read_tx', 'usteer'))

    def _snapshot_files(self):
        a = self.fx.file('config/adguardhome', 'CONFIG-SECRET-A\n', 0o600)
        b = self.fx.file('adguardhome/adguardhome.yaml', 'http:\n  address: 127.0.0.1:3000\n', 0o640)
        c = self.fx.file('easywrt-protection/access.json',
                         json.dumps({'user': 'easywrt_x', 'password': 'ACCESS-SECRET'}), 0o600)
        return a, b, c

    def test_snapshot_verify_restore_delete_and_no_contents(self):
        a, b, c = self._snapshot_files()
        paths = [str(a), str(b), str(c)]
        r = self.fx.run('snapshot', 'adguard', '  Import / before: change!!  ', paths)
        self.assertTrue(r['ok'], r)
        sid = r['id']
        self.assertRegex(sid, r'^[A-Za-z0-9_-]+$')
        self.assertNotIn('SECRET', json.dumps(r))
        sdir = self.fx.backup_root / 'adguard' / sid
        self.assertEqual(stat.S_IMODE(sdir.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(self.fx.backup_root.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((sdir / 'manifest.json').stat().st_mode), 0o600)
        manifest = json.loads((sdir / 'manifest.json').read_text())
        self.assertEqual(manifest['label'], 'Import before: change')
        self.assertEqual(len(manifest['files']), 3)
        self.assertNotIn('SECRET', (sdir / 'manifest.json').read_text())
        original_owner = {str(p): (p.stat().st_uid, p.stat().st_gid) for p in (a, b, c)}
        for f in manifest['files']:
            self.assertRegex(f['sha256'], r'^[0-9a-f]{64}$')
            self.assertEqual((f['uid'], f['gid']), original_owner[f['path']])
            self.assertEqual(stat.S_IMODE((sdir / f['file']).stat().st_mode), 0o600)
        self.assertEqual(self.fx.run('verify_snapshot', 'adguard', sid), {'ok': True})

        listing = self.fx.run('list_snapshots', 'adguard')
        self.assertEqual(len(listing), 1)
        self.assertEqual(listing[0]['id'], sid)
        self.assertEqual(listing[0]['files'], paths)
        self.assertNotIn('SECRET', json.dumps(listing))

        # Restore original contents and modes after mutation.
        a.write_text('changed\n')
        b.unlink()
        c.chmod(0o666)
        c.write_text('changed')
        r = self.fx.run('restore_snapshot', 'adguard', sid)
        self.assertTrue(r['ok'], r)
        self.assertEqual(a.read_text(), 'CONFIG-SECRET-A\n')
        self.assertEqual(b.read_text(), 'http:\n  address: 127.0.0.1:3000\n')
        self.assertEqual(stat.S_IMODE(a.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(b.stat().st_mode), 0o640)
        self.assertEqual(stat.S_IMODE(c.stat().st_mode), 0o600)
        for p in (a, b, c):
            self.assertEqual((p.stat().st_uid, p.stat().st_gid), original_owner[str(p)])
        self.assertEqual(c.read_text(), json.dumps({'user': 'easywrt_x', 'password': 'ACCESS-SECRET'}))
        leftovers = [p.name for p in self.fx.etc.rglob('*')
                     if '.restore.' in p.name or '.restore-old.' in p.name or '.tmp.' in p.name]
        self.assertEqual(leftovers, [])

        self.assertTrue(self.fx.run('delete_snapshot', 'adguard', sid)['ok'])
        self.assertFalse(sdir.exists())
        self.assertEqual(self.fx.run('list_snapshots', 'adguard'), [])
        self.assertEqual(self.fx.run('delete_snapshot', 'adguard', sid)['error'], 'missing')

    def test_restore_rolls_back_completed_renames_on_later_failure(self):
        a, b, _ = self._snapshot_files()
        snap = self.fx.run('snapshot', 'adguard', 'rollback', [str(a), str(b)])
        self.assertTrue(snap['ok'], snap)
        a.write_text('current-a\n')
        b.write_text('current-b\n')
        # Fail only the second staged rename; allow the recovery renames.
        src = self.fx.module.read_text()
        rename = 'fs.rename(s.tmp, s.target)'
        self.assertEqual(src.count(rename), 1)
        self.fx.module.write_text(src.replace(rename, f'(s.target != {json.dumps(str(b))} && {rename})'))
        result = self.fx.run('restore_snapshot', 'adguard', snap['id'])
        self.assertEqual(result, {'ok': False, 'error': 'write'})
        self.assertEqual(a.read_text(), 'current-a\n')
        self.assertEqual(b.read_text(), 'current-b\n')
        leftovers = [p.name for p in self.fx.etc.rglob('*')
                     if '.restore.' in p.name or '.restore-old.' in p.name or '.tmp.' in p.name]
        self.assertEqual(leftovers, [])

    def test_restore_staging_failures_clean_up_earlier_temp_files(self):
        def leftovers(fx):
            return [p.name for p in fx.etc.rglob('*')
                    if '.restore.' in p.name or '.restore-old.' in p.name or '.tmp.' in p.name]

        def mutate(fx, old, new):
            src = fx.module.read_text()
            self.assertEqual(src.count(old), 1)
            fx.module.write_text(src.replace(old, new))

        cases = ['directory', 'read', 'temp', 'open', 'write', 'stat']
        for case in cases:
            with self.subTest(case=case):
                with tempfile.TemporaryDirectory() as tmp:
                    fx = Fixture(tmp, self.addCleanup)
                    a = fx.file('config/a', 'A\n')
                    b = fx.file('adguardhome/b', 'B\n')
                    snap = fx.run('snapshot', 'adguard', 'staging', [str(a), str(b)])
                    self.assertTrue(snap['ok'], snap)
                    if case == 'directory':
                        shutil.rmtree(b.parent)
                        b.parent.write_text('notdir')
                    elif case == 'read':
                        mutate(fx, "data = fs.readfile(dir + '/' + entry.file, entry.size);",
                               f"data = entry.path == {json.dumps(str(b))} ? null : "
                               "fs.readfile(dir + '/' + entry.file, entry.size);")
                    elif case == 'temp':
                        mutate(fx, "if (fs.lstat(tmp)) {",
                               f"if (entry.path == {json.dumps(str(b))} || fs.lstat(tmp)) {{")
                    elif case == 'open':
                        mutate(fx, "let f = fs.open(tmp, 'wx', entry.mode);",
                               f"let f = entry.path == {json.dumps(str(b))} ? null : "
                               "fs.open(tmp, 'wx', entry.mode);")
                    elif case == 'write':
                        mutate(fx, "if (!ok || !fs.chmod(tmp, entry.mode)) {",
                               f"if (!ok || entry.path == {json.dumps(str(b))} || "
                               "!fs.chmod(tmp, entry.mode)) {")
                    elif case == 'stat':
                        mutate(fx, "let tst = fs.lstat(tmp);",
                               f"let tst = entry.path == {json.dumps(str(b))} ? null : fs.lstat(tmp);")
                    result = fx.run('restore_snapshot', 'adguard', snap['id'])
                    expected = {'directory': 'directory', 'read': 'read', 'temp': 'temp',
                                'open': 'write', 'write': 'write', 'stat': 'write'}[case]
                    self.assertEqual(result, {'ok': False, 'error': expected})
                    self.assertEqual(a.read_text(), 'A\n')
                    self.assertEqual(leftovers(fx), [])

    def test_snapshot_tamper_symlink_and_restore_safety(self):
        a, b, c = self._snapshot_files()
        r = self.fx.run('snapshot', 'adguard', 'before', [str(a), str(b)])
        sid = r['id']
        sdir = self.fx.backup_root / 'adguard' / sid
        manifest_path = sdir / 'manifest.json'
        manifest = json.loads(manifest_path.read_text())
        backup = sdir / manifest['files'][0]['file']
        original_backup = backup.read_text()

        backup.write_text('X' * len(original_backup))
        self.assertEqual(self.fx.run('verify_snapshot', 'adguard', sid)['ok'], False)
        a.write_text('keep-me')
        self.assertEqual(self.fx.run('restore_snapshot', 'adguard', sid)['ok'], False)
        self.assertEqual(a.read_text(), 'keep-me')
        backup.write_text(original_backup)
        self.assertEqual(self.fx.run('verify_snapshot', 'adguard', sid), {'ok': True})

        # Symlinked backup file and extra file are rejected.
        external = self.fx.root / 'external-backup'
        external.write_text(original_backup)
        backup.unlink()
        backup.symlink_to(external)
        self.assertEqual(self.fx.run('verify_snapshot', 'adguard', sid)['ok'], False)
        backup.unlink()
        backup.write_text(original_backup)
        backup.chmod(0o600)
        extra = sdir / 'file-99'
        extra.write_text('extra')
        extra.chmod(0o600)
        self.assertEqual(self.fx.run('verify_snapshot', 'adguard', sid)['error'], 'extra')
        extra.unlink()

        # Manifest tamper, permissive mode and symlinked snapshot directory.
        bad = json.loads(manifest_path.read_text())
        bad['files'][0]['sha256'] = '0' * 64
        manifest_path.write_text(json.dumps(bad))
        self.assertEqual(self.fx.run('verify_snapshot', 'adguard', sid)['ok'], False)
        manifest_path.write_text(json.dumps(manifest))
        manifest_path.chmod(0o644)
        self.assertEqual(self.fx.run('verify_snapshot', 'adguard', sid)['error'], 'manifest')
        manifest_path.chmod(0o600)
        self.assertEqual(self.fx.run('verify_snapshot', 'adguard', sid), {'ok': True})

        # Restore refuses a symlinked target without touching its destination.
        a.unlink()
        dest = self.fx.root / 'dest'
        dest.write_text('safe')
        a.symlink_to(dest)
        r = self.fx.run('restore_snapshot', 'adguard', sid)
        self.assertEqual(r, {'ok': False, 'error': 'target'})
        self.assertEqual(dest.read_text(), 'safe')
        a.unlink()
        a.write_text('restored-target')

        moved = self.fx.root / 'moved-snapshot'
        sdir.rename(moved)
        sdir.symlink_to(moved)
        self.assertEqual(self.fx.run('verify_snapshot', 'adguard', sid)['ok'], False)
        self.assertEqual(self.fx.run('delete_snapshot', 'adguard', sid)['ok'], False)
        sdir.unlink()
        moved.rename(sdir)

    def test_all_local_ucode_builds(self):
        for exe in BINS:
            with self.subTest(ucode=str(exe)):
                with tempfile.TemporaryDirectory() as tmp:
                    fx = Fixture(tmp, self.addCleanup)
                    fx.exe = exe
                    a = fx.file('config/usteer', "config usteer 'usteer'\n")
                    self.assertTrue(fx.run('set_service', 'usteer', {'mode': 'connected'})['ok'])
                    self.assertEqual(fx.run('effective_mode', 'usteer', {'present': True}), 'connected')
                    self.assertTrue(fx.run('begin_tx', 'usteer', {'step': 1})['ok'])
                    self.assertEqual(fx.run('read_tx', 'usteer')['step'], 1)
                    self.assertTrue(fx.run('finish_tx', 'usteer')['ok'])
                    snap = fx.run('snapshot', 'usteer', 'build check', [str(a)])
                    self.assertTrue(snap['ok'], snap)
                    self.assertEqual(fx.run('verify_snapshot', 'usteer', snap['id']), {'ok': True})
                    a.write_text('changed\n')
                    self.assertTrue(fx.run('restore_snapshot', 'usteer', snap['id'])['ok'])
                    self.assertEqual(a.read_text(), "config usteer 'usteer'\n")
                    self.assertTrue(fx.run('delete_snapshot', 'usteer', snap['id'])['ok'])

    def test_snapshot_path_and_id_rejection(self):
        a = self.fx.file('config/adguardhome', 'ok\n')
        outside = self.fx.root / 'outside.txt'
        outside.write_text('outside')
        self.assertEqual(self.fx.run('snapshot', 'adguard', 'x', [str(outside)])['error'], 'path')
        self.assertEqual(self.fx.run('snapshot', 'adguard', 'x',
                                     [str(self.fx.etc / 'config/../outside.txt')])['error'], 'path')
        link = self.fx.etc / 'config/link'
        link.symlink_to(outside)
        self.assertEqual(self.fx.run('snapshot', 'adguard', 'x', [str(link)])['error'], 'symlink')
        d = self.fx.etc / 'config/subdir'
        d.mkdir(parents=True)
        self.assertEqual(self.fx.run('snapshot', 'adguard', 'x', [str(d)])['error'], 'file')
        self.assertEqual(self.fx.run('snapshot', 'adguard', 'x',
                                     [str(self.fx.etc / 'config/missing')])['error'], 'missing')
        self.assertEqual(self.fx.run('snapshot', 'adguard', 'x', [])['error'], 'paths')
        self.assertEqual(self.fx.run('snapshot', '../bad', 'x', [str(a)])['error'], 'name')
        self.assertEqual(self.fx.run('snapshot', 'adguard', 'x', [str(a), str(outside)])['error'], 'path')
        self.assertEqual(self.fx.run('list_snapshots', 'adguard'), [])
        self.assertEqual(self.fx.run('verify_snapshot', 'adguard', '../bad')['error'], 'id')
        self.assertEqual(self.fx.run('delete_snapshot', 'adguard', '../bad')['error'], 'id')

        # A failed snapshot leaves no directory behind.
        self.assertEqual(self.fx.run('snapshot', 'adguard', 'ok', [str(a)])['ok'], True)
        self.assertEqual(len(self.fx.run('list_snapshots', 'adguard')), 1)


if __name__ == '__main__':
    unittest.main()
