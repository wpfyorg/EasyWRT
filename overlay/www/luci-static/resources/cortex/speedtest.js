'use strict';
'require baseclass';
'require dom';
'require rpc';
'require cortex.data as data';

/*
 * Internet speed test (package cortex-speedtest, rpcd object
 * cortex.speedtest), as UniFi has it in the throughput section:
 *
 * - widget(): for the dashboard console. An "ISP Speed Test" button puts
 *   the throughput row into test mode: live ↓/↑ Mbps in the row, the live
 *   line in the dashboard's sparkline (onLive) and the provider under it
 *   (info), then the result; after 15 s
 *   it returns to live throughput. When the last test ran and what it
 *   measured is the button's tooltip and description (10.6 shows no
 *   result line in the console; the history is on Settings › Internet).
 * - settings(): Settings › Internet: schedule (staged in uci, applied with
 *   Save & Apply) and the history.
 *
 * The test runs on the router: it measures the router's own path to the
 * internet (egress interface and gateway are shown with each result).
 * Licensed to the public under the Apache License 2.0.
 */

const callStart = rpc.declare({ object: 'cortex.speedtest', method: 'start', params: [ 'server' ], expect: { '': {} } });
const callStatus = rpc.declare({ object: 'cortex.speedtest', method: 'status', expect: { '': {} } });
const callCancel = rpc.declare({ object: 'cortex.speedtest', method: 'cancel', expect: { '': {} } });
const callHistory = rpc.declare({ object: 'cortex.speedtest', method: 'history', params: [ 'limit' ], expect: { 'results': [] } });
const callGetSchedule = rpc.declare({ object: 'cortex.speedtest', method: 'get_schedule', expect: { '': {} } });
const callSetSchedule = rpc.declare({ object: 'cortex.speedtest', method: 'set_schedule',
	params: [ 'enabled', 'interval', 'hours', 'time', 'weekday', 'server' ], expect: { '': {} } });
const callServers = rpc.declare({ object: 'cortex.speedtest', method: 'servers', expect: { 'servers': [] } });

const POLL_MS = 400;
/* added delay under load = loaded latency minus idle latency */
const DELAY_LOW_MS = 10;
const DELAY_HIGH_MS = 30;
const DELAY_LEVEL = { low: _('Low'), moderate: _('Some'), high: _('High') };
const PHASE = {
	start: _('Starting'),
	select: _('Finding a server'),
	latency: _('Measuring latency'),
	download: _('Download'),
	upload: _('Upload')
};

/* which data path moved the bytes: in-kernel module or the userspace loop */
const ENGINE = { kernel: _('kernel'), userspace: _('userspace'), mixed: _('mixed') };
const engine = (e) => e ? (ENGINE[e] || e) : null;

const mbps = (v) => v == null ? '-' : data.fmtMbit(v);
const short = (v) => v == null ? '-' : String(v >= 100 ? Math.round(v) : (+v).toFixed(1));
const ago = (t) => data.ago(t);
const when = (t) => data.fmtDateTime(t);

/* The schedule's choices and defaults are the router's (cortex-speedtest
 * speedtest.uc, sent in get_schedule: choices); these are only for a
 * router that does not send them yet, and the cortex-speedtest tests
 * check they are the same. */
const FALLBACK = { intervals: [ 'daily', 'weekly', 'hours' ], hours: [ 1, 2, 3, 4, 6, 8, 12 ],
	defaults: { enabled: false, interval: 'daily', hours: 6, time: '03:00', weekday: 0 } };
const REPEAT = { daily: _('Every day'), weekly: _('Every week'), hours: _('Every few hours') };

function server(s) {
	if (!s) return null;

	return [ s.sponsor, s.name ].filter(Boolean).join(' · ') || s.id;
}

function serverChoice(s) {
	const name = server(s);

	return s.distance != null ? `${name} · ${_('%s km').format(s.distance)}` : name;
}

/* "br-lan via 192.168.1.1" */
function path(r) {
	return r?.iface ? (r.gateway ? _('%s via %s').format(r.iface, r.gateway) : r.iface) : null;
}

