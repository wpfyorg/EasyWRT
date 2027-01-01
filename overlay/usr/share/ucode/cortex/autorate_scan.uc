// cortex.autorate_scan: read-only detection of hand-installed cake-autorate
// and EasyWRT-managed Automatic speed instances. It only parses shell config
// text and never executes upstream scripts. Licensed under GPL-2.0.
'use strict';

import * as fs from 'fs';

const EXTERNAL_INIT = '/etc/init.d/cake-autorate';
const EXTERNAL_DIRS = [ '/root/cake-autorate', '/etc/cake-autorate', '/usr/lib/cake-autorate' ];
const EXTERNAL_RUN_DIR = '/var/run/cake-autorate';
const MANAGED_INIT = '/etc/init.d/easywrt-cake-autorate';
const MANAGED_CONF_DIR = '/etc/easywrt-cake-autorate';
const MANAGED_RUN_DIR = '/var/run/easywrt-cake-autorate';
const RC_DIR = '/etc/rc.d';
const AUTORATE_MAX_BYTES = 65536;
const IFACE_RE = /^[A-Za-z0-9_.:@-]{1,32}$/;
const MAX_RATE_KBIT = 10000000;
const MAX_INSTANCES = 32;

function sh(cmd) {
	let p = fs.popen(cmd, 'r');
	let out = p ? p.read('all') : '';
	let rc = p ? p.close() : 1;
	return { out: out ?? '', rc: rc ?? 1 };
}

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function valid_iface(v) {
	return type(v) == 'string' && !!match(v, IFACE_RE);
}

