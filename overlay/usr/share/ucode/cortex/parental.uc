// cortex.parental: validated network pause policy, nft batch rendering and
// one-shot reconciliation for EasyWRT parental controls.
//
// Whole-network rules cover both directions. Selected MACs match routed
// requests on their own segment; a person's MACs match on every routed LAN
// network. Return traffic is not inferred from leases.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';
import * as common from 'cortex.common';
import * as adguard from 'cortex.parental_adguard';
import {
	snapshot, restore_snapshot, delete_snapshot, sha256_file, sha256_text,
	begin_tx, finish_tx, read_tx
} from 'cortex.service_ownership';

const CONFIG_PATH = '/etc/config/easywrt_parental';
const PEOPLE_PATH = '/etc/config/easywrt_people';
const NETWORK_CONFIG = '/etc/config/network';
const FIREWALL_CONFIG = '/etc/config/firewall';
const STATE_DIR = '/etc/easywrt-parental';
const STATE_PATH = STATE_DIR + '/state.json';
const RUNTIME_DIR = '/tmp/easywrt-parental';
const RUNTIME_PATH = RUNTIME_DIR + '/state.json';
const REMOVAL_LOCK = RUNTIME_DIR + '/removal.lock';
const BATCH_PATH = RUNTIME_DIR + '/batch.nft';
const INIT = '/etc/init.d/easywrt-parental';
const HELPER_PATH = '/usr/libexec/easywrt-parental';
const CRON_TAG = '# easywrt-parental';
const CRONTAB_PATH = '/etc/crontabs/root';
const CRONTAB_LOCK = '/var/lock/cortex-crontab.lock';
const CRON_INIT = '/etc/init.d/cron';
const CRONTAB_INSTALL = 'crontab -';
const NFT_PATHS = [ '/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft' ];
const UBUS_PATHS = [ '/sbin/ubus', '/usr/bin/ubus', '/bin/ubus' ];
const TABLE = 'easywrt_parental';
const SCHEMA = 1;
const MAX_CONFIG = 65536;
const MAX_PROFILES = 16;
const MAX_WINDOWS = 64;
const MAX_WINDOWS_PER_PROFILE = 8;
const MAX_PAUSE_MINUTES = 1440;
const REFRESH_SECONDS = 180;
const DNS_LEVELS = [ 'standard', 'kids', 'strict' ];
const DNS_STALE_SECONDS = 300;
const DNS_AUTH_RETRY_SECONDS = 900;
const DNS_STATE_PATH = RUNTIME_DIR + '/dns.json';
const DNS_LOCK_PATH = RUNTIME_DIR + '/dns.lock';
const DNS_REMOVAL_MARKER = STATE_DIR + '/dns-removed';
/* present while AdGuard Home may still hold clients created by this add-on */
const DNS_CLIENTS_MARKER = STATE_DIR + '/dns-clients';
const DAYS = [ 'sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat' ];
const DAY_INDEX = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_]{0,31}$/;
const MAC_RE = /^[0-9a-f][02468ace](:[0-9a-f]{2}){5}$/;
const NET_RE = /^[A-Za-z0-9_]{1,15}$/;
const DEV_RE = /^[A-Za-z0-9_.-]{1,15}$/;
let tmp_seq = 0;

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
};

function dirname(path) {
	let d = replace(path, /\/[^\/]*$/, '');
	return d === '' ? '/' : d;
};

function sh(cmd) {
	let p = fs.popen(cmd, 'r');
	if (!p) return { rc: -1, out: '' };
	let out = p.read('all') ?? '';
	let rc = p.close();
	return { rc: type(rc) == 'int' ? rc : -1, out: out };
};

function find_tool(paths) {
	for (let p in paths)
		if (fs.access(p, 'x')) return p;
	return null;
};

function truthy(v) {
	if (v === true) return true;
	if (type(v) != 'string') return false;
	let s = lc(trim(v));
	return s == '1' || s == 'true' || s == 'yes' || s == 'on' || s == 'enabled';
};

function blocker(code, message, extra) {
	let b = { code: code, message: message };
	if (type(extra) == 'object' && extra) for (let k, v in extra) b[k] = v;
	return b;
};

/* -------------------------------------------------------------------------
 * Device identity helpers for anti-lockout and UI hints
 * ---------------------------------------------------------------------- */

export function normalize_mac(raw) {
	if (type(raw) != 'string')
		return null;
	for (let i = 0; i < length(raw); i++) {
		let c = ord(raw, i);
		if (c < 32 || c == 127) return null;
	}
	let s = lc(trim(raw));
	if (!match(s, MAC_RE) || s == '00:00:00:00:00:00')
		return null;
	return s;
};

export function is_private_mac(raw) {
	let m = normalize_mac(raw);
	if (!m) return false;
	return (hex(substr(m, 0, 2)) & 0x02) != 0;
};

export function router_macs(sys_net_dir) {
	let dir = sys_net_dir ?? '/sys/class/net';
	let entries = null;
	try { entries = fs.lsdir(dir); } catch (e) { entries = null; }
	if (!entries) return [];
	let seen = {};
	for (let name in entries) {
		if (name == '.' || name == '..') continue;
		let raw = null;
		try { raw = fs.readfile(`${dir}/${name}/address`, 64); } catch (e) { raw = null; }
		let norm = raw != null ? normalize_mac(replace(raw, /[\r\n]+$/, '')) : null;
		if (norm) seen[norm] = true;
	}
	return sort(keys(seen));
};

function mac_from_hex12(s) {
	if (type(s) != 'string' || !match(s, /^[0-9a-fA-F]{12}$/))
		return null;
	let raw = sprintf('%s:%s:%s:%s:%s:%s',
		substr(s, 0, 2), substr(s, 2, 2), substr(s, 4, 2),
		substr(s, 6, 2), substr(s, 8, 2), substr(s, 10, 2));
	return normalize_mac(raw);
};

export function enrolled_ap_macs(aps_dir, aps_cache_dir) {
	let base = aps_dir ?? '/etc/easywrt-aps';
	let cache = aps_cache_dir ?? '/tmp/easywrt-aps';
	let seen = {};
	let entries = null;
	try { entries = fs.lsdir(base); } catch (e) { entries = null; }
	if (entries) {
		for (let name in entries) {
			if (name == '.' || name == '..') continue;
			let id_mac = mac_from_hex12(name);
			if (!id_mac) continue;
			let sub = base + '/' + name;
			let st = fs.lstat(sub);
			if (!st || st.type != 'directory') continue;
			if (fs.lstat(sub + '/enabled') || fs.lstat(sub + '/proof') || fs.lstat(sub + '/key.pub'))
				seen[id_mac] = true;
		}
	}
	let cache_entries = null;
	try { cache_entries = fs.lsdir(cache); } catch (e) { cache_entries = null; }
	if (cache_entries) {
		for (let fname in cache_entries) {
			if (!match(fname, /^[0-9a-fA-F]{12}\.json$/)) continue;
			let path = cache + '/' + fname;
			let st = fs.lstat(path);
			if (!st || st.type != 'file' || st.size <= 0 || st.size > 262144) continue;
			let doc = null;
			try { doc = json(fs.readfile(path, 262144) ?? ''); } catch (e) { doc = null; }
			if (type(doc) != 'object' || doc == null) continue;
			let candidates = [];
			if (doc.mac) push(candidates, doc.mac);
			if (type(doc.mesh_macs) == 'array')
				for (let mm in doc.mesh_macs) push(candidates, mm);
			if (type(doc.ports) == 'array')
				for (let p in doc.ports) if (p?.mac) push(candidates, p.mac);
			for (let cand in candidates) {
				let norm = normalize_mac(cand);
				if (norm) seen[norm] = true;
			}
		}
	}
	return sort(keys(seen));
};

export function arp_mac_for_ip(caller_ip, arp_path) {
	if (type(caller_ip) != 'string') return null;
	let ip = replace(trim(caller_ip), /^::ffff:/i, '');
	if (!match(ip, /^[0-9.]+$/)) return null;
	let arr = iptoarr(ip);
	if (!arr || length(arr) != 4) return null;
	let norm_ip = arrtoip(arr);
	let raw = null;
	try { raw = fs.readfile(arp_path ?? '/proc/net/arp', 262144); } catch (e) { raw = null; }
	if (raw == null) return null;
	let found = null;
	for (let line in split(raw, '\n')) {
		let cols = split(trim(line), /[ \t]+/);
		if (length(cols) < 4 || cols[0] != norm_ip) continue;
		if (cols[2] == '0x0') continue;
		let m = normalize_mac(cols[3]);
		if (!m) continue;
		if (found && found != m) return null;
		found = m;
	}
	return found;
};

export function check_protected_macs(macs, opts) {
	opts = opts ?? {};
	let list = [];
	for (let raw in (type(macs) == 'array' ? macs : [])) {
		let norm = normalize_mac(raw);
		if (norm) push(list, norm);
	}
	if (!length(list)) return { protected: false };
	let r_macs = {};
	for (let m in router_macs(opts.sys_net_dir)) r_macs[m] = true;
	for (let m in list) {
		if (r_macs[m])
			return { protected: true, kind: 'router', mac: m,
				reason: "Cannot block " + m + " because it is this router's own address." };
	}
	let ap_macs = {};
	for (let m in enrolled_ap_macs(opts.aps_dir, opts.aps_cache_dir)) ap_macs[m] = true;
	for (let m in list) {
		if (ap_macs[m])
			return { protected: true, kind: 'ap', mac: m,
				reason: 'Cannot block ' + m + ' because it belongs to an enrolled access point.' };
	}
	if (opts.caller_ip) {
		let caller_mac = arp_mac_for_ip(opts.caller_ip, opts.arp_path);
		if (caller_mac) {
			for (let m in list) {
				if (m == caller_mac)
					return { protected: true, kind: 'caller', mac: m,
						reason: 'Cannot block ' + m + ' because it is the device you are using.' };
			}
		}
	}
	return { protected: false };
};

export function lockout_blockers(config, opts) {
	let out = [];
	for (let p in (config?.profiles ?? [])) {
		if (p.scope != 'person' && p.scope != 'devices') continue;
		let kept = opts?.saved?.[p.id] ?? [];
		let r = check_protected_macs(filter(p.macs ?? [], (m) => index(kept, m) < 0), opts ?? {});
		if (r.protected)
			push(out, blocker('protected_device', r.reason,
				{ mac: r.mac, kind: r.kind, profile: p.id }));
	}
	return out;
};

function ensure_dir(path, mode) {
	let cur = '', parts = split(path, '/');
	for (let part in parts) {
		if (!length(part)) continue;
		cur += '/' + part;
		let st = fs.stat(cur);
		if (st) {
			if (st.type != 'directory') return false;
			continue;
		}
		if (!fs.mkdir(cur, mode)) {
			st = fs.stat(cur);
			if (!st || st.type != 'directory') return false;
			continue;
		}
		fs.chmod(cur, mode);
	}
	return true;
};

function private_dir(path) {
	let st = fs.lstat(path);
	if (!st || st.type != 'directory' || (st.mode & 0o077)) return false;
	let parent = fs.lstat(dirname(path));
	return !!(parent && parent.type == 'directory' && parent.uid == st.uid);
};

function private_file_stat(path, max) {
	let st = fs.lstat(path);
	if (!st || st.type != 'file' || st.nlink != 1 || (st.mode & 0o077) || st.size > max) return null;
	let parent = fs.lstat(dirname(path));
	if (!parent || parent.type != 'directory' || parent.uid != st.uid) return null;
	return st;
};

function read_regular(path, max) {
	let st = fs.lstat(path);
	if (!st || st.type != 'file' || st.nlink != 1 || st.size > max) return null;
	try { return fs.readfile(path, max); } catch (e) { return null; }
};

function read_private(path, max) {
	if (!private_file_stat(path, max)) return null;
	try { return fs.readfile(path, max); } catch (e) { return null; }
};

function atomic_write(path, data, mode) {
	let dir = dirname(path);
	if (!ensure_dir(dir, 0o700)) return false;
	for (let attempt = 0; attempt < 8; attempt++) {
		let tmp = path + '.tmp.' + time() + '.' + (tmp_seq++);
		if (fs.lstat(tmp)) continue;
		let f = fs.open(tmp, 'wx', mode);
		if (!f) continue;
		let ok = f.write(data) == length(data);
		if (ok) f.flush();
		f.close();
		if (ok) {
			let written = null;
			try { written = fs.readfile(tmp, length(data) + 1); } catch (e) { written = null; }
			if (written != data) ok = false;
		}
		if (!ok || !fs.chmod(tmp, mode)) { fs.unlink(tmp); return false; }
		let existing = fs.lstat(path);
		if (existing && existing.type != 'file') { fs.unlink(tmp); return false; }
		if (!fs.rename(tmp, path)) { fs.unlink(tmp); return false; }
		return true;
	}
	return false;
};

function ensure_runtime_dir() {
	if (!fs.lstat(RUNTIME_DIR)) {
		if (!fs.mkdir(RUNTIME_DIR, 0o700) || !fs.chmod(RUNTIME_DIR, 0o700)) return false;
	}
	if (!private_dir(RUNTIME_DIR)) return false;
	if (!fs.lstat(REMOVAL_LOCK)) {
		let f = fs.open(REMOVAL_LOCK, 'wx', 0o600);
		if (f) f.close();
	}
	return true;
};

function removal_busy() {
	let st = fs.lstat(REMOVAL_LOCK);
	if (!st) return false;
	let f = null;
	try { f = fs.open(REMOVAL_LOCK, 'r'); } catch (e) { f = null; }
	if (!f) return false;
	let busy = true;
	try { busy = !f.lock('xn'); } catch (e) { busy = true; }
	f.close();
	return busy;
};

/* -------------------------------------------------------------------------
 * Small UCI reader/writer. Only reads existing network/firewall config and
 * the add-on's own config; writes only the add-on's canonical config.
 * ---------------------------------------------------------------------- */

function uci_tokens(line) {
	let tokens = [], i = 0, n = length(line);
	while (i < n) {
		while (i < n && (substr(line, i, 1) == ' ' || substr(line, i, 1) == '\t' || substr(line, i, 1) == '\r')) i++;
		if (i >= n) break;
		let ch = substr(line, i, 1);
		if (ch == '#') break;
		if (ch == "'" || ch == '"') {
			let q = ch, buf = '';
			i++;
			while (i < n && substr(line, i, 1) != q) {
				if (q == '"' && substr(line, i, 1) == '\\' && i + 1 < n) {
					i++;
					buf += substr(line, i, 1);
					i++;
				} else {
					buf += substr(line, i, 1);
					i++;
				}
			}
			if (i < n) i++;
			push(tokens, buf);
		} else {
			let start = i;
			while (i < n && substr(line, i, 1) != ' ' && substr(line, i, 1) != '\t' &&
			       substr(line, i, 1) != '\r' && substr(line, i, 1) != '#') i++;
			push(tokens, substr(line, start, i - start));
		}
	}
	return tokens;
};

export function parse_uci(text) {
	let sections = [], cur = null, anon = 0;
	for (let raw in split(text ?? '', '\n')) {
		let toks = uci_tokens(raw);
		if (!length(toks)) continue;
		if (toks[0] == 'config') {
			let name = length(toks) > 2 ? toks[2] : sprintf('@%s[%d]', toks[1], anon++);
			cur = { type: toks[1], name: name, options: {} };
			push(sections, cur);
		} else if ((toks[0] == 'option' || toks[0] == 'list') && cur && length(toks) >= 2) {
			let key = toks[1], val = length(toks) > 2 ? toks[2] : '';
			if (toks[0] == 'list') {
				if (type(cur.options[key]) != 'array') cur.options[key] = [];
				push(cur.options[key], val);
			} else {
				cur.options[key] = val;
			}
		}
	}
	return sections;
};

function list_of(v) {
	if (type(v) == 'array') return v;
	if (v == null || v == '') return [];
	return [ v ];
};


function valid_name(name) {
	if (type(name) != 'string') return false;
	let n = trim(name);
	if (length(n) < 1 || length(n) > 64) return false;
	for (let i = 0; i < length(n); i++) {
		let c = ord(n, i);
		if (c < 32 || c == 127 || c == 34 || c == 92) return false;
	}
	return true;
};


function uci_quote(v) {
	return '"' + replace(replace('' + v, '\\', '\\\\'), '"', '\\"') + '"';
};


export function window_active(w, now) {
	if (!w || w.enabled === false || now < 1577836800) return false;
	let lt = localtime(now);
	let mins = lt.hour * 60 + lt.min;
	let day = lt.wday % 7;
	let sh = common.parse_time(w.start), eh = common.parse_time(w.end);
	if (!sh || !eh) return false;
	let s = sh[0] * 60 + sh[1], e = eh[0] * 60 + eh[1];
	if (s == e) return false;
	let days = w.days ?? [];
	let has = function(idx) {
		for (let d in days) if (DAY_INDEX[lc(trim('' + d))] == idx) return true;
		return false;
	};
	if (s < e) return has(day) && mins >= s && mins < e;
	let yday = (day + 6) % 7;
	return (has(day) && mins >= s) || (has(yday) && mins < e);
};


/* -------------------------------------------------------------------------
 * Parental data model (schema 2): people, lists, rules and evaluation
 * ---------------------------------------------------------------------- */

const MAX_PEOPLE = 32;
const MAX_LISTS = 64;
const MAX_RULES = 192;
const MAX_ENTRIES = 2000;
const LIST_PRESETS = [ 'social', 'video', 'gaming', 'shopping', 'news', 'adult' ];

function clone_doc(v) {
	return json(sprintf('%J', v));
};

function clean_model_id(raw) {
	return type(raw) == 'string' ? raw : '';
};

function fit_id(prefix, base, suffix) {
	let raw = prefix + base + suffix;
	if (length(raw) <= 32) return raw;
	let keep = 32 - length(prefix);
	return prefix + substr(sha256_text(raw), 0, keep);
};

function unique_id(base, seen) {
	let id = length(base) > 32 ? substr(base, 0, 32) : base;
	let n = 1;
	while (seen[id]) {
		let suffix = '_' + n;
		id = substr(base, 0, 32 - length(suffix)) + suffix;
		n++;
	}
	return id;
};

function read_config_text() {
	return read_regular(CONFIG_PATH, MAX_CONFIG);
};

function read_people_text() {
	return read_regular(PEOPLE_PATH, MAX_CONFIG);
};

function valid_target(target) {
	return type(target) == 'string' && !common.has_linebreak(target) &&
		match(target, /^(person:|rule:)?[A-Za-z0-9_.-]{1,48}$/);
};

function valid_domain(v) {
	if (type(v) != 'string' || length(v) > 253 || index(v, '.') < 0) return false;
	let labels = split(v, '.');
	for (let label in labels)
		if (!match(label, /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/)) return false;
	return true;
};

function fmt_time(hm) {
	return sprintf('%02d:%02d', hm[0], hm[1]);
};

function clean_mac_list(raw) {
	let out = [];
	for (let m in list_of(raw)) {
		let v = type(m) == 'string' ? lc(trim(m)) : '';
		if (length(v)) push(out, v);
	}
	return out;
};

function clean_days(raw) {
	let days = [];
	for (let d in list_of(raw)) {
		let v = lc(trim('' + d));
		if (index(days, v) < 0) push(days, v);
	}
	sort(days, (a, b) => (DAY_INDEX[a] ?? 99) - (DAY_INDEX[b] ?? 99));
	return days;
};

