const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(
	path.join(__dirname, '../overlay/www/luci-static/resources/view/cortex/clients.js'),
	'utf8'
);

const formatOrig = String.prototype.format;

function textOf(node) {
	if (node == null || node === false) return '';
	if (typeof node !== 'object') return String(node);
	return [].concat(node.children || []).flat(Infinity).map(textOf).join(' ');
}

function inCidr4(ip, cidr) {
	const parse = (s) => {
		const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(String(s || ''));
		if (!m) return null;
		const parts = m.slice(1).map(Number);
		if (parts.some((n) => n < 0 || n > 255)) return null;
		return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
	};
	const [ net, bitsStr ] = String(cidr || '').split('/');
	const bits = Number(bitsStr);
	const a = parse(ip), b = parse(net);
	if (a == null || b == null || !(bits >= 0 && bits <= 32)) return false;
	const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
	return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

async function setupView(opts = {}) {
	String.prototype.format = function (...a) {
		let i = 0;
		return this.replace(/%[sd]/g, () => a[i++]);
	};
	globalThis.L = { toArray: (v) => (v == null ? [] : [].concat(v)), url: (p) => `/${p}` };

	const E = (tag, attrs, children) => ({
		tag,
		attrs: attrs || {},
		children: children || [],
		disabled: false,
		setAttribute(k, v) { this.attrs[k] = v; },
		classList: { toggle(name, on) { this.attrs = this.attrs || {}; this.attrs.class = on ? name : ''; } }
	});
	const dom = {
		content(node, children) { node.children = Array.isArray(children) ? children : [ children ]; }
	};

	const rpcCalls = [];
	const rpc = {
		declare(spec) {
			if (spec.object === 'easywrt' && spec.method === 'wol_status') {
				if (opts.wolStatusMissing) return undefined;
				return async () => {
					rpcCalls.push([ 'wol_status' ]);
					if (opts.wolStatusError) throw opts.wolStatusError;
					if (opts.wolStatusSequence) {
						const next = opts.wolStatusSequence.shift();
						if (next instanceof Error) throw next;
						return next;
					}
					return opts.wolStatusResponse ?? { available: false };
				};
			}
			if (spec.object === 'easywrt' && spec.method === 'wake') {
				return async (mac, iface) => {
					rpcCalls.push([ 'wake', mac, iface ]);
					if (opts.wakeHandler) return opts.wakeHandler(mac, iface);
					if (opts.wakeError) throw opts.wakeError;
					return opts.wakeResponse ?? { ok: true, mac: mac.toLowerCase(), iface };
				};
			}
			return async () => null;
		}
	};

	const modals = [];
	let hiddenModals = 0;
	const tree = {
		children: {
			admin: {
				children: {
					/* the page needs read access only, so the router marks it read-only for everyone */
					clients: { satisfied: true, readonly: true },
					ports: { satisfied: true },
					network: { children: { dhcp: { satisfied: true, readonly: !!opts.readonly } } },
					wifi: { satisfied: true }, settings: { children: { accesspoints: { satisfied: !!opts.aps }, networks: { satisfied: true, readonly: !!opts.readonly } } }
				}
			}
		}
	};

	const ui = {
		menu: { load: async () => tree },
		showModal(title, body) { modals.push({ title, body }); },
		hideModal() { hiddenModals++; },
		changes: { async init() {} }
	};

	const dhcpHosts = opts.dhcpHosts || [], uciCalls = [];
	const uci = {
		load: async () => {},
		sections(cfg, type) {
			if (cfg === 'firewall' && type === 'zone') return opts.zones || [];
			if (cfg === 'network' && type === 'interface') return opts.netIfaces || [];
			if (cfg === 'firewall' && type === 'rule') return opts.rules || [];
			return cfg === 'dhcp' && type === 'host' ? dhcpHosts : [];
		},
		add() { return 's1'; },
		set(...a) { uciCalls.push([ 'set', ...a ]); },
		remove(...a) { uciCalls.push([ 'remove', ...a ]); },
		move() {},
		save: async () => {}
	};

	const quickTiles = [];
	let openedTabs = null;
	const cui = {
		Table: class {
			constructor(cols) { this.cols = cols; }
			update(rows) { this.rows = rows; }
			select() {}
		},
		Panel: class {
			open(_title, tabs) { openedTabs = tabs; }
			close() {}
			draw() {}
		},
		cap: () => E('div'),
		group: () => E('div'),
		check: () => E('div'),
		search: () => ({ querySelector: () => ({}) }),
		links: () => E('div'),
		side: () => E('div'),
		toggle: () => E('div'),
		store: () => null,
		dot: () => E('span'),
		client: () => E('span'),
		section: (title, body) => ({ tag: 'section', title, children: body }),
		kv: () => [],
		cardAction: () => E('button'),
		quick: (icon, label, fn, disabled, tip) => {
			let focused = 0;
			const tile = {
				icon, label, fn, disabled: !!disabled, tip,
				isConnected: true,
				focus() { focused++; },
				getFocused: () => focused
			};
			quickTiles.push(tile);
			return tile;
		},
		danger: () => E('div')
	};

	const snap = opts.snap || {
		clients: [
			{ mac: '02:AA:BB:CC:DD:EE', display: 'Workstation', online: false, network: 'LAN' }
		],
		llonly: [],
		lan: { interface: 'lan', proto: 'static', l3_device: 'br-lan', 'ipv4-address': [ { address: '192.168.1.1', mask: 24 } ] },
		ifaces: [
			{ interface: 'lan', proto: 'static', l3_device: 'br-lan', 'ipv4-address': [ { address: '192.168.1.1', mask: 24 } ] },
			{ interface: 'iot', proto: 'static', l3_device: 'br-lan.20', 'ipv4-address': [ { address: '192.168.20.1', mask: 24 } ] },
			{ interface: 'wan', proto: 'dhcp', l3_device: 'eth1', 'ipv4-address': [ { address: '203.0.113.2', mask: 24 } ] }
		],
		devices: {
			'br-lan': { bridge: true },
			'br-lan.20': { devtype: 'vlan' },
			'eth1': { devtype: 'ethernet' }
		},
		wans: [ { interface: 'wan' } ]
	};

	const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
		CLASS_GROUP: {},
		useStyles() {},
		poll() {},
		icon() {},
		inCidr: inCidr4,
		IP4: /^\d+(\.\d+){3}$/, HOSTNAME: /^[a-zA-Z0-9-]+$/,
		experience: () => 'Good',
		fmtBytes: (n) => `${n} B`,
		signalBars: () => null,
		signalLevel: () => ({ word: 'Good', tone: 'ok' }),
		netLabel: (n) => ({ iot: 'IoT' }[String(n).toLowerCase()] || String(n).toUpperCase()),
		clientUplink: opts.clientUplink || (() => ({ label: '—', transit: null, wifi: false })),
		load: async () => snap
	};

	const view = new Function(
		'view', 'data', 'accesspoints', 'rpc', 'cui', 'dom', 'E', '_', 'window', 'nlbw', 'uci', 'ui', 'featureinstall',
		source
	)(
		{ extend: (x) => x }, data, { snapshot: async () => ({ aps: opts.aps || [] }) }, rpc, cui, dom, E, (s) => s,
		{ addEventListener() {}, setTimeout() {} }, undefined, uci, ui,
		{ reviewInstall: async (...args) => { rpcCalls.push([ 'reviewInstall', ...args ]); return { ok: opts.installed !== false }; } }
	);

	const loaded = await view.load();
	view.render(loaded);
	return {
		view,
		uciCalls,
		rpcCalls,
		modals,
		quickTiles,
		getHiddenModals: () => hiddenModals,
		getOpenedTabs: () => openedTabs,
		cleanup() {
			delete globalThis.L;
			String.prototype.format = formatOrig;
		}
	};
}

