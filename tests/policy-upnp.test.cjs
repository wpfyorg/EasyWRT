'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = fs.readFileSync(
	path.join(ROOT, 'overlay/www/luci-static/resources/view/cortex/set/policytable.js'),
	'utf8'
);

function fmtDuration(s) {
	s = Math.max(0, Math.floor(+s || 0));
	const d = Math.floor(s / 86400);
	const h = Math.floor(s / 3600) % 24;
	const m = Math.floor(s / 60) % 60;
	if (d) return `${d}d ${h}h`;
	if (h) return `${h}h ${m}m`;
	if (m) return `${m}m`;
	return `${s}s`;
}

function createHarness(opts = {}) {
	const dom = new JSDOM('<!doctype html><html><body></body></html>', {
		url: `http://router.local/cgi-bin/luci/admin/settings/policy/table${opts.hash || ''}`
	});
	const { window } = dom;
	const { document } = window;

	window.String.prototype.format = function (...args) {
		let idx = 0;
		return this.replace(/%[sd]/g, () => String(args[idx++] ?? ''));
	};

	const E = (tag, attrs, children) => {
		const node = document.createElement(tag);
		for (const [ k, v ] of Object.entries(attrs || {})) {
			if (typeof v === 'function') node.addEventListener(k, v);
			else if (v != null && v !== false) node.setAttribute(k, v === true ? '' : String(v));
		}
		const flat = (c) => {
			if (Array.isArray(c)) c.forEach(flat);
			else if (c != null && c !== '') node.append(c);
		};
		flat(children);
		return node;
	};

	const domMod = {
		content(parent, children) {
			parent.replaceChildren();
			const flat = (c) => {
				if (Array.isArray(c)) c.forEach(flat);
				else if (c != null && c !== '') parent.append(c);
			};
			flat(children);
			return parent;
		}
	};

	const declaredRpcs = [];
	const rpcCalls = [];
	const uciWrites = [];
	const drawerOpens = [];
	const modalOpens = [];

	const rpc = {
		declare(spec) {
			declaredRpcs.push(spec);
			return (...args) => {
				rpcCalls.push({ spec, args });
				if (spec.object === 'luci.upnp' && spec.method === 'get_status') {
					if (typeof opts.upnpStatus === 'function') return opts.upnpStatus();
					if (opts.upnpError) return Promise.reject(opts.upnpError);
					return Promise.resolve(opts.upnpStatus);
				}
				return Promise.reject(new Error(`Unexpected RPC: ${spec.object}.${spec.method}`));
			};
		}
	};

	const uciData = opts.uci || {};
	const uci = {
		load(name) {
			if (name === 'upnpd' && opts.upnpUciError)
				return Promise.reject(opts.upnpUciError);
			if (name === 'upnpd' && !uciData.upnpd)
				return Promise.reject(new Error('No such config: upnpd'));
			return Promise.resolve([ name ]);
		},
		sections(pkg, type) {
			const list = uciData[pkg] || [];
			return type ? list.filter((s) => s['.type'] === type) : list.slice();
		},
		set(...args) { uciWrites.push([ 'set', ...args ]); },
		unset(...args) { uciWrites.push([ 'unset', ...args ]); },
		add(...args) { uciWrites.push([ 'add', ...args ]); return 'cfg_new'; },
		remove(...args) { uciWrites.push([ 'remove', ...args ]); },
		save() { uciWrites.push([ 'save' ]); return Promise.resolve(); }
	};

	const zones = opts.zones || [
		{ '.type': 'zone', '.name': 'cfg_lan', name: 'lan', network: [ 'lan' ] },
		{ '.type': 'zone', '.name': 'cfg_wan', name: 'wan', network: [ 'wan' ], masq: opts.wanMasq ? '1' : '0' }
	];
	const policies = opts.policies || [];

	const model = {
		counterNameCounts: () => ({}),
		policies: () => policies,
		zones: () => zones,
		zone: (n) => zones.find((z) => z.name === n),
		nets: (z) => z ? (Array.isArray(z.network) ? z.network : [ z.network ].filter(Boolean)) : [],
		label: (n) => n === 'lan' ? 'Internal' : n === 'wan' ? 'External' : (n || ''),
		zoneOfIp: (ip) => (opts.ipZones && opts.ipZones[ip]) || (ip && ip.startsWith('192.168.1.') ? 'lan' : null),
		protoText: (s) => String(s.proto || 'TCP/UDP').toUpperCase()
	};

	const fw = {
		hitsHead: () => "Hits", hitsCell: () => "-", fw4Name: () => null,
		on: (s) => s.enabled !== '0',
		PROTO: [ [ 'all', 'All' ], [ 'tcp udp', 'TCP/UDP' ], [ 'tcp', 'TCP' ], [ 'udp', 'UDP' ] ],
		PROTO_DEFAULT: 'tcp udp',
		ACTION: { ACCEPT: 'Allow', DROP: 'Block', REJECT: 'Reject', DNAT: 'Forward', SNAT: 'Translate' },
		load: () => Promise.resolve(model),
		pager: (rows) => [ rows, '' ],
		pairHash: (s, d) => `#src=${s}&dest=${d}`,
		editRule: () => {}
	};

	const data = {
		loadOpt: async () => { if (!uciData.upnpd) return []; await uci.load('upnpd'); return [ 'upnpd' ]; },
		splitList: (v) => Array.isArray(v) ? v.filter(Boolean) : String(v || '').trim().split(/[\s,]+/).filter(Boolean),
		netLabel: (n) => n === 'wan' ? 'WAN' : n === 'lan' ? 'LAN' : n,
		isMainTable: (t) => t == null || [ 'main', '254' ].includes(String(t)),
		isIp: (v) => /^[\d.]+$/.test(v) || /:/.test(v),
		fmtDuration,
		icon: (name) => E('span', { 'data-icon': name })
	};

	const set = {
		quiet: (p, fb) => Promise.resolve(p).catch(() => fb),
		loadOpt: async names => { for (const n of names) await uci.load(n); return names; },
		zoneOf: (iface) => zones.find((z) => (z.network || []).includes(iface)),
		mask2bits: () => 24,
		info: (text) => E('div', { 'class': 'u-sinfo' }, [ E('span', {}, [ text ]) ]),
		links: (items) => {
			const clean = (items || []).filter(Boolean);
			return clean.length ? E('div', { 'class': 'u-slinks' }, clean.map(([ t, fn ]) =>
				typeof fn === 'string'
					? E('a', { 'href': fn }, [ t ])
					: E('button', { 'type': 'button', 'class': 'u-link', 'click': fn }, [ t ])
			)) : '';
		},
		table: (cols, rows, onclick, empty) => {
			if (!rows.length && empty)
				return E('div', { 'class': 'u-sempty' }, [ empty ]);
			return E('table', { 'class': 'u-stbl' }, [
				E('thead', {}, E('tr', {}, cols.map(([ t ]) => E('th', {}, [ t ])))),
				E('tbody', {}, rows.map((r) => E('tr', {
					'class': onclick ? 'u-click' : null,
					'click': onclick ? () => onclick(r) : null
				}, cols.map(([ , fn ]) => E('td', {}, [ fn(r) ?? '-' ])))))
			]);
		}
	};

	const cui = {
		icon: (name) => E('span', { 'data-icon': name }),
		group: (id, title, body) => E('section', { 'class': 'u-fgrp', 'data-group': id }, [
			E('div', { 'class': 'u-fgrp-head' }, [ title ]),
			E('div', { 'class': 'u-fgrp-body' }, body)
		]),
		check: (label, count, checked, onchange) => E('label', { 'class': 'u-check' }, [
			E('input', { 'type': 'checkbox', 'checked': checked ? '' : null, 'change': (ev) => onchange(ev.target.checked) }),
			E('span', {}, [ label ]),
			count != null ? E('span', { 'class': 'u-cnt' }, [ `(${count})` ]) : ''
		]),
		kv: (rows) => rows.filter((r) => r && r[1] != null && r[1] !== '').map(([ k, v ]) =>
			E('div', { 'class': 'u-kv' }, [ E('span', {}, [ k ]), E('span', {}, [ v ]) ])),
		drawer: (title, build) => {
			const host = E('aside', { 'class': 'u-pnl' }, [
				E('header', { 'class': 'u-pnl-head' }, [ E('div', { 'class': 'u-pnl-title' }, [ title ]) ]),
				E('div', { 'class': 'u-pnl-body' }, [ build(() => host.remove()) ])
			]);
			document.body.appendChild(host);
			drawerOpens.push({ title, host });
			return host;
		}
	};

	const L = {
		resolveDefault: (p, fb) => Promise.resolve(p).catch(() => fb),
		url: (p) => `/cgi-bin/luci/${p}`,
		toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [ v ]
	};

	const defaultMenu = opts.upnpRoute === false
		? { children: { admin: { children: { services: { children: {} } } } } }
		: { children: { admin: { children: { services: { children: { upnp: { satisfied: true } } } } } } };
	const menuTree = opts.menu !== undefined ? opts.menu : defaultMenu;
	const ui = {
		showModal: (title) => { modalOpens.push(title); },
		hideModal: () => {},
		menu: {
			load: () => opts.menuError ? Promise.reject(opts.menuError) : Promise.resolve(menuTree)
		}
	};
	const view = { extend: (obj) => obj };

	const env = { view, dom: domMod, rpc, uci, ui, set, data, cui, fw, E, L, location: window.location, _: (s) => s };
	const instance = window.Function(...Object.keys(env), SOURCE)(...Object.values(env));

	return {
		window,
		document,
		instance,
		declaredRpcs,
		rpcCalls,
		uciWrites,
		drawerOpens,
		modalOpens,
		async mount() {
			const loaded = await instance.load();
			const root = instance.render(loaded);
			document.body.appendChild(root);
			return root;
		}
	};
}

