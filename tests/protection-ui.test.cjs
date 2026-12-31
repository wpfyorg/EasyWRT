const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const source = require('node:fs').readFileSync(require.resolve('../overlay/www/luci-static/resources/view/cortex/set/protection.js'), 'utf8');

const activity = require('node:fs').readFileSync(require.resolve('../overlay/www/luci-static/resources/cortex/activity.js'), 'utf8');
const tick = () => new Promise(setImmediate);

async function panel(overrides = {}, info = { profile: "adguardhome" }, usage = null, options = {}) {
	const state = {
		protection: true, filtering: true, domains: [], allowed: ['allowed.example'],
		stats: { queries: 20, blocked: 6 },
		blocks: Array.from({ length: 6 }, () => ({ domain: 'ad.example', client: 'TV', rule: '||ad.example^', reason: 'Filtered', filter: 'Ads' })),
		lists: [{ name: 'Ads', url: 'list:42', enabled: true, count: 42 }],
		clients: [{ name: 'TV', ids: ['192.0.2.1'], global: true, paused: false }], ...overrides
	};
	const writes = [], serviceCalls = [], featureCalls = [], prompts = [], dialog = E('div');
	const defaultService = info?.profile === 'none' || info?.installed === false
		? { ok: true, ownership: { mode: 'none' }, installed: false, ready: false, setup: true, snapshots: [] }
		: { ok: true, ownership: { mode: 'external' }, installed: true, ready: info?.running !== false, setup: false, snapshots: [] };
	const ui = {
		showModal(title, children) { dialog.children = [title, ...children]; },
		hideModal() { dialog.children = []; }
	};
	if (options.readOnly !== undefined) {
		ui.menu = { load: async () => ({ children: { admin: { children: { settings: { children: {
			protection: { satisfied: true, readonly: options.readOnly === true }
		} } } } } }) };
	}
	const window = { location: { hostname: '192.168.1.1' }, isSecureContext: true,
		confirm: text => { prompts.push(text); return true; },
		setTimeout: fn => setImmediate(fn), clearTimeout: () => {} };
	function E(tag, attrs = {}, children = []) {
		const node = { tag, attrs, children, value: attrs.value || '', select() {}, appendChild(item) { children.push(item); } };
		Object.defineProperty(node, 'textContent', {
			get() { return (children || []).filter(x => typeof x === 'string').join(' '); },
			set(v) { children.splice(0, children.length, String(v)); }
		});
		return node;
	}
	const handlers = {
		engine: async () => info,
		toggle: async (...args) => { writes.push(args); return { ok: true }; },
		pair: async (...args) => { writes.push(args); return { ok: true }; },
		unpair: async (...args) => { writes.push(args); return { ok: true }; },
		snapshot: async (user, password) => user === 'admin' && password === 'secret' ? { ...state, error: null, protection: true } : state,
		configure: async (...args) => { writes.push(args); return { ok: true }; },
		adguard_service_state: async (...args) => {
			serviceCalls.push(['state', ...args]);
			if (options.service !== undefined) return typeof options.service === 'function' ? options.service(...args) : options.service;
			return defaultService;
		},
		adguard_service_review: async (...args) => {
			serviceCalls.push(['review', ...args]);
			if (options.review) return typeof options.review === 'function' ? options.review(...args) : options.review;
			return { ok: true, can_apply: true, blockers: [], warnings: [], steps: [] };
		},
		adguard_service_apply: async (...args) => {
			serviceCalls.push(['apply', ...args]);
			if (options.apply) return typeof options.apply === 'function' ? options.apply(...args) : options.apply;
			return { ok: true, accepted: true, job: { id: 'job-1', done: false } };
		},
		adguard_job_status: async (id) => {
			serviceCalls.push(['job_status', id]);
			if (options.job_status) return typeof options.job_status === 'function' ? options.job_status(id) : options.job_status;
			return { id, done: true, ok: true, steps: [] };
		},
		dependencies: async (...args) => {
			featureCalls.push(['dependencies', ...args]);
			if (options.dependencies !== undefined) return typeof options.dependencies === 'function' ? options.dependencies(...args) : options.dependencies;
			return { missing: {} };
		},
		feature_review: async (...args) => {
			featureCalls.push(['review', ...args]);
			if (options.feature_review) return typeof options.feature_review === 'function' ? options.feature_review(...args) : options.feature_review;
			return { ok: true, can_apply: true, missing: [], packages: [], blockers: [], warnings: [], steps: [] };
		},
		feature_apply: async (...args) => {
			featureCalls.push(['apply', ...args]);
			if (options.feature_apply) return typeof options.feature_apply === 'function' ? options.feature_apply(...args) : options.feature_apply;
			return { ok: true, accepted: true, job: { id: 'feature-job-1', done: false } };
		},
		job_status: async (id) => {
			featureCalls.push(['job_status', id]);
			if (options.feature_job_status) return typeof options.feature_job_status === 'function' ? options.feature_job_status(id) : options.feature_job_status;
			return { id, done: true, ok: true, steps: [] };
		}
	};
	const view = vm.runInNewContext(`String.prototype.format = function(...args) { return this.replace(/%[ds]/g, () => args.shift()); }; (function(){${source}})()`, {
		window, URL, E, ui, fs: { exec_direct: async () => { throw new Error('direct exec must not be called'); } },
		recognition: { app: () => '', device: () => '' }, cui: { icon: () => '', client: () => '' },
		network: { load: async () => ({ clients: [{ display: 'Laptop', online: true, rx_bytes: 80 }] }), fmtBytes: n => n + " B" },
		dnsActivity: { ...Function('baseclass', 'rpc', 'E', '_', activity)({ extend: x => x }, { declare() {} }, E, x => x), snapshot: async () => usage },
		_: x => x, view: { extend: x => x },
		dom: { content(node, items) { node.children.splice(0, node.children.length, ...items); } },
		set: { box: (title, icon, items) => E('section', {}, [title, ...items]), status: (_, text) => text, openModal: (...args) => ui.showModal(...args) },
		rpc: { declare: ({ method }) => handlers[method] || (async (...args) => { writes.push(args); return { ok: true }; }) }
	});
	const root = view.render();
	await tick();
	await tick();
	function walk(node) { return [node, ...(node.children || []).flatMap(walk)]; }
	const nodes = () => [...walk(root), ...walk(dialog)];
	const input = placeholder => nodes().find(n => n.attrs?.placeholder === placeholder);
	const click = (title, index = 0) => nodes().filter(n => n.tag === 'button' && n.children[0] === title)[index].attrs.click();
	const applies = () => serviceCalls.filter(c => c[0] === 'apply');
	const reviews = () => serviceCalls.filter(c => c[0] === 'review');
	const statusText = () => nodes().filter(n => n.attrs?.role === 'status').map(n => (n.children || []).join('')).join(' ');
	return { window, nodes, click, input, writes, serviceCalls, featureCalls, applies, reviews, statusText, prompts, root, dialog };
}

async function domPanel(options = {}) {
	const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/protection' });
	const { document } = window;
	window.String.prototype.format = function (...args) { return this.replace(/%[ds]/g, () => args.shift()); };
	window.HTMLElement.prototype.scrollIntoView = () => {};
	const calls = { engine: 0, snapshot: 0, services: 0 }, writes = [], dialog = document.createElement('div');
	function E(tag, attrs = {}, children = []) {
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (typeof val === 'function') el.addEventListener(key, val);
			else if (val != null && val !== false) el.setAttribute(key, String(val));
		}
		for (const item of [children].flat(Infinity).filter(x => x != null && x !== false && x !== ''))
			el.append(item instanceof window.Node ? item : document.createTextNode(String(item)));
		return el;
	}
	const tree = { children: { admin: { children: { settings: { children: {
		protection: { satisfied: true, readonly: options.readOnly === true }
	} } } } } };
	const handlers = {
		engine: async () => { calls.engine++; return options.engine || { profile: 'adguardhome', installed: true, running: true }; },
		snapshot: async () => {
			calls.snapshot++;
			if (options.snapshot) return options.snapshot();
			return { protection: true, filtering: true, domains: [], allowed: [], stats: { queries: 0, blocked: 0 }, blocks: [], lists: [], clients: [] };
		},
		services: async () => { calls.services++; return options.services; },
		configure: async (...args) => { writes.push(args.slice(2)); return { ok: true }; },
		adguard_service_state: async () => ({ ok: true, ownership: { mode: 'managed', origin: 'new' }, installed: true, ready: true, setup: false, snapshots: [] }),
		dependencies: async () => options.dependencies || { missing: {} },
		adguard_job_status: async (id) => ({ id, done: true, ok: true, steps: [] }),
		job_status: async (id) => ({ id, done: true, ok: true, steps: [] }),
		feature_review: async () => ({ ok: true, can_apply: true, missing: [], packages: [], blockers: [], warnings: [], steps: [] }),
		feature_apply: async () => ({ ok: true, applied: true })
	};
	const env = {
		window, URL, E,
		ui: { menu: { load: async () => tree },
			showModal(title, children) { dialog.replaceChildren(E('h4', {}, [title]), ...children.filter(Boolean)); },
			hideModal() { dialog.replaceChildren(); } },
		recognition: { app: () => '', device: () => '' }, cui: { icon: () => '', client: () => '' },
		network: { load: async () => ({ clients: [] }), fmtBytes: n => n + ' B' },
		dnsActivity: { guardTotals: () => ({}), message: () => '', share: () => null, snapshot: async () => null },
		_: x => x, view: { extend: x => x },
		dom: { content(node, items) {
			node.replaceChildren(...[items].flat(Infinity).filter(x => x != null && x !== false && x !== '')
				.map(x => x instanceof window.Node ? x : document.createTextNode(String(x))));
		} },
		set: { box: (title, icon, items) => E('section', {}, [E('h3', {}, [title]), ...(items || [])]), status: (_, text) => text, openModal: (...args) => env.ui.showModal(...args) },
		rpc: { declare: ({ method }) => handlers[method] || (async () => ({ ok: true })) }
	};
	const view = vm.runInNewContext(`String.prototype.format = function(...args) { return this.replace(/%[ds]/g, () => args.shift()); }; (function(){${source}})()`, env);
	const root = view.render();
	document.body.append(root, dialog);
	await tick(); await tick();
	return { window, document, root, calls, writes, dialog };
}

