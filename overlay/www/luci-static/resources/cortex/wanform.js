'use strict';
'require baseclass';
'require dom';
'require fs';
'require uci';
'require ui';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.wan as wan';
'require rpc';
// Modified by EasyWRT on 2026-12-28; adapted from luci-cortex by dtechterminal (commit 380e4cf3).

/*
 * Settings › Internet: the WAN connection editor. build(s) lays out the
 * Ethernet, IP, PPPoE and optional Smart Queues and Dynamic DNS form.
 * Dynamic DNS support adapted from luci-cortex (commit 380e4cf3d90f5f99cc245714e3a757414c0d3e60).
 * Licensed to the public under the Apache License 2.0.
 */

const CF = 'cloudflare.com-v4';
const callMtu = rpc.declare({ object: 'cortex.wan', method: 'mtu_probe', params: [ 'iface' ] });
const callDdnsStatus = rpc.declare({ object: 'luci.ddns', method: 'get_services_status', expect: { '': {} } });
const HEX = /^[0-9a-f]{2}([:-]?[0-9a-f]{2})*$/i;
const INT = /^\d+$/;
const OPT4 = /^(\d{1,3}|0x[0-9a-f]{1,2}|[a-z][a-z0-9]*):\S+$/i;
const OPT6 = /^(\d{1,5}|0x[0-9a-f]{1,4}|[a-z][a-z0-9]*):\S+$/i;
const CODES4 = [ [ '43', 'Vendor-Specific' ], [ '77', 'User Class' ], [ '124', 'V-I Vendor Class' ], [ '125', 'V-I Vendor-Specific' ] ];
const CODES6 = [ [ '15', 'User Class' ], [ '16', 'Vendor Class' ], [ '17', 'Vendor-Specific' ], [ '39', 'Client FQDN' ] ];
const DNS_LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const DNS_HOST = new RegExp(`^${DNS_LABEL}(?:\\.${DNS_LABEL})+$`);
const DDNS_FQDN = new RegExp(`^(?:\\*\\.)?${DNS_LABEL}(?:\\.${DNS_LABEL})+$`);
const DDNS_SHORT = new RegExp(`^(?:${DNS_LABEL}|${DNS_LABEL}@${DNS_LABEL}(?:\\.${DNS_LABEL})+)$`);
const words = data.splitList;

function getLoader() {
	if (typeof L != 'undefined' && L && typeof L.require == 'function') return L;
	if (typeof window != 'undefined' && window.L && typeof window.L.require == 'function') return window.L;
	return null;
}

function resolveDefault(p, fallback) {
	const loader = getLoader();
	if (loader && typeof loader.resolveDefault == 'function')
		return loader.resolveDefault(p, fallback);
	return Promise.resolve(p).catch(() => fallback);
}

/* RFC 1918 + CGNAT (100.64.0.0/10) check for WAN IPv4 addresses */
function isPrivateWan4(ip) {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
	if (!m) return false;
	const a = +m[1], b = +m[2], c = +m[3], d = +m[4];
	if (a > 255 || b > 255 || c > 255 || d > 255) return false;
	return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function jsonNames(entries) {
	return (Array.isArray(entries) ? entries : [])
		.map((e) => typeof e == 'string' ? e : e?.name)
		.filter((x) => typeof x == 'string' && /\.json$/.test(x))
		.map((x) => x.slice(0, -5));
}

function parseProviderList(text) {
	const raw = String(text || '').trim();
	if (!raw) return [];
	if (raw[0] == '{') {
		try {
			const obj = JSON.parse(raw);
			return obj && typeof obj == 'object' ? Object.keys(obj).filter(Boolean) : [];
		} catch (e) { return []; }
	}
	return raw.split(/\r?\n/).map((line) => {
		const s = line.trim();
		if (!s || s[0] == '#') return '';
		const m = /^"([^"]+)"/.exec(s) || /^(\S+)/.exec(s);
		return m ? m[1] : '';
	}).filter(Boolean);
}

function ddnsNamesOf(n) {
	if (!n) return [];
	const comp = wan.companion(n);
	return comp && !comp.ours ? [ n, `${n}_6` ] : [ n, `${n}6`, `${n}_6` ];
}

function ddnsBelongsTo(d, n) {
	const names = ddnsNamesOf(n);
	const src = d.ip_source || 'network';
	const target = src == 'network' ? (d.ip_network || d.interface) : (d.interface || d.ip_network);
	return !!target && names.indexOf(target) >= 0;
}

/* optional Smart Queue helper: absent package files leave the WAN editor core-only */
function loadSqm() {
	const L = getLoader();
	if (!L) return Promise.resolve(null);
	let pending;
	try { pending = L.require('cortex.sqm'); } catch (e) { return Promise.resolve(null); }
	return Promise.resolve(pending).catch(() => null).then((mod) => mod &&
		typeof mod.load == 'function' && typeof mod.extras == 'function' && typeof mod.fields == 'function' &&
		typeof mod.save == 'function' && typeof mod.remove == 'function' && typeof mod.widget == 'function' ? mod : null);
}

