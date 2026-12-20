'use strict';
import * as fs from 'fs';
import * as socket from 'socket';

// Only recognize the web listener, never dns.port, pprof or an RPC-supplied address.
function listener(config) {
	let http = false, legacy;
	for (let line in split(config || '', '\n')) {
		if (match(line, /^[^ #\t]/)) http = !!match(line, /^http:\s*(#.*)?$/);
		let m = http ? match(line, /^  address:\s*['"]?(127\.0\.0\.1|0\.0\.0\.0|\[::\]|\[::1\])?:([0-9]+)['"]?\s*(#.*)?$/) : null;
		if (m) return { host: m[1] == '[::1]' ? '::1' : '127.0.0.1', port: int(m[2], 10) };
		m = match(line, /^bind_port:\s*([0-9]+)\s*(#.*)?$/);
		if (m) legacy = { host: '127.0.0.1', port: int(m[1], 10) };
	}
	return legacy;
}

// HTTP/1.0 for close-delimited Go responses. No redirects, subprocesses or cookies.
function exchange(s, wire) {
	for (let opt in [socket.SO_RCVTIMEO, socket.SO_SNDTIMEO])
		if (!s.setopt(socket.SOL_SOCKET, opt, { sec: 1, usec: 0 })) return null;
	let deadline = time() + 2, raw = '';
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

function client(args) {
	let addr = listener(fs.readfile('/etc/adguardhome/adguardhome.yaml', 524288));
	if (!addr || addr.port < 1 || addr.port > 65535) die('listener');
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
		let raw = exchange(s, wire);
		s.close();
		if (!raw) die('response');
		let code = match(raw, /^HTTP\/1\.[01] ([0-9]{3}) /)?.[1], sep = index(raw, '\r\n\r\n');
		if (code == '401' || code == '403') die('auth');
		if (code == '404' || code == '405') return null;
		if (code == '429') die('limited');
		if (sep < 0 || !code || substr(code, 0, 1) != '2') die('rejected');
		if (data != null) return true;
		let value = json(substr(raw, sep + 4));
		return type(value) == 'object' ? value : null;
	};
}

function domain(name) {
	if (!name || length(name) > 253 || index(name, '.') < 0 || match(name, /[^a-z0-9.-]|\.[0-9]+$/)) return false;
	for (let label in split(name, '.'))
		if (!match(label, /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/)) return false;
	return true;
}
function upstream(value) {
	let urls = split(value, '\n');
	if (length(urls) > 8) die('upstream');
	for (let url in urls) {
		let m = match(url, /^https:\/\/([a-z0-9.-]+)(:[0-9]{1,5})?\/[a-zA-Z0-9._~\/-]*$/);
		if (!m || !domain(m[1]) || length(url) > 512 || (m[2] && (int(substr(m[2], 1), 10) < 1 || int(substr(m[2], 1), 10) > 65535))) die('upstream');
	}
	return urls;
}
function rules(info) {
	if (type(info?.user_rules) != 'array') return null;
	let names = [];
	for (let line in info.user_rules) {
		if (type(line) != 'string') return null;
		let name = match(line, /^\|\|([^\^]+)\^$/)?.[1];
		if (domain(name)) push(names, name);
	}
	return names;
}
function flag(value) { return type(value) == 'bool' ? value : null; }
function inspect(api) {
	let status = api('status');
	if (flag(status?.protection_enabled) == null) die('unsupported');
	let filters = api('filtering/status'), search = api('safesearch/status');
	let log = api('querylog/config') || api('querylog_info'), dns = api('dns_info');
	return { protection: status.protection_enabled, filtering: type(filters?.interval) == 'int' ? flag(filters.enabled) : null,
		search: flag(search?.enabled), logging: flag(log?.enabled), domains: rules(filters),
		upstream: type(dns?.upstream_dns) == 'array' && !dns.upstream_dns_file ? length(dns.upstream_dns) : null };
}
function change(api, action, value) {
	let enabled = value == 'on', ok;
	if (action == 'add' || action == 'remove') {
		if (!domain(value)) die('domain');
		let info = api('filtering/status'), names = rules(info);
		if (!names) die('unsupported');
		let line = '||' + value + '^', list = info.user_rules;
		if (action == 'add') {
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
function run(args, write) {
	try {
		let api = client(args);
		return write ? change(api, args.action, args.value || '') : inspect(api);
	} catch (e) {
		let errors = ['listener','credentials','offline','response','auth','limited','rejected','unsupported','domain','upstream','duplicate','missing','invalid'];
		return { error: index(errors, e.message) >= 0 ? e.message : 'response' };
	}
}
return { 'easywrt.protection': {
	snapshot: { args: { user: '', password: '' }, call: req => run(req.args, false) },
	configure: { args: { user: '', password: '', action: '', value: '' }, call: req => run(req.args, true) }
} };
