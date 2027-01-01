// cortex.sqm_autorate: optional Automatic speed (cake-autorate) management for
// EasyWRT-owned CAKE Smart Queues. Hand-installed cake-autorate stays read-only.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';
import { cursor } from 'uci';
import {
	service, set_service, snapshot, delete_snapshot, verify_snapshot, sha256_file, sha256_text,
	restore_snapshot, begin_tx, update_tx, finish_tx, read_tx, TX_DIR
} from 'cortex.service_ownership';
import { autorate_state, ifb_name, autorate_for_iface, external_instances, external_running } from 'cortex.autorate_scan';
import { has_linebreak } from 'cortex.common';
import { job_status } from 'cortex.sqm_job';

const SERVICE = 'autorate';
const CONFIG_DIR = '/etc/config';
const RPCD_UCI_DIR = '/var/run/rpcd';
const TX_UCI_DIR = TX_DIR + '/autorate-uci';
const CONFIG_NAME = 'easywrt-autorate';
const CONFIG_PATH = '/etc/config/easywrt-autorate';
const SQM_CONFIG = '/etc/config/sqm';
const NETWORK_CONFIG = '/etc/config/network';
const FIREWALL_CONFIG = '/etc/config/firewall';
const INIT = '/etc/init.d/easywrt-cake-autorate';
const SQM_INIT = '/etc/init.d/sqm';
const RC_DIR = '/etc/rc.d';
const CONF_DIR = '/etc/easywrt-cake-autorate';
const RUN_DIR = '/var/run/easywrt-cake-autorate';
const TC_PATHS = [ '/sbin/tc', '/usr/sbin/tc', '/usr/bin/tc', '/bin/tc' ];
const BASH_PATHS = [ '/bin/bash', '/usr/bin/bash' ];
const FPING_PATHS = [ '/usr/bin/fping', '/sbin/fping', '/bin/fping', '/usr/sbin/fping' ];
const SQM_QOS_PATH = '/usr/lib/sqm/piece_of_cake.qos';
const MODULE_DIRS = '/lib/modules';
const WAN_RE = /^[A-Za-z0-9_]{1,32}$/;
const IFACE_RE = /^[A-Za-z0-9_.:@-]{1,32}$/;
const ID_RE = /^[A-Za-z0-9_]{1,64}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const ACTIONS = [ 'enable', 'update', 'disable' ];
const MAX_RATE_KBIT = 10000000;
const MIN_RATE_KBIT = 1000;
const MAX_INSTANCES = 32;
const UPSTREAM = {
	version: '3.2.2',
	commit: '495038fd673a2146be08c2c4b76f77125c3c274b',
	licence: 'GPL-2.0',
	source: 'https://github.com/lynxthecat/cake-autorate'
};
const REQUIRED_PACKAGES = [ 'bash', 'fping', 'sqm-scripts', 'kmod-sched-cake' ];
const REFLECTOR_HOSTS = [
	{ host: '1.1.1.1', provider: 'Cloudflare' }, { host: '1.0.0.1', provider: 'Cloudflare' },
	{ host: '8.8.8.8', provider: 'Google' }, { host: '8.8.4.4', provider: 'Google' },
	{ host: '9.9.9.9', provider: 'Quad9' }, { host: '9.9.9.10', provider: 'Quad9' },
	{ host: '9.9.9.11', provider: 'Quad9' },
	{ host: '94.140.14.15', provider: 'AdGuard' }, { host: '94.140.14.140', provider: 'AdGuard' },
	{ host: '94.140.14.141', provider: 'AdGuard' }, { host: '94.140.15.15', provider: 'AdGuard' },
	{ host: '94.140.15.16', provider: 'AdGuard' },
	{ host: '64.6.65.6', provider: 'Neustar' },
	{ host: '156.154.70.1', provider: 'Neustar' }, { host: '156.154.70.2', provider: 'Neustar' },
	{ host: '156.154.70.3', provider: 'Neustar' }, { host: '156.154.70.4', provider: 'Neustar' },
	{ host: '156.154.70.5', provider: 'Neustar' },
	{ host: '156.154.71.1', provider: 'Neustar' }, { host: '156.154.71.2', provider: 'Neustar' },
	{ host: '156.154.71.3', provider: 'Neustar' }, { host: '156.154.71.4', provider: 'Neustar' },
	{ host: '156.154.71.5', provider: 'Neustar' },
	{ host: '208.67.220.2', provider: 'OpenDNS' }, { host: '208.67.220.123', provider: 'OpenDNS' },
	{ host: '208.67.220.220', provider: 'OpenDNS' }, { host: '208.67.222.2', provider: 'OpenDNS' },
	{ host: '208.67.222.123', provider: 'OpenDNS' },
	{ host: '185.228.168.9', provider: 'CleanBrowsing' }, { host: '185.228.168.10', provider: 'CleanBrowsing' }
];
const REFLECTORS = {
	hosts: REFLECTOR_HOSTS,
	selected: 6,
	interval_s: 0.3,
	randomize: true,
	note: 'cake-autorate picks 6 of these reflectors at random and pings each about 3 times a second while traffic is active (about 20 pings a second in total). It stops pinging after 60 seconds of idle traffic.'
};

let config_lock_fd = null;

function sh(cmd) {
	let prefix = config_lock_fd != null ? 'exec ' + config_lock_fd + '>&-; ' : '';
	let p = fs.popen(prefix + cmd, 'r');
	if (!p) return { rc: -1, out: '' };
	let out = p.read('all') ?? '';
	let rc = p.close();
	return { rc: type(rc) == 'int' ? rc : -1, out: out };
}

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function find_tool(paths) {
	for (let p in paths)
		if (fs.access(p, 'x')) return p;
	return null;
}

function file_state(path) {
	let st = fs.lstat(path);
	if (!st) return 'absent';
	if (st.type != 'file') return 'notfile';
	let h = sha256_file(path);
	return h ? 'file:' + h : 'unreadable';
}

function scalar(v) {
	if (type(v) == 'array') return v[0] ?? '';
	return v ?? '';
}

function load_sections(config, kind) {
	let c = cursor(CONFIG_DIR);
	let out = [];
	if (!c.load(config)) return out;
	c.foreach(config, kind, (s) => push(out, s));
	return out;
}

function read_autorate() {
	return load_sections(CONFIG_NAME, 'autorate');
}

function read_queues() {
	return load_sections('sqm', 'queue');
}

