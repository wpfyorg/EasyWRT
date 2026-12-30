'use strict';
'require view';
'require ui';
'require uci';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.vlanui as vlanui';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

/* Settings > Overview.
 * Licensed to the public under the Apache License 2.0.
 */

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), uci.load([ 'network', 'dhcp', 'firewall', 'system' ]), set.ifaces(), set.leases(),
			L.resolveDefault(data.wireless(), null),
			set.loadOpt([ 'wireless' ]).then((configs) => Array.isArray(configs) && configs.includes('wireless')),
			ui.menu.load() ]);
	},

	render([ , , ifaces, leases, wireless, hasWireless, tree ]) {
		const admin = ui.menu.getChildren(tree).find(n => n.name === 'admin');
		const settings = admin && ui.menu.getChildren(admin).find(n => n.name === 'settings');
		const shortcuts = settings ? ui.menu.getChildren(settings).filter(n =>
			['accesspoints', 'activity', 'protection', 'parental', 'profiles', 'storage'].includes(n.name)) : [];
		const live = {};
		const host = uci.get('system', '@system[0]', 'hostname') || _('This router');
		const S = (p) => L.url('admin/settings', p);
		const wifiNode = tree?.children?.admin?.children?.settings?.children?.wifi;
		const wifiRoute = !!wifiNode && wifiNode.satisfied !== false;
		const wirelessConfig = hasWireless === true;
		const lname = data.netLabel;
		const dhcp = set.dhcpOf;
		const radios = {};
		const lst = leases.dhcp_leases || [];
		const vlans = vlanui.model();
		const capacity = (s) => {
			const d = dhcp(s['.name']), sub = set.subnet(s);
			if (!d || d.ignore == '1' || !sub)
				return null;
			/* dnsmasq's pool: an empty start or limit is the default */
			const { first, size } = set.dhcpPool(data.ip2n(sub.split('/')[0]), d);
			if (!Number.isFinite(first) || !(size >= 1))
				return null;
			const used = lst.filter((lease) => {
				const ip = data.ip2n(lease.ipaddr || '');
				return ip != null && ip >= first && ip < first + size && data.inCidr(ip, sub);
			}).length;
			return { used, limit: size };
		};

		ifaces.forEach((i) => live[i.interface] = i);
		const ssids = {};

		if (wirelessConfig) {
			try {
				uci.sections('wireless', 'wifi-device').forEach((d) => radios[d['.name']] = d);
				/* a station is the WiFi Internet connection (Settings › Internet), not a WiFi network of this router */
				uci.sections('wireless', 'wifi-iface').filter((s) => s.mode != 'sta').forEach((s) => (ssids[s.ssid || '?'] ??= []).push(s));
			} catch (e) {}
		}


		return E('div', { 'class': 'u-set u-ov' }, [
			shortcuts.length ? E('nav', { 'aria-label': _('Settings'), 'style': 'display:flex;flex-wrap:wrap;gap:8px 20px' },
				shortcuts.map(n => E('a', { 'class': 'u-link', 'href': S(n.name) }, [ _(n.title) ]))) : null,
			wifiRoute && wirelessConfig ? set.box(_('WiFi'), 'wifi', set.table([
				[ _('Name'), (l) => l[0].ssid || '?' ],
				[ _('Network'), (l) => L.toArray(l[0].network).map(data.netLabel).join(', ') ],
				/* match the live interface by its UCI section, not by ssid/mode:
				 * once an AP is up, iwinfo overwrites w.mode ("Master") and
				 * w.ssid with runtime values, so ssid/mode comparisons fail
				 * (as the WiFi page does, wifi.js) */
				[ _('Broadcasting APs'), (l) => wireless?.wifaces ? ((l[0].mode || 'ap') == 'ap' &&
					wireless.wifaces.some((w) => w.up && l.some((s) => s['.name'] == w.section)) ? 1 : 0) : null ],
				[ _('Radio Band'), (l) => E('span', { 'class': 'u-chips-ro' }, l.map((s) => set.chip(data.BAND[radios[s.device]?.band] || s.device, s.disabled == '1' ? 'off' : ''))) ],
				[ _('Clients'), (l) => (wireless?.wifaces || []).filter((w) => l.some((s) => s['.name'] == w.section)).reduce((sum, w) => sum + (w.clients?.length || 0), 0) ],
				[ _('Security'), (l) => Array.from(new Set(l.map((s) => set.SEC_NAME[s.encryption || 'none'] || s.encryption))).filter(Boolean).join(', ') ]
			], Object.values(ssids), () => location.href = S('wifi'),
			Object.keys(radios).length ? _('No WiFi networks yet.') : _('This router has no WiFi radios.')),
			[ Object.keys(radios).length && [ _('Create New'), `${S('wifi')}#new` ], [ _('Manage'), S('wifi') ] ], 'ov-wifi') : '',

			set.box(_('Networks'), 'network', set.table([
				[ _('Name'), (s) => set.status(live[s['.name']]?.up, lname(s['.name'])) ],
				[ _('VLAN ID'), (s) => vlans?.vidOfNet(s['.name']) ],
				[ _('Router'), () => host ],
				[ _('Subnet'), (s) => set.subnet(s) ],
				[ _('IPv6 Subnet'), (s) => { const p = live[s['.name']]?.['ipv6-prefix-assignment']?.[0]; return p ? `${p.address}/${p.mask}` : null; } ],
				[ _('DHCP'), (s) => dhcp(s['.name']) && dhcp(s['.name']).ignore != '1' ? _('Server') : _('None') ],
				[ _('IP Leases'), (s) => { const pool = capacity(s); return pool ? `${pool.used} / ${pool.limit}` : null; } ],
				[ _('Available'), (s) => { const pool = capacity(s); return pool ? Math.max(0, pool.limit - pool.used) : null; } ]
			], set.lans(), () => location.href = S('networks'), _('No local networks.')),
			[ [ _('Create New'), `${S('networks')}#new` ], [ _('IP Table'), L.url('admin/clients') ], [ _('Manage'), S('networks') ] ], 'ov-net'),

		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
