// SPDX-License-Identifier: GPL-2.0-only
// cortex.wol: Wake-on-LAN helper using etherwake when already installed.
'use strict';

import * as fs from 'fs';

export const DEFAULT_BINS = [ '/usr/bin/etherwake', '/usr/sbin/etherwake' ];

const NON_LAN_PROTOS = {
	pppoe: true, ppp: true, pppoa: true, l2tp: true, pptp: true,
	qmi: true, mbim: true, ncm: true, '3g': true, '4g': true,
	wwan: true, modemmanager: true, wireguard: true, openvpn: true,
	gre: true, grev6: true, gretap: true, ipip: true, sit: true,
	'6in4': true, '6to4': true, '6rd': true, dslite: true,
	xfrm: true, vxlan: true, none: true, relay: true
};

function list_values(v) {
	if (type(v) == 'array')
		return filter(v, (x) => type(x) == 'string' && length(trim(x)) > 0);
	if (type(v) == 'string')
		return filter(split(trim(v), /\s+/), (x) => length(x) > 0);
	return [];
}

function is_executable(path, opts) {
	const st_fn = opts?.stat ?? fs.stat;
	const acc_fn = opts?.access;
	try {
		const st = st_fn(path);
		if (!st || st.type != 'file') return false;
		if (st.mode != null && !(st.mode & 0o111)) return false;
		if (acc_fn) return !!acc_fn(path, 'x');
		if (opts?.stat) return true;
		return !!fs.access(path, 'x');
	} catch (e) {
		return false;
	}
}

export function find_binary(opts) {
	const bins = opts?.bins ?? DEFAULT_BINS;
	for (let p in bins) {
		if (type(p) == 'string' && is_executable(p, opts))
			return p;
	}
	return null;
};

export function status(opts) {
	return { available: find_binary(opts) != null };
};

export function normalize_mac(raw) {
	if (type(raw) != 'string' || length(raw) != 17 || index(raw, "\x00") >= 0)
		return null;
	if (!match(raw, /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/))
		return null;
	const mac = lc(raw);
	if (mac == '00:00:00:00:00:00' || mac == 'ff:ff:ff:ff:ff:ff')
		return null;
	if ((hex(substr(mac, 0, 2)) & 1) != 0)
		return null;
	return mac;
};

function iface_devices(name, s) {
	if (type(s) != 'object') return [];
	if (s.type == 'bridge')
		return [ `br-${name}` ];
	return [ ...list_values(s.device), ...list_values(s.ifname) ];
}

function is_wan_name(name) {
	return match(lc(name), /^(wan|wwan|usbwan|pppoe|gpon|modem)/) != null;
}

function is_wan_dev_name(dev) {
	return match(lc(dev), /^(wan|wwan|usbwan|pppoe-|ppp-|br-wan)/) != null;
}

function is_non_lan_dev_name(dev) {
	return lc(dev) == 'lo' || is_wan_dev_name(dev) ||
		match(lc(dev), /^(wg|tun|tap|tailscale|docker|sit|gre|ip6tnl|ifb|imq|dummy)/) != null;
}