function section_digest(s) {
	let keys_list = [];
	for (let k in keys(s)) {
		if (k == '.name' || k == '.type' || k == '.index' || k == '.anonymous') continue;
		push(keys_list, k);
	}
	sort(keys_list);
	let text = '';
	for (let k in keys_list)
		text += k + '=' + sprintf('%J', s[k]) + '\n';
	return sha256_text(text);
}

function ownership_entry() {
	let e = null;
	try { e = service(SERVICE); } catch (err) { e = null; }
	if (type(e) != 'object') e = {};
	let wans = {};
	if (type(e.wans) == 'object') {
		for (let k, v in e.wans)
			if (!has_linebreak(k) && match(k, /^ew_[A-Za-z0-9_]{1,32}$/) &&
			    type(v) == 'string' && !has_linebreak(v) && match(v, SHA_RE))
				wans[k] = v;
	}
	return { mode: e.mode ?? 'unknown', origin: e.origin ?? null, enabled_by_us: e.enabled_by_us === true, wans: wans, raw: e };
}

function sqm_owned_queues() {
	let e = null;
	try { e = service('sqm'); } catch (err) { e = null; }
	let queues = {};
	if (type(e) == 'object' && type(e.queues) == 'object') {
		for (let k, v in e.queues)
			if (!has_linebreak(k) && match(k, ID_RE) && type(v) == 'string' &&
			    !has_linebreak(v) && match(v, SHA_RE))
				queues[k] = v;
	}
	return queues;
}

function clone_entry(entry) {
	let out = {};
	for (let k, v in (entry?.raw ?? {}))
		out[k] = v;
	return out;
}

function save_ownership(entry, wans, enabled_by_us, origin) {
	let next = clone_entry(entry);
	next.mode = 'managed';
	next.origin = origin ?? entry.origin ?? 'new';
	next.wans = wans;
	next.enabled_by_us = enabled_by_us === true;
	let r;
	try { r = set_service(SERVICE, next); } catch (err) { r = { ok: false, error: 'write' }; }
	return !!(r && r.ok === true);
}

function kbit_to_mbit(v) {
	let n = int(v ?? '0', 10);
	let whole = int(n / 1000);
	let rem = n % 1000;
	if (!rem) return sprintf('%d', whole);
	let frac = sprintf('%03d', rem);
	frac = replace(frac, /0+$/, '');
	return sprintf('%d.%s', whole, frac);
}

function parse_rate_mbit(v) {
	if (type(v) != 'string' || has_linebreak(v) || !match(v, /^[0-9]{1,5}(\.[0-9]{1,3})?$/)) return null;
	let parts = split(v, '.');
	let whole = int(parts[0], 10);
	if (whole > 10000) return null;
	let frac = parts[1] ?? '';
	while (length(frac) < 3) frac += '0';
	let kbit = whole * 1000 + int(frac, 10);
	if (kbit > MAX_RATE_KBIT) return null;
	return { kbit: kbit, text: sprintf('%d', kbit) };
}

function parse_stored_kbit(v) {
	if (type(v) != 'string' || has_linebreak(v) || !match(v, /^[0-9]{1,8}$/)) return null;
	let n = int(v, 10);
	if (n < MIN_RATE_KBIT || n > MAX_RATE_KBIT) return null;
	return n;
}

function suggested_rates(queue) {
	let dl = parse_stored_kbit(scalar(queue?.download));
	let ul = parse_stored_kbit(scalar(queue?.upload));
	if (!dl || !ul) return null;
	let one = function(fixed) {
		let low = int(fixed * 3 / 10);
		let normal = int(fixed * 8 / 10);
		let high = fixed;
		if (low < MIN_RATE_KBIT) low = MIN_RATE_KBIT;
		if (normal < MIN_RATE_KBIT) normal = MIN_RATE_KBIT;
		if (high < MIN_RATE_KBIT) high = MIN_RATE_KBIT;
		return { highest: kbit_to_mbit(high), normal: kbit_to_mbit(normal), lowest: kbit_to_mbit(low) };
	};
	return { download: one(dl), upload: one(ul) };
}

function validate_bounds(dl, ul) {
	if (!dl || !ul) return null;
	if (!(dl.min <= dl.base && dl.base <= dl.max)) return 'Download speed must have lowest <= normal <= highest.';
	if (!(ul.min <= ul.base && ul.base <= ul.max)) return 'Upload speed must have lowest <= normal <= highest.';
	return null;
}

function network_wan(name) {
	if (type(name) != 'string' || has_linebreak(name) || !match(name, WAN_RE)) return { error: 'wan' };
	let internet = false;
	for (let zone in load_sections('firewall', 'zone')) {
		if (zone.name != 'wan') continue;
		let nets = type(zone.network) == 'array' ? zone.network : split(zone.network ?? '', /\s+/);
		if (index(nets, name) >= 0) internet = true;
	}
	if (!internet) return { error: 'zone' };
	let c = cursor(CONFIG_DIR);
	if (!c.load('network')) return { error: 'wan' };
	let sec = null;
	c.foreach('network', 'interface', (s) => { if (s['.name'] == name) sec = s; });
	if (!sec) return { error: 'wan' };
	let proto = scalar(sec.proto);
	if (index([ 'dhcp', 'static', 'pppoe' ], proto) < 0) return { error: 'proto' };
	let iface;
	if (proto == 'pppoe') {
		iface = 'pppoe-' + name;
	} else {
		let dev = sec.device ?? sec.ifname ?? '';
		if (type(dev) == 'array') dev = dev[0] ?? '';
		iface = '' + dev;
	}
	if (!iface || has_linebreak(iface) || length(iface) > 15 || !match(iface, /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/)) return { error: 'device' };
	return { name: name, proto: proto, device: scalar(sec.device ?? sec.ifname), iface: iface };
}

function packages_status() {
	let bash = false;
	for (let b in BASH_PATHS) if (fs.access(b, 'x')) bash = true;
	let fping = find_tool(FPING_PATHS);
	let sqm = fs.access(SQM_INIT, 'x') && fs.lstat(SQM_QOS_PATH)?.type == 'file';
	let cake = false;
	for (let d in (fs.lsdir(MODULE_DIRS) ?? [])) {
		let base = MODULE_DIRS + '/' + d;
		if (fs.lstat(base + '/sch_cake.ko')?.type == 'file' ||
		    fs.lstat(base + '/sch_cake.ko.gz')?.type == 'file' ||
		    fs.lstat(base + '/sch_cake.ko.xz')?.type == 'file') { cake = true; break; }
	}
	let present = {
		'bash': !!bash,
		'fping': !!fping,
		'sqm-scripts': !!sqm,
		'kmod-sched-cake': cake
	};
	let missing = [];
	for (let p in REQUIRED_PACKAGES) if (!present[p]) push(missing, p);
	return { required: REQUIRED_PACKAGES, present: present, missing: missing };
}

