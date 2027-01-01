// Local state and day slicing for the opt-in EasyWRT Cloud history copy.
// The store owns no network or crypto code; cloud.uc reuses EWB1 for pieces.
'use strict';

import * as fs from 'fs';

const DIR = '/etc/easywrt-cloud';
const FILE = DIR + '/history.json';
const DAY = 86400;
const DAYS = [ 7, 30, 90 ];
const KINDS = [ 'events', 'states', 'regions' ];

function defaults() {
	return {
		v: 1, enabled: false, days: 90, epoch: 0, pending_clear: false,
		pending_settings: false, last_attempt: 0, last_ok: 0, last_error: null,
		fail_count: 0, next_attempt: 0, keep_days: null, server_days: null,
		server_enabled: null, server_used: 0, pieces: {}, last_restore: 0,
		last_size: 0, pass_salt: null, pass_check: null, boot_id: null
	};
}

export function dayKey(sec) {
	let t = gmtime(sec);
	return sprintf('%04d%02d%02d', t.year, t.mon, t.mday);
};

export function validDay(day) {
	if (type(day) != 'string' || !match(day, /^[0-9]{8}$/)) return false;
	let t = timegm({
		year: int(substr(day, 0, 4)), mon: int(substr(day, 4, 2)),
		mday: int(substr(day, 6, 2)), hour: 0, min: 0, sec: 0
	});
	return t != null && dayKey(t) == day;
};

export function exists() {
	return !!fs.lstat(FILE);
};

function clean(raw) {
	let out = defaults();
	if (type(raw) != 'object' || !raw) return out;
	if (raw.enabled === true) out.enabled = true;
	if (index(DAYS, raw.days) >= 0) out.days = raw.days;
	if (type(raw.epoch) == 'int' && raw.epoch >= 0) out.epoch = raw.epoch;
	out.pending_clear = raw.pending_clear === true;
	out.pending_settings = raw.pending_settings === true;
	for (let k in [ 'last_attempt', 'last_ok', 'last_restore', 'fail_count', 'next_attempt' ])
		if (type(raw[k]) == 'int' && raw[k] >= 0) out[k] = raw[k];
	if (type(raw.last_error) == 'string' && length(raw.last_error) <= 64) out.last_error = raw.last_error;
	for (let k in [ 'keep_days', 'server_days' ])
		if (type(raw[k]) == 'int' && raw[k] > 0) out[k] = raw[k];
	if (type(raw.server_enabled) == 'bool') out.server_enabled = raw.server_enabled;
	for (let k in [ 'server_used', 'last_size' ])
		if (type(raw[k]) == 'int' && raw[k] >= 0) out[k] = raw[k];
	if (type(raw.pass_salt) == 'string' && match(raw.pass_salt, /^[0-9a-f]{32}$/)) out.pass_salt = raw.pass_salt;
	if (type(raw.boot_id) == 'string' && match(raw.boot_id, /^[0-9a-f-]{36}$/)) out.boot_id = raw.boot_id;
	if (type(raw.pass_check) == 'string' && match(raw.pass_check, /^[0-9a-f]{64}$/)) out.pass_check = raw.pass_check;
	if (type(raw.pieces) == 'object' && raw.pieces && type(raw.pieces) != 'array') {
		for (let k, p in raw.pieces) {
			if (type(p) != 'object' || !p) continue;
			if (type(p.sha256) != 'string' || !match(p.sha256, /^[0-9a-f]{64}$/)) continue;
			if (index(KINDS, p.kind) < 0 || !validDay(p.day)) continue;
			if (type(p.size) != 'int' || p.size < 0) continue;
			out.pieces[k] = {
				sha256: p.sha256,
				plain: type(p.plain) == 'string' && match(p.plain, /^[0-9a-f]{64}$/) ? p.plain : null,
				size: p.size, kind: p.kind, day: p.day,
				count: type(p.count) == 'int' && p.count >= 0 ? p.count : null
			};
		}
	}
	return out;
};

export function load() {
	let st = fs.lstat(FILE);
	if (!st) return defaults();
	if (st.type != 'file' || st.uid != 0 || st.mode != 0o600) return defaults();
	let s = null;
	try { s = fs.readfile(FILE, 262145); } catch (e) {}
	if (type(s) != 'string' || length(s) > 262144) return defaults();
	let raw = null;
	try { raw = json(s); } catch (e) {}
	return clean(raw);
};

export function save(st) {
	let stDir = fs.lstat(DIR);
	if (!stDir && (!fs.mkdir(DIR, 0o700) || !fs.lstat(DIR))) return false;
	// A job can save up to a minute after it loaded its state. A clear made
	// meanwhile must stay pending.
	let disk = load();
	if (disk.pending_clear && disk.epoch >= st.epoch && !st.pending_clear) {
		st.epoch = disk.epoch;
		st.pending_clear = true;
		st.pieces = {};
	}
	if (disk.pending_settings && !st.pending_settings && disk.days != st.days) {
		st.days = disk.days;
		st.pending_settings = true;
	}
	let data = sprintf('%J', clean(st));
	let tmp = FILE + '.new';
	fs.unlink(tmp);
	let f = fs.open(tmp, 'w', 0o600);
	if (!f) return false;
	let ok = f.write(data) == length(data);
	if (ok) { try { f.flush(); } catch (e) {} }
	f.close();
	if (ok && fs.rename(tmp, FILE)) return true;
	fs.unlink(tmp);
	return false;
};

