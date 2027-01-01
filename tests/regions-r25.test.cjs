'use strict';
// Host test for cortex/regions.js (r25): loading, table, drill-down, date
// filter, partial/unavailable states and the optional region map.
// NODE_PATH=.work/tests/node_modules node --test tests/regions-r25.test.cjs
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const { JSDOM } = require('jsdom');

const dom = new JSDOM('<!doctype html><html><body></body></html>');
const document = dom.window.document;
String.prototype.format = function (...args) { let i = 0; return this.replace(/%[sd]/g, () => String(args[i++])); };

function E(tag, attrs, children) {
	if (Array.isArray(attrs)) { children = attrs; attrs = {}; }
	attrs = attrs || {};
	const el = document.createElement(tag);
	for (const [ k, v ] of Object.entries(attrs)) {
		if (v == null || v === false) continue;
		if (k === 'click') el.addEventListener('click', v);
		else el.setAttribute(k, v === true ? '' : String(v));
	}
	const add = (c) => {
		if (c == null || c === false) return;
		if (Array.isArray(c)) c.forEach(add);
		else if (c instanceof dom.window.Node) el.appendChild(c);
		else el.appendChild(document.createTextNode(String(c)));
	};
	add(children);
	return el;
}

const data = {
	fmtBytes(n) { n = +n || 0; const u = [ 'B', 'KB', 'MB', 'GB', 'TB' ]; let i = 0; while (n >= 1000 && i < 3) { n /= 1000; i++; } return `${n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`; },
	fmtDateTime(sec) { return `date(${sec})`; },
	ago(sec) {
		const m = Math.max(0, Math.round((Date.now() / 1000 - sec) / 60));
		return m === 0 ? 'just now' : `${m} minutes ago`;
	},
	icon(name) { return E('svg', { 'class': 'cx-icon', 'data-icon': name }); },
	loadCss() { return Promise.resolve(); }
};

let mapMode = 'node';
let mapCalls = [];
const regionmap = {
	render(regions, onSelect) {
		mapCalls.push(regions.map((r) => r.code));
		if (mapMode === 'null') return null;
		if (mapMode === 'throw') throw new Error('map failed');
		const el = E('div', { 'class': 'fake-map' });
		regions.forEach((r) => {
			el.appendChild(E('button', { type: 'button', 'data-map': r.code, click: () => onSelect(r.code) }, [ r.code ]));
		});
		return el;
	}
};

let calls = [];
let responder = () => Promise.resolve({ available: true, regions: [], since: null, truncated: false });
const rpc = {
	declare(opts) {
		return (...args) => { calls.push({ opts, days: args[0], args }); return responder(...args); };
	}
};
const _ = (s) => s;
const ui = { showModal() {}, hideModal() {} };
const cui = {
	section(title, body) {
		return E('section', { 'class': 'u-card u-psec' }, [
			title ? E('div', { 'class': 'u-psec-t' }, [ title ]) : '',
			E('div', { 'class': 'u-psec-b' }, body)
		]);
	}
};

const set = {
	Form: class {
		constructor() { this.rows = []; this.node = E('div', {}); }
		check(key, label, val) {
			const input = E('input', { type: 'checkbox' });
			input.checked = !!val;
			const row = { key, ctl: E('label', {}, [ input ]), get: () => input.checked };
			this.rows.push(row);
			this.node.appendChild(row.ctl);
			return row;
		}
		select(key, label, val, choices) {
			const sel = E('select', {}, choices.map(([ v, t ]) => E('option', { value: v }, [ t ])));
			sel.value = String(val);
			const row = { key, ctl: sel, get: () => sel.value };
			this.rows.push(row);
			this.node.appendChild(sel);
			return row;
		}
		head(title) {
			const h = E('div', { 'class': 'u-fhead' }, [ title ]);
			this.node.appendChild(h);
			return h;
		}
		values() { return Object.fromEntries(this.rows.map((r) => [ r.key, r.get() ])); }
	},
	openModal() {}
};
const src = fs.readFileSync('overlay/www/luci-static/resources/cortex/regions.js', 'utf8');
const icons = Function('baseclass', 'E', fs.readFileSync('overlay/www/luci-static/resources/cortex/serviceicons.js', 'utf8'))({ extend: x => x }, E);
const mod = new Function('baseclass', 'rpc', 'data', 'regionmap', 'E', '_', 'icons', 'set', 'cui', 'ui', src)({ extend: x => x }, rpc, data, regionmap, E, _, icons, set, cui, ui);

