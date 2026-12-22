'use strict';
'require view';
'require ui';
'require cortex.accesspoints as accesspoints';
'require cortex.releases as releases';
'require dom';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.chart as chart';
'require uci';
'require cortex.set as set';
'require cortex.radio as radio';
'require cortex.chanai as chanai';
'require cortex.vlanui as vui';

/*
 * Gateway and access point inventory. Licensed to the public under the Apache License 2.0.
 */

function speedCls(p) {
	if (!p.up) return 'down';
	if (!p.speed) return 'na';
	if (p.speed > 1000) return 'mg';
	if (p.speed == 1000) return 'ge';

	return 'fe';
}

/* Include every reported port, including multiple WANs. */
function portMap(snap) {
	const ports = snap.ports;

	if (!ports.length) return E('p', { 'class': 'u-muted' }, [ _('No Ethernet ports reported.') ]);
	return E('div', {}, [
		E('div', { 'class': 'u-pmap', 'role': 'group', 'aria-label': _('Port map') }, ports.map((p) => {
			const state = !p.up ? _('Disconnected') : p.speed ? data.linkSpeed(p.speed) : _('Connected');
			const label = `${p.label} (${p.device}): ${state}`;
			return E('a', {
				'class': `u-port ${speedCls(p)}`,
				'href': L.url('admin/ports') + '#port=' + encodeURIComponent(p.device),
				'aria-label': label, 'data-tip': label
			}, [ (p.role == 'wan' ? 'W' : '') + (p.device.match(/\d+$/)?.[0] || (p.role == 'wan' ? '' : p.label)) ]);
		})),
		E('div', { 'class': 'u-legend' }, [
			E('span', {}, [ E('i', { 'class': 'u-port fe' }), data.linkSpeed(100) ]),
			E('span', {}, [ E('i', { 'class': 'u-port ge' }), data.linkSpeed(1000) ]),
			ports.some((p) => p.up && p.speed > 1000) ? E('span', {}, [ E('i', { 'class': 'u-port mg' }), _('Multi-gigabit') ]) : '',
			E('span', {}, [ E('i', { 'class': 'u-port down' }), _('Disconnected') ]),
			E('span', {}, [ E('i', { 'class': 'u-port na' }), _('Not available') ])
		])
	]);
}

/* Uptime filter steps in seconds: Min, 1D, 3D, 1W, 1M, All. */
const UPTIME = [ 0, 86400, 259200, 604800, 2592000, Infinity ];

async function snapshot(refresh) {
	const [snap, inventory] = await Promise.all([
		data.load(refresh, { bandwidth: false }),
		accesspoints.snapshot().catch(() => ({ aps: [] }))
	]);
	return { ...snap, aps: inventory.aps, sshReady: inventory.ready };
}

