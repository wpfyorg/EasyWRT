// SPDX-License-Identifier: GPL-2.0-only
// cortex.parental_adguard: AdGuard Home persistent-client DNS filtering
// sync for Parental controls profiles (easywrt-addon-parental).
//
// Security model mirrors easywrt-protection.uc:
//   - Only talks to loopback or router-bindable private IPv4 parsed from
//     /etc/adguardhome/adguardhome.yaml http.address.
//   - Only uses credentials from /etc/easywrt-protection/access.json owned by
//     uid 0 with 0700 dir / 0600 file / nlink 1 / size <= 8192 matching host+port.
//   - Dynamically loads ucode-mod-socket via loadstring so missing socket module
//     never crashes easywrt-addon-parental.
//   - Only creates, updates or deletes persistent clients prefixed with
//     "easywrt-parental:". Never touches user-created AdGuard Home clients.
//   - Best-effort: never throws; returns structured status objects.
//
// Follows OpenWrt 24.10.5 strict export function syntax.
'use strict';

import * as fs from 'fs';

export const CLIENT_PREFIX = 'easywrt-parental:';
export const CONFIG_PATH = '/etc/adguardhome/adguardhome.yaml';
export const ACCESS_DIR = '/etc/easywrt-protection';
export const ACCESS_FILE = ACCESS_DIR + '/access.json';
export const ADGUARD_BIN = '/usr/bin/AdGuardHome';
export const ADGUARD_INIT = '/etc/init.d/adguardhome';
export const STRICT_SERVICES = [
	'tiktok',
	'instagram',
	'snapchat',
	'twitch',
	'discord',
	'reddit',
	'roblox'
];

const KNOWN_ERRORS = [
	'dependency', 'listener', 'credentials', 'offline',
	'response', 'auth', 'limited', 'rejected', 'unsupported'
];

const SAFE_SEARCH_ENGINES = [
	'bing', 'duckduckgo', 'ecosia', 'google',
	'pixabay', 'yandex', 'youtube'
];

function has_ctrl(s) {
	if (type(s) != 'string') return true;
	for (let i = 0; i < length(s); i++) {
		let c = ord(s, i);
		if (c < 32 || c == 127) return true;
	}
	return false;
};

function exact_match(s, re) {
	return type(s) == 'string' && match(s, re) != null;
};

function valid_id(id) {
	return exact_match(id, /^[A-Za-z0-9][A-Za-z0-9_]{0,31}$/);
};

function normalize_mac(raw) {
	if (type(raw) != 'string')
		return null;
	for (let i = 0; i < length(raw); i++) {
		let c = ord(raw, i);
		if (c < 32 || c == 127) return null;
	}
	let s = lc(trim(raw));
	if (!match(s, /^[0-9a-f][02468ace](:[0-9a-f]{2}){5}$/) || s == '00:00:00:00:00:00')
		return null;
	return s;
};

let socket_cache = null;

function load_socket(opts) {
	if (opts && exists(opts, 'socket_mod'))
		return opts.socket_mod;
	if (socket_cache)
		return socket_cache;
	try {
		const load = loadstring("import * as socket from 'socket'; return socket;");
		const mod = type(load) == 'function' ? load() : null;
		socket_cache = type(mod) == 'object' ? mod : null;
	} catch (e) {
		socket_cache = null;
	}
	return socket_cache;
}

function normalize_error(e) {
	const msg = type(e) == 'object' ? e.message : (type(e) == 'string' ? e : '');
	return (msg in KNOWN_ERRORS) ? msg : 'response';
}

/* Only accept an RFC1918 private IPv4 address if the router can bind it locally */
function local_address(host, opts) {
	if (type(host) != 'string' || !match(host, /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/))
		return false;
	const arr = iptoarr(host);
	if (length(arr) != 4)
		return false;
	if (opts && type(opts.local_address) == 'function')
		return !!opts.local_address(host);
	const sock = load_socket(opts);
	if (!sock)
		return false;
	const s = sock.create(sock.AF_INET, sock.SOCK_DGRAM);
	if (!s)
		return false;
	const ok = s.bind(host, 0);
	s.close();
	return !!ok;
}

