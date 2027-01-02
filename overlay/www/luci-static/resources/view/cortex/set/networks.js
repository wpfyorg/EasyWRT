'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require cortex.set as set';
'require cortex.data as data';
'require cortex.vlan as vlan';
'require cortex.vlanui as vui';
'require cortex.ui as cui';
// Modified by EasyWRT on 2026-12-28; based on luci-cortex by dtechterminal.

/*
 * Settings > Networks: the local networks (static interfaces outside the
 * WAN zone) with their DHCP server, IPv6, VLAN ID (a bridge VLAN on the LAN
 * bridge, cortex/vlan.js) and, for new networks, an isolated firewall zone
 * or an existing one. Edits are staged as UCI changes.
 * Licensed to the public under the Apache License 2.0.
 */

const DOPT = { 6: 'dns-server', 43: 'vendor-encap', 44: 'netbios-ns', 66: 'tftp-server', 67: 'bootfile-name' };
const dopt = (n) => new RegExp(`^(${n}|option:${DOPT[n]}),`);
/* the first value of DHCP option n in a dhcp section, its arguments joined with j */
const optOf = (d, n, j) => L.toArray(d?.dhcp_option).filter((o) => dopt(n).test(o)).map((o) => o.split(',').slice(1).join(j || ','))[0] || '';

const label = (n) => data.netLabel(n);

/* the network device tailscaled creates (cortex-tailscale: tailscale0) */
const TAILSCALE_DEV = 'tailscale';
const toList = (v) => Array.isArray(v) ? v : (v != null ? [ v ] : []);
const ifnamesOf = (s) => toList(s?.ifname).flatMap((x) => String(x ?? '').trim().split(/\s+/)).filter(Boolean);
const hasTokens = (v) => toList(v).some((x) => String(x ?? '').trim().length > 0);

function getLoader() {
	if (typeof L != 'undefined' && L && typeof L.require == 'function') return L;
	if (typeof window != 'undefined' && window.L && typeof window.L.require == 'function') return window.L;
	return null;
}

/* optional Smart Queue helper: absent package files leave Settings > Networks core-only */
function loadSqm() {
	const loader = getLoader();
	if (!loader) return Promise.resolve(null);
	let pending;
	try { pending = loader.require('cortex.sqm'); } catch { return Promise.resolve(null); }
	return Promise.resolve(pending).catch(() => null).then((mod) => mod &&
		typeof mod.load == 'function' && typeof mod.netIface == 'function' &&
		typeof mod.netExtras == 'function' && typeof mod.netFields == 'function' &&
		typeof mod.netSave == 'function' && typeof mod.netRemove == 'function' ? mod : null);
}

const JUMBO_MTU_MIN = 1501, JUMBO_MTU_MAX = 9000, JUMBO_MTU_DEFAULT = '9000';
const vJumboMtu = (v) => {
	const s = String(v ?? '').trim();
	const n = Number(s);

	return /^[1-9][0-9]*$/.test(s) && Number.isSafeInteger(n) && n >= JUMBO_MTU_MIN && n <= JUMBO_MTU_MAX ? null :
		_('Enter an integer from %d to %d.').format(JUMBO_MTU_MIN, JUMBO_MTU_MAX);
};

/*
 * Resolve a device name to a `config device` section of type `bridge`:
 * directly, through `8021q`/`8021ad` device sections (`ifname`), or via
 * dotted VLAN notation (`<base>.<vid>`). Never falls back to `br-lan`.
 */
function resolveBridgeDevice(devs, devName) {
	const vidMin = vlan.VID_MIN ?? 1;
	const vidMax = vlan.VID_MAX ?? 4094;
	const seen = new Set();
	let cur = String(devName ?? '').trim();

	while (cur && !seen.has(cur)) {
		seen.add(cur);

		const br = devs.find((d) => d.name == cur && d.type == 'bridge');
		if (br)
			return br;

		const vd = devs.find((d) => d.name == cur && (d.type == '8021q' || d.type == '8021ad'));
		if (vd) {
			cur = String(vd.ifname ?? '').trim();
			continue;
		}

		if (devs.some((d) => d.name == cur && d.type))
			return null;

		const m = /^(.+)\.([1-9][0-9]*)$/.exec(cur);
		if (m) {
			const vid = Number(m[2]);
			if (vid >= vidMin && vid <= vidMax) {
				cur = m[1];
				continue;
			}
		}

		return null;
	}

	return null;
}

/*
 * The bridge device section serving `network.lan` for Global Switch Settings.
 * Unlike `vlan.lanBridge()`, this does not fall back to `br-lan` when
 * `network.lan` explicitly points elsewhere (via `device` or legacy non-bridge
 * `ifname`).
 */
function lanSwitchBridge(io) {
	const devs = io.sections('network', 'device');
	const lan = io.sections('network', 'interface').find((s) => s['.name'] == 'lan');
	const dev = String(lan?.device ?? '').trim();

	if (dev)
		return resolveBridgeDevice(devs, dev);

	if (lan && lan.type != 'bridge') {
		const ifnames = L.toArray(lan.ifname)
			.flatMap((x) => String(x ?? '').trim().split(/\s+/))
			.filter(Boolean);

		if (ifnames.length)
			return ifnames.length == 1 ? resolveBridgeDevice(devs, ifnames[0]) : null;
	}

	return vlan.lanBridge(io);
}

async function routeWritable(path) {
	if (typeof set?.canWrite == 'function')
		return set.canWrite(path);
	if (typeof L != 'undefined' && typeof L.hasViewPermission == 'function' && L.hasViewPermission() === false)
		return false;
	if (typeof ui == 'undefined' || !ui.menu || typeof ui.menu.load != 'function')
		return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);

		return !!node && node.satisfied !== false && node.readonly !== true;
	}
	catch (e) {
		return false;
	}
}

