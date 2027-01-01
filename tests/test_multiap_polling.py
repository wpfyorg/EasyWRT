"""Focused Multi AP polling lifecycle tests (no router, network or real SSH)."""
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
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
HOOK = ROOT / 'packaging/pilot/multiap-hook.sh'
INIT = ROOT / 'overlay/etc/init.d/easywrt-aps'
BINS = [p for p in (ROOT / '.work').glob('ctest*/ucode') if p.is_file()]
if ucode := shutil.which('ucode'):
    BINS.append(Path(ucode))
MAC = '02:aa:bb:cc:dd:ee'
ID = '02aabbccddee'
MAC2 = '02:aa:bb:cc:dd:ef'
ID2 = '02aabbccddef'
SSH_READY = Path('/usr/bin/ssh-keygen').exists() and Path('/usr/bin/ssh').exists()


def report(chanai=True):
    return {
        'ts': int(time.time()), 'online': True, 'error': '', 'clients': [],
        'chanai': chanai, 'manage': True, 'channels': [],
    }


class MultiAPHookPollingTest(unittest.TestCase):
    def make_root(self, marker=False, enrolled=True, pending=False):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'root'
        bin_dir = Path(tmp.name) / 'bin'
        log = Path(tmp.name) / 'log'
        for directory in ('etc/config', 'etc/init.d', 'usr/libexec', 'usr/bin',
                          'etc/easywrt-aps', 'tmp/easywrt-aps'):
            (root / directory).mkdir(parents=True)
        bin_dir.mkdir()
        log.mkdir()
        for name in ('rm', 'awk'):
            os.symlink(shutil.which(name), bin_dir / name)
        base = root / 'etc/easywrt-aps'
        if enrolled:
            trust = base / ID
            trust.mkdir(mode=0o700)
            for key, value in {'enabled': '1\n', 'address': '192.168.1.5\n',
                               'port': '22\n', 'key': 'private-key\n',
                               'known_hosts': f'easywrt-{ID} ssh-ed25519 AAAA\n',
                               'name': 'Office\n'}.items():
                (trust / key).write_text(value)
        if pending:
            trust = base / ID2
            trust.mkdir(mode=0o700)
            (trust / 'address').write_text('192.168.1.6\n')
            (trust / 'port').write_text('22\n')
            (trust / 'key').write_text('pending-key\n')
        (base / 'wifi.json').write_text('{"items":[]}\n')
        (base / 'groups.json').write_text('{"groups":[]}\n')
        if marker:
            (base / 'poll-disabled').write_text('explicit\n')
        (root / 'tmp/easywrt-aps' / (ID + '.json')).write_text('{"online":true}\n')
        init = root / 'etc/init.d/easywrt-aps'
        init.write_text('#!/bin/sh\necho "init $*" >> "$PILOT_TEST_LOG/init.log"\n')
        init.chmod(0o755)
        poll = root / 'usr/libexec/easywrt-ap-poll'
        poll.write_text('#!/bin/sh\nexit 0\n')
        poll.chmod(0o755)
        for name in ('ssh', 'ssh-keygen'):
            tool = root / 'usr/bin' / name
            tool.write_text('#!/bin/sh\nexit 0\n')
            tool.chmod(0o755)
        env = os.environ.copy()
        env.update({'EASYWRT_ROOT': str(root), 'PATH': str(bin_dir),
                    'PILOT_TEST_LOG': str(log),
                    'EASYWRT_PILOT_LIB': str(ROOT / 'packaging/pilot/hook-lib.sh')})
        wrapper = Path(tmp.name) / 'hook.sh'
        wrapper.write_text(f'#!/bin/sh\n. {shlex.quote(str(HOOK))}\n')
        wrapper.chmod(0o755)
        return root, log, env, wrapper

    def run_hook(self, action, env, wrapper):
        return subprocess.run(['/bin/sh', str(wrapper), action], env=env,
                              capture_output=True, text=True)

    def snapshot(self, root):
        base = root / 'etc/easywrt-aps'
        return {p.relative_to(base).as_posix(): p.read_bytes()
                for p in sorted(base.rglob('*')) if p.is_file()}

    def test_explicit_disabled_preserved_across_lifecycle_and_trust_kept(self):
        root, log, env, wrapper = self.make_root(marker=True)
        before = self.snapshot(root)
        for action in ('pre-install', 'install', 'pre-upgrade', 'upgrade',
                       'remove', 'post-remove'):
            result = self.run_hook(action, env, wrapper)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.snapshot(root), before, action)
        init_log = (log / 'init.log').read_text()
        self.assertIn('stop', init_log)
        self.assertIn('disable', init_log)
        self.assertNotIn('enable', init_log)
        self.assertNotIn('restart', init_log)
        self.assertFalse((root / 'tmp/.easywrt-multiap-state').exists())

    def test_remove_addon_does_not_create_explicit_disabled_marker(self):
        root, log, env, wrapper = self.make_root()
        before = self.snapshot(root)
        result = self.run_hook('remove', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.snapshot(root), before)
        self.assertFalse((root / 'etc/easywrt-aps/poll-disabled').exists())
        self.assertIn('stop', (log / 'init.log').read_text())
        self.assertIn('disable', (log / 'init.log').read_text())

    def test_install_with_pending_ap_only_does_not_poll(self):
        root, log, env, wrapper = self.make_root(enrolled=False, pending=True)
        result = self.run_hook('install', env, wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        init_log = (log / 'init.log').read_text()
        self.assertIn('disable', init_log)
        self.assertNotIn('enable', init_log)
        self.assertNotIn('restart', init_log)
        self.assertTrue((root / 'etc/easywrt-aps' / ID2 / 'address').is_file())


class MultiAPBootReconcileTest(unittest.TestCase):
    def make_root(self, *, enrolled=True, marker=False, pending=False):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'root'
        base = root / 'etc/easywrt-aps'
        base.mkdir(parents=True)
        if enrolled:
            ap = base / ID
            ap.mkdir(mode=0o700)
            (ap / 'enabled').write_text('1\n')
            (ap / 'key').write_text('private-key\n')
        if pending:
            ap = base / ID2
            ap.mkdir(mode=0o700)
            (ap / 'address').write_text('192.168.1.6\n')
        if marker:
            (base / 'poll-disabled').write_text('explicit\n')
        (root / 'tmp/easywrt-aps').mkdir(parents=True)
        (root / 'tmp/easywrt-aps' / (ID + '.json')).write_text('{"online":true}\n')
        return root

    def start_service(self, root):
        log = root / 'procd.log'
        script = (
            'set -e\n'
            f'. {shlex.quote(str(INIT))}\n'
            'procd_open_instance() { echo open >> "$PROCD_LOG"; }\n'
            'procd_set_param() { echo "param $*" >> "$PROCD_LOG"; }\n'
            'procd_close_instance() { echo close >> "$PROCD_LOG"; }\n'
            'start_service\n')
        env = dict(os.environ, EASYWRT_ROOT=str(root), PROCD_LOG=str(log))
        result = subprocess.run(['/bin/sh', '-c', script], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        return log.read_text() if log.exists() else ''

    def test_boot_starts_only_with_enrolled_ap_and_no_explicit_disable(self):
        root = self.make_root()
        log = self.start_service(root)
        self.assertIn('open', log)
        self.assertIn('param command /usr/libexec/easywrt-ap-poll', log)

    def test_boot_skips_explicit_disabled_and_zero_or_pending_only(self):
        root = self.make_root(marker=True)
        self.assertEqual(self.start_service(root), '')
        root = self.make_root(enrolled=False)
        self.assertEqual(self.start_service(root), '')
        root = self.make_root(enrolled=False, pending=True)
        self.assertEqual(self.start_service(root), '')

    def test_explicit_admin_disable_sets_marker_and_enable_clears_it(self):
        root = self.make_root()
        base = root / 'etc/easywrt-aps'
        marker = base / 'poll-disabled'
        (root / 'etc/rc.d').mkdir(parents=True)
        script = f'. {shlex.quote(str(INIT))}\ndisable\nenable\n'
        env = dict(os.environ, EASYWRT_ROOT=str(root))
        result = subprocess.run(['/bin/sh', '-c', script], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(marker.exists())
        self.assertTrue((root / 'etc/rc.d/S96easywrt-aps').is_symlink())
        result = subprocess.run(['/bin/sh', '-c', f'. {shlex.quote(str(INIT))}\ndisable\n'],
                                env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(marker.exists())
        self.assertFalse((root / 'etc/rc.d/S96easywrt-aps').exists())
        env['EASYWRT_APS_AUTO'] = '1'
        result = subprocess.run(['/bin/sh', '-c', f'. {shlex.quote(str(INIT))}\ndisable\n'],
                                env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(marker.exists())

    def test_init_uses_ipkg_instroot_when_easywrt_root_unset(self):
        root = self.make_root()
        base = root / 'etc/easywrt-aps'
        marker = base / 'poll-disabled'
        (root / 'etc/rc.d').mkdir(parents=True)
        env = dict(os.environ, IPKG_INSTROOT=str(root))
        env.pop('EASYWRT_ROOT', None)
        script = f'. {shlex.quote(str(INIT))}\ndisable\n'
        result = subprocess.run(['/bin/sh', '-c', script], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(marker.exists())
        self.assertFalse((root / 'etc/rc.d/S96easywrt-aps').exists())
        script = f'. {shlex.quote(str(INIT))}\nenable\n'
        result = subprocess.run(['/bin/sh', '-c', script], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(marker.exists())
        self.assertTrue((root / 'etc/rc.d/S96easywrt-aps').is_symlink())

    def test_stop_clears_cache_but_preserves_trust_and_marker(self):
        root = self.make_root(marker=True)
        script = (
            f'. {shlex.quote(str(INIT))}\n'
            'service_stopped\n')
        env = dict(os.environ, EASYWRT_ROOT=str(root))
        result = subprocess.run(['/bin/sh', '-c', script], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((root / 'tmp/easywrt-aps' / (ID + '.json')).exists())
        self.assertTrue((root / 'etc/easywrt-aps' / ID / 'enabled').is_file())
        self.assertTrue((root / 'etc/easywrt-aps' / ID / 'key').is_file())
        self.assertTrue((root / 'etc/easywrt-aps/poll-disabled').is_file())


@unittest.skipUnless(BINS and SSH_READY, 'requires ucode and OpenSSH tools')
class MultiAPPollingRpcTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.tmp = Path(self.folder.name)
        self.base = self.tmp / 'private'
        self.cache = self.tmp / 'cache'
        self.cache.mkdir()
        self.base.mkdir(mode=0o700)
        self.init = self.tmp / 'init'
        self.init_log = self.tmp / 'init.log'
        self.init.write_text(
            '#!/bin/sh\n'
            'echo "$@" >> "' + str(self.init_log) + '"\n')
        self.init.chmod(0o700)
        self.poll_log = self.tmp / 'poll.log'
        self.poll = self.tmp / 'poll'
        self.poll.write_text(
            '#!/bin/sh\n'
            'echo "$@" >> "' + str(self.poll_log) + '"\n'
            'case "$1" in\n'
            '  pair) exit 0 ;;\n'
            '  chanai) printf \'{"ok":true}\\n\' ;;\n'
            '  *) exit 1 ;;\n'
            'esac\n')
        self.poll.chmod(0o700)
        source = (SHARE / 'rpcd/ucode/easywrt-aps.uc').read_text()
        source = source.replace("import { private_dir } from 'cortex.common';", PRIVATE_DIR)
        source = source.replace('/etc/easywrt-aps', str(self.base))
        source = source.replace('/tmp/easywrt-aps', str(self.cache))
        source = source.replace('/usr/libexec/easywrt-ap-poll', str(self.poll))
        source = source.replace('/etc/init.d/easywrt-aps', str(self.init))
        source = source.replace('/usr/share/easywrt', str(SHARE / 'easywrt'))
        source = source.replace('/tmp/lookout/state.json', str(self.tmp / 'state.json'))
        source = source.replace('/bin/ping', 'false').replace('/proc/net/arp', str(self.tmp / 'arp'))
        source = source.replace("return { 'easywrt.aps':", "const obj = { 'easywrt.aps':")
        self.script = self.tmp / 'controller.uc'
        self.script.write_text(source + "\nprint(obj['easywrt.aps'][ARGV[0]].call({args: json(ARGV[1])}));")
        self.exe = BINS[-1]

    def run_rpc(self, method, **args):
        out = subprocess.check_output([str(self.exe), '-L', str(self.exe.parent / '*.so'),
                                       str(self.script), method, json.dumps(args)])
        return json.loads(out)

    def init_calls(self):
        return self.init_log.read_text().splitlines() if self.init_log.exists() else []

    def add_pending(self, mac, ident):
        ap = self.base / ident
        ap.mkdir(mode=0o700)
        for name, value in {'proof': 'a' * 32, 'address': '192.168.1.5',
                            'port': '22', 'key': 'private-key'}.items():
            (ap / name).write_text(value + '\n')
        return ap

    def add_enrolled(self, mac, ident):
        ap = self.base / ident
        ap.mkdir(mode=0o700)
        for name, value in {'enabled': '1', 'address': '192.168.1.5', 'port': '22',
                            'key': 'private-key', 'key.pub': 'ssh-ed25519 ' + 'A' * 68,
                            'known_hosts': f'easywrt-{ident} ssh-ed25519 AAAA'}.items():
            (ap / name).write_text(value + '\n')
        return ap

    def test_first_enrollment_wakes_polling_and_preserves_trust(self):
        ap = self.add_pending(MAC, ID)
        result = self.run_rpc('confirm', mac=MAC)
        self.assertEqual(result, {'ok': True})
        self.assertEqual(self.init_calls(), ['enable', 'start'])
        self.assertFalse((self.base / 'poll-disabled').exists())
        self.assertTrue((ap / 'enabled').is_file())
        self.assertTrue((ap / 'key').is_file())
        self.assertFalse((ap / 'proof').exists())
        self.assertIn('pair ' + ID, self.poll_log.read_text())

    def test_first_list_after_boot_creates_cache_and_wakes_polling(self):
        self.cache.rmdir()
        self.add_enrolled(MAC, ID)
        out = self.run_rpc('list', light=False)
        self.assertEqual([ap['id'] for ap in out['aps']], [ID])
        self.assertTrue(self.cache.is_dir())
        self.assertEqual(self.cache.stat().st_mode & 0o777, 0o700)
        for _ in range(50):
            if self.poll_log.exists() and self.poll_log.read_text().strip():
                break
            time.sleep(0.02)
        self.assertIn('cycle', self.poll_log.read_text())

    def test_explicit_disabled_is_preserved_on_first_enrollment(self):
        ap = self.add_pending(MAC, ID)
        marker = self.base / 'poll-disabled'
        marker.write_text('explicit\n')
        result = self.run_rpc('confirm', mac=MAC)
        self.assertEqual(result, {'ok': True})
        self.assertEqual(self.init_calls(), [])
        self.assertTrue(marker.is_file())
        self.assertTrue((ap / 'enabled').is_file())
        self.assertTrue((ap / 'key').is_file())

    def test_last_removal_stops_without_marker_and_keeps_config(self):
        ap = self.add_enrolled(MAC, ID)
        (self.base / 'wifi.json').write_text('{"items":[]}\n')
        (self.base / 'groups.json').write_text('{"groups":[]}\n')
        result = self.run_rpc('remove', mac=MAC)
        self.assertEqual(result, {'ok': True})
        self.assertFalse(ap.exists())
        self.assertEqual(self.init_calls(), ['stop', 'disable'])
        self.assertFalse((self.base / 'poll-disabled').exists())
        self.assertTrue((self.base / 'wifi.json').is_file())
        self.assertTrue((self.base / 'groups.json').is_file())

    def test_removing_one_of_two_aps_keeps_polling_and_other_trust(self):
        self.add_enrolled(MAC, ID)
        other = self.add_enrolled(MAC2, ID2)
        result = self.run_rpc('remove', mac=MAC)
        self.assertEqual(result, {'ok': True})
        self.assertEqual(self.init_calls(), [])
        self.assertTrue((other / 'enabled').is_file())
        self.assertTrue((other / 'key').is_file())
        self.assertTrue((other / 'known_hosts').is_file())

    def test_remove_pending_last_ap_also_stops_polling(self):
        self.add_pending(MAC, ID)
        result = self.run_rpc('remove', mac=MAC)
        self.assertEqual(result, {'ok': True})
        self.assertEqual(self.init_calls(), ['stop', 'disable'])
        self.assertFalse((self.base / 'poll-disabled').exists())

    def test_channel_read_write_work_when_present_and_fail_cleanly_when_absent(self):
        self.add_enrolled(MAC, ID)
        cache = self.cache / (ID + '.json')
        cache.write_text(json.dumps(report(chanai=True)))
        self.assertEqual(self.run_rpc('channel_read', mac=MAC, action='status'), {'ok': True})
        self.assertIn(f'chanai {ID} status', self.poll_log.read_text())
        self.assertEqual(self.run_rpc('channel_write', mac=MAC, action='optimize', radio='radio0'), {'ok': True})
        self.assertIn(f'chanai {ID} optimize:radio0', self.poll_log.read_text())
        calls = self.poll_log.read_text()
        cache.write_text(json.dumps(report(chanai=False)))
        self.assertEqual(self.run_rpc('channel_read', mac=MAC, action='status'), {'error': 'unavailable'})
        self.assertEqual(self.run_rpc('channel_write', mac=MAC, action='optimize', radio='radio0'), {'error': 'unavailable'})
        self.assertEqual(self.poll_log.read_text(), calls)
        cache.unlink()
        self.assertEqual(self.run_rpc('channel_read', mac=MAC, action='status'), {'error': 'unavailable'})
        self.assertEqual(self.poll_log.read_text(), calls)


if __name__ == '__main__':
    unittest.main()
