// SPDX-License-Identifier: GPL-2.0-only
// cortex.notify: optional webhook notifications for a few router events.
//
// Runtime state (event cursor, known devices, retry queue, last delivery)
// lives in /var/run, which is RAM. Flash is written only when settings are
// saved. The access token is kept in its own root-only file and is never
// returned, logged or passed on a command line.
'use strict';

import * as fs from 'fs';
import { cursor } from 'uci';
import { recent } from 'cortex.timeline';
import * as update from 'cortex.update';

const CONF = 'easywrt-notify';
const CONFIG = '/etc/config/easywrt-notify';
const SECRET = '/etc/easywrt-notify.secret';
const INIT = '/etc/init.d/easywrt-notify';
const RUN = '/var/run/easywrt-notify';
const STATE = RUN + '/state.json';
const LAST = RUN + '/last.json';
const CURL = '/usr/bin/curl';
const LEASES = '/tmp/dhcp.leases';
const IDENTITIES = '/etc/cortex-clientid/cache.json';
const APS = '/etc/easywrt-aps';
const AP_CACHE = '/tmp/easywrt-aps';
const PROC = '/proc';

const EVENTS = [ 'wan_restored', 'ap_offline', 'new_device', 'update_failed' ];
const MAX_QUEUE = 32;
const MAX_KNOWN = 1024;
const MAX_AGE = 3600;     // ignore log events older than this
const COOLDOWN = 900;     // one notification per event key
const TTL = 86400;        // keep undelivered notifications for a day
const MAX_TRIES = 8;      // answers other than 2xx before giving up
const RETRY_MIN = 30, RETRY_MAX = 300;
const AP_FRESH = 90;      // same limit as the device history
const AP_ALERT_MARKER = '/tmp/easywrt-ap-alerts';
const AP_MISSES = 2;      // failed checks in a row before an AP is offline
const LEARN = 3600;       // after a boot, let devices rejoin quietly

// Monotonic seconds, so clock corrections do not affect waits.
function uptime() { return clock(true)[0]; }

function clean(v, max) {
	return type(v) == 'string' ? substr(trim(replace(v, /[[:cntrl:]]/g, ' ')), 0, max) : '';
}

function mac(v) {
	return type(v) == 'string' && match(v, /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/) ? lc(v) : null;
}

function read_json(path, max) {
	try {
		let v = json(fs.readfile(path, max));
		return type(v) == 'object' ? v : null;
	} catch (e) { return null; }
}

function write_private(path, data) {
	let tmp = path + '.new';
	fs.unlink(tmp);
	let f = fs.open(tmp, 'wx', 0o600);
	if (!f) return false;
	let n = f.write(data), closed = f.close();
	if (closed && n == length(data) && fs.rename(tmp, path)) return true;
	fs.unlink(tmp);
	return false;
}

function run_dir() {
	if (!fs.lstat(RUN)) fs.mkdir(RUN, 0o700);
	let st = fs.lstat(RUN);
	return st?.type == 'directory' && st.uid == 0 && (st.mode & 0o777) == 0o700;
}

// ---- settings ----

// Values end up inside quotes in a curl config file.
function printable(s, max) {
	if (type(s) != 'string' || !length(s) || length(s) > max) return false;
	for (let i = 0; i < length(s); i++) {
		let c = ord(s, i);
		if (c < 0x21 || c > 0x7e || c == 0x22 || c == 0x5c) return false;
	}
	return true;
}

function local_host(host) {
	let a = iptoarr(replace(host, /[][]/g, ''));
	if (length(a) == 4)
		return a[0] == 10 || a[0] == 127 || (a[0] == 192 && a[1] == 168) ||
			(a[0] == 172 && a[1] >= 16 && a[1] <= 31) || (a[0] == 169 && a[1] == 254) ||
			(a[0] == 100 && a[1] >= 64 && a[1] <= 127);
	if (length(a) == 16)
		return (a[0] & 0xfe) == 0xfc || (a[0] == 0xfe && (a[1] & 0xc0) == 0x80) || arrtoip(a) == '::1';
	host = lc(host);
	return !!match(host, /^[a-z][a-z0-9-]*$/) ||
		!!match(host, /^[a-z0-9.-]+\.(lan|local|internal|home|home\.arpa)$/);
}

