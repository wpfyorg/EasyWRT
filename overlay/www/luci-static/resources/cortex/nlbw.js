'use strict';
'require baseclass';
'require rpc';
'require fs';
// Modified by EasyWRT on 2026-12-25; based on luci-cortex by dtechterminal.

/*
 * The bandwidth monitor (nlbwmon), as the Dashboard and Insights read it:
 * the nlbwmon-action helper of luci-app-nlbwmon (periods, download), its
 * protocol/port name list and the IP protocol numbers nlbwmon names. The
 * paths are also in the rpcd ACL (acl.d/luci-app-cortex.json).
 * Licensed to the public under the Apache License 2.0.
 */

const ACTION = '/usr/libexec/nlbwmon-action';
const PROTOCOLS = '/usr/share/nlbwmon/protocols';
const PNUM = { ICMP: 1, IGMP: 2, TCP: 6, UDP: 17, GRE: 47, ESP: 50, ICMPV6: 58, SCTP: 132 };

const callDependencies = rpc.declare({ object: 'easywrt', method: 'dependencies', params: [ 'pairing' ], expect: { '': {} }, reject: true });
const callFeatureReview = rpc.declare({ object: 'easywrt.addons', method: 'feature_review', params: [ 'feature' ], reject: true });
const callFeatureApply = rpc.declare({ object: 'easywrt.addons', method: 'feature_apply', params: [ 'feature', 'confirm' ], reject: true });
const callJobStatus = rpc.declare({ object: 'easywrt.addons', method: 'job_status', params: [ 'id' ], reject: true });
const callPeriods = rpc.declare({ object: 'file', method: 'exec', params: [ 'command', 'params' ], nobatch: true });

function cleanText(value) {
	return typeof value === 'string' ? value.trim() : '';
}

function textList(value) {
	return Array.isArray(value) ? value.map(cleanText).filter(Boolean) : [];
}

function isDenied(error) {
	const text = String(error?.message ?? error ?? '');
	return /denied|permission|not authori[sz]ed|unauthori[sz]ed|forbidden|-32002/i.test(text);
}

function isAbsent(error) {
	const text = String(error?.message ?? error ?? '');
	return /no such file|does not exist|enoent|not found/i.test(text);
}

const READ_TIMEOUT = 8000;
const READ_TIMEOUT_ERROR = 'Timed out reading traffic accounting data';

function withTimeout(promise, ms, message) {
	return new Promise((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			reject(new Error(message));
		}, ms > 0 ? ms : READ_TIMEOUT);
		Promise.resolve(promise).then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(error);
			}
		);
	});
}

function jobObject(raw) {
	if (!raw || typeof raw !== 'object') return null;
	const job = raw.job && typeof raw.job === 'object' ? raw.job : raw;
	if (!job || typeof job !== 'object') return null;
	const out = Object.assign({}, job);
	if (job.result && typeof job.result === 'object') Object.assign(out, job.result, { job });
	return out;
}

function jobDone(job) {
	return !!job && (job.done === true || [ 'done', 'completed', 'complete', 'failed', 'error' ].includes(job.status));
}

function jobProgress(job) {
	if (!job) return _('Installing packages…');
	const msg = cleanText(job.message) || cleanText(job.progress);
	if (msg) return msg;
	if (Array.isArray(job.steps) && job.steps.length) {
		const cur = job.steps.find((s) => s && (s.status === 'running' || s.status === 'pending')) || job.steps[job.steps.length - 1];
		if (cur && cleanText(cur.text)) return cleanText(cur.text);
	}
	if (typeof job.percent === 'number' && Number.isFinite(job.percent))
		return _('Installing packages… %d%%').format(Math.round(job.percent));
	return _('Installing packages…');
}

/* the protocols file ("<number> <port> <name>" lines) -> { 'number port': name } */
function parseNames(text) {
	const out = {};

	String(text || '').split('\n').forEach((l) => {
		const m = l.match(/^(\d+)\s+(\d+)\s+(.+)$/);
		if (m) out[`${m[1]} ${m[2]}`] = m[3].trim();
	});

	return out;
}

function permanentJobError(value) {
	return /^(?:not_found|invalid_id|invalid)$/i.test(cleanText(value));
}

