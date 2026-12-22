// rpcd ucode plugin: object "easywrt.update".
//
//   status             -> { current, latest, newer, notes, job, can_install, ... }
//   check              -> verify signed metadata and return status
//   install            -> start detached procd update job, return { ok, job }
//   set_auto {enabled} -> save optional automatic checks and restart service
'use strict';

import { cursor } from 'uci';
import * as upd from 'cortex.update';

const methods = {
	status: {
		call: function() {
			return upd.view(upd.config());
		}
	},
	check: {
		call: function() {
			return upd.run_check(upd.config());
		}
	},
	install: {
		call: function() {
			let r = upd.start_job(upd.config());
			return r.ok ? { ok: true, job: r.job } : { ok: false, error: r.error, job: r.job ?? null };
		}
	},
	set_auto: {
		args: { enabled: false },
		call: function(req) {
			let a = req.args?.enabled;
			let on = a === true || a == 1 || a == '1';
			let c = cursor();
			if (c.get('easywrt', 'update') == null) c.set('easywrt', 'update', 'update');
			c.set('easywrt', 'update', 'auto', on ? '1' : '0');
			if (!c.commit('easywrt')) return { ok: false, error: 'save' };
			system('/etc/init.d/easywrt-update restart >/dev/null 2>&1');
			return { ok: true, enabled: on };
		}
	}
};

return { 'easywrt.update': methods };
