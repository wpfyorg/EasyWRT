'use strict';
'require baseclass';
'require dom';
'require uci';
'require ui';
'require rpc';
'require cortex.data as data';
// Modified by EasyWRT on 2026-12-22; based on luci-cortex by dtechterminal.

/*
 * Building blocks for the Cortex settings pages (WiFi, Networks, Internet,
 * Security, System): bordered boxes, list tables, a two-column form with
 * validation and dependent rows, and the editor page with its action bar.
 * Editors only stage UCI changes; applying goes through LuCI's own
 * ui.changes.apply() (Save & Apply with rollback). Licensed to the public
 * under the Apache License 2.0.
 */

const callFreqs = rpc.declare({ object: 'iwinfo', method: 'freqlist', params: [ 'device' ], expect: { 'results': [] } });
const callPowers = rpc.declare({ object: 'iwinfo', method: 'txpowerlist', params: [ 'device' ], expect: { 'results': [] } });
/* the interface dump, the radios and the built-in ports come from data.js
 * (data.ifaces(), radios(), ports()): one request per page load */
const callChanges = rpc.declare({ object: 'uci', method: 'changes', expect: { 'changes': {} } });
/* the setup wizard and Settings > System share these */
const callTimezones = rpc.declare({ object: 'luci', method: 'getTimezones', expect: { '': {} } });
const callCountries = rpc.declare({ object: 'iwinfo', method: 'countrylist', params: [ 'device' ], expect: { results: [] } });
const callSetPassword = rpc.declare({ object: 'luci', method: 'setPassword', params: [ 'username', 'password' ], expect: { result: false } });
const callReboot = rpc.declare({ object: 'system', method: 'reboot', expect: { result: 0 } });
const callArmRollback = rpc.declare({ object: 'cortex.wan', method: 'rollback_arm', params: [ 'timeout', 'from', 'sid', 'configs' ] });
const callRollbackConfirm = rpc.declare({ object: 'cortex.wan', method: 'rollback_confirm' });
const callUciApply = rpc.declare({ object: 'uci', method: 'apply', params: [ 'timeout', 'rollback' ] });

/* the address helpers are data.js's */
const IP4 = data.IP4;
const ip2n = data.ip2n;
const n2ip = data.n2ip;
const v6expand = data.v6expand;

let nextHelpId = 0;

/*
 * Network protocols, one list each. Upstream connections (WAN_PROTO; a
 * static interface can be either), VPNs and tunnels are not local
 * networks. Unencrypted tunnels count as tunnels, not VPNs, for now.
 */
const WAN_PROTO = /^(dhcp|dhcpv6|pppoe|pppoa|3g|qmi|ncm|mbim|wwan|modemmanager|static)$/;
const VPN_PROTO = /^(wireguard|amneziawg|openvpn|l2tp|pptp|vpnc|openconnect|strongswan)$/;
const TUNNEL_PROTO = /^(6in4|6to4|6rd|dslite|map|gre|vxlan)$/;
const isLocalProto = (p) => p == 'static' || !(WAN_PROTO.test(p || '') || VPN_PROTO.test(p || '') || TUNNEL_PROTO.test(p || ''));

/* the connection types the Internet editors manage, and their short names */
const EDITABLE_PROTO = [ 'dhcp', 'static', 'pppoe' ];
const PROTO_LABEL = { dhcp: 'DHCP', static: _('Static IP'), pppoe: 'PPPoE', dhcpv6: 'DHCPv6' };

/* the option on a section a mode switch adds (the WiFi repeater's relay
 * interface, Bridge mode's bridge device) that lists the values it replaced,
 * so undoing it puts them back (cortex/repeater.js, cortex/bridge.js) */
const SAVED_OPT = 'cortex_saved';

/* the firewall zone of the Internet side; fw4 zone names are at most 11 characters */
const WAN_ZONE = 'wan';
const ZONE_NAME_MAX = 11;

const isWanZone = (z) => (typeof z == 'string' ? z : z?.name) == WAN_ZONE;
const zonesOf = (n) => uci.sections('firewall', 'zone').filter((z) => L.toArray(z.network).indexOf(n) >= 0);
/* the dhcp sections of network n: those with `option interface n`, and
   one named after n that has no interface option (networks.js removes
   that with the network, so every lookup sees the same sections) */
const dhcpsOf = (n) => uci.sections('dhcp', 'dhcp').filter((d) => (d.interface || d['.name']) == n);
const vIfName = (v) => /^[a-zA-Z0-9_]{1,15}$/.test(v || '') ? null : _('Use 1-15 letters, digits or underscores.');

/* dnsmasq's DHCP pool defaults (OpenWrt), what an empty option means */
const DHCP_DEFAULTS = { start: 100, limit: 150, leasetime: '12h' };

const VLAN_MIN = 1, VLAN_MAX = 4094;
const MTU_MIN = 576, MTU_MAX = 9000;
/* router admin password */
const ADMIN_PW_MIN = 8;

/* Wi-Fi security: the personal (passphrase) modes, the open ones, and an
 * "encryption" value without its +cipher suffix */
const PERSONAL_SEC = [ 'psk2', 'sae-mixed', 'sae' ];
const OPEN_ENC = [ 'none', 'owe' ];
const enc = (s) => String(s?.encryption || 'none').split('+')[0];
/* bytes of a string in UTF-8 (SSIDs and passphrases count bytes) */
const utf8len = (s) => new TextEncoder().encode(String(s ?? '')).length;
/* 64 hex digits are a raw PSK in these modes (hostapd wpa_psk) */
const RAW_PSK = [ 'psk', 'psk2', 'psk-mixed', 'sae-mixed' ];

/* the short name of each wireless "encryption" value, for every page that
 * shows one (Overview, WiFi, setup summary) */
const SEC_NAME = { psk: 'WPA', psk2: 'WPA2', 'psk-mixed': 'WPA/WPA2', sae: 'WPA3', 'sae-mixed': 'WPA2/WPA3', owe: _('Enhanced Open'), none: _('Open'),
	wpa: 'WPA Enterprise', wpa2: 'WPA2 Enterprise', wpa3: 'WPA3 Enterprise', 'wpa3-mixed': 'WPA2/WPA3 Enterprise' };


function quiet(p, fb) {
	return Promise.resolve(p).catch(() => fb);
}

