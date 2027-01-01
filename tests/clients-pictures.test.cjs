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
	const store = opts.store || new Map();
	const rpc = {
		declare(spec) {
			return async (...args) => {
				calls.push([ spec.object, spec.method, ...args ]);
				if (spec.object === 'session' && spec.method === 'access') return { access: true };
				if (spec.object === 'cortex.clientid' && spec.method === 'get_settings')
					return { device_icons: !!opts.iconsOn, fp_ok: opts.fpOk !== false };
				if (spec.object === 'cortex.clientid' && spec.method === 'list')
					return { clients: {}, device_icons: !!opts.iconsOn, fp_ok: opts.fpOk !== false };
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
				if (spec.object === 'easywrt.timeline' && spec.method === 'changes') return opts.changes ?? { first: null, last: null, items: [] };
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
		deviceIconsInfo: async () => ({ on: !!opts.iconsOn, ready: opts.fpOk !== false }),
		canSetDeviceIcons: async () => opts.canSet ?? !opts.readonly,
		setDeviceIcons: opts.setDeviceIcons || (async (on) => { opts.iconsOn = !!on; return opts.iconsOn; })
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

test('device pictures are off by default and devImage makes no URL until the router setting is on', async () => {
	const { data, calls } = dataModule({ iconsOn: false });
	assert.equal(data.devImage({ id: 1234 }, 48), null);
	assert.equal(await data.deviceIcons(), false);
	assert.equal(data.devImage({ id: 1234 }, 48), null);
	assert.equal(calls.some((c) => c[1] === 'set_settings'), false);
	assert.equal(await data.setDeviceIcons(true), true);
	const image = data.devImage({ id: 1234 }, 48);
	assert.equal(image.src, 'https://static.ui.com/fingerprint/0/1234_51x51.png');
	assert.equal(image.srcset, 'https://static.ui.com/fingerprint/0/1234_51x51.png 1x, https://static.ui.com/fingerprint/0/1234_101x101.png 2x');
	assert.match(data.devImage({ vid: 77 }, 20).src, /^https:\/\/static\.ui\.com\/fingerprint\/0\/vendors\/77_25x25\.png$/);
	assert.equal(await data.setDeviceIcons(false), false);
	assert.equal(data.devImage({ id: 1234 }, 48), null);
});

test('data comment points at Client Devices and no longer at Appearance', () => {
	assert.doesNotMatch(dataSource, /Settings > System > Appearance/);
	assert.match(dataSource, /Client Devices > Visibility/);
});

test('Client Devices has an off-by-default device pictures switch with the disclosure', async () => {
	const ctx = setupView({ iconsOn: false });
	try {
		await ctx.load();
		ctx.view.view = 'visibility';
		ctx.view.draw();
		const toggle = ctx.toggles.find((t) => t.label === 'Device pictures from Ubiquiti');
		assert.ok(toggle);
		assert.equal(toggle.checked, false);
		assert.equal(typeof toggle.fn, 'function');
		assert.match(textOf({ children: ctx.view.viewBox }), /loads device pictures from Ubiquiti's website/);
		assert.match(textOf({ children: ctx.view.viewBox }), /public IP address and which pictures are requested/);
		assert.match(textOf({ children: ctx.view.viewBox }), /saved on this router and applies to every browser/);
		toggle.fn(true);
		await tick();
		await tick();
		assert.equal(ctx.view.deviceIcons, true);
		assert.equal(ctx.toggles.filter((t) => t.label === 'Device pictures from Ubiquiti').at(-1).checked, true);
	} finally { ctx.cleanup(); }
});

test('device pictures switch is disabled for read-only sessions', async () => {
	const ctx = setupView({ iconsOn: false, readonly: true });
	try {
		await ctx.load();
		ctx.view.view = 'visibility';
		ctx.view.draw();
		const toggle = ctx.toggles.find((t) => t.label === 'Device pictures from Ubiquiti');
		assert.ok(toggle);
		assert.equal(toggle.fn, null);
		assert.match(toggle.tip, /Read-only/);
	} finally { ctx.cleanup(); }
});



test('failed picture save restores the real checkbox state and shows an alert', async () => {
	const ctx = setupView({ iconsOn: false, setDeviceIcons: async () => { throw new Error('Could not save setting'); } });
	try {
		await ctx.load();
		ctx.view.view = 'visibility';
		ctx.view.draw();
		const toggle = ctx.toggles.find((t) => t.label === 'Device pictures from Ubiquiti');
		toggle.fn(true);
		await tick();
		await tick();
		assert.equal(ctx.view.deviceIcons, false);
		assert.equal(ctx.toggles.filter((t) => t.label === 'Device pictures from Ubiquiti').at(-1).checked, false);
		assert.match(textOf({ children: ctx.view.viewBox }), /Could not save setting/);
		const walk = (n) => n && typeof n === 'object' ? [ n, ...[].concat(n.children || []).flat(Infinity).flatMap(walk) ] : [];
		const flat = walk(ctx.view.viewBox);
		assert.ok(flat.some((n) => n && n.attrs && n.attrs.role === 'alert'));
	} finally { ctx.cleanup(); }
});

test('quick repeated picture clicks ignore stale replies', async () => {
	const pending = [];
	const ctx = setupView({ iconsOn: false, setDeviceIcons: (on) => new Promise((resolve, reject) => pending.push({ on, resolve, reject })) });
	try {
		await ctx.load();
		ctx.view.view = 'visibility';
		ctx.view.draw();
		const toggle = ctx.toggles.find((t) => t.label === 'Device pictures from Ubiquiti');
		toggle.fn(true);
		toggle.fn(false);
		await tick();
		pending[1].resolve(false);
		await tick();
		pending[0].resolve(true);
		await tick();
		await tick();
		assert.equal(ctx.view.deviceIcons, false);
		assert.equal(ctx.toggles.filter((t) => t.label === 'Device pictures from Ubiquiti').at(-1).checked, false);
	} finally { ctx.cleanup(); }
});

test('read-only picture switch shows the real on state and disables only changing it', async () => {
	const ctx = setupView({ iconsOn: true, canSet: false, readonly: true });
	try {
		await ctx.load();
		ctx.view.view = 'visibility';
		ctx.view.draw();
		const toggle = ctx.toggles.find((t) => t.label === 'Device pictures from Ubiquiti');
		assert.ok(toggle);
		assert.equal(toggle.checked, true);
		assert.equal(toggle.fn, null);
		assert.match(toggle.tip, /Read-only/);
	} finally { ctx.cleanup(); }
});

test('picture switch is hidden when the router does not have the device list', async () => {
	const ctx = setupView({ iconsOn: true, fpOk: false });
	try {
		await ctx.load();
		ctx.view.view = 'visibility';
		ctx.view.draw();
		assert.equal(ctx.toggles.some((t) => t.label === 'Device pictures from Ubiquiti'), false);
	} finally { ctx.cleanup(); }
});

test('a fresh page load does not reuse a cached picture setting', async () => {
	const store = new Map();
	const first = dataModule({ iconsOn: true, store });
	assert.equal(await first.data.deviceIcons(), true);
	const second = dataModule({ iconsOn: false, store });
	assert.equal(await second.data.deviceIcons(), false);
	assert.equal(second.data.devImage({ id: 1234 }, 48), null);
	assert.equal(store.has('devIcons'), false);
});
