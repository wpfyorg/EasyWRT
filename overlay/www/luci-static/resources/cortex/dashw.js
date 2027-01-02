'use strict';
'require baseclass';
'require dom';
'require rpc';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.recognition as recognition';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

/*
 * Parts of view/cortex/dashboard.js, kept apart so the view stays small:
 * the widget cards (Top APs | Top Devices | Top Apps; AdGuard Home;
 * Application and WiFi technology rings; active channels; band, TX retries,
 * WiFi connectivity and AP density), the Dashboard Widgets
 * drawer, the throughput tooltip and the nlbwmon period. draw(v) and
 * customize(v) work on the view: v.snap, v.chanai, v.widgets.
 * Licensed to the public under the Apache License 2.0.
 */

const DEFAULT = [ 'aps', 'clients', 'apps', 'adguard', 'traffic', 'tech', 'channels', 'retries', 'connectivity', 'signal' ];
const engine = rpc.declare({ object: 'easywrt.protection', method: 'engine', params: ['summary'] });
const toggle = rpc.declare({ object: 'easywrt.protection', method: 'toggle', params: ['enabled'] });

function guardMark(home) {
	const svg = cui.svgEl('svg', { viewBox: '0 0 24 24', width: 22, height: 22, 'aria-hidden': 'true' });
	// AdGuard mark from Simple Icons 15.0.0, rendered locally.
	svg.appendChild(cui.svgEl('path', { fill: home ? '#469c63' : '#ce4545',
		d: home ? 'M12 0C8.249 0 3.725.861 0 2.755 0 6.845-.051 17.037 12 24 24.051 17.037 24 6.845 24 2.755 20.275.861 15.751 0 12 0zm-.106 15.429L6.857 9.612c.331-.239 1.75-1.143 2.794.042l2.187 2.588c.009-.001 5.801-5.948 5.815-5.938.246-.22.694-.503 1.204-.101l-6.963 9.226z' : 'M7 1H17L23 7V17L17 23H7L1 17V7Z' }));
	if (!home) svg.appendChild(cui.svgEl('path', { fill: 'none', stroke: 'white', 'stroke-width': 2, d: 'M6 12H18' }));
	return svg;
}

const widthOf = (htmode) => (/(\d+)$/.exec(htmode || '') || [])[1];
function activityModule(v) {
	if (v && v.dnsActivity) return v.dnsActivity;
	return typeof dnsActivity !== 'undefined' && dnsActivity ? dnsActivity : null;
}
const TOP = [ 'aps', 'clients', 'apps' ], WIFI = [ 'retries', 'connectivity', 'signal' ];
const RETRY = [ 35, 25, 20, 15, 10, 5, 0 ];
const GEN = [ [ 7, 'WiFi 7', 'var(--u-blue)' ], [ '6e', 'WiFi 6E', '#a354e3' ], [ 6, 'WiFi 6', 'var(--u-green)' ], [ 5, 'WiFi 5', '#44c6fd' ],
	[ 4, 'WiFi 4', 'var(--u-orange)' ], [ 0, _('Legacy'), 'var(--u-t4)' ] ];

/* Application card: the six largest, then the rest */
/* (the first and fourth are the theme's blue and green) */
const APP_COLOURS = [ 'var(--u-blue)', '#1d9bf0', '#56c3ff', 'var(--u-green)', '#b5d334', '#f5c524' ];
/* channels of the strip, by band label (data.BAND); a radio's width covers
   the aligned block around its primary (data.block5) */
const CHANNELS = {
	[data.BAND['2g']]: [ 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13 ],
	[data.BAND['5g']]: [ 36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165 ]
};

/* experience from the median signal of a group of clients (the grades
   of data.signalLevel, as on the Clients page) */
function experience(sig) {
	const l = data.signalLevel(sig);

	return l ? [ l.tone == 'bad' ? 'u-bad' : `u-d${l.tone}`, l.word ] : [ '', '-' ];
}

/* a ring of segments [ [ value, colour ], ... ] with a figure in the middle */
function donut(parts, figure, caption) {
	const R = 44, C = 2 * Math.PI * R, total = parts.reduce((n, p) => n + p[0], 0);
	const svg = cui.svgEl('svg', { 'viewBox': '0 0 100 100', 'class': 'u-donut-r', 'aria-hidden': 'true' });
	const gap = parts.filter((p) => p[0] > 0).length > 1 ? 1.2 : 0;
	let at = 0;

	svg.appendChild(cui.svgEl('circle', { 'cx': 50, 'cy': 50, 'r': R, 'class': 'u-donut-bg' }));
	parts.forEach(([ value, colour ]) => {
		const len = total ? value / total * C : 0;

		if (len > gap)
			svg.appendChild(cui.svgEl('circle', { 'cx': 50, 'cy': 50, 'r': R, 'stroke': colour,
				'stroke-dasharray': `${(len - gap).toFixed(2)} ${C.toFixed(2)}`, 'stroke-dashoffset': (-at).toFixed(2), 'transform': 'rotate(-90 50 50)' }));
		at += len;
	});

	return E('div', { 'class': 'u-donut' }, [ svg, E('div', { 'class': 'u-donut-c' }, [ E('strong', {}, [ figure ]), E('span', {}, [ caption ]) ]) ]);
}

/* WiFi generation of a client from the rate flags of its association */
function gen(c) {
	const s = c.wireless?.sta || {}, f = (k) => s.rx?.[k] || s.tx?.[k];

	return f('eht') ? 7 : f('he') ? (/^6/.test(c.wireless.iface?.radio?.band) ? '6e' : 6) : f('vht') ? 5 : f('ht') ? 4 : 0;
}

