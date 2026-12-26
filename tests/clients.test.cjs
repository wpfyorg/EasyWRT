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
		fmtBytes: n => `${n} B`, signalBars: () => null,
		signalLevel: d => d >= -70 ? { word: 'Good', tone: 'ok' } : { word: 'Fair', tone: 'warn' }, load: () => opts.snap || ({ clients: native }) };
	const E = (tag, attrs, children) => ({ tag, attrs, children });
	const dom = { content(node, children) { node.children = children; } };
	const cui = {
		...new Function('E', 'dom', 'data', `return ({${cap}})`)(E, dom, data),
		Table: class { constructor(cols) { this.cols = cols; } update(rows) { this.rows = rows; } }, Panel: class {},
		group: (id, title, children) => ({ id, children }), check: (name, count, checked, click) => ({ name, count, checked, click }),
		search: () => ({ querySelector: () => ({}) }), links: items => items, side: items => items, ticks() {}, toggle: (label, checked, click) => ({ label, checked, click }),
		store: (k, v) => v === undefined ? opts.store?.[k] : ((opts.store ??= {})[k] = v),
		...opts.cui
	};
	Object.assign(data, opts.data);
	const view = new Function('view', 'data', 'accesspoints', 'rpc', 'cui', 'dom', 'E', '_', 'window', 'nlbw', source)(
		{ extend: x => x }, data, { snapshot }, { declare() {} }, cui, dom, E, x => x, { addEventListener() {}, setTimeout() {} }, opts.nlbw);
	const root = view.render(await view.load());
	const [buttons, box, links] = root.children[0];
	const option = (id, name) => box.children.find(g => g.id == `clients.${id}`).children.find(c => c.name == name);
	return { view, native, buttons, option, clear: links[0][1], quick: root.children[1].children[0] };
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

test('quick filters count the listed clients and narrow the table', async () => {
	const snap = { board: { hostname: 'Gate' }, clients: [
		{ mac: 'A', display: 'Laptop', online: true, wireless: { iface: { ssid: 'Home', radio: { bandId: '5g', band: '5 GHz' } } }, signal: -58 },
		{ mac: 'B', display: 'Phone', online: false, wireless: { iface: { ssid: 'Home', radio: { bandId: '2g', band: '2.4 GHz' } } }, signal: -75 },
		{ mac: 'C', display: 'NAS', online: true, tech: '1 GbE', lease: { expires: false } }
	] };
	const { view, quick } = await clients(() => ({ aps: [] }), { snap });
	const labels = () => quick.children.children.map(b => b.attrs['aria-label']);
	assert.deepEqual(labels(), ['All 3', 'Online 2', '5 GHz 1', '2.4 GHz 1', 'Wired 1']);
	quick.children.children[4].attrs.click();
	assert.deepEqual(view.table.rows.map(c => c.mac), ['C']);
	quick.children.children[1].attrs.click();
	assert.deepEqual(view.table.rows.map(c => c.mac), ['A', 'C']);

	const col = key => view.table.cols.find(c => c.key == key);
	const text = n => n == null ? n : typeof n != 'object' ? String(n) : (n.children || []).map(text).join('');
	assert.equal(text(col('uplink').render(snap.clients[0])), 'GateHome (5 GHz)');
	assert.equal(text(col('uplink').render(snap.clients[2])), 'GateWired 1 GbE');
	assert.equal(text(col('signal').render(snap.clients[2])), 'Wired');
	assert.equal(col('signal').render(snap.clients[0]).attrs.class, 'u-cl-sig u-ok');
	assert.equal(col('signal').render(snap.clients[1]).attrs.class, 'u-cl-sig u-warn');
	assert.equal(text(col('ip').render({ ...snap.clients[2], ipaddrs: ['10.0.0.2'] })), '10.0.0.2Static IP');
	assert.equal(text(col('ip').render({ ...snap.clients[0], ipaddrs: ['10.0.0.3'] })), '10.0.0.3');
});

test('the new default columns join a saved column list once', async () => {
	const store = { 'cortex.cols.clients': ['vendor', 'ip'] };
	await clients(() => ({ aps: [] }), { store });
	assert.deepEqual(store['cortex.cols.clients'], ['vendor', 'ip', 'uplink', 'signal', 'live', 'total']);
	store['cortex.cols.clients'] = ['vendor'];
	await clients(() => ({ aps: [] }), { store });
	assert.deepEqual(store['cortex.cols.clients'], ['vendor']);
});

test('live rates keep the last 40 polled samples per client, from WiFi counters when they advance', async () => {
	const { view } = await clients(() => ({ aps: [] }), { snap: { clients: [ { mac: 'A', up: 0, down: 0 } ] } });
	const now = Date.now;
	let t = 0;
	Date.now = () => t;
	try {
		for (let i = 1; i <= 50; i++) {
			view.snap = { clients: [ { mac: 'A', up: i, down: 2 * i }, { mac: 'B', up: null, down: null } ] };
			view.sample();
		}
		assert.equal(view.rates.A.length, 40);
		assert.deepEqual(view.rates.A[39], [ 50, 100 ]);
		assert.equal(view.rates.B, undefined);

		const wifi = (rx, tx, ifname = 'wlan0') => ({ wireless: { iface: { ifname } }, mac: 'W', up: 7, down: 7, rxbytes: rx, txbytes: tx });
		view.snap = { clients: [ wifi(1000, 5000) ] };
		view.sample();
		t += 10000;
		view.snap = { clients: [ wifi(2250, 30000) ] };
		view.sample();
		t += 10000;
		view.snap = { clients: [ wifi(0, 0) ] };
		view.sample();
		t += 10000;
		view.snap = { clients: [ wifi(50000, 60000, 'wlan1') ] };
		view.sample();
		assert.deepEqual(view.rates.W, [ [ 7, 7 ], [ 1000, 20000 ], [ 7, 7 ], [ 7, 7 ] ]);
	}
	finally { Date.now = now; }
});