function extract_sh_value(v) {
	v = replace(v ?? '', /[ \t]+$/, '');
	if (!length(v)) return null;
	let q = substr(v, 0, 1);
	if (q == '"' || q == "'") {
		let rest = substr(v, 1);
		let close = index(rest, q);
		if (close < 0) return null;
		let inner = substr(rest, 0, close);
		let tail = replace(substr(rest, close + 1), /^[ \t]+/, '');
		if (length(tail) > 0 && substr(tail, 0, 1) != '#') return null;
		return inner;
	}
	if (substr(v, 0, 1) == '#') return null;
	v = replace(v, /[ \t]+#.*$/, '');
	v = replace(v, /[ \t]+$/, '');
	return length(v) ? v : null;
}

function parse_autorate_kbit(v) {
	if (type(v) != 'string' || !match(v, /^[0-9]+$/)) return null;
	let norm = replace(v, /^0+/, '');
	if (!length(norm)) norm = '0';
	if (length(norm) > 8) return null;
	let n = int(norm, 10);
	if (n < 0 || n > MAX_RATE_KBIT) return null;
	return sprintf('%d', n);
}

function parse_autorate_file(path, name) {
	let st = fs.lstat(path);
	if (!st || st.type != 'file' || st.size > AUTORATE_MAX_BYTES) return null;
	let raw = fs.readfile(path, AUTORATE_MAX_BYTES + 1);
	if (raw == null || length(raw) > AUTORATE_MAX_BYTES || index(raw, '\0') >= 0) return null;
	let inst = {
		instance: name,
		running: false,
		dl_if: null,
		ul_if: null,
		adjust_dl: true,
		adjust_ul: true,
		min_dl: null,
		base_dl: null,
		max_dl: null,
		min_ul: null,
		base_ul: null,
		max_ul: null
	};
	for (let raw_line in split(raw, '\n')) {
		let line = replace(replace(raw_line, /\r$/, ''), /^[ \t]+/, '');
		if (!length(line) || substr(line, 0, 1) == '#') continue;
		let m = match(line, /^(export[ \t]+)?([A-Za-z0-9_]+)=(.*)$/);
		if (!m) continue;
		let key = m[2];
		let val = extract_sh_value(m[3]);
		if (key == 'dl_if') inst.dl_if = valid_iface(val) ? val : null;
		else if (key == 'ul_if') inst.ul_if = valid_iface(val) ? val : null;
		else if (key == 'adjust_dl_shaper_rate') {
			if (val == '0') inst.adjust_dl = false;
			else if (val == '1') inst.adjust_dl = true;
		} else if (key == 'adjust_ul_shaper_rate') {
			if (val == '0') inst.adjust_ul = false;
			else if (val == '1') inst.adjust_ul = true;
		} else if (key == 'min_dl_shaper_rate_kbps') inst.min_dl = parse_autorate_kbit(val);
		else if (key == 'base_dl_shaper_rate_kbps') inst.base_dl = parse_autorate_kbit(val);
		else if (key == 'max_dl_shaper_rate_kbps') inst.max_dl = parse_autorate_kbit(val);
		else if (key == 'min_ul_shaper_rate_kbps') inst.min_ul = parse_autorate_kbit(val);
		else if (key == 'base_ul_shaper_rate_kbps') inst.base_ul = parse_autorate_kbit(val);
		else if (key == 'max_ul_shaper_rate_kbps') inst.max_ul = parse_autorate_kbit(val);
	}
	if (inst.min_dl != null && inst.max_dl != null && int(inst.min_dl, 10) > int(inst.max_dl, 10)) {
		inst.min_dl = null;
		inst.base_dl = null;
		inst.max_dl = null;
	}
	if (inst.min_ul != null && inst.max_ul != null && int(inst.min_ul, 10) > int(inst.max_ul, 10)) {
		inst.min_ul = null;
		inst.base_ul = null;
		inst.max_ul = null;
	}
	return inst;
}

function rc_enabled(re) {
	for (let n in (fs.lsdir(RC_DIR) ?? []))
		if (match(n, re)) return true;
	return false;
}

function init_running(path) {
	return fs.access(path, 'x') && sh(shq(path) + ' running >/dev/null 2>&1').rc == 0;
}

function external_state() {
	let instances = [];
	let seen = {};
	for (let dir in EXTERNAL_DIRS) {
		if (length(instances) >= MAX_INSTANCES) break;
		let entries = fs.lsdir(dir);
		if (!entries) continue;
		sort(entries);
		for (let fname in entries) {
			if (length(instances) >= MAX_INSTANCES) break;
			let m = match(fname, /^config\.([A-Za-z0-9._-]+)\.sh$/);
			if (!m) continue;
			let name = m[1];
			if (name == '.' || name == '..' || seen[name]) continue;
			let inst = parse_autorate_file(dir + '/' + fname, name);
			if (!inst) continue;
			seen[name] = true;
			push(instances, inst);
		}
	}
	let has_init = fs.stat(EXTERNAL_INIT)?.type == 'file' && !!fs.access(EXTERNAL_INIT, 'x');
	let enabled = rc_enabled(/^S[0-9]+cake-autorate$/);
	let running = has_init ? init_running(EXTERNAL_INIT) : false;
	let run_flags = [];
	let any_run_dir = false;
	for (let inst in instances) {
		let has_run_dir = fs.lstat(EXTERNAL_RUN_DIR + '/' + inst.instance)?.type == 'directory';
		push(run_flags, has_run_dir);
		if (has_run_dir) any_run_dir = true;
	}
	for (let i = 0; i < length(instances); i++)
		instances[i].running = running ? (any_run_dir ? run_flags[i] : true) : false;
	return { installed: has_init || length(instances) > 0, enabled, running, instances };
}

function managed_state() {
	let instances = [];
	let entries = fs.lsdir(MANAGED_CONF_DIR);
	if (entries) {
		sort(entries);
		for (let fname in entries) {
			if (length(instances) >= MAX_INSTANCES) break;
			let m = match(fname, /^config\.(ew_([A-Za-z0-9_]{1,32}))\.sh$/);
			if (!m) continue;
			let inst = parse_autorate_file(MANAGED_CONF_DIR + '/' + fname, m[1]);
			if (!inst) continue;
			inst.managed = true;
			inst.wan = m[2];
			push(instances, inst);
		}
	}
	let has_init = fs.stat(MANAGED_INIT)?.type == 'file' && !!fs.access(MANAGED_INIT, 'x');
	let enabled = rc_enabled(/^S[0-9]+easywrt-cake-autorate$/);
	let running = has_init ? init_running(MANAGED_INIT) : false;
	for (let inst in instances) {
		let state_path = MANAGED_RUN_DIR + '/' + inst.instance + '.state';
		let st = fs.lstat(state_path)?.type == 'file' ? fs.readfile(state_path, 64) : null;
		let state = st != null ? trim(st) : null;
		inst.running = running && state == 'running';
	}
	return { installed: has_init || length(instances) > 0, enabled, running, instances };
}

export function autorate_state() {
	let ext = external_state();
	let ours = managed_state();
	let instances = [];
	for (let inst in ext.instances) push(instances, inst);
	for (let inst in ours.instances) push(instances, inst);
	return {
		installed: ext.installed || ours.installed,
		enabled: ext.enabled || ours.enabled,
		running: ext.running || ours.running,
		instances
	};
};

export function ifb_name(iface) {
	return substr('ifb4' + iface, 0, 15);
};

export function autorate_for_iface(ar, iface, obs_ifb) {
	if (!ar || !length(ar.instances) || !valid_iface(iface)) return null;
	let want_ifb = ifb_name(iface);
	let obs = (obs_ifb && valid_iface(obs_ifb)) ? substr(obs_ifb, 0, 15) : null;
	let fallback = null;
	for (let inst in ar.instances) {
		let dl = type(inst.dl_if) == 'string' ? inst.dl_if : null;
		if (inst.ul_if == iface || dl == iface || dl == want_ifb ||
		    (dl && substr(dl, 0, 15) == want_ifb) ||
		    (obs && dl && substr(dl, 0, 15) == obs)) {
			if (inst.running) return inst;
			if (!fallback) fallback = inst;
		}
	}
	return fallback;
};

export function external_instances() {
	return external_state().instances;
};

export function external_running() {
	return external_state().running;
};
