'use strict';
'require baseclass';
'require dom';
'require rpc';
'require poll';
'require ui';
'require cortex.data as data';
'require cortex.chart as chart';
'require cortex.recognition as recognition';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

/*
 * Internet latency (package cortex-latency, rpcd object cortex.latency),
 * as UniFi shows it under the throughput chart: one row per target
 * (Google, Microsoft and Cloudflare by default) with its favicon, the
 * current latency coloured good / fair / poor, a sparkline of the last
 * hour or day (cortex/chart.js: hover, touch and arrow keys) and, on
 * hover or expand, average, jitter, loss and how it was measured.
 *
 * - widget({ open }): the dashboard's console row (each target's icon and
 *   current latency) and the full section, which open() shows in a
 *   drawer; its pencil opens the editor in a dialog;
 * - settings(set, status): Settings › Internet: probe interval and the
 *   same editor inline.
 *
 * The router measures (ICMP echo, or the TCP handshake to port 443 for
 * hosts that drop ICMP) and fetches the favicons; the browser only gets
 * them as data: URIs of checked images, so it never contacts the target
 * sites. Saving applies at once (nothing here can cut the router off).
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.latency', method: 'status', expect: { '': {} } });
const callHistory = rpc.declare({ object: 'cortex.latency', method: 'history', params: [ 'target', 'range' ], expect: { '': {} } });
const callIcons = rpc.declare({ object: 'cortex.latency', method: 'icons', params: [ 'targets' ], expect: { 'icons': {} } });
const callSet = rpc.declare({ object: 'cortex.latency', method: 'set_targets', params: [ 'targets', 'interval', 'enabled' ], expect: { '': {} } });
const callRefresh = rpc.declare({ object: 'cortex.latency', method: 'refresh_icon', params: [ 'target' ], expect: { '': {} } });

/* UniFi-like thresholds: latency in ms, then loss in percent can only make it worse */
const GOOD = 50, FAIR = 150;
const LEVEL = { good: _('Good'), fair: _('Fair'), poor: _('Poor'), none: _('No data') };
/* The router's choices (cortex-latency latency.uc, sent in cortex.latency
 * status); these are only for a router that does not send them yet, and
 * the cortex-latency tests check they are the same. */
const FALLBACK = { intervals: [ 30, 60, 120, 300 ], interval: 60, max: 6, tcp_port: 443 };
let known = FALLBACK;
const finite = (v) => typeof v == 'number' && Number.isFinite(v) ? v : null;
const finitePos = (v, max) => { const n = finite(+v); return n != null && n > 0 && (!max || n <= max) ? n : null; };

function cleanTarget(t) {
	if (!t || typeof t != 'object' || Array.isArray(t) || typeof t.id != 'string' || !t.id || typeof t.host != 'string' || !t.host)
		return null;

	const spark = Array.isArray(t.spark) ? t.spark.filter((p) => Array.isArray(p) && p.length >= 2 && finite(+p[0]) != null && (p[1] == null || finite(+p[1]) != null)).map((p) => [ +p[0], p[1] == null ? null : +p[1] ]) : [];
	const icon = t.icon && typeof t.icon == 'object' && !Array.isArray(t.icon) ? {
		state: [ 'ok', 'pending', 'failed', 'none' ].includes(t.icon.state) ? t.icon.state : 'none',
		mtime: finite(t.icon.mtime), type: typeof t.icon.type == 'string' ? t.icon.type : null,
		error: typeof t.icon.error == 'string' ? t.icon.error : null, stale: t.icon.stale === true
	} : { state: 'none' };

	return {
		...t, id: t.id, host: t.host, name: typeof t.name == 'string' && t.name.trim() ? t.name : t.host,
		enabled: t.enabled !== false && t.enabled !== '0' && t.enabled !== 0, method: [ 'auto', 'icmp', 'tcp' ].includes(t.method) ? t.method : 'auto',
		current: finite(t.current), avg: finite(t.avg), min: finite(t.min), max: finite(t.max), jitter: finite(t.jitter), loss: finite(t.loss),
		samples: finite(+t.samples) ?? 0, address: typeof t.address == 'string' ? t.address : null,
		probe: [ 'icmp', 'tcp' ].includes(t.probe) ? t.probe : null, error: typeof t.error == 'string' ? t.error : null,
		last: finite(t.last), spark, icon
	};
}

