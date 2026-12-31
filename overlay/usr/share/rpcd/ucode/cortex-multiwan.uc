// Modified by EasyWRT on 2026-12-28; based on luci-cortex by dtechterminal.
// rpcd ucode plugin: object "cortex.multiwan".
//
//   status -> { running, mode, targets, interval, down, up, steering, active,
//               updated, ipv4_only, conflicts: [{ service, reason }],
//               wans: [{ name, priority, enabled, exists, up, device,
//               healthy, rtt, share }], candidates: [ names ],
//               limits: { intervals, max_targets, default_targets,
//               down_default, up_default, rounds_min, rounds_max } }
//   set { mode?, targets?, interval?, down?, up?, wans?: [{ name, enabled? }] }
//          -> { ok } | { ok: false, error, conflicts? }
//
// Refuses to enable failover when mwan3 or pbr is installed and enabled.
// Turning mode to 'off' stops and disables the daemon and tears down its
// routing rules, routing tables and nftables table cleanly.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';
import { cursor } from 'uci';
import * as mw from 'cortex.multiwan';

const CONF = 'cortex-multiwan';
const INIT = '/etc/init.d/cortex-multiwan';
const STATUS_PATH = mw.STATUS_FILE;
const ROOT = '';

function err(msg, extra) {
	return extra ? { ok: false, error: msg, ...extra } : { ok: false, error: msg };
}

function candidates(c, members) {
	const fw = c.get_all('firewall');
	const nets = [];

	for (let s in (fw ? values(fw) : [])) {
		if (s['.type'] != 'zone' || s.name != 'wan')
			continue;
		const list = type(s.network) == 'array' ? s.network : (s.network ? split(s.network, /\s+/) : []);

		for (let n in list)
			if (n && !(n in nets))
				push(nets, n);
	}

	return filter(nets, (n) => !(n in members) && n != 'loopback' &&
		c.get('network', n) == 'interface' &&
		mw.candidate(c.get('network', n, 'proto'), c.get('network', n, 'ip4table')));
}

function status() {
	const c = cursor();

	c.load(CONF);
	c.load('network');
	c.load('firewall');

	const cfg = mw.parse_config(c.get_all(CONF));
	const conflicts = mw.scan_conflicts(fs, cursor(), ROOT);
	let st = null;

	try { st = json(fs.readfile(STATUS_PATH) ?? 'null'); } catch (e) { st = null; }
	if (type(st) != 'object')
		st = {};

	const live = {};

	for (let w in st.wans ?? [])
		if (type(w) == 'object' && type(w.name) == 'string')
			live[w.name] = w;

	const updated = (type(st.updated) == 'int' || type(st.updated) == 'double') ? st.updated : null;
	const running = !!(cfg.mode != 'off' && updated && time() - updated < cfg.interval * 3 + 10);

	return {
		running,
		mode: cfg.mode,
		targets: cfg.targets,
		interval: cfg.interval,
		down: cfg.down,
		up: cfg.up,
		steering: running && !length(conflicts) ? !!st.steering : false,
		active: running && !length(conflicts) ? (st.active ?? null) : null,
		error: running && !length(conflicts) && type(st.error) == 'string' && st.error ? st.error : null,
		updated,
		ipv4_only: true,
		conflicts,
		wans: map(cfg.wans, (w) => ({
			name: w.name,
			priority: w.priority,
			enabled: w.enabled,
			exists: c.get('network', w.name) != null,
			up: live[w.name]?.up ?? false,
			device: live[w.name]?.device ?? null,
			healthy: live[w.name]?.healthy ?? null,
			rtt: live[w.name]?.rtt ?? null,
			share: running ? (live[w.name]?.share ?? 0) : 0
		})),
		candidates: candidates(c, map(cfg.wans, (w) => w.name)),
		limits: mw.limits()
	};
}

