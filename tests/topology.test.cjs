const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,
	'../overlay/www/luci-static/resources/view/cortex/topology.js'), 'utf8');
const appCss = fs.readFileSync(path.join(__dirname,
	'../overlay/www/luci-static/resources/cortex/app.css'), 'utf8');

async function topology(snapshot, rpc, more = []) {
	const radio = { name: 'local', band: '5 GHz' };
	const clients = [
		{ mac: 'A', port: 'lan1', online: true },
		{ mac: 'B', port: 'lan1', ip: '192.168.1.2', online: false },
		{ mac: 'C', wireless: { iface: { radio } }, online: true },
		...more
	];
	const data = {
		load: (_, options) => {
			assert.equal(options.bandwidth, 'collector');
			return { clients, ports: [ { device: 'lan1', up: true, clients } ], radios: [ radio ] };
		},
		kindName: kind => kind, artName: kind => ({ generic: 'unknown', iot: 'iot' })[kind] || null, isp: () => null, useStyles() {}, devImage() {}, ispLogo() {}
	};
	const view = new Function('view', 'data', 'accesspoints', 'vui', 'L', '_', 'recognition', 'rpc', source)(
		{ extend: v => v }, data, { snapshot }, { fromSnap() {} }, { url: x => x }, x => x, { glyph: c => c.kind || 'generic', device: () => null, mark: () => null }, rpc);
	view.snap = await view.load();
	view.opts = { clients: true, ip: true, signal: true, ssid: true, channel: true };
	return view;
}

const branches = view => Object.fromEntries(view.tree().children[0].children.map(n => [ n.id, n ]));
const ids = node => node.children.map(c => c.id);

test('host hints preserve names, do not assign brands and keep IP separate from signal', async () => {
	const view = await topology();
	const c = view.snap.clients[2];
	Object.assign(c, { ip: '192.168.100.111', signal: -55 });
	c.wireless.iface.ssid = 'Very long network name';
	for (const [host, kind, hint] of [
		['Mac', 'generic', 'Computer'], ['MacBookPro', 'laptop', 'laptop'], ['milink-abc', 'generic', 'MiLink device'],
		['garage-poe-switch', 'router', 'Network switch'], ['RedmiNote7Pro', 'generic', 'phone'],
		['Arnab-s-A15', 'generic', 'phone'], ['Kishore-Kumar-s-S21', 'generic', 'phone']
	]) {
		Object.assign(c, { name: host, display: host, kind });
		const node = branches(view)['radio:local'].children[0];
		assert.equal(node.label, host);
		assert.deepEqual(node.rows, [hint, c.ip, 'Very long network name · -55 dBm · Ch. ?']);
	}
	Object.assign(c, { name: 'inverter', display: 'inverter' });
	assert.equal(branches(view)['radio:local'].children[0].glyph, 'p-iot');
	c.ident = { class_conflict: true };
	assert.equal(branches(view)['radio:local'].children[0].glyph, 'p-unknown');
});

test('unknown placement is logical and a saved address cannot claim a live IP', async () => {
	const view = await topology();
	const live = { mac: '02:00:00:00:AB:CD', online: true, display: 'client-abcd', ip: '192.168.1.8' };
	view.snap.clients = [...view.snap.clients, live, { mac: 'old', stale: true, online: false, ip: live.ip }];
	const node = branches(view)[live.mac];
	assert.equal(node.logical, true);
	assert.equal(node.label, 'Unknown device · ABCD');
	assert.deepEqual(node.rows, [live.ip, 'Location unknown']);
	assert.equal(branches(view).old, undefined);
	view.opts.offline = true;
	assert.deepEqual(branches(view).old.rows, ['Offline · Saved device']);
});

