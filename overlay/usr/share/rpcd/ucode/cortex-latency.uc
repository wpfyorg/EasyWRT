// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.
// rpcd ucode plugin: object "cortex.latency".
//
//   status                     -> { running, interval, updated, max, defaults,
//                                   intervals, tcp_port,
//                                   targets: [{ id, name, host, enabled, method,
//                                     address, probe (icmp|tcp), error, current,
//                                     avg, min, max, jitter, loss, spark: [[t, ms, loss%]],
//                                     icon: { state: ok|pending|failed|none, mtime, type } }] }
//   history { target, range: 1h|24h } -> { target, range, step, points: [[t, avg, min, max, loss%]], stats }
//   icons   { targets? }       -> { icons: { id: { uri, type, mtime, url } } }
//   set_targets { targets: [{ id?, name, host, enabled?, method? }], interval?, enabled? }
//                              -> { ok, targets } | { ok: false, error, index, field }
//   refresh_icon { target }    -> { ok, pending }
//
// status reads the file the daemon rewrites every cycle plus the config, so
// it is cheap to poll. Favicons are served as data: URIs of checked images
// (PNG, ICO, GIF, JPEG, WebP; never SVG), so nothing new is exposed on the
// web server and the browser never contacts the target sites.
// set_targets writes uci "cortex-latency" at once (no Save & Apply: nothing
// here can cut the router off) and restarts the service. Favicons are
// only fetched by explicit refresh requests.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import { readfile, stat, writefile, mkdir, access, lstat, chmod, unlink, open } from 'fs';
import { cursor } from 'uci';
import * as lat from 'cortex.latency';

const CONF = 'cortex-latency';
const RUN = lat.RUN_DIR;
const ICONS = lat.ICON_DIR;
const BIN = '/usr/sbin/cortex-latency';
const histCache = {};

function readjson(path) {
	try { return json(readfile(path) ?? 'null'); } catch (e) { return null; }
}

function alive(pid) {
	pid = +pid;

	if (!(pid > 0) || pid != int(pid))
		return false;

	const cmd = readfile(`/proc/${pid}/cmdline`);

	return cmd != null && index(cmd, 'cortex-latency') >= 0;
}