const saveButton = (root) => [ ...root.querySelectorAll('button') ].find((b) => b.textContent === 'Save settings');
const tick = () => new Promise((r) => setTimeout(r, 0));
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
const regionName = (code) => code === 'ZZ' ? 'Unknown'
	: (new Intl.DisplayNames(undefined, { type: 'region' })).of(code);
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const regionRe = (code) => new RegExp(escapeRe(regionName(code)));
const regionButton = (root, code) =>
	root.querySelector(`button.u-reg-link[aria-label="View traffic for ${regionName(code)}"]`);

const SAMPLE = {
	available: true,
	since: 1766700000,
	truncated: false,
	regions: [
		{ code: 'IN', apps: { YouTube: 200, WhatsApp: 500 }, providers: { Cloudflare: 12e9, Google: 8e9 }, direct: 36e9, vpn: 4e9, unknown: 0, connections: 326, devices: [
			{ device: '192.168.1.20', direct: 2e9, vpn: 12e9, unknown: 0, connections: 89 },
			{ device: '192.168.1.30', direct: 0, vpn: 6e9, unknown: 0, connections: 53 }
		] },
		{ code: 'US', providers: { Amazon: 26e9 }, direct: 6e9, vpn: 20e9, unknown: 0, connections: 214, devices: [] },
		{ code: 'ZZ', direct: 0, vpn: 0, unknown: 2e9, connections: 11, devices: [] }
	]
};

