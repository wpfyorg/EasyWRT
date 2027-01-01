// SPDX-License-Identifier: GPL-2.0-only
// cortex.backup: on-router configuration snapshots via sysupgrade -b.
//
// Backups contain router secrets (passwords, SSH keys, VPN keys). Storage is
// strictly root-only (0700 directory, 0600 files), capped to avoid flash wear,
// guarded against recursive sysupgrade inclusion, and written atomically.
'use strict';

import * as fs from 'fs';
import { LOCK_GRACE, lock_is_stale, lock_release, lock_remove_stale } from 'cortex.update';

export const DEFAULT_DIR = '/etc/easywrt-backups';
export const DEFAULT_SYSUPGRADE = '/sbin/sysupgrade';
export const DEFAULT_SYSUPGRADE_CONF = '/etc/sysupgrade.conf';
export const DEFAULT_KEEP_DIR = '/lib/upgrade/keep.d';
export const MAX_SNAPSHOTS = 5;
export const MIN_FREE_KB = 512;
// Conservative raw cap so base64 (~4/3x) plus JSON/ubus framing fits under ubus's 1 MiB message limit.
export const MAX_DOWNLOAD_BYTES = 700 * 1024;
export const MAX_RESTORE_BYTES = 4 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
export const MAX_NOTE_LEN = 80;
export const MAX_META_BYTES = 4096;
const MAX_LIST_BYTES = 512 * 1024;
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

function cmd_timeout(opts, fallback) {
	let t = opts?.cmd_timeout;
	return type(t) == 'int' && t >= 0 ? t : fallback;
};

function build_sysupgrade_argv(opts, tmp_archive) {
	let cmd = opts?.sysupgrade ?? DEFAULT_SYSUPGRADE;
	if (type(cmd) == 'array') {
		if (!length(cmd)) return null;
		return [ ...cmd, '-b', tmp_archive ];
	}
	if (type(cmd) != 'string' || !length(cmd)) return null;
	return [ cmd, '-b', tmp_archive ];
}

function marker_path(dir) {
	return dir + '/.restore-pending';
};

function read_marker(dir, uid) {
	let path = marker_path(dir);
	let st = fs.lstat(path);
	if (!st || st.type != 'file' || st.uid != uid || st.nlink != 1 || (st.mode & 0o077) != 0) return null;
	if (st.size <= 0 || st.size > 4096) return null;
	let body = fs.readfile(path, 4096);
	if (type(body) != 'string' || length(body) != st.size) return null;
	let obj = null;
	try { obj = json(body); } catch (e) { obj = null; }
	return type(obj) == 'object' ? obj : null;
};

function marker_blocks(m) {
	if (!m) return false;
	let attempts = type(m.attempts) == 'int' && m.attempts >= 0 ? m.attempts : 0;
	return attempts < 2;
};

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
	let marker = read_marker(dir, uid);
	let recovery = null;
	if (marker && valid_id(marker.fresh)) {
		let attempts = type(marker.attempts) == 'int' && marker.attempts >= 0 ? marker.attempts : 0;
		recovery = { backup_id: marker.fresh, attempts, failed: attempts >= 2 };
	}
	return { ok: true, snapshots: snaps, max_snapshots, free_kb, recovery };
};

function prune_locked(dir, uid, keep_ids, max_snapshots) {
	let all = scan_snapshots(dir, uid);
	let keep = filter(all, (s) => index(keep_ids, s.id) >= 0);
	let others = filter(all, (s) => index(keep_ids, s.id) < 0);
	sort(others, (a, b) => a.id == b.id ? 0 : (a.id < b.id ? -1 : 1));
	let allowed = max_snapshots - length(keep);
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
};

function remove_snapshot_files(dir, uid, id) {
	let ap = dir + '/' + id + '.tar.gz';
	let ast = fs.lstat(ap);
	if (ast && ast.type == 'file' && ast.uid == uid) fs.unlink(ap);
	let mp = dir + '/' + id + '.meta';
	let mst = fs.lstat(mp);
	if (mst && mst.type == 'file' && mst.uid == uid) fs.unlink(mp);
};

