import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
UCODE = ROOT / '.work' / 'ctest25' / 'ucode'
MODULES = ROOT / 'overlay' / 'usr' / 'share' / 'ucode' / 'cortex'
NOW = 1700000000
HOUR = NOW // 3600 * 3600
DAY = NOW // 86400 * 86400

OLD_FUNCTIONS = r'''function trimDevices(state, limit) {
	for (let name in [ 'hourly', 'daily' ]) {
		let buckets = state[name];
		if (type(buckets) != 'object' || !buckets) continue;
		for (let k, b in buckets) {
			if (type(b) != 'object' || !b) continue;
			for (let code, r in b) {
				if (type(r) != 'object' || !r || type(r.devices) != 'object' || !r.devices) continue;
				let devs = r.devices;
				let ks = keys(devs);
				if (length(ks) <= limit) continue;
				sort(ks, (a, b) => {
					let da = devs[a], db = devs[b];
					let ta = num(da.direct) + num(da.vpn) + num(da.unknown);
					let tb = num(db.direct) + num(db.vpn) + num(db.unknown);
					if (tb != ta) return tb - ta;
					return a < b ? -1 : (a > b ? 1 : 0);
				});
				let kept = {};
				for (let i = 0; i < limit; i++) kept[ks[i]] = devs[ks[i]];
				r.devices = kept;
				state.trimmed = true;
			}
		}
	}
}

function dropSmallestRegion(state) {
	let bestKind = null, bestKey = null, bestCode = null, bestTotal = null;
	for (let name in [ 'hourly', 'daily' ]) {
		let buckets = state[name];
		if (type(buckets) != 'object' || !buckets) continue;
		for (let k, b in buckets) {
			if (type(b) != 'object' || !b) continue;
			for (let code, r in b) {
				if (type(r) != 'object' || !r) continue;
				let t = num(r.direct) + num(r.vpn) + num(r.unknown);
				if (bestTotal == null || t < bestTotal) {
					bestTotal = t;
					bestKind = name;
					bestKey = k;
					bestCode = code;
				}
			}
		}
	}
	if (bestKind == null) return false;
	delete state[bestKind][bestKey][bestCode];
	state.trimmed = true;
	return true;
}

function compactState(state, hourNow, dayNow) {
	if (stateSize(state) <= MAX_STATE_BYTES) return;
	while (stateSize(state) > MAX_STATE_BYTES) {
		let drop = null;
		for (let k, b in state.hourly) {
			let t = +k;
			if (t < hourNow && (drop == null || t < drop)) drop = t;
		}
		if (drop != null) {
			delete state.hourly['' + drop];
			state.trimmed = true;
			continue;
		}
		drop = null;
		for (let k, b in state.daily) {
			let t = +k;
			if (t < dayNow && (drop == null || t < drop)) drop = t;
		}
		if (drop != null) {
			delete state.daily['' + drop];
			state.trimmed = true;
			continue;
		}
		break;
	}
	if (stateSize(state) <= MAX_STATE_BYTES) return;
	for (let limit in [ 8, 1, 0 ]) {
		trimDevices(state, limit);
		if (stateSize(state) <= MAX_STATE_BYTES) return;
	}
	while (stateSize(state) > MAX_STATE_BYTES) {
		if (!dropSmallestRegion(state)) break;
	}
}

'''


def rewrite(src, paths, clock):
    src = re.sub(r'\buid\s*(==|!=)\s*0\b', r'uid \1 ' + str(os.getuid()), src)
    for old, new in paths:
        src = src.replace(old, new)
    if clock:
        src = src.replace("import * as fs from 'fs';",
                          "import * as fs from 'fs';\nfunction clock() { return +trim(fs.readfile('" + str(clock) + "', 32)); }")
        src = src.replace('time()', 'clock()')
    return src


