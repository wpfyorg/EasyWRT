// Modified by EasyWRT on 2026-12-28.
// cortex.lldp: read-only LLDP neighbor discovery via lldpcli.
// Never installs or starts lldpd; returns available=false when lldpcli is absent.
// Licensed to the public under the Apache License 2.0.
'use strict';

import { access, mkstemp, stat } from 'fs';
import { valid_netdev } from 'cortex.netdev';

export const LLDPCLI_PATHS = [ '/usr/sbin/lldpcli', '/usr/bin/lldpcli' ];

const MAX_LINES = 4096;
const MAX_BYTES = 262144;
const MAX_PORTS = 64;
const MAX_NEIGHBORS_PER_PORT = 8;
const MAX_MGMT_IPS = 8;
const MAX_CAPABILITIES = 16;

function as_array(v) {
	if (type(v) == 'array') return v;
	if (v != null) return [ v ];
	return [];
}

function extract_str(v) {
	if (type(v) == 'array')
		v = v[0];
	if (type(v) == 'object')
		v = v.value;
	if (type(v) == 'string')
		return v;
	if (type(v) == 'int' || type(v) == 'double')
		return `${v}`;
	return '';
}

export function sanitize_text(s, max_len) {
	if (type(s) != 'string')
		return '';
	s = join('', split(s, '\x00'));
	s = replace(s, /[\r\n\t]+/g, ' ');
	s = replace(s, /[\x01-\x1f\x7f]+/g, '');
	s = trim(s);
	if (max_len > 0 && length(s) > max_len)
		s = trim(substr(s, 0, max_len));
	return s;
};

function is_named_chassis_wrapper(obj) {
	const ks = keys(obj);
	if (length(ks) != 1)
		return false;
	const k = ks[0];
	const v = obj[k];
	if (type(v) != 'object')
		return false;
	if (k == 'id' && ('value' in v) && !('id' in v || 'descr' in v || 'mgmt-ip' in v || 'capability' in v))
		return false;
	if (k == 'capability' && ('type' in v) && ('enabled' in v))
		return false;
	if ((k == 'name' || k == 'descr' || k == 'mgmt-ip') && ('value' in v))
		return false;
	return true;
}

function parse_neighbor(body) {
	if (type(body) != 'object')
		return null;

	let chassis = as_array(body.chassis)[0];
	let sysname = '';
	if (type(chassis) == 'object') {
		if (is_named_chassis_wrapper(chassis)) {
			const k = keys(chassis)[0];
			sysname = sanitize_text(k, 128);
			chassis = chassis[k];
		} else {
			sysname = sanitize_text(extract_str(chassis.name), 128);
		}
	} else {
		chassis = {};
	}

	const sysdescr = sanitize_text(extract_str(chassis.descr), 256);
	const chassis_id = sanitize_text(extract_str(chassis.id), 128);

	const mgmt_ips = [];
	const seen_ip = {};
	for (let item in as_array(chassis['mgmt-ip'])) {
		if (length(mgmt_ips) >= MAX_MGMT_IPS)
			break;
		const ip = sanitize_text(extract_str(item), 64);
		if (!ip || seen_ip[ip])
			continue;
		seen_ip[ip] = true;
		push(mgmt_ips, ip);
	}

	const capabilities = [];
	const seen_cap = {};
	for (let cap in as_array(chassis.capability)) {
		if (length(capabilities) >= MAX_CAPABILITIES)
			break;
		if (type(cap) != 'object')
			continue;
		if (cap.enabled !== true && cap.enabled !== 'on' && cap.enabled !== 'true')
			continue;
		const name = sanitize_text(extract_str(cap.type), 32);
		if (!name || seen_cap[name])
			continue;
		seen_cap[name] = true;
		push(capabilities, name);
	}

	const port = as_array(body.port)[0];
	const port_id = type(port) == 'object' ? sanitize_text(extract_str(port.id), 128) : '';
	const port_desc = type(port) == 'object' ? sanitize_text(extract_str(port.descr), 128) : '';

	if (!sysname && !sysdescr && !chassis_id && !port_id && !port_desc && !length(mgmt_ips) && !length(capabilities))
		return null;

	return {
		sysname,
		sysdescr,
		chassis_id,
		port_id,
		port_desc,
		mgmt_ips,
		capabilities
	};
}

function add_neighbor(out, ifname, body) {
	if (!valid_netdev(ifname))
		return;
	const item = parse_neighbor(body);
	if (!item)
		return;
	if (!out[ifname]) {
		if (length(keys(out)) >= MAX_PORTS)
			return;
		out[ifname] = [];
	}
	if (length(out[ifname]) < MAX_NEIGHBORS_PER_PORT)
		push(out[ifname], item);
}

export function parse_lldp(raw) {
	if (type(raw) != 'string' || !length(trim(raw)))
		return null;
	let data;
	try {
		data = json(raw);
	} catch (e) {
		return null;
	}
	if (type(data) != 'object' || !('lldp' in data) || (type(data.lldp) != 'object' && type(data.lldp) != 'array'))
		return null;

	const out = {};
	for (let root in as_array(data.lldp)) {
		if (type(root) != 'object')
			continue;
		for (let entry in as_array(root.interface)) {
			if (type(entry) != 'object')
				continue;
			if (type(entry.name) == 'string') {
				add_neighbor(out, entry.name, entry);
			} else {
				for (let ifname, body in entry) {
					for (let rec in as_array(body))
						add_neighbor(out, ifname, rec);
				}
			}
		}
	}
	return out;
};

export function find_lldpcli(paths) {
	const list = type(paths) == 'array' ? paths : LLDPCLI_PATHS;
	for (let p in list) {
		if (type(p) == 'string' && length(p) && stat(p)?.type == 'file' && access(p, 'x'))
			return p;
	}
	return null;
};

function run_lldpcli(bin) {
	// An anonymous file lets system() enforce the deadline even when lldpd never replies.
	const file = mkstemp();
	if (!file) return null;
	const path = (access('/proc/self/fd') ? '/proc/self/fd/' : '/dev/fd/') + file.fileno();
	const cmd = 'ulimit -f 513 && exec "$1" -f json show neighbors >"$2" 2>/dev/null';
	const rc = system([ '/bin/sh', '-c', cmd, 'lldp', bin, path ], 2000);
	file.seek(0);
	const out = file.read(MAX_BYTES + 1) || '';
	file.close();
	return { rc, out, truncated: length(out) > MAX_BYTES || length(split(rtrim(out), '\n', MAX_LINES + 1)) > MAX_LINES };
}

export function query_lldp(paths, run) {
	const bin = find_lldpcli(paths);
	if (!bin)
		return { available: false, neighbors: {} };
	const r = type(run) == 'function' ? run(bin) : run_lldpcli(bin);
	if (!r || r.rc != 0 || r.truncated)
		return { available: false, neighbors: {} };
	const parsed = parse_lldp(r.out);
	if (parsed == null)
		return { available: false, neighbors: {} };
	return { available: true, neighbors: parsed };
};
