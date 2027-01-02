'use strict';
'require view';
'require poll';
'require rpc';
'require dom';
'require ui';
'require uci';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.chart as chart';
'require cortex.dashw as dashw';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

let apModule = null;
let chanaiModule = null;
let nlbwModule = null;
let latencyModule = null;
let dnsActivityModule = null;
let storageModule = null;
let historyModule = null;
let sqmModule = null;

function injectedOptional(name) {
	if (name === 'nlbw') return typeof nlbw !== 'undefined' && nlbw ? nlbw : null;
	if (name === 'latency') return typeof latency !== 'undefined' && latency ? latency : null;
	if (name === 'activity') return typeof dnsActivity !== 'undefined' && dnsActivity ? dnsActivity : null;
	if (name === 'storage') return typeof storage !== 'undefined' && storage ? storage : null;
	if (name === 'history') return typeof history !== 'undefined' && history && typeof history.rrd === 'function' ? history : null;
	if (name === 'sqm') return typeof sqm !== 'undefined' && sqm && typeof sqm.widget === 'function' ? sqm : null;
	return null;
}

function getLoader() {
	if (typeof L != 'undefined' && L && typeof L.require == 'function') return L;
	if (typeof window != 'undefined' && window.L && typeof window.L.require == 'function') return window.L;
	return null;
}

function optionalModule(name, has) {
	const L = getLoader();
	if (!L) return Promise.resolve(null);
	let pending;
	try { pending = L.require(name); } catch (e) { return Promise.resolve(null); }
	return Promise.resolve(pending).catch(() => null).then((mod) => mod && has(mod) ? mod : null);
}

const widthOf = (htmode) => (/(\d+)$/.exec(htmode || '') || [])[1];
function radioStatus(st, name) {
	const r = (st?.radios || []).find((x) => x.name == name);
	return r ? { ...r, running: !!st.enabled && !!st.running } : null;
}
function dfsState(r) {
	if (!r || !r.running || !r.dfs || typeof r.dfs.available != 'boolean') return null;
	return r.dfs.available;
}
function w160State(r, modes) {
	const listed = modes && modes.length ? modes.some((m) => /^(VHT|HE|EHT)160$/.test(m)) : null;
	if (listed === false) return false;
	if (!r || !r.running || !r.width160 || typeof r.width160.available != 'boolean') return null;
	return !!r.width160.available;
}
async function routeAllowed(path) {
	if (typeof ui == 'undefined' || !ui.menu?.load) return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false;
	} catch (e) { return false; }
}
async function routeWritable(path) {
	if (typeof ui == 'undefined' || !ui.menu?.load) return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false && node.readonly !== true;
	} catch (e) { return false; }
}

function missingActivity(deps) {
	if (!deps || deps.ok === false || !deps.missing || !Array.isArray(deps.missing.activity))
		return [];
	return deps.missing.activity.filter((p) => p === 'nlbwmon' || p === 'luci-app-nlbwmon');
}


function loadSpeedtest() {
	const L = getLoader();
	if (!L) return Promise.resolve(null);
	let pending;
	try { pending = L.require('cortex.speedtest'); } catch (e) { return Promise.resolve(null); }
	return Promise.resolve(pending).catch(() => null).then((mod) => mod && typeof mod.widget == 'function' ? mod : null);
}

/*
 * Cortex dashboard (UniFi Network 11.1 layout): the console column (this
 * router, device chain, gateway, uptime, firmware state, the uplink with
 * its 24 h reachability, IPv4 address, period usage, live throughput with
 * a scrolling sparkline, internet latency and the speed test), Default
 * WiFi Speeds, the chart card (live traffic or collectd history,
 * a latency strip and the health bar) and the widget cards
 * (cortex/dashw.js). Styles: cortex/dash.css.
 *
 * cortex.live keeps five minutes of counters on the router. While visible,
 * follow the stream every two seconds or poll network.device as a fallback.
 * The source is the uplink's own device: the WAN device, or on a router that
 * reaches the Internet through its LAN, the one LAN port that is up.
 * Those counters come from the hardware (switch MIB, frame-engine GDM),
 * so flows the PPE forwards are included; the bridge (br-lan) only counts
 * what reaches the CPU. Licensed to the public under the Apache License 2.0.
 */

/* the hourly latency per WAN to the health target (/usr/libexec/cortex-health) */
const readHealth = rpc.declare({ object: 'easywrt', method: 'health', reject: true });
const callHealth = rpc.declare({ object: 'cortex.health', method: 'status', expect: { '': {} } });
const LIVE = 2000, SPAN = 300000, POINTS = SPAN / LIVE, AVG = 8000;
/* Internet uptime at least this share of latency probes answered (percent) is healthy */
const HEALTHY_PCT = 99;

function chartEmpty(title, text) {
	return E('div', { 'class': 'u-cgrid' }, [
		E('div', { 'class': 'u-cgrid-g' }, Array.from({ length: 6 }, () => E('i'))),
		E('div', { 'class': 'u-cgrid-m' }, [ cui.icon('chart-column'), E('div', {}, [ E('strong', {}, [ title ]), text ? E('span', {}, [ text ]) : '' ]) ])
	]);
}

function chainItem(icon, n, label) {
	const text = `${label}: ${n}`;
	return E('span', { 'class': 'u-chain-i', 'role': 'img', 'tabindex': '0', 'aria-label': text, 'data-tip': text }, [ cui.icon(icon), String(n) ]);
}

const upLong = (s) => data.fmtDuration(s, { long: true });
const upName = (u) => u.kind == 'repeater' ? _('WiFi Repeater') : data.netLabel(u.iface?.interface);

const liveHistory = rpc.declare({ object: 'cortex.live', method: 'history', params: [ 'uplink', 'source' ], nobatch: true, reject: true });
const sampleLive = rpc.declare({ object: 'cortex.live', method: 'sample', reject: true });
/* cloud add-on: this period's usage from earlier boots */
const cloudUsage = rpc.declare({ object: 'easywrt.cloud', method: 'usage', reject: true });
/* cloud add-on: 5-minute throughput backup for gaps after a reboot */
const cloudThroughput = rpc.declare({ object: 'easywrt.cloud', method: 'throughput', params: [ 'dev', 'since', 'until' ], nobatch: true, reject: true });
const counter = (v) => (typeof v == 'number' || (typeof v == 'string' && /^\d+$/.test(v))) &&
	Number.isSafeInteger(+v) && +v >= 0;
const validPair = (c) => Array.isArray(c) && counter(c[0]) && counter(c[1]);
const sourceKey = (d) => d ? `${d.name}:${!!d.facing}` : '';

function wanDev(i) {
	const name = [i?.device, i?.l3_device].find((n) => n && !n.startsWith('@'));
	return name && { name, label: data.netLabel(i.interface), facing: false };
}

/* A VPN default route describes the tunnel, not the underlying Internet link. */
function internetWans(s) {
	const u = s.uplink, active = u?.kind != 'lan' && u?.iface;
	const rank = (i) => {
		const primary = i === active || (active && i.interface === active.interface);
		const routes = (i.route || []).filter((r) => r.mask == 0 && ['0.0.0.0', '::'].includes(r.target));
		const route = routes.find((r) => r.target == '0.0.0.0') || routes[0];
		return [primary ? 0 : 1,
			route ? (route.target == '::' ? 1 : 0) : 2, +(route?.metric ?? i.metric ?? 0), i.interface == 'wan' ? 0 : 1];
	};
	const eligible = [active, ...s.wans].filter((i) => i?.up && i.interface != 'lan' &&
		![i.proto, s.netcfg?.[i.interface]?.proto].some((p) => ['wireguard', 'openvpn', 'tun'].includes(p)) &&
		!/^(?:tun|wg|tap)\d+$/.test(i.l3_device || i.device) && wanDev(i));
	return eligible.filter((i) => i.proto != '464xlat' || i === active ||
		!eligible.some((w) => w.interface == s.netcfg?.[i.interface]?.tunlink))
		.sort((a, b) => {
			const x = rank(a), y = rank(b);
			return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3] - y[3];
		}).map(wanDev);
}

function uplinkDev(s) {
	const w = internetWans(s)[0];
	if (w) return w;
	if (s.uplink?.kind != 'lan' || !s.lan) return null;
	const up = s.ports.filter((p) => p.up && p.device);
	if (up.length == 1)
		return { name: up[0].device, label: _('LAN uplink'), facing: false };
	const name = s.lan.l3_device || s.lan.device;
	return name ? { name, label: _('Local LAN bridge'), facing: true } : null;
}

/* a database kept in stock RAM paths starts again at every restart */
function usageLabel(s, periodStart, nlbwDir, snapAt, monthly, cloudExtra, portSince) {
	if (portSince) return _('Data Usage since %s').format(new Date(portSince).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
	const since = periodStart ? new Date(periodStart).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : null;
	const up = s.info?.uptime;
	const bootAt = Number.isFinite(up) && up >= 0 ? snapAt - up * 1000 : null;
	const ram = !nlbwDir || /^\/(var|tmp)\/lib\/nlbwmon\/?$/.test(nlbwDir);
	const lostAt = ram && cloudExtra == null && periodStart && bootAt != null && bootAt > new Date(periodStart).getTime() ? bootAt : null;
	return lostAt ? _('Data Usage since restart %s').format(new Date(lostAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }))
		: monthly ? _('Monthly Data Usage') : since ? _('Data Usage since %s').format(since) : _('Data Usage');
}

