// Persistent local event history for the optional analytics addon. Events
// come from cortex.timeline.recent(), are revalidated before storage and
// before every read, deduplicated by value, and capped to the newest entries.
'use strict';

import * as store from 'cortex.analyticsstore';
import * as timeline from 'cortex.timeline';

export const MAX_EVENTS = 3000;
const MAX_BYTES = 524288;
const OLD_DETAIL = ['Authenticated', 'Associated', 'Address requested', 'Address offered'];

const LIMITS = {
	category: 32,
	device: 64,
	action: 80,
	detail: 160,
	signal: 32,
	source: 32
};

function text(value, max) {
	if (type(value) != 'string') return null;
	value = trim(replace(value, /[[:cntrl:]]+/g, ' '));
	return length(value) > max ? substr(value, 0, max) : value;
}

function sanitize(raw) {
	if (type(raw) != 'object') return null;

	let t = raw.time;
	if (type(t) == 'double' && int(t) == t) t = int(t);
	if (type(t) != 'int' || t <= 0) return null;

	const out = { time: t };

	for (let key, max in LIMITS) {
		let value = raw[key];

		if (key == 'signal' && value == null) {
			out[key] = null;
			continue;
		}
		if (key == 'signal' && (type(value) == 'int' || type(value) == 'double')) {
			if (value != value || value == 1/0 || value == -(1/0)) return null;
			out[key] = value;
			continue;
		}

		value = text(value, max);
		if (value == null) return null;
		if ((key == 'category' || key == 'device' || key == 'action') && value == '')
			return null;
		out[key] = value;
	}

	return out;
}

function key(ev) {
	return sprintf('%J', [ ev.time, ev.category, ev.device, ev.action, ev.detail, ev.signal, ev.source ]);
}

export function history() {
	let raw = null;

	try { raw = store.read('events'); } catch (e) { raw = null; }
	if (type(raw) != 'array') return [];

	const out = [];

	for (let item in raw) {
		const ev = sanitize(item);
		if (ev) push(out, ev);
	}

	return out;
};

let marked = false;

function trimBytes(list, max) {
	let out = list;
	while (length(out) && length(sprintf('%J', out)) > max) {
		let lo = 1, hi = length(out);
		while (lo < hi) {
			const mid = int((lo + hi) / 2);
			if (length(sprintf('%J', slice(out, mid))) > max) lo = mid + 1;
			else hi = mid;
		}
		out = slice(out, lo);
	}
	return out;
}

function historyDays() {
	let d = 90;
	try { if (type(store.retentionDays) == 'function') d = store.retentionDays(); } catch (e) {}
	return d == 7 || d == 30 || d == 90 ? d : 90;
}

function combine(saved, live) {
	const out = [];
	const seen = {};

	function add(item) {
		const ev = sanitize(item);
		if (!ev) return;
		const k = key(ev);
		if (seen[k]) return;
		seen[k] = true;
		push(out, ev);
	}

	if (type(saved) == 'array')
		for (let ev in saved) add(ev);
	if (type(live) == 'array')
		for (let ev in live) add(ev);

	sort(out, (a, b) => a.time - b.time);
	const days = historyDays();
	const now = time();
	let trusted = true;
	try { if (type(store.clockOk) == 'function') trusted = store.clockOk() === true; } catch (e) { trusted = false; }
	let cleared = 0, boundaryTrusted = true, boundaryV2 = false;
	try {
		if (type(store.clearBoundaryInfo) == 'function') {
			let info = store.clearBoundaryInfo();
			if (type(info) == 'object' && info) {
				cleared = int(info.t) || 0;
				boundaryTrusted = info.trusted !== false;
				boundaryV2 = int(info.v) >= 2;
			}
		} else if (type(store.clearBoundary) == 'function')
			cleared = int(store.clearBoundary()) || 0;
	} catch (e) { cleared = 0; }
	const dayCutoff = trusted && days < 90 ? now - days * 86400 : 0;
	const cutoff = now - 86400;
	const kept = [];
	for (let ev in out) {
		if (cleared && !boundaryV2 && boundaryTrusted && trusted && ev.time <= cleared) continue;
		if (dayCutoff && ev.time < dayCutoff) continue;
		if (!trusted || ev.time >= cutoff || index(OLD_DETAIL, ev.action) < 0) push(kept, ev);
	}
	const keep = length(kept) > MAX_EVENTS ? slice(kept, -MAX_EVENTS) : kept;
	return trimBytes(keep, type(store.limit) == 'function' ? store.limit('events') : MAX_BYTES);
}

export function merge(saved, live) {
	return type(saved) == 'array' ? combine(saved, live) : null;
};

export function prune() {
	const loaded = history();
	const keep = combine(loaded, []);
	if (sprintf('%J', loaded) != sprintf('%J', keep)) return store.write('events', keep);
	return true;
};

export function capture(events) {
	const loaded = history();
	let recent = [];
	if (type(events) == 'array') recent = events;
	else {
		try { recent = timeline.recent(); } catch (e) { recent = []; }
	}
	const keep = combine(loaded, recent);

	if (!marked || sprintf('%J', loaded) != sprintf('%J', keep)) {
		if (!store.write('events', keep)) die('event history write failed');
		marked = true;
	}

	return keep;
};
