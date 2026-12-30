// rpcd ucode plugin: object "easywrt.sqm" (Smart Queues add-on).
//
//   status  -> read-only inventory, ownership, offload and live tc state
//   review  -> reviewed diff for enable/update/disable (never writes)
//   apply   -> confirmed, serialized Smart Queue write with rollback
//   disable -> confirmed turn-off of one owned queue
//   recover -> restore the previous configuration after drift-free check
'use strict';

import { status, review, apply, disable, recover } from 'cortex.sqm';

return { 'easywrt.sqm': {
	status: { call: function() { return status(); } },
	review: { args: { action: '', options: {} }, call: function(req) { return review(req.args.action, req.args.options ?? {}); } },
	apply: { args: { action: '', options: {} }, call: function(req) { return apply(req.args.action, req.args.options ?? {}); } },
	disable: { args: { options: {} }, call: function(req) { return disable(req.args.options ?? {}); } },
	recover: { args: { options: {} }, call: function(req) { return recover(req.args.options ?? {}); } }
} };
