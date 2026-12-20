'use strict';
import * as fs from 'fs';

const base = '/tmp/easywrt-log-drive';
const point = base + '/volume';
const marker = base + '/owner';

function probe(name) {
	let p = fs.popen('/sbin/block info /dev/' + name + ' 2>/dev/null', 'r');
	if (!p) return {};
	let line = trim(p.read(4096) || '');
	p.close();
	if (index(line, '/dev/' + name + ': ') != 0 || match(line, /[\r\n]/)) return {};
	// Never interpret arbitrary label contents as additional attributes.
	let clean = replace(line, / LABEL="[^"\r\n]*"/, '');
	if (match(clean, / LABEL=|"[^ ]*"[a-zA-Z]/)) return {};
	return { id: match(clean, / UUID="([0-9a-fA-F-]{36})"( |$)/)?.[1],
		kind: match(clean, / TYPE="([a-zA-Z0-9_-]+)"$/)?.[1] };
}

function privateDir() {
	let st = fs.lstat(base);
	return st?.type == 'directory' && st.uid == 0 && !st.perm.group_write && !st.perm.other_write;
}

// USB mass-storage interfaces exist before a SCSI block driver binds.
export function detectUSB() {
	let attached = false, uas = false;
	for (let device in fs.lsdir('/sys/bus/usb/devices') || []) {
		let path = '/sys/bus/usb/devices/' + device;
		if (trim(fs.readfile(path + '/bInterfaceClass', 16) || '') != '08') continue;
		attached = true;
		if (trim(fs.readfile(path + '/bInterfaceProtocol', 16) || '') == '62') uas = true;
	}
	return { attached, storageMissing: attached && !fs.access('/sys/module/usb_storage'),
		uasMissing: uas && !fs.access('/sys/module/uas') };
};

export function scan() {
	let media = {}, volumes = [], busy = {}, mounted = {}, ids = {}, managed;
	let f = fs.open('/proc/self/mountinfo', 'r'), line;
	if (!f) return { media, volumes };
	while ((line = f.read('line')) != null) {
		let fields = split(trim(line), ' '), dev = fields[2];
		busy[dev] = true;
		let m = match(trim(line), /^(\d+) \d+ (\d+:\d+) \/ (\/mnt\/[a-zA-Z0-9_-]+|\/tmp\/easywrt-log-drive\/volume) (\S+) .*- (ext[234]|f2fs) \/dev\/(sd[a-z]+[0-9]*) (\S+)/);
		if (!m || fs.realpath(m[3]) != m[3]) continue;
		if (m[3] == point) {
			if (!privateDir() || fs.readfile(marker, 128) != m[1] + ':' + dev) continue;
			managed = m[1] + ':' + dev;
		}
		if (match(m[4], /^rw(,|$)/) && match(m[7], /^rw(,|$)/) && fs.access(m[3], 'w'))
			mounted[m[6]] = { path: m[3], dev };
	}
	f.close();
	let nodes = fs.lsdir('/sys/class/block') || [];
	for (let name in nodes) {
		let disk = match(name, /^(sd[a-z]+)\d*$/)?.[1];
		if (!disk || (disk == name && length(filter(nodes, n => index(n, disk) == 0 && match(substr(n, length(disk)), /^\d+$/))))) continue;
		let root = '/sys/class/block/' + name, path = fs.realpath(root);
		let dev = trim(fs.readfile(root + '/dev') || '');
		if (!match(path || '', /\/usb\d+\//) || !match(dev, /^\d+:\d+$/) || fs.realpath('/sys/dev/block/' + dev) != path) continue;
		let seq = trim(fs.readfile('/sys/class/block/' + disk + '/diskseq') || '');
		let sectors = trim(fs.readfile(root + '/size') || '');
		let info = probe(name), id = info.id, kind = info.kind;
		// A bootable ISO can expose partitions but no writable data volume.
		if (!kind && !busy[dev] && int(sectors) > 65 && fs.lstat('/dev/' + name)?.type == 'block') {
			let diskFile = fs.open('/dev/' + name, 'r');
			if (diskFile && diskFile.seek(32769) && diskFile.read(5) == 'CD001') kind = 'iso9660';
			if (diskFile) diskFile.close();
		}
		let v = { name, id, kind, bytes: int(sectors) * 512, mounted: !!busy[dev] };
		push(volumes, v);
		if (!id || !match(kind || '', /^(ext[234]|f2fs)$/)) continue;
		if (ids[id]) { delete media[id]; delete ids[id].token; continue; }
		ids[id] = v;
		if (mounted[name]?.dev == dev) {
			media[id] = mounted[name];
			media[id].identity = join(':', [name, dev, seq, sectors, kind, id]);
		}
		if (!busy[dev] && !managed && match(seq, /^\d+$/) && v.bytes > 0 &&
		    trim(fs.readfile(root + '/ro') || '') == '0' && !length(fs.lsdir(root + '/holders') ?? ['unknown']) &&
		    fs.lstat('/dev/' + name)?.type == 'block')
			v.token = join(':', [name, dev, seq, sectors, kind, id]);
	}
	return { media, volumes, managed };
};

// Caller holds the storage lock. Only operate on a mount made by this boot's helper.
export function change(action, token) {
	let current = scan();
	if (type(token) != 'string' || !length(token)) return { error: 'approval' };
	if (action == 'disconnect') {
		if (current.managed != token || system(['/bin/umount', point]) != 0) return { error: 'busy' };
		fs.unlink(marker);
		fs.rmdir(point);
		return { ok: true };
	}
	for (let v in current.volumes) {
		if (v.token !== token) continue;
		fs.mkdir(base, 0o700);
		if (!privateDir() || !fs.mkdir(point, 0o700)) return { error: 'directory' };
		if (system(['/bin/mount', '-t', v.kind, '-o', 'rw,nodev,nosuid,noexec', '/dev/' + v.name, point]) != 0) {
			fs.rmdir(point);
			return { error: 'mount' };
		}
		let f = fs.open('/proc/self/mountinfo', 'r'), line;
		while (f && (line = f.read('line')) != null) {
			let a = split(trim(line), ' ');
			if (a[4] != point || a[2] != split(token, ':')[1] + ':' + split(token, ':')[2]) continue;
			let flags = split(a[5], ',');
			if (index(flags, 'nodev') >= 0 && index(flags, 'nosuid') >= 0 && index(flags, 'noexec') >= 0)
				fs.writefile(marker, a[0] + ':' + a[2]);
		}
		if (f) f.close();
		let after = scan(), st = fs.stat(point);
		if (after.managed && after.media[v.id]?.path == point && after.media[v.id].identity === token &&
		    st?.dev.major + ':' + st?.dev.minor == after.media[v.id].dev && st?.uid == 0 && !st.perm.group_write && !st.perm.other_write)
			return { ok: true, managed: after.managed };
		if (system(['/bin/umount', point]) != 0) return { error: 'busy' };
		fs.unlink(marker);
		fs.rmdir(point);
		return { error: 'unsafe' };
	}
	return { error: 'changed' };
};
