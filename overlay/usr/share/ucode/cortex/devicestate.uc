// cortex.devicestate: compact change-only history of clients and paired APs.
// Recording follows the existing events.enabled marker. History lives in the
// analyticsstore 'states' key (1 MiB on router flash, 16 MiB on approved USB).
'use strict';

import * as fs from 'fs';
import * as store from 'cortex.analyticsstore';

const MARKER = '/etc/easywrt-analytics/events.enabled';
const RAM_DIR = '/tmp/easywrt-analytics';
const STATES = RAM_DIR + '/states.json';
const CLIENTID = '/tmp/cortex-clientid/clients.json';
const APS_BASE = '/etc/easywrt-aps';
const APS_CACHE = '/tmp/easywrt-aps';
const SYS_NET = '/sys/class/net';
const MAX_ITEMS = 500;
const RECENT = 300;

function on() {
	try { return fs.lstat(MARKER)?.type == 'file'; } catch (e) { return false; }
}

function statSig(path, dir) {
	try {
		let st = fs.lstat(path);
		if (!st) return 'x';
		if (dir) return sprintf('%s:%d:%d:%d', st.type, st.inode, st.mode, st.uid);
		return sprintf('%s:%d:%d:%d:%d:%d:%d:%d', st.type, st.inode, st.size,
			st.mtime, st.ctime, st.mode, st.uid, st.nlink);
	} catch (e) { return null; }
}

function clean(v, max) {
	if (type(v) != 'string') return '';
	v = trim(replace(v, /[[:cntrl:]]/g, ' '));
	return length(v) > max ? substr(v, 0, max) : v;
}

function normMac(v) {
	if (type(v) != 'string') return null;
	v = lc(trim(v));
	return match(v, /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/) ? v : null;
}

function ipv4(v) {
	if (type(v) != 'string' || !match(v, /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/)) return null;
	let a = split(v, '.');
	for (let n in a) if (+n > 255) return null;
	return v;
}

function normBand(v) {
	if (type(v) != 'string') return null;
	v = lc(trim(v));
	if (v == '2g' || v == '2.4' || v == '2.4g' || v == '2.4ghz') return '2.4';
	if (v == '5g' || v == '5' || v == '5ghz') return '5';
	if (v == '6g' || v == '6' || v == '6ghz') return '6';
	if (v == 'wired') return 'wired';
	return null;
}

function channelBand(ch) {
	let n = +ch;
	if (n != n || n <= 0) return null;
	if (n <= 14) return '2.4';
	if (n >= 32 && n <= 177) return '5';
	return null;
}

function intVal(v) {
	let n = +v;
	return (n == n && n > -2147483648 && n <= 2147483647) ? int(n) : null;
}

function readJson(path, max) {
	try {
		let raw = fs.readfile(path, max || 262144);
		if (!raw) return null;
		let v = json(raw);
		return type(v) == 'object' && v ? v : null;
	} catch (e) { return null; }
}

function hasAny(obj) {
	for (let k, v in obj || {}) return true;
	return false;
}

function copyUplink(u) {
	if (type(u) != 'object' || !u) return null;
	let out = { id: u.id ?? null, name: u.name ?? null, kind: u.kind ?? null };
	if (u.port != null) out.port = u.port;
	return out;
}

function copyClient(c) {
	return {
		name: c.name ?? null,
		online: !!c.online,
		ip: c.ip ?? null,
		uplink: copyUplink(c.uplink),
		band: c.band ?? null,
		ssid: c.ssid ?? null,
		signal: type(c.signal) == 'int' ? c.signal : null,
		since: type(c.since) == 'int' ? c.since : 0
	};
}

function cleanState(c) {
	let x = copyClient(c);
	x.since = type(c.since) == 'int' ? c.since : 0;
	return x;
}

function copyState(key) {
	let clients = {}, aps = {};
	for (let mac, c in key.clients || {}) clients[mac] = copyClient(c);
	for (let id, a in key.aps || {})
		if (a != null) aps[id] = { name: a.name ?? id, online: !!a.online };
	return { clients, aps };
}

function applyDelta(state, d) {
	for (let mac, c in d.c || {}) state.clients[mac] = copyClient(c);
	for (let id, a in d.a || {}) {
		if (a == null) delete state.aps[id];
		else state.aps[id] = { name: a.name ?? id, online: !!a.online };
	}
}