// null when usable. Plain HTTP is accepted for local hosts only.
function url_error(url) {
	if (!printable(url, 1024)) return 'url';
	let m = match(url, /^(https?):\/\/(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)(:([0-9]{1,5}))?([\/?][^#]*)?$/);
	if (!m || (m[4] != null && (+m[4] < 1 || +m[4] > 65535))) return 'url';
	return m[1] == 'https' || local_host(m[2]) ? null : 'insecure';
}

function origin(url) {
	let m = match(url, /^(https?):\/\/(\[[^\]]+\]|[^:\/?]+)(:([0-9]+))?/);
	return m ? lc(m[1] + '://' + m[2]) + ':' + (m[4] ? +m[4] : m[1] == 'https' ? 443 : 80) : '';
}

function secret() {
	let st = fs.lstat(SECRET);
	if (st?.type != 'file' || st.uid != 0 || (st.mode & 0o777) != 0o600) return '';
	let s = fs.readfile(SECRET, 1024);
	return printable(s, 512) ? s : '';
}

function config() {
	let c = cursor().get_all(CONF, 'main') ?? {}, events = {};
	for (let name in EVENTS) events[name] = c[name] == '1';
	return { enabled: c.enabled == '1', url: url_error(c.url) ? '' : c.url, events };
}

// ---- delivery ----

function curl_error(rc) {
	return { '6': 'dns', '7': 'connect', '28': 'timeout', '35': 'tls', '60': 'tls', '77': 'tls' }[`${rc}`] ?? 'transport';
}

// Everything but fixed paths goes through 0600 files in a 0700 directory.
// Without curl's location option, redirects are never followed.
function post(url, item, owner) {
	if (!fs.access(CURL, 'x')) return { ok: false, error: 'curl_missing' };
	if (!run_dir()) return { ok: false, error: 'storage' };
	let dir = `${RUN}/req-${owner}`, token = secret();
	if (config().url !== url) return { ok: false, error: 'url' };
	let cleanup = () => {
		for (let f in fs.lsdir(dir) ?? []) fs.unlink(`${dir}/${f}`);
		fs.rmdir(dir);
	};
	cleanup();
	let t = gmtime(item.time);
	let body = sprintf('%J', {
		source: 'easywrt',
		host: trim(fs.readfile(PROC + '/sys/kernel/hostname') ?? ''),
		event: item.event, severity: item.severity, title: item.title, message: item.message,
		timestamp: sprintf('%04d-%02d-%02dT%02d:%02d:%02dZ', t.year, t.mon, t.mday, t.hour, t.min, t.sec),
		details: item.details
	});
	let conf = join('\n', [
		`url = "${url}"`,
		`data-binary = "@${dir}/body"`,
		'header = "Content-Type: application/json"',
		...(token ? [ `header = "Authorization: Bearer ${token}"` ] : []),
		'user-agent = "EasyWRT"',
		`proto = "=${substr(url, 0, 6) == 'https:' ? 'https' : 'http'}"`,
		'max-redirs = 0', 'connect-timeout = 4', 'max-time = 8', 'max-filesize = 65536',
		'noproxy = "*"', 'globoff', 'silent',
		'output = "/dev/null"', 'write-out = "%{http_code}"', ''
	]);
	if (!fs.mkdir(dir, 0o700) || !write_private(dir + '/body', body) || !write_private(dir + '/curl', conf)) {
		cleanup();
		return { ok: false, error: 'storage' };
	}
	let p = fs.popen(`${CURL} -q --config ${dir}/curl 2>/dev/null`, 'r');
	let out = p ? p.read(16) : null, rc = p ? p.close() : -1;
	cleanup();
	let code = match(out ?? '', /^[1-9][0-9][0-9]$/) ? +out : 0;
	if (code >= 200 && code < 300) return { ok: true, status: code };
	if (code) return { ok: false, status: code, error: code >= 300 && code < 400 ? 'redirect' : 'http' };
	return { ok: false, error: curl_error(rc) };
}

function send(url, item, owner) {
	let r = post(url, item, owner);
	if (run_dir()) write_private(LAST, sprintf('%J', { time: time(), event: item.event, ...r }));
	return r;
}

// ---- event sources ----

function leases() {
	let out = {};
	for (let line in split(fs.readfile(LEASES, 262144) ?? '', '\n')) {
		let f = split(line, ' '), m = mac(f[1]);
		if (m) out[m] = { ip: f[2], name: match(f[3] ?? '', /^[A-Za-z0-9._-]{1,63}$/) ? f[3] : '' };
	}
	return out;
}

function joined(e) {
	return e.action == 'Address assigned' || e.action == 'Connected' || e.action == 'Associated' ? mac(e.device) : null;
}

// IPv6 interfaces (wan6, wan_6) go up and down with their IPv4 parent.
function wan(e) {
	return e.category == 'internet' && (e.action == 'WAN up' || e.action == 'WAN down') && !match(e.device, /6$/);
}

function access_points(now) {
	let out = {};
	for (let id in fs.lsdir(APS) ?? []) {
		if (!match(id, /^[0-9a-f]{12}$/) || !fs.access(`${APS}/${id}/enabled`)) continue;
		let c = read_json(`${AP_CACHE}/${id}.json`, 262144);
		let fresh = type(c?.ts) == 'int' && c.ts <= now + 5 && now - c.ts < AP_FRESH;
		// Unknown when polling is stopped: that is not an outage.
		out[id] = { name: clean(fs.readfile(`${APS}/${id}/name`, 256), 80) || id, online: fresh ? c.online === true : null, ts: c?.ts };
	}
	return out;
}

function update_state() {
	let cfg = update.config(), job = update.job_view(cfg, update.read_job(cfg)), st = update.read_state(cfg);
	return {
		job: job?.done ? job : null,
		// Being unable to reach the feed is not a failed update.
		check: st.status != 'error' ? null : st.error == 'unreachable' ? 'unreachable' : clean(st.error, 40)
	};
}

function event_key(e) {
	return join('|', [ e.category, e.device, e.action, e.detail ]);
}

function advance(st, events) {
	for (let e in events) {
		if (e.time > st.cursor.time) st.cursor = { time: e.time, keys: {} };
		if (e.time == st.cursor.time) st.cursor.keys[event_key(e)] = true;
	}
}

// First run: everything that exists now is the baseline, nothing is sent.
function seed(events, now) {
	let known = {}, down = {}, aps = {}, identities = read_json(IDENTITIES, 1048576)?.clients;
	let learn = (m) => { if (m = mac(m)) known[m] = true; };
	for (let m in identities ?? {}) learn(m);
	for (let m in leases()) learn(m);
	for (let line in split(fs.readfile(PROC + '/net/arp', 262144) ?? '', '\n')) learn(match(line, /([0-9a-f]{2}(:[0-9a-f]{2}){5})/)?.[1]);
	cursor().foreach('dhcp', 'host', (h) => {
		for (let m in type(h.mac) == 'array' ? h.mac : split(h.mac ?? '', ' ')) learn(m);
	});
	for (let e in events) {
		learn(joined(e));
		if (!wan(e)) continue;
		if (e.action == 'WAN down') down[e.device] = e.time;
		else delete down[e.device];
	}
	for (let id, ap in access_points(now)) aps[id] = { online: ap.online === true, misses: 0 };
	let up = update_state();
	let st = {
		cursor: { time: 0, keys: {} }, down, known, aps,
		learning: !length(identities), job: up.job?.id, check: up.check,
		sent: {}, queue: [], retry: { at: 0, delay: 0 }
	};
	advance(st, events);
	return st;
}

function load_state() {
	let st = read_json(STATE, 1048576);
	return type(st?.cursor) == 'object' && type(st.queue) == 'array' ? st : null;
}

function save_state(st) {
	return run_dir() && write_private(STATE, sprintf('%J', st));
}

function duration(s) {
	return s < 60 ? `${s} s` : s < 3600 ? `${int(s / 60)} min` : `${int(s / 3600)} h ${int(s % 3600 / 60)} min`;
}

function collect(st, cfg, now, mono) {
	function notify(event, key, severity, title, message, details, at) {
		if (!cfg.events[event]) return;
		key = `${event}:${key}`;
		for (let k, t in st.sent) if (mono - t >= COOLDOWN) delete st.sent[k];
		if (st.sent[key] != null) return;
		st.sent[key] = mono;
		push(st.queue, { event, severity, title, message, details, time: at ?? now, queued: mono, tries: 0 });
		while (length(st.queue) > MAX_QUEUE) shift(st.queue);
	}

	st.queue = filter(st.queue, (item) => cfg.events[item.event] && mono - item.queued < TTL);

	// Entries dated in the future predate a clock correction.
	let events = filter(recent(), (e) => e.time <= now + 5), names = leases();
	if (st.cursor.time > now + 5) st.cursor = { time: now, keys: {} };
	let fresh = filter(events, (e) => e.time > st.cursor.time ||
		(e.time == st.cursor.time && !st.cursor.keys[event_key(e)]));
	advance(st, fresh);

	let booting = st.learning && +split(fs.readfile(PROC + '/uptime') ?? '', ' ')[0] < LEARN;
	for (let e in fresh) {
		let old = now - e.time > MAX_AGE, m = joined(e);
		if (wan(e)) {
			if (e.action == 'WAN down') st.down[e.device] ??= e.time;
			else if (st.down[e.device] != null) {
				let s = max(0, e.time - st.down[e.device]);
				delete st.down[e.device];
				st.retry = { at: 0, delay: 0 };
				if (!old) notify('wan_restored', e.device, 'info', 'Internet connection restored',
					`The internet connection (${e.device}) is back after ${duration(s)}.`,
					{ interface: e.device, outage_seconds: s }, e.time);
			}
		}
		if (!m || st.known[m]) continue;
		st.known[m] = true;
		if (length(st.known) > MAX_KNOWN) delete st.known[keys(st.known)[0]];
		if (old || booting) continue;
		let l = names[m] ?? {}, address = l.ip ?? match(e.detail, /^[0-9.]+/)?.[0];
		notify('new_device', m, 'info', 'New device joined',
			`${l.name || m}${address ? ` (${address})` : ''} joined the network for the first time.`,
			{ mac: m, name: l.name || null, ip: address }, e.time);
	}

	let aps = access_points(now);
	for (let id in keys(st.aps)) if (!aps[id]) delete st.aps[id];
	for (let id, ap in aps) {
		let a = st.aps[id] ??= { online: false, misses: 0 };
		if (ap.online) st.aps[id] = { online: true, misses: 0 };
		else if (ap.online == null) a.misses = 0;
		else if (ap.online === false && a.online && ap.ts != a.ts) {
			a.ts = ap.ts;
			if (++a.misses < AP_MISSES) continue;
			a.online = false;
			notify('ap_offline', id, 'warning', 'Access point offline',
				`${ap.name} stopped responding.`, { id, name: ap.name });
		}
	}

	let up = update_state();
	if (up.job && up.job.id != st.job) {
		st.job = up.job.id;
		if (up.job.ok === false) notify('update_failed', up.job.id, 'error', 'EasyWRT update failed',
			clean(up.job.reason, 300) || 'The update did not finish.',
			{ from: up.job.from, to: up.job.to, error: up.job.error, rolled_back: up.job.rolled_back });
	}
	if (up.check != 'unreachable') {
		if (up.check && up.check != st.check) notify('update_failed', 'check', 'warning', 'EasyWRT update check failed',
			'The router could not verify the latest EasyWRT release.', { error: up.check });
		st.check = up.check;
	}
}

function deliver(st, cfg, mono) {
	while (length(st.queue) && mono >= st.retry.at) {
		let item = st.queue[0], r = send(cfg.url, item, 'daemon');
		if (!r.ok && r.status) item.tries++;
		if (r.ok || item.tries >= MAX_TRIES) shift(st.queue);
		let delay = r.ok ? 0 : min(max(st.retry.delay * 2, RETRY_MIN), RETRY_MAX);
		st.retry = { at: r.ok ? 0 : mono + delay, delay };
		save_state(st);
	}
}

// The marker lives in /tmp: never follow a link or reuse another user's file.
function marker_on() {
	let st = fs.lstat(AP_ALERT_MARKER);

	if (st) return st.type == 'file' && st.uid == 0;
	let f = fs.open(AP_ALERT_MARKER, 'wx', 0o600);
	if (!f) return false;
	f.write('1\n');
	f.close();
	return true;
}

// One daemon cycle. Returns false when there is nothing to run for.
export function tick(now, mono) {
	let cfg = config();
	if (!cfg.enabled || !cfg.url) {
		fs.unlink(AP_ALERT_MARKER);
		return false;
	}
	// Tell the AP poller to keep its 15 s cadence while AP offline alerts are on.
	if (cfg.events.ap_offline) {
		marker_on();
	} else {
		fs.unlink(AP_ALERT_MARKER);
	}
	now ??= time();
	mono ??= uptime();
	let st = load_state();
	if (!st || st.url !== cfg.url) {
		save_state({ ...seed(filter(recent(), (e) => e.time <= now + 5), now), url: cfg.url });
		return true;
	}
	collect(st, cfg, now, mono);
	save_state(st);
	deliver(st, cfg, mono);
	return true;
};

// ---- RPC ----

export function status() {
	let cfg = config();
	return { ...cfg, has_secret: secret() != '', curl: !!fs.access(CURL, 'x'),
		queued: length(load_state()?.queue ?? []), last: read_json(LAST, 4096) };
};

export function save(args) {
	let url = args.url ?? '', token = args.secret ?? '', enabled = args.enabled === true;
	if (enabled && url === '') return { ok: false, error: 'url_required' };
	let bad = url === '' ? null : url_error(url);
	if (bad) return { ok: false, error: bad };
	if (token !== '' && !printable(token, 512)) return { ok: false, error: 'secret' };

	let was = config(), c = cursor();
	c.set(CONF, 'main', 'notify');
	c.set(CONF, 'main', 'enabled', enabled ? '1' : '0');
	c.set(CONF, 'main', 'url', url);
	for (let name in EVENTS) c.set(CONF, 'main', name, args[name] === true ? '1' : '0');
	let clear = args.clear_secret === true || origin(was.url) != origin(url);
	if (clear && fs.lstat(SECRET) && !fs.unlink(SECRET))
		return { ok: false, error: 'storage' };
	// Webhook paths often contain a key of their own.
	fs.chmod(CONFIG, 0o600);
	if (!c.commit(CONF)) return { ok: false, error: 'storage' };
	fs.chmod(CONFIG, 0o600);

	// Never expose a replacement token to the old URL on commit failure.
	if (token !== '' && !write_private(SECRET, token)) return { ok: false, error: 'storage' };

	// Turning notifications on starts from now, not from an old cursor.
	if (!enabled || !was.enabled || was.url != url) fs.unlink(STATE);
	for (let action in enabled ? [ 'enable', 'restart' ] : [ 'stop', 'disable' ])
		if (system([ INIT, action ]) != 0) return { ok: false, error: 'service' };
	return { ok: true, ...status() };
};

export function test() {
	let cfg = config();
	if (!cfg.url) return { ok: false, error: 'url_required' };
	return send(cfg.url, { event: 'test', severity: 'info', title: 'Test notification',
		message: 'EasyWRT can reach this webhook.', details: {}, time: time() }, 'test');
};
