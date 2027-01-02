'use strict';
'require view';
'require ui';
'require cortex.releases as releases';
'require dom';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.chart as chart';
'require uci';
'require cortex.set as set';
'require cortex.vlanui as vui';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

let apModule = null;
let chanaiModule = null;
let radioModule = null;
let historyModule = null;

async function optionalModule(name, has) {
	if (typeof L == 'undefined' || !L.require) return null;
	const mod = await L.require(name).catch(() => null);
	return mod && has(mod) ? mod : null;
}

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

function apError(code) {
	return ({
		confirm: _('Confirm this action first.'), invalid: _('Enter valid values.'), not_found: _('Not found. Refresh and try again.'),
		unavailable: _('This access point is offline or has not allowed device management.'),
		save: _('Could not save the change.'), key: _('Enter a valid Wi-Fi password.'), limit: _('Too many entries.'),
		too_large: _('The Wi-Fi configuration is too large.'), backup: _('Could not back up the AP first. Nothing was changed.'),
		apply: _('The AP did not confirm the change. Use Rollback if needed.'), no_bands: _('No matching radio band on this AP.'),
		keep: _('The AP did not confirm the new Wi-Fi settings and will roll back automatically.'),
		helper_upgrade: _('Update device management on this AP in Settings › Access Points first.'),
		ssh: _('The AP did not answer over SSH.'), pending: _('This access point is still pending adoption.'),
		offline: _('The access point is offline.'), permission: _('Allow device management for this AP first.'),
		not_adopted: _('This is not a paired OpenWrt access point.')
	})[code] || code;
}

function apBand(band) {
	return ({ '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' })[band] || band || '-';
}

function apEncName(enc) {
	return ({ psk2: 'WPA2', 'psk-mixed': 'WPA/WPA2', sae: 'WPA3', 'sae-mixed': 'WPA2/WPA3', owe: _('Enhanced Open'), none: _('Open') })[enc] || enc;
}

/* An AP's channel(s) on one band: null without a radio there, as for the router. */
function apChannel(ap, band) {
	const list = (ap.radios || []).filter((x) => x.band == band);
	if (!list.length) return null;
	const active = list.filter((x) => !x.disabled);
	if (!active.length) return _('Off');
	const channels = [];
	for (const r of active) {
		const ch = String(r.channel || _('Auto'));
		if (!channels.includes(ch)) channels.push(ch);
	}
	return channels.join(', ');
}

function apLink(kind) {
	return ({ ethernet: _('Ethernet'), mesh: _('Mesh'), wifi: _('Wi-Fi') })[kind] || kind;
}

function apTime(ts) {
	return ts ? new Date(ts * 1000).toLocaleString() : '-';
}

function apTable(headers, rows, empty) {
	if (!rows.length)
		return E('div', { class: 'u-sempty' }, [ empty || _('Nothing yet.') ]);
	return E('div', { class: 'u-stbl-wrap' }, E('table', { class: 'u-stbl' }, [
		E('thead', {}, E('tr', {}, headers.map((h) => E('th', {}, [ h ])))),
		E('tbody', {}, rows.map((cells) => E('tr', {}, cells.map((c) => E('td', {}, [ c == null ? '-' : c ])))))
	]));
}

function apActionRow(buttons) {
	return E('div', { class: 'u-ap-actions' }, buttons.filter(Boolean));
}

async function snapshot(refresh) {
	const [snap, inventory] = await Promise.all([
		data.load(refresh, { bandwidth: false, slow: true }),
		apModule?.snapshot ? Promise.resolve().then(() => apModule.snapshot(refresh, true)).catch(() => ({ aps: [], inventory: false })) : { aps: [], inventory: false }
	]);
	return { ...snap, aps: inventory?.aps || [], sshReady: !!inventory?.ready, inventory: !!inventory && inventory.inventory !== false };
}