function service_enabled() {
	for (let n in (fs.lsdir(RC_DIR) ?? []))
		if (match(n, /^S[0-9]+easywrt-cake-autorate$/)) return true;
	return false;
}

function init_running() {
	if (!fs.access(INIT, 'x')) return false;
	return sh(shq(INIT) + ' running >/dev/null 2>&1').rc == 0;
}

function init_call(action) {
	if (!fs.access(INIT, 'x')) return { ok: false, missing: true };
	let r = sh(shq(INIT) + ' ' + action + ' >/dev/null 2>&1');
	return { ok: r.rc == 0 };
}

function set_service_enabled(want) {
	if (!fs.access(INIT, 'x')) return false;
	if (service_enabled() == want) return true;
	let r = init_call(want ? 'enable' : 'disable');
	return r.ok && service_enabled() == want;
}

function wait_service_stopped() {
	for (let i = 0; i < 15; i++) {
		if (!init_running()) return true;
		sh('sleep 1');
	}
	return !init_running();
}

function restart_sqm() {
	if (!fs.access(SQM_INIT, 'x')) return true;
	return sh(shq(SQM_INIT) + ' restart >/dev/null 2>&1').rc == 0;
}

function config_mode() {
	let st = fs.lstat(CONFIG_PATH);
	if (!st) return 0o600;
	if (st.type != 'file' || st.nlink != 1) return null;
	return st.mode & 0o777;
}

function staged() {
	for (let name in [ CONFIG_NAME, 'sqm', 'network', 'firewall' ])
		if (fs.lstat('/tmp/.uci/' + name)?.size) return true;
	let entries = [];
	try { entries = fs.lsdir(RPCD_UCI_DIR) ?? []; } catch (e) { entries = []; }
	for (let entry in entries) {
		if (substr(entry, 0, 4) != 'uci-') continue;
		for (let name in [ CONFIG_NAME, 'sqm', 'network', 'firewall' ]) {
			let st = fs.lstat(RPCD_UCI_DIR + '/' + entry + '/' + name);
			if (st && st.type == 'file' && st.size > 0) return true;
		}
	}
	return false;
}

function view_of(s, owned_map) {
	let sid = s['.name'];
	let owned = type(owned_map) == 'object' && type(owned_map[sid]) == 'string';
	let digest = owned ? section_digest(s) : null;
	return {
		id: sid,
		wan: scalar(s.wan),
		instance: scalar(s.instance),
		enabled: scalar(s.enabled) == '1',
		download_min: scalar(s.download_min),
		download_base: scalar(s.download_base),
		download_max: scalar(s.download_max),
		upload_min: scalar(s.upload_min),
		upload_base: scalar(s.upload_base),
		upload_max: scalar(s.upload_max),
		owned: owned,
		drifted: owned && owned_map[sid] != digest,
		external: !owned,
		digest: digest
	};
}

function views(owned_map) {
	let out = [];
	for (let s in read_autorate()) push(out, view_of(s, owned_map));
	return out;
}

function options_from_view(v) {
	if (!v) return null;
	return {
		download: { min: kbit_to_mbit(v.download_min), base: kbit_to_mbit(v.download_base), max: kbit_to_mbit(v.download_max) },
		upload: { min: kbit_to_mbit(v.upload_min), base: kbit_to_mbit(v.upload_base), max: kbit_to_mbit(v.upload_max) }
	};
}

function sqm_queue_for(wan, iface, sqm_owned) {
	let sid = 'ew_' + wan;
	let found = null;
	for (let s in read_queues()) if (s['.name'] == sid) { found = s; break; }
	if (!found) return { ok: false, requirement: 'Turn on Smart Queues for this connection with CAKE first.' };
	if (type(sqm_owned[sid]) != 'string')
		return { ok: false, requirement: 'Smart Queues on this connection are managed outside EasyWRT. Use LuCI\'s SQM page first.' };
	if (section_digest(found) != sqm_owned[sid])
		return { ok: false, requirement: 'Smart Queue settings changed outside EasyWRT. Review them in native LuCI first.' };
	if (scalar(found.enabled) != '1')
		return { ok: false, requirement: 'Turn on Smart Queues for this connection first.' };
	if (!parse_stored_kbit(scalar(found.download)) || !parse_stored_kbit(scalar(found.upload)))
		return { ok: false, requirement: 'Set both download and upload speeds on the Smart Queue first.' };
	if (scalar(found.qdisc) != 'cake')
		return { ok: false, requirement: 'Smart Queue must use CAKE.' };
	if (scalar(found.interface) != iface)
		return { ok: false, requirement: 'The Smart Queue on this connection uses another interface.' };
	return { ok: true, queue: found };
}

function shaped_rates(iface, tc) {
	let out = { download_kbps: null, upload_kbps: null };
	if (!tc || !iface) return out;
	let parse = function(text) {
		let m = match(text, /bandwidth (\d+)([KMG]?)bit/);
		if (!m) return null;
		let n = int(m[1], 10);
		if (m[2] == 'K') return n;
		if (m[2] == 'M') return n * 1000;
		if (m[2] == 'G') return n * 1000000;
		return int(n / 1000);
	};
	let up = sh(shq(tc) + ' qdisc show dev ' + shq(iface) + ' 2>/dev/null').out;
	if (match(up, /qdisc cake /)) out.upload_kbps = parse(up);
	let ifb = ifb_name(iface);
	let down = sh(shq(tc) + ' qdisc show dev ' + shq(ifb) + ' 2>/dev/null').out;
	if (match(down, /qdisc cake /)) out.download_kbps = parse(down);
	return out;
}

function fixed_rates_restored(wan, iface) {
	let sid = 'ew_' + wan;
	let found = null;
	for (let s in read_queues()) if (s['.name'] == sid) { found = s; break; }
	if (!found || scalar(found.enabled) != '1' || scalar(found.interface) != iface) return false;
	let dl = parse_stored_kbit(scalar(found.download));
	let ul = parse_stored_kbit(scalar(found.upload));
	if (!dl || !ul) return false;
	let rates = shaped_rates(iface, find_tool(TC_PATHS));
	let close = function(got, want) {
		if (got == null) return false;
		let diff = got > want ? got - want : want - got;
		return diff <= int(want / 100);
	};
	return close(rates.download_kbps, dl) && close(rates.upload_kbps, ul);
}

