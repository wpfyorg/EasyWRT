const test = require('node:test');
const assert = require('node:assert/strict');
const source = require('node:fs').readFileSync(require('node:path').join(__dirname,
	'../overlay/www/luci-static/resources/view/cortex/topology.js'), 'utf8');

async function topology(snapshot, rpc, more = []) {
	const radio = { name: 'local', band: '5 GHz' };
	const clients = [
		{ mac: 'A', port: 'lan1', online: true },
		{ mac: 'B', port: 'lan1', ip: '192.168.1.2', online: false },
		{ mac: 'C', wireless: { iface: { radio } }, online: true },
		...more
	];
	const data = {
		load: () => ({ clients, ports: [ { device: 'lan1', up: true, clients } ], radios: [ radio ] }),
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
	for (const extra of [ { clients: [ { mac: GARAGE2 } ] }, { hardware: { mesh: [ { device: 'mesh0', peer: GARAGE2, signal: -60 } ] } } ]) {
		const view = await topology(() => ({ aps: [ garage(extra), { id: 'g2', mac: GARAGE2, name: 'Garage-2', online: true, clients: [], hardware: { mesh: [ { peer: GARAGE } ] } } ] }));
		const g = branches(view)['ap:g1'];
		assert.deepEqual(ids(g), [ 'ap:g2' ]);
		assert.equal(g.children[0].link, 'Mesh');
	}
	// Heard by two APs: not proof of either.
	const view = await topology(() => ({ aps: [ garage({ clients: [ { mac: GARAGE2 } ] }),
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
