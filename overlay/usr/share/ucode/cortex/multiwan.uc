// Modified by EasyWRT on 2026-12-28; based on luci-cortex by dtechterminal.
// cortex.multiwan: Active IPv4 WAN failover with reachability probes.
//
// Failover v1 steers IPv4 traffic to the highest-priority healthy WAN and
// switches to the next healthy WAN when probes fail. IPv6 is not steered
// by this module and continues to follow interface route metrics (except
// that a member WAN with Use off rejects new forwarded IPv6 connections so
// LAN devices do not leak through an unused WAN).
//
// How IPv4 traffic is steered:
//   - every member WAN gets its own routing table (TABLE0 + index) holding
//     a copy of the default route netifd gave it in main;
//   - policy rules (RULE_PRIO..RULE_PRIO+RULE_SPAN-1, just before main at
//     32766 so external policy rules such as Tailscale at ~5270 run first):
//     connected/LAN routes from main first (suppress_prefixlength 0), then
//     per WAN: packets from its address, DNS servers of healthy enabled WANs
//     (active WAN claiming shared resolvers first), and packets carrying its
//     mark; last, everything else goes to the active WAN (or local lookup +
//     unreachable if no enabled WAN is up);
//   - nftables (table inet cortex_mwan) marks each new IPv4 connection with
//     the mark of the active WAN in MARK_MASK bits (bits 24..27, outside
//     Tailscale's 0x00ff0000 and mwan3's 0x00003f00) while preserving all
//     other ct/meta mark bits, and keeps inbound connections on the WAN
//     they arrived on.
//
// The service starts disabled by default (mode 'off'). When enabled
// (mode 'failover'), it only steers when at least two enabled member WANs
// are up, or when a member with Use off ("enabled 0") is up. Otherwise it
// tears down its rules, routes and nftables table cleanly.
//
// Pure functions only at module load (no ubus, files or processes), so they
// are unit-tested on the build host.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import { PROBE_TARGETS, has_linebreak } from 'cortex.common';

export const MODES = [ 'off', 'failover' ];
export const DEFAULT_MODE = 'off';
export const TABLE0 = 201;		/* routing table of member 0 */
export const RULE_PRIO = 32600;		/* rules use 32600..32699, just before main (32766) */
export const RULE_SPAN = 100;
export const MAX_WANS = 8;
export const MARK_SHIFT = 24;
export const MARK_MASK = 0x0f << MARK_SHIFT;	/* 0x0f000000: avoids Tailscale (0x00ff0000) & mwan3 (0x00003f00) */
export const MARK_CLEAR = 0xffffffff ^ MARK_MASK;	/* 0xf0ffffff */
export const SHARES = 100;
export const NFT_TABLE = 'cortex_mwan';

/* where the daemon keeps its state; rpcd reads STATUS_FILE */
export const RUN_DIR = '/tmp/cortex-multiwan';
export const STATUS_FILE = RUN_DIR + '/status.json';
export const APPLIED_FILE = RUN_DIR + '/applied.json';

/* health checks: hosts pinged through every enabled WAN (at most MAX_TARGETS),
 * every INTERVALS seconds; a WAN turns unhealthy after DEFAULT_DOWN failed
 * rounds in a row and healthy again after DEFAULT_UP good rounds. */
export const DEFAULT_TARGETS = PROBE_TARGETS;
export const MAX_TARGETS = 4;
export const INTERVALS = [ 5, 10, 20, 30, 60 ];
export const DEFAULT_INTERVAL = 10;
export const DEFAULT_DOWN = 3, DEFAULT_UP = 3;
export const ROUNDS_MIN = 1, ROUNDS_MAX = 10;

/* connection types eligible as failover WAN members */
export const WAN_PROTOS = [ 'dhcp', 'static', 'pppoe' ];

/* rule priorities, relative to RULE_PRIO */
const P_MAIN = 0, P_FROM = 20, P_DNS = 30, P_MARK = 50, P_LOCAL_FALLBACK = 89, P_ACTIVE = 90;

function num(v, def, lo, hi) {
	if (v == null || v == '')
		return def;

	const n = +v;

	if (type(n) != 'int' || n < lo || n > hi)
		return def;
	return n;
}

