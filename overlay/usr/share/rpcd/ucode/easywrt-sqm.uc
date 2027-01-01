// rpcd ucode plugin: object "easywrt.sqm" (Smart Queues add-on).
//
//   status  -> read-only inventory, ownership, offload and live tc state
//   review  -> reviewed diff for enable/update/disable (never writes)
//   apply   -> queued confirmed Smart Queue write with rollback; poll status for the result
//   disable -> queued turn-off of one owned queue
//   recover -> queued restore of the previous configuration after drift-free check
'use strict';

import { status, review } from 'cortex.sqm';
import { launch_job } from 'cortex.sqm_job';

function deferred(op, payload) {
	let result = launch_job(op, payload);
	if (result?.error == 'busy') result.status = status();
	return result;
}

return { 'easywrt.sqm': {
	status: { call: function() { return status(); } },
	review: { args: { action: '', options: {} }, call: function(req) { return review(req.args.action, req.args.options ?? {}); } },
	apply: { args: { action: '', options: {} }, call: function(req) { return deferred('sqm-apply', { action: req.args.action, options: req.args.options ?? {} }); } },
	disable: { args: { options: {} }, call: function(req) { return deferred('sqm-disable', { options: req.args.options ?? {} }); } },
	recover: { args: { options: {} }, call: function(req) { return deferred('sqm-recover', { options: req.args.options ?? {} }); } }
} };
