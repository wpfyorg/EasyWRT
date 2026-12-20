'use strict';
'require view';
'require dom';
'require uci';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.vlanui as vui';
'require cortex.wan as wan';
'require cortex.wanform as wanform';
'require cortex.speedtest as speedtest';
'require cortex.latency as latency';
'require cortex.chart as chart';
'require cortex.wifiwan as wifiwan';
'require cortex.wifiwanui as wwui';
'require cortex.repeater as repeater';
'require cortex.repeaterui as rpui';
'require cortex.chanai as chanai';
'require cortex.ui as cui';
'require ui';
'require rpc';

/*
 * Settings > Internet: WAN connections (DHCP, static, PPPoE) on a port of
 * this router, optionally VLAN-tagged, plus latency and speed tests.
 * Licensed to the public under the Apache License 2.0.
 */

/* the protocols the editor manages and their short names: cortex/set.js */
const TYPE = set.PROTO_LABEL;
const EDITABLE = set.EDITABLE_PROTO;
const callIspWans = rpc.declare({ object: 'cortex.isp', method: 'wans', params: [ 'interfaces' ], expect: { wans: {} } });


return view.extend({
	load() {
		return Promise.all([ set.useStyles(), uci.load([ 'network', 'firewall', 'system', 'dhcp' ])
			/* no wireless config on a router without radios */
			.then(() => set.quiet(uci.load('wireless'), null)).then(() => wanform.load()), set.ifaces(), set.ports(), data.load(),
			speedtest.schedule(), speedtest.history(20), latency.status(), data.isp(null) ]);
	},

	render([ , , ifaces, ports, snap, sched, hist, lat, isp ]) {
		this.isp = isp;
		const speed = location.hash == '#speedtest';
		const latHash = location.hash == '#latency';

		this.lat = lat;
		this.sched = sched;
		this.hist = hist || [];
		this.live = {};
		ifaces.forEach((i) => this.live[i.interface] = i);
		this.ports = ports.map((p) => p.device).filter(Boolean);
		this.snap = snap;
		this.root = E('div', { 'class': 'u-set' });
		if (location.hash == '#new') this.edit(null);
		else if (location.hash == '#wifi') { this.list(); repeater.find() ? this.editWifi(repeater.find(), true) : this.editWifi(wifiwan.uplink()); }
		else this.list();

		if (speed || latHash)
			requestAnimationFrame(() => document.getElementById(speed ? 'u-speedtest' : 'u-latency')?.scrollIntoView());

		return this.root;
	},

	wanZone: () => wan.wanZone(),
	wans: () => wan.wans(),
	bridge: () => wan.bridge(),

	/*
	 * Peak utilization: the highest 5-minute throughput of the last day
	 * (collectd's MAX archive of the WAN's device) against the line's
	 * capacity, download / upload. Capacity: the Smart Queues rates when a
	 * queue is on for this WAN, else the newest speed test that went out
	 * through it (older results without an interface count for the
	 * uplink); without either the cell shows the peak rate itself and says
	 * why. Filled in once the RRD is read.
	 */
	peakUtil(s) {
		const i = this.live[s['.name']];
		const host = this.snap?.board?.hostname;
		const dev = i?.l3_device || i?.device;

		if (!i?.up || !dev || !host)
			return null;

		const q = uci.sections('sqm', 'queue').filter((x) => x.enabled == '1' && [ dev, i.device, s['.name'] ].indexOf(x.interface) >= 0)[0];
		const mine = (r) => r.iface ? [ dev, i.device ].indexOf(r.iface) >= 0 : this.isUplink(s['.name']);
		const t = (this.hist || []).filter((r) => r.down > 0 && r.up > 0 && mine(r)).sort((a, b) => b.time - a.time)[0];
		/* Mbit/s */
		const cap = q && +q.download && +q.upload ? { down: +q.download / 1000, up: +q.upload / 1000, src: _('Smart Queues rates') }
			: t ? { down: +t.down, up: +t.up, src: _('speed test of %s').format(new Date(t.time * 1000).toLocaleString()) } : null;
		const cell = E('span', {}, [ '-' ]);

		chart.rrd(data.rrdPath(host, dev), '1d', 'MAX').then((r) => {
			/* if_octets: rx, tx bytes/s; the WAN's rx is the download */
			const peak = (k) => Math.max(0, ...((r?.cols?.[k] || []).filter((v) => v != null))) * 8 / 1e6;
			const d = peak(0), u = peak(1);

			if (!r || (!d && !u))
				return cell.dataset.tip = _('No peak-rate history yet; it starts after a few minutes.');
			if (!cap) {
				cell.dataset.tip = _('Peak in the last day: ↓ %s, ↑ %s Mbit/s. Run a speed test through this WAN (or set Smart Queues rates) to see it against the line capacity.').format(d.toFixed(1), u.toFixed(1));
				return dom.content(cell, `${data.fmtMbit(d)} / ${data.fmtMbit(u)}`);
			}

			const pct = (v, c) => `${Math.round(v / c * 100)}%`;
			const hi = Math.max(d / cap.down, u / cap.up) >= 1;

			cell.className = hi ? 'u-dwarn' : '';
			cell.dataset.tip = _('Peak in the last day: ↓ %s, ↑ %s Mbit/s, against ↓ %s, ↑ %s Mbit/s (%s)').format(d.toFixed(1), u.toFixed(1), cap.down.toFixed(0), cap.up.toFixed(0), cap.src);
			dom.content(cell, `${pct(d, cap.down)} / ${pct(u, cap.up)}`);
		});

		return cell;
	},

	/* is interface n (or its DHCPv6 child) the router's default route */
	isUplink(n) {
		const cur = this.snap?.uplink?.iface?.interface;

		return !!cur && (n == cur || `${n}_6` == cur);
	},

	/*
	 * The ISP of a WAN row: the uplink's from cortex.isp status (the
	 * dashboard's), another WAN's looked up through its own device
	 * (cortex.isp wans, filled in when it answers), else that of a WAN on
	 * the same port (a provider's IPTV VLAN next to its Internet
	 * one, which may not reach the Internet itself).
	 */
	ispOf(s, sibling) {
		const n = s['.name'];

		if (!this.live[n]?.up || !this.isp?.enabled)
			return null;
		if (this.isUplink(n) && this.isp.name)
			return this.isp;

		const w = [ n, `${n}_6`, `${n}6` ].map((x) => this.ispW?.[x]).filter((x) => x?.name)[0];

		if (w || sibling)
			return w || null;

		const port = wan.baseDev(s.device).split('.')[0];

		return port ? this.wans().filter((x) => x['.name'] != n && wan.baseDev(x.device).split('.')[0] == port)
			.map((x) => this.ispOf(x, true)).filter(Boolean)[0] || null : null;
	},

	ispCell(s) {
		if (!this.live[s['.name']]?.up || !this.isp?.enabled)
			return null;

		const cell = E('span', { 'class': 'u-isp' });
		const fill = () => {
			const isp = this.ispOf(s);

			if (!isp)
				return dom.content(cell, '-');

			cell.dataset.tip = `AS${+isp.asn}`;
			dom.content(cell, [ isp.name ]);
		};

		fill();
		/* the other WANs: asked once per page (every cell is filled at each
		 * answer); a lookup still running is asked again a little later */
		if (!this.isUplink(s['.name'])) {
			(this.ispFills ??= []).push(fill);
			if (!this.ispP) {
				const names = this.wans().map((x) => x['.name']).flatMap((x) => [ x, `${x}_6`, `${x}6` ]);
				const ask = () => L.resolveDefault(callIspWans(names), null).then((w) => {
					if (w) this.ispW = w;
					this.ispFills.forEach((f) => f());
					return w;
				});

				this.ispP = ask().then((w) => Object.values(w || {}).some((x) => x.pending) ? new Promise((ok) => setTimeout(ok, 12000)).then(ask) : null);
			}
		}

		return cell;
	},

	list() {
		history.replaceState(null, '', location.pathname);
		const wans = this.wans();
		const gw = this.snap?.uplink;
		const lat = (s) => {
			const n = s['.name'];

			if (!this.live[n]?.up)
				return null;
			if (this.isUplink(n)) {
				const t = this.lat?.targets?.filter((x) => x.enabled !== false && x.current != null)[0];

				return t ? `${Math.round(t.current)} ms` : null;
			}

			return null;
		};
		const cols = [
			[ _('ISP'), (s) => this.ispCell(s) ],
			[ _('Name'), (s) => {
				const st = this.live[s['.name']];
				const el = set.status(st?.up, data.netLabel(s['.name']));
				const why = wan.downWhy(st);

				if (why) { el.append(E('span', { 'class': 'u-muted' }, [ ` · ${why[0]}` ])); el.dataset.tip = why[1]; }
				return el;
			} ],
			[ _('Interface'), (s) => TYPE[s.proto] || s.proto ],
			[ _('IPv4 Address'), (s) => (this.live[s['.name']]?.['ipv4-address'] || []).map((a) => a.address)[0] ],
			[ _('IPv6 Address'), (s) => {
				const n = s['.name'], ifs = [ this.live[`${n}6`], this.live[`${n}_6`], this.live[n] ].filter(Boolean);
				const a = ifs.flatMap((i) => i['ipv6-address'] || []).filter((x) => !data.isLinkLocal(x.address))[0];
				const p = ifs.flatMap((i) => i['ipv6-prefix'] || [])[0];

				return a ? a.address : p ? `${p.address}/${p.mask}` : (ifs.flatMap((i) => i['ipv6-address'] || [])[0] || {}).address;
			} ],
			[ _('Port'), (s) => {
				const [ dev, vid ] = wan.baseDev(s.device).split('.');
				const u = wifiwan.uplink(s['.name']);

				return u ? `${_('WiFi')} · ${data.BAND[data.bandOf(uci.get('wireless', u.radio))] || u.radio}` :
					dev ? `${wanform.portLabel(dev)}${vid ? ` · VLAN ${vid}` : ''}` : null;
			} ],
			[ _('Uptime'), (s) => this.live[s['.name']]?.uptime ? data.fmtDuration(this.live[s['.name']].uptime) : null ],
			[ _('Peak Util.'), (s) => this.peakUtil(s) ],
			[ _('Latency'), lat ]
		];
		const wanOf = (dev) => wans.filter((s) => wan.baseDev(s.device).split('.')[0] == dev).map((s) => data.netLabel(s['.name']));
		const portRows = (this.snap?.ports || []);
		const advanced = this.advanced ??= !!(this.sched || this.lat || location.hash);
		const adv = E('div', { 'class': 'u-it-adv', 'hidden': advanced ? null : '' }, [
			/* speed test (package cortex-speedtest): only when it is installed */
			this.sched ? E('div', { 'id': 'u-speedtest' }, set.box(_('Speed Test'), 'gauge',
				speedtest.settings(set, this.sched, this.hist, () => ui.changes.init()), null, 'internet-speedtest')) : '',
			/* internet latency targets (package cortex-latency): applied at once, no Save & Apply */
			this.lat ? E('div', { 'id': 'u-latency' }, set.box(_('Internet Latency'), 'activity',
				latency.settings(set, this.lat), [ [ _('Dashboard'), L.url('admin/dashboard') ] ], 'internet-latency')) : '',
			set.links([ [ _('Interfaces (LuCI)'), L.url('admin/network/network') ], [ _('Diagnostics (LuCI)'), L.url('admin/network/diagnostics') ] ])
		]);
		const fold = E('button', { 'type': 'button', 'class': 'u-fold', 'aria-expanded': String(advanced), 'click': (ev) => {
			this.advanced = adv.hidden;
			adv.hidden = !adv.hidden;
			ev.currentTarget.setAttribute('aria-expanded', String(!adv.hidden));
		} }, [ _('Advanced'), data.icon('chevron-down') ]);
		const fc = E('span', { 'class': 'u-it-fc' }, [ '…' ]);

		/* Flow Control: Ethernet pause-frame negotiation, read from the WAN-capable ports */
		Promise.all(portRows.map((p) => data.devStatus(p.device))).then((all) => {
			const known = all.filter((d) => d?.['flow-control']);
			const on = known.filter((d) => d['flow-control'].autoneg).length;

			dom.content(fc, [ E('input', { 'type': 'checkbox', 'disabled': '', 'checked': known.length && on == known.length ? '' : null,
				'aria-label': _('Flow Control') }), ' ', E('span', { 'class': 'u-muted' }, [ known.length ?
				_('Pause frames are negotiated by the port hardware (%d of %d ports).').format(on, known.length) : _('Not reported by the ports.') ]) ]);
		});

		const rp = repeater.find();

		dom.content(this.root, [
			/* the WiFi repeater: not a WAN, so above the WAN list */
			rp ? rpui.box(rp, Object.values(this.live), () => this.editWifi(rp, true)) : rpui.pending(wifiwan.uplink(), Object.values(this.live)),
			...wwui.clashBoxes(Object.values(this.live)),
			set.box(null, null, set.table(cols, wans, (s) => this.edit(s)), [ [ _('Create New'), () => this.edit(null) ] ]),
			E('div', { 'class': 'u-it-ports' }, [
				set.table([
					[ _('Port'), (p) => p.label ],
					[ _('WAN Assignment'), (p) => wanOf(p.device).join(', ') || null ],
					[ _('Speed'), (p) => p.up ? data.linkSpeed(p.speed) : null ],
					[ _('Connection'), (p) => p.up ? _('Connected') : _('Not Connected') ]
				], portRows),
				E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ _('Flow Control') ]), fc ]),
				this.sched ? E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ _('Automatic Speed Test') ]),
					E('span', { 'class': 'u-muted' }, [ this.sched.enabled ? _('Scheduled. Change it under Advanced › Speed Test.') : _('Off. Turn it on under Advanced › Speed Test.') ]) ]) : ''
			]),
			wans.length || rp ? '' : set.info([ _('No Internet connection is configured on this router.'),
				gw ? _('It reaches the Internet through %s on %s.').format(gw.gateway, data.netLabel(gw.iface.interface)) : '' ].filter(Boolean).join(' ')),
			fold,
			adv
		]);
	},

	edit(s) {
		const n = s ? s['.name'] : null;

		if (n && wifiwan.isUplink(n))
			return this.editWifi(wifiwan.uplink(n));

		if (s && EDITABLE.indexOf(s.proto) < 0) {
			cui.drawer(data.netLabel(n), () => E('div', {}, [
				set.info(_('The %s connection uses %s. Manage it in the full interface settings.').format(data.netLabel(n), TYPE[s.proto] || s.proto)),
				set.links([ [ _('Interface settings'), L.url('admin/network/network') ] ])
			]));
			return;
		}

		const port = wan.baseDev(s?.device).split('.')[0];
		const br = L.toArray(this.bridge()?.ports);
		const ports = new Set(this.ports);
		if (port) ports.add(port);

		const { form: f, before } = wanform.build(s, {
			ports, br: br.length > 0,
			/* the newest speed test, for the Smart Queues rates */
			speed: (this.hist || []).filter((r) => r.down > 0 && r.up > 0).sort((a, b) => b.time - a.time)[0],
			up: (p) => this.snap?.ports?.find((x) => x.device === p)?.up,
			guarded: (p) => p && p !== port ? vui.wanGuard(this.snap, p) : null
		});

		if (n) {
			let gone = false;	/* only a removal changes the list behind the drawer */

			cui.drawer(data.netLabel(n), (close) => set.editor({
				form: f,
				back: () => { close(); if (gone) this.list(); },
				saved: () => { close(); this.list(); },
				save: (v) => this.save(n, v, before),
				remove: () => { gone = true; return this.remove(n); },
				removeLabel: _('Remove Connection'),
				removeText: _('Remove the Internet connection %s?').format(data.netLabel(n))
			}));
			return;
		}

		this.newPage('port', set.editor({
			creating: true,
			setup: true,
			applyLabel: _('Create Connection'),
			note: _('If applying this connection cuts off access to the router, it rolls the changes back.'),
			form: f,
			back: () => this.list(),
			save: (v) => this.save(null, v, before)
		}));
	},

	/*
	 * Create an Ethernet or WiFi connection. WiFi is offered
	 * when the router has a radio; one WiFi connection per router.
	 */
	newPage(kind, body) {
		const radios = wifiwan.radios().length > 0;
		const up = wifiwan.uplink() || repeater.find();
		const k = new set.Form();

		k.cards('kind', _('Connect Through'), kind, [
			[ 'port', _('A port'), _('A cable to a modem or ONT'), 'cable' ],
			[ 'wifi', _('WiFi'), up ? _('Already set up: %s').format(up.s.ssid || data.netLabel(up.net)) : radios ? _('Join another WiFi network') : _('This router has no WiFi radio'), 'wifi', !radios || !!up ]
		]);
		k.node.addEventListener('cortex-form-change', () => {
			const v = k.values().kind;

			if (v != kind) v == 'wifi' ? this.editWifi(null) : this.edit(null);
		});

		dom.content(this.root, E('div', { 'class': 'u-editor u-setup-editor' }, [
			E('div', { 'class': 'u-ehead' }, [
				E('button', { 'type': 'button', 'class': 'u-back', 'click': () => this.list(), 'aria-label': _('Back') }, [ data.icon('chevron-left') ]),
				E('h2', {}, [ _('Set Up Internet') ])
			]),
			k.node,
			body
		]));
	},

	/* the WiFi connection: uplink u in the drawer (rep: u is the repeater,
	   repeater.find()), or a new one on the page */
	editWifi(u, rep) {
		const devs = wifiwan.radios();

		if (!devs.length && !u)
			return this.newPage('wifi', wwui.noRadios());

		return Promise.all([ set.radios(), chanai.status(), Promise.all(devs.map((d) => set.freqs(d.name))) ]).then(([ rinfo, ai, fl ]) => {
			const freqs = {};

			devs.forEach((d, i) => freqs[d.name] = fl[i] || []);

			const { form: f, save } = wwui.build(u, { rinfo, ai, freqs, repeater: !!rep,
				extend: () => rpui.extend(u, Object.values(this.live)) });

			/* a repeater is stopped or removed from its box (repeaterui.undo()),
			   which picks the apply that keeps the router reachable */
			if (u && rep) {
				cui.drawer(_('WiFi Repeater'), (close) => set.editor({
					form: f,
					back: () => close(),
					saved: () => { close(); this.list(); },
					save: save
				}));
				return;
			}

			if (u) {
				let gone = false;

				cui.drawer(data.netLabel(u.net), (close) => set.editor({
					form: f,
					back: () => { close(); if (gone) this.list(); },
					saved: () => { close(); this.list(); },
					save: save,
					remove: () => { gone = true; wanform.removeExtras(u.net); wifiwan.remove(u); },
					removeLabel: _('Remove Connection'),
					removeText: _('Remove the WiFi Internet connection to %s? This router\'s own WiFi stays as it is.').format(u.s.ssid || data.netLabel(u.net))
				}));
				return;
			}

			this.newPage('wifi', set.editor({
				creating: true,
				setup: true,
				applyLabel: _('Connect'),
				note: _('Set this up over a cable or the other band: applying restarts the WiFi on the band you pick. If this page then cannot reach the router, it goes back to the previous settings by itself after %d seconds.').format(L.env.apply_rollback || 90),
				form: f,
				back: () => this.list(),
				save: save
			}));
		});
	},

	save(n, v, before) {
		return wanform.save(n, v, this.ports, before);
	},

	remove(n) {
		wanform.removeExtras(n);
		return wan.remove(n, this.ports);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
