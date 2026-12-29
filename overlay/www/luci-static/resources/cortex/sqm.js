'use strict';
'require baseclass';
'require uci';
'require cortex.set as set';
'require cortex.ui as cui';
// Modified by EasyWRT on 2026-12-28; based on luci-cortex by dtechterminal.

/*
 * Optional Smart Queue helper (sqm-scripts, cake): loads the sqm UCI
 * config, reads and stages queue settings for the WAN and LAN network
 * editors, and draws the dashboard's Traffic Prioritization card. Loaded
 * only when the sqm package files are present. Licensed to the public
 * under the Apache License 2.0.
 */

const INT = /^\d+$/;
const RATE = /^\d+(\.\d{1,3})?$/;
const UPSTREAM_PROTO = /^(dhcp|dhcpv6|pppoe|pppoa|3g|qmi|ncm|mbim|wwan|modemmanager)$/;
const NON_LOCAL_PROTO = /^(dhcp|dhcpv6|pppoe|pppoa|3g|qmi|ncm|mbim|wwan|modemmanager|wireguard|amneziawg|openvpn|l2tp|pptp|vpnc|openconnect|strongswan|6in4|6to4|6rd|dslite|map|gre|vxlan)$/;
const isBlockedProto = (p) => !!p && (p == 'none' || p == 'relay' ||
	(typeof set.isLocalProto == 'function' ? !set.isLocalProto(p) : NON_LOCAL_PROTO.test(p)));
const vRate = (v) => RATE.test(v) && +v <= 10000 ? null : _('Enter a rate in Mbit/s, up to 10000.');
const vNetRate = (v) => RATE.test(v) && +v >= 0.1 && +v <= 10000 ? null : _('Enter a rate from 0.1 to 10000 Mbit/s, or leave blank for unlimited.');
const toList = (x) => Array.isArray(x) ? x : (x ? [ x ] : []);

