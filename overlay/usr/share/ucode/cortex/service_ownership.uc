// cortex.service_ownership: durable ownership, transaction and backup state
// for the AdGuard Home and uSteer add-ons.
//
// State is advisory metadata only; it never contains credentials, config
// contents or service output. Existing saved EasyWRT accounts are recorded
// by detect_adguard() as a fact, not as proof of ownership. Only an explicit
// set_service() after new-install/import consent may store mode "managed".
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';

export const SERVICES = [ 'adguard', 'usteer', 'sqm', 'parental', 'autorate' ];
export const STATE_PATH = '/etc/easywrt/service-ownership.json';
export const BACKUP_ROOT = '/etc/easywrt/backups';
export const TX_DIR = '/etc/easywrt/transactions';
export const ALLOWED_PREFIXES = [ '/etc/config/', '/etc/adguardhome/', '/etc/easywrt-protection/' ];

const SCHEMA = 1;
const MAX_STATE = 65536;
const MAX_TX = 65536;
const MAX_MANIFEST = 65536;
const MAX_SNAPSHOT_FILE = 16 * 1024 * 1024;
const MAX_SNAPSHOT_FILES = 64;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const SECRET_KEY_RE = /pass(word|wd)?|secret|token|credential|authorization|private_?key|api_?key/i;
const SHA_TOOLS = [
	[ '/sbin/sha256sum', '' ],
	[ '/usr/bin/sha256sum', '' ],
	[ '/bin/sha256sum', '' ],
	[ '/usr/bin/shasum', '-a 256 ' ]
];
let tmp_seq = 0;

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function dirname(path) {
	let d = replace(path, /\/[^\/]*$/, '');
	return d === '' ? '/' : d;
}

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
}

function private_dir(path) {
	let st = fs.lstat(path);
	if (!st || st.type != 'directory' || (st.mode & 0o077)) return false;
	let parent = fs.lstat(dirname(path));
	return !!(parent && parent.type == 'directory' && parent.uid == st.uid);
}

function private_file_stat(path, max) {
	let st = fs.lstat(path);
	if (!st || st.type != 'file' || st.nlink != 1 || (st.mode & 0o077) || st.size > max) return null;
	let parent = fs.lstat(dirname(path));
	if (!parent || parent.type != 'directory' || parent.uid != st.uid) return null;
	return st;
}

function read_private(path, max) {
	if (!private_file_stat(path, max)) return null;
	try { return fs.readfile(path, max); } catch (e) { return null; }
}

// shortcut: ucode fs exposes no fsync(), so durability relies on flush+rename;
// revisit if fs gains fsync.
function atomic_write(path, data, mode) {
	let dir = dirname(path);
	if (!ensure_dir(dir, 0o700)) return false;
	let dst = fs.lstat(dir);
	if (!dst || dst.type != 'directory') return false;
	for (let attempt = 0; attempt < 8; attempt++) {
		let tmp = path + '.tmp.' + time() + '.' + (tmp_seq++);
		if (fs.lstat(tmp)) continue;
		let f = fs.open(tmp, 'wx', mode);
		if (!f) continue;
		let ok = f.write(data) == length(data);
		if (ok) f.flush();
		f.close();
		if (!ok || !fs.chmod(tmp, mode)) { fs.unlink(tmp); return false; }
		let existing = fs.lstat(path);
		if (existing && existing.type != 'file') { fs.unlink(tmp); return false; }
		if (!fs.rename(tmp, path)) { fs.unlink(tmp); return false; }
		return true;
	}
	return false;
}

function sh(cmd) {
	let p = fs.popen(cmd, 'r');
	let out = p ? p.read('all') : '';
	let rc = p ? p.close() : 1;
	return { out: out ?? '', rc: rc ?? 1 };
}

export function sha256_file(path) {
	for (let tool in SHA_TOOLS) {
		if (!fs.access(tool[0], 'x')) continue;
		let r = sh(tool[0] + ' ' + tool[1] + shq(path) + ' 2>/dev/null');
		if (r.rc != 0) continue;
		let token = split(trim(r.out), /\s+/)[0];
		if (token && match(token, SHA_RE)) return token;
	}
	return null;
};

