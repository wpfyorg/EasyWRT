// NODE_PATH=.work/tests/node_modules node --test tests/activity-insights.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '../overlay/www/luci-static/resources');
const source = name => fs.readFileSync(path.join(root, name), 'utf8');
const tick = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise(setImmediate); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function makeDom() {
	const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/' });
	const { document } = window;
	window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
	String.prototype.format ||= window.String.prototype.format;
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

function button(scope, text) {
	return [...scope.querySelectorAll('button')].find(b => b.textContent.trim() === text);
}

function loadNlbw(rpc, fsMock, L) {
	const nlbw = Function('baseclass', 'rpc', 'fs', 'L', '_', source('cortex/nlbw.js'))(
		{ extend: obj => obj }, rpc, fsMock, L, s => s);
	nlbw.retryMs = 0;
	return nlbw;
}

function makeTable(E, content) {
	return class Table {
		constructor(cols, opts = {}) {
			this.cols = cols;
			this.opts = opts;
			this.sort = opts.sort || { key: null, dir: 1 };
			this.shown = null;
			this.rows = [];
			this.filtered = false;
			this.status = E('div', { class: 'u-note' });
			this.content = E('div');
			this.node = E('div', {}, [this.content, this.status]);
			this.foot = E('div');
		}
		update(rows, filtered = false) {
			this.rows = rows;
			this.filtered = filtered;
			if (!rows.length) {
				this.content.replaceChildren();
				if (this.opts.empty) {
					content(this.status, this.opts.empty());
				} else {
					const [title, text] = this.opts.unavailable?.() || (filtered ? ['No matching results', ''] : this.opts.noData || ['No data', '']);
					content(this.status, [E('strong', {}, [title]), text ? E('span', {}, [text]) : '']);
				}
				return;
			}
			this.status.replaceChildren();
			const visible = this.cols.filter(c => c.fixed || !c.hidden);
			const trs = rows.map(r => E('tr', {}, visible.map(c => {
				const value = c.render ? c.render(r) : r[c.key];
				return E('td', {}, [value == null || value === '' ? '-' : value]);
			})));
			content(this.content, E('table', {}, [E('tbody', {}, trs)]));
		}
		customize() {}
	};
}

async function setupInsights(opts = {}) {
	const { window, document, E, content } = makeDom();
	const calls = [];
	const polls = [];
	const modal = document.createElement('dialog');
	const handlers = {
		dependencies: opts.dependencies || (async () => ({ missing: opts.missing || {} })),
		feature_review: opts.feature_review || (async () => ({
			ok: true, feature: 'activity', name: 'Traffic accounting', packages: ['nlbwmon', 'luci-app-nlbwmon'],
			missing: [], blockers: [], warnings: [], can_apply: true, reason: '', steps: []
		})),
		feature_apply: opts.feature_apply || (async () => ({ ok: false, error: 'not_mocked', reason: 'Not mocked.' })),
		job_status: opts.job_status || (async () => ({ ok: false, error: 'not_mocked' })),
		status: opts.analyticsStatus,
		routes: opts.routes,
		lookup: opts.lookup,
		getConntrackList: opts.getConntrackList || (async () => ({ result: [] }))
	};
	const rpc = {
		declare: spec => async (...args) => {
			calls.push({ object: spec.object, method: spec.method, args });
			const fn = handlers[spec.method];
			if (fn) return fn(...args);
			throw new Error(`Unexpected RPC ${spec.object}.${spec.method}`);
		}
	};
	const L = {
		url: s => '/luci/' + s,
		resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback)
	};
	const fsMock = {
		exec_direct: async (action, args) => {
			calls.push({ method: 'exec', action, args });
			if (opts.exec) return opts.exec(args);
			if (args[0] === 'periods') return { periods: [] };
			if (args[0] === 'download') {
				if ((opts.missing?.activity || []).length) return null;
				return { columns: ['mac', 'proto', 'port', 'conns', 'rx_bytes', 'tx_bytes'], data: [] };
			}
			return null;
		},
		read: async () => ''
	};
	const nlbw = loadNlbw(rpc, fsMock, L);
	const tree = opts.menu || { children: { admin: { children: { settings: { children: {
		management: { satisfied: true, readonly: opts.readOnly === true }
	} } } } } };
	const ui = {
		menu: { load: async () => tree },
		showModal: (title, children) => { modal.replaceChildren(title, ...children); document.body.append(modal); },
		hideModal: () => modal.remove(),
		addNotification: () => {}
	};
	const snap = opts.snap || {
		board: { hostname: 'router' }, clients: [{ mac: 'AA:BB:CC:DD:EE:FF', display: 'Laptop', kind: 'laptop', ip: '192.168.1.5' }],
		devices: {}, wans: [{ up: true, l3_device: 'wan', device: 'wan' }], lan: { l3_device: 'br-lan' }
	};
	const chart = {
		RANGES: { '1h': { every: 1, axis: {} }, '1d': { every: 1, axis: {} }, '1w': { every: 1, axis: {} }, '1m': { every: 1, axis: {} } },
		updates: [],
		create() {
			const node = E('div', { class: 'chart-node' });
			return { node, update(frame) { this.frame = frame; chart.updates.push(frame); }, hide() {} };
		},
		rrd: opts.rrd || (async () => ({ times: [1, 2, 3, 4], cols: [[10, 20, 30, 40], [5, 6, 7, 8]] })),
		labels: () => ['a']
	};
	const data = {
		useStyles: async () => {},
		load: opts.load || (async () => snap),
		poll: (fn, interval) => polls.push(interval),
		fmtBytes: n => `${n} B`,
		fmtRate: n => `${n} bit/s`,
		icon: () => E('span'),
		rrdPath: (host, dev) => `/rrd/${host}/${dev}`,
		isPrivate4: ip => ip.startsWith('10.'), isLinkLocal: () => false, isULA: () => false,
		isIp6: a => /^[0-9a-f:.]+$/i.test(a || '') && (a || '').includes(':'),
		v6expand: a => {
			const h = String(a || '').split('::');
			if (h.length > 2) return '';
			const l = h[0] ? h[0].split(':') : [], r = h.length == 2 && h[1] ? h[1].split(':') : [];
			const fill = h.length == 2 ? 8 - l.length - r.length : 0;
			if (fill < 0 || l.length + fill + r.length != 8) return '';
			return l.concat(Array(fill).fill('0'), r).join(':');
		}
	};
	const Table = makeTable(E, content);
	const cui = {
		store: opts.store || (() => null),
		search: () => E('div', {}, [E('input', { type: 'search' })]),
		side: children => E('div', {}, children),
		cap: () => E('div'),
		Table,
		toggle: (label, value) => E('button', {}, [label]),
		group: (id, title, body) => E('section', {}, [title, body]),
		links: items => E('div', { class: 'u-side-links' }, items.filter(Boolean).map(([label, fn]) => E('button', { type: 'button', click: fn }, [label]))),
		empty: (icon, title, text) => E('div', { class: 'u-empty' }, [E('strong', {}, [title]), text ? E('span', {}, [text]) : '']),
		client: (c, px, cls, snapshot) => {
			if (snapshot) snapshot.devices.get(c.mac);
			return E('span', {}, [c.display || '']);
		},
		check: () => E('span'),
		downloadCSV: () => {}
	};
	const env = {
		view: { extend: obj => obj }, rpc, dom: { content }, ui, data, cui, chart, nlbw, E,
		_: s => s, L, location: { href: '' }, window, document
	};
	const icons = Function('baseclass', 'E', source('cortex/serviceicons.js'))(env.view, E);
	env.liveView = Function('baseclass', 'dom', 'data', 'E', '_', 'L', 'document', 'icons', source('cortex/connections.js'))(env.view, env.dom, data, E, env._, L, document, icons);
	const view = Function(...Object.keys(env), source('view/cortex/insights.js'))(...Object.values(env));
	const loaded = await view.load();
	const root = view.render(loaded);
	await tick();
	return { window, document, view, root, modal, calls, polls, chart, snap, ui, nlbw };
}

