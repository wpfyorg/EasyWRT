const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const UCODE_DIR = (() => {
	const work = path.join(ROOT, '.work');
	if (!fs.existsSync(work)) return null;
	for (const name of fs.readdirSync(work).filter((n) => /^ctest/.test(n)).sort().reverse()) {
		const dir = path.join(work, name);
		if (fs.existsSync(path.join(dir, 'ucode')) && fs.existsSync(path.join(dir, 'fs.so'))) return dir;
	}
	return null;
})();

function ucodeJobView(raw) {
	assert.ok(UCODE_DIR, 'ucode test build unavailable');
	const source = `
import * as upd from 'cortex.update';
import * as fs from 'fs';
let raw = json(fs.readfile('/dev/stdin') ?? '');
print(sprintf('%J\\n', upd.job_view({}, raw)));
`;
	const r = spawnSync(path.join(UCODE_DIR, 'ucode'), [
		'-L', path.join(UCODE_DIR, '*.so'),
		'-L', path.join(ROOT, 'overlay/usr/share/ucode/*.uc'),
		'-e', source
	], { input: JSON.stringify(raw), encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr || r.stdout);
	return JSON.parse(r.stdout);
}

const tick = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise(setImmediate); };

function setup(status, handlers = {}, opts = {}) {
	const { window } = new JSDOM('', { url: 'https://router.test/management', runScripts: 'outside-only' });
	const { document } = window;
	window.HTMLElement.prototype.scrollIntoView = () => {};
	window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
	function E(tag, attrs, children = []) {
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (typeof val === 'function') el.addEventListener(key, val);
			else if (val != null) el.setAttribute(key, val);
		}
		const add = (item) => {
			if (item == null || item === false) return;
			if (Array.isArray(item)) return item.forEach(add);
			if (item instanceof window.Node) return el.appendChild(item);
			el.appendChild(document.createTextNode(String(item)));
		};
		add(children);
		return el;
	}
	const modal = document.createElement('dialog');
	const calls = [];
	const ui = {
		addNotification: (_, node) => document.body.append(node),
		showModal: (title, children) => { modal.replaceChildren(title, ...children); document.body.append(modal); },
		hideModal: () => modal.remove(),
		menu: { load: async () => ({ children: { admin: { children: { settings: { children: {
			management: { satisfied: true, readonly: opts.readOnly === true },
			onboarding: { satisfied: true, readonly: false },
			wifi: { satisfied: true, readonly: false }
		} } } } } }), flushCache: () => {} }
	};
	const env = {
		E, _: s => s, view: { extend: x => x },
		rpc: {
			declare: ({ method }) => {
				if (method === 'set_settings') return handlers.isp || null;
				if (method === 'status') return handlers.status || (async () => { calls.push('status'); return status; });
				if (method === 'check') return handlers.check || (async () => { calls.push('check'); return status; });
				if (method === 'install') return handlers.install || (async () => { calls.push('install'); return { ok: true, job: { id: 'r1', from: '1.1.0-r18', to: '1.1.0-r19', done: false, steps: [] } }; });
				if (method === 'set_auto') return handlers.auto || (async (enabled) => { calls.push(['auto', enabled]); return { ok: true, enabled }; });
				if (method === 'mode_apply') return async () => ({ ok: false, error: 'unavailable' });
				return null;
			},
			getSessionID: () => 'test-session'
		},
		ui,
		baseclass: { extend: x => x.__init__ ? Object.assign(function (...args) { x.__init__.apply(this, args); }, { prototype: x }) : x },
		dom: { content: (el, children) => el.replaceChildren(...[children].flat()) },
		data: { icon: () => '', store: () => null, fmtBytes: n => `${n} B` },
		uci: { sections: () => [], get: () => null },
		L: { env: { cgi_base: '/cgi-bin' }, resolveDefault: (p, fallback) => p.catch(() => fallback), url: s => '/' + s, toArray: value => value ?? [] },
		requestAnimationFrame: fn => window.queueMicrotask(() => { if (window.document) fn(); })
	};
	const load = name => window.Function(...Object.keys(env), fs.readFileSync(`overlay/www/luci-static/resources/${name}.js`, 'utf8'))(...Object.values(env));
	env.set = load('cortex/set');
	const view = load('view/cortex/set/management');
	document.body.append(view.render([ null, null, {}, [], {}, {}, null, {}, status, true, true,
		{ mode: 'core', capabilities: {}, packages: [] }, opts.readOnly !== true ]));
	return { window, document, view, modal, calls, close: () => { if (view.upd.poll) clearTimeout(view.upd.poll); window.close(); } };
}