test('regions r25: loading, table, drill-down, filters, states and map', { timeout: 5000 }, async () => {
	// Initial load: the RPC is called with days 1, table and map use real values.
	let r = mod.create();
	assert.match(text(r.node), /Loading regional traffic/);
	await tick();
	assert.strictEqual(calls[0].days, 1);
	responder = () => Promise.resolve(SAMPLE);
	await r.refresh();
	assert.strictEqual(calls.at(-1).days, 1);
	assert.strictEqual(mapCalls.at(-1).join(','), 'IN,US,ZZ');
	assert.match(text(r.node), /Traffic by region/);
	assert.match(text(r.node), /68\.0 GB/);
	assert.match(text(r.node), regionRe('IN'));
	assert.match(text(r.node), regionRe('US'));
	assert.match(text(r.node), /Unknown/);
	assert.match(text(r.node), /59%/);
	assert.deepEqual([...r.node.querySelectorAll('.u-reg-body th')].map(text).filter(Boolean), ['Country', 'Share', 'Total', 'Connections']);
	assert.equal(text(r.node.querySelector('[data-code="IN"] .u-reg-col-total')), '40.0 GB');
	assert.match(text(r.node), /326/);
	assert.doesNotMatch(text(r.node), /sampled traffic|Partial history/);
	assert.match(text(r.node), /Unknown includes 2\.0 GB without a verified route or location/);
	assert.strictEqual(r.node.querySelectorAll('.u-reg-tbl tbody tr').length, 3);
	assert.equal(regionButton(r.node, 'IN').querySelector('.u-country-flag').textContent, '🇮🇳');
	assert.equal(regionButton(r.node, 'ZZ').querySelector('.u-country-flag'), null);
	assert.deepEqual([...regionButton(r.node, 'IN').querySelectorAll('.u-service')].map(i => i.title), ['WhatsApp', 'YouTube']);
	assert.equal(regionButton(r.node, 'US').querySelector('.u-service'), null);

	// Region drill-down shows the LAN IP devices, totals and connections, then back.
	regionButton(r.node, 'IN').click();
	assert.match(text(r.node), /All regions/);
	assert.match(text(r.node.querySelector('.u-net-providers')), /Cloudflare12\.0 GB30%Google8\.0 GB20%Unattributed20\.0 GB50%/);
	r.node.querySelectorAll('.u-net-select')[1].click();
	assert.match(text(r.node.querySelector('.u-net-providers')), /Amazon26\.0 GB100%/);
	r.node.querySelector('.u-net-select').click();
	assert.match(text(r.node), regionRe('IN'));
	assert.match(text(r.node), /Last 24 hours/);
	assert.match(text(r.node), /192\.168\.1\.20/);
	assert.match(text(r.node), /192\.168\.1\.30/);
	assert.match(text(r.node), /89 connections/);
	assert.match(text(r.node), /Devices/);
	assert.strictEqual(r.node.querySelectorAll('.u-reg-routebar .u-reg-seg').length, 2);
	r.node.querySelector('button.u-reg-back').click();
	assert.match(text(r.node), /Traffic by region/);

	// Background refresh keeps the current data visible while waiting.
	let resolveOld;
	responder = () => new Promise((resolve) => { resolveOld = resolve; });
	const oldPromise = r.refresh();
	await tick();
	assert.match(text(r.node), regionRe('IN'));
	assert.doesNotMatch(text(r.node), /Loading regional traffic/);
	resolveOld(SAMPLE);
	await oldPromise;

	// Date filter asks for 7 days, clears stale data immediately and ignores old replies.
	responder = () => new Promise((resolve) => { resolveOld = resolve; });
	const oldPromise2 = r.refresh();
	await tick();
	const btn7 = [...r.node.querySelectorAll('.u-reg-range button')].find((b) => b.textContent === '7 days');
	btn7.click();
	assert.match(text(r.node), /Loading regional traffic/);
	assert.doesNotMatch(text(r.node), regionRe('IN'));
	assert.doesNotMatch(text(r.node), regionRe('US'));
	responder = () => Promise.resolve({ ...SAMPLE, regions: [ SAMPLE.regions[0] ] });
	await tick();
	assert.strictEqual(calls.at(-1).days, 7);
	resolveOld({ ...SAMPLE, regions: [ SAMPLE.regions[1] ] });
	await oldPromise2;
	await tick();
	assert.match(text(r.node), regionRe('IN'));
	assert.doesNotMatch(text(r.node), regionRe('US'));
	assert.strictEqual(r.node.querySelector('.u-reg-range button.active').textContent, '7 days');

	// No partial history note.
	responder = () => Promise.resolve({ ...SAMPLE, truncated: true });
	await r.refresh();
	assert.doesNotMatch(text(r.node), /Partial history/);

	responder = () => Promise.resolve({ ...SAMPLE, regions: [...SAMPLE.regions, { code: 'JP', direct: 10 }] });
	await r.refresh();
	assert.equal(r.node.querySelector('[data-code="JP"] .u-reg-share').textContent, '<0.1%');

	// Map missing/throwing degrades to the table without an empty map box.
	mapMode = 'null';
	responder = () => Promise.resolve(SAMPLE);
	await r.refresh();
	assert.strictEqual(r.node.querySelector('.u-reg-map'), null);
	assert.ok(r.node.querySelector('.u-reg-body.no-map'));
	mapMode = 'throw';
	await r.refresh();
	assert.strictEqual(r.node.querySelector('.u-reg-map'), null);
	mapMode = 'node';

	// Map selection drills into the region too.
	await r.refresh();
	r.node.querySelector('[data-map="US"]').click();
	assert.match(text(r.node), regionRe('US'));
	assert.match(text(r.node), /All regions/);
	r.node.querySelector('button.u-reg-back').click();

	// Empty, unavailable and RPC failure states never invent rows or totals.
	responder = () => Promise.resolve({ available: true, regions: [], since: null, truncated: false });
	await r.refresh();
	assert.match(text(r.node), /No regional traffic recorded/);
	assert.strictEqual(r.node.querySelector('table'), null);

	responder = () => Promise.resolve({ available: false });
	await r.refresh();
	assert.match(text(r.node), /Country data is not installed/);
	assert.match(text(r.node), /Download country data/);
	assert.strictEqual(r.node.querySelector('table'), null);
	assert.match(text(r.node), /Try again/);

	responder = () => Promise.resolve({ error: 'unavailable' });
	await r.refresh();
	assert.match(text(r.node), /Regional traffic collection is not available/);
	assert.doesNotMatch(text(r.node), /unavailable on this router\s*$/);
	assert.strictEqual(r.node.querySelector('table'), null);

	responder = () => Promise.resolve({ error: 'invalid' });
	await r.refresh();
	assert.match(text(r.node), /This date range is not supported/);

	responder = () => Promise.reject(new Error('Access denied'));
	await r.refresh();
	assert.match(text(r.node), /This account cannot read regional traffic/);
	assert.strictEqual(r.node.querySelector('table'), null);

	// Keyboard focus survives date-range redraws, region drill-down and back.
	document.body.appendChild(r.node);
	responder = () => Promise.resolve(SAMPLE);
	await r.refresh();
	const btn30 = [...r.node.querySelectorAll('.u-reg-range button')].find((b) => b.textContent === '30 days');
	btn30.focus();
	btn30.click();
	assert.match(text(r.node), /Loading regional traffic/);
	assert.strictEqual(document.activeElement, [...r.node.querySelectorAll('.u-reg-range button')].find((b) => b.textContent === '30 days'));
	await tick();
	assert.strictEqual(document.activeElement.textContent, '30 days');
	assert.ok(document.activeElement.classList.contains('active'));
	const inBtn = regionButton(r.node, 'IN');
	inBtn.focus();
	inBtn.click();
	assert.ok(document.activeElement.classList.contains('u-reg-back'));
	document.activeElement.click();
	assert.strictEqual(document.activeElement, regionButton(r.node, 'IN'));
	const usBtn = regionButton(r.node, 'US');
	usBtn.focus();
	await r.refresh();
	assert.strictEqual(document.activeElement, regionButton(r.node, 'US'));

	const css = fs.readFileSync('overlay/www/luci-static/resources/cortex/regions.css', 'utf8');
	assert.match(css, /\.u-reg-tbl-wrap\s*\{[^}]*overflow-x:\s*auto/);
	assert.match(css, /@media \(max-width: 640px\)[\s\S]*\.u-reg-tbl\s*\{[^}]*width:\s*max-content/);

	console.log('cortex-regions-r25: ok');
	const off = { events: false, regions: false, usb: false, geoip: false, running: false };
	responder = async () => ({ access: false });
	const denied = mod.collectionSettings(off);
	await tick();
	assert.equal(denied.querySelector('button'), null);
	assert.match(text(denied), /Country data is not installed/);
	responder = async () => ({ access: true });
	let refreshed = null;
	const settings = mod.collectionSettings(off, (result) => { refreshed = result; });
	await tick();
	assert.equal(settings.querySelectorAll('input:checked').length, 0);
	assert.match(text(settings), /Country data is not installed/);
	assert.match(text(settings), /Download country data/);
	settings.querySelector('input').checked = true;
	const saved = { ...off, events: true, running: true };
	responder = async () => saved;
	saveButton(settings).click();
	await tick();
	assert.deepEqual(calls.at(-1).args, [ true, false, false, 90 ]);
	assert.equal(calls.at(-1).opts.method, 'configure');
	assert.deepEqual(refreshed, saved);
	assert.match(text(settings), /Collection is running/);

	// Failed save re-enables the form and reverts checkboxes to the saved state.
	let release;
	responder = async () => ({ access: true });
	const settings2 = mod.collectionSettings(saved, () => {});
	await tick();
	responder = () => new Promise((resolve) => { release = resolve; });
	const boxes = [...settings2.querySelectorAll('input')];
	boxes[0].checked = false;
	boxes[1].checked = true;
	const saveBtn = saveButton(settings2);
	saveBtn.click();
	assert.equal(saveBtn.disabled, true);
	assert.ok(boxes.every((b) => b.disabled));
	release({ error: 'usb' });
	await tick();
	assert.equal(saveBtn.disabled, false);
	assert.ok(boxes.every((b) => !b.disabled));
	assert.equal(boxes[0].checked, true);
	assert.equal(boxes[1].checked, false);
	assert.match(text(settings2), /Connect and approve a drive/);
	boxes[2].checked = true;
	saveBtn.click();
	release({ error: 'conflict' });
	await tick();
	assert.equal(boxes[2].checked, false);
	assert.match(text(settings2), /different history/);
});