// Keep draft text out of the shell and avoid named scratch files.
export function sha256_text(text) {
	let f = fs.mkstemp();
	if (!f) return null;
	let fd = (fs.access('/proc/self/fd') ? '/proc/self/fd/' : '/dev/fd/') + f.fileno();
	let digest = f.write(text) == length(text) && f.seek(0) ? sha256_file(fd) : null;
	f.close();
	return digest;
};

function safe_name(name) {
	return type(name) == 'string' && match(name, NAME_RE);
}

function safe_id(id) {
	return type(id) == 'string' && match(id, ID_RE);
}

function valid_service(name) {
	return type(name) == 'string' && name in SERVICES;
}

function sanitize_label(label) {
	if (type(label) != 'string') return 'snapshot';
	let s = replace(label, /[^A-Za-z0-9 _.:-]/g, ' ');
	s = trim(replace(s, /\s+/g, ' '));
	if (!length(s)) s = 'snapshot';
	return substr(s, 0, 80);
}

function valid_path(path) {
	if (type(path) != 'string' || length(path) < 2 || length(path) > 512) return false;
	if (!match(path, /^\/[A-Za-z0-9._@+:-]+(\/[A-Za-z0-9._@+:-]+)*$/)) return false;
	let prefix = null;
	for (let p in ALLOWED_PREFIXES)
		if (substr(path, 0, length(p)) == p && length(path) > length(p)) { prefix = p; break; }
	if (!prefix) return false;
	for (let part in split(path, '/'))
		if (part == '.' || part == '..') return false;
	return true;
}

function detect_adguard_listener(config) {
	let text = null;
	try { text = fs.readfile(config, 524288); } catch (e) {}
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
		found = { host: a[1] == '0.0.0.0' ? '127.0.0.1' : a[1], port };
	}
	return invalid ? null : found;
}

export function detect_adguard() {
	const config = '/etc/adguardhome/adguardhome.yaml';
	const init = '/etc/init.d/adguardhome';
	const binary = '/usr/bin/AdGuardHome';
	const account_path = '/etc/easywrt-protection/access.json';
	let config_present = fs.lstat(config) != null;
	let init_present = !!fs.access(init, 'x');
	let binary_present = !!fs.access(binary, 'x');
	let service = init_present || binary_present;
	let acct = fs.lstat(account_path);
	return {
		present: !!(config_present || service),
		config: config_present,
		service,
		init: init_present,
		binary: binary_present,
		account: !!(acct && acct.type == 'file'),
		listener: detect_adguard_listener(config)
	};
};

function uci_value(raw) {
	let s = trim(raw ?? '');
	if (length(s) >= 2 && ((substr(s, 0, 1) == "'" && substr(s, -1) == "'") ||
	    (substr(s, 0, 1) == '"' && substr(s, -1) == '"')))
		return substr(s, 1, length(s) - 2);
	return s;
}

function dawn_conflict() {
	const path = '/etc/config/dawn';
	if (fs.lstat(path) == null) return false;
	let text;
	try { text = fs.readfile(path, 524288); } catch (e) { return true; }
	if (text == null) return true;
	let in_dawn = false, seen = false, on = false, current = false;
	for (let raw in split(text, '\n')) {
		let line = trim(raw);
		if (!length(line) || substr(line, 0, 1) == '#') continue;
		if (match(line, /^config(\s|$)/)) {
			if (in_dawn && current) on = true;
			let parts = split(line, /\s+/);
			in_dawn = parts[1] == 'dawn';
			if (in_dawn) { seen = true; current = true; }
			continue;
		}
		if (!in_dawn || !match(line, /^option(\s|$)/)) continue;
		let m = match(line, /^option\s+enabled\s+(.*)$/);
		if (!m) continue;
		let value = lc(uci_value(m[1]));
		current = !(value in [ '0', 'false', 'off', 'no' ]);
	}
	if (in_dawn && current) on = true;
	if (!seen) return true;
	return on;
}

export function detect_usteer() {
	const config = '/etc/config/usteer';
	const init = '/etc/init.d/usteer';
	const binary = '/usr/sbin/usteer';
	let config_present = fs.lstat(config) != null;
	let init_present = !!fs.access(init, 'x');
	let binary_present = !!fs.access(binary, 'x');
	let service = init_present || binary_present;
	return {
		present: !!(config_present || service),
		config: config_present,
		service,
		init: init_present,
		binary: binary_present,
		dawn_conflict: dawn_conflict()
	};
};

