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
export const ADGUARD_BIN = '/usr/bin/AdGuardHome';
export const ADGUARD_INIT = '/etc/init.d/adguardhome';
export const DHCP_CONFIG = '/etc/config/dhcp';
export const LEASE_PATHS = [ '/tmp/dhcp.leases', '/tmp/odhcpd.leases', '/var/lib/odhcpd/dhcp.leases', '/tmp/hosts/odhcpd' ];
export const IP_BIN = '/sbin/ip';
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
function catalog_known(catalog) {
	let list = null;
	if (type(catalog) == 'array')
		list = catalog;
	else if (type(catalog) == 'object' && type(catalog.blocked_services) == 'array')
		list = catalog.blocked_services;
	if (!list || !length(list))
		return null;
	const known = {};
	for (let item in list) {
		if (type(item) == 'string' && length(item))
			known[item] = true;
		else if (type(item) == 'object' && type(item.id) == 'string' && length(item.id))
			known[item.id] = true;
	}
	return length(keys(known)) ? known : null;
};

export function resolve_strict_services(catalog) {
	const known = catalog_known(catalog);
	if (!known)
		return slice(STRICT_SERVICES);
	return filter(STRICT_SERVICES, (id) => !!known[id]);
};

export function filter_services(services, catalog) {
	const out = [];
	const seen = {};
	const known = catalog_known(catalog);
	for (let raw in (type(services) == 'array' ? services : [])) {
		if (type(raw) != 'string' || !length(raw))
			continue;
		const id = lc(trim(raw));
		if (!id || seen[id] || (known && !known[id]))
			continue;
		seen[id] = true;
		push(out, id);
	}
	return out;
};

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
};

function run_cmd(cmd) {
	try {
		const p = fs.popen(cmd, 'r');
		if (!p) return '';
		const out = p.read('all') ?? '';
		p.close();
		return out;
	} catch (e) {
		return '';
	}
};

/* Normalize a unicast LAN IPv4/IPv6 address; reject MACs and unroutable ranges. */
export function normalize_ip(raw) {
	if (type(raw) != 'string')
		return null;
	let s = lc(trim(raw));
	if (!length(s))
		return null;
	if (match(s, /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/))
		return null;
	const pct = index(s, '%');
	if (pct >= 0)
		s = substr(s, 0, pct);
	const arr = iptoarr(s);
	if (!arr)
		return null;
	let canon = arrtoip(arr);
	if (!canon)
		return null;
	canon = lc(canon);
	if (length(arr) == 4) {
		if (arr[0] == 0 || arr[0] == 127 || arr[0] >= 224)
			return null;
		if (arr[0] == 169 && arr[1] == 254)
			return null;
		if (arr[0] == 255 && arr[1] == 255 && arr[2] == 255 && arr[3] == 255)
			return null;
		return canon;
	}
	if (length(arr) == 16) {
		let zero = true;
		for (let i = 0; i < 16; i++) if (arr[i] != 0) zero = false;
		if (zero)
			return null;
		let loop = true;
		for (let i = 0; i < 15; i++) if (arr[i] != 0) loop = false;
		if (loop && arr[15] == 1)
			return null;
		if (arr[0] == 0xfe && (arr[1] & 0xc0) == 0x80)
			return null;
		if (arr[0] == 0xff)
			return null;
		return canon;
	}
	return null;
};

function parse_uci_sections(text) {
	const sections = [];
	let cur = null;
	for (let raw in split(text ?? '', '\n')) {
		const line = trim(raw);
		if (!length(line) || substr(line, 0, 1) == '#')
			continue;
		const m = match(line, /^config[ \t]+([A-Za-z0-9_-]+)([ \t]+'?([^' \t]+)'?)?/);
		if (m) {
			cur = { type: m[1], name: m[3] ?? null, options: {} };
			push(sections, cur);
			continue;
		}
		if (!cur)
			continue;
		const o = match(line, /^(option|list)[ \t]+([A-Za-z0-9_-]+)[ \t]+(.*)$/);
		if (!o)
			continue;
		let val = trim(o[3]);
		if (length(val) >= 2 && ((substr(val, 0, 1) == "'" && substr(val, length(val) - 1) == "'") || (substr(val, 0, 1) == '"' && substr(val, length(val) - 1) == '"')))
			val = substr(val, 1, length(val) - 2);
		if (!exists(cur.options, o[2]))
			cur.options[o[2]] = [];
		push(cur.options[o[2]], val);
	}
	return sections;
};