function read_uci_topology(opts) {
	const out = { loaded: false, lan_dev: null, lan_devs: {}, wan_devs: {} };
	let cur = opts?.uci;
	if (!cur) {
		try { cur = require('uci').cursor(); } catch (e) { cur = null; }
	}
	if (!cur) {
		try {
			const load = loadstring("import * as u from 'uci'; return u;");
			const mod = type(load) == 'function' ? load() : null;
			if (type(mod) == 'object' && type(mod.cursor) == 'function')
				cur = mod.cursor();
		} catch (e) { cur = null; }
	}
	if (!cur) return out;

	const nets = {};
	const devs = {};
	try {
		cur.foreach('network', 'interface', (s) => {
			if (type(s) != 'object' || type(s['.name']) != 'string') return;
			nets[s['.name']] = s;
		});
	} catch (e) {}
	try {
		cur.foreach('network', 'device', (d) => {
			if (type(d) != 'object' || type(d.name) != 'string' || !length(d.name)) return;
			devs[d.name] = d;
		});
	} catch (e) {}

	if (!nets['lan']) {
		try {
			const lan = cur.get_all('network', 'lan');
			if (type(lan) == 'object')
				nets['lan'] = lan;
		} catch (e) {}
	}

	if (length(keys(nets)) == 0)
		return out;
	out.loaded = true;

	const wan_nets = {};
	const lan_zone_nets = {};
	try {
		cur.foreach('firewall', 'zone', (z) => {
			if (type(z) != 'object') return;
			const zname = lc(type(z.name) == 'string' ? z.name : '');
			if (zname == 'wan' || match(zname, /^(wan|wwan)/) || (z.masq == '1' && zname != 'lan')) {
				for (let n in list_values(z.network))
					wan_nets[n] = true;
			} else if (zname == 'lan' || match(zname, /^lan/)) {
				for (let n in list_values(z.network))
					lan_zone_nets[n] = true;
			}
		});
	} catch (e) {}

	function alias_target(s) {
		const raw = [ ...list_values(s?.device), ...list_values(s?.ifname) ];
		if (length(raw) == 1 && substr(raw[0], 0, 1) == '@')
			return substr(raw[0], 1);
		return null;
	}

	function is_wan_net(name, depth) {
		if (depth > 4 || type(name) != 'string' || !length(name) || name == 'loopback')
			return false;
		if (wan_nets[name]) return true;
		if (is_wan_name(name)) return true;
		const s = nets[name];
		if (!s) return false;
		const target = alias_target(s);
		if (target)
			return is_wan_net(target, depth + 1);
		const proto = lc(type(s.proto) == 'string' ? s.proto : '');
		if (NON_LAN_PROTOS[proto])
			return true;
		if (name == 'lan' || lan_zone_nets[name])
			return false;
		if (proto == 'dhcp' || proto == 'dhcpv6')
			return true;
		if (proto == 'static' && (length(trim(s.gateway ?? '')) > 0 || length(trim(s.ip6gw ?? '')) > 0))
			return true;
		return false;
	}

	for (let name in keys(nets)) {
		if (is_wan_net(name, 0))
			wan_nets[name] = true;
	}

	function add_wan_dev(d) {
		if (type(d) != 'string' || !length(d)) return;
		out.wan_devs[d] = true;
		const dev = devs[d];
		if (type(dev) == 'object' && dev.type == 'bridge') {
			for (let p in list_values(dev.ports))
				out.wan_devs[p] = true;
		}
	}

	function add_wan_devs(net_name, depth) {
		if (depth > 4 || type(net_name) != 'string' || !length(net_name)) return;
		out.wan_devs[net_name] = true;
		const s = nets[net_name];
		if (!s) return;
		const proto = lc(type(s.proto) == 'string' ? s.proto : '');
		if (proto == 'pppoe' || proto == 'ppp') {
			out.wan_devs[`pppoe-${net_name}`] = true;
			out.wan_devs[`ppp-${net_name}`] = true;
		}
		if (s.type == 'bridge')
			add_wan_dev(`br-${net_name}`);
		for (let d in [ ...list_values(s.device), ...list_values(s.ifname) ]) {
			if (substr(d, 0, 1) == '@') {
				const target = substr(d, 1);
				if (target != 'lan' || wan_nets['lan'])
					add_wan_devs(target, depth + 1);
			} else {
				add_wan_dev(d);
			}
		}
	}

	for (let name in keys(wan_nets))
		add_wan_devs(name, 0);

	let default_net = 'lan';
	for (let depth = 0; depth < 4; depth++) {
		const s = nets[default_net];
		const target = alias_target(s);
		if (!target || s.type == 'bridge' || s.disabled == '1' || wan_nets[default_net]) break;
		default_net = target;
	}

	for (let name, s in nets) {
		if (name == 'loopback' || s.disabled == '1' || wan_nets[name])
			continue;
		const proto = lc(type(s.proto) == 'string' ? s.proto : '');
		if (NON_LAN_PROTOS[proto])
			continue;
		if (proto != '' && proto != 'static' && name != 'lan' && !lan_zone_nets[name])
			continue;
		for (let d in iface_devices(name, s)) {
			if (substr(d, 0, 1) == '@') continue;
			if (out.wan_devs[d] || is_non_lan_dev_name(d)) continue;
			out.lan_devs[d] = true;
			if (name == default_net && !out.lan_dev)
				out.lan_dev = d;
		}
	}

	return out;
}

export function resolve_iface(raw_iface, opts) {
	const topo = read_uci_topology(opts);
	let iface;
	if (raw_iface == null || raw_iface == '') {
		iface = topo.lan_dev ?? 'br-lan';
	} else {
		if (type(raw_iface) != 'string')
			return { ok: false, error: 'Invalid interface name.' };
		iface = raw_iface;
	}

	if (index(iface, "\x00") >= 0 || index(iface, '..') >= 0)
		return { ok: false, error: 'Invalid interface name.' };
	const m = match(iface, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/);
	if (!m || m[0] != iface)
		return { ok: false, error: 'Invalid interface name.' };
	if (lc(iface) == 'lo')
		return { ok: false, error: 'Loopback interface is not allowed.' };
	if (topo.wan_devs[iface] || is_wan_dev_name(iface))
		return { ok: false, error: 'WAN interface is not allowed.' };
	if (topo.loaded) {
		if (!topo.lan_devs[iface])
			return { ok: false, error: 'Interface is not an allowed LAN interface.' };
	} else if (iface != 'br-lan') {
		return { ok: false, error: 'Interface is not an allowed LAN interface.' };
	}

	const sys_net = opts?.sys_net ?? '/sys/class/net';
	const st_fn = opts?.stat ?? fs.stat;
	let st = null;
	try { st = st_fn(`${sys_net}/${iface}`); } catch (e) { st = null; }
	if (!st || (st.type != null && st.type != 'directory'))
		return { ok: false, error: 'Interface does not exist.' };

	return { ok: true, iface };
};

export function wake(args, opts) {
	const bin = find_binary(opts);
	if (!bin)
		return { ok: false, error: 'Wake-on-LAN (etherwake) is not installed.' };

	const mac = normalize_mac(args?.mac);
	if (!mac)
		return { ok: false, error: 'Invalid MAC address.' };

	const resolved = resolve_iface(args?.iface, opts);
	if (!resolved.ok)
		return { ok: false, error: resolved.error };

	const run = opts?.system ?? system;
	let rc = -1;
	try {
		rc = run([ bin, '-i', resolved.iface, mac ]);
	} catch (e) {
		return { ok: false, error: 'Failed to send Wake-on-LAN packet.' };
	}

	if (type(rc) != 'int' || rc != 0)
		return { ok: false, error: 'Failed to send Wake-on-LAN packet.' };

	return { ok: true, mac, iface: resolved.iface };
};
