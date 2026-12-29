'use strict';
import * as fs from 'fs';
import { blocking } from 'cortex.blocking';
import { service as service_ownership, set_service } from 'cortex.service_ownership';

const configPath = '/etc/adguardhome/adguardhome.yaml';
const accessDir = '/etc/easywrt-protection';
const accessFile = accessDir + '/access.json';
const SOCKET_DEPENDENCY = 'ucode-mod-socket';
const banipInit = '/etc/init.d/banip';
const banipService = '/usr/bin/banip-service.sh';
const banipRuntime = '/var/run/banIP/banIP.runtime.json';
const banipLuci = '/usr/share/luci/menu.d/luci-app-banip.json';

let socketCache = null;
function socket_module() {
	if (socketCache) return socketCache;
	try {
		let load = loadstring("import * as socket from 'socket'; return socket;");
		let mod = type(load) == 'function' ? load() : null;
		socketCache = type(mod) == 'object' ? mod : null;
	} catch (e) { socketCache = null; }
	return socketCache;
}
function dependencyError() {
	return { error: 'dependency', missing: [SOCKET_DEPENDENCY] };
}

// Only accept a private IPv4 address if Linux can bind it on this router.
function localAddress(host) {
	if (!match(host, /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/)) return false;
	let socket = socket_module();
	if (!socket) return false;
	let s = socket.create(socket.AF_INET, socket.SOCK_DGRAM);
	if (!s) return false;
	let ok = s.bind(host, 0);
	s.close();
	return !!ok;
}

