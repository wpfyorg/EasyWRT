'use strict';
'require baseclass';
'require uci';
'require rpc';
'require ui';
'require cortex.set as set';
'require cortex.ui as cui';
'require cortex.featureinstall as featureinstall';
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
const callAutoStatus = rpcDeclare({ object: 'easywrt.autorate', method: 'status' });
const callAutoReview = rpcDeclare({ object: 'easywrt.autorate', method: 'review', params: [ 'action', 'options' ] });
const callAutoApply = rpcDeclare({ object: 'easywrt.autorate', method: 'apply', params: [ 'action', 'options' ] });
const callAutoDisable = rpcDeclare({ object: 'easywrt.autorate', method: 'disable', params: [ 'options' ] });
const callAutoRecover = rpcDeclare({ object: 'easywrt.autorate', method: 'recover', params: [ 'options' ] });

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
const vAutoRate = (v) => typeof v == 'string' && RATE.test(v) && +v >= 1 && +v <= MAX_MBIT ? null : _('Enter a speed from 1 to 10000 Mbit/s.');
const autoRateText = (v) => {
	if (v == null || v === '') return '';
	const n = Number(v);
	return Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : String(v);
};
const autoOptionsFrom = (r) => ({
	download_min: autoRateText(r?.download?.min),
	download_base: autoRateText(r?.download?.base),
	download_max: autoRateText(r?.download?.max),
	upload_min: autoRateText(r?.upload?.min),
	upload_base: autoRateText(r?.upload?.base),
	upload_max: autoRateText(r?.upload?.max)
});
const autoSuggestedFrom = (r) => ({
	download_min: autoRateText(r?.download?.lowest),
	download_base: autoRateText(r?.download?.normal),
	download_max: autoRateText(r?.download?.highest),
	upload_min: autoRateText(r?.upload?.lowest),
	upload_base: autoRateText(r?.upload?.normal),
	upload_max: autoRateText(r?.upload?.highest)
});
const autoBoundsError = (v) => {
	const bad = (a, b, c, label) => RATE.test(String(a)) && RATE.test(String(b)) && RATE.test(String(c)) &&
		(+a > +b || +b > +c) ? _('%s speeds must be in order from lowest to highest.').format(label) : null;
	return bad(v.download_min, v.download_base, v.download_max, _('Download')) ||
		bad(v.upload_min, v.upload_base, v.upload_max, _('Upload'));
};
const autoLimits = (entry) => {
	const o = entry?.options;
	if (!o) return '';
	const range = (x) => x && x.min != null && x.max != null ? _('%s to %s').format(x.min, x.max) : null;
	const dl = range(o.download), ul = range(o.upload);
	return [ dl ? _('%s Mbit/s down').format(dl) : null, ul ? _('%s Mbit/s up').format(ul) : null ].filter(Boolean).join(' · ');
};
const tr = (s) => typeof s == 'string' ? _(s) : s;
const pendingJob = (res) => res?.ok === true && res.pending === true && res.job && typeof res.job.id == 'string' ? res.job : null;
const runningJob = (st) => st?.job && st.job.done !== true ? st.job : null;
const jobWan = (job) => typeof job?.wan == 'string' && job.wan ? job.wan : (typeof job?.result?.wan == 'string' ? job.result.wan : null);
const isAutoJob = (job) => typeof job?.op == 'string' && job.op.indexOf('autorate') === 0;
const autoJobFor = (job, wan) => isAutoJob(job) && jobWan(job) === wan ? job : null;
const jobBusyText = (job) => job?.action == 'disable' ? _('Turning off…') : _('Applying…');
const jobErrorText = (job, fallback) => {
	const blockers = Array.isArray(job?.blockers) ? job.blockers.filter(Boolean) : [];
	const list = blockers.length ? blockers : [ job?.reason || (job?.error && job.error != 'failed' && job.error != 'busy' && job.error != 'stopped' ? job.error : '') ];
	return list.map(tr).join(' ') || tr(fallback);
};
const waitForJob = (job, fetch, isStopped) => {
	let resolveFn, timer = null, finished = false, tries = 90;
	const finish = (value) => {
		if (finished) return;
		finished = true;
		if (timer != null) { window.clearTimeout(timer); timer = null; }
		resolveFn(value);
	};
	const promise = new Promise((resolve) => { resolveFn = resolve; });
	const schedule = () => {
		if (isStopped && isStopped()) return finish({ done: true, cancelled: true });
		timer = window.setTimeout(tick, 1000);
	};
	const tick = () => {
		timer = null;
		if (isStopped && isStopped()) return finish({ done: true, cancelled: true });
		Promise.resolve(fetch()).then((st) => {
			if (isStopped && isStopped()) return finish({ done: true, cancelled: true });
			if (st?.job && st.job.id !== job.id)
				return finish({ done: true, failed: true, reason: _('Another Smart Queue change replaced this one. Refresh this page to check the result.'), status: st?.ok ? st : null });
			const j = st?.job && st.job.id === job.id ? st.job : null;
			if (j && j.done === true) return finish({ done: true, job: j, status: st });
			if (--tries <= 0) return finish({ done: true, failed: true, reason: _('The change is still running. Refresh this page to check the result.'), status: st?.ok ? st : null });
			schedule();
		}).catch(() => {
			if (isStopped && isStopped()) return finish({ done: true, cancelled: true });
			if (--tries <= 0) return finish({ done: true, failed: true, reason: _('The change is still running. Refresh this page to check the result.') });
			schedule();
		});
	};
	promise.cancel = () => finish({ done: true, cancelled: true });
	tick();
	return promise;
};
const trackedWait = (ctx, promise) => {
	if (ctx?.waits) {
		ctx.waits.add(promise);
		const drop = () => ctx.waits.delete(promise);
		promise.then(drop, drop);
	}
	return promise;
};
const requirementText = (s) => {
	const known = {
		'Turn on Smart Queues for this connection with CAKE first.': _('Turn on Smart Queues for this connection with CAKE first.'),
		"Smart Queues on this connection are managed outside EasyWRT. Use LuCI's SQM page first.": _("Smart Queues on this connection are managed outside EasyWRT. Use LuCI's SQM page first."),
		'Smart Queue settings changed outside EasyWRT. Review them in native LuCI first.': _('Smart Queue settings changed outside EasyWRT. Review them in native LuCI first.'),
		'Turn on Smart Queues for this connection first.': _('Turn on Smart Queues for this connection first.'),
		'Smart Queue must use CAKE.': _('Smart Queue must use CAKE.'),
		'The Smart Queue on this connection uses another interface.': _('The Smart Queue on this connection uses another interface.'),
		'Choose an existing Internet connection with a supported protocol.': _('Choose an existing Internet connection with a supported protocol.')
	};
	return known[s] || tr(s);
};
let autoDescSeq = 0;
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

