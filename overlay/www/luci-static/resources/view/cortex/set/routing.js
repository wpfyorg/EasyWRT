'use strict';
'require view';
'require dom';
'require fs';
'require uci';
'require cortex.set as set';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.fw as fw';
// Modified by EasyWRT on 2026-12-20; based on luci-cortex by dtechterminal.

/*
 * Settings > Firewall > Routes (UniFi Network 11.1): the routes
 * the kernel holds, read like LuCI's Status › Routing does (ip route show
 * table all; without that, netifd's interface dump), typed Connected,
 * Static, Policy Based or VPN, with filters by type, IP version, interface
 * and state. Static routes configured but not installed are listed too.
 * Create New Route stages a network route / route6 section. BGP and OSPF
 * need a routing daemon this firmware does not ship. Licensed to the
 * public under the Apache License 2.0.
 */

/* routes through these count as VPN routes: set.VPN_PROTO. GRE and VXLAN
   are plain tunnels, not VPNs (owner, 2026-12-08). */
const VPN = set.VPN_PROTO;
const SKIP = /^(local|broadcast|anycast|multicast|nat)$/;
const TYPES = [ [ 'all', _('All Routes') ], [ 'connected', _('Connected') ], [ 'static', _('Static') ], [ 'pbr', _('Non-main tables') ], [ 'gateway', _('Via gateway') ], [ 'vpn', _('VPN') ] ];
const TNAME = Object.fromEntries(TYPES);

const v6 = (a) => String(a).indexOf(':') >= 0;
const norm = (d) => d == 'default' ? null : d.indexOf('/') >= 0 ? d : `${d}/${v6(d) ? 128 : 32}`;

/* "a.b.c.d" + 24 -> "a.b.c.0/24" (IPv4 only; IPv6 as given) */
function net(addr, mask) {
	if (v6(addr)) return `${addr}/${mask}`;

	const n = data.ip2n(addr);

	return n == null ? `${addr}/${mask}` : `${data.n2ip(data.netOf(n, mask))}/${mask}`;
}

/* a UCI static route's destination as the kernel shows it */
function target(s) {
	const fam6 = s['.type'] == 'route6';
	const t = s.target || (fam6 ? '::/0' : '0.0.0.0/0');

	return t.indexOf('/') >= 0 ? t : s.netmask ? `${t}/${set.mask2bits(s.netmask)}` : `${t}/${fam6 ? 128 : 32}`;
}