test('live associations override bridge placement but not local radio evidence', async () => {
	const view = await topology(() => ({ aps: [
		{ id: 'one', mac: 'A', online: true, clients: [
			{ mac: 'B', signal: -47, ssid: 'Home', channel: 6 }, { mac: 'C' }, { mac: 'X' }
		] },
		{ id: 'two', online: true, clients: [ { mac: 'D' }, { mac: 'D' }, { mac: 'X' } ] },
		{ id: 'three', online: false, clients: [ { mac: 'B' } ] }
	] }));
	const tree = branches(view);
	assert.deepEqual(ids(tree['port:lan1']), [ 'ap:one' ]);
	assert.equal(tree['ap:one'], undefined);
	tree['ap:one'] = tree['port:lan1'].children[0];
	assert.equal(tree['ap:one'].link, 'Bridge path');
	assert.deepEqual(ids(tree['radio:local']), [ 'C' ]);
	assert.deepEqual(ids(tree['ap:one']), [ 'B' ]);
	assert.equal(tree['ap:one'].children[0].sub, '192.168.1.2 · Home · -47 dBm · Ch. 6');
	assert.equal(tree['ap:one'].children[0].off, false);
	assert.deepEqual(ids(tree['ap:two']), [ 'D' ]);
	assert.equal(tree['ap:two'].logical, true);
	assert.equal(tree['ap:two'].link, 'Controller (logical)');
	assert.deepEqual(ids(tree['ap:three']), []);
	view.opts.offline = true;
	assert.deepEqual(Object.keys(branches(view)).filter(k => k.startsWith('ap:')), [ 'ap:three' ]);
	view.mode = 'infra';
	assert.deepEqual(ids(branches(view)['port:lan1'].children[0]), []);
	assert.equal(branches(view)['ap:three'].off, true);
});

test('AP-side uplink names do not identify router ports', async () => {
	const view = await topology(() => ({ aps: [
		{ id: 'other', mac: 'Z', online: true, uplink: { device: 'lan1', confirmed: true } }
	] }));
	assert.equal(branches(view)['ap:other'].logical, true);
	view.snap.aps[0].mac = 'A';
	view.snap.ports.push({ ...view.snap.ports[0], device: 'lan2' });
	assert.equal(branches(view)['ap:other'].logical, true);
});

test('unavailable AP telemetry leaves local topology intact', async () => {
	for (const snapshot of [ undefined, () => null, async () => { throw Error('offline'); } ]) {
		const tree = branches(await topology(snapshot));
		assert.deepEqual(ids(tree['port:lan1']), [ 'A', 'B' ]);
		assert.deepEqual(ids(tree['radio:local']), [ 'C' ]);
	}
});

function timelineRpc(state, first = 1000, items = []) {
	const calls = [];
	return { calls, declare: (spec) => async (...args) => {
		calls.push([ spec.method, ...args ]);
		if (spec.object !== 'easywrt.timeline') return null;
		if (spec.method === 'changes') return { first, last: first + 100, items };
		return typeof state === 'function' ? state(...args) : state;
	} };
}

test('a past time redraws clients on their uplink then, and Now returns to live', async () => {
	const rpc = timelineRpc((time) => ({ time, first: 1000, last: 2000, aps: [ { id: 'one', online: false } ], clients: [
		{ mac: 'a', online: true, uplink: { id: 'router', kind: 'router' }, band: '5 GHz', ssid: 'HomeLab', signal: -50, ip: '192.168.1.9' },
		{ mac: 'C', online: false, uplink: { id: 'router', kind: 'router' }, band: '5 GHz' },
		{ mac: 'D', online: true, uplink: { id: 'two', name: 'Hall AP', kind: 'ap' }, band: '5 GHz', ssid: 'HomeLab', signal: -61 },
		{ mac: 'E', online: true, uplink: { id: 'wired', name: 'lan1', kind: 'wired', port: 'lan1' }, ip: '192.168.1.20' }
	] }));
	const view = await topology(() => ({ aps: [
		{ id: 'one', mac: 'Z', online: true, clients: [ { mac: 'X' } ] },
		{ id: 'two', online: true, clients: [] }
	] }), rpc);
	assert.equal(view.first, 1000);
	view.draw = () => {};
	view.drawSide = () => {};

	await view.setTime(1500);
	assert.equal(view.pastTime, 1500);
	assert.deepEqual(rpc.calls.at(-1), [ 'state', 1500 ]);
	let tree = branches(view);
	// A was wired now, but on the 5 GHz radio then; C was offline and is hidden like live offline Wi-Fi clients.
	assert.deepEqual(ids(tree['radio:local']), [ 'A' ]);
	assert.equal(tree['radio:local'].children[0].sub, '192.168.1.9 · HomeLab · -50 dBm · Ch. ?');
	assert.deepEqual(ids(tree['port:lan1']), [ 'E' ]);
	assert.equal(tree['ap:one'].off, true);
	assert.deepEqual(ids(tree['ap:one']), []);
	assert.deepEqual(ids(tree['ap:two']), [ 'D' ]);
	assert.equal(tree.C, undefined);
	view.opts.offline = true;
	assert.deepEqual(Object.keys(branches(view)).filter((k) => k === 'C'), [ 'C' ]);
	assert.equal(branches(view).C.off, true);
	view.opts.offline = false;

	// The live snapshot is untouched and comes back on Now.
	await view.setTime(null);
	assert.equal(view.pastTime, null);
	tree = branches(view);
	assert.deepEqual(ids(tree['port:lan1']), [ 'A', 'B' ]);
	assert.deepEqual(ids(tree['radio:local']), [ 'C' ]);

	// A failed or empty state keeps the live view.
	const empty = await topology(undefined, timelineRpc({ clients: [] }));
	empty.draw = () => {};
	empty.drawSide = () => {};
	await empty.setTime(1500);
	assert.equal(empty.pastTime, null);
	assert.deepEqual(ids(branches(empty)['port:lan1']), [ 'A', 'B' ]);
});