function legacy_to_model(legacy, opts) {
	opts = opts ?? {};
	let out = {
		schema: 2, enabled: legacy?.enabled === true,
		people: [], lists: [], rules: [], pauses: {}, allows: {}, pause_set: {},
		pause_boot: {}, pause_uptime: {},
		legacy_profiles: [], legacy_windows: []
	};
	let ruleIds = {};
	let profiles = legacy?.profiles ?? [];
	let profileKind = {}, personIds = {}, seenMac = {};
	for (let p in profiles) {
		let id = clean_model_id(p.id);
		let scope = p.scope ?? 'network';
		let macs = clean_mac_list(p.macs ?? p.mac);
		if (scope != 'person' && scope != 'devices') { profileKind[id] = 'network'; continue; }
		let shared = false;
		for (let m in macs) if (seenMac[m]) shared = true;
		for (let m in macs) seenMac[m] = true;
		if (shared) { profileKind[id] = 'devices'; continue; }
		let person_id = fit_id('p_', id, '');
		personIds[id] = person_id;
		profileKind[id] = 'person';
		push(out.people, { id: person_id, name: type(p.name) == 'string' ? trim(p.name) : '', macs: macs,
			legacy_profile: id, legacy_network: scope == 'devices' ? (p.network ?? '') : '' });
	}
	let ruleFields = function(kind, scope, p, macs) {
		let who = kind == 'person' ? 'person' : (kind == 'devices' ? 'devices' : 'network');
		return {
			who: who,
			person: kind == 'person' ? (personIds[clean_model_id(p.id)] ?? '') : '',
			macs: kind == 'devices' ? macs : [],
			network: kind == 'network' ? (p.network ?? '') : (kind == 'devices' && scope == 'devices' ? (p.network ?? '') : '')
		};
	};
	for (let p in profiles) {
		let id = clean_model_id(p.id);
		let name = type(p.name) == 'string' ? trim(p.name) : '';
		let scope = p.scope ?? 'network';
		let macs = clean_mac_list(p.macs ?? p.mac);
		push(out.legacy_profiles, { id: id, name: name, network: p.network ?? '', scope: scope, macs: macs,
			dns: p.dns && p.dns != 'off' ? p.dns : '' });
		let kind = profileKind[id];
		if (p.dns && p.dns != 'off') {
			let lid = fit_id('b_legacy_', id, '_' + p.dns);
			push(out.lists, { id: lid, name: 'DNS ' + p.dns, builtin: p.dns, preset: '',
				apps: [], domains: [], legacy_profile: id });
			let rid = unique_id(fit_id('r_', id, '_all'), ruleIds);
			ruleIds[rid] = true;
			let rf = ruleFields(kind, scope, p, macs);
			push(out.rules, { id: rid, name: name, who: rf.who, person: rf.person, macs: rf.macs,
				network: rf.network, what: 'lists', lists: [ lid ],
				always: true, days: [], start: '', end: '', enabled: true, legacy_profile: id });
		}
	}
	for (let w in (legacy?.windows ?? [])) {
		let pid = clean_model_id(w.profile);
		let p = filter(profiles, (x) => x.id == pid)[0] ?? { id: pid, network: '' };
		let scope = p.scope ?? 'network';
		let macs = clean_mac_list(p.macs ?? p.mac);
		let kind = profileKind[pid] ?? 'network';
		let rf = ruleFields(kind, scope, p, macs);
		let rid = unique_id(fit_id('r_', clean_model_id(w.id), ''), ruleIds);
		ruleIds[rid] = true;
		push(out.rules, { id: rid, name: p.name ?? '', who: rf.who, person: rf.person, macs: rf.macs,
			network: rf.network, what: 'internet', lists: [],
			always: false, days: clean_days(w.days), start: w.start ?? '', end: w.end ?? '',
			enabled: w.enabled !== false, legacy_profile: pid });
		push(out.legacy_windows, { id: w.id, profile: pid, days: clean_days(w.days), start: w.start ?? '', end: w.end ?? '',
			enabled: w.enabled !== false });
	}
	/* A profile that is not a person carries pauses and allows on a disabled rule of its own scope. */
	let synth = {};
	for (let p in profiles) {
		let id = clean_model_id(p.id);
		let kind = profileKind[id];
		if (kind == 'person') continue;
		let scope = p.scope ?? 'network';
		let macs = clean_mac_list(p.macs ?? p.mac);
		let rf = ruleFields(kind, scope, p, macs);
		let rid = unique_id(fit_id('r_', id, '_pause'), ruleIds);
		ruleIds[rid] = true;
		synth[id] = rid;
		push(out.rules, { id: rid, name: p.name ?? '', who: rf.who, person: '', macs: rf.macs,
			network: rf.network, what: 'internet', lists: [],
			always: true, days: [], start: '', end: '', enabled: false, legacy_profile: id });
	}
	let now = opts.now ?? 0;
	let pauses = opts.pauses ?? {}, allows = opts.allows ?? {};
	let byPid = {};
	for (let p in profiles) byPid[clean_model_id(p.id)] = p;
	let ruleKeys = function(pid) {
		let keys = [];
		for (let r in out.rules) if (r.legacy_profile == pid) push(keys, 'rule:' + r.id);
		return keys;
	};
	for (let k, v in pauses) {
		if (type(v) != 'int' || v <= now) continue;
		let p = byPid[k];
		if (!p) continue;
		let kind = profileKind[k] ?? 'network';
		let target = kind == 'person' ? 'person:' + personIds[k] : 'rule:' + synth[k];
		if (out.pauses[target] == null || v > out.pauses[target]) out.pauses[target] = v;
		out.pause_set[target] = now;
		let up = clock(true)[0];
		if (type(up) == 'int' && up >= 0) out.pause_uptime[target] = up;
		let braw = read_regular('/proc/sys/kernel/random/boot_id', 128);
		if (type(braw) == 'string') {
			let bv = trim(braw);
			if (length(bv) && !common.has_linebreak(bv)) out.pause_boot[target] = bv;
		}
	}
	for (let k, v in allows) {
		if (type(v) != 'int' || v <= now) continue;
		let p = byPid[k];
		if (!p) continue;
		let kind = profileKind[k] ?? 'network';
		let targets = kind == 'person' ? [ 'person:' + personIds[k] ] : ruleKeys(k);
		for (let t in targets) out.allows[t] = v;
	}
	return out;
};

function list_level(l) {
	if (!l) return '';
	if (index(DNS_LEVELS, l.builtin ?? '') >= 0) return l.builtin;
	if (index(DNS_LEVELS, l.preset ?? '') >= 0) return l.preset;
	return '';
};

function model_to_legacy(model) {
	let profiles = [], byId = {}, windows = [], winSeen = {}, pendingWindows = [];
	let addProfile = function(id, name, network, scope, macs, dns) {
		if (!id || byId[id]) return byId[id];
		let p = { id: id, name: name ?? '', network: network ?? '', scope: scope ?? 'network', macs: macs ?? [], dns: dns ?? '' };
		byId[id] = p; push(profiles, p); return p;
	};
	let peopleById = {}, personPid = {};
	let uniquePid = function(base) {
		if (!byId[base]) return base;
		let n = 2, id = base;
		while (byId[id]) {
			let suffix = '_' + n;
			id = substr(base, 0, 32 - length(suffix)) + suffix;
			n++;
		}
		return id;
	};
	for (let person in (model?.people ?? [])) {
		peopleById[person.id] = person;
		let pid = person.legacy_profile || '';
		if (!pid) {
			let stripped = match(person.id ?? '', /^p_/) ? substr(person.id, 2) : '';
			pid = stripped && !byId[stripped] ? stripped : person.id;
		}
		pid = uniquePid(pid);
		personPid[person.id] = pid;
		addProfile(pid, person.name, person.legacy_network ?? '', person.legacy_network ? 'devices' : 'person',
			person.macs ?? [], '');
	}
	for (let r in (model?.rules ?? [])) {
		let pid = r.legacy_profile ?? '';
		let person = r.who == 'person' ? peopleById[r.person] : null;
		if (person && personPid[person.id]) pid = personPid[person.id];
		if (!pid && r.who == 'network') pid = r.id;
		if (!pid) pid = r.id;
		let p = byId[pid];
		if (!p) {
			let lp = filter(model?.legacy_profiles ?? [], (x) => x.id == pid)[0];
			if (lp) p = addProfile(pid, lp.name, lp.network, lp.scope, lp.macs, lp.dns ?? '');
			else if (r.who == 'person') p = addProfile(pid, r.name, '', 'person', person?.macs ?? [], '');
			else if (r.who == 'devices') p = addProfile(pid, r.name, r.network ?? '', 'devices', r.macs ?? [], '');
			else p = addProfile(pid, r.name, r.network ?? '', 'network', [], '');
		}
		if (r.what == 'lists' && r.enabled !== false) {
			for (let lid in (r.lists ?? [])) {
				let l = filter(model?.lists ?? [], (x) => x.id == lid)[0];
				let lvl = list_level(l);
				if (lvl && index(DNS_LEVELS, p.dns) < index(DNS_LEVELS, lvl)) p.dns = lvl;
			}
		}
		if (!r.always && r.what == 'internet') {
			let wid = match(r.id ?? '', /^r_/) ? substr(r.id, 2) : r.id;
			push(pendingWindows, { wid: wid, profile: pid, days: r.days ?? [], start: r.start ?? '', end: r.end ?? '',
				enabled: r.enabled !== false });
		}
	}
	/* Preserve old IDs/order and no-op profiles when they are not represented by rules. */
	for (let lp in (model?.legacy_profiles ?? [])) {
		if (!byId[lp.id]) addProfile(lp.id, lp.name, lp.network, lp.scope, lp.macs, lp.dns ?? '');
	}
	/* old UI order: legacy profiles first, then any extras in model order */
	let ordered = [];
	let seen = {};
	for (let lp in (model?.legacy_profiles ?? [])) {
		if (byId[lp.id] && !seen[lp.id]) { seen[lp.id] = true; push(ordered, byId[lp.id]); }
	}
	for (let p in profiles) if (!seen[p.id]) { seen[p.id] = true; push(ordered, p); }
	for (let pw in pendingWindows) {
		let wid = pw.wid;
		if (!wid || winSeen[wid] || byId[wid] || wid == 'main') {
			let base = wid || ('w_' + pw.profile), n = 1;
			wid = base + '_' + n;
			while (winSeen[wid] || byId[wid] || wid == 'main') { n++; wid = base + '_' + n; }
		}
		winSeen[wid] = true;
		push(windows, { id: wid, profile: pw.profile, days: pw.days, start: pw.start, end: pw.end, enabled: pw.enabled });
	}
	return { profiles: ordered, windows: windows };
};

function render_legacy_sections(config) {
	let out = [];
	for (let p in config.profiles ?? []) {
		push(out, '');
		push(out, 'config profile ' + uci_quote(p.id));
		push(out, '\toption name ' + uci_quote(p.name));
		if ((p.scope ?? 'network') != 'person')
			push(out, '\toption network ' + uci_quote(p.network));
		push(out, '\toption scope ' + uci_quote(p.scope ?? 'network'));
		if (p.dns) push(out, '\toption dns ' + uci_quote(p.dns));
		for (let mac in p.macs ?? []) push(out, '\tlist mac ' + uci_quote(mac));
	}
	for (let w in config.windows ?? []) {
		push(out, '');
		push(out, 'config window ' + uci_quote(w.id));
		push(out, '\toption profile ' + uci_quote(w.profile));
		for (let d in w.days) push(out, '\tlist day ' + uci_quote(d));
		push(out, '\toption start ' + uci_quote(w.start));
		push(out, '\toption end ' + uci_quote(w.end));
		push(out, "\toption enabled '" + (w.enabled ? '1' : '0') + "'");
	}
	return length(out) ? join('\n', out) + '\n' : '';
};

function render_legacy_v1(config) {
	let out = [ "config policy 'main'", "\toption enabled '" + (config.enabled ? '1' : '0') + "'", "\toption version '1'" ];
	let body = render_legacy_sections(config);
	if (length(body)) push(out, '');
	return join('\n', out) + (length(body) ? '\n' + body : '\n');
};

function render_v2_sections(model, v1Checksum, modelChecksum) {
	let out = [];
	push(out, "config policy 'main'");
	push(out, "\toption enabled '" + (model.enabled ? '1' : '0') + "'");
	push(out, "\toption version '1'");
	push(out, "\toption schema '2'");
	if (v1Checksum != null) push(out, '\toption v1_sha256 ' + uci_quote(v1Checksum));
	if (modelChecksum != null) push(out, '\toption model_sha256 ' + uci_quote(modelChecksum));
	for (let person in (model.people ?? [])) {
		push(out, '');
		push(out, 'config person ' + uci_quote(person.id));
		push(out, '\toption id ' + uci_quote(person.id));
		push(out, '\toption name ' + uci_quote(person.name ?? ''));
		for (let mac in person.macs ?? []) push(out, '\tlist mac ' + uci_quote(mac));
		if (person.legacy_profile) push(out, '\toption legacy_profile ' + uci_quote(person.legacy_profile));
		if (person.legacy_network) push(out, '\toption legacy_network ' + uci_quote(person.legacy_network));
	}
	for (let l in (model.lists ?? [])) {
		push(out, '');
		push(out, 'config list ' + uci_quote(l.id));
		push(out, '\toption id ' + uci_quote(l.id));
		push(out, '\toption name ' + uci_quote(l.name ?? ''));
		if (l.builtin) push(out, '\toption builtin ' + uci_quote(l.builtin));
		if (l.preset) push(out, '\toption preset ' + uci_quote(l.preset));
		for (let a in l.apps ?? []) push(out, '\tlist apps ' + uci_quote(a));
		for (let d in l.domains ?? []) push(out, '\tlist domains ' + uci_quote(d));
		if (l.legacy_profile) push(out, '\toption legacy_profile ' + uci_quote(l.legacy_profile));
	}
	for (let r in (model.rules ?? [])) {
		push(out, '');
		push(out, 'config rule ' + uci_quote(r.id));
		push(out, '\toption id ' + uci_quote(r.id));
		push(out, '\toption name ' + uci_quote(r.name ?? ''));
		push(out, '\toption who ' + uci_quote(r.who ?? 'network'));
		if (r.who == 'person') push(out, '\toption person ' + uci_quote(r.person ?? ''));
		for (let mac in r.macs ?? []) push(out, '\tlist mac ' + uci_quote(mac));
		if (r.who == 'network' || r.who == 'devices') push(out, '\toption network ' + uci_quote(r.network ?? ''));
		push(out, '\toption what ' + uci_quote(r.what ?? 'internet'));
		for (let lid in r.lists ?? []) push(out, '\tlist lists ' + uci_quote(lid));
		push(out, "\toption always '" + (r.always ? '1' : '0') + "'");
		for (let d in r.days ?? []) push(out, '\tlist day ' + uci_quote(d));
		push(out, '\toption start ' + uci_quote(r.start ?? ''));
		push(out, '\toption end ' + uci_quote(r.end ?? ''));
		push(out, "\toption enabled '" + (r.enabled !== false ? '1' : '0') + "'");
		if (r.legacy_profile) push(out, '\toption legacy_profile ' + uci_quote(r.legacy_profile));
	}
	for (let target, until in (model.pauses ?? {})) {
		push(out, '');
		push(out, 'config pause ' + uci_quote('pause_' + substr(sha256_text(target), 0, 16)));
		push(out, '\toption target ' + uci_quote(target));
		push(out, '\toption until ' + uci_quote('' + until));
		push(out, '\toption set ' + uci_quote('' + (model.pause_set?.[target] ?? 0)));
		if (type(model.pause_boot?.[target]) == 'string' && length(model.pause_boot[target])) push(out, '\toption boot ' + uci_quote(model.pause_boot[target]));
		if (type(model.pause_uptime?.[target]) == 'int') push(out, '\toption uptime ' + uci_quote('' + model.pause_uptime[target]));
	}
	for (let target, until in (model.allows ?? {})) {
		push(out, '');
		push(out, 'config allow ' + uci_quote('allow_' + substr(sha256_text(target), 0, 16)));
		push(out, '\toption target ' + uci_quote(target));
		push(out, '\toption until ' + uci_quote('' + until));
	}
	return join('\n', out) + '\n';
};

function render_config_model(model) {
	let out = render_v2_sections(model, null);
	let legacy = render_legacy_sections({ profiles: model.legacy_profiles ?? [], windows: model.legacy_windows ?? [] });
	if (length(legacy)) {
		out = replace(out, /\n+$/, '') + '\n\n# Legacy EasyWRT settings kept for downgrade.\n' + replace(legacy, /\n+$/, '') + '\n';
	}
	return out;
};

function render_people_text(model, v1Text) {
	let v1Checksum = sha256_text(v1Text ?? '');
	let base = render_v2_sections(model, v1Checksum, null);
	return render_v2_sections(model, v1Checksum, sha256_text(base));
};

function v1_from_model(model) {
	let leg = model_to_legacy(model);
	return render_legacy_v1({ enabled: model.enabled === true, profiles: leg.profiles, windows: leg.windows });
};
export function render_config(config) {
	if (type(config) == 'object' && config && config.schema == 2 && type(config.rules) == 'array' && type(config.people) == 'array')
		return render_config_model(config);
	return render_legacy_v1(config ?? {});
};

function valid_rule_who(who) {
	return who == 'network' || who == 'devices' || who == 'person';
};

function valid_rule_what(what) {
	return what == 'internet' || what == 'lists';
};

export function new_id(prefix) {
	let f = fs.open('/dev/urandom', 'r');
	let b = f ? f.read(3) : null;
	if (f) f.close();
	let hex = '';
	if (type(b) == 'array') for (let x in b) hex += sprintf('%02x', x);
	if (length(hex) != 6) hex = substr(sha256('' + time() + '' + rand()), 0, 6);
	return (prefix ?? 'x_') + hex;
};

function clean_profile(p) {
	let rawDns = p?.dns;
	let dns = rawDns == null ? '' : (type(rawDns) == 'string' ? lc(trim(rawDns)) : null);
	if (dns == 'off') dns = '';
	return {
		id: type(p?.id) == 'string' ? p.id : '',
		name: type(p?.name) == 'string' ? trim(p.name) : '',
		network: type(p?.network) == 'string' ? (common.has_linebreak(p.network) ? p.network : trim(p.network)) : '',
		scope: type(p?.scope) == 'string' ? p.scope : 'network',
		macs: list_of(p?.macs ?? p?.mac ?? null),
		dns: dns,
		_options: p?._options
	};
};

function clean_window(w) {
	let days = [];
	for (let d in list_of(w?.days ?? w?.day ?? null)) {
		let v = lc(trim('' + d));
		if (index(days, v) < 0) push(days, v);
	}
	sort(days, (a, b) => (DAY_INDEX[a] ?? 99) - (DAY_INDEX[b] ?? 99));
	let start = w?.start ?? '', end = w?.end ?? '';
	let sh = common.has_linebreak(start) ? null : common.parse_time(start);
	let eh = common.has_linebreak(end) ? null : common.parse_time(end);
	return {
		id: type(w?.id) == 'string' ? w.id : '',
		profile: type(w?.profile) == 'string' ? w.profile : '',
		days: days,
		start: sh ? fmt_time(sh) : ('' + start),
		end: eh ? fmt_time(eh) : ('' + end),
		enabled: w?.enabled == null ? true : truthy(w.enabled),
		_options: w?._options
	};
};