export function dayStart(day) {
	if (!validDay(day)) return null;
	return timegm({
		year: int(substr(day, 0, 4)), mon: int(substr(day, 4, 2)),
		mday: int(substr(day, 6, 2)), hour: 0, min: 0, sec: 0
	});
};

// Bump the epoch in flash before local data is removed. The pending flag
// survives a power cut until the server accepts the clear.
export function clearEpoch() {
	if (!exists()) return true;
	let st = load();
	st.epoch++;
	st.pending_clear = true;
	st.pieces = {};
	return save(st);
};

export function retentionChanged(days) {
	if (index(DAYS, days) < 0) return true;
	let st = load();
	if (st.days == days) return true;
	st.days = days;
	st.pending_settings = true;
	return save(st);
};

function copyObj(v) {
	return type(v) == 'object' && v ? json(sprintf('%J', v)) : null;
}

function applyState(key, delta) {
	if (!key.clients) key.clients = {};
	if (!key.aps) key.aps = {};
	for (let mac, c in (delta?.c || {})) {
		if (c == null) delete key.clients[mac];
		else key.clients[mac] = copyObj(c);
	}
	for (let id, a in (delta?.a || {})) {
		if (a == null) delete key.aps[id];
		else key.aps[id] = copyObj(a);
	}
}

function within(day, keepDays, now) {
	let start = dayStart(day);
	if (start == null) return false;
	let today = int(now / DAY) * DAY;
	let keep = type(keepDays) == 'int' && keepDays >= 1 && keepDays <= 90 ? keepDays : 90;
	return start >= today - (keep - 1) * DAY && start <= today + 2 * DAY;
}

function eventsPieces(raw, keepDays, now) {
	let byDay = {};
	for (let ev in (type(raw) == 'array' ? raw : [])) {
		if (type(ev) != 'object' || type(ev.time) != 'int' || ev.time <= 0) continue;
		let d = dayKey(ev.time);
		if (!byDay[d]) byDay[d] = [];
		push(byDay[d], ev);
	}
	let out = [];
	for (let d, events in byDay) {
		if (!within(d, keepDays, now)) continue;
		push(out, { kind: 'events', day: d, data: { v: 1, kind: 'events', day: d, events } });
	}
	return out;
}

function statesPieces(raw, keepDays, now) {
	if (type(raw) != 'object' || !raw) return [];
	let first = type(raw.first) == 'int' && raw.first > 0 ? raw.first : null;
	let deltas = [];
	for (let delta in (type(raw.d) == 'array' ? raw.d : [])) {
		if (type(delta) != 'object' || type(delta.t) != 'int' || delta.t <= 0) continue;
		push(deltas, delta);
	}
	sort(deltas, (a, b) => a.t - b.t);
	let days = {};
	if (first) days[dayKey(first)] = true;
	for (let delta in deltas) days[dayKey(delta.t)] = true;
	let names = keys(days);
	sort(names, (a, b) => a < b ? -1 : a > b ? 1 : 0);
	let snap = copyObj(raw.key) || { clients: {}, aps: {} };
	let out = [], idx = 0;
	for (let d in names) {
		let start = dayStart(d), end = start + DAY;
		if (start == null) continue;
		while (idx < length(deltas) && deltas[idx].t < start) {
			applyState(snap, deltas[idx]);
			idx++;
		}
		let dayDeltas = [];
		while (idx < length(deltas) && deltas[idx].t < end) {
			push(dayDeltas, deltas[idx]);
			idx++;
		}
		if (within(d, keepDays, now)) {
			let begin = first && d == dayKey(first) ? first : start;
			let last = length(dayDeltas) ? dayDeltas[length(dayDeltas) - 1].t : begin;
			push(out, {
				kind: 'states', day: d,
				data: { v: 1, kind: 'states', day: d, first: begin, last, key: copyObj(snap), d: dayDeltas }
			});
		}
		for (let delta in dayDeltas) applyState(snap, delta);
	}
	return out;
}

function regionsPieces(raw, keepDays, now) {
	if (type(raw) != 'object' || !raw) return [];
	let hourly = type(raw.hourly) == 'object' && raw.hourly ? raw.hourly : {};
	let daily = type(raw.daily) == 'object' && raw.daily ? raw.daily : {};
	let days = {};
	for (let map in [ daily, hourly ]) {
		for (let k, b in map) {
			let t = +k;
			if (t == t && t >= 0 && t == int(t)) days[dayKey(int(t))] = true;
		}
	}
	let names = keys(days);
	sort(names, (a, b) => a < b ? -1 : a > b ? 1 : 0);
	let out = [];
	for (let d in names) {
		if (!within(d, keepDays, now)) continue;
		let start = dayStart(d), end = start + DAY;
		if (start == null) continue;
		let h = {}, dd = {};
		for (let k, b in hourly) {
			let t = +k;
			if (t >= start && t < end) h['' + int(t)] = b;
		}
		for (let k, b in daily) {
			let t = +k;
			if (t == start) dd['' + int(t)] = b;
		}
		if (!length(keys(h)) && !length(keys(dd))) continue;
		push(out, {
			kind: 'regions', day: d,
			data: {
				v: 1, kind: 'regions', day: d, since: type(raw.since) == 'int' ? raw.since : start,
				hourly: h, daily: dd, trimmed: raw.trimmed === true
			}
		});
	}
	return out;
}

export function pieces(kind, raw, keepDays, now) {
	if (kind == 'events') return eventsPieces(raw, keepDays, now);
	if (kind == 'states') return statesPieces(raw, keepDays, now);
	if (kind == 'regions') return regionsPieces(raw, keepDays, now);
	return [];
};
