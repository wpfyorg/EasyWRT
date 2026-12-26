'use strict';
'require baseclass';
'require rpc';
'require cortex.data as data';

/*
 * Hardware overview cards shared by the Hardware page and access point
 * details. Local readings come from cortex.hw hardware (optional: an older
 * backend or a restricted session resolves to null); AP readings come from
 * report.hardware in the inventory snapshot, and older APs omit it.
 * Styles: cortex/hardware.css. Licensed to the public under the Apache
 * License 2.0.
 */

const callHardware = rpc.declare({ object: 'cortex.hw', method: 'hardware', expect: { '': {} } });
const callProcesses = rpc.declare({ object: 'cortex.hw', method: 'processes', expect: { '': {} } });
const callStorage = rpc.declare({ object: 'easywrt.storage', method: 'status', expect: { '': {} } });

const LOCAL_TTL = 20000;
const cache = {
	local: { at: -Infinity, value: null, pending: null },
	storage: { at: -Infinity, value: null, pending: null }
};

function cachedLoad(entry, load) {
	if (Date.now() - entry.at < LOCAL_TTL)
		return Promise.resolve(entry.value);
	if (entry.pending)
		return entry.pending;
	entry.pending = Promise.resolve().then(load).catch(() => null).then((value) => {
		entry.at = Date.now();
		entry.value = value && typeof value == 'object' ? value : null;
		entry.pending = null;
		return entry.value;
	});
	return entry.pending;
}

const BANDS = {
	'2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz',
	'2.4 GHz': '2.4 GHz', '5 GHz': '5 GHz', '6 GHz': '6 GHz'
};

function finite(v) {
	return v != null && v !== '' && Number.isFinite(+v);
}

function bandLabel(v) {
	return BANDS[v] || (v ? String(v) : '-');
}

function widthOf(v, htmode) {
	if (finite(v) && +v > 0) return +v;
	const m = /^(?:HT|VHT|HE|EHT)?(20|40|80|160|320)$/i.exec(String(htmode || ''));
	return m ? +m[1] : null;
}

function speedText(p) {
	if (!p?.up) return _('Not connected');
	if (!p.speed) return _('Connected');
	return data.linkSpeed ? data.linkSpeed(p.speed) : `${p.speed} Mbps`;
}

function fmtTemp(v) {
	return finite(v) ? `${(+v).toFixed(1).replace(/\.0$/, '')} °C` : '-';
}

function fmtDb(v) {
	return finite(v) ? `${String(+v).replace(/^-/, '−')} dBm` : '-';
}

function fmtPercent(v) {
	return finite(v) ? `${Math.max(0, Math.min(100, Math.round(+v)))}%` : '-';
}

function fmtBytes(v) {
	if (!finite(v)) return '-';
	return data.fmtBytes ? data.fmtBytes(+v) : `${+v} B`;
}

function fmtRate(v) {
	if (!finite(v)) return '-';
	return data.fmtRate ? data.fmtRate(+v) : `${+v} bps`;
}