test('Wake button is omitted when etherwake is absent', async () => {
	const ctx = await setupView({ wolStatusResponse: { available: false } });
	try {
		assert.deepEqual(ctx.rpcCalls, [ [ 'wol_status' ] ]);
		ctx.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'Workstation' });
		assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
		assert.equal(ctx.quickTiles.some((t) => t.label === 'Disconnect'), true);
	} finally { ctx.cleanup(); }
});

test('Wake button is omitted cleanly when wol_status RPC fails or is denied', async () => {
	const ctxDenied = await setupView({ wolStatusError: new Error('Access denied') });
	try {
		assert.equal(ctxDenied.view.wolAvailable, false);
		ctxDenied.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'Workstation' });
		assert.equal(ctxDenied.quickTiles.some((t) => t.label === 'Wake device'), false);
	} finally { ctxDenied.cleanup(); }

	const ctxMissing = await setupView({ wolStatusMissing: true });
	try {
		assert.equal(ctxMissing.view.wolAvailable, false);
		ctxMissing.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'Workstation' });
		assert.equal(ctxMissing.quickTiles.some((t) => t.label === 'Wake device'), false);
	} finally { ctxMissing.cleanup(); }
});

test('Wake button, Settings tab, and wol_status RPC are omitted for read-only sessions', async () => {
	const ctx = await setupView({ wolStatusResponse: { available: true }, readonly: true });
	try {
		assert.deepEqual(ctx.rpcCalls, []);
		ctx.view.open('02:AA:BB:CC:DD:EE');
		assert.equal(ctx.getOpenedTabs().some((t) => t.id === 'settings'), false);
		ctx.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'Workstation' });
		assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
	} finally { ctx.cleanup(); }
});