function box(title, body, extra, cls) {
	return E('section', { 'class': `u-box u-widget ${cls || ''}` }, [
		title ? E('header', { 'class': 'u-widget-h' }, [ E('span', {}, [].concat(title)), extra || '' ]) : ''
	].concat(body));
}

function docOf(v) {
	if (typeof document !== 'undefined') return document;
	if (typeof window !== 'undefined' && window.document) return window.document;
	return v?.document || null;
}

function clientIconKey(c) {
	return [ c.ident?.brand, c.ident?.alias?.icon, c.ident?.alias?.class, c.dev?.id, c.dev?.vid, c.vendor, c.model, c.kind, c.wireless ? 1 : 0 ].join('|');
}

function focusedTarget(doc, root) {
	const active = doc?.activeElement;
	if (!active || !root || !root.contains(active) || !active.getAttribute) return null;
	const mac = active.getAttribute('data-mac');
	if (mac) return { type: 'mac', value: mac };
	const mode = active.getAttribute('data-topdev-mode');
	return mode ? { type: 'mode', value: mode } : null;
}

function restoreFocus(doc, root, target) {
	if (!target || !doc || !root || typeof root.querySelectorAll !== 'function') return;
	const attr = target.type === 'mac' ? 'data-mac' : 'data-topdev-mode';
	const el = Array.from(root.querySelectorAll(`[${attr}]`)).find((x) => x.getAttribute(attr) === target.value);
	if (el && typeof el.focus === 'function') {
		el.focus({ preventScroll: true });
		return;
	}
	if (target.type !== 'mac') return;
	const card = root.closest ? root.closest('.u-dtop') : null;
	const fallback = (card && card.querySelector('[data-topdev-mode].active')) || root.querySelector('[data-topdev-mode].active');
	if (fallback && typeof fallback.focus === 'function') fallback.focus({ preventScroll: true });
}

