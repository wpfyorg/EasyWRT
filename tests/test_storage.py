import json
import os
from pathlib import Path
import subprocess
import tempfile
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
