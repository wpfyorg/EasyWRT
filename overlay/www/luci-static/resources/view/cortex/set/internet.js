'use strict';
'require view';
'require dom';
'require uci';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.vlanui as vui';
'require cortex.wan as wan';
'require cortex.wanform as wanform';
'require cortex.chart as chart';
'require cortex.ui as cui';
'require ui';
'require rpc';
'require cortex.featureinstall as featureinstall';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

/*
 * Settings > Internet: WAN connections (DHCP, static, PPPoE) on a port of
 * this router, optionally VLAN-tagged, plus latency and speed tests.
 * Licensed to the public under the Apache License 2.0.
 */

/* the protocols the editor manages and their short names: cortex/set.js */
const TYPE = set.PROTO_LABEL;
const EDITABLE = set.EDITABLE_PROTO;
const callIspWans = rpc.declare({ object: 'cortex.isp', method: 'wans', params: [ 'interfaces' ], expect: { wans: {} } });
const callInventory = rpc.declare({ object: 'easywrt.addons', method: 'inventory', reject: true });

function getLoader() {
	if (typeof L != 'undefined' && L && typeof L.require == 'function') return L;
	if (typeof window != 'undefined' && window.L && typeof window.L.require == 'function') return window.L;
	return null;
}

function optionalModule(name, has, injected) {
	const L = getLoader();
	if (!L) return Promise.resolve(injected && has(injected) ? injected : null);
	let pending;
	try { pending = L.require(name); } catch (e) { return Promise.resolve(null); }
	return Promise.resolve(pending).catch(() => null).then((mod) => mod && has(mod) ? mod : null);
}

function loadSpeedtest() {
	const L = getLoader();
	if (!L) return Promise.resolve(null);
	let pending;
	try { pending = L.require('cortex.speedtest'); } catch (e) { return Promise.resolve(null); }
	return Promise.resolve(pending).catch(() => null).then((mod) => mod &&
		typeof mod.schedule == 'function' && typeof mod.history == 'function' && typeof mod.settings == 'function' ? mod : null);
}

async function routeAllowed(path) {
	if (typeof ui == 'undefined' || !ui.menu?.load) return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false;
	} catch (e) { return false; }
}

async function loadLatency() {
	return optionalModule('cortex.latency', (m) => typeof m.status == 'function' && typeof m.settings == 'function',
		typeof latency != 'undefined' ? latency : null);
}

async function loadMultiwan() {
	return optionalModule('cortex.multiwan', (m) => typeof m.status == 'function' && typeof m.settings == 'function',
		typeof multiwan != 'undefined' ? multiwan : null);
}

async function loadSqmAvailability() {
	if (typeof set.loadOpt != 'function') return true;
	try {
		const have = await set.loadOpt([ 'sqm' ]);
		return Array.isArray(have) && have.indexOf('sqm') >= 0;
	} catch (e) { return false; }
}

async function loadWifi() {
	const L = getLoader();
	if (!L) return null;
	const load = (name, has) => {
		let pending;
		try { pending = L.require(name); } catch (e) { return Promise.resolve(null); }
		return Promise.resolve(pending).catch(() => null).then((mod) => mod && has(mod) ? mod : null);
	};
	const [ wifiwan, wwui, repeater, rpui ] = await Promise.all([
		load('cortex.wifiwan', (m) => typeof m.radios == 'function' && typeof m.uplink == 'function' && typeof m.isUplink == 'function' && typeof m.remove == 'function'),
		load('cortex.wifiwanui', (m) => typeof m.build == 'function' && typeof m.clashBoxes == 'function' && typeof m.noRadios == 'function'),
		load('cortex.repeater', (m) => typeof m.find == 'function' && typeof m.available == 'function'),
		load('cortex.repeaterui', (m) => typeof m.box == 'function' && typeof m.pending == 'function' && typeof m.extend == 'function')
	]);
	if (!wifiwan || !wwui || !repeater || !rpui) return null;
	if (!(await routeAllowed([ 'admin', 'wifi' ]))) return null;
	return { wifiwan, wwui, repeater, rpui };
}