test('lightweight protection uses logged totals and confirms before toggling', async () => {
	const p = await panel({}, { profile: 'adblock-fast', enabled: false, available: true },
		{ available: true, source: 'dnsmasq', total: 123, apps: [{ name: 'Music', queries: 50 }] });
	for (const text of ['Top apps', 'Top devices', 'DNS queries', 'Blocked', 'Music', '123', 'Laptop', '80 B', '—'])
		assert.ok(p.nodes().includes(text));
	await p.click('Turn on');
	assert.deepEqual(p.writes, [[true]]);
	assert.equal(p.prompts.length, 1);
});

test('both encrypted resolver profiles use the adblock-fast switch', async () => {
	for (const profile of ['dnsproxy', 'https-dns-proxy']) {
		const p = await panel({}, { profile, enabled: true, available: true });
		await p.click('Turn off');
		assert.deepEqual(p.writes, [[false]]);
		assert.match(p.prompts[0], /Pause blocking/);
	}
});

test('missing and protected installs show distinct opt-in actions', async () => {
	const missing = await panel({}, { profile: 'none', installed: false });
	await missing.click('Install AdGuard Home');
	await missing.click('Cancel');
	assert.equal(missing.applies().length, 0);
	await missing.click('Install AdGuard Home');
	await missing.click('Install');
	assert.equal(JSON.stringify(missing.reviews()[0].slice(1)), JSON.stringify(['install', 'managed', {}]));
	assert.equal(JSON.stringify(missing.applies().map(c => c.slice(1))), JSON.stringify([['install', 'managed', {}, true]]));
	assert.deepEqual(missing.serviceCalls.filter(c => c[0] === 'job_status'), [['job_status', 'job-1']]);

	const p = await panel({ error: 'auth', protection: null }, { profile: 'adguardhome', running: true, configured: true });
	assert.ok(!p.nodes().includes('Top devices'));
	await p.click('Import and manage');
	await p.click('Cancel');
	assert.equal(p.applies().length, 0);
	await p.click('Import and manage');
	await p.click('Import and manage', 1);
	assert.equal(JSON.stringify(p.reviews()[0].slice(1)), JSON.stringify(['import', 'import', {}]));
	assert.equal(JSON.stringify(p.applies().map(c => c.slice(1))), JSON.stringify([['import', 'import', {}, true]]));
});

test('setup, unreachable and saved connections never request a password', async () => {
	const stopped = await panel({}, { profile: 'adguardhome', running: false });
	assert.ok(stopped.nodes().includes('AdGuard Home is stopped'));
	assert.equal(stopped.input('Password'), undefined);
	for (const error of ['setup', 'listener', 'offline']) {
		const p = await panel({ error, protection: null });
		assert.equal(p.input('Password'), undefined);
		assert.ok(!p.nodes().includes('Top apps'));
		assert.equal(p.nodes().some(n => n.attrs?.href === 'http://192.168.1.1:3000/install.html'), error === 'setup');
		assert.equal(p.writes.length, 0);
		assert.equal(p.applies().length, 0);
	}
	const p = await panel({}, { profile: 'adguardhome', saved: true, managed: false }, null,
		{ service: { ok: true, ownership: { mode: 'connected' }, installed: true, ready: true, setup: false } });
	assert.equal(p.input('Password'), undefined);
	await p.click('Disconnect EasyWRT');
	await p.click('Disconnect');
	assert.equal(JSON.stringify(p.applies().map(c => c.slice(1))), JSON.stringify([['disconnect', null, {}, true]]));

	const stale = await panel({ error: 'auth', protection: null }, { profile: 'adguardhome', saved: true });
	assert.ok(stale.nodes().includes('Saved login no longer works'));
	assert.equal(stale.input('Password'), undefined);
	await stale.click('Forget saved login');
	await stale.click('Forget login');
	assert.equal(JSON.stringify(stale.applies().map(c => c.slice(1))), JSON.stringify([['disconnect', null, {}, true]]));
});

test('stopped or missing daemon can still disconnect safely through the lifecycle action', async () => {
	for (const info of [
		{ profile: 'adguardhome', installed: true, running: false, saved: true, managed: false },
		{ profile: 'none', installed: false, running: false, saved: true, managed: false }
	]) {
		const p = await panel({}, info, null, { service: { ok: true, ownership: { mode: 'connected' }, installed: info.installed, ready: false, setup: false } });
		await p.click('Disconnect EasyWRT');
		await p.click('Disconnect');
		assert.equal(JSON.stringify(p.applies().map(c => c.slice(1))), JSON.stringify([['disconnect', null, {}, true]]));
	}
});

test('reconnect after reinstall distinguishes a running service from a disconnected integration', async () => {
	const p = await panel({ error: 'auth', protection: null },
		{ profile: 'adguardhome', installed: true, running: true, saved: false, managed: false, available: false, enabled: null, configured: true });
	const text = p.nodes().filter(n => typeof n === 'string').join(' ');
	assert.match(text, /AdGuard Home is running on this router, but EasyWRT isn.t connected to it/);
	assert.ok(!p.nodes().includes('Saved login no longer works'));
	assert.ok(!p.nodes().includes('AdGuard Home is stopped'));
	assert.ok(!p.nodes().some(n => n.tag === 'button' && n.children[0] === 'Install AdGuard Home'));
	assert.ok(p.nodes().some(n => n.tag === 'button' && n.children[0] === 'Import and manage'));
	assert.ok(p.nodes().includes('Connect only'));
	assert.equal(p.writes.length, 0);
	assert.equal(p.applies().length, 0);
	p.input('Username').value = 'admin';
	p.input('Password').value = 'secret';
	await p.click('Sign in once');
	assert.ok(p.nodes().includes('DNS queries'));
	assert.ok(p.nodes().includes('Signed in for this page only.'));
	assert.equal(p.writes.length, 0);
	assert.equal(p.applies().length, 0);
	await p.click('Clear login');
	assert.match(p.nodes().filter(n => typeof n === 'string').join(' '), /but EasyWRT isn.t connected/);
	assert.equal(p.writes.length, 0);
});

test('one-time sign-in can be cleared without saving credentials', async () => {
	const p = await panel({ error: 'auth', protection: null });
	p.input('Username').value = 'admin';
	p.input('Password').value = 'secret';
	await p.click('Sign in once');
	assert.ok(p.nodes().includes('DNS queries'));
	await p.click('Clear login');
	assert.equal(p.input('Password').value, '');
	assert.deepEqual(p.writes, []);
	assert.equal(p.applies().length, 0);
});

test('AdGuard client counts and saved login pairing stay connect-only', async () => {
	const p = await panel({ topClients: [{ name: '127.0.0.1', queries: 90 }, { name: '::1', queries: 70 }, { name: 'Office', queries: 18 }] });
	assert.ok(p.nodes().includes('Office'));
	assert.ok(!p.nodes().includes('127.0.0.1') && !p.nodes().includes('::1'), 'the router itself is not a top device');
	assert.ok(p.nodes().includes('18'));
	const auth = await panel({ error: 'auth', protection: null });
	auth.input('Username').value = 'admin';
	auth.input('Password').value = 'secret';
	await auth.click('Save login on router');
	assert.deepEqual(auth.writes, [['admin', 'secret']]);
	assert.equal(auth.applies().length, 0);
	assert.equal(auth.input('Password').value, '');
});

test('blocked service review reports the router reason and never calls service_apply', async () => {
	const reason = 'Existing AdGuard Home service or configuration found. Choose Import and manage or Connect only.';
	const p = await panel({ error: 'auth', protection: null },
		{ profile: 'adguardhome', installed: true, running: true, saved: false },
		null, { review: { ok: false, can_apply: false, reason, blockers: [reason], warnings: [], steps: [] } });
	await p.click('Import and manage');
	assert.equal(p.reviews().length, 1);
	assert.equal(p.applies().length, 0);
	assert.match(p.statusText(), /Existing AdGuard Home service or configuration found/);
	assert.equal(p.nodes().some(n => n.attrs?.class === 'ew-guard-modal'), false);
});

