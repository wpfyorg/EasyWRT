'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '../overlay');
const resources = path.join(root, 'www/luci-static/resources');
const read = file => fs.readFileSync(path.join(resources, file), 'utf8');
const acl = name => JSON.parse(fs.readFileSync(path.join(root, 'usr/share/rpcd/acl.d', name + '.json')))[name];

test('profiles ACL grants only uSteer reads, lifecycle RPC and read-only UCI visibility', () => {
	const profiles = acl('easywrt-profiles');
	assert.deepEqual(Object.keys(profiles.read.ubus).sort(), ['easywrt.addons', 'easywrt.usteer', 'luci-rpc', 'usteer']);
	assert.deepEqual(profiles.read.ubus['luci-rpc'], ['getHostHints']);
	assert.deepEqual(profiles.read.ubus.usteer, ['local_info', 'remote_info', 'get_clients', 'get_config']);
	assert.deepEqual(profiles.read.ubus['easywrt.usteer'], ['status', 'roams']);
	assert.deepEqual(profiles.read.ubus['easywrt.addons'].sort(), ['usteer_job_status', 'usteer_service_review', 'usteer_service_state']);
	assert.deepEqual(profiles.write.ubus, { 'easywrt.addons': ['usteer_service_apply'] });
	assert.deepEqual(profiles.read.uci, ['wireless', 'usteer']);
	assert.equal(profiles.write.uci, undefined);
	assert.doesNotMatch(JSON.stringify(profiles), /easywrt\.aps|prepare|deploy|adopt|revoke|remove/);

	const coreMenu = JSON.parse(fs.readFileSync(path.join(root, 'usr/share/luci/menu.d/easywrt.json')));
	assert.equal(coreMenu['admin/settings/profiles'], undefined);
	const menu = JSON.parse(fs.readFileSync(path.join(root, 'usr/share/luci/menu.d/easywrt-usteer.json')));
	assert.deepEqual(menu['admin/settings/profiles'].depends.acl, ['easywrt-profiles']);
	assert.equal(menu['admin/settings/profiles'].action.path, 'cortex/set/profiles');

	const aps = acl('easywrt-aps');
	assert.deepEqual(aps.read.ubus.usteer, ['local_info', 'remote_info', 'get_clients', 'get_config']);
	assert.ok(aps.read.ubus['easywrt.aps'].includes('roams'));
});

test('steering reads uSteer through the least-privilege profiles ACL', async () => {
	const allowed = {};
	for (const group of ['easywrt-profiles']) {
		const grants = acl(group).read.ubus || {};
		for (const [object, methods] of Object.entries(grants))
			allowed[object] = new Set([...(allowed[object] || []), ...methods]);
	}
	const responses = {
		'usteer.local_info': { 'local#radio0': { ssid: 'home', freq: 2412 } },
		'usteer.remote_info': { '192.168.1.2#radio1': { ssid: 'home', freq: 5180 } },
		'usteer.get_clients': { 'aa:11:22:33:44:55': { 'local#radio0': { connected: true, signal: -55 } } },
		'usteer.get_config': { ssid_list: [ 'home' ] },
		'luci-rpc.getHostHints': { 'AA:11:22:33:44:55': { name: 'Phone', ipaddrs: [ '192.168.1.9' ] } },
		'easywrt.usteer.roams': { ts: 10, moves: [] },
		'easywrt.usteer.status': { config: true, service: true, conflict: null }
	};
	const called = [];
	const rpc = { declare: ({ object, method }) => (...args) => {
		called.push([object, method]);
		if (!allowed[object]?.has(method)) return Promise.reject(new Error(`denied ${object}.${method}`));
		return Promise.resolve(responses[`${object}.${method}`] ?? null);
	} };
	const L = { resolveDefault: (promise, fallback) => Promise.resolve(promise).catch(() => fallback) };
	const profiles = Function('baseclass', 'ui', 'uci', 'rpc', 'L', '_', read('cortex/profiles.js'))({ extend: o => o }, {}, {}, rpc, L, s => s);
	const snapshot = await profiles.steering();
	assert.deepEqual(snapshot.here, responses['usteer.local_info']);
	assert.deepEqual(snapshot.peers, responses['usteer.remote_info']);
	assert.deepEqual(snapshot.clients, responses['usteer.get_clients']);
	assert.deepEqual(snapshot.hosts, responses['luci-rpc.getHostHints']);
	assert.deepEqual(snapshot.live, responses['usteer.get_config']);
	assert.deepEqual(await profiles.roams(), responses['easywrt.usteer.roams']);
	assert.equal(snapshot.conflict, null);
	assert.deepEqual((await profiles.apData()).radios, responses['usteer.remote_info']);
	assert.ok(called.every(([object]) => object != 'easywrt.aps'));
});