/* keep only the shape the widgets and editor expect; null when this is not a status */
function cleanStatus(st) {
	if (!st || typeof st != 'object' || Array.isArray(st) || !Array.isArray(st.targets))
		return null;

	const intervals = Array.isArray(st.intervals) ? st.intervals.map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
	const list = intervals.length ? intervals : FALLBACK.intervals;
	const interval = finitePos(st.interval) != null && list.includes(+st.interval) ? +st.interval : FALLBACK.interval;
	const defaults = Array.isArray(st.defaults) ? st.defaults.map(cleanTarget).filter((t) => t && t.id && t.host) : [];

	const flag = (v) => v === true || v === '1' || v === 1;

	return {
		...st, running: flag(st.running), enabled: flag(st.enabled),
		updated: finite(st.updated), interval, intervals: list,
		max: Math.max(1, Math.min(FALLBACK.max, finitePos(st.max) ?? FALLBACK.max)),
		tcp_port: finitePos(st.tcp_port, 65535) ?? FALLBACK.tcp_port,
		defaults, targets: st.targets.map(cleanTarget).filter(Boolean)
	};
}

/* the last status's choices, with the fallbacks for what it leaves out */
function learn(st) {
	if (st)
		known = { intervals: st.intervals?.length ? st.intervals : FALLBACK.intervals,
			interval: st.interval || FALLBACK.interval, max: st.max || FALLBACK.max, tcp_port: st.tcp_port || FALLBACK.tcp_port };

	return st;
}
const methodLong = (m) => m == 'tcp' ? _('TCP handshake to port %d (the host does not answer ping)').format(known.tcp_port) :
	m == 'icmp' ? _('ICMP echo (ping)') : m;
const methodChoice = (m) => m == 'tcp' ? _('Connection test (TCP %d)').format(known.tcp_port) :
	m == 'icmp' ? _('Ping') : _('Automatic (recommended)');
/* the letter avatars' colours: the theme's */
const PALETTE = [ 'var(--u-blue)', 'var(--u-green)', 'var(--u-orange)', '#a354e3', '#44c6fd', 'var(--u-red)' ];
/* favicons being fetched: look again every ms, at most tries times */
const ICON_POLL = { ms: 2000, tries: 20 };

function level(t) {
	t = t && typeof t == 'object' ? t : {};

	if (t.current == null)
		return t.samples ? 'poor' : 'none';

	let l = t.current <= GOOD ? 'good' : t.current <= FAIR ? 'fair' : 'poor';

	if (t.loss >= 10) l = 'poor';
	else if (t.loss >= 2 && l == 'good') l = 'fair';

	return l;
}

const ms = (v) => data.fmtMs(v);
const num = (v) => v == null ? '-' : String(v < 10 ? (+v).toFixed(1) : Math.round(v));
const pct = (v) => v == null ? '-' : `${v > 0 && v < 10 ? (+v).toFixed(1) : Math.round(v)}%`;

const ago = (t) => data.ago(t, '-');

/* ---- favicons: data: URIs, cached by modification time ---- */

const icons = {};	/* id -> { uri, mtime, host } */
const providers = new Map([
	[ 'google.com', 'Google' ], [ '8.8.8.8', 'Google' ], [ '8.8.4.4', 'Google' ],
	[ 'cloudflare.com', 'Cloudflare' ], [ '1.1.1.1', 'Cloudflare' ], [ '1.0.0.1', 'Cloudflare' ],
	[ 'microsoft.com', 'Microsoft' ]
]);

const iconState = (t) => providers.has(t.host) ? 'bundled' : t.icon?.state;

function syncIcons(targets) {
	if (!Array.isArray(targets))
		return Promise.resolve();

	const want = targets.filter((t) => t && iconState(t) == 'ok' && (icons[t.id]?.mtime != t.icon.mtime || icons[t.id]?.host != t.host));

	targets.forEach((t) => { if (t && icons[t.id] && icons[t.id].host != t.host) delete icons[t.id]; });

	if (!want.length)
		return Promise.resolve();

	return callIcons(want.map((t) => t.id)).then((r) => {
		want.forEach((t) => {
			const got = r && typeof r == 'object' ? r[t.id] : null;

			if (got && typeof got.uri == 'string' && got.uri.indexOf('data:image/') == 0)
				icons[t.id] = { uri: got.uri, mtime: got.mtime, host: t.host };
		});
	}).catch(() => {});
}

function hue(s) {
	let h = 0;

	for (let i = 0; i < s.length; i++)
		h = (h * 31 + s.charCodeAt(i)) >>> 0;

	return PALETTE[h % PALETTE.length];
}