function lastState(doc) {
	let s = copyState(doc.key);
	for (let d in doc.d || []) applyDelta(s, d);
	return s;
}

function stateAt(doc, t) {
	let s = copyState(doc.key);
	for (let d in doc.d || []) {
		if (d.t <= t) applyDelta(s, d);
		else break;
	}
	return s;
}

let prevCache = null;

function docStamp() {
	let file = statSig(STATES), dir = statSig(RAM_DIR, true);
	let gen = type(store.generation) == 'function' ? store.generation() : 0;
	return file != null && dir != null ? dir + '|' + file + '|' + gen : null;
}

function readDoc() {
	try {
		let d = store.read('states');
		if (type(d) == 'object' && d && d.v == 1 &&
		    type(d.key) == 'object' && d.key &&
		    type(d.key.clients) == 'object' && type(d.key.aps) == 'object' &&
		    type(d.d) == 'array') return d;
	} catch (e) {}
	return null;
}

function ubusCall(obj, method, args) {
	let bus = null;
	try {
		let mod = require('ubus');
		if (!mod || type(mod.connect) != 'function') return null;
		bus = mod.connect();
		if (!bus || type(bus.call) != 'function') return null;
		let reply = bus.call(obj, method, args || {});
		if (type(bus.disconnect) == 'function') bus.disconnect();
		return type(reply) == 'object' ? reply : null;
	} catch (e) {
		try { if (bus && type(bus.disconnect) == 'function') bus.disconnect(); } catch (e2) {}
		return null;
	}
}

function ifaceMap() {
	let out = {};
	let st = ubusCall('network.wireless', 'status', {});
	if (!st) return out;
	for (let radio, r in st) {
		if (type(r) != 'object' || !r) continue;
		let rband = normBand(r.config?.band);
		for (let i in r.interfaces || []) {
			let ifn = i?.ifname || i?.config?.ifname;
			if (type(ifn) != 'string' || !ifn) continue;
			out[ifn] = {
				ssid: clean(i?.config?.ssid || '', 32) || null,
				band: normBand(i?.config?.band) || rband
			};
		}
	}
	return out;
}

function localWifi() {
	let clients = {};
	let map = ifaceMap();
	for (let ifn, info in map) {
		let r = ubusCall('iwinfo', 'assoclist', { device: ifn });
		let list = r && type(r.results) == 'array' ? r.results : [];
		for (let sta in list) {
			let mac = normMac(sta?.mac);
			if (!mac) continue;
			clients[mac] = {
				online: true,
				uplink: { id: 'router', name: 'Router', kind: 'router' },
				band: info.band,
				ssid: info.ssid,
				signal: intVal(sta?.signal)
			};
		}
	}
	return clients;
}

function clientidClients() {
	let out = {};
	let doc = readJson(CLIENTID, 524288);
	if (!doc || type(doc.clients) != 'object') return out;
	for (let key, c in doc.clients) {
		let mac = normMac(key);
		if (!mac || type(c) != 'object' || !c) continue;
		let name = clean(c.name || c.alias || c.hostname || '', 80);
		out[mac] = {
			name: name || mac,
			ip: ipv4(c.ipaddr || c.ip),
			last_seen: intVal(c.last_seen ?? c.seen) || 0
		};
	}
	return out;
}

function readAps(now) {
	let aps = {}, enrolled = {}, clients = {};
	let dirs = null, ok = false;
	try {
		dirs = fs.lsdir(APS_BASE);
		if (type(dirs) == 'array') {
			ok = true;
		} else {
			let err = fs.error();
			if (!fs.lstat(APS_BASE) && err == 'No such file or directory') {
				dirs = [];
				ok = true;
			}
		}
	} catch (e) { dirs = null; ok = false; }
	for (let id in (dirs || [])) {
		if (!match(id, /^[0-9a-f]{12}$/)) continue;
		enrolled[id] = true;
		let name = '';
		try { name = clean(trim(fs.readfile(APS_BASE + '/' + id + '/name', 256) || ''), 80); } catch (e) {}
		if (!name) name = id;
		let cache = readJson(APS_CACHE + '/' + id + '.json', 262144);
		// Not polled yet, after pairing or a restart: that is not an outage.
		if (!cache) continue;
		let online = false;
		if (type(cache.ts) == 'int' && cache.ts <= now + 5 && now - cache.ts < 90)
			online = cache.online === true;
		aps[id] = { name, online };
		if (!online || type(cache.clients) != 'array') continue;
		for (let sta in cache.clients) {
			let mac = normMac(sta?.mac);
			if (!mac) continue;
			let band = normBand(sta?.band) || channelBand(sta?.channel);
			clients[mac] = {
				name: clean(sta?.name || '', 80) || mac,
				online: true,
				uplink: { id, name, kind: 'ap' },
				band,
				ssid: clean(sta?.ssid || '', 32) || null,
				signal: intVal(sta?.signal)
			};
		}
	}
	return { aps, enrolled, apsOk: ok, clients };
}