function default_entry() {
	return { mode: 'unknown', origin: null, account_owned: false, config_owned: false, dns_owned: false };
}

function normalize_entry(name, raw) {
	let out = default_entry();
	if (type(raw) != 'object') return out;
	if (raw.mode == 'managed' || raw.mode == 'connected') out.mode = raw.mode;
	if (type(raw.origin) == 'string' && match(raw.origin, /^[A-Za-z0-9_.-]{1,64}$/)) out.origin = raw.origin;
	for (let k in [ 'account_owned', 'config_owned', 'dns_owned' ])
		if (type(raw[k]) == 'bool') out[k] = raw[k];
	if (name == 'sqm' && out.mode == 'managed') {
		out.enabled_by_us = raw.enabled_by_us === true;
		out.queues = {};
		if (type(raw.queues) == 'object')
			for (let sid, digest in raw.queues)
				if (match(sid, /^[A-Za-z0-9_]{1,64}$/) && type(digest) == 'string' && match(digest, /^[0-9a-f]{64}$/))
					out.queues[sid] = digest;
	}
	if (name == 'autorate' && out.mode == 'managed') {
		out.enabled_by_us = raw.enabled_by_us === true;
		out.wans = {};
		if (type(raw.wans) == 'object')
			for (let sid, digest in raw.wans)
				if (match(sid, /^ew_[A-Za-z0-9_]{1,32}$/) && type(digest) == 'string' && match(digest, /^[0-9a-f]{64}$/))
					out.wans[sid] = digest;
	}
	return out;
}

function default_state() {
	let services = {};
	for (let name in SERVICES) services[name] = default_entry();
	return { schema: SCHEMA, services };
}

export function read_state() {
	let raw = read_private(STATE_PATH, MAX_STATE);
	if (raw == null) return default_state();
	let doc;
	try { doc = json(raw); } catch (e) { return default_state(); }
	if (type(doc) != 'object' || doc.schema != SCHEMA || type(doc.services) != 'object')
		return default_state();
	let out = default_state();
	for (let name in SERVICES) out.services[name] = normalize_entry(name, doc.services[name]);
	return out;
};

export function service(name) {
	if (!valid_service(name)) return default_entry();
	return read_state().services[name];
};

export function set_service(name, entry) {
	if (!valid_service(name)) return { ok: false, error: 'service' };
	let dir = dirname(STATE_PATH);
	if (!ensure_dir(dir, 0o700)) return { ok: false, error: 'directory' };
	let lock = fs.open(dir, 'r');
	if (!lock) return { ok: false, error: 'directory' };
	if (!lock.lock('x')) { lock.close(); return { ok: false, error: 'lock' }; }
	let state = read_state();
	state.services[name] = normalize_entry(name, entry);
	let data = sprintf('%J', state);
	let ok = length(data) <= MAX_STATE && atomic_write(STATE_PATH, data, 0o600);
	lock.close();
	if (!ok) return { ok: false, error: 'write' };
	return { ok: true };
};

export function effective_mode(name, detected) {
	let entry = service(name);
	let stored = entry.mode;
	// Legacy unpair only removed the saved AdGuard login. A connected record
	// without any saved account is stale, not proof of an active connection.
	if (stored == 'connected' && name == 'adguard' && type(detected) == 'object' &&
	    detected.account === false && entry.account_owned !== true)
		return detected.present ? 'external' : 'unknown';
	if (stored == 'managed' || stored == 'connected') return stored;
	if (type(detected) == 'object' && detected.present) return 'external';
	return 'unknown';
};

function tx_path(name) {
	return TX_DIR + '/' + name + '.json';
}

function clean_tx(value, depth) {
	if (depth > 8) return null;
	if (type(value) == 'array') {
		let out = [];
		for (let item in value) push(out, clean_tx(item, depth + 1));
		return out;
	}
	if (type(value) == 'object') {
		let out = {};
		for (let key, val in value) {
			if (match(key, SECRET_KEY_RE)) continue;
			if (type(val) == 'function') continue;
			out[key] = clean_tx(val, depth + 1);
		}
		return out;
	}
	if (type(value) == 'string' || type(value) == 'int' || type(value) == 'bool' || value == null)
		return value;
	return null;
}