function bool(v, def) {
	if (v == null || v === '')
		return def;
	return v in [ '1', 'yes', 'on', 'true', true, 1 ];
}

export function mark_of(index) {
	return (index + 1) << MARK_SHIFT;
};

export function table_of(index) {
	return TABLE0 + index;
};

function hex(n) {
	return sprintf('0x%08x', n);
}

function valid_ip4(a) {
	if (type(a) != 'string' || has_linebreak(a))
		return false;

	const m = match(a, /^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/);

	if (!m)
		return false;
	for (let i = 1; i <= 4; i++)
		if (+m[i] > 255)
			return false;
	return true;
}

export function valid_target(a) {
	return valid_ip4(a);
};

/*
 * Settings from uci (cortex-multiwan): sections is the result of
 * cursor.get_all('cortex-multiwan') (or a test object of the same shape).
 * Returns { mode, targets, interval, down, up, wans: [{ name, index,
 * priority, enabled }] } with wans in priority order; index is the
 * member's position in the config (fixing its mark and routing table).
 */
export function parse_config(sections) {
	const s = sections ?? {};
	let main = null;
	const wans = [];

	for (let name in sort(keys(s), (a, b) => (s[a]['.index'] ?? 0) - (s[b]['.index'] ?? 0))) {
		const v = s[name];

		if (v['.type'] == 'settings' && !main)
			main = v;
		else if (v['.type'] == 'wan' && length(wans) < MAX_WANS)
			push(wans, {
				name,
				index: length(wans),
				priority: num(v.priority, length(wans) + 1, 1, 99),
				enabled: bool(v.enabled, true)
			});
	}

	main ??= {};

	let targets = filter(type(main.target) == 'array' ? main.target : (main.target ? split(main.target, /\s+/) : []), valid_target);

	if (!length(targets))
		targets = DEFAULT_TARGETS;

	return {
		mode: (main.mode in MODES) ? main.mode : DEFAULT_MODE,
		targets: slice(targets, 0, MAX_TARGETS),
		interval: num(main.interval, DEFAULT_INTERVAL, INTERVALS[0], INTERVALS[-1]),
		down: num(main.down, DEFAULT_DOWN, ROUNDS_MIN, ROUNDS_MAX),
		up: num(main.up, DEFAULT_UP, ROUNDS_MIN, ROUNDS_MAX),
		wans: sort(wans, (a, b) => a.priority - b.priority || a.index - b.index)
	};
};

/*
 * Limits and defaults sent by cortex.multiwan status to the web UI.
 */
export function limits() {
	return {
		intervals: INTERVALS,
		max_targets: MAX_TARGETS,
		default_targets: DEFAULT_TARGETS,
		down_default: DEFAULT_DOWN,
		up_default: DEFAULT_UP,
		rounds_min: ROUNDS_MIN,
		rounds_max: ROUNDS_MAX
	};
};

/* a routing table that is the main one: unset, 'main' or 254 */
export function main_table(t) {
	return t == null || t === '' || ('' + t) in [ 'main', '254' ];
};

/*
 * Can a wan-zone interface become a failover member? Only DHCP, static or
 * PPPoE interfaces that route through the main table.
 */
export function candidate(proto, ip4table) {
	return (proto in WAN_PROTOS) && main_table(ip4table);
};

/*
 * Pure conflict evaluator for external multi-WAN / policy-routing services
 * (mwan3, pbr) that also manage custom ip rules, routing tables and fwmarks.
 * state: { mwan3?: { installed, uci_enabled, init_enabled, running },
 *          pbr?:   { installed, uci_enabled, init_enabled, running } }
 */
export function detect_conflicts(state) {
	const out = [];
	const checks = [
		[ 'mwan3', 'mwan3 is installed and enabled. Disable or remove mwan3 before using EasyWRT WAN failover.' ],
		[ 'pbr', 'pbr is installed and enabled. Disable or remove pbr before using EasyWRT WAN failover.' ]
	];

	for (let c in checks) {
		const name = c[0], reason = c[1];
		const info = state?.[name];

		if (!info)
			continue;

		const installed = !!info.installed;
		const running = !!info.running;
		const active = running || (installed && (info.uci_enabled === true || (info.init_enabled && info.uci_enabled !== false)));

		if (active)
			push(out, { service: name, reason });
	}
	return out;
};