function fmtSaved(sec) {
	if (!finite(sec) || +sec <= 0) return '-';
	try {
		return new Date(+sec * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
	} catch (e) {
		return new Date(+sec * 1000).toLocaleString();
	}
}

function svg(tag, attrs) {
	if (data.svgEl) return data.svgEl(tag, attrs);
	const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
	Object.entries(attrs || {}).forEach(([k, v]) => { if (v != null) el.setAttribute(k, v); });
	return el;
}

/* range: fixed [lo, hi] for percentages; otherwise the scale follows the samples */
function tempTrend(samples, range) {
	const list = (Array.isArray(samples) ? samples : [])
		.filter((s) => s && finite(s.t) && finite(s.v))
		.map((s) => ({ t: +s.t, v: +s.v }));
	if (!list.length) return null;

	const vals = list.map((s) => s.v);
	let lo = range ? range[0] : Math.min(...vals), hi = range ? range[1] : Math.max(...vals);
	if (hi - lo < 1) { lo -= 1; hi += 1; }
	const t0 = list[0].t, t1 = list[list.length - 1].t;
	const span = Math.max(1, t1 - t0);
	const pt = (s) => {
		const x = list.length == 1 ? 100 : (s.t - t0) / span * 100;
		const y = 28 - (s.v - lo) / (hi - lo) * 24;
		return [ Math.max(0, Math.min(100, x)), Math.max(2, Math.min(30, y)) ];
	};
	const pts = list.map(pt);
	const line = svg('svg', { 'viewBox': '0 0 100 32', 'preserveAspectRatio': 'none', 'class': 'u-hw-trendline', 'aria-hidden': 'true' });
	if (pts.length > 1) {
		line.appendChild(svg('polyline', {
			'points': pts.map(([ x, y ]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' '),
			'fill': 'none', 'stroke': 'currentColor', 'stroke-width': '1.5',
			'vector-effect': 'non-scaling-stroke'
		}));
	}
	const last = pts[pts.length - 1];
	line.appendChild(svg('circle', { 'cx': last[0].toFixed(1), 'cy': last[1].toFixed(1), 'r': '2', 'fill': 'currentColor' }));
	return E('div', { 'class': 'u-hw-trend' }, [
		line,
		E('div', { 'class': 'u-hw-trend-l' }, [ E('span', {}, [ _('Recent') ]), E('span', {}, [ _('Now') ]) ])
	]);
}

function radiosFor(opts) {
	const hw = opts.hardware || {};
	if (Array.isArray(hw.radios) && hw.radios.length)
		return hw.radios.map((r) => ({
			device: r.device || r.name || null,
			band: bandLabel(r.band),
			channel: finite(r.channel) ? +r.channel : null,
			width: widthOf(r.width, r.htmode),
			noise: finite(r.noise) ? +r.noise : null,
			busy: finite(r.busy) ? +r.busy : null,
			clients: finite(r.clients) ? +r.clients : null,
			disabled: r.disabled === true || r.disabled === 1
		}));

	const list = opts.ap ? (opts.ap.radios || []) : (opts.snap?.radios || []);
	return list.map((r) => {
		let clients = finite(r.clients) ? +r.clients : null;
		if (clients == null && Array.isArray(r.ifaces)) {
			const known = r.ifaces.filter((w) => Array.isArray(w.clients));
			if (known.length) clients = known.reduce((n, w) => n + w.clients.length, 0);
		}
		return {
			device: r.device || r.name || null,
			band: bandLabel(r.bandId || r.band),
			channel: finite(r.channel) ? +r.channel : null,
			width: widthOf(r.width, r.htmode || r.htmodes),
			noise: null,
			busy: null,
			clients,
			disabled: r.disabled === true || r.disabled === 1
		};
	});
}

function memoryOf(opts) {
	const hw = opts.hardware || {};
	if (finite(hw.memoryUsed) && finite(hw.memoryTotal) && +hw.memoryTotal > 0)
		return { used: +hw.memoryUsed, total: +hw.memoryTotal };
	const src = opts.ap ? opts.ap.stats?.memory : opts.snap?.info?.memory;
	if (src && finite(src.total) && +src.total > 0) {
		const avail = finite(src.available) ? +src.available : finite(src.free) ? +src.free : null;
		if (avail != null && avail >= 0 && avail <= +src.total)
			return { used: +src.total - avail, total: +src.total };
	}
	return null;
}

function releaseOf(opts) {
	const hw = opts.hardware || {};
	const raw = hw.release || (opts.ap ? opts.ap.version : opts.snap?.board?.release?.version);
	if (!raw) return null;
	return String(raw).replace(/^OpenWrt\s+/i, '');
}

function localPortFor(mac, opts) {
	if (!mac) return null;
	const ports = (opts.snap?.ports || []).length ? opts.snap.ports : (opts.ports || []).filter((p) => !p.remote);
	const matches = ports.filter((p) => (p.clients || []).some((c) => String(c.mac || '').toUpperCase() == mac));
	return matches.length == 1 ? matches[0] : null;
}

function meshSignal(ap, up) {
	const peer = String(up.peer || '').toUpperCase();
	if (!peer || !up.device) return null;
	const entries = [ ...(ap.hardware?.mesh || []), ...(ap.mesh || []) ]
		.filter((m) => m && m.device === up.device && finite(m.signal) && String(m.peer || '').toUpperCase() == peer);
	const values = new Set(entries.map((m) => +m.signal));
	return values.size == 1 ? [ ...values ][0] : null;
}

function apDetail(ap, opts) {
	const up = ap.uplink?.confirmed ? ap.uplink : null;
	if (!up) return ap.online ? _('Connected') : _('Offline');
	if (up.kind == 'ethernet') {
		const local = localPortFor(String(ap.mac || '').toUpperCase(), opts);
		if (local) {
			const speed = local.up && local.speed ? (data.linkSpeed ? data.linkSpeed(local.speed) : `${local.speed} Mbps`) : null;
			return [ local.label || local.device, speed ].filter(Boolean).join(' · ');
		}
		return [ up.device, _('Ethernet') ].filter(Boolean).join(' · ');
	}
	if (up.kind == 'mesh') {
		const signal = meshSignal(ap, up);
		return [ _('Mesh'), signal != null ? fmtDb(signal) : null ].filter(Boolean).join(' · ');
	}
	if (up.kind == 'wifi') return _('Wi-Fi');
	return up.kind || _('Connected');
}

function mainDetail(opts) {
	const ports = opts.snap?.ports || [];
	const up = opts.snap?.uplink;
	if (up?.kind == 'wifi') return _('Wi-Fi');
	const port = (up?.port ? ports.find((p) => p.device == up.port) : null) || ports.find((p) => p.role == 'wan');
	if (port) {
		const speed = port.up && port.speed ? (data.linkSpeed ? data.linkSpeed(port.speed) : `${port.speed} Mbps`) : null;
		return [ port.label || port.device, speed ].filter(Boolean).join(' · ');
	}
	return _('Main router');
}

function connectionRows(opts) {
	const aps = (opts.snap?.aps || []).filter((ap) => ap && ap.online && !ap.pending);
	if (opts.ap) {
		const rows = [ {
			name: opts.snap?.board?.hostname || _('Main router'),
			detail: mainDetail(opts)
		} ];
		for (const ap of aps) {
			if (ap.id === opts.ap.id) continue;
			rows.push({ name: ap.name || ap.address || ap.mac || ap.id, detail: apDetail(ap, opts) });
		}
		return rows;
	}
	return aps.map((ap) => ({
		name: ap.name || ap.address || ap.mac || ap.id,
		detail: apDetail(ap, opts)
	}));
}

function ethernetCard(opts) {
	const ports = Array.isArray(opts.ports) ? opts.ports : [];
	const selected = ports.find((p) => p.device === opts.selected) || ports[0] || null;
	const sockets = ports.length ? E('div', { 'class': 'u-hw-socks', 'role': 'group', 'aria-label': _('Ethernet ports') }, ports.map((p) => {
		const active = selected && p.device === selected.device;
		const state = speedText(p);
		const tip = [ p.label || p.device, state, p.up && p.duplex ? `${p.duplex} duplex` : null ].filter(Boolean).join(' · ');
		const rate = opts.rates?.[p.device];
		const busy = p.up && !p.remote && rate && (rate[0] + rate[1]) >= 8000;
		const slow = p.up && p.speed > 0 && p.speed <= 100;
		return E('button', {
			'type': 'button',
			'class': `u-hw-sock${p.up ? ' up' : ' down'}${active ? ' sel' : ''}`,
			'aria-pressed': String(!!active),
			'aria-label': tip,
			'data-tip': tip,
			'click': () => opts.onSelect?.(p.device)
		}, [
			E('span', { 'class': 'u-hw-sock-label' }, [ p.label || p.device ]),
			E('span', { 'class': `u-hw-jack${p.up ? ' up' : ' down'}${busy ? ' busy' : ''}${slow ? ' slow' : ''}`, 'aria-hidden': 'true' }, [
				E('i', { 'class': 'u-hw-led link' }),
				E('i', { 'class': 'u-hw-led act' })
			]),
			E('span', { 'class': 'u-hw-sock-rate' }, [ state ])
		]);
	})) : E('p', { 'class': 'u-hw-note' }, [ _('No Ethernet ports reported.') ]);

	let detail = E('p', { 'class': 'u-hw-note' }, [ _('Select a port to see its details.') ]);
	if (selected) {
		const conn = selected.conn || (selected.role == 'wan' ? _('Internet') : null);
		const title = [ selected.label || selected.device, conn ].filter(Boolean).join(' · ');
		const link = selected.up ? [ speedText(selected), selected.duplex ? `${selected.duplex} duplex` : null ].filter(Boolean).join(', ') : _('Not connected');
		const rates = opts.rates?.[selected.device];
		const down = selected.up && !selected.remote && rates ? fmtRate(rates[0]) : '-';
		const up = selected.up && !selected.remote && rates ? fmtRate(rates[1]) : '-';
		const crc = finite(opts.hardware?.crc?.[selected.device]) ? +opts.hardware.crc[selected.device] : null;
		const metric = (label, value, cls) => E('div', { 'class': 'u-hw-metric' }, [
			E('span', {}, [ label ]),
			E('strong', { 'class': cls || '' }, [ value ])
		]);
		detail = E('div', { 'class': 'u-hw-pdetail' }, [
			E('div', { 'class': 'u-hw-pdetail-h' }, [
				E('strong', { 'class': 'u-hw-pdetail-t' }, [ title ]),
				opts.onOpenPort ? E('button', {
					'type': 'button', 'class': 'u-hw-link', 'click': () => opts.onOpenPort(selected.device)
				}, [ _('Port details') ]) : ''
			]),
			E('div', { 'class': 'u-hw-pdetail-s' }, [ link ]),
			E('div', { 'class': 'u-hw-metrics' }, [
				metric(_('Download'), down, 'u-hw-down'),
				metric(_('Upload'), up, 'u-hw-up'),
				metric(_('CRC errors'), crc == null ? '-' : String(crc), crc ? 'u-hw-bad' : '')
			])
		]);
	}

	return E('section', { 'class': 'u-hw-card u-hw-eth' }, [
		E('div', { 'class': 'u-hw-card-h' }, [
			E('h2', {}, [ _('Ethernet') ]),
			opts.onAllPorts ? E('button', { 'type': 'button', 'class': 'u-hw-link', 'click': opts.onAllPorts }, [ _('All ports') ]) : ''
		]),
		E('div', { 'class': 'u-hw-div' }),
		sockets,
		detail
	]);
}

function specsCard(opts) {
	const hw = opts.hardware || {};
	const model = hw.model || (opts.ap ? opts.ap.board || _('Access point') : opts.snap?.board?.model || opts.snap?.board?.board_name || _('Router'));
	const temp = finite(hw.temperature) ? +hw.temperature : null;
	const cpu = hw.cpu;
	const mem = memoryOf(opts);
	const release = releaseOf(opts);
	const kernel = hw.kernel || null;
	const free = finite(hw.overlayFree) ? +hw.overlayFree : null;
	const trend = tempTrend(opts.samples);
	const live = opts.perf ? liveCharts(opts, mem) : null;
	const rows = [];
	if (typeof cpu == 'string' && cpu.trim())
		rows.push([ _('Processor'), cpu.trim() ]);
	else if (finite(cpu) && !live)
		rows.push([ _('CPU usage'), fmtPercent(cpu) ]);
	if (!live)
		rows.push([ _('Memory used'), mem ? `${fmtBytes(mem.used)} of ${fmtBytes(mem.total)}` : '-' ]);
	rows.push([ _('Free space'), free != null ? fmtBytes(free) : '-' ]);
	rows.push([ _('OpenWrt'), release || '-' ]);
	rows.push([ _('Kernel'), kernel || '-' ]);
	const missing = opts.ap && (!opts.hardware || !Object.keys(opts.hardware).length);

	return E('section', { 'class': 'u-hw-card u-hw-specs' }, [
		E('div', { 'class': 'u-hw-card-h' }, [ E('h2', {}, [ model ]) ]),
		E('div', { 'class': 'u-hw-div' }),
		live || '',
		live ? E('div', { 'class': 'u-hw-div' }) : '',
		E('div', { 'class': 'u-hw-temp' }, [
			E('div', { 'class': 'u-hw-temp-l' }, [ _('CPU temperature') ]),
			E('div', { 'class': 'u-hw-temp-v' }, [ fmtTemp(temp) ]),
			trend || ''
		]),
		E('div', { 'class': 'u-hw-div' }),
		E('div', { 'class': 'u-hw-kv' }, rows.map(([ k, v ]) => E('div', { 'class': 'u-hw-kv-r' }, [
			E('span', {}, [ k ]),
			E('strong', {}, [ v ])
		]))),
		missing ? E('p', { 'class': 'u-hw-note' }, [ _('Detailed hardware readings are not reported by this access point.') ]) : ''
	]);
}

/* Main router only: processor and memory use over the last minutes. */
function liveCharts(opts, mem) {
	const proc = opts.processes || {};
	const cpu = finite(proc.cpu) ? +proc.cpu : finite(opts.hardware?.cpu) ? +opts.hardware.cpu : null;
	if (finite(proc.memoryUsed) && finite(proc.memoryTotal) && +proc.memoryTotal > 0)
		mem = { used: +proc.memoryUsed, total: +proc.memoryTotal };
	const load = Array.isArray(proc.load) && proc.load.length == 3 && proc.load.every(finite) ? proc.load : null;
	const cpuNote = [
		load ? _('Load average %s').format(load.map((v) => (+v).toFixed(2)).join(', ')) : null,
		finite(proc.cores) && +proc.cores > 0 ? (+proc.cores == 1 ? _('1 core') : _('%d cores').format(+proc.cores)) : null
	].filter(Boolean).join(' · ');
	const block = (label, value, samples, note) => E('div', { 'class': 'u-hw-live-c' }, [
		E('div', { 'class': 'u-hw-temp-l' }, [ label ]),
		E('div', { 'class': 'u-hw-temp-v' }, [ value ]),
		tempTrend(samples, [ 0, 100 ]) || '',
		note ? E('div', { 'class': 'u-hw-live-n' }, [ note ]) : ''
	]);
	return E('div', { 'class': 'u-hw-live' }, [
		block(_('Processor'), fmtPercent(cpu), opts.perf.cpu, cpuNote),
		block(_('Memory'), mem ? fmtPercent(mem.used / mem.total * 100) : '-', opts.perf.mem,
			mem ? `${fmtBytes(mem.used)} of ${fmtBytes(mem.total)}` : '')
	]);
}

function perfCard(opts) {
	const list = Array.isArray(opts.processes?.processes) ? opts.processes.processes.filter((p) => p && p.name) : null;
	if (opts.remote || !list) return null;
	const measured = list.some((p) => finite(p.cpu));
	const byCpu = measured ? list.filter((p) => finite(p.cpu)).sort((a, b) => b.cpu - a.cpu).slice(0, 6) : [];
	const byMem = list.filter((p) => finite(p.memory)).sort((a, b) => b.memory - a.memory).slice(0, 6);
	const column = (title, rows, value, empty) => E('div', { 'class': 'u-hw-perf-col' }, [
		E('h3', {}, [ title ]),
		rows.length ? E('div', { 'class': 'u-hw-connlist' }, rows.map((p) => E('div', { 'class': 'u-hw-connrow' }, [
			E('span', { 'class': 'u-hw-connname' }, [ String(p.name) ]),
			E('span', { 'class': 'u-hw-conndetail' }, [ value(p) ])
		]))) : E('p', { 'class': 'u-hw-note' }, [ empty ])
	]);
	return E('section', { 'class': 'u-hw-card u-hw-perf' }, [
		E('div', { 'class': 'u-hw-card-h' }, [ E('h2', {}, [ _('What uses the processor and memory') ]) ]),
		E('div', { 'class': 'u-hw-div' }),
		E('div', { 'class': 'u-hw-perf-cols' }, [
			column(_('Processor'), byCpu, (p) => `${(+p.cpu).toFixed(1)}%`, _('Measuring…')),
			column(_('Memory'), byMem, (p) => fmtBytes(p.memory), _('No programs reported.'))
		])
	]);
}

function radiosCard(opts) {
	const radios = radiosFor(opts);
	const cols = [ _('Band'), _('Channel'), _('Width'), _('Clients'), _('Noise'), _('Busy airtime') ];
	const table = radios.length ? E('div', { 'class': 'u-hw-rt-wrap' }, E('table', { 'class': 'u-hw-rtable' }, [
		E('thead', {}, E('tr', {}, cols.map((c) => E('th', { 'scope': 'col' }, [ c ])))),
		E('tbody', {}, radios.map((r) => {
			const busy = finite(r.busy) ? Math.max(0, Math.min(100, Math.round(+r.busy))) : null;
			return E('tr', {}, [
				E('td', { 'data-label': cols[0] }, [ r.band || '-' ]),
				E('td', { 'data-label': cols[1] }, [ r.disabled ? _('Off') : (r.channel != null ? String(r.channel) : '-') ]),
				E('td', { 'data-label': cols[2] }, [ r.width ? `${r.width} MHz` : '-' ]),
				E('td', { 'data-label': cols[3] }, [ r.clients != null ? String(r.clients) : '-' ]),
				E('td', { 'data-label': cols[4] }, [ fmtDb(r.noise) ]),
				E('td', { 'data-label': cols[5] }, [ busy != null ? E('span', { 'class': 'u-hw-busy' }, [
					E('span', {}, [ `${busy}%` ]),
					E('span', { 'class': 'u-hw-bar', 'aria-hidden': 'true' }, [ E('i', { 'style': `width:${busy}%` }) ])
				]) : '-' ])
			]);
		}))
	])) : E('p', { 'class': 'u-hw-note' }, [ _('No Wi-Fi radios reported.') ]);

	return E('section', { 'class': 'u-hw-card u-hw-radios' }, [
		E('div', { 'class': 'u-hw-card-h' }, [
			E('h2', {}, [ _('Wi-Fi radios') ]),
			E('span', { 'class': 'u-hw-links' }, [
				opts.channelsHref ? E('a', { 'class': 'u-hw-link', 'href': opts.channelsHref }, [ _('Nearby networks') ]) : '',
				opts.chanaiHref ? E('a', { 'class': 'u-hw-link', 'href': opts.chanaiHref }, [ _('Channel AI') ]) : ''
			])
		]),
		E('div', { 'class': 'u-hw-div' }),
		table
	]);
}

function connectionsCard(opts) {
	const rows = connectionRows(opts);
	return E('section', { 'class': 'u-hw-card u-hw-conn' }, [
		E('div', { 'class': 'u-hw-card-h' }, [
			E('h2', {}, [ _('Connections') ]),
			opts.topologyHref ? E('a', { 'class': 'u-hw-link', 'href': opts.topologyHref }, [ _('Topology') ]) : ''
		]),
		E('div', { 'class': 'u-hw-div' }),
		rows.length ? E('div', { 'class': 'u-hw-connlist' }, rows.map((r) => E('div', { 'class': 'u-hw-connrow' }, [
			E('span', { 'class': 'u-hw-connname' }, [ r.name ]),
			E('span', { 'class': 'u-hw-conndetail' }, [ r.detail ])
		]))) : E('p', { 'class': 'u-hw-note' }, [ _('No connections reported.') ])
	]);
}

function usbCard(opts) {
	if (opts.remote) return null;
	const st = opts.storage;
	if (!st || typeof st != 'object' || st.error) return null;
	const vols = Array.isArray(st.volumes) ? st.volumes : [];
	const usbMode = st.mode && ![ 'ram', 'flash', 'online', 'cloud' ].includes(st.mode);
	if (!vols.length && !st.attached && !st.managed && !usbMode) return null;
	const active = vols.find((v) => v && st.mode === v.id && v.mounted)
		|| vols.find((v) => v && v.mounted && v.id && st.choices?.[v.id])
		|| vols[0] || null;
	const body = active ? [
		E('div', { 'class': 'u-hw-usb-h' }, [
			E('strong', {}, [ active.name || _('USB drive') ]),
			active.bytes != null ? E('span', { 'class': 'u-hw-muted' }, [ fmtBytes(active.bytes) ]) : ''
		]),
		active.kind ? E('p', { 'class': 'u-hw-note' }, [ active.kind + (active.mounted ? '' : ` · ${_('Not mounted')}`) ]) : '',
		finite(st.saved) ? E('p', { 'class': 'u-hw-note' }, [ _('Last saved: %s').format(fmtSaved(st.saved)) ]) : ''
	] : [
		E('p', { 'class': 'u-hw-note' }, [ _('No USB drive connected.') ])
	];
	return E('section', { 'class': 'u-hw-card u-hw-usb' }, [
		E('div', { 'class': 'u-hw-card-h' }, [
			E('h2', {}, [ _('USB storage') ]),
			opts.storageHref ? E('a', { 'class': 'u-hw-link', 'href': opts.storageHref }, [ _('Log Storage') ]) : ''
		]),
		E('div', { 'class': 'u-hw-div' }),
		...body
	]);
}

return baseclass.extend({
	styles() {
		return data.loadCss ? data.loadCss('hardware') : Promise.resolve();
	},

	loadLocal() {
		return cachedLoad(cache.local, async () => {
			const hw = await callHardware();
			return hw && typeof hw == 'object' ? hw : null;
		});
	},

	loadProcesses() {
		return Promise.resolve().then(() => callProcesses())
			.then((v) => v && typeof v == 'object' && !Array.isArray(v) ? v : null)
			.catch(() => null);
	},

	loadStorage() {
		return cachedLoad(cache.storage, async () => {
			const st = await callStorage();
			return st && typeof st == 'object' && !st.error ? st : null;
		});
	},

	render(opts) {
		opts = opts || {};
		const usb = usbCard(opts);
		const perf = perfCard(opts);
		const cards = [ ethernetCard(opts), specsCard(opts), radiosCard(opts), connectionsCard(opts) ];
		if (usb) cards.push(usb);
		if (perf) cards.push(perf);
		return E('div', { 'class': `u-hw-cards${usb ? '' : ' no-usb'}${perf ? ' has-perf' : ''}` }, cards);
	},

	/* exported for tests and AP details reuse */
	radiosFor,
	connectionRows,
	tempTrend
});