function selectPolicyType(root, labelPrefix) {
	const labels = Array.from(root.querySelectorAll('[role="radiogroup"] label.u-check'));
	const match = labels.find((l) => l.textContent.trim().startsWith(labelPrefix));
	assert.ok(match, `Expected policy type radio starting with "${labelPrefix}", got: ${labels.map((l) => l.textContent.trim()).join(', ')}`);
	const input = match.querySelector('input[type="radio"]');
	input.checked = true;
	input.dispatchEvent(new root.ownerDocument.defaultView.Event('change', { bubbles: true }));
}

function setSearch(root, value) {
	const input = root.querySelector('input[type="search"]');
	assert.ok(input, 'Expected search input');
	input.value = value;
	input.dispatchEvent(new root.ownerDocument.defaultView.Event('input', { bubbles: true }));
}

test('hides UPnP cleanly with zero errors when luci.upnp.get_status fails and upnpd UCI is absent', async () => {
	const h = createHarness({
		upnpError: new Error('UBUS_STATUS_NOT_FOUND'),
		upnpUciError: new Error('Not found'),
		upnpRoute: false,
		policies: [
			{
				kind: 'rule', sid: 'r1', name: 'Allow HTTPS', action: 'ACCEPT',
				protoText: 'TCP', src: 'lan', dest: 'wan', srcAddr: [], destAddr: [], destPort: [ '443' ], enabled: true
			}
		]
	});

	const root = await h.mount();
	const radios = Array.from(root.querySelectorAll('[role="radiogroup"] label.u-check')).map((n) => n.textContent.trim());

	assert.ok(!radios.some((r) => /UPnP/i.test(r)), `UPnP radio should be hidden, got: ${radios.join(', ')}`);
	assert.ok(!root.querySelector('a[href*="services/upnp"]'), 'UPnP LuCI link should not render when UPnP is absent');
	assert.match(root.textContent, /Allow HTTPS/);
	assert.match(root.textContent, /Shows UCI firewall rules and port forwards\. Custom non-UCI nftables rules are not shown\./);
	assert.doesNotMatch(root.textContent, /UPnP/);

	// Verify strictly read-only RPC contract and unchanged ACL
	assert.deepEqual(
		h.declaredRpcs.map((r) => `${r.object}.${r.method}`),
		[ 'luci.upnp.get_status' ]
	);
	const acl = JSON.parse(fs.readFileSync(path.join(ROOT, 'overlay/usr/share/rpcd/acl.d/luci-app-cortex.json'), 'utf8'));
	assert.deepEqual(acl['luci-app-cortex'].read.ubus['luci.upnp'], [ 'get_status' ]);
	assert.equal(acl['luci-app-cortex'].write.ubus['luci.upnp'], undefined);
	assert.deepEqual(h.uciWrites, []);
});

