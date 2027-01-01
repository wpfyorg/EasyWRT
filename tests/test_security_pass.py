"""Regression checks for the security pass: private /tmp state and safe links."""
import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

from tests.test_latency import FAKE_UCI, INITIAL_CONFIG

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
SHARE = OVERLAY / 'usr/share'
CORTEX = SHARE / 'ucode/cortex'
RPCD = SHARE / 'rpcd/ucode'
BINS = [p for p in sorted(ROOT.glob('.work/ctest*/ucode')) if p.is_file()]
UCODE = shutil.which('ucode')
if UCODE:
    BINS.append(Path(UCODE))
BIN = BINS[0] if BINS else None


def patch_uid(text):
    return (text.replace('st.uid == 0', f'st.uid == {os.getuid()}')
                .replace('st.uid != 0', f'st.uid != {os.getuid()}'))


def run_ucode(script, *args, modules=None):
    assert BIN is not None
    cmd = [str(BIN), '-L', str(BIN.parent / '*.so')]
    if modules:
        cmd += ['-L', str(modules / '*.uc')]
    cmd += [str(script), *map(str, args)]
    return subprocess.run(cmd, capture_output=True, text=True, timeout=30)


@unittest.skipUnless(BIN, 'requires a local ucode build with fs.so')
class PrivateDirCentralTest(unittest.TestCase):
    def test_private_dir_lives_only_in_common(self):
        common = (CORTEX / 'common.uc').read_text()
        self.assertIn('export function private_dir(path)', common)
        for path in (RPCD / 'cortex-isp.uc', ROOT / 'overlay/usr/libexec/cortex-isp',
                     RPCD / 'cortex-latency.uc', RPCD / 'cortex-speedtest.uc',
                     RPCD / 'cortex-chanai.uc', RPCD / 'easywrt-aps.uc'):
            text = path.read_text()
            self.assertNotIn('function private_dir', text, path.name)
            self.assertNotIn('st.uid == 0', text, path.name)
            self.assertNotIn('st.uid != 0', text, path.name)
            self.assertIn("from 'cortex.common'", text, path.name)


