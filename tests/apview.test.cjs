const test = require('node:test');
const assert = require('node:assert/strict');
const source = require('node:fs').readFileSync(require.resolve('../overlay/www/luci-static/resources/view/cortex/set/accesspoints.js'), 'utf8');
const mac = '02:11:22:33:44:55';
const device = { mac, name: 'Office', address: '192.168.1.2' };

function setup(overrides = {}) {
	const calls = [];
	const snapshot = { inventory: true, ready: true, aps: [], candidates: [device], ...overrides };
	const rpc = { snapshot: async () => snapshot };
	for (const [method, result] of Object.entries({ prepare: { mac, command: 'setup' }, confirm: { ok: true }, revoke: { remove: 'cleanup' }, remove: { ok: true } }))
		rpc[method] = async (...args) => { calls.push([method, ...args]); return result; };
	const E = (tag, attrs = {}, children = []) => ({ tag, value: '', checked: false, focus() {}, ...attrs, style: {}, children });
	const links = items => (items || []).filter(Boolean).map(([name, click]) => E('button', {click}, [name]));
	const set = { links, box: (name, icon, body, actions) => [body, links(actions)], status: (_, text) => text,
		table: (cols, rows) => rows.map(row => cols.map(([, render]) => render(row))) };
	let modal;
	const ui = { showModal: (_, body) => { modal = body; }, hideModal: () => { modal = null; } };
	const view = Function('view','ui','dom','set','accesspoints','E','_','L', source)(
		{extend: v => v}, ui, {content: (node, children) => { node.children = children; }}, set, rpc, E, s => s, {url: s => s});
	const page = view.render([null, snapshot]);
	const walk = n => Array.isArray(n) ? n.flatMap(walk) : [n, ...(n?.children ? walk(n.children) : [])];
	const nodes = tag => walk(modal || page).filter(n => n?.tag === tag);
	const click = label => nodes('button').find(n => n.children[0] === label || n.children.at(-1)?.children?.[0] === label).click();
	return { calls, click, nodes, rpc, text: () => JSON.stringify(modal || page) };
}

test('connected devices are searchable and pairing needs no key paste', async () => {
	const { calls, click, nodes, text } = setup();
	assert.doesNotMatch(text(), /Office/);
	click('Connected devices');
	const search = nodes('input')[0];
	search.value = 'absent';
	search.input();
	assert.match(text(), /No matching devices/);
	search.value = 'OFF';
	search.input();
	click('Select');
	const [host, port] = nodes('input');
	for (const address of ['8.8.8.8', '172.32.0.1', '192.168.0.256']) {
		host.value = address;
		await click('Continue');
	}
	host.value = device.address;
	port.value = '65536';
	await click('Continue');
	assert.deepEqual(calls, []);
	port.value = '2222';
	nodes('input').find(n => n.type === 'checkbox').checked = true;
	await click('Continue');
	assert.deepEqual(calls[0], ['prepare', mac, 'Office', device.address, 2222, false, true, false]);
	assert.match(text(), /channel proposal control/);
	assert.equal(nodes('input')[0].value, 'ssh -p 2222 root@192.168.1.2');
	assert.deepEqual(nodes('textarea').map(n => n.value), ['setup']);
	await click('Verify and add');
	assert.deepEqual(calls[1], ['confirm', mac]);
});

test('manual add needs only an IP, allows retry on failure and uses the resolved MAC', async () => {
	const { calls, click, nodes, rpc, text } = setup({ candidates: [] });
	click('Add by IP');
	nodes('input')[0].value = device.address;
	const prepare = rpc.prepare;
	rpc.prepare = async () => ({ error: 'mac' });
	await click('Continue');
	assert.equal(nodes('details')[0].open, true);
	rpc.prepare = prepare;
	await click('Continue');
	assert.deepEqual(calls[0], ['prepare', '', device.address, device.address, 22, false, false, false]);
	const confirm = rpc.confirm;
	rpc.confirm = async () => ({ error: 'verify' });
	await click('Verify and add');
	assert.match(text(), /Could not verify/);
	rpc.confirm = confirm;
	await click('Verify and add');
	assert.deepEqual(calls[1], ['confirm', mac]);
});

test('manage keeps reporting updates separate from pairing', async () => {
	const { click, rpc, text, nodes } = setup({ aps: [{ ...device, source: 'native', online: true }] });
	rpc.prepare = async (...args) => ({ command: args[4] ? 'allow firmware' : 'report only', paired: true });
	click('Manage');
	await click('Get command');
	assert.match(text(), /report only/);
	assert.doesNotMatch(text(), /Verify and add/);
	click('Close');
	click('Manage');
	nodes('input')[2].checked = true;
	await click('Get command');
	assert.match(text(), /allow firmware/);
	assert.match(text(), /opkg install owut/);
});

test('device management is an explicit opt-in and keeps other permissions', async () => {
	const { click, rpc, text, nodes } = setup({ aps: [{ ...device, source: 'native', online: true, upgrade: 'ready', chanai: true }] });
	rpc.prepare = async (...args) => { assert.deepEqual(args.slice(4), [true, true, true]); return { command: 'manage command', paired: true }; };
	click('Manage');
	assert.deepEqual(nodes('input').map(n => n.checked), [false, true, true]);
	nodes('input')[0].checked = true;
	await click('Get command');
	assert.match(text(), /manage command/);
	assert.match(text(), /Device management · Channel AI · OpenWrt updates/);
	click('Close');
	rpc.prepare = async (...args) => { assert.deepEqual(args.slice(4), [false, false, false]); return { command: 'report only', paired: true }; };
	click('Manage');
	for (const box of nodes('input')) box.checked = false;
	await click('Get command');
	assert.match(text(), /report only/);
});

test('pending entries resume with fixed MAC and require explicit removal after revoke instructions', async () => {
	const { calls, click, nodes } = setup({ aps: [{ ...device, source: 'native', pending: true }] });
	click('Resume');
	assert.equal(nodes('input').find(n => n.value === mac).readOnly, true);
	click('Cancel');
	await click('Remove');
	assert.equal(nodes('textarea')[0].value, 'cleanup');
	assert.deepEqual(calls, [['revoke', mac]]);
	await click('Remove access point');
	assert.deepEqual(calls[1], ['remove', mac]);
});

test('missing dependencies disable adoption but allow forgetting labels', async () => {
	const { calls, click, text } = setup({ ready: false, aps: [{ mac, name: 'Office', source: 'inventory' }] });
	assert.match(text(), /apk add openssh-client openssh-keygen/);
	assert.match(text(), /opkg install openssh-client openssh-keygen/);
	assert.doesNotMatch(text(), /Add by IP|Connected devices/);
	await click('Forget label');
	await click('Forget label');
	assert.deepEqual(calls, [['remove', mac]]);
});