return view.extend({
	usageLabel,
	async load() {
		this.wifiRoute = await routeAllowed([ 'admin', 'wifi' ]);
		this.apRoute = await routeAllowed([ 'admin', 'settings', 'accesspoints' ]);
		this.protectionRoute = await routeAllowed([ 'admin', 'settings', 'protection' ]);
		this.protectionWritable = this.protectionRoute && await routeWritable([ 'admin', 'settings', 'protection' ]);
		this.managementWritable = await routeWritable([ 'admin', 'settings', 'management' ]);
		this.chanaiRoute = await routeAllowed([ 'admin', 'wifi', 'chanai' ]);
		this.activityRoute = await routeAllowed([ 'admin', 'settings', 'activity' ]);
		this.storageRoute = await routeAllowed([ 'admin', 'settings', 'storage' ]);
		[ apModule, chanaiModule, nlbwModule, latencyModule, dnsActivityModule, storageModule, historyModule, sqmModule ] = await Promise.all([
			this.apRoute ? optionalModule('cortex.accesspoints', (m) => typeof m.snapshot == 'function') : null,
			this.chanaiRoute ? optionalModule('cortex.chanai', (m) => typeof m.status == 'function') : null,
			optionalModule('cortex.nlbw', (m) => m && typeof m.periods == 'function' && typeof m.names == 'function' && typeof m.run == 'function'),
			optionalModule('cortex.latency', (m) => m && typeof m.status == 'function' && typeof m.widget == 'function'),
			optionalModule('cortex.activity', (m) => m && typeof m.snapshot == 'function'),
			optionalModule('cortex.storage', (m) => m && typeof m.prompt == 'function'),
			optionalModule('cortex.history', (m) => m && typeof m.rrd == 'function'),
			optionalModule('cortex.sqm', (m) => m && typeof m.load == 'function' && typeof m.widget == 'function')
		]);
		apModule ||= this.apRoute ? injectedOptional('accesspoints') : null;
		if (!apModule && this.apRoute && !getLoader() && typeof accesspoints != 'undefined' && typeof accesspoints?.snapshot == 'function') apModule = accesspoints;
		if (!chanaiModule && this.chanaiRoute && !getLoader() && typeof chanai != 'undefined' && typeof chanai?.status == 'function') chanaiModule = chanai;
		nlbwModule ||= injectedOptional('nlbw');
		latencyModule ||= injectedOptional('latency');
		dnsActivityModule ||= injectedOptional('activity');
		storageModule ||= injectedOptional('storage');
		historyModule ||= injectedOptional('history');
		sqmModule ||= injectedOptional('sqm');
		this._mods = { nlbw: nlbwModule, latency: latencyModule, activity: dnsActivityModule,
			storage: storageModule, history: historyModule, sqm: sqmModule };
		const cfgs = nlbwModule ? data.loadOpt([ 'nlbwmon' ]) : Promise.resolve([]);
		const sqmP = sqmModule ? Promise.resolve().then(() => sqmModule.load()).catch(() => false) : Promise.resolve(false);
		return Promise.all([ data.useStyles(), data.load(),
			null,
			/* one load of the optional configs (one uci changes request, not three) */
			cfgs.then((h) => {
				if (!nlbwModule || h.indexOf('nlbwmon') < 0) return null;
				this.nlbwDir = uci.get_first('nlbwmon', 'nlbwmon', 'database_directory') || '/var/lib/nlbwmon';
				return uci.get_first('nlbwmon', 'nlbwmon', 'database_interval');
			}),
			this.chanaiRoute && chanaiModule?.status ? chanaiModule.status() : null,
			nlbwModule?.names ? nlbwModule.names() : null,
			sqmP,
			data.isp(null),
			data.loadCss('dash'),
			nlbwModule && typeof nlbwModule.dependencies == 'function' ? nlbwModule.dependencies() : Promise.resolve({ ok: true, missing: {} }),
			/* optional add-on: absent or malformed helper must not break the dashboard */
			loadSpeedtest(),
			nlbwModule ? Promise.resolve().then(cloudUsage).catch(() => null) : null ]);
	},

	addr(text, fam, long) {
		return text && long ? E('span', { 'class': 'u-ip6', 'data-tip': text }, [ text ]) : text || '-';
	},

	render([ , snap, periods, interval, channelStatus, protos, sqmHave, isp, , deps, speedtest, cloudUse ]) {
		const mods = this._mods || {};
		this.nlbwMod = mods.nlbw || null;
		this.latencyMod = mods.latency || null;
		this.dnsActivityMod = mods.activity || null;
		this.storageMod = mods.storage || null;
		this.historyMod = mods.history || null;
		this.sqmMod = mods.sqm || null;
		this.dnsActivity = this.dnsActivityMod;
		this.activityAvailable = !!this.dnsActivityMod && this.activityRoute !== false;
		this.trafficAvailable = !!this.nlbwMod;
		this.historyAvailable = !!this.historyMod;
		this.snap = snap;
		this.aps = [];
		this.isp = isp;
		this.haveSqm = !!this.sqmMod && (sqmHave === true || this.sqmMod.have === true);
		this.snapAt = Date.now();
		this.chanai = channelStatus;
		this.latSt = null;
		this.interval = interval;
		this.deps = deps || { ok: true, missing: {} };
		this.nlbwMissing = missingActivity(this.deps);
		this.nlbwRun = null;
		this.install = null;
		this.installBlocked = false;
		this.monthly = /^\d+$/.test(String(interval || '')) && +interval > 0;
		this.periodStart = dashw.period(periods, interval);
		if (this.nlbwMod?.periods) {
			Promise.resolve().then(() => this.nlbwMod.periods()).then((p) => {
				const start = dashw.period(p, this.interval);
				if (start && start !== this.periodStart) {
					this.periodStart = start;
					this.draw();
				}
			}).catch(() => {});
		}
		this.cloudUse = cloudUse;
		this.dev = uplinkDev(snap);
		this.names = protos;
		this.protocolNamesState = protos?.state || 'ok';
		const savedRange = cui.store('cortex.dash.range');
		this.range = this.historyMod && Object.hasOwn(chart.RANGES, savedRange) ? savedRange : 'live';
		this.liveClock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
		this.recent = [];
		this.chartView = cui.store('cortex.dash.source-view') == 'wifi' ? 'wifi' : 'internet';
		this.historyRequest = 0;
		this.historyTime = new Intl.DateTimeFormat(undefined, data.DATETIME);
		this.live = null;
		this.last = {};
		this.samples = [];
		this.hist = null;
		this.sparkEl = data.svgEl('svg', { 'class': 'u-dspark', 'viewBox': '0 0 100 48', 'preserveAspectRatio': 'none', 'aria-hidden': 'true' });
		this.liveEl = E('span', { 'class': 'u-live' }, [ '-' ]);
		this.uptimeEl = E('span', {}, [ upLong(snap.info?.uptime) ]);
		this.ispEl = E('span', {}, [ '' ]);
		this.console = E('div', { 'class': 'u-dcol' });

		/* a speed test borrows the throughput row and its sparkline */
		this.speed = null;
		if (speedtest && typeof speedtest.widget == 'function') {
			try {
				const w = speedtest.widget({ onMode: (on) => this.testMode(on), onLive: (st) => { this.testSt = st; } });
				if (w && typeof w.load == 'function') this.speed = w;
			} catch (e) { this.speed = null; }
		}
		this.speed?.load();
		this.chartBody = E('div', { 'class': 'u-chart-box' });
		this.historyNote = E('div', { 'class': 'u-muted', role: 'status', hidden: '' });
		this.offloadNote = E('div', { 'class': 'u-muted', role: 'status', hidden: '' });
		this.healthEl = E('div', { 'class': 'u-dhealth-box', 'hidden': '' });
		this.sourceMenu = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Traffic source'), 'change': () => {
			cui.store(`cortex.dash.source.${this.chartView}`, this.sourceMenu.value);
			this.history();
		} });
		this.metricMenu = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Chart metric'), 'change': () => this.history() }, [
			E('option', { 'value': 'avg' }, [ _('Average throughput') ]),
			E('option', { 'value': 'peak' }, [ _('Peak throughput') ])
		]);
		this.updateSources();
		this.latency = this.latencyMod ? this.latencyMod.widget({ open: () => {
			this.wpanel?.close();
			this.lpanel ??= new cui.Panel({});
			this.lpanel.open(_('Internet Latency'), [ { id: 'lat', icon: 'globe', label: _('Internet Latency'), render: () => this.latency.node } ], 'lat');
		} }) : null;
		this.widgets = E('div', { 'class': 'u-dgrid' });
		this.topDevMode = this.topDevMode === 'live' ? 'live' : 'data';

		this.chart = chart.create({
			title: _('Throughput'),
			height: 430,
			/* an even grid, close to UniFi's Internet chart (its is about
			   23 x 10) without copying it */
			grid: { cols: 20, rows: 8 },
			/* straight lines between the one-minute (1h) to 35-minute (1W)
			   averages: a curve would invent values between them. Latency
			   has a strip of its own under the throughput, on its own scale;
			   its probes are not on the minute, so one missing bucket in a
			   row is not a gap there */
			curve: 'linear',
			values: true,
			strip: this.latencyMod ? 72 : undefined,
			min: 1000,
			series: [ { label: _('Download'), cls: 'down', arrow: '↓' }, { label: _('Upload'), cls: 'up', arrow: '↑' },
				...(this.latencyMod ? [ { label: _('Latency'), cls: 'lat', axis: 'y2', bridge: 2 } ] : []) ],
			fmt: (v) => data.fmtRate(v),
			y2fmt: (v) => data.fmtMs(v),
			tooltip: (d, i, hidden) => dashw.tooltip(this.historyTime, d, i, hidden),
			hidden: cui.store('cortex.dash.hidden') || [],
			onToggle: (h) => cui.store('cortex.dash.hidden', h)
		});
		this.chart.tip.classList.add('u-dash-tip');

		const root = this.root = E('div', { 'class': 'u-dash' }, [
			this.console,
			E('div', { 'class': 'u-dmain' }, [
				dashw.box(null, [
					E('div', { 'class': 'u-chart-bar' }, [
						cui.cap([ { id: 'internet', label: _('Internet') }, { id: 'wifi', label: _('WiFi') } ], this.chartView, (view) => {
							this.chartView = view;
							cui.store('cortex.dash.source-view', view);
							this.updateSources();
							this.history();
						}, 'u-cap-sm'),
						this.sourceMenu,
						this.metricMenu,
						cui.cap([ { id: 'live', label: _('Live · 5 min') }, ...(this.historyMod ? Object.entries(chart.RANGES).map(([ id, range ]) => ({ id, label: range.label })) : []) ], this.range, (r) => {
							this.range = r;
							cui.store('cortex.dash.range', r);
							this.history();
						}, 'u-cap-sm u-drange')
					]),
					/* the legend toggles series and shows current rates in the live range */
					this.chart.legend,
					this.historyNote,
					this.offloadNote,
					this.chartBody,
					this.healthEl
				], null, 'u-chart-card'),
				this.widgets
			])
		]);

		this.healthCard = E('section', { 'class': 'u-box u-router-health' });
		this.trends = [[], []];
		this.refreshHealth(snap.info);
		data.poll(() => this.refreshHealth(), 15);
		this.draw();
		const afterLatency = () => {
			if (this.latency?.st) this.latSt = this.latency.st;
		};
		this.latencyReady = Promise.resolve(this.latency?.load?.()).then(afterLatency, afterLatency);
		this.history();
		this.uptime();
		this.loadApps().then(() => dashw.draw(this));
		(this.apRoute && apModule?.snapshot ? L.resolveDefault(apModule.snapshot(true), null) : Promise.resolve(null))
			.then((s) => { this.aps = s?.aps || []; this.draw(); });
		this.startLive();

		data.poll(() => Promise.all([ data.load(true), this.chanaiRoute && this.chanai && chanaiModule?.status && dashw.layout().includes('channels') ? chanaiModule.status().then((r) => r ?? this.chanai) : this.chanai ]).then(([ s, c ]) => {
			this.snap = s;
			this.snapAt = Date.now();
			this.chanai = c;
			const dev = uplinkDev(s);
			const changed = sourceKey(dev) !== sourceKey(this.dev);
			if (changed) {
				this.selectedKey = null;
				this.clearRate();
				this.last = {};
			}
			this.dev = dev;
			if (this.updateSources() || changed)
				this.history();
			this.draw();
		}), 30);
		/* data.poll: these were all fetched just now (load(), above) */
		data.poll(() => this.history(), 60);
		if (this.trafficAvailable)
			data.poll(() => Promise.all([ this.loadProtocols(), Promise.resolve().then(cloudUsage).catch(() => null).then((u) => { this.cloudUse = u; }) ])
				.then(() => dashw.draw(this)), 120);
		if (this.dnsActivityMod || (this.apRoute && apModule?.snapshot))
			data.poll(() => Promise.all([
				this.activityAvailable && this.dnsActivityMod?.snapshot ? this.activitySnapshot().catch(() => null) : null,
				this.apRoute && apModule?.snapshot ? apModule.snapshot(true).catch(() => null) : null
			]).then(([ activity, ap ]) => {
				if (this.activityAvailable) this.activity = activity;
				/* A failed poll must not turn access points back into clients. */
				if (ap) this.aps = ap.aps || [];
				this.draw();
			}), 20);
		if (this.latencyMod)
			data.poll(() => Promise.all([ this.latencyMod.status(), data.isp(this.isp) ]).then(([ l, isp ]) => {
				this.isp = isp;
				this.latSt = l || this.latSt;
				this.uptime();
				this.draw();
			}), 300);
		this.ispWait();
		if (this.storageMod && this.storageRoute !== false)
			window.setTimeout(() => { if (root.isConnected) this.storageMod.prompt(); }, 0);

		return root;
	},

	/*
	 * Live counters: the cortex.live event stream (uhttpd server-sent events,
	 * pushed by the router with its own timestamps), or a LIVE
	 * ms poll of network.device status when the stream is unavailable (then
	 * the stream is tried again every 30 s). Neither runs while the tab is
	 * hidden; a poll never has two reads in flight.
	 */
	startLive() {
		this.runPoll = () => {
			window.clearTimeout(this.liveTimer);
			if (this.stream || this.busy || document.hidden || (this.root.isConnected === false && this.shown))
				return;
			this.shown ||= this.root.isConnected;
			this.busy = true;
			const t0 = Date.now();
			const generation = this.last;
			const failed = () => {
				if (generation === this.last) this.missing(this.chartDev());
			};
			const timeout = window.setTimeout(failed, 3500);
			this.tick().catch(failed).finally(() => {
				window.clearTimeout(timeout);
				this.busy = false;
				if (!document.hidden && !this.stream)
					this.liveTimer = window.setTimeout(this.runPoll, Math.max(200, LIVE - (Date.now() - t0)));
			});
		};

		document.addEventListener('visibilitychange', () => {
			window.clearTimeout(this.liveTimer);
			/* A hidden tab creates a gap, not a failed counter read. */
			this.missing();
			if (document.hidden) {
				this.stopStream();
				this.stopClientRates();
			} else {
				this.openStream();
				this.glide();
				this.syncClientRates();
			}
		});
		this.openStream();
		this.glide();
	},

	stopStream() {
		const s = this.stream;

		window.clearTimeout(this.watchdog);
		window.clearTimeout(this.streamTimer);
		this.stream = null;
		s?.abort();
	},

	openStream() {
		this.stopStream();
		if (document.hidden || (this.root.isConnected === false && this.shown)) return;
		this.last = {};
		this.tOff = null;
		this.streamPeriod = null;
		this.backfill();

		if (!window.ReadableStream || !window.AbortController || !L.env.sessionid)
			return this.runPoll();
		const remaining = (this.streamRetry || 0) - Date.now();
		if (remaining > 0) {
			this.streamTimer = window.setTimeout(() => this.openStream(), remaining);
			return this.runPoll();
		}

		const ctl = this.stream = new AbortController();
		const fallback = () => {
			if (this.stream !== ctl) return;
			this.stopStream();
			this.streamRetry = Date.now() + 30000;
			this.missing(this.chartDev());
			this.backfill();
			this.runPoll();
			this.streamTimer = window.setTimeout(() => this.openStream(), 30000);
		};
		/* A successful subscription can still be buffered, silent or missing a device. */
		const arm = () => {
			window.clearTimeout(this.watchdog);
			this.watchdog = window.setTimeout(fallback, 2 * LIVE + 1000);
		};
		arm();

		fetch(`${(L.env.ubuspath || '/ubus').replace(/\/+$/, '')}/subscribe/cortex.live`, {
			headers: { 'Authorization': `Bearer ${L.env.sessionid}` }, cache: 'no-store', signal: ctl.signal
		}).then((res) => {
			if (!res.ok || !/event-stream/.test(res.headers.get('Content-Type') || ''))
				throw new Error('no event stream');

			const reader = res.body.getReader(), dec = new TextDecoder();
			let buf = '';
			const pump = () => reader.read().then(({ done, value }) => {
				if (done)
					throw new Error('event stream ended');

				if (this.stream !== ctl) return;
				this.shown ||= this.root.isConnected;
				if (!this.root.isConnected && this.shown) return this.stopStream();
				buf = (buf + dec.decode(value, { stream: true })).replace(/\r\n/g, '\n');
				if (buf.length > 262144) return fallback();

				for (let k; (k = buf.indexOf('\n\n')) >= 0; ) {
					const ev = buf.slice(0, k);
					const data = ev.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n');

					buf = buf.slice(k + 2);
					if (data && this.stream === ctl) {
						try { if (this.feed(JSON.parse(data))) arm(); }
						catch {}
					}
				}

				/* Not returned: a returned pump() chains one pending promise per
				   sample for as long as the stream stays open. */
				pump().catch(fallback);
			});

			return pump();
		}).catch(fallback);
	},

	/* Replay the router's counters once, not one redraw per sample. */
	async backfill() {
		const cd = this.chartDev(), generation = this.last;
		const uplink = this.dev?.name || '', source = cd && cd.name !== uplink ? cd.name : '';
		if (!uplink && !source) return;
		let h = await liveHistory(uplink, source).catch(() => null);
		/* The stream can reconnect before the history request succeeds on wake. */
		if (!h && generation === this.last) {
			await new Promise(resolve => window.setTimeout(resolve, LIVE));
			if (generation !== this.last || document.hidden) return;
			h = await liveHistory(uplink, source).catch(() => null);
		}
		if (generation !== this.last || !counter(h?.t) || !Array.isArray(h.rows) || h.rows.length < 2) return;

		const offset = this.tOff ??= Date.now() - h.t;
		for (const [i, n] of [[1, uplink], [2, source]]) {
			if (!n) continue;
			const current = this.last[n];
			let fresh = false;
			delete this.last[n];
			if (n === uplink) {
				this.samples = [];
				this.live = null;
			}
			if (n === cd?.name) this.recent = [];
			for (const row of h.rows) {
				const t = row?.[0], c = row?.[i];
				if (!counter(t) || +t > h.t || !validPair(c)) {
					delete this.last[n];
					fresh = false;
					continue;
				}
				fresh = this.count(n, +t, c[0], c[1], +t + offset, cd, 'stream', true);
			}
			/* A stream tick may have overtaken the reply. Polling has its own clock. */
			if (current?.origin === 'stream' && current.t > h.t)
				fresh = this.count(n, current.t, current.rx, current.tx, current.t + offset, cd, 'stream', true);
			if (!fresh) {
				if (n === uplink) this.live = null;
				if (n === cd?.name) this.unavailable = true;
			}
			if (!this.stream) {
				if (current) this.last[n] = current;
				else delete this.last[n];
			}
		}
		if (uplink) this.paintRate();
		if (cd && (this.range === 'live' || this.liveFallback)) this.drawRecent();
	},

	/* one pushed sample: { t: router ms, period: ms, d: { netdev: [ rx_bytes, tx_bytes ] } } */
	feed(msg) {
		const cd = this.chartDev(), now = Date.now();

		if (!counter(msg?.t) || !msg.d) return false;
		const warn = msg.warn === 'no-ethtool';
		if (warn !== this.offloadWarn) {
			this.offloadWarn = warn;
			this.showOffloadNote();
		}
		if (counter(msg.period) && +msg.period > 0)
			this.streamPeriod = +msg.period;

		/* place samples on the browser clock by the router's own spacing:
		   router time plus the smallest delay seen, so jitter in delivery
		   does not show as jitter in the chart */
		if (this.tOff == null || now - msg.t < this.tOff || now - msg.t > this.tOff + 3000)
			this.tOff = now - msg.t;

		dom.content(this.uptimeEl, upLong((this.snap.info?.uptime || 0) + (now - this.snapAt) / 1000));

		let complete = true;
		for (const n of new Set([ this.dev?.name, cd?.name ].filter(Boolean))) {
			const c = msg?.d?.[n];

			if (!validPair(c) || +msg.t <= this.last[n]?.t) complete = false;
			else this.count(n, +msg.t, c[0], c[1], +msg.t + this.tOff, cd);
		}
		return complete;
	},

	chartDev() {
		return this.sources.get(this.sourceMenu.value);
	},

	tick() {
		const cd = this.chartDev();
		const names = [ ...new Set([ this.dev?.name, cd?.name ].filter(Boolean)) ];

		dom.content(this.uptimeEl, upLong((this.snap.info?.uptime || 0) + (Date.now() - this.snapAt) / 1000));

		if (!names.length)
			return Promise.resolve();

		const generation = this.last;
		return Promise.allSettled(names.map((n) => data.devStatus(n))).then(async (res) => {
			const pairs = res.map(({ value }) => [value?.statistics?.rx_bytes, value?.statistics?.tx_bytes]);
			const now = Date.now();
			const backup = pairs.every(validPair) ? null : await sampleLive().catch(() => null);
			const sampledAt = Date.now();
			if (generation !== this.last) return;
			if (backup) {
				const warn = backup.warn === 'no-ethtool';
				if (warn !== this.offloadWarn) {
					this.offloadWarn = warn;
					this.showOffloadNote();
				}
			}
			names.forEach((n, i) => {
				const native = validPair(pairs[i]);
				const pair = native ? pairs[i] : backup?.d?.[n];
				if (validPair(pair))
					this.count(n, native ? now : counter(backup.t) ? +backup.t : sampledAt, pair[0], pair[1], native ? now : sampledAt, cd, native ? 'status' : counter(backup.t) ? 'router' : 'sample');
				else {
					delete this.last[n];
					if (n === this.dev?.name) this.clearRate();
					if (n === cd?.name) this.markUnavailable();
				}
			});
		});
	},

	missing(cd) {
		this.last = {};
		this.clearRate();
		if (cd) this.markUnavailable();
	},

	markUnavailable() {
		if (this.unavailable) return;
		this.unavailable = true;
		if (this.range === 'live' || this.liveFallback) this.drawRecent();
	},

	clearRate() {
		this.live = null;
		this.samples = [];
		this.paintRate();
	},

	paintRate() {
		dom.content(this.liveEl, this.live ? this.rate2(this.live) : '—');
		if (this.panelRate?.isConnected) dom.content(this.panelRate, this.live ? this.rate2(this.live) : '—');
		if (!this.testing) this.spark();
	},

	/* rates from two counter readings `t` ms apart, drawn at browser time `now` */
	count(n, t, rxb, txb, now, cd, origin = 'stream', replay = false) {
		const l = this.last[n];
		if (!counter(t) || !counter(rxb) || !counter(txb)) return;
		if (l?.origin === origin && t <= l.t) {
			if (origin === 'router') {
				delete this.last[n];
				if (n === this.dev?.name) this.clearRate();
				if (n === cd?.name) this.markUnavailable();
			}
			return;
		}
		this.last[n] = { t, rx: +rxb, tx: +txb, origin };
		if (!l) return;
		if (origin !== l.origin || rxb < l.rx || txb < l.tx || t - l.t > 5000) {
			if (replay) return;
			if (n === this.dev?.name) this.clearRate();
			if (n === cd?.name) this.markUnavailable();
			return;
		}

		const dt = (t - l.t) / 1000, rx = (rxb - l.rx) * 8 / dt, tx = (txb - l.tx) * 8 / dt;

		if (n == this.dev?.name) {
			this.live = this.dev.facing ? [ tx, rx ] : [ rx, tx ];
			this.samples.push([ now, ...this.live ]);
			while (this.samples[0][0] <= now - SPAN - LIVE) this.samples.shift();
			if (!replay) this.paintRate();
		}

		if (n == cd?.name) {
			const row = [ now, ...(cd.facing ? [ tx, rx ] : [ rx, tx ]) ];

			this.unavailable = false;
			this.recordLive(cd, row, dt);
			if (!replay && (this.range === 'live' || this.liveFallback)) this.drawRecent();
		}
		return true;
	},

	async refreshHealth(info = null) {
		const [stat, got] = await Promise.all([L.resolveDefault(readHealth(), {}), info ? Promise.resolve(info) : L.resolveDefault(data.info(), this.snap.info)]);
		info ||= got;
		const prev = this.cpuTicks, mem = info?.memory;
		this.cpuTicks = stat;
		const cpu = stat.total > prev?.total && stat.idle >= prev.idle ?
			Math.max(0, Math.min(100, 100 * (1 - (stat.idle - prev.idle) / (stat.total - prev.total)))) : null;
		const ram = mem?.total ? 100 * (1 - (mem.available ?? mem.free) / mem.total) : null;
		const trend = (label, value, k) => {
			const points = this.trends[k];
			if (Number.isFinite(value)) points.push(value);
			if (points.length > 40) points.shift();
			const svg = data.svgEl('svg', { viewBox: '0 0 120 36', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
			svg.appendChild(data.svgEl('polyline', { points: points.map((v, i) => `${119 - (points.length - 1 - i) * 3},${35 - v * .34}`).join(' '), fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }));
			return E('div', {}, [label, E('strong', {}, [Number.isFinite(value) ? `${Math.round(value)}%` : '—']), svg]);
		};
		const bar = (label, used, total, caption, tip) => total > 0 && Number.isFinite(used) ? E('div', {}, [
			E('div', { 'class': 'u-kv' }, [E('span', tip ? { 'data-tip': tip } : {}, [label]), E('span', {}, [caption])]),
			E('progress', { 'aria-label': label, value: used, max: total })
		]) : '';
		const disk = (label, d) => d?.total ? bar(label, d.used ?? d.total - d.free, d.total,
			_('%s free of %s').format(data.fmtBytes((d.avail ?? d.free) * 1024), data.fmtBytes(d.total * 1024))) : '';
		dom.content(this.healthCard, [ _('Router health'), E('div', { 'class': 'u-rh-stats' }, [
			trend(_('Processor'), cpu, 0), trend(_('Memory'), ram, 1)
		]), bar(_('Tracked connection entries'), stat.connections, stat.limit, `${stat.connections} / ${stat.limit}`,
			_('Connections the router is currently keeping track of. A high number is normal on a busy network.')),
		disk(_('Flash storage'), info?.root), disk(_('RAM disk'), info?.tmp) ]);
	},

	/* Two-second buckets, scoped to the selected device and counter direction. */
	recordLive(cd, [ now, down, up ], dt = 1) {
		const key = sourceKey(cd);
		if (key !== this.recentKey || now < this.recent.at(-1)?.t - 150) {
			this.recentKey = key;
			this.recent = [];
		}
		/* Anchor to the first reading, so a slightly early tick doesn't
		   merge two samples and leave a hole in the following bucket. */
		const start = this.recent[0]?.t ?? now;
		const t = start + Math.floor((now - start + 150) / LIVE) * LIVE;
		while (this.recent.length && this.recent[0].t <= t - SPAN) this.recent.shift();
		let b = this.recent.at(-1);
		if (b?.t !== t) {
			b = { t, seconds: 0, avg: [0, 0], peak: [0, 0] };
			this.recent.push(b);
		}
		b.seconds += dt;
		b.latest = [down, up];
		[down, up].forEach((rate, k) => {
			b.avg[k] += (rate - b.avg[k]) * dt / b.seconds;
			b.peak[k] = Math.max(b.peak[k], rate);
		});
	},

	showOffloadNote() {
		if (!this.offloadNote) return;
		const show = this.offloadWarn === true && this.range === 'live';
		this.offloadNote.hidden = !show;
		if (show) dom.content(this.offloadNote, [ _('Hardware offloading is on, so most traffic is missing here. Showing real speeds needs the ethtool package.'), ' ',
			E('a', { 'class': 'u-link', 'href': L.url('admin/settings/management') }, [ _('Install it') ]) ]);
	},

	drawRecent() {
		const source = this.chartDev();
		this.chart.legend.hidden = this.unavailable || !source || sourceKey(source) !== this.recentKey || !this.recent.length;
		if (this.unavailable) {
			this.chart.hide();
			dom.content(this.chartBody, chartEmpty(_('Live traffic unavailable'), _('Cannot read interface counters. Retrying…')));
			return;
		}
		if (!source || sourceKey(source) !== this.recentKey || !this.recent.length) {
			this.chart.hide();
			dom.content(this.chartBody, chartEmpty(_('Waiting for live traffic'), _('Collecting interface counters…')));
			return;
		}
		const end = this.recent.at(-1).t;
		const times = Array.from({ length: POINTS }, (_, i) => end - (POINTS - 1 - i) * LIVE);
		const empty = () => Array(POINTS).fill(null);
		const avg = [empty(), empty()], peak = [empty(), empty()];
		for (const b of this.recent) {
			const i = POINTS - 1 - (end - b.t) / LIVE;
			for (let k = 0; k < 2; k++) {
				avg[k][i] = b.avg[k];
				peak[k][i] = b.peak[k];
			}
		}
		const key = this.metricMenu.value === 'peak' ? 'peak' : 'avg';
		const rates = key === 'peak' ? peak : avg;
		/* trailing 8 s average by time; a missing bucket stays null so
		   the line keeps its gap, and older points do not change later */
		const plotted = [empty(), empty()];
		this.recent.forEach((b, j) => {
			const i = POINTS - 1 - (end - b.t) / LIVE;
			if (i < 0 || i >= POINTS) return;
			for (let k = 0; k < 2; k++) {
				let sum = 0, weight = 0;
				for (let p = j; p >= 0; p--) {
					const q = this.recent[p];
					if (q.t <= b.t - AVG) break;
					/* only the part of the sample inside the window counts */
					const w = Math.min(q.seconds || 0, (q.t - b.t + AVG) / 1000);
					if (w > 0) {
						sum += q[key][k] * w;
						weight += w;
					}
				}
				if (weight > 0) plotted[k][i] = sum / weight;
			}
		});
		if (this.chartBody.firstChild !== this.chart.node) dom.content(this.chartBody, this.chart.node);
		this.chart.update({ times, values: this.latencyMod ? [...rates, empty()] : rates, plot: plotted,
			/* rates are bit/s: 250 KB/s is 2,000,000 bit/s and 1 KB/s is 8,000 */
			scale: { min: 250000 * 8, unit: 1000 * 8, hold: 30000, key: this.recentKey }, gaps: true,
			detail: { avg, peak, lat: [] }, labels: chart.labels(times, 60, this.liveClock) });
		this.showLegend(this.recent.at(-1).latest);
	},

	/* Bucket averages and peaks belong to the plot and tooltip, not
	   the current reading. Historical ranges only show series labels. */
	showLegend(rates) {
		const legend = this.chart.legend;
		legend.hidden = false;
		Array.from(legend.children).forEach((chip, k) => {
			chip.lastChild.textContent = rates?.[k] == null ? '' : data.fmtRate(rates[k]);
		});
	},

	/* the sparkline: the live samples of the last SPAN, entering on the right */
	spark() {
		chart.spark(this.sparkEl, this.samples, SPAN, Date.now(), this.delay());
	},

	/*
	 * A speed test in the sparkline, as UniFi draws it: its download and
	 * upload figures (the average so far, then the result) every 300 ms on
	 * the same scrolling time line as live throughput. Upload appears when
	 * its phase starts.
	 */
	testMode(on) {
		this.testing = on;
		this.testRows = [];
		window.clearInterval(this.testTimer);
		if (on)
			this.testTimer = window.setInterval(() => this.testFeed(), 300);
		this.draw();
		if (!on)
			this.spark();
	},

	testFeed() {
		const st = this.testSt || {}, now = Date.now();
		const avg = (a) => { const x = (a || []).filter((v) => v != null); return x.length ? x.reduce((m, v) => m + v, 0) / x.length : 0; };
		const down = st.down ?? (st.phase == 'download' || st.phase == 'upload' ? avg(st.live?.down) : 0);
		const up = st.up ?? (st.phase == 'upload' ? avg(st.live?.up) : null);

		const span = 20000;
		this.testRows = this.testRows.filter((r) => r[0] > now - span - 1000).concat([ [ now, down * 1e6, up == null ? null : up * 1e6 ] ]);
		chart.spark(this.sparkEl, this.testRows, span, now, 1150);
	},

	/* how far the sparkline trails real time: one sample and a margin, so
	   the newest point is already there when it scrolls into view */
	delay() {
		return (this.stream && this.streamPeriod || LIVE) + 150;
	},

	/* every frame while visible: slide the sparkline */
	glide() {
		if (this.glideOn || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
			return;

		this.glideOn = true;

		const frame = () => {
			if (document.hidden || (this.root.isConnected === false && this.shown)) {
				this.glideOn = false;
				return;
			}

			chart.sparkScroll(this.sparkEl, Date.now());
			window.requestAnimationFrame(frame);
		};

		window.requestAnimationFrame(frame);
	},

	rate2(r) {
		return [
			E('span', { 'class': 'u-down' }, [ '↓ ', data.fmtRate(r[0]) ]), ' ',
			E('span', { 'class': 'u-up' }, [ '↑ ', data.fmtRate(r[1]) ])
		];
	},

	updateSources() {
		const up = this.dev ? [ this.dev ] : [];
		const wired = internetWans(this.snap);
		const sources = this.chartView == 'wifi' ? this.snap.wifaces.filter((w) => w.up).map((w) => ({
			name: w.ifname, label: w.ssid || w.ifname, facing: w.mode != 'sta'
		})) : up.concat(wired);
		this.sources = new Map();
		sources.forEach((s) => { if (s.name && !this.sources.has(s.name)) this.sources.set(s.name, s); });
		const preferred = cui.store(`cortex.dash.source.${this.chartView}`);
		const catalog = JSON.stringify([this.chartView, ...this.sources.values()]);
		if (catalog === this.sourceCatalog)
			return false;
		this.sourceCatalog = catalog;
		const options = Array.from(this.sources.values(), ({ name, label }) => E('option', { 'value': name }, [ `${label} · ${name}` ]));
		this.sourceMenu.disabled = !options.length;
		dom.content(this.sourceMenu, options.length ? options : E('option', { 'value': '' }, [ _('No source available') ]));
		this.sourceMenu.value = this.sources.has(preferred) ? preferred : this.sources.keys().next().value || '';
		return true;
	},

	/* latency history of the enabled targets (cortex-latency keeps 24 h) */
	async latHist(range) {
		if (!this.latencyMod) return [];
		await this.latencyReady;
		const ts = (this.latSt?.targets || []).filter((t) => t.enabled).slice(0, 3);

		return Promise.all(ts.map((t) => L.resolveDefault(this.latencyMod.history(t.id, range), null)));
	},

	/* Latency points in the archived buckets: [avg, min, max, loss%] or null. */
	alignLat(times, lists) {
		const out = times.map(() => null), step = times.length > 1 ? times[1] - times[0] : 60000;

		(lists || []).forEach((r) => (r?.points || []).forEach(([ t, avg, min, max, loss ]) => {
			const i = Math.min(times.length, Math.ceil((t * 1000 - times[0]) / step));

			if (i < 0 || i >= times.length)
				return;

			const o = out[i] ??= { n: 0, na: 0, avg: 0, min: Infinity, max: 0, loss: 0 };

			o.n++;
			o.loss += +loss || 0;
			if (avg != null) { o.na++; o.avg += avg; o.min = Math.min(o.min, min ?? avg); o.max = Math.max(o.max, max ?? avg); }
		}));

		return out.map((o) => o && [ o.na ? o.avg / o.na : null, o.na ? o.min : null, o.na ? o.max : null, o.loss / o.n ]);
	},

	ispTag(isp) {
		return E('span', { 'class': 'u-disp-n' }, [ isp.name ]);
	},

	/* the router looks the ISP up in the background on first use: ask
	   again shortly instead of waiting for the next five-minute poll */
	ispWait(n = 0) {
		if (!this.isp?.pending || n >= 6)
			return;

		window.setTimeout(() => data.isp(this.isp).then((r) => {
			this.isp = r;
			r?.pending ? this.ispWait(n + 1) : this.draw();
		}), 3000);
	},

	/*
	 * Reachability of the uplink from the latency probes, over the history
	 * there is (at most 24 h; it is kept in RAM, so it starts again at each
	 * boot): for each 5-minute point the best target's loss, averaged.
	 * -> { pct, span (seconds covered) } or null; also fills the console row
	 */
	uptime() {
		return this.latHist('24h').then((lists) => {
			const best = {};

			lists.forEach((r) => (r?.points || []).forEach((p) => { best[p[0]] = Math.min(best[p[0]] ?? 100, +p[4] || 0); }));

			const ts = Object.keys(best).map(Number);
			const v = Object.values(best);
			const pct = v.length ? 100 - v.reduce((a, b) => a + b, 0) / v.length : null;
			const span = ts.length ? Math.max(...ts) - Math.min(...ts) + 300 : 0;
			const full = span >= 86400 - 600;
			const range = full ? _('24 h') : '%t'.format(span).replace(/ ?\d+s$/, '') || _('5 min');

			this.ispEl.className = pct == null ? '' : pct >= HEALTHY_PCT ? 'u-dok' : 'u-dwarn';
			this.ispEl.dataset.tip = pct == null ? '' : full ? _('Share of latency probes answered in the last 24 hours') :
				_('Share of latency probes answered in the last %s (the history starts again after each reboot)').format(range);
			dom.content(this.ispEl, pct == null ? '' : full ? `${pct.toFixed(2)}%` : [ `${pct.toFixed(2)}%`, E('span', { 'class': 'u-muted' }, [ ` · ${range}` ]) ]);

			return pct == null ? null : { pct, span, full, range };
		});
	},

	/* the dashboard can stay open across a period rollover: use the later start */
	currentPeriod() {
		const stored = this.periodStart ? new Date(this.periodStart).getTime() : 0;
		const derived = this.interval ? dashw.period(null, this.interval) || 0 : 0;
		return Math.max(stored, derived) || this.periodStart;
	},

	activitySnapshot() {
		const m = this.dnsActivityMod;
		return typeof m.withUploaded == 'function' ? m.withUploaded() : m.snapshot();
	},

	/* Top Apps and the Application card: the bandwidth monitor's totals per
	   protocol and port, download (rx of the local hosts) and upload */
	loadApps() {
		const activity = this.activityAvailable && this.dnsActivityMod?.snapshot
			? L.resolveDefault(this.activitySnapshot(), null).then(s => { this.activity = s; })
			: Promise.resolve();
		return Promise.all([ this.loadProtocols(), activity ]);
	},

	loadProtocols() {
		const mod = this.nlbwMod;
		if (!mod) {
			this.apps = null;
			this.updateUsage();
			return Promise.resolve();
		}
		const args = [ 'download', '-g', 'proto,port', '-o', '-rx_bytes' ];
		const state = typeof mod.runState == 'function' ? mod.runState(args) :
			mod.run(args).then((j) => ({ ok: j != null, data: j }));

		return state.then((res) => {
			this.nlbwRun = res || { ok: false, denied: false };
			const j = res && res.ok ? res.data : null;
			if (!j || !Array.isArray(j.columns)) {
				this.apps = null;
				this.updateUsage();
				return;
			}

			const col = {}, by = {};

			j.columns.forEach((c, i) => col[c] = i);
			(j.data || []).forEach((r) => {
				const proto = r[col.proto], port = r[col.port];
				const key = typeof mod.key == 'function' ? mod.key(proto, port) : `${proto} ${port || 0}`;
				const name = this.names?.[key] || [ proto, port || null ].filter(Boolean).join('/');

				const a = by[name] ||= { name, rx: 0, tx: 0 };

				a.rx += r[col.rx_bytes] || 0;
				a.tx += r[col.tx_bytes] || 0;
			});
			this.apps = Object.values(by).map((a) => Object.assign(a, { bytes: a.rx + a.tx })).filter((a) => a.bytes > 0).sort((a, b) => b.bytes - a.bytes);
			this.updateUsage();
		});
	},

	/* bytes uploaded to cloud storage from earlier boots this period, or null */
	cloudExtra() {
		const u = this.cloudUse;
		if (!u || !Number.isSafeInteger(u.extra) || u.extra < 0 || !(u.segments > 0)) return null;
		const start = this.currentPeriod();
		if (start) {
			const d = new Date(start), pad = (n) => String(n).padStart(2, '0');
			if (u.period !== `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`) return null;
		}
		return u.extra;
	},

	portTotals() {
		const u = this.snap?.usage;
		if (!this.snap?.offload || !u || !u.since) return null;
		const start = this.currentPeriod();
		const key = (ms) => { const d = new Date(ms), pad = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
		const from = start ? key(start) : null;
		let rx = 0, tx = 0;
		Object.entries(u.days || {}).forEach(([ day, v ]) => { if (!from || day >= from) { rx += +v[0] || 0; tx += +v[1] || 0; } });
		const since = (+u.since || 0) * 1000;
		return { rx, tx, since, incomplete: !!(since && start && since > start + 60000) };
	},

	usageNode() {
		const port = this.portTotals();
		if (port) return E('span', { 'data-tip': port.incomplete ? _('Internet port traffic counted from %s.').format(new Date(port.since).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })) : _('Traffic through the internet port in the current bandwidth monitor period.') }, [ data.fmtBytes(port.rx + port.tx) ]);
		if (!this.trafficAvailable || !this.nlbwMod) return '';
		const s = this.snap;
		const extra = this.cloudExtra();
		const usage = s.clients.reduce((n, c) => n + (c.rx_bytes || 0) + (c.tx_bytes || 0), 0) + (extra || 0);
		const haveNlbw = s.clients.some((c) => c.rx_bytes != null);
		const missing = this.nlbwMissing || [];

		if (haveNlbw)
			return E('span', { 'data-tip': extra != null
				? _('Traffic to and from outside the local networks in the current bandwidth monitor period, including earlier restarts saved to the cloud.')
				: _('Traffic to and from outside the local networks in the current bandwidth monitor period.') }, [ data.fmtBytes(usage) ]);

		if (missing.length) {
			const tip = _('Traffic usage reporting is not installed. Open Add-ons to install the bandwidth monitor.');
			const attrs = { 'class': 'u-link', 'href': L.url('admin/settings/addons'), 'data-tip': tip, 'aria-label': tip };

			if (this.managementWritable !== false && !this.installBlocked && !this.install?.busy)
				attrs.click = (ev) => { ev.preventDefault(); this.reviewFeatureInstall(); };

			return E('a', attrs, [ _('Not installed') ]);
		}

		if (this.nlbwRun && this.nlbwRun.absent) {
			const tip = _('The bandwidth monitor service is not installed on this router. Open Add-ons to install it.');
			const attrs = { 'class': 'u-link', 'href': L.url('admin/settings/addons'), 'data-tip': tip, 'aria-label': tip };

			if (this.managementWritable !== false && !this.installBlocked && !this.install?.busy)
				attrs.click = (ev) => { ev.preventDefault(); this.reviewFeatureInstall(); };

			return E('a', attrs, [ _('Not installed') ]);
		}

		if (this.nlbwRun && this.nlbwRun.ok === false) {
			if (this.nlbwRun.denied)
				return E('span', { 'data-tip': _('Traffic accounting data is not available for this account. Check LuCI permissions.') }, [ _('Unavailable') ]);
			if (this.nlbwRun.error && this.nlbwRun.error !== 'empty')
				return E('span', { 'data-tip': _('Traffic accounting is unavailable. Check that the bandwidth monitor service is running and the router connection.') }, [ _('Unavailable') ]);
		}

		if (this.deps && this.deps.ok === false)
			return E('span', { 'data-tip': _('Could not check whether the bandwidth monitor is installed. Open Add-ons to check it.') }, [ _('Unavailable') ]);

		if (!this.nlbwRun)
			return E('span', { 'data-tip': _('Traffic accounting data is not available yet.') }, [ _('Loading…') ]);

		return E('span', { 'data-tip': _('The bandwidth monitor is installed but has not recorded traffic data yet. Check that the service is running under Startup.') }, [ _('No data yet') ]);
	},

	updateUsage() {
		if (!this.usageEl || !this.usageEl.parentNode) return;
		const next = this.usageNode();
		if (!next) return;
		this.usageEl.replaceWith(next);
		this.usageEl = next;
	},

	/* Live Speed in Top Devices polls client rates every 2 s; Data mode does not. */
	topDevModeChanged(mode) {
		this.liveRatesFailed = false;
		this.liveRatesFailures = 0;
		if (mode === 'live') this.syncClientRates();
		else this.stopClientRates();
	},

	clientRatesEnabled() {
		return this.topDevMode === 'live' &&
			!(typeof document !== 'undefined' && document.hidden) &&
			!(this.shown && this.root && this.root.isConnected === false) &&
			this.trafficAvailable !== false &&
			!(this.nlbwMissing?.length) &&
			(typeof dashw.layout !== 'function' || dashw.layout(this).includes('clients'));
	},

	syncClientRates() {
		if (this.clientRatesEnabled()) this.startClientRates();
		else this.stopClientRates();
	},

	startClientRates() {
		if (this.clientRatePoll || !this.clientRatesEnabled()) return;
		this.clientRatePoll = data.poll(() => this.fetchClientRates(), 2);
		this.fetchClientRates();
	},

	stopClientRates() {
		if (this.clientRatePoll && typeof this.clientRatePoll.stop === 'function') this.clientRatePoll.stop();
		this.clientRatePoll = null;
	},

	clientRatesFailed() {
		if (!this.clientRatesEnabled()) {
			this.stopClientRates();
			return;
		}
		this.liveRatesFailures = (this.liveRatesFailures || 0) + 1;
		if (this.liveRatesFailures < 2) {
			this.liveRatesFailed = false;
			return;
		}
		this.liveRatesFailed = true;
		if (typeof dashw.updateClients === 'function') dashw.updateClients(this);
	},

	fetchClientRates() {
		if (this.clientRateFetch) return this.clientRateFetch;
		if (!this.clientRatesEnabled()) {
			this.stopClientRates();
			return Promise.resolve();
		}
		const run = Promise.resolve()
			.then(() => typeof data.liveRates === 'function' ? data.liveRates() : null)
			.then((lite) => {
				if (!this.clientRatesEnabled()) {
					this.stopClientRates();
					return;
				}
				if (!lite || !lite.rates) {
					this.clientRatesFailed();
					return;
				}
				this.liveRatesFailures = 0;
				this.liveRatesFailed = false;
				const rates = {};
				Object.keys(lite.rates).forEach((mac) => { rates[String(mac).toUpperCase()] = lite.rates[mac]; });
				(this.snap?.clients || []).forEach((c) => {
					if (!c.mac) return;
					const r = rates[String(c.mac).toUpperCase()];
					if (!r) {
						if (c.online) {
							c.down = 0;
							c.up = 0;
							c.activity = 0;
						}
						return;
					}
					c.down = r.down ?? null;
					c.up = r.up ?? null;
					c.activity = r.activity ?? (c.down != null || c.up != null ? (c.down || 0) + (c.up || 0) : null);
				});
				if (typeof dashw.updateClients === 'function') dashw.updateClients(this);
			})
			.catch(() => this.clientRatesFailed());
		this.clientRateFetch = run.finally(() => { this.clientRateFetch = null; });
		return this.clientRateFetch;
	},

	async reviewFeatureInstall() {
		const mod = this.nlbwMod;
		if (!mod || this.managementWritable === false || this.installBlocked || this.install?.busy) return;
		this.install = { busy: true, status: _('Checking what will be installed…') };
		this.updateUsage();
		const res = typeof mod.reviewFeature == 'function' ? await mod.reviewFeature('activity') :
			{ ok: false, denied: false, review: null, reason: _('Installing packages is not available on this router.') };
		const r = res.review;
		const blockers = Array.isArray(r?.blockers) ? r.blockers.filter(Boolean) : [];

		if (res.denied || !res.ok || !r || r.can_apply !== true) {
			this.installBlocked = true;
			this.install = { blocked: true, denied: !!res.denied,
				reason: res.reason || r?.reason || blockers[0] || _('This install is not available on this router right now.'),
				blockers };
			this.updateUsage();
			this.showInstallBlocked(this.install);
			return;
		}

		this.install = { review: r };
		this.updateUsage();
		this.confirmFeatureInstall(r);
	},

	showInstallBlocked(info) {
		const lines = [ info.reason, ...(info.blockers || []) ].filter((x, i, a) => x && a.indexOf(x) === i);
		const close = E('button', { 'type': 'button', 'class': 'btn', 'click': () => ui.hideModal() }, [ _('Close') ]);
		ui.showModal(_('Install is not available'), [
			E('div', { 'class': 'u-sinfo warn', 'role': 'alert' }, [
				data.icon('triangle-alert'),
				E('div', {}, [ E('strong', {}, [ _('Install is not available') ]), E('ul', {}, lines.map((line) => E('li', {}, [ line ]))) ])
			]),
			E('p', { 'class': 'u-muted' }, [
				_('Install the bandwidth monitor from Add-ons, or ask an administrator to install it.')
			]),
			E('p', {}, [ E('a', { 'class': 'u-link', 'href': L.url('admin/settings/addons') }, [ _('Open Add-ons') ]) ]),
			E('div', { 'class': 'button-row' }, [ close ])
		]);
	},

	confirmFeatureInstall(review) {
		const mod = this.nlbwMod;
		if (!mod) return;
		const warnings = Array.isArray(review.warnings) ? review.warnings.filter(Boolean) : [];
		const status = E('p', { 'class': 'u-muted', 'role': 'status' }, [ _('Ready to install.') ]);
		const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': () => {
			ui.hideModal();
			if (!this.install?.busy) {
				if (!this.install?.blocked) this.install = null;
				this.updateUsage();
			}
		} }, [ _('Cancel') ]);
		const confirm = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive', 'click': async () => {
			if (confirm.disabled) return;
			confirm.disabled = cancel.disabled = true;
			confirm.textContent = _('Installing…');
			status.textContent = _('Installing packages…');
			status.className = 'u-muted';
			this.install = { busy: true, status: status.textContent };
			this.updateUsage();
			const res = typeof mod.applyFeature == 'function' ? await mod.applyFeature('activity', {
				pollMs: this.jobPollMs, timeout: this.jobTimeoutMs,
				onProgress: (job) => {
					const text = typeof mod.jobProgress == 'function' ? mod.jobProgress(job) : _('Installing packages…');
					status.textContent = text;
					this.install = { busy: true, status: text };
				}
			}) : { ok: false, reason: _('Installing packages is not available on this router.') };

			if (res.ok) {
				status.textContent = _('Bandwidth monitor installed. Refreshing data…');
				this.install = { busy: true, status: status.textContent };
				ui.hideModal();
				await this.refreshNlbwAfterInstall();
				return;
			}

			const blockers = Array.isArray(res.blockers) ? res.blockers.filter(Boolean) : [];
			const reason = res.reason || blockers[0] || _('The install did not finish.');
			if (res.denied) this.installBlocked = true;
			this.install = { blocked: !!res.denied, denied: !!res.denied, reason, blockers };
			status.className = 'u-bad';
			status.setAttribute('role', 'alert');
			status.textContent = [ reason, ...blockers ].filter((x, i, a) => x && a.indexOf(x) === i).join(' ');
			confirm.hidden = true;
			cancel.disabled = false;
			cancel.textContent = _('Close');
			this.updateUsage();
		} }, [ _('Install') ]);

		ui.showModal(_('Install bandwidth monitor?'), [
			E('p', {}, [ _('Install the bandwidth monitor to show data usage and application totals?') ]),
			...warnings.map((w) => E('p', { 'class': 'u-warn' }, [ w ])),
			status,
			E('p', { 'class': 'u-muted' }, [
				E('a', { 'class': 'u-link', 'href': L.url('admin/settings/addons') }, [ _('Open Add-ons') ])
			]),
			E('div', { 'class': 'button-row' }, [ cancel, confirm ])
		]);
	},

	async refreshNlbwAfterInstall() {
		const mod = this.nlbwMod;
		if (!mod) return;
		const [ deps, snap, periods ] = await Promise.all([
			typeof mod.dependencies == 'function' ? mod.dependencies() : Promise.resolve(this.deps),
			data.load(true),
			mod.periods()
		]);
		if (deps) this.deps = deps;
		this.nlbwMissing = missingActivity(this.deps);
		if (snap) this.snap = snap;
		if (periods) this.periodStart = dashw.period(periods, this.interval);
		this.install = null;
		this.installBlocked = false;
		this.updateUsage();
		await this.loadProtocols();
		this.draw();
	},

	portHistory(range) {
		const u = this.snap.usage, now = Date.now(), nowS = Math.floor(now / 1000), since = +u.since || 0;
		const key = (ms) => { const d = new Date(ms), pad = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
		let rows, step;
		if (range == '1d') {
			const from = Math.floor((now - 86400000) / 3600000) * 3600;
			rows = (u.hb || []).filter((r) => r[0] >= from);
			step = 3600;
		} else {
			const days = range == '1w' ? 7 : 30, from = key(now - days * 86400000);
			rows = Object.entries(u.days || {}).filter(([ d ]) => d >= from).sort().map(([ d, v ]) => [ Math.floor(new Date(`${d}T00:00:00`).getTime() / 1000), v[0], v[1] ]);
			step = 86400;
		}
		const rate = (r, i) => {
			const start = since > r[0] ? since : r[0], end = nowS < r[0] + step ? nowS : r[0] + step;
			return r[i] / (end > start ? end - start : 1);
		};
		return { times: rows.map((r) => Math.max(r[0], since) * 1000), cols: [ rows.map((r) => rate(r, 1)), rows.map((r) => rate(r, 2)) ] };
	},

	/* Fill null local buckets from the Cloudflare 5-minute backup on the same time grid. */
	async cloudGapFill(source, times, avg, request) {
		const since = Math.floor(times[0] / 1000);
		const until = Math.ceil(times[times.length - 1] / 1000);
		const res = await Promise.resolve().then(() => cloudThroughput(source.name, since, until)).catch(() => null);
		if (res && typeof res === 'object' && (res.error === 'not_configured' || res.error === 'disabled')) {
			if (request === this.historyRequest) this.cloudNoThroughput = true;
			return;
		}
		const rows = Array.isArray(res?.rows) ? res.rows : Array.isArray(res) ? res : null;
		if (!rows?.length) return;
		const by = new Map();
		for (const row of rows) {
			if (!Array.isArray(row) || row.length < 3) continue;
			const [ ts, rx, tx ] = row;
			if (!Number.isFinite(ts) || !Number.isFinite(rx) || !Number.isFinite(tx) || rx < 0 || tx < 0) continue;
			by.set(ts, [ rx, tx ]);
		}
		if (!by.size) return;
		const order = source.facing ? [ 1, 0 ] : [ 0, 1 ];
		for (let s = 0; s < order.length; s++) {
			const col = order[s];
			const series = avg[s];
			if (!Array.isArray(series)) continue;
			for (let i = 0; i < times.length; i++) {
				if (series[i] != null) continue;
				const row = by.get(Math.round(times[i] / 1000));
				if (!row) continue;
				const value = row[col];
				if (Number.isFinite(value) && value >= 0) series[i] = value * 8;
			}
		}
	},

	/* Throughput history from collectd (RAM-backed, empty after a reboot). */
	history() {
		const host = this.snap.board?.hostname;
		const range = this.historyMod ? this.range : 'live', R = chart.RANGES[range] ?? {};
		const source = this.chartDev();
		if (this.selectedKey !== sourceKey(source)) {
			this.selectedKey = sourceKey(source);
			this.recent = [];
			this.unavailable = false;
			/* Changing chart sources must not interrupt the console uplink. */
			const n = this.dev?.name;
			this.last = n && this.last[n] ? { [n]: this.last[n] } : {};
			if (this.runPoll && !document.hidden) this.backfill();
		}
		const metric = this.metricMenu.value;
		const request = ++this.historyRequest;
		this.showOffloadNote();
		if (!source || this.histKey !== `${range}/${source.name}/${metric}` || range === 'live') {
			this.chart.legend.hidden = true;
			if (range === 'live') this.histKey = null;
		}

		const lr = this.chartView == 'internet' && { '1h': '1h', '1d': '24h' }[range];

		if (range === 'live' || !source || !host) {
			this.liveFallback = false;
			this.historyNote.hidden = true;
		}
		if (range === 'live' && source) {
			this.hist = null;
			this.healthEl.hidden = true;
			this.drawRecent();
			return Promise.resolve();
		}
		if (!source || !host) {
			this.hist = null;
			this.chart.hide();
			this.healthEl.hidden = true;
			dom.content(this.chartBody, this.chartView == 'wifi' ? chartEmpty(_('No WiFi Clients Found'), _('Turn on a WiFi radio and add WiFi clients to see performance data.')) :
				chartEmpty(_('Internet traffic unavailable'), source ? _('Router history is unavailable.') : _('No active Internet interface was detected.')));
			return Promise.resolve();
		}

		if (!this.historyMod) return Promise.resolve();
		const file = data.rrdPath(host, source.name);
		const cut = this.snap.offload && source.name == uplinkDev(this.snap)?.name ? (+this.snap.usage?.since || 0) * 1000 : 0;
		const portSeries = this.chartView == 'internet' && cut && range != '1h' ? this.portHistory(range) : null;
		const rrdP = Promise.all([ chart.rrd(file, range), chart.rrd(file, range, 'MAX'), lr ? this.latHist(lr) : null ]);
		const sourceP = portSeries ? rrdP.then(([ avg, max, lat ]) => {
			const join = (old) => {
				const rows = (old?.times || []).map((t, i) => [ t, old.cols[0][i], old.cols[1][i] ]).filter((r) => r[0] < cut)
					.concat(portSeries.times.map((t, i) => [ t, portSeries.cols[0][i], portSeries.cols[1][i] ])).sort((a, b) => a[0] - b[0]);
				return { times: rows.map((r) => r[0]), cols: [ rows.map((r) => r[1]), rows.map((r) => r[2]) ] };
			};
			return [ join(avg), join(max), lat ];
		}) : rrdP;
		return sourceP.then(async ([ average, maximum, lat ]) => {
			if (request !== this.historyRequest)
				return;
			const current = metric == 'peak' ? maximum : average;
			const times = current?.times || [];
			const valuesFor = (sample) => {
				const indices = new Map(sample?.times.map((time, i) => [ time, i ]));
				return (source.facing ? [ 1, 0 ] : [ 0, 1 ]).map((k) => times.map((time) => {
					const value = sample?.cols[k]?.[indices.get(time)];
					return value == null ? null : value * 8;
				}));
			};
			const avg = valuesFor(average), peak = valuesFor(maximum);
			const latv = this.alignLat(times, lat);
			const countValid = (series) => series.filter((v) => v != null).length;
			const gapBeforeLast = (series) => {
				let last = -1;
				for (let i = 0; i < series.length; i++) if (series[i] != null) last = i;
				for (let i = 0; i < last; i++) if (series[i] == null) return true;
				return false;
			};
			const hasGaps = avg.some((series) => countValid(series) < 3 || gapBeforeLast(series));
			if (times.length && hasGaps && range === '1d' && !this.cloudNoThroughput && this.cloudUse?.error !== 'not_configured') {
				await this.cloudGapFill(source, times, avg, request);
				if (request !== this.historyRequest)
					return;
			}
			const values = metric == 'peak' ? peak : avg;

			const samples = countValid(values[0]);
			this.liveFallback = samples < 3;
			this.historyNote.hidden = !this.liveFallback;
			if (this.liveFallback) {
				this.hist = this.histKey = null;
				this.healthEl.hidden = true;
				this.historyNote.textContent = metric == 'peak' && !maximum ? _('No peak history. Showing the last 5 minutes live.') :
					!current ? _('No history for this interface. Showing the last 5 minutes live.') :
					_('Showing the last 5 minutes live while history fills in.');
				this.drawRecent();
				return;
			}
			L.resolveDefault(callHealth(), null).then((h) => {
				if (request === this.historyRequest)
					this.drawHealth(times, h);
			});

			this.hist = { times, values: this.latencyMod ? values.concat([ latv.map((l) => l?.[0] ?? null) ]) : values, detail: { avg, peak, lat: latv },
				labels: chart.labels(times, R.every, new Intl.DateTimeFormat(undefined, R.axis)) };
			/* fade in only a different chart (range, source, metric), not the minute refresh */
			const key = `${range}/${source.name}/${metric}`;

			this.chart.update({ ...this.hist, fade: key != this.histKey });
			this.showLegend(null);
			this.histKey = key;

			if (this.chartBody.firstChild !== this.chart.node)
				dom.content(this.chartBody, this.chart.node);
		});
	},

	/*
	 * The health line under the chart, from the hourly health check
	 * (cortex.health TARGET, a few pings through each WAN; kept on flash
	 * for 31 days). One row per WAN that has a check inside the chart's
	 * span (a WAN removed since then has none and no row), one cell per
	 * hour, as wide as the part of the chart that hour covers, so the cells
	 * line up with the time axis: green up to latency.GOOD (50 ms), yellow
	 * above, red when the WAN was down or nothing answered, grey for an
	 * hour without a check (router off) and striped for the current hour
	 * until its check has run. A key under the rows names the colours.
	 */
	drawHealth(times, h) {
		const t0 = (times[0] ?? 0) / 1000, t1 = (times[times.length - 1] ?? 0) / 1000;
		const now = +h?.now || Date.now() / 1000;
		const hours = [];

		for (let t = t0 - t0 % 3600; times.length && t < t1; t += 3600)
			hours.push([ t, Math.min(t + 3600, t1) - Math.max(t, t0) ]);

		const wans = Object.entries(h?.wans || {}).map(([ wan, list ]) => {
			const by = {};
			list.forEach(([ t, ms ]) => { if (hours.some(([ s ]) => s == t)) by[t] = ms; });
			return [ wan, by ];
		}).filter(([ , by ]) => Object.keys(by).length);

		if (!wans.length) {
			this.healthEl.hidden = true;
			return;
		}

		const target = h?.target;
		const cur = this.snap?.uplink?.iface?.interface?.replace(/_?6$/, '');
		const isp = this.isp?.enabled && this.isp.name ? this.isp.name : null;
		const good = this.latencyMod?.GOOD ?? 50;
		const KIND = {
			'': _('Under %d ms').format(good), warn: _('Slower'), bad: _('Down'),
			none: _('No check (router off)'), wait: _('Not checked yet')
		};
		const seen = new Set();

		this.healthEl.hidden = false;
		dom.content(this.healthEl, wans.sort(([ x ], [ y ]) => x.localeCompare(y)).map(([ wan, by ]) => {
			const name = wan == cur && isp ? `${isp} (${data.netLabel(wan)})` : data.netLabel(wan);

			return E('div', { 'class': 'u-dhrow' }, [
				E('span', { 'class': 'u-dhlbl', 'data-tip': name }, [ data.netLabel(wan) ]),
				E('div', { 'class': `u-dhealth${hours.length > 96 ? ' dense' : ''}` }, hours.map(([ t, span ]) => {
					const has = t in by, ms = by[t];
					const cls = !has ? (t + 3600 > now ? 'wait' : 'none') : ms == null ? 'bad' : ms > good ? 'warn' : '';
					const what = !has ? KIND[cls] : ms == null ? _('Down or no Internet') : target ? _('%d ms to %s').format(Math.round(ms), target) : _('%d ms').format(Math.round(ms));

					seen.add(cls);
					return E('i', { 'class': cls, 'style': `flex-grow:${Math.round(span)}`, 'data-tip': `${name} · ${data.fmtDateTime(t)} · ${what}` });
				}))
			]);
		}).concat([
			E('div', { 'class': 'u-dhkey' }, [
				E('span', {}, [ target ? _('Hourly check to %s').format(target) : _('Hourly check') ]),
				...Object.keys(KIND).filter((k) => seen.has(k)).map((k) => E('span', {}, [ E('i', { 'class': k }), KIND[k] ]))
			])
		]));
	},

	/* the 11.1 console: identity, gateway, uptime, firmware, uplink, usage, throughput */
	draw() {
		const s = this.snap;
		const b = s.board || {};
		const online = data.onlineClients(s.clients, this.aps);
		const aps = s.radios.filter((r) => !r.disabled).length;
		const ui = s.uplink?.iface;
		const ip4 = (ui?.['ipv4-address'] || [])[0]?.address;
		const ip6 = this.uplinkIp6(s, ui);
		const rel = b.release || {};
		const owRev = (/^r\d+(?:\+\d+)?/.exec(rel.revision || '') || [])[0];
		const isp = this.isp?.enabled && this.isp.name ? this.isp : null;
		const widths = (r) => {
			const cur = String(widthOf(r.htmode) || '');
			const five = !/^2/.test(r.band);
			const ai = radioStatus(this.chanai, r.name);
			const w160 = w160State(ai, null);
			const dfs = dfsState(ai);
			const w160Bad = w160 === false, dfsBad = dfs === false;

			return E('div', { 'class': 'u-wspeed' }, [ E('span', { 'class': 'u-wspeed-b' }, [ r.band.replace(/\s*GHz/, ' GHz') ]),
				...(five ? [ '20', '40', '80', '160' ] : [ '20', '40' ]).map((w) => E('span', {
					'class': `u-wspeed-w${w == cur ? ' on' : ''}${r.disabled ? ' off' : ''}${w == '160' && w160Bad ? ' na' : ''}`,
					'data-tip': w == '160' && w160Bad ? _('160 MHz is not available on this radio') : null }, [ w ])),
				five ? E('span', { 'class': `u-wspeed-w dfs${dfsBad ? ' na' : ''}`, 'data-tip': dfs === true ? _('Channels that share 5 GHz spectrum with radar. The router switches away automatically if radar is detected.') : dfsBad ? _('These channels share 5 GHz spectrum with radar and are not available on this radio.') : null }, [ 'DFS' ]) : '' ]);
		};

		dom.content(this.console, [
			E('section', { 'class': 'u-box u-console' }, [
				E('div', { 'class': 'u-dident' }, [ cui.glyph('gateway'), E('strong', {}, [ b.hostname || '?' ]) ]),
				E('div', { 'class': 'u-chain' }, [
					chainItem('router', 1, _('Gateway')),
					E('i', { 'class': 'u-chain-l' }),
					chainItem('ethernet-port', s.ports.filter((p) => p.up).length, _('Ports in use')),
					E('i', { 'class': 'u-chain-l dot' }),
					chainItem('wifi', aps, _('Radios on')),
					E('i', { 'class': 'u-chain-l dot' }),
					chainItem('monitor-smartphone', online.length, _('Clients online'))
				]),
				E('div', {}, cui.kv([
					[ _('Gateway IP'), (s.lan?.['ipv4-address'] || [])[0]?.address || '-' ],
					[ _('System Uptime'), this.uptimeEl ],
					[ _('Model'), b.model || b.board_name || '-' ],
					[ `${rel.distribution || 'OpenWrt'} ${rel.version || ''}`.trim(), E('span', { 'data-tip': rel.revision || null }, [ owRev || '-' ]) ]
				])),
				E('div', { 'class': 'u-dsep' }),
				E('div', {}, cui.kv([
					/* the ISP (logo and name) in place of the globe and interface, once known */
					[ E('a', { 'class': 'u-dwan', 'href': L.url('admin/settings/internet'), 'click': (ev) => { if (ui) { ev.preventDefault(); this.ispPanel(); } },
						'data-tip': ui && isp ? `${upName(s.uplink)} · AS${+isp.asn}` : _('WAN: the connection from this router to your internet provider.') },
						ui && isp ? [ this.ispTag(isp) ] : [ cui.icon('globe'), ui ? upName(s.uplink) : _('Internet') ]),
						/* Bridge mode (cortex/bridge.js): the router behind it is online, not this one */
						ui ? this.ispEl : E('span', { 'class': 'u-bad' }, [ _('Offline') ]) ],
					[ _('IPv4 Address'), this.addr(ip4, 4) ],
					[ _('IPv6 Address'), this.addr(ip6, 6, true) ],
					...(this.trafficAvailable ? [ [ usageLabel(s, this.currentPeriod(), this.nlbwDir, this.snapAt, this.monthly, this.cloudExtra(), this.portTotals()?.incomplete ? this.portTotals().since : null), this.usageEl = this.usageNode() ] ] : []),
					this.testing && this.speed ? [ _('Speed Test'), this.speed.values ] :
						[ _('Throughput'), E('span', { 'data-tip': this.dev ? _('Current traffic on %s (%s), not your connection speed.').format(this.dev.name, this.dev.label) : null }, [ this.liveEl ]) ]
				])),
				this.dev || this.testing ? this.sparkEl : '',
				this.testing && this.speed ? this.speed.info : '',
				this.latency ? this.latency.bar : '',
				this.speed ? this.speed.node : ''
			]),
			this.healthCard,
			s.radios.length && this.wifiRoute ? E('section', { 'class': 'u-box u-console' }, [
				E('a', { 'class': 'u-kv u-wspeed-h', 'href': L.url('admin/wifi') }, [ E('span', {}, [ _('Default WiFi Speeds') ]),
					E('span', {}, [ _('Per Radio'), cui.icon('chevron-right') ]) ]),
				E('div', { 'class': 'u-wspeed-l' }, [ E('span', { 'data-tip': _('How much radio spectrum each WiFi channel uses. Wider channels are faster but share space with more networks.') }, [ _('Channel Widths (MHz)') ]) ]),
				...s.radios.map(widths)
			]) : '',
			this.qosCard(),
			E('button', { 'type': 'button', 'class': 'u-link u-dlink', 'id': 'u-dash-widgets', 'aria-controls': 'u-dashw-panel', 'aria-expanded': 'false', 'click': () => dashw.customize(this) }, [ _('Dashboard Widgets') ])
		]);

		dashw.draw(this);
		this.syncClientRates();
	},

	/* the uplink's global IPv6: its own address, else its dynamic _6 companion, else the router's
	   address from the delegated prefix (ISPs that only delegate put none on the WAN) */
	uplinkIp6(s, ui) {
		/* offline: a LAN address from an old prefix is not the uplink's */
		if (!ui)
			return null;

		const name = ui.interface;
		const g = (i) => (i?.['ipv6-address'] || []).map((a) => a.address).filter((a) => !data.isLinkLocal(a) && !data.isULA(a))[0];
		const all = s.ifaces || [];
		const six = all.filter((i) => i.interface == `${name}_6` || i.interface == `${name}6`);

		return g(ui) || six.map(g).filter(Boolean)[0] ||
			all.filter((i) => i.interface != name).map((i) => (i['ipv6-prefix-assignment'] || []).map((p) => p['local-address']?.address).filter((a) => a && !data.isULA(a))[0]).filter(Boolean)[0];
	},

	/*
	 * The uplink's side panel, as UniFi opens it from the ISP on the
	 * dashboard: Wired Connectivity Details (status, provider, interface,
	 * port, addresses), Connection (throughput, latency, loss, uptime),
	 * Physical & Link Details (Ethernet or WiFi), SLA
	 * Monitor (the latency targets: latency and availability over 24 h) and
	 * Capacity (Smart Queues' rates). Everything comes from what the
	 * router measures; nothing is estimated.
	 */
	ispPanel() {
		const s = this.snap;
		const ui = s.uplink?.iface;

		if (!ui)
			return;

		/* a WiFi uplink or repeater: the station's link to the network it joined */
		const sta = s.uplink.kind == 'wifi' || s.uplink.kind == 'repeater' ? s.uplink.wifi : null;
		const isp = this.isp?.enabled && this.isp.name ? this.isp : null;
		const title = `${isp?.name || _('Internet')} (${upName(s.uplink)})`;
		const body = E('div', {}, [ cui.section(null, [ E('span', { 'class': 'u-muted' }, [ _('Loading…') ]) ]) ]);
		const lower = s.devices?.[ui.device] || {};
		const ok = (t) => E('span', { 'class': 'u-dok' }, [ t ]);
		const warn = (t) => E('span', { 'class': 'u-dwarn' }, [ t ]);
		const ip6 = this.uplinkIp6(s, ui);
		const ms = (v) => v == null ? _('Not available') : `${Math.round(v)} ms`;

		this.wpanel?.close();
		this.lpanel?.close();
		this.ipanel ??= new cui.Panel({});
		this.ipanel.open(title, [ { id: 'isp', icon: 'binoculars', label: _('Overview'), render: () => body } ], 'isp');

		Promise.all([ this.latHist('24h'), this.uptime() ]).then(([ hist, up ]) => {
			const win = up || { full: false, range: null };
			const targets = (this.latSt?.targets || []).filter((t) => t.enabled);
			/* per target: share of 24 h probes answered (100 - mean loss of its points) */
			const avail = targets.map((t, i) => {
				const pts = (hist[i]?.points || []).filter((p) => p[4] != null);
				return pts.length ? 100 - pts.reduce((a, p) => a + +p[4], 0) / pts.length : null;
			});
			const cur = targets.map((t) => t.current).filter((v) => v != null);
			const loss = targets.map((t) => t.loss).filter((v) => v != null);
			const lat = cur.length ? Math.min(...cur) : null;
			const lossNow = loss.length ? Math.min(...loss) : null;
			const up24 = avail.filter((v) => v != null);
			const uptime24 = up24.length ? Math.max(...up24) : null;
			/* the targets' best latency and loss, graded as on the latency card */
			const level = lat == null || !this.latencyMod ? null : this.latencyMod.fmt.level({ current: lat, loss: lossNow ?? 0 });
			const q = this.sqmMod ? (uci.sections('sqm', 'queue') || []).filter((x) => x.enabled == '1' && (x.interface == ui.l3_device || x.interface == ui.device || x.interface == ui.interface))[0] : null;
			const passing = up24.length && up24.every((v) => v >= HEALTHY_PCT);

			dom.content(body, [
				cui.section(sta ? _('WiFi Connectivity Details') : _('Wired Connectivity Details'), cui.kv([
					[ _('Connection Status'), ui.up ? ok(_('Online')) : E('span', { 'class': 'u-bad' }, [ _('Offline') ]) ],
					[ _('Service Provider'), isp ? this.ispTag(isp) : _('Not configured') ],
					[ _('Interface'), data.netLabel(ui.interface) ],
					[ sta ? _('WiFi Network') : _('Port'), E('a', { 'href': L.url('admin/settings/internet') }, [ sta ? `${sta.ssid || '-'} · ${sta.radio?.band || ''}` : (lower.name || ui.device || '-') ]) ],
					[ _('Protocol'), (ui.proto || '-').toUpperCase() ],
					[ _('IPv4 Address'), this.addr((ui['ipv4-address'] || [])[0]?.address, 4) ],
					[ _('IPv6 Address'), this.addr(ip6, 6, true) ]
				])),
				cui.section(_('Connection'), cui.kv([
					[ _('Throughput'), this.panelRate = E('span', {}, this.live ? this.rate2(this.live) : [ '—' ]) ],
					...(this.latencyMod ? [ [ _('Latency'), ms(lat) ], [ _('Packet Loss'), lossNow == null ? _('Not available') : `${+lossNow.toFixed(1)}%` ] ] : []),
					[ win.full ? _('Internet Uptime (24h)') : _('Internet Uptime (%s)').format(win.range || '-'), uptime24 == null ? _('Not available') : `${+uptime24.toFixed(2)}%` ],
					[ _('Connected For'), ui.uptime ? data.fmtDuration(ui.uptime) : _('Not available') ]
				]), { extra: level ? E('span', { 'class': level == 'good' ? 'u-dok' : 'u-dwarn' }, [ this.latencyMod.fmt.label(level) ]) : null }),
				sta ? cui.section(_('Physical & Link Details'), cui.kv([
					[ _('Signal'), sta.signal != null ? `${sta.signal} dBm${data.signalLevel(sta.signal) ? ` · ${data.signalLevel(sta.signal).word}` : ''}` : _('Not available') ],
					[ _('Channel'), sta.channel ?? _('Not available') ],
					[ _('Link Rate'), sta.link?.rx?.rate ? `${data.fmtKbit(sta.link.rx.rate)} / ${data.fmtKbit(sta.link.tx?.rate)}` : _('Not available') ]
				])) : cui.section(_('Physical & Link Details'), cui.kv([
					[ _('Speed'), lower.speed ? ok(lower.speed) : _('Not available') ],
					[ _('Duplex'), lower.duplex || _('Not available') ]
				])),
				this.latencyMod && targets.length ? cui.section(_('SLA Monitor'), targets.map((t, i) => E('div', { 'class': 'u-sla' }, cui.kv([
					[ _('Verification Server %d').format(i + 1), E('span', {}, [ E('i', { 'class': `u-sla-dot${t.current == null ? ' off' : ''}` }), ' ', `${t.method == 'tcp' || t.probe == 'tcp' ? 'TCP' : 'Ping'} (${t.host})` ]) ],
					[ _('Latency'), ms(t.current) ],
					[ win.full ? _('Availability') : _('Availability (%s)').format(win.range || '-'), avail[i] == null ? _('Not available') : `${+avail[i].toFixed(2)}%` ]
				]))), { extra: up24.length ? (passing ? ok(_('Passing')) : warn(_('Degraded'))) : null }) : '',
				this.sqmMod && q ? cui.section(_('Capacity'), cui.kv([
					[ _('ISP Download Capacity'), data.fmtKbit(q.download) ],
					[ _('ISP Upload Capacity'), data.fmtKbit(q.upload) ]
				])) : ''
			]);
		});
	},

	/* Smart Queues (sqm-scripts, cake): cake serves sparse, latency-sensitive
	   flows (calls, games, DNS) ahead of bulk transfers, so the card shows
	   those kinds of traffic. Hidden when sqm-scripts is not installed. */
	qosCard() {
		if (!this.sqmMod || !this.haveSqm) return '';
		if (typeof this.sqmMod.widget === 'function') return this.sqmMod.widget(this);
		if (typeof this.sqmMod.dashboardWidget === 'function') return this.sqmMod.dashboardWidget(this);
		return '';
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