function last_error(instance) {
	let st = fs.lstat(RUN_DIR + '/' + instance + '.error');
	if (!st || st.type != 'file') return null;
	let text = fs.readfile(RUN_DIR + '/' + instance + '.error', 512);
	if (text == null) return null;
	text = trim(text);
	return length(text) ? text : null;
}

function render_config(wan_view, iface) {
	let thr = int(wan_view.download_min, 10);
	if (int(wan_view.upload_min, 10) < thr) thr = int(wan_view.upload_min, 10);
	if (thr > 2000) thr = 2000;
	let lines = [
		'# Generated by EasyWRT. Do not edit; changes are overwritten.',
		'dl_if=' + shq(ifb_name(iface)),
		'ul_if=' + shq(iface),
		'adjust_dl_shaper_rate=1',
		'adjust_ul_shaper_rate=1',
		'min_dl_shaper_rate_kbps=' + wan_view.download_min,
		'base_dl_shaper_rate_kbps=' + wan_view.download_base,
		'max_dl_shaper_rate_kbps=' + wan_view.download_max,
		'min_ul_shaper_rate_kbps=' + wan_view.upload_min,
		'base_ul_shaper_rate_kbps=' + wan_view.upload_base,
		'max_ul_shaper_rate_kbps=' + wan_view.upload_max,
		'connection_active_thr_kbps=' + thr,
		'enable_sleep_function=1',
		'sustained_idle_sleep_thr_s=60.0',
		'no_pingers=6',
		'reflector_ping_interval_s=0.3',
		'pinger_binary=fping',
		'log_to_file=0',
		'debug=0',
		'log_DEBUG_messages_to_syslog=0'
	];
	return join('\n', lines) + '\n';
}

function ensure_conf_dir() {
	let st = fs.lstat(CONF_DIR);
	if (!st) return !!(fs.mkdir(CONF_DIR, 0o700) && fs.chmod(CONF_DIR, 0o700));
	return st.type == 'directory';
}

function write_file_atomic(path, text) {
	let st = fs.lstat(path);
	if (st && st.type != 'file') return false;
	let tmp = path + '.tmp';
	fs.unlink(tmp);
	if (fs.writefile(tmp, text) !== length(text)) return false;
	if (!fs.chmod(tmp, 0o600)) { fs.unlink(tmp); return false; }
	if (!fs.rename(tmp, path)) { fs.unlink(tmp); return false; }
	return true;
}

// Write generated configs for every owned, enabled section and remove stale ones.
function sync_generated(owned_wans) {
	if (!ensure_conf_dir()) return { ok: false, error: 'dir' };
	let expected = {};
	let sections = read_autorate();
	for (let s in sections) {
		let sid = s['.name'];
		if (has_linebreak(sid) || type(owned_wans[sid]) != 'string' || section_digest(s) != owned_wans[sid]) continue;
		if (scalar(s.enabled) != '1') continue;
		let wan = scalar(s.wan), inst = scalar(s.instance);
		if (has_linebreak(wan) || has_linebreak(inst) || !match(wan, WAN_RE) || inst != 'ew_' + wan)
			return { ok: false, error: 'section' };
		let net = network_wan(wan);
		if (net.error) return { ok: false, error: 'network' };
		let v = {
			download_min: scalar(s.download_min), download_base: scalar(s.download_base), download_max: scalar(s.download_max),
			upload_min: scalar(s.upload_min), upload_base: scalar(s.upload_base), upload_max: scalar(s.upload_max)
		};
		for (let k in [ 'download_min', 'download_base', 'download_max', 'upload_min', 'upload_base', 'upload_max' ])
			if (parse_stored_kbit(v[k]) == null) return { ok: false, error: 'rates' };
		if (validate_bounds(
			{ min: int(v.download_min, 10), base: int(v.download_base, 10), max: int(v.download_max, 10) },
			{ min: int(v.upload_min, 10), base: int(v.upload_base, 10), max: int(v.upload_max, 10) }))
			return { ok: false, error: 'rates' };
		let fname = 'config.' + inst + '.sh';
		if (!write_file_atomic(CONF_DIR + '/' + fname, render_config(v, net.iface)))
			return { ok: false, error: 'write' };
		expected[fname] = true;
	}
	for (let fname in (fs.lsdir(CONF_DIR) ?? [])) {
		let m = !has_linebreak(fname) && match(fname, /^config\.(ew_[A-Za-z0-9_]{1,32})\.sh$/);
		if (!m || expected[fname]) continue;
		// Keep the state marker so the supervisor can still find an in-memory child.
		fs.unlink(CONF_DIR + '/' + fname);
	}
	return { ok: true };
}

function instance_stopped(inst) {
	let st = fs.lstat(RUN_DIR + '/' + inst + '.pid');
	if (!st) return true;
	let pid = int(trim(fs.readfile(RUN_DIR + '/' + inst + '.pid', 32) ?? ''), 10);
	if (!(pid > 0)) return true;
	let raw = fs.readfile('/proc/' + pid + '/stat', 4096);
	if (raw == null) return true;
	let m = match(raw, /\) ([A-Z]) /);
	return !m || m[1] == 'Z' || m[1] == 'X';
}

function wait_instance_stopped(inst) {
	for (let i = 0; i < 30; i++) {
		if (instance_stopped(inst)) return true;
		sh('sleep 0.2');
	}
	return instance_stopped(inst);
}

function generated_ok(view) {
	let path = CONF_DIR + '/config.' + view.instance + '.sh';
	let st = fs.lstat(path);
	if (!view.enabled) return !st;
	return !!st && st.type == 'file' && st.size > 0;
}

function current_base(entry, action, wan, after) {
	return sha256_text(sprintf('%J', {
		config: file_state(CONFIG_PATH), sqm: file_state(SQM_CONFIG),
		network: file_state(NETWORK_CONFIG), firewall: file_state(FIREWALL_CONFIG),
		owned: entry.wans, enabled: service_enabled(), running: init_running(),
		action, wan, after
	}));
}

function recovery_matches(tx, hash) {
	return !!tx && (hash === tx.after_hash || (tx.state != 'applied' && hash === tx.before_hash));
}

