"""Regression tests for review catch-up fixes."""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CORTEX = ROOT / 'overlay/usr/share/ucode/cortex'


def discover_ucode():
    found = []
    for p in sorted(ROOT.glob('.work/ctest*/ucode')):
        if p.is_file() and (p.parent / 'fs.so').is_file():
            found.append(p)
    extra = os.environ.get('UCODE_BIN') or shutil.which('ucode')
    if extra:
        p = Path(extra)
        if p.is_file() and (p.parent / 'fs.so').is_file() and p not in found:
            found.append(p)
    return found


BUILDS = discover_ucode()


def run_ucode(exe, mods, code):
    with tempfile.TemporaryDirectory() as tmp:
        mod = Path(tmp) / 'mod'
        (mod / 'cortex').mkdir(parents=True)
        for name in mods:
            (mod / 'cortex' / f'{name}.uc').write_text((CORTEX / f'{name}.uc').read_text())
        script = Path(tmp) / 'probe.uc'
        script.write_text(code)
        res = subprocess.run(
            [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(mod / '*.uc'), str(script)],
            capture_output=True, text=True, timeout=15)
        if res.returncode != 0:
            raise AssertionError(f'{exe}: {res.stderr}\n{res.stdout}')
        return json.loads(res.stdout)


class LineBreakValidation(unittest.TestCase):
    @unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
    def test_time_and_netdev_reject_carriage_returns(self):
        for exe in BUILDS:
            out = run_ucode(exe, ['common', 'netdev', 'wifischedule'], '''
                import * as common from 'cortex.common';
                import * as wf from 'cortex.wifischedule';
                import { valid_netdev } from 'cortex.netdev';
                print(sprintf('%J', {
                    common_lf: common.parse_time('12:30\\n') == null,
                    common_cr: common.parse_time('12:30\\r') == null,
                    wf_cr: wf.parse_time('12:30\\r') == null,
                    netdev_cr: valid_netdev('eth0\\r') == false,
                    netdev_ok: valid_netdev('eth0') == true
                }));
            ''')
            self.assertTrue(all(out.values()), out)

    def test_speedtest_quotes_server_argument(self):
        src = (ROOT / 'overlay/usr/sbin/cortex-speedtest').read_text()
        self.assertIn("has_linebreak(server)", src)
        self.assertIn('--server ${shq(server)}', src)


class CloudInstallLock(unittest.TestCase):
    @unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
    def test_install_holds_addon_lock_while_installing(self):
        import tempfile
        for exe in BUILDS:
            with tempfile.TemporaryDirectory() as tmp:
                tmp = Path(tmp)
                mod = tmp / 'mod' / 'cortex'
                mod.mkdir(parents=True)
                (mod / 'common.uc').write_text((CORTEX / 'common.uc').read_text())
                (mod / 'update.uc').write_text('''
                    import * as fs from 'fs';
                    function note(s) {
                        let f = fs.open(getenv('LOCK_LOG'), 'a');
                        f.write(s + '\\n');
                        f.close();
                    }
                    export function config() { return { lock: getenv('LOCK_PATH') }; };
                    export function native_lock_busy() { return false; };
                    export function package_kind() { note('kind'); return null; };
                    export function lock_acquire_or_recover(cfg, token) {
                        note('acquire:' + token);
                        let f = fs.open(cfg.lock, 'a');
                        if (!f) return false;
                        let ok = f.lock('xn');
                        f.close();
                        return ok;
                    };
                    export function lock_release(cfg, token) { note('release:' + token); return true; };
                ''')
                cloud = (CORTEX / 'cloud.uc').read_text()
                cloud = cloud.replace("const DIR = '/etc/easywrt-cloud';", f"const DIR = '{tmp / 'cloud'}';")
                cloud = cloud.replace("st.uid != 0 || ", "")
                (mod / 'cloud.uc').write_text(cloud)
                cdir = tmp / 'cloud'
                cdir.mkdir()
                (cdir / 'install.json').write_text(json.dumps({'id': '11111111-2222-4333-8444-555555555555', 't0': 1, 'done': False, 'ok': None, 'pid': None, 'step': 'starting'}))
                (cdir / 'install.json').chmod(0o600)
                log = tmp / 'log'
                script = tmp / 'probe.uc'
                script.write_text('''
                    import { backup_install_run } from 'cortex.cloud';
                    backup_install_run({ id: '11111111-2222-4333-8444-555555555555' });
                    print('ok');
                '''.replace("import { backup_install_run }", "import * as fs from 'fs';\nimport { backup_install_run }"))
                env = dict(os.environ, LOCK_LOG=str(log), LOCK_PATH=str(tmp / 'addons.lock'))
                res = subprocess.run(
                    [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(tmp / 'mod' / '*.uc'), str(script)],
                    capture_output=True, text=True, timeout=15, env=env)
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(res.stdout.strip(), 'ok')
                job = json.loads((cdir / 'install.json').read_text())
                self.assertEqual(job['error'], 'unsupported')
                lines = log.read_text().splitlines()
                self.assertTrue(lines[0].startswith('acquire:addon:'), lines)
                self.assertEqual(lines[1], 'kind')
                self.assertTrue(lines[2].startswith('release:addon:'), lines)

    @unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
    def test_update_exports_addon_lock(self):
        import tempfile
        for exe in BUILDS:
            with tempfile.TemporaryDirectory() as tmp:
                mod = Path(tmp) / 'mod' / 'cortex'
                mod.mkdir(parents=True)
                (mod / 'update.uc').write_text((CORTEX / 'update.uc').read_text())
                script = Path(tmp) / 'probe.uc'
                script.write_text('''
                    import * as update from 'cortex.update';
                    let cfg = update.config();
                    let a = update.lock_acquire_or_recover(cfg, 'addon:1:');
                    let b = update.lock_acquire_or_recover(cfg, 'addon:2:');
                    let r = update.lock_release(cfg, 'addon:1:');
                    let c = update.lock_acquire_or_recover(cfg, 'addon:2:');
                    update.lock_release(cfg, 'addon:2:');
                    print(sprintf('%J', { a: a, b: b, r: r, c: c }));
                ''')
                env = dict(os.environ, EASYWRT_UPDATE_LOCK=str(Path(tmp) / 'addons.lock'))
                res = subprocess.run(
                    [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(Path(tmp) / 'mod' / '*.uc'), str(script)],
                    capture_output=True, text=True, timeout=15, env=env)
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(json.loads(res.stdout), {'a': True, 'b': False, 'r': True, 'c': True})