function wiredPorts() {
	let ports = {};
	let nets = [];
	try { nets = fs.lsdir(SYS_NET) || []; } catch (e) { return ports; }
	for (let br in nets) {
		let brif = SYS_NET + '/' + br + '/brif';
		let members = null;
		try { members = fs.lsdir(brif); } catch (e) {}
		if (!members) continue;
		let byNo = {};
		for (let p in members) {
			let raw = '';
			try { raw = trim(fs.readfile(brif + '/' + p + '/port_no', 32) || ''); } catch (e) {}
			if (!match(raw, /^[0-9a-fA-F]+$/)) continue;
			let n = +('0x' + raw);
			if (n == n) byNo[n] = p;
		}
		let raw = '';
		try { raw = fs.readfile(SYS_NET + '/' + br + '/brforward', 65536) || ''; } catch (e) {}
		if (type(raw) != 'string' || !length(raw)) continue;
		for (let o = 0; o + 16 <= length(raw); o += 16) {
			if (ord(raw, o + 7)) continue;
			let mac = sprintf('%02x:%02x:%02x:%02x:%02x:%02x',
				ord(raw, o), ord(raw, o + 1), ord(raw, o + 2),
				ord(raw, o + 3), ord(raw, o + 4), ord(raw, o + 5));
			let no = ord(raw, o + 6) | (ord(raw, o + 12) << 8);
			if (byNo[no]) ports[mac] = byNo[no];
		}
	}
	return ports;
}

function pickName(primary, secondary, mac) {
	let a = clean(primary || '', 80), b = clean(secondary || '', 80);
	if (a && a != mac) return a;
	if (b && b != mac) return b;
	return a || b || mac;
}

function collect(now) {
	let ids = clientidClients();
	let inv = readAps(now);
	let local = localWifi();
	let wports = wiredPorts();
	let out = {};

	function base(mac) {
		let id = ids[mac];
		return {
			name: pickName(id?.name, '', mac),
			online: false,
			ip: id?.ip || null,
			uplink: null,
			band: null,
			ssid: null,
			signal: null
		};
	}

	for (let mac, id in ids) out[mac] = base(mac);

	for (let mac, lw in local) {
		let c = out[mac] || base(mac);
		c.online = true;
		c.uplink = copyUplink(lw.uplink);
		c.band = lw.band;
		c.ssid = lw.ssid;
		c.signal = lw.signal;
		if (!c.ip) c.ip = ids[mac]?.ip || null;
		out[mac] = c;
	}

	for (let mac, ap in inv.clients) {
		let c = out[mac] || base(mac);
		if (!local[mac]) {
			c.online = true;
			c.uplink = copyUplink(ap.uplink);
			c.band = ap.band;
			c.ssid = ap.ssid;
			c.signal = ap.signal;
		}
		c.name = pickName(ids[mac]?.name, ap.name, mac);
		if (!c.ip) c.ip = ids[mac]?.ip || null;
		out[mac] = c;
	}

	for (let mac, port in wports) {
		if (out[mac]?.online) continue;
		let c = out[mac] || base(mac);
		c.online = true;
		c.band = 'wired';
		let up = { id: 'wired', name: port || 'Wired', kind: 'wired' };
		if (port) up.port = port;
		c.uplink = up;
		if (!c.ip) c.ip = ids[mac]?.ip || null;
		out[mac] = c;
	}

	for (let mac, c in out) {
		if (c.online) continue;
		let id = ids[mac];
		if (id && id.last_seen > 0 && now - id.last_seen <= RECENT) {
			c.online = true;
			c.band = 'wired';
			c.uplink = { id: 'wired', name: 'Wired', kind: 'wired' };
		}
	}

	return { clients: out, aps: inv.aps, enrolled: inv.enrolled, apsOk: inv.apsOk };
}

