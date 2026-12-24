// cortex.adguard_lifecycle: explicit, ownership-aware AdGuard Home lifecycle.
// Existing services are never adopted silently. Package and service mutations
// use fixed names and paths only; no browser-supplied package, URL or path.
'use strict';

import * as fs from 'fs';
import { detect_adguard, service, set_service, effective_mode, snapshot, verify_snapshot, restore_snapshot, list_snapshots, read_tx, begin_tx, update_tx, finish_tx } from 'cortex.service_ownership';
import * as dns from 'cortex.dns_lifecycle';

const CONFIG = '/etc/adguardhome/adguardhome.yaml';
const DATA_DIR = '/etc/adguardhome';
const INIT = '/etc/init.d/adguardhome';
const BIN = '/usr/bin/AdGuardHome';
const ACCESS_DIR = '/etc/easywrt-protection';
const ACCESS = '/etc/easywrt-protection/access.json';
const ACCOUNT_LOCK = '/etc/easywrt-protection/.account-lock';
const HELPER = '/usr/libexec/easywrt-adguard-account';
const PMC = '/usr/libexec/package-manager-call';
const APK = '/usr/bin/apk';
const OPKG = '/bin/opkg';
const DF = '/bin/df';
const FEED_APK = '/etc/apk/repositories';
const FEED_OPKG = '/etc/opkg/distfeeds.conf';
const OFFLINE = '/etc/easywrt/offline';
const LOCK = '/var/lock/easywrt-adguard.lock';
const LOCK_GRACE = 10;
const SERVICE = 'adguard';
const ACTIONS = [ 'install', 'reinstall', 'import', 'connect', 'disconnect', 'remove', 'purge', 'restore', 'setup' ];
const CHOICES = [ 'managed', 'new', 'reinstall', 'import', 'connect' ];
const SHA_TOOLS = [ [ '/sbin/sha256sum', '' ], [ '/usr/bin/sha256sum', '' ], [ '/bin/sha256sum', '' ], [ '/usr/bin/shasum', '-a 256 ' ] ];
const PACKAGES = [ 'adguardhome', 'ucode-mod-socket', 'python3-light', 'python3-bcrypt', 'coreutils-stat', 'curl' ];
const DEFAULT_CONFIG = 'http:\n  address: 127.0.0.1:3081\nusers:\ndns:\n  port: 3053\n  upstream_dns:\n    - https://dns.quad9.net/dns-query\nfiltering:\n  protection_enabled: true\n  filtering_enabled: true\n  user_rules:\n    - "||ads.doubleclick.net^"\n';
let tmp_seq = 0;

function sh(cmd) {
	let p = fs.popen(cmd, 'r');
	if (!p) return { rc: -1, out: '' };
	let out = p.read('all') ?? '';
	let rc = p.close();
	return { rc: type(rc) == 'int' ? rc : -1, out: out };
}

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function self_pid() {
	let raw = null;
	try { raw = fs.readfile('/proc/self/stat', 4096); } catch (e) {}
	if (raw != null) {
		let p = split(trim(raw), ' ')[0];
		if (match(p, /^[0-9]+$/)) return int(p, 10);
	}
	let r = sh('echo $PPID');
	let out = trim(r.out);
	return match(out, /^[0-9]+$/) ? int(out, 10) : 0;
}

function lock_pid_alive(pid) {
	if (!(pid > 0)) return false;
	if (fs.lstat('/proc')) return !!fs.lstat('/proc/' + pid + '/stat');
	let r = sh('kill -0 ' + int(pid) + ' 2>/dev/null');
	return r.rc == 0;
}

function lock_owner_at(dir) {
	try {
		let st = fs.lstat(dir + '/owner');
		if (!st || st.type != 'file' || st.size > 128) return '';
		return trim(fs.readfile(dir + '/owner', 128) ?? '');
	} catch (e) { return ''; }
}

function lock_owner() {
	return lock_owner_at(LOCK);
}

function lock_owner_stale_at(dir, owner) {
	let st = fs.lstat(dir);
	if (!st) return false;
	if (owner === '') return st.mtime != null && time() - st.mtime > LOCK_GRACE;
	let m = match(owner, /^(adguard:|pid:)?([0-9]+)(:.*)?$/);
	if (!m) return false;
	let pid = int(m[2], 10);
	if (!(pid > 0)) return false;
	return !lock_pid_alive(pid);
}

function lock_stale() {
	return lock_owner_stale_at(LOCK, lock_owner());
}

function lock_with_guard(fn) {
	let f = fs.open(LOCK + '.guard', 'a');
	if (!f) return false;
	if (!f.lock('x')) { f.close(); return false; }
	let r = false;
	try { r = fn(); } catch (e) { r = false; }
	f.close();
	return r;
}

function lock_acquire_raw(token) {
	if (!fs.mkdir(LOCK, 0o700)) return false;
	let f = fs.open(LOCK + '/owner', 'wx', 0o600);
	if (!f) { fs.rmdir(LOCK); return false; }
	let ok = f.write(token) == length(token);
	f.close();
	if (!ok) { fs.unlink(LOCK + '/owner'); fs.rmdir(LOCK); return false; }
	return true;
}

function lock_recover_stale_raw() {
	if (!fs.lstat(LOCK)) return false;
	let owner = lock_owner();
	if (!lock_owner_stale_at(LOCK, owner)) return false;
	let base = LOCK + '.stale.' + self_pid() + '.' + time();
	let aside = base;
	for (let i = 1; i < 10 && fs.lstat(aside); i++) aside = base + '.' + i;
	if (fs.lstat(aside) || !fs.rename(LOCK, aside)) return false;
	let moved = lock_owner_at(aside);
	if (moved != owner || !lock_owner_stale_at(aside, moved)) {
		if (!fs.lstat(LOCK)) fs.rename(aside, LOCK);
		return false;
	}
	if (moved !== '') fs.unlink(aside + '/owner');
	fs.rmdir(aside);
	return true;
}

function lock_recover_stale() {
	return lock_with_guard(() => lock_recover_stale_raw());
}

function lock_acquire() {
	let token = 'adguard:' + self_pid() + ':' + time();
	let ok = lock_with_guard(() => {
		if (lock_acquire_raw(token)) return true;
		return lock_recover_stale_raw() && lock_acquire_raw(token);
	});
	return ok ? token : null;
}

function lock_release(token) {
	if (!token) return false;
	return lock_with_guard(() => {
		if (lock_owner() != token) return false;
		if (!fs.unlink(LOCK + '/owner')) return false;
		return !!fs.rmdir(LOCK);
	});
}

function read_text(path, max) {
	try {
		let st = fs.lstat(path);
		if (!st || st.type != 'file' || st.size > max) return null;
		return fs.readfile(path, max);
	} catch (e) { return null; }
}

function saved_account() {
	let dir = fs.lstat(ACCESS_DIR);
	if (!dir || dir.type != 'directory' || dir.uid != 0 || dir.mode != 0o700) return null;
	let st = fs.lstat(ACCESS);
	if (!st || st.type != 'file' || st.uid != 0 || st.mode != 0o600 || st.nlink != 1 || st.size > 8192) return null;
	let data = null;
	try { data = json(fs.readfile(ACCESS, 8192) ?? ''); } catch (e) { data = null; }
	if (type(data) != 'object' || type(data.user) != 'string' || !data.user ||
	    type(data.password) != 'string' || !data.password) return null;
	return { saved: true, managed: !!data.managed, user: data.user,
		host: type(data.host) == 'string' ? data.host : null,
		port: type(data.port) == 'int' ? data.port : null };
}