test('Wake button is hidden for invalid, multicast, broadcast, zero, missing MAC, or gateway', async () => {
	const ctx = await setupView({ wolStatusResponse: { available: true } });
	try {
		const clients = [
			{ mac: '00:00:00:00:00:00', display: 'Zero' },
			{ mac: 'FF:FF:FF:FF:FF:FF', display: 'Broadcast' },
			{ mac: '01:00:5E:00:00:01', display: 'Multicast4' },
			{ mac: '33:33:00:00:00:01', display: 'Multicast6' },
			{ mac: 'not-a-mac', display: 'Bad' },
			{ display: 'Missing' },
			{ mac: '02:AA:BB:CC:DD:01', display: 'Gateway', gateway: true }
		];
		for (const c of clients) {
			ctx.quickTiles.length = 0;
			ctx.view.actions(c);
			assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false, `Unexpected Wake for ${c.display}`);
		}
	} finally { ctx.cleanup(); }
});

test('Wake opens accessible confirmation modal, sends easywrt.wake on VLAN bridge, and shows inline success feedback', async () => {
	const ctx = await setupView({ wolStatusResponse: { available: true } });
	try {
		const client = { mac: '02:AA:BB:CC:DD:EE', display: 'Media PC', network: 'IoT' };
		const nodes = ctx.view.actions(client);
		const status = nodes.at(-1);
		assert.equal(status.attrs.role, 'status');
		const wakeTile = ctx.quickTiles.find((t) => t.label === 'Wake device');
		assert.ok(wakeTile);
		assert.equal(wakeTile.icon, 'power');

		wakeTile.fn();
		assert.equal(ctx.modals.length, 1);
		assert.equal(ctx.modals[0].title, 'Wake Media PC?');
		const bodyText = textOf({ children: ctx.modals[0].body });
		assert.match(bodyText, /02:AA:BB:CC:DD:EE/);
		assert.match(bodyText, /br-lan\.20/);

		const actionsRow = ctx.modals[0].body.at(-1);
		const [ cancelBtn, , confirmBtn ] = actionsRow.children;
		assert.equal(cancelBtn.attrs.type, 'button');
		assert.equal(confirmBtn.attrs.type, 'button');
		cancelBtn.attrs.click();
		assert.equal(ctx.getHiddenModals(), 1);
		assert.equal(wakeTile.getFocused(), 1);
		assert.equal(ctx.rpcCalls.filter((c) => c[0] === 'wake').length, 0);

		await confirmBtn.attrs.click();
		assert.equal(ctx.getHiddenModals(), 2);
		assert.equal(wakeTile.getFocused(), 2);
		assert.deepEqual(ctx.rpcCalls.filter((c) => c[0] === 'wake'), [
			[ 'wake', '02:AA:BB:CC:DD:EE', 'br-lan.20' ]
		]);
		assert.equal(textOf(status), 'Magic packet sent to 02:AA:BB:CC:DD:EE.');
		assert.equal(status.className, 'u-acts-msg u-ok');
	} finally { ctx.cleanup(); }
});

test('Wake disables controls and ignores double-clicks while RPC is in flight', async () => {
	let resolveWake;
	const ctx = await setupView({
		wolStatusResponse: { available: true },
		wakeHandler: () => new Promise((resolve) => { resolveWake = resolve; })
	});
	try {
		const nodes = ctx.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'Workstation', network: 'LAN' });
		const status = nodes.at(-1);
		const wakeTile = ctx.quickTiles.find((t) => t.label === 'Wake device');
		wakeTile.fn();

		const [ cancelBtn, , confirmBtn ] = ctx.modals[0].body.at(-1).children;
		const p1 = confirmBtn.attrs.click();
		assert.equal(confirmBtn.disabled, true);
		assert.equal(cancelBtn.disabled, true);
		assert.equal(wakeTile.disabled, true);
		assert.equal(ctx.getHiddenModals(), 0);

		// Second click on confirm, cancel, or wake tile while in-flight is ignored.
		confirmBtn.attrs.click();
		cancelBtn.attrs.click();
		wakeTile.fn();
		await Promise.resolve();
		confirmBtn.attrs.click();
		assert.equal(ctx.modals.length, 1);
		assert.equal(ctx.rpcCalls.filter((c) => c[0] === 'wake').length, 1);

		resolveWake({ ok: true, mac: '02:aa:bb:cc:dd:ee', iface: 'br-lan' });
		await p1;

		assert.equal(confirmBtn.disabled, false);
		assert.equal(cancelBtn.disabled, false);
		assert.equal(wakeTile.disabled, false);
		assert.equal(ctx.getHiddenModals(), 1);
		assert.equal(textOf(status), 'Magic packet sent to 02:AA:BB:CC:DD:EE.');
	} finally { ctx.cleanup(); }
});