function uplinkKey(u) {
	if (!u) return '';
	return (u.kind || '') + '|' + (u.id || '') + '|' + (u.port || '');
}

function sameClient(p, c) {
	let a = sprintf('%J', [ p.name, !!p.online, p.ip, p.band, p.ssid,
		p.uplink ? [p.uplink.id, p.uplink.name, p.uplink.kind, p.uplink.port] : null ]);
	let b = sprintf('%J', [ c.name, !!c.online, c.ip, c.band, c.ssid,
		c.uplink ? [c.uplink.id, c.uplink.name, c.uplink.kind, c.uplink.port] : null ]);
	return a == b;
}

function changeItem(mac, c, t, kind, from, to, session) {
	return {
		time: t, mac, name: c.name, kind, from, to,
		uplink: copyUplink(c.uplink), band: c.band, ssid: c.ssid,
		signal: c.signal, ip: c.ip,
		session: type(session) == 'int' ? session : null
	};
}

function diff(mac, p, c, t) {
	let out = [];
	if (!p) {
		if (c.online) push(out, changeItem(mac, c, t, 'online', false, true, null));
		return out;
	}
	if (!!p.online != !!c.online) {
		if (c.online) push(out, changeItem(mac, c, t, 'online', false, true, null));
		else {
			let session = type(p.since) == 'int' ? t - p.since : null;
			if (session != null && session < 0) session = 0;
			push(out, changeItem(mac, c, t, 'offline', true, false, session));
		}
		return out;
	}
	if (!c.online) return out;
	if (uplinkKey(p.uplink) != uplinkKey(c.uplink))
		push(out, changeItem(mac, c, t, 'roamed', copyUplink(p.uplink), copyUplink(c.uplink), null));
	if (p.band != c.band)
		push(out, changeItem(mac, c, t, 'band', p.band, c.band, null));
	if (p.ip != c.ip)
		push(out, changeItem(mac, c, t, 'ip', p.ip, c.ip, null));
	return out;
}

function historyDays() {
	let d = 90;
	try { if (type(store.retentionDays) == 'function') d = store.retentionDays(); } catch (e) {}
	return d == 7 || d == 30 || d == 90 ? d : 90;
}

function retentionCutoff(now) {
	let days = historyDays();
	if (days >= 90) return 0;
	let trusted = true;
	try { if (type(store.clockOk) == 'function') trusted = store.clockOk() === true; } catch (e) { trusted = false; }
	return trusted ? now - days * 86400 : 0;
}

function limitAge(doc, now) {
	let cutoff = retentionCutoff(now);
	if (!cutoff) return { doc, changed: false };
	let first = type(doc.first) == 'int' ? doc.first : cutoff;
	let list = type(doc.d) == 'array' ? doc.d : [];
	let idx = 0;
	while (idx < length(list)) {
		let item = list[idx];
		let t = type(item) == 'object' && item ?
			(type(item.t) == 'int' ? item.t : (type(item.t) == 'double' ? int(item.t) : 0)) : 0;
		if (t >= cutoff) break;
		applyDelta(doc.key, item);
		idx++;
	}
	let changed = idx > 0 || first < cutoff;
	if (!changed) return { doc, changed: false };
	doc.d = slice(list, idx);
	doc.first = cutoff;
	if (type(doc.last) != 'int' || doc.last < cutoff) doc.last = cutoff;
	return { doc, changed: true };
}

// Drop the oldest deltas and fold them into the keyframe until it fits.
export function prune(doc, limit) {
	limit = int(limit);
	while (true) {
		let data = sprintf('%J', doc);
		if (length(data) <= limit) return doc;
		let n = length(doc.d || []);
		if (!n) return doc;
		let over = length(data) - limit;
		let drop = 1;
		if (over > limit / 5 && n > 8) {
			drop = int(n / 4);
			if (drop < 1) drop = 1;
		}
		for (let i = 0; i < drop && length(doc.d); i++) {
			let d = doc.d[0];
			applyDelta(doc.key, d);
			doc.first = d.t;
			shift(doc.d);
		}
		doc.last = length(doc.d) ? doc.d[length(doc.d) - 1].t : doc.first;
	}
};

export function pruneHistory() {
	let doc = readDoc();
	if (!doc) return true;
	let r = limitAge(doc, int(time()));
	if (!r.changed) return true;
	doc = prune(r.doc, store.limit('states'));
	return store.write('states', doc);
};

