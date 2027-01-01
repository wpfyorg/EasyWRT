// Local state and day slicing for the opt-in EasyWRT Cloud history copy.
// The store owns no network or crypto code; cloud.uc reuses EWB1 for pieces.
'use strict';

import * as fs from 'fs';

const DIR = '/etc/easywrt-cloud';
const FILE = DIR + '/history.json';
const DAY = 86400;
const HOUR = 3600;
const DAYS = [ 7, 30, 90 ];
const KINDS = [ 'events', 'states', 'regions' ];

function defaults() {
	return {
		v: 1, enabled: false, days: 90, epoch: 0, pending_clear: false,
		pending_settings: false, last_attempt: 0, last_ok: 0, last_error: null,
		fail_count: 0, next_attempt: 0, keep_days: null, server_days: null,
		server_enabled: null, server_used: 0, pieces: {}, last_restore: 0,
		last_size: 0, pass_salt: null, pass_check: null
	};
}

function dayKey_impl(sec) {
	let t = gmtime(sec);
	return sprintf('%04d%02d%02d', t.year, t.mon, t.mday);
}

function validDay_impl(day) {
	if (type(day) != 'string' || !match(day, /^[0-9]{8}$/)) return false;
	let y = int(substr(day, 0, 4)), m = int(substr(day, 4, 2)), d = int(substr(day, 6, 2));
	if (y < 2020 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return false;
	let t = timegm({ year: y, mon: m, mday: d, hour: 0, min: 0, sec: 0 });
	if (t == null) return false;
	return dayKey_impl(t) == day;
}

function exists_impl() {
	return !!fs.lstat(FILE);
}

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
	if (type(raw.keep_days) == 'int' && raw.keep_days > 0) out.keep_days = raw.keep_days;
	if (type(raw.server_days) == 'int' && raw.server_days > 0) out.server_days = raw.server_days;
	if (type(raw.server_enabled) == 'bool') out.server_enabled = raw.server_enabled;
	if (type(raw.server_used) == 'int' && raw.server_used >= 0) out.server_used = raw.server_used;
	if (type(raw.last_size) == 'int' && raw.last_size >= 0) out.last_size = raw.last_size;
	if (type(raw.pass_salt) == 'string' && match(raw.pass_salt, /^[0-9a-f]{32}$/)) out.pass_salt = raw.pass_salt;
	if (type(raw.pass_check) == 'string' && match(raw.pass_check, /^[0-9a-f]{64}$/)) out.pass_check = raw.pass_check;
	if (type(raw.pieces) == 'object' && raw.pieces && type(raw.pieces) != 'array') {
		for (let k, p in raw.pieces) {
			if (type(p) != 'object' || !p) continue;
			if (type(p.sha256) != 'string' || !match(p.sha256, /^[0-9a-f]{64}$/)) continue;
			if (index(KINDS, p.kind) < 0 || !validDay_impl(p.day)) continue;
			if (type(p.size) != 'int' || p.size < 0) continue;
			out.pieces[k] = { sha256: p.sha256, plain: type(p.plain) == 'string' && match(p.plain, /^[0-9a-f]{64}$/) ? p.plain : null, size: p.size, kind: p.kind, day: p.day };
		}
	}
	return out;
}

function load_impl() {
	let st = fs.lstat(FILE);
	if (!st) return defaults();
	if (st.type != 'file' || st.uid != 0 || st.mode != 0o600) return defaults();
	let s = null;
	try { s = fs.readfile(FILE, 262145); } catch (e) { s = null; }
	if (type(s) != 'string' || length(s) > 262144) return defaults();
	let raw = null;
	try { raw = json(s); } catch (e) { raw = null; }
	return clean(raw);
}

function privateDir() {
	let st = fs.lstat(DIR);
	if (!st) {
		if (!fs.mkdir(DIR, 0o700)) return false;
		st = fs.lstat(DIR);
	}
	return !!st && st.type == 'directory' && st.uid == 0 && st.mode == 0o700;
}

function save_impl(st) {
	if (!privateDir()) return false;
	let guard = fs.open(DIR + '/history.lock', 'a', 0o600);
	if (!guard) return false;
	if (!guard.lock('x')) { guard.close(); return false; }
	let cleanSt = clean(st);
	// A clear or retention change may land while a sync job holds an older copy.
	if (exists_impl()) {
		let disk = load_impl();
		if (disk.epoch > cleanSt.epoch) {
			cleanSt.epoch = disk.epoch;
			cleanSt.pending_clear = disk.pending_clear;
			cleanSt.pieces = disk.pieces;
			cleanSt.server_used = disk.server_used;
		}
		if (disk.days != cleanSt.days && disk.pending_settings && !cleanSt.pending_settings) {
			cleanSt.days = disk.days;
			cleanSt.pending_settings = true;
		}
	}
	let data = sprintf('%J', cleanSt);
	let tmp = FILE + '.new';
	let ok = false;
	try { fs.unlink(tmp); } catch (e) {}
	let f = fs.open(tmp, 'w', 0o600);
	if (f) {
		ok = f.write(data) == length(data);
		if (ok) { try { f.flush(); } catch (e) {} }
		f.close();
		if (ok && fs.rename(tmp, FILE)) { guard.close(); return true; }
		try { fs.unlink(tmp); } catch (e) {}
	}
	guard.close();
	return false;
}

function dayStart_impl(day) {
	if (!validDay_impl(day)) return null;
	return timegm({
		year: int(substr(day, 0, 4)), mon: int(substr(day, 4, 2)),
		mday: int(substr(day, 6, 2)), hour: 0, min: 0, sec: 0
	});
}

