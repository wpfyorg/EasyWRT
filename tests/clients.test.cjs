const test = require('node:test');
const assert = require('node:assert/strict');
const read = path => require('node:fs').readFileSync(require('node:path').join(__dirname,
	'../overlay/www/luci-static/resources', path), 'utf8');
const source = read('view/cortex/clients.js');
const cap = read('cortex/ui.js').match(/\tcap\(items,[\s\S]*?\n\t\},/)[0];

test('changing the page size before the first Flows update uses an empty row set', () => {
	const init = read('cortex/ui.js').split('const Table = baseclass.extend({')[1].split('\n\tvisible(c)')[0];
	const table = Function('E', 'store', '_', `return ({${init}})`)((tag, attrs) => attrs, () => null, s => s);
	table.__init__([], {id:'flows'});
	let rows;
	table.update = value => { rows = value.slice(); };
	table.size.change({target:{value:'50'}});
	assert.deepEqual(rows, []);
	assert.equal(table.pageSize, 50);
});

async function clients(snapshot, opts = {}) {
	const native = [
		{ mac: 'A', display: 'Alias', ident: { override: 'phone' }, port: 'lan1', tech: '1 Gbps' },
		{ mac: 'B', wireless: { iface: { ssid: 'Home' } }, online: true },
		{ mac: 'C', online: true, port: 'lan2', via: 'LAN 2' }
	];
	const data = { CLASS_GROUP: {}, useStyles() {}, poll() {}, icon() {}, experience: () => 'Good',
		fmtBytes: n => `${n} B`, load: () => opts.snap || ({ clients: native }) };
	const E = (tag, attrs, children) => ({ tag, attrs, children });
	const dom = { content(node, children) { node.children = children; } };
	const cui = {
		...new Function('E', 'dom', 'data', `return ({${cap}})`)(E, dom, data),
		Table: class { update(rows) { this.rows = rows; } }, Panel: class {},
		group: (id, title, children) => ({ id, children }), check: (name, count, checked, click) => ({ name, count, checked, click }),
		search: () => ({ querySelector: () => ({}) }), links: items => items, side: items => items, ticks() {}, toggle: (label, checked, click) => ({ label, checked, click })
	};
	const view = new Function('view', 'data', 'accesspoints', 'rpc', 'cui', 'dom', 'E', '_', 'window', 'nlbw', source)(
		{ extend: x => x }, data, { snapshot }, { declare() {} }, cui, dom, E, x => x, { addEventListener() {}, setTimeout() {} }, opts.nlbw);
	const [buttons, , box, links] = view.render(await view.load()).children[0];
	const option = (id, name) => box.children.find(g => g.id == `clients.${id}`).children.find(c => c.name == name);
	return { view, native, buttons, option, clear: links[0][1] };
}

test('Visibility filters live AP associations; Filters preserves active filters and selection', async () => {
	const { view, native, buttons, option, clear } = await clients(() => ({ aps: [
		{ online: true, name: 'Hall', clients: [ { mac: 'A', ssid: 'Guest' }, { mac: 'B' }, { mac: 'D' } ] },
		{ online: false, name: 'Old', clients: [ { mac: 'E' } ] }
	] }));
	const ids = () => view.table.rows.map(c => c.mac);
	const selected = () => buttons.children.filter(b => b.attrs['aria-pressed'] === 'true').map(b => b.attrs['aria-label']);
	assert.equal(buttons.children.length, 2);
	assert.deepEqual(selected(), ['Filters']);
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
	assert.deepEqual(selected(), ['Filters']);
	assert.equal(option('ap', 'Hall').checked, true);
	clear();
	assert.deepEqual(ids(), ['A', 'B', 'C', 'D']);
	assert.equal(option('conn', 'WiFi').checked, false);
});

test('failed remote inventory does not affect native clients', async () => {
	const { view, native } = await clients(async () => { throw Error('offline'); });
	assert.deepEqual(view.table.rows, native);
});

test('Data Usage column keeps valid zeroes and distinguishes missing, denied, unavailable and stopped states', async () => {
	const row = extra => Object.assign({ mac: 'A', display: 'Alias', online: true }, extra);
	const base = { ok: true, missing: {} };
	let ctx = await clients(() => ({ aps: [] }), { snap: { clients: [row({ rx_bytes: 0, tx_bytes: 0 })] }, nlbw: { dependencies: async () => base } });
	assert.equal(ctx.view.usageCell(row({ rx_bytes: 0, tx_bytes: 0 })), '0 B');

	ctx = await clients(() => ({ aps: [] }), { snap: { clients: [row()], nlbwState: { state: 'unavailable' } },
		nlbw: { dependencies: async () => ({ ok: true, missing: { activity: ['nlbwmon', 'luci-app-nlbwmon'] } }) } });
	let cell = ctx.view.usageCell(row());
	assert.equal(cell.children[0], '-');
	assert.match(cell.attrs['data-tip'], /not installed/i);
	assert.match(cell.attrs['data-tip'], /Management/);

	ctx = await clients(() => ({ aps: [] }), { snap: { clients: [row()], nlbwState: { state: 'denied' } }, nlbw: { dependencies: async () => base } });
	cell = ctx.view.usageCell(row());
	assert.match(cell.attrs['data-tip'], /not available for this account/i);
	assert.doesNotMatch(cell.attrs['data-tip'], /not installed/i);

	ctx = await clients(() => ({ aps: [] }), { snap: { clients: [row()], nlbwState: { state: 'absent' } }, nlbw: { dependencies: async () => base } });
	assert.match(ctx.view.usageCell(row()).attrs['data-tip'], /not installed/i);

	ctx = await clients(() => ({ aps: [] }), { snap: { clients: [row()], nlbwState: { state: 'unavailable' } }, nlbw: { dependencies: async () => base } });
	assert.match(ctx.view.usageCell(row()).attrs['data-tip'], /unavailable/i);

	ctx = await clients(() => ({ aps: [] }), { snap: { clients: [row()], nlbwState: { state: 'ok' } }, nlbw: { dependencies: async () => base } });
	assert.match(ctx.view.usageCell(row()).attrs['data-tip'], /No traffic recorded/i);
});