class RegionalStateTest(unittest.TestCase):
    maxDiff = None

    def make_sandbox(self, base, variant):
        base = Path(base)
        dirs = {
            'ram': base / 'ram', 'etc': base / 'etc',
            'act_ram': base / 'actram', 'act_etc': base / 'actetc',
            'geo_work': base / 'geowork', 'proc': base / 'proc' / 'net',
            'sys': base / 'sys' / 'class' / 'net',
        }
        for d in dirs.values():
            d.mkdir(parents=True, exist_ok=True)
            os.chmod(d, 0o700)
        clock = base / 'clock'
        clock.write_text(str(NOW))
        paths = [
            ("'/etc/easywrt-analytics'", f"'{dirs['etc']}'"),
            ("'/tmp/easywrt-analytics'", f"'{dirs['ram']}'"),
            ("'/etc/easywrt-activity'", f"'{dirs['act_etc']}'"),
            ("'/tmp/easywrt-activity'", f"'{dirs['act_ram']}'"),
            ("'/tmp/easywrt-geoip'", f"'{dirs['geo_work']}'"),
            ("'/proc/net/", f"'{dirs['proc']}/"),
            ("'/sys/", f"'{dirs['sys']}/"),
        ]
        modules = base / 'modules'
        (modules / 'cortex').mkdir(parents=True)
        for name, dest in (('regional.uc', modules / 'regional.uc'),
                           ('analyticsstore.uc', modules / 'cortex' / 'analyticsstore.uc'),
                           ('geoip.uc', modules / 'cortex' / 'geoip.uc')):
            src = (MODULES / name).read_text()
            src = rewrite(src, paths, clock if name == 'regional.uc' else None)
            if name == 'regional.uc' and variant == 'old':
                start = src.index('function trimDevices')
                end = src.index('function cleanBucket')
                src = src[:start] + OLD_FUNCTIONS + src[end:]
                src = src.replace("type(store.stamp) != 'function'", 'true')
            dest.write_text(src)
        return {'base': base, 'dirs': dirs, 'clock': clock, 'modules': modules}

    def run_script(self, sb, body):
        script = sb['base'] / 'run.uc'
        lib = ROOT / '.work' / 'ctest25'
        script.write_text(
            "import * as fs from 'fs';\n"
            "import * as regional from 'regional';\n"
            "import * as store from 'cortex.analyticsstore';\n"
            f"const CLOCK = '{sb['clock']}';\nconst RAM = '{sb['dirs']['ram']}';\n"
            f"const CT = '{sb['dirs']['proc'] / 'nf_conntrack'}';\n"
            "const sample = regional.sample, summary = regional.summary;\n")
        script.write_text(script.read_text() + body)
        env = dict(os.environ, UCODE_PATH=f'{lib}/*.so', TZ='UTC')
        proc = subprocess.run([str(UCODE), '-L', f'{lib}/*.so',
                               '-L', f"{sb['modules']}/*.uc", str(script)],
                              cwd=str(sb['base']), env=env, capture_output=True, text=True)
        if proc.returncode != 0:
            self.fail(f'ucode failed: {proc.stderr}\n{proc.stdout}')
        return json.loads(proc.stdout.strip().splitlines()[-1])

    def seed_state(self, sb, value):
        ram = sb['dirs']['ram']
        os.chmod(ram, 0o700)
        path = ram / 'regions.json'
        if path.exists():
            path.unlink()
        if value is None:
            return
        text = value if isinstance(value, str) else json.dumps(value, separators=(',', ':'))
        path.write_text(text)
        os.chmod(path, 0o600)

    def run_both(self, seed, body):
        outputs = {}
        for variant in ('old', 'new'):
            tmp = tempfile.mkdtemp(prefix='regional-state-')
            self.addCleanup(shutil.rmtree, tmp, True)
            sb = self.make_sandbox(tmp, variant)
            self.seed_state(sb, seed)
            outputs[variant] = self.run_script(sb, body)
        self.assertEqual(outputs['old'], outputs['new'])
        return outputs['new']

    def test_old_and_new_match_for_empty_missing_corrupt(self):
        for seed in (None, '', '{bad'):
            with self.subTest(seed=seed):
                out = self.run_both(seed, '''
let out = {};
out.s0 = summary(1);
out.p0 = sample();
out.s1 = summary(1);
out.s30 = summary(30);
out.saved = fs.readfile(RAM + '/regions.json', 1048576);
print(sprintf('%J', out));
''')
                self.assertIn('saved', out)

    def test_old_and_new_match_for_steady_sample_and_summary(self):
        state = {
            'v': 1, 'since': NOW - 2 * 86400, 'trimmed': False,
            'hourly': {
                str(HOUR): {'us': {
                    'direct': 500, 'vpn': 100, 'unknown': 7, 'connections': 3,
                    'devices': {'192.168.1.10': {'direct': 300, 'vpn': 100, 'unknown': 7, 'connections': 2},
                                '10.0.0.5': {'direct': 200, 'vpn': 0, 'unknown': 0, 'connections': 1}},
                    'apps': {'YouTube': 250}, 'providers': {'GOOGLE': 250}}},
                str(HOUR - 3600): {'de': {
                    'direct': 40, 'vpn': 0, 'unknown': 0, 'connections': 1,
                    'devices': {'192.168.1.10': {'direct': 40, 'vpn': 0, 'unknown': 0, 'connections': 1}}}},
            },
            'daily': {
                str(DAY): {'us': {
                    'direct': 900, 'vpn': 300, 'unknown': 9, 'connections': 4,
                    'devices': {'192.168.1.10': {'direct': 700, 'vpn': 300, 'unknown': 9, 'connections': 3}}}},
                str(DAY - 86400): {'fr': {
                    'direct': 55, 'vpn': 0, 'unknown': 0, 'connections': 1,
                    'devices': {'192.168.1.10': {'direct': 55, 'vpn': 0, 'unknown': 0, 'connections': 1}}}},
            },
        }
        line1 = ('ipv4 2 tcp 6 431999 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 sport=50000 '
                 'dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 dport=50000 packets=3 bytes=300 '
                 'src=192.168.1.10 dst=8.8.8.8 sport=50000 dport=443 packets=2 bytes=150 '
                 'src=8.8.8.8 dst=192.168.1.10 sport=443 dport=50000 packets=2 bytes=120 mark=0 use=1\n')
        line2 = line1.replace('bytes=300', 'bytes=500').replace('bytes=150', 'bytes=350')
        body = '''
let out = {};
fs.writefile(CT, @LINE1@);
out.s0 = summary(1);
out.s30 = summary(30);
out.p0 = sample();
fs.writefile(CT, @LINE2@);
out.p1 = sample();
out.s1 = summary(1);
out.s30b = summary(30);
out.saved = fs.readfile(RAM + '/regions.json', 1048576);
print(sprintf('%J', out));
'''.replace('@LINE1@', json.dumps(line1)).replace('@LINE2@', json.dumps(line2))
        self.run_both(state, body)

    def test_old_and_new_match_for_over_cap_trimming(self):
        daily = {}
        for i in range(1, 90):
            devices = {f'192.168.{i % 4}.{j + 2}': {
                'direct': 1000000, 'vpn': 0, 'unknown': 0, 'connections': 5} for j in range(78)}
            daily[str(DAY - i * 86400)] = {'US': {
                'direct': 1000000000, 'vpn': 0, 'unknown': 100000, 'connections': 50,
                'devices': devices}}
        state = {'v': 1, 'since': DAY - 89 * 86400, 'hourly': {}, 'daily': daily, 'trimmed': False}
        seed_text = json.dumps(state, separators=(',', ':'))
        self.assertLessEqual(len(seed_text), 524288)
        line = ('ipv4 2 tcp 6 431999 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 sport=50000 '
                'dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 dport=50000 packets=3 bytes=300 '
                'src=192.168.1.10 dst=8.8.8.8 sport=50000 dport=443 packets=2 bytes=150 '
                'src=8.8.8.8 dst=192.168.1.10 sport=443 dport=50000 packets=2 bytes=120 mark=0 use=1\n')
        body = '''
fs.writefile(CT, @LINE@);
let out = {};
out.s30 = summary(30);
out.p = sample();
out.s1 = summary(1);
out.s30b = summary(30);
out.saved = fs.readfile(RAM + '/regions.json', 1048576);
print(sprintf('%J', out));
'''.replace('@LINE@', json.dumps(line))
        out = self.run_both(seed_text, body)
        saved = json.loads(out['saved'])
        self.assertTrue(saved['trimmed'])
        self.assertLessEqual(len(out['saved']), 524288)

    def test_old_and_new_match_for_device_and_region_trimming(self):
        cases = {}
        devices = {}
        for ri, code in enumerate(('AA', 'BB', 'CC', 'DD', 'EE', 'FF')):
            devices[code] = {
                'direct': 1000000000, 'vpn': 0, 'unknown': 100, 'connections': 50,
                'devices': {f'10.{ri}.{j // 250}.{j % 250 + 1}': {
                    'direct': 1000000, 'vpn': 0, 'unknown': 0, 'connections': 5}
                    for j in range(1240)}}
        cases['devices'] = {'v': 1, 'since': DAY, 'hourly': {},
                            'daily': {str(DAY): devices}, 'trimmed': False}
        regions = {}
        for ri in range(102):
            code = chr(65 + ri // 26) + chr(65 + ri % 26)
            regions[code] = {
                'direct': 100 + ri, 'vpn': 0, 'unknown': 0, 'connections': 1, 'devices': {},
                'providers': {f'P{j}_' + 'x' * 200: 123 for j in range(24)}}
        cases['regions'] = {'v': 1, 'since': DAY, 'hourly': {},
                            'daily': {str(DAY): regions}, 'trimmed': False}
        body = '''
fs.writefile(CT, '');
let out = {};
out.s30 = summary(30);
out.p = sample();
out.saved = fs.readfile(RAM + '/regions.json', 1048576);
print(sprintf('%J', out));
'''
        for name, state in cases.items():
            with self.subTest(case=name):
                seed = json.dumps(state, separators=(',', ':'))
                self.assertLessEqual(len(seed), 524288)
                out = self.run_both(seed, body)
                saved = json.loads(out['saved'])
                self.assertTrue(saved['trimmed'])
                self.assertLessEqual(len(out['saved']), 524288)

    def test_old_and_new_match_for_hour_and_day_rollover(self):
        state = {
            'v': 1, 'since': NOW - 3 * 86400, 'trimmed': False,
            'hourly': {
                str(HOUR): {'us': {'direct': 10, 'vpn': 0, 'unknown': 0, 'connections': 1,
                                   'devices': {'192.168.1.10': {'direct': 10, 'vpn': 0, 'unknown': 0, 'connections': 1}}}},
                str(HOUR - 3600): {'de': {'direct': 20, 'vpn': 0, 'unknown': 0, 'connections': 1,
                                          'devices': {'192.168.1.10': {'direct': 20, 'vpn': 0, 'unknown': 0, 'connections': 1}}}},
            },
            'daily': {
                str(DAY): {'us': {'direct': 30, 'vpn': 0, 'unknown': 0, 'connections': 1,
                                  'devices': {'192.168.1.10': {'direct': 30, 'vpn': 0, 'unknown': 0, 'connections': 1}}}},
                str(DAY - 86400): {'fr': {'direct': 40, 'vpn': 0, 'unknown': 0, 'connections': 1,
                                          'devices': {'192.168.1.10': {'direct': 40, 'vpn': 0, 'unknown': 0, 'connections': 1}}}},
            },
        }
        line1 = ('ipv4 2 tcp 6 431999 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 sport=50000 '
                 'dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 dport=50000 packets=3 bytes=300 '
                 'src=192.168.1.10 dst=8.8.8.8 sport=50000 dport=443 packets=2 bytes=150 '
                 'src=8.8.8.8 dst=192.168.1.10 sport=443 dport=50000 packets=2 bytes=120 mark=0 use=1\n')
        line2 = line1.replace('bytes=300', 'bytes=700').replace('bytes=150', 'bytes=400')
        line3 = line1.replace('bytes=300', 'bytes=900').replace('bytes=150', 'bytes=500')
        body = ('''
let out = {};
fs.writefile(CT, @LINE1@);
out.a_s1 = summary(1);
out.a_s30 = summary(30);
out.a_p = sample();
out.a_saved = fs.readfile(RAM + '/regions.json', 1048576);
fs.writefile(CLOCK, '@T1@');
fs.writefile(CT, @LINE2@);
out.b_s1 = summary(1);
out.b_s30 = summary(30);
out.b_p = sample();
out.b_saved = fs.readfile(RAM + '/regions.json', 1048576);
fs.writefile(CLOCK, '@T2@');
fs.writefile(CT, @LINE3@);
out.c_s1 = summary(1);
out.c_s30 = summary(30);
out.c_p = sample();
out.c_saved = fs.readfile(RAM + '/regions.json', 1048576);
print(sprintf('%J', out));
'''.replace('@LINE1@', json.dumps(line1)).replace('@LINE2@', json.dumps(line2))
    .replace('@LINE3@', json.dumps(line3)).replace('@T1@', str(NOW + 3600))
    .replace('@T2@', str(NOW + 86400)))
        self.run_both(state, body)

    def test_old_and_new_match_for_checkpoint_restore(self):
        line = ('ipv4 2 tcp 6 431999 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 sport=50000 '
                'dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 dport=50000 packets=3 bytes=300 '
                'src=192.168.1.10 dst=8.8.8.8 sport=50000 dport=443 packets=2 bytes=150 '
                'src=8.8.8.8 dst=192.168.1.10 sport=443 dport=50000 packets=2 bytes=120 mark=0 use=1\n')
        body = '''
fs.writefile(CT, @LINE@);
let out = {};
out.p0 = sample();
out.cp = store.checkpoint(true);
out.cpbytes = fs.readfile('/etc/easywrt-analytics/regions.json', 1048576);
fs.unlink(RAM + '/regions.json');
out.restore = store.restore();
out.s1 = summary(1);
out.s30 = summary(30);
out.saved = fs.readfile(RAM + '/regions.json', 1048576);
print(sprintf('%J', out));
'''.replace('@LINE@', json.dumps(line))
        # flash dir is /etc/easywrt-analytics inside the sandbox
        out = self.run_both(None, body)
        self.assertEqual(out['cp'], {'ok': True})
        self.assertEqual(out['restore'], {'ok': True})

    def test_cache_re_reads_rewritten_file_same_size(self):
        tmp = tempfile.mkdtemp(prefix='regional-cache-')
        self.addCleanup(shutil.rmtree, tmp, True)
        sb = self.make_sandbox(tmp, 'new')
        self.seed_state(sb, None)
        body = '''
function now() { return +trim(fs.readfile(CLOCK, 32)); }
function mk(code, bytes) {
	let h = int(now() / 3600) * 3600;
	let bucket = {};
	bucket['' + h] = {};
	bucket['' + h][code] = { direct: 0, vpn: 0, unknown: bytes, connections: 1, devices: {} };
	return { v: 1, since: now(), hourly: bucket, daily: {}, trimmed: false };
}
let out = {};
out.w1 = store.write('regions', mk('US', 100));
out.st1 = store.stamp('regions');
out.s1 = summary(1);
out.w2 = store.write('regions', mk('AU', 200));
out.st2 = store.stamp('regions');
out.s2 = summary(1);
out.w3 = store.write('regions', mk('AU', 300));
out.st3 = store.stamp('regions');
out.s3 = summary(1);
fs.unlink(RAM + '/regions.json');
out.s4 = summary(1);
print(sprintf('%J', out));
'''
        out = self.run_script(sb, body)
        self.assertEqual([out['w1'], out['w2'], out['w3']], [True, True, True])
        self.assertNotEqual(out['st1'], out['st2'])
        self.assertNotEqual(out['st2'], out['st3'])
        self.assertEqual(out['st1'].split(':')[0], out['st2'].split(':')[0])
        self.assertEqual(out['s1']['regions'][0]['code'], 'US')
        self.assertEqual(out['s1']['regions'][0]['unknown'], 100)
        self.assertEqual(out['s2']['regions'][0]['code'], 'AU')
        self.assertEqual(out['s2']['regions'][0]['unknown'], 200)
        self.assertEqual(out['s3']['regions'][0]['unknown'], 300)
        self.assertEqual(out['s4']['regions'], [])


if __name__ == '__main__':
    unittest.main()