/* Match the actual target, never its editable display name. */
function avatar(t) {
	t = t && typeof t == 'object' ? t : {};
	const provider = providers.get(t.host);
	if (provider)
		return E('span', { 'class': 'u-lat-ico' }, [ recognition.app(provider, 16) ]);

	const c = icons[t.id];
	const busy = t.icon?.state == 'pending';

	if (c?.uri && c.host == t.host)
		return E('span', { 'class': `u-lat-ico${busy ? ' busy' : ''}` }, [ E('img', { 'src': c.uri, 'alt': '', 'width': '16', 'height': '16', 'decoding': 'async' }) ]);

	const name = String(t.name || t.host || '?').trim();

	return E('span', { 'class': `u-lat-ico u-lat-letter${busy ? ' busy' : ''}`, 'style': `--u-lat-hue:${hue(String(t.host || name))}`, 'aria-hidden': 'true' },
		[ (Array.from(name)[0] || '?').toUpperCase() ]);
}

/* ---- validation (the router checks again) ---- */

/* an IPv4 address (data.IP4) without leading zeros, as the router's valid_host() takes it */
const ip4 = (h) => data.IP4.test(h) && !/(^|\.)0[0-9]/.test(h);

function vName(v) {
	if (!v) return _('Enter a name.');
	if (Array.from(v).length > 32) return _('Use at most 32 characters.');
	if (/[\u0000-\u001f\u007f<>]/.test(v)) return _('Use letters, digits and punctuation, without < or >.');

	return null;
}