export function capture(now) {
	if (!on()) return false;
	if (type(now) != 'int' && type(now) != 'double') now = time();
	now = int(now);
	let snap = collect(now);
	let stamp = docStamp();
	let doc = readDoc(), aged = false;
	if (doc) {
		let r = limitAge(doc, now);
		doc = r.doc;
		aged = r.changed;
	}
	if (aged) prevCache = null;
	if (!doc) {
		prevCache = null;
		let clients = {}, aps = {};
		for (let mac, c in snap.clients) {
			let x = cleanState(c);
			x.since = now;
			clients[mac] = x;
		}
		for (let id, a in snap.aps) aps[id] = { name: a.name, online: !!a.online };
		doc = { v: 1, first: now, last: now, key: { clients, aps }, d: [] };
		doc = prune(doc, store.limit('states'));
		return store.write('states', doc);
	}
	let after = docStamp();
	let prev = null;
	if (after != null && after == stamp && prevCache && prevCache.stamp == after) prev = prevCache.prev;
	else {
		prev = lastState(doc);
		if (!aged && after != null && after == stamp) prevCache = { stamp: after, prev: prev };
	}
	for (let mac, p in prev.clients) {
		if (exists(snap.clients, mac)) continue;
		let c = copyClient(p);
		c.online = false;
		c.since = p.online ? now : (type(p.since) == 'int' ? p.since : now);
		snap.clients[mac] = c;
	}
	let dc = {}, da = {}, dirty = false;
	for (let mac, c in snap.clients) {
		let p = prev.clients[mac];
		let x = cleanState(c);
		if (!p) {
			x.since = now;
			dc[mac] = x;
			dirty = true;
			continue;
		}
		x.since = (!!p.online != !!x.online) ? now : (type(p.since) == 'int' ? p.since : now);
		if (!x.online) {
			if (x.uplink == null) x.uplink = copyUplink(p.uplink);
			if (x.band == null) x.band = p.band;
			if (x.ssid == null) x.ssid = p.ssid;
			if (x.signal == null) x.signal = p.signal;
			if (x.ip == null) x.ip = p.ip;
		}
		if (!sameClient(p, x)) {
			dc[mac] = x;
			dirty = true;
		}
	}
	for (let id, a in snap.aps) {
		let p = prev.aps[id];
		if (!p || p.name != a.name || !!p.online != !!a.online) {
			da[id] = { name: a.name, online: !!a.online };
			dirty = true;
		}
	}
	if (snap.apsOk) {
		for (let id, p in prev.aps) {
			if (!snap.enrolled[id]) {
				da[id] = null;
				dirty = true;
			}
		}
	}
	if (!dirty && !aged) return true;
	prevCache = null;
	if (dirty) {
		push(doc.d, { t: now, c: dc, a: da });
		doc.last = now;
	}
	doc = prune(doc, store.limit('states'));
	return store.write('states', doc);
};

// Join saved history with a live RAM history whose samples are disjoint.
// The live keyframe becomes a bridging delta after the saved deltas.
export function merge(saved, live) {
	let key = copyState(saved.key);
	let prev = lastState(saved);
	let savedD = type(saved.d) == 'array' ? saved.d : [];
	let base = 0;
	for (let d in savedD) {
		if (type(d) != 'object' || !d) continue;
		let t = type(d.t) == 'int' ? d.t : (type(d.t) == 'double' ? int(d.t) : 0);
		if (t > base) base = t;
	}
	for (let t in [ saved.first, saved.last ])
		if (type(t) == 'int' && t > base) base = t;
	let dlist = [];
	for (let d in savedD) push(dlist, d);
	let bridgeT = type(live.first) == 'int' ? live.first :
		(type(live.last) == 'int' ? live.last : base);
	if (bridgeT < base) bridgeT = base;
	let dc = {}, da = {};
	let liveClients = type(live.key) == 'object' && live.key &&
		type(live.key.clients) == 'object' ? live.key.clients : {};
	let liveAps = type(live.key) == 'object' && live.key &&
		type(live.key.aps) == 'object' ? live.key.aps : {};
	for (let mac, c in liveClients)
		if (type(c) == 'object' && c) dc[mac] = cleanState(c);
	for (let mac, p in prev.clients) {
		if (exists(liveClients, mac)) continue;
		let c = copyClient(p);
		c.online = false;
		c.since = p.online ? bridgeT : (type(p.since) == 'int' ? p.since : bridgeT);
		dc[mac] = c;
	}
	for (let id, a in liveAps) {
		if (a == null) da[id] = null;
		else if (type(a) == 'object') da[id] = { name: a.name ?? id, online: !!a.online };
	}
	// An access point missing here may only be unpolled; capture() removes unpaired ones.
	push(dlist, { t: bridgeT, c: dc, a: da });
	let floor = bridgeT;
	let liveD = type(live.d) == 'array' ? live.d : [];
	for (let delta in liveD) {
		if (type(delta) != 'object' || !delta) continue;
		let t = type(delta.t) == 'int' ? delta.t :
			(type(delta.t) == 'double' ? int(delta.t) : floor);
		if (t < floor) t = floor;
		else floor = t;
		push(dlist, { t: t, c: delta.c || {}, a: delta.a || {} });
	}
	let last = length(dlist) ? dlist[length(dlist) - 1].t : bridgeT;
	let first = type(saved.first) == 'int' ? saved.first : bridgeT;
	let doc = { v: 1, first: first, last: last, key: key, d: dlist };
	doc = limitAge(doc, int(time())).doc;
	return prune(doc, store.limit('states'));
};

