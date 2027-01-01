"""Host tests for parental controls validation, schedules, nft batches and recovery."""
import base64
import copy
import fcntl
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
BINS = [p / 'ucode' for p in sorted((ROOT / '.work').glob('ctest*'))
        if (p / 'ucode').is_file() and (p / 'fs.so').is_file()]


FAKE_NFT = r'''#!/usr/bin/env python3
import os, sys
state = os.environ.get('PARENTAL_TEST_NFT_STATE')
log = os.environ.get('PARENTAL_TEST_NFT_LOG')
args = sys.argv[1:]
if log:
    with open(log, 'a') as f: f.write(' '.join(args) + '\n')

def read_state():
    if state and os.path.exists(state):
        return open(state).read()
    return None

def write_state(text):
    if text is None:
        if state and os.path.exists(state): os.unlink(state)
    else:
        open(state, 'w').write(text)

def flag(name):
    return bool(os.environ.get(name))

def validate(text, apply=False):
    if flag('PARENTAL_TEST_FAIL_VALIDATE'):
        print('Error: synthetic validate failure', file=sys.stderr)
        return 1
    lines = text.splitlines()
    has_delete = False
    table_start = None
    for i, line in enumerate(lines):
        if line.strip() == 'delete table inet easywrt_parental':
            has_delete = True
        if line.startswith('table inet easywrt_parental'):
            table_start = i
            break
    cur = read_state()
    if has_delete and cur is None:
        print('Error: Could not process rule: No such file or directory', file=sys.stderr)
        return 1
    if not has_delete and cur is not None and table_start is not None:
        print('Error: File exists', file=sys.stderr)
        return 1
    if table_start is None:
        print('Error: syntax error', file=sys.stderr)
        return 1
    table = '\n'.join(lines[table_start:]) + '\n'
    if 'type filter hook forward priority -10; policy accept;' not in table:
        print('Error: bad hook', file=sys.stderr)
        return 1
    if 'iifname @net_ifaces counter drop' not in table or 'oifname @net_ifaces counter drop' not in table:
        print('Error: missing rules', file=sys.stderr)
        return 1
    for line in table.splitlines():
        line = line.strip()
        if line.startswith('elements = {'):
            inner = line[len('elements = {'):].rstrip(' }')
            entries = [e.strip() for e in inner.split(',') if e.strip()]
            keys = [e.split(' timeout ')[0] for e in entries]
            if len(keys) != len(set(keys)):
                print('Error: duplicate set element', file=sys.stderr)
                return 1
    if apply:
        if flag('PARENTAL_TEST_FAIL_APPLY'):
            print('Error: synthetic apply failure', file=sys.stderr)
            return 1
        write_state(table)
    return 0

if args == ['list', 'tables']:
    if read_state(): print('table inet easywrt_parental')
    sys.exit(0)
if args[:2] == ['list', 'flowtables']:
    if flag('PARENTAL_TEST_LIVE_FLOWTABLE'):
        print('flowtable inet filter f { hook ingress priority filter; devices = { eth0 }; }')
    sys.exit(0)
if args[:3] == ['list', 'table', 'inet'] and args[3:] == ['easywrt_parental']:
    cur = read_state()
    if cur is None:
        sys.exit(1)
    sys.stdout.write(cur)
    sys.exit(0)
if args[:3] == ['delete', 'table', 'inet'] and args[3:] == ['easywrt_parental']:
    if flag('PARENTAL_TEST_FAIL_DELETE'):
        print('Error: synthetic delete failure', file=sys.stderr)
        sys.exit(1)
    if read_state() is None:
        print('Error: No such file or directory', file=sys.stderr)
        sys.exit(1)
    write_state(None)
    sys.exit(0)
if len(args) == 3 and args[0] == '-c' and args[1] == '-f':
    sys.exit(validate(open(args[2]).read(), False))
if len(args) == 2 and args[0] == '-f':
    step = os.environ.get('PARENTAL_TEST_STEP_CLOCK_FILE')
    if step:
        open(step, 'w').write(os.environ.get('PARENTAL_TEST_STEP_CLOCK_VALUE', ''))
    sys.exit(validate(open(args[1]).read(), True))
print('Error: unsupported fake nft args: ' + ' '.join(args), file=sys.stderr)
sys.exit(1)
'''


def q(path):
    return str(path).replace('\\', '\\\\').replace("'", "\\'")


class Fixture:
    def __init__(self, tmp, add_cleanup):
        self.add_cleanup = add_cleanup
        self.root = Path(tmp)
        self.mod = self.root / 'mod/cortex'
        self.mod.mkdir(parents=True)
        self.etc = self.root / 'etc'
        (self.etc / 'config').mkdir(parents=True)
        (self.etc / 'crontabs').mkdir(parents=True)
        (self.root / 'var/lock').mkdir(parents=True)
        (self.root / 'tmp').mkdir(parents=True)
        boot = self.root / 'proc/sys/kernel/random/boot_id'
        boot.parent.mkdir(parents=True)
        boot.write_text('test-boot\n')
        self.nft_state = self.root / 'nft-state.txt'
        self.nft_log = self.root / 'nft-log.txt'
        self.cron_log = self.root / 'cron-log.txt'
        self.nft = self.root / 'fake-nft'
        self.nft.write_text(FAKE_NFT)
        self.nft.chmod(0o755)
        self.crontab_script = self.root / 'fake-crontab'
        self.crontab_target = self.etc / 'crontabs/root'
        self.crontab_script.write_text(
            '#!/bin/sh\ncat > ' + q(self.crontab_target) + '\nprintf "%s\\n" "$$" >> ' + q(self.cron_log) + '\n')
        self.crontab_script.chmod(0o755)
        self.fail_crontab = self.root / 'fail-crontab'
        self.fail_crontab.write_text('#!/bin/sh\ncat >/dev/null\nexit 1\n')
        self.fail_crontab.chmod(0o755)
        (self.root / 'sbin').mkdir(parents=True, exist_ok=True)
        self.fake_ip = self.root / 'sbin/ip'
        self.fake_ip.write_text(
            '#!/bin/sh\n'
            'case "$*" in\n'
            '  *neigh*) cat ' + q(self.root / 'ip-neigh.txt') + ' 2>/dev/null ;;\n'
            '  *addr*) cat ' + q(self.root / 'ip-addr.txt') + ' 2>/dev/null ;;\n'
            'esac\n')
        self.fake_ip.chmod(0o755)
        override = os.environ.get('PARENTAL_TEST_UCODE')
        self.exe = Path(override).resolve() if override else BINS[-1]
        self.copy_support()
        self.write_network()
        self.write_firewall()
        self.write_module()

    def copy_support(self):
        common = (OVERLAY / 'usr/share/ucode/cortex/common.uc').read_text()
        (self.mod / 'common.uc').write_text(common)
        own = (OVERLAY / 'usr/share/ucode/cortex/service_ownership.uc').read_text()
        for old in ['/etc/easywrt/service-ownership.json', '/etc/easywrt/backups',
                    '/etc/easywrt/transactions', '/etc/init.d/adguardhome', '/usr/bin/AdGuardHome',
                    '/etc/init.d/usteer', '/usr/sbin/usteer']:
            own = own.replace(old, str(self.root) + old)
        for old in ["'/etc/config/'", "'/etc/adguardhome/'", "'/etc/easywrt-protection/'"]:
            own = own.replace(old, "'" + str(self.root) + old[1:-1] + "'")
        (self.mod / 'service_ownership.uc').write_text(own)
        ag = (OVERLAY / 'usr/share/ucode/cortex/parental_adguard.uc').read_text()
        for old in ['/etc/adguardhome/adguardhome.yaml', '/etc/easywrt-protection',
                    '/usr/bin/AdGuardHome', '/etc/init.d/adguardhome',
                    '/etc/config/dhcp', '/sbin/ip', '/tmp/dhcp.leases',
                    '/tmp/odhcpd.leases', '/var/lib/odhcpd/dhcp.leases', '/tmp/hosts/odhcpd']:
            ag = ag.replace(old, str(self.root) + old)
        ag = ag.replace('const skip_perm = opts.skip_perm_check === true;',
                        'const skip_perm = opts.skip_perm_check !== false;')
        (self.mod / 'parental_adguard.uc').write_text(ag)

    def write_module(self, crontab_install=None, nft_path=None, fake_clock=False):
        src = (OVERLAY / 'usr/share/ucode/cortex/parental.uc').read_text()
        init = self.root / 'fake-init'
        init.write_text(
            f'#!{sys.executable}\n'
            'import fcntl, os, sys\n'
            'from pathlib import Path\n'
            f'root = Path({str(self.root)!r})\n'
            "action = sys.argv[1] if len(sys.argv) > 1 else ''\n"
            "with open(root / 'fake-init.log', 'a') as f:\n"
            "    f.write(action + '\\n')\n"
            "if action == 'enabled':\n"
            "    sys.exit(0 if (root / 'fake-init.on').exists() else 1)\n"
            "if action == 'enable':\n"
            "    (root / 'fake-init.on').touch(); sys.exit(0)\n"
            "if action == 'disable':\n"
            "    (root / 'fake-init.on').unlink(missing_ok=True); sys.exit(0)\n"
            "if action == 'start':\n"
            "    d = root / 'tmp/easywrt-parental'\n"
            '    d.mkdir(parents=True, exist_ok=True)\n'
            '    fd = os.open(d, os.O_RDONLY)\n'
            '    try:\n'
            '        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n'
            '    except BlockingIOError:\n'
            "        (root / 'fake-init.start-locked').write_text('locked')\n"
            '        sys.exit(1)\n'
            '    finally:\n'
            '        os.close(fd)\n'
            '    sys.exit(0)\n'
            'sys.exit(0)\n')
        init.chmod(0o755)
        repl = {
            '/etc/init.d/easywrt-parental': str(init),
            '/etc/config/easywrt_parental': str(self.etc / 'config/easywrt_parental'),
            '/etc/config/easywrt_people': str(self.etc / 'config/easywrt_people'),
            '/etc/config/network': str(self.etc / 'config/network'),
            '/etc/config/firewall': str(self.etc / 'config/firewall'),
            '/etc/easywrt-parental': str(self.etc / 'easywrt-parental'),
            '/tmp/easywrt-parental': str(self.root / 'tmp/easywrt-parental'),
            '/usr/libexec/easywrt-parental': str(self.root / 'usr/libexec/easywrt-parental'),
            '/etc/crontabs/root': str(self.crontab_target),
            '/etc/init.d/cron': str(self.root / 'fake-cron'),
            '/var/lock/cortex-crontab.lock': str(self.root / 'var/lock/cortex-crontab.lock'),
            '/sys/class/net': str(self.root / 'sys/class/net'),
            '/etc/easywrt-aps': str(self.root / 'etc/easywrt-aps'),
            '/tmp/easywrt-aps': str(self.root / 'tmp/easywrt-aps'),
            '/proc/net/arp': str(self.root / 'proc/net/arp'),
            '/proc/sys/kernel/random/boot_id': str(self.root / 'proc/sys/kernel/random/boot_id'),
        }
        for old, new in repl.items():
            src = src.replace(old, new)
        nft = str(nft_path or self.nft)
        src = src.replace("const NFT_PATHS = [ '/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft' ];",
                          "const NFT_PATHS = [ '" + nft + "' ];")
        src = src.replace("const UBUS_PATHS = [ '/sbin/ubus', '/usr/bin/ubus', '/bin/ubus' ];",
                          "const UBUS_PATHS = [ '/nonexistent/ubus' ];")
        inst = str(crontab_install or self.crontab_script)
        src = src.replace("const CRONTAB_INSTALL = 'crontab -';", "const CRONTAB_INSTALL = '" + inst + "';")
        if fake_clock:
            wall = str(self.root / 'clock-wall')
            mono = str(self.root / 'clock-mono')
            wrapper = (
                "function __test_now() {\n"
                f"\tlet raw = null;\n\ttry {{ raw = fs.readfile({wall!r}, 64); }} catch (e) {{ raw = null; }}\n"
                "\tif (raw != null && match(trim(raw), /^-?[0-9]+$/)) return int(trim(raw));\n"
                "\treturn time();\n};\n"
                "function __test_mono() {\n"
                f"\tlet raw = null;\n\ttry {{ raw = fs.readfile({mono!r}, 64); }} catch (e) {{ raw = null; }}\n"
                "\tif (raw != null && match(trim(raw), /^-?[0-9]+$/)) return int(trim(raw));\n"
                "\treturn clock(true)[0];\n};\n"
            )
            src = src.replace('time()', '__test_now()').replace('clock(true)[0]', '__test_mono()')
            src = src.replace('const CONFIG_PATH =', wrapper + 'const CONFIG_PATH =')
        (self.mod / 'parental.uc').write_text(src)
        self.harness = self.root / 'harness.uc'
        self.harness.write_text(r"""'use strict';
import * as p from 'cortex.parental';
const op = ARGV[0];
const args = [];
for (let i = 1; i < length(ARGV); i++) push(args, json(ARGV[i]));
let r;
if (op == 'status') r = p.status();
else if (op == 'review') r = p.review(args[0]);
else if (op == 'apply') r = p.apply(args[0]);
else if (op == 'pause') r = p.pause(args[0]);
else if (op == 'resume') r = p.resume(args[0]);
else if (op == 'allow') r = p.allow(args[0]);
else if (op == 'disable') r = p.disable(args[0]);
else if (op == 'recover') r = p.recover();
else if (op == 'reconcile') r = p.reconcile();
else if (op == 'start') r = p.start();
else if (op == 'stop') r = p.stop();
else if (op == 'validate') r = p.validate_config(args[0], args[1], args[2], args[3]);
else if (op == 'render_config') r = p.render_config(args[0]);
else if (op == 'parse_config') r = p.parse_config_text(args[0]);
else if (op == 'evaluate') r = p.evaluate(args[0], args[1], args[2]);
else if (op == 'evaluate_model') r = p.evaluate_model(args[0], args[1], args[2], args[3]);
else if (op == 'memberships') r = p.device_memberships(args[0], args[1], args[2], args[3]);
else if (op == 'render_table') r = p.render_table(args[0]);
else if (op == 'build_batch') r = p.build_batch(args[0], args[1]);
else if (op == 'is_owned') r = p.is_owned_table(args[0]);
else if (op == 'window_active') r = p.window_active(args[0], args[1]);
else if (op == 'read_offload') r = p.read_offload();
else if (op == 'read_networks') r = p.read_networks();
else if (op == 'cron_line') r = p.cron_line();
else if (op == 'normalize_mac') r = p.normalize_mac(args[0]);
else if (op == 'is_private_mac') r = p.is_private_mac(args[0]);
else if (op == 'router_macs') r = p.router_macs(args[0]);
else if (op == 'enrolled_ap_macs') r = p.enrolled_ap_macs(args[0], args[1]);
else if (op == 'arp_mac_for_ip') r = p.arp_mac_for_ip(args[0], args[1]);
else if (op == 'check_protected_macs') r = p.check_protected_macs(args[0], args[1]);
else if (op == 'lockout_blockers') r = p.lockout_blockers(args[0], args[1]);
else if (op == 'dns_sync') r = p.dns_sync(args[0]);
else if (op == 'dns_cleanup') r = p.dns_cleanup(args[0]);
else if (op == 'compare_migration') {
	let oldC = args[0], newC = args[1], nets = args[2];
	let start = args[3], end = args[4], step = args[5], pauses = args[6], allows = args[7];
	let DI = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };
	let old_window = function(w, now) {
		if (!w || w.enabled === false || now < 1577836800) return false;
		let lt = localtime(now), mins = lt.hour * 60 + lt.min, day = lt.wday % 7;
		let sm = match(w.start, /^([01]?[0-9]|2[0-3]):([0-5][0-9])$/);
		let em = match(w.end, /^([01]?[0-9]|2[0-3]):([0-5][0-9])$/);
		if (!sm || !em) return false;
		let s = int(sm[1]) * 60 + int(sm[2]), e = int(em[1]) * 60 + int(em[2]);
		if (s == e) return false;
		let has = function(idx) { for (let d in (w.days ?? [])) if (DI[lc(trim('' + d))] == idx) return true; return false; };
		if (s < e) return has(day) && mins >= s && mins < e;
		return (has(day) && mins >= s) || (has((day + 6) % 7) && mins < e);
	};
	let old_eval = function(config, now, pauses, allows) {
		let states = [];
		if (config?.enabled === false) return states;
		for (let p in (config?.profiles ?? [])) {
			let reasons = [], manual_expires = null, schedule = false;
			let exp = pauses ? pauses[p.id] : null;
			if (type(exp) == 'int' && exp > now) { push(reasons, 'manual'); manual_expires = exp; }
			for (let w in (config?.windows ?? [])) {
				if (w.profile == p.id && old_window(w, now) && !((allows?.[p.id] ?? 0) > now)) {
					push(reasons, 'schedule'); schedule = true; break;
				}
			}
			if (length(reasons)) push(states, { profile: p.id, name: p.name, network: p.network, scope: p.scope ?? 'network', macs: p.macs ?? [], reasons: reasons, manual_expires: manual_expires, schedule: schedule });
		}
		return states;
	};
	let old_members = function(config, networks, now, pauses, allows) {
		let netMap = {}; for (let n in (networks ?? [])) netMap[n.name] = n.device;
		let states = old_eval(config, now, pauses, allows), out = [];
		for (let s in states) {
			let timeout = 180;
			if (!s.schedule && s.manual_expires - now < timeout) timeout = s.manual_expires - now;
			if (timeout <= 0) continue;
			if (s.scope == 'person') {
				let seen = {};
				for (let n in (networks ?? [])) {
					let dev = n?.device;
					if (!dev || !match(dev, /^[A-Za-z0-9_.:-]{1,32}$/) || seen[dev]) continue;
					seen[dev] = true; push(out, { device: dev, timeout, profiles: [ s.profile ], macs: s.macs });
				}
				continue;
			}
			let dev = netMap[s.network];
			if (!dev || !match(dev, /^[A-Za-z0-9_.:-]{1,32}$/)) continue;
			push(out, { device: dev, timeout, profiles: [ s.profile ], macs: s.macs });
		}
		return out;
	};
	let old_dns = function(config) {
		let out = [];
		for (let p in (config?.profiles ?? []))
			if ((p.scope == 'devices' || p.scope == 'person') && p.dns && p.dns != 'off') push(out, p);
		return out;
	};
	let canon = function(mapObj, config) {
		let out = {};
		for (let key, exp in (mapObj ?? {})) {
			let person = filter(config.people ?? [], (p) => p.legacy_profile == key)[0];
			if (person) { out['person:' + person.id] = exp; continue; }
			for (let r in (config.rules ?? [])) if (r.legacy_profile == key) out['rule:' + r.id] = exp;
		}
		return out;
	};
	let newPauses = canon(pauses, newC), newAllows = canon(allows, newC);
	let bad = null, count = 0;
	for (let t = start; t <= end; t += step) {
		let mo = old_members(oldC, nets, t, pauses, allows);
		let mn = p.device_memberships(newC, nets, t, newPauses, newAllows);
		let mk = (x) => x.device + '|' + (type(x.profiles) == 'array' ? join(',', x.profiles) : '') + '|' + x.timeout + '|' + (type(x.macs) == 'array' ? join(',', x.macs) : '');
		let so = sort(map(mo, mk)), sn = sort(map(mn, mk));
		if (sprintf('%J', so) != sprintf('%J', sn)) { bad = { t: t, kind: 'members', old: so, new: sn }; break; }
		let dk = (x) => x.id + ':' + x.dns + ':' + (type(x.macs) == 'array' ? join(',', x.macs) : '');
		let dpo = sort(map(old_dns(oldC), dk)), dpn = sort(map(p.dns_profiles(newC), dk));
		if (sprintf('%J', dpo) != sprintf('%J', dpn)) { bad = { t: t, kind: 'dns', old: dpo, new: dpn }; break; }
		let ek = (x) => x.profile + '|' + (x.name == null ? '' : x.name) + '|' + (x.network == null ? '' : x.network) + '|' + (x.scope == null ? '' : x.scope) + '|' + (type(x.macs) == 'array' ? join(',', x.macs) : '') + '|' + (type(x.reasons) == 'array' ? join(',', x.reasons) : '') + '|' + (x.manual_expires == null ? '' : x.manual_expires) + '|' + (x.schedule == null ? '' : x.schedule);
		let eo = sort(map(old_eval(oldC, t, pauses, allows), ek));
		let en = sort(map(p.evaluate(newC, t, newPauses, newAllows), ek));
		if (sprintf('%J', eo) != sprintf('%J', en)) { bad = { t: t, kind: 'eval', old: eo, new: en }; break; }
		count++;
	}
	r = { ok: bad == null, count: count, bad: bad };
}
else { print('{"error":"op"}\n'); exit(1); }
print(sprintf('%J\n', r));
""")

    def write_network(self):
        (self.etc / 'config/network').write_text("""
config interface 'loopback'
\toption device 'lo'

config interface 'lan'
\toption device 'br-lan'

config interface 'kids'
\toption device 'br-lan.20'

config interface 'guest'
\toption device 'br-lan.30'
""")

    def write_firewall(self, sw='0', hw='0'):
        (self.etc / 'config/firewall').write_text(
            "config defaults\n\toption syn_flood '1'\n\toption flow_offloading '%s'\n\toption flow_offloading_hw '%s'\n" % (sw, hw))

    def env(self, **extra):
        env = os.environ.copy()
        env['TZ'] = 'UTC'
        env['PARENTAL_TEST_NFT_STATE'] = str(self.nft_state)
        env['PARENTAL_TEST_NFT_LOG'] = str(self.nft_log)
        env.update(extra)
        return env

    def run(self, op, *args, env=None):
        cmd = [str(self.exe), '-L', str(self.exe.parent / '*.so'), '-L', str(self.root / 'mod/*.uc'), str(self.harness), op]
        cmd += [json.dumps(a) for a in args]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=20,
                             env=self.env(**(env or {})))
        if res.returncode != 0:
            raise AssertionError(f'{op} failed rc={res.returncode}: {res.stderr}\n{res.stdout}')
        return json.loads(res.stdout.strip().splitlines()[-1])

    def run_helper(self, cmd, env=None):
        helper = self.root / 'usr/libexec/easywrt-parental'
        helper.parent.mkdir(parents=True, exist_ok=True)
        helper.write_text((OVERLAY / 'usr/libexec/easywrt-parental').read_text())
        helper.chmod(0o755)
        run_cmd = [str(self.exe), '-L', str(self.exe.parent / '*.so'), '-L', str(self.root / 'mod/*.uc'), str(helper), cmd]
        return subprocess.run(run_cmd, capture_output=True, text=True, timeout=20,
                              env=self.env(**(env or {})))

    @property
    def config_path(self):
        return self.etc / 'config/easywrt_parental'

    @property
    def people_path(self):
        return self.etc / 'config/easywrt_people'

    @property
    def state_dir(self):
        return self.etc / 'easywrt-parental'

    @property
    def runtime_path(self):
        return self.root / 'tmp/easywrt-parental/state.json'

    def draft(self, enabled=True, network='kids', windows=None, name='Kids Wi-Fi'):
        return {
            'enabled': enabled,
            'profiles': [{'id': network, 'name': name, 'network': network}],
            'windows': windows if windows is not None else [
                {'id': 'school', 'profile': network, 'days': ['mon', 'tue'],
                 'start': '22:00', 'end': '07:00', 'enabled': True}
            ]
        }

    def apply_draft(self, draft=None, enabled=None):
        draft = draft or self.draft()
        if enabled is None:
            enabled = draft.get('enabled', True)
        rev = self.run('review', {'config': draft, 'enabled': enabled})
        assert rev['ok'], rev
        return self.run('apply', {'config': draft, 'enabled': enabled,
                                  'confirm': True, 'fingerprint': rev['fingerprint']})

    def table_text(self):
        return self.nft_state.read_text() if self.nft_state.exists() else None

    def cron_text(self):
        return self.crontab_target.read_text() if self.crontab_target.exists() else ''


