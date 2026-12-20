'use strict';
import * as fs from 'fs';

const sys = '/sys/class/block/';
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function value(path) {
	return trim(fs.readfile(path, 256) || '');
}

function executable(name) {
	for (let dir in ['/sbin/', '/usr/sbin/', '/bin/', '/usr/bin/'])
		if (fs.access(dir + name, 'x')) return dir + name;
	return null;
}

function tools() {
	let stat = executable('stat'), wipe = executable('wipefs'), mkfs = executable('mkfs.ext4');
	return stat && wipe && mkfs ? { stat, wipe, mkfs } : null;
}

// fs.stat().dev identifies devtmpfs, not the block device. BusyBox stat
// exposes st_rdev. Only pass a locally constructed, numeric procfs path.
function sameDevice(stat, pin, dev) {
	if (!match(pin, /^\/proc\/[1-9][0-9]*\/fd\/[0-9]+$/) || fs.stat(pin)?.type != 'block') return false;
	let p = fs.popen(stat + " -L -c '%t:%T' " + pin, 'r');
	if (!p) return false;
	let actual = p.read(64), nums = split(dev, ':');
	return p.close() == 0 && actual === sprintf('%x:%x\n', int(nums[0]), int(nums[1]));
}

function idle(devices, names) {
	let mounts = fs.readfile('/proc/self/mountinfo'), swaps = fs.readfile('/proc/swaps');
	if (!mounts || !swaps || substr(mounts, -1) != '\n' || substr(swaps, -1) != '\n') return false;
	let root = false;
	for (let line in split(trim(mounts), '\n')) {
		let fields = split(line, ' '), sep = index(fields, '-');
		if (sep < 6 || !fields[sep+3] || !match(fields[2], /^\d+:\d+$/) || devices[fields[2]]) return false;
		if (fields[4] == '/') root = true;
		// Multi-device filesystems can report an anonymous mount dev_t.
		if (fields[sep+1] == 'btrfs' || names[fields[sep+2]]) return false;
	}
	let rows = split(trim(swaps), '\n');
	if (!match(shift(rows), /^Filename\s+Type\s+Size\s+Used\s+Priority$/)) return false;
	// Do not guess about aliases, deleted swap files or their backing mounts.
	for (let row in rows) if (!match(row, /^\/dev\/zram\d+\s+partition\s+\d+\s+\d+\s+-?\d+$/)) return false;
	return root;
}

// Read only an ext superblock UUID, never expose arbitrary disk sectors.
// Reopen through the pin to avoid stdio buffering across external writes.
function extId(pin) {
	let f = fs.open(pin, 'r');
	if (!f) return null;
	let data = f.seek(1024) ? f.read(120) : null;
	f.close();
	if (length(data) != 120) return null;
	return hexenc(substr(data, 56, 2)) == '53ef' ? hexenc(substr(data, 104, 16)) : '';
}