function uiModal(title, content, onConfirm, onCancel) {
	const uiMod = ui;
	uiMod.showModal(title, [
		...content,
		E('div', { 'class': 'right' }, [
			E('button', { 'class': 'btn', 'click': () => { uiMod.hideModal(); onCancel?.(); } }, [ _('Cancel') ]), ' ',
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
			if (ar.managed === true) {
				const text = ctx?.direct === true ? _('Speeds are set by Automatic speed below.') : _('Speeds are set by Automatic speed.');
				f.text(_('Smart Queues'), E('div', { 'class': 'u-sinfo' }, [ E('span', {}, [ text ]) ]), { show: man });
				return;
			}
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
			recBtn.addEventListener('click', () => this.recover(recMsg, sync, recBtn, ctx));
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
		recBtn.addEventListener('click', () => this.recover(msg, sync, recBtn, ctx));
		f.add({
			key: 'sqmact', get: () => undefined, show: (v) => man(v) && v.sqm !== undefined,
			ctl: E('div', { 'class': 'u-sqmact' }, [ btn, ' ', recBtn, ' ', msg ]),
			help: _('Review the exact Smart Queue change, then confirm it separately.')
		}, '');
		btn.addEventListener('click', () => this.reviewAndApply(f, x, n, ctx.connection, btn, msg, sync, ctx?.direct === true, ctx));
	},

	/* Automatic speed card in the Smart Queues drawer; reads easywrt.autorate. */
	autorateCard(s, n, readonly, onChange, jobs) {
		const host = E('div');
		const desc = _('Follows your line when its speed changes, for example 4G, 5G or satellite. Fibre rarely needs it.');
		const note = (e) => e?.kept
			? _('Filled in from your saved Automatic speed limits. Change them if you know your line better.')
			: _('Filled in from your fixed speeds. Change them if you know your line better.');
		const pingNote = _('While you use the internet, the router sends about 20 small pings a second to public DNS servers such as Cloudflare, Google and Quad9.');
		let stopped = false, timer = null, retryTimer = null, current = null, wantedOn = false, editing = false, loading = true;
		let live = null, busy = false, cardError = '', installedWaiting = false, installedWasEnabled = false, modalCleanup = null, activeWait = null;
		let statusSeq = 0, statusChain = Promise.resolve(), draft = null, seenJobId = null;
		const canRestore = () => !!(current?.recoverable && current.restore_wan === n);

		const box = (title, body) => typeof set.box == 'function' ? set.box(title, 'activity', body) : E('section', {}, [ title ? E('div', {}, [ title ]) : '', ...[].concat(body) ]);
		const entry = () => (current?.wans || []).find((w) => w.wan === n) || null;
		const clearTimer = () => {
			if (timer != null) { window.clearTimeout(timer); timer = null; }
			if (retryTimer != null) { window.clearTimeout(retryTimer); retryTimer = null; }
		};
		const visible = () => typeof document === 'undefined' || !document || document.visibilityState !== 'hidden';
		const focusLater = (el) => {
			const go = () => { try { el?.focus(); } catch {} };
			if (typeof window != 'undefined' && typeof window.requestAnimationFrame == 'function') window.requestAnimationFrame(go);
			else if (typeof requestAnimationFrame == 'function') requestAnimationFrame(go);
			else if (typeof window != 'undefined') window.setTimeout(go, 0);
			else go();
		};

		const fetchStatus = () => {
			const seq = ++statusSeq;
			const run = statusChain.catch(() => {}).then(() => callAutoStatus());
			statusChain = run.catch(() => {});
			return run.then((st) => seq === statusSeq ? st : null);
		};

		const setCurrent = (st) => {
			current = st;
			if (!st?.ok) return;
			const j = runningJob(st);
			if (st.busy && (!j || jobWan(j) === n)) jobs?.hold?.('autorate-status');
			else jobs?.release?.('autorate-status');
		};
		const busyHere = (st) => {
			const j = runningJob(st);
			if (st?.busy) return !j || jobWan(j) === n;
			return !!j && jobWan(j) === n;
		};
		const paint = (node) => { host.replaceChildren(node); jobs?.sync?.(); };

		const disableReadonly = (card) => {
			if (!readonly) return;
			card.querySelectorAll('input,button,select').forEach((el) => { el.disabled = true; });
		};

		const setMsg = (msg, text, error) => {
			msg.textContent = text || '';
			msg.setAttribute('role', error ? 'alert' : 'status');
		};
		const errText = (res, fallback) => {
			const blockers = Array.isArray(res?.blockers) ? res.blockers : [];
			return (blockers.length ? blockers : [ res?.reason || fallback ]).map(tr).join(' ');
		};
		const actionBar = (msg, nodes) => E('div', { 'class': 'u-ebar' }, [ ...nodes.filter(Boolean), msg ]);
		const missingText = (missing) => {
			const names = missing.length > 1
				? missing.slice(0, -1).join(', ') + ' ' + _('and') + ' ' + missing[missing.length - 1]
				: missing[0];
			return missing.length == 1
				? _('Automatic speed needs 1 small package: %s. It comes from the official OpenWrt feed.').format(names)
				: _('Automatic speed needs %s small packages: %s. They come from the official OpenWrt feed.').format(missing.length, names);
		};
		const withError = (body) => {
			const list = [].concat(body);
			if (cardError) list.unshift(E('div', { 'class': 'u-sinfo warn', 'role': 'alert' }, [ cardError ]));
			return list;
		};

		const toggleForm = (checked, text) => {
			const af = new set.Form();
			const row = af.check('on', _('Automatic speed'), checked, text, { toggle: true });
			const input = row.ctl.querySelector('input');
			if (input) {
				const descEl = row.ctl.querySelector('span');
				if (descEl) {
					const id = `auto-desc-${++autoDescSeq}`;
					descEl.id = id;
					input.setAttribute('aria-describedby', id);
				}
				input.setAttribute('aria-label', _('Automatic speed'));
				input.addEventListener('change', () => {
					if (readonly) { input.checked = checked; return; }
					cardError = '';
					wantedOn = input.checked;
					if (!wantedOn) { editing = false; installedWaiting = false; draft = null; }
					render();
				});
			}
			return { af, row, input };
		};

		const rateValues = (e, action) => (action == 'update' || e?.kept) ? autoOptionsFrom(e?.options) : autoSuggestedFrom(e?.suggested);

		const restoreButton = (msg) => {
			if (!canRestore()) return null;
			const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Restore previous settings') ]);
			btn.addEventListener('click', () => doRecover(msg, btn));
			return btn;
		};

		const rateForm = (e, action) => {
			const values = draft || rateValues(e, action);
			const t = action == 'update' ? null : toggleForm(true, desc);
			const af = t ? t.af : new set.Form();
			const spec = [
				[ 'download_min', _('Lowest download (Mbit/s)'), _('Never goes below this speed.') ],
				[ 'download_base', _('Normal download (Mbit/s)'), _('Used when the line is idle.') ],
				[ 'download_max', _('Highest download (Mbit/s)'), _('Never goes above this speed.') ],
				[ 'upload_min', _('Lowest upload (Mbit/s)'), _('Never goes below this speed.') ],
				[ 'upload_base', _('Normal upload (Mbit/s)'), _('Used when the line is idle.') ],
				[ 'upload_max', _('Highest upload (Mbit/s)'), _('Never goes above this speed.') ]
			];
			spec.forEach(([ key, label, help ]) => {
				af.input(key, label, values[key] || '', { type: 'number', validate: vAutoRate, help });
			});
			const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
			const primary = E('button', { 'type': 'button', 'class': 'btn primary' }, [
				action == 'update' ? _('Review and save changes') : _('Review and turn on')
			]);
			const cancel = action == 'update' ? E('button', { 'type': 'button', 'class': 'btn', 'click': () => {
				if (readonly) return;
				cardError = '';
				editing = false;
				draft = null;
				render();
			} }, [ _('Cancel') ]) : '';
			const restore = restoreButton(msg);
			const body = [
				...(t ? [ t.af.node ] : []),
				af.node,
				E('div', { 'class': 'u-muted' }, [ note(e) ]),
				E('div', { 'class': 'u-sinfo' }, [ E('span', {}, [ pingNote ]) ]),
				actionBar(msg, [ primary, restore, cancel ])
			];
			primary.addEventListener('click', () => {
				if (readonly) return;
				setMsg(msg, '', false);
				const ok = typeof af.validate == 'function' ? af.validate() : true;
				const v = af.values();
				draft = Object.assign({}, v);
				const bad = [ 'download_min', 'download_base', 'download_max', 'upload_min', 'upload_base', 'upload_max' ]
					.map((k) => vAutoRate(v[k])).find(Boolean);
				if (!ok || bad) {
					setMsg(msg, bad || _('Check the speeds above.'), true);
					return;
				}
				const bounds = autoBoundsError(v);
				if (bounds) { setMsg(msg, bounds, true); return; }
				const options = Object.assign({ wan: n }, v);
				doReview(action, options, msg, primary);
			});
			const card = box(null, withError(body));
			disableReadonly(card);
			return card;
		};

		const installPackages = (btn, msg, wantOn) => {
			if (readonly) return;
			cardError = '';
			busy = true;
			btn.disabled = true;
			setMsg(msg, _('Installing…'), false);
			Promise.resolve(featureinstall.reviewInstall('autorate', _('Automatic speed'))).then((res) => {
				if (stopped) return;
				if (!res?.ok) {
					busy = false;
					btn.disabled = false;
					setMsg(msg, '', false);
					schedulePoll();
					return;
				}
				installedWasEnabled = !wantOn;
				if (wantOn) wantedOn = true;
				setMsg(msg, '', false);
				return load({ afterInstall: true, tries: 4 });
			}).catch((err) => {
				if (stopped) return;
				busy = false;
				cardError = err?.message || _('The router did not install the packages.');
				render();
			});
		};

		const missingCard = (missing, enabledState = false) => {
			const t = toggleForm(true, desc);
			const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
			const btn = E('button', { 'type': 'button', 'class': 'btn primary' }, [ _('Install and continue') ]);
			btn.addEventListener('click', () => installPackages(btn, msg, !enabledState));
			const restore = restoreButton(msg);
			const off = enabledState ? E('button', { 'type': 'button', 'class': 'btn' }, [ _('Turn off') ]) : null;
			if (off) off.addEventListener('click', () => {
				if (readonly) return;
				doReview('disable', { wan: n }, msg, off);
			});
			const body = [
				t.af.node,
				E('div', { 'class': 'u-sinfo warn' }, [ E('span', {}, [ missingText(missing) ]) ]),
				actionBar(msg, [ btn, restore, off ].filter(Boolean)),
				enabledState ? '' : E('div', { 'class': 'u-muted' }, [ _('Nothing changes on your connection until you review and confirm.') ])
			];
			const card = box(null, withError(body));
			disableReadonly(card);
			return card;
		};

		const retryCard = () => {
			const t = installedWasEnabled ? null : toggleForm(true, desc);
			const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
			const btn = E('button', { 'type': 'button', 'class': 'btn primary' }, [ _('Retry') ]);
			btn.addEventListener('click', () => {
				if (readonly) return;
				cardError = '';
				busy = true;
				btn.disabled = true;
				setMsg(msg, _('Checking…'), false);
				load({ afterInstall: true, tries: 4 });
			});
			const restore = restoreButton(msg);
			const body = [
				...(t ? [ t.af.node ] : []),
				E('div', { 'class': 'u-sinfo warn', 'role': 'alert' }, [ E('span', {}, [ _('The packages are installed. Retry to check again.') ]) ]),
				actionBar(msg, [ btn, restore ])
			];
			const card = box(_('Automatic speed'), withError(body));
			disableReadonly(card);
			return card;
		};

		const offCard = (e) => {
			const t = toggleForm(false, desc);
			const body = [ t.af.node ];
			if (e?.requirement) {
				body.push(E('div', { 'class': 'u-sinfo warn' }, [ E('span', {}, [ requirementText(e.requirement) ]) ]));
				if (t.input) t.input.disabled = true;
			}
			const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
			const restore = restoreButton(msg);
			if (restore) body.push(actionBar(msg, [ restore ]));
			const card = box(null, withError(body));
			disableReadonly(card);
			return card;
		};

		const runningCard = (e, missing) => {
			const dl = kbitToMbit(e?.rates?.download_kbps) || '-';
			const ul = kbitToMbit(e?.rates?.upload_kbps) || '-';
			const dlVal = E('span', {}, [ dl ]);
			const ulVal = E('span', {}, [ ul ]);
			live = { dlVal, ulVal };
			const limits = autoLimits(e);
			const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
			const installBtn = missing.length ? E('button', { 'type': 'button', 'class': 'btn primary' }, [ _('Install missing packages') ]) : null;
			if (installBtn) installBtn.addEventListener('click', () => installPackages(installBtn, msg, false));
			const change = E('button', { 'type': 'button', 'class': 'u-link' }, [ _('Change limits') ]);
			change.addEventListener('click', () => {
				if (readonly) return;
				cardError = '';
				editing = true;
				render();
			});
			const off = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Turn off') ]);
			off.addEventListener('click', () => {
				if (readonly) return;
				doReview('disable', { wan: n }, msg, off);
			});
			const restore = restoreButton(msg);
			const body = [
				...(missing.length ? [ E('div', { 'class': 'u-sinfo warn' }, [ E('span', {}, [ missingText(missing) ]) ]) ] : []),
				E('div', { 'class': 'u-sinfo u-laser' }, [ E('strong', {}, [ _('Running') ]) ]),
				E('div', { 'class': 'u-sinfo' }, [
					E('div', {}, [
						E('div', {}, [ _('Download now: '), dlVal, ' Mbit/s' ]),
						E('div', {}, [ _('Upload now: '), ulVal, ' Mbit/s' ])
					])
				]),
				limits ? E('div', {}, [ _('Limits: %s').format(limits) ]) : '',
				actionBar(msg, [ installBtn, change, restore, off ])
			];
			const card = box(_('Automatic speed'), withError(body));
			disableReadonly(card);
			return card;
		};

		const stoppedCard = (e, missing) => {
			const dl = kbitToMbit(e?.rates?.download_kbps);
			const ul = kbitToMbit(e?.rates?.upload_kbps);
			const why = dl && ul
				? _('Automatic speed stopped after repeated failures. Your fixed speeds, %s / %s Mbit/s, are in use, so the internet keeps working.').format(dl, ul)
				: _('Automatic speed stopped after repeated failures. Your fixed speeds are in use, so the internet keeps working.');
			const rawError = typeof e?.last_error == 'string' ? e.last_error.trim() : '';
			const genericError = /^(ping check failed( five| 5) times|.*stopped after (repeated|5) failures.*)$/i.test(rawError);
			const lastError = rawError && !genericError && !why.includes(rawError) ? rawError : '';
			const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
			const installBtn = missing.length ? E('button', { 'type': 'button', 'class': 'btn primary' }, [ _('Install missing packages') ]) : null;
			if (installBtn) installBtn.addEventListener('click', () => installPackages(installBtn, msg, false));
			const retry = E('button', { 'type': 'button', 'class': 'btn primary' }, [ _('Try again') ]);
			retry.addEventListener('click', () => {
				if (readonly) return;
				const opts = Object.assign({ wan: n }, autoOptionsFrom(e?.options));
				doReview('update', opts, msg, retry);
			});
			const off = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Turn off') ]);
			off.addEventListener('click', () => {
				if (readonly) return;
				doReview('disable', { wan: n }, msg, off);
			});
			const restore = restoreButton(msg);
			const body = [
				...(missing.length ? [ E('div', { 'class': 'u-sinfo warn' }, [ E('span', {}, [ missingText(missing) ]) ]) ] : []),
				E('div', { 'class': 'u-sinfo warn', 'role': 'alert' }, [
					E('div', {}, [
						E('div', {}, [ E('strong', {}, [ _('Stopped') ]) ]),
						E('div', {}, [ why ]),
						lastError ? E('div', {}, [ _('Last error: %s').format(tr(lastError)) ]) : ''
					])
				]),
				actionBar(msg, [ installBtn, retry, restore, off ])
			];
			const card = box(_('Automatic speed'), withError(body));
			disableReadonly(card);
			return card;
		};

		const unavailableCard = (text) => {
			const body = [ E('div', { 'class': 'u-muted' }, [ text ]) ];
			const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
			const restore = restoreButton(msg);
			if (restore) body.push(actionBar(msg, [ restore ]));
			const card = box(_('Automatic speed'), body);
			disableReadonly(card);
			return card;
		};

		const refreshLive = (e) => {
			if (!live) return;
			live.dlVal.textContent = kbitToMbit(e?.rates?.download_kbps) || '-';
			live.ulVal.textContent = kbitToMbit(e?.rates?.upload_kbps) || '-';
		};

		const schedulePoll = () => {
			clearTimer();
			if (stopped || busy || !visible()) return;
			if (busyHere(current)) {
				timer = window.setTimeout(poll, 1000);
				return;
			}
			if (editing) return;
			const e = entry();
			if (!e || e.state !== 'running') return;
			timer = window.setTimeout(poll, 3000);
		};

		const poll = () => {
			timer = null;
			if (stopped || busy || !visible()) return;
			if (editing && !busyHere(current)) return;
			fetchStatus().then((st) => {
				if (stopped || busy) return;
				const prev = current;
				if (editing && !busyHere(prev)) return;
				if (st?.ok) {
					const prevJob = autoJobFor(runningJob(prev), n);
					const wasBusy = busyHere(prev) || !!prevJob;
					const nowBusy = busyHere(st);
					const doneJob = st.job?.done === true ? st.job : null;
					const doneAuto = doneJob ? autoJobFor(doneJob, n) : null;
					setCurrent(st);
					if (doneJob && jobWan(doneJob) === n && doneJob.ok === true && (prev?.busy || prevJob)) cardError = '';
					if (prevJob && !nowBusy && doneAuto) {
						if (doneAuto.ok === false) {
							cardError = jobErrorText(doneAuto, _('The change could not be applied.'));
							seenJobId = doneAuto.id || null;
						}
						if (doneAuto.ok === true) {
							cardError = '';
							return fetchStatus().then((fresh) => {
								if (stopped || busy) return;
								if (fresh?.ok) setCurrent(fresh);
								render();
							});
						}
						render();
						return;
					}
					const e = entry();
					const missing = st.packages?.missing || [];
					const prevMissing = prev?.packages?.missing || [];
					if (!wasBusy && !nowBusy && e?.state === 'running' && !missing.length && !prevMissing.length && live && !editing) refreshLive(e);
					else render();
				}
			}).catch(() => {}).finally(() => {
				if (!stopped) schedulePoll();
			});
		};

		const onVisibility = () => {
			if (!visible()) clearTimer();
			else schedulePoll();
		};

		function render() {
			if (stopped) return;
			clearTimer();
			live = null;
			if (installedWaiting) {
				paint(retryCard());
				return;
			}
			if (loading && !current) {
				paint(box(_('Automatic speed'), [ E('div', { 'class': 'u-muted' }, [ _('Loading…') ]) ]));
				return;
			}
			if (!current || !current.ok) {
				paint(unavailableCard(_('Automatic speed is not available on this router.')));
				return;
			}
			if (busyHere(current) && !draft) {
				const job = runningJob(current) || current.job;
				const busy = cardError ? '' : E('div', { 'class': 'u-sinfo', 'role': 'status' }, [ E('span', {}, [ jobBusyText(job) ]) ]);
				const card = box(_('Automatic speed'), withError([ busy ]));
				paint(card);
				disableReadonly(host.firstChild || host);
				schedulePoll();
				return;
			}
			const e = entry();
			if (!e) {
				paint(unavailableCard(_('Automatic speed is not available for this connection.')));
				return;
			}
			if (e.state === 'external') {
				wantedOn = false;
				editing = false;
				paint(unavailableCard(_('Automatic speed is managed outside EasyWRT on this connection. It is read-only here.')));
				return;
			}
			if (!e.enabled && e.requirement && wantedOn) {
				wantedOn = false;
				editing = false;
			}
			const missing = current.packages?.missing || [];
			if (!e.enabled) {
				if (!wantedOn) paint(offCard(e));
				else if (e.requirement) paint(offCard(e));
				else if (missing.length) paint(missingCard(missing));
				else paint(rateForm(e, 'enable'));
				if (busyHere(current)) schedulePoll();
				return;
			}
			if (missing.length) {
				editing = false;
				paint(missingCard(missing, true));
				if (busyHere(current) || e.state === 'running') schedulePoll();
				return;
			}
			if (e.state === 'running') {
				if (editing) {
					paint(rateForm(e, 'update'));
					if (busyHere(current)) schedulePoll();
				}
				else {
					paint(runningCard(e, missing));
					schedulePoll();
				}
				return;
			}
			paint(stoppedCard(e, missing));
		}

		const doReview = (action, options, msg, btn) => {
			if (readonly) return;
			if (action == 'disable') draft = null;
			cardError = '';
			busy = true;
			btn.disabled = true;
			setMsg(msg, _('Reviewing…'), false);
			Promise.resolve(callAutoReview(action, options)).then((r) => {
				if (stopped) return;
				if (!r?.can_apply) {
					busy = false;
					setMsg(msg, errText(r, _('The change could not be reviewed.')), true);
					btn.disabled = false;
					schedulePoll();
					return;
				}
				const lines = [];
				if (action == 'disable')
					lines.push(E('p', {}, [ _('Turn off Automatic speed for %s and restore the fixed Smart Queue speeds.').format(n) ]));
				else if (r.after)
					lines.push(E('p', {}, [ _('Download: %s to %s Mbit/s, normal %s. Upload: %s to %s Mbit/s, normal %s.').format(
						kbitToMbit(r.after.download_min), kbitToMbit(r.after.download_max), kbitToMbit(r.after.download_base),
						kbitToMbit(r.after.upload_min), kbitToMbit(r.after.upload_max), kbitToMbit(r.after.upload_base)) ]));
				(r.steps || []).forEach((step) => lines.push(E('p', {}, [ tr(step) ])));
				(r.warnings || []).forEach((w) => lines.push(E('p', { 'class': 'u-warn' }, [ tr(w) ])));
				setMsg(msg, '', false);
				let modalOpen = true, confirming = false;
				const onKey = (ev) => {
					if (ev.key === 'Escape') { ui.hideModal(); cleanupModal(); }
				};
				const cleanupModal = () => {
					if (!modalOpen) return;
					modalOpen = false;
					if (typeof document != 'undefined' && document && document.removeEventListener)
						document.removeEventListener('keydown', onKey, true);
					modalCleanup = null;
					busy = false;
					if (!stopped) { btn.disabled = false; schedulePoll(); }
				};
				modalCleanup = cleanupModal;
				const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': () => { ui.hideModal(); cleanupModal(); } }, [ _('Cancel') ]);
				const confirm = E('button', { 'type': 'button', 'class': 'btn primary', 'click': () => {
					if (confirming || stopped) return;
					confirming = true;
					confirm.disabled = true;
					cancel.disabled = true;
					ui.hideModal();
					modalOpen = false;
					if (typeof document != 'undefined' && document && document.removeEventListener)
						document.removeEventListener('keydown', onKey, true);
					modalCleanup = null;
					busy = true;
					setMsg(msg, _('Applying…'), false);
					const opts = Object.assign({}, options, { base: r.base, confirm: true });
					const call = action == 'disable' ? callAutoDisable(opts) : callAutoApply(action, opts);
					Promise.resolve(call).then((res) => {
						if (stopped) return;
						const job = pendingJob(res);
						if (job) {
							setMsg(msg, jobBusyText(job), false);
							jobs?.hold?.('autorate-wait');
							let released = false;
							const release = () => { if (!released) { released = true; jobs?.release?.('autorate-wait'); } };
							const wait = waitForJob(job, fetchStatus, () => stopped);
							activeWait = wait;
							return wait.then((out) => {
								release();
								if (activeWait === wait) activeWait = null;
								if (stopped || out.cancelled) return;
								if (out.failed || (out.job && out.job.done && out.job.ok === false)) {
									cardError = out.failed ? out.reason : jobErrorText(out.job, _('The change could not be applied.'));
									if (out.job?.id) seenJobId = out.job.id;
									const next = out.status?.ok ? Promise.resolve(out.status) : fetchStatus();
									return Promise.resolve(next).then((st) => {
										if (stopped) return;
										if (st?.ok) setCurrent(st);
										busy = false;
										render();
									}).catch(() => {
										if (stopped) return;
										busy = false;
										render();
									});
								}
								if (out.job?.id) seenJobId = out.job.id;
								cardError = '';
								return fetchStatus().then((st) => {
									if (stopped) return;
									if (st?.ok) setCurrent(st);
									else cardError = _('The change was applied, but the new state could not be read.');
									busy = false;
									draft = null;
									if (action == 'update' || action == 'enable') editing = false;
									if (action == 'disable') { wantedOn = false; editing = false; }
									render();
									Promise.resolve(onChange?.()).catch(() => {});
								}).catch(() => {
									if (stopped) return;
									cardError = _('The change was applied, but the new state could not be read.');
									busy = false;
									render();
								});
							}).catch((err) => {
								release();
								if (activeWait === wait) activeWait = null;
								if (stopped) return;
								cardError = err?.message || _('The change could not be applied.');
								busy = false;
								render();
							});
						}
						if (!res?.ok) {
							cardError = errText(res, _('The change could not be applied.'));
							const next = res?.status?.ok ? Promise.resolve(res.status) : fetchStatus();
							return Promise.resolve(next).then((st) => {
								if (stopped) return;
								if (st?.ok) setCurrent(st);
								busy = false;
								render();
							}).catch(() => {
								if (stopped) return;
								busy = false;
								render();
							});
						}
						cardError = '';
						const next = res.status?.ok ? Promise.resolve(res.status) : fetchStatus();
						return Promise.resolve(next).then((st) => {
							if (stopped) return;
							if (st?.ok) setCurrent(st);
							else cardError = _('The change was applied, but the new state could not be read.');
							busy = false;
							draft = null;
							if (action == 'update' || action == 'enable') editing = false;
							if (action == 'disable') { wantedOn = false; editing = false; }
							render();
							Promise.resolve(onChange?.()).catch(() => {});
						}).catch(() => {
							if (stopped) return;
							cardError = _('The change was applied, but the new state could not be read.');
							busy = false;
							render();
						});
					}).catch((err) => {
						if (stopped) return;
						cardError = err?.message || _('The change could not be applied.');
						fetchStatus().then((st) => {
							if (stopped) return;
							if (st?.ok) setCurrent(st);
							busy = false;
							render();
						}).catch(() => {
							if (stopped) return;
							busy = false;
							render();
						});
					});
				} }, [ action == 'disable' ? _('Turn off') : (action == 'update' ? _('Save changes') : _('Turn on')) ]);
				ui.showModal(action == 'disable' ? _('Turn off Automatic speed?') : (action == 'update' ? _('Save Automatic speed changes?') : _('Turn on Automatic speed?')), [
					...lines,
					E('div', { 'class': 'right' }, [ cancel, ' ', confirm ])
				]);
				if (typeof document != 'undefined' && document && document.addEventListener)
					document.addEventListener('keydown', onKey, true);
				focusLater(cancel);
			}).catch((err) => {
				if (stopped) return;
				busy = false;
				setMsg(msg, err?.message || _('The change could not be reviewed.'), true);
				btn.disabled = false;
				schedulePoll();
			}).finally(() => {
				if (msg.textContent === _('Reviewing…')) setMsg(msg, '', false);
			});
		};

		const doRecover = (msg, btn) => {
			if (readonly) return;
			cardError = '';
			let modalOpen = true, confirming = false;
			const onKey = (ev) => { if (ev.key === 'Escape') { ui.hideModal(); cleanupModal(); } };
			const cleanupModal = () => {
				if (!modalOpen) return;
				modalOpen = false;
				if (typeof document != 'undefined' && document && document.removeEventListener)
					document.removeEventListener('keydown', onKey, true);
				modalCleanup = null;
			};
			modalCleanup = cleanupModal;
			const run = () => {
				busy = true;
				if (btn) btn.disabled = true;
				setMsg(msg, _('Restoring…'), false);
				return Promise.resolve(callAutoRecover({ confirm: true, wan: n, base: current?.base })).then((res) => {
					if (stopped) return;
					const job = pendingJob(res);
					if (job) {
						setMsg(msg, jobBusyText(job), false);
						jobs?.hold?.('autorate-wait');
						let released = false;
						const release = () => { if (!released) { released = true; jobs?.release?.('autorate-wait'); } };
						const wait = waitForJob(job, fetchStatus, () => stopped);
						activeWait = wait;
						return wait.then((out) => {
							release();
							if (activeWait === wait) activeWait = null;
							if (stopped || out.cancelled) return;
							if (out.failed || (out.job && out.job.done && out.job.ok === false)) {
								cardError = out.failed ? out.reason : jobErrorText(out.job, _('The previous settings could not be restored.'));
								if (out.job?.id) seenJobId = out.job.id;
								const next = out.status?.ok ? Promise.resolve(out.status) : fetchStatus();
								return Promise.resolve(next).then((st) => {
									if (stopped) return;
									if (st?.ok) setCurrent(st);
									busy = false;
									render();
								}).catch(() => { if (!stopped) { busy = false; render(); } });
							}
							if (out.job?.id) seenJobId = out.job.id;
							cardError = '';
							return fetchStatus().then((st) => {
								if (stopped) return;
								if (st?.ok) setCurrent(st);
								else cardError = _('The settings were restored, but the new state could not be read.');
								busy = false;
								draft = null;
								editing = false;
								render();
								Promise.resolve(onChange?.()).catch(() => {});
							}).catch(() => {
								if (stopped) return;
								cardError = _('The settings were restored, but the new state could not be read.');
								busy = false;
								render();
							});
						}).catch((err) => {
							release();
							if (activeWait === wait) activeWait = null;
							if (stopped) return;
							cardError = err?.message || _('The previous settings could not be restored.');
							busy = false;
							render();
						});
					}
					if (!res?.ok) {
						cardError = errText(res, _('The previous settings could not be restored.'));
						busy = false;
						render();
						return;
					}
					cardError = '';
					const next = res.status?.ok ? Promise.resolve(res.status) : fetchStatus();
					return Promise.resolve(next).then((st) => {
						if (stopped) return;
						if (st?.ok) setCurrent(st);
						else cardError = _('The settings were restored, but the new state could not be read.');
						busy = false;
						draft = null;
						editing = false;
						render();
						Promise.resolve(onChange?.()).catch(() => {});
					}).catch(() => {
						if (stopped) return;
						cardError = _('The settings were restored, but the new state could not be read.');
						busy = false;
						render();
					});
				}).catch((err) => {
					if (stopped) return;
					cardError = err?.message || _('The previous settings could not be restored.');
					busy = false;
					render();
				});
			};
			ui.showModal(_('Restore previous Automatic speed settings?'), [
				E('p', {}, [ _('This restores the saved configuration from before the last Automatic speed change. It is refused if the settings changed outside EasyWRT.') ]),
				E('div', { 'class': 'right' }, [
					E('button', { 'type': 'button', 'class': 'btn', 'click': () => { ui.hideModal(); cleanupModal(); } }, [ _('Cancel') ]), ' ',
					E('button', { 'type': 'button', 'class': 'btn primary', 'click': () => {
						if (confirming || stopped) return;
						confirming = true;
						ui.hideModal();
						cleanupModal();
						return run();
					} }, [ _('Restore') ])
				])
			]);
			if (typeof document != 'undefined' && document && document.addEventListener)
				document.addEventListener('keydown', onKey, true);
		};

		const load = (opts = {}) => {
			if (opts.clearError === true) cardError = '';
			const afterInstall = opts.afterInstall === true;
			const tries = opts.tries != null ? opts.tries : (afterInstall ? 4 : 0);
			const surfaceFailedJob = (st) => {
				const job = st?.job;
				if (!job || job.done !== true || job.ok !== false || !autoJobFor(job, n)) return;
				if (seenJobId && seenJobId === job.id) return;
				const t1 = +job.t1;
				if (Number.isFinite(t1) && t1 > 0 && Date.now() / 1000 - t1 > 300) return;
				cardError = jobErrorText(job, _('The change could not be applied.'));
				seenJobId = job.id || 'seen';
			};
			return fetchStatus().then((st) => {
				if (stopped) return;
				if (st?.ok) {
					surfaceFailedJob(st);
					const missing = st.packages?.missing || [];
					if (afterInstall && missing.length) {
						if (tries > 0) {
							retryTimer = window.setTimeout(() => {
								retryTimer = null;
								if (!stopped) load({ afterInstall: true, tries: tries - 1 });
							}, 1000);
							return;
						}
						setCurrent(st);
						loading = false;
						installedWaiting = true;
						busy = false;
						render();
						return;
					}
					setCurrent(st);
					loading = false;
					installedWaiting = false;
					busy = false;
					render();
					return;
				}
				throw new Error('status unavailable');
			}).catch(() => {
				if (stopped) return;
				if (afterInstall && tries > 0) {
					retryTimer = window.setTimeout(() => {
						retryTimer = null;
						if (!stopped) load({ afterInstall: true, tries: tries - 1 });
					}, 1000);
					return;
				}
				loading = false;
				busy = false;
				if (afterInstall) {
					installedWaiting = true;
					cardError = '';
					render();
				} else {
					render();
				}
			});
		};

		if (typeof document != 'undefined' && document && document.addEventListener)
			document.addEventListener('visibilitychange', onVisibility);
		render();
		load();

		return {
			node: host,
			reload: load,
			stop() {
				stopped = true;
				activeWait?.cancel?.();
				activeWait = null;
				clearTimer();
				jobs?.release?.('autorate-status');
				jobs?.release?.('autorate-wait');
				if (typeof document != 'undefined' && document && document.removeEventListener)
					document.removeEventListener('visibilitychange', onVisibility);
				if (modalCleanup) {
					modalCleanup();
					ui.hideModal();
				}
			}
		};
	},

	/* reload the cached SQM status after an Automatic speed change */
	refreshStatus() {
		return L.resolveDefault(callStatus(), null).then((st) => {
			this.status = st && st.ok ? st : null;
			return this.status;
		});
	},

	/* a small Smart Queues-only form, opened directly from the Internet page */
		direct(s, n, speed, readonly, onChange) {
			const f = new set.Form();
			const x = this.extras(s, n);
			const waits = new Set();
			let closed = false;
			const holds = new Set();
			const syncJobs = () => {
				const active = holds.size > 0;
				for (const node of [ f.node, f.autoNode ].filter(Boolean)) {
					node.querySelectorAll('input,button,select').forEach((el) => {
						if (active) {
							if (!el.disabled) { el.disabled = true; el.setAttribute('data-job-lock', '1'); }
						} else if (el.getAttribute('data-job-lock')) {
							el.removeAttribute('data-job-lock');
							if (readonly !== true) el.disabled = false;
						}
					});
				}
			};
			const jobs = {
				hold(key) { holds.add(key); syncJobs(); },
				release(key) { holds.delete(key); syncJobs(); },
				sync: syncJobs
			};
			const ctx = { s, n, connection: null, direct: true, readonly: readonly === true, isStopped: () => closed, waits, jobs, reloadAutorate: (opts) => f.reloadAutorate?.(opts) };
			const syncSqmJob = () => {
				const j = runningJob(this.status);
				if (this.status?.busy && (!j || jobWan(j) === n)) jobs.hold('sqm-status');
				else jobs.release('sqm-status');
			};
			const build = () => {
				this.fields(f, x, speed, ctx);
				f.refresh();
				if (readonly === true) {
					f.node.querySelectorAll('input,button,select').forEach((el) => { el.disabled = true; });
				}
				syncJobs();
			};
			build();
			syncSqmJob();
		f.rebuildSqm = () => {
			const draft = {};
			for (const row of f.rows) {
				if (!row.key || !row.get) continue;
				if (JSON.stringify(row.get()) !== row.init) draft[row.key] = row.get();
			}
			Object.assign(x, this.extras(s, n));
			f.rows = [];
			f.node.replaceChildren();
			build();
			for (const row of f.rows) {
				if (!row.key || !(row.key in draft)) continue;
				if (row.set) row.set(draft[row.key]);
				else if (row.key === 'sqm') {
					const input = row.ctl.querySelector('input');
					if (input) input.checked = !!draft[row.key];
				}
			}
			f.refresh();
			if (readonly === true) {
				f.node.querySelectorAll('input,button,select').forEach((el) => { el.disabled = true; });
			}
			syncSqmJob();
			syncJobs();
		};
		const auto = this.autorateCard(s, n, readonly === true, onChange, jobs);
		f.autoNode = auto.node;
		f.reloadAutorate = auto.reload;
		syncJobs();
		f.stopAutorate = () => {
			closed = true;
			for (const wait of waits) wait.cancel?.();
			waits.clear();
			jobs.release('sqm');
			jobs.release('sqm-status');
			jobs.release('autorate-status');
			jobs.release('autorate-wait');
			auto.stop();
		};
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

	reviewAndApply(f, x, n, connection, btn, msg, sync, direct, ctx) {
		const stopped = () => typeof ctx?.isStopped == 'function' && ctx.isStopped();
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
		const finish = () => { if (!stopped()) btn.disabled = false; };
		return Promise.resolve(callReview(action, options)).then((r) => {
			if (stopped()) return;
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
			return new Promise((resolve) => {
				let settled = false;
				const done = () => { if (settled) return; settled = true; finish(); resolve(); };
				uiModal(_('Apply Smart Queue changes?'), lines, () => {
					if (stopped()) { done(); return; }
					const opts = Object.assign({}, options, { base: r.base, confirm: true });
					msg.textContent = _('Applying…');
					const call = action == 'disable' ? callDisable(opts) : callApply(action, opts);
					const doneText = action == 'disable' ? _('Smart Queues turned off.') : _('Smart Queue settings applied and checked.');
					const follow = (job, started) => {
						msg.textContent = jobBusyText(job);
						ctx?.jobs?.hold?.('sqm');
						return trackedWait(ctx, waitForJob(job, callStatus, stopped)).then((out) => {
							if (stopped() || out.cancelled) return;
							if (out.failed || (out.job && out.job.done && out.job.ok === false)) {
								msg.textContent = out.failed ? out.reason : jobErrorText(out.job, _('The change could not be applied.'));
								const st = out.status?.ok ? out.status : null;
								if (st) sync(st);
								else return Promise.resolve(callStatus()).then((fresh) => { if (!stopped() && fresh?.ok) sync(fresh); }).catch(() => {});
								return;
							}
							return Promise.resolve(callStatus()).then((st) => {
								if (stopped()) return;
								if (st?.ok) {
									sync(st);
									if (direct) f.reloadAutorate?.();
									if (started) msg.textContent = doneText;
									return;
								}
								if (direct) f.reloadAutorate?.({ clearError: true });
								msg.textContent = _('The change was applied, but the new state could not be read.');
								Promise.resolve(this.refreshStatus()).then((fresh) => {
									if (stopped() || !fresh) return;
									sync(fresh);
									if (direct) f.reloadAutorate?.({ clearError: true });
									if (started) msg.textContent = doneText;
								}).catch(() => {});
							}).catch(() => {
								if (stopped() || !started) return;
								if (direct) f.reloadAutorate?.({ clearError: true });
								msg.textContent = _('The change was applied, but the new state could not be read.');
								Promise.resolve(this.refreshStatus()).then((fresh) => {
									if (stopped() || !fresh) return;
									sync(fresh);
									if (direct) f.reloadAutorate?.({ clearError: true });
									msg.textContent = doneText;
								}).catch(() => {});
							});
						}).finally(() => ctx?.jobs?.release?.('sqm'));
					};
					return Promise.resolve(call).then((res) => {
						if (stopped()) return;
						const job = pendingJob(res);
						if (job) return follow(job, true);
						if (!res?.ok) {
							msg.textContent = (res?.blockers || [ res?.reason || _('The change could not be applied.') ]).join(' ');
							if (res?.partial)
								Promise.resolve(callStatus()).then((st) => { if (!stopped() && st?.ok) sync(st); }).catch(() => {});
							return;
						}
						sync(res.status);
						if (direct) f.reloadAutorate?.();
						msg.textContent = doneText;
					}).catch((e) => { if (!stopped()) msg.textContent = e?.message || _('The change could not be applied.'); })
						.finally(done);
				}, done);
			});
		}).catch((e) => { if (!stopped()) msg.textContent = e?.message || _('The change could not be reviewed.'); })
			.finally(() => { if (msg.textContent === _('Reviewing…')) msg.textContent = ''; finish(); });
	},

	recover(msg, sync, btn, ctx) {
		const stopped = () => typeof ctx?.isStopped == 'function' && ctx.isStopped();
		const run = () => Promise.resolve(callRecover({ confirm: true, base: this.status.base })).then((res) => {
			if (stopped()) return;
			const job = pendingJob(res);
			if (job) {
				msg.textContent = jobBusyText(job);
				ctx?.jobs?.hold?.('sqm');
				return trackedWait(ctx, waitForJob(job, callStatus, stopped)).then((out) => {
					if (stopped() || out.cancelled) return;
					if (out.failed || (out.job && out.job.done && out.job.ok === false)) {
						msg.textContent = out.failed ? out.reason : jobErrorText(out.job, _('The previous settings could not be restored.'));
						const st = out.status?.ok ? out.status : null;
						if (st) sync(st);
						else return Promise.resolve(callStatus()).then((fresh) => { if (!stopped() && fresh?.ok) sync(fresh); }).catch(() => {});
						return;
					}
					const restored = _('Previous Smart Queue settings restored.');
					const direct = ctx?.direct === true;
					const unread = _('The previous settings were restored, but the new state could not be read.');
					const retryRead = () => Promise.resolve(this.refreshStatus()).then((fresh) => {
						if (stopped() || !fresh) return;
						sync(fresh);
						if (direct) ctx?.reloadAutorate?.({ clearError: true });
						msg.textContent = restored;
					}).catch(() => {});
					return Promise.resolve(callStatus()).then((st) => {
						if (stopped()) return;
						if (st?.ok) {
							sync(st);
							msg.textContent = restored;
							return;
						}
						if (direct) ctx?.reloadAutorate?.({ clearError: true });
						msg.textContent = unread;
						retryRead();
					}).catch(() => {
						if (stopped()) return;
						if (direct) ctx?.reloadAutorate?.({ clearError: true });
						msg.textContent = unread;
						retryRead();
					});
				}).finally(() => ctx?.jobs?.release?.('sqm'));
			}
			if (!res?.ok) {
				const text = (res?.blockers || [ res?.reason || _('The previous settings could not be restored.') ]).join(' ');
				if (res?.partial) {
					return Promise.resolve(callStatus()).then((st) => {
						if (stopped()) return;
						if (st?.ok) sync(st);
						msg.textContent = text;
					}).catch(() => { if (!stopped()) msg.textContent = text; });
				}
				msg.textContent = text;
				return;
			}
			sync(res.status);
			msg.textContent = _('Previous Smart Queue settings restored.');
		}).catch((e) => { if (!stopped()) msg.textContent = e?.message || _('The previous settings could not be restored.'); });
		const uiMod = ui;
		let settled = false;
		const finish = () => { if (settled) return; settled = true; if (btn && !stopped()) btn.disabled = false; };
		if (btn) btn.disabled = true;
		uiMod.showModal(_('Restore previous Smart Queue settings?'), [
			E('p', {}, [ _('This restores the saved configuration from before the last Smart Queue change. It is refused if the settings changed outside EasyWRT.' ) ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': () => { uiMod.hideModal(); finish(); } }, [ _('Cancel') ]), ' ',
				E('button', { 'class': 'btn cbi-button-negative important', 'click': () => { uiMod.hideModal(); return run().finally(finish); } }, [ _('Restore') ])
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