test('failed and partial service jobs show honest copy and leave no fake success', async () => {
	const partial = await panel({ error: 'auth', protection: null },
		{ profile: 'adguardhome', installed: true, running: true, saved: false },
		null, {
			apply: { ok: true, accepted: true, job: { id: 'job-p', done: false } },
			job_status: { id: 'job-p', done: true, ok: false, partial: true, reason: 'DNS restore failed.', steps: [] }
		});
	await partial.click('Import and manage');
	await partial.click('Import and manage', 1);
	assert.match(partial.statusText(), /Only part of the change was applied\. DNS restore failed\./);

	const failed = await panel({}, { profile: 'none', installed: false }, null, {
		apply: { ok: true, accepted: true, job: { id: 'job-f', done: false } },
		job_status: { id: 'job-f', done: true, ok: false, error: 'package_manager', reason: 'The package manager could not install AdGuard Home.',
			steps: [{ action: 'package_install', ok: false, detail: 'Disk full.' }] }
	});
	await failed.click('Install AdGuard Home');
	await failed.click('Install');
	assert.match(failed.statusText(), /The package manager could not install AdGuard Home\./);
	assert.doesNotMatch(failed.statusText(), /installed|complete/i);

	const missing = await panel({}, { profile: 'none', installed: false }, null, {
		apply: { ok: true, accepted: true, job: { id: 'job-m', done: false } },
		job_status: { id: 'job-m', done: true, ok: false, error: 'not_found', reason: 'No matching job was found.' }
	});
	await missing.click('Install AdGuard Home');
	await missing.click('Install');
	assert.match(missing.statusText(), /No matching job was found\./);

	const broken = await panel({}, { profile: 'none', installed: false }, null, {
		apply: { ok: true, accepted: true, job: { id: 'job-e', done: false } },
		job_status: () => { throw new Error('rpc offline'); }
	});
	await broken.click('Install AdGuard Home');
	await broken.click('Install');
	assert.match(broken.statusText(), /Could not check whether the change finished\./);
});

test('service apply polls detached jobs with progress until terminal success', async () => {
	let polls = 0;
	const p = await panel({ error: 'auth', protection: null },
		{ profile: 'adguardhome', installed: true, running: true, saved: false },
		null, {
			apply: { ok: true, accepted: true, job: { id: 'job-9', done: false } },
			job_status: async (id) => {
				polls++;
				if (polls === 1) return { id, done: false, ok: null, steps: [{ action: 'record_ownership', detail: 'Recording ownership', status: 'running' }] };
				return { id, done: true, ok: true, steps: [] };
			}
		});
	await p.click('Import and manage');
	await p.click('Import and manage', 1);
	assert.equal(polls, 2);
	assert.ok(p.serviceCalls.some(c => c[0] === 'job_status' && c[1] === 'job-9'));
	assert.doesNotMatch(p.statusText(), /Only part|failed|did not/i);
});

test('read-only sessions hide protection mutation controls but keep read-only views', async () => {
	const p = await panel({}, { profile: 'adguardhome', running: true }, null, { readOnly: true });
	assert.match(p.statusText(), /Read-only access/);
	const buttons = p.nodes().filter(n => n.tag === 'button').map(n => n.children[0]);
	for (const label of ['Turn off', 'Turn on', 'Disable', 'Enable', 'Pause', 'Resume', 'Allow', 'Block', 'Remove',
		'Refresh lists', 'Replace upstreams', 'Save login on router', 'Disconnect EasyWRT', 'Forget saved login'])
		assert.ok(!buttons.includes(label), label);
	assert.ok(buttons.includes('Refresh'));
	assert.equal(p.applies().length, 0);
	assert.equal(p.reviews().length, 0);

	const disconnected = await panel({ error: 'auth', protection: null }, { profile: 'none', installed: false }, null, { readOnly: true });
	const labels = disconnected.nodes().filter(n => n.tag === 'button').map(n => n.children[0]);
	assert.ok(!labels.includes('Install AdGuard Home'));
	assert.ok(!labels.includes('Import and manage'));
	assert.equal(disconnected.applies().length, 0);
});

test('totals lead the dashboard, with hourly history and source-specific shares', async () => {
	const hours = Array(24).fill(10);
	const p = await panel({
		stats: { queries: 240, blocked: 60, threats: 0, adult: null, history: { queries: hours, threats: hours.map(() => 0) } },
		topClients: [{ name: 'Desk', queries: 120 }]
	}, undefined, { available: true, total: 100, apps: [{ name: 'Music', queries: 33 }] });
	const nodes = p.nodes();
	assert.ok(nodes.indexOf('DNS queries') < nodes.indexOf('Top apps'));
	for (const item of ['Blocked ads', 'Blocked threats', 'Blocked adult websites', '25%', '50%', '33%', '0%', '—', 'AdGuard Home statistics · last 24 hours'])
		assert.ok(nodes.includes(item), item);
	assert.deepEqual(nodes.filter(n => n.attrs?.class === 'ew-spark').map(n => n.children.length), [24, 24]);
	const empty = await panel({ stats: { queries: 0, blocked: 0 }, blocks: [{ domain: null }] });
	assert.ok(empty.nodes().includes('Unknown domain'));
	assert.ok(!empty.nodes().some(n => n.attrs?.class === 'ew-spark' || /NaN|Infinity|last 24 hours/.test(n)));
});

test('block details, exceptions and manual device filtering require confirmation', async () => {
	const p = await panel();
	assert.equal(p.nodes().filter(n => n.tag === 'details' && n.attrs.class === 'ew-grow').length, 5);
	assert.ok(p.nodes().includes('Device details'));
	assert.ok(p.nodes().includes('No exact matches in recent blocks.'));
	const zoom = await panel({ blocks: [{ domain: 'ads.example', client: '192.0.2.1', filter: 'My list' }] });
	assert.ok(zoom.nodes().includes('ads.example · My list'));
	p.click('Show all details');
	assert.equal(p.nodes().filter(n => n.open).length, 6);
	assert.ok(p.nodes().includes('Rule: ||ad.example^'));
	await p.click('Allow');
	await p.click('Remove');
	await p.click('Pause');
	assert.deepEqual(p.writes.map(a => a.slice(2)), [['allow', 'ad.example'], ['unallow', 'allowed.example'], ['pause', 'TV']]);
	assert.match(p.prompts.at(-1), /manually/);
	const range = await panel({ clients: [{ name: 'LAN', ids: ['192.0.2.0/24'] }] });
	assert.ok(!range.nodes().includes('Pause'));
	const paused = await panel({ clients: [{ name: 'TV', paused: true }] });
	await paused.click('Resume');
	assert.deepEqual(paused.writes[0].slice(2), ['resume', 'TV']);
	assert.ok((await panel({ clients: [] })).nodes().some(n => typeof n === 'string' && n.includes('persistent client')));
});

test('list actions preserve opaque references and do not submit private URLs', async () => {
	const p = await panel();
	p.input('List name').value = 'New';
	p.input('Public HTTPS URL').value = 'https://user:secret@example.org/list';
	await p.click('Add list');
	assert.equal(p.prompts.length, 0);
	p.input('Public HTTPS URL').value = 'https://example.org/new';
	await p.click('Add list');
	assert.ok(p.nodes().includes('Active'));
	assert.ok(p.nodes().includes('Ads'));
	assert.ok(!p.nodes().some(n => n.attrs?.value === 'Ads'));
	await p.click('Rename');
	await p.click('Cancel');
	assert.equal(p.writes.length, 1);
	await p.click('Rename');
	p.nodes().find(n => n.attrs?.value === 'Ads').value = 'Renamed';
	await p.click('Save');
	await p.click('Disable', 1);
	await p.click('Remove', 1);
	await p.click('Refresh lists');
	assert.deepEqual(p.writes.map(a => a[2]), ['list_add', 'list_set', 'list_set', 'list_remove', 'list_refresh']);
	assert.deepEqual(JSON.parse(p.writes[1][3]), { name: 'Renamed', url: 'list:42', enabled: true });
	assert.equal(JSON.parse(p.writes[2][3]).enabled, false);
	assert.equal(p.prompts.length, 4);
	const inactive = await panel({ lists: [{ name: 'Off list', url: 'list:2', enabled: false, count: 0 }] });
	assert.ok(inactive.nodes().includes('Inactive'));
	await inactive.click('Enable');
	assert.equal(JSON.parse(inactive.writes[0][3]).enabled, true);
});

test('cancelled or insecure changes do not send credentials', async () => {
	const p = await panel({ error: 'auth', protection: null });
	p.input('Password').value = 'secret';
	p.window.isSecureContext = false;
	await p.click('Save login on router');
	assert.ok(!p.prompts.join('').includes('secret'));
	p.window.isSecureContext = true;
	p.window.confirm = () => false;
	await p.click('Save login on router');
	assert.equal(p.writes.length, 0);
});

const dialogButton = (p, title) => {
	const found = [];
	const walk = n => {
		if (!n || typeof n !== 'object') return;
		if (n.tag === 'button' && n.children?.[0] === title) found.push(n);
		for (const c of n.children || []) walk(c);
	};
	for (const c of p.dialog.children || []) walk(c);
	assert.ok(found[0], `dialog button ${title}`);
	return found[0].attrs.click();
};

test('saved login never proves ownership; managed and connected actions follow adguard_service_state', async () => {
	const savedExternal = await panel({}, { profile: 'adguardhome', saved: true, managed: true }, null,
		{ service: { ok: true, ownership: { mode: 'external' }, installed: true, ready: true, setup: false,
			detected: { config: true, saved_account: true }, account: { saved: true, managed: true } } });
	assert.ok(savedExternal.nodes().includes('Import and manage'));
	for (const label of ['Disconnect EasyWRT', 'Remove AdGuard Home', 'Purge data', 'Connect without managing', 'Forget saved login'])
		assert.equal(savedExternal.nodes().some(n => n.tag === 'button' && n.children[0] === label), false, label);
	assert.ok(savedExternal.serviceCalls.some(c => c[0] === 'state' && c.length === 1));
	await savedExternal.click('Import and manage');
	await tick();
	assert.equal(JSON.stringify(savedExternal.reviews()[0].slice(1)), JSON.stringify(['import', 'import', {}]));
	await dialogButton(savedExternal, 'Import and manage');
	await tick(); await tick();
	assert.equal(JSON.stringify(savedExternal.applies()[0].slice(1)), JSON.stringify(['import', 'import', {}, true]));

	const managed = await panel({}, { profile: 'adguardhome', saved: false, managed: false }, null,
		{ service: { ok: true, ownership: { mode: 'managed', origin: 'new' }, installed: true, ready: true, setup: false,
			snapshots: [{ id: 'snap-1', label: 'Before change' }] } });
	assert.ok(managed.nodes().includes('Remove AdGuard Home'));
	assert.ok(managed.nodes().includes('Purge data'));
	assert.ok(managed.nodes().includes('Restore'));
	assert.equal(managed.nodes().some(n => n.tag === 'button' && n.children[0] === 'Disconnect EasyWRT'), false);

	const connected = await panel({}, { profile: 'adguardhome', saved: false, managed: false }, null,
		{ service: { ok: true, ownership: { mode: 'connected' }, installed: true, ready: true, setup: false } });
	assert.ok(connected.nodes().includes('Disconnect EasyWRT'));
	for (const label of ['Remove AdGuard Home', 'Purge data', 'Restore'])
		assert.equal(connected.nodes().some(n => n.tag === 'button' && n.children[0] === label), false, label);
});

