'use strict';
'require view';
'require ui';
'require rpc';
'require dom';
'require cortex.data as data';
'require cortex.recognition as recognition';
'require cortex.ui as cui';
'require cortex.vlanui as vui';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

let apModule = null;

async function optionalModule(name, has) {
	const loader = typeof L != 'undefined' && L && typeof L.require == 'function' ? L
		: (typeof window != 'undefined' && window.L && typeof window.L.require == 'function' ? window.L : null);
	if (!loader) return null;
	let pending;
	try { pending = loader.require(name); } catch (e) { return null; }
	const mod = await Promise.resolve(pending).catch(() => null);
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
 * Cortex topology: a top-down tree, internet -> upstream gateway -> this
 * router -> ports and radios -> clients, drawn as SVG with junction dots
 * that fold a branch, and pan/zoom. Licensed to the public under the
 * Apache License 2.0.
 */

const LEAF_W = 144;
const LEVEL_H = 150;
const G = 36;

/* Hostnames are hints, not proof of a manufacturer or physical connection. */
function clientText(c) {
	const id = c.ident || {};
	const host = c.hostname || c.name || '';
	const name = id.alias?.name || c.display || host || c.ip || c.mac;
	const generated = !id.alias?.name && /^client[-_][a-f0-9]{4,}$/i.test(name);
	const suffix = String(c.mac).replace(/:/g, '').slice(-4).toUpperCase();
	const locked = id.class_conflict || id.identity_conflict || id.alias?.class || id.alias?.icon || id.override || id.dev_match === 'override';
	let kind = locked ? c.kind : recognition.glyph(c);
	let hint = '';
	if (!locked && (!id.class || id.class === 'generic')) {
		if (/\bpoe[-_ ]switch$/i.test(host)) kind = 'switch';
		if (kind === 'generic') {
			if (/^mac$/i.test(host)) hint = _('Computer');
			else if (/^milink-/i.test(host)) hint = _('MiLink device');
			else if (/^inverter$/i.test(host)) { kind = 'iot'; hint = _('Inverter'); }
			else if (/^(?:redminote\d+pro|.+-s-[as]\d{2})$/i.test(host)) kind = 'phone';
		}
	}
	const type = hint || (kind === 'switch' ? _('Network switch') :
		kind && kind !== 'generic' ? data.kindName(kind) : '');
	const model = !id.identity_conflict && c.model;
	const fallback = model || type || _('Unknown device');
	const unnamed = generated || (!id.alias?.name && (name === c.mac || name === c.ip));
	const label = unnamed ? `${fallback} · ${suffix}` : name;
	const detail = [model, type].find(v => v && !label.toLowerCase().includes(v.toLowerCase()));
	return { label, detail, host, kind: kind || 'generic' };
}

function sprite(name) {
	return `${L.env.resource.replace(/\/resources\/?$/, '/easywrt')}/${/^p-/.test(name) ? 'devices' : 'icons'}.svg?v=${L.env.resource_version}#${name}`;
}

const liveSample = typeof rpc === 'undefined' ? null : rpc.declare({ object: 'cortex.live', method: 'sample', reject: true });
const callState = typeof rpc === 'undefined' ? null : rpc.declare({ object: 'easywrt.timeline', method: 'state', params: [ 'time' ], expect: { '': {} } });
const callChanges = typeof rpc === 'undefined' ? null : rpc.declare({ object: 'easywrt.timeline', method: 'changes', params: [ 'from', 'to', 'ticks', 'known' ], expect: { '': {} } });

/* The network as the timeline recorded it at one time, drawn on today's
   ports, radios and APs. The upstream gateway and the APs themselves stay
   where they are now. */
function pastSnap(s, st) {
	const up = (mac) => String(mac || '').toUpperCase();
	const apMacs = new Set(s.aps.map((ap) => up(ap.mac)).filter(Boolean));
	const fixed = s.clients.filter((c) => c.gateway || apMacs.has(up(c.mac)));
	const fixedMacs = new Set(fixed.map((c) => up(c.mac)));
	const live = new Map(s.clients.map((c) => [ up(c.mac), c ]));
	const was = new Map((st.aps || []).filter(Boolean).map((ap) => [ String(ap.id), ap ]));
	const past = (st.clients || []).filter((p) => p?.mac && !fixedMacs.has(up(p.mac))).map((p) => {
		const c = live.get(up(p.mac)) || { kind: 'generic', mac: p.mac };
		const link = p.uplink || {};
		const radio = p.online && link.kind === 'router' && s.radios.find((r) => r.band === p.band);
		const port = link.kind === 'wired' && s.ports.find((x) => x.device === (link.port || link.name));
		return { ...c, name: c.name || p.name, display: c.display || p.name, online: !!p.online, stale: false,
			ip: p.ip || '', signal: p.signal ?? null, port: port ? port.device : null,
			wireless: radio ? { iface: { ssid: p.ssid, radio } } : null,
			apId: p.online && link.kind === 'ap' ? String(link.id) : null };
	});
	const clients = fixed.concat(past);
	const ports = s.ports.map((p) => ({ ...p, clients: p.clients.filter((c) => fixedMacs.has(up(c.mac))).concat(past.filter((c) => c.port === p.device)) }));
	const aps = s.aps.map((ap) => {
		const online = was.has(String(ap.id)) ? !!was.get(String(ap.id)).online : ap.online;
		return { ...ap, online, clients: online ? past.filter((c) => c.apId === String(ap.id))
			.map((c) => ({ mac: c.mac, name: c.display, signal: c.signal, ssid: (st.clients.find((p) => up(p.mac) === up(c.mac)) || {}).ssid })) : [] };
	});
	const managed = new Set([ ...s.aps.map((ap) => ap.mac).filter(Boolean), ...aps.flatMap((ap) => ap.clients.map((c) => c.mac)) ]);
	return { ...s, clients, ports, aps, managed, local: new Map(clients.map((c) => [ c.mac, c ])), rates: new Map() };
}

const upper = (mac) => String(mac || '').toUpperCase();
function apMacs(ap) {
	const out = [];
	const add = (m) => { const u = upper(m); if (u && !out.includes(u)) out.push(u); };
	add(ap.mac);
	for (const m of ap.mesh_macs || []) add(m);
	for (const p of ap.ports || []) add(p.mac);
	return out;
}
let counters = null;

/* Link rates in bit/s since the last snapshot: router ports, the uplink and
   local Wi-Fi clients from byte counters; other clients from their rates. */
function linkRates(s) {
	const now = Date.now();
	const bytes = new Map();
	const add = (k, st) => {
		const v = (st?.rx_bytes ?? NaN) + (st?.tx_bytes ?? NaN);
		if (Number.isFinite(v)) bytes.set(k, v);
	};
	for (const p of s.ports) add(`port:${p.device}`, p.stats);
	const gw = s.clients.find((c) => c.gateway);
	const dev = gw ? gw.port : s.uplink?.device;
	if (dev) add('up', s.devices?.[dev]?.stats || s.ports.find((p) => p.device == dev || p.device == s.uplink?.port)?.stats);
	for (const c of s.clients) if (c.wireless) add(c.mac, { rx_bytes: c.rxbytes, tx_bytes: c.txbytes });
	const out = new Map();
	const dt = counters ? now - counters.t : 0;
	if (dt > 0 && dt < 60000) for (const [ k, v ] of bytes) {
		const was = counters.bytes.get(k);
		if (was != null && v >= was) out.set(k, (v - was) * 8000 / dt);
	}
	for (const c of s.clients) if (!out.has(c.mac) && c.down != null) out.set(c.mac, c.down + (c.up || 0));
	counters = { t: now, bytes };
	return out;
}

function apPort(ports, ap) {
	const macs = apMacs(ap);
	const paths = ports.filter((p) => p.up && p.clients.some((c) => !c.wireless && macs.includes(upper(c.mac))));
	return paths.length == 1 ? paths[0] : null;
}

/* The AP another AP connects through: the uplink peer it reports, else the
   one AP that hears it as a Wi-Fi station or mesh peer, else the one other
   AP on the router port its MAC was learned on, when it reports no uplink
   of its own. Loops are dropped. Returns Map ap -> { ap, link }. */
function apChain(aps, ports) {
	const byMac = new Map();
	for (const ap of aps) for (const m of apMacs(ap)) if (!byMac.has(m)) byMac.set(m, ap);
	const placement = new Map(aps.map((ap) => [ ap, apPort(ports, ap) ]));
	const links = new Map();
	for (const ap of aps) {
		const macs = apMacs(ap);
		if (!macs.length) continue;
		const peerMac = upper(ap.uplink?.peer);
		const peer = byMac.get(peerMac);
		const heard = aps.filter((o) => o !== ap && o.online && (
			macs.some((m) => o.apPeers?.includes(m)) ||
			(o.hardware?.mesh || []).some((c) => macs.includes(upper(c.mac || c.peer)))));
		const port = !ap.uplink && placement.get(ap);
		const shared = port ? aps.filter((o) => o !== ap && placement.get(o) === port) : [];
		const meshSig = ap.uplink?.kind == 'mesh'
			? (ap.hardware?.mesh || []).find((x) => upper(x.peer) == peerMac)?.signal ?? null
			: null;
		if (peer && peer !== ap) links.set(ap, { ap: peer, link: ap.uplink.kind == 'ethernet' ? _('Bridge path') : _('Mesh'), mesh: ap.uplink.kind == 'mesh', signal: meshSig });
		else if (!ap.uplink?.confirmed && heard.length == 1) links.set(ap, { ap: heard[0], link: _('Mesh'), mesh: true, signal: null });
		else if (shared.length == 1) links.set(ap, { ap: shared[0], link: _('Bridge path'), mesh: false, signal: null });
	}
	const loop = (ap) => {
		const seen = new Set();
		for (let p = links.get(ap)?.ap; p && !seen.has(p); p = links.get(p)?.ap) {
			if (p === ap) return true;
			seen.add(p);
		}
		return false;
	};
	aps.filter(loop).forEach((ap) => links.delete(ap));
	return links;
}

async function snapshot(refresh) {
	const [ s, remote ] = await Promise.all([
		data.load(refresh, { bandwidth: 'collector', slow: true }),
		apModule?.snapshot ? Promise.resolve().then(() => apModule.snapshot(refresh, true)).catch(() => null) : null
	]);
	const aps = Array.isArray(remote?.aps) ? remote.aps : [];
	const local = new Map(s.clients.map((c) => [ c.mac, c ]));
	const managed = new Set(aps.flatMap(apMacs));
	const owners = new Map();
	const chain = apChain(aps, s.ports);
	const groups = new Map(aps.map((ap) => [ ap, { ...ap, clients: [],
		parent: chain.has(ap) ? String(chain.get(ap).ap.id) : null, via: chain.get(ap)?.link,
		mesh: !!chain.get(ap)?.mesh, meshSignal: chain.get(ap)?.signal ?? null } ]));

	/* A bridge entry tells us where traffic arrived, not which AP a
	   station joined. Prefer local associations and omit conflicting reports. */
	for (const ap of aps) {
		if (!ap.online) continue;
		for (const station of ap.clients || []) {
			const mac = station.mac;
			const c = local.get(mac);
			if (managed.has(upper(mac)) || c?.gateway || c?.wireless) continue;
			owners.set(mac, owners.has(mac) && owners.get(mac)?.ap !== ap ? null : { ap, station });
		}
	}
	for (const owner of owners.values()) {
		if (!owner) continue;
		const { ap, station } = owner;
		managed.add(upper(station.mac));
		groups.get(ap).clients.push(station);
	}
	return { ...s, aps: Array.from(groups.values()), managed, local, rates: linkRates(s) };
}

return view.extend({
	async load() {
		apModule = await optionalModule('cortex.accesspoints', (m) => typeof m.snapshot == 'function');
		if (!apModule && (typeof L == 'undefined' || !L.require) && typeof accesspoints != 'undefined') apModule = accesspoints;
		if (apModule && !(await routeAllowed([ 'admin', 'settings', 'accesspoints' ]))) apModule = null;
		this.first = null;
		this.knownHistory = '';
		this.events = [];
		const [ , snap, isp ] = await Promise.all([ data.useStyles(), snapshot(false), data.isp(null), this.refreshEvents() ]);
		this.isp = isp;
		return snap;
	},

	async refreshEvents() {
		if (!callChanges) return;
		const now = Math.floor(Date.now() / 1000);
		const reply = await Promise.resolve().then(() => callChanges(0, now, 1, this.knownHistory)).catch(() => null);
		if (!Array.isArray(reply?.items)) return;
		this.knownHistory = reply.version || '';
		const first = Number(reply.first);
		this.first = Number.isFinite(first) && first > 0 ? first : null;
		const times = reply.items.map((e) => Number(e?.time));
		this.events = this.first == null ? [] : [ ...new Set(times.filter((t) => t >= first && t <= now)) ].sort((a, b) => a - b);
	},

	render(snap) {
		this.snap = snap;
		this.folded = cui.store('cortex.topo.folded') || {};
		this.opts = Object.assign({ clients: true, idle: false, ip: true, speed: true, traffic: false, offline: false,
			ssid: false, signal: true, channel: false, wifi: false, wired: false, extra: false, twin: true, mode: 'hand' },
			cui.store('cortex.topo.opts') || {});
		if (!apModule) this.opts.pending = false;
		this.mode = cui.store('cortex.topo.view') == 'infra' ? 'infra' : 'topology';
		this.view = { x: 0, y: 0, k: 1 };

		this.svg = cui.svgEl('svg', { 'class': 'u-topo-svg', 'role': 'group', 'aria-label': _('Network topology') });
		this.layer = cui.svgEl('g');
		this.svg.appendChild(this.layer);

		this.sideBox = E('div', { 'class': 'u-topo-side' });

		/* TO01: Topology | Infrastructure, then the view's own controls */
		const phonebar = cui.side([
			cui.cap([ { id: 'topology', label: _('Topology'), icon: 'waypoints' }, { id: 'infra', label: _('Infrastructure'), icon: 'server-cog' } ],
				this.mode, (v) => { this.mode = v; cui.store('cortex.topo.view', v); this.drawSide(); this.draw(); this.fit(); }),
			E('div', {}, [
				E('h2', {}, [ _('Network topology') ]),
				E('p', {}, [ _('Click a device to open it. Click a blue dot to fold or expand a branch. Drag to pan; use the buttons to zoom.') ]),
				E('p', { 'class': 'u-muted' }, [ _('Blue dot: fold or expand branch. Dashed line: logical link. Badge: unavailable. Reset view fits the whole tree on screen without changing any data.') ])
			]),
			this.sideBox,
			apModule ? E('a', { 'class': 'u-link', 'href': L.url('admin/settings/accesspoints') }, [ _('Access Points') ]) : ''
		]);

		/* the sprite has no minus; draw one so Zoom out matches the other icons */
		const minus = cui.svgEl('svg', { 'class': 'cx-icon', 'viewBox': '0 0 24 24', 'aria-hidden': 'true' });
		minus.appendChild(cui.svgEl('path', { 'd': 'M5 12h14' }));

		this.canvas = E('div', { 'class': 'u-topo' }, [
			this.svg,
			E('div', { 'class': 'u-zoom' }, [
				/* TO04: the four 10.6 controls; Reset view fits the whole tree */
				E('button', { 'type': 'button', 'aria-label': _('Reset view: fit the whole tree'), 'title': _('Reset view: fit the whole tree'), 'data-tip': _('Reset view'), 'style': 'width:44px;height:44px;min-width:44px;min-height:44px', 'click': () => this.fit() }, [ cui.icon('rotate-ccw') ]),
				E('button', { 'type': 'button', 'aria-label': _('Recenter'), 'title': _('Recenter'), 'data-tip': _('Recenter'), 'style': 'width:44px;height:44px;min-width:44px;min-height:44px', 'click': () => this.center(this.view.k) }, [ cui.icon('locate-fixed') ]),
				E('button', { 'type': 'button', 'aria-label': _('Zoom in'), 'title': _('Zoom in'), 'data-tip': _('Zoom in'), 'style': 'width:44px;height:44px;min-width:44px;min-height:44px', 'click': () => this.zoom(1.25) }, [ cui.icon('plus') ]),
				E('button', { 'type': 'button', 'aria-label': _('Zoom out'), 'title': _('Zoom out'), 'data-tip': _('Zoom out'), 'style': 'width:44px;height:44px;min-width:44px;min-height:44px', 'click': () => this.zoom(0.8) }, [ minus ])
			])
		]);

		this.bindPan();

		/* Time scrubber: shown once device states are recorded. */
		this.timeRange = E('input', { 'type': 'range', 'step': '60', 'aria-label': _('Time'),
			'input': (ev) => { this.timeText.textContent = this.timeLabel(+ev.target.value); },
			'change': (ev) => this.setTime(+ev.target.value) });
		this.timeTicks = E('div', { 'class': 'u-topo-ticks', 'aria-hidden': 'true' });
		this.timeText = E('span', { 'class': 'u-topo-time-t', 'aria-live': 'polite' });
		this.timeNow = E('button', { 'type': 'button', 'class': 'u-topo-now', 'style': 'min-height:44px', 'click': () => this.setTime(null) }, [ _('Now') ]);
		this.timeBox = E('div', { 'class': 'u-topo-time' }, [
			E('div', { 'class': 'u-topo-track' }, [ this.timeRange, this.timeTicks ]), this.timeText, this.timeNow ]);
		this.canvas.appendChild(this.timeBox);
		this.drawTime();

		const root = E('div', { 'class': 'u-topo-page' }, [ phonebar, this.canvas ]);

		this.drawSide();
		this.draw();
		window.setTimeout(() => { this.size_(); this.fit(); }, 0);
		window.addEventListener('resize', () => this.size_());

		/* Reuse collector rates and board and port caches without running nlbw. */
		/* live polling waits while a past time is shown */
		data.poll(() => this.pastTime ? null : Promise.all([ snapshot(true), this.refreshEvents() ]).then(([ s ]) => {
			if (this.pastTime) return;
			this.snap = s; this.draw(); this.drawSide(); this.drawTime();
		}), 15);

		data.poll(async () => {
			if (!this.opts.traffic || !root.isConnected || document.hidden) return;
			const sample = await L.resolveDefault(liveSample(), null);
			this.liveSample = sample;
			this.draw();
		}, 2);
		return root;
	},

	timeLabel(t) {
		const now = Math.floor(Date.now() / 1000);
		if (t == null || t >= now - 59) return _('Now');
		const d = new Date(t * 1000);
		try {
			return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
		} catch (e) {
			return d.toLocaleString();
		}
	},

	drawTime() {
		if (!this.timeBox) return;
		const now = Math.floor(Date.now() / 1000);
		this.timeBox.hidden = this.first == null;
		this.timeRange.min = String(this.first ?? now);
		this.timeRange.max = String(now);
		this.timeRange.value = String(this.pastTime ?? now);
		this.timeText.textContent = this.timeLabel(this.pastTime);
		this.timeNow.hidden = this.pastTime == null;
		dom.content(this.timeTicks, this.ticks().map((x) => E('i', { 'style': `left:${x}%` })));
	},

	/* Recorded events as positions on the time bar, in percent. */
	ticks() {
		const now = Math.floor(Date.now() / 1000);
		const span = now - (this.first ?? now);
		if (span <= 0) return [];
		return [ ...new Set((this.events || []).map((t) => Math.round((t - this.first) / span * 200) / 2)) ];
	},

	/* Seconds per dash cycle for a link's rate: faster for more traffic,
	   none below 1 kB/s so idle links stay still. */
	flow(rate) {
		return rate >= 8000 ? +Math.max(0.4, 3.2 - 0.6 * Math.log10(rate / 8000)).toFixed(2) : null;
	},

	/* Draw the network as recorded at time t; null (or now) is live. */
	async setTime(t) {
		const now = Math.floor(Date.now() / 1000);
		const seq = this.timeSeq = (this.timeSeq || 0) + 1;
		if (t == null || t >= now - 59 || this.first == null || !callState) {
			const back = this.pastTime != null;
			this.pastTime = null;
			this.pastSnap = null;
			this.drawTime();
			this.draw();
			if (back) {
				const s = await snapshot(true).catch(() => null);
				if (seq !== this.timeSeq || this.pastTime != null || !s) return;
				this.snap = s;
				this.draw();
				this.drawSide();
			}
			return;
		}
		const time = Math.max(this.first, Math.round(t));
		const st = await Promise.resolve().then(() => callState(time)).catch(() => null);
		if (seq !== this.timeSeq) return;
		if (!st || !Array.isArray(st.clients) || !st.clients.length) return this.setTime(null);
		this.pastTime = time;
		this.pastSnap = pastSnap(this.snap, st);
		this.drawTime();
		this.draw();
	},

	setOpt(k, v) {
		this.opts[k] = v;
		cui.store('cortex.topo.opts', this.opts);
		this.draw();
	},

	/* The filter column of the selected view (10.6 inventory). Wireless
	   labels apply once there are WiFi clients; STP is not run. */
	drawSide() {
		const s = this.snap;
		const o = this.opts;
		const set = (k) => (v) => this.setOpt(k, v);
		const lbl = (k, label, tip) => {
			const box = cui.check(label, null, o[k], set(k));

			if (tip) {
				box.classList.add('u-fdis');
				box.setAttribute('data-tip', tip);
				box.querySelector('input').disabled = true;
			}

			return box;
		};
		const offline = s.aps.filter((ap) => !ap.online).length + s.clients.filter((c) => !c.online && !s.managed.has(c.mac)).length + s.ports.filter((p) => !p.up).length;
		const noWifi = s.clients.some((c) => c.wireless) || s.aps.some((ap) => ap.clients.length) ? null : _('No WiFi clients.');
		const nav = E('div', { 'class': 'u-navmode', 'role': 'group', 'aria-label': _('Navigation Mode') }, [
			[ 'pointer', 'mouse-pointer-2', _('Select') ], [ 'hand', 'hand', _('Pan') ]
		].map(([ id, icon, label ]) => E('button', { 'type': 'button', 'class': o.mode == id ? 'active' : '', 'aria-pressed': String(o.mode == id),
			'aria-label': label, 'title': label, 'data-tip': label, 'style': 'width:44px;height:44px;min-width:44px;min-height:44px',
			'click': () => { this.setOpt('mode', id); this.drawSide(); } }, [ data.icon(icon) ])));
		const navRow = E('div', { 'class': 'u-tgl-row u-navrow' }, [ E('span', {}, [ _('Navigation Mode') ]), nav ]);

		this.canvas.classList.toggle('u-pointer', o.mode == 'pointer');

		if (this.mode == 'infra') {
			dom.content(this.sideBox, [
				cui.toggle(_('Additional Labels'), o.extra, set('extra')),
				cui.toggle(_('Router and ports'), o.twin, (v) => { this.setOpt('twin', v); this.drawSide(); }),
				o.twin ? E('div', { 'class': 'u-twin' }, [
					E('div', { 'class': 'u-twin-h' }, [ E('strong', {}, [ s.board?.hostname || '?' ]), E('span', {}, [ s.board?.model || '' ]) ]),
					E('div', { 'class': 'u-twin-ports' }, s.ports.map((p) => E('a', { 'class': `u-port ${p.up ? 'ge' : 'down'}`,
						'href': L.url('admin/ports') + `#port=${p.device}`, 'data-tip': `${p.label}: ${p.up ? _('Connected') : _('Not Connected')}` },
						[ String(p.label).replace(/\D+/g, '') || '?' ]))),
					E('span', { 'class': 'u-muted' }, [ _('Online') ])
				]) : '',
				apModule ? cui.links([
					[ _('Adopt access point'), () => { location.href = L.url('admin/settings/accesspoints'); } ]
				]) : '',
				navRow
			]);
			return;
		}

		dom.content(this.sideBox, [
			cui.toggle(_('Show Internet Traffic'), o.traffic, (v) => this.setOpt('traffic', v)),
			cui.group('topo.status', _('Device Status'), [
				cui.check(_('Offline'), offline, o.offline, set('offline')),
				apModule ? cui.check(_('Pending Adoption'), s.aps.filter(ap => ap.pending).length, o.pending, set('pending')) : ''
			]),
			cui.group('topo.labels', _('Labels'), [
				lbl('ssid', _('SSID'), noWifi),
				lbl('signal', _('Signal'), noWifi),
				lbl('channel', _('Channel'), noWifi),
				lbl('wifi', _('WiFi'), noWifi),
				cui.check(_('Wired'), null, o.wired, set('wired'))
			]),
			navRow,
			cui.links([ [ _('Clear Filters'), () => {
				Object.assign(this.opts, { offline: false, pending: false, traffic: false });
				this.folded = {};
				cui.store('cortex.topo.folded', {});
				this.setOpt('clients', true);
				this.drawSide();
			} ] ])
		]);
	},

	/* Tree model: { id, kind, glyph, label, sub, href, link, children } */
	tree() {
		const s = this.pastSnap || this.snap;
		const b = s.board || {};
		const gw = s.clients.filter((c) => c.gateway)[0];
		const lanIp = s.lan ? (s.lan['ipv4-address'] || [])[0]?.address : null;
		const o = this.opts;
		/* short: '10 M', not '10 Mbps' */
		const sp = (p) => p.up ? (data.linkSpeed(p.speed) || '').replace(/ Mbps$/, ' M') : '';
		const infra = this.mode == 'infra';
		const showClients = o.clients && !infra;
		/* Labels: Wired puts the port speed under wired clients; Signal,
		   SSID, Channel and WiFi apply to wireless clients. */
		const csub = (c) => {
			const w = c.wireless;
			const parts = [];

			if (w) {
				if (o.ssid) parts.push(w.iface.ssid);
				if (o.signal && c.signal != null) parts.push(`${c.signal} dBm`);
				if (o.channel) parts.push(`${_('Ch.')} ${w.iface.radio?.channel ?? '?'}`);
				if (o.wifi) parts.push(w.iface.radio?.band);
			}
			else if (o.wired && c.port && c.online) {
				parts.push(c.via);
			}

			return parts.filter(Boolean).join(' · ');
		};
		const activeIPs = new Set(s.clients.filter(c => c.online && !c.stale).map(c => c.ip));
		const rates = s.rates || new Map();
		const client = (c, unplaced = false) => {
			const { label, detail, host, kind } = clientText(c);
			const brand = recognition.mark(c);
			const art = data.artName(kind, c, brand?.key);
			const ip = o.ip && c.ip && !label.includes(c.ip) && (c.online || !activeIPs.has(c.ip)) ? c.ip : '';
			const status = c.stale ? _('Offline · Saved device') : !c.online ? _('Offline') : unplaced ? _('Location unknown') : '';
			const rows = [ detail, ip && !c.online ? `${_('Last IP')}: ${ip}` : ip, status || csub(c) ].filter(Boolean);
			return {
				id: c.mac, glyph: art ? `p-${art}` : `d-${kind}`, img: data.devImage(c.dev, G * 2)?.src, label, rows,
				mark: (!art || art == 'unknown') && (c.model || c.vendor) && !c.ident?.identity_conflict ? recognition.device(c, null, G) : null,
				artMark: art && brand ? data.artMark(art, brand) : null,
				sub: rows.join(' · '), info: [host !== label && host, c.mac].filter(Boolean).join(' · '),
				href: L.url('admin/clients') + `#client=${c.mac}`, off: !c.online, rate: rates.get(c.mac)
			};
		};
		/* Device Status › Offline keeps only what is offline */
		const offline = !infra && o.offline;
		const pending = !infra && o.pending && !!apModule;
		const keep = (c) => !pending && !s.managed.has(upper(c.mac)) && (!offline || !c.online);

		/* the WAN port is the uplink, drawn as the line above the router: it
		   is a node under it only when it is repurposed as a LAN port (a
		   member of the LAN bridge) */
		const brPorts = vui.fromSnap(s)?.bridge.ports || [];
		const isUplink = (p) => (p.role == 'wan' || p.device == s.uplink?.port) && brPorts.indexOf(p.device) < 0;
		const wanPort = s.ports.filter(isUplink)[0];

		const ports = s.ports.filter((p) => !isUplink(p)).filter((p) => (o.idle || infra || offline || p.up) && (!offline || !p.up || p.clients.some(keep))).map((p) => ({
			id: `port:${p.device}`, glyph: 'i-ethernet-port', label: p.label, sub: o.speed ? sp(p) : '', small: true,
			href: L.url('admin/ports') + `#port=${p.device}`, off: !p.up, rate: rates.get(`port:${p.device}`),
			children: showClients ? p.clients.filter((c) => !c.gateway && !c.wireless && keep(c)).map(c => client(c)) : []
		}));

		const radios = s.radios.filter((r) => o.idle || !r.disabled).map((r) => ({
			id: `radio:${r.name}`, glyph: r.disabled ? 'i-wifi-off' : 'i-wifi', label: r.band, sub: r.disabled ? _('Disabled') : `${_('Ch.')} ${r.channel ?? '?'}`, small: true,
			href: L.url('admin/network/wireless'), off: r.disabled,
			children: showClients ? s.clients.filter((c) => c.wireless && c.wireless.iface.radio === r && keep(c)).map(c => client(c)) : []
		}));

		/* An address without a current port or association is not a wired link. */
		const placed = new Set(ports.concat(radios).flatMap(n => n.children.map(k => k.id)));
		const loose = showClients ? s.clients.filter(c => keep(c) && !c.gateway && !placed.has(c.mac) &&
			(c.online || offline)).map(c => ({ ...client(c, true), logical: true })) : [];

		/* Only a unique local bridge observation identifies a router port.
		   An AP's own uplink device is not a port on this router. */
		const aps = [];
		const apNodes = new Map();
		for (const ap of s.aps) {
			if ((offline && ap.online) || (pending && !ap.pending)) continue;
			const observed = ap.online && apPort(s.ports, ap);
			const port = observed && ports.find((p) => p.id == `port:${observed.device}`);
			const local = s.local.get(ap.mac);
			const uplinkPeer = ap.uplink?.confirmed ? upper(ap.uplink.peer) : '';
			const mesh = ap.online && !port && s.wifaces?.find(w => w.mode === 'mesh' && w.up &&
				(w.ifname === local?.port || (w.ifname && w.ifname === local?.wireless?.iface?.ifname) ||
				 (ap.uplink?.kind === 'mesh' && uplinkPeer && upper(s.devices?.[w.ifname]?.mac) === uplinkPeer)));
			const radio = mesh && radios.find(r => r.id === `radio:${mesh.radio.name}`);
			const path = port || radio;
			const peer = ap.uplink?.confirmed ? ap.uplink.device : null;
			/* the controller cannot reach it, but it still answers on the LAN */
			const quiet = !ap.online && !ap.pending && ap.error && (local?.seen || local?.wireless);
			const node = {
				id: `ap:${ap.id}`, glyph: 'd-ap', label: ap.name || ap.mac || ap.id,
				sub: ap.pending ? _('Pending adoption') : ap.online ? (peer ? `${_('Uplink')}: ${peer}` : _('Access Point')) : quiet ? _('Not reporting') : _('Offline'), off: !ap.online,
				logical: !path, mesh: !!radio, link: port ? _('Bridge path') : radio ? `${_('Mesh')} · ${mesh.ifname}` : _('Controller (logical)'),
				href: L.url('admin/settings/accesspoints'),
				children: showClients ? ap.clients.map((station) => {
					const c = s.local.get(station.mac);
					const node = client({
						kind: 'generic', ...c, mac: station.mac, online: true, stale: false,
						name: c?.name || station.name, ip: c?.stale ? '' : c?.ip,
						display: c?.stale && c.display === c.ip ? station.name || station.mac : c?.display || station.name || station.mac, signal: station.signal,
						wireless: { iface: { ssid: station.ssid, radio: { channel: station.channel } } }
					});
					if (!c) node.href = L.url('admin/settings/accesspoints');
					return node;
				}) : []
			};
			apNodes.set(String(ap.id), { node, home: path ? path.children : aps, parent: ap.parent, via: ap.via, mesh: ap.mesh, meshSignal: ap.meshSignal });
		}
		/* an AP that connects through another AP hangs under it */
		for (const r of apNodes.values()) {
			const parent = r.parent != null && apNodes.get(r.parent);
			if (parent) {
				const link = r.mesh && o.signal && r.meshSignal != null ? `${r.via} · ${r.meshSignal} dBm` : r.via;
				Object.assign(r.node, { logical: false, mesh: !!r.mesh, link });
				parent.node.children.push(r.node);
			}
			else r.home.push(r.node);
		}

		const self = {
			id: 'self', glyph: 'd-gateway', label: b.hostname || '?', sub: o.ip ? (lanIp || '') : '', big: true,
			href: L.url('admin/devices') + '#device=self',
			children: ports.concat(radios, loose, aps), rate: rates.get('up')
		};
		/* a port with one device carries that device's traffic; a branch
		   without its own counter carries what its children do */
		ports.forEach((p) => { if (p.children.length == 1) p.children[0].rate ??= p.rate; });
		const sum = (n) => {
			const kids = (n.children || []).map(sum);
			if (n.rate == null && kids.some((v) => v > 0)) n.rate = kids.reduce((a, v) => a + v, 0);
			return n.rate || 0;
		};
		self.children.forEach(sum);

		const u = s.uplink;
		const up = gw ? {
			id: 'gw', glyph: 'd-router', label: gw.display, sub: _('Upstream gateway'),
			href: L.url('admin/clients') + `#client=${gw.mac}`,
			link: [ o.speed ? gw.via : '', o.speed ? gw.tech : '', o.traffic ? this.uplinkRate(gw) : '' ].filter(Boolean).join(' · '),
			children: [ self ], rate: self.rate
		} : null;

		/* a WAN uplink: the router hangs straight off the Internet, over the active uplink */
		if (!up && u && u.kind != 'lan')
			self.link = [ u.kind == 'wifi' ? _('WiFi') : u.kind == 'repeater' ? _('WiFi Repeater') : _('WAN'), u.proto == 'pppoe' ? 'PPPoE' : '',
				u.vlan ? `VLAN ${u.vlan}` : '', u.kind == 'wifi' || u.kind == 'repeater' ? u.wifi?.ssid : '',
				o.traffic ? this.uplinkRate(u) : '' ].filter(Boolean).join(' · ');
		/* the speed the WAN port linked at, beside the router */
		if (o.speed && wanPort?.up && wanPort.speed && (!u || u.kind == 'wan' || up))
			self.speed = sp(wanPort);

		/* the ISP (cortex.isp): its logo from ui.com by AS number, and its
		   name, in place of the cloud and "Internet" */
		const isp = this.isp?.enabled && this.isp.name ? this.isp : null;

		return { id: 'net', glyph: 'd-cloud', label: isp ? isp.name : _('Internet'), img: data.ispLogo(isp?.asn),
			sub: s.bridge && (!u || u.kind == 'lan') ? _('Bridge mode: %s').format(data.bridgeText(s.bridge)) : u?.kind == 'wifi' ? _('via WiFi') : u?.kind == 'repeater' ? _('via WiFi repeater') : u?.kind == 'lan' ? _('via LAN gateway') : '',
			children: [ up || self ] };
	},

	/* Show Internet Traffic: the live rate on the switch port the upstream
	   gateway is behind (what the port receives is the download). */
	uplinkRate(gw) {
		const dev = gw.device || gw.port;
		const p = this.snap.ports.find(x => x.device === dev);
		const sample = this.liveSample, pair = sample?.d?.[dev];
		const st = this.snap.devices?.[dev]?.stats || p?.stats;
		const [rx, tx] = pair || [st?.rx_bytes, st?.tx_bytes];
		const now = pair ? sample.t : (this.snap.sampleTime ??= Date.now());
		if (!dev || ![rx, tx, now].every(Number.isFinite)) return _('Traffic unavailable');
		const prev = this.upPrev;
		if (prev?.dev !== dev || now < prev.t || rx < prev.rx || tx < prev.tx || now - prev.t > 30000)
			this.upRate = null;
		else if (now > prev.t)
			this.upRate = [rx - prev.rx, tx - prev.tx].map(v => v * 8000 / (now - prev.t));
		this.upPrev = { dev, t: now, rx, tx };

		return this.upRate ? `↓ ${data.fmtRate(this.upRate[0])} ↑ ${data.fmtRate(this.upRate[1])}` : _('Measuring…');
	},

	/* Tidy layout: leaves get equal slots, parents centre over children. */
	layout(node, depth, x0) {
		const kids = this.folded[node.id] ? [] : (node.children || []);

		node.depth = depth;
		node.shown = kids;

		if (!kids.length) {
			node.x = x0 + LEAF_W / 2;
			return x0 + LEAF_W;
		}

		let x = x0;
		kids.forEach((k) => { x = this.layout(k, depth + 1, x); });
		node.x = (kids[0].x + kids[kids.length - 1].x) / 2;

		return x;
	},

	draw() {
		const root = this.tree();
		const width = this.layout(root, 0, 0);
		const g = this.layer;
		const el = cui.svgEl;
		const links = el('g', { 'class': 'u-topo-links' });
		const nodes = el('g');

		this.size = [ width, 0 ];

		const walk = (n) => {
			const y = n.depth * LEVEL_H;
			const gs = n.big ? 48 : n.small ? 28 : G;
			const a = el(n.href ? 'a' : 'g', { 'class': `u-tnode${n.off ? ' off' : ''}` });
			if (n.href)
				a.setAttribute('href', n.href);
			const title = el('title');
			title.textContent = [ n.label, n.sub, n.info, n.link, n.off && !n.rows ? _('Unavailable') : '' ].filter(Boolean).join(' · ');
			a.appendChild(title);
			const icon = el('svg', { 'class': 'cx-icon u-tnode-g', 'x': n.x - gs / 2, 'y': y + (G - gs) / 2, 'width': gs, 'height': gs, 'viewBox': '0 0 24 24' });

			icon.appendChild(el('use', { 'href': sprite(n.glyph) }));
			if (n.artMark) icon.appendChild(n.artMark);
			a.appendChild(el('rect', { 'class': 'u-tnode-hit', 'x': n.x - LEAF_W / 2 + 8, 'y': y - 4, 'width': LEAF_W - 16, 'height': G + (n.rows ? 68 : 40), 'rx': 6 }));
			a.appendChild(icon);

			/* the device image from ui.com (for 2x) in the glyph's box; the
			   glyph stays hidden behind it until the image fails */
			if (n.img) {
				const im = el('image', { 'class': 'u-tnode-img', 'x': n.x - gs / 2, 'y': y + (G - gs) / 2, 'width': gs, 'height': gs,
					'href': n.img, 'preserveAspectRatio': 'xMidYMid meet' });

				icon.style.visibility = 'hidden';
				im.addEventListener('error', () => { im.remove(); icon.style.visibility = ''; });
				a.appendChild(im);
			}
			else if (n.mark) {
				const mark = el('foreignObject', { x: n.x - G / 2, y, width: G, height: G });
				mark.appendChild(n.mark);
				icon.style.visibility = 'hidden';
				a.appendChild(mark);
			}
			if (n.off)
				a.appendChild(el('circle', { 'class': 'u-tnode-unavailable', 'cx': n.x + gs / 2, 'cy': y + (G - gs) / 2 + 3, 'r': 4 }));
			/* beside the icon: the router's WAN link speed */
			if (n.speed) {
				const sp = el('text', { 'x': n.x + gs / 2 + 10, 'y': y + G / 2 + 4, 'class': 'u-tnode-s', 'style': 'text-anchor:start' });
				sp.textContent = n.speed;
				a.appendChild(sp);
			}

			/* Bound every line to its leaf, including wide glyphs and IPv6.
			   Keep the complete text in the SVG title. */
			const labels = el('foreignObject', { x: n.x - LEAF_W / 2 + 4, y: y + G + 4,
				width: LEAF_W - 8, height: n.rows ? 60 : 30 });
			labels.appendChild(E('div', { 'class': 'u-tnode-lines' },
				[n.label, ...(n.rows || [n.sub])].filter(Boolean).map(line => E('div', {}, [line]))));
			a.appendChild(labels);

			nodes.appendChild(a);

			const all = n.children || [];

			if (!all.length)
				return;

			const jy = y + G + 48;
			const by = (n.depth + 1) * LEVEL_H - 8;

			/* moving dashes show traffic on a link; their speed follows its rate */
			const flow = (p, rate) => {
				const d = this.flow(rate);
				if (d) { p.classList.add('u-flow'); p.style.animationDuration = `${d}s`; }
				return p;
			};
			links.appendChild(flow(el('path', { 'd': `M${n.x},${y + G + (n.sub ? 36 : 22)}V${jy}` }),
				n.shown.reduce((sum, k) => sum + (k.logical ? 0 : k.rate || 0), 0)));

			n.shown.forEach((k) => {
				const path = el('path', { 'd': `M${n.x},${jy}H${k.x}V${by}` });
				if (k.logical) path.setAttribute('stroke-dasharray', '2 5');
				else {
					if (k.mesh) path.setAttribute('stroke-dasharray', '6 4');
					flow(path, k.rate);
				}
				links.appendChild(path);

				if (k.link) {
					const lt = el('text', { 'x': k.x + 6, 'y': (jy + by) / 2 + 10, 'class': 'u-tnode-s u-tlink-l' });
					lt.textContent = k.link;
					nodes.appendChild(lt);
				}

				walk(k);
			});

			/* Junction: folds or unfolds the branch. */
			const folded = !!this.folded[n.id];
			const j = el('g', { 'class': 'u-junc', 'role': 'button', 'tabindex': '0', 'data-branch': n.id,
				'aria-expanded': String(!folded), 'aria-label': (folded ? _('Expand %s') : _('Collapse %s')).format(n.label) });
			const txt = el('text', { 'x': n.x, 'y': jy + 4 });

			j.appendChild(el('circle', { 'cx': n.x, 'cy': jy, 'r': 22, 'class': 'u-junc-hit' }));
			j.appendChild(el('circle', { 'cx': n.x, 'cy': jy, 'r': 10, 'class': 'u-junc-dot' }));
			txt.textContent = folded ? `+${all.length}` : '−';
			j.appendChild(txt);
			const toggle = (byKeyboard) => {
				if (folded) delete this.folded[n.id]; else this.folded[n.id] = true;
				cui.store('cortex.topo.folded', this.folded);
				this.draw();
				if (byKeyboard)
					this.layer.querySelector(`[data-branch="${CSS.escape(n.id)}"]`)?.focus();
			};
			j.addEventListener('click', () => toggle(false));
			j.addEventListener('keydown', (ev) => {
				if (ev.key === 'Enter' || ev.key === ' ') {
					ev.preventDefault();
					toggle(true);
				}
			});
			nodes.appendChild(j);
		};

		walk(root);
		dom.content(g, [ links, nodes ]);

		const depth = (n) => 1 + Math.max(0, ...(n.shown || []).map(depth));
		this.size[1] = depth(root) * LEVEL_H;
		this.apply();
	},

	/* Fill the window below whatever banners sit above the canvas. */
	size_() {
		const top = this.canvas.getBoundingClientRect().top + window.scrollY;

		if (top > 0)
			this.canvas.style.height = `${Math.max(360, window.innerHeight - top - 12)}px`;
	},

	apply() {
		const v = this.view;

		this.layer.setAttribute('transform', `translate(${v.x.toFixed(1)},${v.y.toFixed(1)}) scale(${v.k.toFixed(3)})`);
	},

	fit() {
		const r = this.canvas.getBoundingClientRect();
		const [ w, h ] = this.size;

		if (!r.width)
			return;

		this.center(Math.max(0.3, Math.min(1.2, (r.width - 48) / w, (r.height - 48) / h)));
	},

	center(k) {
		const r = this.canvas.getBoundingClientRect();
		const [ w, h ] = this.size;
		this.view = { k: k, x: (r.width - w * k) / 2, y: Math.max(24, (r.height - h * k) / 2) };
		this.apply();
	},

	zoom(f, cx, cy) {
		const r = this.canvas.getBoundingClientRect();
		const v = this.view;
		const k = Math.max(0.3, Math.min(3, v.k * f));

		cx = cx ?? r.width / 2;
		cy = cy ?? r.height / 2;
		this.view = { k: k, x: cx - (cx - v.x) * k / v.k, y: cy - (cy - v.y) * k / v.k };
		this.apply();
	},

	bindPan() {
		let drag = null;

		this.svg.addEventListener('pointerdown', (ev) => {
			/* Navigation Mode: the pointer selects, the hand pans */
			if (ev.target.closest('a, .u-junc') || this.opts.mode == 'pointer')
				return;

			drag = { x: ev.clientX, y: ev.clientY, vx: this.view.x, vy: this.view.y };
			this.svg.setPointerCapture(ev.pointerId);
			this.svg.classList.add('grab');
		});
		this.svg.addEventListener('pointermove', (ev) => {
			if (!drag)
				return;

			this.view.x = drag.vx + ev.clientX - drag.x;
			this.view.y = drag.vy + ev.clientY - drag.y;
			this.apply();
		});
		for (const event of [ 'pointerup', 'pointercancel', 'lostpointercapture' ])
			this.svg.addEventListener(event, () => { drag = null; this.svg.classList.remove('grab'); });
		this.svg.addEventListener('wheel', (ev) => {
			const r = this.canvas.getBoundingClientRect();

			ev.preventDefault();
			this.zoom(ev.deltaY < 0 ? 1.1 : 0.9, ev.clientX - r.left, ev.clientY - r.top);
		}, { passive: false });
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
