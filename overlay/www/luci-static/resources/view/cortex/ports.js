'use strict';
'require view';
'require ui';
'require dom';
'require rpc';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.chart as chart';
'require cortex.vlanui as vui';
// Modified by EasyWRT on 2026-12-25; based on luci-cortex by dtechterminal.

let apModule = null;
let hwModule = null;

const callLldp = typeof rpc != 'undefined' && typeof rpc.declare == 'function'
	? rpc.declare({ object: 'cortex.hw', method: 'lldp', expect: { '': {} } })
	: () => Promise.resolve({ available: false, neighbors: {} });

const LLDP_TTL = 20000;
const lldpCache = { at: -Infinity, value: { available: false, neighbors: {} }, pending: null };

function loadLldp() {
	const age = Date.now() - lldpCache.at;
	if (age >= 0 && age < LLDP_TTL)
		return Promise.resolve(lldpCache.value);
	if (lldpCache.pending)
		return lldpCache.pending;
	lldpCache.pending = L.resolveDefault(Promise.resolve().then(() => callLldp()), { available: false, neighbors: {} })
		.catch(() => ({ available: false, neighbors: {} }))
		.then(normalizeLldp)
		.then((value) => {
			lldpCache.at = Date.now();
			lldpCache.value = value;
			lldpCache.pending = null;
			return value;
		});
	return lldpCache.pending;
}

function normalizeLldp(res) {
	const available = !!(res && typeof res == 'object' && res.available === true);
	const raw = available && res.neighbors && typeof res.neighbors == 'object' && !Array.isArray(res.neighbors) ? res.neighbors : {};
	const neighbors = {};
	for (const [ dev, list ] of Object.entries(raw)) {
		if (!Array.isArray(list) || !list.length)
			continue;
		const items = list.filter((n) => n && typeof n == 'object');
		if (items.length)
			neighbors[dev] = items;
	}
	return { available, neighbors };
}

function lldpName(n) {
	return n?.sysname || n?.chassis_id || '';
}

function lldpRemotePort(n) {
	if (!n)
		return '';
	if (n.port_id && n.port_desc && n.port_desc !== n.port_id)
		return `${n.port_id} · ${n.port_desc}`;
	return n.port_id || n.port_desc || '';
}

function lldpValue(p) {
	if (p.remote || !Array.isArray(p.lldp) || !p.lldp.length)
		return null;
	const first = p.lldp[0];
	return [ lldpName(first), lldpRemotePort(first) ].filter(Boolean).join(' ') || null;
}

function lldpSearchText(p) {
	if (p.remote || !Array.isArray(p.lldp) || !p.lldp.length)
		return '';
	return p.lldp.map((n) => [
		n.sysname, n.chassis_id, n.port_id, n.port_desc,
		...(Array.isArray(n.mgmt_ips) ? n.mgmt_ips : [])
	].filter(Boolean).join(' ')).join(' ');
}

function lldpCell(p) {
	if (p.remote || !Array.isArray(p.lldp) || !p.lldp.length)
		return null;
	const first = p.lldp[0];
	const name = lldpName(first);
	const port = lldpRemotePort(first);
	if (!name && !port)
		return null;
	const extra = p.lldp.length > 1 ? ` +${p.lldp.length - 1}` : '';
	const primary = (name || port) + extra;
	const sub = name && port ? port : '';
	const tip = [ primary, sub ].filter(Boolean).join(' · ');
	return E('span', { 'class': 'u-cl-two', 'title': tip }, [
		E('span', {}, [ primary ]),
		sub ? E('span', { 'class': 'u-cl-sub' }, [ sub ]) : ''
	]);
}

function lldpSections(p) {
	if (p.remote || !Array.isArray(p.lldp) || !p.lldp.length)
		return [];
	return p.lldp.map((n, i) => {
		const ips = Array.isArray(n.mgmt_ips) ? n.mgmt_ips.filter(Boolean).join(', ') : '';
		const caps = Array.isArray(n.capabilities) ? n.capabilities.filter(Boolean).join(', ') : '';
		const entries = [
			[ _('System Name'), n.sysname || null ],
			[ _('Remote Port'), lldpRemotePort(n) || null ],
			[ _('Management IP'), ips || null ],
			[ _('Chassis ID'), n.chassis_id || null ],
			[ _('Capabilities'), caps || null ],
			[ _('Description'), n.sysdescr || null ]
		].filter((r) => r[1] != null && r[1] !== '');
		if (!entries.length)
			return null;
		const title = p.lldp.length > 1 ? _('LLDP Neighbor %d').format(i + 1) : _('LLDP Neighbor');
		return cui.section(title, cui.kv(entries));
	}).filter(Boolean);
}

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
 * Cortex Hardware: the local router and its access points. The overview
 * shows Ethernet sockets, hardware readings, Wi-Fi radios, connections
 * and USB storage; All ports keeps the port table, filters, charts and
 * VLAN settings, and a row opens the port details panel. Remote AP ports
 * stay read only. Licensed to the public under the Apache License 2.0.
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