test('managed removal confirms fallback DNS through adguard_service_review and adguard_service_apply', async () => {
	let reviews = 0;
	const p = await panel({}, { profile: 'adguardhome', saved: true }, null, {
		service: { ok: true, ownership: { mode: 'managed', origin: 'import' }, installed: true, ready: true, setup: false },
		review: (action, choice, options) => {
			reviews++;
			if (action === 'remove' && !options.fallback)
				return { ok: false, can_apply: false, reason: 'This imported setup has no known previous DNS configuration. Verify a fallback resolver before removing.', blockers: ['This imported setup has no known previous DNS configuration. Verify a fallback resolver before removing.'] };
			return { ok: true, can_apply: true, blockers: [], warnings: [], steps: [] };
		}
	});
	await p.click('Remove AdGuard Home');
	await tick(); await tick();
	assert.equal(JSON.stringify(p.reviews().map(c => c.slice(1))), JSON.stringify([
		['remove', null, {}],
		['remove', null, { fallback: true }]
	]));
	assert.equal(p.applies().length, 0);
	assert.match(p.dialog.children[0], /fallback DNS/i);
	assert.match(p.nodes().filter(n => typeof n === 'string').join(' '), /verified fallback DNS resolver/);
	await dialogButton(p, 'Use fallback and remove');
	await tick(); await tick();
	assert.equal(JSON.stringify(p.applies().map(c => c.slice(1))), JSON.stringify([
		['remove', null, { fallback: true }, true]
	]));
	assert.deepEqual(p.serviceCalls.filter(c => c[0] === 'job_status'), [['job_status', 'job-1']]);
});

test('managed remove without fallback sends empty options; purge is separate and sends confirm_purge', async () => {
	const remove = await panel({}, { profile: 'adguardhome', saved: true }, null,
		{ service: { ok: true, ownership: { mode: 'managed', origin: 'new' }, installed: true, ready: true, setup: false } });
	await remove.click('Remove AdGuard Home');
	await tick();
	assert.equal(JSON.stringify(remove.reviews()[0].slice(1)), JSON.stringify(['remove', null, {}]));
	await dialogButton(remove, 'Remove');
	await tick(); await tick();
	assert.equal(JSON.stringify(remove.applies()[0].slice(1)), JSON.stringify(['remove', null, {}, true]));
	assert.ok(!JSON.stringify(remove.reviews()).includes('confirm_purge'));
	assert.ok(!JSON.stringify(remove.applies()).includes('confirm_purge'));

	const purge = await panel({}, { profile: 'adguardhome', saved: true }, null,
		{ service: { ok: true, ownership: { mode: 'managed', origin: 'new' }, installed: true, ready: true, setup: false } });
	await purge.click('Purge data');
	await tick();
	assert.equal(JSON.stringify(purge.reviews()[0].slice(1)), JSON.stringify(['purge', null, { confirm_purge: true }]));
	assert.match(purge.dialog.children[0], /Purge AdGuard Home data/);
	await dialogButton(purge, 'Purge data');
	await tick(); await tick();
	assert.equal(JSON.stringify(purge.applies()[0].slice(1)), JSON.stringify(['purge', null, { confirm_purge: true }, true]));
	assert.match(purge.statusText(), /AdGuard Home data purged\./);
});

test('managed restore offers snapshot choice and sends the selected snapshot id', async () => {
	const p = await panel({}, { profile: 'adguardhome', saved: true }, null, {
		service: { ok: true, ownership: { mode: 'managed', origin: 'new' }, installed: true, ready: true, setup: false,
			snapshots: [{ id: 'snap-a', label: 'First backup' }, { id: 'snap-b', label: 'Second backup' }],
			transaction: { snapshot: 'snap-a' } }
	});
	const select = p.nodes().find(n => n.tag === 'select' && n.attrs?.['aria-label'] === 'Configuration snapshot');
	assert.ok(select);
	assert.equal(JSON.stringify(select.children.map(c => c.attrs.value)), JSON.stringify(['snap-a', 'snap-b']));
	select.value = 'snap-b';
	await p.click('Restore');
	await tick();
	assert.equal(JSON.stringify(p.reviews()[0].slice(1)), JSON.stringify(['restore', null, { snapshot: 'snap-b' }]));
	await dialogButton(p, 'Restore');
	await tick(); await tick();
	assert.equal(JSON.stringify(p.applies()[0].slice(1)), JSON.stringify(['restore', null, { snapshot: 'snap-b' }, true]));
	assert.match(p.statusText(), /Configuration restored\./);
});

test('connected disconnect is connect-only and uses the scoped lifecycle payload', async () => {
	const p = await panel({}, { profile: 'adguardhome', saved: true, managed: false }, null,
		{ service: { ok: true, ownership: { mode: 'connected', origin: 'existing' }, installed: true, ready: true, setup: false } });
	await p.click('Disconnect EasyWRT');
	await tick();
	assert.equal(JSON.stringify(p.reviews()[0].slice(1)), JSON.stringify(['disconnect', null, {}]));
	await dialogButton(p, 'Disconnect');
	await tick(); await tick();
	assert.equal(JSON.stringify(p.applies()[0].slice(1)), JSON.stringify(['disconnect', null, {}, true]));
	assert.match(p.statusText(), /Disconnected from AdGuard Home\./);
});

test('saved login on an external service can be connected without managing or forgotten', async () => {
	const p = await panel({}, { profile: 'adguardhome', saved: true, managed: false }, null,
		{ service: { ok: true, ownership: { mode: 'external' }, installed: true, ready: true, setup: false } });
	await p.click('Connect without managing');
	await tick();
	assert.equal(JSON.stringify(p.reviews()[0].slice(1)), JSON.stringify(['connect', 'connect', {}]));
	await dialogButton(p, 'Connect');
	await tick(); await tick();
	assert.equal(JSON.stringify(p.applies()[0].slice(1)), JSON.stringify(['connect', 'connect', {}, true]));
});


test('saved managed account on an external service is not ownership proof and cannot forget into orphaned DNS', async () => {
	const p = await panel({ error: 'auth', protection: null },
		{ profile: 'adguardhome', installed: true, running: true, saved: true, managed: true },
		null, { service: { ok: true, ownership: { mode: 'external', origin: null, dns_owned: false },
			installed: true, ready: true, setup: false, config: true,
			detected: { config: true, saved_account: true }, account: { saved: true, managed: true } } });
	assert.ok(p.nodes().includes('Saved login no longer works'));
	assert.ok(p.nodes().includes('Import and manage'));
	assert.match(p.nodes().filter(n => typeof n === 'string').join(' '), /not proof that EasyWRT owns the service/);
	for (const label of ['Disconnect EasyWRT', 'Forget saved login', 'Connect without managing', 'Remove AdGuard Home', 'Purge data'])
		assert.equal(p.nodes().some(n => n.tag === 'button' && n.children[0] === label), false, label);
	await p.click('Import and manage');
	await tick();
	assert.equal(JSON.stringify(p.reviews()[0].slice(1)), JSON.stringify(['import', 'import', {}]));
	await dialogButton(p, 'Import and manage');
	await tick(); await tick();
	assert.equal(JSON.stringify(p.applies()[0].slice(1)), JSON.stringify(['import', 'import', {}, true]));
});

test('connected or external ownership with active AdGuard DNS blocks misleading disconnect and offers explicit import', async () => {
	for (const service of [
		{ ok: true, ownership: { mode: 'connected', origin: 'existing', dns_owned: true }, installed: true, ready: true, setup: false },
		{ ok: true, ownership: { mode: 'external', origin: null, dns_owned: true }, installed: true, ready: true, setup: false, config: true }
	]) {
		const p = await panel({}, { profile: 'adguardhome', saved: true, managed: false,
			ownership: { mode: service.ownership.mode, dns_owned: true } }, null, { service });
		assert.equal(p.nodes().some(n => n.tag === 'button' && n.children[0] === 'Disconnect EasyWRT'), false);
		assert.equal(p.nodes().some(n => n.tag === 'button' && n.children[0] === 'Forget saved login'), false);
		assert.ok(p.nodes().some(n => n.tag === 'button' && n.children[0] === 'Import and manage'));
		assert.equal(p.applies().length, 0);
		await p.click('Import and manage');
		await tick();
		assert.equal(JSON.stringify(p.reviews()[0].slice(1)), JSON.stringify(['import', 'import', {}]));
	}
});

