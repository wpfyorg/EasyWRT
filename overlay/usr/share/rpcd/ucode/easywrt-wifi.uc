// SPDX-License-Identifier: GPL-2.0-only
// rpcd ucode plugin: object "easywrt.wifi", local Wi-Fi pause schedules.
//
//   schedules                                     -> { schedules: [...], cron_ok }
//   set_schedule    { ssid, enabled, days, pause_start, pause_end }
//                                                 -> { ok, schedule, resumed, schedules, cron_ok }
//                                                  | { ok: false, error, field? }
//   delete_schedule { ssid }                      -> { ok, deleted, resumed, schedules, cron_ok }
//                                                  | { ok: false, error, field? }
'use strict';

import { access, popen, readfile, writefile } from 'fs';
import { cursor } from 'uci';
import * as ws from 'cortex.wifischedule';

const CONF = ws.CONF;
const CONFIG = '/etc/config/easywrt-wifi';
const CLI = '/usr/sbin/easywrt-wifi-schedule';
const CRON_INIT = '/etc/init.d/cron';
const CRONTAB = ws.CRONTAB;

function paused_ssids(c) {
	const tracked = {};

	for (let name in ws.parse_iface_list(c.get(CONF, 'state', 'paused_ifaces')))
		tracked[name] = true;

	const out = {};

	if (!length(keys(tracked)))
		return out;

	c.foreach('wireless', 'wifi-iface', (s) => {
		const disabled = s.disabled === true || s.disabled == 1 || s.disabled == '1';

		if (tracked[s['.name']] && s.mode == 'ap' && s.ssid && disabled)
			out[s.ssid] = true;
	});

	return out;
}

function list_schedules(c) {
	const out = [];
	const seen = {};
	const paused = paused_ssids(c);

	c.foreach(CONF, 'schedule', (s) => {
		const v = ws.check_schedule(s);

		if (v.error || seen[v.ssid])
			return;

		seen[v.ssid] = true;
		push(out, { ...v, paused: !!(v.enabled && paused[v.ssid]) });
	});

	return out;
}

function cron_ok(list) {
	if (!access(CRON_INIT, 'x'))
		return false;

	const active = length(filter(list, (s) => s.enabled)) > 0;

	if (!active)
		return true;

	const text = readfile(CRONTAB) ?? '';

	if (index(text, ws.TAG) < 0)
		return false;

	return system(`${CRON_INIT} running >/dev/null 2>&1`) == 0;
}

function run_cli(args, fallback_error) {
	if (!access(CLI, 'x'))
		return { ok: false, error: 'schedule helper is unavailable' };

	const p = popen(`${CLI} ${args}`);
	const out = p ? p.read('all') : '';
	const rc = p ? p.close() : 1;

	let parsed = null;

	try { parsed = json(out); } catch (e) { parsed = null; }

	if (rc != 0 || type(parsed) != 'object' || parsed.ok !== true)
		return { ok: false, error: parsed?.error ?? fallback_error };

	return parsed;
}

function run_resume_if_paused(c) {
	const paused = ws.parse_iface_list(c.get(CONF, 'state', 'paused_ifaces'));

	if (!length(paused) && c.get(CONF, 'state', 'reload_pending') != '1')
		return { ok: true, changed: 0 };

	return run_cli('apply --resume-only', 'could not resume paused Wi-Fi');
}

function sync_and_apply(c, enabled) {
	const synced = run_cli('sync', 'could not update root crontab');
	if (enabled)
		return synced.ok ? run_cli('apply', 'could not apply Wi-Fi schedule') : synced;

	// A broken crontab must not keep a disabled or deleted schedule paused.
	const resumed = run_resume_if_paused(c);
	return synced.ok ? resumed : synced;
}

function ensure_config() {
	if (!access(CONFIG, 'r'))
		writefile(CONFIG, '');
}

