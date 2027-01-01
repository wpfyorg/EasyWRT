'use strict';
import * as fs from 'fs';

// cortex.usb and cortex.storage belong to the optional storage package. Keep
// this module loadable when that package is not installed.
function optional(name) {
	try {
		let load = loadstring("import * as mod from '" + name + "'; return mod;");
		if (type(load) != 'function') return null;
		let mod = load();
		return type(mod) == 'object' ? mod : null;
	} catch (e) { return null; }
}

// Analytics state is small, bounded JSON. Caps apply to each key's serialized
// file; a checkpoint writes at most two files and leaves 64 KiB free space.
const RAM_DIR = '/tmp/easywrt-analytics';
const FLASH_DIR = '/etc/easywrt-analytics';
const USB_MARKER = FLASH_DIR + '/usb.enabled';
const STORAGE_DIR = '/etc/easywrt-activity';
const APPROVAL = STORAGE_DIR + '/reattach.json';
const USB_POINT = '/tmp/easywrt-log-drive/volume';
const MAX_BYTES = 524288;
const MAX_STATES_FLASH = 1024 * 1024;
const MAX_STATES_USB = 16 * 1024 * 1024;
const RESERVE_BYTES = 65536;
const KEYS = ['regions', 'events', 'states'];
const HISTORY_FILE = 'history.json';
const CLEAR_FILE = 'clear.json';
const DRIVE_CLEAR_FILE = 'drive-clear.json';
const CLEAR_BOUNDARY_FILE = 'cleared.json';
const CLEAR_MAX = 1024;
const CLEAR_TTL = 600;
const ALLOWED_DAYS = [7, 30, 90];
let storeGeneration = 0;

export function generation() {
	return storeGeneration;
};

function validKey(key) {
	return key == 'regions' || key == 'events' || key == 'states';
}

function ramMax(key) {
	return key == 'states' ? MAX_STATES_USB : MAX_BYTES;
}

function keyMax(key, mode) {
	if (key != 'states') return MAX_BYTES;
	return mode == 'usb' ? MAX_STATES_USB : MAX_STATES_FLASH;
}

function private(st) {
	return !!st && st.type == 'directory' && st.uid == 0 &&
		!st.perm.group_write && !st.perm.other_write;
}

function privateFile(st, max) {
	return !!st && st.type == 'file' && st.nlink == 1 && st.uid == 0 &&
		!st.perm.group_write && !st.perm.other_write && st.size <= max;
}

function hasSpace(path, need) {
	// shortcut: older local ucode builds lack statvfs; target 25.12 provides it.
	if (type(fs.statvfs) != 'function') return true;
	let sv = fs.statvfs(path);
	return !!sv && sv.freesize >= need + RESERVE_BYTES;
}

function encode(obj, max) {
	if (type(obj) != 'object' && type(obj) != 'array') return null;
	max = max || MAX_BYTES;
	let data;
	try { data = sprintf('%J', obj); } catch (e) { return null; }
	if (type(data) != 'string' || !length(data) || length(data) > max) return null;
	return data;
}

function atomicWrite(base, name, data, max, before) {
	max = max || MAX_BYTES;
	let target = base + '/' + name;
	let st = fs.lstat(target);
	if (st && !privateFile(st, max)) return false;
	for (let attempt = 0; attempt < 16; attempt++) {
		let tmp = base + '/' + name + '.tmp.' + time() + '.' + clock(true)[1] + '.' + attempt;
		let f = fs.open(tmp, 'wx', 0o600);
		if (!f) continue;
		let ok = f.write(data) == length(data);
		if (ok) f.flush();
		f.close();
		if (ok) fs.chmod(tmp, 0o600);
		let tst = fs.lstat(tmp);
		if (!ok || !privateFile(tst, max) || tst.size != length(data)) {
			fs.unlink(tmp);
			return false;
		}
		let cur = fs.lstat(target);
		if (cur && !privateFile(cur, max)) {
			fs.unlink(tmp);
			return false;
		}
		if ((!before || before()) && fs.rename(tmp, target)) return true;
		fs.unlink(tmp);
		return false;
	}
	return false;
}

// The recorder and the panel can both finish the same clear. A file the
// other one deleted first is deleted all the same. Any other error, such as
// a drive that stopped answering, is a failure.
function gone(path) {
	return !!fs.unlink(path) || fs.error() == 'No such file or directory';
}

// Router copy of history the approved drive has not received yet.
function unsavedPath(key) {
	return FLASH_DIR + '/unsaved-' + key + '.json';
}

// The copy also names its drive, so leave room beside full-size history.
function unsavedMax(key) {
	return keyMax(key, 'flash') + 512;
}

// Runs just before the drive's file is replaced. Adding the copy again after a
// reboot would count traffic twice.
function dropUnsaved(key) {
	if (!fs.lstat(unsavedPath(key))) return true;
	if (!fs.unlink(unsavedPath(key))) return false;
	system([ 'sync' ]); // A power cut must not bring the copy back.
	return true;
}

export function read(key) {
	if (!validKey(key)) return null;
	if (!private(fs.lstat(RAM_DIR))) return null;
	let max = ramMax(key);
	let path = RAM_DIR + '/' + key + '.json';
	if (!privateFile(fs.lstat(path), max)) return null;
	try {
		let raw = fs.readfile(path, max + 1);
		if (type(raw) != 'string' || length(raw) > max) return null;
		let val = json(raw);
		return type(val) == 'object' || type(val) == 'array' ? val : null;
	} catch (e) { return null; }
};

export function stamp(key) {
	if (!validKey(key)) return null;
	let st = fs.lstat(RAM_DIR + '/' + key + '.json');
	if (!privateFile(st, ramMax(key))) return null;
	return st.size + ':' + st.mtime + ':' + st.inode;
};

function ramWrite(name, data, max) {
	let st = fs.lstat(RAM_DIR);
	if (!st) {
		fs.mkdir(RAM_DIR, 0o700);
		st = fs.lstat(RAM_DIR);
	}
	if (!private(st)) return false;
	let lock = fs.open(RAM_DIR, 'r');
	if (!lock) return false;
	if (!lock.lock('x')) { lock.close(); return false; }
	let ok = false;
	try {
		let cur = fs.lstat(RAM_DIR);
		if (private(cur) && cur.inode == st.inode &&
		    cur.dev.major + ':' + cur.dev.minor == st.dev.major + ':' + st.dev.minor &&
		    hasSpace(RAM_DIR, length(data)))
			ok = atomicWrite(RAM_DIR, name, data, max);
	} catch (e) { ok = false; }
	lock.close();
	return ok;
}

export function write(key, obj) {
	if (!validKey(key)) return false;
	let max = ramMax(key);
	let data = encode(obj, max);
	if (data == null) return false;
	return ramWrite(key + '.json', data, max);
};

const PENDING_MAX = 4096;

function pendingRead() {
	let path = RAM_DIR + '/pending.json';
	let st = fs.lstat(path);
	if (!st) return { ok: true, entries: {} };
	if (!private(fs.lstat(RAM_DIR)) || !privateFile(st, PENDING_MAX)) return { ok: false };
	try {
		let raw = fs.readfile(path, PENDING_MAX + 1);
		if (type(raw) != 'string' || length(raw) > PENDING_MAX) return { ok: false };
		let v = json(raw);
		if (type(v) != 'object' || !v || type(v) == 'array') return { ok: false };
		let entries = {};
		for (let k, val in v) {
			if (!validKey(k)) return { ok: false };
			if (val == null) { entries[k] = ''; continue; }
			if (type(val) != 'string' || length(val) > 256) return { ok: false };
			entries[k] = val;
		}
		return { ok: true, entries };
	} catch (e) { return { ok: false }; }
}

