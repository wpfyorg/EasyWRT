// rpcd ucode plugin: object "cortex.speedtest".
//
//   start        { server? }  -> { ok, job } | { ok: false, error: "running", job }
//   status                    -> { job, state: running|done|failed|cancelled|idle,
//                                  phase: start|select|latency|download|upload,
//                                  progress 0..1, mbps (live), down, up, latency,
//                                  jitter, server, iface, gateway, live: {down, up}, ... }
//   cancel                    -> { ok }
//   history      { limit? }   -> { results: [ newest first ] }
//   get_schedule              -> { enabled, interval, hours, time, weekday, server, cron,
//                                  choices: { intervals, hours, defaults } }
//   set_schedule { enabled, interval: daily|weekly|hours, hours?, time?, weekday?, server? }
//                             -> { ok, staged } | { ok: false, error, fields }
//   servers                   -> { servers: [{ id, host, name, sponsor, distance, ... }] }
//
// status only reads the file the test process rewrites every 250 ms, so it
// is cheap to poll. set_schedule stages uci "cortex-speedtest" in the
// caller's session (LuCI's Save & Apply applies it); the init script then
// rewrites the crontab line.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import { readfile, writefile, access, popen, lstat, chmod, unlink, open, mkdir } from 'fs';
import { connect } from 'ubus';
import { cursor } from 'uci';
import * as st from 'cortex.speedtest';

const ubus = connect();
const CONF = 'cortex-speedtest';
const RUN = st.RUN_DIR;
const HISTORY = st.HISTORY;

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function private_dir(path) {
	let st = lstat(path);

	if (!st) {
		mkdir(path, 0o700);
		st = lstat(path);
	}

	if (st && st.type == 'directory' && st.uid == 0 && (st.mode & 0o077) != 0)
		chmod(path, 0o700);

	st = lstat(path);
	return !!st && st.type == 'directory' && st.uid == 0 && (st.mode & 0o077) == 0;
}

function run_ok() {
	const st = lstat(RUN);
	return !!st && st.type == 'directory' && st.uid == 0;
}

function alive(pid) {
	const cmd = pid > 0 ? readfile(`/proc/${pid}/cmdline`) : null;

	return cmd != null && index(cmd, 'cortex-speedtest') >= 0;
}

function status() {
	let s;

	if (!run_ok())
		return { state: 'idle' };

	try { s = json(readfile(`${RUN}/status.json`) ?? ''); } catch (e) { s = null; }

	if (type(s) != 'object')
		return { state: 'idle' };

	if (s.state == 'running') {
		const pid = +(readfile(`${RUN}/pid`) ?? 0);

		/* started less than 15 s ago without a pid yet: still coming up */
		if (!alive(pid) && !(pid == 0 && time() - (s.updated ?? 0) < 15)) {
			s.state = 'failed';
			s.error = 'the test process stopped unexpectedly';
		}
	}

	return s;
}

function schedule(c) {
	const s = c.get_all(CONF, 'schedule') ?? {};
	const v = st.check_schedule(s);

	return v.error ? st.check_schedule({}) : v;
}

const methods = {
	start: {
		args: { server: '' },
		call: function(req) {
			const sv = req.args?.server;

			if (sv != null && sv != '' && (match('' + sv, /[\r\n]/) || !match('' + sv, /^[0-9]+$/)))
				return { ok: false, error: 'server must be a speedtest.net server id' };

			const p = popen(`/usr/sbin/cortex-speedtest start --trigger manual${sv ? ` --server ${shq(sv)}` : ''}`);
			const out = p ? p.read('all') : '';

			p?.close();

			let r;

			try { r = json(out); } catch (e) { r = null; }

			return type(r) == 'object' ? r : { ok: false, error: 'could not start the test' };
		}
	},

	status: {
		call: function() {
			return status();
		}
	},

	cancel: {
		call: function() {
			const s = status();

			if (s.state != 'running')
				return { ok: false, error: 'no test is running' };

			if (!private_dir(RUN))
				return { ok: false, error: 'could not write the cancel request' };
			const path = `${RUN}/cancel`;
			unlink(path);
			const f = open(path, 'wx', 0o600);

			if (!f)
				return { ok: false, error: 'could not write the cancel request' };
			f.write('');
			f.close();

			return { ok: true, job: s.job };
		}
	},

	history: {
		args: { limit: 0 },
		call: function(req) {
			const lim = +(req.args?.limit ?? 0);

			if (!(lim >= 0 && lim <= st.HISTORY_MAX))
				return { ok: false, error: `limit must be 0 to ${st.HISTORY_MAX}` };

			return { results: reverse(st.history_read(HISTORY, lim || st.HISTORY_MAX)) };
		}
	},

	servers: {
		/* asks speedtest.net, so it must not hold up rpcd and every other page */
		call: function(req) {
			return ubus.defer('file', 'exec', { command: '/usr/sbin/cortex-speedtest', params: [ 'servers' ] }, (rc, r) => {
				let list = [];

				try { list = rc == 0 && r?.code == 0 ? st.parse_servers(r.stdout) : []; } catch (e) { list = []; }
				req.reply({ servers: list });
			});
		}
	},

	get_schedule: {
		call: function() {
			const c = cursor();
			/* a settings file that does not parse would otherwise look like the defaults */
			const damaged = !c.load(CONF) && access('/etc/config/' + CONF);
			const s = schedule(c);
			const e = st.cron_entry({ ...s, enabled: true }, st.router_seed());

			return { ...s, minute: e?.minute, hour: e?.hour, cron: s.enabled ? e?.line : null,
				damaged: !!damaged,
				choices: { intervals: st.INTERVALS, hours: st.HOURS, defaults: st.SCHEDULE_DEFAULTS } };
		}
	},

	set_schedule: {
		args: { enabled: false, interval: '', hours: 0, time: '', weekday: 0, server: '-' },
		call: function(req) {
			const a = req.args ?? {};
			const c = cursor();
			const curServer = c.get(CONF, 'schedule', 'server') ?? '';
			const v = st.check_schedule({
				enabled: a.enabled === true || a.enabled == 1 || a.enabled == '1',
				interval: a.interval, hours: a.hours, time: a.time, weekday: a.weekday,
				server: a.server == null || a.server == '-' ? curServer : a.server
			});

			if (v.error)
				return { ok: false, error: v.message, fields: { [v.error]: v.message } };

			const values = {
				enabled: v.enabled ? '1' : '0', interval: v.interval, hours: '' + v.hours,
				time: v.time, weekday: '' + v.weekday, server: v.server
			};
			const sid = a.ubus_rpc_session;
			const exists = c.get(CONF, 'schedule') != null;
			const calls = exists ? [] : [ [ 'add', { config: CONF, type: 'schedule', name: 'schedule' } ] ];

			push(calls, [ 'set', { config: CONF, section: 'schedule', values: values } ]);

			let i = 0;

			function step(rc) {
				if (rc != null && rc != 0)
					return req.reply({ ok: false, error: `uci ${calls[i - 1][0]} failed (${rc})` });

				if (i >= length(calls))
					return req.reply({ ok: true, staged: true, session: sid != null });

				const c2 = calls[i++];

				return ubus.defer('uci', c2[0], sid ? { ...c2[1], ubus_rpc_session: sid } : c2[1], (rc2) => step(rc2));
			}

			return step(null);
		}
	}
};

return { 'cortex.speedtest': methods };
