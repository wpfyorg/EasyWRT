'use strict';
'require view';
'require ui';
'require dom';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.chart as chart';
'require cortex.vlanui as vui';

let apModule = null;

async function optionalModule(name, has) {
	if (typeof L == 'undefined' || !L.require) return null;
	const mod = await L.require(name).catch(() => null);
	return mod && has(mod) ? mod : null;
}

async function routeAllowed(path) {
	if (typeof ui == 'undefined' || !ui.menu?.load) return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false;
	} catch (e) { return false; }
}

/*
 * Cortex port list: the router's Ethernet ports with link state, speed,
 * live rates from the interface counters, errors and the clients seen
 * behind each port (bridge forwarding table).
 * Licensed to the public under the Apache License 2.0.
 */

function speedName(p) {
	if (!p.up) return null;
	if (!p.speed) return _('Connected');

	return data.linkSpeed(p.speed);
}

function tone(p) {
	return !p.up ? 'down' : !p.speed ? 'na' : p.speed > 1000 ? 'mg' : p.speed == 1000 ? 'ge' : 'fe';
}

const GROUPS = [
	[ 'native', _('Native VLAN'), (p) => p.vlan?.native ],
	[ 'status', _('Status'), (p) => p.up ? _('In Use') : _('Not Connected'), [ _('In Use'), _('Not Connected') ] ],
	[ 'speed', _('Link Speed'), (p) => speedName(p) ],
	[ 'role', _('Operation'), (p) => p.remote ? null : p.role == 'wan' ? 'WAN' : 'LAN' ]
];

async function snapshot(refresh) {
	const [snap, inventory] = await Promise.all([
		data.load(refresh, { bandwidth: false }),
		apModule?.snapshot ? Promise.resolve().then(() => apModule.snapshot()).catch(() => ({ aps: [] })) : { aps: [] }
	]);
	return { ...snap, aps: inventory?.aps || [] };
}