function create_locked(args, opts) {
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

	let unlock = () => {};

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
	let rc = system([ '/bin/sh', '-c', 'exec "$@" >/dev/null', 'backup', ...argv ], cmd_timeout(opts, 15000));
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

	if (system([ 'gunzip', '-t', tmp_archive ], cmd_timeout(opts, 5000)) !== 0) {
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
	// A restore defers pruning until the restore itself has succeeded.
	if (!opts.defer_prune) {
		let keep_ids = [ id ];
		if (keep_id && keep_id != id) push(keep_ids, keep_id);
		let marker = read_marker(dir, uid);
		if (marker && valid_id(marker.fresh)) push(keep_ids, marker.fresh);
		prune_locked(dir, uid, keep_ids, max_snapshots);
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

export function create(args, opts) {
	args ??= {};
	opts ??= {};
	let dir = opts.dir ?? DEFAULT_DIR;
	let uid = expected_uid(opts);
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
	let res = create_locked(args, opts);
	lock.close();
	return res;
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
	let marker = read_marker(dir, uid);
	if (marker && marker_blocks(marker) && marker.fresh == id) {
		lock.close();
		return { ok: false, error: 'recovery_needed' };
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

/* Run a command in its own process group and kill the whole group on timeout.
   A plain system() timeout only kills the direct child, leaving tar or other
   helpers writing while rollback runs. */
function run_argv_timeout(argv, timeout) {
	if (!(timeout > 0)) return system(argv, 0);
	let cmd = '';
	for (let a in argv) cmd += (length(cmd) ? ' ' : '') + shell_quote(a);
	let seconds = int((timeout + 999) / 1000);
	if (seconds < 1) seconds = 1;
	let script =
		'if command -v setsid >/dev/null 2>&1; then\n' +
		'  setsid ' + cmd + ' &\n' +
		'else\n' +
		'  set -m\n' +
		'  ' + cmd + ' &\n' +
		'fi\n' +
		'child=$!\n' +
		'if command -v setsid >/dev/null 2>&1; then\n' +
		'  setsid /bin/sh -c \'sleep "$1"; kill -KILL -"$2" 2>/dev/null; kill -KILL "$2" 2>/dev/null\' sh ' + seconds + ' "$child" >/dev/null 2>&1 &\n' +
		'else\n' +
		'  (sleep ' + seconds + '; kill -KILL -$child 2>/dev/null; kill -KILL $child 2>/dev/null) >/dev/null 2>&1 &\n' +
		'fi\n' +
		'watchdog=$!\n' +
		'wait $child\n' +
		'rc=$?\n' +
		'if command -v pkill >/dev/null 2>&1; then pkill -KILL -P $watchdog 2>/dev/null; fi\n' +
		'kill -KILL -$watchdog 2>/dev/null\n' +
		'kill -KILL $watchdog 2>/dev/null\n' +
		'wait $watchdog 2>/dev/null\n' +
		'kill -KILL -$child 2>/dev/null\n' +
		'kill -KILL $child 2>/dev/null\n' +
		'exit $rc\n';
	return system(['/bin/sh', '-c', script], 0);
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

function tar_path(opts) {
	return type(opts?.tar) == 'string' && length(opts.tar) ? opts.tar : (fs.access(TAR, 'x') ? TAR : 'tar');
};

function archive_segments(path) {
	let out = [];
	for (let part in split(path, '/')) {
		if (part == '' || part == '.') continue;
		if (part == '..') {
			if (!length(out)) return null;
			pop(out);
			continue;
		}
		push(out, part);
	}
	return out;
};

function archive_target_allowed(entry, target, hardlink) {
	if (type(target) != 'string' || !length(target) || index(target, '\0') >= 0) return false;
	if (index(target, '\\') >= 0 || index(target, '\r') >= 0 || index(target, '\n') >= 0) return false;
	let segs;
	if (hardlink) {
		if (substr(target, 0, 1) == '/') return false;
		segs = archive_segments(target);
	} else {
		let base = split(entry, '/');
		pop(base);
		if (substr(target, 0, 1) == '/') segs = archive_segments(target);
		else segs = archive_segments(join('/', base) + '/' + target);
	}
	if (!segs || !length(segs)) return false;
	let roots = [ 'etc', 'root', 'usr', 'lib', 'lib64', 'bin', 'sbin', 'var', 'home', 'opt', 'srv', 'www' ];
	return index(roots, segs[0]) >= 0;
};

/* Snapshots are written by this router's own sysupgrade into a folder only
   root can read, so a listing that reads to the end is enough here.
   Verbose output gives the entry type; plain -t only gives names. */
function validate_archive(path, opts) {
	let head = null;
	try { head = fs.readfile(path, 2); } catch (e) {}
	if (type(head) != 'string' || ord(head, 0) != 0x1f || ord(head, 1) != 0x8b) return { ok: false, error: 'invalid_archive' };
	let r = run_capture([ tar_path(opts), '-tvzf', path ], MAX_LIST_BYTES);
	if (!r || r.rc !== 0 || r.too_big) return { ok: false, error: 'invalid_archive' };
	let files = [], has_etc = false, unpacked = 0;
	let max_unpacked = type(opts?.max_unpacked_bytes) == 'int' && opts.max_unpacked_bytes > 0
		? opts.max_unpacked_bytes : MAX_UNPACKED_BYTES;
	for (let line in split(r.out, '\n')) {
		if (!length(trim(line))) continue;
		let m = match(line, /^([dlcbpsh-])[rwxXsStT-]{9}[.+?]?[ \t]+[^ \t]+[ \t]+([0-9]+)(,[ \t]*[0-9]+)?[ \t]+[0-9]{4}-[0-9]{2}-[0-9]{2}[ \t]+[0-9]{2}:[0-9]{2}(:[0-9]{2})?[ \t]+(.+)$/);
		if (!m) m = match(line, /^([dlcbpsh-])[rwxXsStT-]{9}[.+?]?[ \t]+[0-9]+[ \t]+[^ \t]+[ \t]+[^ \t]+[ \t]+([0-9]+)(,[ \t]*[0-9]+)?[ \t]+[A-Za-z]{3}[ \t]+[0-9]{1,2}[ \t]+[0-9]{2}:[0-9]{2}(:[0-9]{2})?[ \t]+(.+)$/);
		if (!m) m = match(line, /^([dlcbpsh-])[rwxXsStT-]{9}[.+?]?[ \t]+[0-9]+[ \t]+[^ \t]+[ \t]+[^ \t]+[ \t]+([0-9]+)(,[ \t]*[0-9]+)?[ \t]+[A-Za-z]{3}[ \t]+[0-9]{1,2}[ \t]+[0-9]{4}[ \t]+(.+)$/);
		if (!m) return { ok: false, error: 'invalid_archive' };
		let kind = m[1];
		let rest = type(m[5]) == 'string' ? m[5] : m[4];
		if (kind != '-' && kind != 'd' && kind != 'l' && kind != 'h')
			return { ok: false, error: 'unsafe_archive' };
		unpacked += int(m[2]);
		if (unpacked > max_unpacked) return { ok: false, error: 'unsafe_archive' };
		let arrows = 0, linkto = 0;
		let off = 0;
		while (true) {
			let p = index(substr(rest, off), ' -> ');
			if (p < 0) break;
			arrows++; off += p + 4;
		}
		off = 0;
		while (true) {
			let p = index(substr(rest, off), ' link to ');
			if (p < 0) break;
			linkto++; off += p + 9;
		}
		let name = rest, target = null;
		let hard = kind == 'h' || (kind == '-' && linkto == 1 && arrows == 0);
		if (kind == 'l' || hard) {
			if (arrows + linkto != 1) return { ok: false, error: 'unsafe_archive' };
			let sep = arrows == 1 ? index(rest, ' -> ') : index(rest, ' link to ');
			name = substr(rest, 0, sep);
			target = substr(rest, sep + (arrows == 1 ? 4 : 9));
		} else if (arrows + linkto > 0) {
			return { ok: false, error: 'unsafe_archive' };
		}
		while (substr(name, 0, 2) == './') name = substr(name, 2);
		if (!length(name)) return { ok: false, error: 'unsafe_archive' };
		if (substr(name, 0, 1) == '/' || index(name, '\0') >= 0 || index(name, '\n') >= 0 ||
		    index(name, '\\') >= 0 || index(name, '\r') >= 0 || index(split(name, '/'), '..') >= 0)
			return { ok: false, error: 'unsafe_archive' };
		if (kind == 'l' || hard) {
			if (!archive_target_allowed(name, target, hard))
				return { ok: false, error: 'unsafe_archive' };
		}
		if (substr(name, 0, 4) == 'etc/' || name == 'etc') has_etc = true;
		if (kind != 'd' && substr(name, -1) != '/') push(files, name);
	}
	if (!length(files) || !has_etc) return { ok: false, error: 'invalid_archive' };
	return { ok: true, files, unpacked };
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

function uci_words(line) {
	let words = [], word = '', i = 0, n = length(line);
	while (i < n) {
		while (i < n && (substr(line, i, 1) == ' ' || substr(line, i, 1) == '\t' || substr(line, i, 1) == '\r')) i++;
		if (i >= n) break;
		word = '';
		while (i < n) {
			let c = substr(line, i, 1);
			if (c == ' ' || c == '\t' || c == '\r') break;
			if (c == "'") {
				i++;
				let end = index(substr(line, i), "'");
				if (end < 0) { word += substr(line, i); i = n; }
				else { word += substr(line, i, end); i += end + 1; }
			} else if (c == '"') {
				i++;
				while (i < n) {
					let d = substr(line, i, 1);
					if (d == '"') { i++; break; }
					if (d == '\\' && i + 1 < n) {
						let e = substr(line, i + 1, 1);
						i += 2;
						if (e == 'n') word += '\n';
						else if (e == 't') word += '\t';
						else if (e == 'r') word += '\r';
						else word += e;
					} else { word += d; i++; }
				}
			} else if (c == '\\' && i + 1 < n) {
				word += substr(line, i + 1, 1);
				i += 2;
			} else { word += c; i++; }
		}
		push(words, word);
	}
	return words;
};

function archive_lan_address(path, opts) {
	let r = run_capture([ tar_path(opts), '-xzOf', path, 'etc/config/network' ], 65536);
	if (!r || r.rc !== 0 || r.too_big) return '';
	let proto = '', ipaddr = '';
	let in_lan = false;
	for (let line in split(r.out, '\n')) {
		let s = trim(line);
		let w = uci_words(s);
		if (!length(w)) continue;
		if (w[0] == 'config') {
			in_lan = (w[1] == 'interface' && w[2] == 'lan');
			continue;
		}
		if (!in_lan) continue;
		if (w[0] == 'option' && w[1] == 'proto' && length(w) > 2) proto = w[2];
		if ((w[0] == 'option' || w[0] == 'list') && w[1] == 'ipaddr' && !length(ipaddr) && length(w) > 2) {
			let addr = w[2];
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
	let target = restore_target(opts);
	if (!fs.access(target, 'x')) return false;
	let delay = type(opts?.reboot_delay) == 'int' && opts.reboot_delay >= 0 ? opts.reboot_delay : 2;
	let inner = '(sleep ' + delay + '; ' + shell_quote(target) + ') >/dev/null 2>&1 &';
	let cmd = 'if command -v setsid >/dev/null 2>&1; then setsid /bin/sh -c ' + shell_quote(inner) + '; else ' + inner + ' fi';
	return system([ '/bin/sh', '-c', cmd ], cmd_timeout(opts, 5000)) === 0;
};

export function inspect(args, opts) {
	args ??= {};
	opts ??= {};
	let id = args.id;
	if (!valid_id(id)) return { ok: false, error: 'invalid_id' };
	let dir = opts.dir ?? DEFAULT_DIR;
	let uid = expected_uid(opts);
	if (marker_blocks(read_marker(dir, uid))) return { ok: false, error: 'recovery_needed' };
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

const DEFAULT_STATUS_FILE = '/tmp/easywrt-restore-status.json';

function current_pid() {
	let raw = null;
	try { raw = fs.readfile('/proc/self/stat', 256); } catch (e) {}
	if (type(raw) != 'string') return null;
	let p = split(raw, ' ')[0];
	return match(p, /^[0-9]+$/) ? int(p) : null;
};

function proc_dir(opts) {
	return type(opts?.proc_dir) == 'string' && length(opts.proc_dir) ? opts.proc_dir : '/proc';
};

function proc_start_time(pid, proc) {
	if (!(type(pid) == 'int' && pid > 0)) return null;
	let raw = null;
	try { raw = fs.readfile(proc + '/' + pid + '/stat', 1024); } catch (e) {}
	if (type(raw) != 'string') return null;
	let parts = split(raw, ')');
	if (length(parts) < 2) return null;
	let fields = split(trim(parts[length(parts) - 1]), ' ');
	if (length(fields) < 20) return null;
	let start = fields[19];
	return match(start, /^[0-9]+$/) ? start : null;
};

function status_path(opts) {
	return type(opts?.status_file) == 'string' && length(opts.status_file) ? opts.status_file : DEFAULT_STATUS_FILE;
};

function status_write(opts, obj) {
	let path = status_path(opts);
	let tmp = path + '.tmp';
	let uid = expected_uid(opts);
	try { fs.unlink(tmp); } catch (e) {}
	let f = fs.open(tmp, 'wxe', 0o600);
	if (!f) return false;
	let body = sprintf('%J', obj);
	let wrote = f.write(body);
	let closed = f.close();
	if (!closed || wrote != length(body)) {
		try { fs.unlink(tmp); } catch (e) {}
		return false;
	}
	fs.chmod(tmp, 0o600);
	let st = fs.lstat(tmp);
	if (!st || st.type != 'file' || st.uid != uid || st.nlink != 1 || (st.mode & 0o777) != 0o600) {
		try { fs.unlink(tmp); } catch (e) {}
		return false;
	}
	if (!fs.rename(tmp, path)) {
		try { fs.unlink(tmp); } catch (e) {}
		return false;
	}
	return true;
};

function status_read_raw(opts) {
	let path = status_path(opts);
	let uid = expected_uid(opts);
	let st = fs.lstat(path);
	if (!st || st.type != 'file' || st.uid != uid || st.nlink != 1 || (st.mode & 0o077) != 0) return null;
	if (st.size <= 0 || st.size > 16384) return null;
	let body = fs.readfile(path, 16384);
	if (type(body) != 'string' || length(body) != st.size) return null;
	let obj = null;
	try { obj = json(body); } catch (e) { obj = null; }
	return type(obj) == 'object' ? obj : null;
};

export function restore_status(opts) {
	opts ??= {};
	let s = status_read_raw(opts);
	if (!s) return null;
	if (!s.done) {
		let pid = s.pid;
		let proc = proc_dir(opts);
		let stopped = false;
		if (type(pid) == 'int' && pid > 0) {
			if (fs.lstat(proc + '/self')) {
				if (!fs.lstat(proc + '/' + pid)) {
					stopped = true;
				} else if (type(s.pid_start) == 'string' && length(s.pid_start)) {
					let now_start = proc_start_time(pid, proc);
					if (now_start == null || now_start != s.pid_start) stopped = true;
				}
			}
		} else if (pid == null && time() - int(s.started ?? 0) > 15) {
			stopped = true;
		}
		if (stopped) {
			s.done = true;
			s.ok = false;
			s.error = 'job_stopped';
			if (s.changed !== true && s.phase != 'starting' && s.phase != 'preparing')
				s.changed = true;
		}
	}
	return s;
};

function addon_lock_path(opts) {
	if (type(opts?.addon_lock) == 'string' && length(opts.addon_lock)) return opts.addon_lock;
	if (type(opts?.dir) == 'string' && length(opts.dir) && opts.dir != DEFAULT_DIR)
		return opts.dir + '/.addon-lock';
	return '/var/lock/easywrt-addons.lock';
};

function update_job_path(opts) {
	return type(opts?.update_job) == 'string' && length(opts.update_job)
		? opts.update_job : '/tmp/easywrt-update/job.json';
};

function lock_cfg(opts) {
	let job = update_job_path(opts);
	let parts = split(job, '/');
	pop(parts);
	let cfg = { lock: addon_lock_path(opts), dir: length(parts) ? join('/', parts) : '/', job_file: job };
	if (type(opts?.proc_dir) == 'string' && length(opts.proc_dir)) cfg.proc_dir = opts.proc_dir;
	return cfg;
};

function addon_lock_busy(opts) {
	let cfg = lock_cfg(opts);
	if (!fs.stat(cfg.lock)) return false;
	return !lock_is_stale(cfg);
};

function update_job_busy(opts) {
	let path = update_job_path(opts);
	let j = null;
	try { j = json(fs.readfile(path) ?? ''); } catch (e) { j = null; }
	if (type(j) != 'object' || j.done === true) return false;
	if (type(j.pid) == 'int' && j.pid > 0) {
		let proc = proc_dir(opts);
		if (fs.lstat(proc + '/self') && !fs.lstat(proc + '/' + j.pid)) return false;
		return true;
	}
	if (j.pid == null) {
		let t0 = type(j.t0) == 'int' ? j.t0 : 0;
		return time() - t0 <= LOCK_GRACE;
	}
	return true;
};

function restore_lock_acquire(opts) {
	let path = addon_lock_path(opts);
	let cfg = lock_cfg(opts);
	let guard = fs.open(path + '.guard', 'a', 0o600);
	if (!guard) return false;
	if (!guard.lock('x')) { guard.close(); return false; }
	let ok = false;
	if (!update_job_busy(opts)) {
		if (fs.stat(path) && lock_is_stale(cfg)) lock_remove_stale(cfg);
		if (!fs.stat(path) && fs.mkdir(path, 0o700)) {
			let token = 'addon:' + (current_pid() ?? 0) + ':backup_restore';
			let n = fs.writefile(path + '/owner', token);
			if (n == null || n != length(token)) {
				fs.unlink(path + '/owner');
				fs.rmdir(path);
			} else {
				ok = true;
			}
		}
	}
	guard.close();
	return ok;
};

function restore_lock_release(opts) {
	let token = 'addon:' + (current_pid() ?? 0) + ':backup_restore';
	lock_release(lock_cfg(opts), token);
};

function start_lock_path(opts) {
	if (type(opts?.dir) == 'string' && length(opts.dir) && opts.dir != DEFAULT_DIR)
		return opts.dir + '/.restore-start.lock';
	return '/var/lock/easywrt-backup-start.lock';
};

export function start_restore(args, opts) {
	args ??= {};
	opts ??= {};
	let id = args.id;
	if (!valid_id(id)) return { ok: false, error: 'invalid_id' };
	let sl = fs.open(start_lock_path(opts), 'a', 0o600);
	if (!sl || !sl.lock('xn')) {
		if (sl) sl.close();
		return { ok: false, error: 'busy' };
	}
	let prev = restore_status(opts);
	if (prev && (!prev.done || (prev.phase == 'rebooting' && prev.ok === true &&
	    time() - int(prev.started ?? 0) < 60))) {
		sl.close();
		return { ok: false, error: 'busy' };
	}
	let guard = fs.open(addon_lock_path(opts) + '.guard', 'a', 0o600);
	if (!guard || !guard.lock('x')) {
		if (guard) guard.close();
		sl.close();
		return { ok: false, error: 'busy' };
	}
	let lcfg = lock_cfg(opts);
	if (fs.stat(lcfg.lock) && lock_is_stale(lcfg)) lock_remove_stale(lcfg);
	let busy = addon_lock_busy(opts) || update_job_busy(opts);
	guard.close();
	if (busy) {
		sl.close();
		return { ok: false, error: 'busy' };
	}
	let token = random_hex(8);
	let job = {
		token, id, started: time(), done: false, ok: null, phase: 'starting',
		backup_id: null, changed: false, rolled_back: null, restored: false,
		reboot: false, error: null, pid: null
	};
	if (!status_write(opts, job)) {
		sl.close();
		return { ok: false, error: 'storage' };
	}
	let svc = 'easywrt-backup-restore';
	let cmd = '/usr/bin/ucode /usr/libexec/easywrt-backup restore-job ' + shell_quote(token) + ' ' + shell_quote(id) + ' </dev/null >/dev/null 2>&1';
	let doc = { name: svc, instances: { run: { command: [ '/bin/sh', '-c', cmd ] } } };
	let del = 'ubus -t 5 call service delete ' + shell_quote(sprintf('%J', { name: svc })) + ' >/dev/null 2>&1 </dev/null';
	let set = 'ubus -t 5 call service set ' + shell_quote(sprintf('%J', doc)) + ' >/dev/null 2>&1 </dev/null';
	let inner = '(' + del + '; ' + set + ') >/dev/null 2>&1 </dev/null &';
	let launch = 'if command -v setsid >/dev/null 2>&1; then setsid /bin/sh -c ' + shell_quote(inner) + '; else ' + inner + ' fi';
	system([ '/bin/sh', '-c', launch ], 1000);
	sl.close();
	return { ok: true, started: true, job };
};

function recovery_init(opts) {
	let init = type(opts?.recovery_init) == 'string' && length(opts.recovery_init)
		? opts.recovery_init : '/etc/init.d/easywrt-backup-recover';
	return fs.access(init, 'x') ? init : null;
};

function ensure_recovery_enabled(opts) {
	let init = recovery_init(opts);
	if (!init) return false;
	if (system([ init, 'enable' ], cmd_timeout(opts, 5000)) !== 0) return false;
	if (system([ 'sync' ], cmd_timeout(opts, 5000)) !== 0) return false;
	return true;
};

function disable_recovery(opts) {
	let init = recovery_init(opts);
	if (!init) return true;
	let a = system([ init, 'disable' ], cmd_timeout(opts, 5000)) === 0;
	let b = system([ 'sync' ], cmd_timeout(opts, 5000)) === 0;
	return a && b;
};

function write_marker(dir, uid, obj) {
	let path = marker_path(dir);
	let tmp = path + '.tmp';
	try { fs.unlink(tmp); } catch (e) {}
	let f = fs.open(tmp, 'wxe', 0o600);
	if (!f) return false;
	let body = sprintf('%J', obj);
	let wrote = f.write(body);
	let closed = f.close();
	if (!closed || wrote != length(body)) {
		try { fs.unlink(tmp); } catch (e) {}
		return false;
	}
	fs.chmod(tmp, 0o600);
	let st = fs.lstat(tmp);
	if (!st || st.type != 'file' || st.uid != uid || st.nlink != 1 || (st.mode & 0o777) != 0o600) {
		try { fs.unlink(tmp); } catch (e) {}
		return false;
	}
	if (!fs.rename(tmp, path)) {
		try { fs.unlink(tmp); } catch (e) {}
		return false;
	}
	return true;
};

function clear_marker(dir, uid) {
	let path = marker_path(dir);
	let st = fs.lstat(path);
	if (!st) return true;
	if (st.type != 'file' || st.uid != uid) return false;
	return !!fs.unlink(path);
};

export function recover_pending(opts) {
	opts ??= {};
	let dir = opts.dir ?? DEFAULT_DIR;
	let uid = expected_uid(opts);
	let timeout = type(opts.restore_timeout) == 'int' && opts.restore_timeout >= 0
		? opts.restore_timeout : cmd_timeout(opts, 60000);
	let m = read_marker(dir, uid);
	if (!m) {
		disable_recovery(opts);
		return { ok: true, none: true };
	}
	if (!valid_id(m.fresh) || (m.id != null && !valid_id(m.id)) || type(m.started) != 'int' || m.started <= 0) {
		disable_recovery(opts);
		return { ok: false, error: 'recover_failed' };
	}
	let current_version = router_version(opts);
	let stale_version = type(m.version) == 'string' && length(m.version) && length(current_version) && m.version != current_version;
	if (stale_version || time() - m.started > 24 * 3600) {
		if (!clear_marker(dir, uid) || system([ 'sync' ], cmd_timeout(opts, 5000)) !== 0)
			return { ok: false, error: 'recover_failed' };
		disable_recovery(opts);
		return { ok: true, none: true, stale: true };
	}
	let attempts = type(m.attempts) == 'int' && m.attempts >= 0 ? m.attempts : 0;
	if (attempts >= 2) {
		disable_recovery(opts);
		return { ok: false, error: 'recover_failed', exhausted: true, attempts, backup_id: m.fresh };
	}
	let next_attempts = attempts + 1;
	let give_up = () => {
		if (next_attempts >= 2) disable_recovery(opts);
		return { ok: false, error: 'recover_failed', exhausted: next_attempts >= 2,
			attempts: next_attempts, backup_id: m.fresh };
	};
	let retry_marker = {};
	for (let k in m) retry_marker[k] = m[k];
	retry_marker.attempts = next_attempts;
	if (!write_marker(dir, uid, retry_marker) || system([ 'sync' ], cmd_timeout(opts, 5000)) !== 0)
		return { ok: false, error: 'recover_failed', backup_id: m.fresh };
	let max_bytes = type(opts.max_restore_bytes) == 'int' && opts.max_restore_bytes > 0
		? opts.max_restore_bytes : MAX_RESTORE_BYTES;
	let snap = read_snapshot(dir, m.fresh, uid, max_bytes);
	if (!snap.ok) return give_up();
	let check = validate_archive(snap.path, opts);
	if (!check.ok) return give_up();
	let model = router_model(opts);
	if (!length(model.id) || !length(snap.meta.model) || snap.meta.model != model.id) return give_up();
	let argv = build_restore_argv(opts, snap.path);
	if (!argv || !fs.access(argv[0], 'x')) return give_up();
	if (run_argv_timeout(argv, timeout) !== 0) return give_up();
	if (system([ 'sync' ], cmd_timeout(opts, 5000)) !== 0) return give_up();
	if (!clear_marker(dir, uid)) return give_up();
	system([ 'sync' ], cmd_timeout(opts, 5000));
	disable_recovery(opts);
	if (!schedule_reboot(opts))
		return { ok: false, error: 'reboot_failed', restored: true, backup_id: m.fresh, id: m.id ?? null };
	return { ok: true, recovered: true, backup_id: m.fresh, id: m.id ?? null };
};

export function restore(args, opts) {
	args ??= {};
	opts ??= {};
	let id = args.id;
	if (!valid_id(id)) return { ok: false, error: 'invalid_id' };
	let dir = opts.dir ?? DEFAULT_DIR;
	let uid = expected_uid(opts);
	if (marker_blocks(read_marker(dir, uid))) return { ok: false, error: 'recovery_needed' };
	let max_bytes = type(opts.max_restore_bytes) == 'int' && opts.max_restore_bytes > 0
		? opts.max_restore_bytes : MAX_RESTORE_BYTES;
	let snap = read_snapshot(dir, id, uid, max_bytes);
	if (!snap.ok) return snap;

	let tmp_dir = opts.tmp_dir ?? '/tmp';
	let tmp = tmp_dir + '/easywrt-restore-' + random_hex(8) + '.tar.gz';
	let cleanup = () => { fs.unlink(tmp); };
	let sf = fs.open(snap.path, 'r');
	if (!sf) return { ok: false, error: 'invalid_file' };
	let tf = fs.open(tmp, 'wxe', 0o600);
	if (!tf) { sf.close(); return { ok: false, error: 'storage' }; }
	let total = 0, copy_ok = true;
	while (true) {
		let chunk = sf.read(65536);
		if (type(chunk) != 'string' || !length(chunk)) break;
		total += length(chunk);
		if (total > max_bytes || tf.write(chunk) != length(chunk)) { copy_ok = false; break; }
	}
	sf.close();
	let closed = tf.close();
	let st2 = fs.lstat(snap.path);
	let tst = fs.lstat(tmp);
	if (!copy_ok || !closed || total != snap.st.size || !st2 || st2.inode != snap.st.inode ||
	    st2.type != 'file' || st2.nlink != 1 || st2.uid != uid || (st2.mode & 0o077) != 0 || st2.size != total) {
		cleanup();
		return { ok: false, error: 'invalid_file' };
	}
	if (!tst || tst.type != 'file' || tst.nlink != 1 || tst.uid != uid ||
	    (tst.mode & 0o777) != 0o600 || tst.size != total) {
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

	let lock = fs.open(dir, 're');
	if (!lock || !lock.lock('xn')) {
		if (lock) lock.close();
		cleanup();
		return { ok: false, error: 'busy' };
	}
	if (marker_blocks(read_marker(dir, uid))) {
		lock.close();
		cleanup();
		return { ok: false, error: 'recovery_needed' };
	}
	let copt = {};
	for (let k in opts) copt[k] = opts[k];
	copt.defer_prune = true;
	let fresh = create_locked({ note: 'Before restore', keep_id: id }, copt);
	if (!fresh || fresh.ok !== true || !fresh.snapshot?.id) {
		disable_recovery(opts);
		lock.close();
		cleanup();
		return { ok: false, error: 'snapshot_failed', reason: fresh?.error ?? 'unknown' };
	}
	let fresh_path = dir + '/' + fresh.snapshot.id + '.tar.gz';
	let max_snapshots = type(opts.max_snapshots) == 'int' && opts.max_snapshots > 0 ? opts.max_snapshots : MAX_SNAPSHOTS;
	let drop_fresh = () => { remove_snapshot_files(dir, uid, fresh.snapshot.id); };
	let fresh_st = fs.lstat(fresh_path);
	if (!fresh_st || fresh_st.type != 'file' || fresh_st.uid != uid || fresh_st.size <= 0 || fresh_st.size > max_bytes) {
		drop_fresh();
		disable_recovery(opts);
		lock.close();
		cleanup();
		return { ok: false, error: 'storage' };
	}
	let fresh_check = validate_archive(fresh_path, opts);
	if (!fresh_check.ok) {
		drop_fresh();
		disable_recovery(opts);
		lock.close();
		cleanup();
		return fresh_check;
	}
	let min_free_kb = type(opts.min_free_kb) == 'int' && opts.min_free_kb >= 0 ? opts.min_free_kb : MIN_FREE_KB;
	let unpacked_kb = int((check.unpacked + 1023) / 1024);
	let free_kb = free_space_kb(dir, opts);
	if (free_kb == null || free_kb < min_free_kb + unpacked_kb) {
		drop_fresh();
		disable_recovery(opts);
		lock.close();
		cleanup();
		return { ok: false, error: 'low_space', free_kb, min_free_kb, needed_kb: min_free_kb + unpacked_kb };
	}
	if (system([ 'sync' ], cmd_timeout(opts, 5000)) !== 0) {
		drop_fresh();
		disable_recovery(opts);
		lock.close();
		cleanup();
		return { ok: false, error: 'storage' };
	}
	if (!ensure_recovery_enabled(opts)) {
		drop_fresh();
		lock.close();
		cleanup();
		return { ok: false, error: 'recovery_unavailable' };
	}
	let progress = (patch) => {
		if (type(opts.on_progress) == 'function') {
			try { return opts.on_progress(patch) !== false; } catch (e) { return false; }
		}
		return true;
	};
	if (!write_marker(dir, uid, { id, fresh: fresh.snapshot.id, started: time(), version: router_version(opts), attempts: 0 })) {
		drop_fresh();
		disable_recovery(opts);
		lock.close();
		cleanup();
		return { ok: false, error: 'storage' };
	}
	if (system([ 'sync' ], cmd_timeout(opts, 5000)) !== 0) {
		clear_marker(dir, uid);
		disable_recovery(opts);
		drop_fresh();
		lock.close();
		cleanup();
		return { ok: false, error: 'storage' };
	}
	if (!progress({ phase: 'restoring', backup_id: fresh.snapshot.id, changed: true })) {
		let cleared = clear_marker(dir, uid);
		let synced = cleared && system([ 'sync' ], cmd_timeout(opts, 5000)) === 0;
		if (synced) disable_recovery(opts);
		drop_fresh();
		lock.close();
		cleanup();
		return { ok: false, error: 'storage' };
	}
	let timeout = type(opts.restore_timeout) == 'int' && opts.restore_timeout >= 0
		? opts.restore_timeout : cmd_timeout(opts, 60000);
	let rc = run_argv_timeout(argv, timeout);
	if (rc !== 0) {
		cleanup();
		progress({ phase: 'rolling_back', backup_id: fresh.snapshot.id, changed: true });
		let rollback = build_restore_argv(opts, fresh_path);
		let rolled_back = !!(rollback && run_argv_timeout(rollback, timeout) === 0);
		if (rolled_back) {
			let flushed = system([ 'sync' ], cmd_timeout(opts, 5000)) === 0;
			let cleared = flushed && clear_marker(dir, uid);
			let synced = cleared && system([ 'sync' ], cmd_timeout(opts, 5000)) === 0;
			if (!synced) {
				lock.close();
				return { ok: false, error: 'restore_failed', rolled_back, backup_id: fresh.snapshot.id, marker_cleared: false };
			}
			disable_recovery(opts);
		}
		lock.close();
		return { ok: false, error: 'restore_failed', rolled_back, backup_id: fresh.snapshot.id };
	}
	cleanup();
	// The snapshot restore has been applied and has its own safety copy.
	// Now, and only now, drop any older lockout copy so the next boot
	// cannot put that over this restore.
	let lockout_ok =
		system([ '/bin/rm', '-f', '/etc/cortex-rollback/config.tar.gz', '/etc/cortex-rollback/config.tar.gz.tmp',
			'/etc/cortex-rollback/pending', '/etc/cortex-rollback/pending.tmp', '/etc/cortex-rollback/confirmed',
			'/etc/cortex-rollback/conflict', '/etc/cortex-rollback/applied.sha', '/etc/cortex-rollback/attempts',
			'/etc/cortex-rollback/applied.sha.tmp', '/etc/cortex-rollback/attempts.tmp' ], cmd_timeout(opts, 5000)) === 0;
	lockout_ok = lockout_ok &&
		system([ '/bin/rm', '-rf', '/etc/cortex-rollback/restore.tmp' ], cmd_timeout(opts, 5000)) === 0;
	if (!lockout_ok || system([ 'sync' ], cmd_timeout(opts, 5000)) !== 0) {
		lock.close();
		return { ok: false, error: 'marker_failed', restored: true, backup_id: fresh.snapshot.id };
	}
	let cleared = clear_marker(dir, uid);
	let synced = cleared && system([ 'sync' ], cmd_timeout(opts, 5000)) === 0;
	if (!synced) {
		lock.close();
		return { ok: false, error: 'marker_failed', restored: true, backup_id: fresh.snapshot.id };
	}
	let disabled = disable_recovery(opts);
	prune_locked(dir, uid, [ id, fresh.snapshot.id ], max_snapshots);
	lock.close();
	if (!disabled)
		return { ok: false, error: 'recovery_unavailable', restored: true, backup_id: fresh.snapshot.id };
	if (!schedule_reboot(opts))
		return { ok: false, error: 'reboot_failed', restored: true, backup_id: fresh.snapshot.id };
	return { ok: true, reboot: true, backup_id: fresh.snapshot.id };
};

export function run_restore_job(token, id, opts) {
	opts ??= {};
	let base_status = () => ({
		token, id, started: time(), done: false, ok: null, phase: 'preparing',
		backup_id: null, changed: false, rolled_back: null, restored: false,
		reboot: false, error: null, pid: null
	});
	let own_status = () => {
		let cur = status_read_raw(opts);
		if (cur) return cur.token == token ? cur : null;
		if (fs.lstat(status_path(opts))) return null;
		return base_status();
	};
	let update = (patch) => {
		let cur = own_status();
		if (!cur) return null;
		for (let k in patch) cur[k] = patch[k];
		if (!status_write(opts, cur)) return null;
		return cur;
	};
	let initial = status_read_raw(opts);
	if (!initial || initial.token != token) return { ok: false, error: 'superseded' };
	let pid = current_pid();
	if (!update({ pid, pid_start: proc_start_time(pid, proc_dir(opts)), phase: 'preparing', changed: false }))
		return { ok: false, error: 'storage' };
	if (opts.lock_busy) {
		update({ done: true, ok: false, phase: 'failed', error: 'busy', changed: false });
		return { ok: false, error: 'busy' };
	}
	if (!restore_lock_acquire(opts)) {
		update({ done: true, ok: false, phase: 'failed', error: 'busy', changed: false });
		return { ok: false, error: 'busy' };
	}
	if (!own_status()) {
		restore_lock_release(opts);
		return { ok: false, error: 'superseded' };
	}
	let ropts = {};
	for (let k in opts) ropts[k] = opts[k];
	ropts.on_progress = (patch) => update(patch) != null;
	let result = restore({ id }, ropts);
	let cur = own_status();
	if (!cur) {
		restore_lock_release(opts);
		return { ok: false, error: 'superseded' };
	}
	if (result && result.ok === true) {
		if (!update({
			done: true, ok: true, phase: 'rebooting', changed: true,
			backup_id: result.backup_id ?? cur.backup_id ?? null,
			rolled_back: null, restored: true, reboot: result.reboot === true,
			error: null
		})) {
			restore_lock_release(opts);
			return { ok: false, error: 'superseded' };
		}
		/* Keep the service instance alive until the scheduled reboot fires;
		   procd stops leftover children when the main job exits. */
		let delay = type(opts.reboot_delay) == 'int' && opts.reboot_delay >= 0 ? opts.reboot_delay : 2;
		let hold = delay + 3 > 5 ? delay + 3 : 5;
		if (result.reboot === true) system([ 'sleep', '' + hold ], (hold + 1) * 1000);
	} else {
		let changed = cur.changed === true || result?.error === 'restore_failed' || result?.restored === true;
		let rolled = result?.rolled_back;
		if (!update({
			done: true, ok: false,
			phase: changed ? (rolled === true ? 'rolled_back' : (rolled === false ? 'rollback_failed' : 'failed')) : 'failed',
			changed,
			rolled_back: type(rolled) == 'bool' ? rolled : null,
			backup_id: result?.backup_id ?? cur.backup_id ?? null,
			restored: result?.restored === true,
			reboot: false,
			error: result?.error ?? 'unknown'
		})) {
			restore_lock_release(opts);
			return { ok: false, error: 'superseded' };
		}
	}
	restore_lock_release(opts);
	return result;
};