return view.extend({
	async load() {
		/* optional add-ons: absent or malformed helpers must not break Internet settings */
		const speedtest = loadSpeedtest();
		this.wifi = await loadWifi();
		this.latency = await loadLatency();
		this.multiwan = await loadMultiwan();
		this.sqmAvailable = await loadSqmAvailability();
		const inv = this.sqmAvailable ? null : await callInventory().catch(() => null);
		const sqmAddon = inv?.packages?.find((p) => p.id === 'sqm') || null;
		this.sqmInstalled = this.sqmAvailable ? true : inv ? !!sqmAddon?.installed : true;
		this.sqmMissing = !this.sqmAvailable && sqmAddon?.installed === true && Array.isArray(sqmAddon.missing) && sqmAddon.missing.includes('sqm-scripts');
		this.writable = typeof set.canWrite == 'function' ? (await set.canWrite([ 'admin', 'settings', 'internet' ])) !== false : true;
		const sqm = this.sqmAvailable;
		const wf = Promise.resolve().then(() => wanform.load()).then(() => {
			/* settings left behind by a removed sqm-scripts package cannot run a queue */
			if (sqm && wanform.sqm?.status?.installed === false) {
				this.sqmAvailable = false;
				this.sqmMissing = true;
			}
			if (!this.sqmAvailable && wanform.have) wanform.have.sqm = false;
		});
		const latP = this.latency ? Promise.resolve().then(() => this.latency.status()).catch(() => null) : Promise.resolve(null);
		const mwanP = this.multiwan ? Promise.resolve().then(() => this.multiwan.status()).catch(() => null) : Promise.resolve(null);

		return Promise.all([ set.useStyles(), uci.load([ 'network', 'firewall', 'system', 'dhcp' ])
			/* no wireless config when Wi-Fi management is not installed */
			.then(() => this.wifi ? set.quiet(uci.load('wireless'), null) : null).then(() => wf), set.ifaces(), set.ports(), data.load(false, { bandwidth: false }),
			speedtest.then((st) => st ? st.schedule() : null),
			speedtest.then((st) => st ? st.history(20) : null),
			latP, data.isp(null), speedtest, mwanP ]);
	},

	render([ , , ifaces, ports, snap, sched, hist, lat, isp, speedtest, mwan ]) {
		this.writable = this.writable !== false;
		this.isp = isp;
		this.speedtest = speedtest;
		this.mwan = mwan;
		const hash = location.hash;
		let target = null;
		if (hash === '#speedtest' && speedtest && sched) target = 'speedtest';
		else if (hash === '#latency' && this.latency && lat) target = 'latency';
		else if (hash === '#multiwan' && this.multiwan && mwan) target = 'multiwan';

		this.lat = lat;
		this.sched = sched;
		this.hist = hist || [];
		this.live = {};
		ifaces.forEach((i) => this.live[i.interface] = i);
		this.ports = ports.map((p) => p.device).filter(Boolean);
		this.snap = snap;
		this.advanced = !!target;
		this.root = E('div', { 'class': 'u-set' });
		if (!this.hashBound) {
			this.hashBound = true;
			window.addEventListener('hashchange', () => this.reveal());
		}
		if (this.writable && hash == '#new') this.edit(null);
		else if (this.writable && hash == '#wifi' && this.wifi) { this.list(); this.wifi.repeater.find() ? this.editWifi(this.wifi.repeater.find(), true) : this.editWifi(this.wifi.wifiwan.uplink()); }
		else this.list();

		if (target) this.show(target);

		return this.root;
	},

	show(target) {
		if (!this.adv) return;
		this.advanced = true;
		this.adv.hidden = false;
		this.fold?.setAttribute('aria-expanded', 'true');
		requestAnimationFrame(() => document.getElementById(target == 'speedtest' ? 'u-speedtest' : target == 'multiwan' ? 'u-multiwan' : 'u-latency')?.scrollIntoView({ block: 'start' }));
	},

	reveal() {
		let target = null;
		if (location.hash === '#speedtest' && this.speedtest && this.sched) target = 'speedtest';
		else if (location.hash === '#latency' && this.latency && this.lat) target = 'latency';
		else if (location.hash === '#multiwan' && this.multiwan && this.mwan) target = 'multiwan';
		if (!target) return;
		this.show(target);
		history.replaceState(null, '', location.pathname);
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

		const sqmOn = this.sqmAvailable !== false;
		const q = sqmOn ? uci.sections('sqm', 'queue').filter((x) => x.enabled == '1' && [ dev, i.device, s['.name'] ].indexOf(x.interface) >= 0)[0] : null;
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
				cell.dataset.tip = this.speedtest ?
					(sqmOn ? _('Peak in the last day: ↓ %s, ↑ %s Mbit/s. Run a speed test through this WAN (or set Smart Queues rates) to see it against the line capacity.').format(d.toFixed(1), u.toFixed(1))
						: _('Peak in the last day: ↓ %s, ↑ %s Mbit/s. Run a speed test through this WAN to see it against the line capacity.').format(d.toFixed(1), u.toFixed(1))) :
					(sqmOn ? _('Peak in the last day: ↓ %s, ↑ %s Mbit/s. Set Smart Queues rates to see it against the line capacity.').format(d.toFixed(1), u.toFixed(1))
						: _('Peak in the last day: ↓ %s, ↑ %s Mbit/s.').format(d.toFixed(1), u.toFixed(1)));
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
		const advanced = this.advanced ??= (!!this.speedtest && location.hash == '#speedtest') || (!!this.lat && location.hash == '#latency');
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
			const mw = (this.mwan?.wans || []).filter((w) => w.name == n && w.up && w.rtt != null)[0];

			return mw ? `${Math.round(mw.rtt)} ms` : null;
		};
		const sqmCell = (s) => {
			const n = s['.name'];
			if (this.sqmAvailable && wanform.have?.sqm && wanform.sqm) {
				const x = wanform.sqm.extras(s, n);
				const state = x.autorate
					? (x.autorate.running ? _('Automatic') : _('Automatic (stopped)'))
					: x.configuredEnabled ? _('On') : _('Off');
				return E('span', { class: 'u-two', style: 'align-items:flex-start' }, [
					E('span', {}, [ state ]),
					E('button', { type: 'button', class: 'u-link', click: (ev) => { ev.stopPropagation(); this.openSqm(s); } }, [
						this.writable ? (x.configured ? _('Edit') : _('Set up')) : _('View')
					])
				]);
			}
			if (this.sqmMissing)
				return E('span', { class: 'u-two', style: 'align-items:flex-start' }, [
					E('span', { class: 'u-warn' }, [ data.icon('triangle-alert'), ' ', _('Needs sqm-scripts') ]),
					this.writable ? E('button', { type: 'button', class: 'u-link', click: (ev) => { ev.stopPropagation(); this.openSqm(s); } }, [ _('Set up') ]) : ''
				]);
			if (this.sqmInstalled === false)
				return E('span', { class: 'u-two' }, [
					E('span', { class: 'u-muted' }, [ _('Not installed') ]),
					E('a', { href: L.url('admin/settings/addons') }, [ _('Add-ons') ])
				]);
			return E('span', { class: 'u-warn' }, [ data.icon('triangle-alert'), ' ', _('Unavailable') ]);
		};
		const cols = [
			[ _('Name'), (s) => {
				const st = this.live[s['.name']];
				const el = set.status(st?.up, data.netLabel(s['.name']));
				const why = wan.downWhy(st);

				if (st?.up && this.isUplink(s['.name'])) el.append(' · ' + _('Default route'));
				if (why) { el.append(E('span', { 'class': 'u-muted' }, [ ` · ${why[0]}` ])); el.dataset.tip = why[1]; }
				return el;
			} ],
			...(wans.length > 1 ? [[ _('Route priority'), s => String(s.metric ?? this.live[s['.name']]?.metric ?? 0) ]] : []),
			[ _('ISP'), (s) => this.ispCell(s) ],
			[ _('Connection type'), (s) => TYPE[s.proto] || s.proto ],
			[ _('IPv4 Address'), (s) => (this.live[s['.name']]?.['ipv4-address'] || []).map((a) => a.address)[0] ],
			[ _('IPv6 Address'), (s) => {
				const n = s['.name'], ifs = [ this.live[`${n}6`], this.live[`${n}_6`], this.live[n] ].filter(Boolean);
				const a = ifs.flatMap((i) => i['ipv6-address'] || []).filter((x) => !data.isLinkLocal(x.address))[0];
				const p = ifs.flatMap((i) => i['ipv6-prefix'] || [])[0];

				return a ? a.address : p ? `${p.address}/${p.mask}` : (ifs.flatMap((i) => i['ipv6-address'] || [])[0] || {}).address;
			} ],
			[ _('Port'), (s) => {
				const [ dev, vid ] = wan.baseDev(s.device).split('.');
				const u = this.wifi ? this.wifi.wifiwan.uplink(s['.name']) : null;

				return u ? `${_('WiFi')} · ${data.BAND[data.bandOf(uci.get('wireless', u.radio))] || u.radio}` :
					dev ? `${wanform.portLabel(dev)}${vid ? ` · VLAN ${vid}` : ''}` : null;
			} ],
			[ _('Uptime'), (s) => this.live[s['.name']]?.uptime ? data.fmtDuration(this.live[s['.name']].uptime) : null ],
			[ _('24-hour peak ↓ / ↑'), (s) => this.peakUtil(s) ],
			[ _('Latency'), lat ],
			[ _('Smart Queues'), sqmCell ]
		];
		const wanOf = (dev) => wans.filter((s) => wan.baseDev(s.device).split('.')[0] == dev).map((s) => data.netLabel(s['.name']));
		const portRows = (this.snap?.ports || []);
		const speedWan = (r) => wans.filter((s) => {
			const n = s['.name'];
			const iface = s.proto == 'pppoe' ? `pppoe-${n}` : (s.device || '');

			return r?.iface && iface == r.iface;
		})[0] || null;
		const adv = E('div', { 'class': 'u-it-adv', 'hidden': advanced ? null : '' }, [
			/* speed test (package cortex-speedtest): only when it is installed */
			this.speedtest && this.sched ? E('div', { 'id': 'u-speedtest' }, set.box(_('Speed Test'), 'gauge',
				this.speedtest.settings(set, this.sched, this.hist, () => ui.changes.init(),
					{ sqm: wanform.have?.sqm ? wanform.sqm : null, wan: speedWan, edit: (s) => this.openSqm(s) },
					{ readonly: !this.writable }), null, 'internet-speedtest')) : '',
			/* internet latency targets (package cortex-latency): applied at once, no Save & Apply */
			this.latency && this.lat ? E('div', { 'id': 'u-latency' }, set.box(_('Internet Latency'), 'activity',
				this.latency.settings(set, this.lat, { readonly: !this.writable }), [ [ _('Dashboard'), L.url('admin/dashboard') ] ], 'internet-latency')) : '',
			set.links([ [ _('Interfaces (LuCI)'), L.url('admin/network/network') ], [ _('Diagnostics (LuCI)'), L.url('admin/network/diagnostics') ] ])
		]);
		const fold = E('button', { 'type': 'button', 'class': 'u-fold', 'aria-expanded': String(advanced), 'click': (ev) => {
			this.advanced = adv.hidden;
			adv.hidden = !adv.hidden;
			ev.currentTarget.setAttribute('aria-expanded', String(!adv.hidden));
		} }, [ _('Advanced'), data.icon('chevron-down') ]);
		this.adv = adv;
		this.fold = fold;
		const tools = [
			this.speedtest && this.sched ? [ _('Speed Test'), () => this.show('speedtest') ] : null,
			this.latency && this.lat ? [ _('Internet Latency'), () => this.show('latency') ] : null
		].filter(Boolean);
		const wifi = this.wifi;
		const rp = wifi ? wifi.repeater.find() : null;

		dom.content(this.root, [
			this.writable ? '' : (typeof set.readOnlyNote == 'function' ? set.readOnlyNote() : ''),
			/* the WiFi repeater: not a WAN, so above the WAN list */
			rp ? wifi.rpui.box(rp, Object.values(this.live), this.writable ? () => this.editWifi(rp, true) : null) : wifi && this.writable ? wifi.rpui.pending(wifi.wifiwan.uplink(), Object.values(this.live)) : '',
			...(wifi ? wifi.wwui.clashBoxes(Object.values(this.live), this.writable) : []),
			set.box(wans.length > 1 ? _('Multi-WAN') : _('Internet connections'), null, [
				set.table(cols, wans, this.writable ? (s) => this.edit(s) : null),
				wans.length > 1 ? set.info(_('Lower numbers take priority within the same routing table. Priority alone cannot detect an ISP outage.')) : ''
			], [
				this.writable ? [ _('Add connection'), () => this.edit(null) ] : null,
				[ _('Policy routing'), L.url('admin/settings/policy/table') + '#rules' ],
				[ _('Routing table'), L.url('admin/settings/policy/routing') ]
			].filter(Boolean)),
			this.writable ? '' : set.box(_('Saved WAN settings'), null, set.table([
				[ _('Name'), (s) => data.netLabel(s['.name']) ],
				[ _('Protocol'), (s) => TYPE[s.proto] || s.proto ],
				[ _('Port'), (s) => s.device || '-' ],
				[ _('IPv4 Address'), (s) => s.ipaddr ? `${s.ipaddr}${s.netmask ? '/' + s.netmask : ''}` : '-' ],
				[ _('Gateway'), (s) => s.gateway || '-' ],
				[ _('DNS'), (s) => L.toArray(s.dns).join(', ') || (s.peerdns == '0' ? _('None') : _('Automatic')) ],
				[ _('IPv6'), (s) => [ s.ip6addr, s.ip6gw ].filter(Boolean).join(' / ') || '-' ],
				[ _('MTU'), (s) => s.mtu || '-' ],
				[ _('Username'), (s) => s.username || '-' ],
				[ _('Metric'), (s) => s.metric || '-' ]
			], wans)),
			/* active WAN failover (package easywrt-addon-multiwan): only when installed */
			this.multiwan && this.mwan ? E('div', { 'id': 'u-multiwan' }, set.box(_('WAN Failover'), 'split',
				this.multiwan.settings(set, this.mwan, () => this.multiwan.status().then((m) => { this.mwan = m; this.list(); }), { readonly: !this.writable }),
				null, 'internet-multiwan')) : '',
			portRows.length ? set.box(_('Ethernet ports'), null,
				set.table([
					[ _('Port'), (p) => p.label ],
					[ _('Internet connection'), (p) => wanOf(p.device).join(', ') || null ],
					[ _('Speed'), (p) => p.up ? data.linkSpeed(p.speed) : null ],
					[ _('Connection'), (p) => p.up ? _('Connected') : _('Not Connected') ]
				], portRows)) : '',
			this.speedtest && this.sched?.enabled ? set.info(_('Automatic speed tests are on.')) : '',
			wans.length || rp ? '' : set.info([ _('No Internet connection is configured on this router.'),
				gw ? _('It reaches the Internet through %s on %s.').format(gw.gateway, data.netLabel(gw.iface.interface)) : '' ].filter(Boolean).join(' ')),
			set.links(tools),
			fold,
			adv
		]);
	},

	speedForWan(s) {
		const n = s['.name'];
		const iface = s.proto == 'pppoe' ? `pppoe-${n}` : s.device;
		return (this.hist || []).filter((r) => iface && r.iface === iface && r.down > 0 && r.up > 0).sort((a, b) => b.time - a.time)[0];
	},

	openSqm(s) {
		if (!s) return;
		const n = s['.name'];
		const title = data.netLabel(n) + ' · ' + _('Smart Queues');
		const canSee = this.sqmAvailable && wanform.have?.sqm && wanform.sqm;
		if (!this.writable && !canSee) return;
		if (canSee) {
			const speed = this.speedForWan(s);
			const body = E('div');
			let current = null, gone = false;
			const f = wanform.sqm.direct(s, n, speed, !this.writable, () => {
				Promise.resolve(wanform.sqm.refreshStatus()).then(() => {
					if (!gone && current === f) current.rebuildSqm?.();
				}).catch(() => {});
			});
			current = f;
			body.replaceChildren(f.node, f.autoNode || '');
			cui.drawer(title, () => body, () => { gone = true; current?.stopAutorate?.(); this.list(); });
			return;
		}
		if (this.sqmMissing) {
			const msg = E('div', {}, [
				set.info(_('Smart Queues needs the sqm-scripts package. It is not installed yet.')),
				E('button', { type: 'button', class: 'btn primary', click: async () => {
					const res = await featureinstall.reviewInstall('sqm', 'sqm-scripts');
					if (res?.ok) window.location.reload();
				} }, [ data.icon('download'), _('Install sqm-scripts') ])
			]);
			cui.drawer(title, () => msg);
			return;
		}
		cui.drawer(title, () => E('div', {}, [
			set.info(this.sqmInstalled === false ? _('Smart Queues is not installed on this router.') : _('Smart Queues is not available on this router.')),
			set.links([ [ _('Add-ons'), L.url('admin/settings/addons') ] ])
		]));
	},

	edit(s) {
		if (!this.writable) return;
		const n = s ? s['.name'] : null;

		if (n && this.wifi && this.wifi.wifiwan.isUplink(n))
			return this.editWifi(this.wifi.wifiwan.uplink(n));

		/* A WiFi uplink is a DHCP/static interface without a device. Without the
		   WiFi helpers it must not open the Ethernet editor. */
		if (s && !s.device && !s.ifname) {
			cui.drawer(data.netLabel(n), () => E('div', {}, [
				set.info(_('This Internet connection uses WiFi. WiFi management is not installed, so it cannot be edited here.')),
				set.links([ [ _('Interface settings'), L.url('admin/network/network') ] ])
			]));
			return;
		}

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

		const iface = s?.proto === 'pppoe' ? `pppoe-${n}` : s?.device;
		const { form: f, before } = wanform.build(s, {
			ports, br: br.length > 0,
			live: this.live,
			sqmMissing: this.sqmMissing,
			/* Use only tests from this link. */
			speed: (this.hist || []).filter((r) => iface && r.iface === iface && r.down > 0 && r.up > 0).sort((a, b) => b.time - a.time)[0],
			up: (p) => this.snap?.ports?.find((x) => x.device === p)?.up,
			guarded: (p) => p && p !== port ? vui.wanGuard(this.snap, p) : null
		});

		if (n) {
			let gone = false;	/* only a removal changes the list behind the drawer */

			cui.drawer(data.netLabel(n), (close) => set.editor({
				form: f, section: [ 'network', n ],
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
		if (!this.writable) return;
		const wifi = this.wifi;
		const radios = wifi ? wifi.wifiwan.radios().length > 0 : false;
		const up = wifi ? wifi.wifiwan.uplink() || wifi.repeater.find() : null;
		const k = new set.Form();
		const cards = [
			[ 'port', _('A port'), _('A cable to a modem or ONT'), 'cable' ],
			...(wifi ? [ [ 'wifi', _('WiFi'), up ? _('Already set up: %s').format(up.s.ssid || data.netLabel(up.net)) : radios ? _('Join another WiFi network') : _('This router has no WiFi radio'), 'wifi', !radios || !!up ] ] : [])
		];

		k.cards('kind', _('Connect Through'), wifi ? kind : 'port', cards);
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
		if (!this.writable) return;
		const wifi = this.wifi;

		if (!wifi)
			return this.list();

		const devs = wifi.wifiwan.radios();

		if (!devs.length && !u)
			return this.newPage('wifi', wifi.wwui.noRadios());

		const chanai = optionalModule('cortex.chanai', (m) => typeof m.status == 'function')
			.then((m) => m ? Promise.resolve().then(() => m.status()).catch(() => null) : null);

		return Promise.all([ set.radios(), chanai, Promise.all(devs.map((d) => set.freqs(d.name))) ]).then(([ rinfo, ai, fl ]) => {
			const freqs = {};

			devs.forEach((d, i) => freqs[d.name] = fl[i] || []);

			const { form: f, save } = wifi.wwui.build(u, { rinfo, ai, freqs, repeater: !!rep,
				extend: () => wifi.rpui.extend(u, Object.values(this.live)) });

			/* a repeater is stopped or removed from its box (repeaterui.undo()),
			   which picks the apply that keeps the router reachable */
			if (u && rep) {
				cui.drawer(_('WiFi Repeater'), (close) => set.editor({
					form: f, section: [ [ 'network', u.net ], [ 'wireless', u.sid ] ],
					back: () => close(),
					saved: () => { close(); this.list(); },
					save: save
				}));
				return;
			}

			if (u) {
				let gone = false;

				cui.drawer(data.netLabel(u.net), (close) => set.editor({
					form: f, section: [ [ 'network', u.net ], [ 'wireless', u.sid ] ],
					back: () => { close(); if (gone) this.list(); },
					saved: () => { close(); this.list(); },
					save: save,
					remove: () => { gone = true; wanform.removeExtras(u.net); wifi.wifiwan.remove(u); },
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
		if (!this.writable) return;
		return wanform.save(n, v, this.ports, before);
	},

	remove(n) {
		if (!this.writable) return;
		wanform.removeExtras(n);
		return wan.remove(n, this.ports);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