test('Wake resolves VLAN for offline local client via static DHCP reservation IP and hides Wake for AP-only clients with no local match', async () => {
	const ctx = await setupView({
		wolStatusResponse: { available: true },
		dhcpHosts: [ { '.name': 'h1', mac: '02:AA:BB:CC:DD:10', ip: '192.168.20.44' } ],
		aps: [
			{
				online: true,
				name: 'Office AP',
				mac: '02:00:00:00:00:99',
				clients: [ { mac: '02:AA:BB:CC:DD:29', ssid: 'Guest', signal: -62 } ]
			}
		]
	});
	try {
		// Offline local client with no c.network or live IP, only a DHCP static reservation on VLAN 20
		ctx.view.actions({ mac: '02:AA:BB:CC:DD:10', display: 'Offline IoT', online: false });
		ctx.quickTiles.find((t) => t.label === 'Wake device').fn();
		await ctx.modals[0].body.at(-1).children.at(-1).attrs.click();
		assert.deepEqual(ctx.rpcCalls.filter((c) => c[0] === 'wake'), [
			[ 'wake', '02:AA:BB:CC:DD:10', 'br-lan.20' ]
		]);

		// AP-only client with no known local network, IP, or DHCP reservation must NOT offer Wake
		ctx.quickTiles.length = 0;
		ctx.modals.length = 0;
		ctx.view.actions({
			mac: '02:AA:BB:CC:DD:20',
			display: 'AP Laptop',
			ap: 'Office AP',
			wireless: { iface: { ifname: 'ap0-lan', ssid: 'Corp' } }
		});
		assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
		assert.equal(ctx.modals.length, 0);
		assert.equal(ctx.rpcCalls.filter((c) => c[0] === 'wake').length, 1);

		// AP-only row created directly by snapshot() with just AP + MAC also must NOT offer Wake
		const apOnlyRow = ctx.view.snap.clients.find((c) => c.mac === '02:AA:BB:CC:DD:29');
		assert.ok(apOnlyRow);
		assert.equal(apOnlyRow.ap, 'Office AP');
		ctx.quickTiles.length = 0;
		ctx.view.actions(apOnlyRow);
		assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
		assert.equal(ctx.rpcCalls.filter((c) => c[0] === 'wake').length, 1);
	} finally { ctx.cleanup(); }
});

test('Wake is offered for AP clients when IP, network, or DHCP reservation matches a local LAN/VLAN subnet, and omitted when IP does not match any local subnet', async () => {
	const ctx = await setupView({
		wolStatusResponse: { available: true },
		dhcpHosts: [
			{ '.name': 'h-ap-vlan', mac: '02:AA:BB:CC:DD:22', ip: '192.168.20.45' },
			{ '.name': 'h-ap-unmatched', mac: '02:AA:BB:CC:DD:24', ip: '10.99.99.99' }
		]
	});
	try {
		// AP client with IP matching local VLAN 20 subnet resolves br-lan.20 (never ap0-lan or br-lan)
		ctx.view.actions({
			mac: '02:AA:BB:CC:DD:21',
			display: 'AP IoT Sensor',
			ap: 'Office AP',
			ipaddrs: [ '192.168.20.42' ],
			wireless: { iface: { ifname: 'ap0-lan', ssid: 'IoT' } }
		});
		const vlanTile = ctx.quickTiles.find((t) => t.label === 'Wake device');
		assert.ok(vlanTile);
		vlanTile.fn();
		assert.match(textOf({ children: ctx.modals[0].body }), /br-lan\.20/);
		await ctx.modals[0].body.at(-1).children.at(-1).attrs.click();
		assert.deepEqual(ctx.rpcCalls.filter((c) => c[0] === 'wake').at(-1), [
			'wake', '02:AA:BB:CC:DD:21', 'br-lan.20'
		]);

		// AP client with IP matching local LAN subnet resolves br-lan explicitly
		ctx.quickTiles.length = 0;
		ctx.modals.length = 0;
		ctx.view.actions({
			mac: '02:AA:BB:CC:DD:23',
			display: 'AP LAN Laptop',
			ap: 'Office AP',
			ip: '192.168.1.50',
			wireless: { iface: { ifname: 'ap0-lan', ssid: 'Corp' } }
		});
		const lanTile = ctx.quickTiles.find((t) => t.label === 'Wake device');
		assert.ok(lanTile);
		lanTile.fn();
		assert.match(textOf({ children: ctx.modals[0].body }), /br-lan/);
		await ctx.modals[0].body.at(-1).children.at(-1).attrs.click();
		assert.deepEqual(ctx.rpcCalls.filter((c) => c[0] === 'wake').at(-1), [
			'wake', '02:AA:BB:CC:DD:23', 'br-lan'
		]);

		// AP client with no live IP/network, only a DHCP reservation matching local VLAN 20 subnet
		ctx.quickTiles.length = 0;
		ctx.modals.length = 0;
		ctx.view.actions({
			mac: '02:AA:BB:CC:DD:22',
			display: 'AP Reserved Device',
			ap: 'Office AP',
			wireless: { iface: { ifname: 'ap0-lan', ssid: 'IoT' } }
		});
		const resTile = ctx.quickTiles.find((t) => t.label === 'Wake device');
		assert.ok(resTile);
		resTile.fn();
		assert.match(textOf({ children: ctx.modals[0].body }), /br-lan\.20/);
		await ctx.modals[0].body.at(-1).children.at(-1).attrs.click();
		assert.deepEqual(ctx.rpcCalls.filter((c) => c[0] === 'wake').at(-1), [
			'wake', '02:AA:BB:CC:DD:22', 'br-lan.20'
		]);

		// AP client with explicit local network match resolves that local VLAN interface
		ctx.quickTiles.length = 0;
		ctx.modals.length = 0;
		ctx.view.actions({
			mac: '02:AA:BB:CC:DD:27',
			display: 'AP Local Network Device',
			ap: 'Office AP',
			network: 'IoT',
			wireless: { iface: { ifname: 'ap0-lan', ssid: 'IoT' } }
		});
		const netTile = ctx.quickTiles.find((t) => t.label === 'Wake device');
		assert.ok(netTile);
		netTile.fn();
		assert.match(textOf({ children: ctx.modals[0].body }), /br-lan\.20/);
		await ctx.modals[0].body.at(-1).children.at(-1).attrs.click();
		assert.deepEqual(ctx.rpcCalls.filter((c) => c[0] === 'wake').at(-1), [
			'wake', '02:AA:BB:CC:DD:27', 'br-lan.20'
		]);

		// AP client with IP not matching any local LAN subnet (foreign VLAN or WAN) must NOT offer Wake
		for (const client of [
			{ mac: '02:AA:BB:CC:DD:25', display: 'Foreign VLAN AP Client', ap: 'Office AP', ipaddrs: [ '10.99.0.50' ] },
			{ mac: '02:AA:BB:CC:DD:26', display: 'WAN Subnet AP Client', ap: 'Office AP', ipaddrs: [ '203.0.113.55' ] },
			{ mac: '02:AA:BB:CC:DD:24', display: 'Unmatched Reservation AP Client', ap: 'Office AP' }
		]) {
			ctx.quickTiles.length = 0;
			ctx.view.actions(client);
			assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false, `Unexpected Wake for ${client.display}`);
		}
		assert.equal(ctx.rpcCalls.filter((c) => c[0] === 'wake').length, 4);
	} finally { ctx.cleanup(); }
});