test('collection settings describe missing drive, pending and last save', async () => {
	responder = async () => ({ access: false });
	const read = (s) => text(mod.collectionSettings(s));
	const base = { events: true, regions: false, usb: true, geoip: true, running: true, usbReady: false, pending: false };

	let copy = read(base);
	assert.match(copy, /approved drive is missing/);
	assert.match(copy, /kept on the router/);
	assert.match(copy, /saved to the drive when it returns/);
	assert.match(copy, /power cut before then can lose a day or more/);
	assert.doesNotMatch(copy, /Collection is running/);

	copy = read({ ...base, events: false, regions: true });
	assert.match(copy, /kept on the router/);
	assert.doesNotMatch(copy, /Collection is running/);

	copy = read({ ...base, running: false });
	assert.match(copy, /drive is missing and nothing is being recorded/);
	assert.doesNotMatch(copy, /memory|Collection is running/);

	copy = read({ ...base, usbState: 'unapproved' });
	assert.match(copy, /needs your approval again/);
	assert.match(copy, /lost if the router restarts/);
	assert.match(read({ ...base, usbState: 'unusable' }), /cannot be written to/);

	copy = read({ ...base, usbReady: true, pending: true });
	assert.match(copy, /Waiting to add history kept in memory to the drive/);
	assert.doesNotMatch(copy, /Collection is running/);

	copy = read({ ...base, usbReady: true, pending: true, running: false });
	assert.equal(copy, 'Collection is starting or stopped.');

	const saved = Math.floor(Date.now() / 1000) - 120;
	copy = read({ ...base, usbReady: true, pending: false, saved });
	assert.match(copy, /Collection is running\./);
	assert.match(copy, /Last saved 2 minutes ago\./);

	copy = read({ ...base, usbReady: true, pending: false });
	assert.equal(copy, 'Collection is running.');

	// Older backend without pending/saved still reads sensibly.
	copy = read({ events: true, regions: false, usb: true, geoip: true, running: true, usbReady: false });
	assert.match(copy, /drive is missing\. History is not being saved/);
	assert.doesNotMatch(copy, /memory/);
	copy = read({ events: true, regions: false, usb: true, geoip: true, running: true, usbReady: true });
	assert.equal(copy, 'Collection is running.');

	copy = read({ events: false, regions: false, usb: false, geoip: false, running: false });
	assert.match(copy, /Nothing is being recorded/);
	assert.match(copy, /Country data is not installed/);
});