const rpcCalls = (ctx, method) => ctx.calls.filter(c => c.method === method);
const execCalls = (ctx, name) => ctx.calls.filter(c => c.method === 'exec' && c.args[0] === name);

test('Insights missing packages explain the state, install through review/apply/job and refresh data', async () => {
	let installed = false, jobCalls = 0, release;
	const jobWait = new Promise(resolve => { release = resolve; });
	const ctx = await setupInsights({
		missing: { activity: ['nlbwmon', 'luci-app-nlbwmon'] },
		dependencies: async () => ({ missing: { activity: installed ? [] : ['nlbwmon', 'luci-app-nlbwmon'] } }),
		exec: args => {
			if (args[0] === 'periods') return { periods: [] };
			if (!installed) return null;
			return { columns: ['mac', 'proto', 'port', 'conns', 'rx_bytes', 'tx_bytes'], data: [['AA:BB:CC:DD:EE:FF', 'TCP', 443, 2, 100, 20]] };
		},
		job_status: async id => {
			jobCalls++;
			if (jobCalls === 1) return { ok: true, job: { id, done: false, message: 'Installing nlbwmon…' } };
			return jobWait;
		},
		feature_apply: async () => ({ ok: true, accepted: true, job: { id: 'job-1' } })
	});
	ctx.view.jobPollMs = 0;

	assert.match(ctx.root.textContent, /Bandwidth monitor packages are not installed/);
	assert.match(ctx.root.textContent, /nlbwmon, luci-app-nlbwmon/);
	assert.ok(button(ctx.root, 'Install required packages'));
	assert.ok(ctx.root.querySelector('a[href="/luci/admin/settings/management"]'));
	assert.equal(rpcCalls(ctx, 'feature_review').length, 0);
	assert.equal(execCalls(ctx, 'download').length, 1);
	assert.equal(rpcCalls(ctx, 'dependencies').length, 1);
	assert.deepEqual(ctx.polls, [30, 10]);

	button(ctx.root, 'Install required packages').click();
	await tick();
	assert.equal(rpcCalls(ctx, 'feature_review').length, 1);
	assert.equal(rpcCalls(ctx, 'feature_review')[0].args[0], 'activity');
	assert.match(ctx.modal.textContent, /Install bandwidth monitor packages\?/);
	assert.match(ctx.modal.textContent, /nlbwmon, luci-app-nlbwmon/);
	assert.equal(rpcCalls(ctx, 'feature_apply').length, 0);

	button(ctx.modal, 'Install').click();
	await wait(5);
	await tick();
	assert.equal(rpcCalls(ctx, 'feature_apply').length, 1);
	assert.deepEqual(rpcCalls(ctx, 'feature_apply')[0].args, ['activity', true]);
	assert.equal(rpcCalls(ctx, 'job_status').length, 2);
	assert.match(ctx.modal.textContent, /Installing nlbwmon…/);

	installed = true;
	release({ ok: true, job: { id: 'job-1', done: true, ok: true } });
	await wait(5);
	await tick(20);
	assert.equal(rpcCalls(ctx, 'dependencies').length, 2);
	assert.equal(execCalls(ctx, 'periods').length, 2);
	assert.equal(execCalls(ctx, 'download').length, 2);
	assert.equal(ctx.modal.isConnected, false);
	assert.doesNotMatch(ctx.root.textContent, /Bandwidth monitor packages are not installed/);
	assert.match(ctx.root.textContent, /100 B/);
});