function pollJob(id, onProgress, pollMs, timeout, statusRetries = 3) {
	const deadline = Date.now() + timeout;
	let failures = 0;
	const wait = () => new Promise((resolve) => setTimeout(resolve, pollMs));
	const retry = (reason, denied = false) => {
		if (!denied && failures < statusRetries) {
			failures++;
			return wait().then(() => true);
		}
		return Promise.resolve(false);
	};

	return (async () => {
		for (;;) {
			let raw;
			try { raw = await callJobStatus(id); }
			catch (e) {
				const denied = isDenied(e);
				if (await retry(String(e?.message ?? e ?? ''), denied)) continue;
				return { ok: false, denied, reason: denied ? _('Your account cannot check install progress.') :
					_('Could not check the install progress. Check the router connection.') };
			}
			if (raw && typeof raw === 'object' && raw.ok === false && !raw.job && raw.done !== true) {
				const reason = cleanText(raw.reason) || cleanText(raw.error);
				const denied = isDenied(reason);
				if (!permanentJobError(raw.error) && !permanentJobError(reason) && await retry(reason, denied)) continue;
				return { ok: false, denied, reason: reason || _('The router could not report the install result.') };
			}
			const job = jobObject(raw);
			if (!job) {
				if (await retry('missing')) continue;
				return { ok: false, reason: _('Could not read the install progress.') };
			}
			if (jobDone(job)) {
				if (job.ok === true) return { ok: true, job };
				const blockers = textList(job.blockers);
				const reason = cleanText(job.reason) || cleanText(raw?.reason) || blockers[0];
				return { ok: false, job, blockers, denied: isDenied(reason),
					reason: reason || _('The install did not finish.') };
			}
			if (onProgress) onProgress(job);
			if (Date.now() >= deadline)
				return { ok: false, timeout: true, reason: _('The install is still running. Reload this page to check the result.') };
			await wait();
		}
	})();
}

