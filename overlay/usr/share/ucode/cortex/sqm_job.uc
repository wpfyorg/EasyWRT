// cortex.sqm_job: one-at-a-time background jobs for slow Smart Queue and
// Automatic speed writes, so rpcd never waits on service restarts.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';

const JOB_DIR = '/tmp/easywrt-sqm-jobs';
const JOB_UID = 0;
const JOB_FILE = JOB_DIR + '/job.json';
const JOB_HELPER = '/usr/libexec/easywrt-autorate-rpc';
const JOB_SERVICE = 'easywrt-sqm-job';
const JOB_MAX = 65536;
const OPKG_LOCK = '/var/lock/opkg.lock';
const APK_LOCK = '/lib/apk/db/lock';
const OPS = [ 'autorate-apply', 'autorate-disable', 'autorate-recover',
	'sqm-apply', 'sqm-disable', 'sqm-recover' ];

let tmp_seq = 0;
let id_seq = 0;

function job_dir(create) {
	let st = fs.lstat(JOB_DIR);
	if (!st) {
		if (!create) return false;
		return !!(fs.mkdir(JOB_DIR, 0o700) && fs.chmod(JOB_DIR, 0o700));
	}
	return st.type == 'directory' && st.uid == JOB_UID && !(st.mode & 0o077);
}

function current_pid() {
	let raw = fs.readfile('/proc/self/stat', 256);
	if (raw == null) return 0;
	return int(split(raw, ' ')[0], 10) || 0;
}

function proc_start(raw) {
	if (raw == null) return null;
	let m = match(raw, /\) ([A-Z]) (.*)/);
	if (!m) return null;
	let fields = split(m[2], ' ');
	return int(fields[18] ?? 0, 10) || null;
}

function current_start() {
	return proc_start(fs.readfile('/proc/self/stat', 512));
}

function proc_alive(pid, starttime) {
	if (!(pid > 0)) return false;
	let raw = fs.readfile('/proc/' + pid + '/stat', 4096);
	if (raw != null) {
		let m = match(raw, /\) ([A-Z]) /);
		if (!m || m[1] == 'Z' || m[1] == 'X') return false;
		if (starttime != null && starttime != 0)
			return proc_start(raw) == int(starttime, 10);
		return true;
	}
	if (starttime != null && starttime != 0) return false;
	let p = fs.popen('kill -0 ' + pid + ' >/dev/null 2>&1', 'r');
	if (!p) return false;
	return p.close() == 0;
}

function job_read() {
	if (!job_dir(false)) return null;
	let st = fs.lstat(JOB_FILE);
	if (!st || st.type != 'file' || st.uid != JOB_UID || st.nlink != 1 || (st.mode & 0o077)) return null;
	let raw = fs.readfile(JOB_FILE, JOB_MAX + 1);
	if (raw == null || length(raw) > JOB_MAX) return null;
	let job;
	try { job = json(raw); } catch (e) { return null; }
	return (type(job) == 'object' && job != null) ? job : null;
}

function job_write(job) {
	if (!job_dir(true)) return false;
	let path = JOB_FILE + '.tmp.' + current_pid() + '.' + (++tmp_seq);
	let raw = sprintf('%J', job);
	if (length(raw) > JOB_MAX) return false;
	fs.unlink(path);
	if (fs.writefile(path, raw) !== length(raw)) return false;
	let st = fs.lstat(path);
	if (!st || st.type != 'file' || st.uid != JOB_UID || st.nlink != 1 ||
	    !fs.chmod(path, 0o600) || !fs.rename(path, JOB_FILE)) { fs.unlink(path); return false; }
	return true;
}

function job_running(job) {
	if (!job || (job.state != 'starting' && job.state != 'running')) return false;
	let pid = int(job.pid ?? 0, 10);
	if (pid > 0) return proc_alive(pid, job.starttime);
	return time() - (job.t0 ?? 0) < 10;
}

function copy_result(result) {
	if (type(result) != 'object' || result == null) return null;
	let copy = {};
	for (let k, v in result) if (k != 'status' && k != 'job') copy[k] = v;
	return copy;
}

function stopped_result() {
	return { ok: false, error: 'stopped', reason: 'The change stopped before it finished. Check the router before retrying.' };
}

function effective_result(job) {
	if (!job) return null;
	if (job.state == 'done' || job.state == 'failed')
		return copy_result(job.result);
	if (job_running(job)) return null;
	return stopped_result();
}

