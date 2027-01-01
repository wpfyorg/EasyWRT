// NODE_PATH=.work/tests/node_modules node --test tests/timeline-view.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/view/cortex/timeline.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/cortex/timeline.css'), 'utf8');

function makeDom(url = 'https://router.test/cgi-bin/luci/admin/timeline') {
	const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url });
	window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
	String.prototype.format ||= window.String.prototype.format;

	function E(tag, attrs = {}, children = []) {
		const el = window.document.createElement(tag);
		for (const [key, value] of Object.entries(attrs || {})) {
			if (value == null || value === false) continue;
			if (typeof value === 'function') el.addEventListener(key, value);
			else el.setAttribute(key, value);
		}
		const add = (item) => {
			if (item == null || item === false) return;
			if (Array.isArray(item)) return item.forEach(add);
			if (item instanceof window.Node) return el.appendChild(item);
			el.appendChild(window.document.createTextNode(String(item)));
		};
		add(children);
		return el;
	}

	const content = (el, children) => {
		const list = [];
		const add = (item) => {
			if (item == null || item === false) return;
			if (Array.isArray(item)) return item.forEach(add);
			list.push(item instanceof window.Node ? item : window.document.createTextNode(String(item)));
		};
		add(children);
		el.replaceChildren(...list);
	};
	return { window, document: window.document, E, content };
}

function at(hour, minute, dayOffset = 0) {
	const d = new Date();
	d.setDate(d.getDate() + dayOffset);
	d.setHours(hour, minute, 0, 0);
	return Math.floor(d.getTime() / 1000);
}

function sampleEvents() {
	return [
		{ time: at(18, 52), category: 'wifi', device: 'AA:BB:CC:DD:EE:01', action: 'Connected', detail: 'Garage-2 · 2.4 GHz', signal: '-57', source: 'Main' },
		{ time: at(18, 41), category: 'wifi', device: 'AA:BB:CC:DD:EE:01', action: 'Disconnected', detail: 'Garage-2 · 2.4 GHz', signal: '-78', source: 'Main' },
		{ time: at(19, 16), category: 'wifi', device: 'AA:BB:CC:DD:EE:02', action: 'Roamed', detail: 'Garage → Main', signal: '-54', source: 'Main' },
		{ time: at(15, 37), category: 'port', device: 'lan1', action: 'Link up', detail: 'Garage · 1 Gbps', signal: 'Main', source: 'Main' },
		{ time: at(16, 11), category: 'system', device: 'DNS filter', action: 'Restarted', detail: 'AdGuard Home', signal: '', source: 'Main' },
		{ time: at(14, 7), category: 'internet', device: 'Internet', action: 'Restored', detail: 'WAN · IPv4 and IPv6', signal: '', source: 'Main' },
		{ time: at(12, 0, -1), category: 'wifi', device: 'AA:BB:CC:DD:EE:02', action: 'Connected', detail: 'Main · 5 GHz', signal: '-60', source: 'Main' }
	];
}

function sampleSnap() {
	return {
		board: { hostname: 'Main' },
		clients: [
			{ mac: 'AA:BB:CC:DD:EE:01', display: 'Solar inverter', name: 'Solar inverter', online: true, kind: 'iot',
				ipaddrs: [ '192.168.1.50' ], ip: '192.168.1.50', signal: -57, via: 'Garage-2 · 2.4 GHz', tech: '2.4 GHz',
				wireless: { iface: { ssid: 'Garage-2', radio: { band: '2.4 GHz' } } } },
			{ mac: 'AA:BB:CC:DD:EE:02', display: 'Phone', name: 'Phone', online: true, kind: 'phone',
				ipaddrs: [ '192.168.1.51' ], ip: '192.168.1.51', signal: -54, via: 'Main · 5 GHz', tech: '5 GHz',
				wireless: { iface: { ssid: 'Main', radio: { band: '5 GHz' } } } }
		],
		ports: [ { device: 'lan1', label: 'LAN 1', up: true, speed: 1000, role: 'lan' } ]
	};
}

async function setup(opts = {}) {
	const { window, E, content } = makeDom(opts.url);
	const polls = [];
	const calls = [];
	let eventsReply = opts.events || { events: sampleEvents(), persistent: true, truncated: !!opts.truncated };
	let fail = opts.fail === true;
	let snap = opts.snap || sampleSnap();

	const stateCalls = [];
	const changeCalls = [];
	const analyticsCalls = [];
	let changes = opts.changes;
	let analytics = opts.analytics;
	let cloudHistory = opts.cloudHistory;
	const rpc = {
		declare: (spec) => {
			if (spec.object === 'easywrt.analytics' && spec.method === 'status') return async () => {
				analyticsCalls.push(true);
				if (analytics === 'throw') throw new Error('denied');
				if (analytics === 'hang') return new Promise(() => {});
				return analytics === undefined
					? { events: true, regions: false, usb: false, geoip: true, running: true }
					: analytics;
			};
			if (spec.object === 'easywrt.cloud' && spec.method === 'history_status') return async () => {
				if (cloudHistory === 'throw') throw new Error('denied');
				return cloudHistory;
			};
			assert.equal(spec.object, 'easywrt.timeline');
			if (spec.method === 'state') return async (time) => {
				stateCalls.push(time);
				if (!opts.state) throw new Error('Method not found');
				return opts.state(time);
			};
			if (spec.method === 'changes') return async (from, to, version) => {
				changeCalls.push(version === undefined ? [ from, to ] : [ from, to, version ]);
				if (!changes) throw new Error('Method not found');
				return typeof changes === 'function' ? changes(from, to, version) : changes;
			};
			assert.equal(spec.method, 'events');
			return async (...args) => {
				calls.push(args);
				if (fail) throw new Error('raw log line secret');
				return typeof eventsReply === 'function' ? eventsReply(...args) : eventsReply;
			};
		}
	};
	const data = {
		useStyles: async () => {},
		loadCss: async () => {},
		isIp6: s => s.startsWith('2001:'),
		v6expand: s => s.replace('::', ':0:0:0:0:0:'),
		load: async () => snap,
		poll: (fn, interval) => polls.push({ fn, interval }),
		icon: (name, cls = '') => E('i', { class: `icon ${name} ${cls}`.trim() }),
		portLabel: (dev) => /^lan(\d+)$/.test(String(dev)) ? 'LAN ' + String(dev).slice(3) : String(dev),
		linkSpeed: (mbps) => mbps >= 1000 ? `${mbps / 1000} Gbps` : `${mbps} Mbps`,
		fmtDuration: (s) => { const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return h ? `${h}h ${m}m` : m ? `${m}m` : `${Math.floor(s)}s`; }
	};
	const L = { url: (p) => '/cgi-bin/luci/' + p };
	const view = window.Function('view', 'rpc', 'dom', 'ui', 'data', 'cui', 'E', 'L', '_', 'window', source)(
		{ extend: (x) => x }, rpc, { content }, {}, data,
		{ side: (nodes) => E('div', { class: 'side-host' }, nodes),
			client: (c, px, cls) => E('img', { class: `pic ${cls}`, 'data-mac': c.mac, 'data-kind': c.kind || '', 'data-dev': c.dev ? '1' : '', width: String(px) }) },
		E, L, (s) => s, window);
	const loaded = await view.load();
	const root = view.render(loaded);
	window.document.body.appendChild(root);
	return {
		window, root, view, polls, calls, stateCalls, changeCalls, analyticsCalls,
		setAnalytics: (v) => { analytics = v; },
		setChanges: (v) => { changes = v; },
		setEvents: (v) => { eventsReply = v; },
		setFail: (v) => { fail = v; },
		setSnap: (v) => { snap = v; }
	};
}

const texts = (nodes) => Array.from(nodes, (n) => n.textContent.trim());
const rows = (root) => Array.from(root.querySelectorAll('.ew-tl-ev'));

test('timeline renders filters with counts, resolved device names, hour rail and links', async () => {
	const ctx = await setup();
	const { root, view, polls } = ctx;

	assert.equal(polls.length, 1);
	assert.equal(polls[0].interval, 15);
	assert.equal(view.date, new Date().toLocaleDateString('en-CA'));
	assert.equal(rows(root).length, 6);

	const filters = texts(root.querySelectorAll('.ew-tl-filter'));
	assert.deepEqual(filters, [ 'All events6', 'Devices0', 'Wi-Fi & mesh3', 'Internet1', 'VPN & routing0', 'System & services1', 'Ethernet ports1' ]);
	assert.equal(root.querySelector('.ew-tl-title h1').textContent, 'Today’s events');
	assert.equal(root.querySelector('.ew-tl-head .ew-tl-count').textContent, '6 groups');

	const devices = texts(root.querySelectorAll('.ew-tl-device'));
	assert.deepEqual(devices, [ 'All devices', 'DNS filter', 'Internet', 'LAN 1', 'Phone', 'Solar inverter' ]);
	assert.equal(rows(root).some((r) => r.textContent.includes('AA:BB:CC')), false);
	assert.equal(rows(root)[0].querySelector('.ew-tl-dev').textContent, 'Phone');
	assert.equal(rows(root)[0].querySelector('.ew-tl-act').textContent, 'Roamed');
	assert.equal(rows(root)[0].querySelector('.ew-tl-act').className, 'ew-tl-act info');
	assert.equal(rows(root)[0].querySelector('.ew-tl-signal').textContent, '−54 dBm');
	const hour = String(new Date().getHours()).padStart(2, '0');
	assert.equal(root.querySelector('.ew-tl-rail .ew-tl-rail-row .ew-tl-hour').textContent, hour + ':00');
	assert.match(root.querySelector('.ew-tl-rail .ew-tl-day-h').textContent, /^Today \d\d-\d\d$/);

	const solar = rows(root).find((r) => r.textContent.includes('Solar inverter'));
	assert.equal(solar.querySelector('.ew-tl-act').textContent, 'Connected');
	assert.equal(solar.querySelector('.ew-tl-act').className, 'ew-tl-act ok');
	assert.equal(solar.querySelector('.ew-tl-dev a').getAttribute('href'), '/cgi-bin/luci/admin/clients#client=AA%3ABB%3ACC%3ADD%3AEE%3A01');
	const port = rows(root).find((r) => r.textContent.includes('LAN 1'));
	assert.equal(port.querySelector('.ew-tl-dev a').getAttribute('href'), '/cgi-bin/luci/admin/ports#port=lan1');
	assert.equal(root.querySelector('.ew-tl-side-links a').getAttribute('href'), '/cgi-bin/luci/admin/ports#ports');
	assert.equal(root.querySelector('.ew-tl-allports').getAttribute('href'), '/cgi-bin/luci/admin/ports#ports');
	assert.ok(root.querySelector('.ew-tl-mobile'));
	assert.equal(root.querySelector('.ew-tl-state').hidden, true);
});

test('event type and device filters combine, update hash and show device state', async () => {
	const ctx = await setup();
	const { root, view, window } = ctx;

	const wifi = Array.from(root.querySelectorAll('.ew-tl-filter')).find((b) => b.textContent.includes('Wi-Fi & mesh'));
	wifi.click();
	assert.equal(view.category, 'wifi');
	assert.equal(rows(root).length, 3);
	assert.equal(root.querySelector('.ew-tl-head .ew-tl-count').textContent, '3 groups');

	const solar = Array.from(root.querySelectorAll('.ew-tl-device')).find((b) => b.textContent.trim() === 'Solar inverter');
	solar.click();
	assert.equal(view.deviceKey, 'mac:AA:BB:CC:DD:EE:01');
	assert.equal(rows(root).length, 2);
	assert.equal(window.location.hash, '#device=AA%3ABB%3ACC%3ADD%3AEE%3A01');

	const state = root.querySelector('.ew-tl-state');
	assert.equal(state.hidden, false);
	assert.equal(state.querySelector('strong').textContent, 'Connected to Garage-2');
	assert.equal(state.querySelector('.ew-tl-state-detail').textContent, '2.4 GHz · −57 dBm');
	assert.equal(state.querySelector('a').getAttribute('href'), '/cgi-bin/luci/admin/clients#client=AA%3ABB%3ACC%3ADD%3AEE%3A01');

	// Mobile selects drive the same filters.
	view.mCat.value = '';
	view.mCat.dispatchEvent(new window.Event('change'));
	assert.equal(view.category, null);
	view.mDev.value = '';
	view.mDev.dispatchEvent(new window.Event('change'));
	assert.equal(view.deviceKey, null);
	assert.equal(rows(root).length, 6);
	assert.equal(root.querySelector('.ew-tl-state').hidden, true);

	view.mCat.value = 'port';
	view.mCat.dispatchEvent(new window.Event('change'));
	assert.equal(rows(root).length, 1);
	assert.equal(window.location.hash, '#ports');
});

test('deep links #ports, #port and #device select filters and port state', async () => {
	let ctx = await setup({ url: 'https://router.test/cgi-bin/luci/admin/timeline#ports' });
	assert.equal(ctx.view.category, 'port');
	assert.equal(rows(ctx.root).length, 1);

	ctx = await setup({ url: 'https://router.test/cgi-bin/luci/admin/timeline#port=lan1' });
	assert.equal(ctx.view.category, 'port');
	assert.equal(ctx.view.deviceKey, 'port:lan1');
	assert.equal(rows(ctx.root).length, 1);
	let state = ctx.root.querySelector('.ew-tl-state');
	assert.equal(state.hidden, false);
	assert.equal(state.querySelector('strong').textContent, 'Link up');
	assert.equal(state.querySelector('.ew-tl-state-detail').textContent, 'LAN 1 · 1 Gbps');
	assert.equal(state.querySelector('a').getAttribute('href'), '/cgi-bin/luci/admin/ports#port=lan1');

	ctx = await setup({ url: 'https://router.test/cgi-bin/luci/admin/timeline#device=192.168.1.50' });
	assert.equal(ctx.view.deviceKey, 'mac:AA:BB:CC:DD:EE:01');
	assert.equal(rows(ctx.root).length, 2);
	assert.equal(ctx.root.querySelector('.ew-tl-state strong').textContent, 'Connected to Garage-2');

	ctx.window.location.hash = '#port=lan1';
	ctx.window.dispatchEvent(new ctx.window.Event('hashchange'));
	assert.equal(ctx.view.deviceKey, 'port:lan1');
	assert.equal(rows(ctx.root).length, 1);
});

