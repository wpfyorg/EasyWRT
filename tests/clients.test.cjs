const test = require('node:test');
const assert = require('node:assert/strict');
const read = path => require('node:fs').readFileSync(require('node:path').join(__dirname,
	'../overlay/www/luci-static/resources', path), 'utf8');
const source = read('view/cortex/clients.js');
const cap = read('cortex/ui.js').match(/\tcap\(items,[\s\S]*?\n\t\},/)[0];

async function clients(snapshot) {
	const native = [
		{ mac: 'A', display: 'Alias', ident: { override: 'phone' }, port: 'lan1', tech: '1 Gbps' },
		{ mac: 'B', wireless: { iface: { ssid: 'Home' } }, online: true },
		{ mac: 'C', online: true, port: 'lan2', via: 'LAN 2' }
	];
	const data = { CLASS_GROUP: {}, useStyles() {}, poll() {}, icon() {}, experience: () => 'Good',
		load: () => ({ clients: native }) };
	const E = (tag, attrs, children) => ({ tag, attrs, children });
	const dom = { content(node, children) { node.children = children; } };
	const cui = {
		...new Function('E', 'dom', 'data', `return ({${cap}})`)(E, dom, data),
		Table: class { update(rows) { this.rows = rows; } }, Panel: class {},
		group: (id, title, children) => ({ id, children }), check: (name, count, checked, click) => ({ name, count, checked, click }),
		search: () => ({ querySelector: () => ({}) }), links: items => items, side: items => items, ticks() {}, toggle: (label, checked, click) => ({ label, checked, click })
	};
	const view = new Function('view', 'data', 'accesspoints', 'rpc', 'cui', 'dom', 'E', '_', 'window', source)(
		{ extend: x => x }, data, { snapshot }, { declare() {} }, cui, dom, E, x => x, { addEventListener() {}, setTimeout() {} });
	const [buttons, , box, links] = view.render(await view.load()).children[0];
	const option = (id, name) => box.children.find(g => g.id == `clients.${id}`).children.find(c => c.name == name);
	return { view, native, buttons, option, clear: links[0][1] };
}

test('Visibility filters live AP associations; Main preserves active filters and selection', async () => {
	const { view, native, buttons, option, clear } = await clients(() => ({ aps: [
		{ online: true, name: 'Hall', clients: [ { mac: 'A', ssid: 'Guest' }, { mac: 'B' }, { mac: 'D' } ] },
		{ online: false, name: 'Old', clients: [ { mac: 'E' } ] }
	] }));
	const ids = () => view.table.rows.map(c => c.mac);
	const selected = () => buttons.children.filter(b => b.attrs['aria-pressed'] === 'true').map(b => b.attrs['aria-label']);
	assert.deepEqual(selected(), ['Main']);
	assert.deepEqual(ids(), ['A', 'B', 'C', 'D']);
	assert.equal(view.snap.clients[0].ident.override, 'phone');
	assert.equal(view.snap.clients[0].port, null);
	assert.equal(native[0].port, 'lan1');
	assert.equal(view.snap.clients[1], native[1]);
	option('conn', 'WiFi').click(true);
	assert.deepEqual(ids(), ['A', 'B', 'D']);
	buttons.children[1].attrs.click();
	assert.deepEqual(selected(), ['Visibility']);
	assert.equal(option('conn', 'WiFi').checked, true);
	option('ap', 'Hall').click(true);
	assert.deepEqual(ids(), ['A', 'D']);
	option('ssid', 'Guest').click(true);
	assert.deepEqual(ids(), ['A']);
	buttons.children[0].attrs.click();
	assert.deepEqual(selected(), ['Main']);
	assert.equal(option('ap', 'Hall').checked, true);
	clear();
	assert.deepEqual(ids(), ['A', 'B', 'C', 'D']);
	assert.equal(option('conn', 'WiFi').checked, false);
});

test('failed remote inventory does not affect native clients', async () => {
	const { view, native } = await clients(async () => { throw Error('offline'); });
	assert.deepEqual(view.table.rows, native);
});