test('renders active UPnP leases with WAN exposure details and read-only drawer without delete controls or Traffic column', async () => {
	const h = createHarness({
		upnpRoute: true,
		upnpStatus: {
			rules: [
				{
					num: 1,
					proto: 'tcp',
					extport: 32400,
					intaddr: '192.168.1.50',
					intport: 32400,
					host_hint: 'plex-server',
					descr: 'Plex Media Server',
					bytes: 1048576,
					packets: 1200,
					expires: 8100
				},
				{
					num: 2,
					proto: 'UDP',
					extport: 51413,
					intaddr: '192.168.1.60',
					intport: 6881,
					descr: 'BitTorrent DHT',
					expires: 3600
				}
			]
		},
		uci: {
			upnpd: [ { '.type': 'upnpd', '.name': 'config', enabled: '1', external_iface: 'wan', internal_iface: 'lan' } ],
			dhcp: [ { '.type': 'host', '.name': 'h1', ip: '192.168.1.60', name: 'seedbox' } ]
		},
		policies: [
			{
				kind: 'redirect', sid: 'fwd1', name: 'Web Server', action: 'DNAT',
				protoText: 'TCP', src: 'wan', dest: 'lan', srcAddr: [], destAddr: [ '192.168.1.10' ], destPort: [ '443' ], enabled: true
			}
		]
	});

	const root = await h.mount();

	// Visible immediately in All Policies alongside static Port Forwards
	const allRows = Array.from(root.querySelectorAll('tbody tr')).map((tr) => tr.textContent);
	assert.equal(allRows.length, 3);
	assert.ok(allRows.some((t) => t.includes('Web Server') && t.includes('Port Forwarding')));
	assert.ok(allRows.some((t) => t.includes('Plex Media Server') && t.includes('UPnP Lease') && t.includes('192.168.1.50 (plex-server)') && t.includes('32400')));
	assert.ok(allRows.some((t) => t.includes('BitTorrent DHT') && t.includes('UPnP Lease') && t.includes('192.168.1.60 (seedbox)') && t.includes('51413 → 6881')));
	assert.match(root.textContent, /Shows UCI firewall rules, port forwards, and active UPnP leases/);
	assert.match(root.textContent, /Custom non-UCI nftables rules are not shown/);
	assert.ok(root.querySelector('a[href="/cgi-bin/luci/admin/services/upnp"]'), 'Expected UPnP in LuCI link when route is allowed');

	// Switching to Port Forwarding highlights active UPnP WAN exposure with direct jump link
	selectPolicyType(root, 'Port Forwarding');
	assert.match(root.textContent, /2 active UPnP lease\(s\) also forward ports from WAN/);
	const jumpBtn = Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim() === 'View UPnP Leases');
	assert.ok(jumpBtn, 'Expected View UPnP Leases jump button on Port Forwarding view');
	jumpBtn.click();

	// Dedicated UPnP Leases view columns (no Traffic column) and formatted values
	const headers = Array.from(root.querySelectorAll('thead th')).map((th) => th.textContent.trim());
	assert.deepEqual(headers, [ 'Description', 'Protocol', 'External Port', 'Internal Target', 'Expires' ]);
	assert.equal(root.querySelector('.u-pt-new').textContent.trim(), 'Manage UPnP in LuCI');
	assert.ok(root.querySelector('a[href="/cgi-bin/luci/admin/services/upnp"]'), 'Expected Manage UPnP in LuCI link on UPnP tab when route is allowed');

	const upnpRows = Array.from(root.querySelectorAll('tbody tr'));
	assert.equal(upnpRows.length, 2);

	const cells0 = Array.from(upnpRows[0].querySelectorAll('td')).map((td) => td.textContent.trim());
	assert.deepEqual(cells0, [ 'Plex Media Server', 'TCP', '32400', '192.168.1.50:32400 (plex-server)', '2h 15m' ]);

	const cells1 = Array.from(upnpRows[1].querySelectorAll('td')).map((td) => td.textContent.trim());
	assert.deepEqual(cells1, [ 'BitTorrent DHT', 'UDP', '51413', '192.168.1.60:6881 (seedbox)', '1h 0m' ]);

	// Clicking a row opens the read-only detail drawer with zero delete buttons, no Traffic row, and LuCI UPnP link
	upnpRows[0].click();
	assert.equal(h.drawerOpens.length, 1);
	const drawer = h.drawerOpens[0].host;
	assert.match(drawer.textContent, /Dynamic UPnP \/ NAT-PMP lease/);
	assert.match(drawer.textContent, /not a static UCI port forward/i);
	assert.match(drawer.textContent, /read-only/i);
	assert.match(drawer.textContent, /192\.168\.1\.50:32400/);
	assert.match(drawer.textContent, /plex-server/);
	assert.match(drawer.textContent, /2h 15m/);
	assert.doesNotMatch(drawer.textContent, /Traffic/);
	assert.ok(drawer.querySelector('a[href="/cgi-bin/luci/admin/services/upnp"]'), 'Expected link to LuCI UPnP page when route is allowed');
	assert.ok(drawer.querySelector('a[href="/cgi-bin/luci/admin/settings/internet"]'), 'Expected link to Internet settings');
	assert.equal(drawer.querySelectorAll('input, select, textarea').length, 0, 'Read-only drawer must not have form inputs');
	assert.ok(
		!Array.from(drawer.querySelectorAll('button')).some((b) => /delete|remove|apply|save/i.test(b.textContent)),
		'Read-only drawer must not have delete/remove/save buttons'
	);
	assert.deepEqual(h.uciWrites, []);
	assert.ok(h.rpcCalls.every((c) => c.spec.method === 'get_status'));
});