return view.extend({
	sqm: null,
	haveSqm: false,

	load() {
		this.sqm = null;
		this.haveSqm = false;
		const sqmP = loadSqm().then((mod) => {
			if (!mod) return false;
			return Promise.resolve().then(() => mod.load()).then((have) => !!have, () => false).then((have) => {
				this.haveSqm = have;
				this.sqm = have ? mod : null;
				return have;
			});
		});

		return Promise.all([ set.useStyles(), uci.load([ 'network', 'dhcp', 'firewall', 'system' ]), set.ifaces(), set.leases(),
			/* addresses of every device: netifd does not know the ones tailscaled sets */
			data.netDevices(), routeWritable([ 'admin', 'settings', 'networks' ]), sqmP ]);
	},

	/* uplinks with a delegated prefix: [ { name, label, prefix, len } ] (netifd's
	   ipv6-prefix, as ip6class names it: the interface, or its _6 companion) */
	pdSources() {
		return Object.values(this.live).filter((i) => (i['ipv6-prefix'] || []).length).map((i) => {
			const p = i['ipv6-prefix'][0];

			return { name: i.interface, label: `${data.netLabel(i.interface.replace(/_6$/, ''))} (${p.address}/${p.mask})`, prefix: p.address, len: p.mask };
		});
	},

	render([ , , ifaces, leases, devs, writable ]) {
		this.writable = writable !== false;
		this.devs = devs || {};
		this.live = {};
		ifaces.forEach((i) => this.live[i.interface] = i);
		this.leases = leases.dhcp_leases || [];
		this.root = E('div', { 'class': 'u-set' });
		this.list();
		if (this.writable && location.hash == '#new') this.edit(null);

		return this.root;
	},

	/* local networks: not loopback, not an upstream, VPN or tunnel
	   protocol, not in the wan zone (cortex/set.js lans()) */
	nets: () => set.lans(),

	/* the network whose subnet holds this browser's address (cx-remote), else the page's host */
	sessNet() {
		const ip = String(vui.remote() || '').replace(/^::ffff:/i, '');
		const find = (a) => this.nets().filter((s) => {
			const sb = this.sub(s);

			return !!sb && data.inCidr(a, sb.cidr);
		})[0]?.['.name'];

		return find(ip) || find(location.hostname) || null;
	},

	/* the bridge device section a network sits on directly (br-lan for lan), else null */
	bridgeOf(s) {
		return s?.device ? uci.sections('network', 'device').filter((d) => d.type == 'bridge' && d.name == s.device)[0] || null : null;
	},

	/* true when a network has no device, no legacy ifname, and is not a legacy bridge */
	isUnbound(s) {
		return !!s && !hasTokens(s.device) && !hasTokens(s.ifname) && s.type != 'bridge';
	},

	/* a WiFi-only empty bridge used exclusively by network s (not the LAN bridge), else null */
	emptyBridgeOf(s, vm) {
		const brd = this.bridgeOf(s);

		if (!brd)
			return null;

		const lanBr = vm?.bridge.name || vlan.lanBridge(vui.io)?.name || vlan.LAN_BRIDGE;

		if (brd.name == lanBr || brd.bridge_empty != '1' || hasTokens(brd.ports) ||
			Object.keys(brd).some((k) => !k.startsWith('.') && ![ 'name', 'type', 'bridge_empty', 'ports', 'igmp_snooping', 'multicast_querier' ].includes(k)))
			return null;

		return this.bridgeInUse(brd.name, s['.name']) ? null : brd;
	},

	bridgeInUse(bridge, name) {
		const uses = (dev) => dev == bridge || String(dev).startsWith(bridge + '.');
		return uci.sections('network', 'interface').some((s) => s['.name'] != name &&
			(uses(s.device) || ifnamesOf(s).some(uses) ||
			(s.type == 'bridge' && !hasTokens(s.device) && `br-${s['.name']}`.slice(0, 15) == bridge))) ||
			uci.sections('network', 'bridge-vlan').some((bv) => uses(bv.device)) ||
			uci.sections('network', 'device').some((d) => ifnamesOf(d).some(uses) || toList(d.ports).some(uses));
	},

	/* Give a WiFi-only network a free bridge device to shape. */
	ensureBridge(name) {
		const devs = uci.sections('network', 'device');
		const lanBr = vlan.lanBridge(vui.io)?.name || vlan.LAN_BRIDGE;
		const base = `br-${name}`.slice(0, 15);

		for (let i = 1; ; i++) {
			const suf = i == 1 ? '' : String(i);
			const dev = `${base.slice(0, 15 - suf.length)}${suf}`;

			if (dev == lanBr || devs.some((d) => d.name == dev) || this.bridgeInUse(dev, name))
				continue;

			const sid = uci.add('network', 'device');

			set.put('network', sid, 'name', dev);
			set.put('network', sid, 'type', 'bridge');
			set.put('network', sid, 'bridge_empty', '1');
			set.put('network', name, 'device', dev);

			return dev;
		}
	},

	/* a local network must not overlap an Internet connection's subnet: the router would
	   route its own uplink into the LAN and hand out addresses that already exist upstream */
	vUplinkClash(v) {
		const m = /^([\d.]+)\/(\d+)$/.exec(v || '');
		if (!m) return null;
		const wans = set.wans().map((w) => w['.name']);
		const configured = uci.sections('network', 'interface').map((s) => s['.name']);
		for (const i of Object.values(this.live || {})) {
			const name = i.interface;
			const companion = /_6$/.test(name) && !configured.includes(name) && wans.includes(name.replace(/_6$/, ''));
			if (!wans.includes(name) && !companion) continue;
			for (const a of i['ipv4-address'] || []) {
				const bits = Math.min(+m[2], +a.mask);
				if (data.netOf(m[1], bits) == data.netOf(a.address, bits))
					return _('This overlaps the Internet connection %s (%s/%s). Choose a different subnet.').format(data.netLabel(i.interface), a.address, a.mask);
			}
		}
		return null;
	},

	/* { net, bits, ip } of a network */
	sub(s) {
		const c = set.cidr(s);
		const m = c && /^([\d.]+)\/(\d+)$/.exec(c);

		if (!m) return null;

		const bits = +m[2];
		const net = data.netOf(m[1], bits) ?? 0;

		return { ip: m[1], bits, net, cidr: `${set.n2ip(net)}/${bits}` };
	},

	/* a Tailscale network: the tailnet's range (cortex/data.js), with this
	   router's own address in it as the tip (tailscaled sets it, so it
	   comes from the device, not from netifd) */
	tail(s, fam) {
		const dev = this.live[s['.name']]?.l3_device || this.live[s['.name']]?.device || s.device;

		/* a VPN tunnel (WireGuard, AmneziaWG…): this router's own address on
		   it, live from netifd, else as configured (option addresses, not
		   ipaddr, so sub() finds nothing) */
		if (set.VPN_PROTO.test(s.proto || '')) {
			const v6 = (x) => data.isIp6(String(x).split('/')[0]);
			const live = this.live[s['.name']]?.[fam == 4 ? 'ipv4-address' : 'ipv6-address'] || [];
			const own = live.length ? live.map((x) => `${x.address}/${x.mask}`) :
				L.toArray(s.addresses).filter((x) => fam == 4 ? !v6(x) : v6(x));

			return own.length ? E('span', { 'data-tip': _('This router\'s address on the tunnel') }, [ own.join(', ') ]) : null;
		}
		if (String(dev || '').indexOf(TAILSCALE_DEV) != 0) return null;
		const a = ((this.devs[dev] || {})[fam == 4 ? 'ipaddrs' : 'ip6addrs'] || []).map((x) => x.address).filter((x) => !data.isLinkLocal(x))[0];

		return E('span', { 'data-tip': a ? _('This router: %s').format(a) : null }, [ fam == 4 ? data.TAILNET4 : data.TAILNET6 ]);
	},

	pool(s, d) {
		const sb = this.sub(s);

		if (!sb || !d || d.ignore == '1') return null;

		const { first, size } = set.dhcpPool(sb.net, d);
		const used = this.leases.filter((l) => { const n = set.ip2n(l.ipaddr); return n >= first && n < first + size; }).length;

		return { start: first, size, used };
	},

	list() {
		history.replaceState(null, '', location.pathname);
		const host = uci.get('system', '@system[0]', 'hostname') || _('This router');
		const vm = this.vm = vlan.model(vui.io);
		const vids = vm ? vm.nets.filter((n) => !n.def).length : 0;
		const table = set.table([
				[ _('Name'), (s) => E('span', {}, [ set.status(this.live[s['.name']]?.up, label(s['.name'])) ]), 'u-nwc-n' ],
				/* UniFi shows the VLAN ID column once a second VLAN exists */
				vids ? [ _('VLAN ID'), (s) => { const v = vm.vidOfNet(s['.name']); return v != null ? E('span', { 'class': 'u-vid' }, [ String(v) ]) : null; }, 'u-nwc-v' ] : null,
				[ _('Router'), () => host, 'u-nwc-r' ],
				[ _('Subnet'), (s) => this.sub(s)?.cidr || this.tail(s, 4), 'u-nwc-s' ],
				[ _('IPv6 Subnet'), (s) => { const p = (this.live[s['.name']]?.['ipv6-prefix-assignment'] || [])[0]; return p ? `${p.address}/${p.mask}` : this.tail(s, 6); }, 'u-nwc-6' ],
				[ _('DHCP'), (s) => { const d = set.dhcpOf(s['.name']); return d && d.ignore != '1' ? _('Server') : _('None'); }, 'u-nwc-d' ],
				[ _('IP Leases'), (s) => { const p = this.pool(s, set.dhcpOf(s['.name'])); return p ? `${p.used} / ${p.size}` : null; }, 'u-nwc-l' ],
				[ _('Available'), (s) => { const p = this.pool(s, set.dhcpOf(s['.name'])); return p ? String(p.size - p.used) : null; }, 'u-nwc-a' ]
		].filter(Boolean), this.nets(), (s) => this.edit(s), _('No local networks.'));

		/* Rows open the network editor; make that action explicit to assistive tech. */
		table.querySelectorAll('tbody tr.u-click').forEach((tr) => {
			const name = tr.querySelector('td.u-nwc-n')?.textContent?.trim();
			tr.setAttribute('role', 'button');
			tr.setAttribute('aria-label', _('Edit %s').format(name || _('network')));
			if (this.writable === false) tr.setAttribute('aria-label', _('View %s').format(name || _('network')));
			tr.addEventListener('keydown', (ev) => {
				if (ev.key == ' ' || ev.key == 'Spacebar') { ev.preventDefault(); tr.click(); }
			});
		});

		dom.content(this.root, [
			this.writable ? '' : (typeof set.readOnlyNote == 'function' ? set.readOnlyNote() : ''),
			set.box(null, null, table, [ this.writable !== false ? [ _('Create New'), () => this.edit(null) ] : null, [ _('Manage'), L.url('admin/network/network') ] ].filter(Boolean)),
			vm && !vm.filtering && vids ? set.info(_('VLAN filtering is off on the LAN bridge, so every port carries every VLAN. The first change in a port profile turns it on.')) : '',
			this.bridgeSaving ? this.root.querySelector('.u-nw-glob') : this.globals(),
			set.links([
				vm ? [ _('Manage port VLAN assignments'), L.url('admin/ports') ] : null,
				[ _('Interfaces (LuCI)'), L.url('admin/network/network') ],
				[ _('DHCP and DNS (LuCI)'), L.url('admin/network/dhcp') ],
				[ _('Routing (LuCI)'), L.url('admin/network/routes') ]
			])
		]);
	},

	/*
	 * NW02: the 10.6 page-wide settings under the list. Each row shows the
	 * router's real setting; the switch-level ones are read from the LAN
	 * bridge. Values with an editor elsewhere link there (the LAN network
	 * editor's Advanced has multicast snooping; zones hold the default
	 * policy); services this firmware lacks are shown unavailable.
	 */
	globals() {
		const lanz = uci.sections('firewall', 'zone').filter((z) => z.name == 'lan')[0];
		const posture = lanz ? (lanz.forward == 'ACCEPT' && lanz.input == 'ACCEPT' ? 'allow' : 'block') : 'allow';
		const br = lanSwitchBridge(vui.io);
		const hasBridge = !!(br && br['.name']);
		const canWrite = this.writable !== false && !(typeof L != 'undefined' && typeof L.hasViewPermission == 'function' && L.hasViewPermission() === false);
		const editable = hasBridge && canWrite;
		const lockedTip = !hasBridge ? _('No LAN bridge device is configured.') : _('Read-only session.');
		const rstpTip = _('OpenWrt\'s Linux bridge implements STP; RSTP is not available here.');
		const parseMtu = (v) => {
			const raw = v != null && String(v).trim() !== '' ? String(v).trim() : null;
			const num = raw != null && /^[0-9]+$/.test(raw) ? Number(raw) : null;

			return { raw, num, jumbo: num != null && Number.isSafeInteger(num) && num > 1500 };
		};
		let initStp = br?.stp == '1' ? 'stp' : 'off';
		let initMtu = parseMtu(br?.mtu);
		const dis = (t) => ({ 'disabled': '', 'data-tip': t, 'aria-describedby': 'u-nw-glob-note' });
		const radio = (name, items, cur, tip) => E('div', { 'class': 'u-fradios' }, items.map(([ v, t ]) =>
			E('label', Object.assign({ 'class': 'u-fcheck u-fdis' }, tip ? { 'data-tip': tip } : {}), [
				E('input', { 'type': 'radio', 'name': name, 'disabled': '', 'checked': v == cur ? '' : null, 'aria-describedby': 'u-nw-glob-note' }), E('span', {}, [ t ]) ])));
		const check = (on, tip, text) => E('label', { 'class': 'u-fcheck u-fdis', 'data-tip': tip }, [
			E('input', { 'type': 'checkbox', 'disabled': '', 'checked': on ? '' : null, 'aria-describedby': 'u-nw-glob-note' }), text ? E('span', { 'class': 'u-muted' }, [ text ]) : '' ]);
		const row = (label, ctl) => E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ label ]), E('div', { 'class': 'u-fctl' }, [ ctl ]) ]);
		const link = (t, href, tip) => href ? E('a', { 'href': href }, [ t ]) : E('button', Object.assign({ 'type': 'button', 'class': 'u-link' }, dis(tip)), [ t ]);

		let stpCtl, jumboRow, actionRow = '';

		if (!editable) {
			stpCtl = E('div', { 'class': 'u-fradios', 'role': 'radiogroup', 'aria-label': _('Spanning Tree Protocol') },
				[ [ 'stp', _('STP'), lockedTip ], [ 'rstp', _('RSTP'), rstpTip ], [ 'off', _('Disabled'), lockedTip ] ].map(([ v, t, tip ]) =>
					E('label', { 'class': 'u-fcheck u-fdis', 'data-tip': tip }, [
						E('input', { 'type': 'radio', 'name': 'nw-stp', 'value': v, 'disabled': '', 'aria-describedby': 'u-nw-glob-note', 'checked': v == initStp ? '' : null }), E('span', {}, [ t ]) ])));
			jumboRow = row(E('span', { 'data-tip': _('Larger network packets for faster transfers between devices that support them.') }, [ _('Jumbo Frames') ]), check(initMtu.jumbo, lockedTip, initMtu.raw ? `MTU ${initMtu.raw}` : 'MTU 1500'));
		}
		else {
			let needsReload = false;
			const offMtuText = () => !initMtu.jumbo && initMtu.raw ? `MTU ${initMtu.raw}` : 'MTU 1500';
			const stpInputs = [ [ 'stp', _('STP'), false, null ], [ 'rstp', _('RSTP'), true, rstpTip ], [ 'off', _('Disabled'), false, null ] ].map(([ v, t, d, tip ]) => {
				const inp = E('input', { 'type': 'radio', 'name': 'nw-stp', 'value': v, 'disabled': d ? '' : null, 'checked': v == initStp ? '' : null });

				return { v, inp, fixed: d, node: E('label', Object.assign({ 'class': `u-fcheck${d ? ' u-fdis' : ''}` }, tip ? { 'data-tip': tip } : {}), [ inp, E('span', {}, [ t ]) ]) };
			});
			const curStp = () => stpInputs.filter((x) => !x.fixed && x.inp.checked)[0]?.v || initStp;

			const jumboCheck = E('input', { 'type': 'checkbox', 'checked': initMtu.jumbo ? '' : null, 'aria-label': _('Jumbo Frames') });
			const mtuText = E('span', { 'class': 'u-muted' }, [ offMtuText() ]);
			const mtuInput = E('input', {
				'type': 'number', 'inputmode': 'numeric', 'class': 'cbi-input-text u-nw-mtu',
				'min': String(JUMBO_MTU_MIN), 'max': String(JUMBO_MTU_MAX), 'step': '1',
				'value': initMtu.jumbo ? String(initMtu.num) : '', 'placeholder': JUMBO_MTU_DEFAULT,
				'aria-label': _('Bridge MTU')
			});
			const mtuWrap = E('span', { 'class': 'u-nw-mtu-wrap' }, [ E('span', { 'class': 'u-muted' }, [ 'MTU' ]), mtuInput ]);
			const jumboErr = E('div', { 'class': 'u-ferr' });
			const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
			const saveBtn = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'disabled': '' }, [ _('Save') ]);

			const readMtu = () => mtuInput.validity?.badInput ? '?' : mtuInput.value.trim();
			const isSameMtu = (raw) => initMtu.jumbo && /^[1-9][0-9]*$/.test(raw) && Number(raw) === initMtu.num;
			const setMtuErr = (err) => {
				dom.content(jumboErr, err || '');
				jumboRow.classList.toggle('u-invalid', !!err);
				if (err)
					mtuInput.setAttribute('aria-invalid', 'true');
				else
					mtuInput.removeAttribute('aria-invalid');
			};
			const clearErr = () => setMtuErr(null);
			const isDirty = () => {
				if (curStp() !== initStp)
					return true;
				if (jumboCheck.checked !== initMtu.jumbo)
					return true;
				if (!jumboCheck.checked)
					return false;

				return !isSameMtu(readMtu());
			};
			const sync = (clearMsg) => {
				const on = jumboCheck.checked;
				const saving = !!this.bridgeSaving || needsReload;

				mtuWrap.hidden = !on;
				mtuText.hidden = on;
				mtuText.textContent = offMtuText();
				if (!on)
					clearErr();
				if (clearMsg) {
					dom.content(msg, '');
					msg.className = 'u-ebar-msg';
				}
				stpInputs.forEach(({ inp, fixed }) => {
					if (!fixed)
						inp.disabled = saving;
				});
				jumboCheck.disabled = saving;
				mtuInput.disabled = saving;
				saveBtn.disabled = saving || !isDirty();
			};

			stpInputs.forEach(({ inp, fixed }) => {
				if (!fixed)
					inp.addEventListener('change', () => sync(true));
			});
			jumboCheck.addEventListener('change', () => {
				if (jumboCheck.checked && !mtuInput.value.trim() && !mtuInput.validity?.badInput)
					mtuInput.value = initMtu.jumbo ? String(initMtu.num) : JUMBO_MTU_DEFAULT;
				sync(true);
			});
			mtuInput.addEventListener('input', () => {
				if (jumboRow.classList.contains('u-invalid')) {
					const raw = readMtu();

					setMtuErr(isSameMtu(raw) ? null : vJumboMtu(raw));
				}
				sync(true);
			});

			saveBtn.addEventListener('click', async () => {
				if (this.bridgeSaving || needsReload || !isDirty())
					return;

				const nextStp = curStp();
				const nextJumbo = jumboCheck.checked;
				let nextMtuStr = null;
				let mtuChanged = nextJumbo !== initMtu.jumbo;

				if (nextJumbo) {
					const raw = readMtu();

					if (!isSameMtu(raw)) {
						const err = vJumboMtu(raw);

						if (err) {
							setMtuErr(err);
							mtuInput.focus?.();
							return;
						}
						nextMtuStr = String(Number(raw));
						mtuChanged = true;
					}
				}

				clearErr();
				const stpChanged = nextStp !== initStp;

				if (!stpChanged && !mtuChanged) {
					sync(false);
					return;
				}

				this.bridgeSaving = true;
				sync(true);
				const prevStp = uci.get('network', br['.name'], 'stp');
				const prevMtu = uci.get('network', br['.name'], 'mtu');
				try {
					if (stpChanged)
						set.put('network', br['.name'], 'stp', nextStp == 'stp' ? '1' : null);
					if (mtuChanged)
						set.put('network', br['.name'], 'mtu', nextJumbo ? nextMtuStr : null);
					await uci.save();
					initStp = nextStp;
					if (mtuChanged) {
						initMtu = parseMtu(nextJumbo ? nextMtuStr : null);
						mtuInput.value = initMtu.jumbo ? String(initMtu.num) : '';
					}
					try {
						if (typeof ui != 'undefined' && ui.changes?.init)
							await ui.changes.init();
						dom.content(msg, _('Saved. Apply it with Save & Apply under Unsaved Changes.'));
						msg.className = 'u-ebar-msg u-ok';
					}
					catch {
						dom.content(msg, _('Changes were staged. Reload this page to refresh Unsaved Changes before applying.'));
						msg.className = 'u-ebar-msg u-bad';
					}
				}
				catch (e) {
					// LuCI may have staged a subset of the changes or unloaded its cache.
					needsReload = !uci.get('network', br['.name']);
					if (stpChanged && !needsReload)
						set.put('network', br['.name'], 'stp', prevStp);
					if (mtuChanged && !needsReload)
						set.put('network', br['.name'], 'mtu', prevMtu);
					dom.content(msg, (e?.message || String(e)) + ' ' + _('Some changes may have been saved. Reload this page and check Unsaved Changes before applying.'));
					msg.className = 'u-ebar-msg u-bad';
				}
				finally {
					this.bridgeSaving = false;
					sync(false);
				}
			});

			stpCtl = E('div', { 'class': 'u-fradios', 'role': 'radiogroup', 'aria-label': _('Spanning Tree Protocol') }, stpInputs.map((x) => x.node));
			jumboRow = row(E('span', { 'data-tip': _('Larger network packets for faster transfers between devices that support them.') }, [ _('Jumbo Frames') ]), E('div', {}, [
				E('div', { 'class': 'u-nw-jumbo' }, [
					E('label', { 'class': 'u-fcheck' }, [ jumboCheck, mtuText ]),
					mtuWrap
				]),
				jumboErr
			]));
			actionRow = row('', E('div', {}, [
				E('div', { 'class': 'u-fhelp' }, [ _('Changing STP or MTU briefly interrupts LAN connections. All switches and devices on the LAN must support the configured MTU.') ]),
				E('div', { 'class': 'u-sacts' }, [ saveBtn, msg ])
			]));
			sync(false);
		}

		return E('div', { 'class': 'u-form u-nw-glob' }, [
			E('p', { 'class': 'u-muted', 'id': 'u-nw-glob-note' }, [
				_('These settings are read-only here because they belong to the LAN zone or bridge. Use the link on a row to change them, or create a port profile below.')
			]),
			row(_('Default Security Posture'), E('div', {}, [ radio('nw-posture', [ [ 'allow', _('Allow All') ], [ 'block', _('Block All') ] ], posture,
				_('Set by the LAN zone policies; change it in Zones.')), E('a', { 'class': 'u-nw-sub', 'href': L.url('admin/settings/policy/zones') }, [ _('Zones') ]) ])),
			row(E('span', { 'data-tip': _('Sends multicast traffic, such as IPTV, only to the devices that asked for it.') }, [ _('IGMP Snooping') ]), check(br?.igmp_snooping == '1', _('Change it in the LAN network editor, under Advanced.'),
				br?.igmp_snooping == '1' ? _('On for the LAN bridge') : _('Off for the LAN bridge'))),
			E('div', { 'class': 'u-fhead' }, [ _('Global Switch Settings') ]),
			row(E('span', { 'data-tip': _('Prevents network loops when two cables or switches are connected in a circle.') }, [ _('Spanning Tree Protocol') ]), stpCtl),
			jumboRow,
			actionRow,
			canWrite ? row(_('Port Profiles'), E('a', { 'href': L.url('admin/ports') + '#tab=settings', 'aria-label': _('Create New port profile') }, [ _('Create New') ])) : null
		].filter(Boolean));
	},

	edit(s) {
		const n = s ? s['.name'] : null;
		if (!this.writable) {
			if (!n) return;
			const d = set.dhcpOf(n);
			const sb = this.sub(s);
			const dns = optOf(d, 6, ' ');
			const rdns = L.toArray(s.dns).join(' ');
			const dhcp = d && d.ignore != '1';
			const dyn = d && ((d.dynamicdhcpv4 != null && d.dynamicdhcpv4 !== '') ? d.dynamicdhcpv4 : d.dynamicdhcp);
			const dynamicDhcp = dhcp && d.dhcpv4 != 'disabled' && dyn != '0';
			const pool = sb && d ? set.dhcpPool(sb.net, d) : null;
			const rows = [
				[ _('Router'), uci.get('system', '@system[0]', 'hostname') || _('This router') ],
				[ _('Gateway IP/Subnet'), sb ? `${sb.ip}/${sb.bits}` : '-' ],
				[ _('DHCP Mode'), dhcp ? _('DHCP Server') : _('None') ],
				[ _('DHCP Range Start'), dynamicDhcp && pool ? set.n2ip(pool.first) : '-' ],
				[ _('DHCP Range End'), dynamicDhcp && pool ? set.n2ip(pool.last) : '-' ],
				[ _('DHCP DNS servers'), dhcp ? (dns || _('Automatic')) : '-' ],
				[ _('Lease Time'), dhcp ? (d.leasetime || set.DHCP_DEFAULTS.leasetime) : '-' ],
				[ _('DNS servers'), rdns || _('Automatic') ],
				[ _('Router Advertisement'), !d || d.ra == 'server' ? _('On') : (d.ra == 'disabled' ? _('Off') : d.ra) ],
				[ _('DHCPv6 Server'), d?.dhcpv6 == 'server' ? _('On') : _('Off') ]
			];
			const panel = cui.drawer(label(n), () => set.table([
				[ _('Setting'), (r) => r[0] ],
				[ _('Value'), (r) => r[1] ]
			], rows));
			this.setupDrawer(panel);
			return;
		}
		const d = n ? set.dhcpOf(n) : null;
		const sb = s ? this.sub(s) : null;
		const f = new set.Form();
		const taken = uci.sections('network', 'interface').map((x) => x['.name']);
		const dns = optOf(d, 6, ' ');
		const o43 = optOf(d, 43), wins = optOf(d, 44, ' '), bsrv = optOf(d, 66), bfile = optOf(d, 67);
		const zones = uci.sections('firewall', 'zone').map((z) => [ z.name, z.name ]);
		const vm = vlan.model(vui.io);
		const net = vm?.nets.filter((x) => x.name == n)[0];
		const vidNow = net && !net.def ? net.vid : null;
		const sess = this.sessNet();
		const moves = !!(n && (n == sess || n == 'lan'));
		const oldIp = n ? (set.cidr(uci.get('network', n)) || '').split('/')[0] : null;
		const used = vm ? vm.managed.concat(vm.unmanaged).filter((x) => x != vidNow) : [];
		const allow = vm ? vm.bridge.ports.filter((p) => vm.ports[p].mode == 'all').map((p) => data.portLabel(p)) : [];
		const vVlan = (v, all) => {
			if (!v) return null;
			const bad = set.vVlan(v);

			if (bad) return bad;
			if (+v == (vm?.defVid ?? 1)) return _('VLAN %d is the Default network.').format(+v);
			if (used.indexOf(+v) >= 0) return vm.netOf(+v) ? _('VLAN %d is used by %s.').format(+v, label(vm.netOf(+v).name)) : _('VLAN %d is already set up on the LAN bridge.').format(+v);
			if (n && n == sess && String(v) != String(vidNow ?? '') && !all.override) return _('This browser reaches the router through this network; changing its VLAN would cut this page off.');

			return null;
		};
		const inSub = (v, all) => {
			const c = /^([\d.]+)\/(\d+)$/.exec(all.cidr || ''), x = set.ip2n(v);

			if (!v) return null;	/* empty = auto (set.DHCP_DEFAULTS), as save() writes it */
			if (!c || x == null) return _('Enter a valid IPv4 address.');

			return data.inCidr(x, all.cidr) ? null : _('The address must be inside %s.').format(all.cidr);
		};
		const srv = (v) => v.dhcp == 'server';
		/* an existing DHCP option left as it is always passes, so an untouched network saves unchanged */
		const same = (init, fn) => (v, all) => init && v == init ? null : fn(v, all);
		const ips = (v) => data.splitList(v).length && data.splitList(v).every((x) => set.IP4.test(x)) ? null : _('Enter one or more IPv4 addresses.');
		const pool = sb && d ? set.dhcpPool(sb.net, d) : null;
		const startIp = pool ? set.n2ip(pool.first) : '';
		const endIp = pool ? set.n2ip(pool.last) : '';

		/* NW03: the 10.6 editor groups. Identity (Name, Router, Zone), IPv4
		   (address/subnet with the computed summary, VLAN ID, isolation),
		   DHCP, IPv6, then Advanced. Field keys and save() are unchanged. */
		if (n)
			f.text(_('Name'), label(n));
		else
			f.input('name', _('Name'), '', { placeholder: 'guest', validate: (v) => set.vName(v) || (taken.indexOf(v) >= 0 ? _('This name is already used.') : null) });

		f.text(_('Router'), uci.get('system', '@system[0]', 'hostname') || _('This router'));

		if (!n) {
			f.radios('fw', _('Zone'), 'isolate', [ [ 'isolate', _('Isolated (own zone)') ], [ 'zone', _('Existing zone') ] ], {
				helpPopover: true, help: _('Isolated: its own zone (net_<VLAN ID>) that reaches the Internet but not your other networks; the router answers only DHCP and DNS. Fine-tune it in the Firewall.') });
			f.select('zone', '', 'lan', zones, { show: (v) => v.fw == 'zone', help: _('"lan" can reach the Internet and the other local networks.') });
		}
		else {
			f.text(_('Zone'), set.zoneOf(n)?.name || '-');
		}

		f.head(_('IPv4'));
		f.input('cidr', _('Gateway IP/Subnet'), sb ? `${sb.ip}/${sb.bits}` : '', { placeholder: '192.168.10.1/24', validate: (v) => set.vCidr(v) || this.vUplinkClash(v),
			helpPopover: true, help: _('The address of this router on the network, with the subnet size.') });

		/* the 10.6 summary under the address: computed from the field, read-only */
		const summary = E('div', { 'class': 'u-ipsum' });
		const drawSummary = () => {
			const m = /^([\d.]+)\/(\d+)$/.exec(f.values().cidr || '');
			const ip = m && set.ip2n(m[1]);

			if (ip == null || !m || +m[2] > 30 || +m[2] < 8) {
				dom.content(summary, '');
				return;
			}

			const bits = +m[2], net = data.netOf(ip, bits), bc = (net | (~data.maskOf(bits) >>> 0)) >>> 0;
			const v = f.values();
			const auto = set.dhcpPool(net, {});
			const a = set.ip2n(v.start) ?? auto.first, b = set.ip2n(v.end) ?? auto.last;

			dom.content(summary, [
				[ _('Gateway IP'), m[1] ], [ _('Broadcast IP'), set.n2ip(bc) ], [ _('Usable IPs'), String(bc - net - 1) ],
				[ _('IP Range'), `${set.n2ip(net + 1)} - ${set.n2ip(bc - 1)}` ], [ _('Subnet Mask'), set.bits2mask(bits) ],
				v.dhcp == 'server' ? [ _('DHCP Pool Size'), String(Math.max(0, b - a + 1)) ] : null,
				v.dhcp == 'server' ? [ _('DHCP Range'), `${set.n2ip(a)} - ${set.n2ip(b)}` ] : null
			].filter(Boolean).map(([ k, x ]) => E('div', {}, [ E('span', {}, [ k ]), E('span', {}, [ x ]) ])));
		};
		f.text('', summary);
		f.node.addEventListener('cortex-form-change', drawSummary);
		f.node.addEventListener('input', drawSummary);

		const vlanHelp = !vm ? _('Device br-lan.ID. Leave empty for a WiFi-only network.') : allow.length
			? _('Carried tagged on the ports set to Allow All (%s); change ports under Port Profiles. Leave empty for a WiFi-only network.').format(allow.join(', '))
			: _('No port is set to Allow All; add it to ports under Port Profiles. Leave empty for a WiFi-only network.');

		if (!n || vidNow != null || (vm && (this.isUnbound(s) || this.emptyBridgeOf(s, vm)))) {
			const fv = f.input('vlan', _('VLAN ID'), vidNow != null ? String(vidNow) : '', { type: 'number', placeholder: _('none'), validate: vVlan, help: vlanHelp });
			/* a number input reads '' for text it cannot parse; that is an error, not "no VLAN" */
			fv.get = () => fv.ctl.validity.badInput ? '?' : fv.ctl.value.trim();
			f.check('override', '', false, _('I have another way in; change it anyway'), { show: (v) => n && n == sess && String(v.vlan) != String(vidNow ?? '') });
		}
		else if (net?.def) {
			f.text(_('VLAN ID'), E('span', { 'class': 'u-vid' }, [ `${net.vid} (${_('Default, untagged')})` ]));
		}

		if (!n)
			f.check('inet', '', true, _('Allow Internet Access'), { show: (v) => v.fw == 'isolate' });

		f.radios('dhcp', _('DHCP Mode'), d && d.ignore != '1' ? 'server' : (n ? 'none' : 'server'), [ [ 'none', _('None') ], [ 'server', _('DHCP Server') ] ]);
		f.input('start', _('DHCP Range Start'), startIp, { show: (v) => v.dhcp == 'server', validate: inSub, placeholder: _('auto') });
		f.input('end', _('DHCP Range Stop'), endIp, { show: (v) => v.dhcp == 'server', placeholder: _('auto'),
			validate: (v, all) => inSub(v, all) || (set.ip2n(v) < set.ip2n(all.start) ? _('The range ends before it starts.') : null) });
		f.radios('dnsmode', _('DNS Server'), dns ? 'manual' : 'auto', [ [ 'auto', _('Auto') ], [ 'manual', _('Manual') ] ], { show: (v) => v.dhcp == 'server' });
		f.input('dns', '', dns, { show: (v) => v.dhcp == 'server' && v.dnsmode == 'manual', placeholder: '1.1.1.1 8.8.8.8',
			validate: same(dns, ips) });
		f.input('lease', _('Lease Time'), d?.leasetime || set.DHCP_DEFAULTS.leasetime, { show: (v) => v.dhcp == 'server',
			validate: (v) => /^(\d+[smhdw]?|infinite)$/.test(v) ? null : _('E.g. 12h, 30m, 7d or infinite.') });

		f.head(_('IPv6'));
		const v6cur = s?.cortex_ip6share == '1' ? 'share' : s?.ip6assign ? 'pd' : 'off';
		f.radios('v6', _('Interface Type'), v6cur, [ [ 'off', _('None') ], [ 'pd', _('Prefix Delegation') ] ].concat(n == 'lan' ? [] : [ [ 'share', _('Share LAN /64') ] ]).concat([ [ 'static', _('Static'), true ] ]), {
			helpPopover: true, help: _('Prefix Delegation assigns part of an IPv6 prefix delegated to this router to the network. Share LAN /64 gives the network addresses from the LAN\'s prefix when the ISP delegates a single /64: the router answers neighbour discovery for the hosts on each side (NDP proxy).') });
		f.select('v6size', _('IPv6 Prefix Size'), s?.ip6assign || '64', [ 64, 63, 62, 60, 56 ].map((x) => [ String(x), `/${x}` ]), { show: (v) => v.v6 == 'pd' });

		/* UniFi: Prefix Delegation Interface + Prefix Delegation ID */
		const pds = this.pdSources();
		f.select('v6class', _('Prefix Delegation Interface'), s?.ip6class ? L.toArray(s.ip6class)[0] : '', [ [ '', _('Any') ] ].concat(pds.map((x) => [ x.name, x.label ])), {
			show: (v) => v.v6 == 'pd', helpPopover: true,
			help: _('The uplink whose delegated prefix this network takes a part of. Any: the first one with room.') });
		f.check('v6hintauto', _('Prefix Delegation ID'), !s?.ip6hint, _('Auto'), { show: (v) => v.v6 == 'pd' });
		f.input('v6hint', '', s?.ip6hint || '', { show: (v) => v.v6 == 'pd' && !v.v6hintauto, placeholder: '1',
			help: (() => { const big = pds.filter((x) => x.len).sort((a, b) => a.len - b.len)[0];
				return big ? _('Which /%s of the delegated %s this network gets, in hex (0 to %s).').format('64', `${big.prefix}/${big.len}`, (2 ** Math.max(0, 64 - big.len) - 1).toString(16))
					: _('Which part of the delegated prefix this network gets, in hex. A /64 delegation has only one: 0.'); })(),
			validate: (v, all) => {
				if (all.v6hintauto || all.v6 != 'pd') return null;
				if (!/^[0-9a-fA-F]{1,4}$/.test(v)) return _('Enter a hex number, e.g. 1 or a0.');
				const big = pds.filter((x) => !all.v6class || x.name == all.v6class).map((x) => x.len).filter(Boolean).sort((a, b) => a - b)[0];
				const room = big ? 2 ** Math.max(0, +all.v6size - big) : null;
				if (room != null && parseInt(v, 16) >= room) return _('The delegated /%d has room for %d networks of /%s: enter 0 to %s.').format(big, room, all.v6size, (room - 1).toString(16));
				const dup = uci.sections('network', 'interface').filter((x) => x['.name'] != n && x.ip6assign && x.ip6hint && parseInt(x.ip6hint, 16) == parseInt(v, 16) &&
					(!all.v6class || !x.ip6class || L.toArray(x.ip6class)[0] == all.v6class))[0];
				return dup ? _('The network %s already uses this ID.').format(data.netLabel(dup['.name'])) : null;
			} });
		f.check('ra', _('Router Advertisement'), !d || d.ra == 'server', _('SLAAC'), { show: (v) => v.v6 == 'pd',
			helpPopover: true, help: _('Advertise the prefix so clients can configure their own IPv6 addresses.') });
		f.check('dhcpv6', _('DHCPv6 Server'), d?.dhcpv6 == 'server', null, { show: (v) => v.v6 == 'pd',
			helpPopover: true, help: _('Offer IPv6 addressing and other settings to clients that request DHCPv6.') });

		f.fold();

		/* NW04: the 10.6 DHCP service options, as dnsmasq DHCP options of this network */
		f.check('o43on', '', !!o43, _('Option 43'), { adv: true, show: srv });
		f.input('o43', '', o43, { adv: true, show: (v) => srv(v) && v.o43on, placeholder: '01:04:c0:00:02:0a', help: _('Vendor-specific information, as hex bytes.'),
			validate: same(o43, (v) => /^[\da-f]{2}(:[\da-f]{2})*$/i.test(v) ? null : _('Enter hex bytes separated by colons.')) });
		f.check('bootOn', '', !!(bsrv || bfile), _('Network Boot'), { adv: true, show: srv });
		/* option 66 and 67 each stand alone: a server without a file name, or a file name served by this router */
		f.input('bsrv', _('Boot Server'), bsrv, { adv: true, show: (v) => srv(v) && v.bootOn, placeholder: '192.0.2.10',
			validate: same(bsrv, (v, all) => set.vIp(v, !all.bfile)) });
		f.input('bfile', _('Boot File'), bfile, { adv: true, show: (v) => srv(v) && v.bootOn, placeholder: 'pxelinux.0',
			validate: same(bfile, (v, all) => (!v && all.bsrv) || (v && !/[\s,]/.test(v)) ? null : _('Enter a file name without spaces or commas.')) });
		f.check('winsOn', '', !!wins, _('WINS Server'), { adv: true, show: srv });
		f.input('wins', '', wins, { adv: true, show: (v) => srv(v) && v.winsOn, placeholder: '192.0.2.20', validate: same(wins, ips) });

		if (n) {
			f.input('gateway', _('Upstream Gateway'), s.gateway || '', { adv: true, validate: (v) => set.vIp(v), placeholder: _('none'),
				help: _('Only when this router reaches the Internet through this network.') });
			f.input('rdns', _('DNS for This Router'), L.toArray(s.dns).join(' '), { adv: true, placeholder: _('none'),
				validate: (v) => v.split(/\s+/).filter(Boolean).every((x) => set.IP4.test(x)) ? null : _('Enter IPv4 addresses.') });
		}

		/* IGMP/MLD snooping on the bridge (netifd: igmp_snooping, multicast_querier; the querier follows snooping when unset) */
		const brd = n ? this.bridgeOf(s) : null;

		if (brd) {
			f.check('mcsnoop', _('Multicast Snooping'), brd.igmp_snooping == '1', _('IGMP/MLD snooping'), { adv: true,
				helpPopover: true, help: _('Sends multicast streams (IPTV, SSDP) only to the ports and WiFi devices that joined them instead of to every port. IPv4 mDNS and other 224.0.0.x traffic still go everywhere; IPv6 groups, mDNS included, follow the joins.') });
			f.check('mcquerier', _('Multicast Querier'), (brd.multicast_querier ?? brd.igmp_snooping) == '1', _('Ask devices which groups they want'), { adv: true,
				show: (v) => v.mcsnoop,
				helpPopover: true, help: _('Needed when nothing else on this network sends IGMP/MLD queries. Another querier (e.g. an upstream router) takes over automatically.') });
		}

		const canSqm = !!(this.haveSqm && this.sqm && (!n || this.sqm.netIface(s, n) || (this.isUnbound(s) && s.proto == 'static' && n != 'loopback')));
		const bwBefore = canSqm ? this.sqm.netExtras(s, n) : null;

		if (canSqm)
			this.sqm.netFields(f, bwBefore);

		/* 10.6: the editor is the right-hand drawer over the list; only a removal changes the list */
		let gone = false;

		const panel = cui.drawer(n ? label(n) : _('Create New Network'), (close) => {
			const ed = set.editor({
				creating: !n,
				section: n ? [ [ 'network', n ], [ 'network', brd?.['.name'] ], [ 'dhcp', d?.['.name'] ] ] : null,
				form: f,
				back: () => { close(); gone ? this.list() : history.replaceState(null, '', location.pathname); },
				saved: () => { close(); this.list(); },
				applyLabel: n ? null : _('Create'),
				save: (v) => this.save(n, v, bwBefore),
				apply: () => {
					const m = /^([\d.]+)\//.exec(f.values().cidr || '');
					const ip = m ? m[1] : null;
					if (moves && ip && ip != oldIp)
						return set.applyRollback(ip);
					return ui.changes.apply(true);
				},
				note: moves ? _('This browser reaches the router through this network. If its address changes, this page follows the new address and confirms it there; without confirmation the old settings come back by themselves.') : null,
				remove: n && n != 'lan' && n != sess ? () => { gone = true; return this.remove(n); } : null,
				removeLabel: _('Remove Network'),
				removeText: _('Remove the network %s, its DHCP server and its firewall zone membership?').format(n)
			});

			drawSummary();

			return ed;
		});
		this.setupDrawer(panel);
	},

	/* The shared panel is visual only; give the editor dialog semantics and keep keyboard focus inside it. */
	setupDrawer(panel) {
		if (!panel || !panel.node) return;
		const node = panel.node;
		const opener = document.activeElement;
		if (panel.title) {
			if (!panel.title.id) panel.title.id = 'u-nw-drawer-title';
			node.setAttribute('aria-labelledby', panel.title.id);
		}
		node.setAttribute('role', 'dialog');
		node.setAttribute('aria-modal', 'true');

		const visible = (el) => {
			for (let p = el; p && p != node.parentElement; p = p.parentElement) {
				if (p.hidden || p.getAttribute?.('aria-hidden') == 'true' || p.style?.display == 'none') return false;
			}
			return true;
		};
		const focusables = () => Array.from(node.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
			.filter(visible);

		const baseClose = panel.close.bind(panel);
		let restored = false;
		panel.close = () => {
			const wasOpen = panel.isOpen;
			baseClose();
			if (wasOpen && !restored) {
				restored = true;
				node.removeEventListener('keydown', onKey);
				if (opener && opener.isConnected && typeof opener.focus == 'function') opener.focus();
			}
		};
		const onKey = (ev) => {
			if (ev.key == 'Escape') { ev.preventDefault(); ev.stopPropagation(); panel.close(); return; }
			if (ev.key != 'Tab') return;
			const items = focusables();
			if (!items.length) return;
			const first = items[0], last = items[items.length - 1];
			if (ev.shiftKey && (document.activeElement == first || !node.contains(document.activeElement))) {
				ev.preventDefault(); last.focus();
			}
			else if (!ev.shiftKey && (document.activeElement == last || !node.contains(document.activeElement))) {
				ev.preventDefault(); first.focus();
			}
		};
		node.addEventListener('keydown', onKey);
		const first = focusables().filter((el) => !el.closest('.u-pnl-head'))[0] || focusables()[0];
		if (first && typeof first.focus == 'function') first.focus();
	},

	save(n, v, bwBefore) {
		if (!this.writable) return;
		const name = n || v.name;
		const m = /^([\d.]+)\/(\d+)$/.exec(v.cidr);
		const bits = +m[2], net = data.netOf(m[1], bits);
		const put = set.put;
		const vm = vlan.model(vui.io);
		const br = vm?.bridge.name || vlan.LAN_BRIDGE;
		const oldVid = vm?.nets.filter((x) => x.name == n && !x.def)[0]?.vid ?? null;
		const newVid = v.vlan ? +v.vlan : null;

		if (bwBefore === undefined && this.haveSqm && this.sqm && n)
			bwBefore = this.sqm.netExtras(uci.get('network', n), n);

		if (!n) {
			uci.add('network', 'interface', name);
			put('network', name, 'device', newVid ? `${br}.${newVid}` : null);

			if (v.fw == 'isolate') {
				vlan.isolate(vui.io, name, vlan.zoneName(vui.io, name, newVid), { internet: v.inet, v6: v.v6 == 'pd' || v.v6 == 'share' });
			}
			else {
				const z = uci.sections('firewall', 'zone').filter((x) => x.name == v.zone)[0];

				if (z) put('firewall', z['.name'], 'network', L.toArray(z.network).concat([ name ]));
			}
		}

		const oldEmptyBridge = n && vm ? this.emptyBridgeOf(uci.get('network', name), vm) : null;

		/* the bridge VLAN: a new one goes to the Allow All ports; a changed ID keeps its section */
		if (vm && v.vlan !== undefined && newVid != oldVid) {
			const vd = uci.sections('network', 'device').filter((d) => d.type == '8021q' && d.name == uci.get('network', name, 'device'))[0];

			if (n && vd && newVid)
				put('network', vd['.name'], 'vid', String(newVid));
			else if (n)
				put('network', name, 'device', newVid ? `${br}.${newVid}` : null);

			if (oldEmptyBridge && uci.get('network', name, 'device') != oldEmptyBridge.name)
				uci.remove('network', oldEmptyBridge['.name']);

			if (oldVid != null && newVid != null)
				vlan.write(vui.io, vm, { renames: { [oldVid]: newVid } });
			else if (oldVid != null)
				vlan.write(vui.io, vm, { vids: vm.managed.filter((x) => x != oldVid || vm.nets.some((y) => y.vid == x && y.name != name)) });
			else
				vlan.write(vui.io, vlan.model(vui.io), {});
		}

		put('network', name, 'proto', 'static');
		put('network', name, 'ipaddr', m[1]);
		put('network', name, 'netmask', set.bits2mask(bits));
		put('network', name, 'ip6assign', v.v6 == 'pd' ? v.v6size : null);
		put('network', name, 'ip6hint', v.v6 == 'pd' && !v.v6hintauto && v.v6hint ? v.v6hint.toLowerCase() : null);
		put('network', name, 'ip6class', v.v6 == 'pd' && v.v6class ? [ v.v6class ] : null);
		put('network', name, 'cortex_ip6share', v.v6 == 'share' ? '1' : null);

		if (n) {
			put('network', name, 'gateway', v.gateway);
			put('network', name, 'dns', v.rdns.split(/\s+/).filter(Boolean));
		}

		/* an explicit '0' when off, so the firmware default (uci-defaults) leaves it off after an upgrade */
		const brd = n && v.mcsnoop !== undefined ? this.bridgeOf(uci.get('network', name)) : null;

		if (brd) {
			put('network', brd['.name'], 'igmp_snooping', v.mcsnoop ? '1' : '0');

			if (v.mcsnoop)
				put('network', brd['.name'], 'multicast_querier', v.mcquerier ? '1' : '0');
		}

		if (this.haveSqm && this.sqm && v.bwLimit !== undefined) {
			const cur = uci.get('network', name);
			let dev = this.sqm.netIface(cur, name);

			if (!dev && v.bwLimit && this.isUnbound(cur))
				dev = this.ensureBridge(name);

			this.sqm.netSave(name, dev, v, bwBefore, oldEmptyBridge?.name);
		}

		let d = set.dhcpOf(name);
		let sid = d?.['.name'];

		if (!d && v.dhcp == 'none' && v.v6 == 'off')
			return;

		if (!d) {
			sid = uci.add('dhcp', 'dhcp', name);
			put('dhcp', sid, 'interface', name);
		}

		put('dhcp', sid, 'ignore', v.dhcp == 'server' ? null : '1');

		if (v.dhcp == 'server') {
			const o = set.dhcpOpts(net, v.start, v.end);

			put('dhcp', sid, 'start', o.start);
			put('dhcp', sid, 'limit', o.limit);
			put('dhcp', sid, 'leasetime', v.lease);
			const list = (x) => data.splitList(x).join(',');
			/* an option the form left as it was keeps its entries byte for byte (spelling, order, duplicates);
			   only a changed one is rewritten, and options this form does not know are never touched */
			const chg = {
				6: (v.dnsmode == 'manual' ? v.dns : '') != optOf(d, 6, ' '),
				43: (v.o43on ? v.o43 : '') != optOf(d, 43),
				44: (v.winsOn ? v.wins : '') != optOf(d, 44, ' '),
				66: (v.bootOn ? `${v.bsrv}\n${v.bfile}` : '\n') != `${optOf(d, 66)}\n${optOf(d, 67)}`
			};

			chg[67] = chg[66];

			if (Object.values(chg).some(Boolean))
				put('dhcp', sid, 'dhcp_option', L.toArray(d?.dhcp_option).filter((o) => !Object.keys(chg).some((k) => chg[k] && dopt(k).test(o))).concat(
					chg[6] && v.dnsmode == 'manual' ? [ `6,${list(v.dns)}` ] : [], chg[43] && v.o43on ? [ `43,${v.o43}` ] : [],
					chg[44] && v.winsOn ? [ `44,${list(v.wins)}` ] : [],
					chg[66] && v.bootOn && v.bsrv ? [ `66,${v.bsrv}` ] : [], chg[66] && v.bootOn && v.bfile ? [ `67,${v.bfile}` ] : []));
		}

		/* Share LAN /64: RA of the shared prefix, not on-link (hosts send everything
		   to the router), and odhcpd's NDP relay with the LAN as master */
		const share = v.v6 == 'share';

		put('dhcp', sid, 'ra', (v.v6 == 'pd' && v.ra) || share ? 'server' : 'disabled');
		put('dhcp', sid, 'dhcpv6', v.v6 == 'pd' && v.dhcpv6 ? 'server' : 'disabled');
		put('dhcp', sid, 'ra_slaac', share ? '1' : d?.ra_slaac ?? null);
		put('dhcp', sid, 'ra_offlink', share ? '1' : null);
		put('dhcp', sid, 'ndp', share ? 'relay' : (d?.ndp == 'relay' ? null : d?.ndp ?? null));

		/* the LAN is the relay master while any network shares its prefix */
		const lanD = set.dhcpOf('lan');
		const others = uci.sections('network', 'interface').some((x) => x['.name'] != name && x['.name'] != 'lan' && x.cortex_ip6share == '1' && x.proto != 'wireguard');

		if (lanD && name != 'lan') {
			const on = share || others;

			put('dhcp', lanD['.name'], 'master', on ? '1' : null);
			put('dhcp', lanD['.name'], 'ndp', on ? 'relay' : (lanD.ndp == 'relay' ? null : lanD.ndp ?? null));
		}
	},

	remove(n) {
		if (!this.writable) return;
		const vm = vlan.model(vui.io);
		const vid = vm?.nets.filter((x) => x.name == n && !x.def)[0]?.vid;
		const network = uci.get('network', n);
		const emptyBridge = this.emptyBridgeOf(network, vm);
		const dev = this.haveSqm && this.sqm ? this.sqm.netIface(network, n) : null;

		if (dev && !uci.sections('network', 'interface').some((x) => x['.name'] != n && this.sqm.netIface(x, x['.name']) == dev))
			this.sqm.netRemove(dev);

		vlan.unisolate(vui.io, n);
		uci.remove('network', n);
		if (emptyBridge) uci.remove('network', emptyBridge['.name']);

		/* its bridge VLAN goes too, unless another network shares it */
		if (vid != null && !vm.nets.some((x) => x.vid == vid && x.name != n))
			vlan.write(vui.io, vm, { vids: vm.managed.filter((x) => x != vid) });

		set.dhcpsOf(n).forEach((d) => uci.remove('dhcp', d['.name']));
		set.zonesOf(n).forEach((z) => {
			const r = L.toArray(z.network).filter((x) => x != n);

			if (r.length) uci.set('firewall', z['.name'], 'network', r); else uci.unset('firewall', z['.name'], 'network');
		});
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