/*
 * Inspect the local system (or a test root directory) for enabled mwan3 or
 * pbr services using the supplied fs module and uci cursor.
 */
export function scan_conflicts(fs_mod, uci_cursor, root) {
	const base = root ?? '';
	const rc_entries = fs_mod.lsdir(`${base}/etc/rc.d`) ?? [];
	const has_rc = (name) => {
		for (let e in rc_entries) {
			const m = match(e, /^S[0-9]+(.+)$/);

			if (m && m[1] == name)
				return true;
		}
		return false;
	};

	const read_uci_enabled = (pkg, sec_type, def_when_present) => {
		if (!uci_cursor)
			return null;

		let loaded = false;

		try { loaded = !!uci_cursor.load(pkg); } catch (e) { loaded = false; }
		if (!loaded)
			return null;

		const all = uci_cursor.get_all(pkg);

		if (type(all) != 'object')
			return null;

		let found = false;
		let enabled = null;

		for (let k in keys(all)) {
			const s = all[k];

			if (type(s) != 'object' || s['.type'] != sec_type)
				continue;
			found = true;
			if (s.enabled != null && s.enabled !== '')
				enabled = bool(s.enabled, def_when_present);
		}
		if (!found)
			return null;
		return enabled != null ? enabled : def_when_present;
	};

	const pbr_obj_running = (obj) => {
		if (type(obj) != 'object')
			return false;
		if (bool(obj.running, false) || bool(obj.running_nft, false) ||
		    bool(obj.running_nft_file, false) || bool(obj.running_iptables, false))
			return true;
		if (type(obj.status) == 'string' && lc(trim(obj.status)) in [ 'running', 'active' ])
			return true;
		return false;
	};

	const pbr_json_running = (path) => {
		const raw = fs_mod.readfile(path);

		if (raw == null || raw === '')
			return false;

		let doc = null;

		try { doc = json(raw); } catch (e) { return false; }
		if (type(doc) != 'object')
			return false;
		return pbr_obj_running(doc) || pbr_obj_running(doc.pbr) ||
			pbr_obj_running(doc.data) || pbr_obj_running(doc.pbr?.data);
	};

	/* Stock OpenWrt mwan3 has no globals.enabled option; detect it via its
	 * rc.d enable link or running state so a disabled install does not
	 * false-positive merely because /etc/config/mwan3 exists. */
	const mwan3 = {
		installed: !!(fs_mod.access(`${base}/etc/init.d/mwan3`, 'x') || fs_mod.access(`${base}/usr/sbin/mwan3`, 'x')),
		init_enabled: has_rc('mwan3'),
		running: !!(fs_mod.stat(`${base}/var/run/mwan3track`) || fs_mod.stat(`${base}/var/run/mwan3`) || fs_mod.stat(`${base}/tmp/run/mwan3`)),
		uci_enabled: null
	};
	/* Upstream pbr writes /dev/shm/pbr.status.json even when stopped and
	 * never removes it, so inspect its JSON rather than stat()ing the path. */
	const pbr = {
		installed: !!fs_mod.access(`${base}/etc/init.d/pbr`, 'x'),
		init_enabled: has_rc('pbr'),
		running: pbr_json_running(`${base}/var/run/pbr.json`) || pbr_json_running(`${base}/dev/shm/pbr.status.json`),
		uci_enabled: read_uci_enabled('pbr', 'pbr', false)
	};

	return detect_conflicts({ mwan3, pbr });
};

/*
 * What netifd says about one interface, from `ubus call network.interface dump`:
 * { up, device, gateway, address, dns }. gateway is null for point-to-point
 * links (PPPoE).
 */
export function link_of(iface) {
	if (!iface)
		return { up: false };

	const def = filter(iface.route ?? [], (r) => r.target == '0.0.0.0' && +r.mask == 0)[0];
	const addr = (iface['ipv4-address'] ?? [])[0]?.address;
	const dev = iface.l3_device ?? iface.device;

	return {
		up: !!(iface.up && def && dev),
		device: dev,
		gateway: (def && def.nexthop && def.nexthop != '0.0.0.0') ? def.nexthop : null,
		address: addr,
		dns: filter(iface['dns-server'] ?? [], valid_ip4)
	};
};

