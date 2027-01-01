// RPC contract: object "easywrt.parental"
//
// Every call returns { ok: true, ... } or { ok: false, error: "<code>",
// blockers?: [ { code, message, ... } ], detail? }.
// Common errors: confirm, drift, stale, lock, recovery, snapshot, tx, write,
// backup, state, startup, cron, offload, nft_validate, nft_apply, collision,
// verify, runtime, v2_config, exception.
//
// Existing calls (unchanged in PR 1):
//   status()
//     -> state response: { ok, enabled, present, generation, config:
//        { profiles, windows }, model: { schema: 2, enabled, people, lists,
//        rules, pauses, allows }, migration: { needed, ok, blockers, notes } |
//        null, active, paused, pauses, allows, active_networks, runtime,
//        table, cron, blockers, warnings, notices, dns, networks, offload, ... }
//   review({ config, enabled, caller_ip })
//     -> { ok, blockers, notices, draft, fingerprint, generation, enabled }
//   apply({ config, enabled, confirm: true, fingerprint, caller_ip })
//     -> state response; config may be a legacy draft or a schema:2 model
//   pause({ target | profile, minutes, confirm: true, caller_ip })
//     -> state response; target is a legacy profile id or a schema:2 target
//        "person:<person id>" / "rule:<rule id>"
//        errors: confirm, minutes, not_enabled, not_found, protected_device, lock
//   resume({ target | profile, confirm: true, minutes? })
//     -> state response; minutes > 0 is the legacy temporary allow (skips
//        scheduled rules only and never clears a manual pause); 0 clears both
//        errors: confirm, not_enabled, not_found, lock
//   allow({ target | profile, minutes, confirm: true, caller_ip })
//     -> state response; skips scheduled rules only, never clears a manual pause
//        errors: confirm, minutes, not_enabled, not_found, lock
//   disable({ confirm: true }) -> state response
//   recover() -> state response
//
// Next-step calls use the same review/apply transaction with a schema:2 config:
//   people: [{ id, name, macs:[mac] }]
//   lists:  [{ id, name, builtin?:"standard"|"kids"|"strict", preset?:
//            "social"|"video"|"gaming"|"shopping"|"news"|"adult",
//            apps:[string], domains:[string] }]
//   rules:  [{ id, name, who:"network"|"devices"|"person", person?, macs?,
//            network?, what:"internet"|"lists", lists?, always,
//            days?, start?, end?, enabled }]
//   pauses/allows: { "<target>": unix_timestamp } with target
//            "person:<id>" | "rule:<id>" (legacy ids also accepted)
// Validation blocker codes for the next steps: invalid_config,
// unsupported_section, unsupported_option, too_many_people, too_many_lists,
// too_many_rules, too_many_devices, too_many_entries, person_id, person_name,
// person_devices, list_id, list_name, list_kind, list_builtin, list_preset,
// list_app, list_domain, rule_id, rule_name, rule_who, rule_what, rule_person,
// rule_devices, rule_lists, rule_days, rule_time, equal_endpoints,
// network_required, unknown_network, network_device, network_what, offload,
// invalid_until, duplicate_pause, duplicate_allow.
// rpcd ucode plugin: object "easywrt.parental" (parental controls add-on).
//
//   status  -> read-only configured and observed state
//   review  -> validate a draft and return a confirmation fingerprint
//   apply   -> write reviewed configuration after explicit confirmation
//   caller_ip (review, apply, pause) is the address the page was served to. It only
//   guards against blocking your own device by mistake; it grants nothing.
//   pause   -> manual timed pause for one existing profile
//   resume  -> clear the override (minutes > 0 is legacy temporary allow)
//   allow   -> temporary access that skips scheduled rules only
//   disable -> quiesce owned rules and cron, keep user configuration
//   recover -> rebuild owned rules and cron from saved configuration
'use strict';

import * as parental from 'cortex.parental';

function args(req) {
	return type(req?.args) == 'object' && req.args ? req.args : {};
}

return { 'easywrt.parental': {
	status: { call: function() { return parental.status(); } },
	review: {
		args: { config: {}, enabled: false, caller_ip: '' },
		call: function(req) {
			let a = args(req);
			return parental.review({ config: a.config, enabled: a.enabled, caller_ip: a.caller_ip });
		}
	},
	apply: {
		args: { config: {}, enabled: false, confirm: false, fingerprint: '', caller_ip: '' },
		call: function(req) {
			let a = args(req);
			return parental.apply({ config: a.config, enabled: a.enabled,
				confirm: a.confirm, fingerprint: a.fingerprint, caller_ip: a.caller_ip });
		}
	},
	pause: {
		args: { target: '', profile: '', minutes: 60, confirm: false, caller_ip: '' },
		call: function(req) {
			let a = args(req);
			return parental.pause({ target: a.target || a.profile, profile: a.profile,
				minutes: a.minutes, confirm: a.confirm, caller_ip: a.caller_ip });
		}
	},
	resume: {
		args: { target: '', profile: '', confirm: false, minutes: 0 },
		call: function(req) {
			let a = args(req);
			return parental.resume({ target: a.target || a.profile, profile: a.profile,
				confirm: a.confirm, minutes: a.minutes });
		}
	},
	allow: {
		args: { target: '', profile: '', minutes: 60, confirm: false, caller_ip: '' },
		call: function(req) {
			let a = args(req);
			return parental.allow({ target: a.target || a.profile, profile: a.profile,
				minutes: a.minutes, confirm: a.confirm, caller_ip: a.caller_ip });
		}
	},
	disable: {
		args: { confirm: false },
		call: function(req) { return parental.disable(args(req)); }
	},
	recover: { call: function() { return parental.recover(); } }
} };