test('Wake omits iface (undefined) for local clients when no local LAN device is known, ignores bridged WAN / @alias, and hides Wake for unmatched AP clients', async () => {
	const ctx = await setupView({
		wolStatusResponse: { available: true },
		snap: {
			clients: [
				{ mac: '02:AA:BB:CC:DD:30', display: 'Remote AP Host', ap: 'Hall AP', network: 'WAN_BRIDGE' },
				{ mac: '02:AA:BB:CC:DD:31', display: 'Local Host', network: 'WAN_BRIDGE' }
			],
			llonly: [],
			lan: { interface: 'lan', proto: 'static', device: '@invalid' },
			bridge: { iface: 'wan_bridge', device: 'br-wan' },
			ifaces: [
				{ interface: 'wan_bridge', proto: 'none', l3_device: 'br-wan' },
				{ interface: 'wan', proto: 'dhcp', l3_device: 'eth1' }
			],
			devices: { 'br-wan': { bridge: true }, 'eth1': { devtype: 'ethernet' } },
			wans: [ { interface: 'wan' } ]
		}
	});
	try {
		// AP client with only non-LAN network must NOT offer Wake
		ctx.view.actions({ mac: '02:AA:BB:CC:DD:30', display: 'Remote AP Host', ap: 'Hall AP', network: 'WAN_BRIDGE' });
		assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
		assert.equal(ctx.rpcCalls.filter((c) => c[0] === 'wake').length, 0);

		// Explicit non-LAN networks must not fall through to the backend LAN default.
		ctx.quickTiles.length = 0;
		ctx.view.actions({ mac: '02:AA:BB:CC:DD:31', display: 'Local Host', network: 'WAN_BRIDGE' });
		assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
		ctx.view.actions({ mac: '02:AA:BB:CC:DD:31', display: 'Local Host' });
		ctx.quickTiles.find((t) => t.label === 'Wake device').fn();
		const bodyText = textOf({ children: ctx.modals[0].body });
		assert.equal(bodyText, 'Send a Wake-on-LAN magic packet to 02:AA:BB:CC:DD:31. The device must have Wake-on-LAN turned on. WiFi devices usually cannot be woken. A sent packet does not confirm that the device is awake. Cancel   Send packet');
		await ctx.modals[0].body.at(-1).children.at(-1).attrs.click();
		assert.deepEqual(ctx.rpcCalls.filter((c) => c[0] === 'wake'), [
			[ 'wake', '02:AA:BB:CC:DD:31', undefined ]
		]);
	} finally { ctx.cleanup(); }
});

