// rpcd ucode plugin: object "easywrt.usteer" (uSteer add-on).
//
//   status  -> read-only uSteer detection, ownership and DAWN conflict
//   roams   -> Lookout roaming moves for the steering log (read only)
//   review  -> uSteer lifecycle review (read only, never applies)
//   apply   -> uSteer lifecycle action gated by ownership and consent
//
// Lookout is optional; never send its full snapshot to LuCI.
'use strict';

import { readfile } from 'fs';
import { detect, review, apply } from 'cortex.usteer_lifecycle';

function status() {
	let d = detect();
	return {
		config: d.config,
		service: d.daemon,
		conflict: d.conflict,
		ownership: d.ownership,
		detected: d.detected,
		setup: d.setup,
		ready: d.ready
	};
}

function idof(mac) {
	if (!match(mac ?? '', /^[0-9a-fA-F][02468aAcCeE](:[0-9a-fA-F]{2}){5}$/) || mac == '00:00:00:00:00:00') return null;
	return lc(join('', split(mac, ':')));
}

function roams() {
	try {
		let raw = readfile('/tmp/lookout/state.json', 2097152);
		if (!raw) return {};
		let state = json(raw), names = {}, moves = [];
		if (type(state.ts) != 'int' || state.ts > time() + 5 || type(state.devices) != 'array') return {};
		for (let n in state.nodes) {
			if (type(n.id) == 'string' && type(n.name) == 'string') names[n.id] = substr(n.name, 0, 64);
		}
		for (let d in state.devices) {
			if (type(d.mac) != 'string' || !idof(d.mac) || type(d.roams) != 'array') continue;
			for (let r in slice(d.roams, -50)) {
				if (type(r) != 'array' || type(r[0]) != 'int' || r[0] <= 0 || r[0] > state.ts ||
				    type(r[1]) != 'string' || type(r[2]) != 'string' || r[1] == r[2] || !names[r[1]] || !names[r[2]]) continue;
				push(moves, { ts: r[0], mac: uc(d.mac), from: names[r[1]], to: names[r[2]] });
			}
		}
		sort(moves, (a, b) => b.ts - a.ts);
		return { ts: state.ts, moves: slice(moves, 0, 100) };
	} catch (e) { return {}; }
}

function lifecycle_review(req) {
	let a = req?.args ?? {};
	return review(a.action, a.choice, a.options ?? {});
}

function lifecycle_apply(req) {
	let a = req?.args ?? {};
	return apply(a.action, a.choice, a.options ?? {});
}

return { 'easywrt.usteer': {
	status: { call: function() { return status(); } },
	roams: { call: function() { return roams(); } },
	review: { args: { action: '', choice: '', options: {} }, call: function(req) { return lifecycle_review(req); } },
	apply: { args: { action: '', choice: '', options: {} }, call: function(req) { return lifecycle_apply(req); } }
} };
