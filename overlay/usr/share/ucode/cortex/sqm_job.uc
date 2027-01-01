// cortex.sqm_job: one-at-a-time background jobs for slow Smart Queue and
// Automatic speed writes, so rpcd never waits on service restarts.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';

const JOB_DIR = '/tmp/easywrt-sqm-jobs';
const JOB_FILE = JOB_DIR + '/job.json';
const JOB_HELPER = '/usr/libexec/easywrt-autorate-rpc';
const JOB_INIT = '/etc/init.d/easywrt-autorate-job';
const JOB_MAX = 65536;
const JOB_TIMEOUT = 120;
const OPS = [ 'autorate-apply', 'autorate-disable', 'autorate-recover',
	'sqm-apply', 'sqm-disable', 'sqm-recover' ];

function job_dir(create) {
	let st = fs.lstat(JOB_DIR);
	if (!st) {
		if (!create) return false;
		return !!(fs.mkdir(JOB_DIR, 0o700) && fs.chmod(JOB_DIR, 0o700));
	}
	return st.type == 'directory' && !(st.mode & 0o077);
}

function job_read() {
	if (!job_dir(false)) return null;
	let st = fs.lstat(JOB_FILE);
	if (!st || st.type != 'file' || st.nlink != 1 || (st.mode & 0o077)) return null;
	let raw = fs.readfile(JOB_FILE, JOB_MAX + 1);
	if (raw == null || length(raw) > JOB_MAX) return null;
	let job;
	try { job = json(raw); } catch (e) { return null; }
	return (type(job) == 'object' && job != null) ? job : null;
}

function job_write(job) {
	if (!job_dir(true)) return false;
	let path = JOB_FILE + '.tmp';
	let raw = sprintf('%J', job);
	if (length(raw) > JOB_MAX) return false;
	fs.unlink(path);
	if (fs.writefile(path, raw) !== length(raw)) return false;
	if (!fs.chmod(path, 0o600) || !fs.rename(path, JOB_FILE)) { fs.unlink(path); return false; }
	return true;
}

function job_lock(fn) {
	if (!job_dir(true)) return { ok: false, error: 'jobdir' };
	let lock = fs.open(JOB_DIR, 'r');
	if (!lock || !lock.lock('xn')) {
		if (lock) lock.close();
		return { ok: false, error: 'busy' };
	}
	let result;
	try { result = fn(); }
	catch (e) { result = { ok: false, error: 'job' }; }
	lock.close();
	return result;
}

function proc_alive(pid) {
	if (!(pid > 0)) return false;
	let raw = fs.readfile('/proc/' + pid + '/stat', 4096);
	if (raw != null) {
		let m = match(raw, /\) ([A-Z]) /);
		return !m || (m[1] != 'Z' && m[1] != 'X');
	}
	let p = fs.popen('kill -0 ' + pid + ' >/dev/null 2>&1', 'r');
	if (!p) return false;
	return p.close() == 0;
}

function current_pid() {
	let raw = fs.readfile('/proc/self/stat', 256);
	if (raw == null) return 0;
	return int(split(raw, ' ')[0], 10) || 0;
}

function job_public(job) {
	if (!job) return null;
	return {
		id: job.id, op: job.op, service: job.service, action: job.action,
		state: job.state, phase: job.phase ?? null,
		started: job.t0 ?? null, finished: job.t1 ?? null,
		result: job.result ?? null
	};
}

function job_running(job) {
	if (!job || (job.state != 'starting' && job.state != 'running')) return false;
	let pid = int(job.pid ?? 0, 10);
	if (pid > 0) return proc_alive(pid);
	return time() - (job.t0 ?? 0) < 10;
}

function job_reap(job) {
	if (!job) return null;
	if (job.state != 'starting' && job.state != 'running') return job;
	if (job_running(job)) return job;
	let pid = int(job.pid ?? 0, 10);
	let stale = (pid > 0) || (time() - (job.t0 ?? 0) >= 10);
	if (!stale) return job;
	job.state = 'failed';
	job.phase = 'done';
	job.t1 = time();
	job.result = { ok: false, error: 'failed', reason: 'The change did not finish. Check the router before retrying.' };
	job_write(job);
	return job;
}

export const job_status = function() {
	let job = job_reap(job_read());
	return { busy: job_running(job), job: job_public(job) };
};

export const job_claim = function() {
	let job = job_lock(() => {
		let job = job_read();
		if (!job || job.state != 'starting') return null;
		job.state = 'running';
		job.phase = 'applying';
		job.pid = current_pid();
		if (!job_write(job)) return null;
		return job;
	});
	return (job && job.state == 'running') ? job : null;
};

export const job_finish = function(id, result) {
	return job_lock(() => {
		let job = job_read();
		if (!job || job.id != id) return { ok: false, error: 'job' };
		let copy = {};
		if (type(result) == 'object' && result != null) {
			for (let k, v in result) if (k != 'status' && k != 'job') copy[k] = v;
		}
		job.result = copy;
		job.state = copy.ok ? 'done' : 'failed';
		job.phase = 'done';
		job.t1 = time();
		return job_write(job) ? { ok: true } : { ok: false, error: 'write' };
	});
};

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

export const launch_job = function(op, payload) {
	if (type(op) != 'string' || index(OPS, op) < 0)
		return { ok: false, error: 'invalid_action', reason: 'Unsupported Smart Queue action.' };
	if (type(payload) != 'object' || payload == null || type(payload) == 'array')
		return { ok: false, error: 'payload', reason: 'Invalid request.' };
	let raw = sprintf('%J', payload);
	if (length(raw) > JOB_MAX)
		return { ok: false, error: 'payload', reason: 'The request is too large.' };
	let result = job_lock(() => {
		let previous = job_reap(job_read());
		if (job_running(previous))
			return { ok: false, error: 'busy', reason: 'Another Smart Queue change is still running.', job: job_public(previous) };
		let job = {
			id: sprintf('%d-%s', time(), op),
			op: op, service: op == 'sqm-apply' || op == 'sqm-disable' || op == 'sqm-recover' ? 'sqm' : 'autorate',
			action: payload.action ?? null,
			options: payload,
			state: 'starting', phase: 'queued', pid: 0, t0: time(), t1: null, result: null
		};
		if (!job_write(job))
			return { ok: false, error: 'job', reason: 'Could not save the job.' };
		let started = false;
		if (fs.access(JOB_INIT, 'x')) {
			let p = fs.popen(shq(JOB_INIT) + ' start >/dev/null 2>&1', 'r');
			started = p ? p.close() == 0 : false;
		}
		if (!started && fs.access(JOB_HELPER, 'x')) {
			let p = fs.popen(shq(JOB_HELPER) + ' __job >/dev/null 2>&1 &', 'r');
			if (p) p.close();
			started = true;
		}
		if (!started) {
			job.state = 'failed';
			job.phase = 'done';
			job.t1 = time();
			job.result = { ok: false, error: 'failed', reason: 'The change could not be started.' };
			job_write(job);
			return { ok: false, error: 'failed', reason: job.result.reason, job: job_public(job) };
		}
		return { ok: true, pending: true, job: job_public(job_read()) };
	});
	return result;
};