function wan_names(all_views) {
	let names = [];
	let add = function(n) {
		if (type(n) == 'string' && !has_linebreak(n) && match(n, WAN_RE) && index(names, n) < 0) push(names, n);
	};
	for (let zone in load_sections('firewall', 'zone')) {
		if (zone.name != 'wan') continue;
		let nets = type(zone.network) == 'array' ? zone.network : split(zone.network ?? '', /\s+/);
		for (let n in nets) add(n);
	}
	for (let v in all_views) add(v.wan);
	for (let s in read_queues()) {
		if (has_linebreak(s['.name'])) continue;
		let m = match(s['.name'], /^ew_([A-Za-z0-9_]{1,32})$/);
		if (m) add(m[1]);
	}
	sort(names);
	return names;
}

function external_match(iface, ext) {
	if (!iface) return null;
	return autorate_for_iface({ instances: ext }, iface, null);
}

export const status = function() {
	let entry = ownership_entry();
	let all_views = views(entry.wans);
	let ar = autorate_state();
	let managed_by = {};
	for (let inst in ar.instances) if (inst.managed) managed_by[inst.instance] = inst;
	let ext = external_instances();
	let tc = find_tool(TC_PATHS);
	let pkgs = packages_status();
	let sqm_owned = sqm_owned_queues();
	let any_enabled = false;
	for (let v in all_views) if (v.enabled && v.owned) any_enabled = true;
	let our_running = init_running();
	let drifted = [], orphans = [], foreign = [];
	for (let v in all_views) {
		if (v.owned && v.drifted) push(drifted, v.id);
		if (v.external) push(foreign, v.id);
	}
	for (let sid in keys(entry.wans)) {
		let found = false;
		for (let v in all_views) if (v.id == sid) found = true;
		if (!found) push(orphans, sid);
	}
	let out_wans = [];
	for (let wan in wan_names(all_views)) {
		let net = network_wan(wan);
		let iface = net.error ? null : net.iface;
		let inst = 'ew_' + wan;
		let view = null;
		for (let v in all_views) if (v.wan == wan || v.id == inst) { view = v; break; }
		let ext_match = external_match(iface, ext);
		let elig = (net.error || !iface) ? { ok: false, requirement: 'Choose an existing Internet connection with a supported protocol.' } : sqm_queue_for(wan, iface, sqm_owned);
		let state, requirement = null;
		if (ext_match) {
			state = 'external';
		} else if (!view || !view.enabled) {
			state = 'off';
			requirement = elig.ok ? null : elig.requirement;
		} else if (!net.error && iface && our_running && managed_by[inst]?.running) {
			state = 'running';
		} else {
			state = 'stopped';
		}
		push(out_wans, {
			wan: wan,
			interface: iface,
			instance: inst,
			section: inst,
			state: state,
			managed: state != 'external',
			enabled: !!(view && view.enabled),
			external: ext_match ? {
				instance: ext_match.instance, running: ext_match.running,
				dl_if: ext_match.dl_if, ul_if: ext_match.ul_if,
				adjust_dl: ext_match.adjust_dl, adjust_ul: ext_match.adjust_ul,
				download: { min: ext_match.min_dl, base: ext_match.base_dl, max: ext_match.max_dl },
				upload: { min: ext_match.min_ul, base: ext_match.base_ul, max: ext_match.max_ul }
			} : null,
			rates: shaped_rates(iface, tc),
			options: options_from_view(view),
			suggested: elig.ok ? suggested_rates(elig.queue) : null,
			last_error: state == 'external' ? null : last_error(inst),
			requirement: state == 'external' ? null : requirement
		});
	}
	let problem = null;
	if (length(drifted) || length(orphans) || length(foreign)) problem = 'drift';
	else if (!length(pkgs.missing) && any_enabled && !our_running) problem = 'not_running';
	let tx = read_tx(SERVICE);
	let recoverable = !!(tx && (tx.snapshot || tx.had_config === false) && recovery_matches(tx, file_state(CONFIG_PATH)));
	let j = job_status();
	return {
		ok: true,
		service: SERVICE,
		installed: fs.lstat(CONFIG_PATH) != null || fs.access(INIT, 'x') || length(ext) > 0,
		version: UPSTREAM.version,
		upstream: UPSTREAM,
		enabled: any_enabled,
		running: our_running,
		service_enabled: service_enabled(),
		packages: pkgs,
		reflectors: REFLECTORS,
		wans: out_wans,
		instances: filter(ar.instances, (i) => i.managed === true),
		external: ext,
		problem: problem,
		recoverable: recoverable,
		base: current_base(entry, null, null, null),
		restore_wan: recoverable ? tx.wan : null,
		busy: j.busy,
		job: j.job
	};
};

function add_blocker(list, text) {
	if (text && index(list, text) < 0) push(list, text);
}

function fail_result(action, options, blockers, warnings, steps, extra) {
	let out = {
		ok: false,
		service: SERVICE,
		action: action ?? null,
		wan: options?.wan ?? null,
		blockers: blockers ?? [],
		warnings: warnings ?? [],
		steps: steps ?? [],
		can_apply: false,
		reason: (blockers && blockers[0]) || null,
		error: extra?.error ?? 'blocked',
		requires_confirm: true
	};
	for (let k, v in (extra ?? {})) out[k] = v;
	return out;
}

