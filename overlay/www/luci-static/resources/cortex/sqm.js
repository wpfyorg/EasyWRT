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
 * fields as local drafts and draws the dashboard's Traffic Prioritization
 * card. Loaded only when the sqm package files are present. Licensed to
 * the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'easywrt.sqm', method: 'status' });
const callReview = rpc.declare({ object: 'easywrt.sqm', method: 'review', params: [ 'action', 'options' ] });
const callApply = rpc.declare({ object: 'easywrt.sqm', method: 'apply', params: [ 'action', 'options' ] });
const callDisable = rpc.declare({ object: 'easywrt.sqm', method: 'disable', params: [ 'options' ] });
const callRecover = rpc.declare({ object: 'easywrt.sqm', method: 'recover', params: [ 'options' ] });

const INT = /^\d+$/;
const RATE = /^\d+(\.\d{1,3})?$/;
const MAX_MBIT = 10000;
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
		return {
			q: rec?.id || null,
			sqm: owned && !drifted && enabled,
			sqmdown: kbitToMbit(rec?.download),
			sqmup: kbitToMbit(rec?.upload),
			owned: owned,
			drifted: drifted,
			external: external,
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
		const man = (v) => v.advmode == 'manual';

		if (!n || !this.status) {
			f.text(_('Smart Queues'), E('span', {}, [ !n ? _('Save and apply this connection first.') : _('Smart Queue status is unavailable.') ]), { show: man });
			return;
		}

		if (x.external || x.drifted) {
			const msg = x.drifted
				? _('Smart Queue settings changed outside EasyWRT. They are read-only here.')
				: _('This connection has a Smart Queue managed outside EasyWRT. It is read-only here.');
			f.text(_('Smart Queues'), E('div', { 'class': 'u-sinfo' }, [
				E('span', {}, [ msg + ' ' ]),
				E('a', { 'href': L.url('admin/network/sqm') }, [ _('Open SQM settings') ])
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

		f.check('sqm', _('Smart Queues'), x.sqm, _('Limit traffic to reduce delays when the line is busy'), { show: man, help: help });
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
		btn.addEventListener('click', () => this.reviewAndApply(f, x, n, ctx.connection, btn, msg, sync));
	},

	/* compare the draft with the last applied state; never stage sqm UCI */
	checkDraft(v, b) {
		if (b?.external || b?.drifted) return;
		const appliedOn = !!(b?.owned && b?.configuredEnabled);
		if (appliedOn && b.connection && connectionChanged(v, b.connection))
			throw new Error(_('Turn off Smart Queues before changing the connection port, VLAN or protocol.'));
		if (v.sqm === undefined) return;
		const wantOn = v.sqm === true;
		if (wantOn) {
			if (!appliedOn)
				throw new Error(_('Review and apply the Smart Queue for this connection separately before saving it.'));
			if ((v.sqmdown || '') != (b.sqmdown || '') || (v.sqmup || '') != (b.sqmup || ''))
				throw new Error(_('Review and apply the Smart Queue rate changes separately before saving this connection.'));
		} else if (appliedOn) {
			throw new Error(_('Turn off Smart Queues separately after review before saving this connection.'));
		}
	},

	/* stage queue changes for connection name; before: extras() at build time */
	save(name, v, b) {
		this.checkDraft(v, b);
	},

	reviewAndApply(f, x, n, connection, btn, msg, sync) {
		const v = f.values();
		msg.textContent = '';
		if (!n) { msg.textContent = _('Save and apply this connection first, then set up Smart Queues.'); return; }
		const netDirty = !connection || connectionChanged(v, connection);
		if (netDirty) { msg.textContent = _('Apply the connection changes first, then review Smart Queues.'); return; }
		const appliedOn = !!(x.owned && x.configuredEnabled && !x.drifted);
		const action = v.sqm === true ? (appliedOn ? 'update' : 'enable') : (appliedOn ? 'disable' : null);
		if (!action) { msg.textContent = _('No Smart Queue change to apply.'); return; }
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
			if (!res?.ok) { msg.textContent = (res?.blockers || [ res?.reason || _('The previous settings could not be restored.') ]).join(' '); return; }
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
			ownedQ = st.configured.queues.filter((q) => q.owned && q.enabled && (q.interface == iface || q.id == `ew_${n}`))[0];
		else
			ownedQ = uci.sections('sqm', 'queue').filter((q) => q.enabled == '1' && q['.name'] == `ew_${n}`)[0];
		if (ownedQ)
			throw new Error(_('Turn off the Smart Queue before removing this connection.'));
	},

	/* dashboard Traffic Prioritization card; v.haveSqm: config present */
	widget(v) {
		const have = this.have || v?.haveSqm === true;
		if (!have) return '';
		const st = this.status;
		let qs = st?.configured?.queues || [];
		if (!st)
			qs = (uci.sections('sqm', 'queue') || []).map((q) => ({ id: q['.name'], interface: q.interface, enabled: q.enabled == '1', download: q.download, upload: q.upload, owned: false, external: false, drifted: false }));
		const obs = st?.observed?.queues || [];
		const offload = st?.observed?.offload?.risk === true;
		const enabled = qs.filter((q) => q.enabled);
		const anyExternal = enabled.some((q) => q.external);
		const anyDrift = qs.some((q) => q.drifted);
		const allLive = enabled.length > 0 && enabled.every((q) => obs.filter((o) => o.id == q.id)[0]?.live === true);
		let state, lines = [];
		if (!qs.length) {
			state = _('Off');
			lines.push(_('Turn on Smart Queues to limit traffic and reduce delays when the line is busy.'));
		} else if (anyDrift) {
			state = _('Changed outside EasyWRT');
		} else if (anyExternal) {
			state = _('Managed outside EasyWRT');
		} else if (!enabled.length) {
			state = _('Off');
		} else if (!st) {
			state = _('Configured');
			lines.push(_('Live queue status is unavailable.'));
		} else if (!allLive) {
			state = _('Queue not found');
		} else {
			state = _('Running');
		}
		enabled.forEach((q) => lines.push(_('Smart Queues on %s: %s.').format(q.interface || '?', rateLine(q))));
		if (anyDrift) lines.push(_('The saved queue changed outside EasyWRT.'));
		else if (anyExternal) lines.push(_('This queue is managed outside EasyWRT.'));
		else if (st && enabled.length && allLive) {
			const noTraffic = enabled.every((q) => obs.filter((o) => o.id == q.id)[0]?.traffic !== true);
			lines.push(noTraffic ? _('The queue is running. No traffic observed yet.') : _('The queue is running.'));
		} else if (st && enabled.length && !allLive) {
			lines.push(_('Configured, but the live queue was not found.'));
		}
		if (offload) lines.push(_('Firewall offloading is on; some traffic may skip the queue.'));
		return E('section', { 'class': 'u-box u-console' }, [
			E('a', { 'class': 'u-kv u-wspeed-h', 'href': L.url('admin/settings/internet') }, [ E('span', {}, [ _('Traffic Prioritization') ]),
				E('span', {}, [ state, cui.icon('chevron-right') ]) ]),
			E('div', { 'class': 'u-wspeed-l' }, lines.map((t) => E('div', {}, [ t ])))
		]);
	},

	dashboardWidget(v) {
		return this.widget(v);
	}
});