function vHost(v) {
	const h = (v || '').trim().toLowerCase().replace(/\.$/, '');

	if (!h) return _('Enter a host name or IP address.');
	if (/^[a-z][a-z0-9+.-]*:\/\//.test(h) || /[\/?#@\s]/.test(h))
		return _('Enter just the host, like example.com: no http://, path or spaces.');
	if (/^[^:]+:\d+$/.test(h)) return _('Leave out the port: TCP probes always use port %d.').format(known.tcp_port);
	if (h.length > 253) return _('This name is too long.');

	if (/^[\d.]+$/.test(h))
		return ip4(h) ? null : _('Enter a valid IPv4 address.');

	if (h.indexOf(':') >= 0)
		return data.isIp6(h) ? null : _('Enter a valid IPv6 address.');

	const labels = h.split('.');

	if (labels.length < 2) return _('Enter a full name, like example.com.');
	if (!labels.every((l) => data.HOSTNAME.test(l)) || /^\d+$/.test(labels[labels.length - 1]))
		return _('Use letters, digits, dots and hyphens only.');

	return null;
}

/* ---------------------------------------------------------------------
 * editor: rename, change host, add / remove (at most st.max), reset
 * ------------------------------------------------------------------ */

const Editor = baseclass.extend({
	/* st: status; o: { onSaved(result), interval: true (also edit the interval) } */
	__init__(st, o) {
		this.o = o || {};
		this.st = st && typeof st == 'object' ? st : {};
		this.max = learn(this.st).max || known.max;
		this.rows = (Array.isArray(this.st.targets) ? this.st.targets : []).filter((t) => t && typeof t == 'object')
			.map((t) => ({ id: t.id, name: t.name, host: t.host, enabled: t.enabled !== false, method: t.method || 'auto', saved: t }));
		this.list = E('div');
		this.msg = E('div', { 'class': 'u-lat-emsg', 'role': 'status', 'aria-live': 'polite' });
		this.addBtn = E('button', { 'type': 'button', 'class': 'btn u-lat-add', 'click': () => this.add() }, [ data.icon('plus'), _('Add Target') ]);
		this.resetBtn = E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.reset() }, [ _('Reset to Defaults') ]);

		if (this.o.interval) {
			this.interval = E('select', { 'class': 'cbi-input-select', 'id': 'u-lat-int' },
				known.intervals.map((s) => E('option', { 'value': String(s), 'selected': s == known.interval ? '' : null },
					[ s < 60 ? _('Every %d seconds').format(s) : s == 60 ? _('Every minute') : _('Every %d minutes').format(s / 60) ])));
		}

		this.enabled = E('input', { 'type': 'checkbox', 'checked': st.enabled ? '' : null });
		if (this.o.readonly) {
			this.enabled.disabled = true;
			if (this.interval) this.interval.disabled = true;
		}
		this.node = E('div', { 'class': 'u-lat-ed' }, [
			E('label', { 'class': 'u-lat-eint' }, [ this.enabled, _('Enable periodic latency probes') ]),
			this.interval ? E('div', { 'class': 'u-lat-eint' }, [ E('label', { 'for': 'u-lat-int' }, [ _('Measure') ]), this.interval ]) : '',
			this.list,
			this.o.readonly ? '' : E('div', { 'class': 'u-lat-ebar' }, [ this.addBtn, this.resetBtn ]),
			this.msg
		]);

		this.draw();
	},

	draw(focus) {
		dom.content(this.list, this.rows.length ? this.rows.map((r, i) => this.row(r, i)) :
			E('div', { 'class': 'u-sempty' }, [ _('No targets. Add one, or reset to the defaults.') ]));

		if (this.o.readonly)
			this.list.querySelectorAll('input, select, textarea, button').forEach((el) => { el.disabled = true; });
		this.addBtn.disabled = !!this.o.readonly || this.rows.length >= this.max;
		this.addBtn.title = this.rows.length >= this.max ? _('At most %d targets').format(this.max) : '';

		if (focus)
			(this.list.querySelector(focus) || this.addBtn).focus();
	},

	row(r, i) {
		const uid = `u-lat-e${i}`;
		const field = (key, label, ph, check) => {
			const err = E('div', { 'class': 'u-ferr', 'id': `${uid}-${key}-err` });
			const inp = E('input', {
				'type': 'text', 'class': 'cbi-input-text', 'id': `${uid}-${key}`, 'value': r[key] || '', 'placeholder': ph,
				'autocomplete': 'off', 'autocapitalize': 'off', 'spellcheck': 'false', 'maxlength': key == 'name' ? '64' : '253',
				'aria-describedby': `${uid}-${key}-err`,
				'input': () => { r[key] = inp.value; this.mark(inp, err, null); },
				'blur': () => { if (inp.value.trim()) this.mark(inp, err, check(inp.value.trim())); }
			});

			r[`${key}El`] = [ inp, err ];

			return E('div', { 'class': `u-lat-ef u-lat-ef-${key}` }, [ E('label', { 'for': inp.id }, [ label ]), inp, err ]);
		};
		const on = E('input', { 'type': 'checkbox', 'id': `${uid}-on`, 'checked': r.enabled ? '' : null, 'change': (ev) => { r.enabled = ev.target.checked; } });
		const saved = r.saved && r.saved.host == (r.host || '').trim().toLowerCase();
		const method = E('select', { 'class': 'cbi-input-select', 'id': `${uid}-method`, 'change': (ev) => { r.method = ev.target.value; } },
			[ 'auto', 'icmp', 'tcp' ].map((m) => E('option', { 'value': m, 'selected': (r.method || 'auto') == m ? '' : null }, [ methodChoice(m) ])));
		const adv = E('details', { 'class': 'u-lat-adv', 'open': r.adv ? '' : null }, [
			E('summary', {}, [ _('Advanced') ]),
			E('div', { 'class': 'u-lat-advb' }, [
				E('label', { 'for': method.id }, [ _('Method') ]),
				method,
				E('p', {}, [ _('Change this only if the host ignores ping; Connection test uses TCP port %d.').format(known.tcp_port) ])
			])
		]);
		adv.addEventListener('toggle', () => { r.adv = adv.open; });

		return E('div', { 'class': 'u-lat-erow', 'role': 'group', 'aria-label': _('Target %d').format(i + 1) }, [
			avatar(r.saved && saved ? r.saved : { id: r.id || `new${i}`, name: r.name, host: r.host }),
			field('name', _('Name'), _('Name'), vName),
			field('host', _('Host'), 'example.com', vHost),
			E('label', { 'class': 'u-fcheck u-lat-eon', 'for': on.id }, [ on, E('span', {}, [ _('Show') ]) ]),
			this.o.readonly ? '' : E('div', { 'class': 'u-lat-eacts' }, [
				saved && !providers.has(r.saved.host) ? E('button', { 'type': 'button', 'class': 'u-iconbtn u-lat-ebtn', 'aria-label': _('Fetch the icon of %s again').format(r.saved.host),
					'data-tip': _('Fetch icon again'), 'click': (ev) => this.refreshIcon(r, ev.currentTarget) }, [ data.icon('refresh-cw') ]) : '',
				E('button', { 'type': 'button', 'class': 'u-iconbtn u-lat-ebtn', 'aria-label': _('Remove %s').format(r.name || r.host || _('this target')),
					'data-tip': _('Remove'), 'click': () => { this.rows.splice(i, 1); this.draw('.u-lat-erow:last-child input'); } }, [ data.icon('trash-2') ])
			]),
			adv
		]);
	},

	mark(inp, err, msg) {
		dom.content(err, msg || '');
		inp.toggleAttribute('aria-invalid', !!msg);
		inp.closest('.u-lat-ef')?.classList.toggle('u-invalid', !!msg);
	},

	add() {
		if (this.o.readonly || this.rows.length >= this.max)
			return;

		this.rows.push({ name: '', host: '', enabled: true, method: 'auto' });
		this.draw('.u-lat-erow:last-child input');
	},

	reset() {
		if (this.o.readonly) return;
		const byHost = {};

		this.rows.forEach((r) => { if (r.saved) byHost[r.saved.host] = r.saved; });
		this.rows = (Array.isArray(this.st.defaults) ? this.st.defaults : []).filter((d) => d && typeof d == 'object')
			.map((d) => ({ id: d.id, name: d.name, host: d.host, enabled: true, method: d.method || 'auto', saved: byHost[d.host] }));
		this.draw('.u-lat-erow input');
		this.say(_('Defaults restored. Save to keep them.'));
	},

	refreshIcon(r, btn) {
		if (this.o.readonly) return Promise.resolve();
		btn.disabled = true;

		return callRefresh(r.id).then((res) => {
			if (!res?.ok) throw new Error(res?.error || _('The router refused.'));

			this.say(_('Fetching the icon of %s…').format(r.saved.host));
			this.o.onSaved?.({ ok: true, fetching: [ r.id ] });
		}).catch((e) => this.say(e.message, true)).finally(() => { btn.disabled = false; });
	},

	say(text, bad) {
		dom.content(this.msg, text || '');
		this.msg.className = `u-lat-emsg${bad ? ' u-bad' : text ? ' u-ok' : ''}`;
	},

	validate() {
		let first = null;
		const seen = {};

		this.rows.forEach((r) => {
			[ [ 'name', vName ], [ 'host', vHost ] ].forEach(([ k, fn ]) => {
				const [ inp, err ] = r[`${k}El`];
				let m = fn((inp.value || '').trim());

				if (!m && k == 'host') {
					const h = inp.value.trim().toLowerCase().replace(/\.$/, '');

					if (seen[h]) m = _('This host is already in the list.');
					seen[h] = true;
				}

				this.mark(inp, err, m);

				if (m && !first) first = inp;
			});
		});

		if (first) first.focus();

		return !first;
	},

	/* resolves to the router's answer; marks fields it refused */
	save() {
		if (this.o.readonly) return Promise.resolve();
		this.say('');

		if (!this.validate())
			return Promise.reject(new Error(_('Check the highlighted fields.')));

		const list = this.rows.map((r) => ({ id: r.id || undefined, name: r.name.trim(), host: r.host.trim().toLowerCase().replace(/\.$/, ''),
			enabled: !!r.enabled, method: r.method || 'auto' }));

		return callSet(list, this.interval ? +this.interval.value : undefined, this.enabled.checked).then((res) => {
			if (!res?.ok) {
				const r = this.rows[res?.index];
				const el = r?.[`${res?.field}El`];

				if (el) {
					this.mark(el[0], el[1], res.error);
					el[0].focus();
				}

				throw new Error(res?.error || _('The router refused the change.'));
			}

			/* new ids and hosts from the router */
			this.rows = (Array.isArray(res.targets) ? res.targets : []).map((t, i) => Object.assign({}, t, { saved: Object.assign({}, this.rows[i]?.saved || {}, t) }));
			this.draw();
			this.say(res.fetching?.length ? _('Saved. Fetching icons…') : _('Saved.'));
			this.o.onSaved?.(res);

			return res;
		});
	}
});

