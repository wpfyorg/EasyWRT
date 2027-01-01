"""Check the WAN Failover add-on: logic, conflict guard, teardown, rpcd and hook."""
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
HELPER = USR / 'share/ucode/cortex/multiwan.uc'
RPCD = USR / 'share/rpcd/ucode/cortex-multiwan.uc'
CLI = USR / 'sbin/cortex-multiwan'
INIT = OVERLAY / 'etc/init.d/cortex-multiwan'
CONFIG = OVERLAY / 'etc/config/cortex-multiwan'
ACL = USR / 'share/rpcd/acl.d/cortex-multiwan.json'
JS = OVERLAY / 'www/luci-static/resources/cortex/multiwan.js'
HOOK = ROOT / 'packaging/pilot/multiwan-hook.sh'

BINS = [p for p in (ROOT / '.work').glob('ctest*/ucode') if p.is_file()]
if shutil.which('ucode'):
    BINS.append(Path(shutil.which('ucode')))

MULTIWAN_FILES = (
    'etc/config/cortex-multiwan',
    'etc/init.d/cortex-multiwan',
    'usr/sbin/cortex-multiwan',
    'usr/share/rpcd/acl.d/cortex-multiwan.json',
    'usr/share/rpcd/ucode/cortex-multiwan.uc',
    'usr/share/ucode/cortex/multiwan.uc',
    'www/luci-static/resources/cortex/multiwan.js',
)

FAKE_UCI = r'''
import * as fs from 'fs';

function logline(s) {
	const p = getenv('MW_UCI_LOG');
	if (p) {
		const f = fs.open(p, 'a');
		if (f) { f.write(s + '\n'); f.close(); }
	}
}

function conf_path(dir, conf) {
	return (dir || getenv('MW_UCI_DIR')) + '/' + conf;
}

function parse(path) {
	const text = fs.readfile(path);
	if (text == null) return null;
	const sections = [];
	let cur = null;
	for (let raw in split(text, '\n')) {
		const line = trim(raw);
		if (line == '' || substr(line, 0, 1) == '#') continue;
		let m = match(line, /^config[ \t]+([a-zA-Z0-9_]+)([ \t]+'([^']*)'|[ \t]+"([^"]*)")?/);
		if (m) {
			cur = { type: m[1], name: m[3] ?? m[4] ?? ('cfg' + length(sections)), items: [] };
			push(sections, cur);
			continue;
		}
		m = match(line, /^(option|list)[ \t]+([a-zA-Z0-9_]+)[ \t]+('([^']*)'|"([^"]*)"|([^ \t]+))/);
		if (m && cur) push(cur.items, { kind: m[1], key: m[2], val: m[4] ?? m[5] ?? m[6] ?? '' });
	}
	return sections;
}

function write_sections(path, sections) {
	let out = '';
	for (let s in sections) {
		out += 'config ' + s.type + " '" + s.name + "'\n";
		for (let it in s.items)
			out += '\t' + it.kind + ' ' + it.key + " '" + it.val + "'\n";
		out += '\n';
	}
	fs.writefile(path, out);
}

function section_obj(s) {
	const out = { '.type': s.type, '.name': s.name };
	for (let it in s.items) {
		if (it.kind == 'list') {
			out[it.key] ??= [];
			push(out[it.key], it.val);
		} else {
			out[it.key] = it.val;
		}
	}
	return out;
}

export function cursor(dir) {
	const base = dir || getenv('MW_UCI_DIR');
	const cache = {};
	function load_conf(conf) {
		if (!(conf in cache))
			cache[conf] = parse(conf_path(base, conf));
		return cache[conf];
	}
	return {
		load: function(conf) { cache[conf] = parse(conf_path(base, conf)); return cache[conf] != null; },
		get_all: function(conf, section) {
			const ss = load_conf(conf);
			if (ss == null) return null;
			if (section != null) {
				for (let s in ss) if (s.name == section) return section_obj(s);
				return null;
			}
			const out = {};
			for (let s in ss) out[s.name] = section_obj(s);
			return out;
		},
		foreach: function(conf, type, cb) {
			const ss = load_conf(conf);
			if (ss == null) return;
			for (let s in ss) if (s.type == type) cb(section_obj(s));
		},
		get: function(conf, section, option) {
			const ss = load_conf(conf);
			if (ss == null) return null;
			for (let s in ss) {
				if (s.name != section) continue;
				if (option == null) return s.type;
				const obj = section_obj(s);
				return obj[option] ?? null;
			}
			return null;
		},
		set: function(conf, section, key, value) {
			let ss = load_conf(conf);
			if (ss == null) { ss = []; cache[conf] = ss; }
			let found = null;
			for (let s in ss) if (s.name == section) { found = s; break; }
			logline('set ' + conf + ' ' + section + ' ' + key + ' ' + (value == null ? '' : sprintf('%J', value)));
			if (value == null) {
				if (!found) { found = { type: key, name: section, items: [] }; push(ss, found); }
				else found.type = key;
				return true;
			}
			if (!found) { found = { type: section, name: section, items: [] }; push(ss, found); }
			const kept = [];
			for (let it in found.items) if (it.key != key) push(kept, it);
			found.items = kept;
			if (type(value) == 'array') {
				for (let v in value) push(found.items, { kind: 'list', key: key, val: '' + v });
			} else {
				push(found.items, { kind: 'option', key: key, val: '' + value });
			}
			return true;
		},
		delete: function(conf, section) {
			const ss = load_conf(conf) ?? [];
			logline('delete ' + conf + ' ' + section);
			const kept = [];
			for (let s in ss) if (s.name != section) push(kept, s);
			cache[conf] = kept;
			return true;
		},
		save: function(conf) {
			logline('save ' + conf);
			return true;
		},
		commit: function(conf) {
			logline('commit ' + conf);
			if (fs.access(base + '/commit-fail')) return false;
			write_sections(conf_path(base, conf), cache[conf] ?? []);
			return true;
		}
	};
};
'''

FAKE_UBUS = r'''
import * as fs from 'fs';

export function connect() {
	return {
		call: function(obj, method) {
			const p = getenv('MW_UBUS_FILE');
			if (obj == 'network.interface' && method == 'dump' && p) {
				try { return json(fs.readfile(p) ?? 'null'); } catch (e) { return null; }
			}
			return null;
		},
		disconnect: function() {}
	};
};
'''


def ucode_lib_args(binary, extra_libs=()):
    args = []
    if (binary.parent / 'fs.so').is_file():
        args += ['-L', str(binary.parent / '*.so')]
    args += ['-L', str(USR / 'share/ucode/*.uc')]
    for lib in extra_libs:
        args += ['-L', str(Path(lib) / '*.uc')]
    return args


def find_ucode():
    for path in BINS:
        cmd = [str(path), *ucode_lib_args(path), '-e', 'import * as fs from "fs"; print("ok");']
        probe = subprocess.run(cmd, capture_output=True, text=True)
        if probe.returncode == 0 and probe.stdout.strip() == 'ok':
            return path
    return None


UCODE = find_ucode()


def run_ucode(code, *, extra_libs=(), env=None):
    if UCODE is None:
        raise unittest.SkipTest('ucode with fs module unavailable')
    cmd = [str(UCODE), '-S', *ucode_lib_args(UCODE, extra_libs), '-e', code]
    e = os.environ.copy()
    if env:
        e.update(env)
    return subprocess.run(cmd, capture_output=True, text=True, env=e)