function validate_config_v1(input, networks, offload, enabledOverride, forReconcile, allowLegacyOverlap) {
	let blockers = [];
	let wantEnabled = enabledOverride == null
		? truthy(input?.enabled)
		: (enabledOverride === true || enabledOverride == 1 || enabledOverride == '1');
	let profiles = [], windows = [];
	let seenProfile = {}, seenNetwork = {}, seenWindow = {}, seenMac = {};
	let netMap = {};
	for (let n in (networks ?? [])) netMap[n.name] = n;

	if (type(input) != 'object' || input == null) {
		push(blockers, blocker('invalid_config', 'The parental configuration is not readable.'));
		return { ok: false, blockers: blockers, config: { enabled: wantEnabled, profiles: [], windows: [] } };
	}
	if (type(input.unknown) == 'array' && length(input.unknown)) {
		push(blockers, blocker('unsupported_section', 'The configuration contains an unsupported section.'));
	}
	if (type(input.profiles) != 'array' || type(input.windows) != 'array')
		push(blockers, blocker('invalid_config', 'Expected profiles and schedules.'));
	let rawProfiles = type(input.profiles) == 'array' ? input.profiles : [];
	if (length(rawProfiles) > MAX_PROFILES)
		push(blockers, blocker('too_many_profiles', sprintf('At most %d profiles are allowed.', MAX_PROFILES)));
	for (let i = 0; i < length(rawProfiles) && i < MAX_PROFILES + 1; i++) {
		let p = clean_profile(rawProfiles[i]);
		if (common.has_linebreak(p.id) || !match(p.id, ID_RE)) {
			push(blockers, blocker('profile_id', 'A profile has an invalid ID.'));
			continue;
		}
		if (seenProfile[p.id] || p.id == 'main') {
			push(blockers, blocker('duplicate_profile', 'Two profiles use the same ID.'));
			continue;
		}
		seenProfile[p.id] = true;
		if (!valid_name(p.name)) {
			push(blockers, blocker('profile_name', 'Each profile needs a name of 1 to 64 characters.'));
		}
		let devices = p.scope == 'devices';
		let person = p.scope == 'person';
		if ((!devices && !person && (p.scope != 'network' || length(p.macs))) ||
		    ((devices || person) && !length(p.macs)) || (person && p.network))
			push(blockers, blocker('scope', 'Choose a whole network, devices on one network, or a person\'s devices.'));
		if (p.dns == null || (p.dns != '' && index(DNS_LEVELS, p.dns) < 0))
			push(blockers, blocker('dns_level', 'Choose a DNS filter level of off, standard, kids or strict.'));
		else if (p.dns && !devices && !person)
			push(blockers, blocker('dns_scope', 'DNS filtering is only available for devices on one network or a person\'s devices.'));
		if (!person) {
			let n = netMap[p.network];
			let segment = n?.device || p.network;
			if (common.has_linebreak(p.network) || !match(p.network, NET_RE))
				push(blockers, blocker('network_required', 'Choose a network for each profile.'));
			else if (wantEnabled && !forReconcile && (!n || !n.device || common.has_linebreak(n.device) || !match(n.device, DEV_RE)))
				push(blockers, blocker(n ? 'network_device' : 'unknown_network', 'The selected network has no usable routed interface.'));
			if (!allowLegacyOverlap && seenNetwork[segment] && (!devices || seenNetwork[segment] != 'devices'))
				push(blockers, blocker('duplicate_network', 'A whole-network profile cannot overlap another profile.'));
			seenNetwork[segment] = p.scope;
		}
		let macs = [];
		for (let addr in p.macs) {
			let mac = type(addr) == 'string' ? lc(trim(addr)) : '';
			if ((type(addr) == 'string' && common.has_linebreak(addr)) || !match(mac, MAC_RE) || mac == '00:00:00:00:00:00' || (!allowLegacyOverlap && seenMac[mac])) {
				push(blockers, blocker('device', 'Enter a unique unicast MAC address for each device.'));
				break;
			}
			if (seenMac[mac]) {
				if (index(macs, mac) < 0) push(macs, mac);
				continue;
			}
			seenMac[mac] = true;
			if (length(seenMac) > 64) {
				push(blockers, blocker('too_many_devices', 'At most 64 devices are allowed.'));
				break;
			}
			push(macs, mac);
		}
		if (type(p._options) == 'array') {
			for (let k in p._options)
				if (index([ 'name', 'network', 'scope', 'mac', 'macs', 'dns' ], k) < 0)
					push(blockers, blocker('unsupported_option', sprintf('Unsupported profile option "%s".', k)));
		}
		push(profiles, { id: p.id, name: p.name, network: p.network, scope: p.scope, macs, dns: p.dns ?? '' });
	}

	let rawWindows = type(input.windows) == 'array' ? input.windows : [];
	if (length(rawWindows) > MAX_WINDOWS)
		push(blockers, blocker('too_many_windows', sprintf('At most %d schedules are allowed.', MAX_WINDOWS)));
	let perProfile = {};
	for (let i = 0; i < length(rawWindows) && i < MAX_WINDOWS + 1; i++) {
		let w = clean_window(rawWindows[i]);
		if (!w.id) {
			let base = 'w_' + substr(w.profile || 'window', 0, 24);
			let n = 1, id = base + '_' + n;
			while (seenWindow[id]) { n++; id = base + '_' + n; }
			w.id = id;
		}
		if (common.has_linebreak(w.id) || !match(w.id, ID_RE)) {
			push(blockers, blocker('window_id', 'A schedule has an invalid ID.'));
			continue;
		}
		if (seenWindow[w.id] || seenProfile[w.id] || w.id == 'main') {
			push(blockers, blocker('duplicate_window', 'Two schedules use the same ID.'));
			continue;
		}
		seenWindow[w.id] = true;
		if (!seenProfile[w.profile]) {
			push(blockers, blocker('window_profile', 'Each schedule must belong to an existing profile.'));
		}
		if (!length(w.days)) {
			push(blockers, blocker('window_days', 'Choose at least one day for each schedule.'));
		} else {
			for (let d in w.days)
				if (!(d in DAY_INDEX))
					push(blockers, blocker('window_days', 'A schedule contains an invalid day.'));
		}
		let sh = common.parse_time(w.start), eh = common.parse_time(w.end);
		if (!sh || !eh) {
			push(blockers, blocker('window_time', 'Schedule times must use HH:MM.'));
		} else if (sh[0] * 60 + sh[1] == eh[0] * 60 + eh[1]) {
			push(blockers, blocker('equal_endpoints', 'A schedule start and end cannot be the same time.'));
		}
		perProfile[w.profile] = (perProfile[w.profile] ?? 0) + 1;
		if (perProfile[w.profile] > MAX_WINDOWS_PER_PROFILE)
			push(blockers, blocker('too_many_windows', sprintf('At most %d schedules are allowed per profile.', MAX_WINDOWS_PER_PROFILE)));
		push(windows, { id: w.id, profile: w.profile, days: w.days, start: w.start, end: w.end, enabled: w.enabled });
	}
	if (wantEnabled && !length(profiles))
		push(blockers, blocker('no_profiles', 'Add at least one network profile before turning parental controls on.'));
	if (wantEnabled && offload?.active) {
		let which = offload.software && offload.hardware ? 'software and hardware flow offloading' :
			(offload.software ? 'software flow offloading' : offload.hardware ? 'hardware flow offloading' : 'active or unverified flow offloading');
		push(blockers, blocker('offload',
			'Turn off ' + which + ' in Firewall settings before using parental controls.'));
	}
	let config = { enabled: wantEnabled, profiles: profiles, windows: windows };
	if (!forReconcile) {
		let text = render_config(config);
		if (length(text) > MAX_CONFIG)
			push(blockers, blocker('config_size', 'The configuration is too large.'));
	}
	return { ok: length(blockers) == 0, blockers: blockers, config: config };
};


export function validate_model(input, networks, offload, enabledOverride, forReconcile) {
	let blockers = [], notes = [];
	let wantEnabled = enabledOverride == null ? truthy(input?.enabled) :
		(enabledOverride === true || enabledOverride == 1 || enabledOverride == '1');
	let people = [], lists = [], rules = [], pauses = {}, allows = {}, pause_set = {}, pause_boot = {}, pause_uptime = {};
	let seenPerson = {}, seenList = {}, seenRule = {}, seenMac = {}, seenPause = {}, seenAllow = {};
	let netMap = {};
	for (let n in (networks ?? [])) netMap[n.name] = n;
	if (type(input) != 'object' || input == null) {
		push(blockers, blocker('invalid_config', 'The parental configuration is not readable.'));
		return { ok: false, blockers: blockers, notes: notes, config: { schema: 2, enabled: wantEnabled, people: [], lists: [], rules: [], pauses: {}, allows: {}, pause_set: {}, pause_boot: {}, pause_uptime: {} } };
	}
	if (type(input.unknown) == 'array' && length(input.unknown))
		push(blockers, blocker('unsupported_section', 'The configuration contains an unsupported section.'));
	if (type(input.people) != 'array' || type(input.lists) != 'array' || type(input.rules) != 'array')
		push(blockers, blocker('invalid_config', 'Expected people, lists and rules.'));
	let rawPeople = type(input.people) == 'array' ? input.people : [];
	let rawLists = type(input.lists) == 'array' ? input.lists : [];
	let rawRules = type(input.rules) == 'array' ? input.rules : [];
	if (length(rawPeople) > MAX_PEOPLE) push(blockers, blocker('too_many_people', sprintf('At most %d people are allowed.', MAX_PEOPLE)));
	if (length(rawLists) > MAX_LISTS) push(blockers, blocker('too_many_lists', sprintf('At most %d lists are allowed.', MAX_LISTS)));
	if (length(rawRules) > MAX_RULES) push(blockers, blocker('too_many_rules', sprintf('At most %d rules are allowed.', MAX_RULES)));

	let budget = 0, over = false;
	let charge = function(n) {
		if (over) return true;
		budget += n;
		if (budget > MAX_CONFIG) {
			over = true;
			push(blockers, blocker('config_size', 'The configuration is too large.'));
			return true;
		}
		return false;
	};

	for (let i = 0; i < length(rawPeople) && i < MAX_PEOPLE + 1; i++) {
		if (over) break;
		let p = rawPeople[i] ?? {};
		let id = clean_model_id(p.id);
		let name = type(p.name) == 'string' ? trim(p.name) : '';
		if (common.has_linebreak(id) || !match(id, ID_RE) || seenPerson[id] || seenList[id] || seenRule[id]) {
			push(blockers, blocker('person_id', 'A person has an invalid or duplicate ID.')); continue;
		}
		seenPerson[id] = true;
		if (!valid_name(name)) push(blockers, blocker('person_name', 'Each person needs a name of 1 to 64 characters.'));
		let macs = [];
		for (let addr in list_of(p.macs ?? p.mac)) {
			if (over) break;
			let mac = type(addr) == 'string' ? lc(trim(addr)) : '';
			if ((type(addr) == 'string' && common.has_linebreak(addr)) || !match(mac, MAC_RE) || mac == '00:00:00:00:00:00' || seenMac[mac]) {
				push(blockers, blocker('device', 'Enter a unique unicast MAC address for each device.')); break;
			}
			if (length(macs) >= 64) { push(blockers, blocker('too_many_devices', 'At most 64 devices are allowed per person.')); break; }
			seenMac[mac] = true;
			if (charge(length(mac) + 8)) break;
			push(macs, mac);
		}
		if (length(macs) == 0) push(blockers, blocker('person_devices', 'Each person needs at least one device.'));
		let legacy_profile = type(p.legacy_profile) == 'string' ? p.legacy_profile : '';
		let legacy_network = type(p.legacy_network) == 'string' ? p.legacy_network : '';
		if (legacy_profile && (common.has_linebreak(legacy_profile) || !match(legacy_profile, ID_RE)))
			push(blockers, blocker('legacy_profile', 'A legacy profile reference is invalid.'));
		if (legacy_network && (common.has_linebreak(legacy_network) || !match(legacy_network, NET_RE)))
			push(blockers, blocker('legacy_network', 'A legacy network reference is invalid.'));
		if (p._options) for (let k in p._options)
			if (index([ 'id', 'name', 'mac', 'macs', 'legacy_profile', 'legacy_network' ], k) < 0)
				push(blockers, blocker('unsupported_option', sprintf('Unsupported person option "%s".', k)));
		if (charge(length(id) + length(name) + length(legacy_profile) + length(legacy_network) + 64)) break;
		push(people, { id: id, name: name, macs: macs,
			legacy_profile: legacy_profile, legacy_network: legacy_network });
	}
	for (let i = 0; i < length(rawLists) && i < MAX_LISTS + 1; i++) {
		if (over) break;
		let l = rawLists[i] ?? {};
		let id = clean_model_id(l.id);
		let name = type(l.name) == 'string' ? trim(l.name) : '';
		if (common.has_linebreak(id) || !match(id, ID_RE) || seenList[id] || seenPerson[id] || seenRule[id]) {
			push(blockers, blocker('list_id', 'A list has an invalid or duplicate ID.')); continue;
		}
		seenList[id] = true;
		if (!valid_name(name)) push(blockers, blocker('list_name', 'Each list needs a name of 1 to 64 characters.'));
		let builtin = type(l.builtin) == 'string' ? lc(trim(l.builtin)) : '';
		let preset = type(l.preset) == 'string' ? lc(trim(l.preset)) : '';
		if (builtin && index(DNS_LEVELS, builtin) < 0)
			push(blockers, blocker('list_builtin', 'Choose a valid built-in DNS filter level.'));
		if (preset && index(LIST_PRESETS, preset) < 0)
			push(blockers, blocker('list_preset', 'Choose a valid list preset.'));
		if (builtin && preset) push(blockers, blocker('list_kind', 'A list cannot be both a DNS level and a preset.'));
		if (!builtin && !preset) push(blockers, blocker('list_kind', 'Choose what kind of list this is.'));
		let apps = [], domains = [];
		for (let a in list_of(l.apps ?? l.app)) {
			if (over) break;
			let v = type(a) == 'string' ? lc(trim(a)) : '';
			if (common.has_linebreak(a) || !match(v, /^[a-z0-9][a-z0-9._-]{0,63}$/) || index(apps, v) >= 0) {
				push(blockers, blocker('list_app', 'Enter a valid app name.')); break;
			}
			if (charge(length(v) + 8)) break;
			push(apps, v);
			if (length(apps) + length(domains) > MAX_ENTRIES) { push(blockers, blocker('too_many_entries', sprintf('At most %d entries are allowed per list.', MAX_ENTRIES))); break; }
		}
		for (let d in list_of(l.domains ?? l.domain)) {
			if (over) break;
			let v = type(d) == 'string' ? lc(trim(d)) : '';
			if (common.has_linebreak(d) || !valid_domain(v) || index(domains, v) >= 0) {
				push(blockers, blocker('list_domain', 'Enter a valid domain name.')); break;
			}
			if (charge(length(v) + 8)) break;
			push(domains, v);
			if (length(apps) + length(domains) > MAX_ENTRIES) { push(blockers, blocker('too_many_entries', sprintf('At most %d entries are allowed per list.', MAX_ENTRIES))); break; }
		}
		let legacy_profile = type(l.legacy_profile) == 'string' ? l.legacy_profile : '';
		if (legacy_profile && (common.has_linebreak(legacy_profile) || !match(legacy_profile, ID_RE)))
			push(blockers, blocker('legacy_profile', 'A legacy profile reference is invalid.'));
		if (l._options) for (let k in l._options)
			if (index([ 'id', 'name', 'builtin', 'preset', 'app', 'apps', 'domain', 'domains', 'legacy_profile' ], k) < 0)
				push(blockers, blocker('unsupported_option', sprintf('Unsupported list option "%s".', k)));
		if (charge(length(id) + length(name) + length(builtin) + length(preset) + length(legacy_profile) + 64)) break;
		push(lists, { id: id, name: name, builtin: builtin, preset: preset, apps: apps, domains: domains,
			legacy_profile: legacy_profile });
	}
	let listMap = {};
	for (let l in lists) listMap[l.id] = l;
	for (let i = 0; i < length(rawRules) && i < MAX_RULES + 1; i++) {
		if (over) break;
		let r = rawRules[i] ?? {};
		let id = clean_model_id(r.id);
		let name = type(r.name) == 'string' ? trim(r.name) : '';
		if (common.has_linebreak(id) || !match(id, ID_RE) || seenRule[id] || seenPerson[id] || seenList[id]) {
			push(blockers, blocker('rule_id', 'A rule has an invalid or duplicate ID.')); continue;
		}
		seenRule[id] = true;
		if (length(name) && !valid_name(name)) push(blockers, blocker('rule_name', 'A rule name must be 1 to 64 characters.'));
		let who = type(r.who) == 'string' ? r.who : '';
		let what = type(r.what) == 'string' ? r.what : '';
		if (!valid_rule_who(who)) push(blockers, blocker('rule_who', 'Choose who a rule applies to.'));
		if (!valid_rule_what(what)) push(blockers, blocker('rule_what', 'Choose what a rule blocks.'));
		let person = type(r.person) == 'string' ? r.person : '';
		let macs = [];
		if (who == 'person') {
			if (!seenPerson[person]) push(blockers, blocker('rule_person', 'Choose a person for the rule.'));
		} else if (who == 'devices') {
			for (let addr in list_of(r.macs ?? r.mac)) {
				if (over) break;
				let mac = type(addr) == 'string' ? lc(trim(addr)) : '';
				if ((type(addr) == 'string' && common.has_linebreak(addr)) || !match(mac, MAC_RE) || mac == '00:00:00:00:00:00' || index(macs, mac) >= 0) {
					push(blockers, blocker('device', 'Enter a unique unicast MAC address for each device.')); break;
				}
				if (length(macs) >= 64) { push(blockers, blocker('too_many_devices', 'At most 64 devices are allowed per rule.')); break; }
				if (charge(length(mac) + 8)) break;
				push(macs, mac);
			}
			if (!length(macs)) push(blockers, blocker('rule_devices', 'Choose at least one device for the rule.'));
		}
		let network = type(r.network) == 'string' ? r.network : '';
		if (who == 'network') {
			if (common.has_linebreak(network) || !match(network, NET_RE))
				push(blockers, blocker('network_required', 'Choose a network for each whole-network rule.'));
			else if (wantEnabled && !forReconcile && (!netMap[network] || !netMap[network].device || common.has_linebreak(netMap[network].device) || !match(netMap[network].device, DEV_RE)))
				push(blockers, blocker(netMap[network] ? 'network_device' : 'unknown_network', 'The selected network has no usable routed interface.'));
		} else if (who == 'devices' && network) {
			if (common.has_linebreak(network) || !match(network, NET_RE))
				push(blockers, blocker('network_required', 'Choose a valid network for the rule.'));
			else if (wantEnabled && !forReconcile && (!netMap[network] || !netMap[network].device || common.has_linebreak(netMap[network].device) || !match(netMap[network].device, DEV_RE)))
				push(blockers, blocker(netMap[network] ? 'network_device' : 'unknown_network', 'The selected network has no usable routed interface.'));
		}
		let lids = [];
		if (what == 'lists') {
			for (let lid in list_of(r.lists ?? r.list)) {
				if (over) break;
				if (!listMap[lid]) push(blockers, blocker('rule_lists', 'Choose an existing list for the rule.'));
				else if (index(lids, lid) < 0) {
					if (charge(length(lid) + 8)) break;
					push(lids, lid);
				}
			}
			if (!length(lids)) push(blockers, blocker('rule_lists', 'Choose at least one list for the rule.'));
		}
		if (who == 'network' && what != 'internet')
			push(blockers, blocker('network_what', 'A whole-network rule can only block all internet.'));
		let always = truthy(r.always);
		let days = clean_days(r.days ?? r.day);
		let start = type(r.start) == 'string' ? r.start : '';
		let end = type(r.end) == 'string' ? r.end : '';
		if (!always) {
			if (!length(days)) push(blockers, blocker('rule_days', 'Choose at least one day for each schedule.'));
			else for (let d in days) if (!(d in DAY_INDEX)) push(blockers, blocker('rule_days', 'A schedule contains an invalid day.'));
			let sh = common.has_linebreak(start) ? null : common.parse_time(start);
			let eh = common.has_linebreak(end) ? null : common.parse_time(end);
			if (!sh || !eh) push(blockers, blocker('rule_time', 'Schedule times must use HH:MM.'));
			else if (sh[0] * 60 + sh[1] == eh[0] * 60 + eh[1])
				push(blockers, blocker('equal_endpoints', 'A schedule start and end cannot be the same time.'));
			else { start = fmt_time(sh); end = fmt_time(eh); }
		} else {
			days = []; start = ''; end = '';
		}
		let legacy_profile = type(r.legacy_profile) == 'string' ? r.legacy_profile : '';
		if (legacy_profile && (common.has_linebreak(legacy_profile) || !match(legacy_profile, ID_RE)))
			push(blockers, blocker('legacy_profile', 'A legacy profile reference is invalid.'));
		if (r._options) for (let k in r._options)
			if (index([ 'id', 'name', 'who', 'person', 'mac', 'macs', 'network', 'what', 'list', 'lists', 'always', 'day', 'days', 'start', 'end', 'enabled', 'legacy_profile' ], k) < 0)
				push(blockers, blocker('unsupported_option', sprintf('Unsupported rule option "%s".', k)));
		if (charge(length(id) + length(name) + length(person) + length(network) + length(start) + length(end) + length(legacy_profile) + 80)) break;
		push(rules, { id: id, name: name, who: who, person: person, macs: macs, network: network,
			what: what, lists: lids, always: always, days: days, start: start, end: end,
			enabled: r.enabled == null ? true : truthy(r.enabled), legacy_profile: legacy_profile });
	}
	let parse_until = function(raw, kind, id, seen) {
		let v = raw;
		if (type(raw) == 'object' && raw != null) v = raw.until;
		if (type(v) == 'string' && !common.has_linebreak(v) && match(trim(v), /^[0-9]+$/)) v = int(trim(v), 10);
		if (type(v) != 'int' || v < 0) {
			push(blockers, blocker('invalid_until', 'Until must be a Unix timestamp.'));
			return null;
		}
		if (seen[id]) push(blockers, blocker('duplicate_' + kind, 'Two ' + kind + ' entries use the same target.'));
		seen[id] = true;
		return v;
	};
	for (let target, raw in (input.pauses ?? {})) {
		if (over) break;
		if (!valid_target(target)) { push(blockers, blocker('pause_target', 'A pause has an invalid target.')); continue; }
		if (charge(length(target) + 32)) break;
		let v = parse_until(raw, 'pause', target, seenPause);
		if (v != null) {
			pauses[target] = v;
			let rs = input.pause_set?.[target] ?? 0;
			if (type(rs) == 'string' && match(trim(rs), /^-?[0-9]+$/)) rs = int(trim(rs), 10);
			pause_set[target] = (type(rs) == 'int' && (rs <= 0 || rs < 10000000000)) ? rs : 0;
			let rb = input.pause_boot?.[target];
			if (type(rb) == 'string' && length(trim(rb))) {
				let bv = trim(rb);
				if (common.has_linebreak(bv) || length(bv) > 128)
					push(blockers, blocker('invalid_until', 'Pause metadata is invalid.'));
				else pause_boot[target] = bv;
			} else if (rb != null && rb != '')
				push(blockers, blocker('invalid_until', 'Pause metadata is invalid.'));
			let ru = input.pause_uptime?.[target];
			if (type(ru) == 'string' && match(trim(ru), /^[0-9]+$/)) ru = int(trim(ru), 10);
			if (type(ru) == 'int' && ru >= 0) pause_uptime[target] = ru;
			else if (ru != null && ru != '')
				push(blockers, blocker('invalid_until', 'Pause metadata is invalid.'));
		}
	}
	for (let target, raw in (input.allows ?? {})) {
		if (over) break;
		if (!valid_target(target)) { push(blockers, blocker('allow_target', 'An allow has an invalid target.')); continue; }
		if (charge(length(target) + 32)) break;
		let v = parse_until(raw, 'allow', target, seenAllow);
		if (v != null) allows[target] = v;
	}
	if (wantEnabled && offload?.active) {
		let which = offload.software && offload.hardware ? 'software and hardware flow offloading' :
			(offload.software ? 'software flow offloading' : offload.hardware ? 'hardware flow offloading' : 'active or unverified flow offloading');
		push(blockers, blocker('offload', 'Turn off ' + which + ' in Firewall settings before using parental controls.'));
	}
	let legacy_profiles = [], legacy_windows = [];
	if (type(input.legacy_profiles) == 'array' || type(input.legacy_windows) == 'array') {
		let lv = validate_config_v1({
			enabled: false,
			profiles: type(input.legacy_profiles) == 'array' ? input.legacy_profiles : [],
			windows: type(input.legacy_windows) == 'array' ? input.legacy_windows : []
		}, [], { active: false }, false, true, true);
		if (!lv.ok) {
			for (let b in lv.blockers) push(blockers, b);
		}
		legacy_profiles = lv.config.profiles ?? [];
		legacy_windows = lv.config.windows ?? [];
	}
	let config = { schema: 2, enabled: wantEnabled, people: people, lists: lists, rules: rules, pauses: pauses, allows: allows, pause_set: pause_set,
		pause_boot: pause_boot, pause_uptime: pause_uptime,
		legacy_profiles: legacy_profiles, legacy_windows: legacy_windows };
	if (!over && !forReconcile) {
		let v1Text = v1_from_model(config);
		let peopleText = render_people_text(config, v1Text);
		if (length(v1Text) > MAX_CONFIG || length(peopleText) > MAX_CONFIG)
			push(blockers, blocker('config_size', 'The configuration is too large.'));
	}
	return { ok: length(blockers) == 0, blockers: blockers, notes: notes, config: config };
};