test('Insights install failure reports the reason and never claims success', async () => {
	const ctx = await setupInsights({
		missing: { activity: ['nlbwmon', 'luci-app-nlbwmon'] },
		feature_apply: async () => ({ ok: false, error: 'install_failed', reason: 'Package feed is unreachable.', blockers: [] })
	});
	button(ctx.root, 'Install required packages').click();
	await tick();
	button(ctx.modal, 'Install').click();
	await tick(12);
	assert.match(ctx.modal.textContent, /Package feed is unreachable\./);
	assert.doesNotMatch(ctx.modal.textContent, /Packages installed|installed\./i);
	assert.match(ctx.root.textContent, /Package feed is unreachable\./);
	assert.match(ctx.root.textContent, /package manager/);
	assert.equal(rpcCalls(ctx, 'dependencies').length, 1);
});

test('Insights blocked review shows the blocker and alternatives without an install button', async () => {
	const ctx = await setupInsights({
		missing: { activity: ['nlbwmon', 'luci-app-nlbwmon'] },
		feature_review: async () => ({ ok: false, feature: 'activity', can_apply: false,
			blockers: ['Signed package catalog is unavailable.'], warnings: [], reason: 'Signed package catalog is unavailable.', packages: ['nlbwmon', 'luci-app-nlbwmon'] })
	});
	button(ctx.root, 'Install required packages').click();
	await tick();
	assert.match(ctx.root.textContent, /Signed package catalog is unavailable\./);
	assert.match(ctx.root.textContent, /package manager/);
	assert.ok(ctx.root.querySelector('a[href="/luci/admin/settings/management"]'));
	assert.equal(button(ctx.root, 'Install required packages'), undefined);
	assert.equal(rpcCalls(ctx, 'feature_apply').length, 0);
});

test('Insights read-only viewers get accurate missing packages copy and no install action', async () => {
	const ctx = await setupInsights({
		missing: { activity: ['nlbwmon', 'luci-app-nlbwmon'] },
		readOnly: true
	});
	assert.match(ctx.root.textContent, /Bandwidth monitor packages are not installed/);
	assert.match(ctx.root.textContent, /nlbwmon, luci-app-nlbwmon/);
	assert.match(ctx.root.textContent, /requires administrator write access/);
	assert.match(ctx.root.textContent, /package manager/);
	assert.ok(ctx.root.querySelector('a[href="/luci/admin/settings/management"]'));
	assert.equal(button(ctx.root, 'Install required packages'), undefined);
	assert.equal(rpcCalls(ctx, 'feature_review').length, 0);
});

test('Insights distinguishes installed but stopped from missing packages', async () => {
	const ctx = await setupInsights({
		missing: {},
		exec: args => args[0] === 'periods' ? { periods: [] } : null
	});
	assert.match(ctx.root.textContent, /nlbwmon is installed but is not collecting data/);
	assert.match(ctx.root.textContent, /System > Startup/);
	assert.doesNotMatch(ctx.root.textContent, /packages are not installed|not installed/i);
	assert.ok(button(ctx.root, 'Refresh'));
	assert.ok(ctx.root.querySelector('a[href="/luci/admin/settings/management"]'));
	assert.equal(button(ctx.root, 'Install required packages'), undefined);
});

test('Insights distinguishes permission denial from missing packages', async () => {
	const ctx = await setupInsights({
		missing: {},
		exec: args => {
			if (args[0] === 'periods') return { periods: [] };
			throw new Error('Access denied');
		}
	});
	await wait(10);
	await tick();
	assert.match(ctx.root.textContent, /Traffic accounting is not available for this account/);
	assert.match(ctx.root.textContent, /permission/);
	assert.doesNotMatch(ctx.root.textContent, /not installed|is installed but/i);
	assert.equal(button(ctx.root, 'Install required packages'), undefined);
	assert.ok(button(ctx.root, 'Refresh'));
});

test('Collection settings open in a modal with the latest status and keep the last status on RPC failure', async () => {
	let current;
	const { view, document, modal } = await setupInsights({ analyticsStatus: async () => {
		if (current === null) throw new Error('offline');
		return { events: current };
	} });
	view.regionModule = { collectionSettings: status => document.createTextNode(String(status.events)) };
	for (current of [true, false, null]) {
		await view.openCollection();
		assert.match(modal.textContent, new RegExp(`Collection settings${current ?? false}`));
		assert.match(view.sideBox.textContent, /Customize Columns/);
	}
});

test('Insights says plainly when storage is set but nothing is recorded', async () => {
	const { view, document } = await setupInsights();
	view.regionModule = { collectionSettings: () => document.createElement('div') };
	view.analytics = { usb: true, events: false, regions: false };
	view.drawHead();
	assert.match(view.headBox.textContent, /Nothing is being recorded\. Turn on Keep timeline events/);
	assert.ok(button(view.headBox, 'Collection settings'));
	view.analytics = { usb: true, events: true, regions: false };
	view.drawHead();
	assert.doesNotMatch(view.headBox.textContent, /Nothing is being recorded/);
});

