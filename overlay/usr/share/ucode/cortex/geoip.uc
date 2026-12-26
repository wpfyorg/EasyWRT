// Offline IP -> country lookup from /etc/easywrt-analytics/geoip.bin, built
// by tools/build-geoip.py and downloaded on request by easywrt.analytics.
//
// download() fetches the published file on request; nothing is downloaded
// otherwise. The file is a sorted boundary list searched on disk with one seek/read per
// probe; the database is never loaded into memory. Big-endian layout:
//   header (17): "EWGEO2\0\0", IPv4 count n4 u32, IPv6 count n6 u32,
//                country count nc u8
//   nc two-letter codes (index 1 is the first; 0 means unknown)
//   n4 IPv4 starts (4 bytes), then n4 country indexes (1 byte)
//   n6 IPv6 starts of the top 64 bits (8 bytes), then n6 indexes
// An address belongs to the last start <= the address.
'use strict';

import * as fs from 'fs';

const DIR = '/etc/easywrt-analytics';
const FILE = DIR + '/geoip.bin';
const PROVIDERS = DIR + '/providers.bin';
const MAGIC = 'EWGEO2' + chr(0, 0);
const HEADER = 17;
const URL = 'https://raw.githubusercontent.com/wpfyorg/EasyWRT/main/packages/geoip/geoip.bin.gz';
const WORK = '/tmp/easywrt-geoip';
// Published sizes, used for the free-space check and the download label.
export const SIZE = { download: 2073271, file: 4931671 };

function u32(s, o) {
	return ord(s, o) * 16777216 + ord(s, o + 1) * 65536 + ord(s, o + 2) * 256 + ord(s, o + 3);
};

function validDir() {
	let st = fs.lstat(DIR);
	return !!st && st.type == 'directory' && st.uid == 0 &&
		!st.perm.group_write && !st.perm.other_write;
};

function openIndex(path) {
	path ??= FILE;

	if (!validDir())
		return null;

	let st = fs.lstat(path);

	if (!st || st.type != 'file' || st.nlink != 1 || st.uid != 0 ||
	    st.perm.group_write || st.perm.other_write)
		return null;

	let f = fs.open(path, 'r');

	if (!f)
		return null;

	// The provider file uses full IPv6 addresses and four-byte label offsets.
	if (path == PROVIDERS) {
		let h = f.read(16);
		if (length(h) == 16 && substr(h, 0, 8) == 'EWNET001') {
			let n4 = u32(h, 8), n6 = u32(h, 12);
			let base6 = 16 + n4 * 8, labels = base6 + n6 * 20;
			if (labels < st.size)
				return { f, labels, v4: [ 16, n4, 4 ], v6: [ base6, n6, 16 ] };
		}
		f.close();
		return null;
	}

	let hdr = f.read(HEADER);

	if (length(hdr) != HEADER || substr(hdr, 0, 8) != MAGIC) {
		f.close();
		return null;
	}

	let n4 = u32(hdr, 8), n6 = u32(hdr, 12), nc = ord(hdr, 16);
	let codes = nc ? f.read(nc * 2) : '';
	let base4 = HEADER + nc * 2, base6 = base4 + n4 * 5;

	if (length(codes) != nc * 2 || st.size != base6 + n6 * 9) {
		f.close();
		return null;
	}

	return { f, codes, v4: [ base4, n4, 4 ], v6: [ base6, n6, 8 ] };
};

function parse4(s) {
	if (type(s) != 'string')
		return null;

	let p = match(s, /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);

	if (!p)
		return null;

	let out = '';

	for (let i = 1; i <= 4; i++) {
		let part = p[i];

		if ((length(part) > 1 && substr(part, 0, 1) == '0') || +part > 255)
			return null;

		out += chr(+part);
	}

	return out;
};

