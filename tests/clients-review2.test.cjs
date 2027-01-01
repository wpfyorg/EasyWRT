const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const dataSource = fs.readFileSync(path.join(resources, 'cortex/data.js'), 'utf8');
const clientsSource = fs.readFileSync(path.join(resources, 'view/cortex/clients.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const pictureToggle = (toggles) => toggles.find(t => /Device pictures/.test(textOf(t)));
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };

function textOf(node) {
	if (node == null || node === false) return '';
	if (Array.isArray(node)) return node.map(textOf).join(' ');
	if (typeof node !== 'object') return String(node);
	return [].concat(node.children || []).flat(Infinity).map(textOf).join(' ');
}

function allNodes(node, out = []) {
	if (!node || typeof node !== 'object') return out;
	if (Array.isArray(node)) { for (const c of node) allNodes(c, out); return out; }
	out.push(node);
	for (const c of [].concat(node.children || []).flat(Infinity)) allNodes(c, out);
	return out;
}

function node(tag, attrs, children) {
	const n = {
		tag, attrs: attrs || {}, children: children == null ? [] : [].concat(children),
		disabled: false, checked: false, innerHTML: '', textContent: '',
		setAttribute(k, v) { this.attrs[k] = v; },
		classList: { toggle(name, on) { this.attrs.class = on ? name : ''; }, add() {}, remove() {} },
		appendChild(c) { this.children.push(c); return c; }
	};
	if (n.attrs.disabled) n.disabled = true;
	if (n.attrs.checked) n.checked = true;
	return n;
}

function memoryStorage() {
	const m = new Map();
	return {
		getItem(k) { return m.has(k) ? m.get(k) : null; },
		setItem(k, v) { m.set(k, String(v)); },
		removeItem(k) { m.delete(k); },
		key(i) { return [ ...m.keys() ][i] ?? null; },
		get length() { return m.size; },
		clear() { m.clear(); }
	};
}

function makeWorld(opts = {}) {
	String.prototype.format = function (...a) {
		let i = 0;
		return this.replace(/%[sd]/g, () => a[i++]);
	};
	const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/' });
	const win = dom.window;
	const document = win.document;
	document.querySelector = () => null;
	document.createElementNS = () => ({ setAttribute() {}, appendChild() {} });
	document.head.appendChild = (el) => { if (el && typeof el.onload === 'function') setImmediate(() => el.onload()); };
	Object.defineProperty(document, 'hidden', { value: false, configurable: true });
	globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
	globalThis.document = document;
	globalThis.window = win;
	globalThis.location = win.location;

	const calls = [];
	const specs = [];
	const handlers = opts.handlers || {};
	const identState = { clients: {}, token: 't1', device_icons: false, fp_ok: true, ...(opts.ident || {}) };
	const def = (object, method, args) => {
		const key = `${object}.${method}`;
		if (typeof handlers[key] === 'function') return handlers[key](...args);
		if (key === 'session.access') return { access: true };
		if (key === 'cortex.clientid.list') return { ...identState, clients: { ...identState.clients } };
		if (key === 'cortex.clientid.get_settings') return { device_icons: identState.device_icons };
		if (key === 'cortex.clientid.set_settings') {
			identState.device_icons = args[0] === true;
			return { device_icons: identState.device_icons };
		}
		if (key === 'file.exec') return { code: 0, stdout: '{"columns":["mac","rx_bytes","tx_bytes","conns"],"data":[]}' };
		if (key === 'file.list') return [];
		if (key === 'file.read') return '';
		if (key === 'system.board') return { hostname: 'Gateway' };
		if (key === 'system.info') return { uptime: 10 };
		if (key === 'luci-rpc.getDHCPLeases') return opts.leases ?? { dhcp_leases: [] };
		if (key === 'luci-rpc.getHostHints') return opts.hints ?? {};
		if (key === 'luci-rpc.getNetworkDevices') return opts.devices ?? {};
		if (key === 'luci-rpc.getWirelessDevices') return opts.wireless ?? {};
		if (key === 'network.interface.dump') return opts.ifaces ?? [];
		if (key === 'network.wireless.status') return opts.radio ?? {};
		if (key === 'iwinfo.assoclist') return Array.isArray(opts.assoc) ? opts.assoc : (opts.assoc?.[args[0]] ?? []);
		if (key === 'iwinfo.info') return opts.info?.[args[0]] ?? opts.info ?? {};
		if (key === 'uci.get') return opts.netcfg ?? {};
		if (key === 'easywrt.timeline.changes') return opts.history ?? { changes: [], recording: true };
		if (key === 'easywrt.wol_status') return opts.wolStatus ?? { available: false };
		if (key === 'luci.getBuiltinEthernetPorts') return [];
		return {};
	};
	const rpc = {
		declare(spec) {
			specs.push(spec);
			return async (...args) => {
				calls.push([ spec.object, spec.method, ...args ]);
				return await def(spec.object, spec.method, args);
			};
		}
	};

	const storage = memoryStorage();
	const session = memoryStorage();
	const modules = opts.modules || {};
	const L = {
		env: { resource_version: '1' }, resource: p => '/' + p, url: p => '/' + p,
		toArray: v => v == null ? [] : [].concat(v),
		resolveDefault: (p, f) => Promise.resolve(p).catch(() => f),
		require: (name) => modules[name] ? Promise.resolve(modules[name]) : Promise.reject(new Error('absent'))
	};
	globalThis.L = L;
	const polls = [];
	const poll = { add(fn) { polls.push(fn); return polls.length; }, active() { return false; } };
	const env = {
		baseclass: { extend: x => x }, rpc, poll, uci: {},
		models: { lookup: () => null }, _: s => s, localStorage: storage, sessionStorage: session,
		L, window: win, document, E: node
	};
	const data = Function(...Object.keys(env), dataSource)(...Object.values(env));
	return { data, calls, specs, document, win, storage, session, identState, handlers, opts, rpc, polls };
}

async function setupView(opts = {}) {
	const world = makeWorld(opts);
	const { data } = world;
	const modals = [];
	const toggles = [];
	const menus = {
		children: {
			admin: {
				children: {
					clients: { satisfied: true, readonly: true },
					ports: { satisfied: true },
					network: { children: { dhcp: { satisfied: true, readonly: !!opts.readonly } } },
					wifi: { satisfied: true },
					settings: { children: { accesspoints: { satisfied: !!opts.aps }, networks: { satisfied: true, readonly: !!opts.readonly } } }
				}
			}
		}
	};
	const ui = {
		menu: { load: async () => menus },
		showModal(title, body) { modals.push({ title, body }); },
		hideModal() {},
		changes: { async init() {} }
	};
	const quickTiles = [];
	const cui = {
		Table: class { constructor() { this.rows = []; } update(rows) { this.rows = rows; } select() {} },
		Panel: class { open() {} close() {} draw() {} },
		cap: s => node('div', { class: 'cap' }, s),
		group: s => node('div', { class: 'group' }, s),
		check: (label, fn) => node('label', {}, [ label, fn && node('input', {}) ]),
		search: () => ({ querySelector: () => ({}) }),
		links: () => node('div'),
		side: (a, b) => node('div', {}, [ a, b ]),
		toggle(label, checked, fn, tip) {
			const t = node('label', { class: 'toggle' }, [ label, node('input', { type: 'checkbox' }) ]);
			t.checked = !!checked; t.fn = fn; t.tip = tip; toggles.push(t);
			return t;
		},
		store: () => null,
		dot: () => node('span'),
		client: (o) => node('span', {}, o && o.name),
		section: (title, body) => node('section', {}, [ title, body ]),
		kv: (rows) => rows || [],
		cardAction: (o) => node('button', {}, o && o.label),
		quick: (icon, label, fn, disabled, tip) => {
			const tile = node('button', { click: fn }, label);
			tile.icon = icon; tile.label = label; tile.fn = fn; tile.disabled = !!disabled; tile.tip = tip;
			quickTiles.push(tile);
			return tile;
		},
		danger: () => node('button'),
		note: (text, tone) => node('div', { class: tone || '' }, text),
		logRead: async () => '', logFollow: () => ({ stop() {} })
	};
	const featureinstall = opts.featureinstall || {
		async reviewInstall(id, label) {
			world.calls.push([ 'reviewInstall', id, label ]);
			return opts.installResult ?? { ok: true };
		}
	};
	const viewEnv = {
		view: { extend: x => x, readonly: true, super: null }, data, accesspoints: {},
		rpc: world.rpc,
		cui, dom: { content(n, c) { n.children = [].concat(c); } },
		E: node, _: s => s, window: world.win, nlbw: null, uci: {
			load: async () => {}, sections: (cfg, type) => cfg === 'dhcp' && type === 'host' ? (opts.dhcpHosts || []) : [], get: () => null
		}, ui, featureinstall, chart: { card: () => ({ resume() {} }) }
	};
	globalThis.chart = viewEnv.chart;
	const view = Function(...Object.keys(viewEnv), clientsSource)(...Object.values(viewEnv));
	const loaded = await view.load();
	view.render(loaded);
	return { view, world, data, modals, toggles, quickTiles, root: view.root, settle };
}

const WIRED = {
	hints: { '02:AA:BB:CC:DD:EE': { name: 'Office PC', type: 'computer' } },
	leases: { dhcp_leases: [ { macaddr: '02:AA:BB:CC:DD:EE', hostname: 'Office PC', ipaddr: '192.168.1.50', expires: 0 } ] },
	ifaces: [ { interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [ { address: '192.168.1.1', mask: 24 } ] } ]
};

test('picture switch failure restores the real off state and shows an alert', async () => {
	const world = await setupView({
		ident: { device_icons: false, fp_ok: true },
		handlers: { 'cortex.clientid.set_settings': () => { throw new Error('denied'); } }
	});
	const { view, toggles } = world;
	view.view = 'visibility';
	view.draw();
	const t = pictureToggle(toggles);
	assert.equal(t.checked, false);
	await t.fn(true);
	await settle();
	assert.equal(view.deviceIcons, false);
	assert.equal(view.deviceIconsError, 'denied');
	assert.equal(pictureToggle(toggles).checked, false);
	assert.match(textOf(view.viewBox), /denied/);
	const alert = allNodes(view.viewBox).find(n => n.attrs && n.attrs.role === 'alert');
	assert.ok(alert);
	assert.equal(world.data.devImage({ id: 1 }, 40), null);
});

test('picture switch ignores a stale reply from an earlier click', async () => {
	const pending = [];
	const world = await setupView({
		ident: { device_icons: false, fp_ok: true },
		handlers: {
			'cortex.clientid.set_settings': (on) => new Promise(resolve => pending.push({ on, resolve }))
		}
	});
	const { view, toggles } = world;
	view.view = 'visibility';
	view.draw();
	const t = pictureToggle(toggles);
	const first = t.fn(true);
	const second = t.fn(false);
	await settle();
	assert.equal(pending.length, 2);
	pending[0].resolve({ device_icons: true });
	await first;
	await settle();
	assert.equal(view.deviceIcons, false);
	assert.equal(world.data.devImage({ id: 1 }, 40), null);
	pending[1].resolve({ device_icons: false });
	await second;
	await settle();
	assert.equal(view.deviceIcons, false);
	assert.equal(pictureToggle(toggles).checked, false);
});

test('read-only users see the real picture state on, disabled, with no set call', async () => {
	const world = await setupView({
		ident: { device_icons: true, fp_ok: true },
		handlers: {
			'session.access': (scope, object, fn) => ({ access: fn !== 'set_settings' })
		}
	});
	const { view, world: w, toggles, data } = world;
	view.view = 'visibility';
	view.draw();
	const t = pictureToggle(toggles);
	assert.equal(t.checked, true);
	assert.equal(t.fn, null);
	assert.equal(view.deviceIconsWritable, false);
	assert.equal(view.deviceIcons, true);
	assert.match(data.devImage({ id: 1 }, 40).src, /static\.ui\.com/);
	assert.equal(w.calls.some(c => c[0] === 'cortex.clientid' && c[1] === 'set_settings'), false);
	assert.ok(w.calls.some(c => c[0] === 'session' && c[1] === 'access' && c[4] === 'set_settings'));
});

test('failed wolStatus after install retries then shows a short message', async () => {
	let statusCalls = 0;
	let install = 0;
	const world = await setupView({
		...WIRED,
		handlers: {
			'easywrt.wol_status': () => {
				statusCalls++;
				if (statusCalls === 1) return { available: false };
				throw new Error('rpcd reloading');
			}
		},
		featureinstall: { async reviewInstall() { install++; return { ok: true }; } }
	});
	const { view } = world;
	const c = (await world.data.load()).clients[0];
	const actions = view.actions(c);
	const installBtn = allNodes(actions).find(n => /Install/.test(textOf(n)) && n.attrs && n.attrs.click);
	assert.ok(installBtn, 'install button should be offered before install');
	await installBtn.attrs.click();
	await new Promise(r => setTimeout(r, 900));
	assert.equal(install, 1);
	assert.equal(statusCalls >= 3, true);
	assert.equal(view.wolKnown, false);
	assert.match(view.wolNotice.text, /not ready|reload/i);
	const after = view.actions(c);
	assert.match(textOf(after), /not ready|reload/i);
});

test('repeated install clicks call the installer once', async () => {
	let release;
	let install = 0;
	const world = await setupView({
		...WIRED,
		featureinstall: { reviewInstall() { install++; return new Promise(r => { release = r; }); } }
	});
	const { view } = world;
	const c = (await world.data.load()).clients[0];
	const actions = view.actions(c);
	const btn = allNodes(actions).find(n => /Install/.test(textOf(n)) && n.attrs && n.attrs.click);
	const p1 = btn.attrs.click();
	const p2 = btn.attrs.click();
	await settle();
	assert.equal(install, 1);
	assert.equal(btn.disabled, true);
	release({ ok: false });
	await Promise.all([p1, p2]);
});

test('offline WiFi client keeps its last connection type and is not offered Wake-on-LAN', async () => {
	const mac = '02:AA:BB:CC:DD:EE';
	const wifiOpts = {
		hints: { [mac]: { name: 'Phone', type: 'phone' } },
		leases: { dhcp_leases: [ { macaddr: mac, hostname: 'Phone', ipaddr: '192.168.1.51', expires: 0 } ] },
		ifaces: WIRED.ifaces,
		wireless: { radio0: { up: true, config: { disabled: false, channel: 6, band: '2g' }, interfaces: [
			{ ifname: 'phy0-ap0', config: { mode: 'ap', ssid: 'Home', network: [ 'lan' ] } }
		] } },
		assoc: { 'phy0-ap0': [ { mac, signal: -50 } ] }
	};
	const world = await setupView({ ...wifiOpts, dhcpHosts: [ { mac, ip: '192.168.1.51', name: 'Phone' } ] });
	const { view, data, world: w, quickTiles } = world;
	const c1 = (await data.load()).clients.find(x => x.mac === mac);
	assert.ok(c1 && c1.wireless);
	assert.equal(data.clientUplink(mac).wifi, true);
	// Just left: the collector still counts it as online, without a radio or port.
	w.opts.assoc = {};
	w.opts.wireless = {};
	w.identState.clients = { [mac]: { mac, last_seen: Math.floor(Date.now() / 1000) - 5 } };
	w.identState.token = 't2';
	const leaving = (await data.load()).clients.find(x => x.mac === mac);
	assert.ok(leaving && leaving.online && !leaving.wireless);
	assert.equal(data.clientUplink(mac).wifi, true);
	// Later it stays in hints/DHCP but is no longer associated and has no FDB entry.
	w.identState.clients = {};
	w.identState.token = 't3';
	const snap = await data.load();
	const c = snap.clients.find(x => x.mac === mac);
	assert.ok(c && !c.wireless && !c.online);
	assert.equal(data.clientUplink(mac).wifi, true);
	view.snap = snap;
	quickTiles.length = 0;
	const actions = view.actions(c);
	assert.equal(allNodes(actions).some(n => /Wake device/.test(textOf(n))), false);
	assert.equal(allNodes(actions).some(n => /Install Wake-on-LAN/.test(textOf(n))), false);
});

test('picture switch appears after the fingerprint list appears on the router', async () => {
	const world = await setupView({ ident: { device_icons: false, fp_ok: false } });
	const { view, world: w } = world;
	assert.equal(view.deviceIconsReady, false);
	view.view = 'visibility';
	view.draw();
	assert.equal(allNodes(view.viewBox).some(n => /Device pictures/.test(textOf(n))), false);
	assert.equal(w.polls.length > 0, true);
	w.identState.fp_ok = true;
	w.identState.token = 't2';
	const realNow = Date.now;
	Date.now = () => realNow() + 5000;
	try { for (const run of w.polls) await run(); } finally { Date.now = realNow; }
	await settle();
	assert.equal(view.deviceIconsReady, true);
	view.draw();
	assert.match(textOf(view.viewBox), /Device pictures/);
});