/*
 * One health round. prev: { healthy, fails, oks } (or null for a new member);
 * ok: did any target answer through this WAN; up: is the link up.
 * A WAN turns unhealthy after cfg.down failed rounds in a row and healthy
 * again after cfg.up good ones. A new member starts healthy and a down link
 * is unhealthy immediately.
 */
export function health_step(cfg, prev, up, ok) {
	const h = prev ? { ...prev } : { healthy: true, fails: 0, oks: 0 };

	if (!up)
		return { healthy: false, fails: cfg.down, oks: 0 };

	if (ok) {
		h.oks++;
		h.fails = 0;
		if (!h.healthy && h.oks >= cfg.up)
			h.healthy = true;
	}
	else {
		h.fails++;
		h.oks = 0;
		if (h.healthy && h.fails >= cfg.down)
			h.healthy = false;
	}
	return h;
};

/*
 * Failover decision: links { name: link_of(...) }, health { name: { healthy } }.
 * Returns { steer, active, shares: [{ name, index, mark, from, to }], idle }.
 * steer is false when mode is off, or when fewer than two enabled members are
 * up and no idle member is up. When no enabled member is healthy, the up ones
 * are used anyway in priority order (probes can fail while internet works).
 */
export function decide(cfg, links, health) {
	const members = filter(cfg.wans, (w) => w.enabled);
	const up = filter(members, (w) => links[w.name]?.up);
	const idle = map(filter(cfg.wans, (w) => !w.enabled && links[w.name]?.up), (w) => w.name);

	if (cfg.mode != 'failover' || (length(up) < 2 && !length(idle)))
		return { steer: false, active: length(up) ? up[0].name : null, shares: [], idle: [] };

	if (!length(up))
		return { steer: true, active: null, shares: [], idle };

	let use = filter(up, (w) => health[w.name]?.healthy !== false);

	if (!length(use))
		use = up;

	const active = use[0];

	return {
		steer: true,
		active: active.name,
		shares: [ { name: active.name, index: active.index, mark: mark_of(active.index), from: 0, to: SHARES - 1 } ],
		idle
	};
};

