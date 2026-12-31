"""Host tests for uSteer ownership, consent, snapshots and safe mutations."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
OWNERSHIP = OVERLAY / 'usr/share/ucode/cortex/service_ownership.uc'
LIFECYCLE = OVERLAY / 'usr/share/ucode/cortex/usteer_lifecycle.uc'

BINS = [p / 'ucode' for p in sorted((ROOT / '.work').glob('ctest*'))
        if (p / 'ucode').is_file() and (p / 'fs.so').is_file()]
if shutil.which('ucode'):
    BINS.append(Path(shutil.which('ucode')))
# Prefer the newest local build; older builds may not compile every module.
BINS = sorted(set(BINS), key=lambda p: p.parent.name)
BIN = BINS[-1] if BINS else None

FAKE_CURSOR = r'''
function parse_uci_file(path) {
	let real = require('fs');
	let text = null;
	try { text = real.readfile(path); } catch (e) { text = null; }
	if (text == null) return null;
	let sections = [], cur = null;
	for (let raw in split(text, '\n')) {
		let line = trim(raw);
		if (!line || substr(line, 0, 1) == '#') continue;
		let tokens = [], i = 0, n = length(line);
		while (i < n) {
			while (i < n && (substr(line, i, 1) == ' ' || substr(line, i, 1) == '\t')) i++;
			if (i >= n || substr(line, i, 1) == '#') break;
			let ch = substr(line, i, 1);
			if (ch == "'" || ch == '"') {
				let quote = ch, buf = '';
				i++;
				while (i < n && substr(line, i, 1) != quote) {
					if (substr(line, i, 1) == '\\' && i + 1 < n) i++;
					buf += substr(line, i, 1);
					i++;
				}
				i++;
				push(tokens, buf);
			} else {
				let start = i;
				while (i < n && substr(line, i, 1) != ' ' && substr(line, i, 1) != '\t' && substr(line, i, 1) != '#') i++;
				push(tokens, substr(line, start, i - start));
			}
		}
		if (!length(tokens)) continue;
		if (tokens[0] == 'config') {
			cur = { type: tokens[1], name: length(tokens) > 2 ? tokens[2] : sprintf('cfg%02d', length(sections)), items: [] };
			push(sections, cur);
		} else if ((tokens[0] == 'option' || tokens[0] == 'list') && cur && length(tokens) == 3) {
			push(cur.items, { kind: tokens[0], key: tokens[1], val: tokens[2] });
		}
	}
	return sections;
}
function write_uci_file(path, sections) {
	let real = require('fs');
	let out = '';
	for (let s in sections) {
		out += "config " + s.type + " '" + s.name + "'\n";
		for (let it in s.items)
			out += "\t" + it.kind + " " + it.key + " '" + it.val + "'\n";
		out += '\n';
	}
	real.writefile(path, out);
}
function section_obj(s) {
	let out = { '.type': s.type, '.name': s.name };
	for (let it in s.items) {
		if (it.kind == 'list') {
			if (type(out[it.key]) != 'array') out[it.key] = [];
			push(out[it.key], it.val);
		} else out[it.key] = it.val;
	}
	return out;
}
function cursor(dir) {
	let real = require('fs');
	function load_file(name) { return parse_uci_file(dir + '/' + name); }
	function save(name, sections) { write_uci_file(dir + '/' + name, sections); }
	function find(sections, name) {
		for (let s in sections) if (s.name == name) return s;
		return null;
	}
	return {
		load: function(name) { return load_file(name) != null; },
		foreach: function(name, type, cb) {
			let sections = load_file(name);
			if (sections == null) return;
			for (let s in sections) if (s.type == type) cb(section_obj(s));
		},
		get: function(name, section, option) {
			let sections = load_file(name);
			if (sections == null) return null;
			let s = find(sections, section);
			if (!s) return null;
			if (option == null) return s.type;
			let vals = [];
			for (let it in s.items) if (it.key == option) push(vals, it.val);
			if (!length(vals)) return null;
			return vals[0];
		},
		set: function(name, section, key, value) {
			let sections = load_file(name) ?? [];
			let s = find(sections, section);
			if (value == null) {
				if (!s) { s = { type: key, name: section, items: [] }; push(sections, s); save(name, sections); }
				return true;
			}
			if (!s) { s = { type: name == 'usteer' ? 'usteer' : section, name: section, items: [] }; push(sections, s); }
			let kept = [];
			for (let it in s.items) if (it.key != key) push(kept, it);
			s.items = kept;
			if (type(value) == 'array') {
				for (let v in value) push(s.items, { kind: 'list', key: key, val: '' + v });
			} else {
				push(s.items, { kind: 'option', key: key, val: '' + value });
			}
			save(name, sections);
			return true;
		},
		delete: function(name, section) {
			let sections = load_file(name) ?? [], kept = [];
			for (let s in sections) if (s.name != section) push(kept, s);
			save(name, kept);
			return true;
		},
		commit: function(name) { return true; }
	};
}
'''


def rewrite(src, mapping):
    ordered = sorted(mapping.items(), key=lambda kv: -len(kv[0]))
    for i, (old, _) in enumerate(ordered):
        src = src.replace(old, f'__EWPATH_{i}__')
    for i, (_, new) in enumerate(ordered):
        src = src.replace(f'__EWPATH_{i}__', new)
    return src


class Fixture:
    def __init__(self, tmp, external=False, manager=True, wireless=True, dawn=False, init=True):
        self.root = Path(tmp)
        self.config = self.root / 'etc/config'
        self.etc = self.root / 'etc'
        self.bin = self.root / 'bin'
        self.log = self.root / 'log'
        self.tmpdir = self.root / 'tmp'
        for d in (self.config, self.bin, self.log, self.tmpdir, self.etc / 'init.d',
                  self.root / 'usr/bin', self.root / 'usr/sbin', self.root / 'overlay',
                  self.root / 'rc.d'):
            d.mkdir(parents=True, exist_ok=True)
        self.usteer_cfg = self.config / 'usteer'
        self.wireless_cfg = self.config / 'wireless'
        self.init = self.etc / 'init.d/usteer'
        self.state = self.etc / 'easywrt/service-ownership.json'
        self.tx = self.etc / 'easywrt/transactions/usteer.json'
        self.mutation_log = self.log / 'mutation.log'
        self.init_log = self.log / 'init.log'
        self.marker = self.root / 'pkg-installed'

        self._write_tools(manager)
        if wireless:
            self.wireless_cfg.write_text(
                "config wifi-device 'radio0'\n\toption band '2g'\n\toption disabled '0'\n\n"
                "config wifi-device 'radio1'\n\toption band '5g'\n\toption disabled '0'\n\n"
                "config wifi-iface 'default_radio0'\n\toption device 'radio0'\n\toption mode 'ap'\n"
                "\toption ssid 'Home'\n\toption network 'lan'\n\toption encryption 'psk2'\n"
                "\toption key 'secret'\n\toption ieee80211r '1'\n\toption ieee80211k '0'\n"
                "\toption bss_transition '0'\n\n"
                "config wifi-iface 'default_radio1'\n\toption device 'radio1'\n\toption mode 'ap'\n"
                "\toption ssid 'Home'\n\toption network 'lan'\n\toption encryption 'psk2'\n"
                "\toption key 'secret'\n\toption ieee80211r '1'\n\n"
                "config wifi-iface 'guest'\n\toption device 'radio0'\n\toption mode 'ap'\n"
                "\toption ssid 'Guest'\n\toption network 'guest'\n")
        if external:
            self.usteer_cfg.write_text(
                "config usteer 'usteer'\n\toption enabled '0'\n\toption network 'lan'\n"
                "\toption roam_scan_snr '-68'\n\toption custom_keep 'yes'\n")
            if init:
                self._make_init()
        if dawn:
            (self.config / 'dawn').write_text("config dawn 'dawn'\n\toption enabled '1'\n")
        self.mod = self.root / 'mod'
        (self.mod / 'cortex').mkdir(parents=True)
        paths = {
            '/etc/easywrt/service-ownership.json': str(self.state),
            '/etc/easywrt/backups': str(self.etc / 'easywrt/backups'),
            '/etc/easywrt/transactions': str(self.etc / 'easywrt/transactions'),
            '/etc/config/': str(self.config) + '/',
            '/etc/adguardhome/': str(self.etc / 'adguardhome') + '/',
            '/etc/easywrt-protection': str(self.etc / 'easywrt-protection'),
            '/etc/init.d/adguardhome': str(self.etc / 'init.d/adguardhome'),
            '/usr/bin/AdGuardHome': str(self.root / 'usr/bin/AdGuardHome'),
            '/etc/init.d/usteer': str(self.init),
            '/usr/sbin/usteer': str(self.root / 'usr/sbin/usteer'),
            '/sbin/wifi': str(self.bin / 'wifi'),
        }
        own_src = rewrite(OWNERSHIP.read_text(), paths)
        (self.mod / 'cortex/service_ownership.uc').write_text(own_src)
        lc_paths = {
            '/etc/config/usteer': str(self.usteer_cfg),
            '/etc/config/wireless': str(self.wireless_cfg),
            '/etc/config': str(self.config),
            '/etc/init.d/usteer': str(self.init),
            '/sbin/wifi': str(self.bin / 'wifi'),
            '/etc/rc.d/': str(self.root / 'rc.d') + '/',
            '/etc/easywrt/offline': str(self.etc / 'easywrt/offline'),
            '/overlay': str(self.root / 'overlay'),
            '/tmp': str(self.tmpdir),
            '/usr/bin/apk': str(self.bin / 'apk'),
            '/bin/apk': str(self.bin / 'apk'),
            '/bin/opkg': str(self.bin / 'opkg'),
            '/usr/bin/opkg': str(self.bin / 'opkg'),
            '/bin/df': str(self.bin / 'df'),
            '/usr/bin/df': str(self.bin / 'df'),
        }
        lc_src = rewrite(LIFECYCLE.read_text(), lc_paths)
        lc_src = lc_src.replace("import { cursor } from 'uci';", FAKE_CURSOR)
        (self.mod / 'cortex/usteer_lifecycle.uc').write_text(lc_src)
        self.harness = self.root / 'harness.uc'
        self.harness.write_text(
            "'use strict';\n"
            "import * as lc from 'cortex.usteer_lifecycle';\n"
            "let method = ARGV[0];\n"
            "let a = json(ARGV[1] ?? '{}');\n"
            "let r;\n"
            "if (method == 'detect') r = lc.detect();\n"
            "else if (method == 'review') r = lc.review(a.action, a.choice, a.options);\n"
            "else if (method == 'apply') r = lc.apply(a.action, a.choice, a.options);\n"
            "else r = { error: 'method' };\n"
            "print(sprintf('%J\\n', r));\n")

    def _write_tools(self, manager):
        if manager:
            apk = self.bin / 'apk'
            apk.write_text(f'''#!/bin/sh
echo "apk $*" >> "{self.mutation_log}"
case "$1" in
  add)
    [ "$2" = "usteer" ] || exit 9
    if [ ! -f "{self.usteer_cfg}" ]; then
      printf "config usteer 'usteer'\\n\\toption enabled '0'\\n\\toption network 'lan'\\n" > "{self.usteer_cfg}"
    fi
    printf '#!/bin/sh\necho "usteer $*" >> "{self.init_log}"\nif [ "$1" = "running" ]; then test -f "{self.root}/running"; exit $?; fi\nif [ "${{FAKE_USTEER_FAIL:-0}}" = "1" ]; then exit 1; fi\ncase " ${{FAKE_USTEER_FAIL_ACTIONS:-}} " in *" $1 "*) exit 1 ;; esac\ncase "$1" in start) : > "{self.root}/running" ;; stop) rm -f "{self.root}/running" ;; enable) : > "{self.root}/rc.d/S95usteer" ;; disable) rm -f "{self.root}/rc.d/S95usteer" ;; esac\nexit 0\n' > "{self.init}"
    chmod 755 "{self.init}"
    : > "{self.marker}"
    exit 0 ;;
  del)
    [ "$2" = "usteer" ] || exit 9
    [ "${{FAKE_APK_DEL_FAIL:-0}}" = "1" ] && exit 1
    rm -f "{self.marker}" "{self.init}"
    exit 0 ;;
  info)
    [ "$2" = "-e" ] && [ "$3" = "usteer" ] && [ -e "{self.marker}" ] && exit 0
    exit 1 ;;
esac
exit 1
''')
            apk.chmod(0o755)
            opkg = self.bin / 'opkg'
            opkg.write_text(f'#!/bin/sh\necho "opkg $*" >> "{self.mutation_log}"\nexit 1\n')
            opkg.chmod(0o755)
        wifi = self.bin / 'wifi'
        wifi.write_text(f'#!/bin/sh\necho "wifi $*" >> "{self.init_log}"\nexit ${{FAKE_WIFI_FAIL:-0}}\n')
        wifi.chmod(0o755)
        df = self.bin / 'df'
        df.write_text('#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\n'
                      'echo "/dev/root 100000 1000 ${FAKE_FREE_KB:-99000} 1% /"\n')
        df.chmod(0o755)

    def _make_init(self):
        self.init.write_text(f'''#!/bin/sh
echo "usteer $*" >> "{self.init_log}"
if [ "$1" = "running" ]; then test -f "{self.root}/running"; exit $?; fi
if [ "${{FAKE_USTEER_FAIL:-0}}" = "1" ]; then exit 1; fi
case " ${{FAKE_USTEER_FAIL_ACTIONS:-}} " in *" $1 "*) exit 1 ;; esac
case "$1" in
  start) : > "{self.root}/running" ;;
  stop) rm -f "{self.root}/running" ;;
  enable) : > "{self.root}/rc.d/S95usteer" ;;
  disable) rm -f "{self.root}/rc.d/S95usteer" ;;
esac
exit 0
''')
        self.init.chmod(0o755)

    def set_service(self, running=None, enabled=None):
        if running is not None:
            marker = self.root / 'running'
            if running: marker.write_text('1')
            elif marker.exists(): marker.unlink()
        if enabled is not None:
            link = self.root / 'rc.d/S95usteer'
            if enabled: link.write_text('1')
            elif link.exists(): link.unlink()

    def run(self, method, action=None, choice=None, options=None, env=None):
        payload = {'action': action, 'choice': choice, 'options': options}
        run_env = os.environ.copy()
        if env:
            run_env.update(env)
        cmd = [str(BIN), '-L', str(BIN.parent / '*.so'),
               '-L', str(self.mod / '*.uc'), str(self.harness), method, json.dumps(payload)]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=20, env=run_env)
        if res.returncode != 0:
            raise AssertionError(f'{method} failed rc={res.returncode}: {res.stderr}')
        return json.loads(res.stdout.strip().splitlines()[-1])

    def review(self, action, choice=None, options=None):
        return self.run('review', action, choice, options)

    def apply(self, action, choice=None, options=None, env=None):
        return self.run('apply', action, choice, options, env=env)

    def init_calls(self):
        return self.init_log.read_text() if self.init_log.exists() else ''

    def mutations(self):
        return self.mutation_log.read_text() if self.mutation_log.exists() else ''


@unittest.skipUnless(BIN, 'requires a local ucode build with fs.so')
class UsteerLifecycleTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name

    def test_fresh_install_managed_after_consent_and_fixed_package_call(self):
        fx = Fixture(self.tmp)
        d = fx.run('detect')
        self.assertEqual(d['ownership']['mode'], 'unknown')
        self.assertFalse(d['detected']['present'])
        self.assertTrue(d['setup'])
        self.assertFalse(d['ready'])

        r = fx.review('install')
        self.assertTrue(r['can_apply'])
        self.assertTrue(r['requires_confirm'])
        self.assertEqual(r['ownership'], {'mode': 'unknown', 'origin': None})
        self.assertEqual(fx.apply('install', options={'confirm': False})['error'], 'confirmation_required')
        self.assertFalse(fx.usteer_cfg.exists())

        res = fx.apply('install', 'managed', {'confirm': True})
        self.assertTrue(res['ok'], res)
        self.assertEqual(res['ownership'], {'mode': 'managed', 'origin': 'install'})
        self.assertEqual(fx.mutations().strip().splitlines(), ['apk info -e usteer', 'apk add usteer'])
        self.assertTrue(fx.usteer_cfg.exists())
        self.assertTrue(fx.tx.exists())
        d = fx.run('detect')
        self.assertEqual(d['ownership'], {'mode': 'managed', 'origin': 'install'})
        self.assertTrue(d['ready'])
        self.assertFalse(d['setup'])

    def test_existing_service_requires_import_or_connect_not_install(self):
        fx = Fixture(self.tmp, external=True)
        cfg_before = fx.usteer_cfg.read_text()
        wl_before = fx.wireless_cfg.read_text()
        init_before = fx.init.read_text()
        d = fx.run('detect')
        self.assertEqual(d['ownership']['mode'], 'external')
        self.assertTrue(d['detected']['present'])

        r = fx.review('install')
        self.assertFalse(r['can_apply'])
        self.assertIn('existing', r['reason'].lower())
        res = fx.apply('install', options={'confirm': True})
        self.assertEqual(res['error'], 'blocked')
        self.assertEqual(fx.mutations(), '')
        self.assertEqual(fx.usteer_cfg.read_text(), cfg_before)

        c = fx.apply('connect', 'connect', {'confirm': True})
        self.assertTrue(c['ok'], c)
        self.assertEqual(c['ownership'], {'mode': 'connected', 'origin': 'connect'})
        self.assertEqual(fx.usteer_cfg.read_text(), cfg_before)
        self.assertEqual(fx.wireless_cfg.read_text(), wl_before)
        self.assertEqual(fx.init.read_text(), init_before)
        self.assertEqual(fx.init_calls(), '')
        self.assertEqual(fx.mutations(), '')

        dc = fx.apply('disconnect', 'disconnect', {'confirm': True})
        self.assertTrue(dc['ok'], dc)
        self.assertEqual(dc['ownership']['mode'], 'external')
        self.assertEqual(fx.usteer_cfg.read_text(), cfg_before)
        self.assertEqual(fx.init_calls(), '')

        imp = fx.apply('import', 'import', {'confirm': True})
        self.assertTrue(imp['ok'], imp)
        self.assertEqual(imp['ownership'], {'mode': 'managed', 'origin': 'import'})
        self.assertEqual(fx.usteer_cfg.read_text(), cfg_before)
        self.assertEqual(fx.wireless_cfg.read_text(), wl_before)
        self.assertEqual(fx.init_calls(), '')
        self.assertTrue(imp['result']['snapshot'])

    def test_finished_transactions_record_completed_marker(self):
        fx = Fixture(self.tmp, external=True)
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        self.assertIs(json.loads(fx.tx.read_text()).get('completed'), True)
        self.assertTrue(fx.apply('configure', 'configure',
            {'network': 'Home', 'confirm_coordination': True, 'confirm': True})['ok'])
        self.assertIs(json.loads(fx.tx.read_text()).get('completed'), True)
        self.assertTrue(fx.apply('restore', 'restore', {'confirm': True})['ok'])
        self.assertIs(json.loads(fx.tx.read_text()).get('completed'), True)
        self.assertTrue(fx.apply('remove', options={'confirm': True})['ok'])
        self.assertFalse(fx.tx.exists())

        fx2 = Fixture(self.tmp + '/installed')
        self.assertTrue(fx2.apply('install', options={'confirm': True})['ok'])
        self.assertIs(json.loads(fx2.tx.read_text()).get('completed'), True)

    def test_saved_config_alone_is_not_ownership_and_unknown_state_stays_external(self):
        fx = Fixture(self.tmp, external=True)
        # A saved EasyWRT panel marker/account is not ownership proof.
        private = fx.etc / 'easywrt-protection'
        private.mkdir(parents=True, mode=0o700)
        (private / 'access.json').write_text('{"user":"easywrt_x","password":"x"}')
        (private / 'access.json').chmod(0o600)
        d = fx.run('detect')
        self.assertEqual(d['ownership']['mode'], 'external')
        self.assertFalse(d['ready'])
        r = fx.review('configure', 'configure', {'network': 'Home', 'confirm_coordination': True})
        self.assertFalse(r['can_apply'])
        self.assertIn('import', r['reason'].lower())
        res = fx.apply('remove', options={'confirm': True})
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'blocked')
        self.assertEqual(fx.init_calls(), '')

    def test_dawn_conflict_blocks_install_and_configure(self):
        fx = Fixture(self.tmp, dawn=True)
        r = fx.review('install')
        self.assertFalse(r['can_apply'])
        self.assertIn('DAWN', r['reason'])
        self.assertFalse(fx.apply('install', options={'confirm': True})['ok'])
        self.assertFalse(fx.usteer_cfg.exists())

        fx2 = Fixture(self.tmp + '/b', external=True, dawn=True)
        self.assertTrue(fx2.apply('import', 'import', {'confirm': True})['ok'])
        before = fx2.usteer_cfg.read_text()
        r = fx2.review('configure', 'configure', {'network': 'Home', 'confirm_coordination': True})
        self.assertFalse(r['can_apply'])
        self.assertIn('DAWN', r['reason'])
        res = fx2.apply('configure', 'configure', {'network': 'Home', 'confirm_coordination': True, 'confirm': True})
        self.assertFalse(res['ok'])
        self.assertEqual(fx2.usteer_cfg.read_text(), before)
        self.assertEqual(fx2.init_calls(), '')

    def test_install_gated_without_manager_or_storage(self):
        fx = Fixture(self.tmp + '/a', manager=False)
        r = fx.review('install')
        self.assertFalse(r['can_apply'])
        self.assertIn('package manager', r['reason'])
        self.assertFalse(fx.apply('install', options={'confirm': True})['ok'])
        self.assertFalse(fx.usteer_cfg.exists())

        fx2 = Fixture(self.tmp + '/b')
        r = fx2.review('install')
        self.assertTrue(r['can_apply'])
        res = fx2.apply('install', options={'confirm': True}, env={'FAKE_FREE_KB': '100'})
        self.assertEqual(res['error'], 'blocked')
        self.assertIn('space', res['reason'].lower())
        self.assertEqual(fx2.mutations(), '')

        fx3 = Fixture(self.tmp + '/c')
        offline = fx3.etc / 'easywrt/offline'
        offline.parent.mkdir(parents=True, exist_ok=True)
        offline.write_text('1')
        r = fx3.review('install')
        self.assertFalse(r['can_apply'])
        self.assertIn('offline', r['reason'].lower())

    def test_configure_requires_eligible_network_consent_and_preserves_80211r_unrelated(self):
        fx = Fixture(self.tmp, external=True)
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        base_cfg = fx.usteer_cfg.read_text()
        base_wl = fx.wireless_cfg.read_text()

        for opts, word in (
            ({'confirm_coordination': True}, 'network'),
            ({'network': 'Missing', 'confirm_coordination': True}, 'network'),
            ({'network': 'Guest', 'confirm_coordination': True}, 'main LAN'),
            ({'network': 'Home'}, 'coordinate'),
        ):
            r = fx.review('configure', 'configure', opts)
            self.assertFalse(r['can_apply'], opts)
            self.assertIn(word.lower(), r['reason'].lower())
        self.assertEqual(fx.apply('configure', 'configure',
            {'network': 'Home', 'confirm_coordination': True, 'confirm': False})['error'], 'confirmation_required')
        self.assertEqual(fx.usteer_cfg.read_text(), base_cfg)
        self.assertEqual(fx.wireless_cfg.read_text(), base_wl)
        self.assertEqual(fx.init_calls(), '')

        res = fx.apply('configure', 'configure',
                       {'network': 'Home', 'confirm_coordination': True, 'confirm': True,
                        'neighbors': True, 'transitions': True})
        self.assertTrue(res['ok'], res)
        cfg = fx.usteer_cfg.read_text()
        self.assertIn("option enabled '1'", cfg)
        self.assertIn("option network 'lan'", cfg)
        self.assertIn("list ssid_list 'Home'", cfg)
        self.assertIn("option roam_scan_snr '-68'", cfg)
        self.assertIn("option custom_keep 'yes'", cfg)
        wl = fx.wireless_cfg.read_text()
        self.assertEqual(wl.count("option ieee80211r '1'"), 2)
        self.assertEqual(wl.count("option ieee80211k '1'"), 2)
        self.assertEqual(wl.count("option bss_transition '1'"), 2)
        self.assertIn("option ssid 'Guest'", wl)
        self.assertIn("option key 'secret'", wl)
        self.assertIn('reload', fx.init_calls())

        rem = fx.apply('remove', options={'confirm': True})
        self.assertTrue(rem['ok'], rem)
        self.assertEqual(fx.usteer_cfg.read_text(), base_cfg)
        self.assertEqual(fx.wireless_cfg.read_text(), base_wl)
        self.assertEqual(rem['ownership']['mode'], 'external')
        self.assertEqual(fx.init_calls().strip(), 'wifi reload\nusteer running\nusteer reload\nwifi reload')  # import remove restores config and reloads Wi-Fi only

    def test_configure_applies_allowlisted_tuning_and_preserves_unrelated(self):
        fx = Fixture(self.tmp, external=True)
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        bad = fx.review('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True,
            'settings': {'roam_scan_snr': '-68', 'roam_trigger_snr': '-50'}
        })
        self.assertFalse(bad['can_apply'])
        self.assertIn('trigger', bad['reason'].lower())
        bad2 = fx.review('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True,
            'settings': {'roam_kick_delay': '5'}
        })
        self.assertFalse(bad2['can_apply'])
        res = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'neighbors': False, 'transitions': True,
            'settings': {
                'roam_scan_snr': '-60', 'signal_diff_threshold': '6',
                'roam_trigger_snr': '-67', 'roam_kick_delay': '3000',
                'min_snr': '-80', 'band_steering_min_snr': '-50',
                'band_steering_interval': '30000', 'local_mode': '0'
            }
        })
        self.assertTrue(res['ok'], res)
        cfg = fx.usteer_cfg.read_text()
        for line in ("option roam_scan_snr '-60'", "option signal_diff_threshold '6'",
                     "option roam_trigger_snr '-67'", "option roam_kick_delay '3000'",
                     "option min_snr '-80'", "option band_steering_min_snr '-50'",
                     "option band_steering_interval '30000'", "option local_mode '0'",
                     "option custom_keep 'yes'"):
            self.assertIn(line, cfg)
        wl = fx.wireless_cfg.read_text()
        self.assertEqual(wl.count("option ieee80211r '1'"), 2)
        self.assertEqual(wl.count("option ieee80211k '0'"), 2)
        self.assertEqual(wl.count("option bss_transition '1'"), 2)
        self.assertIn("option ssid 'Guest'", wl)

    def test_configure_reload_failures_rollback_and_do_not_report_success(self):
        fx = Fixture(self.tmp, external=True)
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        base_cfg = fx.usteer_cfg.read_text()
        base_wl = fx.wireless_cfg.read_text()
        res = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'neighbors': True, 'transitions': True,
            'settings': {'roam_scan_snr': '-60'}
        }, env={'FAKE_WIFI_FAIL': '1'})
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'wireless_reload')
        self.assertEqual(fx.usteer_cfg.read_text(), base_cfg)
        self.assertEqual(fx.wireless_cfg.read_text(), base_wl)
        res2 = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'settings': {'roam_scan_snr': '-60'}
        }, env={'FAKE_USTEER_FAIL': '1'})
        self.assertFalse(res2['ok'])
        self.assertEqual(res2['error'], 'service_reload')
        self.assertEqual(fx.usteer_cfg.read_text(), base_cfg)
        self.assertEqual(fx.wireless_cfg.read_text(), base_wl)
        fx_ok = Fixture(self.tmp + '/ok', external=True)
        self.assertTrue(fx_ok.apply('import', 'import', {'confirm': True})['ok'])
        ok = fx_ok.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'settings': {'roam_scan_snr': '-60'}
        })
        self.assertTrue(ok['ok'], ok)
        self.assertFalse(ok['result']['wireless_reloaded'])
        self.assertNotIn('wifi reload', fx_ok.init_calls())

    def test_remove_restores_owned_changes_only_and_preserves_external_changes(self):
        fx = Fixture(self.tmp, external=True)
        baseline_cfg = fx.usteer_cfg.read_text()
        baseline_wl = fx.wireless_cfg.read_text()
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        self.assertTrue(fx.apply('configure', 'configure',
            {'network': 'Home', 'confirm_coordination': True, 'confirm': True})['ok'])
        # External edit after EasyWRT changes must not be overwritten.
        fx.usteer_cfg.write_text(fx.usteer_cfg.read_text() + "\toption external_edit 'keep'\n")
        changed = fx.usteer_cfg.read_text()
        rem = fx.apply('remove', options={'confirm': True})
        self.assertTrue(rem['ok'], rem)
        self.assertTrue(rem['result']['preserved_external'])
        self.assertFalse(rem['result']['restored'])
        self.assertEqual(fx.usteer_cfg.read_text(), changed)
        self.assertEqual(rem['ownership']['mode'], 'external')
        self.assertIn("option external_edit 'keep'", fx.usteer_cfg.read_text())
        # External service was imported, never stopped or deleted.
        self.assertNotIn('stop', fx.init_calls())
        self.assertNotIn('disable', fx.init_calls())
        self.assertEqual(fx.mutations(), '')

        # A clean owned change restores the baseline.
        fx2 = Fixture(self.tmp + '/b', external=True)
        cfg0 = fx2.usteer_cfg.read_text()
        wl0 = fx2.wireless_cfg.read_text()
        self.assertTrue(fx2.apply('import', 'import', {'confirm': True})['ok'])
        self.assertTrue(fx2.apply('configure', 'configure',
            {'network': 'Home', 'confirm_coordination': True, 'confirm': True})['ok'])
        self.assertNotEqual(fx2.usteer_cfg.read_text(), cfg0)
        rem2 = fx2.apply('remove', options={'confirm': True})
        self.assertTrue(rem2['ok'], rem2)
        self.assertTrue(rem2['result']['restored'])
        self.assertEqual(fx2.usteer_cfg.read_text(), cfg0)
        self.assertEqual(fx2.wireless_cfg.read_text(), wl0)

    def test_remove_fresh_install_stops_owned_service_and_separate_purge_confirmation(self):
        fx = Fixture(self.tmp)
        self.assertTrue(fx.apply('install', 'managed', {'confirm': True})['ok'])
        self.assertTrue(fx.apply('configure', 'configure',
            {'network': 'Home', 'confirm_coordination': True, 'confirm': True})['ok'])
        r = fx.review('remove', options={'purge': True})
        self.assertFalse(r['can_apply'])
        self.assertIn('Confirm', r['reason'])
        res = fx.apply('remove', options={'confirm': True, 'purge': True})
        self.assertFalse(res['ok'])
        self.assertTrue(fx.usteer_cfg.exists())

        res = fx.apply('remove', options={'confirm': True, 'purge': True, 'confirm_purge': True})
        self.assertTrue(res['ok'], res)
        self.assertTrue(res['result']['purged'])
        self.assertFalse(fx.usteer_cfg.exists())
        self.assertEqual(res['ownership']['mode'], 'unknown')
        calls = fx.init_calls()
        self.assertIn('stop', calls)
        self.assertIn('disable', calls)
        self.assertIn('apk del usteer', fx.mutations())

    def test_remove_stop_failure_reports_honestly_and_preserves_config(self):
        fx = Fixture(self.tmp)
        self.assertTrue(fx.apply('install', 'managed', {'confirm': True})['ok'])
        self.assertTrue(fx.apply('configure', 'configure',
            {'network': 'Home', 'confirm_coordination': True, 'confirm': True})['ok'])
        before = fx.usteer_cfg.read_text()
        res = fx.apply('remove', None, {'confirm': True, 'purge': True, 'confirm_purge': True},
                       env={'FAKE_USTEER_FAIL': '1'})
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'service_stop_failed')
        self.assertTrue(fx.usteer_cfg.exists())
        self.assertIn("config usteer 'usteer'", fx.usteer_cfg.read_text())
        self.assertEqual(fx.run('detect')['ownership']['mode'], 'managed')

    def test_restore_and_external_change_refusal(self):
        fx = Fixture(self.tmp, external=True)
        baseline_cfg = fx.usteer_cfg.read_text()
        baseline_wl = fx.wireless_cfg.read_text()
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        self.assertTrue(fx.apply('configure', 'configure',
            {'network': 'Home', 'confirm_coordination': True, 'confirm': True})['ok'])
        res = fx.apply('restore', 'restore', {'confirm': True})
        self.assertTrue(res['ok'], res)
        self.assertEqual(fx.usteer_cfg.read_text(), baseline_cfg)
        self.assertEqual(fx.wireless_cfg.read_text(), baseline_wl)
        self.assertEqual(fx.run('detect')['ownership']['mode'], 'managed')

        self.assertTrue(fx.apply('configure', 'configure',
            {'network': 'Home', 'confirm_coordination': True, 'confirm': True})['ok'])
        fx.usteer_cfg.write_text(fx.usteer_cfg.read_text() + "\toption outside '1'\n")
        changed = fx.usteer_cfg.read_text()
        r = fx.review('restore', 'restore')
        self.assertFalse(r['can_apply'])
        self.assertIn('outside EasyWRT', r['reason'])
        res = fx.apply('restore', 'restore', {'confirm': True})
        self.assertFalse(res['ok'])
        self.assertEqual(fx.usteer_cfg.read_text(), changed)

    def _block_snapshots(self, fx):
        easywrt = fx.etc / 'easywrt'
        easywrt.mkdir(parents=True, exist_ok=True)
        backups = easywrt / 'backups'
        if backups.is_dir():
            shutil.rmtree(backups)
        backups.write_text('not a directory')

    def _make_state_dir(self, fx):
        fx.state.parent.mkdir(parents=True, exist_ok=True)
        fx.state.mkdir()

    def _write_state(self, fx, entry):
        fx.state.parent.mkdir(parents=True, exist_ok=True)
        fx.state.parent.chmod(0o700)
        fx.state.write_text(json.dumps({'schema': 1, 'services': {'adguard': {}, 'usteer': entry}}))
        fx.state.chmod(0o600)

    def test_opkg_config_files_status_is_not_installed(self):
        fx = Fixture(self.tmp, manager=False)
        opkg = fx.bin / 'opkg'
        opkg.write_text(f"""#!/bin/sh