test('auth gate trusts service-detected saved accounts and does not offer connect for connected ownership', async () => {
	const detected = await panel({ error: 'auth', protection: null },
		{ profile: 'adguardhome', installed: true, running: true, saved: false, managed: false },
		null, { service: { ok: true, ownership: { mode: 'external' }, installed: true, ready: true, setup: false,
			detected: { config: true, saved_account: true }, account: { saved: true, managed: false } } });
	assert.ok(detected.nodes().includes('Saved login no longer works'));
	assert.equal(detected.nodes().includes('Connect AdGuard Home'), false);
	assert.ok(detected.nodes().includes('Connect without managing'));
	assert.equal(detected.applies().length, 0);

	const connected = await panel({ error: 'auth', protection: null },
		{ profile: 'adguardhome', installed: true, running: true, saved: false, managed: false },
		null, { service: { ok: true, ownership: { mode: 'connected' }, installed: true, ready: true, setup: false } });
	assert.ok(connected.nodes().includes('Saved login no longer works'));
	assert.equal(connected.nodes().includes('Connect AdGuard Home'), false);
	assert.equal(connected.nodes().some(n => n.tag === 'button' && n.children[0] === 'Import and manage'), false);
});

test('auth gate keeps sign-in and setup available for an unsaved managed service', async () => {
	const p = await panel({ error: 'auth', protection: null },
		{ profile: 'adguardhome', installed: true, running: true, saved: false, managed: false },
		null, { service: { ok: true, ownership: { mode: 'managed', origin: 'import' }, installed: true, ready: false, setup: true } });
	assert.ok(p.nodes().includes('Connect AdGuard Home'));
	assert.ok(p.nodes().some(n => n.tag === 'button' && n.children[0] === 'Set up EasyWRT access'));
	assert.ok(p.nodes().includes('Connect only'));
	assert.ok(p.input('Username'));
	assert.ok(p.input('Password'));
	await p.click('Set up EasyWRT access');
	await tick();
	assert.equal(JSON.stringify(p.reviews()[0].slice(1)), JSON.stringify(['setup', 'managed', {}]));

	const reconnect = await panel({ error: 'auth', protection: null },
		{ profile: 'adguardhome', installed: true, running: true, saved: false, managed: false },
		null, { service: { ok: true, ownership: { mode: 'managed', origin: 'import' }, installed: true, ready: true, setup: false } });
	assert.ok(reconnect.nodes().includes('Reconnect to AdGuard Home'));
	assert.equal(reconnect.nodes().includes('Connect AdGuard Home'), false);
	assert.equal(reconnect.nodes().some(n => n.tag === 'button' && n.children[0] === 'Set up EasyWRT access'), false);
	assert.ok(reconnect.input('Username'));
	assert.ok(reconnect.input('Password'));

	const readOnly = await panel({ error: 'auth', protection: null },
		{ profile: 'adguardhome', installed: true, running: true, saved: false, managed: false },
		null, { readOnly: true, service: { ok: true, ownership: { mode: 'managed', origin: 'import' }, installed: true, ready: true, setup: false } });
	assert.equal(readOnly.nodes().includes('Connect AdGuard Home'), false);
	assert.equal(readOnly.nodes().includes('Reconnect to AdGuard Home'), false);
	assert.equal(readOnly.nodes().some(n => n.tag === 'button' && n.children[0] === 'Set up EasyWRT access'), false);
	assert.equal(readOnly.input('Password'), undefined);
});

test('fresh install is offered only without retained config; retained settings offer safe reinstall and explicit import', async () => {
	const fresh = await panel({}, { profile: 'none', installed: false }, null,
		{ service: { ok: true, ownership: { mode: 'none' }, installed: false, ready: false, setup: true,
			config: false, detected: { config: false, present: false }, snapshots: [] } });
	assert.ok(fresh.nodes().some(n => n.tag === 'button' && n.children[0] === 'Install AdGuard Home'));
	assert.equal(fresh.nodes().some(n => n.tag === 'button' && n.children[0] === 'Import and manage'), false);

	const retained = await panel({}, { profile: 'none', installed: false }, null,
		{ service: { ok: true, ownership: { mode: 'external' }, installed: false, ready: false, setup: false,
			config: true, detected: { config: true, present: true }, snapshots: [] } });
	assert.ok(retained.nodes().some(n => typeof n === 'string' && n.includes('previous AdGuard Home settings and history are kept')));
	assert.equal(retained.nodes().some(n => n.tag === 'button' && n.children[0] === 'Install AdGuard Home'), false);
	assert.ok(retained.nodes().some(n => n.tag === 'button' && n.children[0] === 'Reinstall AdGuard Home'));
	assert.ok(retained.nodes().some(n => n.tag === 'button' && n.children[0] === 'Import and manage'));
	await retained.click('Reinstall AdGuard Home');
	await tick();
	assert.equal(JSON.stringify(retained.reviews()[0].slice(1)), JSON.stringify(['reinstall', 'reinstall', {}]));
	const importRetained = await panel({}, { profile: 'none', installed: false }, null,
		{ service: { ok: true, ownership: { mode: 'external' }, installed: false, ready: false, setup: false,
			config: true, detected: { config: true, present: true }, snapshots: [] } });
	await importRetained.click('Import and manage');
	await tick();
	assert.equal(JSON.stringify(importRetained.reviews()[0].slice(1)), JSON.stringify(['import', 'import', {}]));

	const absent = await panel({}, { profile: 'adguardhome', installed: true, running: true },
		null, { service: { ok: true, ownership: { mode: 'external' }, installed: false, ready: false, setup: false,
			config: false, detected: { config: false, present: false }, snapshots: [] } });
	assert.equal(absent.nodes().some(n => n.tag === 'button' && n.children[0] === 'Import and manage'), false);
	const unavailable = await panel({}, { profile: 'adguardhome', installed: true, running: true },
		null, { service: { ok: false, error: 'unavailable', reason: 'AdGuard Home lifecycle is unavailable.' } });
	assert.equal(unavailable.nodes().some(n => n.tag === 'button' && n.children[0] === 'Import and manage'), false);
});

test('managed imported services keep removal and hide purge; fresh-managed services keep both', async () => {
	const imported = await panel({}, { profile: 'adguardhome', saved: true }, null,
		{ service: { ok: true, ownership: { mode: 'managed', origin: 'import' }, installed: true, ready: true, setup: false } });
	assert.ok(imported.nodes().some(n => n.tag === 'button' && n.children[0] === 'Remove AdGuard Home'));
	assert.equal(imported.nodes().some(n => n.tag === 'button' && n.children[0] === 'Purge data'), false);
	const fresh = await panel({}, { profile: 'adguardhome', saved: true }, null,
		{ service: { ok: true, ownership: { mode: 'managed', origin: 'new' }, installed: true, ready: true, setup: false } });
	assert.ok(fresh.nodes().some(n => n.tag === 'button' && n.children[0] === 'Purge data'));
});

test('missing socket dependency shows the package requirement and installs through generic job_status', async () => {
	let deps = { missing: { protection: ['ucode-mod-socket'] } };
	const info = { error: 'dependency', missing: ['ucode-mod-socket'] };
	const p = await panel({ error: 'dependency', protection: null }, info, null, {
		dependencies: () => deps,
		feature_review: (feature) => {
			assert.equal(feature, 'protection');
			return { ok: true, feature, name: 'AdGuard Home connection', packages: ['ucode-mod-socket'],
				missing: ['ucode-mod-socket'], blockers: [], warnings: [], can_apply: true, reason: null, steps: [] };
		},
		feature_apply: (feature, confirm) => {
			assert.equal(feature, 'protection');
			assert.equal(confirm, true);
			deps = { missing: {} };
			info.error = null;
			info.missing = [];
			info.profile = 'adguardhome';
			info.installed = true;
			info.running = true;
			return { ok: true, accepted: true, job: { id: 'job-socket', done: false } };
		},
		feature_job_status: (id) => ({ id, done: true, ok: true, steps: [] })
	});
	let text = p.nodes().filter(n => typeof n === 'string').join(' ');
	assert.match(text, /ucode-mod-socket/);
	assert.match(text, /missing router package/i);
	assert.doesNotMatch(text, /Can.t connect to AdGuard Home|Check permissions/);
	const install = p.nodes().find(n => n.tag === 'button' && n.children[0] === 'Install required packages');
	assert.ok(install);
	install.attrs.click();
	await tick(); await tick();
	assert.deepEqual(p.featureCalls.filter(c => c[0] === 'review').map(c => c.slice(1)), [ [ 'protection' ] ]);
	const dialogText = p.nodes().filter(n => typeof n === 'string').join(' ');
	assert.match(dialogText, /Only these packages will be installed: ucode-mod-socket/);
	assert.match(dialogText, /No settings or services will be changed/);
	dialogButton(p, 'Install packages');
	await tick(); await tick(); await tick(); await tick();
	assert.deepEqual(p.featureCalls.filter(c => c[0] === 'apply').map(c => c.slice(1)), [ [ 'protection', true ] ]);
	assert.ok(p.featureCalls.some(c => c[0] === 'job_status' && c[1] === 'job-socket'));
	assert.equal(p.serviceCalls.some(c => c[0] === 'job_status' && c[1] === 'job-socket'), false);
	assert.match(p.statusText(), /Required packages installed\./);
	assert.ok(!p.nodes().some(n => typeof n === 'string' && n.includes('ucode-mod-socket')));
});