test('Insights renders valid zero totals as data, not unavailable', async () => {
	const ctx = await setupInsights({
		missing: {},
		exec: args => {
			if (args[0] === 'periods') return { periods: [] };
			return { columns: ['mac', 'proto', 'port', 'conns', 'rx_bytes', 'tx_bytes'], data: [['AA:BB:CC:DD:EE:FF', 'TCP', 443, 1, 0, 0]] };
		}
	});
	assert.match(ctx.root.textContent, /0 B/);
	assert.doesNotMatch(ctx.root.textContent, /No traffic accounting data yet|packages are not installed|Activity unavailable/);
	assert.equal(ctx.view.table.rows.length, 1);
});

test('Insights keeps Flows working when accounting packages are missing', async () => {
	const ctx = await setupInsights({
		missing: { activity: ['nlbwmon', 'luci-app-nlbwmon'] },
		store: key => key === 'cortex.ins.view' ? 'flows' : null,
		getConntrackList: async () => ({ result: [{ src: '1.2.3.4', dst: '5.6.7.8', sport: null, dport: null, layer4: 'tcp', bytes: 10, packets: 1 }] })
	});
	assert.match(ctx.root.textContent, /Live connections/);
	assert.match(ctx.root.textContent, /Bandwidth monitor packages are not installed/);
	assert.match(ctx.root.textContent, /1\.2\.3\.4/);
	assert.match(ctx.root.textContent, /TCP/);
	assert.equal(ctx.view.live.length, 1);
});

test('Live connections distinguish missing counters from zero', async () => {
	const ctx = await setupInsights({
		store: key => key === 'cortex.ins.view' ? 'flows' : null,
		getConntrackList: async () => ({ result: [ {}, { bytes: 0, packets: 0 } ] })
	});
	assert.deepEqual(ctx.view.live.map(c => [c.bytes, c.packets]), [[null, null], [0, 0]]);
});

test('Live connections refresh stale clients without bandwidth and drop stale DHCP names when refresh fails', async () => {
	let loads = 0, fail = false;
	const ctx = await setupInsights({
		store: key => key === 'cortex.ins.view' ? 'flows' : null,
		load: async (polling, opts) => {
			loads++;
			if (loads === 1) return { clients: [ { mac: 'AA:BB:CC:DD:EE:FF', ip: '192.168.1.5', display: 'Laptop' } ] };
			assert.equal(polling, true);
			assert.deepEqual(opts, { bandwidth: false });
			if (fail) throw new Error('offline');
			return { clients: [ { mac: 'BB:BB:CC:DD:EE:FF', ip: '192.168.1.5', display: 'Phone' } ] };
		},
		getConntrackList: async () => ({ result: [ { src: '192.168.1.5', dst: '5.6.7.8', sport: null, dport: 443, layer4: 'tcp' } ] })
	});
	assert.equal(ctx.view.live[0].source, 'Laptop');
	assert.equal(loads, 1);

	ctx.view.snapAt = Date.now() - 61000;
	await ctx.view.fetch();
	assert.equal(loads, 2);
	assert.equal(ctx.view.live[0].source, 'Phone');
	assert.equal(ctx.view.live[0].mac, 'BB:BB:CC:DD:EE:FF');

	ctx.view.snapAt = Date.now() - 61000;
	fail = true;
	await ctx.view.fetch();
	assert.equal(loads, 3);
	assert.equal(ctx.view.live[0].source, '192.168.1.5');
	assert.equal(ctx.view.live[0].mac, undefined);
});

test('Live connections prefer an active client over a saved offline client sharing its IP', async () => {
	const ctx = await setupInsights({
		store: key => key === 'cortex.ins.view' ? 'flows' : null,
		snap: { clients: [
			{ mac: 'BB:BB:CC:DD:EE:FF', ip: '192.168.1.5', display: 'Phone', online: true },
			{ mac: 'AA:BB:CC:DD:EE:FF', ip: '192.168.1.5', display: 'Old Laptop', online: false, stale: true }
		] },
		getConntrackList: async () => ({ result: [ { src: '192.168.1.5', dst: '5.6.7.8', sport: null, dport: 443, layer4: 'tcp' } ] })
	});
	assert.equal(ctx.view.live[0].source, 'Phone');
	assert.equal(ctx.view.live[0].mac, 'BB:BB:CC:DD:EE:FF');
});

test('Live connections match compressed and expanded IPv6 route and client keys', async () => {
	const ctx = await setupInsights({
		store: key => key === 'cortex.ins.view' ? 'flows' : null,
		snap: {
			clients: [ { mac: 'AA:BB:CC:DD:EE:FF', ip6addrs: [ '2001:0db8:0:0:0:0:0:1' ], display: 'Laptop' } ]
		},
		analyticsStatus: async () => ({ geoip: false }),
		routes: async () => ({ routes: [ {
			src: '2001:0db8:0:0:0:0:0:1', sport: 1234,
			dst: '2001:db8::2', dport: 443, protocol: 'tcp', route: 'VPN', exit: 'wg0'
		} ] }),
		getConntrackList: async () => ({ result: [ {
			src: '2001:db8::1', sport: 1234,
			dst: '2001:0db8:0:0:0:0:0:2', dport: 443, layer4: 'TCP'
		} ] })
	});
	ctx.view.analytics = { geoip: false };
	await ctx.view.fetch();
	assert.equal(ctx.view.live[0].source, 'Laptop');
	assert.equal(ctx.view.live[0].mac, 'AA:BB:CC:DD:EE:FF');
	assert.equal(ctx.view.live[0].route, 'VPN');
	assert.equal(ctx.view.live[0].exit, 'wg0');
});