return view.extend({
	async load() {
		apModule = await optionalModule('cortex.accesspoints', (m) => typeof m.snapshot == 'function');
		if (!apModule && (typeof L == 'undefined' || !L.require) && typeof accesspoints != 'undefined') apModule = accesspoints;
		chanaiModule = await optionalModule('cortex.chanai', (m) => typeof m.status == 'function');
		if (!chanaiModule && (typeof L == 'undefined' || !L.require) && typeof chanai != 'undefined') chanaiModule = chanai;
		const tree = typeof ui != 'undefined' && ui.menu?.load ? await ui.menu.load().catch(() => null) : null;
		const admin = tree?.children?.admin?.children;
		/* The Devices page itself needs read access only; its settings write the system and network configuration. */
		this.devicesWritable = await set.canWrite([ 'admin', 'settings', 'system' ]) && await set.canWrite([ 'admin', 'settings', 'networks' ]);
		this.flash = admin?.system?.children?.flash;
		const wifi = admin?.wifi;
		this.wifiRoute = !!wifi && wifi.satisfied !== false;
		this.wifiWritable = this.wifiRoute && await set.canWrite([ 'admin', 'wifi' ]);
		const chanaiNode = wifi?.children?.chanai;
		const hasChildren = !!wifi && Object.prototype.hasOwnProperty.call(wifi, 'children');
		this.chanaiRoute = this.wifiRoute && (hasChildren
			? !!chanaiNode && chanaiNode.satisfied !== false
			: true);
		if (!this.chanaiRoute) chanaiModule = null;
		radioModule = await optionalModule('cortex.radio', (m) => typeof m.devices == 'function' && typeof m.load == 'function' && typeof m.rows == 'function');
		if (!radioModule && (typeof L == 'undefined' || !L.require) && typeof radio != 'undefined') radioModule = radio;
		if (!this.wifiRoute) radioModule = null;
		const aps = admin?.settings?.children?.accesspoints;
		const profiles = admin?.settings?.children?.profiles;
		const activity = admin?.settings?.children?.activity;
		this.profilesRoute = !!profiles && profiles.satisfied !== false;
		this.activityRoute = !!activity && activity.satisfied !== false;
		historyModule = await optionalModule('cortex.history', (m) => m && typeof m.rrd == 'function');
		if (!historyModule && typeof history !== 'undefined' && history && typeof history.rrd == 'function') historyModule = history;
		const activityMod = this.activityRoute ? await optionalModule('cortex.activity', (m) => m && typeof m.snapshot == 'function') : null;
		this.activityAvailable = !!activityMod || (typeof dnsActivity !== 'undefined' && dnsActivity && typeof dnsActivity.snapshot == 'function');
		this.apRoute = !!apModule && !!aps && aps.satisfied !== false;
		this.manageAPs = this.apRoute && await set.canWrite([ 'admin', 'settings', 'accesspoints' ]);
		if (!this.apRoute) apModule = null;
		return Promise.all([ data.useStyles(), snapshot(false) ]).then(([, snap]) => snap);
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

		/* most routers have no 6 GHz radio: show that column only where one exists */
		const six = (snap.radios || []).some((r) => r.band == data.BAND['6g']) ||
			(snap.aps || []).some((ap) => (ap.radios || []).some((r) => r.band == '6g'));
		this.table = new cui.Table([
			{ key: 'online', title: '', cls: 'u-c-select', fixed: true, phone: true, render: (d) => d.selectable ? E('input', {
				type: 'checkbox', 'aria-label': _('Select %s').format(d.name), 'data-table-focus': `select:${d.id}`,
				checked: this.selection.has(d.id) ? '' : null, click: (ev) => ev.stopPropagation(),
				change: (ev) => {
					if (ev.target.checked) this.selection.add(d.id); else this.selection.delete(d.id);
					this.updateSelection();
				}
			}) : cui.dot(d.online ? 'ok' : '') },
			{ key: 'name', title: _('Name'), fixed: true, phone: true, action: true, cls: 'u-c-name', render: (d) => E('span', { 'class': 'u-name' }, [
				data.deviceArt(d.ap ? 'ap' : 'router'),
				E('span', { 'class': 'u-name-t' }, [ d.name ])
			]) },
			{ key: 'type', title: _('Type'), hidden: true },
			{ key: 'app', title: _('Application'), render: (d) => d.latest ? `${d.app} → ${d.latest}` : d.app },
			{ key: 'status', title: _('Status'), phone: true, render: (d) => this.status(d) },
			{ key: 'ip', title: _('IP Address') },
			{ key: 'uplink', title: _('Uplink') },
			{ key: 'parent', title: _('Parent Device') },
			{ key: 'ch2', title: _('Ch. 2.4 GHz') },
			{ key: 'ch5', title: _('Ch. 5 GHz') },
			{ key: 'ch6', title: _('Ch. 6 GHz'), hidden: !six },
			{ key: 'clients', title: _('Connected') },
			{ key: 'model', title: _('Model'), hidden: true },
			{ key: 'version', title: _('Firmware'), hidden: true },
			{ key: 'uptime', title: _('Uptime'), hidden: true, render: (d) => d.uptime != null ? data.fmtDuration(d.uptime) : null }
		], { id: 'devices', rowKey: 'id', noun: _('Devices'), onclick: (d) => this.open(d.id) });

		this.panel = new cui.Panel({ onclose: () => { this.table.select(null); history.replaceState(null, '', location.pathname + (location.search || '')); } });
		this.groupsBox = E('div');
		this.filters = {};
		/* The range groups are built once (and on Clear Filters), so a
		   redraw never detaches a handle that is being dragged. */
		this.rangeBox = E('div');
		const ranges = () => {
			this.uptime = [ 0, UPTIME.length - 1 ];
			dom.content(this.rangeBox, [
				cui.group('devices.uptime', _('Uptime'), [ cui.ticks([ _('Min'), '1D', '3D', '1W', '1M', _('All') ], this.uptime,
					(v) => { this.uptime = v; this.draw(); }, null, _('Uptime')) ])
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
				this.apRoute ? [ _('Manage access points'), () => location.href = L.url('admin/settings/accesspoints') ] : null,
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

			/* live tabs follow the poll; forms and AP management tabs are never
			   rebuilt under the user (they would lose input or refetch logs) */
			if (this.panel.isOpen && this.panel.active != 'settings') {
				if (String(this.table.selected || '').startsWith('ap:') && this.panel.active != 'overview')
					return;
				this.open(this.table.selected, true);
			}
		}), 5);

		return root;
	},

	row() {
		const s = this.snap;
		const b = s.board || {};
		const lan = s.lan;
		const gw = s.clients.filter((c) => c.gateway)[0];
		const ch = (bd) => {
			const list = (s.radios || []).filter((r) => r.band == bd);
			if (!list.length) return null;
			const active = list.filter((r) => !r.disabled);
			if (!active.length) return _('Off');
			return [ ...new Set(active.map((r) => String(r.channel ?? '-'))) ].join(', ');
		};

		return {
			id: 'self',
			/* the page is served by this router, so it is reachable; a failed
			   poll marks it offline (greyed row, as in 10.6) */
			online: !this.stale,
			type: _('Gateway'),
			name: b.hostname || '?',
			model: b.model,
			app: b.release ? [ b.release.distribution || 'OpenWrt', b.release.version ].filter(Boolean).join(' ') : 'OpenWrt',
			version: b.release ? b.release.description : null,
			current: b.release?.distribution === 'OpenWrt' ? b.release.version : null, target: b.release?.target, board: b.board_name,
			ip: lan ? (lan['ipv4-address'] || [])[0]?.address : null,
			uplink: gw ? [ gw.via, gw.tech ].filter(Boolean).join(' ') :
				s.uplink?.kind == 'wifi' ? [ _('WiFi'), s.uplink.wifi?.ssid ].filter(Boolean).join(' · ') :
				s.uplink?.kind == 'repeater' ? [ _('WiFi Repeater'), s.uplink.wifi?.ssid ].filter(Boolean).join(' · ') :
				s.uplink?.kind == 'wan' ? _('WAN') : null,
			parent: gw ? gw.display : null,
			ch2: ch(data.BAND['2g']),
			ch5: ch(data.BAND['5g']),
			ch6: ch(data.BAND['6g']),
			clients: String(s.clients.filter((c) => c.online).length),
			uptime: (s.info || {}).uptime
		};
	},

	inventory() {
		const rows = [ this.row(), ...this.snap.aps.map((ap) => ({
			id: 'ap:' + ap.id, ap, type: _('Access Point'), name: ap.name || ap.address || ap.mac || ap.id,
			model: ap.hardware?.model, ip: ap.address, online: !this.stale && !ap.pending && ap.online,
			...(ap.online && !ap.pending ? { ch2: apChannel(ap, '2g'), ch5: apChannel(ap, '5g'), ch6: apChannel(ap, '6g') } : {}),
			app: ap.source === 'native' ? [ 'OpenWrt', ap.version ].filter(Boolean).join(' ') : ap.source,
			current: ap.source === 'native' ? ap.version : null, version: ap.version, target: ap.target, board: ap.board,
			clients: ap.online && !ap.pending ? String(ap.clients.length) : null,
			uptime: ap.online && !ap.pending && ap.stats?.uptime != null ? ap.stats.uptime : null,
			uplink: ap.uplink?.confirmed ? apLink(ap.uplink.kind) : null,
			parent: ap.uplink?.confirmed ? this.peerName(ap.uplink.peer) : null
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
		if (d.ap?.pending) return E('span', { class: 'u-warn' }, [ _('Pending Adoption') ]);
		if (d.running) return _('Updating…');
		if (!d.online) return E('span', { class: 'u-bad' }, [ _('Offline') ]);
		if (d.ap?.upgrade === 'failed') return E('span', { class: 'u-bad' }, [ _('Update failed') ]);
		if (d.latest) return E('span', { class: 'u-warn' }, [ _('Update available') ]);
		return _('Online');
	},

	/* An uplink peer MAC as a name: this router, another AP or a client. */
	peerName(mac) {
		const m = String(mac || '').toUpperCase();
		const s = this.snap;
		if (!m) return null;
		if (Object.values(s.devices || {}).some((x) => String(x?.mac || '').toUpperCase() == m)) return s.board?.hostname || m;
		const matchAp = (a) => [ a.mac, ...(a.mesh_macs || []), ...(a.ports || []).map((p) => p.mac) ]
			.some((x) => String(x || '').toUpperCase() == m);
		return s.aps.find(matchAp)?.name ||
			s.clients.find((c) => String(c.mac || '').toUpperCase() == m)?.display || m;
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
					const result = await apModule.upgrade(d.ap.mac, d.current, d.latest);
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
			[ 'status', _('Status'), status, [ ...(apModule ? [ _('Pending Adoption') ] : []), _('Online'), _('Offline') ] ],
			[ 'type', _('Devices'), (x) => x.type, [ _('Gateway'), ...(apModule ? [ _('Access Point') ] : []) ] ],
			[ 'model', _('Models'), (x) => x.model, null ]
		];
		const searched = this.inventory().filter((d) => !q || [ d.name, d.model, d.ip, d.app, d.ap?.mac, d.type ].some((v) => v && String(v).toLowerCase().indexOf(q) >= 0));
		const [ lo, hi ] = this.uptime;
		const fullUptime = !lo && hi == UPTIME.length - 1;
		const depth = (x) => [ _('Gateway'), _('Switch'), _('Access Point') ].indexOf(x.type);
		const rows = searched.filter((x) => groups.every(([ id, , fn ]) => !this.filters[id]?.length || this.filters[id].indexOf(fn(x)) >= 0) &&
			(fullUptime || (x.uptime != null && x.uptime >= UPTIME[lo] && (hi == UPTIME.length - 1 || x.uptime <= UPTIME[hi]))));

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
			})
		]);

		if (this.topo)
			rows.sort((a, b) => depth(a) - depth(b));

		this.table.update(rows, q || Object.keys(this.filters).length || lo > 0 || hi < UPTIME.length - 1);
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
				{ id: 'overview', icon: 'binoculars', label: _('Overview'), render: () => this.apOverview(d) },
				{ id: 'wifi', icon: 'wifi', label: _('Wi-Fi'), render: () => this.apWifi(d) },
				{ id: 'logs', icon: 'scroll-text', label: _('Logs'), render: () => this.apLogs(d) },
				{ id: 'backups', icon: 'history', label: _('Backups'), render: () => this.apBackups(d) }
			], refresh ? this.panel.active : 'overview');

		const tabs = [
			{ id: 'overview', icon: 'binoculars', label: _('Overview'), render: () => this.overview(d) },
			{ id: 'insights', icon: 'chart-column', label: _('Insights'), render: () => this.insights() }
		];
		if (this.devicesWritable !== false)
			tabs.push({ id: 'settings', icon: 'settings', label: _('Settings'), render: () => this.settings() });

		this.panel.open(d.name, tabs, refresh ? this.panel.active : 'overview');
	},

	openAPTab(d, tab) {
		this.panel.active = tab;
		this.panel.draw();
	},

	apOverview(d) {
		const ap = d.ap;
		const stats = ap.stats || null;
		const canManage = d.online && ap.manage;
		const count = d.online ? ap.ports?.length : 0;
		const setup = d.online && ap.source === 'native' && (!ap.upgrade || ap.upgrade === 'readonly') && this.manageAPs;
		const radios = ap.radios || [];
		const clients = d.online ? ap.clients || [] : [];
		const ports = d.online ? ap.ports || [] : [];
		const signalWord = (dbm) => {
			if (dbm == null) return null;
			if (data.signalLevel) return data.signalLevel(dbm)?.word || null;
			return dbm >= -70 ? null : _('Weak');
		};
		const weak = clients.filter((c) => c.signal != null && (data.signalLevel
			? data.signalLevel(c.signal)?.tone !== 'ok' : c.signal < -70)).length;
		const inBand = (band, ch) => ch == null || (band === '2g' ? ch >= 1 && ch <= 14 : band === '5g' ? ch >= 32 && ch <= 177 : band === '6g' ? ch >= 1 && ch <= 233 && ((ch - 1) % 4 === 0 || ch === 2) : false);
		const radioOf = (c) => {
			if (c.band === null) return null;
			const active = radios.filter((x) => !x.disabled && (!c.band || !x.band || x.band === c.band));
			const hasSsid = (x) => (x.ssids || []).some((w) => !w.disabled && w.ssid === c.ssid);
			const one = (list) => list.length === 1 ? list[0] : null;
			const onChannel = (x) => c.channel != null && (x.channel != null ? +x.channel === +c.channel : inBand(x.band, +c.channel));
			return one(active.filter((x) => onChannel(x) && hasSsid(x))) ||
				one(active.filter((x) => hasSsid(x))) ||
				one(active.filter((x) => onChannel(x) && (!c.ssid || !x.ssids?.length)));
		};
		const radioClients = (r) => clients.filter((c) => radioOf(c) === r).length;
		const rate = (c) => {
			const r = Math.max(c.rx_rate || 0, c.tx_rate || 0);
			if (!r) return '-';
			const mbps = r / 1000;
			return (mbps >= 10 ? mbps.toFixed(0) : mbps.toFixed(1)) + ' Mbps';
		};
		const actions = apActionRow([
			E('button', { type: 'button', class: 'btn', click: () => this.pingAP(d) }, [ _('Ping') ]),
			E('button', { type: 'button', class: 'btn', disabled: canManage ? null : '', click: () => canManage && this.openAPTab(d, 'logs') }, [ _('Logs') ]),
			E('button', { type: 'button', class: 'btn', disabled: canManage ? null : '', click: () => canManage && this.rebootAP(d) }, [ _('Restart') ]),
			E('button', { type: 'button', class: 'btn', disabled: canManage ? null : '', click: () => canManage && this.backupAP(d) }, [ _('Back up') ]),
			E('button', { type: 'button', class: 'btn', disabled: canManage ? null : '', click: () => canManage && this.openAPTab(d, 'backups') }, [ _('Roll back') ])
		]);
		const memory = stats?.memory?.total ? `${data.fmtBytes(stats.memory.total - (stats.memory.available || 0))} / ${data.fmtBytes(stats.memory.total)}` : null;
		const memoryPct = stats?.memory?.total ? Math.round((stats.memory.total - (stats.memory.available || 0)) / stats.memory.total * 100) + '%' : null;
		const storage = stats?.root?.total ? `${data.fmtBytes(stats.root.used)} / ${data.fmtBytes(stats.root.total)}` : null;
		const tmp = stats?.tmp?.total ? `${data.fmtBytes(stats.tmp.used)} / ${data.fmtBytes(stats.tmp.total)}` : null;
		const load = stats?.load ? stats.load.map((v) => Number(v).toFixed(2)).join(' · ') : null;
		const uptime = stats ? data.fmtDuration(stats.uptime) : null;
		const lastReport = ap.updated ? (data.ago ? data.ago(ap.updated, '-') : apTime(ap.updated)) : null;
		const connection = ap.source === 'native'
			? [ 'SSH', ap.address ? ap.address + (ap.port && ap.port !== 22 ? ':' + ap.port : '') : null ].filter(Boolean).join(' · ')
			: ap.source || '-';
		const uplink = ap.uplink?.confirmed
			? [ ap.uplink.kind, ap.uplink.device, ap.uplink.peer ].filter(Boolean).join(' · ')
			: d.uplink;
		const radioRows = radios.map((r) => [
			apBand(r.band), r.name,
			r.disabled ? E('span', { class: 'u-muted' }, [ _('Off') ]) : (r.channel ? String(r.channel) : _('Auto')),
			r.htmode || '-',
			(r.ssids || []).length ? r.ssids.map((w) => w.ssid + (w.disabled ? ' (' + _('off') + ')' : '')).join(', ') : '-',
			r.disabled ? '0' : String(radioClients(r))
		]);
		const showKick = canManage && !!this.manageAPs && !!apModule?.kickClient;
		const ctl = ap.ctl || 1;
		const clientRows = clients.map((c) => [
			c.name || c.mac,
			apBand(c.band || radioOf(c)?.band),
			c.ssid || '-',
			E('span', {}, [ (c.signal != null ? c.signal + ' dBm' : '-'), signalWord(c.signal) ? ' · ' + signalWord(c.signal) : '' ]),
			rate(c),
			...(showKick ? [ ctl >= 2
				? E('button', { type: 'button', class: 'u-link', click: () => this.kickAPClient(d, c) }, [ _('Disconnect') ])
				: E('button', { type: 'button', class: 'u-link', disabled: '' }, [ _('Disconnect') ]) ] : [])
		]);
		const portRows = ports.map((p) => [
			p.label || p.device,
			p.up ? E('span', { class: 'u-ok' }, [ _('Connected') ]) : E('span', { class: 'u-muted' }, [ _('Disconnected') ]),
			p.up ? (data.linkSpeed ? data.linkSpeed(p.speed) : (p.speed ? p.speed + ' Mb/s' : '-')) : '-',
			p.rx_bytes != null ? data.fmtBytes(p.rx_bytes) : '-',
			p.tx_bytes != null ? data.fmtBytes(p.tx_bytes) : '-'
		]);
		const normBand = (b) => b === '2.4 GHz' ? '2g' : b === '5 GHz' ? '5g' : b === '6 GHz' ? '6g' : b;
		const peers = (this.snap.aps || []).filter((a) => a.id !== ap.id && a.online && a.source === 'native');
		const local = (this.snap.radios || []).map((r) => ({ name: this.snap.board?.hostname || _('This router'),
			band: normBand(r.bandId || r.band), channel: +r.channel || null }));
		const conflicts = [];
		for (const r of radios) {
			if (r.disabled || !r.band || !+r.channel) continue;
			const names = [];
			for (const peer of peers)
				for (const pr of peer.radios || [])
					if (!pr.disabled && pr.band === r.band && +pr.channel === +r.channel) names.push(peer.name);
			for (const lr of local)
				if (lr.band === r.band && lr.channel === +r.channel) names.push(lr.name);
			if (names.length)
				conflicts.push(`${apBand(r.band)} ${_('Channel')} ${r.channel}: ${names.join(', ')}`);
		}
		const clientHeading = clients.length
			? `${clients.length} ${clients.length === 1 ? _('client') : _('clients')}` + (weak ? ` · ${weak} ${_('weak')}` : '')
			: null;
		return [
			cui.section(null, [
				E('div', { class: 'u-ap-summary' }, [
					E('strong', { class: 'u-ap-name' }, [ d.name ]),
					E('span', { class: 'u-ap-meta' }, [ [ ap.board || d.model, d.ip ].filter(Boolean).join(' · ') ]),
					E('span', { class: 'u-ap-meta' }, [ [ ap.version || d.current, uptime ? _('Uptime') + ' ' + uptime : null,
						memoryPct ? _('Memory') + ' ' + memoryPct : null ].filter(Boolean).join(' · ') ])
				]),
				actions,
				!ap.manage ? E('p', { class: 'u-muted' }, [ _('Allow device management for logs, restart, Wi-Fi provisioning and backups in Settings › Access Points.') ]) : '',
				setup ? E('p', {}, [ E('a', { href: L.url('admin/settings/accesspoints') }, [ _('Manage access points') ]),
					_(' → Manage → OpenWrt updates → Get command.') ]) : '',
				cui.kv([
					[ _('Status'), this.status(d) ], [ _('Connection'), connection ], [ _('Last report'), lastReport ],
					[ _('Uplink'), uplink ], [ _('Parent Device'), d.parent ],
					[ _('Firmware'), d.current ], [ _('Available version'), d.latest ],
					[ _('Uptime'), uptime ], [ _('Memory'), memory ], [ _('Load Average'), load ],
					[ _('Storage'), storage ], [ _('Temporary'), tmp ],
					[ _('IP Address'), d.ip ], [ _('MAC Address'), ap.mac ]
				])
			], { cls: 'u-dv-id' }),
			cui.section(_('Radios'), radioRows.length ? apTable([ _('Band'), _('Radio'), _('Channel'), _('Width'), _('SSIDs'), _('Clients') ], radioRows) :
				[ cui.note(_('This access point has not reported radios yet.')) ], { id: 'device.ap.radios' }),
			cui.section(_('Clients'), [
				clientHeading ? E('div', { class: 'u-ap-meta' }, [ clientHeading ]) : '',
				clientRows.length ? apTable(showKick
					? [ _('Client'), _('Band'), _('SSID'), _('Signal'), _('Link speed'), '' ]
					: [ _('Client'), _('Band'), _('SSID'), _('Signal'), _('Link speed') ], clientRows) :
					cui.note(d.online ? _('No clients connected.') : _('The access point is offline.')),
				showKick && ctl < 2 && clientRows.length ? E('p', { class: 'u-muted' }, [
					_('Update device management on this AP in '),
					E('a', { href: L.url('admin/settings/accesspoints') }, [ _('Settings › Access Points') ]),
					_(' to disconnect clients.')
				]) : ''
			], { id: 'device.ap.clients' }),
			cui.section(_('Wired ports'), portRows.length ? apTable([ _('Port'), _('State'), _('Speed'), _('Received'), _('Sent') ], portRows) :
				[ cui.note(d.online ? _('No Ethernet ports reported.') : _('The access point is offline.')) ],
				count ? { id: 'device.ap.ports', extra: E('a', { href: L.url('admin/ports') + '#ap=' + encodeURIComponent(ap.id) }, [ _('Port Manager') ]) } : { id: 'device.ap.ports' }),
			cui.section(_('Channels and roaming'), [
				conflicts.length ? E('ul', { class: 'u-ap-conflicts' }, conflicts.map((t) => E('li', {}, [ t ]))) :
					(radios.some((r) => !r.disabled && r.channel) ? cui.note(_('No shared channels with other access points.')) : ''),
				E('p', {}, [
					this.profilesRoute !== false ? E('a', { href: L.url('admin/settings/profiles') }, [ _('WiFi Optimization') ]) : null,
					E('a', { href: L.url('admin/clients') }, [ _('Client Devices') ]),
					this.activityRoute && this.activityAvailable ? E('a', { href: L.url('admin/settings/activity') }, [ _('DNS Activity') ]) : null
				].filter(Boolean).flatMap((x, i) => i ? [ ' · ', x ] : [ x ]))
			], { id: 'device.ap.roaming' })
		];
	},
	pingAP(d) {
		const ap = d.ap;
		const out = E('pre', { class: 'u-ap-log' }, [ _('Pinging…') ]);
		ui.showModal(_('Ping %s').format(d.name), [
			E('p', {}, [ d.ip || ap.address || ap.mac ]), out,
			E('div', { class: 'right' }, [ E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Close') ]) ])
		]);
		apModule.ping(ap.mac).then((r) => {
			out.textContent = (r?.output || '') + (r?.ok ? '\n' + _('Reply received.') : '\n' + _('No reply.'));
		}).catch((e) => { out.textContent = e.message || String(e); });
	},

	rebootAP(d) {
		const ap = d.ap;
		const error = E('p', { role: 'alert', class: 'u-bad', style: 'display:none' });
		const close = E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]);
		const submit = E('button', { type: 'button', class: 'btn cbi-button-negative', click: async () => {
			close.disabled = submit.disabled = true;
			error.style.display = 'none';
			try {
				const r = await apModule.reboot(ap.mac, true);
				if (r?.error) throw new Error(apError(r.error));
				ui.hideModal();
			} catch (e) {
				error.textContent = e.message || String(e);
				error.style.display = 'block';
				close.disabled = submit.disabled = false;
			}
		} }, [ _('Restart AP') ]);
		ui.showModal(_('Restart %s?').format(d.name), [
			E('p', {}, [ _('The AP will restart and Wi-Fi clients will disconnect for a minute or two.') ]),
			error, E('div', { class: 'button-row' }, [ close, submit ])
		]);
	},

	backupAP(d) {
		const ap = d.ap;
		const out = E('p', { role: 'status' }, [ _('Backing up…') ]);
		ui.showModal(_('Back up %s').format(d.name), [
			E('p', {}, [ _('Saves the AP wireless configuration on this router. It contains Wi-Fi passwords.') ]), out,
			E('div', { class: 'right' }, [ E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Close') ]) ])
		]);
		apModule.backup(ap.mac).then((r) => {
			if (r?.error) throw new Error(apError(r.error));
			out.textContent = _('Backup saved.');
		}).catch((e) => { out.textContent = e.message || String(e); });
	},

	kickAPClient(d, client) {
		const ap = d.ap;
		const error = E('p', { role: 'alert', class: 'u-bad', style: 'display:none' });
		const close = E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]);
		const submit = E('button', { type: 'button', class: 'btn cbi-button-negative', click: async () => {
			close.disabled = submit.disabled = true;
			error.style.display = 'none';
			try {
				const r = await apModule.kickClient(ap.mac, client.mac);
				if (r?.error) throw new Error(apError(r.error));
				ui.hideModal();
				if (Array.isArray(ap.clients)) {
					const target = String(client.mac || '').toUpperCase();
					ap.clients = ap.clients.filter((c) => String(c.mac || '').toUpperCase() !== target);
				}
				if (this.table) this.draw();
				if (this.panel?.isOpen && this.table?.selected === d.id) this.open(d.id, true);
				try {
					this.snap = await snapshot(false);
					if (this.table) this.draw();
					if (this.panel?.isOpen && this.table?.selected === d.id) this.open(d.id, true);
				} catch {}
			} catch (e) {
				error.textContent = e.message || String(e);
				error.style.display = 'block';
				close.disabled = submit.disabled = false;
			}
		} }, [ _('Disconnect') ]);
		ui.showModal(_('Disconnect %s?').format(client.name || client.mac), [
			E('p', {}, [ _('The device is disconnected from %s on %s now. It may reconnect straight away.').format(client.ssid || '-', d.name) ]),
			error, E('div', { class: 'button-row' }, [ close, submit ])
		]);
	},

	apWifi(d) {
		const box = E('div', {}, [ cui.section(null, [ E('span', { class: 'u-muted' }, [ _('Loading…') ]) ]) ]);
		const load = () => Promise.all([
			apModule.wifiList().catch(() => ({ definitions: [] })),
			apModule.groupsList().catch(() => ({ groups: [] }))
		]).then(([ w, g ]) => {
			this.wifiDefs = w.definitions || [];
			this.groups = g.groups || [];
			dom.content(box, this.apWifiView(d, load));
		}).catch((e) => dom.content(box, cui.section(null, [ E('span', { class: 'u-bad' }, [ e.message || String(e) ]) ])));
		load();
		return box;
	},

	apWifiView(d, reload) {
		const ap = d.ap;
		const defs = this.wifiDefs || [], groups = this.groups || [];
		const aps = (this.snap.aps || []).filter((a) => a.source === 'native' && !a.pending);
		const apName = (id) => (this.snap.aps || []).find((a) => a.id === id)?.name || id;
		const defOpts = (x) => {
			const items = [];
			if (x.isolate) items.push(_('Client isolation'));
			if (x.ieee80211k && x.bss_transition) items.push('802.11k/v');
			else if (x.ieee80211k) items.push('802.11k');
			else if (x.bss_transition) items.push('802.11v');
			return items.length ? items.join(' · ') : '-';
		};
		const defRows = defs.map((x) => [
			x.name, x.ssid, apEncName(x.encryption), (x.bands || []).map(apBand).join(' + '), x.network, defOpts(x),
			E('span', {}, [
				E('button', { type: 'button', class: 'u-link', click: () => this.definitionDialog(x, reload) }, [ _('Edit') ]), ' ',
				E('button', { type: 'button', class: 'u-link u-bad', click: () => this.removeDefinition(x, reload) }, [ _('Remove') ])
			])
		]);
		const groupRows = groups.map((g) => [
			g.name, (g.members || []).map(apName).join(', '),
			E('span', {}, [
				E('button', { type: 'button', class: 'u-link', click: () => this.groupDialog(g, reload) }, [ _('Edit') ]), ' ',
				E('button', { type: 'button', class: 'u-link u-bad', click: () => this.removeGroup(g, reload) }, [ _('Remove') ])
			])
		]);
		const selectedDefs = new Set(defs.map((x) => x.id));
		const selectedGroups = new Set();
		const selectedAps = new Set(ap.manage ? [ ap.mac ] : []);
		const checks = (items, set, label) => items.map((x) => E('label', { class: 'u-check' }, [
			E('input', { type: 'checkbox', checked: set.has(x.value) ? '' : null, change: (ev) => {
				if (ev.target.checked) set.add(x.value); else set.delete(x.value);
			} }),
			E('span', {}, [ label(x) ])
		]));
		const deploy = () => {
			const args = [ [ ...selectedDefs ], [ ...selectedGroups ], [ ...selectedAps ] ];
			if (!args[0].length || (!args[1].length && !args[2].length))
				return this.apNotice(_('Choose at least one Wi-Fi definition and one target.'));
			apModule.deployPreview(...args).then((r) => {
				if (r?.error) throw new Error(apError(r.error));
				this.reviewDeploy(d, r, args, reload);
			}).catch((e) => this.apNotice(e.message || String(e)));
		};
		return [
			!ap.manage && this.apRoute ? E('p', {}, [ _('Allow device management for this AP in '), E('a', { href: L.url('admin/settings/accesspoints') }, [ _('Settings › Access Points') ]),
				_(' to provision Wi-Fi and keep backups.') ]) : '',
			cui.section(_('Wi-Fi definitions'), [
				apTable([ _('Name'), _('SSID'), _('Security'), _('Bands'), _('Network'), _('Options'), '' ], defRows, _('No Wi-Fi definitions yet.')),
				apActionRow([ E('button', { type: 'button', class: 'btn', click: () => this.definitionDialog(null, reload) }, [ _('Add definition') ]) ])
			], { id: 'device.ap.defs' }),
			cui.section(_('Deploy Wi-Fi'), [
				E('div', { class: 'u-flabel' }, [ _('Definitions') ]), E('div', { class: 'u-ap-checks' }, checks(defs.map((x) => ({ value: x.id })), selectedDefs, (x) => {
					const def = defs.find((y) => y.id === x.value);
					return def ? def.name : x.value;
				})),
				E('div', { class: 'u-flabel' }, [ _('Groups') ]), groups.length ? E('div', { class: 'u-ap-checks' }, checks(groups.map((x) => ({ value: x.id })), selectedGroups, (x) => {
					const g = groups.find((y) => y.id === x.value);
					return g ? `${g.name} (${g.members.length})` : x.value;
				})) : E('p', { class: 'u-muted' }, [ _('No groups yet.') ]),
				E('div', { class: 'u-flabel' }, [ _('Access points') ]), E('div', { class: 'u-ap-checks' }, checks(aps.map((x) => ({ value: x.mac })), selectedAps, (x) => {
					const a = aps.find((y) => y.mac === x.value);
					return a ? `${a.name}${a.online ? '' : ' · ' + _('Offline')}${a.manage ? '' : ' · ' + _('management off')}` : x.value;
				})),
				apActionRow([ E('button', { type: 'button', class: 'btn cbi-button-action', click: deploy }, [ _('Preview deployment') ]) ]),
				E('p', { class: 'u-muted' }, [ _('Only selected definitions are updated; other interfaces and radio settings stay as they are. The AP backs up its wireless configuration first. Passwords stay on this router and are sent over SSH.') ])
			], { id: 'device.ap.deploy' }),
			cui.section(_('Groups'), [
				apTable([ _('Name'), _('Access points'), '' ], groupRows, _('No groups yet.')),
				apActionRow([ E('button', { type: 'button', class: 'btn', click: () => this.groupDialog(null, reload) }, [ _('Add group') ]) ])
			], { id: 'device.ap.groups' })
		];
	},

	apNotice(message) {
		ui.showModal(_('Could not continue'), [
			E('p', { role: 'alert', class: 'u-bad' }, [ message ]),
			E('div', { class: 'right' }, [ E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Close') ]) ])
		]);
	},

	definitionDialog(def, reload) {
		const name = E('input', { type: 'text', value: def?.name || '', maxlength: 64 });
		const ssid = E('input', { type: 'text', value: def?.ssid || '', maxlength: 32 });
		const enc = E('select', {}, [ [ 'psk2', 'WPA2' ], [ 'sae', 'WPA3' ], [ 'sae-mixed', 'WPA2/WPA3' ], [ 'psk-mixed', 'WPA/WPA2' ], [ 'owe', _('Enhanced Open') ], [ 'none', _('Open') ] ].map(([ v, t ]) =>
			E('option', { value: v, selected: (def?.encryption || 'psk2') === v ? '' : null }, [ t ])));
		const key = E('input', { type: 'password', value: '', placeholder: def?.has_key ? _('Leave blank to keep current password') : '', autocomplete: 'new-password' });
		const network = E('input', { type: 'text', value: def?.network || 'lan', maxlength: 15 });
		const bands = [ '2g', '5g', '6g' ].map((b) => E('label', { class: 'u-check' }, [
			E('input', { type: 'checkbox', checked: (def?.bands || [ '2g', '5g' ]).includes(b) ? '' : null }), E('span', {}, [ apBand(b) ])
		]));
		const origK = !!def?.ieee80211k;
		const origV = !!def?.bss_transition;
		const origKv = origK || origV;
		let kvTouched = false;
		const isolate = E('input', { type: 'checkbox', checked: def?.isolate ? '' : null });
		const kv = E('input', { type: 'checkbox', checked: origKv ? '' : null, change: () => { kvTouched = true; } });
		const error = E('p', { role: 'alert', class: 'u-bad', style: 'display:none' });
		const cancel = E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]);
		const save = E('button', { type: 'button', class: 'btn cbi-button-action', click: async () => {
			cancel.disabled = save.disabled = true; error.style.display = 'none';
			try {
				const chosen = [ '2g', '5g', '6g' ].filter((b, i) => bands[i].querySelector('input').checked);
				const kvChanged = kvTouched || kv.checked !== origKv;
				const nextK = kvChanged ? kv.checked : origK;
				const nextV = kvChanged ? kv.checked : origV;
				const r = await apModule.wifiSave(def?.id || '', name.value.trim(), ssid.value, enc.value, key.value, network.value.trim(), chosen,
					isolate.checked, nextK, nextV);
				if (r?.error) throw new Error(apError(r.error));
				ui.hideModal(); reload();
			} catch (e) {
				error.textContent = e.message || String(e); error.style.display = 'block';
				cancel.disabled = save.disabled = false;
			}
		} }, [ _('Save definition') ]);
		const field = (label, input) => E('label', { class: 'u-ap-field' }, [ label, input ]);
		ui.showModal(def ? _('Edit Wi-Fi definition') : _('Add Wi-Fi definition'), [
			E('div', { class: 'u-ap-body' }, [
				field(_('Name'), name), field(_('SSID'), ssid), field(_('Security'), enc), field(_('Password'), key),
				field(_('Network'), network), E('div', { class: 'u-ap-checks' }, bands),
				E('label', { class: 'u-check' }, [ isolate, E('span', {}, [ _('Client Device Isolation'), ' — ', _('Blocks direct traffic between clients on the same band of this AP. Other bands may still be reachable.') ]) ]),
				E('label', { class: 'u-check' }, [ kv, E('span', {}, [ _('Handoff Suggestions (802.11k/v)'), ' — ', _('Tell devices about better access points and bands') ]) ])
			]), error, E('div', { class: 'button-row' }, [ cancel, save ])
		]);
	},

	removeDefinition(def, reload) {
		ui.showModal(_('Remove %s?').format(def.name), [
			E('p', {}, [ _('Removes this definition from the controller. Access points keep their current Wi-Fi; use Roll back on an AP to restore an earlier configuration.') ]),
			E('div', { class: 'button-row' }, [
				E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]),
				E('button', { type: 'button', class: 'btn cbi-button-negative', click: async () => {
					const r = await apModule.wifiRemove(def.id).catch((e) => ({ error: e.message }));
					if (r?.error) return this.apNotice(apError(r.error));
					ui.hideModal(); reload();
				} }, [ _('Remove definition') ])
			])
		]);
	},

	groupDialog(group, reload) {
		const name = E('input', { type: 'text', value: group?.name || '', maxlength: 64 });
		const aps = (this.snap.aps || []).filter((a) => a.source === 'native' && !a.pending);
		const norm = (m) => String(m || '').toLowerCase().replace(/[^0-9a-f]/g, '');
		const missing = (group?.members || []).filter((m) => !aps.some((a) => norm(a.id) === norm(m) || norm(a.mac) === norm(m)));
		const boxes = aps.map((a) => E('label', { class: 'u-check' }, [
			E('input', { type: 'checkbox', checked: (group?.members || []).includes(a.id) ? '' : null }), E('span', {}, [ a.name || a.mac ])
		]));
		/* Missing members stay checked (kept) unless the user explicitly unchecks them. */
		const missingBoxes = missing.map((m) => E('label', { class: 'u-check' }, [
			E('input', { type: 'checkbox', checked: '' }), E('span', {}, [ `${m} · ${_('not in current inventory')}` ])
		]));
		const error = E('p', { role: 'alert', class: 'u-bad', style: 'display:none' });
		const cancel = E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]);
		const save = E('button', { type: 'button', class: 'btn cbi-button-action', click: async () => {
			cancel.disabled = save.disabled = true; error.style.display = 'none';
			try {
				if (!this.snap.inventory) throw new Error(_('Access point inventory is unavailable. Refresh and try again.'));
				const keptMissing = missing.filter((m, i) => missingBoxes[i].querySelector('input').checked);
				if (keptMissing.length) throw new Error(_('Some access points in this group are missing from the current inventory. Refresh and try again.'));
				const members = aps.filter((a, i) => boxes[i].querySelector('input').checked).map((a) => a.mac);
				const r = await apModule.groupSave(group?.id || '', name.value.trim(), members);
				if (r?.error) throw new Error(apError(r.error));
				ui.hideModal(); reload();
			} catch (e) {
				error.textContent = e.message || String(e); error.style.display = 'block';
				cancel.disabled = save.disabled = false;
			}
		} }, [ _('Save group') ]);
		ui.showModal(group ? _('Edit group') : _('Add group'), [
			E('div', { class: 'u-ap-body' }, [
				E('label', { class: 'u-ap-field' }, [ _('Name'), name ]),
				E('div', { class: 'u-flabel' }, [ _('Access points') ]),
				E('div', { class: 'u-ap-checks' }, boxes.length ? boxes : [ E('span', { class: 'u-muted' }, [ _('No paired access points.') ]) ]),
				missing.length ? E('div', { class: 'u-flabel' }, [ _('Not in current inventory') ]) : '',
				missing.length ? E('div', { class: 'u-ap-checks' }, missingBoxes) : '',
				missing.length ? E('p', { class: 'u-muted' }, [ _('Uncheck an access point to remove it from this group.') ]) : ''
			]), error, E('div', { class: 'button-row' }, [ cancel, save ])
		]);
	},

	removeGroup(group, reload) {
		ui.showModal(_('Remove %s?').format(group.name), [
			E('p', {}, [ _('Removes this group. Access points and their Wi-Fi settings are not changed.') ]),
			E('div', { class: 'button-row' }, [
				E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]),
				E('button', { type: 'button', class: 'btn cbi-button-negative', click: async () => {
					const r = await apModule.groupRemove(group.id).catch((e) => ({ error: e.message }));
					if (r?.error) return this.apNotice(apError(r.error));
					ui.hideModal(); reload();
				} }, [ _('Remove group') ])
			])
		]);
	},

	async upgradeHelperCommand(ap) {
		if (!ap || !apModule?.prepare) return;
		const updates = !!ap.upgrade && ap.upgrade !== 'readonly';
		const ai = !!ap.chanai;
		try {
			await set?.useStyles?.();
			const r = await apModule.prepare(ap.mac, ap.name, ap.address, ap.port || 22, updates, ai, true);
			if (!r?.command || r.error) throw new Error(apError(r?.error) || _('No response from the controller.'));
			const area = E('textarea', { readonly: '', rows: 6, spellcheck: 'false', 'aria-label': _('Command') });
			area.value = r.command;
			const details = E('details', {}, [ E('summary', {}, [ _('Show command') ]), area ]);
			const copy = E('button', { type: 'button', class: 'btn', click: async () => {
				try { await navigator.clipboard.writeText(area.value); }
				catch {
					details.open = true; area.focus(); area.select();
					if (!document.execCommand?.('copy')) { copy.textContent = _('Copy selected text'); return; }
				}
				copy.textContent = _('Copied');
			} }, [ _('Copy command') ]);
			ui.showModal(_('Update device management'), [
				E('div', { class: 'u-ap-body' }, [
					E('div', { class: 'u-ap-target' }, [ E('strong', {}, [ ap.name || ap.address || ap.mac ]), ap.address || ap.mac ]),
					E('div', {}, [ _('Connect as root over SSH to '), ap.address || ap.mac, _('. Paste only the copied command into the terminal.'),
						E('div', { class: 'u-ap-command' }, [ copy, details ]) ])
				]),
				E('div', { class: 'button-row' }, [ E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Close') ]) ])
			], 'u-ap-modal');
		} catch (e) {
			this.apNotice(e.message || String(e));
		}
	},

	reviewDeploy(d, preview, args, reload) {
		const plan = preview.plan || { targets: [], definitions: [] };
		const targets = plan.targets || [];
		const eligible = targets.filter((t) => t.eligible);
		const targetUsesV2 = (t) => (t.sections || []).some((s) => s.isolate || s.ieee80211k || s.bss_transition);
		const findTargetAp = (t) => (this.snap?.aps || []).find((a) =>
			(t.id && a.id === t.id) || (t.mac && String(a.mac || '').toUpperCase() === String(t.mac).toUpperCase()));
		const upgradeAction = (t) => {
			const targetAp = findTargetAp(t);
			return this.manageAPs && apModule?.prepare && targetAp
				? [ ' ', E('button', { type: 'button', class: 'u-link', click: () => this.upgradeHelperCommand(targetAp) }, [ _('Get command') ]) ]
				: [];
		};
		const reason = (t) => t.eligible ? '' : t.reason === 'helper_upgrade'
			? [ ' · ' + _('Update device management on this AP for 802.11k/v and client isolation.'), ...upgradeAction(t) ]
			: ' · ' + apError(t.reason);
		const lines = targets.map((t) => E('li', {}, [
			`${t.name}${t.address ? ' (' + t.address + ')' : ''}`,
			...(t.eligible
				? [ ' · ' + _('%d SSIDs').format((t.sections || []).length) +
				  ((t.changes?.added?.length || 0) + (t.changes?.changed?.length || 0)
					? ' · ' + _('added %d, changed %d').format(t.changes.added.length, t.changes.changed.length)
					: '') + ' · ' + _('backup first') ]
				: (Array.isArray(reason(t)) ? reason(t) : [ reason(t) ]))
		]));
		const error = E('p', { role: 'alert', class: 'u-bad', style: 'display:none' });
		const results = E('div', {});
		const cancel = E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]);
		const deploy = E('button', { type: 'button', class: 'btn cbi-button-action', disabled: eligible.length ? null : '', click: async () => {
			cancel.disabled = deploy.disabled = true; error.style.display = 'none';
			try {
				deploy.remove();
				const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
				for (const target of eligible) {
					const r = await apModule.deployApply(args[0], [], [target.mac || target.id], true)
						.catch(() => ({ error: 'apply' }));
					const x = r.results?.[0] || { name: target.name, error: r.error || 'apply' };
					const backupNote = x.backup ? ' · ' + _('backup saved') : '';
					const needsRefresh = !x.ok && (x.error === 'helper_upgrade' || (x.error === 'apply' && (x.helper_refresh || targetUsesV2(target))));
					const text = x.ok
						? x.name + ': ' + (x.pending_confirm ? _('Applied · confirming…') : x.confirmed ? _('Applied and confirmed') : _('Applied')) + backupNote
						: x.error === 'apply' && needsRefresh
							? x.name + ': ' + apError(x.error) + ' ' + _('Earlier device management installs must be updated on this AP before deploying 802.11k/v or client isolation.')
							: x.name + ': ' + apError(x.error);
					const row = E('p', { class: x.ok ? '' : 'u-bad' }, [
						text,
						...(needsRefresh ? upgradeAction(target) : [])
					]);
					results.appendChild(row);
					if (x.ok && x.pending_confirm) {
						cancel.textContent = _('Confirming…');
						const settleMs = this.deployConfirmSettleMs != null
							? this.deployConfirmSettleMs
							: (x.settle != null ? Math.max(0, Number(x.settle) * 1000) : 6000);
						const retryMs = this.deployConfirmRetryMs ?? 4000;
						const windowMs = this.deployConfirmWindowMs ?? 55000;
						const deadline = Date.now() + Math.max(settleMs, windowMs);
						if (settleMs > 0) await wait(settleMs);
						let confirmed = false;
						let lastErr = 'keep';
						while (!confirmed) {
							if (!apModule?.deployConfirm) { lastErr = 'keep'; break; }
							try {
								const c = await apModule.deployConfirm(x.mac, x.deployment);
								if (c?.ok && c.confirmed) { confirmed = true; break; }
								if (c?.error && c.error !== 'keep') { lastErr = c.error; break; }
								lastErr = c?.error || 'keep';
							} catch {
								lastErr = 'keep';
							}
							const remaining = deadline - Date.now();
							if (remaining <= 0) break;
							await wait(Math.min(retryMs, remaining));
						}
						if (confirmed) {
							row.className = '';
							row.textContent = x.name + ': ' + _('Applied and confirmed') + (x.backup ? ' · ' + _('backup saved') : '');
						} else {
							row.className = 'u-bad';
							row.textContent = x.name + ': ' + apError(lastErr);
						}
					}
				}
				cancel.textContent = _('Close');
				cancel.disabled = false;
				reload();
			} catch (e) {
				error.textContent = e.message || String(e); error.style.display = 'block';
				cancel.disabled = deploy.disabled = false;
			}
		} }, [ eligible.length ? _('Deploy to %d access points').format(eligible.length) : _('Deploy') ]);
		ui.showModal(_('Review Wi-Fi deployment'), [
			E('p', {}, [ _('%d definitions · %d targets · %d ready').format((plan.definitions || []).length, targets.length, eligible.length) ]),
			E('p', {}, [ _('Each AP saves its current wireless configuration first. Only the selected interfaces are updated; other SSIDs stay as they are. Passwords are not shown.') ]),
			E('ul', {}, lines), results, error,
			E('div', { class: 'button-row' }, [ cancel, deploy ])
		]);
	},

	apLogs(d) {
		const ap = d.ap;
		const box = E('div', {});
		const load = () => {
			dom.content(box, [ cui.section(_('System log'), [ E('span', { class: 'u-muted' }, [ _('Loading…') ]) ]) ]);
			apModule.log(ap.mac).then((r) => {
				if (r?.error) throw new Error(apError(r.error));
				dom.content(box, [ cui.section(_('System log'), [
					E('pre', { class: 'u-ap-log' }, [ r.log || _('No log lines.') ]),
					apActionRow([ E('button', { type: 'button', class: 'btn', click: load }, [ _('Refresh') ]) ])
				]) ]);
			}).catch((e) => dom.content(box, [ cui.section(_('System log'), [
				E('p', { role: 'alert', class: 'u-bad' }, [ e.message || String(e) ]),
				apActionRow([ E('button', { type: 'button', class: 'btn', click: load }, [ _('Refresh') ]) ])
			]) ]));
		};
		load();
		return box;
	},

	apBackups(d) {
		const ap = d.ap;
		const box = E('div', {});
		const load = () => {
			apModule.backups(ap.mac).then((r) => {
				if (r?.error) throw new Error(apError(r.error));
				const rows = (r.backups || []).map((b) => [
					apTime(b.ts), data.fmtBytes(b.size),
					E('button', { type: 'button', class: 'u-link', click: () => this.rollbackAP(d, b, load) }, [ _('Restore') ])
				]);
				dom.content(box, [
					cui.section(_('Wireless configuration backups'), [
						apTable([ _('Saved'), _('Size'), '' ], rows, _('No backups yet.')),
						apActionRow([ E('button', { type: 'button', class: 'btn', click: () => this.backupAP(d) }, [ _('Back up now') ]) ]),
						E('p', { class: 'u-muted' }, [ _('Restoring writes the saved wireless configuration to the AP and reloads Wi-Fi. Clients may disconnect.') ])
					])
				]);
			}).catch((e) => dom.content(box, [ cui.section(_('Wireless configuration backups'), [
				E('p', { role: 'alert', class: 'u-bad' }, [ e.message || String(e) ]),
				apActionRow([ E('button', { type: 'button', class: 'btn', click: load }, [ _('Refresh') ]) ])
			]) ]));
		};
		load();
		return box;
	},

	rollbackAP(d, backup, reload) {
		const ap = d.ap;
		const error = E('p', { role: 'alert', class: 'u-bad', style: 'display:none' });
		const cancel = E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]);
		const submit = E('button', { type: 'button', class: 'btn cbi-button-negative', click: async () => {
			cancel.disabled = submit.disabled = true; error.style.display = 'none';
			try {
				const r = await apModule.rollback(ap.mac, backup.ts, true);
				if (r?.error) throw new Error(apError(r.error));
				ui.hideModal(); reload?.();
			} catch (e) {
				error.textContent = e.message || String(e); error.style.display = 'block';
				cancel.disabled = submit.disabled = false;
			}
		} }, [ _('Restore backup') ]);
		ui.showModal(_('Restore %s?').format(d.name), [
			E('p', {}, [ _('Restore the wireless backup from %s? Wi-Fi clients may disconnect.').format(apTime(backup.ts)) ]),
			error, E('div', { class: 'button-row' }, [ cancel, submit ])
		]);
	},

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

		if (!host || !ifs.length || !historyModule)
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
		if (this.devicesWritable === false)
			return E('div', {}, [ cui.section(null, [ E('p', { 'class': 'u-muted', 'data-readonly-note': '1' }, [ _('Read-only session. Changing device settings requires write access.') ]) ]) ]);

		const box = E('div', {}, [ cui.section(null, [ E('span', { 'class': 'u-muted' }, [ _('Loading…') ]) ]) ]);
		const loadRadio = !!radioModule && this.wifiRoute && this.wifiWritable !== false;
		const ai = loadRadio && this.chanaiRoute && chanaiModule?.status
			? Promise.resolve().then(() => chanaiModule.status()).catch(() => null)
			: null;
		const loadCfg = (c) => Promise.resolve().then(() => uci.load(c)).then(() => c, () => null);

		Promise.all([
			set.useStyles(),
			Promise.all([ loadCfg('system'), loadCfg('network') ]),
			loadRadio ? Promise.resolve().then(() => data.loadOpt([ 'wireless' ])).catch(() => []) : Promise.resolve([]),
			loadRadio ? Promise.resolve().then(() => set.radios()).catch(() => ({})) : null,
			ai
		]).then(([ , coreCfgs, wifiCfgs, rinfo, ai ]) => {
			if (coreCfgs[0] !== 'system' || coreCfgs[1] !== 'network')
				return dom.content(box, cui.section(null, [ E('p', { 'class': 'u-muted' }, [ _('Device settings are not available for this session.') ]) ]));
			if (!loadRadio || !Array.isArray(wifiCfgs) || wifiCfgs.indexOf('wireless') < 0)
				return dom.content(box, this.settingsForm(null));
			const devs = radioModule.devices(rinfo);

			return radioModule.load(devs).then((lists) => dom.content(box, this.settingsForm({ rinfo, ai, devs, lists })));
		}).catch(() => dom.content(box, cui.section(null, [ E('p', { 'class': 'u-muted' }, [ _('Device settings are not available for this session.') ]) ])));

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
			rad.devs.forEach((d) => radSaves.push(radioModule.rows(f, d, { rinfo: rad.rinfo, ai: rad.ai, lists: rad.lists[d['.name']] })));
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
			section: [ [ 'system', sys['.name'] ], ...(rad?.devs || []).map((d) => [ 'wireless', d['.name'] ]),
				...(devsec ? [ [ 'network', devsec['.name'] ] ] : []) ],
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