function up_secs() {
	let v = clock(true)[0];
	return type(v) == 'int' ? v : 0;
};

function current_boot_id() {
	let raw = read_regular('/proc/sys/kernel/random/boot_id', 128);
	if (type(raw) != 'string') return '';
	let v = trim(raw);
	return (!common.has_linebreak(v) && length(v) <= 128) ? v : '';
};

function pending_pause_remaining(config, target, now, set) {
	let duration = -set;
	let up = config?.pause_uptime?.[target];
	let boot = type(config?.pause_boot?.[target]) == 'string' ? config.pause_boot[target] : '';
	let elapsed = 0;
	if (type(up) == 'int' && up >= 0) {
		let curBoot = current_boot_id(), curUp = up_secs();
		let sameBoot = boot && curBoot ? boot == curBoot : true;
		if (sameBoot && curUp >= up) elapsed = curUp - up;
		else if (!sameBoot || curUp < up) elapsed = curUp;
	}
	let left = duration - elapsed;
	return left > 0 ? left : 0;
};

function pause_state(config, target, now, pauses) {
	let exp = (pauses ?? config?.pauses)?.[target];
	if (type(exp) != 'int' || exp < 0) return { active: false, expires: 0 };
	let set = config?.pause_set?.[target];
	if (type(set) == 'int' && set < 0 && exp === 0) {
		let left = pending_pause_remaining(config, target, now, set);
		if (left <= 0) return { active: false, expires: 0 };
		return { active: true, expires: now + left };
	}
	if (type(set) == 'int' && set > 0 && exp > 0) {
		let left = exp - set;
		if (left < 0) left = 0;
		if (type(config?.pause_uptime?.[target]) == 'int' && config.pause_uptime[target] >= 0) {
			if (now >= exp) return { active: false, expires: 0 };
			let up = config.pause_uptime[target];
			let boot = type(config?.pause_boot?.[target]) == 'string' ? config.pause_boot[target] : '';
			let curBoot = current_boot_id(), curUp = up_secs();
			let elapsed = 0;
			if (type(curUp) == 'int') {
				let sameBoot = boot && curBoot ? boot == curBoot : true;
				if (sameBoot && curUp >= up) elapsed = curUp - up;
				else if (!sameBoot || curUp < up) elapsed = curUp;
			}
			left = left - elapsed;
			if (left <= 0) return { active: false, expires: 0 };
			return { active: true, expires: now + left };
		}
		let cap = now + left;
		let e = exp < cap ? exp : cap;
		return { active: e > now, expires: e };
	}
	return { active: exp > now, expires: exp };
};

function normalize_pending_pauses(model, now) {
	let changed = false;
	if (model?.schema != 2) return false;
	for (let target, exp in (model.pauses ?? {})) {
		let set = model.pause_set?.[target];
		if (!(type(set) == 'int' && set < 0 && exp === 0)) continue;
		let st = pause_state(model, target, now, model.pauses);
		if (!st.active) {
			delete model.pauses[target];
			delete model.pause_set[target];
			if (model.pause_boot) delete model.pause_boot[target];
			if (model.pause_uptime) delete model.pause_uptime[target];
			changed = true;
		} else if (now >= 1577836800) {
			model.pauses[target] = st.expires;
			model.pause_set[target] = now;
			if (model.pause_uptime) model.pause_uptime[target] = up_secs();
			if (model.pause_boot) {
				let b = current_boot_id();
				if (length(b)) model.pause_boot[target] = b;
				else delete model.pause_boot[target];
			}
			changed = true;
		}
	}
	return changed;
};

function rule_targets(rule, config) {
	let out = [];
	if (rule.who == 'network') return [ { kind: 'network', network: rule.network } ];
	if (rule.who == 'devices') return [ { kind: 'devices', macs: rule.macs ?? [] } ];
	if (rule.who == 'person') {
		let p = filter(config.people ?? [], (x) => x.id == rule.person)[0];
		if (p) return [ { kind: 'person', person: p.id, macs: p.macs ?? [] } ];
	}
	return out;
};

function rule_matches(rule, now, pauses, allows, config) {
	if (rule.enabled === false) return false;
	if (!rule.always && !window_active({ enabled: true, days: rule.days, start: rule.start, end: rule.end }, now))
		return false;
	if (rule.what == 'internet') return true;
	return length(rule.lists ?? []) > 0;
};

function target_allowed(target, now, allows) {
	if (!allows) return false;
	let exp = allows[target];
	return type(exp) == 'int' && exp > now;
};

function rule_target_key_for_legacy(rule, config) {
	return rule.legacy_profile || rule.id;
};

export function evaluate_model(config, now, pauses, allows) {
	let states = [];
	if (config?.enabled === false) return states;
	let activeRules = [];
	for (let r in (config?.rules ?? [])) {
		if (r.what != 'internet') continue;
		if (!rule_matches(r, now, pauses, allows, config)) continue;
		let targets = rule_targets(r, config);
		for (let t in targets) push(activeRules, { rule: r, target: t });
	}
	/* Aggregate by legacy profile when present, else by rule/person target. */
	let groups = {}, order = [];
	let add = function(key, meta, what, manual, schedule) {
		if (!groups[key]) {
			groups[key] = { profile: key, name: meta.name ?? '', network: meta.network ?? '', scope: meta.scope ?? 'network',
				macs: meta.macs ?? [], reasons: [], manual_expires: manual, schedule: schedule };
			push(order, key);
		}
		let g = groups[key];
		if (index(g.reasons, what) < 0) push(g.reasons, what);
		if (what == 'manual' && manual > (g.manual_expires ?? 0)) g.manual_expires = manual;
		if (what == 'schedule') g.schedule = true;
	};
	/* manual pauses target a rule or a person/device profile; allow only suppresses schedules */
	for (let target, exp in (pauses ?? {})) {
		let pst = pause_state(config, target, now, pauses);
		if (!pst.active) continue;
		exp = pst.expires;
		let bare = replace(target, /^(person|rule):/, '');
		let rule = null, person = null;
		if (match(target, /^rule:/)) rule = filter(config?.rules ?? [], (r) => r.id == bare)[0];
		else if (match(target, /^person:/)) person = filter(config?.people ?? [], (p) => p.id == bare)[0];
		else continue;
		if (rule) {
			let key = rule_target_key_for_legacy(rule, config);
			let rp = rule.who == 'person' ? filter(config?.people ?? [], (p) => p.id == rule.person)[0] : null;
			add(key, { name: rule.name, network: (rule.who == 'network' || rule.who == 'devices') ? rule.network : (rp?.legacy_network ?? ''),
				scope: rule.who == 'network' ? 'network' : (rule.who == 'person' ? (rp?.legacy_network ? 'devices' : 'person') : 'devices'),
				macs: rule.who == 'devices' ? rule.macs : (rp?.macs ?? []) }, 'manual', exp, false);
		} else if (person) {
			add(person.legacy_profile || bare, { name: person.name, scope: person.legacy_network ? 'devices' : 'person', network: person.legacy_network ?? '', macs: person.macs }, 'manual', exp, false);
		}
	}
	for (let ar in activeRules) {
		let r = ar.rule;
		let key = rule_target_key_for_legacy(r, config);
		let allowed = false;
		if (!r.always) {
			let allowTargets = [ 'rule:' + r.id ];
			if (r.who == 'person') push(allowTargets, 'person:' + r.person);
			for (let at in allowTargets) if (target_allowed(at, now, allows)) allowed = true;
		}
		if (allowed) continue;
		let person = r.who == 'person' ? filter(config?.people ?? [], (p) => p.id == r.person)[0] : null;
		let meta = { name: r.name, network: (r.who == 'network' || r.who == 'devices') ? r.network : (person?.legacy_network ?? ''),
			scope: r.who == 'network' ? 'network' : (r.who == 'person' ? (person?.legacy_network ? 'devices' : 'person') : 'devices'),
			macs: r.who == 'devices' ? r.macs : (person?.macs ?? []) };
		let differs = function(g) {
			return g.scope != meta.scope || (g.network ?? '') != (meta.network ?? '') ||
				join(g.macs ?? [], ',') != join(meta.macs ?? [], ',');
		};
		if (groups[key] && differs(groups[key])) {
			let alt = key + '#' + r.id, n = 2;
			while (groups[alt] && differs(groups[alt])) { alt = key + '#' + r.id + '_' + n; n++; }
			key = alt;
		}
		add(key, meta, 'schedule', null, true);
	}
	for (let key in order) {
		let g = groups[key];
		if (length(g.reasons)) push(states, g);
	}
	return states;
};

export function device_memberships_model(config, networks, now, pauses, allows, states) {
	let netMap = {};
	for (let n in (networks ?? [])) netMap[n.name] = n.device;
	let out = [], seen = {};
	let add = function(dev, timeout, key, macs) {
		if (!dev || common.has_linebreak(dev) || !match(dev, DEV_RE)) return;
		let id = dev + '|' + key;
		if (seen[id]) {
			if (timeout > seen[id].timeout) seen[id].timeout = timeout;
			return;
		}
		let e = { device: dev, timeout: timeout, profiles: [ key ], macs: macs ?? [] };
		seen[id] = e;
		push(out, e);
	};
	if (type(states) != 'array') states = evaluate_model(config, now, pauses, allows);
	for (let s in states) {
		let timeout = REFRESH_SECONDS;
		if (!s.schedule && s.manual_expires != null) {
			let left = s.manual_expires - now;
			if (left < timeout) timeout = left;
		}
		if (timeout <= 0) continue;
		if (s.scope == 'person' || (s.scope == 'devices' && !s.network)) {
			for (let n in (networks ?? [])) add(n?.device, timeout, s.profile, s.macs);
		} else {
			add(netMap[s.network], timeout, s.profile, s.macs);
		}
	}
	return out;
};

export function parse_config_text(text) {
	let sections = parse_uci(text ?? '');
	let out = { enabled: false, profiles: [], windows: [] };
	let people = [], lists = [], rules = [], pauses = {}, allows = {}, pause_set = {}, pause_boot = {}, pause_uptime = {};
	let legacy_profiles = [], legacy_windows = [];
	let has_v2 = false, policy_schema = '', v1_sha256 = '', model_sha256 = '';
	for (let s in sections) {
		let o = s.options ?? {};
		if (s.type == 'policy') {
			if (!out.policy_seen) {
				out.enabled = truthy(o.enabled);
				out.policy_seen = true;
				policy_schema = type(o.schema) == 'string' ? o.schema : '';
				v1_sha256 = type(o.v1_sha256) == 'string' ? o.v1_sha256 : '';
				model_sha256 = type(o.model_sha256) == 'string' ? o.model_sha256 : '';
				out.policy_unknown = keys(o);
			}
		} else if (s.type == 'profile') {
			let p = {
				id: s.name,
				name: o.name ?? '',
				network: o.network ?? '',
				scope: o.scope ?? 'network',
				macs: list_of(o.mac ?? o.macs ?? null),
				dns: type(o.dns) == 'string' && lc(trim(o.dns)) != 'off' ? lc(trim(o.dns)) : (o.dns == null || type(o.dns) == 'string' ? '' : o.dns),
				_options: keys(o)
			};
			push(out.profiles, p);
			push(legacy_profiles, p);
		} else if (s.type == 'window') {
			let w = {
				id: s.name,
				profile: o.profile ?? '',
				days: list_of(o.day ?? null),
				start: o.start ?? '',
				end: o.end ?? '',
				enabled: o.enabled == null ? true : truthy(o.enabled),
				_options: keys(o)
			};
			push(out.windows, w);
			push(legacy_windows, w);
		} else if (s.type == 'person') {
			has_v2 = true;
			push(people, { id: o.id ?? s.name, name: o.name ?? '', macs: list_of(o.mac ?? o.macs ?? null),
				legacy_profile: o.legacy_profile ?? '', legacy_network: o.legacy_network ?? '', _options: keys(o) });
		} else if (s.type == 'list') {
			has_v2 = true;
			push(lists, { id: o.id ?? s.name, name: o.name ?? '', builtin: o.builtin ?? '', preset: o.preset ?? '',
				apps: list_of(o.apps ?? o.app ?? null), domains: list_of(o.domains ?? o.domain ?? null),
				legacy_profile: o.legacy_profile ?? '', _options: keys(o) });
		} else if (s.type == 'rule') {
			has_v2 = true;
			push(rules, { id: o.id ?? s.name, name: o.name ?? '', who: o.who ?? 'network',
				person: o.person ?? '', macs: list_of(o.mac ?? o.macs ?? null), network: o.network ?? '',
				what: o.what ?? 'internet', lists: list_of(o.lists ?? o.list ?? null),
				always: truthy(o.always), days: list_of(o.day ?? o.days ?? null),
				start: o.start ?? '', end: o.end ?? '', enabled: o.enabled == null ? true : truthy(o.enabled),
				legacy_profile: o.legacy_profile ?? '', _options: keys(o) });
		} else if (s.type == 'pause' || s.type == 'allow') {
			has_v2 = true;
			let target = o.target ?? s.name;
			let raw = o.until ?? '';
			let v = type(raw) == 'string' && match(trim(raw), /^[0-9]+$/) ? int(trim(raw), 10) : raw;
			if (s.type == 'pause') {
				pauses[target] = v;
				let rs = o.set ?? '0';
				pause_set[target] = type(rs) == 'string' && match(trim(rs), /^-?[0-9]+$/) ? int(trim(rs), 10) : 0;
				let rb = o.boot;
				if (type(rb) == 'string' && !common.has_linebreak(rb) && length(trim(rb)) && length(trim(rb)) <= 128) pause_boot[target] = trim(rb);
				let ru = o.uptime;
				if (type(ru) == 'string' && match(trim(ru), /^[0-9]+$/)) ru = int(trim(ru), 10);
				if (type(ru) == 'int' && ru >= 0) pause_uptime[target] = ru;
			} else allows[target] = v;
		} else {
			if (type(out.unknown) != 'array') out.unknown = [];
			push(out.unknown, s.type + ':' + s.name);
		}
	}
	delete out.policy_seen;
	if (has_v2 || policy_schema == '2') {
		let model = { schema: 2, enabled: out.enabled === true, people: people, lists: lists, rules: rules,
			pauses: pauses, allows: allows, pause_set: pause_set, pause_boot: pause_boot, pause_uptime: pause_uptime,
			legacy_profiles: legacy_profiles, legacy_windows: legacy_windows };
		let legacy = model_to_legacy(model);
		let res = { schema: 2, enabled: model.enabled, people: people, lists: lists, rules: rules,
			pauses: pauses, allows: allows, pause_set: pause_set, pause_boot: pause_boot, pause_uptime: pause_uptime,
			v1_sha256: v1_sha256, model_sha256: model_sha256,
			profiles: legacy.profiles, windows: legacy.windows,
			legacy_profiles: legacy_profiles, legacy_windows: legacy_windows };
		if (type(out.unknown) == 'array') res.unknown = out.unknown;
		return res;
	}
	return out;
};

