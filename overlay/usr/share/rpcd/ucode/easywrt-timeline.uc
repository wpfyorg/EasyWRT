// rpcd ucode plugin: object "easywrt.timeline", recent local events and device state.
'use strict';

import { snapshot, range } from 'cortex.timeline';

let bus;
const optionalCache = {};

function optional(name) {
	if (optionalCache[name]) return optionalCache[name];
	try {
		let load = loadstring("import * as mod from '" + name + "'; return mod;");
		if (type(load) != 'function') return null;
		let mod = load();
		if (type(mod) == 'object') {
			optionalCache[name] = mod;
			return mod;
		}
	} catch (e) {}
	return null;
}

function state(req) {
	let mod = optional('cortex.devicestate');
	let empty = { time: time(), first: null, last: null, clients: [], aps: [] };
	if (!mod || type(mod.state) != 'function') return empty;
	try { return mod.state(req?.args ?? {}); }
	catch (e) { return empty; }
}

function changes(req) {
	let mod = optional('cortex.devicestate');
	let empty = { first: null, last: null, items: [], recording: false };
	if (!mod || type(mod.changes) != 'function') return empty;
	try { return mod.changes(req?.args ?? {}); }
	catch (e) { return empty; }
}

function events(req) {
	const args = req?.args ?? {};
	const read = (include_admins) => {
		if (!args.from && !args.to)
			return snapshot({ include_admins: include_admins });
		return range(args.from, args.to, { include_admins: include_admins });
	};
	let sid = args.ubus_rpc_session;
	if (type(sid) != 'string' || !length(sid))
		return read(false);
	try { bus ??= require('ubus').connect(); } catch (e) { bus = null; }
	if (!bus)
		return read(false);
	let call = bus.defer('session', 'access', {
		ubus_rpc_session: sid, scope: 'ubus', object: 'easywrt.admins', function: 'list'
	}, (rc, res) => {
		let allowed = rc == 0 && type(res) == 'object' && res.access === true;
		req.reply(read(allowed));
	});
	return call ?? read(false);
}

const methods = {
	events: {
		args: { from: 0, to: 0 },
		call: events
	},
	state: {
		args: { time: 0 },
		call: state
	},
	changes: {
		args: { from: 0, to: 0, mac: '', ticks: 0, known: '', version: '', kind: '' },
		call: changes
	}
};

return { 'easywrt.timeline': methods };