export function state(args) {
	let req = type(args) == 'object' && args ? args.time : null;
	let t = (type(req) == 'int' || type(req) == 'double') && req > 0 ? int(req) : null;
	let now = time();
	if (!on()) return { time: t != null ? t : now, first: null, last: null, clients: [], aps: [] };
	let doc = readDoc();
	if (!doc) return { time: t != null ? t : now, first: null, last: null, clients: [], aps: [] };
	let q = t != null ? t : doc.last;
	let cutoff = retentionCutoff(now);
	let floor = max(doc.first, cutoff);
	let s = t == null ? lastState(doc) : (q < floor ? { clients: {}, aps: {} } : stateAt(doc, q));
	let clients = [];
	for (let mac, c in s.clients) {
		push(clients, {
			mac, name: c.name, online: !!c.online, ip: c.ip,
			uplink: copyUplink(c.uplink), band: c.band, ssid: c.ssid,
			signal: c.signal, since: c.since
		});
	}
	sort(clients, (a, b) => a.mac < b.mac ? -1 : a.mac > b.mac ? 1 : 0);
	let aps = [];
	for (let id, a in s.aps) push(aps, { id, name: a.name, online: !!a.online });
	sort(aps, (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	return { time: t != null ? t : doc.last, first: floor, last: doc.last, clients, aps };
};

export function changes(args) {
	let a = type(args) == 'object' && args ? args : {};
	let now = time();
	let from = (type(a.from) == 'int' || type(a.from) == 'double') ? int(a.from) : 0;
	let toArg = (type(a.to) == 'int' || type(a.to) == 'double') && a.to > 0 ? int(a.to) : 0;
	let to = toArg || now;
	let fmac = null, macKey = '';
	if (type(a.mac) == 'string' && a.mac != '') {
		fmac = normMac(a.mac);
		macKey = fmac || '!';
	}
	let fkind = type(a.kind) == 'string' && a.kind != '' ? a.kind : null;
	// Version covers every file and argument the reply depends on, so an
	// unchanged poll returns before parsing the store.
	let token = null;
	if (type(a.version) == 'string' && !a.ticks) {
		let sig = [ statSig(MARKER), statSig(RAM_DIR, true), statSig(STATES) ];
		if (sig[0] != null && sig[1] != null && sig[2] != null)
			token = sprintf('%s|%s|%s|%d|%d|%s|%s|%s', sig[0], sig[1], sig[2],
				from, toArg || (from > now ? now : 0), macKey, type(a.known) == 'string' ? a.known : '', fkind || '');
	}
	if (token != null && a.version != '' && a.version == token)
		return { same: true, version: token };
	if (!on()) {
		let empty = { first: null, last: null, items: [], recording: false };
		if (token != null) empty.version = token;
		return empty;
	}
	let doc = readDoc();
	if (!doc) {
		let empty = { first: null, last: null, items: [] };
		if (token != null) empty.version = token;
		return empty;
	}
	if (type(a.mac) == 'string' && a.mac != '' && !fmac) {
		let out = { first: doc.first, last: doc.last, items: [] };
		if (token != null) out.version = token;
		return out;
	}
	if (to < from) {
		let out = { first: doc.first, last: doc.last, items: [] };
		if (token != null) out.version = token;
		return out;
	}
	let version = null, end = doc.last;
	// A clock correction can leave earlier captures ahead of the latest one.
	if (a.ticks) for (let d in doc.d) end = max(end, d.t);
	if (a.ticks && !from && !fmac && to >= end) {
		version = `${doc.first}:${doc.last}:${end}:${length(doc.d)}`;
		if (a.known == version) return { unchanged: true };
	}
	let cur = copyState(doc.key);
	let items = [];
	// Topology has 201 tick positions. Keep one actual change per position.
	let span = max(1, min(to, end) - doc.first);
	function add(list, t) {
		if (fkind) list = filter(list, (x) => x && x.kind == fkind);
		if (!a.ticks) {
			for (let item in list) push(items, item);
		} else if (length(list)) {
			let pos = int((t - doc.first) * 200.0 / span + 0.5);
			items[max(0, pos)] ??= { time: t };
		}
	}
	for (let d in doc.d) {
		if (d.t > to && !a.ticks) break;
		for (let mac, c in d.c || {}) {
			let p = cur.clients[mac];
			let x = copyClient(c);
			if (d.t >= from && d.t <= to && (!fmac || mac == fmac))
				add(diff(mac, p, x, d.t), d.t);
			cur.clients[mac] = x;
		}
		for (let id, ap in d.a || {}) {
			if (ap == null) {
				delete cur.aps[id];
				continue;
			}
			let p = cur.aps[id], online = !!ap.online;
			let mac = join(':', map(match(id, /../g), m => m[0]));
			// A new or renamed AP is not an availability change.
			if (p && p.online != online && d.t >= from && d.t <= to && (!fmac || mac == fmac))
				add([ changeItem(mac, copyClient(ap), d.t, online ? 'ap_online' : 'ap_offline', p.online, online, null) ], d.t);
			cur.aps[id] = { name: ap.name ?? id, online };
		}
	}
	if (a.ticks) return { first: doc.first, last: doc.last, version, items: filter(items, x => x != null) };
	sort(items, (x, y) => {
		if (x.time != y.time) return y.time - x.time;
		if (x.mac != y.mac) return x.mac < y.mac ? -1 : 1;
		if (x.kind != y.kind) return x.kind < y.kind ? -1 : 1;
		return 0;
	});
	if (length(items) > MAX_ITEMS) items = slice(items, 0, MAX_ITEMS);
	let out = { first: doc.first, last: doc.last, items };
	if (token != null) out.version = token;
	return out;
};

// Add recorded context to Wi-Fi events without changing existing fields.
export function enrich(events) {
	if (type(events) != 'array' || !length(events) || !on()) return events;
	let doc = readDoc();
	if (!doc) return events;
	let idxs = [];
	for (let i = 0; i < length(events); i++) {
		let e = events[i];
		if (type(e) == 'object' && e && e.category == 'wifi' &&
		    type(e.device) == 'string' && normMac(e.device)) push(idxs, i);
	}
	if (!length(idxs)) return events;
	sort(idxs, (a, b) => (events[a].time || 0) - (events[b].time || 0));
	let cur = copyState(doc.key), di = 0, imap = null;
	for (let i in idxs) {
		let e = events[i];
		while (di < length(doc.d) && doc.d[di].t <= e.time) {
			let d = doc.d[di++];
			for (let mac, c in d.c || {}) cur.clients[mac] = c;
		}
		let c = cur.clients[normMac(e.device)];
		if (c) {
			if (c.name && e.name == null) e.name = c.name;
			if (c.ip && e.ip == null) e.ip = c.ip;
			if (c.ssid && e.ssid == null) e.ssid = c.ssid;
			if (c.band && e.band == null) e.band = c.band;
			if (e.signal == null && type(c.signal) == 'int') e.signal = c.signal;
		}
		if ((e.ssid == null || e.band == null) && type(e.detail) == 'string' && e.detail) {
			if (!imap) imap = ifaceMap();
			let m = imap[e.detail];
			if (m) {
				if (e.ssid == null && m.ssid) e.ssid = m.ssid;
				if (e.band == null && m.band) e.band = m.band;
			}
		}
	}
	return events;
};
