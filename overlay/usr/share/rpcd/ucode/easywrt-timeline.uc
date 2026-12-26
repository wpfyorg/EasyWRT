// rpcd ucode plugin: object "easywrt.timeline", recent local events and device state.
'use strict';

import { snapshot } from 'cortex.timeline';

function optional(name) {
	try {
		let load = loadstring("import * as mod from '" + name + "'; return mod;");
		if (type(load) != 'function') return null;
		let mod = load();
		return type(mod) == 'object' ? mod : null;
	} catch (e) { return null; }
}

function state(req) {
	let mod = optional('cortex.devicestate');
	let empty = { time: time(), first: null, last: null, clients: [], aps: [] };
	if (!mod || type(mod.state) != 'function') return empty;
	try { return mod.state(req?.time > 0 ? { time: req.time } : {}); }
	catch (e) { return empty; }
}

function changes(req) {
	let mod = optional('cortex.devicestate');
	let empty = { first: null, last: null, items: [] };
	if (!mod || type(mod.changes) != 'function') return empty;
	try { return mod.changes({ from: req?.from, to: req?.to, mac: req?.mac, ticks: req?.ticks }); }
	catch (e) { return empty; }
}

const methods = {
	events: {
		call: function() {
			return snapshot();
		}
	},
	state: {
		args: { time: 0 },
		call: state
	},
	changes: {
		args: { from: 0, to: 0, mac: '', ticks: 0 },
		call: changes
	}
};

return { 'easywrt.timeline': methods };