test('Insights does not poll dependencies or feature status beyond existing data polls', async () => {
	const ctx = await setupInsights({ missing: {} });
	assert.deepEqual(ctx.polls, [30, 10]);
	assert.equal(rpcCalls(ctx, 'dependencies').length, 1);
	await ctx.view.fetch();
	await tick();
	assert.equal(rpcCalls(ctx, 'dependencies').length, 1);
	assert.equal(rpcCalls(ctx, 'feature_review').length, 0);
});

async function setupDashboard(opts = {}) {
	const { window, document, E, content } = makeDom();
	window.requestAnimationFrame = () => 0;
	window.cancelAnimationFrame = () => {};
	Object.defineProperty(document, 'hidden', { value: true, configurable: true });
	const calls = [];
	const polls = [];
	const modal = document.createElement('dialog');
	const handlers = {
		dependencies: opts.dependencies || (async () => ({ missing: opts.missing || {} })),
		feature_review: opts.feature_review || (async () => ({
			ok: true, feature: 'activity', name: 'Traffic accounting', packages: ['nlbwmon', 'luci-app-nlbwmon'],
			missing: [], blockers: [], warnings: [], can_apply: true, reason: '', steps: []
		})),
		feature_apply: opts.feature_apply || (async () => ({ ok: false, error: 'not_mocked', reason: 'Not mocked.' })),
		job_status: opts.job_status || (async () => ({ ok: false, error: 'not_mocked' }))
	};
	const rpc = {
		declare: spec => async (...args) => {
			calls.push({ object: spec.object, method: spec.method, args });
			const fn = handlers[spec.method];
			if (fn) return fn(...args);
			if (spec.method === 'history' || spec.method === 'sample') return null;
			return {};
		}
	};
	const L = {
		url: s => '/luci/' + s,
		resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
		require: async (name) => (opts.modules && opts.modules[name]) || null,
		env: {}
	};
	const fsMock = {
		exec_direct: async (action, args) => {
			calls.push({ method: 'exec', action, args });
			if (opts.exec) return opts.exec(args);
			if (args[0] === 'periods') return { periods: [] };
			if (args[0] === 'download') {
				if ((opts.missing?.activity || []).length) return null;
				return { columns: ['proto', 'port', 'rx_bytes', 'tx_bytes'], data: [] };
			}
			return null;
		},
		read: async () => ''
	};
	const nlbw = loadNlbw(rpc, fsMock, L);
	const tree = { children: { admin: { children: { settings: { children: {
		management: { satisfied: true, readonly: opts.readOnly === true }
	} } } } } };
	const ui = {
		menu: { load: async () => tree },
		showModal: (title, children) => { modal.replaceChildren(title, ...children); document.body.append(modal); },
		hideModal: () => modal.remove(),
		addNotification: () => {}
	};
	const baseSnap = () => ({
		board: { hostname: 'router', model: 'Test', release: { distribution: 'OpenWrt', version: '25.12', revision: 'r1' } },
		info: { uptime: 100 }, clients: [], radios: [], ports: [], wans: [], ifaces: [], wifaces: [],
		uplink: null, lan: { device: 'br-lan' }, netcfg: {}
	});
	const getSnap = opts.snap || baseSnap;
	const data = {
		loadOpt: async () => [], useStyles: async () => {}, load: async (polling) => { calls.push({ method: 'data.load', polling }); return getSnap(); },
		loadCss: opts.loadCss || (async () => {}), isp: async () => null, poll: (fn, interval) => polls.push(interval),
		info: async () => getSnap().info || {}, netLabel: s => s, fmtDuration: String, fmtRate: String, fmtMs: String,
		fmtBytes: n => `${n} B`, fmtMbit: String, DATETIME: {}, BAND: {},
		svgEl: (name, attrs) => E(name, attrs || {}), icon: () => E('span'),
		isLinkLocal: () => false, isULA: () => false, devImage: () => null, ispLogo: () => null,
		signalLevel: () => ({ tone: 'ok', word: 'Good' }), rrdPath: (h, d) => `/rrd/${h}/${d}`
	};
	const chart = {
		RANGES: { '1h': { label: '1H' }, '1d': { label: '1D' } },
		create: () => ({ tip: E('div'), legend: E('div'), node: E('div'), update() {}, hide() {} }),
		rrd: async () => null, spark() {}, sparkScroll() {}, labels: () => []
	};
	const latency = {
		GOOD: 50, status: async () => ({ targets: [] }),
		widget: () => ({ node: E('div'), bar: E('div'), load() {}, history: async () => null })
	};
	const cui = {
		store: () => null, icon: () => E('span'), glyph: () => E('span'),
		kv: rows => E('div', {}, rows.filter(r => r && r[1] != null && r[1] !== '').map(([k, v]) => E('div', { class: 'u-kv' }, [E('span', {}, [k]), E('span', {}, [v])]))),
		cap: () => E('div'), Panel: function () { this.open = () => {}; this.close = () => {}; },
		section: (title, body) => E('section', {}, [title || '', body])
	};
	const env = {
		view: { extend: obj => obj }, poll: {}, rpc, dom: { content }, ui, uci: { get_first: () => null, sections: () => [] },
		data, cui, chart, latency,
		dashw: { period: () => null, tooltip: () => '', box: (title, body, extra, cls) => E('section', { class: cls || '' }, body), draw() {}, customize() {}, layout: () => [], names: () => ({}) },
		dnsActivity: { snapshot: async () => null }, storage: { prompt() {} }, nlbw, E,
		_: s => s, L, window, document, location: { href: '' }
	};
	const view = Function(...Object.keys(env), source('view/cortex/dashboard.js'))(...Object.values(env));
	const loaded = await view.load();
	const root = view.render(loaded);
	await tick(15);
	return { window, document, view, root, modal, calls, polls, ui, nlbw };
}