const baseStatus = (over = {}) => ({
	schema: 1, current: '1.1.0-r18', latest: '1.1.0-r19', newer: true,
	status: 'ok', error: null, checked: 100, tried: 100, auto: true, key_configured: true,
	notes: [], more: 0, job: null, can_install: false, why: 'interrupted', ...over
});

test('interrupted update shows why, requires explicit restore confirmation and follows recovery progress', async (t) => {
	let status = baseStatus();
	const h = setup(status, {
		install: async () => {
			h.calls.push('install');
			status = baseStatus({ job: { id: 'r1', recovery: true, from: '1.1.0-r18', to: '1.1.0-r19', done: false,
				steps: [ { id: 'recovery', text: 'Restore 1.1.0-r18 after an interrupted update', status: 'running' } ] } });
			return { ok: true, job: status.job };
		},
		status: async () => { h.calls.push('status'); return status; }
	});
	t.after(h.close);
	let sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Update interrupted/);
	assert.match(sec.textContent, /An update was interrupted\. Restore the previous version before updating again\./);
	const restore = [...sec.querySelectorAll('button')].find((b) => b.textContent === 'Restore previous version');
	assert.ok(restore);
	assert.equal(h.calls.filter((c) => c === 'install').length, 0, 'no automatic mutation on render');
	restore.click();
	assert.match(h.modal.textContent, /Restore the previous version\?/);
	assert.match(h.modal.textContent, /1\.1\.0-r18/);
	const confirm = [...h.modal.querySelectorAll('button')].find((b) => b.textContent === 'Restore previous version');
	confirm.click();
	await tick();
	assert.equal(h.calls.filter((c) => c === 'install').length, 1);
	sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Restoring 1\.1\.0-r18…/);
	assert.match(sec.textContent, /Restore 1\.1\.0-r18 after an interrupted update/);
	assert.ok(h.view.upd.poll);

	status = baseStatus({ current: '1.1.0-r18', newer: false, why: null, can_install: false,
		job: { id: 'r1', recovery: true, from: '1.1.0-r18', to: '1.1.0-r19', done: true, ok: true,
			steps: [ { id: 'recovery', text: 'Restore 1.1.0-r18 after an interrupted update', status: 'ok' } ] } });
	await h.view.refreshUpdates();
	sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Restored 1\.1\.0-r18/);
	assert.match(sec.textContent, /Reload the page to use the restored version/);
	h.close();
});

test('read-only sessions see interrupted state and copy without restore or other update mutations', (t) => {
	const h = setup(baseStatus(), {}, { readOnly: true });
	t.after(h.close);
	const sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Update interrupted/);
	assert.match(sec.textContent, /Restore the previous version before updating again\./);
	assert.match(sec.textContent, /Restoring a version requires administrator write access\./);
	assert.equal([...sec.querySelectorAll('button')].some((b) => b.textContent === 'Restore previous version'), false);
	assert.equal(sec.querySelector('input[role=switch]'), null);
	assert.equal([...sec.querySelectorAll('button')].some((b) => /Check now|Update now/.test(b.textContent)), false);
	assert.equal(h.calls.filter((c) => c === 'install' || c === 'check').length, 0);
});

test('split_update, split_mismatch and rollback_failed show specific status and error copy', (t) => {
	const splitUpdate = setup(baseStatus({ why: 'split_update', can_install: false }));
	t.after(splitUpdate.close);
	const a = splitUpdate.document.querySelector('[data-sec="updates"]');
	assert.match(a.textContent, /cannot update the installed package set directly/);
	assert.equal([...a.querySelectorAll('button')].some((b) => b.textContent === 'Restore previous version'), false);

	const splitMismatch = setup(baseStatus({ why: 'split_mismatch', can_install: false }));
	t.after(splitMismatch.close);
	assert.match(splitMismatch.document.querySelector('[data-sec="updates"]').textContent, /installed EasyWRT packages are from different versions/);

	const rollback = setup(baseStatus({ why: null, can_install: false, job: { id: 'u1', from: '1.1.0-r18', to: '1.1.0-r19',
		done: true, ok: false, error: 'rollback_failed', steps: [ { id: 'rollback', text: 'Restore 1.1.0-r18', status: 'failed' } ] } }));
	t.after(rollback.close);
	const r = rollback.document.querySelector('[data-sec="updates"]');
	assert.match(r.textContent, /The previous version could not be restored\. The router needs attention before another update\./);
	assert.match(r.textContent, /Restore 1\.1\.0-r18/);
});