async function snapshot(refresh, withHardware = true, prev = null) {
	const jobs = [
		data.load(refresh, { bandwidth: false }),
		apModule?.snapshot ? Promise.resolve().then(() => apModule.snapshot(refresh)).catch(() => ({ aps: [] })) : { aps: [] }
	];
	if (withHardware && hwModule?.loadLocal) jobs.push(Promise.resolve().then(() => hwModule.loadLocal()).catch(() => null));
	else jobs.push(prev?.hardware ?? null);
	if (withHardware && hwModule?.loadStorage) jobs.push(Promise.resolve().then(() => hwModule.loadStorage()).catch(() => null));
	else jobs.push(prev?.storage ?? null);
	jobs.push(withHardware && hwModule?.loadProcesses ? hwModule.loadProcesses() : null);
	jobs.push(withHardware
		? loadLldp()
		: (prev?.lldp ?? { available: false, neighbors: {} }));
	const [ snap, inventory, hardware, storage, processes, lldp ] = await Promise.all(jobs);
	return { ...snap, aps: inventory?.aps || [], hardware, storage, processes, lldp };
}

return view.extend({
	async load() {
		apModule = await optionalModule('cortex.accesspoints', (m) => typeof m.snapshot == 'function');
		if (!apModule && (typeof L == 'undefined' || !L.require) && typeof accesspoints != 'undefined') apModule = accesspoints;
		if (apModule && !(await routeAllowed([ 'admin', 'settings', 'accesspoints' ]))) apModule = null;
		hwModule = await optionalModule('cortex.hardware', (m) => m && typeof m.render == 'function');
		if (hwModule && typeof hwModule.styles == 'function')
			await Promise.resolve().then(() => hwModule.styles()).catch(() => {});
		this.routes = {
			chanai: await routeAllowed([ 'admin', 'settings', 'wifi', 'chanai' ]),
			channels: await routeAllowed([ 'admin', 'status', 'channel_analysis' ]),
			topology: await routeAllowed([ 'admin', 'topology' ]),
			storage: await routeAllowed([ 'admin', 'settings', 'storage' ])
		};
		return Promise.all([ data.useStyles(), snapshot(false, true) ]).then((r) => r[1]);
	},

	render(snap) {
		const rawHash = location.hash.slice(1);
		const hash = new URLSearchParams(rawHash);
		this.mode = rawHash === 'ports' || hash.has('ports') || !hwModule ? 'ports' : 'overview';
		this.scope = apModule ? hash.get('ap') : null;
		this.prev = {};
		this.rates = {};
		this.query = '';
		this.filters = {};
		this.selection = new Set();
		this.samples = new Map();
		this.perf = { cpu: [], mem: [] };
		this.selectedPort = hash.get('port') || null;
		this.updated = Date.now();
		this.selectionStatus = E('span', { 'class': 'u-tbl-note', 'role': 'status' });
		this.take(snap);

		/* Add Name and Neighbor once for older saved column lists. */
		let saved = cui.store('cortex.cols.ports');
		if (Array.isArray(saved) && !cui.store('cortex.cols.ports.v2') && !saved.includes('name')) {
			saved = saved.concat('name');
			cui.store('cortex.cols.ports', saved);
		}
		cui.store('cortex.cols.ports.v2', 1);
		if (Array.isArray(saved) && !cui.store('cortex.cols.ports.v3') && !saved.includes('lldp')) {
			saved = saved.concat('lldp');
			cui.store('cortex.cols.ports', saved);
		}
		cui.store('cortex.cols.ports.v3', 1);

		/* For a switch port, what the port transmits goes to the client. */
		this.lldpCol = { key: 'lldp', w: 180, title: _('Neighbor'), value: (p) => lldpValue(p), render: (p) => lldpCell(p) };
		this.baseCols = [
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
			{ key: 'up', title: _('Upload'), phone: true, value: (p) => p.remote ? null : this.rates[p.device]?.[1], render: (p) => this.rate(p, 1, 'u-up', '↑') },
			{ key: 'tx', title: _('Total ↓'), hidden: true, value: (p) => p.stats.tx_bytes, render: (p) => p.stats.tx_bytes == null ? null : data.fmtBytes(p.stats.tx_bytes) },
			{ key: 'rx', title: _('Total ↑'), hidden: true, value: (p) => p.stats.rx_bytes, render: (p) => p.stats.rx_bytes == null ? null : data.fmtBytes(p.stats.rx_bytes) },
			{ key: 'err', title: _('Errors'), hidden: true, value: (p) => p.remote ? null : (p.stats.rx_errors || 0) + (p.stats.tx_errors || 0),
				render: (p) => { if (p.remote) return null; const n = (p.stats.rx_errors || 0) + (p.stats.tx_errors || 0); return E('span', { 'class': n ? 'u-bad' : '' }, [ String(n) ]); } },
			{ key: 'drops', title: _('Drops'), hidden: true, value: (p) => p.remote ? null : (p.stats.rx_dropped || 0) + (p.stats.tx_dropped || 0) }
		];
		const connIdx = this.baseCols.findIndex((c) => c.key === 'conn');
		this.allCols = [ ...this.baseCols.slice(0, connIdx + 1), this.lldpCol, ...this.baseCols.slice(connIdx + 1) ];
		this.table = new cui.Table(this.baseCols.slice(), { id: 'ports', rowKey: 'device', noun: _('Ports'),
			allCols: this.allCols, onclick: (p) => this.open(p.device),
			noData: [ _('No ports available'), _('The router did not report any network ports.') ] });

		this.panel = new cui.Panel({ onclose: () => {
			this.table.select(null);
			this.selectedPort = null;
			history.replaceState(null, '', this.fragment());
			this.applyMode?.();
			this.drawHardware?.();
		} });
		this.groupsBox = E('div');
		this.stats = !!cui.store('cortex.ports.stats');
		this.applyStats();

		this.notice = E('div');
		this.selector = E('select', { 'aria-label': _('Devices'), 'aria-hidden': 'true', 'tabindex': '-1', 'class': 'u-hw-sel', 'change': (ev) => {
			this.setScope(ev.target.value || null);
		} });
		this.scopeTabs = E('div', { 'class': 'u-hw-tabs', 'role': 'tablist', 'aria-label': _('Device') });
		this.updatedEl = E('span', { 'class': 'u-hw-updated' });
		this.timelineLink = E('a', { 'class': 'u-hw-link', 'href': '#' }, [ _('Port events') ]);
		this.header = E('div', { 'class': 'u-hw-head' }, [
			E('h1', { 'class': 'u-hw-title' }, [ _('Hardware') ]),
			E('div', { 'class': 'u-hw-head-r' }, [ this.updatedEl, this.timelineLink ])
		]);
		const search = cui.search(_('Search'), (q) => { this.query = q; this.draw(); });

		this.sideOverview = cui.links([ [ _('All ports'), () => this.showPorts() ] ]);
		this.sidePorts = E('div', {}, [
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
		const phonebar = cui.side([
			E('h3', { 'class': 'u-hw-side-h' }, [ _('Device') ]),
			this.scopeTabs,
			this.sideOverview,
			this.sidePorts
		]);

		this.hwBox = E('div', { 'class': 'u-hw-cards-host' });
		this.allPortsHead = E('div', { 'class': 'u-hw-all-h' });
		this.allPortsBox = E('div', { 'class': 'u-list u-hw-all' }, [
			this.allPortsHead, phonebar, this.table.node,
			E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot, this.selectionStatus ])
		]);
		const root = E('div', { 'class': 'u-hw' }, [ this.header, this.selector, this.notice, this.hwBox, this.allPortsBox ]);

		this.draw();
		if (this.mode === 'overview')
			this.updatedEl.textContent = _('Updated just now');

		const port = hash.get('port');
		if (port)
			this.open(port);

		/* no per-client rates here: skip nlbwmon, reuse the board and port caches */
		data.poll(() => snapshot(true, this.scope === null, this.snap).then((s) => {
			this.take(s);
			this.updated = Date.now();
			this.draw();
			if (this.panel.isOpen && this.table.selected && this.panel.active != 'settings')
				this.open(this.table.selected, true);
		}), 5);

		window.addEventListener('hashchange', () => this.onHashChange());
		return root;
	},

	onHashChange() {
		const raw = location.hash.slice(1);
		const params = new URLSearchParams(raw);
		const mode = raw === 'ports' || params.has('ports') || !hwModule ? 'ports' : 'overview';
		const scope = apModule ? params.get('ap') : null;
		const changed = mode !== this.mode || scope !== this.scope;
		if (changed) {
			this.mode = mode;
			this.scope = scope;
			this.selectedPort = null;
			this.filters = {};
			this.table.closePicker?.();
			this.table.select(null);
			if (this.panel.isOpen)
				this.panel.close();
			this.draw();
			if (this.scope === null)
				this.refreshHardware();
		}
		const port = params.get('port');
		if (port)
			this.open(port, false, params.get('tab'));
		else if (!changed && this.panel.isOpen)
			this.panel.close();
	},

	setScope(value) {
		const next = value || null;
		if (next === this.scope)
			return;
		this.panel.close();
		this.scope = next;
		this.selectedPort = null;
		this.filters = {};
		this.selection.clear();
		this.updateSelection();
		this.table.closePicker?.();
		this.table.select(null);
		history.replaceState(null, '', this.fragment());
		this.draw();
		if (this.scope === null)
			this.refreshHardware();
	},

	applyLldp(lldp) {
		if (!this.snap)
			return;
		this.snap.lldp = lldp;
		const lldpMap = lldp?.available ? (lldp.neighbors || {}) : {};
		if (Array.isArray(this.localPorts)) {
			this.localPorts.forEach((p) => {
				p.lldp = Array.isArray(lldpMap[p.device]) && lldpMap[p.device].length ? lldpMap[p.device] : null;
			});
		}
	},

	refreshHardware() {
		const jobs = [
			hwModule?.loadLocal ? Promise.resolve().then(() => hwModule.loadLocal()).catch(() => null) : null,
			hwModule?.loadStorage ? Promise.resolve().then(() => hwModule.loadStorage()).catch(() => null) : null,
			loadLldp()
		];
		Promise.all(jobs).then(([ hardware, storage, lldp ]) => {
			if (!this.snap)
				return;
			if (hwModule?.loadLocal)
				this.snap.hardware = hardware;
			if (hwModule?.loadStorage)
				this.snap.storage = storage;
			this.applyLldp(lldp);
			if (this.scope === null) {
				this.draw();
				if (this.panel.isOpen && this.table.selected && this.panel.active != 'settings')
					this.open(this.table.selected, true);
			}
		});
	},

	showPorts() {
		this.mode = 'ports';
		history.replaceState(null, '', this.scope !== null ? '#ports&ap=' + encodeURIComponent(this.scope) : '#ports');
		this.applyMode();
	},

	showOverview() {
		if (!hwModule)
			return;
		this.mode = 'overview';
		history.replaceState(null, '', this.fragment());
		this.applyMode();
	},

	applyMode() {
		const overview = this.mode !== 'ports';
		if (typeof document !== 'undefined' && document.body) {
			document.body.classList.toggle('u-hw-overview', overview);
			document.body.classList.toggle('u-hw-allports', !overview);
		}
		if (this.hwBox)
			this.hwBox.hidden = !overview;
		if (this.allPortsBox)
			this.allPortsBox.hidden = overview;
		if (this.sidePorts) {
			this.sidePorts.hidden = overview;
			this.sideOverview.hidden = !overview;
		}
		if (this.timelineLink) {
			const dev = this.scope === null && overview ? this.selectedPort : null;
			this.timelineLink.href = L.url('admin/timeline') + (dev ? '#port=' + encodeURIComponent(dev) : '#ports');
		}
	},

	drawHardware() {
		if (!this.hwBox)
			return;
		if (!hwModule || typeof hwModule.render != 'function') {
			dom.content(this.hwBox, '');
			return;
		}
		const selected = this.scope !== null
			? (this.snap.aps || []).find((ap) => !ap.pending && ap.id === this.scope)
			: null;
		const hw = this.scope === null
			? (this.snap.hardware || null)
			: (selected?.hardware || selected?.report?.hardware || null);
		if (!this.ports.some((p) => p.device === this.selectedPort))
			this.selectedPort = this.ports[0]?.device || null;

		const key = this.scope === null ? '' : String(this.scope);
		const samples = this.samples.get(key) || [];
		const temp = hw && hw.temperature != null && Number.isFinite(+hw.temperature) ? +hw.temperature : null;
		if (temp != null && (!samples.length || Date.now() - samples[samples.length - 1].t >= 1000 || samples[samples.length - 1].v !== temp)) {
			samples.push({ t: Date.now(), v: temp });
			const cutoff = Date.now() - 3600000;
			while (samples.length && (samples.length > 720 || samples[0].t < cutoff))
				samples.shift();
			this.samples.set(key, samples);
		}
		const main = this.scope === null;
		if (main)
			this.samplePerf(hw, this.snap.processes);

		const focusedSort = this.hwBox.contains(document.activeElement) && document.activeElement?.dataset?.sort;
		const nodes = hwModule.render({
			serviceSort: this.serviceSort,
			onServiceSort: (key) => { this.serviceSort = key; this.drawHardware(); },
			hardware: hw,
			ap: selected,
			remote: this.scope !== null,
			snap: this.snap,
			ports: this.ports,
			rates: this.rates,
			selected: this.selectedPort,
			samples,
			processes: main ? (this.snap.processes || null) : null,
			perf: main ? this.perf : null,
			storage: this.scope === null ? (this.snap.storage || null) : null,
			onSelect: (dev) => this.selectPort(dev),
			onOpenPort: (dev) => this.open(dev),
			onAllPorts: () => this.showPorts(),
			chanaiHref: this.routes?.chanai ? L.url('admin/settings/wifi/chanai') : null,
			channelsHref: this.routes?.channels ? L.url('admin/status/channel_analysis') : null,
			topologyHref: this.routes?.topology ? L.url('admin/topology') : null,
			storageHref: this.routes?.storage ? L.url('admin/settings/storage') : null
		});
		dom.content(this.hwBox, nodes);
		if (focusedSort) this.hwBox.querySelector(`[data-sort="${focusedSort}"]`)?.focus({ preventScroll: true });
		if (this.updatedEl) {
			const s = Math.max(0, Math.round((Date.now() - this.updated) / 1000));
			this.updatedEl.textContent = s < 60 ? _('Updated %d s ago').format(s) : _('Updated %s').format(data.ago(this.updated / 1000, ''));
		}
	},

	/* processor and memory use for the main router, one point per poll, last 10 minutes */
	samplePerf(hw, proc) {
		const num = (v) => v != null && v !== '' && Number.isFinite(+v) ? +v : null;
		const cpu = num(proc?.cpu) ?? num(hw?.cpu);
		const used = num(proc?.memoryUsed) ?? num(hw?.memoryUsed);
		const total = num(proc?.memoryTotal) ?? num(hw?.memoryTotal);
		const now = Date.now();
		const add = (list, v) => {
			if (v == null || (list.length && now - list[list.length - 1].t < 4000))
				return;
			list.push({ t: now, v });
			while (list.length > 120 || list[0].t < now - 600000)
				list.shift();
		};
		add(this.perf.cpu, cpu);
		add(this.perf.mem, used != null && total > 0 ? used / total * 100 : null);
	},

	selectPort(dev) {
		this.selectedPort = dev;
		this.drawHardware();
		this.applyMode();
	},

	updateAllPortsHead() {
		if (!this.allPortsHead)
			return;
		const connected = this.ports.filter((p) => p.up).length;
		dom.content(this.allPortsHead, [
			hwModule ? E('button', { 'type': 'button', 'class': 'u-hw-link', 'click': () => this.showOverview() }, [ _('Hardware overview') ]) : '',
			E('h2', {}, [ _('All ports') ]),
			E('span', { 'class': 'u-hw-all-count' }, [ _('%d of %d connected').format(connected, this.ports.length) ])
		]);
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
		const lldpMap = snap.lldp?.available ? (snap.lldp.neighbors || {}) : {};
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
				lldp: Array.isArray(lldpMap[p.device]) && lldpMap[p.device].length ? lldpMap[p.device] : null,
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
		this.baseCols.forEach((c) => {
			if ([ 'down', 'up', 'tx', 'rx', 'err', 'drops' ].indexOf(c.key) >= 0)
				c.hidden = !this.stats || (c.key != 'down' && c.key != 'up');
		});
	},

	fragment() {
		const parts = [];
		if (this.mode === 'ports')
			parts.push('ports');
		if (this.scope !== null)
			parts.push('ap=' + encodeURIComponent(this.scope));
		return parts.length ? '#' + parts.join('&') : location.pathname;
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

		if (this.scopeTabs) {
			const tabs = [
				E('button', { 'type': 'button', 'class': `u-hw-tab${!remote ? ' active' : ''}`, 'aria-pressed': String(!remote),
					'title': this.snap.board?.hostname || _('Main'), 'click': () => this.setScope(null) }, [ _('Main') ])
			];
			aps.forEach((ap) => tabs.push(E('button', {
				'type': 'button', 'class': `u-hw-tab${this.scope === ap.id ? ' active' : ''}`,
				'aria-pressed': String(this.scope === ap.id),
				'click': () => this.setScope(ap.id)
			}, [ ap.name || ap.address || ap.id ])));
			if (remote && !selected)
				tabs.push(E('button', { 'type': 'button', 'class': 'u-hw-tab active', 'aria-pressed': 'true' }, [ _('Unavailable AP') ]));
			dom.content(this.scopeTabs, tabs);
		}

		this.ports = !remote ? this.localPorts : !selected ? [] : reported(selected).map((p, i) => ({
			...p, remote: true, lldp: null, idx: i + 1, label: p.label || p.device, stats: p,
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
		const showLldp = this.scope === null && !!this.snap?.lldp?.available && this.localPorts.some((p) => p.lldp?.length);
		const cols = showLldp ? this.allCols : this.baseCols;
		if (this.table.cols.length !== cols.length) this.table.closePicker?.();
		this.table.cols = cols.slice();
		const q = this.query;
		const searched = this.ports.filter((p) => !q || [ p.label, p.device, p.conn, lldpSearchText(p) ].some((v) => v && String(v).toLowerCase().indexOf(q) >= 0));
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
		this.updateAllPortsHead();
		this.drawHardware();
		this.applyMode();
	},

	open(dev, refresh, requestedTab) {
		const p = this.ports.filter((x) => x.device == dev)[0];

		if (!p)
			return this.panel.close();

		this.selectedPort = dev;
		this.table.select(dev);
		if (this.scope !== null) {
			if (!refresh)
				history.replaceState(null, '', this.fragment() + '&port=' + encodeURIComponent(dev));
			this.panel.open(p.label, [
				{ id: 'overview', label: _('Overview'), render: () => cui.section(_('AP port · Read only'), cui.kv([
					[ _('Interface'), p.device ], [ _('MAC Address'), p.mac ],
					[ _('Status'), p.up ? _('Up') : _('Down') ], [ _('Speed'), speedName(p) ],
					[ _('Duplex'), p.up ? p.duplex : null ],
					[ _('Received'), p.rx_bytes == null ? null : data.fmtBytes(p.rx_bytes) ],
					[ _('Sent'), p.tx_bytes == null ? null : data.fmtBytes(p.tx_bytes) ]
				])) }
			], 'overview');
			if (this.hwBox) this.drawHardware();
			this.applyMode();
			return;
		}

		/* PT05: a row opens Settings (the Port Manager), as in 10.6;
		   #port=lan1&tab=overview opens the statistics instead */
		const tab = (requestedTab ?? new URLSearchParams(location.hash.slice(1)).get('tab')) === 'overview' ? 'overview' : 'settings';

		if (!refresh) {
			const target = this.mode === 'ports'
				? (this.fragment() + '&port=' + encodeURIComponent(dev))
				: '#port=' + encodeURIComponent(dev);
			history.replaceState(null, '', target);
		}

		/* 10.6: Settings (gear) and the port's statistics (chart) */
		this.panel.open(p.label, [
			{ id: 'settings', icon: 'settings', label: _('Settings'), render: () => this.settings(p) },
			{ id: 'overview', icon: 'chart-column', label: _('Overview'), render: () => this.overview(p) }
		], refresh ? this.panel.active : tab);
		if (this.hwBox) this.drawHardware();
		this.applyMode();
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
			saved: () => data.load(false, { bandwidth: false }).then((s) => { this.take({ ...this.snap, ...s }); this.draw(); })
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
			...lldpSections(p),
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