return view.extend({
	load() {
		return Promise.all([ data.useStyles(), snapshot(false), ui.menu.load().catch(() => null) ])
			.then(([, snap, tree]) => {
				const admin = tree?.children?.admin?.children;
				this.flash = admin?.system?.children?.flash;
				const aps = admin?.settings?.children?.accesspoints;
				this.manageAPs = aps && !aps.readonly && aps.satisfied !== false;
				return snap;
			});
	},

	render(snap) {
		this.snap = snap;
		this.query = '';
		this.rates = null;
		this.selection = new Set();
		this.started = new Map();
		this.selectAll = E('input', { type: 'checkbox', change: (ev) => {
			this.selection = new Set(ev.target.checked ? this.candidates.map(d => d.id) : []);
			this.draw();
		} });
		this.updateButton = E('button', { type: 'button', class: 'btn cbi-button-action', click: () => this.reviewAPs() });
		this.bulk = E('div', {}, [ E('div', { class: 'u-chart-bar' }, [
			E('label', { class: 'u-check' }, [ this.selectAll, _('Select all updatable APs') ]), this.updateButton
		]) ]);

		this.table = new cui.Table([
			{ key: 'online', title: '', cls: 'u-c-select', fixed: true, phone: true, render: (d) => d.selectable ? E('input', {
				type: 'checkbox', 'aria-label': _('Select %s').format(d.name), 'data-table-focus': `select:${d.id}`,
				checked: this.selection.has(d.id) ? '' : null, click: (ev) => ev.stopPropagation(),
				change: (ev) => {
					if (ev.target.checked) this.selection.add(d.id); else this.selection.delete(d.id);
					this.updateSelection();
				}
			}) : cui.dot(d.online ? 'ok' : '') },
			{ key: 'type', title: _('Type'), w: 70, cls: 'u-c-type', render: (d) => d.ap ? data.icon('wifi') : cui.glyph('gateway') },
			{ key: 'name', title: _('Name'), fixed: true, phone: true, action: true, cls: 'u-c-name', render: (d) => E('span', { 'class': 'u-name' }, [
				E('span', { 'class': 'u-name-t' }, [ E('span', {}, [ d.name ]), E('span', { 'class': 'u-sub' }, [ [ d.model, d.ip ].filter(Boolean).join(' · ') ]) ])
			]) },
			{ key: 'app', title: _('Application'), render: (d) => d.latest ? `${d.app} → ${d.latest}` : d.app },
			{ key: 'status', title: _('Status'), phone: true, render: (d) => this.status(d) },
			{ key: 'ip', title: _('IP Address') },
			{ key: 'uplink', title: _('Uplink'), render: (d) => d.uplink ? E('span', { 'class': 'u-ok' }, [ d.uplink ]) : null },
			{ key: 'parent', title: _('Parent Device') },
			{ key: 'ch2', title: _('Ch. 2.4 GHz') },
			{ key: 'ch5', title: _('Ch. 5 GHz') },
			{ key: 'ch6', title: _('Ch. 6 GHz') },
			{ key: 'clients', title: _('Connected') },
			{ key: 'model', title: _('Model'), hidden: true },
			{ key: 'version', title: _('Firmware'), hidden: true },
			{ key: 'uptime', title: _('Uptime'), hidden: true, render: (d) => d.ap ? null : data.fmtDuration(d.uptime) }
		], { id: 'devices', rowKey: 'id', noun: _('Devices'), onclick: (d) => this.open(d.id) });

		this.panel = new cui.Panel({ onclose: () => { this.table.select(null); history.replaceState(null, '', location.pathname); } });
		this.groupsBox = E('div');
		this.filters = {};
		/* The range groups are built once (and on Clear Filters), so a
		   redraw never detaches a handle that is being dragged. */
		this.rangeBox = E('div');
		const ranges = () => {
			this.uptime = [ 0, UPTIME.length - 1 ];
			dom.content(this.rangeBox, [
				cui.group('devices.uptime', _('Uptime'), [ cui.ticks([ _('Min'), '1D', '3D', '1W', '1M', _('All') ], this.uptime,
					(v) => { this.uptime = v; this.draw(); }, null, _('Uptime')) ]),
				cui.group('devices.install', _('Install Date'), [ cui.ticks([ _('Min'), '3D', '1W', '1M', '6M', '1Y', _('All') ], [ 0, 6 ], null,
					_('The router does not record an install date.'), _('Install Date')) ])
			]);
		};
		ranges();
		const search = cui.search(_('Search'), (q) => { this.query = q; this.draw(); });

		this.checkStatus = E('div', { role: 'status' });
		this.checkButton = E('button', { type: 'button', class: 'u-link', click: () => this.checkOpenWrt() }, [ _('Check again') ]);
		const phonebar = cui.side([
			search,
			cui.toggle(_('Sort by Topology'), false, (on) => { this.topo = on; this.draw(); }),
			this.groupsBox,
			this.rangeBox,
			cui.links([
				[ _('Clear Filters'), () => { search.querySelector('input').value = ''; this.query = ''; this.filters = {}; ranges(); this.draw(); }, false ],
				[ _('Manage access points'), () => location.href = L.url('admin/settings/accesspoints') ],
				[ _('Customize Columns'), () => this.table.customize() ]
			])
		]);

		const root = E('div', { 'class': 'u-list' }, [ phonebar, this.bulk, this.table.node, E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot ]) ]);

		this.checkOpenWrt();

		const id = new URLSearchParams(location.hash.slice(1)).get('device');
		if (id)
			window.setTimeout(() => this.open(id), 0);

		data.poll(() => snapshot(true).catch((e) => {
			/* DV06: unreachable -> the row greys out until the next answer */
			this.stale = true;
			this.draw();
			throw e;
		}).then((s) => {
			this.stale = false;
			const dev = data.trafficDevice(s);
			const st = dev ? s.devices[dev.name]?.stats : null;
			const now = Date.now();

			if (st && this.last && now > this.last.t)
				this.rates = [ (st.rx_bytes - this.last.rx) * 8000 / (now - this.last.t), (st.tx_bytes - this.last.tx) * 8000 / (now - this.last.t) ];

			if (st)
				this.last = { t: now, rx: st.rx_bytes, tx: st.tx_bytes };

			this.snap = s;
			this.draw();

			/* live tabs follow the poll; the Settings form is never rebuilt
			   under the user (it would lose what they typed, and reload) */
			if (this.panel.isOpen && this.panel.active != 'settings')
				this.open(this.table.selected, true);
		}), 5);

		return root;
	},

	row() {
		const s = this.snap;
		const b = s.board || {};
		const lan = s.lan;
		const gw = s.clients.filter((c) => c.gateway)[0];
		const band = (bd) => s.radios.filter((r) => r.band == bd)[0];
		const ch = (r) => r ? (r.disabled ? _('Off') : String(r.channel ?? '-')) : null;

		return {
			id: 'self',
			/* the page is served by this router, so it is reachable; a failed
			   poll marks it offline (greyed row, as in 10.6) */
			online: !this.stale,
			type: _('Gateway'),
			name: b.hostname || '?',
			model: b.model,
			app: b.release ? `${b.release.distribution} ${b.release.version}` : 'OpenWrt',
			version: b.release ? b.release.description : null,
			current: b.release?.distribution === 'OpenWrt' ? b.release.version : null, target: b.release?.target, board: b.board_name,
			ip: lan ? (lan['ipv4-address'] || [])[0]?.address : null,
			uplink: gw ? [ gw.via, gw.tech ].filter(Boolean).join(' ') :
				s.uplink?.kind == 'wifi' ? [ _('WiFi'), s.uplink.wifi?.ssid ].filter(Boolean).join(' · ') :
				s.uplink?.kind == 'repeater' ? [ _('WiFi Repeater'), s.uplink.wifi?.ssid ].filter(Boolean).join(' · ') :
				s.uplink?.kind == 'wan' ? _('WAN') : null,
			parent: gw ? gw.display : null,
			ch2: ch(band(data.BAND['2g'])),
			ch5: ch(band(data.BAND['5g'])),
			clients: String(s.clients.filter((c) => c.online).length),
			uptime: (s.info || {}).uptime
		};
	},

	inventory() {
		const rows = [ this.row(), ...this.snap.aps.map((ap) => ({
			id: 'ap:' + ap.id, ap, type: _('Access Point'), name: ap.name || ap.address || ap.mac || ap.id,
			ip: ap.address, online: !this.stale && !ap.pending && ap.online,
			app: ap.source === 'native' ? [ 'OpenWrt', ap.version ].filter(Boolean).join(' ') : ap.source,
			current: ap.source === 'native' ? ap.version : null, version: ap.version, target: ap.target, board: ap.board,
			clients: ap.online && !ap.pending ? String(ap.clients.length) : null,
			uplink: ap.uplink?.confirmed ? ap.uplink.kind : null,
			parent: ap.uplink?.confirmed ? ap.uplink.peer : null
		})) ];
		for (const d of rows) {
			const update = this.updates?.get(d.id);
			d.running = d.ap?.upgrade === 'running' || this.started?.get(d.id) > Date.now();
			if (!d.online || !update || d.current !== update.current || d.target !== update.target || d.board !== update.board) continue;
			d.latest = update.latest;
			d.selectable = d.ap?.source === 'native' && this.manageAPs && this.snap.sshReady && !d.running &&
				[ 'ready', 'failed' ].includes(d.ap.upgrade);
		}
		return rows;
	},

	status(d) {
		if (d.ap?.pending) return _('Pending Adoption');
		if (d.running) return _('Updating…');
		if (!d.online) return _('Offline');
		if (d.ap?.upgrade === 'failed') return _('Update failed');
		if (d.latest) return _('Update available');
		return E('span', { class: 'u-ok' }, [ _('Online') ]);
	},

	async checkOpenWrt() {
		this.checkButton.disabled = true;
		this.checkStatus.textContent = _('Checking OpenWrt releases…');
		this.draw();
		try {
			const result = await releases.openwrt(this.inventory().filter(d => d.online && d.current));
			this.updates = result.updates;
			this.checkStatus.textContent = result.failed ? _('Some firmware checks failed.') : '';
		} catch {
			this.updates = null;
			this.checkStatus.textContent = _('Could not check OpenWrt releases.');
		}
		this.checkButton.disabled = false;
		this.draw();
	},

	updateSelection() {
		const n = this.selection.size;
		this.bulk.hidden = !this.candidates.length;
		this.selectAll.checked = n > 0 && n === this.candidates.length;
		this.selectAll.indeterminate = n > 0 && !this.selectAll.checked;
		this.updateButton.disabled = !n || this.submitting;
		this.updateButton.textContent = n ? _('Update selected (%d)').format(n) : _('Update selected');
	},

	reviewAPs() {
		const selected = this.candidates.filter(d => this.selection.has(d.id));
		if (!selected.length || this.submitting) return;
		const states = selected.map(() => E('span', { role: 'status' }));
		const close = E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]);
		const submit = E('button', { type: 'button', class: 'btn cbi-button-action', click: async () => {
			if (submit.disabled) return;
			this.submitting = submit.disabled = close.disabled = true;
			this.updateSelection();
			for (const [i, d] of selected.entries()) {
				const live = this.candidates.find(x => x.id === d.id && x.current === d.current && x.latest === d.latest && x.ip === d.ip);
				if (!live || !this.selection.has(d.id)) { states[i].textContent = _('Skipped: device changed'); continue; }
				states[i].textContent = _('Starting…');
				try {
					const result = await accesspoints.upgrade(d.ap.mac, d.current, d.latest);
					if (!result?.ok) throw new Error();
					// Bridge the gap until the next AP report shows the running update.
					this.started.set(d.id, Date.now() + 30000);
					states[i].textContent = _('Started');
				} catch { states[i].textContent = _('Start not confirmed. Check the AP before retrying.'); }
			}
			this.selection.clear();
			this.submitting = close.disabled = false;
			close.textContent = _('Close');
			submit.remove();
			this.draw();
		} }, [ _('Start updates') ]);
		ui.showModal(_('Update OpenWrt on selected APs?'), [
			E('p', {}, [ _('Back up each AP first. Updates can restart several APs at once and disconnect Wi-Fi clients. Keep power connected.') ]),
			E('p', {}, [ _('Each AP sends its model and installed package list to its OpenWrt build service.') ]),
			E('ul', {}, selected.map((d, i) => E('li', {}, [ `${d.name} (${d.ip}) · ${d.current} → ${d.latest} `, states[i] ]))),
			E('div', { class: 'button-row' }, [ close, submit ])
		]);
	},

	canFlash() {
		return this.flash && !this.flash.readonly && this.flash.satisfied !== false && this.row().online;
	},

	reviewFirmware() {
		if (!this.canFlash()) return;
		const router = this.row();
		ui.showModal(_('Review OpenWrt firmware update'), [
			E('p', {}, [ [ router.name, router.model, router.ip, router.app ].filter(Boolean).join(' · ') ]),
			E('p', {}, [ _('Back up your configuration and remove EasyWRT before flashing. Verify the image matches your model and check its checksum. The router will restart and disconnect users.') ]),
			E('div', { class: 'right' }, [
				E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]), ' ',
				E('button', { type: 'button', class: 'btn cbi-button-action', click: () => {
					ui.hideModal();
					if (this.canFlash()) location.href = L.url('admin/system/flash');
				} }, [ _('Open Backup / Flash Firmware') ])
			])
		]);
	},

	draw() {
		const q = this.query;
		const status = (x) => x.ap?.pending ? _('Pending Adoption') : x.online ? _('Online') : _('Offline');
		const available = _('OpenWrt update available');
		const groups = [
			[ 'updates', _('Updates'), (x) => x.latest ? available : null, [ available ] ],
			[ 'status', _('Status'), status, [ _('Pending Adoption'), _('Online'), _('Offline') ] ],
			[ 'type', _('Devices'), (x) => x.type, [ _('Gateway'), _('Switch'), _('Access Point') ] ],
			[ 'model', _('Models'), (x) => x.model, null ]
		];
		const searched = this.inventory().filter((d) => !q || [ d.name, d.model, d.ip, d.app, d.ap?.mac, d.type ].some((v) => v && String(v).toLowerCase().indexOf(q) >= 0));
		const [ lo, hi ] = this.uptime;
		const depth = (x) => [ _('Gateway'), _('Switch'), _('Access Point') ].indexOf(x.type);
		const rows = searched.filter((x) => groups.every(([ id, , fn ]) => !this.filters[id]?.length || this.filters[id].indexOf(fn(x)) >= 0) &&
			(!x.ap || (!lo && hi == UPTIME.length - 1)) && (x.uptime ?? 0) >= UPTIME[lo] && (hi == UPTIME.length - 1 || (x.uptime ?? 0) <= UPTIME[hi]));

		this.candidates = rows.filter(d => d.selectable);
		for (const id of this.selection)
			if (!this.candidates.some(d => d.id === id)) this.selection.delete(id);
		this.updateSelection();

		dom.content(this.groupsBox, [
			...groups.map(([ id, title, fn, fixed ]) => {
				const counts = {};

				(fixed || []).forEach((k) => counts[k] = 0);
				searched.forEach((x) => { const v = fn(x); if (v != null) counts[v] = (counts[v] || 0) + 1; });

				const checks = Object.keys(counts).map((k) =>
					cui.check(k, counts[k], (this.filters[id] || []).indexOf(k) >= 0, (on) => {
						const f = (this.filters[id] || []).filter((x) => x != k);

						if (on) f.push(k);
						if (f.length) this.filters[id] = f; else delete this.filters[id];
						this.draw();
					}));
				if (id === 'updates') {
					checks.push(this.checkStatus, this.checkButton);
					if (this.manageAPs && searched.some(d => d.online && d.ap?.source === 'native' && (!d.current || d.latest && d.ap.upgrade === 'readonly')))
						checks.push(E('a', { class: 'u-link', href: L.url('admin/settings/accesspoints') }, [ _('Set up AP updates') ]));
				}
				return checks.length ? cui.group(`devices.${id}`, title, checks) : '';
			}),
			cui.group('devices.recovery', _('Device Auto-Recovery'), [ E('label', { 'class': 'u-check u-fdis', 'data-tip': _('This router has no PoE ports.') }, [
				E('input', { 'type': 'checkbox', 'disabled': '' }), E('span', {}, [ _('PoE Recovery') ]), E('span', { 'class': 'u-cnt' }, [ '(0)' ]) ]) ]),
		]);

		if (this.topo)
			rows.sort((a, b) => depth(a) - depth(b));

		this.table.update(rows, q || Object.keys(this.filters).length || lo > 0 || hi < UPTIME.length - 1);
	},

	apOverview(d) {
		const ap = d.ap;
		const count = d.online ? ap.ports?.length : 0;
		const setup = d.online && ap.source === 'native' && (!ap.upgrade || ap.upgrade === 'readonly') && this.manageAPs;
		return E('div', {}, [
			cui.section(_('Access Point'), cui.kv([
				[ _('Status'), this.status(d) ], [ _('Firmware'), d.current ], [ _('Available version'), d.latest ],
				[ _('IP Address'), d.ip ], [ _('MAC Address'), ap.mac ], [ _('Connected'), d.clients ],
				[ _('Uplink'), d.uplink ], [ _('Parent Device'), d.parent ]
			])),
			setup || !count ? E('p', {}, [ E('a', { href: L.url('admin/settings/accesspoints') }, [ _('Manage access points') ]),
				setup ? _(' → Manage → Enable OpenWrt updates. Choose Update reporting for version checks only.') : '' ]) : '',
			count ? E('a', { 'href': L.url('admin/ports') + '#ap=' + encodeURIComponent(ap.id) },
				[ _('View ports (%d)').format(count) ]) : ''
		]);
	},

	open(id, refresh) {
		const d = this.inventory().find((x) => x.id === id);
		if (!d)
			return this.panel.close();

		this.table.select(id);

		if (!refresh)
			history.replaceState(null, '', '#device=' + encodeURIComponent(id));

		if (d.ap)
			return this.panel.open(d.name, [
				{ id: 'overview', label: _('Overview'), render: () => this.apOverview(d) }
			], 'overview');

		this.panel.open(d.name, [
			{ id: 'overview', icon: 'binoculars', label: _('Overview'), render: () => this.overview(d) },
			{ id: 'insights', icon: 'chart-column', label: _('Insights'), render: () => this.insights() },
			{ id: 'settings', icon: 'settings', label: _('Settings'), render: () => this.settings() }
		], refresh ? this.panel.active : 'overview');
	},

	/*
	 * Overview (G10/DV05), the 10.6 cards: identity with the port map and
	 * Port Manager, then the connection rows. Radios and live uplink
	 * activity follow as their own sections.
	 */
	overview(d) {
		const s = this.snap;
		const lan = s.lan;
		const br = lan ? s.devices[lan.l3_device || lan.device] : null;

		return [
			cui.section(null, [
				cui.ident({
					glyph: cui.glyph('gateway'), off: !d.online, title: d.name, sub: null,
					link: [ d.parent ? _('Connected to') : _('Uplink'), ' ', d.parent ? E('a', { 'href': L.url('admin/clients') }, [ d.parent ]) : '-' ],
					when: d.model
				}),
				portMap(s),
				E('a', { 'class': 'btn u-pact', 'href': L.url('admin/ports') }, [ _('Port Manager') ])
			], { cls: 'u-dv-id' }),
			d.online ? '' : cui.section(null, [ E('div', { 'class': 'u-pwarn' }, [ data.icon('triangle-alert'),
				E('span', {}, [ E('strong', {}, [ _('Device Unreachable.') ]), ' ', _('The last refresh did not get an answer from the router.') ]) ]) ]),
			cui.section(null, cui.kv([
				[ _('Connected Via'), d.uplink || '-' ],
				[ _('IP Address'), d.ip ],
				[ _('MAC Address'), br?.mac ? br.mac.toUpperCase() : null ],
				[ _('Uptime'), data.fmtDuration(d.uptime) ],
				[ _('Firmware'), d.version ], [ _('Available version'), d.latest ]
			])),
			d.latest && this.canFlash() ? cui.cardAction('hard-drive-download', _('Review firmware update'), () => this.reviewFirmware()) : '',
			cui.section(_('Uplink Activity'), cui.kv([
				[ _('Download'), this.rates ? E('span', { 'class': 'u-down' }, [ '↓ ', data.fmtRate(this.rates[0]) ]) : '-' ],
				[ _('Upload'), this.rates ? E('span', { 'class': 'u-up' }, [ '↑ ', data.fmtRate(this.rates[1]) ]) : '-' ]
			]), { id: 'device.uplink' }),
			cui.section(_('Radios'), s.radios.length ? cui.kv(s.radios.map((r) => [
				r.band, r.disabled ? E('span', { 'class': 'u-muted' }, [ _('Disabled') ]) : `${_('Channel')} ${r.channel ?? '?'} · ${r.ifaces.length} SSID`
			])) : [ cui.note(_('This router has no WiFi radios.')) ], { id: 'device.radios' })
		];
	},

	/*
	 * Insights (DV05): History (Device | Clients; the router logs no
	 * device events, so it shows the reference's empty state), System
	 * Statistics (memory, storage, load) and the per-interface throughput.
	 */
	insights() {
		const i = this.snap.info || {};
		const m = i.memory || {};
		const used = m.total ? (m.total - (m.available ?? m.free)) : 0;
		const meter = (label, pct, text) => E('div', { 'class': 'u-meter' }, [
			E('div', { 'class': 'u-kv' }, [ E('span', {}, [ label ]), E('span', {}, [ text ]) ]),
			E('div', { 'class': 'u-bar' }, [ E('i', { 'style': `width:${Math.min(100, pct).toFixed(1)}%` }) ])
		]);
		const load = (i.load || []).map((l) => (l / 65536).toFixed(2));
		const hist = E('div', {});
		const drawHist = (v) => dom.content(hist, v == 'clients'
			? cui.note(_('%d clients connected now; the router keeps no connection history.').format(this.snap.clients.filter((c) => c.online).length))
			: cui.note(_('No logged activity for this device')));

		this.histView ??= 'device';
		drawHist(this.histView);

		return [
			cui.section(_('History'), [
				cui.cap([ { id: 'device', label: _('Device') }, { id: 'clients', label: _('Clients') } ], this.histView, (v) => { this.histView = v; drawHist(v); }, 'u-cap-sm'),
				E('div', { 'class': 'u-phist' }, [ hist ])
			], { id: 'device.history' }),
			cui.section(_('System Statistics'), [
				meter(_('Memory'), m.total ? used / m.total * 100 : 0, m.total ? `${data.fmtBytes(used)} / ${data.fmtBytes(m.total)}` : '-'),
				meter(_('Storage'), i.root?.total ? i.root.used / i.root.total * 100 : 0, i.root?.total ? `${data.fmtBytes(i.root.used * 1024)} / ${data.fmtBytes(i.root.total * 1024)}` : '-'),
				meter(_('Temporary'), i.tmp?.total ? i.tmp.used / i.tmp.total * 100 : 0, i.tmp?.total ? `${data.fmtBytes(i.tmp.used * 1024)} / ${data.fmtBytes(i.tmp.total * 1024)}` : '-'),
				...cui.kv([ [ _('Load Average'), load.join(' · ') ], [ _('Uptime'), data.fmtDuration(i.uptime) ] ])
			], { id: 'device.stats', open: false }),
			...this.wifi()
		];
	},

	/*
	 * Wi-Fi throughput per SSID interface (collectd interface plugin, in RAM),
	 * shown only for interfaces with recorded data; kept across refreshes.
	 */
	wifi() {
		const host = this.snap.board?.hostname;
		const ifs = (this.snap.radios || []).flatMap((r) => r.ifaces.filter((w) => w.ifname).map((w) => [ r, w ]));

		this.wcharts ??= {};

		/* the radios first, disabled ones included */
		const list = (this.snap.radios || []).length ? [ cui.section(_('WiFi'), cui.kv(this.snap.radios.map((r) => [
			r.band, r.disabled ? E('span', { 'class': 'u-muted' }, [ _('Disabled') ]) :
				`${_('Channel')} ${r.channel ?? '?'} · ${r.ifaces.reduce((n, w) => n + w.clients.length, 0)} ${_('clients')}`
		])), { id: 'device.wifi' }) ] : [];

		if (!host || !ifs.length)
			return list;

		return list.concat(ifs.map(([ r, w ]) => {
			let node = this.wcharts[w.ifname];

			if (node) {
				node.resume();
			}
			else {
				node = this.wcharts[w.ifname] = chart.card({
					title: w.ssid || w.ifname, sub: [ r.band, w.ifname ].filter(Boolean).join(' · '), key: 'wifi', poll: 60, height: 140, hideEmpty: true,
					series: [ { label: _('Download'), cls: 'down', arrow: '↓' }, { label: _('Upload'), cls: 'up', arrow: '↑' } ],
					fmt: (v) => data.fmtRate(v),
					/* an access point transmits what its clients download */
					load: (range) => chart.rrd(data.rrdPath(host, w.ifname), range).then((d) => d && {
						times: d.times, values: [ 1, 0 ].map((k) => (d.cols[k] || []).map((v) => v == null ? null : v * 8))
					})
				});
			}

			return cui.card([ node ], 'u-cx-wcard');
		}));
	},

	/*
	 * Settings (DV04): in-panel controls in the 10.6 order: Name, Radios
	 * (per band: width, channel, transmit power, minimum RSSI), IP
	 * Settings, Advanced, Manage. Name, the LAN address and the MTU are
	 * staged through the shared form and LuCI's apply with rollback; the
	 * LAN address keeps the browser-reachability warning. UniFi-only
	 * controls (Network Override, Flow Control, Locate, Set Replacement
	 * Device) show their unavailable state.
	 */
	settings() {
		const box = E('div', {}, [ cui.section(null, [ E('span', { 'class': 'u-muted' }, [ _('Loading…') ]) ]) ]);

		Promise.all([ set.useStyles(), Promise.all([ uci.load([ 'system', 'network' ]), data.loadOpt([ 'wireless' ]) ]), set.radios(), L.resolveDefault(chanai.status(), null) ])
			.then(([ , , rinfo, ai ]) => {
				const devs = radio.devices(rinfo);

				return radio.load(devs).then((lists) => dom.content(box, this.settingsForm({ rinfo, ai, devs, lists })));
			}).catch(
			(e) => dom.content(box, cui.section(null, [ E('span', { 'class': 'u-bad' }, [ e.message ]) ])));

		return box;
	},

	/* rad: { rinfo, ai, devs, lists } for the Radios rows (cortex/radio.js) */
	settingsForm(rad) {
		const sys = uci.sections('system', 'system')[0] || {};
		const lan = uci.get('network', 'lan') || {};
		/* the LAN bridge's device section (cortex/vlan.js lanBridge()) */
		const devsec = vui.lanBridge();
		const f = new set.Form();

		/* The router's own address stays in the Networks editor, which owns
		   the browser-lockout checks; here it is shown with a link. */
		f.input('hostname', _('Name'), sys.hostname || '', { validate: (v) => data.HOSTNAME.test(v) ? null : _('Letters, digits and hyphens; up to 63 characters.') });
		/* Radios, per band, as UniFi's device settings show them */
		const radSaves = [];
		if (rad?.devs.length) {
			f.head(_('Radios'));
			rad.devs.forEach((d) => radSaves.push(radio.rows(f, d, { rinfo: rad.rinfo, ai: rad.ai, lists: rad.lists[d['.name']] })));
		}
		f.head(_('IP Settings'));
		f.check('override', '', false, _('Network Override'), { help: _('Not available: this router is the gateway of its own network.'), helpPopover: true });
		f.text(_('IP Configuration'), E('span', {}, [ lan.proto == 'dhcp' ? _('DHCP') : `${_('Static')} · ${set.cidr(lan) || '-'}`, ' ',
			E('a', { 'href': L.url('admin/settings/networks') }, [ _('Edit in Networks') ]) ]));
		f.head(_('Advanced'));
		f.input('mtu', _('Jumbo Frames (MTU)'), devsec?.mtu || '', { placeholder: '1500', type: 'number', show: () => !!devsec,
			validate: (v) => !v || (+v >= set.MTU_MIN && +v <= set.MTU_MAX) ? null : _('Enter %d-%d, or leave empty for 1500.').format(set.MTU_MIN, set.MTU_MAX) });
		f.check('flow', '', false, _('Flow Control'), { help: _('Not configurable on this switch.'), helpPopover: true });
		f.rows.filter((r) => r.key == 'override' || r.key == 'flow').forEach((r) => {
			r.row.querySelector('input').disabled = true;
			r.row.querySelector('.u-fcheck')?.classList.add('u-fdis');
		});

		const ed = set.editor({
			flat: true,
			form: f,
			back: () => { uci.unload([ 'system', 'network', 'wireless' ]); this.panel.draw(); },
			save: (v) => {
				set.put('system', sys['.name'], 'hostname', v.hostname);
				radSaves.forEach((fn) => fn(v));

				if (devsec && (v.mtu || null) != (devsec.mtu || null))
					set.put('network', devsec['.name'], 'mtu', v.mtu || null);
			}
		});

		const manage = (label, href, tip) => E('div', { 'class': 'u-pman' }, [
			typeof href === 'function' ? E('button', { type: 'button', class: 'u-link', click: href }, [ label ]) :
			href ? E('a', { 'href': href }, [ label ]) : E('span', { 'class': 'u-fdis' }, [ label ]),
			E('span', { 'class': 'u-help-trigger', 'data-tip': tip, 'aria-label': tip, 'role': 'img' }, [ data.icon('info') ])
		]);

		return [
			cui.section(null, [ ed ], { cls: 'u-psec-form' }),
			cui.section(_('Manage'), [
				E('label', { 'class': 'u-check', 'data-tip': _('LED behaviour is set under System › LED Configuration.') }, [
					E('input', { 'type': 'checkbox', 'checked': '', 'disabled': '' }), E('span', {}, [ _('LED') ]) ]),
				manage(_('Set Replacement Device'), null, _('Not available: there is no controller to move settings between devices.')),
				manage(_('Load Configuration'), L.url('admin/system/flash'), _('Restore a configuration backup (Backup / Flash Firmware).')),
				this.canFlash() ? manage(_('Manual Firmware Update'), () => this.reviewFirmware(), _('Review firmware and backup options.')) : '',
				manage(_('Locate'), null, _('Not available on this router.')),
				manage(_('Restart'), L.url('admin/settings/management') + '#maintenance', _('Restart from Settings › Management › Controls, with a confirmation.'))
			], { id: 'device.manage' })
		];
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