const snapWith = clients => () => ({
	board: { hostname: 'router', model: 'Test', release: { distribution: 'OpenWrt', version: '25.12', revision: 'r1' } },
	info: { uptime: 100 }, clients, radios: [], ports: [], wans: [], ifaces: [], wifaces: [],
	uplink: null, lan: { device: 'br-lan' }, netcfg: {}
});
const client = (extra = {}) => Object.assign({ mac: 'AA:BB:CC:DD:EE:FF', display: 'Laptop', online: true, kind: 'laptop',
	ipaddrs: [], rx_bytes: null, tx_bytes: null }, extra);

test('Dashboard Data Usage distinguishes missing packages, stopped data, valid zeroes and permission denial', async () => {
	let ctx = await setupDashboard({
		missing: { activity: ['nlbwmon', 'luci-app-nlbwmon'] },
		snap: snapWith([client()])
	});
	assert.equal(ctx.view.usageEl.textContent, 'Not installed');
	assert.match(ctx.view.usageEl.getAttribute('data-tip'), /nlbwmon/);
	assert.equal(ctx.view.usageEl.getAttribute('href'), '/luci/admin/settings/management');
	assert.equal(rpcCalls(ctx, 'dependencies').length, 1);
	assert.equal(rpcCalls(ctx, 'feature_review').length, 0);
	assert.deepEqual(ctx.polls, [3, 30, 60, 120, 20, 300]);
	assert.equal(ctx.view.liveEl.textContent, '-', 'live throughput row remains');

	ctx = await setupDashboard({ missing: {}, snap: snapWith([client()]), exec: args => args[0] === 'periods' ? { periods: [] } : null });
	assert.equal(ctx.view.usageEl.textContent, '-');
	assert.match(ctx.view.usageEl.getAttribute('data-tip'), /nlbwmon is installed but has not recorded traffic data yet/);
	assert.doesNotMatch(ctx.view.usageEl.getAttribute('data-tip'), /not installed/i);
	assert.equal(rpcCalls(ctx, 'feature_review').length, 0);

	ctx = await setupDashboard({ missing: {}, snap: snapWith([client({ rx_bytes: 0, tx_bytes: 0 })]), exec: args => args[0] === 'periods' ? { periods: [] } : { columns: ['proto', 'port', 'rx_bytes', 'tx_bytes'], data: [] } });
	assert.equal(ctx.view.usageEl.textContent, '0 B');
	assert.match(ctx.view.usageEl.getAttribute('data-tip'), /nlbwmon/);

	ctx = await setupDashboard({ missing: {}, snap: snapWith([client()]), exec: args => {
		if (args[0] === 'periods') return { periods: [] };
		throw new Error('Permission denied');
	} });
	await wait(10);
	await tick();
	assert.equal(ctx.view.usageEl.textContent, '-');
	assert.match(ctx.view.usageEl.getAttribute('data-tip'), /not available for this account/);
	assert.doesNotMatch(ctx.view.usageEl.getAttribute('data-tip'), /not installed/i);
});

test('Dashboard Data Usage offers install via review/apply/job and refreshes data', async () => {
	let installed = false, jobCalls = 0, release;
	const jobWait = new Promise(resolve => { release = resolve; });
	const ctx = await setupDashboard({
		missing: { activity: ['nlbwmon', 'luci-app-nlbwmon'] },
		snap: () => snapWith([client(installed ? { rx_bytes: 0, tx_bytes: 0 } : {})])(),
		dependencies: async () => ({ missing: { activity: installed ? [] : ['nlbwmon', 'luci-app-nlbwmon'] } }),
		exec: args => {
			if (args[0] === 'periods') return { periods: [] };
			if (!installed) return null;
			return { columns: ['proto', 'port', 'rx_bytes', 'tx_bytes'], data: [['TCP', 443, 0, 0]] };
		},
		feature_apply: async () => ({ ok: true, accepted: true, job: { id: 'job-1' } }),
		job_status: async id => {
			jobCalls++;
			if (jobCalls === 1) return { ok: true, job: { id, done: false, message: 'Installing nlbwmon…' } };
			return jobWait;
		}
	});
	ctx.view.jobPollMs = 0;
	assert.equal(ctx.view.usageEl.textContent, 'Not installed');
	assert.equal(rpcCalls(ctx, 'dependencies').length, 1);

	ctx.view.usageEl.click();
	await tick();
	assert.equal(rpcCalls(ctx, 'feature_review').length, 1);
	assert.equal(rpcCalls(ctx, 'feature_review')[0].args[0], 'activity');
	assert.match(ctx.modal.textContent, /Install bandwidth monitor packages\?/);
	assert.equal(rpcCalls(ctx, 'feature_apply').length, 0);

	button(ctx.modal, 'Install').click();
	await wait(5);
	await tick();
	assert.equal(rpcCalls(ctx, 'feature_apply').length, 1);
	assert.deepEqual(rpcCalls(ctx, 'feature_apply')[0].args, ['activity', true]);
	assert.equal(rpcCalls(ctx, 'job_status').length, 2);
	assert.match(ctx.modal.textContent, /Installing nlbwmon…/);

	installed = true;
	release({ ok: true, job: { id: 'job-1', done: true, ok: true } });
	await wait(5);
	await tick(25);
	assert.equal(rpcCalls(ctx, 'dependencies').length, 2);
	assert.equal(execCalls(ctx, 'periods').length, 2);
	assert.equal(execCalls(ctx, 'download').length, 2);
	assert.equal(ctx.modal.isConnected, false);
	assert.equal(ctx.view.usageEl.textContent, '0 B');
});