function pendingWrite(entries) {
	let data = encode(entries, PENDING_MAX);
	if (data == null) return false;
	return ramWrite('pending.json', data, PENDING_MAX);
}

// A recorded stamp means a merge was interrupted. If the RAM file changed since,
// the merged write landed; otherwise it must run again. Settle this before any
// capture, which would change the stamp too.
function settle(entries) {
	let landed = false, changed = false;
	for (let key in keys(entries)) {
		if (entries[key] == 'clear') continue;
		if (entries[key] == '') continue;
		let cur = stamp(key);
		if (cur != null && cur != entries[key]) { delete entries[key]; landed = true; }
		else entries[key] = '';
		changed = true;
	}
	return { ok: !changed || pendingWrite(entries), landed };
}

// Record keys whose RAM data lacks the target's saved history before capture.

function stable(identity) {
	let p = split(identity || '', ':');
	if (length(p) != 7 || !match(p[0], /^sd[a-z]+\d*$/) || !match(p[1], /^\d+$/) ||
	    !match(p[2], /^\d+$/) || !match(p[3], /^\d+$/) || !match(p[4], /^\d+$/) ||
	    !match(p[5], /^(ext[234]|f2fs)$/) || !match(p[6], /^[a-fA-F0-9-]{36}$/)) return null;
	let disk = match(p[0], /^sd[a-z]+/)[0];
	let serial = '';
	try {
		serial = trim(fs.readfile('/sys/class/block/' + disk + '/device/../../../../serial', 128) || '');
	} catch (e) { return null; }
	if (!match(serial, /^[ -~]{1,64}$/)) return null;
	return join(':', [serial, p[4], p[5], p[6]]);
};

let pinned = null, pinnedDrive = null;

function approved(id, identity) {
	try {
		if (!private(fs.lstat(STORAGE_DIR))) return false;
		let st = fs.lstat(APPROVAL);
		if (!privateFile(st, 512)) return false;
		let a = json(fs.readfile(APPROVAL, 513));
		if (type(a) != 'object' || a.id != id || type(a.identity) != 'string' ||
		    length(a.identity) > 128) return false;
		return stable(identity) == a.identity && (pinned != 'usb' || pinnedDrive == a.identity);
	} catch (e) { return false; }
}

function usbTarget(ready) {
	let usb = optional('cortex.usb');
	if (!usb || type(usb.scan) != 'function') return { error: 'usb' };
	let inv;
	try { inv = usb.scan(); } catch (e) { return { error: 'usb' }; }
	if (!inv || type(inv.managed) != 'string' ||
	    !match(inv.managed, /^[0-9]+:[0-9]+:[0-9]+$/)) return { error: 'usb' };
	let m = split(inv.managed, ':'), dev = m[1] + ':' + m[2];
	let disk = null, id = null;
	for (let key, d in inv.media || {}) {
		if (type(d) == 'object' && d.path == USB_POINT && d.dev == dev &&
		    type(d.identity) == 'string') {
			disk = d; id = key; break;
		}
	}
	if (!disk || !approved(id, disk.identity)) return { error: 'usb' };
	let fd = fs.open(disk.path, 'r');
	if (!fd) return { error: 'usb' };
	if (!ready && !fd.lock('x')) { fd.close(); return { error: 'lock' }; }
	let root = '/proc/self/fd/' + fd.fileno();
	let pin = root;
	if (!fs.access(root)) {
		// Keep the descriptor as the guard on Linux. Hosts without procfs
		// (test fixtures) fall back to the checked mount path.
		if (fs.access('/proc/self/fd')) { fd.close(); return { error: 'usb' }; }
		pin = disk.path;
	}
	let st = fs.stat(pin);
	if (!private(st) || st.dev.major + ':' + st.dev.minor != dev) {
		fd.close();
		return { error: 'usb' };
	}
	return { mode: 'usb', path: pin, fd, interval: 3600 };
}

export function usbReady() {
	let t = usbTarget(true);
	if (t.fd) t.fd.close();
	return t.mode == 'usb';
};

export function retentionDays() {
	let dir = fs.lstat(FLASH_DIR);
	if (!private(dir)) return 90;
	let st = fs.lstat(FLASH_DIR + '/' + HISTORY_FILE);
	if (!privateFile(st, 64)) return 90;
	try {
		let v = json(fs.readfile(FLASH_DIR + '/' + HISTORY_FILE, 65));
		if (type(v) == 'object' && v && type(v.days) == 'int' &&
		    index(ALLOWED_DAYS, v.days) >= 0) return v.days;
	} catch (e) {}
	return 90;
};

export function setRetention(days) {
	if (type(days) != 'int' || index(ALLOWED_DAYS, days) < 0) return false;
	if (!private(fs.lstat(FLASH_DIR))) return false;
	let ok = atomicWrite(FLASH_DIR, HISTORY_FILE, sprintf('%J', { days }), 64);
	if (ok) storeGeneration++;
	return ok;
};

export function hasRetention() {
	let st = fs.lstat(FLASH_DIR + '/' + HISTORY_FILE);
	return !!st && privateFile(st, 64);
};

export function removeRetention() {
	let path = FLASH_DIR + '/' + HISTORY_FILE;
	let st = fs.lstat(path);
	if (!st) return true;
	if (!privateFile(st, 64)) return false;
	return gone(path);
};

function fileSize(path, max) {
	let st = fs.lstat(path);
	return privateFile(st, max) ? st.size : null;
}

export function usage(includeUsb) {
	let out = { ram: 0, flash: 0 };
	if (private(fs.lstat(RAM_DIR))) {
		for (let name in [ 'events.json', 'regions.json', 'states.json', 'pending.json', 'kept.json' ]) {
			let n = fileSize(RAM_DIR + '/' + name, name == 'states.json' ? MAX_STATES_USB : MAX_BYTES);
			if (n != null) out.ram += n;
		}
	}
	if (private(fs.lstat(FLASH_DIR))) {
		for (let key in KEYS) {
			let n = fileSize(FLASH_DIR + '/' + key + '.json', keyMax(key, 'flash'));
			if (n != null) out.flash += n;
			n = fileSize(unsavedPath(key), unsavedMax(key));
			if (n != null) out.flash += n;
		}
	}
	if (includeUsb) {
		let t = usbTarget(true);
		if (t.mode == 'usb') {
			out.usb = 0;
			for (let key in KEYS) {
				let n = fileSize(t.path + '/' + key + '.json', keyMax(key, 'usb'));
				if (n != null) out.usb += n;
			}
		}
		if (t.fd) t.fd.close();
	}
	return out;
};

function unlinkPrivate(path, max) {
	let st = fs.lstat(path);
	if (!st) return true;
	if (!privateFile(st, max)) return false;
	return gone(path);
}