return baseclass.extend({
	have: false,

	load() {
		return set.loadOpt([ 'sqm' ]).then((have) => {
			this.have = have.includes('sqm');
			return this.have;
		});
	},

	/* the device a queue shapes: the PPP interface for PPPoE */
	sqmIface: (proto, name, dev) => proto == 'pppoe' ? `pppoe-${name}` : dev,

	extras(s, n) {
		const iface = s ? this.sqmIface(s.proto, n, s.device || '') : null;
		const q = iface ? uci.sections('sqm', 'queue').filter((x) => x.interface == iface)[0] : null;
		const mb = (k) => INT.test(k || '') ? String(+k / 1000) : '';

		return { q: q?.['.name'] || null, sqm: q?.enabled == '1', sqmdown: mb(q?.download), sqmup: mb(q?.upload) };
	},

	/* Smart Queue fields for the WAN editor; speed: newest speed test or null */
	fields(f, x, speed) {
		const nine = (r) => String(Math.floor(r * 0.9));
		const vQ = (dir) => (v, a) => {
			const e = vRate(v);
			if (e || !a.sqm || !speed?.[dir]) return e;
			return +v >= speed[dir] * 0.97 ? _('At or above the measured %.1f Mbit/s this only lowers your speed; use about %s.').format(speed[dir], nine(speed[dir])) : null;
		};

		/* Smart Queues only helps below the line's real rate: suggest 90%
		   of the newest speed test, and refuse rates at or above it */
		f.check('sqm', _('Smart Queues'), x.sqm, _('Keep latency low when the line is busy'), { show: (v) => v.advmode == 'manual',
			help: [
				_('Set the rates to about 90% of your measured speeds. Only worth it when latency rises a lot while the line is busy (a speed test shows it); otherwise it just caps your speed. Flows the hardware packet engine offloads skip the queue, so with hardware offloading on, only the remaining traffic is shaped.'),
				speed ? E('div', {}, [ _('Last speed test: %.1f / %.1f Mbit/s, so about %s / %s.').format(speed.down, speed.up, nine(speed.down), nine(speed.up)) ]) : ''
			] });
		f.input('sqmdown', _('Download (Mbit/s)'), x.sqmdown || (speed ? nine(speed.down) : ''), { show: (v) => v.advmode == 'manual' && v.sqm, placeholder: speed ? nine(speed.down) : '100', validate: vQ('down') });
		f.input('sqmup', _('Upload (Mbit/s)'), x.sqmup || (speed ? nine(speed.up) : ''), { show: (v) => v.advmode == 'manual' && v.sqm, placeholder: speed ? nine(speed.up) : '20', validate: vQ('up') });
	},

	/* stage queue changes for connection name; before: extras() at build time */
	save(name, v, b) {
		const iface = this.sqmIface(v.proto, name, uci.get('network', name, 'device') || '');
		const kb = (x) => String(Math.round(+x * 1000));

		if (v.sqm === undefined)
			return;

		const q = b.q ? uci.get('sqm', b.q) : null;
		const ch = v.sqm !== b.sqm || v.sqm && (v.sqmdown !== b.sqmdown || v.sqmup !== b.sqmup);
		const moved = q && q.interface != iface;

		if (v.sqm && (ch || moved)) {
			let sid = b.q || uci.sections('sqm', 'queue').filter((x) => x.interface == iface)[0]?.['.name'];
			const fresh = !b.q;

			if (!sid) {
				sid = iface.replace(/[^A-Za-z0-9_]/g, '_');
				sid = uci.get('sqm', sid) ? uci.add('sqm', 'queue') : uci.add('sqm', 'queue', sid);
				set.put('sqm', sid, 'qdisc', 'cake');
				set.put('sqm', sid, 'script', 'piece_of_cake.qos');
			}

			set.put('sqm', sid, 'interface', iface);
			if (fresh || v.sqmdown !== b.sqmdown) set.put('sqm', sid, 'download', kb(v.sqmdown));
			if (fresh || v.sqmup !== b.sqmup) set.put('sqm', sid, 'upload', kb(v.sqmup));
			set.put('sqm', sid, 'enabled', '1');
		}
		else if (!v.sqm && q) {
			if (ch) set.put('sqm', b.q, 'enabled', '0');
			if (moved) set.put('sqm', b.q, 'interface', iface);
		}
	},

	remove(n) {
		const s = uci.get('network', n);
		const iface = s ? this.sqmIface(s.proto, n, s.device || '') : null;
		uci.sections('sqm', 'queue').forEach((q) => { if (iface && q.interface == iface && q.enabled == '1') set.put('sqm', q['.name'], 'enabled', '0'); });
	},

	/*
	 * LAN / Guest bandwidth limit helpers (Settings > Networks).
	 *
	 * CRITICAL OpenWrt sqm-scripts direction inversion on LAN/Guest interfaces:
	 * sqm-scripts shapes ingress on `interface` via `download` (IFB) and egress
	 * on `interface` via `upload`. On a LAN/Guest bridge or VLAN device
	 * (br-guest, br-iot, br-lan.20, br-lan, etc.):
	 *   - Client Download (traffic leaving the router toward clients = egress on
	 *     the LAN bridge) maps to UCI `sqm.<sid>.upload` (kbit/s).
	 *   - Client Upload (traffic entering the router from clients = ingress on
	 *     the LAN bridge) maps to UCI `sqm.<sid>.download` (kbit/s).
	 * A UCI rate of '0' disables shaping in that direction (unlimited).
	 */

	/* Linux device shaped for a local network (`s.device`, `br-<name>` for
	   legacy `type 'bridge'`, or a single legacy `s.ifname`); returns null
	   for VPN/Tailscale/unmanaged, multi-ifname, or unbound static interfaces */
	netIface(s, name) {
		if (!s)
			return null;

		const n = name || s['.name'] || '';
		const proto = s.proto || '';

		if (n == 'loopback' || isBlockedProto(proto))
			return null;

		const hasDev = toList(s.device).some((x) => String(x ?? '').trim().length > 0);
		let dev = '';

		if (hasDev) {
			dev = typeof s.device == 'string' ? s.device.trim() : '';
		}
		else if (s.type == 'bridge') {
			dev = n ? `br-${n}`.slice(0, 15) : '';
		}
		else {
			const ifns = toList(s.ifname).flatMap((x) => String(x ?? '').trim().split(/\s+/)).filter(Boolean);
			dev = ifns.length == 1 ? ifns[0] : '';
		}

		if (!dev || /\s/.test(dev) || dev == 'lo' || dev[0] == '@' || /^tailscale/i.test(dev))
			return null;

		return dev;
	},

	/* read existing LAN/Guest queue; inverts UCI upload -> bwDown and download -> bwUp */
	netExtras(s, name) {
		const iface = this.netIface(s, name);
		const qs = iface ? (uci.sections('sqm', 'queue') || []).filter((x) => x.interface == iface) : [];
		const q = qs.find((x) => x.enabled == '1') || qs[0] || null;
		const mb = (k) => INT.test(k || '') && +k > 0 ? String(+k / 1000) : '';

		return {
			q: q?.['.name'] || null,
			bwLimit: q?.enabled == '1',
			bwDown: mb(q?.upload),
			bwUp: mb(q?.download)
		};
	},

	/* Bandwidth Limit fields for the Settings > Networks editor */
	netFields(f, x) {
		x = x || { q: null, bwLimit: false, bwDown: '', bwUp: '' };
		const initDown = x.bwDown || '';
		const initUp = x.bwUp || '';
		const vLim = (init, other, otherInit) => (v, a) => {
			if (a && !a.bwLimit) return null;
			const s = String(v ?? '').trim();
			const oVal = String(a?.[other] ?? '').trim();
			if (x.bwLimit && s == init && (s || oVal == otherInit))
				return null;
			if (!s) return oVal ? null : _('Enter at least one download or upload limit.');
			return vNetRate(s);
		};

		f.check('bwLimit', _('Bandwidth Limit'), !!x.bwLimit, _('Limit total speed on this network'), {
			adv: true,
			help: _('Caps shared speed for devices on this network. Hardware flow offloading skips software queues, so offloaded traffic is not capped.')
		});
		f.input('bwDown', _('Download limit (Mbit/s)'), initDown, {
			adv: true,
			show: (v) => v.bwLimit,
			placeholder: _('Unlimited'),
			validate: vLim(initDown, 'bwUp', initUp)
		});
		f.input('bwUp', _('Upload limit (Mbit/s)'), initUp, {
			adv: true,
			show: (v) => v.bwLimit,
			placeholder: _('Unlimited'),
			validate: vLim(initUp, 'bwDown', initDown)
		});
	},

	/* stage LAN/Guest bandwidth cap changes; inverts bwDown -> upload, bwUp -> download */
	netSave(name, dev, v, b, removedBridge) {
		if (!v || v.bwLimit === undefined)
			return;

		b = b || { q: null, bwLimit: false, bwDown: '', bwUp: '' };

		const iface = dev || this.netIface(uci.get('network', name), name);
		const kb = (x) => {
			const s = String(x ?? '').trim();
			return s ? String(Math.round(+s * 1000)) : '0';
		};
		let q = b.q ? uci.get('sqm', b.q) : null;
		const bwDown = String(v.bwDown ?? '').trim();
		const bwUp = String(v.bwUp ?? '').trim();
		const ch = !!v.bwLimit !== !!b.bwLimit || (!!v.bwLimit && (kb(bwDown) !== kb(b.bwDown) || kb(bwUp) !== kb(b.bwUp)));
		const moved = !!(q && iface && q.interface != iface);
		if (q && q.interface != iface && uci.sections('network', 'interface').some((x) =>
			x['.name'] != name && this.netIface(x) == q.interface))
			q = null;

		if (v.bwLimit && (ch || moved)) {
			if (!iface)
				return;

			const qs = uci.sections('sqm', 'queue') || [];
			let sid = q?.['.name'] || (qs.find((x) => x.interface == iface && x.enabled == '1') || qs.find((x) => x.interface == iface))?.['.name'];

			if (!sid) {
				const base = iface.replace(/[^A-Za-z0-9_]/g, '_');
				sid = !base || uci.get('sqm', base) ? uci.add('sqm', 'queue') : uci.add('sqm', 'queue', base);
				set.put('sqm', sid, 'qdisc', 'cake');
				set.put('sqm', sid, 'script', 'piece_of_cake.qos');
			}

			set.put('sqm', sid, 'interface', iface);
			/* LAN direction inversion: client Download = LAN egress (upload), client Upload = LAN ingress (download) */
			set.put('sqm', sid, 'upload', kb(bwDown));
			set.put('sqm', sid, 'download', kb(bwUp));
			set.put('sqm', sid, 'enabled', '1');
			(uci.sections('sqm', 'queue') || []).forEach((x) => {
				if (x['.name'] != sid && x.interface == iface && x.enabled == '1')
					set.put('sqm', x['.name'], 'enabled', '0');
			});
		}
		else if (!v.bwLimit) {
			const oldIface = q?.interface || null;

			if (q) {
				if (ch) set.put('sqm', q['.name'], 'enabled', '0');
				if (moved && !(uci.sections('sqm', 'queue') || []).some((x) => x['.name'] != q['.name'] && x.interface == iface))
					set.put('sqm', q['.name'], 'interface', iface);
				else if (moved && oldIface == removedBridge)
					uci.remove('sqm', q['.name']);
			}
			if (ch && (iface || oldIface)) {
				(uci.sections('sqm', 'queue') || []).forEach((x) => {
					if ((x.interface == iface || (oldIface && x.interface == oldIface)) && x.enabled == '1')
						set.put('sqm', x['.name'], 'enabled', '0');
				});
			}
		}
	},

	/* disable active SQM queue(s) bound to a deleted local network's device */
	netRemove(dev) {
		if (!dev)
			return;

		(uci.sections('sqm', 'queue') || []).forEach((q) => {
			if (q.interface == dev && q.enabled == '1')
				set.put('sqm', q['.name'], 'enabled', '0');
		});
	},

	/* pick an active WAN Smart Queue for the dashboard card, ignoring LAN/Guest caps */
	_wanQueue(qs, v) {
		const active = (qs || []).filter((x) => x.enabled == '1');

		if (!active.length)
			return null;

		const wanDevs = new Set();
		const lanDevs = new Set();
		const addDev = (target, d) => { if (typeof d == 'string' && d.trim()) target.add(d.trim()); };
		const isUpstream = (p) => !!p && p != 'static' && UPSTREAM_PROTO.test(p);

		/* Dashboard passes `this` with `snap` (wans, uplink, ifaces, lan, netcfg) */
		const snap = v?.snap;
		if (snap) {
			// snap.wans also includes name-only matches such as a static LAN called wan_6.
			const wans = (snap.wans || []).filter((w) => {
				const cfg = snap.netcfg?.[w.interface];
				return (cfg?.proto || w.proto) != 'static' || (cfg?.gateway && cfg.gateway != '0.0.0.0') || cfg?.ip6gw ||
					(w.route || []).some((r) => r.mask == 0 && (r.target == '0.0.0.0' || r.target == '::'));
			});
			const wanNames = new Set(wans.map((w) => w.interface));

			if (snap.uplink && (snap.uplink.kind == 'wan' || snap.uplink.kind == 'wifi')) {
				if (snap.uplink.iface?.interface)
					wanNames.add(snap.uplink.iface.interface);
				addDev(wanDevs, snap.uplink.device);
				addDev(wanDevs, snap.uplink.iface?.l3_device);
				addDev(wanDevs, snap.uplink.iface?.device);
			}

			wans.forEach((w) => {
				addDev(wanDevs, w?.l3_device);
				addDev(wanDevs, w?.device);
				addDev(wanDevs, this.sqmIface(w?.proto, w?.interface, w?.device || ''));
			});

			Object.entries(snap.netcfg || {}).forEach(([ k, s ]) => {
				const n = s?.['.name'] || k;
				if (!s || s['.type'] != 'interface' || !n || n == 'loopback')
					return;
				if (wanNames.has(n) || isUpstream(s.proto)) {
					addDev(wanDevs, this.sqmIface(s.proto, n, s.device || ''));
					addDev(wanDevs, s.device);
				}
				else {
					addDev(lanDevs, this.netIface(s, n));
				}
			});

			(snap.ifaces || []).forEach((i) => {
				if (!i?.interface || i.interface == 'loopback')
					return;
				if (wanNames.has(i.interface) || isUpstream(i.proto)) {
					addDev(wanDevs, i.l3_device);
					addDev(wanDevs, i.device);
				}
				else {
					const cfg = (snap.netcfg || {})[i.interface];
					if (cfg ? !isUpstream(cfg.proto) && !isBlockedProto(cfg.proto) : i.proto == 'static') {
						addDev(lanDevs, i.l3_device);
						addDev(lanDevs, i.device);
					}
				}
			});

			addDev(lanDevs, snap.lan?.l3_device);
			addDev(lanDevs, snap.lan?.device);
		}

		/* Also inspect loaded UCI network/firewall sections when available */
		const zones = uci.sections('firewall', 'zone') || [];
		const wanZone = zones.filter((z) => z.name == (set.WAN_ZONE || 'wan'))[0];
		const wanZoneNets = new Set(toList(wanZone?.network));

		(uci.sections('network', 'interface') || []).forEach((s) => {
			if (!s?.['.name'] || s['.name'] == 'loopback')
				return;
			const n = s['.name'];
			if (wanZoneNets.has(n) || isUpstream(s.proto)) {
				addDev(wanDevs, this.sqmIface(s.proto, n, s.device || ''));
				addDev(wanDevs, s.device);
			}
			else {
				addDev(lanDevs, this.netIface(s, n));
			}
		});

		wanDevs.forEach((d) => lanDevs.delete(d));

		const wanMatch = active.find((x) => wanDevs.has(x.interface));
		if (wanMatch)
			return wanMatch;

		return active.find((x) => !lanDevs.has(x.interface) && !/^br-/.test(x.interface || '')) || null;
	},

	/* dashboard Traffic Prioritization card; v.haveSqm: config present */
	widget(v) {
		const have = this.have || v?.haveSqm === true;

		if (!have)
			return '';

		const qs = uci.sections('sqm', 'queue') || [];
		const q = this._wanQueue(qs, v);
		const mbit = (k) => (+k > 0 ? String(Math.round(+k / 100) / 10) : '-');
		const kinds = [ [ 'phone-call', _('Voice calls') ], [ 'video', _('Video calls') ], [ 'gamepad-2', _('Gaming') ], [ 'globe', _('DNS and browsing') ] ];

		return E('section', { 'class': 'u-box u-console' }, [
			E('a', { 'class': 'u-kv u-wspeed-h', 'href': L.url('admin/settings/internet') }, [ E('span', {}, [ _('Traffic Prioritization') ]),
				E('span', {}, [ q ? _('Active') : _('Off'), cui.icon('chevron-right') ]) ]),
			E('div', { 'class': 'u-dqos' }, kinds.map(([ i, t ]) => E('span', { 'class': `u-dqos-i${q ? '' : ' off'}`, 'data-tip': t, 'aria-label': t }, [ cui.icon(i) ]))),
			E('div', { 'class': 'u-wspeed-l' }, [ q
				? _('Smart Queues on %s: ↓ %s, ↑ %s Mbit/s. Calls and games go first when the line is busy.').format(q.interface || '?', mbit(q.download), mbit(q.upload))
				: _('Turn on Smart Queues so calls and games stay smooth when the line is busy.') ])
		]);
	},

	dashboardWidget(v) {
		return this.widget(v);
	}
});
