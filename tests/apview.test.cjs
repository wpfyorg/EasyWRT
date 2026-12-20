const test = require('node:test');
const assert = require('node:assert/strict');
const source = require('node:fs').readFileSync(require.resolve('../overlay/www/luci-static/resources/view/cortex/set/accesspoints.js'), 'utf8');
const mac = '02:11:22:33:44:55';
const device = { mac, name: 'Office', address: '192.168.1.2' };

function setup(overrides = {}) {
	const calls = [];
	const snapshot = { inventory: true, ready: true, aps: [], candidates: [device], ...overrides };
	const rpc = { snapshot: async () => snapshot };
	for (const [method, result] of Object.entries({ prepare: { command: 'setup' }, confirm: { ok: true }, revoke: { remove: 'cleanup' }, remove: { ok: true } }))
		rpc[method] = async (...args) => { calls.push([method, ...args]); return result; };
	const E = (tag, attrs = {}, children = []) => ({ tag, ...attrs, style: {}, children });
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
	const click = label => nodes('button').find(n => n.children[0] === label).click();
	return { calls, click, nodes, rpc, text: () => JSON.stringify(modal || page) };
}

test('candidate adoption validates address, port and key before sending RPCs', async () => {
	const { calls, click, nodes } = setup();
	click('Adopt');
	const [, , host, port] = nodes('input');
	for (const address of ['8.8.8.8', '172.32.0.1', '192.168.0.256']) {
		host.value = address;
		await click('Prepare command');
	}
	host.value = device.address;
	port.value = '65536';
	await click('Prepare command');
	assert.deepEqual(calls, []);
	port.value = '22';
	await click('Prepare command');
	assert.deepEqual(calls[0], ['prepare', mac, 'Office', device.address, 22]);
	const [script, key] = nodes('textarea');
	assert.equal(script.value, 'setup');
	key.value = 'ssh-rsa AAAA\nssh-ed25519 AAAA';
	await click('Pin key and adopt');
	assert.equal(calls.length, 1);
	key.value = 'ssh-ed25519 AAAA root@ap';
	await click('Pin key and adopt');
	assert.deepEqual(calls[1], ['confirm', mac, 'ssh-ed25519 AAAA']);
});

test('pending entries resume with fixed MAC and require explicit removal after revoke instructions', async () => {
	const { calls, click, nodes } = setup({ aps: [{ ...device, source: 'native', pending: true }] });
	click('Resume');
	assert.equal(nodes('input')[0].readOnly, true);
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
	assert.doesNotMatch(text(), /Adopt access point/);
	await click('Forget label');
	await click('Forget label');
	assert.deepEqual(calls, [['remove', mac]]);
});