function config(c) {
	const s = c.get_all(CONF, 'settings') ?? {};
	const out = [];

	c.foreach(CONF, 'target', (t) => {
		const id = lat.valid_id(t['.name']);
		const host = lat.valid_host(t.host);

		if (!id || !host || length(out) >= lat.MAX_TARGETS)
			return;

		push(out, {
			id, name: lat.valid_name(t.name) ?? host, host, enabled: t.enabled != '0',
			method: t.method in lat.METHODS ? t.method : 'auto'
		});
	});

	return {
		enabled: s.enabled == '1',
		interval: lat.interval_of(s.interval),
		targets: out
	};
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

function icon_state(id, host) {
	const m = readjson(`${ICONS}/${id}.json`);
	const pend = run_ok() ? stat(`${RUN}/pending/${id}`) : null;

	/* a pending marker older than two minutes belongs to a killed fetch */
	if (pend && time() - pend.mtime < 120)
		return { state: 'pending', mtime: m?.ok && m.host == host ? m.time : null, type: m?.type };

	if (!m || m.host != host)
		return { state: 'none' };

	if (!m.ok)
		return { state: 'failed', error: m.error, mtime: m.time };

	return { state: 'ok', mtime: m.time, type: m.type, stale: m.stale ?? false };
}

function background(cmd) {
	system(`(${cmd}) >/dev/null 2>&1 </dev/null &`);
}

function mark_pending(ids) {
	if (!private_dir(RUN) || !private_dir(`${RUN}/pending`))
		return false;

	for (let id in ids) {
		const path = `${RUN}/pending/${id}`;
		unlink(path);
		const f = open(path, 'wx', 0o600);

		if (!f)
			return false;
		f.write('');
		f.close();
	}

	return true;
}

const methods = {
	status: {
		call: function() {
			const c = cursor();
			const cfg = config(c);
			let st = run_ok() ? readjson(`${RUN}/status.json`) : null;

			if (!st || type(st) != 'object')
				st = {};

			const ts = st.targets && type(st.targets) == 'object' ? st.targets : {};

			return {
				running: alive(st.pid ?? 0),
				enabled: cfg.enabled,
				interval: cfg.interval,
				updated: (type(st.updated) == 'int' || type(st.updated) == 'double') ? st.updated : null,
				max: lat.MAX_TARGETS,
				defaults: lat.DEFAULTS,
				intervals: lat.INTERVALS,
				tcp_port: lat.TCP_PORT,
				targets: map(cfg.targets, (t) => {
					/* the daemon's data only while it is for this host */
					const d = ts[t.id]?.host == t.host ? ts[t.id] : null;
					const s = d?.stats && type(d.stats) == 'object' ? d.stats : {};

					return {
						id: t.id, name: t.name, host: t.host, enabled: t.enabled, method: t.method,
						address: d?.address, probe: d?.method, error: d?.error,
						current: d?.last?.avg, avg: s.avg, min: s.min, max: s.max, jitter: s.jitter, loss: s.loss,
						samples: s.samples ?? 0, last: d?.last?.t,
						spark: type(d?.spark) == 'array' ? d.spark : [],
						icon: icon_state(t.id, t.host)
					};
				})
			};
		}
	},

	history: {
		args: { target: '', range: '' },
		call: function(req) {
			const id = lat.valid_id(req.args?.target);
			const range = req.args?.range ?? '1h';

			if (!id)
				return { error: 'target must be a target id' };

			if (!(range in [ '1h', '24h' ]))
				return { error: 'range must be 1h or 24h' };

			const host = lat.valid_host(cursor().get(CONF, id, 'host'));

			if (!host)
				return { error: 'no such target' };

			const span = range == '1h' ? 3600 : 86400;
			/* 24 h is drawn in 5-minute points and takes about 0.4 s to
			   build on a router: reuse it for one point's length (the
			   Latency widget already refreshes it at most every 5 min) */
			const hit = histCache[id];
			if (range == '24h' && hit?.host == host && time() - hit.at < 300 && time() >= hit.at)
				return hit.value;

			const recs = run_ok() ? lat.hist_read(`${RUN}/hist/${id}`, host, time() - span) : [];
			const step = range == '1h' ? 0 : 300;
			const value = { target: id, range, step: step || 60, points: lat.series(recs, step), stats: lat.stats(recs) };

			if (range == '24h')
				histCache[id] = { at: time(), host, value };

			return value;
		}
	},

	icons: {
		args: { targets: [] },
		call: function(req) {
			const want = req.args?.targets;
			const c = cursor();
			const out = {};

			for (let t in config(c).targets) {
				if (type(want) == 'array' && length(want) && !(t.id in want))
					continue;

				const m = readjson(`${ICONS}/${t.id}.json`);

				if (!m?.ok || m.host != t.host)
					continue;

				const uri = lat.data_uri(readfile(`${ICONS}/${t.id}.img`, lat.ICON_MAX + 1));

				if (uri)
					out[t.id] = { uri, type: m.type, mtime: m.time, url: m.url };
			}

			return { icons: out };
		}
	},

	set_targets: {
		args: { targets: [], interval: 0, enabled: false },
		call: function(req) {
			const a = req.args && type(req.args) == 'object' ? req.args : {};
			const v = lat.check_targets(a.targets);
			const rawIv = a.interval;
			let iv = null;

			if (v.error)
				return { ok: false, error: v.message, index: v.index, field: v.field };

			if (rawIv != null && rawIv !== '' && rawIv !== 0 && rawIv !== '0') {
				iv = lat.check_interval(rawIv);

				if (iv == null)
					return { ok: false, error: `interval must be one of ${join(', ', lat.INTERVALS)} seconds`, field: 'interval' };
			}

			const hasEnabled = a.enabled != null;
			const enabled = a.enabled === true || a.enabled == 1 || a.enabled == '1' || a.enabled == 'true';
			const c = cursor();
			const old = {};

			c.foreach(CONF, 'target', (s) => { old[s['.name']] = true; });

			if (c.get(CONF, 'settings') == null)
				c.set(CONF, 'settings', 'settings');

			if (hasEnabled)
				c.set(CONF, 'settings', 'enabled', enabled ? '1' : '0');

			if (iv != null)
				c.set(CONF, 'settings', 'interval', `${iv}`);

			/* rewrite the target sections in the new order */
			for (let id in keys(old))
				c.delete(CONF, id);

			for (let t in v.targets) {
				c.set(CONF, t.id, 'target');
				c.set(CONF, t.id, 'name', t.name);
				c.set(CONF, t.id, 'host', t.host);
				c.set(CONF, t.id, 'enabled', t.enabled ? '1' : '0');
				c.set(CONF, t.id, 'method', t.method);
			}

			if (!c.commit(CONF))
				return { ok: false, error: 'could not save the configuration' };

			/* not over ubus: rc is served by this rpcd, which is busy right here */
			background('/etc/init.d/cortex-latency restart');

			return { ok: true, targets: v.targets, fetching: [] };
		}
	},

	refresh_icon: {
		args: { target: '' },
		call: function(req) {
			const id = lat.valid_id(req.args?.target);
			const c = cursor();

			if (!id || c.get(CONF, id) != 'target' || !lat.valid_host(c.get(CONF, id, 'host')))
				return { ok: false, error: 'no such target' };

			if (!access(BIN, 'x'))
				return { ok: false, error: 'the latency helper is unavailable' };

			if (!mark_pending([ id ]))
				return { ok: false, error: 'storage' };
			background(`${BIN} icons --no-http --force ${id} --quiet 1`);

			return { ok: true, pending: true };
		}
	}
};

return { 'cortex.latency': methods };
