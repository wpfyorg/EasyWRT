#!/usr/bin/ucode
'use strict';
import * as fs from 'fs';

const marker = '/etc/easywrt-activity/enabled';
const dir = '/tmp/easywrt-activity';
const file = dir + '/state.json';
const limit = 2000;

// Router lookups usually arrive on loopback, but dnsmasq can also see
// an interface address. Match exact addresses, never subnets or domains.
let own = {}, refreshed = null;
function router_address(addr) {
	let now = time();
	if (refreshed == null || now < refreshed || now - refreshed >= 10) {
		refreshed = now;
		let next = {}, line;
		let p = fs.popen('ip addr show', 'r');
		if (p) {
			while ((line = p.read('line')) != null) {
				let m = match(line, /^\s*inet6?\s+([0-9a-fA-F:.]+)(\/|\s)/);
				if (m && iptoarr(m[1])) next[arrtoip(iptoarr(m[1]))] = true;
			}
			if (p.close() == 0) own = next;
		}
	}
	return own[arrtoip(addr)];
}

function local_client(addr) {
	let a = iptoarr(addr);
	if (a && router_address(a)) return false;
	if (length(a) == 4)
		return a[0] == 10 || (a[0] == 172 && a[1] >= 16 && a[1] <= 31) ||
			(a[0] == 192 && a[1] == 168) || (a[0] == 169 && a[1] == 254);
	return length(a) == 16 && ((a[0] & 254) == 252 || (a[0] == 254 && (a[1] & 192) == 128));
}

function domain(name) {
	if (length(name) > 253 || !match(name, /^[a-z0-9.-]+$/) ||
	    match(name, /\.(arpa|lan|local|localhost|localdomain|home|internal|invalid|test|onion)$/)) return false;
	let labels = split(name, '.');
	if (length(labels) < 2 || !match(labels[-1], /^[a-z]/)) return false;
	for (let label in labels)
		if (!length(label) || length(label) > 63 || substr(label, 0, 1) == '-' || substr(label, -1) == '-') return false;
	return true;
}

function source() {
	if (fs.lstat(marker)?.type != 'file') return null;
	return trim(fs.readfile(marker, 32) || '');
}
function active() {
	let s = source();
	return s == 'dnsmasq' || s == '';
}
if (!active()) exit(0);
fs.mkdir(dir, 0o700);
let mstat = fs.lstat(marker);
if (!mstat || mstat.type != 'file') exit(0);
if (fs.lstat(dir)?.type != 'directory' || fs.stat(dir).uid != mstat.uid || !fs.chmod(dir, 0o700))
	exit(1);

const storage = '/usr/libexec/easywrt-storage.uc';
const preference = '/etc/easywrt-activity/storage.json';
function storage_ready() { return !!fs.access(storage, 'x'); }
if (fs.access(preference) && storage_ready()) system([storage, 'restore']);
let nextSave = time() + 60;
let state = { since: time(), domains: {}, total: 0, dropped: 0 };
let size = 0, dirty = true, stopping = false;
try {
	let prev = json(fs.readfile(file, 600000));
	if (type(prev.domains) == 'object' && type(prev.since) == 'int' && type(prev.dropped) == 'int') {
		state.since = prev.since;
		state.dropped = prev.dropped;
		for (let host, n in prev.domains) {
			if (size >= limit) break;
			if (domain(host) && type(n) == 'int' && n > 0) {
				state.domains[host] = n;
				state.total += n;
				size++;
			}
		}
	}
} catch (e) {}

function snapshot() {
	state.ts = time();
	let tmp = file + '.new', data = sprintf('%J', state);
	fs.unlink(tmp);
	if (fs.writefile(tmp, data) == length(data) && fs.chmod(tmp, 0o600) && fs.access(marker) && fs.rename(tmp, file))
		dirty = false;
	else
		fs.unlink(tmp);
}

function count(line) {
	let m = match(line, /(^|\s)dnsmasq\[[0-9]+\]: ([0-9]+ [^ ]+ )?query\[(A|AAAA|HTTPS)\] ([^ ]+) from ([0-9a-fA-F:.]+)\s*$/);
	if (!m || !local_client(m[5])) return;
	let host = lc(replace(m[4], /\.$/, ''));
	if (!domain(host)) return;
	dirty = true;
	if (state.domains[host] == null) {
		if (size >= limit) {
			state.dropped++;
			return;
		}
		state.domains[host] = 0;
		size++;
	}
	state.domains[host]++;
	state.total++;
}

signal('TERM', () => { stopping = true; });
signal('INT', () => { stopping = true; });
// OpenWrt 24.10 and 25.12 ubox send explicit lines=0 with -f, so
// logd skips its ring buffer on every connection. Blank
// heartbeats wake the blocking line reader even on an idle network.
const stream = fs.popen(`
	echo $$
	logread -f -l 0 &
	reader=$!
	trap 'kill $reader 2>/dev/null; exit' TERM PIPE
	while kill -0 $reader 2>/dev/null; do
		sleep 2
		echo || break
	done
	kill $reader 2>/dev/null
	wait $reader
`, 'r');
let pid = int(stream.read('line'));
if (!(pid > 1)) exit(1);
snapshot();
let line;
while (!stopping && (line = stream.read('line')) != null) {
	if (index(line, 'query[') >= 0) count(line);
	if (time() - state.ts >= 10 || time() < state.ts) {
		if (!active()) break;
		if (time() - state.since >= 86400 || time() < state.since - 60) {
			if (fs.access('/etc/easywrt-cloud/config.json') && storage_ready()) {
				snapshot();
				system([storage, 'seal']);
			}
			state = { since: time(), domains: {}, total: 0, dropped: 0 };
			size = 0;
		}
		snapshot();
		if (time() >= nextSave) {
			if (fs.access(preference) && storage_ready()) system([storage, 'checkpoint']);
			nextSave = time() + 3600;
		}
	}
}
if (line != null || stopping) system(['kill', '' + pid]);
if (!active()) fs.unlink(file);
else if (dirty) snapshot();
stream.close();