return view.extend({
	async load() {
		apModule = await optionalModule('cortex.accesspoints', (m) => typeof m.snapshot == 'function');
		if (!apModule && (typeof L == 'undefined' || !L.require) && typeof accesspoints != 'undefined') apModule = accesspoints;
		if (apModule && !(await routeAllowed([ 'admin', 'settings', 'accesspoints' ]))) apModule = null;
		return Promise.all([ data.useStyles(), snapshot(false) ]).then((r) => r[1]);
	},

	render(snap) {
		const hash = new URLSearchParams(location.hash.slice(1));
		this.scope = apModule ? hash.get('ap') : null;
		this.prev = {};
		this.rates = {};
		this.query = '';
		this.filters = {};
		this.selection = new Set();
		this.selectionStatus = E('span', { 'class': 'u-tbl-note', 'role': 'status' });
		this.take(snap);

		/* Add Name once for older saved column lists. */
		const saved = cui.store('cortex.cols.ports');
		if (Array.isArray(saved) && !cui.store('cortex.cols.ports.v2') && !saved.includes('name'))
			cui.store('cortex.cols.ports', saved.concat('name'));
		cui.store('cortex.cols.ports.v2', 1);

		/* For a switch port, what the port transmits goes to the client. */
		this.table = new cui.Table([
			{ key: 'select', title: '', cls: 'u-c-select', fixed: true, render: (p) => p.remote ? null : E('input', {
				'type': 'checkbox', 'aria-label': _('Select %s').format(p.label),
				'data-table-focus': `port-selection:${p.device}`,
				'checked': this.selection.has(p.device) ? '' : null,
				'click': (ev) => ev.stopPropagation(),
				'change': (ev) => {
					if (ev.target.checked)
						this.selection.add(p.device);
					else
						this.selection.delete(p.device);
					this.updateSelection();
				}
			}) },
			{ key: 'idx', title: _('Port'), fixed: true, phone: true, action: true, cls: 'u-c-port',
				render: (p) => E('span', { 'class': 'u-name' }, [ E('i', { 'class': `u-port ${tone(p)}` }, [ String(p.idx) ]), E('span', { 'class': 'u-name-t' }, [
					E('span', {}, [ p.label ]), E('span', { 'class': 'u-sub' }, [ [ speedName(p) || _('Not Connected'), p.conn ].filter(Boolean).join(' · ') ]) ]) ]) },
			{ key: 'name', title: _('Name'), value: (p) => p.label },
			{ key: 'state', title: _('Status'), hidden: true, value: (p) => p.up ? 1 : 0, render: (p) => p.up ? E('span', { 'class': 'u-ok' }, [ _('Up') ]) : E('span', { 'class': 'u-muted' }, [ _('Down') ]) },
			{ key: 'device', title: _('Interface'), hidden: true },
			{ key: 'conn', title: _('Connection') },
			{ key: 'role', title: _('Operation'), render: (p) => p.role ? String(p.role).toUpperCase() : null },
			{ key: 'speed', title: _('Speed'), render: (p) => speedName(p) ? E('span', { 'class': 'u-ok' }, [ speedName(p) ]) : null },
			{ key: 'duplex', title: _('Duplex'), hidden: true, render: (p) => p.up ? p.duplex : null },
			/* VLAN port profile (cortex/vlanui.js) */
			{ key: 'native', title: _('Native VLAN'), value: (p) => p.vlan?.native },
			{ key: 'tagged', title: _('Tagged VLANs'), value: (p) => p.vlan?.tagged },
			{ key: 'down', title: _('Download'), phone: true, value: (p) => p.remote ? null : this.rates[p.device]?.[0], render: (p) => this.rate(p, 0, 'u-down', '↓') },
			{ key: 'up', title: _('Upload'), value: (p) => p.remote ? null : this.rates[p.device]?.[1], render: (p) => this.rate(p, 1, 'u-up', '↑') },
			{ key: 'tx', title: _('Total ↓'), hidden: true, value: (p) => p.stats.tx_bytes, render: (p) => p.stats.tx_bytes == null ? null : data.fmtBytes(p.stats.tx_bytes) },
			{ key: 'rx', title: _('Total ↑'), hidden: true, value: (p) => p.stats.rx_bytes, render: (p) => p.stats.rx_bytes == null ? null : data.fmtBytes(p.stats.rx_bytes) },
			{ key: 'err', title: _('Errors'), hidden: true, value: (p) => p.remote ? null : (p.stats.rx_errors || 0) + (p.stats.tx_errors || 0),
				render: (p) => { if (p.remote) return null; const n = (p.stats.rx_errors || 0) + (p.stats.tx_errors || 0); return E('span', { 'class': n ? 'u-bad' : '' }, [ String(n) ]); } },
			{ key: 'drops', title: _('Drops'), hidden: true, value: (p) => p.remote ? null : (p.stats.rx_dropped || 0) + (p.stats.tx_dropped || 0) }
		], { id: 'ports', rowKey: 'device', noun: _('Ports'), onclick: (p) => this.open(p.device),
			noData: [ _('No ports available'), _('The router did not report any network ports.') ] });

		this.panel = new cui.Panel({ onclose: () => { this.table.select(null); history.replaceState(null, '', this.fragment()); } });
		this.groupsBox = E('div');
		this.stats = !!cui.store('cortex.ports.stats');
		this.applyStats();

		this.notice = E('div');
		this.selector = E('select', { 'aria-label': _('Devices'), 'change': (ev) => {
			this.panel.close();
			this.scope = ev.target.value || null;
			this.filters = {};
			this.selection.clear();
			this.updateSelection();
			this.table.select(null);
			history.replaceState(null, '', this.fragment());
			this.draw();
			if (this.scope === null) this.timeline.load();
		} });
		const search = cui.search(_('Search'), (q) => { this.query = q; this.draw(); });

		const phonebar = cui.side([
			E('label', { 'class': 'u-fscope' }, [ data.icon('ethernet-port'), this.selector ]),
			search,
			cui.toggle(_('Stats'), this.stats, (on) => { this.stats = on; cui.store('cortex.ports.stats', on); this.applyStats(); this.draw(); }),
			this.groupsBox,
			cui.links([
				[ _('Clear Filters'), () => {
					search.querySelector('input').value = '';
					this.query = '';
					this.filters = {};
					this.draw();
				} ],
				[ _('Customize Columns'), () => this.table.customize() ]
			])
		]);

		/* PT01: the Last 24h / LIVE events timeline between the filter
		   column and the table, from the link events still in the log. */
		this.timeline = new cui.Timeline({
			label: _('Port events, last 24 hours'),
			devices: () => this.localPorts.map((p) => p.device),
			name: (dev) => this.localPorts.filter((p) => p.device == dev)[0]?.label,
			uptime: () => this.snap?.info?.uptime,
			open: (dev) => this.scope === null && this.open(dev)
		});
		const timeline = this.timeline.node;

		const root = E('div', { 'class': 'u-list u-ports' }, [ phonebar, timeline, E('div', { 'class': 'u-ports-main' }, [ this.notice, this.table.node,
			E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot, this.selectionStatus ]) ]) ]);

		if (this.scope === null) this.timeline.load();
		this.draw();

		const port = hash.get('port');
		if (port)
			this.open(port);

		/* no per-client rates here: skip nlbwmon, reuse the board and port caches */
		data.poll(() => snapshot(true).then((s) => {
			this.take(s);
			this.draw();
			if (this.scope === null) this.timeline.load();

			if (this.panel.isOpen && this.table.selected && this.panel.active != 'settings')
				this.open(this.table.selected, true);
		}), 5);

		return root;
	},

	updateSelection() {
		const count = this.selection.size;
		const label = count ? _('%d selected').format(count) : '';
		if (this.selectionStatus.textContent !== label)
			this.selectionStatus.textContent = label;
	},

	/* Snapshot -> port rows, with rates from the previous counters. */
	take(snap) {
		const now = Date.now();

		this.snap = snap;
		this.vm = vui.fromSnap(snap);	/* VLAN layout, for the port profiles */
		this.localPorts = snap.ports.map((p, i) => {
			const prev = this.prev[p.device];
			const st = p.stats || {};

			if (prev && now > prev.t)
				this.rates[p.device] = [ (st.tx_bytes - prev.tx) * 8000 / (now - prev.t), (st.rx_bytes - prev.rx) * 8000 / (now - prev.t) ].map((v) => Math.max(0, v));

			this.prev[p.device] = { t: now, tx: st.tx_bytes, rx: st.rx_bytes };

			const names = p.clients.map((c) => c.display);

			return Object.assign({}, p, {
				idx: +(String(p.label).match(/\d+/) || [ i + 1 ])[0],
				conn: names.length ? names[0] + (names.length > 1 ? ` +${names.length - 1}` : '') : null,
				vlan: vui.summary(this.vm, p.device)
			});
		});
		const known = new Set(this.localPorts.map((p) => p.device));
		for (const device of this.selection) {
			if (!known.has(device))
				this.selection.delete(device);
		}
		this.updateSelection();
	},

	rate(p, i, cls, arrow) {
		if (p.remote) return null;
		const r = this.rates[p.device];

		return (r && p.up) ? E('span', { 'class': cls }, [ E('span', { 'class': 'u-arrow' }, [ arrow ]), data.fmtRate(r[i]) ]) : null;
	},

	/* Stats (PT03): the live rate and counter columns, off by default as in
	   10.6; an explicit Customize Columns choice still wins. */
	applyStats() {
		this.table.cols.forEach((c) => {
			if ([ 'down', 'up', 'tx', 'rx', 'err', 'drops' ].indexOf(c.key) >= 0)
				c.hidden = !this.stats || (c.key != 'down' && c.key != 'up');
		});
	},

	fragment() {
		return this.scope === null ? location.pathname : '#ap=' + encodeURIComponent(this.scope);
	},

	scopePorts() {
		const remote = this.scope !== null;
		const aps = this.snap.aps.filter((ap) => !ap.pending);
		const selected = aps.find((ap) => ap.id === this.scope);
		const reported = (ap) => ap.online ? ap.ports || [] : [];
		const option = (id, name, n) => E('option', { 'value': id }, [ name + ' (' + n + ')' ]);
		const options = [
			option('', this.snap.board?.hostname || _('Router'), this.localPorts.length),
			...aps.map((ap) => option(ap.id, ap.name || ap.address || ap.id, reported(ap).length))
		];
		if (remote && !selected)
			options.push(option(this.scope, _('Unavailable AP'), 0));
		dom.content(this.selector, options);
		this.selector.value = this.scope ?? '';
		this.timeline.node.style.display = remote ? 'none' : '';
		this.ports = !remote ? this.localPorts : !selected ? [] : reported(selected).map((p, i) => ({
			...p, remote: true, idx: i + 1, label: p.label || p.device, stats: p,
			conn: selected.uplink?.confirmed && selected.uplink.device === p.device ? selected.uplink.peer : null
		}));
		dom.content(this.notice, !remote ? [] : [
			E('a', { 'href': L.url('admin/devices') + '#device=' + encodeURIComponent('ap:' + this.scope) },
				[ selected?.name || this.scope ]), ' · ', _('Read only'), ' ',
			this.ports.length ? '' : E('a', { 'href': L.url('admin/settings/accesspoints') },
				[ selected?.online ? _('No port data. Check AP upgrade options') : _('AP unavailable. Manage access points') ])
		]);
		this.table.opts.noData = remote ? [ _('No AP ports reported') ] : [ _('No ports available'), _('The router did not report any network ports.') ];
	},

	draw() {
		this.scopePorts();
		const q = this.query;
		const searched = this.ports.filter((p) => !q || [ p.label, p.device, p.conn ].some((v) => v && String(v).toLowerCase().indexOf(q) >= 0));
		const rows = searched.filter((p) => GROUPS.every(([ id, , fn ]) => !this.filters[id] || this.filters[id].indexOf(fn(p)) >= 0));

		dom.content(this.groupsBox, GROUPS.map(([ id, title, fn, fixed ]) => {
			const counts = {};

			(fixed || []).forEach((k) => counts[k] = 0);
			searched.forEach((p) => { const v = fn(p); if (v != null) counts[v] = (counts[v] || 0) + 1; });

			const keys = fixed ? Object.keys(counts) : Object.keys(counts).sort();

			return keys.length ? cui.group(`ports.${id}`, title, keys.map((k) => {
				const box = cui.check(k, counts[k], (this.filters[id] || []).indexOf(k) >= 0, (on) => {
					const f = (this.filters[id] || []).filter((x) => x != k);

					if (on) f.push(k);
					if (f.length) this.filters[id] = f; else delete this.filters[id];

					this.draw();
				});

				/* a reference key with no ports is shown greyed, as in 10.6 */
				if (!counts[k] && !(this.filters[id] || []).length) {
					box.classList.add('u-fdis');
					box.querySelector('input').disabled = true;
				}

				return box;
			})) : '';
		}));

		this.table.update(rows, q || Object.keys(this.filters).length);
	},

	open(dev, refresh) {
		const p = this.ports.filter((x) => x.device == dev)[0];

		if (!p)
			return this.panel.close();

		this.table.select(dev);
		if (this.scope !== null) {
			if (!refresh)
				history.replaceState(null, '', this.fragment() + '&port=' + encodeURIComponent(dev));
			return this.panel.open(p.label, [
				{ id: 'overview', label: _('Overview'), render: () => cui.section(_('AP port · Read only'), cui.kv([
					[ _('Interface'), p.device ], [ _('MAC Address'), p.mac ],
					[ _('Status'), p.up ? _('Up') : _('Down') ], [ _('Speed'), speedName(p) ],
					[ _('Duplex'), p.up ? p.duplex : null ],
					[ _('Received'), p.rx_bytes == null ? null : data.fmtBytes(p.rx_bytes) ],
					[ _('Sent'), p.tx_bytes == null ? null : data.fmtBytes(p.tx_bytes) ]
				])) }
			], 'overview');
		}

		/* PT05: a row opens Settings (the Port Manager), as in 10.6;
		   #port=lan1&tab=overview opens the statistics instead */
		const tab = /[#&]tab=overview/.test(location.hash) ? 'overview' : 'settings';

		if (!refresh)
			history.replaceState(null, '', `#port=${dev}`);

		/* 10.6: Settings (gear) and the port's statistics (chart) */
		this.panel.open(p.label, [
			{ id: 'settings', icon: 'settings', label: _('Settings'), render: () => this.settings(p) },
			{ id: 'overview', icon: 'chart-column', label: _('Overview'), render: () => this.overview(p) }
		], refresh ? this.panel.active : tab);
	},

	settings(p) {
		return [
			this.portManager(p),
			cui.section(_('Advanced'), [ cui.note(_('Interface and device options for this port are in Advanced (LuCI).')),
				E('div', { 'class': 'u-actions' }, [
					E('a', { 'class': 'btn u-pact', 'href': L.url('admin/network/network') }, [ _('Interfaces') ]),
					E('a', { 'class': 'btn u-pact', 'href': L.url('admin/network/network') + '#devices' }, [ _('Devices') ])
				]) ])
		];
	},

	/* VLAN Port Manager form (cortex/vlanui.js), kept per port across the 5 s refresh */
	portManager(p) {
		this.pm ??= {};

		return this.pm[p.device] ??= cui.card([ vui.portForm({
			port: p.device,
			snap: this.snap,
			saved: () => data.load(false, { bandwidth: false }).then((s) => { this.take(s); this.draw(); })
		}) ], 'u-pm-card');
	},

	/* per-port throughput history (collectd, cortex/chart.js), kept per port across refreshes */
	history(p) {
		const host = this.snap?.board?.hostname;

		this.charts ??= {};

		if (!host)
			return '';

		let node = this.charts[p.device];

		if (!node) {
			const wan = (p.role == 'wan');

			node = this.charts[p.device] = chart.card({
				title: _('Throughput'), key: 'port', poll: 60, height: 160,
				series: [ { label: _('Download'), cls: 'down', arrow: '↓' }, { label: _('Upload'), cls: 'up', arrow: '↑' } ],
				fmt: (v) => data.fmtRate(v),
				empty: [ _('Needs More Data'), _('Port history is recorded once a minute by the statistics service and kept in RAM until the next reboot.') ],
				load: (range) => chart.rrd(data.rrdPath(host, p.device), range).then((d) => {
					if (!d) return null;

					/* a LAN port transmits what its client downloads */
					const bits = (a) => (a || []).map((v) => v == null ? null : v * 8);
					const rx = bits(d.cols[0]), tx = bits(d.cols[1]);

					return { times: d.times, values: wan ? [ rx, tx ] : [ tx, rx ] };
				})
			});
		}
		else {
			node.resume();
		}

		return node;
	},

	/*
	 * Overview (PT05): identity and live rates, history, connection,
	 * profile and operation, with the raw counters last and folded. A LAN
	 * port transmits what its client downloads.
	 */
	overview(p) {
		const st = p.stats || {};
		const r = this.rates[p.device];
		const role = p.role == 'wan' ? 'WAN' : _('Switching');
		const link = p.up ? `${speedName(p)}${p.duplex ? ` · ${p.duplex}` : ''}` : _('Not Connected');
		const oper = E('div', {}, cui.kv([ [ _('Operation'), role ], [ _('Link Speed'), link ] ]));
		const hist = this.history(p);

		data.devStatus(p.device).then((ds) => {
			if (!ds || !oper.isConnected)
				return;

			dom.content(oper, cui.kv([
				[ _('Operation'), role ],
				[ _('Link Speed'), link ],
				[ _('Auto Negotiation'), ds.autoneg == null ? null : ds.autoneg ? _('On') : _('Off') ],
				[ _('Flow Control'), ds['flow-control'] ? (ds['flow-control'].autoneg ? _('Auto') : _('Off')) : null ]
			]));
		});

		return [
			cui.section(null, [
				cui.ident({
					glyph: E('i', { 'class': `u-port big ${tone(p)}` }, [ String(p.idx) ]),
					off: !p.up, sub: p.device, title: p.label, when: link
				}),
				...cui.kv([
					[ _('Download'), r && p.up ? E('span', { 'class': 'u-down' }, [ '↓ ', data.fmtRate(r[0]) ]) : '-' ],
					[ _('Upload'), r && p.up ? E('span', { 'class': 'u-up' }, [ '↑ ', data.fmtRate(r[1]) ]) : '-' ]
				])
			]),
			hist ? cui.section(null, [ hist ], { cls: 'u-psec-chart' }) : '',
			cui.section(_('Connection'), p.clients.length ? p.clients.map((c) =>
				E('a', { 'class': 'u-kv u-row-link', 'href': L.url('admin/clients') + `#client=${c.mac}` }, [
					E('span', { 'class': 'u-name' }, [ cui.client(c, 16), c.display ]), E('span', {}, [ c.ip || c.mac ])
				])) : [ cui.note(p.up ? _('No clients seen behind this port.') : _('Nothing is connected to this port.')) ]),
			cui.section(_('VLANs'), cui.kv([
				[ _('Native VLAN'), p.vlan?.native || '-' ],
				[ _('Tagged VLANs'), p.vlan?.tagged || '-' ]
			])),
			cui.section(_('Operation'), [ oper ]),
			cui.section(_('Statistics'), cui.kv([
				[ _('Total ↓ (sent to client)'), data.fmtBytes(st.tx_bytes) ],
				[ _('Total ↑ (from client)'), data.fmtBytes(st.rx_bytes) ],
				[ _('Packets ↓/↑'), `${st.tx_packets ?? 0} / ${st.rx_packets ?? 0}` ],
				[ _('Errors ↓/↑'), `${st.tx_errors ?? 0} / ${st.rx_errors ?? 0}` ],
				[ _('Drops ↓/↑'), `${st.tx_dropped ?? 0} / ${st.rx_dropped ?? 0}` ]
			]), { id: 'port.stats', open: false })
		];
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
