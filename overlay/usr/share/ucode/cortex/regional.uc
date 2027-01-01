// cortex.regional: local regional traffic breakdown from conntrack byte deltas.
//
// Public:
//   sample()       one bounded conntrack delta scan; call every 30 s when opted in
//   summary(days)  aggregate the stored hourly (<=24 h) or daily (<=90 d) buckets
//   liveRoutes()   bounded list of verified active LAN flows and their exit
//
// Integrations (static ES modules):
//   cortex.geoip           lookup(ip) -> ISO2 | null, available() -> bool
//   cortex.analyticsstore  read('regions') -> object | null, write('regions', obj) -> bool
//
// Limits and privacy:
//   - Only the original conntrack tuple is considered. A LAN client is a private
//     (RFC1918 / IPv6 ULA) source that is not a local/router address. The destination
//     must be public and not a local/router address; private, loopback, link-local,
//     multicast and router-local traffic are skipped.
//   - First observation of a tuple only establishes its baseline. Later samples add
//     only positive byte growth; a lower counter is treated as a reset/new baseline.
//     Duplicate lines for one tuple in a sample are counted once. ICMP type/code/id
//     and GRE srckey/dstkey are part of the original tuple identity.
//   - Previous tuples and destination addresses are RAM-only. Stored buckets contain
//     only region codes, provider names, LAN client addresses and aggregate counters; destination IPs
//     are never written.
//   - Conntrack marks are used by other policies and are not path evidence. A flow
//     is Direct or VPN only when its reply destination matches one unique active
//     netifd-reported physical WAN default-route source or WireGuard interface
//     address. USB WANs, overlapping addresses and missing netifd data stay unknown;
//     direct and vpn are never guessed from marks or route tables. Hardware-offloaded
//     flows whose conntrack counters do not advance cannot be measured by this sampler.
//   - Hourly buckets are capped at 24 and daily buckets at 90. Connections count a
//     tuple when it is first observed; byte totals are cumulative deltas in the bucket.
//   - RAM is bounded to 2048 tracked tuples and 64 devices per region per bucket.
//     Stored state is compacted to <=512 KiB, dropping old buckets/extra device rows
//     while preserving the current partial aggregate rather than failing the write.
'use strict';

import * as fs from 'fs';
import * as store from 'cortex.analyticsstore';
import * as geoip from 'cortex.geoip';

const CONNTRACK = '/proc/net/nf_conntrack';
const CONNTRACK_ALT = '/proc/net/ip_conntrack';
const FIB = '/proc/net/fib_trie';
const IF6 = '/proc/net/if_inet6';
const SYS_NET = '/sys/class/net';

const HOUR = 3600;
const DAY = 86400;
const HOURS = 24;
const MAX_PROVIDERS = 24;
const DAYS = 90;
const MAX_LINES = 65536;
const MAX_PREV = 2048;
const MAX_DEVICES = 64;
const MAX_STATE_BYTES = 512 * 1024;
const PREV_TTL = 120;
const MAX_BYTES = 1000000000000000;

let prev = {};
let dirty = null, dirtyStamp = null;
let cached = null;

function num(v) {
	let n = +v;
	if (n != n || n < 0 || n > MAX_BYTES) {
		if (n != n || n < 0) return 0;
		n = MAX_BYTES;
	}
	return int(n);
}

function addNum(a, b) {
	let n = num(a) + num(b);
	return n > MAX_BYTES ? MAX_BYTES : int(n);
}

function geoAvailable() {
	try { return !!geoip.available(); } catch (e) { return false; }
}

function geoCode(ip, cache) {
	if (exists(cache, ip)) return cache[ip];
	let code = 'ZZ';
	try {
		let v = geoip.lookup(ip);
		if (type(v) == 'string') {
			v = uc(trim(v));
			if (match(v, /^[A-Z]{2}$/)) code = v;
		}
	} catch (e) {}
	cache[ip] = code;
	return code;
}

function loadState() {
	// A restore or merge replaced the file, so the unsaved copy is stale.
	if (dirty && store.stamp?.('regions') !== dirtyStamp) dirty = null;
	if (dirty) return dirty;
	try {
		let d = store.read('regions');
		if (type(d) == 'object' && d && type(d) != 'array') return d;
	} catch (e) {}
	return null;
}

function saveState(d) {
	try {
		if (store.write('regions', d)) {
			dirty = null;
			return true;
		}
	} catch (e) {}
	dirty = d;
	dirtyStamp = store.stamp?.('regions');
	return false;
}

function ipKey(s) {
	if (type(s) != 'string') return null;
	let a = iptoarr(s);
	if (!a) return null;
	return (length(a) == 4 ? '4:' : '6:') + arrtoip(a);
}

// Fast check for dotted IPv4 strings whose arrtoip(iptoarr(s)) round trip is a no-op.
function canonV4(s) {
	if (substr(s, 0, 1) == '0' && substr(s, 1, 1) != '.') return false;
	let tail = s;
	let p = index(tail, '.0');
	while (p >= 0) {
		let c = substr(tail, p + 2, 1);
		if (c >= '0' && c <= '9') return false;
		tail = substr(tail, p + 2);
		p = index(tail, '.0');
	}
	return true;
}

function mapped4(a) {
	if (length(a) != 16) return null;
	for (let i = 0; i < 10; i++) if (a[i] != 0) return null;
	if (a[10] != 255 || a[11] != 255) return null;
	return [ a[12], a[13], a[14], a[15] ];
}

function private4(a) {
	return a[0] == 10 ||
		(a[0] == 172 && a[1] >= 16 && a[1] <= 31) ||
		(a[0] == 192 && a[1] == 168);
}

function public4(a) {
	if (a[0] == 0 || a[0] == 10 || a[0] == 127 || a[0] >= 224) return false;
	if (a[0] == 169 && a[1] == 254) return false;
	if (a[0] == 172 && a[1] >= 16 && a[1] <= 31) return false;
	if (a[0] == 192 && a[1] == 168) return false;
	if (a[0] == 100 && a[1] >= 64 && a[1] <= 127) return false;
	return true;
}

function public6(a) {
	let allzero = true, lo = true;
	for (let i = 0; i < 16; i++) {
		if (a[i] != 0) allzero = false;
		if (i < 15 && a[i] != 0) lo = false;
	}
	if (allzero) return false;
	if (lo && a[15] == 1) return false;
	if (a[0] == 0xfe && (a[1] & 0xc0) == 0x80) return false;
	if ((a[0] & 0xfe) == 0xfc) return false;
	if (a[0] == 0xfe && (a[1] & 0xc0) == 0xc0) return false;
	if (a[0] == 0xff) return false;
	let v4 = mapped4(a);
	if (v4) return public4(v4);
	return true;
}

function isLanSource(s, locals) {
	if (type(s) != 'string') return false;
	let a = iptoarr(s);
	if (!a) return false;
	if (exists(locals, (length(a) == 4 ? '4:' : '6:') + arrtoip(a))) return false;
	if (length(a) == 4) return private4(a);
	let v4 = mapped4(a);
	if (v4) return private4(v4);
	return (a[0] & 0xfe) == 0xfc;
}

function isPublicDst(s, locals) {
	if (type(s) != 'string') return false;
	let a = iptoarr(s);
	if (!a) return false;
	if (exists(locals, (length(a) == 4 ? '4:' : '6:') + arrtoip(a))) return false;
	if (length(a) == 4) return public4(a);
	return public6(a);
}

