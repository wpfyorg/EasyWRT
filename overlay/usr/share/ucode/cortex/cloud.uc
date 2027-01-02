import * as fs from 'fs';
import * as common from 'cortex.common';
import * as update from 'cortex.update';

const DIR = '/etc/easywrt-cloud';
const FILE = DIR + '/config.json';
const CURL = '/usr/bin/curl';
const EASY_ORIGIN = 'https://' + 'easywrt.bricksgenius.com';
const PAIR = DIR + '/pair.json';
const PASS = DIR + '/passphrase';
const OPTIONS = DIR + '/options.json';
const LAST_BACKUP = DIR + '/backup.json';
const STATE = DIR + '/state.json';
const VSTATE = '/tmp/easywrt-cloud.state.json';
const CRONTAB = '/etc/crontabs/root';
const CRONTAB_INSTALL = 'crontab -';
const CRONTAB_LOCK = '/var/lock/cortex-crontab.lock';
const CRON_INIT = '/etc/init.d/cron';
const OPENSSL = '/usr/bin/openssl';
const SYSUPGRADE = '/sbin/sysupgrade';
const TAR = '/bin/tar';
const REBOOT = '/sbin/reboot';
const WIFI = '/sbin/wifi';
const UBUS = '/bin/ubus';
const NLBW = '/usr/sbin/nlbw';
const SERVICE = '/usr/libexec/easywrt-cloud.uc';
const RRD_DIR = '/tmp/rrd';
const RRDTOOL = '/usr/bin/rrdtool';
const TP_STATE = '/tmp/easywrt-cloud-throughput.json';
const TP_CACHE = '/tmp/easywrt-cloud-throughput-cache.json';
const BACKUP_LIMIT = 2 * 1024 * 1024;
const HISTORY_LOCK = '/tmp/easywrt-cloud-history.lock';
const ANALYTICS_LOCK = '/etc/easywrt-analytics/.lock';
const ANALYTICS_SAMPLER_LOCK = '/etc/easywrt-analytics/.sampler.lock';
const ANALYTICS_INIT = '/etc/init.d/easywrt-analytics';
const HISTORY_JOB = '/tmp/easywrt-cloud-history-job.json';
const HISTORY_PLAIN = 4 * 1024 * 1024;
const HISTORY_LIST = 2 * 1024 * 1024;
const HISTORY_DAYS = [7, 30, 90];
const APK = '/usr/bin/apk';
const OPKG = '/bin/opkg';
const OPKG_ALT = '/usr/bin/opkg';
const OPKG_LOCK = '/var/lock/opkg.lock';
const APK_LOCK = '/lib/apk/db/lock';
const INSTALL_PKG = 'openssl-util';
const INSTALL_MIN_KB = 4096;
const INSTALL_FILE = DIR + '/install.json';
const DAY = 86400;
const TOTALS_MARKER = '{"scope":"totals"}';
const USAGE_TABLE = "CREATE TABLE IF NOT EXISTS usage (period TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'), segment TEXT NOT NULL, at INTEGER NOT NULL, rx INTEGER NOT NULL CHECK (rx >= 0), tx INTEGER NOT NULL CHECK (tx >= 0), PRIMARY KEY (period, segment)) STRICT";
const SCHEMA = [
	"CREATE TABLE IF NOT EXISTS snapshots (id TEXT PRIMARY KEY NOT NULL, since INTEGER NOT NULL, at INTEGER NOT NULL CHECK (at >= since), domains TEXT NOT NULL CHECK (json_type(domains) = 'object'), total INTEGER NOT NULL CHECK (total >= 0), dropped INTEGER NOT NULL CHECK (dropped >= 0), archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))) STRICT",
	"CREATE INDEX IF NOT EXISTS snapshots_at ON snapshots(at)",
	"CREATE INDEX IF NOT EXISTS pending ON snapshots(at) WHERE archived = 0",
	USAGE_TABLE
];
const USAGE_UPSERT = "INSERT INTO usage(period, segment, at, rx, tx) VALUES (?, ?, ?, ?, ?) ON CONFLICT(period, segment) DO UPDATE SET at=excluded.at, rx=excluded.rx, tx=excluded.tx WHERE excluded.at > usage.at";
const UPSERT = "INSERT INTO snapshots(id, since, at, domains, total, dropped) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET since=excluded.since, at=excluded.at, domains=excluded.domains, total=excluded.total, dropped=excluded.dropped, archived=0 WHERE excluded.at > snapshots.at OR (excluded.at = snapshots.at AND (excluded.total > snapshots.total OR (excluded.total = snapshots.total AND excluded.domains = '" + TOTALS_MARKER + "' AND excluded.domains != snapshots.domains)))";

function interval_ok(n) {
	return type(n) == 'int' && (n == 1 || n == 5 || n == 15 || n == 30 || n == 60);
}

function provider(c) {
	return c?.provider == null ? 'cloudflare' : c.provider;
}

function turso_url(u) {
	if (type(u) != 'string' || index(u, '\x00') >= 0 || index(u, '\n') >= 0) return null;
	let host;
	if (substr(u, 0, 9) == 'libsql://') host = substr(u, 9);
	else if (substr(u, 0, 8) == 'https://') host = substr(u, 8);
	else return null;
	if (length(host) > 253 || !match(host, /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9-]+)*\.turso\.io$/)) return null;
	return 'https://' + host;
}