const Widget = baseclass.extend({
	/* o: { onMode(testing) } */
	__init__(o) {
		this.o = o || {};
		this.testing = false;
		this.st = null;
		this.last = null;
		this.timer = null;
		this.back = null;
		this.spoken = 0;

		this.values = E('span', { 'class': 'u-st-val' });
		this.sr = E('span', { 'class': 'u-cx-sr', 'aria-live': 'polite', 'aria-atomic': 'true' });
		/* under the dashboard's sparkline while testing: the provider, or the outcome */
		this.info = E('div', { 'class': 'u-st-line', 'aria-live': 'off' });
		this.lastLine = E('span', { 'class': 'u-cx-sr', 'id': 'u-st-last' });
		this.button = E('button', { 'type': 'button', 'class': 'btn u-st-btn', 'aria-describedby': 'u-st-last', 'click': () => this.press() });
		this.node = E('div', { 'class': 'u-st', 'hidden': '' }, [ this.sr, this.button, this.lastLine ]);
	},

	/* resolves once the object answered; the widget stays hidden without it */
	load() {
		return Promise.all([ callStatus().catch(() => null), callHistory(1).catch(() => null) ]).then(([ st, h ]) => {
			if (!st) return false;

			this.node.hidden = false;
			this.last = (h || [])[0] || null;
			this.st = st;

			if (st.state == 'running')
				this.enter(true);
			else
				this.draw();

			return true;
		});
	},

	press() {
		if (this.st?.state == 'running')
			return callCancel().then(() => this.poll());

		if (this.testing && this.st?.state != 'running' && this.st?.state != 'start')
			return this.leave();

		this.st = { state: 'start', phase: 'start', live: {} };
		this.enter(false);

		return callStart().then((r) => {
			if (!r?.ok && r?.error != 'running')
				this.st = { state: 'failed', error: r?.error || _('Could not start the test.') };

			this.poll();
		}, (e) => {
			this.st = { state: 'failed', error: e.message };
			this.draw();
		});
	},

	enter(poll) {
		window.clearTimeout(this.back);
		this.testing = true;
		this.o.onMode?.(true);
		this.draw();

		if (poll) this.poll();
	},

	leave() {
		window.clearTimeout(this.back);
		window.clearTimeout(this.timer);
		this.testing = false;
		this.o.onMode?.(false);
		this.draw();
	},

	poll() {
		window.clearTimeout(this.timer);

		return callStatus().then((st) => {
			const was = this.st?.state;

			this.st = st;

			if (st.state == 'running' || (was == 'start' && st.state == 'idle')) {
				if (document.body.contains(this.node) || !this.node.isConnected)
					this.timer = window.setTimeout(() => this.poll(), POLL_MS);
			}
			else if (st.state == 'done') {
				return callHistory(1).then((h) => {
					this.last = (h || [])[0] || this.last;
					this.say(_('Speed test finished: download %s, upload %s, latency %s ms.').format(mbps(st.down), mbps(st.up), st.latency ?? '-'));
					this.back = window.setTimeout(() => this.leave(), 15000);
				});
			}
			else if (st.state == 'failed' || st.state == 'cancelled') {
				this.say(st.state == 'failed' ? _('Speed test failed.') : _('Speed test cancelled.'));
				this.back = window.setTimeout(() => this.leave(), st.state == 'failed' ? 8000 : 3000);
			}
		}).catch(() => {
			this.timer = window.setTimeout(() => this.poll(), POLL_MS * 4);
		}).finally(() => this.draw());
	},

	say(text) {
		dom.content(this.sr, text);
		this.spoken = Date.now();
	},

	/* the throughput row's value while testing: ↓ / ↑ */
	draw() {
		const st = this.st || {};
		const run = st.state == 'running' || st.state == 'start';
		const down = st.phase == 'download' && run ? st.mbps : st.down;
		const up = st.phase == 'upload' && run ? st.mbps : st.up;

		dom.content(this.values, [
			E('span', { 'class': down != null ? 'u-down' : 'u-muted' }, [ '↓ ', mbps(down) ]), ' ',
			E('span', { 'class': up != null ? 'u-up' : 'u-muted' }, [ '↑ ', mbps(up) ])
		]);

		/* screen readers: the live value at most every 3 s, phase changes at once */
		if (run && st.phase != this.phase) {
			this.phase = st.phase;
			this.say(PHASE[st.phase] || '');
		}
		else if (run && st.mbps != null && Date.now() - this.spoken > 3000)
			this.say(`${PHASE[st.phase] || ''} ${mbps(st.mbps)}`);

		if (this.testing) {
			const prov = st.server ? (st.server.sponsor && st.server.name ? _('%s to %s').format(st.server.sponsor, st.server.name) : server(st.server)) : null;

			this.o.onLive?.(st);
			dom.content(this.info, st.state == 'failed' ? [ E('span', { 'class': 'u-bad' }, [ _('Speed Test Failed') ]), st.error ? ` · ${st.error}` : '' ] :
				st.state == 'cancelled' ? [ _('Cancelled') ] :
				prov ? [ _('Speed Test Provider: %s').format(prov), st.serverFallback ? ` · ${_('Chosen server unavailable; used automatic')}` : '' ] : [ `${PHASE[st.phase] || PHASE.start}…` ]);
		}

		dom.content(this.button, run ? [ data.icon('x'), _('Cancel') ] : this.testing ? [ _('Close') ] : [ data.icon('gauge'), _('ISP Speed Test') ]);
		this.button.classList.toggle('run', run);

		const l = this.last;

		const what = !l ? _('No speed test yet') : l.error ? _('Last test %s failed').format(ago(l.time)) :
			`${_('Last tested %s').format(ago(l.time))} (${when(l.time)}) · ↓ ${short(l.down)} ↑ ${short(l.up)} Mbps`;

		dom.content(this.lastLine, what);
		this.button.toggleAttribute('data-tip', !this.testing);
		if (!this.testing)
			this.button.dataset.tip = what;
	}
});

