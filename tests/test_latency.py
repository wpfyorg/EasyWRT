"""Check the latency module boundary, helper behavior and backend safety."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
USR = OVERLAY / 'usr'
HELPER = USR / 'share/ucode/cortex/latency.uc'
RPCD = USR / 'share/rpcd/ucode/cortex-latency.uc'
CLI = USR / 'sbin/cortex-latency'
INIT = OVERLAY / 'etc/init.d/cortex-latency'
CONFIG = OVERLAY / 'etc/config/cortex-latency'
ACL = USR / 'share/rpcd/acl.d/cortex-latency.json'
BINS = [p for p in (ROOT / '.work').glob('ctest*/ucode') if p.is_file()]
UCODE = shutil.which('ucode')
if UCODE:
    BINS.append(Path(UCODE))

LATENCY_FILES = (
    'etc/config/cortex-latency',
    'etc/init.d/cortex-latency',
    'usr/sbin/cortex-latency',
    'usr/share/rpcd/acl.d/cortex-latency.json',
    'usr/share/rpcd/ucode/cortex-latency.uc',
    'usr/share/ucode/cortex/latency.uc',
    'www/luci-static/resources/cortex/latency.js',
)

FAKE_UCI = r'''
import * as fs from 'fs';

function cfgpath() { return getenv('LAT_UCI_FILE'); }
function logline(s) {
	const p = getenv('LAT_UCI_LOG');
	if (p) {
		const f = fs.open(p, 'a');
		if (f) { f.write(s + '\n'); f.close(); }
	}
}
function parse() {
	const text = fs.readfile(cfgpath());
	if (text == null) return null;
	const sections = [];
	let cur = null;
	for (let raw in split(text, '\n')) {
		const line = trim(raw);
		if (line == '' || substr(line, 0, 1) == '#') continue;
		let m = match(line, /^config[ \t]+([a-zA-Z0-9_]+)([ \t]+'([^']*)'|[ \t]+"([^"]*)")?/);
		if (m) { cur = { type: m[1], name: m[3] ?? m[4] ?? null, items: [] }; push(sections, cur); continue; }
		m = match(line, /^(option|list)[ \t]+([a-zA-Z0-9_]+)[ \t]+('([^']*)'|"([^"]*)"|([^ \t]+))/);
		if (m && cur) push(cur.items, { kind: m[1], key: m[2], val: m[4] ?? m[5] ?? m[6] ?? '' });
	}
	return sections;
}
function find(sections, name) { for (let s in sections) if (s.name == name) return s; return null; }
function write(sections) {
	let out = '';
	for (let s in sections) {
		out += 'config ' + s.type + " '" + s.name + "'\n";
		for (let it in s.items) out += '\t' + it.kind + ' ' + it.key + " '" + it.val + "'\n";
		out += '\n';
	}
	fs.writefile(cfgpath(), out);
}
function obj(s) { const out = { '.type': s.type, '.name': s.name }; for (let it in s.items) out[it.key] = it.val; return out; }
export function cursor() {
	return {
		get_all: function(conf, section) {
			const ss = parse(); if (ss == null) return null;
			const s = find(ss, section); if (!s) return null;
			const out = {}; for (let it in s.items) out[it.key] = it.val; return out;
		},
		foreach: function(conf, type, cb) {
			const ss = parse(); if (ss == null) return;
			for (let s in ss) if (s.type == type) cb(obj(s));
		},
		get: function(conf, section, option) {
			const ss = parse(); if (ss == null) return null;
			const s = find(ss, section); if (!s) return null;
			if (option == null) return s.type;
			for (let it in s.items) if (it.key == option) return it.val;
			return null;
		},
		set: function(conf, section, key, value) {
			let ss = parse(); if (ss == null) ss = [];
			let s = find(ss, section);
			logline('set ' + conf + ' ' + section + ' ' + key + ' ' + (value == null ? '' : value));
			if (value == null) {
				if (!s) { s = { type: key, name: section, items: [] }; push(ss, s); }
				else s.type = key;
				write(ss); return true;
			}
			if (!s) { s = { type: section, name: section, items: [] }; push(ss, s); }
			const kept = []; for (let it in s.items) if (it.key != key) push(kept, it);
			s.items = kept; push(s.items, { kind: 'option', key: key, val: '' + value });
			write(ss); return true;
		},
		delete: function(conf, section) {
			const ss = parse() ?? [];
			logline('delete ' + conf + ' ' + section);
			const kept = []; for (let s in ss) if (s.name != section) push(kept, s);
			write(kept); return true;
		},
		commit: function(conf) { logline('commit ' + conf); return true; }
	};
};
'''

INITIAL_CONFIG = """config settings 'settings'
	option enabled '0'
	option icon_max_age '5'
	option interval '120'