test('a failed uSteer status does not suppress successful uSteer reads', async () => {
	const called = [];
	const rpc = { list: async () => ({ usteer: {} }), declare: ({ object, method }) => async () => {
		called.push(`${object}.${method}`);
		if (object === 'easywrt.usteer' && method === 'status') throw new Error('ubus unavailable');
		if (object === 'usteer' && method === 'remote_info') return { r1: {} };
		if (object === 'usteer' && method === 'get_clients') return { c1: {} };
		return {};
	} };
	const L = { resolveDefault: (p, f) => Promise.resolve(p).catch(() => f) };
	const profiles = Function('baseclass', 'ui', 'uci', 'rpc', 'L', '_', read('cortex/profiles.js'))({ extend: o => o }, {}, {}, rpc, L, s => s);
	assert.deepEqual((await profiles.steering()).live, {});
	assert.ok(called.includes('usteer.local_info'));
	const data = await profiles.apData();
	assert.ok(called.includes('usteer.remote_info'));
	assert.deepEqual(data.radios, { r1: {} });
});

test('steering skips uSteer reads while the object is absent and notices when it starts', async () => {
	let running = false;
	const called = [];
	const responses = {
		'usteer.local_info': { 'local#radio0': { ssid: 'home' } },
		'usteer.remote_info': { '192.168.1.2#radio1': { ssid: 'home' } },
		'usteer.get_clients': { 'aa:11:22:33:44:55': { 'local#radio0': { connected: true } } },
		'usteer.get_config': { ssid_list: [ 'home' ] },
		'luci-rpc.getHostHints': {}
	};
	const rpc = { list: async () => ({ usteer: running ? {} : null }), declare: ({ object, method }) => async () => {
		called.push(`${object}.${method}`);
		if (object === 'easywrt.usteer' && method === 'status') return { service: true, config: true, conflict: null };
		if (object === 'usteer' && !running) {
			const err = new Error('Object not found');
			err.code = -32000;
			throw err;
		}
		return responses[`${object}.${method}`] ?? null;
	} };
	const L = { resolveDefault: (p, f) => Promise.resolve(p).catch(() => f) };
	const profiles = Function('baseclass', 'ui', 'uci', 'rpc', 'L', '_', read('cortex/profiles.js'))({ extend: o => o }, {}, {}, rpc, L, s => s);
	const realNow = Date.now;
	let now = 1000000;
	Date.now = () => now;
	try {
		const off = await profiles.steering();
		assert.equal(off.live, null);
		assert.equal(off.here, null);
		assert.deepEqual(called.filter(c => c.startsWith('usteer.')), []);

		called.length = 0;
		assert.deepEqual(await profiles.apData(), { radios: null, clients: null });
		assert.deepEqual(called, [], 'apData skips uSteer calls inside the minute');

		now += 60001;
		running = true;
		const on = await profiles.apData();
		assert.ok(called.includes('usteer.remote_info'));
		assert.ok(called.includes('usteer.get_clients'));
		assert.deepEqual(on.radios, responses['usteer.remote_info']);
		assert.deepEqual(on.clients, responses['usteer.get_clients']);
		const back = await profiles.steering();
		assert.deepEqual(back.here, responses['usteer.local_info']);
		assert.deepEqual(back.live, responses['usteer.get_config']);
	} finally {
		Date.now = realNow;
	}
});

test('profiles roams helper normalizes null and malformed responses', async () => {
	for (const response of [null, {}, { ts: 4, moves: null }, { ts: 4, moves: 'bad' }]) {
		const rpc = { declare: ({ object, method }) => async () => object === 'easywrt.usteer' && method === 'roams' ? response : null };
		const L = { resolveDefault: (p, f) => Promise.resolve(p).catch(() => f) };
		const profiles = Function('baseclass', 'ui', 'uci', 'rpc', 'L', '_', read('cortex/profiles.js'))({ extend: o => o }, {}, {}, rpc, L, s => s);
		const result = await profiles.roams();
		assert.ok(Array.isArray(result.moves), JSON.stringify(response));
	}
});

