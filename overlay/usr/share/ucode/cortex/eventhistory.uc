// Persistent local event history for the optional analytics addon. Events
// come from cortex.timeline.recent(), are revalidated before storage and
// before every read, deduplicated by value, and capped to the newest entries.
'use strict';

import * as store from 'cortex.analyticsstore';
import * as timeline from 'cortex.timeline';

export const MAX_EVENTS = 500;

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

export function capture() {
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

	for (let ev in history()) add(ev);

	let recent = [];
	try { recent = timeline.recent(); } catch (e) { recent = []; }
	if (type(recent) == 'array')
		for (let ev in recent) add(ev);

	sort(out, (a, b) => a.time - b.time);
	const keep = length(out) > MAX_EVENTS ? slice(out, -MAX_EVENTS) : out;

	if (!store.write('events', keep)) die('event history write failed');

	return keep;
};