echo "opkg $*" >> "{fx.mutation_log}"
case "$1" in
  status) printf 'Package: usteer\\nStatus: deinstall ok config-files\\n'; exit 0 ;;
  remove) exit 0 ;;
esac
exit 1
""")
        opkg.chmod(0o755)
        fx.usteer_cfg.write_text("config usteer 'usteer'\n\toption enabled '0'\n")
        fx._make_init()
        self._write_state(fx, {'mode': 'managed', 'origin': 'install',
                               'account_owned': False, 'config_owned': False, 'dns_owned': False})
        res = fx.apply('remove', options={'confirm': True})
        self.assertTrue(res['ok'], res)
        self.assertNotIn('opkg remove usteer', fx.mutations())
        self.assertNotIn('remove', fx.mutations())

        fx2 = Fixture(self.tmp + '/installed', manager=False)
        opkg2 = fx2.bin / 'opkg'
        opkg2.write_text(f"""#!/bin/sh
echo "opkg $*" >> "{fx2.mutation_log}"
case "$1" in
  status) printf 'Package: usteer\\nStatus: install user installed\\n'; exit 0 ;;
  remove) exit 0 ;;
esac
exit 1
""")
        opkg2.chmod(0o755)
        fx2.usteer_cfg.write_text("config usteer 'usteer'\n\toption enabled '0'\n")
        fx2._make_init()
        self._write_state(fx2, {'mode': 'managed', 'origin': 'install',
                                'account_owned': False, 'config_owned': False, 'dns_owned': False})
        res2 = fx2.apply('remove', options={'confirm': True})
        self.assertTrue(res2['ok'], res2)
        self.assertIn('opkg remove usteer', fx2.mutations())

    def test_install_snapshot_failure_rolls_back_new_package_and_config(self):
        fx = Fixture(self.tmp)
        self._block_snapshots(fx)
        res = fx.apply('install', 'managed', {'confirm': True})
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'snapshot_failed')
        self.assertTrue(res['cleanup']['ok'], res)
        self.assertEqual(res['cleanup']['package'], 'removed')
        self.assertEqual(res['cleanup']['config'], 'removed')
        self.assertEqual(res['cleanup']['init'], 'removed')
        self.assertEqual(res['cleanup']['snapshot'], 'not-created')
        self.assertFalse(fx.marker.exists())
        self.assertFalse(fx.usteer_cfg.exists())
        self.assertFalse(fx.init.exists())
        self.assertFalse(fx.tx.exists())
        self.assertEqual(fx.run('detect')['ownership']['mode'], 'unknown')
        self.assertIn('apk add usteer', fx.mutations())
        self.assertIn('apk del usteer', fx.mutations())

    def test_install_ownership_write_failure_rolls_back_and_removes_snapshot(self):
        fx = Fixture(self.tmp)
        self._make_state_dir(fx)
        res = fx.apply('install', 'managed', {'confirm': True})
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'ownership_failed')
        self.assertTrue(res['cleanup']['ok'], res)
        self.assertEqual(res['cleanup']['package'], 'removed')
        self.assertEqual(res['cleanup']['config'], 'removed')
        self.assertEqual(res['cleanup']['init'], 'removed')
        self.assertEqual(res['cleanup']['snapshot'], 'removed')
        self.assertFalse(fx.marker.exists())
        self.assertFalse(fx.usteer_cfg.exists())
        self.assertFalse(fx.init.exists())
        self.assertFalse(fx.tx.exists())
        self.assertIn('apk del usteer', fx.mutations())

    def test_install_rollback_cleanup_failure_is_reported_honestly(self):
        fx = Fixture(self.tmp)
        self._block_snapshots(fx)
        res = fx.apply('install', 'managed', {'confirm': True}, env={'FAKE_APK_DEL_FAIL': '1'})
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'snapshot_failed')
        self.assertFalse(res['cleanup']['ok'])
        self.assertTrue(res['cleanup_failed'])
        self.assertEqual(res['cleanup']['package'], 'cleanup_failed')
        self.assertIn('uSteer package', res['cleanup']['remaining'])
        self.assertIn('incomplete', res['recovery'])
        self.assertIn('incomplete', res['reason'])
        self.assertTrue(fx.marker.exists())
        self.assertTrue(fx.init.exists())
        self.assertFalse(fx.usteer_cfg.exists())
        self.assertFalse(fx.tx.exists())

    def test_install_rollback_preserves_pre_existing_package(self):
        fx = Fixture(self.tmp)
        fx.marker.write_text('pre-existing package')
        self._block_snapshots(fx)
        res = fx.apply('install', 'managed', {'confirm': True})
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'snapshot_failed')
        self.assertTrue(res['cleanup']['ok'], res)
        self.assertEqual(res['cleanup']['package'], 'preserved')
        self.assertTrue(fx.marker.exists())
        self.assertNotIn('apk del usteer', fx.mutations())
        self.assertFalse(fx.usteer_cfg.exists())
        self.assertFalse(fx.init.exists())

    def test_import_failure_preserves_existing_config_and_rolls_back_ownership(self):
        fx = Fixture(self.tmp, external=True)
        cfg_before = fx.usteer_cfg.read_text()
        wl_before = fx.wireless_cfg.read_text()
        init_before = fx.init.read_text()
        blocked = fx.apply('install', 'managed', {'confirm': True})
        self.assertFalse(blocked['ok'])
        self.assertEqual(fx.usteer_cfg.read_text(), cfg_before)
        self.assertEqual(fx.mutations(), '')

        self._block_snapshots(fx)
        res = fx.apply('import', 'import', {'confirm': True})
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'snapshot_failed')
        self.assertTrue(res['cleanup']['ok'], res)
        self.assertEqual(fx.usteer_cfg.read_text(), cfg_before)
        self.assertEqual(fx.wireless_cfg.read_text(), wl_before)
        self.assertEqual(fx.init.read_text(), init_before)
        self.assertEqual(fx.run('detect')['ownership']['mode'], 'external')
        self.assertFalse(fx.tx.exists())
        self.assertEqual(fx.init_calls(), '')

        fx2 = Fixture(self.tmp + '/own', external=True)
        cfg2 = fx2.usteer_cfg.read_text()
        wl2 = fx2.wireless_cfg.read_text()
        self._make_state_dir(fx2)
        res2 = fx2.apply('import', 'import', {'confirm': True})
        self.assertFalse(res2['ok'])
        self.assertEqual(res2['error'], 'ownership_failed')
        self.assertTrue(res2['cleanup']['ok'], res2)
        self.assertEqual(res2['cleanup']['snapshot'], 'removed')
        self.assertEqual(fx2.usteer_cfg.read_text(), cfg2)
        self.assertEqual(fx2.wireless_cfg.read_text(), wl2)
        self.assertFalse(fx2.tx.exists())
        self.assertEqual(fx2.init_calls(), '')
        self.assertEqual(fx2.mutations(), '')

    def test_retained_settings_reinstall_preserves_config_and_retry_after_failure(self):
        fx = Fixture(self.tmp)
        self.assertTrue(fx.apply('install', 'managed', {'confirm': True})['ok'])
        self.assertTrue(fx.apply('configure', 'configure',
            {'network': 'Home', 'confirm_coordination': True, 'confirm': True,
             'neighbors': True, 'transitions': True,
             'settings': {'roam_scan_snr': '-60'}})['ok'])
        rem = fx.apply('remove', options={'confirm': True})
        self.assertTrue(rem['ok'], rem)
        retained = fx.usteer_cfg.read_text()
        self.assertTrue(fx.usteer_cfg.exists())
        self.assertFalse(fx.marker.exists())
        self.assertFalse(fx.init.exists())
        self.assertEqual(fx.run('detect')['ownership']['mode'], 'external')

        # A plain fresh install must still refuse to overwrite retained settings.
        self.assertFalse(fx.review('install', 'managed')['can_apply'])
        self.assertFalse(fx.apply('install', 'managed', {'confirm': True})['ok'])
        self.assertEqual(fx.usteer_cfg.read_text(), retained)

        r = fx.review('reinstall', 'reinstall')
        self.assertTrue(r['can_apply'], r)
        res = fx.apply('reinstall', 'reinstall', {'confirm': True})
        self.assertTrue(res['ok'], res)
        self.assertTrue(res['result']['reinstalled'])
        self.assertEqual(fx.usteer_cfg.read_text(), retained)
        self.assertTrue(fx.marker.exists())
        self.assertTrue(fx.init.exists())
        self.assertEqual(res['ownership'], {'mode': 'managed', 'origin': 'install'})
        self.assertEqual(fx.run('detect')['ownership']['mode'], 'managed')

        # Remove again, then fail a reinstall before snapshot: package and
        # init roll back, retained settings stay, and the retry still works.
        rem2 = fx.apply('remove', options={'confirm': True})
        self.assertTrue(rem2['ok'], rem2)
        retained2 = fx.usteer_cfg.read_text()
        self._block_snapshots(fx)
        before_mut = fx.mutations()
        fail = fx.apply('install', 'reinstall', {'confirm': True})
        self.assertFalse(fail['ok'])
        self.assertEqual(fail['error'], 'snapshot_failed')
        self.assertTrue(fail['cleanup']['ok'], fail)
        self.assertEqual(fail['cleanup']['config'], 'preserved')
        self.assertEqual(fail['cleanup']['transaction'], 'preserved')
        self.assertFalse(fx.marker.exists())
        self.assertFalse(fx.init.exists())
        self.assertEqual(fx.usteer_cfg.read_text(), retained2)
        self.assertIn('apk del usteer', fx.mutations()[len(before_mut):])

        # Restore the snapshot area and retry the same explicit reinstall.
        (fx.etc / 'easywrt/backups').unlink()
        retry = fx.apply('install', 'reinstall', {'confirm': True})
        self.assertTrue(retry['ok'], retry)
        self.assertEqual(fx.usteer_cfg.read_text(), retained2)
        self.assertTrue(fx.marker.exists())
        self.assertEqual(retry['ownership'], {'mode': 'managed', 'origin': 'install'})

    def test_reinstall_ownership_failure_rolls_back_package_and_preserves_settings(self):
        fx = Fixture(self.tmp)
        self.assertTrue(fx.apply('install', 'managed', {'confirm': True})['ok'])
        self.assertTrue(fx.apply('remove', options={'confirm': True})['ok'])
        retained = fx.usteer_cfg.read_text()
        fx.state.unlink()
        self._make_state_dir(fx)
        res = fx.apply('reinstall', 'reinstall', {'confirm': True})
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'ownership_failed')
        self.assertTrue(res['cleanup']['ok'], res)
        self.assertEqual(res['cleanup']['package'], 'removed')
        self.assertEqual(res['cleanup']['config'], 'preserved')
        self.assertEqual(res['cleanup']['transaction'], 'preserved')
        self.assertFalse(fx.marker.exists())
        self.assertFalse(fx.init.exists())
        self.assertEqual(fx.usteer_cfg.read_text(), retained)
        self.assertEqual(fx.run('detect')['ownership']['mode'], 'external')
        # The retained record is still usable for an explicit retry.
        self.assertTrue(fx.review('reinstall', 'reinstall')['can_apply'])

    def test_reinstall_blocks_changed_unknown_and_existing_config(self):
        fx = Fixture(self.tmp)
        self.assertTrue(fx.apply('install', 'managed', {'confirm': True})['ok'])
        self.assertTrue(fx.apply('remove', options={'confirm': True})['ok'])
        fx.usteer_cfg.write_text(fx.usteer_cfg.read_text() + "\toption outside '1'\n")
        changed = fx.usteer_cfg.read_text()
        r = fx.review('reinstall', 'reinstall')
        self.assertFalse(r['can_apply'])
        self.assertIn('changed', r['reason'])
        before_mut = fx.mutations()
        res = fx.apply('install', 'reinstall', {'confirm': True})
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'blocked')
        tail = fx.mutations()[len(before_mut):]
        self.assertNotIn('apk add', tail)
        self.assertNotIn('apk del', tail)
        self.assertEqual(fx.usteer_cfg.read_text(), changed)

        # Config with no retained EasyWRT record is unknown, even with no service.
        unknown = Fixture(self.tmp + '/unknown')
        unknown.usteer_cfg.write_text("config usteer 'usteer'\n\toption enabled '0'\n")
        r2 = unknown.review('reinstall', 'reinstall')
        self.assertFalse(r2['can_apply'])
        self.assertIn('retained', r2['reason'].lower())
        self.assertFalse(unknown.apply('reinstall', 'reinstall', {'confirm': True})['ok'])
        self.assertNotIn('apk add', unknown.mutations())
        self.assertNotIn('apk del', unknown.mutations())

        # Existing external service/config stays import/connect only.
        ext = Fixture(self.tmp + '/ext', external=True)
        r3 = ext.review('reinstall', 'reinstall')
        self.assertFalse(r3['can_apply'])
        self.assertIn('existing', r3['reason'].lower())
        self.assertFalse(ext.apply('install', 'reinstall', {'confirm': True})['ok'])
        self.assertNotIn('apk add', ext.mutations())
        self.assertNotIn('apk del', ext.mutations())

    def test_tuning_only_edit_keeps_wireless_and_ssid_scope_without_wifi_reload(self):
        fx = Fixture(self.tmp, external=True)
        fx.usteer_cfg.write_text(
            "config usteer 'usteer'\n\toption enabled '1'\n\toption network 'lan'\n"
            "\toption roam_scan_snr '-68'\n\toption custom_keep 'yes'\n"
            "\tlist ssid_list 'Home'\n\tlist ssid_list 'Other'\n")
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        wl_before = fx.wireless_cfg.read_bytes()
        if fx.init_log.exists(): fx.init_log.unlink()
        res = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'settings': {'roam_scan_snr': '-60', 'roam_kick_delay': '3000'}
        })
        self.assertTrue(res['ok'], res)
        self.assertFalse(res['result']['wireless_reloaded'])
        self.assertEqual(fx.wireless_cfg.read_bytes(), wl_before)
        self.assertNotIn('wifi reload', fx.init_calls())
        cfg = fx.usteer_cfg.read_text()
        self.assertIn("option roam_scan_snr '-60'", cfg)
        self.assertIn("option roam_kick_delay '3000'", cfg)
        self.assertIn("option custom_keep 'yes'", cfg)
        self.assertIn("list ssid_list 'Home'", cfg)
        self.assertIn("list ssid_list 'Other'", cfg)
        self.assertNotIn("option ssid_list", cfg)

        # A settings-only edit scopes an existing unscoped service without a Wi-Fi reload.
        fx2 = Fixture(self.tmp + '/unscoped', external=True)
        self.assertTrue(fx2.apply('import', 'import', {'confirm': True})['ok'])
        wl_before2 = fx2.wireless_cfg.read_bytes()
        if fx2.init_log.exists(): fx2.init_log.unlink()
        res2 = fx2.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'settings': {'roam_scan_snr': '-62'}
        })
        self.assertTrue(res2['ok'], res2)
        self.assertFalse(res2['result']['wireless_reloaded'])
        self.assertEqual(fx2.wireless_cfg.read_bytes(), wl_before2)
        self.assertNotIn('wifi reload', fx2.init_calls())
        cfg2 = fx2.usteer_cfg.read_text()
        self.assertIn("list ssid_list 'Home'", cfg2)
        self.assertIn("option roam_scan_snr '-62'", cfg2)

    def _break_partial_restore(self, fx):
        mod = fx.mod / 'cortex/service_ownership.uc'
        src = mod.read_text()
        old1 = 'let ok = d.backup ? fs.rename(d.backup, d.target) : fs.unlink(d.target);'
        new1 = (f'let ok = d.backup ? (d.target != {json.dumps(str(fx.usteer_cfg))} && '
                'fs.rename(d.backup, d.target)) : fs.unlink(d.target);')
        old2 = 'if (!fs.rename(s.tmp, s.target)) {'
        new2 = (f'if (s.target == {json.dumps(str(fx.wireless_cfg))} || '
                '!fs.rename(s.tmp, s.target)) {')
        self.assertEqual(src.count(old1), 1)
        self.assertEqual(src.count(old2), 1)
        mod.write_text(src.replace(old1, new1).replace(old2, new2))

    def _assert_partial_restore_reported(self, fx, res, error):
        self.assertFalse(res['ok'], res)
        self.assertEqual(res['error'], error)
        self.assertTrue(res['partial'])
        self.assertEqual(len(res['recovery']), 1)
        item = res['recovery'][0]
        self.assertEqual(item['target'], str(fx.usteer_cfg))
        self.assertTrue(Path(item['backup']).exists())

    def test_remove_reports_partial_restore_recovery(self):
        fx = Fixture(self.tmp, external=True)
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        self.assertTrue(fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'neighbors': True, 'transitions': True,
            'settings': {'roam_scan_snr': '-60'}
        })['ok'])
        self._break_partial_restore(fx)
        res = fx.apply('remove', options={'confirm': True})
        self._assert_partial_restore_reported(fx, res, 'restore_failed')
        self.assertEqual(res['ownership']['mode'], 'managed')

    def test_restore_reports_partial_restore_recovery(self):
        fx = Fixture(self.tmp, external=True)
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        self.assertTrue(fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'neighbors': True, 'transitions': True,
            'settings': {'roam_scan_snr': '-60'}
        })['ok'])
        self._break_partial_restore(fx)
        res = fx.apply('restore', 'restore', {'confirm': True})
        self._assert_partial_restore_reported(fx, res, 'restore_failed')

    def test_configure_rollback_reports_partial_restore_recovery(self):
        fx = Fixture(self.tmp, external=True)
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        self._break_partial_restore(fx)
        res = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'neighbors': True, 'transitions': True,
            'settings': {'roam_scan_snr': '-60'}
        }, env={'FAKE_USTEER_FAIL': '1'})
        self._assert_partial_restore_reported(fx, res, 'service_reload')

    def test_unspecified_wireless_flags_are_preserved(self):
        fx = Fixture(self.tmp, external=True)
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        res = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'neighbors': False
        })
        self.assertTrue(res['ok'], res)
        self.assertTrue(res['result']['wireless_reloaded'])
        wl = fx.wireless_cfg.read_text()
        self.assertEqual(wl.count("option ieee80211k '0'"), 2)
        self.assertEqual(wl.count("option ieee80211k '1'"), 0)
        # bss_transition was not requested, so the radio that had no value stays without one.
        self.assertEqual(wl.count("option bss_transition '0'"), 1)
        self.assertEqual(wl.count("option bss_transition '1'"), 0)
        self.assertIn('wifi reload', fx.init_calls())

        fx2 = Fixture(self.tmp + '/b', external=True)
        self.assertTrue(fx2.apply('import', 'import', {'confirm': True})['ok'])
        res2 = fx2.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'transitions': True
        })
        self.assertTrue(res2['ok'], res2)
        wl2 = fx2.wireless_cfg.read_text()
        self.assertEqual(wl2.count("option bss_transition '1'"), 2)
        self.assertEqual(wl2.count("option bss_transition '0'"), 0)
        self.assertEqual(wl2.count("option ieee80211k '0'"), 1)
        self.assertEqual(wl2.count("option ieee80211k '1'"), 0)

    def test_service_reload_failure_restores_original_service_enable_and_running_state(self):
        # A fresh managed service starts disabled and stopped; failure must not leave it enabled.
        fx = Fixture(self.tmp)
        self.assertTrue(fx.apply('install', 'managed', {'confirm': True})['ok'])
        fx.set_service(running=False, enabled=False)
        base_cfg = fx.usteer_cfg.read_text()
        base_wl = fx.wireless_cfg.read_text()
        res = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'neighbors': True, 'transitions': True,
            'settings': {'roam_scan_snr': '-60'}
        }, env={'FAKE_USTEER_FAIL_ACTIONS': 'reload start'})
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'service_reload')
        self.assertEqual(fx.usteer_cfg.read_text(), base_cfg)
        self.assertEqual(fx.wireless_cfg.read_text(), base_wl)
        calls = fx.init_calls()
        self.assertIn('usteer enable', calls)
        self.assertIn('usteer disable', calls)
        self.assertFalse((fx.root / 'rc.d/S95usteer').exists())
        self.assertFalse((fx.root / 'running').exists())

        # An originally enabled and running imported service stays enabled and running.
        fx2 = Fixture(self.tmp + '/b', external=True)
        self.assertTrue(fx2.apply('import', 'import', {'confirm': True})['ok'])
        fx2.set_service(running=True, enabled=True)
        base_cfg2 = fx2.usteer_cfg.read_text()
        base_wl2 = fx2.wireless_cfg.read_text()
        res2 = fx2.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'neighbors': True, 'transitions': True,
            'settings': {'roam_scan_snr': '-60'}
        }, env={'FAKE_USTEER_FAIL': '1'})
        self.assertFalse(res2['ok'])
        self.assertEqual(res2['error'], 'service_reload')
        self.assertEqual(fx2.usteer_cfg.read_text(), base_cfg2)
        self.assertEqual(fx2.wireless_cfg.read_text(), base_wl2)
        self.assertTrue((fx2.root / 'rc.d/S95usteer').exists())
        self.assertTrue((fx2.root / 'running').exists())

    def test_configure_rejects_external_changes_before_recording_ownership(self):
        fx = Fixture(self.tmp, external=True)
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        base_cfg = fx.usteer_cfg.read_text()
        changed_wl = fx.wireless_cfg.read_text().replace("option key 'secret'", "option key 'changed'", 1)
        fx.wireless_cfg.write_text(changed_wl)
        tx_before = fx.tx.read_text()
        r = fx.review('configure', 'configure', {'network': 'Home', 'confirm_coordination': True})
        self.assertFalse(r['can_apply'])
        self.assertIn('outside EasyWRT', r['reason'])
        res = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'settings': {'roam_scan_snr': '-60'}
        })
        self.assertFalse(res['ok'])
        self.assertEqual(fx.wireless_cfg.read_text(), changed_wl)
        self.assertEqual(fx.usteer_cfg.read_text(), base_cfg)
        self.assertEqual(fx.tx.read_text(), tx_before)
        self.assertEqual(fx.init_calls(), '')

    def test_configure_validates_thresholds_with_omitted_current_value(self):
        fx = Fixture(self.tmp, external=True)
        fx.usteer_cfg.write_text(
            "config usteer 'usteer'\n\toption enabled '1'\n\toption network 'lan'\n"
            "\toption roam_scan_snr '-68'\n\toption roam_trigger_snr '-72'\n")
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        base_cfg = fx.usteer_cfg.read_text()
        for settings in ({'roam_trigger_snr': '-60'}, {'roam_scan_snr': '-75'}):
            r = fx.review('configure', 'configure', {
                'network': 'Home', 'confirm_coordination': True, 'settings': settings
            })
            self.assertFalse(r['can_apply'], settings)
            self.assertIn('trigger', r['reason'].lower())
        res = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'settings': {'roam_trigger_snr': '-60'}
        })
        self.assertFalse(res['ok'])
        self.assertEqual(fx.usteer_cfg.read_text(), base_cfg)
        ok = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'settings': {'roam_trigger_snr': '-75'}
        })
        self.assertTrue(ok['ok'], ok)
        cfg = fx.usteer_cfg.read_text()
        self.assertIn("option roam_scan_snr '-68'", cfg)
        self.assertIn("option roam_trigger_snr '-75'", cfg)

    def test_configure_rejects_network_outside_existing_scope(self):
        fx = Fixture(self.tmp, external=True)
        fx.usteer_cfg.write_text(
            "config usteer 'usteer'\n\toption enabled '1'\n\toption network 'lan'\n"
            "\tlist ssid_list 'Home'\n\tlist ssid_list 'Other'\n")
        with fx.wireless_cfg.open('a') as f:
            f.write("\nconfig wifi-iface 'office'\n\toption device 'radio1'\n\toption mode 'ap'\n"
                    "\toption ssid 'Office'\n\toption network 'lan'\n")
        self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
        base_cfg = fx.usteer_cfg.read_text()
        r = fx.review('configure', 'configure', {
            'network': 'Office', 'confirm_coordination': True,
            'settings': {'roam_scan_snr': '-60'}
        })
        self.assertFalse(r['can_apply'])
        self.assertIn('scope', r['reason'].lower())
        res = fx.apply('configure', 'configure', {
            'network': 'Office', 'confirm_coordination': True, 'confirm': True,
            'settings': {'roam_scan_snr': '-60'}
        })
        self.assertFalse(res['ok'])
        self.assertEqual(fx.usteer_cfg.read_text(), base_cfg)
        ok = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'settings': {'roam_scan_snr': '-60'}
        })
        self.assertTrue(ok['ok'], ok)
        cfg = fx.usteer_cfg.read_text()
        self.assertIn("list ssid_list 'Home'", cfg)
        self.assertIn("list ssid_list 'Other'", cfg)
        self.assertNotIn("option ssid_list", cfg)

    def test_configure_rollback_reloads_only_previously_running_service_after_ownership_failure(self):
        def make_fixture(path, running):
            fx = Fixture(path, external=True)
            self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
            fx.set_service(running=running, enabled=True)
            fx.init.write_text(f'''#!/bin/sh
echo "usteer $*" >> "{fx.init_log}"
if [ "$1" = "running" ]; then test -f "{fx.root}/running"; exit $?; fi
if [ "$1" = "reload" ]; then rm -f "{fx.tx}"; fi
case "$1" in
  start) : > "{fx.root}/running" ;;
  stop) rm -f "{fx.root}/running" ;;
  enable) : > "{fx.root}/rc.d/S95usteer" ;;
  disable) rm -f "{fx.root}/rc.d/S95usteer" ;;
esac
exit 0
''')
            fx.init.chmod(0o755)
            return fx

        fx = make_fixture(self.tmp + '/running', True)
        base_cfg = fx.usteer_cfg.read_text()
        base_wl = fx.wireless_cfg.read_text()
        res = fx.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'settings': {'roam_scan_snr': '-60'}
        })
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'ownership_failed')
        self.assertEqual(fx.usteer_cfg.read_text(), base_cfg)
        self.assertEqual(fx.wireless_cfg.read_text(), base_wl)
        self.assertEqual(fx.init_calls().count('usteer reload'), 2)

        fx2 = make_fixture(self.tmp + '/stopped', False)
        res2 = fx2.apply('configure', 'configure', {
            'network': 'Home', 'confirm_coordination': True, 'confirm': True,
            'settings': {'roam_scan_snr': '-60'}
        })
        self.assertFalse(res2['ok'])
        self.assertEqual(res2['error'], 'ownership_failed')
        self.assertEqual(fx2.init_calls().count('usteer reload'), 1)

    def test_no_arbitrary_inputs_or_commands(self):
        fx = Fixture(self.tmp)
        self.assertEqual(fx.apply('bogus', options={'confirm': True})['error'], 'invalid_action')
        self.assertEqual(fx.apply('install', 'evil', {'confirm': True})['error'], 'invalid_choice')
        self.assertEqual(fx.apply('install', options={'confirm': True, 'package': 'evil'})['error'], 'invalid_options')
        self.assertEqual(fx.apply('install', options={'confirm': True, 'url': 'http://x'})['error'], 'invalid_options')
        self.assertEqual(fx.apply('install', options={'confirm': True, 'command': 'id'})['error'], 'invalid_options')
        self.assertEqual(fx.apply('install', options={'confirm': 'yes'})['error'], 'invalid_options')
        self.assertEqual(fx.review('configure', 'configure',
            {'network': 'Home\noption x', 'confirm_coordination': True})['can_apply'], False)
        self.assertEqual(fx.mutations(), '')
        self.assertFalse(fx.usteer_cfg.exists())


if __name__ == '__main__':
    unittest.main()