test('no recorded history leaves the scrubber off', async () => {
	const view = await topology(undefined, timelineRpc({}, null));
	assert.equal(view.first, null);
	view.draw = () => {};
	await view.setTime(1500);
	assert.equal(view.pastTime, null);
	assert.equal((await topology()).first, null);
});

test('the time bar marks recorded events only when there are some', async () => {
	const now = Math.floor(Date.now() / 1000);
	const first = now - 1000;
	const view = await topology(undefined, timelineRpc({}, first, [ { time: now - 500 }, { time: now - 499 }, { time: first - 10 }, { time: now } ]));
	assert.equal(view.first, first);
	assert.deepEqual(view.ticks(), [ 50, 100 ]);
	const items = [ { time: first + 10 } ];
	const rpc = timelineRpc({}, first, items);
	const live = await topology(undefined, rpc);
	items.push({ time: now });
	await live.refreshEvents();
	assert.deepEqual(live.events, [ first + 10, now ]);
	assert.equal(rpc.calls.at(-1)[1], 0);
	assert.equal(rpc.calls.at(-1)[3], 1);
	const quiet = await topology(undefined, timelineRpc({}, first));
	assert.deepEqual(quiet.ticks(), []);
	assert.deepEqual((await topology(undefined, timelineRpc({}, null, [ { time: now } ]))).events, []);
	assert.match(source, /this\.timeBox\.hidden = this\.first == null/);
	assert.doesNotMatch(source, /cui\.Timeline/);
});

test('collector rates fill wired links without replacing measured Wi-Fi rates', () => {
	let now = 0;
	const code = source.slice(source.indexOf('let counters = null;'), source.indexOf('function apChain('));
	const rates = new Function('Date', code + '\nreturn linkRates;')({ now: () => now += 1000 });
	const wifi = { mac: 'B', wireless: {}, rxbytes: 0, txbytes: 0, down: 7000 };
	const snap = { ports: [], clients: [{ mac: 'A', down: 5000, up: 3000 }, wifi] };
	rates(snap);
	wifi.rxbytes = 2000;
	const measured = rates(snap);
	assert.equal(measured.get('A'), 8000);
	assert.equal(measured.get('B'), 16000);
});

test('links with traffic animate faster for higher rates and idle links stay still', async () => {
	const view = await topology(undefined, undefined, [ { mac: 'F', port: 'lan1', online: true, down: 4e6, up: 1e6 } ]);
	assert.equal(view.flow(0), null);
	assert.equal(view.flow(undefined), null);
	assert.equal(view.flow(7999), null);
	assert.ok(view.flow(1e8) < view.flow(1e6));
	assert.ok(view.flow(1e10) >= 0.4);
	const lan1 = branches(view)['port:lan1'];
	assert.equal(lan1.children.find((c) => c.id === 'F').rate, 5e6);
	// No port counter yet: the port carries what its devices do.
	assert.equal(lan1.rate, 5e6);
	// A past time has no live rates.
	view.pastSnap = { ...view.snap, rates: new Map() };
	assert.equal(branches(view)['port:lan1'].children.find((c) => c.id === 'F').rate, undefined);
});

