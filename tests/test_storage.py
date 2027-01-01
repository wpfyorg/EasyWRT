import fcntl
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
BUILDS = sorted(ROOT.glob('.work/ctest*/ucode'))


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class StorageTest(unittest.TestCase):
    def test_storage(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                conf = base / 'conf'
                conf.mkdir()
                (conf / 'enabled').write_text('dnsmasq')
                state = base / 'state.json'
                key = base / 'uuid'
                mounts = base / 'mounts'
                mounts.touch()
                (base / 'cortex').mkdir()
                for name in ('cloud', 'sync'):
                    (base / 'cortex' / (name + '.uc')).write_text((ROOT / 'overlay/usr/share/ucode/cortex' / (name + '.uc')).read_text())
                helper = base / 'cortex/usb.uc'
                usb = (ROOT / 'overlay/usr/share/ucode/cortex/usb.uc').read_text()
                usb = (usb.replace('/proc/self/mountinfo', str(mounts))
                       .replace('/sys/', str(base / 'sys') + '/')
                       .replace('/tmp/easywrt-log-drive', str(base / 'private'))
                       .replace('system([', 'simulate([')
                       .replace('st.uid == 0', f'st.uid == {os.getuid()}')
                       .replace('st?.uid == 0', f'st?.uid == {os.getuid()}'))
                helper.write_text(usb + '\nfunction simulate(args) { return 1; }\n')
                module = (ROOT / 'overlay/usr/share/ucode/cortex/storage.uc').read_text()
                module = (module.replace('/etc/easywrt-activity', str(conf))
                          .replace('/tmp/easywrt-activity/state.json', str(state))
                          .replace('/proc/sys/kernel/random/uuid', str(key))
                          .replace('/proc/self/mountinfo', str(mounts))
                          .replace("fs.stat('/etc').uid", str(os.getuid())))
                (base / 'store.uc').write_text(module)

                def run(action, mode=''):
                    key.write_text(str(uuid.uuid4()))
                    expr = f'import {{ storage }} from "store"; print(storage("{action}", {json.dumps(mode)}));'
                    return json.loads(subprocess.check_output([binary, '-L', str(binary.parent / '*.so'),
                                                               '-L', str(base / '*.uc'), '-e', expr], timeout=3))

                self.assertTrue(run('status')['first'])
                mounts.write_text('1 2 0:1 / /mnt/sda1 rw,relatime - tmpfs tmpfs rw\n')
                for bad in ('/mnt/sda1', '../../etc', 'usb', str(uuid.uuid4())):
                    self.assertIn('error', run('save', bad))
                self.assertFalse((conf / 'storage.json').exists())
                self.assertTrue(run('save', 'flash')['ok'])
                data = dict(since=int(time.time()), domains={'example.org': 3}, dropped=0, position=50, secret='omit')
                state.write_text(json.dumps(data))
                self.assertTrue(run('checkpoint')['ok'])
                checkpoint, = conf.glob('counts-*')
                self.assertEqual(checkpoint.stat().st_mode & 0o777, 0o600)
                self.assertEqual(set(json.loads(checkpoint.read_text())), {'since', 'domains', 'total', 'dropped'})
                state.write_text(json.dumps(dict(data, domains={'other.org': 4})))
                run('checkpoint')
                state.unlink()
                self.assertTrue(run('restore')['ok'])
                self.assertEqual(json.loads(state.read_text())['domains'], data['domains'])
                self.assertTrue(run('clear')['ok'])
                self.assertFalse(checkpoint.exists())
                self.assertEqual(run('status')['mode'], 'flash')
                self.assertIn('error',run('save', 'online'))
                # Old manual uploads stay inert. No implicit consent to automatic sync.
                (conf/'storage.json').write_text(json.dumps(dict(mode='online',key=str(uuid.uuid4()))))
                self.assertEqual(run('status')['mode'], 'online')
                self.assertTrue(run('sync')['idle'])
                self.assertEqual(run('checkpoint'), {})
                self.assertTrue(run('save', 'ram')['ok'])
                run('checkpoint')
                self.assertFalse(list(conf.glob('counts-*')))
                self.assertEqual((conf / 'enabled').read_text(), 'dnsmasq')

                # Emulate only the Linux-specific mount/sysfs/descriptor sources.
                disk = base / 'disk'
                disk.mkdir(mode=0o700)
                identifier = str(uuid.uuid4())
                device = disk.stat().st_dev
                dev = f'{os.major(device)}:{os.minor(device)}'
                nodes = base / 'sys/class/block'
                nodes.mkdir(parents=True)
                real = base / 'usb1/sda/sda1'
                real.mkdir(parents=True)
                (nodes / 'sda1').symlink_to(real)
                (nodes / 'sda').symlink_to(real.parent)
                bydev = base / 'sys/dev/block'
                bydev.mkdir(parents=True)
                (bydev / dev).symlink_to(real)
                (real / 'dev').write_text(dev)
                (real / 'size').write_text('200000')
                (real / 'ro').write_text('0')
                (real / 'holders').mkdir()
                seq = real.parent / 'diskseq'
                seq.write_text('42')
                usb = (usb.replace("fs.lstat('/dev/' + name)?.type", "'block'")
                       .replace("'/sbin/block info /dev/' + name + ' 2>/dev/null'",
                                f"`echo '/dev/sda1: UUID=\"{identifier}\" TYPE=\"ext4\"'`")
                       .replace('fs.realpath(m[3]) != m[3]', 'false')
                       .replace("fs.access(m[3], 'w')", 'true')
                       .replace('path: m[3]', f"path: m[3] == point ? point : '{disk}'")
                       .replace(r'\/tmp\/easywrt-log-drive\/volume', str(base / 'private/volume').replace('/', r'\/')))
                helper.write_text(usb.replace('export function change', f"""
function simulate(args) {{
    if (args[0] == '/bin/umount') {{ fs.writefile('{mounts}', ''); return 0; }}
    if (join(' ', args) != '/bin/mount -t ext4 -o rw,nodev,nosuid,noexec /dev/sda1 ' + point) return 1;
    fs.writefile('{mounts}', '7 2 {dev} / ' + point + ' rw,nodev,nosuid,noexec - ext4 /dev/sda1 rw\\n');
    return 0;
}}
export function change"""))
                module = (module.replace("'/proc/self/fd/' + fd.fileno()", 'disk.path')
                          .replace('st.uid != 0', f'st.uid != {os.getuid()}')
                          .replace('file.uid != 0', f'file.uid != {os.getuid()}'))
                (base / 'store.uc').write_text(module)
                mounts.write_text('')
                interface = base / 'sys/bus/usb/devices/1-1:1.0'
                interface.mkdir(parents=True)
                (interface/'bInterfaceClass').write_text('08\n')
                self.assertTrue(run('status')['storageMissing'])
                token = run('status')['volumes'][0]['token']
                self.assertIn('error', run('usbApply', dict(token=token,id=str(uuid.uuid4()))))
                self.assertFalse(mounts.read_text())
                # An unwritable preference must not leave a newly mounted drive behind.
                (conf / 'storage.json.new').mkdir()
                self.assertEqual(run('usbApply', dict(token=token,id=identifier))['error'], 'save')
                self.assertFalse(mounts.read_text())
                self.assertEqual(run('status')['mode'], 'ram')
                (conf / 'storage.json.new').rmdir()
                self.assertTrue(run('usbApply', dict(token=token,id=identifier))['ok'])
                self.assertEqual(run('status')['mode'], identifier)
                self.assertTrue(run('usbApply', dict(token='',id=identifier))['ok'])
                self.assertTrue(run('save', 'ram')['ok'])
                self.assertTrue(run('disconnect', run('status')['managed'])['ok'])
                self.assertIn('error', run('save', identifier))
                self.assertIn('error', run('attach', '/dev/sda1'))
                seq.write_text('43')
                self.assertIn('error', run('attach', token))
                seq.write_text('42')
                (real / 'ro').write_text('1')
                self.assertIn('error', run('attach', token))
                (real / 'ro').write_text('0')
                self.assertFalse(mounts.read_text())
                private = base / 'private'
                private.mkdir(mode=0o700, exist_ok=True)
                volume = private / 'volume'
                volume.mkdir()
                other = volume / 'other'
                other.write_text('preserve')
                self.assertIn('error', run('attach', token))
                self.assertEqual(other.read_text(), 'preserve')
                other.unlink()
                volume.rmdir()
                self.assertTrue(run('attach', token)['ok'])
                status = run('status')
                self.assertIn(identifier, status['choices'])
                self.assertEqual(status['mode'], 'ram')
                self.assertIn('error', run('disconnect', 'wrong'))
                self.assertTrue(run('disconnect', status['managed'])['ok'])
                self.assertFalse(mounts.read_text())
                record = '1 2 {} / /mnt/sda1 rw,relatime - ext4 /dev/sda1 rw\n'
                mounts.write_text(record.format(f'{os.major(device)}:{os.minor(device)}'))
                self.assertIn(identifier, run('status')['choices'])
                self.assertTrue(run('save', identifier)['ok'])
                mounts.write_text(record.format('999:999'))  # mount vanished before open
                run('checkpoint')
                self.assertFalse(list(disk.iterdir()))
                self.assertFalse(list(conf.glob('counts-*')))
                mounts.write_text(record.format(f'{os.major(device)}:{os.minor(device)}'))
                generation = json.loads((conf / 'storage.json').read_text())['key']
                existing = disk / ('.easywrt-counts-' + generation + '.new')
                existing.write_text('preserve')
                self.assertFalse(run('checkpoint')['ok'])
                self.assertEqual(existing.read_text(), 'preserve')
                existing.unlink()
                self.assertTrue(run('checkpoint')['ok'])
                self.assertTrue(run('clear')['ok'])
                self.assertFalse(list(disk.iterdir()))


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class StorageWithoutCloudTest(unittest.TestCase):
    def test_storage_without_cloud_or_sync_files(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                conf = base / 'conf'
                conf.mkdir()
                (conf / 'enabled').write_text('adguard')
                state = base / 'state.json'
                key = base / 'uuid'
                mounts = base / 'mounts'
                mounts.touch()
                (base / 'cortex').mkdir()
                usb = (ROOT / 'overlay/usr/share/ucode/cortex/usb.uc').read_text()
                (base / 'cortex/usb.uc').write_text(
                    usb.replace('/proc/self/mountinfo', str(mounts))
                    .replace('/sys/', str(base / 'sys') + '/')
                    .replace('/tmp/easywrt-log-drive', str(base / 'private'))
                    .replace('st.uid == 0', f'st.uid == {os.getuid()}')
                    .replace('st?.uid == 0', f'st?.uid == {os.getuid()}'))
                cloud_config = base / 'cloud/config.json'
                cloud_config.parent.mkdir()
                credentials = json.dumps(dict(origin='https://example.workers.dev', token='a' * 64))
                cloud_config.write_text(credentials)
                # Deliberately omit cloud.uc and sync.uc from the module path.
                module = (ROOT / 'overlay/usr/share/ucode/cortex/storage.uc').read_text()
                module = (module.replace('/etc/easywrt-activity', str(conf))
                          .replace('/tmp/easywrt-activity/state.json', str(state))
                          .replace('/etc/easywrt-cloud/config.json', str(cloud_config))
                          .replace('/etc/easywrt-cloud', str(cloud_config.parent))
                          .replace('/proc/sys/kernel/random/uuid', str(key))
                          .replace('/proc/self/mountinfo', str(mounts))
                          .replace("fs.stat('/etc').uid", str(os.getuid())))
                (base / 'store.uc').write_text(module)

                def run(action, mode=''):
                    key.write_text(str(uuid.uuid4()))
                    expr = f'import {{ storage }} from "store"; print(storage("{action}", {json.dumps(mode)}));'
                    out = subprocess.check_output([binary, '-L', str(binary.parent / '*.so'),
                                                   '-L', str(base / '*.uc'), '-e', expr], timeout=3)
                    return json.loads(out)

                self.assertTrue(run('status')['first'])
                self.assertTrue(run('save', 'flash')['ok'])
                data = dict(since=int(time.time()), domains={'example.org': 3}, dropped=0, position=50, secret='omit')
                state.write_text(json.dumps(data))
                self.assertTrue(run('checkpoint')['ok'])
                checkpoint, = conf.glob('counts-*')
                self.assertEqual(set(json.loads(checkpoint.read_text())), {'since', 'domains', 'total', 'dropped'})
                state.unlink()
                self.assertTrue(run('restore')['ok'])
                self.assertEqual(json.loads(state.read_text())['domains'], data['domains'])
                self.assertTrue(run('clear')['ok'])
                self.assertFalse(checkpoint.exists())
                self.assertEqual(run('export')['counts']['domains'], data['domains'])

                # Invalid hosts are skipped and their queries counted as dropped.
                state.write_text(json.dumps(dict(data, domains={'example.org': 3, '-bad.example': 2, 'bad.exa_mple': 1})))
                exported = run('export')['counts']
                self.assertEqual(exported['domains'], {'example.org': 3})
                self.assertEqual(exported['total'], 3)
                self.assertEqual(exported['dropped'], 3)

                # A retained Cloudflare preference stays inert without the optional module.
                (conf / 'storage.json').write_text(json.dumps(dict(mode='cloud', key=str(uuid.uuid4()), scope='domains')))
                self.assertEqual(run('status')['mode'], 'cloud')
                info = run('cloudStatus')
                self.assertFalse(info['configured'])
                self.assertFalse(info['active'])
                self.assertFalse(info['available'])
                self.assertEqual(run('sync'), {'idle': True})
                self.assertEqual(run('seal'), {'idle': True})
                for action, arg in [('cloudScope', 'totals'), ('history', {'days': 7}),
                                    ('cloudDisconnect', ''), ('connect', dict(origin='https://a.b.workers.dev', token='a' * 64))]:
                    self.assertEqual(run(action, arg), {'error': 'unavailable'})
                self.assertEqual(run('status')['mode'], 'cloud')
                result = run('save', 'ram')
                self.assertTrue(result['ok'])
                self.assertFalse(result.get('stopped'))
                self.assertEqual(run('status')['mode'], 'ram')
                self.assertEqual(run('sync'), {'idle': True})
                # Existing cloud credentials are left untouched by storage.
                self.assertEqual(cloud_config.read_text(), credentials)


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class StorageReattachTest(unittest.TestCase):
    def test_opt_in_boot_reattach_and_manual_disconnect(self):
        for binary in BUILDS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                conf = base / 'conf'
                conf.mkdir()
                (conf / 'enabled').write_text('dnsmasq')
                state = base / 'state.json'
                key = base / 'uuid'
                mounts = base / 'mounts'
                mounts.touch()
                (base / 'cortex').mkdir()
                identifier = str(uuid.uuid4())

                disk = base / 'disk'
                disk.mkdir(mode=0o700)
                device = disk.stat().st_dev
                dev = f'{os.major(device)}:{os.minor(device)}'
                nodes = base / 'sys/class/block'
                nodes.mkdir(parents=True)
                real = base / 'usb1/sda/sda1'
                real.mkdir(parents=True)
                (nodes / 'sda1').symlink_to(real)
                (nodes / 'sda').symlink_to(real.parent)
                bydev = base / 'sys/dev/block'
                bydev.mkdir(parents=True)
                (bydev / dev).symlink_to(real)
                (real / 'dev').write_text(dev)
                (real / 'size').write_text('200000')
                (real / 'ro').write_text('0')
                (real / 'holders').mkdir()
                (real.parent / 'diskseq').write_text('42')

                usb = (ROOT / 'overlay/usr/share/ucode/cortex/usb.uc').read_text()
                usb = (usb.replace('/proc/self/mountinfo', str(mounts))
                       .replace('/sys/', str(base / 'sys') + '/')
                       .replace('/tmp/easywrt-log-drive', str(base / 'private'))
                       .replace('system([', 'simulate([')
                       .replace('st.uid == 0', f'st.uid == {os.getuid()}')
                       .replace('st?.uid == 0', f'st?.uid == {os.getuid()}'))
                usb = (usb.replace("fs.lstat('/dev/' + name)?.type", "'block'")
                       .replace("'/sbin/block info /dev/' + name + ' 2>/dev/null'",
                                f"`echo '/dev/sda1: UUID=\"{identifier}\" TYPE=\"ext4\"'`")
                       .replace('fs.realpath(m[3]) != m[3]', 'false')
                       .replace("fs.access(m[3], 'w')", 'true')
                       .replace('path: m[3]', f"path: '{disk}'")
                       .replace(r'\/tmp\/easywrt-log-drive\/volume', str(base / 'private/volume').replace('/', r'\/')))
                simulate = f"""
function simulate(args) {{
    if (args[0] == '/bin/umount') {{ fs.writefile('{mounts}', ''); return 0; }}
    if (join(' ', args) != '/bin/mount -t ext4 -o rw,nodev,nosuid,noexec /dev/sda1 ' + point) return 1;
    fs.writefile('{mounts}', '7 2 {dev} / ' + point + ' rw,nodev,nosuid,noexec - ext4 /dev/sda1 rw\\n');
    return 0;
}}
export function change"""
                usb = usb.replace('export function change', simulate)
                usb = usb.replace('after.media[v.id]?.path == point', f"after.media[v.id]?.path == '{disk}'")
                counter = base / 'scans'

                def build_usb(late=1):
                    text = usb
                    if late > 1:
                        text = text.replace('export function scan() {', f"""export function scan() {{
\tlet __n = int(trim(fs.readfile('{counter}') || '') || '0') + 1;
\tfs.writefile('{counter}', '' + __n);
\tif (__n < {late}) return {{ media: {{}}, volumes: [] }};""")
                    (base / 'cortex/usb.uc').write_text(text)

                build_usb()
                scsi = real.parent / 'port:1.0/host0/target0/0:0:0:0'
                scsi.mkdir(parents=True)
                (real.parent / 'device').symlink_to(scsi)
                serial = real.parent / 'serial'
                serial.write_text('drive-1')
                module = (ROOT / 'overlay/usr/share/ucode/cortex/storage.uc').read_text()
                module = (module.replace('/etc/easywrt-activity', str(conf))
                          .replace('/tmp/easywrt-activity/state.json', str(state))
                          .replace('/proc/sys/kernel/random/uuid', str(key))
                          .replace('/proc/self/mountinfo', str(mounts))
                          .replace("fs.stat('/etc').uid", str(os.getuid()))
                          .replace("'/proc/self/fd/' + fd.fileno()", 'disk.path')
                          .replace('st.uid != 0', f'st.uid != {os.getuid()}')
                          .replace('file.uid != 0', f'file.uid != {os.getuid()}')
                          .replace('/sys/class/block/', str(nodes) + '/')
                          .replace('/etc/easywrt-analytics', str(base / 'analytics'))
                  .replace('/tmp/easywrt-analytics', str(base / 'history'))
                          .replace('sleep(1000)', 'sleep(1)'))
                (base / 'store.uc').write_text(module)

                def run(action, mode=''):
                    key.write_text(str(uuid.uuid4()))
                    expr = f'import {{ storage }} from "store"; print(storage("{action}", {json.dumps(mode)}));'
                    return json.loads(subprocess.check_output([binary, '-L', str(binary.parent / '*.so'),
                                                               '-L', str(base / '*.uc'), '-e', expr], timeout=3))

                token = run('status')['volumes'][0]['token']
                self.assertTrue(run('usbApply', dict(token=token, id=identifier))['ok'])
                saved_pref = (conf / 'storage.json').read_text()
                saved_key = json.loads(saved_pref)['key']
                counts = dict(since=int(time.time()), domains={'example.org': 3}, total=3, dropped=0)
                state.write_text(json.dumps(counts))
                self.assertTrue(run('checkpoint')['ok'])
                saved = disk / ('.easywrt-counts-' + saved_key)
                saved_data = saved.read_text()
                managed = run('status')['managed']
                self.assertTrue(run('disconnect', managed)['ok'])
                state.unlink()

                # Without explicit approval a boot restore leaves the drive alone.
                self.assertEqual(run('restore'), {})
                self.assertFalse(mounts.read_text())
                self.assertFalse(state.exists())
                self.assertEqual((conf / 'storage.json').read_text(), saved_pref)

                self.assertTrue(run('approveReattach')['ok'])
                marker = conf / 'reattach.json'
                self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
                approval = json.loads(marker.read_text())
                self.assertEqual(approval['id'], identifier)
                self.assertEqual(approval['identity'], f'drive-1:200000:ext4:{identifier}')

                # Reapproval is safe; redirecting an active sampler to another drive is not.
                analytics = base / 'analytics'
                analytics.mkdir()
                flag = analytics / 'usb.enabled'
                flag.touch()
                self.assertTrue(run('approveReattach')['ok'])
                serial.write_text('drive-2')
                self.assertEqual(run('approveReattach')['error'], 'disable_analytics_usb_first')
                self.assertEqual(json.loads(marker.read_text()), approval)
                serial.write_text('drive-1')
                flag.unlink()

                # A matching drive is mounted through the validated attach flow
                # and its saved counts are restored without touching preference or history.
                self.assertTrue(run('restore')['ok'])
                self.assertIn(str(base / 'private/volume'), mounts.read_text())
                self.assertEqual(json.loads(state.read_text())['domains'], counts['domains'])
                self.assertEqual((conf / 'storage.json').read_text(), saved_pref)
                self.assertEqual(saved.read_text(), saved_data)

                # Manual disconnect is remembered; the next boot restore does not reattach.
                managed = run('status')['managed']
                self.assertTrue(run('disconnect', managed)['ok'])
                self.assertFalse(marker.exists())
                state.unlink()
                self.assertEqual(run('restore'), {})
                self.assertFalse(mounts.read_text())
                self.assertFalse(state.exists())

                # Re-approve, then change the stable device identity while keeping the UUID.
                self.assertTrue(run('approveReattach')['ok'])
                (real / 'size').write_text('200001')
                self.assertEqual(run('restore'), {})
                self.assertFalse(mounts.read_text())
                self.assertFalse(state.exists())
                (real / 'size').write_text('200000')

                # A different drive with the same geometry and filesystem is not approved.
                serial.write_text('other')
                self.assertEqual(run('restore'), {})
                self.assertFalse(mounts.read_text())
                serial.write_text('drive-1')
                counter.unlink(missing_ok=True)

                # The drive appears only on the third scan after collector restore starts.
                build_usb(3)
                self.assertTrue(run('restore')['ok'])
                self.assertGreaterEqual(int(counter.read_text()), 3)
                self.assertIn(str(base / 'private/volume'), mounts.read_text())
                self.assertEqual(json.loads(state.read_text())['domains'], counts['domains'])

                # A missing drive cannot hold the collector forever; wait is bounded.
                self.assertTrue(run('disconnect', run('status')['managed'])['ok'])
                self.assertTrue(run('approveReattach')['ok'])
                state.unlink()
                counter.write_text('0')
                build_usb(999)
                self.assertEqual(run('restore'), {})
                self.assertEqual(int(counter.read_text()), 6)
                self.assertFalse(mounts.read_text())
                self.assertFalse(state.exists())

                build_usb()
                # A preference change invalidates the old approval.
                self.assertTrue(run('save', 'flash')['ok'])
                self.assertFalse(marker.exists())
                self.assertEqual(run('approveReattach')['error'], 'mode')


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class StorageAutoReattachTest(unittest.TestCase):
    binary = BUILDS[0] if BUILDS else None

    def make_env(self, base, enabled=None):
        conf = base / 'conf'
        conf.mkdir()
        if enabled:
            (conf / 'enabled').write_text(enabled)
        state = base / 'state.json'
        key = base / 'uuid'
        mounts = base / 'mounts'
        mounts.touch()
        umount_log = base / 'umount.log'
        uuidfile = base / 'uuid.txt'
        identifier = str(uuid.uuid4())
        uuidfile.write_text(identifier)
        (base / 'cortex').mkdir()
        disk = base / 'disk'
        disk.mkdir(mode=0o700)
        device = disk.stat().st_dev
        dev = f'{os.major(device)}:{os.minor(device)}'
        nodes = base / 'sys/class/block'
        nodes.mkdir(parents=True)
        bydev = base / 'sys/dev/block'
        bydev.mkdir(parents=True)
        def add_device(name):
            diskname = name.rstrip('0123456789')
            real = base / f'usb1/{diskname}/{name}'
            real.mkdir(parents=True)
            (nodes / name).symlink_to(real)
            (nodes / diskname).symlink_to(real.parent)
            if (bydev / dev).is_symlink():
                (bydev / dev).unlink()
            (bydev / dev).symlink_to(real)
            (real / 'dev').write_text(dev)
            (real / 'size').write_text('200000')
            (real / 'ro').write_text('0')
            (real / 'holders').mkdir()
            (real.parent / 'diskseq').write_text('42')
            scsi = real.parent / 'port:1.0/host0/target0/0:0:0:0'
            scsi.mkdir(parents=True)
            (real.parent / 'device').symlink_to(scsi)
            (real.parent / 'serial').write_text('drive-1')

        add_device('sda1')
        usb = (ROOT / 'overlay/usr/share/ucode/cortex/usb.uc').read_text()
        start = usb.index('function probe(name) {')
        end = usb.index('function privateDir()')
        usb = usb[:start] + ("function probe(name) {\n"
                             f"\treturn {{ id: trim(fs.readfile('{uuidfile}') || ''), kind: 'ext4' }};\n"
                             "}\n\n") + usb[end:]
        usb = (usb.replace('/proc/self/mountinfo', str(mounts))
               .replace('/sys/', str(base / 'sys') + '/')
               .replace('/tmp/easywrt-log-drive', str(base / 'private'))
               .replace('system([', 'simulate([')
               .replace('st.uid == 0', f'st.uid == {os.getuid()}')
               .replace('st?.uid == 0', f'st?.uid == {os.getuid()}')
               .replace("fs.lstat('/dev/' + name)?.type", "'block'")
               .replace('fs.realpath(m[3]) != m[3]', 'false')
               .replace("fs.access(m[3], 'w')", 'true')
               .replace('path: m[3]', f"path: '{disk}'")
               .replace('after.media[v.id]?.path == point', f"after.media[v.id]?.path == '{disk}'")
               .replace(r'\/tmp\/easywrt-log-drive\/volume', str(base / 'private/volume').replace('/', r'\/')))
        simulate = f"""
function simulate(args) {{
    if (args[0] == '/bin/umount') {{
        fs.writefile('{umount_log}', join(' ', args) + '\\n');
        fs.writefile('{mounts}', '');
        return 0;
    }}
    let name = match(args[5] || '', /^\\/dev\\/(.*)$/)?.[1];
    if (join(' ', args) != '/bin/mount -t ext4 -o rw,nodev,nosuid,noexec /dev/' + name + ' ' + point) return 1;
    fs.writefile('{mounts}', '7 2 {dev} / ' + point + ' rw,nodev,nosuid,noexec - ext4 /dev/' + name + ' rw\\n');
    return 0;
}}
export function scan() {{"""
        usb = usb.replace('export function scan() {', simulate)
        (base / 'cortex/usb.uc').write_text(usb)
        module = (ROOT / 'overlay/usr/share/ucode/cortex/storage.uc').read_text()
        module = (module.replace('/etc/easywrt-activity', str(conf))
                  .replace('/tmp/easywrt-activity/state.json', str(state))
                  .replace('/proc/sys/kernel/random/uuid', str(key))
                  .replace('/proc/self/mountinfo', str(mounts))
                  .replace("fs.stat('/etc').uid", str(os.getuid()))
                  .replace("'/proc/self/fd/' + fd.fileno()", 'disk.path')
                  .replace('st.uid != 0', f'st.uid != {os.getuid()}')
                  .replace('file.uid != 0', f'file.uid != {os.getuid()}')
                  .replace('/sys/class/block/', str(nodes) + '/')
                  .replace('/etc/easywrt-analytics', str(base / 'analytics'))
                  .replace('/tmp/easywrt-analytics', str(base / 'history'))
                  .replace('sleep(1000)', 'sleep(1)'))
        (base / 'store.uc').write_text(module)
        env = dict(base=base, conf=conf, state=state, key=key, mounts=mounts,
                   umount_log=umount_log, uuidfile=uuidfile, identifier=identifier,
                   dev=dev, disk=disk, add_device=add_device, nodes=nodes,
                   bydev=bydev, point=base / 'private/volume')

        def run(action, mode=''):
            key.write_text(str(uuid.uuid4()))
            expr = f'import {{ storage }} from "store"; print(storage("{action}", {json.dumps(mode)}));'
            return json.loads(subprocess.check_output(
                [self.binary, '-L', str(self.binary.parent / '*.so'), '-L', str(base / '*.uc'), '-e', expr], timeout=3))

        env['run'] = run
        return env

    def approve(self, env, identity=None):
        marker = env['conf'] / 'reattach.json'
        marker.write_text(json.dumps({'id': env['identifier'],
                                      'identity': identity or f"drive-1:200000:ext4:{env['identifier']}"}))
        marker.chmod(0o600)
        return marker

    def set_mode(self, env):
        (env['conf'] / 'storage.json').write_text(json.dumps(
            {'mode': env['identifier'], 'key': str(uuid.uuid4())}))

    def mount_stale(self, env, dev, name='sda1'):
        env['mounts'].write_text(f"7 2 {dev} / {env['point']} rw,nodev,nosuid,noexec - ext4 /dev/{name} rw\n")
        (env['base'] / 'private').mkdir(mode=0o700, exist_ok=True)
        env['point'].mkdir(mode=0o700, exist_ok=True)
        (env['base'] / 'private/owner').write_text(f'7:{dev}')

    def test_other_history_is_bounded_and_unsaved_drive_reads_the_header(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            env = self.make_env(base, enabled=None)
            store = base / 'store.uc'
            store.write_text(store.read_text() +
                '\nexport function testOtherHistory(p) { return otherHistory(p); };\n'
                'export function testUnsavedDrive() { return unsavedDrive(); };\n')

            def check(expr):
                out = subprocess.check_output(
                    [self.binary, '-L', str(self.binary.parent / '*.so'),
                     '-L', str(base / '*.uc'), '-e',
                     f'import {{ testOtherHistory, testUnsavedDrive }} from "store"; print(sprintf("%J", {expr}));'],
                    timeout=3)
                return json.loads(out)

            point = env['point']
            (base / 'private').mkdir(mode=0o700, exist_ok=True)
            point.mkdir(mode=0o700)
            history = base / 'history'
            history.mkdir(mode=0o700)
            for name in ('regions', 'events', 'states'):
                (point / (name + '.json')).write_text('x')
                (history / (name + '.json')).write_text('x')
            self.assertFalse(check(f'testOtherHistory({json.dumps(str(point))})'))

            # Difference after the first 64 KiB chunk is still detected.
            big = 'a' * 70000
            (point / 'regions.json').write_text(big)
            (history / 'regions.json').write_text('a' * 69999 + 'b')
            self.assertTrue(check(f'testOtherHistory({json.dumps(str(point))})'))
            (point / 'regions.json').write_text(big)
            (history / 'regions.json').write_text(big)
            self.assertFalse(check(f'testOtherHistory({json.dumps(str(point))})'))

            # Size mismatch, symlinks and oversized equal-size files are not compared.
            (history / 'regions.json').write_text(big + 'x')
            self.assertTrue(check(f'testOtherHistory({json.dumps(str(point))})'))
            (history / 'regions.json').unlink()
            (history / 'regions.json').symlink_to(point / 'regions.json')
            self.assertTrue(check(f'testOtherHistory({json.dumps(str(point))})'))
            (history / 'regions.json').unlink()
            (history / 'regions.json').write_text(big)
            huge = 16 * 1024 * 1024 + 1
            with open(point / 'regions.json', 'wb') as f:
                f.truncate(huge)
            with open(history / 'regions.json', 'wb') as f:
                f.truncate(huge)
            self.assertTrue(check(f'testOtherHistory({json.dumps(str(point))})'))

            analytics = base / 'analytics'
            analytics.mkdir(mode=0o700)
            identity = f"drive-1:200000:ext4:{env['identifier']}"
            (analytics / 'unsaved-events.json').write_text(
                '{"drive":' + json.dumps(identity) + ',"pending":true,"data":"' + 'x' * 2000 + '"}')
            self.assertEqual(check('testUnsavedDrive()'), identity)

    def test_reattach_mounts_with_dns_off_and_leaves_counts_and_preference(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            env = self.make_env(base, enabled='dnsmasq')
            run = env['run']
            token = run('status')['volumes'][0]['token']
            self.assertTrue(run('usbApply', dict(token=token, id=env['identifier']))['ok'])
            self.assertTrue(run('approveReattach')['ok'])
            state_text = json.dumps(dict(since=int(time.time()), domains={'example.org': 4}, total=4, dropped=0))
            env['state'].write_text(state_text)
            self.assertTrue(run('checkpoint')['ok'])
            pref = (env['conf'] / 'storage.json').read_text()
            saved = list(env['disk'].glob('.easywrt-counts-*'))
            self.assertEqual(len(saved), 1)
            saved_text = saved[0].read_text()
            # Simulate unplug: hotplug removes the mount and mountpoint.
            env['mounts'].write_text('')
            (base / 'private/owner').unlink()
            env['point'].rmdir()
            env['state'].unlink()
            (env['conf'] / 'enabled').unlink()

            self.assertEqual(run('reattach'), {'ok': True})
            self.assertIn(str(env['point']), env['mounts'].read_text())
            self.assertFalse(env['state'].exists())
            self.assertEqual(saved[0].read_text(), saved_text)
            self.assertEqual((env['conf'] / 'storage.json').read_text(), pref)

    def test_replug_as_sdb1_cleans_stale_mount_and_attaches_new_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            env = self.make_env(base, enabled=None)
            for name in ('sda1', 'sda'):
                (env['nodes'] / name).unlink()
            (env['bydev'] / env['dev']).unlink()
            env['add_device']('sdb1')
            self.set_mode(env)
            self.approve(env)
            self.mount_stale(env, '9:9')
            self.assertEqual(env['run']('reattach'), {'ok': True})
            self.assertIn(' -l ', env['umount_log'].read_text())
            mounts = env['mounts'].read_text()
            self.assertIn('/dev/sdb1', mounts)
            self.assertIn(str(env['point']), mounts)
            self.assertNotIn('9:9', mounts)

    def test_existing_device_is_never_unmounted(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            env = self.make_env(base, enabled=None)
            self.set_mode(env)
            self.approve(env)
            self.mount_stale(env, env['dev'])
            before = env['mounts'].read_text()
            self.assertEqual(env['run']('reattach'), {'ok': True})
            self.assertFalse(env['umount_log'].exists())
            self.assertEqual(env['mounts'].read_text(), before)

    def test_reattach_requires_approval_and_matching_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            env = self.make_env(base, enabled=None)
            self.set_mode(env)
            run = env['run']
            # No approval.
            self.assertEqual(run('reattach'), {})
            self.assertEqual(env['mounts'].read_text(), '')
            # Approval present mounts, manual disconnect cancels it.
            self.approve(env)
            self.assertEqual(run('reattach'), {'ok': True})
            self.assertIn(str(env['point']), env['mounts'].read_text())
            self.assertTrue(run('disconnect', run('status')['managed'])['ok'])
            self.assertFalse((env['conf'] / 'reattach.json').exists())
            env['mounts'].write_text('')
            env['point'].exists() and env['point'].rmdir()
            self.assertEqual(run('reattach'), {})
            self.assertEqual(env['mounts'].read_text(), '')
            # Wrong serial, size or UUID never mounts.
            marker = self.approve(env)
            serial = base / 'usb1/sda/serial'
            size = base / 'usb1/sda/sda1/size'
            for change, restore in [
                (lambda: serial.write_text('other'), lambda: serial.write_text('drive-1')),
                (lambda: size.write_text('200001'), lambda: size.write_text('200000')),
                (lambda: env['uuidfile'].write_text(str(uuid.uuid4())),
                 lambda: env['uuidfile'].write_text(env['identifier'])),
            ]:
                change()
                self.assertEqual(run('reattach'), {})
                self.assertEqual(env['mounts'].read_text(), '')
                restore()
            self.assertTrue(marker.exists())

    def test_mode_changes_keep_drive_approval_only_while_analytics_uses_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            env = self.make_env(base, enabled='dnsmasq')
            run = env['run']
            (base / 'cortex/cloud.uc').write_text(
                "export function cloud(action) {\n"
                "  if (action == 'status') return { configured: true, provider: 'easywrt', options: { dns: true }, curl: true };\n"
                "  if (action == 'connect') return { ok: true };\n"
                "  if (action == 'disconnect') return { ok: true };\n"
                "  return {};\n"
                "};\n")
            token = run('status')['volumes'][0]['token']
            self.assertTrue(run('usbApply', dict(token=token, id=env['identifier']))['ok'])
            self.assertTrue(run('approveReattach')['ok'])
            marker = env['conf'] / 'reattach.json'
            analytics = base / 'analytics'
            analytics.mkdir(mode=0o700)
            flag = analytics / 'usb.enabled'
            flag.touch()

            for action, mode in [('save', 'ram'), ('save', 'flash'), ('cloudPaired', '')]:
                result = run(action, mode)
                self.assertTrue(result.get('ok'), (action, mode, result))
                self.assertTrue(marker.exists(), (action, mode))
            self.assertEqual(json.loads((env['conf'] / 'storage.json').read_text())['mode'], 'cloud')

            # Reattach still mounts the approved drive when DNS storage is not on it.
            env['mounts'].write_text('')
            (base / 'private/owner').unlink()
            env['point'].rmdir()
            self.assertEqual(run('reattach'), {'ok': True})
            self.assertIn(str(env['point']), env['mounts'].read_text())

            # Turning analytics off releases the drive on the next DNS mode change.
            flag.unlink()
            self.assertTrue(run('save', 'flash')['ok'])
            self.assertFalse(marker.exists())

            # Deliberate disconnect always removes the approval.
            self.set_mode(env)
            self.assertTrue(run('approveReattach')['ok'])
            self.assertTrue(run('disconnect', run('status')['managed'])['ok'])
            self.assertFalse(marker.exists())

    def test_broken_state_requires_explicit_approval_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            env = self.make_env(base, enabled='dnsmasq')
            store = base / 'store.uc'
            store.write_text(store.read_text().replace('/tmp/easywrt-log-drive/volume', str(env['disk'])))
            run = env['run']
            token = run('status')['volumes'][0]['token']
            self.assertTrue(run('usbApply', dict(token=token, id=env['identifier']))['ok'])
            marker = env['conf'] / 'reattach.json'
            self.assertTrue(run('approveReattach')['ok'])
            marker.unlink()
            # Cloud mode with analytics still using the mounted drive and router copies.
            (env['conf'] / 'storage.json').write_text(json.dumps(
                {'mode': 'cloud', 'key': str(uuid.uuid4()), 'scope': 'totals'}))
            analytics = base / 'analytics'
            analytics.mkdir(mode=0o700)
            flag = analytics / 'usb.enabled'
            flag.touch()
            identity = f"drive-1:200000:ext4:{env['identifier']}"
            (analytics / 'unsaved-events.json').write_text(json.dumps(
                {'drive': identity, 'pending': False,
                 'data': {'since': int(time.time()), 'domains': {'example.org': 2}, 'total': 2, 'dropped': 0}}))
            self.assertEqual(run('reattach'), {})
            self.assertFalse(marker.exists())

            approved = run('approveMounted')
            self.assertEqual(approved, {'ok': True, 'id': env['identifier']})
            record = json.loads(marker.read_text())
            self.assertEqual(record, {'id': env['identifier'], 'identity': identity})
            self.assertEqual(run('approveMounted'), {'ok': True, 'id': env['identifier']})
            marker.unlink()

            # Without a router copy naming this drive, different history on it blocks approval.
            history = base / 'history'
            history.mkdir(mode=0o700)
            (history / 'regions.json').write_text('{"a":1}')
            (env['disk'] / 'regions.json').write_text('{"b":2}')
            self.assertTrue(run('approveMounted')['ok'])
            marker.unlink()
            copy = (analytics / 'unsaved-events.json').read_text()
            (analytics / 'unsaved-events.json').unlink()
            self.assertEqual(run('approveMounted'), {'error': 'conflict'})
            self.assertFalse(marker.exists())
            (env['disk'] / 'regions.json').write_text('{"a":1}')
            self.assertTrue(run('approveMounted')['ok'])
            marker.unlink()

            # An unplugged and returned drive is found again by the copy's drive name.
            (analytics / 'unsaved-events.json').write_text(copy)
            env['mounts'].write_text('')
            (base / 'private/owner').unlink()
            result = run('approveMounted')
            self.assertNotEqual(result, {'error': 'disk'})
            marker.unlink(missing_ok=True)
            flag.unlink()
            self.assertEqual(run('approveMounted'), {'error': 'unused'})

    def test_reattach_waits_for_a_busy_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = self.make_env(Path(tmp))
            self.set_mode(env)
            self.approve(env)
            store = Path(tmp) / 'store.uc'
            store.write_text(store.read_text().replace('sleep(1)', 'sleep(200)'))
            fd = os.open(env['conf'], os.O_RDONLY)
            fcntl.flock(fd, fcntl.LOCK_EX)
            timer = threading.Timer(0.3, os.close, (fd,))
            timer.start()
            self.assertEqual(env['run']('reattach'), {'ok': True})
            timer.join()

    def test_status_never_mounts_or_unmounts(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            env = self.make_env(base, enabled=None)
            self.set_mode(env)
            self.approve(env)
            # Stale mount present: status leaves it alone.
            self.mount_stale(env, '9:9')
            stale = env['mounts'].read_text()
            self.assertEqual(env['run']('status')['managed'], '7:9:9')
            self.assertFalse(env['umount_log'].exists())
            self.assertEqual(env['mounts'].read_text(), stale)
            # No mount: status does not attach the approved drive.
            env['mounts'].write_text('')
            (base / 'private/owner').unlink()
            env['point'].rmdir()
            env['run']('status')
            self.assertEqual(env['mounts'].read_text(), '')
            self.assertFalse(env['umount_log'].exists())

    def test_hotplug_hook_runs_reattach_only_for_sd_add_with_approval(self):
        hook = (ROOT / 'overlay/etc/hotplug.d/block/90-easywrt-storage').read_text()
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            approval = base / 'reattach.json'
            calls = base / 'calls'
            cli = base / 'easywrt-storage.uc'
            cli.write_text(f"#!/bin/sh\necho \"$@\" >> '{calls}'\n")
            cli.chmod(0o700)
            script = base / 'hook.sh'
            script.write_text(hook.replace('/etc/easywrt-activity/reattach.json', str(approval))
                                  .replace('/usr/libexec/easywrt-storage.uc', str(cli)))

            def run(action, name):
                env = os.environ.copy()
                env['ACTION'] = action
                env['DEVNAME'] = name
                # The hook runs the helper in the background; wait for it here.
                subprocess.run(['sh', '-c', '. "$0"; wait', str(script)], env=env, check=True, timeout=3)

            run('add', 'sda1')
            self.assertFalse(calls.exists())
            approval.write_text('{}')
            run('remove', 'sda1')
            run('add', 'mmcblk0p1')
            self.assertFalse(calls.exists())
            run('add', 'sda1')
            self.assertEqual(calls.read_text(), 'reattach\n')
            run('add', 'sdb')
            self.assertEqual(calls.read_text(), 'reattach\nreattach\n')


@unittest.skipUnless(len(BUILDS) > 1, 'requires both local ucode builds')
class StorageAutoReattachOtherBuildTest(StorageAutoReattachTest):
    binary = BUILDS[-1] if BUILDS else None