test('a Wi-Fi-only network without a configured device cannot wake via its radio or the default LAN', async () => {
	const ctx = await setupView({ wolStatusResponse: { available: true } });
	try {
		const snap = ctx.view.snap;
		snap.netcfg = { guest: { proto: 'static' } };
		snap.devices['phy0-ap1'] = {};
		snap.ifaces.push({ interface: 'guest', proto: 'static', l3_device: 'phy0-ap1',
			'ipv4-address': [ { address: '192.168.98.1', mask: 24 } ] });
		for (const client of [ { network: 'Guest' }, { ip: '192.168.98.4' } ]) {
			ctx.view.actions({ mac: '02:AA:BB:CC:DD:31', display: 'Guest', ...client });
			assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
		}
	} finally { ctx.cleanup(); }
});

test('Wake is hidden for static clients in a masquerading zone', async () => {
	const ctx = await setupView({ wolStatusResponse: { available: true }, zones: [ { name: 'outside', network: [ 'iot' ], masq: '1' } ] });
	try {
		ctx.view.actions({ mac: '02:AA:BB:CC:DD:31', display: 'PC', network: 'IoT' });
		assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
	} finally { ctx.cleanup(); }
});

test('Wake uses a DHCP VLAN in the LAN zone and rejects known WAN clients', async () => {
	const ctx = await setupView({ wolStatusResponse: { available: true }, zones: [ { name: 'lan', network: [ 'lan', 'iot' ] } ] });
	try {
		const client = { mac: '02:AA:BB:CC:DD:31', display: 'PC' };
		ctx.view.actions({ ...client, network: 'WAN' });
		assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
		ctx.view.snap.ifaces.find((i) => i.interface === 'iot').proto = 'dhcp';
		ctx.view.actions({ ...client, network: 'IoT', ap: 'Office' });
		ctx.quickTiles.find((t) => t.label === 'Wake device').fn();
		await ctx.modals[0].body.at(-1).children.at(-1).attrs.click();
		assert.deepEqual(ctx.rpcCalls.filter((c) => c[0] === 'wake'), [ [ 'wake', client.mac, 'br-lan.20' ] ]);
	} finally { ctx.cleanup(); }
});

test('Wake falls back to br-lan and surfaces backend or RPC errors inline', async () => {
	const ctxErr = await setupView({
		wolStatusResponse: { available: true },
		wakeResponse: { ok: false, error: 'WAN interface is not allowed.' }
	});
	try {
		const nodes = ctxErr.view.actions({ mac: '02:AA:BB:CC:DD:EF', display: 'NAS' });
		const status = nodes.at(-1);
		const wakeTile = ctxErr.quickTiles.find((t) => t.label === 'Wake device');
		assert.ok(wakeTile);
		wakeTile.fn();
		assert.match(textOf({ children: ctxErr.modals[0].body }), /br-lan/);
		await ctxErr.modals[0].body.at(-1).children.at(-1).attrs.click();
		assert.deepEqual(ctxErr.rpcCalls.filter((c) => c[0] === 'wake'), [
			[ 'wake', '02:AA:BB:CC:DD:EF', 'br-lan' ]
		]);
		assert.equal(textOf(status), 'WAN interface is not allowed.');
		assert.equal(status.className, 'u-acts-msg u-bad');
	} finally { ctxErr.cleanup(); }

	const ctxReject = await setupView({
		wolStatusResponse: { available: true },
		wakeError: new Error('RPC timeout')
	});
	try {
		const nodes = ctxReject.view.actions({ mac: '02:AA:BB:CC:DD:EF', display: 'NAS' });
		const status = nodes.at(-1);
		ctxReject.quickTiles.find((t) => t.label === 'Wake device').fn();
		await ctxReject.modals[0].body.at(-1).children.at(-1).attrs.click();
		assert.equal(textOf(status), 'RPC timeout');
		assert.equal(status.className, 'u-acts-msg u-bad');
	} finally { ctxReject.cleanup(); }
});

