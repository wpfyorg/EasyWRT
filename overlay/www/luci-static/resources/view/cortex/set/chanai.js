'use strict';
'require view';
'require dom';
'require ui';
'require uci';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.set as set';
'require cortex.chanai as chanai';
'require rpc';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

/*
 * Settings › WiFi Optimization › Channel AI. Per radio: what
 * Channel AI sees now (channel, width, score, outside airtime), Scan now,
 * a proposed move with Apply / Keep Current, the nearby networks
 * from the last scan and the channels it may use; then its settings
 * (staged UCI, applied with Save & Apply) and the history of changes and
 * waits.
 *
 * Channel AI changes the channel only, by a channel switch announcement:
 * never the width or the power, never a WiFi restart. Off-channel scans
 * happen only in the nightly window or after "Scan now".
 * Licensed to the public under the Apache License 2.0.
 */

const { ago, when, full, pct, dbm, score, sentence } = chanai.fmt;
const STAGE = {
	switch: _('switching'),
	check1: _('first check, 1 minute after the switch'),
	check2: _('last check, 5 minutes after the switch'),
	rollback_pending: _('a check failed; switching back waits until it is safe'),
	rollback: _('switching back')
};
/* states of a stopped or switched-off Channel AI (set by rpcd) */
const STALE = { off: 1, stopped: 1 };

/* a job runs on the radio: the daemon's busy flag (status radios[].busy),
   on an older daemon its job alone */
const busy = (r) => r.busy ?? !!r.job;

/* a list of channels -> "1, 6 and 11" with fmt _('%s and %s'), or
   "1, 6 or 11" with _('%s or %s') */
const joinList = (l, fmt) => l.length > 1 ? fmt.format(l.slice(0, -1).join(', '), l[l.length - 1]) : String(l[0] ?? '');

const ch = (c) => c?.channel != null ? _('Ch %d').format(c.channel) : '-';

const width = v => v ? _('%d MHz').format(v) : '—';
const facts = rows => E('dl', { class: 'ew-ai-facts' }, rows.map(([label, value]) =>
	E('div', {}, [E('dt', {}, [label]), E('dd', {}, [String(value ?? '—')])])));

function panel(title, meta, body, id) {
	const box = set.box(title, null, body, null, id);
	box.querySelector('.u-sbox-h').appendChild(E('small', {}, [meta]));
	return box;
}

function legend(items) {
	return E('div', { class: 'ew-ai-key' }, items.map(([tone, label]) =>
		E('span', {}, [E('span', { class: `u-dot ${tone}` }), label])));
}

function airtime(r) {
	const samples = (r.samples || []).slice(-60);
	const peak = Math.max(0, ...samples.map(([,v]) => Number.isFinite(v) ? v : 0));
	const scale = Math.max(0.6, Math.ceil(peak * 10) / 10);
	const tone = v => !Number.isFinite(v) ? '' : v < 0.3 ? 'ok' : v <= 0.4 ? 'warn' : 'bad';
	const span = samples.length > 1 ? samples.at(-1)[0] - samples[0][0] : 0;
	const duration = span >= 60 ? _('%d min').format(Math.round(span / 60)) : _('%d s').format(span);
	const ticks = [...new Set([0, Math.floor(samples.length / 2), samples.length - 1])];
	return panel(_('Outside airtime'), [_('%d samples').format(samples.length), span > 0 && duration].filter(Boolean).join(' · '), [
		E('div', { class: 'ew-ai-value' }, [E('strong', { class: tone(r.ext_busy) }, [pct(r.ext_busy)]), ago(r.last_sample)]),
		samples.length > 1 ? E('div', { class: 'ew-ai-chart' }, [
			E('div', {}, [scale, scale / 2, 0].map(v => E('span', {}, [pct(v)]))),
			E('div', { class: 'ew-ai-bars' }, samples.map(([time, value]) => E('span', {
				class: tone(value), title: `${full(time)}: ${pct(value)}`,
				style: `height:${Number.isFinite(value) ? Math.max(0, value * 100 / scale) : 0}%`
			}))),
			E('div', {}, ticks.map(i => E('time', { title: full(samples[i][0]) }, [when(samples[i][0])])))
		]) : E('small', {}, [_('Waiting for more samples.')]),
		E('div', { class: 'ew-ai-line' }, [_('Noise %s').format(dbm(r.noise)),
			r.score != null ? _('Score %s').format(score(r.score)) : '',
			legend([['ok', _('Low <30%')], ['warn', _('Medium 30–40%')], ['bad', _('High >40%')]])])
	]);
}

function comparison(r, compact) {
	const { current: a, proposed: b } = r.plan;
	const metric = (label, key, format = v => String(v ?? '—')) => {
		const better = key === 'channel' || (a[key] != null && b[key] != null && b[key] < a[key]);
		return [label, format(a[key]), E('strong', { class: better ? 'u-ok' : null }, [format(b[key])])];
	};
	const rows = [metric(_('Channel'), 'channel'), metric(_('Width'), 'width', v => width(v || r.width)),
		metric(_('Outside airtime'), 'ext_busy', pct)];
	if (!compact) rows.push(metric(_('Overlapping networks'), 'neighbours'), metric(_('Same-channel networks'), 'cochannel'), metric(_('Noise'), 'noise', dbm));
	rows.push(metric(compact ? _('Channel cost') : _('Score (lower is better)'), 'score', score));
	const table = set.table([[_('Metric'), row => row[0]], [_('Current'), row => row[1]], [_('Proposed'), row => row[2]]], rows);
	table.classList.add('ew-ai-compare');
	return table;
}

function rollback(p) {
	return E('div', { class: 'ew-ai-rollback' }, [E('strong', {}, [_('Automatic rollback')]),
		E('p', {}, [_('Channel AI checks the connection after 1 and 5 minutes. If a check fails, it tries to return to channel %d as soon as it is safe.').format(p.current.channel)])]);
}

