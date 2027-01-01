import fcntl
import json
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'overlay/usr/share/ucode/cortex/analyticsstore.uc'
USB_SOURCE = ROOT / 'overlay/usr/share/ucode/cortex/usb.uc'
BINS = [p / 'ucode' for p in [ROOT / '.work/ctest25']
        if (p / 'ucode').is_file() and (p / 'fs.so').is_file()]


def rewrite(module, base, ram, flash, activity, point, uptime='5000.00 1.0'):
    return (module.replace('/tmp/easywrt-analytics', str(ram))  # noqa: S108
            .replace('/etc/easywrt-analytics', str(flash))
            .replace('/etc/easywrt-activity', str(activity))
            .replace('/tmp/easywrt-log-drive/volume', str(point))  # noqa: S108
            .replace('/sys/class/block/', str(base / 'sys/class/block') + '/')
            .replace("fs.readfile('/proc/uptime', 32)", repr(uptime))
            .replace('st.uid == 0', f'st.uid == {os.getuid()}')
            .replace('st.uid != 0', f'st.uid != {os.getuid()}'))


def runner(binary, base, uptime=None):
    def run(expr):
        code = f'import * as s from "analyticsstore"; print(sprintf("%J", {expr}));'
        out = subprocess.check_output(
            [str(binary), '-L', str(binary.parent / '*.so'), '-L', str(base / '*.uc'),
             '-e', code], timeout=5)
        return json.loads(out)
    return run