function clearRead() {
	let dir = fs.lstat(FLASH_DIR);
	if (!dir) return { ok: true, none: true };
	if (!private(dir)) return { ok: false };
	let st = fs.lstat(FLASH_DIR + '/' + CLEAR_FILE);
	if (!st) return { ok: true, none: true };
	if (!privateFile(st, CLEAR_MAX)) return { ok: false };
	try {
		let v = json(fs.readfile(FLASH_DIR + '/' + CLEAR_FILE, CLEAR_MAX + 1));
		if (type(v) != 'object' || !v || type(v.usb) != 'bool') return { ok: false };
		if (exists(v, 'ram') && type(v.ram) != 'bool') return { ok: false };
		if (exists(v, 't') && type(v.t) != 'int') return { ok: false };
		if (exists(v, 'seq') && type(v.seq) != 'int') return { ok: false };
		if (exists(v, 'drive') && (type(v.drive) != 'string' || length(v.drive) > 128)) return { ok: false };
		if (exists(v, 'anchor') && (type(v.anchor) != 'string' || length(v.anchor) > 160)) return { ok: false };
		if (exists(v, 'count') && (type(v.count) != 'int' || v.count < 0)) return { ok: false };
		if (exists(v, 'boot') && (type(v.boot) != 'string' || length(v.boot) > 128)) return { ok: false };
		if (exists(v, 'trusted') && type(v.trusted) != 'bool') return { ok: false };
		return { ok: true, marker: { usb: v.usb, ram: v.ram === true, t: type(v.t) == 'int' ? v.t : 0,
			seq: type(v.seq) == 'int' && v.seq > 0 ? v.seq : 0,
			drive: type(v.drive) == 'string' ? v.drive : '',
			pos: exists(v, 'anchor') || exists(v, 'count') || exists(v, 'boot'),
			anchor: type(v.anchor) == 'string' ? v.anchor : '',
			count: type(v.count) == 'int' && v.count > 0 ? v.count : 0,
			boot: type(v.boot) == 'string' ? v.boot : '',
			trusted: v.trusted === true } };
	} catch (e) { return { ok: false }; }
}

function approvalRecord() {
	try {
		if (!private(fs.lstat(STORAGE_DIR))) return null;
		let st = fs.lstat(APPROVAL);
		if (!privateFile(st, 512)) return null;
		let a = json(fs.readfile(APPROVAL, 513));
		if (type(a) != 'object' || type(a.id) != 'string' || !match(a.id, /^[a-fA-F0-9-]{36}$/) ||
		    type(a.identity) != 'string' || length(a.identity) > 128) return null;
		return a;
	} catch (e) { return null; }
}

export function driveApproved() {
	return approvalRecord() != null;
};

function currentDrive() {
	let a = approvalRecord();
	return a && type(a.identity) == 'string' ? a.identity : '';
}

function driveMatches(drive) {
	return !drive || currentDrive() == drive;
}

function clearWrite(usb, ram, t, drive, seq, pos) {
	let obj = { usb: !!usb, ram: !!ram, t: int(t || 0) };
	if (seq > 0) obj.seq = int(seq);
	if (usb && drive) obj.drive = drive;
	if (type(pos) == 'object' && pos) {
		obj.anchor = type(pos.anchor) == 'string' ? pos.anchor : '';
		obj.count = type(pos.count) == 'int' && pos.count > 0 ? pos.count : 0;
		obj.boot = type(pos.boot) == 'string' ? pos.boot : '';
		obj.trusted = pos.trusted === true;
	}
	return atomicWrite(FLASH_DIR, CLEAR_FILE, sprintf('%J', obj), CLEAR_MAX);
}

function markerPos(m) {
	return m && m.pos ? { anchor: m.anchor, count: m.count, boot: m.boot, trusted: m.trusted } : null;
}

function clearLocal() {
	let ok = true;
	if (fs.lstat(RAM_DIR)) {
		if (!private(fs.lstat(RAM_DIR))) ok = false;
		else for (let name in [ 'events.json', 'regions.json', 'states.json', 'pending.json', 'kept.json' ]) {
			if (!unlinkPrivate(RAM_DIR + '/' + name, name == 'states.json' ? MAX_STATES_USB : MAX_BYTES)) ok = false;
		}
	}
	if (fs.lstat(FLASH_DIR)) {
		if (!private(fs.lstat(FLASH_DIR))) ok = false;
		else for (let key in KEYS) {
			if (!unlinkPrivate(FLASH_DIR + '/' + key + '.json', keyMax(key, 'flash'))) ok = false;
			if (!unlinkPrivate(unsavedPath(key), unsavedMax(key))) ok = false;
		}
	}
	return ok;
}

function clearPreflight(usbMode) {
	let dirs = [ RAM_DIR, FLASH_DIR ];
	for (let path in dirs) {
		let st = fs.lstat(path);
		if (!st) continue;
		if (!private(st) || !fs.access(path, 'w')) return { error: 'storage' };
	}
	if (fs.lstat(RAM_DIR)) for (let name in [ 'events.json', 'regions.json', 'states.json', 'pending.json', 'kept.json' ]) {
		let fst = fs.lstat(RAM_DIR + '/' + name);
		let max = name == 'states.json' ? MAX_STATES_USB : MAX_BYTES;
		if (fst && !privateFile(fst, max)) return { error: 'storage' };
	}
	if (fs.lstat(FLASH_DIR)) {
		for (let key in KEYS) {
			let fst = fs.lstat(FLASH_DIR + '/' + key + '.json');
			if (fst && !privateFile(fst, keyMax(key, 'flash'))) return { error: 'storage' };
			fst = fs.lstat(unsavedPath(key));
			if (fst && !privateFile(fst, unsavedMax(key))) return { error: 'storage' };
		}
		for (let name in [ CLEAR_FILE, DRIVE_CLEAR_FILE ]) {
			let ms = fs.lstat(FLASH_DIR + '/' + name);
			if (ms && !privateFile(ms, CLEAR_MAX)) return { error: 'storage' };
		}
		let bs = fs.lstat(FLASH_DIR + '/' + CLEAR_BOUNDARY_FILE);
		if (bs && !privateFile(bs, 512)) return { error: 'storage' };
	}
	if (!usbMode) return { ok: true };
	let t = usbTarget(false);
	if (t.error) return { error: t.error == 'lock' ? 'lock' : 'usb' };
	for (let key in KEYS) {
		let fst = fs.lstat(t.path + '/' + key + '.json');
		if (fst && !privateFile(fst, keyMax(key, 'usb'))) {
			if (t.fd) t.fd.close();
			return { error: 'storage' };
		}
	}
	if (!fs.access(t.path, 'w')) {
		if (t.fd) t.fd.close();
		return { error: 'usb' };
	}
	return { ok: true, usb: t };
}

function clearUsbTarget(t) {
	let ok = true;
	for (let key in KEYS)
		if (!unlinkPrivate(t.path + '/' + key + '.json', keyMax(key, 'usb'))) ok = false;
	return ok ? 'ok' : 'storage';
}

function removeClearMarker() {
	let path = FLASH_DIR + '/' + CLEAR_FILE;
	let st = fs.lstat(path);
	if (!st) return true;
	if (!privateFile(st, CLEAR_MAX)) return false;
	return gone(path);
}

