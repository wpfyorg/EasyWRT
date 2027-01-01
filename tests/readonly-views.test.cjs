const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise(setImmediate); };

function makeMenuTree(routePath, leafProps) {
	const parts = Array.isArray(routePath) ? routePath : String(routePath).split('/');
	const root = { children: {} };
	let cur = root;
	for (let i = 0; i < parts.length; i++) {
		const isLeaf = i === parts.length - 1;
		cur.children[parts[i]] = isLeaf
			? Object.assign({ satisfied: true, readonly: false }, leafProps)
			: { children: {} };
		cur = cur.children[parts[i]];
	}
	return root;
}

function createHarness(opts = {}) {
	const { window } = new JSDOM('<!doctype html><html><body></body></html>', {
		url: opts.url || 'https://router.test/admin/settings',
		runScripts: 'outside-only'
	});
	const { document } = window;
	window.HTMLElement.prototype.scrollIntoView = () => {};
	window.String.prototype.format = function (...args) {
		return this.replace(/%[sd]/g, () => args.shift());
	};

	function E(tag, attrs, children = []) {
		if (attrs != null && (typeof attrs !== 'object' || Array.isArray(attrs) || attrs instanceof window.Node)) {
			children = attrs;
			attrs = {};
		}
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (typeof val === 'function') el.addEventListener(key, val);
			else if (val != null && val !== false) {
				el.setAttribute(key, val === true ? '' : val);
				if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'hidden')
					el[key] = true;
			}
		}
		const add = (item) => {
			if (item == null || item === false) return;
			if (Array.isArray(item)) return item.forEach(add);
			if (item instanceof window.Node) return el.appendChild(item);
			el.appendChild(document.createTextNode(String(item)));
		};
		add(children);
		return el;
	}

	const uciMutations = [];
	const uciLoads = [];
	const rpcMutations = [];
	const drawerCalls = [];
	const modal = document.createElement('dialog');
	let menuTree = opts.menuTree !== undefined ? opts.menuTree : null;
	let hasViewPerm = opts.hasViewPermission;

	const uci = Object.assign({
		load: async (cfg) => {
			uciLoads.push(cfg);
			if (opts.onUciLoad) return opts.onUciLoad(cfg);
		},
		sections: (cfg, type) => (opts.uciSections ? opts.uciSections(cfg, type) : []),
		get: (cfg, sid, opt) => (opts.uciGet ? opts.uciGet(cfg, sid, opt) : null),
		set: (...args) => { uciMutations.push(['set', ...args]); },
		add: (...args) => { uciMutations.push(['add', ...args]); return 'new_sec'; },
		remove: (...args) => { uciMutations.push(['remove', ...args]); },
		unset: (...args) => { uciMutations.push(['unset', ...args]); },
		move: (...args) => { uciMutations.push(['move', ...args]); },
		save: async () => { uciMutations.push(['save']); },
		apply: async () => { uciMutations.push(['apply']); },
		changes: async () => ({})
	}, opts.uci || {});

	const ui = Object.assign({
		menu: opts.noMenuLoad ? {} : {
			load: async () => {
				if (opts.menuError) throw opts.menuError;
				return menuTree;
			}
		},
		addNotification: (_, node) => { if (node) document.body.append(node); },
		showModal: (title, children) => { modal.replaceChildren(title, ...(children || [])); document.body.append(modal); },
		hideModal: () => modal.remove(),
		changes: { init: async () => {}, apply: () => { uciMutations.push(['ui.changes.apply']); } }
	}, opts.ui || {});

	const rpc = Object.assign({
		declare: ({ object, method }) => {
			if (opts.rpcHandler) return opts.rpcHandler(object, method);
			return async (...args) => {
				if (!/^(status|list|get|info|board|dump|inventory|mode_review|job_status|feature_review|dependencies|health|roams|certs|counters|wans|samples|history|assoclist|offload|hardware|processes|lldp|whoami|servers)/.test(method))
					rpcMutations.push([object, method, args]);
				return {};
			};
		}
	}, opts.rpc || {});

	const cui = Object.assign({
		drawer: (title, body, tabs) => { drawerCalls.push({ title, body, tabs }); return E('div', { class: 'u-drawer' }); },
		close: () => {},
		tab: (tabs) => E('div', { class: 'u-tabs' }, (tabs || []).map((t) => E('button', { 'data-tab': t.id || t.label }, t.label))),
		row: (k, v) => E('div', { class: 'u-kv' }, [ E('span', {}, k), E('span', {}, v) ]),
		badge: (t) => E('span', { class: 'u-badge' }, t),
		chip: (t, cls) => E('span', { class: 'u-chip ' + (cls || '') }, t || ''),
		table: (cols, rows, onRow) => E('table', {}, (rows || []).map((r) => E('tr', {
			class: onRow ? 'u-click' : '',
			click: onRow ? () => onRow(r) : null
		}, (cols || []).map((c) => E('td', {}, typeof c.val === 'function' ? c.val(r) : ''))))),
		card: (title, body) => E('section', {}, [ title ? E('h3', {}, title) : null, body ]),
		section: (title, body) => E('section', {}, [ title ? E('h4', {}, title) : null, body ]),
		icon: () => E('span', { class: 'u-ico' }),
		quick: () => E('div'),
		cap: (items) => E('div', { class: 'u-cap' }, (items || []).map((it) => E('button', {}, it.label || it.id))),
		group: (title, items) => E('div', { class: 'u-grp' }, items || []),
		check: (label, count, checked) => E('label', { class: 'u-check' }, [ E('input', { type: 'checkbox', checked: checked ? '' : null }), E('span', {}, [ label ]) ]),
		danger: (label, fn) => E('button', { class: 'u-danger', click: fn }, label),
		dot: (cls) => E('span', { class: 'u-dot ' + (cls || '') }),
		search: () => E('input', { type: 'search' }),
		modal: (title, body) => { modal.replaceChildren(E('h3', {}, title), body || ''); document.body.append(modal); }
	}, opts.cui || {});

	const data = Object.assign({
		icon: () => E('span', { class: 'u-ico' }),
		loadCss: () => Promise.resolve(),
		useStyles: () => Promise.resolve(),
		BAND: { '2g': '2g', '5g': '5g', '6g': '6g' },
		splitList: (v) => v == null ? [] : Array.isArray(v) ? v : String(v).trim().split(/\s+/).filter(Boolean),
		CLASS_GROUP: {},
		list: (v) => v == null ? [] : Array.isArray(v) ? v : [ v ],
		devImage: () => null,
		chip: (t, cls) => E('span', { class: 'u-chip ' + (cls || '') }, t || ''),
		store: () => null,
		fmtBytes: (n) => `${n || 0} B`,
		fmtRate: (n) => `${n || 0} B/s`,
		fmtUptime: () => '1h',
		load: async () => ({ clientidAvailable: false, clients: [], board: {}, ifaces: [], dev: {}, radios: [], leases: [] }),
		netDevices: async () => ({}),
		netLabel: (n) => n || '',
		isMainTable: () => true,
		isPrivate4: () => false,
		wanIp: () => '',
		poll: () => () => {},
		loadOpt: async (cfgs) => {
			if (opts.onLoadOpt) return opts.onLoadOpt(cfgs);
			for (const c of cfgs) await uci.load(c);
		},
		netIfaces: async () => [],
		wireless: async () => ({}),
		devices: async () => ({}),
		clients: async () => [],
		wans: async () => ({ wans: [] }),
		isp: async () => ({}),
		board: async () => ({ model: 'Router', hostname: 'router' }),
		info: async () => ({ uptime: 3600, memory: { total: 1000, free: 500 } }),
		leases: async () => [],
		ifaces: async () => [],
		radios: async () => [],
		leds: async () => ({}),
		conntrack: async () => [],
		hosts: async () => ({}),
		mac: (m) => (m || '').toUpperCase(),
		ports: async () => []
	}, opts.data || {});

	const L = Object.assign({
		env: { cgi_base: '/cgi-bin' },
		resolveDefault: (p, fb) => Promise.resolve(p).catch(() => fb),
		url: (...parts) => '/' + parts.flat().filter(Boolean).join('/'),
		toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [ v ],
		require: async (mod) => {
			if (opts.optionalModules && mod in opts.optionalModules) return opts.optionalModules[mod];
			throw new Error(`Module not installed: ${mod}`);
		},
		hasViewPermission: () => hasViewPerm
	}, opts.L || {});

	const env = {
		E,
		_: (s) => s,
		view: { extend: (x) => x },
		baseclass: {
			extend: (x) => x.__init__
				? Object.assign(function (...args) { x.__init__.apply(this, args); }, { prototype: x })
				: x
		},
		dom: {
			content: (el, children) => {
				if (!el) return;
				el.replaceChildren();
				const add = (item) => {
					if (item == null || item === false) return;
					if (Array.isArray(item)) return item.forEach(add);
					if (item instanceof window.Node) return el.appendChild(item);
					el.appendChild(document.createTextNode(String(item)));
				};
				add(children);
			}
		},
		uci,
		ui,
		rpc,
		fs: Object.assign({
			exec_direct: async () => { rpcMutations.push(['fs.exec_direct']); return new window.Blob(['ok']); },
			exec: async () => ({ code: 0, stdout: '' }),
			read: async () => ''
		}, opts.fs || {}),
		poll: { add: () => {}, remove: () => {} },
		data,
		cui,
		L,
		requestAnimationFrame: (fn) => window.queueMicrotask(fn)
	};

	const load = (relPath, extra = {}) => {
		const merged = Object.assign({}, env, extra);
		const src = fs.readFileSync(`overlay/www/luci-static/resources/${relPath}.js`, 'utf8');
		return window.Function(...Object.keys(merged), src)(...Object.values(merged));
	};

	env.set = load('cortex/set');
	return {
		window,
		document,
		env,
		load,
		uciMutations,
		uciLoads,
		rpcMutations,
		drawerCalls,
		setMenuTree: (t) => { menuTree = t; },
		setHasViewPerm: (v) => { hasViewPerm = v; }
	};
}

function buttonTexts(root) {
	return [...root.querySelectorAll('button, a.u-btn, a.u-link')].map((b) => b.textContent.trim());
}

/* ---------- 1. set.canWrite() / set.routeWritable() / set.readOnlyNote() ---------- */