const ip6net = (v) => { const m = /^(.+)\/(\d{1,3})$/.exec(v); return !!m && set.isIp6(m[1]) && +m[2] <= 128; };
const ip4net = (v) => { const m = /^([\d.]+)(?:\/(\d{1,2}))?$/.exec(v); return !!m && set.IP4.test(m[1]) && (m[2] == null || +m[2] <= 32); };
const rng = (lo, hi) => (v) => !v || INT.test(v) && +v >= lo && +v <= hi ? null : _('Enter a number from %d to %d.').format(lo, hi);
const vIp4s = (req) => (v) => (words(v).length || !req) && words(v).every((a) => set.IP4.test(a)) ? null : _('Enter a valid IPv4 address.');
const vIp6s = (req) => (v) => (words(v).length || !req) && words(v).every(set.isIp6) ? null : _('Enter a valid IPv6 address.');

return baseclass.extend({
	have: { sqm: false, ddns: false },
	sqm: null,
	providers: [],
	ifs: [],
	ddnsStatus: null,

	loadDdns() {
		const fsMod = typeof fs != 'undefined' ? fs : null;

		this.have.ddns = false;
		this.providers = [];
		this.ifs = [];
		this.ddnsStatus = null;

		if (!uci || typeof uci.load != 'function')
			return Promise.resolve(false);

		const loadP = data && typeof data.loadOpt == 'function'
			? Promise.resolve().then(() => data.loadOpt([ 'ddns' ])).then((have) => Array.isArray(have) && have.indexOf('ddns') >= 0, () => false)
			: resolveDefault(Promise.resolve().then(() => uci.load('ddns')).then((res) => res !== undefined ? !!res : null), false);

		return loadP.then((loaded) => {
			if (loaded === false)
				return false;

			const listDir = (dir) => fsMod && typeof fsMod.list == 'function'
				? resolveDefault(fsMod.list(dir), [])
				: Promise.resolve([]);
			const readList = () => fsMod && typeof fsMod.read == 'function'
				? resolveDefault(fsMod.read('/usr/share/ddns/list'), '')
				: Promise.resolve('');
			const loadIfs = typeof data.ifaces == 'function'
				? resolveDefault(data.ifaces(), [])
				: Promise.resolve([]);
			const loadStatus = resolveDefault(callDdnsStatus(), null);

			return Promise.all([
				listDir('/usr/share/ddns/default'),
				listDir('/usr/share/ddns/custom'),
				loadIfs,
				loadStatus
			]).then(([ defList, custList, ifs, status ]) => {
				const discovered = Array.from(new Set(jsonNames(defList).concat(jsonNames(custList)))).sort();
				const finish = (list) => {
					this.providers = list;
					if (!this.providers.length)
						return false;
					this.ifs = Array.isArray(ifs) ? ifs : [];
					this.ddnsStatus = status && typeof status == 'object' ? status : null;
					this.have.ddns = true;
					return true;
				};

				if (discovered.length)
					return finish(discovered);

				return readList().then((text) => finish(Array.from(new Set(parseProviderList(text))).sort()));
			});
		});
	},

	load() {
		const sqmP = loadSqm().then((mod) => {
			this.sqm = mod;
			this.have.sqm = false;
			if (!mod) return false;
			return Promise.resolve().then(() => mod.load()).then((have) => !!have, () => false).then((have) => {
				this.have.sqm = have;
				if (!have) this.sqm = null;
				return have;
			});
		});

		return Promise.all([ sqmP, this.loadDdns() ]).then(([ sqmHave ]) => sqmHave);
	},

	portLabel: (p) => data.portLabel(p),

	/* Private/CGNAT IPv4 address currently assigned to WAN interface n, or null */
	privateWan4(n, live) {
		if (!n) return null;
		const iface = live?.[n] || (this.ifs || []).find((i) => i.interface == n);
		if (!iface || iface.up === false) return null;
		const a4 = (iface['ipv4-address'] || []).map((a) => a?.address).filter(Boolean);
		if (!a4.length || a4.some((a) => !isPrivateWan4(a))) return null;
		return a4.find(isPrivateWan4) || null;
	},

	/*
	 * Dynamic DNS services bound to connection n (or its IPv6 companion).
	 * Supports discovered ddns-scripts providers, Cloudflare API token UX
	 * when cloudflare.com-v4 is present, optional live status from
	 * luci.ddns.get_services_status, and CGNAT/private WAN warnings.
	 */
	ddns(f, n, show, ctx) {
		const keys = [ 'service', 'host', 'lookup', 'zone', 'token', 'user', 'pass', 'enabled', 'ipv' ];
		const privIp = this.privateWan4(n, ctx?.live);
		const uiMod = typeof ui != 'undefined' ? ui : null;
		const items = (n ? (uci.sections('ddns', 'service') || []).filter((d) => ddnsBelongsTo(d, n)) : []).map((d) => {
			const cf = d.service_name == CF;
			const domStr = String(d.domain || '');
			const at = domStr.indexOf('@');
			const zone = cf ? (at >= 0 ? domStr.slice(at + 1) : domStr) : '';
			const host = cf ? (d.lookup_host || (at > 0 ? `${domStr.slice(0, at)}.${zone}` : zone)) : (d.domain || d.lookup_host || '');
			const lookup = !cf && d.lookup_host && d.lookup_host != host ? d.lookup_host : '';
			const it = {
				sid: d['.name'],
				iface: d.interface || n,
				service: d.service_name || '',
				host,
				lookup,
				zone,
				token: cf ? (d.password || '') : '',
				user: cf ? '' : (d.username || ''),
				pass: cf ? '' : (d.password || ''),
				enabled: d.enabled == '1',
				url: d.update_url || '',
				script: d.update_script || '',
				ipv: d.use_ipv6 == '1' ? '6' : '4',
				ipSource: d.ip_source || 'network'
			};

			it.was = Object.assign({}, it);
			return it;
		});
		const wrap = E('div', { 'class': 'u-wddns' });
		const done = () => { uiMod?.hideModal(); draw(); f.changed(); };
		const label = (s) => s == CF ? 'Cloudflare' : s;
		const cgnatMsg = () => _('WAN IP %s is a private or CGNAT address; ddns-scripts skips private IPv4 addresses by default, so interface-based DDNS will not update until this connection has a public IPv4 address.').format(privIp);
		const statusOf = (sid) => sid && this.ddnsStatus && typeof this.ddnsStatus == 'object' &&
			Object.prototype.hasOwnProperty.call(this.ddnsStatus, sid) &&
			this.ddnsStatus[sid] && typeof this.ddnsStatus[sid] == 'object' ? this.ddnsStatus[sid] : null;
		const statusCell = (i) => {
			if (!i.enabled) return E('span', { 'class': 'u-muted' }, [ _('Off') ]);
			if (!i.sid) return E('span', { 'class': 'u-muted' }, [ _('Unsaved') ]);
			const st = statusOf(i.sid);
			if (!st) return '-';
			const running = +st.pid > 0;
			const txt = running ? (st.ip || _('Running')) : (st.ip ? `${_('Stopped')} · ${st.ip}` : _('Stopped'));
			const el = typeof set.status == 'function' ? set.status(running, txt) : E('span', {}, [ txt ]);
			const lu = st.last_update;
			if (typeof lu == 'number' && lu > 0)
				el.dataset.tip = _('Last update: %s').format(typeof data.ago == 'function' ? data.ago(lu) : new Date(lu * 1000).toLocaleString());
			else if (typeof lu == 'string' && lu && lu != '0')
				el.dataset.tip = _('Last update: %s').format(lu);
			return el;
		};
		const draw = () => {
			const shown = items.filter((i) => !i.del);
			const hasStatus = shown.some((i) => !!statusOf(i.sid));
			const showCgnat = !!privIp && shown.some((i) => i.ipv != '6' && i.ipSource == 'network');
			const cols = [
				[ _('Service'), (i) => i.service ? label(i.service) : (i.sid || i.url || i.script ? _('Custom') : '-') ],
				[ _('Hostname'), (i) => E('span', { 'class': 'u-wddns-host' }, [ i.host || '-' ]) ],
				[ _('Address'), (i) => `${i.ipv == '6' ? 'IPv6' : 'IPv4'}${!hasStatus && !i.enabled ? ` · ${_('Off')}` : ''}` ]
			];
			if (hasStatus) cols.push([ _('Status'), statusCell ]);

			dom.content(wrap, [
				shown.length && typeof set.table == 'function'
					? set.table(cols, shown, (i) => edit(i))
					: E('div', { 'class': 'u-muted' }, [ _('No Dynamic DNS service uses this connection.') ]),
				showCgnat ? E('div', { 'class': 'u-sinfo warn u-wddns-cgnat' }, [ data.icon('triangle-alert'), E('span', {}, [ cgnatMsg() ]) ]) : '',
				typeof set.links == 'function' ? set.links([ [ _('Create New'), () => edit(null) ] ]) : ''
			]);
		};
		const edit = (it) => {
			const m = new set.Form();
			const hasCf = this.providers.indexOf(CF) >= 0;
			const provs = (hasCf ? [ CF ].concat(this.providers.filter((p) => p != CF)) : this.providers.slice());
			if (it?.service && provs.indexOf(it.service) < 0)
				provs.push(it.service);
			const provSet = new Set(provs);
			const isCustom = !!(it && !(it.was ? it.was.service : it.service));
			const sameProv = (all) => !!(it?.was && all.service === it.was.service);
			const kept = (key, v, all) => sameProv(all) && v === it.was[key];
			const choices = provs.map((p) => [ p, label(p) ]);
			if (!it && !choices.length) choices.push([ '', _('No providers installed') ]);
			else if (isCustom) choices.unshift([ '', _('Custom') ]);
			const cf = (v) => v.service == CF;
			const ipvs = [ [ '4', 'IPv4' ], [ '6', 'IPv6' ], ...(!it ? [ [ 'both', _('IPv4 + IPv6') ] ] : []) ];

			const provider = m.select('service', _('Service'), it ? it.service : (provs[0] || ''), choices, {
				validate: (v) => (v && provSet.has(v)) || (!v && isCustom) ? null : _('Select a valid provider.')
			});
			m.input('host', _('Hostname'), it?.host || '', {
				placeholder: 'home.example.com',
				validate: (v, all) => {
					if (kept('host', v, all) && (cf(all) || !it.was.lookup || !!all.lookup)) return null;
					if (!v) return _('Enter a host name, such as home.example.com.');
					if (cf(all)) return DNS_HOST.test(v) ? null : _('Enter a host name, such as home.example.com.');
					if (all.lookup && DDNS_SHORT.test(v)) return null;
					return DDNS_FQDN.test(v) ? null : _('Enter a host name, such as home.example.com.');
				}
			});
			m.input('zone', _('Zone Name'), it?.zone || '', {
				show: cf,
				placeholder: 'example.com',
				validate: (v, all) => !cf(all) || (kept('zone', v, all) && kept('host', all.host, all)) || (DNS_HOST.test(v) && (all.host.toLowerCase() == v.toLowerCase() || all.host.toLowerCase().endsWith(`.${v.toLowerCase()}`))) ? null : _('Enter the zone the hostname belongs to, such as example.com.')
			});
			m.input('lookup', _('Lookup Hostname'), it?.lookup || '', {
				show: (v) => !cf(v),
				placeholder: _('Same as Hostname'),
				validate: (v, all) => cf(all) || !v || kept('lookup', v, all) || DNS_HOST.test(v) ? null : _('Enter a valid lookup hostname, such as home.example.com.')
			});
			const token = m.input('token', _('API Token'), it?.token || '', {
				show: cf,
				password: true,
				trim: true,
				help: _('Cloudflare Zone › DNS › Edit token. Stored in /etc/config/ddns (standard OpenWrt UCI config).'),
				validate: (v, all) => !cf(all) || v || kept('token', v, all) ? null : _('Enter the API token.')
			});
			const user = m.input('user', _('Username'), it?.user || '', { show: (v) => !cf(v) });
			const pass = m.input('pass', _('Password / Token'), it?.pass || '', {
				show: (v) => !cf(v),
				password: true,
				trim: false,
				help: _('Stored in /etc/config/ddns (standard OpenWrt UCI config).'),
				validate: (v, all) => cf(all) || v || kept('pass', v, all) ? null : _('Enter the password or token.')
			});
			provider.ctl.addEventListener('change', () => {
				for (const field of [ user, pass, token ]) field.set('');
			});
			m.radios('ipv', _('Address'), it?.ipv || '4', ipvs, {
				help: _('Which record it keeps up to date: A (IPv4) or AAAA (IPv6).')
			});
			m.text('', E('div', { 'class': 'u-sinfo warn u-wddns-cgnat' }, [ data.icon('triangle-alert'), E('span', {}, [ cgnatMsg() ]) ]), {
				show: (v) => !!privIp && v.ipv != '6' && (!it || it.ipSource == 'network')
			});
			m.check('enabled', _('Status'), it ? it.enabled : true, _('Enabled'));
			m.refresh();

			const ok = () => {
				if (!m.validate()) return;
				const v = m.values();
				if (it) Object.assign(it, v);
				else if (v.ipv == 'both') {
					items.push(Object.assign({ sid: null, iface: n, ipSource: 'network' }, v, { ipv: '4' }));
					items.push(Object.assign({ sid: null, iface: n, ipSource: 'network' }, v, { ipv: '6' }));
				}
				else items.push(Object.assign({ sid: null, iface: n, ipSource: 'network' }, v));
				done();
			};

			uiMod?.showModal(it ? _('Dynamic DNS') : _('Create Dynamic DNS'), [ E('div', { 'class': 'u-wmodal' }, [ m.node ]), E('div', { 'class': 'right' }, [
				it ? E('button', { 'type': 'button', 'class': 'btn cbi-button-negative', 'click': () => {
					if (it.sid) it.del = true; else items.splice(items.indexOf(it), 1);
					done();
				} }, [ _('Remove') ]) : '', ' ',
				E('button', { 'type': 'button', 'class': 'btn', 'click': () => uiMod?.hideModal() }, [ _('Cancel') ]), ' ',
				E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': ok }, [ it ? _('Done') : _('Create') ])
			]) ]);
		};

		draw();

		return f.add({
			key: 'ddns',
			ctl: wrap,
			show,
			get: () => items
				.filter((i) => !i.sid || i.del || keys.some((k) => i[k] !== i.was[k]))
				.map((i) => Object.assign({ sid: i.sid, del: !!i.del, ipSource: i.ipSource, was: i.was || null },
					Object.fromEntries(keys.map((k) => [ k, i[k] ]))))
		}, _('Dynamic DNS'));
	},

	saveDdns(name, list) {
		if (!this.have.ddns || !Array.isArray(list) || !list.length)
			return;

		const used = new Set((uci.sections('ddns', 'service') || []).map((x) => x['.name']));
		const clean = String(name || 'wan').replace(/[^A-Za-z0-9_]/g, '_') || 'wan';
		const iface = uci.get('network', name);
		const inline6 = iface?.proto == 'static' && (Array.isArray(iface.ip6addr) ? iface.ip6addr.length > 0 : !!iface.ip6addr);
		const six = wan.companion(name)?.ours ? `${name}6` : (inline6 ? name : `${name}_6`);

		list.forEach((d) => {
			let sid = d.sid;
			const was = d.was || {};
			const cf = d.service == CF;
			const net = d.ipv == '6' ? six : name;

			if (d.del) {
				if (sid) uci.remove('ddns', sid);
				return;
			}

			const fresh = !sid;
			if (fresh) {
				const base = `${clean}_ddns${d.ipv == '6' ? '6' : ''}`;
				sid = base;
				for (let i = 2; uci.get('ddns', sid) || used.has(sid); i++)
					sid = `${base}${i}`;
				used.add(sid);
				uci.add('ddns', 'service', sid);
				set.put('ddns', sid, 'ip_source', 'network');
				set.put('ddns', sid, 'interface', net);
				set.put('ddns', sid, 'ip_network', net);
				set.put('ddns', sid, 'use_ipv6', d.ipv == '6' ? '1' : null);
			}
			else if (d.ipv !== was.ipv) {
				set.put('ddns', sid, 'interface', net);
				if (d.ipSource == 'network' || uci.get('ddns', sid, 'ip_network') != null)
					set.put('ddns', sid, 'ip_network', net);
				set.put('ddns', sid, 'use_ipv6', d.ipv == '6' ? '1' : null);
			}

			if (fresh || d.service !== was.service) {
				set.put('ddns', sid, 'service_name', d.service || null);
				if (!fresh && d.service && !was.service) {
					set.put('ddns', sid, 'update_url', null);
					set.put('ddns', sid, 'update_script', null);
				}
			}

			if (cf) {
				if (fresh || d.host !== was.host || d.zone !== was.zone || was.service !== CF) {
					const pre = d.host.toLowerCase() == d.zone.toLowerCase() ? '' : d.host.slice(0, -(d.zone.length + 1));
					set.put('ddns', sid, 'domain', `${pre}@${d.zone}`);
					set.put('ddns', sid, 'lookup_host', d.host);
				}
				if (fresh || d.token !== was.token || was.service !== CF) {
					set.put('ddns', sid, 'username', 'Bearer');
					set.put('ddns', sid, 'password', d.token);
				}
			}
			else {
				if (fresh || d.host !== was.host || was.service === CF)
					set.put('ddns', sid, 'domain', d.host);
				if (fresh || d.lookup !== was.lookup || d.host !== was.host || was.service === CF)
					set.put('ddns', sid, 'lookup_host', d.lookup || d.host.replace(/^\*\./, ''));
				if (fresh || d.user !== was.user || was.service === CF)
					set.put('ddns', sid, 'username', d.user || null);
				if (fresh || d.pass !== was.pass || was.service === CF)
					set.put('ddns', sid, 'password', d.pass);
			}

			if (fresh || d.enabled !== was.enabled)
				set.put('ddns', sid, 'enabled', d.enabled ? '1' : '0');
		});
	},

	/*
	 * A list of strings: rows with a remove button and an add line.
	 * o: { code: [[code, name]] (a code box), placeholder, addLabel, item(v) -> message }
	 */
	list(f, key, label, items, o) {
		const cur = items.slice();
		const id = `u-wl-${key}-${Math.random().toString(36).slice(2, 7)}`;
		const rows = E('div', { 'class': 'u-wlist-items' });
		const code = o.code ? E('input', { 'type': 'text', 'class': 'cbi-input-text u-wlist-code', 'placeholder': _('Code'),
			'aria-label': _('Option code'), 'list': id, 'autocomplete': 'off' }) : null;
		const val = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'placeholder': o.placeholder || '',
			'aria-label': o.code ? _('Option value') : label, 'autocomplete': 'off' });
		const pending = () => !!(val.value.trim() || code?.value.trim());
		const add = () => {
			let x = val.value.trim();

			if (code) x = `${code.value.trim()}:${x}`;
			if (o.norm) x = o.norm(x);

			const msg = o.item(x);

			dom.content(fld.err, msg || '');
			fld.row.classList.toggle('u-invalid', !!msg);
			if (msg) return;
			if (cur.indexOf(x) < 0) cur.push(x);
			val.value = '';
			if (code) code.value = '';
			draw();
			f.changed();
		};
		const enter = (ev) => { if (ev.key == 'Enter') { ev.preventDefault(); add(); } };
		const draw = () => dom.content(rows, cur.map((x, i) => E('div', { 'class': 'u-wlist-item' }, [
			E('span', { 'class': 'u-mono' }, [ x ]),
			E('button', { 'type': 'button', 'class': 'u-link', 'aria-label': _('Remove %s').format(x), 'click': () => {
				cur.splice(i, 1);
				draw();
				f.changed();
			} }, [ data.icon('x') ])
		])));

		val.addEventListener('keydown', enter);
		code?.addEventListener('keydown', enter);
		draw();

		const fld = f.add(Object.assign({}, o, {
			key, get: () => cur.slice(),
			ctl: E('div', {}, [ rows, E('div', { 'class': 'u-wlist-add' }, [
				code || '', code ? E('datalist', { 'id': id }, o.code.map(([ c, t ]) => E('option', { 'value': c, 'label': t }))) : '', val,
				E('button', { 'type': 'button', 'class': 'btn', 'click': add }, [ o.addLabel || _('Add') ]) ]) ]),
			validate: (v) => pending() ? _('Select Add, or clear the new entry.') : v.map(o.item).filter(Boolean)[0] || null
		}), label);

		return fld;
	},

	/*
	 * The editor form of connection s (null: a new one).
	 * ctx: { ports, br, up(p), guarded(p) }
	 */
	build(s, ctx) {
		const n = s?.['.name'] || null;
		const r = wan.read(s);
		const x = this.have.sqm && this.sqm ? this.sqm.extras(s, n) : { q: null, sqm: false, sqmdown: '', sqmup: '' };
		const comp = n ? wan.companion(n) : null;
		const ppp = (v) => v.proto == 'pppoe';
		const dhcp = (v) => v.proto == 'dhcp';
		const stat = (v) => v.proto == 'static';
		const man = (v) => v.advmode == 'manual';
		const pman = (v) => man(v) && ppp(v);
		const dman = (v) => man(v) && dhcp(v);
		const v6 = (...m) => (v) => m.indexOf(v.v6mode) >= 0;
		const needs6 = (v) => v.v6mode != 'off' && (!ppp(v) || v.v6mode == 'static');
		const custom = [ r.macaddr, r.mtu1500 ? '' : r.mtu, r.service, r.ac, r.hostuniq, r.demand, r.padiattempts, r.paditimeout, r.pppdopts, r.hostname, r.vendorid, r.clientid ].some(Boolean) ||
			r.proto == 'pppoe' && (r.lcpfail != '5' || r.lcpint != '1' || !r.lcpadaptive) || x.sqm ||
			this.have.ddns && !!n && (uci.sections('ddns', 'service') || []).some((d) => ddnsBelongsTo(d, n));
		let last = r.mtu1500;
		const f = new set.Form(() => {
			const box = c1500.ctl.querySelector('input');
			const v = f.values();

			if (box.checked !== last) mtu.set(box.checked ? wan.PPPOE_MTU : (v.mtu == wan.PPPOE_MTU ? '' : v.mtu));
			else if (ppp(v)) box.checked = v.mtu == wan.PPPOE_MTU;
			last = box.checked;
			/* opening Manual only shows the fields; Auto resets them (save()) */
			if (v.advmode == 'manual') adv.init = JSON.stringify('manual');
		});

		if (!n) {
			const taken = new Set(uci.sections('network', 'interface').map((i) => i['.name']));

			f.input('name', _('Name'), wan.freeName(), { validate: (v, all) => set.vName(v) || (taken.has(v) ? _('This name is already used.') :
				needs6(all) && taken.has(`${v}6`) ? _('Choose a different name. Its IPv6 companion name is already used.') : null) });
		}

		const eth = Array.from(ctx.ports);

		f.select('port', _('Port'), r.port, [ [ '', _('Select a port') ], ...eth.map((p) => [ p, ctx.up(p) ? _('%s (link active)').format(data.portLabel(p)) : data.portLabel(p) ]),
		], {
			validate: (v, all) => !v ? _('Select the port connected to your modem or ONT.') :
				all.override ? null : ctx.guarded(v),
			help: ctx.br ? _('Connect your modem or ONT here. This port will stop serving local devices.') : null });
		f.check('override', _('Access warning'), false, _('I have another way to reach the router. Use this port anyway.'), { show: (v) => !!ctx.guarded(v.port) });
		f.check('tagged', _('VLAN ID'), r.tagged, _('My provider supplied a VLAN ID'));
		f.input('vlan', '', r.vlan, { show: (v) => v.tagged, placeholder: `${set.VLAN_MIN}-${set.VLAN_MAX}`,
			validate: (v) => set.vVlan(v) }).ctl.setAttribute('aria-label', _('VLAN ID'));

		/* a second PPPoE session or DHCP lease on this port/VLAN (wan.shared) */
		const sess = E('span', {});
		f.text('', E('div', { 'class': 'u-sinfo' }, [ data.icon('info'), sess ]), { show: (v) => {
			if (!v.port || (v.tagged && !/^\d+$/.test(v.vlan)) || !wan.shared(n, v)) return false;
			const other = wan.sharers(v.tagged ? `${v.port}.${v.vlan}` : v.port, v.proto, n).map((w) => data.netLabel(w['.name'])).join(', ');
			dom.content(sess, ppp(v) ?
				_('%s already uses this port and VLAN, so this connection is an additional PPPoE session with a MAC address of its own. Your provider decides how many sessions one login may have, and whether each one gets its own speed.').format(other) :
				_('%s already uses this port and VLAN, so this connection asks for an additional address with a MAC address of its own.').format(other));
			return true;
		} });

		if (n && wan.wans().length > 1)
			f.input('metric', _('Route priority'), s.metric ?? '', { placeholder: '0', validate: rng(0, 4294967295),
				help: _('Lower numbers take priority for matching routes in the same table. Leave blank for the default.') });

		const adv = f.radios('advmode', _('Advanced'), custom ? 'manual' : 'auto', [ [ 'auto', _('Auto') ], [ 'manual', _('Manual') ] ],
			{ help: this.have.ddns
				? _('Auto uses the defaults: switching back to Auto clears the settings below, except Dynamic DNS.')
				: _('Auto uses the defaults: switching back to Auto clears the settings below.') });

		f.check('macclone', _('MAC Address Clone'), !!r.macaddr, _('Use a different MAC address on this port'), { show: man });
		f.input('macaddr', '', r.macaddr, { show: (v) => man(v) && v.macclone, placeholder: 'aa:bb:cc:dd:ee:ff',
			help: _('Often the address of the router your provider registered.'),
			validate: (v) => data.MAC.test(v) && !(parseInt(v, 16) & 1) && !/^(00:){5}00$/.test(v) ? null : _('Enter a unicast MAC address, such as 02:11:22:33:44:55.') })
			.ctl.setAttribute('aria-label', _('MAC Address'));

		if (this.have.sqm && this.sqm)
			this.sqm.fields(f, x, ctx.speed, { s, n, connection: r });
		else if (ctx?.sqmMissing)
			f.text(_('Smart Queues'), E('span', {}, [ data.icon('triangle-alert'), ' ',
				_('Needs sqm-scripts to work.'), ' ',
				E('a', { 'class': 'u-link', href: L.url('admin/settings/addons') }, [ _('Open Add-ons') ]) ]));

		if (this.have.ddns)
			this.ddns(f, n, man, ctx);

		const mtu = f.input('mtu', _('MTU'), r.mtu, { show: (v) => { mtu.ctl.placeholder = ppp(v) ? '1492' : '1500'; return man(v); },
			validate: (v) => set.vMtu(v) });

		/* Auto MTU: the largest packet that crosses the path unfragmented
		   (cortex.wan mtu_probe), measured on the running connection */
		const mres = E('span', { 'class': 'u-muted' });
		const mbtn = E('button', { 'type': 'button', 'class': 'btn', 'click': () => {
			mbtn.disabled = true;
			dom.content(mres, E('span', { 'class': 'spinning' }, [ _('Measuring… up to 20 seconds') ]));
			L.resolveDefault(callMtu(n), null).then((r) => {
				if (!r?.ok) return dom.content(mres, E('span', { 'class': 'u-bad' }, [ r?.error || _('The router did not answer.') ]));
				mtu.set(String(r.mtu));
				f.changed();
				dom.content(mres, _('%d bytes reach %s unfragmented through %s (its MTU is %d). Set; Apply Changes to keep it.').format(r.mtu, r.target, r.device, r.device_mtu));
			}).finally(() => { mbtn.disabled = false; });
		} }, [ _('Detect MTU') ]);
		f.add({ key: 'mtudet', ctl: E('div', { 'class': 'u-mtudet' }, [ mbtn, ' ', mres ]), show: (v) => man(v) && !!n, get: () => undefined,
			help: _('Measures the path from this connection to the Internet. The connection must be up.') }, '');

		f.head(_('PPPoE'), { show: pman });
		f.input('service', _('Service Name'), r.service, { show: pman, help: _('Only if your provider gave you one.') });
		f.input('ac', _('Access Concentrator'), r.ac, { show: pman, help: _('Connect only to this concentrator. Empty: any.') });
		f.input('hostuniq', _('Host-Uniq'), r.hostuniq, { show: pman, help: _('A hex tag some providers require during discovery.'),
			validate: (v) => !v || /^([0-9a-f]{2})+$/i.test(v) ? null : _('Enter an even number of hex digits.') });
		f.input('lcpfail', _('LCP Echo Failures'), r.lcpfail, { show: pman, placeholder: '5', validate: rng(0, 100),
			help: _('The link restarts after this many unanswered echo requests. 0 turns the check off.') });
		f.input('lcpint', _('LCP Echo Interval'), r.lcpint, { show: pman, placeholder: '1', validate: rng(1, 3600), help: _('Seconds between echo requests.') });
		f.check('lcpadaptive', _('Adaptive LCP Echo'), r.lcpadaptive, _('Skip echo requests while traffic flows'), { show: pman });
		f.input('demand', _('Connect on Demand'), r.demand, { show: pman, placeholder: _('Always on'), validate: rng(0, 86400),
			help: _('Idle seconds before hanging up; traffic redials. Empty: stay connected.') });
		f.input('padiattempts', _('Discovery Attempts'), r.padiattempts, { show: pman, placeholder: '3', validate: rng(1, 100) });
		f.input('paditimeout', _('Discovery Timeout'), r.paditimeout, { show: pman, placeholder: '5', validate: rng(1, 600), help: _('Seconds to wait for each answer.') });
		f.input('pppdopts', _('Extra pppd Options'), r.pppdopts, { show: pman, help: _('Passed to pppd as written.') });

		f.head(_('DHCP Client'), { show: dman });
		f.input('hostname', _('Hostname'), r.hostname, { show: dman, placeholder: uci.sections('system', 'system')[0]?.hostname || '',
			help: _('The name sent to your provider. Empty: this router\'s name; * sends none.'),
			validate: (v) => !v || /^(\*|[A-Za-z0-9][A-Za-z0-9.-]{0,62})$/.test(v) ? null : _('Use letters, digits, dots and hyphens.') });
		f.input('vendorid', _('Vendor Class (Option 60)'), r.vendorid, { show: dman });
		f.input('clientid', _('Client ID (Option 61)'), r.clientid, { show: dman, placeholder: '01aabbccddeeff',
			validate: (v) => !v || HEX.test(v) ? null : _('Enter hex digits.') });

		f.head(_('IPv4 Configuration'));
		f.radios('proto', _('Connection'), r.proto, set.EDITABLE_PROTO.map((p) => [ p, set.PROTO_LABEL[p] ]));
		/* a static connection may be IPv6 only (a provider's voice VLAN):
		 * then the IPv4 fields may stay empty */
		const v4opt = (all) => all.v6mode == 'static' && !all.address;
		f.input('address', _('IP Address'), r.address, { show: stat, validate: (v, all) => set.vIp(v, !v4opt(all)) });
		f.input('netmask', _('Subnet Mask'), r.netmask, { show: stat, placeholder: '255.255.255.0',
			validate: (v, all) => v4opt(all) && !v || set.IP4.test(v) && set.mask2bits(v) > 0 && set.bits2mask(set.mask2bits(v)) === v ? null : _('Enter a valid subnet mask, such as 255.255.255.0.') });
		f.input('gateway', _('Gateway'), r.gateway, { show: stat, validate: (v, all) => set.vIp(v, !v4opt(all)) });
		f.input('user', _('Username'), r.user, { show: ppp, validate: (v) => v ? null : _('Enter the username from your provider.') });
		f.input('pass', _('Password'), r.pass, { show: ppp, password: true, trim: false });
		const c1500 = f.check('mtu1500', '', r.mtu1500, _('Use 1500 MTU'), { show: ppp,
			help: _('Only if your provider supports RFC 4638. The port then carries 1508-byte frames.') });
		this.list(f, 'extraips', _('Additional IP Addresses'), r.extraips, { show: (v) => ppp(v) || stat(v), addLabel: _('Add IP'), placeholder: '203.0.113.7/32',
			norm: (v) => v && v.indexOf('/') < 0 ? `${v}/32` : v, item: (v) => ip4net(v) ? null : _('Enter an IPv4 address with prefix length, such as 203.0.113.7/32.') });
		this.list(f, 'sendopts', _('DHCP Client Options'), r.sendopts, { show: dhcp, code: CODES4, placeholder: _('Value'),
			item: (v) => OPT4.test(v) ? null : _('Enter an option code and a value without spaces.') });
		f.check('dns4auto', '', r.dns4auto, _('Auto DNS Server'), { show: (v) => !stat(v) });
		f.input('dns1', _('Primary Server'), r.dns1, { show: (v) => stat(v) || !v.dns4auto, placeholder: '1.1.1.1', validate: vIp4s(true) });
		f.input('dns2', _('Secondary Server'), r.dns2, { show: (v) => stat(v) || !v.dns4auto, placeholder: '8.8.8.8', validate: vIp4s(false) });

		f.head(_('IPv6 Configuration'));
		f.radios('v6mode', _('Connection'), r.v6mode, [ [ 'off', _('Disabled') ], [ 'slaac', 'SLAAC' ], [ 'dhcpv6', 'DHCPv6' ], [ 'static', _('Static') ] ], {
			validate: (v, all) => n && needs6(all) && comp && !comp.ours ? _('Another interface already uses this connection’s IPv6 companion name.') : null });
		this.list(f, 'v6opts', _('DHCPv6 Client Options'), r.v6opts, { show: (v) => v6('dhcpv6')(v) && !ppp(v), code: CODES6, placeholder: _('Value'),
			item: (v) => OPT6.test(v) ? null : _('Enter an option code and a value without spaces.') });
		f.text(_('DHCPv6 Client Options'), E('span', { 'class': 'u-muted' }, [ _('Not available over PPPoE: the PPP session starts its DHCPv6 client itself.') ]),
			{ show: (v) => v6('dhcpv6')(v) && ppp(v) });
		f.check('pdauto', _('Prefix Delegation Size'), r.pdauto, _('Auto'), { show: v6('dhcpv6') });
		f.input('pdsize', '', r.pdsize, { show: (v) => v6('dhcpv6')(v) && !v.pdauto, placeholder: '56', validate: (v) => rng(48, 64)(v) || (v ? null : _('Enter a number from %d to %d.').format(48, 64)) })
			.ctl.setAttribute('aria-label', _('Prefix Delegation Size'));
		f.check('dns6auto', '', r.dns6auto, _('Auto DNS Server'), { show: v6('slaac', 'dhcpv6') });
		f.input('ip6addr', _('IPv6 Address'), r.ip6addr, { show: v6('static'), placeholder: '2001:db8::2/64',
			validate: (v) => words(v).length && words(v).every(ip6net) ? null : _('Enter an IPv6 address with prefix length, such as 2001:db8::2/64.') });
		f.input('ip6gw', _('Gateway'), r.ip6gw, { show: v6('static'), placeholder: '2001:db8::1', validate: (v) => !v || set.isIp6(v) ? null : _('Enter a valid IPv6 address.') });
		f.input('ip6prefix', _('Routed Prefix'), r.ip6prefix, { show: v6('static'), placeholder: '2001:db8:1::/48',
			validate: (v) => words(v).every(ip6net) ? null : _('Enter an IPv6 prefix, such as 2001:db8:1::/48.') });
		const dns6 = (v) => v6('static')(v) || v6('slaac', 'dhcpv6')(v) && !v.dns6auto;
		const d6 = f.input('dns6a', _('Primary Server'), r.dns6a, { validate: (v, all) => vIp6s(!v6('static')(all))(v),
			show: (v) => { d6.row.querySelector('.u-fhelp').hidden = !ppp(v); return dns6(v); }, placeholder: '2606:4700:4700::1111',
			help: _('Over PPPoE these servers join the connection\'s DNS list, and the provider\'s DNS servers are then not used.') });
		f.input('dns6b', _('Secondary Server'), r.dns6b, { show: dns6, placeholder: '2001:4860:4860::8888', validate: vIp6s(false) });

		return { form: f, before: x };
	},

	/* stage connection n (null: new, v.name); before: extras() at build time */
	save(n, v, ports, before) {
		const name = n || v.name;

		/* Auto: the Advanced settings at their defaults */
		if (v.advmode == 'auto')
			v = Object.assign({}, v, { macclone: false, mtu: v.mtu1500 && v.proto == 'pppoe' ? wan.PPPOE_MTU : '', service: '', ac: '', hostuniq: '',
				lcpfail: '5', lcpint: '1', lcpadaptive: true, demand: '', padiattempts: '', paditimeout: '', pppdopts: '',
				hostname: '', vendorid: '', clientid: '' });

		const w = Object.assign({}, v, { macaddr: v.macclone ? v.macaddr : '' });

		[ 'advmode', 'macclone', 'override', 'sqm', 'sqmdown', 'sqmup', 'sqmact', 'ddns', 'mtudet' ].forEach((k) => delete w[k]);
		if (this.have.sqm && this.sqm)
			this.sqm.save(name, v, before || this.sqm.extras(null, null));
		wan.save(n, w, ports);
		if (n && v.metric !== undefined && v.metric !== (uci.get('network', n, 'metric') ?? ''))
			set.put('network', n, 'metric', v.metric || null);
		if (this.have.ddns && v.ddns)
			this.saveDdns(name, v.ddns);
	},

	removeExtras(n) {
		if (this.have.sqm && this.sqm) this.sqm.remove(n);
		if (this.have.ddns)
			(uci.sections('ddns', 'service') || []).forEach((d) => {
				if (ddnsBelongsTo(d, n) && d.enabled == '1')
					set.put('ddns', d['.name'], 'enabled', '0');
			});
	}
});
