// rpcd ucode plugin: object "easywrt.autorate" (optional Automatic speed).
//
//   status  -> read-only state, packages, suggested rates, ping hosts and per-WAN status
//   review  -> reviewed diff for enable/update/disable (never writes)
//   apply   -> confirmed, serialized write with rollback
//   disable -> confirmed turn-off of one owned Automatic speed connection
//   recover -> restore the previous configuration after drift-free check
'use strict';

import { status, review } from 'cortex.sqm_autorate';

let bus;
function deferred(req, op, payload) {
	bus ??= require('ubus').connect();
	const failure = { ok: false, error: 'failed' };
	return bus?.defer('file', 'exec', {
		command: '/usr/libexec/easywrt-autorate-rpc', params: [ op, sprintf('%J', payload) ]
	}, (rc, res) => {
		let result;
		if (!rc && res?.code === 0) {
			try { result = json(res.stdout); } catch (e) {}
		}
		req.reply(result ?? failure);
	}) ?? failure;
}

return { 'easywrt.autorate': {
	status: { call: function() { return status(); } },
	review: { args: { action: '', options: {} }, call: function(req) { return review(req.args.action, req.args.options ?? {}); } },
	apply: { args: { action: '', options: {} }, call: function(req) { return deferred(req, 'apply', { action: req.args.action, options: req.args.options ?? {} }); } },
	disable: { args: { options: {} }, call: function(req) { return deferred(req, 'disable', { options: req.args.options ?? {} }); } },
	recover: { args: { options: {} }, call: function(req) { return deferred(req, 'recover', { options: req.args.options ?? {} }); } }
} };