export const review = function(action, options) {
	options = (type(options) == 'object' && options) ? options : {};
	let blockers = [], warnings = [], steps = [];
	if (type(action) != 'string' || index(ACTIONS, action) < 0)
		return fail_result(action, options, [ 'Unsupported Automatic speed action.' ], warnings, steps, { error: 'invalid_action' });
	let entry = ownership_entry();
	let all_views = views(entry.wans);
	let current = read_tx(SERVICE);
	if (current && current.state != 'applied') add_blocker(blockers, 'Recover the previous change before editing Automatic speed.');
	if (fs.lstat(CONFIG_PATH) && (config_mode() == null || !cursor(CONFIG_DIR).load(CONFIG_NAME)))
		add_blocker(blockers, 'The existing Automatic speed configuration is not readable.');
	if (staged()) add_blocker(blockers, 'Apply or revert pending network, firewall, Smart Queue or Automatic speed settings first.');
	if (length(all_views) >= MAX_INSTANCES && action == 'enable') add_blocker(blockers, 'Too many Automatic speed connections to manage here.');
	let wanName = options.wan;
	let net = network_wan(wanName);
	if (net.error && action != 'disable') add_blocker(blockers, 'Choose an existing Internet connection with a supported protocol.');
	let pkgs = packages_status();
	if ((action == 'enable' || action == 'update') && length(pkgs.missing))
		add_blocker(blockers, 'Install the required packages first: ' + join(', ', pkgs.missing) + '.');
	let drifted = [], foreign = [], orphans = [];
	for (let v in all_views) {
		if (v.owned && v.drifted) push(drifted, v.id);
		if (v.external) push(foreign, v.id);
	}
	for (let sid in keys(entry.wans)) {
		let found = false;
		for (let v in all_views) if (v.id == sid) found = true;
		if (!found) push(orphans, sid);
	}
	if (length(foreign)) add_blocker(blockers, 'Automatic speed settings are managed outside EasyWRT. Use LuCI\'s cake-autorate page or remove them first.');
	if (length(drifted) || length(orphans)) add_blocker(blockers, 'Automatic speed settings changed outside EasyWRT. Review them in native LuCI first.');
	let sid = (type(wanName) == 'string' && !has_linebreak(wanName) && match(wanName, WAN_RE)) ? 'ew_' + wanName : null;
	let iface = net.error ? null : net.iface;
	let instance = sid, before = null, after = null;
	let ext = external_instances();
	let active = [];
	for (let v in all_views) if (v.enabled && v.owned) push(active, v);
	if (sid) for (let v in all_views) if (v.id == sid && v.owned) before = v;
	if (action == 'disable') {
		if (before?.enabled && external_running())
			add_blocker(blockers, 'Another cake-autorate is already running. Turn it off before changing Smart Queue speeds.');
	} else if (!net.error) {
		let sqm_owned = sqm_owned_queues();
		let elig = sqm_queue_for(wanName, iface, sqm_owned);
		if (!elig.ok) add_blocker(blockers, elig.requirement);
		let ext_match = external_match(iface, ext);
		if (ext_match)
			add_blocker(blockers, 'cake-autorate is already installed for ' + iface + ' (' + ext_match.instance + '). Turn it off or remove it first.');
		else if (external_running())
			add_blocker(blockers, 'Another cake-autorate is already running. Turn it off or remove it first.');
		for (let e in ext) if (e.instance == instance)
			add_blocker(blockers, 'The cake-autorate instance name ' + instance + ' is already in use.');
		for (let v in active) {
			if (v.wan == wanName) continue;
			let onet = network_wan(v.wan);
			if (!onet.error && onet.iface == iface)
				add_blocker(blockers, 'Automatic speed is already on for another connection using ' + iface + '.');
		}
		if (action == 'update' && (!before || !before.enabled))
			add_blocker(blockers, 'Automatic speed is off for this connection.');
		if (action == 'enable' && before && before.enabled)
			add_blocker(blockers, 'Automatic speed is already on for this connection.');
	}
	if (action == 'enable' || action == 'update') {
		let rates = {};
		let labels = {
			download_min: 'lowest download', download_base: 'normal download', download_max: 'highest download',
			upload_min: 'lowest upload', upload_base: 'normal upload', upload_max: 'highest upload'
		};
		let bad = false;
		for (let k in [ 'download_min', 'download_base', 'download_max', 'upload_min', 'upload_base', 'upload_max' ]) {
			let p = parse_rate_mbit(options[k]);
			if (!p || p.kbit < MIN_RATE_KBIT || p.kbit > MAX_RATE_KBIT) {
				add_blocker(blockers, 'Enter the ' + labels[k] + ' speed from 1 to 10000 Mbit/s with up to three decimals.');
				bad = true;
			} else {
				rates[k] = p.text;
			}
		}
		if (!bad) {
			let boundErr = validate_bounds(
				{ min: int(rates.download_min, 10), base: int(rates.download_base, 10), max: int(rates.download_max, 10) },
				{ min: int(rates.upload_min, 10), base: int(rates.upload_base, 10), max: int(rates.upload_max, 10) });
			if (boundErr) add_blocker(blockers, boundErr);
			else if (!net.error) {
				after = {
					id: sid, wan: wanName, instance: instance, enabled: true,
					download_min: rates.download_min, download_base: rates.download_base, download_max: rates.download_max,
					upload_min: rates.upload_min, upload_base: rates.upload_base, upload_max: rates.upload_max
				};
				push(steps, 'Save Automatic speed for ' + wanName + ' on ' + iface);
				push(steps, 'Write the generated cake-autorate settings');
				push(steps, 'Start or restart Automatic speed');
				push(steps, 'Check the saved settings');
			}
		}
	} else if (action == 'disable') {
		if (!before)
			add_blocker(blockers, 'No EasyWRT-managed Automatic speed exists for this connection.');
		else if (!before.enabled)
			add_blocker(blockers, 'Automatic speed is already off for this connection.');
		else {
			after = {
				id: before.id, wan: before.wan, instance: before.instance, enabled: false,
				download_min: before.download_min, download_base: before.download_base, download_max: before.download_max,
				upload_min: before.upload_min, upload_base: before.upload_base, upload_max: before.upload_max
			};
			push(steps, 'Turn off Automatic speed for ' + wanName);
			push(steps, 'Remove the generated cake-autorate settings');
			push(steps, 'Restore the fixed Smart Queue speeds');
		}
	}
	let base = !length(blockers) ? current_base(entry, action, wanName, after) : null;
	if (!base && !length(blockers)) add_blocker(blockers, 'Could not verify the settings.');
	return {
		ok: length(blockers) == 0,
		service: SERVICE,
		action: action,
		wan: wanName ?? null,
		interface: iface,
		section: sid,
		instance: instance,
		base: base,
		before: before ? {
			id: before.id, wan: before.wan, instance: before.instance, enabled: before.enabled,
			download_min: before.download_min, download_base: before.download_base, download_max: before.download_max,
			upload_min: before.upload_min, upload_base: before.upload_base, upload_max: before.upload_max
		} : null,
		after: after,
		blockers: blockers,
		warnings: warnings,
		steps: steps,
		can_apply: length(blockers) == 0,
		reason: length(blockers) ? blockers[0] : null,
		requires_confirm: true,
		packages: pkgs
	};
};

function private_uci_dir() {
	let st = fs.lstat(TX_UCI_DIR);
	if (!st) return !!(fs.mkdir(TX_UCI_DIR, 0o700) && fs.chmod(TX_UCI_DIR, 0o700));
	return st.type == 'directory' && !(st.mode & 0o077);
}

