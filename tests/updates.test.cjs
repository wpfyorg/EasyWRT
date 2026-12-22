const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

function setup(status, handlers = {}) {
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
		el.append(...[children].flat());
		return el;
	}
	const modal = document.createElement('dialog');
	const calls = [];
	const ui = {
		addNotification: (_, node) => document.body.append(node),
		showModal: (title, children) => { modal.replaceChildren(title, ...children); document.body.append(modal); },
		hideModal: () => modal.remove()
	};
	const env = {
		E, _: s => s, view: { extend: x => x },
		rpc: {
			declare: ({ method }) => {
				if (method === 'set_settings') return handlers.isp || null;
				if (method === 'status') return handlers.status || (async () => { calls.push('status'); return status; });
				if (method === 'check') return handlers.check || (async () => { calls.push('check'); return status; });
				if (method === 'install') return handlers.install || (async () => { calls.push('install'); return { ok: true, job: { id: 'u1', done: false, to: '1.1.0-r19', from: '1.1.0-r18', steps: [] } }; });
				if (method === 'set_auto') return handlers.auto || (async (enabled) => { calls.push(['auto', enabled]); return { ok: true, enabled }; });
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
		requestAnimationFrame: fn => window.queueMicrotask(fn)
	};
	const load = name => window.Function(...Object.keys(env), fs.readFileSync(`overlay/www/luci-static/resources/${name}.js`, 'utf8'))(...Object.values(env));
	env.set = load('cortex/set');
	const view = load('view/cortex/set/management');
	document.body.append(view.render([null, null, {}, [], {}, {}, null, {}, status]));
	return { window, document, view, modal, calls };
}

const tick = () => new Promise(setImmediate);

const baseStatus = (over = {}) => ({
	schema: 1, current: '1.1.0-r18', latest: '1.1.0-r19', newer: true,
	status: 'ok', error: null, checked: 100, tried: 100, auto: true, key_configured: true,
	notes: [{ version: '1.1.0-r19', title: '2026-12-22', sections: [{ h: 'Updates', items: ['Adds signed updates.'] }] }],
	more: 0, job: null, can_install: true, why: null, ...over
});

test('Updates shows current and latest versions, changelog and explicit Update now', () => {
	const { view, document } = setup(baseStatus());
	const sec = document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /1\.1\.0-r18/);
	assert.match(sec.textContent, /1\.1\.0-r19/);
	assert.match(sec.textContent, /Adds signed updates/);
	assert.ok(sec.querySelector('input[role=switch]'));
	const buttons = [...sec.querySelectorAll('button')].map(b => b.textContent);
	assert.deepEqual(buttons, ['Check now', 'Update now']);
	assert.equal(view.upd.status.auto, true);
});

test('Check now and the automatic check switch call the updater methods', async () => {
	let status = baseStatus();
	const { view, document, calls } = setup(status, {
		check: async () => { calls.push('check'); status = baseStatus({ newer: false, current: '1.1.0-r19', notes: [] }); return status; },
		status: async () => { calls.push('status'); return status; },
		auto: async enabled => { calls.push(['auto', enabled]); return { ok: true, enabled }; }
	});
	const sec = document.querySelector('[data-sec="updates"]');
	const sw = sec.querySelector('input[role=switch]');
	sw.click();
	await tick();
	assert.deepEqual(calls[0], ['auto', false]);
	assert.equal(view.upd.status.auto, false);
	const check = [...sec.querySelectorAll('button')].find(b => b.textContent === 'Check now');
	check.click();
	await tick();
	assert.ok(calls.includes('check'));
	assert.match(document.querySelector('[data-sec="updates"]').textContent, /Up to date/);
});

test('Update now asks for confirmation and shows live progress after starting', async () => {
	let status = baseStatus();
	const { view, document, modal, calls } = setup(status, {
		status: async () => { calls.push('status'); return status; },
		install: async () => {
			calls.push('install');
			status = baseStatus({ job: { id: 'u1', from: '1.1.0-r18', to: '1.1.0-r19', done: false, steps: [
				{ id: 'metadata', text: 'Download and verify signed release metadata', status: 'ok' },
				{ id: 'install', text: 'Install 1.1.0-r19', status: 'running' }
			] } });
			return { ok: true, job: status.job };
		}
	});
	const update = [...document.querySelectorAll('[data-sec="updates"] button')].find(b => b.textContent === 'Update now');
	update.click();
	assert.equal(calls.length, 0);
	assert.match(modal.textContent, /Update EasyWRT to 1\.1\.0-r19\?/);
	const go = [...modal.querySelectorAll('button')].find(b => b.textContent === 'Update to 1.1.0-r19');
	go.click();
	await tick(); await tick();
	assert.ok(calls.includes('install'));
	const sec = document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /Updating to 1\.1\.0-r19/);
	assert.match(sec.textContent, /Install 1\.1\.0-r19/);
	status = baseStatus({ current: '1.1.0-r19', newer: false, job: { id: 'u1', from: '1.1.0-r18', to: '1.1.0-r19', done: true, ok: true, steps: [
		{ id: 'install', text: 'Install 1.1.0-r19', status: 'ok' }
	] } });
	await view.refreshUpdates();
	if (view.upd.poll) clearTimeout(view.upd.poll);
	assert.match(document.querySelector('[data-sec="updates"]').textContent, /Updated to 1\.1\.0-r19/);
	assert.match(document.querySelector('[data-sec="updates"]').textContent, /Reload the page/);
});

test('failed updates explain rollback and missing release keys', () => {
	const failed = baseStatus({ job: { id: 'u1', from: '1.1.0-r18', to: '1.1.0-r19', done: true, ok: false, rolled_back: true,
		error: 'health', reason: 'The new version did not answer the health check.', steps: [
			{ id: 'health', text: 'Check EasyWRT health', status: 'failed' },
			{ id: 'rollback', text: 'Restore 1.1.0-r18', status: 'ok' }
		] } });
	const a = setup(failed);
	const sec = a.document.querySelector('[data-sec="updates"]');
	assert.match(sec.textContent, /did not finish/);
	assert.match(sec.textContent, /1\.1\.0-r18 was put back and is running/);
	assert.match(sec.textContent, /Restore 1\.1\.0-r18/);
	const b = setup(baseStatus({ key_configured: false, can_install: false, why: 'no_key' }));
	const secB = b.document.querySelector('[data-sec="updates"]');
	assert.match(secB.textContent, /Updates need the release public key/);
	assert.ok(![...secB.querySelectorAll('button')].some(x => x.textContent === 'Update now'));
});
