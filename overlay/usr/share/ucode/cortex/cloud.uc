import * as fs from 'fs';

const DIR = '/etc/easywrt-cloud';
const FILE = DIR + '/config.json';
const CURL = '/usr/bin/curl';

function credentials(c) {
	return type(c) == 'object' && type(c.origin) == 'string' &&
		index(c.origin, '\x00') < 0 && index(c.origin, '\n') < 0 && length(c.origin) <= 147 &&
		match(c.origin, /^https:\/\/[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/) &&
		type(c.token) == 'string' && length(c.token) == 64 && match(c.token, /^[0-9a-f]{64}$/);
}

function decode(path, limit) {
	if (fs.stat(path)?.size > limit) return null;
	try { return json(fs.readfile(path, limit)); } catch (e) { return null; }
}

function private_dir() {
	let st = fs.lstat(DIR);
	return st?.type == 'directory' && st.uid == 0 && st.mode == 0o700;
}

function load_config() {
	if (!private_dir()) return null;
	let st = fs.lstat(FILE);
	if (st?.type != 'file' || st.uid != 0 || st.mode != 0o600) return null;
	let c = decode(FILE, 512);
	return credentials(c) ? c : null;
}

function write_private(path, data) {
	let f = fs.open(path, 'wx', 0o600);
	if (!f) return false;
	let n = f.write(data);
	let closed = f.close();
	return closed && n == length(data);
}

function save(c, id) {
	if (!private_dir() && (!fs.mkdir(DIR, 0o700) || !private_dir())) return false;
	let tmp = FILE + '.' + id;
	if (write_private(tmp, sprintf('%J', { origin: c.origin, token: c.token })) && fs.rename(tmp, FILE)) return true;
	fs.unlink(tmp);
	return false;
}

function count_ok(n) {
	return type(n) == 'int' && n >= 0 && n <= 9007199254740991;
}

function history(r, days) {
	let bad = { error: 'invalid_response' };
	if (type(r) != 'object' || type(r.days) != 'int' || r.days != days ||
	    !count_ok(r.windows) || !count_ok(r.total) || !count_ok(r.dropped) ||
	    type(r.domains) != 'array' || length(r.domains) > 2000) return bad;
	let domains = [];
	for (let d in r.domains) {
		if (type(d) != 'object' || !count_ok(d.queries) || !d.queries ||
		    type(d.name) != 'string' || length(d.name) > 253 || index(d.name, '\x00') >= 0 || index(d.name, '\n') >= 0 ||
		    !match(d.name, /^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/)) return bad;
		for (let label in split(d.name, '.'))
			if (!length(label) || length(label) > 63 || substr(label, 0, 1) == '-' || substr(label, -1) == '-') return bad;
		push(domains, { name: d.name, queries: d.queries });
	}
	return { days, windows: r.windows, total: r.total, dropped: r.dropped, domains };
}

// Only fixed options, a random RAM path and a validated URL reach the shell.
function request(tmp, c, path, body) {
	let cfg = 'header = "Authorization: Bearer ' + c.token + '"\n';
	if (!write_private(tmp + '/auth', cfg) || (body && !write_private(tmp + '/body', body)))
		return { error: 'storage' };
	let cmd = CURL + " -q --silent --proto '=https' --max-redirs 0 --connect-timeout 4 --max-time " + (body ? '20' : '4') +
		" --noproxy '*' --max-filesize 600000 --config " + tmp + '/auth' +
		(body ? " -X PUT -H 'Content-Type: application/json' --data-binary @" + tmp + '/body' : '') +
		" -o " + tmp + "/reply -w '%{http_code}' '" + c.origin + path + "' 2>/dev/null";
	let p = fs.popen(cmd, 'r');
	if (!p) return { error: 'transport' };
	let status = p.read(4);
	if (p.close() != 0) return { error: 'transport' };
	if (status == '401' || status == '403') return { error: 'unauthorized' };
	if (!match(status, /^2[0-9]{2}$/)) return { error: 'http' };
	return { ok: true };
}

export function cloud(action, args) {
	let c = load_config(), curl = !!fs.access(CURL, 'x');
	if (action == 'status') return { configured: !!c, origin: c?.origin || '', curl };
	if (action == 'disconnect') {
		if (!fs.lstat(DIR) || (private_dir() && (!fs.lstat(FILE) || fs.unlink(FILE)))) return { ok: true };
		return { error: 'storage' };
	}
	let path, body, days = args?.days;
	if (action == 'connect') {
		if (!credentials(args)) return { error: 'invalid_credentials' };
		c = args;
		path = '/v1/status';
	} else if (action == 'upload') {
		if (type(args?.snapshot) != 'object') return { error: 'invalid_snapshot' };
		body = sprintf('%J', args.snapshot);
		if (length(body) > 600000) return { error: 'too_large' };
		path = '/v1/snapshots';
	} else if (action == 'history') {
		if (type(days) != 'int' || (days != 1 && days != 7 && days != 30)) return { error: 'invalid_days' };
		path = '/v1/history?days=' + days;
	} else return { error: 'invalid_action' };
	if (!c) return { error: 'not_configured' };
	if (!curl) return { error: 'curl_missing' };
	let id = trim(fs.readfile('/proc/sys/kernel/random/uuid') || '');
	let tmp = '/tmp/easywrt-cloud-' + id;
	if (!match(id, /^[0-9a-f-]{36}$/) || !fs.mkdir(tmp, 0o700)) return { error: 'storage' };
	let result = request(tmp, c, path, body);
	if (result.ok) {
		let reply = decode(tmp + '/reply', 600000);
		if (action == 'history') result = history(reply, days);
		else if (type(reply) != 'object' || reply.ok !== true) result = { error: 'invalid_response' };
	}
	for (let file in ['auth', 'body', 'reply']) fs.unlink(tmp + '/' + file);
	fs.rmdir(tmp);
	if (result.ok && action == 'connect' && !save(c, id)) return { error: 'storage' };
	return result;
};
