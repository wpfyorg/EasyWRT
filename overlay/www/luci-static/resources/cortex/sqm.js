'use strict';
'require baseclass';
'require uci';
'require rpc';
'require ui';
'require cortex.set as set';
'require cortex.ui as cui';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

/*
 * Optional Smart Queue helper (sqm-scripts, cake): loads the sqm UCI
 * config, reads bounded status from easywrt.sqm, keeps WAN-editor rate
 * fields as local drafts, stages LAN/Guest bandwidth limits and draws the
 * dashboard's Traffic Prioritization card. Loaded only when the sqm package
 * files are present. Licensed to the public under the Apache License 2.0.
 */

const rpcDeclare = (def) => typeof rpc !== 'undefined' && rpc && typeof rpc.declare === 'function' ? rpc.declare(def) : async () => null;
const callStatus = rpcDeclare({ object: 'easywrt.sqm', method: 'status' });
const callReview = rpcDeclare({ object: 'easywrt.sqm', method: 'review', params: [ 'action', 'options' ] });
const callApply = rpcDeclare({ object: 'easywrt.sqm', method: 'apply', params: [ 'action', 'options' ] });
const callDisable = rpcDeclare({ object: 'easywrt.sqm', method: 'disable', params: [ 'options' ] });
const callRecover = rpcDeclare({ object: 'easywrt.sqm', method: 'recover', params: [ 'options' ] });

const INT = /^\d+$/;
const RATE = /^\d+(\.\d{1,3})?$/;
const MAX_MBIT = 10000;
const UPSTREAM_PROTO = /^(dhcp|dhcpv6|pppoe|pppoa|3g|qmi|ncm|mbim|wwan|modemmanager)$/;
const NON_LOCAL_PROTO = /^(dhcp|dhcpv6|pppoe|pppoa|3g|qmi|ncm|mbim|wwan|modemmanager|wireguard|amneziawg|openvpn|l2tp|pptp|vpnc|openconnect|strongswan|6in4|6to4|6rd|dslite|map|gre|vxlan)$/;
const isBlockedProto = (p) => !!p && (p == 'none' || p == 'relay' ||
	(typeof set.isLocalProto == 'function' ? !set.isLocalProto(p) : NON_LOCAL_PROTO.test(p)));
const vNetRate = (v) => RATE.test(v) && +v >= 0.1 && +v <= 10000 ? null : _('Enter a rate from 0.1 to 10000 Mbit/s, or leave blank for unlimited.');
const toList = (x) => Array.isArray(x) ? x : (x ? [ x ] : []);
const vRate = (v) => typeof v == 'string' && RATE.test(v) && +v <= MAX_MBIT ? null : _('Enter a rate in Mbit/s, up to 10000.');
const kbitToMbit = (k) => {
	if (!INT.test(String(k ?? ''))) return '';
	const n = +k;
	if (n === 0) return '0';
	const frac = n % 1000;
	return frac ? `${Math.floor(n / 1000)}.${String(frac).padStart(3, '0').replace(/0+$/, '')}` : String(Math.floor(n / 1000));
};
const nine = (r) => {
	const v = Math.max(0.001, Math.floor(+r * 0.9 * 1000) / 1000);
	return String(Math.round(v * 1000) / 1000);
};
const rateLine = (q) => _('↓ %s, ↑ %s Mbit/s').format(kbitToMbit(q?.download) || '-', kbitToMbit(q?.upload) || '-');

function findAutorate(st, iface, q) {
	if (q?.autorate) return q.autorate;
	const list = st?.autorate?.instances;
	if (!Array.isArray(list) || !list.length || !iface) return null;
	const obs = q?.observed || (st?.observed?.queues || []).find((o) => (q?.id && o.id == q.id) || o.interface == iface) || null;
	const ifb = obs?.ifb || null;
	const wantIfb = `ifb4${iface}`.slice(0, 15);
	const dlIfb = (inst) => typeof inst?.dl_if == 'string' ? inst.dl_if.slice(0, 15) : null;
	const matches = list.filter((inst) => inst && (
		inst.ul_if == iface ||
		inst.dl_if == iface ||
		inst.dl_if == wantIfb ||
		dlIfb(inst) == wantIfb ||
		(ifb && dlIfb(inst) == ifb.slice(0, 15))
	));
	return matches.find((inst) => inst.running) || matches[0] || null;
}