function legacy_runtime_overrides(now) {
	let out = { pauses: {}, allows: {} };
	let raw = read_private(RUNTIME_PATH, 8192);
	if (raw == null) return out;
	let doc;
	try { doc = json(raw); } catch (e) { return out; }
	if (type(doc) != 'object' || doc.schema != SCHEMA || type(doc.pauses) != 'object') return out;
	let mono = clock(true)[0];
	let elapsed = mono - (doc.monotonic ?? 0);
	if (elapsed < 0 || type(doc.saved) != 'int') return out;
	for (let kind in [ 'pauses', 'allows' ]) {
		let mapObj = doc[kind];
		if (type(mapObj) != 'object' || mapObj == null) continue;
		for (let k, v in mapObj) {
			let left = type(v) == 'int' ? v - doc.saved - elapsed : 0;
			if (valid_target(k) && left > 0 && left <= MAX_PAUSE_MINUTES * 60)
				out[kind][k] = now + left;
		}
	}
	return out;
};
function migrate_legacy_preview(parsed, opts) {
	opts = opts ?? {};
	let legacyRt = legacy_runtime_overrides(opts.now ?? time());
	let pauses = {}, allows = {};
	for (let k, v in legacyRt.pauses) pauses[k] = v;
	for (let k, v in (opts.pauses ?? {})) pauses[k] = v;
	for (let k, v in legacyRt.allows) allows[k] = v;
	for (let k, v in (opts.allows ?? {})) allows[k] = v;
	let notes = [];
	let windows = [];
	for (let w in (parsed?.windows ?? [])) {
		if (type(w._options) == 'array') {
			for (let k in w._options) {
				if (index([ 'profile', 'day', 'days', 'start', 'end', 'enabled' ], k) < 0)
					push(notes, { code: 'unsupported_option_ignored', profile: w.profile, window: w.id, option: k,
						message: sprintf('Schedule option "%s" is not supported and was ignored.', k) });
			}
		}
		let sh = common.parse_time(w.start), eh = common.parse_time(w.end);
		if (sh && eh && sh[0] * 60 + sh[1] == eh[0] * 60 + eh[1]) {
			push(notes, { code: 'equal_endpoints_ignored', profile: w.profile, window: w.id,
				message: 'A schedule with the same start and end time never blocked anything and was ignored.' });
			continue;
		}
		push(windows, { id: w.id, profile: w.profile, days: w.days ?? [], start: w.start, end: w.end,
			enabled: w.enabled, _options: w._options });
	}
	let input = {
		enabled: parsed?.enabled === true,
		profiles: map(parsed?.profiles ?? [], (p) => {
			let c = { id: p.id, name: p.name, network: p.network, scope: p.scope,
				macs: p.macs ?? [], dns: p.dns, _options: p._options };
			if ((c.scope ?? 'network') == 'network' && c.dns && c.dns != 'off') {
				let d = type(c.dns) == 'string' ? lc(trim(c.dns)) : '';
				if (index(DNS_LEVELS, d) >= 0) {
					push(notes, { code: 'dns_dropped', profile: c.id, message: 'DNS filtering on a whole-network profile is not supported and was turned off.' });
					c.dns = '';
				}
			}
			return c;
		}),
		windows: windows,
		unknown: parsed?.unknown
	};
	let val = validate_config_v1(input, [], { active: false }, input.enabled, true, true);
	if (!val.ok) return { ok: false, blockers: val.blockers, notes: notes };
	let model = legacy_to_model(val.config, { now: opts.now, pauses: pauses, allows: allows });
	model.legacy_profiles = val.config.profiles ?? [];
	model.legacy_windows = val.config.windows ?? [];
	let mv = validate_model(model, [], { active: false }, val.config.enabled, true);
	if (!mv.ok) return { ok: false, blockers: mv.blockers, notes: notes };
	return { ok: true, model: mv.config, blockers: [], notes: notes };
};

function is_legacy_file(text, parsed) {
	if (parsed?.schema == 2) return false;
	let sections = parse_uci(text ?? ''), hasPolicy = false;
	for (let s in sections) {
		if (s.type == 'policy') {
			hasPolicy = true;
			if (s.options?.schema === '2' || s.options?.schema === 2) return false;
		} else if (s.type != 'profile' && s.type != 'window') return false;
	}
	return hasPolicy;
};

function attach_legacy_fields(model, v1Text) {
	let out = clone_doc(model);
	out.pause_set = type(out.pause_set) == 'object' && out.pause_set ? out.pause_set : {};
	out.pause_boot = type(out.pause_boot) == 'object' && out.pause_boot ? out.pause_boot : {};
	out.pause_uptime = type(out.pause_uptime) == 'object' && out.pause_uptime ? out.pause_uptime : {};
	let vp = v1Text == null ? { profiles: [], windows: [] } : parse_config_text(v1Text);
	out.legacy_profiles = vp.profiles ?? [];
	out.legacy_windows = vp.windows ?? [];
	let byLegacyPerson = {}, byLegacyRule = {};
	for (let p in (out.people ?? [])) if (p.legacy_profile) byLegacyPerson[p.legacy_profile] = p;
	for (let r in (out.rules ?? [])) if (r.legacy_profile) byLegacyRule[r.legacy_profile] = r;
	for (let lp in out.legacy_profiles) {
		let person = byLegacyPerson[lp.id];
		if (person) {
			lp.name = person.name;
			lp.macs = clone_doc(person.macs ?? []);
			lp.scope = person.legacy_network ? 'devices' : 'person';
			lp.network = person.legacy_network ?? '';
		} else if (byLegacyRule[lp.id]) {
			let r = byLegacyRule[lp.id];
			if (r.name) lp.name = r.name;
			if (r.who == 'network') lp.network = r.network ?? lp.network;
			else if (r.who == 'devices') lp.macs = clone_doc(r.macs ?? []);
		}
	}
	let leg = model_to_legacy(out);
	out.profiles = leg.profiles;
	out.windows = leg.windows;
	return out;
};

function read_state() {
	let raw = read_private(STATE_PATH, 4096);
	if (raw == null) return null;
	try {
		let doc = json(raw);
		if (type(doc) == 'object' && doc.schema == SCHEMA) return doc;
	} catch (e) {}
	return null;
};

function load_context() {
	let v1Raw = read_config_text(), peopleRaw = read_people_text();
	let v1Parsed = v1Raw == null ? null : parse_config_text(v1Raw);
	let peopleParsed = peopleRaw == null ? null : parse_config_text(peopleRaw);
	let ctx = { v1Raw: v1Raw, peopleRaw: peopleRaw, mode: 'absent',
		parsed: { enabled: false, profiles: [], windows: [] }, drift_extra: false, importOld: false, rewriteV1: false };
	if (peopleRaw != null) {
		if (!peopleParsed || peopleParsed.schema != 2) {
			ctx.mode = 'mixed'; ctx.parsed = v1Parsed ?? ctx.parsed; ctx.drift_extra = true;
			return ctx;
		}
		let currentModel = attach_legacy_fields(peopleParsed, v1Raw);
		if (v1Raw == null) {
			ctx.mode = 'model'; ctx.rewriteV1 = true; ctx.parsed = attach_legacy_fields(peopleParsed, null);
			return ctx;
		}
		if (!is_legacy_file(v1Raw, v1Parsed)) {
			ctx.mode = 'mixed'; ctx.parsed = currentModel; ctx.drift_extra = true;
			return ctx;
		}
		let vSha = sha256_text(v1Raw);
		let storedV = peopleParsed.v1_sha256 ?? '';
		let storedM = peopleParsed.model_sha256 ?? '';
		if (storedV && storedV === vSha) {
			ctx.mode = 'model'; ctx.parsed = currentModel;
			return ctx;
		}
		let base = render_v2_sections(peopleParsed, storedV, null);
		let peopleUnchanged = !!(storedV && storedM && storedM === sha256_text(base));
		if (peopleUnchanged) {
			let mp = migrate_legacy_preview(v1Parsed, { now: time(), pauses: {} });
			if (mp.ok) {
				ctx.mode = 'import'; ctx.importOld = true; ctx.parsed = attach_legacy_fields(mp.model, v1Raw);
				return ctx;
			}
			ctx.mode = 'mixed'; ctx.parsed = currentModel; ctx.drift_extra = true;
			return ctx;
		}
		ctx.mode = 'model'; ctx.rewriteV1 = true; ctx.parsed = attach_legacy_fields(peopleParsed, null);
		return ctx;
	}
	if (v1Raw != null) {
		ctx.mode = 'legacy'; ctx.parsed = v1Parsed;
		return ctx;
	}
	return ctx;
};

function model_pauses_view(config, now) {
	let out = {};
	if (config?.schema != 2) return out;
	for (let target in (config.pauses ?? {})) {
		let st = pause_state(config, target, now);
		if (st.active) out[target] = st.expires;
	}
	return out;
};

function model_allows_view(config, now) {
	let out = {};
	if (config?.schema != 2) return out;
	for (let target, exp in (config.allows ?? {}))
		if (type(exp) == 'int' && exp > now) out[target] = exp;
	return out;
};
export function validate_config(input, networks, offload, enabledOverride, forReconcile) {
	if (type(input) == 'object' && input && input.schema == 2 && type(input.rules) == 'array' && type(input.people) == 'array')
		return validate_model(input, networks, offload, enabledOverride, forReconcile);
	return validate_config_v1(input, networks, offload, enabledOverride, forReconcile);
};

/* -------------------------------------------------------------------------
 * Network, offload and clock evaluation
 * ---------------------------------------------------------------------- */

export function read_networks(networkPath, ubusPaths) {
	let live = {};
	let ubus = find_tool(ubusPaths ?? UBUS_PATHS);
	if (ubus) {
		let r = sh(shq(ubus) + ' call network.interface dump 2>/dev/null');
		if (r.rc == 0 && length(trim(r.out))) {
			try {
				let doc = json(r.out);
				for (let i in (doc?.interface ?? [])) {
					if (type(i) != 'object' || type(i.interface) != 'string') continue;
					let dev = type(i.l3_device) == 'string' && length(i.l3_device) ? i.l3_device :
						(type(i.device) == 'string' ? i.device : '');
					if (!common.has_linebreak(dev) && match(dev, DEV_RE)) live[i.interface] = dev;
				}
			} catch (e) {}
		}
	}
	let out = [], wan = {};
	for (let z in parse_uci(read_regular(FIREWALL_CONFIG, 524288) ?? ''))
		if (z.type == 'zone' && (z.options.name == 'wan' || truthy(z.options.masq) || truthy(z.options.masq6)))
			for (let name in split(join(' ', list_of(z.options.network)), /\s+/)) wan[name] = true;
	for (let s in parse_uci(read_regular(networkPath ?? NETWORK_CONFIG, 524288) ?? '')) {
		if (s.type != 'interface' || s.name == 'loopback' || !match(s.name, NET_RE) || wan[s.name] ||
		    match(s.name, /^wan[0-9]*$/) || (s.options.proto && s.options.proto != 'static')) continue;
		let dev = live[s.name] ?? s.options?.device ?? s.options?.ifname ?? '';
		if (dev && (common.has_linebreak(dev) || !match(dev, DEV_RE))) dev = '';
		push(out, { name: s.name, device: dev || null });
	}
	return out;
};

export function read_offload(firewallPath) {
	let out = { software: false, hardware: false, live: false, active: false };
	for (let s in parse_uci(read_regular(firewallPath ?? FIREWALL_CONFIG, 524288) ?? '')) {
		if (s.type != 'defaults') continue;
		out.software = truthy(s.options?.flow_offloading);
		out.hardware = truthy(s.options?.flow_offloading_hw);
		break;
	}
	out.active = out.software || out.hardware;
	return out;
};

function offload_status() {
	let o = read_offload(FIREWALL_CONFIG);
	let nft = find_tool(NFT_PATHS);
	if (!nft) o.live = true;
	else {
		let r = sh(shq(nft) + ' list flowtables 2>/dev/null');
		if (r.rc != 0 || match(r.out ?? '', /flowtable/)) o.live = true;
	}
	o.active = o.software || o.hardware || o.live;
	return o;
};

function evaluate_legacy(config, now, pauses, allows) {
	let states = [];
	if (config?.enabled === false) return states;
	for (let p in (config?.profiles ?? [])) {
		let reasons = [], manual_expires = null, schedule = false;
		let exp = pauses ? pauses[p.id] : null;
		if (type(exp) == 'int' && exp > now) {
			push(reasons, 'manual');
			manual_expires = exp;
		}
		for (let w in (config?.windows ?? [])) {
			if (w.profile == p.id && window_active(w, now) && !((allows?.[p.id] ?? 0) > now)) {
				push(reasons, 'schedule');
				schedule = true;
				break;
			}
		}
		if (length(reasons))
			push(states, { profile: p.id, name: p.name, network: p.network, scope: p.scope ?? 'network', macs: p.macs ?? [],
				reasons: reasons, manual_expires: manual_expires, schedule: schedule });
	}
	return states;
};

function device_memberships_legacy(config, networks, now, pauses, allows) {
	let netMap = {};
	for (let n in (networks ?? [])) netMap[n.name] = n.device;
	let states = evaluate_legacy(config, now, pauses, allows);
	let out = [];
	for (let s in states) {
		let timeout = REFRESH_SECONDS;
		if (!s.schedule && s.manual_expires - now < timeout) timeout = s.manual_expires - now;
		if (timeout <= 0) continue;
		if (s.scope == 'person') {
			let seen = {};
			for (let n in (networks ?? [])) {
				let dev = n?.device;
				if (!dev || common.has_linebreak(dev) || !match(dev, DEV_RE) || seen[dev]) continue;
				seen[dev] = true;
				push(out, { device: dev, timeout, profiles: [ s.profile ], macs: s.macs });
			}
			continue;
		}
		let dev = netMap[s.network];
		if (!dev || common.has_linebreak(dev) || !match(dev, DEV_RE)) continue;
		push(out, { device: dev, timeout, profiles: [ s.profile ], macs: s.macs });
	}
	return out;
};

export function evaluate(config, now, pauses, allows) {
	if (config?.schema == 2) return evaluate_model(config, now, pauses, allows);
	return evaluate_legacy(config, now, pauses, allows);
};

export function device_memberships(config, networks, now, pauses, allows, states) {
	if (config?.schema == 2) return device_memberships_model(config, networks, now, pauses, allows, states);
	return device_memberships_legacy(config, networks, now, pauses, allows);
};

/* -------------------------------------------------------------------------
 * nft rendering, ownership check and atomic batch application
 * ---------------------------------------------------------------------- */

function nft_items(elements) {
	let nets = {}, devs = {}, orderN = [], orderD = [];
	for (let e in elements) {
		if (length(e.macs ?? [])) {
			for (let mac in e.macs) {
				let k = e.device + '|' + mac;
				if (!devs[k]) { devs[k] = { device: e.device, mac: mac, timeout: e.timeout }; push(orderD, k); }
				else if (e.timeout > devs[k].timeout) devs[k].timeout = e.timeout;
			}
		} else {
			let k = e.device;
			if (!nets[k]) { nets[k] = { device: e.device, timeout: e.timeout }; push(orderN, k); }
			else if (e.timeout > nets[k].timeout) nets[k].timeout = e.timeout;
		}
	}
	return { nets: map(orderN, (k) => nets[k]), devs: map(orderD, (k) => devs[k]) };
};

export function render_table(elements) {
	let out = [ 'table inet ' + TABLE + ' {', '\tcomment "EasyWRT parental v1"' ];
	let items = nft_items(elements);
	let networks = map(items.nets, (e) => '"' + e.device + '" timeout ' + int(e.timeout) + 's');
	let devices = map(items.devs, (e) => '"' + e.device + '" . ' + e.mac + ' timeout ' + int(e.timeout) + 's');
	let add_set = function(name, kind, items) {
		push(out, '\tset ' + name + ' {');
		push(out, '\t\ttype ' + kind);
		push(out, '\t\tflags timeout');
		if (length(items)) push(out, '\t\telements = { ' + join(', ', items) + ' }');
		push(out, '\t}');
	};
	add_set('net_ifaces', 'ifname', networks);
	add_set('client_macs', 'ifname . ether_addr', devices);
	push(out, '\tchain forward {');
	push(out, '\t\ttype filter hook forward priority -10; policy accept;');
	push(out, '\t\tiifname @net_ifaces counter drop');
	push(out, '\t\toifname @net_ifaces counter drop');
	push(out, '\t\tiifname . ether saddr @client_macs counter drop');
	push(out, '\t}');
	push(out, '}');
	return join('\n', out) + '\n';
};

export function build_batch(exists, elements) {
	let script = render_table(elements);
	if (exists) return 'delete table inet ' + TABLE + '\n' + script;
	return script;
};

export function is_owned_table(text) {
	// Compare the complete static ruleset; nft prints symbolic priorities and live counters.
	let shape = function(raw) {
		let t = replace(raw, /\s+/g, ' ');
		t = replace(t, /elements\s*=\s*\{[^{}]*\}/g, '');
		t = replace(t, /counter packets [0-9]+ bytes [0-9]+/g, 'counter');
		t = replace(t, /priority filter\s*-\s*10;/g, 'priority -10;');
		return trim(replace(t, /\s+/g, ' '));
	};
	return shape(text ?? '') == shape(render_table([]));
};

function nft_bin() {
	return find_tool(NFT_PATHS);
};

function nft_list_table() {
	let nft = nft_bin();
	if (!nft) return { error: 'nft_missing' };
	let r = sh(shq(nft) + ' list table inet ' + TABLE + ' 2>/dev/null');
	let out = r.out ?? '';
	if (r.rc != 0) {
		let all = sh(shq(nft) + ' list tables 2>/dev/null');
		if (all.rc || index(all.out, 'table inet ' + TABLE) >= 0) return { error: 'nft_read' };
		return { exists: false, owned: false, raw: '' };
	}
	let exists = length(trim(out)) > 0;
	return { exists: exists, owned: exists && is_owned_table(out), raw: out };
};

