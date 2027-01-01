const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const read = file => fs.readFileSync(path.join(resources, file), 'utf8');
String.prototype.format ||= function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

function setup(state) {
	const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/activity' });
	const { document } = window;
	const E = (name, attrs = {}, children = []) => {
		const el = document.createElement(name);
		for (const [k, v] of Object.entries(attrs || {})) {
			if (typeof v === 'function') el.addEventListener(k, v);
			else if (v != null && v !== false) el.setAttribute(k, v);
		}
		el.append(...[].concat(children).flat(Infinity).filter(x => x != null && x !== false));
		return el;
	};
	const modal = E('div', { class: 'modal' });
	const calls = { configure: [], snapshot: 0 };
	const ui = {
		menu: { load: async () => ({ children: { admin: { children: { settings: { children: {} }, network: { children: { dhcp: { satisfied: true } } } } } } }) },
		showModal: (title, children) => { modal.replaceChildren(E('h2', {}, [title]), ...children); document.body.appendChild(modal); },
		hideModal: () => modal.remove(),
		addNotification: () => {}
	};
	const env = {
		view: { extend: x => x }, E, _: x => x, window, document,
		location: { hash: '' }, history: { replaceState() {} },
		dom: { content: (el, children) => el.replaceChildren(...[].concat(children).flat(Infinity).filter(x => x != null)) },
		poll: { add() {} }, ui,
		L: { url: (...parts) => '/' + parts.join('/') },
		recognition: { ranking: () => [], app: () => E('span') },
		activity: {
			snapshot: async () => { calls.snapshot++; return typeof state === 'function' ? state() : state; },
			configure: async source => { calls.configure.push(source); return { ok: true }; },
			message: Function('baseclass', 'rpc', '_', read('cortex/activity.js'))({ extend: x => x },
				{ declare: () => async () => null }, x => x).message
		},
		set: {
			useStyles: async () => {},
			status: (live, text) => E('span', {}, [text]),
			box: (title, icon, body, actions) => E('section', {}, [
				E('h3', {}, [title]), ...(body || []),
				...((actions || []).filter(Boolean).map(a => Array.isArray(a) ?
					(typeof a[1] === 'string' ? E('a', { href: a[1] }, [a[0]]) : E('button', { type: 'button', click: a[1] }, [a[0]])) : a))
			]),
			table: () => E('div')
		}
	};
	const view = new Function(...Object.keys(env), read('view/cortex/set/activity.js'))(...Object.values(env));
	return { view, E, document, modal, calls, ui };
}

test('DNS Activity links to DHCP and DNS settings without a technical lecture, and confirms destructive controls', async () => {
	const base = { enabled: true, source: 'dnsmasq', available: true, total: 10, unique: 2, since: 1, apps: [], sites: [], domains: [] };
	const ctx = setup(base);
	const root = ctx.view.render(await ctx.view.load());
	assert.doesNotMatch(root.textContent, /dnsmasq is the router's DNS forwarder/);
	assert.doesNotMatch(root.textContent, /Enable dnsmasq query logging/);
	const settings = [...root.querySelectorAll('a')].find(a => a.textContent === 'DHCP and DNS settings');
	assert.equal(settings.getAttribute('href'), '/admin/network/dhcp');

	const click = label => [...root.querySelectorAll('button')].find(b => b.textContent === label).click();

	click('Reset counts');
	assert.equal(ctx.modal.querySelector('h2').textContent, 'Reset counts?');
	assert.match(ctx.modal.textContent, /DNS log, resolver settings and stored history are kept/);
	assert.equal(ctx.modal.querySelector('button.cbi-button-negative'), null);
	ctx.ui.hideModal();

	click('Stop and clear');
	assert.equal(ctx.modal.querySelector('h2').textContent, 'Stop and clear activity?');
	assert.match(ctx.modal.textContent, /Your DNS resolver and its logs are not changed/);
	const confirm = ctx.modal.querySelector('button.cbi-button-negative');
	assert.ok(confirm);
	assert.equal(ctx.calls.configure.length, 0, 'nothing changes before confirmation');
	confirm.click();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(ctx.calls.configure, ['off']);
	assert.equal(ctx.document.body.contains(ctx.modal), false);
	assert.equal(ctx.calls.snapshot, 2);
});

test('DNS Activity waiting state offers Refresh without writing configuration', async () => {
	const ctx = setup({ enabled: true, source: 'dnsmasq', available: false, starting: true, total: 0, unique: 0, apps: [], sites: [], domains: [] });
	const root = ctx.view.render(await ctx.view.load());
	assert.match(root.textContent, /Starting collector…/);
	const refresh = [...root.querySelectorAll('button')].find(b => b.textContent === 'Refresh');
	assert.ok(refresh, 'waiting state has a retry action');
	refresh.click();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(ctx.calls.snapshot, 2);
	assert.equal(ctx.calls.configure.length, 0);
});

test('DNS Activity tells why the collector has no data instead of starting forever', async () => {
	const base = { enabled: true, source: 'dnsmasq', available: false, total: 0, unique: 0, apps: [], sites: [], domains: [] };
	const ctx = setup({ ...base, queryLogging: false });
	let root = ctx.view.render(await ctx.view.load());
	const hint = 'dnsmasq query logging is off. Turn it on in DHCP and DNS.';
	assert.equal(root.textContent.split(hint).length - 1, 1, 'the hint appears once');
	const hintLink = [...root.querySelectorAll('a')].find(a => a.textContent === hint);
	assert.ok(hintLink);
	assert.equal(hintLink.getAttribute('href'), '/admin/network/dhcp');
	assert.doesNotMatch(root.textContent, /Starting collector…/);

	const stopped = setup({ ...base, starting: false });
	root = stopped.view.render(await stopped.view.load());
	assert.match(root.textContent, /Collector is not running\. Resume collection to start it again\./);
	assert.doesNotMatch(root.textContent, /Starting collector…/);
});
