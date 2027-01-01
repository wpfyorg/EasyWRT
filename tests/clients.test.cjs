const test = require('node:test');
const assert = require('node:assert/strict');
const read = path => require('node:fs').readFileSync(require('node:path').join(__dirname,
	'../overlay/www/luci-static/resources', path), 'utf8');
const source = read('view/cortex/clients.js');
const cap = read('cortex/ui.js').match(/\tcap\(items,[\s\S]*?\n\t\},/)[0];
const byteRate = n => { let v = (+n || 0) / 8, i = 0; const u = [ 'B/s', 'KB/s', 'MB/s', 'GB/s' ]; while (v >= 1000 && i < 3) { v /= 1000; i++; } return `${v >= 100 || i == 0 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`; };
const bitRate = n => { let v = +n || 0, i = 0; const u = [ 'bps', 'Kbps', 'Mbps', 'Gbps' ]; while (v >= 1000 && i < 3) { v /= 1000; i++; } return `${v >= 100 || i == 0 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`; };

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
	const polls = [];
	const data = { CLASS_GROUP: {}, useStyles() {}, poll(fn, interval) { polls.push({ fn, interval }); }, liveRates: opts.liveRates || (async () => ({ rates: {} })), icon() {}, experience: () => 'Good',
		apMacAddresses: ap => [ ap?.mac, ...(ap?.mesh_macs || []), ...(ap?.ports || []).map(p => p?.mac) ].filter(Boolean).map(m => String(m).toUpperCase()),
		fmtBytes: n => `${n} B`, fmtRate: byteRate, fmtBitRate: bitRate, svgEl: (tag, attrs) => ({ tag, attrs, children: [], appendChild() {} }), signalBars: () => null,
		signalLevel: d => d >= -70 ? { word: 'Good', tone: 'ok' } : { word: 'Fair', tone: 'warn' }, load: () => opts.snap || ({ clients: native }) };
	const E = (tag, attrs, children) => ({ tag, attrs, children,
		setAttribute(key, value) { attrs[key] = value; },
		classList: { toggle(name, on) { attrs.class = on ? name : ''; } }
	});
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
	const view = new Function('view', 'data', 'accesspoints', 'rpc', 'cui', 'dom', 'E', '_', 'window', 'nlbw', 'uci', 'ui', source)(
		{ extend: x => x }, data, { snapshot }, { declare() {} }, cui, dom, E, x => x, { addEventListener() {}, setTimeout() {} }, opts.nlbw, opts.uci, opts.ui);
	const root = view.render(await view.load());
	const [buttons, box, links] = root.children[0];
	const option = (id, name) => box.children.find(g => g.id == `clients.${id}`).children.find(c => c.name == name);
	return { view, native, buttons, option, clear: links[0][1], quick: root.children[1].children[0], polls };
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
	assert.equal(cell.children[0], 'Not installed');
	assert.match(cell.attrs['data-tip'], /not installed/i);
	assert.match(cell.attrs['data-tip'], /Add-ons/);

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

test('wired rows name APs sharing the router port without claiming direct attachment', async () => {
	const snap = { clients: [
		{ mac: 'A', port: 'lan3', via: 'LAN 3', online: true },
		{ mac: 'B', port: 'lan3', online: true },
		{ mac: 'C', port: 'lan4', online: true },
		{ mac: 'D', port: 'lan3', online: true }
	] };
	const observations = [];
	const { view } = await clients(() => ({ aps: [
		{ mac: 'B', name: 'Office', online: true, clients: [{ mac: 'D', ssid: 'Home', band: '5g' }] },
		{ mac: 'C', name: 'Hall', online: true }
	] }), { snap, data: { clientUplink: (...args) => observations.push(args) } });
	const [wired, phone] = view.snap.clients;
	assert.equal(view.table.cols.find(c => c.key === 'uplink').value(wired), 'Router LAN 3 · Shared with Office');
	assert.equal(wired.ap, undefined);
	assert.equal(phone.sharedWith, undefined);
	assert.deepEqual(observations, [['D', 'Home · 5 GHz', 'lan3', true]]);
});

