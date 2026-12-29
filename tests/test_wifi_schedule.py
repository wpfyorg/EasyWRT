"""Unit and integration tests for local Wi-Fi pause schedules (easywrt-wifi)."""
import json
import os
import re
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
CORTEX = OVERLAY / 'usr/share/ucode/cortex'
HELPER = CORTEX / 'wifischedule.uc'
COMMON = CORTEX / 'common.uc'
CLI = OVERLAY / 'usr/sbin/easywrt-wifi-schedule'
INIT = OVERLAY / 'etc/init.d/easywrt-wifi-schedule'
CONFIG = OVERLAY / 'etc/config/easywrt-wifi'
RPCD = OVERLAY / 'usr/share/rpcd/ucode/easywrt-wifi.uc'
ACL = OVERLAY / 'usr/share/rpcd/acl.d/easywrt-wifi.json'
HOOK = ROOT / 'packaging/pilot/wifi-hook.sh'


def discover_ucode_builds():
    builds = []
    seen = set()
    for candidate in sorted(ROOT.glob('.work/ctest*/ucode')):
        if candidate.is_file() and (candidate.parent / 'fs.so').exists():
            resolved = str(candidate)
            if resolved not in seen:
                seen.add(resolved)
                builds.append(candidate)
    extra = os.environ.get('UCODE_BIN') or shutil.which('ucode')
    if extra:
        p = Path(extra)
        if p.is_file() and (p.parent / 'fs.so').exists() and str(p) not in seen:
            builds.append(p)
    return builds


BUILDS = discover_ucode_builds()

# Multi-config fake UCI module supporting get, get_all, foreach, set, 2/3-arg delete, commit.
FAKE_MULTI_UCI = r'''
import * as fs from 'fs';

function cfgdir() { return getenv('WIFI_UCI_DIR'); }
function cfgpath(conf) { return cfgdir() + '/' + conf; }
function logline(s) {
	const p = getenv('WIFI_UCI_LOG');
	if (p) {
		const f = fs.open(p, 'a');
		if (f) { f.write(s + '\n'); f.close(); }
	}
}
function parse(conf) {
	const text = fs.readfile(cfgpath(conf));
	if (text == null) return null;
	const sections = [];
	let cur = null;
	for (let raw in split(text, '\n')) {
		const line = trim(raw);
		if (line == '' || substr(line, 0, 1) == '#') continue;
		let m = match(line, /^config[ \t]+([a-zA-Z0-9_-]+)([ \t]+'([^']*)'|[ \t]+"([^"]*)")?/);
		if (m) {
			cur = { type: m[1], name: m[3] ?? m[4] ?? null, items: [] };
			push(sections, cur);
			continue;
		}
		m = match(line, /^(option|list)[ \t]+([a-zA-Z0-9_]+)[ \t]+('([^']*)'|"([^"]*)"|([^ \t]+))/);
		if (m && cur)
			push(cur.items, { kind: m[1], key: m[2], val: m[4] ?? m[5] ?? m[6] ?? '' });
	}
	return sections;
}
function find(sections, name) {
	for (let s in sections)
		if (s.name == name) return s;
	return null;
}
function write(conf, sections) {
	let out = '';
	for (let s in sections) {
		out += 'config ' + s.type + " '" + s.name + "'\n";
		for (let it in s.items)
			out += '\t' + it.kind + ' ' + it.key + " '" + it.val + "'\n";
		out += '\n';
	}
	return fs.writefile(cfgpath(conf), out);
}
function to_obj(s) {
	const out = { '.type': s.type, '.name': s.name };
	for (let it in s.items) {
		if (it.kind == 'list') {
			if (type(out[it.key]) != 'array') out[it.key] = [];
			push(out[it.key], it.val);
		}
		else {
			out[it.key] = it.val;
		}
	}
	return out;
}
export function cursor() {
	const pending = {};
	function load(conf) {
		if (!(conf in pending))
			pending[conf] = parse(conf) ?? [];
		return pending[conf];
	}
	return {
		changes: function(conf) { return getenv('WIFI_UCI_STAGED') == conf ? { pending: true } : {}; },
		foreach: function(conf, stype, cb) {
			const ss = load(conf);
			for (let s in ss)
				if (!stype || s.type == stype) cb(to_obj(s));
		},
		get_all: function(conf, section) {
			const s = find(load(conf), section);
			return s ? to_obj(s) : null;
		},
		get: function(conf, section, option) {
			const s = find(load(conf), section);
			if (!s) return null;
			if (option == null) return s.type;
			for (let it in s.items)
				if (it.key == option) return it.val;
			return null;
		},
		set: function(conf, section, key, value) {
			const ss = load(conf);
			let s = find(ss, section);
			logline('set ' + conf + ' ' + section + ' ' + key + (value == null ? '' : ' ' + value));
			if (value == null) {
				if (!s) { s = { type: key, name: section, items: [] }; push(ss, s); }
				else s.type = key;
				return true;
			}
			if (!s) { s = { type: section, name: section, items: [] }; push(ss, s); }
			s.items = filter(s.items, (it) => it.key != key);
			push(s.items, { kind: 'option', key: key, val: '' + value });
			return true;
		},
		delete: function(conf, section, option) {
			const ss = load(conf);
			if (option != null) {
				logline('delete_opt ' + conf + ' ' + section + ' ' + option);
				const s = find(ss, section);
				if (s) s.items = filter(s.items, (it) => it.key != option);
				return true;
			}
			logline('delete ' + conf + ' ' + section);
			pending[conf] = filter(ss, (s) => s.name != section);
			return true;
		},
		commit: function(conf) {
			logline('commit ' + conf);
			if (getenv('WIFI_UCI_FAIL_COMMIT') == conf) return false;
			return write(conf, load(conf)) != null;
		}
	};
};
'''


class WifiScheduleStaticTest(unittest.TestCase):
    def test_files_modes_shell_and_2410_export_syntax(self):
        for rel in (HELPER, COMMON, CLI, INIT, CONFIG, RPCD, ACL, HOOK):
            self.assertTrue(rel.is_file(), str(rel))
        for exe in (CLI, INIT, HOOK):
            self.assertTrue(os.access(exe, os.X_OK), f'{exe} must be executable')
        for script in (INIT, HOOK):
            subprocess.run(['sh', '-n', str(script)], check=True)

        # OpenWrt 24.10.5 ucode requires `export function foo(...) { ... };`
        src = HELPER.read_text()
        exports = list(re.finditer(r'^export function [a-zA-Z0-9_]+\([^)]*\)\s*\{', src, re.M))
        self.assertGreaterEqual(len(exports), 8)
        for m in exports:
            # Find matching closing brace at column 0 and ensure it ends with `};`
            rest = src[m.end():]
            close = re.search(r'^\}(.?)$', rest, re.M)
            if close is None:
                self.fail(f'unclosed export function at {m.group(0)}')
            self.assertEqual(close.group(1), ';', f'missing semicolon after {m.group(0)}')

    def test_acl_is_least_privilege(self):
        doc = json.loads(ACL.read_text())
        self.assertEqual(list(doc), ['easywrt-wifi'])
        wifi = doc['easywrt-wifi']
        self.assertEqual(wifi['read']['ubus']['easywrt.wifi'], ['schedules'])
        self.assertEqual(wifi['write']['ubus']['easywrt.wifi'], ['set_schedule', 'delete_schedule'])
        self.assertNotIn('network', wifi['write']['uci'])
        self.assertNotIn('firewall', wifi['write']['uci'])
        self.assertNotIn('easywrt-wifi', wifi['write']['uci'])