test('failed restore reports the error honestly and never claims success', async (t) => {
	let status = baseStatus();
	const h = setup(status, {
		install: async () => ({ ok: false, error: 'recovery', job: null }),
		status: async () => status
	});
	t.after(h.close);
	const restore = [...h.document.querySelectorAll('[data-sec="updates"] button')].find((b) => b.textContent === 'Restore previous version');
	restore.click();
	const confirm = [...h.modal.querySelectorAll('button')].find((b) => b.textContent === 'Restore previous version');
	confirm.click();
	await tick();
	const sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /The previous version could not be restored\. Check the router before trying again\./);
	assert.doesNotMatch(sec.textContent, /Restored 1\.1\.0-r18/);
});

test('interrupted partial update confirmation names the previous version, not the partially installed one', (t) => {
	const h = setup(baseStatus({ current: '1.1.0-r19', newer: false, why: 'interrupted', can_install: false,
		job: { id: 'u1', from: '1.1.0-r18', to: '1.1.0-r19', done: true, ok: false, error: 'stopped', steps: [] } }));
	t.after(h.close);
	const sec = h.document.querySelector('[data-sec="updates"]');
	const restore = [...sec.querySelectorAll('button')].find((b) => b.textContent === 'Restore previous version');
	assert.ok(restore);
	restore.click();
	assert.match(h.modal.textContent, /Restore the previous version\?/);
	assert.match(h.modal.textContent, /restored to 1\.1\.0-r18/);
	assert.doesNotMatch(h.modal.textContent, /restored to 1\.1\.0-r19/);
	h.close();
});

test('cleanup failure after a successful update keeps the target and offers safe cleanup retry', async (t) => {
	if (!UCODE_DIR) return t.skip('ucode test build unavailable');
	const now = Math.floor(Date.now() / 1000);
	const cleanupRaw = { schema: 1, id: 'u1', from: '1.1.0-r18', to: '1.1.0-r19', t0: now, t1: now,
		done: true, ok: false, error: 'cleanup_failed',
		reason: 'The new version is installed, but its temporary update files could not be removed. Retry cleanup to finish.',
		steps: [
			{ id: 'install', text: 'Install 1.1.0-r19', status: 'ok' },
			{ id: 'health', text: 'Check EasyWRT health', status: 'ok' }
		] };
	const cleanupJob = ucodeJobView(cleanupRaw);
	assert.equal(cleanupJob.ok, false);
	assert.equal(cleanupJob.error, 'cleanup_failed');
	let status = baseStatus({ current: '1.1.0-r19', latest: '1.1.0-r19', newer: false,
		why: 'cleanup_pending', can_install: false, job: cleanupJob });
	const readOnly = setup(status, {}, { readOnly: true });
	t.after(readOnly.close);
	let sec = readOnly.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Updated to 1\.1\.0-r19; cleanup needed/);
	assert.match(sec.textContent, /Temporary update files could not be removed\. Retry cleanup to finish\./);
	assert.match(sec.textContent, /Finishing update cleanup requires administrator write access/);
	assert.equal([...sec.querySelectorAll('button')].some((b) => /Retry cleanup|Restore previous version/.test(b.textContent)), false);
	readOnly.close();

	const h = setup(status, {
		install: async () => {
			h.calls.push('install');
			const runningRaw = Object.assign({}, cleanupRaw, { id: 'r1', t0: now, t1: undefined, done: false, ok: null,
				recovery: true, cleanup: true,
				steps: [ { id: 'recovery', text: 'Finish update cleanup', status: 'running' } ] });
			status = baseStatus({ current: '1.1.0-r19', latest: '1.1.0-r19', newer: false,
				why: 'running', can_install: false, job: ucodeJobView(runningRaw) });
			return { ok: true, job: status.job };
		},
		status: async () => { h.calls.push('status'); return status; }
	});
	t.after(h.close);
	sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Updated to 1\.1\.0-r19; cleanup needed/);
	assert.doesNotMatch(sec.textContent, /Update interrupted|Restore previous version|The update to 1\.1\.0-r19 did not finish/);
	assert.ok(sec.querySelector('button[class="btn cbi-button-action"]'));
	const retry = [...sec.querySelectorAll('button')].find((b) => b.textContent === 'Retry cleanup');
	assert.ok(retry);
	retry.click();
	await tick(6);
	assert.equal(h.calls.filter((c) => c === 'install').length, 1);
	sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Finishing update cleanup…/);
	assert.match(sec.textContent, /Finish update cleanup/);
	assert.doesNotMatch(sec.textContent, /Restoring 1\.1\.0-r18/);

	const keptRaw = { schema: 1, id: 'r1', from: '1.1.0-r18', to: '1.1.0-r19', t0: now, t1: now,
		done: true, ok: true, recovered: true, rolled_back: false, unchanged: true,
		recovery: true, cleanup: true,
		steps: [ { id: 'recovery', text: 'Keep 1.1.0-r19 after an interrupted update',
			detail: 'The new version is already installed and passed the health check.', status: 'ok' } ] };
	const keptJob = ucodeJobView(keptRaw);
	assert.equal(keptJob.cleanup, true);
	status = baseStatus({ current: '1.1.0-r19', latest: '1.1.0-r19', newer: false,
		why: null, can_install: false, job: keptJob });
	await h.view.refreshUpdates();
	sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Updated to 1\.1\.0-r19/);
	assert.match(sec.textContent, /Reload the page to use the new version/);
	assert.doesNotMatch(sec.textContent, /Restored 1\.1\.0-r19|Restore previous version|Retry cleanup/);
	h.close();

	const restoredRaw = { schema: 1, id: 'u2', from: '1.1.0-r18', to: '1.1.0-r19', t0: now, t1: now,
		done: true, ok: false, rolled_back: true, error: 'recovery_cleanup',
		reason: 'Restored 1.1.0-r18, but its temporary update files could not be removed. Retry cleanup to finish.',
		steps: [ { id: 'rollback', text: 'Restore 1.1.0-r18', status: 'ok' } ] };
	const restored = setup(baseStatus({ current: '1.1.0-r18', latest: '1.1.0-r19', newer: true,
		why: 'cleanup_pending', can_install: false, job: ucodeJobView(restoredRaw) }));
	t.after(restored.close);
	sec = restored.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Restored 1\.1\.0-r18; cleanup needed/);
	assert.ok([...sec.querySelectorAll('button')].some((b) => b.textContent === 'Retry cleanup'));
	assert.equal([...sec.querySelectorAll('button')].some((b) => b.textContent === 'Restore previous version'), false);
	restored.close();
});