test('collection settings: lower days warning, inline clear and timeout', { timeout: 5000 }, async () => {
	const base = { events: true, regions: false, usb: false, days: 30, geoip: true, running: false, access: true };
	let releaseClear;
	responder = async () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return { access: true };
		if (method === 'clear') return new Promise((resolve) => { releaseClear = resolve; });
		return base;
	};
	const box = mod.collectionSettings({ ...base });
	await tick();
	const select = box.querySelector('select');
	assert.equal(select.value, '30');
	select.value = '7';
	select.dispatchEvent(new dom.window.Event('change'));
	assert.match(text(box), /Saving will delete history older than 7 days\. This cannot be undone\./);
	select.value = '90';
	select.dispatchEvent(new dom.window.Event('change'));
	assert.doesNotMatch(text(box), /Saving will delete history older than/);
	select.value = '7';
	select.dispatchEvent(new dom.window.Event('change'));

	responder = async () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return { access: true };
		if (method === 'configure') return { error: 'usb' };
		return base;
	};
	saveButton(box).click();
	await tick(); await tick();
	assert.equal(select.value, '30');
	assert.doesNotMatch(text(box), /Saving will delete history older than/);

	responder = async () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return { access: true };
		if (method === 'clear') return new Promise((resolve) => { releaseClear = resolve; });
		return base;
	};
	global.L = { env: { rpctimeout: 15 } };
	const clearBtn = [...box.querySelectorAll('button')].find((b) => b.textContent === 'Clear history' && !b.closest('[hidden]'));
	for (let i = 0; i < 5; i++) {
		clearBtn.click();
		const confirm = clearBtn.parentElement.querySelector('.u-reg-clear-confirm');
		assert.equal(confirm.hidden, false);
		const go = [...confirm.querySelectorAll('button')].find((b) => b.textContent === 'Clear history');
		go.click();
		assert.equal(global.L.env.rpctimeout, 120);
		assert.equal(box.dataset.busy, '1');
		releaseClear({ ...base });
		await tick(); await tick();
		assert.equal(global.L.env.rpctimeout, 15);
		assert.equal(box.dataset.busy, undefined);
		assert.equal(confirm.hidden, true);
	}

	responder = async () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return { access: true };
		if (method === 'clear') return { error: 'usb', untouched: true };
		return base;
	};
	clearBtn.click();
	const confirm = clearBtn.parentElement.querySelector('.u-reg-clear-confirm');
	const go = [...confirm.querySelectorAll('button')].find((b) => b.textContent === 'Clear history');
	go.click();
	await tick(); await tick();
	assert.match(text(box), /Connect the drive first\. Nothing was deleted\./);
	responder = async () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return { access: true };
		if (method === 'clear') return { error: 'usb' };
		return base;
	};
	go.click();
	await tick(); await tick();
	assert.match(text(box), /Clearing history is incomplete\. Connect the drive and check stored history before trying again\./);
	const cancel = [...confirm.querySelectorAll('button')].find((b) => b.textContent === 'Cancel');
	cancel.click();
	assert.equal(confirm.hidden, true);
	delete global.L;
});

