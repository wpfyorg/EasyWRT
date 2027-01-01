// rpcd ucode plugin: object "easywrt.autorate" (optional Automatic speed).
//
//   status  -> read-only state, packages, suggested rates, ping hosts and per-WAN status
//   review  -> reviewed diff for enable/update/disable (never writes)
//   apply   -> queued confirmed write with rollback; poll status for the result
//   disable -> queued turn-off of one owned Automatic speed connection
//   recover -> queued restore of the previous configuration after drift-free check
'use strict';

import { status, review } from 'cortex.sqm_autorate';
import { launch_job } from 'cortex.sqm_job';

function deferred(op, payload) {
	let result = launch_job(op, payload);
	if (result?.error == 'busy') result.status = status();
	return result;
}

return { 'easywrt.autorate': {
	status: { call: function() { return status(); } },
	review: { args: { action: '', options: {} }, call: function(req) { return review(req.args.action, req.args.options ?? {}); } },
	apply: { args: { action: '', options: {} }, call: function(req) { return deferred('autorate-apply', { action: req.args.action, options: req.args.options ?? {} }); } },
	disable: { args: { options: {} }, call: function(req) { return deferred('autorate-disable', { options: req.args.options ?? {} }); } },
	recover: { args: { options: {} }, call: function(req) { return deferred('autorate-recover', { options: req.args.options ?? {} }); } }
} };