return view.extend({
	load() {
		const ip = (f) => L.resolveDefault(fs.exec('/sbin/ip', [ f, 'route', 'show', 'table', 'all' ]), null).then((r) => r?.code === 0 && r.stdout ? r.stdout : null);

		return Promise.all([
			set.useStyles(), uci.load('network'), set.ifaces(), ip('-4'), ip('-6'),
			typeof set.canWrite == 'function' ? set.canWrite([ 'admin', 'settings', 'policy', 'routing' ]) : true
		]);
	},

	render([ , , ifaces, r4, r6, writable ]) {
		this.ifaces = ifaces || [];
		this.writable = writable !== false;
		this.live = r4 != null || r6 != null ? this.parse(r4 || '', false).concat(this.parse(r6 || '', true)) : this.fromDump();
		this.type = 'all';
		this.sel = { fam: new Set(), iface: new Set(), state: new Set() };
		this.pg = {};
		this.root = E('div', { 'class': 'u-set u-pt' });
		this.list();

		const h = location.hash;
		const sid = /^#route=(.+)$/.exec(h);

		if (this.writable && (h == '#new' || sid)) {
			history.replaceState(null, '', location.pathname);
			this.edit(sid ? uci.get('network', decodeURIComponent(sid[1])) : null);
		}

		return this.root;
	},

	/* `ip route show table all` -> [{ dest, via, dev, table, metric, proto }] */
	parse(text, six) {
		return text.split('\n').map((l) => l.trim().split(/\s+/)).filter((t) => t[0] && !SKIP.test(t[0])).map((t) => {
			const r = { dest: t[0] };

			for (let i = 1; i < t.length - 1; i++)
				if (/^(via|dev|table|metric|proto|from)$/.test(t[i])) r[t[i]] = t[++i];

			r.dest = r.dest == 'default' ? (six ? '::/0' : '0.0.0.0/0') : norm(r.dest);

			return r;
		}).filter((r) => r.dev && r.table != 'local' && !/^(fe80::\/64|ff00::\/8)$/.test(r.dest));
	},

	/* netifd's view: the subnets and the routes of the interfaces that are up */
	fromDump() {
		const out = [];

		this.ifaces.filter((i) => i.up && i.interface != 'loopback').forEach((i) => {
			const dev = i.l3_device || i.device;

			(i['ipv4-address'] || []).concat(i['ipv6-address'] || []).forEach((a) => a.mask && out.push({ dest: net(a.address, a.mask), dev, proto: 'kernel' }));
			(i.route || []).forEach((r) => out.push({ dest: `${r.target}/${r.mask}`, via: /^(0\.0\.0\.0|::)$/.test(r.nexthop) ? null : r.nexthop, dev, metric: r.metric, table: r.table }));
		});

		return out;
	},

	ifOf(dev) {
		return this.ifaces.filter((i) => i.l3_device == dev || i.device == dev)[0];
	},

	rows() {
		const statics = uci.sections('network', 'route').concat(uci.sections('network', 'route6'));
		const seen = new Set();
		const rows = this.live.map((r) => {
			const ifc = this.ifOf(r.dev);
			const table = data.isMainTable(r.table) ? _('Main') : String(r.table);
			const st = statics.find(s => s.disabled != '1' && target(s) === r.dest &&
				(!s.interface || s.interface === ifc?.interface) && (!s.gateway || s.gateway === r.via) &&
				(s.metric == null || +s.metric === +(r.metric ?? 0)) &&
				(data.isMainTable(s.table) ? data.isMainTable(r.table) : String(s.table) === String(r.table)));

			if (st) seen.add(st['.name']);

			/* a route in a table of its own: policy based */
			const pbr = !data.isMainTable(r.table);

			return { dest: r.dest, via: r.via || '', iface: ifc ? data.netLabel(ifc.interface) : r.dev, metric: r.metric ?? 0, table, pbr, s: st, installed: true,
				type: st ? 'static' : VPN.test(ifc?.proto || '') ? 'vpn' : pbr ? 'pbr' : r.via ? 'gateway' : 'connected',
				desc: st?.name || '' };
		});

		statics.filter((s) => !seen.has(s['.name'])).forEach((s) => rows.push({ dest: target(s), via: s.gateway || '', iface: data.netLabel(s.interface || ''),
			metric: s.metric ?? '', table: data.isMainTable(s.table) ? _('Main') : String(s.table), pbr: !data.isMainTable(s.table),
			s, installed: false, type: 'static', desc: s.disabled == '1' ? _('Disabled') : _('Not installed') }));

		return rows;
	},

	list() {
		const all = this.rows();
		const vals = { fam: (r) => v6(r.dest) ? 'IPv6' : 'IPv4', iface: (r) => r.iface, state: (r) => r.installed ? _('Installed') : _('Not Installed') };
		const matches = (r, t) => t === 'all' || (t === 'pbr' ? r.pbr : r.type === t);
		const typed = all.filter(r => matches(r, this.type));
		const pass = (r, skip) => Object.keys(vals).every((k) => k == skip || !this.sel[k].size || this.sel[k].has(vals[k](r)));
		const rows = typed.filter((r) => pass(r));
		const redraw = () => { this.pg.page = 0; this.list(); };
		const n = (t) => all.filter(r => matches(r, t)).length;
		const facet = (k, title) => {
			const cnt = new Map();

			typed.filter((r) => pass(r, k)).forEach((r) => cnt.set(vals[k](r), (cnt.get(vals[k](r)) || 0) + 1));
			this.sel[k].forEach((v) => cnt.has(v) || cnt.set(v, 0));

			return cnt.size > 1 || this.sel[k].size ? cui.group(`rt-${k}`, title, [ ...cnt.keys() ].sort().map((v) => cui.check(v, cnt.get(v), this.sel[k].has(v), (c) => {
				c ? this.sel[k].add(v) : this.sel[k].delete(v);
				redraw();
			}))) : '';
		};
		const [ shown, foot ] = fw.pager(rows.sort((a, b) => v6(a.dest) - v6(b.dest) || a.dest.localeCompare(b.dest, undefined, { numeric: true })), this.pg, () => this.list(), 25);

		dom.content(this.root, [
			E('div', { 'class': 'u-pt-side' }, [
				this.writable ? E('button', { 'type': 'button', 'class': 'btn u-pt-new', 'click': () => this.edit(null) }, [ _('Create New Route') ]) : '',
				E('div', { 'class': 'u-pt-types', 'role': 'radiogroup', 'aria-label': _('Route Type') }, TYPES.filter(([k]) => k === 'all' || k === this.type || n(k)).map(([ k, t ]) => E('label', { class: 'u-check' }, [
					E('input', { type: 'radio', name: 'u-rtype', checked: this.type === k ? '' : null,
						'change': () => { this.type = k; redraw(); } }), E('span', {}, [ `${t} (${n(k)})` ]) ]))),
				facet('fam', _('IP Version')),
				facet('iface', _('Interface')),
				facet('state', _('Route State')),
				E('button', { 'type': 'button', 'class': 'u-link u-pt-clear', 'disabled': this.type !== 'all' || Object.values(this.sel).some((s) => s.size) ? null : '',
					'click': () => { this.type = 'all'; Object.values(this.sel).forEach((s) => s.clear()); redraw(); } }, [ _('Clear Filters') ])
			]),
			E('div', { 'class': 'u-pt-main' }, [
				this.writable ? '' : (typeof set.readOnlyNote == 'function' ? set.readOnlyNote() : ''),
				set.table([
					[ _('Destination'), (r) => E('span', { 'class': r.installed ? null : 'u-muted' }, [ r.s && this.writable ? E('button', { type: 'button', class: 'u-link', click: () => this.edit(r.s) }, [r.dest]) : r.dest ]) ],
					[ _('Gateway'), (r) => r.via || '-' ],
					[ _('Interface'), (r) => r.iface || '-' ],
					[ _('Table'), r => r.table ],
					[ _('Type'), (r) => TNAME[r.type] ],
					[ _('Metric'), (r) => r.metric === '' ? '-' : String(r.metric) ],
					[ _('Description'), (r) => r.desc || '-' ]
				], shown, null, _('No matching routes.')),
				foot,
				set.links([ [ _('Policy routing'), L.url('admin/settings/policy/table') + '#rules' ], [ _('Internet connections'), L.url('admin/settings/internet') ] ])
			])
		]);
	},

	/* a static route (network route / route6) in the drawer */
	edit(s) {
		if (!this.writable) return;
		const f = new set.Form();
		const ifs = uci.sections('network', 'interface').map((i) => i['.name']).filter((n) => n != 'loopback');
		const old = s ? target(s) : null;
		const vDest = (v) => {
			const m = /^([^/\s]+)\/(\d{1,3})$/.exec(v || '');

			if (!m || !(data.IP4.test(m[1]) ? +m[2] <= 32 : data.isIp6(m[1]) && +m[2] <= 128)) return _('Enter a destination with prefix length, e.g. 10.0.0.0/8.');
			if (s && v6(m[1]) != (s['.type'] == 'route6')) return _('An existing route keeps its IP version.');

			return null;
		};

		f.input('dest', _('Destination'), old || '', { placeholder: '10.20.0.0/16', validate: vDest });
		f.input('via', _('Gateway'), s?.gateway || '', { placeholder: _('none (on-link)'),
			validate: (v, a) => !v || (v6(a.dest) ? data.isIp6(v) : data.IP4.test(v)) ? null : _('A gateway address of the same IP version.') });
		f.select('iface', _('Interface'), s?.interface || 'wan', ifs.map((n) => [ n, data.netLabel(n) ]));
		f.input('table', _('Routing table'), s?.table || '', { placeholder: _('Main'),
			validate: v => !v || v === s?.table || /^\d+$/.test(v) && +v > 0 && +v < 4294967296 ? null : _('Enter a table number or leave blank for the main table.') });
		f.input('metric', _('Metric'), s?.metric || '', { placeholder: '0', validate: (v) => !v || /^\d{1,9}$/.test(v) ? null : _('A number.') });
		f.check('enabled', _('Enabled'), s ? s.disabled != '1' : true);

		cui.drawer(s ? old : _('Create New Route'), (close) => set.editor({
			title: s ? old : _('Create New Route'), creating: !s, applyLabel: !s ? _('Add') : null, form: f,
			section: s ? [ 'network', s['.name'] ] : null,
			back: () => { close(); this.list(); },
			saved: () => { close(); this.list(); },
			save: (v) => {
				const sid = s ? s['.name'] : uci.add('network', v6(v.dest) ? 'route6' : 'route');
				const put = (k, x) => set.put('network', sid, k, x);

				if (v.dest != old) {
					put('target', v.dest);
					put('netmask', null);
				}

				put('gateway', v.via);
				put('interface', v.iface);
				if (v.table !== (s?.table || '')) put('table', v.table || null);
				put('metric', v.metric);
				put('disabled', v.enabled ? (s?.disabled == '1' ? null : s?.disabled ?? null) : '1');
			},
			remove: s ? () => uci.remove('network', s['.name']) : null,
			removeLabel: _('Remove Route')
		}));
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