function config_listener(text) {
	if (text == null) return null;
	let http = false, found = null, invalid = false;
	for (let line in split(text, '\n')) {
		if (match(line, /^[^ #\t]/)) {
			if (match(line, /^bind_(host|port):/)) invalid = true;
			http = !!match(line, /^http:\s*(#.*)?$/);
			continue;
		}
		if (!http) continue;
		let am = match(line, /^  address:\s*(.*)$/);
		if (!am) {
			if (match(line, /^  address:/)) invalid = true;
			continue;
		}
		let raw = trim(replace(am[1] ?? '', /[ \t]*#.*$/, ''));
		if (length(raw) >= 2 && (substr(raw, 0, 1) == "'" || substr(raw, 0, 1) == '"')) {
			let q = substr(raw, 0, 1);
			if (substr(raw, -1) != q) { invalid = true; continue; }
			raw = substr(raw, 1, length(raw) - 2);
		}
		let a = match(raw, /^([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}):([0-9]+)$/);
		if (!a) { invalid = true; continue; }
		let port = int(a[2], 10);
		if (port < 1 || port > 65535) { invalid = true; continue; }
		if (found) { invalid = true; continue; }
		let publicHost = a[1] == '0.0.0.0';
		found = { host: publicHost ? '127.0.0.1' : a[1], port: port, public: publicHost };
	}
	return invalid ? null : found;
}

function config_users(text) {
	if (text == null) return [];
	let users = [], section = '';
	for (let line in split(text, '\n')) {
		if (match(line, /^[^ #\t]/)) {
			section = match(line, /^([a-zA-Z0-9_]+):/)?.[1] || '';
			continue;
		}
		if (section != 'users') continue;
		let m = match(line, /^  - name:\s*([A-Za-z0-9_.@-]+)\s*$/);
		if (m) push(users, m[1]);
	}
	return users;
}

function config_upstreams(text) {
	if (text == null) return [];
	let out = [], section = '', in_up = false;
	for (let line in split(text, '\n')) {
		if (match(line, /^[^ #\t]/)) {
			section = match(line, /^([a-zA-Z0-9_]+):/)?.[1] || '';
			in_up = false;
			continue;
		}
		if (section != 'dns') continue;
		if (match(line, /^  upstream_dns:/)) { in_up = true; continue; }
		if (match(line, /^  [a-zA-Z0-9_]+:/)) { in_up = false; continue; }
		if (!in_up) continue;
		let m = match(line, /^    -\s*['"]?(https?:\/\/[^'"\s]+)['"]?\s*$/);
		if (m) push(out, m[1]);
	}
	return out;
}

function config_filters(text) {
	if (text == null) return { configured: false, count: 0 };
	let section = '', in_filters = false, count = 0, enabled = null;
	for (let line in split(text, '\n')) {
		if (match(line, /^[^ #\t]/)) {
			section = match(line, /^([a-zA-Z0-9_]+):/)?.[1] || '';
			in_filters = false;
			if (section == 'filters') {
				let rest = trim(replace(line, /^filters:[ \t]*/, ''));
				rest = trim(replace(rest, /#.*$/, ''));
				if (rest && rest != '[]') count++;
				in_filters = true;
			}
			continue;
		}
		if (section == 'filtering') {
			if (match(line, /^  filters:/)) {
				in_filters = true;
				let rest = trim(replace(line, /^  filters:[ \t]*/, ''));
				rest = trim(replace(rest, /#.*$/, ''));
				if (rest && rest != '[]') count++;
				continue;
			}
			if (match(line, /^  [a-zA-Z0-9_]+:/)) {
				in_filters = false;
				let m = match(line, /^  filtering_enabled:\s*(true|false)\s*$/);
				if (m) enabled = m[1] == 'true';
				continue;
			}
			if (in_filters && match(line, /^    -\s*/)) count++;
		} else if (section == 'filters') {
			if (match(line, /^[ \t]*-[ \t]/) || match(line, /^[ \t]*-\s*$/)) count++;
		}
	}
	return { configured: count > 0 || enabled != null, count: count, enabled: enabled };
}

function find_tool(paths) {
	for (let p in paths)
		if (fs.access(p, 'x')) return p;
	return null;
}

function manager() {
	let pmc = fs.access(PMC, 'x') ? PMC : null;
	let apk = find_tool([ APK, '/bin/apk' ]);
	let opkg = find_tool([ OPKG, '/usr/bin/opkg' ]);
	if (!pmc && !apk && !opkg) return null;
	return { pmc: pmc, apk: apk, opkg: opkg };
}

function package_installed() {
	let apk = find_tool([ APK, '/bin/apk' ]);
	if (apk && sh(shq(apk) + ' info -e adguardhome >/dev/null 2>&1').rc == 0) return true;
	let opkg = find_tool([ OPKG, '/usr/bin/opkg' ]);
	if (opkg) {
		let r = sh(shq(opkg) + ' status adguardhome 2>/dev/null');
		if (r.rc == 0 && match(r.out, /Status:.*installed/)) return true;
	}
	return false;
}

function feeds_ready() {
	for (let p in [ FEED_APK, FEED_OPKG ]) {
		let st = fs.lstat(p);
		if (!st || st.type != 'file' || !fs.access(p, 'r')) continue;
		let text = read_text(p, 65536);
		if (text != null && length(trim(text))) return true;
	}
	return false;
}

function free_kb() {
	let df = find_tool([ DF, '/usr/bin/df' ]);
	if (!df) return null;
	let r = sh(shq(df) + ' -Pk / 2>/dev/null');
	if (r.rc != 0) return null;
	let last = null;
	for (let raw in split(r.out, '\n')) {
		let line = trim(replace(raw, /\r$/, ''));
		if (!line || match(line, /^Filesystem\s/)) continue;
		let cols = split(line, /\s+/);
		if (length(cols) >= 4 && match(cols[3], /^[0-9]+$/)) last = +cols[3];
	}
	return last;
}

function service_running() {
	if (!fs.access(INIT, 'x')) return false;
	return sh(shq(INIT) + ' running >/dev/null 2>&1').rc == 0;
}

function service_enabled() {
	let r = sh('ls /etc/rc.d/S*adguardhome >/dev/null 2>&1');
	return r.rc == 0;
}

function init_call(action) {
	if (!fs.access(INIT, 'x')) return { ok: false, error: 'missing' };
	let r = sh(shq(INIT) + ' ' + action + ' 2>&1');
	return { ok: r.rc == 0, error: r.rc == 0 ? null : 'service' };
}

function helper_call(mode, extra) {
	if (index([ 'create', 'remove' ], mode) < 0) return { ok: false, error: 'invalid' };
	if (!fs.access(HELPER, 'x')) return { ok: false, error: 'helper' };
	let cmd = shq(HELPER) + ' ' + mode + (extra ? ' ' + shq(extra) : '') + ' 2>&1';
	let r = sh(cmd);
	return { ok: r.rc == 0 && trim(r.out) == 'ok', error: r.rc == 0 && trim(r.out) == 'ok' ? null : mode };
}

function package_call(action) {
	let mgr = manager();
	if (!mgr) return { ok: false, error: 'no_manager' };
	let cmd;
	if (action == 'install') {
		if (!feeds_ready()) return { ok: false, error: 'feeds' };
		if (fs.lstat(OFFLINE)) return { ok: false, error: 'offline' };
		if (mgr.pmc) cmd = shq(mgr.pmc) + ' install ' + join(' ', PACKAGES) + ' 2>/dev/null';
		else if (mgr.apk) cmd = shq(mgr.apk) + ' add ' + join(' ', PACKAGES) + ' 2>&1';
		else cmd = shq(mgr.opkg) + ' install ' + join(' ', PACKAGES) + ' 2>&1';
	} else if (action == 'remove') {
		if (mgr.pmc) cmd = shq(mgr.pmc) + ' remove adguardhome 2>/dev/null';
		else if (mgr.apk) cmd = shq(mgr.apk) + ' del adguardhome 2>&1';
		else cmd = shq(mgr.opkg) + ' remove adguardhome 2>&1';
	} else return { ok: false, error: 'invalid' };
	let r = sh(cmd);
	if (r.rc != 0) return { ok: false, error: 'package_manager' };
	if (mgr.pmc) {
		let out = trim(r.out);
		if (length(out)) {
			try {
				let doc = json(out);
				if (type(doc) == 'object' && doc.code != null && doc.code != 0)
					return { ok: false, error: 'package_manager' };
			} catch (e) {}
		}
	}
	return { ok: true };
}

function remove_tree(path) {
	let st = fs.lstat(path);
	if (!st) return true;
	if (st.type == 'directory') {
		let names = fs.lsdir(path) ?? [];
		for (let name in names)
			if (!remove_tree(path + '/' + name)) return false;
		return !!fs.rmdir(path);
	}
	return !!fs.unlink(path);
}

function dns_failed(v) {
	if (v === false) return true;
	if (type(v) == 'object' && v) {
		if (v.ok === false || v.error) return true;
		if (type(v.blockers) == 'array' && length(v.blockers)) return true;
	}
	return false;
}

function dns_detect() {
	try { return dns.detect() ?? {}; } catch (e) { return { error: 'unavailable' }; }
}
function dns_plan_enable() {
	try { return dns.plan_enable() ?? {}; } catch (e) { return { ok: false, error: 'unavailable', blockers: [ 'DNS planning is unavailable.' ] }; }
}
function dns_plan_enable_prospective() {
	let plan = dns_plan_enable();
	if (type(plan) != 'object' || !plan || type(plan.blockers) != 'array') return plan;
	let blockers = [];
	for (let b in plan.blockers)
		if (b != 'adguard_inactive' && b != 'adguard_config') push(blockers, b);
	if (length(blockers) == length(plan.blockers)) return plan;
	let out = {};
	for (let k in keys(plan)) out[k] = plan[k];
	out.blockers = blockers;
	out.ok = length(blockers) == 0 && !plan.error;
	out.reason = length(blockers) ? blockers[0] : null;
	return out;
}
function dns_plan_restore(options) {
	try { return dns.plan_restore(options) ?? {}; } catch (e) { return { ok: false, error: 'unavailable', blockers: [ 'DNS restore planning is unavailable.' ] }; }
}
function dns_verify() {
	try { return dns.verify() ?? { ok: false }; } catch (e) { return { ok: false, error: 'unavailable' }; }
}
function dns_verify_resolution() {
	try {
		if (type(dns.verify_resolution) == 'function') return dns.verify_resolution() ?? { ok: false };
		return dns.verify() ?? { ok: false };
	} catch (e) { return { ok: false, error: 'unavailable' }; }
}

function config_dns_port() {
	let text = read_text(CONFIG, 524288);
	if (text == null) return 3053;
	let section = '';
	for (let line in split(text, '\n')) {
		if (match(line, /^[^ #\t]/)) {
			section = match(line, /^([a-zA-Z0-9_]+):/)?.[1] || '';
			continue;
		}
		if (section != 'dns') continue;
		let m = match(line, /^  port:\s*['"]?([0-9]+)['"]?\s*(#.*)?$/);
		if (m) {
			let port = int(m[1], 10);
			if (port >= 1 && port <= 65535) return port;
		}
	}
	return 3053;
}

function dns_points_to_adguard() {
	let info = dns_detect();
	if (type(info) != 'object' || !info) return false;
	let target = config_dns_port();
	let servers = type(info.servers) == 'array' ? info.servers : [];
	for (let s in servers) {
		let m = match('' + s, /^(127\.0\.0\.1|::1|localhost|\[::1\])([#:]([0-9]+))?$/);
		if (m && (m[3] ? int(m[3], 10) : 53) == target) return true;
	}
	return false;
}

function resolution_ok(v) {
	if (dns_failed(v)) {
		if (type(v) == 'object' && v && v.error == null &&
		    v.local_resolution === true && v.lan_resolution === true) return true;
		return false;
	}
	if (type(v) == 'object' && v && (v.local_resolution === false || v.lan_resolution === false)) return false;
	return true;
}

export function detect() {
	let own = detect_adguard();
	let entry = service(SERVICE) || {};
	let raw_mode = effective_mode(SERVICE, own);
	let mode = raw_mode;
	if (mode == 'unknown') mode = own.present ? 'external' : 'none';
	let text = read_text(CONFIG, 524288);
	let listener = config_listener(text) || own.listener;
	let users = config_users(text);
	let upstreams = config_upstreams(text);
	let saved = saved_account();
	let running = service_running();
	let enabled = service_enabled();
	let pkg = package_installed();
	let config = !!fs.lstat(CONFIG);
	let binary = !!fs.access(BIN, 'x');
	let init = !!fs.access(INIT, 'x');
	let installed = pkg || binary || init || !!own.service;
	let setup = !config || !length(users);
	let ready = config && !setup && !!listener && (running || installed);
	let ownership = { mode: mode, origin: entry.origin || null };
	return {
		service: 'adguard',
		ownership: ownership,
		detected: {
			present: !!own.present,
			package: pkg,
			version: null,
			config: config,
			binary: binary,
			init: init,
			service: installed,
			account: saved ? { saved: true, managed: saved.managed, user: saved.user } : null,
			saved_account: !!saved,
			users: users,
			listener: listener,
			upstreams: upstreams,
			filters: config_filters(text)
		},
		setup: setup,
		ready: ready,
		daemon: {
			installed: installed,
			package: pkg,
			init: init,
			binary: binary,
			running: running,
			enabled: enabled
		},
		running: running,
		listener: listener,
		upstream: upstreams,
		filter: config_filters(text),
		account: saved ? { saved: true, managed: saved.managed, user: saved.user } : null,
		installed: installed,
		config: config
	};
};

function ownership_from(detected) {
	return { mode: detected.ownership.mode, origin: detected.ownership.origin };
}

function file_sha256(path) {
	for (let tool in SHA_TOOLS) {
		if (!fs.access(tool[0], 'x')) continue;
		let r = sh(shq(tool[0]) + ' ' + tool[1] + shq(path) + ' 2>/dev/null');
		if (r.rc != 0) continue;
		let token = split(trim(r.out), /\s+/)[0];
		if (token && match(token, /^[0-9a-f]{64}$/)) return token;
	}
	return null;
}

function retained_proof(detected) {
	let entry = service(SERVICE) || {};
	if (entry.origin != 'new' || entry.config_owned !== true) return null;
	if (entry.mode == 'managed' || entry.mode == 'connected') return null;
	let d = detected.detected;
	if (!d.config || d.binary || d.init || d.package || detected.running || d.saved_account) return null;
	let sha = file_sha256(CONFIG);
	if (!sha) return null;
	let snaps = [];
	try { snaps = list_snapshots(SERVICE) ?? []; } catch (e) { snaps = []; }
	let label = 'retained-' + sha;
	for (let snap in snaps)
		if (snap.label == label) return { sha: sha, snapshot: snap.id };
	return null;
}

function has_existing(detected) {
	let d = detected.detected;
	return !!(d.present || d.config || d.binary || d.init || d.package || d.saved_account || d.users.length || detected.running);
}

function valid_action(action) {
	return type(action) == 'string' && index(ACTIONS, action) >= 0;
}

function valid_choice(choice) {
	return choice == null || (type(choice) == 'string' && index(CHOICES, choice) >= 0);
}

function merge(base, extra) {
	let out = {};
	for (let k in keys(base || {})) out[k] = base[k];
	for (let k in keys(extra || {})) out[k] = extra[k];
	return out;
}

function snapshot_has_path(id, path) {
	let snaps = [];
	try { snaps = list_snapshots(SERVICE) ?? []; } catch (e) { snaps = []; }
	for (let s in snaps) {
		if (s.id != id) continue;
		return index(type(s.files) == 'array' ? s.files : [], path) >= 0;
	}
	return null;
}

function snapshot_adguard(label) {
	let paths = [];
	for (let p in [ CONFIG, ACCESS ]) {
		let st = fs.lstat(p);
		if (st && st.type == 'file') push(paths, p);
	}
	if (!length(paths)) return { ok: true, id: null, skipped: true };
	let r = snapshot(SERVICE, label, paths);
	if (!r || r.ok !== true) return { ok: false, error: r?.error || 'snapshot' };
	return r;
}

function should_helper_remove(saved, entry) {
	if (!saved) return false;
	return saved.managed || entry.account_owned === true || entry.origin == 'new';
}

function record_ownership(mode, origin, flags) {
	let current = service(SERVICE) || {};
	let f = type(flags) == 'object' && flags ? flags : {};
	let entry = merge(current, { mode: mode, origin: origin || null });
	for (let key in [ 'account_owned', 'config_owned', 'dns_owned' ])
		if (type(f[key]) == 'bool') entry[key] = f[key];
	let r = set_service(SERVICE, entry);
	return r && r.ok === true;
}

function clear_ownership() {
	return record_ownership('unknown', null, { account_owned: false, config_owned: false, dns_owned: false });
}

function add_install_blockers(base) {
	let blockers = base.blockers;
	if (!manager()) push(blockers, 'No supported package manager was found.');
	else if (!feeds_ready()) push(blockers, 'No trusted package feeds are configured.');
	if (fs.lstat(OFFLINE)) push(blockers, 'This router is marked offline; package installation is unavailable.');
	let free = free_kb();
	if (free != null && free < 4096) push(blockers, 'Not enough free storage to install AdGuard Home safely.');
	if (!fs.access(HELPER, 'x')) push(blockers, 'The AdGuard Home account helper is unavailable.');
}

function add_dns_enable_plan(base, prospective) {
	let plan = prospective === true ? dns_plan_enable_prospective() : dns_plan_enable();
	base.dns_impact = { change: true, plan: plan };
	if (dns_failed(plan)) {
		for (let b in (plan.blockers || [ plan.reason || 'DNS changes are unavailable.' ])) push(base.blockers, b);
	}
}

function review_reinstall(choice, detected, base) {
	let d = detected.detected;
	if (d.config && !d.listener) {
		push(base.blockers, 'The retained AdGuard Home web listener is missing or uses an unsupported format. Fix it in AdGuard Home first.');
		return;
	}
	add_install_blockers(base);
	base.action = 'install';
	base.choice = choice == 'new' ? 'new' : 'managed';
	base.reinstall = true;
	push(base.steps, { action: 'package_install', detail: 'Install the OpenWrt adguardhome package and required local tools.' });
	push(base.steps, { action: 'reuse_config', detail: 'Reuse the retained EasyWRT AdGuard Home settings and history.' });
	push(base.steps, { action: 'create_account', detail: 'Create a new EasyWRT AdGuard Home administrator and save its login privately.' });
	push(base.steps, { action: 'start_service', detail: 'Start AdGuard Home and enable its service.' });
	push(base.steps, { action: 'enable_dns', detail: 'Route DNS through AdGuard Home and verify it.' });
	push(base.warnings, 'Retained AdGuard Home settings and history will be reused.');
	add_dns_enable_plan(base, true);
	base.data_retention = 'retain';
	base.requires_confirm = true;
}

function review_install(choice, options, detected, base) {
	let blockers = base.blockers, warnings = base.warnings, steps = base.steps;
	if (choice == 'reinstall') choice = 'managed';
	let proof = retained_proof(detected);
	if (proof && (choice == null || choice == 'managed' || choice == 'new')) {
		review_reinstall(choice, detected, base);
		return;
	}
	if (has_existing(detected)) {
		if (choice == 'import') return review_import(options, detected, base, 'install');
		if (choice == 'connect') return review_connect(options, detected, base, 'install');
		let entry = service(SERVICE) || {};
		if (entry.origin == 'new' && entry.config_owned === true && entry.mode != 'managed' && entry.mode != 'connected')
			push(blockers, 'Retained AdGuard Home settings changed after removal; EasyWRT will not adopt them automatically. Restore the retained settings or use Import and manage.');
		else
			push(blockers, 'Existing AdGuard Home service or configuration found. Choose Import and manage or Connect only.');
		return;
	}
	if (choice != null && choice != 'managed' && choice != 'new' && choice != 'import' && choice != 'connect')
		push(blockers, 'Unknown installation choice.');
	add_install_blockers(base);
	push(steps, { action: 'package_install', detail: 'Install the OpenWrt adguardhome package and required local tools.' });
	push(steps, { action: 'configure_local', detail: 'Create a local-only admin listener and EasyWRT administrator.' });
	push(steps, { action: 'enable_dns', detail: 'Route DNS through AdGuard Home and verify it.' });
	add_dns_enable_plan(base, true);
	base.data_retention = 'retain';
	base.requires_confirm = true;
}

function review_import(options, detected, base, action) {
	let d = detected.detected;
	if (!d.config && !d.binary && !d.init && !d.present) {
		push(base.blockers, 'No existing AdGuard Home service or configuration found to import.');
	} else {
		push(base.steps, { action: 'snapshot', detail: 'Back up the existing AdGuard Home configuration and saved access.' });
		push(base.steps, { action: 'record_ownership', detail: 'Record that EasyWRT manages this imported service. Service, accounts and DNS stay unchanged.' });
	}
	if (fs.lstat(ACCOUNT_LOCK)) push(base.blockers, 'An EasyWRT account change is in progress. Wait and retry.');
	base.action = action || 'import';
	base.choice = 'import';
	base.dns_impact = { change: false, preserved: true };
	base.data_retention = 'retain';
	base.requires_confirm = true;
}

function review_connect(options, detected, base, action) {
	let d = detected.detected;
	if (!d.config && !d.binary && !d.init && !d.present) {
		push(base.blockers, 'No existing AdGuard Home service or configuration found to connect.');
	}
	if (detected.ownership.mode == 'managed') {
		push(base.blockers, 'This AdGuard Home service is managed by EasyWRT. Use Remove to release ownership instead of connecting.');
	}
	let saved = saved_account();
	let supplied = (type(options?.user) == 'string' && length(options.user)) ||
		(type(options?.password) == 'string' && length(options.password));
	if (supplied) push(base.blockers, 'Signing in with a username and password is not available here. Save the existing account first.');
	if (!saved) push(base.blockers, 'Save an existing AdGuard Home account before connecting.');
	push(base.steps, { action: 'verify_account', detail: 'Use the existing saved account only. Service, configuration and DNS are not changed.' });
	push(base.steps, { action: 'record_ownership', detail: 'Record connected mode without taking ownership of the service.' });
	base.action = action || 'connect';
	base.choice = 'connect';
	base.dns_impact = { change: false, preserved: true };
	base.data_retention = 'retain';
	base.requires_confirm = true;
}

function review_disconnect(options, detected, base) {
	let saved = saved_account();
	let entry = service(SERVICE) || {};
	if (fs.lstat(ACCOUNT_LOCK)) {
		push(base.blockers, 'An EasyWRT account change did not finish. Check the account lock and retry.');
		return;
	}
	if (detected.ownership.mode == 'managed' || entry.dns_owned === true ||
	    (saved && should_helper_remove(saved, entry) && dns_points_to_adguard())) {
		push(base.blockers, 'This AdGuard Home connection is managed by EasyWRT. Use Remove to restore DNS before disconnecting.');
		return;
	}
	if (!saved && detected.ownership.mode != 'managed' && detected.ownership.mode != 'connected') {
		base.can_apply = false;
		base.no_change = true;
		base.reason = 'EasyWRT is not connected to AdGuard Home.';
		return;
	}
	if (saved && should_helper_remove(saved, entry)) {
		if (!fs.access(HELPER, 'x')) push(base.blockers, 'The AdGuard Home account helper is unavailable.');
		push(base.steps, { action: 'remove_account', detail: 'Remove only the EasyWRT-created AdGuard Home administrator and saved login.' });
		if (!detected.running) push(base.warnings, 'AdGuard Home is stopped or missing; the account will be removed from configuration without restarting it.');
	} else if (saved) {
		push(base.steps, { action: 'forget_login', detail: 'Remove only the saved EasyWRT login. The existing AdGuard Home account stays unchanged.' });
	}
	push(base.steps, { action: 'clear_ownership', detail: 'Keep the external service, its settings and DNS unchanged.' });
	base.dns_impact = { change: false, preserved: true };
	base.data_retention = 'retain';
	base.requires_confirm = true;
	base.can_apply = true;
}

function review_remove(options, detected, base, purge) {
	if (detected.ownership.mode != 'managed') {
		push(base.blockers, 'This AdGuard Home service is not owned by EasyWRT. External services are left unchanged.');
		return;
	}
	if (fs.lstat(ACCOUNT_LOCK)) push(base.blockers, 'An EasyWRT account change is in progress. Wait and retry.');
	let fallback = options?.fallback === true;
	let plan = dns_plan_restore(fallback ? { fallback: true } : {});
	base.dns_impact = { change: true, plan: plan };
	if (dns_failed(plan)) {
		let needs_fallback = false;
		for (let b in (plan.blockers || [])) {
			if (b == 'no_prior_dns' || b == 'fallback_required' || b == 'external_changes') needs_fallback = true;
		}
		if (needs_fallback && detected.ownership.origin == 'import' && !fallback) {
			push(base.blockers, 'This imported setup has no known previous DNS configuration. Verify a fallback resolver before removing.');
		} else {
			for (let b in (plan.blockers || [ plan.reason || 'The previous DNS configuration could not be restored safely.' ])) push(base.blockers, b);
		}
	}
	if (detected.ownership.origin == 'import' && plan.known === false) {
		let verified = dns_verify();
		if (dns_failed(verified)) push(base.blockers, 'This imported setup has no known previous DNS configuration. Verify a fallback resolver before removing.');
	}
	if (purge) {
		if (detected.ownership.origin != 'new') {
			push(base.blockers, 'Purge is limited to AdGuard Home installed and configured by EasyWRT. Imported settings and history are preserved.');
		}
		base.data_retention = 'purge_owned';
	} else {
		base.data_retention = 'retain';
	}
	push(base.steps, { action: 'restore_dns', detail: 'Restore the DNS configuration EasyWRT replaced, then verify it.' });
	if (detected.ownership.origin == 'import') {
		push(base.steps, { action: 'remove_account', detail: 'Remove only the EasyWRT-created access and account.' });
		push(base.steps, { action: 'release_ownership', detail: 'Release EasyWRT ownership. The existing service, package, settings and history stay installed.' });
	} else {
		push(base.steps, { action: 'remove_account', detail: 'Remove only the EasyWRT-created account before stopping the service.' });
		push(base.steps, { action: 'stop_service', detail: 'Stop and disable the owned AdGuard Home service.' });
		push(base.steps, { action: 'remove_package', detail: purge ? 'Remove the adguardhome package and EasyWRT-owned data.' : 'Remove the adguardhome package while keeping settings and history.' });
	}
	base.requires_confirm = true;
}

function review_restore(options, detected, base) {
	if (detected.ownership.mode != 'managed') {
		push(base.blockers, 'This AdGuard Home service is not owned by EasyWRT. External services are left unchanged.');
		return;
	}
	if (fs.lstat(ACCOUNT_LOCK)) push(base.blockers, 'An EasyWRT account change is in progress. Wait and retry.');
	let id = options?.snapshot;
	if (type(id) != 'string' || !match(id, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)) {
		push(base.blockers, 'Choose a valid configuration snapshot to restore.');
		return;
	}
	let check = verify_snapshot(SERVICE, id);
	if (!check || check.ok !== true) {
		push(base.blockers, 'The configuration snapshot could not be verified.');
		return;
	}
	push(base.steps, { action: 'restore_snapshot', detail: 'Restore the saved AdGuard Home configuration files.' });
	base.dns_impact = { change: false };
	base.data_retention = 'retain';
	base.requires_confirm = true;
}

function review_setup(options, detected, base) {
	let d = detected.detected;
	if (!d.package && !d.binary && !d.init) {
		push(base.blockers, 'Install AdGuard Home first.');
		return;
	}
	if (detected.ownership.mode != 'managed') {
		push(base.blockers, 'Import the existing AdGuard Home service before changing its setup.');
		return;
	}
	if (fs.lstat(ACCOUNT_LOCK)) push(base.blockers, 'An EasyWRT account change is in progress. Wait and retry.');
	if (!fs.access(HELPER, 'x')) push(base.blockers, 'The AdGuard Home account helper is unavailable.');
	if (d.config && !d.listener) {
		push(base.blockers, 'The AdGuard Home web listener is missing or uses an unsupported format. Fix it in AdGuard Home first.');
		return;
	}
	if (d.listener && d.listener.public) push(base.warnings, 'The web listener is public; setup will bind it to the router local address.');
	if (!d.listener) push(base.steps, { action: 'bootstrap_config', detail: 'Create a local-only configuration with a private administrator and Safe DNS upstream.' });
	push(base.steps, { action: 'start_service', detail: 'Start AdGuard Home and enable its service.' });
	push(base.steps, { action: 'create_account', detail: 'Create the EasyWRT AdGuard Home administrator and save its login privately.' });
	push(base.steps, { action: 'enable_dns', detail: 'Route DNS through AdGuard Home and verify it.' });
	add_dns_enable_plan(base, true);
	base.data_retention = 'retain';
	base.requires_confirm = true;
}

export function review(action, choice, options) {
	options = type(options) == 'object' && options ? options : {};
	let detected = detect();
	let base = {
		ok: true,
		service: 'adguard',
		action: type(action) == 'string' ? action : null,
		choice: choice == null ? null : choice,
		ownership: ownership_from(detected),
		detected: detected.detected,
		steps: [],
		blockers: [],
		warnings: [],
		dns_impact: { change: false },
		data_retention: 'retain',
		can_apply: false,
		reason: null,
		requires_confirm: true
	};
	if (!valid_action(action)) {
		push(base.blockers, 'Unknown action.');
	} else if (!valid_choice(choice)) {
		push(base.blockers, 'Unknown ownership choice.');
	} else if (action == 'install') {
		review_install(choice, options, detected, base);
	} else if (action == 'reinstall') {
		review_install(choice == null ? 'managed' : choice, options, detected, base);
		if (!base.reinstall) {
			push(base.blockers, 'No retained EasyWRT AdGuard Home installation found to reinstall.');
			base.action = 'reinstall';
		}
	} else if (action == 'import') {
		review_import(options, detected, base, 'import');
	} else if (action == 'connect') {
		review_connect(options, detected, base, 'connect');
	} else if (action == 'disconnect') {
		review_disconnect(options, detected, base);
	} else if (action == 'remove') {
		review_remove(options, detected, base, false);
	} else if (action == 'purge') {
		review_remove(options, detected, base, true);
	} else if (action == 'restore') {
		review_restore(options, detected, base);
	} else if (action == 'setup') {
		review_setup(options, detected, base);
	}
	if (length(base.blockers)) {
		base.ok = false;
		base.can_apply = false;
		base.reason = base.blockers[0];
	} else if (base.reason == null) {
		if (base.no_change === true) {
			base.can_apply = false;
		} else if (action == 'import' && detected.ownership.mode == 'managed' && detected.ownership.origin == 'import') {
			base.can_apply = false;
			base.reason = 'This AdGuard Home service is already imported.';
		} else {
			base.can_apply = true;
		}
	}
	return base;
};

function config_localize(text) {
	// Keep the existing port and everything else; only remove public bind exposure.
	let out = [], http = false;
	for (let line in split(text, '\n')) {
		if (match(line, /^[^ #\t]/)) http = !!match(line, /^http:\s*(#.*)?$/);
		if (http) {
			let m = match(line, /^(  address:\s*)(['"])0\.0\.0\.0(:[0-9]+)(['"])(.*)$/);
			if (m && m[2] == m[4]) line = m[1] + m[2] + '127.0.0.1' + m[3] + m[4] + (m[5] || '');
			else {
				m = match(line, /^(  address:\s*)0\.0\.0\.0(:[0-9]+)(.*)$/);
				if (m) line = m[1] + '127.0.0.1' + m[2] + (m[3] || '');
			}
		}
		push(out, line);
	}
	return join('\n', out);
}

function ensure_data_dir() {
	let st = fs.lstat(DATA_DIR);
	if (!st) {
		let parent = fs.lstat(replace(DATA_DIR, /\/[^\/]*$/, ''));
		if (!parent || parent.type != 'directory') return false;
		if (!fs.mkdir(DATA_DIR, 0o700)) return false;
		st = fs.lstat(DATA_DIR);
	}
	if (!st || st.type != 'directory') return false;
	if (!fs.chmod(DATA_DIR, 0o700)) return false;
	let r = sh('chown adguardhome:adguardhome ' + shq(DATA_DIR) + ' >/dev/null 2>&1');
	return r.rc == 0;
}

function write_config(text) {
	if (!ensure_data_dir()) return false;
	let st = fs.lstat(CONFIG);
	if (st && st.type != 'file') return false;
	let tmp = null, f = null;
	for (let i = 0; i < 8; i++) {
		let candidate = CONFIG + '.easywrt.' + self_pid() + '.' + time() + '.' + (tmp_seq++);
		if (fs.lstat(candidate)) continue;
		f = fs.open(candidate, 'wx', 0o600);
		if (f) { tmp = candidate; break; }
	}
	if (!f) return false;
	let ok = f.write(text) == length(text);
	f.close();
	if (!ok || !fs.chmod(tmp, 0o600) || !fs.rename(tmp, CONFIG)) {
		fs.unlink(tmp);
		return false;
	}
	let chown = sh('chown adguardhome:adguardhome ' + shq(CONFIG) + ' >/dev/null 2>&1');
	return chown.rc == 0;
}

function stop_service_wait() {
	let r = init_call('stop');
	if (!r.ok) return r;
	let tries = 0;
	while (service_running() && tries < 12) { sleep(1000); tries++; }
	if (service_running()) return { ok: false, error: 'service' };
	return { ok: true };
}

function ensure_service_running() {
	if (service_running()) return { ok: true };
	let start = init_call('start');
	if (!start.ok) return start;
	let tries = 0;
	while (!service_running() && tries < 12) { sleep(1000); tries++; }
	if (!service_running()) return { ok: false, error: 'service' };
	return { ok: true };
}

function enable_service() {
	let r = init_call('enable');
	if (!r.ok) return r;
	if (!service_enabled()) return { ok: false, error: 'service' };
	return { ok: true };
}

function setup_reinstall() {
	let steps = [];
	let account_changed = false;
	let was_running = service_running();
	if (!ensure_data_dir()) return { ok: false, error: 'config', steps: steps, partial: false, was_running: was_running, snapshot: null, account_changed: false };
	let snap = snapshot_adguard('before-reinstall');
	if (!snap.ok) return { ok: false, error: 'snapshot', steps: steps, partial: false, was_running: was_running, snapshot: null, account_changed: false };
	let text = read_text(CONFIG, 524288);
	if (text == null) return { ok: false, error: 'config', steps: steps, partial: false, snapshot: snap.id, was_running: was_running, account_changed: false };
	let loc = config_localize(text);
	if (loc != text) {
		if (!write_config(loc)) return { ok: false, error: 'config', steps: steps, partial: false, snapshot: snap.id, was_running: was_running, account_changed: false };
		push(steps, { action: 'localize_listener', ok: true });
		if (service_running()) {
			let r = init_call('reload');
			if (!r.ok) r = init_call('restart');
			push(steps, { action: 'reload_service', ok: r.ok });
			if (!r.ok) return { ok: false, error: 'service', steps: steps, partial: false, snapshot: snap.id, was_running: was_running, account_changed: false };
		}
	}
	let acct = saved_account();
	if (acct && acct.managed) {
		push(steps, { action: 'create_account', ok: true, existing: true });
	} else {
		let users = config_users(read_text(CONFIG, 524288));
		if (length(users)) {
			let start = ensure_service_running();
			push(steps, { action: 'start_service', ok: start.ok });
			if (!start.ok) return { ok: false, error: start.error || 'service', steps: steps, partial: false, snapshot: snap.id, was_running: was_running, account_changed: false };
			let created = helper_call('create');
			push(steps, { action: 'create_account', ok: created.ok });
			if (!created.ok) return { ok: false, error: 'create', steps: steps, partial: true, snapshot: snap.id, was_running: was_running, account_changed: false };
			account_changed = true;
		} else {
			if (service_running()) {
				let stopped = stop_service_wait();
				push(steps, { action: 'stop_unconfigured', ok: stopped.ok });
				if (!stopped.ok) return { ok: false, error: 'service', steps: steps, partial: false, snapshot: snap.id, was_running: was_running, account_changed: false };
			}
			let created = helper_call('create', '--bootstrap');
			push(steps, { action: 'create_account', ok: created.ok });
			if (!created.ok) return { ok: false, error: 'create', steps: steps, partial: false, snapshot: snap.id, was_running: was_running, account_changed: false };
			account_changed = true;
			let start = ensure_service_running();
			push(steps, { action: 'start_service', ok: start.ok });
			if (!start.ok) return { ok: false, error: start.error || 'service', steps: steps, partial: true, snapshot: snap.id, was_running: was_running, account_changed: account_changed };
		}
	}
	let enabled = enable_service();
	push(steps, { action: 'enable_service', ok: enabled.ok });
	if (!enabled.ok) return { ok: false, error: 'service', steps: steps, partial: true, snapshot: snap.id, was_running: was_running, account_changed: account_changed };
	return { ok: true, steps: steps, snapshot: snap.id, was_running: was_running, account_changed: account_changed };
}

function setup_internal(fresh) {
	let steps = [];
	let account_changed = false;
	let was_running = service_running();
	if (!ensure_data_dir()) return { ok: false, error: 'config', steps: steps, partial: false, was_running: was_running, account_changed: false };
	let snap = snapshot_adguard(fresh ? 'before-setup' : 'before-setup-change');
	if (!snap.ok) return { ok: false, error: 'snapshot', steps: steps, partial: false, was_running: was_running, account_changed: false };
	let text = read_text(CONFIG, 524288);
	if (text == null) {
		if (!write_config(DEFAULT_CONFIG)) return { ok: false, error: 'config', steps: steps, partial: false, was_running: was_running, account_changed: false };
		push(steps, { action: 'bootstrap_config', ok: true });
	} else {
		let loc = config_localize(text);
		if (loc != text) {
			if (!write_config(loc)) return { ok: false, error: 'config', steps: steps, partial: false, was_running: was_running, account_changed: false };
			push(steps, { action: 'localize_listener', ok: true });
			if (service_running()) {
				let r = init_call('reload');
				if (!r.ok) r = init_call('restart');
				push(steps, { action: 'reload_service', ok: r.ok });
				if (!r.ok) return { ok: false, error: 'service', steps: steps, partial: false, snapshot: snap.id, was_running: was_running, account_changed: false };
			}
		}
	}
	if (fresh) {
		// Never start a new installation without an administrator configured first.
		if (service_running()) {
			let stopped = stop_service_wait();
			push(steps, { action: 'stop_unconfigured', ok: stopped.ok });
			if (!stopped.ok) return { ok: false, error: 'service', steps: steps, partial: false, snapshot: snap.id, was_running: was_running, account_changed: false };
		}
		let acct = saved_account();
		let existing_account = !!(acct && acct.managed);
		if (existing_account) {
			push(steps, { action: 'create_account', ok: true, existing: true });
		} else {
			let created = helper_call('create', '--bootstrap');
			push(steps, { action: 'create_account', ok: created.ok });
			if (!created.ok) return { ok: false, error: 'create', steps: steps, partial: false, snapshot: snap.id, was_running: was_running, account_changed: false };
			account_changed = true;
		}
		let start = ensure_service_running();
		push(steps, { action: 'start_service', ok: start.ok });
		if (!start.ok) return { ok: false, error: start.error || 'service', steps: steps, partial: true, snapshot: snap.id, was_running: was_running, account_changed: account_changed };
		let enabled = enable_service();
		push(steps, { action: 'enable_service', ok: enabled.ok });
		if (!enabled.ok) return { ok: false, error: 'service', steps: steps, partial: true, snapshot: snap.id, was_running: was_running, account_changed: account_changed };
		return { ok: true, steps: steps, snapshot: snap.id, was_running: was_running, account_changed: account_changed };
	}
	let acct = saved_account();
	if (acct && acct.managed) {
		if (!service_running()) {
			let start = ensure_service_running();
			push(steps, { action: 'start_service', ok: start.ok });
			if (!start.ok) return { ok: false, error: start.error || 'service', steps: steps, partial: length(steps) > 1, snapshot: snap.id, was_running: was_running, account_changed: false };
		}
		let enabled = enable_service();
		push(steps, { action: 'enable_service', ok: enabled.ok });
		if (!enabled.ok) return { ok: false, error: 'service', steps: steps, partial: true, snapshot: snap.id, was_running: was_running, account_changed: false };
		push(steps, { action: 'create_account', ok: true, existing: true });
		return { ok: true, steps: steps, snapshot: snap.id, was_running: was_running, account_changed: false };
	}
	let users = config_users(read_text(CONFIG, 524288));
	if (!length(users)) {
		if (service_running()) {
			let stopped = stop_service_wait();
			push(steps, { action: 'stop_unconfigured', ok: stopped.ok });
			if (!stopped.ok) return { ok: false, error: 'service', steps: steps, partial: false, snapshot: snap.id, was_running: was_running, account_changed: false };
		}
		let created = helper_call('create', '--bootstrap');
		push(steps, { action: 'create_account', ok: created.ok });
		if (!created.ok) return { ok: false, error: 'create', steps: steps, partial: false, snapshot: snap.id, was_running: was_running, account_changed: false };
		account_changed = true;
		let start = ensure_service_running();
		push(steps, { action: 'start_service', ok: start.ok });
		if (!start.ok) return { ok: false, error: start.error || 'service', steps: steps, partial: true, snapshot: snap.id, was_running: was_running, account_changed: account_changed };
		let enabled = enable_service();
		push(steps, { action: 'enable_service', ok: enabled.ok });
		if (!enabled.ok) return { ok: false, error: 'service', steps: steps, partial: true, snapshot: snap.id, was_running: was_running, account_changed: account_changed };
		return { ok: true, steps: steps, snapshot: snap.id, was_running: was_running, account_changed: account_changed };
	}
	if (!service_running()) {
		let start = ensure_service_running();
		push(steps, { action: 'start_service', ok: start.ok });
		if (!start.ok) return { ok: false, error: start.error || 'service', steps: steps, partial: length(steps) > 1, snapshot: snap.id, was_running: was_running, account_changed: false };
	}
	let created = helper_call('create');
	push(steps, { action: 'create_account', ok: created.ok });
	if (!created.ok) return { ok: false, error: 'create', steps: steps, partial: true, snapshot: snap.id, was_running: was_running, account_changed: false };
	account_changed = true;
	let enabled = enable_service();
	push(steps, { action: 'enable_service', ok: enabled.ok });
	if (!enabled.ok) return { ok: false, error: 'service', steps: steps, partial: true, snapshot: snap.id, was_running: was_running, account_changed: account_changed };
	return { ok: true, steps: steps, snapshot: snap.id, was_running: was_running, account_changed: account_changed };
}

function enable_dns() {
	let plan = dns_plan_enable();
	if (dns_failed(plan)) return { ok: false, error: 'dns_plan', plan: plan, steps: [] };
	let steps = [];
	let apply = null;
	try { apply = dns.capture_and_apply(); } catch (e) { apply = { ok: false, error: e.message }; }
	let applied_ok = !dns_failed(apply);
	push(steps, { action: 'enable_dns', ok: applied_ok });
	if (!applied_ok) {
		let rollback_failed = type(apply) == 'object' && apply && apply.rolled_back === false;
		return { ok: false, error: 'dns_enable', plan: plan, result: apply, steps: steps,
			rollback_failed: rollback_failed };
	}
	let verified = dns_verify();
	let verify_ok = !dns_failed(verified);
	push(steps, { action: 'verify_dns', ok: verify_ok });
	if (!verify_ok) {
		let rollback = null;
		try { rollback = dns.restore_prior({}); } catch (e) { rollback = { ok: false, error: e.message }; }
		let rollback_failed = dns_failed(rollback);
		push(steps, { action: 'rollback_dns', ok: !rollback_failed });
		return { ok: false, error: 'dns_verify', plan: plan, result: apply, verify: verified, rollback: rollback,
			rollback_failed: rollback_failed, steps: steps };
	}
	let changed = true;
	if (type(apply) == 'object' && apply && type(apply.steps) == 'array' &&
	    index(apply.steps, 'already_managed') >= 0) changed = false;
	return { ok: true, plan: plan, result: apply, verify: verified, steps: steps, changed: changed };
}

function restore_dns(options) {
	let plan = dns_plan_restore(options?.fallback === true ? { fallback: true } : {});
	if (dns_failed(plan)) return { ok: false, error: 'dns_plan', plan: plan };
	let res = null;
	try { res = dns.restore_prior(options?.fallback === true ? { fallback: true } : {}); } catch (e) { res = { ok: false, error: e.message }; }
	if (dns_failed(res)) return { ok: false, error: 'dns_restore', plan: plan, result: res,
		partial: res?.partial === true,
		recovery: type(res?.recovery) == 'array' ? res.recovery : null };
	let verified = dns_verify();
	let verify_ok = resolution_ok(verified);
	if (!verify_ok) return { ok: false, error: 'dns_verify', plan: plan, result: res, verify: verified };
	return { ok: true, plan: plan, result: res, verify: verified };
}

function reload_restored(was_running) {
	if (was_running) {
		if (service_running()) {
			let r = init_call('reload');
			if (!r.ok) r = init_call('restart');
			return r;
		}
		return init_call('start');
	}
	if (service_running()) return init_call('stop');
	return { ok: true };
}

function rollback_setup(snap_id, remove_package, was_running, keep_data, account_changed) {
	let steps = [], ok = true, recovery = null;
	let acct = saved_account();
	if (acct && acct.managed && account_changed === true) {
		let r = helper_call('remove');
		push(steps, { action: 'rollback_account', ok: r.ok });
		if (!r.ok) ok = false;
	}
	if (remove_package) {
		let stop = init_call('stop');
		push(steps, { action: 'rollback_stop', ok: stop.ok });
		if (!stop.ok && service_running()) ok = false;
		let rem = package_call('remove');
		push(steps, { action: 'rollback_package', ok: rem.ok });
		if (!rem.ok) ok = false;
		if (snap_id) {
			let rs = restore_snapshot(SERVICE, snap_id);
			let restored = !!rs && rs.ok === true;
			if (!restored && rs && type(rs.recovery) == 'array') recovery = rs.recovery;
			push(steps, { action: 'rollback_config', ok: restored });
			if (!restored) ok = false;
		} else if (keep_data !== true) {
			let clean = remove_tree(DATA_DIR) && remove_tree(ACCESS_DIR);
			push(steps, { action: 'rollback_config', ok: clean });
			if (!clean) ok = false;
		}
	} else {
		if (snap_id) {
			let rs = restore_snapshot(SERVICE, snap_id);
			let restored = !!rs && rs.ok === true;
			if (!restored && rs && type(rs.recovery) == 'array') recovery = rs.recovery;
			push(steps, { action: 'rollback_config', ok: restored });
			if (!restored) ok = false;
		}
		let state = reload_restored(was_running === true);
		push(steps, { action: 'rollback_service', ok: state.ok });
		if (!state.ok) ok = false;
	}
	return { ok: ok, steps: steps, recovery: recovery };
}

function apply_install(options, review_result) {
	let steps = [], partial = false;
	let begin = begin_tx(SERVICE, { action: 'install', choice: 'managed', started: time() });
	if (!begin || begin.ok !== true) return { ok: false, error: 'transaction', steps: steps, partial: false };
	let reinstall = review_result?.reinstall === true;
	let pkg = package_call('install');
	push(steps, { action: 'package_install', ok: pkg.ok });
	if (!pkg.ok) {
		finish_tx(SERVICE);
		return { ok: false, error: pkg.error || 'package_manager', steps: steps, partial: false };
	}
	partial = true;
	let setup = reinstall ? setup_reinstall() : setup_internal(true);
	for (let s in setup.steps) push(steps, s);
	if (!setup.ok) {
		let rb = rollback_setup(setup.snapshot, true, setup.was_running, reinstall, setup.account_changed);
		for (let s in rb.steps) push(steps, s);
		update_tx(SERVICE, { failed: setup.error, rolled_back: rb.ok });
		if (rb.ok) finish_tx(SERVICE);
		return { ok: false, error: setup.error || 'setup', steps: steps, partial: !rb.ok, recovery: rb.recovery };
	}
	let dns_res = enable_dns();
	for (let s in dns_res.steps) push(steps, s);
	if (!dns_res.ok) {
		if (dns_res.rollback_failed === true) {
			update_tx(SERVICE, { failed: dns_res.error, rolled_back: false });
			return {
				ok: false, error: dns_res.error || 'dns_enable',
				reason: 'DNS verification failed and the previous DNS configuration could not be restored; AdGuard Home was kept for recovery.',
				dns: dns_res, steps: steps, partial: true,
				recovery: type(dns_res.rollback?.recovery) == 'array' ? dns_res.rollback.recovery : null
			};
		}
		let rb = rollback_setup(setup.snapshot, true, setup.was_running, reinstall, setup.account_changed);
		for (let s in rb.steps) push(steps, s);
		update_tx(SERVICE, { failed: dns_res.error, rolled_back: rb.ok });
		if (rb.ok) finish_tx(SERVICE);
		return { ok: false, error: dns_res.error || 'dns_enable', dns: dns_res, steps: steps, partial: !rb.ok, recovery: rb.recovery };
	}
	let owned = record_ownership('managed', 'new', { account_owned: true, config_owned: true, dns_owned: true });
	push(steps, { action: 'record_ownership', ok: owned });
	if (!owned) {
		let dns_rb_ok = true;
		let dns_restored = null;
		if (dns_res.changed) {
			try { dns_restored = dns.restore_prior({}); } catch (e) { dns_restored = { ok: false, error: e.message }; }
			dns_rb_ok = !dns_failed(dns_restored);
			push(steps, { action: 'rollback_dns', ok: dns_rb_ok });
		}
		if (!dns_rb_ok) {
			update_tx(SERVICE, { failed: 'ownership', rolled_back: false });
			return {
				ok: false, error: 'ownership',
				reason: 'Could not record AdGuard Home ownership or restore DNS; the installation was kept for recovery.',
				dns: dns_res, steps: steps, partial: true,
				recovery: type(dns_restored?.recovery) == 'array' ? dns_restored.recovery : null
			};
		}
		let rb = rollback_setup(setup.snapshot, true, setup.was_running, reinstall, setup.account_changed);
		for (let s in rb.steps) push(steps, s);
		update_tx(SERVICE, { failed: 'ownership', rolled_back: rb.ok });
		if (rb.ok) finish_tx(SERVICE);
		return {
			ok: false, error: 'ownership',
			reason: 'Could not record AdGuard Home ownership; the installation was rolled back.',
			dns: dns_res, steps: steps, partial: !rb.ok, recovery: rb.recovery
		};
	}
	update_tx(SERVICE, { stage: 'complete' });
	finish_tx(SERVICE);
	return { ok: true, result: { installed: true, setup: true, snapshot: setup.snapshot, reinstalled: reinstall }, dns: dns_res, steps: steps, partial: false };
}

function apply_import(options) {
	let steps = [];
	let begin = begin_tx(SERVICE, { action: 'import', started: time() });
	if (!begin || begin.ok !== true) return { ok: false, error: 'transaction', steps: steps, partial: false };
	let snap = snapshot_adguard('before-import');
	push(steps, { action: 'snapshot', ok: snap.ok });
	if (!snap.ok) {
		finish_tx(SERVICE);
		return { ok: false, error: 'snapshot', steps: steps, partial: false };
	}
	let owned = record_ownership('managed', 'import', { config_owned: true });
	push(steps, { action: 'record_ownership', ok: owned });
	if (!owned) {
		finish_tx(SERVICE);
		return { ok: false, error: 'ownership', steps: steps, partial: false };
	}
	update_tx(SERVICE, { stage: 'complete', snapshot: snap.id });
	finish_tx(SERVICE);
	return { ok: true, result: { imported: true, snapshot: snap.id }, dns: { change: false }, steps: steps, partial: false };
}

function apply_connect(options) {
	let steps = [];
	let entry = service(SERVICE) || {};
	if (entry.mode == 'managed') {
		return {
			ok: false, error: 'managed',
			reason: 'This AdGuard Home service is managed by EasyWRT. Use Remove to release ownership instead of connecting.',
			steps: steps, partial: false
		};
	}
	if (!saved_account()) {
		return {
			ok: false, error: 'credentials',
			reason: 'Save an existing AdGuard Home account before connecting.',
			steps: steps, partial: false
		};
	}
	let begin = begin_tx(SERVICE, { action: 'connect', started: time() });
	if (!begin || begin.ok !== true) return { ok: false, error: 'transaction', steps: steps, partial: false };
	let owned = record_ownership('connected', 'existing', {});
	push(steps, { action: 'record_ownership', ok: owned });
	if (!owned) {
		finish_tx(SERVICE);
		return { ok: false, error: 'ownership', steps: steps, partial: false };
	}
	update_tx(SERVICE, { stage: 'complete' });
	finish_tx(SERVICE);
	return { ok: true, result: { connected: true, changed: false }, dns: { change: false }, steps: steps, partial: false };
}

function apply_disconnect(options) {
	let steps = [], partial = false, recovery = null;
	let saved = saved_account();
	let entry = service(SERVICE) || {};
	let detected = detect();
	if (entry.mode == 'managed' || entry.dns_owned === true ||
	    (saved && should_helper_remove(saved, entry) && dns_points_to_adguard())) {
		return {
			ok: false, error: 'managed',
			reason: 'This AdGuard Home connection is managed by EasyWRT. Use Remove to restore DNS before disconnecting.',
			steps: steps, partial: false
		};
	}
	let was_running = service_running();
	let snap = snapshot_adguard('before-disconnect');
	if (!snap.ok) return { ok: false, error: 'snapshot', steps: steps, partial: false };
	let changed = false;
	let removed_account = false;
	if (saved && should_helper_remove(saved, entry)) {
		let r = helper_call('remove');
		push(steps, { action: 'remove_account', ok: r.ok });
		if (!r.ok) return { ok: false, error: 'remove_account', steps: steps, partial: false };
		changed = true;
		removed_account = true;
	} else if (saved) {
		let ok = !!fs.unlink(ACCESS);
		push(steps, { action: 'forget_login', ok: ok });
		if (!ok) return { ok: false, error: 'forget_login', steps: steps, partial: false };
		changed = true;
	} else {
		push(steps, { action: 'remove_account', ok: true, noop: true });
	}
	let cleared = clear_ownership();
	push(steps, { action: 'clear_ownership', ok: cleared });
	if (!cleared) {
		let rb_ok = true;
		if (changed && snap.id) {
			let rs = restore_snapshot(SERVICE, snap.id);
			let restored = !!rs && rs.ok === true;
			if (!restored && rs && type(rs.recovery) == 'array') recovery = rs.recovery;
			push(steps, { action: 'rollback_config', ok: restored });
			if (!restored) rb_ok = false;
			if (removed_account) {
				let state = reload_restored(was_running);
				push(steps, { action: 'rollback_service', ok: state.ok });
				if (!state.ok) rb_ok = false;
			}
		}
		return {
			ok: false, error: 'ownership',
			reason: 'Could not clear AdGuard Home ownership; the saved login was kept.',
			steps: steps, partial: !rb_ok, recovery: recovery
		};
	}
	return { ok: true, result: { disconnected: true }, dns: { change: false }, steps: steps, partial: false };
}

function rollback_remove(snap, original_entry, was_running, was_enabled, restore_dns_managed) {
	let steps = [], ok = true, recovery = null;
	if (snap && snap.id) {
		let rs = restore_snapshot(SERVICE, snap.id);
		let restored = !!rs && rs.ok === true;
		if (!restored && rs && type(rs.recovery) == 'array') recovery = rs.recovery;
		push(steps, { action: 'rollback_config', ok: restored });
		if (!restored) ok = false;
	}
	if (was_enabled) init_call('enable');
	let state = reload_restored(was_running === true);
	push(steps, { action: 'rollback_service', ok: state.ok });
	if (!state.ok) ok = false;
	let dns_ok = true;
	if (restore_dns_managed && original_entry.dns_owned === true) {
		let applied = null;
		try { applied = dns.capture_and_apply(); } catch (e) { applied = { ok: false, error: e.message }; }
		dns_ok = !dns_failed(applied);
		push(steps, { action: 'rollback_dns', ok: dns_ok });
		if (!dns_ok) ok = false;
	}
	let entry = {};
	for (let k in keys(original_entry)) entry[k] = original_entry[k];
	if (type(entry.dns_owned) != 'bool') entry.dns_owned = false;
	if (!dns_ok) entry.dns_owned = false;
	let restored = set_service(SERVICE, entry);
	let own_ok = !!restored && restored.ok === true;
	push(steps, { action: 'rollback_ownership', ok: own_ok });
	if (!own_ok) ok = false;
	return { ok: ok, steps: steps, recovery: recovery };
}

function apply_remove(options, purge) {
	let steps = [], partial = false;
	if (purge && options?.confirm_purge !== true)
		return { ok: false, error: 'purge_confirmation_required', steps: steps, partial: false };
	let begin = begin_tx(SERVICE, { action: purge ? 'purge' : 'remove', started: time() });
	if (!begin || begin.ok !== true) return { ok: false, error: 'transaction', steps: steps, partial: false };
	let snap = snapshot_adguard(purge ? 'before-purge' : 'before-remove');
	push(steps, { action: 'snapshot', ok: snap.ok });
	if (!snap.ok) {
		update_tx(SERVICE, { failed: 'snapshot' });
		finish_tx(SERVICE);
		return { ok: false, error: 'snapshot', steps: steps, partial: false };
	}
	let original_entry = service(SERVICE) || {};
	let was_running = service_running();
	let was_enabled = service_enabled();
	let dns_res = restore_dns(options);
	push(steps, { action: 'restore_dns', ok: dns_res.ok });
	if (!dns_res.ok) {
		if (dns_res.partial === true)
			update_tx(SERVICE, { failed: dns_res.error, snapshot: snap.id, rolled_back: false, recovery: dns_res.recovery });
		else
			finish_tx(SERVICE);
		return { ok: false, error: dns_res.error || 'dns_restore', dns: dns_res, steps: steps,
			partial: dns_res.partial === true,
			recovery: type(dns_res.recovery) == 'array' ? dns_res.recovery : null };
	}
	partial = true;
	let entry = original_entry;
	let imported = entry.origin == 'import';
	let saved = saved_account();
	if (!imported) {
		if (fs.access(INIT, 'x')) {
			let stopped = init_call('stop');
			push(steps, { action: 'stop_service', ok: stopped.ok });
			if (!stopped.ok) {
				let rb = rollback_remove(snap, original_entry, was_running, was_enabled, true);
				for (let s in rb.steps) push(steps, s);
				update_tx(SERVICE, { failed: 'stop_service', rolled_back: rb.ok });
				if (rb.ok) finish_tx(SERVICE);
				return { ok: false, error: 'stop_service', dns: dns_res, steps: steps, partial: !rb.ok, recovery: rb.recovery };
			}
			init_call('disable');
		} else {
			push(steps, { action: 'stop_service', ok: true, missing: true });
		}
		let after = dns_verify_resolution();
		let resolved = resolution_ok(after);
		push(steps, { action: 'verify_dns_after_stop', ok: resolved });
		if (!resolved) {
			let restarted = init_call('start');
			push(steps, { action: 'restart_service', ok: restarted.ok });
			if (was_enabled) init_call('enable');
			let recovered = null;
			try { recovered = dns.capture_and_apply(); } catch (e) { recovered = { ok: false, error: e.message }; }
			let recovered_ok = !dns_failed(recovered);
			push(steps, { action: 'recover_dns', ok: recovered_ok });
			if (recovered_ok) {
				let restored = set_service(SERVICE, original_entry);
				push(steps, { action: 'restore_ownership', ok: !!restored && restored.ok === true });
			}
			update_tx(SERVICE, { failed: 'dns_verify_after_stop', rolled_back: recovered_ok });
			if (recovered_ok && restarted.ok) finish_tx(SERVICE);
			return {
				ok: false, error: 'dns_verify',
				reason: 'DNS resolution failed after stopping AdGuard Home; the service was restarted and removal was stopped.',
				dns: dns_res, steps: steps, partial: !restarted.ok || !recovered_ok
			};
		}
	}
	if (saved && should_helper_remove(saved, entry)) {
		let acct = helper_call('remove');
		push(steps, { action: 'remove_account', ok: acct.ok });
		if (!acct.ok) {
			let rb = rollback_remove(snap, original_entry, was_running, was_enabled, true);
			for (let s in rb.steps) push(steps, s);
			update_tx(SERVICE, { failed: 'remove_account', rolled_back: rb.ok });
			if (rb.ok) finish_tx(SERVICE);
			return { ok: false, error: 'remove_account', dns: dns_res, steps: steps, partial: !rb.ok, recovery: rb.recovery };
		}
	} else if (saved) {
		let ok = !!fs.unlink(ACCESS);
		push(steps, { action: 'forget_login', ok: ok });
		if (!ok) {
			let rb = rollback_remove(snap, original_entry, was_running, was_enabled, true);
			for (let s in rb.steps) push(steps, s);
			update_tx(SERVICE, { failed: 'forget_login', rolled_back: rb.ok });
			if (rb.ok) finish_tx(SERVICE);
			return { ok: false, error: 'forget_login', dns: dns_res, steps: steps, partial: !rb.ok, recovery: rb.recovery };
		}
	}
	let retained_config = read_text(CONFIG, 16 * 1024 * 1024);
	if (!imported && !purge && retained_config != null) {
		let sha = file_sha256(CONFIG);
		let rs = sha ? snapshot(SERVICE, 'retained-' + sha, [ CONFIG ]) : null;
		let recorded = !!rs && rs.ok === true;
		push(steps, { action: 'record_retained', ok: recorded });
		if (!recorded) {
			let rb = rollback_remove(snap, original_entry, was_running, was_enabled, true);
			for (let s in rb.steps) push(steps, s);
			update_tx(SERVICE, { failed: 'snapshot', rolled_back: rb.ok });
			if (rb.ok) finish_tx(SERVICE);
			return {
				ok: false, error: 'snapshot',
				reason: 'Could not record retained AdGuard Home settings for safe reinstall; removal was rolled back.',
				dns: dns_res, steps: steps, partial: !rb.ok, recovery: rb.recovery
			};
		}
	}
	let released = { ok: true };
	if (imported) released = clear_ownership();
	else if (!purge) released = record_ownership('unknown', 'new', {
		account_owned: false, config_owned: retained_config != null, dns_owned: false
	});
	if (imported || !purge) {
		push(steps, { action: imported ? 'clear_ownership' : 'retain_ownership', ok: released });
		if (!released) {
			let rb = rollback_remove(snap, original_entry, was_running, was_enabled, true);
			for (let s in rb.steps) push(steps, s);
			update_tx(SERVICE, { failed: 'clear_ownership', rolled_back: rb.ok });
			if (rb.ok) finish_tx(SERVICE);
			return {
				ok: false, error: 'ownership',
				reason: 'Could not release AdGuard Home ownership; removal was rolled back.',
				dns: dns_res, steps: steps, partial: !rb.ok, recovery: rb.recovery
			};
		}
	}
	if (imported) {
		update_tx(SERVICE, { stage: 'complete' });
		finish_tx(SERVICE);
		return { ok: true, result: { removed: true, retained: true, service_preserved: true },
			dns: dns_res, steps: steps, partial: false };
	}
	let pkg = package_call('remove');
	push(steps, { action: 'remove_package', ok: pkg.ok });
	if (!pkg.ok) {
		let rb = rollback_remove(snap, original_entry, was_running, was_enabled, true);
		for (let s in rb.steps) push(steps, s);
		update_tx(SERVICE, { failed: pkg.error || 'package_manager', rolled_back: rb.ok });
		if (rb.ok) finish_tx(SERVICE);
		return { ok: false, error: pkg.error || 'package_manager', dns: dns_res, steps: steps, partial: !rb.ok, recovery: rb.recovery };
	}
	if (purge) {
		let removed = remove_tree(DATA_DIR) && remove_tree(ACCESS_DIR);
		push(steps, { action: 'purge_data', ok: removed });
		if (!removed) {
			update_tx(SERVICE, { failed: 'purge_data' });
			return { ok: false, error: 'purge_data',
				reason: 'AdGuard Home data could not be removed; ownership was kept so purge can be retried.',
				dns: dns_res, steps: steps, partial: true };
		}
		let cleared = clear_ownership();
		push(steps, { action: 'clear_ownership', ok: cleared });
		if (!cleared) {
			update_tx(SERVICE, { failed: 'ownership' });
			return { ok: false, error: 'ownership',
				reason: 'AdGuard Home data was removed but ownership could not be released.',
				dns: dns_res, steps: steps, partial: true };
		}
	} else if (retained_config != null && !fs.lstat(CONFIG)) {
		// Package removal must not discard retained settings or history.
		let restored = write_config(retained_config);
		push(steps, { action: 'retain_config', ok: restored });
		if (!restored) {
			update_tx(SERVICE, { failed: 'retain_config' });
			return { ok: false, error: 'retain_config',
				reason: 'Retained AdGuard Home settings could not be restored.',
				dns: dns_res, steps: steps, partial: true };
		}
	}
	update_tx(SERVICE, { stage: 'complete' });
	finish_tx(SERVICE);
	return { ok: true, result: purge ? { removed: true, purged: true } : { removed: true, retained: true },
		dns: dns_res, steps: steps, partial: false };
}
function apply_setup(options) {
	let steps = [];
	let begin = begin_tx(SERVICE, { action: 'setup', started: time() });
	if (!begin || begin.ok !== true) return { ok: false, error: 'transaction', steps: steps, partial: false };
	let setup = setup_internal(false);
	for (let s in setup.steps) push(steps, s);
	if (!setup.ok) {
		let rb = rollback_setup(setup.snapshot, false, setup.was_running, null, setup.account_changed);
		for (let s in rb.steps) push(steps, s);
		update_tx(SERVICE, { failed: setup.error, rolled_back: rb.ok });
		if (rb.ok) finish_tx(SERVICE);
		return { ok: false, error: setup.error || 'setup', steps: steps, partial: !rb.ok, recovery: rb.recovery };
	}
	let dns_res = enable_dns();
	for (let s in dns_res.steps) push(steps, s);
	if (!dns_res.ok) {
		if (dns_res.rollback_failed === true) {
			update_tx(SERVICE, { failed: dns_res.error, rolled_back: false });
			return {
				ok: false, error: dns_res.error || 'dns_enable',
				reason: 'DNS verification failed and the previous DNS configuration could not be restored; AdGuard Home was kept for recovery.',
				dns: dns_res, steps: steps, partial: true,
				recovery: type(dns_res.rollback?.recovery) == 'array' ? dns_res.rollback.recovery : null
			};
		}
		let rb = rollback_setup(setup.snapshot, false, setup.was_running, null, setup.account_changed);
		for (let s in rb.steps) push(steps, s);
		update_tx(SERVICE, { failed: dns_res.error, rolled_back: rb.ok });
		if (rb.ok) finish_tx(SERVICE);
		return { ok: false, error: dns_res.error || 'dns_enable', dns: dns_res, steps: steps, partial: !rb.ok, recovery: rb.recovery };
	}
	let current = service(SERVICE) || {};
	let owned = record_ownership('managed', current.origin || 'new', {
		account_owned: true, config_owned: true, dns_owned: true
	});
	push(steps, { action: 'record_ownership', ok: owned });
	if (!owned) {
		let dns_rb_ok = true;
		let dns_restored = null;
		if (dns_res.changed) {
			try { dns_restored = dns.restore_prior({}); } catch (e) { dns_restored = { ok: false, error: e.message }; }
			dns_rb_ok = !dns_failed(dns_restored);
			push(steps, { action: 'rollback_dns', ok: dns_rb_ok });
		}
		if (!dns_rb_ok) {
			update_tx(SERVICE, { failed: 'ownership', rolled_back: false });
			return {
				ok: false, error: 'ownership',
				reason: 'Could not record AdGuard Home ownership or restore DNS; the setup was kept for recovery.',
				dns: dns_res, steps: steps, partial: true,
				recovery: type(dns_restored?.recovery) == 'array' ? dns_restored.recovery : null
			};
		}
		let rb = rollback_setup(setup.snapshot, false, setup.was_running, null, setup.account_changed);
		for (let s in rb.steps) push(steps, s);
		update_tx(SERVICE, { failed: 'ownership', rolled_back: rb.ok });
		if (rb.ok) finish_tx(SERVICE);
		return {
			ok: false, error: 'ownership',
			reason: 'Could not record AdGuard Home ownership; setup was rolled back.',
			dns: dns_res, steps: steps, partial: !rb.ok, recovery: rb.recovery
		};
	}
	update_tx(SERVICE, { stage: 'complete' });
	finish_tx(SERVICE);
	return { ok: true, result: { setup: true, snapshot: setup.snapshot }, dns: dns_res, steps: steps, partial: false };
}

function apply_restore(options) {
	let steps = [];
	let recovery = null;
	let id = options?.snapshot;
	let was_running = service_running();
	let old_port = config_dns_port();
	let was_pointing = dns_points_to_adguard();
	let entry = service(SERVICE) || {};
	let target_has_access = snapshot_has_path(id, ACCESS);
	if (target_has_access == null) return { ok: false, error: 'snapshot', steps: steps, partial: false };
	let before = snapshot_adguard('before-restore');
	push(steps, { action: 'snapshot', ok: before.ok });
	if (!before.ok) return { ok: false, error: 'snapshot', steps: steps, partial: false };
	let res = restore_snapshot(SERVICE, id);
	push(steps, { action: 'restore_snapshot', ok: !!res && res.ok === true });
	if (!res || res.ok !== true) {
		return { ok: false, error: res?.error || 'restore', steps: steps,
			partial: res?.partial === true,
			recovery: type(res?.recovery) == 'array' ? res.recovery : null };
	}
	if (was_running) {
		let r = init_call('reload');
		if (!r.ok) r = init_call('restart');
		push(steps, { action: 'reload_service', ok: r.ok });
		if (!r.ok) {
			let rolled = before.id ? restore_snapshot(SERVICE, before.id) : null;
			let restored = !before.id || (!!rolled && rolled.ok === true);
			if (!restored && rolled && type(rolled.recovery) == 'array') recovery = rolled.recovery;
			push(steps, { action: 'rollback_config', ok: restored });
			if (restored) {
				let rr = init_call('reload');
				if (!rr.ok) rr = init_call('restart');
				push(steps, { action: 'rollback_service', ok: rr.ok });
				if (!rr.ok) restored = false;
			}
			return {
				ok: false, error: 'service', partial: !restored, recovery: recovery,
				reason: restored
					? 'AdGuard Home could not reload the restored configuration; the previous configuration was kept.'
					: 'AdGuard Home could not reload the restored configuration or roll it back.',
				steps: steps, dns: { change: false }
			};
		}
	}
	let dns_changed = false;
	let new_port = config_dns_port();
	if (new_port != old_port && was_pointing) {
		if (entry.dns_owned === true) {
			let applied = null;
			try { applied = dns.capture_and_apply(); } catch (e) { applied = { ok: false, error: e.message }; }
			let applied_ok = !dns_failed(applied);
			push(steps, { action: 'update_dns_port', ok: applied_ok });
			if (!applied_ok) {
				let dns_rolled_back = type(applied) == 'object' && applied ? applied.rolled_back : null;
				let dns_recovered = dns_rolled_back !== false;
				let rolled = before.id ? restore_snapshot(SERVICE, before.id) : null;
				let restored = !before.id || (!!rolled && rolled.ok === true);
				if (!restored && rolled && type(rolled.recovery) == 'array') recovery = rolled.recovery;
				push(steps, { action: 'rollback_config', ok: restored });
				if (restored) {
					let rr = reload_restored(was_running);
					push(steps, { action: 'rollback_service', ok: rr.ok });
					if (!rr.ok) restored = false;
				}
				return {
					ok: false, error: 'dns', partial: !restored || !dns_recovered, recovery: recovery,
					reason: restored && dns_recovered
						? 'AdGuard Home DNS forwarding could not be updated for the restored port; the previous configuration was kept.'
						: restored
							? 'AdGuard Home DNS forwarding could not be updated for the restored port; the previous configuration was kept but DNS forwarding could not be restored.'
							: 'AdGuard Home DNS forwarding could not be updated for the restored port or rolled back.',
					steps: steps,
					dns: { change: false, result: applied, rolled_back: dns_rolled_back, recovered: dns_recovered }
				};
			}
			dns_changed = true;
		} else {
			let rolled = before.id ? restore_snapshot(SERVICE, before.id) : null;
			let restored = !before.id || (!!rolled && rolled.ok === true);
			if (!restored && rolled && type(rolled.recovery) == 'array') recovery = rolled.recovery;
			push(steps, { action: 'rollback_config', ok: restored });
			if (restored) {
				let rr = reload_restored(was_running);
				push(steps, { action: 'rollback_service', ok: rr.ok });
				if (!rr.ok) restored = false;
			}
			return {
				ok: false, error: 'dns_port', partial: !restored, recovery: recovery,
				reason: restored
					? 'The snapshot uses a different DNS port than the active DNS forwarding; the previous configuration was kept.'
					: 'The snapshot uses a different DNS port and the previous configuration could not be restored.',
				steps: steps, dns: { change: false }
			};
		}
	}
	if (!target_has_access) {
		let access_present = !!fs.lstat(ACCESS);
		let removed = !access_present || !!fs.unlink(ACCESS);
		push(steps, { action: 'reconcile_access', ok: removed });
		let owned = true;
		if (removed && entry.account_owned === true)
			owned = record_ownership(entry.mode, entry.origin, { account_owned: false });
		if (removed && entry.account_owned === true)
			push(steps, { action: 'reconcile_ownership', ok: owned });
		if (!removed || !owned) {
			let rolled = before.id ? restore_snapshot(SERVICE, before.id) : null;
			let restored = !before.id || (!!rolled && rolled.ok === true);
			if (!restored && rolled && type(rolled.recovery) == 'array') recovery = rolled.recovery;
			push(steps, { action: 'rollback_config', ok: restored });
			if (restored) {
				let rr = reload_restored(was_running);
				push(steps, { action: 'rollback_service', ok: rr.ok });
				if (!rr.ok) restored = false;
			}
			let dns_recovery = null;
			let dns_recovered = true;
			if (dns_changed) {
				try { dns_recovery = dns.capture_and_apply(); } catch (e) { dns_recovery = { ok: false, error: e.message }; }
				dns_recovered = !dns_failed(dns_recovery);
				push(steps, { action: 'rollback_dns', ok: dns_recovered });
			}
			return {
				ok: false, error: !removed ? 'access' : 'ownership',
				partial: !restored || !dns_recovered, recovery: recovery,
				reason: restored && dns_recovered
					? 'Saved access could not be reconciled with the restored configuration; the previous configuration was kept.'
					: restored
						? 'Saved access could not be reconciled with the restored configuration; the previous configuration was kept but DNS forwarding could not be restored.'
						: 'Saved access could not be reconciled with the restored configuration or rolled back.',
				steps: steps,
				dns: dns_changed ? { change: false, result: dns_recovery, restored: dns_recovered } : { change: false }
			};
		}
	}
	return { ok: true, result: { restored: true, snapshot: id }, dns: { change: dns_changed }, steps: steps, partial: false };
}

function fail(action, choice, error, reason, blockers, ownership, steps) {
	return {
		ok: false, error: error, reason: reason || reason || 'Request failed.',
		blockers: blockers || [], ownership: ownership, result: null, dns: null,
		steps: steps || [], partial: false
	};
}

export function apply(action, choice, options) {
	options = type(options) == 'object' && options ? options : {};
	let r = review(action, choice, options);
	if (!r.ok || !r.can_apply) {
		return {
			ok: false,
			error: !r.ok ? 'blocked' : 'no_change',
			reason: r.reason || (r.blockers[0] || 'No change is needed.'),
			blockers: r.blockers,
			ownership: r.ownership,
			result: null,
			dns: r.dns_impact || null,
			steps: r.steps || [],
			partial: false
		};
	}
	if (r.requires_confirm && options.confirm !== true) {
		return fail(action, r.choice, 'confirmation_required', 'Confirm this change before applying.', [], r.ownership, []);
	}
	if (action == 'purge' && options.confirm_purge !== true) {
		return fail(action, r.choice, 'purge_confirmation_required', 'Confirm permanent removal of EasyWRT-owned AdGuard Home data separately.', [], r.ownership, []);
	}
	if (action == 'restore' && (type(options.snapshot) != 'string' || !match(options.snapshot, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)))
		return fail(action, r.choice, 'invalid', 'Invalid snapshot.', [], r.ownership, []);
	let lock_token = lock_acquire();
	if (!lock_token) {
		return fail(action, r.choice, 'busy', 'Another AdGuard Home operation is in progress.', [], r.ownership, []);
	}
	let fresh = review(action, choice, options);
	if (!fresh.ok || !fresh.can_apply) {
		lock_release(lock_token);
		return {
			ok: false,
			error: !fresh.ok ? 'blocked' : 'no_change',
			reason: fresh.reason || (fresh.blockers[0] || 'No change is needed.'),
			blockers: fresh.blockers || [],
			ownership: fresh.ownership,
			result: null,
			dns: fresh.dns_impact || null,
			steps: fresh.steps || [],
			partial: false
		};
	}
	r = fresh;
	let out = null;
	try {
		if (action == 'install' || action == 'reinstall') {
			if (r.choice == 'import') out = apply_import(options);
			else if (r.choice == 'connect') out = apply_connect(options);
			else out = apply_install(options, r);
		} else if (action == 'import') out = apply_import(options);
		else if (action == 'connect') out = apply_connect(options);
		else if (action == 'disconnect') out = apply_disconnect(options);
		else if (action == 'remove') out = apply_remove(options, false);
		else if (action == 'purge') out = apply_remove(options, true);
		else if (action == 'restore') out = apply_restore(options);
		else if (action == 'setup') out = apply_setup(options);
		else out = { ok: false, error: 'invalid', steps: [], partial: false };
	} catch (e) {
		out = { ok: false, error: 'internal', reason: 'Request failed.', steps: [], partial: false };
	}
	lock_release(lock_token);
	let detected = detect();
	let final = {
		ok: out.ok === true,
		error: out.ok === true ? null : (out.error || 'failed'),
		reason: out.ok === true ? null : (out.reason || out.error || 'Request failed.'),
		blockers: out.ok === true ? [] : (out.blockers || []),
		ownership: ownership_from(detected),
		result: out.result || null,
		dns: out.dns || (out.ok === true ? r.dns_impact : null),
		steps: out.steps || [],
		partial: out.partial === true
	};
	if (out.recovery != null) final.recovery = out.recovery;
	return final;
};