test('actual ucode recovery job projection drives running, restored and ordinary update UI', async (t) => {
	if (!UCODE_DIR) return t.skip('ucode test build unavailable');
	const now = Math.floor(Date.now() / 1000);
	const steps = [ { id: 'recovery', text: 'Restore 1.1.0-r18 after an interrupted update', status: 'pending' } ];
	const startRaw = { schema: 1, id: 'r1', from: '1.1.0-r18', to: '1.1.0-r19', t0: now,
		done: false, ok: null, pid: null, recovery: true, steps };
	const startJob = ucodeJobView(startRaw);
	assert.equal(startJob.recovery, true);
	assert.equal(startJob.done, false);
	assert.equal(startJob.steps[0].status, 'pending');

	const runningRaw = Object.assign({}, startRaw, { steps: [ Object.assign({}, steps[0], { status: 'running' }) ] });
	const runningJob = ucodeJobView(runningRaw);
	assert.equal(runningJob.recovery, true);
	assert.equal(runningJob.steps[0].status, 'running');

	let status = baseStatus();
	const h = setup(status, {
		install: async () => {
			h.calls.push('install');
			status = baseStatus({ job: ucodeJobView(runningRaw) });
			return { ok: true, job: status.job };
		},
		status: async () => { h.calls.push('status'); return status; }
	});
	t.after(h.close);
	let sec = h.document.querySelector('[data-sec="updates"]');
	const restore = [...sec.querySelectorAll('button')].find((b) => b.textContent === 'Restore previous version');
	assert.ok(restore);
	restore.click();
	const confirm = [...h.modal.querySelectorAll('button')].find((b) => b.textContent === 'Restore previous version');
	confirm.click();
	await tick();
	sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Restoring 1\.1\.0-r18…/);
	assert.match(sec.textContent, /Restore 1\.1\.0-r18 after an interrupted update/);

	const terminalRaw = Object.assign({}, runningRaw, { done: true, ok: true, recovered: true,
		rolled_back: true, unchanged: false, t1: now, steps: [ Object.assign({}, steps[0], { status: 'ok' }) ] });
	const terminalJob = ucodeJobView(terminalRaw);
	assert.equal(terminalJob.recovery, true);
	assert.equal(terminalJob.rolled_back, true);
	assert.equal(terminalJob.steps[0].status, 'ok');
	status = baseStatus({ current: '1.1.0-r18', newer: false, why: null, can_install: false, job: terminalJob });
	await h.view.refreshUpdates();
	sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Restored 1\.1\.0-r18/);
	assert.match(sec.textContent, /Reload the page to use the restored version/);
	assert.ok([...sec.querySelectorAll('button')].some((b) => b.textContent === 'Reload'));
	assert.equal([...sec.querySelectorAll('button')].some((b) => b.textContent === 'Restore previous version'), false);

	const keptRaw = Object.assign({}, terminalRaw, { rolled_back: false, unchanged: true,
		steps: [ { id: 'recovery', text: 'Keep 1.1.0-r19 after an interrupted update',
			detail: 'The new version is already installed and passed the health check.', status: 'ok' } ] });
	const keptJob = ucodeJobView(keptRaw);
	assert.equal(keptJob.recovery, true);
	assert.equal(keptJob.rolled_back, false);
	assert.equal(keptJob.unchanged, true);
	assert.equal(keptJob.steps[0].status, 'ok');
	status = baseStatus({ current: '1.1.0-r19', latest: '1.1.0-r19', newer: false, why: null, can_install: false, job: keptJob });
	await h.view.refreshUpdates();
	sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Updated to 1\.1\.0-r19/);
	assert.match(sec.textContent, /Keep 1\.1\.0-r19 after an interrupted update/);
	assert.match(sec.textContent, /Reload the page to use the new version/);
	assert.ok([...sec.querySelectorAll('button')].some((b) => b.textContent === 'Reload'));
	assert.doesNotMatch(sec.textContent, /Restored 1\.1\.0-r19/);
	assert.equal([...sec.querySelectorAll('button')].some((b) => b.textContent === 'Restore previous version'), false);

	const alreadyRaw = Object.assign({}, terminalRaw, { rolled_back: false, unchanged: true,
		steps: [ { id: 'recovery', text: 'Keep 1.1.0-r18 after an interrupted update',
			detail: 'The previous version is still running.', status: 'ok' } ] });
	const alreadyJob = ucodeJobView(alreadyRaw);
	assert.equal(alreadyJob.rolled_back, false);
	assert.equal(alreadyJob.unchanged, true);
	status = baseStatus({ current: '1.1.0-r18', newer: false, why: null, can_install: false, job: alreadyJob });
	await h.view.refreshUpdates();
	sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /1\.1\.0-r18 is still running\./);
	assert.match(sec.textContent, /Reload the page to use the restored version/);
	assert.ok([...sec.querySelectorAll('button')].some((b) => b.textContent === 'Reload'));
	assert.equal([...sec.querySelectorAll('button')].some((b) => b.textContent === 'Restore previous version'), false);

	const failedRaw = Object.assign({}, terminalRaw, { ok: false, rolled_back: null, unchanged: null,
		error: 'recovery', reason: 'The update recovery directory contains unexpected files.',
		steps: [ Object.assign({}, steps[0], { status: 'failed', detail: 'The update recovery directory contains unexpected files.' }) ] });
	const failedJob = ucodeJobView(failedRaw);
	status = baseStatus({ current: '1.1.0-r19', latest: '1.1.0-r19', newer: false, why: 'interrupted', can_install: false, job: failedJob });
	await h.view.refreshUpdates();
	sec = h.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /The update recovery directory contains unexpected files\./);
	assert.doesNotMatch(sec.textContent, /Updated to 1\.1\.0-r19|Restored 1\.1\.0-r18/);
	assert.equal([...sec.querySelectorAll('button')].some((b) => b.textContent === 'Restore previous version'), true);
	h.close();

	const ordinaryStart = ucodeJobView({ schema: 1, id: 'u1', from: '1.1.0-r18', to: '1.1.0-r19',
		t0: now, done: false, ok: null, pid: null, steps: [] });
	assert.equal(ordinaryStart.recovery, false);
	const ordinaryDone = ucodeJobView({ schema: 1, id: 'u1', from: '1.1.0-r18', to: '1.1.0-r19',
		t0: now, t1: now, done: true, ok: true, rolled_back: false, steps: [] });
	assert.equal(ordinaryDone.recovery, false);
	const h2 = setup(baseStatus({ current: '1.1.0-r19', latest: '1.1.0-r19', newer: false,
		why: null, can_install: false, job: ordinaryDone }));
	t.after(h2.close);
	const sec2 = h2.document.querySelector('[data-sec="updates"]');
	assert.match(sec2.textContent, /Updated to 1\.1\.0-r19/);
	assert.match(sec2.textContent, /Reload the page to use the new version/);
	h2.close();
});
