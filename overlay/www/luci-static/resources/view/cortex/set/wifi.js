'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require rpc';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.ui as cui';
'require cortex.radio as radio';
'require cortex.vlan as vlan';
'require cortex.vlanui as vui';
'require cortex.wifiwan as wifiwan';
'require cortex.repeater as repeater';
// Modified by EasyWRT on 2026-12-25; based on luci-cortex by dtechterminal.

/*
 * Settings > WiFi: WiFi networks (one row per name, broadcast on one or
 * more radios: OpenWrt keeps one wifi-iface per radio) and the radios
 * (wifi-device: channel, width, power), and the Channel Plan (the radios'
 * channels list). Edits are staged as UCI changes. The radios' DFS and 160 MHz
 * limits come from Channel AI's phy readout (cortex/chanai.js) when it is
 * installed. Licensed to the public under the Apache License 2.0.
 */

const BAND = data.BAND;
const SECURITY = [
	[ 'sae-mixed', _('WPA2/WPA3 Personal (Recommended)') ],
	[ 'sae', _('WPA3 Personal') ],
	[ 'psk2', _('WPA2 Personal') ],
	[ 'owe', _('Enhanced Open (No Password)') ],
	[ 'none', _('Open (No Password)') ]
];
const SEC_NAME = set.SEC_NAME;

/* hostapd's PMF default for each protocol (netifd) */
const PMF = { psk2: '0', 'sae-mixed': '1', sae: '2', owe: '2' };
/* netifd's default dtim_period: not written when the field keeps it */
const DTIM_DEF = '2';
/* shorter DHCP lease for transient guest devices */
const GUEST_LEASE = '1h';
const TIME_RE = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const WEEKDAYS = [
	[ '1', _('Mon') ], [ '2', _('Tue') ], [ '3', _('Wed') ],
	[ '4', _('Thu') ], [ '5', _('Fri') ], [ '6', _('Sat') ], [ '0', _('Sun') ]
];
const ALL_DAYS = WEEKDAYS.map(([ d ]) => d);
const SCHED_KEYS = new Set([ 'sched_enabled', 'sched_days', 'sched_start', 'sched_end' ]);
const callSchedules = typeof rpc == 'object' && typeof rpc.declare == 'function'
	? rpc.declare({ object: 'easywrt.wifi', method: 'schedules', reject: true }) : null;
const callSetSchedule = typeof rpc == 'object' && typeof rpc.declare == 'function'
	? rpc.declare({ object: 'easywrt.wifi', method: 'set_schedule', reject: true,
		params: [ 'ssid', 'enabled', 'days', 'pause_start', 'pause_end' ] }) : null;
const callDeleteSchedule = typeof rpc == 'object' && typeof rpc.declare == 'function'
	? rpc.declare({ object: 'easywrt.wifi', method: 'delete_schedule', reject: true,
		params: [ 'ssid' ] }) : null;

function formatScheduleSummary(s) {
	const days = WEEKDAYS.filter(([ d ]) => (s.days || []).map(String).includes(d)).map(([ , l ]) => l);
	return `${s.pause_start}–${s.pause_end} · ${days.length == 7 ? _('Every day') : days.join(', ')}`;
}

function guestDhcpPool(ip, net, bits) {
	const size = (2 ** (32 - bits)) - 2;
	const gw = ip - net;
	const def = set.DHCP_DEFAULTS;

	if (def.start + def.limit - 1 <= size && (gw < def.start || gw >= def.start + def.limit))
		return { start: String(def.start), limit: String(def.limit) };

	const after = size - gw;
	const before = gw - 1;

	return after >= before
		? { start: String(gw + 1), limit: String(after) }
		: { start: '1', limit: String(before) };
}

const enc = set.enc;
const on = (v) => v == '1' || v === true;
const personal = set.personal;
const widthOf = radio.widthOf;

/* a list of channels -> "1, 6 and 11" with fmt _('%s and %s'), or
   "1, 6 or 11" with _('%s or %s') */
const joinList = (l, fmt) => l.length > 1 ? fmt.format(l.slice(0, -1).join(', '), l[l.length - 1]) : String(l[0] ?? '');

/* Stock OpenWrt reads "channels"; accept older aliases on import. Items
   are "36", "36 40" or "36-48". -> sorted channel numbers, [] = all.
   The same rule as cortex-chanai's plan_from_uci() and parse_chanlist()
   (chanai.uc), whose host tests run both on the same plans: this copy
   reads the staged (unsaved) wireless config, and works without Channel
   AI installed. */
function planOf(sec) {
	const v = sec?.channels ?? sec?.channel_list ?? sec?.chanlist;
	const out = {};

	L.toArray(v).forEach((item) => String(item).trim().split(/[ ,]+/).forEach((tok) => {
		const m = /^(\d+)-(\d+)$/.exec(tok);

		if (m) {
			for (let c = +m[1]; c <= +m[2] && c - +m[1] < 250; c++) out[c] = true;
		}
		else if (/^\d+$/.test(tok))
			out[+tok] = true;
	}));

	return Object.keys(out).map(Number).sort((a, b) => a - b);
}

/* The blocks a width uses on this frequency list: 20 MHz (and every
   2.4 GHz channel) alone; wider, the 5 GHz bonding blocks (n = width / 20
   channels, 4 apart) from their first channels: Channel AI's (status
   blocks_5g, chanai.uc BLOCKS_5G), else data.CH5_BLOCKS. A block shows
   when the list has every channel of it; the band edge rules out 149-177
   at 160 MHz under IN (ok160, the Channel Plan's edge check). */
function blocksOf(fl, band, w, blocks) {
	if (band == '2g' || w == 20)
		return fl.map((c) => [ c ]);

	const n = w / 20;
	const at = (ch) => fl.find((c) => c.channel == ch);

	return ((blocks || data.CH5_BLOCKS)[w] || []).map((s) => Array.from({ length: n }, (x, i) => at(s + 4 * i)))
		.filter((b) => b.every(Boolean));
}

// Without Channel AI, keep the plan editable but do not offer unverified DFS or 160 MHz.
let chanai;
const basicPlan = {
	radio: () => null,
	caps: () => null,
	dfsOk: () => false,
	isDfs: radio.isDfs,
	edge: (r, country) => country === 'IN' ? 5875 : null,
	blocks: () => null,
	default2g: () => [ 1, 6, 11 ]
};

/* Wi-Fi QR payload (WIFI: scheme). WEP, WPA1 and enterprise have no
 * portable QR form here, so they get no code. A 64-hex WPA2 key is a
 * raw PSK and stays unquoted, as scanners expect. */