function credentials(c) {
	if (type(c) != 'object') return false;
	if (c.interval != null && !interval_ok(c.interval)) return false;
	let p = provider(c);
	if (p == 'cloudflare') {
		return type(c.origin) == 'string' &&
			index(c.origin, '\x00') < 0 && index(c.origin, '\n') < 0 && length(c.origin) <= 147 &&
			match(c.origin, /^https:\/\/[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/) &&
			type(c.token) == 'string' && length(c.token) == 64 && match(c.token, /^[0-9a-f]{64}$/);
	}
	if (p == 'turso') {
		return turso_url(c.url) != null &&
			type(c.token) == 'string' && length(c.token) <= 2048 &&
			index(c.token, '\x00') < 0 && index(c.token, '\n') < 0 &&
			match(c.token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
	}
	if (p == 'easywrt') {
		return type(c.token) == 'string' && length(c.token) == 64 && match(c.token, /^[0-9a-f]{64}$/);
	}
	return false;
}

function normalized(c) {
	let p = provider(c);
	let out = { provider: p, token: c.token, interval: exists(c, 'interval') ? c.interval : 5 };
	if (p == 'turso') out.url = turso_url(c.url);
	else if (p == 'cloudflare') {
		out.origin = c.origin;
		if (exists(c, 'throughput')) out.throughput = c.throughput === true;
	}
	return out;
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
	let c = decode(FILE, 4096);
	return credentials(c) ? normalized(c) : null;
}

function write_private(path, data) {
	let f = fs.open(path, 'wx', 0o600);
	if (!f) return false;
	let n = f.write(data);
	let closed = f.close();
	return closed && n == length(data);
}

function ram_private(path, limit) {
	let st;
	try { st = fs.lstat(path); } catch (e) { return null; }
	if (st?.type != 'file' || st.uid != 0 || (st.mode & 0o022)) return null;
	return decode(path, limit);
}

function save(c, id) {
	if (!private_dir() && (!fs.mkdir(DIR, 0o700) || !private_dir())) return false;
	let tmp = FILE + '.' + id;
	if (write_private(tmp, sprintf('%J', normalized(c))) && fs.rename(tmp, FILE)) return true;
	fs.unlink(tmp);
	return false;
}

const PERIOD = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/* fixed commands only; no uci module, so the host tests need just fs */
function uci_get(opt) {
	let p = fs.popen("uci -q get 'nlbwmon.@nlbwmon[0]." + opt + "' 2>/dev/null", 'r');
	if (!p) return null;
	let v = trim(p.read('all') || '');
	p.close();
	return length(v) ? v : null;
}

function cursor_nlbwmon() {
	if (!fs.access('/etc/config/nlbwmon')) return null;
	return { interval: uci_get('database_interval') ?? '1', dir: uci_get('database_directory') ?? '/var/lib/nlbwmon' };
}

function count_ok(n) {
	return type(n) == 'int' && n >= 0 && n <= 9007199254740991;
}

function dev_valid(dev) {
	return type(dev) == 'string' && match(dev, /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/);
}

function is_num(v) {
	return (type(v) == 'int' || type(v) == 'double') && v == v;
}

function throughput_state() {
	let s = ram_private(TP_STATE, 8192), devs = {};
	if (type(s) == 'object' && type(s.last_upload) == 'int' && s.last_upload >= 0 && type(s.devs) == 'object') {
		for (let dev, ts in s.devs)
			if (dev_valid(dev) && type(ts) == 'int' && ts > 0) devs[dev] = ts;
		let next_try = type(s.next_try) == 'int' && s.next_try > 0 ? s.next_try : 0;
		let cursor = type(s.cursor) == 'int' && s.cursor >= 0 ? s.cursor : 0;
		return { last_upload: s.last_upload, next_try: next_try, devs: devs, cursor: cursor,
			upgrade_needed: s.upgrade_needed === true };
	}
	return { last_upload: 0, next_try: 0, devs: {}, cursor: 0, upgrade_needed: false };
}

function save_throughput_state(st) {
	let data = sprintf('%J', st);
	if (length(data) > 8192) return false;
	let tmp = TP_STATE + '.' + trim(fs.readfile('/proc/sys/kernel/random/uuid', 36) || '');
	if (write_private(tmp, data) && fs.rename(tmp, TP_STATE)) return true;
	fs.unlink(tmp);
	return false;
}

function throughput_reply(reply, dev) {
	let bad = { error: 'invalid_response' };
	if (type(reply) != 'object' || reply.dev != dev || type(reply.rows) != 'array' || length(reply.rows) > 1000) return bad;
	let rows = [];
	for (let row in reply.rows) {
		if (type(row) != 'array' || length(row) != 3 || !count_ok(row[0]) ||
		    !is_num(row[1]) || row[1] < 0 || row[1] > 1e300 ||
		    !is_num(row[2]) || row[2] < 0 || row[2] > 1e300) return bad;
		push(rows, [row[0], row[1], row[2]]);
	}
	return { dev: dev, rows: rows };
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

function host_valid(host) {
	if (type(host) != 'string' || length(host) > 253 || !match(host, /^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/)) return false;
	for (let label in split(host, '.'))
		if (!length(label) || length(label) > 63 || substr(label, 0, 1) == '-' || substr(label, -1) == '-') return false;
	return true;
}

// Mirror the Worker's snapshot validation so only valid rows reach Turso.
function snapshot_row(s, now) {
	if (type(s) != 'object') return null;
	let id = s.id, since = s.since, at = s.at, dropped = s.dropped, domains = s.domains;
	if (type(id) != 'string' || !match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)) return null;
	if (!count_ok(since) || !count_ok(at) || since > at || at < now - 30 * DAY || at > now + 300) return null;
	if (!count_ok(dropped) || type(domains) != 'object') return null;
	if (length(keys(domains)) > 2000) return null;
	let scope = s.scope == null ? 'domains' : s.scope;
	let total = 0, count = 0;
	if (scope == 'totals') {
		if (length(keys(domains)) || length(keys(s)) != 7 || !count_ok(s.total)) return null;
		total = s.total;
	} else if (scope == 'domains') {
		if (length(keys(s)) != (exists(s, 'scope') ? 6 : 5)) return null;
		for (let name, n in domains) {
			if (!host_valid(name) || !count_ok(n) || n <= 0) return null;
			total += n;
			if (!count_ok(total)) return null;
		}
	} else return null;
	return {
		id: lc(id), since, at, dropped, total,
		domains: scope == 'totals' ? TOTALS_MARKER : sprintf('%J', domains)
	};
}

function text_arg(v) { return { type: 'text', value: v }; }
function int_arg(v) { return { type: 'integer', value: sprintf('%d', v) }; }
function stmt(sql, args) {
	let out = { type: 'execute', stmt: { sql } };
	if (args) out.stmt.args = args;
	return out;
}
function pipeline(list) {
	push(list, { type: 'close' });
	return sprintf('%J', { requests: list });
}

function turso_connect_body() {
	let req = [];
	for (let sql in SCHEMA) push(req, stmt(sql));
	push(req, stmt('SELECT count(*) AS windows FROM snapshots'));
	return pipeline(req);
}

function results_ok(reply, expected) {
	if (type(reply) != 'object' || type(reply.results) != 'array' || length(reply.results) != expected) return false;
	for (let i = 0; i < expected; i++) {
		let r = reply.results[i];
		if (type(r) != 'object' || r.type != 'ok' || type(r.response) != 'object') return false;
		if (i == expected - 1) {
			if (r.response.type != 'close') return false;
		} else if (r.response.type != 'execute' || type(r.response.result) != 'object') return false;
	}
	return true;
}

function cell_int(c) {
	if (type(c) != 'object' || c.type != 'integer') return null;
	if (type(c.value) == 'int') return count_ok(c.value) ? c.value : null;
	if (type(c.value) != 'string' || !match(c.value, /^[0-9]+$/)) return null;
	let n = int(c.value);
	return count_ok(n) ? n : null;
}

function cell_text(c) {
	return type(c) == 'object' && c.type == 'text' && type(c.value) == 'string' ? c.value : null;
}

function turso_connect_ok(reply) {
	if (!results_ok(reply, 6)) return { error: 'invalid_response' };
	let rows = reply.results[4].response.result.rows;
	if (type(rows) != 'array' || length(rows) != 1 || type(rows[0]) != 'array' ||
	    length(rows[0]) < 1 || cell_int(rows[0][0]) == null) return { error: 'invalid_response' };
	return { ok: true };
}

function turso_upload_body(row, now) {
	let req = [
		stmt(UPSERT, [
			text_arg(row.id), int_arg(row.since), int_arg(row.at), text_arg(row.domains),
			int_arg(row.total), int_arg(row.dropped)
		]),
		stmt('DELETE FROM snapshots WHERE at < ?', [int_arg(now - 365 * DAY)])
	];
	return pipeline(req);
}

function turso_upload_ok(reply) {
	return results_ok(reply, 3) ? { ok: true } : { error: 'invalid_response' };
}

function turso_history_body(days, now) {
	let cutoff = now - days * DAY;
	let req = [
		stmt('SELECT count(*) AS windows, coalesce(sum(total),0) AS total, coalesce(sum(dropped),0) AS dropped FROM snapshots WHERE at >= ?', [int_arg(cutoff)]),
		stmt("SELECT j.key AS name, sum(j.value) AS queries FROM snapshots s, json_each(s.domains) j WHERE s.at >= ? AND j.type = 'integer' GROUP BY j.key ORDER BY queries DESC, name LIMIT 50", [int_arg(cutoff)])
	];
	return pipeline(req);
}

function turso_usage_put_body(u, now) {
	let req = [
		stmt(USAGE_TABLE),
		stmt(USAGE_UPSERT, [
			text_arg(u.period), text_arg(u.segment), int_arg(u.at), int_arg(u.rx), int_arg(u.tx)
		]),
		stmt('DELETE FROM usage WHERE at < ?', [int_arg(now - 400 * DAY)])
	];
	return pipeline(req);
}

function turso_usage_put_ok(reply) {
	return results_ok(reply, 4) ? { ok: true } : { error: 'invalid_response' };
}

function turso_usage_get_body(period, exclude) {
	return pipeline([
		stmt('SELECT count(*), coalesce(sum(rx),0), coalesce(sum(tx),0) FROM usage WHERE period = ? AND segment != ?',
			[text_arg(period), text_arg(exclude)])
	]);
}

function turso_usage_get(reply, period) {
	if (!results_ok(reply, 2)) return { error: 'invalid_response' };
	let rows = reply.results[0].response.result.rows;
	if (type(rows) != 'array' || length(rows) != 1 || type(rows[0]) != 'array' || length(rows[0]) < 3)
		return { error: 'invalid_response' };
	let segments = cell_int(rows[0][0]), rx = cell_int(rows[0][1]), tx = cell_int(rows[0][2]);
	if (segments == null || rx == null || tx == null) return { error: 'invalid_response' };
	return { period, segments, rx, tx };
}

function usage_reply(reply, period) {
	return type(reply) == 'object' && reply.period == period && count_ok(reply.segments) &&
		count_ok(reply.rx) && count_ok(reply.tx)
		? { period: reply.period, segments: reply.segments, rx: reply.rx, tx: reply.tx } : { error: 'invalid_response' };
}

function turso_history(reply, days) {
	let bad = { error: 'invalid_response' };
	if (!results_ok(reply, 3)) return bad;
	let summary = reply.results[0].response.result;
	let hosts = reply.results[1].response.result;
	if (type(summary.rows) != 'array' || length(summary.rows) != 1) return bad;
	let row = summary.rows[0];
	if (type(row) != 'array' || length(row) < 3) return bad;
	let windows = cell_int(row[0]), total = cell_int(row[1]), dropped = cell_int(row[2]);
	if (windows == null || total == null || dropped == null) return bad;
	if (type(hosts.rows) != 'array') return bad;
	let domains = [];
	for (let r in hosts.rows) {
		if (type(r) != 'array' || length(r) < 2) return bad;
		let name = cell_text(r[0]), queries = cell_int(r[1]);
		if (name == null || queries == null) return bad;
		push(domains, { name, queries });
	}
	return history({ days, windows, total, dropped, domains }, days);
}

// Only fixed options, a random RAM path and a validated URL reach the shell.
function request(tmp, c, method, path, body, mime, maxsize, allow404, timeout, bodyfile, headers) {
	for (let n in [ 'auth', 'body', 'reply' ]) fs.unlink(tmp + '/' + n);
	let auth = c?.token != null;
	if (auth) {
		let cfg = 'header = "Authorization: Bearer ' + c.token + '"\n';
		if (!write_private(tmp + '/auth', cfg)) return { error: 'storage' };
	}
	if (body != null && !write_private(tmp + '/body', body)) return { error: 'storage' };
	let has_body = body != null || bodyfile != null;
	let origin = c.provider == 'turso' ? c.url : c.provider == 'easywrt' ? EASY_ORIGIN : c.origin;
	// History calls pass their own headers and read the plain status themselves.
	let raw = type(headers) == 'string';
	let cmd = CURL + " -q --silent --proto '=https' --max-redirs 0 --connect-timeout 4 --max-time " +
		(timeout ?? (has_body ? 20 : 4)) +
		" --noproxy '*' --max-filesize " + (maxsize || 600000) + (auth ? ' --config ' + tmp + '/auth' : '') +
		(raw ? headers : '') + (has_body || raw ? ' -X ' + method : '') +
		(has_body ? " -H 'Content-Type: " + (mime || 'application/json') + "' --data-binary @" + (bodyfile || tmp + '/body') : '') +
		" -o " + tmp + "/reply -w '%{http_code}' '" + origin + path + "' 2>/dev/null";
	let p = fs.popen(cmd, 'r');
	if (!p) return { error: 'transport' };
	let status = p.read(4);
	if (p.close() != 0) return { error: 'transport' };
	if (raw) return { ok: !!match(status, /^2[0-9]{2}$/), status: int(status), path: tmp + '/reply' };
	if (status == '401' || status == '403') return { error: 'unauthorized' };
	if (status == '404' && allow404) return { error: 'http', status: 404 };
	if (status == '500' && allow404) return { error: 'http', status: 500 };
	if (status == '400' || status == '413') return { error: 'rejected' };
	if (!match(status, /^2[0-9]{2}$/)) return allow404 ? { error: 'http', status: match(status, /^[0-9]{3}$/) ? +status : 0 } : { error: 'http' };
	return { ok: true };
}

function read_text(path, limit) {
	try {
		let st = fs.stat(path);
		if (!st || st.type != 'file') return null;
		let s = fs.readfile(path, limit + 1);
		if (type(s) != 'string' || length(s) > limit) return null;
		return s;
	} catch (e) { return null; }
}

function read_private(path, limit) {
	let st = fs.lstat(path);
	if (st?.type != 'file' || st.uid != 0 || st.mode != 0o600) return null;
	return decode(path, limit);
}

function gentle_unlink(path) {
	try { if (fs.lstat(path)) return !!fs.unlink(path); } catch (e) {}
	return false;
}

function rmrf(path) {
	let st = fs.lstat(path);
	if (!st) return true;
	if (st.type == 'directory') {
		let names = fs.lsdir(path) ?? [];
		for (let n in names) if (!rmrf(path + '/' + n)) return false;
		return !!fs.rmdir(path);
	}
	return !!fs.unlink(path);
}

function save_private(path, data) {
	let tmp = path + '.new';
	gentle_unlink(tmp);
	if (!write_private(tmp, data)) return false;
	if (fs.rename(tmp, path)) return true;
	gentle_unlink(tmp);
	return false;
}

function random_uuid() {
	let id = trim(fs.readfile('/proc/sys/kernel/random/uuid') || '');
	return match(id, /^[0-9a-f-]{36}$/) ? id : null;
}

function make_tmp() {
	let id = random_uuid();
	if (!id) return null;
	let tmp = '/tmp/easywrt-cloud-' + id;
	if (!fs.mkdir(tmp, 0o700)) return null;
	return { id, tmp };
}

function drop_tmp(t) {
	if (t) rmrf(t.tmp);
}

function hexenc(s) {
	let out = '';
	for (let i = 0; i < length(s); i++) out += sprintf('%02x', ord(s, i));
	return out;
}

function rand_bytes(n) {
	try {
		let raw = fs.readfile('/dev/urandom', n);
		if (type(raw) == 'string' && length(raw) == n) return raw;
	} catch (e) {}
	return null;
}

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function sh(cmd) {
	let p = fs.popen(cmd, 'r');
	if (!p) return { rc: -1, out: '' };
	let out = p.read('all') ?? '';
	let rc = p.close();
	return { rc: type(rc) == 'int' ? rc : -1, out: out };
}

function clean_detail(s) {
	if (type(s) != 'string') s = '';
	s = replace(replace(s, /[[:cntrl:]]/g, ' '), /\s+/g, ' ');
	s = trim(s);
	return length(s) > 200 ? substr(s, 0, 200) : s;
}

function bytes_equal(a, b) {
	if (type(a) != 'string' || type(b) != 'string' || length(a) != length(b)) return false;
	let diff = 0;
	for (let i = 0; i < length(a); i++) diff |= ord(a, i) ^ ord(b, i);
	return diff == 0;
}

function router_timezone() {
	let r = sh("uci -q get system.@system[0].zonename 2>/dev/null");
	let z = r.rc == 0 ? trim(r.out) : '';
	if (length(z) && length(z) <= 64 && !match(z, /[[:cntrl:]]/)) return z;
	return 'UTC';
}

function last_backup_load() {
	let s = read_private(LAST_BACKUP, 1024);
	if (type(s) != 'object' || type(s.at) != 'int' || s.at <= 0) return null;
	if (s.ok === true) return { at: s.at, ok: true };
	if (s.ok === false && type(s.error) == 'string' && length(s.error) <= 64)
		return { at: s.at, ok: false, error: s.error };
	return null;
}

function last_backup_save(ok, error) {
	let s = ok ? { at: time(), ok: true } : { at: time(), ok: false, error: clean_detail(error) };
	return save_private(LAST_BACKUP, sprintf('%J', s));
}

function options_load() {
	let out = { checkin: true, dns: true, devices: true, backups: true, backup_min: null, backup_hour: null };
	let raw = read_private(OPTIONS, 4096);
	if (type(raw) != 'object') return out;
	for (let k in ['checkin', 'dns', 'devices', 'backups'])
		if (type(raw[k]) == 'bool') out[k] = raw[k];
	if (type(raw.backup_min) == 'int' && raw.backup_min >= 0 && raw.backup_min < 60 &&
	    type(raw.backup_hour) == 'int' && raw.backup_hour >= 0 && raw.backup_hour < 24) {
		out.backup_min = raw.backup_min;
		out.backup_hour = raw.backup_hour;
	}
	return out;
}

function options_ensure() {
	let o = options_load();
	if (o.backup_min != null && o.backup_hour != null) return o;
	let r = rand_bytes(2);
	if (!r) return null;
	o.backup_min = ord(r, 0) % 60;
	o.backup_hour = ord(r, 1) % 24;
	if (!save_private(OPTIONS, sprintf('%J', o))) return null;
	return o;
}

function options_public(o) {
	return { checkin: o.checkin, dns: o.dns, devices: o.devices, backups: o.backups };
}

function cron_start() {
	if (sh(CRON_INIT + ' enabled || ' + CRON_INIT + ' enable >/dev/null 2>&1').rc != 0) return false;
	return sh(CRON_INIT + ' running || ' + CRON_INIT + ' start >/dev/null 2>&1').rc == 0;
}

function cron_backup(o) {
	return common.crontab_update(sprintf('%d %d * * * %s backup # easywrt-cloud-backup', o.backup_min, o.backup_hour, SERVICE),
		'# easywrt-cloud-backup', CRONTAB, CRONTAB_INSTALL, CRONTAB_LOCK).ok;
}

function cron_install(on) {
	let o = on ? options_ensure() : options_load();
	if (!o) return false;
	let lines = on ? [
		['* * * * * ' + SERVICE + ' checkin # easywrt-cloud-checkin', '# easywrt-cloud-checkin'],
		[sprintf('%d %d * * * %s backup # easywrt-cloud-backup', o.backup_min, o.backup_hour, SERVICE), '# easywrt-cloud-backup']
	] : [
		[null, '# easywrt-cloud-checkin'],
		[null, '# easywrt-cloud-backup']
	];
	for (let l in lines) {
		let r = common.crontab_update(l[0], l[1], CRONTAB, CRONTAB_INSTALL, CRONTAB_LOCK);
		if (!r.ok) {
			if (on && l[1] == '# easywrt-cloud-backup')
				common.crontab_update(null, '# easywrt-cloud-checkin', CRONTAB, CRONTAB_INSTALL, CRONTAB_LOCK);
			return false;
		}
	}
	if (on && !cron_start()) {
		common.crontab_update(null, '# easywrt-cloud-checkin', CRONTAB, CRONTAB_INSTALL, CRONTAB_LOCK);
		common.crontab_update(null, '# easywrt-cloud-backup', CRONTAB, CRONTAB_INSTALL, CRONTAB_LOCK);
		return false;
	}
	return true;
}

function pair_load() {
	let p = read_private(PAIR, 4096);
	if (type(p) != 'object' || type(p.poll) != 'string' || !match(p.poll, /^[0-9a-f]{64}$/) ||
	    type(p.expires) != 'int') return null;
	return p;
}

function passphrase_load() {
	let st = fs.lstat(PASS);
	if (st?.type != 'file' || st.uid != 0 || st.mode != 0o600) return null;
	let s = fs.readfile(PASS, 256);
	if (type(s) != 'string') return null;
	if (substr(s, -1) == '\n') s = substr(s, 0, length(s) - 1);
	if (length(s) < 8 || length(s) > 128 || match(s, /[[:cntrl:]]/)) return null;
	return s;
}

function backup_reason() {
	if (!fs.access(OPENSSL, 'x')) return 'missing';
	let r = sh(OPENSSL + ' version 2>/dev/null');
	if (r.rc != 0) return 'unavailable';
	let m = match(r.out, /OpenSSL ([0-9]+)\./);
	if (!m) return 'unavailable';
	return int(m[1]) >= 3 ? null : 'old';
}

function backup_available() {
	return backup_reason() === null;
}

let DIGEST = null;
try { DIGEST = require('digest'); } catch (e) {}
const KDF_CACHE = {};

function kdf_keys(pass, salt_hex) {
	if (!match(salt_hex, /^[0-9a-f]{32}$/)) return null;
	let ck = pass + ':' + salt_hex;
	if (KDF_CACHE[ck]) return KDF_CACHE[ck];
	let r = sh(OPENSSL + ' kdf -keylen 64 -kdfopt digest:SHA256 -kdfopt pass:' + shq(pass) +
		' -kdfopt hexsalt:' + salt_hex + ' -kdfopt iter:200000 PBKDF2 2>/dev/null');
	if (r.rc != 0) return null;
	let hex = replace(trim(r.out), /[^0-9a-fA-F]/g, '');
	if (length(hex) != 128) return null;
	hex = lc(hex);
	let out = { enc: substr(hex, 0, 64), mac: substr(hex, 64, 64) };
	KDF_CACHE[ck] = out;
	return out;
}

function encrypt_archive(plain, out, pass, tmp, salt_hex) {
	let salt = salt_hex ? hexdec(salt_hex) : rand_bytes(16), iv = rand_bytes(16);
	if (!salt || length(salt) != 16 || !iv) return { error: 'storage' };
	let keys = kdf_keys(pass, hexenc(salt));
	if (!keys) return { error: 'crypto' };
	let ctfile = tmp + '/ct';
	let r = sh(OPENSSL + ' enc -aes-256-cbc -K ' + keys.enc + ' -iv ' + hexenc(iv) +
		' -nosalt -in ' + shq(plain) + ' -out ' + shq(ctfile) + ' 2>/dev/null');
	if (r.rc != 0) return { error: 'crypto' };
	let ct = fs.readfile(ctfile, BACKUP_LIMIT + 1);
	if (type(ct) != 'string' || !length(ct) || length(ct) + 68 > BACKUP_LIMIT) return { error: 'too_large' };
	let prefix = 'EWB1' + salt + iv + ct;
	if (!write_private(tmp + '/prefix', prefix)) return { error: 'storage' };
	let macfile = tmp + '/mac';
	r = sh(OPENSSL + ' dgst -sha256 -mac HMAC -macopt hexkey:' + keys.mac + ' -binary -out ' +
		shq(macfile) + ' ' + shq(tmp + '/prefix') + ' 2>/dev/null');
	if (r.rc != 0) return { error: 'crypto' };
	let mac = fs.readfile(macfile, 64);
	if (type(mac) != 'string' || length(mac) != 32) return { error: 'crypto' };
	if (!write_private(out, prefix + mac)) return { error: 'storage' };
	return { ok: true };
}

function decrypt_archive(file, plain, pass, tmp) {
	let raw = null;
	try { raw = fs.readfile(file, BACKUP_LIMIT + 1); } catch (e) {}
	if (type(raw) != 'string' || length(raw) < 84 || length(raw) > BACKUP_LIMIT) return { error: 'invalid_backup' };
	if (substr(raw, 0, 4) != 'EWB1') return { error: 'invalid_backup' };
	let body_len = length(raw) - 32;
	let salt = substr(raw, 4, 16), iv = substr(raw, 20, 16), ct = substr(raw, 36, body_len - 36);
	if (!length(ct) || length(ct) % 16 != 0) return { error: 'invalid_backup' };
	let keys = kdf_keys(pass, hexenc(salt));
	if (!keys) return { error: 'crypto' };
	if (!write_private(tmp + '/prefix', substr(raw, 0, body_len))) return { error: 'storage' };
	let r = sh(OPENSSL + ' dgst -sha256 -mac HMAC -macopt hexkey:' + keys.mac + ' -binary -out ' +
		shq(tmp + '/maccheck') + ' ' + shq(tmp + '/prefix') + ' 2>/dev/null');
	if (r.rc != 0) return { error: 'crypto' };
	let expected = fs.readfile(tmp + '/maccheck', 64);
	if (!bytes_equal(expected, substr(raw, body_len, 32))) return { error: 'invalid_mac' };
	if (!write_private(tmp + '/ct', ct)) return { error: 'storage' };
	r = sh(OPENSSL + ' enc -d -aes-256-cbc -K ' + keys.enc + ' -iv ' + hexenc(iv) +
		' -nosalt -in ' + shq(tmp + '/ct') + ' -out ' + shq(plain) + ' 2>/dev/null');
	if (r.rc != 0) return { error: 'crypto' };
	return { ok: true };
}

function valid_archive(path) {
	let head = null;
	try { head = fs.readfile(path, 4); } catch (e) {}
	if (type(head) != 'string' || length(head) < 2 || ord(head, 0) != 0x1f || ord(head, 1) != 0x8b) return false;
	let r = sh(TAR + ' -tzf ' + shq(path) + ' 2>/dev/null');
	if (r.rc != 0) return false;
	let count = 0, has_etc = false;
	for (let line in split(r.out, '\n')) {
		if (!length(line)) continue;
		let p = line;
		if (substr(p, 0, 2) == './') p = substr(p, 2);
		if (!length(p)) continue;
		if (substr(p, 0, 1) == '/') return false;
		for (let seg in split(p, '/')) if (seg == '..') return false;
		if (substr(p, 0, 4) == 'etc/') has_etc = true;
		count++;
	}
	return count > 0 && has_etc;
}

function make_backup_file(tmp, pass) {
	let orig = tmp + '/orig.tar.gz';
	let r = sh(SYSUPGRADE + ' -b ' + shq(orig) + ' 2>/dev/null');
	if (r.rc != 0 || !fs.stat(orig)?.size) return { error: 'backup_failed' };
	let dir = tmp + '/x';
	if (!fs.mkdir(dir, 0o700)) return { error: 'storage' };
	r = sh(TAR + ' -xzf ' + shq(orig) + ' -C ' + shq(dir) + ' 2>/dev/null');
	if (r.rc != 0) return { error: 'backup_failed' };
	rmrf(dir + '/etc/' + 'easywrt-cloud');
	let clean = tmp + '/clean.tar.gz';
	r = sh(TAR + ' -czf ' + shq(clean) + ' -C ' + shq(dir) + ' . 2>/dev/null');
	if (r.rc != 0 || !fs.stat(clean)?.size) return { error: 'backup_failed' };
	let out = tmp + '/backup.ewb';
	let enc = encrypt_archive(clean, out, pass, tmp);
	if (!enc.ok) return enc;
	return { ok: true, path: out };
}

function version_string() {
	for (let path in ['/etc/openwrt_release', '/etc/os-release']) {
		let t = read_text(path, 8192);
		if (!t) continue;
		for (let line in split(t, '\n')) {
			let m = match(line, /^DISTRIB_DESCRIPTION=['"]?([^'"\n]+)['"]?$/);
			if (!m) m = match(line, /^PRETTY_NAME=['"]?([^'"\n]+)['"]?$/);
			if (m) {
				let v = trim(m[1]);
				if (length(v)) return length(v) > 64 ? substr(v, 0, 64) : v;
			}
		}
	}
	return null;
}

function cpu_collect(st) {
	let raw = read_text('/proc/stat', 16384);
	if (type(raw) != 'string') return null;
	let vals = split(trim(split(raw, '\n')[0]), /\s+/);
	if (length(vals) < 5 || vals[0] != 'cpu') return null;
	let total = 0, idle = 0;
	for (let i = 1; i < length(vals) && i <= 8; i++) {
		let n = +vals[i];
		if (!is_num(n)) break;
		total += n;
		if (i == 4 || i == 5) idle += n;
	}
	if (total <= 0) return null;
	let prev = st.cpu, pct;
	if (type(prev) == 'object' && is_num(prev.total) && is_num(prev.idle) && total > prev.total)
		pct = 100 * (1 - (idle - prev.idle) * 1.0 / (total - prev.total));
	else pct = 100 * (1 - idle * 1.0 / total);
	st.cpu = { total: total, idle: idle };
	if (!is_num(pct)) pct = 0;
	if (pct < 0) pct = 0;
	if (pct > 100) pct = 100;
	return int(pct * 10 + 0.5) / 10;
}

function mem_collect() {
	let raw = read_text('/proc/meminfo', 32768);
	if (type(raw) != 'string') return null;
	let total = null, avail = null;
	for (let line in split(raw, '\n')) {
		let m = match(line, /^(MemTotal|MemAvailable|MemFree):\s+([0-9]+)/);
		if (!m) continue;
		if (m[1] == 'MemTotal') total = +m[2];
		else if (m[1] == 'MemAvailable') avail = +m[2];
		else if (avail == null) avail = +m[2];
	}
	if (!is_num(total) || total <= 0 || !is_num(avail)) return null;
	let pct = (total - avail) * 100.0 / total;
	if (pct < 0) pct = 0;
	if (pct > 100) pct = 100;
	return int(pct * 10 + 0.5) / 10;
}

function temp_read(path) {
	let t = read_text(path, 64);
	if (type(t) != 'string') return null;
	let v = +trim(t);
	if (!is_num(v)) return null;
	if (v > 1000 || v < -1000) v = v / 1000.0;
	return v >= -40 && v <= 150 ? v : null;
}

function temp_collect() {
	let best = null;
	let check = (path) => {
		let v = temp_read(path);
		if (v != null && (best == null || v > best)) best = v;
	};
	try {
		let zones = fs.lsdir('/sys/class/thermal') ?? [];
		for (let z in zones) if (match(z, /^thermal_zone[0-9]+$/)) check('/sys/class/thermal/' + z + '/temp');
	} catch (e) {}
	try {
		let hw = fs.lsdir('/sys/class/hwmon') ?? [];
		for (let h in hw) {
			let base = '/sys/class/hwmon/' + h;
			let files = fs.lsdir(base) ?? [];
			for (let f in files) if (match(f, /^temp[0-9]+_input$/)) check(base + '/' + f);
		}
	} catch (e) {}
	return best == null ? null : int(best * 10 + 0.5) / 10;
}

function default_dev() {
	let raw = read_text('/proc/net/route', 16384);
	if (type(raw) != 'string') return null;
	let lines = split(raw, '\n');
	for (let i = 1; i < length(lines); i++) {
		let f = split(trim(lines[i]), /\s+/);
		if (length(f) < 8) continue;
		if (f[0] != 'lo' && f[1] == '00000000' && f[7] == '00000000') return f[0];
	}
	return null;
}

function net_counters(dev) {
	let raw = read_text('/proc/net/dev', 32768);
	if (type(raw) != 'string') return null;
	for (let line in split(raw, '\n')) {
		let idx = index(line, ':');
		if (idx < 0 || trim(substr(line, 0, idx)) != dev) continue;
		let f = split(trim(substr(line, idx + 1)), /\s+/);
		if (length(f) < 9) return null;
		let rx = +f[0], tx = +f[8];
		if (!is_num(rx) || !is_num(tx)) return null;
		return { rx: rx, tx: tx };
	}
	return null;
}

function rates_collect(st, now) {
	let dev = default_dev();
	if (!dev) return null;
	let cur = net_counters(dev);
	if (!cur) return null;
	let prev = st.rates, out = null;
	if (type(prev) == 'object' && prev.dev == dev && type(prev.at) == 'int' && now > prev.at &&
	    cur.rx >= prev.rx && cur.tx >= prev.tx) {
		let dt = now - prev.at;
		let rx = int((cur.rx - prev.rx) * 8.0 / dt), tx = int((cur.tx - prev.tx) * 8.0 / dt);
		if (rx < 0) rx = 0;
		if (tx < 0) tx = 0;
		if (rx > 1e12) rx = 1e12;
		if (tx > 1e12) tx = 1e12;
		out = { rx_bps: rx, tx_bps: tx };
	}
	st.rates = { dev: dev, at: now, rx: cur.rx, tx: cur.tx };
	return out;
}

function clients_map() {
	let raw = read_text('/tmp/cortex-clientid/clients.json', 512 * 1024);
	if (type(raw) != 'string') return {};
	let d = null;
	try { d = json(raw); } catch (e) { return {}; }
	if (type(d) != 'object' || type(d.clients) != 'object') return {};
	let out = {};
	for (let mac, c in d.clients) {
		if (type(c) != 'object') continue;
		let n = type(c.name) == 'string' && length(c.name) ? c.name : type(c.fqdn) == 'string' ? c.fqdn : '';
		if (!length(n)) continue;
		n = clean_detail(n);
		if (length(n) > 64) n = substr(n, 0, 64);
		if (length(n)) out[lc(mac)] = n;
	}
	return out;
}

function clients_count() {
	let raw = read_text('/tmp/cortex-clientid/clients.json', 512 * 1024);
	if (type(raw) != 'string') return null;
	let d = null;
	try { d = json(raw); } catch (e) { return null; }
	if (type(d) != 'object' || type(d.clients) != 'object') return null;
	return length(keys(d.clients));
}

function latency_collect() {
	let cfg = read_text('/etc/config/cortex-latency', 16384);
	if (type(cfg) != 'string' || !match(cfg, /option\s+enabled\s+'?1'?/)) return null;
	let raw = read_text('/tmp/cortex-latency/status.json', 512 * 1024);
	if (type(raw) != 'string') return null;
	let s = null;
	try { s = json(raw); } catch (e) { return null; }
	if (type(s) != 'object' || type(s.targets) != 'object') return null;
	if (type(s.updated) == 'int' && time() - s.updated > 180) return null;
	let sum = 0, loss = 0, n = 0;
	for (let id, t in s.targets) {
		if (type(t) != 'object' || type(t.stats) != 'object') continue;
		let avg = t.stats.avg, l = t.stats.loss;
		if (!is_num(avg) || avg < 0 || avg > 60000) continue;
		n++;
		sum += avg;
		if (is_num(l) && l >= 0 && l <= 100) loss += l;
	}
	if (!n) return null;
	return { latency_ms: int((sum * 1.0 / n) * 10 + 0.5) / 10, loss: int((loss * 1.0 / n) * 10 + 0.5) / 10 };
}

function wan_collect(st, now) {
	let raw = read_text('/proc/net/route', 16384);
	if (type(raw) != 'string') return null;
	let up = !!default_dev();
	let w = type(st.wan) == 'object' ? st.wan : {};
	if (up) {
		if (w.up === false && type(w.down_since) == 'int' && w.down_since > 0 && now - w.down_since >= 120)
			w.report = [w.down_since, now];
		w.down_since = 0;
	} else if (w.up !== false || type(w.down_since) != 'int' || !w.down_since) w.down_since = now;
	w.up = up;
	st.wan = w;
	let out = { up: up };
	if (!up && type(w.down_since) == 'int' && w.down_since > 0) out.down_since = w.down_since;
	if (type(w.report) == 'array' && length(w.report) == 2) out.last_outage = w.report;
	return out;
}

function to_count(v) {
	if (is_num(v) && v >= 0 && v <= 9007199254740991) return int(v);
	if (type(v) == 'string' && match(v, /^[0-9]+$/) && length(v) <= 15) return int(v);
	return null;
}

function nlbw_sample() {
	if (!fs.access(NLBW, 'x')) return null;
	let r = sh(NLBW + ' -c json -g mac 2>/dev/null');
	if (r.rc != 0) return null;
	let d = null;
	try { d = json(trim(r.out)); } catch (e) { return null; }
	if (type(d) != 'object' || type(d.columns) != 'array' || type(d.data) != 'array') return null;
	let mi = -1, ri = -1, ti = -1;
	for (let i = 0; i < length(d.columns); i++) {
		let c = d.columns[i];
		if (c == 'mac') mi = i;
		else if (c == 'rx_bytes') ri = i;
		else if (c == 'tx_bytes') ti = i;
	}
	if (mi < 0 || ri < 0 || ti < 0) return null;
	let out = {};
	for (let row in d.data) {
		if (type(row) != 'array' || length(row) <= mi || length(row) <= ri || length(row) <= ti) continue;
		let mac = lc('' + row[mi]);
		if (!match(mac, /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/)) continue;
		let rx = to_count(row[ri]), tx = to_count(row[ti]);
		if (rx == null || tx == null) continue;
		if (!out[mac]) out[mac] = { rx: 0, tx: 0 };
		out[mac].rx += rx;
		out[mac].tx += tx;
	}
	return out;
}

function devices_collect(st, o, now, payload) {
	if (!o.devices) return;
	let ds = type(st.devices) == 'object' ? st.devices : null;
	if (ds && type(ds.next) == 'int' && now < ds.next) return;
	let sample = nlbw_sample();
	if (!sample) return;
	if (!ds || type(ds.mac) != 'object') {
		st.devices = { next: now + 300, mac: sample };
		return;
	}
	let prev = ds.mac, names = clients_map(), items = [];
	for (let mac, cur in sample) {
		let old = prev[mac];
		if (type(old) != 'object') continue;
		let rx = cur.rx - old.rx, tx = cur.tx - old.tx;
		if (rx < 0) rx = 0;
		if (tx < 0) tx = 0;
		if (!rx && !tx) continue;
		push(items, { mac: mac, name: names[mac] || '', rx: rx, tx: tx });
	}
	sort(items, (a, b) => (b.rx + b.tx) - (a.rx + a.tx));
	items = slice(items, 0, 20);
	if (length(items)) payload.devices = items;
	st.devices = { next: now + 300, mac: sample };
}

function ubus_call(obj, method, payload) {
	let r = sh(UBUS + ' call ' + shq(obj) + ' ' + shq(method) + ' ' + shq(payload) + ' 2>/dev/null');
	if (r.rc != 0) return { ok: false, error: 'unavailable' };
	let d = null;
	try { d = json(trim(r.out)); } catch (e) { return { ok: false, error: 'response' }; }
	return { ok: true, data: d };
}

function protection_call(action, value) {
	let body = sprintf('%J', { user: '', password: '', action: action, value: value });
	let r = ubus_call('easywrt.protection', 'configure', body);
	if (!r.ok) return r;
	if (type(r.data) == 'object' && r.data.ok === true) return { ok: true };
	let error = type(r.data?.error) == 'string' ? r.data.error : null;
	return { ok: false, error: error || 'failed', rejected: !!error && error != 'response' && error != 'unavailable' };
}

function run_resumes(st, now) {
	if (type(st.resumes) != 'array') { st.resumes = []; return; }
	let keep = [];
	for (let r in st.resumes) {
		if (type(r) != 'object' || type(r.at) != 'int' || !match(r.action, /^(resume|protection)$/) ||
		    type(r.value) != 'string' || length(r.value) > 64) continue;
		if (r.at > now) { push(keep, r); continue; }
		let res = protection_call(r.action, r.value);
		if (!res.ok && res.error != 'missing' && res.error != 'unsupported') push(keep, r);
	}
	st.resumes = keep;
}

function action_args(act, raw) {
	let a = raw == null ? {} : raw;
	if (type(a) != 'object') return null;
	if (act == 'reboot' || act == 'wifi_restart' || act == 'speedtest' || act == 'backup')
		return length(keys(a)) == 0 ? { type: act, args: {} } : null;
	if (act == 'adguard_pause') {
		for (let k in keys(a)) if (k != 'minutes' && k != 'client') return null;
		if (type(a.minutes) != 'int' || a.minutes < 5 || a.minutes > 240) return null;
		let out = { minutes: a.minutes };
		if (a.client != null && a.client != '') {
			if (type(a.client) != 'string') return null;
			let c = trim(a.client);
			if (!length(c) || length(c) > 64 || match(c, /[[:cntrl:]]/)) return null;
			out.client = c;
		}
		return { type: act, args: out };
	}
	return null;
}

function durable_of(st) {
	return { results: st.results, reboot: st.reboot, resumes: st.resumes };
}

function state_save(st) {
	let raw = sprintf('%J', durable_of(st));
	if (st._durable != raw) {
		if (!save_private(STATE, raw)) return false;
		st._durable = raw;
	}
	let vol = { wan: st.wan, rates: st.rates, cpu: st.cpu, devices: st.devices };
	return save_private(VSTATE, sprintf('%J', vol));
}

// `queued` marks a backup the cloud asked for: turning backups off cancels it up to the upload.
function send_backup_once(c, queued) {
	let pass = passphrase_load();
	if (!pass) return { error: 'no_passphrase' };
	if (!backup_available()) return { error: 'unavailable' };
	let t = make_tmp();
	if (!t) return { error: 'storage' };
	let made = make_backup_file(t.tmp, pass);
	if (!made.ok) { drop_tmp(t); return made; }
	if (queued && !options_load()?.backups) { drop_tmp(t); return { error: 'turned_off' }; }
	let result = request(t.tmp, c, 'PUT', '/v1/backups', null, 'application/octet-stream', BACKUP_LIMIT, false, 20, made.path);
	let reply = result.ok ? decode(t.tmp + '/reply', 600000) : null;
	drop_tmp(t);
	if (!result.ok) return result;
	if (type(reply) == 'object' && type(reply.id) == 'int' && reply.id > 0 && reply.id <= 9007199254740991)
		return { ok: true, id: reply.id };
	return { error: 'invalid_response' };
}

function send_backup(c, queued) {
	let r = send_backup_once(c, queued);
	if (r.ok) last_backup_save(true, null);
	else if (r.error != 'turned_off') last_backup_save(false, r.error || 'backup_failed');
	return r;
}

function execute_action(act, args, c, st, now) {
	if (act == 'reboot') return { ok: true, detail: 'rebooting' };
	if (act == 'wifi_restart') {
		let r = sh(WIFI + ' reload >/dev/null 2>&1');
		return r.rc == 0 ? { ok: true, detail: 'WiFi restarted' } : { ok: false, detail: 'WiFi restart failed' };
	}
	if (act == 'speedtest') {
		let r = ubus_call('cortex.speedtest', 'start', '{}');
		if (!r.ok) return { ok: false, detail: 'Speed test unavailable' };
		if (type(r.data) == 'object' && r.data.ok === true) return { ok: true, detail: 'Speed test started' };
		let err = type(r.data?.error) == 'string' ? r.data.error : 'failed';
		return { ok: false, detail: 'Speed test failed: ' + err };
	}
	if (act == 'backup') {
		// The check-in can take a while, so its own copy of the setting may be old.
		let r = options_load()?.backups ? send_backup(c, true) : { error: 'turned_off' };
		if (r.ok) return { ok: true, detail: 'Backup uploaded' };
		if (r.error == 'turned_off') return { ok: false, detail: 'Backups are turned off on this router' };
		if (r.error == 'no_passphrase') return { ok: false, detail: 'Set a backup passphrase on the router first' };
		if (r.error == 'unavailable') {
			let reason = backup_reason();
			if (reason == 'missing') return { ok: false, detail: 'Backup failed: openssl-util is not installed' };
			if (reason == 'old') return { ok: false, detail: 'Backup failed: OpenSSL 3 is required' };
		}
		return { ok: false, detail: 'Backup failed: ' + r.error };
	}
	if (act == 'adguard_pause') {
		let action = args.client ? 'resume' : 'protection';
		let value = args.client ? args.client : 'on';
		let before = st.resumes, at = now + args.minutes * 60;
		let resume = { at, action, value };
		// Until the pause is confirmed, one resume at the earlier deadline covers either outcome.
		st.resumes = [];
		for (let r in before) {
			if (r.action != action || r.value != value) push(st.resumes, r);
			else if (r.at < resume.at) resume.at = r.at;
		}
		push(st.resumes, resume);
		if (!state_save(st)) {
			st.resumes = before;
			return { ok: false, detail: 'AdGuard pause failed: storage' };
		}
		let res = args.client ? protection_call('pause', args.client) : protection_call('protection', 'off');
		if (res.rejected || (res.ok && resume.at != at)) {
			if (res.rejected) st.resumes = before;
			else resume.at = at;
			if (!state_save(st)) return { ok: false, detail: 'AdGuard pause failed: storage' };
		}
		if (!res.ok) return { ok: false, detail: 'AdGuard pause failed: ' + res.error };
		return { ok: true, detail: 'Paused for ' + args.minutes + ' minutes' };
	}
	return { ok: false, detail: 'unsupported action' };
}

function add_result(st, id, ok, detail) {
	if (length(st.results) >= 20) st.results = slice(st.results, length(st.results) - 19);
	push(st.results, { id: id, ok: ok === true, detail: clean_detail(detail) });
}

function state_load() {
	let s = read_private(STATE, 128 * 1024);
	let st = { results: [], reboot: null, resumes: [], wan: {}, rates: {}, cpu: null, devices: null };
	if (type(s) == 'object') {
		if (type(s.results) == 'array') st.results = s.results;
		if (type(s.reboot) == 'int') st.reboot = s.reboot;
		if (type(s.resumes) == 'array') st.resumes = s.resumes;
	}
	let v = read_private(VSTATE, 128 * 1024);
	if (type(v) != 'object' && type(s) == 'object') v = s;
	if (type(v) == 'object') {
		if (type(v.wan) == 'object') st.wan = v.wan;
		if (type(v.rates) == 'object') st.rates = v.rates;
		if (type(v.cpu) == 'object') st.cpu = v.cpu;
		if (type(v.devices) == 'object') st.devices = v.devices;
	}
	st._durable = sprintf('%J', durable_of(st));
	if (type(s) == 'object' && (exists(s, 'wan') || exists(s, 'rates') || exists(s, 'cpu') || exists(s, 'devices')))
		st._durable = null;
	return st;
}

function schedule_reboot() {
	sh('(' + 'sleep 2; ' + shq(REBOOT) + ') >/dev/null 2>&1 &');
}

function build_checkin(st, o, now) {
	let out = {};
	let v = version_string();
	if (v) out.version = v;
	let ut = read_text('/proc/uptime', 256);
	if (type(ut) == 'string') {
		let x = +split(trim(ut), /\s+/)[0];
		if (is_num(x) && x >= 0) out.uptime = int(x);
	}
	let cpu = cpu_collect(st);
	if (cpu != null) out.cpu = cpu;
	let mem = mem_collect();
	if (mem != null) out.mem = mem;
	let temp = temp_collect();
	if (temp != null) out.temp = temp;
	let rates = rates_collect(st, now);
	if (rates) { out.rx_bps = rates.rx_bps; out.tx_bps = rates.tx_bps; }
	let clients = clients_count();
	if (clients != null) out.clients = clients;
	let lat = latency_collect();
	if (lat) { out.latency_ms = lat.latency_ms; out.loss = lat.loss; }
	let wan = wan_collect(st, now);
	if (wan) out.wan = wan;
	devices_collect(st, o, now, out);
	if (length(st.results)) out.results = slice(st.results, 0, 20);
	return out;
}

function config_provider() {
	let d = decode(FILE, 4096);
	return type(d) == 'object' ? d.provider : null;
}


/* ---- backup tool install (openssl-util) ---- */

function current_pid() {
	return +split(fs.readfile('/proc/self/stat') ?? '0', ' ')[0] || 0;
}

function pid_alive(p) {
	return p > 0 && !!fs.stat('/proc/' + p + '/stat');
}

function install_read() {
	return read_private(INSTALL_FILE, 4096);
}

function install_write(job) {
	let tmp = INSTALL_FILE + '.new';
	gentle_unlink(tmp);
	if (!write_private(tmp, sprintf('%J', job))) return false;
	if (fs.rename(tmp, INSTALL_FILE)) return true;
	gentle_unlink(tmp);
	return false;
}

function install_view(job) {
	if (type(job) != 'object') return null;
	let v = {
		id: job.id, t0: job.t0, done: job.done === true,
		ok: job.ok === true ? true : (job.ok === false ? false : null),
		error: job.error ?? null, step: job.step ?? 'starting'
	};
	if (!v.done && job.pid && !pid_alive(+job.pid)) {
		v.done = true;
		v.ok = false;
		v.error = 'stopped';
	}
	if (!v.done && !job.pid && time() - (job.t0 ?? 0) > 15) {
		v.done = true;
		v.ok = false;
		v.error = 'stopped';
	}
	return v;
}

function install_guard(fn) {
	let guard = fs.open(INSTALL_FILE + '.guard', 'a');
	if (!guard) return 'storage';
	if (!guard.lock('x')) { guard.close(); return 'busy'; }
	let result = 'storage';
	try { result = fn(); } catch (e) { result = 'storage'; }
	guard.close();
	return result;
}

function install_error(out, fallback) {
	let s = lc(out ?? '');
	if (match(s, /no space left|enospc|out of space|not enough (free )?space|disk full|alloc_pages/)) return 'space';
	if (match(s, /unable to select packages|unknown package|cannot install package|no such package|package.*not found|not found in repository/)) return 'not_offered';
	if (match(s, /unable to fetch|failed to download|download.*failed|could not resolve|bad address|network unreachable|network is unreachable|connection refused|connection timed out|timed out|temporary failure in name resolution|wget returned|ssl connection|404 not found|403 forbidden|503 service/)) return 'source';
	return fallback;
}

function install_plan_unsafe(out) {
	for (let raw in split(out ?? '', '\n')) {
		let l = trim(raw);
		if (match(l, /^(\([0-9]+\/[0-9]+\)\s+)?(Upgrading|Downgrading|Removing|Replacing|Reinstalling|Deleting)\s+/i)) return true;
	}
	return false;
}

function install_plan_installs(out) {
	return !!match(lc(out ?? ''), /(^|\n)\s*(\([0-9]+\/[0-9]+\)\s+)?installing\s+/);
}

function install_finish(job, ok, error, step) {
	job.done = true;
	job.ok = ok;
	job.error = ok ? null : error;
	job.step = step ?? job.step;
	job.t1 = time();
	install_write(job);
}

function install_run(job) {
	let kind = update.package_kind({ apk: APK, opkg: OPKG, opkg2: OPKG_ALT });
	if (!kind) return { ok: false, error: 'unsupported', step: 'check' };
	let free = update.free_kb(update.storage_path({}));
	if (free != null && free < INSTALL_MIN_KB) return { ok: false, error: 'space', step: 'check' };
	let pm = kind == 'apk' ? APK : (fs.access(OPKG, 'x') ? OPKG : OPKG_ALT);
	job.step = 'index';
	install_write(job);
	let index = sh(pm + ' update 2>&1');
	if (index.rc != 0) {
		let reason = install_error(index.out, 'source');
		return { ok: false, error: reason == 'space' ? 'space' : 'source', step: 'index' };
	}
	job.step = 'check';
	install_write(job);
	let dry = kind == 'apk'
		? sh(pm + ' add --simulate ' + INSTALL_PKG + ' 2>&1')
		: sh(pm + ' --noaction install ' + INSTALL_PKG + ' 2>&1');
	if (dry.rc != 0) return { ok: false, error: install_error(dry.out, 'source'), step: 'check' };
	if (install_plan_unsafe(dry.out)) return { ok: false, error: 'would_change', step: 'check' };
	if (backup_available()) return { ok: true, step: 'done' };
	if (!install_plan_installs(dry.out))
		return { ok: false, error: backup_reason() == 'old' ? 'too_old' : 'install', step: 'check' };
	job.step = 'install';
	install_write(job);
	let inst = sh(pm + (kind == 'apk' ? ' add ' : ' install ') + INSTALL_PKG + ' 2>&1');
	job.step = 'verify';
	install_write(job);
	let reason = backup_reason();
	if (reason === null) return { ok: true, step: 'done' };
	if (reason == 'old') return { ok: false, error: 'too_old', step: 'verify' };
	if (inst.rc != 0) return { ok: false, error: install_error(inst.out, 'install'), step: 'verify' };
	return { ok: false, error: 'install', step: 'verify' };
}

function install_execute(job) {
	if (update.native_lock_busy(OPKG_LOCK) || update.native_lock_busy(APK_LOCK))
		return { ok: false, error: 'busy', step: 'check' };
	let ucfg = update.config();
	let token = 'addon:' + current_pid() + ':';
	if (!update.lock_acquire_or_recover(ucfg, token))
		return { ok: false, error: 'busy', step: 'check' };
	let result;
	try {
		result = install_run(job);
	} catch (e) {
		result = { ok: false, error: 'install', step: job.step };
	}
	update.lock_release(ucfg, token);
	return result;
}
function backup_install_start() {
	if (backup_available()) return { ok: true, available: true, job: null };
	let ucfg = update.config();
	if (update.native_lock_busy(ucfg.opkg_lock) || update.native_lock_busy(ucfg.apk_lock) ||
	    (update.native_lock_busy(ucfg.lock) && !update.lock_is_stale(ucfg)))
		return { error: 'busy' };
	let id = random_uuid();
	if (!id) return { error: 'storage' };
	let job = null;
	let created = install_guard(() => {
		let cur = install_view(install_read());
		if (cur && !cur.done) return 'busy';
		let j = { id: id, t0: time(), done: false, ok: null, pid: null, step: 'starting' };
		if (!install_write(j)) return 'storage';
		job = j;
		return 'ok';
	});
	if (created != 'ok') return { error: created == 'busy' ? 'busy' : 'storage' };
	let doc = {
		name: 'easywrt-cloud-install-job',
		instances: {
			run: { command: [ '/bin/sh', '-c', `/usr/bin/ucode /usr/libexec/easywrt-cloud.uc install-backup ${id} </dev/null >/dev/null 2>&1` ] }
		}
	};
	let text = sprintf('%J', doc);
	system(`${UBUS} -t 5 call service delete ${shq(sprintf('%J', { name: 'easywrt-cloud-install-job' }))} >/dev/null 2>&1 </dev/null`);
	system(`(${UBUS} -t 5 call service set ${shq(text)} >/dev/null 2>&1 </dev/null &) >/dev/null 2>&1`);
	return { ok: true, available: false, job: install_view(job) };
}

export function backup_install_run(args) {
	let id = args?.id;
	if (type(id) != 'string' || !match(id, UUID)) return true;
	let job = install_read();
	if (!job || job.id != id) return true;
	let lock = fs.open(INSTALL_FILE + '.lock', 'a');
	if (!lock) return true;
	if (!lock.lock('xn')) { lock.close(); return true; }
	job.pid = current_pid();
	job.step = 'check';
	install_write(job);
	let result = install_execute(job);
	if (result) install_finish(job, result.ok, result.error, result.step);
	lock.close();
	return true;
};

// True when nobody holds the lock right now.
function lock_free(path) {
	let f = fs.open(path, 'a', 0o600);
	if (!f) return !fs.lstat(path);
	let free = !!f.lock('xn');
	f.close();
	return free;
};

function history_job_write(job) {
	return save_private(HISTORY_JOB, sprintf('%J', job));
};

function history_job_read() {
	let j = read_private(HISTORY_JOB, 4096);
	if (type(j) != 'object' || type(j.op) != 'string' || type(j.running) != 'bool') return null;
	if (j.running && type(j.started) == 'int' && time() - j.started > 600) j.running = false;
	return j;
};

function history_spawn(op) {
	if (index([ 'sync', 'delete', 'restore' ], op) < 0) return { error: 'invalid' };
	// Starting a job ends the former one, which may be a restore that has stopped the recorder.
	if (!lock_free(HISTORY_LOCK)) return { error: 'busy' };
	let doc = {
		name: 'easywrt-cloud-history-job',
		instances: {
			run: { command: [ '/bin/sh', '-c', `/usr/bin/ucode /usr/libexec/easywrt-cloud.uc history ${op} </dev/null >/dev/null 2>&1` ] }
		}
	};
	let started = null;
	if (op == 'restore' || op == 'delete') {
		started = time();
		history_job_write({ op: op, running: true, started: started, ok: false, error: null });
	}
	let text = sprintf('%J', doc);
	system(`${UBUS} -t 5 call service delete ${shq(sprintf('%J', { name: 'easywrt-cloud-history-job' }))} >/dev/null 2>&1 </dev/null`);
	system(`(${UBUS} -t 5 call service set ${shq(text)} >/dev/null 2>&1 </dev/null &) >/dev/null 2>&1`);
	return started ? { ok: true, started: started } : { ok: true };
};

function history_mod(name) {
	try {
		let load = loadstring("import * as mod from 'cortex." + name + "'; return mod;");
		if (type(load) != 'function') return null;
		let mod = load();
		return type(mod) == 'object' ? mod : null;
	} catch (e) { return null; }
};

function history_sha256(text) {
	if (type(text) != 'string') return null;
	if (DIGEST && type(DIGEST.sha256) == 'function') {
		let h = DIGEST.sha256(text);
		return type(h) == 'string' && match(h, /^[0-9a-f]{64}$/) ? lc(h) : null;
	}
	let t = make_tmp();
	if (!t) return null;
	let ok = write_private(t.tmp + '/in', text);
	let r = ok ? sh(OPENSSL + ' dgst -sha256 -r ' + shq(t.tmp + '/in') + ' 2>/dev/null') : null;
	drop_tmp(t);
	if (!r || r.rc != 0) return null;
	let m = match(r.out, /^([0-9a-fA-F]{64})/);
	return m ? lc(m[1]) : null;
};

function history_sha256_file(path) {
	let raw = null;
	try { raw = fs.readfile(path, BACKUP_LIMIT + 1); } catch (e) {}
	if (type(raw) != 'string' || length(raw) > BACKUP_LIMIT) return null;
	return history_sha256(raw);
};

function history_clear_tmp(tmp) {
	for (let n in [ 'auth', 'body', 'reply', 'plain', 'gz', 'enc', 'ct', 'prefix', 'mac', 'maccheck', 'dec', 'out' ])
		gentle_unlink(tmp + '/' + n);
};

function history_call(tmp, c, method, path, body, bodyfile, maxsize, timeout, headers) {
	let r = request(tmp, c, method, path, body, bodyfile ? 'application/octet-stream' : 'application/json',
		maxsize || BACKUP_LIMIT, false, timeout, bodyfile, headers || '');
	if (r.error == 'transport' || r.error == 'storage') return r;
	return { ok: r.ok === true, status: r.status, path: r.path };
};

function history_http_error(r) {
	if (r.error) return r;
	if (r.status == 404 || r.status == 405 || r.status == 501) return { error: 'not_available' };
	if (r.status == 401 || r.status == 403) return { error: 'unauthorized' };
	return null;
};

function history_list(c, tmp) {
	let r = history_call(tmp, c, 'GET', '/v1/history-store', null, null, HISTORY_LIST, 10);
	let he = history_http_error(r);
	if (he) return he;
	if (!r.ok) return { error: 'server' };
	let m = decode(r.path, HISTORY_LIST);
	if (!m || type(m.enabled) != 'bool' || type(m.epoch) != 'int' || m.epoch < 0 ||
	    index(HISTORY_DAYS, m.days) < 0 || type(m.keepDays) != 'int' || m.keepDays < 1 || m.keepDays > 90 ||
	    type(m.used) != 'int' || m.used < 0 || type(m.pieces) != 'array' || length(m.pieces) > 20000)
		return { error: 'invalid_response' };
	let pieces = [];
	for (let p in m.pieces) {
		if (type(p) != 'object' || !match(p.kind || '', /^(events|states|regions)$/) ||
		    !match(p.day || '', /^[0-9]{8}$/) || type(p.size) != 'int' || p.size < 1 || p.size > BACKUP_LIMIT ||
		    !match(p.sha256 || '', /^[0-9a-f]{64}$/)) return { error: 'invalid_response' };
		push(pieces, { kind: p.kind, day: p.day, size: p.size, sha256: lc(p.sha256) });
	}
	return { ok: true, meta: { enabled: m.enabled, epoch: m.epoch, days: m.days, keepDays: m.keepDays,
		used: m.used, pieces: pieces } };
};

function history_settings(c, tmp, enabled, days) {
	let r = history_call(tmp, c, 'POST', '/v1/history-store/settings',
		sprintf('%J', { enabled: enabled, days: days }), null, 4096, 15);
	let he = history_http_error(r);
	if (he) return he;
	if (!r.ok) return { error: 'server' };
	let j = decode(r.path, 4096);
	if (!j || j.ok !== true || type(j.enabled) != 'bool' || type(j.days) != 'int' ||
	    type(j.epoch) != 'int' || j.epoch < 0) return { error: 'invalid_response' };
	return { ok: true, enabled: j.enabled, days: j.days, epoch: j.epoch };
};

function history_clear_call(c, tmp, epoch) {
	let r = history_call(tmp, c, 'POST', '/v1/history-store/clear',
		sprintf('%J', { epoch: epoch }), null, 4096, 15);
	let he = history_http_error(r);
	if (he) return he;
	let j = decode(r.path, 4096);
	if (r.status == 409) {
		if (j && type(j.epoch) == 'int' && j.epoch >= 0) return { error: 'stale_epoch', epoch: j.epoch };
		return { error: 'server' };
	}
	if (!r.ok) return { error: 'server' };
	if (!j || j.ok !== true || type(j.epoch) != 'int' || j.epoch < 0) return { error: 'invalid_response' };
	return { ok: true, epoch: j.epoch };
};

function history_delete_call(c, tmp) {
	let r = history_call(tmp, c, 'DELETE', '/v1/history-store', null, null, 4096, 15);
	let he = history_http_error(r);
	if (he) return he;
	if (!r.ok) return { error: 'server' };
	let j = decode(r.path, 4096);
	if (!j || j.ok !== true) return { error: 'invalid_response' };
	return { ok: true };
};

function history_put(c, tmp, st, enc, kind, day) {
	let headers = " -H 'X-History-Epoch: " + st.epoch + "' -H 'X-History-Days: " + st.days + "'";
	let r = history_call(tmp, c, 'PUT', '/v1/history-store/' + kind + '/' + day, null, enc, 4096, 45, headers);
	if (r.error) return r;
	let he = history_http_error(r);
	if (he) return he;
	let j = decode(r.path, 4096);
	if (r.status == 409) {
		if (j && j.code == 'history_day_expired') return { error: 'expired', keepDays: j.keepDays };
		if (j && type(j.epoch) == 'int' && j.epoch >= 0) return { error: 'stale_epoch', epoch: j.epoch };
		if (j && j.ok === false && !j.code) return { error: 'disabled' };
		return { error: 'server' };
	}
	if (r.status == 413) return { error: 'quota' };
	if (r.status == 400) return { error: 'rejected' };
	if (!r.ok) return { error: 'server' };
	if (!j || j.ok !== true || type(j.size) != 'int' || j.size < 1 || j.size > BACKUP_LIMIT ||
	    !match(j.sha256 || '', /^[0-9a-f]{64}$/)) return { error: 'invalid_response' };
	return { ok: true, size: j.size, sha256: lc(j.sha256) };
};

function history_get(c, tmp, p) {
	let r = history_call(tmp, c, 'GET', '/v1/history-store/' + p.kind + '/' + p.day, null, null,
		BACKUP_LIMIT + 1, 45);
	if (r.error) return r;
	if (r.status == 404) return { error: 'missing' };
	let he = history_http_error(r);
	if (he) return he;
	if (!r.ok) return { error: 'server' };
	let st = fs.lstat(r.path);
	if (st?.type != 'file' || st.size < 1 || st.size > BACKUP_LIMIT) return { error: 'damaged' };
	let sha = history_sha256_file(r.path);
	if (!sha || sha != p.sha256) return { error: 'damaged' };
	return { ok: true, path: r.path, size: st.size };
};

function history_clock_ok() {
	let store = history_mod('analyticsstore');
	if (store && type(store.clockOk) == 'function') {
		try { return store.clockOk() === true; } catch (e) { return false; }
	}
	return time() >= 1735689600;
};

function history_boot_id() {
	let id = null;
	try { id = trim(fs.readfile('/proc/sys/kernel/random/boot_id', 65) || ''); } catch (e) {}
	return type(id) == 'string' && match(id, /^[0-9a-f-]{36}$/) ? id : null;
};

function history_piece_count(kind, data) {
	if (kind == 'events') return length(data.events || []);
	if (kind == 'states') return length(data.d || []);
	if (kind == 'regions') return length(keys(data.hourly || {})) + length(keys(data.daily || {}));
	return 0;
};

function history_state_meta(st) {
	if (type(st.keep_days) == 'int' && st.keep_days >= 1 && st.keep_days <= 90) return st.keep_days;
	return index(HISTORY_DAYS, st.days) >= 0 ? st.days : 90;
};

function history_fail(hs, st, error, now) {
	let n = (type(st.fail_count) == 'int' ? st.fail_count : 0) + 1;
	let wait = min(86400, 60 * (1 << min(n - 1, 10)));
	st.last_attempt = now;
	st.last_error = error;
	st.fail_count = n;
	st.next_attempt = now + wait;
	if (!hs.save(st)) return { error: 'storage' };
	return { error: error, retry: wait };
};

function history_adopt(hs, st, epoch) {
	if (type(epoch) == 'int' && epoch > st.epoch) st.epoch = epoch;
};

function history_send_clear(c, tmp, hs, st) {
	for (let tries = 0; tries < 3; tries++) {
		let cl = history_clear_call(c, tmp, st.epoch);
		if (cl.error == 'stale_epoch') {
			history_adopt(hs, st, cl.epoch);
			continue;
		}
		if (!cl.ok) return cl;
		st.epoch = max(st.epoch, cl.epoch);
		st.pending_clear = false;
		st.pieces = {};
		st.server_used = 0;
		st.last_size = 0;
		gentle_unlink(TP_STATE);
		gentle_unlink(TP_CACHE);
		return { ok: true };
	}
	return { error: 'stale_epoch' };
};



function history_delete_locked(c, hs) {
	let t = make_tmp();
	if (!t) return { error: 'storage' };
	let r = history_delete_call(c, t.tmp);
	drop_tmp(t);
	if (!r.ok) return r;
	gentle_unlink(TP_STATE);
	gentle_unlink(TP_CACHE);
	let st = hs.load();
	st.enabled = false;
	st.pending_clear = false;
	st.pending_settings = false;
	st.pieces = {};
	st.keep_days = null;
	st.server_days = null;
	st.server_enabled = false;
	st.server_used = 0;
	st.last_size = 0;
	st.last_error = null;
	st.fail_count = 0;
	st.next_attempt = 0;
	st.last_ok = time();
	if (!hs.save(st)) return { error: 'storage' };
	return { ok: true };
};

function history_sampler_lock() {
	let f = fs.open(ANALYTICS_SAMPLER_LOCK, 'a', 0o600);
	if (!f) return null;
	if (f.lock('xn')) return f;
	f.close();
	return null;
};

function history_bucket_total(b) {
	let total = 0;
	for (let code, r in (type(b) == 'object' && b ? b : {})) {
		if (type(r) != 'object' || !r) continue;
		for (let field in [ 'direct', 'vpn', 'unknown' ])
			if (type(r[field]) == 'int') total += r[field];
	}
	return total;
};

function history_regions_merge(a, b) {
	if (!a) return b;
	if (!b) return a;
	let since = type(a.since) == 'int' && type(b.since) == 'int' ? min(a.since, b.since) :
		type(a.since) == 'int' ? a.since : b.since;
	let out = { v: 1, since: since, hourly: {}, daily: {}, trimmed: a.trimmed === true || b.trimmed === true };
	for (let name in [ 'hourly', 'daily' ]) {
		let am = type(a[name]) == 'object' && a[name] ? a[name] : {};
		let bm = type(b[name]) == 'object' && b[name] ? b[name] : {};
		let om = {};
		for (let k, v in am) om[k] = v;
		for (let k, v in bm)
			if (!exists(om, k) || history_bucket_total(v) > history_bucket_total(om[k])) om[k] = v;
		out[name] = om;
	}
	return out;
};

function history_validate_data(kind, day, data) {
	if (type(data) != 'object' || data.v !== 1 || data.kind != kind || data.day != day) return false;
	if (kind == 'events') return type(data.events) == 'array';
	if (kind == 'states') return type(data.d) == 'array' && type(data.key) == 'object';
	if (kind == 'regions') return type(data.hourly) == 'object' && type(data.daily) == 'object';
	return false;
};

function history_unpack(path, pass, tmp, kind, day) {
	let st = fs.lstat(path);
	if (st?.type != 'file' || st.size < 84 || st.size > BACKUP_LIMIT) return { error: 'damaged' };
	for (let n in [ 'gz', 'plain', 'ct', 'prefix', 'maccheck' ]) gentle_unlink(tmp + '/' + n);
	let dr = decrypt_archive(path, tmp + '/gz', pass, tmp);
	if (!dr.ok) return { error: dr.error == 'invalid_mac' || dr.error == 'crypto' ? 'wrong_passphrase' : 'damaged' };
	let gz = fs.lstat(tmp + '/gz');
	if (gz?.type != 'file' || gz.size < 10 || gz.size > BACKUP_LIMIT) return { error: 'damaged' };
	let gzraw = null;
	try { gzraw = fs.readfile(tmp + '/gz', BACKUP_LIMIT + 1); } catch (e) {}
	if (type(gzraw) != 'string' || length(gzraw) != gz.size) return { error: 'damaged' };
	let isize = ord(gzraw, length(gzraw) - 4) + (ord(gzraw, length(gzraw) - 3) << 8) +
		(ord(gzraw, length(gzraw) - 2) << 16) + (ord(gzraw, length(gzraw) - 1) << 24);
	if (isize <= 0 || isize > HISTORY_PLAIN) return { error: 'damaged' };
	let gr = sh('gzip -dc ' + shq(tmp + '/gz') + ' > ' + shq(tmp + '/plain') + ' 2>/dev/null');
	if (gr.rc != 0) return { error: 'damaged' };
	let plain = fs.lstat(tmp + '/plain');
	if (plain?.type != 'file' || plain.size <= 0 || plain.size > HISTORY_PLAIN || plain.size != isize) return { error: 'damaged' };
	let data = decode(tmp + '/plain', HISTORY_PLAIN);
	if (!history_validate_data(kind, day, data)) return { error: 'damaged' };
	return { ok: true, data: data };
};

export function history_status() {
	let hs = history_mod('historystore');
	if (!hs) return { error: 'unavailable' };
	let st = hs.load();
	let pass = !!passphrase_load();
	let avail = backup_available();
	let reason = backup_reason();
	let c = load_config();
	let paired = !!(c && c.provider == 'easywrt' && type(c.token) == 'string' && length(c.token));
	let job = history_job_read();
	let state = 'off';
	if (st.enabled) {
		if (job && job.running && job.op == 'restore') state = 'restoring';
		else if (!paired) state = 'not_paired';
		else if (!avail) state = 'needs_encryption';
		else if (!pass) state = 'needs_passphrase';
		else if (st.last_error == 'not_available') state = 'unavailable';
		else if (st.last_error) state = 'failing';
		else state = 'on';
	}
	return {
		enabled: st.enabled,
		days: st.days,
		state: state,
		passphrase: pass,
		backup_available: avail,
		backup_reason: reason,
		paired: paired,
		last_attempt: st.last_attempt || 0,
		last_ok: st.last_ok || 0,
		last_error: st.last_error || null,
		fail_count: st.fail_count || 0,
		next_attempt: st.next_attempt || 0,
		keep_days: st.keep_days,
		server_days: st.server_days,
		server_enabled: st.server_enabled,
		used: st.server_used || 0,
		size: st.last_size || st.server_used || 0,
		pieces: length(st.pieces || {}),
		epoch: st.epoch || 0,
		pending_clear: !!st.pending_clear,
		pending_settings: !!st.pending_settings,
		last_restore: st.last_restore || 0,
		job: job,
	};
};

function history_restore_run(c, hs, st, tmp, pass, skipDamaged) {
	let store = history_mod('analyticsstore');
	let ev = history_mod('eventhistory');
	let ds = history_mod('devicestate');
	let reg = history_mod('regional');
	if (!store || !ev || !ds || !reg || type(store.mergeCloud) != 'function') return { error: 'unavailable' };
	let localStates = null;
	try { localStates = store.read('states'); } catch (e) {}
	let localFirst = type(localStates) == 'object' && localStates && type(localStates.first) == 'int' && localStates.first > 0 ? localStates.first : null;
	if (st.pending_clear) {
		let cl = history_send_clear(c, tmp, hs, st);
		if (!cl.ok) return { error: cl.error };
	}
	let lr = history_list(c, tmp);
	if (!lr.ok) return { error: lr.error };
	let meta = lr.meta;
	let startEpoch = st.epoch;
	history_adopt(hs, st, meta.epoch);
	st.server_enabled = meta.enabled;
	st.server_days = meta.days;
	st.keep_days = meta.keepDays;
	st.server_used = meta.used;
	if (!length(meta.pieces)) return { error: 'empty' };
	let sorted = [];
	for (let p in meta.pieces) push(sorted, p);
	sort(sorted, (a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0);
	let aEvents = [], aStates = null, aRegions = null, hasEvents = false, hasStates = false, hasRegions = false;
	let damaged = false;
	for (let p in sorted) {
		let gr = history_get(c, tmp, p);
		if (!gr.ok) {
			let err = gr.error == 'missing' ? 'damaged' : gr.error;
			if (skipDamaged && err == 'damaged') { damaged = true; continue; }
			return { error: err };
		}
		let ur = history_unpack(gr.path, pass, tmp, p.kind, p.day);
		if (!ur.ok) {
			if (skipDamaged && ur.error == 'damaged') { damaged = true; continue; }
			return { error: ur.error };
		}
		let data = ur.data;
		if (p.kind == 'events') {
			let merged = ev.merge(aEvents, data.events);
			if (type(merged) != 'array') return { error: 'damaged' };
			aEvents = merged; hasEvents = true;
		} else if (p.kind == 'states') {
			if (localFirst != null && data.first >= localFirst) continue;
			let d = data.d;
			if (localFirst != null) {
				let kept = [];
				for (let delta in d)
					if (type(delta) == 'object' && type(delta.t) == 'int' && delta.t < localFirst) push(kept, delta);
				d = kept;
			}
			let last = length(d) ? d[length(d) - 1].t : data.first;
			let local = { v: 1, first: data.first, last: last, key: data.key, d: d };
			if (aStates === null) aStates = local;
			else {
				let merged = ds.merge(aStates, local);
				if (type(merged) != 'object') return { error: 'damaged' };
				aStates = merged;
			}
			hasStates = true;
		} else {
			let local = { v: 1, since: data.since, hourly: data.hourly, daily: data.daily, trimmed: data.trimmed === true };
			aRegions = aRegions === null ? local : history_regions_merge(aRegions, local);
			if (type(aRegions) != 'object') return { error: 'damaged' };
			hasRegions = true;
		}
	}
	let saved = {};
	if (hasEvents) saved.events = aEvents;
	if (hasStates) saved.states = aStates;
	if (hasRegions) saved.regions = aRegions;
	let lock = fs.open(ANALYTICS_LOCK, 'a', 0o600);
	if (!lock) return { error: 'storage' };
	if (!lock.lock('x')) { lock.close(); return { error: 'busy' }; }
	let disk = hs.load();
	if (disk.epoch != startEpoch || disk.pending_clear) { lock.close(); return { error: 'cleared' }; }
	let wasRunning = sh(ANALYTICS_INIT + ' running >/dev/null 2>&1').rc == 0;
	let sampler = null;
	if (wasRunning) {
		if (sh(ANALYTICS_INIT + ' stop >/dev/null 2>&1').rc != 0) { lock.close(); return { error: 'service' }; }
		sampler = history_sampler_lock();
		if (!sampler) {
			lock.close();
			sh(ANALYTICS_INIT + ' start >/dev/null 2>&1');
			return { error: 'service' };
		}
	}
	let mr = null;
	try { mr = store.mergeCloud(saved, { events: ev.merge, states: ds.merge, regions: history_regions_merge }); }
	catch (e) { mr = null; }
	if (sampler) { sampler.close(); sampler = null; }
	let restarted = !wasRunning || sh(ANALYTICS_INIT + ' start >/dev/null 2>&1').rc == 0;
	lock.close();
	if (!restarted) return { error: 'service' };
	if (!mr || mr.ok !== true) return { error: mr?.error || 'storage' };
	st.last_restore = time();
	st.last_error = damaged ? 'damaged' : null;
	st.last_attempt = time();
	if (!hs.save(st)) return { error: 'storage' };
	return damaged ? { ok: true, damaged: true, pieces: length(sorted) } : { ok: true, pieces: length(sorted) };
};

function history_restore_locked(c, hs) {
	let st = hs.load();
	if (!st.enabled) return { error: 'off' };
	let pass = passphrase_load();
	if (!pass) return { error: 'no_passphrase' };
	if (!backup_available()) return { error: 'unavailable' };
	let t = make_tmp();
	if (!t) return { error: 'storage' };
	let out = null;
	try { out = history_restore_run(c, hs, st, t.tmp, pass); }
	catch (e) { out = { error: 'storage' }; }
	drop_tmp(t);
	return out;
};

function history_sync_run(c, hs, st, tmp, now) {
	let startEpoch = st.epoch;
	let lr = history_list(c, tmp);
	if (!lr.ok) {
		if (lr.error == 'not_available') {
			st.last_attempt = now;
			st.last_error = 'not_available';
			st.next_attempt = now + 3600;
			st.fail_count = 0;
			if (!hs.save(st)) return { error: 'storage' };
			return { error: 'not_available' };
		}
		return history_fail(hs, st, lr.error, now);
	}
	let meta = lr.meta;
	history_adopt(hs, st, meta.epoch);
	st.server_enabled = meta.enabled;
	st.server_days = meta.days;
	st.keep_days = meta.keepDays;
	st.server_used = meta.used;
	let server = {};
	for (let p in meta.pieces) server[p.kind + '/' + p.day] = p;

	let cleared = false;
	if (st.pending_clear) {
		let cl = history_send_clear(c, tmp, hs, st);
		if (!cl.ok) return history_fail(hs, st, cl.error, now);
		cleared = true;
		server = {};
		st.server_enabled = true;
		st.server_days = st.days;
	}
	if (!st.enabled) {
		if (st.pending_settings) {
			let sr = history_settings(c, tmp, false, st.days);
			if (!sr.ok) return history_fail(hs, st, sr.error, now);
			st.epoch = max(st.epoch, sr.epoch);
			st.pending_settings = false;
			st.server_enabled = sr.enabled;
			st.server_days = sr.days;
		}
		st.last_attempt = now;
		st.last_error = null;
		st.fail_count = 0;
		st.next_attempt = now + 3600;
		if (!hs.save(st)) return { error: 'storage' };
		return { ok: true, skipped: 'off' };
	}
	if (cleared) {
		st.last_attempt = now;
		st.last_ok = now;
		st.last_error = null;
		st.fail_count = 0;
		st.next_attempt = now + 3600;
		st.last_size = 0;
		if (!hs.save(st)) return { error: 'storage' };
		return { ok: true, skipped: 'cleared' };
	}
	if (st.pending_settings || meta.enabled !== true || meta.days != st.days) {
		let sr = history_settings(c, tmp, true, st.days);
		if (!sr.ok) return history_fail(hs, st, sr.error, now);
		st.epoch = max(st.epoch, sr.epoch);
		st.pending_settings = false;
		st.server_enabled = sr.enabled;
		st.server_days = sr.days;
		let again = history_list(c, tmp);
		if (!again.ok) return history_fail(hs, st, again.error, now);
		meta = again.meta;
		history_adopt(hs, st, meta.epoch);
		st.server_enabled = meta.enabled;
		st.server_days = meta.days;
		st.keep_days = meta.keepDays;
		st.server_used = meta.used;
		server = {};
		for (let p in meta.pieces) server[p.kind + '/' + p.day] = p;
	}

	let pass = passphrase_load();
	let skip = !pass ? 'no_passphrase' : !backup_available() ? 'unavailable' : !history_clock_ok() ? 'clock' : null;
	if (skip) {
		st.last_attempt = now;
		st.last_ok = now;
		st.last_error = skip;
		st.fail_count = 0;
		st.next_attempt = now + 3600;
		if (!hs.save(st)) return { error: 'storage' };
		return { ok: true, skipped: skip };
	}
	if (!st.pass_salt) st.pass_salt = hexenc(rand_bytes(16));
	let passCheck = history_sha256(st.pass_salt + ':' + pass);
	if (!passCheck) return history_fail(hs, st, 'crypto', now);
	if (st.pass_check != passCheck) {
		if (st.pass_check) {
			let cl = history_send_clear(c, tmp, hs, st);
			if (!cl.ok) return history_fail(hs, st, cl.error, now);
			server = {};
		}
		st.pass_check = passCheck;
		st.pieces = {};
	}

	let boot = history_boot_id();
	let damaged = false;
	if (boot && st.boot_id != boot) {
		let rr = history_restore_run(c, hs, st, tmp, pass, true);
		if (rr.error == 'empty') {
			// No cloud copy yet.
		} else if (rr.error == 'damaged' || rr.damaged === true) {
			damaged = true;
		} else if (rr.error) {
			return history_fail(hs, st, rr.error, now);
		}
		st.boot_id = boot;
	}

	let keep = history_state_meta(st);
	let store = history_mod('analyticsstore');
	let ev = history_mod('eventhistory');
	let ds = history_mod('devicestate');
	let reg = history_mod('regional');
	if (!store || !ev || !ds || !reg) return history_fail(hs, st, 'unavailable', now);
	let salt = hexenc(rand_bytes(16));
	let piecesMap = st.pieces;
	let changed = false;
	for (let kind in [ 'events', 'states', 'regions' ]) {
		let mod = kind == 'events' ? ev : kind == 'states' ? ds : reg;
		let raw = null;
		try { raw = store.read(kind); } catch (e) { return history_fail(hs, st, 'unreadable', now); }
		let pieces = hs.pieces(kind, raw, keep, now);
		for (let piece in pieces) {
			let key = kind + '/' + piece.day;
			let plain = sprintf('%J', piece.data);
			if (length(plain) > HISTORY_PLAIN) return history_fail(hs, st, 'too_large', now);
			let plainHash = history_sha256(plain);
			if (!plainHash) return history_fail(hs, st, 'crypto', now);
			let count = history_piece_count(kind, piece.data);
			let prev = piecesMap[key];
			let srv = server[key];
			if (prev && srv && prev.kind == kind && prev.day == piece.day && prev.plain == plainHash &&
			    prev.sha256 == srv.sha256 && prev.size == srv.size) continue;
			if (prev && srv && prev.kind == kind && prev.day == piece.day && type(prev.count) == 'int' &&
			    count < prev.count && prev.sha256 == srv.sha256 && prev.size == srv.size) continue;
			history_clear_tmp(tmp);
			if (!write_private(tmp + '/plain', plain)) return history_fail(hs, st, 'storage', now);
			let gr = sh('gzip -n -c ' + shq(tmp + '/plain') + ' > ' + shq(tmp + '/gz') + ' 2>/dev/null');
			if (gr.rc != 0) return history_fail(hs, st, 'crypto', now);
			let er = encrypt_archive(tmp + '/gz', tmp + '/enc', pass, tmp, salt);
			if (er.error) return history_fail(hs, st, er.error == 'too_large' ? 'too_large' : er.error, now);
			let cur = hs.load();
			if (cur.epoch != startEpoch || cur.pending_clear) return { ok: true, skipped: 'cleared' };
			let res = null;
			for (let tries = 0; tries < 3; tries++) {
				res = history_put(c, tmp, st, tmp + '/enc', kind, piece.day);
				if (res.error == 'stale_epoch') {
					history_adopt(hs, st, res.epoch);
					continue;
				}
				break;
			}
			if (res.error == 'expired') {
				delete piecesMap[key];
				continue;
			}
			if (!res.ok) return history_fail(hs, st, res.error, now);
			let old = piecesMap[key];
			st.server_used = max(0, (st.server_used || 0) - (old && old.size ? old.size : 0)) + res.size;
			piecesMap[key] = { sha256: res.sha256, plain: plainHash, size: res.size, kind: kind, day: piece.day, count: count };
			server[key] = { kind: kind, day: piece.day, size: res.size, sha256: res.sha256 };
			changed = true;
		}
	}
	let minDay = hs.dayKey(now - (keep - 1) * 86400);
	let maxDay = hs.dayKey(now + 2 * 86400);
	for (let key, p in piecesMap) {
		if (type(p) != 'object' || !p.day || p.day < minDay || p.day > maxDay) delete piecesMap[key];
	}
	st.last_attempt = now;
	st.last_ok = now;
	st.last_error = damaged ? 'damaged' : null;
	st.fail_count = 0;
	st.next_attempt = now + 3600;
	st.last_size = st.server_used || 0;
	let disk = hs.load();
	if (disk.epoch != startEpoch || disk.pending_clear) return { ok: true, skipped: 'cleared' };
	if (!hs.save(st)) return { error: 'storage' };
	return { ok: true, changed: changed, size: st.last_size };
};

function history_sync_locked(c, hs, st) {
	// A clear that is still running has raised the epoch but not yet removed the local history.
	if (st.pending_clear && !lock_free(ANALYTICS_LOCK)) return { error: 'busy' };
	if (!st.enabled && !st.pending_clear && !st.pending_settings) return { ok: true, skipped: 'off' };
	let now = time();
	let urgent = (st.pending_clear || st.pending_settings) && !st.fail_count;
	if (st.next_attempt && st.next_attempt > now && !urgent) return { ok: true, skipped: 'wait' };
	if (!history_clock_ok() && !st.pending_clear && !st.pending_settings) {
		st.last_attempt = now;
		st.last_error = 'clock';
		if (!hs.save(st)) return { error: 'storage' };
		return { ok: true, skipped: 'clock' };
	}
	let t = make_tmp();
	if (!t) return { error: 'storage' };
	let out = null;
	try { out = history_sync_run(c, hs, st, t.tmp, now); }
	catch (e) { out = { error: 'storage' }; }
	drop_tmp(t);
	return out;
};

export function history_run(op) {
	let c = load_config();
	if (!c || c.provider != 'easywrt' || type(c.token) != 'string' || !length(c.token)) return { error: 'not_configured' };
	let hs = history_mod('historystore');
	if (!hs) return { error: 'unavailable' };
	let lock = fs.open(HISTORY_LOCK, 'a', 0o600);
	if (!lock) return { error: 'storage' };
	if (!lock.lock('xn')) { lock.close(); return { error: 'busy' }; }
	let result = null, job = null;
	try {
		if (op == 'restore' || op == 'delete') {
			let prior = history_job_read();
			let started = prior && prior.running && prior.op == op && type(prior.started) == 'int' ? prior.started : time();
			job = { op: op, running: true, started: started, ok: false, error: null };
			history_job_write(job);
		}
		if (op == 'sync') result = history_sync_locked(c, hs, hs.load());
		else if (op == 'delete') result = history_delete_locked(c, hs);
		else if (op == 'restore') result = history_restore_locked(c, hs);
		else result = { error: 'invalid' };
	} catch (e) { result = { error: 'storage' }; }
	if (job) {
		job.running = false;
		job.ok = result?.ok === true;
		job.error = result?.error || null;
		job.at = time();
		history_job_write(job);
	}
	lock.close();
	return result;
};

function history_set(args) {
	let hs = history_mod('historystore');
	if (!hs) return { error: 'unavailable' };
	let lock = fs.open(HISTORY_LOCK, 'a', 0o600);
	if (!lock) return { error: 'storage' };
	if (!lock.lock('xn')) { lock.close(); return { error: 'busy' }; }
	let result = null;
	try {
		let st = hs.load();
		let enabled = args?.enabled;
		if (type(enabled) != 'bool') result = { error: 'invalid' };
		else {
			let days = args?.days;
			if (days != null && (type(days) != 'int' || index(HISTORY_DAYS, days) < 0)) result = { error: 'invalid' };
			else {
				let nextDays = days == null ? st.days : days;
				if (enabled) {
					let c = load_config();
					if (!c || c.provider != 'easywrt' || type(c.token) != 'string' || !length(c.token)) result = { error: 'not_paired' };
					else if (!backup_available()) result = { error: 'needs_encryption' };
					else if (!passphrase_load()) result = { error: 'needs_passphrase' };
				}
				if (!result) {
					if (nextDays != st.days) {
						st.days = nextDays;
						st.pending_settings = true;
					}
					st.enabled = enabled;
					if (!hs.save(st)) result = { error: 'storage' };
				}
				if (!result) result = history_status();
			}
		}
	} catch (e) { result = { error: 'storage' }; }
	lock.close();
	if (result && !result.error && args?.enabled === true) history_spawn('sync');
	return result;
};

function history_delete_start() {
	let hs = history_mod('historystore');
	if (!hs) return { error: 'unavailable' };
	let c = load_config();
	if (!c || c.provider != 'easywrt' || type(c.token) != 'string' || !length(c.token)) return { error: 'not_paired' };
	return history_spawn('delete');
};

function history_restore_start() {
	let hs = history_mod('historystore');
	if (!hs) return { error: 'unavailable' };
	if (!passphrase_load()) return { error: 'needs_passphrase' };
	if (!backup_available()) return { error: 'needs_encryption' };
	let c = load_config();
	if (!c || c.provider != 'easywrt' || type(c.token) != 'string' || !length(c.token)) return { error: 'not_paired' };
	return history_spawn('restore');
};

export function cloud(action, args) {
	let c = load_config(), curl = !!fs.access(CURL, 'x');
	if (action == 'history_status') return history_status();
	if (action == 'history_settings') return history_set(args);
	if (action == 'history_delete') return history_delete_start();
	if (action == 'history_restore') return history_restore_start();
	if (action == 'history_sync') return history_spawn('sync');
	if (action == 'status') {
		let tp = throughput_state();
		let st = {
			configured: !!c, provider: c?.provider || 'cloudflare', interval: c?.interval || 30,
			origin: c?.provider == 'easywrt' ? EASY_ORIGIN : (c?.origin || ''), url: c?.url || '', curl,
			throughput: c?.provider == 'cloudflare' && c?.throughput === true,
			throughputUpgrade: tp.upgrade_needed === true
		};
		if (c?.provider == 'easywrt') {
			let o = options_load(), pair = pair_load();
			st.paired = true;
			st.options = options_public(o);
			st.backup_hour = o.backup_hour;
			st.backup_minute = o.backup_min;
			st.timezone = router_timezone();
			st.last_backup = last_backup_load();
			st.dns = o.dns;
			st.backup_available = backup_available();
			st.backup_reason = backup_reason();
			st.install = install_view(install_read());
			st.passphrase = !!passphrase_load();
			st.nlbwmon = !!fs.access(NLBW, 'x');
			let sync = read_private('/tmp/easywrt-activity/sync.json', 4096);
			st.upload_scope = sync?.scope == 'totals' ? 'totals' : (sync?.scope == 'domains' ? 'domains' : null);
			if (pair) st.pairing = { code: pair.code, url: pair.url, expires: pair.expires };
		} else if (!c) {
			let pair = pair_load();
			if (pair) {
				st.provider = 'easywrt';
				st.origin = EASY_ORIGIN;
				st.pairing = { code: pair.code, url: pair.url, expires: pair.expires };
			}
		}
		return st;
	}
	if (action == 'disconnect') {
		let wasEasy = c?.provider == 'easywrt' || config_provider() == 'easywrt' || !!fs.lstat(PAIR);
		if (!fs.lstat(DIR)) {
			gentle_unlink(TP_STATE);
			gentle_unlink(TP_CACHE);
			return { ok: true };
		}
		if (!private_dir()) return { error: 'storage' };
		let ok = !fs.lstat(FILE) || !!fs.unlink(FILE);
		let failures = [];
		if (wasEasy) {
			let st = state_load();
			if (type(st.resumes) == 'array') {
				for (let r in st.resumes) {
					if (type(r) != 'object' || type(r.at) != 'int' || !match(r.action, /^(resume|protection)$/) ||
					    type(r.value) != 'string' || length(r.value) > 64) continue;
					let res = protection_call(r.action, r.value);
					if (!res.ok) push(failures, r.action + ' ' + r.value + ': ' + res.error);
				}
			}
			cron_install(false);
			for (let f in [PAIR, PASS, OPTIONS, STATE, VSTATE, LAST_BACKUP]) gentle_unlink(f);
		}
		if (ok) {
			gentle_unlink(TP_STATE);
			gentle_unlink(TP_CACHE);
		}
		let out = ok ? { ok: true } : { error: 'storage' };
		if (length(failures)) out.resume_failures = failures;
		return out;
	}
	if (action == 'interval') {
		if (!c) return { error: 'not_configured' };
		if (!interval_ok(args?.interval)) return { error: 'invalid_interval' };
		let id = trim(fs.readfile('/proc/sys/kernel/random/uuid') || '');
		if (!match(id, /^[0-9a-f-]{36}$/)) return { error: 'storage' };
		return save({ ...c, interval: args.interval }, id) ? { ok: true } : { error: 'storage' };
	}
	if (action == 'throughput_opt') {
		if (!c || c.provider != 'cloudflare') return { error: 'not_configured' };
		let enabled = !!args?.enabled;
		let id = trim(fs.readfile('/proc/sys/kernel/random/uuid') || '');
		if (!match(id, /^[0-9a-f-]{36}$/)) return { error: 'storage' };
		if (!save({ ...c, throughput: enabled }, id)) return { error: 'storage' };
		if (enabled) {
			let st = throughput_state();
			st.upgrade_needed = false;
			st.next_try = 0;
			if (!save_throughput_state(st)) return { error: 'storage' };
		} else {
			let st = throughput_state();
			st.upgrade_needed = false;
			if (!save_throughput_state(st)) return { error: 'storage' };
			gentle_unlink(TP_CACHE);
		}
		return { ok: true, throughput: enabled };
	}
	if (action == 'pair_start') {
		if (c) return { error: 'already_configured' };
		if (!curl) return { error: 'curl_missing' };
		if (!private_dir() && (!fs.mkdir(DIR, 0o700) || !private_dir())) return { error: 'storage' };
		let t = make_tmp();
		if (!t) return { error: 'storage' };
		let model = null;
		let model_raw = read_text('/tmp/sysinfo/model', 256);
		if (type(model_raw) == 'string') {
			let m = trim(model_raw);
			if (length(m) && length(m) <= 64 && !match(m, /[[:cntrl:]]/)) model = m;
		}
		let ver = version_string() || '';
		let body = sprintf('%J', { model: model || ver || 'EasyWRT', version: ver });
		let result = request(t.tmp, { provider: 'easywrt', token: null }, 'POST', '/v1/pair', body);
		let reply = result.ok ? decode(t.tmp + '/reply', 600000) : null;
		drop_tmp(t);
		if (!result.ok) return result;
		if (type(reply) != 'object' || type(reply.code) != 'string' ||
		    !match(reply.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/) ||
		    type(reply.poll) != 'string' || !match(reply.poll, /^[0-9a-f]{64}$/)) return { error: 'invalid_response' };
		let expires = type(reply.expires) == 'int' && reply.expires > 0 && reply.expires <= 3600 ? reply.expires : 600;
		let url = EASY_ORIGIN + '/pair?code=' + reply.code;
		if (!save_private(PAIR, sprintf('%J', { poll: reply.poll, code: reply.code, url: url, expires: time() + expires })))
			return { error: 'storage' };
		return { ok: true, status: 'pending', code: reply.code, url: url, expires: expires };
	}
	if (action == 'pair_poll') {
		if (c) return { error: 'already_configured' };
		let pair = pair_load();
		let now = time();
		if (!pair || pair.expires <= now) {
			gentle_unlink(PAIR);
			return { ok: true, status: 'expired' };
		}
		if (!curl) return { error: 'curl_missing' };
		let t = make_tmp();
		if (!t) return { error: 'storage' };
		let result = request(t.tmp, { provider: 'easywrt', token: null }, 'POST', '/v1/pair/poll',
			sprintf('%J', { poll: pair.poll }), null, null, true);
		if (result.error == 'http' && result.status == 404) {
			drop_tmp(t);
			gentle_unlink(PAIR);
			return { ok: true, status: 'expired' };
		}
		let reply = result.ok ? decode(t.tmp + '/reply', 600000) : null;
		drop_tmp(t);
		if (!result.ok) return result;
		if (type(reply) != 'object') return { error: 'invalid_response' };
		if (reply.status == 'pending') return { ok: true, status: 'pending', expires: pair.expires - now };
		if (reply.status == 'expired') {
			gentle_unlink(PAIR);
			return { ok: true, status: 'expired' };
		}
		if (reply.status != 'ok') return { error: 'invalid_response' };
		if (type(reply.token) != 'string' || !match(reply.token, /^[0-9a-f]{64}$/) ||
		    type(reply.router_id) != 'int' || reply.router_id <= 0 || reply.router_id > 9007199254740991)
			return { error: 'invalid_response' };
		let id = random_uuid();
		if (!id || !save({ provider: 'easywrt', token: reply.token, interval: 30 }, id)) return { error: 'storage' };
		if (!options_ensure() || !cron_install(true)) {
			gentle_unlink(FILE);
			gentle_unlink(PAIR);
			return { error: 'cron' };
		}
		gentle_unlink(PAIR);
		return { ok: true, status: 'ok', router_id: reply.router_id };
	}
	if (action == 'options') {
		if (!c || c.provider != 'easywrt') return { error: 'not_configured' };
		if (type(args) != 'object') return { error: 'invalid_args' };
		let o = options_ensure();
		if (!o) return { error: 'storage' };
		let allowed = ['checkin', 'dns', 'devices', 'backups'];
		for (let k in keys(args)) {
			if (index(allowed, k) < 0 || type(args[k]) != 'bool') return { error: 'invalid_args' };
			o[k] = args[k];
		}
		if (!save_private(OPTIONS, sprintf('%J', o))) return { error: 'storage' };
		return { ok: true, options: options_public(o), dns: o.dns };
	}
	if (action == 'backup_hour') {
		if (!c || c.provider != 'easywrt') return { error: 'not_configured' };
		if (type(args) != 'object' || type(args.hour) != 'int' || args.hour < 0 || args.hour > 23 ||
		    length(keys(args)) != 1) return { error: 'invalid_hour' };
		let o = options_ensure();
		if (!o) return { error: 'storage' };
		// The random minute stays, so routers set to the same hour do not all upload at once.
		let next = { ...o, backup_hour: args.hour };
		if (!cron_backup(next)) return { error: 'storage' };
		if (!cron_start()) {
			cron_backup(o);
			return { error: 'storage' };
		}
		if (!save_private(OPTIONS, sprintf('%J', next))) {
			cron_backup(o);
			return { error: 'storage' };
		}
		return { ok: true, backup_hour: next.backup_hour, backup_minute: next.backup_min };
	}
	if (action == 'set_passphrase') {
		if (!c || c.provider != 'easywrt') return { error: 'not_configured' };
		let p = args?.passphrase;
		if (type(p) != 'string' || length(p) < 8 || length(p) > 128 || !length(trim(p)) || match(p, /[[:cntrl:]]/))
			return { error: 'invalid_passphrase' };
		if (!private_dir() || !save_private(PASS, p + '\n')) return { error: 'storage' };
		return { ok: true };
	}
	if (action == 'backup_now' || action == 'backup') {
		if (!c || c.provider != 'easywrt') return { error: 'not_configured' };
		let o = options_ensure();
		if (!o) return { error: 'storage' };
		if (action == 'backup' && !o.backups) return { ok: true, skipped: true };
		if (!curl) return { error: 'curl_missing' };
		return send_backup(c);
	}
	if (action == 'backup_install') {
		if (!c || c.provider != 'easywrt') return { error: 'not_configured' };
		return backup_install_start();
	}
	if (action == 'backup_install_status') {
		if (!c || c.provider != 'easywrt') return { error: 'not_configured' };
		return { ok: true, available: backup_available(), reason: backup_reason(), job: install_view(install_read()) };
	}
	if (action == 'backups') {
		if (!c || c.provider != 'easywrt') return { error: 'not_configured' };
		if (!curl) return { error: 'curl_missing' };
		let t = make_tmp();
		if (!t) return { error: 'storage' };
		let result = request(t.tmp, c, 'GET', '/v1/backups');
		let reply = result.ok ? decode(t.tmp + '/reply', 600000) : null;
		drop_tmp(t);
		if (!result.ok) return result;
		if (type(reply) != 'array' || length(reply) > 500) return { error: 'invalid_response' };
		let list = [];
		for (let row in reply) {
			if (type(row) != 'object' || type(row.id) != 'int' || row.id <= 0 || row.id > 9007199254740991 ||
			    type(row.at) != 'int' || row.at < 0 || type(row.size) != 'int' || row.size < 0 || row.size > BACKUP_LIMIT)
				return { error: 'invalid_response' };
			push(list, { id: row.id, at: row.at, size: row.size });
		}
		return { ok: true, backups: list, available: backup_available(), reason: backup_reason() };
	}
	if (action == 'restore') {
		if (!c || c.provider != 'easywrt') return { error: 'not_configured' };
		if (type(args?.id) != 'int' || args.id <= 0 || args.id > 9007199254740991) return { error: 'invalid_id' };
		if (!curl) return { error: 'curl_missing' };
		if (!backup_available()) return { error: 'unavailable' };
		let pass = passphrase_load();
		if (!pass) return { error: 'no_passphrase' };
		let t = make_tmp();
		if (!t) return { error: 'storage' };
		let result = request(t.tmp, c, 'GET', '/v1/backups/' + args.id, null, null, BACKUP_LIMIT, false, 40);
		if (!result.ok) { drop_tmp(t); return result; }
		let dec = decrypt_archive(t.tmp + '/reply', t.tmp + '/plain', pass, t.tmp);
		if (!dec.ok) { drop_tmp(t); return dec; }
		if (!valid_archive(t.tmp + '/plain')) { drop_tmp(t); return { error: 'invalid_backup' }; }
		let r = sh(SYSUPGRADE + ' -r ' + shq(t.tmp + '/plain') + ' 2>/dev/null');
		drop_tmp(t);
		if (r.rc != 0) return { error: 'restore_failed' };
		schedule_reboot();
		return { ok: true, reboot: true };
	}
	if (action == 'checkin') {
		if (!c || c.provider != 'easywrt') return { error: 'not_configured' };
		let o = options_ensure();
		if (!o) return { error: 'storage' };
		let st = state_load(), now = time();
		run_resumes(st, now);
		if (!o.checkin) { state_save(st); return { ok: true, skipped: true }; }
		if (!curl) { state_save(st); return { error: 'curl_missing' }; }
		let prevDevices = st.devices;
		let payload = build_checkin(st, o, now);
		let t = make_tmp();
		if (!t) { st.devices = prevDevices; state_save(st); return { error: 'storage' }; }
		let result = request(t.tmp, c, 'POST', '/v1/checkin', sprintf('%J', payload));
		let reply = result.ok ? decode(t.tmp + '/reply', 600000) : null;
		drop_tmp(t);
		let current = load_config();
		if (!current || current.provider != 'easywrt') return { ok: true, skipped: true };
		if (!result.ok) { st.devices = prevDevices; state_save(st); return result; }
		if (type(reply) != 'object' || type(reply) == 'array') { st.devices = prevDevices; state_save(st); return { error: 'invalid_response' }; }
		let sent = type(payload.results) == 'array' ? payload.results : [];
		let sentIds = {};
		for (let r in sent) sentIds[sprintf('%d', r.id)] = true;
		st.results = filter(st.results, r => !exists(sentIds, sprintf('%d', r.id)));
		if (payload.wan && payload.wan.last_outage && type(st.wan) == 'object') st.wan.report = null;
		let rebootReported = type(st.reboot) == 'int' && exists(sentIds, sprintf('%d', st.reboot));
		if (type(reply.actions) == 'array') {
			for (let a in slice(reply.actions, 0, 10)) {
				if (type(a) != 'object' || type(a.id) != 'int' || a.id <= 0 || a.id > 9007199254740991) continue;
				let act = a.type;
				if (type(act) != 'string' || index(['reboot', 'wifi_restart', 'speedtest', 'adguard_pause', 'backup'], act) < 0) {
					let d = (act == 'block_device' || act == 'unblock_device') ? 'not supported on this router' : 'unsupported action';
					add_result(st, a.id, false, d);
					continue;
				}
				let valid = action_args(act, a.args);
				if (!valid) { add_result(st, a.id, false, 'invalid arguments'); continue; }
				if (act == 'reboot') {
					st.reboot = a.id;
					add_result(st, a.id, true, 'rebooting');
					continue;
				}
				let res = execute_action(act, valid.args, current, st, now);
				add_result(st, a.id, res.ok, res.detail);
			}
		}
		state_save(st);
		if (rebootReported) {
			st.reboot = null;
			// Reboot once the cleared marker is on flash; a failed /tmp write must not drop it.
			state_save(st);
			if (st._durable == sprintf('%J', durable_of(st))) schedule_reboot();
		}
		return { ok: true };
	}
	if (action == 'connect' && provider(args) == 'easywrt') {
		if (args?.interval != null && !interval_ok(args.interval)) return { error: 'invalid_interval' };
		if (!credentials(args)) return { error: 'invalid_credentials' };
		if (!private_dir() && (!fs.mkdir(DIR, 0o700) || !private_dir())) return { error: 'storage' };
		let id = random_uuid();
		if (!id || !save(normalized(args), id)) return { error: 'storage' };
		if (!options_ensure() || !cron_install(true)) { gentle_unlink(FILE); return { error: 'cron' }; }
		return { ok: true };
	}
	let path, body, method = 'GET', days = args?.days;
	if (action == 'connect') {
		if (args?.interval != null && !interval_ok(args.interval)) return { error: 'invalid_interval' };
		if (!credentials(args)) return { error: 'invalid_credentials' };
		c = normalized({ ...args, interval: args?.interval == null ? 30 : args.interval });
		if (c.provider == 'turso') {
			path = '/v2/pipeline';
			body = turso_connect_body();
			method = 'POST';
		} else path = '/v1/status';
	} else if (action == 'upload') {
		if (type(args?.snapshot) != 'object') return { error: 'invalid_snapshot' };
		let raw = sprintf('%J', args.snapshot);
		if (length(raw) > 600000) return { error: 'too_large' };
		if (c?.provider == 'turso') {
			let row = snapshot_row(args.snapshot, time());
			if (!row) return { error: 'invalid_snapshot' };
			body = turso_upload_body(row, time());
			path = '/v2/pipeline';
			method = 'POST';
		} else {
			body = raw;
			path = '/v1/snapshots';
			method = 'PUT';
		}
	} else if (action == 'history') {
		if (type(days) != 'int' || (days != 1 && days != 7 && days != 30 && days != 90 && days != 365)) return { error: 'invalid_days' };
		if (c?.provider == 'turso') {
			body = turso_history_body(days, time());
			path = '/v2/pipeline';
			method = 'POST';
		} else path = '/v1/history?days=' + days;
	} else if (action == 'usage_put') {
		let u = args?.usage;
		if (type(u) != 'object' || !match(u.period || '', PERIOD) || !match(u.segment || '', UUID) ||
		    !count_ok(u.rx) || !count_ok(u.tx) || !count_ok(u.at)) return { error: 'invalid_usage' };
		if (c?.provider == 'turso') {
			body = turso_usage_put_body(u, time());
			path = '/v2/pipeline';
			method = 'POST';
		} else {
			body = sprintf('%J', { period: u.period, segment: u.segment, at: u.at, rx: u.rx, tx: u.tx });
			path = '/v1/usage';
			method = 'PUT';
		}
	} else if (action == 'usage_get') {
		if (!match(args?.period || '', PERIOD) || !match(args?.exclude || '', UUID)) return { error: 'invalid_usage' };
		if (c?.provider == 'turso') {
			body = turso_usage_get_body(args.period, args.exclude);
			path = '/v2/pipeline';
			method = 'POST';
		} else path = '/v1/usage?period=' + args.period + '&exclude=' + args.exclude;
	} else if (action == 'throughput_put') {
		if (!dev_valid(args?.dev) || type(args?.rows) != 'array' || !length(args.rows) || length(args.rows) > 500)
			return { error: 'invalid_throughput' };
		for (let row in args.rows) {
			if (type(row) != 'array' || length(row) != 3 || !count_ok(row[0]) ||
			    !is_num(row[1]) || row[1] < 0 || row[1] > 1e300 ||
			    !is_num(row[2]) || row[2] < 0 || row[2] > 1e300) return { error: 'invalid_throughput' };
		}
		if (c?.provider != 'cloudflare') return { error: 'not_configured' };
		body = sprintf('%J', { dev: args.dev, rows: args.rows });
		path = '/v1/throughput';
		method = 'PUT';
	} else if (action == 'throughput_get') {
		if (!dev_valid(args?.dev) || !count_ok(args?.since) || !count_ok(args?.until) || args.since > args.until)
			return { error: 'invalid_throughput' };
		if (c?.provider != 'cloudflare') return { error: 'not_configured' };
		path = '/v1/throughput?dev=' + args.dev + '&since=' + sprintf('%d', args.since) + '&until=' + sprintf('%d', args.until);
	} else return { error: 'invalid_action' };
	if (!c) return { error: 'not_configured' };
	if (!curl) return { error: 'curl_missing' };
	let id = trim(fs.readfile('/proc/sys/kernel/random/uuid') || '');
	let tmp = '/tmp/easywrt-cloud-' + id;
	if (!match(id, /^[0-9a-f-]{36}$/) || !fs.mkdir(tmp, 0o700)) return { error: 'storage' };
	let result = request(tmp, c, method, path, body, null, null, action == 'throughput_put' || action == 'throughput_get');
	if (result.ok) {
		let reply = decode(tmp + '/reply', 600000);
		if (action == 'history') result = c.provider == 'turso' ? turso_history(reply, days) : history(reply, days);
		else if (action == 'usage_get') result = c.provider == 'turso' ? turso_usage_get(reply, args.period) : usage_reply(reply, args.period);
		else if (action == 'usage_put') result = c.provider == 'turso' ? turso_usage_put_ok(reply) :
			(type(reply) == 'object' && reply.ok === true ? { ok: true } : { error: 'invalid_response' });
		else if (action == 'throughput_put') result = type(reply) == 'object' && reply.ok === true ? { ok: true } : { error: 'invalid_response' };
		else if (action == 'throughput_get') result = throughput_reply(reply, args.dev);
		else if (action == 'connect') result = c.provider == 'turso' ? turso_connect_ok(reply) :
			(type(reply) == 'object' && reply.ok === true ? { ok: true } : { error: 'invalid_response' });
		else result = c.provider == 'turso' ? turso_upload_ok(reply) :
			(type(reply) == 'object' && reply.ok === true ? { ok: true } : { error: 'invalid_response' });
	}
	for (let file in ['auth', 'body', 'reply']) fs.unlink(tmp + '/' + file);
	fs.rmdir(tmp);
	if (result.ok && action == 'connect' && !save(c, id)) return { error: 'storage' };
	return result;
};

/*
 * Data usage (nlbwmon) upload. Each counting segment (a boot, or a counter
 * reset) uploads its own totals for the accounting period; the cloud adds
 * the segments up. A database kept on storage already includes earlier
 * boots, so its segment starts from the counts it had at boot.
 */
const USAGE_STATE = '/tmp/easywrt-cloud-usage.json';

function day(ts) {
	let t = localtime(ts);
	return sprintf('%04d-%02d-%02d', t.year, t.mon, t.mday);
}

/* the start of the nlbwmon accounting period, as its database_interval sets it */

function usage_period(interval, now) {
	let t = localtime(now), m;
	if ((m = match(interval ?? '1', /^(-?[0-9]+)$/))) {
		let d = +m[1];
		if (d == 0 || d > 31 || d < -31) return null;
		let at = (y, mon) => timelocal({ year: y, mon: d > 0 ? mon : mon + 1, mday: d > 0 ? d : d + 1, hour: 0, min: 0, sec: 0 });
		let start = at(t.year, t.mon);
		if (start > now) start = at(t.year, t.mon - 1);
		return day(start);
	}
	if ((m = match(interval, /^([0-9]{4})-([0-9]{2})-([0-9]{2})\/([0-9]+)$/)) && +m[4] > 0) {
		let base = timelocal({ year: +m[1], mon: +m[2], mday: +m[3], hour: 0, min: 0, sec: 0 }), step = +m[4] * 86400;
		if (base > now) return null;
		return day(base + int((now - base) / step) * step);
	}
	return null;
}

function usage_totals() {
	if (!fs.access(NLBW, 'x')) return null;
	let p = fs.popen(NLBW + ' -c json -g mac 2>/dev/null', 'r');
	if (!p) return null;
	let out = p.read('all');
	p.close();
	let doc;
	try { doc = json(out); } catch (e) { return null; }
	let cols = doc?.columns, rx = index(cols, 'rx_bytes'), tx = index(cols, 'tx_bytes');
	if (type(doc?.data) != 'array' || rx < 0 || tx < 0) return null;
	let sum = { rx: 0, tx: 0 };
	for (let row in doc.data) {
		if (!count_ok(row?.[rx]) || !count_ok(row?.[tx])) return null;
		sum.rx += row[rx];
		sum.tx += row[tx];
	}
	return sum;
}

function usage_state() {
	let st = decode(USAGE_STATE, 1024);
	return type(st) == 'object' && match(st.segment || '', UUID) && match(st.period || '', PERIOD) &&
		count_ok(st.base_rx) && count_ok(st.base_tx) && count_ok(st.last_rx) && count_ok(st.last_tx) &&
		count_ok(st.last_upload) ? st : null;
}

function save_usage_state(st) {
	let tmp = USAGE_STATE + '.' + fs.readfile('/proc/sys/kernel/random/uuid', 36);
	if (write_private(tmp, sprintf('%J', st)) && fs.rename(tmp, USAGE_STATE)) return true;
	fs.unlink(tmp);
	return false;
}

export function usage_sync(now) {
	now ??= time();
	let c = load_config();
	if (!c) return { idle: true };
	let u = cursor_nlbwmon();
	let period = u ? usage_period(u.interval, now) : null;
	let cur = period ? usage_totals() : null;
	if (!cur) return { idle: true };
	/* only the stock RAM paths; a USB drive can be mounted under /tmp */
	let ram = !!match(u.dir, /^\/(var|tmp)\/lib\/nlbwmon\/?$/);
	let st = usage_state();
	let fresh = !st, changed = false;
	/* new boot or first upload, new period, or counters that went back (a reset) */
	if (fresh || st.period != period || cur.rx < st.last_rx || cur.tx < st.last_tx) {
		let zero = ram && (fresh || st.period == period);
		st = { segment: trim(fs.readfile('/proc/sys/kernel/random/uuid', 36) || ''), period,
			base_rx: zero ? 0 : cur.rx, base_tx: zero ? 0 : cur.tx, last_upload: 0 };
		if (!match(st.segment, UUID)) return { error: 'storage' };
		changed = true;
	}
	st.last_rx = cur.rx;
	st.last_tx = cur.tx;
	let due = changed || st.last_upload > now || now - st.last_upload >= c.interval * 60;
	if (!due) return save_usage_state(st) ? { idle: true } : { error: 'storage' };
	if (!save_usage_state(st)) return { error: 'storage' };
	let r = cloud('usage_put', { usage: { period, segment: st.segment, at: now,
		rx: cur.rx - st.base_rx, tx: cur.tx - st.base_tx } });
	if (r.ok) {
		st.last_upload = now;
		if (!save_usage_state(st)) return { error: 'storage' };
	}
	return r;
};

/* bytes this period from earlier segments that the local counters no longer include */
export function usage_extra() {
	let st = usage_state();
	if (!st) return { error: 'not_ready' };
	let r = cloud('usage_get', { period: st.period, exclude: st.segment });
	if (!r.ok && r.error) return r;
	let extra = r.rx + r.tx - st.base_rx - st.base_tx;
	return { period: st.period, segments: r.segments, extra: extra > 0 ? extra : 0 };
};

/* 5-minute throughput backup to Cloudflare, for gap fill after a reboot.
 * RAM-only state; only recent buckets are read from the RRD files. */
function throughput_all_files() {
	let out = [], seen = {}, hosts = [];
	try { hosts = fs.lsdir(RRD_DIR) ?? []; } catch (e) {}
	for (let host in hosts) {
		let entries = [];
		try { entries = fs.lsdir(RRD_DIR + '/' + host) ?? []; } catch (e) {}
		for (let name in entries) {
			let m = match(name, /^interface-([a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/);
			if (!m || seen[m[1]]) continue;
			let path = RRD_DIR + '/' + host + '/' + name + '/if_octets.rrd';
			if (!fs.stat(path)?.size) continue;
			seen[m[1]] = true;
			push(out, { dev: m[1], path: path });
		}
	}
	sort(out, (a, b) => {
		let aw = match(a.dev, /^wan/) ? 0 : 1, bw = match(b.dev, /^wan/) ? 0 : 1;
		if (aw != bw) return aw - bw;
		return a.dev < b.dev ? -1 : a.dev > b.dev ? 1 : 0;
	});
	return out;
}

function active_wan_devs() {
	let r = sh(UBUS + ' call network.interface dump 2>/dev/null');
	if (r.rc != 0) return [];
	let doc;
	try { doc = json(trim(r.out)); } catch (e) { return []; }
	if (type(doc) != 'object' || type(doc.interface) != 'array') return [];
	let out = [];
	for (let iface in doc.interface) {
		if (type(iface) != 'object' || iface.up !== true) continue;
		let def = false;
		if (type(iface.route) == 'array') {
			for (let rt in iface.route) {
				if (type(rt) != 'object' || rt.mask != 0) continue;
				if (rt.target == '0.0.0.0' || rt.target == '::') { def = true; break; }
			}
		}
		let named = type(iface.interface) == 'string' && match(iface.interface, /^(wan|pppoe-wan|wwan)/);
		if (!def && !named) continue;
		let dev = type(iface.l3_device) == 'string' && length(iface.l3_device) ? iface.l3_device :
			(type(iface.device) == 'string' ? iface.device : '');
		if (dev_valid(dev) && index(out, dev) < 0) push(out, dev);
	}
	return out;
}

function throughput_files(active, cursor) {
	let all = throughput_all_files(), chosen = [], rest = [];
	for (let f in all) {
		if (index(active, f.dev) >= 0) push(chosen, f);
		else push(rest, f);
	}
	chosen = slice(chosen, 0, 4);
	let next = type(cursor) == 'int' && cursor >= 0 ? cursor : 0;
	let remain = 4 - length(chosen);
	if (remain > 0 && length(rest)) {
		let start = next % length(rest), taken = 0;
		for (let i = 0; i < length(rest) && taken < remain; i++) {
			push(chosen, rest[(start + i) % length(rest)]);
			taken++;
		}
		next = (start + taken) % length(rest);
	}
	return { files: chosen, next_cursor: next };
}

function throughput_cache_targets(active) {
	let all = throughput_all_files(), out = [], used = {};
	for (let dev in active) {
		if (length(out) >= 4 || !dev_valid(dev) || used[dev]) continue;
		let found = null;
		for (let f in all) {
			if (f.dev == dev) {
				found = f;
				break;
			}
		}
		push(out, found ?? { dev: dev, path: null });
		used[dev] = true;
	}
	if (!length(out)) out = throughput_files(active, 0).files;
	return out;
}

function rrd_oldest_valid(path, now) {
	let r = sh(RRDTOOL + ' fetch ' + shq(path) + ' AVERAGE -s -86400 -r 300 2>/dev/null');
	if (r.rc != 0) return null;
	for (let line in split(r.out, '\n')) {
		let m = match(trim(line), /^([0-9]+):\s+(\S+)\s+(\S+)/);
		if (!m) continue;
		if (match(lc(m[2]), /nan/) || match(lc(m[3]), /nan/)) continue;
		let ts = +m[1], rx = +m[2], tx = +m[3];
		if (!is_num(ts) || !is_num(rx) || !is_num(tx)) continue;
		return ts;
	}
	return null;
}

function throughput_cache_load() {
	let c = ram_private(TP_CACHE, 524288), devs = {};
	if (type(c) != 'object' || type(c.updated) != 'int' || c.updated < 0 || type(c.devs) != 'object' ||
	    length(keys(c.devs)) > 16) return null;
	for (let dev, entry in c.devs) {
		if (!dev_valid(dev) || type(entry) != 'object' || type(entry.rows) != 'array' ||
		    length(entry.rows) > 1000) continue;
		let rows = [];
		for (let row in entry.rows) {
			if (type(row) != 'array' || length(row) != 3 || !count_ok(row[0]) ||
			    !is_num(row[1]) || row[1] < 0 || row[1] > 1e300 ||
			    !is_num(row[2]) || row[2] < 0 || row[2] > 1e300) continue;
			push(rows, [row[0], row[1], row[2]]);
		}
		devs[dev] = { fetched: type(entry.fetched) == 'int' && entry.fetched > 0 ? entry.fetched : 0, rows: rows };
	}
	return { updated: c.updated, devs: devs };
}

function throughput_cache_save(cache) {
	let data = sprintf('%J', cache);
	if (length(data) > 524288) return false;
	let tmp = TP_CACHE + '.' + trim(fs.readfile('/proc/sys/kernel/random/uuid', 36) || '');
	if (write_private(tmp, data) && fs.rename(tmp, TP_CACHE)) return true;
	fs.unlink(tmp);
	return false;
}

function throughput_sync_locked(c, now) {
	if (!fs.access(RRDTOOL, 'x')) return { ok: true, skipped: 'no_rrdtool' };
	let st = throughput_state();
	if (st.next_try > now) return { idle: true };
	let deadline = time() + 120;
	let active = null;
	let uploaded = 0, state_dirty = false;
	if (st.last_upload > now + 300) {
		st.last_upload = 0;
		st.devs = {};
		st.cursor = 0;
		state_dirty = true;
	}
	if (now - st.last_upload >= c.interval * 60) {
		active = active_wan_devs();
		st.next_try = 0;
		let picked = throughput_files(active, st.cursor);
		st.cursor = picked.next_cursor;
		for (let f in picked.files) {
			if (time() > deadline) break;
			let last = type(st.devs[f.dev]) == 'int' ? st.devs[f.dev] : 0;
			let since = last > 0 ? last - 300 : now - 3900;
			if (since < now - 3900 || since > now) since = now - 3900;
			let r = sh(RRDTOOL + ' fetch ' + shq(f.path) + ' AVERAGE -s ' + sprintf('%d', since) + ' -r 300 2>/dev/null');
			if (r.rc != 0) continue;
			let rows = [], max_ts = 0;
			for (let line in split(r.out, '\n')) {
				let m = match(trim(line), /^([0-9]+):\s+(\S+)\s+(\S+)/);
				if (!m) continue;
				let ts = +m[1];
				if (ts <= last || ts > now - 300) continue;
				if (match(lc(m[2]), /nan/) || match(lc(m[3]), /nan/)) continue;
				let rx = +m[2], tx = +m[3];
				if (!is_num(rx) || !is_num(tx) || rx < 0 || tx < 0 || rx > 1e300 || tx > 1e300) continue;
				push(rows, [ts, rx, tx]);
				if (ts > max_ts) max_ts = ts;
			}
			if (!length(rows)) continue;
			let cur = load_config();
			if (!cur || cur.provider != 'cloudflare' || cur.throughput !== true) break;
			let res = cloud('throughput_put', { dev: f.dev, rows: rows });
			if (res.ok) {
				st.devs[f.dev] = max_ts;
				st.upgrade_needed = false;
				uploaded++;
			} else if (res.status == 404 || res.status == 500 || res.status == 503) {
				st.upgrade_needed = true;
				st.next_try = now + 3600;
				break;
			}
		}
		st.last_upload = now;
		state_dirty = true;
	}
	/* Background restore cache: only fetch cloud rows while local RRD lacks 24h. */
	if (st.next_try <= now) {
		let cache = throughput_cache_load();
		let stale = !cache || cache.updated > now || now - cache.updated >= 300;
		if (stale) {
			let base = cache ?? { updated: 0, devs: {} };
			let all = throughput_all_files(), by_dev = {}, oldest = {};
			for (let f in all) by_dev[f.dev] = f.path;
			for (let dev in keys(base.devs)) {
				if (time() > deadline) break;
				let entry = base.devs[dev];
				if (!exists(by_dev, dev)) { delete base.devs[dev]; continue; }
				let o = rrd_oldest_valid(by_dev[dev], now);
				oldest[dev] = o;
				if (o != null && o <= now - DAY + 600) { delete base.devs[dev]; continue; }
				base.devs[dev] = { fetched: entry.fetched,
					rows: filter(entry.rows, r => r[0] >= now - DAY) };
			}
			active ??= active_wan_devs();
			let targets = throughput_cache_targets(active);
			for (let f in targets) {
				if (time() > deadline) break;
				let first = f.path ? (exists(oldest, f.dev) ? oldest[f.dev] : rrd_oldest_valid(f.path, now)) : null;
				if (f.path) oldest[f.dev] = first;
				if (f.path && first != null && first <= now - DAY + 600) continue;
				let cur = load_config();
				if (!cur || cur.provider != 'cloudflare' || cur.throughput !== true) break;
				let res = cloud('throughput_get', { dev: f.dev, since: now - DAY, until: now });
				if (res && !res.error) {
					base.devs[f.dev] = { fetched: now, rows: res.rows };
					if (st.upgrade_needed) {
						st.upgrade_needed = false;
						state_dirty = true;
					}
				} else if (res.status == 404 || res.status == 500 || res.status == 503) {
					st.upgrade_needed = true;
					st.next_try = now + 3600;
					state_dirty = true;
					break;
				}
			}
			base.updated = now;
			throughput_cache_save(base);
		}
	}
	if (state_dirty && !save_throughput_state(st)) return { error: 'storage' };
	if (st.upgrade_needed) return { ok: true, uploaded: uploaded, upgrade_needed: true };
	return { ok: true, uploaded: uploaded };
}

export function throughput_sync(now) {
	now ??= time();
	let c = load_config();
	if (!c || c.provider != 'cloudflare' || c.throughput !== true) return { idle: true };
	if (now < 1735689600) return { ok: true, skipped: 'clock' };
	let lock = fs.open(HISTORY_LOCK, 'a', 0o600);
	if (!lock) return { error: 'storage' };
	if (!lock.lock('xn')) { lock.close(); return { error: 'busy' }; }
	let result;
	try { result = throughput_sync_locked(c, now); } catch (e) { result = { error: 'storage' }; }
	lock.close();
	return result;
};