test('the Live Rate cell draws mirrored bars and compact rates, and sorts by the newest sample', async () => {
	const svg = [];
	const svgEl = (tag, attrs) => { const n = { tag, attrs, kids: [], appendChild: k => n.kids.push(k) }; if (tag == 'svg') svg.push(n); return n; };
	const { view } = await clients(() => ({ aps: [] }), { snap: { clients: [] }, data: { svgEl }, nlbw: { dependencies: async () => ({ ok: true, missing: {} }) } });
	view.rates = { A: [ [ 0, 0 ], [ 3.7e6, 445e3 ] ] };
	const cell = view.liveCell({ mac: 'A' });
	const text = n => n == null ? '' : typeof n != 'object' ? String(n) : [].concat(n.children || []).flat(Infinity).map(text).join('');
	assert.equal(text(cell.children[1]), '↑3.7M↓445K');
	const [ mid, up, down ] = svg[0].kids;
	assert.equal(svg[0].attrs.viewBox, '0 0 110 26');
	assert.equal(mid.attrs.d, 'M0 13H110');
	assert.equal(up.attrs.d, 'M105.88 13v-1.0M108.63 13v-12.0');
	assert.equal(down.attrs.d, 'M105.88 13v1.0M108.63 13v1.4');
	assert.equal(view.liveCell({ mac: 'B' }), null);
	assert.equal(view.table.cols.find(c => c.key == 'live').value({ mac: 'A' }), 3.7e6 + 445e3);
});

test('the client panel shows a head with live facts, the connection path and folded logs', async () => {
	globalThis.L = { url: p => `/${p}`, resolveDefault: () => new Promise(() => {}) };
	globalThis.fs = { exec_direct() {} };
	const format = String.prototype.format;
	String.prototype.format = function (...a) { let i = 0; return this.replace(/%[sd]/g, () => a[i++]); };
	try {
		const sections = [];
		const cui = {
			client: () => ({ tag: 'pic' }), section: (title, body, o) => { sections.push({ title, o }); return { tag: 'section', title, o, children: body }; },
			kv: rows => rows.filter(r => r[1] != null && r[1] !== '').map(([k, v]) => ({ tag: 'kv', children: [k, v] })),
			cardAction: () => ({ tag: 'action' }), note: t => t
		};
		const wifi = { mac: 'A', display: 'Phone', online: true, vendor: 'Apple', model: 'iPhone 15', ipaddrs: ['10.0.0.5'], signal: -58,
			down: 2e6, up: 1e5, rxrate: 866e6, txrate: 433e6, rx_bytes: 18.5e9, tx_bytes: 792e6, conns: 42318,
			wireless: { sta: {}, iface: { ssid: 'Home', radio: { band: '5 GHz', channel: 149, htmode: 'HE80' } } } };
		const wired = { mac: 'B', display: 'NAS', online: true, via: 'LAN 1', port: 'lan1', tech: '1 GbE', ipaddrs: [] };
		const snap = { board: { hostname: 'Gate' }, identify: false, clients: [wifi, wired] };
		const { view } = await clients(() => ({ aps: [] }), { snap, cui, data: { fmtRate: n => `${n} bps`, fmtBytes: n => `${n} B`, fmtDuration: s => `${s}s`, svgEl() {} } });
		const text = n => n == null ? '' : typeof n != 'object' ? String(n) : [].concat(n.children || []).flat(Infinity).map(text).join('|');
		const facts = n => !n || typeof n != 'object' ? [] : n.tag == 'dt' ? [n.children[0]] : [].concat(n.children || []).flat(Infinity).flatMap(facts);

		const head = view.head(wifi);
		assert.match(text(head), /Phone\|Apple iPhone 15/);
		assert.deepEqual(facts(head), ['Download', 'Upload', 'Signal', 'Link rate']);
		assert.match(text(head), /-58 dBm/);
		assert.match(JSON.stringify(head), /"class":"u-ok"/);
		assert.deepEqual(facts(view.head(wired)), ['Signal', 'Link rate']);
		assert.match(text(view.head(wired)), /NAS\|Unknown device.*Wired.*1 GbE/);

		const steps = n => text(n).split('|').filter(Boolean);
		assert.deepEqual(steps(view.path(wifi)), ['Phone', '10.0.0.5 · A', '5 GHz radio · Ch. 149, 80 MHz', 'Home', 'Gate', 'Internet']);
		assert.deepEqual(steps(view.path(wired)), ['NAS', 'B', 'LAN 1 · 1 GbE', 'Gate', 'Internet']);
		assert.deepEqual(steps(view.path({ ...wifi, ap: 'Hall' })).slice(4), ['Hall', 'Gate', 'Internet']);
		assert.equal(view.path({ ...wired, gateway: true }), '');

		const insights = text({ children: view.insights(wifi) });
		assert.ok(insights.includes((42318).toLocaleString()));
		assert.match(insights, /Since the counters last reset/);
		assert.equal(sections.find(s => s.title == 'Connection Logs').o.open, false);
	}
	finally { delete globalThis.L; delete globalThis.fs; String.prototype.format = format; }
});