test('gates all admin/services/upnp links and Manage UPnP button when miniupnpd is installed without luci-app-upnp', async () => {
	const h = createHarness({
		upnpError: new Error('UBUS_STATUS_NOT_FOUND'),
		upnpRoute: false,
		uci: {
			upnpd: [ { '.type': 'upnpd', '.name': 'config', enabled: '1' } ]
		}
	});

	const root = await h.mount();

	// All Policies: scope note must NOT mention active UPnP leases when rpcOk is false, and no UPnP link
	assert.match(root.textContent, /Shows UCI firewall rules and port forwards\. Custom non-UCI nftables rules are not shown\./);
	assert.doesNotMatch(root.textContent, /and active UPnP leases/);
	assert.equal(root.querySelector('a[href*="services/upnp"]'), null, 'No services/upnp link on All Policies when route is absent');

	// UPnP Leases tab: explains missing luci-app-upnp and omits every services/upnp link and Manage UPnP button
	selectPolicyType(root, 'UPnP Leases (0)');
	assert.match(root.textContent, /Install luci-app-upnp to view active UPnP leases\./);
	assert.doesNotMatch(root.textContent, /currently unavailable/i);
	assert.doesNotMatch(root.textContent, /and active UPnP leases/);
	assert.equal(root.querySelector('a[href*="services/upnp"]'), null, 'No services/upnp link on UPnP tab when route is absent');
	assert.equal(root.querySelector('.u-pt-new').textContent.trim(), 'Create New Policy');
	assert.ok(
		!Array.from(root.querySelectorAll('button')).some((b) => /Manage UPnP/i.test(b.textContent)),
		'Manage UPnP button must not render when admin/services/upnp route is absent'
	);

	// Clicking the sidebar primary button opens Create New Policy modal rather than navigating to a dead UPnP URL
	root.querySelector('.u-pt-new').click();
	assert.deepEqual(h.modalOpens, [ 'Create New Policy' ]);
});