return baseclass.extend({
	box: box,

	/*
	 * Start of the current bandwidth-monitor (nlbwmon) accounting period:
	 * the newest stored period, else derived from database_interval (a
	 * day of the month, or "YYYY-MM-DD/days"); null when neither is known.
	 */
	period(periods, interval) {
		const stored = (periods?.periods || []).slice().sort().reverse()[0];
		const now = new Date();
		let m;

		if (stored)
			return stored;

		if ((m = /^(-?\d+)$/.exec(String(interval || '')))) {
			const day = +m[1];
			const at = (y, mo) => day > 0 ? new Date(y, mo, day) : new Date(y, mo + 1, day + 1);
			let d = at(now.getFullYear(), now.getMonth());

			if (d > now)
				d = at(now.getFullYear(), now.getMonth() - 1);

			return d.getTime();
		}

		if ((m = /^(\d{4})-(\d\d)-(\d\d)\/(\d+)$/.exec(String(interval || '')))) {
			const base = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
			const step = +m[4] * 86400000;

			return base + Math.floor((now.getTime() - base) / step) * step;
		}

		return null;
	},

	/* the throughput chart's tooltip: average and peak per series */
	tooltip(date, d, i, hidden) {
		const time = d.times[i], start = d.times[i - 1] ?? (time - (d.times[i + 1] - time));
		const rows = [];
		const series = [ [ _('Avg. Download'), _('Peak Download'), 'down' ], [ _('Avg. Upload'), _('Peak Upload'), 'up' ] ];
		series.forEach(([ average, peak, cls ], k) => {
			if (!hidden.has(k)) {
				for (const [ label, samples ] of [ [ average, d.detail.avg ], [ peak, d.detail.peak ] ]) {
					const value = samples[k]?.[i];
					rows.push({ label, value: value == null ? '—' : data.fmtRate(value), cls });
				}
			}
		});
		const l = hidden.has(2) ? null : d.detail.lat?.[i];
		const ms = (v) => data.fmtMs(v, '—');
		[ [ _('Avg. Latency'), ms(l?.[0]) ], [ _('Min. Latency'), ms(l?.[1]) ], [ _('Max. Latency'), ms(l?.[2]) ],
			[ _('Packet Loss'), l?.[3] == null ? '—' : `${+l[3].toFixed(1)}%` ] ].forEach(([ label, value ]) => rows.push({ label, value, cls: l ? 'lat' : '' }));
		const title = time == null ? '' : Number.isFinite(start) && date.formatRange ? date.formatRange(start, time) : date.format(time);
		return { title, rows };
	},

	/* The widget cards, in the stored order; each shows its real
	   data or the reference empty state (no AP/client telemetry invented). */
	draw(v) {
		const s = v.snap;
		const on = this.layout(v);
		const wclients = s.clients.filter((c) => c.online && c.wireless);
		const radios = s.radios.filter((r) => !r.disabled);
		const N = this.names(v);
		const W = {
			adguard: () => {
				const state = v.guardState ||= {};
				// Share in-flight reads and cache failures across dashboard redraws.
				if (!state.busy && Date.now() >= (state.next || 0)) {
					state.busy = true;
					engine(true).catch(() => null).then(info => {
						state.info = info;
						state.next = Date.now() + 60000;
						state.busy = false;
						this.draw(v);
					});
				}
				const act = activityModule(v);
				return this.guardCard(v.activity, state, () => this.draw(v), v.protectionWritable !== false,
					{ dnsActivity: act, activityLink: v.activityRoute !== false && !!act });
			},
			/* Application: traffic per application this period (nlbwmon) */
			traffic: () => {
				const apps = v.apps || [], top = apps.slice(0, 6);
				const total = apps.reduce((n, a) => n + a.bytes, 0), rest = total - top.reduce((n, a) => n + a.bytes, 0);
				const parts = top.map((a, i) => [ a.bytes, APP_COLOURS[i] ]).concat(rest > 0 ? [ [ rest, 'var(--u-t4)' ] ] : []);
				const more = E('a', { 'href': L.url('admin/insights'), 'aria-label': _('All protocols') }, [ cui.icon('chevron-right') ]);

				return box(null, apps.length ? E('div', { 'class': 'u-dring' }, [ donut(parts, data.fmtBytes(total), _('Total Traffic')),
					E('table', { 'class': 'u-dring-t' }, [
						E('tr', {}, [ E('th', {}, [ N.traffic ]), E('th', {}, [ _('Down') ]), E('th', {}, [ _('Up') ]), E('th', { 'class': 'on' }, [ _('Traffic') ]), E('th', {}, [ more ]) ]),
						...top.map((a, i) => E('tr', {}, [
							E('td', {}, [ E('i', { 'style': `background:${APP_COLOURS[i]}` }), E('span', { 'class': 'u-dapp' }, [ (Array.from(a.name)[0] || '?').toUpperCase() ]), E('span', {}, [ a.name ]) ]),
							E('td', { 'class': 'u-down' }, [ data.fmtBytes(a.rx) ]), E('td', { 'class': 'u-up' }, [ data.fmtBytes(a.tx) ]),
							E('td', {}, [ data.fmtBytes(a.bytes) ]), E('td') ])) ]) ]) :
					E('div', { 'class': 'u-wempty sm' }, [ v.apps ? _('No protocol traffic yet') :
						(Array.isArray(v.nlbwMissing) && v.nlbwMissing.length) ? _('Traffic usage reporting is not installed') :
						(v.nlbwRun && v.nlbwRun.denied) ? _('Traffic accounting is not available for this account') :
						(v.nlbwRun && v.nlbwRun.absent) ? _('Traffic accounting is not installed') :
						(v.nlbwRun && v.nlbwRun.ok === false && v.nlbwRun.error && v.nlbwRun.error !== 'empty') ? _('Traffic accounting is unavailable') :
						_('No bandwidth monitor data yet') ]), null, 'u-w-half');
			},
			/* WiFi technology: clients per generation and band, their traffic, signal and number */
			tech: () => {
				const g = {};

				wclients.forEach((c) => {
					const k = gen(c), band = c.wireless.iface?.radio?.band || '';
					const e = g[`${k}|${band}`] ||= { k, band, n: 0, bytes: 0, sig: [] };

					e.n++;
					e.bytes += (c.rx_bytes || 0) + (c.tx_bytes || 0);
					if (c.signal != null) e.sig.push(c.signal);
				});

				const colour = (k) => (GEN.filter((x) => x[0] == k)[0] || GEN[GEN.length - 1])[2];
				const label = (k) => (GEN.filter((x) => x[0] == k)[0] || GEN[GEN.length - 1])[1];
				const rows = Object.values(g).sort((a, b) => b.bytes - a.bytes || b.n - a.n);
				const most = Math.max(1, ...rows.map((e) => e.bytes));
				const more = E('a', { 'href': L.url('admin/clients'), 'aria-label': _('All clients') }, [ cui.icon('chevron-right') ]);

				return box(null, rows.length ? E('div', { 'class': 'u-dring' }, [ donut(rows.map((e) => [ e.n, colour(e.k) ]), String(wclients.length), _('WiFi Clients')),
					E('table', { 'class': 'u-dring-t' }, [
						E('tr', {}, [ E('th', {}, [ _('Type') ]), E('th', { 'class': 'on' }, [ _('Activity') ]), E('th', {}, [ _('Experience') ]), E('th', {}, [ _('Clients') ]), E('th', {}, [ more ]) ]),
						...rows.map((e) => {
							const sig = e.sig.sort((a, b) => a - b)[e.sig.length >> 1];
							const [ cls, word ] = experience(sig);

							return E('tr', {}, [
								E('td', {}, [ E('i', { 'style': `background:${colour(e.k)}` }), E('span', {}, [ label(e.k) ]), E('span', { 'class': 'u-dring-b' }, [ e.band.replace(/\s*GHz/, ' GHz') ]) ]),
								E('td', { 'data-tip': data.fmtBytes(e.bytes) }, [ E('span', { 'class': 'u-bar' }, [ E('i', { 'style': `width:${Math.max(e.bytes ? 3 : 0, Math.round(e.bytes / most * 100))}%` }) ]) ]),
								E('td', { 'class': cls, 'data-tip': sig != null ? _('Median signal %d dBm').format(sig) : null }, [ word ]),
								E('td', {}, [ String(e.n) ]), E('td') ]);
						}) ]) ]) :
					E('div', { 'class': 'u-wempty sm' }, [ _('No WiFi Clients') ]), null, 'u-w-half');
			},
			/* Active Channels: every channel of each band, the ones the radios use lit */
			channels: () => {
				const bands = Object.keys(CHANNELS).filter((b) => s.radios.some((r) => r.band == b));
				const lit = {};

				radios.forEach((r) => {
					const ai = (v.chanai?.radios || []).find((x) => x.name == r.name) || null;
					const ch = +(ai?.channel ?? r.channel) || 0, width = +(ai?.width || widthOf(r.htmode) || 20);
					const blk = r.band == data.BAND['5g'] ? data.block5(ch, width, v.chanai?.blocks_5g) : null;
					const tip = `${r.band} · ${_('Ch %d').format(ch)} · ${_('%d MHz').format(width)}${ai?.ext_busy != null ? ` · ${_('%d%% used by other networks').format(Math.round(ai.ext_busy * 100))}` : ''}`;

					if (!ch) return;
					(CHANNELS[r.band] || []).forEach((c) => {
						if (c == ch) lit[`${r.band}|${c}`] = [ 'p', tip ];
						else if (blk && c >= blk[0] && c <= blk[1]) lit[`${r.band}|${c}`] ||= [ 's', tip ];
					});
				});

				return box(null, bands.length ? E('div', { 'class': 'u-dchan', 'style': `grid-template-columns:${bands.map((b) => `${CHANNELS[b].length}fr`).join(' ')}` },
					bands.map((b) => E('div', {}, [ E('div', { 'class': 'u-dchan-h' }, [ b ]),
						E('div', { 'class': 'u-dchan-s' }, CHANNELS[b].map((c) => {
							const l = lit[`${b}|${c}`];

							return E('div', { 'class': l ? l[0] : '', 'data-tip': l ? l[1] : null }, [ E('i'), E('span', {}, [ String(c) ]) ]);
						})) ]))) : E('div', { 'class': 'u-wempty sm' }, [ _('No Radios') ]), null, 'u-dchanw');
			}
		};

		const keys = on.filter((k) => W[k] || TOP.includes(k) || WIFI.includes(k)), out = [];
		const doc = docOf(v), keep = focusedTarget(doc, v.widgets);

		for (let i = 0; i < keys.length;) {
			if (TOP.includes(keys[i])) {
				out.push(this.topCard(v, keys[i++], radios, N));
				continue;
			}
			const grp = WIFI.includes(keys[i]) ? WIFI : null;
			const run = [];

			if (!grp) {
				out.push(W[keys[i++]]());
				continue;
			}

			while (i < keys.length && grp.includes(keys[i]))
				run.push(keys[i++]);
			out.push(this.wifiCard(v, run, wclients, N));
		}

		dom.content(v.widgets, out);
		restoreFocus(doc, v.widgets, keep);
		v.syncClientRates?.();
	},

	guardCard(activity, state = {}, redraw, writable = true, opts = {}) {
		let control = null;
		const canWrite = writable !== false && state.writable !== false && state.protectionWritable !== false;
		const info = state.info;
		const act = Object.prototype.hasOwnProperty.call(opts, 'dnsActivity') ? opts.dnsActivity : activityModule(null);
		const canLink = !!act && opts.activityLink !== false;
		const home = info?.profile === 'adguardhome', fast = ['adblock-fast','https-dns-proxy','dnsproxy'].includes(info?.profile);
		const title = fast ? (info.profile === 'adblock-fast' ? 'adblock-fast' : info.profile + ' + adblock-fast') : home ? _('AdGuard Home') : info ? _('DNS protection') : _('AdGuard');
		const heading = E('span', { class: 'ew-guard-title' }, [home || fast ? guardMark(home) : '', title]);
		const body = [];
		const card = () => box(heading, body, control, 'u-w-half u-dtop ew-guard');
		const dependency = info && (info.error === 'dependency' || (Array.isArray(info.missing) && info.missing.length));
		if ((home || fast) && info.available && typeof info.enabled === 'boolean') {
			if (canWrite) {
				const enable = !info.enabled;
				const click = async () => {
					if (!canWrite) return;
					const question = fast && !enable ? _('Pause blocking until resumed, lists refresh, or the router restarts?') :
						(enable ? _('Turn on %s?') : _('Turn off %s?')).format(title);
					if (state.busy || state.info !== info || !window.confirm(question)) return;
					state.busy = true;
					state.error = false;
					redraw();
					const result = await toggle(enable).catch(() => null);
					state.error = !result?.ok;
					state.busy = false;
					state.next = 0;
					redraw();
				};
				control = E('button', { type: 'button', class: 'ew-guard-switch', role: 'switch',
					'aria-label': _('%s protection').format(title), 'aria-checked': String(info.enabled),
					disabled: state.busy ? '' : null, click }, [
					info.enabled ? _('Protection on') : _('Protection off'),
					E('span', { class: 'ew-guard-track', 'aria-hidden': 'true' })
				]);
			}
			else body.push(E('span', {}, [ info.enabled ? _('Protection on') : _('Protection off') ]));
		}
		else if (dependency) {
			const missing = Array.isArray(info.missing) ? info.missing.filter(Boolean) : [];
			const label = home && typeof info.configured === 'boolean' ? (info.configured ? _('Configured on') : _('Configured off')) : null;
			const text = _('Missing router package: %s').format(missing.join(', ') || 'ucode-mod-socket');
			body.push(E('span', {}, [ label ? `${label} · ${text}` : text ]));
		}
		else if (info || state.info === null)
			body.push(E('span', {}, [home && typeof info.configured === 'boolean' ? (info.configured ? _('Configured on · connect to manage') : _('Configured off · connect to manage')) :
				info && !home && !fast ? _('No ad blocker selected') : _('Protection status unavailable')]));
		if (state.error) body.push(E('div', { role: 'alert' }, [_('Could not change protection. Check settings.')]));
		if (info && !home) return card();
		if (Number.isFinite(info?.stats?.queries)) {
			if (act && typeof act.guardTotals === 'function')
				body.push(act.guardTotals(info.stats, true));
			else
				body.push(E('dl', { class: 'ew-guard-stats' }, [
					[ _('DNS queries'), Number.isFinite(info.stats.queries) ? info.stats.queries.toLocaleString() : '—', 'globe' ],
					[ _('Blocked'), Number.isFinite(info.stats.blocked) ? info.stats.blocked.toLocaleString() : '—', 'ban' ]
				].map(([title, value, icon]) => E('div', {}, [ E('dt', {}, [cui.icon(icon), title]), E('dd', {}, [value]) ]))));
			body.push(E('div', { class: 'ew-guard-footer' }, [
				E('small', {}, [info.stats.history?.queries?.length === 24 ? _('Last 24 hours') : _('AdGuard Home statistics')]),
				E('a', { href: L.url('admin/settings/protection') }, [_('View details')])
			]));
			return card();
		}
		if (!act) return info ? card() : '';
		const g = activity?.source === 'adguard' && activity.available && !activity.unavailable && !activity.stale && activity.guard;
		if (!g || !g.queries) {
			const hint = activity?.source === 'adguard' ? _('Waiting for AdGuard Home logs') : _('Set up DNS activity');
			body.push(canLink ? E('a', { href: L.url('admin/settings/activity') }, [hint]) : E('span', { class: 'u-muted' }, [hint]));
			return card();
		}
		const metrics = [
			[_('DNS queries'), g.queries.toLocaleString(), 'globe'],
			[_('Blocked'), g.blocked.toLocaleString(), 'ban'],
			[_('Blocked share'), (100 * g.blocked / g.queries).toFixed(1) + '%', 'chart-column']
		];
		body.push(
			E('dl', { class: 'ew-guard-stats' }, metrics.map(([title, value, icon]) =>
				E('div', {}, [E('dt', {}, [cui.icon(icon), title]), E('dd', {}, [value])]))),
			E('small', {}, [_('Logged since %s').format(new Date(g.since * 1000).toLocaleString())])
		);
		return card();
	},

	topCard(v, k, radios, N) {
		const tile = (href, tip, glyph, label, stat) => E('a', { 'class': 'u-tile-i', 'href': href, 'data-tip': tip, 'aria-label': tip },
			[ E('span', { 'class': 'u-tile-g' }, [ glyph ]), stat ? E('span', { 'class': 'u-tile-stat' }, [ stat ]) : '', E('span', { 'class': 'u-tile-l' }, [ label ]) ]);
		const count = n => n === 1 ? _('1 client') : _('%d clients').format(n);
		const empty = (t) => E('div', { 'class': 'u-wempty' }, [ t ]);
		const link = L.url('admin/settings/activity') + '#apps';
		const act = activityModule(v);
		const activity = () => {
			if (!act) return empty('');
			const rows = recognition.ranking(v.activity, 'apps').slice(0, 7);
			if (!rows.length) {
				const text = typeof act.message === 'function' ? act.message(v.activity, 'apps') : _('No recognized services yet');
				const href = v.activity?.enabled && v.activity.queryLogging === false ? L.url('admin/network/dhcp') : link;
				return empty(v.activityRoute === false ? text : E('a', { href }, [ text ]));
			}
			return rows.map(a => tile(link, `${a.name} · ${a.queries.toLocaleString()} ${_('DNS queries')}`,
				recognition.app(a.app || a.name, 24), a.name, a.queries === 1 ? _('1 query') : _('%s queries').format(a.queries.toLocaleString(undefined, { notation: 'compact', maximumFractionDigits: 1 }))));
		};
		const col = {
			aps: () => {
				const tiles = (v.wifiRoute ? radios : []).map(r => {
					const stat = count(r.ifaces.reduce((n, w) => n + w.clients.length, 0));
					return tile(L.url('admin/wifi'), `${r.band} · ${stat}`, cui.icon('wifi'), r.band, stat);
				});
				for (const ap of (v.aps || []).filter(a => a.online).sort((a,b) => b.clients.length - a.clients.length).slice(0, 6))
					tiles.push(tile(L.url('admin/topology'), `${ap.name} · ${ap.clients.length} ${_('clients')}`, cui.icon('d-ap'), ap.name, count(ap.clients.length)));
				return tiles.length ? tiles : empty(_('No Access Points'));
			},
			apps: activity
		};

		const title = k === 'apps' ? E('a', { href: link, 'data-tip': _('View all apps, websites and domains by DNS queries') }, [ N[k], ' ›' ]) : N[k];

		if (k === 'clients') {
			const mode = v.topDevMode === 'live' ? 'live' : 'data';
			v.topDevMode = mode;
			let cap = null;
			if (typeof cui.cap === 'function') {
				cap = cui.cap([ { id: 'data', label: _('Data') }, { id: 'live', label: _('Live Speed') } ], mode, (next) => {
					v.topDevMode = next === 'live' ? 'live' : 'data';
					if (cap && cap.children) Array.from(cap.children).forEach((btn, i) => {
						const selected = (i === 0 ? 'data' : 'live') === v.topDevMode;
						if (btn.classList) btn.classList.toggle('active', selected);
						if (btn.setAttribute) btn.setAttribute('aria-pressed', String(selected));
					});
					this.updateClients(v);
					if (typeof v.topDevModeChanged === 'function') v.topDevModeChanged(v.topDevMode);
				}, 'u-cap-sm');
				if (cap && typeof cap.setAttribute === 'function') cap.setAttribute('aria-label', _('Top Devices mode'));
				if (cap && cap.children) Array.from(cap.children).forEach((btn, i) => {
					if (btn.setAttribute) btn.setAttribute('data-topdev-mode', i === 0 ? 'data' : 'live');
				});
			}
			const body = E('div', { 'class': 'u-tiles' });
			v.clientsBody = body;
			v.clientsKey = null;
			const approx = v.snap?.offload === true ? E('span', { 'class': 'u-muted', 'data-tip': _('Hardware offloading reports traffic late and sometimes twice.') }, [ ' · ', _('Approximate') ]) : '';
			const card = box(approx ? [ title, approx ] : title, [ body ], cap, 'u-w-half u-dtop clients');
			this.updateClients(v);
			return card;
		}

		return box(title, [E('div', { class: 'u-tiles' }, col[k]())], null, 'u-w-half u-dtop ' + k);
	},

	clientsState(v) {
		const online = (v.snap?.clients || []).filter((c) => c.online);
		const mode = v.topDevMode === 'live' ? 'live' : 'data';
		const keyOf = (c) => c.display || c.hostname || c.ip || c.mac || '';
		const tie = (a, b) => {
			const ka = keyOf(a), kb = keyOf(b), ma = String(a.mac || ''), mb = String(b.mac || '');
			return ka < kb ? -1 : ka > kb ? 1 : ma < mb ? -1 : ma > mb ? 1 : 0;
		};

		if (!online.length)
			return { mode, empty: _('No Active Clients'), rows: [] };

		if (mode === 'live') {
			const missing = Array.isArray(v.nlbwMissing) && v.nlbwMissing.length;
			if (v.trafficAvailable === false || missing)
				return { mode, empty: _('Traffic usage reporting is not installed'), rows: [] };
			if (v.liveRatesFailed)
				return { mode, empty: _('Live speed unavailable'), rows: [] };

			const measured = online.some((c) => c.down != null || c.up != null);
			if (!measured)
				return { mode, empty: _('Measuring live speed…'), rows: [] };

			const rows = online.filter((c) => c.down != null || c.up != null)
				.map((c) => [ c, (c.down || 0) + (c.up || 0) ])
				.sort((a, b) => b[1] - a[1] || tie(a[0], b[0]))
				.slice(0, 6);

			return { mode, rows };
		}

		const rows = online.map((c) => [ c, (c.rx_bytes || 0) + (c.tx_bytes || 0) ])
			.sort((a, b) => b[1] - a[1] || tie(a[0], b[0]))
			.slice(0, 6);
		return { mode, rows };
	},

	/* Re-render only the Top Devices card body, preserving focus and skipping
	   writes when the mode, state text, tiles or their icons did not change. */
	updateClients(v) {
		const body = v.clientsBody;
		if (!body) return;
		const state = this.clientsState(v);
		const rows = state.rows || [];
		const statOf = (c, n) => state.mode === 'live' ? (typeof data.fmtRate === 'function' ? data.fmtRate(n) : '') : (n ? data.fmtBytes(n) : null);
		const key = state.empty ? `${state.mode}|empty|${state.empty}` :
			`${state.mode}|` + rows.map(([ c, n ]) => [ c.mac || '', c.display || c.hostname || c.ip || '', statOf(c, n) || '', clientIconKey(c) ].join('\u0001')).join('\u0002');

		if (key === v.clientsKey) return;
		v.clientsKey = key;

		const doc = docOf(v), keep = focusedTarget(doc, body);
		let nodes;

		/* Keep the card's height while it shows an empty or unavailable state. */
		if (body.style) {
			if (state.empty) {
				const height = body.getBoundingClientRect ? Math.round(body.getBoundingClientRect().height) : 0;
				if (height > 0) body.style.minHeight = `${height}px`;
			} else {
				body.style.minHeight = '';
			}
		}

		if (state.empty) {
			nodes = [ E('div', { 'class': 'u-wempty' }, [ state.empty ]) ];
		} else {
			const glyph = (c) => typeof cui.client === 'function' ? cui.client(c, 24, null, v.activity) :
				(typeof cui.icon === 'function' ? cui.icon('d-generic') : '');
			nodes = rows.map(([ c, n ]) => {
				const name = c.display || c.hostname || c.ip || c.mac || '';
				const stat = statOf(c, n);
				const href = c.mac ? L.url('admin/clients') + '#client=' + c.mac : L.url('admin/clients');
				const tip = `${name}${stat ? ` · ${stat}` : ''}`;

				return E('a', { 'class': 'u-tile-i', 'href': href, 'data-tip': tip, 'aria-label': tip, 'data-mac': c.mac || null },
					[ E('span', { 'class': 'u-tile-g' }, [ glyph(c) ]), stat ? E('span', { 'class': 'u-tile-stat' }, [ stat ]) : '', E('span', { 'class': 'u-tile-l' }, [ name ]) ]);
			});
		}

		dom.content(body, nodes);
		restoreFocus(doc, body, keep);
	},

	/*
	 * Band, AP Radio TX Retries, WiFi Connectivity and AP Density in one
	 * card, from the associated clients of the chosen band: retries per
	 * transmitted frame since each client joined (iwinfo), connectivity as
	 * the share of clients that are associated, authorized and have an
	 * IPv4 address (DNS is not observed here), density from the median
	 * signal.
	 */
	wifiCard(v, keys, wclients, N) {
		const bands = [ '2g', '5g', '6g' ].map((b) => data.BAND[b]);
		const have = (b) => v.snap.radios.some((r) => r.band == b);
		const saved = cui.store('cortex.dash.band');
		const band = v.band ||= have(saved) ? saved : bands.filter(have)[1] || bands.filter(have)[0] || data.BAND['5g'];
		const cl = wclients.filter((c) => c.wireless.iface?.radio?.band == band);
		const n = cl.length;
		const pct = (k) => n ? Math.round(k / n * 100) : null;
		const none = E('div', { 'class': 'u-wempty sm' }, [ _('No WiFi Clients') ]);
		const head = (t, extra) => E('div', { 'class': 'u-dw-h' }, [ E('span', {}, [ t ]), extra || '' ]);
		const parts = {
			retries: () => {
				const cnt = RETRY.map(() => 0);

				cl.forEach((c) => {
					const tx = c.wireless.sta?.tx || {};
					const r = tx.packets ? tx.retries / tx.packets * 100 : 0;

					cnt[RETRY.findIndex((t) => r >= t)]++;
				});

				return E('div', { 'class': 'u-dw' }, [ head(N.retries), E('div', { 'class': 'u-wscale', 'data-tip': _('Retries per transmitted frame since each client connected') },
					RETRY.map((t, i) => E('div', {}, [ E('i', { 'class': `r${i}${cnt[i] ? ' on' : ''}` }, [ cnt[i] ? String(cnt[i]) : '' ]), E('span', {}, [ i ? `${t}%` : `${t}%+` ]) ]))),
				n ? '' : none ]);
			},
			connectivity: () => {
				const steps = [ [ _('Association'), pct(n), _('Clients associated now') ],
					[ _('Authentication'), pct(cl.filter((c) => c.wireless.sta?.authorized !== false).length), _('Associated clients that are authorized') ],
					[ _('DHCP'), pct(cl.filter((c) => c.ipaddrs.length).length), _('Associated clients that have an IPv4 address') ],
					[ _('DNS'), null, _('DNS lookups are not observed on this router') ] ];
				const known = steps.map((x) => x[1]).filter((x) => x != null);

				return E('div', { 'class': 'u-dw' }, [ head(N.connectivity, known.length ? E('span', { 'class': 'u-muted' }, [ _('Success'), ' ', E('span', { 'class': 'u-dok' }, [ `${Math.min(...known)}%` ]) ]) : ''),
					E('div', { 'class': 'u-dsteps' }, steps.map(([ t, p, tip ]) => E('div', { 'data-tip': tip }, [ E('b', { 'class': p != null ? 'ok' : '' }, [ t ]), E('span', {}, [ p != null ? `${p}%` : '' ]) ]))),
					n ? '' : none ]);
			},
			signal: () => {
				const sig = cl.map((c) => c.signal).filter((x) => x != null).sort((a, b) => a - b);
				const med = sig.length ? sig[sig.length >> 1] : null;
				const pos = (d) => `left:${Math.max(0, Math.min(100, (d + 90) / 60 * 100)).toFixed(1)}%`;
				const lvl = med == null ? null : med >= -67 ? [ 'u-dok', _('AP Density is Good') ] : med >= -75 ? [ 'u-dwarn', _('AP Density is Fair') ] : [ 'u-bad', _('AP Density is Poor') ];

				return E('div', { 'class': 'u-ddens' }, [
					E('div', { 'class': `u-ddens-h ${lvl ? lvl[0] : ''}` }, lvl ? [ cui.icon('circle-check'), lvl[1] ] : [ N.signal ]),
					E('div', { 'class': 'u-wsignal' }, [ E('div', { 'class': 'u-wsignal-bar' }, [
						...cl.filter((c) => c.signal != null).map((c) => E('i', { 'style': pos(c.signal), 'data-tip': `${c.display} · ${c.signal} dBm` })),
						med != null ? E('b', { 'class': 'u-dmark', 'style': pos(med), 'data-tip': _('Median signal %d dBm').format(med) }) : '' ]),
						E('div', { 'class': 'u-wsignal-l' }, [ -90, -85, -80, -75, -70, -65, -60, -55, -50, -45, -40, -35, -30 ].map((x) => E('span', {}, [ String(x) ]))) ]),
					n ? '' : none ]);
			}
		};
		const pick = E('div', { 'class': 'u-dband', 'role': 'group', 'aria-label': _('Band') }, bands.map((b) => E('button', {
			'type': 'button', 'class': b == band ? 'on' : '', 'aria-pressed': String(b == band), 'disabled': have(b) ? null : '',
			'click': () => { v.band = b; cui.store('cortex.dash.band', b); this.draw(v); } }, [ b ])));
		const row = keys.filter((k) => k != 'signal');

		return E('section', { 'class': 'u-box u-dwifi' }, [
			E('div', { 'class': `u-dwifi-r n${row.length}` }, [ pick, ...row.map((k) => parts[k]()) ]),
			keys.includes('signal') ? parts.signal() : ''
		]);
	},

	/* Stored widget order and visibility (this browser). */
	layout(v) {
		const saved = cui.store('cortex.dash.widgets');

		const keys = (Array.isArray(saved) ? saved : DEFAULT).map(k => k === 'devices' ? 'adguard' : k === 'sites' || k === 'domains' ? 'apps' : k);
		const names = this.names(v);
		return [...new Set(keys.filter(k => Object.prototype.hasOwnProperty.call(names, k)))];
	},

	names(v) {
		const names = { aps: _('Top APs'), clients: _('Top Devices'), apps: _('Top Apps'), retries: _('AP Radio TX Retries'), connectivity: _('WiFi Connectivity'),
			signal: _('Signal Strength'), channels: _('Active Channels'), tech: _('WiFi Technology'), adguard: _('AdGuard'), traffic: _('Protocols') };
		if (v?.protectionRoute === false) delete names.adguard;
		if (v && (v.activityAvailable === false || v.activityRoute === false ||
			(Object.prototype.hasOwnProperty.call(v, 'dnsActivity') && !v.dnsActivity))) delete names.apps;
		if (v && v.trafficAvailable === false) delete names.traffic;
		return names;
	},

	/* D06: Dashboard Widgets drawer: choose, one Reorder mode (drag the
	   grip, or arrow keys on it) and Restore Default at the foot. */
	customize(v) {
		const names = this.names(v);
		const defaults = DEFAULT.filter((k) => names[k]);
		const trigger = typeof document !== 'undefined' ? document.getElementById('u-dash-widgets') : null;
		const panel = v.wpanel ??= new cui.Panel({ onclose: () => {
			v.reorder = false;
			trigger?.setAttribute('aria-expanded', 'false');
			if (trigger?.isConnected) trigger.focus();
		} });

		panel.node.id = 'u-dashw-panel';
		panel.node.setAttribute('role', 'dialog');
		panel.node.setAttribute('aria-modal', 'true');
		panel.title.id = panel.title.id || 'u-dashw-title';
		panel.node.setAttribute('aria-labelledby', panel.title.id);

		if (!panel.trap) {
			panel.trap = true;
			document.addEventListener('keydown', (ev) => {
				if (!panel.isOpen || ev.key != 'Tab') return;
				const f = [ ...panel.node.querySelectorAll('button, input, select, a[href], [tabindex]:not([tabindex="-1"])') ]
					.filter((el) => !el.disabled && !el.hidden);
				if (!f.length) return;
				const i = f.indexOf(document.activeElement);
				if (ev.shiftKey && i <= 0) { ev.preventDefault(); f[f.length - 1].focus(); }
				else if (!ev.shiftKey && (i < 0 || i == f.length - 1)) { ev.preventDefault(); f[0].focus(); }
			});
		}
		const save = (list) => { cui.store('cortex.dash.widgets', list); this.draw(v); v.syncClientRates?.(); panel.draw(); v.loadCalls?.(); };

		v.lpanel?.close();

		const render = () => {
			const on = this.layout(v);
			const order = v.worder = (v.worder || on).filter((k) => names[k]);

			Object.keys(names).forEach((k) => { if (order.indexOf(k) < 0) order.push(k); });

			const keep = () => save(order.filter((k) => on.indexOf(k) >= 0));
			const move = (k, d) => {
				const i = order.indexOf(k);

				if (i + d < 0 || i + d >= order.length)
					return;

				order.splice(i, 1);
				order.splice(i + d, 0, k);
				keep();
				panel.body.querySelector(`[data-k="${k}"] .u-wgrip`)?.focus();
			};
			const drag = (ev) => {
				const row = ev.currentTarget.parentNode, list = row.parentNode;

				/* window listeners: moving the row in the DOM drops pointer capture */
				const mv = (e) => list.insertBefore(row, [ ...list.children ].filter((x) => x != row && e.clientY < x.getBoundingClientRect().top + x.offsetHeight / 2)[0] || null);
				const up = () => {
					const next = [ ...list.children ].map((x) => x.dataset.k);

					[ 'pointermove', 'pointerup', 'pointercancel' ].forEach((t) => window.removeEventListener(t, t == 'pointermove' ? mv : up));
					row.classList.remove('drag');
					if (next.join() != order.join()) {
						order.splice(0, order.length, ...next);
						keep();
					}
				};

				ev.preventDefault();
				row.classList.add('drag');
				[ 'pointermove', 'pointerup', 'pointercancel' ].forEach((t) => window.addEventListener(t, t == 'pointermove' ? mv : up));
			};

			return E('div', { 'class': 'u-wpanel' }, [
				cui.section(null, [
					E('div', { 'class': v.reorder ? 'on' : '' }, order.map((k) => E('div', { 'class': 'u-wpick', 'data-k': k }, [
						v.reorder ? E('button', { 'type': 'button', 'class': 'u-wgrip', 'aria-label': _('Move %s (arrow keys)').format(names[k]),
							'pointerdown': drag,
							'keydown': (ev) => { if (/^Arrow(Up|Down)$/.test(ev.key)) { ev.preventDefault(); move(k, ev.key == 'ArrowUp' ? -1 : 1); } } }) : '',
						E('label', { 'class': 'u-check' }, [ E('input', { 'type': 'checkbox', 'aria-label': names[k], 'checked': on.indexOf(k) >= 0 ? '' : null,
							'change': (ev) => save(order.filter((x) => x == k ? ev.target.checked : on.indexOf(x) >= 0)) }), E('span', {}, [ names[k] ]) ])
					]))),
					E('button', { 'type': 'button', 'class': 'u-link u-wreorder', 'click': () => { v.reorder = !v.reorder; panel.draw(); } },
						[ v.reorder ? _('Done') : _('Reorder') ])
				]),
				cui.note(_('The chart stays at the top. Choices are kept in this browser.')),
				E('div', { 'class': 'u-wfoot' }, [ E('button', { 'type': 'button', 'class': 'u-link u-wrestore',
					'disabled': JSON.stringify(on) == JSON.stringify(defaults) ? '' : null,
					'click': () => { v.worder = null; v.reorder = false; cui.store('cortex.dash.widgets', null); this.draw(v); panel.draw(); v.loadCalls?.(); } }, [ _('Restore Default') ]) ])
			]);
		};

		panel.open(_('Dashboard Widgets'), [ { id: 'widgets', icon: 'layout-grid', label: _('Dashboard Widgets'), render } ], 'widgets');
		panel.node.setAttribute('aria-hidden', 'false');
		trigger?.setAttribute('aria-expanded', 'true');
		(panel.node.querySelector('.u-pnl-x') || panel.node).focus();
	}
});