class MultiwanPackagingBoundaryTest(unittest.TestCase):
    def test_files_exist_disabled_by_default_and_no_usb_renaming(self):
        for rel in MULTIWAN_FILES:
            self.assertTrue((OVERLAY / rel).is_file(), rel)
        self.assertTrue(HOOK.is_file())
        cfg = CONFIG.read_text()
        self.assertIn("option mode 'off'", cfg)
        self.assertNotIn("config wan 'usb'", cfg)
        self.assertFalse((OVERLAY / 'etc/uci-defaults/99-cortex-multiwan').exists())
        self.assertFalse((OVERLAY / 'etc/hotplug.d/net/25-cortex-multiwan-usb').exists())
        self.assertFalse(list((OVERLAY / 'etc/hotplug.d').rglob('*multiwan*'))
                         if (OVERLAY / 'etc/hotplug.d').exists() else False)

    def test_acl_is_module_owned_and_least_privilege(self):
        acl = json.loads(ACL.read_text())
        self.assertEqual(list(acl), ['cortex-multiwan'])
        entry = acl['cortex-multiwan']
        self.assertEqual(entry['read']['ubus'], {'cortex.multiwan': ['status']})
        self.assertEqual(entry['write']['ubus'], {'cortex.multiwan': ['set']})
        self.assertEqual(entry['read']['uci'], ['cortex-multiwan'])
        self.assertEqual(entry['write']['uci'], ['cortex-multiwan'])
        core_acl = json.loads((USR / 'share/rpcd/acl.d/luci-app-cortex.json').read_text())['luci-app-cortex']
        self.assertNotIn('cortex.multiwan', core_acl['read']['ubus'])
        self.assertNotIn('cortex.multiwan', core_acl['write']['ubus'])
        self.assertNotIn('cortex-multiwan', core_acl['read']['uci'])
        self.assertNotIn('cortex-multiwan', core_acl['write']['uci'])

    def test_init_script_refuses_to_start_when_mode_off_and_stops_cleanly(self):
        text = INIT.read_text()
        self.assertIn('/usr/sbin/cortex-multiwan daemon', text)
        self.assertIn('/usr/sbin/cortex-multiwan stop', text)
        self.assertIn('failover', text)
        self.assertIn('stop_service()', text)
        subprocess.run(['sh', '-n', str(INIT)], check=True)
        subprocess.run(['sh', '-n', str(HOOK)], check=True)

    def test_core_services_does_not_reference_multiwan(self):
        services = (USR / 'libexec/easywrt-services').read_text()
        self.assertNotIn('multiwan', services)

    def test_license_headers_preserved(self):
        for p in (HELPER, CLI, RPCD):
            txt = p.read_text()
            self.assertIn('luci-cortex', txt, p.name)
            self.assertIn('GNU General Public License v2.0 only', txt, p.name)
        js = JS.read_text()
        self.assertIn('luci-cortex', js)
        self.assertIn('Apache License 2.0', js)

    def test_ucode_export_functions_terminate_with_semicolon(self):
        # OpenWrt 24.10.5 ucode grammar requires `;` after every `export function` block
        lines = HELPER.read_text().splitlines()
        checked = 0
        for i, line in enumerate(lines):
            if not line.startswith('export function '):
                continue
            close = None
            for j in range(i + 1, len(lines)):
                if lines[j].startswith('}'):
                    close = (j + 1, lines[j])
                    break
            self.assertIsNotNone(close, f'unclosed export function at line {i + 1}: {line}')
            self.assertEqual(
                close[1], '};',
                f'export function at line {i + 1} must close with `}};` (got {close[1]!r} at line {close[0]})',
            )
            checked += 1
        self.assertGreaterEqual(checked, 20)