/* ---------------------------------------------------------------------
 * dashboard widget
 * ------------------------------------------------------------------ */

const Widget = baseclass.extend({
	__init__(o) {
		this.o = o || {};
		/* D05: UniFi's console row under Throughput; it opens the full section */
		this.bar = E('button', { 'type': 'button', 'class': 'u-dlat', 'hidden': '', 'click': () => this.o.open?.() });

		this.range = data.store('cortex.lat.range') == '24h' ? '24h' : '1h';
		this.open = {};
		this.rows = {};
		this.hist = {};
		this.st = null;
		this.fast = 0;

		this.list = E('div', { 'class': 'u-lat-list', 'role': 'list', 'aria-label': _('Internet latency') });
		this.capBox = E('div', { 'class': 'u-cap u-cap-sm', 'role': 'group', 'aria-label': _('Time range') });
		this.node = E('section', { 'class': 'u-box u-widget u-lat', 'hidden': '' }, [
			E('header', { 'class': 'u-widget-h u-lat-h' }, [
				E('span', {}, [ _('Internet Latency') ]),
				E('div', { 'class': 'u-lat-tools' }, [
					this.capBox,
					E('button', { 'type': 'button', 'class': 'u-iconbtn u-lat-edit', 'aria-label': _('Edit latency targets'), 'data-tip': _('Edit'),
						'click': () => this.edit() }, [ data.icon('pencil') ])
				])
			]),
			this.list
		]);
		this.drawCap();
	},

	drawCap() {
		dom.content(this.capBox, [ [ '1h', '1H' ], [ '24h', '24H' ] ].map(([ id, label ]) => E('button', {
			'type': 'button', 'class': id == this.range ? 'active' : '', 'aria-pressed': String(id == this.range),
			'aria-label': id == '1h' ? _('Last hour') : _('Last 24 hours'),
			'click': () => {
				this.range = id;
				data.store('cortex.lat.range', id);
				this.drawCap();
				this.loadHist().then(() => this.draw());
			}
		}, [ label ])));
	},

	/* resolves true once the object answered; the section stays hidden without it */
	load() {
		return this.refresh().then((ok) => {
			if (ok)
				poll.add(() => (this.node.isConnected || this.bar.isConnected) ? this.refresh() : Promise.resolve(), 30);

			return ok;
		});
	},

	refresh() {
		return callStatus().then(cleanStatus).then((st) => {
			if (!st)
				return false;

			learn(st);
			this.st = st;
			this.node.hidden = this.bar.hidden = false;

			return syncIcons(st.targets).then(() => this.range == '24h' ? this.loadHist() : null).then(() => {
				this.draw();

				/* favicons being fetched: look again soon */
				window.clearTimeout(this.timer);

				if (st.targets.some((t) => iconState(t) == 'pending') && this.fast++ < ICON_POLL.tries)
					this.timer = window.setTimeout(() => this.refresh(), ICON_POLL.ms);
				else
					this.fast = 0;

				return true;
			});
		}).catch(() => false);
	},

	/* 24 h: five-minute points from the history call, refreshed at most every 5 minutes */
	loadHist(force) {
		const ts = (this.st?.targets || []).filter((t) => t.enabled);

		return Promise.all(ts.map((t) => {
			const h = this.hist[t.id];

			if (!force && h && h.host == t.host && Date.now() - h.at < 300000)
				return null;

			return callHistory(t.id, '24h').then((r) => {
				const pts = Array.isArray(r?.points) ? r.points.filter((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(+p[0])) : [];

				this.hist[t.id] = { host: t.host, at: Date.now(), points: pts };
			}).catch(() => {});
		}));
	},

	points(t) {
		const pts = this.range == '24h' ? (this.hist[t.id]?.host == t.host ? this.hist[t.id].points : []) : t.spark;

		return (Array.isArray(pts) ? pts : []).map((p) => [ p[0], p[1] ]);
	},

	draw() {
		const st = this.st;
		const ts = st.targets.filter((t) => t.enabled);

		/* the name says each target and its value (an aria-label would hide them) */
		dom.content(this.bar, !st.enabled ? [ E('span', { 'class': 'u-dlat-t' }, [ _('Latency monitoring is off') ]) ] :
			[ data.icon('globe'), E('span', { 'class': 'u-cx-sr' }, [ _('Internet Latency') ]), ...(ts.length ? ts.slice(0, 3).map((t) => E('span', { 'class': `u-dlat-t ${level(t)}`,
			'data-tip': `${t.name} · ${LEVEL[level(t)]}` }, [ avatar(t), E('span', { 'class': 'u-cx-sr' }, [ `${t.name}:` ]), t.current != null ? ms(t.current) : '-' ])) : [ _('No latency targets') ]) ]);

		if (!ts.length) {
			dom.content(this.list, E('div', { 'class': 'u-empty sm' }, [ data.icon('activity'), E('strong', {}, [ _('No latency targets') ]),
				E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.edit() }, [ _('Add targets') ]) ]));
			this.rows = {};
			return;
		}

		/* rows are kept across polls (open details, chart tooltip, focus) */
		const keep = {};

		ts.forEach((t) => { keep[t.id] = this.row(t); });
		Object.keys(this.rows).forEach((id) => { if (!keep[id]) delete this.rows[id]; });

		const nodes = ts.map((t) => keep[t.id].node);

		if (!st.running) {
			if (!this.note || this.wasEnabled !== st.enabled) {
				this.wasEnabled = st.enabled;
				this.note = E('div', { 'class': 'u-lat-note' }, [ data.icon('triangle-alert'), st.enabled
					? _('The latency monitor is not running: values may be old.')
					: _('Periodic latency probes are off. Edit targets to enable them.') ]);
			}
			nodes.push(this.note);
		}

		if (nodes.some((n, i) => this.list.children[i] !== n) || this.list.children.length != nodes.length)
			dom.content(this.list, nodes);
	},

	row(t) {
		let r = this.rows[t.id];
		const lv = level(t);

		if (!r || r.host != t.host) {
			const det = E('div', { 'class': 'u-lat-det', 'id': `u-lat-d-${t.id}`, 'hidden': '' });
			const c = chart.create({ title: _('Latency to %s').format(t.name), height: 32, pad: 2, fmt: ms,
				series: [ { label: _('Latency'), cls: 'lat' } ], time: data.DATETIME });

			c.node.classList.add('u-cx-spark');

			r = this.rows[t.id] = {
				host: t.host, chart: c, det,
				ico: E('span'),
				name: E('strong', {}),
				sub: E('span', { 'class': 'u-lat-sub' }),
				val: E('span', { 'class': 'u-lat-val' }),
				spark: E('div', { 'class': 'u-lat-spark' }),
				btn: E('button', { 'type': 'button', 'class': 'u-iconbtn u-lat-more', 'aria-expanded': 'false', 'aria-controls': det.id,
					'click': () => this.toggle(t.id) }, [ data.icon('chevron-down') ])
			};
			r.node = E('div', { 'class': 'u-lat-row', 'role': 'listitem' }, [
				E('div', { 'class': 'u-lat-id' }, [ r.ico, E('div', { 'class': 'u-lat-name' }, [ r.name, r.sub ]) ]),
				r.spark, r.val, r.btn, det
			]);
		}

		r.node.className = `u-lat-row ${lv}${this.open[t.id] ? ' open' : ''}`;
		r.btn.setAttribute('aria-expanded', String(!!this.open[t.id]));
		r.det.hidden = !this.open[t.id];
		dom.content(r.ico, avatar(t));
		dom.content(r.name, [ t.name ]);
		dom.content(r.sub, [ E('span', { 'class': 'u-lat-host' }, [ t.host ]) ]);

		const idle = !this.st.enabled;
		const tip = t.current != null || t.samples ?
			_('Avg %s · Jitter %s · Loss %s').format(ms(t.avg), ms(t.jitter), pct(t.loss)) :
			idle ? _('Periodic latency probes are off') : _('Waiting for the first measurement');

		r.val.setAttribute('data-tip', tip);
		dom.content(r.val, [
			E('strong', { 'aria-hidden': 'true' }, [ t.current != null ? num(t.current) : '-' ]),
			E('span', { 'aria-hidden': 'true' }, [ t.current != null ? ' ms' : '' ]),
			E('span', { 'class': 'u-cx-sr' }, [ `${t.name}: ${t.current != null ? ms(t.current) : idle ? _('Off') : _('no answer')}, ${LEVEL[lv]}. ${tip}.` ])
		]);
		r.btn.setAttribute('aria-label', _('Details for %s').format(t.name));

		/* sparkline */
		const pts = this.points(t);

		if (pts.filter((p) => p[1] != null).length >= 2) {
			r.chart.update({ times: pts.map((p) => p[0] * 1000), values: [ pts.map((p) => p[1]) ], labels: [] });

			if (r.spark.firstChild !== r.chart.node)
				dom.content(r.spark, r.chart.node);
		}
		else
			dom.content(r.spark, E('span', { 'class': 'u-lat-wait' }, [ t.error && t.samples ? _('No answer') : idle ? _('Off') : _('Collecting…') ]));

		if (this.open[t.id])
			this.details(t, r);

		return r;
	},

	details(t, r) {
		const err = t.error && t.current == null ? E('div', { 'class': 'u-lat-err' }, [ t.error ]) : '';

		dom.content(r.det, [
			E('dl', { 'class': 'u-lat-kv' }, [
				[ _('Average (1 hour)'), ms(t.avg) ],
				[ _('Min / Max'), `${num(t.min)} / ${ms(t.max)}` ],
				[ _('Jitter'), ms(t.jitter) ],
				[ _('Packet Loss'), pct(t.loss) ],
				[ _('Status'), LEVEL[level(t)] ],
				[ _('Method used'), t.probe ? methodLong(t.probe) : '-' ],
				[ _('Address'), t.address || '-' ],
				[ _('Last Probe'), ago(t.last) ]
			].map(([ k, v ]) => E('div', {}, [ E('dt', {}, [ k ]), E('dd', {}, [ v ]) ]))),
			err
		]);
	},

	toggle(id) {
		const r = this.rows[id];
		const t = this.st.targets.filter((x) => x.id == id)[0];
		const on = !this.open[id];

		this.open[id] = on;
		r.btn.setAttribute('aria-expanded', String(on));
		r.node.classList.toggle('open', on);
		r.det.hidden = !on;

		if (on && t)
			this.details(t, r);
	},

	edit() {
		const ed = new Editor(this.st, { onSaved: () => { this.fast = 0; this.hist = {}; this.refresh(); } });
		const save = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important' }, [ _('Save') ]);
		let dlg = null;
		/* showModal focuses while the overlay is still fading in (visibility: hidden), so focus
		   never enters the dialog; Escape is heard on the document while this editor is open */
		const key = (ev) => {
			if (!dlg?.classList.contains('u-lat-modal') || !document.body.classList.contains('modal-overlay-active'))
				return document.removeEventListener('keydown', key, true);

			if (ev.key == 'Escape') {
				ev.preventDefault();
				ev.stopPropagation();
				cancel();
			}
		};
		const cancel = () => {
			document.removeEventListener('keydown', key, true);
			ui.hideModal();
			this.node.querySelector('.u-lat-edit')?.focus();
		};

		save.addEventListener('click', () => {
			save.disabled = true;
			ed.save().then(cancel, (e) => ed.say(e.message, true)).finally(() => { save.disabled = false; });
		});

		dlg = ui.showModal(_('Internet Latency Targets'), [
			E('p', { 'class': 'u-lat-intro' }, [ _('The router measures its latency to these hosts every minute. Enter a host name or IP address; up to %d targets.').format(ed.max) ]),
			ed.node,
			E('div', { 'class': 'button-row u-lat-mbar' }, [
				E('a', { 'href': `${L.url('admin/settings/internet')}#latency` }, [ _('More settings') ]),
				E('button', { 'type': 'button', 'class': 'btn', 'click': cancel }, [ _('Cancel') ]),
				save
			])
		], 'u-lat-modal');
		document.addEventListener('keydown', key, true);

		/* the first host field, once the overlay can take focus */
		const focus = (n) => getComputedStyle(dlg.parentNode).visibility == 'visible' || n > 60
			? ed.list.querySelector('input')?.focus() : requestAnimationFrame(() => focus(n + 1));

		focus(0);
	}
});