// Commit to a private copy so the exact new digest is durable before the live rename.
function write_autorate(tx, fields, mode) {
	let path = TX_DIR + '/' + CONFIG_NAME;
	let raw = tx.had_config ? fs.readfile(CONFIG_PATH) : '';
	if (raw == null || fs.lstat(path) || fs.writefile(path, raw) !== length(raw)) return false;
	if (!private_uci_dir()) return false;
	fs.unlink(TX_UCI_DIR + '/easywrt-autorate');
	let c = cursor(TX_DIR, TX_UCI_DIR);
	let ok = c.load(CONFIG_NAME);
	if (!tx.before) ok = ok && c.set(CONFIG_NAME, tx.section, 'autorate');
	for (let k in keys(fields)) ok = ok && c.set(CONFIG_NAME, tx.section, k, fields[k]);
	if (!ok || !c.commit(CONFIG_NAME) || !fs.chmod(path, mode)) {
		fs.unlink(TX_UCI_DIR + '/easywrt-autorate');
		return false;
	}
	tx.after_hash = file_state(path);
	return substr(tx.after_hash, 0, 5) == 'file:' && update_tx(SERVICE, { after_hash: tx.after_hash }).ok &&
		!staged() && config_mode() == mode && file_state(CONFIG_PATH) == tx.before_hash && fs.rename(path, CONFIG_PATH);
}

function finish_change(tx) {
	if (!finish_tx(SERVICE).ok) return false;
	if (tx.snapshot) delete_snapshot(SERVICE, tx.snapshot);
	fs.unlink(TX_DIR + '/' + CONFIG_NAME);
	fs.unlink(TX_UCI_DIR + '/easywrt-autorate');
	return true;
}

function snapshot_before(label) {
	let st = fs.lstat(CONFIG_PATH);
	if (!st) return { ok: true, id: null, had_config: false };
	if (st.type != 'file') return { ok: false, error: 'file' };
	let r = snapshot(SERVICE, label, [ CONFIG_PATH ]);
	if (!r || r.ok !== true) return { ok: false, error: r?.error ?? 'snapshot' };
	return { ok: true, id: r.id, had_config: true };
}

function section_for(list, sid) {
	for (let s in list) if (s['.name'] == sid) return s;
	return null;
}

function verify_after(action, sid, instance, enabled) {
	let sections = read_autorate();
	let saved = section_for(sections, sid);
	if (!saved) return { ok: false, error: 'missing' };
	if ((scalar(saved.enabled) == '1') != enabled) return { ok: false, error: 'verify' };
	let entry = ownership_entry();
	if (type(entry.wans[sid]) != 'string' || section_digest(saved) != entry.wans[sid])
		return { ok: false, error: 'ownership' };
	let view = { instance: instance, enabled: enabled };
	if (!generated_ok(view)) return { ok: false, error: enabled ? 'generated_missing' : 'generated_left' };
	let any = false;
	for (let s in sections) if (scalar(s.enabled) == '1') any = true;
	if (enabled) {
		if (!any || !service_enabled() || !init_running()) return { ok: false, error: 'service' };
	} else if (!any && (service_enabled() || init_running())) {
		return { ok: false, error: 'service' };
	}
	return { ok: true };
}

function restore_previous(tx, expected_hash) {
	if (file_state(CONFIG_PATH) != expected_hash) return { ok: false, error: 'drift' };
	if (!update_tx(SERVICE, { state: 'restoring' }).ok) return { ok: false, error: 'transaction' };
	let restored = expected_hash === tx.before_hash;
	if (!restored && tx.snapshot) {
		let v = verify_snapshot(SERVICE, tx.snapshot);
		if (!v || v.ok !== true) return { ok: false, error: 'snapshot' };
		let r = restore_snapshot(SERVICE, tx.snapshot);
		restored = !!(r && r.ok === true);
	} else if (!restored && tx.had_config === false) {
		let st = fs.lstat(CONFIG_PATH);
		restored = !st || (st.type == 'file' && fs.unlink(CONFIG_PATH));
	}
	if (!restored || (tx.before_hash && file_state(CONFIG_PATH) !== tx.before_hash))
		return { ok: false, error: 'restore' };
	if (type(tx.prev_ownership) == 'object' && !set_service(SERVICE, tx.prev_ownership).ok)
		return { ok: false, error: 'ownership' };
	let prev_wans = type(tx.prev_ownership?.wans) == 'object' ? tx.prev_ownership.wans : {};
	let sync = sync_generated(prev_wans);
	if (!sync.ok) return { ok: false, error: sync.error };
	if (!set_service_enabled(tx.prev_service_enabled)) return { ok: false, error: 'service' };
	if (!init_call('stop').ok || !wait_service_stopped()) return { ok: false, error: 'service' };
	if (!restart_sqm()) return { ok: false, error: 'service' };
	if (tx.prev_service_enabled && !init_call('restart').ok) return { ok: false, error: 'service' };
	return { ok: true };
}

function with_lock(fn) {
	let lock = fs.open(CONFIG_DIR, 'r');
	if (!lock || !lock.lock('xn')) {
		if (lock) lock.close();
		return { ok: false, error: 'lock', reason: 'Could not lock Automatic speed settings.' };
	}
	let prev = config_lock_fd;
	config_lock_fd = lock.fileno ? lock.fileno() : null;
	let result;
	try { result = fn(); }
	catch (e) { result = { ok: false, error: 'unexpected', reason: 'Check Automatic speed and restore the previous settings if needed.' }; }
	config_lock_fd = prev;
	lock.close();
	return result;
}

