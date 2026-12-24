#!/usr/bin/ucode
'use strict';
import * as fs from 'fs';

// Only consume an existing local AdGuard Home log. The checkpoint contains
// counts and file offsets, never DNS answers, client addresses or IDs.
const src = '/tmp/lib/adguardhome/data/querylog.json';
const marker = '/etc/easywrt-activity/enabled';
const dir = '/tmp/easywrt-activity';
const path = dir + '/state.json';
let stopping = false;
signal('TERM', () => { stopping = true; });
signal('INT', () => { stopping = true; });
function active() {
	if (fs.lstat(marker)?.type != 'file') return false;
	return trim(fs.readfile(marker, 32) || '') == 'adguard';
}
if (!active()) exit(0);
fs.mkdir(dir, 0o700);
if (fs.lstat(dir)?.type != 'directory' || fs.stat(dir).uid != fs.stat(marker).uid || !fs.chmod(dir, 0o700)) exit(1);
const storage = '/usr/libexec/easywrt-storage.uc';
const preference = '/etc/easywrt-activity/storage.json';
function storage_ready() { return !!fs.access(storage, 'x'); }
if (fs.access(preference) && storage_ready()) system([storage, 'restore']);
let nextSave = time() + 60;
let state = { since: time(), total: 0, dropped: 0, domains: {}, position: 0 };
try {
	let prev = json(fs.readfile(path, 600000));
	if (type(prev.position) == 'int' && type(prev.domains) == 'object' && type(prev.since) == 'int') state = prev;
} catch (e) {}

// A separate aggregate window avoids mixing totals from older checkpoints
// (which deliberately contain neither blocked queries nor client information).
function resetStats() {
	state.guard = { since: time(), queries: 0, blocked: 0 };
}
if (type(state.guard) != 'object') resetStats();

function domain(name) {
	if (length(name) > 253 || !match(name, /^[a-z0-9.-]+$/) ||
	    match(name, /\.(arpa|lan|local|localhost|localdomain|home|internal|invalid|test|onion)$/)) return false;
	let labels = split(name, '.');
	if (length(labels) < 2 || !match(labels[-1], /^[a-z]/)) return false;
	for (let label in labels)
		if (!length(label) || length(label) > 63 || substr(label, 0, 1) == '-' || substr(label, -1) == '-') return false;
	return true;
}

function ingest(line) {
	if (!length(line) || length(line) > 65536) return;
	let r = json(line);
	if (type(r.QH) != 'string' || type(r.QT) != 'string') return;
	// Count all resolver records in the protection widget, not just A/AAAA.
	if (!state.guard.queries && type(r.T) == 'string') {
		let when = match(r.T, /^(\d+)-(\d+)-(\d+)T(\d+):(\d+):(\d+)(\.[0-9]+)?Z$/);
		if (when) state.guard.since = timegm({ year: +when[1], mon: +when[2], mday: +when[3], hour: +when[4], min: +when[5], sec: +when[6] });
	}
	state.guard.queries++;
	if (r.Result?.IsFiltered) { state.guard.blocked++; return; }
	// Loopback requests include latency targets. Do not suppress the same
	// hostname from a LAN client, or add exceptions to AdGuard's rules.
	if (!match(r.QT, /^(A|AAAA|HTTPS)$/) || match(r.IP || '', /^(::1|(::ffff:)?127\.\d+\.\d+\.\d+)$/)) return;
	let host = lc(replace(r.QH, /\.$/, ''));
	if (!domain(host)) return;
	if (!state.total && type(r.T) == 'string') {
		let m = match(r.T, /^(\d+)-(\d+)-(\d+)T(\d+):(\d+):(\d+)(\.[0-9]+)?Z$/);
		if (m) state.since = timegm({ year: +m[1], mon: +m[2], mday: +m[3], hour: +m[4], min: +m[5], sec: +m[6] });
	}
	if (!state.domains[host] && length(state.domains) >= 2000) { state.dropped++; return; }
	state.domains[host] = (state.domains[host] || 0) + 1;
	state.total++;
}

function update() {
	let st = fs.lstat(src);
	state.unavailable = true;
	if (st?.type != 'file') return;
	let f = fs.open(src, 'r');
	if (!f) return;
	state.unavailable = false;
	if (st.inode != state.inode || st.size < state.position) {
		state.inode = st.inode;
		state.position = 0;
	}
	if (fs.access(dir + '/skip')) {
		state.position = st.size;
		fs.unlink(dir + '/skip');
	}
	// Bound a cold start or backlog to 4 MiB. Keep incomplete lines for the next pass.
	let offset = state.position;
	if (st.size - offset > 4194304) { offset = st.size - 4194304; state.partial = true; }
	if (!f.seek(offset)) { f.close(); state.unavailable = true; return; }
	let tail = '', consumed = offset, skip = offset != state.position;
	for (let i = 0; i < 256 && !stopping; i++) {
		let chunk = f.read(16384);
		if (!length(chunk)) break;
		consumed += length(chunk);
		let lines = split(tail + chunk, '\n');
		tail = pop(lines);
		for (let line in lines) {
			if (skip) { skip = false; continue; }
			try { ingest(line); } catch (e) {}
		}
		state.position = consumed - length(tail);
		if (length(tail) > 65536) { skip = true; tail = ''; }
	}
	state.updated = st.mtime;
	f.close();
}
while (!stopping && active()) {
	if (time() - state.since >= 86400 || state.since > time() + 60) {
		if (fs.access('/etc/easywrt-cloud/config.json') && storage_ready()) system([storage, 'seal']);
		state.since = time(); state.total = 0; state.domains = {}; state.dropped = 0; state.partial = false; resetStats();
	}
	update();
	state.ts = time();
	let tmp = path + '.new', data = sprintf('%J', state);
	fs.unlink(tmp);
	if (fs.writefile(tmp, data) == length(data) && fs.chmod(tmp, 0o600) && active()) fs.rename(tmp, path);
	else fs.unlink(tmp);
	if (time() >= nextSave) {
		if (fs.access(preference) && storage_ready()) system([storage, 'checkpoint']);
		nextSave = time() + 3600;
	}
	for (let i = 0; i < 10 && !stopping; i++) sleep(1000);
}