class MultiwanLibraryTest(unittest.TestCase):
    def run_json(self, expr):
        res = run_ucode(f'import * as mw from "cortex.multiwan"; print(sprintf("%J", ({expr})));')
        self.assertEqual(res.returncode, 0, res.stderr)
        return json.loads(res.stdout)

    def test_rejects_line_breaks_in_targets(self):
        for v in ['1.1.1.1\nx', '1.1.1.1\n', '\n1.1.1.1']:
            self.assertFalse(self.run_json(f'mw.valid_target({json.dumps(v)})'))

    def test_parse_config_defaults_to_off_and_rejects_balance(self):
        out = self.run_json('''(() => {
            const empty = mw.parse_config(null);
            const bal = mw.parse_config({
                main: { '.type': 'settings', mode: 'balance', interval: '20', down: '4', up: '2', target: ['1.1.1.1', 'bad', '9.9.9.9'] },
                wan2: { '.type': 'wan', priority: '2', enabled: '1' },
                wan:  { '.type': 'wan', priority: '1', enabled: '1' }
            });
            const fo = mw.parse_config({
                main: { '.type': 'settings', mode: 'failover', interval: '3', down: '99', up: '0', target: ['not-ip'] },
                wan2: { '.type': 'wan', priority: '2', enabled: '0' },
                wan:  { '.type': 'wan', priority: '1', enabled: '1' }
            });
            return { empty, bal, fo };
        })()''')
        self.assertEqual(out['empty']['mode'], 'off')
        self.assertEqual(out['empty']['targets'], ['1.1.1.1', '8.8.8.8'])
        self.assertEqual(out['empty']['interval'], 10)
        self.assertEqual(out['empty']['down'], 3)
        self.assertEqual(out['empty']['up'], 3)
        # Failover-only v1: balance falls back to off
        self.assertEqual(out['bal']['mode'], 'off')
        self.assertEqual(out['bal']['targets'], ['1.1.1.1', '9.9.9.9'])
        self.assertEqual([w['name'] for w in out['bal']['wans']], ['wan', 'wan2'])
        # Clamped bounds & fallback targets
        self.assertEqual(out['fo']['mode'], 'failover')
        self.assertEqual(out['fo']['interval'], 10)
        self.assertEqual(out['fo']['down'], 3)
        self.assertEqual(out['fo']['up'], 3)
        self.assertEqual(out['fo']['targets'], ['1.1.1.1', '8.8.8.8'])
        self.assertEqual(out['fo']['wans'][1]['enabled'], False)

    def test_health_step_thresholds_and_immediate_link_drop(self):
        out = self.run_json('''(() => {
            const cfg = { down: 3, up: 2 };
            let h = null;
            const seq = [];
            // 3 consecutive probe failures mark unhealthy
            for (let i = 0; i < 3; i++) { h = mw.health_step(cfg, h, true, false); push(seq, { ...h }); }
            // 1 good probe is not enough (up=2), 2nd good probe recovers
            h = mw.health_step(cfg, h, true, true); push(seq, { ...h });
            h = mw.health_step(cfg, h, true, true); push(seq, { ...h });
            // Link drop is immediate
            h = mw.health_step(cfg, h, false, false); push(seq, { ...h });
            return seq;
        })()''')
        self.assertEqual([s['healthy'] for s in out], [True, True, False, False, True, False])
        self.assertEqual(out[1]['fails'], 2)
        self.assertEqual(out[3]['oks'], 1)
        self.assertEqual(out[5]['fails'], 3)

    def test_decide_failover_failback_idle_and_all_probes_failed(self):
        out = self.run_json('''(() => {
            const wans = [{ name: 'wan', priority: 1, enabled: true }, { name: 'wan2', priority: 2, enabled: true }];
            const links2 = {
                wan:  { up: true, device: 'eth0', gateway: '1.0.0.1', address: '1.0.0.2' },
                wan2: { up: true, device: 'eth1', gateway: '2.0.0.1', address: '2.0.0.2' }
            };
            const links1 = {
                wan:  { up: true, device: 'eth0', gateway: '1.0.0.1', address: '1.0.0.2' },
                wan2: { up: false }
            };
            const off = mw.decide({ mode: 'off', wans }, links2, { wan: { healthy: true }, wan2: { healthy: true } });
            const single = mw.decide({ mode: 'failover', wans }, links1, { wan: { healthy: true }, wan2: { healthy: false } });
            const primary = mw.decide({ mode: 'failover', wans }, links2, { wan: { healthy: true }, wan2: { healthy: true } });
            const failed_over = mw.decide({ mode: 'failover', wans }, links2, { wan: { healthy: false }, wan2: { healthy: true } });
            const all_bad = mw.decide({ mode: 'failover', wans }, links2, { wan: { healthy: false }, wan2: { healthy: false } });
            const idle_wans = [{ name: 'wan', priority: 1, enabled: true }, { name: 'wan2', priority: 2, enabled: false }];
            const with_idle = mw.decide({ mode: 'failover', wans: idle_wans }, links2, { wan: { healthy: true }, wan2: { healthy: true } });
            const only_idle_up = mw.decide({ mode: 'failover', wans: idle_wans }, { wan: { up: false }, wan2: links2.wan2 }, { wan: { healthy: false }, wan2: { healthy: true } });
            return { off, single, primary, failed_over, all_bad, with_idle, only_idle_up };
        })()''')
        self.assertFalse(out['off']['steer'])
        self.assertFalse(out['single']['steer'])
        self.assertTrue(out['primary']['steer'])
        self.assertEqual(out['primary']['active'], 'wan')
        self.assertEqual(out['failed_over']['active'], 'wan2')
        self.assertEqual(out['all_bad']['active'], 'wan')
        self.assertTrue(out['with_idle']['steer'])
        self.assertEqual(out['with_idle']['active'], 'wan')
        self.assertEqual(out['with_idle']['idle'], ['wan2'])
        self.assertTrue(out['only_idle_up']['steer'])
        self.assertIsNone(out['only_idle_up']['active'])
        self.assertEqual(out['only_idle_up']['idle'], ['wan2'])

    def test_routing_and_nft_script_priority_marks_busybox_and_dns(self):
        out = self.run_json('''(() => {
            const members = [
                { name: 'wan', index: 0, priority: 1, enabled: true, healthy: true,
                  link: { up: true, device: 'eth0', gateway: '1.0.0.1', address: '1.0.0.2', dns: ['1.1.1.1', '8.8.8.8'] } },
                { name: 'wan2', index: 1, priority: 2, enabled: false, healthy: true,
                  link: { up: true, device: 'eth1', gateway: '2.0.0.1', address: '2.0.0.2', dns: ['4.2.2.1'] } }
            ];
            const dec = { steer: true, active: 'wan', shares: [{ name: 'wan', index: 0, mark: mw.mark_of(0), from: 0, to: 99 }], idle: ['wan2'] };
            const r = mw.routing(dec, members);
            const nft = mw.nft_script(dec, members);
            const off_nft = mw.nft_script({ steer: false, active: null, shares: [], idle: [] }, []);
            // All-idle decision (active: null) uses BusyBox-safe iif lo + unreachable (no `not`)
            const all_off_r = mw.routing({ steer: true, active: null, shares: [], idle: ['wan', 'wan2'] }, members);
            return {
                prio: mw.RULE_PRIO, span: mw.RULE_SPAN,
                mask: mw.MARK_MASK, clear: mw.MARK_CLEAR, m0: mw.mark_of(0), m1: mw.mark_of(1),
                r, nft, off_nft, all_off_r
            };
        })()''')
        # Priority range sits just before main (32766) and strictly after Tailscale (~5270)
        self.assertEqual(out['prio'], 32600)
        for rule in out['r']['rules'] + out['all_off_r']['rules']:
            self.assertGreater(rule[0], 5270)
            self.assertLess(rule[0], 32766)
            # BusyBox-compatible: never emit `oif` or `not`
            self.assertNotIn('oif', rule)
            self.assertNotIn('not', rule)
        # Mark field uses bits 24..27 (0x0f000000), never colliding with Tailscale (0x00ff0000) or mwan3 (0x00003f00) or 0x1
        self.assertEqual(out['mask'], 0x0f000000)
        self.assertEqual(out['clear'], 0xf0ffffff)
        self.assertEqual(out['mask'] & 0x00040000, 0)
        self.assertEqual(out['mask'] & 0x00080000, 0)
        self.assertEqual(out['mask'] & 0x00003f00, 0)
        self.assertEqual(out['mask'] & 0x00000001, 0)
        # Bitmask math preserves 0x1 and Tailscale 0x40000/0x80000
        self.assertEqual((0x00040001 & out['clear']) | out['m0'], 0x01040001)
        self.assertEqual((0x00080001 & out['clear']) | out['m1'], 0x02080001)

        self.assertEqual(out['r']['routes'], [
            ['201', 'default', 'via', '1.0.0.1', 'dev', 'eth0', 'onlink'],
            ['202', 'default', 'via', '2.0.0.1', 'dev', 'eth1', 'onlink'],
        ])
        self.assertEqual(out['r']['rules'][0], [32600, 'lookup', 'main', 'suppress_prefixlength', '0'])
        self.assertIn([32650, 'fwmark', '0x01000000/0x0f000000', 'lookup', '201'], out['r']['rules'])
        self.assertIn([32630, 'to', '1.1.1.1', 'lookup', '201'], out['r']['rules'])
        # Idle WAN must not claim DNS rules
        self.assertFalse(any('4.2.2.1' in rule for rule in out['r']['rules']))
        # All-WANs-off uses iif lo lookup main + BusyBox-compatible type unreachable
        self.assertIn([32689, 'iif', 'lo', 'lookup', 'main'], out['all_off_r']['rules'])
        self.assertIn([32690, 'type', 'unreachable'], out['all_off_r']['rules'])
        self.assertNotIn([32690, 'unreachable'], out['all_off_r']['rules'])

        # nft script preserves existing ct/meta mark bits and never uses numgen
        self.assertIn('table inet cortex_mwan', out['nft'])
        self.assertNotIn('numgen', out['nft'])
        self.assertIn('ct mark and 0x0f000000 == 0x01000000 meta mark set meta mark and 0xf0ffffff or 0x01000000 return', out['nft'])
        self.assertIn('ct state new ct mark set ct mark and 0xf0ffffff or 0x01000000', out['nft'])
        self.assertNotIn('meta mark set ct mark and', out['nft'])
        self.assertIn('chain unused', out['nft'])
        self.assertIn('meta nfproto ipv6 oifname { "eth1" } ct state new reject', out['nft'])
        self.assertEqual(out['off_nft'], 'table inet cortex_mwan\ndelete table inet cortex_mwan\n')

    def test_dns_skips_unhealthy_wan_and_active_wan_claims_shared_resolver(self):
        out = self.run_json('''(() => {
            // Case 1: wan (prio 1) failed probes, wan2 (prio 2) is active and healthy, sharing 1.1.1.1
            const failed_members = [
                { name: 'wan', index: 0, priority: 1, enabled: true, healthy: false,
                  link: { up: true, device: 'eth0', gateway: '1.0.0.1', address: '1.0.0.2', dns: ['1.1.1.1', '10.0.0.53'] } },
                { name: 'wan2', index: 1, priority: 2, enabled: true, healthy: true,
                  link: { up: true, device: 'eth1', gateway: '2.0.0.1', address: '2.0.0.2', dns: ['1.1.1.1', '20.0.0.53'] } }
            ];
            const dec1 = { steer: true, active: 'wan2', shares: [{ name: 'wan2', index: 1, mark: mw.mark_of(1), from: 0, to: 99 }], idle: [] };
            const r1 = mw.routing(dec1, failed_members);

            // Case 2: both healthy, wan2 (index 1) is active and shares 1.1.1.1 with backup wan (index 0)
            const both_ok = [
                { name: 'wan', index: 0, priority: 1, enabled: true, healthy: true,
                  link: { up: true, device: 'eth0', gateway: '1.0.0.1', address: '1.0.0.2', dns: ['1.1.1.1', '8.8.8.8'] } },
                { name: 'wan2', index: 1, priority: 2, enabled: true, healthy: true,
                  link: { up: true, device: 'eth1', gateway: '2.0.0.1', address: '2.0.0.2', dns: ['1.1.1.1', '9.9.9.9'] } }
            ];
            const r2 = mw.routing(dec1, both_ok);
            return { r1: r1.rules, r2: r2.rules };
        })()''')
        # Failed wan must NOT have any `to <dns>` rules (1.1.1.1 goes only to wan2 / table 202)
        dns1 = [r for r in out['r1'] if 'to' in r]
        self.assertEqual(dns1, [
            [32631, 'to', '1.1.1.1', 'lookup', '202'],
            [32631, 'to', '20.0.0.53', 'lookup', '202'],
        ])
        # Shared resolver 1.1.1.1 claimed by active wan2 (table 202), backup wan only gets 8.8.8.8
        dns2 = [r for r in out['r2'] if 'to' in r]
        self.assertIn([32631, 'to', '1.1.1.1', 'lookup', '202'], dns2)
        self.assertIn([32631, 'to', '9.9.9.9', 'lookup', '202'], dns2)
        self.assertIn([32630, 'to', '8.8.8.8', 'lookup', '201'], dns2)
        self.assertNotIn([32630, 'to', '1.1.1.1', 'lookup', '201'], dns2)

    def test_rule_and_route_show_matchers_handle_busybox_hex_formatting(self):
        out = self.run_json(r'''(() => {
            const rules_out = join('\n', [
                '0:\tfrom all lookup local',
                '5270:\tfrom all lookup 52',
                '32600:\tfrom all lookup main suppress_prefixlength 0',
                '32620:\tfrom 1.0.0.2 lookup 201',
                '32650:\tfrom all fwmark 0x1000000/0xf000000 lookup 201',
                '32689:\tfrom all iif lo lookup main',
                '32690:\tfrom all unreachable',
            ]);
            return {
                main: mw.rule_in_show(rules_out, [32600, 'lookup', 'main', 'suppress_prefixlength', '0']),
                from: mw.rule_in_show(rules_out, [32620, 'from', '1.0.0.2', 'lookup', '201']),
                fwmark: mw.rule_in_show(rules_out, [32650, 'fwmark', '0x01000000/0x0f000000', 'lookup', '201']),
                fwmark_miss: mw.rule_in_show(rules_out, [32650, 'fwmark', '0x02000000/0x0f000000', 'lookup', '201']),
                iif_lo: mw.rule_in_show(rules_out, [32689, 'iif', 'lo', 'lookup', 'main']),
                unreach: mw.rule_in_show(rules_out, [32690, 'type', 'unreachable']),
                unreach_miss: mw.rule_in_show('32690:\tfrom all lookup 201\n', [32690, 'type', 'unreachable']),
                rt_ok: mw.route_in_show('default via 1.0.0.1 dev eth0 onlink\n', ['201', 'default', 'via', '1.0.0.1', 'dev', 'eth0', 'onlink']),
                rt_miss: mw.route_in_show('', ['201', 'default', 'via', '1.0.0.1', 'dev', 'eth0', 'onlink']),
            };
        })()''')
        self.assertTrue(out['main'])
        self.assertTrue(out['from'])
        self.assertTrue(out['fwmark'])
        self.assertFalse(out['fwmark_miss'])
        self.assertTrue(out['iif_lo'])
        self.assertTrue(out['unreach'])
        self.assertFalse(out['unreach_miss'])
        self.assertTrue(out['rt_ok'])
        self.assertFalse(out['rt_miss'])

    def test_detect_conflicts_pure_and_scan_conflicts_fs(self):
        pure = self.run_json('''(() => ({
            none: mw.detect_conflicts({}),
            mwan3_uci: mw.detect_conflicts({ mwan3: { installed: true, uci_enabled: true } }),
            pbr_rc: mw.detect_conflicts({ pbr: { installed: true, init_enabled: true, uci_enabled: null } }),
            mwan3_disabled: mw.detect_conflicts({ mwan3: { installed: true, uci_enabled: false, init_enabled: true, running: false } }),
            both: mw.detect_conflicts({ mwan3: { running: true }, pbr: { installed: true, uci_enabled: true } })
        }))()''')
        self.assertEqual(pure['none'], [])
        self.assertEqual([c['service'] for c in pure['mwan3_uci']], ['mwan3'])
        self.assertEqual([c['service'] for c in pure['pbr_rc']], ['pbr'])
        self.assertEqual(pure['mwan3_disabled'], [])
        self.assertEqual([c['service'] for c in pure['both']], ['mwan3', 'pbr'])

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'etc/config').mkdir(parents=True)
            (root / 'etc/init.d').mkdir(parents=True)
            (root / 'etc/rc.d').mkdir(parents=True)
            stub = Path(tmp) / 'lib'
            stub.mkdir()
            (stub / 'uci.uc').write_text(FAKE_UCI)

            # Stock mwan3 config (no globals.enabled) with disabled rc.d and not running must NOT false-positive
            (root / 'etc/init.d/pbr').write_text('#!/bin/sh\n')
            (root / 'etc/init.d/pbr').chmod(0o755)
            (root / 'etc/config/pbr').write_text("config pbr 'config'\n\toption enabled '0'\n")
            (root / 'etc/init.d/mwan3').write_text('#!/bin/sh\n')
            (root / 'etc/init.d/mwan3').chmod(0o755)
            (root / 'etc/config/mwan3').write_text("config globals 'globals'\n\toption mmx_mask '0x3F00'\n")

            res0 = run_ucode(
                'import * as fs from "fs"; import { cursor } from "uci"; '
                'import * as mw from "cortex.multiwan"; '
                'print(sprintf("%J", mw.scan_conflicts(fs, cursor(), getenv("TEST_ROOT"))));',
                extra_libs=(stub,),
                env={'TEST_ROOT': str(root), 'MW_UCI_DIR': str(root / 'etc/config')},
            )
            self.assertEqual(res0.returncode, 0, res0.stderr)
            self.assertEqual(json.loads(res0.stdout), [])

            # Enabling mwan3 via /etc/rc.d/S19mwan3 triggers conflict
            (root / 'etc/rc.d/S19mwan3').write_text('#!/bin/sh\n')
            res = run_ucode(
                'import * as fs from "fs"; import { cursor } from "uci"; '
                'import * as mw from "cortex.multiwan"; '
                'print(sprintf("%J", mw.scan_conflicts(fs, cursor(), getenv("TEST_ROOT"))));',
                extra_libs=(stub,),
                env={'TEST_ROOT': str(root), 'MW_UCI_DIR': str(root / 'etc/config')},
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            found = json.loads(res.stdout)
            self.assertEqual([c['service'] for c in found], ['mwan3'])

            # Stopped + disabled pbr with leftover /dev/shm/pbr.status.json must NOT conflict
            (root / 'dev/shm').mkdir(parents=True)
            (root / 'etc/rc.d/S94pbr').write_text('#!/bin/sh\n')
            for stopped_payload in (
                '{}',
                json.dumps({'running': False, 'status': 'stopped'}),
                json.dumps({'pbr': {'running': False, 'running_nft': False, 'status': 'stopped'}}),
            ):
                (root / 'dev/shm/pbr.status.json').write_text(stopped_payload)
                res_stopped = run_ucode(
                    'import * as fs from "fs"; import { cursor } from "uci"; '
                    'import * as mw from "cortex.multiwan"; '
                    'print(sprintf("%J", mw.scan_conflicts(fs, cursor(), getenv("TEST_ROOT"))));',
                    extra_libs=(stub,),
                    env={'TEST_ROOT': str(root), 'MW_UCI_DIR': str(root / 'etc/config')},
                )
                self.assertEqual(res_stopped.returncode, 0, res_stopped.stderr)
                self.assertEqual([c['service'] for c in json.loads(res_stopped.stdout)], ['mwan3'])

            # Running pbr detected via /dev/shm/pbr.status.json JSON state even when UCI enabled=0
            for running_payload in (
                json.dumps({'running': True}),
                json.dumps({'pbr': {'running': True}}),
                json.dumps({'status': 'running'}),
            ):
                (root / 'dev/shm/pbr.status.json').write_text(running_payload)
                res2 = run_ucode(
                    'import * as fs from "fs"; import { cursor } from "uci"; '
                    'import * as mw from "cortex.multiwan"; '
                    'print(sprintf("%J", mw.scan_conflicts(fs, cursor(), getenv("TEST_ROOT"))));',
                    extra_libs=(stub,),
                    env={'TEST_ROOT': str(root), 'MW_UCI_DIR': str(root / 'etc/config')},
                )
                self.assertEqual(res2.returncode, 0, res2.stderr)
                found2 = json.loads(res2.stdout)
                self.assertEqual([c['service'] for c in found2], ['mwan3', 'pbr'])


class MultiwanDaemonAndTeardownTest(unittest.TestCase):
    def make_env(self):
        if UCODE is None:
            self.skipTest('ucode with fs module unavailable')
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        root = base / 'root'
        conf = root / 'etc/config'
        run_dir = base / 'run'
        stub = base / 'lib'
        bin_dir = base / 'bin'
        for d in (conf, root / 'etc/init.d', root / 'etc/rc.d', run_dir, stub, bin_dir):
            d.mkdir(parents=True)
        (stub / 'uci.uc').write_text(FAKE_UCI)
        (stub / 'ubus.uc').write_text(FAKE_UBUS)

        cmd_log = base / 'cmd.log'
        conntrack = base / 'nf_conntrack'
        ping_state = base / 'ping.json'
        ubus_file = base / 'ubus.json'
        kernel_state = base / 'kernel.json'
        kernel_state.write_text(json.dumps({
            'rules': [
                [0, 'from all lookup local'],
                [2001, 'from all fwmark 0x100/0x3f00 lookup 1'],
                [5270, 'from all lookup 52'],
                [32766, 'from all lookup main'],
            ],
            'routes': {
                '1': ['default via 9.9.9.1 dev eth9'],
            },
            'nft': [],
        }))

        # Stateful BusyBox-strict ip stub (rejects `oif`, `not`, and bare `unreachable`)
        (bin_dir / 'ip').write_text(r"""#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["MW_CMD_LOG"], "a") as f:
    f.write("ip " + " ".join(args) + "\n")
st_path = os.environ["MW_KERNEL_STATE"]
st = json.load(open(st_path))
def fmt_rule(tokens):
    pref = int(tokens[1])
    rest = tokens[2:]
    for t in rest:
        if t in ("oif", "not"):
            sys.stderr.write(f"Error: busybox ip does not support {t}\n")
            sys.exit(1)
    parts = []
    has_from = False
    i = 0
    while i < len(rest):
        tok = rest[i]
        if tok == "from":
            has_from = True
            parts.extend(["from", rest[i + 1]])
            i += 2
        elif tok == "fwmark":
            v, m = rest[i + 1].split("/")
            parts.extend(["fwmark", f"{hex(int(v, 0))}/{hex(int(m, 0))}"])
            i += 2
        elif tok == "type":
            if i + 1 >= len(rest) or rest[i + 1] not in ("unreachable", "blackhole", "prohibit"):
                sys.stderr.write("Error: busybox ip invalid type action\n")
                sys.exit(1)
            # Kernel `ip -4 rule show` prints the action (e.g. `unreachable`) without `type`
            parts.append(rest[i + 1])
            i += 2
        elif tok in ("unreachable", "blackhole", "prohibit"):
            sys.stderr.write(f"Error: busybox ip requires 'type {tok}'\n")
            sys.exit(1)
        else:
            parts.append(tok)
            i += 1
    if not has_from:
        parts = ["from", "all"] + parts
    return [pref, " ".join(parts)]
if args[:3] == ["-4", "rule", "show"]:
    for pref, body in sorted(st["rules"], key=lambda x: x[0]):
        print(f"{pref}:\t{body}")
    sys.exit(0)
if args[:3] == ["-4", "rule", "add"]:
    if os.environ.get("MW_FAIL_IP_RULE") == "1":
        sys.stderr.write("RTNETLINK answers: Operation not supported\n")
        sys.exit(1)
    st["rules"].append(fmt_rule(args[3:]))
    json.dump(st, open(st_path, "w"))
    sys.exit(0)
if args[:3] == ["-4", "rule", "del"]:
    if len(args) == 5 and args[3] == "pref":
        pref = int(args[4])
        for idx, r in enumerate(st["rules"]):
            if r[0] == pref:
                st["rules"].pop(idx)
                break
    else:
        target = fmt_rule(args[3:])
        if target in st["rules"]:
            st["rules"].remove(target)
    json.dump(st, open(st_path, "w"))
    sys.exit(0)
if args[:3] == ["-4", "route", "replace"] and args[3] == "table":
    if os.environ.get("MW_FAIL_IP_ROUTE") == "1":
        sys.stderr.write("RTNETLINK answers: Network is unreachable\n")
        sys.exit(1)
    tbl = args[4]
    st["routes"][tbl] = [" ".join(args[5:])]
    json.dump(st, open(st_path, "w"))
    sys.exit(0)
if args[:3] == ["-4", "route", "show"] and args[3] == "table":
    for line in st["routes"].get(args[4], []):
        print(line)
    sys.exit(0)
if args[:3] == ["-4", "route", "flush"] and args[3] == "table":
    remaining = [line for line in st['routes'].get(args[4], []) if args[5:] and ' '.join(args[5:]) not in line]
    if remaining:
        st['routes'][args[4]] = remaining
    else:
        st['routes'].pop(args[4], None)
    json.dump(st, open(st_path, "w"))
    sys.exit(0)
sys.exit(0)
""")
        (bin_dir / 'nft').write_text(r"""#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["MW_CMD_LOG"], "a") as f:
    f.write("nft " + " ".join(args) + "\n")
st_path = os.environ["MW_KERNEL_STATE"]
st = json.load(open(st_path))
if args[:1] == ["-f"]:
    fail_flag = os.environ.get("MW_FAIL_NFT_ONCE")
    if fail_flag and os.path.exists(fail_flag):
        os.unlink(fail_flag)
        sys.stderr.write("Error: simulated nft failure\n")
        sys.exit(1)
    if os.environ.get("MW_FAIL_NFT") == "1":
        sys.stderr.write("Error: simulated nft failure\n")
        sys.exit(1)
    if "cortex_mwan" not in st["nft"]:
        st["nft"].append("cortex_mwan")
    json.dump(st, open(st_path, "w"))
    sys.exit(0)
if args[:3] == ["list", "table", "inet"]:
    sys.exit(0 if args[3] in st["nft"] else 1)
if args[:3] == ["delete", "table", "inet"]:
    if args[3] in st["nft"]:
        st["nft"].remove(args[3])
    json.dump(st, open(st_path, "w"))
    sys.exit(0)
sys.exit(0)
""")
        (bin_dir / 'logger').write_text(
            '#!/bin/sh\n'
            'echo "logger $*" >> "$MW_CMD_LOG"\n'
            'exit 0\n'
        )
        (bin_dir / 'ping').write_text(
            '#!/usr/bin/env python3\n'
            'import json, os, sys\n'
            'args = sys.argv[1:]\n'
            'dev = args[args.index("-I") + 1]\n'
            'with open(os.environ["MW_CMD_LOG"], "a") as f:\n'
            '    f.write("ping " + " ".join(args) + "\\n")\n'
            'state = json.load(open(os.environ["MW_PING_STATE"]))\n'
            'idx_file = os.environ["MW_PING_IDX"] + "." + dev\n'
            'n = int(open(idx_file).read()) if os.path.exists(idx_file) else 0\n'
            'open(idx_file, "w").write(str(n + 1))\n'
            'seq = state.get(dev, [True])\n'
            'ok = seq[min(n, len(seq) - 1)]\n'
            'if ok:\n'
            '    print("1 packets transmitted, 1 packets received, 0% packet loss")\n'
            '    print("round-trip min/avg/max = 12.4/12.4/12.4 ms")\n'
            '    sys.exit(0)\n'
            'print("1 packets transmitted, 0 packets received, 100% packet loss")\n'
            'sys.exit(1)\n'
        )
        for name in ('ip', 'nft', 'logger', 'ping'):
            (bin_dir / name).chmod(0o755)

        ubus_file.write_text(json.dumps({
            'interface': [
                {
                    'interface': 'wan', 'up': True, 'l3_device': 'eth0',
                    'ipv4-address': [{'address': '1.0.0.2', 'mask': 24}],
                    'route': [{'target': '0.0.0.0', 'mask': 0, 'nexthop': '1.0.0.1'}],
                },
                {
                    'interface': 'wan2', 'up': True, 'l3_device': 'eth1',
                    'ipv4-address': [{'address': '2.0.0.2', 'mask': 24}],
                    'route': [{'target': '0.0.0.0', 'mask': 0, 'nexthop': '2.0.0.1'}],
                },
            ]
        }))
        ping_state.write_text(json.dumps({'eth0': [True], 'eth1': [True]}))

        env = os.environ.copy()
        env.update({
            'PATH': f'{bin_dir}:{env["PATH"]}',
            'MW_CMD_LOG': str(cmd_log),
            'MW_KERNEL_STATE': str(kernel_state),
            'MW_PING_STATE': str(ping_state),
            'MW_PING_IDX': str(base / 'ping.idx'),
            'MW_UBUS_FILE': str(ubus_file),
            'MW_UCI_DIR': str(conf),
            'CORTEX_MULTIWAN_RUNDIR': str(run_dir),
            'CORTEX_MULTIWAN_CONFDIR': str(conf),
            'CORTEX_MULTIWAN_ROOT': str(root),
            'CORTEX_MULTIWAN_CONNTRACK': str(conntrack),
        })
        return base, root, conf, run_dir, stub, cmd_log, conntrack, ping_state, env

    def run_cli(self, arg, stub, env, rounds=None):
        e = env.copy()
        if rounds is not None:
            e['CORTEX_MULTIWAN_ROUNDS'] = str(rounds)
        return subprocess.run(
            [str(UCODE), '-S', *ucode_lib_args(UCODE, (stub,)), str(CLI), arg],
            capture_output=True, text=True, env=e,
        )

    def test_disabled_by_default_runs_no_probes_and_applies_no_rules(self):
        _, _, conf, run_dir, stub, cmd_log, _, _, env = self.make_env()
        (conf / 'cortex-multiwan').write_text(CONFIG.read_text())
        res = self.run_cli('once', stub, env)
        self.assertEqual(res.returncode, 0, res.stderr)
        status = json.loads(res.stdout)
        self.assertEqual(status['mode'], 'off')
        self.assertFalse(status['steering'])
        self.assertIsNone(status['active'])
        log = cmd_log.read_text() if cmd_log.exists() else ''
        self.assertNotIn('ping ', log)
        self.assertNotIn('ip -4 rule add', log)
        self.assertNotIn('nft -f', log)

    def test_failover_and_recovery_rounds_with_conntrack_flush(self):
        _, _, conf, run_dir, stub, cmd_log, conntrack, ping_state, env = self.make_env()
        conntrack.write_text('')
        (conf / 'cortex-multiwan').write_text(
            "config settings 'main'\n"
            "\toption mode 'failover'\n"
            "\tlist target '1.1.1.1'\n"
            "\toption interval '10'\n"
            "\toption down '2'\n"
            "\toption up '2'\n\n"
            "config wan 'wan'\n\toption priority '1'\n\toption enabled '1'\n\n"
            "config wan 'wan2'\n\toption priority '2'\n\toption enabled '1'\n"
        )
        # Round 1: eth0 ok -> active wan
        # Rounds 2-3: eth0 fails twice (down=2) -> fail over to wan2, flush 1.0.0.2
        # Rounds 4-5: eth0 recovers twice (up=2) -> fail back to wan, flush 2.0.0.2
        ping_state.write_text(json.dumps({
            'eth0': [True, False, False, True, True],
            'eth1': [True, True, True, True, True],
        }))
        res = self.run_cli('daemon', stub, env, rounds=5)
        self.assertEqual(res.returncode, 0, res.stderr)
        status = json.loads((run_dir / 'status.json').read_text())
        self.assertTrue(status['steering'])
        self.assertEqual(status['active'], 'wan')
        log = cmd_log.read_text()
        self.assertIn('traffic moved: wan -> wan2', log)
        self.assertIn('traffic moved: wan2 -> wan', log)
        self.assertIn('ip -4 route replace table 201 default via 1.0.0.1 dev eth0 onlink', log)
        self.assertIn('ip -4 rule add pref 32650 fwmark 0x01000000/0x0f000000 lookup 201', log)
        self.assertIn('connections through 1.0.0.2 restarted', log)
        self.assertIn(f'nft -f {run_dir}/nft', log)
        # Last conntrack write was 2.0.0.2 on failback
        self.assertEqual(conntrack.read_text(), '2.0.0.2')

    def test_conflict_refuses_steering_and_logs_warning(self):
        _, root, conf, run_dir, stub, cmd_log, _, _, env = self.make_env()
        (conf / 'cortex-multiwan').write_text(
            "config settings 'main'\n\toption mode 'failover'\n\tlist target '1.1.1.1'\n\n"
            "config wan 'wan'\n\toption priority '1'\n\toption enabled '1'\n\n"
            "config wan 'wan2'\n\toption priority '2'\n\toption enabled '1'\n"
        )
        (root / 'etc/init.d/mwan3').write_text('#!/bin/sh\n')
        (root / 'etc/init.d/mwan3').chmod(0o755)
        (root / 'etc/rc.d/S19mwan3').write_text('#!/bin/sh\n')
        (conf / 'mwan3').write_text("config globals 'globals'\n\toption mmx_mask '0x3F00'\n")
        res = self.run_cli('daemon', stub, env, rounds=1)
        self.assertEqual(res.returncode, 0, res.stderr)
        status = json.loads((run_dir / 'status.json').read_text())
        self.assertFalse(status['steering'])
        self.assertEqual([c['service'] for c in status['conflicts']], ['mwan3'])
        log = cmd_log.read_text()
        self.assertNotIn('ping ', log)
        self.assertNotIn('ip -4 rule add', log)
        self.assertNotIn('nft -f', log)
        self.assertIn('refusing to steer', log)

    def test_stop_never_enabled_preserves_mwan3_and_other_rules(self):
        base, _, _, run_dir, stub, cmd_log, _, _, env = self.make_env()
        kernel_state = base / 'kernel.json'
        before = json.loads(kernel_state.read_text())
        # No applied.json exists (cortex-multiwan was never enabled)
        res = self.run_cli('stop', stub, env)
        self.assertEqual(res.returncode, 0, res.stderr)
        log = cmd_log.read_text()
        self.assertNotIn('ip -4 rule del', log)
        self.assertNotIn('ip -4 route flush', log)
        self.assertIn('nft delete table inet cortex_mwan', log)
        after = json.loads(kernel_state.read_text())
        self.assertEqual(after['rules'], before['rules'])
        self.assertEqual(after['routes'], before['routes'])

    def test_stop_tears_down_only_owned_rules_and_tables_preserving_mwan3_and_tailscale(self):
        base, _, conf, run_dir, stub, cmd_log, _, _, env = self.make_env()
        kernel_state = base / 'kernel.json'
        (conf / 'cortex-multiwan').write_text(
            "config settings 'main'\n\toption mode 'failover'\n\tlist target '1.1.1.1'\n\n"
            "config wan 'wan'\n\toption priority '1'\n\toption enabled '1'\n\n"
            "config wan 'wan2'\n\toption priority '2'\n\toption enabled '1'\n"
        )
        res = self.run_cli('daemon', stub, env, rounds=1)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertTrue((run_dir / 'applied.json').is_file())
        applied = json.loads((run_dir / 'applied.json').read_text())
        self.assertEqual(applied['tables'], ['201', '202'])

        kernel = json.loads(kernel_state.read_text())
        kernel['routes']['201'].append('192.0.2.0/24 dev other')
        kernel_state.write_text(json.dumps(kernel))
        # Run stop in a separate process (simulating service stop / package remove)
        cmd_log.write_text('')
        res2 = self.run_cli('stop', stub, env)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        log = cmd_log.read_text()
        # Deleted by full selector, never bare pref
        self.assertIn('ip -4 rule del pref 32650 fwmark 0x01000000/0x0f000000 lookup 201', log)
        self.assertEqual(json.loads(kernel_state.read_text())['routes']['201'], ['192.0.2.0/24 dev other'])
        self.assertIn('ip -4 route flush table 201 proto 242', log)
        self.assertIn('ip -4 route flush table 202', log)
        self.assertNotIn('ip -4 route flush table 203', log)
        self.assertNotIn('ip -4 route flush table 1\n', log)
        self.assertIn('nft delete table inet cortex_mwan', log)
        self.assertFalse((run_dir / 'status.json').exists())
        self.assertFalse((run_dir / 'nft').exists())
        self.assertFalse((run_dir / 'applied.json').exists())
        after = json.loads(kernel_state.read_text())
        # mwan3 (pref 2001, table 1) and Tailscale (pref 5270) remain untouched
        self.assertEqual(after['rules'], [
            [0, 'from all lookup local'],
            [2001, 'from all fwmark 0x100/0x3f00 lookup 1'],
            [5270, 'from all lookup 52'],
            [32766, 'from all lookup main'],
        ])
        self.assertEqual(after['routes'], {'1': ['default via 9.9.9.1 dev eth9'], '201': ['192.0.2.0/24 dev other']})

    def test_occupied_table_is_not_claimed_before_a_failed_install(self):
        base, _, conf, run_dir, stub, log, _, _, env = self.make_env()
        (conf / 'cortex-multiwan').write_text(
            "config settings 'main'\n\toption mode 'failover'\n\tlist target '1.1.1.1'\n\n"
            "config wan 'wan'\n\toption priority '1'\n\toption enabled '1'\n\n"
            "config wan 'wan2'\n\toption priority '2'\n\toption enabled '1'\n")
        path = base / 'kernel.json'
        kernel = json.loads(path.read_text())
        kernel['routes']['202'] = ['default dev other']
        path.write_text(json.dumps(kernel))
        self.run_cli('daemon', stub, dict(env, MW_FAIL_IP_ROUTE='1'), rounds=1)
        self.assertIn('202', json.loads((run_dir / 'status.json').read_text())['error'])
        self.assertEqual(json.loads(path.read_text())['routes'], kernel['routes'])
        self.assertNotIn('route replace', log.read_text())

    def test_failed_nft_reports_steering_false_and_retries_next_round(self):
        base, _, conf, run_dir, stub, cmd_log, _, _, env = self.make_env()
        (conf / 'cortex-multiwan').write_text(
            "config settings 'main'\n\toption mode 'failover'\n\tlist target '1.1.1.1'\n\n"
            "config wan 'wan'\n\toption priority '1'\n\toption enabled '1'\n\n"
            "config wan 'wan2'\n\toption priority '2'\n\toption enabled '1'\n"
        )
        # Round 1: nft fails -> steering must be false with error, partial rules rolled back
        fail_env = dict(env, MW_FAIL_NFT='1')
        res = self.run_cli('daemon', stub, fail_env, rounds=1)
        self.assertEqual(res.returncode, 0, res.stderr)
        status = json.loads((run_dir / 'status.json').read_text())
        self.assertFalse(status['steering'])
        self.assertIsNone(status['active'])
        self.assertIn('nft failed', status['error'])
        kernel = json.loads((base / 'kernel.json').read_text())
        self.assertNotIn('201', kernel['routes'])

        # Fail once on round 1, succeed on round 2 within a single daemon run
        fail_once = base / 'fail_nft_once'
        fail_once.write_text('1')
        retry_env = dict(env, MW_FAIL_NFT_ONCE=str(fail_once))
        res2 = self.run_cli('daemon', stub, retry_env, rounds=2)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        status2 = json.loads((run_dir / 'status.json').read_text())
        self.assertTrue(status2['steering'])
        self.assertEqual(status2['active'], 'wan')
        self.assertIsNone(status2['error'])

        # ip route and ip rule failures also report steering: false with clear errors
        res_rt = self.run_cli('daemon', stub, dict(env, MW_FAIL_IP_ROUTE='1'), rounds=1)
        self.assertEqual(res_rt.returncode, 0, res_rt.stderr)
        st_rt = json.loads((run_dir / 'status.json').read_text())
        self.assertFalse(st_rt['steering'])
        self.assertIn('ip route failed', st_rt['error'])

        res_rl = self.run_cli('daemon', stub, dict(env, MW_FAIL_IP_RULE='1'), rounds=1)
        self.assertEqual(res_rl.returncode, 0, res_rl.stderr)
        st_rl = json.loads((run_dir / 'status.json').read_text())
        self.assertFalse(st_rl['steering'])
        self.assertIn('ip rule failed', st_rl['error'])

    def test_link_flap_lost_route_is_repaired_without_duplicating_rules(self):
        base, _, conf, run_dir, stub, cmd_log, _, _, env = self.make_env()
        kernel_state = base / 'kernel.json'
        (conf / 'cortex-multiwan').write_text(
            "config settings 'main'\n\toption mode 'failover'\n\tlist target '1.1.1.1'\n\n"
            "config wan 'wan'\n\toption priority '1'\n\toption enabled '1'\n\n"
            "config wan 'wan2'\n\toption priority '2'\n\toption enabled '1'\n"
        )
        # Hook ping to flush table 201 right before round 2 (simulating a kernel link flap)
        flap_flag = base / 'flap_once'
        flap_flag.write_text('1')
        ping_path = base / 'bin/ping'
        ping_src = ping_path.read_text()
        ping_path.write_text(ping_src.replace(
            'open(idx_file, "w").write(str(n + 1))',
            'open(idx_file, "w").write(str(n + 1))\n'
            'ff = os.environ.get("MW_FLAP_ONCE")\n'
            'if ff and os.path.exists(ff) and dev == "eth0" and n == 1:\n'
            '    os.unlink(ff)\n'
            '    ks = json.load(open(os.environ["MW_KERNEL_STATE"]))\n'
            '    ks["routes"].pop("201", None)\n'
            '    json.dump(ks, open(os.environ["MW_KERNEL_STATE"], "w"))'
        ))
        res = self.run_cli('daemon', stub, dict(env, MW_FLAP_ONCE=str(flap_flag)), rounds=2)
        self.assertEqual(res.returncode, 0, res.stderr)
        status = json.loads((run_dir / 'status.json').read_text())
        self.assertTrue(status['steering'])
        log = cmd_log.read_text()
        self.assertIn('kernel routing/nftables state lost: re-applying', log)
        kernel = json.loads(kernel_state.read_text())
        self.assertEqual(kernel['routes']['201'], ['default via 1.0.0.1 dev eth0 onlink proto 242'])
        # Rules must not be duplicated during repair
        rule_tuples = [tuple(r) for r in kernel['rules']]
        self.assertEqual(len(rule_tuples), len(set(rule_tuples)))

    def test_conntrack_absent_does_not_log_restarted_connections(self):
        _, _, conf, run_dir, stub, cmd_log, conntrack, ping_state, env = self.make_env()
        self.assertFalse(conntrack.exists())
        (conf / 'cortex-multiwan').write_text(
            "config settings 'main'\n"
            "\toption mode 'failover'\n"
            "\tlist target '1.1.1.1'\n"
            "\toption down '1'\n"
            "\toption up '1'\n\n"
            "config wan 'wan'\n\toption priority '1'\n\toption enabled '1'\n\n"
            "config wan 'wan2'\n\toption priority '2'\n\toption enabled '1'\n"
        )
        ping_state.write_text(json.dumps({'eth0': [True, False], 'eth1': [True, True]}))
        res = self.run_cli('daemon', stub, env, rounds=2)
        self.assertEqual(res.returncode, 0, res.stderr)
        log = cmd_log.read_text()
        self.assertIn('traffic moved: wan -> wan2', log)
        self.assertNotIn('connections through', log)
        self.assertFalse(conntrack.exists())

    def test_all_enabled_wans_down_uses_type_unreachable_without_reapply(self):
        base, _, conf, run_dir, stub, cmd_log, _, _, env = self.make_env()
        kernel_state = base / 'kernel.json'
        # Verify the BusyBox-strict ip stub rejects bare `unreachable`
        bad_ip = subprocess.run(
            [str(base / 'bin/ip'), '-4', 'rule', 'add', 'pref', '32690', 'unreachable'],
            capture_output=True, text=True, env=env,
        )
        self.assertNotEqual(bad_ip.returncode, 0)
        self.assertIn("requires 'type unreachable'", bad_ip.stderr)
        cmd_log.write_text('')

        # Only idle WAN (wan2, enabled=0) is up; enabled WAN (wan) is down
        (base / 'ubus.json').write_text(json.dumps({
            'interface': [
                {'interface': 'wan', 'up': False, 'l3_device': 'eth0'},
                {
                    'interface': 'wan2', 'up': True, 'l3_device': 'eth1',
                    'ipv4-address': [{'address': '2.0.0.2', 'mask': 24}],
                    'route': [{'target': '0.0.0.0', 'mask': 0, 'nexthop': '2.0.0.1'}],
                },
            ]
        }))
        (conf / 'cortex-multiwan').write_text(
            "config settings 'main'\n\toption mode 'failover'\n\tlist target '1.1.1.1'\n\n"
            "config wan 'wan'\n\toption priority '1'\n\toption enabled '1'\n\n"
            "config wan 'wan2'\n\toption priority '2'\n\toption enabled '0'\n"
        )
        res = self.run_cli('daemon', stub, env, rounds=2)
        self.assertEqual(res.returncode, 0, res.stderr)
        status = json.loads((run_dir / 'status.json').read_text())
        self.assertTrue(status['steering'])
        self.assertIsNone(status['active'])
        self.assertIsNone(status['error'])
        log = cmd_log.read_text()
        self.assertEqual(log.count('ip -4 rule add pref 32690 type unreachable'), 1)
        self.assertNotIn('kernel routing/nftables state lost: re-applying', log)
        kernel = json.loads(kernel_state.read_text())
        self.assertIn([32690, 'from all unreachable'], kernel['rules'])

        # Clean teardown removes the `type unreachable` rule cleanly
        cmd_log.write_text('')
        res2 = self.run_cli('stop', stub, env)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertIn('ip -4 rule del pref 32690 type unreachable', cmd_log.read_text())
        kernel_after = json.loads(kernel_state.read_text())
        self.assertNotIn([32690, 'from all unreachable'], kernel_after['rules'])


class MultiwanRpcdTest(unittest.TestCase):
    def make_rpcd(self):
        if UCODE is None:
            self.skipTest('ucode with fs module unavailable')
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        root = base / 'root'
        conf = root / 'etc/config'
        stub = base / 'lib'
        for d in (conf, root / 'etc/init.d', root / 'etc/rc.d', stub):
            d.mkdir(parents=True)
        (stub / 'uci.uc').write_text(FAKE_UCI)

        init_log = base / 'init.log'
        uci_log = base / 'uci.log'
        init_script = root / 'etc/init.d/cortex-multiwan'
        init_script.write_text(f'#!/bin/sh\necho "init $*" >> "{init_log}"\nexit 0\n')
        init_script.chmod(0o755)

        status_path = base / 'status.json'
        rpcd_copy = base / 'rpcd-cortex-multiwan.uc'
        src = RPCD.read_text()
        src = src.replace("const INIT = '/etc/init.d/cortex-multiwan';", f"const INIT = '{init_script}';")
        src = src.replace("const STATUS_PATH = mw.STATUS_FILE;", f"const STATUS_PATH = '{status_path}';")
        src = src.replace("const ROOT = '';", f"const ROOT = '{root}';")
        src = src.replace("return { 'cortex.multiwan': methods };",
                          "print(sprintf('%J', methods[ARGV[0]].call({ args: json(ARGV[1] ?? '{}') })));")
        rpcd_copy.write_text(src)

        (conf / 'network').write_text(
            "config interface 'loopback'\n\toption proto 'static'\n\n"
            "config interface 'lan'\n\toption proto 'static'\n\n"
            "config interface 'wan'\n\toption proto 'dhcp'\n\n"
            "config interface 'wan6'\n\toption proto 'dhcpv6'\n\n"
            "config interface 'wan2'\n\toption proto 'static'\n\n"
            "config interface 'vpn'\n\toption proto 'wireguard'\n\n"
            "config interface 'pbrwan'\n\toption proto 'dhcp'\n\toption ip4table '10'\n"
        )
        (conf / 'firewall').write_text(
            "config zone 'wan_zone'\n\toption name 'wan'\n"
            "\tlist network 'wan'\n\tlist network 'wan6'\n\tlist network 'wan2'\n"
            "\tlist network 'vpn'\n\tlist network 'pbrwan'\n"
        )
        (conf / 'cortex-multiwan').write_text(CONFIG.read_text())

        env = {
            'MW_UCI_DIR': str(conf),
            'MW_UCI_LOG': str(uci_log),
        }

        def call(method, args=None):
            cmd = [str(UCODE), '-S', *ucode_lib_args(UCODE, (stub,)), str(rpcd_copy), method, json.dumps(args or {})]
            e = os.environ.copy()
            e.update(env)
            res = subprocess.run(cmd, capture_output=True, text=True, env=e)
            self.assertEqual(res.returncode, 0, res.stderr)
            return json.loads(res.stdout)

        return root, conf, status_path, init_log, uci_log, call

    def test_rejects_line_breaks_in_wan_names(self):
        _, _, _, _, uci_log, call = self.make_rpcd()
        for v in ['wan\nx', 'wan\n', '\nwan']:
            res = call('set', {'mode': 'failover', 'wans': [{'name': v, 'enabled': True}]})
            self.assertFalse(res['ok'])
            self.assertIn('bad interface name', res['error'])
        self.assertFalse(uci_log.exists())

    def test_status_defaults_off_and_filters_candidates(self):
        _, _, status_path, _, _, call = self.make_rpcd()
        st = call('status')
        self.assertEqual(st['mode'], 'off')
        self.assertFalse(st['running'])
        self.assertFalse(st['steering'])
        self.assertTrue(st['ipv4_only'])
        self.assertEqual(st['conflicts'], [])
        # Default config has no WANs yet; wan6 (dhcpv6), vpn (wireguard), pbrwan (ip4table) excluded -> wan, wan2
        self.assertEqual(st['candidates'], ['wan', 'wan2'])

        # Fresh status.json while enabled reports running & active
        res = call('set', {'mode': 'failover', 'wans': [{'name': 'wan', 'enabled': True}, {'name': 'wan2', 'enabled': True}]})
        self.assertEqual(res, {'ok': True})
        status_path.write_text(json.dumps({
            'updated': int(time.time()),
            'mode': 'failover',
            'steering': True,
            'active': 'wan',
            'wans': [
                {'name': 'wan', 'up': True, 'device': 'eth0', 'healthy': True, 'rtt': 11.2, 'share': 100},
                {'name': 'wan2', 'up': True, 'device': 'eth1', 'healthy': True, 'rtt': 24.5, 'share': 0},
            ],
        }))
        st2 = call('status')
        self.assertTrue(st2['running'])
        self.assertTrue(st2['steering'])
        self.assertEqual(st2['active'], 'wan')
        self.assertEqual(st2['wans'][0]['rtt'], 11.2)
        self.assertEqual(st2['candidates'], [])

    def test_set_reports_commit_and_service_failures(self):
        root, conf, _, log, _, call = self.make_rpcd()
        (conf / 'commit-fail').touch()
        self.assertFalse(call('set', {'mode': 'off'})['ok'])
        self.assertFalse(log.exists())
        (conf / 'commit-fail').unlink()
        for action in ('enable', 'restart', 'stop', 'disable'):
            (root / 'etc/init.d/cortex-multiwan').write_text(f'#!/bin/sh\n[ "$1" != "{action}" ]\n')
            mode = 'off' if action in ('stop', 'disable') else 'failover'
            self.assertEqual(call('set', {'mode': mode})['error'], action)

    def test_set_validates_inputs_and_lifecycle(self):
        _, _, _, init_log, uci_log, call = self.make_rpcd()
        self.assertFalse(call('set', {'mode': 'balance'})['ok'])
        self.assertFalse(call('set', {'targets': ['not-an-ip']})['ok'])
        self.assertFalse(call('set', {'targets': ['1.1.1.1', '8.8.8.8', '9.9.9.9', '4.2.2.1', '4.2.2.2']})['ok'])
        self.assertFalse(call('set', {'interval': 7})['ok'])
        self.assertFalse(call('set', {'down': 99})['ok'])
        self.assertFalse(call('set', {'wans': [{'name': 'wan'}, {'name': 'wan'}]})['ok'])
        self.assertFalse(call('set', {'wans': [{'name': 'ghost'}]})['ok'])
        self.assertFalse(call('set', {'wans': [{'name': 'loopback'}]})['ok'])
        self.assertFalse(call('set', {'wans': [{'name': 'lan'}]})['ok'])
        self.assertFalse(call('set', {'wans': [{'name': 'wan6'}]})['ok'])
        self.assertFalse(call('set', {'wans': [{'name': 'vpn'}]})['ok'])
        self.assertFalse(call('set', {'wans': [{'name': 'pbrwan'}]})['ok'])
        self.assertFalse(uci_log.exists())

        ok = call('set', {'mode': 'failover', 'interval': 20, 'targets': ['1.1.1.1', '9.9.9.9'],
                          'wans': [{'name': 'wan2', 'enabled': True}, {'name': 'wan', 'enabled': False}]})
        self.assertEqual(ok, {'ok': True})
        log = init_log.read_text()
        self.assertIn('init enable', log)
        self.assertIn('init restart', log)

        init_log.unlink()
        off = call('set', {'mode': 'off'})
        self.assertEqual(off, {'ok': True})
        log = init_log.read_text()
        self.assertIn('init stop', log)
        self.assertIn('init disable', log)

    def test_set_refuses_failover_when_pbr_or_mwan3_enabled_but_allows_off(self):
        root, conf, _, init_log, uci_log, call = self.make_rpcd()
        (root / 'etc/init.d/pbr').write_text('#!/bin/sh\n')
        (root / 'etc/init.d/pbr').chmod(0o755)
        (conf / 'pbr').write_text("config pbr 'config'\n\toption enabled '1'\n")

        blocked = call('set', {'mode': 'failover'})
        self.assertFalse(blocked['ok'])
        self.assertIn('pbr', blocked['error'])
        self.assertEqual([c['service'] for c in blocked['conflicts']], ['pbr'])
        self.assertFalse(uci_log.exists())
        self.assertFalse(init_log.exists())

        # Turning off is always permitted even during a conflict
        off = call('set', {'mode': 'off'})
        self.assertEqual(off, {'ok': True})
        self.assertIn('init stop', init_log.read_text())


class MultiwanHookTest(unittest.TestCase):
    def make_root(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        root = base / 'root'
        log = base / 'log'
        log.mkdir()
        for rel in ('etc/init.d', 'etc/config', 'tmp/luci-modulecache', 'etc/rc.d'):
            (root / rel).mkdir(parents=True, exist_ok=True)
        for name in ('cortex-multiwan', 'rpcd'):
            script = root / 'etc/init.d' / name
            script.write_text(f'#!/bin/sh\necho "{name} $*" >> "$PILOT_TEST_LOG/init.log"\nexit 0\n')
            script.chmod(0o755)
        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(root),
            'PILOT_TEST_LOG': str(log),
            'EASYWRT_PILOT_LIB': str(ROOT / 'packaging/pilot/hook-lib.sh'),
        })
        env.pop('IPKG_INSTROOT', None)
        return root, log, env

    def run_hook(self, action, env):
        e = env.copy()
        e['EASYWRT_PILOT_ACTION'] = action
        return subprocess.run(['/bin/sh', str(HOOK)], env=e, capture_output=True, text=True)

    def test_fresh_install_does_not_enable_and_opt_in_config_preserves_across_remove(self):
        root, log, env = self.make_root()
        cfg = root / 'etc/config/cortex-multiwan'
        cfg.write_text(CONFIG.read_text())
        res = self.run_hook('install', env)
        self.assertEqual(res.returncode, 0, res.stderr)
        init_log = (log / 'init.log').read_text()
        self.assertNotIn('cortex-multiwan enable', init_log)
        self.assertNotIn('cortex-multiwan restart', init_log)
        self.assertIn('rpcd reload', init_log)

        # User opts in to failover -> upgrade/install enables and restarts
        opt_in = CONFIG.read_text().replace("option mode 'off'", "option mode 'failover'")
        cfg.write_text(opt_in)
        res = self.run_hook('upgrade', env)
        self.assertEqual(res.returncode, 0, res.stderr)
        init_log = (log / 'init.log').read_text()
        self.assertIn('cortex-multiwan enable', init_log)
        self.assertIn('cortex-multiwan restart', init_log)

        # Remove stops, disables, and preserves config; post-remove restores it if missing
        res = self.run_hook('remove', env)
        self.assertEqual(res.returncode, 0, res.stderr)
        init_log = (log / 'init.log').read_text()
        self.assertIn('cortex-multiwan stop', init_log)
        self.assertIn('cortex-multiwan disable', init_log)
        cfg.unlink()
        res = self.run_hook('post-remove', env)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(cfg.read_text(), opt_in)


if __name__ == '__main__':
    unittest.main()