function formatAutorateDir(minK, baseK, maxK, adjust, staticK) {
	if (adjust === false) {
		const s = staticK != null ? kbitToMbit(staticK) : '';
		if (s === '0') return _('unshaped');
		return s !== '' ? _('%s Mbit/s (fixed)').format(s) : _('fixed');
	}
	const lo = minK != null ? kbitToMbit(minK) : '';
	const hi = maxK != null ? kbitToMbit(maxK) : '';
	if (lo !== '' && hi !== '' && Number(minK) > Number(maxK))
		return null;
	const base = baseK != null ? kbitToMbit(baseK) : '';
	if (lo !== '' && hi !== '') {
		if (lo === hi)
			return base !== '' && base !== lo ? _('%s Mbit/s (base %s)').format(lo, base) : _('%s Mbit/s').format(lo);
		return base !== '' ? _('%s–%s Mbit/s (base %s)').format(lo, hi, base) : _('%s–%s Mbit/s').format(lo, hi);
	}
	if (lo !== '')
		return base !== '' ? _('min %s Mbit/s (base %s)').format(lo, base) : _('min %s Mbit/s').format(lo);
	if (hi !== '')
		return base !== '' ? _('max %s Mbit/s (base %s)').format(hi, base) : _('max %s Mbit/s').format(hi);
	if (base !== '')
		return _('base %s Mbit/s').format(base);
	return null;
}

function autorateRangeParts(ar, q) {
	const dl = formatAutorateDir(ar?.min_dl, ar?.base_dl, ar?.max_dl, ar?.adjust_dl, q?.download);
	const ul = formatAutorateDir(ar?.min_ul, ar?.base_ul, ar?.max_ul, ar?.adjust_ul, q?.upload);
	return [ dl ? `↓ ${dl}` : null, ul ? `↑ ${ul}` : null ].filter(Boolean);
}

function connectionChanged(v, connection) {
	return v.proto !== connection.proto || v.port !== connection.port ||
		v.tagged !== connection.tagged || (v.tagged && v.vlan !== connection.vlan);
}

function uiModal(title, content, onConfirm) {
	const uiMod = ui;
	uiMod.showModal(title, [
		...content,
		E('div', { 'class': 'right' }, [
			E('button', { 'class': 'btn', 'click': () => uiMod.hideModal() }, [ _('Cancel') ]), ' ',
			E('button', { 'class': 'btn cbi-button-positive important', 'click': () => { uiMod.hideModal(); return onConfirm(); } }, [ _('Apply') ])
		])
	]);
}