function inspect(name, pin, stat) {
	let base = sys + name, path = fs.realpath(base), nodes = fs.lsdir(base);
	let boot = value('/proc/sys/kernel/random/boot_id'), seq = value(base + '/diskseq');
	let size = value(base + '/size'), dev = value(base + '/dev');
	if (!nodes || !match(path || '', /^\/sys\/devices\/.*\/usb\d+\/.*\/block\/sd[a-z]+$/) ||
	    fs.basename(path) !== name || index(nodes, 'partition') >= 0 || value(base + '/device/type') !== '0' ||
	    !match(boot, uuidPattern) || !match(seq, /^[1-9]\d*$/) || !match(size, /^[1-9]\d{0,15}$/) || int(size) < 32768 ||
	    !match(dev, /^\d+:\d+$/) || !sameDevice(stat, pin, dev)) return null;
	let devices = {}, names = {}, layout = [];
	let parts = filter(nodes, n => match(n, /^sd[a-z]+\d+$/));
	let all = fs.lsdir('/sys/class/block');
	if (!all) return null;
	for (let n in all)
		if (match(n, /^(sd[a-z]+)\d+$/)?.[1] === name && index(parts, n) < 0) return null;
	for (let n in [name, ...sort(parts)]) {
		let node = sys + n, id = value(node + '/dev'), holders = fs.lsdir(node + '/holders');
		let expected = n == name ? path : path + '/' + n;
		if (!match(id, /^\d+:\d+$/) || devices[id] || fs.realpath(node) !== expected ||
		    fs.realpath('/sys/dev/block/' + id) !== expected || value(node + '/ro') !== '0' || !holders || length(holders)) return null;
		if (n != name) {
			let part = value(node + '/partition'), start = value(node + '/start'), sectors = value(node + '/size');
			if (!match(part, /^[1-9]\d*$/) || n !== name + part || !match(start, /^\d+$/) || !match(sectors, /^[1-9]\d*$/)) return null;
			push(layout, id, part, start, sectors);
		}
		devices[id] = true;
		names['/dev/' + n] = true;
	}
	if (!idle(devices, names) || value(base + '/diskseq') !== seq || value(base + '/dev') !== dev) return null;
	let identity = join(':', [name, boot, seq, dev, size, path]), id = extId(pin);
	if (id == null) return null;
	return { name, bytes: int(size) * 512, token: identity + '|' + join(':', layout) + '|' + id };
}

// Caller holds the storage lock. Keep the original block device open across
// both commands, never reopen a user-supplied /dev path. A single -F permits
// a whole disk but does not override mke2fs's mounted/in-use protection.
function format(fd, pin, disk, t) {
	if (!fd.lock('xn')) return { error: 'busy' };
	let id = value('/proc/sys/kernel/random/uuid');
	if (!match(id, uuidPattern) || inspect(disk.name, pin, t.stat)?.token !== disk.token) return { error: 'changed' };
	if (system([t.wipe, '-a', '-q', pin]) != 0) return { error: 'wipe' };
	// Require the same disk, now without partitions, after the table reread.
	let after = inspect(disk.name, pin, t.stat);
	let whole = split(disk.token, '|')[0] + '||';
	if (!after || index(after.token, whole) != 0) return { error: 'changed' };
	if (system([t.mkfs, '-q', '-F', '-U', id, '-L', 'EasyWRT', pin]) != 0) return { error: 'format' };
	if (inspect(disk.name, pin, t.stat)?.token !== whole + replace(id, /-/g, '')) return { error: 'changed' };
	return { ok: true, id };
}

function check(name, t, token, confirmation) {
	let node = '/dev/' + name;
	if (fs.lstat(node)?.type != 'block') return null;
	let fd = fs.open(node, token == null ? 'r' : 'r+');
	if (!fd) return null;
	let pin = '/proc/' + fs.readlink('/proc/self') + '/fd/' + fd.fileno();
	let disk = inspect(name, pin, t.stat);
	if (disk && token != null) {
		if (disk.token !== token || confirmation !== 'ERASE ' + name) disk = null;
		else disk = format(fd, pin, disk, t);
	}
	fd.close();
	return disk;
}

export function preparation() {
	let disks = [], t = tools(), stat = executable('stat');
	if (stat) for (let name in fs.lsdir('/sys/class/block') || []) {
		if (!match(name, /^sd[a-z]+$/)) continue;
		let disk = check(name, { stat });
		if (disk) push(disks, disk);
	}
	return { disks, toolsMissing: !t, statMissing: !stat };
};

export function prepare(token, confirmation) {
	if (type(token) != 'string' || type(confirmation) != 'string') return { error: 'approval' };
	let name = match(token, /^(sd[a-z]+):/)?.[1];
	if (!name || confirmation !== 'ERASE ' + name) return { error: 'approval' };
	let t = tools();
	if (!t) return { error: 'tools' };
	return check(name, t, token, confirmation) || { error: 'changed' };
};