function driveClearRead() {
	let dir = fs.lstat(FLASH_DIR);
	if (!dir) return { ok: true, none: true };
	if (!private(dir)) return { ok: false };
	let st = fs.lstat(FLASH_DIR + '/' + DRIVE_CLEAR_FILE);
	if (!st) return { ok: true, none: true };
	if (!privateFile(st, CLEAR_MAX)) return { ok: false };
	try {
		let v = json(fs.readfile(FLASH_DIR + '/' + DRIVE_CLEAR_FILE, CLEAR_MAX + 1));
		if (type(v) != 'object' || !v || v.usb !== true) return { ok: false };
		if (exists(v, 't') && type(v.t) != 'int') return { ok: false };
		if (exists(v, 'drive') && (type(v.drive) != 'string' || length(v.drive) > 128)) return { ok: false };
		return { ok: true, marker: { t: type(v.t) == 'int' && v.t > 0 ? v.t : 0,
			drive: type(v.drive) == 'string' ? v.drive : '' } };
	} catch (e) { return { ok: false }; }
}

function driveClearWrite(t, drive) {
	if (!private(fs.lstat(FLASH_DIR))) return false;
	let obj = { usb: true, t: int(t || 0) };
	if (drive) obj.drive = drive;
	return atomicWrite(FLASH_DIR, DRIVE_CLEAR_FILE, sprintf('%J', obj), CLEAR_MAX);
}

function removeDriveMarker() {
	return unlinkPrivate(FLASH_DIR + '/' + DRIVE_CLEAR_FILE, CLEAR_MAX);
}

// Without an RTC the clock can start behind the saved history until NTP syncs,
// and collectors drop buckets that look like the future.
function clockUnset(st) {
	let up = fs.readfile('/proc/uptime', 32);
	return !!up && +split(up, ' ')[0] < 600 && st.mtime > time() + 60;
}

// Never prune history by age when the wall clock looks unset or has jumped
// relative to the monotonic uptime clock. A suspicious jump stays untrusted
// until the wall clock agrees with the last trusted monotonic baseline again.
export function clockOk() {
	let now = time();
	let up = 0;
	try {
		let raw = fs.readfile('/proc/uptime', 32);
		if (type(raw) == 'string') up = int(+split(raw, ' ')[0]);
	} catch (e) {}
	if (!(up >= 0)) up = 0;
	// Without an RTC the first minutes after boot cannot tell a wrong clock
	// from the real time, so never prune by age until it has settled.
	if (up < 600) return false;
	let path = RAM_DIR + '/clock.json', last = null;
	try {
		let st = fs.lstat(path);
		if (privateFile(st, 128)) {
			let v = json(fs.readfile(path, 129));
			if (type(v) == 'object' && v && type(v.wall) == 'int' &&
			    (type(v.up) == 'int' || (type(v.up) == 'double' && v.up == v.up &&
			     v.up < 1/0 && v.up > -(1/0)))) last = v;
		}
	} catch (e) {}
	if (last && up >= int(last.up)) {
		let expected = last.wall + (up - int(last.up));
		let drift = now - expected;
		if (drift < 0) drift = -drift;
		if (drift > 300) {
			if (last.bad !== true) {
				last.bad = true;
				ramWrite('clock.json', encode(last, 128), 128);
			}
			return false;
		}
		if (last.bad === true) {
			if (!ramWrite('clock.json', encode({ wall: now, up: up }, 128), 128)) return false;
		}
		return true;
	}
	if (!ramWrite('clock.json', encode({ wall: now, up: up }, 128), 128)) return false;
	return true;
};

function bootId() {
	try {
		let raw = fs.readfile('/proc/sys/kernel/random/boot_id', 64);
		if (type(raw) == 'string' && length(trim(raw))) return trim(raw);
	} catch (e) {}
	// Without a readable boot id, a file in RAM marks this boot: it is lost on reboot.
	try {
		let st = fs.lstat(RAM_DIR + '/boot');
		if (privateFile(st, 64)) {
			let raw = fs.readfile(RAM_DIR + '/boot', 65);
			if (type(raw) == 'string' && length(trim(raw))) return trim(raw);
		}
		let up = fs.readfile('/proc/uptime', 32) || '0';
		let id = sprintf('%x-%x', time(), int(+split(up, ' ')[0] * 100));
		if (!ramWrite('boot', id, 64)) return '';
		return id;
	} catch (e) { return ''; }
}

function logAnchor() {
	let last = '', count = 0;
	try {
		let p = fs.popen('/sbin/logread', 'r');
		if (p) {
			let line;
			while ((line = p.read('line')) != null) {
				last = substr(replace(line, /[\r\n]+$/, ''), 0, 160);
				count++;
			}
			p.close();
		}
	} catch (e) {}
	return { anchor: last, count: count };
}

function boundaryReadInfo() {
	let dir = fs.lstat(FLASH_DIR);
	if (!private(dir)) return null;
	let st = fs.lstat(FLASH_DIR + '/' + CLEAR_BOUNDARY_FILE);
	if (!privateFile(st, 512)) return null;
	try {
		let v = json(fs.readfile(FLASH_DIR + '/' + CLEAR_BOUNDARY_FILE, 513));
		if (type(v) == 'object' && v && type(v.t) == 'int' && v.t > 0) {
			let cur = bootId();
			let info = { t: v.t, v: type(v.v) == 'int' ? v.v : 0,
				boot: type(v.boot) == 'string' ? v.boot : '',
				sameBoot: type(v.boot) == 'string' && v.boot != '' && v.boot == cur,
				anchor: type(v.anchor) == 'string' ? v.anchor : '',
				count: type(v.count) == 'int' ? v.count : 0,
				seq: type(v.seq) == 'int' && v.seq > 0 ? v.seq : 0,
				trusted: v.trusted !== false };
			// The log buffer lives in RAM. A position from an older boot
			// cannot describe where the new log starts.
			if (info.v >= 2 && info.boot && !info.sameBoot) {
				info.anchor = '';
				info.count = 0;
			}
			return info;
		}
	} catch (e) {}
	return null;
}

function boundaryRead() {
	let info = boundaryReadInfo();
	return info ? info.t : 0;
}

function boundaryWrite(t, seq, pos) {
	if (!private(fs.lstat(FLASH_DIR))) return false;
	let cur = boundaryReadInfo();
	let n = int(seq || 0);
	if (n <= 0) n = (cur && cur.seq > 0 ? cur.seq : 0) + 1;
	let mark, boot, trusted;
	if (type(pos) == 'object' && pos) {
		boot = bootId();
		if (pos.boot && pos.boot != boot)
			mark = { anchor: '', count: 0 };
		else
			mark = { anchor: type(pos.anchor) == 'string' ? pos.anchor : '',
				count: type(pos.count) == 'int' && pos.count > 0 ? pos.count : 0 };
		trusted = pos.trusted === true;
	} else {
		mark = logAnchor();
		boot = bootId();
		try { trusted = clockOk() === true; } catch (e) { trusted = false; }
	}
	return atomicWrite(FLASH_DIR, CLEAR_BOUNDARY_FILE,
		sprintf('%J', { t: int(t || 0), v: 2, seq: n, boot: boot, anchor: mark.anchor,
			count: mark.count, trusted: trusted }), 512);
}