// Clear history bumps the epoch in flash before local data is removed. The
// pending flag survives a power cut until the server accepts the clear.
function clearEpoch_impl() {
	if (!exists_impl()) return true;
	let st = load_impl();
	st.epoch = st.epoch + 1;
	st.pending_clear = true;
	st.pieces = {};
	return save_impl(st);
}

// Keep the cloud retention in step when the local history limit changes.
function retentionChanged_impl(days) {
	if (index(DAYS, days) < 0) return true;
	let st = load_impl();
	if (st.days == days) return true;
	st.days = days;
	st.pending_settings = true;
	return save_impl(st);
}

function copyObj(v) {
	return type(v) == 'object' && v ? json(sprintf('%J', v)) : null;
}

function stateApply(key, delta) {
	if (type(key) != 'object' || !key) key = { clients: {}, aps: {} };
	if (!key.clients) key.clients = {};
	if (!key.aps) key.aps = {};
	if (type(delta?.c) == 'object' && delta.c) {
		for (let mac, c in delta.c) {
			if (c == null) delete key.clients[mac];
			else key.clients[mac] = copyObj(c);
		}
	}
	if (type(delta?.a) == 'object' && delta.a) {
		for (let id, a in delta.a) {
			if (a == null) delete key.aps[id];
			else key.aps[id] = copyObj(a);
		}
	}
	return key;
}

function within(day, keepDays, now) {
	let start = dayStart_impl(day);
	if (start == null) return false;
	let today = int(now / DAY) * DAY;
	let keep = type(keepDays) == 'int' && keepDays >= 1 && keepDays <= 90 ? keepDays : 90;
	return start >= today - (keep - 1) * DAY && start <= today + 2 * DAY;
}

function eventsPieces(raw, keepDays, now) {
	let list = type(raw) == 'array' ? raw : [];
	let byDay = {};
	for (let ev in list) {
		if (type(ev) != 'object' || type(ev.time) != 'int' || ev.time <= 0) continue;
		let d = dayKey_impl(ev.time);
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
	let doc = raw;
	let key = copyObj(doc.key) || { clients: {}, aps: {} };
	let deltas = type(doc.d) == 'array' ? doc.d : [];
	let first = type(doc.first) == 'int' && doc.first > 0 ? doc.first : null;
	let days = {};
	if (first) days[dayKey_impl(first)] = true;
	for (let delta in deltas) {
		if (type(delta) != 'object' || type(delta.t) != 'int' || delta.t <= 0) continue;
		let d = dayKey_impl(delta.t);
		if (!days[d]) days[d] = true;
	}
	let names = keys(days);
	sort(names, (a, b) => a < b ? -1 : a > b ? 1 : 0);
	let out = [];
	for (let d in names) {
		let start = dayStart_impl(d), end = start + DAY;
		if (start == null) continue;
		let dayDeltas = [];
		let before = [];
		for (let delta in deltas) {
			if (type(delta) != 'object' || type(delta.t) != 'int') continue;
			if (delta.t < start) push(before, delta);
			else if (delta.t >= start && delta.t < end) push(dayDeltas, delta);
		}
		// Apply earlier deltas to the snapshot carried by this day.
		let snap = copyObj(doc.key) || { clients: {}, aps: {} };
		for (let delta in before) stateApply(snap, delta);
		if (!within(d, keepDays, now)) continue;
		let begin = first && d == dayKey_impl(first) ? first : start;
		let last = length(dayDeltas) ? dayDeltas[length(dayDeltas) - 1].t : begin;
		push(out, {
			kind: 'states', day: d,
			data: { v: 1, kind: 'states', day: d, first: begin, last, key: snap, d: dayDeltas }
		});
	}
	return out;
}

function regionsPieces(raw, keepDays, now) {
	if (type(raw) != 'object' || !raw) return [];
	let hourly = type(raw.hourly) == 'object' && raw.hourly ? raw.hourly : {};
	let daily = type(raw.daily) == 'object' && raw.daily ? raw.daily : {};
	let days = {};
	for (let k, b in daily) {
		let t = +k;
		if (t == t && t >= 0 && t == int(t)) days[dayKey_impl(int(t))] = true;
	}
	for (let k, b in hourly) {
		let t = +k;
		if (t == t && t >= 0 && t == int(t)) days[dayKey_impl(int(t))] = true;
	}
	let names = keys(days);
	sort(names, (a, b) => a < b ? -1 : a > b ? 1 : 0);
	let out = [];
	for (let d in names) {
		if (!within(d, keepDays, now)) continue;
		let start = dayStart_impl(d), end = start + DAY;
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

function pieces_impl(kind, raw, keepDays, now) {
	if (kind == 'events') return eventsPieces(raw, keepDays, now);
	if (kind == 'states') return statesPieces(raw, keepDays, now);
	if (kind == 'regions') return regionsPieces(raw, keepDays, now);
	return [];
}

function kinds_impl() { return KINDS; }
function allowedDays_impl() { return DAYS; }
export function load() { return load_impl(); };
export function save(st) { return save_impl(st); };
export function exists() { return exists_impl(); };
export function dayKey(sec) { return dayKey_impl(sec); };
export function validDay(day) { return validDay_impl(day); };
export function dayStart(day) { return dayStart_impl(day); };
export function clearEpoch() { return clearEpoch_impl(); };
export function retentionChanged(days) { return retentionChanged_impl(days); };
export function pieces(kind, raw, keepDays, now) { return pieces_impl(kind, raw, keepDays, now); };
export function kinds() { return kinds_impl(); };
export function allowedDays() { return allowedDays_impl(); };
