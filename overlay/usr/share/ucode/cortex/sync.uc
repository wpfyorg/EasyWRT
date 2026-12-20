'use strict';
import * as fs from 'fs';
import { cloud } from 'cortex.cloud';

// The collector owns state.json. Never copy it wholesale: it also contains
// resolver offsets and local protection statistics. Everything here is volatile.
const dir = '/tmp/easywrt-activity';
const windowFile = dir + '/window.json';
const pending = dir + '/pending.json';
const statusFile = dir + '/sync.json';
const uuid = '/proc/sys/kernel/random/uuid';

function read(path) {
	try { return json(fs.readfile(path, 600000)); } catch (e) { return null; }
}
function write(path, obj) {
	let tmp = path + '.new', body = sprintf('%J', obj);
	fs.unlink(tmp);
	let f = fs.open(tmp, 'wx', 0o600);
	if (!f) return false;
	let n = f.write(body);
	f.close();
	if (n == length(body) && fs.rename(tmp, path)) return true;
	fs.unlink(tmp);
	return false;
}
function packet(counts, at, scope) {
	if (!counts?.total) return null;
	let window = read(windowFile);
	if (window?.since != counts.since) {
		window = { since: counts.since, id: trim(fs.readfile(uuid) || '') };
		if (!match(window.id, /^[a-f0-9-]{36}$/) || !write(windowFile, window)) die('window');
	}
	let base = { id: window.id, since: counts.since, at, dropped: counts.dropped };
	return scope === 'domains' ? { ...base, domains: counts.domains } :
		{ ...base, scope: 'totals', total: counts.total, domains: {} };
}

// Serialized by the preference lock, so an old destination cannot receive a
// new connection's queue. The window ID survives reconnects within this boot.
export function sync(action, counts, key, scope) {
	let st = fs.lstat(dir);
	if (st?.type != 'directory' || st.uid != fs.stat('/etc').uid || st.perm.group_write || st.perm.other_write)
		return action == 'status' ? { lastUpload: null, lastError: null } : { error: 'directory' };
	let status = read(statusFile);
	if (status?.key != key) status = { key, lastUpload: null, lastError: null };
	if (action == 'status') return { lastUpload: status.lastUpload, lastError: status.lastError };
	if (action == 'forget') {
		fs.unlink(statusFile);
		fs.unlink(pending);
		return { ok: true };
	}
	let now = time();
	if (action == 'seal') {
		let final = packet(counts, now, scope);
		if (!final) return { ok: true };
		// Keep only one closed window. An extended outage must not fill RAM.
		return { ok: write(pending, { key, snapshot: final }) };
	}
	if (action != 'sync') return { error: 'invalid' };
	let queue = read(pending);
	if (queue && (queue.key != key || now - queue.snapshot.at > 86400)) {
		fs.unlink(pending);
		queue = null;
	}
	let snapshot = queue?.snapshot || packet(counts, now, scope);
	// A closed window may have been queued before an administrator
	// narrowed the upload selection. Rebuild it rather than forwarding it.
	if (queue && scope !== 'domains' && snapshot.scope !== 'totals') {
		let total = 0;
		for (let host, count in snapshot.domains) total += count;
		snapshot = { id: snapshot.id, since: snapshot.since, at: snapshot.at,
			dropped: snapshot.dropped, total, scope: 'totals', domains: {} };
	}
	if (!snapshot) return { ok: true, idle: true };
	if (!queue && status.scope === scope && status.id == snapshot.id && status.total == counts.total && status.dropped == counts.dropped && !status.lastError)
		return { ok: true, idle: true };
	let result = cloud('upload', { snapshot });
	if (result.ok) {
		status.lastUpload = now;
		status.lastError = null;
		if (queue) fs.unlink(pending);
		else {
			status.scope = scope;
			status.id = snapshot.id;
			status.total = counts.total;
			status.dropped = counts.dropped;
		}
	} else status.lastError = result.error || 'upload';
	write(statusFile, status);
	return { ok: !!result.ok, pending: !!queue, error: status.lastError };
};