function boundaryAtLeast(t, seq, pos) {
	let info = boundaryReadInfo();
	let n = int(seq || 0);
	if (n > 0) {
		if (info && info.v >= 2 && info.seq >= n) return true;
		return boundaryWrite(t, n, pos);
	}
	if (info && info.v >= 2) {
		let mark = logAnchor();
		if (info.boot == bootId() && info.anchor == mark.anchor && info.count == mark.count)
			return true;
		return boundaryWrite(t, info.seq > 0 ? info.seq + 1 : 0);
	}
	// Older boundaries only carry a time. Never trust one in the future.
	if (info && info.t >= t && info.t <= time()) return true;
	return boundaryWrite(t, info && info.seq > 0 ? info.seq + 1 : 0);
}

export function clearBoundary() {
	return boundaryRead();
};

export function clearBoundaryInfo() {
	return boundaryReadInfo();
};

function finishDriveClearOn(t) {
	let d = driveClearRead();
	if (!d.ok) return { error: 'storage' };
	if (d.none) return { ok: true };
	if (!driveMatches(d.marker.drive)) return { deferred: true };
	let r = clearUsbTarget(t);
	if (r != 'ok') return { error: r };
	if (!removeDriveMarker()) return { error: 'storage' };
	system([ 'sync' ]);
	return { ok: true };
}

function finishDriveClear() {
	let d = driveClearRead();
	if (!d.ok) return { error: 'storage' };
	if (d.none) return { ok: true };
	if (!driveMatches(d.marker.drive)) return { deferred: true };
	let t = usbTarget(false);
	if (t.error) return { deferred: true };
	let r = clearUsbTarget(t);
	if (t.fd) t.fd.close();
	// Keep the marker and block drive writes, but do not stop RAM collection
	// or router recovery when the drive itself cannot be cleaned.
	if (r != 'ok') return { deferred: true };
	if (!removeDriveMarker()) return { deferred: true };
	system([ 'sync' ]);
	return { ok: true };
}

function expireClear() {
	let c = clearRead();
	let m = c.ok && c.marker ? c.marker : null;
	if (m && m.usb) {
		let d = driveClearRead();
		if (!d.ok) return { error: 'storage' };
		if (d.none && !driveClearWrite(m.t || time(), m.drive)) return { error: 'storage' };
	}
	if (m && m.ram && !boundaryAtLeast(m.t || time(), m.seq || 0, markerPos(m))) return { error: 'storage' };
	let p = pendingRead();
	if (p.ok) {
		let changed = false;
		for (let key in keys(p.entries))
			if (p.entries[key] == 'clear') { delete p.entries[key]; changed = true; }
		if (changed) pendingWrite(p.entries);
	}
	if (!removeClearMarker()) return { error: 'storage' };
	system([ 'sync' ]);
	// A drive-bound deletion stays pending until the drive is usable again.
	let done = finishDriveClear();
	if (done.error) return { error: done.error };
	return { ok: true, expired: true };
}

// Finish an interrupted clear. A marker left by a power cut can always finish
// when its files are usable, and expires after CLEAR_TTL instead of blocking
// saves forever. An absent drive is not rewritten or synced on every try.
function recoverClear() {
	let c = clearRead();
	if (!c.ok) return { error: 'storage' };
	if (c.none) {
		let d = driveClearRead();
		if (!d.ok) return { error: 'storage' };
		if (!d.none) {
			let done = finishDriveClear();
			if (done.error) return { error: done.error };
		}
		return { ok: true };
	}
	storeGeneration++;
	let m = c.marker, now = time();
	let markerChanged = false;
	if (type(m.t) != 'int' || m.t <= 0) { m.t = now; markerChanged = true; }
	if (!(m.seq > 0)) {
		m.seq = (boundaryReadInfo()?.seq || 0) + 1;
		markerChanged = true;
	}
	if (markerChanged) {
		if (!clearWrite(m.usb, !!m.ram, m.t, m.drive, m.seq, markerPos(m))) return { error: 'storage' };
		system([ 'sync' ]);
	}
	let expired = now - m.t > CLEAR_TTL;
	let local = clearPreflight(false);
	if (local.error) {
		if (expired) return expireClear();
		return { error: local.error };
	}
	if (!m.ram) {
		if (!boundaryAtLeast(m.t, m.seq, markerPos(m))) return { error: 'storage' };
		if (!clearLocal()) {
			if (expired) return expireClear();
			return { error: 'storage' };
		}
		if (m.usb) {
			if (!clearWrite(true, true, m.t, m.drive, m.seq, markerPos(m))) return { error: 'storage' };
			m.ram = true;
			system([ 'sync' ]);
		}
	} else if (!boundaryAtLeast(m.t, m.seq, markerPos(m))) {
		return { error: 'storage' };
	}
	let usbT = null;
	if (m.usb) {
		if (!driveMatches(m.drive)) {
			if (expired) return expireClear();
			return { error: 'usb' };
		}
		let pre = clearPreflight(true);
		if (pre.error) {
			if (expired) return expireClear();
			return { error: pre.error == 'usb' ? 'usb' : pre.error };
		}
		usbT = pre.usb;
	}
	if (m.usb) {
		let r = clearUsbTarget(usbT);
		if (usbT?.fd) usbT.fd.close();
		if (r != 'ok' || !removeDriveMarker()) {
			// Keep the drive deletion pending without keeping the blocking
			// clear marker alive for RAM collection and router recovery.
			let d = driveClearRead();
			if (!d.ok) return { error: 'storage' };
			if (d.none && !driveClearWrite(m.t || time(), m.drive)) return { error: 'storage' };
			if (!removeClearMarker()) return { error: 'storage' };
			system([ 'sync' ]);
			return { ok: true };
		}
	}
	if (!removeClearMarker()) return { error: 'storage' };
	system([ 'sync' ]);
	return { ok: true };
};

export function markPending() {
	let rec = recoverClear();
	if (rec.error) return false;
	let p = pendingRead();
	if (!p.ok || !settle(p.entries).ok) return false;
	let changed = false;
	for (let key in KEYS) {
		if (read(key) != null) continue;
		if (exists(p.entries, key)) continue;
		p.entries[key] = '';
		changed = true;
	}
	if (!changed) return true;
	return pendingWrite(p.entries);
};

// Sampler processes pin their storage mode at startup so a marker change
// during an asynchronous stop cannot redirect an in-flight checkpoint.
export function pin() {
	if (pinned) return pinned;
	let st = fs.lstat(USB_MARKER);
	if (st && !privateFile(st, 128)) pinned = 'marker';
	else pinned = st ? 'usb' : 'flash';
	if (pinned == 'usb' && privateFile(fs.lstat(APPROVAL), 512)) {
		try { pinnedDrive = json(fs.readfile(APPROVAL, 513))?.identity; } catch (e) {}
	}
	return pinned;
};

export function repin() {
pinned = null;
pinnedDrive = null;
return pin();
};