function localAddresses() {
	let set = {};
	try {
		let txt = fs.readfile(FIB, 262144);
		if (txt) {
			let last = null;
			for (let line in split(txt, '\n')) {
				let m = match(trim(line), /^\|--\s+(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\s*$/);
				if (m) {
					last = m[1];
					continue;
				}
				if (last && index(line, '/32 host LOCAL') >= 0) {
					let k = ipKey(last);
					if (k) set[k] = true;
					last = null;
				}
			}
		}
	} catch (e) {}
	try {
		let txt = fs.readfile(IF6, 65536);
		if (txt) {
			for (let line in split(txt, '\n')) {
				let m = match(trim(line), /^([0-9a-fA-F]{32})\s+/);
				if (!m) continue;
				let b = [];
				for (let i = 0; i < 16; i++) push(b, +('0x' + substr(m[1], i * 2, 2)));
				set['6:' + arrtoip(b)] = true;
			}
		}
	} catch (e) {}
	return set;
}

// Exact parser for non-canonical spacing, duplicate fields or malformed lines.
function parseLineSlow(line) {
	let toks = split(trim(line), /\s+/);
	if (length(toks) < 5) return null;
	let proto = toks[2];
	let p = lc(proto || '');
	let icmp = match(p, /^(icmp|icmpv6|ipv6-icmp)$/);
	let gre = p == 'gre';
	let src = null, dst = null, rdst = null, sport = null, dport = null, zone = null;
	let itype = null, icode = null, iid = null, srckey = null, dstkey = null;
	let ns = 0, nd = 0, nsp = 0, ndp = 0;
	let bytes = 0, packets = 0;
	for (let t in toks) {
		if (substr(t, 0, 4) == 'src=') {
			ns++;
			if (ns == 1) src = substr(t, 4);
		}
		else if (substr(t, 0, 4) == 'dst=') {
			nd++;
			if (nd == 1) dst = substr(t, 4);
			else if (nd == 2) rdst = substr(t, 4);
		}
		else if (substr(t, 0, 6) == 'sport=') {
			nsp++;
			if (nsp == 1) sport = substr(t, 6);
		}
		else if (substr(t, 0, 6) == 'dport=') {
			ndp++;
			if (ndp == 1) dport = substr(t, 6);
		}
		else if (icmp && ns <= 1 && substr(t, 0, 5) == 'type=') {
			if (itype == null) itype = substr(t, 5);
		}
		else if (icmp && ns <= 1 && substr(t, 0, 5) == 'code=') {
			if (icode == null) icode = substr(t, 5);
		}
		else if (icmp && ns <= 1 && substr(t, 0, 3) == 'id=') {
			if (iid == null) iid = substr(t, 3);
		}
		else if (gre && ns <= 1 && substr(t, 0, 7) == 'srckey=') {
			if (srckey == null) srckey = substr(t, 7);
		}
		else if (gre && ns <= 1 && substr(t, 0, 7) == 'dstkey=') {
			if (dstkey == null) dstkey = substr(t, 7);
		}
		else if (substr(t, 0, 5) == 'zone=') {
			zone = substr(t, 5);
		}
		else if (substr(t, 0, 6) == 'bytes=') {
			let n = +substr(t, 6);
			if (n == n && n >= 0) bytes = addNum(bytes, n);
		}
		else if (substr(t, 0, 8) == 'packets=') {
			let n = +substr(t, 8);
			if (n == n && n >= 0) packets = addNum(packets, n);
		}
	}
	if (!src || !dst) return null;
	if (index(src, ':') >= 0 || index(dst, ':') >= 0) {
		let a = iptoarr(src), b = iptoarr(dst);
		if (!a || !b) return null;
		src = arrtoip(a);
		dst = arrtoip(b);
	}
	return {
		proto: proto || '', src: src, dst: dst, rdst: rdst || '',
		sport: sport || '', dport: dport || '',
		itype: itype == null ? '' : itype,
		icode: icode == null ? '' : icode,
		iid: iid == null ? '' : iid,
		srckey: srckey == null ? '' : srckey,
		dstkey: dstkey == null ? '' : dstkey,
		zone: zone || '', bytes: num(bytes), packets: num(packets)
	};
}

function cutToken(s, pos) {
	let t = substr(s, pos);
	let e = index(t, ' ');
	return e < 0 ? t : substr(t, 0, e);
}

// Canonical kernel lines avoid split()/regex tokenisation and round-trip every token.
function parseLine(line) {
	let s = trim(line);
	let m = match(s, /^([^= \t]+)[ \t]+([^= \t]+)[ \t]+([^= \t]+)[ \t]+(.*)$/);
	if (!m) return parseLineSlow(line);
	let rest = m[4];
	if (index(rest, '  ') >= 0 || index(rest, '\t') >= 0 || index(rest, '\n') >= 0 ||
	    index(rest, '\r') >= 0 || index(rest, '\v') >= 0 || index(rest, '\f') >= 0)
		return parseLineSlow(line);
	let proto = m[3];
	let p = lc(proto || '');
	let icmp = (p == 'icmp' || p == 'icmpv6' || p == 'ipv6-icmp');
	let gre = p == 'gre';
	let body = ' ' + rest;
	let sp = index(body, ' src=');
	let src = sp >= 0 ? cutToken(body, sp + 5) : null;
	let dp = index(body, ' dst=');
	let dst = null, rdst = '';
	if (dp >= 0) {
		dst = cutToken(body, dp + 5);
		let tail = substr(body, dp + 5);
		let dp2 = index(tail, ' dst=');
		if (dp2 >= 0) rdst = cutToken(tail, dp2 + 5);
	}
	let q = index(body, ' sport=');
	let sport = q >= 0 ? cutToken(body, q + 7) : '';
	q = index(body, ' dport=');
	let dport = q >= 0 ? cutToken(body, q + 7) : '';
	let zone = '';
	let tail = body;
	q = index(tail, ' zone=');
	while (q >= 0) {
		tail = substr(tail, q + 6);
		let e = index(tail, ' ');
		zone = e < 0 ? tail : substr(tail, 0, e);
		q = index(tail, ' zone=');
	}
	let bytes = 0, packets = 0;
	tail = body;
	q = index(tail, ' bytes=');
	while (q >= 0) {
		tail = substr(tail, q + 7);
		let e = index(tail, ' ');
		let n = +(e < 0 ? tail : substr(tail, 0, e));
		if (n == n && n >= 0) bytes = addNum(bytes, n);
		q = index(tail, ' bytes=');
	}
	tail = body;
	q = index(tail, ' packets=');
	while (q >= 0) {
		tail = substr(tail, q + 9);
		let e = index(tail, ' ');
		let n = +(e < 0 ? tail : substr(tail, 0, e));
		if (n == n && n >= 0) packets = addNum(packets, n);
		q = index(tail, ' packets=');
	}
	let itype = null, icode = null, iid = null, srckey = null, dstkey = null;
	if (icmp) {
		let sp2 = -1;
		if (sp >= 0) {
			let st = substr(body, sp + 5);
			let p2 = index(st, ' src=');
			if (p2 >= 0) sp2 = sp + 5 + p2;
		}
		q = index(body, ' type=');
		if (q >= 0 && (sp2 < 0 || q < sp2)) itype = cutToken(body, q + 6);
		q = index(body, ' code=');
		if (q >= 0 && (sp2 < 0 || q < sp2)) icode = cutToken(body, q + 6);
		q = index(body, ' id=');
		if (q >= 0 && (sp2 < 0 || q < sp2)) iid = cutToken(body, q + 4);
	}
	else if (gre) {
		let sp2 = -1;
		if (sp >= 0) {
			let st = substr(body, sp + 5);
			let p2 = index(st, ' src=');
			if (p2 >= 0) sp2 = sp + 5 + p2;
		}
		q = index(body, ' srckey=');
		if (q >= 0 && (sp2 < 0 || q < sp2)) srckey = cutToken(body, q + 8);
		q = index(body, ' dstkey=');
		if (q >= 0 && (sp2 < 0 || q < sp2)) dstkey = cutToken(body, q + 8);
	}
	if (!src || !dst) return null;
	if (index(src, ':') >= 0 || index(dst, ':') >= 0) {
		let a = iptoarr(src), b = iptoarr(dst);
		if (!a || !b) return null;
		src = arrtoip(a);
		dst = arrtoip(b);
	}
	return {
		proto: proto || '', src: src, dst: dst, rdst: rdst || '',
		sport: sport || '', dport: dport || '',
		itype: itype == null ? '' : itype,
		icode: icode == null ? '' : icode,
		iid: iid == null ? '' : iid,
		srckey: srckey == null ? '' : srckey,
		dstkey: dstkey == null ? '' : dstkey,
		zone: zone || '', bytes: num(bytes), packets: num(packets)
	};
}

function tupleKey(e) {
	let key = e.proto + '|' + e.src + '|' + e.sport + '|' + e.dst + '|' + e.dport + '|' + e.zone;
	let p = lc(e.proto || '');
	if (p == 'icmp' || p == 'icmpv6' || p == 'ipv6-icmp')
		return key + '|icmp|' + e.itype + '|' + e.icode + '|' + e.iid;
	if (p == 'gre')
		return key + '|gre|' + e.srckey + '|' + e.dstkey;
	return key;
}

const WG_PROTO = /^(wireguard|amneziawg)$/;
const WAN_PROTO = /^(dhcp|dhcpv6|static|pppoe)$/;

function mainTable(t) {
	if (t == null || t == '') return true;
	let s = '' + t;
	return s == 'main' || s == '254';
}

function netifdInterfaces() {
	let bus = null;
	try {
		let mod = require('ubus');
		if (!mod || type(mod.connect) != 'function') return null;
		bus = mod.connect();
		if (!bus || type(bus.call) != 'function') return null;
		let reply = bus.call('network.interface', 'dump');
		if (bus && type(bus.disconnect) == 'function') bus.disconnect();
		if (type(reply) != 'object' || !reply || type(reply.interface) != 'array') return null;
		return reply.interface;
	} catch (e) {
		try { if (bus && type(bus.disconnect) == 'function') bus.disconnect(); } catch (e2) {}
		return null;
	}
}

// Only reply-destination NAT to a unique active WAN/WG address is evidence.
function routeMap() {
	let list = netifdInterfaces();
	if (!list) return null;
	let map = {};
	function add(key, route, exit) {
		if (!key) return;
		if (exists(map, key)) {
			let cur = map[key];
			if (cur && cur.route == route && cur.exit == exit) return;
			map[key] = null;
		}
		else map[key] = { route: route, exit: exit };
	}
	function poison(key) {
		if (key) map[key] = null;
	}
	for (let i in list) {
		if (type(i) != 'object' || !i || !i.up) continue;
		let name = type(i.interface) == 'string' ? i.interface : '';
		if (name == 'loopback' || name == 'lan') continue;
		let dev = '';
		for (let d in [ i.l3_device, i.device, i.interface ]) {
			if (type(d) == 'string' && length(d) && substr(d, 0, 1) != '@' &&
			    match(d, /^[A-Za-z0-9_.-]{1,15}$/)) {
				dev = d;
				break;
			}
		}
		if (!dev) continue;
		let rawdev = type(i.device) == 'string' ? i.device : '';
		let proto = type(i.proto) == 'string' ? lc(i.proto) : '';
		let usb = index(lc(name + ' ' + rawdev + ' ' + dev + ' ' + proto), 'usb') >= 0;
		if (!usb) {
			try {
				let link = fs.readlink(SYS_NET + '/' + dev);
				if (type(link) == 'string' && match(lc(link), /\/usb\d+(\/|$)/)) usb = true;
			} catch (e) {}
		}
		let wg = match(proto, WG_PROTO);
		if (usb) {
			for (let fam in [ 'ipv4-address', 'ipv6-address' ]) {
				let arr = i[fam];
				if (type(arr) != 'array') continue;
				for (let a in arr)
					if (type(a) == 'object' && a && type(a.address) == 'string')
						poison(ipKey(a.address));
			}
			let rr = type(i.route) == 'array' ? i.route : [];
			for (let r in rr)
				if (type(r) == 'object' && r && type(r.source) == 'string')
					poison(ipKey(r.source));
			continue;
		}
		if (wg) {
			for (let fam in [ 'ipv4-address', 'ipv6-address' ]) {
				let arr = i[fam];
				if (type(arr) != 'array') continue;
				for (let a in arr) {
					if (type(a) != 'object' || !a || type(a.address) != 'string') continue;
					let key = ipKey(a.address);
					if (!key) continue;
					let b = iptoarr(a.address);
					if (b && length(b) == 16 && b[0] == 0xfe && (b[1] & 0xc0) == 0x80) continue;
					add(key, 'VPN', dev);
				}
			}
			continue;
		}
		if (!match(proto, WAN_PROTO) || match(dev, /^(wg|tun|tap|ovpn)/)) continue;
		let routes = type(i.route) == 'array' ? i.route : [];
		for (let r in routes) {
			if (type(r) != 'object' || !r || r.valid === false) continue;
			if (+r.mask != 0) continue;
			if (r.target != '0.0.0.0' && r.target != '::' && r.target != 'default') continue;
			if (!mainTable(r.table)) continue;
			let key = type(r.source) == 'string' ? ipKey(r.source) : null;
			if (key) {
				add(key, 'Direct', dev);
				continue;
			}
			let arr = i[r.target == '::' ? 'ipv6-address' : 'ipv4-address'];
			if (type(arr) != 'array') continue;
			for (let a in arr)
				if (type(a) == 'object' && a && type(a.address) == 'string')
					add(ipKey(a.address), 'Direct', dev);
		}
	}
	return length(keys(map)) ? map : null;
}

function classify(routes, rdst) {
	if (!routes || type(rdst) != 'string' || !length(rdst)) return null;
	let key = index(rdst, ':') < 0 && canonV4(rdst) ? '4:' + rdst : ipKey(rdst);
	if (!key || !exists(routes, key)) return null;
	let r = routes[key];
	return type(r) == 'object' ? r : null;
}

function stateSize(st) {
	try { return length(sprintf('%J', st)); } catch (e) { return MAX_STATE_BYTES + 1; }
}

function objFrag(k, v) {
	let t = {};
	t[k] = v;
	return length(sprintf('%J', t)) - 3;
}

function trimDevices(state, limit, size) {
	for (let name in [ 'hourly', 'daily' ]) {
		let buckets = state[name];
		if (type(buckets) != 'object' || !buckets) continue;
		for (let k, b in buckets) {
			if (type(b) != 'object' || !b) continue;
			for (let code, r in b) {
				if (type(r) != 'object' || !r || type(r.devices) != 'object' || !r.devices) continue;
				let devs = r.devices;
				let ks = keys(devs);
				if (length(ks) <= limit) continue;
				sort(ks, (a, b) => {
					let da = devs[a], db = devs[b];
					let ta = num(da.direct) + num(da.vpn) + num(da.unknown);
					let tb = num(db.direct) + num(db.vpn) + num(db.unknown);
					if (tb != ta) return tb - ta;
					return a < b ? -1 : (a > b ? 1 : 0);
				});
				let kept = {};
				for (let i = 0; i < limit; i++) kept[ks[i]] = devs[ks[i]];
				if (size != null)
					size += length(sprintf('%J', kept)) - length(sprintf('%J', devs));
				r.devices = kept;
				state.trimmed = true;
			}
		}
	}
	return size;
}

function dropSmallestRegion(state, size) {
	let bestKind = null, bestKey = null, bestCode = null, bestTotal = null;
	for (let name in [ 'hourly', 'daily' ]) {
		let buckets = state[name];
		if (type(buckets) != 'object' || !buckets) continue;
		for (let k, b in buckets) {
			if (type(b) != 'object' || !b) continue;
			for (let code, r in b) {
				if (type(r) != 'object' || !r) continue;
				let t = num(r.direct) + num(r.vpn) + num(r.unknown);
				if (bestTotal == null || t < bestTotal) {
					bestTotal = t;
					bestKind = name;
					bestKey = k;
					bestCode = code;
				}
			}
		}
	}
	if (bestKind == null) return null;
	let bucket = state[bestKind][bestKey];
	let n = length(keys(bucket));
	size -= objFrag(bestCode, bucket[bestCode]) + (n > 1 ? 2 : 0);
	delete bucket[bestCode];
	state.trimmed = true;
	return size;
}

function compactState(state, hourNow, dayNow) {
	let size = stateSize(state);
	if (size <= MAX_STATE_BYTES) return;
	while (size > MAX_STATE_BYTES) {
		let drop = null;
		for (let k, b in state.hourly) {
			let t = +k;
			if (t < hourNow && (drop == null || t < drop)) drop = t;
		}
		if (drop != null) {
			let k = '' + drop;
			let n = length(keys(state.hourly));
			size -= objFrag(k, state.hourly[k]) + (n > 1 ? 2 : 0);
			delete state.hourly[k];
			state.trimmed = true;
			continue;
		}
		drop = null;
		for (let k, b in state.daily) {
			let t = +k;
			if (t < dayNow && (drop == null || t < drop)) drop = t;
		}
		if (drop != null) {
			let k = '' + drop;
			let n = length(keys(state.daily));
			size -= objFrag(k, state.daily[k]) + (n > 1 ? 2 : 0);
			delete state.daily[k];
			state.trimmed = true;
			continue;
		}
		break;
	}
	if (size <= MAX_STATE_BYTES) return;
	for (let limit in [ 8, 1, 0 ]) {
		size = trimDevices(state, limit, size);
		if (size <= MAX_STATE_BYTES) return;
	}
	while (size > MAX_STATE_BYTES) {
		let ns = dropSmallestRegion(state, size);
		if (ns == null) break;
		size = ns;
	}
}

function cleanBucket(raw, ipcache) {
	let out = {};
	if (type(raw) != 'object' || !raw || type(raw) == 'array') return out;
	for (let code, r in raw) {
		if (type(code) != 'string' || !match(code, /^[A-Za-z]{2}$/)) continue;
		code = uc(code);
		if (type(r) != 'object' || !r || type(r) == 'array') continue;
		let o = {
			direct: num(r.direct), vpn: num(r.vpn), unknown: num(r.unknown),
			connections: num(r.connections), devices: {}
		};
		if (type(r.devices) == 'object' && r.devices && type(r.devices) != 'array') {
			for (let ip, d in r.devices) {
				if (type(ip) != 'string' || length(ip) > 45) continue;
				if (!exists(ipcache, ip)) ipcache[ip] = ipKey(ip) != null;
				if (!ipcache[ip]) continue;
				if (type(d) != 'object' || !d || type(d) == 'array') continue;
				o.devices[ip] = {
					direct: num(d.direct), vpn: num(d.vpn), unknown: num(d.unknown),
					connections: num(d.connections)
				};
			}
		}
		for (let field in ['providers', 'apps']) {
			if (type(r[field]) != 'object') continue;
			o[field] = {};
			let count = 0;
			for (let name, value in r[field]) {
				if (!length(name) || length(name) > 240 || !num(value)) continue;
				if (count++ >= MAX_PROVIDERS) break;
				o[field][name] = num(value);
			}
		}
		out[code] = o;
	}
	return out;
}

function historyDays() {
	let d = 90;
	try { if (type(store.retentionDays) == 'function') d = store.retentionDays(); } catch (e) {}
	return d == 7 || d == 30 || d == 90 ? d : 90;
}

function cleanState(raw, now) {
	let hourNow = int(now / HOUR) * HOUR;
	let dayNow = int(now / DAY) * DAY;
	let days = historyDays();
	let trusted = true;
	try { if (type(store.clockOk) == 'function') trusted = store.clockOk() === true; } catch (e) { trusted = false; }
	let dropped = false;
	let state = { v: 1, since: 0, hourly: {}, daily: {}, trimmed: false };
	let ipcache = {};
	if (type(raw) == 'object' && raw && type(raw) != 'array') {
		if (type(raw.since) == 'int' && raw.since > 0 && (!trusted || raw.since <= now + 60)) state.since = raw.since;
		if (raw.trimmed === true) state.trimmed = true;
		if (type(raw.hourly) == 'object' && raw.hourly && type(raw.hourly) != 'array') {
			for (let k, b in raw.hourly) {
				let t = +k;
				if (t != t || t < 0 || t != int(t)) { dropped = true; continue; }
				if (trusted && t < hourNow - (HOURS - 1) * HOUR) { dropped = true; continue; }
				state.hourly['' + int(t)] = cleanBucket(b, ipcache);
			}
		}
		if (type(raw.daily) == 'object' && raw.daily && type(raw.daily) != 'array') {
			for (let k, b in raw.daily) {
				let t = +k;
				if (t != t || t < 0 || t != int(t)) { dropped = true; continue; }
				if (trusted && t < dayNow - (days - 1) * DAY) { dropped = true; continue; }
				state.daily['' + int(t)] = cleanBucket(b, ipcache);
			}
		}
	}
	if (!state.since) {
		let earliest = 0;
		for (let k, b in state.hourly) {
			let t = +k;
			if (!earliest || t < earliest) earliest = t;
		}
		for (let k, b in state.daily) {
			let t = +k;
			if (!earliest || t < earliest) earliest = t;
		}
		state.since = earliest || int(now);
	}
	if (dropped) state.trimmed = true;
	compactState(state, hourNow, dayNow);
	return { state: state, dropped: dropped };
}

export function prune() {
	let raw = loadState();
	if (!raw) return true;
	let now = time();
	let c = cleanState(raw, now);
	if (sprintf('%J', c.state) != sprintf('%J', raw)) return saveState(c.state);
	return true;
};

function fileStamp(key) {
	if (dirty || type(store.stamp) != 'function') return null;
	try { return store.stamp(key); } catch (e) { return null; }
}

function storeGeneration() {
	try { return type(store.generation) == 'function' ? store.generation() : 0; } catch (e) { return 0; }
}

function clockTrust() {
	try { return type(store.clockOk) == 'function' && store.clockOk() === true ? '1' : '0'; } catch (e) { return '0'; }
}

function stateKey(now) {
	let stamp = fileStamp('regions');
	if (!stamp) return null;
	return stamp + ':' + historyDays() + ':' + storeGeneration() + ':' + clockTrust() + ':' + int(now / HOUR) + ':' + int(now / DAY);
}

function cacheable(raw, state, now) {
	if (!raw) return false;
	let since = raw.since;
	if (type(since) == 'int' && since > 0) return since <= now + 60;
	return length(keys(state.hourly)) + length(keys(state.daily)) > 0;
}

function loadCleaned(now) {
	let key = stateKey(now);
	if (key && cached && cached.key == key && now >= cached.at)
		return { state: cached.state, dropped: false, hit: true, unsaved: cached.unsaved };
	let raw = loadState();
	let cleaned = cleanState(raw, now);
	cached = (key && cacheable(raw, cleaned.state, now))
		? { key: key, state: cleaned.state, dropped: cleaned.dropped, at: now, unsaved: true }
		: null;
	return { state: cleaned.state, dropped: cleaned.dropped, hit: false, unsaved: cached != null };
}

function remember(state, now) {
	let stamp = fileStamp('regions');
	cached = stamp ? { key: stamp + ':' + historyDays() + ':' + storeGeneration() + ':' + clockTrust() + ':' + int(now / HOUR) + ':' + int(now / DAY),
		state: state, dropped: false, at: now } : null;
}

function mergeBuckets(out, src) {
	for (let name in [ 'hourly', 'daily' ]) {
		let buckets = src[name];
		if (type(buckets) != 'object' || !buckets) continue;
		for (let k, b in buckets) {
			if (type(b) != 'object' || !b) continue;
			let ob = out[name][k];
			if (!ob) { ob = {}; out[name][k] = ob; }
			for (let code, r in b) {
				if (type(r) != 'object' || !r) continue;
				let o = ob[code];
				if (!o) {
					o = { direct: 0, vpn: 0, unknown: 0, connections: 0, devices: {} };
					ob[code] = o;
				}
				o.direct = addNum(o.direct, r.direct);
				o.vpn = addNum(o.vpn, r.vpn);
				o.unknown = addNum(o.unknown, r.unknown);
				o.connections = addNum(o.connections, r.connections);
				for (let field in [ 'providers', 'apps' ]) {
					if (type(r[field]) != 'object' || !r[field]) continue;
					o[field] ??= {};
					for (let label, val in r[field]) {
						if (exists(o[field], label)) o[field][label] = addNum(o[field][label], val);
						else if (length(keys(o[field])) < MAX_PROVIDERS) o[field][label] = num(val);
						else out.trimmed = true;
					}
				}
				let devs = r.devices;
				if (type(devs) != 'object' || !devs) continue;
				for (let ip, d in devs) {
					if (type(d) != 'object' || !d) continue;
					let od = o.devices[ip];
					if (!od) {
						if (length(keys(o.devices)) >= MAX_DEVICES) {
							out.trimmed = true;
							continue;
						}
						od = { direct: 0, vpn: 0, unknown: 0, connections: 0 };
						o.devices[ip] = od;
					}
					od.direct = addNum(od.direct, d.direct);
					od.vpn = addNum(od.vpn, d.vpn);
					od.unknown = addNum(od.unknown, d.unknown);
					od.connections = addNum(od.connections, d.connections);
				}
			}
		}
	}
}

// Merge saved history with disjoint live RAM samples for an approved drive
// that returned after restore failed.
export function merge(saved, live) {
	if (type(saved) != 'object') return null;
	if (dirty) live = loadState() ?? live;
	let now = int(time());
	let a = cleanState(saved, now).state;
	let b = cleanState(live, now).state;
	let out = { v: 1, since: 0, hourly: {}, daily: {}, trimmed: a.trimmed || b.trimmed };
	let since = 0;
	for (let s in [ a.since, b.since ]) {
		if (type(s) == 'int' && s > 0 && (!since || s < since)) since = s;
	}
	out.since = since;
	mergeBuckets(out, a);
	mergeBuckets(out, b);
	return cleanState(out, now).state;
};

let appBytes;

function recentApps() {
	if (trim(fs.readfile('/etc/easywrt-activity/enabled', 32) || '') != 'adguard') return {};
	let apps = {}, now = time();
	try {
		let hints = json(fs.readfile('/tmp/easywrt-activity/services.json', 524288));
		for (let key, h in hints)
			if (h.until > now && type(h.app) == 'string') apps[key] = h.app;
	} catch (e) {}
	return apps;
}

function appFor(apps, e) {
	let src = index(e.src, ':') >= 0 || canonV4(e.src) ? e.src : arrtoip(iptoarr(e.src));
	let dst = index(e.dst, ':') >= 0 || canonV4(e.dst) ? e.dst : arrtoip(iptoarr(e.dst));
	return apps[src + '|' + dst];
}

function addBucket(state, name, start, code, device, cat, bytes, connection, provider, app) {
	let buckets = state[name];
	if (type(buckets) != 'object' || !buckets) {
		buckets = {};
		state[name] = buckets;
	}
	let key = '' + start;
	let b = buckets[key];
	if (type(b) != 'object' || !b) {
		b = {};
		buckets[key] = b;
	}
	let r = b[code];
	if (type(r) != 'object' || !r) {
		r = { direct: 0, vpn: 0, unknown: 0, connections: 0, devices: {} };
		b[code] = r;
	}
	if (bytes > 0) r[cat] = addNum(r[cat], bytes);
	if (bytes > 0) {
		for (let field, label in { providers: provider, apps: app }) {
			if (!label) continue;
			r[field] ??= {};
			if (exists(r[field], label) || length(r[field]) < MAX_PROVIDERS)
				r[field][label] = addNum(r[field][label], bytes);
		}
	}
	if (connection) r.connections = addNum(r.connections, 1);
	let devs = r.devices;
	if (type(devs) != 'object' || !devs) {
		devs = {};
		r.devices = devs;
	}
	let d = devs[device];
	if (type(d) != 'object' || !d) {
		if (length(keys(devs)) >= MAX_DEVICES) { state.trimmed = true; return; }
		d = { direct: 0, vpn: 0, unknown: 0, connections: 0 };
		devs[device] = d;
	}
	if (bytes > 0) d[cat] = addNum(d[cat], bytes);
	if (connection) d.connections = addNum(d.connections, 1);
}

function prunePrev(map, now, active) {
	for (let k, v in map) {
		if (now - v.at > PREV_TTL) delete map[k];
	}
	let ks = keys(map);
	if (length(ks) > MAX_PREV) {
		sort(ks, (a, b) => {
			let aa = exists(active, a) ? 1 : 0;
			let ab = exists(active, b) ? 1 : 0;
			if (aa != ab) return aa - ab;
			return map[a].at - map[b].at;
		});
		let drop = length(ks) - MAX_PREV;
		for (let i = 0; i < drop; i++) delete map[ks[i]];
	}
}

export function sample() {
	let now = int(time());
	let cleaned = loadCleaned(now);
	let state = cleaned.state;
	let changed = dirty || !cleaned.hit || cleaned.unsaved;

	let f = null;
	try { f = fs.open(CONNTRACK, 'r'); } catch (e) {}
	if (!f) {
		try { f = fs.open(CONNTRACK_ALT, 'r'); } catch (e) {}
	}
	if (!f) return dirty ? saveState(dirty) : false;

	let locals = localAddresses();
	let cur = {};
	let curCount = 0;
	let n = 0;
	let line;
	while (n < MAX_LINES) {
		try { line = f.read('line'); } catch (e) { line = null; }
		if (!line) break;
		n++;
		if (length(line) > 4096) continue;
		let e = parseLine(line);
		if (!e) continue;
		if (!isLanSource(e.src, locals) || !isPublicDst(e.dst, locals)) continue;
		let key = tupleKey(e);
		let old = cur[key];
		if (old) {
			if (e.bytes > old.bytes) cur[key] = e;
		}
		else if (curCount < MAX_PREV) {
			cur[key] = e;
			curCount++;
		}
		else if (state.trimmed !== true) {
			state.trimmed = true;
			changed = true;
		}
	}
	if (n == MAX_LINES && state.trimmed !== true) {
		state.trimmed = true;
		changed = true;
	}
	f.close();

	let hourStart = int(now / HOUR) * HOUR;
	let dayStart = int(now / DAY) * DAY;
	let apps = recentApps(), triedWriter = false;
	let names = curCount && geoip.providersAvailable() ? {} : null;
	let geoCache = curCount && geoAvailable() ? {} : null;
	let routes = curCount ? routeMap() : null;
	for (let key, e in cur) {
		let p = prev[key];
		let delta = 0;
		let isNew = false;
		if (!p) {
			prev[key] = { bytes: e.bytes, at: now };
			isNew = true;
		}
		else if (e.bytes < p.bytes) {
			p.bytes = e.bytes;
			p.at = now;
		}
		else {
			delta = e.bytes - p.bytes;
			p.bytes = e.bytes;
			p.at = now;
		}
		if (!isNew && delta <= 0) continue;
		changed = true;
		let code = geoCache ? geoCode(e.dst, geoCache) : 'ZZ';
		let info = classify(routes, e.rdst);
		let cat = info ? (info.route == 'VPN' ? 'vpn' : 'direct') : 'unknown';
		if (names && delta > 0 && !exists(names, e.dst))
			names[e.dst] = geoip.provider(e.dst);
		let provider = names ? names[e.dst] : null;
		let app = appFor(apps, e);
		if (app && delta > 0) {
			if (!appBytes && !triedWriter) {
				triedWriter = true;
				try { appBytes = loadfile('/usr/share/easywrt/device-apps.uc')().writer('bytes'); } catch (e) {}
			}
			if (appBytes) appBytes.add(arrtoip(iptoarr(e.src)), app, now, delta);
		}
		addBucket(state, 'hourly', hourStart, code, e.src, cat, delta, isNew, provider, app);
		addBucket(state, 'daily', dayStart, code, e.src, cat, delta, isNew, provider, app);
	}
	if (appBytes) appBytes.flush();
	prunePrev(prev, now, cur);
	compactState(state, hourStart, dayStart);
	let ok = changed ? saveState(state) : true;
	if (ok && cached && cached.state == state) cached.unsaved = false;
	remember(state, now);
	return ok;
};

const MAX_LIVE = 256;

export function liveRoutes() {
	let routes = routeMap();
	let apps = recentApps();
	if (!routes && !length(apps)) return [];
	let locals = localAddresses();
	let f = null;
	try { f = fs.open(CONNTRACK, 'r'); } catch (e) {}
	if (!f) {
		try { f = fs.open(CONNTRACK_ALT, 'r'); } catch (e) {}
	}
	if (!f) return [];
	let out = [], seen = {}, n = 0, line;
	while (n < MAX_LINES && length(out) < MAX_LIVE) {
		try { line = f.read('line'); } catch (e) { line = null; }
		if (!line) break;
		n++;
		if (length(line) > 4096) continue;
		let e = parseLine(line);
		if (!e) continue;
		if (!isLanSource(e.src, locals) || !isPublicDst(e.dst, locals)) continue;
		let info = classify(routes, e.rdst);
		let app = appFor(apps, e);
		if (!info && !app) continue;
		let key = tupleKey(e);
		if (exists(seen, key)) continue;
		seen[key] = true;
		let row = { src: e.src, dst: e.dst, sport: e.sport, dport: e.dport, protocol: e.proto };
		if (info) { row.route = info.route; row.exit = info.exit; }
		if (app) row.app = app;
		push(out, row);
	}
	f.close();
	return out;
};

const MAX_FLOWS = 1000;

function parseFlowLine(line, full) {
	let len = length(line);
	if (index(line, '\t') >= 0) return parseLine(line);
	let hs = split(substr(line, 0, 40), ' ');
	let ht = [];
	for (let t in hs) if (length(t)) push(ht, t);
	if (length(ht) < 3) return null;
	let proto = ht[2];
	if (!proto) return null;
	let p = lc(proto || '');
	if (p == 'icmp' || p == 'icmpv6' || p == 'ipv6-icmp' || p == 'gre')
		return parseLine(line);
	let src = null, dst = null, rdst = null, sport = null, dport = null, zone = null, n;
	let bytes = 0, packets = 0;
	let kp, rest, e, next;
	kp = index(line, ' src=');
	if (kp >= 0) {
		rest = substr(line, kp + 5); e = index(rest, ' ');
		src = e >= 0 ? substr(rest, 0, e) : rest;
	}
	kp = index(line, ' dst=');
	if (kp >= 0) {
		rest = substr(line, kp + 5); e = index(rest, ' ');
		dst = e >= 0 ? substr(rest, 0, e) : rest;
		let after = kp + 5 + (e >= 0 ? e : length(rest));
		let dp = index(substr(line, after), ' dst=');
		if (dp >= 0) {
			rest = substr(line, after + dp + 5); e = index(rest, ' ');
			rdst = e >= 0 ? substr(rest, 0, e) : rest;
		}
	}
	kp = index(line, ' sport=');
	if (kp >= 0) {
		rest = substr(line, kp + 7); e = index(rest, ' ');
		sport = e >= 0 ? substr(rest, 0, e) : rest;
	}
	kp = index(line, ' dport=');
	if (kp >= 0) {
		rest = substr(line, kp + 7); e = index(rest, ' ');
		dport = e >= 0 ? substr(rest, 0, e) : rest;
	}
	kp = index(line, ' bytes=');
	while (kp >= 0) {
		rest = substr(line, kp + 7); e = index(rest, ' ');
		n = +(e >= 0 ? substr(rest, 0, e) : rest);
		if (n == n && n >= 0) bytes += n;
		if (e < 0) break;
		next = index(substr(line, kp + 7 + e), ' bytes=');
		if (next < 0) break;
		kp = kp + 7 + e + next;
	}
	if (full) {
		kp = index(line, ' packets=');
		while (kp >= 0) {
			rest = substr(line, kp + 9); e = index(rest, ' ');
			n = +(e >= 0 ? substr(rest, 0, e) : rest);
			if (n == n && n >= 0) packets += n;
			if (e < 0) break;
			next = index(substr(line, kp + 9 + e), ' packets=');
			if (next < 0) break;
			kp = kp + 9 + e + next;
		}
		let zp = index(line, ' zone=');
		if (zp >= 0) {
			rest = substr(line, zp + 6); e = index(rest, ' ');
			zone = e >= 0 ? substr(rest, 0, e) : rest;
		}
	}
	if (!src || !dst) return null;
	if (index(src, ':') >= 0 || index(dst, ':') >= 0) {
		let ia = iptoarr(src), ib = iptoarr(dst);
		if (!ia || !ib) return null;
		src = arrtoip(ia);
		dst = arrtoip(ib);
	}
	return {
		proto: proto || '', p: p, src: src, dst: dst, rdst: rdst || '',
		sport: sport || '', dport: dport || '',
		zone: zone || '', bytes: num(bytes), packets: full ? num(packets) : null
	};
}

function flowPackets(line) {
	let packets = 0, kp = index(line, ' packets='), rest, e, n, next;
	while (kp >= 0) {
		rest = substr(line, kp + 9); e = index(rest, ' ');
		n = +(e >= 0 ? substr(rest, 0, e) : rest);
		if (n == n && n >= 0) packets += n;
		if (e < 0) break;
		next = index(substr(line, kp + 9 + e), ' packets=');
		if (next < 0) break;
		kp = kp + 9 + e + next;
	}
	return num(packets);
}

function flowEndpoint(ip, port) {
	let host = ip == null ? '' : '' + ip;
	if (!host) return '';
	if (port == null) return host;
	return (index(host, ':') >= 0 ? '[' + host + ']' : host) + ':' + port;
}

function flowJoinKey(e) {
	return e.src + '|' + e.sport + '|' + e.dst + '|' + e.dport + '|' + (e.p ?? lc(e.proto || ''));
}

function flowRouteKind(s) {
	if (s == null) return 'unknown';
	let v = lc(trim('' + s));
	if (!v || v == 'unknown') return 'unknown';
	if (match(v, /(^|[^a-z])direct([^a-z]|$)/)) return 'direct';
	if (match(v, /(^|[^a-z])vpn([^a-z]|$)/)) return 'vpn';
	return 'unknown';
}

function flowScope(ip) {
	let a = iptoarr(ip);
	if (!a) return true;
	if (length(a) == 4) {
		if (a[0] == 0 || a[0] == 10 || a[0] == 127 || a[0] >= 224) return true;
		if (a[0] == 100 && a[1] >= 64 && a[1] <= 127) return true;
		if (a[0] == 169 && a[1] == 254) return true;
		if (a[0] == 172 && a[1] >= 16 && a[1] <= 31) return true;
		if (a[0] == 192 && a[1] == 168) return true;
		return false;
	}
	let v4 = mapped4(a);
	if (v4) return flowScope(arrtoip(v4));
	let lo = true;
	for (let i = 0; i < 15; i++) if (a[i] != 0) lo = false;
	if (lo && a[15] == 1) return true;
	if (a[0] == 0xfe && (a[1] & 0xc0) == 0x80) return true;
	if ((a[0] & 0xfe) == 0xfc) return true;
	if (a[0] == 0xff) return true;
	return false;
}

/* Same scope label the browser's destinationScope() gives a destination. */
function flowScopeKind(ip) {
	let s = ip == null ? '' : '' + ip;
	if (match(s, /^(ff[0-9a-f][0-9a-f]:|2(2[4-9]|3[0-9])\.)/i)) return 'multicast';
	let a = iptoarr(s);
	if (!a) return null;
	if (length(a) == 4) {
		if (a[0] == 0 || a[0] == 10 || a[0] == 127) return 'private';
		if (a[0] == 100 && a[1] >= 64 && a[1] <= 127) return 'private';
		if (a[0] == 169 && a[1] == 254) return 'private';
		if (a[0] == 172 && a[1] >= 16 && a[1] <= 31) return 'private';
		if (a[0] == 192 && a[1] == 168) return 'private';
		return null;
	}
	let v4 = mapped4(a);
	if (v4) return flowScopeKind(arrtoip(v4));
	let lo = true;
	for (let i = 0; i < 15; i++) if (a[i] != 0) lo = false;
	if (lo && a[15] == 1) return 'private';
	if (a[0] == 0xfe && (a[1] & 0xc0) == 0x80) return 'private';
	if ((a[0] & 0xfe) == 0xfc) return 'private';
	if (a[0] == 0xff) return 'multicast';
	return null;
}

function flowHay(e, join, pn, countryCode, provider, clients, countries, scopes) {
	let parts = [ e.src, e.dst, e.sport, e.dport, countryCode, provider,
		join ? join.app : null, pn, join ? join.route : null, join ? join.exit : null,
		flowEndpoint(e.dst, e.dport) ];
	let client = exists(clients, e.src) ? clients[e.src] : clients[lc(e.src)];
	push(parts, client != null && client !== '' ? client : flowEndpoint(e.src, e.sport));
	if (countryCode && exists(countries, countryCode)) push(parts, countries[countryCode]);
	let sk = flowScopeKind(e.dst);
	if (sk && exists(scopes, sk)) push(parts, scopes[sk]);
	let out = '';
	for (let p in parts) {
		if (p == null || p === '') continue;
		out = out ? out + ' ' + p : '' + p;
	}
	return lc(out);
}

function flowHeapify(heap) {
	let len = length(heap);
	for (let i = int((len - 2) / 2); i >= 0; i--) {
		let j = i;
		while (true) {
			let l = j * 2 + 1, r = l + 1, w = j;
			if (l < len && (heap[l].bytes < heap[w].bytes || (heap[l].bytes == heap[w].bytes && heap[l].index > heap[w].index))) w = l;
			if (r < len && (heap[r].bytes < heap[w].bytes || (heap[r].bytes == heap[w].bytes && heap[r].index > heap[w].index))) w = r;
			if (w == j) break;
			let t = heap[j]; heap[j] = heap[w]; heap[w] = t; j = w;
		}
	}
}

function flowHeapReplace(heap, item) {
	let len = length(heap), j = 0;
	let ib = item.bytes, ii = item.index;
	while (true) {
		let l = j * 2 + 1;
		if (l >= len) break;
		let r = l + 1, c = l;
		let lb = heap[l].bytes;
		if (r < len) {
			let rb = heap[r].bytes;
			if (rb < lb || (rb == lb && heap[r].index > heap[l].index)) c = r;
		}
		let ch = heap[c], cb = ch.bytes;
		if (ib < cb || (ib == cb && ii > ch.index)) break;
		heap[j] = ch;
		j = c;
	}
	heap[j] = item;
}
function buildFlowJoinMap(routes, apps, locals) {
	let map = {}, seen = {}, count = 0;
	let f = null;
	try { f = fs.open(CONNTRACK, 'r'); } catch (e) {}
	if (!f) {
		try { f = fs.open(CONNTRACK_ALT, 'r'); } catch (e) {}
	}
	if (!f) return map;
	let line;
	while (count < MAX_LIVE) {
		try { line = f.read('line'); } catch (e) { line = null; }
		if (!line) break;
		if (length(line) > 4096) continue;
		let e = parseFlowLine(line, true);
		if (!e) continue;
		if (!isLanSource(e.src, locals) || !isPublicDst(e.dst, locals)) continue;
		let info = classify(routes, e.rdst);
		let app = appFor(apps, e);
		if (!info && !app) continue;
		let tkey = tupleKey(e);
		if (seen[tkey]) continue;
		seen[tkey] = true;
		count++;
		let ep = e.p;
		if (ep == null) ep = lc(e.proto || '');
		let jkey = e.sport + '|' + e.dst + '|' + e.dport + '|' + ep;
		let m = map[e.src];
		if (!m) m = map[e.src] = {};
		if (exists(m, jkey)) m[jkey] = null;
		else {
			let next = {};
			if (info) { next.route = info.route; next.exit = info.exit; next.kind = flowRouteKind(info.route); }
			if (app) next.app = app;
			m[jkey] = next;
		}
	}
	f.close();
	return map;
}

export function flows(opts) {
	let o = type(opts) == 'object' && opts ? opts : {};
	let q = type(o.q) == 'string' ? lc(trim(o.q)) : '';
	let terms = q ? split(q, /\s+/) : [];
	let geo = o.geoip === true;
	let prov = o.providers === true && type(geoip.providersAvailable) == 'function' && geoip.providersAvailable();
	let filters = type(o.filters) == 'object' && o.filters ? o.filters : {};
	let fClients = type(filters.clients) == 'object' && filters.clients ? filters.clients : {};
	let fCountries = type(filters.countries) == 'object' && filters.countries ? filters.countries : {};
	let fScopes = type(filters.scopes) == 'object' && filters.scopes ? filters.scopes : {};
	let routes = routeMap();
	let apps = recentApps();
	let locals = localAddresses();
	let joinMap = buildFlowJoinMap(routes, apps, locals);
	let f = null;
	try { f = fs.open(CONNTRACK, 'r'); } catch (e) {}
	if (!f) {
		try { f = fs.open(CONNTRACK_ALT, 'r'); } catch (e) {}
	}
	let routeCounts = { all: 0, direct: 0, vpn: 0, unknown: 0 };
	let protos = { all: {}, direct: {}, vpn: {}, unknown: {} };
	if (!f) return { rows: null, total: 0, matched: 0, capped: false, routeCounts: routeCounts, protocolsByRoute: protos };
	let heap = [], heapReady = false, heapMin = -1, total = 0, matched = 0;
	let countries = {}, providers = {}, dstSeen = {}, upCache = {}, geoCount = 0;
	let line;
	while (true) {
		try { line = f.read('line'); } catch (e) { line = null; }
		if (!line) break;
		if (length(line) > 4096) continue;
		let e = parseFlowLine(line, false);
		if (!e) continue;
		total++;
		let ep = e.p;
		if (ep == null) ep = lc(e.proto || '');
		let jsrc = joinMap[e.src];
		let join = null;
		if (jsrc) {
			let jkey = e.sport + '|' + e.dst + '|' + e.dport + '|' + ep;
			if (exists(jsrc, jkey)) join = jsrc[jkey];
		}
		let dst = e.dst;
		if (length(terms) && (geo || prov)) {
			if (!dstSeen[dst]) {
				if (flowScope(dst)) dstSeen[dst] = 'scope';
				else if (geoCount < MAX_LIVE) {
					dstSeen[dst] = true;
					geoCount++;
					if (prov) {
						let pname = null;
						try { pname = geoip.provider(dst); } catch (e2) { pname = null; }
						if (pname) providers[dst] = pname;
					}
					if (geo) {
						let code = null;
						try { code = geoip.lookup(dst); } catch (e2) { code = null; }
						if (type(code) == 'string' && match(code, /^[A-Za-z]{2}$/)) countries[dst] = uc(code);
					}
				}
			}
		}
		let b = e.bytes == null ? 0 : +e.bytes;
		let pn = upCache[ep];
		if (pn == null) pn = upCache[ep] = uc(e.proto || '');
		if (length(terms)) {
			let hay = flowHay(e, join, pn, countries[dst], providers[dst], fClients, fCountries, fScopes);
			let ok = true;
			for (let t in terms) if (index(hay, t) < 0) { ok = false; break; }
			if (!ok) continue;
		}
		matched++;
		let kind = join && join.route != null ? (join.kind ?? 'unknown') : 'unknown';
		let pname = pn || 'Unknown';
		let pk = protos[kind];
		pk[pname] = (pk[pname] || 0) + 1;
		let idx = matched;
		if (!heapReady) {
			if (length(heap) < MAX_FLOWS) push(heap, { e: e, join: join, pn: pn, bytes: b, index: idx, line: line });
			else {
				flowHeapify(heap);
				heapReady = true;
				heapMin = heap[0].bytes;
				if (b > heapMin) {
					flowHeapReplace(heap, { e: e, join: join, pn: pn, bytes: b, index: idx, line: line });
					heapMin = heap[0].bytes;
				}
			}
		} else if (b > heapMin) {
			flowHeapReplace(heap, { e: e, join: join, pn: pn, bytes: b, index: idx, line: line });
			heapMin = heap[0].bytes;
		}
	}
	f.close();
	routeCounts.all = matched;
	for (let kind in [ 'direct', 'vpn', 'unknown' ]) {
		let sum = 0;
		for (let pname, c in protos[kind]) {
			sum += c;
			protos.all[pname] = (protos.all[pname] || 0) + c;
		}
		routeCounts[kind] = sum;
	}
	let capped = matched > MAX_FLOWS;
	if (capped) sort(heap, (a, b) => b.bytes - a.bytes || a.index - b.index);
	let rows = [];
	for (let it in heap) {
		let e = it.e, join = it.join, dst = e.dst;
		if (!length(terms) && (geo || prov) && !dstSeen[dst]) {
			if (flowScope(dst)) dstSeen[dst] = 'scope';
			else if (geoCount < MAX_LIVE) {
				dstSeen[dst] = true;
				geoCount++;
				if (prov) {
					let pname = null;
					try { pname = geoip.provider(dst); } catch (e2) { pname = null; }
					if (pname) providers[dst] = pname;
				}
				if (geo) {
					let code = null;
					try { code = geoip.lookup(dst); } catch (e2) { code = null; }
					if (type(code) == 'string' && match(code, /^[A-Za-z]{2}$/)) countries[dst] = uc(code);
				}
			}
		}
		let pkts = e.packets;
		if (pkts == null) pkts = flowPackets(it.line);
		let row = {
			src: e.src, dst: e.dst, sport: e.sport, dport: e.dport,
			protocol: it.pn,
			bytes: e.bytes ?? null, packets: pkts
		};
		if (join) {
			if (join.route != null) row.route = join.route;
			if (join.exit != null) row.exit = join.exit;
			if (join.app != null) row.app = join.app;
		}
		if (providers[dst] != null) row.provider = providers[dst];
		if (countries[dst] != null) row.countryCode = countries[dst];
		push(rows, row);
	}
	return {
		rows: rows, total: total, matched: matched, capped: capped,
		routeCounts: routeCounts, protocolsByRoute: protos
	};
};

function addAgg(map, code, r) {
	let a = map[code];
	if (!a) {
		a = { code: code, providers: {}, apps: {}, direct: 0, vpn: 0, unknown: 0, connections: 0, devices: {} };
		map[code] = a;
	}
	a.direct = addNum(a.direct, r.direct);
	a.vpn = addNum(a.vpn, r.vpn);
	a.unknown = addNum(a.unknown, r.unknown);
	a.connections = addNum(a.connections, r.connections);
	for (let field in ['providers', 'apps']) {
		for (let name, value in r[field] || {})
			a[field][name] = addNum(a[field][name], value);
	}
	if (type(r.devices) == 'object' && r.devices) {
		for (let ip, d in r.devices) {
			let da = a.devices[ip];
			if (!da) {
				da = { device: ip, direct: 0, vpn: 0, unknown: 0, connections: 0 };
				a.devices[ip] = da;
			}
			da.direct = addNum(da.direct, d.direct);
			da.vpn = addNum(da.vpn, d.vpn);
			da.unknown = addNum(da.unknown, d.unknown);
			da.connections = addNum(da.connections, d.connections);
		}
	}
}

function total(x) {
	return x.direct + x.vpn + x.unknown;
}

export function summary(days) {
	let now = int(time());
	let rawDays = (type(days) == 'int' || type(days) == 'double') ? +days : 1;
	if (rawDays != rawDays || rawDays <= 0) rawDays = 1;
	let req = int(rawDays);
	if (req < 1) req = 1;
	let tooMany = rawDays > DAYS || req > DAYS;
	if (req > DAYS) req = DAYS;

	let cleaned = loadCleaned(now);
	let state = cleaned.state;
	let useHourly = req <= 1;
	let buckets = useHourly ? state.hourly : state.daily;
	let bound = useHourly ? int(now / HOUR) * HOUR : int(now / DAY) * DAY;
	let start = useHourly ? bound - (HOURS - 1) * HOUR : bound - (req - 1) * DAY;

	let regs = {};
	for (let k, b in buckets) {
		let t = +k;
		if (t < start || t > bound) continue;
		for (let code, r in b) addAgg(regs, code, r);
	}

	let regions = [];
	for (let code, a in regs) {
		let devices = [];
		for (let ip, d in a.devices) push(devices, d);
		sort(devices, (x, y) => {
			let d = total(y) - total(x);
			if (d != 0) return d;
			return x.device < y.device ? -1 : (x.device > y.device ? 1 : 0);
		});
		push(regions, {
			code: a.code, direct: a.direct, vpn: a.vpn, unknown: a.unknown,
			connections: a.connections, devices: devices, providers: a.providers, apps: a.apps
		});
	}
	sort(regions, (x, y) => {
		let d = total(y) - total(x);
		if (d != 0) return d;
		return x.code < y.code ? -1 : (x.code > y.code ? 1 : 0);
	});

	return {
		regions: regions,
		since: state.since,
		truncated: tooMany || cleaned.dropped || state.trimmed === true || state.since > start,
		available: geoAvailable()
	};
};
