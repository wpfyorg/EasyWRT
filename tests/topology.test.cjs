const test = require('node:test');
const assert = require('node:assert/strict');
const source = require('node:fs').readFileSync(require('node:path').join(__dirname,
	'../overlay/www/luci-static/resources/view/cortex/topology.js'), 'utf8');

async function topology(snapshot) {
	const radio = { name: 'local' };
	const clients = [
		{ mac: 'A', port: 'lan1', online: true },
		{ mac: 'B', port: 'lan1', ip: '192.168.1.2', online: false },
		{ mac: 'C', wireless: { iface: { radio } }, online: true }
	];
	const data = {
		load: () => ({ clients, ports: [ { device: 'lan1', up: true, clients } ], radios: [ radio ] }),
		isp: () => null, useStyles() {}, devImage() {}, ispLogo() {}
	};
	const view = new Function('view', 'data', 'accesspoints', 'vui', 'L', '_', source)(
		{ extend: v => v }, data, { snapshot }, { fromSnap() {} }, { url: x => x }, x => x);
	view.snap = await view.load();
	view.opts = { clients: true, ip: true, signal: true, ssid: true, channel: true };
	return view;
}

const branches = view => Object.fromEntries(view.tree().children[0].children.map(n => [ n.id, n ]));
const ids = node => node.children.map(c => c.id);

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