const GARAGE = 'AA:00:00:00:00:02', GARAGE2 = 'AA:00:00:00:00:04', ROUTER = 'AA:00:00:00:00:01';
const garage = (extra) => ({ id: 'g1', mac: GARAGE, name: 'Garage', address: '10.1.1.2', online: true, clients: [],
	uplink: { device: 'wan', kind: 'ethernet', peer: ROUTER, confirmed: true }, ...extra });
const apIds = (node) => ids(node).filter((id) => id.startsWith('ap:'));

test('a port MAC places the AP without duplicating it as a client', async () => {
	const view = await topology(() => ({ aps: [ garage({ ports: [ { mac: GARAGE2.toLowerCase() } ] }) ] }),
		undefined, [ { mac: GARAGE2, port: 'lan1', online: true } ]);
	const lan = branches(view)['port:lan1'];
	assert.deepEqual(apIds(lan), [ 'ap:g1' ]);
	assert.ok(!ids(lan).includes(GARAGE2));
});

test('an AP reporting another AP as its uplink peer hangs under it', async () => {
	const view = await topology(() => ({ aps: [ garage(), { id: 'g2', mac: GARAGE2, name: 'Garage-2', online: true, clients: [ { mac: 'S' } ],
		uplink: { device: 'wan', kind: 'ethernet', peer: GARAGE.toLowerCase(), confirmed: true } } ] }), undefined,
		[ { mac: GARAGE, port: 'lan1', online: true } ]);
	const tree = branches(view);
	assert.equal(tree['ap:g2'], undefined);
	const g = tree['port:lan1'].children.find((c) => c.id === 'ap:g1');
	assert.deepEqual(apIds(g), [ 'ap:g2' ]);
	const g2 = g.children.find((c) => c.id === 'ap:g2');
	assert.equal(g2.logical, false);
	assert.equal(g2.link, 'Bridge path');
	assert.deepEqual(ids(g2), [ 'S' ]);
});

test('an AP heard by exactly one other AP as a station or mesh peer hangs under it', async () => {
	const moduleSource = require('node:fs').readFileSync(require.resolve('../overlay/www/luci-static/resources/cortex/accesspoints.js'), 'utf8');
	const { merge } = new Function('baseclass', 'rpc', moduleSource)({ extend: x => x }, { declare() {} });
	for (const extra of [ { clients: [ { mac: GARAGE2 } ] }, { hardware: { mesh: [ { device: 'mesh0', peer: GARAGE2, signal: -60 } ] } } ]) {
		const merged = merge({ aps: [ garage(extra), { id: 'g2', mac: GARAGE2, name: 'Garage-2', online: true, clients: [], hardware: { mesh: [ { peer: GARAGE } ] } } ] });
		assert.equal(merged.aps[0].clients.length, 0);
		const view = await topology(() => merged);
		const g = branches(view)['ap:g1'];
		assert.deepEqual(ids(g), [ 'ap:g2' ]);
		assert.equal(g.children[0].link, 'Mesh');
	}
	// Heard by two APs: not proof of either.
	const view = await topology(() => merge({ aps: [ garage({ clients: [ { mac: GARAGE2 } ] }),
		{ id: 'g3', mac: 'AA:00:00:00:00:06', online: true, clients: [ { mac: GARAGE2 } ] },
		{ id: 'g2', mac: GARAGE2, name: 'Garage-2', online: true, clients: [] } ] }));
	assert.equal(branches(view)['ap:g2'].link, 'Controller (logical)');
});