class BackupHourCron(unittest.TestCase):
    @unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
    def test_failed_cron_start_rolls_back_schedule(self):
        import tempfile
        for exe in BUILDS:
            with tempfile.TemporaryDirectory() as tmp:
                tmp = Path(tmp)
                mod = tmp / 'mod' / 'cortex'
                mod.mkdir(parents=True)
                (mod / 'update.uc').write_text('')
                (mod / 'common.uc').write_text('''
                    import * as fs from 'fs';
                    export function crontab_update(line, marker) {
                        let f = fs.open(getenv('CRON_LOG'), 'a');
                        f.write((line ?? 'none') + '\\n');
                        f.close();
                        return { ok: true };
                    };
                ''')
                cloud = (CORTEX / 'cloud.uc').read_text()
                cloud = cloud.replace("const DIR = '/etc/easywrt-cloud';", f"const DIR = '{tmp / 'cloud'}';")
                cloud = cloud.replace("const CRON_INIT = '/etc/init.d/cron';", f"const CRON_INIT = '{tmp / 'cron.sh'}';")
                cloud = cloud.replace("st.uid != 0 || ", "")
                cloud = cloud.replace("let c = load_config(), curl = !!fs.access(CURL, 'x');", "let c = { provider: 'easywrt' }, curl = false;")
                (mod / 'cloud.uc').write_text(cloud)
                cdir = tmp / 'cloud'
                cdir.mkdir()
                (cdir / 'options.json').write_text(json.dumps({'checkin': True, 'dns': True, 'devices': True, 'backups': True, 'backup_min': 7, 'backup_hour': 2}))
                (cdir / 'options.json').chmod(0o600)
                cron = tmp / 'cron.sh'
                cron.write_text('#!/bin/sh\nexit 1\n')
                cron.chmod(0o755)
                log = tmp / 'cron.log'
                script = tmp / 'probe.uc'
                script.write_text('''
                    import { cloud } from 'cortex.cloud';
                    print(sprintf('%J', cloud('backup_hour', { hour: 5 })));
                ''')
                env = dict(os.environ, CRON_LOG=str(log))
                res = subprocess.run(
                    [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(tmp / 'mod' / '*.uc'), str(script)],
                    capture_output=True, text=True, timeout=15, env=env)
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(json.loads(res.stdout), {'error': 'storage'})
                opts = json.loads((cdir / 'options.json').read_text())
                self.assertEqual(opts['backup_hour'], 2)
                lines = log.read_text().splitlines()
                self.assertEqual(len(lines), 2, lines)
                self.assertIn(' 5 * * * ', lines[0])
                self.assertIn(' 2 * * * ', lines[1])


class ActivityMarkerRace(unittest.TestCase):
    @unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
    def test_marker_removed_after_active_check_exits_cleanly(self):
        import tempfile
        src = (ROOT / 'overlay/usr/libexec/easywrt-activity.uc').read_text()
        for exe in BUILDS:
            with tempfile.TemporaryDirectory() as tmp:
                tmp = Path(tmp)
                marker = tmp / 'enabled'
                marker.write_text('dnsmasq')
                marker.chmod(0o644)
                dirp = tmp / 'state'
                mod = tmp / 'mod' / 'cortex'
                mod.mkdir(parents=True)
                (mod / 'common.uc').write_text((CORTEX / 'common.uc').read_text())
                patched = src.replace("const marker = '/etc/easywrt-activity/enabled';", f"const marker = '{marker}';")
                patched = patched.replace("const dir = '/tmp/easywrt-activity';", f"const dir = '{dirp}';")
                patched = patched.replace("if (!active()) exit(0);", "if (!active()) exit(0); fs.unlink(marker);")
                script = tmp / 'activity.uc'
                script.write_text(patched)
                res = subprocess.run(
                    [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(tmp / 'mod' / '*.uc'), str(script)],
                    capture_output=True, text=True, timeout=15)
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertNotIn('error', res.stderr.lower())