test('gates admin/services/upnp links including drawer when RPC succeeds but admin/services/upnp menu route is denied', async () => {
	const h = createHarness({
		menu: { children: { admin: { children: { services: { children: { upnp: { satisfied: false } } } } } } },
		upnpStatus: {
			rules: [
				{ num: 1, proto: 'TCP', extport: 32400, intaddr: '192.168.1.50', intport: 32400, descr: 'Plex Media Server', expires: 3600 }
			]
		},
		uci: { upnpd: [ { '.type': 'upnpd', '.name': 'config', enabled: '1' } ] }
	});

	const root = await h.mount();

	// Scope note mentions active UPnP leases because rpcOk is true, yet no services/upnp links appear
	assert.match(root.textContent, /Shows UCI firewall rules, port forwards, and active UPnP leases\./);
	assert.equal(root.querySelector('a[href*="services/upnp"]'), null);

	selectPolicyType(root, 'UPnP Leases (1)');
	assert.equal(root.querySelector('.u-pt-new').textContent.trim(), 'Create New Policy');
	assert.equal(root.querySelector('a[href*="services/upnp"]'), null);
	assert.ok(!Array.from(root.querySelectorAll('button')).some((b) => /Manage UPnP/i.test(b.textContent)));

	// Open read-only drawer: must not contain a dead or unauthorized services/upnp link
	root.querySelector('tbody tr').click();
	assert.equal(h.drawerOpens.length, 1);
	const drawer = h.drawerOpens[0].host;
	assert.equal(drawer.querySelector('a[href*="services/upnp"]'), null, 'Drawer must not link to admin/services/upnp when route is denied');
	assert.doesNotMatch(drawer.textContent, /Manage UPnP/i);
	assert.ok(drawer.querySelector('a[href="/cgi-bin/luci/admin/settings/internet"]'), 'Drawer still links to Internet settings');
});