return baseclass.extend({
	widget: (o) => new Widget(o),
	status: () => callStatus().then(cleanStatus).then((s) => s ? learn(s) : null).catch(() => null),
	/* a target's history (raw: the caller handles errors) */
	history: (target, range) => callHistory(target, range),
	/* level(t) -> good, fair, poor or none; label(level) -> its word */
	fmt: { ms, pct, level, label: (l) => LEVEL[l] },
	/* the grades in ms: good up to GOOD, fair up to FAIR */
	GOOD, FAIR,

	/*
	 * Settings › Internet: interval and targets, applied at once.
	 * set: the cortex.set module (info, box helpers).
	 */
	settings(set, st, opts) {
		const readonly = !!opts?.readonly;
		st = cleanStatus(st) || cleanStatus({ targets: [], enabled: false });
		const wrap = E('div', {});
		let timer = null, tries = 0;
		const ed = new Editor(st, {
			interval: true,
			readonly,
			onSaved: () => { tries = 0; watch(); }
		});
		/* follow the icon fetch, then redraw the rows with the new favicons */
		const watch = () => {
			window.clearTimeout(timer);
			callStatus().then(cleanStatus).then((s) => {
				if (!s)
					return;

				learn(s);

				return syncIcons(s.targets).then(() => {
					ed.st = s;
					ed.rows.forEach((r) => { r.saved = s.targets.filter((t) => t.id == r.id)[0] || r.saved; });
					ed.draw();

					if (s.targets.some((t) => iconState(t) == 'pending') && tries++ < ICON_POLL.tries)
						timer = window.setTimeout(watch, ICON_POLL.ms);
					else {
						const bad = s.targets.filter((t) => iconState(t) == 'failed');

						ed.say(bad.length ? _('Saved. No icon found for %s: a letter is shown instead.').format(bad.map((t) => t.host).join(', ')) : _('Saved.'), false);
					}
				});
			}).catch(() => {});
		};
		const save = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Save') ]);

		save.addEventListener('click', () => {
			save.disabled = true;
			ed.save().catch((e) => ed.say(e.message, true)).finally(() => { save.disabled = false; });
		});

		syncIcons(st.targets).then(() => ed.draw());

		dom.content(wrap, [
			set.info(_('The dashboard shows the latency from this router to these hosts, below the throughput chart. Hosts that do not answer ping (ICMP) are measured by the time a TCP connection to port %d takes. The router fetches a site icon only when you request it. Saving applies these settings immediately.').format((learn(st), known.tcp_port))),
			ed.node,
			readonly ? '' : E('div', { 'class': 'u-sacts' }, [ save ])
		]);

		return wrap;
	}
});