test('ports unavailable still matches #port to a port event', async () => {
	const snap = sampleSnap();
	snap.ports = [];
	const ctx = await setup({ url: 'https://router.test/cgi-bin/luci/admin/timeline#port=lan1', snap });
	assert.equal(ctx.view.category, 'port');
	assert.equal(ctx.view.deviceKey, 'port:lan1');
	assert.equal(rows(ctx.root).length, 1);
	assert.equal(ctx.view.infoForRaw('lan1', 'port').key, 'port:lan1');
	assert.equal(rows(ctx.root)[0].querySelector('.ew-tl-dev').textContent, 'lan1');
	assert.equal(rows(ctx.root)[0].querySelector('.ew-tl-dev a').getAttribute('href'), '/cgi-bin/luci/admin/ports#port=lan1');
});

test('empty fragment navigation resets URL-controlled filters', async () => {
	const ctx = await setup({ url: 'https://router.test/cgi-bin/luci/admin/timeline#port=lan1' });
	assert.equal(ctx.view.category, 'port');
	assert.equal(ctx.view.deviceKey, 'port:lan1');
	ctx.window.location.hash = '';
	ctx.window.dispatchEvent(new ctx.window.Event('hashchange'));
	assert.equal(ctx.view.category, null);
	assert.equal(ctx.view.deviceKey, null);
	assert.equal(ctx.view.deviceValue, '');
	assert.equal(rows(ctx.root).length, 6);
});

test('date selector and previous day filter by local day', async () => {
	const ctx = await setup();
	const { root, view } = ctx;
	root.querySelector('.ew-tl-date-btn').click();
	assert.equal(rows(root).length, 1);
	assert.equal(rows(root)[0].textContent.includes('Connected'), true);
	assert.equal(root.querySelector('.ew-tl-head .ew-tl-count').textContent, '1 group');
	assert.match(root.querySelector('.ew-tl-head .ew-tl-date-label').textContent, /^Yesterday,/);

	view.dateInput.value = new Date().toLocaleDateString('en-CA');
	view.dateInput.dispatchEvent(new ctx.window.Event('change'));
	assert.equal(rows(root).length, 6);

	// The day before continues in the same list under its own header.
	const more = root.querySelector('.ew-tl-more');
	assert.match(more.textContent, /^Show Yesterday \d\d-\d\d$/);
	more.click();
	for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
	assert.equal(rows(root).length, 7);
	assert.equal(view.days.length, 2);
	assert.match(root.querySelector('.ew-tl-dayrow').textContent, /^Yesterday \d\d-\d\d · 1 group$/);
	assert.equal(root.querySelectorAll('.ew-tl-rail .ew-tl-day-h').length, 2);
	assert.equal(root.querySelector('.ew-tl-head .ew-tl-count').textContent, '6 groups');
	// Nothing older is known, so the list ends there.
	assert.equal(root.querySelector('.ew-tl-more'), null);
});

test('device search works on the selected day without undefined events', async () => {
	const ctx = await setup();
	const { root, view, window } = ctx;
	const search = root.querySelector('.ew-tl-search input');

	root.querySelector('.ew-tl-date-btn').click();
	search.value = 'solar';
	search.dispatchEvent(new window.Event('input'));
	assert.deepEqual(texts(root.querySelectorAll('.ew-tl-device')), [ 'All devices' ]);

	search.value = 'phone';
	search.dispatchEvent(new window.Event('input'));
	assert.deepEqual(texts(root.querySelectorAll('.ew-tl-device')), [ 'All devices', 'Phone' ]);

	view.dateInput.value = new Date().toLocaleDateString('en-CA');
	view.dateInput.dispatchEvent(new window.Event('change'));
	search.value = 'solar';
	search.dispatchEvent(new window.Event('input'));
	assert.deepEqual(texts(root.querySelectorAll('.ew-tl-device')), [ 'All devices', 'Solar inverter' ]);
});

test('failed loads show a safe error and truncated results say so', async () => {
	let ctx = await setup({ fail: true });
	assert.equal(ctx.root.querySelectorAll('.ew-tl-ev').length, 0);
	assert.match(ctx.root.querySelector('.ew-tl-empty').textContent, /Timeline unavailable/);
	assert.doesNotMatch(ctx.root.textContent, /secret|raw log/);

	ctx = await setup({ truncated: true, events: { events: sampleEvents(), persistent: true, truncated: true } });
	assert.match(ctx.root.querySelector('.ew-tl-note').textContent, /most recent events/);

	// Malformed events are dropped, and a failed refresh keeps the last good list.
	ctx = await setup({ events: { events: [ null, { time: 'bad', action: 'x' }, sampleEvents()[0] ], persistent: false, truncated: false } });
	assert.equal(rows(ctx.root).length, 1);
	ctx.setFail(true);
	await ctx.polls[0].fn();
	assert.equal(rows(ctx.root).length, 1);
});

test('ip device selection follows the client once a refreshed snapshot resolves it', async () => {
	const snap = sampleSnap();
	const ip = '192.0.2.10';
	const events = sampleEvents();
	events.unshift({ time: at(20, 5), category: 'device', device: ip, action: 'Joined', detail: '', signal: '', source: 'Main' });
	const ctx = await setup({ snap, events: { events, persistent: true, truncated: false } });
	const { root, view, window } = ctx;

	const ipButton = Array.from(root.querySelectorAll('.ew-tl-device')).find((b) => b.textContent.trim() === ip);
	assert.ok(ipButton);
	ipButton.click();
	assert.equal(view.deviceKey, 'ip:' + ip);
	assert.equal(rows(root).length, 1);
	assert.equal(view.mDev.value, 'ip:' + ip);

	const nextSnap = sampleSnap();
	nextSnap.clients.push({ mac: 'AA:BB:CC:DD:EE:99', display: 'New laptop', online: true, kind: 'laptop',
		ipaddrs: [ ip ], ip, via: 'Main · 5 GHz' });
	ctx.setSnap(nextSnap);
	view.snapAt = 0;
	await ctx.polls[0].fn();

	assert.equal(view.deviceKey, 'mac:AA:BB:CC:DD:EE:99');
	assert.equal(rows(root).length, 1);
	assert.equal(rows(root)[0].querySelector('.ew-tl-dev').textContent, 'New laptop');
	assert.equal(view.mDev.value, 'mac:AA:BB:CC:DD:EE:99');
	assert.equal(window.location.hash, '#device=' + encodeURIComponent('AA:BB:CC:DD:EE:99'));
	const selected = root.querySelectorAll('.ew-tl-device[aria-pressed="true"]');
	assert.equal(selected.length, 1);
	assert.equal(selected[0].textContent.trim(), 'New laptop');

	ctx.setSnap(snap);
	ctx.setEvents({ events: [ { ...events[0], device: 'AA:BB:CC:DD:EE:99' } ] });
	view.snapAt = 0;
	await ctx.polls[0].fn();
	assert.equal(view.deviceKey, 'mac:AA:BB:CC:DD:EE:99');
	assert.equal(rows(root).length, 1);
});

test('missing USB drive notice follows analytics status and stays hidden on errors', async () => {
	const missing = { events: true, regions: false, usb: true, geoip: true, running: true, usbReady: false, pending: true };
	const note = (root) => Array.from(root.querySelectorAll('.ew-tl-nohistory')).find((p) => p.getAttribute('role') === 'status');

	const ctx = await setup({ analytics: missing });
	await new Promise((r) => setTimeout(r, 0));
	const el = note(ctx.root);
	assert.ok(el);
	assert.equal(el.hidden, false);
	assert.match(el.textContent, /approved drive is missing/);
	assert.match(el.textContent, /kept on the router/);
	assert.match(el.textContent, /saved to the drive when it returns/);
	assert.match(el.textContent, /power cut before then can lose a day or more/);

	ctx.setAnalytics({ ...missing, usbState: 'unapproved' });
	await ctx.polls[0].fn();
	await new Promise((r) => setTimeout(r, 0));
	assert.match(note(ctx.root).textContent, /needs your approval again.*only sent to EasyWRT Cloud when cloud history is turned on/);
	assert.ok(note(ctx.root).querySelector('a'));

	// Existing refresh updates and hides it without a new timer.
	ctx.setAnalytics({ ...missing, usbReady: true, pending: false });
	await ctx.polls[0].fn();
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(note(ctx.root).hidden, true);
	ctx.setAnalytics(missing);
	await ctx.polls[0].fn();
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(note(ctx.root).hidden, false);

	// Normal, stopped, events off, empty object and RPC errors show nothing.
	for (const value of [
		{ ...missing, usbReady: true },
		{ ...missing, running: false },
		{ ...missing, events: false },
		{ ...missing, pending: undefined },
		{},
		'throw',
	]) {
		const other = await setup({ analytics: value });
		await new Promise((r) => setTimeout(r, 0));
		assert.equal(note(other.root).hidden, true);
		assert.equal(rows(other.root).length, 6);
	}

	// A hanging analytics call does not delay or break the page or its refresh.
	const slow = await setup({ analytics: 'hang' });
	assert.equal(rows(slow.root).length, 6);
	await slow.polls[0].fn();
	assert.equal(rows(slow.root).length, 6);
	assert.equal(note(slow.root).hidden, true);
	assert.equal(slow.analyticsCalls.length, 1);

	// Never ask to turn on recording that is already on.
	const fresh = await setup({ analytics: missing });
	await new Promise((r) => setTimeout(r, 0));
	const shown = () => Array.from(fresh.root.querySelectorAll('.ew-tl-nohistory')).filter((p) => !p.hidden);
	assert.equal(shown().length, 1);
	assert.match(shown()[0].textContent, /approved drive/);
	await fresh.polls[0].fn();
	assert.equal(shown().length, 1);
	assert.match(shown()[0].textContent, /approved drive/);

	// The notice says whether history is sent, for cloud copy off and on.
	const off = await setup({ analytics: missing, cloudHistory: { enabled: false } });
	await new Promise((r) => setTimeout(r, 0));
	assert.match(note(off.root).textContent, /Timeline history is never sent to EasyWRT Cloud/);
	const on = await setup({ analytics: missing, cloudHistory: { enabled: true } });
	await new Promise((r) => setTimeout(r, 0));
	assert.match(note(on.root).textContent, /Timeline history is sent to EasyWRT Cloud because cloud history is turned on/);
});

test('empty port filter, equivalent IPv6 addresses and failed client refresh', async () => {
	const ctx = await setup({ url: 'https://router.test/cgi-bin/luci/admin/timeline#port=' });
	assert.equal(ctx.view.deviceKey, null);
	assert.equal(ctx.view.category, 'port');
	ctx.view.clients[0].ip6addrs = ['2001:db8::1'];
	assert.equal(ctx.view.findClient('2001:0db8:0:0:0:0:0:1'), ctx.view.clients[0]);
	ctx.setSnap(null);
	ctx.view.snapAt = 0;
	await ctx.polls[0].fn();
	assert.equal(ctx.view.clients.length, 0);
});

test('indexed client and port lookups keep precedence, duplicates and IPv6 forms', async () => {
	const { view } = await setup();
	const c1 = { mac: 'AA:BB:CC:DD:EE:01', display: 'first', ipaddrs: [ '10.0.0.1' ],
		ip6addrs: [ '2001:db8::1', '2001:db8::2', '2001:db8::3' ] };
	const c2 = { mac: 'AA:BB:CC:DD:EE:01', display: 'duplicate mac', ipaddrs: [ '10.0.0.2' ] };
	const c3 = { mac: '10.0.0.1', display: 'mac shaped like ip' };
	const c4 = { mac: 'AA:BB:CC:DD:EE:04', display: 'same ip', ipaddrs: [ '10.0.0.1' ] };
	view.clients = [ c1, c2, c3, c4 ];
	assert.equal(view.findClient('aa:bb:cc:dd:ee:01'), c1);
	assert.equal(view.findClient('10.0.0.1'), c3, 'MAC match wins over address match');
	assert.equal(view.findClient('10.0.0.2'), c2);
	assert.equal(view.findClient('2001:0db8:0:0:0:0:0:1'), c1);
	assert.equal(view.findClient('2001:0db8:0:0:0:0:0:3'), c1);

	view.clients = [
		{ mac: 'AA:BB:CC:DD:EE:05', ipaddrs: [ '10.0.0.9' ] },
		{ mac: 'AA:BB:CC:DD:EE:06', ipaddrs: [ '10.0.0.9' ] }
	];
	assert.equal(view.findClient('10.0.0.9').mac, 'AA:BB:CC:DD:EE:05', 'first duplicate address wins');

	const p1 = { device: 'lan1', label: 'shared' };
	const p2 = { device: 'shared', label: 'LAN 2' };
	const p3 = { device: 'eth9', label: 'LAN 9' };
	const p4 = { device: 'lan1', label: 'other' };
	view.ports = [ p1, p2, p3, p4 ];
	assert.equal(view.findPort('shared'), p2, 'device match wins over earlier label match');
	assert.equal(view.findPort('LAN1'), p1);
	assert.equal(view.findPort('lan1'), p1, 'first duplicate device wins');
	assert.equal(view.findPort('LAN 2'), p2, 'label lower-case match wins before exact fallback');
	assert.equal(view.findPort('lan9'), p3, 'portLabel fallback matches label exactly');

	// Replacing the arrays rebuilds the maps.
	view.clients = [ c1 ];
	assert.equal(view.findClient('10.0.0.2'), null);
	view.ports = [ p2 ];
	assert.equal(view.findPort('lan1'), null);
});