return baseclass.extend({
	ACTION, PROTOCOLS, PNUM, parseNames, jobProgress,

	/* nlbwmon-action ARGS... as JSON, or null */
	run(args, timeoutMs) {
		return this.runState(args, timeoutMs).then((res) => res.ok ? res.data : null);
	},
	retryMs: 1500,
	/* the same call with its failure kept, so permission errors are not lost.
	   The router answers 403 both for a missing permission and when its
	   permission check times out on a busy rpcd, so a refusal is retried
	   twice before it is reported as denied. */
	runState(args, timeoutMs = READ_TIMEOUT, retries = 2) {
		return this.answers(timeoutMs).then((ok) => {
			if (!ok) throw new Error(READ_TIMEOUT_ERROR);
			return withTimeout(fs.exec_direct(ACTION, args, 'json'), timeoutMs, READ_TIMEOUT_ERROR);
		}).then(
			(data) => data == null ? { ok: false, data: null, denied: false, absent: false, timeout: false, error: 'empty' } :
				{ ok: true, data, denied: false, absent: false, timeout: false, error: '' },
			(error) => {
				const text = String(error?.message ?? error ?? '');
				if (isDenied(error) && retries > 0)
					return new Promise((resolve) => setTimeout(resolve, this.retryMs)).then(() => this.runState(args, timeoutMs, retries - 1));
				return { ok: false, data: null, denied: isDenied(error), absent: isAbsent(error),
					timeout: text === READ_TIMEOUT_ERROR, error: text };
			}
		);
	},
	/* one small read over ubus at a time, shared by everything on the page */
	ask(timeoutMs = READ_TIMEOUT) {
		this.asking ??= Promise.resolve().then(() => callPeriods(ACTION, [ 'periods' ]))
			.finally(() => { this.asking = null; });
		return withTimeout(this.asking, timeoutMs, READ_TIMEOUT_ERROR);
	},
	/* exec_direct holds one of the router's three script slots for up to a
	   minute when nlbwmon hangs, which blocks every page. So only start it
	   when nlbwmon answers; any other failure is left to the real call. */
	answers(timeoutMs) {
		return this.ask(timeoutMs).then(() => true, (e) => String(e?.message) !== READ_TIMEOUT_ERROR);
	},
	periods(timeoutMs) {
		return this.ask(timeoutMs).then((res) => res?.code === 0 ? JSON.parse(res.stdout) : null).catch(() => null);
	},
	periodsState(timeoutMs) { return this.runState([ 'periods' ], timeoutMs); },
	/* the protocols file: absent, denied and empty stay distinct */
	namesState(timeoutMs = READ_TIMEOUT) {
		return Promise.resolve().then(() => withTimeout(fs.read(PROTOCOLS), timeoutMs, READ_TIMEOUT_ERROR)).then((text) => {
			const data = parseNames(text);
			const empty = !Object.keys(data).length;
			return { ok: true, data, state: empty ? 'empty' : 'ok', empty, denied: false, absent: false, timeout: false, error: '' };
		}, (error) => {
			const denied = isDenied(error), absent = isAbsent(error), text = String(error?.message ?? error ?? '');
			return { ok: false, data: {}, state: denied ? 'denied' : absent ? 'absent' : 'unavailable',
				empty: false, denied, absent, timeout: text === READ_TIMEOUT_ERROR, error: text };
		});
	},
	/* the name map of the protocols file, with its state kept off the map */
	names() {
		return this.namesState().then((res) => {
			const map = res.data || {};
			[ [ 'state', res.state ], [ 'ok', res.ok ], [ 'denied', res.denied ], [ 'absent', res.absent ],
				[ 'timeout', res.timeout ], [ 'error', res.error ] ]
				.forEach(([ key, value ]) => Object.defineProperty(map, key, { value, enumerable: false }));
			return map;
		});
	},
	/* an app's key in that map: a protocol (name or number) and a port */
	key: (proto, port) => `${PNUM[String(proto).toUpperCase()] ?? proto} ${port}`,

	dependencies() {
		return Promise.resolve().then(() => withTimeout(callDependencies(false), READ_TIMEOUT, READ_TIMEOUT_ERROR)).then(
			(raw) => ({ ok: true, missing: raw && typeof raw.missing === 'object' && raw.missing ? raw.missing : {} }),
			(error) => ({ ok: false, denied: isDenied(error), timeout: String(error?.message ?? error ?? '') === READ_TIMEOUT_ERROR, missing: {} })
		);
	},

	reviewFeature(feature) {
		return Promise.resolve().then(() => withTimeout(callFeatureReview(feature), READ_TIMEOUT, READ_TIMEOUT_ERROR)).then((raw) => {
			if (!raw || typeof raw !== 'object')
				return { ok: false, denied: false, review: null, reason: _('Could not check the install requirements.') };
			const blockers = textList(raw.blockers);
			const reason = cleanText(raw.reason) || blockers[0];
			return { ok: raw.ok !== false, denied: isDenied(reason) || isDenied(raw.error), review: raw,
				reason: reason || (raw.ok === false ? _('This install is not available on this router.') : '') };
		}, (error) => {
			const denied = isDenied(error);
			return { ok: false, denied, review: null, reason: denied ? _('Your account cannot install packages.') :
				_('Could not check the install requirements. Check the router connection and try again.') };
		});
	},

	applyFeature(feature, opts = {}) {
		const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
		const pollMs = opts.pollMs ?? 1000;
		const timeout = opts.timeout ?? 120000;

		return Promise.resolve().then(() => callFeatureApply(feature, true)).then((raw) => {
			if (!raw || typeof raw !== 'object')
				return { ok: false, reason: _('The install request failed.') };
			if (raw.ok !== true) {
				const blockers = textList(raw.blockers);
				const reason = cleanText(raw.reason) || blockers[0] || cleanText(raw.error);
				return { ok: false, blockers, denied: isDenied(reason) || isDenied(raw.error),
					reason: reason || _('The install request was refused.') };
			}
			if (raw.accepted === true && raw.job && typeof raw.job === 'object' && cleanText(raw.job.id))
				return pollJob(cleanText(raw.job.id), onProgress, pollMs, timeout);
			return { ok: true, job: raw.job || null };
		}, (error) => {
			const denied = isDenied(error);
			return { ok: false, denied, reason: denied ? _('Your account cannot install packages.') :
				_('The install request failed. Check the router connection and try again.') };
		});
	}
});
