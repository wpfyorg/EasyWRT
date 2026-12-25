// Offline IP -> country lookup from a user-provisioned index in
// /etc/easywrt-analytics/ (built by tools/build-geoip.py).
//
// Index files are fixed-width, sorted by range start, and searched on disk
// with one seek/read per probe; the database is never loaded into memory.
//   geoip4.bin: 12-byte header ("EWGEO1\0\0", count u32be), then records of
//               start(4) end(4) code(2)
//   geoip6.bin: same header, records of start(16) end(16) code(2)
// All addresses and counts are big-endian.
'use strict';

import * as fs from 'fs';

const DIR = '/etc/easywrt-analytics';
const V4 = DIR + '/geoip4.bin', V6 = DIR + '/geoip6.bin';
const MAGIC = 'EWGEO1' + chr(0, 0);
const HEADER = 12;

function u32(s, o) {
	return ord(s, o) * 16777216 + ord(s, o + 1) * 65536 + ord(s, o + 2) * 256 + ord(s, o + 3);
};

function validDir() {
	let st = fs.lstat(DIR);
	return !!st && st.type == 'directory' && st.uid == 0 &&
		!st.perm.group_write && !st.perm.other_write;
};

function openIndex(path, recsize) {
	if (!validDir())
		return null;

	let st = fs.lstat(path);

	if (!st || st.type != 'file' || st.nlink != 1 || st.uid != 0 ||
	    st.perm.group_write || st.perm.other_write)
		return null;

	let f = fs.open(path, 'r');

	if (!f)
		return null;

	let hdr = f.read(HEADER);

	if (length(hdr) != HEADER || substr(hdr, 0, 8) != MAGIC) {
		f.close();
		return null;
	}

	let count = u32(hdr, 8);

	if (st.size != HEADER + count * recsize) {
		f.close();
		return null;
	}

	return { f, count };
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

function search(path, recsize, target) {
	let idx = openIndex(path, recsize);

	if (!idx)
		return null;

	let lo = 0, hi = idx.count - 1, code = null;

	while (lo <= hi) {
		let mid = (lo + hi) >> 1;

		if (!idx.f.seek(HEADER + mid * recsize, 0)) {
			code = null;
			break;
		}

		let rec = idx.f.read(recsize);

		if (length(rec) != recsize) {
			code = null;
			break;
		}

		let half = (recsize - 2) >> 1;
		let start = substr(rec, 0, half), end = substr(rec, half, half);

		if (target < start) {
			hi = mid - 1;
		} else if (target > end) {
			lo = mid + 1;
		} else {
			let c = substr(rec, recsize - 2, 2);

			if (match(c, /^[A-Z]{2}$/))
				code = c;

			break;
		}
	}

	idx.f.close();
	return code;
};

// ISO 3166-1 alpha-2 code for an IPv4 or IPv6 address, or null when unknown
// or the index is not installed.
export function lookup(ip) {
	let v4 = parse4(ip);

	if (v4)
		return search(V4, 10, v4);

	let v6 = parse6(ip);

	return v6 ? search(V6, 34, v6) : null;
};

// True when both index files are present and valid.
export function available() {
	for (let spec in [ [ V4, 10 ], [ V6, 34 ] ]) {
		let idx = openIndex(spec[0], spec[1]);

		if (!idx)
			return false;

		idx.f.close();
	}

	return true;
};