test('a silent AP learned on the port of exactly one other AP hangs under it as Not reporting', async () => {
	const g2 = { id: 'g2', mac: GARAGE2, name: 'Garage-2', address: '10.1.1.4', online: false, error: 'ssh', clients: [] };
	const view = await topology(() => ({ aps: [ garage(), g2 ] }), undefined, [
		{ mac: GARAGE, port: 'lan1', online: true }, { mac: GARAGE2, port: 'lan1', online: true, seen: true } ]);
	let tree = branches(view);
	assert.equal(tree['ap:g2'], undefined);
	const g = tree['port:lan1'].children.find((c) => c.id === 'ap:g1');
	const node = g.children.find((c) => c.id === 'ap:g2');
	assert.equal(node.sub, 'Not reporting');
	assert.equal(node.off, true);
	assert.equal(node.link, 'Bridge path');

	// Not answering on the LAN either: plain Offline.
	view.snap.local.get(GARAGE2).seen = false;
	tree = branches(view);
	assert.equal(tree['port:lan1'].children.find((c) => c.id === 'ap:g1').children[0].sub, 'Offline');
});

test('chaining keeps current placement when no rule applies or the rules loop', async () => {
	// Neither AP reports an uplink and both share lan1: they would point at each other.
	const view = await topology(() => ({ aps: [ garage({ uplink: undefined }),
		{ id: 'g2', mac: GARAGE2, name: 'Garage-2', online: true, clients: [] } ] }), undefined,
		[ { mac: GARAGE, port: 'lan1', online: true }, { mac: GARAGE2, port: 'lan1', online: true } ]);
	assert.deepEqual(apIds(branches(view)['port:lan1']), [ 'ap:g1', 'ap:g2' ]);
	// Uplink peers naming each other.
	const loop = await topology(() => ({ aps: [ garage({ uplink: { kind: 'ethernet', peer: GARAGE2, confirmed: true } }),
		{ id: 'g2', mac: GARAGE2, online: true, clients: [], uplink: { kind: 'ethernet', peer: GARAGE, confirmed: true } } ] }));
	assert.deepEqual(Object.keys(branches(loop)).filter((k) => k.startsWith('ap:')), [ 'ap:g1', 'ap:g2' ]);
	// An AP on a port by itself stays on the port.
	const alone = await topology(() => ({ aps: [ garage() ] }), undefined, [ { mac: GARAGE, port: 'lan1', online: true } ]);
	assert.deepEqual(apIds(branches(alone)['port:lan1']), [ 'ap:g1' ]);
});

test('multi-hop 802.11s mesh chains via mesh_macs, shows mesh signal, and hides mesh radio duplicates', async () => {
	const ROOT_MESH = 'AA:00:00:00:00:12', HOP1_LAN = 'AA:00:00:00:00:03', HOP1_MESH = 'AA:00:00:00:00:13', HOP2_LAN = 'AA:00:00:00:00:04', HOP2_MESH = 'AA:00:00:00:00:14';
	const view = await topology(() => ({ aps: [
		garage({ mesh_macs: [ ROOT_MESH ] }),
		{ id: 'h1', mac: HOP1_LAN, mesh_macs: [ HOP1_MESH ], name: 'Hop-1', online: true, clients: [],
			hardware: { mesh: [ { device: 'mesh0', peer: ROOT_MESH, signal: -62 } ] },
			uplink: { device: 'mesh0', kind: 'mesh', peer: ROOT_MESH, confirmed: true } },
		{ id: 'h2', mac: HOP2_LAN, mesh_macs: [ HOP2_MESH ], name: 'Hop-2', online: true, clients: [ { mac: 'S' } ],
			hardware: { mesh: [ { device: 'mesh0', peer: HOP1_MESH, signal: -54 } ] },
			uplink: { device: 'mesh0', kind: 'mesh', peer: HOP1_MESH, confirmed: true } }
	] }), undefined, [
		{ mac: GARAGE, port: 'lan1', online: true },
		{ mac: HOP1_LAN, port: 'lan1', online: true },
		{ mac: HOP2_LAN, port: 'lan1', online: true },
		{ mac: HOP1_MESH, port: 'lan1', online: true }
	]);
	const tree = branches(view);
	assert.deepEqual(apIds(tree['port:lan1']), [ 'ap:g1' ]);
	assert.equal(tree['port:lan1'].children.some((c) => c.id === HOP1_MESH), false);
	const root = tree['port:lan1'].children.find((c) => c.id === 'ap:g1');
	assert.deepEqual(apIds(root), [ 'ap:h1' ]);
	const h1 = root.children[0];
	assert.equal(h1.mesh, true);
	assert.equal(h1.logical, false);
	assert.equal(h1.link, 'Mesh · -62 dBm');
	assert.deepEqual(apIds(h1), [ 'ap:h2' ]);
	const h2 = h1.children[0];
	assert.equal(h2.mesh, true);
	assert.equal(h2.link, 'Mesh · -54 dBm');
	assert.deepEqual(ids(h2), [ 'S' ]);
	view.opts.signal = false;
	assert.equal(branches(view)['port:lan1'].children.find((c) => c.id === 'ap:g1').children[0].link, 'Mesh');
});