function qrPayload(sec) {
	const mode = enc(sec);
	const ssid = sec?.ssid || '';

	if (!ssid) return null;

	let type, key = null;
	if (set.isOpen(mode)) {
		type = 'nopass';
	}
	else if (set.personal(mode) && typeof sec.key == 'string' && sec.key) {
		type = 'WPA';
		key = sec.key;
	}
	else {
		return null;
	}

	const esc = (v) => String(v).replace(/[\\;,:\"]/g, '\\$&');
	let out = `WIFI:T:${type};S:${esc(ssid)};`;
	if (key != null) out += `P:${esc(key)};`;
	if (on(sec.hidden)) out += 'H:true;';
	return out + ';';
}

return view.extend({
	qrPayload,

	async load() {
		chanai = await L.require('cortex.chanai').catch(() => null) || basicPlan;
		const [ sched, writable ] = await Promise.all([
			callSchedules ? callSchedules().catch(() => null) : null,
			typeof set.canWrite == 'function' ? set.canWrite([ 'admin', 'wifi' ]) :
				(typeof ui == 'object' && typeof ui?.menu?.load == 'function'
					? ui.menu.load().then((tree) => {
						const n = tree?.children?.admin?.children?.wifi;
						return !(typeof L.hasViewPermission == 'function' && L.hasViewPermission() === false) &&
							!!n && n.satisfied !== false && n.readonly !== true;
					}).catch(() => false)
					: !(typeof L.hasViewPermission == 'function' && L.hasViewPermission() === false))
		]);
		this.schedAvailable = !!(sched && Array.isArray(sched.schedules));
		this.schedules = this.schedAvailable ? sched.schedules : [];
		this.cronOk = sched?.cron_ok !== false;
		this.writable = writable !== false;
		this.readOnly = !this.writable;
		return Promise.all([ set.useStyles(), Promise.all([ 'wireless', 'network', 'firewall', 'dhcp' ].map((c) => uci.load(c).catch(() => null))), set.radios(), data.load(),
			chanai.status?.() ?? null, chanai.available?.() ?? false ]).then((r) =>
			Promise.all(uci.sections('wireless', 'wifi-device').map((d) => set.freqs(d['.name']))).then((f) => r.concat([ f ])));
	},

	scheduleOf(ssid) {
		return (this.schedules || []).find((s) => s.ssid == ssid) || null;
	},

	render([ , , radios, snap, aiStatus, aiPage, freqs ]) {
		this.rinfo = radios || {};
		this.ai = aiStatus;
		this.aiPage = aiPage;
		this.cpEdit = {};
		this.freq = {};
		uci.sections('wireless', 'wifi-device').forEach((d, i) => this.freq[d['.name']] = (freqs || [])[i] || []);
		this.snap = snap;
		this.root = E('div', { 'class': 'u-set ew-wifi' });

		if ((location.pathname || '').indexOf('/admin/settings/wifi') >= 0)
			history.replaceState(null, '', location.pathname.replace('/admin/settings/wifi', '/admin/wifi') + location.search + location.hash);

		const hash = location.hash;
		const m = /^#radio=(\w+)/.exec(hash);

		/* the editors open in the drawer over the list (deep links too) */
		this.list();
		if (!this.readOnly && m) this.editRadio(m[1]);
		else if (!this.readOnly && hash == '#new') this.edit(null);

		if (hash == '#plan')
			requestAnimationFrame(() => setTimeout(() => document.getElementById('u-plan')?.scrollIntoView({ block: 'start' }), 0));

		return this.root;
	},

	devices() {
		return radio.devices(this.rinfo);
	},

	/* Channel AI's view of a radio (null when it is not installed) */
	aiRadio(name) {
		return chanai.radio(this.ai, name);
	},

	/* DFS / 160 MHz limits of a 5 GHz radio, from the phy (cortex/chanai.js) */
	caps(d) {
		return chanai.caps(this.aiRadio(d['.name']), this.rinfo[d['.name']]?.iwinfo, d.band, !!this.ai);
	},

	/* Advertised widths in the configured mode family, plus the saved width. */
	widths(d) {
		return radio.widths(this.htmodes(d), d.htmode, !!this.caps(d)?.w160.available);
	},

	/* Missing iwinfo data is not proof of support. */
	htmodes(d) {
		return this.rinfo[d['.name']]?.iwinfo?.htmodes || [];
	},

	fam(d) {
		return radio.famOf(this.htmodes(d), d.htmode);
	},

	/* a radio that carries the WiFi Internet connection (cortex/wifiwan.js)
	   or the repeater (cortex/repeater.js) uses the channel of the network it joined */
	uplinkNote(name) {
		return repeater.radios().indexOf(name) >= 0 ?
			_('This radio carries the WiFi repeater, so it uses the channel of the network it extends. The channel set here and the Channel Plan apply only while it is not connected, and its own WiFi is off until it connects.') :
			wifiwan.uplinkRadios().indexOf(name) >= 0 ?
			_('This radio carries the WiFi Internet connection, so it uses the channel of the network it joined. The channel set here and the Channel Plan apply only while it is not connected, and its own WiFi is off until it connects.') : null;
	},

	/* wifi-iface sections grouped by name (access points) */
	groups() {
		const by = {};

		uci.sections('wireless', 'wifi-iface').forEach((s) => {
			const k = (s.mode || 'ap') == 'ap' ? `ap\0${s.ssid}` : `x\0${s['.name']}`;

			(by[k] ??= { ssid: s.ssid || '?', mode: s.mode || 'ap', ifaces: [] }).ifaces.push(s);
		});

		return Object.values(by);
	},

	clients(g) {
		const secs = g.ifaces.map((s) => s['.name']);

		return (this.snap?.wifaces || []).filter((w) => secs.indexOf(w.section) >= 0).reduce((n, w) => n + w.clients.length, 0);
	},

	netState(g) {
		const devs = this.devices();
		const dev = (s) => devs.find((d) => d['.name'] == s.device);
		const live = g.ifaces.filter((s) => !on(s.disabled));
		const sending = live.some((s) => !on(dev(s)?.disabled));

		return { on: live.length > 0, sending };
	},

	toggle(g) {
		if (this.readOnly || g.mode != 'ap' || (this.scheduleOf(g.ssid)?.enabled && this.scheduleOf(g.ssid)?.paused))
			return;
		const off = this.netState(g).on;
		/* applying here would also apply edits nobody reviewed in this dialog */
		if (Object.keys(ui.changes.changes || {}).length)
			return set.openModal(_('Apply other changes first'), [
				E('p', {}, [ _('There are unsaved changes from another page. Apply or revert them under Unsaved Changes, then try again.') ]),
				E('div', { 'class': 'right' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Close') ]) ])
			]);
		const n = this.clients(g);
		const go = async (ev) => {
			const btn = ev.currentTarget;
			btn.disabled = true;
			try {
				g.ifaces.forEach((s) => set.put('wireless', s['.name'], 'disabled', off ? '1' : null));
				await uci.save();
				await ui.changes.init();
				ui.hideModal();
				/* the checked apply undoes the change if this browser loses the router */
				ui.changes.apply(true);
			}
			catch (e) {
				btn.disabled = false;
				dom.content(msg, e?.message || String(e));
			}
		};
		const msg = E('p', { 'class': 'u-bad', 'role': 'alert' });

		set.openModal(off ? _('Turn off %s?').format(g.ssid) : _('Turn on %s?').format(g.ssid), [
			E('p', {}, [ off ? (n ? (n == 1 ? _('1 connected device will lose this WiFi.') : _('%d connected devices will lose this WiFi.').format(n)) : _('No devices are connected to it now.')) :
				_('WiFi restarts for a few seconds.') ]),
			off ? E('p', { 'class': 'u-muted' }, [ _('If you are using this WiFi now, connect with a cable or another network first. Otherwise the router turns it back on by itself.') ]) : '',
			msg,
			E('div', { 'class': 'right' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'type': 'button', 'class': `btn ${off ? 'cbi-button-negative' : 'cbi-button-positive'} important`, 'click': go }, [ off ? _('Turn Off') : _('Turn On') ])
			])
		]);
	},

	action(label, icon, fn, opts) {
		return E('button', { 'type': 'button', 'class': 'u-link u-wf-actbtn', 'data-tip': opts?.tip || null,
			'aria-label': opts?.aria || null, 'disabled': opts?.disabled ? '' : null,
			'click': (ev) => { ev.stopPropagation(); if (!opts?.disabled) fn(); } }, [ icon ? data.icon(icon) : '', label ]);
	},

	list() {
		const devs = this.devices();
		const dev = (s) => devs.find((d) => d['.name'] == s.device);
		const band = (s) => BAND[dev(s)?.band] || s.device;
		const groups = this.groups();
		const go = (g) => {
			if (g.mode == 'ap') return this.edit(g);
			location.href = g.mode == 'sta' ? `${L.url('admin/settings/internet')}#wifi` : L.url('admin/network/wireless');
		};
		const view = (g) => g.mode == 'ap' ? this.view(g) : go(g);

		history.replaceState(null, '', location.pathname);
		dom.content(this.root, [
			this.readOnly && typeof set.readOnlyNote == 'function' ? set.readOnlyNote() : '',
			E('div', { 'class': 'u-wf-nets' }, set.box(_('WiFi Networks'), 'wifi', set.table([
				[ _('Name'), (g) => {
					const s = g.mode == 'ap' ? this.scheduleOf(g.ssid) : null;
					if (!s || !s.enabled)
						return E('strong', {}, [ g.ssid ]);
					return E('span', { 'class': 'u-wf-name' }, [
						E('strong', {}, [ g.ssid ]),
						set.chip(s.paused ? _('Paused by schedule') : _('Scheduled'), s.paused ? 'off' : '')
					]);
				}, 'u-wfc-n' ],
				[ _('State'), (g) => {
					const st = this.netState(g);
					return set.status(st.on && st.sending, !st.on ? _('Off') : st.sending ? _('On') : _('Radio off'));
				}, 'u-wfc-st' ],
				/* a band whose radio is off is greyed out (the radio section and the
				   Channel Plan say "Off" too), so no separate notice */
				[ _('Band'), (g) => E('span', { 'class': 'u-chips-ro' }, g.ifaces.map((s) => {
					const c = set.chip(band(s), on(s.disabled) || on(dev(s)?.disabled) ? 'off' : '');
					if (on(dev(s)?.disabled)) c.title = _('Radio Off');
					return c;
				})), 'u-wfc-b' ],
				/* a station joins another network: the WiFi Internet connection */
				[ _('Security'), (g) => g.mode == 'ap' ? (enc(g.ifaces[0]) == 'none' ? E('span', { 'class': 'u-wf-open' }, [ data.icon('triangle-alert'), _('No password') ]) : (SEC_NAME[enc(g.ifaces[0])] || enc(g.ifaces[0]))) :
					g.mode == 'sta' ? (g.ifaces.some((x) => x['.name'] == repeater.find()?.sid) ? _('WiFi Repeater') : _('Internet connection')) : `${_('Mode')}: ${g.mode}`, 'u-wfc-s' ],
				[ _('Clients'), (g) => String(this.clients(g)), 'u-wfc-c' ],
				...(this.readOnly ? [ [ _('Schedule'), (g) => {
					const s = g.mode == 'ap' ? this.scheduleOf(g.ssid) : null;
					return s && s.enabled ? `${formatScheduleSummary(s)}${s.paused ? ' · ' + _('Paused') : ''}` : '-';
				}, 'u-wfc-sched' ] ] : []),
				[ _('Actions'), (g) => {
					if (this.readOnly)
						return this.action(_('View'), 'eye', () => view(g), { aria: `${_('View')} ${g.ssid}` });
					const sched = g.mode == 'ap' ? this.scheduleOf(g.ssid) : null;
					const paused = !!(sched && sched.enabled && sched.paused);
					const btns = [ this.action(_('Edit'), 'pencil', () => go(g), { aria: `${_('Edit')} ${g.ssid}` }) ];
					if (g.mode == 'ap' && qrPayload(g.ifaces[0]))
						btns.push(this.action(_('Share / QR'), 'scan', () => this.showQr(g), { aria: `${_('Share / QR')} ${g.ssid}` }));
					if (g.mode == 'ap')
						btns.push(this.action(this.netState(g).on ? _('Turn Off') : _('Turn On'), 'power', () => this.toggle(g),
							{ aria: `${this.netState(g).on ? _('Turn Off') : _('Turn On')} ${g.ssid}`, disabled: paused, tip: paused ? _('Paused by schedule') : null }));
					return E('div', { 'class': 'u-wf-acts' }, btns);
				}, 'u-wfc-a' ]
			], groups, this.readOnly ? view : go,
			devs.length ? _('No WiFi networks yet.') : _('This router has no WiFi radios.')),
			[ !this.readOnly && devs.length && [ _('Create New'), () => this.edit(null) ], !this.readOnly && devs.length && set.wanZone() && [ _('Create Guest Network'), () => this.edit(null, 'guest') ], !this.readOnly && devs.some((d) => d.band == '2g') && [ _('Create IoT Network'), () => this.edit(null, 'iot') ]].filter(Boolean))),
			devs.length ? this.radios(devs) : '',
			devs.length ? this.tools(devs) : '',
			devs.length ? this.plan(devs.filter((d) => d.type == 'mac80211' && [ '2g', '5g' ].includes(d.band))) : '',
			set.links([ [ _('Advanced WiFi settings (LuCI)'), L.url('admin/network/wireless') ] ])
		]);
	},

	radios(devs) {
		const rows = devs.map((d) => {
			const name = d['.name'];
			const off = on(d.disabled);
			const info = this.rinfo?.[name] || {};
			const iw = info.iwinfo || {};
			const down = !off && Object.keys(info).length > 0 && info.up === false;
			const state = E('span', { 'class': `u-wf-rstate ${off ? 'off' : 'on'}` }, [ data.icon(off ? 'wifi-off' : 'wifi'), E('span', {}, [ off ? _('Off') : _('On') ]) ]);
			const warn = down ? E('span', { 'class': 'u-wf-warn', 'title': _('This radio is on but not active yet.'),
				'aria-label': _('This radio is on but not active yet.') }, [ data.icon('triangle-alert') ]) : '';
			const head = E('div', { 'class': 'u-wf-rhead' }, [
				E('div', { 'class': 'u-two' }, [ E('strong', {}, [ BAND[d.band] || d.band ]), E('small', {}, [ iw.hardware?.name || name ]) ]),
				E('span', { 'class': 'u-wf-rstat' }, [ state, warn ]),
				this.readOnly ? '' : E('button', { 'type': 'button', 'class': 'u-link u-wf-actbtn', 'click': () => this.editRadio(name) }, [ data.icon('pencil'), _('Edit') ])
			]);
			const kv = (label, val) => E('div', { 'class': 'u-kv' }, [ E('span', {}, [ label ]), E('span', {}, [ val ]) ]);
			const width = widthOf(d.htmode);
			const caps = this.caps(d);
			const countryWarn = !d.country && d.band == '5g' && caps && (!caps.dfs.available || !caps.w160.available);
			const country = d.country ? d.country : countryWarn ? E('span', { 'class': 'u-wf-cwarn' }, [
				E('span', { 'class': 'u-wf-warn' }, [ data.icon('triangle-alert'), _('Not set') ]),
				this.readOnly ? '' : E('button', { 'type': 'button', 'class': 'u-link u-wf-actbtn', 'click': () => this.editRadio(name) }, [ _('Set') ])
			]) : _('Not set');

			return E('div', { 'class': 'u-wf-radio' }, [ head, E('div', { 'class': 'u-wf-rkv' }, [
				kv(_('Channel'), d.channel && d.channel != 'auto' ? String(d.channel) : _('Auto')),
				kv(_('Width'), width ? `${width} MHz` : _('Auto')),
				kv(_('Power'), d.txpower ? `${d.txpower} dBm` : _('Auto')),
				kv(_('Country'), country)
			]) ]);
		});

		return set.box(_('WiFi Radios'), 'radio-tower', rows);
	},

	tools(devs) {
		const aps = this.readOnly ? [] : this.groups().filter((g) => g.mode == 'ap');
		const row = (icon, title, desc, action) => E('div', { 'class': 'u-wf-tool' }, [
			E('span', { 'class': 'u-wf-tool-i' }, [ data.icon(icon) ]),
			E('div', { 'class': 'u-two' }, [ E('strong', {}, [ title ]), E('small', {}, [ desc ]) ]),
			E('span', { 'class': 'u-wf-tool-a' }, [ action ])
		]);

		return set.box(_('Related Tools'), 'grid-2x2', [
			row('wand-sparkles', _('Channel AI'), _('Finds the best channel and keeps your radios on it.'),
				this.aiPage ? E('a', { 'href': L.url('admin/wifi/chanai') }, [ _('Open') ]) : E('span', { 'class': 'u-muted' }, [ _('Not installed') ])),
			row('route', _('WiFi Optimization'), _('Keeps devices connected to the best access point as you move around.'),
				E('a', { 'href': L.url('admin/settings/profiles') }, [ _('Open') ])),
			row('calendar-days', _('WiFi Schedule'), _('Pause a WiFi network at set times each day. Open a network and choose Pause Schedule.'),
				aps.length == 1 ? E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.edit(aps[0]) }, [ _('Open') ]) : '')
		]);
	},

	/*
	 * WF02: the 10.6 Channel Plan. One grid per radio from iwinfo's
	 * frequency list: a row per channel width with the channel blocks that
	 * width uses. Clicking a channel number leaves it out of the radio's
	 * plan: wireless.<radio>.channels, which hostapd uses for Auto channel
	 * (ACS at start-up) and Channel AI for its moves. A block is "Left out"
	 * when any of its channels is; "Not available" when the regulatory flags
	 * rule it out (no_ir, no_ht40±, no_80mhz, no_160mhz), when it touches a
	 * DFS channel and the radio has no usable radar detection, or when it
	 * would run past the band edge; "In Use" only while the radio is on.
	 */
	plan(devs) {
		if (!devs.length) return '';
		const pending = Object.keys(this.cpEdit).length > 0;
		/* every band's notes go in one list under the legend, so the
		   grids stay compact and line up like the reference */
		const allNotes = [];
		const grids = devs.map((d) => {
			const name = d['.name'];
			const fl = (this.freq[name] || []).filter((c) => c.channel);
			const head = (extra) => E('div', { 'class': 'u-cp-h' }, [
				this.readOnly ? E('strong', {}, [ `${BAND[d.band] || d.band} · ${name}` ]) :
					E('button', { 'type': 'button', 'class': 'u-link', 'data-tip': _('Edit this radio'), 'click': () => this.editRadio(name) }, [ `${BAND[d.band] || d.band} · ${name}` ]),
				...extra ]);

			if (!fl.length)
				return E('div', {}, [ head([]), E('div', { 'class': 'u-muted' }, [ _('The driver did not report a channel list.') ]) ]);

			const ai = this.aiRadio(name);
			const caps = this.caps(d);
			const dfsOk = chanai.dfsOk(ai);
			const edge = chanai.edge(ai, d.country);
			const curW = +(widthOf(d.htmode) || 20);
			/* the same widths the radio editor offers, 2.4 GHz up to 40 MHz */
			const widths = this.widths(d).map(Number).filter((w) => d.band != '2g' || w <= 40);
			const curC = d.channel && d.channel != 'auto' ? +d.channel : null;
			const live = !on(d.disabled);
			const off = this.excluded(d, fl);
			const flag = (c, f) => (c.flags || []).indexOf(f) >= 0;
			const dfs = (c) => d.band == '5g' && chanai.isDfs(ai, c.channel, c.mhz);
			const why = (cs, w) => {
				for (const c of cs) {
					if (c.restricted || flag(c, 'no_ir')) return _('Transmitting is not allowed here');
					if (w >= 40 && flag(c, 'no_ht40+') && flag(c, 'no_ht40-')) return _('Not allowed at this width');
					if ((w >= 80 && flag(c, 'no_80mhz')) || (w >= 160 && flag(c, 'no_160mhz'))) return _('Not allowed at this width');
					if (!dfsOk && dfs(c)) return caps?.dfs.known ? _('DFS: this radio has no usable radar detection') : _('DFS: radar detection could not be checked');
				}

				if (edge && cs[cs.length - 1].mhz + 10 > edge) return _('Runs past the band edge');

				return null;
			};
			const col = (ch) => fl.findIndex((c) => c.channel == ch);
			const cell = (cs, w) => {
				const bad = why(cs, w);
				const out = cs.some((c) => off.has(c.channel));
				const used = live && curW == w && cs.some((c) => c.channel == curC);
				/* usable blocks that touch a DFS channel get their own state */
				const st = used ? 'use' : bad ? 'na' : out ? 'off' : cs.some(dfs) ? 'dfs' : 'on';
				const label = cs.length > 1 ? `${cs[0].channel}-${cs[cs.length - 1].channel}` : String(cs[0].channel);
				const text = `${label} · ${w} MHz · ${used ? _('In Use') : bad ? `${_('Not available')}: ${bad}` : out ? _('Left out') : st == 'dfs' ? `${_('Enabled')} · ${_('DFS')}` : _('Enabled')}`;
				return E('span', { 'class': `u-cp-c u-cp-${st}`, 'style': `grid-column:${col(cs[0].channel) + 2} / span ${cs.length}`,
					'role': 'img', 'aria-label': text, 'data-state': st, 'title': text });
			};
			const blocks = chanai.blocks(this.ai);
			const rows = widths.map((w) => [ E('span', { 'class': 'u-cp-w' }, [ `${w} MHz` ]), ...blocksOf(fl, d.band, w, blocks).map((b) => cell(b, w)) ]);
			const lo = Math.min(...fl.map((c) => c.mhz)), hi = Math.max(...fl.map((c) => c.mhz));
			const toggle = (c) => {
				if (this.readOnly) return;
				const next = new Set(off);

				if (next.has(c.channel))
					next.delete(c.channel);
				else if (next.size + 1 >= fl.length)
					return ui.addNotification(null, E('p', {}, [ _('Leave at least one channel on.') ]), 'warning');
				else
					next.add(c.channel);

				this.cpEdit[name] = next;
				this.cpMsg = null;
				this.list();
			};
			const notes = [
				curC != null && off.has(curC) ? _('Channel %d is set in the radio editor and is left out. Pick another channel, or Auto, in the radio editor.').format(curC) : null,
				d.band == '2g' ? this.note2g(fl, off) : null,
				off.size && !blocksOf(fl, d.band, curW, blocks).some((b) => !why(b, curW) && !b.some((c) => off.has(c.channel))) ?
					_('At %d MHz no whole channel block is left on, so Auto channel and Channel AI have nothing to choose from.').format(curW) : null,
				caps?.dfs.text, caps?.w160.text,
				this.uplinkNote(name)
			].filter(Boolean);

			notes.forEach((t) => allNotes.push(`${BAND[d.band] || d.band}: ${t}`));

			return E('div', {}, [
				head([ E('span', { 'class': 'u-muted' }, [ `${lo}-${hi} MHz` ]), live ? '' : set.chip(_('Radio Off'), 'off'),
					this.cpEdit[name] ? set.chip(_('Not saved')) : '' ]),
				E('div', { 'class': 'u-cp-grid', 'style': `grid-template-columns:56px repeat(${fl.length}, minmax(14px, 1fr))` }, [
					E('span', { 'class': 'u-cp-w' }, [ _('Channels') ]),
					...fl.map((c) => E('button', { 'type': 'button', 'class': `u-cp-n u-cp-tog${off.has(c.channel) ? ' off' : ''}`,
						'disabled': this.readOnly ? '' : null,
						'aria-pressed': String(!off.has(c.channel)), 'data-state': off.has(c.channel) ? 'off' : 'on',
						'aria-label': off.has(c.channel) ? _('Channel %d, left out. Turn on').format(c.channel) : _('Channel %d, on. Leave out').format(c.channel),
						'title': `${c.channel} (${c.mhz} MHz)${dfs(c) ? ` · ${_('DFS')}` : ''}`, 'click': () => toggle(c) }, [ String(c.channel) ])),
					...[].concat(...rows)
				])
			]);
		});
		const anyOff = devs.some((d) => this.excluded(d, (this.freq[d['.name']] || []).filter((c) => c.channel)).size > 0);
		const msg = this.cpMsg ? E('span', { 'class': `u-cp-msg ${this.cpMsg[1]}`, 'role': 'status' }, [ this.cpMsg[0] ]) : '';
		const restore = () => {
			const affected = devs.filter((d) => this.excluded(d, (this.freq[d['.name']] || []).filter((c) => c.channel)).size);
			ui.showModal(_('Restore all channels?'), [
				E('p', {}, [_('This clears every channel left out of the Channel Plan on all radios, so Auto channel and Channel AI can use every allowed channel again. Review the changes before saving; WiFi restarts only after Save & Apply.')]),
				E('div', { class: 'button-row' }, [
					E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]),
					E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => {
						ui.hideModal();
						affected.forEach((d) => { this.cpEdit[d['.name']] = new Set(); });
						this.cpMsg = null;
						this.list();
					} }, [ _('Restore all channels') ])
				])
			]);
		};

		const planLinks = [
			!this.readOnly && pending ? E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.savePlan() }, [ _('Save Channel Plan') ]) : '',
			!this.readOnly && pending ? E('button', { 'type': 'button', 'class': 'u-link', 'click': () => { this.cpEdit = {}; this.cpMsg = null; this.list(); } }, [ _('Discard') ]) : '',
			this.aiPage ? E('a', { 'href': L.url('admin/wifi/chanai') }, [ _('Open Channel AI') ]) : '',
			msg
		].filter(Boolean);

		const planId = typeof data.store === 'function' ? 'wifi-plan' : null;
		if (planId && data.store(`cortex.box.${planId}`) === null)
			data.store(`cortex.box.${planId}`, true);
		const summary = devs.map((d) => `${BAND[d.band] || d.band}: ${d.channel && d.channel != 'auto' ? d.channel : _('Auto')}`).join(' · ');
		const box = set.box(`${_('Channel Plan')} · ${summary}`, null, [
			this.readOnly ? '' : E('div', { 'class': 'u-muted u-cp-sub' }, [ _('Click a channel number to leave it out of automatic selection.') ]),
			E('div', { 'class': 'u-cp' }, grids),
			E('div', { 'class': 'u-cp-legend' }, [ [ 'use', _('In Use') ], [ 'on', _('Enabled') ], [ 'dfs', _('DFS') ], [ 'na', _('Not available') ], [ 'off', _('Left out') ] ]
				.map(([ k, t ]) => E('span', {}, [ E('i', { 'class': `u-cp-${k}` }), t ]))),
			E('p', { 'class': 'u-muted u-cp-sub' }, [ _('Not available means this radio cannot use the channel here: for example it is a DFS channel without radar detection, or the width is not allowed.') ]),
			allNotes.length ? E('ul', { 'class': 'u-cp-notes' }, allNotes.map((t) => E('li', {}, [ t ]))) : '',
			planLinks.length ? E('div', { 'class': 'u-slinks' }, planLinks) : '',
			this.readOnly ? '' : E('div', { 'class': 'u-cp-restore' }, [
				E('p', { 'class': 'u-fhelp' }, [ _('Restore all channels clears every channel left out of the Channel Plan on all radios.') ]),
				E('button', { 'type': 'button', 'class': 'btn', 'disabled': anyOff ? null : '', 'data-tip': anyOff ? null : _('Nothing is left out.'),
					'click': restore }, [ _('Restore to Defaults') ])
			])
		], null, planId);

		box.id = 'u-plan';

		return box;
	},

	/*
	 * What Channel AI does on 2.4 GHz with this plan, the same rule as the
	 * daemon (chanai.uc band_default_2g), on the unsaved plan: only the
	 * non-overlapping channels (status default_2g: 1, 6 and 11) left on,
	 * unless overlapping channels are allowed, or none of them is left on
	 * (then the channels left on are the choice).
	 */
	note2g(fl, off) {
		const def = chanai.default2g(this.ai);
		const std = def.filter((c) => fl.some((x) => x.channel == c));
		const kept = std.filter((c) => !off.has(c));

		if (this.ai?.overlap_2g)
			return _('Overlapping channels are allowed under Channel AI, so it may use every channel left on.');
		if (!kept.length && std.length)
			return _('None of %s is left on, so Channel AI uses the channels you left on, overlapping ones included.').format(joinList(def, _('%s and %s')));

		return off.size ? _('Channel AI uses only %s here: the channels among %s that are left on. Leaving channels out never lets it use overlapping ones.').format(kept.join(', '), joinList(def, _('%s and %s'))) :
			_('Channel AI keeps this radio on %s, which do not overlap.').format(joinList(def, _('%s or %s')));
	},

	/* channels left out of a radio's plan: the unsaved edit, else UCI */
	excluded(d, fl) {
		if (this.cpEdit[d['.name']])
			return this.cpEdit[d['.name']];

		const plan = planOf(d);

		return new Set(plan.length ? fl.map((c) => c.channel).filter((c) => plan.indexOf(c) < 0) : []);
	},

	/*
	 * Stage the edited plans: the channels left on as "channels" (one item
	 * per channel), with the "chanlist" / "channel_list" aliases removed so
	 * only one option is left; nothing left out = no option at all. Applying
	 * reloads WiFi on that radio, as any radio setting does.
	 */
	savePlan() {
		if (this.readOnly) return Promise.resolve(false);
		const devs = this.devices();

		Object.keys(this.cpEdit).forEach((name) => {
			const d = devs.filter((x) => x['.name'] == name)[0];
			const fl = (this.freq[name] || []).filter((c) => c.channel);

			if (!d || !fl.length) return;

			const off = this.cpEdit[name];
			const keep = off.size ? fl.map((c) => c.channel).filter((c) => !off.has(c)) : [];

			[ 'chanlist', 'channel_list' ].forEach((o) => { if (d[o] != null) uci.unset('wireless', name, o); });
			set.put('wireless', name, 'channels', keep.length ? keep.map(String) : null);
		});

		return uci.save().then(() => ui.changes.init()).then(() => {
			this.cpEdit = {};
			this.cpMsg = [ _('Saved. Apply it with Save & Apply under Unsaved Changes; WiFi on the changed radios restarts for a few seconds.'), 'u-ok' ];
			this.list();
		}).catch((e) => {
			this.cpMsg = [ e?.message || String(e), 'u-bad' ];
			this.list();
		});
	},

	/*
	 * WF02: the page-wide AP settings under the plan. Channel widths are the
	 * radios' real htmode; a band opens its radio editor (channel, width,
	 * power, on/off). Meshing, speed limits and the vendor app features have
	 * no installed equivalent on this router and are left out.
	 */
	globals(devs) {
		const speedTip = _('Channel width is set for each band below. Open a band to change it.');
		const dfsTip = _('This switch is not offered on this firmware. DFS channels are managed by Channel AI and the Channel Plan.');
		const radio = (name, items, cur, tip, describedby) => E('div', { 'class': 'u-fradios' }, items.map(([ v, t ]) =>
			E('label', { 'class': 'u-fcheck u-fdis', 'data-tip': tip }, [
				E('input', { 'type': 'radio', 'name': name, 'disabled': '', 'checked': v == cur ? '' : null,
					'title': tip, 'aria-describedby': describedby }), E('span', {}, [ t ]) ])));
		const check = (on_, tip, text, describedby) => E('label', { 'class': 'u-fcheck u-fdis', 'data-tip': tip }, [
			E('input', { 'type': 'checkbox', 'disabled': '', 'checked': on_ ? '' : null,
				'title': tip, 'aria-describedby': describedby }), text ? E('span', {}, [ text ]) : '' ]);
		const row = (label, ctl) => E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ label ]), E('div', { 'class': 'u-fctl' }, [ ctl ]) ]);
		const speeds = E('div', { 'class': 'u-wf-speeds' }, devs.map((d) => {
			const cur = widthOf(d.htmode);
			return E('div', { 'class': 'u-wf-band' }, [
				this.readOnly ? E('span', {}, [ `${BAND[d.band] || d.band}${on(d.disabled) ? ` · ${_('Off')}` : ''}` ]) :
					E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.editRadio(d['.name']) },
						[ `${BAND[d.band] || d.band}${on(d.disabled) ? ` · ${_('Off')}` : ''}` ]),
				E('div', { 'class': 'u-wf-ws' }, this.widths(d).map((w) => E('button', { 'type': 'button',
					'class': `u-wf-w${w == cur ? ' on' : ''}`, 'disabled': this.readOnly ? '' : null,
					'data-tip': this.readOnly ? null : _('Change in the radio editor'), 'click': () => this.editRadio(d['.name']) }, [ w ])))
			]);
		}));
		/* DFS: no opt-in on this firmware; each 5 GHz radio's real status, from
		   its radar detection widths and the regdb (cortex/chanai.js caps()) */
		const dfs = devs.filter((d) => d.band == '5g').map((d) => [ d, this.caps(d) ]).filter(([ , c ]) => c);

		return E('div', { 'class': 'u-form u-wf-glob' }, [
			row(_('Default WiFi Speeds'), E('div', {}, [
				radio('wf-speed', [ [ 'max', _('Maximum Speed') ], [ 'cons', _('Conservative') ], [ 'custom', _('Custom') ] ], 'custom',
					speedTip, 'wf-speed-help'),
				E('p', { 'class': 'u-fhelp', id: 'wf-speed-help' }, [ speedTip ]),
				E('div', { 'class': 'u-wf-sub' }, [ _('Channel Width (MHz)') ]), speeds,
				dfs.length ? E('p', { 'class': 'u-fhelp', id: 'wf-dfs-help' }, [ dfsTip ]) : '',
				...dfs.map(([ d, c ]) => E('div', {}, [
					/* the DFS and 160 MHz explanation is in the Channel Plan notes above */
					check(c.dfs.available, dfsTip, dfs.length > 1 ? `${_('Extended 5 GHz Spectrum (DFS)')} · ${d['.name']}` : _('Extended 5 GHz Spectrum (DFS)'), 'wf-dfs-help')
				]))
			]))
		]);
	},

	/* "GUEST (VLAN 20)": an SSID on a VLAN network joins the LAN bridge as an
	   untagged member of that VLAN (netifd, through br-lan.N) */
	netName(n) {
		this.vm ??= vlan.model(vui.io);

		const v = this.vm?.vidOfNet(n);

		return v != null && this.vm.nets.length > 1 ? `${vui.label(n)} (VLAN ${v})` : vui.label(n);
	},

	/* Pick unused SSID, interface name and private /24 for the Guest preset. */
	guestDefaults() {
		const ssids = new Set(this.groups().filter((x) => x.mode == 'ap').map((x) => x.ssid));
		let ssid = 'Guest';

		for (let i = 2; ssids.has(ssid); i++)
			ssid = `Guest ${i}`;

		const taken = (n) => !!uci.get('network', n) || !!uci.get('dhcp', n) || set.dhcpsOf(n).length > 0 || set.zonesOf(n).length > 0 ||
			uci.sections('wireless', 'wifi-iface').some((w) => data.splitList(w.network).includes(n));
		const net = !taken('guest') ? 'guest' : set.nextIfName('guest', { has: taken }, 2);

		return { ssid, net, cidr: set.freeSubnet(this.snap?.ifaces) || '' };
	},

	/* Create or reuse an empty bridge device (br-guest) for a multi-radio Guest interface. */
	guestBridge(netName) {
		const devs = uci.sections('network', 'device');
		const ifs = uci.sections('network', 'interface');
		const used = (name) => ifs.some((i) => i.device == name);
		const base = `br-${netName}`.slice(0, 15);

		for (let i = 1; ; i++) {
			const suffix = i == 1 ? '' : String(i);
			const name = `${base.slice(0, 15 - suffix.length)}${suffix}`;

			if (used(name))
				continue;

			const ex = devs.find((d) => d.name == name);

			if (ex && (ex.type != 'bridge' || L.toArray(ex.ports).length))
				continue;

			const sid = ex ? ex['.name'] : uci.add('network', 'device');

			set.put('network', sid, 'name', name);
			set.put('network', sid, 'type', 'bridge');
			set.put('network', sid, 'bridge_empty', '1');

			return name;
		}
	},

	/* Stage network, bridge device, DHCP server and isolated fw4 zone for a Guest network. */
	stageGuestNetwork(netName, cidr) {
		const m = /^([\d.]+)\/(\d+)$/.exec(cidr);
		const bits = +m[2], ip = set.ip2n(m[1]), net = data.netOf(ip, bits);
		const dev = this.guestBridge(netName);

		uci.add('network', 'interface', netName);
		set.put('network', netName, 'proto', 'static');
		set.put('network', netName, 'device', dev);
		set.put('network', netName, 'ipaddr', m[1]);
		set.put('network', netName, 'netmask', set.bits2mask(bits));

		const dsid = uci.add('dhcp', 'dhcp', netName);
		const pool = guestDhcpPool(ip, net, bits);

		set.put('dhcp', dsid, 'interface', netName);
		set.put('dhcp', dsid, 'start', pool.start);
		set.put('dhcp', dsid, 'limit', pool.limit);
		set.put('dhcp', dsid, 'leasetime', GUEST_LEASE);
		set.put('dhcp', dsid, 'ra', 'disabled');
		set.put('dhcp', dsid, 'dhcpv6', 'disabled');

		vlan.isolate(vui.io, netName, vlan.zoneName(vui.io, netName, null), { internet: true, v6: false });
		this.vm = null;
	},

	/* Read-only details for a WiFi network; the password is never shown. */
	view(g) {
		const devs = this.devices();
		const dev = (x) => devs.find((d) => d['.name'] == x.device);
		const s = this.scheduleOf(g.ssid);
		const src = g.ifaces[0] || {};
		const rows = [
			[ _('WiFi Name'), g.ssid ],
			[ _('Local Network'), L.toArray(src.network).map((n) => this.netName(n)).join(', ') || _('Unassigned') ],
			[ _('Radio Band'), g.ifaces.map((x) => BAND[dev(x)?.band] || x.device).join(', ') ],
			[ _('Security'), SEC_NAME[enc(src)] || enc(src) ],
			[ _('Password'), (set.isOpen(enc(src)) || [ 'wpa', 'wpa2', 'wpa3', 'wpa3-mixed' ].includes(enc(src))) ? _('Not needed') : (src.key ? _('Set') : _('Not set')) ],
			[ _('Broadcasting'), g.ifaces.some((x) => !on(x.disabled)) ? _('Yes') : _('No') ],
			[ _('Hide WiFi Name'), on(src.hidden) ? _('Yes') : _('No') ],
			[ _('Client Device Isolation'), on(src.isolate) ? _('On') : _('Off') ],
			[ _('Clients'), String(this.clients(g)) ],
			[ _('Schedule'), s && s.enabled ? `${formatScheduleSummary(s)}${s.paused ? ' · ' + _('Paused') : ''}` : _('Off') ]
		];

		cui.drawer(g.ssid, () => E('div', { 'class': 'u-editor' }, [
			typeof set.readOnlyNote == 'function' ? set.readOnlyNote() : '',
			...rows.map(([ k, v ]) => E('div', { 'class': 'u-kv' }, [ E('span', {}, k), E('span', {}, v) ]))
		]));
	},

	/* preset 'iot': 2.4 GHz WPA2 for IoT devices; 'guest': isolated local Guest network + WiFi */
	edit(g, preset) {
		if (this.readOnly) return g ? this.view(g) : undefined;
		const devs = this.devices();
		if (!devs.length && !g)
			return this.list();

		const guest = !g && preset == 'guest';
		if (guest && !set.wanZone())
			return this.list();
		if (guest && (uci.sections('firewall', 'defaults')[0]?.forward || '').toUpperCase() === 'ACCEPT')
			return ui.addNotification(null, E('p', {}, [ _('Guest devices could reach other networks. Set default forwarding to Reject or Drop before creating a guest network.') ]), 'warning');
		const gp = guest ? this.guestDefaults() : null;
		const usedSubnets = guest ? set.usedSubnets(this.snap?.ifaces) : [];
		const source = g?.ifaces[0];
		const SEC = SECURITY.filter(([ mode ]) => {
			if (mode.startsWith('sae')) return L.hasSystemFeature('hostapd', 'sae');
			if (mode == 'owe') return L.hasSystemFeature('hostapd', 'owe');
			return true;
		});
		const currentSecurity = g ? enc(source) : SEC[0][0];
		const securityChoices = SEC.some(([ value ]) => value == currentSecurity)
			? SEC
			: [ [ currentSecurity, _('Current Setting: %s').format(SEC_NAME[currentSecurity] || currentSecurity) ], ...SEC ];

		const nets = set.lans().map((s) => [ s['.name'], this.netName(s['.name']) ]);
		const defaultNetwork = nets.find(([ name ]) => name == 'lan')?.[0] ?? (nets.length == 1 ? nets[0][0] : '');
		const network = g ? L.toArray(source.network)[0] || '' : defaultNetwork;
		const choices = [ [ '', g && !network ? _('Unassigned') : _('Select a Network') ], ...nets ];
		if (network && !nets.some(([ name ]) => name == network))
			choices.push([ network, this.netName(network) ]);

		const enabledRadios = devs.filter((d) => !on(d.disabled));
		const baseRadios = enabledRadios.length ? enabledRadios : devs;
		const guestRadios = baseRadios.filter((d) => d.band != '6g');
		const selected = g ? g.ifaces.map((s) => s.device) :
			(guest && guestRadios.length ? guestRadios : baseRadios).map((d) => d['.name']);
		const addsRadio = (radios) => radios.some((radio) => !selected.includes(radio));
		const netSummary = guest ? E('span') : null;
		const updateNetSummary = (cidrVal) => {
			if (!netSummary) return;
			const cm = /^([\d.]+)\/(\d+)$/.exec(cidrVal || '');
			const ip = cm && set.ip2n(cm[1]);
			const bits = cm ? +cm[2] : 0;
			const sub = ip != null && bits >= 8 && bits <= 30 ? `${set.n2ip(data.netOf(ip, bits))}/${bits}` : null;
			netSummary.textContent = sub
				? `${vui.label(gp.net)} · ${sub} · ${_('Isolated (Internet only)')}`
				: `${vui.label(gp.net)} · ${_('Isolated (Internet only)')}`;
		};
		let lastSecurity = currentSecurity;
		const f = new set.Form((form) => {
			const values = form.values();
			const { encryption } = values;
			if (encryption != lastSecurity && Object.hasOwn(PMF, encryption))
				pmf.ctl.querySelector('input[value="' + PMF[encryption] + '"]').checked = true;
			lastSecurity = encryption;
			if (guest)
				updateNetSummary(values.cidr);
		});

		f.input('ssid', _('WiFi Name'), guest ? gp.ssid : (g?.ssid || ''), {
			validate: (v) => {
				const bad = set.vSSID(v);
				if (bad)
					return bad;
				if (v != g?.ssid && this.groups().some((other) => other.mode == 'ap' && other.ssid == v))
					return _('A WiFi network with this name already exists.');
				return null;
			}
		});
		/* B20: the password right after the name, as in the 10.6 form */
		const key = personal(currentSecurity) ? source?.key || '' : '';
		f.input('key', _('Password'), key, {
			password: true, trim: false, show: (v) => personal(v.encryption),
			validate: (v, all) => {
				if (g && all.encryption == currentSecurity && v == key && !addsRadio(all.radios))
					return null;
				return set.vPSK(v, all.encryption);
			}
		});
		if (guest) {
			f.text(_('Local Network'), netSummary, {
				helpPopover: true, help: _('A new isolated network with its own subnet, DHCP server and firewall zone.')
			});
		}
		else {
			f.select('network', _('Local Network'), network, choices, {
				helpPopover: true, help: _('Devices that connect to this WiFi join the selected local network.'),
				validate: (v) => v || (g && !network) ? null : _('Choose a local network for connected devices.')
			});
		}
		f.multi('radios', _('Radio Band'), selected, devs.map((d) => {
			const label = `${BAND[d.band] || d.band} · ${d['.name']}`;
			return [ d['.name'], on(d.disabled) ? _('%s (Radio Off)').format(label) : label ];
		}), {
			helpPopover: true, help: _('The radios that broadcast this WiFi network. Devices that support both bands can switch between them.'),
			validate: (v, all) => {
				if (!v.length)
					return _('Select at least one WiFi band.');
				if (g && this.scheduleOf(g.ssid)?.paused && all.sched_enabled && addsRadio(v))
					return _('Resume this WiFi network before adding a band.');
				if ((!g || addsRadio(v) || all.encryption != currentSecurity) &&
					devs.some((d) => d.band == '6g' && v.includes(d['.name'])) &&
					![ 'sae', 'owe' ].includes(all.encryption))
					return _('Select WPA3 Personal or Enhanced Open for 6 GHz.');
				if (!SEC.some(([ value ]) => value == all.encryption) && addsRadio(v))
					return _('Choose a supported security mode before adding a band.');
				return null;
			}
		});
		f.text('', _('The selected radios are off. Enable one under Radios to start broadcasting.'), {
			show: (v) => v.radios.length > 0 && !enabledRadios.some((d) => v.radios.includes(d['.name']))
		});

		f.select('encryption', _('Security'), currentSecurity, securityChoices);
		const curSched = g ? this.scheduleOf(g.ssid) : null;
		if (g && this.schedAvailable) {
			if (this.readOnly) {
				if (curSched?.enabled) {
					f.head(_('WiFi Schedule'));
					f.text(_('Pause Schedule'), formatScheduleSummary(curSched));
				}
			}
			else {
				const curDays = curSched?.days?.length ? curSched.days.map(String) : ALL_DAYS;
				f.head(_('WiFi Schedule'));
				f.check('sched_enabled', _('Pause Schedule'), !!curSched?.enabled, _('Enable pause schedule'), {
					toggle: true,
					validate: (v, all) => {
						if (all.ssid == g.ssid)
							return null;
						if (curSched?.enabled)
							return _('Turn off the pause schedule before renaming this WiFi network.');
						if (v)
							return _('Apply the WiFi name change first, then enable a pause schedule.');
						return null;
					}
				});
				f.multi('sched_days', _('Days'), curDays, WEEKDAYS, {
					show: (v) => v.sched_enabled,
					validate: (v, all) => all.sched_enabled && !v.length ? _('Select at least one day.') : null
				});
				f.input('sched_start', _('Pause at'), curSched?.pause_start || '23:00', {
					type: 'time', placeholder: '23:00',
					show: (v) => v.sched_enabled,
					validate: (v, all) => !all.sched_enabled ? null : TIME_RE.test(v) ? null : _('Enter time as HH:MM (24-hour).')
				});
				f.input('sched_end', _('Resume at'), curSched?.pause_end || '07:00', {
					type: 'time', placeholder: '07:00',
					show: (v) => v.sched_enabled,
					validate: (v, all) => {
						if (!all.sched_enabled) return null;
						if (!TIME_RE.test(v)) return _('Enter time as HH:MM (24-hour).');
						if (v == all.sched_start) return _('Pause and resume times must differ.');
						return null;
					}
				});
				f.text('', set.info(_('Turns off this local router WiFi during the chosen hours. Reloads the radio briefly at each change; remote access points are not affected. Schedule changes save immediately.')), {
					show: (v) => v.sched_enabled
				});
				if (this.cronOk === false) {
					f.text('', set.info(_('The router schedule service (cron) is not running. Schedules will not take effect until cron is enabled.')), {
						show: (v) => v.sched_enabled
					});
				}
			}
		}
		if (g && qrPayload(source))
			f.text(_('Share WiFi'), E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.showQr(g) }, [ _('Show QR Code') ]));
		f.fold();
		if (guest) {
			f.input('cidr', _('Gateway IP/Subnet'), gp.cidr, {
				adv: true, placeholder: '192.168.10.1/24', helpPopover: true,
				help: _('Router address and subnet for the new Guest network.'),
				validate: (v) => {
					const bad = set.vCidr(v);
					if (bad)
						return bad;
					const cm = /^([\d.]+)\/(\d+)$/.exec(v);
					const bits = +cm[2], ip = set.ip2n(cm[1]), net = data.netOf(ip, bits);
					const bc = (net | (~data.maskOf(bits) >>> 0)) >>> 0;
					if (ip <= net || ip >= bc)
						return _('Enter a host address inside the subnet, not the network or broadcast address.');
					const sub = `${set.n2ip(net)}/${bits}`;
					const clash = usedSubnets.find((t) => set.overlaps(t, sub));
					return clash ? _('This subnet overlaps %s. Pick an unused address range.').format(clash) : null;
				}
			});
		}
		f.check('enabled', _('Broadcasting'), g ? g.ifaces.some((s) => !on(s.disabled)) : true, _('Broadcast this WiFi network'), { adv: true });
		f.check('hidden', _('Hide WiFi Name'), on(source?.hidden), _('Do not broadcast the name'), { adv: true });
		f.check('isolate', _('Client Device Isolation'), guest ? true : on(source?.isolate), _('Devices on this WiFi cannot reach each other'), { adv: true });
		const pmfDefault = Object.hasOwn(PMF, currentSecurity) ? PMF[currentSecurity] : '0';
		const pmf = f.radios('pmf', _('Protected Management Frames'), source?.ieee80211w ?? pmfDefault,
			[ [ '0', _('Disabled') ], [ '1', _('Optional') ], [ '2', _('Required') ] ],
			{ adv: true, show: (v) => Object.hasOwn(PMF, v.encryption),
				validate: (v, all) => PMF[all.encryption] == '2' && v != '2'
					? _('%s requires protected management frames.').format(SEC_NAME[all.encryption]) : null });
		f.input('dtim', _('DTIM Period'), source?.dtim_period || DTIM_DEF, {
			adv: true, helpPopover: true, help: _('Controls how often WiFi tells sleeping devices about waiting broadcast traffic.'),
			validate: (v) => /^\d+$/.test(v) && +v >= 1 && +v <= 255 ? null : _('Enter 1-255.')
		});
		/* Basic and full hostapd builds expose different roaming features. */
		const secured = (v) => !set.isOpen(v.encryption);
		if (L.hasSystemFeature('hostapd', '11r')) f.check('ft', _('Fast Roaming (802.11r)'), on(source?.ieee80211r), _('Quicker hand-over between access points'), {
			adv: true, show: secured, helpPopover: true,
			help: _('Devices move between access points of this network without signing in again. Some older devices cannot join a network with it on.') });
		if (L.hasSystemFeature('hostapd', '11k') && L.hasSystemFeature('hostapd', '11v')) f.check('kv', _('Handoff Suggestions (802.11k/v)'), on(source?.bss_transition) || on(source?.ieee80211k), _('Tell devices about better access points and bands'), {
			adv: true, helpPopover: true, help: _('Neighbour reports (802.11k) and BSS transition (802.11v): the router can suggest that a device move, for example to 5 GHz.') });
		f.check('m2u', _('Multicast to Unicast'), on(source?.multicast_to_unicast), _('Send multicast to each device directly'), {
			adv: true, helpPopover: true, help: _('Multicast (casting, streams) reaches each device at its own speed instead of the slowest rate.') });
		f.check('parp', _('Proxy ARP'), on(source?.proxy_arp), _('The router answers ARP for connected devices'), {
			adv: true, helpPopover: true, help: _('Fewer broadcasts over the air, so devices asleep stay asleep longer.') });
		f.check('uapsd', _('UAPSD'), source?.uapsd != '0', _('Power saving for devices that support it'), {
			adv: true, helpPopover: true, help: _('Unscheduled automatic power save delivery. Turn it off only if a device has trouble with it.') });
		f.input('rekey', _('Group Rekey Interval'), source?.wpa_group_rekey || '', {
			adv: true, show: secured, placeholder: _('Default'), helpPopover: true,
			help: _('Seconds between new group keys. Empty: the default.'),
			validate: (v) => !v || (/^\d+$/.test(v) && +v >= 0 && +v <= 604800) ? null : _('Enter 0-604800 seconds, or leave empty.') });
		f.select('macfilter', _('MAC Address Filter'), [ 'allow', 'deny' ].indexOf(source?.macfilter) >= 0 ? source.macfilter : '', [
			[ '', _('Off') ], [ 'allow', _('Allow only the listed devices') ], [ 'deny', _('Block the listed devices') ] ], { adv: true });
		f.input('maclist', _('MAC Addresses'), L.toArray(source?.maclist).join(' '), {
			adv: true, show: (v) => !!v.macfilter, placeholder: 'AA:BB:CC:DD:EE:FF',
			help: _('Separate addresses with spaces.'),
			validate: (v, all) => {
				const l = data.splitList(v);
				if (all.macfilter == 'allow' && !l.length) return _('List at least one device, or nobody can join.');
				return l.every((m) => data.MAC.test(m)) ? null : _('Use addresses like AA:BB:CC:DD:EE:FF.');
			} });

		/* the IoT preset (list: Create IoT Network): 2.4 GHz only, WPA2 with
		   PMF off and devices kept apart, which old IoT devices need */
		if (!g && preset == 'iot') {
			const two = devs.filter((d) => d.band == '2g').map((d) => d['.name']);
			f.rows.forEach((r) => {
				const el = r.ctl?.querySelector?.('select') || (r.ctl?.tagName == 'SELECT' ? r.ctl : null);
				if (r.key == 'encryption' && el) el.value = 'psk2';
				if (r.key == 'radios') r.ctl.querySelectorAll('input').forEach((c, i) => c.checked = two.indexOf(devs[i]['.name']) >= 0);
				if (r.key == 'isolate') r.ctl.querySelector('input').checked = true;
				if (r.key == 'pmf') r.ctl.querySelectorAll('input').forEach((c) => c.checked = c.value == '0');
				if (r.key == 'ssid') r.ctl.querySelector?.('input') ? r.ctl.querySelector('input').value = 'IoT' : (r.ctl.value = 'IoT');
			});
		}

		if (guest)
			updateNetSummary(gp.cidr);

		const initial = f.values();
		if (this.readOnly) {
			f.refresh();
			f.node.querySelectorAll('input, select, textarea, button').forEach((el) => { el.disabled = true; });
			cui.drawer(g.ssid, () => E('div', { 'class': 'u-editor' }, [
				typeof set.readOnlyNote == 'function' ? set.readOnlyNote() : '',
				f.node
			]));
			return;
		}
		/* B06/WF03: the editor is the 400 px drawer over the list, as on
		   Networks; Save for Later joins Create once something is entered */
		cui.drawer(g ? g.ssid : guest ? _('Create Guest Network') : _('Create WiFi Network'), (close) => set.editor({
			creating: !g, section: g ? g.ifaces.map((s) => [ 'wireless', s['.name'] ]) : null,
			applyLabel: !g ? _('Create') : null,
			note: guest ? _('Set up on this router only. Other access points need this network added separately.') : null,
			form: f,
			back: () => { close(); this.list(); },
			saved: () => { close(); this.list(); },
			save: (v) => this.save(g, guest ? Object.assign({}, v, { network: gp.net }) : v, initial, guest ? gp : null),
			remove: g ? async () => {
				if (this.schedAvailable && !this.readOnly && this.scheduleOf(g.ssid) && callDeleteSchedule) {
					const res = await callDeleteSchedule(g.ssid);
					if (!res?.ok)
						throw new Error(res?.error || _('Could not remove WiFi schedule.'));
					if (Array.isArray(res.schedules)) {
						this.schedules = res.schedules;
						this.cronOk = res.cron_ok !== false;
					}
				}
				g.ifaces.forEach((s) => uci.remove('wireless', s['.name']));
			} : null,
			removeLabel: _('Remove WiFi'),
			removeText: curSched?.enabled
				? _('Remove the WiFi network %s from every radio? Its pause schedule will be removed immediately.').format(g?.ssid)
				: _('Remove the WiFi network %s from every radio?').format(g?.ssid)
		}));
	},

	/* Show the QR only on request, from the saved config. Pending changes
	 * mean the saved values are not what the router is running yet. */
	showQr(g) {
		const sec = g?.ifaces?.[0];
		const payload = qrPayload(sec);
		if (!payload) return;

		const open = () => {
			const qr = E('div', { 'style': 'max-width:240px;margin:12px auto;background:#fff;padding:8px;border-radius:4px' });
			const msg = E('span', { 'class': 'u-muted', 'role': 'status' });

			ui.showModal(_('WiFi QR Code'), [
				E('p', {}, [ _('Scan this code to join %s.').format(sec.ssid) ]),
				qr,
				msg,
				E('div', { 'class': 'right' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Close') ]) ])
			]);

			Promise.resolve().then(() => L.require('uqr')).then((uqr) => {
				const svg = E(uqr.renderSVG(payload, { pixelSize: 4, whiteColor: 'white', blackColor: 'black' }));

				/* uqr sets no viewBox, so the code would not scale to its box */
				svg.setAttribute('viewBox', `0 0 ${svg.getAttribute('width')} ${svg.getAttribute('height')}`);
				svg.setAttribute('style', 'width:100%;height:auto;display:block');
				svg.setAttribute('role', 'img');
				svg.setAttribute('aria-label', _('QR code to join %s').format(sec.ssid));
				dom.content(qr, svg);
			}).catch(() => {
				qr.remove();
				dom.content(msg, [ _('QR codes need the luci-lib-uqr package.'), ' ',
					E('a', { 'class': 'u-link', 'href': L.url('admin/settings/management') }, [ _('Open Feature dependencies') ]) ]);
			});
		};

		const refuse = (text) => ui.showModal(_('WiFi QR Code'), [
			E('p', {}, [ text ]),
			E('div', { 'class': 'right' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Close') ]) ])
		]);

		/* rejects, unlike set.pending(), so a failed check is not read as no changes */
		const callChanges = rpc.declare({ object: 'uci', method: 'changes', expect: { 'changes': {} }, reject: true });

		return callChanges().then((c) => c?.wireless?.length
			? refuse(_('Apply pending WiFi changes before showing the QR code.')) : open(),
		() => refuse(_('Could not check for pending WiFi changes. Close this and try again.')));
	},

	async saveSchedule(g, v) {
		if (!g || !this.schedAvailable || this.readOnly)
			return false;

		const curSched = this.scheduleOf(g.ssid);
		const daysChanged = (v.sched_days || []).slice().sort().join() != (curSched?.days || []).slice().sort().join();
		const timeChanged = v.sched_start != curSched?.pause_start || v.sched_end != curSched?.pause_end;
		let res = null;

		if (v.sched_enabled) {
			if (!curSched?.enabled || daysChanged || timeChanged) {
				res = await callSetSchedule(g.ssid, true, (v.sched_days || []).map(Number), v.sched_start, v.sched_end);
				if (!res?.ok)
					throw new Error(res?.error || _('Could not save WiFi schedule.'));
			}
		}
		else if (curSched?.enabled && callDeleteSchedule) {
			res = await callDeleteSchedule(g.ssid);
			if (!res?.ok)
				throw new Error(res?.error || _('Could not remove WiFi schedule.'));
		}

		if (Array.isArray(res?.schedules)) {
			this.schedules = res.schedules;
			this.cronOk = res.cron_ok !== false;
		}
		if (res?.resumed || res?.reloaded) this.refreshWireless = true;
		if (this.refreshWireless) {
			uci.unload('wireless');
			await uci.load('wireless');
			this.refreshWireless = false;
		}
		return !!curSched?.paused && g.ifaces.some((s) => {
			const iface = uci.get('wireless', s['.name']);
			return iface?.ssid == g.ssid && !on(iface.disabled);
		});
	},

	async save(g, v, initial, guest) {
		if (this.readOnly) return false;
		const resumed = await this.saveSchedule(g, v);
		if (g && this.scheduleOf(g.ssid)?.paused && v.radios.some((name) => !g.ifaces.some((s) => s.device == name)))
			throw new Error(_('The schedule paused this WiFi network. Resume it before adding a band.'));
		const wirelessChanged = !g || !!guest || Object.keys(v).some((k) =>
			!SCHED_KEYS.has(k) && JSON.stringify(v[k]) != JSON.stringify(initial[k]));
		if (!wirelessChanged)
			return false;
		if (guest)
			this.stageGuestNetwork(guest.net, v.cidr);

		const source = g?.ifaces[0];
		const guestNetwork = guest || (/^guest\d*$/.test(v.network) && set.zoneOf(v.network)?.name?.startsWith('net_guest'));
		const securityChanged = v.encryption != initial.encryption;
		const open = set.isOpen(v.encryption);

		for (const d of this.devices()) {
			const name = d['.name'];
			const ex = g?.ifaces.find((s) => s.device == name);

			if (!v.radios.includes(name)) {
				if (ex)
					uci.remove('wireless', ex['.name']);
				continue;
			}

			const sid = ex ? ex['.name'] : uci.add('wireless', 'wifi-iface');
			const put = (k, val) => set.put('wireless', sid, k, val);
			/* Each band can have different legacy settings. Only change edited fields. */
			const putChanged = (field, option, val) => {
				if (!ex || v[field] != initial[field])
					put(option, val);
			};

			if (!ex) {
				put('device', name);
				put('mode', 'ap');
			}

			putChanged('ssid', 'ssid', v.ssid);
			putChanged('network', 'network', source && v.network == initial.network ? source.network : v.network);
			putChanged('encryption', 'encryption', !securityChanged ? source?.encryption ?? v.encryption : v.encryption);
			if (!ex || securityChanged || v.key != initial.key)
				put('key', open ? null : v.key);
			putChanged('hidden', 'hidden', v.hidden ? '1' : null);
			putChanged('isolate', 'isolate', v.isolate ? '1' : null);
			if (guestNetwork && v.isolate && (!ex || v.isolate != initial.isolate || v.network != initial.network))
				put('bridge_isolate', '1');
			else if ((!v.isolate || !guestNetwork) && (!ex || v.isolate != initial.isolate || v.network != initial.network))
				put('bridge_isolate', null);
			if (!ex || securityChanged || v.pmf != initial.pmf)
				put('ieee80211w', v.encryption == 'none' || (ex?.ieee80211w == null && v.pmf == PMF[v.encryption]) ? null : v.pmf);
			putChanged('dtim', 'dtim_period', v.dtim == DTIM_DEF ? null : v.dtim);
			if (!ex)
				put('disabled', (resumed && v.enabled == initial.enabled ? true : v.enabled) ? null : '1');
			else if (v.enabled != initial.enabled)
				put('disabled', v.enabled ? null : '1');
			/* 802.11r with keys made on this router (no key exchange setup) */
			if (v.ft != null && (!ex || v.ft != initial.ft || securityChanged)) {
				const ft = v.ft && !open;
				put('ieee80211r', ft ? '1' : null);
				put('ft_psk_generate_local', ft && personal(v.encryption) ? '1' : null);
			}
			if (v.kv != null && (!ex || v.kv != initial.kv)) {
				put('ieee80211k', v.kv ? '1' : null);
				put('bss_transition', v.kv ? '1' : null);
			}
			putChanged('m2u', 'multicast_to_unicast', v.m2u ? '1' : null);
			putChanged('parp', 'proxy_arp', v.parp ? '1' : null);
			putChanged('uapsd', 'uapsd', v.uapsd ? null : '0');
			putChanged('rekey', 'wpa_group_rekey', open ? null : v.rekey || null);
			if (!ex || v.macfilter != initial.macfilter || v.maclist != initial.maclist) {
				put('macfilter', v.macfilter || null);
				put('maclist', v.macfilter ? data.splitList(v.maclist).map((m) => m.toUpperCase()) : null);
			}
		}
	},

	editRadio(name) {
		if (this.readOnly) return;
		const d = this.devices().filter((x) => x['.name'] == name)[0];

		if (!d)
			return this.list();

		const info = this.rinfo[name]?.iwinfo || {};
		/* widths: see widths() for why 160 MHz is offered only when the phy check passes */
		const fam = this.fam(d);
		const curW = widthOf(d.htmode);
		const widths = this.widths(d);
		const ai = this.aiRadio(name);
		const caps = this.caps(d);
		const dfsOk = chanai.dfsOk(ai);
		const edge = chanai.edge(ai, d.country);
		const plan = planOf(d);

		return Promise.all([ set.freqs(name), set.powers(name) ]).then(([ freqs, powers ]) => {
			const f = new set.Form();
			const fl = freqs.filter((c) => c.channel);
			const isDfs = (ch) => d.band == '5g' && fl.some((c) => c.channel == ch && chanai.isDfs(ai, c.channel, c.mhz));
			/* DFS channels: unavailable unless Channel AI's phy readout says
			   the radio has usable radar detection; an unknown state counts
			   as unavailable (the readout works while the radio is off) */
			const dfsTag = (c) => !isDfs(c.channel) || dfsOk ? '' : caps?.dfs.known ? ` · ${_('DFS, not available')}` : ` · ${_('DFS, radar detection not checked')}`;
			const chans = [ [ 'auto', plan.length ? _('Auto (from your channel plan)') : _('Auto') ] ]
				.concat(fl.filter((c) => !c.restricted && !(c.flags || []).includes('no_ir')).map((c) => [ String(c.channel), `${c.channel} (${c.mhz} MHz)${dfsTag(c)}` ]));
			/* 160 MHz blocks this radio may use: never past the band edge (no
			   centre 163 under IN), never DFS without radar detection */
			const ok160 = blocksOf(fl, '5g', 160, chanai.blocks(this.ai)).filter((b) => b.every((c) => !c.restricted && (c.flags || []).indexOf('no_160mhz') < 0 && (dfsOk || !isDfs(c.channel))) &&
				!(edge && b[b.length - 1].mhz + 10 > edge));

			if (d.channel && d.channel != 'auto' && !chans.some((c) => c[0] == String(d.channel)))
				chans.push([ String(d.channel), String(d.channel) ]);

			f.text(_('Radio'), `${BAND[d.band] || d.band} · ${info.hardware?.name || name} (${info.hwmodes_text || ''})`);
			if (this.uplinkNote(name))
				f.text('', set.info(this.uplinkNote(name)));
			f.check('enabled', _('Enabled'), !on(d.disabled), _('Radio on'),
				{ help: _('Turning a radio on starts broadcasting every enabled WiFi network on it.') });
			const chSel = f.select('channel', _('Channel'), d.channel || 'auto', chans, {
				help: plan.length ? _('Auto picks from the channels left on in the Channel Plan.') : null,
				validate: (v, all) => all.enabled && v != String(d.channel || 'auto') && isDfs(v) && !dfsOk ?
					(caps?.dfs.known ? _('Channel %s is a DFS channel, and this radio has no usable radar detection.').format(v) :
						_('Channel %s is a DFS channel, and this radio\'s radar detection could not be checked.').format(v)) : null
			});

			/* the configured channel stays selectable, so the form loads as saved */
			if (d.band == '5g' && !dfsOk)
				Array.from(chSel.ctl.options).forEach((o) => { if (isDfs(o.value) && o.value != String(d.channel)) o.disabled = true; });

			/* IoT on 2.4 GHz: WiFi 4 only (802.11n, 20 MHz: htmode HT20), which
			   many smart plugs and bulbs need to join reliably */
			if (d.band == '2g' && this.htmodes(d).includes('HT20') && widths.length > 1) f.check('wifi4', _('IoT Mode'), d.htmode == 'HT20', _('Force WiFi 4 (802.11n, 20 MHz)'), {
				help: _('For smart plugs, bulbs and other IoT devices that fail to join a WiFi 6/7 network. Every network on this radio uses it. For a fixed channel, pick %s above.').format(joinList(chanai.default2g(this.ai), _('%s or %s'))) });
			if (widths.length) f.chips('width', _('Channel Width (MHz)'), curW || widths[0], widths.map((w) => [ w, w ]), {
				show: (v) => !v.wifi4,
				cls: 'u-wf-wch', helpPopover: true, help: _('Available widths depend on the radio, its driver and the radio rules. 160 MHz is offered only when this radio can use it.'),
				validate: (v, all) => {
					if (v != '160' || !all.enabled || (v == curW && all.channel == (d.channel || 'auto'))) return null;
					if (!caps?.w160.available) return caps?.w160.text || _('160 MHz is not available on this radio.');
					/* no block: usually the country (world rules allow no radar
					   channels, and every 160 MHz block needs some) */
					if (!ok160.length) return (all.country || d.country) ?
						_('No 160 MHz block is usable with these radio rules. Allow DFS channels, or pick 80 MHz.') :
						_('No 160 MHz block is usable without a country: set the Country/Region first (160 MHz needs radar (DFS) channels).');
					if (all.channel == 'auto') return null;
					return ok160.some((b) => b.some((c) => String(c.channel) == all.channel)) ? null :
						_('At 160 MHz pick a channel in %s.').format(ok160.map((b) => `${b[0].channel}-${b[b.length - 1].channel}`).join(', '));
				}
			});
			if (curW == '160' && !caps?.w160.available)
				f.text('', _('The configured 160 MHz width could not be verified here.'), { show: (v) => v.width == '160' });
			if (caps) {
				f.text(_('DFS Channels'), caps.dfs.text);
				f.text(_('160 MHz'), caps.w160.text);
			}
			if (d.txpower && !powers.some((p) => p.dbm == d.txpower))
				powers = powers.concat([ { dbm: d.txpower } ]);
			f.select('txpower', _('Transmit Power'), d.txpower || '', [ [ '', _('Auto') ] ].concat(powers.map((p) => [ String(p.dbm), p.mw == null ? `${p.dbm} dBm` : `${p.dbm} dBm (${p.mw} mW)` ])));
			/* OpenWrt's cell density: the lowest basic and supported rate */
			f.select('density', _('Minimum Data Rate'), [ '2', '3' ].indexOf(String(d.cell_density)) >= 0 ? String(d.cell_density) : '', [
				[ '', _('Auto (6 Mbps)') ], [ '2', _('12 Mbps') ], [ '3', _('24 Mbps') ] ], {
				helpPopover: true, help: _('Devices far away or on old WiFi cannot connect below this rate, which keeps slow devices from holding up the radio. Higher values shrink the range.') });
			f.input('country', _('Country Code'), d.country || '', { placeholder: info.country || '00',
				validate: (v) => set.vCountry(v) });

			const initial = f.values();
			cui.drawer(`${_('Radio')} ${BAND[d.band] || name}`, (close) => set.editor({
				form: f, section: [ 'wireless', name ],
				back: close,
				saved: () => { close(); this.list(); },
				save: (v) => {
					const put = (k, val) => set.put('wireless', name, k, val);

					if (v.enabled != initial.enabled) put('disabled', v.enabled ? null : '1');
					for (const key of [ 'channel', 'txpower', 'country' ])
						if (v[key] != initial[key]) put(key, v[key] || null);
					if (v.width != initial.width || v.wifi4 != initial.wifi4) {
						const mode = v.wifi4 ? 'HT20' : `${fam}${v.width}`;
						if (this.htmodes(d).includes(mode)) put('htmode', mode);
					}
					if (v.density != initial.density) put('cell_density', v.density || null);
				}
			}));
		});
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
