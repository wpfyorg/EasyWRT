const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const clientsSource = fs.readFileSync(path.join(resources, 'view/cortex/clients.js'), 'utf8');
const dataSource = fs.readFileSync(path.join(resources, 'cortex/data.js'), 'utf8');

function textOf(node) {
	if (node == null || node === false) return '';
	if (typeof node !== 'object') return String(node);
	return [].concat(node.children || []).flat(Infinity).map(textOf).join(' ').replace(/\s+/g, ' ').trim();
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function dataModule(opts = {}) {
	const calls = [];
	const store = new Map();
	const rpc = {
		declare(spec) {
			return async (...args) => {
				calls.push([ spec.object, spec.method, ...args ]);
				if (spec.object === 'session' && spec.method === 'access') return { access: true };
				if (spec.object === 'cortex.clientid' && spec.method === 'get_settings')
					return { device_icons: !!opts.iconsOn };
				if (spec.object === 'cortex.clientid' && spec.method === 'set_settings') {
					opts.iconsOn = !!args[0];
					return { device_icons: opts.iconsOn };
				}
				return {};
			};
		}
	};
	const env = {
		baseclass: { extend: (x) => x }, rpc, poll: {}, uci: {}, models: { lookup: () => null },
		_: (s) => s, sessionStorage: {
			getItem: (k) => store.has(k) ? store.get(k) : null,
			setItem: (k, v) => store.set(k, String(v))
		},
		localStorage: { getItem: () => null, setItem() {} },
		L: { require: async () => ({}) }, window: {}, document: { getElementById: () => null, querySelector: () => null, head: { appendChild() {} } }
	};
	const data = new Function(...Object.keys(env), dataSource)(...Object.values(env));
	return { data, calls, store };
}

function setupView(opts = {}) {
	const formatOrig = String.prototype.format;
	String.prototype.format = function (...a) { let i = 0; return this.replace(/%[sd]/g, () => a[i++]); };
	globalThis.L = { toArray: (v) => (v == null ? [] : [].concat(v)), url: (p) => `/${p}` };
	globalThis.chart = { card: () => ({ resume() {} }) };
	const E = (tag, attrs, children) => ({
		tag, attrs: attrs || {}, children: children || [],
		setAttribute(k, v) { this.attrs[k] = v; },
		classList: { toggle(name, on) { this.attrs.class = on ? name : ''; } }
	});
	const dom = { content(node, children) { node.children = Array.isArray(children) ? children : [ children ]; } };
	const rpcCalls = [];
	const rpc = {
		declare(spec) {
			return async (...args) => {
				rpcCalls.push([ spec.object, spec.method, ...args ]);
				if (spec.object === 'easywrt' && spec.method === 'wol_status') return { available: false };
				if (spec.object === 'easywrt.timeline' && spec.method === 'changes') {
					if (opts.changesError) throw opts.changesError;
					if (opts.changesHandler) return opts.changesHandler(args);
					return opts.changes ?? { first: null, last: null, items: [] };
				}
				if (spec.object === 'cortex.clientid' && spec.method === 'get_settings') return { device_icons: false };
				return null;
			};
		}
	};
	const modals = [];
	const tree = {
		children: {
			admin: {
				children: {
					clients: { satisfied: true, readonly: true },
					ports: { satisfied: true },
					network: { children: { dhcp: { satisfied: true, readonly: !!opts.readonly } } },
					settings: { children: { wifi: { satisfied: true }, accesspoints: { satisfied: false }, networks: { satisfied: true, readonly: !!opts.readonly } } }
				}
			}
		}
	};
	const ui = { menu: { load: async () => tree }, showModal(title, body) { modals.push({ title, body }); }, hideModal() {}, changes: { async init() {} } };
	const uci = { load: async () => {}, sections: () => [], add: () => 's1', set() {}, remove() {}, move() {}, save: async () => {} };
	const toggles = [];
	const sections = [];
	const cui = {
		Table: class { constructor(cols) { this.cols = cols; } update(rows) { this.rows = rows; } select() {} },
		Panel: class { open() {} close() {} draw() {} },
		cap: () => E('div'), group: () => E('div'), check: () => E('div'),
		search: () => ({ querySelector: () => ({}) }), links: () => E('div'), side: () => E('div'),
		store: () => null, dot: () => E('span'), client: () => E('span'),
		section: (title, body, o) => { const n = { tag: 'section', title, children: body, attrs: o || {} }; sections.push(n); return n; },
		kv: () => [], cardAction: () => E('button'), danger: () => E('div'), note: (t) => E('p', {}, [ t ]),
		toggle: (label, checked, fn, tip) => {
			const t = { tag: 'label', attrs: { 'data-tip': tip || null }, children: [ label, E('input', { type: 'checkbox', checked: checked ? '' : null, disabled: fn ? null : '', change: fn ? (ev) => fn(ev.target.checked) : null }) ] };
			toggles.push({ label, checked, fn, tip });
			return t;
		}
	};
	const data = {
		CLASS_GROUP: {}, useStyles() {}, poll() {}, icon() {}, inCidr: () => false,
		IP4: /^\d+(\.\d+){3}$/, HOSTNAME: /^[a-zA-Z0-9-]+$/,
		experience: () => 'Good', fmtBytes: (n) => `${n} B`, signalBars: () => null,
		signalLevel: () => ({ word: 'Good', tone: 'ok' }), netLabel: (n) => String(n),
		deviceIcons: async () => !!opts.iconsOn,
		setDeviceIcons: async (on) => { opts.iconsOn = !!on; return opts.iconsOn; }
	};
	const snap = opts.snap || { clients: [ { mac: '02:AA:BB:CC:DD:EE', display: 'Phone', online: true } ], llonly: [], identify: true };
	data.load = async () => opts.snap || snap;
	const view = new Function('view', 'data', 'accesspoints', 'rpc', 'cui', 'dom', 'E', '_', 'window', 'nlbw', 'uci', 'ui', clientsSource)(
		{ extend: (x) => x }, data, null, rpc, cui, dom, E, (s) => s, { addEventListener() {}, setTimeout() {} }, undefined, uci, ui);
	return {
		view, rpcCalls, toggles, sections, modals, E,
		async load() { const s = await view.load(); view.render(s); return view; },
		cleanup() { delete globalThis.L; delete globalThis.chart; String.prototype.format = formatOrig; }
	};
}

test('Roaming History lists recorded roams with names, band, signal, coverage and an empty state', async () => {
	const changes = {
		first: 1700000000, last: 1700086400,
		items: [
			{ time: 1700080000, mac: '02:AA:BB:CC:DD:EE', kind: 'roamed', from: { id: 'ap-mac-1', name: 'Office' }, to: { id: 'ap-mac-2', name: 'Hall' }, band: '5', signal: -61 },
			{ time: 1700070000, mac: '02:AA:BB:CC:DD:EE', kind: 'roamed', from: { id: 'ap-mac-2', name: 'Hall' }, to: { id: 'ap-mac-3', name: 'Garage' }, band: '2.4', signal: null },
			{ time: 1700060000, mac: '02:AA:BB:CC:DD:EE', kind: 'roamed', from: { id: 'ap-mac-1' }, to: { id: 'ap-mac-2', name: 'Hall' }, band: '5', signal: -70 },
			{ time: 1700050000, mac: '02:AA:BB:CC:DD:EE', kind: 'band', from: '2.4', to: '5', band: '5', signal: -55 },
			{ time: 1700040000, mac: '02:00:00:00:00:99', kind: 'roamed', from: { id: 'ap-mac-1', name: 'Office' }, to: { id: 'ap-mac-2', name: 'Hall' }, band: '5', signal: -50 }
		]
	};
	const ctx = setupView({ changes });
	try {
		await ctx.load();
		const c = ctx.view.snap.clients[0];
		ctx.view.insights(c);
		await tick();
		await tick();
		const section = ctx.sections.find((s) => s.title === 'Roaming History');
		assert.ok(section);
		const text = textOf({ children: section.children });
		assert.match(text, /Office → Hall/);
		assert.match(text, /Hall → Garage/);
		assert.match(text, /5 GHz/);
		assert.match(text, /2\.4 GHz/);
		assert.match(text, /-61 dBm/);
		assert.doesNotMatch(text, /ap-mac/);
		assert.doesNotMatch(text, /Garage →/);
		assert.doesNotMatch(text, /02:00:00:00:00:99/);
		assert.match(text, /Recorded history:/);
		assert.equal(text.indexOf('Office → Hall') < text.indexOf('Hall → Garage'), true);
	} finally { ctx.cleanup(); }

	const empty = setupView({ changes: { first: 1700000000, last: 1700086400, items: [] } });
	try {
		await empty.load();
		empty.view.insights(empty.view.snap.clients[0]);
		await tick();
		await tick();
		const text = textOf({ children: empty.sections.find((s) => s.title === 'Roaming History').children });
		assert.match(text, /No roaming recorded for this device/);
		assert.match(text, /Recorded history:/);
	} finally { empty.cleanup(); }
});

test('Roaming History reports a failed load instead of claiming nothing was recorded', async () => {
	const ctx = setupView({ changesError: new Error('Access denied') });
	try {
		await ctx.load();
		ctx.view.insights(ctx.view.snap.clients[0]);
		await tick();
		await tick();
		const text = textOf({ children: ctx.sections.find((s) => s.title === 'Roaming History').children });
		assert.match(text, /Could not load roaming history/);
		assert.doesNotMatch(text, /No roaming recorded/);
	} finally { ctx.cleanup(); }
});

test('Roaming History reuses a recent reply while the panel refreshes', async () => {
	const ctx = setupView({ changes: { items: [] } });
	try {
		await ctx.load();
		ctx.view.insights(ctx.view.snap.clients[0]);
		await tick();
		await tick();
		ctx.view.insights(ctx.view.snap.clients[0]);
		await tick();
		await tick();
		assert.equal(ctx.rpcCalls.filter((c) => c[0] === 'easywrt.timeline' && c[1] === 'changes').length, 1);
	} finally { ctx.cleanup(); }
});


test('Roaming History says recording is off instead of no roaming recorded', async () => {
	const ctx = setupView({ changes: { first: null, last: null, items: [], recording: false } });
	try {
		await ctx.load();
		ctx.view.insights(ctx.view.snap.clients[0]);
		await tick();
		await tick();
		const text = textOf({ children: ctx.sections.find((s) => s.title === 'Roaming History').children });
		assert.match(text, /History recording is off/);
		assert.doesNotMatch(text, /No roaming recorded/);
	} finally { ctx.cleanup(); }
});

test('Roaming History asks the router for roamed events with the cached version and keeps the list on same replies', async () => {
	let reply = {
		version: 'v1', first: 1700000000, last: 1700086400,
		items: [ { time: 1700080000, mac: '02:AA:BB:CC:DD:EE', kind: 'roamed', from: { id: 'a', name: 'Office' }, to: { id: 'b', name: 'Hall' }, band: '5', signal: -60 } ]
	};
	const calls = [];
	const ctx = setupView({ changesHandler: (args) => { calls.push(args); return reply; } });
	try {
		await ctx.load();
		ctx.view.insights(ctx.view.snap.clients[0]);
		await tick();
		await tick();
		assert.deepEqual(calls[0], [ 0, 0, '02:AA:BB:CC:DD:EE', '', 'roamed' ]);
		ctx.view.roamCache.get('02:aa:bb:cc:dd:ee').at = Date.now() - 31000;
		reply = { same: true, version: 'v1' };
		ctx.view.insights(ctx.view.snap.clients[0]);
		await tick();
		await tick();
		assert.deepEqual(calls[1], [ 0, 0, '02:AA:BB:CC:DD:EE', 'v1', 'roamed' ]);
		const text = textOf({ children: ctx.sections.filter((s) => s.title === 'Roaming History').at(-1).children });
		assert.match(text, /Office → Hall/);
	} finally { ctx.cleanup(); }
});

test('Roaming History sends one request at a time per device and keeps the old list while refreshing', async () => {
	let resolveRefresh;
	let n = 0;
	const ctx = setupView({ changesHandler: () => {
		n++;
		if (n === 1) return { version: 'v1', first: 1700000000, last: 1700086400, items: [ { time: 1700080000, mac: '02:AA:BB:CC:DD:EE', kind: 'roamed', from: { id: 'a', name: 'Office' }, to: { id: 'b', name: 'Hall' }, band: '5', signal: -60 } ] };
		return new Promise((resolve) => { resolveRefresh = resolve; });
	} });
	try {
		await ctx.load();
		ctx.view.insights(ctx.view.snap.clients[0]);
		await tick();
		await tick();
		ctx.view.roamCache.get('02:aa:bb:cc:dd:ee').at = Date.now() - 31000;
		ctx.view.insights(ctx.view.snap.clients[0]);
		ctx.view.insights(ctx.view.snap.clients[0]);
		await tick();
		assert.equal(n, 2);
		const text = textOf({ children: ctx.sections.filter((s) => s.title === 'Roaming History').at(-1).children });
		assert.match(text, /Office → Hall/);
		resolveRefresh({ version: 'v2', first: 1700000000, last: 1700086400, items: [] });
		await tick();
		await tick();
	} finally { ctx.cleanup(); }
});