const DAYS = [ _('Sunday'), _('Monday'), _('Tuesday'), _('Wednesday'), _('Thursday'), _('Friday'), _('Saturday') ];

/* null when the result has no usable latency (old results, failed probes) */
function delayInfo(r) {
	if (!r || r.latency == null || (r.downLatency == null && r.upLatency == null)) return null;

	const loaded = [ r.downLatency, r.upLatency ].filter((v) => v != null).map(Number).filter((v) => isFinite(v));
	if (!loaded.length || !isFinite(Number(r.latency))) return null;

	const ms = Math.round(Math.max(0, Math.max(...loaded) - Number(r.latency)) * 10) / 10;
	const level = ms < DELAY_LOW_MS ? 'low' : ms < DELAY_HIGH_MS ? 'moderate' : 'high';

	return { ms, level, label: `${DELAY_LEVEL[level]} (${ms} ms)` };
}

function delayAdvice(r, advice, set, readonly) {
	const d = delayInfo(r);

	if (!d || d.level != 'high') return '';

	const sqm = advice?.sqm;
	const wan = advice?.wan ? advice.wan(r) : null;
	const n = wan?.['.name'];
	const x = sqm && wan && n ? sqm.extras(wan, n) : null;
	const parts = [];

	if (x?.autorate) {
		parts.push(x.autorate.running
			? _('Smart Queues is managed dynamically by cake-autorate for this connection.')
			: _('Smart Queues is configured for cake-autorate on this connection. Rates are adjusted dynamically when it runs.'));
	} else if (x?.configuredEnabled) {
		parts.push(_('Smart Queues is already on for this connection.'));
	} else {
		parts.push(_('High added delay: %s ms. Smart Queues can reduce delays when the line is busy.').format(d.ms));
		if (sqm && wan && n) {
			const iface = sqm.sqmIface ? sqm.sqmIface(wan.proto, n, wan.device || '') : r.iface;
			const safe = sqm.safeSpeed ? sqm.safeSpeed(r, iface, x) : null;

			if (safe && sqm.nine)
				parts.push(_('Suggested 90%% of the measured rates: ↓ %s / ↑ %s Mbit/s.').format(sqm.nine(safe.down), sqm.nine(safe.up)));
		}
		if (wan && n && advice.edit && !readonly)
			parts.push(E('button', { 'type': 'button', 'class': 'u-link', 'click': () => advice.edit(wan) }, [ _('Set up Smart Queues') ]));
	}
	if (x?.offload)
		parts.push(_('Firewall offloading is on, so some traffic may skip Smart Queues.'));

	return set.info(E('span', {}, parts.flatMap((p, i) => i ? [ ' ', p ] : [ p ])));
}