function parse6(s) {
	if (type(s) != 'string' || !length(s) || length(s) > 45 || index(s, '%') >= 0)
		return null;

	// Fold an embedded IPv4 tail into two hextets before splitting groups.
	if (index(s, '.') >= 0) {
		let c = rindex(s, ':');

		if (c < 0)
			return null;

		let b = parse4(substr(s, c + 1));

		if (!b)
			return null;

		s = substr(s, 0, c + 1) + sprintf('%x:%x', ord(b, 0) * 256 + ord(b, 1),
			ord(b, 2) * 256 + ord(b, 3));
	}

	let halves = split(s, '::');

	if (length(halves) > 2)
		return null;

	let left = [], right = [];

	if (length(halves) == 1) {
		left = split(s, ':');

		if (length(left) != 8)
			return null;
	} else {
		if (length(halves[0])) {
			if (substr(halves[0], 0, 1) == ':' || substr(halves[0], length(halves[0]) - 1) == ':')
				return null;

			left = split(halves[0], ':');
		}

		if (length(halves[1])) {
			if (substr(halves[1], 0, 1) == ':' || substr(halves[1], length(halves[1]) - 1) == ':')
				return null;

			right = split(halves[1], ':');
		}

		if (length(left) + length(right) > 7)
			return null;
	}

	let vals = [];

	for (let g in left) {
		if (!match(g, /^[0-9A-Fa-f]{1,4}$/))
			return null;

		push(vals, int(g, 16));
	}

	let missing = 8 - length(vals) - length(right);

	for (let i = 0; i < missing; i++)
		push(vals, 0);

	for (let g in right) {
		if (!match(g, /^[0-9A-Fa-f]{1,4}$/))
			return null;

		push(vals, int(g, 16));
	}

	if (length(vals) != 8)
		return null;

	let out = '';

	for (let v in vals)
		out += chr(v >> 8, v & 255);

	return out;
};

function search(target, v6, path) {
	let idx = openIndex(path);

	if (!idx)
		return null;

	let spec = v6 ? idx.v6 : idx.v4;
	let base = spec[0], count = spec[1], width = spec[2];
	let lo = 0, hi = count - 1, found = -1, code = null;

	target = substr(target, 0, width);

	// Last start <= target.
	while (lo <= hi) {
		let mid = (lo + hi) >> 1;
		let start = idx.f.seek(base + mid * width, 0) ? idx.f.read(width) : null;

		if (length(start) != width) {
			found = -1;
			break;
		}

		if (start <= target) {
			found = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}

	if (found >= 0 && idx.labels) {
		let b = idx.f.seek(base + count * width + found * 4, 0) ? idx.f.read(4) : null;
		let off = length(b) == 4 ? u32(b, 0) : 0;
		if (off && idx.f.seek(idx.labels + off, 0)) {
			let size = idx.f.read(1);
			let n = length(size) ? ord(size, 0) : 0;
			let name = n ? idx.f.read(n) : null;
			if (n && length(name) == n) code = name;
		}
	}
	else if (found >= 0 && idx.f.seek(base + count * width + found, 0)) {
		let b = idx.f.read(1);
		let i = length(b) == 1 ? ord(b, 0) : 0;
		let c = i > 0 ? substr(idx.codes, (i - 1) * 2, 2) : null;

		if (c && match(c, /^[A-Z]{2}$/))
			code = c;
	}

	idx.f.close();
	return code;
};

// ISO 3166-1 alpha-2 code for an IPv4 or IPv6 address, or null when unknown
// or the index is not installed.
export function lookup(ip) {
	let v4 = parse4(ip);

	if (v4)
		return ord(v4, 0) >= 224 ? null : search(v4, false);

	let v6 = parse6(ip);

	// Multicast ranges can have a registry country but no destination country.
	return v6 && ord(v6, 0) != 255 ? search(v6, true) : null;
};

export function provider(ip) {
	let a = iptoarr(ip);
	if (!a || (length(a) == 4 ? a[0] >= 224 : a[0] == 255)) return null;
	return search(chr(...a), length(a) == 16, PROVIDERS);
};

export function providersAvailable() {
	let idx = openIndex(PROVIDERS);
	if (!idx) return false;
	idx.f.close();
	return true;
};

// True when the index file is present and valid.
export function available() {
	let idx = openIndex();

	if (!idx)
		return false;

	idx.f.close();
	return true;
};

// ---- download on request ----

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
};

function sh(cmd) {
	let p = fs.popen(cmd, 'r');
	let out = p ? p.read('all') : '';
	let rc = p ? p.close() : 1;
	return { out: out ?? '', rc: rc ?? 1 };
};

// Free bytes on the filesystem holding path, or null.
function freeBytes(path) {
	let r = sh('df -Pk ' + shq(path) + ' 2>/dev/null');
	let m = r.rc == 0 ? match(r.out, /\n\S+\s+\d+\s+\d+\s+(\d+)/) : null;
	return m ? +m[1] * 1024 : null;
};

function privateDir(path) {
	if (!fs.lstat(path))
		fs.mkdir(path, 0o700);

	let st = fs.lstat(path);

	if (st && st.type == 'directory' && st.uid == 0 && (st.mode & 0o077) != 0)
		fs.chmod(path, 0o700);

	st = fs.lstat(path);
	return !!st && st.type == 'directory' && st.uid == 0 && (st.mode & 0o077) == 0;
};