function q(s) {
	return '"' + replace(s, /["\\]/g, '') + '"';
}

/*
 * Devices of idle members (decision.idle) that no member in use shares:
 * new IPv6 connections from the LAN must not leave through them.
 */
export function idle_devices(decision, members) {
	const idle = decision?.idle ?? [];
	const busy = map(filter(members, (w) => !(w.name in idle)), (w) => w.link.device);
	const out = [];

	for (let w in members)
		if ((w.name in idle) && w.link.device && !(w.link.device in busy) && !(w.link.device in out))
			push(out, w.link.device);
	return out;
};

/*
 * The nftables script for a failover decision (applied with nft -f).
 * Deletes and recreates table inet cortex_mwan atomically.
 * Preserves all ct mark and meta mark bits outside MARK_MASK (0x0f000000).
 */
export function nft_script(decision, members) {
	const lines = [ `table inet ${NFT_TABLE}`, `delete table inet ${NFT_TABLE}` ];

	if (!decision.steer)
		return join('\n', lines) + '\n';

	const shares = decision.shares ?? [];
	const mask = hex(MARK_MASK);
	const clear = hex(MARK_CLEAR);
	const restore = [];
	const inbound = [];

	for (let w in members) {
		const m = hex(mark_of(w.index));

		push(restore, `\t\tct mark and ${mask} == ${m} meta mark set meta mark and ${clear} or ${m} return`);
		push(inbound, `\t\tiifname ${q(w.link.device)} ct state new ct mark set ct mark and ${clear} or ${m} return`);
	}

	const pick = length(shares) ? [
		'\t\tfib daddr type local return',
		`\t\tct state new ct mark set ct mark and ${clear} or ${hex(shares[0].mark)}`,
		`\t\tct mark and ${mask} == ${hex(shares[0].mark)} meta mark set meta mark and ${clear} or ${hex(shares[0].mark)}`
	] : [];
	const idle = idle_devices(decision, members);

	push(lines,
		`table inet ${NFT_TABLE} {`,
		'\tchain pre {',
		'\t\ttype filter hook prerouting priority mangle + 1; policy accept;',
		'\t\tmeta nfproto != ipv4 return',
		...restore,
		...inbound,
		...pick,
		'\t}',
		'\tchain out {',
		'\t\ttype route hook output priority mangle + 1; policy accept;',
		'\t\tmeta nfproto != ipv4 return',
		...restore,
		...pick,
		'\t}');
	if (length(idle))
		push(lines,
			'\tchain unused {',
			'\t\ttype filter hook forward priority filter - 1; policy accept;',
			`\t\tmeta nfproto ipv6 oifname { ${join(', ', map(idle, q))} } ct state new reject with icmpx type admin-prohibited`,
			'\t}');
	push(lines, '}');

	return join('\n', lines) + '\n';
};

/*
 * The routing state for a decision: { routes: [[table, args...]], rules:
 * [[prio, args...]] } as BusyBox-compatible `ip` argument lists (no `oif`
 * or `not`, and `type unreachable` instead of bare `unreachable`). With no
 * enabled member up, locally-originated router traffic (`iif lo`) still uses
 * `main` while forwarded LAN packets hit `type unreachable`.
 */
export function routing(decision, members) {
	const routes = [], rules = [];

	if (!decision.steer)
		return { routes, rules };

	const idle = decision.idle ?? [];
	const act = filter(members, (w) => w.name == decision.active)[0];

	push(rules, [ RULE_PRIO + P_MAIN, 'lookup', 'main', 'suppress_prefixlength', '0' ]);

	for (let w in members) {
		const t = '' + table_of(w.index);
		const l = w.link;

		push(routes, [ t, 'default', ...(l.gateway ? [ 'via', l.gateway ] : []), 'dev', l.device, ...(l.gateway ? [ 'onlink' ] : []) ]);
		if (l.address)
			push(rules, [ RULE_PRIO + P_FROM + w.index, 'from', l.address, 'lookup', t ]);
	}

	/* Pin DNS servers only for healthy enabled WANs; let the active WAN claim
	 * any shared resolver IP first so failover never pins DNS to a dead WAN. */
	const dns_seen = {};
	const dns_order = [];

	if (act)
		push(dns_order, act);
	for (let w in members)
		if (w != act)
			push(dns_order, w);

	for (let w in dns_order) {
		if ((w.name in idle) || w.enabled === false || w.healthy === false || w.ok === false)
			continue;

		const t = '' + table_of(w.index);

		for (let d in slice(w.link?.dns ?? [], 0, 2)) {
			if (dns_seen[d])
				continue;
			dns_seen[d] = true;
			push(rules, [ RULE_PRIO + P_DNS + w.index, 'to', d, 'lookup', t ]);
		}
	}

	for (let w in members) {
		const t = '' + table_of(w.index);

		push(rules, [ RULE_PRIO + P_MARK + w.index, 'fwmark', `${hex(mark_of(w.index))}/${hex(MARK_MASK)}`, 'lookup', t ]);
	}

	if (act)
		push(rules, [ RULE_PRIO + P_ACTIVE, 'lookup', '' + table_of(act.index) ]);
	else {
		push(rules, [ RULE_PRIO + P_LOCAL_FALLBACK, 'iif', 'lo', 'lookup', 'main' ]);
		push(rules, [ RULE_PRIO + P_ACTIVE, 'type', 'unreachable' ]);
	}

	return { routes, rules };
};

function parse_fwmark(s) {
	const m = match(s ?? '', /^(0x[0-9a-fA-F]+|[0-9]+)(\/(0x[0-9a-fA-F]+|[0-9]+))?$/);

	if (!m)
		return null;
	return [ int(m[1], 0), m[3] != null && m[3] !== '' ? int(m[3], 0) : 0xffffffff ];
}

function rule_line_matches(line, rule) {
	const prio = '' + rule[0];
	const m = match(line, /^([0-9]+):[ \t]+(.+)$/);

	if (!m || m[1] != prio)
		return false;

	const body = ' ' + trim(m[2]) + ' ';
	let has_from = false;

	for (let i = 1; i < length(rule); i++) {
		const tok = '' + rule[i];

		if (tok == 'from' && i + 1 < length(rule)) {
			has_from = true;
			if (index(body, ` from ${rule[++i]} `) < 0)
				return false;
		}
		else if (tok == 'to' && i + 1 < length(rule)) {
			if (index(body, ` to ${rule[++i]} `) < 0)
				return false;
		}
		else if (tok == 'iif' && i + 1 < length(rule)) {
			if (index(body, ` iif ${rule[++i]} `) < 0)
				return false;
		}
		else if (tok == 'lookup' && i + 1 < length(rule)) {
			const tbl = '' + rule[++i];
			const ok = tbl == 'main'
				? (index(body, ' lookup main ') >= 0 || index(body, ' lookup 254 ') >= 0)
				: (index(body, ` lookup ${tbl} `) >= 0);

			if (!ok)
				return false;
		}
		else if (tok == 'suppress_prefixlength' && i + 1 < length(rule)) {
			if (index(body, ` suppress_prefixlength ${rule[++i]} `) < 0)
				return false;
		}
		else if (tok == 'fwmark' && i + 1 < length(rule)) {
			const want = parse_fwmark('' + rule[++i]);
			const fm = match(body, / fwmark ([^ ]+) /);
			const got = fm ? parse_fwmark(fm[1]) : null;

			if (!want || !got || want[0] != got[0] || want[1] != got[1])
				return false;
		}
		else if (tok == 'type' && i + 1 < length(rule)) {
			const action = '' + rule[++i];

			if (index(body, ` ${action} `) < 0)
				return false;
		}
		else if (tok == 'unreachable') {
			if (index(body, ' unreachable ') < 0)
				return false;
		}
		else {
			if (index(body, ` ${tok} `) < 0)
				return false;
		}
	}
	if (!has_from && index(body, ' from all ') < 0)
		return false;
	return true;
}

/* Does `ip -4 rule show` output currently contain `rule`? */
export function rule_in_show(show_text, rule) {
	if (type(show_text) != 'string' || type(rule) != 'array' || !length(rule))
		return false;
	for (let line in split(show_text, '\n'))
		if (rule_line_matches(trim(line), rule))
			return true;
	return false;
};

/* Does `ip -4 route show table <t>` output currently contain `route`? */
export function route_in_show(show_text, route) {
	if (type(show_text) != 'string' || type(route) != 'array' || length(route) < 4)
		return false;

	let dev = null, via = null;

	for (let i = 1; i < length(route); i++) {
		if (route[i] == 'dev' && i + 1 < length(route))
			dev = '' + route[++i];
		else if (route[i] == 'via' && i + 1 < length(route))
			via = '' + route[++i];
	}
	if (!dev)
		return false;

	for (let raw in split(show_text, '\n')) {
		const line = ' ' + trim(raw) + ' ';

		if (index(line, ' default ') != 0)
			continue;
		if (index(line, ` dev ${dev} `) < 0)
			continue;
		if (via && index(line, ` via ${via} `) < 0)
			continue;
		return true;
	}
	return false;
};

/*
 * The WANs that carry new IPv4 connections after a decision.
 */
export function carriers(decision) {
	if (!decision)
		return [];
	if (decision.steer)
		return map(decision.shares, (s) => s.name);
	return decision.active ? [ decision.active ] : [];
};

/*
 * Addresses whose conntrack entries to flush after a round: WANs that carried
 * traffic before (prev) and no longer do (now). Only valid IPv4 addresses are
 * returned (an empty write to /proc/net/nf_conntrack flushes all entries).
 */
export function flush_addresses(prev, now, addrs) {
	const out = [];

	for (let n in prev ?? [])
		if (!(n in (now ?? [])) && valid_ip4(addrs?.[n]) && !(addrs[n] in out))
			push(out, addrs[n]);
	return out;
};

/* parses busybox/iputils ping output: { ok, rtt } */
export function parse_ping(text) {
	const m = match(text ?? '', /min\/avg\/max[^=]*= *[0-9.]+\/([0-9.]+)\//);

	if (m)
		return { ok: true, rtt: +m[1] };
	return { ok: !!match(text ?? '', /[1-9][0-9]* (packets )?received/), rtt: null };
};