test('timeline css keeps the desktop rail and mobile vertical list', () => {
	assert.match(css, /\.ew-tl-body\s*\{[^}]*grid-template-columns:\s*190px minmax\(0, 1fr\)/);
	assert.match(css, /@media \(max-width: 768px\)/);
	assert.match(css, /\.ew-tl-railcol\s*\{\s*display:\s*none;/);
	assert.match(css, /\.ew-tl-scroll\s*\{\s*overflow:\s*visible;/);
	assert.match(css, /\.ew-tl-mobile\s*\{[^}]*display:\s*block;[^}]*padding-left:\s*16px/);
	assert.match(css, /grid-template-areas:\s*"time icon dev act" "time icon detail signal"/);
	assert.match(css, /\.ew-tl-ev > \*\s*\{[^}]*min-width:\s*0/);
	assert.doesNotMatch(css, /gradient|animation|@keyframes/i);
});


test('keyboard focus stays on the equivalent control after redraws', async () => {
	const ctx = await setup();
	const { root, view } = ctx;
	const doc = root.ownerDocument;

	const filter = Array.from(root.querySelectorAll('.ew-tl-filter')).find((b) => b.textContent.includes('Wi-Fi & mesh'));
	filter.focus();
	filter.click();
	const activeFilter = doc.activeElement;
	assert.ok(activeFilter && activeFilter.classList.contains('ew-tl-filter'));
	assert.equal(activeFilter.textContent.includes('Wi-Fi & mesh'), true);
	assert.equal(activeFilter.getAttribute('aria-pressed'), 'true');

	const device = Array.from(root.querySelectorAll('.ew-tl-device')).find((b) => b.textContent.trim() === 'Solar inverter');
	device.focus();
	device.click();
	const activeDevice = doc.activeElement;
	assert.equal(activeDevice.classList.contains('ew-tl-device'), true);
	assert.equal(activeDevice.textContent.trim(), 'Solar inverter');
	assert.equal(activeDevice.getAttribute('aria-pressed'), 'true');

	const link = root.querySelector('.ew-tl-ev .ew-tl-dev a');
	const href = link.getAttribute('href');
	link.focus();
	assert.equal(doc.activeElement, link);
	view.drawEvents(view.events.filter((e) => view.eventKey(e) === view.deviceKey), view.events);
	assert.equal(doc.activeElement.getAttribute('href'), href);
	assert.notEqual(doc.activeElement, link);

	const stateLink = root.querySelector('.ew-tl-state a');
	stateLink.focus();
	view.drawState();
	assert.equal(doc.activeElement.getAttribute('href'), stateLink.getAttribute('href'));
	assert.notEqual(doc.activeElement, stateLink);

	const foot = root.querySelector('.ew-tl-more');
	foot.focus();
	view.drawFoot();
	assert.equal(doc.activeElement.classList.contains('ew-tl-more'), true);
	assert.notEqual(doc.activeElement, foot);

	// The 15 second refresh keeps focus on an event link and a filter button.
	const refreshedLink = root.querySelector('.ew-tl-ev .ew-tl-dev a');
	refreshedLink.focus();
	await ctx.polls[0].fn();
	assert.ok(doc.activeElement.closest('.ew-tl-ev'));
	assert.equal(doc.activeElement.getAttribute('href'), refreshedLink.getAttribute('href'));

	const refreshedFilter = Array.from(root.querySelectorAll('.ew-tl-filter')).find((b) => b.getAttribute('aria-pressed') === 'true');
	refreshedFilter.focus();
	await ctx.polls[0].fn();
	assert.equal(doc.activeElement.classList.contains('ew-tl-filter'), true);
	assert.equal(doc.activeElement.getAttribute('aria-pressed'), 'true');

	// Focus on a device button survives a direct drawDevices replacement.
	const refreshedDevice = root.querySelector('.ew-tl-device[aria-pressed="true"]');
	refreshedDevice.focus();
	view.drawDevices();
	assert.equal(doc.activeElement.classList.contains('ew-tl-device'), true);
	assert.equal(doc.activeElement.getAttribute('aria-pressed'), 'true');
});

function pointer(win, el, type, opts = {}) {
	const ev = new win.MouseEvent(type, { bubbles: true, cancelable: true, clientY: opts.clientY || 0 });
	Object.defineProperty(ev, 'pointerType', { value: opts.pointerType || 'mouse' });
	Object.defineProperty(ev, 'pointerId', { value: 1 });
	el.dispatchEvent(ev);
	return ev;
}

const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };

function historyFixture() {
	const items = [
		{ time: at(18, 41) + 20, mac: 'aa:bb:cc:dd:ee:01', name: 'inverter', kind: 'offline', from: true, to: false,
			uplink: { id: 'ap1', name: 'Garage AP', kind: 'ap' }, band: '2.4 GHz', ssid: 'Garage-2', signal: -78, ip: '192.168.1.50', session: 17100 },
		{ time: at(19, 16), mac: 'AA:BB:CC:DD:EE:02', name: 'Phone', kind: 'roamed',
			from: { id: 'ap2', name: 'Bedroom AP', kind: 'ap' }, to: { id: 'ap3', name: 'Living Room AP', kind: 'ap' },
			uplink: { id: 'ap3', name: 'Living Room AP', kind: 'ap' }, band: '5 GHz', ssid: 'HomeLab', signal: -54, ip: '192.168.1.51' },
		{ time: at(9, 30), mac: 'AA:BB:CC:DD:EE:03', name: 'Tablet', kind: 'band', from: '2.4 GHz', to: '5 GHz',
			uplink: { id: 'router', name: 'Router', kind: 'router' }, band: '5 GHz', ssid: 'HomeLab', signal: -70, ip: '192.168.1.60' },
		{ time: at(6, 29, -1), mac: 'AA:BB:CC:DD:EE:02', name: 'Phone', kind: 'online', from: false, to: true,
			uplink: { id: 'ap2', name: 'Bedroom AP', kind: 'ap' }, band: '5 GHz', ssid: 'HomeLab', signal: -60, ip: '192.168.1.51' }
	];
	const first = at(0, 10, -1);
	return {
		items, first,
		changes: (from, to) => ({ first, last: at(19, 16), items: items.filter((i) => i.time >= from && (from === at(0, 0) || i.time <= to)).sort((a, b) => b.time - a.time) }),
		state: (time) => ({ time, first, last: at(19, 16), aps: [], clients: [
			{ mac: 'AA:BB:CC:DD:EE:02', name: 'Phone', online: true, ip: '192.168.1.51', uplink: { id: 'ap2', name: 'Bedroom AP', kind: 'ap' },
				band: '5 GHz', ssid: 'HomeLab', signal: -60, since: time - 60 },
			{ mac: 'AA:BB:CC:DD:EE:01', name: 'inverter', online: false, ip: '192.168.1.50', uplink: null, band: null, ssid: null, signal: null, since: null }
		] })
	};
}

test('without recorded history the ruler is today only and points to the collection setting', async () => {
	const ctx = await setup();
	const { root, view } = ctx;
	assert.equal(view.first, null);
	const note = root.querySelector('.ew-tl-nohistory');
	assert.equal(note.hidden, false);
	assert.match(note.textContent, /Keep timeline events/);
	assert.equal(note.querySelector('a').getAttribute('href'), '/cgi-bin/luci/admin/insights');
	assert.equal(root.querySelectorAll('.ew-tl-day-h').length, 1);
	assert.equal(view.rail.getAttribute('role'), 'slider');
	assert.equal(view.atBtn.hidden, true);
	assert.equal(view.mAtBtn.hidden, true);

	// The ruler still moves through the list: a chip scrolls to its event.
	root.querySelector('.ew-tl-more').click();
	await settle();
	const chip = root.querySelector(`.ew-tl-chip[data-time="${at(12, 0, -1)}"]`);
	pointer(ctx.window, chip, 'pointerdown');
	pointer(ctx.window, view.rail, 'pointerup');
	assert.equal(view.at, at(12, 0, -1));
	const hl = root.querySelectorAll('.ew-tl-ev.at');
	assert.equal(hl.length, 1);
	assert.equal(hl[0].getAttribute('aria-current'), 'true');
	assert.equal(hl[0].getAttribute('data-time'), String(at(12, 0, -1)));
	await settle();
	assert.equal(ctx.stateCalls.length, 0);
	assert.equal(root.querySelector('.ew-tl-at').hidden, true);

	// An empty reply with no first timestamp is also no history.
	const empty = await setup({ changes: { first: null, last: null, items: [] } });
	assert.equal(empty.view.first, null);
	assert.equal(empty.root.querySelector('.ew-tl-nohistory').hidden, false);
});

function handshake(actions, start = at(10, 0), device = 'AA:BB:CC:DD:EE:01') {
	return actions.map((action, i) => {
		const dhcp = action.startsWith('Address');
		return { time: start + i, device, action, category: dhcp ? 'device' : 'wifi',
			detail: dhcp ? '192.168.1.50 on br-lan' : 'Starlink-mini 2.4 GHz',
			signal: action === 'Connected' ? -41 : null, source: dhcp ? 'dhcp' : 'hostapd' };
	});
}

const reconnect = ['Disconnected', 'Disconnected', 'Connected', 'Authenticated', 'Associated',
	'Address requested', 'Address requested', 'Address offered', 'Address assigned'];