test('Dashboard read-only Data Usage links to Management without an install offer', async () => {
	const ctx = await setupDashboard({
		missing: { activity: ['nlbwmon', 'luci-app-nlbwmon'] },
		readOnly: true,
		snap: snapWith([client()])
	});
	assert.equal(ctx.view.usageEl.textContent, 'Not installed');
	assert.equal(ctx.view.usageEl.getAttribute('href'), '/luci/admin/settings/management');
	await ctx.view.reviewFeatureInstall();
	await tick();
	assert.equal(rpcCalls(ctx, 'feature_review').length, 0);
	assert.equal(ctx.modal.isConnected, false);
});

test('Dashboard install failure keeps the reason and does not claim success', async () => {
	const ctx = await setupDashboard({
		missing: { activity: ['nlbwmon', 'luci-app-nlbwmon'] },
		snap: snapWith([client()]),
		feature_apply: async () => ({ ok: false, error: 'install_failed', reason: 'Package feed is unreachable.', blockers: [] })
	});
	ctx.view.usageEl.click();
	await tick();
	button(ctx.modal, 'Install').click();
	await tick(12);
	assert.match(ctx.modal.textContent, /Package feed is unreachable\./);
	assert.doesNotMatch(ctx.modal.textContent, /Packages installed|installed\./i);
	assert.equal(rpcCalls(ctx, 'dependencies').length, 1);
});

test('Bandwidth monitor reads retry a refusal before reporting it as denied', async () => {
	let calls = 0;
	const flaky = loadNlbw({ declare: () => async () => ({}) }, { exec_direct: async () => {
		if (++calls == 1) throw new Error('Forbidden');
		return { columns: [], data: [] };
	} }, {});
	const ok = await flaky.runState([ 'periods' ], 1000, 1);
	assert.equal(ok.ok, true);
	assert.equal(calls, 2);

	calls = 0;
	const refused = loadNlbw({ declare: () => async () => ({}) }, { exec_direct: async () => { calls++; throw new Error('Forbidden'); } }, {});
	const res = await refused.runState([ 'periods' ], 1000, 1);
	assert.equal(res.denied, true);
	assert.equal(calls, 2);
});

test('Protocols names distinguish denied, absent, empty and valid files', async () => {
	const make = read => loadNlbw({ declare: () => async () => ({}) }, { exec_direct: async () => null, read }, { resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback) });
	let nlbw = make(async () => { throw new Error('Access denied'); });
	let names = await nlbw.names();
	assert.equal(names.state, 'denied');
	assert.equal(names.denied, true);
	assert.deepEqual(Object.keys(names), []);
	assert.equal((await nlbw.namesState()).state, 'denied');

	nlbw = make(async () => { throw new Error('ENOENT: no such file or directory'); });
	assert.equal((await nlbw.names()).state, 'absent');
	assert.equal((await nlbw.namesState()).absent, true);

	nlbw = make(async () => '');
	names = await nlbw.names();
	assert.equal(names.state, 'empty');
	assert.equal((await nlbw.namesState()).ok, true);
	assert.equal((await nlbw.namesState()).denied, false);

	nlbw = make(async () => '6 443 HTTPS\n');
	names = await nlbw.names();
	assert.equal(names.state, 'ok');
	assert.equal(names['6 443'], 'HTTPS');
});

test('Insights distinguishes missing helper and unavailable data from stopped service', async () => {
	let ctx = await setupInsights({
		missing: {},
		exec: args => {
			if (args[0] === 'periods') return { periods: [] };
			throw new Error('No such file or directory');
		}
	});
	assert.match(ctx.root.textContent, /Traffic accounting is not installed/);
	assert.match(ctx.root.textContent, /helper is missing/);
	assert.doesNotMatch(ctx.root.textContent, /not collecting data/);

	ctx = await setupInsights({
		missing: {},
		exec: args => {
			if (args[0] === 'periods') return { periods: [] };
			throw new Error('I/O error');
		}
	});
	assert.match(ctx.root.textContent, /Traffic accounting is unavailable/);
	assert.doesNotMatch(ctx.root.textContent, /not collecting data|not installed/i);
});

test('Feature install polling retries transient job_status failures but not not_found or invalid ids', async () => {
	let statusCalls = 0;
	const ctx = await setupInsights({
		feature_apply: async () => ({ ok: true, accepted: true, job: { id: 'job-1' } }),
		job_status: async id => {
			statusCalls++;
			if (statusCalls <= 2) throw new Error('RPC unavailable during reload');
			return { ok: true, job: { id, done: true, ok: true } };
		}
	});
	const ok = await ctx.nlbw.applyFeature('activity', { pollMs: 0 });
	assert.equal(ok.ok, true);
	assert.equal(statusCalls, 3);

	for (const error of ['not_found', 'invalid_id']) {
		let calls = 0;
		const c = await setupInsights({
			feature_apply: async () => ({ ok: true, accepted: true, job: { id: 'job-2' } }),
			job_status: async () => { calls++; return { ok: false, done: true, error, reason: `No job (${error}).` }; }
		});
		const res = await c.nlbw.applyFeature('activity', { pollMs: 0 });
		assert.equal(res.ok, false);
		assert.equal(calls, 1);
		assert.match(res.reason, new RegExp(error));
	}
});