function apply_locked(action, options) {
	options = (type(options) == 'object' && options) ? options : {};
	if (options.confirm !== true)
		return fail_result(action, options, [ 'Confirm the reviewed Automatic speed changes.' ], [], [], { error: 'confirmation_required' });
	let rv = review(action, options);
	if (!rv.can_apply)
		return fail_result(action, options, rv.blockers, rv.warnings, rv.steps, { error: 'blocked', base: rv.base });
	if (!rv.base || options.base !== rv.base)
		return fail_result(action, options, [ 'The Automatic speed state changed. Review the changes again.' ], rv.warnings, rv.steps, { error: 'stale' });
	let entry = ownership_entry();
	let prev_service = service_enabled();
	let previous = read_tx(SERVICE);
	let snap = snapshot_before('before-' + action);
	if (!snap.ok)
		return fail_result(action, options, [ 'The current Automatic speed configuration could not be saved for rollback.' ], rv.warnings, rv.steps, { error: 'snapshot' });
	let tx = {
		state: 'applying', action: action, wan: options.wan, section: rv.section, instance: rv.instance,
		snapshot: snap.id, had_config: snap.had_config, before_hash: file_state(CONFIG_PATH),
		prev_ownership: clone_entry(entry), prev_service_enabled: prev_service,
		before: rv.before, after: rv.after
	};
	if (current_base(entry, action, options.wan, rv.after) !== rv.base || !begin_tx(SERVICE, tx).ok) {
		if (snap.id) delete_snapshot(SERVICE, snap.id);
		return fail_result(action, options, [ 'Could not save a recovery record. Review the change again.' ], [], [], { error: 'transaction' });
	}
	if (previous?.snapshot) delete_snapshot(SERVICE, previous.snapshot);
	let mode = config_mode();
	let failed = function(code, hash) {
		let undo = hash && restore_previous(tx, hash);
		if (undo?.ok) undo.ok = finish_change(tx);
		else update_tx(SERVICE, { state: 'failed' });
		let msg = undo?.ok ? 'Automatic speed could not be applied. The previous settings were restored.' :
			'Automatic speed could not be verified. Check the router before retrying.';
		return fail_result(action, options, [ msg ], rv.warnings, rv.steps, { error: code, partial: !undo?.ok });
	};
	let fields;
	if (action == 'disable') {
		fields = { enabled: '0' };
	} else {
		fields = {
			enabled: '1', wan: rv.wan, instance: rv.instance,
			download_min: rv.after.download_min, download_base: rv.after.download_base, download_max: rv.after.download_max,
			upload_min: rv.after.upload_min, upload_base: rv.after.upload_base, upload_max: rv.after.upload_max
		};
	}
	if (mode == null || staged() || !write_autorate(tx, fields, mode)) {
		let clean = finish_change(tx);
		return fail_result(action, options, [ clean ? 'Could not save Automatic speed. No settings changed.' :
			'Could not clear the recovery record. Restore the previous settings before retrying.' ],
			rv.warnings, rv.steps, { error: clean ? 'config' : 'transaction', partial: !clean });
	}
	let after_hash = tx.after_hash;
	let new_wans = {};
	for (let k, v in entry.wans) new_wans[k] = v;
	let sections = read_autorate(), saved = section_for(sections, rv.section);
	if (!saved) return failed('verify', after_hash);
	for (let k, v in fields) if (scalar(saved[k]) != v) return failed('verify', after_hash);
	new_wans[rv.section] = section_digest(saved);
	if (!new_wans[rv.section] || file_state(CONFIG_PATH) != after_hash) return failed('verify', after_hash);
	let active = false;
	for (let s in sections)
		if (scalar(s.enabled) == '1' && type(new_wans[s['.name']]) == 'string') active = true;
	if (!update_tx(SERVICE, { after_wans: new_wans }).ok) return failed('transaction', after_hash);
	let enabled_by_us = active && (entry.enabled_by_us || !tx.prev_service_enabled);
	if (!save_ownership(entry, new_wans, enabled_by_us, entry.origin ?? 'new')) return failed('ownership', after_hash);
	let sync = sync_generated(new_wans);
	if (!sync.ok) return failed(sync.error, after_hash);
	if (active) {
		if (!set_service_enabled(true) || !init_call('restart').ok) return failed('service', after_hash);
		if (action == 'disable' && !wait_instance_stopped(rv.instance)) return failed('service', after_hash);
	} else {
		if (!init_call('stop').ok || !wait_service_stopped() || !set_service_enabled(false))
			return failed('service', after_hash);
	}
	if (action == 'disable') {
		if (!restart_sqm()) return failed('service', after_hash);
		if (rv.interface && !fixed_rates_restored(rv.wan, rv.interface)) return failed('service', after_hash);
	}
	let verify = verify_after(action, rv.section, rv.instance, action != 'disable');
	if (!verify.ok) return failed(verify.error, after_hash);
	if (!update_tx(SERVICE, { state: 'applied' }).ok) return failed('transaction', after_hash);
	let st = status();
	return {
		ok: true,
		service: SERVICE,
		action: action,
		wan: options.wan,
		section: rv.section,
		instance: rv.instance,
		interface: rv.interface,
		base: st.base,
		before: rv.before,
		after: rv.after,
		blockers: [],
		warnings: rv.warnings,
		steps: rv.steps,
		can_apply: false,
		reason: null,
		requires_confirm: false,
		snapshot: snap.id,
		status: st
	};
}

export const apply_unlocked = function(action, options) {
	return apply_locked(action, options);
};

export const apply = function(action, options) {
	return with_lock(() => apply_locked(action, options));
};

export const disable = function(options) {
	return apply('disable', options);
};

function recover_locked(options) {
	options = (type(options) == 'object' && options) ? options : {};
	if (options.confirm !== true)
		return fail_result('recover', options, [ 'Confirm restoring the previous Automatic speed settings.' ], [], [], { error: 'confirmation_required' });
	if (external_running())
		return fail_result('recover', options, [ 'Another cake-autorate is already running. Turn it off before restoring Automatic speed.' ], [], [], { error: 'conflict' });
	let tx = read_tx(SERVICE);
	if (!tx || !(tx.snapshot || tx.had_config === false))
		return fail_result('recover', options, [ 'No saved Automatic speed change is available to restore.' ], [], [], { error: 'missing' });
	let expected = file_state(CONFIG_PATH);
	if (staged() || !recovery_matches(tx, expected))
		return fail_result('recover', options, [ 'Automatic speed settings changed outside EasyWRT. Recovery would overwrite those edits, so nothing was changed.' ], [], [], { error: 'drift' });
	let entry = ownership_entry();
	if (options.base != null && current_base(entry, null, null, null) !== options.base)
		return fail_result('recover', options, [ 'The settings changed. Reload before restoring.' ], [], [], { error: 'stale' });
	let current = sprintf('%J', entry.wans);
	if (current != sprintf('%J', tx.after_wans) &&
	    (tx.state == 'applied' || current != sprintf('%J', tx.prev_ownership?.wans ?? {})))
		return fail_result('recover', options, [ 'Automatic speed ownership changed outside EasyWRT. Nothing was changed.' ], [], [], { error: 'drift' });
	let undo = restore_previous(tx, expected);
	if (!undo.ok)
		return fail_result('recover', options, [ 'The previous Automatic speed settings could not be restored.' ], [], [], { error: undo.error, partial: true, recovery: tx.snapshot ?? null });
	if (!finish_change(tx))
		return fail_result('recover', options, [ 'Settings restored. Retry to clear the recovery record.' ], [], [], { error: 'transaction', partial: true });
	return { ok: true, service: SERVICE, action: 'recover', recovered: true, snapshot: tx.snapshot ?? null, blockers: [], warnings: [], steps: [ 'Restored the previous Automatic speed settings', 'Restored the Smart Queue speeds' ], can_apply: false, reason: null, status: status() };
}

export const recover = function(options) {
	return with_lock(() => recover_locked(options));
};