const inventory = rpc.declare({ object: 'easywrt.aps', method: 'list', params: ['light'], reject: true });
const remoteRead = rpc.declare({ object: 'easywrt.aps', method: 'channel_read', params: ['mac', 'action'], reject: true });
const remoteWrite = rpc.declare({ object: 'easywrt.aps', method: 'channel_write', params: ['mac', 'action', 'radio', 'plan_id'], reject: true });

async function routeAllowed(path) {
	if (typeof ui == 'undefined' || !ui.menu?.load) return false;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false;
	} catch (e) { return false; }
}

const isObj = (v) => !!v && typeof v == 'object' && !Array.isArray(v);
const paired = (allowed = false) => allowed
	? inventory(true).then(x => (isObj(x) && Array.isArray(x.aps) ? x.aps : []).filter(a => isObj(a) && a.source === 'native' && !a.pending)).catch(() => [])
	: Promise.resolve([]);
const status = (ap, allowed = true) => ap
	? (allowed ? remoteRead(ap.mac, 'status').then(s => isObj(s) && Array.isArray(s.radios) && s.radios.every(isObj) ? s : null).catch(() => null) : Promise.resolve(null))
	: chanai.status();
const events = (ap, range, allowed = true) => ap
	? (allowed ? remoteRead(ap.mac, range).then(x => isObj(x) && Array.isArray(x.events) ? x.events.filter(isObj) : []).catch(() => []) : Promise.resolve([]))
	: chanai.history(range);

// Reports without channel width can only establish primary-channel overlap.
function conflicts(nodes, owner, channel) {
	return nodes.filter(n => n.id !== owner && n.channels.some(c => c === channel ||
		(c <= 14 && channel <= 14 && Math.abs(c - channel) < 5))).map(n => n.name);
}

