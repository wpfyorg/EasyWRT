// RPC contract: object "easywrt.parental"
//
// Calls return { ok: true, ... } or { ok: false, error: "<code>",
// blockers?: [ { code, message, ... } ], detail?, ... }; status() has no ok.
// Common error codes: confirm, drift, lock, exception, config_size, offload,
// invalid, recovery, rollback, snapshot, tx, write, state, startup, cron,
// runtime, nft_validate, nft_apply, nft_delete, nft_missing, nft_read,
// batch_write, collision, verify, stale, v2_config, not_enabled, not_found,
// target, minutes, protected_device.
//
// State response (returned by status, apply, pause, resume, allow, disable,
// recover):
//   { ok, enabled, present, generation,
//     model: { schema: 2, enabled, people, lists, rules, pauses, allows,
//              pause_set, pause_boot, pause_uptime } | null,
//     migration: { needed, ok, blockers, notes, error? } | null,
//     drift, boot, recovery, checked,
//     active: [{ profile, reasons, manual_expires, schedule }],
//     paused: [profile], pauses: { target: unix }, allows: { target: unix },
//     active_networks: [{ device, profiles, macs, timeout }],
//     runtime: { last_ok, last_error, active, generation, updated },
//     dns: { wanted, applied, state, error, message, installed, paired,
//            available, conflicts, last_attempt, last_ok, updated },
//     networks: [{ name, device }], offload, coverage, blockers, warnings,
//     notices, table: { exists, owned, error }, cron: { present }, time,
//     clock: { hour, min, wday, mday, mon, year } }
//
// Methods:
//   status()
//     -> state response. No arguments. Read-only.
//   review({ config?, enabled?, caller_ip? })
//     -> { ok, blockers, notices, draft, generation, fingerprint, networks,
//          offload, changes: { was_present, was_enabled, will_enabled,
//          people, rules } }
//     config is a schema:2 model (a legacy draft is still validated for
//     migration); omitted config reviews the saved model.
//   apply({ config, enabled, confirm: true, fingerprint, caller_ip? })
//     -> state response. Requires confirm: true and the exact fingerprint
//        from review. errors: confirm, stale, v2_config, plus review/save errors.
//   pause({ target, minutes, confirm: true, caller_ip? })
//     -> state response. target is "person:<id>" or "rule:<id>" (a bare
//        person or rule id is resolved too). minutes defaults to 60.
//        errors: confirm, target, minutes, drift, invalid, not_enabled,
//        not_found, protected_device, lock, exception, rollback, save errors.
//   resume({ target, confirm: true })
//     -> state response. Clears both the manual pause and any temporary allow
//        for target. errors: confirm, target, drift, invalid, not_enabled,
//        not_found, lock, exception, rollback, save errors.
//   allow({ target, minutes, confirm: true, caller_ip? })
//     -> state response. Temporary allow skips scheduled rules only; it never
//        clears a manual pause. minutes defaults to 60.
//        errors: confirm, target, minutes, drift, invalid, not_enabled,
//        not_found, lock, exception, rollback, save errors.
//   disable({ confirm: true })
//     -> state response. Keeps saved configuration, quiesces owned table and
//        cron. errors: confirm, drift, v2_config, lock, save errors.
//   recover()
//     -> state response. Settles an interrupted transaction and rebuilds the
//        owned table and cron. errors: drift, not_enabled, lock, recovery,
//        startup, plus reconcile errors.
//
// Model shape:
//   people: [{ id, name, macs: [mac] }]
//   lists:  [{ id, name, builtin?: "standard"|"kids"|"strict",
//            preset?: "social"|"video"|"gaming"|"shopping"|"news"|"adult"|"manual",
//            apps: [string], domains: [string] }]
//   rules:  [{ id, name, who: "network"|"devices"|"person", person?, macs?,
//            network?, what: "internet"|"lists", lists?, always,
//            days?, start?, end?, enabled }]
//   pauses/allows: { "<target>": unix_timestamp } where target is
//            "person:<id>" | "rule:<id>".
//   DNS: active list rules send builtin levels ("standard", "kids", "strict")
//   to AdGuard Home clients; preset and app entries become that client's
//   blocked_services; domains become AdGuard user rules scoped to the client
//   by $client='easywrt-parental:<client>'. Inactive, allowed or removed rules
//   and lists are cleaned up; foreign clients, services and user rules are
//   never touched. Lists never block internet.
//
// Validation blocker codes: invalid_config, unsupported_section,
// unsupported_option, too_many_people, too_many_lists, too_many_rules,
// too_many_devices, too_many_entries, too_many_profiles, too_many_windows,
// profile_id, profile_name, duplicate_profile, scope, dns_level, dns_scope,
// duplicate_network, no_profiles, person_id, person_name, person_devices,
// list_id, list_name, list_kind, list_builtin, list_preset, list_app,
// list_domain, rule_id, rule_name, rule_who, rule_what, rule_person,
// rule_devices, rule_lists, rule_days, rule_time, equal_endpoints,
// network_required, unknown_network, network_device, network_what, offload,
// config_size, device, invalid_until, pause_target, allow_target,
// duplicate_pause, duplicate_allow, window_id, duplicate_window,
// window_profile, window_days, window_time, protected_device, caller_unknown,
// drift.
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
		args: { config: {}, enabled: false, confirm: false, fingerprint: '', caller_ip: '', replace_legacy: false },
		call: function(req) {
			let a = args(req);
			return parental.apply({ config: a.config, enabled: a.enabled,
				confirm: a.confirm, fingerprint: a.fingerprint, caller_ip: a.caller_ip,
				replace_legacy: a.replace_legacy });
		}
	},
	pause: {
		args: { target: '', minutes: 60, confirm: false, caller_ip: '' },
		call: function(req) {
			let a = args(req);
			return parental.pause({ target: a.target, minutes: a.minutes,
				confirm: a.confirm, caller_ip: a.caller_ip });
		}
	},
	resume: {
		args: { target: '', confirm: false },
		call: function(req) {
			let a = args(req);
			return parental.resume({ target: a.target, confirm: a.confirm });
		}
	},
	allow: {
		args: { target: '', minutes: 60, confirm: false, caller_ip: '' },
		call: function(req) {
			let a = args(req);
			return parental.allow({ target: a.target, minutes: a.minutes,
				confirm: a.confirm, caller_ip: a.caller_ip });
		}
	},
	disable: {
		args: { confirm: false },
		call: function(req) { return parental.disable(args(req)); }
	},
	recover: { call: function() { return parental.recover(); } }
} };