NETWORKS = [{'name': 'lan', 'device': 'br-lan'},
            {'name': 'kids', 'device': 'br-lan.20'},
            {'name': 'guest', 'device': 'br-lan.30'}]
OFF = {'software': False, 'hardware': False, 'active': False}


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class ParentalPureTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fx = Fixture(tmp.name, self.addCleanup)

    def test_validation_and_roundtrip(self):
        draft = self.fx.draft()
        val = self.fx.run('validate', draft, NETWORKS, OFF, True)
        self.assertTrue(val['ok'], val)
        self.assertEqual(val['config']['windows'][0]['start'], '22:00')
        text = self.fx.run('render_config', val['config'])
        self.assertIn('config policy \'main\'', text)
        self.assertIn('option enabled \'1\'', text)
        parsed = self.fx.run('parse_config', text)
        self.assertTrue(parsed['enabled'])
        self.assertEqual(parsed['profiles'][0]['network'], 'kids')
        self.assertEqual(parsed['windows'][0]['days'], ['mon', 'tue'])

    def test_rejects_line_breaks_in_config_fields(self):
        def breaks(value):
            return [value + '\nx', value + '\n', '\n' + value]
        for v in breaks('kids'):
            draft = self.fx.draft()
            draft['profiles'][0]['id'] = v
            r = self.fx.run('validate', draft, NETWORKS, OFF, True)
            self.assertIn('profile_id', [b['code'] for b in r['blockers']])
        for v in breaks('kids'):
            draft = self.fx.draft()
            draft['profiles'][0]['network'] = v
            r = self.fx.run('validate', draft, NETWORKS, OFF, True)
            self.assertIn('network_required', [b['code'] for b in r['blockers']])
        for v in breaks('02:00:00:00:00:21'):
            draft = self.fx.draft()
            draft['profiles'][0]['scope'] = 'devices'
            draft['profiles'][0]['macs'] = [v]
            r = self.fx.run('validate', draft, NETWORKS, OFF, True)
            self.assertIn('device', [b['code'] for b in r['blockers']])
        for v in breaks('school'):
            draft = self.fx.draft(windows=[{'id': v, 'profile': 'kids', 'days': ['mon'],
                                            'start': '22:00', 'end': '07:00'}])
            r = self.fx.run('validate', draft, NETWORKS, OFF, True)
            self.assertIn('window_id', [b['code'] for b in r['blockers']])

    def test_migration_matches_old_evaluation_across_week_and_dst(self):
        import datetime
        legacy = {
            'enabled': True,
            'profiles': [
                {'id': 'netlan', 'name': 'Net', 'network': 'lan', 'scope': 'network', 'macs': [], 'dns': ''},
                {'id': 'netpaused', 'name': 'Paused net', 'network': 'guest', 'scope': 'network', 'macs': [], 'dns': ''},
                {'id': 'ram', 'name': 'Ram', 'network': 'kids', 'scope': 'devices',
                 'macs': ['02:00:00:00:00:21', '02:00:00:00:00:22'], 'dns': 'kids'},
                {'id': 'guestdns', 'name': 'Guest', 'network': 'kids', 'scope': 'devices',
                 'macs': ['02:00:00:00:00:23'], 'dns': 'standard'},
                {'id': 'teens', 'name': 'Teens', 'scope': 'person',
                 'macs': ['02:00:00:00:00:24'], 'dns': 'strict'},
                {'id': 'noop', 'name': 'Noop', 'scope': 'person', 'macs': ['02:00:00:00:00:25'], 'dns': ''},
            ],
            'windows': [
                {'id': 'w1', 'profile': 'netlan', 'days': ['mon', 'tue', 'wed', 'thu', 'fri'],
                 'start': '21:00', 'end': '07:00', 'enabled': True},
                {'id': 'w2', 'profile': 'netlan', 'days': ['sat'], 'start': '10:00', 'end': '12:00', 'enabled': False},
                {'id': 'w3', 'profile': 'ram', 'days': ['fri'], 'start': '21:00', 'end': '07:00', 'enabled': True},
                {'id': 'w4', 'profile': 'ram', 'days': ['sun'], 'start': '08:00', 'end': '09:00', 'enabled': False},
                {'id': 'w5', 'profile': 'teens', 'days': ['mon'], 'start': '20:00', 'end': '22:00', 'enabled': True},
            ],
        }
        text = self.fx.run('render_config', legacy)
        self.fx.config_path.write_text(text)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': hashlib.sha256(text.encode()).hexdigest(),
            'enabled': True, 'updated': int(time.time())}))
        (self.fx.state_dir / 'state.json').chmod(0o600)
        (self.fx.root / 'fake-init.on').touch()
        rec = self.fx.run('reconcile')
        self.assertTrue(rec.get('ok'), rec)
        migrated = self.fx.config_path.read_text()
        self.assertNotIn("option schema '2'", migrated)
        self.assertIn('config profile "ram"', migrated)
        people_text = self.fx.people_path.read_text()
        self.assertIn("option schema '2'", people_text)
        parsed = self.fx.run('parse_config', people_text)
        self.assertEqual(parsed.get('schema'), 2)
        parsed['legacy_profiles'] = legacy['profiles']
        parsed['legacy_windows'] = legacy['windows']
        parsed['profiles'] = legacy['profiles']
        parsed['windows'] = legacy['windows']
        start = int(datetime.datetime(2026, 3, 28, tzinfo=datetime.timezone.utc).timestamp())
        end = start + 7 * 86400
        now = start
        pauses = {'netpaused': now + 3600, 'ram': now + 7200}
        allows = {'netlan': now + 1800, 'teens': now - 10}
        r = self.fx.run('compare_migration', legacy, parsed, NETWORKS, start, end, 60,
                        pauses, allows, env={'TZ': 'Europe/London'})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['count'], 7 * 1440 + 1)
        rec2 = self.fx.run('reconcile')
        self.assertTrue(rec2.get('ok'), rec2)
        self.assertEqual(self.fx.config_path.read_text(), migrated)

    def test_model_validation_limits_references_and_network_what(self):
        macs = ['02:00:00:00:%02x:%02x' % (i // 256, i % 256) for i in range(65)]
        base = {'schema': 2, 'enabled': True, 'people': [], 'lists': [], 'rules': []}
        m = copy.deepcopy(base)
        m['people'] = [{'id': 'p_a', 'name': 'A', 'macs': macs}]
        r = self.fx.run('validate', m, NETWORKS, OFF, True)
        self.assertIn('too_many_devices', [b['code'] for b in r['blockers']])
        m = copy.deepcopy(base)
        m['lists'] = [{'id': 'b_%d' % i, 'name': 'L%d' % i, 'apps': [], 'domains': ['example.com']}
                      for i in range(65)]
        r = self.fx.run('validate', m, NETWORKS, OFF, True)
        self.assertIn('too_many_lists', [b['code'] for b in r['blockers']])
        m = copy.deepcopy(base)
        m['rules'] = [{'id': 'r_%d' % i, 'who': 'network', 'network': 'lan', 'what': 'internet',
                       'always': True, 'enabled': True} for i in range(193)]
        r = self.fx.run('validate', m, NETWORKS, OFF, True)
        self.assertIn('too_many_rules', [b['code'] for b in r['blockers']])
        m = copy.deepcopy(base)
        m['lists'] = [{'id': 'b_bad', 'name': 'Bad', 'apps': [], 'domains': ['localhost']}]
        r = self.fx.run('validate', m, NETWORKS, OFF, True)
        self.assertIn('list_domain', [b['code'] for b in r['blockers']])
        m = copy.deepcopy(base)
        m['lists'] = [{'id': 'b_big', 'name': 'Big', 'apps': ['app%d' % i for i in range(1999)],
                       'domains': ['a.example', 'b.example']}]
        r = self.fx.run('validate', m, NETWORKS, OFF, True)
        self.assertIn('too_many_entries', [b['code'] for b in r['blockers']])
        m = copy.deepcopy(base)
        m['lists'] = [{'id': 'b_std', 'name': 'Std', 'builtin': 'standard', 'apps': [], 'domains': []}]
        m['rules'] = [{'id': 'r_net', 'who': 'network', 'network': 'lan', 'what': 'lists',
                       'lists': ['b_std'], 'always': True, 'enabled': True}]
        r = self.fx.run('validate', m, NETWORKS, OFF, True)
        self.assertIn('network_what', [b['code'] for b in r['blockers']])
        m = copy.deepcopy(base)
        m['people'] = [{'id': 'p_a', 'name': 'A', 'macs': ['02:00:00:00:00:21']}]
        m['rules'] = [{'id': 'r_p', 'who': 'person', 'person': 'p_missing', 'what': 'internet',
                       'always': True, 'enabled': True}]
        r = self.fx.run('validate', m, NETWORKS, OFF, True)
        self.assertIn('rule_person', [b['code'] for b in r['blockers']])
        m['rules'] = [{'id': 'r_l', 'who': 'devices', 'macs': ['02:00:00:00:00:21'], 'what': 'lists',
                       'lists': ['b_missing'], 'always': True, 'enabled': True}]
        r = self.fx.run('validate', m, NETWORKS, OFF, True)
        self.assertIn('rule_lists', [b['code'] for b in r['blockers']])

    def test_invalid_old_config_is_reported_and_left_alone(self):
        legacy = self.fx.draft(windows=[{'id': 'bad', 'profile': 'kids', 'days': ['mon'],
                                         'start': '25:00', 'end': '07:00', 'enabled': True}])
        text = self.fx.run('render_config', legacy)
        self.fx.config_path.write_text(text)
        st = self.fx.run('status')
        self.assertTrue(st['migration']['needed'])
        self.assertFalse(st['migration']['ok'])
        self.assertTrue(st['migration']['blockers'])
        self.fx.run('reconcile')
        self.assertEqual(self.fx.config_path.read_text(), text)

    def test_failed_migration_restores_old_config(self):
        legacy = self.fx.draft()
        text = self.fx.run('render_config', legacy)
        self.fx.config_path.write_text(text)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': hashlib.sha256(text.encode()).hexdigest(),
            'enabled': True, 'updated': int(time.time())}))
        (self.fx.state_dir / 'state.json').chmod(0o600)
        (self.fx.root / 'fake-init.on').touch()
        r = self.fx.run('reconcile', env={'PARENTAL_TEST_FAIL_VALIDATE': '1'})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'nft_validate')
        self.assertEqual(r['rollback'], 'restored')
        self.assertEqual(self.fx.config_path.read_text(), text)
        self.assertFalse((self.fx.etc / 'config/easywrt_parental.v1').exists())
        st = self.fx.run('status')
        self.assertTrue(st['migration']['needed'])

    def test_rejects_line_breaks_in_network_device_names(self):
        bad_networks = [dict(NETWORKS[0]), dict(NETWORKS[1]), dict(NETWORKS[2])]
        bad_networks[1]['device'] = 'br-lan.20\n'
        legacy = self.fx.draft()
        r = self.fx.run('validate', legacy, bad_networks, OFF, True)
        self.assertIn('network_device', [b['code'] for b in r['blockers']])
        model = {
            'schema': 2, 'enabled': True, 'people': [], 'lists': [], 'pauses': {}, 'allows': {},
            'rules': [{'id': 'r_net', 'name': 'All', 'who': 'network', 'network': 'kids',
                       'what': 'internet', 'always': True, 'enabled': True}],
        }
        r = self.fx.run('validate', model, bad_networks, OFF, True)
        self.assertIn('network_device', [b['code'] for b in r['blockers']])
        r = self.fx.run('validate', model, NETWORKS, OFF, True)
        self.assertTrue(r['ok'], r)

    def test_rejects_bad_windows_networks_and_device_scope(self):
        bad = self.fx.draft(windows=[{'profile': 'kids', 'days': ['mon'], 'start': '22:00', 'end': '22:00'}])
        r = self.fx.run('validate', bad, NETWORKS, OFF, True)
        self.assertIn('equal_endpoints', [b['code'] for b in r['blockers']])
        bad = self.fx.draft(windows=[{'profile': 'kids', 'days': [], 'start': '22:00', 'end': '07:00'}])
        self.assertIn('window_days', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft(windows=[{'profile': 'kids', 'days': ['mon'], 'start': '25:00', 'end': '07:00'}])
        self.assertIn('window_time', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft(network='nope')
        self.assertIn('unknown_network', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft()
        bad['profiles'][0]['macs'] = ['02:00:00:00:00:21']
        self.assertIn('scope', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft()
        bad['profiles'].append({'id': 'kids2', 'name': 'Other', 'network': 'kids'})
        self.assertIn('duplicate_network', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft(windows=[{'id': 'w%d' % i, 'profile': 'kids', 'days': ['mon'],
                                       'start': '22:00', 'end': '07:00'} for i in range(9)])
        self.assertIn('too_many_windows', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])

    def test_rejects_offload_only_when_enabled(self):
        off = {'software': True, 'hardware': False, 'active': True}
        r = self.fx.run('validate', self.fx.draft(), NETWORKS, off, True)
        self.assertIn('offload', [b['code'] for b in r['blockers']])
        r = self.fx.run('validate', self.fx.draft(enabled=False), NETWORKS, off, False)
        self.assertTrue(r['ok'], r)

    def test_window_evaluation_overnight_and_weekday(self):
        w = {'profile': 'kids', 'days': ['mon', 'tue'], 'start': '22:00', 'end': '07:00', 'enabled': True}
        # 2026-01-05 is Monday. 22:30 UTC = 1767652200
        mon2230 = 1767652200
        self.assertTrue(self.fx.run('window_active', w, mon2230))
        self.assertFalse(self.fx.run('window_active', w, mon2230 - 31 * 60))  # 21:59 Monday
        self.assertTrue(self.fx.run('window_active', w, mon2230 + 8 * 3600))  # Tue 06:30
        self.assertFalse(self.fx.run('window_active', w, mon2230 + 8 * 3600 + 1800))  # Tue 07:00
        self.assertFalse(self.fx.run('window_active', w, mon2230 + 48 * 3600))  # Wed 22:30
        # Sunday 22:00 start carries into Monday morning.
        sun2200 = mon2230 - 24 * 3600
        w2 = {'profile': 'kids', 'days': ['sun'], 'start': '22:00', 'end': '07:00', 'enabled': True}
        self.assertTrue(self.fx.run('window_active', w2, sun2200))
        self.assertTrue(self.fx.run('window_active', w2, sun2200 + 8 * 3600))
        self.assertFalse(self.fx.run('window_active', w2, sun2200 + 9 * 3600))

    def test_precedence_and_membership_timeouts(self):
        cfg = {'enabled': True,
               'profiles': [{'id': 'kids', 'name': 'Kids', 'network': 'kids'}],
               'windows': [{'id': 's', 'profile': 'kids', 'days': ['mon'], 'start': '22:00', 'end': '07:00', 'enabled': True}]}
        now = 1767652200
        states = self.fx.run('evaluate', cfg, now, {'kids': now + 600})
        self.assertEqual(states[0]['reasons'], ['manual', 'schedule'])
        m = self.fx.run('memberships', cfg, NETWORKS, now, {'kids': now + 30})
        self.assertEqual(m[0]['device'], 'br-lan.20')
        self.assertEqual(m[0]['timeout'], 180)  # schedule keeps the membership refreshed
        m = self.fx.run('memberships', cfg, NETWORKS, now, {'kids': now + 600})
        self.assertEqual(m[0]['timeout'], 180)
        m = self.fx.run('memberships', cfg, NETWORKS, now, {'kids': now - 1})
        self.assertEqual(m[0]['timeout'], 180)  # schedule still active
        manual_only = {'enabled': True, 'profiles': cfg['profiles'], 'windows': []}
        m = self.fx.run('memberships', manual_only, NETWORKS, now, {'kids': now + 30})
        self.assertEqual(m[0]['timeout'], 30)
        m = self.fx.run('memberships', manual_only, NETWORKS, now, {'kids': now + 600})
        self.assertEqual(m[0]['timeout'], 180)

    def test_nft_rendering_and_ownership(self):
        table = self.fx.run('render_table', [{'device': 'br-lan.20', 'timeout': 180}])
        self.assertIn('table inet easywrt_parental', table)
        self.assertIn('type ifname', table)
        self.assertIn('flags timeout', table)
        self.assertIn('type filter hook forward priority -10; policy accept;', table)
        self.assertIn('iifname @net_ifaces counter drop', table)
        self.assertIn('oifname @net_ifaces counter drop', table)
        self.assertIn('"br-lan.20" timeout 180s', table)
        batch = self.fx.run('build_batch', True, [{'device': 'br-lan.20', 'timeout': 180}])
        self.assertTrue(batch.startswith('delete table inet easywrt_parental\n'))
        self.assertTrue(self.fx.run('is_owned', table))
        self.assertFalse(self.fx.run('is_owned', 'table inet easywrt_parental { chain input { } }'))
        self.assertFalse(self.fx.run('is_owned', 'table inet other { }'))

    def test_read_networks_and_offload(self):
        nets = self.fx.run('read_networks')
        self.assertEqual([n['name'] for n in nets], ['lan', 'kids', 'guest'])
        self.assertEqual(nets[1]['device'], 'br-lan.20')
        self.assertFalse(self.fx.run('read_offload')['active'])
        self.fx.write_firewall(sw='1')
        o = self.fx.run('read_offload')
        self.assertTrue(o['active'] and o['software'])

    def test_cron_line_is_guarded(self):
        line = self.fx.run('cron_line')
        self.assertIn('[ -x ', line)
        self.assertIn(' cron >/dev/null 2>&1 # easywrt-parental', line)


    def test_person_scope_validation_render_and_memberships(self):
        person = {'id': 'alice', 'name': 'Alice', 'scope': 'person',
                  'macs': ['02:00:00:00:00:aa']}
        draft = self.fx.draft(windows=[])
        draft['profiles'] = [person]
        val = self.fx.run('validate', draft, NETWORKS, OFF, True)
        self.assertTrue(val['ok'], val)
        text = self.fx.run('render_config', val['config'])
        self.assertIn('option scope "person"', text)
        self.assertNotIn('option network', text)
        parsed = self.fx.run('parse_config', text)
        self.assertEqual(parsed['profiles'][0]['network'], '')
        self.assertEqual(parsed['profiles'][0]['scope'], 'person')
        self.assertEqual([m.lower() for m in parsed['profiles'][0]['macs']], ['02:00:00:00:00:aa'])

        bad = self.fx.draft(windows=[])
        bad['profiles'] = [dict(person, network='kids')]
        self.assertIn('scope', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft(windows=[])
        bad['profiles'] = [dict(person, macs=[])]
        self.assertIn('scope', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])
        bad = self.fx.draft(windows=[])
        bad['profiles'] = [dict(person), {'id': 'bob', 'name': 'Bob', 'network': 'kids',
                                          'scope': 'devices', 'macs': ['02:00:00:00:00:aa']}]
        self.assertIn('device', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])

        overlap = self.fx.draft(windows=[])
        overlap['profiles'] = [
            {'id': 'kids', 'name': 'Kids', 'network': 'kids'},
            dict(person),
        ]
        self.assertTrue(self.fx.run('validate', overlap, NETWORKS, OFF, True)['ok'])
        bad = self.fx.draft(windows=[])
        bad['profiles'] = [
            {'id': 'kids', 'name': 'Kids', 'network': 'kids'},
            {'id': 'bob', 'name': 'Bob', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:bb']},
        ]
        self.assertIn('duplicate_network', [b['code'] for b in self.fx.run('validate', bad, NETWORKS, OFF, True)['blockers']])

        now = 1767652200
        cfg = {'enabled': True, 'profiles': [dict(person, network='')], 'windows': []}
        states = self.fx.run('evaluate', cfg, now, {'alice': now + 600})
        self.assertEqual(states[0]['scope'], 'person')
        m = self.fx.run('memberships', cfg, NETWORKS, now, {'alice': now + 600})
        self.assertEqual(sorted(x['device'] for x in m), ['br-lan', 'br-lan.20', 'br-lan.30'])
        for x in m:
            self.assertEqual(x['macs'], ['02:00:00:00:00:aa'])
        combined = m + self.fx.run('memberships', self.fx.draft(windows=[]), NETWORKS, now, {'kids': now + 600})
        table = self.fx.run('render_table', combined)
        self.assertIn('"br-lan.20" timeout', table)
        self.assertIn('"br-lan.20" . 02:00:00:00:00:aa timeout', table)
        self.assertIn('"br-lan" . 02:00:00:00:00:aa timeout', table)

    def test_device_identity_helpers_read_real_files(self):
        root = self.fx.root
        sysdir = root / 'sys/class/net'
        (sysdir / 'eth0').mkdir(parents=True)
        (sysdir / 'wlan0').mkdir(parents=True)
        (sysdir / 'eth0/address').write_text('AA:BB:CC:DD:EE:01\n')
        (sysdir / 'wlan0/address').write_text('02:00:00:00:00:02\n')
        self.assertEqual(self.fx.run('router_macs', str(sysdir)),
                         ['02:00:00:00:00:02', 'aa:bb:cc:dd:ee:01'])
        self.assertEqual(self.fx.run('normalize_mac', 'AA:BB:CC:DD:EE:01'), 'aa:bb:cc:dd:ee:01')
        self.assertIsNone(self.fx.run('normalize_mac', 'ff:00:00:00:00:00'))
        self.assertTrue(self.fx.run('is_private_mac', '02:00:00:00:00:01'))
        self.assertFalse(self.fx.run('is_private_mac', '00:11:22:33:44:55'))
        self.assertFalse(self.fx.run('is_private_mac', 'bad'))

        aps = root / 'aps'
        cache = root / 'apscache'
        (aps / '102233445567').mkdir(parents=True)
        (aps / '102233445567/enabled').write_text('1')
        cache.mkdir()
        (cache / '102233445566.json').write_text(json.dumps({
            'mac': '10:22:33:44:55:66',
            'mesh_macs': ['10:22:33:44:55:77'],
            'ports': [{'mac': '10:22:33:44:55:88'}],
        }))
        got = self.fx.run('enrolled_ap_macs', str(aps), str(cache))
        self.assertEqual(got, ['10:22:33:44:55:66', '10:22:33:44:55:67',
                               '10:22:33:44:55:77', '10:22:33:44:55:88'])

        arp = root / 'arp'
        arp.write_text(
            'IP address       HW type     Flags       HW address            Mask     Device\n'
            '192.168.1.50     0x1         0x2         02:00:00:00:00:99     *        br-lan\n'
            '192.168.1.51     0x1         0x0         02:00:00:00:00:98     *        br-lan\n'
            '192.168.1.52     0x1         0x2         02:00:00:00:00:97     *        br-lan\n'
            '192.168.1.52     0x1         0x2         02:00:00:00:00:96     *        br-lan\n')
        self.assertEqual(self.fx.run('arp_mac_for_ip', '192.168.1.50', str(arp)), '02:00:00:00:00:99')
        self.assertIsNone(self.fx.run('arp_mac_for_ip', '192.168.1.51', str(arp)))
        self.assertIsNone(self.fx.run('arp_mac_for_ip', '192.168.1.52', str(arp)))

        base_opts = {'sys_net_dir': str(sysdir), 'aps_dir': str(aps), 'aps_cache_dir': str(cache)}
        r = self.fx.run('check_protected_macs', ['aa:bb:cc:dd:ee:01'], base_opts)
        self.assertTrue(r['protected'])
        self.assertEqual(r['kind'], 'router')
        self.assertIn('aa:bb:cc:dd:ee:01', r['reason'])
        r = self.fx.run('check_protected_macs', ['10:22:33:44:55:66'], base_opts)
        self.assertEqual(r['kind'], 'ap')
        self.assertIn('10:22:33:44:55:66', r['reason'])
        r = self.fx.run('check_protected_macs', ['02:00:00:00:00:99'],
                        dict(base_opts, caller_ip='192.168.1.50', arp_path=str(arp)))
        self.assertEqual(r['kind'], 'caller')
        self.assertIn('02:00:00:00:00:99', r['reason'])
        blockers = self.fx.run('lockout_blockers', {'profiles': [
            {'id': 'alice', 'scope': 'person', 'macs': ['aa:bb:cc:dd:ee:01']},
            {'id': 'bob', 'scope': 'devices', 'network': 'kids', 'macs': ['10:22:33:44:55:66']},
            {'id': 'kids', 'scope': 'network', 'network': 'kids', 'macs': []},
        ]}, base_opts)
        self.assertEqual([b['code'] for b in blockers], ['protected_device', 'protected_device'])
        self.assertEqual([b['mac'] for b in blockers], ['aa:bb:cc:dd:ee:01', '10:22:33:44:55:66'])

    def test_two_non_legacy_people_are_not_collapsed(self):
        config = {'schema': 2, 'enabled': True,
                  'people': [{'id': 'p_a', 'name': 'Internet off', 'macs': []},
                             {'id': 'p_b', 'name': 'Internet off', 'macs': []}],
                  'lists': [], 'rules': [
                      {'id': 'r_a', 'name': 'Internet off', 'who': 'person', 'person': 'p_a',
                       'what': 'internet', 'always': True, 'enabled': True},
                      {'id': 'r_b', 'name': 'Internet off', 'who': 'person', 'person': 'p_b',
                       'what': 'internet', 'always': True, 'enabled': True}]}
        text = self.fx.run('render_config', config)
        parsed = self.fx.run('parse_config', text)
        self.assertEqual(len(parsed['profiles']), 2)
        self.assertEqual(sorted(p['id'] for p in parsed['profiles']), ['a', 'b'])
        self.assertEqual(len(self.fx.run('evaluate', parsed, 1000000000, {})), 2)

    def test_duplicate_nft_members_keep_longest_timeout(self):
        table = self.fx.run('render_table', [
            {'device': 'br-lan', 'timeout': 600, 'profiles': ['a']},
            {'device': 'br-lan', 'timeout': 1200, 'profiles': ['b']},
            {'device': 'br-lan.20', 'timeout': 300, 'profiles': ['a'], 'macs': ['02:00:00:00:00:01']},
            {'device': 'br-lan.20', 'timeout': 900, 'profiles': ['b'], 'macs': ['02:00:00:00:00:01']},
        ])
        self.assertEqual(table.count('"br-lan" timeout 1200s'), 1)
        self.assertNotIn('"br-lan" timeout 600s', table)
        self.assertEqual(table.count('"br-lan.20" . 02:00:00:00:00:01 timeout 900s'), 1)
        self.assertNotIn('timeout 300s', table)

    def test_validation_accepts_empty_rule_name_and_rejects_network_dns_injection(self):
        base = {'schema': 2, 'enabled': True, 'people': [],
                'lists': [{'id': 'l', 'name': 'L', 'builtin': 'strict', 'domains': ['example.com']}],
                'rules': [{'id': 'r', 'name': '', 'who': 'network', 'network': 'kids',
                           'what': 'internet', 'always': True, 'enabled': True}]}
        r = self.fx.run('validate', base, NETWORKS, OFF, True)
        self.assertTrue(r['ok'], r)
        bad = dict(base)
        bad['lists'] = [{'id': 'l', 'name': 'L', 'builtin': 'strict', 'domains': ['bad..example.com']}]
        r = self.fx.run('validate', bad, NETWORKS, OFF, True)
        self.assertFalse(r['ok'])
        legacy = self.fx.draft(windows=[{'id': 'school', 'profile': 'kids', 'days': ['mon'],
                                         'start': '22:00', 'end': '07:00', 'enabled': True}])
        legacy['profiles'][0]['dns'] = 'strict\noption x y'
        text = self.fx.run('render_config', legacy)
        parsed = self.fx.run('parse_config', text)
        self.assertNotIn('strict\n', json.dumps(parsed))


    def test_colliding_legacy_ids_are_not_dropped(self):
        mac1 = '02:00:00:00:01:01'
        mac2 = '02:00:00:00:01:02'
        model = {'schema': 2, 'enabled': True,
                 'people': [{'id': 'p_a', 'name': 'P', 'macs': [mac1]},
                            {'id': 'a', 'name': 'A', 'macs': [mac2]}],
                 'lists': [], 'rules': [
                     {'id': 'r_one', 'name': 'One', 'who': 'person', 'person': 'p_a',
                      'what': 'internet', 'always': True, 'enabled': True},
                     {'id': 'r_two', 'name': 'Two', 'who': 'person', 'person': 'a',
                      'what': 'internet', 'always': True, 'enabled': True}]}
        parsed = self.fx.run('parse_config', self.fx.run('render_config', model))
        by_id = {p['id']: p for p in parsed['profiles']}
        self.assertEqual(len(by_id), 2)
        self.assertEqual(by_id['a']['macs'], [mac1])
        self.assertEqual(by_id['a_2']['macs'], [mac2])

    def test_lists_rule_schedule_does_not_create_internet_window(self):
        mac = '02:00:00:00:01:03'
        model = {'schema': 2, 'enabled': True,
                 'people': [{'id': 'p_k', 'name': 'K', 'macs': [mac]}],
                 'lists': [{'id': 'l_k', 'name': 'Kids DNS', 'builtin': 'kids'}],
                 'rules': [{'id': 'r_k', 'name': 'K', 'who': 'person', 'person': 'p_k',
                            'what': 'lists', 'lists': ['l_k'], 'always': False, 'days': ['mon'],
                            'start': '10:00', 'end': '11:00', 'enabled': True}]}
        parsed = self.fx.run('parse_config', self.fx.run('render_config', model))
        self.assertEqual(parsed['windows'], [])
        self.assertEqual(parsed['profiles'][0]['dns'], 'kids')

    def test_empty_legacy_sections_add_no_comment(self):
        model = {'schema': 2, 'enabled': False, 'people': [], 'lists': [], 'rules': []}
        text = self.fx.run('render_config', model)
        self.assertNotIn('Legacy EasyWRT settings kept for downgrade', text)
        text = self.fx.run('render_config', {'enabled': False, 'profiles': [], 'windows': []})
        self.assertNotIn('Legacy EasyWRT settings kept for downgrade', text)

    def test_pause_target_for_migrated_person_matches_schedule_key(self):
        mac = '02:00:00:00:01:04'
        model = {'schema': 2, 'enabled': True,
                 'people': [{'id': 'p_kids', 'name': 'Kids', 'macs': [mac], 'legacy_profile': 'kids'}],
                 'lists': [], 'rules': [{'id': 'r_kids', 'name': 'Kids', 'who': 'person',
                                         'person': 'p_kids', 'what': 'internet', 'always': True,
                                         'days': [], 'start': '', 'end': '', 'enabled': True,
                                         'legacy_profile': 'kids'}]}
        states = self.fx.run('evaluate_model', model, 1000, {'person:p_kids': 2000}, {})
        self.assertEqual(len(states), 1, states)
        self.assertEqual(states[0]['profile'], 'kids')
        self.assertIn('manual', states[0]['reasons'])

    def test_resume_profile_clears_migrated_person_pause(self):
        draft = self.fx.draft(windows=[{'id': 'school', 'profile': 'kids',
                                        'days': ['mon'], 'start': '22:00', 'end': '07:00', 'enabled': True}])
        draft['profiles'][0]['scope'] = 'devices'
        draft['profiles'][0]['macs'] = ['02:00:00:00:00:ab']
        self.assertTrue(self.fx.apply_draft(draft)['ok'])
        r = self.fx.run('pause', {'target': 'person:p_kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertIn('option target "person:p_kids"', self.fx.people_path.read_text())
        self.assertEqual(r['paused'], ['kids'])
        r = self.fx.run('resume', {'profile': 'kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['paused'], [])
        self.assertFalse(r['still_paused'])
        self.assertNotIn('br-lan.20', self.fx.table_text())

    def test_rules_with_different_targets_and_same_name_both_apply(self):
        model = {'schema': 2, 'enabled': True, 'people': [], 'lists': [], 'rules': [
            {'id': 'r_a', 'who': 'network', 'network': 'lan', 'what': 'internet',
             'always': True, 'enabled': True, 'legacy_profile': 'shared'},
            {'id': 'r_b', 'who': 'devices', 'macs': ['02:00:00:00:00:21'],
             'what': 'internet', 'always': True, 'enabled': True, 'legacy_profile': 'shared'},
        ]}
        states = self.fx.run('evaluate_model', model, 1000, {}, {})
        self.assertEqual(len(states), 2, states)
        self.assertEqual(sorted(x['scope'] for x in states), ['devices', 'network'])

    def test_pause_uses_rule_key_not_legacy_profile_name(self):
        model = {'schema': 2, 'enabled': True, 'people': [], 'lists': [],
                 'legacy_profiles': [{'id': 'r_school', 'name': 'School', 'scope': 'network',
                                      'network': 'guest', 'macs': [], 'dns': ''}],
                 'rules': [{'id': 'r_school', 'who': 'network', 'network': 'kids',
                            'what': 'internet', 'always': True, 'enabled': True}]}
        states = self.fx.run('evaluate_model', model, 1000, {'rule:r_school': 2000}, {})
        by_network = {x['network']: x for x in states}
        self.assertIn('manual', by_network['kids']['reasons'])
        self.assertNotIn('guest', by_network)

    def test_legacy_profile_id_is_never_a_pause_or_allow_target(self):
        import datetime
        model = {'schema': 2, 'enabled': True, 'people': [], 'lists': [],
                 'rules': [{'id': 'r_school', 'who': 'network', 'network': 'kids',
                            'what': 'internet', 'always': False, 'days': ['mon'],
                            'start': '08:00', 'end': '15:00', 'enabled': True,
                            'legacy_profile': 'kids'}]}
        now = int(datetime.datetime(2026, 1, 5, 9, 0, tzinfo=datetime.timezone.utc).timestamp())
        active = self.fx.run('evaluate_model', model, now, {'kids': now + 600}, {'kids': now + 600})
        by_network = {x['network']: x for x in active}
        self.assertIn('schedule', by_network['kids']['reasons'])
        self.assertNotIn('manual', by_network['kids']['reasons'])
        allowed = self.fx.run('evaluate_model', model, now, {}, {'rule:r_school': now + 600})
        self.assertNotIn('kids', {x['network']: x for x in allowed if x['reasons']})
        paused = self.fx.run('evaluate_model', model, now, {'rule:r_school': now + 600}, {})
        by_network = {x['network']: x for x in paused}
        self.assertIn('manual', by_network['kids']['reasons'])


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class ParentalRuntimeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fx = Fixture(tmp.name, self.addCleanup)

    def write_legacy_config(self, text, init=True):
        self.fx.config_path.write_text(text)
        self.fx.config_path.chmod(0o600)
        self.fx.state_dir.mkdir(parents=True, exist_ok=True)
        self.fx.state_dir.chmod(0o700)
        (self.fx.state_dir / 'state.json').write_text(json.dumps({
            'schema': 1, 'generation': hashlib.sha256(text.encode()).hexdigest(),
            'enabled': True, 'updated': int(time.time())}))
        (self.fx.state_dir / 'state.json').chmod(0o600)
        flag = self.fx.root / 'fake-init.on'
        if init:
            flag.touch()
        elif flag.exists():
            flag.unlink()

    def test_review_apply_creates_private_config_table_and_cron(self):
        rev = self.fx.run('review', {'config': self.fx.draft(), 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        self.assertRegex(rev['fingerprint'], r'^[0-9a-f]{64}$')
        bad = self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True,
                                    'confirm': False, 'fingerprint': rev['fingerprint']})
        self.assertEqual(bad['error'], 'confirm')
        stale = self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True,
                                      'confirm': True, 'fingerprint': '0' * 64})
        self.assertEqual(stale['error'], 'stale')
        r = self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True,
                                  'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(r['ok'], r)
        self.assertTrue(r['enabled'])
        self.assertTrue(r['table']['exists'] and r['table']['owned'])
        self.assertTrue(r['cron']['present'])
        self.assertEqual(stat.S_IMODE(self.fx.config_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.fx.state_dir.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((self.fx.state_dir / 'state.json').stat().st_mode), 0o600)
        self.assertIn('start', (self.fx.root / 'fake-init.log').read_text().splitlines())
        self.assertFalse((self.fx.root / 'fake-init.start-locked').exists())
        self.assertIn('table inet easywrt_parental', self.fx.table_text())
        self.assertIn('# easywrt-parental', self.fx.cron_text())
        st = self.fx.run('status')
        self.assertTrue(st['enabled'])
        self.assertEqual(st['config']['profiles'][0]['id'], 'kids')

    def test_device_groups_are_scoped_and_never_escalate_to_a_whole_network(self):
        draft = self.fx.draft(windows=[])
        profile = draft['profiles'][0]
        profile.update(scope='devices', macs=['02:00:00:00:00:AB', '02:00:00:00:00:cd'])
        self.fx.apply_draft(draft)
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        table = self.fx.table_text()
        self.assertIn('"br-lan.20" . 02:00:00:00:00:ab timeout', table)
        self.assertNotIn('"br-lan.20" timeout', table)
        self.assertIn('ether saddr @client_macs counter drop', table)
        for bad in ([], ['ff:00:00:00:00:00'], ['00:00:00:00:00:00'], ['malformed'],
                    ['02:00:00:00:00:cd', '02:00:00:00:00:CD']):
            profile['macs'] = bad
            self.assertFalse(self.fx.run('review', {'config': draft, 'enabled': True})['ok'])

    def test_external_change_and_foreign_rule_are_never_overwritten(self):
        self.fx.apply_draft()
        self.assertTrue((self.fx.root / 'fake-init.on').exists())
        extra = self.fx.table_text().replace('counter drop', 'counter accept', 1)
        self.fx.nft_state.write_text(extra)
        self.assertFalse(self.fx.run('reconcile')['ok'])
        self.assertEqual(self.fx.table_text(), extra)
        self.fx.config_path.write_text('# Changed outside EasyWRT\n')
        self.assertFalse(self.fx.run('review', {'config': self.fx.draft(), 'enabled': True})['ok'])
        self.assertFalse(self.fx.run('disable', {'confirm': True})['ok'])
        self.assertFalse(self.fx.run('recover')['ok'])
        self.assertEqual(self.fx.config_path.read_text(), '# Changed outside EasyWRT\n')

    def test_temporary_access_ends_on_pause(self):
        self.fx.apply_draft()
        args = {'profile': 'kids', 'minutes': 15, 'confirm': True}
        allowed = self.fx.run('resume', args)
        self.assertIn('rule:r_kids_pause', allowed['allows'])
        self.assertFalse(allowed['still_paused'])
        paused = self.fx.run('pause', args)
        self.assertNotIn('rule:r_kids_pause', paused['allows'])
        self.assertTrue(paused['still_paused'])

    def test_manual_pause_and_resume(self):
        self.fx.apply_draft(self.fx.draft(windows=[]))
        bad = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': False})
        self.assertEqual(bad['error'], 'confirm')
        bad = self.fx.run('pause', {'profile': 'kids', 'minutes': 0, 'confirm': True})
        self.assertEqual(bad['error'], 'minutes')
        bad = self.fx.run('pause', {'profile': 'missing', 'minutes': 60, 'confirm': True})
        self.assertEqual(bad['error'], 'not_found')
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertIn('kids', r['paused'])
        self.assertIn('"br-lan.20" timeout', self.fx.table_text())
        people = self.fx.people_path.read_text()
        self.assertIn("config pause", people)
        self.assertIn('option target "rule:r_kids_pause"', people)
        rt = json.loads(self.fx.runtime_path.read_text())
        self.assertNotIn('pauses', rt)
        self.assertEqual(stat.S_IMODE(self.fx.people_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.fx.runtime_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.fx.runtime_path.parent.stat().st_mode), 0o700)
        r = self.fx.run('resume', {'profile': 'kids', 'confirm': False})
        self.assertEqual(r['error'], 'confirm')
        r = self.fx.run('resume', {'profile': 'kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['paused'], [])
        self.assertFalse(r['still_paused'])
        self.assertNotIn('"br-lan.20"', self.fx.table_text())
        self.assertIn('table inet easywrt_parental', self.fx.table_text())

    def test_empty_target_falls_back_to_profile(self):
        self.fx.apply_draft(self.fx.draft(windows=[]))
        r = self.fx.run('pause', {'target': '', 'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertIn('"br-lan.20" timeout', self.fx.table_text())
        r = self.fx.run('resume', {'target': '', 'profile': 'kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertNotIn('"br-lan.20"', self.fx.table_text())

    def test_pause_saved_on_flash_survives_reconcile_and_unrelated_save(self):
        self.fx.apply_draft(self.fx.draft(windows=[]))
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertIn('kids', r['paused'])
        self.assertIn('"br-lan.20" timeout', self.fx.table_text())
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertIn('kids', self.fx.run('status')['paused'])
        draft = self.fx.draft(windows=[])
        draft['profiles'][0]['name'] = 'Children renamed'
        self.assertTrue(self.fx.apply_draft(draft)['ok'])
        self.assertIn('kids', self.fx.run('status')['paused'])
        self.assertIn('"br-lan.20" timeout', self.fx.table_text())
        r = self.fx.run('allow', {'profile': 'kids', 'minutes': 15, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertIn('kids', self.fx.run('status')['paused'])
        draft['profiles'][0]['name'] = 'Children again'
        self.assertTrue(self.fx.apply_draft(draft)['ok'])
        st = self.fx.run('status')
        self.assertIn('kids', st['paused'])
        self.assertIn('rule:r_kids_pause', st['allows'])
        r = self.fx.run('resume', {'profile': 'kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['paused'], [])
        self.assertFalse(r['still_paused'])
        self.assertNotIn('"br-lan.20"', self.fx.table_text())
        self.assertIn('table inet easywrt_parental', self.fx.table_text())

    def test_disable_keeps_valid_v1_with_many_devices_as_v1(self):
        macs = ['02:00:00:00:%02x:%02x' % (i // 256, i % 256) for i in range(64)]
        lines = ["config policy 'main'", "\toption enabled '1'", "\toption version '1'", '',
                 "config profile 'kids'", "\toption name 'Kids'", "\toption network 'kids'",
                 "\toption scope 'devices'"]
        lines += ["\tlist mac '%s'" % m for m in macs]
        lines += ['', "config window 'school'", "\toption profile 'kids'", "\tlist day 'mon'",
                  "\toption start '22:00'", "\toption end '07:00'", "\toption enabled '1'"]
        self.write_legacy_config('\n'.join(lines) + '\n')
        r = self.fx.run('disable', {'confirm': True})
        self.assertTrue(r.get('ok'), r)
        text = self.fx.config_path.read_text()
        self.assertIn("option enabled '0'", text)
        self.assertNotIn("option schema '2'", text)
        self.assertEqual(text.count('list mac'), 64)
        self.assertIsNone(self.fx.table_text())

    def test_disable_keeps_config_and_cleans_owned_state(self):
        self.fx.apply_draft()
        self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        bad = self.fx.run('disable', {'confirm': False})
        self.assertEqual(bad['error'], 'confirm')
        r = self.fx.run('disable', {'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertFalse(r['enabled'])
        self.assertIsNone(self.fx.table_text())
        self.assertNotIn('# easywrt-parental', self.fx.cron_text())
        self.assertTrue(self.fx.config_path.exists())
        self.assertIn('option enabled \'0\'', self.fx.config_path.read_text())
        self.assertIn('config profile "kids"', self.fx.config_path.read_text())
        self.assertIn('config window "school"', self.fx.config_path.read_text())
        self.assertFalse(self.fx.runtime_path.exists())
        self.assertFalse((self.fx.root / 'fake-init.on').exists())

    def test_stop_quiesces_and_retains_config_and_fails_loudly(self):
        self.fx.apply_draft()
        r = self.fx.run('stop')
        self.assertTrue(r['ok'], r)
        self.assertIsNone(self.fx.table_text())
        self.assertNotIn('# easywrt-parental', self.fx.cron_text())
        self.assertTrue(self.fx.config_path.exists())
        # Failure path: cron write fails and nft delete fails.
        self.fx.apply_draft()
        self.fx.write_module(crontab_install=self.fx.fail_crontab)
        res = self.fx.run_helper('stop', env={'PARENTAL_TEST_FAIL_DELETE': '1'})
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        # Owned table is still there because deletion failed; config retained.
        self.assertIn('table inet easywrt_parental', self.fx.table_text())
        self.assertTrue(self.fx.config_path.exists())

    def test_inactive_reinstall_needs_a_new_review(self):
        self.fx.apply_draft()
        self.assertTrue(self.fx.run('stop')['ok'])
        (self.fx.root / 'fake-init.on').unlink()
        self.assertFalse(self.fx.run('status')['boot'])
        self.assertFalse(self.fx.run('recover')['ok'])
        self.assertFalse(self.fx.run('pause', {'profile': 'kids', 'minutes': 30, 'confirm': True})['ok'])
        self.fx.run('reconcile')
        self.assertIsNone(self.fx.table_text())
        self.assertTrue(self.fx.apply_draft()['ok'])
        self.assertTrue(self.fx.run('status')['boot'])

    def test_offload_rejected_and_quiesces_owned_table(self):
        self.fx.write_firewall(sw='1')
        rev = self.fx.run('review', {'config': self.fx.draft(), 'enabled': True})
        self.assertFalse(rev['ok'])
        self.assertIn('offload', [b['code'] for b in rev['blockers']])
        r = self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True,
                                  'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'offload')
        self.assertFalse(self.fx.config_path.exists())
        # Create valid state, then turn on offload; reconcile must quiesce the owned table.
        self.fx.write_firewall(sw='0')
        self.fx.apply_draft()
        self.assertIsNotNone(self.fx.table_text())
        self.fx.write_firewall(hw='1')
        r = self.fx.run('reconcile')
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'offload')
        self.assertIsNone(self.fx.table_text())
        self.assertTrue(self.fx.config_path.exists())

    def test_reconcile_retries_when_a_network_device_is_missing(self):
        draft = {
            'enabled': True,
            'profiles': [
                {'id': 'kids', 'name': 'Kids', 'network': 'kids'},
                {'id': 'guest', 'name': 'Guest', 'network': 'guest'},
            ],
            'windows': []
        }
        self.assertTrue(self.fx.apply_draft(draft)['ok'])
        self.assertTrue(self.fx.run('stop')['ok'])
        (self.fx.etc / 'config/network').write_text(
            "config interface 'loopback'\n\toption device 'lo'\n\n"
            "config interface 'lan'\n\toption device 'br-lan'\n\n"
            "config interface 'kids'\n\n"
            "config interface 'guest'\n\toption device 'br-lan.30'\n")
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertTrue(r['enabled'])
        self.assertIn('# easywrt-parental', self.fx.cron_text())
        r = self.fx.run('pause', {'profile': 'guest', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertIn('"br-lan.30" timeout', self.fx.table_text())
        self.assertNotIn('"br-lan.20"', self.fx.table_text())
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertFalse(rev['ok'])
        self.assertIn('network_device', [b['code'] for b in rev['blockers']])

    def test_reconcile_keeps_cron_after_validation_or_apply_errors(self):
        self.fx.apply_draft()
        self.fx.run('stop')
        self.fx.write_firewall(sw='1')
        r = self.fx.run('reconcile')
        self.assertEqual(r['error'], 'offload')
        self.assertIn('# easywrt-parental', self.fx.cron_text())
        self.fx.write_firewall(sw='0')
        r = self.fx.run('reconcile', env={'PARENTAL_TEST_FAIL_APPLY': '1'})
        self.assertEqual(r['error'], 'nft_apply')
        self.assertIn('# easywrt-parental', self.fx.cron_text())

    def test_live_flowtable_also_rejects(self):
        rev = self.fx.run('review', {'config': self.fx.draft(), 'enabled': True},
                          env={'PARENTAL_TEST_LIVE_FLOWTABLE': '1'})
        self.assertFalse(rev['ok'])
        self.assertTrue(rev['offload']['live'])
        self.assertIn('offload', [b['code'] for b in rev['blockers']])

    def test_foreign_table_collision_is_not_deleted(self):
        foreign = 'table inet easywrt_parental {\n\tchain custom {\n\t\ttype filter hook forward priority 0; policy accept;\n\t}\n}\n'
        self.fx.nft_state.write_text(foreign)
        rev = self.fx.run('review', {'config': self.fx.draft(), 'enabled': True})
        r = self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True,
                                  'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'collision')
        self.assertEqual(self.fx.table_text(), foreign)
        self.assertFalse(self.fx.config_path.exists())
        r = self.fx.run('stop')
        self.assertFalse(r['ok'])
        self.assertIn('collision', r['failures'])
        self.assertEqual(self.fx.table_text(), foreign)

    def test_invalid_batch_rolls_back_config_and_keeps_old_table(self):
        self.fx.apply_draft()
        old_config = self.fx.config_path.read_text()
        old_table = self.fx.table_text()
        # Pause first so the old table has a membership.
        self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        old_table = self.fx.table_text()
        draft = self.fx.draft(windows=[{'id': 'new', 'profile': 'kids', 'days': ['sat'],
                                        'start': '10:00', 'end': '11:00', 'enabled': True}])
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        r = self.fx.run('apply', {'config': draft, 'enabled': True, 'confirm': True,
                                  'fingerprint': rev['fingerprint']},
                        env={'PARENTAL_TEST_FAIL_VALIDATE': '1'})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'nft_validate')
        self.assertEqual(r['rollback'], 'restored')
        self.assertEqual(self.fx.config_path.read_text(), old_config)
        self.assertEqual(self.fx.table_text(), old_table)

    def test_failed_pause_restores_previous_runtime_and_table(self):
        self.fx.apply_draft(self.fx.draft(windows=[]))
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True},
                        env={'PARENTAL_TEST_FAIL_VALIDATE': '1'})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'nft_validate')
        self.assertNotIn("config pause", self.fx.people_path.read_text())
        self.assertEqual(self.fx.run('status')['paused'], [])
        self.assertNotIn('"br-lan.20"', self.fx.table_text())

    def test_recover_rebuilds_after_manual_deletion(self):
        self.fx.apply_draft()
        self.fx.nft_state.unlink()
        st = self.fx.run('status')
        self.assertTrue(st['enabled'])
        self.assertFalse(st['table']['exists'])
        r = self.fx.run('recover')
        self.assertTrue(r['ok'], r)
        self.assertTrue(r['table']['exists'])
        self.assertTrue(r['cron']['present'])

    def test_a_save_cut_short_by_power_loss_is_settled_at_the_next_start(self):
        module = self.fx.mod / 'parental.uc'
        source = module.read_text()
        self.assertTrue(self.fx.apply_draft()['ok'])
        old = self.fx.config_path.read_text()
        draft = self.fx.draft(windows=[], name='Children')
        cuts = {
            'let error = null;\n\tif (current_generation() !== gen': 'old',
            "let result = model.enabled ? reconcile_model(model, { sync: 'always' }) : cleanup_disabled();": 'old',
            "if (!finish_tx('parental').ok) return { ok: false, error: 'recovery' };\n\tif (snap.id)": 'new',
        }
        for line, kept in cuts.items():
            with self.subTest(line=line):
                self.assertEqual(source.count(line), 1)
                rev = self.fx.run('review', {'config': draft, 'enabled': True})
                module.write_text(source.replace(line, 'exit(9);\n' + line))
                with self.assertRaisesRegex(AssertionError, 'rc=9'):
                    self.fx.run('apply', {'config': draft, 'enabled': True, 'confirm': True,
                                          'fingerprint': rev['fingerprint']})
                module.write_text(source)
                self.fx.nft_state.unlink(missing_ok=True)
                self.assertTrue(self.fx.run('status')['recovery'])
                started = self.fx.run('start')
                self.assertTrue(started['ok'], started)
                status = self.fx.run('status')
                self.assertFalse(status['recovery'])
                self.assertTrue(status['enabled'] and status['table']['exists'] and status['cron']['present'])
                self.assertEqual(self.fx.config_path.read_text() == old, kept == 'old')
                self.assertTrue(self.fx.apply_draft(self.fx.draft())['ok'], 'saving works again')
                self.assertEqual(self.fx.config_path.read_text(), old)

    def test_turning_unchanged_controls_back_on_survives_a_power_loss(self):
        module = self.fx.mod / 'parental.uc'
        source = module.read_text()
        self.assertTrue(self.fx.apply_draft()['ok'])
        for line, on in {
            "let result = model.enabled ? reconcile_model(model, { sync: 'always' }) : cleanup_disabled();": False,
            "if (!finish_tx('parental').ok) return { ok: false, error: 'recovery' };\n\tif (snap.id)": True,
        }.items():
            with self.subTest(on=on):
                (self.fx.root / 'fake-init.on').unlink()
                rev = self.fx.run('review', {'config': self.fx.draft(), 'enabled': True})
                module.write_text(source.replace(line, 'exit(9);\n' + line))
                with self.assertRaisesRegex(AssertionError, 'rc=9'):
                    self.fx.run('apply', {'config': self.fx.draft(), 'enabled': True, 'confirm': True,
                                          'fingerprint': rev['fingerprint']})
                module.write_text(source)
                self.assertTrue(self.fx.run('start')['ok'])
                status = self.fx.run('status')
                self.assertFalse(status['recovery'])
                self.assertEqual((self.fx.root / 'fake-init.on').exists(), on)
                self.assertEqual(status['table']['exists'], on)
                self.assertTrue(self.fx.apply_draft()['ok'])

    def test_absent_config_is_safe_noop(self):
        st = self.fx.run('status')
        self.assertFalse(st['present'])
        self.assertFalse(st['enabled'])
        self.assertEqual(st['config']['profiles'], [])
        r = self.fx.run('disable', {'confirm': True})
        self.assertTrue(r['ok'])
        r = self.fx.run('stop')
        self.assertTrue(r['ok'])
        r = self.fx.run('recover')
        self.assertTrue(r['ok'])
        self.assertFalse(self.fx.config_path.exists())

    def test_init_and_helper_are_executable_and_stop_returns_status(self):
        helper = OVERLAY / 'usr/libexec/easywrt-parental'
        init = OVERLAY / 'etc/init.d/easywrt-parental'
        self.assertTrue(os.access(helper, os.X_OK))
        self.assertTrue(os.access(init, os.X_OK))
        text = init.read_text()
        self.assertIn('/usr/libexec/easywrt-parental stop', text)
        self.assertNotIn('procd_open_instance', text)
        res = self.fx.run_helper('stop')
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)

    def test_failed_stop_preserves_active_pause_runtime_and_cron(self):
        self.fx.apply_draft(self.fx.draft(windows=[]))
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        before = self.fx.runtime_path.read_text()
        res = self.fx.run_helper('stop', env={'PARENTAL_TEST_FAIL_DELETE': '1'})
        self.assertNotEqual(res.returncode, 0)
        self.assertEqual(self.fx.runtime_path.read_text(), before)
        self.assertIn('# easywrt-parental', self.fx.cron_text())
        self.assertIn('table inet easywrt_parental', self.fx.table_text())

    def test_removal_lock_blocks_parental_changes_until_released(self):
        self.fx.apply_draft(self.fx.draft(windows=[]))
        runtime = self.fx.root / 'tmp/easywrt-parental'
        runtime.mkdir(parents=True, exist_ok=True)
        runtime.chmod(0o700)
        lock = runtime / 'removal.lock'
        fd = os.open(lock, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            r = self.fx.run('pause', {'profile': 'kids', 'minutes': 30, 'confirm': True})
            self.assertFalse(r['ok'])
            self.assertEqual(r['error'], 'lock')
            r = self.fx.run('reconcile')
            self.assertFalse(r['ok'])
            self.assertEqual(r['error'], 'lock')
        finally:
            os.close(fd)
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 30, 'confirm': True})
        self.assertTrue(r['ok'], r)

    def test_runtime_remaining_time_does_not_increase_on_backward_clock_step(self):
        wall, mono = 2000000000, 1000
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text(str(mono))
        self.fx.write_module(fake_clock=True)
        self.fx.apply_draft(self.fx.draft(windows=[]))
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        env = {
            'PARENTAL_TEST_STEP_CLOCK_FILE': str(self.fx.root / 'clock-wall'),
            'PARENTAL_TEST_STEP_CLOCK_VALUE': str(wall - 3600),
        }
        r = self.fx.run('reconcile', env=env)
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        left = st['pauses']['rule:r_kids_pause'] - st['time']
        self.assertLessEqual(left, 3600)
        self.assertGreater(left, 3500)

    def test_runtime_failure_branch_does_not_extend_pause_on_backward_clock(self):
        wall, mono = 2000000000, 1000
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text(str(mono))
        self.fx.write_module(fake_clock=True)
        self.fx.apply_draft(self.fx.draft(windows=[]))
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        env = {
            'PARENTAL_TEST_STEP_CLOCK_FILE': str(self.fx.root / 'clock-wall'),
            'PARENTAL_TEST_STEP_CLOCK_VALUE': str(wall - 3600),
            'PARENTAL_TEST_FAIL_APPLY': '1',
        }
        r = self.fx.run('reconcile', env=env)
        self.assertEqual(r['error'], 'nft_apply')
        st = self.fx.run('status')
        left = st['pauses']['rule:r_kids_pause'] - st['time']
        self.assertLessEqual(left, 3600)
        self.assertGreater(left, 3500)

    def _write_protected_fixture(self):
        sysdir = self.fx.root / 'sys/class/net/eth0'
        sysdir.mkdir(parents=True)
        (sysdir / 'address').write_text('aa:bb:cc:dd:ee:01\n')
        aps = self.fx.root / 'etc/easywrt-aps/102233445566'
        aps.mkdir(parents=True)
        (aps / 'enabled').write_text('1')

    def test_person_blocks_on_every_network_and_follows_a_new_network(self):
        draft = self.fx.draft(windows=[])
        draft['profiles'] = [{'id': 'alice', 'name': 'Alice', 'scope': 'person',
                              'macs': ['02:00:00:00:00:aa']}]
        self.fx.apply_draft(draft)
        r = self.fx.run('pause', {'profile': 'alice', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        table = self.fx.table_text()
        for dev in ('br-lan', 'br-lan.20', 'br-lan.30'):
            self.assertIn('"%s" . 02:00:00:00:00:aa timeout' % dev, table)
        with open(self.fx.etc / 'config/network', 'a') as f:
            f.write("\nconfig interface 'iot'\n\toption device 'br-lan.40'\n")
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertIn('"br-lan.40" . 02:00:00:00:00:aa timeout', self.fx.table_text())

    def test_lockout_refuses_router_ap_and_reports_unknown_caller(self):
        self._write_protected_fixture()
        draft = self.fx.draft(windows=[])
        draft['profiles'] = [{'id': 'alice', 'name': 'Alice', 'scope': 'person',
                              'macs': ['aa:bb:cc:dd:ee:01']}]
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertFalse(rev['ok'])
        self.assertEqual(rev['blockers'][0]['code'], 'protected_device')
        self.assertIn('aa:bb:cc:dd:ee:01', rev['blockers'][0]['message'])
        draft['profiles'] = [{'id': 'bob', 'name': 'Bob', 'network': 'kids', 'scope': 'devices',
                              'macs': ['10:22:33:44:55:66']}]
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertFalse(rev['ok'])
        self.assertIn('10:22:33:44:55:66', rev['blockers'][0]['message'])

        draft['profiles'] = [{'id': 'alice', 'name': 'Alice', 'scope': 'person',
                              'macs': ['02:00:00:00:00:aa']}]
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        self.assertIn('caller_unknown', [n['code'] for n in rev['notices']])
        applied = self.fx.run('apply', {'config': draft, 'enabled': True,
                                        'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(applied['ok'], applied)
        self.assertIn('caller_unknown', [n['code'] for n in applied.get('notices', [])])

    def test_lockout_refuses_the_device_showing_the_page(self):
        arp = self.fx.root / 'proc/net/arp'
        arp.parent.mkdir(parents=True)
        arp.write_text(
            'IP address       HW type     Flags       HW address            Mask     Device\n'
            '192.168.1.50     0x1         0x2         02:00:00:00:00:aa     *        br-lan\n'
            '192.168.1.51     0x1         0x2         02:00:00:00:00:bb     *        br-lan\n')
        draft = self.fx.draft(windows=[])
        draft['profiles'] = [{'id': 'alice', 'name': 'Alice', 'scope': 'person',
                              'macs': ['02:00:00:00:00:aa']}]
        for ip in ('192.168.1.50', '::ffff:192.168.1.50'):
            rev = self.fx.run('review', {'config': draft, 'enabled': True, 'caller_ip': ip})
            self.assertFalse(rev['ok'])
            self.assertEqual(rev['blockers'][0]['kind'], 'caller')
            self.assertEqual(rev['notices'], [])
        rev = self.fx.run('review', {'config': draft, 'enabled': True, 'caller_ip': '192.168.1.51'})
        self.assertTrue(rev['ok'], rev)
        self.assertEqual(rev['notices'], [])
        r = self.fx.run('apply', {'config': draft, 'enabled': True, 'confirm': True,
                                  'fingerprint': rev['fingerprint'], 'caller_ip': '192.168.1.51'})
        self.assertTrue(r['ok'], r)
        r = self.fx.run('pause', {'profile': 'alice', 'minutes': 60, 'confirm': True, 'caller_ip': '192.168.1.50'})
        self.assertEqual(r['error'], 'protected_device')
        r = self.fx.run('pause', {'profile': 'alice', 'minutes': 60, 'confirm': True, 'caller_ip': '192.168.1.51'})
        self.assertTrue(r['ok'], r)

    def test_person_on_two_networks_with_one_interface_is_added_once(self):
        with open(self.fx.etc / 'config/network', 'a') as f:
            f.write("\nconfig interface 'lan_alias'\n\toption device 'br-lan'\n")
        draft = self.fx.draft(windows=[])
        draft['profiles'] = [{'id': 'alice', 'name': 'Alice', 'scope': 'person',
                              'macs': ['02:00:00:00:00:aa']}]
        self.fx.apply_draft(draft)
        r = self.fx.run('pause', {'profile': 'alice', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.fx.table_text().count('"br-lan" . 02:00:00:00:00:aa timeout'), 1)

    def test_saved_protected_profile_warns_but_still_enforces(self):
        self._write_protected_fixture()
        normal = '02:00:00:00:00:aa'
        draft = self.fx.draft(windows=[])
        draft['profiles'] = [{'id': 'alice', 'name': 'Alice', 'scope': 'person', 'macs': [normal]}]
        self.fx.apply_draft(draft)
        r = self.fx.run('pause', {'profile': 'alice', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        text = self.fx.people_path.read_text().replace(normal, 'aa:bb:cc:dd:ee:01')
        self.fx.people_path.write_text(text)
        state_path = self.fx.state_dir / 'state.json'
        state = json.loads(state_path.read_text())
        state['model_generation'] = hashlib.sha256(text.encode()).hexdigest()
        state_path.write_text(json.dumps(state))
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertIn('"br-lan.20" . aa:bb:cc:dd:ee:01 timeout', self.fx.table_text())
        st = self.fx.run('status')
        self.assertTrue(st['enabled'])
        self.assertIn('protected_device', [w['code'] for w in st['warnings']])
        self.assertIn('aa:bb:cc:dd:ee:01', st['warnings'][0]['message'])
        self.assertIn('Its restrictions still apply', st['warnings'][0]['message'])
        self.assertNotIn('Cannot block', st['warnings'][0]['message'])
        r = self.fx.run('pause', {'profile': 'alice', 'minutes': 60, 'confirm': True})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'protected_device')

    def test_several_saved_protected_profiles_can_be_cleaned_one_by_one(self):
        self._write_protected_fixture()
        one, two = 'aa:bb:cc:dd:ee:01', '10:22:33:44:55:66'
        draft = self.fx.draft(windows=[])
        draft['profiles'] = [
            {'id': 'alice', 'name': 'Alice', 'scope': 'person', 'macs': ['02:00:00:00:00:aa', '02:00:00:00:00:01']},
            {'id': 'bob', 'name': 'Bob', 'scope': 'person', 'macs': ['02:00:00:00:00:bb', '02:00:00:00:00:02']}]
        self.fx.apply_draft(draft)
        text = self.fx.people_path.read_text().replace('02:00:00:00:00:01', one).replace('02:00:00:00:00:02', two)
        self.fx.people_path.write_text(text)
        state_path = self.fx.state_dir / 'state.json'
        state = json.loads(state_path.read_text())
        state['model_generation'] = hashlib.sha256(text.encode()).hexdigest()
        state_path.write_text(json.dumps(state))
        draft['profiles'][0]['macs'] = ['02:00:00:00:00:aa']
        draft['profiles'][1]['macs'] = ['02:00:00:00:00:bb', two]
        self.fx.apply_draft(draft)
        self.assertEqual([w['mac'] for w in self.fx.run('status')['warnings']], [two])
        draft['profiles'][0]['macs'] = ['02:00:00:00:00:aa', one]
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertEqual([b.get('mac') for b in rev['blockers']], [one])
        self.assertTrue(self.fx.run('disable', {'confirm': True})['ok'])
        warning = self.fx.run('status')['warnings'][0]['message']
        self.assertNotIn('still apply', warning)
        draft['profiles'][0]['macs'] = ['02:00:00:00:00:aa']
        rev = self.fx.run('review', {'config': draft, 'enabled': True})
        self.assertEqual([b.get('mac') for b in rev['blockers']], [two])


    def test_long_legacy_ids_are_bounded_and_unique(self):
        longname = 'N' * 60
        longid = 'i' * 32
        legacy = self.fx.draft(windows=[{'id': 'w' * 32, 'profile': longid, 'days': ['mon'],
                                         'start': '22:00', 'end': '07:00', 'enabled': True}],
                               name=longname)
        legacy['profiles'][0]['id'] = longid
        text = self.fx.run('render_config', legacy)
        self.write_legacy_config(text)
        st = self.fx.run('status')
        self.assertTrue(st['migration']['ok'], st['migration'])
        r = self.fx.run('reconcile')
        self.assertTrue(r.get('ok'), r)
        parsed = self.fx.run('parse_config', self.fx.config_path.read_text())
        self.assertEqual(len(parsed['profiles']), 1)
        self.assertTrue(0 < len(parsed['profiles'][0]['id']) <= 32)
        self.assertTrue(0 < len(parsed['windows'][0]['id']) <= 32)

    def test_allow_skips_schedule_but_never_ends_manual_pause(self):
        draft = self.fx.draft(windows=[{'id': 'all', 'profile': 'kids',
                                        'days': ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
                                        'start': '00:00', 'end': '23:59', 'enabled': True},
                                       {'id': 'last', 'profile': 'kids',
                                        'days': ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
                                        'start': '23:59', 'end': '00:00', 'enabled': True}])
        self.assertTrue(self.fx.apply_draft(draft)['ok'])
        self.assertIn('br-lan.20', self.fx.table_text())
        r = self.fx.run('allow', {'profile': 'kids', 'minutes': 30, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertNotIn('br-lan.20', self.fx.table_text())
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertIn('br-lan.20', self.fx.table_text())
        r = self.fx.run('allow', {'profile': 'kids', 'minutes': 30, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertTrue(r.get('still_paused'))
        self.assertIn('br-lan.20', self.fx.table_text())
        r = self.fx.run('resume', {'profile': 'kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertIn('br-lan.20', self.fx.table_text())

    def test_resume_with_minutes_does_not_hide_running_manual_pause(self):
        draft = self.fx.draft(windows=[])
        self.assertTrue(self.fx.apply_draft(draft)['ok'])
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertIn('br-lan.20', self.fx.table_text())
        r = self.fx.run('resume', {'profile': 'kids', 'minutes': 30, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertTrue(r.get('still_paused'))
        self.assertIn('rule:r_kids_pause', self.fx.run('status').get('pauses', {}))
        self.assertIn('br-lan.20', self.fx.table_text())
        r = self.fx.run('resume', {'profile': 'kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertFalse(r.get('still_paused'))
        self.assertNotIn('br-lan.20', self.fx.table_text())

    def test_removed_whole_network_rule_is_pruned_from_config_status_and_table(self):
        legacy = [{'id': 'kids', 'name': 'Kids Net', 'scope': 'network', 'network': 'kids', 'macs': [], 'dns': ''}]
        config = {'schema': 2, 'enabled': True, 'people': [], 'lists': [],
                  'legacy_profiles': legacy, 'legacy_windows': [],
                  'rules': [{'id': 'r_kids', 'name': 'Kids Net', 'who': 'network', 'network': 'kids',
                             'what': 'internet', 'always': True, 'enabled': True, 'legacy_profile': 'kids'}]}
        rev = self.fx.run('review', {'config': config, 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        r = self.fx.run('apply', {'config': config, 'enabled': True, 'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(r['ok'], r)
        self.assertIn('br-lan.20', self.fx.table_text())
        self.assertIn('Kids Net', self.fx.people_path.read_text())
        config['rules'] = []
        rev = self.fx.run('review', {'config': config, 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        r = self.fx.run('apply', {'config': config, 'enabled': True, 'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        self.assertNotIn('kids', [p['id'] for p in st['config']['profiles']])
        self.assertNotIn('br-lan.20', self.fx.table_text())
        self.assertNotIn('Kids Net', self.fx.people_path.read_text())

    def test_runtime_target_keys_survive_and_resume_clears(self):
        config = {'schema': 2, 'enabled': True,
                  'people': [{'id': 'p1', 'name': 'Kid', 'macs': ['02:00:00:00:00:01']}],
                  'lists': [],
                  'rules': [{'id': 'r1', 'name': 'Internet', 'who': 'person', 'person': 'p1',
                             'what': 'internet', 'always': True, 'enabled': True}]}
        rev = self.fx.run('review', {'config': config, 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        r = self.fx.run('apply', {'config': config, 'enabled': True, 'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(r['ok'], r)
        self.assertIn('02:00:00:00:00:01', self.fx.table_text())
        r = self.fx.run('pause', {'target': 'rule:r1', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        self.assertIn('rule:r1', st.get('pauses', {}))
        self.assertIn('02:00:00:00:00:01', self.fx.table_text())
        r = self.fx.run('allow', {'target': 'rule:r1', 'minutes': 30, 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertTrue(r.get('still_paused'))
        self.assertIn('rule:r1', self.fx.run('status').get('pauses', {}))
        r = self.fx.run('resume', {'target': 'rule:r1', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertNotIn('rule:r1', self.fx.run('status').get('pauses', {}))

    def test_migration_keeps_network_profile_and_dns(self):
        legacy = self.fx.draft(windows=[{'id': 'school', 'profile': 'kids', 'days': ['mon'],
                                         'start': '22:00', 'end': '07:00', 'enabled': True}])
        legacy['profiles'][0]['dns'] = 'strict'
        text = self.fx.run('render_config', legacy)
        self.write_legacy_config(text)
        st = self.fx.run('status')
        self.assertTrue(st['migration']['ok'], st['migration'])
        self.assertTrue(st['migration']['needed'])
        r = self.fx.run('reconcile')
        self.assertTrue(r.get('ok'), r)
        parsed = self.fx.run('parse_config', self.fx.config_path.read_text())
        self.assertEqual(parsed['profiles'][0]['network'], 'kids')
        self.assertEqual(parsed['profiles'][0]['dns'], '')

    def test_old_page_cannot_destroy_v2_only_data(self):
        config = {'schema': 2, 'enabled': True,
                  'people': [{'id': 'p1', 'name': 'Kid', 'macs': ['02:00:00:00:00:01']}],
                  'lists': [{'id': 'l1', 'name': 'Bad', 'builtin': 'strict', 'domains': ['bad.example.com']}],
                  'rules': [{'id': 'r1', 'name': 'Always off', 'who': 'person', 'person': 'p1',
                             'what': 'internet', 'always': True, 'enabled': True}]}
        rev = self.fx.run('review', {'config': config, 'enabled': True})
        self.assertTrue(rev['ok'], rev)
        r = self.fx.run('apply', {'config': config, 'enabled': True, 'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(r['ok'], r)
        before = self.fx.config_path.read_text()
        legacy = self.fx.draft()
        r = self.fx.run('review', {'config': legacy, 'enabled': True})
        self.assertTrue(r['ok'], r)
        saved = self.fx.run('apply', {'config': legacy, 'enabled': True, 'confirm': True, 'fingerprint': r['fingerprint']})
        self.assertFalse(saved.get('ok', True))
        self.assertEqual(saved.get('error'), 'v2_config')
        self.assertEqual(self.fx.config_path.read_text(), before)

    def test_disabled_init_does_not_migrate(self):
        legacy = self.fx.draft()
        text = self.fx.run('render_config', legacy)
        self.write_legacy_config(text, init=False)
        r = self.fx.run('reconcile')
        self.assertTrue(r.get('ok'), r)
        self.assertEqual(self.fx.config_path.read_text(), text)
        self.assertFalse(self.fx.run('status')['migration'].get('migrated'))


    def test_pause_before_clock_set_survives_reboot_without_extending(self):
        wall = 1800000000
        (self.fx.root / 'clock-wall').write_text('50')
        (self.fx.root / 'clock-mono').write_text('10')
        self.fx.write_module(fake_clock=True)
        self.assertTrue(self.fx.apply_draft(self.fx.draft(windows=[]))['ok'])
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 30, 'confirm': True})
        self.assertTrue(r['ok'], r)
        people = self.fx.people_path.read_text()
        self.assertIn('option until "0"', people)
        self.assertIn('option uptime "10"', people)
        self.assertIn('option boot "test-boot"', people)
        (self.fx.root / 'clock-mono').write_text('5')
        (self.fx.root / 'proc/sys/kernel/random/boot_id').write_text('test-boot-2\n')
        shutil.rmtree(self.fx.root / 'tmp/easywrt-parental', ignore_errors=True)
        self.fx.nft_state.unlink(missing_ok=True)
        r = self.fx.run('start')
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        self.assertIn('kids', st['paused'])
        left = st['pauses']['rule:r_kids_pause'] - st['time']
        self.assertGreater(left, 1790)
        self.assertLessEqual(left, 1800)
        (self.fx.root / 'clock-mono').write_text('1005')
        st = self.fx.run('status')
        left = st['pauses']['rule:r_kids_pause'] - st['time']
        self.assertGreater(left, 0)
        self.assertLessEqual(left, 800)
        (self.fx.root / 'clock-wall').write_text(str(wall))
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        self.assertIn('kids', st['paused'])
        left = st['pauses']['rule:r_kids_pause'] - st['time']
        self.assertGreater(left, 0)
        self.assertLessEqual(left, 800)
        self.assertIn('option until "' + str(wall + left) + '"', self.fx.people_path.read_text())
        (self.fx.root / 'clock-wall').write_text(str(wall + left + 1))
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertNotIn('kids', self.fx.run('status')['paused'])

    def test_migration_ignores_unknown_schedule_option_and_keeps_blocking(self):
        text = ("config policy 'main'\n\toption enabled '1'\n\toption version '1'\n\n"
                "config profile 'kids'\n\toption name 'Kids'\n\toption network 'kids'\n\toption scope 'network'\n\n"
                "config window 'w1'\n\toption profile 'kids'\n\tlist day 'mon'\n"
                "\toption start '22:00'\n\toption end '07:00'\n\toption custom 'keep'\n")
        wall = 1767652200  # Monday 22:30 UTC
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text('100')
        self.fx.write_module(fake_clock=True)
        self.write_legacy_config(text)
        st = self.fx.run('status')
        self.assertTrue(st['migration']['needed'])
        self.assertTrue(st['migration']['ok'], st['migration'])
        self.assertIn('unsupported_option_ignored',
                      [n['code'] for n in st['migration']['notes']])
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertIn('br-lan.20', self.fx.table_text())
        self.assertTrue(self.fx.people_path.exists())
        self.assertIn('config profile', self.fx.config_path.read_text())
        model = self.fx.run('parse_config', self.fx.people_path.read_text())
        states = self.fx.run('evaluate_model', model, wall, {}, {})
        self.assertTrue(any('schedule' in (x.get('reasons') or []) for x in states), states)

    def test_failed_migration_at_boot_still_blocks_with_legacy_table(self):
        legacy = self.fx.draft(windows=[{'id': 'school', 'profile': 'kids',
                                         'days': ['mon', 'tue', 'wed', 'thu', 'fri'],
                                         'start': '22:00', 'end': '07:00', 'enabled': True}])
        text = self.fx.run('render_config', legacy)
        wall = 1767652200  # Monday 22:30 UTC
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text('100')
        self.fx.write_module(fake_clock=True)
        self.write_legacy_config(text)
        cfg_dir = self.fx.etc / 'config'
        cfg_dir.chmod(0o500)
        try:
            r = self.fx.run('reconcile')
        finally:
            cfg_dir.chmod(0o700)
        self.assertTrue(r['ok'], r)
        self.assertIn('"br-lan.20"', self.fx.table_text())
        self.assertEqual(self.fx.config_path.read_text(), text)
        self.assertFalse(self.fx.people_path.exists())
        st = self.fx.run('status')
        self.assertTrue(st['migration']['needed'])

    def test_legacy_setups_migrate_to_same_blocking_as_old_module(self):
        import datetime
        old_source = (ROOT / 'tests/fixtures/parental-1.1.0-r37.uc').read_text()
        ts = lambda *a: int(datetime.datetime(*a, tzinfo=datetime.timezone.utc).timestamp())
        times = [ts(2026, 1, 5, 22, 30), ts(2026, 1, 6, 6, 0), ts(2026, 1, 6, 12, 0),
                 ts(2026, 1, 6, 22, 30), ts(2026, 1, 7, 22, 30), ts(2026, 1, 10, 11, 0),
                 ts(2026, 1, 11, 23, 0)]
        mac = lambda i: '02:00:00:00:00:%02x' % i
        def elements(table):
            out = set()
            for line in table.splitlines():
                m = re.search(r'elements = \{ ([^}]*) \}', line)
                if m:
                    out.update(x.strip() for x in m.group(1).split(', '))
            return out
        def setup(name, profiles, windows):
            with tempfile.TemporaryDirectory() as tmp:
                fx = Fixture(tmp, lambda f: None)
                legacy = {'enabled': True, 'profiles': profiles, 'windows': windows}
                text = fx.run('render_config', legacy)
                fx.config_path.write_text(text)
                fx.config_path.chmod(0o600)
                fx.state_dir.mkdir(parents=True, exist_ok=True)
                fx.state_dir.chmod(0o700)
                (fx.state_dir / 'state.json').write_text(json.dumps({
                    'schema': 1, 'generation': hashlib.sha256(text.encode()).hexdigest(),
                    'enabled': True, 'updated': int(time.time())}))
                (fx.state_dir / 'state.json').chmod(0o600)
                (fx.root / 'fake-init.on').touch()
                rec = fx.run('reconcile')
                self.assertTrue(rec.get('ok'), (name, rec))
                v1 = fx.config_path.read_text()
                parsed_new = fx.run('parse_config', fx.people_path.read_text())
                module = fx.mod / 'parental.uc'
                current = module.read_text()
                old_blocks, new_blocks = [], []
                try:
                    module.write_text(old_source)
                    old_parsed = fx.run('parse_config', v1)
                    for t in times:
                        old_blocks.append(elements(fx.run('render_table',
                            fx.run('memberships', old_parsed, NETWORKS, t, {}, {}))))
                    module.write_text(current)
                    for t in times:
                        new_blocks.append(elements(fx.run('render_table',
                            fx.run('memberships', parsed_new, NETWORKS, t, {}, {}))))
                finally:
                    module.write_text(current)
                self.assertEqual(old_blocks, new_blocks, name)
        w = lambda i, p, days, s, e, en=True: {
            'id': 'w%d_%s' % (i, p), 'profile': p, 'days': days, 'start': s, 'end': e, 'enabled': en}
        setup('duplicate_same_network',
              [{'id': 'a', 'name': 'A', 'network': 'kids', 'scope': 'devices', 'macs': [mac(0x21)], 'dns': ''},
               {'id': 'b', 'name': 'B', 'network': 'kids', 'scope': 'devices', 'macs': [mac(0x21)], 'dns': ''}],
              [w(1, 'a', ['mon'], '22:00', '07:00'), w(2, 'b', ['tue'], '22:00', '07:00')])
        setup('duplicate_mixed_scope',
              [{'id': 'a', 'name': 'A', 'network': 'kids', 'scope': 'devices', 'macs': [mac(0x21)], 'dns': ''},
               {'id': 'b', 'name': 'B', 'scope': 'person', 'macs': [mac(0x21)], 'dns': ''}],
              [w(1, 'a', ['mon'], '22:00', '07:00'), w(2, 'b', ['tue'], '22:00', '07:00')])
        lim_profiles, lim_windows = [], []
        for i in range(16):
            lim_profiles.append({'id': 'p%d' % i, 'name': 'Person %d' % i, 'network': 'kids',
                                 'scope': 'devices', 'macs': [mac(0x30 + i)], 'dns': ''})
        for j in range(8):
            lim_windows.append(w(j, 'p0', ['mon'], '22:00', '07:00'))
        for i in range(1, 15):
            for j in range(4):
                lim_windows.append(w(100 + i * 10 + j, 'p%d' % i, ['mon'], '22:00', '07:00'))
        self.assertEqual(len(lim_windows), 64)
        setup('old_limits', lim_profiles, lim_windows)
        setup('unusual_names',
              [{'id': 'kids_room1', 'name': "Kids & Teens — Café 'A' 家庭", 'network': 'kids',
                'scope': 'devices', 'macs': [mac(0x21)], 'dns': ''},
               {'id': 'longname', 'name': 'N' * 64, 'network': 'kids',
                'scope': 'devices', 'macs': [mac(0x22)], 'dns': ''}],
              [w(1, 'kids_room1', ['fri'], '22:00', '07:00'), w(2, 'longname', ['sat'], '22:00', '07:00')])
        setup('disabled_and_equal',
              [{'id': 'kids', 'name': 'Kids', 'network': 'kids', 'scope': 'devices',
                'macs': [mac(0x21)], 'dns': ''}],
              [w(1, 'kids', ['mon'], '22:00', '07:00'),
               w(2, 'kids', ['tue'], '22:00', '07:00', False),
               w(3, 'kids', ['wed'], '22:00', '22:00'),
               w(4, 'kids', ['sun'], '22:00', '07:00')])

    def test_migration_keeps_active_legacy_runtime_pause_and_allow(self):
        wall = 1800000000
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text('100')
        self.fx.write_module(fake_clock=True)
        self.write_legacy_config(self.fx.run('render_config', {
            'enabled': True,
            'profiles': [{'id': 'kids', 'name': 'Kids', 'network': 'kids', 'scope': 'network',
                          'macs': [], 'dns': ''}],
            'windows': []}))
        self.fx.runtime_path.parent.mkdir(parents=True, exist_ok=True)
        self.fx.runtime_path.parent.chmod(0o700)
        until = wall + 600
        self.fx.runtime_path.write_text(json.dumps({'schema': 1, 'pauses': {'kids': until},
                                                    'allows': {'kids': wall + 300},
                                                    'saved': wall, 'monotonic': 100}))
        self.fx.runtime_path.chmod(0o600)
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertIn('kids', r['paused'])
        model = self.fx.run('parse_config', self.fx.people_path.read_text())
        self.assertEqual(model['pauses']['rule:r_kids_pause'], until)
        self.assertEqual(model['pause_set']['rule:r_kids_pause'], wall)
        self.assertEqual(model['allows']['rule:r_kids_pause'], wall + 300)

    def test_legacy_runtime_without_timer_or_after_restart_is_not_kept(self):
        wall = 1800000000
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text('100')
        self.fx.write_module(fake_clock=True)
        self.write_legacy_config(self.fx.run('render_config', {
            'enabled': True,
            'profiles': [{'id': 'kids', 'name': 'Kids', 'network': 'kids', 'scope': 'network',
                          'macs': [], 'dns': ''}],
            'windows': []}))
        self.fx.runtime_path.parent.mkdir(parents=True, exist_ok=True)
        self.fx.runtime_path.parent.chmod(0o700)
        for doc in ({'schema': 1, 'pauses': {'kids': wall + 600}, 'allows': {}},
                    {'schema': 1, 'pauses': {'kids': wall + 600}, 'allows': {},
                     'saved': wall, 'monotonic': 200}):
            self.fx.runtime_path.write_text(json.dumps(doc))
            self.fx.runtime_path.chmod(0o600)
            r = self.fx.run('reconcile')
            self.assertTrue(r['ok'], r)
            self.assertNotIn('kids', r['paused'])
            self.assertNotIn('rule:r_kids_pause', r['allows'])
            self.fx.people_path.unlink(missing_ok=True)
            self.write_legacy_config(self.fx.run('render_config', {
                'enabled': True,
                'profiles': [{'id': 'kids', 'name': 'Kids', 'network': 'kids', 'scope': 'network',
                              'macs': [], 'dns': ''}],
                'windows': []}))

    def test_legacy_pause_converted_by_uptime_and_clock_step_cannot_extend_or_revive(self):
        wall = 1800000000
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text('1000')
        self.fx.write_module(fake_clock=True)
        self.write_legacy_config(self.fx.run('render_config', {
            'enabled': True,
            'profiles': [{'id': 'kids', 'name': 'Kids', 'network': 'kids', 'scope': 'network',
                          'macs': [], 'dns': ''}],
            'windows': []}))
        self.fx.runtime_path.parent.mkdir(parents=True, exist_ok=True)
        self.fx.runtime_path.parent.chmod(0o700)
        self.fx.runtime_path.write_text(json.dumps({
            'schema': 1, 'pauses': {'kids': wall + 1800}, 'allows': {},
            'saved': wall, 'monotonic': 1000}))
        self.fx.runtime_path.chmod(0o600)
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        model = self.fx.run('parse_config', self.fx.people_path.read_text())
        self.assertEqual(model['pauses']['rule:r_kids_pause'], wall + 1800)
        self.assertEqual(model['pause_set']['rule:r_kids_pause'], wall)
        (self.fx.root / 'clock-wall').write_text(str(wall - 1000))
        st = self.fx.run('status')
        left = st['pauses']['rule:r_kids_pause'] - st['time']
        self.assertGreater(left, 0)
        self.assertLessEqual(left, 1800)
        (self.fx.root / 'clock-mono').write_text('2801')
        st = self.fx.run('status')
        self.assertNotIn('kids', st['paused'])
        (self.fx.root / 'clock-wall').write_text(str(wall))
        st = self.fx.run('status')
        self.assertNotIn('kids', st['paused'])

    def test_failed_migration_leaves_legacy_runtime_untouched_and_retry_keeps_pause(self):
        wall = 1800000000
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text('100')
        self.fx.write_module(fake_clock=True)
        self.write_legacy_config(self.fx.run('render_config', {
            'enabled': True,
            'profiles': [{'id': 'kids', 'name': 'Kids', 'network': 'kids', 'scope': 'network',
                          'macs': [], 'dns': ''}],
            'windows': []}))
        self.fx.runtime_path.parent.mkdir(parents=True, exist_ok=True)
        self.fx.runtime_path.parent.chmod(0o700)
        self.fx.runtime_path.write_text(json.dumps({
            'schema': 1, 'pauses': {'kids': wall + 600}, 'allows': {},
            'saved': wall, 'monotonic': 100}))
        self.fx.runtime_path.chmod(0o600)
        old_v1 = self.fx.config_path.read_text()
        old_runtime = self.fx.runtime_path.read_text()
        r = self.fx.run('reconcile', env={'PARENTAL_TEST_FAIL_VALIDATE': '1'})
        self.assertFalse(r['ok'])
        self.assertEqual(self.fx.config_path.read_text(), old_v1)
        self.assertEqual(self.fx.runtime_path.read_text(), old_runtime)
        self.assertFalse(self.fx.people_path.exists())
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertIn('kids', r['paused'])
        model = self.fx.run('parse_config', self.fx.people_path.read_text())
        self.assertEqual(model['pauses']['rule:r_kids_pause'], wall + 600)

    def test_both_changed_people_wins_and_previous_old_file_is_kept_once(self):
        legacy = self.fx.run('render_config', {
            'enabled': True,
            'profiles': [{'id': 'kids', 'name': 'Kids', 'network': 'kids', 'scope': 'network',
                          'macs': [], 'dns': ''}],
            'windows': [{'id': 'w_kids', 'profile': 'kids', 'days': ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
                         'start': '22:00', 'end': '07:00'}]})
        self.write_legacy_config(legacy)
        _r = self.fx.run('reconcile')
        self.assertTrue(_r['ok'], _r)
        v1 = self.fx.config_path.read_text().replace('22:00', '23:00')
        self.fx.config_path.write_text(v1)
        people = self.fx.people_path.read_text().replace('22:00', '21:00')
        self.fx.people_path.write_text(people)
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        model = self.fx.run('parse_config', self.fx.people_path.read_text())
        self.assertIn('21:00', [w['start'] for w in model['windows']])
        rewritten = self.fx.config_path.read_text()
        self.assertIn('21:00', rewritten)
        self.assertNotIn('23:00', rewritten)
        before = self.fx.config_path.parent / 'easywrt_parental.before'
        self.assertEqual(before.read_text(), v1)
        self.assertEqual(stat.S_IMODE(before.stat().st_mode), 0o600)
        _r = self.fx.run('reconcile')
        self.assertTrue(_r['ok'], _r)
        self.assertEqual(before.read_text(), v1)

    def test_old_change_replaces_whole_people_file_and_keeps_previous_once(self):
        legacy = self.fx.run('render_config', {
            'enabled': True,
            'profiles': [{'id': 'kids', 'name': 'Kids', 'network': 'kids', 'scope': 'network',
                          'macs': [], 'dns': ''},
                         {'id': 'guest', 'name': 'Guest', 'network': 'guest', 'scope': 'network',
                          'macs': [], 'dns': ''}],
            'windows': [{'id': 'w_kids', 'profile': 'kids', 'days': ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
                         'start': '22:00', 'end': '07:00'},
                        {'id': 'w_guest', 'profile': 'guest', 'days': ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
                         'start': '20:00', 'end': '06:00'}]})
        self.write_legacy_config(legacy)
        _r = self.fx.run('reconcile')
        self.assertTrue(_r['ok'], _r)
        old_people = self.fx.people_path.read_text()
        before = self.fx.config_path.parent / 'easywrt_people.before'
        self.assertFalse(before.exists())
        v1 = self.fx.config_path.read_text().replace('20:00', '19:00')
        self.fx.config_path.write_text(v1)
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertEqual(before.read_text(), old_people)
        self.assertEqual(stat.S_IMODE(before.stat().st_mode), 0o600)
        model = self.fx.run('parse_config', self.fx.people_path.read_text())
        self.assertIn('19:00', [w['start'] for w in model['windows']])
        v1b = self.fx.config_path.read_text().replace('19:00', '18:00')
        self.fx.config_path.write_text(v1b)
        _r = self.fx.run('reconcile')
        self.assertTrue(_r['ok'], _r)
        self.assertEqual(before.read_text(), old_people)

    def test_unchanged_old_and_people_files_do_nothing(self):
        self.write_legacy_config(self.fx.run('render_config', {
            'enabled': True,
            'profiles': [{'id': 'kids', 'name': 'Kids', 'network': 'kids', 'scope': 'network',
                          'macs': [], 'dns': ''}],
            'windows': [{'id': 'w_kids', 'profile': 'kids', 'days': ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
                         'start': '22:00', 'end': '07:00'}]}))
        _r = self.fx.run('reconcile')
        self.assertTrue(_r['ok'], _r)
        old_v1 = self.fx.config_path.read_text()
        old_people = self.fx.people_path.read_text()
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.fx.config_path.read_text(), old_v1)
        self.assertEqual(self.fx.people_path.read_text(), old_people)
        self.assertFalse((self.fx.config_path.parent / 'easywrt_parental.before').exists())
        self.assertFalse((self.fx.config_path.parent / 'easywrt_people.before').exists())
        edited = old_people.replace('22:00', '21:00')
        self.fx.people_path.write_text(edited)
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.fx.people_path.read_text(), edited)
        self.assertEqual(self.fx.config_path.read_text(), old_v1)

    def test_two_files_old_module_accepts_v1_and_blocks_same_devices(self):
        legacy = {
            'enabled': True,
            'profiles': [
                {'id': 'netlan', 'name': 'Net', 'network': 'lan', 'scope': 'network', 'macs': [], 'dns': ''},
                {'id': 'ram', 'name': 'Ram', 'network': 'kids', 'scope': 'devices',
                 'macs': ['02:00:00:00:00:21', '02:00:00:00:00:22'], 'dns': 'kids'},
                {'id': 'teens', 'name': 'Teens', 'scope': 'person', 'macs': ['02:00:00:00:00:24'], 'dns': 'strict'},
            ],
            'windows': [
                {'id': 'w1', 'profile': 'netlan', 'days': ['mon', 'tue', 'wed', 'thu', 'fri'],
                 'start': '21:00', 'end': '07:00', 'enabled': True},
                {'id': 'w2', 'profile': 'ram', 'days': ['fri'], 'start': '21:00', 'end': '07:00', 'enabled': True},
                {'id': 'w3', 'profile': 'teens', 'days': ['mon'], 'start': '20:00', 'end': '22:00', 'enabled': True},
            ],
        }
        text = self.fx.run('render_config', legacy)
        self.write_legacy_config(text)
        rec = self.fx.run('reconcile')
        self.assertTrue(rec.get('ok'), rec)
        v1 = self.fx.config_path.read_text()
        state = json.loads((self.fx.state_dir / 'state.json').read_text())
        self.assertEqual(state['generation'], hashlib.sha256(self.fx.config_path.read_bytes()).hexdigest())
        parsed_new = self.fx.run('parse_config', self.fx.people_path.read_text())
        self.assertNotIn("option schema '2'", v1)
        self.assertEqual(parsed_new.get('schema'), 2)
        old_source = (ROOT / 'tests/fixtures/parental-1.1.0-r37.uc').read_text()
        module = self.fx.mod / 'parental.uc'
        current_source = module.read_text()
        times = [1767648600, 1767627000, 1767475800, 1767553800, 1767685200, 1767661200]
        try:
            module.write_text(old_source)
            old_parsed = self.fx.run('parse_config', v1)
            self.assertEqual([p['id'] for p in old_parsed['profiles']], ['netlan', 'ram', 'teens'])
            val = self.fx.run('validate', old_parsed, NETWORKS, OFF, True)
            self.assertTrue(val['ok'], val)
            for t in times:
                old_m = sorted((x['device'], tuple(sorted(x.get('profiles') or [])), x['timeout'])
                               for x in self.fx.run('memberships', old_parsed, NETWORKS, t, {}, {}))
                old_e = sorted((x['profile'], tuple(sorted(x.get('reasons') or [])))
                               for x in self.fx.run('evaluate', old_parsed, t, {}, {}))
                module.write_text(current_source)
                new_m = sorted((x['device'], tuple(sorted(x.get('profiles') or [])), x['timeout'])
                               for x in self.fx.run('memberships', parsed_new, NETWORKS, t, {}, {}))
                new_e = sorted((x['profile'], tuple(sorted(x.get('reasons') or [])))
                               for x in self.fx.run('evaluate', parsed_new, t, {}, {}))
                module.write_text(old_source)
                self.assertEqual(old_m, new_m, t)
                self.assertEqual(old_e, new_e, t)
        finally:
            module.write_text(current_source)
        # Pause, then an older version edits and saves only the v1 file.
        r = self.fx.run('pause', {'profile': 'teens', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        try:
            module.write_text(old_source)
            edited = self.fx.run('parse_config', v1)
            edited['windows'][0]['start'] = '23:00'
            edited['windows'][0]['end'] = '06:00'
            edited['windows'][0]['days'] = ['wed']
            edited_v1 = self.fx.run('render_config', edited)
            module.write_text(current_source)
            self.fx.config_path.write_text(edited_v1)
            self.fx.config_path.chmod(0o600)
            r = self.fx.run('reconcile')
            self.assertTrue(r['ok'], r)
            st = self.fx.run('status')
            self.assertNotIn('person:p_teens', st['pauses'])
            imported = self.fx.run('parse_config', self.fx.config_path.read_text())
            self.assertEqual(imported['windows'][0]['start'], '23:00')
            self.assertNotIn("option until", self.fx.people_path.read_text())
            model = self.fx.run('parse_config', self.fx.people_path.read_text())
            at_wed = int(time.mktime((2026, 1, 7, 23, 30, 0, 0, 0, -1))) - time.timezone
            states = self.fx.run('evaluate_model', model, int(__import__('datetime').datetime(2026, 1, 7, 23, 30, tzinfo=__import__('datetime').timezone.utc).timestamp()), {}, {})
            self.assertIn('netlan', [x['profile'] for x in states])
            module.write_text(old_source)
            again = self.fx.run('parse_config', self.fx.config_path.read_text())
            self.assertTrue(self.fx.run('validate', again, NETWORKS, OFF, True)['ok'])
        finally:
            module.write_text(current_source)

    def test_people_file_wins_when_checksums_missing_and_old_file_rewritten(self):
        draft = self.fx.draft(windows=[{'id': 'school', 'profile': 'kids', 'days': ['mon', 'tue', 'wed', 'thu', 'fri'],
                                        'start': '22:00', 'end': '07:00', 'enabled': True}])
        text = self.fx.run('render_config', draft)
        self.write_legacy_config(text)
        self.assertTrue(self.fx.run('reconcile').get('ok'))
        old_v1 = self.fx.config_path.read_text()
        model = {'schema': 2, 'enabled': True,
                 'people': [{'id': 'p_kids', 'name': 'Kids', 'macs': ['02:00:00:00:00:21'], 'legacy_profile': 'kids'}],
                 'lists': [],
                 'rules': [{'id': 'r_new_kids', 'name': 'New', 'who': 'person', 'person': 'p_kids',
                            'what': 'internet', 'always': False, 'days': ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
                            'start': '10:00', 'end': '11:00', 'enabled': True, 'legacy_profile': 'kids'}]}
        val = self.fx.run('validate', model, NETWORKS, OFF, True)
        self.assertTrue(val['ok'], val)
        people_text = self.fx.run('render_config', val['config'])
        people_text = people_text.replace("\toption schema '2'\n",
            "\toption schema '2'\n\toption v1_sha256 \"" + '0' * 64 + "\"\n", 1)
        self.assertIn('v1_sha256', people_text)
        self.fx.people_path.write_text(people_text)
        self.fx.people_path.chmod(0o600)
        st = self.fx.run('status')
        self.assertFalse(st['drift'], st)
        m = st['model']
        import datetime
        mon10 = int(datetime.datetime(2026, 1, 5, 10, 30, tzinfo=datetime.timezone.utc).timestamp())
        mon22 = int(datetime.datetime(2026, 1, 5, 22, 30, tzinfo=datetime.timezone.utc).timestamp())
        mon15 = int(datetime.datetime(2026, 1, 5, 15, 0, tzinfo=datetime.timezone.utc).timestamp())
        self.assertTrue(self.fx.run('evaluate_model', m, mon10, {}, {}))
        self.assertFalse(self.fx.run('evaluate_model', m, mon22, {}, {}))
        self.assertFalse(self.fx.run('evaluate_model', m, mon15, {}, {}))
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        self.assertNotEqual(self.fx.config_path.read_text(), old_v1)
        self.assertEqual((self.fx.config_path.parent / 'easywrt_parental.before').read_text(), old_v1)
        self.assertEqual(stat.S_IMODE((self.fx.config_path.parent / 'easywrt_parental.before').stat().st_mode), 0o600)
        v1 = self.fx.run('parse_config', self.fx.config_path.read_text())
        self.assertEqual(sorted(w['start'] for w in v1['windows']), ['10:00'])
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 5, 'confirm': True})
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        self.assertFalse(st['drift'], st)
        self.assertEqual(self.fx.run('reconcile')['ok'], True)

    def test_pause_stays_on_flash_after_reboot_and_with_unset_clock(self):
        wall, mono = 1800000000, 1000
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text(str(mono))
        self.fx.write_module(fake_clock=True)
        self.assertTrue(self.fx.apply_draft(self.fx.draft(windows=[]))['ok'])
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 60, 'confirm': True})
        self.assertTrue(r['ok'], r)
        people = self.fx.people_path.read_text()
        self.assertIn("config pause", people)
        self.assertIn('option until "' + str(wall + 3600) + '"', people)
        shutil.rmtree(self.fx.root / 'tmp/easywrt-parental', ignore_errors=True)
        self.fx.nft_state.unlink(missing_ok=True)
        r = self.fx.run('start')
        self.assertTrue(r['ok'], r)
        self.assertIn('kids', self.fx.run('status')['paused'])
        self.assertIn('"br-lan.20" timeout', self.fx.table_text())
        rt = json.loads(self.fx.runtime_path.read_text())
        self.assertNotIn('pauses', rt)
        self.assertNotIn('allows', rt)
        r = self.fx.run('resume', {'profile': 'kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertNotIn('"br-lan.20"', self.fx.table_text())
        (self.fx.root / 'clock-wall').write_text('50')
        (self.fx.root / 'clock-mono').write_text('10')
        r = self.fx.run('pause', {'profile': 'kids', 'minutes': 30, 'confirm': True})
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        self.assertIn('kids', st['paused'])
        self.assertIn("option until \"0\"", self.fx.people_path.read_text())
        self.assertIn('"br-lan.20" timeout', self.fx.table_text())
        (self.fx.root / 'clock-wall').write_text(str(wall))
        (self.fx.root / 'clock-mono').write_text(str(mono + 500))
        r = self.fx.run('reconcile')
        self.assertTrue(r['ok'], r)
        st = self.fx.run('status')
        self.assertIn('kids', st['paused'])
        left = st['pauses']['rule:r_kids_pause'] - st['time']
        self.assertGreater(left, 0)
        self.assertLessEqual(left, 1300)
        r = self.fx.run('resume', {'profile': 'kids', 'confirm': True})
        self.assertTrue(r['ok'], r)
        self.assertNotIn('kids', self.fx.run('status')['paused'])

class FakeAdGuardHandler(BaseHTTPRequestHandler):
    def _auth(self):
        expected = self.server.expected_auth
        if not expected or self.headers.get('Authorization', '') == expected:
            return True
        self._reply(401, {'message': 'unauthorized'})
        return False

    def _reply(self, code, payload=None):
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        if payload is not None:
            try:
                self.wfile.write(json.dumps(payload).encode())
            except BrokenPipeError:
                pass

    def do_GET(self):
        self.server.requests.append(('GET', self.path, None))
        if self.server.delay:
            time.sleep(self.server.delay)
        if not self._auth():
            return
        if self.path == '/control/status':
            return self._reply(200, {'protection_enabled': True})
        if self.path == '/control/clients':
            return self._reply(200, {'clients': copy.deepcopy(self.server.clients)})
        if self.path == '/control/blocked_services/all':
            if self.server.catalog is None:
                return self._reply(404, {})
            return self._reply(200, self.server.catalog)
        return self._reply(404, {})

    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = json.loads(self.rfile.read(n).decode()) if n else {}
        self.server.requests.append(('POST', self.path, body))
        if self.server.delay:
            time.sleep(self.server.delay)
        if not self._auth():
            return
        if self.path == '/control/clients/add':
            if body.get('name') in self.server.fail_names:
                return self._reply(500, {'message': 'failed'})
            ids = set(x.lower() for x in body.get('ids', []))
            for c in self.server.clients:
                if c['name'] == body.get('name') or ids & set(x.lower() for x in c.get('ids', [])):
                    return self._reply(400, {'message': 'already used'})
            self.server.clients.append(copy.deepcopy(body))
            return self._reply(200)
        if self.path == '/control/clients/update':
            name = body.get('name')
            if name in self.server.fail_names:
                return self._reply(500, {'message': 'failed'})
            data = body.get('data') or {}
            ids = set(x.lower() for x in data.get('ids', []))
            for i, c in enumerate(self.server.clients):
                if c['name'] != name and ids & set(x.lower() for x in c.get('ids', [])):
                    return self._reply(400, {'message': 'already used'})
            for i, c in enumerate(self.server.clients):
                if c['name'] == name:
                    self.server.clients[i] = copy.deepcopy(data)
                    return self._reply(200)
            return self._reply(400, {'message': 'not found'})
        if self.path == '/control/clients/delete':
            if body.get('name') in self.server.fail_names:
                return self._reply(500, {'message': 'failed'})
            before = len(self.server.clients)
            self.server.clients = [c for c in self.server.clients if c['name'] != body.get('name')]
            return self._reply(200 if len(self.server.clients) < before else 400, {})
        return self._reply(404, {})

    def log_message(self, *args):
        pass


class FakeAdGuardServer(HTTPServer):
    def __init__(self, password='secret'):
        super().__init__(('127.0.0.1', 0), FakeAdGuardHandler)
        token = base64.b64encode(f'admin:{password}'.encode()).decode()
        self.expected_auth = f'Basic {token}'
        self.clients = []
        self.catalog = {'blocked_services': [
            {'id': 'tiktok'}, {'id': 'instagram'}, {'id': 'discord'}, {'id': 'roblox'}]}
        self.delay = 0
        self.requests = []
        self.fail_names = set()


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class ParentalDnsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.fx = Fixture(self._tmp.name, self.addCleanup)

    def write_leases(self, macs, base=10):
        lines = []
        for i, mac in enumerate(macs):
            lines.append(f'{int(time.time()) + 3600} {mac} 192.168.1.{base + i} * *')
        (self.fx.root / 'tmp/dhcp.leases').write_text('\n'.join(lines) + '\n')

    def write_neigh(self, lines):
        (self.fx.root / 'ip-neigh.txt').write_text('\n'.join(lines) + '\n')

    def write_addrs(self, lines):
        (self.fx.root / 'ip-addr.txt').write_text('\n'.join(lines) + '\n')

    def fake_adguard(self, password='secret'):
        srv = FakeAdGuardServer(password=password)
        t = threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
        t.start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        root = self.fx.root
        (root / 'usr/bin').mkdir(parents=True, exist_ok=True)
        (root / 'usr/bin/AdGuardHome').write_text('#!/bin/sh\n')
        (root / 'usr/bin/AdGuardHome').chmod(0o755)
        (root / 'etc/adguardhome').mkdir(parents=True, exist_ok=True)
        (root / 'etc/adguardhome/adguardhome.yaml').write_text(
            f'http:\n  address: 127.0.0.1:{srv.server_port}\n')
        (root / 'etc/easywrt-protection').mkdir(parents=True, exist_ok=True)
        (root / 'etc/easywrt-protection').chmod(0o700)
        (root / 'etc/easywrt-protection/access.json').write_text(json.dumps({
            'user': 'admin', 'password': password, 'host': '127.0.0.1', 'port': srv.server_port}))
        (root / 'etc/easywrt-protection/access.json').chmod(0o600)
        return srv

    def dns_draft(self, profiles, enabled=True):
        return {'enabled': enabled, 'profiles': profiles, 'windows': []}

    def apply(self, draft):
        rev = self.fx.run('review', {'config': draft, 'enabled': draft['enabled']})
        self.assertTrue(rev['ok'], rev)
        r = self.fx.run('apply', {'config': draft, 'enabled': draft['enabled'],
                                  'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(r['ok'], r)
        return r

    def test_dns_validation_and_render(self):
        old = {'id': 'kids', 'name': 'Kids Wi-Fi', 'network': 'kids', 'scope': 'network', 'macs': []}
        nets = [{'name': 'kids', 'device': 'br-lan.20'}]
        r = self.fx.run('validate', {'enabled': True, 'profiles': [old], 'windows': []}, nets, None, True)
        self.assertTrue(r['ok'], r)
        self.assertNotIn('option dns', self.fx.run('render_config', {'enabled': True, 'profiles': [old], 'windows': []}))
        parsed = self.fx.run('parse_config', "config profile 'p1'\n\toption name 'Old'\n\toption network 'kids'\n")
        self.assertEqual(parsed['profiles'][0]['dns'], '')
        for scope, level in [('devices', 'standard'), ('person', 'kids'), ('devices', 'strict')]:
            prof = {'id': 'p1', 'name': 'P', 'network': '' if scope == 'person' else 'kids',
                    'scope': scope, 'macs': ['02:00:00:00:00:01'], 'dns': level}
            r = self.fx.run('validate', {'enabled': True, 'profiles': [prof], 'windows': []}, nets, None, True)
            self.assertTrue(r['ok'], (scope, level, r))
            out = self.fx.run('render_config', {'enabled': True, 'profiles': [prof], 'windows': []})
            self.assertIn(f'\toption dns "{level}"', out)
        off = {'id': 'p1', 'name': 'P', 'network': 'kids', 'scope': 'devices',
               'macs': ['02:00:00:00:00:01'], 'dns': 'off'}
        r = self.fx.run('validate', {'enabled': True, 'profiles': [off], 'windows': []}, nets, None, True)
        self.assertTrue(r['ok'], r)
        self.assertNotIn('option dns', self.fx.run('render_config', r['config']))
        for prof, code in [
            ({'id': 'p1', 'name': 'P', 'network': 'kids', 'scope': 'devices',
              'macs': ['02:00:00:00:00:01'], 'dns': 'ultra'}, 'dns_level'),
            ({'id': 'p1', 'name': 'P', 'network': 'kids', 'scope': 'network', 'macs': [], 'dns': 'kids'}, 'dns_scope')
        ]:
            r = self.fx.run('validate', {'enabled': True, 'profiles': [prof], 'windows': []}, nets, None, True)
            self.assertFalse(r['ok'])
            self.assertIn(code, [b['code'] for b in r['blockers']])

    def test_sync_levels_preserves_foreign_and_cleanup(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01', '02:00:00:00:00:02',
                           '02:00:00:00:00:03', '02:00:00:00:00:04'])
        srv.clients = [{'name': 'My Laptop', 'ids': ['02:00:00:00:00:99'], 'filtering_enabled': False}]
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:02', '02:00:00:00:00:01'], 'dns': 'kids'},
            {'id': 'teen', 'name': 'Teen', 'network': '', 'scope': 'person',
             'macs': ['02:00:00:00:00:03'], 'dns': 'strict'},
            {'id': 'guest', 'name': 'Guest', 'network': 'guest', 'scope': 'devices',
             'macs': ['02:00:00:00:00:04'], 'dns': 'standard'},
            {'id': 'plain', 'name': 'Plain', 'network': 'lan', 'scope': 'devices',
             'macs': ['02:00:00:00:00:05'], 'dns': 'off'}
        ])
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['state'], 'ok')
        by = {c['name']: c for c in srv.clients}
        self.assertIn('My Laptop', by)
        self.assertEqual(by['My Laptop']['ids'], ['02:00:00:00:00:99'])
        kid = by['easywrt-parental:kid']
        self.assertEqual(kid['ids'], ['02:00:00:00:00:01', '02:00:00:00:00:02',
                                      '192.168.1.10', '192.168.1.11'])
        self.assertTrue(kid['filtering_enabled'] and kid['safebrowsing_enabled'])
        self.assertTrue(kid['parental_enabled'])
        self.assertTrue(kid['safe_search']['enabled'])
        self.assertEqual(kid['blocked_services'], [])
        teen = by['easywrt-parental:teen']
        self.assertEqual(teen['blocked_services'], ['tiktok', 'instagram', 'discord', 'roblox'])
        self.assertFalse(teen['use_global_blocked_services'])
        self.assertEqual(teen['ids'], ['02:00:00:00:00:03', '192.168.1.12'])
        guest = by['easywrt-parental:guest']
        self.assertTrue(guest['use_global_blocked_services'])
        self.assertTrue(kid['use_global_blocked_services'])
        self.assertTrue(guest['filtering_enabled'])
        self.assertFalse(guest['parental_enabled'])
        self.assertFalse(guest['safe_search']['enabled'])
        self.assertNotIn('easywrt-parental:plain', by)
        st = self.fx.run('status')
        self.assertTrue(st['dns']['applied'], st['dns'])
        self.assertEqual(st['dns']['state'], 'ok')
        # Remove DNS levels and disable: managed clients are deleted, foreign kept.
        r = self.fx.run('apply', {'config': self.dns_draft([], enabled=False), 'enabled': False,
                                  'confirm': True, 'fingerprint': self.fx.run('review', {
                                      'config': self.dns_draft([], enabled=False), 'enabled': False})['fingerprint']})
        self.assertTrue(r['ok'], r)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['state'], 'off')
        self.assertEqual([c['name'] for c in srv.clients], ['My Laptop'])
        st = self.fx.run('status')
        self.assertTrue(st['dns']['applied'], st['dns'])
        self.assertEqual(st['dns']['state'], 'off')

    def test_foreign_mac_conflict_is_reported_not_taken_over(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        srv.clients = [{'name': 'My Tablet', 'ids': ['02:00:00:00:00:01'], 'filtering_enabled': False}]
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['state'], 'failed')
        self.assertEqual(r['error'], 'conflict')
        self.assertEqual(r['conflicts'], [{'profile': 'kid', 'mac': '02:00:00:00:00:01', 'client': 'My Tablet'}])
        self.assertEqual([c['name'] for c in srv.clients], ['My Tablet'])
        st = self.fx.run('status')
        self.assertFalse(st['dns']['applied'])
        self.assertEqual(st['dns']['state'], 'failed')
        self.assertIn('02:00:00:00:00:01', st['dns']['message'])
        self.assertIn('My Tablet', st['dns']['message'])

    def test_auth_offline_slow_and_missing_catalog(self):
        self.write_leases(['02:00:00:00:00:01'])
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'strict'}])
        self.apply(draft)
        # Wrong saved password -> auth failure, save still succeeded.
        srv = self.fake_adguard()
        acc = self.fx.root / 'etc/easywrt-protection/access.json'
        data = json.loads(acc.read_text())
        data['password'] = 'wrong'
        acc.write_text(json.dumps(data))
        acc.chmod(0o600)
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'auth')
        self.assertIn('auth', self.fx.run('status')['dns']['message'])
        # Old AdGuard catalog 404 falls back to the curated strict list.
        srv.server_close()
        srv.shutdown()
        srv2 = self.fake_adguard()
        srv2.catalog = None
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        strict = [c for c in srv2.clients if c['name'] == 'easywrt-parental:kid'][0]
        self.assertEqual(len(strict['blocked_services']), 7)
        self.assertIn('tiktok', strict['blocked_services'])
        # Slow server times out without hanging; status says not applied.
        srv2.delay = 3
        start = time.monotonic()
        r = self.fx.run('dns_sync', {'io_timeout_sec': 1})
        self.assertLess(time.monotonic() - start, 5)
        self.assertFalse(r['ok'])
        self.assertIn(r['error'], ('response', 'offline'))
        srv2.delay = 0
        # Unreachable listener -> offline/response, never an exception.
        srv2.server_close()
        srv2.shutdown()
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertIn(r['error'], ('offline', 'response'))
        self.assertFalse(self.fx.run('status')['dns']['applied'])

    def test_missing_adguard_does_not_block_apply_and_reports_reason(self):
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        self.apply(draft)
        st = self.fx.run('status')
        self.assertEqual(st['dns']['state'], 'not_installed')
        self.assertFalse(st['dns']['applied'])
        self.assertIn('not installed', st['dns']['message'])
        # Disabling and cleanup still work when AdGuard is absent.
        rev = self.fx.run('review', {'config': self.dns_draft([], enabled=False), 'enabled': False})
        r = self.fx.run('apply', {'config': self.dns_draft([], enabled=False), 'enabled': False,
                                  'confirm': True, 'fingerprint': rev['fingerprint']})
        self.assertTrue(r['ok'], r)
        # Nothing was ever created, so there is nothing to warn about.
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.fx.run('status')['dns']['state'], 'off')
        self.assertIsNone(self.fx.run('status')['dns']['message'])
        self.assertTrue(self.fx.run('dns_cleanup', {})['ok'])

    def test_levels_in_a_hand_edited_config_are_normalised(self):
        for raw, level in (('Kids', 'kids'), (' STRICT ', 'strict'), ('OFF', ''), ('off', ''), ('ultra', 'ultra')):
            text = f"config profile 'p1'\n\toption name 'P'\n\toption dns '{raw}'\n"
            self.assertEqual(self.fx.run('parse_config', text)['profiles'][0]['dns'], level)

    def test_unreachable_adguard_leaves_nothing_to_clean_up(self):
        srv = self.fake_adguard()
        srv.shutdown()
        srv.server_close()
        self.apply(self.one_kid())
        self.assertFalse(self.fx.run('dns_sync', {})['ok'])
        self.assertFalse((self.fx.root / 'etc/easywrt-parental/dns-clients').exists())
        self.apply(self.dns_draft([], enabled=False))
        self.assertTrue(self.fx.run('dns_sync', {})['ok'])
        self.assertIsNone(self.fx.run('status')['dns']['message'])

    def one_kid(self):
        return self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])

    def dns_state(self, **change):
        path = self.fx.root / 'tmp/easywrt-parental/dns.json'
        data = json.loads(path.read_text())
        data.update(change)
        path.write_text(json.dumps(data))
        path.chmod(0o600)

    def dns_helper(self, body=''):
        helper = self.fx.root / 'usr/libexec/easywrt-parental'
        helper.parent.mkdir(parents=True, exist_ok=True)
        log = self.fx.root / 'dns-helper.log'
        helper.write_text(f'#!/bin/sh\necho "$@" >> "{log}"\n{body}\n')
        helper.chmod(0o755)
        return log

    def test_failed_cleanup_keeps_retrying_after_controls_are_off(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        self.apply(self.one_kid())
        self.assertTrue(self.fx.run('dns_sync', {})['ok'])
        access = self.fx.root / 'etc/easywrt-protection/access.json'
        saved = access.read_text()
        access.unlink()
        self.apply(self.dns_draft([], enabled=False))
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        st = self.fx.run('status')
        self.assertIn('could not be removed', st['dns']['message'])
        self.assertTrue(st['cron']['present'])
        self.assertFalse(self.fx.run('dns_cleanup', {})['ok'])
        (self.fx.root / 'etc/easywrt-parental/dns-removed').unlink()
        access.write_text(saved)
        access.chmod(0o600)
        _r = self.fx.run('reconcile')
        self.assertTrue(_r['ok'], _r)
        self.assertTrue(self.fx.run('status')['cron']['present'])
        self.assertTrue(self.fx.run('dns_sync', {})['ok'])
        self.assertEqual(srv.clients, [])
        _r = self.fx.run('reconcile')
        self.assertTrue(_r['ok'], _r)
        self.assertFalse(self.fx.run('status')['cron']['present'])

    def test_old_result_is_not_reported_as_applied(self):
        self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        self.apply(self.one_kid())
        self.assertTrue(self.fx.run('dns_sync', {})['ok'])
        self.assertTrue(self.fx.run('status')['dns']['applied'])
        self.dns_state(last_attempt=int(time.time()) - 600)
        dns = self.fx.run('status')['dns']
        self.assertFalse(dns['applied'])
        self.assertEqual(dns['state'], 'stale')

    def test_refused_login_is_not_retried_every_minute(self):
        self.fake_adguard()
        self.apply(self.one_kid())
        access = self.fx.root / 'etc/easywrt-protection/access.json'
        access.write_text(access.read_text().replace('secret', 'wrong'))
        self.assertEqual(self.fx.run('dns_sync', {})['error'], 'auth')
        log = self.dns_helper()
        self.fx.run('reconcile')
        time.sleep(0.4)
        self.dns_state(state='layout', error='layout', cleanup_error='auth')
        self.fx.run('reconcile')
        time.sleep(0.4)
        self.assertFalse(log.exists())
        self.dns_state(last_attempt=int(time.time()) - 1000)
        self.fx.run('reconcile')
        for _ in range(50):
            if log.exists():
                break
            time.sleep(0.05)
        self.assertTrue(log.exists())

    def test_background_sync_does_not_hold_the_save_lock(self):
        log = self.dns_helper('sleep 3')
        self.apply(self.one_kid())
        for _ in range(50):
            if log.exists():
                break
            time.sleep(0.05)
        self.assertTrue(log.exists())
        with open(self.fx.root / 'tmp/easywrt-parental/dns.lock', 'w'):
            pass
        fd = os.open(self.fx.root / 'tmp/easywrt-parental', os.O_RDONLY)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_first_schedule_starts_a_stopped_crond(self):
        cron, log, up = (self.fx.root / n for n in ('fake-cron', 'fake-cron.log', 'fake-cron.up'))
        cron.write_text('#!/bin/sh\n'
                        f'case "$1" in running) [ -e "{up}" ];; '
                        f'start) echo start >> "{log}"; : > "{up}";; esac\n')
        cron.chmod(0o755)
        self.apply(self.one_kid())
        self.fx.run('reconcile')
        self.assertEqual(log.read_text().split(), ['start'])

    def test_live_neighbour_beats_an_old_lease_for_the_same_address(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        self.write_neigh(['192.168.1.10 dev br-lan.30 lladdr 02:00:00:00:00:02 REACHABLE'])
        draft = self.one_kid()
        draft['profiles'].append({'id': 'teen', 'name': 'Teen', 'network': '', 'scope': 'person',
                                  'macs': ['02:00:00:00:00:02'], 'dns': 'standard'})
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c['ids'] for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid'], ['02:00:00:00:00:01'])
        self.assertEqual(by['easywrt-parental:teen'], ['02:00:00:00:00:02', '192.168.1.10'])

    def test_apply_spawns_background_sync_and_reconcile_retries_limited(self):
        helper = self.fx.root / 'usr/libexec/easywrt-parental'
        helper.parent.mkdir(parents=True, exist_ok=True)
        log = self.fx.root / 'dns-helper.log'
        helper.write_text(f'#!/bin/sh\necho "$@" >> "{log}"\nsleep 8\n')
        helper.chmod(0o755)
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        start = time.monotonic()
        self.apply(draft)
        self.assertLess(time.monotonic() - start, 7)
        for _ in range(50):
            if log.exists() and 'dns-sync' in log.read_text():
                break
            time.sleep(0.05)
        self.assertIn('dns-sync', log.read_text())
        # Reconcile runs the sync worker every minute while DNS filtering is
        # wanted so address changes apply without editing a profile.
        state = self.fx.root / 'tmp/easywrt-parental/dns.json'
        state.parent.chmod(0o700)
        state.write_text(json.dumps({'schema': 1, 'state': 'ok', 'wanted': True,
            'synced': True, 'generation': hashlib.sha256(self.fx.config_path.read_bytes()).hexdigest(),
            'last_attempt': int(time.time()), 'updated': int(time.time())}))
        state.chmod(0o600)
        log.write_text('')
        self.fx.run('reconcile')
        for _ in range(50):
            if log.exists() and 'dns-sync' in log.read_text():
                break
            time.sleep(0.05)
        self.assertIn('dns-sync', log.read_text())
        log.write_text('')
        self.fx.run('recover')
        for _ in range(50):
            if log.exists() and 'dns-sync' in log.read_text():
                break
            time.sleep(0.05)
        self.assertIn('dns-sync', log.read_text())


    def test_addresses_follow_leases_neigh_changes_and_swaps(self):
        srv = self.fake_adguard()
        self.write_addrs(['inet 192.168.1.1/24 dev br-lan'])
        self.write_leases(['02:00:00:00:00:01', '02:00:00:00:00:02'])
        kid = {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
               'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}
        teen = {'id': 'teen', 'name': 'Teen', 'network': '', 'scope': 'person',
                'macs': ['02:00:00:00:00:02'], 'dns': 'standard'}
        self.apply(self.dns_draft([kid, teen]))
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:01', '192.168.1.10'])
        self.assertEqual(by['easywrt-parental:teen']['ids'],
                         ['02:00:00:00:00:02', '192.168.1.11'])

        # AdGuard may return client ids in a different order than sent; an
        # unchanged client must not be rewritten on the next sync.
        for c in srv.clients:
            c['ids'] = list(reversed(c['ids']))
        srv.requests.clear()
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual([m for m, _, _ in srv.requests if m != 'GET'], [])
        self.assertEqual({c['name']: sorted(c['ids']) for c in srv.clients},
                         {'easywrt-parental:kid': ['02:00:00:00:00:01', '192.168.1.10'],
                          'easywrt-parental:teen': ['02:00:00:00:00:02', '192.168.1.11']})

        # Address changes without editing any profile.
        self.write_leases(['02:00:00:00:00:01', '02:00:00:00:00:02'], base=20)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:01', '192.168.1.20'])
        self.assertEqual(by['easywrt-parental:teen']['ids'],
                         ['02:00:00:00:00:02', '192.168.1.21'])

        # Device moves to another network: neighbour entry wins and the old
        # address is dropped; the router's own address is never added.
        self.write_leases(['02:00:00:00:00:01', '02:00:00:00:00:02'])
        (self.fx.root / 'tmp/dhcp.leases').write_text(
            f'{int(time.time()) + 3600} 02:00:00:00:00:01 192.168.1.1 * *\n')
        self.write_neigh([
            '192.168.30.7 dev br-lan.30 lladdr 02:00:00:00:00:01 REACHABLE',
            '192.168.30.8 dev br-lan.30 lladdr 02:00:00:00:00:02 STALE',
        ])
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:01', '192.168.30.7'])
        self.assertEqual(by['easywrt-parental:teen']['ids'],
                         ['02:00:00:00:00:02', '192.168.30.8'])

        # Swap the MACs between two profiles in one save.
        kid['macs'], teen['macs'] = teen['macs'], kid['macs']
        self.apply(self.dns_draft([kid, teen]))
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['error'] if 'error' in r else None, None)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:02', '192.168.30.8'])
        self.assertEqual(by['easywrt-parental:teen']['ids'],
                         ['02:00:00:00:00:01', '192.168.30.7'])

        # A release that fails half way through a swap heals on the next sync.
        kid['macs'], teen['macs'] = teen['macs'], kid['macs']
        self.apply(self.dns_draft([kid, teen]))
        srv.fail_names = {'easywrt-parental:teen'}
        self.assertFalse(self.fx.run('dns_sync', {})['ok'])
        srv.fail_names = set()
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:01', '192.168.30.7'])
        self.assertEqual(by['easywrt-parental:teen']['ids'],
                         ['02:00:00:00:00:02', '192.168.30.8'])
        kid['macs'], teen['macs'] = teen['macs'], kid['macs']
        self.apply(self.dns_draft([kid, teen]))

        # A new address on another network is picked up by the next sync.
        self.write_neigh([
            '192.168.20.9 dev br-lan.20 lladdr 02:00:00:00:00:02 REACHABLE',
        ])
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        by = {c['name']: c for c in srv.clients}
        self.assertEqual(by['easywrt-parental:kid']['ids'],
                         ['02:00:00:00:00:02', '192.168.20.9'])

    def test_one_failed_client_does_not_stop_the_others(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01', '02:00:00:00:00:02'])
        srv.fail_names = {'easywrt-parental:bad'}
        draft = self.dns_draft([
            {'id': 'bad', 'name': 'Bad', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'},
            {'id': 'good', 'name': 'Good', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:02'], 'dns': 'kids'},
        ])
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'rejected')
        self.assertEqual([f['name'] for f in r['failures']], ['easywrt-parental:bad'])
        names = [c['name'] for c in srv.clients]
        self.assertIn('easywrt-parental:good', names)
        self.assertNotIn('easywrt-parental:bad', names)

    def test_waiting_without_address_then_applies_when_address_appears(self):
        srv = self.fake_adguard()
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['state'], 'waiting')
        self.assertEqual(r['error'], 'waiting')
        self.assertTrue(r['waiting'])
        self.assertEqual([c['name'] for c in srv.clients], ['easywrt-parental:kid'])
        self.assertEqual(srv.clients[0]['ids'], ['02:00:00:00:00:01'])
        st = self.fx.run('status')
        self.assertFalse(st['dns']['applied'])
        self.assertEqual(st['dns']['state'], 'waiting')
        self.assertIn('Waiting', st['dns']['message'])
        self.write_leases(['02:00:00:00:00:01'])
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['state'], 'ok')
        self.assertIn('192.168.1.10', srv.clients[0]['ids'])
        self.assertTrue(self.fx.run('status')['dns']['applied'])

    def test_layout_behind_dnsmasq_refuses_sync_and_cleans_up(self):
        srv = self.fake_adguard()
        yaml = self.fx.root / 'etc/adguardhome/adguardhome.yaml'
        yaml.write_text(yaml.read_text() + 'dns:\n  port: 3053\n')
        dhcp = self.fx.root / 'etc/config/dhcp'
        dhcp.write_text("config dnsmasq 'main'\n\toption port '5353'\n"
                        "\tlist server '127.0.0.1#3053'\n")
        self.write_leases(['02:00:00:00:00:01'])
        srv.clients = [
            {'name': 'easywrt-parental:stale', 'ids': ['02:00:00:00:00:77'],
             'filtering_enabled': True},
            {'name': 'My Laptop', 'ids': ['02:00:00:00:00:99'], 'filtering_enabled': False},
        ]
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        self.apply(draft)
        # AdGuard owns 53 directly (dnsmasq moved to 5353): layout is fine.
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertIn('easywrt-parental:kid', [c['name'] for c in srv.clients])

        # dnsmasq now owns 53 and forwards to AdGuard: refuse and remove managed.
        dhcp.write_text("config dnsmasq 'main'\n\toption port '53'\n"
                        "\tlist server '127.0.0.1#3053'\n")
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['state'], 'layout')
        self.assertEqual(r['error'], 'layout')
        self.assertEqual(r['layout'], 'behind_dnsmasq')
        self.assertIn('behind dnsmasq', r['message'])
        self.assertEqual([c['name'] for c in srv.clients], ['My Laptop'])
        st = self.fx.run('status')
        self.assertFalse(st['dns']['applied'])
        self.assertEqual(st['dns']['state'], 'layout')
        self.assertIn('cannot tell devices apart', st['dns']['message'])

    def test_layout_finds_every_form_of_the_adguard_address(self):
        self.fake_adguard()
        yaml = self.fx.root / 'etc/adguardhome/adguardhome.yaml'
        yaml.write_text(yaml.read_text() + 'dns:\n  port: 3053\n')
        self.write_leases(['02:00:00:00:00:01'])
        self.write_addrs(['2: br-lan inet 192.168.1.1/24 scope global br-lan'])
        self.apply(self.one_kid())
        dhcp = self.fx.root / 'etc/config/dhcp'
        for server, state in (('::1#3053', 'layout'), ('[::1]#3053', 'layout'),
                              ('192.168.1.1#3053', 'layout'), ('192.168.1.2#3053', 'ok'),
                              ('2606:4700::1111', 'ok'), ('::1#5353', 'ok')):
            with self.subTest(server=server):
                dhcp.write_text(f"config dnsmasq\n\tlist server '{server}'\n")
                self.assertEqual(self.fx.run('dns_sync', {})['state'], state)

    def test_removal_marker_blocks_workers_and_cleanup_waits_for_lock(self):
        srv = self.fake_adguard()
        self.write_leases(['02:00:00:00:00:01'])
        draft = self.dns_draft([
            {'id': 'kid', 'name': 'Kid', 'network': 'kids', 'scope': 'devices',
             'macs': ['02:00:00:00:00:01'], 'dns': 'kids'}])
        self.apply(draft)
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertIn('easywrt-parental:kid', [c['name'] for c in srv.clients])

        lock_path = self.fx.root / 'tmp/easywrt-parental/dns.lock'
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        lock_path.parent.chmod(0o700)
        held = open(lock_path, 'w')
        fcntl.flock(held, fcntl.LOCK_EX)
        timer = threading.Timer(1.2, lambda: (fcntl.flock(held, fcntl.LOCK_UN), held.close()))
        timer.start()
        self.addCleanup(lambda: held.close() if not held.closed else None)
        c = self.fx.run('dns_cleanup', {})
        timer.join()
        self.assertTrue(c['ok'], c)
        self.assertEqual([c['name'] for c in srv.clients], [])
        marker = self.fx.root / 'etc/easywrt-parental/dns-removed'
        self.assertTrue(marker.exists())

        # A queued sync worker must not recreate clients after removal.
        r = self.fx.run('dns_sync', {})
        self.assertFalse(r['ok'])
        self.assertEqual(r['state'], 'removed')
        self.assertEqual([c['name'] for c in srv.clients], [])

        # Applying again clears the removal marker and resumes syncing.
        draft['profiles'][0]['dns'] = 'strict'
        self.apply(draft)
        self.assertFalse(marker.exists())
        r = self.fx.run('dns_sync', {})
        self.assertTrue(r['ok'], r)
        self.assertIn('easywrt-parental:kid', [c['name'] for c in srv.clients])



if __name__ == '__main__':
    unittest.main()