export function clear() {
	let rec = recoverClear();
	if (rec.error) return { error: rec.error };
	let usbMode = pin() == 'usb';
	let pre = clearPreflight(usbMode);
	if (pre.error) {
		if (pre.usb?.fd) pre.usb.fd.close();
		return { error: pre.error, untouched: true };
	}
	let dir = fs.lstat(FLASH_DIR);
	if (!dir) {
		if (!fs.mkdir(FLASH_DIR, 0o700) || !fs.chmod(FLASH_DIR, 0o700)) {
			if (pre.usb?.fd) pre.usb.fd.close();
			return { error: 'storage' };
		}
		dir = fs.lstat(FLASH_DIR);
	}
	if (!private(dir)) {
		if (pre.usb?.fd) pre.usb.fd.close();
		return { error: 'storage' };
	}
	let t = time();
	let drive = usbMode ? currentDrive() : '';
	if (usbMode && !drive) {
		if (pre.usb?.fd) pre.usb.fd.close();
		return { error: 'usb', untouched: true };
	}
	let seq = (boundaryReadInfo()?.seq || 0) + 1;
	let mark = logAnchor();
	let pos = { anchor: mark.anchor, count: mark.count, boot: bootId(), trusted: false };
	try { pos.trusted = clockOk() === true; } catch (e) {}
	if (!clearWrite(usbMode, false, t, drive, seq, pos)) {
		if (pre.usb?.fd) pre.usb.fd.close();
		return { error: 'storage' };
	}
	storeGeneration++;
	if (!boundaryAtLeast(t, seq, pos)) {
		if (pre.usb?.fd) pre.usb.fd.close();
		return { error: 'storage' };
	}
	system([ 'sync' ]);
	if (!clearLocal()) {
		if (pre.usb?.fd) pre.usb.fd.close();
		return { error: 'storage' };
	}
	if (usbMode) {
		// Local history is already gone. Mark that before touching the drive,
		// so a retry after a power cut does not erase events recorded since.
		if (!clearWrite(true, true, t, drive, seq, pos)) {
			if (pre.usb?.fd) pre.usb.fd.close();
			return { error: 'storage' };
		}
		system([ 'sync' ]);
		let r = clearUsbTarget(pre.usb);
		if (pre.usb?.fd) pre.usb.fd.close();
		if (r != 'ok') return { error: r };
	}
	if (usbMode && !removeDriveMarker()) return { error: 'storage' };
	if (!removeClearMarker()) return { error: 'storage' };
	system([ 'sync' ]);
	return { ok: true };
};

// Everything the status RPC shows, from one drive scan.
export function usbInfo() {
	let t = usbTarget(true);
	let out = { ready: t.mode == 'usb', pending: true };
	try {
		let p = pendingRead();
		out.pending = !p.ok || length(keys(p.entries)) > 0;
		if (t.mode == 'usb') {
			let saved = null;
			for (let key in KEYS) {
				let st = fs.lstat(t.path + '/' + key + '.json');
				if (!st || !privateFile(st, keyMax(key, 'usb'))) continue;
				if (saved == null || st.mtime > saved) saved = st.mtime;
			}
			if (saved != null) out.saved = saved;
		}
	} catch (e) {}
	if (t.fd) t.fd.close();
	return out;
};

// Say why the drive is not ready without changing the approved record.
export function usbStatus() {
	let info = usbInfo();
	if (info.ready) { info.state = 'ready'; return info; }
	let usb = optional('cortex.usb');
	if (!usb || type(usb.scan) != 'function') { info.state = 'unusable'; return info; }
	let inv;
	try { inv = usb.scan(); } catch (e) { info.state = 'unusable'; return info; }
	if (!inv || type(inv) != 'object') { info.state = 'unusable'; return info; }
	let a = approvalRecord();
	if (type(inv.managed) == 'string' && match(inv.managed, /^[0-9]+:[0-9]+:[0-9]+$/)) {
		let m = split(inv.managed, ':'), dev = m[1] + ':' + m[2];
		let disk = null, id = null;
		for (let key, d in inv.media || {})
			if (type(d) == 'object' && d.path == USB_POINT && d.dev == dev && type(d.identity) == 'string') {
				disk = d; id = key; break;
			}
		let live = disk ? stable(disk.identity) : null;
		if (!live) info.state = 'unusable';
		else if (!a || a.id != id || a.identity != live) info.state = 'unapproved';
		else info.state = 'unusable';
		return info;
	}
	let present = [];
	for (let v in inv.volumes || [])
		if (type(v) == 'object' && type(v.id) == 'string' && match(v.kind || '', /^(ext[234]|f2fs)$/))
			push(present, v);
	if (!length(present)) {
		info.state = length(inv.volumes || []) ? 'unusable' : 'missing';
		return info;
	}
	let matched = false;
	if (a) for (let v in present) {
		let tok = type(v.token) == 'string' ? stable(v.token) : null;
		if (v.id == a.id && tok && tok == a.identity) { matched = true; break; }
	}
	info.state = matched ? 'unusable' : 'unapproved';
	return info;
};

export function limit(key) {
	return keyMax(key, pin() == 'usb' ? 'usb' : 'flash');
};

function changed() {
	if (!pinned || pinned == 'marker') return false;
	let st = fs.lstat(USB_MARKER);
	return (st ? 'usb' : 'flash') != pinned;
}

function target(want) {
	if (want == 'flash') {
		let st = fs.lstat(FLASH_DIR);
		if (!st) return { skipped: 'disabled' };
		if (!private(st)) return { error: 'directory' };
		let fd = fs.open(FLASH_DIR, 'r');
		if (!fd) return { error: 'directory' };
		if (!fd.lock('x')) { fd.close(); return { error: 'lock' }; }
		let after = fs.lstat(FLASH_DIR);
		if (!private(after) || after.inode != st.inode ||
		    after.dev.major + ':' + after.dev.minor != st.dev.major + ':' + st.dev.minor) {
			fd.close();
			return { error: 'directory' };
		}
		return { mode: 'flash', path: FLASH_DIR, fd, interval: 86400 };
	}
	if (want == 'usb') {
		if (!private(fs.lstat(FLASH_DIR))) return { error: 'directory' };
		return usbTarget();
	}
	if (pinned == 'marker') return { error: 'marker' };
	let st = null;
	if (pinned == 'usb') {
		if (!private(fs.lstat(FLASH_DIR))) return { error: 'directory' };
		return usbTarget();
	}
	if (!pinned) {
		st = fs.lstat(USB_MARKER);
		if (st) {
			if (!privateFile(st, 128)) return { error: 'marker' };
			if (!private(fs.lstat(FLASH_DIR))) return { error: 'directory' };
			return usbTarget();
		}
	}
	st = fs.lstat(FLASH_DIR);
	if (!st) return { skipped: 'disabled' };
	if (!private(st)) return { error: 'directory' };
	let fd = fs.open(FLASH_DIR, 'r');
	if (!fd) return { error: 'directory' };
	if (!fd.lock('x')) { fd.close(); return { error: 'lock' }; }
	let after = fs.lstat(FLASH_DIR);
	if (!private(after) || after.inode != st.inode ||
	    after.dev.major + ':' + after.dev.minor != st.dev.major + ':' + st.dev.minor) {
		fd.close();
		return { error: 'directory' };
	}
	return { mode: 'flash', path: FLASH_DIR, fd, interval: 86400 };
}