function clean_queue_map(raw) {
	let out = {};
	if (type(raw) != 'object') return out;
	for (let sid, digest in raw) {
		if (type(sid) == 'string' && match(sid, /^[A-Za-z0-9_]{1,64}$/) &&
		    type(digest) == 'string' && match(digest, /^[0-9a-f]{64}$/))
			out[sid] = digest;
	}
	return out;
}

function sanitize_tx(tx) {
	if (type(tx) != 'object') return null;
	let cleaned = clean_tx(tx, 0);
	// Queue section IDs are validated configuration names, not secrets.
	if (type(tx.prev_ownership) == 'object' && type(cleaned.prev_ownership) == 'object' &&
	    type(tx.prev_ownership.queues) == 'object')
		cleaned.prev_ownership.queues = clean_queue_map(tx.prev_ownership.queues);
	if (type(tx.after_queues) == 'object')
		cleaned.after_queues = clean_queue_map(tx.after_queues);
	let raw = sprintf('%J', cleaned);
	return length(raw) <= MAX_TX ? cleaned : null;
}

function tx_dir_ok(create) {
	let dir = TX_DIR;
	if (!fs.lstat(dir)) {
		if (!create || !ensure_dir(dir, 0o700)) return false;
	}
	return private_dir(dir);
}

export function read_tx(name) {
	if (!safe_name(name) || !tx_dir_ok(false)) return null;
	let raw = read_private(tx_path(name), MAX_TX);
	if (raw == null) return null;
	try {
		let doc = json(raw);
		if (type(doc) != 'object') return null;
		return sanitize_tx(doc);
	} catch (e) { return null; }
};

export function begin_tx(name, tx) {
	if (!safe_name(name)) return { ok: false, error: 'name' };
	let clean = sanitize_tx(tx);
	if (!clean) return { ok: false, error: 'tx' };
	if (!tx_dir_ok(true)) return { ok: false, error: 'directory' };
	if (!atomic_write(tx_path(name), sprintf('%J', clean), 0o600))
		return { ok: false, error: 'write' };
	return { ok: true };
};

export function update_tx(name, patch) {
	if (!safe_name(name)) return { ok: false, error: 'name' };
	if (type(patch) != 'object') return { ok: false, error: 'patch' };
	let current = read_tx(name);
	if (!current) return { ok: false, error: 'missing' };
	let next = {};
	for (let key, val in current) next[key] = val;
	for (let key, val in patch) next[key] = val;
	let clean = sanitize_tx(next);
	if (!clean) return { ok: false, error: 'tx' };
	if (!tx_dir_ok(true)) return { ok: false, error: 'directory' };
	if (!atomic_write(tx_path(name), sprintf('%J', clean), 0o600))
		return { ok: false, error: 'write' };
	return { ok: true };
};

export function finish_tx(name) {
	if (!safe_name(name)) return { ok: false, error: 'name' };
	if (!fs.lstat(TX_DIR)) return { ok: true };
	if (!tx_dir_ok(false)) return { ok: false, error: 'directory' };
	let path = tx_path(name);
	let st = fs.lstat(path);
	if (!st) return { ok: true };
	if (st.type != 'file') return { ok: false, error: 'file' };
	if (!fs.unlink(path)) return { ok: false, error: 'unlink' };
	return { ok: true };
};

function snapshot_root(name) {
	return BACKUP_ROOT + '/' + name;
}

function snapshot_dir(name, id) {
	return snapshot_root(name) + '/' + id;
}

function ensure_backup_root(name) {
	if (!ensure_dir(BACKUP_ROOT, 0o700)) return false;
	if (!private_dir(BACKUP_ROOT)) return false;
	let root = snapshot_root(name);
	if (!fs.lstat(root)) {
		if (!fs.mkdir(root, 0o700) || !fs.chmod(root, 0o700)) return false;
	}
	return private_dir(root);
}

function new_snapshot_id(name) {
	let base = sprintf('%d', time());
	let dir = snapshot_root(name);
	for (let i = 0; i < 100; i++) {
		let id = base + '-' + i;
		if (!fs.lstat(dir + '/' + id)) return id;
	}
	return null;
}

