// rpcd ucode plugin: object "easywrt.autorate" (optional Automatic speed).
//
//   status  -> read-only state, packages, suggested rates, ping hosts and per-WAN status
//   review  -> reviewed diff for enable/update/disable (never writes)
//   apply   -> confirmed, serialized write with rollback
//   disable -> confirmed turn-off of one owned Automatic speed connection
//   recover -> restore the previous configuration after drift-free check
'use strict';

import { status, review, apply, disable, recover } from 'cortex.sqm_autorate';

return { 'easywrt.autorate': {
	status: { call: function() { return status(); } },
	review: { args: { action: '', options: {} }, call: function(req) { return review(req.args.action, req.args.options ?? {}); } },
	apply: { args: { action: '', options: {} }, call: function(req) { return apply(req.args.action, req.args.options ?? {}); } },
	disable: { args: { options: {} }, call: function(req) { return disable(req.args.options ?? {}); } },
	recover: { args: { options: {} }, call: function(req) { return recover(req.args.options ?? {}); } }
} };
