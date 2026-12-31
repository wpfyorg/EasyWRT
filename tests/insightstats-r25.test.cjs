// NODE_PATH=.work/tests/node_modules node --test tests/insightstats-r25.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/cortex/insightstats.js'), 'utf8');
const tick = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise(setImmediate); };

function makeDom() {
	const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/' });
	const { document } = window;
	function E(tag, attrs, children = []) {
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (val == null || val === false) continue;
			if (typeof val === 'function') el.addEventListener(key, val);
			else el.setAttribute(key, val);
		}
		const add = item => {
			if (item == null || item === false) return;
			if (Array.isArray(item)) return item.forEach(add);
			if (item instanceof window.Node) return el.appendChild(item);
			el.appendChild(document.createTextNode(String(item)));
		};
		add(children);
		return el;
	}
	const content = (el, children) => {
		const list = [];
		const add = item => {
			if (item == null || item === false) return;
			if (Array.isArray(item)) return item.forEach(add);
			list.push(item);
		};
		add(children);
		el.replaceChildren(...list);
	};
	return { window, document, E, content };
}

function setup(opts = {}) {
	const { window, document, E, content } = makeDom();
	const calls = [];
	const handlers = Object.assign({
		'cortex.live.history': async () => ({ t: 0, rows: [] }),
		'easywrt.activity.snapshot': async () => null
	}, opts.handlers || {});
	const rpc = {
		declare: spec => async (...args) => {
			calls.push({ object: spec.object, method: spec.method, args });
			const fn = handlers[`${spec.object}.${spec.method}`];
			if (!fn) throw new Error(`Unexpected RPC ${spec.object}.${spec.method}`);
			return fn(...args);
		}
	};
	const frames = [];
	const created = [];
	const chart = opts.noChart ? undefined : {
		create(o) {
			const c = {
				node: E('div', { class: 'u-chart-wrap' }),
				legend: E('div', { class: 'u-chart-legend' }),
				update(frame) { frames.push(frame); }
			};
			created.push({ opts: o, chart: c });
			return c;
		},
		labels: times => times.map((t, i) => [ i, `t${t}` ])
	};
	const realData = Function('baseclass', 'rpc', '_', fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/cortex/data.js'), 'utf8'))(
		{ extend: o => o }, { declare: () => () => {} }, s => s);
	const data = Object.assign({}, realData, {
		fmtRate: v => `${Math.round(v)} bps`,
		fmtBytes: n => `${Math.round(n)} B`
	});
	const env = {
		cui: {
			client: c => E('img', { alt: '', 'data-name': c.display }),
			cap: (items, active, choose) => E('div', {}, items.map(i => E('button', { click: () => choose(i.id) }, i.label)))
		},
		baseclass: { extend: obj => obj }, rpc, dom: { content }, data, chart, E,
		_: s => s, L: undefined, window, document
	};
	env.icons = Function('baseclass', 'E', fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/cortex/serviceicons.js'), 'utf8'))(env.baseclass, E);
	const mod = Function(...Object.keys(env), source)(...Object.values(env));
	const inst = mod.create(opts.snap || {}, !opts.activity, opts.activity ? E('div', {}, 'Detailed activity') : null, opts.aps || []);
	return { inst, node: inst.node, frames, created, calls, handlers, E, window, document };
}

const text = node => node.textContent;

test('create returns node and refresh; missing sources stay quiet', async () => {
	const ctx = setup({ noChart: true, snap: {} });
	assert.ok(ctx.node);
	assert.equal(typeof ctx.inst.refresh, 'function');
	await tick();
	assert.match(text(ctx.node), /No active Internet interface was detected/);
	assert.doesNotMatch(text(ctx.node), /Top domains|Active clients/);
	assert.equal(ctx.calls.filter(c => c.object === 'cortex.live' && c.method === 'history').length, 0);
	await ctx.inst.refresh();
});

test('throughput chart uses cortex.live history with dashboard direction and rates', async () => {
	const realNow = Date.now;
	Date.now = () => 1700000000000;
	let ctx;
	try {
		ctx = setup({
			snap: { wans: [ { up: true, interface: 'wan', device: 'wan', l3_device: 'wan' } ] },
			handlers: {
				'cortex.live.history': async (uplink, source) => {
					assert.equal(uplink, 'wan');
					assert.equal(source, '');
					return { t: 6000, rows: [
						[ 0, [ 0, 0 ] ], [ 2000, [ 1000, 500 ] ],
						[ 4000, [ 3000, 700 ] ], [ 6000, [ 3000, 700 ] ]
					] };
				}
			}
		});
		await tick();
	} finally {
		Date.now = realNow;
	}
	assert.equal(ctx.calls.filter(c => c.object === 'cortex.live' && c.method === 'history').length, 1);
	assert.equal(ctx.created.length, 1);
	const frame = ctx.frames.at(-1);
	assert.deepEqual(frame.times, [ 1700000000000 - 6000, 1700000000000 - 4000,
		1700000000000 - 2000, 1700000000000 ]);
	assert.deepEqual(frame.values, [ [ null, 4000, 8000, 0 ], [ null, 2000, 800, 0 ] ]);
	assert.ok(ctx.node.querySelector('.u-chart-wrap'));
	assert.equal(ctx.created[0].opts.series[0].label, 'Download');
	assert.equal(ctx.created[0].opts.series[1].label, 'Upload');
});

test('wall clock times come from reply.t while deltas stay on router monotonic ms', async () => {
	const realNow = Date.now;
	Date.now = () => 1700000000000;
	let ctx;
	try {
		ctx = setup({
			snap: { wans: [ { up: true, interface: 'wan', device: 'wan' } ] },
			handlers: {
				'cortex.live.history': async () => ({ t: 9000000008000, rows: [
					[ 9000000000000, [ 0, 0 ] ],
					[ 9000000002000, [ 2500, 1250 ] ],
					[ 9000000008000, [ 5000, 2500 ] ]
				] })
			}
		});
		await tick();
	} finally {
		Date.now = realNow;
	}
	const frame = ctx.frames.at(-1);
	assert.deepEqual(frame.times, [ 1700000000000 - 8000, 1700000000000 - 6000,
		1700000000000 ]);
	assert.deepEqual(frame.values, [ [ null, 10000, null ], [ null, 5000, null ] ]);
});

test('invalid history reply clock is ignored', async () => {
	const ctx = setup({
		snap: { wans: [ { up: true, interface: 'wan', device: 'wan' } ] },
		handlers: {
			'cortex.live.history': async () => ({ rows: [ [ 0, [ 0, 0 ] ], [ 2000, [ 1000, 500 ] ] ] })
		}
	});
	await tick();
	assert.equal(ctx.frames.length, 0);
	assert.match(text(ctx.node), /Waiting for live traffic/);
});

test('LAN bridge counters are flipped and counter resets leave a gap', async () => {
	const ctx = setup({
		snap: { uplink: { kind: 'lan' }, lan: { device: 'br-lan' } },
		handlers: {
			'cortex.live.history': async (uplink) => {
				assert.equal(uplink, 'br-lan');
				return { t: 5000, rows: [
					[ 0, [ 0, 0 ] ], [ 1000, [ 100, 50 ] ],
					[ 2000, [ 10, 20 ] ], [ 4000, [ 10, 20 ] ]
				] };
			}
		}
	});
	await tick();
	const frame = ctx.frames.at(-1);
	assert.deepEqual(frame.values, [ [ null, 400, null, 0 ], [ null, 800, null, 0 ] ]);
});

test('top domains are ranked by DNS queries and unavailable states are hidden', async () => {
	let snapshot = {
		enabled: true, available: true,
		domains: [
			{ name: 'b.example', queries: 10 }, { name: 'a.example', queries: 30 },
			{ name: 'zero.example', queries: 0 }, { name: 'c.example', queries: 10 }
		]
	};
	const ctx = setup({ snap: {}, handlers: { 'easywrt.activity.snapshot': async () => snapshot } });
	await tick();
	const card = [...ctx.node.querySelectorAll('section')].find(s => text(s).includes('Top domains'));
	assert.ok(card);
	assert.match(text(card), /DNS queries/);
	assert.doesNotMatch(text(card), / B\b/);
	const rows = [...card.querySelectorAll('tbody tr')].map(tr => [...tr.children].map(td => text(td)));
	assert.deepEqual(rows, [
		[ 'a.example', '30' ], [ 'b.example', '10' ], [ 'c.example', '10' ]
	]);

	snapshot = { enabled: true, available: true, stale: true, domains: [ { name: 'a.example', queries: 99 } ] };
	await ctx.inst.refresh();
	await tick();
	assert.equal([...ctx.node.querySelectorAll('section')].some(s => text(s).includes('Top domains')), false);

	snapshot = { enabled: false, domains: [ { name: 'a.example', queries: 99 } ] };
	await ctx.inst.refresh();
	await tick();
	assert.equal([...ctx.node.querySelectorAll('section')].some(s => text(s).includes('Top domains')), false);
});

test('unauthorized activity snapshot is ignored without breaking the module', async () => {
	const ctx = setup({
		snap: {},
		handlers: { 'easywrt.activity.snapshot': async () => { throw new Error('denied'); } }
	});
	await tick();
	assert.equal([...ctx.node.querySelectorAll('section')].some(s => text(s).includes('Top domains')), false);
	assert.ok(ctx.node.querySelector('section'));
	assert.match(text(ctx.node), /No active Internet interface was detected/);
});

test('specific service artwork takes priority over parent sites and handles alternate domains', () => {
	const { E } = setup();
	const icons = Function('baseclass', 'E', fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/cortex/serviceicons.js'), 'utf8'))({ extend: x => x }, E);
	const position = icon => icon.style.backgroundPositionX;
	for (const [host, name] of [['docs.google.com', 'Google Docs'], ['music.youtube.com', 'YouTube Music'], ['apps.apple.com', 'App Store'], ['sc-cdn.net', 'Snapchat']]) {
		const app = icons.app(name);
		assert.ok(position(app), name);
		assert.equal(position(icons.domain(host, name)), position(app));
		if (host.includes('.com')) assert.equal(position(icons.domain(host)), position(app));
	}
	assert.notEqual(position(icons.app('Google Docs')), position(icons.app('Google')));
});

test('detected service icons stay with the matching device; DNS icons use local assets only', async () => {
	const ctx = setup({ snap: { clients: [ { mac: 'A', display: 'Phone', online: true, rx_bytes: 5 }, { mac: 'B', display: 'TV', online: true, rx_bytes: 3 } ] }, handlers: {
		'easywrt.activity.snapshot': async () => ({ deviceApps: { A: ['YouTube', 'GitHub', 'Unlisted'] }, domains: [ { name: 'www.google.com', queries: 5 }, { name: 'private.test', queries: 1 } ] })
	} });
	await tick();
	assert.match(text(ctx.node), /Top apps \(24 h\)/);
	assert.deepEqual([...ctx.node.querySelectorAll('.u-services > span')].map(el => el.title), ['YouTube', 'GitHub', 'Unlisted']);
	assert.match(ctx.node.querySelector('.u-service').closest('tr').textContent, /Phone/);
	assert.equal(ctx.node.querySelectorAll('.u-services').length, 1);
	ctx.node.querySelectorAll('button')[1].click();
	assert.equal(ctx.node.querySelector('.u-service').title, 'google.com');
	assert.ok(ctx.node.querySelector('.u-site-letter'));
	assert.equal(ctx.node.querySelector('[src]'), null);
});

test('active clients rank by available snapshot traffic only', async () => {
	const ctx = setup({
		noChart: true,
		snap: {
			clients: [
				{ display: 'Phone', online: true, rx_bytes: 100, tx_bytes: 50 },
				{ display: 'Laptop', online: true, rx_bytes: 1000, tx_bytes: 0 },
				{ display: 'Offline', online: false, rx_bytes: 9999, tx_bytes: 0 },
				{ display: 'Idle', online: true }
			]
		}
	});
	await tick();
	const card = [...ctx.node.querySelectorAll('section')].find(s => text(s).includes('Active clients'));
	assert.ok(card);
	assert.match(text(card), /Traffic/);
	assert.doesNotMatch(text(card), /Current rate/);
	const rows = [...card.querySelectorAll('tbody tr')].map(tr => [...tr.children].map(td => text(td)));
	assert.deepEqual(rows, [ [ 'Laptop', '87.0%', '1000 B', '0 B', '1000 B' ], [ 'Phone', '13.0%', '100 B', '50 B', '150 B' ] ]);
	assert.doesNotMatch(text(card), /Offline|Idle/);

	await ctx.inst.refresh({
		clients: [ { display: 'TV', online: true, down: 1000, up: 500 } ]
	});
	await tick();
	const card2 = [...ctx.node.querySelectorAll('section')].find(s => text(s).includes('Active clients'));
	assert.match(text(card2), /Current rate/);
	assert.match(text(card2), /TV/);
	assert.match(text(card2), /1500 bps/);

	await ctx.inst.refresh({ clients: [ { display: 'Idle', online: true } ] });
	await tick();
	assert.equal([...ctx.node.querySelectorAll('section')].some(s => text(s).includes('Active clients')), false);
});

test('active clients exclude managed access point MACs', async () => {
	const ctx = setup({
		noChart: true,
		aps: [ { mac: 'aa:bb:cc:dd:ee:01', mesh_macs: ['aa:bb:cc:dd:ee:02'], ports: [{ mac: 'aa:bb:cc:dd:ee:03' }] } ],
		snap: {
			clients: [
				{ mac: 'AA:BB:CC:DD:EE:01', display: 'Hall AP', online: true, rx_bytes: 900, tx_bytes: 0 },
				{ mac: 'aa:bb:cc:dd:ee:02', display: 'Mesh', online: true, rx_bytes: 800, tx_bytes: 0 },
				{ mac: 'AA:BB:CC:DD:EE:03', display: 'Port', online: true, rx_bytes: 700, tx_bytes: 0 },
				{ mac: '11:22:33:44:55:66', display: 'Phone', online: true, rx_bytes: 100, tx_bytes: 50 }
			]
		}
	});
	await tick();
	const card = [...ctx.node.querySelectorAll('section')].find(s => text(s).includes('Active clients'));
	assert.ok(card);
	assert.match(text(card), /Phone/);
	assert.doesNotMatch(text(card), /Hall AP|Mesh|Port/);
});

test('refresh reloads history and activity and keeps the existing chart', async () => {
	let queries = 5, now = 2000;
	const ctx = setup({
		snap: { wans: [ { up: true, interface: 'wan', device: 'wan' } ] },
		handlers: {
			'cortex.live.history': async () => {
				const t = now;
				return { t, rows: [ [ t - 2000, [ 0, 0 ] ], [ t, [ 1000, 1000 ] ] ] };
			},
			'easywrt.activity.snapshot': async () => ({ enabled: true, available: true, domains: [ { name: 'a.example', queries } ] })
		}
	});
	await tick();
	const card = () => [...ctx.node.querySelectorAll('section')].find(s => text(s).includes('Top domains'));
	assert.match(text(card()), /5/);
	queries = 7;
	now = 4000;
	await ctx.inst.refresh();
	await tick();
	assert.match(text(card()), /7/);
	assert.equal(ctx.created.length, 1);
	assert.equal(ctx.frames.length, 2);
	assert.equal(ctx.calls.filter(c => c.object === 'cortex.live' && c.method === 'history').length, 2);
});

test('rankings switch between domains and clients and include traffic outside the top eight', async () => {
	const clients = Array.from({ length: 10 }, (_, i) => ({ mac: 'AA:BB:CC:DD:EE:' + String(i).padStart(2, '0'), display: 'Device ' + i, online: true, rx_bytes: 100 }));
	const ctx = setup({ snap: { clients }, handlers: {
		'easywrt.activity.snapshot': async () => ({ domains: [ { name: 'example.org', queries: 42 } ] })
	} });
	await tick();
	assert.equal(ctx.node.querySelectorAll('.u-rank-client img').length, 8);
	assert.equal(ctx.node.querySelector('.u-share-track i').style.width, '10%');
	ctx.node.querySelectorAll('button')[1].click();
	await ctx.inst.refresh({ clients });
	assert.match(text(ctx.node), /example.org/);
	ctx.node.querySelector('button').click();
	assert.ok(ctx.node.querySelector('.u-rank-share'));
});

test('Activity replaces the client ranking and stays selected on refresh', async () => {
	const ctx = setup({ activity: true, snap: { clients: [ { display: 'Laptop', online: true, rx_bytes: 42 } ] } });
	await tick();
	assert.match(text(ctx.node), /Laptop/);
	assert.doesNotMatch(text(ctx.node), /Detailed activity/);
	const tab = [...ctx.node.querySelectorAll('button')].find(b => text(b) === 'Activity');
	tab.click();
	await ctx.inst.refresh();
	assert.ok(ctx.node.contains(tab));
	assert.equal(tab.getAttribute('aria-pressed'), 'true');
	assert.match(text(ctx.node), /Detailed activity/);
	assert.doesNotMatch(text(ctx.node), /Laptop/);
	ctx.node.querySelector('button').click();
	assert.match(text(ctx.node), /Laptop/);
	ctx.inst.showActivity();
	assert.match(text(ctx.node), /Detailed activity/);
});