const Form = baseclass.extend({
	__init__(onchange) {
		this.rows = [];
		this.onchange = onchange;
		this.node = E('div', { 'class': 'u-form' });
	},

	/* f: { key, label, help, helpPopover, icon, show(values), validate(v, values), get(), set(v), ctl }
	   icon: a sprite icon name, drawn in a tile in front of the row */
	add(f, label) {
		const err = E('div', { 'class': 'u-ferr' });
		const hint = f.help && E('div', { 'class': 'u-fhelp' }, Array.isArray(f.help) ? f.help : [ f.help ]);
		const heading = E('div', { 'class': 'u-flabel' }, [ label || '' ]);
		const popover = hint && f.helpPopover && typeof label == 'string' && label && 'showPopover' in HTMLElement.prototype;
		if (popover) {
			const id = `u-field-help-${++nextHelpId}`;
			hint.id = id;
			hint.setAttribute('popover', 'auto');
			heading.appendChild(E('button', {
				'type': 'button', 'class': 'u-help-trigger', 'popovertarget': id,
				'aria-label': _('Help for %s').format(label)
			}, [ data.icon('info') ]));
			heading.appendChild(hint);
		}
		const ctl = E('div', { 'class': 'u-fctl' }, [ f.ctl, !popover && hint ? hint : '', err ]);

		f.err = err;
		f.row = f.icon ?
			E('div', { 'class': `u-frow u-frow-ic${f.cls ? ` ${f.cls}` : ''}` }, [
				E('span', { 'class': 'u-frow-icon' }, [ data.icon(f.icon) ]), E('div', { 'class': 'u-frow-main' }, [ heading, ctl ]) ]) :
			E('div', { 'class': `u-frow${f.cls ? ` ${f.cls}` : ''}` }, [ heading, ctl ]);
		f.init = JSON.stringify(f.get ? f.get() : null);
		this.rows.push(f);
		this.node.appendChild(f.row);

		return f;
	},

	changed() {
		this.refresh();
		this.onchange?.(this);
		this.node.dispatchEvent(new Event('cortex-form-change'));
	},

	input(key, label, val, o) {
		o = o || {};

		const i = E('input', { 'type': o.password ? 'password' : (o.type || 'text'), 'class': 'cbi-input-text', 'value': val ?? '',
			'aria-label': typeof label == 'string' && label ? label : null, 'placeholder': o.placeholder || '',
			'autocomplete': o.password ? 'new-password' : 'off', 'input': () => this.changed() });
		const ctl = o.password ? E('div', { 'class': 'u-pw' }, [ i, E('button', {
			'type': 'button', 'class': 'u-pw-reveal', 'aria-label': _('Show password'), 'aria-pressed': 'false',
			'click': (ev) => {
				const show = i.type === 'password';
				i.type = show ? 'text' : 'password';
				ev.currentTarget.setAttribute('aria-pressed', String(show));
				ev.currentTarget.setAttribute('aria-label', show ? _('Hide password') : _('Show password'));
				dom.content(ev.currentTarget, data.icon(show ? 'eye-off' : 'eye'));
			}
		}, [ data.icon('eye') ]) ]) : i;

		return this.add(Object.assign({ key, ctl, get: () => o.trim === false ? i.value : i.value.trim(), set: (v) => { i.value = v ?? ''; } }, o), label);
	},

	select(key, label, val, choices, o) {
		const s = E('select', { 'class': 'cbi-input-select', 'aria-label': typeof label == 'string' && label ? label : null,
			'change': () => this.changed() },
			choices.map(([ v, t ]) => E('option', { 'value': v, 'selected': String(v) == String(val ?? '') ? '' : null }, [ t ])));

		return this.add(Object.assign({ key, ctl: s, get: () => s.value }, o), label);
	},

	/* o.toggle: a switch at the end of the line instead of a checkbox in front */
	check(key, label, val, text, o) {
		const c = E('input', { 'type': 'checkbox', 'checked': val ? '' : null, 'change': () => this.changed() });
		const ctl = o?.toggle ?
			E('label', { 'class': 'u-fcheck u-ftoggle' }, [ E('span', {}, [ text || '' ]), (c.className = 'u-toggle', c.setAttribute('role', 'switch'), c) ]) :
			E('label', { 'class': 'u-fcheck' }, [ c, text ? E('span', {}, [ text ]) : '' ]);

		return this.add(Object.assign({ key, ctl, get: () => c.checked }, o), label);
	},

	/* checkboxes for several values: choices [[v, text]], val: [v...] */
	multi(key, label, val, choices, o) {
		const boxes = choices.map(([ v, t ]) => [ v, E('input', { 'type': 'checkbox', 'checked': (val || []).indexOf(v) >= 0 ? '' : null, 'change': () => this.changed() }), t ]);

		return this.add(Object.assign({ key, ctl: E('div', { 'class': 'u-fradios', 'role': 'group', 'aria-label': label }, boxes.map(([ , c, t ]) => E('label', { 'class': 'u-fcheck' }, [ c, E('span', {}, [ t ]) ]))),
			get: () => boxes.filter((b) => b[1].checked).map((b) => b[0]) }, o), label);
	},

	/* an ordered pick list (codec preference): choices [[v, text, note]];
	 * the ticked ones in val come first, in val's order, then the rest in
	 * choices order. Up/down move a row; the value is the ticked rows in
	 * the order shown. note: a short muted remark after the text. */
	order(key, label, val, choices, o) {
		const picked = (val || []).filter((v) => choices.some((c) => c[0] == v));
		const rest = choices.map((c) => c[0]).filter((v) => picked.indexOf(v) < 0);
		const byV = {};
		const list = E('ol', { 'class': 'u-forder', 'aria-label': label });
		const move = (li, dir) => {
			const to = dir < 0 ? li.previousElementSibling : li.nextElementSibling;

			if (!to) return;
			list.insertBefore(li, dir < 0 ? to : to.nextElementSibling);
			sync();
			li.querySelector(dir < 0 ? '.u-forder-up' : '.u-forder-dn')?.focus();
			this.changed();
		};
		/* no "up" on the first row, no "down" on the last */
		const sync = () => Array.prototype.forEach.call(list.children, (li, i, all) => {
			li.querySelector('.u-forder-up').hidden = i == 0;
			li.querySelector('.u-forder-dn').hidden = i == all.length - 1;
		});

		choices.forEach(([ v, t, note ]) => {
			const box = E('input', { 'type': 'checkbox', 'checked': picked.indexOf(v) >= 0 ? '' : null, 'change': () => this.changed() });
			const li = E('li', { 'data-v': v }, [
				E('label', { 'class': 'u-fcheck' }, [ box, E('span', {}, [ t ]), note ? E('span', { 'class': 'u-forder-note' }, [ note ]) : '' ]),
				E('span', { 'class': 'u-forder-btns' }, [
					E('button', { 'type': 'button', 'class': 'u-forder-up', 'aria-label': _('Move %s up').format(t), 'data-tip': _('Move up'),
						'click': (ev) => move(ev.currentTarget.closest('li'), -1) }, [ data.icon('chevron-up') ]),
					E('button', { 'type': 'button', 'class': 'u-forder-dn', 'aria-label': _('Move %s down').format(t), 'data-tip': _('Move down'),
						'click': (ev) => move(ev.currentTarget.closest('li'), 1) }, [ data.icon('chevron-down') ])
				])
			]);

			byV[v] = li;
		});
		picked.concat(rest).forEach((v) => list.appendChild(byV[v]));
		sync();

		return this.add(Object.assign({ key, ctl: list,
			get: () => Array.prototype.filter.call(list.children, (li) => li.querySelector('input').checked).map((li) => li.getAttribute('data-v')) }, o), label);
	},

	/* choices: [[v, text, disabled]] */
	radios(key, label, val, choices, o) {
		const name = `r${Math.random().toString(36).slice(2, 8)}`;
		const rs = choices.map(([ v, t, dis ]) => [ v, E('input', { 'type': 'radio', 'name': name, 'value': v, 'checked': String(v) == String(val) ? '' : null,
			'disabled': dis ? '' : null, 'change': () => this.changed() }), t ]);

		return this.add(Object.assign({ key, ctl: E('div', { 'class': 'u-fradios', 'role': 'radiogroup', 'aria-label': label }, rs.map(([ , r, t ]) => E('label', { 'class': `u-fcheck${r.disabled ? ' u-fdis' : ''}` }, [ r, E('span', {}, [ t ]) ]))),
			get: () => (rs.filter((r) => r[1].checked)[0] || [ '' ])[0] }, o), label);
	},

	/* choice cards: choices [[v, title, description, icon, disabled]]; one
	   radio group, so arrow keys and screen readers work as for radios */
	cards(key, label, val, choices, o) {
		const name = `c${Math.random().toString(36).slice(2, 8)}`;
		const rs = choices.map(([ v, title, desc, icon, dis ]) => {
			const r = E('input', { 'type': 'radio', 'name': name, 'value': v, 'checked': String(v) == String(val) ? '' : null,
				'disabled': dis ? '' : null, 'change': () => this.changed() });

			return [ v, r, E('label', { 'class': `u-card${dis ? ' u-fdis' : ''}` }, [ r,
				icon ? E('span', { 'class': 'u-card-ic' }, [ data.icon(icon) ]) : '',
				E('span', { 'class': 'u-card-txt' }, [ E('strong', {}, [ title ]), desc ? E('span', {}, [ desc ]) : '' ]),
				E('span', { 'class': 'u-card-tick' }, [ data.icon('check') ]) ]) ];
		});

		return this.add(Object.assign({ key, ctl: E('div', { 'class': 'u-cards', 'role': 'radiogroup', 'aria-label': typeof label == 'string' ? label : null }, rs.map((r) => r[2])),
			get: () => (rs.filter((r) => r[1].checked)[0] || [ '' ])[0] }, o), label);
	},

	/* segmented chips (channel width) */
	chips(key, label, val, choices, o) {
		let cur = String(val);
		const take = (index) => {
			cur = String(choices[index][0]);
			buttons.forEach((button, i) => {
				button.setAttribute('aria-checked', String(i === index));
				button.tabIndex = i === index ? 0 : -1;
			});
			buttons[index].focus();
			this.changed();
		};
		const active = choices.findIndex(([ v ]) => String(v) === cur);
		const buttons = choices.map(([ , text ], index) => E('button', { 'type': 'button', 'role': 'radio',
			'aria-checked': String(index === active), 'tabindex': index === Math.max(active, 0) ? 0 : -1,
			'click': () => take(index), 'keydown': (ev) => {
				const move = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[ev.key];
				if (move) {
					ev.preventDefault();
					take((index + move + choices.length) % choices.length);
				}
			}
		}, [ text ]));
		const box = E('div', { 'class': 'u-chips', 'role': 'radiogroup', 'aria-label': label }, buttons);

		return this.add(Object.assign({ key, ctl: box, get: () => cur }, o), label);
	},

	/* static content row */
	text(label, node, o) {
		return this.add(Object.assign({ ctl: E('div', { 'class': 'u-fstatic' }, [ node ]) }, o), label);
	},

	head(title, o) {
		const h = E('div', { 'class': 'u-fhead' }, [ title ]);

		this.node.appendChild(h);
		this.rows.push(Object.assign({ row: h }, o));

		return h;
	},

	/* "Advanced" switch: rows added after it with { adv: true } follow it */
	fold(title) {
		this.advOpen = false;

		this.foldButton = E('button', { 'type': 'button', 'class': 'u-fold', 'aria-expanded': 'false', 'click': () => {
			this.advOpen = !this.advOpen;
			this.refresh();
		} }, [ title || _('Advanced'), data.icon('chevron-down') ]);

		this.node.appendChild(E('div', { 'class': 'u-frow u-frow-fold' }, [ E('div', { 'class': 'u-flabel' }), this.foldButton ]));
	},

	values() {
		const v = {};

		this.rows.forEach((f) => { if (f.key && f.get) v[f.key] = f.get(); });

		return v;
	},

	refresh() {
		const v = this.values();
		this.foldButton?.setAttribute('aria-expanded', String(this.advOpen));

		this.rows.forEach((f) => {
			const on = (!f.show || f.show(v)) && (!f.adv || this.advOpen);

			f.row.hidden = !on;
			f.off = !(!f.show || f.show(v));
		});
	},

	dirty() {
		return this.rows.some((f) => f.key && f.get && JSON.stringify(f.get()) != f.init);
	},

	markClean(values) {
		this.rows.forEach((f) => {
			if (f.key && f.get)
				f.init = JSON.stringify(values[f.key]);
		});
	},

	/* Marks invalid rows; returns true when all visible rows are valid. */
	validate() {
		const v = this.values();
		let ok = true;

		this.rows.forEach((f) => {
			const msg = (!f.off && f.validate) ? f.validate(v[f.key], v) : null;

			if (!f.err)
				return;

			dom.content(f.err, msg || '');
			f.row.classList.toggle('u-invalid', !!msg);

			if (msg && ok && f.adv && !this.advOpen) {
				this.advOpen = true;
				this.refresh();
			}

			ok = ok && !msg;
		});

		if (!ok)
			this.node.querySelector('.u-invalid')?.scrollIntoView({ block: 'center', behavior: 'smooth' });

		return ok;
	}
});

