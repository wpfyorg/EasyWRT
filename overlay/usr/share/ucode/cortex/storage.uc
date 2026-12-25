'use strict';
import * as fs from 'fs';
import { scan, change, detectUSB } from 'cortex.usb';

// Cloud upload support is an optional add-on. Keep it lazy so storage works
// when cloud.uc and sync.uc are not installed.
function optional(name) {
	try {
		let load = loadstring("import * as mod from '" + name + "'; return mod;");
		if (type(load) != 'function') return null;
		let mod = load();
		return type(mod) == 'object' ? mod : null;
	} catch (e) { return null; }
}
const cloudModule = optional('cortex.cloud');
const syncModule = optional('cortex.sync');
const cloud = cloudModule && type(cloudModule.cloud) == 'function' ? cloudModule.cloud : null;
const sync = syncModule && type(syncModule.sync) == 'function' ? syncModule.sync : null;

const dir = '/etc/easywrt-activity';
const pref = dir + '/storage.json';
const approval = dir + '/reattach.json';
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

function aggregate(path, closing) {
	let st = fs.lstat(path);
	if (st?.type != 'file' || st.nlink != 1 || st.size > max) return null;
	try {
		let s = json(fs.readfile(path, max));
		if (type(s.domains) != 'object' || length(s.domains) > 2000 || type(s.since) != 'int' ||
		    s.since > time() + 60 || time() - s.since >= (closing ? 86520 : 86400) || type(s.dropped) != 'int' || s.dropped < 0) return null;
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

// Keep the parts of a scan identity that survive a reboot or re-enumeration.
// The volatile device node and diskseq still come from the live validated token.
function stable(identity) {
	let p = split(identity || '', ':');
	if (length(p) != 7 || !match(p[0], /^sd[a-z]+\d*$/) || !match(p[1], /^\d+$/) ||
	    !match(p[2], /^\d+$/) || !match(p[3], /^\d+$/) || !match(p[4], /^\d+$/) ||
	    !match(p[5], /^(ext[234]|f2fs)$/) || !match(p[6], /^[a-fA-F0-9-]{36}$/)) return null;
	let disk = match(p[0], /^sd[a-z]+/)[0];
	let serial = trim(fs.readfile('/sys/class/block/' + disk + '/device/../../../../serial', 128) || '');
	if (!match(serial, /^[ -~]{1,64}$/)) return null;
	return join(':', [serial, p[4], p[5], p[6]]);
}

function binding(inventory, id) {
	let disk = inventory.media?.[id];
	if (disk?.identity) return stable(disk.identity);
	for (let v in inventory.volumes || [])
		if (v.id == id && type(v.token) == 'string') return stable(v.token);
	return null;
}

function approved(id) {
	try {
		if (fs.lstat(approval)?.type != 'file') return null;
		let a = json(fs.readfile(approval, 512));
		if (type(a) != 'object' || a.id != id || type(a.identity) != 'string') return null;
		return length(a.identity) <= 128 ? a.identity : null;
	} catch (e) { return null; }
}

function reattachToken(inventory, id, identity) {
	for (let v in inventory.volumes || [])
		if (v.id == id && type(v.token) == 'string' && stable(v.token) == identity) return v.token;
	return null;
}

function locked(action, mode) {
	let cfg = { mode: 'ram' }, first = !fs.access(pref);
	if (!first) {
		try { cfg = json(fs.readfile(pref, 512)); } catch (e) { return { error: 'config' }; }
		if (!match(cfg.key || '', /^[a-f0-9-]{36}$/)) return { error: 'config' };
	}
	if (action == 'approveReattach') {
		if (!match(cfg.mode || '', /^[a-fA-F0-9-]{36}$/)) return { error: 'mode' };
		let inventory = scan();
		let identity = binding(inventory, cfg.mode);
		if (!identity) return { error: 'disk' };
		// New analytics destinations must pass configure's stopped-sampler conflict check.
		if (fs.lstat('/etc/easywrt-analytics/usb.enabled') && approved(cfg.mode) != identity)
			return { error: 'disable_analytics_usb_first' };
		return atomic(approval, { id: cfg.mode, identity }) ? { ok: true } : { error: 'save' };
	}
	if (action == 'attach') return change(action, mode);
	if (action == 'disconnect') {
		let result = change(action, mode);
		if (result.ok && fs.lstat(approval) && !fs.unlink(approval)) return { error: 'save' };
		return result;
	}
	let enabled = trim(fs.readfile(dir + '/enabled', 32) || '');
	let collecting = enabled == 'dnsmasq' || enabled == 'adguard';
	let remote = cfg.mode == 'cloud';
	// Older paired routers explicitly opted into domain uploads. A legacy
	// signed-link preference, by contrast, is not cloud consent.
	let scope = remote && (cfg.scope == 'domains' || !exists(cfg, 'scope')) ? 'domains' : 'totals';
	if (action == 'cloudScope') {
		if (!cloud) return { error: 'unavailable' };
		if (!remote || (mode !== 'domains' && mode !== 'totals')) return { error: 'invalid_scope' };
		if (mode === scope) return { ok: true };
		return atomic(pref, { mode: 'cloud', key: cfg.key, scope: mode }) ? { ok: true } : { error: 'save' };
	}
	if (action == 'cloudStatus') {
		if (!cloud) return { configured: false, origin: '', curl: false, scope, collecting, active: false, lastUpload: null, lastError: null, available: false };
		let info = cloud('status');
		let synced = sync ? sync('status', null, cfg.key) : { lastUpload: null, lastError: null };
		return { ...info, scope, collecting, active: remote && info.configured && info.curl && collecting, ...synced };
	}
	if (action == 'sync' || action == 'seal') {
		if (!remote || !collecting || !cloud || !sync) return { idle: true };
		return sync(action, aggregate(ram, action == 'seal'), cfg.key, scope);
	}
	if (action == 'history') return remote && cloud ? cloud('history', mode) : { error: cloud ? 'not_configured' : 'unavailable' };
	if (action == 'cloudDisconnect') {
		if (!cloud) return { error: 'unavailable' };
		if (!remote) return cloud('disconnect');
		action = 'save';
		mode = 'ram';
	}
	let connect = action == 'connect';
	if (connect && !cloud) return { error: 'unavailable' };
	if (connect && (remote || cloud('status').configured)) return { error: 'already_connected' };
	if (remote && action == 'clear') return { ok: true };
	if (remote && (action == 'checkpoint' || action == 'restore')) return {};
	if (action == 'usbApply') {
		let id = mode?.id, token = mode?.token;
		if (type(id) != 'string' || !match(id, /^[a-fA-F0-9-]{36}$/) || type(token) != 'string') return { error: 'disk' };
		if (!token) return locked('save', id);
		if (split(token, ':')[-1] != id) return { error: 'changed' };
		let mount = change('attach', token);
		if (!mount.ok) return mount;
		let result;
		try { result = locked('save', id); }
		catch (e) { result = { error: 'save' }; }
		if (!result.ok && result.error != 'credentials' && !change('disconnect', mount.managed).ok)
			return { error: 'busy' };
		return result;
	}
	let inventory = action == 'status' || action == 'save' || (cfg.mode != 'ram' && cfg.mode != 'online' && cfg.mode != 'flash') ? scan() : {};
	let media = inventory.media || {};
	let old = target(cfg, media);
	if (action == 'restore' && collecting && !old && match(cfg.mode || '', /^[a-fA-F0-9-]{36}$/)) {
		let identity = approved(cfg.mode);
		if (identity) {
			let token = reattachToken(inventory, cfg.mode, identity);
			if (!token) return { retry: true };
			let mount = change('attach', token);
			if (!mount.ok) return mount.error == 'changed' ? { retry: true } : mount;
			old = target(cfg, scan().media);
		}
	}
	if (action == 'status') {
		return { mode: cfg.mode, collecting, choices: choices(media), ...detectUSB(), volumes: inventory.volumes, managed: inventory.managed, blockMissing: !fs.access('/sbin/block', 'x'), first, saved: old ? fs.lstat(old.path)?.mtime : null };
	}
	if (connect || action == 'save' || action == 'clear') {
		if (connect) {
			scope = mode?.scope ?? 'totals';
			if (scope !== 'domains' && scope !== 'totals') return { error: 'invalid_scope' };
			let verified = cloud('connect', mode);
			if (!verified.ok) return verified;
			mode = 'cloud';
		}
		if (action == 'clear') {
			if (cfg.mode == 'ram' || cfg.mode == 'online') return { ok: true };
			mode = cfg.mode;
		} else if (!connect && mode != 'ram' && mode != 'flash' && !target({ mode }, media)) return { error: 'disk' };
		if (!first && action == 'save' && mode == cfg.mode) return { ok: true };
		// Rotate even when unplugged: a stale copy can never become active again.
		let key = trim(fs.readfile('/proc/sys/kernel/random/uuid') || '');
		if (!match(key, /^[a-f0-9-]{36}$/) || !atomic(pref, connect ? { mode, key, scope } : { mode, key })) {
			if (connect) cloud('disconnect');
			return { error: 'save' };
		}
		if (mode != cfg.mode) fs.unlink(approval);
		if ((remote || connect) && sync) sync('forget');
		if (remote && cloud && !cloud('disconnect').ok) return { error: 'credentials' };
		let removed = remote || cfg.mode == 'ram' || cfg.mode == 'online' || (old && (!fs.lstat(old.path) || fs.unlink(old.path)));
		return { ok: true, orphan: !removed, stopped: remote && !!cloud };
	}
	let source = enabled;
	if (!old || !collecting) return {};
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

function once(action, mode) {
	if (action == 'export') return { counts: aggregate(ram) };
	if (action == 'usbApply' || action == 'connect' || action == 'save' || action == 'attach' || action == 'disconnect') fs.mkdir(dir, 0o700);
	let st = fs.lstat(dir);
	if (!st && (action == 'status' || action == 'cloudStatus' || action == 'cloudDisconnect')) return locked(action);
	if (st?.type != 'directory' || st.uid != fs.stat('/etc').uid || st.perm.group_write || st.perm.other_write) return { error: 'directory' };
	let lock = fs.open(dir, 'r');
	if (!lock || !lock.lock(action == 'seal' || action == 'clear' ? 'x' : 'xn')) return { error: 'lock' };
	let result;
	try { result = locked(action, mode); }
	catch (e) { result = { error: 'storage' }; }
	lock.close();
	return result;
}

export function storage(action, mode) {
	let result = once(action, mode);
	// A late USB drive must not block disconnects or settings changes.
	for (let i = 0; action == 'restore' && result.retry && i < 5; i++) {
		sleep(1000);
		result = once(action, mode);
	}
	return result.retry ? {} : result;
};