@unittest.skipUnless(BUILDS, 'requires local ucode binary with fs.so')
class WifiScheduleUcodeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / 'root'
        self.modules = self.base / 'modules'
        for d in ('etc/config', 'etc/crontabs', 'etc/init.d', 'sbin', 'usr/sbin', 'var/lock'):
            (self.root / d).mkdir(parents=True)
        (self.modules / 'cortex').mkdir(parents=True)
        (self.modules / 'uci.uc').write_text(FAKE_MULTI_UCI)
        (self.modules / 'cortex/common.uc').write_text(COMMON.read_text())
        self.schedule_lock = self.root / 'var/lock/easywrt-wifi.lock'
        (self.modules / 'cortex/wifischedule.uc').write_text(
            HELPER.read_text().replace('/var/lock/easywrt-wifi.lock', str(self.schedule_lock)))

        self.wifi_cfg = self.root / 'etc/config/easywrt-wifi'
        self.wifi_cfg.write_text(CONFIG.read_text())
        self.wireless_cfg = self.root / 'etc/config/wireless'
        self.crontab = self.root / 'etc/crontabs/root'
        self.lockdir = self.root / 'var/lock/cortex-crontab.lock'
        self.uci_log = self.base / 'uci.log'
        self.wifi_reload_log = self.base / 'wifi.log'
        self.cron_log = self.base / 'cron.log'
        self.cron_running = True

        self.fake_wifi = self.root / 'sbin/wifi'
        self.write_script(self.fake_wifi, f'echo "wifi $*" >> "{self.wifi_reload_log}"\nexit 0')

        self.fake_cron = self.root / 'etc/init.d/cron'
        self.set_cron_state(running=True)

        self.install_cmd = f'cat > {shlex.quote(str(self.crontab))}'

    def write_script(self, path, body):
        path.write_text('#!/bin/sh\n' + body + '\n')
        path.chmod(0o755)

    def set_cron_state(self, running=True, present=True):
        if not present:
            self.fake_cron.unlink(missing_ok=True)
            return
        flag = '0' if running else '1'
        self.write_script(
            self.fake_cron,
            f'echo "cron $*" >> "{self.cron_log}"\n'
            f'if [ "$1" = "running" ]; then exit {flag}; fi\n'
            'exit 0'
        )

    def ucode_env(self):
        return {
            **os.environ,
            'TZ': 'UTC',
            'WIFI_UCI_DIR': str(self.root / 'etc/config'),
            'WIFI_UCI_LOG': str(self.uci_log),
        }

    def run_ucode(self, exe, expr):
        cmd = [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'), '-e', expr]
        res = subprocess.run(cmd, env=self.ucode_env(), capture_output=True, text=True, timeout=15)
        self.assertEqual((res.returncode, res.stderr), (0, ''), f'{exe}: {res.stdout}\n{res.stderr}')
        return json.loads(res.stdout)

    def make_cli(self, exe):
        rewritten = self.base / f'cli-{exe.parent.name}.uc'
        src = CLI.read_text()
        src = src.replace("'/etc/init.d/cron'", f"'{self.fake_cron}'")
        src = src.replace("'/sbin/wifi'", f"'{self.fake_wifi}'")
        rewritten.write_text(src)
        wrapper = self.base / f'cli-{exe.parent.name}.sh'
        self.write_script(
            wrapper,
            f'exec {shlex.quote(str(exe))} -L {shlex.quote(str(exe.parent / "*.so"))} '
            f'-L {shlex.quote(str(self.modules / "*.uc"))} -- {shlex.quote(str(rewritten))} '
            f'"$@" --time "${{WIFI_TEST_TIME:-1704110400}}" --crontab {shlex.quote(str(self.crontab))} '
            f'--install {shlex.quote(self.install_cmd)} '
            f'--lockdir {shlex.quote(str(self.lockdir))}'
        )
        return rewritten, wrapper

    def make_rpcd(self, exe, cli_wrapper):
        rpcd_path = self.base / f'rpcd-{exe.parent.name}.uc'
        src = RPCD.read_text()
        src = src.replace("'/etc/config/easywrt-wifi'", f"'{self.wifi_cfg}'")
        src = src.replace("'/usr/sbin/easywrt-wifi-schedule'", f"'{cli_wrapper}'")
        src = src.replace("'/etc/init.d/cron'", f"'{self.fake_cron}'")
        src = src.replace('const CRONTAB = ws.CRONTAB;', f"const CRONTAB = '{self.crontab}';")
        rpcd_path.write_text(src)
        return rpcd_path

    def call_rpc(self, exe, rpcd_path, method, args=None, extra_env=None):
        arg_file = self.base / 'rpc-args.json'
        arg_file.write_text(json.dumps(args or {}))
        expr = (
            f'import * as fs from "fs"; '
            f'let p = loadfile("{rpcd_path}")(); '
            f'print(sprintf("%J", p["easywrt.wifi"]["{method}"].call({{ args: json(fs.readfile("{arg_file}")) }})));'
        )
        cmd = [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'), '-e', expr]
        env = self.ucode_env()
        if extra_env:
            env.update(extra_env)
        res = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=15)
        self.assertEqual((res.returncode, res.stderr), (0, ''), f'{exe}: {res.stdout}\n{res.stderr}')
        return json.loads(res.stdout)

    def test_validation_rejects_invalid_and_normalizes_valid(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                res = self.run_ucode(exe, r'''
import * as ws from 'cortex.wifischedule';
const cases = {
	ok_arr: ws.check_schedule({ enabled: true, ssid: 'Kids WiFi', days: [5, 1, 1, 3], pause_start: '23:00', pause_end: '07:00' }),
	ok_str: ws.check_schedule({ enabled: '0', ssid: 'Guest', days: '6 0', pause_start: '09:30', pause_end: '17:45' }),
	bad_ssid_empty: ws.check_schedule({ enabled: true, ssid: '', days: [1], pause_start: '23:00', pause_end: '07:00' }),
	bad_ssid_long: ws.check_schedule({ enabled: true, ssid: '123456789012345678901234567890123', days: [1], pause_start: '23:00', pause_end: '07:00' }),
	bad_ssid_ctrl: ws.check_schedule({ enabled: true, ssid: 'Bad\nSSID', days: [1], pause_start: '23:00', pause_end: '07:00' }),
	bad_days_empty: ws.check_schedule({ enabled: true, ssid: 'Kids', days: [], pause_start: '23:00', pause_end: '07:00' }),
	bad_days_range: ws.check_schedule({ enabled: true, ssid: 'Kids', days: [7], pause_start: '23:00', pause_end: '07:00' }),
	bad_days_neg: ws.check_schedule({ enabled: true, ssid: 'Kids', days: [-1], pause_start: '23:00', pause_end: '07:00' }),
	bad_days_text: ws.check_schedule({ enabled: true, ssid: 'Kids', days: ['mon'], pause_start: '23:00', pause_end: '07:00' }),
	bad_days_float: ws.check_schedule({ enabled: true, ssid: 'Kids', days: [1.5], pause_start: '23:00', pause_end: '07:00' }),
	bad_start: ws.check_schedule({ enabled: true, ssid: 'Kids', days: [1], pause_start: '24:00', pause_end: '07:00' }),
	bad_start_short: ws.check_schedule({ enabled: true, ssid: 'Kids', days: [1], pause_start: '9:00', pause_end: '17:00' }),
	bad_end: ws.check_schedule({ enabled: true, ssid: 'Kids', days: [1], pause_start: '23:00', pause_end: '07:60' }),
	same_time: ws.check_schedule({ enabled: true, ssid: 'Kids', days: [1], pause_start: '23:00', pause_end: '23:00' })
};
print(sprintf('%J', cases));
''')
                self.assertEqual(res['ok_arr'], {
                    'enabled': True, 'ssid': 'Kids WiFi', 'days': [1, 3, 5],
                    'pause_start': '23:00', 'pause_end': '07:00',
                })
                self.assertEqual(res['ok_str'], {
                    'enabled': False, 'ssid': 'Guest', 'days': [0, 6],
                    'pause_start': '09:30', 'pause_end': '17:45',
                })
                for key, expected_err in (
                    ('bad_ssid_empty', 'ssid'),
                    ('bad_ssid_long', 'ssid'),
                    ('bad_ssid_ctrl', 'ssid'),
                    ('bad_days_empty', 'days'),
                    ('bad_days_range', 'days'),
                    ('bad_days_neg', 'days'),
                    ('bad_days_text', 'days'),
                    ('bad_days_float', 'days'),
                    ('bad_start', 'pause_start'),
                    ('bad_start_short', 'pause_start'),
                    ('bad_end', 'pause_end'),
                    ('same_time', 'pause_end'),
                ):
                    self.assertEqual(res[key].get('error'), expected_err, f'{key}: {res[key]}')

    def test_is_paused_same_day_overnight_and_week_wrap(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                res = self.run_ucode(exe, r'''
import * as ws from 'cortex.wifischedule';
const daytime = { enabled: true, ssid: 'Work', days: [1, 2, 3, 4, 5], pause_start: '09:00', pause_end: '17:00' };
const overnight = { enabled: true, ssid: 'Kids', days: [1, 2, 3, 4, 5], pause_start: '23:00', pause_end: '07:00' };
const sat_wrap = { enabled: true, ssid: 'Sat', days: [6], pause_start: '23:00', pause_end: '07:00' };
const sun_wrap = { enabled: true, ssid: 'Sun', days: [0], pause_start: '23:00', pause_end: '07:00' };
const disabled = { enabled: false, ssid: 'Off', days: [0,1,2,3,4,5,6], pause_start: '00:00', pause_end: '23:59' };
print(sprintf('%J', {
	day_before: ws.is_paused(daytime, { wday: 1, hour: 8, min: 59 }),
	day_start: ws.is_paused(daytime, { wday: 1, hour: 9, min: 0 }),
	day_inside: ws.is_paused(daytime, { wday: 3, hour: 16, min: 59 }),
	day_end: ws.is_paused(daytime, { wday: 3, hour: 17, min: 0 }),
	day_weekend: ws.is_paused(daytime, { wday: 6, hour: 12, min: 0 }),

	ov_mon_before: ws.is_paused(overnight, { wday: 1, hour: 22, min: 59 }),
	ov_mon_start: ws.is_paused(overnight, { wday: 1, hour: 23, min: 0 }),
	ov_mon_late: ws.is_paused(overnight, { wday: 1, hour: 23, min: 59 }),
	ov_tue_midnight: ws.is_paused(overnight, { wday: 2, hour: 0, min: 0 }),
	ov_tue_before_end: ws.is_paused(overnight, { wday: 2, hour: 6, min: 59 }),
	ov_tue_end: ws.is_paused(overnight, { wday: 2, hour: 7, min: 0 }),
	ov_sat_from_fri: ws.is_paused(overnight, { wday: 6, hour: 3, min: 0 }),
	ov_sat_end: ws.is_paused(overnight, { wday: 6, hour: 7, min: 0 }),
	ov_sat_night: ws.is_paused(overnight, { wday: 6, hour: 23, min: 30 }),
	ov_sun_morning: ws.is_paused(overnight, { wday: 0, hour: 2, min: 0 }),

	sat_wrap_sat_start: ws.is_paused(sat_wrap, { wday: 6, hour: 23, min: 0 }),
	sat_wrap_sun_mid: ws.is_paused(sat_wrap, { wday: 0, hour: 0, min: 0 }),
	sat_wrap_sun_inside: ws.is_paused(sat_wrap, { wday: 0, hour: 6, min: 59 }),
	sat_wrap_sun_end: ws.is_paused(sat_wrap, { wday: 0, hour: 7, min: 0 }),

	sun_wrap_mon_inside: ws.is_paused(sun_wrap, { wday: 1, hour: 1, min: 0 }),
	sun_wrap_mon_end: ws.is_paused(sun_wrap, { wday: 1, hour: 7, min: 0 }),

	disabled: ws.is_paused(disabled, { wday: 1, hour: 12, min: 0 })
}));
''')
                expected = {
                    'day_before': False, 'day_start': True, 'day_inside': True, 'day_end': False, 'day_weekend': False,
                    'ov_mon_before': False, 'ov_mon_start': True, 'ov_mon_late': True,
                    'ov_tue_midnight': True, 'ov_tue_before_end': True, 'ov_tue_end': False,
                    'ov_sat_from_fri': True, 'ov_sat_end': False, 'ov_sat_night': False, 'ov_sun_morning': False,
                    'sat_wrap_sat_start': True, 'sat_wrap_sun_mid': True, 'sat_wrap_sun_inside': True, 'sat_wrap_sun_end': False,
                    'sun_wrap_mon_inside': True, 'sun_wrap_mon_end': False,
                    'disabled': False,
                }
                self.assertEqual(res, expected)

    def test_cron_lines_and_multiline_crontab_merge_and_update(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                self.crontab.write_text(
                    '12 3 * * * /usr/sbin/cortex-speedtest start --trigger schedule >/dev/null 2>&1 # cortex-speedtest\n'
                    '0 22 * * 1 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule\n'
                    '0 6 * * 2 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule\n'
                    '5 4 * * * /usr/bin/custom-job\n'
                )
                res = self.run_ucode(exe, f'''
import * as fs from 'fs';
import * as ws from 'cortex.wifischedule';
const schedules = [
	{{ enabled: true, ssid: 'Kids', days: [1, 2, 3, 4, 5], pause_start: '23:00', pause_end: '07:00' }},
	{{ enabled: true, ssid: 'Guest', days: [6], pause_start: '23:00', pause_end: '07:00' }},
	{{ enabled: false, ssid: 'Ignored', days: [0], pause_start: '10:00', pause_end: '12:00' }}
];
const lines = ws.cron_lines(schedules);
const all7 = ws.cron_lines([{{ enabled: true, ssid: 'All', days: [0,1,2,3,4,5,6], pause_start: '22:30', pause_end: '06:15' }}]);
const u1 = ws.crontab_update(lines, '{self.crontab}', '{self.install_cmd}', '{self.lockdir}');
const after1 = fs.readfile('{self.crontab}');
const u2 = ws.crontab_update(lines, '{self.crontab}', '{self.install_cmd}', '{self.lockdir}');
const u3 = ws.crontab_update([], '{self.crontab}', '{self.install_cmd}', '{self.lockdir}');
const after3 = fs.readfile('{self.crontab}');
print(sprintf('%J', {{ lines, all7, u1, after1, u2, u3, after3 }}));
''')
                self.assertEqual(res['lines'], [
                    '0 7 * * 0,2,3,4,5,6 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule',
                    '0 23 * * 1,2,3,4,5,6 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule',
                ])
                self.assertEqual(res['all7'], [
                    '15 6 * * * /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule',
                    '30 22 * * * /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule',
                ])
                self.assertEqual(res['u1'], {'changed': True, 'ok': True})
                self.assertEqual(res['u2'], {'changed': False, 'ok': True})
                self.assertEqual(res['u3'], {'changed': True, 'ok': True})

                # Old 22:00/06:00 lines replaced cleanly; unrelated lines preserved.
                self.assertNotIn('0 22 * * 1', res['after1'])
                self.assertNotIn('0 6 * * 2', res['after1'])
                self.assertIn('# cortex-speedtest', res['after1'])
                self.assertIn('/usr/bin/custom-job', res['after1'])
                self.assertEqual(res['after1'].count('# easywrt-wifi-schedule'), 2)

                # Removal clears all tagged lines, leaving unrelated entries intact.
                self.assertNotIn('# easywrt-wifi-schedule', res['after3'])
                self.assertIn('# cortex-speedtest', res['after3'])
                self.assertIn('/usr/bin/custom-job', res['after3'])

    def test_cli_apply_is_idempotent_and_only_touches_scheduled_aps(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                self.wifi_reload_log.unlink(missing_ok=True)
                self.uci_log.unlink(missing_ok=True)
                self.wifi_cfg.write_text(
                    "config schedule 'kids'\n"
                    "\toption ssid 'Kids'\n"
                    "\toption enabled '1'\n"
                    "\toption days '1 2 3 4 5'\n"
                    "\toption pause_start '23:00'\n"
                    "\toption pause_end '07:00'\n\n"
                    "config schedule 'off'\n"
                    "\toption ssid 'DisabledSched'\n"
                    "\toption enabled '0'\n"
                    "\toption days '0 1 2 3 4 5 6'\n"
                    "\toption pause_start '00:00'\n"
                    "\toption pause_end '23:59'\n"
                )
                self.wireless_cfg.write_text(
                    "config wifi-iface 'kids_2g'\n"
                    "\toption device 'radio0'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'Kids'\n\n"
                    "config wifi-iface 'kids_5g'\n"
                    "\toption device 'radio1'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'Kids'\n\n"
                    "config wifi-iface 'kids_sta'\n"
                    "\toption device 'radio0'\n"
                    "\toption mode 'sta'\n"
                    "\toption ssid 'Kids'\n\n"
                    "config wifi-iface 'home_ap'\n"
                    "\toption device 'radio0'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'Home'\n\n"
                    "config wifi-iface 'dis_sched'\n"
                    "\toption device 'radio0'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'DisabledSched'\n"
                    "\toption disabled '1'\n"
                )
                cli_uc, _ = self.make_cli(exe)

                def run_apply(epoch, exe=exe, cli_uc=cli_uc):
                    cmd = [
                        str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                        '--', str(cli_uc), 'apply', '--time', str(epoch),
                    ]
                    r = subprocess.run(cmd, env=self.ucode_env(), capture_output=True, text=True, timeout=15)
                    self.assertEqual((r.returncode, r.stderr), (0, ''), r.stdout)
                    return json.loads(r.stdout)

                # Monday 2024-01-01 23:30 UTC (paused)
                mon_2330 = 1704151800
                r1 = run_apply(mon_2330)
                self.assertEqual(r1['ok'], True)
                self.assertEqual(r1['changed'], 2)
                self.assertEqual(r1['reloaded'], True)
                self.assertEqual({c['name'] for c in r1['changes']}, {'kids_2g', 'kids_5g'})
                self.assertEqual(len(self.wifi_reload_log.read_text().splitlines()), 1)

                # Non-AP (sta), unscheduled Home, and disabled-schedule AP remain untouched.
                w_text = self.wireless_cfg.read_text()
                self.assertIn("config wifi-iface 'kids_2g'\n\toption device 'radio0'\n\toption mode 'ap'\n\toption ssid 'Kids'\n\toption disabled '1'", w_text)
                self.assertIn("config wifi-iface 'kids_sta'\n\toption device 'radio0'\n\toption mode 'sta'\n\toption ssid 'Kids'\n\n", w_text)
                self.assertIn("config wifi-iface 'dis_sched'\n\toption device 'radio0'\n\toption mode 'ap'\n\toption ssid 'DisabledSched'\n\toption disabled '1'", w_text)

                # Re-running apply at same paused time is idempotent: no commit, no reload!
                r2 = run_apply(mon_2330)
                self.assertEqual(r2, {'ok': True, 'changed': 0, 'reloaded': False, 'changes': []})
                self.assertEqual(len(self.wifi_reload_log.read_text().splitlines()), 1)

                # Tuesday 2024-01-02 07:00 UTC (resumed)
                tue_0700 = 1704178800
                r3 = run_apply(tue_0700)
                self.assertEqual(r3['ok'], True)
                self.assertEqual(r3['changed'], 2)
                self.assertEqual(r3['reloaded'], True)
                self.assertTrue(all(c['disabled'] is False for c in r3['changes']))
                self.assertEqual(len(self.wifi_reload_log.read_text().splitlines()), 2)

                # Re-running apply at resumed time is idempotent!
                r4 = run_apply(tue_0700)
                self.assertEqual(r4, {'ok': True, 'changed': 0, 'reloaded': False, 'changes': []})
                self.assertEqual(len(self.wifi_reload_log.read_text().splitlines()), 2)

    def test_rpcd_lifecycle_sync_and_cron_ok(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                self.wifi_cfg.write_text(CONFIG.read_text())
                self.crontab.unlink(missing_ok=True)
                self.cron_log.unlink(missing_ok=True)
                self.set_cron_state(running=True)
                _, cli_wrapper = self.make_cli(exe)
                rpcd = self.make_rpcd(exe, cli_wrapper)

                # Initially empty, cron installed -> cron_ok true
                s0 = self.call_rpc(exe, rpcd, 'schedules')
                self.assertEqual(s0, {'schedules': [], 'cron_ok': True})

                # Invalid payload rejected without creating crontab
                bad = self.call_rpc(exe, rpcd, 'set_schedule', {
                    'ssid': 'Kids', 'enabled': True, 'days': [1], 'pause_start': '22:00', 'pause_end': '22:00',
                })
                self.assertEqual(bad['ok'], False)
                self.assertEqual(bad['field'], 'pause_end')
                self.assertFalse(self.crontab.exists())

                self.wireless_cfg.write_text("config wifi-iface 'kids'\n\toption mode 'ap'\n\toption ssid 'Kids WiFi'\n")
                missing = self.call_rpc(exe, rpcd, 'set_schedule', {
                    'ssid': 'Unapplied', 'enabled': True, 'days': [1], 'pause_start': '22:00', 'pause_end': '07:00',
                })
                self.assertEqual(missing['field'], 'ssid')
                self.assertFalse(self.crontab.exists())

                # Create schedule -> commits UCI, runs sync, starts cron, returns schedules
                created = self.call_rpc(exe, rpcd, 'set_schedule', {
                    'ssid': 'Kids WiFi', 'enabled': True, 'days': [1, 2, 3, 4, 5],
                    'pause_start': '23:00', 'pause_end': '07:00',
                })
                self.assertTrue(created['ok'], created)
                self.assertEqual(len(created['schedules']), 1)
                self.assertEqual(created['schedules'][0]['ssid'], 'Kids WiFi')
                self.assertEqual(created['schedules'][0]['days'], [1, 2, 3, 4, 5])
                self.assertTrue(created['cron_ok'])
                self.assertEqual(self.crontab.read_text().count('# easywrt-wifi-schedule'), 2)

                # Updating same SSID modifies in place (still 1 schedule)
                updated = self.call_rpc(exe, rpcd, 'set_schedule', {
                    'ssid': 'Kids WiFi', 'enabled': True, 'days': [0, 6],
                    'pause_start': '22:00', 'pause_end': '08:00',
                })
                self.assertTrue(updated['ok'], updated)
                self.assertEqual(len(updated['schedules']), 1)
                self.assertEqual(updated['schedules'][0]['days'], [0, 6])
                self.assertIn('0 22 * * 0,6', self.crontab.read_text())
                self.assertIn('0 8 * * 0,1', self.crontab.read_text())

                # When cron daemon is stopped while schedule is active, cron_ok reports false
                self.set_cron_state(running=False)
                s_down = self.call_rpc(exe, rpcd, 'schedules')
                self.assertFalse(s_down['cron_ok'])
                self.set_cron_state(running=True)

                # Delete schedule removes UCI section and crontab lines
                deleted = self.call_rpc(exe, rpcd, 'delete_schedule', {'ssid': 'Kids WiFi'})
                self.assertTrue(deleted['ok'], deleted)
                self.assertTrue(deleted['deleted'])
                self.assertEqual(deleted['schedules'], [])
                self.assertNotIn('# easywrt-wifi-schedule', self.crontab.read_text())

                # Deleting again is a clean no-op
                deleted2 = self.call_rpc(exe, rpcd, 'delete_schedule', {'ssid': 'Kids WiFi'})
                self.assertEqual(deleted2, {'ok': True, 'deleted': False, 'resumed': False, 'schedules': [], 'cron_ok': True})

    def test_section_id_punctuation_case_non_collision_and_dedupe(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                self.wifi_cfg.write_text(CONFIG.read_text())
                self.crontab.unlink(missing_ok=True)
                self.set_cron_state(running=True)
                _, cli_wrapper = self.make_cli(exe)
                rpcd = self.make_rpcd(exe, cli_wrapper)

                ssids = ['Guest-WiFi', 'Guest_WiFi', 'Home 5G', 'Home_5G', 'Home', 'home']
                ids = self.run_ucode(exe, f"""
import * as ws from 'cortex.wifischedule';
const ssids = {json.dumps(ssids)};
print(sprintf('%J', map(ssids, (s) => ws.section_id(s))));
""")
                self.assertEqual(len(set(ids)), len(ssids), f'collision in section_id: {dict(zip(ssids, ids, strict=True))}')

                self.wireless_cfg.write_text(''.join(
                    f"config wifi-iface 'ap{i}'\n\toption mode 'ap'\n\toption ssid '{ssid}'\n" for i, ssid in enumerate(ssids)))
                for i, ssid in enumerate(ssids):
                    res = self.call_rpc(exe, rpcd, 'set_schedule', {
                        'ssid': ssid, 'enabled': True, 'days': [i % 7],
                        'pause_start': f'{20 + (i % 3):02d}:00', 'pause_end': '07:00',
                    })
                    self.assertTrue(res['ok'], res)

                listed = self.call_rpc(exe, rpcd, 'schedules')
                self.assertEqual({s['ssid'] for s in listed['schedules']}, set(ssids))

                # Force an explicit section-id collision in UCI and confirm _2 dedupe preserves both
                colliding_id = ids[0]
                self.wifi_cfg.write_text(
                    f"config schedule '{colliding_id}'\n"
                    "\toption ssid 'ExistingOther'\n"
                    "\toption enabled '1'\n"
                    "\toption days '1'\n"
                    "\toption pause_start '22:00'\n"
                    "\toption pause_end '06:00'\n"
                )
                r2 = self.call_rpc(exe, rpcd, 'set_schedule', {
                    'ssid': 'Guest-WiFi', 'enabled': True, 'days': [5],
                    'pause_start': '23:00', 'pause_end': '07:00',
                })
                self.assertTrue(r2['ok'], r2)
                self.assertEqual({s['ssid'] for s in r2['schedules']}, {'ExistingOther', 'Guest-WiFi'})
                self.assertIn(f"config schedule '{colliding_id}_2'", self.wifi_cfg.read_text())

    def test_overnight_non_consecutive_friday_only_and_saturday_wrap(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                res = self.run_ucode(exe, """
import * as ws from 'cortex.wifischedule';
const fri = { enabled: true, ssid: 'FriOnly', days: [5], pause_start: '23:00', pause_end: '07:00' };
const sat = { enabled: true, ssid: 'SatOnly', days: [6], pause_start: '23:00', pause_end: '07:00' };
print(sprintf('%J', {
	fri_2330: ws.is_paused(fri, { wday: 5, hour: 23, min: 30 }),
	sat_0630: ws.is_paused(fri, { wday: 6, hour: 6, min: 30 }),
	sat_0700: ws.is_paused(fri, { wday: 6, hour: 7, min: 0 }),
	thu_2330: ws.is_paused(fri, { wday: 4, hour: 23, min: 30 }),
	sat_2330: ws.is_paused(fri, { wday: 6, hour: 23, min: 30 }),
	fri_cron: ws.cron_lines([fri]),
	sat_cron: ws.cron_lines([sat])
}));
""")
                self.assertTrue(res['fri_2330'])
                self.assertTrue(res['sat_0630'])
                self.assertFalse(res['sat_0700'])
                self.assertFalse(res['thu_2330'])
                self.assertFalse(res['sat_2330'])
                self.assertEqual(res['fri_cron'], [
                    '0 7 * * 6 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule',
                    '0 23 * * 5 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule',
                ])
                self.assertEqual(res['sat_cron'], [
                    '0 7 * * 0 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule',
                    '0 23 * * 6 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule',
                ])

    def test_manual_disable_is_preserved_across_apply_and_other_ssids(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                self.wifi_reload_log.unlink(missing_ok=True)
                self.wifi_cfg.write_text(
                    "config schedule 'kids'\n"
                    "\toption ssid 'Kids'\n"
                    "\toption enabled '1'\n"
                    "\toption days '1 2 3 4 5'\n"
                    "\toption pause_start '23:00'\n"
                    "\toption pause_end '07:00'\n\n"
                    "config schedule 'work'\n"
                    "\toption ssid 'Work'\n"
                    "\toption enabled '1'\n"
                    "\toption days '1 2 3 4 5'\n"
                    "\toption pause_start '14:00'\n"
                    "\toption pause_end '15:00'\n"
                )
                # kids_5g is manually disabled by admin before any schedule runs
                self.wireless_cfg.write_text(
                    "config wifi-iface 'kids_2g'\n"
                    "\toption device 'radio0'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'Kids'\n\n"
                    "config wifi-iface 'kids_5g'\n"
                    "\toption device 'radio1'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'Kids'\n"
                    "\toption disabled '1'\n\n"
                    "config wifi-iface 'work_2g'\n"
                    "\toption device 'radio0'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'Work'\n"
                )
                cli_uc, _ = self.make_cli(exe)

                def run_apply(epoch, exe=exe, cli_uc=cli_uc):
                    cmd = [
                        str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                        '--', str(cli_uc), 'apply', '--time', str(epoch),
                    ]
                    r = subprocess.run(cmd, env=self.ucode_env(), capture_output=True, text=True, timeout=15)
                    self.assertEqual((r.returncode, r.stderr), (0, ''), r.stdout)
                    return json.loads(r.stdout)

                # Mon 2024-01-01 14:00 UTC: Work pauses; manually disabled kids_5g must NOT turn back on
                mon_1400 = 1704117600
                r1 = run_apply(mon_1400)
                self.assertEqual([c['name'] for c in r1['changes']], ['work_2g'])
                self.assertIn("config wifi-iface 'kids_5g'\n\toption device 'radio1'\n\toption mode 'ap'\n\toption ssid 'Kids'\n\toption disabled '1'", self.wireless_cfg.read_text())

                # Mon 2024-01-01 23:30 UTC: Work resumes, Kids pauses ONLY kids_2g (kids_5g was manually off)
                mon_2330 = 1704151800
                r2 = run_apply(mon_2330)
                self.assertEqual(
                    {(c['name'], c['disabled']) for c in r2['changes']},
                    {('work_2g', False), ('kids_2g', True)},
                )
                self.assertIn("option paused_ifaces 'kids_2g'", self.wifi_cfg.read_text())
                self.assertNotIn('kids_5g', self.wifi_cfg.read_text())

                # Tue 2024-01-02 07:00 UTC: Kids resumes ONLY kids_2g; manually disabled kids_5g STAYS off
                tue_0700 = 1704178800
                r3 = run_apply(tue_0700)
                self.assertEqual(r3['changes'], [{'name': 'kids_2g', 'ssid': 'Kids', 'disabled': False}])
                w_text = self.wireless_cfg.read_text()
                self.assertIn("config wifi-iface 'kids_5g'\n\toption device 'radio1'\n\toption mode 'ap'\n\toption ssid 'Kids'\n\toption disabled '1'", w_text)
                self.assertNotIn('paused_ifaces', self.wifi_cfg.read_text())

    def test_disable_or_delete_while_paused_resumes_immediately_and_honest_paused(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                self.wifi_reload_log.unlink(missing_ok=True)
                self.wifi_cfg.write_text(CONFIG.read_text())
                self.crontab.unlink(missing_ok=True)
                self.set_cron_state(running=True)
                self.wireless_cfg.write_text(
                    "config wifi-iface 'kids_2g'\n"
                    "\toption device 'radio0'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'Kids'\n"
                )
                cli_uc, cli_wrapper = self.make_cli(exe)
                rpcd = self.make_rpcd(exe, cli_wrapper)

                # Before `apply` pauses the SSID, `paused` must be False
                c1 = self.call_rpc(exe, rpcd, 'set_schedule', {
                    'ssid': 'Kids', 'enabled': True, 'days': [0, 1, 2, 3, 4, 5, 6],
                    'pause_start': '23:00', 'pause_end': '07:00',
                })
                self.assertTrue(c1['ok'], c1)
                self.assertFalse(c1['schedule']['paused'])
                self.assertFalse(c1['resumed'])

                # Pause Kids via CLI apply at Mon 23:30 UTC
                mon_2330 = 1704151800
                r_pause = subprocess.run([
                    str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                    '--', str(cli_uc), 'apply', '--time', str(mon_2330),
                ], env=self.ucode_env(), capture_output=True, text=True, timeout=15)
                self.assertEqual(r_pause.returncode, 0, r_pause.stdout + r_pause.stderr)

                # Now `schedules` honestly reports paused: True
                listed = self.call_rpc(exe, rpcd, 'schedules')
                self.assertTrue(listed['schedules'][0]['paused'])

                # Disabling the schedule while paused immediately resumes kids_2g
                disabled = self.call_rpc(exe, rpcd, 'set_schedule', {
                    'ssid': 'Kids', 'enabled': False, 'days': [0, 1, 2, 3, 4, 5, 6],
                    'pause_start': '23:00', 'pause_end': '07:00',
                })
                self.assertTrue(disabled['ok'], disabled)
                self.assertTrue(disabled['resumed'])
                self.assertFalse(disabled['schedule']['paused'])
                self.assertNotIn("option disabled '1'", self.wireless_cfg.read_text())
                self.assertNotIn('paused_ifaces', self.wifi_cfg.read_text())
                self.assertNotIn('# easywrt-wifi-schedule', self.crontab.read_text())

                # Enabling during the window pauses immediately, without waiting for cron.
                active = self.call_rpc(exe, rpcd, 'set_schedule', {
                    'ssid': 'Kids', 'enabled': True, 'days': [0, 1, 2, 3, 4, 5, 6],
                    'pause_start': '23:00', 'pause_end': '07:00',
                }, extra_env={'WIFI_TEST_TIME': str(mon_2330)})
                self.assertTrue(active['schedule']['paused'])
                self.assertFalse(active['resumed'])
                self.assertIn("option disabled '1'", self.wireless_cfg.read_text())

                deleted = self.call_rpc(exe, rpcd, 'delete_schedule', {'ssid': 'Kids'})
                self.assertTrue(deleted['ok'], deleted)
                self.assertTrue(deleted['deleted'])
                self.assertTrue(deleted['resumed'])
                self.assertNotIn("option disabled '1'", self.wireless_cfg.read_text())
                self.assertNotIn('paused_ifaces', self.wifi_cfg.read_text())
                self.assertNotIn('# easywrt-wifi-schedule', self.crontab.read_text())

    def test_cli_errors_flags_and_noisy_cron_init(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                self.wifi_reload_log.unlink(missing_ok=True)
                self.cron_log.unlink(missing_ok=True)
                self.wifi_cfg.write_text(
                    "config schedule 'kids'\n"
                    "\toption ssid 'Kids'\n"
                    "\toption enabled '1'\n"
                    "\toption days '1'\n"
                    "\toption pause_start '23:00'\n"
                    "\toption pause_end '07:00'\n"
                )
                self.wireless_cfg.write_text(
                    "config wifi-iface 'kids_2g'\n"
                    "\toption device 'radio0'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'Kids'\n"
                )
                cli_uc, cli_wrapper = self.make_cli(exe)
                rpcd = self.make_rpcd(exe, cli_wrapper)

                # 1. --no-cron-init at end of argv works and skips cron init
                r_no_cron = subprocess.run([
                    str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                    '--', str(cli_uc), 'sync', '--crontab', str(self.crontab),
                    '--install', self.install_cmd, '--lockdir', str(self.lockdir),
                    '--no-cron-init',
                ], env=self.ucode_env(), capture_output=True, text=True, timeout=15)
                self.assertEqual(r_no_cron.returncode, 0, r_no_cron.stderr)
                self.assertTrue(json.loads(r_no_cron.stdout)['ok'])
                self.assertFalse(self.cron_log.exists())

                # 2. Noisy /etc/init.d/cron stdout must NOT corrupt sync JSON
                self.write_script(self.fake_cron, 'echo "noisy cron banner"; echo "warn" >&2; exit 0')
                r_noisy = subprocess.run([
                    str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                    '--', str(cli_uc), 'sync', '--crontab', str(self.crontab),
                    '--install', self.install_cmd, '--lockdir', str(self.lockdir),
                ], env=self.ucode_env(), capture_output=True, text=True, timeout=15)
                self.assertEqual(r_noisy.returncode, 0, r_noisy.stderr)
                self.assertTrue(json.loads(r_noisy.stdout)['ok'])
                self.set_cron_state(running=True)

                # 3. Failing crontab_update exits 1 with ok: false and error string
                self.crontab.unlink(missing_ok=True)
                r_bad_cron = subprocess.run([
                    str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                    '--', str(cli_uc), 'sync', '--crontab', str(self.crontab),
                    '--install', 'exit 1', '--lockdir', str(self.lockdir),
                ], env=self.ucode_env(), capture_output=True, text=True, timeout=15)
                self.assertEqual(r_bad_cron.returncode, 1)
                bad_cron_doc = json.loads(r_bad_cron.stdout)
                self.assertFalse(bad_cron_doc['ok'])
                self.assertIn('crontab', bad_cron_doc.get('error', ''))

                # A failed ownership commit must not leave an untracked disabled AP.
                fail_state = subprocess.run([
                    str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                    '--', str(cli_uc), 'apply', '--time', '1704151800',
                ], env={**self.ucode_env(), 'WIFI_UCI_FAIL_COMMIT': 'easywrt-wifi'}, capture_output=True, text=True)
                self.assertEqual(fail_state.returncode, 1, fail_state.stderr)
                self.assertNotIn("option disabled '1'", self.wireless_cfg.read_text())

                # 4. Failing wireless commit exits 1 and skips wifi reload
                env_fail_commit = {**self.ucode_env(), 'WIFI_UCI_FAIL_COMMIT': 'wireless'}
                r_bad_commit = subprocess.run([
                    str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                    '--', str(cli_uc), 'apply', '--time', '1704151800',
                ], env=env_fail_commit, capture_output=True, text=True, timeout=15)
                self.assertEqual(r_bad_commit.returncode, 1)
                self.assertFalse(json.loads(r_bad_commit.stdout)['ok'])
                self.assertFalse(self.wifi_reload_log.exists())

                # 5. Failing /sbin/wifi reload exits 1 and reports reloaded: false (and rpcd surfaces it)
                self.write_script(self.fake_wifi, 'exit 1')
                r_bad_reload = subprocess.run([str(cli_wrapper), 'apply'],
                    env={**self.ucode_env(), 'WIFI_TEST_TIME': '1704151800'}, capture_output=True, text=True, timeout=15)
                self.assertEqual(r_bad_reload.returncode, 1)
                bad_reload_doc = json.loads(r_bad_reload.stdout)
                self.assertFalse(bad_reload_doc['ok'])
                self.assertFalse(bad_reload_doc['reloaded'])
                self.assertEqual(bad_reload_doc['error'], 'wireless reload failed')

                # Because wireless+state committed before reload failed, delete_schedule tries to resume and surfaces reload failure
                del_fail = self.call_rpc(exe, rpcd, 'delete_schedule', {'ssid': 'Kids'})
                self.assertFalse(del_fail['ok'])
                self.assertEqual(del_fail['error'], 'wireless reload failed')
                self.assertIn("option reload_pending '1'", self.wifi_cfg.read_text())
                retry = self.call_rpc(exe, rpcd, 'delete_schedule', {'ssid': 'Kids'})
                self.assertEqual(retry['error'], 'wireless reload failed')
                self.assertIn('* * * * * /usr/sbin/easywrt-wifi-schedule apply', self.crontab.read_text())
                self.write_script(self.fake_wifi, 'exit 0')
                subprocess.run([str(cli_wrapper), 'apply'], env=self.ucode_env(), check=True, capture_output=True)
                self.assertNotIn('reload_pending', self.wifi_cfg.read_text())
                self.assertNotIn('# easywrt-wifi-schedule', self.crontab.read_text())

    def test_wifi_hook_cleans_crontab_without_touching_wireless(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'root'
            log = Path(tmp) / 'log'
            for d in ('etc/config', 'etc/crontabs', 'etc/init.d', 'tmp/luci-modulecache'):
                (root / d).mkdir(parents=True)
            log.mkdir()

            wireless = root / 'etc/config/wireless'
            wireless_orig = "config wifi-device 'radio0'\n\toption channel '36'\n"
            wireless.write_text(wireless_orig)

            crontab = root / 'etc/crontabs/root'
            crontab.write_text(
                '10 3 * * * /usr/sbin/cortex-speedtest start # cortex-speedtest\n'
                '0 23 * * 1,2,3,4,5 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule\n'
                '0 7 * * 2,3,4,5,6 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule\n'
            )

            init = root / 'etc/init.d/easywrt-wifi-schedule'
            init.write_text('#!/bin/sh\necho "init $*" >> "$TEST_LOG/init.log"\n')
            init.chmod(0o755)
            rpcd = root / 'etc/init.d/rpcd'
            rpcd.write_text('#!/bin/sh\necho "rpcd $*" >> "$TEST_LOG/rpcd.log"\n')
            rpcd.chmod(0o755)

            env = {
                **os.environ,
                'EASYWRT_ROOT': str(root),
                'EASYWRT_PILOT_ACTION': 'remove',
                'EASYWRT_PILOT_LIB': str(ROOT / 'packaging/pilot/hook-lib.sh'),
                'TEST_LOG': str(log),
            }
            env.pop('IPKG_INSTROOT', None)
            env.pop('EASYWRT_RPCD_DEFER', None)
            r = subprocess.run(['/bin/sh', str(HOOK)], env=env, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(wireless.read_text(), wireless_orig)
            self.assertNotIn('# easywrt-wifi-schedule', crontab.read_text())
            self.assertIn('# cortex-speedtest', crontab.read_text())
            self.assertIn('init stop', (log / 'init.log').read_text())
            self.assertIn('init disable', (log / 'init.log').read_text())
            self.assertIn('rpcd reload', (log / 'rpcd.log').read_text())


    def test_sunday_localtime_wday_7_and_weekend_overnight_wraps(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                res = self.run_ucode(exe, r"""
import * as ws from 'cortex.wifischedule';
const sun_day = { enabled: true, ssid: 'SunDay', days: [0], pause_start: '09:00', pause_end: '17:00' };
const sat_ov  = { enabled: true, ssid: 'SatOv',  days: [6], pause_start: '23:00', pause_end: '07:00' };
const sun_ov  = { enabled: true, ssid: 'SunOv',  days: [0], pause_start: '23:00', pause_end: '07:00' };
// 2024-01-07 10:00:00 UTC is Sunday (ucode localtime() reports wday: 7)
const sun_1000 = localtime(1704621600);
print(sprintf('%J', {
	sun_wday: sun_1000.wday,
	sun_before: ws.is_paused(sun_day, localtime(1704617940)),  // Sun 08:59 UTC
	sun_start: ws.is_paused(sun_day, localtime(1704618000)),   // Sun 09:00 UTC
	sun_1000: ws.is_paused(sun_day, sun_1000),                 // Sun 10:00 UTC
	sun_end: ws.is_paused(sun_day, localtime(1704646800)),     // Sun 17:00 UTC

	sat_ov_sat_2330: ws.is_paused(sat_ov, localtime(1704583800)), // Sat 23:30 UTC
	sat_ov_sun_0000: ws.is_paused(sat_ov, localtime(1704585600)), // Sun 00:00 UTC (wday 7)
	sat_ov_sun_0659: ws.is_paused(sat_ov, localtime(1704610740)), // Sun 06:59 UTC (wday 7)
	sat_ov_sun_0700: ws.is_paused(sat_ov, localtime(1704610800)), // Sun 07:00 UTC (wday 7)

	sun_ov_sun_2259: ws.is_paused(sun_ov, localtime(1704668340)), // Sun 22:59 UTC (wday 7)
	sun_ov_sun_2300: ws.is_paused(sun_ov, localtime(1704668400)), // Sun 23:00 UTC (wday 7)
	sun_ov_mon_0100: ws.is_paused(sun_ov, localtime(1704675600)), // Mon 01:00 UTC (wday 1)
	sun_ov_mon_0700: ws.is_paused(sun_ov, localtime(1704697200)), // Mon 07:00 UTC (wday 1)

	bad_wday_8: ws.is_paused(sun_day, { wday: 8, hour: 10, min: 0 }),
	bad_wday_neg: ws.is_paused(sun_day, { wday: -1, hour: 10, min: 0 }),
	bad_wday_str: ws.is_paused(sun_day, { wday: '7', hour: 10, min: 0 })
}));
""")
                self.assertEqual(res['sun_wday'], 7)
                self.assertFalse(res['sun_before'])
                self.assertTrue(res['sun_start'])
                self.assertTrue(res['sun_1000'])
                self.assertFalse(res['sun_end'])
                self.assertTrue(res['sat_ov_sat_2330'])
                self.assertTrue(res['sat_ov_sun_0000'])
                self.assertTrue(res['sat_ov_sun_0659'])
                self.assertFalse(res['sat_ov_sun_0700'])
                self.assertFalse(res['sun_ov_sun_2259'])
                self.assertTrue(res['sun_ov_sun_2300'])
                self.assertTrue(res['sun_ov_mon_0100'])
                self.assertFalse(res['sun_ov_mon_0700'])
                self.assertFalse(res['bad_wday_8'])
                self.assertFalse(res['bad_wday_neg'])
                self.assertFalse(res['bad_wday_str'])

                # End-to-end CLI apply at Sunday 10:00 UTC (1704621600) must pause Sunday schedule
                self.wifi_reload_log.unlink(missing_ok=True)
                self.wifi_cfg.write_text(
                    "config schedule 'sun'\n"
                    "\toption ssid 'SundayNet'\n"
                    "\toption enabled '1'\n"
                    "\toption days '0'\n"
                    "\toption pause_start '09:00'\n"
                    "\toption pause_end '17:00'\n"
                )
                self.wireless_cfg.write_text(
                    "config wifi-iface 'sun_ap'\n"
                    "\toption device 'radio0'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'SundayNet'\n"
                )
                cli_uc, _ = self.make_cli(exe)
                r = subprocess.run([
                    str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                    '--', str(cli_uc), 'apply', '--time', '1704621600',
                ], env=self.ucode_env(), capture_output=True, text=True, timeout=15)
                self.assertEqual((r.returncode, r.stderr), (0, ''), r.stdout)
                doc = json.loads(r.stdout)
                self.assertTrue(doc['ok'])
                self.assertEqual(doc['changed'], 1)
                self.assertIn("option disabled '1'", self.wireless_cfg.read_text())
                self.assertIn("option paused_ifaces 'sun_ap'", self.wifi_cfg.read_text())

    def test_boot_reconciles_missed_resume_and_skips_unset_clock(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                self.wifi_reload_log.unlink(missing_ok=True)
                self.crontab.unlink(missing_ok=True)
                # Friday-only overnight pause (Fri 23:00 -> Sat 07:00)
                self.wifi_cfg.write_text(
                    "config schedule 'fri'\n"
                    "\toption ssid 'Kids'\n"
                    "\toption enabled '1'\n"
                    "\toption days '5'\n"
                    "\toption pause_start '23:00'\n"
                    "\toption pause_end '07:00'\n"
                )
                self.wireless_cfg.write_text(
                    "config wifi-iface 'kids_2g'\n"
                    "\toption device 'radio0'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'Kids'\n"
                )
                cli_uc, _ = self.make_cli(exe)

                for staged in ('wireless', 'easywrt-wifi'):
                    r = subprocess.run([
                        str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                        '--', str(cli_uc), 'apply', '--time', '1704497400',
                    ], env={**self.ucode_env(), 'WIFI_UCI_STAGED': staged}, capture_output=True, text=True, timeout=15)
                    self.assertEqual(r.returncode, 1, r.stderr)
                    self.assertIn('pending', json.loads(r.stdout)['error'])
                    self.assertNotIn('disabled', self.wireless_cfg.read_text())
                    self.assertFalse(self.wifi_reload_log.exists())

                # Pause on Friday 2024-01-05 23:30 UTC (1704497400)
                r_pause = subprocess.run([
                    str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                    '--', str(cli_uc), 'apply', '--time', '1704497400',
                ], env=self.ucode_env(), capture_output=True, text=True, timeout=15)
                self.assertEqual(r_pause.returncode, 0, r_pause.stdout + r_pause.stderr)
                self.assertIn("option disabled '1'", self.wireless_cfg.read_text())
                self.assertIn("option paused_ifaces 'kids_2g'", self.wifi_cfg.read_text())
                self.assertEqual(len(self.wifi_reload_log.read_text().splitlines()), 1)

                # 1. CLI apply with unset 1970 clock (epoch 300) must NOT make false changes
                r_1970 = subprocess.run([
                    str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                    '--', str(cli_uc), 'apply', '--time', '300',
                ], env=self.ucode_env(), capture_output=True, text=True, timeout=15)
                self.assertEqual((r_1970.returncode, r_1970.stderr), (0, ''), r_1970.stdout)
                self.assertEqual(json.loads(r_1970.stdout), {
                    'ok': True, 'skipped': 'clock_unset', 'changed': 0, 'reloaded': False, 'changes': [],
                })
                self.assertIn("option disabled '1'", self.wireless_cfg.read_text())
                self.assertIn("option paused_ifaces 'kids_2g'", self.wifi_cfg.read_text())
                self.assertEqual(len(self.wifi_reload_log.read_text().splitlines()), 1)

                unchanged = subprocess.run([
                    str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                    '--', str(cli_uc), 'apply', '--resume-only', '--time', '300',
                ], env=self.ucode_env(), capture_output=True, text=True, check=True)
                self.assertEqual(json.loads(unchanged.stdout)['changed'], 0)
                self.assertIn("option disabled '1'", self.wireless_cfg.read_text())

                # Build a wrapper for init.d that passes --time <BOOT_TEST_TIME> on apply and crontab opts on sync
                boot_sched = self.base / f'boot-sched-{exe.parent.name}.sh'
                sched_log = self.base / f'boot-sched-{exe.parent.name}.log'
                sched_log.unlink(missing_ok=True)
                self.write_script(
                    boot_sched,
                    f'echo "$1" >> "{sched_log}"\n'
                    f'if [ "$1" = "sync" ]; then\n'
                    f'  exec {shlex.quote(str(exe))} -L {shlex.quote(str(exe.parent / "*.so"))} '
                    f'-L {shlex.quote(str(self.modules / "*.uc"))} -- {shlex.quote(str(cli_uc))} '
                    f'sync --crontab {shlex.quote(str(self.crontab))} '
                    f'--install {shlex.quote(self.install_cmd)} '
                    f'--lockdir {shlex.quote(str(self.lockdir))}\n'
                    f'fi\n'
                    f'exec {shlex.quote(str(exe))} -L {shlex.quote(str(exe.parent / "*.so"))} '
                    f'-L {shlex.quote(str(self.modules / "*.uc"))} -- {shlex.quote(str(cli_uc))} '
                    f'apply --time "$BOOT_TEST_TIME"\n'
                )

                # Helper to invoke init.d start_service / reload_service with a controlled `date +%s`
                fake_bin = self.base / f'fake-bin-{exe.parent.name}'
                fake_bin.mkdir(exist_ok=True)
                fake_date = fake_bin / 'date'

                def run_init(func_name, epoch_val, fake_date=fake_date, fake_bin=fake_bin, boot_sched=boot_sched):
                    self.write_script(fake_date, f'echo {epoch_val}')
                    env = {
                        **self.ucode_env(),
                        'PATH': f'{fake_bin}:{os.environ["PATH"]}',
                        'EASYWRT_WIFI_SCHEDULE': str(boot_sched),
                        'BOOT_TEST_TIME': str(epoch_val),
                    }
                    # Source init.d functions (skipping #!/bin/sh /etc/rc.common shebang)
                    script = INIT.read_text().split('\n', 1)[1] + r'''
procd_open_instance() { :; }
procd_set_param() { shift; printf '%s\0' "$@" > "$EASYWRT_WIFI_SCHEDULE.args"; }
procd_close_instance() { :; }
''' + f'\n{func_name}\n'
                    r = subprocess.run(['/bin/sh', '-c', script], env=env, capture_output=True, text=True, timeout=15)
                    self.assertEqual(r.returncode, 0, r.stderr)

                # A valid clock alone is not enough to start a pause without a resume job.
                self.write_script(self.fake_cron, 'exit 1')
                run_init('start_service', 1704497400)
                self.assertEqual(sched_log.read_text().splitlines(), ['sync'])
                self.assertTrue(Path(str(boot_sched) + '.args').exists())
                self.set_cron_state(running=True)
                sched_log.unlink()

                # 2. Boot with unset 1970 clock -> sync runs, apply is skipped, wireless stays unchanged
                run_init('start_service', 300)
                self.assertEqual(sched_log.read_text().splitlines(), ['sync'])
                self.assertIn('# easywrt-wifi-schedule', self.crontab.read_text())
                self.assertIn("option disabled '1'", self.wireless_cfg.read_text())
                self.assertIn("option paused_ifaces 'kids_2g'", self.wifi_cfg.read_text())
                self.assertEqual(len(self.wifi_reload_log.read_text().splitlines()), 1)

                # 3. reload_service only runs sync, not apply
                sched_log.unlink()
                run_init('reload_service', 1704524700)
                self.assertEqual(sched_log.read_text().splitlines(), ['sync'])
                self.assertIn("option disabled '1'", self.wireless_cfg.read_text())

                # The deferred procd command runs once time is valid, without another reboot.
                cmd = Path(str(boot_sched) + '.args').read_text().split('\0')[:-1]
                self.assertEqual(cmd[:2], ['/bin/sh', '-c'])
                subprocess.run(cmd, check=True, timeout=10,
                               env={**self.ucode_env(), 'PATH': f'{fake_bin}:{os.environ["PATH"]}',
                                    'BOOT_TEST_TIME': '1704524700'}, capture_output=True)
                self.assertEqual(sched_log.read_text().splitlines(), ['sync', 'sync', 'apply'])
                self.assertNotIn("option disabled '1'", self.wireless_cfg.read_text())

                # 4. Boot with valid time after missed Sat 07:00 resume (Sat 2024-01-06 07:05 UTC = 1704524700)
                sched_log.unlink()
                run_init('start_service', 1704524700)
                self.assertEqual(sched_log.read_text().splitlines(), ['sync', 'apply'])
                self.assertNotIn("option disabled '1'", self.wireless_cfg.read_text())
                self.assertNotIn('paused_ifaces', self.wifi_cfg.read_text())
                self.assertEqual(len(self.wifi_reload_log.read_text().splitlines()), 2)

    def test_delete_schedule_retry_after_sync_or_resume_failure_completes_cleanup(self):
        for exe in BUILDS:
            with self.subTest(ucode=str(exe)):
                self.wifi_reload_log.unlink(missing_ok=True)
                self.wifi_cfg.write_text(CONFIG.read_text())
                self.crontab.unlink(missing_ok=True)
                self.set_cron_state(running=True)
                self.wireless_cfg.write_text(
                    "config wifi-iface 'kids_2g'\n"
                    "\toption device 'radio0'\n"
                    "\toption mode 'ap'\n"
                    "\toption ssid 'Kids'\n"
                )
                cli_uc, cli_wrapper = self.make_cli(exe)
                rpcd = self.make_rpcd(exe, cli_wrapper)
                mon_2330 = 1704151800

                def setup_paused(exe=exe, rpcd=rpcd, cli_uc=cli_uc, mon_2330=mon_2330):
                    r = self.call_rpc(exe, rpcd, 'set_schedule', {
                        'ssid': 'Kids', 'enabled': True, 'days': [1],
                        'pause_start': '23:00', 'pause_end': '07:00',
                    })
                    self.assertTrue(r['ok'], r)
                    subprocess.run([
                        str(exe), '-L', str(exe.parent / '*.so'), '-L', str(self.modules / '*.uc'),
                        '--', str(cli_uc), 'apply', '--time', str(mon_2330),
                    ], env=self.ucode_env(), check=True, capture_output=True, text=True, timeout=15)
                    self.assertIn("option disabled '1'", self.wireless_cfg.read_text())
                    self.assertIn("option paused_ifaces 'kids_2g'", self.wifi_cfg.read_text())
                    self.assertIn('# easywrt-wifi-schedule', self.crontab.read_text())

                # A failed sync must not prevent an immediate resume.
                setup_paused()
                removing = Path(str(self.schedule_lock) + '.removing')
                removing.touch()
                busy = self.call_rpc(exe, rpcd, 'delete_schedule', {'ssid': 'Kids'})
                self.assertIn('busy', busy['error'])
                self.assertIn("option ssid 'Kids'", self.wifi_cfg.read_text())
                removing.unlink()
                saved_wrapper = cli_wrapper.read_text()
                self.write_script(
                    cli_wrapper,
                    'if [ "$1" = "sync" ]; then echo \'{"ok":false,"error":"crontab busy"}\'; exit 1; fi\n'
                    + saved_wrapper.split('\n', 1)[1]
                )
                fail1 = self.call_rpc(exe, rpcd, 'delete_schedule', {'ssid': 'Kids'})
                self.assertFalse(fail1['ok'])
                self.assertEqual(fail1['error'], 'crontab busy')
                self.assertNotIn("option ssid 'Kids'", self.wifi_cfg.read_text())
                self.assertNotIn("option disabled '1'", self.wireless_cfg.read_text())

                # Retrying the delete must not reload the already resumed AP.
                cli_wrapper.write_text(saved_wrapper)
                cli_wrapper.chmod(0o755)
                retry1 = self.call_rpc(exe, rpcd, 'delete_schedule', {'ssid': 'Kids'})
                self.assertTrue(retry1['ok'], retry1)
                self.assertFalse(retry1['deleted'])
                self.assertFalse(retry1['resumed'])
                self.assertNotIn('# easywrt-wifi-schedule', self.crontab.read_text())
                self.assertNotIn("option disabled '1'", self.wireless_cfg.read_text())
                self.assertNotIn('paused_ifaces', self.wifi_cfg.read_text())

                # A staged edit between the RPC and helper must leave an automatic retry.
                setup_paused()
                self.write_script(cli_wrapper, 'if [ "$1" = apply ]; then export WIFI_UCI_STAGED=wireless; fi\n'
                                  + saved_wrapper.split('\n', 1)[1])
                blocked = self.call_rpc(exe, rpcd, 'delete_schedule', {'ssid': 'Kids'})
                self.assertIn('pending', blocked['error'])
                self.assertIn('* * * * * /usr/sbin/easywrt-wifi-schedule apply', self.crontab.read_text())
                cli_wrapper.write_text(saved_wrapper)
                subprocess.run([str(cli_wrapper), 'apply'], env=self.ucode_env(), check=True, capture_output=True)
                self.assertNotIn("option disabled '1'", self.wireless_cfg.read_text())
                self.assertNotIn('# easywrt-wifi-schedule', self.crontab.read_text())

                # A failed wireless commit also keeps the retry until the next resume.
                setup_paused()
                fail2 = self.call_rpc(
                    exe, rpcd, 'delete_schedule', {'ssid': 'Kids'},
                    extra_env={'WIFI_UCI_FAIL_COMMIT': 'wireless'},
                )
                self.assertFalse(fail2['ok'])
                self.assertEqual(fail2['error'], 'could not commit wireless configuration')
                self.assertNotIn("option ssid 'Kids'", self.wifi_cfg.read_text())
                self.assertIn('* * * * * /usr/sbin/easywrt-wifi-schedule apply', self.crontab.read_text())
                self.assertIn("option disabled '1'", self.wireless_cfg.read_text())
                self.assertIn("option paused_ifaces 'kids_2g'", self.wifi_cfg.read_text())

                # Retry completes resume and re-enables SSID
                retry2 = self.call_rpc(exe, rpcd, 'delete_schedule', {'ssid': 'Kids'})
                self.assertTrue(retry2['ok'], retry2)
                self.assertFalse(retry2['deleted'])
                self.assertTrue(retry2['resumed'])
                self.assertNotIn("option disabled '1'", self.wireless_cfg.read_text())
                self.assertNotIn('paused_ifaces', self.wifi_cfg.read_text())

    def test_wifi_hook_blocks_removal_while_paused_and_allows_when_clear(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'root'
            log = Path(tmp) / 'log'
            for d in ('etc/config', 'etc/crontabs', 'etc/init.d', 'tmp/luci-modulecache'):
                (root / d).mkdir(parents=True)
            log.mkdir()

            wireless = root / 'etc/config/wireless'
            wireless_orig = (
                "config wifi-iface 'kids_2g'\n"
                "\toption device 'radio0'\n"
                "\toption mode 'ap'\n"
                "\toption ssid 'Kids'\n"
                "\toption disabled '1'\n"
            )
            wireless.write_text(wireless_orig)

            wifi_cfg = root / 'etc/config/easywrt-wifi'
            wifi_cfg.write_text(
                "config schedule 'kids'\n"
                "\toption ssid 'Kids'\n"
                "\toption enabled '1'\n"
                "\toption days '1 2 3 4 5'\n"
                "\toption pause_start '23:00'\n"
                "\toption pause_end '07:00'\n\n"
                "config state 'state'\n"
                "\toption paused_ifaces 'kids_2g'\n"
            )

            crontab = root / 'etc/crontabs/root'
            crontab_orig = (
                '10 3 * * * /usr/sbin/cortex-speedtest start # cortex-speedtest\n'
                '0 23 * * 1,2,3,4,5 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule\n'
                '0 7 * * 2,3,4,5,6 /usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1 # easywrt-wifi-schedule\n'
            )
            crontab.write_text(crontab_orig)

            init = root / 'etc/init.d/easywrt-wifi-schedule'
            init.write_text('#!/bin/sh\necho "init $*" >> "$TEST_LOG/init.log"\n')
            init.chmod(0o755)
            rpcd = root / 'etc/init.d/rpcd'
            rpcd.write_text('#!/bin/sh\necho "rpcd $*" >> "$TEST_LOG/rpcd.log"\n')
            rpcd.chmod(0o755)

            base_env = {
                **os.environ,
                'EASYWRT_ROOT': str(root),
                'EASYWRT_PILOT_LIB': str(ROOT / 'packaging/pilot/hook-lib.sh'),
                'TEST_LOG': str(log),
            }
            base_env.pop('IPKG_INSTROOT', None)
            base_env.pop('EASYWRT_RPCD_DEFER', None)

            # Removal and post-remove are BOTH blocked while paused_ifaces is populated
            for action in ('remove', 'post-remove'):
                env = {**base_env, 'EASYWRT_PILOT_ACTION': action}
                r = subprocess.run(['/bin/sh', str(HOOK)], env=env, capture_output=True, text=True)
                self.assertNotEqual(r.returncode, 0, f'{action} should be blocked while paused')
                self.assertIn('pause', r.stderr.lower())
                self.assertIn('schedule', r.stderr.lower())
                self.assertEqual(crontab.read_text(), crontab_orig)
                self.assertEqual(wireless.read_text(), wireless_orig)
                self.assertFalse((log / 'init.log').exists())
                self.assertFalse((log / 'rpcd.log').exists())

            wifi_cfg.write_text("config 'state' 'state'\n\toption 'paused_ifaces' 'kids_2g'\n")
            r = subprocess.run(['/bin/sh', str(HOOK), 'remove'], env=base_env, capture_output=True, text=True)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn('pause', r.stderr.lower())
            self.assertEqual(crontab.read_text(), crontab_orig)

            # Once paused_ifaces is empty, removal succeeds and strips only easywrt-wifi-schedule cron lines
            wifi_cfg.write_text(
                "config schedule 'kids'\n"
                "\toption ssid 'Kids'\n"
                "\toption enabled '0'\n"
                "\toption days '1 2 3 4 5'\n"
                "\toption pause_start '23:00'\n"
                "\toption pause_end '07:00'\n\n"
                "config state 'state'\n"
                "\toption paused_ifaces ''\n"
            )
            env = {**base_env, 'EASYWRT_PILOT_ACTION': 'remove'}
            r_ok = subprocess.run(['/bin/sh', str(HOOK)], env=env, capture_output=True, text=True)
            self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
            self.assertEqual(wireless.read_text(), wireless_orig)
            self.assertNotIn('# easywrt-wifi-schedule', crontab.read_text())
            self.assertIn('# cortex-speedtest', crontab.read_text())
            self.assertIn('init stop', (log / 'init.log').read_text())
            self.assertIn('init disable', (log / 'init.log').read_text())
            self.assertIn('rpcd reload', (log / 'rpcd.log').read_text())

if __name__ == '__main__':
    unittest.main()