test('set.canWrite() and set.routeWritable() cover writable, readonly, unsatisfied, missing, rejected, and permission states', async () => {
	const h = createHarness({
		menuTree: makeMenuTree(['admin', 'settings', 'networks'], { satisfied: true, readonly: false })
	});

	assert.equal(await h.env.set.canWrite(['admin', 'settings', 'networks']), true);
	assert.equal(await h.env.set.routeWritable('admin/settings/networks'), true);

	h.setMenuTree(makeMenuTree(['admin', 'settings', 'networks'], { satisfied: true, readonly: true }));
	assert.equal(await h.env.set.canWrite(['admin', 'settings', 'networks']), false);
	assert.equal(await h.env.set.canWrite('admin/settings/networks'), false);

	h.setMenuTree(makeMenuTree(['admin', 'settings', 'networks'], { satisfied: false, readonly: false }));
	assert.equal(await h.env.set.canWrite(['admin', 'settings', 'networks']), false);

	assert.equal(await h.env.set.canWrite(['admin', 'settings', 'missing']), false);

	h.setMenuTree(makeMenuTree(['admin', 'settings', 'networks'], { satisfied: true, readonly: false }));
	/* a read-only page such as Clients may still offer changes that belong to a writable page */
	h.setHasViewPerm(false);
	assert.equal(await h.env.set.canWrite(['admin', 'settings', 'networks']), true);
	h.setHasViewPerm(true);
	assert.equal(await h.env.set.canWrite(['admin', 'settings', 'networks']), true);

	const hErr = createHarness({ menuError: new Error('ubus denied') });
	assert.equal(await hErr.env.set.canWrite(['admin', 'settings', 'networks']), false);

	const hNoMenu = createHarness({ noMenuLoad: true });
	assert.equal(await hNoMenu.env.set.canWrite(['admin', 'settings', 'networks']), true);

	const note = h.env.set.readOnlyNote();
	assert.equal(note.dataset.readonlyNote, '1');
	assert.match(note.textContent, /Read-only session/);
});

/* ---------- 2. management.js read-only gating ---------- */

test('management.js hides Download backup, Restore from backup, restart, password, update, and snapshot mutators in read-only mode', async () => {
	const rpcCalls = [];
	const h = createHarness({
		url: 'https://router.test/admin/settings/management#backups',
		menuTree: makeMenuTree(['admin', 'settings', 'management'], { satisfied: true, readonly: true }),
		rpcHandler: (object, method) => async (...args) => {
			rpcCalls.push([object, method, args]);
			if (object === 'easywrt.backup' && method === 'list')
				return { ok: true, snapshots: [ { id: '20261229-010000', created: 1798500000, size: 2048, note: 'Snap' } ], max_snapshots: 5, free_kb: 4096 };
			if (object === 'easywrt.update' && method === 'status')
				return { current: '1.0.0', latest: '1.1.0', update_available: true, auto: false };
			if (object === 'easywrt.addons' && method === 'inventory')
				return { mode: 'core', capabilities: {}, packages: [] };
			if (object === 'easywrt' && method === 'dependencies')
				return { missing: {} };
			return { ok: true };
		}
	});

	const mgmt = h.load('view/cortex/set/management');
	const loaded = await mgmt.load();
	assert.equal(loaded[loaded.length - 1], false);
	const root = mgmt.render(loaded);
	h.document.body.append(root);
	await flush();

	const backups = root.querySelector('[data-sec="backups"]');
	assert.ok(backups);
	assert.equal(backups.querySelector('a[href="/admin/system/flash"]'), null);
	assert.equal(backups.querySelector('button'), null);
	assert.match(backups.textContent, /Backups and restores require administrator write access\./);
	assert.match(backups.textContent, /Snap/);

	const labels = buttonTexts(root);
	for (const forbidden of [ 'Download backup', 'Restore from backup', 'Restart', 'Check now', 'Install', 'Save snapshot' ])
		assert.equal(labels.includes(forbidden), false, `unexpected button: ${forbidden}`);
	assert.equal(root.querySelector('.u-mgmt-restart'), null);
	assert.equal(root.querySelector('button.u-danger'), null);

	const before = rpcCalls.length;
	await mgmt.checkUpdates();
	await mgmt.retryCleanup();
	await mgmt.confirmUpdate();
	await mgmt.createSnapshot();
	await mgmt.downloadSnapshot('20261229-010000');
	await mgmt.deleteSnapshot('20261229-010000');
	assert.equal(rpcCalls.length, before);
	assert.equal(h.rpcMutations.length, 0);
});

/* ---------- 3. All 12 Settings views in read-only mode ---------- */

test('zones.js and fw.pairForm enforce read-only UI and block mutations', async () => {
	const h = createHarness({
		menuTree: makeMenuTree(['admin', 'settings', 'policy', 'zones'], { satisfied: true, readonly: true })
	});
	const fw = h.load('cortex/fw');
	const zones = h.load('view/cortex/set/zones', { fw });

	const readonlyForm = fw.pairForm(
		{
			zones: [ { id: 'lan', name: 'lan', color: '#006fff' }, { id: 'wan', name: 'wan', color: '#ef4444' } ],
			base: () => 'REJECT',
			defaultForward: () => 'REJECT',
			label: (z) => z
		},
		'lan', 'wan', () => {}, true
	);
	assert.equal(buttonTexts(readonlyForm).includes('Save'), false);
	for (const ctrl of readonlyForm.querySelectorAll('input, select, textarea'))
		assert.equal(ctrl.disabled, true);

	const m = await fw.load();
	const loaded = [ m, await h.env.set.canWrite(['admin', 'settings', 'policy', 'zones']) ];
	const root = zones.render(loaded);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	for (const forbidden of [ 'Create Zone', 'Create Policy', 'Reorder' ])
		assert.equal(buttonTexts(root).includes(forbidden), false);
	zones.edit('lan');
	assert.equal(h.drawerCalls.length, 0);
	assert.equal(h.uciMutations.length, 0);
});

test('objects.js enforces read-only UI and blocks edit()', async () => {
	const h = createHarness({
		menuTree: makeMenuTree(['admin', 'settings', 'policy', 'objects'], { satisfied: true, readonly: true }),
		uciSections: (cfg, type) => (cfg === 'firewall' && type === 'ipset')
			? [ { '.name': 's1', name: 'office_nets', match: 'src_net', entry: ['10.0.0.0/24'] } ]
			: []
	});
	const objects = h.load('view/cortex/set/objects');
	const loaded = await objects.load();
	const root = objects.render(loaded);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	assert.equal(buttonTexts(root).includes('Create New Object'), false);
	assert.equal(root.querySelector('tr.u-click'), null);
	objects.edit({ '.name': 's1', name: 'office_nets' });
	assert.equal(h.drawerCalls.length, 0);
	assert.equal(h.uciMutations.length, 0);
});

test('policytable.js enforces read-only UI, blocks edit/create, and keeps UPnP inspection readable', async () => {
	const h = createHarness({
		menuTree: makeMenuTree(['admin', 'settings', 'policy', 'table'], { satisfied: true, readonly: true }),
		uciSections: (cfg, type) => (cfg === 'network' && type === 'rule')
			? [ { '.name': 'r1', name: 'Port rule', sport: '443', uidrange: '1000-2000', dest: '10.0.0.0/24' } ]
			: [],
		rpcHandler: (object, method) => async () => {
			if (object === 'luci.upnp' && method === 'get_status') return { rules: [] };
			return {};
		}
	});
	const fw = h.load('cortex/fw');
	const pt = h.load('view/cortex/set/policytable', { fw });
	const m = await fw.load();
	const root = pt.render([ m, { rules: [] }, false, false ]);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	assert.match(root.textContent, /sport 443/);
	assert.match(root.textContent, /uid 1000-2000/);
	assert.equal(buttonTexts(root).some((t) => /Create|New/.test(t)), false);
	pt.create();
	pt.host(null);
	pt.editDns(null);
	pt.editFwd({ '.name': 'f1', name: 'Web' });
	pt.editPbr(null);
	assert.equal(h.drawerCalls.length, 0);
	assert.equal(h.uciMutations.length, 0);
});

test('routing.js enforces read-only UI and blocks route creation/editing', async () => {
	const h = createHarness({
		url: 'https://router.test/admin/settings/policy/routing#new',
		menuTree: makeMenuTree(['admin', 'settings', 'policy', 'routing'], { satisfied: true, readonly: true }),
		uciSections: (cfg, type) => (cfg === 'network' && type === 'route')
			? [ { '.name': 'rt1', target: '10.10.0.0/24', gateway: '192.168.1.2', interface: 'lan' } ]
			: []
	});
	const fw = h.load('cortex/fw');
	const routing = h.load('view/cortex/set/routing', { fw });
	const loaded = await routing.load();
	const root = routing.render(loaded);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	assert.equal(buttonTexts(root).includes('Create New Route'), false);
	routing.edit({ '.name': 'rt1', target: '10.10.0.0/24' });
	assert.equal(h.drawerCalls.length, 0);
	assert.equal(h.uciMutations.length, 0);
});

test('notify.js disables form controls and hides Save / Send test in read-only mode', async () => {
	const h = createHarness({
		menuTree: makeMenuTree(['admin', 'settings', 'notify'], { satisfied: true, readonly: true }),
		rpcHandler: (object, method) => async (...args) => {
			if (object === 'easywrt.notify' && method === 'status') {
				return {
					enabled: true,
					webhook: { url: 'https://hooks.example/test', set: true },
					events: { wan_down: true, wan_up: true, ap_offline: false, update_available: true }
				};
			}
			h.rpcMutations.push([object, method, args]);
			return { ok: true };
		}
	});
	const notify = h.load('view/cortex/set/notify');
	const loaded = await notify.load();
	const root = notify.render(loaded);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	assert.equal(buttonTexts(root).includes('Save'), false);
	assert.equal(buttonTexts(root).includes('Send test'), false);
	for (const ctrl of root.querySelectorAll('input, select, textarea'))
		assert.equal(ctrl.disabled, true);
	assert.equal(h.rpcMutations.length, 0);
});