function validate_manifest(doc, name, id) {
	if (type(doc) != 'object' || doc.schema != SCHEMA || doc.name != name || doc.id != id ||
	    type(doc.label) != 'string' || length(doc.label) > 80 || type(doc.created) != 'int' ||
	    type(doc.files) != 'array' || length(doc.files) < 1 || length(doc.files) > MAX_SNAPSHOT_FILES)
		return false;
	let paths = {}, files = {};
	for (let entry in doc.files) {
		if (type(entry) != 'object' || !valid_path(entry.path) || paths[entry.path]) return false;
		if (type(entry.file) != 'string' || !match(entry.file, /^file-[0-9]{1,2}$/) || files[entry.file]) return false;
		if (type(entry.sha256) != 'string' || !match(entry.sha256, SHA_RE)) return false;
		if (type(entry.size) != 'int' || entry.size < 0 || entry.size > MAX_SNAPSHOT_FILE) return false;
		if (type(entry.mode) != 'int' || entry.mode < 0 || entry.mode > 0o777) return false;
		let has_uid = entry.uid != null, has_gid = entry.gid != null;
		if (has_uid != has_gid) return false;
		if (has_uid && (type(entry.uid) != 'int' || type(entry.gid) != 'int' ||
		    entry.uid < 0 || entry.gid < 0 || entry.uid > 4294967295 || entry.gid > 4294967295)) return false;
		paths[entry.path] = true;
		files[entry.file] = true;
	}
	return true;
}

function load_manifest(name, id) {
	let dir = snapshot_dir(name, id);
	let st = fs.lstat(dir);
	if (!st) return { error: 'missing' };
	if (st.type != 'directory') return { error: 'dir' };
	if (!private_dir(dir) || !private_dir(snapshot_root(name))) return { error: 'perm' };
	let mpath = dir + '/manifest.json';
	let mst = private_file_stat(mpath, MAX_MANIFEST);
	if (!mst || mst.uid != st.uid) return { error: 'manifest' };
	let raw;
	try { raw = fs.readfile(mpath, MAX_MANIFEST); } catch (e) { return { error: 'manifest' }; }
	let doc;
	try { doc = json(raw); } catch (e) { return { error: 'manifest' }; }
	if (!validate_manifest(doc, name, id)) return { error: 'manifest' };
	return { dir, doc };
}

export function snapshot(name, label, paths) {
	if (!safe_name(name)) return { ok: false, error: 'name' };
	if (type(paths) != 'array' || length(paths) < 1 || length(paths) > MAX_SNAPSHOT_FILES)
		return { ok: false, error: 'paths' };
	let seen = {}, list = [];
	for (let path in paths) {
		if (!valid_path(path) || seen[path]) return { ok: false, error: 'path' };
		seen[path] = true;
		let st = fs.lstat(path);
		if (!st) return { ok: false, error: 'missing' };
		if (st.type != 'file') return { ok: false, error: st.type == 'link' ? 'symlink' : 'file' };
		if (st.size > MAX_SNAPSHOT_FILE) return { ok: false, error: 'size' };
		push(list, { path, st });
	}
	if (!ensure_backup_root(name)) return { ok: false, error: 'directory' };
	let id = new_snapshot_id(name);
	if (!id) return { ok: false, error: 'id' };
	let dir = snapshot_dir(name, id);
	if (!fs.mkdir(dir, 0o700) || !fs.chmod(dir, 0o700)) return { ok: false, error: 'directory' };
	let entries = [], ok = true;
	for (let i = 0; i < length(list); i++) {
		let item = list[i], file = 'file-' + i;
		let data;
		try { data = fs.readfile(item.path, MAX_SNAPSHOT_FILE); } catch (e) { data = null; }
		if (data == null || length(data) != item.st.size) { ok = false; break; }
		let f = fs.open(dir + '/' + file, 'wx', 0o600);
		if (!f) { ok = false; break; }
		let wrote = f.write(data) == length(data);
		if (wrote) f.flush();
		f.close();
		if (!wrote || !fs.chmod(dir + '/' + file, 0o600)) { ok = false; break; }
		let hash = sha256_file(dir + '/' + file);
		if (!hash) { ok = false; break; }
		push(entries, { path: item.path, file, sha256: hash, size: item.st.size,
			mode: item.st.mode & 0o777, uid: item.st.uid, gid: item.st.gid });
	}
	if (ok) {
		let manifest = { schema: SCHEMA, name, id, label: sanitize_label(label), created: time(), files: entries };
		ok = atomic_write(dir + '/manifest.json', sprintf('%J', manifest), 0o600);
	}
	if (!ok) {
		for (let i = 0; i < length(entries) + 1; i++) {
			let p = dir + '/file-' + i;
			if (fs.lstat(p)?.type == 'file') fs.unlink(p);
		}
		if (fs.lstat(dir + '/manifest.json')?.type == 'file') fs.unlink(dir + '/manifest.json');
		fs.rmdir(dir);
		return { ok: false, error: 'write' };
	}
	return { ok: true, id };
};