test('collection settings: restart failure is reported separately and clear is gated on clear permission', { timeout: 5000 }, async () => {
	const base = { events: true, regions: false, usb: false, days: 30, geoip: true, running: true, access: true };
	responder = async () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return { access: calls.at(-1).args[2] === 'clear' ? false : true };
		if (method === 'clear') return { error: 'restart' };
		return base;
	};
	const box = mod.collectionSettings({ ...base });
	await tick();
	assert.equal([...box.querySelectorAll('button')].some((b) => b.textContent === 'Clear history'), false);
	responder = async () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return { access: true };
		if (method === 'clear') return { error: 'restart' };
		return base;
	};
	const box2 = mod.collectionSettings({ ...base });
	await tick();
	const clearBtn = [...box2.querySelectorAll('button')].find((b) => b.textContent === 'Clear history' && !b.closest('[hidden]'));
	clearBtn.click();
	const confirm = clearBtn.parentElement.querySelector('.u-reg-clear-confirm');
	const go = [...confirm.querySelectorAll('button')].find((b) => b.textContent === 'Clear history');
	go.click();
	await tick(); await tick();
	assert.match(text(box2), /History was cleared, but collection could not be restarted/);
	assert.doesNotMatch(text(box2), /history was not cleared/i);
});

test('collection settings: overlapping long calls keep the timeout until the last finishes', { timeout: 5000 }, async () => {
	const base = { events: true, regions: false, usb: false, days: 30, geoip: true, running: true, access: true };
	const releases = [];
	responder = async () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return { access: true };
		if (method === 'clear' || method === 'configure') return new Promise((resolve) => { releases.push(resolve); });
		return base;
	};
	global.L = { env: { rpctimeout: 15 } };
	const box = mod.collectionSettings({ ...base });
	await tick();
	const clearBtn = [...box.querySelectorAll('button')].find((b) => b.textContent === 'Clear history' && !b.closest('[hidden]'));
	clearBtn.click();
	const go = [...clearBtn.parentElement.querySelector('.u-reg-clear-confirm').querySelectorAll('button')].find((b) => b.textContent === 'Clear history');
	go.click();
	saveButton(box).click();
	assert.equal(global.L.env.rpctimeout, 120);
	assert.equal(releases.length, 2);
	releases.shift()({ ...base });
	await tick(); await tick();
	assert.equal(global.L.env.rpctimeout, 120);
	releases.shift()({ ...base });
	await tick(); await tick();
	assert.equal(global.L.env.rpctimeout, 15);
	delete global.L;
});

test('regions r25: country data download and attribution', { timeout: 10000 }, async () => {
	let status = { download: 2100000, job: null, present: false };
	responder = async () => {
		const method = calls.at(-1).opts.method;
		if (method === 'geoip_status') return status;
		if (method === 'geoip_download') { status = { ...status, job: { state: 'running' } }; return { ok: true }; }
		if (method === 'summary') return status.present ? SAMPLE : { available: false };
		return { access: true };
	};
	const r = mod.create();
	await tick(); await tick();
	const btn = [ ...r.node.querySelectorAll('button') ].find((b) => /Download country data/.test(b.textContent));
	assert.equal(btn.textContent, 'Download country data (2.1 MB)');
	btn.click();
	await tick();
	assert.equal(btn.disabled, true);
	assert.match(text(r.node), /Downloading country data/);
	status = { ...status, present: true, job: { state: 'done' } };
	await new Promise((res) => setTimeout(res, 2100));
	await tick(); await tick();
	assert.ok(r.node.querySelector('table'));
	const link = r.node.querySelector('a[href="https://db-ip.com"]');
	assert.equal(link.textContent, 'IP Geolocation by DB-IP');

	status = { download: 2100000, job: { state: 'error', error: 'space', need: 5000000, free: 1000000 }, present: false };
	const box = mod.collectionSettings({ events: false, regions: false, usb: false, geoip: false, running: false });
	await tick(); await tick();
	const dl = [ ...box.querySelectorAll('button') ].find((b) => /Download country data/.test(b.textContent));
	responder = async () => {
		const method = calls.at(-1).opts.method;
		return method === 'geoip_download' ? { ok: true } : status;
	};
	dl.click();
	await new Promise((res) => setTimeout(res, 2100));
	await tick();
	assert.match(text(box), /Not enough free storage. Country data needs 5.0 MB, 1.0 MB is free./);
	assert.equal(dl.disabled, false);
});