test('dependency install review blockers and read-only sessions show manual alternatives without install controls', async () => {
	const blocked = await panel({ error: 'dependency', protection: null }, { error: 'dependency', missing: ['ucode-mod-socket'] }, null, {
		dependencies: { missing: { protection: ['ucode-mod-socket'] } },
		feature_review: { ok: false, can_apply: false, reason: 'Package feeds are unavailable.',
			blockers: ['Package feeds are unavailable.'] }
	});
	const install = blocked.nodes().find(n => n.tag === 'button' && n.children[0] === 'Install required packages');
	assert.ok(install);
	install.attrs.click();
	await tick(); await tick();
	assert.equal(blocked.featureCalls.filter(c => c[0] === 'apply').length, 0);
	const text = blocked.nodes().filter(n => typeof n === 'string').join(' ');
	assert.match(text, /Package feeds are unavailable/);
	assert.match(text, /Settings > Software/);
	assert.equal(blocked.nodes().some(n => n.tag === 'button' && n.children[0] === 'Install required packages'), false);
	assert.equal(blocked.nodes().some(n => n.tag === 'button' && n.children[0] === 'Install packages'), false);

	const readOnly = await panel({ error: 'dependency', protection: null }, { error: 'dependency', missing: ['ucode-mod-socket'] }, null, {
		dependencies: { missing: { protection: ['ucode-mod-socket'] } },
		readOnly: true
	});
	const roText = readOnly.nodes().filter(n => typeof n === 'string').join(' ');
	assert.match(roText, /ucode-mod-socket/);
	assert.match(roText, /Read-only access/);
	assert.equal(readOnly.nodes().some(n => n.tag === 'button' && n.children[0] === 'Install required packages'), false);
	assert.equal(readOnly.featureCalls.filter(c => c[0] === 'review').length, 0);
});

test('pairing helper prerequisites are explained calmly and installed through protection_pairing', async () => {
	let deps = { missing: { protection_pairing: ['ucode-mod-socket'] } };
	const p = await panel({}, { profile: 'adguardhome', installed: true, running: true, saved: true }, null, {
		dependencies: () => deps,
		service: { ok: true, ownership: { mode: 'managed', origin: 'new' }, installed: true, ready: true, setup: false, snapshots: [] },
		feature_review: (feature) => {
			assert.equal(feature, 'protection_pairing');
			return { ok: true, can_apply: true, missing: ['ucode-mod-socket'], packages: ['ucode-mod-socket'],
				blockers: [], warnings: [], steps: [] };
		},
		feature_apply: (feature, confirm) => {
			assert.equal(feature, 'protection_pairing');
			assert.equal(confirm, true);
			deps = { missing: {} };
			return { ok: true, accepted: true, job: { id: 'job-pair', done: false } };
		},
		feature_job_status: (id) => ({ id, done: true, ok: true, steps: [] })
	});
	const text = p.nodes().filter(n => typeof n === 'string').join(' ');
	assert.match(text, /Router sign-in helper packages/);
	assert.match(text, /connect-only sign-in work without them/);
	assert.match(text, /ucode-mod-socket/);
	assert.ok(p.nodes().some(n => n.tag === 'button' && n.children[0] === 'Remove AdGuard Home'));
	const install = p.nodes().find(n => n.tag === 'button' && n.children[0] === 'Install required packages' && n.attrs['data-feature'] === 'protection_pairing');
	assert.ok(install);
	install.attrs.click();
	await tick(); await tick();
	dialogButton(p, 'Install packages');
	await tick(); await tick(); await tick();
	assert.deepEqual(p.featureCalls.filter(c => c[0] === 'apply').map(c => c.slice(1)), [ [ 'protection_pairing', true ] ]);
	assert.ok(p.featureCalls.some(c => c[0] === 'job_status' && c[1] === 'job-pair'));
	assert.match(p.statusText(), /Required packages installed\./);

	const connect = await panel({ error: 'auth', protection: null }, { profile: 'adguardhome', installed: true, running: true, saved: false }, null, {
		dependencies: { missing: { protection_pairing: ['ucode-mod-socket'] } },
		service: { ok: true, ownership: { mode: 'connected' }, installed: true, ready: true, setup: false }
	});
	const connectText = connect.nodes().filter(n => typeof n === 'string').join(' ');
	assert.match(connectText, /connect-only sign-in work without them/);
	assert.ok(connect.nodes().some(n => n.tag === 'button' && n.children[0] === 'Disconnect EasyWRT'));
	assert.doesNotMatch(connectText, /Can.t connect to AdGuard Home/);
});

test('daemon missing, disconnected and rejected saved login stay distinct from missing plugin packages', async () => {
	const daemon = await panel({}, { profile: 'none', installed: false }, null, {
		dependencies: { missing: { protection_pairing: ['ucode-mod-socket'] } }
	});
	const daemonText = daemon.nodes().filter(n => typeof n === 'string').join(' ');
	assert.ok(daemon.nodes().some(n => n.tag === 'button' && n.children[0] === 'Install AdGuard Home'));
	assert.doesNotMatch(daemonText, /AdGuard Home needs router packages|Router sign-in helper packages/);

	const auth = await panel({ error: 'auth', protection: null }, { profile: 'adguardhome', installed: true, running: true, saved: true });
	assert.ok(auth.nodes().includes('Saved login no longer works'));
	assert.ok(auth.nodes().some(n => n.tag === 'button' && n.children[0] === 'Forget saved login'));

	const disconnected = await panel({ error: 'auth', protection: null }, { profile: 'adguardhome', installed: true, running: true, saved: false });
	const discText = disconnected.nodes().filter(n => typeof n === 'string').join(' ');
	assert.match(discText, /EasyWRT isn.t connected to it/);
	assert.ok(disconnected.nodes().some(n => n.tag === 'button' && n.children[0] === 'Import and manage'));
});


test('read-only viewer does not turn a denied snapshot into a service or permissions error (JSDOM)', async () => {
	const p = await domPanel({
		readOnly: true,
		snapshot: () => { throw new Error('Access denied'); }
	});
	const text = p.document.body.textContent;
	assert.equal(p.calls.snapshot, 0);
	assert.match(text, /Read-only access\. Protection details are only available to administrators with write access\./);
	assert.match(text, /AdGuard Home is running\./);
	assert.doesNotMatch(text, /Can.t connect to AdGuard Home|Check permissions|isn.t responding|isn.t installed/);
	assert.equal([...p.document.querySelectorAll('button')].some(b => /Turn off|Turn on|Install|Disable|Enable/.test(b.textContent)), false);
});

test('service errors still show their real error to writable viewers (JSDOM)', async () => {
	const p = await domPanel({ snapshot: () => ({ error: 'offline', protection: null }) });
	const text = p.document.body.textContent;
	assert.equal(p.calls.snapshot, 1);
	assert.match(text, /AdGuard Home isn.t responding\. Check that it.s running, then refresh\./);
	assert.doesNotMatch(text, /Read-only access/);
});

test('missing socket dependency takes priority over daemon, listener, auth and missing-config states', async () => {
	const cases = [
		{
			info: { error: 'dependency', missing: ['ucode-mod-socket'], profile: 'none', installed: false, running: false, configured: false },
			state: { error: 'setup', protection: null },
			service: { ok: true, ownership: { mode: 'none' }, installed: false, ready: false, setup: true, config: false, detected: { config: false, present: false }, snapshots: [] }
		},
		{
			info: { error: 'dependency', missing: ['ucode-mod-socket'], profile: 'adguardhome', installed: true, running: true },
			state: { error: 'listener', protection: null }
		},
		{
			info: { error: 'dependency', missing: ['ucode-mod-socket'], profile: 'adguardhome', installed: true, running: true },
			state: { error: 'auth', protection: null }
		}
	];
	for (const c of cases) {
		const p = await panel(c.state, c.info, null, {
			dependencies: { missing: { protection: ['ucode-mod-socket'], protection_pairing: [] } },
			service: c.service
		});
		const text = p.nodes().filter(n => typeof n === 'string').join(' ');
		assert.match(text, /ucode-mod-socket/);
		assert.match(text, /missing router package/i);
		assert.ok(p.nodes().some(n => n.tag === 'button' && n.children[0] === 'Install required packages'));
		assert.doesNotMatch(text, /Can.t connect to AdGuard Home|Install AdGuard Home|AdGuard Home is stopped|Finish setting up AdGuard Home|Check permissions/);
	}

	const stopped = await panel({}, { profile: 'adguardhome', running: false }, null, { dependencies: { missing: {} } });
	assert.ok(stopped.nodes().includes('AdGuard Home is stopped'));
	assert.doesNotMatch(stopped.nodes().filter(n => typeof n === 'string').join(' '), /missing router package/i);
	const daemon = await panel({}, { profile: 'none', installed: false }, null, { dependencies: { missing: {} } });
	assert.ok(daemon.nodes().some(n => n.tag === 'button' && n.children[0] === 'Install AdGuard Home'));
	const rejected = await panel({ error: 'auth', protection: null }, { profile: 'adguardhome', installed: true, running: true, saved: true }, null, { dependencies: { missing: {} } });
	assert.ok(rejected.nodes().includes('Saved login no longer works'));
	const disconnected = await panel({ error: 'auth', protection: null }, { profile: 'adguardhome', installed: true, running: true, saved: false }, null, { dependencies: { missing: {} } });
	assert.match(disconnected.nodes().filter(n => typeof n === 'string').join(' '), /EasyWRT isn.t connected to it/);
});

