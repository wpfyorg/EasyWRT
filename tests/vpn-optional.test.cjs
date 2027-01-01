// NODE_PATH=.work/tests/node_modules node --test tests/vpn-optional.test.cjs
// The VPN add-on and its WireGuard packages are optional: core must not need them.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const overlay = path.join(__dirname, '../overlay');
const read = (file) => fs.readFileSync(path.join(overlay, file), 'utf8');
const owned = [
	'usr/share/luci/menu.d/easywrt-vpn.json',
	'usr/share/rpcd/acl.d/easywrt-vpn.json',
	'www/luci-static/resources/cortex/wg.js',
	'www/luci-static/resources/view/cortex/set/vpn.js'
];

function files(dir) {
	return fs.readdirSync(path.join(overlay, dir), { withFileTypes: true })
		.flatMap((f) => f.isDirectory() ? files(`${dir}/${f.name}`) : [ `${dir}/${f.name}` ]);
}

test('only the add-on loads its WireGuard helper or calls luci.wireguard', () => {
	const users = files('www/luci-static/resources').filter((f) => f.endsWith('.js') && /cortex\.wg\b|luci\.wireguard/.test(read(f)));
	assert.deepEqual(users.sort(), owned.filter((f) => f.endsWith('.js')).sort());
	const grants = files('usr/share/rpcd/acl.d').filter((f) => read(f).includes('luci.wireguard'));
	assert.deepEqual(grants, [ owned[1] ]);
});

test('the route belongs to the add-on and needs its permission', () => {
	const routes = files('usr/share/luci/menu.d').filter((f) => read(f).includes('admin/settings/vpn'));
	assert.deepEqual(routes, [ owned[0] ]);
	const route = JSON.parse(read(owned[0]))['admin/settings/vpn'];
	assert.equal(route.action.path, 'cortex/set/vpn');
	assert.deepEqual(route.depends.acl, [ 'easywrt-vpn' ]);
});

test('without WireGuard packages the page names them and offers no way to create a server', async () => {
	const { JSDOM } = require('jsdom');
	const { document } = new JSDOM('').window;
	String.prototype.format ||= function (...a) { return this.replace(/%[sd]/g, () => a.shift()); };
	const E = (tag, attrs, kids) => {
		const el = document.createElement(tag);
		for (const [ k, v ] of Object.entries(attrs || {})) if (typeof v !== 'function' && v != null) el.setAttribute(k, v);
		el.append(...[ kids ].flat(Infinity).filter((k) => k != null));
		return el;
	};
	const run = async (missing) => {
		const links = [];
		let instanceCalls = 0;
		const set = { useStyles: async () => {}, ifaces: async () => [], wans: () => [], info: (n) => E('p', {}, n), table: () => '',
			box: (title, icon, body, l) => { links.push(...l.filter(Boolean)); return E('div', {}, [ title, body ]); } };
		const env = { view: { extend: (o) => o }, dom: { content: (el, kids) => el.append(...kids) }, uci: { load: async () => {} }, ui: {}, set,
			data: { isPrivate4: () => false }, cui: {}, wg: { missing: async () => missing, instances: async () => { instanceCalls++; return {}; }, servers: () => [], peers: () => [] },
			L: { url: (p) => `/${p}`, toArray: (v) => v || [] }, E, _: (s) => s };
		const page = Function(...Object.keys(env), read(owned[3]))(...Object.values(env));
		return { links, instanceCalls: () => instanceCalls, node: page.render(await page.load()) };
	};

	const without = await run([ 'luci-proto-wireguard', 'wireguard-tools' ]);
	assert.match(without.node.textContent, /VPN needs an extra package to work/);
	assert.match(without.node.textContent, /Packages: luci-proto-wireguard, wireguard-tools/);
	assert.equal(without.node.querySelector('[data-tip]'), null);
	assert.equal(without.instanceCalls(), 0);
	assert.equal(without.links.length, 1);
	assert.deepEqual(without.links[0], [ 'Install WireGuard', '/admin/settings/management' ]);
	assert.equal(without.node.querySelector('a').getAttribute('href'), '/admin/settings/management');

	const ready = await run([]);
	assert.doesNotMatch(ready.node.textContent, /VPN needs/);
	assert.equal(ready.links.length, 1);
	assert.equal(ready.links[0][0], 'Create New');
	assert.equal(ready.instanceCalls(), 1);
});