function job_public(job) {
	if (!job) return null;
	let running = job_running(job);
	let result = effective_result(job);
	let state = running ? 'running' : (job.state == 'done' ? 'done' : 'failed');
	let phase = running ? (job.state == 'starting' || job.phase == 'queued' ? 'starting' : 'running') : 'finished';
	let t1 = running ? null : (job.t1 ?? null);
	let payload = type(job.options) == 'object' && job.options ? job.options : {};
	let opts = type(payload.options) == 'object' && payload.options ? payload.options : payload;
	let wan = type(opts.wan) == 'string' ? opts.wan : (type(result?.wan) == 'string' ? result.wan : null);
	return {
		id: job.id, op: job.op, service: job.service, action: job.action, wan: wan,
		state: state, done: !running, ok: running ? null : state == 'done',
		error: result?.error ?? null, reason: result?.reason ?? null,
		blockers: type(result?.blockers) == 'array' ? result.blockers : [],
		warnings: type(result?.warnings) == 'array' ? result.warnings : [],
		steps: type(result?.steps) == 'array' ? result.steps : [],
		phase: phase, t0: job.t0 ?? null, t1: t1,
		result: result
	};
}

function busy_result(previous) {
	let reason = 'Another Smart Queue change is still running.';
	return { ok: false, error: 'busy', reason: reason, blockers: [ reason ], job: job_public(previous) };
}

function job_reap_locked() {
	let job = job_read();
	if (!job) return null;
	if (job.state != 'starting' && job.state != 'running') return job;
	if (job_running(job)) return job;
	job.state = 'failed';
	job.phase = 'finished';
	job.t1 = time();
	job.result = stopped_result();
	job_write(job);
	return job;
}

function run_locked(lock, fn) {
	let result;
	try { result = fn(); }
	catch (e) { result = { ok: false, error: 'job' }; }
	lock.close();
	return result;
}

function job_lock(fn) {
	if (!job_dir(true)) return { ok: false, error: 'jobdir' };
	let lock = fs.open(JOB_DIR, 're');
	if (!lock || !lock.lock('xn')) {
		if (lock) lock.close();
		return busy_result(job_read());
	}
	return run_locked(lock, fn);
}

function job_lock_wait(fn) {
	if (!job_dir(true)) return { ok: false, error: 'jobdir' };
	let lock = null;
	for (let i = 0; i < 600; i++) {
		lock = fs.open(JOB_DIR, 're');
		if (lock && lock.lock('xn')) break;
		if (lock) lock.close();
		lock = null;
		let p = fs.popen('sleep 0.05 2>/dev/null || sleep 1', 'r');
		if (p) p.close();
	}
	if (!lock) return { ok: false, error: 'busy' };
	return run_locked(lock, fn);
}

function lock_busy(path) {
	let st = fs.lstat(path);
	if (!st) return false;
	if (st.type != 'file') return true;
	let f = null;
	try { f = fs.open(path, 'r'); } catch (e) { return true; }
	if (!f) return true;
	let acquired = false;
	try { acquired = f.lock('xn'); } catch (e) { acquired = false; }
	f.close();
	return !acquired;
}

function router_busy() {
	if (lock_busy(OPKG_LOCK) || lock_busy(APK_LOCK))
		return 'A package operation is still running. Wait for it to finish and try again.';
	let st = fs.lstat('/var/lock/easywrt-addons.lock');
	if (!st) return null;
	let owner = fs.readfile('/var/lock/easywrt-addons.lock/owner', 256);
	if (owner != null) {
		let m = match(owner, /^(addon|job):([^:\s]+)/);
		if (m && m[1] == 'addon') {
			let pid = int(m[2], 10);
			if (pid > 0 && proc_alive(pid))
				return 'An add-on operation is still running. Wait for it to finish and try again.';
			return null;
		}
		if (m && m[1] == 'job') {
			let raw = fs.readfile('/tmp/easywrt-update/job.json', JOB_MAX + 1);
			let up = null;
			try { up = raw ? json(raw) : null; } catch (e) { up = null; }
			if (up && up.id == m[2] && up.done !== true)
				return 'An EasyWRT update is still running. Wait for it to finish and try again.';
			return null;
		}
	}
	let now = time();
	let age = now - (st.mtime ?? now);
	if (age >= 0 && age <= 10)
		return 'Another add-on operation is still running. Wait for it to finish and try again.';
	return null;
}