test('a device used by a VPN client keeps its reserved address', async () => {
	const mac = '02:AA:BB:CC:DD:EE';
	const host = { '.name': 'h1', mac, ip: '192.168.1.50' };
	const nodes = (root) => root == null || typeof root !== 'object' ? [] : [ root, ...[].concat(root.children || []).flat(Infinity).flatMap(nodes) ];
	const run = async (netIfaces, macs = mac) => {
		const ctx = await setupView({ dhcpHosts: [ { ...host, mac: macs } ], netIfaces });
		ctx.view.panel = { draw() {} };
		const all = [].concat(ctx.view.actions({ mac, display: 'Phone', ip: host.ip })).flat(Infinity).flatMap(nodes);
		const input = all.find((n) => n.attrs?.['aria-label'] === 'Fixed IP Address');
		input.value = '192.168.1.77';
		all.find((n) => n.tag === 'button' && textOf(n) === 'Update').attrs.click();
		const status = all.find((n) => n.attrs?.role === 'status');
		const why = textOf(status);
		const box = all.find((n) => n.attrs?.type === 'checkbox' && n.attrs.change && 'checked' in n.attrs && n.attrs.checked === '');
		const target = { checked: false };
		box.attrs.change({ target });
		return { calls: ctx.uciCalls, why, target, cleanup: ctx.cleanup };
	};
	const vpn = await run([ { '.name': 'ewvpn_1', cortex_vpn: 'ewvpn_1', cortex_name: 'Provider', cortex_devices: [ mac ] } ]);
	assert.deepEqual(vpn.calls, []);
	assert.match(vpn.why, /uses the VPN client "Provider"/);
	assert.equal(vpn.target.checked, true);
	vpn.cleanup();
	/* the reservation also lists the address the VPN client selected */
	const other = '02:AA:BB:CC:DD:FF';
	const shared = await run([ { '.name': 'ewvpn_1', cortex_vpn: 'ewvpn_1', cortex_name: 'Provider', cortex_devices: [ other ] } ], [ mac, other ]);
	assert.deepEqual(shared.calls, []);
	shared.cleanup();
	const plain = await run([]);
	assert.ok(plain.calls.some((c) => c[0] === 'set' && c[3] === 'ip' && c[4] === '192.168.1.77'));
	assert.ok(plain.calls.some((c) => c[0] === 'remove'));
	plain.cleanup();
});

test('a VPN client rule is not offered as a block to remove', async () => {
	const mac = '02:AA:BB:CC:DD:EE';
	const rule = { '.name': 'r1', src_mac: mac, target: 'REJECT' };
	const shows = async (r) => {
		const ctx = await setupView({ rules: [ r ] });
		const text = textOf({ children: [].concat(ctx.view.actions({ mac, display: 'Phone' })) });
		ctx.cleanup();
		return /Unblock/.test(text);
	};
	assert.equal(await shows(rule), true);
	assert.equal(await shows({ ...rule, cortex_vpn: 'ewvpn_1' }), false);
});


function allNodes(root) {
	if (root == null || typeof root !== 'object') return [];
	return [ root, ...[].concat(root.children || []).flat(Infinity).flatMap(allNodes) ];
}

test('Wake device is offered for offline wired clients only, and says what Wake-on-LAN needs', async () => {
	const ctx = await setupView({ wolStatusResponse: { available: true } });
	try {
		ctx.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'PC', online: false, port: 'lan1' });
		assert.ok(ctx.quickTiles.some((t) => t.label === 'Wake device'));
		ctx.quickTiles.length = 0;
		ctx.quickTiles.length = 0;
		ctx.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'Phone', online: false });
		assert.ok(ctx.quickTiles.some((t) => t.label === 'Wake device'));
		const wifiLast = await setupView({ wolStatusResponse: { available: true }, clientUplink: () => ({ label: 'Home · 5', transit: null, wifi: true }) });
		try {
			wifiLast.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'Phone', online: false });
			assert.equal(wifiLast.quickTiles.some((t) => t.label === 'Wake device'), false);
		} finally { wifiLast.cleanup(); }
		ctx.quickTiles.length = 0;
		ctx.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'PC', online: true, port: 'lan1' });
		assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
	} finally { ctx.cleanup(); }
});

test('missing etherwake offers the package install, and Wake appears only after it succeeded', async () => {
	for (const installed of [ false, true ]) {
		const ctx = await setupView({
			installed,
			wolStatusSequence: [ { available: false }, { available: true } ]
		});
		try {
			const drawn = [];
			ctx.view.panel = { isOpen: true, active: 'settings' };
			ctx.view.table = { selected: '02:AA:BB:CC:DD:EE' };
			ctx.view.draw = () => drawn.push('draw');
			ctx.view.open = (mac) => drawn.push(mac);
			const nodes = ctx.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'PC', online: false, port: 'lan1', network: 'LAN' });
			const flat = [].concat(nodes).flat(Infinity).flatMap(allNodes);
			const install = flat.find((n) => n.tag === 'button' && textOf(n) === 'Install Wake-on-LAN support');
			assert.match(textOf({ children: flat }), /etherwake/);
			assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
			await install.attrs.click();
			assert.deepEqual(ctx.rpcCalls.filter((c) => c[0] === 'reviewInstall'), [ [ 'reviewInstall', 'wol', 'Wake-on-LAN' ] ]);
			assert.equal(ctx.view.wolAvailable, installed);
			assert.deepEqual(drawn, installed ? [ 'draw', '02:AA:BB:CC:DD:EE' ] : []);
		} finally { ctx.cleanup(); }
	}
});