return baseclass.extend({
	widget: (o) => new Widget(o),
	history: (n) => callHistory(n || 0).catch(() => null),
	schedule: () => callGetSchedule().catch(() => null),
	/* stage a schedule in this session (Save & Apply applies it); the setup wizard uses it too */
	setSchedule: (o) => callSetSchedule(!!o.enabled, o.interval, +o.hours, o.time, +o.weekday, o.server),
	DAYS: DAYS,
	fmt: { mbps, ago, when, server, path, engine, delay: delayInfo, DELAY: { low: DELAY_LOW_MS, high: DELAY_HIGH_MS } },

	/*
	 * Settings › Internet: schedule form and history table.
	 * set: the cortex.set module (Form, box, table); onStaged() after a change was staged.
	 */
	settings(set, sched, hist, onStaged, advice, opts) {
		const readonly = !!opts?.readonly;
		const f = new set.Form();
		const ch = sched.choices || FALLBACK;
		const dflt = Object.assign({}, FALLBACK.defaults, ch.defaults);
		const time = sched.time;
		const msg = E('span', { 'class': 'u-ebar-msg' });
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Save') ]);
		const pad = (n) => String(n).padStart(2, '0');

		f.check('enabled', _('Automatic Speed Test'), !!sched.enabled, _('Run a speed test on a schedule'));
		f.select('interval', _('Repeat'), sched.interval || dflt.interval, (ch.intervals || FALLBACK.intervals).map((i) => [ i, REPEAT[i] || i ]),
			{ show: (v) => v.enabled });
		f.select('weekday', _('Day'), String(sched.weekday ?? dflt.weekday), DAYS.map((d, i) => [ String(i), d ]), { show: (v) => v.enabled && v.interval == 'weekly' });
		f.input('time', _('Time'), time, { type: 'time', show: (v) => v.enabled && v.interval != 'hours',
			help: sched.minute != null && sched.hour != null && sched.interval != 'hours' ?
				_('Starts at %s:%s, a few minutes after the chosen time, so routers do not all test at once.').format(pad(sched.hour), pad(sched.minute)) :
				_('Starts up to 14 minutes after the chosen time, so routers do not all test at once.'),
			validate: data.vHHMM });
		f.select('hours', _('Every'), String(sched.hours || dflt.hours), (ch.hours || FALLBACK.hours).map((h) => [ String(h), h == 1 ? _('hour') : _('%d hours').format(h) ]),
			{ show: (v) => v.enabled && v.interval == 'hours',
				help: sched.minute != null && sched.interval == 'hours' ? _('At %s minutes past the hour.').format(sched.minute) : null });

		f.fold(_('Advanced'));
		const srvNote = E('span', {}, [ _('Loading server list…') ]);
		const srvHelp = E('span', {}, [ _('Applies to manual and scheduled tests. Automatic is best unless the nearest server gives poor results.'), ' ', srvNote ]);
		const srvChoices = [ [ '', _('Automatic') ] ];
		if (sched.server) srvChoices.push([ sched.server, _('Saved server') ]);
		const srv = f.select('server', _('Server'), sched.server || '', srvChoices, { adv: true, help: srvHelp });
		let srvLoaded = false, srvLoading = false;
		const showServers = (list, failed) => {
			const cur = srv.ctl.value || '';
			const opts = [ [ '', _('Automatic') ] ];
			list.forEach((s) => opts.push([ String(s.id), serverChoice(s) ]));
			const missing = cur && !list.some((s) => String(s.id) == cur);
			if (missing) opts.push([ cur, _('Saved server %s (unavailable)').format(cur) ]);
			dom.content(srv.ctl, opts.map(([ v, t ]) => E('option', { 'value': v, 'selected': v == cur ? '' : null }, [ t ])));
			srv.ctl.value = cur;
			dom.content(srvNote, failed || !list.length ? _('The server list could not be loaded. Tests use Automatic.') :
				missing ? _('The saved server is not in the current list. Tests use Automatic instead.') : '');
		};
		/* the list comes from the internet: ask for it only when Advanced is opened */
		f.foldButton.addEventListener('click', () => {
			if (srvLoaded || srvLoading) return;
			srvLoading = true;
			callServers().then((list) => {
				srvLoading = false;
				const found = Array.isArray(list) ? list : [];
				/* the router answers an empty list when it could not reach the internet */
				srvLoaded = found.length > 0;
				showServers(found, false);
			}, () => {
				srvLoading = false;
				showServers([], true);
			});
		});

		const init = JSON.stringify(f.values());

		btn.addEventListener('click', () => {
			if (readonly) return;
			msg.className = 'u-ebar-msg';

			if (!f.validate()) return;

			if (sched.damaged) {
				dom.content(msg, _('The settings file cannot be read, so the schedule cannot be saved.'));
				msg.className = 'u-ebar-msg u-bad';
				return;
			}

			const v = f.values();

			if (JSON.stringify(v) == init) {
				dom.content(msg, _('Nothing changed.'));
				return;
			}

			btn.disabled = true;
			/* do not overwrite a schedule saved in another tab or by someone else since this page loaded */
			const keys = (o) => JSON.stringify([ !!o?.enabled, o?.interval, +o?.hours, o?.time, +o?.weekday, o?.server || '' ]);
			callGetSchedule().then((now) => {
				if (keys(now) != keys(sched))
					throw new Error(_('The schedule was changed somewhere else. Reload the page to see it.'));
				return callSetSchedule(!!v.enabled, v.interval, +v.hours, v.time, +v.weekday, v.server || '');
			}).then((r) => {
				if (!r?.ok) throw new Error(r?.error || _('The router refused the change.'));

				dom.content(msg, _('Staged. Use Save & Apply to apply it.'));
				msg.className = 'u-ebar-msg u-ok';
				onStaged?.();
			}).catch((e) => {
				dom.content(msg, e.message);
				msg.className = 'u-ebar-msg u-bad';
			}).finally(() => { btn.disabled = false; });
		});
		f.refresh();
		if (readonly)
			f.node.querySelectorAll('input, select, textarea, button').forEach((el) => { el.disabled = true; });

		const last = hist[0];
		const via = last ? path(last) : null;

		return [
			sched.damaged ? E('p', { 'class': 'u-bad' }, [ _('The Speed Test settings file /etc/config/cortex-speedtest cannot be read, so the defaults are shown and the schedule cannot be saved. Restore it from a backup, or delete it and reinstall Speed Test in Settings → Add-ons.') ]) : '',
			set.info(via ?
				_('Tests run on this router and measure its own path to the internet: last time out through %s. A slower link on that path (for example a 100 Mbit/s port) caps the result.').format(via) :
				_('Tests run on this router and measure its own path to the internet, to the nearest speedtest.net server. A slower link on that path caps the result.')),
			last?.serverFallback ? set.info(_('The chosen server was not available for the last test, so an automatic server was used.')) : '',
			f.node,
			readonly ? '' : E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), E('div', { 'class': 'u-sacts' }, [ btn, msg ]) ]),
			E('div', { 'class': 'u-fhead' }, [ _('History') ]),
			set.table([
				[ _('Time'), (r) => E('span', { 'title': new Date(r.time * 1000).toLocaleString() }, [ when(r.time) ]) ],
				[ _('Download'), (r) => r.error ? E('span', { 'class': 'u-bad' }, [ _('Failed') ]) : E('span', { 'class': 'u-down' }, [ '↓ ', mbps(r.down) ]) ],
				[ _('Upload'), (r) => r.error ? E('span', { 'class': 'u-muted' }, [ r.error ]) : E('span', { 'class': 'u-up' }, [ '↑ ', mbps(r.up) ]) ],
				[ _('Added delay'), (r) => delayInfo(r)?.label || '-' ],
				[ _('Latency'), (r) => {
					const parts = [];
					if (r.latency != null) parts.push(_('idle %s ms').format(r.latency));
					if (r.downLatency != null) parts.push(_('download %s ms').format(r.downLatency));
					if (r.upLatency != null) parts.push(_('upload %s ms').format(r.upLatency));
					return parts.length ? parts.join(' · ') : '-';
				} ],
				[ _('Jitter'), (r) => r.jitter != null ? `${r.jitter} ms` : '-', 'hide-sm' ],
				[ _('Server'), (r) => server(r.server), 'hide-sm' ],
				[ _('Path'), (r) => path(r), 'hide-sm' ],
				[ _('Engine'), (r) => engine(r.engine) || '-', 'hide-sm' ],
				[ _('Started By'), (r) => r.trigger == 'schedule' ? _('Schedule') : _('Manual'), 'hide-sm' ]
			], hist.slice(0, 20), null, _('No speed tests yet. Run one below to see results here.')),
			delayAdvice(last, advice, set, readonly)
		];
	}
});