test('Dashboard real load/render maps CSS, dependencies and speedtest to the right arguments', async () => {
	let speedLoaded = false, cssCalled = false;
	const ctx = await setupDashboard({
		missing: { activity: ['nlbwmon', 'luci-app-nlbwmon'] },
		snap: snapWith([client()]),
		loadCss: async () => { cssCalled = true; return 'dash.css'; },
		modules: {
			'cortex.speedtest': { widget: () => ({ load() { speedLoaded = true; } }) }
		}
	});
	assert.equal(cssCalled, true);
	assert.equal(speedLoaded, true);
	assert.equal(ctx.view.deps.ok, true);
	assert.deepEqual(ctx.view.deps.missing.activity, ['nlbwmon', 'luci-app-nlbwmon']);
	assert.equal(ctx.view.usageEl.textContent, 'Not installed');
	assert.ok(ctx.view.chart && ctx.view.chart.node, 'throughput chart remains mounted');
	assert.equal(ctx.view.liveEl.textContent, '-');
});

test('Dashboard Data Usage distinguishes missing helper and unavailable data from stopped service', async () => {
	let ctx = await setupDashboard({ missing: {}, snap: snapWith([client()]), exec: args => {
		if (args[0] === 'periods') return { periods: [] };
		throw new Error('No such file or directory');
	} });
	assert.equal(ctx.view.usageEl.textContent, 'Not installed');
	assert.match(ctx.view.usageEl.getAttribute('data-tip'), /helper is missing/);
	assert.equal(ctx.view.usageEl.getAttribute('href'), '/luci/admin/settings/management');

	ctx = await setupDashboard({ missing: {}, snap: snapWith([client()]), exec: args => {
		if (args[0] === 'periods') return { periods: [] };
		throw new Error('I/O error');
	} });
	assert.equal(ctx.view.usageEl.textContent, '-');
	assert.match(ctx.view.usageEl.getAttribute('data-tip'), /unavailable/);
});

test('Application widget uses accurate bandwidth monitor wording for each state', () => {
	const { window, document, E, content } = makeDom();
	const env = {
		baseclass: { extend: obj => obj }, E, _: s => s, L: { url: s => s },
		dom: { content }, window, document,
		rpc: { declare: () => async () => ({}) },
		data: { BAND: {}, svgEl: (name, attrs) => E(name, attrs || {}) },
		cui: { icon: () => E('span'), store: () => ['traffic'] },
		recognition: {}, dnsActivity: {}
	};
	const widgets = Function(...Object.keys(env), source('cortex/dashw.js'))(...Object.values(env));
	const render = extra => {
		const box = E('div');
		widgets.draw(Object.assign({ snap: { clients: [], radios: [] }, widgets: box, apps: null }, extra));
		return box.textContent;
	};
	assert.match(render({ nlbwMissing: ['nlbwmon', 'luci-app-nlbwmon'] }), /Bandwidth monitor packages are not installed/);
	assert.match(render({ nlbwMissing: [], nlbwRun: { ok: false, denied: false } }), /No bandwidth monitor data yet/);
	assert.doesNotMatch(render({ nlbwMissing: [], nlbwRun: { ok: false, denied: false } }), /not running|not installed/);
	assert.match(render({ nlbwMissing: [], nlbwRun: { ok: false, denied: true } }), /not available for this account/);
	assert.match(render({ nlbwMissing: [], nlbwRun: { ok: false, denied: false, absent: true } }), /Traffic accounting is not installed/);
	assert.match(render({ nlbwMissing: [], nlbwRun: { ok: false, denied: false, error: 'I/O error' } }), /Traffic accounting is unavailable/);
});

test('Insights shows clients without vendor information and omits throughput', async () => {
	const ctx = await setupInsights({
		store: key => key === 'cortex.ins.mode' ? 'clients' : null,
		exec: args => args[0] === 'download' ? {
			columns: ['mac', 'proto', 'port', 'conns', 'rx_bytes', 'tx_bytes'],
			data: [['AA:BB:CC:DD:EE:FF', 6, 443, 1, 123, 10]]
		} : { periods: [] }
	});
	assert.equal(ctx.view.table.rows[0].name, 'Laptop');
	assert.doesNotMatch(ctx.root.textContent, /Throughput|Internet Activity|chart range/);
	assert.equal(ctx.chart.updates.length, 0);
});

test('Live connections render client art and country names and skip nonpublic lookups', async () => {
	const ctx = await setupInsights({
		getConntrackList: async () => ({ result: ['1.1.1.1', '10.1.1.1', 'ff02::4150', '239.1.2.3'].map(dst => ({ src: '192.168.1.5', dst })) }),
		lookup: async () => ({ countries: { '1.1.1.1': 'AU' }, providers: { '1.1.1.1': 'Cloudflare' } })
	});
	ctx.view.analytics = { geoip: true };
	ctx.view.regionModule = { regionName: code => code === 'AU' ? 'Australia' : code };
	await ctx.view.fetchFlows();
	assert.deepEqual(rpcCalls(ctx, 'lookup').at(-1).args[0], ['1.1.1.1']);
	assert.deepEqual(ctx.view.live.map(r => r.country), ['Australia', 'Private network', 'Multicast', 'Multicast']);
	assert.equal(ctx.root.querySelector('.ew-conn-art').textContent, 'Laptop');
	assert.match(ctx.root.textContent, /Australia/);
	assert.equal(ctx.root.querySelector('.ew-conn-provider .u-service').title, 'Cloudflare');
	assert.equal(ctx.root.querySelector('.ew-conn-c-country .u-country-flag').textContent, '🇦🇺');
	assert.equal(ctx.root.querySelector('.ew-conn-ip').textContent, '1.1.1.1');
});