test('activity.js hides mutating DNS/count actions and blocks configure() in read-only mode', async () => {
	const activityCalls = [];
	const h = createHarness({
		menuTree: makeMenuTree(['admin', 'settings', 'activity'], { satisfied: true, readonly: true })
	});
	const activityMod = {
		snapshot: async () => ({
			ready: true, enabled: true, available: true, running: true, source: 'dnsmasq', configured_source: 'dnsmasq',
			adguard: true, adguard_available: true, adguard_running: true, adguard_configured: true,
			dnsmasq_querylog: true, counts: { total: 42 }, total: 42, rows: []
		}),
		status: async () => ({
			ready: true, enabled: true, available: true,
			running: true,
			source: 'dnsmasq',
			configured_source: 'dnsmasq',
			adguard: true,
			adguard_available: true,
			adguard_running: true,
			adguard_configured: true,
			dnsmasq_querylog: true,
			counts: { total: 42 }
		}),
		configure: async (opts) => { activityCalls.push(opts); return { ok: true }; },
		message: () => ''
	};
	const recognitionMod = { summary: () => null, ranking: () => [] };
	const view = h.load('view/cortex/set/activity', { activity: activityMod, recognition: recognitionMod });
	const loaded = await view.load();
	const root = view.render(loaded);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	const labels = buttonTexts(root);
	for (const forbidden of [ 'Use AdGuard Home', 'Use dnsmasq', 'Reset counts', 'Stop and clear' ])
		assert.equal(labels.includes(forbidden), false, `unexpected action: ${forbidden}`);
	assert.equal(activityCalls.length, 0);

	// The opposite source direction must hide the switch to dnsmasq as well.
	const adguardView = h.load('view/cortex/set/activity', { activity: {
		...activityMod,
		snapshot: async () => ({ ...(await activityMod.snapshot()), source: 'adguard', configured_source: 'adguard', adguard_configured: true }),
		status: async () => ({ ...(await activityMod.status()), source: 'adguard', configured_source: 'adguard', adguard_configured: true })
	}, recognition: recognitionMod });
	const adguardRoot = adguardView.render(await adguardView.load());
	const adguardLabels = buttonTexts(adguardRoot);
	for (const forbidden of [ 'Use AdGuard Home', 'Use dnsmasq', 'Reset counts', 'Stop and clear' ])
		assert.equal(adguardLabels.includes(forbidden), false, `unexpected action: ${forbidden}`);
	assert.equal(activityCalls.length, 0);
});

test('networks.js enforces read-only UI, opens a read-only details drawer, and blocks edit/save/remove', async () => {
	const h = createHarness({
		url: 'https://router.test/admin/settings/networks#new',
		menuTree: makeMenuTree(['admin', 'settings', 'networks'], { satisfied: true, readonly: true }),
		uciSections: (cfg, type) => {
			if (cfg === 'network' && type === 'interface')
				return [ { '.name': 'lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0', dns: [ '9.9.9.9' ] } ];
			if (cfg === 'dhcp' && type === 'dhcp')
				return [ { '.name': 'lan', interface: 'lan', leasetime: '12h', start: '50', limit: '100', dhcp_option: [ '6,1.1.1.1 8.8.8.8' ], ra: 'disabled', dhcpv6: 'server' } ];
			return [];
		},
		data: {
			ip2n: (ip) => {
				const p = String(ip).split('.').map(Number);
				return p.length === 4 && p.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)
					? ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0 : null;
			},
			n2ip: (n) => [ n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255 ].join('.'),
			netOf: (ip, bits) => {
				const n = typeof ip === 'number' ? ip : ((p) => ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0)(String(ip).split('.').map(Number));
				return (n & (bits > 0 ? (0xffffffff << (32 - bits)) >>> 0 : 0)) >>> 0;
			}
		}
	});
	const vlan = h.load('cortex/vlan');
	const vui = {
		io: h.env.uci,
		profileEditor: () => E_stub(h),
		vlanTag: (v) => v ? String(v) : 'Native',
		label: (n) => n
	};
	function E_stub(harness) { return harness.env.E('div'); }
	const networks = h.load('view/cortex/set/networks', { vlan, vui });
	const loaded = await networks.load();
	const root = networks.render(loaded);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	assert.equal(buttonTexts(root).includes('Create New'), false);
	const row = root.querySelector('tr.u-click');
	assert.ok(row);
	assert.equal(row.getAttribute('aria-label'), 'View lan');
	networks.edit(null);
	assert.equal(h.drawerCalls.length, 0);
	const lan = networks.nets()[0];
	networks.edit(lan);
	assert.equal(h.drawerCalls.length, 1);
	const panel = h.drawerCalls[0].body();
	assert.match(panel.textContent, /9\.9\.9\.9/);
	assert.match(panel.textContent, /1\.1\.1\.1 8\.8\.8\.8/);
	assert.match(panel.textContent, /12h/);
	assert.match(panel.textContent, /192\.168\.1\.50/);
	assert.match(panel.textContent, /192\.168\.1\.149/);
	assert.match(panel.textContent, /Router Advertisement/);
	assert.match(panel.textContent, /DHCPv6 Server/);
	assert.match(panel.textContent, /Off/);
	assert.match(panel.textContent, /On/);
	assert.equal(panel.querySelector('input, select, textarea, button'), null);
	await networks.save({}, 'lan');
	await networks.remove('lan');
	assert.equal(h.uciMutations.length, 0);
});

test('internet.js and embedded speedtest/latency/multiwan settings enforce read-only mode', async () => {
	const h = createHarness({
		url: 'https://router.test/admin/settings/internet#new',
		menuTree: makeMenuTree(['admin', 'settings', 'internet'], { satisfied: true, readonly: true }),
		optionalModules: {}
	});
	const speedtest = h.load('cortex/speedtest');
	const latency = h.load('cortex/latency');
	const multiwan = h.load('cortex/multiwan');

	// Verify embedded helpers directly in read-only mode
	const wrap = (n) => h.env.E('div', {}, n);
	const stEl = wrap(speedtest.settings(
		h.env.set,
		{ enabled: true, interval: 'daily', time: '03:00' },
		[],
		() => { h.rpcMutations.push(['speedtest.configure']); },
		null,
		{ readonly: true }
	));
	assert.equal(buttonTexts(stEl).includes('Save'), false);
	for (const ctrl of stEl.querySelectorAll('input, select')) assert.equal(ctrl.disabled, true);

	const latEl = wrap(latency.settings(
		h.env.set,
		{ enabled: true, interval: 60, targets: [ { host: '1.1.1.1', label: 'Cloudflare' } ] },
		{ readonly: true }
	));
	assert.equal(buttonTexts(latEl).includes('Save'), false);
	for (const ctrl of latEl.querySelectorAll('input, select')) assert.equal(ctrl.disabled, true);

	const mwEl = wrap(multiwan.settings(
		h.env.set,
		{ enabled: true, mode: 'failover', members: [ { name: 'wan', interface: 'wan', metric: 10, weight: 1 } ] },
		() => {},
		{ readonly: true }
	));
	assert.equal(buttonTexts(mwEl).includes('Save'), false);
	for (const ctrl of mwEl.querySelectorAll('input, select')) assert.equal(ctrl.disabled, true);

	const wan = {
		wans: () => [ { id: 'wan', name: 'Primary WAN', proto: 'dhcp', device: 'wan', up: true, ip: '203.0.113.10', gw: '203.0.113.1', ipv4: '203.0.113.10' } ],
		meta: () => ({ label: 'DHCP' }),
		protoLabel: () => 'DHCP',
		downWhy: () => '',
		baseDev: (d) => d || 'wan',
		vid: () => null,
		ip: () => '203.0.113.10'
	};
	const wanform = { load: async () => ({}), portLabel: () => 'WAN' };
	const chart = { line: () => h.env.E('div') };
	const vui = {};
	const internet = h.load('view/cortex/set/internet', { wan, wanform, chart, vui });
	const loaded = await internet.load();
	assert.equal(internet.writable, false);
	const root = internet.render(loaded);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	assert.equal(buttonTexts(root).includes('Add connection'), false);
	assert.equal(root.querySelector('tr.u-click'), null);
	internet.edit({ id: 'wan' });
	internet.newPage();
	internet.editWifi();
	await internet.save({}, 'wan');
	await internet.remove('wan');
	assert.equal(h.drawerCalls.length, 0);
	assert.equal(h.uciMutations.length, 0);
	assert.equal(h.rpcMutations.length, 0);
});

test('internet.js read-only Smart Queues cell offers View and opens the drawer read-only', async () => {
	const h = createHarness({
		url: 'https://router.test/admin/settings/internet',
		menuTree: makeMenuTree(['admin', 'settings', 'internet'], { satisfied: true, readonly: true }),
		optionalModules: {}
	});
	const seen = [];
	const wanform = {
		have: { sqm: true },
		sqm: {
			extras: () => ({ configured: true, configuredEnabled: true, autorate: null }),
			direct(s, n, speed, readonly) {
				seen.push([ n, readonly ]);
				return {
					node: h.env.E('div', {}, [ 'Smart Queues' ]),
					autoNode: h.env.E('div', {}, [ 'Automatic speed' ]),
					rebuildSqm() {},
					stopAutorate() {}
				};
			},
			refreshStatus: async () => ({ ok: true })
		}
	};
	const view = h.load('view/cortex/set/internet', { wan: { wans: () => [], meta: () => ({}), protoLabel: () => 'DHCP', downWhy: () => '', baseDev: (d) => d || 'wan', vid: () => null, ip: () => '' }, wanform, chart: { line: () => h.env.E('div') }, vui: {} });
	const ctx = { writable: false, sqmAvailable: true, speedForWan: () => null, list() {} };
	view.openSqm.call(ctx, { '.name': 'wan', proto: 'dhcp', device: 'wan' });
	assert.equal(h.drawerCalls.length, 1);
	assert.match(h.drawerCalls[0].title, /Smart Queues/);
	assert.deepEqual(seen, [[ 'wan', true ]]);
});