export function verify_snapshot(name, id) {
	if (!safe_name(name) || !safe_id(id)) return { ok: false, error: 'id' };
	let loaded = load_manifest(name, id);
	if (loaded.error) return { ok: false, error: loaded.error };
	let dir = loaded.dir, doc = loaded.doc, expected = { 'manifest.json': true };
	for (let entry in doc.files) {
		expected[entry.file] = true;
		let path = dir + '/' + entry.file;
		let st = private_file_stat(path, MAX_SNAPSHOT_FILE);
		if (!st) return { ok: false, error: 'file' };
		if (st.size != entry.size) return { ok: false, error: 'size' };
		let hash = sha256_file(path);
		if (!hash) return { ok: false, error: 'hash' };
		if (hash != entry.sha256) return { ok: false, error: 'hash' };
	}
	for (let name in fs.lsdir(dir) ?? [])
		if (!expected[name]) return { ok: false, error: 'extra' };
	return { ok: true };
};

export function restore_snapshot(name, id) {
	let checked = verify_snapshot(name, id);
	if (!checked.ok) return checked;
	let loaded = load_manifest(name, id);
	if (loaded.error) return { ok: false, error: loaded.error };
	let dir = loaded.dir, doc = loaded.doc, staged = [];
	let cleanup_staged = function() {
		for (let s in staged) fs.unlink(s.tmp);
	};
	for (let entry in doc.files) {
		if (!valid_path(entry.path)) { cleanup_staged(); return { ok: false, error: 'path' }; }
		let target = entry.path;
		let existing = fs.lstat(target);
		if (existing && existing.type != 'file') {
			cleanup_staged();
			return { ok: false, error: 'target' };
		}
		let parent = dirname(target);
		if (!ensure_dir(parent, 0o700)) { cleanup_staged(); return { ok: false, error: 'directory' }; }
		let pst = fs.lstat(parent);
		if (!pst || pst.type != 'directory') { cleanup_staged(); return { ok: false, error: 'directory' }; }
		let data;
		try { data = fs.readfile(dir + '/' + entry.file, entry.size); } catch (e) { data = null; }
		if (data == null || length(data) != entry.size) { cleanup_staged(); return { ok: false, error: 'read' }; }
		let tmp = target + '.restore.' + time() + '.' + (tmp_seq++);
		if (fs.lstat(tmp)) { cleanup_staged(); return { ok: false, error: 'temp' }; }
		let f = fs.open(tmp, 'wx', entry.mode);
		if (!f) { cleanup_staged(); return { ok: false, error: 'write' }; }
		let ok = f.write(data) == length(data);
		if (ok) f.flush();
		f.close();
		if (!ok || !fs.chmod(tmp, entry.mode)) { fs.unlink(tmp); cleanup_staged(); return { ok: false, error: 'write' }; }
		let tst = fs.lstat(tmp);
		if (!tst || tst.type != 'file') { fs.unlink(tmp); cleanup_staged(); return { ok: false, error: 'write' }; }
		let want_uid = type(entry.uid) == 'int' ? entry.uid : (existing && existing.type == 'file' ? existing.uid : tst.uid);
		let want_gid = type(entry.gid) == 'int' ? entry.gid : (existing && existing.type == 'file' ? existing.gid : tst.gid);
		if (want_uid != tst.uid || want_gid != tst.gid) {
			let ch = sh('chown ' + want_uid + ':' + want_gid + ' ' + shq(tmp) + ' >/dev/null 2>&1');
			if (ch.rc != 0) {
				fs.unlink(tmp);
				cleanup_staged();
				return { ok: false, error: 'owner' };
			}
		}
		let hash = sha256_file(tmp);
		if (!hash || hash != entry.sha256) {
			fs.unlink(tmp);
			cleanup_staged();
			return { ok: false, error: 'hash' };
		}
		push(staged, { tmp, target });
	}
	let done = [];
	let rollback = function(extra) {
		let failed = extra ? [ extra ] : [];
		for (let i = length(done) - 1; i >= 0; i--) {
			let d = done[i];
			let ok = d.backup ? fs.rename(d.backup, d.target) : fs.unlink(d.target);
			if (!ok) push(failed, d.backup ? { target: d.target, backup: d.backup } : { target: d.target });
		}
		return failed;
	};
	for (let s in staged) {
		let existing = fs.lstat(s.target);
		if (existing && existing.type != 'file') {
			for (let t in staged) fs.unlink(t.tmp);
			let failed = rollback(null);
			if (length(failed)) return { ok: false, error: 'target', partial: true, recovery: failed };
			return { ok: false, error: 'target' };
		}
		let backup = null;
		if (existing) {
			for (let attempt = 0; attempt < 8; attempt++) {
				let candidate = s.target + '.restore-old.' + time() + '.' + (tmp_seq++);
				if (fs.lstat(candidate)) continue;
				if (!fs.rename(s.target, candidate)) break;
				backup = candidate;
				break;
			}
			if (!backup) {
				for (let t in staged) fs.unlink(t.tmp);
				let failed = rollback(null);
				if (length(failed)) return { ok: false, error: 'write', partial: true, recovery: failed };
				return { ok: false, error: 'write' };
			}
		}
		if (!fs.rename(s.tmp, s.target)) {
			let extra = null;
			if (backup && !fs.rename(backup, s.target)) extra = { target: s.target, backup: backup };
			for (let t in staged) fs.unlink(t.tmp);
			let failed = rollback(extra);
			if (length(failed)) return { ok: false, error: 'write', partial: true, recovery: failed };
			return { ok: false, error: 'write' };
		}
		push(done, { target: s.target, backup: backup });
	}
	for (let d in done)
		if (d.backup) fs.unlink(d.backup);
	return { ok: true };
};