export function checkpoint(force) {
	let rec = recoverClear();
	if (rec.error) return { error: 'pending' };
	let c = clearRead();
	if (!c.ok || c.marker) return { error: 'pending' };
	if (changed()) return { error: 'changed' };
	let pending = pendingRead();
	let blocking = false;
	if (pending.ok) {
		for (let key in keys(pending.entries))
			if (pending.entries[key] != 'clear' || pin() == 'usb') blocking = true;
	}
	if (!pending.ok || blocking) return { error: 'pending' };
	let t = target();
	if (t.skipped) return { ok: true, skipped: t.skipped };
	if (t.error) return { error: t.error };
	if (t.mode == 'usb') {
		let fd = finishDriveClearOn(t);
		if (fd.error) { if (t.fd) t.fd.close(); return { error: fd.error }; }
	}
	let result = { ok: true };
	try {
		if (changed()) result = { error: 'changed' };
		else {
			let now = time(), items = [], due = false;
			for (let key in KEYS) {
				let max = keyMax(key, t.mode);
				let st = fs.lstat(t.path + '/' + key + '.json');
				if (st && !privateFile(st, max)) { result = { error: 'target' }; break; }
				if (st && !force && st.mtime <= now && now - st.mtime < t.interval) continue;
				let val = read(key);
				if (val == null) continue;
				due = true;
				let data = encode(val, max);
				if (data == null) { result = { error: 'data' }; break; }
				push(items, { key, data, max });
			}
			if (!result.error && !due && !force) result = { ok: true, skipped: 'interval' };
			if (!result.error && !result.skipped && length(items)) {
				if (changed()) result = { error: 'changed' };
				else for (let item in items) {
					if (!hasSpace(t.path, length(item.data))) {
						result = { error: 'space' };
						break;
					}
					if (!atomicWrite(t.path, item.key + '.json', item.data, item.max,
						() => t.mode != 'usb' || dropUnsaved(item.key))) {
						result = { error: 'write' };
						break;
					}
				}
			}
		}
	} catch (e) { result = { error: 'storage' }; }
	if (t.fd) t.fd.close();
	return result;
};

// Before switching storage, refuse when the new target already holds history
// that differs from live RAM. Missing keys can be restored without overwriting.
export function switchCheck(want) {
	let rec = recoverClear();
	if (rec.error) return { error: 'pending' };
	let c = clearRead();
	if (!c.ok || c.marker) return { error: 'pending' };
	let t = target(want);
	if (t.skipped) return { ok: true };
	if (t.error) return { error: t.error };
	if (t.mode == 'usb') {
		let fd = finishDriveClearOn(t);
		if (fd.error) { if (t.fd) t.fd.close(); return { error: fd.error }; }
	}
	let result = { ok: true }, pending = pendingRead();
	try {
		for (let key in KEYS) {
			let max = keyMax(key, t.mode);
			let path = t.path + '/' + key + '.json';
			let st = fs.lstat(path);
			if (!st) continue;
			if (!privateFile(st, max)) { result = { error: 'target' }; break; }
			let raw = fs.readfile(path, max + 1);
			if (type(raw) != 'string' || length(raw) > max) { result = { error: 'data' }; break; }
			let val;
			try { val = json(raw); } catch (e) { val = null; }
			if (type(val) != 'object' && type(val) != 'array') { result = { error: 'data' }; break; }
			let saved = encode(val, max);
			if (saved == null) { result = { error: 'data' }; break; }
			let ram = read(key);
			// Restore merges pending keys, so different saved history is not a conflict.
			// An interrupted merge may already have landed, so that still counts as one.
			if (pending.ok && (pending.entries[key] === '' || pending.entries[key] === 'clear')) continue;
			if (ram != null && saved != encode(ram, max)) { result = { error: 'conflict' }; break; }
		}
	} catch (e) { result = { error: 'storage' }; }
	if (t.fd) t.fd.close();
	return result;
};

function loadSaved(path, st, max) {
	if (!privateFile(st, max)) return null;
	let raw = fs.readfile(path, max + 1);
	if (type(raw) != 'string' || length(raw) > max) return null;
	let val;
	try { val = json(raw); } catch (e) { val = null; }
	if (type(val) != 'object' && type(val) != 'array') return null;
	if (encode(val, max) == null) return null;
	return val;
}

// Check that the target holds exactly the live RAM history after a prune.
export function verify() {
	let rec = recoverClear();
	if (rec.error) return { error: 'pending' };
	let c = clearRead();
	if (!c.ok || c.marker) return { error: 'pending' };
	if (changed()) return { error: 'changed' };
	let t = target();
	if (t.skipped) return { ok: true };
	if (t.error) return { error: t.error };
	let result = { ok: true };
	try {
		for (let key in KEYS) {
			let max = keyMax(key, t.mode);
			let path = t.path + '/' + key + '.json';
			let st = fs.lstat(path), ram = read(key);
			if (!st) {
				if (ram != null) { result = { error: 'write' }; break; }
				continue;
			}
			let saved = loadSaved(path, st, max);
			if (saved == null || ram == null || encode(saved, max) != encode(ram, max)) {
				result = { error: 'write' };
				break;
			}
		}
	} catch (e) { result = { error: 'storage' }; }
	if (t.fd) t.fd.close();
	return result;
};

export function restore(mergers) {
	let rec = recoverClear();
	if (rec.error) return { error: rec.error };
	if (changed()) return { error: 'changed' };
	let t = target();
	if (t.skipped) return { ok: true, skipped: t.skipped };
	if (t.error) return { error: t.error };
	if (t.mode == 'usb') {
		let fd = finishDriveClearOn(t);
		if (fd.error) { if (t.fd) t.fd.close(); return { error: fd.error }; }
	}
	let result = { ok: true };
	try {
		if (changed()) result = { error: 'changed' };
		else {
			let p = pendingRead();
			let settled = p.ok ? settle(p.entries) : null;
			if (!settled?.ok) result = { error: 'pending' };
			else {
				let plan = [], merged = settled.landed;
				for (let key in KEYS) {
					let ram = read(key);
					let isPending = exists(p.entries, key);
					let max = keyMax(key, t.mode);
					let path = t.path + '/' + key + '.json';
					let st = fs.lstat(path);
					if (isPending && p.entries[key] == 'clear') {
						if (!st) { push(plan, { key, action: 'clear' }); continue; }
						if (!privateFile(st, max)) { result = { error: 'data' }; break; }
						push(plan, { key, action: 'purge' });
						continue;
					}
					if (!isPending && (ram != null || !st)) continue;
					if (st && clockUnset(st)) { result = { error: 'clock' }; break; }
					if (!isPending) {
						let saved = loadSaved(path, st, max);
						if (saved == null) { result = { error: 'data' }; break; }
						push(plan, { key, action: 'load', val: saved });
						continue;
					}
					if (!st) { push(plan, { key, action: 'clear' }); continue; }
					let saved = loadSaved(path, st, max);
					if (saved == null) { result = { error: 'data' }; break; }
					// Regional samples can exist without a RAM file when every write failed.
					if (ram == null && key != 'regions') {
						push(plan, { key, action: 'load', val: saved });
						continue;
					}
					let fn = type(mergers) == 'object' && mergers ? mergers[key] : null;
					if (type(fn) != 'function') { result = { error: 'merge' }; break; }
					let val = fn(saved, ram);
					if (val == null) { result = { error: 'merge' }; break; }
					push(plan, { key, action: 'merge', val });
				}
				if (!result.error) {
					for (let item in plan) {
						let key = item.key;
						if (item.action == 'purge') {
							let path = t.path + '/' + key + '.json';
							let st = fs.lstat(path);
							if (st && !privateFile(st, keyMax(key, t.mode))) { result = { error: 'data' }; break; }
							if (st && !fs.unlink(path)) { result = { error: 'write' }; break; }
							delete p.entries[key];
							if (!pendingWrite(p.entries)) { result = { error: 'pending' }; break; }
							merged = true;
							continue;
						}
						if (item.action == 'clear') {
							delete p.entries[key];
							if (!pendingWrite(p.entries)) { result = { error: 'pending' }; break; }
							merged = true;
							continue;
						}
						let isPending = exists(p.entries, key);
						if (isPending) {
							let cur = stamp(key);
							p.entries[key] = cur == null ? 'none' : cur;
							if (!pendingWrite(p.entries)) { result = { error: 'pending' }; break; }
						}
						if (!write(key, item.val)) { result = { error: 'write' }; break; }
						if (isPending) {
							delete p.entries[key];
							if (!pendingWrite(p.entries)) { result = { error: 'pending' }; break; }
							if (item.action == 'merge') merged = true;
						}
					}
				}
				if (!result.error && changed()) result = { error: 'changed' };
				if (!result.error && merged) {
					if (t.fd) { t.fd.close(); t.fd = null; }
					let cp = checkpoint(true);
					if (cp && cp.error) result = { error: cp.error };
					else if (cp && cp.skipped) result = { ok: true, skipped: cp.skipped };
				}
			}
		}
	} catch (e) { result = { error: 'storage' }; }
	if (t.fd) t.fd.close();
	return result;
};