test('handles empty rules, OpenWrt upnpd enabled defaults/booleans, and RPC failure when route is allowed', async () => {
	// Unset enabled defaults to enabled (OpenWrt config_get_bool enabled config enabled 1)
	const unsetH = createHarness({
		upnpStatus: { rules: [] },
		uci: { upnpd: [ { '.type': 'upnpd', '.name': 'config' } ] }
	});
	const unsetRoot = await unsetH.mount();
	selectPolicyType(unsetRoot, 'UPnP Leases (0)');
	assert.match(unsetRoot.textContent, /UPnP is enabled, with no active port mappings/);

	for (const val of [ '1', 'on', 'true', 'yes' ]) {
		const h = createHarness({
			upnpStatus: { rules: [] },
			uci: { upnpd: [ { '.type': 'upnpd', '.name': 'config', enabled: val } ] }
		});
		const root = await h.mount();
		selectPolicyType(root, 'UPnP Leases (0)');
		assert.match(root.textContent, /UPnP is enabled, with no active port mappings/, `Expected enabled for "${val}"`);
	}

	for (const val of [ '0', 'off', 'false', 'no' ]) {
		const h = createHarness({
			upnpStatus: { rules: [] },
			uci: { upnpd: [ { '.type': 'upnpd', '.name': 'config', enabled: val } ] }
		});
		const root = await h.mount();
		selectPolicyType(root, 'UPnP Leases (0)');
		assert.match(root.textContent, /UPnP is disabled\. No active port mappings/, `Expected disabled for "${val}"`);
	}

	// RPC failure WITH admin/services/upnp route allowed -> unavailable message + LuCI link present
	const unavailableH = createHarness({
		upnpError: new Error('RPC timeout'),
		upnpRoute: true,
		uci: { upnpd: [ { '.type': 'upnpd', '.name': 'config', enabled: '1' } ] }
	});
	const unavailableRoot = await unavailableH.mount();
	selectPolicyType(unavailableRoot, 'UPnP Leases (0)');
	assert.match(unavailableRoot.textContent, /UPnP status is currently unavailable/);
	assert.equal(unavailableRoot.querySelector('.u-pt-new').textContent.trim(), 'Manage UPnP in LuCI');
	assert.ok(unavailableRoot.querySelector('a[href="/cgi-bin/luci/admin/services/upnp"]'));
});

test('defensively handles malformed and partial UPnP rule fields without throwing', async () => {
	const h = createHarness({
		upnpStatus: {
			rules: [
				null,
				42,
				{},
				{
					proto: 'tcp',
					extport: '8080',
					intaddr: '192.168.1.77',
					intport: 'not-a-port',
					expires: 0
				},
				{
					extport: 99999,
					descr: 'Partial Entry',
					expires: -10
				}
			]
		},
		uci: { upnpd: [ { '.type': 'upnpd', '.name': 'config', enabled: '1' } ] }
	});

	const root = await h.mount();
	selectPolicyType(root, 'UPnP Leases (2)');

	const rows = Array.from(root.querySelectorAll('tbody tr'));
	assert.equal(rows.length, 2);

	const c0 = Array.from(rows[0].querySelectorAll('td')).map((td) => td.textContent.trim());
	assert.deepEqual(c0, [ 'UPnP port 8080', 'TCP', '8080', '192.168.1.77', '—' ]);

	const c1 = Array.from(rows[1].querySelectorAll('td')).map((td) => td.textContent.trim());
	assert.deepEqual(c1, [ 'Partial Entry', '—', '—', '—', '—' ]);

	// Clicking malformed rows still opens read-only drawer without throwing
	rows[0].click();
	rows[1].click();
	assert.equal(h.drawerOpens.length, 2);

	// Non-array rules must not mark rpcOk true or falsely claim no active mappings
	for (const badStatus of [ {}, { rules: 'not-an-array' }, { rules: null }, { rules: {} } ]) {
		const badH = createHarness({
			upnpStatus: badStatus,
			upnpRoute: true,
			uci: { upnpd: [ { '.type': 'upnpd', '.name': 'config', enabled: '1' } ] }
		});
		const badRoot = await badH.mount();
		assert.doesNotMatch(badRoot.textContent, /and active UPnP leases/);
		selectPolicyType(badRoot, 'UPnP Leases (0)');
		assert.match(badRoot.textContent, /UPnP status is currently unavailable/);
	}

	// Boolean/array port & expiry coercion, huge expiry, hostile HTML in descr/host_hint, regex metacharacters in search
	const hostileH = createHarness({
		upnpStatus: {
			rules: [
				{
					proto: 'tcp',
					extport: true,
					intaddr: '192.168.1.99',
					intport: [ 80 ],
					host_hint: '<script>window.__xss=1</script>',
					descr: '<img src=x onerror=alert(1)>',
					expires: true
				},
				{
					proto: 'udp',
					extport: '443',
					intaddr: '192.168.1.98',
					intport: 443,
					descr: 'Long [Lease] (test)+',
					expires: 4294967295
				}
			]
		},
		uci: { upnpd: [ { '.type': 'upnpd', '.name': 'config', enabled: '1', internal_iface: 'lan guest' } ] }
	});
	const hostileRoot = await hostileH.mount();
	selectPolicyType(hostileRoot, 'UPnP Leases (2)');
	assert.equal(hostileRoot.querySelector('img, script'), null, 'hostile HTML must be escaped as text');
	const hRows = Array.from(hostileRoot.querySelectorAll('tbody tr'));
	const hc0 = Array.from(hRows[0].querySelectorAll('td')).map((td) => td.textContent.trim());
	assert.deepEqual(hc0, [ '<img src=x onerror=alert(1)>', 'TCP', '—', '192.168.1.99 (<script>window.__xss=1</script>)', '—' ]);
	const hc1 = Array.from(hRows[1].querySelectorAll('td')).map((td) => td.textContent.trim());
	assert.deepEqual(hc1, [ 'Long [Lease] (test)+', 'UDP', '443', '192.168.1.98:443', '49710d 6h' ]);
	hRows[0].click();
	const hostileDrawer = hostileH.drawerOpens[0].host;
	assert.equal(hostileDrawer.querySelector('img, script'), null, 'drawer must escape hostile HTML as text');
	setSearch(hostileRoot, '[Lease] (test)+');
	assert.equal(hostileRoot.querySelectorAll('tbody tr').length, 1);
	assert.match(hostileRoot.querySelector('tbody tr').textContent, /Long \[Lease\] \(test\)\+/);
});