export const job_status = function() {
	let job = null;
	if (job_dir(false)) {
		let lock = fs.open(JOB_DIR, 're');
		if (lock && lock.lock('xn')) {
			try { job = job_reap_locked(); }
			catch (e) { job = job_read(); }
			lock.close();
		} else {
			if (lock) lock.close();
			job = job_read();
		}
	}
	let running = job_running(job);
	return { busy: running, job: job_public(job) };
};

export const job_claim = function(expected_id) {
	return job_lock_wait(() => {
		let job = job_read();
		if (!job || job.state != 'starting') return null;
		if (expected_id != null && job.id != expected_id) return null;
		job.state = 'running';
		job.phase = 'running';
		job.pid = current_pid();
		job.starttime = current_start();
		if (!job_write(job)) return null;
		return job;
	});
};

export const job_finish = function(id, result) {
	return job_lock_wait(() => {
		let job = job_read();
		if (!job || job.id != id) return { ok: false, error: 'job' };
		let copy = copy_result(result) ?? { ok: false, error: 'failed' };
		job.result = copy;
		job.state = copy.ok ? 'done' : 'failed';
		job.phase = 'finished';
		job.t1 = time();
		return job_write(job) ? { ok: true } : { ok: false, error: 'write' };
	});
};

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function job_id() {
	let rand = '';
	try { rand = substr(trim(fs.readfile('/proc/sys/kernel/random/uuid', 64) ?? ''), 0, 8); } catch (e) {}
	if (!rand) {
		let c = clock(true);
		rand = sprintf('%d%d', c[1] ?? 0, ++id_seq);
	}
	return sprintf('j%d-%d-%s', time(), current_pid(), rand);
}

function start_runner(job) {
	let del = shq(sprintf('%J', { name: JOB_SERVICE }));
	let cmd = { name: JOB_SERVICE, instances: { run: { command: [ JOB_HELPER, '__job', job.id ] } } };
	let set = shq(sprintf('%J', cmd));
	let p = fs.popen('ubus call service delete ' + del + ' >/dev/null 2>&1', 'r');
	if (p) p.close();
	p = fs.popen('ubus call service set ' + set + ' >/dev/null 2>&1', 'r');
	return p ? p.close() == 0 : false;
}

export const launch_job = function(op, payload) {
	if (type(op) != 'string' || index(OPS, op) < 0)
		return { ok: false, error: 'invalid_action', reason: 'Unsupported Smart Queue action.' };
	if (type(payload) != 'object' || payload == null || type(payload) == 'array')
		return { ok: false, error: 'payload', reason: 'Invalid request.' };
	let raw = sprintf('%J', payload);
	if (length(raw) > JOB_MAX)
		return { ok: false, error: 'payload', reason: 'The request is too large.' };
	let external = router_busy();
	if (external) {
		let st = job_status();
		return { ok: false, error: 'busy', reason: external, blockers: [ external ], job: st.job };
	}
	let created = job_lock(() => {
		let previous = job_reap_locked();
		if (job_running(previous)) return busy_result(previous);
		let job = {
			id: job_id(),
			op: op, service: op == 'sqm-apply' || op == 'sqm-disable' || op == 'sqm-recover' ? 'sqm' : 'autorate',
			action: payload.action ?? null,
			options: payload,
			state: 'starting', phase: 'starting', pid: 0, t0: time(), t1: null, result: null
		};
		if (!job_write(job))
			return { ok: false, error: 'job', reason: 'Could not save the job.' };
		return { ok: true, job: job };
	});
	if (!created?.ok) {
		if (created?.error == 'busy' && !created.reason) return busy_result(job_read());
		return created;
	}
	if (!start_runner(created.job)) {
		let failed = job_lock(() => {
			let job = job_read();
			if (job && job.id == created.job.id && job.state == 'starting') {
				job.state = 'failed';
				job.phase = 'finished';
				job.t1 = time();
				job.result = { ok: false, error: 'failed', reason: 'The change could not be started.' };
				job_write(job);
			}
			return job_public(job);
		});
		return { ok: false, error: 'failed', reason: failed?.reason ?? 'The change could not be started.' };
	}
	return { ok: true, pending: true, job: job_public(job_read()) };
};
