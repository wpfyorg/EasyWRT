// NODE_PATH=.work/tests/node_modules node --test tests/feature-install.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const source = fs.readFileSync('overlay/www/luci-static/resources/cortex/featureinstall.js', 'utf8');
const tick = () => new Promise(setImmediate);
if (!String.prototype.format) String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

function mount(review, apply) {
	const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/addons' });
	const { document } = window;
	const calls = [];
	let modal = null;
	const rpc = { declare: ({ method }) => async (...args) => {
		calls.push([method, ...args]);
		if (method === 'feature_review') return review;
		if (method === 'feature_apply') return apply;
		if (method === 'job_status') return { done: true, ok: true };
		throw new Error(method);
	} };
	function E(tag, attrs = {}, children = []) {
		const el = document.createElement(tag);
		for (const [k, v] of Object.entries(attrs || {})) {
			if (typeof v === 'function') el.addEventListener(k, v);
			else if (v != null) el.setAttribute(k, v);
		}
		for (const child of [children].flat(Infinity)) {
			if (child == null || child === false) continue;
			el.append(typeof child === 'string' ? child : child);
		}
		return el;
	}
	const ui = {
		showModal(title, children) { modal = document.createElement('div'); modal.textContent = title; modal.append(...children); document.body.append(modal); },
		hideModal() { modal = null; },
		addNotification() {}
	};
	const mod = window.Function('baseclass', 'rpc', 'ui', 'E', '_', 'requestAnimationFrame', 'window', source)(
		{ extend: (o) => o }, rpc, ui, E, (s) => s, (fn) => fn(), { setTimeout: (fn) => setImmediate(fn) });
	return { mod, calls, document, getModal: () => modal };
}

test('feature installer is a LuCI class module', () => {
	assert.match(source, /^'use strict';\n'require baseclass';/);
	assert.match(source, /return baseclass\.extend\(/);
});

test('package review installs only after the user confirms the reviewed list', async () => {
	const { mod, calls, document } = mount(
		{ ok: true, missing: ['sqm-scripts'], blockers: [], can_apply: true, reason: '' },
		{ ok: true, job: { id: 'j1', done: true, ok: true } });
	const pending = mod.reviewInstall('sqm', 'sqm-scripts');
	await tick();
	assert.equal(calls.some((c) => c[0] === 'feature_apply'), false);
	assert.match(document.body.textContent, /sqm-scripts/);
	const btn = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Install sqm-scripts');
	assert.ok(btn);
	btn.click();
	const res = await pending;
	assert.deepEqual(res, { ok: true });
	assert.deepEqual(calls.find((c) => c[0] === 'feature_apply'), ['feature_apply', 'sqm', true]);
});

test('package review cannot install when the router blocks it', async () => {
	const { mod, calls, document } = mount(
		{ ok: true, missing: ['sqm-scripts'], blockers: ['Router is offline.'], can_apply: false, reason: 'Router is offline.' }, null);
	const pending = mod.reviewInstall('sqm', 'sqm-scripts');
	await tick();
	const btn = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Install sqm-scripts');
	assert.equal(btn.disabled, true);
	assert.match(document.body.textContent, /Router is offline/);
	btn.click();
	await tick();
	assert.equal(calls.some((c) => c[0] === 'feature_apply'), false);
	const cancel = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Cancel');
	cancel.click();
	assert.deepEqual(await pending, { ok: false });
});