function members_match(raw, elements) {
	let items = nft_items(elements), expected = 0;
	for (let e in items.devs) {
		if (index(raw, '"' + e.device + '" . ' + e.mac + ' timeout ') < 0) return false;
		expected++;
	}
	for (let e in items.nets) {
		if (index(raw, '"' + e.device + '" timeout ') < 0) return false;
		expected++;
	}
	return length(split(raw, /"[^"]+" (\. [a-f0-9:]+ )?timeout /)) - 1 == expected;
};

export function apply_table(elements) {
	let nft = nft_bin();
	if (!nft) return { ok: false, error: 'nft_missing' };
	let st = nft_list_table();
	if (st.error) return { ok: false, error: st.error };
	if (st.exists && !st.owned) return { ok: false, error: 'collision' };
	if (!ensure_runtime_dir()) return { ok: false, error: 'runtime_dir' };
	let script = build_batch(st.exists, elements);
	if (!atomic_write(BATCH_PATH, script, 0o600)) return { ok: false, error: 'batch_write' };
	let check = sh(shq(nft) + ' -c -f ' + shq(BATCH_PATH) + ' 2>&1');
	if (check.rc != 0) {
		fs.unlink(BATCH_PATH);
		return { ok: false, error: 'nft_validate', detail: substr(trim(check.out ?? ''), 0, 200) };
	}
	let run = sh(shq(nft) + ' -f ' + shq(BATCH_PATH) + ' 2>&1');
	fs.unlink(BATCH_PATH);
	if (run.rc != 0) return { ok: false, error: 'nft_apply', detail: substr(trim(run.out ?? ''), 0, 200) };
	let after = nft_list_table();
	if (after.error) return { ok: false, error: after.error };
	if (!after.exists || !after.owned) return { ok: false, error: 'verify' };
	if (!members_match(after.raw, elements)) return { ok: false, error: 'verify' };
	return { ok: true };
};

function delete_table() {
	let nft = nft_bin();
	if (!nft) return { ok: false, error: 'nft_missing' };
	let st = nft_list_table();
	if (st.error) return { ok: false, error: st.error };
	if (!st.exists) return { ok: true, deleted: false };
	if (!st.owned) return { ok: false, error: 'collision' };
	let r = sh(shq(nft) + ' delete table inet ' + TABLE + ' 2>&1');
	if (r.rc != 0) return { ok: false, error: 'nft_delete', detail: substr(trim(r.out ?? ''), 0, 200) };
	let after = nft_list_table();
	if (after.error) return { ok: false, error: after.error };
	if (after.exists) return { ok: false, error: 'verify' };
	return { ok: true, deleted: true };
};

/* -------------------------------------------------------------------------
 * cron, private state and locks
 * ---------------------------------------------------------------------- */

export function cron_line() {
	return '* * * * * [ -x ' + HELPER_PATH + ' ] && ' + HELPER_PATH + ' cron >/dev/null 2>&1 ' + CRON_TAG;
};

function cron_update(on, opts) {
	let line = on ? (opts?.line ?? cron_line()) : null;
	let w = common.crontab_update(line, CRON_TAG, opts?.path ?? CRONTAB_PATH,
		opts?.install ?? CRONTAB_INSTALL, opts?.lockdir ?? CRONTAB_LOCK);
	/* crond does not start at boot without a crontab, so the first line must start it */
	if (w.ok && on && fs.access(CRON_INIT, 'x')) {
		if (system([ CRON_INIT, 'enabled' ]) != 0) system([ CRON_INIT, 'enable' ]);
		if (system([ CRON_INIT, 'running' ]) != 0 && system([ CRON_INIT, 'start' ]) != 0)
			w.ok = false;
	}
	return w;
};

function cron_present(path) {
	let text = read_regular(path ?? CRONTAB_PATH, 65536);
	if (text == null) return false;
	for (let raw in split(text, '\n')) {
		let l = trim(raw);
		if (length(l) >= length(CRON_TAG) && substr(l, -length(CRON_TAG)) == CRON_TAG) return true;
	}
	return false;
};

function default_runtime() {
	return { schema: SCHEMA, last_ok: null, last_error: null, active: [],
		generation: null, updated: 0 };
};

function read_runtime() {
	let now = time(), mono = clock(true)[0];
	let out = default_runtime();
	out._wall = now;
	out._mono = mono;
	let raw = read_private(RUNTIME_PATH, 8192);
	if (raw == null) return out;
	let doc;
	try { doc = json(raw); } catch (e) { return out; }
	if (type(doc) != 'object' || doc.schema != SCHEMA) return out;
	out.last_ok = type(doc.last_ok) == 'int' ? doc.last_ok : null;
	out.last_error = type(doc.last_error) == 'string' ? doc.last_error : null;
	out.active = type(doc.active) == 'array' ? doc.active : [];
	out.generation = type(doc.generation) == 'string' ? doc.generation : null;
	out.updated = type(doc.updated) == 'int' ? doc.updated : 0;
	for (let k in [ 'pauses', 'allows' ]) if (type(doc[k]) == 'object' && doc[k]) out[k] = doc[k];
	if (type(doc.saved) == 'int') out.saved = doc.saved;
	if (type(doc.monotonic) == 'int') out.monotonic = doc.monotonic;
	return out;
};

function write_runtime(st) {
	if (!ensure_runtime_dir()) return false;
	let out = {};
	for (let k, v in st) if (k != '_wall' && k != '_mono') out[k] = v;
	if (st.pauses != null || st.allows != null || st.saved != null || st.monotonic != null) {
		let wall = time(), mono = clock(true)[0];
		let w1 = type(st._wall) == 'int' ? st._wall : wall;
		let m1 = type(st._mono) == 'int' ? st._mono : mono;
		let adjust = (wall - w1) - (mono - m1);
		for (let kind in [ 'pauses', 'allows' ]) {
			out[kind] = {};
			for (let id, exp in (st[kind] ?? {}))
				out[kind][id] = type(exp) == 'int' ? exp + adjust : exp;
		}
		out.saved = wall;
		out.monotonic = mono;
	}
	out.schema = SCHEMA;
	out.updated = time();
	return atomic_write(RUNTIME_PATH, sprintf('%J', out), 0o600);
};
function clear_runtime() {
	let errs = [];
	for (let p in [ RUNTIME_PATH, BATCH_PATH, DNS_STATE_PATH ]) {
		let st = fs.lstat(p);
		if (!st) continue;
		if (st.type != 'file' || !fs.unlink(p)) push(errs, p);
	}
	return { ok: length(errs) == 0, failures: errs };
};

function write_state(generation, enabled) {
	if (!fs.lstat(STATE_DIR)) {
		if (!fs.mkdir(STATE_DIR, 0o700) || !fs.chmod(STATE_DIR, 0o700)) return false;
	}
	if (!private_dir(STATE_DIR)) return false;
	let pst = fs.lstat(PEOPLE_PATH);
	let legacyGen = pst ? sha256_file(CONFIG_PATH) : generation;
	if (!legacyGen) legacyGen = generation;
	return atomic_write(STATE_PATH, sprintf('%J', {
		schema: SCHEMA, generation: legacyGen, model_generation: generation, enabled: !!enabled, updated: time()
	}), 0o600);
};

/* -------------------------------------------------------------------------
 * Config read, fingerprint and status
 * ---------------------------------------------------------------------- */

function current_generation() {
	let pst = fs.lstat(PEOPLE_PATH);
	if (pst) {
		if (pst.type != 'file' || pst.nlink != 1) return null;
		return sha256_file(PEOPLE_PATH);
	}
	let st = fs.lstat(CONFIG_PATH);
	if (!st) return 'absent';
	if (st.type != 'file' || st.nlink != 1) return null;
	return sha256_file(CONFIG_PATH);
};

function config_owned() {
	let pst = fs.lstat(PEOPLE_PATH), cst = fs.lstat(CONFIG_PATH), state = read_state();
	if (!pst && !cst) return !fs.lstat(STATE_PATH);
	if (!pst) {
		if (!cst || private_file_stat(CONFIG_PATH, MAX_CONFIG) == null) return false;
		let h = sha256_file(CONFIG_PATH);
		return !!(h && state?.generation === h);
	}
	if (!cst || private_file_stat(PEOPLE_PATH, MAX_CONFIG) == null ||
	    private_file_stat(CONFIG_PATH, MAX_CONFIG) == null) return false;
	let pr = read_people_text(), vr = read_config_text();
	if (pr == null || vr == null) return false;
	let pp = parse_config_text(pr), vp = parse_config_text(vr);
	if (pp?.schema != 2) return false;
	if (!is_legacy_file(vr, vp)) return false;
	return true;
};
/* -------------------------------------------------------------------------
 * DNS filtering level sync (AdGuard Home persistent clients)
 * ---------------------------------------------------------------------- */

function dns_state_read() {
	let raw = read_private(DNS_STATE_PATH, 8192);
	if (raw == null) return null;
	try {
		let d = json(raw);
		if (type(d) == 'object' && d.schema == 1) return d;
	} catch (e) {}
	return null;
};

function dns_state_write(doc) {
	if (!ensure_runtime_dir()) return false;
	doc.schema = 1;
	return atomic_write(DNS_STATE_PATH, sprintf('%J', doc), 0o600);
};

export function dns_profiles(config) {
	let out = [];
	for (let p in (config?.profiles ?? [])) {
		if ((p.scope == 'devices' || p.scope == 'person') && p.dns && p.dns != 'off')
			push(out, p);
	}
	return out;
};

function dns_wanted(config) {
	return !!(config?.enabled) && length(dns_profiles(config)) > 0;
};

function dns_connection() {
	try {
		let c = adguard.probe({ ping: false });
		return { installed: !!c.installed, paired: !!c.paired, available: !!c.available, error: c.error ?? null };
	} catch (e) {
		return { installed: false, paired: false, available: false, error: 'dependency' };
	}
};

function dns_clear_removal() {
	try {
		if (fs.lstat(DNS_REMOVAL_MARKER))
			fs.unlink(DNS_REMOVAL_MARKER);
	} catch (e) {}
};

function dns_clients_pending() {
	return fs.lstat(DNS_CLIENTS_MARKER) != null;
};

/* a cleanup that had nothing to talk to is only a failure if clients were created */
function dns_cleanup_clients(opts) {
	let c = adguard.cleanup_all(opts);
	/* AdGuard Home and its settings are both gone, so its clients are too */
	let gone = !c.installed && !fs.lstat(adguard.CONFIG_PATH);
	if (c.cleaned === true || gone) {
		c.cleaned = true;
		if (gone) delete c.error;
		if (dns_clients_pending()) fs.unlink(DNS_CLIENTS_MARKER);
	} else if (!dns_clients_pending()) {
		c.cleaned = true;
		c.unused = true;
		delete c.error;
	}
	return c;
};

function dns_status(config) {
	let wanted = dns_wanted(config);
	let conn = dns_connection();
	let layout = { layout: 'ok' };
	if (wanted) {
		try { layout = adguard.detect_layout(); } catch (e) { layout = { layout: 'ok' }; }
	}
	let st = dns_state_read();
	let gen = current_generation();
	let fresh = !!st && st.generation == gen && st.wanted == wanted;
	let out = {
		wanted: wanted,
		installed: conn.installed,
		paired: conn.paired,
		available: conn.available,
		applied: false,
		state: 'off',
		error: null,
		message: null,
		conflicts: [],
		last_attempt: st?.last_attempt ?? null,
		last_ok: st?.last_ok ?? null,
		updated: st?.updated ?? 0
	};
	if (!wanted) {
		out.state = fresh ? (st.state ?? 'off') : 'off';
		out.applied = true;
		if (fresh && st.state == 'failed') {
			out.applied = false;
			out.state = 'failed';
			out.error = st.error ?? 'failed';
			out.message = 'Saved DNS filtering entries could not be removed from AdGuard Home.';
		}
		return out;
	}
	if (!conn.installed) {
		out.state = 'not_installed';
		out.error = 'not_installed';
		out.message = 'DNS filtering is not applied because AdGuard Home is not installed.';
		return out;
	}
	if (!conn.paired) {
		out.state = 'not_paired';
		out.error = conn.error ?? 'not_paired';
		out.message = 'DNS filtering is not applied because AdGuard Home is not paired in EasyWRT Protection.';
		return out;
	}
	if (layout?.layout == 'behind_dnsmasq') {
		out.state = 'layout';
		out.error = 'layout';
		out.message = layout.reason ?? 'AdGuard Home sits behind dnsmasq and cannot tell devices apart.';
		return out;
	}
	if (fresh && st.state == 'waiting' && st.synced === true) {
		out.state = 'waiting';
		out.error = 'waiting';
		out.message = 'Waiting for the device to get an address before DNS filtering can apply.';
		return out;
	}
	/* the sync runs every minute: an old result says nothing about filtering now */
	let age = time() - (st?.last_attempt ?? 0);
	if (fresh && st.state == 'ok' && st.synced === true && (age < 0 || age > DNS_STALE_SECONDS)) {
		out.state = 'stale';
		out.error = 'stale';
		out.message = 'DNS filtering has not been checked recently, so it may not be applied.';
		return out;
	}
	if (fresh && st.state == 'ok' && st.synced === true) {
		out.applied = true;
		out.state = 'ok';
		out.conflicts = st.conflicts ?? [];
		return out;
	}
	if (fresh && st.state == 'failed') {
		out.state = 'failed';
		out.error = st.error ?? 'failed';
		out.conflicts = st.conflicts ?? [];
		if (out.error == 'conflict' && length(out.conflicts)) {
			let parts = [];
			for (let c in out.conflicts)
				push(parts, sprintf('%s is already used by AdGuard client "%s"', c.mac, c.client));
			out.message = 'DNS filtering was not applied: ' + join('; ', parts) + '.';
		} else if (out.error == 'not_installed') {
			out.message = 'Saved DNS filtering entries could not be removed because AdGuard Home is not installed.';
		} else if (out.error == 'not_paired') {
			out.message = 'Saved DNS filtering entries could not be removed because AdGuard Home is not connected.';
		} else {
			out.message = 'DNS filtering could not be applied (' + out.error + ').';
		}
		return out;
	}
	out.state = 'pending';
	out.error = 'not_run';
	out.message = 'DNS filtering has not been applied yet.';
	return out;
};

function dns_sync_needed() {
	if (fs.lstat(DNS_REMOVAL_MARKER)) return false;
	let raw = read_config_text();
	let config = raw == null ? { enabled: false, profiles: [], windows: [] } : parse_config_text(raw);
	let st = dns_state_read();
	/* repeated wrong logins would lock the router out of AdGuard Home */
	let refused = st?.cleanup_error ?? st?.error;
	if ((refused == 'auth' || refused == 'limited') && st.generation == current_generation()) {
		let age = time() - (st.last_attempt ?? 0);
		if (age >= 0 && age < DNS_AUTH_RETRY_SECONDS) return false;
	}
	return dns_wanted(config) || dns_clients_pending();
};

function spawn_dns_sync() {
	if (!fs.access(HELPER_PATH, 'x')) return false;
	system([ 'sh', '-c', shq(HELPER_PATH) + ' dns-sync >/dev/null 2>&1 &' ]);
	return true;
};

export function dns_sync(opts) {
	opts = opts ?? {};
	let lock = ensure_runtime_dir() && fs.open(DNS_LOCK_PATH, 'we');
	if (!lock || !lock.lock('x')) {
		if (lock) lock.close();
		return { ok: false, error: 'lock' };
	}
	let result;
	try {
		if (fs.lstat(DNS_REMOVAL_MARKER)) {
			result = { ok: false, error: 'removed', state: 'removed', wanted: false, synced: false };
			lock.close();
			return result;
		}
		let raw = read_config_text();
		let config = raw == null ? { enabled: false, profiles: [], windows: [] } : parse_config_text(raw);
		let wanted = dns_wanted(config);
		let gen = current_generation();
		let now = time();
		let st = dns_state_read();
		let out;
		if (!wanted) {
			let c = dns_cleanup_clients(opts);
			out = {
				installed: !!c.installed, paired: !!c.paired, available: !!c.available,
				synced: c.cleaned === true, cleaned: c.cleaned === true,
				deleted: c.deleted ?? 0, preserved: c.preserved ?? 0
			};
			if (c.skipped) out.skipped = true;
			if (c.error) out.error = c.error;
			out.state = out.synced ? 'off' : 'failed';
			if (!out.synced && !out.error)
				out.error = !out.installed ? 'not_installed' : (!out.paired ? 'not_paired' : 'failed');
		} else {
			let layout = adguard.detect_layout();
			if (layout?.layout == 'behind_dnsmasq') {
				if (st && st.state == 'layout' && st.wanted === true && st.generation == gen && st.cleaned === true) {
					result = st;
					lock.close();
					return result;
				}
				let c = dns_cleanup_clients(opts);
				out = {
					installed: !!c.installed, paired: !!c.paired, available: !!c.available,
					synced: false, cleaned: c.cleaned === true,
					deleted: c.deleted ?? 0, preserved: c.preserved ?? 0,
					state: 'layout', error: 'layout', layout: 'behind_dnsmasq',
					message: layout.reason ?? 'AdGuard Home sits behind dnsmasq and cannot tell devices apart.',
					waiting: false
				};
				if (c.skipped) out.skipped = true;
				if (!out.cleaned && c.error) out.cleanup_error = c.error;
			} else {
				let networks = read_networks(NETWORK_CONFIG);
				let lan_devices = [];
				for (let n in networks)
					if (type(n?.device) == 'string' && length(n.device))
						push(lan_devices, n.device);
				let sopts = {};
				for (let k in keys(opts))
					sopts[k] = opts[k];
				sopts.lan_devices = lan_devices;
				let members = map(dns_profiles(config), (p) => ({ id: p.id, dns: p.dns, macs: p.macs ?? [] }));
				sopts.before_write = () => dns_clients_pending() || atomic_write(DNS_CLIENTS_MARKER, '1', 0o600);
				out = adguard.sync_members(members, sopts);
				delete out.ids;
				if (out.conflicts) out.conflicts = slice(out.conflicts, 0, 10);
				if (out.failures) out.failures = slice(out.failures, 0, 10);
				if (out.waiting === true && out.synced === true && !out.error) {
					out.state = 'waiting';
					out.error = 'waiting';
					out.message = 'Waiting for the device to get an address before DNS filtering can apply.';
				} else {
					out.state = out.synced === true ? 'ok' : 'failed';
				}
				if (out.state != 'ok' && out.state != 'waiting' && !out.error)
					out.error = !out.installed ? 'not_installed' : (!out.paired ? 'not_paired' : 'failed');
			}
		}
		out.schema = 1;
		out.ok = out.state == 'ok' || out.state == 'off';
		out.wanted = wanted;
		out.generation = gen;
		out.updated = now;
		out.last_attempt = now;
		if (out.ok) out.last_ok = now;
		dns_state_write(out);
		result = out;
	} catch (e) {
		result = { ok: false, error: 'exception' };
	}
	lock.close();
	return result;
};

export function dns_cleanup(opts) {
	let marker_set = false;
	try {
		if (ensure_runtime_dir())
			marker_set = atomic_write(DNS_REMOVAL_MARKER, '1', 0o600);
	} catch (e) { marker_set = false; }
	let lock = null;
	for (let i = 0; i < 5; i++) {
		lock = ensure_runtime_dir() && fs.open(DNS_LOCK_PATH, 'we');
		if (lock && lock.lock('xn'))
			break;
		if (lock) { lock.close(); lock = null; }
		if (i < 4)
			system([ 'sleep', '1' ]);
	}
	if (!lock) {
		return {
			ok: false, error: 'lock', cleaned: false, deleted: 0, preserved: 0,
			marker: marker_set
		};
	}
	let result;
	try {
		let c = dns_cleanup_clients(opts ?? {});
		result = {
			ok: c.cleaned === true,
			installed: !!c.installed, paired: !!c.paired, available: !!c.available,
			cleaned: c.cleaned === true, deleted: c.deleted ?? 0, preserved: c.preserved ?? 0,
			error: c.cleaned === true ? null :
				(c.error ?? (!c.installed ? 'not_installed' : (!c.paired ? 'not_paired' : 'failed')))
		};
	} catch (e) {
		result = { ok: false, error: 'exception', cleaned: false, deleted: 0, preserved: 0 };
	}
	lock.close();
	return result;
};

function canonical_draft(config) {
	if (config?.schema == 2) {
		let pauses = {}, allows = {}, pause_set = {}, pause_boot = {}, pause_uptime = {};
		for (let k, v in (config.pauses ?? {})) pauses[k] = v;
		for (let k, v in (config.allows ?? {})) allows[k] = v;
		for (let k, v in (config.pause_set ?? {})) pause_set[k] = v;
		for (let k, v in (config.pause_boot ?? {})) pause_boot[k] = v;
		for (let k, v in (config.pause_uptime ?? {})) pause_uptime[k] = v;
		return {
			schema: 2,
			enabled: !!config.enabled,
			people: map(config.people ?? [], (p) => ({ id: p.id, name: p.name, macs: p.macs ?? [],
				legacy_profile: p.legacy_profile ?? '', legacy_network: p.legacy_network ?? '' })),
			lists: map(config.lists ?? [], (l) => ({ id: l.id, name: l.name, builtin: l.builtin ?? '',
				preset: l.preset ?? '', apps: l.apps ?? [], domains: l.domains ?? [],
				legacy_profile: l.legacy_profile ?? '' })),
			rules: map(config.rules ?? [], (r) => ({ id: r.id, name: r.name, who: r.who, person: r.person ?? '',
				macs: r.macs ?? [], network: r.network ?? '', what: r.what, lists: r.lists ?? [],
				always: !!r.always, days: r.days ?? [], start: r.start ?? '', end: r.end ?? '',
				enabled: r.enabled !== false, legacy_profile: r.legacy_profile ?? '' })),
			pauses: pauses, allows: allows, pause_set: pause_set, pause_boot: pause_boot, pause_uptime: pause_uptime
		};
	}
	return {
		enabled: !!config.enabled,
		profiles: map(config.profiles ?? [], (p) => {
			let o = { id: p.id, name: p.name, network: p.network, scope: p.scope, macs: p.macs ?? [] };
			if (p.dns && p.dns != 'off') o.dns = p.dns;
			return o;
		}),
		windows: map(config.windows ?? [], (w) => ({ id: w.id, profile: w.profile,
			days: w.days ?? [], start: w.start, end: w.end, enabled: w.enabled !== false }))
	};
};

function fingerprint_of(draft, generation) {
	let data = sprintf('%J', { v: 1, generation, networks: sha256_file(NETWORK_CONFIG), firewall: sha256_file(FIREWALL_CONFIG), config: canonical_draft(draft) });
	return sha256_text(data);
};

export function status() {
	let ctx = load_context();
	let parsed = ctx.parsed;
	let networks = read_networks(NETWORK_CONFIG);
	let offload = offload_status();
	let gen = current_generation();
	let val = validate_config(parsed, networks, offload);
	let rt = read_runtime();
	let now = time();
	let migration = null;
	if (ctx.mode == 'legacy' && parsed.schema != 2 && length(parsed.profiles ?? [])) {
		let mp = migrate_legacy_preview(parsed, { now: now, pauses: {} });
		migration = { needed: true, ok: mp.ok, blockers: mp.blockers, notes: mp.notes };
	}
	let pausesUse = parsed.schema == 2 ? (parsed.pauses ?? {}) : {};
	let allowsUse = parsed.schema == 2 ? (parsed.allows ?? {}) : {};
	let states = evaluate(parsed, now, pausesUse, allowsUse);
	let members = device_memberships(parsed, networks, now, pausesUse, allowsUse, states);
	let warnings = map(lockout_blockers(parsed, {}), (b) => {
		let name = filter(parsed.profiles ?? [], (p) => p.id == b.profile)[0]?.name ?? b.profile;
		b.message = sprintf('%s includes %s, which belongs to %s.%s Remove it from the profile.',
			name, b.mac, b.kind == 'router' ? 'this router' : 'an enrolled access point',
			parsed.enabled === true ? ' Its restrictions still apply.' : '');
		return b;
	});
	let table = nft_list_table();
	let pauses = model_pauses_view(parsed, now);
	let allows = model_allows_view(parsed, now);
	let lt = localtime(now);
	let drift = !config_owned() || ctx.drift_extra === true;
	let boot = system([ INIT, 'enabled' ]) == 0;
	let checked = boot && !drift && val.ok && !offload.active && table.owned && !rt.last_error &&
		rt.generation == gen && rt.last_ok && now - rt.last_ok >= 0 && now - rt.last_ok < REFRESH_SECONDS &&
		members_match(table.raw, members);
	let s = {
		drift, boot, recovery: !!read_tx('parental'), checked: !!checked, allows: allows,
		migration: migration,
		present: ctx.mode != 'absent',
		enabled: parsed.enabled === true,
		generation: gen,
		config: {
			profiles: map(parsed.profiles ?? [], (p) => ({ id: p.id, name: p.name, network: p.network, scope: p.scope, macs: p.macs ?? [], dns: p.dns && p.dns != 'off' ? p.dns : '' })),
			windows: map(parsed.windows ?? [], (w) => ({ id: w.id, profile: w.profile,
				days: w.days ?? [], start: w.start, end: w.end, enabled: w.enabled !== false }))
		},
		model: parsed.schema == 2 ? {
			schema: 2, enabled: parsed.enabled === true, people: parsed.people ?? [], lists: parsed.lists ?? [],
			rules: parsed.rules ?? [], pauses: parsed.pauses ?? {}, allows: parsed.allows ?? {},
			pause_set: parsed.pause_set ?? {}, pause_boot: parsed.pause_boot ?? {}, pause_uptime: parsed.pause_uptime ?? {}
		} : null,
		dns: dns_status(parsed),
		networks: networks,
		coverage: 'network_bidirectional_device_outbound',
		active: map(states, (x) => ({ profile: x.profile, reasons: x.reasons,
			manual_expires: x.manual_expires, schedule: x.schedule })),
		paused: map(states, (x) => x.profile),
		active_networks: map(members, (x) => ({ device: x.device, profiles: x.profiles, timeout: x.timeout })),
		pauses: pauses,
		runtime: {
			last_ok: rt.last_ok, last_error: rt.last_error, active: rt.active,
			generation: rt.generation, updated: rt.updated
		},
		offload: offload,
		blockers: val.blockers,
		warnings: warnings,
		table: { exists: !!table.exists, owned: !!table.owned, error: table.error ?? null },
		cron: { present: cron_present() },
		time: now,
		clock: { hour: lt.hour, min: lt.min, wday: lt.wday % 7, mday: lt.mday, mon: lt.mon, year: lt.year }
	};
	return s;
};

export function review(args) {
	args = args ?? {};
	let ctx = load_context();
	let parsed = ctx.parsed;
	let input = type(args.config) == 'object' && args.config ? args.config : parsed;
	let enabled = args.enabled == null ? truthy(input.enabled) : truthy(args.enabled);
	let networks = read_networks(NETWORK_CONFIG);
	let offload = offload_status();
	let gen = current_generation();
	let val = validate_config(input, networks, offload, enabled);
	let view = val.config?.schema == 2 ? model_to_legacy(val.config) : val.config;
	if (!config_owned() || ctx.drift_extra === true)
		push(val.blockers, blocker('drift', 'The saved profiles changed outside EasyWRT. Nothing was overwritten.'));
	let saved = {};
	if (parsed.enabled === true || !enabled)
		for (let p in (parsed.profiles ?? [])) saved[p.id] = p.macs ?? [];
	let caller = { caller_ip: args?.caller_ip, saved };
	for (let b in lockout_blockers(view, caller)) push(val.blockers, b);
	let notices = [];
	let hasScoped = false;
	for (let p in (view.profiles ?? []))
		if (p.scope == 'person' || p.scope == 'devices') hasScoped = true;
	if (hasScoped && !arp_mac_for_ip(caller.caller_ip))
		push(notices, blocker('caller_unknown', 'The device you are using could not be identified, so it was not checked.'));
	let fp = fingerprint_of(val.config, gen);
	return {
		ok: !length(val.blockers) && fp != null,
		blockers: val.blockers,
		notices: notices,
		draft: canonical_draft(val.config),
		generation: gen,
		fingerprint: fp,
		networks: networks,
		offload: offload,
		changes: {
			was_present: ctx.mode != 'absent',
			was_enabled: parsed.enabled === true,
			will_enabled: enabled === true,
			profiles: length(view.profiles ?? []),
			windows: length(view.windows ?? [])
		}
	};
};

/* -------------------------------------------------------------------------
 * Reconciliation
 * ---------------------------------------------------------------------- */

function state_response(ok, extra) {
	let s = status();
	s.ok = ok;
	if (type(extra) == 'object' && extra) for (let k, v in extra) s[k] = v;
	return s;
};

function reconcile_model(parsed, opts) {
	opts = opts ?? {};
	let now = time();
	let rt = read_runtime();
	delete rt.pauses; delete rt.allows; delete rt.saved; delete rt.monotonic;
	if (!parsed.enabled) {
		let del = delete_table();
		if (!del.ok) {
			rt.last_error = del.error; rt.updated = now;
			write_runtime(rt);
			return { ok: false, error: del.error };
		}
		let c = cron_update(false, opts);
		if (!c.ok) {
			rt.last_error = 'cron'; rt.updated = now;
			write_runtime(rt);
			return { ok: false, error: 'cron' };
		}
		rt.last_ok = now; rt.last_error = null; rt.active = []; rt.updated = now;
		write_runtime(rt);
		spawn_dns_sync();
		return { ok: true, enabled: false };
	}
	let networks = read_networks(NETWORK_CONFIG);
	let offload = offload_status();
	let val = validate_model(parsed, networks, offload, true, true);
	if (!val.ok) {
		let code = val.blockers[0]?.code ?? 'invalid';
		if (code == 'offload') delete_table();
		if (!cron_update(true, opts).ok) code = 'cron';
		rt.last_error = code; rt.updated = now;
		write_runtime(rt);
		return { ok: false, error: code, blockers: val.blockers };
	}
	let cfg = val.config;
	let states = evaluate_model(cfg, now, cfg.pauses ?? {}, cfg.allows ?? {});
	let members = device_memberships_model(cfg, networks, now, cfg.pauses ?? {}, cfg.allows ?? {}, states);
	let applied = apply_table(members);
	if (!applied.ok) {
		if (!cron_update(true, opts).ok) {
			rt.last_error = 'cron'; rt.updated = now;
			write_runtime(rt);
			return { ok: false, error: 'cron' };
		}
		rt.last_error = applied.error; rt.updated = now;
		write_runtime(rt);
		return { ok: false, error: applied.error, detail: applied.detail };
	}
	let c = cron_update(true, opts);
	if (!c.ok) {
		delete_table();
		rt.last_error = 'cron'; rt.updated = now;
		write_runtime(rt);
		return { ok: false, error: 'cron' };
	}
	rt.last_ok = now; rt.last_error = null; rt.active = map(states, (x) => x.profile);
	rt.generation = current_generation();
	rt.updated = now;
	if (!write_runtime(rt)) return { ok: false, error: 'runtime' };
	if (opts.sync === 'always' || (opts.sync !== 'never' && dns_sync_needed()))
		spawn_dns_sync();
	return { ok: true, enabled: true, active: rt.active };
};

function reconcile_inner(parsed, opts) {
	opts = opts ?? {};
	if (parsed?.schema == 2) return reconcile_model(parsed, opts);
	let now = time();
	let rt = read_runtime();
	if (!parsed.enabled) {
		let del = delete_table();
		if (!del.ok) {
			rt.last_error = del.error; rt.updated = now;
			write_runtime(rt);
			return { ok: false, error: del.error };
		}
		let c = cron_update(false, opts);
		if (!c.ok) {
			rt.last_error = 'cron'; rt.updated = now;
			write_runtime(rt);
			return { ok: false, error: 'cron' };
		}
		rt.last_ok = now; rt.last_error = null; rt.active = []; rt.updated = now;
		write_runtime(rt);
		spawn_dns_sync();
		return { ok: true, enabled: false };
	}
	let networks = read_networks(NETWORK_CONFIG);
	let offload = offload_status();
	let val = validate_config(parsed, networks, offload, true, true);
	if (!val.ok) {
		let code = val.blockers[0]?.code ?? 'invalid';
		if (code == 'offload') delete_table();
		if (!cron_update(true, opts).ok) code = 'cron';
		rt.last_error = code; rt.updated = now;
		write_runtime(rt);
		return { ok: false, error: code, blockers: val.blockers };
	}
	let ov = legacy_runtime_overrides(now);
	let states = evaluate(val.config, now, ov.pauses, ov.allows);
	let members = device_memberships(val.config, networks, now, ov.pauses, ov.allows, states);
	let applied = apply_table(members);
	if (!applied.ok) {
		if (!cron_update(true, opts).ok) {
			rt.last_error = 'cron'; rt.updated = now;
			write_runtime(rt);
			return { ok: false, error: 'cron' };
		}
		rt.last_error = applied.error; rt.updated = now;
		write_runtime(rt);
		return { ok: false, error: applied.error, detail: applied.detail };
	}
	let c = cron_update(true, opts);
	if (!c.ok) {
		delete_table();
		rt.last_error = 'cron'; rt.updated = now;
		write_runtime(rt);
		return { ok: false, error: 'cron' };
	}
	rt.last_ok = now; rt.last_error = null; rt.active = map(states, (x) => x.profile);
	rt.generation = current_generation();
	rt.updated = now;
	if (!write_runtime(rt)) return { ok: false, error: 'runtime' };
	if (opts.sync === 'always' || (opts.sync !== 'never' && dns_sync_needed()))
		spawn_dns_sync();
	return { ok: true, enabled: true, active: rt.active };
};

function reconcile_effective(ctx, opts) {
	if (ctx.mode == 'legacy' && ctx.parsed?.schema != 2) return reconcile_inner(ctx.parsed, opts ?? {});
	return reconcile_model(ctx.parsed, opts ?? {});
};

function cleanup_disabled() {
	let d = delete_table();
	if (!d.ok) return d;
	/* keep the minute check until the AdGuard Home clients are gone; reconcile() drops it */
	if (!cron_update(dns_clients_pending()).ok) return { ok: false, error: 'cron' };
	if (!clear_runtime().ok) return { ok: false, error: 'runtime' };
	spawn_dns_sync();
	return { ok: true };
};

function set_boot(enabled) {
	if ((system([ INIT, 'enabled' ]) == 0) == enabled) return true;
	return system([ INIT, enabled ? 'enable' : 'disable' ]) == 0;
};

function rollback_files(tx) {
	let cur = current_generation();
	if (cur != tx.after && cur != tx.generation) return { ok: false, error: 'drift' };
	if (tx.snapshot) {
		let rr = restore_snapshot('parental', tx.snapshot);
		if (!rr.ok) return { ok: false, error: rr.error ?? 'restore' };
	}
	let fix = function(path, had) {
		let st = fs.lstat(path);
		if (!had) {
			if (!st) return true;
			if (st.type != 'file' || !fs.unlink(path)) return false;
			return true;
		}
		if (!st || st.type != 'file' || !fs.chmod(path, 0o600)) return false;
		return true;
	};
	if (!fix(PEOPLE_PATH, tx.had_people) || !fix(CONFIG_PATH, tx.had_v1)) return { ok: false, error: 'rollback' };
	if (tx.had_runtime != null) {
		if (tx.had_runtime && type(tx.runtime_raw) == 'string') {
			if (!ensure_runtime_dir() || !atomic_write(RUNTIME_PATH, tx.runtime_raw, 0o600)) return { ok: false, error: 'rollback' };
		} else if (!tx.had_runtime) {
			let rs = fs.lstat(RUNTIME_PATH);
			if (rs && (rs.type != 'file' || !fs.unlink(RUNTIME_PATH))) return { ok: false, error: 'rollback' };
		}
	}
	return { ok: true };
};

function restore_after_failure(tx, backup, backup_existed, error, before) {
	let rb = rollback_files(tx);
	if (!rb.ok) return false;
	if (!backup_existed && fs.lstat(backup)) { try { fs.unlink(backup); } catch (e) {} }
	let ctx = load_context();
	let on = tx.boot && ctx.parsed?.enabled === true;
	let restored = set_boot(on);
	if (restored && !tx.had_runtime) restored = write_runtime(before);
	if (restored && on) {
		let rr = reconcile_effective(ctx, {});
		if (!rr.ok) {
			let st = nft_list_table();
			restored = error == 'nft_validate' && (!st.exists || st.owned) && cron_present();
		}
	} else if (restored && error != 'collision') restored = cleanup_disabled().ok;
	if (restored && tx.had_runtime && type(tx.runtime_raw) == 'string')
		restored = ensure_runtime_dir() && atomic_write(RUNTIME_PATH, tx.runtime_raw, 0o600);
	return !!restored;
};

function keep_before(path, text) {
	if (text == null || fs.lstat(path)) return true;
	return !!atomic_write(path, text, 0o600);
}

function log_notice(msg) {
	system([ 'logger', '-t', 'easywrt-parental', msg ]);
};

function save_model_files(model, gen, oldV1, oldPeople, opts) {
	opts = opts ?? {};
	model = clone_doc(model);
	normalize_pending_pauses(model, time());
	let before = read_runtime();
	let v1Text = v1_from_model(model), v1Hash = sha256_text(v1Text);
	let peopleText = render_people_text(model, v1Text), after = sha256_text(peopleText);
	if (length(v1Text) > MAX_CONFIG || length(peopleText) > MAX_CONFIG) return { ok: false, error: 'config_size' };
	if (!after || !config_owned() || current_generation() !== gen) return { ok: false, error: 'drift' };
	if (read_tx('parental')) return { ok: false, error: 'recovery' };
	dns_clear_removal();
	let paths = [];
	if (oldV1 != null) push(paths, CONFIG_PATH);
	if (oldPeople != null) push(paths, PEOPLE_PATH);
	let rst = fs.lstat(RUNTIME_PATH);
	let had_runtime = !!(rst && rst.type == 'file');
	let runtime_raw = had_runtime ? read_private(RUNTIME_PATH, 8192) : null;
	let snap = length(paths) ? snapshot('parental', opts.label ?? 'before edit', paths) : { ok: true };
	if (!snap.ok) return { ok: false, error: 'snapshot' };
	let tx = { generation: gen, snapshot: snap.id, after: after, after_v1: v1Hash,
		had_v1: oldV1 != null, had_people: oldPeople != null, had_runtime: had_runtime, runtime_raw: runtime_raw,
		boot: system([ INIT, 'enabled' ]) == 0 };
	if (!begin_tx('parental', tx).ok) {
		if (snap.id) delete_snapshot('parental', snap.id);
		return { ok: false, error: 'tx' };
	}
	let backup = CONFIG_PATH + '.v1', backup_existed = !!fs.lstat(backup);
	let error = null;
	if (current_generation() !== gen || !atomic_write(PEOPLE_PATH, peopleText, 0o600)) error = 'write';
	else if (current_generation() !== after || !atomic_write(CONFIG_PATH, v1Text, 0o600)) error = 'write';
	else if (sha256_file(CONFIG_PATH) !== v1Hash || sha256_file(PEOPLE_PATH) !== after) error = 'drift';
	else {
		if (!opts.skip_reconcile) {
			let result = model.enabled ? reconcile_model(model, { sync: 'always' }) : cleanup_disabled();
			if (!result.ok) error = result.error;
		}
		if (!error && opts.backup && oldV1 != null && !backup_existed) {
			if (!atomic_write(backup, oldV1, 0o600)) error = 'backup';
		}
		if (!error && opts.before_v1 && oldV1 != null && !fs.lstat(CONFIG_PATH + '.before')) {
			if (!keep_before(CONFIG_PATH + '.before', oldV1)) error = 'backup';
			else log_notice('kept the previous old config as ' + CONFIG_PATH + '.before');
		}
		if (!error && opts.before_people && oldPeople != null && !fs.lstat(PEOPLE_PATH + '.before')) {
			if (!keep_before(PEOPLE_PATH + '.before', oldPeople)) error = 'backup';
			else log_notice('kept the previous people config as ' + PEOPLE_PATH + '.before');
		}
		if (!error && !set_boot(model.enabled)) error = 'startup';
		if (!error && !write_state(after, model.enabled)) error = 'state';
	}
	if (error) {
		if (!restore_after_failure(tx, backup, backup_existed, error, before))
			return { ok: false, error: error, rollback: 'failed' };
	}
	if (!finish_tx('parental').ok) return { ok: false, error: 'recovery' };
	if (snap.id) delete_snapshot('parental', snap.id);
	if (error) return { ok: false, error: error, rollback: 'restored' };
	return state_response(true, opts.extra ?? null);
};

function locked(fn, allow_removal) {
	let lock = ensure_runtime_dir() && fs.open(RUNTIME_DIR, 're');
	if (!lock || !lock.lock('x')) {
		if (lock) lock.close();
		return { ok: false, error: 'lock' };
	}
	let result;
	if (!allow_removal && removal_busy()) result = { ok: false, error: 'lock' };
	else try { result = fn(); }
	catch (e) { result = { ok: false, error: 'exception', detail: '' + e }; }
	lock.close();
	return result;
};

function prepare_save_config(config, oldParsed, rt) {
	let model;
	if (config?.schema == 2 && type(config.rules) == 'array' && type(config.people) == 'array') {
		model = clone_doc(config);
		let refs = {};
		for (let p in (model.people ?? [])) if (p.legacy_profile) refs[p.legacy_profile] = true;
		for (let l in (model.lists ?? [])) if (l.legacy_profile) refs[l.legacy_profile] = true;
		for (let r in (model.rules ?? [])) if (r.legacy_profile) refs[r.legacy_profile] = true;
		let oldProfiles = type(config.legacy_profiles) == 'array' ? config.legacy_profiles : (oldParsed?.legacy_profiles ?? []);
		let oldWindows = type(config.legacy_windows) == 'array' ? config.legacy_windows : (oldParsed?.legacy_windows ?? []);
		model.legacy_profiles = filter(oldProfiles, (lp) => refs[lp.id] === true);
		model.legacy_windows = filter(oldWindows, (w) => refs[w.profile] === true && !!filter(model.rules ?? [], (r) =>
			r.legacy_profile == w.profile && !r.always && r.what == 'internet' &&
			join(',', r.days ?? []) == join(',', w.days ?? []) && r.start == w.start && r.end == w.end &&
			(r.enabled !== false) == (w.enabled !== false)).length);
	} else {
		if (oldParsed?.schema == 2) {
			let extra = false;
			for (let p in (oldParsed.people ?? [])) if (!p.legacy_profile) extra = true;
			for (let l in (oldParsed.lists ?? [])) if (!l.legacy_profile) extra = true;
			for (let r in (oldParsed.rules ?? [])) if (!r.legacy_profile) extra = true;
			if (extra) return null;
		}
		let legacyRt = legacy_runtime_overrides(rt?._wall ?? time());
		model = legacy_to_model(config, { now: rt?._wall ?? time(), pauses: legacyRt.pauses, allows: legacyRt.allows });
		model.legacy_profiles = clone_doc(config.profiles ?? oldParsed?.legacy_profiles ?? []);
		model.legacy_windows = clone_doc(config.windows ?? oldParsed?.legacy_windows ?? []);
	}
	if (oldParsed?.schema == 2) {
		model.pauses = clone_doc(oldParsed.pauses ?? {});
		model.allows = clone_doc(oldParsed.allows ?? {});
		model.pause_set = clone_doc(oldParsed.pause_set ?? {});
		model.pause_boot = clone_doc(oldParsed.pause_boot ?? {});
		model.pause_uptime = clone_doc(oldParsed.pause_uptime ?? {});
	} else {
		model.pause_set = {}; model.pause_boot = {}; model.pause_uptime = {};
	}
	return model;
};

function save_policy(config, gen) {
	let ctx = load_context();
	let oldV1 = ctx.v1Raw, oldPeople = ctx.peopleRaw, oldParsed = ctx.parsed;
	let turningOff = config?.enabled === false;
	let keepV1 = turningOff && config?.schema != 2 && oldPeople == null && ctx.mode == 'legacy' && oldParsed?.schema != 2;
	if (keepV1) {
		let before = read_runtime();
		let text = render_legacy_v1(config), after = sha256_text(text);
		if (!after || !config_owned() || current_generation() !== gen) return { ok: false, error: 'drift' };
		if (read_tx('parental')) return { ok: false, error: 'recovery' };
		dns_clear_removal();
		let snap = oldV1 == null ? { ok: true } : snapshot('parental', 'before edit', [ CONFIG_PATH ]);
		if (!snap.ok) return { ok: false, error: 'snapshot' };
		let tx = { generation: gen, snapshot: snap.id, after: after, had_v1: oldV1 != null, had_people: false,
			boot: system([ INIT, 'enabled' ]) == 0 };
		if (!begin_tx('parental', tx).ok) {
			if (snap.id) delete_snapshot('parental', snap.id);
			return { ok: false, error: 'tx' };
		}
		let backup = CONFIG_PATH + '.v1', backup_existed = !!fs.lstat(backup);
		let error = null;
		if (current_generation() !== gen || !atomic_write(CONFIG_PATH, text, 0o600)) error = 'write';
		else if (current_generation() !== after) error = 'drift';
		else {
			let result = cleanup_disabled();
			if (!result.ok) error = result.error;
			else if (oldV1 != null && oldParsed?.schema != 2 && length(oldParsed?.profiles ?? []) && !backup_existed) {
				if (!atomic_write(backup, oldV1, 0o600)) error = 'backup';
			}
			if (!error && !set_boot(false)) error = 'startup';
			if (!error && !write_state(after, false)) error = 'state';
		}
		if (error && error != 'write') {
			if (!restore_after_failure(tx, backup, backup_existed, error, before))
				return { ok: false, error: error, rollback: 'failed' };
		}
		if (!finish_tx('parental').ok) return { ok: false, error: 'recovery' };
		if (snap.id) delete_snapshot('parental', snap.id);
		if (error) return { ok: false, error: error, rollback: 'restored' };
		return state_response(true);
	}
	config = prepare_save_config(config, oldParsed, read_runtime());
	if (!config) return { ok: false, error: 'v2_config' };
	if (!turningOff) {
		let val = validate_model(config, read_networks(NETWORK_CONFIG), offload_status(), config.enabled === true, false);
		if (!val.ok) return { ok: false, error: val.blockers[0]?.code ?? 'invalid', blockers: val.blockers };
		config = val.config;
	} else {
		config.pause_set = config.pause_set ?? {};
		config.pause_boot = config.pause_boot ?? {};
		config.pause_uptime = config.pause_uptime ?? {};
	}
	let backup = oldPeople == null && oldV1 != null && ctx.mode == 'legacy' && oldParsed?.schema != 2 && length(oldParsed?.profiles ?? []) > 0;
	return save_model_files(config, gen, oldV1, oldPeople, { label: 'before edit', backup: backup });
};

export function apply(args) {
	if (args?.confirm !== true) return { ok: false, error: 'confirm' };
	let notices = [];
	let result = locked(function() {
		let r = review(args);
		notices = r.notices ?? [];
		if (!r.ok) return { ok: false, error: r.blockers[0]?.code ?? 'hash', blockers: r.blockers };
		if (r.fingerprint !== args.fingerprint) return { ok: false, error: 'stale' };
		return save_policy(r.draft, r.generation);
	});
	if (result.ok && result.enabled) system([ INIT, 'start' ]);
	if (result.ok && length(notices)) result.notices = notices;
	return result;
};

export function disable(args) {
	if (args?.confirm !== true) return { ok: false, error: 'confirm' };
	return locked(function() {
		let ctx = load_context();
		if (!config_owned() || ctx.drift_extra === true) return { ok: false, error: 'drift' };
		if (ctx.mode == 'absent') return state_response(true);
		let config = clone_doc(ctx.parsed);
		config.enabled = false;
		return save_policy(config, current_generation());
	});
};

function parse_minutes(v) {
	let s = '' + (v ?? '');
	if (!match(s, /^[0-9]{1,4}$/)) return null;
	let n = int(s, 10);
	if (n < 1 || n > MAX_PAUSE_MINUTES) return null;
	return n;
};

function override(args, mode) {
	if (args?.confirm !== true) return { ok: false, error: 'confirm' };
	let raw = args.target || args.profile;
	if (!valid_target(raw)) return { ok: false, error: 'profile' };
	let isAllow = mode == 'allow';
	let minutes;
	if (isAllow) {
		minutes = parse_minutes(args.minutes ?? 60);
		if (minutes == null) return { ok: false, error: 'minutes' };
	} else {
		minutes = (mode != 'pause' && !args.minutes) ? 0 : parse_minutes(args.minutes ?? 60);
		if (minutes == null) return { ok: false, error: 'minutes' };
	}
	return locked(function() {
		let ctx = load_context();
		if (!config_owned() || ctx.drift_extra === true) return { ok: false, error: 'drift' };
		let config = clone_doc(ctx.parsed);
		if (!config.enabled || system([ INIT, 'enabled' ]) != 0) return { ok: false, error: 'not_enabled' };
		if (config.schema != 2) {
			let mp = migrate_legacy_preview(config, { now: time(), pauses: {} });
			if (!mp.ok) return { ok: false, error: mp.blockers[0]?.code ?? 'invalid', blockers: mp.blockers };
			config = clone_doc(mp.model);
		}
		let key = null, keys = [], pseudo = null;
		let addKey = function(k) {
			if (type(k) != 'string' || !length(k)) return;
			if (index(keys, k) < 0) push(keys, k);
		};
		let personPseudo = function(person, k) {
			return { id: k, name: person.name, network: person.legacy_network ?? '',
				scope: person.legacy_network ? 'devices' : 'person', macs: person.macs ?? [] };
		};
		let rulePseudo = function(rule, k) {
			let p = rule.who == 'person' ? filter(config.people ?? [], (x) => x.id == rule.person)[0] : null;
			return { id: k, name: rule.name, network: (rule.who == 'network' || rule.who == 'devices') ? rule.network : (p?.legacy_network ?? ''),
				scope: rule.who == 'network' ? 'network' : (rule.who == 'person' ? (p?.legacy_network ? 'devices' : 'person') : 'devices'),
				macs: rule.who == 'devices' ? (rule.macs ?? []) : (p?.macs ?? []) };
		};
		let pref = '', bare = raw;
		let pm = match(raw, /^(person|rule):(.+)$/);
		if (pm) { pref = pm[1]; bare = pm[2]; }
		if (pref == 'person') {
			let person = filter(config.people ?? [], (x) => x.id == bare)[0];
			if (!person) return { ok: false, error: 'not_found' };
			key = 'person:' + person.id; addKey(key); pseudo = personPseudo(person, key);
		} else if (pref == 'rule') {
			let rule = filter(config.rules ?? [], (x) => x.id == bare)[0];
			if (!rule) return { ok: false, error: 'not_found' };
			key = 'rule:' + rule.id; addKey(key); pseudo = rulePseudo(rule, key);
		} else {
			let lp = filter(config.legacy_profiles ?? [], (x) => x.id == raw)[0];
			let person = lp ? filter(config.people ?? [], (x) => x.legacy_profile == raw)[0] : null;
			let rules = lp && !person ? filter(config.rules ?? [], (x) => x.legacy_profile == raw) : [];
			if (lp && person) {
				key = 'person:' + person.id; addKey(key); pseudo = personPseudo(person, key);
			} else if (lp && length(rules)) {
				for (let r in rules) addKey('rule:' + r.id);
				let synth = filter(rules, (r) => r.who != 'person' && r.what == 'internet' && r.always && r.enabled === false)[0];
				key = 'rule:' + (synth ?? rules[0]).id;
				pseudo = rulePseudo(synth ?? rules[0], key);
			} else {
				let pp = filter(config.people ?? [], (x) => x.id == raw)[0];
				let rr = filter(config.rules ?? [], (x) => x.id == raw)[0];
				if (pp) { key = 'person:' + pp.id; addKey(key); pseudo = personPseudo(pp, key); }
				else if (rr) { key = 'rule:' + rr.id; addKey(key); pseudo = rulePseudo(rr, key); }
				else return { ok: false, error: 'not_found' };
			}
		}
		if (mode == 'pause') {
			let blockers = lockout_blockers({ profiles: [ pseudo ] }, { caller_ip: args.caller_ip });
			if (length(blockers))
				return { ok: false, error: 'protected_device', blockers: blockers };
		}
		if (config.schema != 2) return { ok: false, error: 'invalid' };
		config.pauses = config.pauses ?? {};
		config.allows = config.allows ?? {};
		config.pause_set = config.pause_set ?? {};
		config.pause_boot = config.pause_boot ?? {};
		config.pause_uptime = config.pause_uptime ?? {};
		if (!isAllow && !(mode == 'resume' && minutes > 0)) for (let k in keys) { delete config.pauses[k]; delete config.pause_set[k]; delete config.pause_boot[k]; delete config.pause_uptime[k]; }
		for (let k in keys) delete config.allows[k];
		let now = time();
		if (minutes) {
			if (mode == 'pause') {
				if (now < 1577836800) {
					config.pauses[key] = 0;
					config.pause_set[key] = -(minutes * 60);
					config.pause_boot[key] = current_boot_id();
					config.pause_uptime[key] = up_secs();
				} else {
					config.pauses[key] = now + minutes * 60;
					config.pause_set[key] = now;
					delete config.pause_boot[key];
					delete config.pause_uptime[key];
				}
			} else {
				for (let k in keys) config.allows[k] = now + minutes * 60;
			}
		}
		let gen = current_generation();
		let backup = ctx.peopleRaw == null && ctx.v1Raw != null && ctx.mode == 'legacy' && ctx.parsed?.schema != 2 && length(ctx.parsed?.profiles ?? []) > 0;
		let rr = save_model_files(config, gen, ctx.v1Raw, ctx.peopleRaw, { label: 'before ' + mode, backup: backup });
		if (!rr.ok) return { ok: false, error: rr.error, rollback: rr.rollback ?? 'unverified' };
		let s = state_response(true);
		s.still_paused = false;
		for (let k in keys) if (s.pauses && type(s.pauses[k]) == 'int' && s.pauses[k] > time()) s.still_paused = true;
		return s;
	});
};

export function pause(args) { return override(args, 'pause'); };
export function resume(args) { return override(args, 'resume'); };
export function allow(args) { return override(args, 'allow'); };

export function recover() {
	return locked(function() {
		let tx = read_tx('parental'), gen = current_generation();
		let st = read_state();
		if (tx && gen === tx.after && gen !== st?.generation && gen !== st?.model_generation) {
			let rb = rollback_files(tx);
			if (!rb.ok) return rb;
		}
		if (!config_owned()) return { ok: false, error: 'drift' };
		let ctx = load_context();
		if (ctx.drift_extra === true) return { ok: false, error: 'drift' };
		if (ctx.mode == 'absent') {
			if (tx && !finish_tx('parental').ok) return { ok: false, error: 'recovery' };
			if (tx?.snapshot) delete_snapshot('parental', tx.snapshot);
			return state_response(true);
		}
		let parsed = ctx.parsed;
		let boot = system([ INIT, 'enabled' ]) == 0;
		if (!tx && parsed.enabled && !boot)
			return { ok: false, error: 'not_enabled' };
		let active = !!parsed.enabled && (!tx || current_generation() != tx.generation || tx.boot || boot);
		let result = active ? reconcile_effective(ctx, { sync: 'always' }) : cleanup_disabled();
		if (!result.ok) return result;
		if (!set_boot(active)) return { ok: false, error: 'startup' };
		if (tx && !finish_tx('parental').ok) return { ok: false, error: 'recovery' };
		if (tx?.snapshot) delete_snapshot('parental', tx.snapshot);
		return state_response(true);
	});
};

function migrate_model(oldRaw, model, gen) {
	let hadProfiles = false;
	let oldParsed = parse_config_text(oldRaw ?? '');
	if (oldParsed?.schema != 2 && length(oldParsed?.profiles ?? [])) hadProfiles = true;
	return save_model_files(model, gen, oldRaw, null, { label: 'before migration', backup: hadProfiles, extra: { migrated: true } });
};

export function reconcile() {
	if (read_tx('parental')) {
		let r = recover();
		if (r.ok) return r;
	}
	return locked(function() {
		if (!config_owned()) return { ok: false, error: 'drift' };
		let ctx = load_context();
		if (ctx.mode == 'absent') return { ok: true, present: false };
		if (system([ INIT, 'enabled' ]) != 0) {
			if (dns_clients_pending()) {
				if (dns_sync_needed()) spawn_dns_sync();
			} else if (cron_present() && !cron_update(false).ok)
				return { ok: false, error: 'cron' };
			return { ok: true, enabled: false };
		}
		if (ctx.mode == 'model' && ctx.parsed?.schema == 2) {
			if (ctx.rewriteV1) {
				return save_model_files(ctx.parsed, current_generation(), ctx.v1Raw, ctx.peopleRaw,
					{ label: 'before rewrite', before_v1: true });
			}
			let now = time();
			let work = clone_doc(ctx.parsed);
			if (now >= 1577836800 && normalize_pending_pauses(work, now)) {
				let rr = save_model_files(work, current_generation(), ctx.v1Raw, ctx.peopleRaw,
					{ label: 'before clock sync', skip_reconcile: true });
				if (!rr.ok) return { ok: false, error: rr.error, rollback: rr.rollback ?? 'unverified' };
				ctx.parsed = work;
			}
		}
		if (ctx.mode == 'import') {
			let val = validate_model(ctx.parsed, read_networks(NETWORK_CONFIG), offload_status(), ctx.parsed.enabled === true, false);
			if (!val.ok) return { ok: false, error: val.blockers[0]?.code ?? 'invalid', blockers: val.blockers };
			return save_model_files(val.config, current_generation(), ctx.v1Raw, ctx.peopleRaw,
				{ label: 'before import', before_people: true });
		}
		if (ctx.mode == 'mixed') return { ok: false, error: 'drift' };
		let parsed = ctx.parsed;
		if (ctx.mode == 'legacy' && parsed.schema != 2 && length(parsed.profiles ?? [])) {
			let mp = migrate_legacy_preview(parsed, { now: time(), pauses: {} });
			if (!mp.ok) {
				let legacy = reconcile_inner(parsed, {});
				if (legacy.ok) return legacy;
				return { ok: false, error: mp.blockers[0]?.code ?? legacy.error ?? 'invalid', blockers: mp.blockers };
			}
			let mr = migrate_model(ctx.v1Raw, mp.model, sha256_file(CONFIG_PATH));
			if (mr.ok) return mr;
			if (mr.error != 'nft_validate') {
				let legacy = reconcile_inner(parsed, {});
				if (legacy.ok) return legacy;
			}
			return mr;
		}
		return reconcile_effective(ctx, {});
	});
};

export function start() { return reconcile(); };

export function stop() {
	return locked(function() {
		if (!fs.lstat(STATE_PATH) && !fs.lstat(CONFIG_PATH) && !fs.lstat(PEOPLE_PATH) && !fs.lstat(RUNTIME_PATH) && !cron_present())
			return { ok: true, stopped: true };
		let d = delete_table();
		if (!d.ok) return { ok: false, error: 'stop_failed', failures: [ d.error ?? 'table' ] };
		let c = cron_update(false, {});
		if (!c.ok) return { ok: false, error: 'stop_failed', failures: [ 'cron' ] };
		let cr = clear_runtime();
		if (!cr.ok) return { ok: false, error: 'stop_failed', failures: [ 'runtime' ] };
		return { ok: true, stopped: true };
	}, true);
};

export const _test = {
	CONFIG_PATH, PEOPLE_PATH, STATE_DIR, STATE_PATH, RUNTIME_DIR, RUNTIME_PATH, BATCH_PATH,
	HELPER_PATH, CRON_TAG, CRONTAB_PATH, CRONTAB_LOCK, TABLE
};