const methods = {
	schedules: {
		call: function() {
			const c = cursor();
			const list = list_schedules(c);

			return {
				schedules: list,
				cron_ok: cron_ok(list)
			};
		}
	},

	set_schedule: {
		args: { ssid: '', enabled: false, days: [], pause_start: '', pause_end: '' },
		call: function(req) {
			const a = req.args && type(req.args) == 'object' ? req.args : {};
			const v = ws.check_schedule({
				ssid: a.ssid,
				enabled: a.enabled,
				days: a.days,
				pause_start: a.pause_start,
				pause_end: a.pause_end
			});

			if (v.error)
				return { ok: false, error: v.message, field: v.error };

			const lock = ws.acquire_lock();
			if (!lock) return { ok: false, error: 'Wi-Fi scheduler is busy' };
			ensure_config();

			const c = cursor();
			if (ws.pending_changes(c))
				return { ok: false, error: 'Apply or revert pending Wi-Fi changes first.' };
			let has_ap = false;
			c.foreach('wireless', 'wifi-iface', (s) => {
				if (s.mode == 'ap' && s.ssid == v.ssid) has_ap = true;
			});
			if (!has_ap)
				return { ok: false, error: 'Apply the Wi-Fi network before scheduling it.', field: 'ssid' };

			const existing = [];
			const used_ids = {};
			let distinct = 0;
			const seen = {};

			c.foreach(CONF, 'schedule', (s) => {
				used_ids[s['.name']] = true;

				if (s.ssid == v.ssid)
					push(existing, s['.name']);
				else if (s.ssid && !seen[s.ssid]) {
					seen[s.ssid] = true;
					distinct++;
				}
			});

			if (!length(existing) && distinct >= ws.MAX_SCHEDULES)
				return { ok: false, error: `at most ${ws.MAX_SCHEDULES} Wi-Fi schedules are supported` };

			let sid = length(existing) ? existing[0] : ws.section_id(v.ssid);

			if (!length(existing) && (used_ids[sid] || c.get(CONF, sid) != null)) {
				for (let n = 2; ; n++) {
					const cand = `${sid}_${n}`;

					if (!used_ids[cand] && c.get(CONF, cand) == null) {
						sid = cand;
						break;
					}
				}
			}

			for (let i = 1; i < length(existing); i++)
				c.delete(CONF, existing[i]);

			c.set(CONF, sid, 'schedule');
			c.set(CONF, sid, 'ssid', v.ssid);
			c.set(CONF, sid, 'enabled', v.enabled ? '1' : '0');
			c.set(CONF, sid, 'days', join(' ', v.days));
			c.set(CONF, sid, 'pause_start', v.pause_start);
			c.set(CONF, sid, 'pause_end', v.pause_end);

			// Keep a retry job until the resume commits, even if pending edits block it.
			if (!v.enabled && paused_ssids(c)[v.ssid])
				c.set(CONF, 'state', 'reload_pending', '1');
			if (!c.commit(CONF))
				return { ok: false, error: 'could not save Wi-Fi schedule' };
			lock.close();

			const applied = sync_and_apply(c, v.enabled);

			if (!applied.ok)
				return { ok: false, error: applied.error };

			const c2 = cursor();
			const list = list_schedules(c2);
			const saved = filter(list, (s) => s.ssid == v.ssid)[0] ?? { ...v, paused: false };

			return {
				ok: true,
				schedule: saved,
				resumed: length(filter(applied.changes ?? [], (ch) => !ch.disabled)) > 0,
				reloaded: !!applied.reloaded,
				schedules: list,
				cron_ok: cron_ok(list)
			};
		}
	},

	delete_schedule: {
		args: { ssid: '' },
		call: function(req) {
			const a = req.args && type(req.args) == 'object' ? req.args : {};

			if (!ws.valid_ssid(a.ssid))
				return { ok: false, error: 'ssid must be 1 to 32 bytes without control characters', field: 'ssid' };

			const lock = ws.acquire_lock();
			if (!lock) return { ok: false, error: 'Wi-Fi scheduler is busy' };
			const c = cursor();
			if (ws.pending_changes(c))
				return { ok: false, error: 'Apply or revert pending Wi-Fi changes first.' };
			const matches = [];

			c.foreach(CONF, 'schedule', (s) => {
				if (s.ssid == a.ssid)
					push(matches, s['.name']);
			});

			if (length(matches)) {
				for (let sid in matches)
					c.delete(CONF, sid);

				if (paused_ssids(c)[a.ssid])
					c.set(CONF, 'state', 'reload_pending', '1');
				if (!c.commit(CONF))
					return { ok: false, error: 'could not remove Wi-Fi schedule' };
			}
			lock.close();

			const applied = sync_and_apply(c, false);

			if (!applied.ok)
				return { ok: false, error: applied.error };

			const resumed = (applied.changed ?? 0) > 0;

			const c2 = cursor();
			const list = list_schedules(c2);

			return {
				ok: true,
				deleted: length(matches) > 0,
				resumed: resumed,
				schedules: list,
				cron_ok: cron_ok(list)
			};
		}
	}
};

return { 'easywrt.wifi': methods };