test('profiles view loads without accesspoints.js and without its ACL', async () => {
	const viewSource = read('view/cortex/set/profiles.js');
	assert.doesNotMatch(viewSource, /'require cortex\.accesspoints/);
	assert.doesNotMatch(viewSource, /\baccesspoints\./);

	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-profiles-'));
	try {
		const copy = path.join(folder, 'resources');
		fs.cpSync(resources, copy, { recursive: true });
		fs.rmSync(path.join(copy, 'cortex/accesspoints.js'));
		assert.equal(fs.existsSync(path.join(copy, 'cortex/accesspoints.js')), false);
		for (const file of [ 'view/cortex/set/profiles.js', 'cortex/profiles.js' ]) {
			const source = fs.readFileSync(path.join(copy, file), 'utf8');
			for (const match of source.matchAll(/'require (cortex\.[^']+?)(?: as [^']+)?'/g))
				assert.ok(fs.existsSync(path.join(copy, match[1].replaceAll('.', '/') + '.js')), match[1]);
		}
	} finally {
		fs.rmSync(folder, { recursive: true, force: true });
	}

	let steeringReads = 0;
	const profiles = {
		roams: () => Promise.resolve({}),
		steering: () => { steeringReads++; return Promise.resolve({ here: {}, peers: {}, clients: {}, hosts: {}, live: null }); }
	};
	const data = { load: () => Promise.resolve({ clients: [] }), loadCss: () => Promise.resolve() };
	const set = { useStyles: () => Promise.resolve(), loadOpt: () => Promise.resolve(), table() {}, box() {}, status() {} };
	const view = Function('view', 'dom', 'uci', 'set', 'chanai', 'profiles', 'data', 'cui', 'L', 'E', '_', viewSource)(
		{ extend: o => o }, {}, {}, set, { available: () => Promise.resolve(false), tabs() {} }, profiles, data, {},
		{ resolveDefault: (promise, fallback) => Promise.resolve(promise).catch(() => fallback), url: x => x },
		() => ({}), s => s);
	const loaded = await view.load();
	assert.equal(steeringReads, 1);
	assert.equal(loaded.length, 7);
});


function viewEnv({ modules = {}, accesspoints = { satisfied: true }, profiles: profileOverrides = {}, uci: uciOverride } = {}) {
	const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/profiles' });
	const { window } = dom, { document } = window;
	window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
	function E(tag, attrs, children = []) {
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (typeof val === 'function') el.addEventListener(key, val);
			else if (val != null) el.setAttribute(key, val);
		}
		el.append(...[children].flat(Infinity).filter(x => x != null && x !== false));
		return el;
	}
	const required = [], pollers = [];
	const L = {
		url: s => '/' + s,
		resolveDefault: (p, f) => Promise.resolve(p).catch(() => f),
		require(name) {
			required.push(name);
			if (Object.prototype.hasOwnProperty.call(modules, name)) return Promise.resolve(modules[name]);
			return Promise.reject(new Error('HTTP error 404'));
		}
	};
	let steeringCalls = 0;
	const profiles = {
		networks: () => [[{ ap: { ssid: 'home', ieee80211k: '1', bss_transition: '1' }, band: '2.4 GHz', off: false }]],
		steeringState: () => ({ preset: 'normal', values: { band_steering_interval: '120000' }, peers: false, scope: [] }),
		issues: () => [], hasPeer: () => false, preset: () => ({}), tuning: [],
		review: () => {}, roams: async () => ({}),
		steering: async () => { steeringCalls++; return { here: {}, peers: {}, clients: {}, hosts: {}, live: null, conflict: null }; },
		apData: async () => ({}),
		...profileOverrides
	};
	const settings = { profiles: { satisfied: true } };
	if (accesspoints) settings.accesspoints = accesspoints;
	const env = {
		view: { extend: o => o },
		ui: { menu: { load: async () => ({ children: { admin: { children: { settings: { children: settings } } } } }) } },
		dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
		uci: uciOverride || { sections: (c, t) => c === 'usteer' && t === 'usteer' ? [{ '.name': 'main', network: 'lan', enabled: '1', band_steering_interval: '120000' }] : [] },
		set: {
			useStyles: async () => {}, loadOpt: async () => [],
			status: (live, text) => E('span', {}, [text]),
			box: (title, icon, body) => E('section', { class: 'u-sbox' }, [E('div', { class: 'u-sbox-h' }, [E('span', {}, [title])]), ...body]),
			table: (cols, rows, foot, empty) => E('div', { class: 'u-table' }, rows.length ? rows.map(r => E('div', {}, cols.map(([, fn]) => fn(r)))) : [E('div', {}, [empty || ''])])
		},
		profiles,
		data: {
			BAND: {}, loadCss: async () => {}, load: async () => ({ clients: [] }), poll: fn => pollers.push(fn),
			bandLabel: b => b || '', icon: () => E('span'), signalLevel: () => ({ tone: 'ok', word: 'Good' })
		},
		cui: { client: c => E('span', {}, [c.display || c.mac]) },
		L, E, _: s => s, window, document, location: window.location, history: window.history
	};
	const source = read('view/cortex/set/profiles.js');
	const view = Function(...Object.keys(env), source)(...Object.values(env));
	return { view, env, required, pollers, steeringCalls: () => steeringCalls };
}

