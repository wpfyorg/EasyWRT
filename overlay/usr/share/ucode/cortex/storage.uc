'use strict';
import * as fs from 'fs';
import { scan, change } from 'cortex.usb';

const dir = '/etc/easywrt-activity';
const pref = dir + '/storage.json';
const ram = '/tmp/easywrt-activity/state.json';
const max = 600000;

function atomic(path, obj, exclusiveTemp) {
	let tmp = path + '.new', data = sprintf('%J', obj);
	if (!exclusiveTemp) fs.unlink(tmp);
	let f = fs.open(tmp, 'wx', 0o600);
	if (!f) return false;
	let ok = f.write(data) == length(data);
	f.close();
	if (ok && fs.lstat(tmp)?.size == length(data) && fs.rename(tmp, path)) return true;
	fs.unlink(tmp);
	return false;
}

// Keep the mount pinned through every operation. Recheck the open descriptor,
// not the mountpoint (which could now refer to the internal overlay).
function target(cfg, media) {
	if (cfg.mode == 'flash') return { path: dir + '/counts-' + cfg.key };
	let disk = media[cfg.mode];
	if (!disk) return null;
	let fd = fs.open(disk.path, 'r');
	if (!fd) return null;
	let root = '/proc/self/fd/' + fd.fileno(), st = fs.stat(root);
	if (st?.type != 'directory' || st.dev.major + ':' + st.dev.minor != disk.dev || st.uid != 0 || st.perm.group_write || st.perm.other_write) return null;
	let path = root + '/.easywrt-counts-' + cfg.key;
	let file = fs.lstat(path);
	if (file && (file.type != 'file' || file.nlink != 1 || file.uid != 0 || file.perm.group_write || file.perm.other_write)) return null;
	return { fd, path };
}

function aggregate(path) {
	let st = fs.lstat(path);
	if (st?.type != 'file' || st.nlink != 1 || st.size > max) return null;
	try {
		let s = json(fs.readfile(path, max));
		if (type(s.domains) != 'object' || length(s.domains) > 2000 || type(s.since) != 'int' ||
		    s.since > time() + 60 || time() - s.since >= 86400 || type(s.dropped) != 'int' || s.dropped < 0) return null;
		let total = 0;
		for (let host, n in s.domains) {
			if (length(host) > 253 || !match(host, /^([a-z0-9-]{1,63}\.)+[a-z][a-z0-9-]{0,62}$/) || type(n) != 'int' || n <= 0 || n > 2147483647) return null;
			total += n;
		}
		return { since: s.since, domains: s.domains, total, dropped: s.dropped };
	} catch (e) { return null; }
}

function choices(media) {
	let out = {};
	for (let id, disk in media) if (target({ mode: id }, media)) out[id] = disk.path;
	return out;
}

function locked(action, mode) {
	let cfg = { mode: 'ram' }, first = !fs.access(pref);
	if (!first) {
		try { cfg = json(fs.readfile(pref, 512)); } catch (e) { return { error: 'config' }; }
		if (!match(cfg.key || '', /^[a-f0-9-]{36}$/)) return { error: 'config' };
	}
	if (action == 'attach' || action == 'disconnect') return change(action, mode);
	let inventory = action == 'status' || action == 'save' || (cfg.mode != 'ram' && cfg.mode != 'online' && cfg.mode != 'flash') ? scan() : {};
	let media = inventory.media || {};
	let old = target(cfg, media);
	if (action == 'status') {
		return { mode: cfg.mode, choices: choices(media), volumes: inventory.volumes, managed: inventory.managed, blockMissing: !fs.access('/sbin/block', 'x'), first, saved: old ? fs.lstat(old.path)?.mtime : null };
	}
	if (action == 'save' || action == 'clear') {
		if (action == 'clear') {
			if (cfg.mode == 'ram' || cfg.mode == 'online') return { ok: true };
			mode = cfg.mode;
		} else if (mode != 'ram' && mode != 'online' && mode != 'flash' && !target({ mode }, media)) return { error: 'disk' };
		if (!first && action == 'save' && mode == cfg.mode) return { ok: true };
		// Rotate even when unplugged: a stale copy can never become active again.
		let key = trim(fs.readfile('/proc/sys/kernel/random/uuid') || '');
		if (!match(key, /^[a-f0-9-]{36}$/) || !atomic(pref, { mode, key })) return { error: 'save' };
		let removed = cfg.mode == 'ram' || cfg.mode == 'online' || (old && (!fs.lstat(old.path) || fs.unlink(old.path)));
		return { ok: true, orphan: !removed };
	}
	let source = trim(fs.readfile(dir + '/enabled', 32) || '');
	if (!old || (source != 'dnsmasq' && source != 'adguard')) return {};
	if (action == 'restore' && !fs.lstat(ram)) {
		let counts = aggregate(old.path);
		if (counts) {
			if (source == 'adguard') { counts.position = 0; fs.writefile(fs.dirname(ram) + '/skip', ''); }
			return { ok: atomic(ram, counts) };
		}
	} else if (action == 'checkpoint') {
		let saved = fs.lstat(old.path)?.mtime;
		if (saved && saved <= time() && time() - saved < 3600) return {};
		let counts = aggregate(ram);
		if (counts && counts.total) return { ok: atomic(old.path, counts, !!old.fd) };
		if (old && !aggregate(old.path)) fs.unlink(old.path);
	}
	return {};
};

export function storage(action, mode) {
	if (action == 'export') return { counts: aggregate(ram) };
	if (action == 'save' || action == 'attach' || action == 'disconnect') fs.mkdir(dir, 0o700);
	let st = fs.lstat(dir);
	if (!st && action == 'status') return locked('status');
	if (st?.type != 'directory' || st.uid != fs.stat('/etc').uid || st.perm.group_write || st.perm.other_write) return { error: 'directory' };
	let lock = fs.open(dir, 'r');
	if (!lock || !lock.lock('x')) return { error: 'lock' };
	let result;
	try { result = locked(action, mode); }
	catch (e) { result = { error: 'storage' }; }
	lock.close();
	return result;
};