@unittest.skipUnless(BIN, 'requires a local ucode build with fs.so')
class IspCacheTest(unittest.TestCase):
    def fixture(self, tmp):
        mod = tmp / 'mod'
        (mod / 'cortex').mkdir(parents=True)
        for name in ('common.uc', 'netdev.uc'):
            text = (CORTEX / name).read_text()
            (mod / 'cortex' / name).write_text(patch_uid(text) if name == 'common.uc' else text)
        cache = tmp / 'cortex'
        isp = patch_uid((CORTEX / 'isp.uc').read_text())
        isp = isp.replace("export const DIR = '/tmp/cortex';", f"export const DIR = '{cache}';")
        (mod / 'cortex/isp.uc').write_text(isp)
        (mod / 'ubus.uc').write_text("export function connect() { return null; };\n")
        return mod, cache

    def test_lookup_refuses_attacker_owned_cache_symlink(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            mod, cache = self.fixture(tmp)
            target = tmp / 'target'
            target.mkdir(mode=0o755)
            cache.symlink_to(target, target_is_directory=True)
            consent = tmp / 'consent'
            consent.write_text('1')
            route = tmp / 'route'
            route.write_text('eth0\t00000000\t0100A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n')
            source = (RPCD / 'cortex-isp.uc').read_text()
            source = source.replace("const CONSENT = '/etc/cortex/isp-enabled';", f"const CONSENT = '{consent}';")
            source = source.replace("readfile('/proc/net/route')", f"readfile('{route}')")
            source = source.replace('system(', 'counted(')
            source = source.replace("import * as isp from 'cortex.isp';",
                                    "import * as isp from 'cortex.isp';\nlet spawns = 0;\nfunction counted(cmd) { spawns++; return 0; }")
            source = source.replace("return { 'cortex.isp': methods };",
                                    "print(sprintf('%J', { st: methods.status.call(), spawns }));")
            script = tmp / 'rpcd.uc'
            script.write_text(source)
            proc = run_ucode(script, modules=mod)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertFalse(out['st']['pending'])
            self.assertEqual(out['spawns'], 0)
            self.assertEqual(list(target.iterdir()), [])
            self.assertEqual(target.stat().st_mode & 0o777, 0o755)

            cache.unlink()
            cache.mkdir(mode=0o777)
            proc = run_ucode(script, modules=mod)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertTrue(out['st']['pending'])
            self.assertEqual(out['spawns'], 1)
            self.assertEqual(cache.stat().st_mode & 0o777, 0o700)
            self.assertTrue((cache / 'isp.running').exists())
            self.assertTrue((cache / 'isp.attempt').exists())


@unittest.skipUnless(BIN, 'requires a local ucode build with fs.so')
class LatencyCacheTest(unittest.TestCase):
    def test_refresh_icon_refuses_attacker_owned_run_dir(self):
        ucode = BIN
        assert ucode is not None
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            root = tmp / 'root'
            root.mkdir()
            (root / 'uci.uc').write_text(FAKE_UCI)
            (root / 'config').write_text(INITIAL_CONFIG)
            (root / 'cortex').mkdir()
            (root / 'cortex/common.uc').write_text(patch_uid((CORTEX / 'common.uc').read_text()))
            run = root / 'run'
            target = root / 'target'
            target.mkdir()
            run.symlink_to(target, target_is_directory=True)
            icons = root / 'icons'
            helper = root / 'cortex-latency'
            helper.write_text('#!/bin/sh\nexit 0\n')
            helper.chmod(0o755)
            source = (RPCD / 'cortex-latency.uc').read_text()
            source = source.replace("const RUN = lat.RUN_DIR;", f"const RUN = '{run}';")
            source = source.replace("const ICONS = lat.ICON_DIR;", f"const ICONS = '{icons}';")
            source = source.replace("const BIN = '/usr/sbin/cortex-latency';", f"const BIN = '{helper}';")
            source = source.replace(
                "function background(cmd) {\n\tsystem(`(${cmd}) >/dev/null 2>&1 </dev/null &`);\n}",
                "function background(cmd) {}")
            source = patch_uid(source)
            source = source.replace("return { 'cortex.latency': methods };",
                                    "print(sprintf('%J', methods[ARGV[0]].call({ args: json(ARGV[1] ?? '{}') })));")
            script = tmp / 'latency.uc'
            script.write_text(source)
            env = dict(os.environ, LAT_UCI_FILE=str(root / 'config'))
            proc = subprocess.run([str(ucode), '-L', str(ucode.parent / '*.so'), '-L', str(root / '*.uc'),
                                   '-L', str(SHARE / 'ucode/*.uc'), str(script),
                                   'refresh_icon', json.dumps({'target': 'google'})],
                                  capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertFalse(out['ok'])
            self.assertEqual(list(target.iterdir()), [])

            run.unlink()
            run.mkdir(mode=0o777)
            proc = subprocess.run([str(ucode), '-L', str(ucode.parent / '*.so'), '-L', str(root / '*.uc'),
                                   '-L', str(SHARE / 'ucode/*.uc'), str(script),
                                   'refresh_icon', json.dumps({'target': 'google'})],
                                  capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertTrue(out['ok'])
            self.assertEqual(run.stat().st_mode & 0o777, 0o700)
            self.assertTrue((run / 'pending/google').exists())


@unittest.skipUnless(BIN, 'requires a local ucode build with fs.so')
class SpeedtestCacheTest(unittest.TestCase):
    def test_status_and_cancel_ignore_attacker_owned_run_dir(self):
        ucode = BIN
        assert ucode is not None
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            mod = tmp / 'mod'
            (mod / 'cortex').mkdir(parents=True)
            for name in ('common.uc', 'speedtest.uc'):
                text = (CORTEX / name).read_text()
                (mod / 'cortex' / name).write_text(patch_uid(text) if name == 'common.uc' else text)
            (mod / 'ubus.uc').write_text("export function connect() { return null; };\n")
            (mod / 'uci.uc').write_text("export function cursor() { return {}; };\n")
            run = tmp / 'run'
            target = tmp / 'target'
            target.mkdir()
            (target / 'status.json').write_text(json.dumps({
                'state': 'running', 'job': 'attacker', 'updated': int(time.time()),
            }))
            run.symlink_to(target, target_is_directory=True)
            source = (RPCD / 'cortex-speedtest.uc').read_text()
            source = source.replace('const RUN = st.RUN_DIR;', f"const RUN = '{run}';")
            source = patch_uid(source)
            source = source.replace("return { 'cortex.speedtest': methods };",
                                    "const obj = { 'cortex.speedtest': methods };\n"
                                    "print(sprintf('%J', [obj['cortex.speedtest'][ARGV[0]].call({ args: {} })]));")
            script = tmp / 'speedtest.uc'
            script.write_text(source)

            def call(method):
                proc = subprocess.run([str(ucode), '-L', str(ucode.parent / '*.so'),
                                       '-L', str(mod / '*.uc'), str(script), method],
                                      capture_output=True, text=True, timeout=30)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                return json.loads(proc.stdout)[0]

            self.assertEqual(call('status')['state'], 'idle')
            self.assertFalse(call('cancel')['ok'])
            self.assertEqual(list(target.iterdir()), [target / 'status.json'])

            run.unlink()
            run.mkdir(mode=0o777)
            (run / 'status.json').write_text(json.dumps({
                'state': 'running', 'job': 'ok', 'updated': int(time.time()),
            }))
            self.assertEqual(call('status')['state'], 'running')
            self.assertTrue(call('cancel')['ok'])
            self.assertEqual(run.stat().st_mode & 0o777, 0o700)
            self.assertTrue((run / 'cancel').exists())


@unittest.skipUnless(BIN, 'requires a local ucode build with fs.so')
class ChanaiQueueTest(unittest.TestCase):
    def test_optimize_ignores_attacker_owned_run_dir(self):
        ucode = BIN
        assert ucode is not None
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            mod = tmp / 'mod'
            (mod / 'cortex').mkdir(parents=True)
            (mod / 'cortex/common.uc').write_text(patch_uid((CORTEX / 'common.uc').read_text()))
            (mod / 'cortex/chanai.uc').write_text(
                "export const CONF = 'cortex-chanai';\n"
                "export const RUN = '/tmp/cortex-chanai';\n"
                "export const PERSIST = '/etc/cortex-chanai/history.jsonl';\n"
                "export const BUSY_STATES = ['scanning', 'switching'];\n"
                "export function check_settings(s) { return { enabled: s.enabled == '1' }; };\n")
            (mod / 'ubus.uc').write_text(
                "export function connect() { return { event: function() {}, defer: function() {}, call: function() { return {}; } }; };\n")
            (mod / 'uci.uc').write_text(
                "export function cursor() { return { get_all: function() { return { enabled: '1' }; },\n"
                "  get: function(c, s) { return c == 'wireless' && s == 'radio0' ? 'wifi-device' : null; },\n"
                "  foreach: function() {} }; };\n")
            run = tmp / 'run'
            target = tmp / 'target'
            target.mkdir()
            status = {'updated': int(time.time()), 'radios': [
                {'name': 'radio0', 'up': True, 'enabled_ai': True, 'state': 'idle'}]}
            (target / 'status.json').write_text(json.dumps(status))
            run.symlink_to(target, target_is_directory=True)
            source = (RPCD / 'cortex-chanai.uc').read_text()
            source = source.replace('const RUN = global.CHANAI_RUN ?? ai.RUN;', f"const RUN = '{run}';")
            source = patch_uid(source)
            source = source.replace("return { 'cortex.chanai': methods };",
                                    "print(sprintf('%J', methods[ARGV[0]].call({ args: json(ARGV[1] ?? '{}') })));")
            script = tmp / 'chanai.uc'
            script.write_text(source)
            args = json.dumps({'radio': 'radio0'})

            def call(method):
                proc = subprocess.run([str(ucode), '-L', str(ucode.parent / '*.so'),
                                       '-L', str(mod / '*.uc'), str(script), method, args],
                                      capture_output=True, text=True, timeout=30)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                return json.loads(proc.stdout)

            self.assertEqual(call('status')['running'], False)
            out = call('optimize')
            self.assertFalse(out['ok'])
            self.assertEqual(list(target.iterdir()), [target / 'status.json'])

            run.unlink()
            run.mkdir(mode=0o777)
            (run / 'status.json').write_text(json.dumps(status))
            out = call('optimize')
            self.assertTrue(out['ok'], out)
            self.assertEqual(run.stat().st_mode & 0o777, 0o700)
            self.assertEqual((run / 'req').stat().st_mode & 0o777, 0o700)
            self.assertEqual(len(list((run / 'req').iterdir())), 1)


@unittest.skipUnless(BIN, 'requires a local ucode build with fs.so')
class EasywrtApsCacheTest(unittest.TestCase):
    def fixture(self, tmp, expected_uid):
        ucode = BIN
        assert ucode is not None
        base = tmp / 'base'
        base.mkdir()
        (base / 'poll-disabled').write_text('')
        ap = base / 'aabbccddeeff'
        ap.mkdir()
        (ap / 'name').write_text('Office\n')
        (ap / 'address').write_text('192.168.1.5\n')
        (ap / 'port').write_text('22\n')
        (ap / 'enabled').write_text('')
        cache = tmp / 'cache'
        source = (SHARE / 'rpcd/ucode/easywrt-aps.uc').read_text()
        helper = ("function private_dir(path) {\n"
                  " let st = fs.lstat(path);\n"
                  " if (!st) { fs.mkdir(path, 0o700); st = fs.lstat(path); }\n"
                  f" if (!st || st.type != 'directory' || st.uid != {expected_uid}) return false;\n"
                  " if ((st.mode & 0o077) != 0 && !fs.chmod(path, 0o700)) return false;\n"
                  " st = fs.lstat(path);\n"
                  f" return !!st && st.type == 'directory' && st.uid == {expected_uid} && (st.mode & 0o077) == 0;\n"
                  "}")
        source = source.replace("import { private_dir } from 'cortex.common';", helper)
        source = source.replace('/etc/easywrt-aps', str(base)).replace('/tmp/easywrt-aps', str(cache))
        source = source.replace('/usr/libexec/easywrt-ap-poll', str(tmp / 'no-poll'))
        source = source.replace("return { 'easywrt.aps':", "const obj = { 'easywrt.aps':")
        script = tmp / 'aps.uc'
        script.write_text(source + "\nprint(sprintf('%J', obj['easywrt.aps'].list.call({ args: { light: false } })));")
        return ucode, cache, script

    def run_list(self, ucode, script):
        proc = subprocess.run([str(ucode), '-L', str(ucode.parent / '*.so'), str(script)],
                              capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_list_refuses_symlinked_and_foreign_cache(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            sentinel = 65534 if os.getuid() != 65534 else 65533
            ucode, cache, script = self.fixture(tmp, sentinel)
            target = tmp / 'target'
            target.mkdir()
            now = int(time.time())
            (target / 'aabbccddeeff.json').write_text(json.dumps(
                {'ts': now, 'online': True, 'clients': [], 'error': ''}))
            cache.symlink_to(target, target_is_directory=True)
            out = self.run_list(ucode, script)
            self.assertFalse(out['aps'][0]['online'])
            self.assertFalse((target / 'active').exists())

            cache.unlink()
            cache.mkdir(mode=0o755)
            (cache / 'aabbccddeeff.json').write_text(json.dumps(
                {'ts': now, 'online': True, 'clients': [], 'error': ''}))
            out = self.run_list(ucode, script)
            self.assertFalse(out['aps'][0]['online'])
            self.assertFalse((cache / 'active').exists())

    def test_list_loose_root_cache_is_tightened(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            ucode, cache, script = self.fixture(tmp, os.getuid())
            cache.mkdir(mode=0o777)
            cache.chmod(0o777)
            out = self.run_list(ucode, script)
            self.assertFalse(out['aps'][0]['online'])
            self.assertEqual(cache.stat().st_mode & 0o777, 0o700)
            active = cache / 'active'
            self.assertTrue(active.exists())
            self.assertEqual(active.stat().st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()