function option_one(section, key) {
	if (type(section) != 'object' || type(section.options) != 'object')
		return null;
	const v = section.options[key];
	return type(v) == 'array' && length(v) ? v[0] : null;
};

function parse_dnsmasq_server(value) {
	if (type(value) != 'string')
		return null;
	let v = trim(value);
	if (!length(v))
		return null;
	if (substr(v, 0, 1) == '/') {
		const slash = rindex(v, '/');
		if (slash < 0)
			return null;
		v = substr(v, slash + 1);
	}
	if (!length(v))
		return null;
	if (match(v, /^\[[^]]+\](#|:)[0-9]+$/)) {
		const close = index(v, ']');
		const host = lc(substr(v, 1, close - 1));
		const port = int(substr(v, close + 2), 10);
		return { host: host, port: port > 0 && port < 65536 ? port : 53 };
	}
	if (match(v, /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(#|:)[0-9]+$/)) {
		const sep = index(v, '#') >= 0 ? index(v, '#') : index(v, ':');
		const port = int(substr(v, sep + 1), 10);
		return { host: substr(v, 0, sep), port: port > 0 && port < 65536 ? port : 53 };
	}
	if (match(v, /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/))
		return { host: v, port: 53 };
	const v6 = match(v, /^([0-9A-Fa-f:]*:[0-9A-Fa-f:.]*)(#([0-9]+))?$/);
	if (v6 && iptoarr(v6[1])) {
		const port = v6[3] ? int(v6[3], 10) : 53;
		return { host: lc(v6[1]), port: port > 0 && port < 65536 ? port : 53 };
	}
	if (v == 'localhost')
		return { host: 'localhost', port: 53 };
	return null;
};

function parse_adguard_dns_port(yaml) {
	if (type(yaml) != 'string')
		return 53;
	let in_dns = false;
	for (let raw in split(yaml, '\n')) {
		const line = replace(raw, /\r$/, '');
		if (match(line, /^[^ #\t]/))
			in_dns = !!match(line, /^dns:[ \t]*(#.*)?$/);
		if (in_dns) {
			const m = match(line, /^  port:[ \t]*([0-9]+)/);
			if (m) {
				const p = int(m[1], 10);
				if (p > 0 && p < 65536)
					return p;
			}
		}
	}
	return 53;
};

function loopback_host(host) {
	return host == '127.0.0.1' || host == '::1' || host == 'localhost';
};

function add_mac_addr(map, mac, ip) {
	const m = normalize_mac(mac);
	const a = normalize_ip(ip);
	if (!m || !a)
		return;
	if (!exists(map, m))
		map[m] = {};
	map[m][a] = true;
};

export function read_lease_map(opts) {
	opts ??= {};
	const paths = type(opts.lease_paths) == 'array' ? opts.lease_paths : LEASE_PATHS;
	const map = {};
	const now = time();
	for (let path in paths) {
		let text = '';
		try {
			text = fs.readfile(path, 262144) ?? '';
		} catch (e) {
			continue;
		}
		if (!length(text))
			continue;
		const trimmed = trim(text);
		const first = substr(trimmed, 0, 1);
		if (first == '{' || first == '[') {
			let data = null;
			try { data = json(trimmed); } catch (e) { data = null; }
			if (data) {
				let list = type(data) == 'array' ? data : (type(data.leases) == 'array' ? data.leases : []);
				for (let item in list) {
					if (type(item) != 'object')
						continue;
					const mac = item.mac ?? item.macaddr ?? item.hwaddr ?? item.lladdr;
					if (!mac)
						continue;
					const vals = [ item.ip, item.ipaddr, item.address, item.ipv6 ];
					if (type(item.ips) == 'array')
						for (let a in item.ips) push(vals, a);
					if (type(item.ipv6) == 'array')
						for (let a in item.ipv6) push(vals, a);
					for (let a in vals) {
						if (type(a) == 'string')
							add_mac_addr(map, mac, a);
					}
				}
				continue;
			}
		}
		for (let raw in split(text, '\n')) {
			const line = trim(raw);
			if (!length(line) || substr(line, 0, 1) == '#')
				continue;
			const tok = split(line, /[ \t]+/);
			if (match(tok[0] ?? '', /^[0-9]+$/) && int(tok[0], 10) > 0 && int(tok[0], 10) < now)
				continue;
			let mac = null;
			for (let t in tok) {
				const m = normalize_mac(t);
				if (m) { mac = m; break; }
			}
			if (!mac)
				continue;
			for (let t in tok) {
				const a = normalize_ip(t);
				if (a)
					add_mac_addr(map, mac, a);
			}
		}
	}
	return map;
};

export function read_neigh_map(opts) {
	opts ??= {};
	let text = '';
	if (opts.neigh_path != null) {
		try { text = fs.readfile(opts.neigh_path, 262144) ?? ''; } catch (e) { text = ''; }
	} else {
		text = run_cmd(shq(opts.ip_bin ?? IP_BIN) + ' neigh show 2>/dev/null');
	}
	const map = {};
	const filter = type(opts.lan_devices) == 'array';
	const devices = {};
	if (filter)
		for (let d in opts.lan_devices) if (type(d) == 'string') devices[d] = true;
	for (let raw in split(text, '\n')) {
		const line = trim(raw);
		if (!length(line))
			continue;
		const tok = split(line, /[ \t]+/);
		if (!length(tok))
			continue;
		const addr = normalize_ip(tok[0]);
		if (!addr)
			continue;
		let mac = null;
		let dev = null;
		let failed = false;
		for (let i = 0; i < length(tok); i++) {
			if (tok[i] == 'lladdr' && i + 1 < length(tok))
				mac = normalize_mac(tok[i + 1]);
			else if (tok[i] == 'dev' && i + 1 < length(tok))
				dev = tok[i + 1];
			else if (tok[i] == 'FAILED')
				failed = true;
		}
		if (failed || !mac)
			continue;
		if (filter && (!dev || !exists(devices, dev)))
			continue;
		add_mac_addr(map, mac, addr);
	}
	return map;
};

export function read_router_addrs(opts) {
	opts ??= {};
	const set = {};
	if (type(opts.router_addrs) == 'array') {
		for (let a in opts.router_addrs) {
			const n = normalize_ip(a);
			if (n) set[n] = true;
		}
		return set;
	}
	let text = '';
	if (opts.addr_path != null) {
		try { text = fs.readfile(opts.addr_path, 262144) ?? ''; } catch (e) { text = ''; }
	} else {
		text = run_cmd(shq(opts.ip_bin ?? IP_BIN) + ' -o addr show 2>/dev/null');
	}
	for (let raw in split(text, '\n')) {
		const tok = split(trim(raw), /[ \t]+/);
		for (let i = 0; i < length(tok); i++) {
			if ((tok[i] == 'inet' || tok[i] == 'inet6') && i + 1 < length(tok)) {
				const a = normalize_ip(split(tok[i + 1], '/')[0]);
				if (a) set[a] = true;
			}
		}
	}
	return set;
};

/*
 * AdGuard Home can only attribute clients when it owns LAN port 53 directly.
 * If dnsmasq listens on 53 and forwards to AdGuard Home, every LAN query
 * arrives from the router and per-device filtering is impossible.
 */
export function detect_layout(opts) {
	opts ??= {};
	let dhcp_text = '';
	try {
		dhcp_text = fs.readfile(opts.dhcp_config ?? DHCP_CONFIG, 65536) ?? '';
	} catch (e) {
		dhcp_text = '';
	}
	if (!length(dhcp_text))
		return { layout: 'ok' };
	let yaml = '';
	try {
		yaml = fs.readfile(opts.config_path ?? CONFIG_PATH, 65536) ?? '';
	} catch (e) {
		yaml = '';
	}
	const ag_port = parse_adguard_dns_port(yaml);
	const sections = parse_uci_sections(dhcp_text);
	for (let sec in sections) {
		if (sec?.type != 'dnsmasq')
			continue;
		const port_raw = option_one(sec, 'port');
		const port = port_raw != null && match(trim(port_raw), /^[0-9]+$/) ? int(trim(port_raw), 10) : 53;
		if (port != 53)
			continue;
		for (let srv in (sec.options.server ?? [])) {
			const parsed = parse_dnsmasq_server(srv);
			if (parsed && parsed.port == ag_port &&
			    (loopback_host(parsed.host) || exists(read_router_addrs(opts), normalize_ip(parsed.host) ?? '')))
				return {
					layout: 'behind_dnsmasq',
					reason: 'AdGuard Home sits behind dnsmasq and cannot tell devices apart.'
				};
		}
	}
	return { layout: 'ok' };
};

export function resolve_mac_ids(macs, opts) {
	opts ??= {};
	const leases = read_lease_map(opts);
	const neigh = read_neigh_map(opts);
	const routers = read_router_addrs(opts);
	/* a live neighbour entry outranks an old lease for the same address */
	const holder = {};
	for (let mac in keys(neigh))
		for (let a in keys(neigh[mac])) holder[a] = mac;
	const out = {};
	for (let raw in (type(macs) == 'array' ? macs : [])) {
		const mac = normalize_mac(raw);
		if (!mac)
			continue;
		if (!out[mac])
			out[mac] = {};
		for (let src in [ leases[mac], neigh[mac] ]) {
			for (let a in keys(src ?? {})) {
				if (!exists(routers, a) && (holder[a] ?? mac) == mac)
					out[mac][a] = true;
			}
		}
	}
	return out;
};

/*
 * Build the complete AdGuard client id list for every DNS-enabled member:
 * its MAC addresses (so a new device is matched as soon as it appears) plus
 * every known address currently associated with those MACs.
 */
export function plan_ids(members, opts) {
	opts ??= {};
	const out = { ids: {}, desired: 0, known_address: 0, waiting: false };
	const m_list = type(members) == 'array' ? members : [];
	for (let m in m_list) {
		if (type(m) != 'object' || !valid_id(m.id))
			continue;
		const preset = m.dns == null || m.dns === '' ? 'off' : m.dns;
		if (preset == 'off' || !exact_match(preset, /^(standard|kids|strict)$/))
			continue;
		const macs = [];
		const seen_mac = {};
		for (let raw in (type(m.macs) == 'array' ? m.macs : [])) {
			const mac = normalize_mac(raw);
			if (mac && !seen_mac[mac]) {
				seen_mac[mac] = true;
				push(macs, mac);
			}
		}
		if (!length(macs))
			continue;
		const resolved = resolve_mac_ids(macs, opts);
		const ids = [];
		const seen = {};
		let has_addr = false;
		for (let mac in macs) {
			if (!seen[mac]) { seen[mac] = true; push(ids, mac); }
			for (let a in sort(keys(resolved[mac] ?? {}))) {
				if (!seen[a]) {
					seen[a] = true;
					push(ids, a);
					if (normalize_ip(a))
						has_addr = true;
				}
			}
		}
		sort(ids);
		out.ids[client_name(m.id)] = ids;
		out.desired++;
		if (has_addr)
			out.known_address++;
	}
	out.waiting = out.desired > 0 && out.known_address == 0;
	return out;
};

/*
 * Build the AdGuard Home persistent-client payload for a member profile,
 * or null if dns is 'off' or the member has no valid MAC addresses.
 */
export function build_client_payload(member, strict_services, extra_ids) {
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
	for (let raw in (type(extra_ids) == 'array' ? extra_ids : [])) {
		if (type(raw) != 'string' || !length(raw))
			continue;
		const low = lc(raw);
		if (!seen[low]) {
			seen[low] = true;
			push(ids, low);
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
		use_global_blocked_services: true,
		blocked_services: [],
		blocked_services_schedule: { time_zone: 'UTC' }
	};

	let services = filter_services(member.services, null);
	if (preset == 'strict') {
		const combined = slice(type(strict_services) == 'array' ? strict_services : STRICT_SERVICES);
		for (let sv in services) push(combined, sv);
		services = filter_services(combined, null);
	}
	if (preset == 'strict' || length(services)) {
		base.use_global_blocked_services = false;
		base.blocked_services = services;
	}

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

function is_managed_rule(rule) {
	return type(rule) == 'string' && match(rule, /^\|\|[^$]+\^\$client='easywrt-parental:[A-Za-z0-9:_-]*'$/) != null;
};

function desired_domain_rules(members) {
	const out = [];
	for (let m in (type(members) == 'array' ? members : [])) {
		if (type(m) != 'object' || !valid_id(m.id))
			continue;
		const preset = m.dns == null || m.dns === '' ? 'off' : m.dns;
		if (preset == 'off' || !exact_match(preset, /^(standard|kids|strict)$/))
			continue;
		const cname = client_name(m.id);
		for (let raw in (type(m.domains) == 'array' ? m.domains : [])) {
			if (type(raw) != 'string')
				continue;
			const d = lc(trim(raw));
			if (!length(d) || length(d) > 253 || has_ctrl(d) || match(d, /[ \t\r\n'"]/) || index(d, '^') >= 0 || index(d, '$') >= 0)
				continue;
			push(out, '||' + d + '^$client=' + shq(cname));
		}
	}
	const unique = [];
	const seen = {};
	for (let r in out) {
		if (!seen[r]) { seen[r] = true; push(unique, r); }
	}
	return sort(unique);
};

function same_list(a, b) {
	if (length(a) != length(b))
		return false;
	for (let i = 0; i < length(a); i++)
		if (a[i] !== b[i])
			return false;
	return true;
};

/*
 * Reconcile EasyWRT member DNS presets into AdGuard Home persistent clients.
 * Only touches clients named "easywrt-parental:*"; strictly preserves all others.
 * Never throws or aborts callers on any error.
 */
export function sync_members(members, opts) {
	opts ??= {};
	const layout = detect_layout(opts);
	if (layout.layout == 'behind_dnsmasq') {
		return {
			installed: true,
			paired: true,
			available: true,
			synced: false,
			error: 'layout',
			layout: 'behind_dnsmasq',
			message: layout.reason,
			added: 0,
			updated: 0,
			deleted: 0,
			preserved: 0,
			waiting: false
		};
	}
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
		const foreign_ids = {};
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
						foreign_ids[lc(id)] = c.name;
				}
			}
		}

		const m_list = type(members) == 'array' ? members : [];
		let needs_strict = false;
		let needs_catalog = false;
		for (let m in m_list) {
			if (m?.dns == 'strict' && type(m.macs) == 'array' && length(m.macs) > 0)
				needs_strict = true;
			if (type(m?.services) == 'array' && length(m.services) > 0)
				needs_catalog = true;
		}

		let catalog = null;
		if (needs_strict || needs_catalog)
			catalog = api('blocked_services/all');
		let strict_services = slice(STRICT_SERVICES);
		if (needs_strict)
			strict_services = resolve_strict_services(catalog);

		const plan = plan_ids(m_list, opts);
		const desired = {};
		const conflicts = [];
		for (let m in m_list) {
			const name = valid_id(m?.id) ? client_name(m.id) : null;
			let mm = m;
			if (type(m?.services) == 'array' && length(m.services) > 0) {
				mm = {};
				for (let k in keys(m)) mm[k] = m[k];
				mm.services = filter_services(m.services, catalog);
			}
			const payload = build_client_payload(mm, strict_services, name ? plan.ids[name] : null);
			if (!payload)
				continue;
			/* one foreign id drops the whole profile: half a filter would contradict the reported conflict */
			let clash = false;
			for (let id in payload.ids) {
				if (exists(foreign_ids, id)) {
					clash = true;
					push(conflicts, { profile: m.id, mac: id, client: foreign_ids[id] });
				}
			}
			if (!clash)
				desired[payload.name] = payload;
		}

		/* the caller records that clients may exist before the first one does */
		if ((length(keys(desired)) || length(keys(managed_existing))) &&
		    type(opts.before_write) == 'function' && !opts.before_write())
			die('dependency');

		let added = 0;
		let updated = 0;
		let deleted = 0;
		const failures = [];
		const still = {};
		for (let name in keys(managed_existing))
			still[name] = managed_existing[name];

		/* Delete stale managed clients; a failure must not block the others. */
		for (let name in sort(keys(still))) {
			if (!is_managed_name(name))
				continue;
			if (!desired[name]) {
				try {
					if (api('clients/delete', { name: name })) {
						still[name] = null;
						deleted++;
					} else {
						push(failures, { name: name, error: 'rejected' });
					}
				} catch (e) {
					push(failures, { name: name, error: normalize_error(e) });
				}
			}
		}

		/*
		 * Release ids claimed by another profile before any client grows.
		 * A MAC moving between profiles is removed from the old client first;
		 * the old client keeps any other ids, or is deleted when none remain.
		 */
		const owners = {};
		for (let name in sort(keys(still))) {
			const ex = still[name];
			if (!ex || type(ex) != 'object')
				continue;
			for (let id in (type(ex.ids) == 'array' ? ex.ids : [])) {
				if (type(id) == 'string' && length(id))
					owners[lc(id)] = name;
			}
		}
		const contested = {};
		for (let name in keys(desired)) {
			for (let id in desired[name].ids) {
				const owner = owners[lc(id)];
				if (owner && owner != name)
					contested[lc(id)] = true;
			}
		}
		const released = {};
		for (let name in sort(keys(still))) {
			const ex = still[name];
			if (!ex || type(ex) != 'object' || !desired[name])
				continue;
			const old_ids = type(ex.ids) == 'array' ? ex.ids : [];
			const keep_ids = [];
			let dropped = false;
			for (let id in old_ids) {
				if (type(id) == 'string' && exists(contested, lc(id)))
					dropped = true;
				else if (type(id) == 'string')
					push(keep_ids, id);
			}
			if (!dropped)
				continue;
			if (!length(keep_ids)) {
				try {
					if (api('clients/delete', { name: name })) {
						still[name] = null;
						deleted++;
					} else {
						push(failures, { name: name, error: 'rejected' });
					}
				} catch (e) {
					push(failures, { name: name, error: normalize_error(e) });
				}
				continue;
			}
			const temp = {};
			for (let k in keys(desired[name]))
				temp[k] = desired[name][k];
			temp.ids = keep_ids;
			try {
				if (api('clients/update', { name: name, data: temp })) {
					released[name] = true;
				} else {
					push(failures, { name: name, error: 'rejected' });
				}
			} catch (e) {
				push(failures, { name: name, error: normalize_error(e) });
			}
		}

		/* Apply each desired client independently. */
		for (let name in sort(keys(desired))) {
			const payload = desired[name];
			const ex = still[name];
			if (ex && type(ex) == 'object') {
				if (!released[name] && client_matches(ex, payload))
					continue;
				try {
					if (api('clients/update', { name: name, data: payload }))
						updated++;
					else
						push(failures, { name: name, error: 'rejected' });
				} catch (e) {
					push(failures, { name: name, error: normalize_error(e) });
				}
			} else {
				try {
					if (api('clients/add', payload))
						added++;
					else
						push(failures, { name: name, error: 'rejected' });
				} catch (e) {
					push(failures, { name: name, error: normalize_error(e) });
				}
			}
		}

		let desired_rules = desired_domain_rules(m_list);
		try {
			const fstatus = api('filtering/status');
			if (type(fstatus) == 'object' && type(fstatus.user_rules) == 'array') {
				const existing_rules = fstatus.user_rules;
				const foreign = filter(existing_rules, (r) => !is_managed_rule(r));
				const new_rules = slice(foreign);
				for (let r in desired_rules) push(new_rules, r);
				if (!same_list(existing_rules, new_rules)) {
					if (!api('filtering/set_rules', { rules: new_rules }))
						push(failures, { name: 'filtering', error: 'rejected' });
				}
			} else if (length(desired_rules)) {
				push(failures, { name: 'filtering', error: 'unsupported' });
			}
		} catch (e) {
			push(failures, { name: 'filtering', error: normalize_error(e) });
		}

		let waiting = false;
		let has_addr = false;
		for (let name in keys(desired)) {
			for (let id in desired[name].ids) {
				if (normalize_ip(id))
					has_addr = true;
			}
		}
		if (length(keys(desired)) && !has_addr)
			waiting = true;

		const out = {
			installed: true,
			paired: true,
			available: true,
			synced: length(conflicts) == 0 && length(failures) == 0,
			added: added,
			updated: updated,
			deleted: deleted,
			preserved: preserved,
			ids: plan.ids,
			waiting: waiting
		};
		if (length(conflicts)) {
			out.error = 'conflict';
			out.conflicts = conflicts;
		}
		if (length(failures)) {
			out.failures = failures;
			if (!out.error)
				out.error = failures[0].error ?? 'rejected';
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

		let rules_deleted = 0;
		let rules_preserved = 0;
		const fstatus = api('filtering/status');
		if (type(fstatus) != 'object' || type(fstatus.user_rules) != 'array')
			die('unsupported');
		const existing_rules = fstatus.user_rules;
		const foreign = filter(existing_rules, (r) => !is_managed_rule(r));
		rules_preserved = length(foreign);
		rules_deleted = length(existing_rules) - length(foreign);
		if (rules_deleted > 0 && !api('filtering/set_rules', { rules: foreign }))
			die('rejected');

		return {
			installed: true,
			paired: true,
			available: true,
			cleaned: true,
			deleted: deleted,
			preserved: preserved,
			rules_deleted: rules_deleted,
			rules_preserved: rules_preserved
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