def simple_sysfs(base, serial='drive-1'):
    (base / 'sys/class/block/sda/device').mkdir(parents=True, exist_ok=True)
    (base / 'sys/serial').write_text(serial)


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class AnalyticsStoreTest(unittest.TestCase):
    def test_contract_and_persistence(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram = base / 'ram'
                flash = base / 'flash'
                usb = base / 'usb'
                usb.mkdir(mode=0o700)
                activity = base / 'activity'
                activity.mkdir(mode=0o700)
                state = base / 'usbstate.json'
                (base / 'cortex').mkdir()
                (base / 'cortex/usb.uc').write_text(
                    "import * as fs from 'fs';\n"
                    f"export function scan() {{ let raw = fs.readfile('{state}', 4096); return raw ? json(raw) : null; }};\n")
                module = rewrite(SOURCE.read_text(), base, ram, flash, activity, usb)
                (base / 'analyticsstore.uc').write_text(module)
                simple_sysfs(base)
                run = runner(binary, base)

                self.assertEqual(run('s.read("regions")'), None)
                self.assertEqual(run('s.read("../x")'), None)
                self.assertFalse(run('s.write("../x", {})'))
                self.assertFalse(run('s.write("regions", "text")'))
                self.assertFalse(run('s.write("regions", 3)'))
                self.assertTrue(run('s.write("regions", {a: 1})'))
                self.assertEqual(run('s.read("regions")'), {'a': 1})
                self.assertEqual((ram / 'regions.json').stat().st_mode & 0o777, 0o600)
                self.assertEqual(ram.stat().st_mode & 0o777, 0o700)
                self.assertFalse(run('s.write("events", {x: sprintf("%0600000d", 1)})'))

                # No persistence opt-in means no flash directory is created.
                self.assertEqual(run('s.checkpoint(false)'), {'ok': True, 'skipped': 'disabled'})
                self.assertFalse(flash.exists())

                # Symlinks in RAM are rejected and their targets preserved.
                outside = base / 'outside'
                outside.write_text('keep')
                (ram / 'regions.json').unlink()
                (ram / 'regions.json').symlink_to(outside)
                self.assertEqual(run('s.read("regions")'), None)
                self.assertFalse(run('s.write("regions", {a: 2})'))
                self.assertEqual(outside.read_text(), 'keep')
                (ram / 'regions.json').unlink()

                # Explicit flash opt-in: write, checkpoint, restore.
                flash.mkdir(mode=0o700)
                self.assertTrue(run('s.write("regions", {a: 1})'))
                self.assertTrue(run('s.write("events", [{t: 5}])'))
                self.assertEqual(run('s.checkpoint(false)'), {'ok': True})
                self.assertTrue((flash / 'regions.json').exists())
                self.assertEqual((flash / 'regions.json').stat().st_mode & 0o777, 0o600)
                self.assertEqual(run('s.checkpoint(false)'), {'ok': True, 'skipped': 'interval'})
                (ram / 'regions.json').unlink()
                (ram / 'events.json').unlink()
                self.assertEqual(run('s.restore()'), {'ok': True})
                self.assertEqual(run('s.read("regions")'), {'a': 1})
                self.assertEqual(run('s.read("events")'), [{'t': 5}])

                # Live RAM is not overwritten by restore.
                self.assertTrue(run('s.write("regions", {live: true})'))
                self.assertEqual(run('s.restore()'), {'ok': True})
                self.assertEqual(run('s.read("regions")'), {'live': True})

                # Force ignores interval; old mtime becomes due again.
                self.assertTrue(run('s.write("regions", {a: 3})'))
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})
                self.assertEqual(json.loads((flash / 'regions.json').read_text()), {'a': 3})
                old = time.time() - 90000
                os.utime(flash / 'regions.json', (old, old))
                os.utime(flash / 'events.json', (old, old))
                self.assertTrue(run('s.write("regions", {a: 4})'))
                self.assertEqual(run('s.checkpoint(false)'), {'ok': True})
                self.assertEqual(json.loads((flash / 'regions.json').read_text()), {'a': 4})

                # Untrusted target files are never loaded or overwritten.
                outside.write_text('not json')
                (flash / 'events.json').unlink()
                (flash / 'events.json').symlink_to(outside)
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'target'})
                self.assertEqual(outside.read_text(), 'not json')
                (ram / 'events.json').unlink()
                self.assertEqual(run('s.restore()'), {'error': 'data'})
                self.assertIsNone(run('s.read("events")'))
                (flash / 'events.json').unlink()
                (flash / 'events.json').write_text('"bad"')
                self.assertEqual(run('s.restore()'), {'error': 'data'})
                (flash / 'events.json').write_text('{"ok": 1}')

                # USB marker requires a live managed mount and an explicit
                # storage approval; there is no flash fallback.
                (flash / 'regions.json').unlink()
                (flash / 'events.json').unlink()
                marker = flash / 'usb.enabled'
                marker.write_text('')
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})
                self.assertEqual(run('s.restore()'), {'error': 'usb'})
                self.assertFalse((usb / 'regions.json').exists())

                dev = usb.stat().st_dev
                devstr = f'{os.major(dev)}:{os.minor(dev)}'
                identifier = '11111111-2222-3333-4444-555555555555'
                identity = f'sda1:{devstr}:42:200000:ext4:{identifier}'

                # Mounted drive without persisted approval is rejected.
                state.write_text(json.dumps({'managed': '7:' + devstr, 'media': {
                    identifier: {'path': str(usb), 'dev': devstr, 'identity': identity}},
                    'volumes': [{'name': 'sda1', 'id': identifier, 'kind': 'ext4',
                                 'bytes': 102400000, 'mounted': True}]}))
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})
                self.assertFalse((usb / 'regions.json').exists())
                self.assertFalse(run('s.usbReady()'))

                # Approval with a different device identity is rejected.
                approval = activity / 'reattach.json'
                approval.write_text(json.dumps({'id': identifier, 'identity': 'other:200000:ext4:' + identifier}))
                os.chmod(approval, 0o600)
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})
                self.assertFalse(run('s.usbReady()'))

                # Matching persisted approval and real-shaped scan contract.
                approval.write_text(json.dumps({'id': identifier, 'identity': 'drive-1:200000:ext4:' + identifier}))
                os.chmod(approval, 0o600)
                lockfd = os.open(usb, os.O_RDONLY)
                try:
                    fcntl.flock(lockfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.assertTrue(run('s.usbReady()'))
                finally:
                    os.close(lockfd)
                self.assertTrue(run('s.write("events", {ok: 1})'))
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})
                self.assertTrue((usb / 'regions.json').exists())
                self.assertFalse((flash / 'regions.json').exists())
                (ram / 'regions.json').unlink()
                (ram / 'events.json').unlink()
                self.assertEqual(run('s.restore()'), {'ok': True})
                self.assertEqual(run('s.read("regions")'), {'a': 4})
                self.assertEqual(run('s.read("events")'), {'ok': 1})

                # Replaced USB volume (different UUID) is never accepted just
                # because it is mounted as the managed volume.
                other = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
                state.write_text(json.dumps({'managed': '7:' + devstr, 'media': {
                    other: {'path': str(usb), 'dev': devstr,
                            'identity': f'sda1:{devstr}:43:200000:ext4:{other}'}},
                    'volumes': [{'name': 'sda1', 'id': other, 'kind': 'ext4',
                                 'bytes': 102400000, 'mounted': True}]}))
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})
                self.assertEqual(run('s.restore()'), {'error': 'usb'})
                self.assertFalse(run('s.usbReady()'))

                # A running sampler must not follow a changed approval, even on forced stop.
                replacement = json.dumps({'id': other, 'identity': 'drive-1:200000:ext4:' + other})
                (usb / 'events.json').write_text('[{"saved":true}]')
                code = (f'import * as s from "analyticsstore"; import * as fs from "fs"; '
                        f's.pin(); fs.writefile("{approval}", {json.dumps(replacement)}); '
                        'print(sprintf("%J", s.checkpoint(true)));')
                out = subprocess.check_output([str(binary), '-L', str(binary.parent / '*.so'),
                                               '-L', str(base / '*.uc'), '-e', code], timeout=5)
                self.assertEqual(json.loads(out), {'error': 'usb'})
                self.assertTrue(run('s.usbReady()'))  # A new process sees a valid, approved replacement.
                self.assertEqual(json.loads((usb / 'events.json').read_text()), [{'saved': True}])
                approval.write_text(json.dumps({'id': identifier, 'identity': 'drive-1:200000:ext4:' + identifier}))

                # Device-number mismatch and a non-managed mount path fail closed.
                state.write_text(json.dumps({'managed': '7:999:999', 'media': {
                    identifier: {'path': str(usb), 'dev': devstr, 'identity': identity}}}))
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})
                state.write_text(json.dumps({'managed': '7:' + devstr, 'media': {
                    identifier: {'path': str(base), 'dev': devstr, 'identity': identity}}}))
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})
                state.write_text(json.dumps({'managed': '8:1', 'media': {
                    identifier: {'path': str(usb), 'dev': devstr, 'identity': identity}}}))
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})

                # Symlinked marker or directory is rejected.
                marker.unlink()
                marker.symlink_to(outside)
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'marker'})
                marker.unlink()

    def test_unsaved_merge_preserves_drive_and_router_history(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram = base / 'ram'
                flash = base / 'flash'
                flash.mkdir(mode=0o700)
                usb = base / 'usb'
                usb.mkdir(mode=0o700)
                activity = base / 'activity'
                activity.mkdir(mode=0o700)
                state = base / 'usbstate.json'
                (base / 'cortex').mkdir()
                (base / 'cortex/usb.uc').write_text(
                    "import * as fs from 'fs';\n"
                    f"export function scan() {{ let raw = fs.readfile('{state}', 4096); return raw ? json(raw) : null; }};\n")
                module = rewrite(SOURCE.read_text(), base, ram, flash, activity, usb)
                (base / 'analyticsstore.uc').write_text(module)
                simple_sysfs(base)
                run = runner(binary, base)

                dev = usb.stat().st_dev
                devstr = f'{os.major(dev)}:{os.minor(dev)}'
                identifier = '11111111-2222-3333-4444-555555555555'
                identity = f'sda1:{devstr}:42:200000:ext4:{identifier}'
                stable = f'drive-1:200000:ext4:{identifier}'
                state.write_text(json.dumps({'managed': '7:' + devstr, 'media': {
                    identifier: {'path': str(usb), 'dev': devstr, 'identity': identity}}}))
                approval = activity / 'reattach.json'
                approval.write_text(json.dumps({'id': identifier, 'identity': stable}))
                os.chmod(approval, 0o600)
                (flash / 'usb.enabled').write_text('')

                self.assertTrue(run('s.write("events", [{a: 1}])'))
                unsaved = flash / 'unsaved-events.json'
                unsaved.write_text(json.dumps({'drive': stable, 'pending': True, 'data': [{'b': 2}]}))
                os.chmod(unsaved, 0o600)
                merge = '{events: function(a, b) { return [...a, ...b]; }}'
                # A copy written since boot came from this RAM history already.
                self.assertEqual(run(f's.loadUnsaved({merge})'), {'ok': True})
                self.assertEqual(run('s.read("events")'), [{'a': 1}])
                os.utime(unsaved, (1, 1))
                # A failed memory write leaves the copy to be merged on retry.
                huge = '{events: function(a, b) { return [sprintf("%0600000d", 1)]; }}'
                self.assertEqual(run(f's.loadUnsaved({huge})'), {'error': 'write'})
                self.assertEqual(run('s.read("events")'), [{'a': 1}])
                self.assertEqual(run('s.loadUnsaved({events: function(a, b) { let out = []; for (let x in a) push(out, x); for (let x in b) push(out, x); return out; }})'), {'ok': True})
                self.assertEqual(run('s.read("events")'), [{'b': 2}, {'a': 1}])
                # Restarting the collector must not add the same copy twice.
                self.assertEqual(run(f's.loadUnsaved({merge})'), {'ok': True})
                self.assertEqual(run('s.read("events")'), [{'b': 2}, {'a': 1}])

                (usb / 'events.json').write_text(json.dumps([{'c': 3}]))
                os.chmod(usb / 'events.json', 0o600)
                self.assertEqual(run('s.restore({events: function(a, b) { let out = []; for (let x in a) push(out, x); for (let x in b) push(out, x); return out; }})'), {'ok': True})
                self.assertEqual(run('s.read("events")'), [{'c': 3}, {'b': 2}, {'a': 1}])
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})
                self.assertEqual(json.loads((usb / 'events.json').read_text()), [{'c': 3}, {'b': 2}, {'a': 1}])
                self.assertFalse(unsaved.exists())

    def test_checkpoint_interval_is_per_key(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram = base / 'ram'
                flash = base / 'flash'
                flash.mkdir(mode=0o700)
                activity = base / 'activity'
                activity.mkdir(mode=0o700)
                (base / 'cortex').mkdir()
                module = rewrite(SOURCE.read_text(), base, ram, flash, activity, base / 'usb')
                (base / 'analyticsstore.uc').write_text(module)
                run = runner(binary, base)

                self.assertTrue(run('s.write("regions", {a: 1})'))
                self.assertEqual(run('s.checkpoint(false)'), {'ok': True})
                self.assertTrue((flash / 'regions.json').exists())
                self.assertFalse((flash / 'events.json').exists())

                # A new key is written immediately while existing keys stay throttled.
                self.assertTrue(run('s.write("regions", {a: 2})'))
                self.assertTrue(run('s.write("events", [{t: 1}])'))
                self.assertEqual(run('s.checkpoint(false)'), {'ok': True})
                self.assertEqual(json.loads((flash / 'regions.json').read_text()), {'a': 1})
                self.assertEqual(json.loads((flash / 'events.json').read_text()), [{'t': 1}])
                self.assertEqual(run('s.checkpoint(false)'), {'ok': True, 'skipped': 'interval'})

                old = time.time() - 90000
                os.utime(flash / 'regions.json', (old, old))
                self.assertEqual(run('s.checkpoint(false)'), {'ok': True})
                self.assertEqual(json.loads((flash / 'regions.json').read_text()), {'a': 2})
                self.assertEqual(json.loads((flash / 'events.json').read_text()), [{'t': 1}])

    def test_pending_blocks_checkpoint_and_fails_safe(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram = base / 'ram'
                flash = base / 'flash'
                flash.mkdir(mode=0o700)
                activity = base / 'activity'
                activity.mkdir(mode=0o700)
                (base / 'cortex').mkdir()
                module = rewrite(SOURCE.read_text(), base, ram, flash, activity, base / 'usb')
                (base / 'analyticsstore.uc').write_text(module)
                run = runner(binary, base)
                pending = ram / 'pending.json'

                self.assertTrue(run('s.write("events", {live: 1})'))
                self.assertTrue(run('s.markPending()'))
                self.assertTrue(pending.exists())
                self.assertEqual(pending.stat().st_mode & 0o777, 0o600)
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'pending'})
                self.assertEqual(run('s.checkpoint(false)'), {'error': 'pending'})
                self.assertFalse((flash / 'events.json').exists())

                # Malformed pending files fail closed.
                for bad in ('not json', '{"events": 5}', '{"bogus": ""}', '[1]'):
                    pending.write_text(bad)
                    os.chmod(pending, 0o600)
                    self.assertFalse(run('s.markPending()'))
                    self.assertEqual(run('s.restore()'), {'error': 'pending'})
                    self.assertEqual(run('s.checkpoint(true)'), {'error': 'pending'})
                    self.assertFalse((flash / 'events.json').exists())

                # Corrupt saved history is never overwritten, even with a merger.
                (flash / 'events.json').write_text('"bad"')
                os.chmod(flash / 'events.json', 0o600)
                pending.write_text('{"events": ""}')
                os.chmod(pending, 0o600)
                self.assertEqual(
                    run('s.restore({events: (a, b) => ({a: a, b: b})})'),
                    {'error': 'data'})
                self.assertEqual((flash / 'events.json').read_text(), '"bad"')
                self.assertEqual(run('s.read("events")'), {'live': 1})
                self.assertTrue(pending.exists())
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'pending'})

                # A valid saved file merges, clears pending and checkpoints.
                (flash / 'events.json').write_text('{"saved": 1}')
                os.chmod(flash / 'events.json', 0o600)
                self.assertEqual(
                    run('s.restore({events: (a, b) => ({saved: a.saved, live: b.live})})'),
                    {'ok': True})
                self.assertEqual(run('s.read("events")'), {'saved': 1, 'live': 1})
                self.assertEqual(json.loads((flash / 'events.json').read_text()),
                                 {'saved': 1, 'live': 1})
                self.assertEqual(json.loads(pending.read_text()), {})
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})

                # Pending with no saved file only clears the entry.
                (flash / 'events.json').unlink()
                pending.write_text('{"events": ""}')
                os.chmod(pending, 0o600)
                self.assertEqual(run('s.restore({events: (a, b) => ({a: a, b: b})})'),
                                 {'ok': True})
                self.assertEqual(run('s.read("events")'), {'saved': 1, 'live': 1})
                self.assertEqual(json.loads(pending.read_text()), {})

                # A recorded stamp that differs from RAM means the merged write
                # already landed: clear only and do not call the merger again.
                (flash / 'events.json').write_text('{"n": 10}')
                os.chmod(flash / 'events.json', 0o600)
                self.assertTrue(run('s.write("events", {n: 11})'))
                pending.write_text('{"events": "1:1:1"}')
                os.chmod(pending, 0o600)
                self.assertEqual(
                    run('s.restore({events: (a, b) => ({n: a.n + b.n})})'),
                    {'ok': True})
                self.assertEqual(run('s.read("events")'), {'n': 11})
                self.assertEqual(json.loads((flash / 'events.json').read_text()), {'n': 11})

    def test_switch_check_refuses_distinct_saved_history(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram = base / 'ram'
                flash = base / 'flash'
                flash.mkdir(mode=0o700)
                activity = base / 'activity'
                activity.mkdir(mode=0o700)
                (base / 'cortex').mkdir()
                module = rewrite(SOURCE.read_text(), base, ram, flash, activity, base / 'usb')
                (base / 'analyticsstore.uc').write_text(module)
                run = runner(binary, base)

                self.assertTrue(run('s.write("regions", [{t: 30}])'))
                (flash / 'regions.json').write_text('[{ "t": 10 }, { "t": 20 }]')
                os.chmod(flash / 'regions.json', 0o600)
                self.assertEqual(run('s.switchCheck()'), {'error': 'conflict'})
                self.assertEqual(json.loads((flash / 'regions.json').read_text()),
                                 [{'t': 10}, {'t': 20}])
                self.assertEqual(run('s.read("regions")'), [{'t': 30}])

                # Same data or a target missing a key is safe: restore merges
                # only missing keys and never replaces distinct history.
                (flash / 'regions.json').write_text('[{"t":30}]')
                self.assertEqual(run('s.switchCheck()'), {'ok': True})
                (flash / 'regions.json').unlink()
                (flash / 'events.json').write_text('{"saved": 1}')
                os.chmod(flash / 'events.json', 0o600)
                self.assertEqual(run('s.switchCheck()'), {'ok': True})

                # Untrusted or malformed target files fail closed.
                (flash / 'events.json').unlink()
                outside = base / 'outside'
                outside.write_text('keep')
                (flash / 'events.json').symlink_to(outside)
                self.assertEqual(run('s.switchCheck()'), {'error': 'target'})
                self.assertEqual(outside.read_text(), 'keep')
                (flash / 'events.json').unlink()
                (flash / 'events.json').write_text('"bad"')
                self.assertEqual(run('s.switchCheck()'), {'error': 'data'})

    def test_pinned_mode_ignores_marker_changes(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram = base / 'ram'
                flash = base / 'flash'
                flash.mkdir(mode=0o700)
                activity = base / 'activity'
                activity.mkdir(mode=0o700)
                (base / 'cortex').mkdir()
                module = rewrite(SOURCE.read_text(), base, ram, flash, activity, base / 'usb')
                (base / 'analyticsstore.uc').write_text(module)
                marker = flash / 'usb.enabled'

                def run_script(body, base=base, binary=binary):
                    code = ('import * as fs from "fs"; import * as s from "analyticsstore";\n'
                            + body)
                    out = subprocess.check_output(
                        [str(binary), '-L', str(binary.parent / '*.so'),
                         '-L', str(base / '*.uc'), '-e', code], timeout=5)
                    return json.loads(out)

                # Pinned to flash: a later USB marker must not redirect or write.
                result = run_script(
                    's.write("regions", [{t: 30}]);\n'
                    'let p = s.pin();\n'
                    f'fs.writefile("{marker}", "1\\n");\n'
                    'let r = s.checkpoint(true);\n'
                    'print(sprintf("%J", {p: p, r: r}));')
                self.assertEqual(result, {'p': 'flash', 'r': {'error': 'changed'}})
                self.assertFalse((flash / 'regions.json').exists())

                # Pinned to USB: removing the marker must not fall back to flash.
                marker.write_text('')
                result = run_script(
                    's.write("regions", [{t: 30}]);\n'
                    'let p = s.pin();\n'
                    f'fs.unlink("{marker}");\n'
                    'let r = s.checkpoint(true);\n'
                    'print(sprintf("%J", {p: p, r: r}));')
                self.assertEqual(result, {'p': 'usb', 'r': {'error': 'changed'}})
                self.assertFalse((flash / 'regions.json').exists())

    def test_real_usb_scan_contract_and_replacement(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp).resolve()
                ram = base / 'ram'
                flash = base / 'flash'
                flash.mkdir(mode=0o700)
                activity = base / 'activity'
                activity.mkdir(mode=0o700)
                private = base / 'private'
                private.mkdir(mode=0o700)
                point = private / 'volume'
                point.mkdir(mode=0o700)
                (base / 'cortex').mkdir()

                identifier = '11111111-2222-3333-4444-555555555555'
                dev = point.stat().st_dev
                devstr = f'{os.major(dev)}:{os.minor(dev)}'

                mounts = base / 'mounts'
                mounts.write_text(f'7 2 {devstr} / {point} rw,nodev,nosuid,noexec - ext4 /dev/sda1 rw\n')
                (private / 'owner').write_text('7:' + devstr)

                nodes = base / 'sys/class/block'
                nodes.mkdir(parents=True)
                real = base / 'usb1/sda/sda1'
                real.mkdir(parents=True)
                (nodes / 'sda1').symlink_to(real)
                (nodes / 'sda').symlink_to(real.parent)
                bydev = base / 'sys/dev/block'
                bydev.mkdir(parents=True)
                (bydev / devstr).symlink_to(real)
                (real / 'dev').write_text(devstr)
                (real / 'size').write_text('200000')
                (real / 'ro').write_text('0')
                (real / 'holders').mkdir()
                (real.parent / 'diskseq').write_text('42')
                scsi = real.parent / 'port:1.0/host0/target0/0:0:0:0'
                scsi.mkdir(parents=True)
                (real.parent / 'device').symlink_to(scsi)
                serial = real.parent / 'serial'
                serial.write_text('drive-1')

                usb = USB_SOURCE.read_text()
                usb = (usb.replace('/proc/self/mountinfo', str(mounts))
                       .replace('/sys/', str(base / 'sys') + '/')
                       .replace('/tmp/easywrt-log-drive', str(private))  # noqa: S108
                       .replace('st.uid == 0', f'st.uid == {os.getuid()}')
                       .replace('st?.uid == 0', f'st?.uid == {os.getuid()}'))
                usb = (usb.replace(r'\/tmp\/easywrt-log-drive\/volume',
                                   str(point).replace('/', r'\/'))
                       .replace("fs.lstat('/dev/' + name)?.type", "'block'")
                       .replace("'/sbin/block info /dev/' + name + ' 2>/dev/null'",
                                f"`echo '/dev/sda1: UUID=\"{identifier}\" TYPE=\"ext4\"'`")
                       .replace('fs.realpath(m[3]) != m[3]', 'false')
                       .replace("fs.access(m[3], 'w')", 'true'))
                (base / 'cortex/usb.uc').write_text(usb)

                module = rewrite(SOURCE.read_text(), base, ram, flash, activity, point)
                (base / 'analyticsstore.uc').write_text(module)
                run = runner(binary, base)

                # Confirm the real scan shape that analyticsstore consumes.
                inventory = json.loads(subprocess.check_output(
                    [str(binary), '-L', str(binary.parent / '*.so'), '-L', str(base / '*.uc'),
                     '-e', 'import { scan } from "cortex.usb"; print(sprintf("%J", scan()));'], timeout=5))
                self.assertEqual(inventory['managed'], '7:' + devstr)
                self.assertEqual(inventory['media'][identifier]['path'], str(point))
                self.assertEqual(inventory['media'][identifier]['dev'], devstr)
                self.assertEqual(inventory['volumes'][0]['id'], identifier)
                self.assertEqual(inventory['volumes'][0]['name'], 'sda1')
                self.assertEqual(inventory['volumes'][0]['kind'], 'ext4')
                self.assertTrue(inventory['volumes'][0]['mounted'])

                marker = flash / 'usb.enabled'
                marker.write_text('')
                approval = activity / 'reattach.json'
                approval.write_text(json.dumps({
                    'id': identifier,
                    'identity': f'drive-1:200000:ext4:{identifier}'}))
                os.chmod(approval, 0o600)

                self.assertTrue(run('s.usbReady()'))
                self.assertTrue(run('s.write("regions", {a: 1})'))
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})
                self.assertTrue((point / 'regions.json').exists())
                self.assertEqual((point / 'regions.json').stat().st_mode & 0o777, 0o600)

                # A replaced drive with the same UUID but different serial or
                # geometry is not the approved drive.
                serial.write_text('other')
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})
                self.assertFalse(run('s.usbReady()'))
                serial.write_text('drive-1')
                (real / 'size').write_text('200001')
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})
                (real / 'size').write_text('200000')
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})

                # Unmounted or differently mounted volumes fail closed, even
                # with stale analytics files on the old mount path.
                (point / 'events.json').write_text('{"stale":1}')
                (ram / 'regions.json').unlink()
                mounts.write_text('')
                self.assertEqual(run('s.restore()'), {'error': 'usb'})
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})
                self.assertIsNone(run('s.read("regions")'))
                self.assertFalse((flash / 'regions.json').exists())
                mounts.write_text(
                    f'8 2 {devstr} / {base / "other"} rw - ext4 /dev/sda1 rw\n')
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})

    def test_works_without_storage_package(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram = base / 'ram'
                flash = base / 'flash'
                activity = base / 'activity'
                # Deliberately omit cortex/usb.uc and cortex/storage.uc.
                (base / 'cortex').mkdir()
                module = rewrite(SOURCE.read_text(), base, ram, flash, activity, base / 'usb')
                (base / 'analyticsstore.uc').write_text(module)
                run = runner(binary, base)

                self.assertTrue(run('s.write("regions", {a: 1})'))
                self.assertEqual(run('s.read("regions")'), {'a': 1})
                merge = '{events: function(a, b) { return [...a, ...b]; }}'
                self.assertEqual(run(f's.mergeCloud({{events: [{{b: 2}}]}}, {merge})'),
                                 {'ok': True, 'skipped': 'disabled'})
                self.assertEqual(run('s.read("events")'), [{'b': 2}])
                flash.mkdir(mode=0o700)
                self.assertEqual(run(f's.mergeCloud({{events: [{{a: 1}}]}}, {merge})'), {'ok': True})
                self.assertEqual(run('s.read("events")'), [{'a': 1}, {'b': 2}])
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})
                self.assertTrue((flash / 'regions.json').exists())
                (flash / 'regions.json').unlink()
                (flash / 'usb.enabled').write_text('')
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'usb'})
                self.assertEqual(run('s.restore()'), {'error': 'usb'})
                self.assertFalse((flash / 'regions.json').exists())

    def test_free_space_is_required(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram = base / 'ram'
                flash = base / 'flash'
                flash.mkdir(mode=0o700)
                (base / 'cortex').mkdir()
                (base / 'cortex/usb.uc').write_text(
                    "export function scan() { return null; };\n")
                module = rewrite(SOURCE.read_text(), base, ram, flash, base / 'activity', base / 'usb')
                module = (module
                          .replace("if (type(fs.statvfs) != 'function') return true;", '')
                          .replace('let sv = fs.statvfs(path);', 'let sv = { freesize: 0 };'))
                (base / 'analyticsstore.uc').write_text(module)
                run = runner(binary, base)

                self.assertFalse(run('s.write("regions", {a: 1})'))
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})
                # Seed RAM directly since writes also require free space.
                (ram / 'regions.json').write_text('{"a":1}')
                os.chmod(ram / 'regions.json', 0o600)
                self.assertEqual(run('s.checkpoint(true)'), {'error': 'space'})
                self.assertFalse((flash / 'regions.json').exists())

    def test_usb_info_reports_pending_and_newest_saved_time(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram = base / 'ram'
                flash = base / 'flash'
                usb = base / 'usb'
                usb.mkdir(mode=0o700)
                activity = base / 'activity'
                activity.mkdir(mode=0o700)
                state = base / 'usbstate.json'
                (base / 'cortex').mkdir()
                (base / 'cortex/usb.uc').write_text(
                    "import * as fs from 'fs';\n"
                    f"export function scan() {{ let raw = fs.readfile('{state}', 4096); return raw ? json(raw) : null; }};\n")
                module = rewrite(SOURCE.read_text(), base, ram, flash, activity, usb)
                (base / 'analyticsstore.uc').write_text(module)
                simple_sysfs(base)
                run = runner(binary, base)
                pending = ram / 'pending.json'

                # Missing drive: pending is reported, saved is omitted.
                self.assertEqual(run('s.usbInfo()'), {'ready': False, 'pending': False})
                self.assertFalse(run('s.usbReady()'))
                ram.mkdir(mode=0o700)
                pending.write_text('{"events": ""}')
                os.chmod(pending, 0o600)
                self.assertEqual(run('s.usbInfo()'), {'ready': False, 'pending': True})
                pending.write_text('not json')
                self.assertEqual(run('s.usbInfo()'), {'ready': False, 'pending': True})
                pending.unlink()

                devstr = f'{os.major(usb.stat().st_dev)}:{os.minor(usb.stat().st_dev)}'
                identifier = '11111111-2222-3333-4444-555555555555'
                identity = f'sda1:{devstr}:42:200000:ext4:{identifier}'
                state.write_text(json.dumps({'managed': '7:' + devstr, 'media': {
                    identifier: {'path': str(usb), 'dev': devstr, 'identity': identity}}}))
                approval = activity / 'reattach.json'
                approval.write_text(json.dumps({'id': identifier, 'identity': 'drive-1:200000:ext4:' + identifier}))
                os.chmod(approval, 0o600)

                # Drive ready with no history files yet.
                self.assertTrue(run('s.usbReady()'))
                self.assertEqual(run('s.usbInfo()'), {'ready': True, 'pending': False})

                # Newest valid history file wins; links and foreign files are ignored.
                old = 1700000000
                new = 1700003600
                (usb / 'regions.json').write_text('{}')
                (usb / 'events.json').write_text('[]')
                for name, stamp in (('regions.json', old), ('events.json', new)):
                    os.chmod(usb / name, 0o600)
                    os.utime(usb / name, (stamp, stamp))
                self.assertEqual(run('s.usbInfo()'), {'ready': True, 'pending': False, 'saved': new})
                outside = base / 'outside'
                outside.write_text('{}')
                (usb / 'states.json').symlink_to(outside)
                os.utime(outside, (new + 100, new + 100))
                self.assertEqual(run('s.usbInfo()'), {'ready': True, 'pending': False, 'saved': new})

                # Pending entries are reported alongside the drive's save time.
                pending.write_text('{"events": ""}')
                os.chmod(pending, 0o600)
                self.assertEqual(run('s.usbInfo()'), {'ready': True, 'pending': True, 'saved': new})
                pending.unlink()

                # Drive missing again: saved is omitted, pending state remains.
                state.write_text(json.dumps({'managed': '7:' + devstr, 'media': {}}))
                self.assertEqual(run('s.usbInfo()'), {'ready': False, 'pending': False})

    def _clear_fixture(self, base, uptime='5000.00 1.0'):
        ram = base / 'ram'
        ram.mkdir(mode=0o700)
        flash = base / 'flash'
        flash.mkdir(mode=0o700)
        usb = base / 'usb'
        usb.mkdir(mode=0o700)
        activity = base / 'activity'
        activity.mkdir(mode=0o700)
        state = base / 'usbstate.json'
        (base / 'cortex').mkdir()
        (base / 'cortex/usb.uc').write_text(
            "import * as fs from 'fs';\n"
            f"export function scan() {{ let raw = fs.readfile('{state}', 4096); return raw ? json(raw) : null; }};\n")
        (base / 'analyticsstore.uc').write_text(
            rewrite(SOURCE.read_text(), base, ram, flash, activity, usb, uptime))
        simple_sysfs(base)
        dev = usb.stat().st_dev
        devstr = f'{os.major(dev)}:{os.minor(dev)}'
        identifier = '11111111-2222-3333-4444-555555555555'
        identity = f'sda1:{devstr}:42:200000:ext4:{identifier}'
        state.write_text(json.dumps({'managed': '7:' + devstr, 'media': {
            identifier: {'path': str(usb), 'dev': devstr, 'identity': identity}}}))
        approval = activity / 'reattach.json'
        approval.write_text(json.dumps({'id': identifier, 'identity': 'drive-1:200000:ext4:' + identifier}))
        os.chmod(approval, 0o600)
        (flash / 'usb.enabled').write_text('1\n')
        os.chmod(flash / 'usb.enabled', 0o600)
        (flash / 'history.json').write_text('{"days": 30}')
        os.chmod(flash / 'history.json', 0o600)
        (flash / 'geoip.bin').write_bytes(b'geo')
        os.chmod(flash / 'geoip.bin', 0o600)
        for folder in (ram, flash, usb):
            for name, data in (('events.json', '[]'), ('regions.json', '{}'), ('states.json', '{}')):
                path = folder / name
                path.write_text(data)
                os.chmod(path, 0o600)
        for name, data in (('pending.json', '{"events": ""}'), ('kept.json', '{}')):
            path = ram / name
            path.write_text(data)
            os.chmod(path, 0o600)
        unsaved = flash / 'unsaved-events.json'
        unsaved.write_text('{}')
        os.chmod(unsaved, 0o600)
        return ram, flash, usb, activity, state, approval

    def test_retention_setting_and_clear_remove_all_copies(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base)
                run = runner(binary, base)
                self.assertEqual(run('s.retentionDays()'), 30)
                self.assertFalse(run('s.setRetention(5)'))
                self.assertTrue(run('s.setRetention(7)'))
                self.assertEqual(run('s.retentionDays()'), 7)
                (flash / 'history.json').write_text('{"days": 5}')
                self.assertEqual(run('s.retentionDays()'), 90)
                (flash / 'history.json').write_text('{"days": 30}')
                os.chmod(flash / 'history.json', 0o600)

                usage = run('s.usage(true)')
                self.assertGreater(usage['ram'], 0)
                self.assertGreater(usage['flash'], 0)
                self.assertEqual(usage['usb'], 6)
                self.assertEqual(run('s.clear(true)'), {'ok': True})
                for folder in (ram, flash, usb):
                    for name in ('events.json', 'regions.json', 'states.json'):
                        self.assertFalse((folder / name).exists())
                for name in ('pending.json', 'kept.json'):
                    self.assertFalse((ram / name).exists())
                self.assertFalse((flash / 'unsaved-events.json').exists())
                self.assertTrue((flash / 'history.json').exists())
                self.assertTrue((flash / 'usb.enabled').exists())
                self.assertTrue((flash / 'geoip.bin').exists())
                self.assertTrue(approval.exists())
                merge = '{events: function(a, b) { return [...a, ...b]; }, regions: function(a, b) { return a; }, states: function(a, b) { return a; }}'
                self.assertEqual(run(f's.restore({merge})'), {'ok': True})
                for name in ('events.json', 'regions.json', 'states.json'):
                    self.assertFalse((usb / name).exists())

    def test_clear_with_missing_drive_refuses_before_deleting(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base)
                run = runner(binary, base)
                state.write_text(json.dumps({'managed': '7:0:0', 'media': {}}))
                self.assertEqual(run('s.clear(true)'), {'error': 'usb', 'untouched': True})
                for folder in (ram, flash, usb):
                    for name in ('events.json', 'regions.json', 'states.json'):
                        self.assertTrue((folder / name).exists())
                self.assertFalse((flash / 'clear.json').exists())
                self.assertFalse((ram / 'pending.json').read_text().count('clear'))
                # Once the drive is back, the same clear removes every copy.
                dev = usb.stat().st_dev
                devstr = f'{os.major(dev)}:{os.minor(dev)}'
                identifier = '11111111-2222-3333-4444-555555555555'
                state.write_text(json.dumps({'managed': '7:' + devstr, 'media': {
                    identifier: {'path': str(usb), 'dev': devstr,
                                 'identity': f'sda1:{devstr}:42:200000:ext4:{identifier}'}}}))
                self.assertEqual(run('s.clear(true)'), {'ok': True})
                for folder in (ram, flash, usb):
                    for name in ('events.json', 'regions.json', 'states.json'):
                        self.assertFalse((folder / name).exists())
                self.assertFalse((flash / 'clear.json').exists())
                self.assertTrue((flash / 'history.json').exists())
                self.assertTrue((flash / 'usb.enabled').exists())
                self.assertTrue((flash / 'geoip.bin').exists())
                self.assertTrue(approval.exists())

    def test_flash_clear_leaves_approved_drive_alone(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base)
                run = runner(binary, base)
                (flash / 'usb.enabled').unlink()
                self.assertEqual(run('s.clear(true)'), {'ok': True})
                for folder in (ram, flash):
                    for name in ('events.json', 'regions.json', 'states.json'):
                        self.assertFalse((folder / name).exists())
                for name in ('events.json', 'regions.json', 'states.json'):
                    self.assertTrue((usb / name).exists())
                self.assertFalse((flash / 'clear.json').exists())
                self.assertTrue((flash / 'history.json').exists())
                self.assertTrue(approval.exists())
                # The next save after the clear records new events on router storage.
                new = '[{"time": 6000, "action": "Connected"}]'
                (ram / 'events.json').write_text(new)
                os.chmod(ram / 'events.json', 0o600)
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})
                self.assertEqual(json.loads((flash / 'events.json').read_text()), json.loads(new))
                self.assertTrue((usb / 'events.json').exists())

    def test_clear_marker_recovers_after_power_loss(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base)
                run = runner(binary, base)
                marker = flash / 'clear.json'
                marker.write_text('{"usb": true, "ram": false}')
                os.chmod(marker, 0o600)
                merge = '{events: function(a, b) { return [...a, ...b]; }, regions: function(a, b) { return a; }, states: function(a, b) { return a; }}'
                self.assertEqual(run(f's.restore({merge})'), {'ok': True})
                self.assertFalse(marker.exists())
                for folder in (ram, flash, usb):
                    for name in ('events.json', 'regions.json', 'states.json'):
                        self.assertFalse((folder / name).exists())
                self.assertTrue((flash / 'history.json').exists())
                self.assertTrue((flash / 'usb.enabled').exists())

    def test_clear_keeps_new_events_when_drive_returns(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base)
                run = runner(binary, base)
                marker = flash / 'clear.json'
                marker.write_text('{"usb": true, "ram": true}')
                os.chmod(marker, 0o600)
                new = '[{"time": 5000, "action": "Connected"}]'
                (ram / 'events.json').write_text(new)
                os.chmod(ram / 'events.json', 0o600)
                moved = base / 'usb-off'
                usb.rename(moved)
                merge = '{events: function(a, b) { return [...a, ...b]; }, regions: function(a, b) { return a; }, states: function(a, b) { return a; }}'
                self.assertEqual(run(f's.restore({merge})'), {'error': 'usb'})
                self.assertTrue(marker.exists())
                self.assertEqual((ram / 'events.json').read_text(), new)
                moved.rename(usb)
                self.assertEqual(run(f's.restore({merge})'), {'ok': True})
                self.assertFalse(marker.exists())
                self.assertEqual(json.loads((usb / 'events.json').read_text()), json.loads(new))
                self.assertEqual(json.loads((ram / 'events.json').read_text()), json.loads(new))

    def test_clear_marker_expires_and_allows_saving(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base)
                run = runner(binary, base)
                marker = flash / 'clear.json'
                marker.write_text(json.dumps({'usb': True, 'ram': True, 't': int(time.time()) - 601}))
                os.chmod(marker, 0o600)
                new = '[{"time": 7000, "action": "Connected"}]'
                (ram / 'events.json').write_text(new)
                os.chmod(ram / 'events.json', 0o600)
                (ram / 'pending.json').write_text('{"events": "clear"}')
                os.chmod(ram / 'pending.json', 0o600)
                moved = base / 'usb-off'
                usb.rename(moved)
                # Expired marker is removed once, without syncing forever.
                self.assertEqual(run('s.restore()'), {'error': 'usb'})
                self.assertFalse(marker.exists())
                self.assertEqual(json.loads((ram / 'pending.json').read_text()), {})
                self.assertEqual((ram / 'events.json').read_text(), new)
                moved.rename(usb)
                # Router storage keeps working after the marker is gone.
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})

    def test_failed_clear_and_unapproved_drive_are_reported(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base)
                run = runner(binary, base)
                marker = flash / 'clear.json'
                marker.mkdir(mode=0o700)
                self.assertEqual(run('s.clear(true)'), {'error': 'storage'})
                for folder in (ram, flash, usb):
                    for name in ('events.json', 'regions.json', 'states.json'):
                        self.assertTrue((folder / name).exists())
                marker.rmdir()
                approval.unlink()
                self.assertEqual(run('s.clear(true)'), {'error': 'usb', 'untouched': True})
                for folder in (ram, flash, usb):
                    for name in ('events.json', 'regions.json', 'states.json'):
                        self.assertTrue((folder / name).exists())
                self.assertFalse((flash / 'clear.json').exists())

    def test_clock_skips_age_pruning_after_boot_or_jump(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base, uptime='100.00 1.0')
                run = runner(binary, base)
                now = int(time.time())
                (ram / 'clock.json').write_text(json.dumps({'wall': now - 10, 'up': 90}))
                os.chmod(ram / 'clock.json', 0o600)
                # Before ten minutes of uptime the clock cannot be trusted.
                self.assertFalse(run('s.clockOk()'))
                # Rewrite the same fixture with a settled uptime.
                (base / 'analyticsstore.uc').write_text(
                    rewrite(SOURCE.read_text(), base, ram, flash, activity, usb))
                settled = runner(binary, base)
                # A forward jump larger than plausible is refused.
                (ram / 'clock.json').write_text(json.dumps({'wall': now + 5000, 'up': 4900}))
                self.assertFalse(settled('s.clockOk()'))
                # A backward jump is refused as well.
                (ram / 'clock.json').write_text(json.dumps({'wall': now - 5000, 'up': 4900}))
                self.assertFalse(settled('s.clockOk()'))
                # A consistent clock is trusted again.
                (ram / 'clock.json').write_text(json.dumps({'wall': now - 100, 'up': 4900}))
                self.assertTrue(settled('s.clockOk()'))


    def test_expired_clear_keeps_drive_deletion_until_drive_returns(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base)
                run = runner(binary, base)
                old = '[{"time": 1, "action": "Old"}]'
                new = '[{"time": 7000, "action": "Connected"}]'
                (usb / 'events.json').write_text(old)
                os.chmod(usb / 'events.json', 0o600)
                (ram / 'events.json').write_text(new)
                os.chmod(ram / 'events.json', 0o600)
                t = int(time.time()) - 601
                marker = flash / 'clear.json'
                marker.write_text(json.dumps({'usb': True, 'ram': True, 't': t}))
                os.chmod(marker, 0o600)
                (ram / 'pending.json').write_text('{"events": "clear"}')
                os.chmod(ram / 'pending.json', 0o600)
                moved = base / 'usb-off'
                usb.rename(moved)
                # Expiry drops the blocking marker but keeps the drive deletion.
                self.assertEqual(run('s.restore()'), {'error': 'usb'})
                self.assertFalse(marker.exists())
                self.assertTrue((flash / 'drive-clear.json').exists())
                self.assertGreaterEqual(run('s.clearBoundary()'), t)
                self.assertEqual(json.loads((ram / 'pending.json').read_text()), {})
                self.assertEqual(json.loads((ram / 'events.json').read_text()), json.loads(new))
                # Collection resumes on router storage while the drive is away.
                (flash / 'usb.enabled').unlink()
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})
                self.assertEqual(json.loads((flash / 'events.json').read_text()), json.loads(new))
                self.assertEqual(json.loads((moved / 'events.json').read_text()), json.loads(old))
                # The old drive history is deleted before it can be loaded back.
                (flash / 'usb.enabled').write_text('1')
                os.chmod(flash / 'usb.enabled', 0o600)
                moved.rename(usb)
                self.assertEqual(run('s.restore()'), {'ok': True})
                self.assertFalse((flash / 'drive-clear.json').exists())
                self.assertFalse((usb / 'events.json').exists())
                self.assertEqual(json.loads((ram / 'events.json').read_text()), json.loads(new))
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})
                self.assertEqual(json.loads((usb / 'events.json').read_text()), json.loads(new))

    def test_clock_fractional_uptime_and_jumps(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base, uptime='5000.50 1.0')
                run = runner(binary, base)
                now = int(time.time())
                (ram / 'clock.json').write_text(json.dumps({'wall': now, 'up': 5000.5}))
                os.chmod(ram / 'clock.json', 0o600)
                self.assertTrue(run('s.clockOk()'))
                self.assertTrue(run('s.clockOk()'))
                (ram / 'clock.json').write_text(json.dumps({'wall': now - 5000, 'up': 5000.5}))
                self.assertFalse(run('s.clockOk()'))
                (ram / 'clock.json').write_text(json.dumps({'wall': now + 5000, 'up': 5000.5}))
                self.assertFalse(run('s.clockOk()'))

    def test_clear_boundary_filters_log_events_but_keeps_later_ones(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base)
                run = runner(binary, base)
                (flash / 'usb.enabled').unlink()
                self.assertEqual(run('s.clear(true)'), {'ok': True})
                self.assertGreater(run('s.clearBoundary()'), 0)
                boundary = run('s.clearBoundary()')
                self.assertGreaterEqual(boundary, int(time.time()) - 5)

    def test_verify_detects_missing_persisted_history(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ram, flash, usb, activity, state, approval = self._clear_fixture(base)
                run = runner(binary, base)
                (flash / 'usb.enabled').unlink()
                (ram / 'pending.json').write_text('{}')
                os.chmod(ram / 'pending.json', 0o600)
                self.assertTrue(run('s.write("events", [{"time": 9}])'))
                self.assertEqual(run('s.checkpoint(true)'), {'ok': True})
                self.assertEqual(run('s.verify()'), {'ok': True})
                (flash / 'events.json').unlink()
                self.assertEqual(run('s.verify()'), {'error': 'write'})


if __name__ == '__main__':
    unittest.main()
