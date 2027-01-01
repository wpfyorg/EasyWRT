"""Tests for on-router configuration snapshots (cortex/backup.uc + easywrt-backup.uc + ACL)."""
import base64
import fcntl
import gzip
import io
import json
import os
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
UCODE_DIR = OVERLAY / 'usr/share/ucode'
BACKUP_UC = UCODE_DIR / 'cortex/backup.uc'
RPCD_UC = OVERLAY / 'usr/share/rpcd/ucode/easywrt-backup.uc'
ACL_JSON = OVERLAY / 'usr/share/rpcd/acl.d/luci-app-cortex.json'


def discover_builds():
    seen = set()
    out = []
    candidates = []
    for pattern in ('ctest*/ucode', 'ucode-src/build*/ucode'):
        candidates.extend(sorted((ROOT / '.work').glob(pattern)))
    extra = os.environ.get('EASYWRT_UCODE_BINS', '')
    for item in extra.split(':'):
        if item:
            candidates.append(Path(item))
    if sys_ucode := shutil.which('ucode'):
        candidates.append(Path(sys_ucode))
    for p in candidates:
        rp = p.resolve()
        if rp in seen:
            continue
        if p.is_file() and (p.parent / 'fs.so').exists():
            seen.add(rp)
            out.append(p)
    return out


BUILDS = discover_builds()


class BackupAclAndSyntaxTest(unittest.TestCase):
    def test_acl_separates_read_and_write(self):
        acl = json.loads(ACL_JSON.read_text())['luci-app-cortex']
        self.assertEqual(acl['read']['ubus'].get('easywrt.backup'), ['list'])
        self.assertEqual(
            acl['write']['ubus'].get('easywrt.backup'),
            ['create', 'download', 'delete', 'inspect', 'restore'],
        )
        read_backup = acl['read']['ubus'].get('easywrt.backup', [])
        for method in ('create', 'download', 'delete', 'inspect', 'restore'):
            self.assertNotIn(method, read_backup)
        self.assertNotIn('/etc/easywrt-backups', json.dumps(acl['read']))
        self.assertNotIn('/usr/libexec/easywrt-backup', json.dumps(acl['read']))
        self.assertEqual(acl['write']['file']['/usr/libexec/easywrt-backup'], ['exec'])

    def test_recovery_hook_and_package_cleanup(self):
        init = (OVERLAY / 'etc/init.d/easywrt-backup-recover').read_text()
        self.assertIn('\nSTART=09\n', init)
        self.assertIn('mkdir -p /var/lock', init)
        self.assertIn('/etc/easywrt-backups/.recovery-result', init)
        no_marker = init.index('[ ! -e /etc/easywrt-backups/.restore-pending ]')
        self.assertLess(no_marker, init.index('mkdir -p /var/lock'))
        self.assertLess(no_marker, init.index('/etc/easywrt-backups/.recovery-result'))
        self.assertIn('disable >/dev/null 2>&1', init)
        deactivate = (ROOT / 'packaging/deactivate.sh').read_text()
        self.assertIn('.restore-pending', deactivate)
        self.assertIn('EASYWRT_PACKAGE_UPGRADE', deactivate)
        self.assertIn('pre-upgrade:', (ROOT / 'packaging/build-apk.sh').read_text())
        import importlib.util
        spec = importlib.util.spec_from_file_location('build_pilot', ROOT / 'packaging/build-pilot.py')
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        upgrade = mod.core_preinstall('upgrade', '1.0').decode()
        install = mod.core_preinstall('install', '1.0').decode()
        self.assertIn('EASYWRT_PACKAGE_UPGRADE=1', upgrade)
        self.assertIn('.restore-pending', upgrade)
        self.assertIn(')\nEASYWRT_PACKAGE_UPGRADE=1', upgrade)
        self.assertLess(upgrade.index('EASYWRT_PILOT_ACTION=upgrade'), upgrade.index(')\nEASYWRT_PACKAGE_UPGRADE=1'))
        self.assertNotIn('EASYWRT_PACKAGE_UPGRADE', install)

    def test_openwrt_2410_export_function_semicolons(self):
        src = BACKUP_UC.read_text()
        lines = src.splitlines()
        in_export_fn = False
        for i, line in enumerate(lines, 1):
            if line.startswith('export function '):
                in_export_fn = True
            elif in_export_fn and line.startswith('}'):
                self.assertEqual(
                    line.strip(),
                    '};',
                    f'cortex/backup.uc line {i} must end export function with "}};" for OpenWrt 24.10.5 ucode',
                )
                in_export_fn = False
        self.assertFalse(in_export_fn)