export function delete_snapshot(name, id) {
	if (!safe_name(name) || !safe_id(id)) return { ok: false, error: 'id' };
	let dir = snapshot_dir(name, id);
	let st = fs.lstat(dir);
	if (!st) return { ok: false, error: 'missing' };
	if (st.type != 'directory') return { ok: false, error: 'dir' };
	if (!private_dir(dir) || !private_dir(snapshot_root(name))) return { ok: false, error: 'perm' };
	let names = fs.lsdir(dir) ?? [];
	for (let entry in names) {
		if (entry != 'manifest.json' && !match(entry, /^file-[0-9]{1,2}$/)) return { ok: false, error: 'file' };
		let st = fs.lstat(dir + '/' + entry);
		if (!st || st.type != 'file' || st.nlink != 1) return { ok: false, error: 'file' };
	}
	for (let entry in names) fs.unlink(dir + '/' + entry);
	if (!fs.rmdir(dir)) return { ok: false, error: 'unlink' };
	return { ok: true };
};

export function list_snapshots(name) {
	if (!safe_name(name)) return [];
	let root = snapshot_root(name);
	let rst = fs.lstat(root);
	if (!rst || rst.type != 'directory' || !private_dir(root)) return [];
	let out = [];
	for (let id in fs.lsdir(root) ?? []) {
		if (!safe_id(id)) continue;
		let dir = root + '/' + id;
		let st = fs.lstat(dir);
		if (!st || st.type != 'directory') continue;
		let loaded = load_manifest(name, id);
		if (loaded.error) continue;
		let files = [];
		for (let f in loaded.doc.files) push(files, f.path);
		push(out, { id, label: loaded.doc.label, created: loaded.doc.created, files });
	}
	sort(out, (a, b) => b.created - a.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return out;
};
