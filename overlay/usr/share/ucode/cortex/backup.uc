// SPDX-License-Identifier: GPL-2.0-only
// cortex.backup: on-router configuration snapshots via sysupgrade -b.
//
// Backups contain router secrets (passwords, SSH keys, VPN keys). Storage is
// strictly root-only (0700 directory, 0600 files), capped to avoid flash wear,
// guarded against recursive sysupgrade inclusion, and written atomically.
'use strict';

import * as fs from 'fs';

export const DEFAULT_DIR = '/etc/easywrt-backups';
export const DEFAULT_SYSUPGRADE = '/sbin/sysupgrade';
export const DEFAULT_SYSUPGRADE_CONF = '/etc/sysupgrade.conf';
export const DEFAULT_KEEP_DIR = '/lib/upgrade/keep.d';
export const MAX_SNAPSHOTS = 5;
export const MIN_FREE_KB = 512;
// Conservative raw cap so base64 (~4/3x) plus JSON/ubus framing fits under ubus's 1 MiB message limit.
export const MAX_DOWNLOAD_BYTES = 700 * 1024;
export const MAX_RESTORE_BYTES = 4 * 1024 * 1024;
export const MAX_NOTE_LEN = 80;
export const MAX_META_BYTES = 4096;
const MAX_ARCHIVE_ENTRIES = 2000;
const MAX_LIST_BYTES = 512 * 1024;
const MAX_TAR_BYTES = 8 * 1024 * 1024;
const TAR = '/bin/tar';

const ID_RE = /^[0-9]{8}-[0-9]{6}(-[0-9a-f]{4})?$/;
const ARCHIVE_RE = /^([0-9]{8}-[0-9]{6}(-[0-9a-f]{4})?)\.tar\.gz$/;

export function valid_id(id) {
	if (type(id) != 'string' || index(id, '\0') >= 0 || index(id, '\n') >= 0 || index(id, '\r') >= 0)
		return false;
	let m = match(id, ID_RE);
	return m != null && m[0] == id;
};

export function clean_note(note) {
	if (type(note) != 'string') return '';
	let s = trim(replace(note, /[[:cntrl:]]/g, ' '));
	if (length(s) <= MAX_NOTE_LEN) return s;
	let cut = MAX_NOTE_LEN;
	// Avoid splitting a multi-byte UTF-8 sequence.
	while (cut > 0 && (ord(s, cut) & 0xc0) == 0x80) cut--;
	return trim(substr(s, 0, cut));
};

function path_segments(p) {
	if (type(p) != 'string') return [];
	let out = [];
	for (let part in split(p, '/')) {
		if (part == '' || part == '.') continue;
		if (part == '..') {
			if (length(out) > 0) pop(out);
			continue;
		}
		push(out, part);
	}
	return out;
}

function path_covers(token, target_segs) {
	let e_segs = path_segments(token);
	let n = length(e_segs) < length(target_segs) ? length(e_segs) : length(target_segs);
	for (let i = 0; i < n; i++) {
		if (!wildcard(target_segs[i], e_segs[i])) return false;
	}
	return true;
}