async function restoreWait(here, oldRoot, newRoot, secs, go, wait, open) {
	const back = E('p', { 'class': 'spinning', 'role': 'status' }, [ _('Waiting for %s …').format(oldRoot) ]);
	const button = E('button', { 'class': 'btn cbi-button-positive important', 'type': 'button', 'click': () => go(here) }, [ _('Open %s').format(oldRoot) ]);
	const actions = E('div', { 'class': 'right', 'hidden': '' }, [ button ]);
	open(_('Putting the old settings back'), E('div', {}, [
		E('p', {}, [ _('The router did not answer at %s within %d seconds, so it is bringing the old settings back by itself.').format(newRoot, secs) ]),
		back, actions
	]));

	/* Give the router a moment to restore the network, then wait until the
	   address this page was opened on answers again. */
	await wait(2000);
	const proto = String(location.protocol || 'http:').replace(/:$/, '');
	let up = false;
	for (let i = 0; i < 30 && !up; i++) {
		up = typeof ui.pingDevice == 'function' ? await ui.pingDevice(proto, here).then(() => true, () => false) : true;
		if (!up)
			await wait(2000);
	}
	/* The old settings are back; refresh the header's change count. */
	if (ui.changes && typeof ui.changes.init == 'function') {
		try { await ui.changes.init(); } catch { await wait(1000); try { await ui.changes.init(); } catch {} }
	}
	if (!up) {
		open(_('Still trying to reach the old address'), E('div', {}, [
			E('p', {}, [ _('The router did not answer at %s within %d seconds. The old settings should be back, but this page has not reached them yet.').format(newRoot, secs) ]),
			E('p', {}, [ _('Try again in a moment. If the page still does not open, connect to the router at %s or reset it.').format(oldRoot) ]),
			actions
		]));
		actions.removeAttribute('hidden');
		return false;
	}
	open(_('Old settings restored'), E('div', {}, [
		E('p', {}, [ _('The router did not answer at %s within %d seconds, so the old settings are back.').format(newRoot, secs) ]),
		E('p', {}, [ _('This page is at %s again.').format(oldRoot) ]),
		actions
	]));
	actions.removeAttribute('hidden');
	return false;
}