// Keys whose router copy is already part of RAM history. This lives in RAM, so
// it is lost together with the history it describes. A recorded stamp means a
// merge was started: it landed only if the RAM file changed since.
function keptRead() {
	let path = RAM_DIR + '/kept.json';
	if (!private(fs.lstat(RAM_DIR)) || !privateFile(fs.lstat(path), 512)) return {};
	try {
		let v = json(fs.readfile(path, 513));
		return type(v) == 'object' && v ? v : {};
	} catch (e) { return {}; }
}

function keptWrite(key, from) {
	let kept = keptRead(), val = from ?? true;
	if (kept[key] === val) return true;
	kept[key] = val;
	return ramWrite('kept.json', encode(kept, 512), 512);
}

// Merging adds byte totals, so a copy taken from this RAM history must never be
// added to it again. A copy written since boot came from the same history.
function inRam(key, st) {
	let kept = keptRead()[key];
	if (kept === true) return true;
	if (type(kept) == 'string' && kept != stamp(key)) return true;
	let up = +split(fs.readfile('/proc/uptime', 32) || '', ' ')[0];
	return up > 0 && st.mtime >= time() - up;
}

// While the drive cannot be saved to, copy RAM history to the router once a day
// and on stop, so a reboot does not lose it. It belongs to the approved drive.
export function mergeCloud(savedMap, mergers) {
	let rec = recoverClear();
	if (rec.error) return { error: rec.error };
	let c = clearRead();
	if (!c.ok || c.marker) return { error: 'pending' };
	let usb = restore(mergers);
	if (!usb || usb.ok !== true) return { error: usb?.error || 'restore' };
	let result = { ok: true };
	try {
		if (changed()) return { error: 'changed' };
		let t = target();
		if (t.error) return { error: t.error };
		for (let key in KEYS) {
			if (type(savedMap) != 'object' || !savedMap || !exists(savedMap, key) || savedMap[key] == null) continue;
			let cloud = savedMap[key];
			let ram = read(key);
			let fn = type(mergers) == 'object' && mergers ? mergers[key] : null;
			let val;
			if (ram == null) val = cloud;
			else {
				if (type(fn) != 'function') return { error: 'merge' };
				val = fn(cloud, ram);
				if (val == null) return { error: 'merge' };
			}
			if (!write(key, val)) return { error: 'write' };
		}
		if (t.fd) { t.fd.close(); t.fd = null; }
		if (t.skipped) result = { ok: true, skipped: t.skipped };
		else {
			let cp = checkpoint(true);
			if (cp && cp.error) result = { error: cp.error };
			else if (cp && cp.skipped) result = { ok: true, skipped: cp.skipped };
		}
	} catch (e) { result = { error: 'storage' }; }
	return result;
};

export function keepUnsaved(force) {
	let c = clearRead();
	if (!c.ok || (c.marker && !c.marker.ram)) return false;
	if (pin() != 'usb' || !pinnedDrive || changed()) return true;
	if (!private(fs.lstat(FLASH_DIR))) return false;
	let p = pendingRead();
	if (!p.ok) return false;
	let ok = true;
	for (let key in KEYS) {
		let max = unsavedMax(key), path = unsavedPath(key);
		let st = fs.lstat(path), now = time();
		if (st && !force && st.mtime <= now && now - st.mtime < 86400) continue;
		let val = read(key);
		if (val == null) continue;
		let entry = p.entries[key];
		let data = encode({ drive: pinnedDrive,
			pending: entry != null && (entry == '' || entry == stamp(key)), data: val }, max);
		if (data == null || !hasSpace(FLASH_DIR, length(data)) || !keptWrite(key) ||
		    !atomicWrite(FLASH_DIR, 'unsaved-' + key + '.json', data, max)) ok = false;
	}
	return ok;
};

// After a reboot, put the router copy back in RAM before anything is captured.
export function loadUnsaved(mergers) {
	let rec = recoverClear();
	if (rec.error) return { error: rec.error };
	if (pin() != 'usb' || !pinnedDrive) return { ok: true };
	if (!private(fs.lstat(FLASH_DIR))) return { error: 'directory' };
	let p = pendingRead();
	if (!p.ok) return { error: 'pending' };
	let result = { ok: true };
	for (let key in KEYS) {
		let path = unsavedPath(key), st = fs.lstat(path);
		if (!st) continue;
		if (clockUnset(st)) return { error: 'clock' };
		let copy = loadSaved(path, st, unsavedMax(key));
		if (copy == null) { result = { error: 'data' }; continue; }
		if (copy.drive != pinnedDrive) continue;
		let ram = read(key);
		if (ram != null) {
			if (inRam(key, st)) continue;
			let fn = type(mergers) == 'object' && mergers ? mergers[key] : null;
			if (type(fn) != 'function') continue;
			let merged;
			try { merged = fn(copy.data, ram); } catch (e) { merged = null; }
			if (merged == null) { result = { error: 'data' }; continue; }
			if (copy.pending) {
				p.entries[key] = '';
				if (!pendingWrite(p.entries)) return { error: 'pending' };
			} else if (exists(p.entries, key) && p.entries[key] != 'clear') {
				delete p.entries[key];
				if (!pendingWrite(p.entries)) return { error: 'pending' };
			}
			if (!keptWrite(key, stamp(key)) || !write(key, merged)) return { error: 'write' };
			keptWrite(key);
			continue;
		}
		if (copy.pending) {
			p.entries[key] = '';
			if (!pendingWrite(p.entries)) return { error: 'pending' };
		} else if (exists(p.entries, key) && p.entries[key] != 'clear') {
			delete p.entries[key];
			if (!pendingWrite(p.entries)) return { error: 'pending' };
		}
		if (!keptWrite(key) || !write(key, copy.data)) return { error: 'write' };
	}
	return result;
};