test('repeater box and WAN subnet clash box offer no write actions to read-only sessions', () => {
	const h = createHarness({});
	const repeater = {
		want: () => null, available: () => true, hasAp: () => false, v6: () => true,
		check: () => ({ why: null })
	};
	const rpui = h.load('cortex/repeaterui', { repeater, data: Object.assign({}, h.env.data, { bandOf: () => null }) });
	const live = [ { interface: 'wwan', up: true, 'ipv4-address': [ { address: '192.168.1.10' } ] } ];
	const r = { net: 'wwan', lan: 'lan', radio: 'radio0', s: { ssid: 'Main' }, ours: true };

	const ro = h.env.E('div', {}, rpui.box(r, live, null));
	assert.match(ro.textContent, /Read-only session/);
	assert.equal(buttonTexts(ro).includes('Edit WiFi'), false);
	assert.equal(buttonTexts(ro).includes('Stop Extending'), false);
	assert.equal(buttonTexts(ro).includes('Remove'), false);
	assert.equal(ro.querySelector('tr.u-click'), null);

	const rw = h.env.E('div', {}, rpui.box(r, live, () => {}));
	assert.equal(buttonTexts(rw).includes('Edit WiFi'), true);
	assert.equal(buttonTexts(rw).includes('Stop Extending'), true);
	assert.equal(buttonTexts(rw).includes('Remove'), true);

	const wifiwan = {
		clashes: () => [ { wan: 'wan', wanNet: '192.168.1.0/24', lan: 'lan', lanNet: '192.168.1.0/24' } ],
		moveTarget: () => ({ cidr: '192.168.2.1/24', address: '192.168.2.1' })
	};
	const set = { wans: () => [ { '.name': 'wan' } ], cidr: () => '192.168.1.1/24', info: (x) => x, box: (t, i, b, l) => h.env.E('section', {}, [].concat(b || [], l || [])) };
	const wwui = h.load('cortex/wifiwanui', { wifiwan, set });
	const ifaces = [ { interface: 'wan', 'ipv4-address': [ { address: '192.168.1.2', mask: 24 } ] } ];

	const roClash = h.env.E('div', {}, wwui.clashBoxes(ifaces, false));
	assert.match(roClash.textContent, /Move one of the two networks/);
	assert.equal(buttonTexts(roClash).length, 0);

	const rwClash = h.env.E('div', {}, wwui.clashBoxes(ifaces, true));
	assert.equal(buttonTexts(rwClash).some((t) => /Move/.test(t)), true);
});

test('internet.js does not offer repeater setup or subnet moves in read-only sessions', async () => {
	const run = async (readonly) => {
		const calls = { pending: 0, clashWritable: [] };
		const modules = {
			'cortex.wifiwan': { build: () => ({ form: h.env.E('div'), save() {} }), clashBoxes: () => [], noRadios: () => h.env.E('div'), uplink: () => ({ net: 'wwan', s: { ssid: 'Main' } }), save() {}, radios: () => [], isUplink: () => true, remove() {} },
			'cortex.wifiwanui': { build: () => ({ form: h.env.E('div'), save() {} }), clashBoxes: (x, w) => { calls.clashWritable.push(w); return []; }, noRadios: () => h.env.E('div') },
			'cortex.repeater': { find: () => null, want: () => null, available: () => true, hasAp: () => false, v6: () => true, check: () => ({ why: null }) },
			'cortex.repeaterui': { box: () => h.env.E('div'), pending: () => { calls.pending++; return h.env.E('div'); }, extend() {} }
		};
		const tree = makeMenuTree(['admin', 'settings', 'internet'], { satisfied: true, readonly });
		tree.children.admin.children.wifi = { satisfied: true, readonly };
		const h = createHarness({
			url: 'https://router.test/admin/settings/internet',
			menuTree: tree,
			optionalModules: modules
		});
		const wan = { wans: () => [], meta: () => ({}), protoLabel: () => 'DHCP', downWhy: () => '', baseDev: (d) => d || 'wan', vid: () => null, ip: () => '' };
		const internet = h.load('view/cortex/set/internet', { wan, wanform: { load: async () => ({}), portLabel: () => 'WAN' }, chart: { line: () => h.env.E('div') }, vui: {} });
		const loaded = await internet.load();
		internet.render(loaded);
		return calls;
	};

	const ro = await run(true);
	assert.equal(ro.pending, 0);
	assert.deepEqual(ro.clashWritable, [ false ]);
	const rw = await run(false);
	assert.equal(rw.pending, 1);
	assert.deepEqual(rw.clashWritable, [ true ]);
});