test('quick filters count the listed clients and narrow the table', async () => {
	const snap = { board: { hostname: 'Gate' }, clients: [
		{ mac: 'A', display: 'Laptop', online: true, wireless: { iface: { ssid: 'Home', radio: { bandId: '5g', band: '5 GHz' } } }, signal: -58 },
		{ mac: 'B', display: 'Phone', online: false, wireless: { iface: { ssid: 'Home', radio: { bandId: '2g', band: '2.4 GHz' } } }, signal: -75 },
		{ mac: 'C', display: 'NAS', online: true, port: 'lan1', via: 'LAN 1', tech: '1 GbE', lease: { expires: false } }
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
	assert.equal(text(col('uplink').render(snap.clients[2])), 'GateLAN 1 · 1 GbE');
	assert.equal(text(col('signal').render(snap.clients[2])), 'Wired');
	assert.equal(text(col('signal').render(snap.clients[0])), '-58 dBm');
	for (const via of ['Home · 5 GHz', 'LAN 1', undefined]) {
		const row = { online: false, via };
		assert.equal(text(col('uplink').render(row)), via || '—');
		assert.equal(text(col('signal').render(row)), '—');
	}
	assert.equal(text(col('signal').render({ port: 'lan1', stalePort: true })), '—');
	assert.equal(col('signal').render(snap.clients[0]).attrs.class, 'u-cl-sig u-ok');
	assert.equal(col('signal').render(snap.clients[1]).attrs.class, 'u-cl-sig u-warn');
	assert.equal(text(col('ip').render({ ...snap.clients[2], ipaddrs: ['10.0.0.2'] })), '10.0.0.2Static IP');
	assert.equal(text(col('ip').render({ ...snap.clients[0], ipaddrs: ['10.0.0.3'] })), '10.0.0.3');
});

test('band counters include access point clients', async () => {
	const { merge } = new Function('baseclass', 'rpc', read('cortex/accesspoints.js'))({ extend: x => x }, { declare() {} });
	const snap = { clients: [
		{ mac: 'A', display: 'Laptop', online: true, wireless: { iface: { ssid: 'Home', radio: { bandId: '5g' } } } } ] };
	const sta = (n, channel, band) => ({ mac: `02:00:00:00:00:0${n}`, ssid: 'Home', channel, band, signal: -60 });
	const saved = { aps: [ { mac: '02:00:00:00:00:10', name: 'Hall', online: true,
		clients: [ sta(1, 44), sta(2, 149, '5g'), sta(3, 11), sta(4, 5, '6g') ] } ] };
	const steering = { '192.0.2.2#ap0': { ssid: 'Home', freq: 5180, channel: 36 } };
	const links = { '02:00:00:00:00:05': { '192.0.2.2#ap0': { connected: true, signal: -60 } } };
	const { view, quick } = await clients(() => merge(saved, steering, links), { snap });
	const buttons = () => quick.children.children;
	assert.deepEqual(buttons().map(b => b.attrs['aria-label']), ['All 6', 'Online 6', '5 GHz 4', '2.4 GHz 1', '6 GHz 1', 'Wired 0']);
	assert.equal(view.snap.clients.find(c => c.mac === '02:00:00:00:00:01').wireless.iface.radio.band, '5 GHz');
	assert.equal(view.snap.clients.find(c => c.mac === '02:00:00:00:00:04').wireless.iface.radio.band, '6 GHz');
	buttons()[3].attrs.click();
	assert.deepEqual(view.table.rows.map(c => c.mac), ['02:00:00:00:00:03']);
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

test('the Live Rate cell draws mirrored lines across the full width, compact rates, and sorts by the newest sample', async () => {
	const svg = [];
	const svgEl = (tag, attrs) => { const n = { tag, attrs, kids: [], appendChild: k => n.kids.push(k) }; if (tag == 'svg') svg.push(n); return n; };
	const { view } = await clients(() => ({ aps: [] }), { snap: { clients: [] }, data: { svgEl }, nlbw: { dependencies: async () => ({ ok: true, missing: {} }) } });
	view.rates = { A: [ [ 0, 0 ], [ 3.7e6, 445e3 ] ] };
	const cell = view.liveCell({ mac: 'A' });
	const text = n => n == null ? '' : typeof n != 'object' ? String(n) : [].concat(n.children || []).flat(Infinity).map(text).join('');
	assert.equal(text(cell.children[1]), '↑463 KB/s↓55.6 KB/s');
	const [ mid, up, down ] = svg[0].kids;
	assert.equal(svg[0].attrs.viewBox, '0 0 110 26');
	assert.equal(mid.attrs.d, 'M0 13H110');
	assert.equal(up.attrs.d, 'M0.00 13.00L110.00 2.00');
	assert.equal(down.attrs.d, 'M0.00 13.00L110.00 14.32');
	view.rates.C = [ [ 0, 0 ] ];
	view.liveCell({ mac: 'C' });
	assert.equal(svg[1].kids[1].attrs.d, 'M0.00 13.00L110.00 13.00', 'no data is a flat full-width line');
	assert.equal(svg[1].kids[2].attrs.d, 'M0.00 13.00L110.00 13.00');
	assert.equal(view.liveCell({ mac: 'B' }), null);
	assert.equal(view.table.cols.find(c => c.key == 'live').value({ mac: 'A' }), 3.7e6 + 445e3);
});

test('Live Rate starts from the router rate_history prefilled in the first snapshot', async () => {
	const { view } = await clients(() => ({ aps: [] }), { snap: { clients: [] } });
	view.snap = { clients: [ { mac: 'A', up: 400, down: 800, rate_history: [ [ 100, 200 ], [ 300, 400 ] ] } ] };
	view.sample();
	assert.deepEqual(view.rates.A, [ [ 100, 200 ], [ 300, 400 ], [ 400, 800 ] ]);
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
		const { view } = await clients(() => ({ aps: [] }), { snap, cui, data: { icon: name => ({ name }), fmtRate: byteRate, fmtBitRate: bitRate, fmtBytes: n => `${n} B`, fmtDuration: s => `${s}s`, svgEl() {} } });
		const text = n => n == null ? '' : typeof n != 'object' ? String(n) : [].concat(n.children || []).flat(Infinity).map(text).join('|');
		const facts = n => !n || typeof n != 'object' ? [] : n.tag == 'dt' ? [n.children[0]] : [].concat(n.children || []).flat(Infinity).flatMap(facts);

		const head = view.head(wifi);
		assert.match(text(head), /Phone\|Apple iPhone 15/);
		assert.deepEqual(facts(head), ['Download', 'Upload', 'Signal', 'Link rate']);
		assert.match(text(head), /250 KB\/s/);
		assert.match(text(head), /866 Mbps \/ 433 Mbps/);
		assert.match(text(head), /-58 dBm/);
		assert.match(JSON.stringify(head), /"class":"u-ok"/);
		assert.deepEqual(facts(view.head(wired)), ['Signal', 'Link rate']);
		assert.match(text(view.head(wired)), /NAS\|Unknown device.*Wired.*1 GbE/);

		const steps = n => text(n).split('|').filter(Boolean);
		const offline = { mac: 'A', display: 'Phone', online: false, via: 'Home · 5 GHz' };
		assert.doesNotMatch(text(view.head(offline)), /Wired|dBm/);
		assert.equal(view.path(offline).attrs.class, 'u-cpath is-offline');
		assert.equal(view.path(offline).children[1].children[0].name, 'x');
		assert.equal(view.path(wired).attrs.class, 'u-cpath');
		assert.deepEqual(steps(view.path(offline)), ['Phone', 'A', 'Home · 5 GHz', 'Gate', 'Internet']);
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

test('adopted APs and their mesh/port MACs are excluded from Clients', async () => {
	const snap = { clients: [
		{ mac: '02:00:00:00:00:10', display: '192.168.1.2', online: true, port: 'lan1' },
		{ mac: '02:00:00:00:00:14', display: '192.168.1.2', online: true, port: 'lan1' },
		{ mac: '02:00:00:00:00:20', display: '192.168.1.3', online: true, port: 'lan1' },
		{ mac: '02:00:00:00:00:A1', display: 'Laptop', online: true, port: 'lan2' }
	] };
	const { view } = await clients(() => ({ aps: [
		{ id: 'ap1', mac: '02:00:00:00:00:10', mesh_macs: ['02:00:00:00:00:14'], ports: [{ mac: '02:00:00:00:00:11' }],
			online: true, name: 'AP-1', clients: [ { mac: '02:00:00:00:00:20' }, { mac: '02:00:00:00:00:B1', name: 'Phone' } ] },
		{ id: 'ap2', mac: '02:00:00:00:00:20', online: false, name: 'AP-2', clients: [] }
	] }), { snap });
	assert.deepEqual(view.table.rows.map(c => c.mac), [ '02:00:00:00:00:A1', '02:00:00:00:00:B1' ]);
});

/* LuCI's uci.js semantics: add() appends, move() puts sid before or after another section */
function fakeUci(sections) {
	const calls = [];
	let added = 0;
	return { calls, all: sections,
		sections: (conf, type) => sections.filter(s => !type || s['.type'] == type),
		add(conf, type) { const sid = `new${++added}`; sections.push({ '.type': type, '.name': sid }); return sid; },
		remove(conf, sid) { sections.splice(sections.findIndex(s => s['.name'] == sid), 1); },
		set(conf, sid, key, value) { sections.find(s => s['.name'] == sid)[key] = value; },
		move(conf, sid, other, after) {
			const [ s ] = sections.splice(sections.findIndex(x => x['.name'] == sid), 1);
			sections.splice(sections.findIndex(x => x['.name'] == other) + !!after, 0, s);
		},
		async save() { calls.push('save'); }
	};
}

test('Block stages a rule for every protocol ahead of the rules that accept', async () => {
	globalThis.L = { toArray: v => v == null ? [] : [].concat(v) };
	const format = String.prototype.format;
	String.prototype.format = function (...a) { let i = 0; return this.replace(/%[sd]/g, () => a[i++]); };
	try {
		const press = async (sections, again) => {
			const uci = fakeUci(sections);
			let modal, danger, unblock;
			const ui = { showModal: (title, body) => { modal = body; }, hideModal() {}, changes: { async init() { uci.calls.push('changes'); } } };
			const cui = { section: (title, body) => { if (title === null) unblock = body[0].children[1]; }, quick: () => null, danger: rows => { danger = rows; } };
			const { view } = await clients(() => ({ aps: [] }), { snap: { clients: [] }, cui, uci, ui });
			view.panel = { draw() {} };
			const block = async () => {
				view.actions({ mac: '02:00:00:00:00:AA', display: 'Phone' });
				danger[0][1]();
				await modal.at(-1).children.at(-1).attrs.click();
				assert.deepEqual(uci.calls.splice(0), [ 'save', 'changes' ]);
			};
			await block();
			if (again) {
				view.actions({ mac: '02:00:00:00:00:AA', display: 'Phone' });
				await unblock.attrs.click();
				assert.deepEqual(uci.calls.splice(0), [ 'save', 'changes' ]);
				assert.ok(!uci.all.some(s => s.src_mac));
				await block();
			}
			return uci.all;
		};
		const rule = { '.type': 'rule', '.name': 'new1', name: 'Block Phone', src: '*', src_mac: '02:00:00:00:00:AA', dest: '*', proto: 'all', target: 'REJECT' };
		const config = () => [
			{ '.type': 'defaults', '.name': 'd' }, { '.type': 'zone', '.name': 'lan' },
			{ '.type': 'rule', '.name': 'allow', src: '*', dest: '*', target: 'ACCEPT' },
			{ '.type': 'forwarding', '.name': 'fwd' }, { '.type': 'rule', '.name': 'later', target: 'ACCEPT' } ];
		const sections = await press(config());
		assert.deepEqual(sections.map(s => s['.name']), [ 'd', 'lan', 'new1', 'allow', 'fwd', 'later' ]);
		assert.deepEqual(sections[2], rule);
		const again = await press(config(), true);
		assert.deepEqual(again.map(s => s['.name']), [ 'd', 'lan', 'new2', 'allow', 'fwd', 'later' ]);
		assert.deepEqual(again[2], { ...rule, '.name': 'new2' });
		assert.deepEqual(await press([ { '.type': 'defaults', '.name': 'd' } ]), [ { '.type': 'defaults', '.name': 'd' }, rule ]);
	}
	finally { delete globalThis.L; String.prototype.format = format; }
});

test('client drawer links to adding the device to parental controls', () => {
	assert.ok(source.includes("_('Add to parental controls')"));
	assert.ok(source.includes("'#device=' + encodeURIComponent(c.mac)"));
	assert.ok(!source.includes("[ _('Parental controls') ] : ''"));
});

test('Live Rate polls intervals 10 s and 2 s; the light tick patches only the cells', async () => {
	const live = { rates: { A: { up: 800, down: 1600 } } };
	const { view, polls } = await clients(() => ({ aps: [] }), {
		snap: { clients: [ { mac: 'A', up: 0, down: 0 }, { mac: 'B', up: 0, down: 0 } ] },
		liveRates: async () => live
	});
	assert.deepEqual(polls.map(p => p.interval).sort((a, b) => a - b), [ 2, 10 ]);
	const cell = () => ({ children: [] });
	const tdA = cell(), tdB = cell();
	view.table.node = { querySelectorAll: () => [
		{ getAttribute: () => 'B', querySelector: (sel) => sel == 'td.u-c-live' ? tdB : null },
		{ getAttribute: () => 'A', querySelector: (sel) => sel == 'td.u-c-live' ? tdA : null }
	] };
	const order = view.table.rows.slice();
	let draws = 0;
	view.draw = () => { draws++; };
	await polls.find(p => p.interval == 2).fn();
	assert.equal(draws, 0, '2 s tick does not redraw or reorder the table');
	assert.deepEqual(view.table.rows.map(c => c.mac), order.map(c => c.mac));
	assert.deepEqual(view.rates.A.slice(-1)[0], [ 800, 1600 ]);
	assert.ok(tdA.children && tdA.children.tag, 'rate cell replaced');
});