test('profiles loads saved AP data only when the AP module and route are authorized', async () => {
	const saved = { aps: [{ id: 'ap1', name: 'Office', mac: '02:aa:bb:cc:dd:ee', online: true,
		clients: [{ mac: '02:00:00:00:00:02', ssid: 'home', signal: -55 }] }] };

	let snapshots = 0;
	const authorized = viewEnv({ modules: { 'cortex.accesspoints': { snapshot: async () => { snapshots++; return saved; } } } });
	const loaded = await authorized.view.load();
	const root = authorized.view.render(loaded);
	assert.equal(snapshots, 1);
	assert.deepEqual(loaded[6].saved, saved);
	assert.ok(root.querySelector('a[href="/admin/settings/accesspoints"]'));
	assert.equal(authorized.steeringCalls(), 1);
	await authorized.pollers[0]();
	assert.equal(snapshots, 2);

	for (const [label, accesspoints] of [['denied', { satisfied: false }], ['absent', null]]) {
		snapshots = 0;
		const blocked = viewEnv({ modules: { 'cortex.accesspoints': { snapshot: async () => { snapshots++; return saved; } } }, accesspoints });
		const loadedBlocked = await blocked.view.load();
		const blockedRoot = blocked.view.render(loadedBlocked);
		assert.equal(snapshots, 0, label);
		assert.equal(loadedBlocked[6].saved, null, label);
		assert.equal(blockedRoot.querySelector('a[href="/admin/settings/accesspoints"]'), null, label);
		assert.ok(blockedRoot.textContent.includes('WiFi Optimization'), label);
		assert.ok(blockedRoot.textContent.includes('Devices'), label);
		await blocked.pollers[0]();
		assert.equal(snapshots, 0, label);
		assert.equal(blocked.steeringCalls(), 2, label);
	}

	const absent = viewEnv({ modules: {}, accesspoints: { satisfied: true } });
	const loadedAbsent = await absent.view.load();
	const absentRoot = absent.view.render(loadedAbsent);
	assert.equal(loadedAbsent[6].saved, null);
	assert.equal(absentRoot.querySelector('a[href="/admin/settings/accesspoints"]'), null);
	assert.equal(absent.required.includes('cortex.accesspoints'), true);
});


test('profiles refresh rebuilds network groups and select options from current UCI', async () => {
	let groups = [[{ ap: { ssid: 'old', ieee80211k: '1', bss_transition: '1' }, band: '2.4 GHz', off: false }]];
	const uci = {
		unload() {},
		sections: (c, t) => c === 'usteer' && t === 'usteer' ? [{ '.name': 'main', network: 'lan', enabled: '1', band_steering_interval: '120000' }] : []
	};
	const env = viewEnv({
		uci,
		profiles: {
			networks: () => groups,
			serviceState: async () => ({ ok: true, ownership: { mode: 'external' }, detected: { present: true } }),
			consentFlow: async (...args) => { await args[args.length - 1](); }
		}
	});
	const root = env.view.render(await env.view.load());
	const optionText = () => [...root.querySelectorAll('select[aria-label="Wi-Fi network"] option')].map(o => o.textContent);
	assert.deepEqual(optionText(), ['old']);
	groups = [[{ ap: { ssid: 'new', ieee80211k: '1', bss_transition: '1' }, band: '5 GHz', off: false }]];
	const importButton = [...root.querySelectorAll('button')].find(b => b.textContent === 'Import and manage');
	assert.ok(importButton);
	importButton.click();
	for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0));
	assert.deepEqual(optionText(), ['new']);
});
