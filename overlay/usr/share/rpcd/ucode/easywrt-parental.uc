// rpcd ucode plugin: object "easywrt.parental" (parental controls add-on).
//
//   status  -> read-only configured and observed state
//   review  -> validate a draft and return a confirmation fingerprint
//   apply   -> write reviewed configuration after explicit confirmation
//   caller_ip (review, apply, pause) is the address the page was served to. It only
//   guards against blocking your own device by mistake; it grants nothing.
//   pause   -> manual timed pause for one existing profile
//   resume  -> clear the override or allow temporary access for a profile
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
		args: { profile: '', minutes: 60, confirm: false, caller_ip: '' },
		call: function(req) {
			let a = args(req);
			return parental.pause({ profile: a.profile, minutes: a.minutes, confirm: a.confirm, caller_ip: a.caller_ip });
		}
	},
	resume: {
		args: { profile: '', confirm: false, minutes: 0 },
		call: function(req) {
			let a = args(req);
			return parental.resume({ profile: a.profile, confirm: a.confirm, minutes: a.minutes });
		}
	},
	disable: {
		args: { confirm: false },
		call: function(req) { return parental.disable(args(req)); }
	},
	recover: { call: function() { return parental.recover(); } }
} };