test('batman-adv next hops chain through APs and end at a wired gateway AP or the controller', async () => {
	const GATE = '02:00:00:00:00:D0', GATE_MESH = '02:00:00:00:00:D1';
	const HOP1 = '02:00:00:00:00:E0', HOP1_MESH = '02:00:00:00:00:E1', HOP2 = '02:00:00:00:00:F0', CONTROLLER = '02:00:00:00:00:C1';
	const snapshot = (first) => () => ({ aps: [
		{ id: 'gate', mac: GATE, mesh_macs: [ GATE_MESH ], name: 'Gateway AP', online: true, clients: [],
			uplink: { device: 'eth0', kind: 'ethernet', peer: '02:00:00:00:00:01', confirmed: true } },
		{ id: 'h1', mac: HOP1, mesh_macs: [ HOP1_MESH ], name: 'Hop-1', online: true, clients: [], uplink: { confirmed: true, ...first } },
		{ id: 'h2', mac: HOP2, name: 'Hop-2', online: true, clients: [],
			hardware: { mesh: [ { device: 'phy2-mesh0', peer: HOP1_MESH, signal: -54 } ] },
			uplink: { device: 'phy2-mesh0', kind: 'mesh', peer: HOP1_MESH, confirmed: true } }
	] });
	const port = [ { mac: GATE, port: 'lan1', online: true } ];

	let tree = branches(await topology(snapshot({ device: 'phy2-mesh0', kind: 'mesh', peer: GATE_MESH }), undefined, port));
	const gate = tree['port:lan1'].children.find((n) => n.id === 'ap:gate');
	assert.deepEqual(ids(gate), [ 'ap:h1' ]);
	assert.equal(gate.children[0].mesh, true);
	assert.deepEqual(ids(gate.children[0]), [ 'ap:h2' ]);
	assert.equal(gate.children[0].children[0].link, 'Mesh · -54 dBm');

	// A wired batman-adv hop is a bridge path, not a wireless mesh link.
	tree = branches(await topology(snapshot({ device: 'eth0', kind: 'ethernet', peer: GATE_MESH }), undefined, port));
	const wired = tree['port:lan1'].children.find((n) => n.id === 'ap:gate').children[0];
	assert.equal(wired.mesh, false);
	assert.equal(wired.link, 'Bridge path');

	const view = await topology(snapshot({ device: 'phy2-mesh0', kind: 'mesh', peer: CONTROLLER }), undefined, port);
	assert.deepEqual(ids(branches(view)['ap:h1']), [ 'ap:h2' ]);
	view.snap.wifaces = [ { mode: 'mesh', up: true, ifname: 'phy2-mesh0', radio: view.snap.radios[0] } ];
	view.snap.devices = { 'phy2-mesh0': { mac: CONTROLLER } };
	const direct = branches(view)['radio:local'].children.find((n) => n.id === 'ap:h1');
	assert.equal(direct.link, 'Mesh · phy2-mesh0');
	assert.deepEqual(ids(direct), [ 'ap:h2' ]);
});


test('topology shows every branch and has no fold controls or saved fold state', async () => {
	assert.doesNotMatch(source, /u-junc|cortex\.topo\.folded|fold or expand|Blue dot/i);
	assert.doesNotMatch(appCss, /\.u-junc/);
	const view = await topology();
	const root = view.tree();
	view.layout(root, 0, 0);
	let branched = 0;
	const walk = (n) => {
		assert.deepEqual((n.shown || []).map((k) => k.id), (n.children || []).map((k) => k.id));
		if ((n.children || []).length > 1) branched++;
		(n.children || []).forEach(walk);
	};
	walk(root);
	assert.ok(branched > 0, 'the tree has branches and all of them stay shown');
});