@unittest.skipUnless(BUILDS, 'requires local ucode build with fs.so')
class BackupUcodeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.backup_dir = self.base / 'easywrt-backups'
        self.sysupgrade_conf = self.base / 'sysupgrade.conf'
        self.keep_dir = self.base / 'keep.d'
        self.keep_dir.mkdir()
        self.sysupgrade_conf.write_text('# default config\n/etc/dropbear/\n')
        self.argv_log = self.base / 'sysupgrade.argv'
        self.fake_sysupgrade = self.base / 'fake-sysupgrade'
        self.archive = gzip.compress(b'hello\0world', mtime=0)
        self.make_sysupgrade(self.fake_sysupgrade, self.archive)

    def make_sysupgrade(self, path, payload=b'', exit_code=0, mode='0644'):
        fixture = path.with_suffix('.gz')
        fixture.write_bytes(payload)
        body = (
            '#!/bin/sh\n'
            'echo "Saving config files..."\n'
            f'printf \'%s\\n\' "$@" >> "{self.argv_log}"\n'
            'if [ "$1" = "-b" ] && [ -n "$2" ]; then\n'
            f'    if [ "{exit_code}" -ne 0 ]; then\n'
            '        printf "partial" > "$2"\n'
            f'        exit {exit_code}\n'
            '    fi\n'
            f'    cp "{fixture}" "$2" && chmod {mode} "$2" || exit 1\n'
            'fi\n'
            f'exit {exit_code}\n'
        )
        path.write_text(body)
        path.chmod(0o755)
        return path

    def base_opts(self, **overrides):
        opts = {
            'dir': str(self.backup_dir),
            'uid': os.getuid(),
            'sysupgrade': str(self.fake_sysupgrade),
            'sysupgrade_conf': str(self.sysupgrade_conf),
            'keep_dir': str(self.keep_dir),
            'free_kb': 4096,
            'now': 1798480000,
            'cmd_timeout': 0,
        }
        opts.update(overrides)
        return opts

    def run_uc(self, exe, expr, data=None):
        script = f"""
import * as backup from 'cortex.backup';
const DATA = {json.dumps(data if data is not None else {})};
const OUT = (() => {{
{expr}
}})();
printf('%J\\n', OUT);
"""
        proc = subprocess.run(
            [str(exe.resolve()), '-L', str(exe.resolve().parent / '*.so'), '-L', str(UCODE_DIR / '*.uc'), '-e', script],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            f'ucode ({exe}) failed (rc={proc.returncode}):\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}',
        )
        return json.loads(proc.stdout)

    def test_live_backup_and_snapshot_share_lock(self):
        lock = self.base / 'backup.lock'
        helper = self.base / 'helper'
        source = (OVERLAY / 'usr/libexec/easywrt-backup').read_text()
        source = source.replace('/var/lock/easywrt-backup.lock', str(lock))
        source = source.replace("DEFAULT_SYSUPGRADE, '-q', '-b'", f"'{self.fake_sysupgrade}', '-b'")
        if not Path('/proc/self/fd').exists():
            source = source.replace('/proc/self/fd/', '/dev/fd/')
        helper.write_text(source)
        for exe in BUILDS:
            cmd = [str(exe.resolve()), '-L', str(exe.resolve().parent / '*.so'), '-L', str(UCODE_DIR / '*.uc'), str(helper)]
            with lock.open('a') as hold:
                fcntl.flock(hold, fcntl.LOCK_EX)
                self.assertNotEqual(subprocess.run(cmd, check=False).returncode, 0)
                self.assertEqual(json.loads(subprocess.check_output([*cmd, 'create'])), {'ok': False, 'error': 'busy'})
            self.assertEqual(subprocess.check_output(cmd), self.archive)

    def test_rpcd_plugin_methods_and_args(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                res = self.run_uc(
                    exe,
                    f"""
let plugin = loadfile('{RPCD_UC}')();
let obj = plugin['easywrt.backup'];
return {{
    methods: sort(keys(obj)),
    create_args: sort(keys(obj.create.args ?? {{}})),
    download_args: sort(keys(obj.download.args ?? {{}})),
    delete_args: sort(keys(obj.delete.args ?? {{}})),
    inspect_args: sort(keys(obj.inspect.args ?? {{}})),
    restore_args: sort(keys(obj.restore.args ?? {{}})),
    has_list_args: exists(obj.list, 'args')
}};
""",
                )
                self.assertEqual(res['methods'], ['create', 'delete', 'download', 'inspect', 'list', 'restore'])
                self.assertEqual(res['create_args'], ['note'])
                self.assertEqual(res['download_args'], ['id'])
                self.assertEqual(res['delete_args'], ['id'])
                self.assertEqual(res['inspect_args'], ['id'])
                self.assertEqual(res['restore_args'], ['id'])
                self.assertFalse(res['has_list_args'])

    def test_create_list_download_delete_and_permissions(self):
        expected_bytes = self.archive
        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'life-{idx}'
                opts = self.base_opts(dir=str(bdir), now=1798480000)

                # Initial list before directory exists does not create directory
                empty = self.run_uc(exe, 'return backup.list(DATA.opts);', {'opts': opts})
                self.assertEqual(empty, {
                    'ok': True, 'snapshots': [], 'max_snapshots': 5, 'free_kb': 4096
                })
                self.assertFalse(bdir.exists())

                # Create snapshot with control characters and shell metacharacters in note
                note_in = '  Before\tVLAN\nchange $(touch /tmp/pwned)  '
                created = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': note_in}, 'opts': opts},
                )
                self.assertTrue(created['ok'], created)
                snap = created['snapshot']
                self.assertRegex(snap['id'], r'^[0-9]{8}-[0-9]{6}(-[0-9a-f]{4})?$')
                self.assertEqual(snap['created'], 1798480000)
                self.assertEqual(snap['size'], len(expected_bytes))
                self.assertEqual(snap['note'], 'Before VLAN change $(touch /tmp/pwned)')

                # Verify 0700 dir and 0600 files even when fake sysupgrade chmod'd 0644
                self.assertEqual(stat.S_IMODE(bdir.stat().st_mode), 0o700)
                tar_path = bdir / f"{snap['id']}.tar.gz"
                meta_path = bdir / f"{snap['id']}.meta"
                self.assertEqual(stat.S_IMODE(tar_path.stat().st_mode), 0o600)
                self.assertEqual(stat.S_IMODE(meta_path.stat().st_mode), 0o600)

                # Verify argv passed directly without shell interpolation
                argv_lines = self.argv_log.read_text().splitlines()
                self.assertEqual(argv_lines[-2], '-b')
                self.assertTrue(argv_lines[-1].startswith(str(bdir) + '/.tmp-'))

                # List returns ONLY non-secret metadata
                listed = self.run_uc(exe, 'return backup.list(DATA.opts);', {'opts': opts})
                self.assertTrue(listed['ok'])
                self.assertEqual(listed['max_snapshots'], 5)
                self.assertEqual(listed['free_kb'], 4096)
                self.assertEqual(len(listed['snapshots']), 1)
                self.assertEqual(set(listed['snapshots'][0].keys()), {'id', 'created', 'size', 'note'})
                self.assertEqual(listed['snapshots'][0]['id'], snap['id'])

                # Download returns base64 of exact binary archive
                dl = self.run_uc(
                    exe,
                    'return backup.download(DATA.args, DATA.opts);',
                    {'args': {'id': snap['id']}, 'opts': opts},
                )
                self.assertTrue(dl['ok'], dl)
                self.assertEqual(dl['filename'], f"backup-{snap['id']}.tar.gz")
                self.assertEqual(base64.b64decode(dl['data_b64']), expected_bytes)

                # Delete removes both archive and meta
                deleted = self.run_uc(
                    exe,
                    'return backup.remove(DATA.args, DATA.opts);',
                    {'args': {'id': snap['id']}, 'opts': opts},
                )
                self.assertEqual(deleted, {'ok': True})
                self.assertFalse(tar_path.exists())
                self.assertFalse(meta_path.exists())

                after = self.run_uc(exe, 'return backup.list(DATA.opts);', {'opts': opts})
                self.assertEqual(after['snapshots'], [])

                # Subsequent delete/download report not_found
                self.assertEqual(
                    self.run_uc(exe, 'return backup.download(DATA.args, DATA.opts);',
                                {'args': {'id': snap['id']}, 'opts': opts}),
                    {'ok': False, 'error': 'not_found'},
                )
                self.assertEqual(
                    self.run_uc(exe, 'return backup.remove(DATA.args, DATA.opts);',
                                {'args': {'id': snap['id']}, 'opts': opts}),
                    {'ok': False, 'error': 'not_found'},
                )

    def test_rotation_and_failed_sysupgrade_preserves_existing(self):
        fail_sysupgrade = self.make_sysupgrade(self.base / 'fail-sysupgrade', exit_code=1)
        empty_sysupgrade = self.make_sysupgrade(self.base / 'empty-sysupgrade')

        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'rot-{idx}'
                created_ids = []
                # Create 6 snapshots: 2 in the same second, then 4 later seconds
                timestamps = [1798480000, 1798480000, 1798480005, 1798480010, 1798480015, 1798480020]
                for i, ts in enumerate(timestamps):
                    res = self.run_uc(
                        exe,
                        'return backup.create(DATA.args, DATA.opts);',
                        {'args': {'note': f'snap-{i + 1}'}, 'opts': self.base_opts(dir=str(bdir), now=ts)},
                    )
                    self.assertTrue(res['ok'], res)
                    created_ids.append(res['snapshot']['id'])

                # Second snapshot at identical timestamp gets hex suffix
                self.assertTrue(re.match(r'^[0-9]{8}-[0-9]{6}-0001$', created_ids[1]), created_ids)

                # Only newest 5 kept; oldest archive + meta pruned
                listed = self.run_uc(exe, 'return backup.list(DATA.opts);', {'opts': self.base_opts(dir=str(bdir))})
                self.assertEqual([s['id'] for s in listed['snapshots']], list(reversed(created_ids[1:])))
                self.assertFalse((bdir / f'{created_ids[0]}.tar.gz').exists())
                self.assertFalse((bdir / f'{created_ids[0]}.meta').exists())

                stale = bdir / '.tmp-20261227-120000-abcdef012345.tar.gz'
                stale.write_bytes(b'partial')
                corrupt = self.make_sysupgrade(self.base / 'corrupt', self.archive[:-3])
                result = self.run_uc(exe, 'return backup.create({}, DATA.opts);',
                                     {'opts': self.base_opts(dir=str(bdir), sysupgrade=str(corrupt))})
                self.assertEqual(result['error'], 'sysupgrade_failed')
                self.assertFalse(stale.exists())

                # Failed sysupgrade MUST NOT prune any existing snapshot or leave tmp files
                failed = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': 'should-fail'},
                     'opts': self.base_opts(dir=str(bdir), now=1798480030, sysupgrade=str(fail_sysupgrade))},
                )
                self.assertFalse(failed['ok'])
                self.assertEqual(failed['error'], 'sysupgrade_failed')

                empty = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': 'should-fail-empty'},
                     'opts': self.base_opts(dir=str(bdir), now=1798480035, sysupgrade=str(empty_sysupgrade))},
                )
                self.assertFalse(empty['ok'])
                self.assertEqual(empty['error'], 'empty_archive')

                after = self.run_uc(exe, 'return backup.list(DATA.opts);', {'opts': self.base_opts(dir=str(bdir))})
                self.assertEqual([s['id'] for s in after['snapshots']], list(reversed(created_ids[1:])))
                self.assertEqual([p.name for p in bdir.glob('.tmp-*')], [])

    def test_low_space_refusal_and_real_free_space_probe(self):
        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'space-{idx}'
                low = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': 'low'}, 'opts': self.base_opts(dir=str(bdir), free_kb=511)},
                )
                self.assertEqual(low, {'ok': False, 'error': 'low_space', 'free_kb': 511, 'min_free_kb': 512})

                # 512 KiB free before writing a 1 KiB archive would dip below the 512 KiB reserve
                edge_low = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': 'edge-low'}, 'opts': self.base_opts(dir=str(bdir), free_kb=512)},
                )
                self.assertEqual(edge_low, {'ok': False, 'error': 'low_space', 'free_kb': 511, 'min_free_kb': 512})
                self.assertEqual(list(bdir.iterdir()), [])

                ok = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': 'enough'}, 'opts': self.base_opts(dir=str(bdir), free_kb=513)},
                )
                self.assertTrue(ok['ok'], ok)

                # Real statvfs / df probe on temp dir returns positive int
                real_free = self.run_uc(
                    exe,
                    'return backup.free_space_kb(DATA.dir, {});',
                    {'dir': str(bdir)},
                )
                self.assertIsInstance(real_free, int)
                self.assertGreater(real_free, 0)

    def test_post_write_free_space_check_discards_oversized_snapshot(self):
        # Stored gzip blocks add just enough overhead to round up to 550 KiB.
        big = gzip.compress(bytes(549 * 1024), compresslevel=0)
        big_sysupgrade = self.make_sysupgrade(self.base / 'big-sysupgrade', big)
        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'post-space-{idx}'
                opts = self.base_opts(dir=str(bdir), sysupgrade=str(big_sysupgrade))

                # 600 KiB free before, 550 KiB archive written -> 50 KiB left (< 512 KiB reserve)
                dyn_low = self.run_uc(
                    exe,
                    """
let readings = [600, 50];
let calls = 0;
let o = { ...DATA.opts, free_kb: () => readings[calls++] };
let res = backup.create(DATA.args, o);
return { res, calls };
""",
                    {'args': {'note': 'too-tight-dyn'}, 'opts': opts},
                )
                self.assertEqual(dyn_low['calls'], 2)
                self.assertEqual(
                    dyn_low['res'],
                    {'ok': False, 'error': 'low_space', 'free_kb': 50, 'min_free_kb': 512},
                )
                self.assertEqual(list(bdir.iterdir()), [])

                # Static free_kb=600 (simulating delayed flash accounting) also rejects 550 KiB archive
                static_low = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': 'too-tight-static'}, 'opts': {**opts, 'free_kb': 600}},
                )
                self.assertEqual(
                    static_low,
                    {'ok': False, 'error': 'low_space', 'free_kb': 50, 'min_free_kb': 512},
                )
                self.assertEqual(list(bdir.iterdir()), [])

                # Concurrent writer consumes space during sysupgrade (1200 -> 400 KiB) -> rejected
                concurrent_low = self.run_uc(
                    exe,
                    """
let readings = [1200, 400];
let calls = 0;
let o = { ...DATA.opts, free_kb: () => readings[calls++] };
let res = backup.create(DATA.args, o);
return { res, calls };
""",
                    {'args': {'note': 'concurrent-writer'}, 'opts': opts},
                )
                self.assertEqual(concurrent_low['calls'], 2)
                self.assertEqual(
                    concurrent_low['res'],
                    {'ok': False, 'error': 'low_space', 'free_kb': 400, 'min_free_kb': 512},
                )
                self.assertEqual(list(bdir.iterdir()), [])

                # 1200 KiB free before, 550 KiB archive written -> 650 KiB left (>= 512 KiB reserve) succeeds
                ok = self.run_uc(
                    exe,
                    """
let readings = [1200, 650];
let calls = 0;
let o = { ...DATA.opts, free_kb: () => readings[calls++] };
let res = backup.create(DATA.args, o);
return { res, calls };
""",
                    {'args': {'note': 'fits'}, 'opts': opts},
                )
                self.assertEqual(ok['calls'], 2)
                self.assertTrue(ok['res']['ok'], ok)
                self.assertEqual(ok['res']['snapshot']['size'], len(big))
                snap_id = ok['res']['snapshot']['id']
                self.assertEqual([p.name for p in bdir.glob('.tmp-*')], [])

                # Subsequent post-write low_space rejection preserves existing snapshot and leaves no temp files
                second_low = self.run_uc(
                    exe,
                    """
let readings = [600, 50];
let calls = 0;
let o = { ...DATA.opts, now: 1798480010, free_kb: () => readings[calls++] };
return backup.create(DATA.args, o);
""",
                    {'args': {'note': 'second-low'}, 'opts': opts},
                )
                self.assertEqual(
                    second_low,
                    {'ok': False, 'error': 'low_space', 'free_kb': 50, 'min_free_kb': 512},
                )
                self.assertEqual([p.name for p in bdir.glob('.tmp-*')], [])
                listed = self.run_uc(exe, 'return backup.list(DATA.opts);', {'opts': opts})
                self.assertEqual([s['id'] for s in listed['snapshots']], [snap_id])

    def make_archive(self, entries, compress=True):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode='w:gz' if compress else 'w') as tf:
            for item in entries:
                if len(item) == 3 and item[2] == 'dir':
                    info = tarfile.TarInfo(item[0])
                    info.type = tarfile.DIRTYPE
                    info.mode = 0o755
                    tf.addfile(info)
                    continue
                name, data = item[0], item[1]
                info = tarfile.TarInfo(name)
                if data == 'SYMLINK':
                    info.type = tarfile.SYMTYPE
                    info.linkname = '/etc/shadow'
                    tf.addfile(info)
                elif isinstance(data, tuple) and data[0] == 'SYMLINK':
                    info.type = tarfile.SYMTYPE
                    info.linkname = data[1]
                    tf.addfile(info)
                elif data == 'HARDLINK':
                    info.type = tarfile.LNKTYPE
                    info.linkname = 'etc/config/system'
                    tf.addfile(info)
                elif isinstance(data, tuple) and data[0] == 'HARDLINK':
                    info.type = tarfile.LNKTYPE
                    info.linkname = data[1]
                    tf.addfile(info)
                elif data == 'FIFO':
                    info.type = tarfile.FIFOTYPE
                    tf.addfile(info)
                elif data in ('CHAR', 'BLOCK'):
                    info.type = tarfile.CHRTYPE if data == 'CHAR' else tarfile.BLKTYPE
                    info.devmajor = 1
                    info.devminor = 3
                    tf.addfile(info)
                else:
                    assert isinstance(data, (bytes, bytearray))
                    info.size = len(data)
                    info.mode = 0o644
                    tf.addfile(info, io.BytesIO(data))
        return buf.getvalue()

    def good_archive(self, address='192.168.8.1', extra=None):
        network = (
            "config interface 'loopback'\n\toption device 'lo'\n\toption proto 'static'\n"
            "\toption ipaddr '127.0.0.1'\n\n"
            "config interface 'lan'\n\toption device 'br-lan'\n\toption proto 'static'\n"
            f"\toption ipaddr '{address}'\n\toption netmask '255.255.255.0'\n"
        ).encode()
        entries = [
            ('etc/', None, 'dir'),
            ('etc/config/', None, 'dir'),
            ('etc/config/network', network),
            ('etc/config/system', b"config system\n\toption hostname 'router'\n"),
        ]
        if extra:
            entries.extend(extra)
        return self.make_archive(entries)

    def make_restore_tools(self, fail_restore_times=0, fail_backup=False, backup_payload=None):
        if backup_payload is None:
            backup_payload = self.good_archive()
        work = Path(tempfile.mkdtemp(dir=self.base))
        fixture = work / 'restore-backup-fixture.tar.gz'
        fixture.write_bytes(backup_payload)
        restore_log = work / 'restore.log'
        reboot_log = work / 'reboot.log'
        count = work / 'restore.count'
        script = (
            '#!/bin/sh\n'
            f'printf \'%s\\n\' "$@" >> "{self.argv_log}"\n'
            'if [ "$1" = "-b" ]; then\n'
            f'  if [ "{1 if fail_backup else 0}" = "1" ]; then exit 1; fi\n'
            f'  cp "{fixture}" "$2" && chmod 600 "$2" || exit 1\n'
            '  exit 0\n'
            'fi\n'
            'if [ "$1" = "-r" ]; then\n'
            f'  printf \'%s\\n\' "$2" >> "{restore_log}"\n'
            f'  n=$(cat "{count}" 2>/dev/null || echo 0)\n'
            f'  n=$((n + 1)); echo "$n" > "{count}"\n'
            f'  if [ "$n" -le {fail_restore_times} ]; then exit 1; fi\n'
            '  exit 0\n'
            'fi\n'
            'exit 1\n'
        )
        sysup = work / 'restore-sysupgrade'
        sysup.write_text(script)
        sysup.chmod(0o755)
        reboot = work / 'fake-reboot'
        reboot.write_text(f'#!/bin/sh\necho reboot >> "{reboot_log}"\n')
        reboot.chmod(0o755)
        return sysup, reboot, restore_log, reboot_log

    def wait_for_reboot(self, reboot_log, timeout=5):
        deadline = time.time() + timeout
        while time.time() < deadline and not (reboot_log.exists() and reboot_log.read_text().strip()):
            time.sleep(0.05)
        self.assertTrue(reboot_log.exists(), 'reboot was not scheduled')

    def restore_opts(self, sysup, reboot, bdir, **overrides):
        tmp_dir = self.base / 'tmp'
        tmp_dir.mkdir(exist_ok=True)
        root = self.base / 'restore-root'
        root.mkdir(exist_ok=True)
        default_init = self.base / 'recovery-init-default'
        if not default_init.exists():
            default_init.write_text('#!/bin/sh\nexit 0\n')
            default_init.chmod(0o755)
        opts = self.base_opts(
            dir=str(bdir), sysupgrade=str(sysup), reboot=str(reboot),
            reboot_delay=0, tmp_dir=str(tmp_dir), restore_timeout=0,
            model='test,board', model_name='Test Board', version='OpenWrt 24.10.5',
            recovery_init=str(default_init),
        )
        opts.update(overrides)
        return opts

    def create_for_restore(self, exe, archive, opts, now=1798480000, note='seed'):
        fixture = self.base / 'seed-fixture.tar.gz'
        fixture.write_bytes(archive)
        seed = self.base / 'seed-sysupgrade'
        seed.write_text(f'#!/bin/sh\nif [ "$1" = "-b" ]; then cp "{fixture}" "$2" && chmod 600 "$2"; exit 0; fi\nexit 1\n')
        seed.chmod(0o755)
        seed_opts = dict(opts, sysupgrade=str(seed), now=now)
        res = self.run_uc(exe, 'return backup.create(DATA.args, DATA.opts);',
                          {'args': {'note': note}, 'opts': seed_opts})
        self.assertTrue(res['ok'], res)
        return res['snapshot']

    def seed_restore_status(self, opts, token, snap_id, **overrides):
        status = {'token': token, 'id': snap_id, 'started': int(time.time()), 'done': False,
                  'ok': None, 'phase': 'preparing', 'backup_id': None, 'changed': False,
                  'rolled_back': None, 'restored': False, 'reboot': False, 'error': None,
                  'pid': None}
        status.update(overrides)
        path = Path(opts['status_file'])
        path.write_text(json.dumps(status))
        path.chmod(0o600)

    def test_create_records_router_model_and_version(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / 'meta-model'
                opts = self.base_opts(
                    dir=str(bdir), model='test,board', model_name='Test Board',
                    version='OpenWrt 24.10.5',
                )
                created = self.run_uc(exe, 'return backup.create(DATA.args, DATA.opts);',
                                      {'args': {'note': 'with model'}, 'opts': opts})
                self.assertTrue(created['ok'], created)
                meta = json.loads((bdir / f"{created['snapshot']['id']}.meta").read_text())
                self.assertEqual(meta['model'], 'test,board')
                self.assertEqual(meta['model_name'], 'Test Board')
                self.assertEqual(meta['version'], 'OpenWrt 24.10.5')

    def test_inspect_and_restore_apply_fresh_backup_and_reboot(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                self.argv_log.unlink(missing_ok=True)
                bdir = self.base / f'restore-ok-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)

                inspected = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                        {'args': {'id': snap['id']}, 'opts': opts})
                self.assertTrue(inspected['ok'], inspected)
                info = inspected['snapshot']
                self.assertEqual(info['model'], 'test,board')
                self.assertEqual(info['model_name'], 'Test Board')
                self.assertEqual(info['version'], 'OpenWrt 24.10.5')
                self.assertEqual(info['address'], '192.168.8.1')
                self.assertIn('etc/config/network', info['files'])
                self.assertIn('etc/config/system', info['files'])
                self.assertEqual(info['created'], 1798480000)
                self.assertGreater(info['size'], 0)

                for bad in ('../etc/passwd', '/etc/shadow', 'x', '', '20250101-000000.tar.gz'):
                    self.assertEqual(
                        self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                    {'args': {'id': bad}, 'opts': opts}),
                        {'ok': False, 'error': 'invalid_id'}, bad)
                    self.assertEqual(
                        self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                    {'args': {'id': bad}, 'opts': opts}),
                        {'ok': False, 'error': 'invalid_id'}, bad)

                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertTrue(res['ok'], res)
                self.assertTrue(res['reboot'])
                backup_id = res['backup_id']
                self.assertNotEqual(backup_id, snap['id'])
                self.assertTrue((bdir / f'{backup_id}.tar.gz').exists())
                fresh_meta = json.loads((bdir / f'{backup_id}.meta').read_text())
                self.assertEqual(fresh_meta['note'], 'Before restore')
                self.assertEqual(fresh_meta['model'], 'test,board')

                argv = self.argv_log.read_text().splitlines()
                backup_at = max(i for i, line in enumerate(argv) if line == '-b')
                restore_at = next(i for i, line in enumerate(argv) if line == '-r')
                self.assertLess(backup_at, restore_at, argv)
                restored_path = argv[restore_at + 1]
                self.assertTrue(restored_path.startswith(str(self.base / 'tmp') + '/easywrt-restore-'))
                self.assertFalse(Path(restored_path).exists(), 'temp restore copy was not removed')
                self.assertEqual(list((self.base / 'tmp').iterdir()), [])
                self.assertEqual(restore_log.read_text().splitlines(), [restored_path])

                self.wait_for_reboot(reboot_log)

    def test_restore_failure_rolls_back_and_keeps_fresh_snapshot(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'restore-fail-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools(fail_restore_times=1)
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertFalse(res['ok'], res)
                self.assertEqual(res['error'], 'restore_failed')
                self.assertTrue(res['rolled_back'])
                backup_id = res['backup_id']
                self.assertTrue((bdir / f'{backup_id}.tar.gz').exists())
                calls = restore_log.read_text().splitlines()
                self.assertEqual(len(calls), 2, calls)
                self.assertTrue(calls[0].startswith(str(self.base / 'tmp') + '/easywrt-restore-'))
                self.assertEqual(calls[1], str(bdir / f'{backup_id}.tar.gz'))
                self.assertFalse(Path(calls[0]).exists())
                self.assertFalse(reboot_log.exists())

    def test_restore_failure_reports_when_rollback_also_fails(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'restore-fail2-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools(fail_restore_times=99)
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertEqual(res['error'], 'restore_failed')
                self.assertFalse(res['rolled_back'])
                self.assertTrue((bdir / f"{res['backup_id']}.tar.gz").exists())
                self.assertEqual(len(restore_log.read_text().splitlines()), 2)
                self.assertFalse(reboot_log.exists())

    def test_restore_timeout_stops_child_processes_before_rollback(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'restore-tree-{exe.parent.name}'
                work = self.base / f'restore-tree-tools-{exe.parent.name}'
                work.mkdir()
                restore_log = work / 'restore.log'
                count = work / 'count'
                marker = work / 'late-write'
                fixture = work / 'fixture.tar.gz'
                fixture.write_bytes(self.good_archive())
                sysup = work / 'sysupgrade'
                sysup.write_text(
                    '#!/bin/sh\n'
                    'if [ "$1" = "-b" ]; then\n'
                    f'  cp "{fixture}" "$2" && chmod 600 "$2" || exit 1\n'
                    '  exit 0\n'
                    'fi\n'
                    'if [ "$1" = "-r" ]; then\n'
                    f'  printf \'%s\\n\' "$2" >> "{restore_log}"\n'
                    f'  n=$(cat "{count}" 2>/dev/null || echo 0)\n'
                    f'  n=$((n + 1)); echo "$n" > "{count}"\n'
                    '  if [ "$n" -eq 1 ]; then\n'
                    f'    (sleep 1.3; echo late > "{marker}") &\n'
                    '    sleep 10\n'
                    '    exit 1\n'
                    '  fi\n'
                    '  exit 0\n'
                    'fi\n'
                    'exit 1\n'
                )
                sysup.chmod(0o755)
                reboot = work / 'reboot'
                reboot.write_text('#!/bin/sh\nexit 0\n')
                reboot.chmod(0o755)
                opts = self.restore_opts(sysup, reboot, bdir, restore_timeout=100)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertEqual(res['error'], 'restore_failed', res)
                self.assertTrue(res['rolled_back'])
                time.sleep(0.6)
                self.assertFalse(marker.exists(), 'restore child kept writing during rollback')
                self.assertEqual(len(restore_log.read_text().splitlines()), 2)

    def test_restore_success_does_not_wait_for_timeout_watchdog(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'restore-fast-{exe.parent.name}'
                work = self.base / f'restore-fast-tools-{exe.parent.name}'
                work.mkdir()
                fixture = work / 'fixture.tar.gz'
                fixture.write_bytes(self.good_archive())
                sysup = work / 'sysupgrade'
                sysup.write_text(
                    '#!/bin/sh\n'
                    'if [ "$1" = "-b" ]; then\n'
                    f'  cp "{fixture}" "$2" && chmod 600 "$2" || exit 1\n'
                    '  exit 0\n'
                    'fi\n'
                    'exit 0\n'
                )
                sysup.chmod(0o755)
                reboot = work / 'reboot'
                reboot.write_text('#!/bin/sh\nexit 0\n')
                reboot.chmod(0o755)
                opts = self.restore_opts(sysup, reboot, bdir, restore_timeout=5000)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                started = time.monotonic()
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                elapsed = time.monotonic() - started
                self.assertTrue(res['ok'], res)
                self.assertLess(elapsed, 3, 'restore waited for the timeout watchdog')

    def test_restore_failure_runs_rollback_without_addon_lock_conflict(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'restore-newfile-{exe.parent.name}'
                work = self.base / f'restore-newfile-tools-{exe.parent.name}'
                work.mkdir()
                root = work / 'root'
                restore_log = work / 'restore.log'
                count = work / 'count'
                fresh = work / 'fresh.tar.gz'
                fresh.write_bytes(self.good_archive())
                sysup = work / 'sysupgrade'
                sysup.write_text(
                    '#!/bin/sh\n'
                    'if [ "$1" = "-b" ]; then\n'
                    f'  cp "{fresh}" "$2" && chmod 600 "$2" || exit 1\n'
                    '  exit 0\n'
                    'fi\n'
                    'if [ "$1" = "-r" ]; then\n'
                    f'  printf \'%s\\n\' "$2" >> "{restore_log}"\n'
                    f'  n=$(cat "{count}" 2>/dev/null || echo 0)\n'
                    f'  n=$((n + 1)); echo "$n" > "{count}"\n'
                    '  if [ "$n" -eq 1 ]; then\n'
                    f'    mkdir -p "{root}/etc/config"\n'
                    f'    echo created > "{root}/etc/config/oldservice"\n'
                    f'    cat "{bdir}/.addon-lock/owner" > "{work}/owner"\n'
                    '    exit 1\n'
                    '  fi\n'
                    '  exit 0\n'
                    'fi\n'
                    'exit 1\n'
                )
                sysup.chmod(0o755)
                reboot = work / 'reboot'
                reboot.write_text('#!/bin/sh\nexit 0\n')
                reboot.chmod(0o755)
                opts = self.restore_opts(sysup, reboot, bdir)
                opts['status_file'] = str(work / 'status.json')
                archive = self.good_archive(extra=[('etc/config/oldservice', b'old')])
                snap = self.create_for_restore(exe, archive, opts)
                self.seed_restore_status(opts, 'tok', snap['id'])
                res = self.run_uc(exe, 'return backup.run_restore_job(DATA.token, DATA.id, DATA.opts);',
                                  {'token': 'tok', 'id': snap['id'], 'opts': opts})
                self.assertEqual(res['error'], 'restore_failed', res)
                self.assertTrue(res['rolled_back'], res)
                self.assertEqual(len(restore_log.read_text().splitlines()), 2)
                owner = (work / 'owner').read_text().strip()
                self.assertRegex(owner, r'^addon:[0-9]+:backup_restore$')

    def test_restore_reports_reboot_failure(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'restore-noreboot-{exe.parent.name}'
                work = self.base / f'restore-noreboot-tools-{exe.parent.name}'
                work.mkdir()
                fixture = work / 'fixture.tar.gz'
                fixture.write_bytes(self.good_archive())
                reboot = work / 'reboot'
                reboot.write_text('#!/bin/sh\nexit 0\n')
                reboot.chmod(0o755)
                sysup = work / 'sysupgrade'
                sysup.write_text(
                    '#!/bin/sh\n'
                    'if [ "$1" = "-b" ]; then\n'
                    f'  cp "{fixture}" "$2" && chmod 600 "$2" || exit 1\n'
                    '  exit 0\n'
                    'fi\n'
                    'if [ "$1" = "-r" ]; then\n'
                    f'  rm -f "{reboot}"\n'
                    '  exit 0\n'
                    'fi\n'
                    'exit 1\n'
                )
                sysup.chmod(0o755)
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertEqual(res['error'], 'reboot_failed', res)
                self.assertTrue(res['restored'], res)
                self.assertTrue(res['backup_id'], res)

    def test_restore_stops_before_apply_when_fresh_snapshot_fails(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'restore-nobackup-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools(fail_backup=True)
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertFalse(res['ok'], res)
                self.assertEqual(res['error'], 'snapshot_failed')
                self.assertFalse(restore_log.exists())
                self.assertFalse(reboot_log.exists())
                self.assertEqual(list((self.base / 'tmp').iterdir()), [])

    def test_restore_refuses_missing_recovery_init_before_marking(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'no-recovery-init-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                missing = self.base / 'absent-recovery-init'
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': dict(opts, recovery_init=str(missing))})
                self.assertEqual(res, {'ok': False, 'error': 'recovery_unavailable'})
                self.assertFalse((bdir / '.restore-pending').exists())
                self.assertFalse(restore_log.exists())
                self.assertFalse(reboot_log.exists())

    def test_restore_validates_fresh_snapshot_before_marking(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'fresh-invalid-{exe.parent.name}'
                bad = self.good_archive(extra=[('etc/fifo', 'FIFO')])
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools(backup_payload=bad)
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertEqual(res, {'ok': False, 'error': 'unsafe_archive'})
                self.assertFalse((bdir / '.restore-pending').exists())
                self.assertFalse(restore_log.exists())
                self.assertFalse(reboot_log.exists())

    def test_inspect_rejects_oversized_unpacked_archive(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'unpacked-cap-{exe.parent.name}'
                sysup, reboot, _, _ = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                archive = self.good_archive(extra=[('etc/big', b'x' * 10000)])
                snap = self.create_for_restore(exe, archive, opts)
                ok = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                 {'args': {'id': snap['id']}, 'opts': dict(opts, max_unpacked_bytes=5000)})
                self.assertEqual(ok.get('error'), 'unsafe_archive', ok)
                fine = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                   {'args': {'id': snap['id']}, 'opts': dict(opts, max_unpacked_bytes=100000)})
                self.assertTrue(fine['ok'], fine)

    def test_inspect_allows_symlinks_and_long_names(self):
        archive = self.good_archive(extra=[
            ('etc/collectd.conf', ('SYMLINK', '/var/etc/collectd.conf')),
            ('etc/localtime', ('SYMLINK', '/usr/share/zoneinfo/Asia/Kolkata')),
            ('etc/' + 'n' * 120, b'x')])
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'symlink-ok-{exe.parent.name}'
                if bdir.exists():
                    shutil.rmtree(bdir)
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, archive, opts)
                res = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertTrue(res['ok'], res)
                self.assertIn('etc/collectd.conf', res['snapshot']['files'])
                self.assertIn('etc/' + 'n' * 120, res['snapshot']['files'])

    def test_restore_refuses_bad_archives(self):
        valid = self.good_archive()
        cases = [
            ('absolute', self.make_archive([('/etc/config/system', b'x')]), 'unsafe_archive'),
            ('dotdot', self.make_archive([('etc/config/../../../tmp/pwn', b'x')]), 'unsafe_archive'),
            ('dotdot_middle', self.make_archive([('etc/config/../shadow', b'x')]), 'unsafe_archive'),
            ('newline', self.make_archive([('etc/config/bad\nname', b'x')]), 'unsafe_archive'),
            ('no_etc', self.make_archive([('tmp/only', b'x')]), 'invalid_archive'),
            ('empty_tar', self.make_archive([]), 'invalid_archive'),
            ('not_gzip', self.make_archive([('etc/config/system', b'x')], compress=False), 'invalid_archive'),
            ('garbage', b'not an archive at all', 'invalid_archive'),
            ('truncated_gzip', valid[:len(valid) // 2], 'invalid_archive'),
            ('html', b'<html>not a backup</html>', 'invalid_archive'),
        ]
        for exe in BUILDS:
            for idx, (name, archive, expected) in enumerate(cases):
                with self.subTest(ucode=exe.parent.name, case=name):
                    bdir = self.base / f'hostile-{idx}'
                    if bdir.exists():
                        shutil.rmtree(bdir)
                    sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                    opts = self.restore_opts(sysup, reboot, bdir)
                    snap = self.create_for_restore(exe, self.good_archive(), opts)
                    tar_path = bdir / f"{snap['id']}.tar.gz"
                    tar_path.write_bytes(archive)
                    tar_path.chmod(0o600)
                    inspected = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                            {'args': {'id': snap['id']}, 'opts': opts})
                    self.assertFalse(inspected['ok'], inspected)
                    self.assertEqual(inspected['error'], expected, name)
                    res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                      {'args': {'id': snap['id']}, 'opts': opts})
                    self.assertFalse(res['ok'], res)
                    self.assertEqual(res['error'], expected, name)
                    self.assertFalse(restore_log.exists(), f'{name} reached sysupgrade')
                    self.assertEqual(list((self.base / 'tmp').iterdir()), [])
                    self.assertFalse(reboot_log.exists())

    def test_restore_refuses_model_mismatch_missing_meta_size_and_perms(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'model-check-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                other = dict(opts, model='other,board', model_name='Other Board')
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': other})
                self.assertEqual(res, {'ok': False, 'error': 'model_mismatch', 'model': 'test,board', 'current': 'other,board'})
                inspected = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                        {'args': {'id': snap['id']}, 'opts': other})
                self.assertEqual(inspected['error'], 'model_mismatch')
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']},
                                   'opts': dict(opts, model='', board_json=str(self.base / 'nope'), board_name=str(self.base / 'nope'))})
                self.assertEqual(res['error'], 'model_unavailable')

                meta_path = bdir / f"{snap['id']}.meta"
                meta_path.write_text(json.dumps({'created': 1798480000, 'note': 'old'}))
                meta_path.chmod(0o600)
                self.assertEqual(
                    self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                {'args': {'id': snap['id']}, 'opts': opts})['error'],
                    'model_unknown')
                self.assertEqual(
                    self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                {'args': {'id': snap['id']}, 'opts': opts})['error'],
                    'model_unknown')

                small = dict(opts, max_restore_bytes=10)
                self.assertEqual(
                    self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                {'args': {'id': snap['id']}, 'opts': small})['error'],
                    'too_large')

                meta_path.write_text(json.dumps({'created': 1798480000, 'note': 'seed', 'model': 'test,board'}))
                meta_path.chmod(0o600)
                tar_path = bdir / f"{snap['id']}.tar.gz"
                tar_path.chmod(0o640)
                self.assertEqual(
                    self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                {'args': {'id': snap['id']}, 'opts': opts}),
                    {'ok': False, 'error': 'invalid_file'})
                tar_path.chmod(0o600)

                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': dict(opts, reboot=str(self.base / 'nope'))})
                self.assertEqual(res, {'ok': False, 'error': 'reboot_missing'})
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': dict(opts, sysupgrade=str(self.base / 'nope'))})
                self.assertEqual(res, {'ok': False, 'error': 'sysupgrade_missing'})
                self.assertFalse(restore_log.exists())
                self.assertFalse(reboot_log.exists())
                self.assertEqual(list((self.base / 'tmp').iterdir()), [])

    def test_inspect_reads_lan_address_variants(self):
        cases = [
            ('option_prefix', "config interface 'lan'\n\toption proto 'static'\n\toption ipaddr '192.168.8.1/24'\n", '192.168.8.1'),
            ('list_ipaddr', "config interface 'lan'\n\toption proto 'static'\n\tlist ipaddr '192.168.8.2'\n", '192.168.8.2'),
            ('list_prefix', "config interface 'lan'\n\toption proto 'static'\n\tlist ipaddr '192.168.8.3/24'\n", '192.168.8.3'),
            ('bad_prefix', "config interface 'lan'\n\toption proto 'static'\n\toption ipaddr '192.168.8.1/33'\n", ''),
            ('bad_octet', "config interface 'lan'\n\toption proto 'static'\n\toption ipaddr '192.168.8.300'\n", ''),
            ('dhcp', "config interface 'lan'\n\toption proto 'dhcp'\n\toption ipaddr '192.168.8.1'\n", ''),
            ('other_iface', "config interface 'wan'\n\toption proto 'static'\n\toption ipaddr '10.0.0.1'\n", ''),
        ]
        for exe in BUILDS:
            for idx, (name, network, expected) in enumerate(cases):
                with self.subTest(ucode=exe.parent.name, case=name):
                    bdir = self.base / f'addr-{exe.parent.name}-{idx}'
                    if bdir.exists():
                        shutil.rmtree(bdir)
                    sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                    opts = self.restore_opts(sysup, reboot, bdir)
                    archive = self.make_archive([
                        ('etc/', None, 'dir'),
                        ('etc/config/', None, 'dir'),
                        ('etc/config/network', network.encode()),
                        ('etc/config/system', b"config system\n\toption hostname 'router'\n"),
                    ])
                    snap = self.create_for_restore(exe, archive, opts)
                    res = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                      {'args': {'id': snap['id']}, 'opts': opts})
                    self.assertTrue(res['ok'], res)
                    self.assertEqual(res['snapshot']['address'], expected, name)

    def test_restore_keeps_recovery_hook_off_before_marker(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'hook-before-busy-{exe.parent.name}'
                sysup, reboot, _, _ = self.make_restore_tools()
                init = self.base / f'hook-busy-init-{exe.parent.name}'
                log = self.base / f'hook-busy-init-{exe.parent.name}.log'
                init.write_text(f'#!/bin/sh\necho "$@" >> "{log}"\nexit 0\n')
                init.chmod(0o755)
                opts = self.restore_opts(sysup, reboot, bdir, recovery_init=str(init))
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                busy = self.run_uc(exe, """
let fs = require('fs');
let hold = fs.open(DATA.opts.dir, 're');
let locked = hold.lock('xn');
let o = { ...DATA.opts };
let res = backup.restore(DATA.args, o);
hold.close();
return { locked, res };
""", {'args': {'id': snap['id']}, 'opts': opts})
                self.assertTrue(busy['locked'])
                self.assertEqual(busy['res'], {'ok': False, 'error': 'busy'})
                self.assertFalse(log.exists())

                bdir2 = self.base / f'hook-before-snapshot-{exe.parent.name}'
                sysup2, reboot2, _, _ = self.make_restore_tools(fail_backup=True)
                init2 = self.base / f'hook-snapshot-init-{exe.parent.name}'
                log2 = self.base / f'hook-snapshot-init-{exe.parent.name}.log'
                init2.write_text(f'#!/bin/sh\necho "$@" >> "{log2}"\nexit 0\n')
                init2.chmod(0o755)
                opts2 = self.restore_opts(sysup2, reboot2, bdir2, recovery_init=str(init2))
                snap2 = self.create_for_restore(exe, self.good_archive(), opts2)
                res2 = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                   {'args': {'id': snap2['id']}, 'opts': opts2})
                self.assertEqual(res2['error'], 'snapshot_failed')
                self.assertNotIn('enable', log2.read_text().splitlines())
                self.assertFalse((bdir2 / '.restore-pending').exists())

    def test_restore_refuses_when_pending_marker_exists(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'restore-pending-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                marker = bdir / '.restore-pending'
                marker.write_text(json.dumps({'id': snap['id'], 'fresh': snap['id'],
                                              'started': int(time.time()),
                                              'version': 'OpenWrt 24.10.5', 'attempts': 0}))
                marker.chmod(0o600)
                before = sorted(p.name for p in bdir.glob('*.tar.gz'))
                inspected = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                        {'args': {'id': snap['id']}, 'opts': opts})
                self.assertEqual(inspected, {'ok': False, 'error': 'recovery_needed'})
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertEqual(res, {'ok': False, 'error': 'recovery_needed'})
                self.assertTrue(marker.exists())
                self.assertEqual(sorted(p.name for p in bdir.glob('*.tar.gz')), before)
                self.assertFalse(restore_log.exists())
                self.assertFalse(reboot_log.exists())

    def test_restore_allows_and_replaces_exhausted_marker(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'restore-exhausted-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts, now=1798480000)
                safety = self.create_for_restore(exe, self.good_archive(), opts, now=1798480001)
                marker = bdir / '.restore-pending'
                marker.write_text(json.dumps({'id': safety['id'], 'fresh': safety['id'],
                                              'started': int(time.time()),
                                              'version': 'OpenWrt 24.10.5', 'attempts': 2}))
                marker.chmod(0o600)
                inspected = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                        {'args': {'id': snap['id']}, 'opts': opts})
                self.assertTrue(inspected['ok'], inspected)
                removed = self.run_uc(exe, 'return backup.remove(DATA.args, DATA.opts);',
                                      {'args': {'id': safety['id']}, 'opts': opts})
                self.assertEqual(removed, {'ok': True})
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertTrue(res['ok'], res)
                self.assertFalse(marker.exists())
                self.assertTrue(restore_log.exists())
                self.wait_for_reboot(reboot_log)

    def test_restore_preparation_failure_keeps_saved_snapshots(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'restore-keep-snaps-{exe.parent.name}'
                bad = self.good_archive(extra=[('etc/fifo', 'FIFO')])
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools(backup_payload=bad)
                opts = self.restore_opts(sysup, reboot, bdir, max_snapshots=5)
                snaps = [self.create_for_restore(exe, self.good_archive(), opts, now=1798480000 + i)
                         for i in range(5)]
                before = sorted(p.name for p in bdir.glob('*.tar.gz'))
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snaps[0]['id']}, 'opts': opts})
                self.assertEqual(res, {'ok': False, 'error': 'unsafe_archive'})
                self.assertEqual(sorted(p.name for p in bdir.glob('*.tar.gz')), before)
                self.assertFalse((bdir / '.restore-pending').exists())
                self.assertFalse(restore_log.exists())

    def test_restore_refuses_when_unpacked_data_exceeds_free_space(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'restore-low-space-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                before = sorted(p.name for p in bdir.glob('*.tar.gz'))
                out = self.run_uc(exe, """
let readings = [4096, 4096, 512];
let calls = 0;
let o = { ...DATA.opts, free_kb: () => readings[calls++] };
let res = backup.restore(DATA.args, o);
return { res, calls };
""", {'args': {'id': snap['id']}, 'opts': opts})
                res = out['res']
                self.assertFalse(res['ok'], res)
                self.assertEqual(res['error'], 'low_space')
                self.assertEqual(res['free_kb'], 512)
                self.assertEqual(res['min_free_kb'], 512)
                self.assertEqual(sorted(p.name for p in bdir.glob('*.tar.gz')), before)
                self.assertFalse((bdir / '.restore-pending').exists())
                self.assertFalse(restore_log.exists())

    def test_restore_keeps_target_and_prunes_oldest_other(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'prune-{exe.parent.name}'
                if bdir.exists():
                    shutil.rmtree(bdir)
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir, now=1798480200)
                snaps = [
                    self.create_for_restore(exe, self.good_archive(), opts,
                                            now=1798480000 + i, note=f'snap-{i}')
                    for i in range(5)
                ]
                target = snaps[0]['id']
                inspected = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                        {'args': {'id': target}, 'opts': opts})
                self.assertTrue(inspected['ok'], inspected)
                self.assertEqual(inspected['snapshot']['prune']['id'], snaps[1]['id'])

                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': target}, 'opts': opts})
                self.assertTrue(res['ok'], res)
                self.wait_for_reboot(reboot_log)
                self.assertNotEqual(res['backup_id'], target)
                ids = sorted(p.name[:-len('.tar.gz')] for p in bdir.glob('*.tar.gz'))
                self.assertEqual(len(ids), 5)
                self.assertIn(target, ids)
                self.assertIn(res['backup_id'], ids)
                self.assertNotIn(snaps[1]['id'], ids)
                for s in snaps[2:]:
                    self.assertIn(s['id'], ids)

    def test_default_download_size_cap_fits_ubus_limit(self):
        cap = 700 * 1024
        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'dlcap-{idx}'
                bdir.mkdir(mode=0o700)
                bdir.chmod(0o700)
                opts = self.base_opts(dir=str(bdir))

                exported_cap = self.run_uc(exe, 'return backup.MAX_DOWNLOAD_BYTES;')
                self.assertEqual(exported_cap, cap)

                # Archive at exact 700 KiB cap succeeds and stays well below ubus's 1 MiB message limit
                ok_id = '20261228-130000'
                ok_payload = b'\x1f\x8b\x08\x00' + (b'\x5a' * (cap - 4))
                ok_path = bdir / f'{ok_id}.tar.gz'
                ok_path.write_bytes(ok_payload)
                ok_path.chmod(0o600)
                dl_ok = self.run_uc(
                    exe,
                    'return backup.download(DATA.args, DATA.opts);',
                    {'args': {'id': ok_id}, 'opts': opts},
                )
                self.assertTrue(dl_ok['ok'], dl_ok)
                self.assertLess(len(dl_ok['data_b64']), 1024 * 1024)
                self.assertEqual(base64.b64decode(dl_ok['data_b64']), ok_payload)

                # Archive over 700 KiB (including 768 KiB) returns too_large instead of blowing ubus limit
                for over_id, size in (
                    ('20261228-130001', cap + 1),
                    ('20261228-130002', 768 * 1024),
                ):
                    over_path = bdir / f'{over_id}.tar.gz'
                    over_path.write_bytes(b'x' * size)
                    over_path.chmod(0o600)
                    dl_err = self.run_uc(
                        exe,
                        'return backup.download(DATA.args, DATA.opts);',
                        {'args': {'id': over_id}, 'opts': opts},
                    )
                    self.assertEqual(
                        dl_err,
                        {'ok': False, 'error': 'too_large', 'max_bytes': cap},
                        f'size={size}',
                    )

    def test_anti_recursion_guard(self):
        alias = self.base / 'alias'
        alias.symlink_to(self.base, target_is_directory=True)
        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'rec-{idx}'
                conf = self.base / f'sysupgrade-{idx}.conf'
                kdir = self.base / f'keep-{idx}.d'
                kdir.mkdir()

                bad_entries = [
                    str(bdir),
                    str(bdir) + '/',
                    str(self.base),
                    '/',
                    str(self.base) + f'/rec-{idx}/*.tar.gz',
                    str(self.base) + '/rec-*',
                    str(alias / bdir.name),
                    str(alias / 'rec-*'),
                    f'/etc/dropbear {alias}/{bdir.name}/*.tar.gz',
                ]
                for entry in bad_entries:
                    conf.write_text(f'# comment\n{entry}\n')
                    res = self.run_uc(
                        exe,
                        'return backup.create(DATA.args, DATA.opts);',
                        {'args': {}, 'opts': self.base_opts(dir=str(bdir), sysupgrade_conf=str(conf), keep_dir=str(kdir))},
                    )
                    self.assertEqual(res, {'ok': False, 'error': 'recursive_config'}, entry)

                # Safe sysupgrade.conf + recursive keep.d file must also be refused
                conf.write_text(f'# {bdir}\n{bdir}-other\n{alias}/unrelated-*\n/etc/dropbear/\n')
                keep_file = kdir / 'custom-backup'
                keep_file.write_text(f'{bdir}\n')
                res = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {}, 'opts': self.base_opts(dir=str(bdir), sysupgrade_conf=str(conf), keep_dir=str(kdir))},
                )
                self.assertEqual(res, {'ok': False, 'error': 'recursive_config'})

                # Remove recursive keep.d entry -> now succeeds
                keep_file.unlink()
                ok = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': 'clean'}, 'opts': self.base_opts(dir=str(bdir), sysupgrade_conf=str(conf), keep_dir=str(kdir))},
                )
                self.assertTrue(ok['ok'], ok)

    def test_path_traversal_symlink_loose_perms_and_size_cap(self):
        secret = self.base / 'secret.txt'
        secret.write_text('root:$1$secret:0:0')
        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'sec-{idx}'
                bdir.mkdir(mode=0o700)
                bdir.chmod(0o700)
                opts = self.base_opts(dir=str(bdir))

                # Path traversal & malformed IDs rejected
                for bad_id in ('../secret', '20261228-120000/../../etc/shadow', '..', '20261228-120000-ABCD',
                               '20261228-120000\n', '', 'foo/bar'):
                    self.assertEqual(
                        self.run_uc(exe, 'return backup.download(DATA.args, DATA.opts);',
                                    {'args': {'id': bad_id}, 'opts': opts}),
                        {'ok': False, 'error': 'invalid_id'},
                        bad_id,
                    )
                    self.assertEqual(
                        self.run_uc(exe, 'return backup.remove(DATA.args, DATA.opts);',
                                    {'args': {'id': bad_id}, 'opts': opts}),
                        {'ok': False, 'error': 'invalid_id'},
                        bad_id,
                    )

                # Symlink inside backup dir is ignored by list and refused by download/delete
                sym_id = '20261228-120000'
                (bdir / f'{sym_id}.tar.gz').symlink_to(secret)
                listed = self.run_uc(exe, 'return backup.list(DATA.opts);', {'opts': opts})
                self.assertEqual(listed['snapshots'], [])
                self.assertEqual(
                    self.run_uc(exe, 'return backup.download(DATA.args, DATA.opts);',
                                {'args': {'id': sym_id}, 'opts': opts}),
                    {'ok': False, 'error': 'invalid_file'},
                )
                self.assertEqual(
                    self.run_uc(exe, 'return backup.remove(DATA.args, DATA.opts);',
                                {'args': {'id': sym_id}, 'opts': opts}),
                    {'ok': False, 'error': 'invalid_file'},
                )
                self.assertTrue(secret.exists())

                # Loose file permissions (0644) refused on download
                loose_id = '20261228-120001'
                loose_path = bdir / f'{loose_id}.tar.gz'
                loose_path.write_bytes(b'abc')
                loose_path.chmod(0o644)
                self.assertEqual(
                    self.run_uc(exe, 'return backup.download(DATA.args, DATA.opts);',
                                {'args': {'id': loose_id}, 'opts': opts}),
                    {'ok': False, 'error': 'invalid_file'},
                )

                # Oversized snapshot refused on download
                big_id = '20261228-120002'
                big_path = bdir / f'{big_id}.tar.gz'
                big_path.write_bytes(b'x' * 64)
                big_path.chmod(0o600)
                self.assertEqual(
                    self.run_uc(exe, 'return backup.download(DATA.args, DATA.opts);',
                                {'args': {'id': big_id}, 'opts': {**opts, 'max_download_bytes': 32}}),
                    {'ok': False, 'error': 'too_large', 'max_bytes': 32},
                )

                # Symlinked backup directory itself is refused
                sym_dir = self.base / f'symdir-{idx}'
                sym_dir.symlink_to(bdir)
                sym_opts = self.base_opts(dir=str(sym_dir))
                for fn in ('list(DATA.opts)', 'create({}, DATA.opts)',
                           'download({id: "20261228-120002"}, DATA.opts)',
                           'remove({id: "20261228-120002"}, DATA.opts)'):
                    self.assertEqual(
                        self.run_uc(exe, f'return backup.{fn};', {'opts': sym_opts}),
                        {'ok': False, 'error': 'directory'},
                        fn,
                    )

    def test_note_length_cap(self):
        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'note-{idx}'
                long_note = 'A' * 120
                res = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': long_note}, 'opts': self.base_opts(dir=str(bdir))},
                )
                self.assertTrue(res['ok'])
                self.assertEqual(len(res['snapshot']['note']), 80)

                # Multi-byte UTF-8 note truncation never splits a codepoint
                utf8_note = 'A' * 79 + 'é' + 'B' * 10
                res_u = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': utf8_note}, 'opts': self.base_opts(dir=str(bdir), now=1798480099)},
                )
                self.assertTrue(res_u['ok'])
                self.assertEqual(res_u['snapshot']['note'], 'A' * 79)

    def test_binary_gzip_nul_bytes_base64_roundtrip(self):
        payload = gzip.compress(bytes(range(256)), compresslevel=0, mtime=0)
        bin_sysupgrade = self.make_sysupgrade(self.base / 'bin-sysupgrade', payload)
        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'bin-{idx}'
                opts = self.base_opts(dir=str(bdir), sysupgrade=str(bin_sysupgrade))
                created = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': 'binary gzip'}, 'opts': opts},
                )
                self.assertTrue(created['ok'], created)
                snap_id = created['snapshot']['id']
                self.assertEqual(created['snapshot']['size'], len(payload))

                dl = self.run_uc(
                    exe,
                    'return backup.download(DATA.args, DATA.opts);',
                    {'args': {'id': snap_id}, 'opts': opts},
                )
                self.assertTrue(dl['ok'], dl)
                self.assertEqual(base64.b64decode(dl['data_b64']), payload)

    def test_busybox_wrapped_df_parsing_and_fallback(self):
        wrapped_df = self.base / 'fake-df-wrapped'
        wrapped_df.write_text(
            '#!/bin/sh\n'
            'printf "Filesystem           1K-blocks      Used Available Use%% Mounted on\n"\n'
            'printf "/dev/mapper/very-long-openwrt-overlay-device\n"\n'
            'printf "                         12288      3072      9216  25%% /overlay\n"\n'
        )
        wrapped_df.chmod(0o755)

        fail_df = self.base / 'fake-df-fail'
        fail_df.write_text('#!/bin/sh\nexit 1\n')
        fail_df.chmod(0o755)

        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'df-{idx}'
                bdir.mkdir(mode=0o700)
                bdir.chmod(0o700)

                # Direct parse_df_kb checks across formats
                cases = [
                    ('Filesystem 1K-blocks Used Available Use% Mounted on\n'
                     'overlayfs:/overlay 5120 1024 4096 20% /\n', 4096),
                    ('Filesystem           1K-blocks      Used Available Use% Mounted on\n'
                     '/dev/ubi0_1_very_long_name\n'
                     '                         16384      4096     12288  25% /overlay\n', 12288),
                    ('Filesystem 1K-blocks Used Available Use% Mounted on\n'
                     'my fuse fs 8192 2048 6144 25% /mnt/data\n', 6144),
                    ('Filesystem 1K-blocks Used Available Use% Mounted on\n', None),
                    ('garbage output\nno numbers here\n', None),
                ]
                for out, expected in cases:
                    got = self.run_uc(exe, 'return backup.parse_df_kb(DATA.out);', {'out': out})
                    self.assertEqual(got, expected, out)

                # End-to-end df fallback with use_statvfs=False
                kb = self.run_uc(
                    exe,
                    'return backup.free_space_kb(DATA.dir, DATA.opts);',
                    {'dir': str(bdir), 'opts': {'use_statvfs': False, 'df_cmd': str(wrapped_df)}},
                )
                self.assertEqual(kb, 9216)

                # Failing df returns null and refuses create with low_space
                failed_kb = self.run_uc(
                    exe,
                    'return backup.free_space_kb(DATA.dir, DATA.opts);',
                    {'dir': str(bdir), 'opts': {'use_statvfs': False, 'df_cmd': str(fail_df)}},
                )
                self.assertIsNone(failed_kb)
                low = self.run_uc(
                    exe,
                    'return backup.create({}, DATA.opts);',
                    {'opts': {
                        **self.base_opts(dir=str(bdir)),
                        'free_kb': None,
                        'use_statvfs': False,
                        'df_cmd': str(fail_df),
                    }},
                )
                self.assertEqual(low, {'ok': False, 'error': 'low_space', 'free_kb': None, 'min_free_kb': 512})

    def test_anti_recursion_etc_and_inline_comments(self):
        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                conf = self.base / f'etc-rec-{idx}.conf'
                kdir = self.base / f'etc-keep-{idx}.d'
                kdir.mkdir()
                opts = {'sysupgrade_conf': str(conf), 'keep_dir': str(kdir)}

                for bad_line in (
                    '/etc/easywrt-backups',
                    '/etc/easywrt-backups/',
                    '/etc/easywrt-backups   ',
                    '/etc/[[:alpha:]]*',
                    '/etc/easywrt-backups # user comment',
                    '/etc',
                    '/etc/',
                    '/etc # keep all etc',
                    '/',
                    '/etc/dropbear /etc/easywrt-backups',
                ):
                    conf.write_text(f'# header\n{bad_line}\n')
                    self.assertTrue(
                        self.run_uc(exe, 'return backup.would_recurse("/etc/easywrt-backups", DATA.opts);', {'opts': opts}),
                        f'expected recursion for: {bad_line!r}',
                    )

                for safe_line in (
                    '# /etc/easywrt-backups',
                    '   # /etc',
                    '/etc/easywrt-backups2',
                    '/etc/dropbear/',
                    '',
                ):
                    conf.write_text(f'{safe_line}\n')
                    self.assertFalse(
                        self.run_uc(exe, 'return backup.would_recurse("/etc/easywrt-backups", DATA.opts);', {'opts': opts}),
                        f'unexpected recursion for: {safe_line!r}',
                    )

    def test_lock_contention_loose_dir_nul_id_and_backwards_clock_pruning(self):
        for idx, exe in enumerate(BUILDS):
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'edge-{idx}'
                bdir.mkdir(mode=0o755)
                bdir.chmod(0o755)
                opts = self.base_opts(dir=str(bdir))

                # Loose directory permissions (0755) refused by list/download/remove
                for fn in ('list(DATA.opts)', 'download({id: "20261228-120000"}, DATA.opts)',
                           'remove({id: "20261228-120000"}, DATA.opts)'):
                    self.assertEqual(
                        self.run_uc(exe, f'return backup.{fn};', {'opts': opts}),
                        {'ok': False, 'error': 'directory'},
                        fn,
                    )

                # NUL byte in ID rejected
                self.assertEqual(
                    self.run_uc(exe, 'return backup.download({ id: "20261228-120000\\x00../etc/shadow" }, DATA.opts);',
                                {'opts': opts}),
                    {'ok': False, 'error': 'invalid_id'},
                )

                # create tightens 0755 -> 0700 and succeeds
                first = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': 'one'}, 'opts': {**opts, 'now': 1798480100, 'max_snapshots': 2}},
                )
                self.assertTrue(first['ok'], first)
                self.assertEqual(stat.S_IMODE(bdir.stat().st_mode), 0o700)

                # Concurrent exclusive directory lock returns busy
                busy = self.run_uc(
                    exe,
                    """
let fs = require('fs');
let hold = fs.open(DATA.opts.dir, 're');
let locked = hold.lock('xn');
let c = backup.create({ note: 'blocked' }, DATA.opts);
let r = backup.remove({ id: DATA.id }, DATA.opts);
hold.close();
return { locked, c, r };
""",
                    {'opts': opts, 'id': first['snapshot']['id']},
                )
                self.assertTrue(busy['locked'])
                self.assertEqual(busy['c'], {'ok': False, 'error': 'busy'})
                self.assertEqual(busy['r'], {'ok': False, 'error': 'busy'})

                # Backwards clock jump preserves the newly created snapshot AND caps at max_snapshots=2
                second = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': 'two'}, 'opts': {**opts, 'now': 1798480200, 'max_snapshots': 2}},
                )
                self.assertTrue(second['ok'], second)
                backwards = self.run_uc(
                    exe,
                    'return backup.create(DATA.args, DATA.opts);',
                    {'args': {'note': 'pre-ntp'}, 'opts': {**opts, 'now': 1000, 'max_snapshots': 2}},
                )
                self.assertTrue(backwards['ok'], backwards)
                listed = self.run_uc(exe, 'return backup.list(DATA.opts);', {'opts': {**opts, 'max_snapshots': 2}})
                ids = [s['id'] for s in listed['snapshots']]
                self.assertEqual(len(ids), 2)
                self.assertIn(backwards['snapshot']['id'], ids)
                self.assertIn(second['snapshot']['id'], ids)
                self.assertNotIn(first['snapshot']['id'], ids)


    def test_archive_types_links_and_double_quotes(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'archive-types-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                safe = self.good_archive(extra=[
                    ('etc/rc.d/S99demo', ('SYMLINK', '../init.d/demo')),
                    ('etc/collectd.conf', ('SYMLINK', '/var/etc/collectd.conf')),
                    ('etc/config/system-link', 'HARDLINK'),
                ])
                snap = self.create_for_restore(exe, safe, opts)
                inspected = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                        {'args': {'id': snap['id']}, 'opts': opts})
                self.assertTrue(inspected['ok'], inspected)

                bad_cases = [
                    ('fifo', [('etc/fifo', 'FIFO')]),
                    ('char_device', [('etc/null', 'CHAR')]),
                    ('block_device', [('etc/block', 'BLOCK')]),
                    ('symlink_outside', [('etc/escape', ('SYMLINK', '/proc/pwn'))]),
                    ('symlink_dotdot', [('etc/escape', ('SYMLINK', '../../proc/pwn'))]),
                    ('symlink_mixed', [('etc/escape', ('SYMLINK', '/etc/../proc/pwn'))]),
                    ('hardlink_escape', [('etc/hard', ('HARDLINK', '../proc/pwn'))]),
                ]
                for name, extra in bad_cases:
                    with self.subTest(ucode=exe.parent.name, case=name):
                        tar_path = bdir / f"{snap['id']}.tar.gz"
                        tar_path.write_bytes(self.good_archive(extra=extra))
                        tar_path.chmod(0o600)
                        res = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                          {'args': {'id': snap['id']}, 'opts': opts})
                        self.assertFalse(res['ok'], res)
                        self.assertEqual(res['error'], 'unsafe_archive', name)

                quote_cases = [
                    ('double', 'config interface "lan"\n\toption proto "static"\n\toption ipaddr "192.168.8.4/24"\n', '192.168.8.4'),
                    ('double_list', 'config interface "lan"\n\toption proto "static"\n\tlist ipaddr "192.168.8.5/24"\n', '192.168.8.5'),
                    ('mixed', "config interface \"lan\"\n\toption proto 'static'\n\toption ipaddr \"192.168.8.6\"\n", '192.168.8.6'),
                ]
                for name, network, expected in quote_cases:
                    with self.subTest(ucode=exe.parent.name, case=name):
                        archive = self.make_archive([
                            ('etc/config/network', network.encode()),
                            ('etc/config/system', b'x'),
                        ])
                        snap_q = self.create_for_restore(exe, archive, dict(opts, now=1798480100 + len(name)))
                        res = self.run_uc(exe, 'return backup.inspect(DATA.args, DATA.opts);',
                                          {'args': {'id': snap_q['id']}, 'opts': opts})
                        self.assertTrue(res['ok'], res)
                        self.assertEqual(res['snapshot']['address'], expected, name)

    def test_restore_enables_recovery_only_while_marker_exists(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'recovery-enable-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                init = self.base / f'recovery-init-{exe.parent.name}'
                log = self.base / f'recovery-init-{exe.parent.name}.log'
                init.write_text(f'#!/bin/sh\nprintf \'%s\\n\' "$1" >> "{log}"\n')
                init.chmod(0o755)
                opts = self.restore_opts(sysup, reboot, bdir, recovery_init=str(init))
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertTrue(res['ok'], res)
                self.wait_for_reboot(reboot_log)
                self.assertEqual(log.read_text().splitlines(), ['enable', 'disable'])

                bdir2 = self.base / f'recovery-enable-fail-{exe.parent.name}'
                sysup2, reboot2, _, reboot_log2 = self.make_restore_tools(fail_restore_times=1)
                init2 = self.base / f'recovery-init-fail-{exe.parent.name}'
                log2 = self.base / f'recovery-init-fail-{exe.parent.name}.log'
                init2.write_text(f'#!/bin/sh\nprintf \'%s\\n\' "$1" >> "{log2}"\n')
                init2.chmod(0o755)
                opts2 = self.restore_opts(sysup2, reboot2, bdir2, recovery_init=str(init2))
                snap2 = self.create_for_restore(exe, self.good_archive(), opts2)
                res2 = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                   {'args': {'id': snap2['id']}, 'opts': opts2})
                self.assertEqual(res2['error'], 'restore_failed', res2)
                self.assertTrue(res2['rolled_back'], res2)
                self.assertEqual(log2.read_text().splitlines(), ['enable', 'disable'])

                bdir3 = self.base / f'recovery-enable-stuck-{exe.parent.name}'
                sysup3, reboot3, _, _ = self.make_restore_tools(fail_restore_times=99)
                init3 = self.base / f'recovery-init-stuck-{exe.parent.name}'
                log3 = self.base / f'recovery-init-stuck-{exe.parent.name}.log'
                init3.write_text(f'#!/bin/sh\nprintf \'%s\\n\' "$1" >> "{log3}"\n')
                init3.chmod(0o755)
                opts3 = self.restore_opts(sysup3, reboot3, bdir3, recovery_init=str(init3))
                snap3 = self.create_for_restore(exe, self.good_archive(), opts3)
                res3 = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                   {'args': {'id': snap3['id']}, 'opts': opts3})
                self.assertEqual(res3['error'], 'restore_failed', res3)
                self.assertFalse(res3['rolled_back'], res3)
                self.assertTrue((bdir3 / '.restore-pending').exists())
                self.assertEqual(log3.read_text().splitlines(), ['enable'])

                rec_opts = dict(opts2, dir=str(bdir3), recovery_init=str(init3))
                rec = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);', {'opts': rec_opts})
                self.assertTrue(rec.get('recovered'), rec)
                self.wait_for_reboot(reboot_log2)
                self.assertFalse((bdir3 / '.restore-pending').exists())
                self.assertEqual(log3.read_text().splitlines(), ['enable', 'disable'])

    def test_restore_marker_recovery_and_deferred_prune(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'marker-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools(fail_restore_times=99)
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertEqual(res['error'], 'restore_failed')
                self.assertFalse(res['rolled_back'])
                marker = bdir / '.restore-pending'
                self.assertTrue(marker.exists())
                rec = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);', {'opts': opts})
                self.assertFalse(rec['ok'])
                self.assertEqual(rec.get('attempts'), 1)
                self.assertTrue(marker.exists())
                self.assertEqual(json.loads(marker.read_text()).get('attempts'), 1)

                fresh_id = json.loads(marker.read_text())['fresh']
                created = self.run_uc(exe, 'return backup.create(DATA.args, DATA.opts);',
                                      {'args': {}, 'opts': dict(opts, max_snapshots=1)})
                self.assertTrue(created.get('ok'), created)
                self.assertTrue((bdir / f'{fresh_id}.tar.gz').exists())

                sysup2, reboot2, restore_log2, reboot_log2 = self.make_restore_tools(fail_restore_times=0)
                opts2 = self.restore_opts(sysup2, reboot2, bdir)
                rec2 = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);', {'opts': opts2})
                self.assertTrue(rec2.get('recovered'), rec2)
                self.wait_for_reboot(reboot_log2)
                self.assertFalse(marker.exists())
                self.assertEqual(rec2['backup_id'], res['backup_id'])
                self.assertEqual(len(restore_log2.read_text().splitlines()), 1)

                # Successful restore clears the marker and prunes old snapshots only now.
                bdir2 = self.base / f'marker-ok-{exe.parent.name}'
                sysup3, reboot3, restore_log3, reboot_log3 = self.make_restore_tools()
                opts3 = self.restore_opts(sysup3, reboot3, bdir2, now=1798480200)
                snaps = [self.create_for_restore(exe, self.good_archive(), opts3, now=1798480000 + i) for i in range(5)]
                target = snaps[0]['id']
                ok = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                 {'args': {'id': target}, 'opts': opts3})
                self.assertTrue(ok['ok'], ok)
                self.wait_for_reboot(reboot_log3)
                self.assertFalse((bdir2 / '.restore-pending').exists())
                ids = sorted(p.name[:-len('.tar.gz')] for p in bdir2.glob('*.tar.gz'))
                self.assertEqual(len(ids), 5)
                self.assertIn(target, ids)
                self.assertNotIn(snaps[1]['id'], ids)

    def test_restore_job_status_fields(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'job-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                status = self.base / f'status-{exe.parent.name}.json'
                opts['status_file'] = str(status)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                self.seed_restore_status(opts, 'tok', snap['id'])
                res = self.run_uc(exe, 'return backup.run_restore_job(DATA.token, DATA.id, DATA.opts);',
                                  {'token': 'tok', 'id': snap['id'], 'opts': opts})
                self.assertTrue(res['ok'], res)
                self.wait_for_reboot(reboot_log)
                st = self.run_uc(exe, 'return backup.restore_status(DATA.opts);', {'opts': opts})
                self.assertTrue(st['done'])
                self.assertTrue(st['ok'])
                self.assertTrue(st['changed'])
                self.assertTrue(st['restored'])
                self.assertTrue(st['reboot'])
                self.assertEqual(st['phase'], 'rebooting')

                bdir2 = self.base / f'job-fail-{exe.parent.name}'
                sysup2, reboot2, restore_log2, reboot_log2 = self.make_restore_tools(fail_restore_times=1)
                opts2 = self.restore_opts(sysup2, reboot2, bdir2)
                status2 = self.base / f'status-fail-{exe.parent.name}.json'
                opts2['status_file'] = str(status2)
                snap2 = self.create_for_restore(exe, self.good_archive(), opts2)
                self.seed_restore_status(opts2, 'tok2', snap2['id'])
                res2 = self.run_uc(exe, 'return backup.run_restore_job(DATA.token, DATA.id, DATA.opts);',
                                   {'token': 'tok2', 'id': snap2['id'], 'opts': opts2})
                self.assertEqual(res2['error'], 'restore_failed')
                st2 = self.run_uc(exe, 'return backup.restore_status(DATA.opts);', {'opts': opts2})
                self.assertTrue(st2['done'])
                self.assertFalse(st2['ok'])
                self.assertTrue(st2['changed'])
                self.assertTrue(st2['rolled_back'])
                self.assertEqual(st2['phase'], 'rolled_back')

                bdir3 = self.base / f'job-nochange-{exe.parent.name}'
                sysup3, reboot3, restore_log3, reboot_log3 = self.make_restore_tools(fail_backup=True)
                opts3 = self.restore_opts(sysup3, reboot3, bdir3)
                status3 = self.base / f'status-nochange-{exe.parent.name}.json'
                opts3['status_file'] = str(status3)
                snap3 = self.create_for_restore(exe, self.good_archive(), opts3)
                self.seed_restore_status(opts3, 'tok3', snap3['id'])
                self.run_uc(exe, 'return backup.run_restore_job(DATA.token, DATA.id, DATA.opts);',
                            {'token': 'tok3', 'id': snap3['id'], 'opts': opts3})
                st3 = self.run_uc(exe, 'return backup.restore_status(DATA.opts);', {'opts': opts3})
                self.assertFalse(st3['ok'])
                self.assertFalse(st3['changed'])
                self.assertEqual(st3['error'], 'snapshot_failed')

                stale = self.base / f'status-stale-{exe.parent.name}.json'
                stale.write_text(json.dumps({'token': 'old', 'id': snap['id'], 'started': int(time.time()) - 60,
                                             'done': False, 'ok': None, 'phase': 'preparing', 'changed': False,
                                             'pid': None, 'backup_id': None, 'rolled_back': None,
                                             'restored': False, 'reboot': False, 'error': None}))
                stale.chmod(0o600)
                st4 = self.run_uc(exe, 'return backup.restore_status(DATA.opts);',
                                  {'opts': dict(opts, status_file=str(stale))})
                self.assertTrue(st4['done'])
                self.assertFalse(st4['ok'])
                self.assertEqual(st4['error'], 'job_stopped')
                self.assertFalse(st4['changed'])

                inv = self.run_uc(exe, 'return backup.start_restore(DATA.args, DATA.opts);',
                                  {'args': {'id': '../bad'}, 'opts': opts})
                self.assertEqual(inv, {'ok': False, 'error': 'invalid_id'})

    def test_restore_job_refuses_to_overwrite_another_jobs_status(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'job-other-token-{exe.parent.name}'
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir, status_file=str(self.base / f'other-status-{exe.parent.name}.json'))
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                self.seed_restore_status(opts, 'other-token', snap['id'])
                before = Path(opts['status_file']).read_text()
                res = self.run_uc(exe, 'return backup.run_restore_job(DATA.token, DATA.id, DATA.opts);',
                                  {'token': 'tok', 'id': snap['id'], 'opts': opts})
                self.assertEqual(res, {'ok': False, 'error': 'superseded'})
                self.assertEqual(Path(opts['status_file']).read_text(), before)
                self.assertFalse(restore_log.exists())
                self.assertFalse((bdir / '.addon-lock').exists())

    def test_restore_status_detects_pid_reuse_and_reports_changed_by_phase(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                proc = self.base / f'restore-proc-{exe.parent.name}'
                (proc / 'self').mkdir(parents=True, exist_ok=True)
                pid_dir = proc / '1234'
                pid_dir.mkdir()
                (pid_dir / 'stat').write_text('1234 (worker) S ' + ' '.join(['1'] * 18) + ' 111 0\n')
                status = self.base / f'status-pid-reuse-{exe.parent.name}.json'
                opts = self.base_opts(proc_dir=str(proc), status_file=str(status))

                def read_status(extra, status=status, exe=exe, opts=opts):
                    record = {'token': 't', 'id': '20261228-174640', 'started': int(time.time()),
                              'done': False, 'ok': None, 'phase': 'restoring', 'changed': True,
                              'pid': 1234, 'pid_start': '111', 'backup_id': None,
                              'rolled_back': None, 'restored': False, 'reboot': False, 'error': None}
                    record.update(extra)
                    status.write_text(json.dumps(record))
                    status.chmod(0o600)
                    return self.run_uc(exe, 'return backup.restore_status(DATA.opts);', {'opts': opts})

                alive = read_status({})
                self.assertFalse(alive['done'])
                reused = read_status({'pid_start': '222', 'changed': False})
                self.assertTrue(reused['done'])
                self.assertEqual(reused['error'], 'job_stopped')
                self.assertTrue(reused['changed'])
                preparing = read_status({'pid': None, 'started': int(time.time()) - 60,
                                         'phase': 'preparing', 'changed': False})
                self.assertTrue(preparing['done'])
                self.assertEqual(preparing['error'], 'job_stopped')
                self.assertFalse(preparing['changed'])
                started = read_status({'pid': None, 'started': int(time.time()) - 60,
                                       'phase': 'starting', 'changed': False})
                self.assertTrue(started['done'])
                self.assertFalse(started['changed'])

    def test_restore_job_reports_changed_when_progress_write_fails(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'job-progress-fail-{exe.parent.name}'
                work = self.base / f'job-progress-fail-tools-{exe.parent.name}'
                work.mkdir()
                statusdir = work / 'statusdir'
                statusdir.mkdir()
                status = statusdir / 'status.json'
                fixture = work / 'fixture.tar.gz'
                fixture.write_bytes(self.good_archive())
                count = work / 'count'
                sysup = work / 'sysupgrade'
                sysup.write_text(
                    '#!/bin/sh\n'
                    'if [ "$1" = "-b" ]; then\n'
                    f'  cp "{fixture}" "$2" && chmod 600 "$2" || exit 1\n'
                    '  exit 0\n'
                    'fi\n'
                    'if [ "$1" = "-r" ]; then\n'
                    f'  n=$(cat "{count}" 2>/dev/null || echo 0)\n'
                    f'  n=$((n + 1)); echo "$n" > "{count}"\n'
                    '  if [ "$n" -eq 1 ]; then\n'
                    f'    rm -rf "{statusdir}"\n'
                    '    exit 1\n'
                    '  fi\n'
                    f'  mkdir -p "{statusdir}"\n'
                    '  exit 0\n'
                    'fi\n'
                    'exit 1\n'
                )
                sysup.chmod(0o755)
                reboot = work / 'reboot'
                reboot.write_text('#!/bin/sh\nexit 0\n')
                reboot.chmod(0o755)
                opts = self.restore_opts(sysup, reboot, bdir, status_file=str(status))
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                self.seed_restore_status(opts, 'tok', snap['id'])
                res = self.run_uc(exe, 'return backup.run_restore_job(DATA.token, DATA.id, DATA.opts);',
                                  {'token': 'tok', 'id': snap['id'], 'opts': opts})
                self.assertEqual(res['error'], 'restore_failed', res)
                st = self.run_uc(exe, 'return backup.restore_status(DATA.opts);', {'opts': opts})
                self.assertTrue(st['done'])
                self.assertFalse(st['ok'])
                self.assertTrue(st['changed'])
                self.assertTrue(st['rolled_back'])
                self.assertEqual(st['phase'], 'rolled_back')

    def test_recovery_reboot_survives_trailing_sync_failure(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'recover-sync-{exe.parent.name}'
                work = self.base / f'recover-sync-tools-{exe.parent.name}'
                work.mkdir()
                sysup, reboot, restore_log, reboot_log = self.make_restore_tools()
                init = work / 'init'
                init_log = work / 'init.log'
                init.write_text(f'#!/bin/sh\necho "$@" >> "{init_log}"\nexit 0\n')
                init.chmod(0o755)
                bindir = work / 'bin'
                bindir.mkdir()
                count = work / 'sync-count'
                sync = bindir / 'sync'
                sync.write_text(
                    '#!/bin/sh\n'
                    f'n=$(cat "{count}" 2>/dev/null || echo 0)\n'
                    f'n=$((n + 1)); echo "$n" > "{count}"\n'
                    'if [ "$n" -eq 3 ]; then exit 1; fi\n'
                    'exit 0\n'
                )
                sync.chmod(0o755)
                opts = self.restore_opts(sysup, reboot, bdir, recovery_init=str(init))
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                marker = bdir / '.restore-pending'
                marker.write_text(json.dumps({'id': snap['id'], 'fresh': snap['id'],
                                              'started': int(time.time()),
                                              'version': 'OpenWrt 24.10.5'}))
                marker.chmod(0o600)
                old_path = os.environ.get('PATH', '')
                os.environ['PATH'] = str(bindir) + ':' + old_path
                try:
                    res = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);', {'opts': opts})
                finally:
                    os.environ['PATH'] = old_path
                self.assertTrue(res.get('recovered'), res)
                self.assertFalse(marker.exists())
                self.assertEqual(len(restore_log.read_text().splitlines()), 1)
                self.assertIn('disable', init_log.read_text().splitlines())
                self.wait_for_reboot(reboot_log)
                self.assertEqual(reboot_log.read_text().strip(), 'reboot')

    def test_start_restore_lock_and_addon_contention(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'start-lock-{exe.parent.name}'
                sysup, reboot, _, _ = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                opts['status_file'] = str(self.base / f'start-lock-status-{exe.parent.name}.json')
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                first = self.run_uc(exe, 'return backup.start_restore(DATA.args, DATA.opts);',
                                    {'args': {'id': snap['id']}, 'opts': opts})
                self.assertTrue(first.get('started'), first)
                second = self.run_uc(exe, 'return backup.start_restore(DATA.args, DATA.opts);',
                                     {'args': {'id': snap['id']}, 'opts': opts})
                self.assertEqual(second, {'ok': False, 'error': 'busy'})

                bdir2 = self.base / f'start-addon-{exe.parent.name}'
                opts2 = self.restore_opts(sysup, reboot, bdir2)
                opts2['status_file'] = str(self.base / f'start-addon-status-{exe.parent.name}.json')
                snap2 = self.create_for_restore(exe, self.good_archive(), opts2)
                lock = bdir2 / '.addon-lock'
                lock.mkdir()
                (lock / 'owner').write_text(f'addon:{os.getpid()}:install')
                busy = self.run_uc(exe, 'return backup.start_restore(DATA.args, DATA.opts);',
                                   {'args': {'id': snap2['id']}, 'opts': opts2})
                self.assertEqual(busy, {'ok': False, 'error': 'busy'})
                self.seed_restore_status(opts2, 'tok', snap2['id'])
                job_busy = self.run_uc(exe, 'return backup.run_restore_job(DATA.token, DATA.id, DATA.opts);',
                                       {'token': 'tok', 'id': snap2['id'], 'opts': opts2})
                self.assertEqual(job_busy, {'ok': False, 'error': 'busy'})
                (lock / 'owner').unlink()
                lock.rmdir()

                bdir3 = self.base / f'start-update-{exe.parent.name}'
                opts3 = self.restore_opts(sysup, reboot, bdir3)
                opts3['status_file'] = str(self.base / f'start-update-status-{exe.parent.name}.json')
                job_file = self.base / f'update-job-{exe.parent.name}.json'
                opts3['update_job'] = str(job_file)
                job_file.write_text(json.dumps({'id': 'u1', 'done': False, 'pid': None, 't0': int(time.time()), 'steps': []}))
                snap3 = self.create_for_restore(exe, self.good_archive(), opts3)
                update_busy = self.run_uc(exe, 'return backup.start_restore(DATA.args, DATA.opts);',
                                          {'args': {'id': snap3['id']}, 'opts': opts3})
                self.assertEqual(update_busy, {'ok': False, 'error': 'busy'})
                job_file.write_text(json.dumps({'id': 'u1', 'done': True, 'ok': True, 'pid': None, 'steps': []}))
                free = self.run_uc(exe, 'return backup.start_restore(DATA.args, DATA.opts);',
                                   {'args': {'id': snap3['id']}, 'opts': opts3})
                self.assertTrue(free.get('started'), free)

    def test_recovery_counts_attempts_before_extraction_and_stops_after_two(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'recover-attempts-{exe.parent.name}'
                work = self.base / f'recover-attempts-tools-{exe.parent.name}'
                work.mkdir()
                fixture = work / 'fixture.tar.gz'
                fixture.write_bytes(self.good_archive())
                seen = work / 'seen-marker'
                count = work / 'count'
                sysup = work / 'sysupgrade'
                sysup.write_text(
                    '#!/bin/sh\n'
                    'if [ "$1" = "-b" ]; then\n'
                    f'  cp "{fixture}" "$2" && chmod 600 "$2" || exit 1\n'
                    '  exit 0\n'
                    'fi\n'
                    'if [ "$1" = "-r" ]; then\n'
                    f'  cat "{bdir}/.restore-pending" > "{seen}"\n'
                    f'  n=$(cat "{count}" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "{count}"\n'
                    '  exit 1\n'
                    'fi\n'
                    'exit 1\n'
                )
                sysup.chmod(0o755)
                reboot = work / 'reboot'
                reboot.write_text('#!/bin/sh\nexit 0\n')
                reboot.chmod(0o755)
                init = work / 'init'
                init_log = work / 'init.log'
                init.write_text(f'#!/bin/sh\necho "$@" >> "{init_log}"\nexit 0\n')
                init.chmod(0o755)
                opts = self.restore_opts(sysup, reboot, bdir, recovery_init=str(init))
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                marker = bdir / '.restore-pending'
                marker.write_text(json.dumps({'id': snap['id'], 'fresh': snap['id'],
                                              'started': int(time.time()), 'version': 'OpenWrt 24.10.5',
                                              'attempts': 0}))
                marker.chmod(0o600)
                first = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);', {'opts': opts})
                self.assertFalse(first['ok'])
                self.assertEqual(first.get('attempts'), 1)
                self.assertFalse(first.get('exhausted'))
                self.assertEqual(json.loads(seen.read_text())['attempts'], 1)
                self.assertEqual(json.loads(marker.read_text())['attempts'], 1)
                self.assertFalse(init_log.exists() and 'disable' in init_log.read_text().splitlines())
                second = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);', {'opts': opts})
                self.assertFalse(second['ok'])
                self.assertEqual(second.get('attempts'), 2)
                self.assertTrue(second.get('exhausted'))
                self.assertEqual(json.loads(seen.read_text())['attempts'], 2)
                self.assertEqual(json.loads(marker.read_text())['attempts'], 2)
                self.assertIn('disable', init_log.read_text().splitlines())
                third = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);', {'opts': opts})
                self.assertTrue(third.get('exhausted'))
                self.assertEqual(count.read_text().strip(), '2')

    def test_restore_reclaims_locks_using_updater_stale_rules(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'stale-locks-{exe.parent.name}'
                sysup, reboot, _, _ = self.make_restore_tools()
                opts = self.restore_opts(sysup, reboot, bdir)
                opts['status_file'] = str(self.base / f'stale-locks-status-{exe.parent.name}.json')
                job_file = self.base / f'stale-locks-job-{exe.parent.name}.json'
                opts['update_job'] = str(job_file)
                fake_proc = self.base / f'stale-locks-proc-{exe.parent.name}'
                (fake_proc / 'self').mkdir(parents=True, exist_ok=True)
                live_proc = fake_proc / str(os.getpid())
                live_proc.mkdir()
                (live_proc / 'stat').write_text(f'{os.getpid()} (test) S 1 1 1\n')
                opts['proc_dir'] = str(fake_proc)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                lock = bdir / '.addon-lock'

                status_path = Path(opts['status_file'])

                def start(status_path=status_path, exe=exe, opts=opts, snap=snap):
                    status_path.unlink(missing_ok=True)
                    return self.run_uc(exe, 'return backup.start_restore(DATA.args, DATA.opts);',
                                       {'args': {'id': snap['id']}, 'opts': opts})

                # Fresh ownerless lock is busy; an aged one is reclaimed.
                lock.mkdir()
                self.assertEqual(start(), {'ok': False, 'error': 'busy'})
                old = time.time() - 60
                os.utime(lock, (old, old))
                self.assertTrue(start().get('started'))

                # A job token with no matching job file is busy during grace, then reclaimed.
                lock.mkdir(exist_ok=True)
                (lock / 'owner').write_text('job:u-old')
                old = time.time() - 60
                os.utime(lock / 'owner', (old, old))
                os.utime(lock, (old, old))
                job = {'id': 'u-old', 'done': False, 'pid': None, 't0': int(time.time()), 'steps': []}
                job_file.write_text(json.dumps(job))
                self.assertEqual(start(), {'ok': False, 'error': 'busy'})
                job['t0'] = int(time.time()) - 60
                job_file.write_text(json.dumps(job))
                self.assertTrue(start().get('started'))

                # Dead job PID and finished job locks are stale.
                job['pid'] = 999999
                job_file.write_text(json.dumps(job))
                lock.mkdir(exist_ok=True)
                (lock / 'owner').write_text('job:u-old')
                self.assertTrue(start().get('started'))
                job['done'] = True
                job_file.write_text(json.dumps(job))
                lock.mkdir(exist_ok=True)
                (lock / 'owner').write_text('job:u-old')
                self.assertTrue(start().get('started'))

                # Dead add-on owner is stale using the same process check.
                job_file.write_text(json.dumps({'id': 'u1', 'done': True, 'pid': None, 'steps': []}))
                lock.mkdir(exist_ok=True)
                (lock / 'owner').write_text('addon:999999:install')
                self.assertTrue(start().get('started'))

                # A live add-on owner stays busy.
                lock.mkdir(exist_ok=True)
                (lock / 'owner').write_text(f'addon:{os.getpid()}:install')
                self.assertEqual(start(), {'ok': False, 'error': 'busy'})
                (lock / 'owner').unlink()
                lock.rmdir()

                # An old no-PID update job no longer blocks after the updater grace.
                job_file.write_text(json.dumps({'id': 'u1', 'done': False, 'pid': None,
                                                't0': int(time.time()) - 60, 'steps': []}))
                self.assertTrue(start().get('started'))

    def test_remove_refuses_snapshot_needed_for_recovery(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'remove-recovery-{exe.parent.name}'
                sysup, reboot, _, _ = self.make_restore_tools(fail_restore_times=99)
                opts = self.restore_opts(sysup, reboot, bdir)
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                res = self.run_uc(exe, 'return backup.restore(DATA.args, DATA.opts);',
                                  {'args': {'id': snap['id']}, 'opts': opts})
                self.assertEqual(res['error'], 'restore_failed')
                marker = json.loads((bdir / '.restore-pending').read_text())
                blocked = self.run_uc(exe, 'return backup.remove(DATA.args, DATA.opts);',
                                      {'args': {'id': marker['fresh']}, 'opts': opts})
                self.assertEqual(blocked, {'ok': False, 'error': 'recovery_needed'})
                self.assertTrue((bdir / f"{marker['fresh']}.tar.gz").exists())

    def test_recovery_ignores_stale_version_and_invalid_markers(self):
        for exe in BUILDS:
            with self.subTest(ucode=exe.parent.name):
                bdir = self.base / f'recover-stale-{exe.parent.name}'
                sysup, reboot, restore_log, _ = self.make_restore_tools(fail_restore_times=99)
                init = self.base / f'recover-init-{exe.parent.name}'
                log = self.base / f'recover-init-{exe.parent.name}.log'
                init.write_text(f'#!/bin/sh\necho "$@" >> "{log}"\nexit 0\n')
                init.chmod(0o755)
                opts = self.restore_opts(sysup, reboot, bdir, recovery_init=str(init))
                snap = self.create_for_restore(exe, self.good_archive(), opts)
                marker = bdir / '.restore-pending'
                marker.write_text(json.dumps({'id': snap['id'], 'fresh': snap['id'],
                                              'started': 1, 'version': 'OpenWrt 23.05.0'}))
                marker.chmod(0o600)
                res = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);', {'opts': opts})
                self.assertEqual(res.get('stale'), True, res)
                self.assertFalse(marker.exists())
                self.assertFalse(restore_log.exists())
                self.assertIn('disable', log.read_text().splitlines())

                log.write_text('')
                marker.write_text(json.dumps({'id': snap['id'], 'fresh': snap['id'], 'started': 0,
                                              'version': 'OpenWrt 24.10.5'}))
                marker.chmod(0o600)
                bad = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);', {'opts': opts})
                self.assertFalse(bad['ok'])
                self.assertTrue(marker.exists())
                self.assertFalse(restore_log.exists())
                self.assertIn('disable', log.read_text().splitlines())

                log.write_text('')
                marker.write_text(json.dumps({'id': snap['id'], 'fresh': snap['id'],
                                              'started': int(time.time()),
                                              'version': 'OpenWrt 24.10.5'}))
                marker.chmod(0o600)
                mismatch = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);',
                                       {'opts': dict(opts, model='other,board')})
                self.assertFalse(mismatch['ok'])
                self.assertEqual(mismatch.get('attempts'), 1)
                self.assertTrue(marker.exists())
                self.assertFalse(restore_log.exists())
                self.assertNotIn('disable', log.read_text().splitlines())
                mismatch2 = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);',
                                        {'opts': dict(opts, model='other,board')})
                self.assertFalse(mismatch2['ok'])
                self.assertTrue(mismatch2.get('exhausted'))
                self.assertTrue(marker.exists())
                self.assertFalse(restore_log.exists())
                self.assertIn('disable', log.read_text().splitlines())
                again = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);',
                                    {'opts': dict(opts, model='other,board')})
                self.assertFalse(again['ok'])
                self.assertTrue(again.get('exhausted'))
                self.assertFalse(restore_log.exists())

                log.write_text('')
                (bdir / f"{snap['id']}.tar.gz").unlink()
                marker.write_text(json.dumps({'id': snap['id'], 'fresh': snap['id'],
                                              'started': int(time.time()),
                                              'version': 'OpenWrt 24.10.5', 'attempts': 0}))
                marker.chmod(0o600)
                missing = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);', {'opts': opts})
                self.assertFalse(missing['ok'])
                self.assertEqual(missing.get('attempts'), 1)
                self.assertFalse(missing.get('exhausted'))
                self.assertTrue(marker.exists())
                self.assertEqual(json.loads(marker.read_text())['attempts'], 1)
                self.assertFalse(restore_log.exists())
                self.assertNotIn('disable', log.read_text().splitlines())

                marker.write_text(json.dumps({'id': snap['id'], 'fresh': snap['id'],
                                              'started': int(time.time()) - 25 * 3600,
                                              'version': 'OpenWrt 24.10.5'}))
                marker.chmod(0o600)
                expired = self.run_uc(exe, 'return backup.recover_pending(DATA.opts);', {'opts': opts})
                self.assertTrue(expired.get('stale'), expired)
                self.assertFalse(marker.exists())
                self.assertFalse(restore_log.exists())


if __name__ == '__main__':
    unittest.main()
