// rpcd ucode plugin: object "easywrt.parental" (parental controls add-on).
//
//   status  -> read-only configured and observed state
//   review  -> validate a draft and return a confirmation fingerprint
//   apply   -> write reviewed configuration after explicit confirmation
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
		args: { config: {}, enabled: false },
		call: function(req) {
			let a = args(req);
			return parental.review({ config: a.config, enabled: a.enabled });
		}
	},
	apply: {
		args: { config: {}, enabled: false, confirm: false, fingerprint: '' },
		call: function(req) {
			let a = args(req);
			return parental.apply({ config: a.config, enabled: a.enabled,
				confirm: a.confirm, fingerprint: a.fingerprint });
		}
	},
	pause: {
		args: { profile: '', minutes: 60, confirm: false },
		call: function(req) {
			let a = args(req);
			return parental.pause({ profile: a.profile, minutes: a.minutes, confirm: a.confirm });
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