return view.extend({
	async load() {
		if ((location.pathname || '').indexOf('/admin/settings/wifi/chanai') >= 0)
			history.replaceState(null, '', location.pathname.replace('/admin/settings/wifi/chanai', '/admin/wifi/chanai') + location.search + location.hash);
		this.apRoute = await routeAllowed([ 'admin', 'settings', 'accesspoints' ]);
		this.wifiRoute = await routeAllowed([ 'admin', 'wifi' ]);
		this.steeringRoute = await routeAllowed([ 'admin', 'settings', 'profiles' ]);
		this.writable = typeof set.canWrite == 'function' ? (await set.canWrite([ 'admin', 'wifi', 'chanai' ])) !== false : true;
		this.aps = await paired(this.apRoute);
		const target = new URLSearchParams(location.search).get('ap');
		this.ap = this.apRoute ? this.aps.find(a => a.id === target && a.chanai) : null;
		this.invalidTarget = target && !this.ap;
		return Promise.all([ set.useStyles().catch(() => null), status(this.ap, this.apRoute), this.ap ? null : chanai.settings(), events(this.ap, '24h', this.apRoute),
			this.ap ? {} : set.radios().catch(() => ({})), uci.load('wireless').catch(() => null),
			data.loadCss('optimization').catch(() => null), data.loadCss('chanai').catch(() => null), this.ap ? chanai.status() : null ]);
	},

	render([ , st, cfg, hist, rinfo, , , , local ]) {
		this.local = local;
		this.map = E('div');
		this.chooser = this.networkChooser();
		this.st = isObj(st) && Array.isArray(st.radios) && st.radios.every(isObj) ? st : null;
		this.cfg = isObj(cfg) ? cfg : null;
		this.hist = Array.isArray(hist) ? hist.filter(isObj) : [];
		this.range = '24h';
		this.rinfo = isObj(rinfo) ? rinfo : {};
		this.pending = null;
		this.note = null;
		this.root = E('div', { 'class': 'u-set ew-opt ew-ai' });

		const radios = this.radios();
		const m = /^#(\w+)$/.exec(location.hash);
		const pick = radios.filter((r) => m && r.name == m[1])[0] || radios.filter((r) => r.band == '5g')[0] || radios[0];

		this.sel = pick?.name || null;
		this.live = E('div', { class: 'ew-ai-live' });
		this.histNode = E('div');

		if (!this.st && !this.cfg && !this.invalidTarget) {
			dom.content(this.root, [ chanai.tabs('chanai', true, this.steeringRoute), this.chooser,
				set.info(_('Channel AI is not answering. It may still be starting; reload this page in a minute. Check that Channel AI is enabled and its service is running.')) ]);

			return this.root;
		}

		if (this.invalidTarget || !radios.length) {
			this.drawMap();
			dom.content(this.root, [ chanai.tabs('chanai', true, this.steeringRoute), this.chooser, set.info(this.invalidTarget || this.ap ? _('This AP is unavailable. Check Channel AI access on the Access Points page.') : _('No WiFi radios were detected.')), this.map ]);
			return this.root;
		}

		const radio = cui.cap(radios.map(r => ({ id: r.name, label: radios.some(x => x !== r && x.band === r.band) ?
			[chanai.BAND[r.band], r.name].filter(Boolean).join(' · ') : chanai.BAND[r.band] || r.name })), this.sel, id => {
			this.sel = id;
			history.replaceState(null, '', `#${this.sel}`);
			this.note = null;
			this.drawLive();
			this.drawHistory();
		}, 'u-cap-sm');
		radio.setAttribute('aria-label', _('Radio'));
		this.current = E('div', { role: 'status' });
		this.scan = E('button', { type: 'button', class: 'btn', id: 'chanai-scan-btn', 'aria-describedby': 'chanai-scan-help', click: () => this.confirmOptimize(chanai.radio(this.st, this.sel)) }, [_('Scan now')]);
		this.alerts = E('div');
		this.env = E('div');
		this.scanKey = null;
		this.summary = E('div');
		this.mode = E('span');
		const settings = panel(_('Scan settings'), this.mode, [this.summary, cfg ? this.settingsBox() : '']);
		dom.content(this.root, [
			chanai.tabs('chanai', true, this.steeringRoute),
			this.writable !== false ? '' : (typeof set.readOnlyNote == 'function' ? set.readOnlyNote() : ''),
			this.chooser, this.alerts,
			E('div', { class: 'ew-ai-line' }, [this.current, E('div', { class: 'ew-ai-actions' }, [radio, this.writable !== false ? this.scan : ''])]),
			this.map, this.live, E('div', { class: 'ew-ai-grid' }, [this.env, settings]), this.histNode
		]);
		this.drawLive();
		this.drawHistory();
		this.sig = this.signature();
		data.poll(() => this.refresh(), 5);

		return this.root;
	},

	networkChooser() {
		if (!this.aps?.length && !this.invalidTarget) return '';
		const picker = E('select', { 'aria-label': _('Access point') }, [E('option', { value: '' }, [_('This router')]),
			...this.aps.map(a => E('option', { value: a.id, disabled: a.chanai ? null : '' }, [a.name, a.chanai ? '' : a.online ? _(' (reporting only)') : _(' (offline)')]))]);
		picker.value = this.invalidTarget ? '-' : this.ap?.id || '';
		picker.onchange = () => {
			const url = new URL(location.href);
			url.hash = '';
			if (picker.value) url.searchParams.set('ap', picker.value);
			else url.searchParams.delete('ap');
			location.assign(url.href);
		};
		this.progress = E('span', { role: 'status' });
		const scan = E('button', { type: 'button', class: 'btn', click: () => this.modal(_('Scan the network?'), [
			E('p', {}, [_('Scans run one at a time on this router and participating APs. Devices may pause briefly. No changes are applied. Keep this page open until the scans finish.')])
		], _('Scan network'), () => this.scanNetwork(scan, picker)) }, [_('Scan network')]);
		return E('div', { class: 'ew-ai-line' }, [E('label', {}, [_('Access point'), ' ', picker]),
			this.writable !== false && this.aps.some(a => a.chanai) ? scan : '', this.progress,
			this.apRoute === true ? E('a', { class: 'u-link', href: L.url('admin/settings/accesspoints') }, [_('Manage access points')]) : '']);
	},

	async scanNetwork(button, picker) {
		if (this.writable === false || this.scanning) return;
		this.scanning = button.disabled = picker.disabled = true;
		this.drawLive();
		let count = 0;
		const remoteAllowed = this.apRoute !== false;
		const remoteAps = remoteAllowed ? (this.aps || []).filter(a => a.chanai) : [];
		try {
			for (const ap of [null, ...remoteAps]) {
				const st = await status(ap, remoteAllowed);
				if (!st) throw new Error();
				if (!st.running || !st.enabled) continue;
				for (const r of (Array.isArray(st.radios) ? st.radios : [])) {
					if (!isObj(r) || !this.root.isConnected) return;
					if (!r.up || !r.enabled_ai || busy(r) || r.plan || r.scan?.supported === false) continue;
					this.progress.textContent = _('Scanning %s · %s').format(ap?.name || _('This router'), chanai.BAND[r.band] || r.name);
					const result = ap ? await remoteWrite(ap.mac, 'optimize', r.name, '') : await chanai.optimize(r.name, false);
					if (!result?.queued || !result.id) throw new Error();
					const deadline = Date.now() + 90000;
					for (;;) {
						await new Promise(resolve => setTimeout(resolve, 3000));
						if (!this.root.isConnected) return;
						const latest = chanai.radio(await status(ap, remoteAllowed), r.name);
						if (!latest || Date.now() > deadline) throw new Error();
						if (latest.last_request?.id !== result.id || busy(latest)) continue;
						if (!latest.last_request.ok) throw new Error();
						count++;
						break;
					}
				}
			}
			this.progress.textContent = count ? _('Radios scanned: %d. Select an AP to review.').format(count) : _('No eligible radios. Check for pending proposals.');
		} catch {
			this.progress.textContent = _('Scan sequence stopped. Check the AP’s scan history before retrying.');
		} finally {
			this.scanning = button.disabled = picker.disabled = false;
			this.drawLive();
		}
	},

	nodes() {
		const channels = s => (Array.isArray(s?.radios) ? s.radios : []).filter(r => isObj(r) && r.up && r.channel).map(r => r.channel);
		return [{ id: '', name: _('This router'), channels: channels(this.ap ? this.local : this.st) },
			...(this.aps || []).filter(isObj).map(a => ({ ...a, channels: !a.online ? [] : a.id === this.ap?.id && this.st ? channels(this.st) :
				[...new Set(a.channels || (a.clients || []).map(c => c.channel).filter(Boolean))] }))];
	},

	drawMap() {
		if (!this.aps?.length) return dom.content(this.map, '');
		const nodes = this.nodes();
		const shared = a => a.channels.filter(c => conflicts(nodes, a.id, c).length);
		dom.content(this.map, panel(_('Network channels'), '', [set.table([
			[_('Access point'), a => a.name], [_('Primary channels'), a => a.channels.join(', ') || '—'],
			[_('Recommendation'), a => a.online === false ? _('Offline') : !a.channels.length ? _('No channel report') :
				shared(a).length ? _('Check overlap on %s').format(shared(a).join(', ')) : _('No primary overlap')]
		], nodes), E('p', { class: 'u-fhelp' }, [_('Wide channels can overlap even with different primary channels. Scan one access point at a time.')])]));
	},

	/* every radio: the daemon's list, then wireless radios it has not reported */
	radios() {
		const out = (Array.isArray(this.st?.radios) ? this.st.radios : []).filter(isObj)
			.map((r) => ({ name: r.name, band: r.band }));

		if (!this.ap && !this.invalidTarget) (uci.sections('wireless', 'wifi-device') || []).forEach((d) => {
			if (!out.some((r) => r.name == d['.name']))
				out.push({ name: d['.name'], band: data.bandOf(d, this.rinfo) });
		});

		return out.sort((a, b) => String(a.band).localeCompare(String(b.band)) || String(a.name).localeCompare(String(b.name)));
	},

	/* what changes when a run or a move ends: then the history is reread */
	signature() {
		return JSON.stringify((Array.isArray(this.st?.radios) ? this.st.radios : []).filter(isObj)
			.map((r) => [ r.name, r.state, r.last_move, r.last_run?.t, r.last_request?.id, r.plan?.id ]));
	},

	refresh() {
		const remoteAllowed = this.apRoute !== false;
		return Promise.all([status(this.ap, remoteAllowed), paired(this.apRoute === true), this.ap ? chanai.status() : null]).then(([st, aps, local]) => {
			this.aps = aps;
			if (!remoteAllowed) this.ap = null;
			this.local = local;
			this.st = isObj(st) && Array.isArray(st.radios) && st.radios.every(isObj) ? st : null;
			this.drawLive();
			if (!this.st) return;

			const sig = this.signature();

			if (sig != this.sig) {
				this.sig = sig;
				return this.loadHistory();
			}
		});
	},

	loadHistory() {
		const range = this.range;
		return events(this.ap, range).then((h) => {
			if (range !== this.range) return;
			this.hist = h;
			this.drawHistory();
		});
	},

	/* ------------------------------------------------------------------
	 * the selected radio: status, plan, nearby networks, channels
	 * --------------------------------------------------------------- */

	drawLive() {
		this.drawMap();
		const st = this.st;
		const r = chanai.radio(st, this.sel);
		const band = this.radios().filter((x) => x.name == this.sel)[0]?.band;

		if (this.pending && r?.last_request?.id == this.pending.id) {
			const lr = r.last_request;

			if (!lr.ok)
				this.note = { radio: r.name, cmd: lr.cmd, error: lr.error, plan_id: this.pending.plan_id };

			this.pending = null;
		}

		const open = this.live.querySelector('.ew-limits')?.open;
		const block = this.optimizeBlock(r);
		this.scan.disabled = this.scanning || !!block;
		this.scan.title = block || '';
		if (block) this.scan.setAttribute('aria-describedby', 'chanai-scan-help');
		else this.scan.removeAttribute('aria-describedby');
		dom.content(this.current, st ? this.statusBox(r) : set.info(_('Channel AI is not answering. Showing saved settings.')));
		const active = st?.enabled && st.running && r?.up && !STALE[r.state];
		dom.content(this.alerts, [this.note?.radio === this.sel ? this.noteNode(r) : '',
			active && r.enabled_ai && r.plan ? this.planBox(r) : '']);
		dom.content(this.live, [
			active && r.last_sample ? airtime(r) : '',
			r?.channels?.length ? this.chanBox(r, band, open) : ''
		]);
		const scanKey = `${this.sel}:${r?.last_run?.t}`;
		if (this.scanKey !== scanKey) {
			dom.content(this.env, this.envBox(r));
			this.scanKey = scanKey;
		}
		if (!st) {
			dom.content(this.mode, '');
			dom.content(this.summary, '');
		}
	},

	statusBox(r) {
		const st = this.st;
		const iw = this.rinfo[this.sel]?.iwinfo;
		const state = !st.enabled ? 'off' : !st.running || !r ? 'stopped' : r.state || 'disabled';
		const stale = !!STALE[state];
		const now = Date.now() / 1000;
		let what;

		if (state == 'off')
			what = [ _('Channel AI is off. Turn on Channel AI under Scan settings, then save and apply.'), ' ',
				E('button', { type: 'button', class: 'u-link', click: () => this.openSettings() }, [ _('Open Scan settings') ]) ];
		else if (state == 'stopped')
			what = _('Channel AI is not running, so nothing below is live. Check that it is enabled and that the router supports it, then apply the change.');
		else if (!r?.up)
			what = _('Channel AI starts on this radio when the radio is turned on.');
		else if (state == 'excluded' && r.uplink)
			what = _('This radio carries the WiFi Internet connection, so it uses the channel of the network it joined. Channel AI leaves it alone.');
		else if (state == 'excluded' && r.unsupported)
			what = r.unsupported == 'no_csa' ? _('This hostapd does not support channel switching. Channel AI will not scan or move this radio.') :
				_('Channel AI requires a dedicated 2.4 or 5 GHz mac80211 access point.');
		else if (state == 'excluded')
			what = _('This radio is excluded. Include it in Scan settings.');
		else if (state == 'deferred')
			what = r.reason ? _('%s. Channel AI will try again in a few minutes.').format(sentence(chanai.reason(r.reason))) : _('Waiting for a quieter moment.');
		else if (state == 'idle' && r.reason == 'daily_limit')
			what = _('Watching this channel. No automatic move until %s: %s.').format(when(r.next_auto_move) || '-', chanai.reason(r.reason));
		else if (state == 'confirming')
			what = _('A better channel showed up. Channel AI checks again in about a minute before it proposes it.');
		else if (r.job)
			what = _('From %s to %s: %s.').format(ch(r.job.from), ch(r.job.to), STAGE[r.job.stage] || r.job.stage) +
				(r.job.stage == 'rollback_pending' && r.reason ? ' ' + _('Waiting because %s.').format(chanai.reason(r.reason)) : '');

		if (this.pending && this.pending.radio == this.sel)
			what = _('Request sent. Waiting for Channel AI…');

		const current = r?.up && !stale ? r : null;
		const channel = current?.channel ?? iw?.channel;
		const night = !st.nightly || !r?.enabled_ai || stale ? _('Off') : [st.window?.slot || st.window?.start,
			st.nightly_apply ? _('Automatic') : _('Suggest only')].filter(Boolean).join(' · ');
		const lr = r?.last_run;

		const block = this.optimizeBlock(r);
		const band = chanai.BAND[r?.band] || this.sel;
		const scanned = when(r?.last_scan || lr?.t);
		const watching = state == 'idle' || state == 'proposed';
		const channels = r?.channels || [];
		this.mode.className = watching ? 'u-ok' : '';
		dom.content(this.mode, watching ? _('Monitoring') : chanai.STATE[state] || state);
		dom.content(this.summary, [facts([
			[_('Last scan'), scanned || _('Not yet')], [_('Nightly scan'), night],
			[_('Connected devices'), current?.stations != null ? _('%d on %s').format(current.stations, band) : '—'],
			[_('History range'), this.range == '7d' ? _('Last 7 days') : _('Last 24 hours')],
			[_('Allowed channels'), channels.length ? _('%d of %d').format(channels.filter(c => c.usable).length, channels.length) : '—']
		]), r?.last_move ? E('p', {}, [_('Last switch: %s.').format(when(r.last_move)),
			r.next_auto_move > now ? _(' Next automatic switch after %s.').format(when(r.next_auto_move)) : '']) : '']);
		return [E('div', { class: 'ew-ai-title' }, [cui.dot(watching ? 'ok' : 'warn'),
			watching ? _('Channel AI is monitoring') : chanai.STATE[state] || state]),
			E('small', {}, [[band, channel && _('Ch %d').format(channel), current?.width && width(current.width),
				scanned && _('Scanned %s').format(scanned)].filter(Boolean).join(' · ')]),
			what ? E('p', {}, [].concat(what)) : '', block ? E('div', { id: 'chanai-scan-help' }, [set.info(block)]) : ''];
	},

	openSettings() {
		const box = this.root.querySelector('.ew-ai-settings');
		if (!box) return;
		box.open = true;
		box.scrollIntoView?.({ block: 'nearest' });
		box.querySelector('input[type=checkbox]')?.focus();
	},

	/* Why a manual scan cannot run now, or null. */
	optimizeBlock(r) {
		const st = this.st;

		if (!st?.enabled) return _('Turn on Channel AI under Scan settings, then save and apply.');
		if (!st.running) return _('Channel AI is not running yet. Save and apply to start it.');
		if (!r?.up) return _('Turn this radio on first.');
		if (!r.enabled_ai) return _('This radio is left out of Channel AI. Include it under Scan settings.');
		if (STALE[r.state]) return _('Channel AI is not running yet.');
		if (busy(r) || (this.pending && this.pending.radio == r.name)) return _('Channel AI is busy with this radio. Wait for it to finish.');
		if (r.scan?.supported === false) return chanai.error('scan_unsupported');
		/* the daemon checks the line only before a scan or a switch: an old
		   reading must not keep the button disabled */
		if (st.call?.active && (st.updated || 0) - (st.call.t || 0) < 120) return _('A phone call is in progress. Try again after the call.');

		return null;
	},

	/* the last request failed: say why; busy devices may be overridden */
	noteNode(r) {
		const n = this.note;
		const again = this.writable !== false && !this.ap && chanai.FORCEABLE[n.error] && (n.cmd == 'optimize' || (n.cmd == 'apply' && r?.plan?.id == n.plan_id));

		return E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [
			n.cmd == 'apply' ? _('The channel was not changed. %s').format(chanai.error(n.error, n.message, this.st)) :
				n.cmd == 'dismiss' ? chanai.error(n.error, n.message, this.st) : _('The scan did not run. %s').format(chanai.error(n.error, n.message, this.st)),
			again ? E('span', {}, [ ' ', E('button', { 'type': 'button', 'class': 'u-link', 'click': () => n.cmd == 'apply' ?
				this.confirmApply(r, true) : this.confirmOptimize(r, true) }, [ n.cmd == 'apply' ? _('Switch anyway') : _('Scan anyway') ]) ]) : ''
		]) ]);
	},

	modal(title, body, label, go, danger, cancel = _('Cancel')) {
		ui.showModal(title, [
			...body, E('div', { class: 'button-row' }, [
				E('button', { class: 'btn', click: ui.hideModal }, [cancel]),
				E('button', { class: `btn ${danger ? 'cbi-button-negative' : 'cbi-button-action'} important`, click: () => { ui.hideModal(); go(); } }, [label])
			])
		], 'ew-ai-modal');
	},

	/* queue a request; the daemon's answer arrives in status (last_request) */
	send(radio, cmd, local, plan_id) {
		if (this.writable === false) return Promise.resolve(null);
		this.note = null;
		const remoteAllowed = this.apRoute !== false;
		const p = this.ap
			? (remoteAllowed ? remoteWrite(this.ap.mac, cmd, radio, plan_id || '').catch(() => ({ error: 'unavailable' })) : Promise.resolve({ error: 'unavailable' }))
			: Promise.resolve().then(local).catch(() => ({ error: 'unavailable' }));

		return p.then((res) => {
			if (res.ok)
				this.pending = { id: res.id, radio: radio, cmd: cmd, plan_id: plan_id };
			else
				this.note = { radio: radio, cmd: cmd, error: res.error, message: res.message, plan_id: plan_id };

			this.drawLive();

			return res.ok ? this.refresh() : null;
		});
	},

	confirmOptimize(r, force) {
		if (this.writable === false) return;
		const band = [this.ap?.name, chanai.BAND[r.band] || r.name].filter(Boolean).join(' · ');

		this.modal(_('Scan %s now?').format(band), [
			E('p', {}, [_('Channel AI measures airtime, noise and nearby networks on %s.').format(band)]),
			facts([[_('Radio'), band], [_('Current channel'), [r.channel, r.width && width(r.width)].filter(Boolean).join(' · ') || '—'],
				[_('Connected devices'), r.stations]]),
			E('div', { class: 'ew-ai-warning' }, [force ? _('Devices on this radio are busy. Scanning now may interrupt them.') :
				_('Scanning briefly takes this radio off its channel. Connected devices may pause for a few seconds. No channel is changed.')])
		], force ? _('Scan anyway') : _('Scan now'), () => this.send(r.name, 'optimize', () => chanai.optimize(r.name, force)), !!force);
	},

	confirmApply(r, force) {
		if (this.writable === false) return;
		const p = r.plan;

		if (!p) return;

		const overlap = conflicts(this.nodes(), this.ap?.id || '', p.proposed.channel);
		this.modal(_('Apply channel %d?').format(p.proposed.channel), [
			E('strong', {}, [this.ap?.name || _('This router')]),
			overlap.length ? set.info(_('Proposed channel overlaps %s. Keep the current channel unless a scan confirms better performance.').format(overlap.join(', '))) : '',
			E('p', {}, [_('The %s radio moves from channel %d to channel %d at the same width.').format(chanai.BAND[r.band] || r.name, p.current.channel, p.proposed.channel)]),
			comparison(r, true), rollback(p),
			force ? E('div', { class: 'ew-ai-warning' }, [_('Devices on this radio are busy. Switching now may interrupt them.')]) : ''
		], force ? _('Switch anyway') : _('Apply channel %d').format(p.proposed.channel),
			() => this.send(r.name, 'apply', () => chanai.apply(r.name, p.id, force), p.id), !!force, _('Keep current'));
	},

	planBox(r) {
		const p = r.plan;
		const a = p.current, b = p.proposed;
		const band = chanai.BAND[r.band] || r.name;
		const saved = a.ext_busy != null && b.ext_busy != null ? Math.round((a.ext_busy - b.ext_busy) * 100) : null;
		const scanned = when(r.last_run?.t || p.created);
		const working = this.scanning || busy(r) || (this.pending && this.pending.radio == r.name);
		const meta = [
			chanai.TRIGGER[p.trigger] || p.trigger,
			p.confirmed_by == 'scans' ? _('confirmed by two scans') : p.confirmed_by == 'samples' ? _('confirmed over three minutes') : null
		].filter(Boolean).join(' · ');

		return E('div', { class: 'ew-ai-plan' }, [
			E('div', { class: 'ew-ai-line' }, [E('div', {}, [
				E('div', { class: 'ew-ai-title' }, [cui.dot('warn'), p.forced ? _('New channel recommended for %s').format(band) : _('A better channel was found for %s').format(band)]),
				E('small', {}, [[scanned && _('Scanned %s').format(scanned), p.expires && _('Expires %s').format(when(p.expires))].filter(Boolean).join(' · ')])
			]), this.writable !== false ? E('div', { class: 'ew-ai-actions' }, [
				E('button', { type: 'button', class: 'btn', disabled: working ? '' : null,
					click: () => this.send(r.name, 'dismiss', () => chanai.dismiss(r.name, p.id), p.id) }, [_('Keep current')]),
				E('button', { type: 'button', class: 'btn cbi-button-action important', disabled: working ? '' : null,
					click: () => this.confirmApply(r, false) }, [_('Apply channel %d').format(b.channel)])
			]) : '']),
			E('div', { class: 'ew-ai-grid' }, [
				panel(_('Current and proposed'), [band, width(r.width)].join(' · '), [comparison(r),
					E('div', { class: 'ew-ai-line' }, [_('Channel width stays the same.'), _('The score estimates channel cost.')])]),
				panel(_('Why this channel'), band, [
					E('p', {}, [sentence(p.reason) || (p.forced ? '' : _('%s looks quieter than %s.').format(ch(b), ch(a)))]),
					p.forced ? set.info(_('The current channel is no longer allowed (by your channel plan or the radio rules), so this move is recommended even without a gain.')) : '',
					facts([[_('Score'), `${score(a.score)} → ${score(b.score)}`],
						[_('Outside airtime saved'), saved == null || saved < 0 ? '—' : _('%d points').format(saved)],
						[_('Scan timestamp'), scanned], [_('Proposal expires'), when(p.expires)]]), rollback(p)
				])
			]), E('div', { class: 'ew-ai-next' }, [_('%s devices may briefly reconnect during the move to channel %d.').format(band, b.channel),
				E('small', {}, [meta])])
		]);
	},

	envBox(r) {
		const lr = r?.last_run;
		const n = lr?.neighbours || [];
		const box = panel(_('Nearby networks'), lr?.t ? _('Scanned %s').format(when(lr.t)) : '', [
			set.table([
				[ _('Network'), (x) => x.ssid ? E('strong', {}, [ x.ssid ]) : E('span', { 'class': 'u-muted' }, [ _('(hidden)') ]) ],
				[ _('Channel'), (x) => x.channel != null ? String(x.channel) : '-' ],
				[ _('Width'), (x) => x.width ? _('%d MHz').format(x.width) : '-' ],
				[ _('Signal'), (x) => dbm(x.signal) ]
			], n.slice(0, 64), null, lr ? _('No nearby networks found.') : _('No scan results yet.')),
			lr ? E('small', {}, [[chanai.TRIGGER[lr.trigger] || lr.trigger,
				lr.proposed ? _('proposed %s').format(ch(lr.proposed)) : sentence(lr.reason) || _('no better channel'),
				lr.best && !lr.proposed && lr.best.channel != lr.current?.channel ? _('best other: %s, score %s').format(ch(lr.best), score(lr.best.score)) : ''].filter(Boolean).join(' · ')]) : ''
		], 'chanai-env');
		box.classList.add('ew-ai-env');
		return box;
	},

	chanBox(r, band, open) {
		const stateOf = (c) => {
			const now = r.running && r.up && c.channel == r.channel;
			if (now) return 'now';
			if (!c.usable) return c.reason == 'plan' ? 'off' : 'na';
			return c.dfs ? 'dfs' : 'on';
		};
		const stateLabel = { now: _('In use'), on: _('Enabled'), dfs: _('DFS'), off: _('Left out'), na: _('Not available') };
		const chips = r.channels.map((c) => {
			const state = stateOf(c);
			const detail = state == 'na' ? (chanai.CHAN_REASON[c.reason] || sentence(c.reason) || _('Not usable')) : '';
			const tip = detail ? `${stateLabel[state]}: ${detail}` : stateLabel[state];
			const text = `${c.channel} (${c.freq} MHz): ${tip}`;

			return set.chip(String(c.channel), `u-ai-${state}`, { 'title': text, 'aria-label': text, 'data-state': state });
		});
		const why = {};

		r.channels.forEach((c) => { if (!c.usable && c.reason) (why[c.reason] ??= []).push(c.channel); });

		const caps = chanai.caps(r, this.rinfo[this.sel]?.iwinfo, band, true);
		const key = [['u-ai-now', _('In use')], ['u-ai-on', _('Enabled')], ['u-ai-dfs', _('DFS')], ['u-ai-off', _('Left out')], ['u-ai-na', _('Not available')]];
		return panel(_('Channel plan'), chanai.BAND[band] || r.name, [
			E('div', { class: 'ew-ai-value' }, [E('strong', {}, [r.up && r.channel ? _('Channel %d').format(r.channel) : ch(r)]),
				[r.width && width(r.width), r.running && r.up && r.channel && _('in use')].filter(Boolean).join(' · ')]),
			E('div', { class: 'ew-ai-channels' }, chips),
			E('div', { class: 'ew-ai-key' }, key.map(([ cls, label ]) =>
				E('span', {}, [ E('i', { class: `ew-ai-swatch ${cls}`, 'aria-hidden': 'true' }), label ]))),
			E('div', { class: 'ew-ai-line ew-ai-links' }, [
				this.ap || !this.wifiRoute ? '' : E('a', { class: 'u-link', href: `${L.url('admin/wifi')}#plan` }, [_('Edit Channel Plan')]),
				E('details', { class: 'ew-limits', open: open ? '' : null }, [E('summary', {}, [_('Channel limits')]),
					...Object.keys(why).map(k => E('p', {}, [E('strong', {}, [why[k].join(', ')]), ': ', chanai.CHAN_REASON[k] || sentence(k)])),
					E('p', {}, [_('Only complete %d MHz blocks in the channel plan are available.').format(r.width || 20)]),
					caps ? E('p', {}, [caps.dfs.text, ' ', caps.w160.text]) : ''])
			])
		]);
	},

	/* ------------------------------------------------------------------
	 * settings (uci cortex-chanai, staged in the session)
	 * --------------------------------------------------------------- */

	settingsBox() {
		const c = this.cfg;
		const f = new set.Form();
		const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Save') ]);
		const radios = this.radios();
		const lock = (text) => E('span', { 'class': 'u-lock' }, [ text, data.icon('lock') ]);
		/* the ranges are the router's (get_settings limits: chanai.uc LIMITS),
		   in the units typed here (scale: 100 for %, 1/1000 for KB); without
		   them the router's own check answers */
		const intIn = (k, scale) => {
			const l = c.limits?.[k];

			if (!Array.isArray(l)) return null;

			const lo = Math.ceil(Math.round(l[0] * scale * 1000) / 1000), hi = Math.floor(Math.round(l[1] * scale * 1000) / 1000);

			return (v) => /^[0-9]+$/.test(v) && +v >= lo && +v <= hi ? null : _('Enter %d-%d.').format(lo, hi);
		};
		const p100 = (v) => String(Math.round((+v || 0) * 100));
		const std = joinList(chanai.default2g(this.st), _('%s and %s'));

		f.check('enabled', _('Channel AI'), !!c.enabled, _('Enable Channel AI'),
			{ help: _('Monitoring alone does not change channels. Nightly scans, automatic switching and saving a channel are separate options.') });
		if (radios.length)
			f.multi('radios', _('Radios'), radios.filter((r) => c.radios?.[r.name]?.enabled !== false).map((r) => r.name),
				radios.map((r) => [ r.name, [ chanai.BAND[r.band], r.name ].filter(Boolean).join(' · ') ]), { show: (v) => v.enabled });
		f.check('nightly', _('Nightly Optimization'), !!c.nightly, _('Scan for a better channel each night'), { show: (v) => v.enabled });
		f.radios('nightly_apply', _('Nightly Result'), c.nightly_apply ? '1' : '0',
			[ [ '1', _('Switch automatically') ], [ '0', _('Only suggest; I apply it') ] ], { show: (v) => v.enabled && v.nightly,
				help: _('A nightly suggestion waits on this page for 24 hours. Apply still checks that the radio has not changed channel since.') });
		f.input('window_start', _('Window Starts'), c.window_start, { type: 'time', show: (v) => v.enabled && v.nightly,
			validate: data.vHHMM });
		f.input('window_end', _('Window Ends'), c.window_end, { type: 'time', show: (v) => v.enabled && v.nightly,
			help: c.slot ? _('This router starts at %s, its own time inside the window, and retries every 10 minutes while it has to wait. At most one automatic move per radio a day.').format(c.slot) :
				_('Each router starts at its own time inside the window. At most one automatic move per radio a day.'),
			validate: (v, all) => data.vHHMM(v) || (v == all.window_start ? _('The window must not be empty.') : null) });
		f.check('remember_channel', _('Remember Channel'), !!c.remember_channel, _('Save a new channel to the WiFi settings'), { show: (v) => v.enabled,
			help: _('Off: a move lasts until WiFi restarts. On: a radio with a fixed channel keeps the new one (a radio on Auto stays on Auto). Written to flash at most once every 10 minutes.') });
		f.check('overlap_2g', _('Overlapping 2.4 GHz Channels'), !!c.overlap_2g, _('Also use 2.4 GHz channels between %s').format(std), { show: (v) => v.enabled,
			help: _('Off: on 2.4 GHz Channel AI uses only %s (those left on in the channel plan), which do not overlap. Leaving channels out never widens this.').format(std) });
		f.text(_('Skip While Busy'), lock(_('Channel AI checks for busy devices before scanning or switching channels.')));
		f.text(_('DFS Channels'), lock(c.dfs_locked ? _('Off: not offered on this firmware.') : _('Off')));
		f.fold();
		f.input('min_gain', _('Minimum Improvement (%)'), p100(c.min_gain), { adv: true, validate: intIn('min_gain', 100),
			help: _('A move is proposed only when the new channel scores at least this much better.') });
		f.input('stay_bonus', _('Stay Bonus (%)'), p100(c.stay_bonus), { adv: true, validate: intIn('stay_bonus', 100),
			help: _('The current channel counts this much better, so the radio does not flip between similar channels.') });
		f.input('max_stations', _('Skip Nightly Run Above (Devices)'), String(c.max_stations), { adv: true, validate: intIn('max_stations', 1),
			help: _('Nightly runs wait while more devices than this are connected.') });
		f.input('min_sta_ratio', _('Devices That Must Stay (%)'), p100(c.min_sta_ratio), { adv: true, validate: intIn('min_sta_ratio', 100),
			help: _('After a move, at least this share of devices must still be connected, or the radio switches back.') });
		f.input('busy_bytes', _('Busy Device (KB per minute)'), String(Math.round(c.busy_bytes / 1000)), { adv: true, validate: intIn('busy_bytes', 1 / 1000),
			help: _('A device that moves more than this in a minute counts as busy.') });
		f.input('call_bytes', _('Call-like Traffic (KB per minute)'), String(Math.round(c.call_bytes / 1000)), { adv: true, validate: intIn('call_bytes', 1 / 1000),
			help: _('Steady two-way traffic above this for two minutes looks like a WiFi call.') });

		let init = f.values();

		btn.addEventListener('click', () => {
			if (this.writable === false) return;
			msg.className = 'u-ebar-msg';

			if (!f.validate()) return;

			const v = f.values();
			const o = {};
			const changed = (k) => JSON.stringify(v[k]) != JSON.stringify(init[k]);

			[ 'enabled', 'nightly', 'remember_channel', 'overlap_2g' ].forEach((k) => { if (changed(k)) o[k] = !!v[k]; });
			if (changed('nightly_apply')) o.nightly_apply = v.nightly_apply == '1';
			[ 'window_start', 'window_end' ].forEach((k) => { if (changed(k)) o[k] = v[k]; });
			[ 'min_gain', 'stay_bonus', 'min_sta_ratio' ].forEach((k) => { if (changed(k)) o[k] = String(+v[k] / 100); });
			if (changed('max_stations')) o.max_stations = +v.max_stations;
			[ 'busy_bytes', 'call_bytes' ].forEach((k) => { if (changed(k)) o[k] = +v[k] * 1000; });
			if (v.radios && changed('radios')) {
				o.radios = {};
				radios.forEach((r) => o.radios[r.name] = v.radios.indexOf(r.name) >= 0);
			}

			if (!Object.keys(o).length) {
				dom.content(msg, _('Nothing changed.'));
				return;
			}

			btn.disabled = true;
			chanai.setSettings(o).then((res) => {
				if (!res.ok)
					throw new Error(res.fields ? _('Check the values: %s').format(Object.keys(res.fields).join(', ')) : chanai.error(res.error, res.message));

				init = v;
				dom.content(msg, _('Saved. Apply it with Save & Apply under Unsaved Changes.'));
				msg.className = 'u-ebar-msg u-ok';

				return ui.changes.init();
			}).catch((e) => {
				dom.content(msg, e.message);
				msg.className = 'u-ebar-msg u-bad';
			}).finally(() => { btn.disabled = false; });
		});
		f.refresh();
		if (this.writable === false)
			f.node.querySelectorAll('input, select, textarea, button:not(.u-fold)').forEach((el) => { el.disabled = true; });

		return E('details', { class: 'ew-ai-settings', id: 'chanai-settings', open: c.enabled ? null : '' }, [
			E('summary', {}, [_('Configure scan settings')]), f.node,
			this.writable !== false ? E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), E('div', { 'class': 'u-sacts' }, [ btn, msg ]) ]) : ''
		]);
	},

	/* ------------------------------------------------------------------
	 * history: moves, scans and waits, newest first
	 * --------------------------------------------------------------- */

	drawHistory() {
		const change = (e) => e.from && e.to ? `${e.from.channel} → ${e.to.channel}` : e.to ? `→ ${e.to.channel}` : e.from ? String(e.from.channel) : '-';
		const detail = (e) => {
			const parts = [];

			if (e.reason) parts.push(chanai.REASON[e.reason] ? sentence(chanai.REASON[e.reason]) : sentence(e.reason));
			if (e.score != null && e.proposed_score != null) parts.push(_('score %s → %s').format(score(e.score), score(e.proposed_score)));

			return parts.join(' · ') || '-';
		};
		const bad = { failed: 1, rolled_back: 1, detected: 1 };

		const range = cui.cap([ { id: '24h', label: _('24 hours') }, { id: '7d', label: _('7 days') } ], this.range, id => {
			this.range = id;
			this.drawLive();
			this.loadHistory();
		}, 'u-cap-sm');
		const box = set.box(_('Channel history'), null, [
			set.table([
				[ _('Time'), (e) => E('span', { 'title': full(e.t) }, [ when(e.t) ]) ],
				[ _('Channel'), (e) => change(e) ],
				[ _('Started by'), (e) => chanai.TRIGGER[e.trigger] || sentence(e.trigger) ],
				[ _('Result'), (e) => E('span', { 'class': bad[e.result] ? 'u-bad' : e.type == 'move' && e.result == 'ok' ? 'u-ok' : null }, [ chanai.result(e) ]) ],
				[ _('Details'), detail ]
			], this.hist.filter(e => e.radio === this.sel), null, this.range == '7d' ? _('No activity in the last 7 days.') : _('No activity in the last 24 hours.'))
		]);
		box.querySelector('.u-sbox-h').appendChild(range);
		dom.content(this.histNode, box);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