function entry_token_covers(token, target_segs) {
	if (path_covers(token, target_segs)) return true;
	if (substr(token, 0, 1) != '/') return false;

	// Resolve only the existing prefix: the snapshot directory may not exist yet.
	let parts = split(token, '/');
	let real = '';
	for (let i = 1; i < length(parts); i++) {
		let next = match(parts[i], /[?*\[]/) ? null : fs.realpath(real + '/' + parts[i]);
		if (!next) {
			real += '/' + join('/', slice(parts, i));
			break;
		}
		real = next;
	}
	return real != token && path_covers(real, target_segs);
}

function entry_covers_target(line, target_segs) {
	let entry = trim(line ?? '');
	if (entry == '' || substr(entry, 0, 1) == '#') return false;
	// Strip inline comments preceded by whitespace (e.g. "/etc # all etc").
	entry = trim(replace(entry, /[ \t]+#.*$/, ''));
	if (entry == '') return false;
	if (entry_token_covers(entry, target_segs)) return true;
	// sysupgrade word-splits lines when expanding conffiles, so check each token too.
	let toks = split(entry, /[ \t]+/);
	if (length(toks) > 1) {
		for (let tok in toks) {
			if (tok != '' && entry_token_covers(tok, target_segs)) return true;
		}
	}
	return false;
}

function file_covers_targets(path, target_list) {
	let content = fs.readfile(path, 262144);
	if (content == null || length(content) >= 262144) return true;
	for (let line in split(content, '\n')) {
		for (let segs in target_list) {
			if (entry_covers_target(line, segs)) return true;
		}
	}
	return false;
}

export function would_recurse(dir, opts) {
	opts ??= {};
	dir ??= opts.dir ?? DEFAULT_DIR;
	let target_list = [ path_segments(dir) ];
	if (type(fs.realpath) == 'function') {
		let real = fs.realpath(dir);
		if (!real) {
			let rparent = fs.realpath(fs.dirname(dir));
			if (rparent) real = rparent + '/' + fs.basename(dir);
		}
		if (real && real != dir) push(target_list, path_segments(real));
	}

	let conf = opts.sysupgrade_conf ?? DEFAULT_SYSUPGRADE_CONF;
	if (fs.lstat(conf)) {
		if (file_covers_targets(conf, target_list)) return true;
	}

	let keep_dir = opts.keep_dir ?? DEFAULT_KEEP_DIR;
	let kst = fs.stat(keep_dir);
	if (kst?.type == 'directory') {
		let entries = fs.lsdir(keep_dir);
		if (entries == null) return true;
		for (let name in entries) {
			let p = keep_dir + '/' + name;
			let st = fs.stat(p);
			if (!st || st.type != 'file') continue;
			if (file_covers_targets(p, target_list)) return true;
		}
	}
	return false;
};

export function parse_df_kb(out) {
	if (type(out) != 'string') return null;
	let lines = split(trim(out), '\n');
	if (length(lines) < 2) return null;
	shift(lines);
	let toks = [];
	for (let line in lines) {
		for (let tok in split(trim(line), /[ \t]+/)) {
			if (tok != '') push(toks, tok);
		}
	}
	// Match "<1K-blocks> <Used> <Available> <Use%>" so wrapped BusyBox 2-line output
	// and filesystem names containing spaces both parse cleanly.
	for (let i = 1; i + 3 < length(toks); i++) {
		if (match(toks[i], /^[0-9]+$/) &&
		    match(toks[i + 1], /^[0-9]+$/) &&
		    match(toks[i + 2], /^[0-9]+$/) &&
		    match(toks[i + 3], /^([0-9]+%|-)$/)) {
			return +toks[i + 2];
		}
	}
	if (length(toks) >= 4 &&
	    match(toks[1], /^[0-9]+$/) &&
	    match(toks[2], /^[0-9]+$/) &&
	    match(toks[3], /^[0-9]+$/)) {
		return +toks[3];
	}
	return null;
};

function df_free_kb(path, df_cmd) {
	let bin = type(df_cmd) == 'string' && length(df_cmd) ? df_cmd : 'df';
	if (type(path) != 'string' || index(path, '\0') >= 0 || index(path, '\n') >= 0 ||
	    !match(path, /^\/[A-Za-z0-9_.\/+-]*$/)) {
		return null;
	}
	if (index(bin, '\0') >= 0 || index(bin, '\n') >= 0 ||
	    !match(bin, /^(\/[A-Za-z0-9_.\/+-]+|df)$/)) {
		return null;
	}
	// Prefer argv popen (no shell; ucode 25.x) and fall back to strictly-validated
	// string popen for OpenWrt 24.10.5 ucode where fs.popen only accepts a string.
	let p = null;
	try { p = fs.popen([ bin, '-k', path ], 'r'); } catch (e) { p = null; }
	if (!p) p = fs.popen(bin + ' -k ' + path, 'r');
	if (!p) return null;
	let out = p.read('all');
	let rc = p.close();
	if (rc != 0 || type(out) != 'string') return null;
	return parse_df_kb(out);
}

export function free_space_kb(dir, opts) {
	opts ??= {};
	if (type(opts.free_kb) == 'function') {
		let v = opts.free_kb(dir);
		return type(v) == 'int' && v >= 0 ? v : null;
	}
	if (type(opts.free_kb) == 'int') {
		return opts.free_kb >= 0 ? opts.free_kb : null;
	}
	let probe = fs.lstat(dir)?.type == 'directory' ? dir : fs.dirname(dir);
	if (!probe || !fs.lstat(probe)) probe = '/etc';
	if (opts.use_statvfs !== false && type(fs.statvfs) == 'function') {
		let sv = fs.statvfs(probe);
		if (sv) {
			let unit = sv.frsize || sv.bsize || 0;
			let bytes = (type(sv.bavail) == 'int' && unit > 0) ? (sv.bavail * unit) : sv.freesize;
			if (type(bytes) == 'int' && bytes >= 0) return int(bytes / 1024);
		}
	}
	return df_free_kb(probe, opts.df_cmd);
};

function expected_uid(opts) {
	return type(opts?.uid) == 'int' ? opts.uid : 0;
}

function ensure_dir(dir, uid, create_if_missing) {
	let st = fs.lstat(dir);
	if (!st) {
		if (!create_if_missing) return { ok: true, missing: true };
		if (!fs.mkdir(dir, 0o700)) return { ok: false, error: 'directory' };
		fs.chmod(dir, 0o700);
		st = fs.lstat(dir);
	}
	if (!st || st.type != 'directory' || st.uid != uid) {
		return { ok: false, error: 'directory' };
	}
	if ((st.mode & 0o777) != 0o700) {
		if (!create_if_missing || !fs.chmod(dir, 0o700)) {
			return { ok: false, error: 'directory' };
		}
		st = fs.lstat(dir);
		if (!st || st.type != 'directory' || st.uid != uid || (st.mode & 0o777) != 0o700) {
			return { ok: false, error: 'directory' };
		}
	}
	return { ok: true, missing: false };
}

function clean_label(s) {
	if (type(s) != 'string') return '';
	let out = trim(replace(s, /[[:cntrl:]]/g, ' '));
	if (length(out) <= 128) return out;
	let cut = 128;
	while (cut > 0 && (ord(out, cut) & 0xc0) == 0x80) cut--;
	return trim(substr(out, 0, cut));
};

function router_model(opts) {
	opts ??= {};
	if (type(opts.model) == 'string' && length(clean_label(opts.model))) {
		let id = clean_label(opts.model);
		let name = clean_label(opts.model_name);
		return { id, name: length(name) ? name : id };
	}
	let board = null;
	try { board = json(fs.readfile(opts.board_json ?? '/etc/board.json', 65536)); } catch (e) {}
	if (type(board) == 'object' && type(board.model) == 'object') {
		let id = clean_label(board.model.id);
		let name = clean_label(board.model.name);
		if (!length(id)) id = name;
		if (length(id)) return { id, name: length(name) ? name : id };
	}
	let raw = null;
	try { raw = fs.readfile(opts.board_name ?? '/tmp/sysinfo/board_name', 256); } catch (e) {}
	let fallback = clean_label(raw);
	return { id: fallback, name: fallback };
};

function router_version(opts) {
	opts ??= {};
	if (type(opts.version) == 'string' && length(clean_label(opts.version))) return clean_label(opts.version);
	let text = '';
	try { text = fs.readfile(opts.release_file ?? '/etc/openwrt_release', 8192) ?? ''; } catch (e) {}
	let vars = {};
	for (let line in split(text, '\n')) {
		let m = match(trim(line), /^([A-Z_]+)='(.*)'$/);
		if (m) vars[m[1]] = m[2];
	}
	let desc = clean_label(vars.DISTRIB_DESCRIPTION);
	if (!length(desc) && length(vars.DISTRIB_RELEASE)) {
		desc = 'OpenWrt ' + vars.DISTRIB_RELEASE;
		if (length(vars.DISTRIB_REVISION)) desc += ' ' + vars.DISTRIB_REVISION;
	}
	return clean_label(desc);
};

function read_meta(dir, id, uid, fallback_mtime) {
	let path = dir + '/' + id + '.meta';
	let st = fs.lstat(path);
	let created = fallback_mtime ?? 0;
	let note = '';
	let model = '', model_name = '', version = '';
	if (st && st.type == 'file' && st.nlink == 1 && st.uid == uid &&
	    (st.mode & 0o077) == 0 && st.size <= MAX_META_BYTES) {
		try {
			let data = json(fs.readfile(path, MAX_META_BYTES));
			if (type(data) == 'object') {
				if (type(data.created) == 'int' && data.created >= 0) created = data.created;
				if (type(data.note) == 'string') note = clean_note(data.note);
				if (type(data.model) == 'string') model = clean_label(data.model);
				if (type(data.model_name) == 'string') model_name = clean_label(data.model_name);
				if (type(data.version) == 'string') version = clean_label(data.version);
			}
		} catch (e) {}
	}
	return { created, note, model, model_name, version };
}

function scan_snapshots(dir, uid) {
	let entries = fs.lsdir(dir);
	if (!entries) return [];
	let snaps = [];
	for (let name in entries) {
		if (index(name, '\0') >= 0 || index(name, '\n') >= 0 || index(name, '\r') >= 0) continue;
		let m = match(name, ARCHIVE_RE);
		if (!m || m[0] != name) continue;
		let id = m[1];
		let path = dir + '/' + name;
		let st = fs.lstat(path);
		if (!st || st.type != 'file' || st.nlink != 1 || st.uid != uid ||
		    (st.mode & 0o077) != 0 || st.size <= 0) {
			continue;
		}
		let meta = read_meta(dir, id, uid, st.mtime);
		push(snaps, {
			id,
			created: meta.created,
			size: st.size,
			note: meta.note
		});
	}
	return snaps;
}

function random_hex(nbytes) {
	let f = fs.open('/dev/urandom', 're');
	if (f) {
		let raw = f.read(nbytes);
		f.close();
		if (type(raw) == 'string' && length(raw) == nbytes) {
			let out = '';
			for (let i = 0; i < nbytes; i++)
				out += sprintf('%02x', ord(raw, i));
			return out;
		}
	}
	let c = clock(true);
	return sprintf('%08x%08x', time() & 0xffffffff, (c ? c[1] : 0) & 0xffffffff);
}

function pick_id(dir, now) {
	let t = gmtime(now);
	let base = sprintf('%04d%02d%02d-%02d%02d%02d', t.year, t.mon, t.mday, t.hour, t.min, t.sec);
	let entries = fs.lsdir(dir);
	if (entries == null) return null;
	let base_taken = false;
	let max_seq = -1;
	for (let name in entries) {
		let stem = replace(name, /\.(tar\.gz|meta)$/, '');
		if (stem == base) {
			base_taken = true;
		} else if (substr(stem, 0, length(base) + 1) == base + '-') {
			let sfx = substr(stem, length(base) + 1);
			if (match(sfx, /^[0-9a-f]{4}$/)) {
				let n = hex(sfx);
				if (n > max_seq) max_seq = n;
			}
		}
	}
	if (!base_taken && max_seq < 0) return base;
	let next = max_seq < 0 ? 1 : max_seq + 1;
	if (next > 0xffff) return null;
	return sprintf('%s-%04x', base, next);
}

function resolve_now(opts) {
	if (type(opts?.now) == 'function') return opts.now();
	if (type(opts?.now) == 'int') return opts.now;
	return time();
}

function build_sysupgrade_argv(opts, tmp_archive) {
	let cmd = opts?.sysupgrade ?? DEFAULT_SYSUPGRADE;
	if (type(cmd) == 'array') {
		if (!length(cmd)) return null;
		return [ ...cmd, '-b', tmp_archive ];
	}
	if (type(cmd) != 'string' || !length(cmd)) return null;
	return [ cmd, '-b', tmp_archive ];
}

export function list(opts) {
	opts ??= {};
	let dir = opts.dir ?? DEFAULT_DIR;
	let uid = expected_uid(opts);
	let max_snapshots = type(opts.max_snapshots) == 'int' && opts.max_snapshots > 0 ? opts.max_snapshots : MAX_SNAPSHOTS;
	let d = ensure_dir(dir, uid, false);
	if (!d.ok) return { ok: false, error: d.error };
	let free_kb = free_space_kb(dir, opts);
	if (d.missing) {
		return { ok: true, snapshots: [], max_snapshots, free_kb };
	}
	let snaps = scan_snapshots(dir, uid);
	sort(snaps, (a, b) => a.id == b.id ? 0 : (a.id > b.id ? -1 : 1));
	return { ok: true, snapshots: snaps, max_snapshots, free_kb };
};

export function create(args, opts) {
	args ??= {};
	opts ??= {};
	let dir = opts.dir ?? DEFAULT_DIR;
	let uid = expected_uid(opts);
	let max_snapshots = type(opts.max_snapshots) == 'int' && opts.max_snapshots > 0 ? opts.max_snapshots : MAX_SNAPSHOTS;
	let min_free_kb = type(opts.min_free_kb) == 'int' && opts.min_free_kb >= 0 ? opts.min_free_kb : MIN_FREE_KB;
	let note = clean_note(args.note);
	let keep_id = valid_id(args.keep_id) ? args.keep_id : '';

	if (would_recurse(dir, opts)) {
		return { ok: false, error: 'recursive_config' };
	}

	let d = ensure_dir(dir, uid, true);
	if (!d.ok) return { ok: false, error: d.error };

	let lock = fs.open(dir, 're');
	if (!lock || !lock.lock('xn')) {
		if (lock) lock.close();
		return { ok: false, error: 'busy' };
	}

	let unlock = () => { lock.close(); };

	// The exclusive lock rules out another snapshot writer. Only remove our own temporary files.
	for (let name in fs.lsdir(dir) ?? []) {
		if (!match(name, /^\.tmp-[0-9]{8}-[0-9]{6}(-[0-9a-f]{4})?-[0-9a-f]{12}([0-9a-f]{4})?\.(meta|tar\.gz)$/)) continue;
		let path = dir + '/' + name;
		let tmp = fs.lstat(path);
		if (tmp?.type == 'file' && tmp.uid == uid && tmp.nlink == 1) fs.unlink(path);
	}

	let free_kb = free_space_kb(dir, opts);
	if (free_kb == null || free_kb < min_free_kb) {
		unlock();
		return { ok: false, error: 'low_space', free_kb, min_free_kb };
	}

	let now = resolve_now(opts);
	let id = pick_id(dir, now);
	if (!id || !valid_id(id)) {
		unlock();
		return { ok: false, error: 'id_exhausted' };
	}

	let tag = random_hex(6);
	let tmp_archive = dir + '/.tmp-' + id + '-' + tag + '.tar.gz';
	let tmp_meta = dir + '/.tmp-' + id + '-' + tag + '.meta';
	let final_archive = dir + '/' + id + '.tar.gz';
	let final_meta = dir + '/' + id + '.meta';

	if (fs.lstat(final_archive) || fs.lstat(final_meta)) {
		unlock();
		return { ok: false, error: 'id_exhausted' };
	}

	let argv = build_sysupgrade_argv(opts, tmp_archive);
	if (!argv || !fs.access(argv[0], 'x')) {
		unlock();
		return { ok: false, error: 'sysupgrade_missing' };
	}

	// Pre-create tmp_archive with 0600 + O_EXCL so secrets are never world-readable
	// and symlinks cannot be clobbered.
	let pre = fs.open(tmp_archive, 'wxe', 0o600);
	if (!pre) {
		unlock();
		return { ok: false, error: 'create_failed' };
	}
	pre.close();

	// The helper's stdout must contain only the JSON reply.
	let rc = system([ '/bin/sh', '-c', 'exec "$@" >/dev/null', 'backup', ...argv ], 15000);
	if (rc !== 0) {
		fs.unlink(tmp_archive);
		unlock();
		return { ok: false, error: 'sysupgrade_failed', code: rc };
	}

	let st = fs.lstat(tmp_archive);
	if (!st || st.type != 'file' || st.nlink != 1 || st.uid != uid || st.size <= 0) {
		fs.unlink(tmp_archive);
		unlock();
		return { ok: false, error: 'empty_archive' };
	}
	if (!fs.chmod(tmp_archive, 0o600)) {
		fs.unlink(tmp_archive);
		unlock();
		return { ok: false, error: 'chmod_failed' };
	}
	st = fs.lstat(tmp_archive);
	if (!st || st.type != 'file' || st.nlink != 1 || st.uid != uid || (st.mode & 0o777) != 0o600 || st.size <= 0) {
		fs.unlink(tmp_archive);
		unlock();
		return { ok: false, error: 'chmod_failed' };
	}

	// Recheck free space with the temporary archive on disk so keeping it cannot
	// consume the min_free_kb reserve. Take the stricter of the live post-write
	// probe and (free_kb - ceil(st.size / 1024)) in case delayed flash accounting
	// or a static free_kb override has not yet reflected the write.
	let free_after_kb = free_space_kb(dir, opts);
	let archive_kb = int((st.size + 1023) / 1024);
	let est_after_kb = free_kb > archive_kb ? free_kb - archive_kb : 0;
	let remaining_kb = free_after_kb == null ? null : (free_after_kb < est_after_kb ? free_after_kb : est_after_kb);
	if (remaining_kb == null || remaining_kb < min_free_kb) {
		fs.unlink(tmp_archive);
		unlock();
		return { ok: false, error: 'low_space', free_kb: remaining_kb, min_free_kb };
	}

	if (system([ 'gunzip', '-t', tmp_archive ], 5000) !== 0) {
		fs.unlink(tmp_archive);
		unlock();
		return { ok: false, error: 'sysupgrade_failed' };
	}

	let current = router_model(opts);
	let meta_body = sprintf('%J', { created: now, note, model: current.id, model_name: current.name, version: router_version(opts) });
	let mf = fs.open(tmp_meta, 'wxe', 0o600);
	if (!mf) {
		fs.unlink(tmp_archive);
		unlock();
		return { ok: false, error: 'meta_failed' };
	}
	let wrote = mf.write(meta_body);
	let closed = mf.close();
	if (!closed || wrote != length(meta_body) || !fs.chmod(tmp_meta, 0o600)) {
		fs.unlink(tmp_meta);
		fs.unlink(tmp_archive);
		unlock();
		return { ok: false, error: 'meta_failed' };
	}

	if (fs.lstat(final_archive) || fs.lstat(final_meta)) {
		fs.unlink(tmp_meta);
		fs.unlink(tmp_archive);
		unlock();
		return { ok: false, error: 'rename_failed' };
	}
	if (!fs.rename(tmp_archive, final_archive)) {
		fs.unlink(tmp_meta);
		fs.unlink(tmp_archive);
		unlock();
		return { ok: false, error: 'rename_failed' };
	}
	if (!fs.rename(tmp_meta, final_meta)) {
		fs.unlink(tmp_meta);
		fs.unlink(final_archive);
		unlock();
		return { ok: false, error: 'rename_failed' };
	}

	// Prune oldest snapshots only after the new snapshot is validated and in place.
	// Keep the newly created snapshot and any snapshot being restored.
	let all = scan_snapshots(dir, uid);
	let keep = keep_id && keep_id != id && length(filter(all, (s) => s.id == keep_id)) ? 1 : 0;
	let others = filter(all, (s) => s.id != id && s.id != keep_id);
	sort(others, (a, b) => a.id == b.id ? 0 : (a.id < b.id ? -1 : 1));
	let allowed = max_snapshots - 1 - keep;
	if (allowed < 0) allowed = 0;
	while (length(others) > allowed) {
		let old = shift(others);
		let ap = dir + '/' + old.id + '.tar.gz';
		let ast = fs.lstat(ap);
		if (ast && ast.type == 'file' && ast.uid == uid) fs.unlink(ap);
		let mp = dir + '/' + old.id + '.meta';
		let mst = fs.lstat(mp);
		if (mst && mst.type == 'file' && mst.uid == uid) fs.unlink(mp);
	}

	unlock();
	return {
		ok: true,
		snapshot: {
			id,
			created: now,
			size: st.size,
			note
		}
	};
};

export function download(args, opts) {
	args ??= {};
	opts ??= {};
	let id = args.id;
	if (!valid_id(id)) return { ok: false, error: 'invalid_id' };

	let dir = opts.dir ?? DEFAULT_DIR;
	let uid = expected_uid(opts);
	let max_bytes = type(opts.max_download_bytes) == 'int' && opts.max_download_bytes > 0
		? opts.max_download_bytes : MAX_DOWNLOAD_BYTES;

	let d = ensure_dir(dir, uid, false);
	if (!d.ok) return { ok: false, error: d.error };
	if (d.missing) return { ok: false, error: 'not_found' };

	let path = dir + '/' + id + '.tar.gz';
	let st = fs.lstat(path);
	if (!st) return { ok: false, error: 'not_found' };
	if (st.type != 'file' || st.nlink != 1 || st.uid != uid || (st.mode & 0o077) != 0) {
		return { ok: false, error: 'invalid_file' };
	}
	if (st.size <= 0) return { ok: false, error: 'invalid_file' };
	if (st.size > max_bytes) return { ok: false, error: 'too_large', max_bytes };

	let raw = fs.readfile(path, max_bytes + 1);
	let st2 = fs.lstat(path);
	if (raw == null || length(raw) != st.size || length(raw) > max_bytes ||
	    !st2 || st2.inode != st.inode || st2.type != 'file' || st2.nlink != 1 ||
	    st2.uid != uid || (st2.mode & 0o077) != 0 || st2.size != length(raw)) {
		return { ok: false, error: 'read_failed' };
	}

	let data_b64 = b64enc(raw);
	if (type(data_b64) != 'string') {
		return { ok: false, error: 'read_failed' };
	}

	return {
		ok: true,
		filename: 'backup-' + id + '.tar.gz',
		data_b64
	};
};

export function remove(args, opts) {
	args ??= {};
	opts ??= {};
	let id = args.id;
	if (!valid_id(id)) return { ok: false, error: 'invalid_id' };

	let dir = opts.dir ?? DEFAULT_DIR;
	let uid = expected_uid(opts);
	let d = ensure_dir(dir, uid, false);
	if (!d.ok) return { ok: false, error: d.error };
	if (d.missing) return { ok: false, error: 'not_found' };

	let lock = fs.open(dir, 're');
	if (!lock || !lock.lock('xn')) {
		if (lock) lock.close();
		return { ok: false, error: 'busy' };
	}

	let path = dir + '/' + id + '.tar.gz';
	let st = fs.lstat(path);
	if (!st) {
		lock.close();
		return { ok: false, error: 'not_found' };
	}
	if (st.type != 'file' || st.nlink != 1 || st.uid != uid) {
		lock.close();
		return { ok: false, error: 'invalid_file' };
	}
	if (!fs.unlink(path)) {
		lock.close();
		return { ok: false, error: 'delete_failed' };
	}
	let meta_path = dir + '/' + id + '.meta';
	let mst = fs.lstat(meta_path);
	if (mst && mst.type == 'file' && mst.uid == uid) {
		fs.unlink(meta_path);
	}
	lock.close();
	return { ok: true };
};

function shell_quote(s) {
	return "'" + replace(s ?? '', /'/g, "'\\''") + "'";
};

function run_capture(argv, max_bytes) {
	let p = null;
	try { p = fs.popen(argv, 'r'); } catch (e) { p = null; }
	if (!p) {
		let cmd = '';
		for (let a in argv) cmd += (length(cmd) ? ' ' : '') + shell_quote(a);
		p = fs.popen(cmd, 'r');
	}
	if (!p) return null;
	let out = '';
	let too_big = false;
	while (true) {
		let chunk = p.read(4096);
		if (type(chunk) != 'string' || !length(chunk)) break;
		if (length(out) + length(chunk) > max_bytes) { too_big = true; break; }
		out += chunk;
	}
	let rc = p.close();
	return { out, rc, too_big };
};

function tar_field(raw, start, len) {
	let out = '';
	for (let i = start; i < start + len; i++) {
		let c = ord(raw, i);
		if (c == 0) break;
		out += chr(c);
	}
	return out;
};

function tar_octal(raw, start, len) {
	let s = trim(tar_field(raw, start, len));
	if (!length(s)) return null;
	let n = 0;
	for (let i = 0; i < length(s); i++) {
		let c = ord(s, i);
		if (c < 48 || c > 55) return null;
		n = n * 8 + (c - 48);
	}
	return n;
};

function validate_archive(path, opts) {
	opts ??= {};
	let tar = type(opts.tar) == 'string' && length(opts.tar) ? opts.tar : TAR;
	let head = null;
	try { head = fs.readfile(path, 2); } catch (e) {}
	if (type(head) != 'string' || length(head) < 2 || ord(head, 0) != 0x1f || ord(head, 1) != 0x8b)
		return { ok: false, error: 'invalid_archive' };
	let raw_r = run_capture([ 'gunzip', '-c', path ], MAX_TAR_BYTES);
	if (!raw_r || raw_r.too_big) return { ok: false, error: 'unsafe_archive' };
	if (raw_r.rc !== 0) return { ok: false, error: 'invalid_archive' };
	let raw = raw_r.out;
	if (!length(raw) || (length(raw) % 512) != 0) return { ok: false, error: 'invalid_archive' };
	let files = [];
	let seen = {};
	let links = {};
	let has_etc = false;
	let offset = 0;
	let ended = false;
	while (offset + 512 <= length(raw)) {
		let all_zero = true;
		for (let i = 0; i < 512; i++) {
			if (ord(raw, offset + i) != 0) { all_zero = false; break; }
		}
		if (all_zero) { ended = true; break; }
		let sum = 0;
		for (let i = 0; i < 512; i++)
			sum += (i >= 148 && i < 156) ? 32 : ord(raw, offset + i);
		let stored = tar_octal(raw, offset + 148, 8);
		if (stored == null || stored != sum) return { ok: false, error: 'invalid_archive' };
		let typeflag = ord(raw, offset + 156);
		let is_dir = (typeflag == 53);
		let is_link = (typeflag == 50);
		if (typeflag != 48 && typeflag != 0 && !is_dir && !is_link)
			return { ok: false, error: 'unsafe_archive' };
		let name = tar_field(raw, offset, 100);
		let magic = tar_field(raw, offset + 257, 6);
		if (substr(magic, 0, 5) == 'ustar') {
			let prefix = tar_field(raw, offset + 345, 155);
			if (length(prefix)) name = prefix + '/' + name;
		}
		if (is_dir) {
			if (length(name) && substr(name, length(name) - 1, 1) == '/')
				name = substr(name, 0, length(name) - 1);
		} else if (length(name) && substr(name, length(name) - 1, 1) == '/') {
			return { ok: false, error: 'unsafe_archive' };
		}
		if (!length(name) || length(name) > 1024) return { ok: false, error: 'unsafe_archive' };
		if (substr(name, 0, 1) == '/') return { ok: false, error: 'unsafe_archive' };
		for (let i = 0; i < length(name); i++) {
			let c = ord(name, i);
			if (c < 0x20 || c == 0x7f || c == 0x5c) return { ok: false, error: 'unsafe_archive' };
		}
		for (let seg in split(name, '/')) {
			if (seg == '' || seg == '.' || seg == '..') return { ok: false, error: 'unsafe_archive' };
		}
		if (seen[name]) return { ok: false, error: 'unsafe_archive' };
		seen[name] = true;
		if (is_link) {
			let target = tar_field(raw, offset + 157, 100);
			if (!length(target) || length(target) > 1024 || substr(target, 0, 1) != '/')
				return { ok: false, error: 'unsafe_archive' };
			for (let i = 0; i < length(target); i++) {
				let c = ord(target, i);
				if (c < 0x20 || c == 0x7f || c == 0x5c) return { ok: false, error: 'unsafe_archive' };
			}
			for (let seg in split(substr(target, 1), '/')) {
				if (seg == '' || seg == '.' || seg == '..') return { ok: false, error: 'unsafe_archive' };
			}
			if (substr(target, 0, 9) != '/var/etc/')
				return { ok: false, error: 'unsafe_archive' };
			links[name] = target;
			if (substr(name, 0, 4) == 'etc/') has_etc = true;
			push(files, name);
			offset += 512;
			continue;
		}
		let size = tar_octal(raw, offset + 124, 12);
		if (size == null) return { ok: false, error: 'invalid_archive' };
		if (is_dir) {
			if (size != 0) return { ok: false, error: 'invalid_archive' };
			offset += 512;
			continue;
		}
		let blocks = int((size + 511) / 512) * 512;
		if (offset + 512 + blocks > length(raw)) return { ok: false, error: 'invalid_archive' };
		if (substr(name, 0, 4) == 'etc/') has_etc = true;
		push(files, name);
		if (length(files) > MAX_ARCHIVE_ENTRIES) return { ok: false, error: 'unsafe_archive' };
		offset += 512 + blocks;
	}
	if (!ended || !length(files) || !has_etc) return { ok: false, error: 'invalid_archive' };
	for (let n in seen) {
		let parts = split(n, '/');
		let prefix = '';
		for (let i = 0; i < length(parts) - 1; i++) {
			prefix += (i ? '/' : '') + parts[i];
			if (links[prefix]) return { ok: false, error: 'unsafe_archive' };
		}
	}
	return { ok: true, files };
};

function valid_ipv4(s) {
	let m = match(s, /^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/);
	if (!m) return false;
	for (let i = 1; i <= 4; i++) {
		let n = int(m[i]);
		if (n < 0 || n > 255) return false;
	}
	return true;
};

function archive_lan_address(path, opts) {
	opts ??= {};
	let tar = type(opts.tar) == 'string' && length(opts.tar) ? opts.tar : (fs.access(TAR, 'x') ? TAR : 'tar');
	let r = run_capture([ tar, '-xzOf', path, 'etc/config/network' ], 65536);
	if (!r || r.rc !== 0 || r.too_big) return '';
	let proto = '', ipaddr = '';
	let in_lan = false;
	for (let line in split(r.out, '\n')) {
		let s = trim(line);
		if (substr(s, 0, 7) == 'config ') {
			let m = match(s, /^config[ \t]+([^ \t]+)([ \t]+'?([^' \t]+)'?)?/);
			let ctype = m ? m[1] : '';
			let cname = m && m[3] ? m[3] : '';
			in_lan = (ctype == 'interface' && cname == 'lan');
			continue;
		}
		if (!in_lan) continue;
		let m = match(s, /^(option|list)[ \t]+(proto|ipaddr)[ \t]+'?([^' \t]+)'?/);
		if (!m) continue;
		if (m[2] == 'proto' && m[1] == 'option') proto = m[3];
		if (m[2] == 'ipaddr' && !length(ipaddr)) {
			let addr = m[3];
			let slash = index(addr, '/');
			if (slash >= 0) {
				let prefix = substr(addr, slash + 1);
				if (!match(prefix, /^[0-9]{1,2}$/) || int(prefix) > 32) continue;
				addr = substr(addr, 0, slash);
			}
			if (valid_ipv4(addr)) ipaddr = addr;
		}
	}
	if (length(ipaddr) && (proto == '' || proto == 'static')) return ipaddr;
	return '';
};

function read_snapshot(dir, id, uid, max_bytes) {
	let d = ensure_dir(dir, uid, false);
	if (!d.ok) return { ok: false, error: d.error };
	if (d.missing) return { ok: false, error: 'not_found' };
	let path = dir + '/' + id + '.tar.gz';
	let st = fs.lstat(path);
	if (!st) return { ok: false, error: 'not_found' };
	if (st.type != 'file' || st.nlink != 1 || st.uid != uid || (st.mode & 0o077) != 0)
		return { ok: false, error: 'invalid_file' };
	if (st.size <= 0) return { ok: false, error: 'invalid_file' };
	if (st.size > max_bytes) return { ok: false, error: 'too_large', max_bytes };
	let meta = read_meta(dir, id, uid, st.mtime);
	return { ok: true, path, st, meta };
};

function build_restore_argv(opts, path) {
	let cmd = opts?.sysupgrade ?? DEFAULT_SYSUPGRADE;
	if (type(cmd) == 'array') {
		if (!length(cmd)) return null;
		return [ ...cmd, '-r', path ];
	}
	if (type(cmd) != 'string' || !length(cmd)) return null;
	return [ cmd, '-r', path ];
};

function restore_target(opts) {
	return opts?.reboot ?? '/sbin/reboot';
};

function schedule_reboot(opts) {
	let delay = type(opts?.reboot_delay) == 'int' && opts.reboot_delay >= 0 ? opts.reboot_delay : 2;
	let cmd = '(sleep ' + delay + '; ' + shell_quote(restore_target(opts)) + ') >/dev/null 2>&1 &';
	return system([ '/bin/sh', '-c', cmd ], 5000) === 0;
};

export function inspect(args, opts) {
	args ??= {};
	opts ??= {};
	let id = args.id;
	if (!valid_id(id)) return { ok: false, error: 'invalid_id' };
	let dir = opts.dir ?? DEFAULT_DIR;
	let uid = expected_uid(opts);
	let max_bytes = type(opts.max_restore_bytes) == 'int' && opts.max_restore_bytes > 0
		? opts.max_restore_bytes : MAX_RESTORE_BYTES;
	let snap = read_snapshot(dir, id, uid, max_bytes);
	if (!snap.ok) return snap;
	let check = validate_archive(snap.path, opts);
	if (!check.ok) return check;
	let model = router_model(opts);
	if (!length(model.id)) return { ok: false, error: 'model_unavailable' };
	if (!length(snap.meta.model)) return { ok: false, error: 'model_unknown' };
	if (snap.meta.model != model.id)
		return { ok: false, error: 'model_mismatch', model: snap.meta.model, current: model.id };
	let max_snapshots = type(opts.max_snapshots) == 'int' && opts.max_snapshots > 0 ? opts.max_snapshots : MAX_SNAPSHOTS;
	let others = filter(scan_snapshots(dir, uid), (s) => s.id != id);
	sort(others, (a, b) => a.id == b.id ? 0 : (a.id < b.id ? -1 : 1));
	let prune = length(others) > max_snapshots - 2 ? others[0] : null;
	return {
		ok: true,
		snapshot: {
			id,
			created: snap.meta.created,
			size: snap.st.size,
			note: snap.meta.note,
			model: snap.meta.model,
			model_name: length(snap.meta.model_name) ? snap.meta.model_name : snap.meta.model,
			version: snap.meta.version,
			address: archive_lan_address(snap.path, opts),
			files: check.files,
			prune: prune ? { id: prune.id, created: prune.created, note: prune.note } : null
		}
	};
};

export function restore(args, opts) {
	args ??= {};
	opts ??= {};
	let id = args.id;
	if (!valid_id(id)) return { ok: false, error: 'invalid_id' };
	let dir = opts.dir ?? DEFAULT_DIR;
	let uid = expected_uid(opts);
	let max_bytes = type(opts.max_restore_bytes) == 'int' && opts.max_restore_bytes > 0
		? opts.max_restore_bytes : MAX_RESTORE_BYTES;
	let snap = read_snapshot(dir, id, uid, max_bytes);
	if (!snap.ok) return snap;

	let raw = null;
	try { raw = fs.readfile(snap.path, max_bytes + 1); } catch (e) {}
	let st2 = fs.lstat(snap.path);
	if (type(raw) != 'string' || length(raw) != snap.st.size || length(raw) > max_bytes ||
	    !st2 || st2.inode != snap.st.inode || st2.type != 'file' || st2.nlink != 1 ||
	    st2.uid != uid || (st2.mode & 0o077) != 0 || st2.size != length(raw))
		return { ok: false, error: 'invalid_file' };

	let tmp_dir = opts.tmp_dir ?? '/tmp';
	let tmp = tmp_dir + '/easywrt-restore-' + random_hex(8) + '.tar.gz';
	let cleanup = () => { fs.unlink(tmp); };
	let tf = fs.open(tmp, 'wxe', 0o600);
	if (!tf) return { ok: false, error: 'storage' };
	let wrote = tf.write(raw);
	let closed = tf.close();
	let tst = fs.lstat(tmp);
	if (!closed || wrote != length(raw) || !tst || tst.type != 'file' || tst.nlink != 1 ||
	    tst.uid != uid || (tst.mode & 0o777) != 0o600 || tst.size != length(raw)) {
		cleanup();
		return { ok: false, error: 'storage' };
	}

	let check = validate_archive(tmp, opts);
	if (!check.ok) { cleanup(); return check; }
	let model = router_model(opts);
	if (!length(model.id)) { cleanup(); return { ok: false, error: 'model_unavailable' }; }
	if (!length(snap.meta.model)) { cleanup(); return { ok: false, error: 'model_unknown' }; }
	if (snap.meta.model != model.id) {
		cleanup();
		return { ok: false, error: 'model_mismatch', model: snap.meta.model, current: model.id };
	}

	let argv = build_restore_argv(opts, tmp);
	if (!argv || !fs.access(argv[0], 'x')) { cleanup(); return { ok: false, error: 'sysupgrade_missing' }; }
	let reboot = restore_target(opts);
	if (!fs.access(reboot, 'x')) { cleanup(); return { ok: false, error: 'reboot_missing' }; }

	let fresh = create({ note: 'Before restore', keep_id: id }, opts);
	if (!fresh || fresh.ok !== true || !fresh.snapshot?.id) {
		cleanup();
		return { ok: false, error: 'snapshot_failed', reason: fresh?.error ?? 'unknown' };
	}
	let fresh_path = dir + '/' + fresh.snapshot.id + '.tar.gz';
	let timeout = type(opts.restore_timeout) == 'int' && opts.restore_timeout > 0 ? opts.restore_timeout : 60000;
	let rc = system(argv, timeout);
	if (rc !== 0) {
		cleanup();
		let rollback = build_restore_argv(opts, fresh_path);
		let rolled_back = !!(rollback && system(rollback, timeout) === 0);
		return { ok: false, error: 'restore_failed', rolled_back, backup_id: fresh.snapshot.id };
	}
	cleanup();
	schedule_reboot(opts);
	return { ok: true, reboot: true, backup_id: fresh.snapshot.id };
};