/*
 * Parse AdGuard Home http.address listener from YAML safely.
 * Mirrors easywrt-protection.uc: rejects legacy bind_host/bind_port,
 * accepts loopback (127.0.0.1, ::1, 0.0.0.0 -> 127.0.0.1) or bindable private IPv4.
 */
export function parse_listener(yaml, opts) {
	if (type(yaml) != 'string' || !length(yaml))
		return null;
	let in_http = false;
	let host = null;
	let port = 0;

	for (let raw_line in split(yaml, '\n')) {
		const line = replace(raw_line, /\r$/, '');
		if (match(line, /^bind_(host|port):/))
			return null;
		if (match(line, /^[^ #\t]/))
			in_http = !!match(line, /^http:[ \t]*(#.*)?$/);
		if (in_http && match(line, /^  address:/)) {
			if (port)
				return null;
			const m = match(line, /^  address:[ \t]*(.*)$/);
			let raw = trim(replace(m?.[1] ?? '', /[ \t]*#.*$/, ''));
			if (length(raw) >= 2 && (substr(raw, 0, 1) == "'" || substr(raw, 0, 1) == '"')) {
				const q = substr(raw, 0, 1);
				if (substr(raw, -1) != q)
					return null;
				raw = substr(raw, 1, length(raw) - 2);
			}
			const a = match(raw, /^([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}):([0-9]+)$/) ||
				match(raw, /^\[([0-9a-fA-F:]+)\]:([0-9]+)$/);
			if (!a)
				return null;
			host = a[1] == '0.0.0.0' ? '127.0.0.1' : a[1];
			if (host != '127.0.0.1' && host != '::1' && !local_address(host, opts))
				return null;
			if (host != '::1' && length(iptoarr(host)) != 4)
				return null;
			port = int(a[2], 10);
			if (port < 1 || port > 65535)
				return null;
		}
	}

	return port && host ? { host: host, port: port } : null;
};

export function is_installed(opts) {
	opts ??= {};
	if (type(opts.installed) == 'bool')
		return opts.installed;
	if (type(opts.api) == 'function')
		return true;
	const bin = opts.adguard_bin ?? ADGUARD_BIN;
	const init = opts.adguard_init ?? ADGUARD_INIT;
	return !!(fs.access(bin, 'x') || fs.access(init, 'x'));
};

export function read_access(opts) {
	opts ??= {};
	const dir = opts.access_dir ?? ACCESS_DIR;
	const file = opts.access_file ?? (dir + '/access.json');
	const skip_perm = opts.skip_perm_check === true;

	const dir_st = fs.lstat(dir);
	if (!dir_st || dir_st.type != 'directory')
		return null;
	if (!skip_perm && (dir_st.uid != 0 || dir_st.mode != 0o700))
		return null;

	const st = fs.lstat(file);
	if (!st || st.type != 'file' || st.nlink != 1 || st.size <= 0 || st.size > 8192)
		return null;
	if (!skip_perm && (st.uid != 0 || st.mode != 0o600))
		return null;

	let data = null;
	try {
		data = json(fs.readfile(file, 8192) ?? '');
	} catch (e) {
		data = null;
	}
	if (type(data) != 'object')
		return null;
	if (type(data.user) != 'string' || !length(data.user) || has_ctrl(data.user) || index(data.user, ':') >= 0)
		return null;
	if (type(data.password) != 'string' || !length(data.password) || has_ctrl(data.password))
		return null;
	if (length(data.user) + length(data.password) > 1024)
		return null;
	if (type(data.host) != 'string' || !length(data.host) || has_ctrl(data.host))
		return null;
	if (type(data.port) != 'int' || data.port < 1 || data.port > 65535)
		return null;

	return data;
};

/* HTTP/1.0 exchange with strict timeouts and bounded response size */
function exchange(s, wire, sock, timeout_sec) {
	const tsec = timeout_sec ?? 2;
	for (let opt in [ sock.SO_RCVTIMEO, sock.SO_SNDTIMEO ]) {
		if (!s.setopt(sock.SOL_SOCKET, opt, { sec: tsec, usec: 0 }))
			return null;
	}
	const deadline = time() + tsec + 1;
	let raw = '';
	while (length(wire)) {
		const n = s.send(wire);
		if (!n || time() > deadline)
			return null;
		wire = substr(wire, n);
	}
	while (length(raw) < 1048576 && time() <= deadline) {
		const part = s.recv(16384);
		if (part == null)
			return null;
		if (!length(part))
			return raw;
		raw += part;
	}
	return null;
}

function make_http_api(addr, creds, opts) {
	const sock = load_socket(opts);
	if (!sock)
		return null;

	const host_hdr = (addr.host == '::1' ? '[::1]' : addr.host) + ':' + addr.port;
	const auth_hdr = 'Authorization: Basic ' + b64enc(creds.user + ':' + creds.password) + '\r\n';
	const connect_ms = opts?.connect_timeout_ms ?? 500;
	const io_sec = opts?.io_timeout_sec ?? 2;

	return function(path, data, method) {
		const body = data == null ? '' : sprintf('%J', data);
		const verb = method || (data != null ? 'POST' : 'GET');
		const wire = verb + ' /control/' + path + ' HTTP/1.0\r\n'
			+ 'Host: ' + host_hdr + '\r\n'
			+ auth_hdr
			+ 'Connection: close\r\n'
			+ 'Content-Type: application/json\r\n'
			+ 'Content-Length: ' + length(body) + '\r\n\r\n'
			+ body;

		const s = sock.connect(addr.host, addr.port, { socktype: sock.SOCK_STREAM }, connect_ms);
		if (!s)
			die('offline');

		/* Never send credentials across the LAN if interface address changed */
		if (addr.host != '127.0.0.1' && addr.host != '::1' && s.sockname()?.address !== addr.host) {
			s.close();
			die('listener');
		}

		const raw = exchange(s, wire, sock, io_sec);
		s.close();
		if (!raw)
			die('response');

		const code = match(raw, /^HTTP\/1\.[01] ([0-9]{3}) /)?.[1];
		const sep = index(raw, '\r\n\r\n');
		if (code == '401' || code == '403')
			die('auth');
		if (code == '404' || code == '405')
			return null;
		if (code == '429')
			die('limited');
		if (sep < 0 || !code || substr(code, 0, 1) != '2')
			die('rejected');
		if (data != null)
			return true;

		let value = null;
		try {
			value = json(substr(raw, sep + 4));
		} catch (e) {
			value = null;
		}
		return type(value) == 'object' || (type(value) == 'array' && path == 'blocked_services/all') ? value : null;
	};
}

function resolve_connection(opts) {
	opts ??= {};
	const installed = is_installed(opts);
	if (!installed)
		return { installed: false, paired: false, api: null };

	if (type(opts.api) == 'function') {
		const paired = opts.paired === false ? false : true;
		return { installed: true, paired: paired, api: paired ? opts.api : null };
	}

	const creds = read_access(opts);
	if (!creds)
		return { installed: true, paired: false, api: null };

	const cfg_path = opts.config_path ?? CONFIG_PATH;
	const yaml = fs.readfile(cfg_path, 524288) ?? '';
	const addr = parse_listener(yaml, opts);
	if (!addr || creds.host !== addr.host || creds.port !== addr.port)
		return { installed: true, paired: false, api: null, error: 'listener' };

	const api = make_http_api(addr, creds, opts);
	if (!api)
		return { installed: true, paired: true, api: null, error: 'dependency' };

	return { installed: true, paired: true, api: api };
}

export function client_name(member_id) {
	return CLIENT_PREFIX + member_id;
};

export function is_managed_name(name) {
	return type(name) == 'string' && substr(name, 0, length(CLIENT_PREFIX)) == CLIENT_PREFIX;
};

/*
 * Intersect curated STRICT_SERVICES with AdGuard Home's /control/blocked_services/all
 * catalog when available. Handles both { blocked_services: [...] } and legacy
 * bare-array responses; falls back to STRICT_SERVICES if catalog is null/unavailable.
 */
export function resolve_strict_services(catalog) {
	let list = null;
	if (type(catalog) == 'array')
		list = catalog;
	else if (type(catalog) == 'object' && type(catalog.blocked_services) == 'array')
		list = catalog.blocked_services;

	if (!list || !length(list))
		return slice(STRICT_SERVICES);

	const known = {};
	for (let item in list) {
		if (type(item) == 'string' && length(item))
			known[item] = true;
		else if (type(item) == 'object' && type(item.id) == 'string' && length(item.id))
			known[item.id] = true;
	}

	if (!length(keys(known)))
		return slice(STRICT_SERVICES);

	return filter(STRICT_SERVICES, (id) => !!known[id]);
};

/*
 * Build the AdGuard Home persistent-client payload for a member profile,
 * or null if dns is 'off' or the member has no valid MAC addresses.
 */
export function build_client_payload(member, strict_services) {
	if (type(member) != 'object' || !valid_id(member.id))
		return null;

	const preset = member.dns == null || member.dns === '' ? 'off' : member.dns;
	if (preset == 'off' || !exact_match(preset, /^(standard|kids|strict)$/))
		return null;

	const seen = {};
	const ids = [];
	for (let raw in (type(member.macs) == 'array' ? member.macs : [])) {
		const norm = normalize_mac(raw);
		if (norm) {
			const low = lc(norm);
			if (!seen[low]) {
				seen[low] = true;
				push(ids, low);
			}
		}
	}
	if (!length(ids))
		return null;
	sort(ids);

	const base = {
		name: client_name(member.id),
		ids: ids,
		use_global_settings: false,
		filtering_enabled: true,
		safebrowsing_enabled: true,
		parental_enabled: false,
		safe_search: { enabled: false },
		use_global_blocked_services: false,
		blocked_services: [],
		blocked_services_schedule: { time_zone: 'UTC' }
	};

	if (preset == 'standard')
		return base;

	base.parental_enabled = true;
	base.safe_search = {
		enabled: true,
		bing: true,
		duckduckgo: true,
		ecosia: true,
		google: true,
		pixabay: true,
		yandex: true,
		youtube: true
	};

	if (preset == 'strict')
		base.blocked_services = type(strict_services) == 'array' ? slice(strict_services) : slice(STRICT_SERVICES);

	return base;
};

function same_str_list(a, b) {
	const aa = sort(map(type(a) == 'array' ? a : [], (x) => type(x) == 'string' ? lc(x) : ''));
	const bb = sort(map(type(b) == 'array' ? b : [], (x) => type(x) == 'string' ? lc(x) : ''));
	if (length(aa) != length(bb))
		return false;
	for (let i = 0; i < length(aa); i++) {
		if (aa[i] != bb[i])
			return false;
	}
	return true;
}

function client_matches(existing, desired) {
	if (type(existing) != 'object' || existing.name !== desired.name)
		return false;
	if (!same_str_list(existing.ids, desired.ids))
		return false;
	if (existing.use_global_settings !== desired.use_global_settings)
		return false;
	if (existing.filtering_enabled !== desired.filtering_enabled)
		return false;
	if (existing.safebrowsing_enabled !== desired.safebrowsing_enabled)
		return false;
	if (existing.parental_enabled !== desired.parental_enabled)
		return false;
	if (existing.use_global_blocked_services !== desired.use_global_blocked_services)
		return false;
	if (!same_str_list(existing.blocked_services, desired.blocked_services))
		return false;

	const ex_ss = type(existing.safe_search) == 'object' ? existing.safe_search : {};
	const de_ss = desired.safe_search;
	if (!!ex_ss.enabled !== !!de_ss.enabled)
		return false;
	if (de_ss.enabled) {
		for (let eng in SAFE_SEARCH_ENGINES) {
			if (!!ex_ss[eng] !== !!de_ss[eng])
				return false;
		}
	}

	return true;
}

function extract_clients_list(resp) {
	if (type(resp) != 'object')
		return null;
	if (exists(resp, 'clients') && resp.clients === null)
		return [];
	if (type(resp.clients) == 'array')
		return resp.clients;
	return null;
}

function drops_any_id(existing, desired) {
	const next_ids = {};
	for (let id in desired.ids)
		next_ids[lc(id)] = true;
	for (let id in (type(existing.ids) == 'array' ? existing.ids : [])) {
		if (type(id) == 'string' && !next_ids[lc(id)])
			return true;
	}
	return false;
}

/*
 * Probe AdGuard Home installation, pairing and reachability.
 * Never throws; makes zero network calls when not installed or not paired.
 */
export function probe(opts) {
	opts ??= {};
	try {
		const conn = resolve_connection(opts);
		if (!conn.installed)
			return { installed: false, paired: false, available: false };
		if (!conn.paired) {
			const out = { installed: true, paired: false, available: false };
			if (conn.error) out.error = conn.error;
			return out;
		}
		if (!conn.api)
			return { installed: true, paired: true, available: false, error: conn.error ?? 'dependency' };
		if (opts.ping === false)
			return { installed: true, paired: true, available: true };

		const st = conn.api('status');
		if (type(st) == 'object' && type(st.protection_enabled) == 'bool')
			return { installed: true, paired: true, available: true };
		return { installed: true, paired: true, available: false, error: 'unsupported' };
	} catch (e) {
		return { installed: true, paired: true, available: false, error: normalize_error(e) };
	}
};

/*
 * Reconcile EasyWRT member DNS presets into AdGuard Home persistent clients.
 * Only touches clients named "easywrt-parental:*"; strictly preserves all others.
 * Never throws or aborts callers on any error.
 */
export function sync_members(members, opts) {
	opts ??= {};
	const conn = resolve_connection(opts);
	if (!conn.installed || !conn.paired) {
		const out = {
			installed: conn.installed,
			paired: false,
			available: false,
			synced: false,
			skipped: true
		};
		if (conn.error) out.error = conn.error;
		return out;
	}
	if (!conn.api) {
		return {
			installed: true,
			paired: true,
			available: false,
			synced: false,
			error: conn.error ?? 'dependency'
		};
	}

	const api = conn.api;
	try {
		const list_resp = api('clients');
		const existing_list = extract_clients_list(list_resp);
		if (existing_list == null)
			die('unsupported');

		const managed_existing = {};
		const foreign_macs = {};
		let preserved = 0;
		for (let c in existing_list) {
			if (type(c) != 'object' || type(c.name) != 'string')
				continue;
			if (is_managed_name(c.name))
				managed_existing[c.name] = c;
			else {
				preserved++;
				for (let id in (type(c.ids) == 'array' ? c.ids : [])) {
					if (type(id) == 'string' && length(id))
						foreign_macs[lc(id)] = c.name;
				}
			}
		}

		const m_list = type(members) == 'array' ? members : [];
		let needs_strict = false;
		for (let m in m_list) {
			if (m?.dns == 'strict' && type(m.macs) == 'array' && length(m.macs) > 0) {
				needs_strict = true;
				break;
			}
		}

		let strict_services = slice(STRICT_SERVICES);
		if (needs_strict) {
			const catalog = api('blocked_services/all');
			strict_services = resolve_strict_services(catalog);
		}

		const desired = {};
		const conflicts = [];
		for (let m in m_list) {
			const payload = build_client_payload(m, strict_services);
			if (!payload)
				continue;
			const kept = [];
			for (let id in payload.ids) {
				if (exists(foreign_macs, id))
					push(conflicts, { profile: m.id, mac: id, client: foreign_macs[id] });
				else
					push(kept, id);
			}
			if (length(kept)) {
				payload.ids = kept;
				desired[payload.name] = payload;
			}
		}

		let added = 0;
		let updated = 0;
		let deleted = 0;

		/* Delete stale managed clients first so reassigned MACs do not collide */
		for (let name in sort(keys(managed_existing))) {
			if (!is_managed_name(name))
				continue;
			if (!desired[name]) {
				if (!api('clients/delete', { name: name }))
					die('rejected');
				deleted++;
			}
		}

		/* Update managed clients that drop MACs before clients that claim MACs */
		const shrinking = [];
		const growing = [];
		for (let name in sort(keys(desired))) {
			const payload = desired[name];
			if (managed_existing[name] && !client_matches(managed_existing[name], payload)) {
				if (drops_any_id(managed_existing[name], payload))
					push(shrinking, name);
				else
					push(growing, name);
			}
		}

		for (let name in shrinking) {
			if (!api('clients/update', { name: name, data: desired[name] }))
				die('rejected');
			updated++;
		}
		for (let name in growing) {
			if (!api('clients/update', { name: name, data: desired[name] }))
				die('rejected');
			updated++;
		}

		/* Add new managed clients */
		for (let name in sort(keys(desired))) {
			if (!managed_existing[name]) {
				if (!api('clients/add', desired[name]))
					die('rejected');
				added++;
			}
		}

		const out = {
			installed: true,
			paired: true,
			available: true,
			synced: length(conflicts) == 0,
			added: added,
			updated: updated,
			deleted: deleted,
			preserved: preserved
		};
		if (length(conflicts)) {
			out.error = 'conflict';
			out.conflicts = conflicts;
		}
		return out;
	} catch (e) {
		return {
			installed: true,
			paired: true,
			available: false,
			synced: false,
			error: normalize_error(e)
		};
	}
};

/*
 * Remove all EasyWRT-managed ("easywrt-parental:*") persistent clients from
 * AdGuard Home while strictly preserving every unrelated persistent client.
 * Never throws.
 */
export function cleanup_all(opts) {
	opts ??= {};
	const conn = resolve_connection(opts);
	if (!conn.installed || !conn.paired) {
		const out = {
			installed: conn.installed,
			paired: false,
			available: false,
			cleaned: false,
			skipped: true,
			deleted: 0,
			preserved: 0
		};
		if (conn.error) out.error = conn.error;
		return out;
	}
	if (!conn.api) {
		return {
			installed: true,
			paired: true,
			available: false,
			cleaned: false,
			error: conn.error ?? 'dependency',
			deleted: 0,
			preserved: 0
		};
	}

	const api = conn.api;
	let deleted = 0;
	let preserved = 0;
	try {
		const list_resp = api('clients');
		const existing_list = extract_clients_list(list_resp);
		if (existing_list == null)
			die('unsupported');

		const to_delete = [];
		for (let c in existing_list) {
			if (type(c) != 'object' || type(c.name) != 'string')
				continue;
			if (is_managed_name(c.name))
				push(to_delete, c.name);
			else
				preserved++;
		}

		for (let name in sort(to_delete)) {
			if (!is_managed_name(name))
				continue;
			if (!api('clients/delete', { name: name }))
				die('rejected');
			deleted++;
		}

		return {
			installed: true,
			paired: true,
			available: true,
			cleaned: true,
			deleted: deleted,
			preserved: preserved
		};
	} catch (e) {
		return {
			installed: true,
			paired: true,
			available: false,
			cleaned: false,
			error: normalize_error(e),
			deleted: deleted,
			preserved: preserved
		};
	}
};