test('one reconnect keeps all nine steps, both filters, links and expansion on refresh', async () => {
	const events = handshake(reconnect);
	const { view, root, polls } = await setup({ events: { events } });
	assert.equal(rows(root).length, 1);
	const [row] = rows(root);
	assert.equal(row.querySelector('.ew-tl-act').textContent, 'Reconnected');
	assert.match(row.textContent, /Starlink-mini 2.4 GHz.*−41 dBm/);
	assert.match(row.querySelector('a').href, /#client=AA/);
	assert.equal(view.count.textContent, '1 group');
	assert.equal(view.events.length, 9);
	const button = row.querySelector('.ew-tl-toggle');
	assert.equal(button.getAttribute('aria-expanded'), 'false');
	button.focus();
	button.click();
	await polls[0].fn();
	const current = root.querySelector('.ew-tl-toggle');
	assert.equal(current.getAttribute('aria-expanded'), 'true');
	assert.equal(root.ownerDocument.activeElement, current);
	const steps = root.querySelectorAll('.ew-tl-steps > div');
	assert.deepEqual(Array.from(steps, s => s.children[1].textContent), reconnect);
	assert.deepEqual(Array.from(steps, s => s.querySelector('.ew-tl-step-action i').classList[1]),
		['wifi-off', 'wifi-off', 'wifi', 'key-round', 'plug', 'arrow-up', 'arrow-up', 'arrow-down', 'circle-check']);
	assert.ok(steps[0].querySelector('i.wifi-off.warn'));
	assert.ok(steps[8].querySelector('i.circle-check.ok'));
	assert.match(steps[8].textContent, /10:00:08.*192.168.1.50 on br-lan/);
	current.click();
	assert.equal(root.querySelector('.ew-tl-steps').hidden, true);
	for (const category of ['wifi', 'device']) {
		view.setCategory(category);
		assert.equal(rows(root).length, 1);
		assert.equal(view.count.textContent, '1 group');
		assert.equal(view.deviceItems.length, 1);
	}
});

test('history updates preserve expanded details and standalone leases end disconnect groups', async () => {
	const events = handshake(['Disconnected', 'Address requested', 'Address assigned', 'Disconnected', 'Connected']);
	const mac = events[0].device, time = events[0].time;
	const items = [{ kind: 'offline', mac, time: time - 1 }];
	const ctx = await setup({ events: { events }, changes: { items } });
	assert.deepEqual(ctx.view.dayEvents().map(e => e.action), ['Reconnected', 'Address renewed', 'Offline']);
	const button = ctx.root.querySelector('.ew-tl-toggle');
	button.focus();
	button.click();
	ctx.setChanges({ items: [...items, { kind: 'roamed', mac, time: time + 35 }] });
	await ctx.polls[0].fn();
	assert.equal(ctx.view.dayEvents()[0].action, 'Roamed');
	const current = ctx.root.ownerDocument.activeElement;
	assert.ok(current.classList.contains('ew-tl-toggle'));
	assert.equal(current.getAttribute('aria-expanded'), 'true');
	assert.equal(ctx.root.querySelector('#' + current.getAttribute('aria-controls')).children.length, 2);
});

test('earlier offline history preserves expansion and focus on duplicate disconnects', async () => {
	const events = handshake(['Disconnected', 'Disconnected']);
	const ctx = await setup({ events: { events }, changes: { items: [] } });
	const button = ctx.root.querySelector('.ew-tl-toggle');
	button.focus();
	button.click();
	ctx.setChanges({ items: [{ kind: 'offline', mac: events[0].device, time: events[0].time - 1 }] });
	await ctx.polls[0].fn();
	const current = ctx.root.querySelector('.ew-tl-toggle');
	assert.equal(current.getAttribute('aria-expanded'), 'true');
	assert.equal(ctx.root.ownerDocument.activeElement, current);
	assert.equal(ctx.root.querySelectorAll('.ew-tl-steps > div').length, 3);
	assert.ok(ctx.root.querySelector('.ew-tl-step-action i.power.warn'));
});

test('initial handshakes, duplicate disconnects and near-simultaneous sessions stay distinct', async () => {
	const t = at(10, 0);
	const events = [ ...handshake(['Authenticated', 'Associated', 'Connected', 'Address requested', 'Address assigned']),
		...handshake(['Disconnected', 'Connected'], t + 5), ...handshake(['Disconnected', 'Connected'], t + 7),
		...handshake(['Disconnected', 'Disconnected'], t, 'AA:BB:CC:DD:EE:02') ];
	const { view } = await setup({ events: { events } });
	const list = view.dayEvents();
	assert.deepEqual(list.map(e => e.action), ['Reconnected', 'Reconnected', 'Connected', 'Disconnected']);
	assert.deepEqual(list.map(e => e.steps.length), [2, 2, 5, 2]);
	for (const row of list) assert.ok(row.steps.every(e => e.device === row.device));
});

test('same-second RPC ordering, band changes and independent lease renewals', async () => {
	const events = handshake(reconnect);
	const t = events[0].time;
	for (const e of events) e.time = t;
	events.sort((a, b) => a.action.localeCompare(b.action));
	events.push(...handshake(['Address requested', 'Address assigned'], t + 3));
	const changes = { items: [{ kind: 'band', mac: events[0].device, time: t + 1, ssid: 'Home', band: '5 GHz' }] };
	const { view } = await setup({ events: { events }, changes });
	assert.deepEqual(view.dayEvents().map(e => e.action), ['Address renewed', 'Band changed']);
	assert.equal(view.dayEvents()[1].steps.length, 10);
});

test('a confirmed move to another AP includes recent disconnects and a simultaneous band change', async () => {
	const events = handshake(['Disconnected', 'Disconnected']);
	const mac = events[0].device, time = events[0].time + 5;
	const band = { kind: 'band', mac, time, band: '2.4' };
	const roam = { kind: 'roamed', mac, time, from: 'Router', to: 'Garage' };
	for (const items of [[band, roam], [roam, band]]) {
		const { root, view } = await setup({ events: { events }, changes: { items } });
		assert.deepEqual(view.dayEvents().map(e => e.action), ['Roamed']);
		root.querySelector('.ew-tl-toggle').click();
		assert.equal(root.querySelectorAll('.ew-tl-steps > div').length, 4);
		assert.ok(root.querySelector('.ew-tl-step-action i.arrow-down-up.info'));
		assert.ok(root.querySelector('.ew-tl-step-action i.radio-tower.info'));
	}
	const { view } = await setup({ events: { events }, changes: { items: [{ ...roam, time: time + 6 }] } });
	assert.deepEqual(view.dayEvents().map(e => e.action), ['Roamed', 'Disconnected']);
});

test('matching DHCP handshakes and renewals compact separately', async () => {
	const lease = ['Address requested', 'Address offered', 'Address requested', 'Address assigned'];
	const events = handshake([...lease, 'Address requested', 'Address assigned', ...lease]);
	events[0].detail = '';
	events[9].detail = '192.168.1.99 on br-lan';
	const { view } = await setup({ events: { events } });
	const list = view.dayEvents();
	assert.equal(list.length, 6);
	assert.equal(list[5].action, 'Address assigned');
	assert.deepEqual(list[5].steps.map(e => e.action), lease);
	assert.equal(list[4].action, 'Address renewed');
	assert.ok(list.slice(0, 4).every(e => !e.steps));
});

function dhcpAttempt(time, device) {
	const pair = handshake(['Address requested', 'Address offered'], time, device);
	pair[0].detail = '';
	pair[1].time = time;
	return pair;
}

test('DHCP retries span backoff gaps without hiding disconnects or absorbing later sessions', async () => {
	const t = at(19, 5) + 51;
	const events = [0, 1, 3, 8, 16, 33, 64, 123].flatMap(offset => dhcpAttempt(t + offset));
	events.push(...handshake(['Disconnected', 'Disconnected'], t + 74));
	events.push(...dhcpAttempt(t + 30, 'AA:BB:CC:DD:EE:02'));
	const renewal = handshake(['Address requested', 'Address assigned'], at(20, 40));
	renewal[1].time = renewal[0].time;
	events.push(...renewal, ...handshake(['Associated', 'Connected'], at(20, 43)));
	const dora = handshake(['Address requested', 'Address offered', 'Address requested', 'Address assigned'], at(20, 50));
	dora[0].detail = '';
	events.push(...dora);
	const { view, root } = await setup({ events: { events } });
	const list = view.dayEvents();
	assert.deepEqual(list.map(e => e.action),
		['Address assigned', 'Connected', 'Address renewed', 'DHCP retries', 'Disconnected', 'Address requested', 'Address offered']);
	assert.deepEqual(list.map(e => e.steps?.length), [4, 2, 2, 16, 2, undefined, undefined]);
	const retries = list[3];
	assert.equal(retries.tone, 'warn');
	assert.match(retries.meta, /8 attempts.*19:05–19:07/);
	assert.deepEqual(retries.steps.map(e => e.time - t), [0, 1, 3, 8, 16, 33, 64, 123].flatMap(n => [n, n]));
	assert.ok(retries.steps.every(e => e.device === 'AA:BB:CC:DD:EE:01'));
	rows(root)[3].querySelector('button').click();
	assert.equal(root.querySelectorAll('.ew-tl-steps > div').length, 16);
});

test('a single DHCP attempt keeps its rows and a retry gap counts from the next discover', async () => {
	const t = at(9, 0);
	const events = [...dhcpAttempt(t), ...dhcpAttempt(t + 60), ...dhcpAttempt(t + 68), ...dhcpAttempt(t + 400)];
	const { view } = await setup({ events: { events } });
	const list = view.dayEvents();
	assert.deepEqual(list.map(e => e.action), ['Address requested', 'Address offered', 'DHCP retries']);
	assert.ok(list.slice(0, 2).every(e => !e.steps && !e.meta && !('attempts' in e)));
	assert.match(list[2].meta, /^3 attempts/);
});

test('one VPN outage per tunnel until it recovers, across long gaps, and never across days', async () => {
	const event = (offset, action = 'VPN down', device = 'wg0', source = 'wg-check') =>
		({ time: at(10, 0) + offset, category: 'vpn', device, action, source });
	const events = [event(0), event(300, 'VPN down', 'wg1'), event(600), event(610, 'VPN down', 'wg0', 'netifd'),
		event(1200), event(1201, 'VPN up'), event(1202), event(1262, 'VPN link down', 'wg0', 'netifd'), event(1802), event(1900, 'VPN restarted'), event(2000),
		event(2600), event(3200), event(3800), event(4400)];
	const { view, root } = await setup({ events: { events } });
	const list = view.foldRows(view.dayEvents());
	assert.deepEqual(list.map(e => [e.time - at(10, 0), e.action]), [
		[4400, 'VPN down'], [1900, 'VPN was down'], [1262, 'VPN link down'], [1201, 'VPN was down'], [300, 'VPN down']]);
	const [ongoing, ended, , closed, single] = list;
	assert.equal(ongoing.detail, 'Since 10:33');
	assert.equal(ongoing.meta, '5 occurrences');
	assert.deepEqual(ongoing.steps.map(e => e.time - at(10, 0)), [2000, 2600, 3200, 3800, 4400]);
	assert.equal(ended.detail, '10:20–10:31');
	assert.equal(ended.meta, 'Lasted 11m · 2 occurrences');
	assert.deepEqual(ended.steps.map(e => e.time - at(10, 0)), [1202, 1802, 1900]);
	assert.equal(closed.detail, '10:00–10:20');
	assert.match(closed.meta, /^Lasted 20m · 4 occurrences$/);
	assert.deepEqual(closed.steps.map(e => e.time - at(10, 0)), [0, 600, 610, 1200, 1201]);
	assert.equal(closed.steps[4].action, 'VPN up');
	assert.equal(single.steps, undefined);
	assert.ok(list.every(e => e.category === 'vpn'));
	root.querySelector('.ew-tl-toggle').click();
	assert.equal(root.querySelectorAll('.ew-tl-steps i.lock.warn').length, 5);

	// Midnight ends an outage; the next day's down event is its own row.
	const late = at(23, 55), next = at(0, 5, 1);
	const cross = view.foldRows([
		{ time: late, category: 'vpn', device: 'wg0', action: 'VPN down', detail: '', signal: '', source: 'wg-check' },
		{ time: next, category: 'vpn', device: 'wg0', action: 'VPN down', detail: '', signal: '', source: 'wg-check' }
	]);
	assert.equal(cross.length, 2);
	assert.equal(cross[0].steps, undefined);
	assert.equal(cross[1].steps, undefined);

	// Different tunnels stay separate, and a service outage ends on recovery.
	const mixed = view.foldOutages([
		{ time: at(10, 0), category: 'vpn', device: 'wg0', action: 'VPN down', detail: '', signal: '', source: 'wg-check' },
		{ time: at(10, 1), category: 'vpn', device: 'wg1', action: 'VPN down', detail: '', signal: '', source: 'wg-check' },
		{ time: at(10, 5), category: 'system', device: 'adguardhome', action: 'Service failed', detail: '', signal: '', source: 'service' },
		{ time: at(10, 6), category: 'system', device: 'adguardhome', action: 'Service recovered', detail: '', signal: '', source: 'service' },
		{ time: at(10, 7), category: 'vpn', device: 'wg0', action: 'VPN up', detail: '', signal: '', source: 'wg-check' }
	]);
	const byAction = mixed.map(e => [e.device, e.action, e.steps?.length]);
	assert.deepEqual(byAction, [ [ 'wg0', 'VPN was down', 2 ], [ 'wg1', 'VPN down', undefined ], [ 'adguardhome', 'Service was down', 2 ] ]);
});

test('authentication bursts keep the warning and count without crossing radios or successes', async () => {
	const failed = 'Authentication failed';
	const events = handshake([failed, failed, failed, failed, failed, 'Connected', failed]);
	events[4].detail = 'phy0-ap1';
	const { root, view } = await setup({ events: { events } });
	assert.deepEqual(view.dayEvents().map(e => e.action), [failed, 'Connected', failed, failed]);
	const burst = rows(root)[3];
	assert.equal(burst.querySelector('.ew-tl-act.warn').textContent, failed);
	assert.match(burst.textContent, /4 attempts/);
	burst.querySelector('button').click();
	assert.equal(burst.querySelectorAll('.ew-tl-steps i.circle-x.warn').length, 4);
});

test('failures, incomplete joins, unkeyed devices and expired attempts remain visible', async () => {
	const actions = ['Disconnected', 'Authenticated', 'Authentication failed', 'Connected', 'Address refused', 'Associated'];
	const events = [...handshake(actions), ...handshake(['Connected'], at(10, 0) + 18),
		...handshake(['Disconnected', 'Connected'], at(10, 1), 'unknown')];
	const { view } = await setup({ events: { events } });
	assert.deepEqual(view.dayEvents().map(e => e.action), events.map(e => e.action).reverse());
});

test('a roam replaces routine connection steps, not failures or another client', async () => {
	const fx = historyFixture();
	const { view } = await setup({ changes: fx.changes, state: fx.state });
	const event = sampleEvents().find(e => e.action === 'Roamed');
	view.events = ['Authenticated', 'Associated', 'Connected', 'Address requested', 'Address offered', 'Address assigned', 'Authentication failed', 'Address refused'].map(action => ({ ...event, time: event.time - 35, action }));
	view.events.push({ ...event, device: 'AA:BB:CC:DD:EE:99', action: 'Associated' });
	const actions = view.dayEvents().map(e => e.action);
	assert.equal(actions.filter(a => a === 'Associated').length, 1);
	for (const a of ['Roamed', 'Authentication failed', 'Address refused']) assert.ok(actions.includes(a));
	assert.ok(!actions.includes('Address assigned') && !actions.includes('Connected'));
});

test('recorded changes become readable rows and replace duplicate log lines', async () => {
	const fx = historyFixture();
	const ctx = await setup({ changes: fx.changes, state: fx.state });
	const { root, view } = ctx;
	assert.equal(view.first, fx.first);
	assert.equal(root.querySelector('.ew-tl-nohistory').hidden, true);

	const list = rows(root);
	// 6 log events + 3 changes today, minus the Disconnected and the Roamed log lines they repeat.
	assert.equal(list.length, 7);
	assert.equal(list.filter((r) => r.textContent.includes('Disconnected')).length, 0);
	assert.equal(list.filter((r) => r.querySelector('.ew-tl-act').textContent === 'Roamed').length, 1);

	const roam = list.find((r) => r.querySelector('.ew-tl-act').textContent === 'Roamed');
	assert.equal(roam.querySelector('.ew-tl-dev').textContent, 'Phone');
	assert.equal(roam.querySelector('.ew-tl-detail span').textContent, 'Bedroom AP → Living Room AP');
	assert.equal(roam.querySelector('.ew-tl-meta').textContent, '192.168.1.51');
	assert.equal(roam.querySelector('.ew-tl-signal').className, 'ew-tl-signal good');

	const off = list.find((r) => r.querySelector('.ew-tl-act').textContent === 'Offline');
	assert.equal(off.querySelector('.ew-tl-act').className, 'ew-tl-act warn');
	assert.equal(off.querySelector('.ew-tl-dev').textContent, 'Solar inverter');
	assert.equal(off.querySelector('.ew-tl-detail span').textContent, 'Garage-2 2.4 GHz');
	assert.equal(off.querySelector('.ew-tl-meta').textContent, 'Garage AP · Online for 4h 45m · 192.168.1.50');
	assert.equal(off.querySelector('.ew-tl-signal').textContent, '−78 dBm');
	assert.equal(off.querySelector('.ew-tl-signal').className, 'ew-tl-signal weak');

	const band = list.find((r) => r.querySelector('.ew-tl-act').textContent === 'Band changed');
	assert.equal(band.querySelector('.ew-tl-dev').textContent, 'Tablet');
	assert.equal(band.querySelector('.ew-tl-detail span').textContent, 'HomeLab 5 GHz');
	assert.equal(band.querySelector('.ew-tl-signal').className, 'ew-tl-signal fair');

	// Devices show their picture, also when no longer known; ports keep a line icon.
	assert.equal(roam.querySelector('.ew-tl-icon img.pic').getAttribute('data-mac'), 'AA:BB:CC:DD:EE:02');
	assert.equal(roam.querySelector('.ew-tl-icon img.pic').getAttribute('width'), '28');
	assert.equal(band.querySelector('.ew-tl-icon img.pic').getAttribute('data-mac'), 'AA:BB:CC:DD:EE:03');
	assert.ok(list.find((r) => r.textContent.includes('LAN 1')).querySelector('.ew-tl-icon i.icon.ethernet-port'));
	assert.ok(root.querySelector('.ew-tl-device img[data-mac="AA:BB:CC:DD:EE:02"]'));
	assert.equal(root.querySelector('.ew-tl-device:first-child img'), null);
	assert.match(css, /\.ew-tl-chips\s*\{[^}]*flex-wrap: wrap/);

	// Changes count in the filters: online/offline are devices, roams Wi-Fi.
	const filters = texts(root.querySelectorAll('.ew-tl-filter'));
	assert.equal(filters[1], 'Devices1');
	// The recorded Offline row also contains a Wi-Fi disconnect.
	assert.equal(filters[2], 'Wi-Fi & mesh4');
});

test('AP availability changes read as reports, filter by AP and keep its own log lines', async () => {
	const AP = '02:00:00:00:03:01';
	const t = at(0, 0);
	const snap = sampleSnap();
	snap.clients.push({ mac: AP, display: 'openwrt', online: true, kind: 'router', dev: { src: 'router.png' } });
	const ctx = await setup({ snap,
		events: { events: [ { time: t + 500, category: 'wifi', device: AP, action: 'Disconnected', detail: 'Home', source: 'hostapd' } ] },
		changes: { first: t, last: t + 460, items: [
			{ time: t + 460, mac: AP.toLowerCase(), name: 'Garage', kind: 'ap_online', from: false, to: true, uplink: null, band: null, signal: null, ip: null },
			{ time: t + 100, mac: AP.toLowerCase(), name: 'Garage', kind: 'ap_offline', from: true, to: false, uplink: null, band: null, signal: null, ip: null },
			{ time: t + 90, mac: 'aa:bb:cc:dd:ee:02', name: 'Phone', kind: 'offline', from: true, to: false }
		] } });
	const cells = (row) => [ '.ew-tl-dev', '.ew-tl-act', '.ew-tl-detail' ].map((s) => row.querySelector(s).textContent);
	const ap = () => rows(ctx.root).filter((r) => r.textContent.includes('Garage'));
	assert.deepEqual(ap().map(cells), [ [ 'Garage', 'Reporting again', 'Access Point' ], [ 'Garage', 'Stopped reporting', 'Access Point' ] ]);
	assert.deepEqual(ap().map((r) => r.querySelector('.ew-tl-act').className), [ 'ew-tl-act ok', 'ew-tl-act warn' ]);
	assert.deepEqual(ap().map((r) => r.getAttribute('data-category')), [ 'device', 'device' ]);
	assert.equal(rows(ctx.root).length, 4, 'the Wi-Fi log line of the AP is a separate event');

	// Shared MAC with a client record: AP events and the AP picker entry use kind='ap',
	// while unrelated events for the same MAC keep the normal client image.
	assert.deepEqual(ap().map((r) => [ r.querySelector('.ew-tl-icon img').getAttribute('data-kind'), r.querySelector('.ew-tl-icon img').getAttribute('data-dev') ]), [
		[ 'ap', '' ], [ 'ap', '' ] ]);
	const wifiRow = rows(ctx.root).find((r) => r.querySelector('.ew-tl-act').textContent === 'Disconnected');
	assert.deepEqual([ wifiRow.querySelector('.ew-tl-icon img').getAttribute('data-kind'), wifiRow.querySelector('.ew-tl-icon img').getAttribute('data-dev') ], [ 'router', '1' ]);
	assert.deepEqual(ap().map((r) => r.querySelector('.ew-tl-dev a')), [ null, null ]);
	assert.ok(wifiRow.querySelector('.ew-tl-dev a').getAttribute('href').includes('admin/clients'));
	const pickerBtn = Array.from(ctx.root.querySelectorAll('.ew-tl-device')).find((b) => b.textContent.trim() === 'Garage');
	assert.deepEqual([ pickerBtn.querySelector('img').getAttribute('data-kind'), pickerBtn.querySelector('img').getAttribute('data-dev') ], [ 'ap', '' ]);

	// AP name stays searchable and shown even when a newer Wi-Fi log uses a different label.
	assert.equal(texts(ctx.root.querySelectorAll('.ew-tl-device')).includes('Garage'), true);
	ctx.view.query = 'garage';
	ctx.view.drawDevices();
	assert.deepEqual(texts(ctx.root.querySelectorAll('.ew-tl-device')), [ 'All devices', 'Garage' ]);
	ctx.view.query = 'openwrt';
	ctx.view.drawDevices();
	assert.deepEqual(texts(ctx.root.querySelectorAll('.ew-tl-device')), [ 'All devices', 'Garage' ]);
	ctx.view.query = '';
	ctx.view.drawDevices();

	ctx.view.setDevice('mac:' + AP, AP);
	assert.equal(rows(ctx.root).length, 3);
	assert.equal(ap().length, 2);
});

test('the ruler marker scrolls the list, and the device list at a time opens from a button', async () => {
	const fx = historyFixture();
	const ctx = await setup({ changes: fx.changes, state: fx.state });
	const { root, view, window } = ctx;

	// Today only at first, one evenly spaced row per hour, every hour labelled.
	assert.equal(texts(root.querySelectorAll('.ew-tl-day-h')).length, 1);
	assert.equal(view.rail.getAttribute('role'), 'slider');
	assert.equal(view.rail.getAttribute('tabindex'), '0');
	const hours = root.querySelectorAll('.ew-tl-rail-row');
	assert.equal(hours.length, Math.floor((Date.now() / 1000 - at(0, 0)) / 3600) + 1);
	assert.equal(Array.from(hours).every((r) => /^\d\d:00$/.test(r.querySelector('.ew-tl-hour').textContent)), true);
	assert.equal(view.atBtn.hidden, false);
	assert.match(view.atBtn.textContent, /^Show devices at \d\d:\d\d$/);
	assert.equal(view.nowBtn.hidden, true);

	// Scrolling to the end adds yesterday under its header.
	root.querySelector('.ew-tl-more').click();
	await settle();
	assert.deepEqual(ctx.changeCalls.at(-1), [ at(0, 0, -1), at(0, 0) - 1 ]);
	assert.equal(root.querySelectorAll('.ew-tl-rail .ew-tl-day-h').length, 2);
	assert.match(root.querySelector('.ew-tl-dayrow').textContent, /^Yesterday \d\d-\d\d · 2 groups$/);
	assert.equal(root.querySelectorAll('.ew-tl-rail .ew-tl-day-h ~ .ew-tl-rail-row').length >= 24, true);
	assert.equal(root.querySelector('.ew-tl-more'), null);

	// A chip moves the marker and highlights its event; no device list yet.
	const chip = root.querySelector(`.ew-tl-chip[data-time="${fx.items[3].time}"]`);
	assert.ok(chip);
	assert.equal(chip.className, 'ew-tl-chip ok');
	assert.equal(chip.textContent, '1');
	pointer(window, chip, 'pointerdown');
	pointer(window, view.rail, 'pointerup');
	await settle();
	assert.equal(view.at, fx.items[3].time);
	assert.equal(root.querySelector('.ew-tl-pill').textContent, '06:29:00');
	assert.equal(root.querySelector('.ew-tl-ev.at .ew-tl-act').textContent, 'Online');
	assert.deepEqual(ctx.stateCalls, []);
	assert.equal(root.querySelector('.ew-tl-at').hidden, true);
	assert.equal(rows(root).length > 1, true);
	assert.equal(view.nowBtn.hidden, false);
	assert.equal(view.atBtn.textContent, 'Show devices at 06:29');

	// The button lists the devices at that time, with their pictures.
	view.atBtn.click();
	await settle();
	assert.deepEqual(ctx.stateCalls, [ fx.items[3].time ]);
	assert.equal(view.atBtn.hidden, true);
	const box = root.querySelector('.ew-tl-at');
	assert.equal(box.hidden, false);
	assert.equal(box.querySelector('h2').textContent, 'Devices at 06:29');
	const at6 = Array.from(box.querySelectorAll('.ew-tl-atrow'));
	assert.equal(at6.length, 2);
	assert.equal(at6[0].querySelector('.ew-tl-aticon img.pic').getAttribute('data-mac'), 'AA:BB:CC:DD:EE:02');
	assert.equal(at6[0].querySelector('.ew-tl-dev').textContent, 'Phone');
	assert.equal(at6[0].querySelector('.ew-tl-act').textContent, 'Online');
	assert.equal(at6[0].querySelector('.ew-tl-detail span').textContent, 'Bedroom AP · HomeLab 5 GHz');
	assert.equal(at6[0].querySelector('.ew-tl-meta').textContent, '192.168.1.51');
	assert.equal(at6[0].querySelector('.ew-tl-signal').textContent, '−60 dBm');
	assert.equal(at6[1].className, 'ew-tl-atrow off');
	assert.equal(at6[1].querySelector('.ew-tl-act').textContent, 'Offline');
	assert.ok(rows(root).length > 1);

	// Arrow keys move the marker by a minute and the open list follows.
	view.rail.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
	await settle();
	assert.equal(view.at, fx.items[3].time - 60);
	assert.equal(ctx.stateCalls.at(-1), fx.items[3].time - 60);
	assert.equal(root.querySelector('.ew-tl-pill').textContent, '06:28:00');

	// Dragging fetches once, when the pointer is released.
	const calls = ctx.stateCalls.length;
	pointer(window, root.querySelector(`.ew-tl-rail-row[data-start="${at(6, 0, -1)}"]`), 'pointerdown');
	assert.equal(view.at, at(6, 0, -1));
	pointer(window, view.rail, 'pointermove', { clientY: 5 });
	assert.equal(view.at, at(0, 0, -1));
	await settle();
	assert.equal(ctx.stateCalls.length, calls);
	pointer(window, view.rail, 'pointerup');
	await settle();
	assert.equal(ctx.stateCalls.length, calls + 1);
	assert.equal(ctx.stateCalls.at(-1), at(0, 0, -1));

	// A touch away from the marker picks a time on release, not on touch.
	pointer(window, root.querySelector(`.ew-tl-rail-row[data-start="${at(6, 0, -1)}"]`), 'pointerdown', { pointerType: 'touch' });
	assert.equal(view.at, at(0, 0, -1));
	pointer(window, view.rail, 'pointercancel', { pointerType: 'touch' });
	assert.equal(view.at, at(0, 0, -1));

	// Scrolling the list moves the marker to the top visible event.
	view.syncUntil = 0;
	const listed = rows(root);
	listed.forEach((r, i) => {
		Object.defineProperty(r, 'offsetTop', { value: i * 50 });
		Object.defineProperty(r, 'offsetHeight', { value: 50 });
	});
	view.scroller.scrollTop = 120;
	view.scroller.dispatchEvent(new window.Event('scroll'));
	assert.equal(view.at, Number(listed[2].getAttribute('data-time')));
	assert.equal(root.querySelector('.ew-tl-ev.at'), listed[2]);
	view.scroller.scrollTop = 0;
	view.scroller.dispatchEvent(new window.Event('scroll'));
	assert.equal(view.at, null);
	assert.equal(root.querySelector('.ew-tl-ev.at'), null);
	view.scroller.style.overflowY = 'visible';
	view.scroller.getBoundingClientRect = () => ({ top: -20 });
	listed.forEach((r, i) => { r.getBoundingClientRect = () => ({ bottom: i * 50 - 20 }); });
	window.dispatchEvent(new window.Event('scroll'));
	assert.equal(root.querySelector('.ew-tl-ev.at'), listed[1]);

	// Hide closes the device list; Now returns the marker to now.
	box.querySelector('.ew-tl-close').click();
	assert.equal(root.querySelector('.ew-tl-at').hidden, true);
	assert.equal(view.atBtn.hidden, false);
	view.setAt(at(0, 30, -1));
	let pagePosition;
	window.scrollTo = (x, y) => { pagePosition = [x, y]; };
	view.nowBtn.click();
	assert.deepEqual(pagePosition, [0, 0]);
	assert.equal(view.at, null);
	assert.equal(root.querySelector('.ew-tl-marker'), null);
	assert.equal(root.querySelector('.ew-tl-ev.at'), null);

	// The phone time picker moves the marker on the chosen day.
	view.setAt(at(6, 28, -1));
	await settle();
	view.mTime.value = '06:29:00';
	view.mTime.dispatchEvent(new window.Event('change'));
	await settle();
	assert.equal(view.at, fx.items[3].time);
	view.syncUntil = 0;
	view.atBox.scrollIntoView = () => window.dispatchEvent(new window.Event('scroll'));
	view.mAtBtn.click();
	await settle();
	assert.equal(view.at, fx.items[3].time);
	assert.equal(root.querySelector('.ew-tl-at').hidden, false);
	view.setDate(new Date(fx.items[3].time * 1000).toLocaleDateString('en-CA'));
	assert.equal(view.atBox.hidden, true);
	view.setAt(at(0, 0) - 5);
	view.railKey({ key: 'PageUp', preventDefault() {} });
	assert.equal(view.at, at(0, 0) - 1);
});

test('raw radio interface names give way to the network name', async () => {
	const snap = sampleSnap();
	snap.wifaces = [ { ifname: 'phy1-ap0', ssid: 'HomeLab', radio: { band: '5 GHz' } } ];
	const events = [ { time: at(10, 0), category: 'wifi', device: 'AA:BB:CC:DD:EE:02', action: 'Connected', detail: 'phy1-ap0', signal: '', source: 'hostapd' } ];
	const ctx = await setup({ snap, events: { events } });
	const row = rows(ctx.root)[0];
	assert.equal(row.querySelector('.ew-tl-detail').textContent, 'HomeLab 5 GHz');
	assert.equal(row.querySelector('.ew-tl-signal').textContent, 'Main');
});

test('timeline css styles the ruler chips and marker without decoration', () => {
	assert.match(css, /\.ew-tl-rail\s*\{[^}]*overflow-y:\s*auto/);
	assert.match(css, /\.ew-tl-marker\s*\{[^}]*border-top:\s*2px solid var\(--u-blue\)/);
	assert.match(css, /\.ew-tl-chip\.warn\s*\{[^}]*color:\s*var\(--u-orange\)/);
	assert.match(css, /\.ew-tl-device\s*\{\s*justify-content:\s*flex-start;/);
	assert.match(css, /\.ew-tl-pill\s*\{[^}]*touch-action:\s*none/);
	assert.match(css, /\.ew-tl-scroll\s*\{[^}]*overflow-y:\s*auto/);
});

test('an unchanged version keeps the current change list and a new version refreshes it', async () => {
	const fx = historyFixture();
	const seen = [];
	let reply = { ...fx.changes(at(0, 0, -1), at(0, 0) - 1), version: 'v1' };
	const ctx = await setup({
		changes: (from, to, version) => { seen.push(version); return reply; },
		state: fx.state
	});
	const before = rows(ctx.root).map((r) => r.textContent);
	assert.ok(before.length > 1);
	assert.equal(seen.at(-1), '');
	reply = { same: true, version: 'v1' };
	await ctx.polls[0].fn();
	assert.equal(seen.at(-1), 'v1');
	assert.deepEqual(rows(ctx.root).map((r) => r.textContent), before);
	assert.equal(ctx.view.changesVersion, 'v1');
	const next = fx.changes(at(0, 0, -1), at(0, 0) - 1);
	next.items = [
		{ time: at(19, 30), mac: 'AA:BB:CC:DD:EE:02', name: 'Phone', kind: 'ip', from: '192.168.1.51', to: '192.168.1.52',
			uplink: { id: 'ap2', name: 'Bedroom AP', kind: 'ap' }, band: '5 GHz', ssid: 'HomeLab', signal: -54, ip: '192.168.1.52' },
		...next.items
	];
	reply = { ...next, version: 'v2' };
	await ctx.polls[0].fn();
	assert.equal(seen.at(-1), 'v1');
	assert.equal(ctx.view.changesVersion, 'v2');
	assert.equal(rows(ctx.root).length, before.length + 1);
	// A full reply without a token (e.g. a recovered RPC wrapper) clears the token.
	reply = { first: next.first, last: next.last, items: next.items };
	await ctx.polls[0].fn();
	assert.equal(ctx.view.changesVersion, '');
});

test('day requests stop at the next local midnight across clock changes', async () => {
	const ctx = await setup({ changes: historyFixture().changes });
	for (const day of [ '2026-03-08', '2026-11-01' ]) {
		const start = new Date(day + 'T00:00:00');
		const end = new Date(start);
		end.setDate(end.getDate() + 1);
		await ctx.view.loadDay(day);
		assert.deepEqual(ctx.changeCalls.at(-1), [ start / 1000, end / 1000 - 1 ]);
		assert.deepEqual(ctx.calls.at(-1), [ start / 1000, end / 1000 - 1 ]);
	}
});


test('WAN DHCP lease, IPv6-PD, and PPPoE events render cleanly under Internet filter', async () => {
	const snap = sampleSnap();
	snap.ports.push({ device: 'wan', label: 'WAN', up: true, speed: 1000, role: 'wan' });
	const events = [
		{ time: at(10, 5), category: 'internet', device: 'wan', action: 'WAN lease obtained', detail: '203.0.113.10 (3600s)', signal: '', source: 'udhcpc' },
		{ time: at(10, 4), category: 'internet', device: 'wan', action: 'WAN lease lost', detail: '', signal: '', source: 'udhcpc' },
		{ time: at(10, 3), category: 'internet', device: 'wan6', action: 'IPv6 prefix delegated', detail: '2001:db8:1::/56', signal: '', source: 'odhcp6c' },
		{ time: at(10, 2), category: 'internet', device: 'wan6', action: 'IPv6 prefix lost', detail: '2001:db8:1::/56', signal: '', source: 'odhcp6c' },
		{ time: at(10, 1), category: 'internet', device: 'wan6', action: 'WAN IPv6 assigned', detail: '2001:db8::1/128', signal: '', source: 'odhcp6c' },
		{ time: at(9, 59), category: 'internet', device: 'ppp', action: 'PPP IP assigned', detail: '198.51.100.7', signal: '', source: 'pppd' },
		{ time: at(9, 58), category: 'internet', device: 'ppp', action: 'PPP disconnected', detail: '', signal: '', source: 'pppd' },
		{ time: at(9, 57), category: 'internet', device: 'ppp', action: 'PPP authentication failed', detail: '', signal: '', source: 'pppd' },
		{ time: at(9, 56), category: 'internet', device: 'pppoe', action: 'PPPoE discovery failed', detail: '', signal: '', source: 'pppd' },
		{ time: at(9, 55), category: 'port', device: 'wan', action: 'Link up', detail: '1 Gbps', signal: '', source: 'netifd' }
	];
	const ctx = await setup({ snap, events: { events, persistent: true, truncated: false } });
	const { root, view } = ctx;

	const inet = Array.from(root.querySelectorAll('.ew-tl-filter')).find((b) => b.textContent.includes('Internet'));
	assert.equal(inet.textContent.trim(), 'Internet9');
	inet.click();
	assert.equal(view.category, 'internet');

	const list = rows(root);
	assert.equal(list.length, 9);
	const summary = list.map((r) => [
		r.querySelector('.ew-tl-dev').textContent,
		r.querySelector('.ew-tl-act').textContent,
		r.querySelector('.ew-tl-act').className,
		r.querySelector('.ew-tl-detail').textContent,
		r.querySelector('.ew-tl-signal').textContent
	]);
	assert.deepEqual(summary, [
		[ 'wan', 'WAN lease obtained', 'ew-tl-act ok', '203.0.113.10 (3600s)', 'udhcpc' ],
		[ 'wan', 'WAN lease lost', 'ew-tl-act warn', '', 'udhcpc' ],
		[ 'wan6', 'IPv6 prefix delegated', 'ew-tl-act ok', '2001:db8:1::/56', 'odhcp6c' ],
		[ 'wan6', 'IPv6 prefix lost', 'ew-tl-act warn', '2001:db8:1::/56', 'odhcp6c' ],
		[ 'wan6', 'WAN IPv6 assigned', 'ew-tl-act ok', '2001:db8::1/128', 'odhcp6c' ],
		[ 'ppp', 'PPP IP assigned', 'ew-tl-act ok', '198.51.100.7', 'pppd' ],
		[ 'ppp', 'PPP disconnected', 'ew-tl-act warn', '', 'pppd' ],
		[ 'ppp', 'PPP authentication failed', 'ew-tl-act warn', '', 'pppd' ],
		[ 'pppoe', 'PPPoE discovery failed', 'ew-tl-act warn', '', 'pppd' ]
	]);
	assert.ok(list[0].querySelector('.ew-tl-icon i.icon.globe'));

	// Clicking wan in the Internet device filter stays on Internet and shows only wan lease events.
	const wanDev = Array.from(root.querySelectorAll('.ew-tl-device')).find((b) => b.textContent.trim() === 'wan');
	assert.ok(wanDev);
	wanDev.click();
	assert.equal(view.category, 'internet');
	assert.equal(view.deviceKey, 'name:wan');
	assert.equal(rows(root).length, 2);
	assert.equal(root.querySelector('.ew-tl-title h1').textContent, 'wan');
	assert.equal(ctx.window.location.hash, '#device=wan');

	// Switching to All events or Ethernet ports while name:wan is selected keeps name:wan separate from port:wan.
	const allBtn = Array.from(root.querySelectorAll('.ew-tl-filter')).find((b) => b.textContent.includes('All events'));
	allBtn.click();
	assert.equal(view.category, null);
	assert.equal(view.deviceKey, 'name:wan');
	assert.equal(root.querySelector('.ew-tl-title h1').textContent, 'wan');
	assert.equal(rows(root).length, 2);

	const portBtn = Array.from(root.querySelectorAll('.ew-tl-filter')).find((b) => b.textContent.includes('Ethernet ports'));
	portBtn.click();
	assert.equal(view.category, 'port');
	assert.equal(view.deviceKey, 'name:wan');
	assert.equal(root.querySelector('.ew-tl-title h1').textContent, 'wan');
	assert.equal(rows(root).length, 0);
	const devBtns = Array.from(root.querySelectorAll('.ew-tl-device')).map((b) => [ b.textContent.trim(), b.getAttribute('data-focus-id'), b.getAttribute('aria-pressed') ]);
	assert.deepEqual(devBtns, [
		[ 'All devices', 'device:', 'false' ],
		[ 'wan', 'device:name:wan', 'true' ],
		[ 'WAN', 'device:port:wan', 'false' ]
	]);

	// Deep-linking #port=wan selects only the physical wan port event and shows port state.
	const portCtx = await setup({ url: 'https://router.test/cgi-bin/luci/admin/timeline#port=wan', snap, events: { events, persistent: true, truncated: false } });
	assert.equal(portCtx.view.category, 'port');
	assert.equal(portCtx.view.deviceKey, 'port:wan');
	assert.equal(portCtx.root.querySelector('.ew-tl-title h1').textContent, 'WAN');
	assert.equal(rows(portCtx.root).length, 1);
	assert.equal(rows(portCtx.root)[0].querySelector('.ew-tl-act').textContent, 'Link up');
	assert.equal(portCtx.root.querySelector('.ew-tl-state').hidden, false);
	assert.equal(portCtx.root.querySelector('.ew-tl-state strong').textContent, 'Link up');

	// Deep-linking #device=wan selects only the Internet wan events, not the physical wan port.
	const devCtx = await setup({ url: 'https://router.test/cgi-bin/luci/admin/timeline#device=wan', snap, events: { events, persistent: true, truncated: false } });
	assert.equal(devCtx.view.category, null);
	assert.equal(devCtx.view.deviceKey, 'name:wan');
	assert.equal(devCtx.root.querySelector('.ew-tl-title h1').textContent, 'wan');
	assert.equal(rows(devCtx.root).length, 2);
	assert.equal(devCtx.root.querySelector('.ew-tl-state').hidden, true);
});

test('a truncated snapshot loads the rest of the day and pages by oldest - 1', async () => {
	const base = Math.floor(Date.now() / 1000);
	const newest = { time: base - 5, category: 'system', device: 'router', action: 'Restarted', detail: '', signal: '', source: 'Main' };
	const middle = { time: base - 10, category: 'system', device: 'router', action: 'Service started', detail: '', signal: '', source: 'Main' };
	const oldest = { time: base - 15, category: 'system', device: 'router', action: 'Service stopped', detail: '', signal: '', source: 'Main' };
	const rangeCalls = [];
	let page = 0;
	const ctx = await setup({ truncated: true, events: (...args) => {
		if (args.length === 0) return { events: [ newest ], persistent: true, truncated: true };
		rangeCalls.push(args);
		if (page++ === 0) return { events: [ middle ], persistent: true, truncated: true, oldest: middle.time };
		return { events: [ oldest ], persistent: true, truncated: false, oldest: oldest.time };
	} });
	// Initial snapshot from sample events plus the truncated flag triggers today's fill.
	for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
	assert.equal(rangeCalls.length, 2);
	assert.equal(rangeCalls[1][1], middle.time - 1);
	assert.ok(ctx.view.events.some((e) => e.action === 'Restarted'));
	assert.ok(ctx.view.events.some((e) => e.action === 'Service started'));
	assert.ok(ctx.view.events.some((e) => e.action === 'Service stopped'));
	assert.equal(ctx.view.eventDays.has(ctx.view.date), true);
	assert.equal(ctx.root.querySelector('.ew-tl-note'), null);
});

test('foldRows collapses flaps and mass disconnects while keeping distinct devices honest', async () => {
	const ctx = await setup();
	const { view } = ctx;
	const row = (time, device, action, category = 'wifi') => ({
		time, category, device, action, detail: '', signal: '', source: 'Main'
	});
	const flap = view.foldRows([
		row(at(10, 0), 'AA:BB:CC:DD:EE:01', 'Connected'),
		row(at(10, 5), 'AA:BB:CC:DD:EE:01', 'Disconnected'),
		row(at(10, 10), 'AA:BB:CC:DD:EE:01', 'Reconnected')
	]);
	assert.equal(flap.length, 1);
	assert.equal(flap[0].action, 'Frequent reconnects');
	assert.equal(flap[0].meta, '3 changes · ended online');
	assert.equal(flap[0].detail, '10:00–10:10');
	assert.equal(flap[0].steps.length, 3);
	assert.equal(flap[0].folded, 'flap');

	// A long gap or another day does not merge.
	const spaced = view.foldRows([
		row(at(10, 0), 'AA:BB:CC:DD:EE:01', 'Connected'),
		row(at(10, 5), 'AA:BB:CC:DD:EE:01', 'Disconnected'),
		row(at(12, 0), 'AA:BB:CC:DD:EE:01', 'Reconnected')
	]);
	assert.equal(spaced.length, 3);

	const mass = [];
	for (let i = 0; i < 5; i++)
		mass.push(row(at(10, 0) + i, 'AA:BB:CC:DD:EE:0' + i, 'Disconnected'));
	mass.push(row(at(10, 0) + 30, 'AA:BB:CC:DD:EE:99', 'Connected'));
	const folded = view.foldRows(mass);
	const summary = folded.find((r) => r.folded === 'mass');
	assert.ok(summary);
	assert.equal(summary.action, 'Many devices disconnected');
	assert.equal(summary.meta, '5 devices');
	assert.equal(summary.steps.length, 5);
	assert.equal(folded.filter((r) => r.action === 'Connected').length, 1);

	// Repeated events for only four distinct devices do not count as a mass fold.
	const repeated = [];
	for (let i = 0; i < 6; i++)
		repeated.push(row(at(10, 0) + i, 'AA:BB:CC:DD:EE:0' + (i % 4), 'Disconnected'));
	assert.equal(view.foldRows(repeated).length, 6);

	// A minute boundary and a day boundary stop the window.
	const across = [];
	for (let i = 0; i < 5; i++)
		across.push(row(at(10, 0) + 30 + i * 20, 'AA:BB:CC:DD:EE:1' + i, 'Disconnected'));
	assert.equal(view.foldRows(across).length, 5);

	// An ongoing problem keeps extending while the next change is within an hour.
	const chained = [
		row(at(10, 0), 'AA:BB:CC:DD:EE:01', 'Connected'),
		row(at(10, 25), 'AA:BB:CC:DD:EE:01', 'Disconnected'),
		row(at(10, 50), 'AA:BB:CC:DD:EE:01', 'Reconnected')
	];
	const extended = view.foldRows(chained);
	assert.equal(extended.length, 1);
	assert.equal(extended[0].steps.length, 3);
	assert.equal(extended[0].detail, '10:00–10:50');
	assert.equal(extended[0].meta, '3 changes · ended online');
	// A gap over an hour or a span over six hours starts a new group.
	const gapped = [
		row(at(10, 0), 'AA:BB:CC:DD:EE:01', 'Connected'),
		row(at(10, 25), 'AA:BB:CC:DD:EE:01', 'Disconnected'),
		row(at(12, 0), 'AA:BB:CC:DD:EE:01', 'Reconnected')
	];
	assert.equal(view.foldRows(gapped).length, 3);
	const capped = [0, 1, 2, 3, 4, 5, 6, 7].map((h) => row(at(9 + h, 0), 'AA:BB:CC:DD:EE:01', h % 2 ? 'Disconnected' : 'Connected'));
	assert.equal(view.foldRows(capped).length, 2);

	// Nested connection steps are kept when a folded row is expanded.
	const nested = [ 0, 5, 10 ].map((min) => ({
		...row(at(10, min), 'AA:BB:CC:DD:EE:01', 'Reconnected'),
		steps: [ row(at(10, min), 'AA:BB:CC:DD:EE:01', 'Disconnected'),
			row(at(10, min), 'AA:BB:CC:DD:EE:01', 'Connected') ]
	}));
	const foldedNested = view.foldRows(nested);
	assert.equal(foldedNested.length, 1);
	assert.equal(foldedNested[0].steps.length, 6);
});

test('mass disconnect details name each device', async () => {
	const base = Math.floor(Date.now() / 1000);
	const events = [];
	for (let i = 0; i < 5; i++)
		events.push({ time: base - 10 + i, category: 'wifi', device: `AA:BB:CC:DD:FF:0${i}`, action: 'Disconnected', detail: '', signal: '', source: 'hostapd' });
	const ctx = await setup({ events: { events, persistent: true, truncated: false } });
	const summary = rows(ctx.root).find((r) => r.textContent.includes('Many devices disconnected'));
	assert.ok(summary);
	summary.querySelector('.ew-tl-toggle').click();
	const text = summary.querySelector('.ew-tl-steps').textContent;
	for (let i = 0; i < 5; i++) assert.match(text, new RegExp(`AA:BB:CC:DD:FF:0${i}`));
});

test('refresh asks only for the recent overlap and merges it with the current day', async () => {
	const ctx = await setup();
	const old = sampleEvents()[0];
	const fresh = { time: at(18, 43), category: 'wifi', device: 'AA:BB:CC:DD:EE:02', action: 'Connected', detail: 'Main · 5 GHz', signal: '-50', source: 'Main' };
	const serverTime = Math.floor(Date.now() / 1000) + 3600;
	let args = null;
	ctx.setEvents((...a) => {
		args = a;
		return { events: [ fresh ], persistent: true, truncated: false, time: serverTime };
	});
	await ctx.polls[0].fn();
	assert.equal(args.length, 2);
	assert.equal(args[1], 0);
	assert.ok(args[0] <= Math.floor(Date.now() / 1000));
	assert.equal(ctx.view.lastEventsAt, serverTime);
	assert.ok(ctx.view.events.some((e) => e.action === 'Connected' && e.time === fresh.time));
	assert.ok(ctx.view.events.some((e) => e.action === 'Connected' && e.time === old.time));
});

test('refresh pages through a truncated range and keeps the server cursor', async () => {
	const base = Math.floor(Date.now() / 1000);
	const newest = { time: base - 5, category: 'system', device: 'router', action: 'Restarted', detail: '', signal: '', source: 'Main' };
	const older = { time: base - 30, category: 'system', device: 'router', action: 'Service started', detail: '', signal: '', source: 'Main' };
	const calls = [];
	const serverTime = base + 120;
	let page = 0;
	const ctx = await setup();
	ctx.setEvents((...args) => {
		calls.push(args);
		if (page++ === 0) return { events: [ newest ], persistent: true, truncated: true, oldest: newest.time, time: serverTime };
		return { events: [ older ], persistent: true, truncated: false, oldest: older.time, time: serverTime };
	});
	await ctx.polls[0].fn();
	assert.equal(calls.length, 2);
	assert.equal(calls[0][1], 0);
	assert.equal(calls[1][1], newest.time - 1);
	assert.equal(ctx.view.lastEventsAt, serverTime);
	assert.ok(ctx.view.events.some((e) => e.action === 'Service started'));
	assert.ok(ctx.view.events.some((e) => e.action === 'Restarted'));
});

function pureRow(time, device, action, category = 'wifi', extra = {}) {
	return { time, category, device, action, detail: '', signal: '', source: 'Main', ...extra };
}

test('short dropouts fold into one row and never merge across devices, minutes or midnight', async () => {
	const ctx = await setup();
	const view = ctx.view;
	const A = 'AA:BB:CC:DD:EE:01', B = 'AA:BB:CC:DD:EE:02';
	const one = view.foldDropouts([
		pureRow(at(23, 36), A, 'Online', 'device', { detail: 'Wired', signal: '-50' }),
		pureRow(at(23, 35), A, 'Offline', 'device', { detail: 'Wired', signal: '-70' })
	]);
	assert.equal(one.length, 1);
	assert.equal(one[0].action, 'Back online after 1 min');
	assert.equal(one[0].folded, 'dropout');
	assert.equal(one[0].tone, 'warn');
	assert.equal(one[0].chip, 'power');
	assert.equal(one[0].meta, '23:35–23:36');
	assert.deepEqual(one[0].steps.map(e => e.action), [ 'Offline', 'Online' ]);
	assert.equal(one[0].steps[0].time < one[0].steps[1].time, true);
	const four = view.foldDropouts([
		pureRow(at(10, 0), A, 'Offline', 'device'),
		pureRow(at(10, 4), A, 'Online', 'device')
	]);
	assert.equal(four[0].action, 'Back online after 4 min');

	// More than five minutes, the wrong order, two devices or midnight stay separate.
	const late = view.foldDropouts([
		pureRow(at(10, 0), A, 'Offline', 'device'),
		pureRow(at(10, 6), A, 'Online', 'device')
	]);
	assert.equal(late.length, 2);
	assert.equal(view.foldDropouts([
		pureRow(at(10, 0), A, 'Online', 'device'),
		pureRow(at(10, 1), A, 'Offline', 'device')
	]).length, 2);
	assert.equal(view.foldDropouts([
		pureRow(at(10, 0), A, 'Offline', 'device'),
		pureRow(at(10, 1), B, 'Online', 'device')
	]).length, 2);
	const midnight = view.foldDropouts([
		pureRow(at(23, 58), A, 'Offline', 'device'),
		pureRow(at(0, 1, 1), A, 'Online', 'device')
	]);
	assert.equal(midnight.length, 2);
	assert.equal(midnight.some(e => e.steps), false);
});

test('ongoing instability extends by gap up to a six hour cap and keeps each device separate', async () => {
	const ctx = await setup();
	const view = ctx.view;
	const A = 'AA:BB:CC:DD:EE:01', B = 'AA:BB:CC:DD:EE:02';
	const flap = view.foldFlaps([
		pureRow(at(22, 18), A, 'Offline', 'device'),
		pureRow(at(22, 55), A, 'Online', 'device'),
		pureRow(at(23, 35), A, 'Offline', 'device'),
		pureRow(at(23, 50), A, 'Online', 'device')
	]);
	assert.equal(flap.length, 1);
	assert.equal(flap[0].action, 'Frequent reconnects');
	assert.equal(flap[0].detail, '22:18–23:50');
	assert.equal(flap[0].meta, '4 changes · ended online');
	assert.equal(flap[0].chip, 'triangle-alert');
	assert.deepEqual(flap[0].steps.map(e => e.time), [ at(22, 18), at(22, 55), at(23, 35), at(23, 50) ]);

	const offline = view.foldFlaps([
		pureRow(at(10, 0), A, 'Online', 'device'),
		pureRow(at(10, 5), A, 'Offline', 'device'),
		pureRow(at(10, 10), A, 'Online', 'device'),
		pureRow(at(10, 15), A, 'Offline', 'device')
	]);
	assert.equal(offline[0].meta, '4 changes · ended offline');

	// A gap over an hour starts a new group; two changes alone are not instability.
	const split = view.foldFlaps([
		pureRow(at(10, 0), A, 'Online', 'device'),
		pureRow(at(10, 5), A, 'Offline', 'device'),
		pureRow(at(11, 10), A, 'Online', 'device')
	]);
	assert.equal(split.length, 3);
	assert.equal(view.foldFlaps([
		pureRow(at(10, 0), A, 'Online', 'device'),
		pureRow(at(10, 5), A, 'Offline', 'device')
	]).length, 2);

	// The six hour cap splits a long evening; another MAC with the same name stays separate.
	const capped = view.foldFlaps([0, 1, 2, 3, 4, 5, 6, 7].map((h) =>
		pureRow(at(9 + h, 0), A, h % 2 ? 'Offline' : 'Online', 'device')));
	assert.equal(capped.length, 2);
	const named = view.foldFlaps([
		pureRow(at(10, 0), A, 'Online', 'device', { name: 'arnabs-Mac-mini' }),
		pureRow(at(10, 5), A, 'Offline', 'device', { name: 'arnabs-Mac-mini' }),
		pureRow(at(10, 10), A, 'Online', 'device', { name: 'arnabs-Mac-mini' }),
		pureRow(at(10, 0), B, 'Online', 'device', { name: 'arnabs-Mac-mini' }),
		pureRow(at(10, 5), B, 'Offline', 'device', { name: 'arnabs-Mac-mini' }),
		pureRow(at(10, 10), B, 'Online', 'device', { name: 'arnabs-Mac-mini' })
	]);
	assert.equal(named.length, 2);
	assert.deepEqual(named.map(e => e.device).sort(), [ A, B ]);

	// Midnight splits the group so it is never counted in two days.
	const midnight = view.foldFlaps([
		pureRow(at(23, 40), A, 'Online', 'device'),
		pureRow(at(23, 45), A, 'Offline', 'device'),
		pureRow(at(23, 50), A, 'Online', 'device'),
		pureRow(at(0, 5, 1), A, 'Offline', 'device')
	]);
	assert.equal(midnight.length, 2);
	assert.deepEqual(midnight.map(e => e.steps ? e.steps.length : 1).sort(), [ 1, 3 ]);
	assert.ok(midnight.every(e => (e.steps || [ e ]).every(s =>
		new Date(s.time * 1000).toDateString() === new Date(e.time * 1000).toDateString())));
});

test('a roam merges only the related disconnect for the same device and time', async () => {
	const ctx = await setup();
	const view = ctx.view;
	const A = 'AA:BB:CC:DD:EE:01', B = 'AA:BB:CC:DD:EE:02';
	const roamRow = (time, extra = {}) => pureRow(time, A, 'Roamed', 'wifi', { detail: 'Router → Garage', ...extra });
	const disc = (time, device = A, detail = 'Router') => pureRow(time, device, 'Disconnected', 'wifi', { detail, signal: '-69' });
	for (const [ list, order ] of [
		[ [ disc(at(0, 2)), roamRow(at(0, 2) + 40) ], [ 'Disconnected', 'Roamed' ] ],
		[ [ roamRow(at(0, 2)), disc(at(0, 2) + 20) ], [ 'Roamed', 'Disconnected' ] ],
		[ [ disc(at(0, 2), A, 'Home · 5 GHz'), roamRow(at(0, 2) + 20, { network: 'Home' }) ], [ 'Disconnected', 'Roamed' ] ]
	]) {
		const out = view.foldRoams(list);
		assert.equal(out.length, 1);
		assert.equal(out[0].action, 'Roamed');
		assert.equal(out[0].detail, 'Router → Garage');
		assert.equal(out[0].folded, 'roam');
		assert.deepEqual(out[0].steps.map(e => e.action), order);
	}
	// A different network does not prove the disconnect came from this move.
	assert.equal(view.foldRoams([ disc(at(0, 2), A, 'Starlink 5 GHz'), roamRow(at(0, 2) + 40, { network: 'Home' }) ]).length, 2);
	// Over a minute, another device, or midnight does not merge.
	assert.equal(view.foldRoams([ disc(at(0, 2)), roamRow(at(0, 3) + 1) ]).length, 2);
	assert.equal(view.foldRoams([ disc(at(0, 2), B), roamRow(at(0, 2) + 10) ]).length, 2);
	assert.equal(view.foldRoams([ disc(at(23, 59)), roamRow(at(0, 0, 1)) ]).length, 2);
	// Only the closest related disconnect joins the roam; the other stays visible.
	const two = view.foldRoams([ disc(at(0, 1) + 50), disc(at(0, 2) + 30), roamRow(at(0, 2) + 40) ]);
	assert.equal(two.length, 2);
	assert.equal(two.find(e => e.action === 'Roamed').steps.length, 2);
	assert.equal(two.filter(e => e.action === 'Disconnected').length, 1);
});

test('two devices with the same name are told apart and never share a group', async () => {
	const snap = sampleSnap();
	snap.clients = [
		{ mac: 'AA:BB:CC:DD:EE:01', display: 'arnabs-Mac-mini', name: 'arnabs-Mac-mini', online: true, kind: 'laptop',
			ip: '10.1.1.103', ipaddrs: [ '10.1.1.103' ], via: 'Wired' },
		{ mac: 'AA:BB:CC:DD:EE:02', display: 'arnabs-Mac-mini', name: 'arnabs-Mac-mini', online: true, kind: 'laptop',
			ip: '10.1.1.137', ipaddrs: [ '10.1.1.137' ], wireless: { iface: { ssid: 'Home', radio: { band: '5 GHz' } } } }
	];
	const events = [];
	for (const mac of [ 'AA:BB:CC:DD:EE:01', 'AA:BB:CC:DD:EE:02' ]) {
		events.push(
			{ time: at(10, 0), category: 'wifi', device: mac, action: 'Connected', detail: 'Home', signal: '-50', source: 'hostapd' },
			{ time: at(10, 5), category: 'wifi', device: mac, action: 'Disconnected', detail: 'Home', signal: '-70', source: 'hostapd' },
			{ time: at(10, 10), category: 'wifi', device: mac, action: 'Connected', detail: 'Home', signal: '-50', source: 'hostapd' }
		);
	}
	const ctx = await setup({ snap, events: { events } });
	const deviceLabels = texts(ctx.root.querySelectorAll('.ew-tl-device'));
	assert.ok(deviceLabels.includes('arnabs-Mac-mini · Wired'));
	assert.ok(deviceLabels.includes('arnabs-Mac-mini · Wi-Fi'));
	const list = rows(ctx.root);
	assert.equal(list.length, 2, 'one group per device');
	assert.deepEqual(list.map((r) => r.querySelector('.ew-tl-dev').textContent).sort(),
		[ 'arnabs-Mac-mini · Wi-Fi', 'arnabs-Mac-mini · Wired' ].sort());
	assert.ok(list.every((r) => r.querySelector('.ew-tl-act').textContent === 'Frequent reconnects'));
});

test('grouped rows survive filters, day changes, the at-time view and live refresh while open', async () => {
	const mac = 'AA:BB:CC:DD:EE:01';
	const events = [ 0, 5, 10, 15 ].map((m, i) => ({
		time: at(10, m), category: 'wifi', device: mac, action: i % 2 ? 'Connected' : 'Disconnected',
		detail: 'Home', signal: '-60', source: 'hostapd'
	}));
	events.push({ time: at(11, 0), category: 'system', device: 'router', action: 'Service started', detail: '', signal: '', source: 'procd' });
	const ctx = await setup({ events: { events } });
	const { root, view } = ctx;
	let group = rows(root).find((r) => r.querySelector('.ew-tl-act').textContent === 'Frequent reconnects');
	assert.ok(group);
	assert.equal(group.querySelector('.ew-tl-detail > span').textContent, '10:00–10:15');
	const toggle = group.querySelector('.ew-tl-toggle');
	toggle.focus();
	toggle.click();
	assert.equal(toggle.getAttribute('aria-expanded'), 'true');

	// Device and type filters keep the group together with all its steps.
	view.setDevice('mac:' + mac, mac);
	assert.equal(rows(root).length, 1);
	assert.equal(rows(root)[0].querySelector('.ew-tl-act').textContent, 'Frequent reconnects');
	assert.equal(root.querySelector('.ew-tl-toggle').getAttribute('aria-expanded'), 'true');
	view.setDevice(null, '');
	view.setCategory('device');
	assert.equal(rows(root).length, 0);
	view.setCategory(null);
	group = rows(root).find((r) => r.querySelector('.ew-tl-act').textContent === 'Frequent reconnects');
	assert.equal(group.querySelector('.ew-tl-toggle').getAttribute('aria-expanded'), 'true');
	group.querySelector('.ew-tl-toggle').focus();

	// A live refresh extends the same group; the open toggle stays open and focused.
	ctx.setEvents({ events: [ { time: at(10, 20), category: 'wifi', device: mac, action: 'Disconnected',
		detail: 'Home', signal: '-60', source: 'hostapd' } ], persistent: true, truncated: false });
	await ctx.polls[0].fn();
	group = rows(root).find((r) => r.querySelector('.ew-tl-act').textContent === 'Frequent reconnects');
	assert.equal(group.querySelector('.ew-tl-detail > span').textContent, '10:00–10:20');
	assert.equal(group.querySelector('.ew-tl-meta').textContent, '5 changes · ended offline');
	const current = root.ownerDocument.activeElement;
	assert.ok(current.classList.contains('ew-tl-toggle'));
	assert.equal(current.getAttribute('aria-expanded'), 'true');
	assert.equal(root.querySelector('#' + current.getAttribute('aria-controls')).children.length, 5);

	// Opening the at-time device view leaves the group and its open state alone.
	view.atBtn.click();
	await settle();
	assert.equal(root.querySelector('.ew-tl-at').hidden, false);
	assert.equal(rows(root).find((r) => r.querySelector('.ew-tl-act').textContent === 'Frequent reconnects')
		.querySelector('.ew-tl-toggle').getAttribute('aria-expanded'), 'true');
});

test('the hour rail shows one labelled chip per hour, led by the worst tone', async () => {
	const events = [
		{ time: at(10, 25, -1), category: 'wifi', device: 'AA:BB:CC:DD:EE:01', action: 'Connected', detail: 'Home', signal: '-50', source: 'hostapd' },
		{ time: at(10, 5, -1), category: 'wifi', device: 'AA:BB:CC:DD:EE:01', action: 'Disconnected', detail: 'Home', signal: '-80', source: 'hostapd' }
	];
	const ctx = await setup({ events: { events } });
	ctx.root.querySelector('.ew-tl-more').click();
	await settle();
	// Later in the day today has a 10:00 row too; yesterday is listed last.
	const row = Array.from(ctx.root.querySelectorAll('.ew-tl-rail-row'))
		.filter((r) => r.querySelector('.ew-tl-hour').textContent === '10:00').pop();
	assert.ok(row);
	const chips = row.querySelectorAll('.ew-tl-chip');
	assert.equal(chips.length, 1);
	assert.equal(chips[0].textContent, '2');
	assert.equal(chips[0].className, 'ew-tl-chip warn');
	assert.equal(chips[0].getAttribute('role'), 'img');
	assert.equal(chips[0].getAttribute('aria-label'), '10:00: 2 groups');
	assert.equal(chips[0].getAttribute('data-time'), String(at(10, 5, -1)));
	assert.ok(chips[0].querySelector('i.icon.wifi-off'));
});

test('screenshot evening groups flaps, dropout, VPN outage and roam with every step reachable', async () => {
	const mac = 'AA:BB:CC:DD:EE:01', garage = 'AA:BB:CC:DD:EE:02', phone = 'AA:BB:CC:DD:EE:03';
	const items = [
		{ time: at(22, 18), mac, name: 'arnabs-Mac-mini', kind: 'offline', uplink: { name: 'Router' }, band: 'wired', ssid: 'Home', ip: '10.1.1.103' },
		{ time: at(22, 55), mac, name: 'arnabs-Mac-mini', kind: 'online', uplink: { name: 'Router' }, band: 'wired', ssid: 'Home', ip: '10.1.1.103' },
		{ time: at(23, 35), mac, name: 'arnabs-Mac-mini', kind: 'offline', uplink: { name: 'Router' }, band: 'wired', ssid: 'Home', ip: '10.1.1.103' },
		{ time: at(23, 50), mac, name: 'arnabs-Mac-mini', kind: 'online', uplink: { name: 'Router' }, band: 'wired', ssid: 'Home', ip: '10.1.1.103' },
		{ time: at(23, 35), mac: garage, name: 'Garage', kind: 'offline', uplink: { name: 'Router' }, band: 'wired', ssid: 'Home', ip: '10.1.1.2' },
		{ time: at(23, 36), mac: garage, name: 'Garage', kind: 'online', uplink: { name: 'Router' }, band: 'wired', ssid: 'Home', ip: '10.1.1.2' },
		{ time: at(0, 2) + 40, mac: phone, name: 'Arnab-s-A15', kind: 'roamed', from: { name: 'Router' }, to: { name: 'Garage' },
			uplink: { name: 'Garage' }, band: '5 GHz', ssid: 'Home', signal: -69, ip: '10.1.1.137' }
	];
	const events = [
		{ time: at(23, 0), category: 'vpn', device: 'vpn', action: 'VPN down', detail: '', signal: '', source: 'wg-check' },
		{ time: at(23, 40), category: 'vpn', device: 'vpn', action: 'VPN down', detail: '', signal: '', source: 'wg-check' },
		{ time: at(23, 50), category: 'vpn', device: 'vpn', action: 'VPN down', detail: '', signal: '', source: 'wg-check' },
		{ time: at(23, 55), category: 'vpn', device: 'vpn', action: 'VPN up', detail: '', signal: '', source: 'wg-check' },
		{ time: at(0, 2), category: 'wifi', device: phone, action: 'Disconnected', detail: 'Starlink 5 GHz', signal: '-69', source: 'hostapd' }
	];
	const ctx = await setup({ events: { events }, changes: { first: at(0, 0), last: at(23, 55), items } });
	const { root, view } = ctx;
	const list = rows(root);
	assert.equal(list.length, 5);
	assert.equal(view.count.textContent, '5 groups');
	const acts = list.map((r) => r.querySelector('.ew-tl-act').textContent);
	assert.deepEqual(acts, [ 'VPN was down', 'Frequent reconnects', 'Back online after 1 min', 'Roamed', 'Disconnected' ]);
	const byAct = (name) => list.find((r) => r.querySelector('.ew-tl-act').textContent === name);
	const flap = byAct('Frequent reconnects');
	assert.equal(flap.querySelector('.ew-tl-detail > span').textContent, '22:18–23:50');
	assert.equal(flap.querySelector('.ew-tl-meta').textContent, '4 changes · ended online');
	assert.ok(flap.querySelector('.ew-tl-act.warn i.icon.triangle-alert'));
	const dropout = byAct('Back online after 1 min');
	assert.equal(dropout.querySelector('.ew-tl-meta').textContent, '23:35–23:36');
	assert.ok(dropout.querySelector('.ew-tl-act.warn i.icon.power'));
	const outage = byAct('VPN was down');
	assert.equal(outage.querySelector('.ew-tl-detail > span').textContent, '23:00–23:55');
	assert.equal(outage.querySelector('.ew-tl-meta').textContent, 'Lasted 55m · 3 occurrences');
	const roam = byAct('Roamed');
	assert.equal(roam.querySelector('.ew-tl-detail > span').textContent, 'Router → Garage');
	// The phone disconnected on a different network, so it is not this roam.
	assert.equal(byAct('Disconnected').querySelector('.ew-tl-detail').textContent, 'Starlink 5 GHz');

	const expand = (row) => {
		const button = row.querySelector('.ew-tl-toggle');
		button.click();
		return Array.from(row.querySelectorAll('.ew-tl-steps > div'), (s) => s.children[1].textContent);
	};
	assert.deepEqual(expand(flap), [ 'Offline', 'Online', 'Offline', 'Online' ]);
	assert.deepEqual(expand(dropout), [ 'Offline', 'Online' ]);
	assert.deepEqual(expand(outage), [ 'VPN down', 'VPN down', 'VPN down', 'VPN up' ]);

	// Filters keep the groups whole.
	view.setCategory('wifi');
	assert.deepEqual(rows(root).map((r) => r.querySelector('.ew-tl-act').textContent), [ 'Roamed', 'Disconnected' ]);
	view.setCategory('device');
	assert.deepEqual(rows(root).map((r) => r.querySelector('.ew-tl-act').textContent), [ 'Frequent reconnects', 'Back online after 1 min' ]);
	view.setCategory(null);
});

test('a full day of 400+ events renders quickly and keeps the day cache', async () => {
	const events = [];
	for (let i = 0; i < 420; i++)
		events.push({ time: at(0, 0) + i, category: 'system', device: 'svc', action: 'Service started', detail: 'demo', signal: '', source: 'service' });
	const start = Date.now();
	const ctx = await setup({ events: { events, persistent: true, truncated: false } });
	const elapsed = Date.now() - start;
	assert.equal(rows(ctx.root).length, 420);
	assert.equal(ctx.view.dayEvents() === ctx.view.dayEvents(), true);
	assert.ok(elapsed < 4000, `rendered in ${elapsed}ms`);
});

test('one row per port while a cable goes up and down', async () => {
	const { view } = await setup();
	const row = (sec, action, device = 'lan1', detail = '') => ({ time: at(9, 0) + sec, category: 'port', device, action, detail, source: 'kernel' });
	const bounce = (sec, device) => [ row(sec, 'Port disabled', device, 'br-lan'), row(sec, 'Link down', device), row(sec + 3, 'Link up', device, '1Gbps/Full'), row(sec + 3, 'Port enabled', device, 'br-lan') ];

	const [ many, other ] = view.foldRows([ ...bounce(0), ...bounce(60), ...bounce(120), row(130, 'Link down', 'lan2') ]);
	assert.equal(many.action, 'Link dropped 3 times');
	assert.equal(many.meta, '09:00–09:02 · ended up');
	assert.equal(many.detail, '1Gbps/Full');
	assert.equal(many.steps.length, 12);
	assert.equal(other.device, 'lan2', 'ports are never mixed');

	const [ once ] = view.foldRows(bounce(0));
	assert.deepEqual([ once.action, once.tone, once.meta ], [ 'Link back up', 'ok', '' ]);
	const [ out ] = view.foldRows(bounce(0).slice(0, 2));
	assert.deepEqual([ out.action, out.tone, out.detail ], [ 'Link down', 'warn', '' ]);
	assert.equal(view.foldRows([ ...bounce(0), ...bounce(700) ]).length, 2, 'ten quiet minutes end a group');
});

test('an access point that keeps dropping out is one row, apart from its client entry', async () => {
	const { view } = await setup();
	const mac = 'AA:BB:CC:DD:EE:0A';
	const row = (min, action, ap = true) => ({ time: at(9, min), category: 'device', device: mac, action, detail: 'Access Point', signal: '', source: '', ap });
	const rows = view.foldRows([ row(0, 'Stopped reporting'), row(1, 'Reporting again'), row(2, 'Stopped reporting'), row(3, 'Reporting again'), row(4, 'Online', false) ]);
	assert.deepEqual(rows.map((r) => r.action), [ 'Reports keep stopping', 'Online' ]);
	assert.equal(rows[0].meta, '4 changes · ended reporting');
});

test('folded steps and access point rows say what really happened', async () => {
	const { view } = await setup();
	const port = (sec, action) => ({ time: at(9, 0) + sec, category: 'port', device: 'lan1', action, detail: '' });
	const [ link ] = view.foldRows([ port(0, 'Link down'), port(3, 'Link up') ]);
	assert.deepEqual(link.steps.map((s) => s.chip), [ 'ethernet-port', 'ethernet-port' ]);

	const ap = (n) => ({ time: at(9, 0) + n, category: 'device', device: `AA:BB:CC:DD:EE:0${n}`, action: 'Stopped reporting', kind: 'ap_offline', ap: true });
	const silent = view.foldRows([ 1, 2, 3, 4, 5 ].map(ap));
	assert.deepEqual(new Set(silent.map((r) => r.action)), new Set([ 'Stopped reporting' ]), 'silent is not disconnected');
	assert.equal(silent.length, 5);
});

test('folds use the kind of a change, not its translated text', async () => {
	const { view } = await setup();
	const mac = 'AA:BB:CC:DD:EE:0A';
	const row = (sec, kind, action, extra) => ({ time: at(9, 0) + sec, category: 'device', device: mac, kind, action, detail: 'Garage', ...extra });
	const [ drop, ...none ] = view.foldRows([ row(0, 'offline', 'Getrennt'), row(120, 'online', 'Verbunden') ]);
	assert.equal(drop.folded, 'dropout');
	assert.equal(none.length, 0);
	const [ roam, ...rest ] = view.foldRows([ row(0, undefined, 'Disconnected'), row(5, 'roamed', 'Gewechselt', { roamFrom: 'Garage', roamTo: 'Hall' }) ]);
	assert.equal(roam.folded, 'roam');
	assert.equal(rest.length, 0);
	const flap = [ 0, 400, 800, 1200 ].map((s, i) => row(s, i % 2 ? 'online' : 'offline', 'x'));
	assert.deepEqual(view.foldRows([ ...flap, row(5000, 'offline', 'x'), row(5100, 'online', 'x') ]).map((r) => r.folded).sort(), [ 'dropout', 'flap' ]);
});

test('an hour chip points at the outage row in the list', async () => {
	const vpn = (min, action) => ({ time: at(10, min, -1), category: 'vpn', device: 'wg0', action, detail: '', signal: '', source: 'netifd' });
	const { root } = await setup({ events: { events: [ vpn(0, 'VPN down'), vpn(5, 'VPN up') ], persistent: true, truncated: false } });
	root.querySelector('.ew-tl-more').click();
	await settle();
	const chips = root.querySelectorAll('.ew-tl-chip');
	assert.equal(chips.length, 1);
	assert.equal(chips[0].getAttribute('data-time'), String(at(10, 5, -1)));
	assert.ok(root.querySelector(`[data-time="${at(10, 5, -1)}"]:not(.ew-tl-chip)`));
});

test('two devices with the same name, connection and address still get different labels', async () => {
	const snap = sampleSnap();
	const client = (n) => ({ mac: `AA:BB:CC:DD:EE:0${n}`, display: 'Camera', name: 'Camera', online: true, kind: 'generic', ip: '10.1.1.9', ipaddrs: [ '10.1.1.9' ], via: 'Wired' });
	snap.clients = [ client(1), client(2) ];
	const events = [ 1, 2 ].map((n) => ({ time: at(10, n), category: 'wifi', device: client(n).mac, action: 'Connected', detail: 'Home', signal: '', source: 'hostapd' }));
	const ctx = await setup({ snap, events: { events } });
	const labels = texts(ctx.root.querySelectorAll('.ew-tl-device')).filter((l) => l.startsWith('Camera'));
	assert.deepEqual(labels.sort(), [ 1, 2 ].map((n) => `Camera · Wired · 10.1.1.9 · ${client(n).mac}`));
});