return baseclass.extend({
	have: false,
	status: null,
	nine: (r) => nine(r),

	load() {
		return set.loadOpt([ 'sqm' ]).then((have) => {
			this.have = have.includes('sqm');
			this.status = null;
			if (!this.have) return false;
			return L.resolveDefault(callStatus(), null).then((st) => {
				this.status = st && st.ok ? st : null;
				return true;
			}, () => true);
		});
	},

	/* the device a queue shapes: the PPP interface for PPPoE */
	sqmIface: (proto, name, dev) => proto == 'pppoe' ? `pppoe-${name}` : dev,

	safeSpeed(speed, iface, x) {
		if (!speed || !(speed.down > 0) || !(speed.up > 0)) return null;
		if (x?.configuredEnabled || speed.shaped === true || speed.sqm === true) return null;
		return iface && speed.iface === iface ? speed : null;
	},

	extras(s, n) {
		const iface = s ? this.sqmIface(s.proto, n, s.device || '') : null;
		const q = iface ? uci.sections('sqm', 'queue').filter((x) => x.interface == iface)[0] : null;
		const st = this.status;
		let cq = null;
		if (st?.configured?.queues) {
			cq = st.configured.queues.find((x) => x.external && x.enabled && x.interface == iface) ||
				st.configured.queues.find((x) => x.id == `ew_${n}`) ||
				st.configured.queues.find((x) => x.enabled && x.interface == iface);
		}
		const rec = cq || (!st && q ? { id: q['.name'], interface: q.interface, enabled: q.enabled == '1', download: q.download, upload: q.upload, owned: false, drifted: false, external: true } : null);
		const owned = rec ? rec.owned === true : false;
		const drifted = rec ? rec.drifted === true : false;
		const external = rec ? rec.external === true && !owned : false;
		const enabled = rec ? rec.enabled === true : false;
		const obs = rec && st?.observed?.queues ? st.observed.queues.filter((o) => o.id == rec.id)[0] : null;
		const ar = findAutorate(st, iface, rec) || (rec?.interface && rec.interface != iface ? findAutorate(st, rec.interface, rec) : null);
		return {
			q: rec?.id || null,
			sqm: !ar && owned && !drifted && enabled,
			sqmdown: kbitToMbit(rec?.download),
			sqmup: kbitToMbit(rec?.upload),
			downloadKbit: rec?.download ?? null,
			uploadKbit: rec?.upload ?? null,
			owned: owned,
			drifted: drifted,
			external: external,
			autorate: ar,
			interface: rec?.interface || iface || '',
			configured: !!rec,
			configuredEnabled: enabled,
			live: obs?.live === true,
			traffic: obs?.traffic === true,
			offload: st?.observed?.offload?.risk === true,
			problem: st?.problem || null
		};
	},

	/* Smart Queue fields for the WAN editor; speed: newest speed test or null */
	fields(f, x, speed, ctx) {
		x.connection = ctx?.connection;
		const s = ctx?.s || null;
		const n = ctx?.n ?? null;
		const iface = s ? this.sqmIface(s.proto, n, s.device || '') : '';
		const safe = this.safeSpeed(speed, iface, x);
		const man = (v) => ctx?.direct === true || v.advmode == 'manual';

		if (!n || !this.status) {
			f.text(_('Smart Queues'), E('span', {}, [ !n ? _('Save and apply this connection first.') : _('Smart Queue status is unavailable.') ]), { show: man });
			return;
		}

		if (x.autorate) {
			const ar = x.autorate;
			const shown = x.interface || iface;
			const rows = [
				E('div', {}, [ ar.running
					? _('Managed dynamically by cake-autorate (%s) — Running.').format(ar.instance)
					: _('Managed dynamically by cake-autorate (%s) — Stopped.').format(ar.instance) ])
			];
			const parts = autorateRangeParts(ar, { download: x.downloadKbit, upload: x.uploadKbit });
			if (parts.length)
				rows.push(E('div', {}, [ parts.join(' · ') ]));
			if (x.configured && x.configuredEnabled) {
				if (x.live)
					rows.push(E('div', {}, [ x.traffic
						? _('Active CAKE queue on %s.').format(shown)
						: _('Active CAKE queue on %s. No traffic observed yet.').format(shown) ]));
				else
					rows.push(E('div', {}, [ this.status?.observed?.tc === false
						? _('The live queue status on %s is unavailable because traffic control could not be read.').format(shown)
						: _('Configured, but the live queue was not found on %s.').format(shown) ]));
			}
			if (x.offload)
				rows.push(E('div', {}, [ _('Firewall offloading is on. Offloaded traffic may skip the queue.') ]));
			const footer = ar.running
				? _('Fixed rates are read-only here while cake-autorate adjusts shaping dynamically.')
				: _('Fixed rates are read-only here while cake-autorate is configured for this interface.');
			rows.push(E('div', {}, [
				E('span', {}, [ footer + ' ' ]),
				E('a', { 'href': L.url('admin/network/sqm') }, [ _('Open SQM settings') ])
			]));
			f.text(_('Smart Queues'), E('div', { 'class': 'u-sinfo' }, [ E('div', {}, rows) ]), { show: man });
			return;
		}

		if (x.external || x.drifted) {
			const notice = x.drifted
				? _('Smart Queue settings changed outside EasyWRT. They are read-only here.')
				: _('This connection has a Smart Queue managed outside EasyWRT. It is read-only here.');
			const recMsg = E('span', { 'class': 'u-muted' });
			const recBtn = E('button', { 'type': 'button', 'class': 'u-link' }, [ _('Restore previous settings') ]);
			recBtn.hidden = !this.status.recoverable || this.status.restore_wan !== n;
			const sync = (st) => {
				this.status = st;
				Object.assign(x, this.extras(s, n));
				recBtn.hidden = !st?.recoverable || st.restore_wan !== n;
				f.changed();
			};
			recBtn.addEventListener('click', () => this.recover(recMsg, sync));
			f.text(_('Smart Queues'), E('div', { 'class': 'u-sinfo' }, [
				E('span', {}, [ notice + ' ' ]),
				E('a', { 'href': L.url('admin/network/sqm') }, [ _('Open SQM settings') ]),
				' ', recBtn, ' ', recMsg
			]), { show: man });
			return;
		}

		const help = [
			_('Smart Queues limits traffic to reduce delays when the line is busy. Changes are applied separately after review and are not saved with this connection.')
		];
		if (safe) {
			help.push(_('Last speed test on this WAN: %s / %s Mbit/s. Suggested 90%%: %s / %s.').format(safe.down, safe.up, nine(safe.down), nine(safe.up)));
		} else if (speed) {
			help.push(_('The last speed test is not from this WAN or may have been shaped, so enter the rates yourself.'));
		} else {
			help.push(_('Enter rates from your plan or run a speed test on this WAN.'));
		}
		if (x.offload) help.push(_('Firewall offloading is on. Offloaded traffic may skip the queue.'));
		if (x.configured) {
			const shown = x.interface || iface;
			if (x.live && x.configuredEnabled)
				help.push(x.traffic ? _('The queue is running on %s.').format(shown) : _('The queue is running on %s. No traffic observed yet.').format(shown));
			else if (x.configuredEnabled)
				help.push(_('Configured, but the live queue was not found on %s.').format(shown));
		}

		f.check('sqm', _('Smart Queues'), x.sqm, _('Limit traffic to reduce delays when the line is busy'), { show: man, help: help.join(' ') });
		f.input('sqmdown', _('Download (Mbit/s)'), x.sqmdown || (safe ? nine(safe.down) : ''), {
			show: (v) => man(v) && v.sqm, placeholder: safe ? nine(safe.down) : '100', validate: vRate
		});
		f.input('sqmup', _('Upload (Mbit/s)'), x.sqmup || (safe ? nine(safe.up) : ''), {
			show: (v) => man(v) && v.sqm, placeholder: safe ? nine(safe.up) : '20', validate: vRate
		});

		const msg = E('span', { 'class': 'u-muted' });
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Review Smart Queues changes') ]);
		const recBtn = E('button', { 'type': 'button', 'class': 'u-link' }, [ _('Restore previous settings') ]);
		recBtn.hidden = !this.status.recoverable || this.status.restore_wan !== n;
		const sync = (st) => {
			this.status = st;
			Object.assign(x, this.extras(s, n));
			recBtn.hidden = !st?.recoverable || st.restore_wan !== n;
			for (const row of f.rows) {
				if (!['sqm', 'sqmdown', 'sqmup'].includes(row.key)) continue;
				if (row.key === 'sqm') row.ctl.querySelector('input').checked = x.sqm;
				else row.set(x[row.key]);
				row.init = JSON.stringify(row.get());
			}
			f.changed();
		};
		recBtn.addEventListener('click', () => this.recover(msg, sync));
		f.add({
			key: 'sqmact', get: () => undefined, show: (v) => man(v) && v.sqm !== undefined,
			ctl: E('div', { 'class': 'u-sqmact' }, [ btn, ' ', recBtn, ' ', msg ]),
			help: _('Review the exact Smart Queue change, then confirm it separately.')
		}, '');
		btn.addEventListener('click', () => this.reviewAndApply(f, x, n, ctx.connection, btn, msg, sync, ctx?.direct === true));
	},

	/* a small Smart Queues-only form, opened directly from the Internet page */
	direct(s, n, speed) {
		const f = new set.Form();
		const x = this.extras(s, n);
		x.connection = null;
		this.fields(f, x, speed, { s, n, connection: null, direct: true });
		f.refresh();
		return f;
	},

	/* compare the draft with the last applied state; never stage sqm UCI */
	checkDraft(v, b) {
		if (!b || b.external || b.drifted || b.autorate) return;
		const appliedOn = !!(b?.owned && b?.configuredEnabled);
		const wantOn = v.sqm === true;
		const dirty = appliedOn && b.connection && connectionChanged(v, b.connection);
		if (dirty && !(v.sqm === false))
			throw new Error(_('Turn off Smart Queues before changing the connection port, VLAN or protocol.'));
		if (v.sqm === undefined) return;
		if (wantOn) {
			if (!appliedOn)
				throw new Error(_('Review and apply the Smart Queue for this connection separately before saving it.'));
			if ((v.sqmdown || '') != (b.sqmdown || '') || (v.sqmup || '') != (b.sqmup || ''))
				throw new Error(_('Review and apply the Smart Queue rate changes separately before saving this connection.'));
		} else if (appliedOn) {
			throw new Error(dirty
				? _('Turn off Smart Queues before changing the connection port, VLAN or protocol.')
				: _('Turn off Smart Queues separately after review before saving this connection.'));
		}
	},

	/* stage queue changes for connection name; before: extras() at build time */
	save(name, v, b) {
		this.checkDraft(v, b);
	},

	reviewAndApply(f, x, n, connection, btn, msg, sync, direct) {
		const v = f.values();
		msg.textContent = '';
		if (!n) { msg.textContent = _('Save and apply this connection first, then set up Smart Queues.'); return; }
		const appliedOn = !!(x.owned && x.configuredEnabled && !x.drifted);
		const action = v.sqm === true ? (appliedOn ? 'update' : 'enable') : (appliedOn ? 'disable' : null);
		if (!action) { msg.textContent = _('No Smart Queue change to apply.'); return; }
		const netDirty = !direct && (!connection || connectionChanged(v, connection));
		if (netDirty && action != 'disable') { msg.textContent = _('Apply the connection changes first, then review Smart Queues.'); return; }
		const options = { wan: n };
		if (action != 'disable') { options.download = v.sqmdown; options.upload = v.sqmup; }
		btn.disabled = true;
		msg.textContent = _('Reviewing…');
		Promise.resolve(callReview(action, options)).then((r) => {
			if (!r?.can_apply) {
				msg.textContent = (r?.blockers || [ r?.reason || _('The change could not be reviewed.') ]).join(' ');
				return;
			}
			const lines = [ E('p', {}, [ _('Connection: %s (%s)').format(n, r.after?.interface || r.interface || x.interface) ]) ];
			if (r.before || r.after) {
				const b = r.before || {}, a = r.after || {};
				lines.push(E('p', {}, [ _('Download: %s → %s Mbit/s. Upload: %s → %s Mbit/s.').format(
					kbitToMbit(b.download) || '-', kbitToMbit(a.download) || '-', kbitToMbit(b.upload) || '-', kbitToMbit(a.upload) || '-') ]));
			}
			(r.steps || []).forEach((step) => lines.push(E('p', {}, [ step ])));
			(r.warnings || []).forEach((w) => lines.push(E('p', { 'class': 'u-warn' }, [ w ])));
			uiModal(_('Apply Smart Queue changes?'), lines, () => {
				const opts = Object.assign({}, options, { base: r.base, confirm: true });
				msg.textContent = _('Applying…');
				const call = action == 'disable' ? callDisable(opts) : callApply(action, opts);
				return Promise.resolve(call).then((res) => {
					if (!res?.ok) {
						msg.textContent = (res?.blockers || [ res?.reason || _('The change could not be applied.') ]).join(' ');
						if (res?.partial)
							Promise.resolve(callStatus()).then((st) => { if (st?.ok) sync(st); }).catch(() => {});
						return;
					}
					sync(res.status);
					msg.textContent = action == 'disable' ? _('Smart Queues turned off.') : _('Smart Queue settings applied and checked.');
				}).catch((e) => { msg.textContent = e?.message || _('The change could not be applied.'); });
			});
		}).catch((e) => { msg.textContent = e?.message || _('The change could not be reviewed.'); })
			.finally(() => { btn.disabled = false; msg.textContent == _('Reviewing…') && (msg.textContent = ''); });
	},

	recover(msg, sync) {
		const run = () => Promise.resolve(callRecover({ confirm: true, base: this.status.base })).then((res) => {
			if (!res?.ok) {
				const text = (res?.blockers || [ res?.reason || _('The previous settings could not be restored.') ]).join(' ');
				if (res?.partial) {
					return Promise.resolve(callStatus()).then((st) => {
						if (st?.ok) sync(st);
						msg.textContent = text;
					}).catch(() => { msg.textContent = text; });
				}
				msg.textContent = text;
				return;
			}
			sync(res.status);
			msg.textContent = _('Previous Smart Queue settings restored.');
		}).catch((e) => { msg.textContent = e?.message || _('The previous settings could not be restored.'); });
		const uiMod = ui;
		uiMod.showModal(_('Restore previous Smart Queue settings?'), [
			E('p', {}, [ _('This restores the saved configuration from before the last Smart Queue change. It is refused if the settings changed outside EasyWRT.' ) ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': () => uiMod.hideModal() }, [ _('Cancel') ]), ' ',
				E('button', { 'class': 'btn cbi-button-negative important', 'click': () => { uiMod.hideModal(); return run(); } }, [ _('Restore') ])
			])
		]);
	},

	remove(n) {
		const s = uci.get('network', n);
		const iface = s ? this.sqmIface(s.proto, n, s.device || '') : null;
		const st = this.status;
		let ownedQ = null;
		if (st?.configured?.queues)
			ownedQ = st.configured.queues.filter((q) => q.owned && q.enabled && (q.interface == iface || q.id == `ew_${n}`) &&
				!findAutorate(st, q.interface, q) && !(iface && iface != q.interface && findAutorate(st, iface, q)))[0];
		else
			ownedQ = uci.sections('sqm', 'queue').filter((q) => q.enabled == '1' && q['.name'] == `ew_${n}`)[0];
		if (ownedQ)
			throw new Error(_('Turn off the Smart Queue before removing this connection.'));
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

	/* classify configured network devices as WAN or LAN for dashboard cards */
	_wanDevSets(v) {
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
		return { wanDevs, lanDevs };
	},

	/* filter Smart Queues to WAN queues, ignoring LAN/Guest caps */
	_wanQueues(qs, v, includeDisabled) {
		const isEnabled = (x) => x?.enabled === true || x?.enabled == '1';
		const list = (qs || []).filter((x) => x && (includeDisabled || isEnabled(x)));

		if (!list.length)
			return [];

		const { wanDevs, lanDevs } = this._wanDevSets(v);
		const primary = list.filter((x) => wanDevs.has(x.interface));
		const fallback = list.filter((x) => !wanDevs.has(x.interface) && !lanDevs.has(x.interface) && !/^br-/.test(x.interface || ''));
		return primary.concat(fallback);
	},

	/* cake-autorate instances bound to WAN devices, never LAN/Guest */
	_wanAutorate(st, v) {
		const list = Array.isArray(st?.autorate?.instances) ? st.autorate.instances : [];
		if (!list.length)
			return [];
		const { wanDevs, lanDevs } = this._wanDevSets(v);
		const ifbName = (d) => `ifb4${d}`.slice(0, 15);
		const isWan = (d) => {
			if (typeof d != 'string' || !d || lanDevs.has(d))
				return false;
			if (wanDevs.has(d))
				return true;
			if (/^br-/.test(d))
				return false;
			for (const w of wanDevs)
				if (d == ifbName(w) || d.slice(0, 15) == ifbName(w))
					return true;
			return false;
		};
		return list.filter((inst) => inst && (isWan(inst.ul_if) || isWan(inst.dl_if)));
	},

	/* pick an active WAN Smart Queue for the dashboard card, ignoring LAN/Guest caps */
	_wanQueue(qs, v) {
		return this._wanQueues(qs, v)[0] || null;
	},

	/* dashboard Traffic Prioritization card; v.haveSqm: config present */
	widget(v) {
		const have = this.have || v?.haveSqm === true;
		if (!have) return '';
		const st = this.status;
		if (!st) {
			const qs = uci.sections('sqm', 'queue') || [];
			const q = this._wanQueue(qs, v);
			const state = q ? _('Active') : _('Off');
			const lines = [ q
				? _('Smart Queues on %s: %s.').format(q.interface || '?', rateLine(q))
				: _('Turn on Smart Queues to limit traffic and reduce delays when the line is busy.') ];
			return E('section', { 'class': 'u-box u-console' }, [
				E('a', { 'class': 'u-kv u-wspeed-h', 'href': L.url('admin/settings/internet') }, [ E('span', {}, [ _('Traffic Prioritization') ]),
					E('span', {}, [ state, cui.icon('chevron-right') ]) ]),
				E('div', { 'class': 'u-wspeed-l' }, lines.map((t) => E('div', {}, [ t ])))
			]);
		}
		const wanQs = this._wanQueues(st.configured?.queues || [], v, true);
		const obs = st?.observed?.queues || [];
		const tcKnown = st?.observed?.tc !== false;
		const offload = st?.observed?.offload?.risk === true;
		const enabled = wanQs.filter((q) => q.enabled === true || q.enabled == '1');
		const arInstances = this._wanAutorate(st, v);
		const arByQueue = enabled.map((q) => [ q, findAutorate(st, q.interface, q) ]);
		const arMatched = arByQueue.filter(([, ar]) => !!ar);
		const matchedNames = new Set(arMatched.map(([, ar]) => ar.instance));
		const arUnmatched = arInstances.filter((ar) => !matchedNames.has(ar.instance));
		const allLive = enabled.length > 0 && enabled.every((q) => obs.filter((o) => o.id == q.id)[0]?.live === true);
		let badge, lines = [];

		if (arMatched.length > 0 || arUnmatched.length > 0) {
			const shownAr = arMatched.map(([, ar]) => ar).concat(arUnmatched);
			const arRunning = shownAr.every((ar) => ar.running === true);
			if (!arRunning) {
				badge = E('span', { 'class': 'u-warn' }, [ _('cake-autorate stopped') ]);
			} else if (enabled.length && !allLive) {
				badge = E('span', { 'class': 'u-bad' }, [ tcKnown ? _('Queue not found') : _('Queue status unavailable') ]);
			} else {
				badge = _('Dynamic (cake-autorate)');
			}
			arByQueue.forEach(([ q, ar ]) => {
				if (ar) {
					const parts = autorateRangeParts(ar, q);
					lines.push(parts.length
						? _('Smart Queues on %s (cake-autorate): %s.').format(q.interface || '?', parts.join(', '))
						: _('Smart Queues on %s (cake-autorate).').format(q.interface || '?'));
				} else {
					lines.push(_('Smart Queues on %s: %s.').format(q.interface || '?', rateLine(q)));
				}
			});
			arUnmatched.forEach((ar) => {
				const iface = ar.ul_if || ar.dl_if || ar.instance || '?';
				const parts = autorateRangeParts(ar, null);
				lines.push(parts.length
					? _('Smart Queues on %s (cake-autorate): %s.').format(iface, parts.join(', '))
					: _('Smart Queues on %s (cake-autorate).').format(iface));
			});
			if (!arRunning) {
				lines.push(_('cake-autorate is stopped; shaping rates are not being adjusted dynamically.'));
			} else if (enabled.length && !allLive) {
				lines.push(tcKnown ? _('Configured, but the live queue was not found.') : _('The live queue status is unavailable because traffic control could not be read.'));
			} else {
				const noTraffic = enabled.length > 0 && enabled.every((q) => obs.filter((o) => o.id == q.id)[0]?.traffic !== true);
				lines.push(noTraffic ? _('Shaping rates adjust dynamically. No traffic observed yet.') : _('Shaping rates adjust dynamically.'));
			}
			if (wanQs.some((q) => q.drifted)) lines.push(_('The saved queue changed outside EasyWRT.'));
			if (offload) lines.push(_('Firewall offloading is on; some traffic may skip the queue.'));
		} else {
			const anyExternal = enabled.some((q) => q.external);
			const anyDrift = wanQs.some((q) => q.drifted);
			let state;
			if (!wanQs.length) {
				state = _('Off');
				lines.push(_('Turn on Smart Queues to limit traffic and reduce delays when the line is busy.'));
			} else if (anyDrift) {
				state = _('Changed outside EasyWRT');
			} else if (anyExternal) {
				state = _('Managed outside EasyWRT');
			} else if (!enabled.length) {
				state = _('Off');
			} else if (!allLive) {
				state = tcKnown ? _('Queue not found') : _('Queue status unavailable');
			} else {
				state = _('Running');
			}
			badge = state;
			enabled.forEach((q) => lines.push(_('Smart Queues on %s: %s.').format(q.interface || '?', rateLine(q))));
			if (anyDrift) lines.push(_('The saved queue changed outside EasyWRT.'));
			else if (anyExternal) lines.push(_('This queue is managed outside EasyWRT.'));
			else if (enabled.length && allLive) {
				const noTraffic = enabled.every((q) => obs.filter((o) => o.id == q.id)[0]?.traffic !== true);
				lines.push(noTraffic ? _('The queue is running. No traffic observed yet.') : _('The queue is running.'));
			} else if (enabled.length && !allLive) {
				lines.push(_('Configured, but the live queue was not found.'));
			}
			if (offload) lines.push(_('Firewall offloading is on; some traffic may skip the queue.'));
		}

		return E('section', { 'class': 'u-box u-console' }, [
			E('a', { 'class': 'u-kv u-wspeed-h', 'href': L.url('admin/settings/internet') }, [ E('span', {}, [ _('Traffic Prioritization') ]),
				E('span', {}, [ badge, cui.icon('chevron-right') ]) ]),
			E('div', { 'class': 'u-wspeed-l' }, lines.map((t) => E('div', {}, [ t ])))
		]);
	},

	dashboardWidget(v) {
		return this.widget(v);
	}
});