test('limits scope note to firewall, forwarding, NAT, UPnP, and all-policy views', async () => {
	const h = createHarness({
		wanMasq: true,
		upnpStatus: {
			rules: [
				{ num: 1, proto: 'TCP', extport: 32400, intaddr: '192.168.1.50', intport: 32400, descr: 'Plex', expires: 1800 }
			]
		},
		uci: {
			upnpd: [ { '.type': 'upnpd', '.name': 'config', enabled: '1' } ],
			dhcp: [ { '.type': 'domain', '.name': 'd1', name: 'nas.lan', ip: '192.168.1.20' } ],
			network: [
				{ '.type': 'rule', '.name': 'pbr1', name: 'VPN Rule', priority: '100', lookup: '20', in: 'lan' },
				{ '.type': 'route', '.name': 'rt1', target: '10.20.0.0/16', gateway: '192.168.1.254', interface: 'lan' }
			]
		},
		policies: [
			{
				kind: 'rule', sid: 'fw1', name: 'Block Telnet', action: 'DROP',
				protoText: 'TCP', src: 'lan', dest: 'wan', srcAddr: [], destAddr: [], destPort: [ '23' ], enabled: true
			},
			{
				kind: 'redirect', sid: 'pf1', name: 'SSH Forward', action: 'DNAT',
				protoText: 'TCP', src: 'wan', dest: 'lan', srcAddr: [], destAddr: [ '192.168.1.30' ], destPort: [ '2222 → 22' ], enabled: true
			}
		]
	});

	const root = await h.mount();

	for (const tab of [ 'All Policies', 'Firewall', 'Port Forwarding', 'NAT Rules', 'UPnP Leases' ]) {
		selectPolicyType(root, tab);
		assert.match(root.textContent, /Custom non-UCI nftables rules are not shown/, `Scope note should appear on ${tab}`);
	}

	for (const tab of [ 'DNS Records', 'Policy routing', 'Static Routes' ]) {
		selectPolicyType(root, tab);
		assert.doesNotMatch(root.textContent, /Custom non-UCI nftables rules are not shown/, `Scope note should NOT appear on ${tab}`);
		assert.doesNotMatch(root.textContent, /Shows UCI firewall rules/, `Scope note should NOT appear on ${tab}`);
	}
});