function set(req) {
	const a = req.args ?? {};
	const c = cursor();

	c.load(CONF);
	c.load('network');
	c.load('firewall');

	const cur = mw.parse_config(c.get_all(CONF));

	if (a.mode != null && a.mode !== '' && !(a.mode in mw.MODES))
		return err(`mode must be one of ${join(', ', mw.MODES)}`);

	const next_mode = (a.mode != null && a.mode !== '') ? a.mode : cur.mode;

	if (a.interval != null && a.interval !== 0 && !(+a.interval in mw.INTERVALS))
		return err(`interval must be one of ${join(', ', mw.INTERVALS)}`);
	if (a.down != null && a.down !== 0) {
		const d = +a.down;

		if (type(d) != 'int' || d < mw.ROUNDS_MIN || d > mw.ROUNDS_MAX)
			return err(`down must be between ${mw.ROUNDS_MIN} and ${mw.ROUNDS_MAX}`);
	}
	if (a.up != null && a.up !== 0) {
		const u = +a.up;

		if (type(u) != 'int' || u < mw.ROUNDS_MIN || u > mw.ROUNDS_MAX)
			return err(`up must be between ${mw.ROUNDS_MIN} and ${mw.ROUNDS_MAX}`);
	}
	if (a.targets != null && length(a.targets)) {
		if (type(a.targets) != 'array' || length(a.targets) > mw.MAX_TARGETS)
			return err(`targets: 1 to ${mw.MAX_TARGETS} IPv4 addresses`);
		for (let t in a.targets)
			if (!mw.valid_target(t))
				return err(`target ${t}: not an IPv4 address`);
	}
	if (a.wans != null) {
		if (type(a.wans) != 'array' || length(a.wans) > mw.MAX_WANS)
			return err(`wans: at most ${mw.MAX_WANS}`);

		const eligible = candidates(c, []);
		const existing_members = map(cur.wans, (w) => w.name);
		const seen = {};

		for (let w in a.wans) {
			if (type(w?.name) != 'string' || match(w.name, /[\r\n]/) || !match(w.name, /^[A-Za-z0-9_]+$/))
				return err('wans: bad interface name');
			if (seen[w.name]++)
				return err(`wans: ${w.name} twice`);
			if (w.name == 'loopback')
				return err(`wans: ${w.name} is not an eligible IPv4 WAN interface`);
			if (next_mode == 'off' && (w.name in existing_members))
				continue;
			if (c.get('network', w.name) != 'interface')
				return err(`wans: no interface ${w.name}`);
			if (!(w.name in eligible))
				return err(`wans: ${w.name} is not an eligible IPv4 WAN interface`);
		}
	}

	if (next_mode == 'failover') {
		const conflicts = mw.scan_conflicts(fs, cursor(), ROOT);

		if (length(conflicts))
			return err(conflicts[0].reason, { conflicts });
	}

	let main = null;

	c.foreach(CONF, 'settings', (s) => { main ??= s['.name']; });
	if (!main) {
		main = 'main';
		c.set(CONF, main, 'settings');
	}
	if (a.mode != null && a.mode !== '')
		c.set(CONF, main, 'mode', a.mode);
	if (a.interval != null && a.interval !== 0)
		c.set(CONF, main, 'interval', '' + a.interval);
	if (a.down != null && a.down !== 0)
		c.set(CONF, main, 'down', '' + a.down);
	if (a.up != null && a.up !== 0)
		c.set(CONF, main, 'up', '' + a.up);
	if (a.targets != null && length(a.targets))
		c.set(CONF, main, 'target', a.targets);

	if (a.wans != null) {
		const old = {};

		c.foreach(CONF, 'wan', (s) => { old[s['.name']] = s; });
		for (let n in keys(old))
			if (!length(filter(a.wans, (w) => w.name == n)))
				c.delete(CONF, n);

		let prio = 1;

		for (let w in a.wans) {
			if (!old[w.name])
				c.set(CONF, w.name, 'wan');
			c.set(CONF, w.name, 'priority', '' + prio++);
			if (w.enabled != null)
				c.set(CONF, w.name, 'enabled', w.enabled ? '1' : '0');
		}
	}

	if (!c.save(CONF) || !c.commit(CONF))
		return { ok: false, error: 'save' };
	for (let action in next_mode == 'failover' ? [ 'enable', 'restart' ] : [ 'stop', 'disable' ])
		if (system(`${INIT} ${action} >/dev/null 2>&1`) != 0)
			return { ok: false, error: action };
	return { ok: true };
}

const methods = {
	status: { call: status },
	set: { args: { mode: '', targets: [], interval: 0, down: 0, up: 0, wans: [] }, call: set }
};

return { 'cortex.multiwan': methods };