return baseclass.extend({
	Form: Form,
	IP4: IP4,
	isIp6: data.isIp6,
	isIp: data.isIp,
	HOST: data.HOSTNAME,
	ip2n: ip2n,
	v6expand: v6expand,
	n2ip: n2ip,
	splitList: data.splitList,
	quiet: quiet,
	SEC_NAME: SEC_NAME,

	WAN_PROTO, VPN_PROTO, TUNNEL_PROTO, isLocalProto, EDITABLE_PROTO, PROTO_LABEL,
	WAN_ZONE, ZONE_NAME_MAX, SAVED_OPT, DHCP_DEFAULTS, VLAN_MIN, VLAN_MAX, MTU_MIN, MTU_MAX, ADMIN_PW_MIN,
	PERSONAL_SEC, OPEN_ENC, enc, utf8len,
	personal: (e) => PERSONAL_SEC.indexOf(e) >= 0,
	isOpen: (e) => OPEN_ENC.indexOf(e) >= 0,

	/* WiFi name: 1-32 bytes */
	vSSID: (v) => v && utf8len(v) <= 32 ? null : _('Enter a WiFi name of 1–32 bytes.'),
	/* passphrase: 8-63 bytes, or 64 hex digits where that is a raw PSK */
	vPSK: (v, e) => (RAW_PSK.indexOf(e) >= 0 && /^[a-fA-F0-9]{64}$/.test(v || '')) || (utf8len(v) >= 8 && utf8len(v) <= 63) ? null :
		_('Enter a password of 8–63 bytes.'),
	vVlan: (v) => /^[0-9]+$/.test(String(v ?? '')) && +v >= VLAN_MIN && +v <= VLAN_MAX ? null : _('Enter a VLAN ID from %d to %d.').format(VLAN_MIN, VLAN_MAX),
	vMtu: (v) => !v || (/^[0-9]+$/.test(v) && +v >= MTU_MIN && +v <= MTU_MAX) ? null : _('Enter %d-%d.').format(MTU_MIN, MTU_MAX),
	vAdminPw: (v) => String(v ?? '').length >= ADMIN_PW_MIN ? null : _('Use at least %d characters.').format(ADMIN_PW_MIN),
	vHost: (v, opt) => (opt && !v) || data.HOSTNAME.test(v || '') ? null : _('Letters, digits and hyphens (not at the start or end), up to 63 characters.'),
	/* an ISO 3166 country code; empty is fine unless required */
	vCountry: (v, req) => (!v && !req) || /^[A-Z]{2}$/.test(v || '') ? null : _('Use a two-letter code, e.g. DE.'),

	/* set.css and app.css: resolves once both have loaded (or failed) */
	useStyles() {
		return Promise.all([ data.loadCss('set'), data.useStyles() ]);
	},

	/* luci getTimezones, iwinfo's country list (asked of each radio in
	 * turn: one may list nothing), the admin password and reboot */
	timezones: () => quiet(callTimezones(), {}),
	countries() {
		return quiet(uci.load('wireless'), null).then(() => {
			const radios = uci.sections('wireless', 'wifi-device').map((d) => d['.name']);
			const next = (i) => i >= radios.length ? Promise.resolve([]) :
				quiet(callCountries(radios[i]), []).then((l) => l?.length ? l : next(i + 1));

			return next(0);
		}).then((l) => (l || []).filter((c) => c?.iso3166 && c.iso3166 != '00'));
	},
	/* countries() -> select choices [ code, 'Name (CC)' ] */
	countryChoices: (list) => (list || []).map((x) => [ x.iso3166, `${x.country} (${x.iso3166})` ]),
	setPassword: (user, pw) => callSetPassword(user, pw),
	reboot: () => callReboot(),

	/* data.loadOpt(): optional UCI configs, loaded together */
	loadOpt: (names) => data.loadOpt(names),

	ifaces: () => data.ifaces(),
	leases: () => data.leases(),
	radios: () => data.radios(),
	freqs: (dev) => quiet(callFreqs(dev), []),
	powers: (dev) => quiet(callPowers(dev), []),
	ports: () => data.ports(),

	/* netmask "255.255.255.0" <-> prefix 24 */
	mask2bits(m) {
		const n = ip2n(m);

		return (n == null) ? (/^\d+$/.test(m) ? +m : null) : n.toString(2).replace(/0+$/, '').length;
	},

	bits2mask: (b) => n2ip(b ? (0xffffffff << (32 - b)) >>> 0 : 0),

	/* "a.b.c.d/nn" from an interface's ipaddr/netmask (either style) */
	cidr(s) {
		const ip = L.toArray(s?.ipaddr)[0];

		if (!ip) return null;
		if (ip.indexOf('/') > 0) return ip;

		return `${ip}/${this.mask2bits(s.netmask || '255.255.255.0') ?? 24}`;
	},

	vCidr(v) {
		const m = /^([\d.]+)\/(\d+)$/.exec(v || '');

		return (m && IP4.test(m[1]) && +m[2] >= 8 && +m[2] <= 30) ? null : _('Enter an address with prefix length, e.g. 192.168.10.1/24.');
	},

	vIp: (v, req) => (!v && !req) || IP4.test(v) ? null : _('Enter a valid IPv4 address.'),
	vPort: (v, req) => (!v && !req) || /^\d{1,5}(-\d{1,5})?$/.test(v) && v.split('-').every((p) => +p >= 1 && +p <= 65535) ? null : _('Enter a port or range (1-65535).'),
	vName: vIfName,
	/* a new network's name: vName() and not taken yet */
	vNewNet: (v) => vIfName(v) || (uci.get('network', v) ? _('This name is already in use.') : null),
	/* a network interface name (Linux IFNAMSIZ: 15) */
	vIfName: vIfName,

	/* Bordered box with an optional heading, collapse chevron and link row. */
	box(title, icon, body, links, id) {
		const shut = id && !!data.store(`cortex.box.${id}`);
		const node = E('section', { 'class': `u-sbox${shut ? ' shut' : ''}` });
		const content = E('div', { 'class': 'u-sbox-inner', 'inert': shut ? '' : null }, [].concat(body, [ this.links(links) ]));

		if (title)
			node.appendChild(E('div', { 'class': 'u-sbox-h' }, [
				icon ? data.icon(icon) : '', E('span', {}, [ title ]),
				id ? E('button', { 'type': 'button', 'class': 'u-sbox-fold', 'aria-label': shut ? _('Expand') : _('Collapse'),
					'aria-expanded': String(!shut), 'click': (ev) => {
					const s = node.classList.toggle('shut');
					content.inert = s;
					ev.currentTarget.setAttribute('aria-expanded', String(!s));
					ev.currentTarget.setAttribute('aria-label', s ? _('Expand') : _('Collapse'));
					data.store(`cortex.box.${id}`, s);
				} }, [ data.icon('chevron-up') ]) : ''
			]));

		node.appendChild(E('div', { 'class': 'u-sbox-b' }, [ content ]));

		return node;
	},

	/* "Create New | Manage" */
	links(items) {
		items = (items || []).filter(Boolean);

		return items.length ? E('div', { 'class': 'u-slinks' }, items.map(([ t, fn ]) => typeof fn == 'string' ?
			E('a', { 'href': fn }, [ t ]) : E('button', { 'type': 'button', 'class': 'u-link', 'click': fn }, [ t ]))) : '';
	},

	/* cols: [[title, fn(row) -> node|string, cls]], onclick(row) */
	table(cols, rows, onclick, empty) {
		if (!rows.length && empty)
			return E('div', { 'class': 'u-sempty' }, [ empty ]);

		return E('div', { 'class': 'u-stbl-wrap' }, E('table', { 'class': 'u-stbl' }, [
			E('thead', {}, E('tr', {}, cols.map(([ t, , c ]) => E('th', { 'class': c || null }, [ t ])))),
			E('tbody', {}, rows.map((r) => E('tr', { 'class': onclick ? 'u-click' : null, 'tabindex': onclick ? 0 : null,
				'click': onclick ? () => onclick(r) : null,
				'keydown': onclick ? (ev) => { if (ev.key == 'Enter') onclick(r); } : null
			}, cols.map(([ t, fn, c ]) => E('td', { 'class': c || null, 'data-label': t }, [ fn(r) ?? '-' ])))))
		]));
	},

	chip: data.chip,

	status(on, txt) {
		return E('span', { 'class': 'u-stat' }, [ E('span', { 'class': `u-dot${on ? ' ok' : ''}` }), ' ', txt || (on ? _('Enabled') : _('Disabled')) ]);
	},

	/*
	 * Editor page: back link, title, form and the action bar.
	 * o: { back, title, form, creating, setup, applyLabel, save() -> promise (stages UCI), remove() }
	 * o.untilDirty: a new form shows no action until something is entered
	 */
	editor(o) {
		const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
		const fail = (e) => { dom.content(msg, e?.message || String(e)); msg.className = 'u-ebar-msg u-bad'; };
		const sections = (!o.section || !o.section.length ? [] : (Array.isArray(o.section[0]) ? o.section : [ o.section ]))
			.filter(([ conf, sid ]) => sid != null && uci.get(conf, sid));
		const read = () => sections.map(([ conf, sid ]) => {
			const sec = uci.get(conf, sid);
			return sec ? JSON.stringify(Object.keys(sec).filter((k) => k[0] != '.').sort().map((k) => [ k, sec[k] ])) : null;
		});
		let baseline = read();
		let saving = false;
		let creating = !!o.creating;
		const isPending = () => creating || o.form.dirty();
		/* The bar stays empty while an existing form is untouched and offers
		   Cancel and Apply Changes once it differs. A new form offers its
		   primary action at once (o.untilDirty: once edited) and Save for
		   Later in the setup flows or once something was entered. */
		const syncActions = () => {
			const dirty = o.form.dirty();
			o.form.node.inert = saving;
			if (o.savingLabel) apply.textContent = saving ? o.savingLabel : (o.applyLabel || _('Apply Changes'));
			for (const button of [ cancel, headerBack, remove ]) {
				if (button)
					button.disabled = saving;
			}
			for (const [ b, on ] of [ [ cancel, dirty && !creating ], [ save, creating && (!!o.setup || dirty) ], [ apply, creating && !o.untilDirty || dirty ] ]) {
				const focused = document.activeElement === b;
				b.hidden = !on;
				b.disabled = saving;
				if (b.hidden && focused)
					headerBack?.focus();
			}
			bar.hidden = cancel.hidden && save.hidden && apply.hidden && !msg.firstChild;
		};
		const stage = async (operation) => {
		if (saving)
			return;

			saving = true;
			syncActions();
			try {
				await operation();
			}
			catch (e) {
				fail(e);
			}
			finally {
				saving = false;
				syncActions();
			}
		};
		const refreshChanges = async (leaving) => {
			try {
				await ui.changes.init();
				return true;
			}
		catch {
				const notice = _('Changes were staged. Reload this page to refresh Unsaved Changes before applying.');
				if (leaving)
					ui.addNotification(null, E('p', {}, [ notice ]), 'warning');
				else
					fail(new Error(notice));
				return false;
			}
		};
		const submit = (applyNow) => {
			if (saving || !isPending())
				return;
			if (!o.form.validate()) {
				fail(new Error(_('Check the highlighted fields.')));
				return;
			}

			const values = o.form.values();
			return stage(async () => {
				if (applyNow && await this.pending())
					throw new Error(_('There are unsaved changes from another page. Apply or revert them under Unsaved Changes, then try again.'));
				if (sections.length) {
					for (const conf of new Set(sections.map(([ c ]) => c))) {
						if (typeof uci.unload == 'function') uci.unload(conf);
						if (typeof uci.load == 'function') await uci.load(conf);
					}
					if (JSON.stringify(read()) != JSON.stringify(baseline))
						throw new Error(_('These settings were changed somewhere else. Reopen the form to see the latest values.'));
				}
				const staged = await o.save(values);
				const leave = o.saved || (creating ? o.back : null);
				if (staged === false) {
					creating = false;
					o.form.markClean(values);
					leave?.();
					return;
				}
				await uci.save();
				baseline = read();
				creating = false;
				o.form.markClean(values);
				const ready = await refreshChanges(!!leave);

				if (ready && !applyNow)
					ui.addNotification(null, E('p', {}, [ _('Saved for later. Open Unsaved Changes when you are ready to apply.') ]), 'info');
				leave?.();
				if (ready && applyNow) {
					if (o.apply)
						await o.apply();
					else
						ui.changes.apply(true);
				}
			});
		};
		const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': o.back }, [ o.flat ? _('Reset') : _('Cancel') ]);
		const headerBack = o.flat ? null : E('button', { 'type': 'button', 'class': 'u-back', 'click': o.back, 'aria-label': _('Back') }, [ data.icon('chevron-left') ]);
		const save = E('button', { 'type': 'button', 'class': 'btn', 'click': () => submit(false) }, [ _('Save for Later') ]);
		const apply = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => submit(true) },
			[ o.applyLabel || _('Apply Changes') ]);
		const bar = E('div', { 'class': 'u-ebar' }, [ msg, cancel, save, apply ]);
		const remove = o.remove ? E('button', { 'type': 'button', 'class': 'u-link u-bad', 'click': () => {
			this.openModal(o.removeLabel || _('Remove'), [
				E('p', {}, [ o.removeText || _('Remove this entry?') ]),
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
					E('button', { 'class': 'btn cbi-button-negative important', 'click': () => {
						ui.hideModal();
						return stage(async () => {
							const staged = await o.remove();
							if (staged === false) {
								o.back();
								return;
							}
							await uci.save();
							await refreshChanges(true);
							o.back();
						});
					} }, [ o.removeLabel || _('Remove') ])
				])
			]);
		} }, [ o.removeLabel || _('Remove') ]) : null;

		o.form.refresh();
		o.form.node.addEventListener('cortex-form-change', syncActions);
		syncActions();

		return E('div', { 'class': o.setup ? 'u-editor u-setup-editor' : 'u-editor' }, [
			o.title ? E('div', { 'class': 'u-ehead' }, [
				headerBack || '',
				E('h2', {}, [ o.title ])
			]) : '',
			o.note ? E('div', { 'class': 'u-sinfo' }, [ data.icon('info'), E('span', {}, [ o.note ]) ]) : '',
			o.form.node,
			remove ? E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), remove ]) : '',
			bar
		]);
	},

	/* Network roles, shared by the overview and the editors (firewall
	 * and dhcp must be loaded). */
	zonesOf: zonesOf,
	zoneOf: (n) => zonesOf(n)[0],
	dhcpsOf: dhcpsOf,
	dhcpOf: (n) => dhcpsOf(n)[0],
	wanZone: () => uci.sections('firewall', 'zone').filter((z) => z.name == WAN_ZONE)[0],
	isWanZone: isWanZone,

	/* the local networks: not upstream, VPN or tunnel, not in the wan zone,
	   not a repeater's relay bridge (data.RELAY_PROTO: it has no address) */
	lans() {
		return uci.sections('network', 'interface').filter((s) => s['.name'] != 'loopback' &&
			isLocalProto(s.proto) && s.proto != data.RELAY_PROTO && !isWanZone(zonesOf(s['.name'])[0]));
	},

	/* the Internet connections: wan-zone interfaces with an upstream protocol */
	wans() {
		const zn = L.toArray(this.wanZone()?.network);

		return uci.sections('network', 'interface').filter((s) => zn.indexOf(s['.name']) >= 0 && WAN_PROTO.test(s.proto || ''));
	},

	/* "lan" + the taken names (a Set, an array, or else uci network) -> the
	   first free "lan0", "lan1", ... from start (default 0) */
	nextIfName(prefix, taken, start) {
		const has = (n) => taken ? (taken.has ? taken.has(n) : taken.indexOf(n) >= 0) : !!uci.get('network', n);

		for (let i = start ?? 0; ; i++)
			if (!has(`${prefix}${i}`))
				return `${prefix}${i}`;
	},

	/* DHCP pool of a dhcp section on the network number net:
	 * { first, size, last }. An unset or empty option uses DHCP_DEFAULTS;
	 * a set one is kept, '0' too, as dnsmasq's `config_get start ... 100` does */
	dhcpPool(net, d) {
		const opt = (v, def) => v == null || v === '' || isNaN(+v) ? def : +v;
		const first = net + opt(d?.start, DHCP_DEFAULTS.start), size = opt(d?.limit, DHCP_DEFAULTS.limit);

		return { first, size, last: first + size - 1 };
	},

	/* first/last address -> dnsmasq's start and limit options (strings) */
	dhcpOpts(net, startIp, endIp) {
		const a = ip2n(startIp), b = ip2n(endIp);

		return { start: a != null ? String(a - net) : String(DHCP_DEFAULTS.start),
			limit: a != null && b != null ? String(b - a + 1) : String(DHCP_DEFAULTS.limit) };
	},

	/* "192.168.1.0/24" for a static interface */
	subnet(s) {
		const m = /^([\d.]+)\/(\d+)$/.exec(this.cidr(s) || '');

		if (!m) return null;

		const b = +m[2];

		return `${n2ip(b ? (ip2n(m[1]) & ((0xffffffff << (32 - b)) >>> 0)) >>> 0 : 0)}/${b}`;
	},

	/* do two IPv4 subnets ("a.b.c.d/n") share any address? */
	overlaps(a, b) {
		const parse = (c) => {
			const m = /^([0-9.]+)\/([0-9]{1,2})$/.exec(String(c || ''));
			const n = m ? ip2n(m[1]) : null;

			return n != null && +m[2] <= 32 ? [ data.netOf(n, +m[2]), +m[2] ] : null;
		};
		const x = parse(a), y = parse(b);

		if (!x || !y) return false;

		const bits = Math.min(x[1], y[1]);

		return data.netOf(x[0], bits) == data.netOf(y[0], bits);
	},

	/* IPv4 subnets in use across configured interfaces (LAN, WAN, VPN),
	   static routes and live interface dumps ("a.b.c.d/n", deduplicated) */
	usedSubnets(ifaces) {
		const out = [];
		const add = (addr, mask) => {
			const m = /^([0-9.]+)(?:\/([0-9]{1,2}))?$/.exec(String(addr || '').trim());

			if (!m || !IP4.test(m[1])) return;

			const bits = m[2] != null ? +m[2] : (mask != null ? this.mask2bits(String(mask)) : 32);

			if (bits == null || bits < 8 || bits > 32) return;

			const cidr = `${n2ip(data.netOf(m[1], bits))}/${bits}`;

			if (out.indexOf(cidr) < 0)
				out.push(cidr);
		};

		uci.sections('network', 'interface').forEach((s) => {
			if (s['.name'] == 'loopback') return;
			L.toArray(s.ipaddr).forEach((ip) => add(ip, s.netmask || '255.255.255.0'));
			L.toArray(s.addresses).forEach((ip) => add(ip, 32));
		});

		uci.sections('network', 'route').forEach((r) => {
			if (r.target && r.target != '0.0.0.0')
				add(r.target, r.netmask || '255.255.255.255');
		});

		(ifaces || []).forEach((i) => {
			if (i?.interface == 'loopback') return;
			(i?.['ipv4-address'] || []).forEach((a) => add(a?.address, a?.mask));
			(i?.route || []).forEach((r) => add(r?.target, r?.mask));
		});

		return out;
	},

	/* a free RFC 1918 /24 gateway address ("a.b.c.1/24") that overlaps none
	   of the router's configured/live subnets, or null if full */
	freeSubnet(ifaces) {
		const taken = this.usedSubnets(ifaces);
		const free = (a, b, c) => !taken.some((t) => this.overlaps(t, `${a}.${b}.${c}.0/24`));
		const order = (lo, hi, start) => {
			const out = [];

			for (let i = start; i <= hi; i++) out.push(i);
			for (let i = lo; i < start; i++) out.push(i);

			return out;
		};

		for (const x of order(2, 254, 10).concat([ 0, 1 ]))
			if (free(192, 168, x))
				return `192.168.${x}.1/24`;

		for (let a = 16; a <= 31; a++)
			for (const b of order(0, 254, 10))
				if (free(172, a, b))
					return `172.${a}.${b}.1/24`;

		for (const a of order(0, 254, 10))
			for (let b = 0; b <= 254; b++)
				if (free(10, a, b))
					return `10.${a}.${b}.1/24`;

		return null;
	},

	/* uci.set/unset that only records a change when the value differs */
	put(conf, sid, opt, val) {
		const cur = uci.get(conf, sid, opt);
		const empty = val == null || val === '' || (Array.isArray(val) && !val.length);

		if (empty)
			return cur != null ? uci.unset(conf, sid, opt) : null;

		if (cur != null && L.toArray(cur).join('\n') === L.toArray(val).join('\n') && Array.isArray(cur) == Array.isArray(val))
			return null;

		if (cur != null && !Array.isArray(cur) && Array.isArray(val) && val.length == 1 && cur === val[0])
			return null;

		uci.set(conf, sid, opt, val);
	},

	/* Open a LuCI modal that takes keyboard focus and closes with Escape.
	 * onClose replaces the plain hideModal when the caller waits for an answer.
	 * However it closes, its key handler goes and focus returns to the opener. */
	openModal(title, children, cls, onClose) {
		this.releaseModal?.();
		const opener = document.activeElement;
		ui.showModal(title, children, ...(cls ? [ cls ] : []));
		const modal = document.querySelector('#modal_overlay .modal') || document.querySelector('.modal');
		if (!modal) return;
		const dropKeys = this.modalKeys(modal, { onClose: onClose || ui.hideModal });
		const closed = new window.MutationObserver(() => {
			if (document.body.classList.contains('modal-overlay-active')) return;
			this.releaseModal?.();
			const at = document.activeElement;
			if (opener?.isConnected && (!at || at === document.body || modal.contains(at))) opener.focus?.();
		});
		closed.observe(document.body, { attributes: true, attributeFilter: [ 'class' ] });
		this.releaseModal = () => {
			dropKeys();
			closed.disconnect();
			this.releaseModal = null;
		};
		modal.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])')?.focus();
	},

	/* Keep keyboard focus inside an open modal; Escape closes it unless busy. */
	modalKeys(modal, opts = {}) {
		const doc = modal?.ownerDocument || document;
		const onKey = (ev) => {
			if (!modal.isConnected || !doc.body.classList.contains('modal-overlay-active')) { cleanup(); return; }
			if (ev.key === 'Escape') {
				if (opts.isBusy && opts.isBusy()) return;
				ev.preventDefault();
				ev.stopPropagation();
				cleanup();
				opts.onClose?.();
				return;
			}
			if (ev.key !== 'Tab') return;
			const items = [ ...modal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') ]
				.filter((el) => !el.closest('[hidden], [aria-hidden="true"]'));
			if (!items.length) { ev.preventDefault(); return; }
			const first = items[0], last = items[items.length - 1];
			if (ev.shiftKey && (doc.activeElement === first || !modal.contains(doc.activeElement))) {
				ev.preventDefault();
				last.focus();
			} else if (!ev.shiftKey && (doc.activeElement === last || !modal.contains(doc.activeElement))) {
				ev.preventDefault();
				first.focus();
			}
		};
		const cleanup = () => doc.removeEventListener('keydown', onKey, true);
		doc.addEventListener('keydown', onKey, true);
		return cleanup;
	},

	info(text) {
		return E('div', { 'class': 'u-sinfo' }, [ data.icon('info'), E('span', {}, [ text ]) ]);
	},

	/*
	 * Whether the current session may write to the LuCI route at `path`
	 * (array of menu segments or slash-separated string). Returns true only
	 * when ui.menu.load is absent (minimal test mocks); returns false on
	 * error, when L.hasViewPermission() is false, or when the menu node is
	 * missing, unsatisfied, or readonly.
	 */
	async canWrite(path) {
		/* L.hasViewPermission() is about the page being shown, which may differ from `path` */
		if (typeof ui == 'undefined' || !ui.menu || typeof ui.menu.load != 'function')
			return !(typeof L != 'undefined' && typeof L.hasViewPermission == 'function' && L.hasViewPermission() === false);
		try {
			const tree = await ui.menu.load();
			const segs = Array.isArray(path) ? path : String(path || '').split('/').filter(Boolean);
			const node = segs.reduce((n, k) => n?.children?.[k], tree);
			return !!node && node.satisfied !== false && node.readonly !== true;
		} catch {
			return false;
		}
	},

	routeWritable(path) {
		return this.canWrite(path);
	},

	readOnlyNote(text) {
		const el = this.info(text || _('Read-only session. Changing settings requires write access.'));
		el.dataset.readonlyNote = '1';
		return el;
	},

	/*
	 * Apply the saved changes with LuCI's rollback and confirm them.
	 * Same address: confirm from this page, as before.
	 * Another address: tell the user the new address, open it, and keep or
	 * undo the change on that page. Without a confirmation the router brings
	 * the old settings back by itself, even when this page is closed or the
	 * router restarts. -> Promise<boolean>: true once the change was kept,
	 * false when the old settings came back.
	 */
	async applyRollback(to, configs) {
		const env = (typeof L !== 'undefined' && L.env) || {};
		const here = location.host;
		const port = location.port ? `:${location.port}` : '';
		const target = to ? (/:\d+$/.test(to) ? to : `${to}${port}`) : here;
		const proto = String(location.protocol || 'http:').replace(/:$/, '');
		const origin = (h) => `${proto}://${h}`;
		const urlAt = (h) => new URL(`${location.pathname || '/'}${location.search || ''}${location.hash || ''}`, origin(h)).href;
		const go = (h) => {
			if (!/^[A-Za-z0-9.-]+(:\d+)?$/.test(h))
				return;
			location.assign(urlAt(h));
		};
		const wait = (ms) => new Promise((ok) => window.setTimeout(ok, ms));
		const open = (title, children) => typeof ui.showModal == 'function' ? ui.showModal(title, children) : null;
		const move = target != here;
		/* rpcd's uci apply timer owns the rollback; the saved copy is only
		   the restart safety net and falls back after that timer ends. */
		const secs = +env.apply_rollback || 90;
		const armSecs = secs + 5;
		const touched = configs || [ 'network', 'dhcp', 'firewall' ];
		const armed = await callArmRollback(armSecs, move ? here : '', env.sessionid, touched).catch((err) => ({ ok: false, error: err?.message }));
		if (!armed || armed.ok !== true)
			throw new Error(armed?.error || _('Could not save the current settings. Nothing was changed.'));

		/* Apply through rpcd's uci object, with its rollback timer. On a new
		   address the response can be lost, but the request has reached rpcd
		   and the timer still starts on the router. */
		const applying = callUciApply(secs, true);
		if (!move) {
			const res = await applying.catch((err) => err);
			if (res !== 0)
				throw new Error(_('The router did not accept the changes (%s).').format(res?.message ?? res ?? '?'));
		} else {
			applying.catch(() => {});
			await wait(500);
		}

		if (!move) {
			const status = E('p', { 'class': 'spinning', 'role': 'status' }, [ _('The router is applying the new settings. This page is confirming them.') ]);
			const left = E('p', { 'class': 'u-muted' });
			open(_('Applying changes'), E('div', {}, [
				status,
				left,
				E('p', { 'class': 'u-muted' }, [ _('If the change is not confirmed within %d seconds, the old settings come back by themselves. This also happens if you close this page or the router restarts.').format(secs) ])
			]));

			const end = Date.now() + secs * 1000;
			let ok = false;
			while (Date.now() < end) {
				dom.content(left, _('%d seconds left').format(Math.max(1, Math.ceil((end - Date.now()) / 1000))));
				const res = await callRollbackConfirm().catch(() => null);
				if (res && res.ok === true) {
					ok = true;
					break;
				}
				await wait(1000);
			}
			if (ok) {
				dom.content(status, _('Confirmed. Opening %s …').format(`${origin(target)}/`));
				dom.content(left, '');
				await wait(1200);
				go(target);
				return true;
			}
			return await restoreWait(here, `${origin(here)}/`, `${origin(target)}/`, secs, go, wait, open);
		}

		const newUrl = urlAt(target);
		const status = E('p', { 'class': 'spinning', 'role': 'status' }, [ _('Trying to open %s …').format(newUrl) ]);
		const left = E('p', { 'class': 'u-muted' });
		const link = E('a', { href: newUrl }, [ newUrl ]);
		open(_('Moving to the new address'), E('div', {}, [
			E('p', {}, [ _('The router is changing its address to the link below. This page is trying to open it there.') ]),
			E('p', {}, [ link ]),
			status,
			left,
			E('p', { 'class': 'u-muted' }, [ _('If you do not keep the change within %d seconds, the old settings come back by themselves. This also happens if you close this page or the router restarts.').format(secs) ])
		]));

		const end = Date.now() + secs * 1000;
		let reached = false;
		if (typeof ui.pingDevice != 'function') {
			reached = true;
		} else {
			while (Date.now() < end) {
				dom.content(left, _('%d seconds left').format(Math.max(1, Math.ceil((end - Date.now()) / 1000))));
				reached = await ui.pingDevice(proto, target).then(() => true, () => false);
				if (reached)
					break;
				await wait(1000);
			}
		}
		if (reached) {
			dom.content(status, _('Opening %s …').format(newUrl));
			dom.content(left, '');
			await wait(1200);
			go(target);
			return true;
		}
		return await restoreWait(here, `${origin(here)}/`, `${origin(target)}/`, secs, go, wait, open);
	},

	/* Pending UCI changes for these configs, as a count. */
	pending(configs) {
		return quiet(callChanges(), {}).then((c) => (configs || Object.keys(c)).reduce((n, k) => n + (c[k] || []).length, 0));
	}
});