test('wifi.js enforces read-only UI, disables channel plan controls, and blocks mutations', async () => {
	const h = createHarness({
		url: 'https://router.test/admin/wifi#new',
		menuTree: makeMenuTree(['admin', 'wifi'], { satisfied: true, readonly: true }),
		uciSections: (cfg, type) => {
			if (cfg === 'wireless' && type === 'wifi-device')
				return [ { '.name': 'radio0', band: '5g', channel: '36', htmode: 'HE80', country: 'US' } ];
			if (cfg === 'wireless' && type === 'wifi-iface')
				return [ { '.name': 'w0', device: 'radio0', mode: 'ap', ssid: 'HomeWiFi', network: 'lan', encryption: 'sae-mixed', key: 'secret123' } ];
			return [];
		},
		rpcHandler: (object, method) => async () => {
			if (object === 'easywrt.wifi' && method === 'schedules')
				return { ok: true, schedules: [ { ssid: 'HomeWiFi', enabled: true, paused: false, days: ['1', '2'], pause_start: '22:00', pause_end: '06:00' } ] };
			return {};
		}
	});
	const radio = {
		devices: () => [ { '.name': 'radio0', band: '5g', channel: '36', htmode: 'HE80', country: 'US' } ],
		ifaces: () => [ { '.name': 'w0', device: 'radio0', mode: 'ap', ssid: 'HomeWiFi', network: 'lan', encryption: 'sae-mixed', key: 'secret123' } ],
		band: () => '5g',
		widthOf: (m) => m ? m.replace(/\D+/g, '') : '20',
		widths: () => ['20', '40', '80'],
		meta: () => ({ band: '5 GHz', channels: [36, 40], widths: ['HE80'] }),
		BAND: { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' },
		STATE: { stopped: 'Stopped', off: 'Off', watching: 'Monitoring', suggestion: 'Suggestion' },
		bandLabel: () => '5 GHz',
		widthLabel: (w) => w || 'Auto',
		powerLabel: () => 'Auto'
	};
	const vlan = { model: () => ({ nets: [ { id: 'lan', name: 'Default' } ], profiles: [], ports: [], bridges: [], vidOfNet: () => null }) };
	const vui = { io: h.env.uci, label: (n) => n };
	const wifiwan = { load: async () => null };
	const repeater = { load: async () => null };

	const wifi = h.load('view/cortex/set/wifi', { radio, vlan, vui, wifiwan, repeater });
	const loaded = await wifi.load();
	assert.equal(wifi.writable, false);
	const root = wifi.render(loaded);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	const labels = buttonTexts(root);
	for (const forbidden of [ 'Create New', 'Create Guest Network', 'Create IoT Network', 'Save', 'Apply' ])
		assert.equal(labels.includes(forbidden), false, `unexpected button: ${forbidden}`);
	const row = root.querySelector('tr.u-click');
	assert.ok(row, 'read-only rows open a detail drawer');
	row.dispatchEvent(new h.window.Event('click', { bubbles: true }));
	assert.equal(h.drawerCalls.length, 1);
	const detail = h.drawerCalls[0].body();
	assert.match(detail.textContent, /HomeWiFi/);
	assert.match(detail.textContent, /Password/);
	assert.match(detail.textContent, /22:00/);
	assert.match(detail.textContent, /Mon, Tue/);
	assert.doesNotMatch(detail.textContent, /secret123/);
	assert.match(root.textContent, /22:00/);

	wifi.edit(null);
	wifi.editRadio('radio0');
	await wifi.save();
	await wifi.savePlan();
	assert.equal(h.drawerCalls.length, 1);
	assert.equal(h.uciMutations.length, 0);
});

test('wifi.js read-only details treat psk and psk-mixed as password and edit never renders the key', async () => {
	const h = createHarness({
		url: 'https://router.test/admin/wifi#new',
		menuTree: makeMenuTree(['admin', 'wifi'], { satisfied: true, readonly: true }),
		uciSections: (cfg, type) => {
			if (cfg === 'wireless' && type === 'wifi-device')
				return [ { '.name': 'radio0', band: '5g', channel: '36', htmode: 'HE80', country: 'US' } ];
			if (cfg === 'wireless' && type === 'wifi-iface')
				return [
					{ '.name': 'w0', device: 'radio0', mode: 'ap', ssid: 'Legacy', network: 'lan', encryption: 'psk', key: 'legacy-secret' },
					{ '.name': 'w1', device: 'radio0', mode: 'ap', ssid: 'Mixed', network: 'lan', encryption: 'psk-mixed', key: 'mixed-secret' },
					{ '.name': 'w2', device: 'radio0', mode: 'ap', ssid: 'Open', network: 'lan', encryption: 'none' }
				];
			return [];
		}
	});
	const radio = {
		devices: () => [ { '.name': 'radio0', band: '5g', channel: '36', htmode: 'HE80', country: 'US' } ],
		ifaces: () => [],
		band: () => '5g', widthOf: (m) => m ? m.replace(/\D+/g, '') : '20', widths: () => ['20', '40', '80'],
		meta: () => ({ band: '5 GHz', channels: [36, 40], widths: ['HE80'] }),
		BAND: { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' },
		STATE: { stopped: 'Stopped', off: 'Off', watching: 'Monitoring', suggestion: 'Suggestion' },
		bandLabel: () => '5 GHz', widthLabel: (w) => w || 'Auto', powerLabel: () => 'Auto'
	};
	const vlan = { model: () => ({ nets: [ { id: 'lan', name: 'Default' } ], profiles: [], ports: [], bridges: [], vidOfNet: () => null }) };
	const wifi = h.load('view/cortex/set/wifi', { radio, vlan, vui: { io: h.env.uci, label: (n) => n }, wifiwan: { load: async () => null }, repeater: { load: async () => null } });
	await wifi.load();
	const groups = wifi.groups();
	for (const [ ssid, expected, secret ] of [ ['Legacy', 'Set', 'legacy-secret'], ['Mixed', 'Set', 'mixed-secret'], ['Open', 'Not needed', null] ]) {
		const before = h.drawerCalls.length;
		wifi.edit(groups.find((g) => g.ssid === ssid));
		assert.equal(h.drawerCalls.length, before + 1);
		const text = h.drawerCalls[h.drawerCalls.length - 1].body().textContent;
		assert.match(text, new RegExp('Password' + expected));
		if (secret) assert.doesNotMatch(text, new RegExp(secret));
		assert.equal(h.drawerCalls[h.drawerCalls.length - 1].body().querySelector('input'), null);
	}
});

test('vpn.js enforces read-only UI and blocks server/peer/client creation and editing', async () => {
	const h = createHarness({
		menuTree: makeMenuTree(['admin', 'settings', 'vpn'], { satisfied: true, readonly: true })
	});
	const wg = {
		missing: async () => [],
		instances: async () => ({}),
		servers: () => [ { '.name': 'wg0', listen_port: '51820', addresses: ['10.8.0.1/24'], cortex_endpoint: 'vpn.example.com', cortex_dns: ['10.8.0.1'], private_key: 'VPN-PRIVATE-KEY' } ],
		peers: () => [],
		peersOf: () => [],
		handshake: () => null,
		clients: () => [ { '.name': 'wg1', name: 'Exit Node', endpoint_host: 'vpn.example', endpoint_port: '51820' } ],
		clientIfaces: () => [ { '.name': 'wg2', cortex_name: 'Remote office', cortex_networks: [ 'lan' ], cortex_devices: [ 'AA:BB:CC:DD:EE:FF' ], cortex_killswitch: '0', private_key: 'VPN-CLIENT-KEY', preshared_key: 'VPN-CLIENT-PSK' } ],
		clientNetworks: () => [],
		clientStatus: () => 'Connected',
		clientEndpoint: () => 'vpn.example:51820',
		clientHandshake: () => '-',
		label: (s) => s['.name'],
		v4: () => '10.8.0.1/24',
		online: () => false,
		peerStats: () => null,
		net: () => '10.8.0.0/24',
		endpoint: () => ''
	};
	const vpn = h.load('view/cortex/set/vpn', { wg });
	const loaded = await vpn.load();
	const root = vpn.render(loaded);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	assert.equal(buttonTexts(root).includes('Create New'), false);
	assert.equal(root.querySelector('tr.u-click'), null);
	assert.equal(buttonTexts(root).includes('Import VPN'), false);
	assert.match(root.textContent, /vpn\.example\.com/);
	assert.match(root.textContent, /10\.8\.0\.1/);
	assert.match(root.textContent, /Remote office/);
	assert.match(root.textContent, /AA:BB:CC:DD:EE:FF/);
	assert.match(root.textContent, /Kill switch/);
	assert.match(root.textContent, /FFOff/);
	assert.doesNotMatch(root.textContent, /VPN-PRIVATE-KEY/);
	assert.doesNotMatch(root.textContent, /VPN-CLIENT-KEY/);
	assert.doesNotMatch(root.textContent, /VPN-CLIENT-PSK/);
	// Administrators keep the device count and get no extra columns.
	const adminText = vpn.render(Object.assign([ ...loaded ], { 8: true })).textContent;
	assert.match(adminText, /Remote office/);
	assert.doesNotMatch(adminText, /Kill switch/);
	assert.doesNotMatch(adminText, /AA:BB:CC:DD:EE:FF/);
	vpn.writable = false;
	vpn.editServer({ id: 'wg0' });
	vpn.createPeer('wg0');
	vpn.editPeer('wg0', { id: 'p1' });
	vpn.editClient({ '.name': 'wg2' });
	vpn.editClient(null);
	assert.equal(h.drawerCalls.length, 0);
	assert.equal(h.uciMutations.length, 0);
});

test('storage.js and cortex/storage.js enforce read-only UI and block location/save/erase/download mutations', async () => {
	const h = createHarness({
		menuTree: makeMenuTree(['admin', 'settings', 'storage'], { satisfied: true, readonly: true }),
		rpcHandler: (object, method) => async (...args) => {
			if (object === 'easywrt.cloud' && method === 'history_status')
				return { enabled: false, days: 30, state: 'off', passphrase: true, backup_available: true, paired: true, keep_days: 90, size: 0, pieces: 0 };
			if (object === 'easywrt.storage' && method === 'status') {
				return {
					mode: 'ram',
					active: 'ram',
					configured: 'ram',
					choices: { ram: true },
					retention_days: 30,
					drives: [ { dev: '/dev/sda1', label: 'USB', mounted: true, mount: '/mnt/usb', free_mb: 1024 } ],
					flash_free_kb: 8192
				};
			}
			h.rpcMutations.push([object, method, args]);
			return { ok: true };
		}
	});
	const storageMod = h.load('cortex/storage');
	const origRequire = h.env.L.require;
	h.env.L.require = async (mod) => mod === 'cortex.storage' ? storageMod : origRequire(mod);
	const storageView = h.load('view/cortex/set/storage');
	const loaded = await storageView.load();
	const root = storageView.render(loaded);
	await flush();

	const editor = root.querySelector('.ew-storage-editor');
	assert.ok(editor, 'storage editor renders in the same harness');
	const locations = editor.querySelectorAll('label.ew-location');
	assert.ok(locations.length >= 3, 'storage locations are rendered');
	const current = editor.querySelector('input[name="activity-storage"][value="ram"]');
	assert.ok(current, 'current storage location control is present');
	assert.equal(current.checked, true, 'saved ram location is selected');
	assert.match(editor.textContent, /Temporary memory/);
	assert.match(editor.textContent, /Internal storage/);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	const labels = buttonTexts(root);
	for (const forbidden of [
		'Save current counts', 'Use temporary memory', 'Use internal storage',
		'Disconnect drive', 'Install', 'Apply', 'Erase', 'Download JSON'
	])
		assert.equal(labels.includes(forbidden), false, `unexpected button: ${forbidden}`);
	const radios = root.querySelectorAll('input[type="radio"]');
	assert.ok(radios.length >= 3);
	for (const ctrl of radios)
		assert.equal(ctrl.disabled, true);
	assert.equal(h.rpcMutations.length, 0);

	// Read-only cloud branch shows saved status through the permitted read
	const cloudCalls = [];
	const hCloud = createHarness({
		menuTree: makeMenuTree(['admin', 'settings', 'storage'], { satisfied: true, readonly: true }),
		rpcHandler: (object, method) => async (...args) => {
			if (object === 'easywrt.storage' && method === 'status')
				return { mode: 'cloud', active: 'cloud', configured: 'cloud', choices: { cloud: true }, retention_days: 30, drives: [], flash_free_kb: 8192 };
			if (object === 'easywrt.cloud' && method === 'summary') {
				cloudCalls.push(method);
				return { configured: true, provider: 'cloudflare', interval: 15, active: true, lastUpload: 1700000000, lastError: true };
			}
			hCloud.rpcMutations.push([object, method, args]);
			return { ok: true };
		}
	});
	const cloudMod = {
		summary: () => hCloud.env.rpc.declare({ object: 'easywrt.cloud', method: 'summary' })(),
		status: () => { throw new Error('read-only panel must use summary'); },
		render: () => { throw new Error('write renderer must not be used'); }
	};
	const hCloud2 = createHarness({
		menuTree: makeMenuTree(['admin', 'settings', 'storage'], { satisfied: true, readonly: true }),
		optionalModules: { 'cortex.cloud': cloudMod },
		rpcHandler: (object, method) => async (...args) => {
			if (object === 'easywrt.storage' && method === 'status')
				return { mode: 'cloud', active: 'cloud', configured: 'cloud', choices: { cloud: true }, retention_days: 30, drives: [], flash_free_kb: 8192 };
			if (object === 'easywrt.cloud' && method === 'summary') {
				cloudCalls.push(method);
				return { configured: true, provider: 'cloudflare', interval: 15, active: true, lastUpload: 1700000000, lastError: true };
			}
			hCloud2.rpcMutations.push([object, method, args]);
			return { ok: true };
		}
	});
	const storageCloudMod = hCloud2.load('cortex/storage');
	const cloudEditor = storageCloudMod.editor({ mode: 'cloud', active: 'cloud', configured: 'cloud', choices: { cloud: true }, retention_days: 30, drives: [], flash_free_kb: 8192 }, false, { readonly: true });
	await flush(10);
	assert.ok(cloudCalls.includes('summary'));
	assert.equal(cloudCalls.includes('status'), false);
	assert.match(cloudEditor.textContent, /Upload every 15 minutes/);
	assert.match(cloudEditor.textContent, /Last upload: .*2023/);
	assert.match(cloudEditor.textContent, /last upload failed/i);
	for (const ctrl of cloudEditor.querySelectorAll('input, select, button:not(.u-fold)'))
		assert.equal(ctrl.disabled, true, `enabled control: ${ctrl.tagName} ${ctrl.name || ctrl.textContent}`);
	assert.equal(hCloud2.rpcMutations.length, 0);

	// First-run prompt stays closed for read-only sessions
	let modalShown = 0;
	const hPrompt = createHarness({
		menuTree: makeMenuTree(['admin', 'settings', 'storage'], { satisfied: true, readonly: true }),
		ui: { showModal: () => { modalShown++; } },
		rpcHandler: (object, method) => async () => {
			if (object === 'easywrt.storage' && method === 'status') return { first: true, mode: 'tmpfs', active: 'tmpfs', configured: 'tmpfs', choices: {} };
			return {};
		}
	});
	hPrompt.load('cortex/storage').prompt();
	await flush();
	assert.equal(modalShown, 0);
});

test('storage first-run prompt opens only for a writable, allowed storage route', async () => {
	const run = async (opts) => {
		let modals = 0;
		const h = createHarness(Object.assign({
			ui: { showModal: () => { modals++; } },
			rpcHandler: (object, method) => async () => {
				if (object === 'easywrt.storage' && method === 'status')
					return { first: true, mode: 'tmpfs', active: 'tmpfs', configured: 'tmpfs', choices: {} };
				return {};
			}
		}, opts));
		const storage = h.load('cortex/storage');
		await storage.prompt();
		await flush();
		return modals;
	};

	assert.equal(await run({ menuTree: makeMenuTree(['admin', 'settings', 'storage'], { satisfied: true, readonly: false }) }), 1);
	assert.equal(await run({ menuTree: makeMenuTree(['admin', 'settings', 'storage'], { satisfied: true, readonly: true }) }), 0);
	assert.equal(await run({ menuTree: makeMenuTree(['admin', 'settings', 'other'], { satisfied: true }) }), 0);
	assert.equal(await run({ menuTree: makeMenuTree(['admin', 'settings', 'storage'], { satisfied: true }), menuError: new Error('menu failed') }), 0);
});

test('chanai.js enforces read-only UI and blocks scan/apply/save operations', async () => {
	const chanaiCalls = [];
	const h = createHarness({
		menuTree: makeMenuTree(['admin', 'wifi', 'chanai'], { satisfied: true, readonly: true })
	});
	const chanaiMod = {
		settings: async () => ({ enabled: true, auto_apply: false, interval_hours: 24 }),
		history: async () => [],
		default2g: () => true,
		default5g: () => true,
		default6g: () => false,
		tabs: () => h.env.E('div', { class: 'u-tabs' }),
		radio: (st, sel) => (st?.radios || []).find((r) => r.name === sel) || null,
		status: async () => ({
			enabled: true,
			running: true,
			auto_apply: false,
			interval_hours: 24,
			radios: [
				{
					id: 'radio0',
					name: 'radio0',
					band: '5g',
					up: true,
					enabled_ai: true,
					channel: 36,
					width: 80,
					recommended: 149,
					score_current: 55,
					score_recommended: 92,
					state: 'suggestion',
					last_run: { t: 1700000000 },
					plan: {
						id: 'p1',
						trigger: 'scan',
						created: 1700000000,
						reason: 'channel quieter',
						current: { channel: 36, width: 80, score: 55, ext_busy: 0.2, neighbours: 2, cochannel: 1, noise: -90 },
						proposed: { channel: 149, width: 80, score: 92, ext_busy: 0.1, neighbours: 0, cochannel: 0, noise: -92 }
					}
				}
			]
		}),
		scan: async () => { chanaiCalls.push('scan'); return { ok: true }; },
		apply: async () => { chanaiCalls.push('apply'); return { ok: true }; },
		configure: async () => { chanaiCalls.push('configure'); return { ok: true }; },
		BAND: { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' },
		STATE: { stopped: 'Stopped', off: 'Off', watching: 'Monitoring', suggestion: 'Suggestion' },
		TRIGGER: { scan: 'Scan' },
		bandLabel: () => '5 GHz',
		scoreClass: () => 'u-good',
		fmt: { ago: () => '1m', when: () => 'now', full: () => 'now', pct: (v) => `${v}%`, dbm: (v) => `${v} dBm`, score: (v) => String(v), sentence: (s) => s }
	};
	const view = h.load('view/cortex/set/chanai', { chanai: chanaiMod });
	const loaded = await view.load();
	assert.equal(view.writable, false);
	const root = view.render(loaded);
	assert.ok(root.querySelector('[data-readonly-note="1"]'));
	assert.ok(root.querySelector('.ew-ai-plan'), 'live proposal must render for the read-only fixture');
	assert.match(root.textContent, /better channel was found/i);
	const labels = buttonTexts(root);
	for (const forbidden of [ 'Scan now', 'Scan network', 'Apply channel 149', 'Keep current', 'Save' ])
		assert.equal(labels.includes(forbidden), false, `unexpected button: ${forbidden}`);
	assert.equal(labels.some((t) => t.startsWith('Apply channel')), false, 'no channel-specific apply control');
	for (const ctrl of root.querySelectorAll('input, select'))
		assert.equal(ctrl.disabled, true);
	const fold = root.querySelector('.u-fold');
	assert.ok(fold, 'advanced disclosure should stay usable');
	assert.equal(fold.disabled, false);
	// Expanding the disclosure reveals saved thresholds, still disabled
	fold.click();
	const adv = root.querySelector('input[name="min_gain"]');
	if (adv) assert.equal(adv.disabled, true);

	await view.send('scan', { radio: 'radio0' });
	await view.scanNetwork();
	await view.confirmOptimize('radio0');
	await view.confirmApply('radio0', 149);
	assert.equal(chanaiCalls.length, 0);
	assert.equal(h.rpcMutations.length, 0);
});

test('read-only sessions see saved non-secret WAN, object, policy, route and zone details', async () => {
	// Internet: saved WAN settings, never the password
	{
		const h = createHarness({
			url: 'https://router.test/admin/settings/internet',
			menuTree: makeMenuTree(['admin', 'settings', 'internet'], { satisfied: true, readonly: true }),
			optionalModules: {}
		});
		const wan = {
			wans: () => [ { '.name': 'wan', proto: 'static', device: 'eth1', ipaddr: '203.0.113.10', netmask: '255.255.255.0',
				gateway: '203.0.113.1', dns: [ '1.1.1.1', '9.9.9.9' ], ip6addr: '2001:db8::2/64', ip6gw: '2001:db8::1',
				mtu: '1492', username: 'user@isp', password: 'WAN-PASSWORD-SECRET' } ],
			meta: () => ({}), protoLabel: () => 'Static', downWhy: () => '', baseDev: (d) => d || 'wan', vid: () => null, ip: () => ''
		};
		const view = h.load('view/cortex/set/internet', { wan, wanform: { load: async () => ({}), portLabel: () => 'WAN' }, chart: { line: () => h.env.E('div') }, vui: {} });
		const root = view.render(await view.load());
		for (const text of [ 'Saved WAN settings', '203.0.113.10/255.255.255.0', '203.0.113.1', '1.1.1.1, 9.9.9.9',
			'2001:db8::2/64 / 2001:db8::1', '1492', 'user@isp' ])
			assert.match(root.textContent, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
		assert.doesNotMatch(root.textContent, /WAN-PASSWORD-SECRET/);
		assert.equal(root.querySelector('tr.u-click'), null);
	}
	// Objects: every member shown, not just the first three
	{
		const entries = [ '10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.5' ];
		const h = createHarness({
			menuTree: makeMenuTree(['admin', 'settings', 'policy', 'objects'], { satisfied: true, readonly: true }),
			uciSections: (cfg, type) => (cfg === 'firewall' && type === 'ipset')
				? [ { '.name': 's1', name: 'office', match: 'src_ip', entry: entries } ] : []
		});
		const view = h.load('view/cortex/set/objects');
		const root = view.render(await view.load());
		for (const ip of entries) assert.match(root.textContent, new RegExp(ip.replace(/\./g, '\\.')));
		assert.doesNotMatch(root.textContent, /\+2/);
		const rw = createHarness({
			menuTree: makeMenuTree(['admin', 'settings', 'policy', 'objects'], { satisfied: true }),
			uciSections: (cfg, type) => (cfg === 'firewall' && type === 'ipset')
				? [ { '.name': 's1', name: 'office', match: 'src_ip', entry: entries } ] : []
		});
		const rwView = rw.load('view/cortex/set/objects');
		const rwRoot = rwView.render(await rwView.load());
		assert.match(rwRoot.textContent, /\+2/);
	}
	// Policy table: PBR mark and static route details
	{
		const h = createHarness({
			menuTree: makeMenuTree(['admin', 'settings', 'policy', 'table'], { satisfied: true, readonly: true }),
			uciSections: (cfg, type) => {
				if (cfg === 'network' && type === 'rule')
					return [ { '.name': 'r1', name: 'Mark rule', mark: '0x10', src: 'lan', dest: 'wan', lookup: '100', priority: '100' } ];
				if (cfg === 'network' && type === 'route')
					return [ { '.name': 'rt1', target: '10.10.0.0/24', gateway: '192.168.1.2', interface: 'lan', table: '100', metric: '50', source: '192.168.1.0/24' } ];
				return [];
			},
			data: { isMainTable: (t) => !t || t === 'main' || t === '254' },
			rpcHandler: (object, method) => async () => (object === 'luci.upnp' && method === 'get_status' ? { rules: [] } : {})
		});
		const fw = h.load('cortex/fw');
		const pt = h.load('view/cortex/set/policytable', { fw });
		const m = await fw.load();
		const root = pt.render([ m, { rules: [] }, false, false ]);
		assert.match(root.textContent, /0x10/);
		assert.match(root.textContent, /via 192\.168\.1\.2/);
		assert.match(root.textContent, /table 100/);
		assert.match(root.textContent, /metric 50/);
		assert.match(root.textContent, /from 192\.168\.1\.0\/24/);
	}
	// Zones: MSS clamping shown as text
	{
		const h = createHarness({
			menuTree: makeMenuTree(['admin', 'settings', 'policy', 'zones'], { satisfied: true, readonly: true }),
			uciSections: (cfg, type) => (cfg === 'firewall' && type === 'zone')
				? [ { '.name': 'zlan', name: 'lan', mtu_fix: '1', network: ['lan'] }, { '.name': 'zwan', name: 'wan', network: ['wan'] } ] : []
		});
		const fw = h.load('cortex/fw');
		const zones = h.load('view/cortex/set/zones', { fw });
		const m = await fw.load();
		const root = zones.render([ m, false ]);
		assert.match(root.textContent, /MSS Clamping/);
		assert.match(root.textContent, /On/);
		assert.match(root.textContent, /Off/);
	}
});

/* ---------- 4. devices.js & clients.js read-only & denied-UCI hardening ---------- */

test('writable sessions show the write controls that read-only sessions hide or disable', async () => {
	// Activity: both source directions expose the switch and the destructive actions.
	{
		const h = createHarness({ menuTree: makeMenuTree(['admin', 'settings', 'activity'], { satisfied: true }) });
		const base = {
			ready: true, enabled: true, available: true, running: true, adguard: true, adguard_available: true, adguard_running: true,
			dnsmasq_querylog: true, counts: { total: 1 }, total: 1, rows: []
		};
		for (const [ source, expectedSwitch ] of [ [ 'dnsmasq', 'Use AdGuard Home' ], [ 'adguard', 'Use dnsmasq' ] ]) {
			const activityMod = {
				snapshot: async () => ({ ...base, source, configured_source: source, adguard_configured: source === 'adguard' }),
				status: async () => ({ ...base, source, configured_source: source, adguard_configured: source === 'adguard' }),
				configure: async () => ({ ok: true }), message: () => ''
			};
			const view = h.load('view/cortex/set/activity', { activity: activityMod, recognition: { summary: () => null, ranking: () => [] } });
			const root = view.render(await view.load());
			const labels = buttonTexts(root);
			for (const control of [ expectedSwitch, 'Reset counts', 'Stop and clear' ])
				assert.ok(labels.includes(control), `${source}: missing write control ${control}`);
			assert.equal(labels.includes(source === 'dnsmasq' ? 'Use dnsmasq' : 'Use AdGuard Home'), false, `${source}: current source must not offer a switch to itself`);
			assert.equal(root.querySelector('[data-readonly-note="1"]'), null);
		}
	}
	// Storage
	{
		const h = createHarness({ menuTree: makeMenuTree(['admin', 'settings', 'storage'], { satisfied: true }) });
		const storageMod = h.load('cortex/storage');
		const origRequire = h.env.L.require;
		h.env.L.require = async (mod) => mod === 'cortex.storage' ? storageMod : origRequire(mod);
		const view = h.load('view/cortex/set/storage');
		const root = view.render(await view.load());
		await flush();
		const labels = buttonTexts(root);
		assert.ok(labels.some((t) => /Save current counts|Use temporary memory|Open JSON file|Download JSON/.test(t)), 'storage write controls appear when writable');
		assert.equal(root.querySelector('[data-readonly-note="1"]'), null);
	}
	// Chanai
	{
		const h = createHarness({ menuTree: makeMenuTree(['admin', 'wifi', 'chanai'], { satisfied: true }) });
		const chanaiMod = {
			settings: async () => ({ enabled: true, auto_apply: false, interval_hours: 24 }), history: async () => [],
			default2g: () => true, default5g: () => true, default6g: () => false, tabs: () => h.env.E('div', { class: 'u-tabs' }),
			radio: (st, sel) => (st?.radios || []).find((r) => r.name === sel) || null,
			status: async () => ({ enabled: true, auto_apply: false, interval_hours: 24, radios: [ { id: 'radio0', name: 'radio0', band: '5g', channel: 36, recommended: 149, score_current: 55, score_recommended: 92, state: 'suggestion' } ] }),
			scan: async () => ({ ok: true }), apply: async () => ({ ok: true }), configure: async () => ({ ok: true }),
			BAND: { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' }, STATE: { stopped: 'Stopped', off: 'Off', watching: 'Monitoring', suggestion: 'Suggestion' },
			bandLabel: () => '5 GHz', scoreClass: () => 'u-good',
			fmt: { ago: () => '1m', when: () => 'now', full: () => 'now', pct: (v) => `${v}%`, dbm: (v) => `${v} dBm`, score: (v) => String(v), sentence: (s) => s }
		};
		const view = h.load('view/cortex/set/chanai', { chanai: chanaiMod });
		const root = view.render(await view.load());
		const labels = buttonTexts(root);
		assert.ok(labels.some((t) => /Scan|Apply|Keep current|Save/.test(t)), 'chanai write actions appear when writable');
		assert.equal(root.querySelector('[data-readonly-note="1"]'), null);
	}
	// Internet
	{
		const h = createHarness({ url: 'https://router.test/admin/settings/internet', menuTree: makeMenuTree(['admin', 'settings', 'internet'], { satisfied: true }), optionalModules: {} });
		const wan = { wans: () => [ { '.name': 'wan', proto: 'dhcp', device: 'eth1' } ], meta: () => ({}), protoLabel: () => 'DHCP', downWhy: () => '', baseDev: (d) => d || 'wan', vid: () => null, ip: () => '' };
		const view = h.load('view/cortex/set/internet', { wan, wanform: { load: async () => ({}), portLabel: () => 'WAN' }, chart: { line: () => h.env.E('div') }, vui: {} });
		const root = view.render(await view.load());
		assert.equal(buttonTexts(root).includes('Add connection'), true);
		assert.ok(root.querySelector('tr.u-click'));
		assert.equal(root.querySelector('[data-readonly-note="1"]'), null);
	}
	// WiFi
	{
		const h = createHarness({
			menuTree: makeMenuTree(['admin', 'wifi'], { satisfied: true }),
			uciSections: (cfg, type) => {
				if (cfg === 'wireless' && type === 'wifi-device') return [ { '.name': 'radio0', band: '5g', channel: '36', htmode: 'HE80', country: 'US' } ];
				if (cfg === 'wireless' && type === 'wifi-iface') return [ { '.name': 'w0', device: 'radio0', mode: 'ap', ssid: 'HomeWiFi', network: 'lan', encryption: 'psk2', key: 'secret123' } ];
				if (cfg === 'firewall' && type === 'zone') return [ { '.name': 'zwan', name: 'wan', network: ['wan'] } ];
				return [];
			}
		});
		const radio = {
			devices: () => [ { '.name': 'radio0', band: '5g', channel: '36', htmode: 'HE80', country: 'US' } ],
			ifaces: () => [ { '.name': 'w0', device: 'radio0', mode: 'ap', ssid: 'HomeWiFi', network: 'lan', encryption: 'psk2', key: 'secret123' } ],
			band: () => '5g', widthOf: (m) => m ? m.replace(/\D+/g, '') : '20', widths: () => ['20', '40', '80'],
			meta: () => ({ band: '5 GHz', channels: [36, 40], widths: ['HE80'] }),
			BAND: { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' }, STATE: { stopped: 'Stopped', off: 'Off', watching: 'Monitoring', suggestion: 'Suggestion' },
			bandLabel: () => '5 GHz', widthLabel: (w) => w || 'Auto', powerLabel: () => 'Auto'
		};
		const view = h.load('view/cortex/set/wifi', { radio, vlan: { model: () => ({ nets: [ { id: 'lan', name: 'Default' } ], profiles: [], ports: [], bridges: [], vidOfNet: () => null }) }, vui: { io: h.env.uci, label: (n) => n }, wifiwan: { load: async () => null }, repeater: { load: async () => null } });
		const root = view.render(await view.load());
		const labels = buttonTexts(root);
		assert.ok(labels.includes('Create New'));
		assert.ok(labels.includes('Create Guest Network'));
		assert.ok(root.querySelector('tr.u-click'));
	}
	// Policytable
	{
		const h = createHarness({ menuTree: makeMenuTree(['admin', 'settings', 'policy', 'table'], { satisfied: true }), rpcHandler: (object, method) => async () => (object === 'luci.upnp' && method === 'get_status' ? { rules: [] } : {}) });
		const fw = h.load('cortex/fw');
		const pt = h.load('view/cortex/set/policytable', { fw });
		const m = await fw.load();
		const root = pt.render([ m, { rules: [] }, false, true ]);
		assert.ok(buttonTexts(root).some((t) => /Create/.test(t)));
		assert.equal(root.querySelector('[data-readonly-note="1"]'), null);
	}
	// Routing
	{
		const h = createHarness({ menuTree: makeMenuTree(['admin', 'settings', 'policy', 'routing'], { satisfied: true }), uciSections: (cfg, type) => (cfg === 'network' && type === 'route') ? [ { '.name': 'rt1', target: '10.10.0.0/24', gateway: '192.168.1.2', interface: 'lan' } ] : [] });
		const fw = h.load('cortex/fw');
		const view = h.load('view/cortex/set/routing', { fw });
		const root = view.render(await view.load());
		assert.equal(buttonTexts(root).includes('Create New Route'), true);
		view.edit({ '.name': 'rt1', target: '10.10.0.0/24' });
		assert.equal(h.drawerCalls.length, 1);
	}
});

test('devices.js hides settings tab in read-only mode and handles denied UCI loads gracefully', async () => {
	const h = createHarness({
		menuTree: makeMenuTree(['admin', 'devices'], { satisfied: true, readonly: true })
	});
	const devices = h.load('view/cortex/devices', { releases: {}, chart: {}, vui: {} });
	devices.devicesWritable = false;
	devices.wifiWritable = false;
	devices.snap = { board: { hostname: 'router', model: 'Router' }, lan: null, clients: [], radios: [], ports: [], ifaces: [], dev: {}, health: {}, aps: [] };

	const opened = [];
	devices.panel = { open: (title, tabs) => opened.push({ title, tabs }), close: () => {} };
	devices.table = { select: () => {} };
	devices.open('self');
	assert.equal(opened.length, 1);
	const tabs = opened[0].tabs || [];
	assert.equal(tabs.some((t) => t.id === 'settings' || /settings/i.test(t.label)), false);

	const roEl = h.env.E('div', {}, devices.settings());
	await flush();
	assert.equal(h.uciLoads.length, 0);
	assert.match(roEl.textContent, /Read-only session|write access/i);

	// Even when writable, denied UCI loads degrade calmly without throwing or rendering red error
	const hDenied = createHarness({
		onUciLoad: async (cfg) => { throw new Error(`Access denied for ${cfg}`); }
	});
	const devDenied = hDenied.load('view/cortex/devices', { releases: {}, chart: {}, vui: {} });
	devDenied.devicesWritable = true;
	devDenied.wifiWritable = true;
	devDenied.snap = { board: { hostname: 'router', model: 'Router' }, lan: null, clients: [], radios: [], ports: [], ifaces: [], dev: {}, health: {}, aps: [] };
	const el = hDenied.env.E('div', {}, devDenied.settings());
	await flush();
	assert.ok(el);
	assert.equal(el.querySelector('.u-bad'), null);
	assert.match(el.textContent, /not available|unavailable|permission|access/i);

	// Network loading is not enough: without the system config the editor stays closed
	const hPartial = createHarness({
		onUciLoad: async (cfg) => { if (cfg === 'system') throw new Error('Access denied for system'); }
	});
	const devPartial = hPartial.load('view/cortex/devices', { releases: {}, chart: {}, vui: {} });
	devPartial.devicesWritable = true;
	devPartial.wifiWritable = false;
	devPartial.snap = { board: { hostname: 'router', model: 'Router' }, lan: null, clients: [], radios: [], ports: [], ifaces: [], dev: {}, health: {}, aps: [] };
	const partialEl = hPartial.env.E('div', {}, devPartial.settings());
	await flush();
	assert.match(partialEl.textContent, /not available/i);
	assert.equal(partialEl.querySelector('input'), null);
});

test('devices.js fails closed when the menu tree cannot be loaded or the node is missing', async () => {
	const h = createHarness({ noMenuLoad: true });
	const d = h.load('view/cortex/devices', { releases: {}, chart: {}, vui: {} });
	await d.load();
	assert.equal(d.devicesWritable, true, 'without LuCI menu API the page keeps its old behaviour');

	const denied = createHarness({ menuTree: makeMenuTree(['admin', 'settings', 'internet'], { satisfied: true }) });
	const d2 = denied.load('view/cortex/devices', { releases: {}, chart: {}, vui: {} });
	await d2.load();
	assert.equal(d2.devicesWritable, false);
	assert.equal(d2.wifiWritable, false);

	const failed = createHarness({ menuTree: null });
	failed.env.ui.menu.load = async () => { throw new Error('menu failed'); };
	const d3 = failed.load('view/cortex/devices', { releases: {}, chart: {}, vui: {} });
	await d3.load();
	assert.equal(d3.devicesWritable, false);
	assert.equal(d3.wifiWritable, false);

	const ro = createHarness({ menuTree: makeMenuTree(['admin', 'devices'], { satisfied: true, readonly: true }) });
	const d4 = ro.load('view/cortex/devices', { releases: {}, chart: {}, vui: {} });
	await d4.load();
	assert.equal(d4.devicesWritable, false);

	const rwTree = makeMenuTree(['admin', 'devices'], { satisfied: true, readonly: true });
	rwTree.children.admin.children.settings = { children: { system: { satisfied: true }, networks: { satisfied: true } } };
	rwTree.children.admin.children.wifi = { satisfied: true };
	const rw = createHarness({ menuTree: rwTree, hasViewPermission: false });
	const d5 = rw.load('view/cortex/devices', { releases: {}, chart: {}, vui: {} });
	await d5.load();
	assert.equal(d5.devicesWritable, true);
	assert.equal(d5.wifiWritable, true);
});

test('clients.js hides settings tab in read-only mode, skips UCI load, and handles denied dhcp/firewall UCI gracefully', async () => {
	const roMenu = {
		children: {
			admin: {
				children: {
					clients: { satisfied: true, readonly: true },
					network: { children: { dhcp: { satisfied: true, readonly: true } } }
				}
			}
		}
	};
	const h = createHarness({ menuTree: roMenu });
	const clients = h.load('view/cortex/clients', { chart: {} });
	await clients.load();

	const c = { mac: 'AA:BB:CC:DD:EE:FF', ip: '192.168.1.50', name: 'Laptop', display: 'Laptop', online: true, net: 'lan', rx: 0, tx: 0 };
	const opened = [];
	clients.snap = { clients: [c], board: {}, ifaces: [], dev: {}, radios: [], leases: [] };
	clients.byMac = { [c.mac]: c };
	clients.table = { select: () => {} };
	clients.panel = { open: (title, tabs) => opened.push({ title, tabs }), close: () => {} };
	clients.open(c.mac);
	assert.equal(opened.length, 1);
	assert.equal(opened[0].tabs.some((t) => t.id === 'settings'), false);

	const loadsBefore = h.uciLoads.length;
	const roEl = h.env.E('div', {}, clients.settings(c));
	await flush();
	assert.equal(h.uciLoads.length, loadsBefore);
	assert.match(roEl.textContent, /Read-only session|write access/i);

	// Even when writable, denied UCI loads degrade calmly and wolIface survives unloaded firewall UCI
	const rwMenu = {
		children: {
			admin: {
				children: {
					clients: { satisfied: true, readonly: true },
					settings: { children: { networks: { satisfied: true, readonly: false } } },
					network: { children: { dhcp: { satisfied: true, readonly: false } } }
				}
			}
		}
	};
	const hDenied = createHarness({
		menuTree: rwMenu,
		onUciLoad: async (cfg) => { throw new Error(`Access denied for ${cfg}`); },
		uciSections: (cfg) => {
			if (cfg === 'firewall') throw new Error('firewall not loaded');
			return [];
		}
	});
	const clientsDenied = hDenied.load('view/cortex/clients', { chart: {} });
	await clientsDenied.load();
	clientsDenied.snap = { clients: [c], board: {}, ifaces: [], dev: {}, radios: [], leases: [] };
	assert.doesNotThrow(() => clientsDenied.actions(c));
	const el = hDenied.env.E('div', {}, clientsDenied.settings(c));
	await flush();
	assert.ok(el);
	assert.equal(el.querySelector('.u-bad'), null);
	assert.match(el.textContent, /not available|unavailable|permission|access/i);
});

test('clients.js offers no actions when any one of the configs fails to load', async () => {
	const tree = {
		children: {
			admin: {
				children: {
					clients: { satisfied: true, readonly: true },
					settings: { children: { networks: { satisfied: true, readonly: false } } },
					network: { children: { dhcp: { satisfied: true, readonly: false } } }
				}
			}
		}
	};
	const c = { mac: 'AA:BB:CC:DD:EE:FF', ip: '192.168.1.50', name: 'Laptop', display: 'Laptop', online: true, net: 'lan', rx: 0, tx: 0 };
	for (const failed of [ 'dhcp', 'firewall', 'network', null ]) {
		const h = createHarness({
			menuTree: tree,
			onUciLoad: async (cfg) => { if (cfg === failed) throw new Error(`cannot load ${cfg}`); }
		});
		const clients = h.load('view/cortex/clients', { chart: {} });
		await clients.load();
		clients.snap = { clients: [c], board: {}, ifaces: [], dev: {}, radios: [], leases: [] };
		let offered = 0;
		clients.actions = () => { offered++; return []; };
		const el = h.env.E('div', {}, clients.settings(c));
		await flush();
		assert.equal(offered, failed ? 0 : 1, `actions with ${failed || 'nothing'} failing`);
		if (failed) assert.match(el.textContent, /not available/i);
	}
});

test('read-only columns and route source stay hidden from writable sessions', async () => {
	// WiFi Schedule column
	{
		const h = createHarness({
			menuTree: makeMenuTree(['admin', 'wifi'], { satisfied: true }),
			uciSections: (cfg, type) => {
				if (cfg === 'wireless' && type === 'wifi-device') return [ { '.name': 'radio0', band: '5g', channel: '36', htmode: 'HE80', country: 'US' } ];
				if (cfg === 'wireless' && type === 'wifi-iface') return [ { '.name': 'w0', device: 'radio0', mode: 'ap', ssid: 'HomeWiFi', network: 'lan', encryption: 'psk2', key: 'secret123' } ];
				return [];
			},
			rpcHandler: (object, method) => async () => (object === 'easywrt.wifi' && method === 'schedules'
				? { ok: true, schedules: [ { ssid: 'HomeWiFi', enabled: true, paused: false, days: ['1', '2'], pause_start: '22:00', pause_end: '06:00' } ] } : {})
		});
		const radio = {
			devices: () => [ { '.name': 'radio0', band: '5g', channel: '36', htmode: 'HE80', country: 'US' } ],
			ifaces: () => [ { '.name': 'w0', device: 'radio0', mode: 'ap', ssid: 'HomeWiFi', network: 'lan', encryption: 'psk2', key: 'secret123' } ],
			band: () => '5g', widthOf: (m) => m ? m.replace(/\D+/g, '') : '20', widths: () => ['20', '40', '80'],
			meta: () => ({ band: '5 GHz', channels: [36, 40], widths: ['HE80'] }),
			BAND: { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' }, STATE: { stopped: 'Stopped', off: 'Off', watching: 'Monitoring', suggestion: 'Suggestion' },
			bandLabel: () => '5 GHz', widthLabel: (w) => w || 'Auto', powerLabel: () => 'Auto'
		};
		const vlan = { model: () => ({ nets: [ { id: 'lan', name: 'Default' } ], profiles: [], ports: [], bridges: [], vidOfNet: () => null }) };
		const view = h.load('view/cortex/set/wifi', { radio, vlan, vui: { io: h.env.uci, label: (n) => n }, wifiwan: { load: async () => null }, repeater: { load: async () => null } });
		const root = view.render(await view.load());
		assert.doesNotMatch(root.textContent, /22:00/);
		assert.doesNotMatch(root.textContent, /Mon, Tue/);
	}
	// VPN Endpoint and DNS columns
	{
		const h = createHarness({ menuTree: makeMenuTree(['admin', 'settings', 'vpn'], { satisfied: true }) });
		const wg = {
			missing: async () => [], instances: async () => ({}),
			servers: () => [ { '.name': 'wg0', listen_port: '51820', addresses: ['10.8.0.1/24'], cortex_endpoint: 'server.example.test', cortex_dns: ['10.99.0.1'], private_key: 'VPN-PRIVATE-KEY' } ],
			peers: () => [], peersOf: () => [], handshake: () => null, clients: () => [], clientIfaces: () => [],
			clientNetworks: () => [], clientStatus: () => 'Connected', clientEndpoint: () => '', clientHandshake: () => '-',
			label: (s) => s['.name'], v4: () => '10.8.0.1/24', online: () => false, peerStats: () => null, net: () => '10.8.0.0/24', endpoint: () => ''
		};
		const view = h.load('view/cortex/set/vpn', { wg });
		const root = view.render(await view.load());
		assert.doesNotMatch(root.textContent, /server\.example\.test/);
		assert.doesNotMatch(root.textContent, /10\.99\.0\.1/);
	}
	// Policy table Mark / Route details columns and route source
	{
		const h = createHarness({
			menuTree: makeMenuTree(['admin', 'settings', 'policy', 'table'], { satisfied: true }),
			uciSections: (cfg, type) => {
				if (cfg === 'network' && type === 'rule')
					return [ { '.name': 'r1', name: 'Mark rule', mark: '0x10', src: 'lan', dest: 'wan', lookup: '100', priority: '100' } ];
				if (cfg === 'network' && type === 'route')
					return [ { '.name': 'rt1', target: '10.10.0.0/24', gateway: '192.168.1.2', interface: 'lan', table: '100', metric: '50', source: '192.168.1.0/24' } ];
				return [];
			},
			data: { isMainTable: (t) => !t || t === 'main' || t === '254' },
			rpcHandler: (object, method) => async () => (object === 'luci.upnp' && method === 'get_status' ? { rules: [] } : {})
		});
		const fw = h.load('cortex/fw');
		const pt = h.load('view/cortex/set/policytable', { fw });
		const m = await fw.load();
		const root = pt.render([ m, { rules: [] }, false, true ]);
		assert.doesNotMatch(root.textContent, /0x10/);
		assert.doesNotMatch(root.textContent, /Route details/);
		assert.doesNotMatch(root.textContent, /metric 50/);
		assert.doesNotMatch(root.textContent, /from 192\.168\.1\.0\/24/);
	}
	// Zones MSS Clamping column
	{
		const h = createHarness({
			menuTree: makeMenuTree(['admin', 'settings', 'policy', 'zones'], { satisfied: true }),
			uciSections: (cfg, type) => (cfg === 'firewall' && type === 'zone')
				? [ { '.name': 'zlan', name: 'lan', mtu_fix: '1', network: ['lan'] }, { '.name': 'zwan', name: 'wan', network: ['wan'] } ] : []
		});
		const fw = h.load('cortex/fw');
		const zones = h.load('view/cortex/set/zones', { fw });
		const m = await fw.load();
		const root = zones.render([ m, true ]);
		assert.doesNotMatch(root.textContent, /MSS Clamping/);
	}
});