test('regional routes require a known origin and exclude domestic and unknown destinations', () => {
	const source = fs.readFileSync('overlay/www/luci-static/resources/cortex/regionmap.js', 'utf8');
	const map = new Function('baseclass', 'document', '_', source)({ extend: x => x }, document, _);
	const rows = ['IN', 'US', 'ZZ'].map(code => ({ code, total: 100, direct: 100, vpn: 0, unknown: 0 }));
	assert.equal(map.render(rows, () => {}).querySelectorAll('g path').length, 0);
	const svg = map.render(rows, () => {}, 'IN');
	assert.equal(svg.querySelectorAll('g path').length, 1);
	assert.equal(svg.querySelectorAll('g circle').length, 2);
	assert.doesNotMatch(svg.outerHTML, /NaN|undefined/);
});

test('collection settings: saved traffic history switch', { timeout: 5000 }, async () => {
	const trafficOn = { enabled: true, present: true, size: 14000, watchdog: true, lastRestart: 'Thu Jan  1 01:23:45 2027' };
	const trafficOff = { ...trafficOn, enabled: false, lastRestart: null };
	const base = { events: false, regions: false, usb: false, geoip: true, running: false };
	let deny = false;
	let refreshed = null;
	let trafficReply = trafficOn;
	const methods = [];
	responder = async () => {
		const method = calls.at(-1).opts.method;
		methods.push(method);
		if (method === 'access') return deny ? { access: false } : { access: true };
		if (method === 'traffic_status') return trafficReply;
		return base;
	};
	const box = mod.collectionSettings({ ...base }, (r) => { refreshed = r; });
	await tick(); await tick();
	const sec = box.querySelector('.u-traffic-persist');
	assert.match(text(sec), /Keep traffic history after restart/);
	assert.match(text(sec), /On\. Saved on router storage \(14\.0 KB\)\./);
	assert.doesNotMatch(text(sec), /\/etc\/easywrt\/nlbwmon/);
	assert.match(text(sec), /regular writes, which wear the flash memory over time\./);
	assert.match(text(sec), /Watchdog is running\. It last restarted traffic accounting on Thu Jan 1 01:23:45 2027\./);
	assert.ok(sec.querySelector('.u-traffic-state.on .cx-icon[data-icon="check"]'));
	const toggle = sec.querySelector('input[type="checkbox"]');
	assert.equal(toggle.checked, true);
	assert.equal(methods.includes('traffic_status'), true);

	// Turning off asks first, keeps the checkbox on until confirmed and names the saved copy.
	toggle.checked = false;
	toggle.dispatchEvent(new dom.window.Event('change'));
	const confirm = sec.querySelector('.u-traffic-confirm');
	assert.equal(confirm.hidden, false);
	assert.equal(toggle.checked, true);
	assert.match(text(confirm), /lost when the router restarts/);
	assert.match(text(confirm), /saved copy on router storage stays on the router and is not deleted/);
	assert.equal(methods.includes('traffic_switch'), false);
	const cancel = [...confirm.querySelectorAll('button')][1];
	cancel.click();
	assert.equal(confirm.hidden, true);
	assert.equal(toggle.checked, true);

	// Confirm: busy state, RPC with false, then the new state is shown and refresh called.
	let release;
	responder = () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return Promise.resolve({ access: true });
		if (method === 'traffic_switch') return new Promise((resolve) => { release = resolve; });
		return Promise.resolve(base);
	};
	toggle.checked = false;
	toggle.dispatchEvent(new dom.window.Event('change'));
	[...sec.querySelectorAll('.u-traffic-confirm button')][0].click();
	assert.equal(toggle.disabled, true);
	assert.match(text(sec), /Turning off saved traffic history/);
	assert.deepEqual(calls.at(-1).args, [ false ]);
	assert.equal(calls.at(-1).opts.method, 'traffic_switch');
	release({ ...base, traffic: trafficOff });
	await tick(); await tick();
	assert.deepEqual(refreshed.traffic, trafficOff);
	const sec2 = box.querySelector('.u-traffic-persist');
	assert.equal(sec2.querySelector('input').checked, false);
	assert.match(text(sec2), /Off\. Saved copy on router storage \(14\.0 KB\) is kept\./);
	assert.doesNotMatch(text(sec2), /Watchdog/);
	assert.ok(sec2.querySelector('.u-traffic-state.off .cx-icon[data-icon="info"]'));

	// Turning on calls the RPC directly and shows the saved size.
	release = null;
	responder = () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return Promise.resolve({ access: true });
		if (method === 'traffic_switch') return new Promise((resolve) => { release = resolve; });
		return Promise.resolve(base);
	};
	const sec2toggle = sec2.querySelector('input');
	sec2toggle.checked = true;
	sec2toggle.dispatchEvent(new dom.window.Event('change'));
	assert.match(text(sec2), /Saving traffic history/);
	assert.deepEqual(calls.at(-1).args, [ true ]);
	release({ ...base, traffic: trafficOn, notice: 'ram_not_merged' });
	await tick(); await tick();
	assert.equal(box.querySelector('.u-traffic-persist input').checked, true);
	assert.match(text(box.querySelector('.u-traffic-persist')), /Traffic counted since the restart was not added to this month\./);

	// Helper errors are passed on in plain words; the switch can be retried.
	release = null;
	responder = () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return Promise.resolve({ access: true });
		if (method === 'traffic_switch') return Promise.resolve({ error: 'failed', detail: 'Traffic history: Nonstandard commit interval; check flash write frequency first' });
		return Promise.resolve(base);
	};
	const sec3 = box.querySelector('.u-traffic-persist');
	sec3.querySelector('input').checked = false;
	sec3.querySelector('input').dispatchEvent(new dom.window.Event('change'));
	[...sec3.querySelectorAll('.u-traffic-confirm button')][0].click();
	await tick(); await tick();
	assert.match(text(box.querySelector('.u-traffic-persist')), /The traffic save interval is not standard/);
	assert.equal(box.querySelector('.u-traffic-persist input').disabled, false);
	assert.equal(box.querySelector('.u-traffic-persist input').checked, true);

	// Read-only accounts see the state and trade-off but no switch.
	responder = async () => {
		const method = calls.at(-1).opts.method;
		if (method === 'access') return deny ? { access: false } : { access: true };
		if (method === 'traffic_status') return trafficReply;
		return base;
	};
	deny = true;
	const readOnly = mod.collectionSettings({ ...base });
	await tick(); await tick();
	assert.equal(readOnly.querySelector('.u-traffic-persist input'), null);
	assert.match(text(readOnly.querySelector('.u-traffic-persist')), /On\. Saved on router storage/);
	assert.match(text(readOnly.querySelector('.u-traffic-persist')), /wear the flash memory/);

	// A stopped watchdog with a restart is shown quietly; never-restarted is omitted.
	deny = false;
	trafficReply = { enabled: false, present: false, size: null, watchdog: false, lastRestart: 'Thu Jan  1 01:23:45 2027' };
	const stopped = mod.collectionSettings({ ...base });
	await tick(); await tick();
	assert.match(text(stopped.querySelector('.u-traffic-persist')), /Off\. No saved traffic history on the router\./);
	assert.match(text(stopped.querySelector('.u-traffic-persist')), /Watchdog is not running\. It last restarted traffic accounting on Thu Jan 1 01:23:45 2027\./);

	// Older backend without traffic details shows no traffic section.
	trafficReply = null;
	const old = mod.collectionSettings(base);
	await tick(); await tick();
	assert.equal(text(old.querySelector('.u-traffic-persist')), '');
});

test('collection settings retries a failed refresh callback once', async () => {
	const base = { events: false, regions: false, usb: false, days: 30, geoip: true, running: false, access: true };
	responder = async () => base;
	let attempts = 0;
	const box = mod.collectionSettings({ ...base }, () => {
		attempts++;
		return attempts === 1 ? Promise.reject(new Error('refresh failed')) : Promise.resolve();
	});
	await tick(); await tick();
	box.querySelector('input').checked = true;
	saveButton(box).click();
	await tick(); await tick();
	assert.equal(attempts, 1);
	await new Promise((r) => setTimeout(r, 650));
	assert.equal(attempts, 2);
});