test('feature installs still missing the socket or failing rpcd reload show manual reload instructions without fake success', async () => {
	let deps = { missing: { protection: ['ucode-mod-socket'] } };
	const info = { error: 'dependency', missing: ['ucode-mod-socket'] };
	const stillMissing = await panel({ error: 'dependency', protection: null }, info, null, {
		dependencies: () => deps,
		feature_review: () => ({ ok: true, can_apply: true, missing: ['ucode-mod-socket'], packages: ['ucode-mod-socket'], blockers: [], warnings: [], steps: [] }),
		feature_apply: () => ({ ok: true, accepted: true, job: { id: 'job-still', done: false } }),
		feature_job_status: (id) => ({ id, done: true, ok: true, applied: true, reloaded: false, steps: [] })
	});
	await stillMissing.click('Install required packages');
	await tick();
	await dialogButton(stillMissing, 'Install packages');
	const stillText = stillMissing.nodes().filter(n => typeof n === 'string').join(' ');
	assert.match(stillText, /still missing: ucode-mod-socket/);
	assert.match(stillText, /\/etc\/init\.d\/rpcd reload/);
	assert.match(stillText, /restart the router/);
	assert.match(stillText, /then refresh/);
	assert.doesNotMatch(stillText, /Required packages installed\./);

	const reloadFailed = await panel({ error: 'dependency', protection: null }, info, null, {
		dependencies: { missing: { protection: ['ucode-mod-socket'] } },
		feature_review: () => ({ ok: true, can_apply: true, missing: ['ucode-mod-socket'], packages: ['ucode-mod-socket'], blockers: [], warnings: [], steps: [] }),
		feature_apply: () => ({ ok: true, accepted: true, job: { id: 'job-reload', done: false } }),
		feature_job_status: (id) => ({ id, done: true, ok: false, error: 'reload_failed', reason: 'Could not reload rpcd after installing packages.', steps: [] })
	});
	await reloadFailed.click('Install required packages');
	await tick();
	await dialogButton(reloadFailed, 'Install packages');
	const failedText = reloadFailed.nodes().filter(n => typeof n === 'string').join(' ');
	assert.match(failedText, /Could not reload rpcd after installing packages\./);
	assert.match(failedText, /\/etc\/init\.d\/rpcd reload/);
	assert.match(failedText, /restart the router/);
	assert.doesNotMatch(failedText, /Required packages installed\./);

	let pairDeps = { missing: { protection_pairing: ['ucode-mod-socket'] } };
	const pairing = await panel({}, { profile: 'adguardhome', installed: true, running: true, saved: true }, null, {
		dependencies: () => pairDeps,
		service: { ok: true, ownership: { mode: 'managed', origin: 'new' }, installed: true, ready: true, setup: false, snapshots: [] },
		feature_review: () => ({ ok: true, can_apply: true, missing: ['ucode-mod-socket'], packages: ['ucode-mod-socket'], blockers: [], warnings: [], steps: [] }),
		feature_apply: () => { pairDeps = { missing: {} }; return { ok: true, accepted: true, job: { id: 'job-pair-reload', done: false } }; },
		feature_job_status: (id) => ({ id, done: true, ok: true, applied: true, reloaded: false, steps: [] })
	});
	await pairing.click('Install required packages');
	await tick();
	await dialogButton(pairing, 'Install packages');
	const pairText = pairing.nodes().filter(n => typeof n === 'string').join(' ');
	assert.match(pairText, /Required packages installed\./);
	assert.match(pairText, /\/etc\/init\.d\/rpcd reload/);
	assert.match(pairText, /restart the router/);
});

test('job polling retries transient failures and still reports persistent failures, timeouts and not_found', async () => {
	let polls = 0;
	const transient = await panel({ error: 'auth', protection: null }, { profile: 'adguardhome', installed: true, running: true, saved: false }, null, {
		apply: { ok: true, accepted: true, job: { id: 'job-retry', done: false } },
		job_status: async (id) => {
			polls++;
			if (polls < 3) throw new Error('rpc unavailable');
			return { id, done: true, ok: true, steps: [] };
		}
	});
	await transient.click('Import and manage');
	await tick();
	await transient.click('Import and manage', 1);
	assert.equal(polls, 3);
	assert.match(transient.statusText(), /AdGuard Home is now managed by EasyWRT\./);
	assert.doesNotMatch(transient.statusText(), /Could not check whether the change finished/);

	let featurePolls = 0;
	let featureDeps = { missing: { protection: ['ucode-mod-socket'] } };
	const featureInfo = { error: 'dependency', missing: ['ucode-mod-socket'] };
	const featureTransient = await panel({ error: 'dependency', protection: null }, featureInfo, null, {
		dependencies: () => featureDeps,
		feature_review: () => ({ ok: true, can_apply: true, missing: ['ucode-mod-socket'], packages: ['ucode-mod-socket'], blockers: [], warnings: [], steps: [] }),
		feature_apply: () => {
			featureDeps = { missing: {} };
			featureInfo.error = null;
			featureInfo.missing = [];
			featureInfo.profile = 'adguardhome';
			featureInfo.installed = true;
			featureInfo.running = true;
			return { ok: true, accepted: true, job: { id: 'job-feature-retry', done: false } };
		},
		feature_job_status: async (id) => {
			featurePolls++;
			if (featurePolls < 3) throw new Error('rpc unavailable');
			return { id, done: true, ok: true, applied: true, reloaded: true, steps: [] };
		}
	});
	await featureTransient.click('Install required packages');
	await tick();
	await dialogButton(featureTransient, 'Install packages');
	assert.equal(featurePolls, 3);
	assert.match(featureTransient.statusText(), /Required packages installed\./);
	assert.doesNotMatch(featureTransient.statusText(), /Could not check whether the change finished/);

	let persistentPolls = 0;
	const persistent = await panel({ error: 'auth', protection: null }, { profile: 'adguardhome', installed: true, running: true, saved: false }, null, {
		apply: { ok: true, accepted: true, job: { id: 'job-persist', done: false } },
		job_status: async () => { persistentPolls++; throw new Error('rpc unavailable'); }
	});
	await persistent.click('Import and manage');
	await tick();
	await persistent.click('Import and manage', 1);
	assert.equal(persistentPolls, 3);
	assert.match(persistent.statusText(), /Could not check whether the change finished/);

	let timeoutPolls = 0;
	const timedOut = await panel({ error: 'auth', protection: null }, { profile: 'adguardhome', installed: true, running: true, saved: false }, null, {
		apply: { ok: true, accepted: true, job: { id: 'job-timeout', done: false } },
		job_status: async (id) => { timeoutPolls++; return { id, done: false, ok: null, steps: [] }; }
	});
	await timedOut.click('Import and manage');
	await tick();
	await timedOut.click('Import and manage', 1);
	assert.equal(timeoutPolls, 225);
	assert.match(timedOut.statusText(), /The change is still running\. Refresh this page to check the result\./);

	const notFound = await panel({}, { profile: 'none', installed: false }, null, {
		apply: { ok: true, accepted: true, job: { id: 'job-missing', done: false } },
		job_status: { id: 'job-missing', done: true, ok: false, error: 'not_found', reason: 'No matching job was found.' }
	});
	await notFound.click('Install AdGuard Home');
	await tick();
	await notFound.click('Install');
	assert.match(notFound.statusText(), /No matching job was found\./);
});


test('transient feature review failures stay retryable', async () => {
	let attempts = 0;
	const p = await panel({ error: 'dependency', protection: null }, { error: 'dependency', missing: ['ucode-mod-socket'] }, null, {
		dependencies: { missing: { protection: ['ucode-mod-socket'] } },
		feature_review: () => {
			attempts++;
			if (attempts === 1) throw new Error('rpc offline');
			return { ok: true, can_apply: true, missing: ['ucode-mod-socket'], packages: ['ucode-mod-socket'], blockers: [], warnings: [], steps: [] };
		}
	});
	const install = () => p.nodes().find(n => n.tag === 'button' && n.children[0] === 'Install required packages');
	assert.ok(install());
	install().attrs.click();
	await tick(); await tick();
	assert.equal(attempts, 1);
	assert.match(p.nodes().filter(n => typeof n === 'string').join(' '), /Could not check the required packages/);
	assert.ok(install(), 'install remains retryable');
	install().attrs.click();
	await tick(); await tick();
	assert.equal(attempts, 2);
	assert.match(String(p.dialog.children[0]), /Install required packages/);
});

const catalog = { services: [
	{ id: 'tiktok', name: 'TikTok', group: 'social_network' },
	{ id: 'youtube', name: 'YouTube', group: 'streaming' },
	{ id: 'netflix', name: 'Netflix', group: 'streaming' }
] };
async function servicesPanel(client, options = {}) {
	const p = await domPanel({ services: catalog, snapshot: () => ({ protection: options.protection !== false, filtering: true,
		domains: [], allowed: [], stats: {}, blocks: [], lists: [],
		clients: [{ name: 'Phone', ids: ['192.0.2.1'], paused: false, global: true, globalServices: false, services: ['youtube'], ...client }] }), ...options });
	const find = (text, node = p.document) => [...node.querySelectorAll('button')].find(b => b.textContent === text);
	return { ...p, find,
		open: async () => { find('Blocked services').click(); await tick(); await tick(); },
		box: name => [...p.dialog.querySelectorAll('label')].find(l => l.textContent.trim() === name),
		mode: value => {
			const select = p.dialog.querySelector('select');
			if (value) { select.value = value; select.dispatchEvent(new p.window.Event('change')); }
			return select.value;
		},
		save: async () => { find('Save', p.dialog).click(); await tick(); await tick(); } };
}