test('search, routing priority search, and facet filters work across UPnP leases without breaking existing tabs', async () => {
	const h = createHarness({
		wanMasq: true,
		upnpStatus: {
			rules: [
				{ num: 1, proto: 'TCP', extport: 32400, intaddr: '192.168.1.50', intport: 32400, host_hint: 'plex-server', descr: 'Plex Media Server', expires: 1800 },
				{ num: 2, proto: 'UDP', extport: 3074, intaddr: '192.168.1.80', intport: 3074, host_hint: 'xbox', descr: 'Xbox Live', expires: 7200 }
			]
		},
		uci: {
			upnpd: [ { '.type': 'upnpd', '.name': 'config', enabled: '1' } ],
			dhcp: [ { '.type': 'domain', '.name': 'd1', name: 'nas.lan', ip: '192.168.1.20' } ],
			network: [
				{ '.type': 'rule', '.name': 'pbr1', name: 'VPN Rule', priority: '100', lookup: '20', in: 'lan' },
				{ '.type': 'route', '.name': 'rt1', target: '10.20.0.0/16', gateway: '192.168.1.254', interface: 'lan' }
			]
		},
		policies: [
			{
				kind: 'rule', sid: 'fw1', name: 'Block Telnet', action: 'DROP',
				protoText: 'TCP', src: 'lan', dest: 'wan', srcAddr: [], destAddr: [], destPort: [ '23' ], enabled: true
			},
			{
				kind: 'redirect', sid: 'pf1', name: 'SSH Forward', action: 'DNAT',
				protoText: 'TCP', src: 'wan', dest: 'lan', srcAddr: [], destAddr: [ '192.168.1.30' ], destPort: [ '2222 → 22' ], enabled: true
			}
		]
	});

	const root = await h.mount();

	// Search in All Policies matches UPnP leases by host hint / description / port
	setSearch(root, 'xbox');
	assert.equal(root.querySelectorAll('tbody tr').length, 1);
	assert.match(root.querySelector('tbody tr').textContent, /Xbox Live/);

	// Search matches routing rule by priority even when rule has a custom name
	setSearch(root, '100');
	assert.equal(root.querySelectorAll('tbody tr').length, 1);
	assert.match(root.querySelector('tbody tr').textContent, /VPN Rule/);

	// Search within Policy routing tab by priority
	selectPolicyType(root, 'Policy routing');
	assert.equal(root.querySelectorAll('tbody tr').length, 1);
	assert.match(root.querySelector('tbody tr').textContent, /VPN Rule/);

	// Search within UPnP Leases tab
	selectPolicyType(root, 'UPnP Leases');
	setSearch(root, '32400');
	assert.equal(root.querySelectorAll('tbody tr').length, 1);
	assert.match(root.querySelector('tbody tr').textContent, /Plex Media Server/);

	// Unmatched search shows empty message
	setSearch(root, 'nonexistent-service');
	assert.match(root.textContent, /No matching UPnP leases/);

	// Clear search and test Protocol facet filtering on UPnP leases
	setSearch(root, '');
	assert.equal(root.querySelectorAll('tbody tr').length, 2);
	const protoGroup = root.querySelector('[data-group="pt-proto"]');
	assert.ok(protoGroup, 'Expected Protocols facet when UPnP has both TCP and UDP');
	const udpLabel = Array.from(protoGroup.querySelectorAll('label.u-check')).find((l) => l.textContent.includes('UDP'));
	assert.ok(udpLabel, 'Expected UDP checkbox in Protocols facet');
	const udpBox = udpLabel.querySelector('input[type="checkbox"]');
	udpBox.checked = true;
	udpBox.dispatchEvent(new h.window.Event('change', { bubbles: true }));
	assert.equal(root.querySelectorAll('tbody tr').length, 1);
	assert.match(root.querySelector('tbody tr').textContent, /Xbox Live/);

	// Clear Filters resets type, facets, and search
	const clearBtn = root.querySelector('.u-pt-clear');
	assert.equal(clearBtn.disabled, false);
	clearBtn.click();
	assert.equal(root.querySelector('input[type="search"]').value, '');
	assert.equal(root.querySelectorAll('tbody tr').length, 8);

	// Verify existing Firewall, Port Forwarding, NAT Rules, and Policy routing tabs still work
	selectPolicyType(root, 'Firewall');
	assert.equal(root.querySelectorAll('tbody tr').length, 1);
	assert.match(root.querySelector('tbody tr').textContent, /Block Telnet/);

	selectPolicyType(root, 'Port Forwarding');
	assert.equal(root.querySelectorAll('tbody tr').length, 1);
	assert.match(root.querySelector('tbody tr').textContent, /SSH Forward/);

	selectPolicyType(root, 'NAT Rules');
	assert.equal(root.querySelectorAll('tbody tr').length, 1);
	assert.match(root.querySelector('tbody tr').textContent, /Masquerade to External/);

	selectPolicyType(root, 'Policy routing');
	assert.equal(root.querySelector('.u-pt-new').textContent.trim(), 'Create Routing Rule');
	assert.equal(root.querySelectorAll('tbody tr').length, 1);
	assert.match(root.querySelector('tbody tr').textContent, /VPN Rule/);
	assert.match(root.querySelector('tbody tr').textContent, /Table 20/);
});