test('read-only sessions see no Wake or install action when etherwake is missing', async () => {
	const ctx = await setupView({ wolStatusResponse: { available: false }, readonly: true });
	try {
		const nodes = ctx.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'PC', online: false, port: 'lan1' });
		const flat = [].concat(nodes).flat(Infinity).flatMap(allNodes);
		assert.equal(flat.some((n) => n.tag === 'button' && /Install Wake/.test(textOf(n))), false);
		assert.equal(ctx.quickTiles.some((t) => t.label === 'Wake device'), false);
	} finally { ctx.cleanup(); }
});


test('install keeps the panel closed and does not pull back to another selected client', async () => {
	for (const state of [ { isOpen: false, selected: null }, { isOpen: true, selected: '02:00:00:00:00:99' } ]) {
		const ctx = await setupView({ installed: true, wolStatusSequence: [ { available: false }, { available: true } ] });
		try {
			const drawn = [];
			ctx.view.panel = { isOpen: state.isOpen, active: 'settings' };
			ctx.view.table = { selected: state.selected };
			ctx.view.draw = () => drawn.push('draw');
			ctx.view.open = (mac) => drawn.push(mac);
			const nodes = ctx.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'PC', online: false, port: 'lan1', network: 'LAN' });
			const flat = [].concat(nodes).flat(Infinity).flatMap(allNodes);
			const install = flat.find((n) => n.tag === 'button' && textOf(n) === 'Install Wake-on-LAN support');
			await install.attrs.click();
			assert.deepEqual(drawn, [ 'draw' ]);
		} finally { ctx.cleanup(); }
	}
});

test('install retries wol_status briefly and shows a message when it stays unknown', async () => {
	const retry = await setupView({
		installed: true,
		wolStatusSequence: [ { available: false }, new Error('rpcd reloading'), { available: true } ]
	});
	try {
		retry.view.panel = { isOpen: true, active: 'settings', open() {} };
		retry.view.table = { selected: '02:AA:BB:CC:DD:EE', select() {} };
		retry.view.draw = () => {};
		const nodes = retry.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'PC', online: false, port: 'lan1', network: 'LAN' });
		const flat = [].concat(nodes).flat(Infinity).flatMap(allNodes);
		const install = flat.find((n) => n.tag === 'button' && textOf(n) === 'Install Wake-on-LAN support');
		await install.attrs.click();
		assert.equal(retry.view.wolAvailable, true);
		assert.equal(retry.view.wolKnown, true);
		assert.equal(retry.view.wolNotice, null);
		assert.equal(retry.rpcCalls.filter((c) => c[0] === 'wol_status').length, 3);
	} finally { retry.cleanup(); }

	const unknown = await setupView({
		installed: true,
		wolStatusSequence: [ { available: false }, new Error('rpcd reloading'), new Error('rpcd reloading'), new Error('rpcd reloading') ]
	});
	try {
		unknown.view.panel = { isOpen: true, active: 'settings', open() {} };
		unknown.view.table = { selected: '02:AA:BB:CC:DD:EE', select() {} };
		unknown.view.draw = () => {};
		const nodes = unknown.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'PC', online: false, port: 'lan1', network: 'LAN' });
		const flat = [].concat(nodes).flat(Infinity).flatMap(allNodes);
		const install = flat.find((n) => n.tag === 'button' && textOf(n) === 'Install Wake-on-LAN support');
		await install.attrs.click();
		assert.equal(unknown.view.wolAvailable, false);
		assert.equal(unknown.view.wolKnown, false);
		assert.match(unknown.view.wolNotice?.text || '', /not ready yet|Reload the page/);
		const out = unknown.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'PC', online: false, port: 'lan1', network: 'LAN' });
		assert.match(textOf({ children: [].concat(out).flat(Infinity) }), /not ready yet|Reload the page/);
	} finally { unknown.cleanup(); }
});

test('a repeated install click calls reviewInstall only once while in flight', async () => {
	const ctx = await setupView({ installed: true, wolStatusSequence: [ { available: false }, { available: true } ] });
	try {
		ctx.view.panel = { isOpen: true, active: 'settings', open() {} };
		ctx.view.table = { selected: '02:AA:BB:CC:DD:EE', select() {} };
		ctx.view.draw = () => {};
		const nodes = ctx.view.actions({ mac: '02:AA:BB:CC:DD:EE', display: 'PC', online: false, port: 'lan1', network: 'LAN' });
		const flat = [].concat(nodes).flat(Infinity).flatMap(allNodes);
		const install = flat.find((n) => n.tag === 'button' && textOf(n) === 'Install Wake-on-LAN support');
		const first = install.attrs.click();
		const second = install.attrs.click();
		await Promise.all([ first, second ]);
		assert.equal(ctx.rpcCalls.filter((c) => c[0] === 'reviewInstall').length, 1);
	} finally { ctx.cleanup(); }
});