// Only recognize the web listener, never dns.port, pprof or an RPC-supplied address.
// Legacy bind_port/bind_host are rejected to match the helper; IPv6 is limited to loopback.
function listener(config) {
	let http = false, host = null, port = 0;
	for (let line in split(config || '', '\n')) {
		if (match(line, /^bind_(host|port):/)) return null;
		if (match(line, /^[^ #\t]/)) http = !!match(line, /^http:\s*(#.*)?$/);
		if (http && match(line, /^  address:/)) {
			if (port) return null;
			let m = match(line, /^  address:\s*(.*)$/);
			let raw = trim(replace(m?.[1] ?? '', /[ \t]*#.*$/, ''));
			if (length(raw) >= 2 && (substr(raw, 0, 1) == "'" || substr(raw, 0, 1) == '"')) {
				let q = substr(raw, 0, 1);
				if (substr(raw, -1) != q) return null;
				raw = substr(raw, 1, length(raw) - 2);
			}
			let a = match(raw, /^([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}):([0-9]+)$/) ||
				match(raw, /^\[([0-9a-fA-F:]+)\]:([0-9]+)$/);
			if (!a) return null;
			host = a[1] == '0.0.0.0' ? '127.0.0.1' : a[1];
			if (host != '127.0.0.1' && host != '::1' && !localAddress(host)) return null;
			port = int(a[2], 10);
			if (port < 1 || port > 65535) return null;
		}
	}
	return port && host ? { host, port } : null;
}

// HTTP/1.0 for close-delimited Go responses. No redirects, subprocesses or cookies.
function exchange(s, wire, download) {
	let socket = socket_module();
	if (!socket) return null;
	for (let opt in [socket.SO_RCVTIMEO, socket.SO_SNDTIMEO])
		if (!s.setopt(socket.SOL_SOCKET, opt, { sec: download ? 8 : 1, usec: 0 })) return null;
	let deadline = time() + (download ? 9 : 2), raw = '';
	while (length(wire)) {
		let n = s.send(wire);
		if (!n || time() > deadline) return null;
		wire = substr(wire, n);
	}
	while (length(raw) < 524288 && time() <= deadline) {
		let part = s.recv(16384);
		if (part == null) return null;
		if (!length(part)) return raw;
		raw += part;
	}
	return null;
}

function config() { return fs.readfile(configPath, 524288) || ''; }
function hasUsers(yaml) {
	let section = '', value = false;
	for (let line in split(yaml || '', '\n')) {
		if (match(line, /^[^ #\t]/)) {
			if (section == 'users' && value) return true;
			section = match(line, /^([a-zA-Z0-9_]+):/)?.[1] || '';
			value = false;
			if (section == 'users') {
				let rest = replace(line, /^users:[ \t]*/, '');
				rest = replace(rest, /[ \t]*#.*$/, '');
				if (rest && rest != '[]') value = true;
			}
		} else if (section == 'users' && match(line, /^[ \t]*-([ \t]|$)/)) {
			value = true;
		}
	}
	return section == 'users' && value;
}
function privateDir() {
	let st = fs.lstat(accessDir);
	return st?.type == 'directory' && st.uid == 0 && st.mode == 0o700;
}
function saved() {
	if (!privateDir()) return null;
	let st = fs.lstat(accessFile);
	if (st?.type != 'file' || st.uid != 0 || st.mode != 0o600 || st.nlink != 1 || st.size > 8192) return null;
	try {
		let data = json(fs.readfile(accessFile, 8192));
		if (type(data.user) == 'string' && data.user && type(data.password) == 'string' && data.password)
			return data;
	} catch (e) {}
	return null;
}
function flag(value) { return type(value) == 'bool' ? value : null; }
function unpair() {
	let data = saved();
	if (!data || data.managed) return { error: 'unsupported' };
	if (!fs.unlink(accessFile)) return { error: 'storage' };
	if (service_ownership('adguard').mode == 'connected') {
		let cleared = set_service('adguard', { mode: 'unknown', origin: null });
		if (!cleared || cleared.ok !== true) return { error: 'storage' };
	}
	return { ok: true };
}

function client(args) {
	let socket = socket_module();
	if (!socket) die('dependency');
	let yaml = config(), addr = listener(yaml);
	if (!addr || addr.port < 1 || addr.port > 65535) die('listener');
	if (!args.user && !args.password) {
		let stored = saved();
		if (stored) {
			if (stored.host !== addr.host || stored.port !== addr.port) die('listener');
			args = stored;
		} else if (hasUsers(yaml)) die('auth');
	}
	let auth = '', host = (addr.host == '::1' ? '[::1]' : addr.host) + ':' + addr.port;
	if (args.user || args.password) {
		if (!args.user || index(args.user, ':') >= 0 || length(args.user) + length(args.password) > 1024) die('credentials');
		auth = 'Authorization: Basic ' + b64enc(args.user + ':' + (args.password || '')) + '\r\n';
	}
	return function(path, data, method) {
		let body = data == null ? '' : sprintf('%J', data);
		let wire = (method || (length(body) ? 'POST' : 'GET')) + ' /control/' + path + ' HTTP/1.0\r\nHost: ' + host + '\r\n' + auth +
			'Connection: close\r\nContent-Type: application/json\r\nContent-Length: ' + length(body) + '\r\n\r\n' + body;
		let s = socket.connect(addr.host, addr.port, { socktype: socket.SOCK_STREAM }, 500);
		if (!s) die('offline');
		// Never send credentials across the LAN if an address has changed.
		if (addr.host != '127.0.0.1' && addr.host != '::1' && s.sockname()?.address !== addr.host) {
			s.close();
			die('listener');
		}
		let raw = exchange(s, wire, path == 'filtering/add_url' || path == 'filtering/refresh');
		s.close();
		if (!raw) die('response');
		let code = match(raw, /^HTTP\/1\.[01] ([0-9]{3}) /)?.[1], sep = index(raw, '\r\n\r\n');
		if (code == '401' || code == '403') die('auth');
		if (code == '404' || code == '405') return null;
		if (code == '429') die('limited');
		if (sep < 0 || !code || substr(code, 0, 1) != '2') die('rejected');
		if (data != null) return true;
		let value = json(substr(raw, sep + 4));
		// Older AdGuard Home versions list services as a bare array.
		return type(value) == 'object' || (type(value) == 'array' && path == 'blocked_services/all') ? value : null;
	};
}

function pair(args) {
	if (!socket_module()) return dependencyError();
	if (!args.user || !args.password) return { error: 'credentials' };
	if (!privateDir() && (!fs.mkdir(accessDir, 0o700) || !privateDir())) return { error: 'storage' };
	let lock = fs.open(accessDir, 'r');
	if (!lock || !lock.lock('xn') || fs.lstat(accessDir + '/.account-lock') || fs.lstat(accessFile)) return { error: 'busy' };
	try {
		let addr = listener(config());
		if (!addr || flag(client(args)('status')?.protection_enabled) == null) return { error: 'unsupported' };
		let tmp = accessFile + '.new';
		fs.unlink(tmp);
		let f = fs.open(tmp, 'wx', 0o600);
		if (!f) return { error: 'storage' };
		let data = sprintf('%J', { user: args.user, password: args.password, host: addr.host, port: addr.port });
		let ok = f.write(data) == length(data);
		f.close();
		if (ok && fs.lstat(tmp)?.size == length(data) && fs.rename(tmp, accessFile)) return { ok: true };
		fs.unlink(tmp);
		return { error: 'storage' };
	} catch (e) { return { error: 'auth' }; }
}
function domain(name) {
	if (type(name) != 'string' || !name || index(name, chr(0)) >= 0 || length(name) > 253 || index(name, '.') < 0 || match(name, /[^a-z0-9.-]|\.[0-9]+$/)) return false;
	for (let label in split(name, '.'))
		if (!match(label, /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/)) return false;
	return true;
}
function upstream(value) {
	let urls = split(value, '\n');
	if (length(urls) > 8) die('upstream');
	for (let url in urls) {
		let m = match(url, /^https:\/\/([a-z0-9.-]+)(:[0-9]{1,5})?\/[a-zA-Z0-9._~\/-]*$/);
		if (!m || !domain(m[1]) || index(url, chr(0)) >= 0 || length(url) > 512 || (m[2] && (int(substr(m[2], 1), 10) < 1 || int(substr(m[2], 1), 10) > 65535))) die('upstream');
	}
	return urls;
}
function rules(info, allow) {
	if (type(info?.user_rules) != 'array') return null;
	let names = [];
	for (let line in info.user_rules) {
		if (type(line) != 'string') return null;
		let name = match(line, allow ? /^@@\|\|([^\^]+)\^$/ : /^\|\|([^\^]+)\^$/)?.[1];
		if (domain(name)) push(names, name);
	}
	return names;
}


// Never send subscription URLs (including path-based tokens) to the browser.
function validTitle(name) {
	return type(name) == 'string' && length(trim(name)) && length(name) <= 128 &&
		index(name, chr(0)) < 0 && !match(name, /[:\/?=&@[:cntrl:]]/);
}
function listName(item) {
	return validTitle(item.name) && index(item.url, item.name) < 0 ? item.name : 'List ' + item.id;
}
function lists(info) {
	if (type(info?.filters) != 'array') return null;
	let out = [];
	for (let item in info.filters)
		if (type(item?.id) == 'int' && type(item.url) == 'string')
			push(out, { id: item.id, name: listName(item), url: 'list:' + item.id,
				enabled: flag(item.enabled), count: item.rules_count });
	return out;
}
function subscription(api, action, value) {
	if (action == 'list_refresh') {
		if (value) die('invalid');
		return api('filtering/refresh', { whitelist: false });
	}
	if (length(value) > 4096) die('invalid');
	let input;
	try { input = json(value); } catch (e) { die('invalid'); }
	if (type(input) != 'object' || type(input.url) != 'string') die('invalid');
	if (action == 'list_add') {
		let host = match(input.url, /^https:\/\/([a-z0-9.-]+)(\/[a-zA-Z0-9._~%+\/?=&-]*)?$/)?.[1];
		if (!domain(host) || match(host, /\.(local|localhost|lan|internal)$/) || length(input.url) > 2048 ||
			index(input.url, chr(0)) >= 0 || !validTitle(input.name) || (input.enabled != null && input.enabled !== true)) die('invalid');
		return api('filtering/add_url', { name: input.name, url: input.url, whitelist: false });
	}
	let items = api('filtering/status')?.filters;
	if (type(items) != 'array') die('unsupported');
	for (let item in items) {
		if (type(item?.id) != 'int' || input.url != 'list:' + item.id) continue;
		let url = item.url;
		if (action == 'list_remove') return api('filtering/remove_url', { url, whitelist: false });
		if (flag(input.enabled) == null) die('invalid');
		let name = item.name;
		if (input.name != null && input.name !== listName(item)) {
			if (!validTitle(input.name)) die('invalid');
			name = input.name;
		}
		return api('filtering/set_url', { url, whitelist: false, data: { url, name, enabled: input.enabled } });
	}
	die('missing');
}

function blocks(log, subscriptions) {
	if (type(log?.data) != 'array') return null;
	let out = [];
	for (let entry in log.data) {
		if (!match(entry.reason || '', /^Filtered(BlackList|SafeBrowsing|Parental|Invalid|BlockedService)$/)) continue;
		let rule = entry.rules?.[0], source = '';
		for (let item in subscriptions || [])
			if (item.id === rule?.filter_list_id) source = item.name;
		let line = rule?.text || '', question = entry.question;
		let name = type(question?.name) == 'string' && question.name ? question.name :
			type(question?.host) == 'string' && question.host ? question.host : null;
		push(out, { time: entry.time, domain: name, client: entry.client, clientId: entry.client_id,
			reason: entry.reason, rule: match(line, /^\|\|[a-z0-9.-]+\^$/) ? line : '', filter: source });
	}
	return out;
}

// Journal only the fields we override, never client upstreams or credentials.
// Write before pausing and remove after resume so a lost reply is recoverable.
const JOURNAL = '/etc/adguardhome/.easywrt-pauses.json';
function pauses() {
	if (!fs.stat(JOURNAL)) return [];
	let data = json(fs.readfile(JOURNAL, 262145));
	if (type(data) != 'array') die('response');
	return data;
}
function save(records) {
	let tmp = JOURNAL + '.new', data = sprintf('%J', records);
	if (length(data) > 262144) die('response');
	fs.unlink(tmp);
	let file = fs.open(tmp, 'wx', 0o600);
	if (!file) die('response');
	let written = file.write(data);
	file.close();
	if (written != length(data) || fs.stat(tmp)?.size != written || !fs.rename(tmp, JOURNAL)) die('response');
}
function original(records, device) {
	for (let record in records)
		if (record.name == device.name && sprintf('%J', sort(slice(device.ids))) == sprintf('%J', record.ids)) return record;
}
function devices(info) {
	// AdGuard serializes an empty persistent-client list as JSON null.
	if (type(info) == 'object' && exists(info, 'clients') && info.clients === null) return [];
	if (type(info?.clients) != 'array') return null;
	let records = pauses(), out = [];
	for (let device in info.clients)
		if (type(device.name) == 'string' && type(device.ids) == 'array')
			push(out, { name: device.name, ids: device.ids, paused: !!original(records, device), global: flag(device.use_global_settings),
				globalServices: flag(device.use_global_blocked_services),
				services: type(device.blocked_services) == 'array' ? device.blocked_services : [] });
	return out;
}
function findDevice(api, name) {
	if (!name || length(name) > 256 || match(name, /[[:cntrl:]]/)) die('invalid');
	let clients = api('clients')?.clients;
	if (type(clients) != 'array') die('unsupported');
	let device = filter(clients, item => item.name === name)[0];
	if (!device) die('missing');
	if (type(device.ids) != 'array' || !length(device.ids)) die('unsupported');
	return device;
}
// A CIDR client can represent an entire network, not one device.
function rejectNetwork(device) {
	for (let id in device.ids) if (type(id) != 'string' || index(id, '/') >= 0) die('unsupported');
}
function toggleDevice(api, name, pause) {
	let device = findDevice(api, name);
	if (flag(device.safe_search?.enabled) == null || type(device.blocked_services) != 'array') die('unsupported');
	let records = pauses(), record = original(records, device);
	if (pause) {
		rejectNetwork(device);
		if (record) die('duplicate');
		let settings = { blocked_services: device.blocked_services, search: device.safe_search.enabled };
		for (let key in ['use_global_settings','filtering_enabled','parental_enabled','safebrowsing_enabled','use_global_blocked_services']) {
			if (flag(device[key]) == null) die('unsupported');
			settings[key] = device[key];
			device[key] = false;
		}
		device.safe_search.enabled = false;
		device.blocked_services = [];
		push(records, { name, ids: sort(slice(device.ids)), settings });
		save(records);
	} else {
		if (!record) die('missing');
		device.safe_search.enabled = record.settings.search;
		for (let key, val in record.settings)
			if (key != 'search') device[key] = val;
	}
	let ok;
	try { ok = api('clients/update', { name, data: device }); }
	catch (e) {
		// Keep the recovery record on ambiguous transport failures.
		if (pause && index(['auth','limited','rejected','offline'], e.message) >= 0) {
			pop(records);
			save(records);
		}
		die(e.message);
	}
	if (!ok && pause) {
		pop(records);
		save(records);
	}
	if (ok && !pause) save(filter(records, item => item !== record));
	return ok;
}

function serviceCatalog(api) {
	let data = api('blocked_services/all'), list = type(data) == 'array' ? data : data?.blocked_services;
	if (type(list) != 'array') die('unsupported');
	let out = [];
	for (let item in list)
		if (type(item) == 'object' && type(item.id) == 'string' && item.id)
			push(out, { id: item.id, name: type(item.name) == 'string' && item.name ? item.name : item.id,
				group: type(item.group_id) == 'string' ? item.group_id : '' });
	return out;
}
function setClientServices(api, value) {
	if (length(value) > 16384) die('invalid');
	let input;
	try { input = json(value); } catch (e) { die('invalid'); }
	if (type(input) != 'object' || type(input.name) != 'string' || flag(input.global) == null ||
		(!input.global && type(input.services) != 'array')) die('invalid');
	let device = findDevice(api, input.name);
	rejectNetwork(device);
	if (flag(device.use_global_blocked_services) == null) die('unsupported');
	// Resuming restores the saved services, so an edit made while paused would be lost.
	if (original(pauses(), device)) die('paused');
	device.use_global_blocked_services = input.global;
	if (!input.global) {
		let known = map(serviceCatalog(api), item => item.id);
		for (let id in input.services) if (type(id) != 'string' || index(known, id) < 0) die('service');
		device.blocked_services = uniq(input.services);
	}
	return api('clients/update', { name: device.name, data: device });
}

function topClients(rows) {
	if (type(rows) != 'array') return null;
	let out = [];
	for (let row in rows) {
		if (type(row) != 'object' || length(row) != 1) continue;
		let name = keys(row)[0], queries = row[name];
		if (name && length(name) <= 253 && type(queries) == 'int' && queries > 0)
			push(out, { name, queries });
		if (length(out) >= 10) break;
	}
	return out;
}

function count(value) {
	return type(value) == 'int' && value >= 0 ? value : null;
}
function series(values) {
	if (type(values) != 'array' || !length(values) || length(values) > 24) return null;
	for (let value in values) if (count(value) == null) return null;
	return values;
}
function history(stats) {
	if (stats?.time_units != 'hours') return null;
	return { queries: series(stats.dns_queries), blocked: series(stats.blocked_filtering),
		threats: series(stats.replaced_safebrowsing), adult: series(stats.replaced_parental) };
}

// The read-only dashboard gets aggregate numbers, never clients or query log entries.
function totals(stats) {
	if (!stats) return null;
	return { queries: count(stats.num_dns_queries), blocked: count(stats.num_blocked_filtering),
		threats: count(stats.num_replaced_safebrowsing), adult: count(stats.num_replaced_parental), history: history(stats) };
}

function inspect(api) {
	let status = api('status');
	if (flag(status?.protection_enabled) == null) die('unsupported');
	let filters = api('filtering/status'), search = api('safesearch/status');
	let log = api('querylog/config') || api('querylog_info'), dns = api('dns_info');
	let subscriptions = lists(filters), stats, recent, clients;
	try { stats = api('stats'); } catch (e) {}
	try { clients = devices(api('clients')); } catch (e) {}
	if (log?.enabled) {
		try { recent = blocks(api('querylog?limit=30&reason=FilteredBlackList&reason=FilteredSafeBrowsing&reason=FilteredParental&reason=FilteredBlockedService'), subscriptions); } catch (e) {}
	}
	return { protection: status.protection_enabled, filtering: type(filters?.interval) == 'int' ? flag(filters.enabled) : null,
		search: flag(search?.enabled), logging: flag(log?.enabled), domains: rules(filters), allowed: rules(filters, true),
		stats: totals(stats),
		blocks: recent, lists: subscriptions, clients, topClients: topClients(stats?.top_clients),
		upstream: type(dns?.upstream_dns) == 'array' && !dns.upstream_dns_file ? length(dns.upstream_dns) : null };
}
function change(api, action, value) {
	let enabled = value == 'on', ok;
	if (action == 'pause' || action == 'resume') {
		ok = toggleDevice(api, value, action == 'pause');
	} else if (action == 'client_services') {
		ok = setClientServices(api, value);
	} else if (index(['list_add','list_set','list_remove','list_refresh'], action) >= 0) {
		ok = subscription(api, action, value);
	} else if (index(['add','remove','allow','unallow'], action) >= 0) {
		if (!domain(value)) die('domain');
		let allow = action == 'allow' || action == 'unallow';
		let info = api('filtering/status'), names = rules(info, allow);
		if (!names) die('unsupported');
		let line = (allow ? '@@' : '') + '||' + value + '^', list = info.user_rules;
		if (action == 'add' || action == 'allow') {
			if (index(names, value) >= 0) die('duplicate');
			push(list, line);
		} else {
			if (index(names, value) < 0) die('missing');
			list = filter(list, item => item != line);
		}
		ok = api('filtering/set_rules', { rules: list });
	} else if (action == 'upstream') {
		let urls = upstream(value), dns = api('dns_info');
		if (type(dns?.upstream_dns) != 'array' || dns.upstream_dns_file) die('unsupported');
		ok = api('dns_config', { upstream_dns: urls });
	} else {
		if (value != 'on' && value != 'off') die('invalid');
		switch (action) {
		case 'protection': ok = api('protection', { enabled, duration: 0 }); break;
		case 'filtering':
			let settings = api('filtering/status');
			if (type(settings?.interval) != 'int') die('unsupported');
			ok = api('filtering/config', { enabled, interval: settings.interval }); break;
		case 'search':
			let search = api('safesearch/status');
			if (flag(search?.enabled) == null) die('unsupported');
			search.enabled = enabled;
			ok = api('safesearch/settings', search, 'PUT'); break;
		case 'logging':
			let log = api('querylog/config');
			if (log) {
				log.enabled = enabled;
				ok = api('querylog/config/update', log, 'PUT');
			} else {
				log = api('querylog_info');
				if (!log) die('unsupported');
				log.enabled = enabled;
				ok = api('querylog_config', log);
			}
			break;
		default: die('invalid');
		}
	}
	if (!ok) die('unsupported');
	return { ok: true };
}
// The setup wizard runs before AdGuard writes its first configuration.
function setupPending() {
	let socket = socket_module();
	if (!socket) return false;
	let s = socket.connect('127.0.0.1', 3000, { socktype: socket.SOCK_STREAM }, 500);
	if (!s) return false;
	let raw = exchange(s, 'GET /control/install/get_addresses HTTP/1.0\r\nHost: 127.0.0.1:3000\r\nConnection: close\r\n\r\n', false);
	s.close();
	if (!raw || !match(raw, /^HTTP\/1\.[01] 200 /)) return false;
	let info = json(substr(raw, index(raw, '\r\n\r\n') + 4));
	return type(info?.web_port) == 'int' && type(info?.dns_port) == 'int';
}

function run(args, write, read) {
	if (!socket_module()) return dependencyError();
	try {
		if (!write && !config() && setupPending()) return { error: 'setup' };
		let api = client(args);
		return write ? change(api, args.action, args.value || '') : (read || inspect)(api);
	} catch (e) {
		if (e.message == 'dependency') return dependencyError();
		let errors = ['listener','credentials','offline','response','auth','limited','rejected','unsupported','domain','upstream','duplicate','missing','invalid','paused','service'];
		return { error: index(errors, e.message) >= 0 ? e.message : 'response' };
	}
}
function ownership_info(present) {
	let path = '/etc/easywrt/service-ownership.json', entry = null;
	let st = fs.lstat(path);
	if (st && st.type == 'file' && st.size <= 65536) {
		try { entry = json(fs.readfile(path, 65536) ?? '')?.services?.adguard; } catch (e) { entry = null; }
	}
	let stored = type(entry?.mode) == 'string' ? entry.mode : null;
	let mode = stored == 'managed' || stored == 'connected' ? stored : (present ? 'external' : 'none');
	return { mode: mode, origin: type(entry?.origin) == 'string' ? entry.origin : null,
		account_owned: entry?.account_owned === true, config_owned: entry?.config_owned === true,
		dns_owned: entry?.dns_owned === true };
}
function protection(action, enabled, summary) {
	let installed = fs.access('/usr/bin/AdGuardHome', 'x') || fs.access('/etc/init.d/adguardhome', 'x');
	let data = saved(), running = false;
	try {
		let bus = require('ubus').connect();
		let service = bus.call('service', 'list', { name: 'adguardhome' })?.adguardhome;
		running = !!length(filter(values(service?.instances || {}), i => i.running === true));
		bus.disconnect();
	} catch (e) {}
	if (!running) {
		let other = blocking(action, enabled);
		if (action != 'engine' || (other.profile && other.profile != 'none')) {
			if (action == 'toggle' && (!other.profile || other.profile == 'none') && !socket_module())
				return dependencyError();
			return other;
		}
		let result = { profile: installed ? 'adguardhome' : 'none', installed: !!installed, running: false,
			available: false, saved: !!data, managed: !!data?.managed, enabled: null,
			ownership: ownership_info(!!installed),
			status: { installed: !!installed, running: false, saved: !!data, managed: !!data?.managed, setup: !data && !!installed } };
		if (!socket_module()) {
			result.error = 'dependency';
			result.missing = [SOCKET_DEPENDENCY];
		}
		return result;
	}
	if (action == 'toggle') {
		if (type(enabled) != 'bool') return { error: 'invalid' };
		return run({ action: 'protection', value: enabled ? 'on' : 'off' }, true);
	}
	let result = { profile: 'adguardhome', installed: true, running, saved: !!data, managed: !!data?.managed,
		available: false, enabled: null, ownership: ownership_info(true),
		status: { installed: true, running: running, saved: !!data, managed: !!data?.managed, setup: !data } };
	if (!socket_module()) {
		result.error = 'dependency';
		result.missing = [SOCKET_DEPENDENCY];
		let m = match(config(), /\n  protection_enabled: (true|false)[ \t]*\r?\n/);
		if (m) result.configured = m[1] == 'true';
		return result;
	}
	try {
		let api = client({});
		result.enabled = flag(api('status')?.protection_enabled);
		result.available = result.enabled != null;
		if (summary && result.available) {
			try { result.stats = totals(api('stats')); } catch (e) {}
		}
	} catch (e) {
		// The configured state is informational, not proof of API access.
		let m = match(config(), /\n  protection_enabled: (true|false)[ \t]*\r?\n/);
		if (m) result.configured = m[1] == 'true';
	}
	return result;
}
function lifecycle(method, action, choice, options) {
	try {
		let load = loadstring("import * as mod from 'cortex.adguard_lifecycle'; return mod;");
		let mod = type(load) == 'function' ? load() : null;
		if (type(mod) != 'object') return { error: 'unavailable' };
		if (type(options) == 'string') {
			try { options = json(options); } catch (e) { options = {}; }
		}
		if (type(options) != 'object' || !options) options = {};
		if (method == 'detect') return mod.detect() || { error: 'response' };
		if (method == 'review') return mod.review(action, choice, options) || { error: 'response' };
		if (method == 'apply') return mod.apply(action, choice, options) || { error: 'response' };
		return { error: 'invalid' };
	} catch (e) { return { error: 'unavailable' }; }
}
function choiceArg(value) { return value == null || value === '' ? null : value; }
function lifecycle_review(req) { return lifecycle('review', req.args.action, choiceArg(req.args.choice), req.args.options); }
function lifecycle_apply(req) { return lifecycle('apply', req.args.action, choiceArg(req.args.choice), req.args.options); }
function banip_entries(raw) {
	if (type(raw) == 'int' && raw >= 0) return raw;
	if (type(raw) != 'string') return null;
	let s = replace(trim(raw), '\u00a0', ' ');
	let m = match(s, /^([0-9]+([ ,][0-9]{3})*)([ \t]*\(|$)/);
	if (!m) return null;
	let digits = replace(m[1], /[^0-9]/g, '');
	if (!length(digits)) return null;
	let n = int(digits, 10);
	return type(n) == 'int' && n >= 0 ? n : null;
}
function banip_feeds(raw) {
	if (type(raw) != 'array') return null;
	let feeds = [], local_lists = [], seen = {}, seen_local = {};
	for (let item in raw) {
		if (type(item) != 'string') continue;
		let s = trim(item);
		if (!length(s) || s == '-' || length(s) > 64 || match(s, /[[:cntrl:]]/)) continue;
		let base = replace(s, /\.v[46](MAC)?$/, '');
		if (!length(base)) continue;
		if (base == 'allowlist.local') base = 'allowlist';
		if (base == 'allowlist' || base == 'blocklist') {
			if (!seen_local[base]) {
				seen_local[base] = true;
				push(local_lists, base);
			}
			continue;
		}
		if (!seen[base]) {
			seen[base] = true;
			push(feeds, base);
		}
	}
	return { feeds: sort(feeds), local_lists: sort(local_lists) };
}
function banip_last_run(raw) {
	if (type(raw) != 'string') return null;
	let s = trim(raw);
	if (!length(s) || s == '-' || match(s, /[[:cntrl:]]/)) return null;
	let at = trim(match(s, /(^|,[ \t]*)date[ \t]*\/[ \t]*time:[ \t]*([^,]+)/)?.[2] || '');
	let mode = trim(match(s, /(^|,[ \t]*)mode:[ \t]*([^,]+)/)?.[2] || '');
	let duration = trim(match(s, /(^|,[ \t]*)duration:[ \t]*([^,]+)/)?.[2] || '');
	if (at == '-') at = '';
	if (mode == '-') mode = '';
	if (duration == '-') duration = '';
	if (!length(at) && !length(mode) && !length(duration)) {
		if (match(s, /^[0-9]{4}-[0-9]{2}-[0-9]{2}/)) return { at: substr(s, 0, 64) };
		return null;
	}
	let out = {};
	if (length(at)) out.at = substr(at, 0, 64);
	if (length(mode)) out.mode = substr(mode, 0, 32);
	if (length(duration)) out.duration = substr(duration, 0, 32);
	return out;
}
function banip_summary() {
	if (!fs.access(banipInit, 'x') && !fs.access(banipService, 'x')) return null;
	let luci = fs.stat(banipLuci)?.type == 'file';
	let unavailable = { installed: true, available: false, status: 'unavailable',
		entries: null, feeds: null, local_lists: null, last_run: null, luci };
	let path = fs.lstat(banipRuntime) ? banipRuntime : '/var/run/banip_runtime.json';
	let st = fs.lstat(path);
	if (st?.type != 'file' || st.size <= 0 || st.size > 65536) return unavailable;
	let data = null;
	try { data = json(fs.readfile(path, 65536)); } catch (e) { data = null; }
	if (type(data) != 'object') return unavailable;
	let rawStatus = type(data.status) == 'string' ? trim(data.status) : '';
	let status = lc(match(rawStatus, /^([a-zA-Z][a-zA-Z0-9_-]{0,31})/)?.[1] || '');
	if (!length(status)) return unavailable;
	let parsedFeeds = banip_feeds(data.active_feeds);
	return {
		installed: true,
		available: true,
		status,
		entries: banip_entries(data.element_count),
		feeds: parsedFeeds ? parsedFeeds.feeds : null,
		local_lists: parsedFeeds ? parsedFeeds.local_lists : null,
		last_run: banip_last_run(data.last_run),
		luci
	};
}
/* AdGuard Home's API takes 0.3-0.6 s; pages asking within 30 s share
   the answer. Any change made here clears it. */
let engineCache = {};
function engine(summary) {
	let key = summary ? 'summary' : 'plain', hit = engineCache[key];
	let value;
	if (hit && time() - hit.at < 30 && time() >= hit.at) value = hit.value;
	else {
		value = protection('engine', null, summary);
		engineCache[key] = { at: time(), value };
	}
	if (!summary) {
		let b = banip_summary();
		if (b) return { ...value, banip: b };
	}
	return value;
}
function changed(value) {
	engineCache = {};
	return value;
}
// Local collector only: reuse the checked listener without exposing DNS answers over RPC.
if (this?.activityCollector === true)
	return () => client({})('querylog?limit=100')?.data;

return { 'easywrt.protection': {
	engine: { args: { summary: false }, call: req => engine(req.args.summary) },
	toggle: { args: { enabled: false }, call: req => changed((type(req.args.enabled) == 'bool' || req.args.enabled === 0 || req.args.enabled === 1) ? protection('toggle', !!req.args.enabled) : { error: 'invalid' }) },
	pair: { args: { user: '', password: '' }, call: req => changed(pair(req.args)) },
	unpair: { call: () => changed(unpair()) },
	snapshot: { args: { user: '', password: '' }, call: req => run(req.args, false) },
	services: { args: { user: '', password: '' }, call: req => run(req.args, false, api => ({ services: serviceCatalog(api) })) },
	configure: { args: { user: '', password: '', action: '', value: '' }, call: req => changed(run(req.args, true)) },
	detect: { call: () => lifecycle('detect') },
	review: { args: { action: '', choice: '', options: {} }, call: lifecycle_review },
	apply: { args: { action: '', choice: '', options: {} }, call: req => changed(lifecycle_apply(req)) },
	lifecycle_detect: { call: () => lifecycle('detect') },
	lifecycle_review: { args: { action: '', choice: '', options: {} }, call: lifecycle_review },
	lifecycle_apply: { args: { action: '', choice: '', options: {} }, call: req => changed(lifecycle_apply(req)) }
} };