function writeState(state) {
	let tmp = WORK + '/state.json.new';
	fs.unlink(tmp);
	let f = fs.open(tmp, 'wx', 0o600);

	if (!f)
		return;

	f.write(sprintf('%J\n', state));
	f.close();
	fs.rename(tmp, WORK + '/state.json');
};

// Held for the whole download; null when another download is running.
function lockJob() {
	if (!privateDir(WORK))
		return null;

	let f = fs.open(WORK + '/lock', 'a', 0o600);

	if (f && f.lock('xn'))
		return f;

	if (f)
		f.close();

	return null;
};

// Last download result: null, { state: 'running' }, { state: 'done' } or
// { state: 'error', error, need?, free? }.
export function job() {
	let st = fs.lstat(WORK);

	if (!st || st.type != 'directory' || st.uid != 0 || (st.mode & 0o077) != 0)
		return null;

	let state = null;

	try { state = json(fs.readfile(WORK + '/state.json') ?? ''); } catch (e) { state = null; }

	if (type(state) != 'object')
		return null;

	// Allow a few seconds for a queued job to start and take the lock.
	if (state.state == 'running' && time() - (state.t0 ?? 0) > 10) {
		let lock = lockJob();

		if (lock) {
			// The job stopped without recording a result.
			lock.close();
			return { state: 'error', error: 'stopped' };
		}
	}

	return state;
};

export function running() {
	let lock = lockJob();

	if (!lock)
		return true;

	lock.close();
	return false;
};

// Mark the job as started before it detaches, so the page sees it at once.
export function queued() {
	if (privateDir(WORK))
		writeState({ state: 'running', t0: time() });
};

function fetch(url, dest) {
	fs.unlink(dest);
	return sh(`uclient-fetch -q -T 60 -O ${shq(dest)} ${shq(url)} </dev/null >/dev/null 2>&1`).rc == 0 &&
		fs.lstat(dest)?.type == 'file';
};

function run() {
	let gz = WORK + '/geoip.bin.gz', part = FILE + '.part';
	let clean = () => { fs.unlink(gz); fs.unlink(WORK + '/geoip.bin.gz.sha256'); fs.unlink(part); };
	let fail = (error, extra) => { clean(); return { state: 'error', error, ...(extra ?? {}) }; };

	if (!privateDir(DIR))
		return fail('storage');

	// Rough check before downloading; the exact size is checked after.
	let tmpFree = freeBytes(WORK), dirFree = freeBytes(DIR);

	if (tmpFree != null && tmpFree < SIZE.download * 2)
		return fail('memory', { need: SIZE.download * 2, free: tmpFree });

	if (dirFree != null && dirFree < SIZE.file + 65536)
		return fail('space', { need: SIZE.file + 65536, free: dirFree });

	if (!fetch(URL + '.sha256', gz + '.sha256') || !fetch(URL, gz))
		return fail('download');

	let want = match(fs.readfile(gz + '.sha256') ?? '', /^([0-9a-f]{64})\s/);
	let got = trim(sh(`sha256sum ${shq(gz)} 2>/dev/null | cut -d' ' -f1`).out);

	if (!want || got != want[1])
		return fail('checksum');

	// gzip stores the unpacked size (mod 2^32) in its last four bytes.
	let f = fs.open(gz, 'r'), tail = null;

	if (f) {
		if (f.seek(-4, 2))
			tail = f.read(4);

		f.close();
	}

	if (length(tail) != 4)
		return fail('invalid');

	let size = ord(tail, 0) + ord(tail, 1) * 256 + ord(tail, 2) * 65536 + ord(tail, 3) * 16777216;

	dirFree = freeBytes(DIR);

	if (dirFree != null && dirFree < size + 65536)
		return fail('space', { need: size + 65536, free: dirFree });

	fs.unlink(part);

	if (sh(`umask 077; gunzip -c ${shq(gz)} > ${shq(part)} 2>/dev/null`).rc != 0)
		return fail('invalid');

	let idx = fs.chmod(part, 0o600) ? openIndex(part) : null;

	if (!idx)
		return fail('invalid');

	idx.f.close();

	if (!fs.rename(part, FILE))
		return fail('storage');

	clean();
	return { state: 'done', size: fs.lstat(FILE)?.size };
};

// Download, verify and install the country file. Runs detached from rpcd.
export function download() {
	let lock = lockJob();

	if (!lock)
		return;

	let result;

	try { result = run(); } catch (e) { result = { state: 'error', error: 'internal' }; }

	result.t1 = time();
	writeState(result);
	lock.close();
};