test('blocked services can be searched, changed and saved for one device', async () => {
	const p = await servicesPanel();
	assert.match(p.root.textContent, /Blocked services: 1\./);
	assert.equal(p.calls.services, 0, 'the catalog loads only when needed');
	await p.open();
	assert.equal(p.mode(), 'custom');
	assert.deepEqual([...p.dialog.querySelectorAll('legend')].map(n => n.textContent), ['Social networks', 'Streaming']);
	assert.deepEqual(['TikTok', 'YouTube', 'Netflix'].map(n => p.box(n).querySelector('input').checked), [false, true, false]);
	const search = p.dialog.querySelector('input[type=search]');
	const query = text => { search.value = text; search.dispatchEvent(new p.window.Event('input')); };
	query(' TIK ');
	assert.equal(p.box('TikTok').style.display, 'flex');
	assert.equal(p.box('YouTube').style.display, 'none');
	assert.equal(p.box('YouTube').closest('fieldset').style.display, 'none');
	p.box('TikTok').querySelector('input').click();
	query('[a-z(.*+?$');
	const empty = [...p.dialog.querySelectorAll('p')].find(n => n.textContent === 'No matching services.');
	assert.notEqual(empty.style.display, 'none');
	query('');
	assert.equal(empty.style.display, 'none');
	assert.equal(p.box('TikTok').style.display, 'flex');
	assert.equal(p.box('YouTube').style.display, 'flex');
	assert.deepEqual(p.writes, []);
	await p.save();
	assert.equal(p.writes.length, 1);
	assert.equal(p.writes[0][0], 'client_services');
	const saved = JSON.parse(p.writes[0][1]);
	assert.deepEqual({ ...saved, services: saved.services.sort() }, { name: 'Phone', global: false, services: ['tiktok', 'youtube'] });
	assert.equal(p.calls.snapshot, 2, 'saving reloads the device state');
});

test('a device can return to the global service list', async () => {
	const p = await servicesPanel();
	await p.open();
	const list = p.dialog.querySelector('input[type=search]').parentElement;
	assert.notEqual(list.style.display, 'none');
	p.mode('global');
	assert.equal(list.style.display, 'none');
	await p.save();
	assert.deepEqual(JSON.parse(p.writes[0][1]), { name: 'Phone', global: true });

	const inherited = await servicesPanel({ globalServices: true, services: [] });
	assert.doesNotMatch(inherited.root.textContent, /Blocked services: /);
	await inherited.open();
	assert.equal(inherited.mode(), 'global');
	inherited.find('Cancel', inherited.dialog).click();
	assert.deepEqual(inherited.writes, []);
});

test('blocked services copy states the DNS limits and whether protection is off', async () => {
	const p = await servicesPanel();
	await p.open();
	assert.match(p.dialog.textContent, /DNS-based service blocking \(AdGuard Home\)/);
	assert.match(p.dialog.textContent, /VPN, encrypted DNS or fixed IP addresses can bypass it/);
	assert.doesNotMatch(p.dialog.textContent, /DPI|deep packet|guarantee|protection is off/i);
	const off = await servicesPanel({}, { protection: false });
	await off.open();
	assert.match(off.dialog.textContent, /protection is off/);
});

test('blocked services are not offered for paused, network, unsupported or missing clients', async () => {
	const paused = await servicesPanel({ paused: true });
	assert.equal(paused.find('Blocked services'), undefined);
	assert.ok(paused.find('Resume'));
	assert.match(paused.root.textContent, /can’t be changed while paused/);
	for (const client of [{ ids: ['192.0.2.0/24'] }, { globalServices: null }])
		assert.equal((await servicesPanel(client)).find('Blocked services'), undefined);
	const managed = await servicesPanel({ name: 'easywrt-parental:kid' });
	assert.equal(managed.find('Blocked services'), undefined);
	assert.equal(managed.find('Pause'), undefined);
	assert.match(managed.root.textContent, /Managed by Parental controls/);
	const readOnly = await servicesPanel({}, { readOnly: true });
	assert.equal(readOnly.find('Blocked services'), undefined);
	const absent = await servicesPanel({}, { engine: { profile: 'none', installed: false } });
	assert.equal(absent.find('Blocked services'), undefined);
	assert.equal(absent.calls.services, 0);
});

test('a failed service list reports the error without opening the editor', async () => {
	const p = await servicesPanel({}, { services: { error: 'unsupported' } });
	await p.open();
	assert.match(p.root.querySelector('[role=status]').textContent, /not available here/);
	assert.equal(p.dialog.childNodes.length, 0);
	assert.ok(!p.root.querySelector('[inert]'));
});

test('an incomplete catalog cannot drop existing custom blocks', async () => {
	const p = await servicesPanel({ services: ['youtube', 'missing'] });
	await p.open();
	assert.equal(p.find('Save', p.dialog).disabled, true);
	p.mode('global');
	assert.equal(p.find('Save', p.dialog).disabled, false);
});

test('an empty service catalog shows an explicit empty state without crashing', async () => {
	const p = await servicesPanel({}, { services: { services: [] } });
	await p.open();
	const msg = [...p.dialog.querySelectorAll('p')].find(n => n.textContent === 'No services available.');
	assert.ok(msg, 'expected empty catalog message');
	assert.equal(p.find('Save', p.dialog).disabled, true);
	p.mode('global');
	assert.equal(p.find('Save', p.dialog).disabled, false);
	p.mode('custom');
	assert.equal(msg.style.display, 'block');
});

test('banIP summary is hidden when not installed and renders read-only runtime details when active', async () => {
	const hidden = await panel({}, { profile: 'adguardhome', installed: true, running: true });
	const hiddenText = hidden.nodes().filter(n => typeof n === 'string').join(' ');
	assert.doesNotMatch(hiddenText, /\bbanIP\b/);

	const activeBanip = {
		installed: true,
		available: true,
		status: 'active',
		entries: 1622,
		feeds: ['dshield', 'feodo', 'spamhaus', 'threat'],
		local_lists: ['allowlist', 'blocklist'],
		last_run: { at: '2026-12-28 07:38:49', mode: 'restart', duration: '0m 2s' },
		luci: true
	};
	const active = await panel({}, { profile: 'adguardhome', installed: true, running: true, banip: activeBanip });
	const activeNodes = active.nodes();
	const activeText = activeNodes.filter(n => typeof n === 'string').join(' ');
	assert.match(activeText, /\bbanIP\b/);
	assert.match(activeText, /Loaded entries/);
	assert.match(activeText, /Loaded entries in banIP sets, not blocked connections\./);
	assert.doesNotMatch(activeText, /blocked attacks|attacks blocked/i);
	assert.ok(activeNodes.includes((1622).toLocaleString()));
	assert.ok(activeNodes.includes('Active feeds'));
	assert.ok(activeNodes.includes('4'));
	assert.ok(activeNodes.includes('dshield, feodo, spamhaus, threat · local: allowlist, blocklist'));
	assert.ok(activeNodes.includes('Last run'));
	assert.ok(activeNodes.includes('2026-12-28 07:38:49 · restart · 0m 2s'));
	const luciLink = activeNodes.find(n => n.tag === 'a' && n.children?.[0] === 'Open in LuCI');
	assert.ok(luciLink);
	assert.equal(luciLink.attrs.href, '/cgi-bin/luci/admin/services/banip');
	assert.equal(active.writes.length, 0);

	const noLuci = await panel({}, { profile: 'none', installed: false, banip: { ...activeBanip, luci: false } });
	assert.ok(noLuci.nodes().includes('banIP'));
	assert.equal(noLuci.nodes().some(n => n.tag === 'a' && n.children?.[0] === 'Open in LuCI'), false);
});

test('banIP unavailable state reports Unavailable without showing zero blocklist entries', async () => {
	const p = await panel({}, {
		profile: 'none',
		installed: false,
		banip: {
			installed: true,
			available: false,
			status: 'unavailable',
			entries: null,
			feeds: null,
			local_lists: null,
			last_run: null,
			luci: true
		}
	});
	const nodes = p.nodes();
	const text = nodes.filter(n => typeof n === 'string').join(' ');
	assert.match(text, /\bbanIP\b/);
	assert.ok(nodes.includes('Unavailable'));
	assert.match(text, /runtime status is unavailable/i);
	assert.doesNotMatch(text, /Loaded entries/);
	assert.equal(nodes.includes('0'), false);
	assert.ok(nodes.some(n => n.tag === 'a' && n.attrs?.href === '/cgi-bin/luci/admin/services/banip'));
});

test('banIP handles stopped status, local-only lists, adblock-fast and read-only views', async () => {
	const stopped = await panel({}, {
		profile: 'adblock-fast',
		enabled: true,
		available: true,
		banip: {
			installed: true,
			available: true,
			status: 'stopped',
			entries: null,
			feeds: [],
			local_lists: ['allowlist', 'blocklist'],
			last_run: null,
			luci: false
		}
	});
	const stoppedNodes = stopped.nodes();
	const stoppedText = stoppedNodes.filter(n => typeof n === 'string').join(' ');
	assert.ok(stoppedNodes.includes('Stopped'));
	assert.ok(stoppedNodes.includes('Local lists only: allowlist, blocklist'));
	assert.ok(stoppedNodes.includes('Unavailable'));
	assert.doesNotMatch(stoppedText, /Open in LuCI/);

	const ro = await domPanel({
		readOnly: true,
		engine: {
			profile: 'adguardhome',
			installed: true,
			running: true,
			banip: {
				installed: true,
				available: true,
				status: 'active',
				entries: 1622,
				feeds: ['spamhaus'],
				local_lists: [],
				last_run: { at: '2026-12-28 07:38:49', mode: 'restart', duration: '0m 2s' },
				luci: true
			}
		}
	});
	const roText = ro.document.body.textContent;
	assert.match(roText, /banIP/);
	assert.match(roText, /Loaded entries/);
	assert.match(roText, /spamhaus/);
	const link = ro.document.querySelector('a[href="/cgi-bin/luci/admin/services/banip"]');
	assert.equal(link, null, 'no link when the banIP route is missing from the user menu');
});