config target 'google'
	option name 'Google'
	option host 'google.com'
	option enabled '1'
	option method 'auto'

config target 'old'
	option name 'Old'
	option host 'old.example'
	option enabled '1'
	option method 'icmp'
"""


class LatencyBoundaryTest(unittest.TestCase):
    def read(self, rel):
        return (OVERLAY / rel).read_text()

    def test_module_files_config_and_acl(self):
        for rel in LATENCY_FILES:
            self.assertTrue((OVERLAY / rel).is_file(), rel)
        config = CONFIG.read_text()
        self.assertIn("option enabled '0'", config)
        for name, host in (('Google', 'google.com'), ('Microsoft', 'microsoft.com'), ('Cloudflare', 'cloudflare.com')):
            self.assertIn(f"option name '{name}'", config)
            self.assertIn(f"option host '{host}'", config)

        acl = json.loads(ACL.read_text())
        self.assertEqual(list(acl), ['cortex-latency'])
        self.assertEqual(acl['cortex-latency']['read'], {'ubus': {'cortex.latency': ['status', 'history', 'icons']}})
        self.assertEqual(acl['cortex-latency']['write'], {'ubus': {'cortex.latency': ['set_targets', 'refresh_icon']}})
        self.assertNotIn('wireless', json.dumps(acl))
        self.assertNotIn('file', json.dumps(acl))

    def test_service_and_backend_touch_only_latency(self):
        init = INIT.read_text()
        self.assertIn('cortex-latency.settings.enabled', init)
        self.assertIn('--no-icons 1', init)
        self.assertNotIn('uci set', init)
        self.assertNotIn('uci commit', init)
        self.assertNotIn('wireless', init)
        self.assertNotIn('network', init)

        rpcd = RPCD.read_text()
        self.assertIn("const CONF = 'cortex-latency';", rpcd)
        self.assertNotIn("'wireless'", rpcd)
        self.assertNotIn("'network'", rpcd)
        self.assertNotIn('easywrt.', rpcd)
        self.assertIn('background(\'/etc/init.d/cortex-latency restart\')', rpcd)

        cli = CLI.read_text()
        self.assertIn('--no-icons', cli)  # option name accepted by the daemon
        self.assertIn('lat.fetch_icon', cli)
        self.assertNotIn('easywrt.', cli)

    def test_widget_helper_has_no_cloud_or_direct_browser_fetches(self):
        js = self.read('www/luci-static/resources/cortex/latency.js')
        self.assertNotRegex(js, r'\b(fetch|XMLHttpRequest|sendBeacon)\s*\(')
        self.assertNotIn('easywrt.', js)
        self.assertNotIn('easywrt.cloud', js)
        self.assertNotIn('cortex.cloud', js)
        self.assertNotRegex(js, r"(?m)^'require (cortex\.speedtest|view\.cortex\.set\.internet|view\.cortex\.dashboard)", )
        # Only core helpers are imported at the top level.
        for name in ('data', 'chart', 'recognition'):
            self.assertIn(f"'require cortex.{name} as {name}'", js)


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so and socket.so')
class LatencyBackendTest(unittest.TestCase):
    def bin_with_socket(self):
        for b in BINS:
            if (b.parent / 'fs.so').is_file() and (b.parent / 'socket.so').is_file():
                return b
        self.skipTest('requires local ucode with fs.so and socket.so')

    def run_helper(self, script):
        b = self.bin_with_socket()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'check.uc'
            path.write_text(script)
            return subprocess.check_output([
                str(b), '-L', str(b.parent / '*.so'),
                '-L', str(USR / 'share/ucode/*.uc'), str(path),
            ], text=True, timeout=10)

    def test_helpers_validate_and_read_missing_history(self):
        out = self.run_helper(r'''
import * as fs from 'fs';
import * as lat from 'cortex.latency';
assert(lat.valid_host('Example.COM.') == 'example.com');
assert(lat.valid_host('192.168.1.1') == '192.168.1.1');
assert(lat.valid_host('127.0.0.1;rm') == null);
assert(lat.valid_host('http://example.com') == null);
assert(lat.valid_host('example.com:443') == null);
assert(lat.valid_host('999.1.1.1') == null);
assert(lat.valid_id('settings') == 'settings');
assert(lat.valid_id('Bad-ID') == null);
assert(lat.check_interval('60') == 60 && lat.check_interval('15') == null);
assert(lat.interval_of('bad') == lat.DEFAULT_INTERVAL);
assert(lat.count_of('99') == lat.COUNT.max && lat.count_of('0') == lat.COUNT.def);
assert(lat.icon_max_age_of('-1') == lat.ICON_MAX_AGE.min);
const v = lat.check_targets([
	{ name: 'Example', host: 'example.com', enabled: false, method: 'tcp' },
	{ name: 'Bad', host: 'not a host' }
]);
assert(v.error == 'host' && v.index == 1);
const good = lat.check_targets([{ id: 'settings', name: 'Example', host: 'example.com', enabled: false }]);
assert(good.targets[0].id == 'example' && good.targets[0].enabled == false);
assert(lat.parse_line('1700000000 12.3 10.0 15.0 1.2 3 1 i').avg == 12.3);
assert(lat.parse_line('1700000000 12.3 x 15.0 1.2 3 1 i') == null);
assert(lat.parse_line('1700000000 12.3 10.0 15.0 1.2 3 1 z') == null);
assert(length(lat.hist_read('/nonexistent/latency/history', 'example.com', null)) == 0);
assert(lat.stats([]).samples == 0 && length(lat.series([], 0)) == 0);
assert(lat.safe_url('https://example.com/icon.png', false) == 'https://example.com/icon.png');
assert(lat.safe_url('http://example.com/icon.png', false) == null);
assert(lat.safe_url('http://example.com/icon.png', true) == 'http://example.com/icon.png');
assert(lat.safe_url('https://127.0.0.1/icon.png', false) == null);
assert(lat.safe_url('https://localhost/icon.png', false) == null);
print('ok');
''')
        self.assertIn('ok', out)

    def test_cli_absent_or_disabled_config_exits_without_probing(self):
        b = self.bin_with_socket()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            missing = root / 'missing.json'
            run = root / 'run'
            res = subprocess.run([
                str(b), '-L', str(b.parent / '*.so'), '-L', str(USR / 'share/ucode/*.uc'),
                str(CLI), 'once', '--config', str(missing), '--run', str(run),
            ], capture_output=True, text=True, timeout=10)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(json.loads(res.stdout), [])

            cfg = root / 'config.json'
            cfg.write_text(json.dumps({
                'settings': {'enabled': '0', 'interval': 60},
                'targets': [{'id': 'example', 'name': 'Example', 'host': 'example.com', 'enabled': True, 'method': 'auto'}],
            }))
            res = subprocess.run([
                str(b), '-L', str(b.parent / '*.so'), '-L', str(USR / 'share/ucode/*.uc'),
                str(CLI), 'daemon', '--config', str(cfg), '--run', str(run),
                '--icons', str(root / 'icons'), '--cycles', '1', '--no-icons', '1',
            ], capture_output=True, text=True, timeout=10)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertFalse((run / 'status.json').exists())

            cfg.write_text(json.dumps({
                'settings': {'interval': 60},
                'targets': [{'id': 'example', 'name': 'Example', 'host': 'example.com', 'enabled': True, 'method': 'auto'}],
            }))
            res = subprocess.run([
                str(b), '-L', str(b.parent / '*.so'), '-L', str(USR / 'share/ucode/*.uc'),
                str(CLI), 'daemon', '--config', str(cfg), '--run', str(run),
                '--icons', str(root / 'icons'), '--cycles', '1', '--no-icons', '1',
            ], capture_output=True, text=True, timeout=10)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertFalse((run / 'status.json').exists())

    def rpcd_script(self, root, source):
        return root / 'rpcd.uc'

    def call_rpcd(self, root, b, source, method, args='{}'):
        script = root / 'rpcd-run.uc'
        script.write_text(source + "\nconst obj = { 'cortex.latency': methods };\nprint(sprintf('%J', methods[ARGV[0]].call({ args: json(ARGV[1] ?? '{}') })));\n")
        env = os.environ.copy()
        env['LAT_UCI_FILE'] = str(root / 'config')
        env['LAT_UCI_LOG'] = str(root / 'uci.log')
        out = subprocess.check_output([
            str(b), '-L', str(root / '*.uc'), '-L', str(b.parent / '*.so'),
            '-L', str(USR / 'share/ucode/*.uc'), str(script), method, args,
        ], env=env, text=True, timeout=10)
        return json.loads(out)

    def rpcd_fixture(self, tmp):
        root = Path(tmp)
        b = self.bin_with_socket()
        (root / 'uci.uc').write_text(FAKE_UCI)
        (root / 'config').write_text(INITIAL_CONFIG)
        (root / 'cortex').mkdir()
        common = (USR / 'share/ucode/cortex/common.uc').read_text()
        common = common.replace('st.uid == 0', f'st.uid == {os.getuid()}').replace('st.uid != 0', f'st.uid != {os.getuid()}')
        (root / 'cortex/common.uc').write_text(common)
        run = root / 'run'
        icons = root / 'icons'
        binpath = root / 'cortex-latency'
        binpath.write_text('#!/bin/sh\nexit 0\n')
        binpath.chmod(0o755)
        source = RPCD.read_text()
        source = source.replace("const RUN = lat.RUN_DIR;", f"const RUN = '{run}';")
        source = source.replace("const ICONS = lat.ICON_DIR;", f"const ICONS = '{icons}';")
        source = source.replace("const BIN = '/usr/sbin/cortex-latency';", f"const BIN = '{binpath}';")
        source = source.replace('st.uid == 0', f'st.uid == {os.getuid()}').replace('st.uid != 0', f'st.uid != {os.getuid()}')
        source = source.replace(
            "function background(cmd) {\n\tsystem(`(${cmd}) >/dev/null 2>&1 </dev/null &`);\n}",
            "function background(cmd) {}")
        source = source.replace("return { 'cortex.latency': methods };", "")
        return root, b, source, run, icons, binpath

    def test_rpcd_absent_config_and_disabled_state_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, b, source, run, icons, binpath = self.rpcd_fixture(tmp)
            (root / 'config').unlink()
            st = self.call_rpcd(root, b, source, 'status')
            self.assertFalse(st['enabled'])
            self.assertEqual(st['targets'], [])
            self.assertEqual(st['interval'], 60)
            self.assertFalse(st['running'])
            self.assertEqual(st['max'], 6)
            self.assertEqual(len(st['defaults']), 3)

            hist = self.call_rpcd(root, b, source, 'history', json.dumps({'target': 'google', 'range': '1h'}))
            self.assertEqual(hist, {'error': 'no such target'})

            saved = self.call_rpcd(root, b, source, 'set_targets', json.dumps({
                'targets': [{'name': 'Example', 'host': 'example.com', 'enabled': True, 'method': 'auto'}],
                'interval': 60,
            }))
            self.assertTrue(saved['ok'])
            cfg = (root / 'config').read_text()
            self.assertIn("config settings 'settings'", cfg)
            settings = cfg.split("config target 'example'")[0]
            self.assertNotIn("option enabled", settings)
            self.assertIn("option interval '60'", cfg)
            self.assertIn("option host 'example.com'", cfg)

            st = self.call_rpcd(root, b, source, 'status')
            self.assertFalse(st['enabled'])
            self.assertEqual([t['host'] for t in st['targets']], ['example.com'])

            saved = self.call_rpcd(root, b, source, 'set_targets', json.dumps({
                'targets': [{'name': 'Example', 'host': 'example.com', 'enabled': True, 'method': 'auto'}],
                'enabled': '0',
            }))
            self.assertTrue(saved['ok'])
            self.assertIn("option enabled '0'", (root / 'config').read_text())

            saved = self.call_rpcd(root, b, source, 'set_targets', json.dumps({
                'targets': [{'name': 'Example', 'host': 'example.com', 'enabled': True, 'method': 'auto'}],
                'enabled': True,
            }))
            self.assertTrue(saved['ok'])
            self.assertIn("option enabled '1'", (root / 'config').read_text())

            # only the module's own UCI config was touched
            log = (root / 'uci.log').read_text().splitlines()
            self.assertTrue(log)
            for line in log:
                self.assertRegex(line, r'^(set|delete|commit) cortex-latency( |$)')

    def test_rpcd_validation_preserves_settings_and_writes_nothing_on_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, b, source, run, icons, binpath = self.rpcd_fixture(tmp)
            before = (root / 'config').read_text()
            bad = self.call_rpcd(root, b, source, 'set_targets', json.dumps({
                'targets': [{'name': 'Bad', 'host': 'not a host'}],
            }))
            self.assertFalse(bad['ok'])
            self.assertEqual(bad['field'], 'host')
            self.assertEqual((root / 'config').read_text(), before)
            self.assertFalse((root / 'uci.log').exists())

            bad = self.call_rpcd(root, b, source, 'set_targets', json.dumps({
                'targets': [{'name': 'Example', 'host': 'example.com'}], 'interval': 15,
            }))
            self.assertFalse(bad['ok'])
            self.assertEqual(bad['field'], 'interval')
            self.assertEqual((root / 'config').read_text(), before)

            saved = self.call_rpcd(root, b, source, 'set_targets', json.dumps({
                'targets': [
                    {'id': 'google', 'name': 'Google', 'host': 'google.com', 'enabled': True, 'method': 'auto'},
                    {'name': 'Example', 'host': 'example.com', 'enabled': False, 'method': 'tcp'},
                ],
                'interval': 0,
            }))
            self.assertTrue(saved['ok'])
            cfg = (root / 'config').read_text()
            self.assertIn("option enabled '0'", cfg)       # manual disable preserved
            self.assertIn("option icon_max_age '5'", cfg)  # unrelated setting preserved
            self.assertIn("option interval '120'", cfg)    # interval 0 means no change
            self.assertIn("config target 'example'", cfg)
            self.assertIn("option host 'example.com'", cfg)
            self.assertIn("option enabled '0'", cfg.split("config target 'example'")[1])
            self.assertNotIn("config target 'old'", cfg)

    def test_rpcd_malformed_status_history_and_missing_icon_helper_are_safe(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, b, source, run, icons, binpath = self.rpcd_fixture(tmp)
            run.mkdir()
            (run / 'status.json').write_text('not json')
            st = self.call_rpcd(root, b, source, 'status')
            self.assertFalse(st['running'])
            self.assertIsNone(st['updated'])
            self.assertEqual([t['host'] for t in st['targets']], ['google.com', 'old.example'])

            (run / 'status.json').write_text(json.dumps({
                'pid': '../../etc/passwd', 'updated': 'bad', 'targets': 'bad',
            }))
            st = self.call_rpcd(root, b, source, 'status')
            self.assertFalse(st['running'])
            self.assertIsNone(st['updated'])

            (run / 'hist').mkdir()
            now = int(time.time())
            (run / 'hist/google').write_text(f'# google.com\nbad line\n{now} 12.3 10.0 15.0 1.2 3 1 i\n')
            hist = self.call_rpcd(root, b, source, 'history', json.dumps({'target': 'google', 'range': '1h'}))
            self.assertEqual(len(hist['points']), 1)
            self.assertEqual(hist['points'][0][1], 12.3)
            self.assertEqual(self.call_rpcd(root, b, source, 'icons'), {'icons': {}})

            binpath.unlink()
            refresh = self.call_rpcd(root, b, source, 'refresh_icon', json.dumps({'target': 'google'}))
            self.assertFalse(refresh['ok'])
            self.assertFalse((run / 'pending/google').exists())

            binpath.write_text('#!/bin/sh\nexit 0\n')
            binpath.chmod(0o755)
            refresh = self.call_rpcd(root, b, source, 'refresh_icon', json.dumps({'target': 'google'}))
            self.assertEqual(refresh, {'ok': True, 'pending': True})
            self.assertTrue((run / 'pending/google').exists())


if __name__ == '__main__':
    unittest.main()
