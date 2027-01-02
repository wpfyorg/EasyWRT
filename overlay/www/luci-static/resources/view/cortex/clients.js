'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require cortex.data as data';
'require cortex.ui as cui';
'require rpc';
'require fs';
'require cortex.chart as chart';
'require cortex.featureinstall as featureinstall';
// Modified by EasyWRT on 2026-12-28; based on luci-cortex by dtechterminal.

let apModule = null;
let apWritable = false;
let wifiRoute = true;
let portsRoute = true;
let dhcpWritable = true;
let clientWritable = true;
let settingsWritable = true;
let parentalRoute = false;
let activityDeps = { ok: true, missing: {} };
let nlbwModule = null;
let clientidAvailable = true;
let wolAvailable = false;
let wolKnown = false;
let deviceIconsOn = false;
let deviceIconsReady = false;
let deviceIconsWritable = false;

function missingActivity(deps) {
	if (!deps || deps.ok === false || !deps.missing || !Array.isArray(deps.missing.activity))
		return [];
	return deps.missing.activity.filter((p) => p === 'nlbwmon' || p === 'luci-app-nlbwmon');
}

async function optionalModule(name, has) {
	if (typeof L == 'undefined' || !L.require) return null;
	const mod = await L.require(name).catch(() => null);
	return mod && has(mod) ? mod : null;
}

async function menuTree() {
	if (typeof ui == 'undefined' || !ui.menu?.load) return null;
	try { return await ui.menu.load(); }
	catch (e) { return false; }
}

function routeState(tree, path) {
	if (tree === null) return { allowed: true, writable: true };
	if (!tree) return { allowed: false, writable: false };
	const node = path.reduce((n, k) => n?.children?.[k], tree);
	const allowed = !!node && node.satisfied !== false;
	return { allowed, writable: allowed && node.readonly !== true };
}

/*
 * Cortex client list: one row per MAC address the router knows about
 * (neighbour table, DHCP leases, Wi-Fi association lists), a filter panel
 * and a properties panel. Licensed to the public under the Apache License 2.0.
 */

const EXP_TIP = _('Estimate, not a measurement: wired clients are rated by their port link, WiFi clients by signal strength.');

function ip6Of(c) {
	const l = (c.ip6addrs || []).filter(Boolean);
	return l.find((a) => /^[23]/.test(a)) || l.find(data.isULA) || l[0] || null;
}

function ipKey(ip) {
	return data.ip2n(ip) ?? String(ip || '');
}

/* the tone of an experience word: data.SIGNAL_TIERS has the words and
   tones, anything else rated (Poor) is bad */
function expTone(e) {
	const t = data.SIGNAL_TIERS.filter((x) => x[1] == e)[0];

	return t ? `u-${t[2]}` : e ? 'u-bad' : '';
}

function rate(v, cls, arrow) {
	return (v == null) ? null : E('span', { 'class': cls }, [ arrow ? E('span', { 'class': 'u-arrow' }, [ arrow ]) : '', data.fmtRate(v) ]);
}

function arrow(text, cls, a) {
	return E('span', { 'class': cls }, [ E('span', { 'class': 'u-arrow' }, [ a ]), text ]);
}

/* a cell with a muted second line */
function two(main, sub) {
	return E('span', { 'class': 'u-cl-two' }, [ E('span', {}, [ main ]), sub ? E('span', { 'class': 'u-cl-sub' }, [ sub ]) : '' ]);
}

/* the rule of the Configuration filter: a lease that never expires */
function staticIp(c) {
	return !!c.lease && !(c.lease.expires > 0);
}

function bandOf(c) {
	return c.wireless?.iface?.radio?.bandId || null;
}

function wired(c) {
	return !!c.port && !c.stalePort;
}

/* [ router or AP name, 'Wired 1 GbE' or 'SSID (5 GHz)' ] */
function uplink(c, snap) {
	const name = c.ap || snap.board?.hostname || _('Router');
	const w = c.wireless;

	if (!w)
		return wired(c) ? [ name, [ c.via || _('Wired'), c.tech, c.sharedWith ].filter(Boolean).join(' · ') ] : [ c.via || '—' ];

	const band = w.iface?.radio?.band;
	return [ name, [ w.iface?.ssid, band ? `(${band})` : '' ].filter(Boolean).join(' ') ];
}

function signalCell(c) {
	if (!c.wireless)
		return E('span', { 'class': 'u-muted' }, [ wired(c) ? _('Wired') : '—' ]);

	const level = data.signalLevel(c.signal);
	if (!level)
		return E('span', { 'class': 'u-muted' }, [ _('Not available') ]);

	return E('span', { 'class': `u-cl-sig u-${level.tone}`, 'title': level.word }, [ data.signalBars(c.signal), `${c.signal} dBm` ]);
}

/* recent [ up, down ] samples as mirrored lines across the full width,
   oldest left and newest right: upload above the midline, download below,
   scaled to the row's highest sample; no data draws a flat full-width line */
function spark(samples) {
	let pts = (Array.isArray(samples) ? samples : []).filter((s) =>
		Array.isArray(s) && s.length >= 2 && Number.isFinite(+s[0]) && Number.isFinite(+s[1]));

	if (!pts.length) pts = [ [ 0, 0 ] ];
	if (pts.length === 1) pts = [ pts[0], pts[0] ];

	const top = Math.max(1, ...pts.map((s) => Math.max(0, +s[0], +s[1])));
	const x = (i) => (i * 110 / (pts.length - 1)).toFixed(2);
	const line = (k, dir) => pts.map((s, i) =>
		`${i ? 'L' : 'M'}${x(i)} ${(13 + dir * Math.max(0, +s[k]) / top * 11).toFixed(2)}`).join('');
	const svg = data.svgEl('svg', { 'class': 'u-cl-spark', 'viewBox': '0 0 110 26', 'preserveAspectRatio': 'none', 'aria-hidden': 'true' });

	svg.appendChild(data.svgEl('path', { 'class': 'u-cl-mid', 'd': 'M0 13H110' }));
	svg.appendChild(data.svgEl('path', { 'class': 'u-up', 'd': line(0, -1) }));
	svg.appendChild(data.svgEl('path', { 'class': 'u-down', 'd': line(1, 1) }));

	return svg;
}

/* Filter groups, in the 10.6 order: [ id, title, value(client), fixed keys ]
   Fixed keys stay listed with a zero count (e.g. WiFi with radios off). */
const GROUPS = [
	[ 'ap', _('Access Point'), (c) => c.ap || (c.wireless ? _('Local WiFi') : null) ],
	[ 'ssid', _('WiFi Network'), (c) => c.wireless?.iface.ssid ],
	[ 'status', _('Status'), (c) => c.online ? _('Online') : _('Offline'), [ _('Online'), _('Offline') ] ],
	[ 'conn', _('Connection'), (c) => c.wireless ? _('WiFi') : wired(c) ? _('Wired') : null, [ _('Wired'), _('WiFi') ] ],
	[ 'net', _('VLANs'), (c) => c.network ],
	[ 'port', _('Ports'), (c) => wired(c) ? c.via : null ],
	[ 'vendor', _('Vendors'), (c) => c.vendor ],
	[ 'speed', _('Link Speeds'), (c) => c.wireless ? null : c.tech ],
	[ 'cfg', _('Configuration'), (c) => c.lease && !(c.lease.expires > 0) ? _('Fixed IP') : _('Default') ]
];

const CLASS_NAME = data.CLASS_NAME;

/* icon picker categories: [ group, title, classes ]; the classes of each
   group come from data.CLASS_GROUP (cortex-clientid's fingerprint.uc GROUP,
   checked by the cortex-clientid tests) */
const ICON_CATEGORIES = [
	[ 'handheld', _('Phones & Tablets') ],
	[ 'computer', _('Computers') ],
	[ 'watch', _('Watches') ],
	[ 'media', _('TV & Audio') ],
	[ 'console', _('Game Consoles') ],
	[ 'printer', _('Printers') ],
	[ 'camera', _('Cameras') ],
	[ 'network', _('Network Devices') ],
	[ 'iot', _('Smart Home') ]
].map(([ id, title ]) => [ id, title, Object.keys(data.CLASS_GROUP).filter((k) => data.CLASS_GROUP[k] == id) ]);

function canLoadDeviceImages(devices) {
	const urls = devices.slice(0, 2).map((d) => data.devImage({ id: d.dev_id }, 48)?.src).filter(Boolean);

	if (!urls.length || !navigator.onLine)
		return Promise.resolve(false);

	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), 2500);
		let left = urls.length;

		const done = (ok) => {
			clearTimeout(timer);
			resolve(ok);
		};

		urls.forEach((url) => {
			const image = new Image();
			image.referrerPolicy = 'no-referrer';
			image.onload = () => done(true);
			image.onerror = () => { if (--left == 0) done(false); };
			image.src = url;
		});
	});
}

let callHistory = null;
function clientHistory(mac, range) {
	callHistory ??= rpc.declare({ object: 'cortex.clientid', method: 'history', params: [ 'mac', 'range' ] });
	return callHistory(mac, range);
}

let callRoamHistory = null;
function roamHistory(mac, version) {
	callRoamHistory ??= rpc.declare({ object: 'easywrt.timeline', method: 'changes', params: [ 'from', 'to', 'mac', 'version', 'kind' ], reject: true });
	return callRoamHistory(0, 0, mac, version || '', 'roamed');
}

function roamTime(ts) {
	const d = new Date(Number(ts) * 1000);
	try {
		return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
	} catch (e) {
		return d.toLocaleString();
	}
}

function roamBand(band) {
	return { '2.4': '2.4 GHz', '5': '5 GHz', '6': '6 GHz', wired: _('Wired') }[band] || '';
}

/* Recorded uplinks carry a name and an internal id; never show the id. */
function roamName(uplink) {
	const name = typeof uplink === 'string' ? uplink : uplink?.name;
	return typeof name === 'string' ? name.trim() : '';
}

let callWolStatus = null;
function wolStatus() {
	if (typeof rpc?.declare !== 'function')
		return Promise.resolve({ available: false, known: false });
	callWolStatus ??= rpc.declare({ object: 'easywrt', method: 'wol_status', reject: true });
	if (typeof callWolStatus !== 'function')
		return Promise.resolve({ available: false, known: false });
	return Promise.resolve().then(() => callWolStatus()).then(
		(r) => ({ available: r?.available === true, known: true }),
		() => ({ available: false, known: false })
	);
}

async function wolStatusAfterInstall() {
	let st = { available: false, known: false };
	for (const delay of [ 0, 250, 500 ]) {
		if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
		st = await wolStatus();
		if (st.known) return st;
	}
	return st;
}

let callWolWake = null;
function wolWake(mac, iface) {
	if (typeof rpc?.declare !== 'function')
		return Promise.resolve({ ok: false, error: _('Wake-on-LAN is unavailable.') });
	callWolWake ??= rpc.declare({ object: 'easywrt', method: 'wake', params: [ 'mac', 'iface' ] });
	if (typeof callWolWake !== 'function')
		return Promise.resolve({ ok: false, error: _('Wake-on-LAN is unavailable.') });
	return Promise.resolve().then(() => callWolWake(mac, iface || undefined));
}

function validUnicastMac(mac) {
	if (typeof mac !== 'string' || !/^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/.test(mac))
		return false;
	const lower = mac.toLowerCase();
	if (lower === '00:00:00:00:00:00' || lower === 'ff:ff:ff:ff:ff:ff')
		return false;
	return (parseInt(lower.slice(0, 2), 16) & 1) === 0;
}

const WOL_NON_LAN_PROTOS = new Set([
	'pppoe', 'ppp', 'pppoa', 'l2tp', 'pptp', 'qmi', 'mbim', 'ncm', '3g', '4g',
	'wwan', 'modemmanager', 'wireguard', 'openvpn', 'gre', 'grev6', 'gretap',
	'ipip', 'sit', '6in4', '6to4', '6rd', 'dslite', 'xfrm', 'vxlan', 'none', 'relay'
]);

function isApClient(c) {
	return Boolean(c?.ap || c?.apMac);
}

function wolIface(c, snap, fallbackIp) {
	const lastUplink = c?.online === false && typeof data.clientUplink === 'function' ? data.clientUplink(c.mac) : null;
	if (lastUplink?.wifi === true)
		return null;
	const baseIfaces = Array.isArray(snap?.ifaces) ? snap.ifaces : [];
	const ifaces = snap?.lan && !baseIfaces.includes(snap.lan) ? [ ...baseIfaces, snap.lan ] : baseIfaces;
	const wans = new Set((snap?.wans || []).map((w) => w?.interface).filter(Boolean));
	if (snap?.bridge?.iface)
		wans.add(snap.bridge.iface);
	const localDevs = snap?.devices && typeof snap.devices === 'object' && Object.keys(snap.devices).length
		? snap.devices : null;
	const labelOf = typeof data.netLabel === 'function' ? data.netLabel : (n) => String(n ?? '');
	const isLocalLanIface = (i) => {
		if (!i || !i.interface || i.interface === 'loopback' || wans.has(i.interface))
			return false;
		if (/^(wan|wwan|usbwan|pppoe|gpon|modem)/i.test(String(i.interface)))
			return false;
		const proto = String(i.proto || '').toLowerCase();
		if (proto && WOL_NON_LAN_PROTOS.has(proto))
			return false;
		let fwZones = [];
		try { fwZones = uci.sections('firewall', 'zone') || []; } catch (e) {}
		const zones = fwZones.filter((z) => String(z.network || '').split(/[,\s]+/).includes(i.interface));
		if (zones.some((z) => /^(wan|wwan)/i.test(z.name) || (z.masq === '1' && !/^lan$/i.test(z.name))))
			return false;
		if (i.interface !== 'lan' && (proto === 'dhcp' || proto === 'dhcpv6'))
			return zones.some((z) => /^lan/i.test(z.name));
		return true;
	};
	const pick = (i) => {
		if (!isLocalLanIface(i))
			return null;
		const cfg = snap.netcfg?.[i.interface];
		if (cfg && (cfg.disabled === '1' || (cfg.type !== 'bridge' && !cfg.device && !cfg.ifname)))
			return null;
		const dev = i.l3_device || i.device || null;
		if (typeof dev !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/.test(dev) || dev.includes('..'))
			return null;
		if (dev.toLowerCase() === 'lo' || /^(wan|wwan|usbwan|pppoe-|ppp-|br-wan)/i.test(dev))
			return null;
		if (localDevs && !Object.prototype.hasOwnProperty.call(localDevs, dev))
			return null;
		return dev;
	};
	if (c?.network) {
		const want = String(c.network).toLowerCase();
		const match = ifaces.find((i) => i?.interface && (
			String(i.interface || '').toLowerCase() === want ||
			String(labelOf(i.interface) || '').toLowerCase() === want
		));
		if (match)
			return pick(match);
	}
	const matchSubnet = (ips) => {
		if (!ips.length || typeof data.inCidr !== 'function')
			return undefined;
		let best, bestMask = -1;
		for (const i of ifaces) {
			for (const a of i['ipv4-address'] || []) {
				const mask = +a?.mask;
				if (!a?.address || !(mask > 0 && mask <= 32)) continue;
				const cidr = `${a.address}/${mask}`;
				if (mask > bestMask && ips.some((ip) => data.inCidr(ip, cidr))) {
					// A known but ineligible subnet must not fall back to another LAN.
					best = pick(i);
					bestMask = mask;
				}
			}
		}
		return best;
	};
	const clientIps = [ ...(Array.isArray(c?.ipaddrs) ? c.ipaddrs : []), c?.ip, c?.lease?.ipaddr ]
		.filter((a) => typeof a === 'string' && a.length > 0);
	const byClientIp = matchSubnet(clientIps);
	if (byClientIp !== undefined)
		return byClientIp;
	const fallbackIps = (Array.isArray(fallbackIp) ? fallbackIp : [ fallbackIp ])
		.filter((a) => typeof a === 'string' && a.length > 0);
	const byFallbackIp = matchSubnet(fallbackIps);
	if (byFallbackIp !== undefined)
		return byFallbackIp;
	if (isApClient(c) || c?.wireless)
		return null;
	return pick(snap?.lan) || pick(ifaces.find((i) => i?.interface === 'lan')) || undefined;
}

async function snapshot(refresh) {
	const [ s, remote ] = await Promise.all([
		data.load(refresh),
		apModule?.snapshot ? Promise.resolve().then(() => apModule.snapshot(refresh)).catch(() => null) : null
	]);
	if (!remote?.aps?.length) return s;

	// Adopted APs belong in Devices, not Clients (same exclusion as Topology).
	const upper = m => String(m || '').toUpperCase();
	const apMacs = new Map();
	for (const ap of remote.aps) {
		for (const u of data.apMacAddresses(ap)) apMacs.set(u, ap);
	}

	// The router can see a shared port, not the downstream AP's Ethernet jack.
	const shared = new Map();
	for (const c of s.clients) {
		const ap = apMacs.get(upper(c.mac));
		if (!ap?.online || c.wireless || !wired(c)) continue;
		if (!shared.has(c.port)) shared.set(c.port, new Set());
		shared.get(c.port).add(ap.name || ap.mac || ap.id);
	}

	// accesspoints.snapshot already drops conflicting associations during roams.
	// Keep local identities and counters without changing the shared data cache.
	const rows = new Map(s.clients.filter(c => !apMacs.has(upper(c.mac))).map(c => [ c.mac, c ]));
	const hidden = new Map((s.llonly || []).filter(c => !apMacs.has(upper(c.mac))).map(c => [ c.mac, c ]));
	for (const ap of remote.aps) {
		if (!ap.online) continue;
		for (const sta of ap.clients || []) {
			const mac = sta.mac;
			if (!mac || apMacs.has(upper(mac))) continue;
			const local = rows.get(mac) || hidden.get(mac);
			if (local?.gateway || local?.wireless) continue;
			const name = ap.name || ap.mac || ap.id;
			const band = sta.band === '2g' ? '2.4 GHz' : sta.band === '5g' ? '5 GHz' : sta.band === '6g' ? '6 GHz' : null;
			const c = {
				mac, kind: 'generic', display: sta.name || mac, ipaddrs: [], ip6addrs: [],
				...local, online: true, llonly: false, port: null, tech: null,
				ap: name, apMac: ap.mac || null, apManage: !!ap.manage, apCtl: ap.manage ? (ap.ctl || 1) : 0,
				via: [ name, sta.ssid ].filter(Boolean).join(' · '),
				signal: sta.signal, wireless: { sta, iface: { ssid: sta.ssid, radio: { band, bandId: sta.band, channel: sta.channel } } }
			};
			data.clientUplink?.(mac, [ sta.ssid || '?', band ].filter(Boolean).join(' · '), local?.port || null, true);
			c.experience = data.experience(c);
			rows.set(mac, c);
			hidden.delete(mac);
		}
	}
	for (const c of rows.values()) {
		const names = shared.get(c.port);
		if (names && wired(c) && !c.wireless)
			rows.set(c.mac, { ...c, sharedWith: `${_('Shared with')} ${[...names].join(', ')}` });
	}
	return { ...s, clients: [...rows.values()], llonly: [...hidden.values()] };
}

return view.extend({
	async load() {
		apModule = await optionalModule('cortex.accesspoints', (m) => typeof m.snapshot == 'function');
		if (!apModule && (typeof L == 'undefined' || !L.require) && typeof accesspoints != 'undefined') apModule = accesspoints;
		const tree = await menuTree();
		const ap = routeState(tree, [ 'admin', 'settings', 'accesspoints' ]);
		if (apModule && !ap.allowed) apModule = null;
		apWritable = !!apModule && ap.writable;
		wifiRoute = routeState(tree, [ 'admin', 'wifi' ]).allowed;
		portsRoute = routeState(tree, [ 'admin', 'ports' ]).allowed;
		const dhcp = routeState(tree, [ 'admin', 'network', 'dhcp' ]);
		dhcpWritable = dhcp.writable;
		/* The Clients page itself needs read access only; its settings write the DHCP and firewall configuration. */
		clientWritable = routeState(tree, [ 'admin', 'settings', 'networks' ]).writable;
		settingsWritable = clientWritable && dhcpWritable;
		parentalRoute = !!tree && routeState(tree, [ 'admin', 'settings', 'parental' ]).allowed;
		nlbwModule = await optionalModule('cortex.nlbw', (m) => m && typeof m.dependencies == 'function');
		if (!nlbwModule && typeof nlbw !== 'undefined' && nlbw) nlbwModule = nlbw;
		const deps = nlbwModule
			? await nlbwModule.dependencies().catch(() => ({ ok: false, denied: false, missing: {} }))
			: { ok: true, missing: {} };
		activityDeps = deps || { ok: true, missing: {} };
		const iconsWritable = typeof data.canSetDeviceIcons === 'function'
			? Promise.resolve().then(() => data.canSetDeviceIcons()).then((ok) => ok === true, () => false)
			: Promise.resolve(clientWritable);
		return Promise.all([ data.useStyles(), snapshot(), clientWritable ? wolStatus() : Promise.resolve({ available: false, known: false }), iconsWritable ]).then(async (r) => {
			const snap = r[1];
			clientidAvailable = snap.clientidAvailable === true || (snap.clientidAvailable === undefined && snap.identify === true);
			wolAvailable = r[2]?.available === true;
			wolKnown = r[2]?.known === true;
			deviceIconsWritable = r[3] === true;
			const info = typeof data.deviceIconsInfo === 'function'
				? await Promise.resolve().then(() => data.deviceIconsInfo()).catch(() => ({ on: false, ready: false }))
				: typeof data.deviceIcons === 'function'
					? { on: await Promise.resolve().then(() => data.deviceIcons()).catch(() => false), ready: true }
					: { on: false, ready: false };
			deviceIconsOn = info?.on === true;
			deviceIconsReady = info?.ready === true;
			return snap;
		});
	},

	render(snap) {
		this.snap = snap;
		this.clientidAvailable = clientidAvailable;
		this.wolAvailable = wolAvailable;
		this.wolKnown = wolKnown;
		this.deviceIcons = deviceIconsOn;
		this.deviceIconsReady = deviceIconsReady;
		this.deviceIconsWritable = deviceIconsWritable;
		this.deviceIconsError = '';
		this.wolNotice = null;
		this.trafficAvailable = !!nlbwModule;
		this.nlbwMissing = missingActivity(activityDeps);
		this.activityDeps = activityDeps;
		this.query = '';
		this.filters = {};
		this.showLL = false;
		this.roamCache = new Map();

		this.rates = {};
		this.counters = {};
		this.sample();
		const approx = snap.offload === true;
		const approxTip = _('Hardware offloading reports traffic late and sometimes twice.');

		const columns = [
			{ key: 'online', title: '', cls: 'u-c-dot', fixed: true, phone: true, render: (c) => cui.dot(c.online ? 'ok' : '') },
			{ key: 'display', w: 200, title: _('Client'), fixed: true, phone: true, action: true, cls: 'u-c-name u-c-client-name', render: (c) => this.nameCell(c) },
			{ key: 'ip', w: 110, title: _('IP Address'), value: (c) => ipKey(c.ipaddrs?.[0] || ''),
				render: (c) => c.ipaddrs?.[0] ? two(c.ipaddrs[0], staticIp(c) ? _('Static IP') : '') : null },
			{ key: 'uplink', w: 150, title: _('Uplink'), value: (c) => uplink(c, this.snap).join(' '), render: (c) => two(...uplink(c, this.snap)) },
			{ key: 'signal', w: 96, title: _('Signal'), value: (c) => c.wireless ? c.signal : null, render: (c) => signalCell(c) },
			{ key: 'live', w: 232, title: approx ? _('Live Rate (Approximate)') : _('Live Rate'), tip: approx ? approxTip : null, phone: true, cls: 'u-c-live', value: (c) => this.rates[c.mac]?.slice(-1)[0].reduce((a, b) => a + b), render: (c) => this.liveCell(c) },
			{ key: 'total', w: 110, title: approx ? _('Total Traffic (Approximate)') : _('Total Traffic'), tip: approx ? approxTip : _('Traffic in the current bandwidth monitor period, not the last 24 hours.'),
				value: (c) => (c.rx_bytes != null) ? (c.rx_bytes || 0) + (c.tx_bytes || 0) : null,
				render: (c) => c.rx_bytes != null ? two(arrow(data.fmtBytes(c.tx_bytes || 0), 'u-up', '↑'), arrow(data.fmtBytes(c.rx_bytes || 0), 'u-down', '↓')) : this.usageCell(c) },
			{ key: 'vendor', w: 82, title: _('Vendor'), hidden: true },
			{ key: 'via', w: 118, title: _('Connection'), hidden: true },
			{ key: 'network', w: 88, title: _('Network'), hidden: true },
			{ key: 'ssid', w: 88, title: _('WiFi'), hidden: true, value: (c) => c.wireless ? c.wireless.iface.ssid : null },
			{ key: 'experience', w: 104, title: _('Experience'), hidden: true, tip: EXP_TIP, render: (c) => c.experience ? E('span', { 'class': expTone(c.experience) }, [ c.experience ]) : null },
			{ key: 'tech', w: 102, title: _('Technology'), hidden: true, render: (c) => c.tech ? E('span', { 'class': c.wireless ? '' : 'u-ok' }, [ c.tech ]) : null },
			{ key: 'channel', w: 130, title: _('Channel'), hidden: true, value: (c) => c.wireless ? c.wireless.iface.radio.channel : null },
			/* the first global IPv6 address (ULA, then link-local, if none) */
			{ key: 'ip6', w: 160, title: _('IPv6 Address'), hidden: true, cls: 'u-mono u-c-ip6',
				value: (c) => ip6Of(c), render: (c) => ip6Of(c) ? E('span', { 'data-tip': (c.ip6addrs || []).join('\n') }, [ ip6Of(c) ]) : null },
			{ key: 'mac', title: _('MAC Address'), hidden: true, cls: 'u-mono' },
			{ key: 'activity', w: 98, title: _('Activity'), hidden: true, render: (c) => rate(c.activity, '') },
			{ key: 'down', w: 98, title: _('Download'), hidden: true, render: (c) => rate(c.down, 'u-down', '↓') },
			{ key: 'up', w: 98, title: _('Upload'), hidden: true, render: (c) => rate(c.up, 'u-up', '↑') },
			{ key: 'usage', w: 114, title: _('Data Usage'), hidden: true, tip: _('Traffic in the current bandwidth monitor period, not the last 24 hours.'), value: (c) => (c.rx_bytes != null) ? (c.rx_bytes || 0) + (c.tx_bytes || 0) : null, render: (c) => this.usageCell(c) },
			{ key: 'uptime', w: 134, title: _('Uptime'), hidden: true, render: (c) => c.uptime ? data.fmtDuration(c.uptime) : null }
		];

		/* v2 made the columns above the defaults: saved lists gain them */
		const saved = cui.store('cortex.cols.clients');
		if (Array.isArray(saved) && !cui.store('cortex.cols.clients.v2'))
			cui.store('cortex.cols.clients', saved.concat([ 'uplink', 'signal', 'live', 'total' ].filter((k) => !saved.includes(k))));
		cui.store('cortex.cols.clients.v2', 1);

		this.table = new cui.Table(this.trafficAvailable ? columns : columns.filter((c) => ![ 'live', 'total', 'activity', 'down', 'up', 'usage' ].includes(c.key)), {
			id: 'clients',
			rowKey: 'mac',
			noun: _('Client Devices'),
			onclick: (c) => this.selectClient(c.mac),
			noData: [ _('No clients yet'), _('Devices appear here once they talk to the router.') ]
		});

		this.note = E('p', { 'class': 'u-tbl-note' });
		this.offloadNote = E('p', { 'class': 'u-tbl-note u-muted', 'role': 'status' });
		this.panel = new cui.Panel({ onclose: () => this.closed() });
		const search = cui.search(_('Search name, IP or MAC'), (q) => { this.query = q; this.draw(); });

		this.quick = 'all';
		this.quickBox = E('div', { 'class': 'u-cl-quick' });
		this.totals = E('div', { 'class': 'u-cl-totals' });

		this.view = 'main';
		this.viewBox = E('div');
		const views = cui.cap([
			{ id: 'main', label: _('Filters') },
			{ id: 'visibility', label: _('Visibility') }
		], this.view, (v) => { this.view = v; this.draw(); });

		const phonebar = cui.side([
			views,
			this.viewBox,
			cui.links([
				[ _('Clear Filters'), () => {
					search.querySelector('input').value = '';
					this.query = '';
					this.quick = 'all';
					this.showLL = false;
					this.filters = {};
					this.draw();
				} ],
				dhcpWritable ? [ _('Add Client'), () => location.href = L.url('admin/network/dhcp') ] : null,
				[ _('Customize Columns'), () => this.table.customize() ]
			])
		]);

		const root = E('div', { 'class': 'u-list' }, [
			phonebar,
			E('div', { 'class': 'u-cl-bar' }, [ this.quickBox, search, this.totals ]),
			this.offloadNote,
			this.table.node,
			E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot, this.note ])
		]);

		this.draw();

		const syncPanel = () => {
			const mac = /(?:^#|&)client=([0-9A-Fa-f:]{17})(?:&|$)/.exec(location.hash)?.[1];
			if (mac)
				this.open(mac.toUpperCase());
			else
				this.panel.close();
		};
		window.addEventListener('hashchange', syncPanel);
		window.setTimeout(syncPanel, 0);

		data.poll(() => snapshot(true).then((s) => {
			this.snap = s;
			this.sample();
			this.draw();
			if (typeof data.deviceIconsInfo === 'function') {
				Promise.resolve(data.deviceIconsInfo()).then((info) => {
					if (!info) return;
					const on = info.on === true, ready = info.ready === true;
					if (on !== this.deviceIcons || ready !== this.deviceIconsReady) {
						this.deviceIcons = on;
						this.deviceIconsReady = ready;
						this.draw();
					}
				}).catch(() => {});
			}

			/* The Settings tab holds inputs; do not redraw under the user. */
			if (this.panel.isOpen && this.table.selected && this.panel.active != 'settings')
				this.open(this.table.selected, true);
		}), 10);

		/* The rates alone refresh every 2 s through the light call; cells are
		   patched in place so focus, menus and scrolling stay, and the table
		   reorders only on the 10 s snapshot draw above. */
		data.poll(() => Promise.resolve().then(() => data.liveRates()).then((lite) => {
			if (!lite || !lite.rates || typeof lite.rates != 'object') return;
			this.applyLive(lite.rates);
			this.updateLive();
		}), 2);

		return root;
	},

	/* apply one light rates reply, appending each client's newest sample */
	applyLive(rates) {
		const now = Date.now();

		for (const c of this.snap.clients.concat(this.snap.llonly || [])) {
			const e = rates[c.mac] ?? rates[String(c.mac || '').toUpperCase()];

			if (!e) continue;
			if (e.up != null) c.up = e.up;
			if (e.down != null) c.down = e.down;
			if (c.up != null && c.down != null) {
				this.rates[c.mac] = (this.rates[c.mac] || []).concat([ [ c.up, c.down ] ]).slice(-40);
				c.activity = c.up + c.down;
			}
		}

		this.liveAt = now;
	},

	/* replace only the Live Rate cells already in the table */
	updateLive() {
		if (!this.table?.node?.querySelectorAll) return;

		const byMac = {};
		for (const c of this.all()) byMac[c.mac] = c;

		this.table.node.querySelectorAll('tbody tr[data-key]').forEach((tr) => {
			const td = tr.querySelector('td.u-c-live');
			const c = byMac[tr.getAttribute('data-key')];
			if (td && c) dom.content(td, this.liveCell(c) ?? '-');
		});
	},

	all() {
		return this.showLL ? this.snap.clients.concat(this.snap.llonly || []) : this.snap.clients;
	},

	/*
	 * The last 40 [ up, down ] rates per client, one per poll (10 s), for the
	 * Live Rate bars. nlbwmon rates change every 30 s (the collector's tick);
	 * local WiFi clients get a 10 s rate from the station byte counters the
	 * poll already reads (AP rx is the client's upload), unless they went
	 * back (reconnect).
	 */
	sample() {
		const now = Date.now();
		const rates = {};
		const counters = {};

		for (const c of this.snap.clients.concat(this.snap.llonly || [])) {
			let up = c.up, down = c.down;
			const p = this.counters[c.mac];

			const iface = c.wireless?.iface?.ifname;
			if (iface && c.rxbytes != null && c.txbytes != null) {
				counters[c.mac] = { iface, t: now, rx: c.rxbytes, tx: c.txbytes };

				if (p && p.iface === iface && now > p.t && c.rxbytes >= p.rx && c.txbytes >= p.tx) {
					up = (c.rxbytes - p.rx) * 8000 / (now - p.t);
					down = (c.txbytes - p.tx) * 8000 / (now - p.t);
				}
			}

			if (up != null && down != null)
				rates[c.mac] = (this.rates[c.mac] || c.rate_history || []).concat([ [ up, down ] ]).slice(-40);
		}

		this.rates = rates;
		this.counters = counters;
	},

	liveCell(c) {
		const r = this.rates[c.mac];

		if (!r)
			return null;

		const [ up, down ] = r[r.length - 1];

		return E('span', { 'class': 'u-cl-live' }, [
			spark(r),
			E('span', { 'class': 'u-cl-two' }, [ arrow(data.fmtRate(up), 'u-up', '↑'), arrow(data.fmtRate(down), 'u-down', '↓') ])
		]);
	},

	usageCell(c) {
		if (c.rx_bytes != null)
			return data.fmtBytes((c.rx_bytes || 0) + (c.tx_bytes || 0));

		const missing = this.nlbwMissing || [];
		const state = typeof this.snap.nlbwState === 'string' ? { state: this.snap.nlbwState } : (this.snap.nlbwState || {});
		let tip, label;

		if (missing.length) {
			tip = _('Traffic usage reporting is not installed. Open Add-ons to install the bandwidth monitor.');
			label = _('Not installed');
		}
		else if (state.state === 'denied') {
			tip = _('Traffic accounting is not available for this account.');
			label = _('Not available');
		}
		else if (state.state === 'absent') {
			tip = _('The bandwidth monitor service is not installed on this router.');
			label = _('Not installed');
		}
		else if (state.state === 'unavailable' || this.activityDeps?.ok === false) {
			tip = _('Traffic accounting is unavailable. Check that the bandwidth monitor is running and the router connection.');
			label = _('Not available');
		}
		else if (!state.state) {
			tip = _('Traffic accounting data is still loading.');
			label = _('Loading…');
		}
		else {
			tip = _('No traffic recorded for this client in the current period.');
			label = _('No data yet');
		}

		return E('span', { 'data-tip': tip, 'aria-label': tip }, [ label ]);
	},

	nameCell(c) {
		const detail = [ c.gateway ? _('Gateway') : '', c.llonly ? _('IPv6 link-local only') : '' ].filter(Boolean).join(' · ');
		const sub = [ c.hostname != c.display ? c.hostname : '', c.model || c.dev?.name ].filter(Boolean).join(' · ');
		return E('span', { 'class': 'u-name', 'title': detail || null }, [
			cui.client(c, 20),
			E('span', { 'class': 'u-name-t' }, [ two(c.display, sub) ])
		]);
	},

	toggleDeviceIcons(on) {
		if (!this.deviceIconsWritable || !clientidAvailable || typeof data.setDeviceIcons !== 'function')
			return;
		const seq = this.deviceIconsSeq = (this.deviceIconsSeq || 0) + 1;
		this.deviceIconsError = '';
		Promise.resolve().then(() => data.setDeviceIcons(!!on)).then((value) => {
			if (seq !== this.deviceIconsSeq) return;
			this.deviceIcons = value === true;
			this.draw();
			if (this.panel.isOpen && this.table.selected && this.panel.active != 'settings')
				this.open(this.table.selected, true);
		}, (e) => {
			if (seq !== this.deviceIconsSeq) return;
			this.deviceIconsError = e?.message || _('Could not save this setting. Try again.');
			this.draw();
		});
	},

	draw() {
		const all = this.all();
		const q = this.query;

		/* Group counts are taken over the search result, so they add up. */
		const searched = all.filter((c) => !q || [ c.display, c.name, c.ip, c.mac, c.via, c.vendor, c.network ]
			.concat(c.ipaddrs || [], c.ip6addrs || []).some((v) => v && String(v).toLowerCase().indexOf(q) >= 0));

		const rows = searched.filter((c) => GROUPS.every(([ id, , fn ]) => {
			const f = this.filters[id];

			return !f || !f.length || f.indexOf(fn(c)) >= 0;
		}));

		/* the buttons above the table: counts over the filtered rows */
		const quick = [
			[ 'all', _('All'), () => true ],
			[ 'online', _('Online'), (c) => c.online ],
			[ '5g', '5 GHz', (c) => bandOf(c) == '5g' ],
			[ '2g', '2.4 GHz', (c) => bandOf(c) == '2g' ],
			[ '6g', '6 GHz', (c) => bandOf(c) == '6g' ],
			[ 'wired', _('Wired'), wired ]
		].map(([ id, label, fn ]) => [ id, label, fn, rows.filter(fn).length ])
			.filter(([ id, , , n ]) => id != '6g' || n || this.quick == id);
		const pick = quick.find(([ id ]) => id == this.quick) || quick[0];
		const shown = rows.filter(pick[2]);

		dom.content(this.quickBox, cui.cap(quick.map(([ id, label, , n ]) => ({ id, label: `${label} ${n}` })), pick[0],
			(id) => { this.quick = id; this.draw(); }));

		const period = shown.filter((c) => c.rx_bytes != null);
		const sum = (k) => period.reduce((n, c) => n + (c[k] || 0), 0);
		dom.content(this.totals, period.length ? [
			E('span', { 'data-tip': _('In the current bandwidth monitor period') }, [ _('Total upload'), ' ', arrow(data.fmtBytes(sum('tx_bytes')), 'u-up', '↑') ]),
			E('span', { 'data-tip': _('In the current bandwidth monitor period') }, [ _('Total download'), ' ', arrow(data.fmtBytes(sum('rx_bytes')), 'u-down', '↓') ])
		] : []);

		const group = ([ id, title, fn, fixed ]) => {
			const counts = Object.create(null);
			(fixed || []).forEach((k) => counts[k] = 0);
			for (const k of this.filters[id] || []) counts[k] = 0;
			searched.forEach((c) => {
				const v = fn(c);
				if (v != null) counts[v] = (counts[v] || 0) + 1;
			});

			const keys = fixed ? Object.keys(counts) : Object.keys(counts).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

			if (!keys.length)
				return '';

			return cui.group(`clients.${id}`, title, keys.map((k) => cui.check(k, counts[k], (this.filters[id] || []).indexOf(k) >= 0, (on) => {
				const f = (this.filters[id] || []).filter((x) => x != k);

				if (on) f.push(k);
				if (f.length) this.filters[id] = f; else delete this.filters[id];

				this.draw();
			})));
		};
		const G = (id) => group(GROUPS.filter((g) => g[0] == id)[0]);

		if (this.view == 'visibility') {
			const pictures = clientidAvailable && this.deviceIconsReady ? E('div', {}, [
				cui.toggle(_('Device pictures from Ubiquiti'), this.deviceIcons === true,
					this.deviceIconsWritable ? (on) => this.toggleDeviceIcons(on) : null,
					_('Read-only session. Changing this setting requires write access.')),
				this.deviceIconsError ? E('p', { 'class': 'u-bad', 'role': 'alert' }, [ this.deviceIconsError ]) : '',
				E('p', { 'class': 'u-muted' }, [ _('When on, the browser loads device pictures from Ubiquiti\'s website, which can see your public IP address and which pictures are requested. The setting is saved on this router and applies to every browser.') ])
			]) : '';
			dom.content(this.viewBox, [
				cui.toggle(_('IPv6 link-local only devices'), this.showLL, (on) => { this.showLL = on; this.draw(); }),
				pictures,
				G('status'), G('conn'), G('ap'), G('ssid'),
				...GROUPS.filter(([ id ]) => this.filters[id] && ![ 'status', 'conn', 'ap', 'ssid' ].includes(id)).map(group)
			]);
		}
		else {
			dom.content(this.viewBox, [
				G('status'), G('conn'), this.filters.ap ? G('ap') : '', this.filters.ssid ? G('ssid') : '',
				G('net'), G('port'), G('vendor'), G('speed'),
				G('cfg')
			]);
		}

		this.table.update(shown, q || Object.keys(this.filters).length || pick[0] != 'all');

		const ll = (this.snap.llonly || []).length;
		dom.content(this.offloadNote, this.snap.offload === true ? [ _('Approximate: hardware offloading reports traffic late and sometimes twice.') ] : []);

		dom.content(this.note, ll ? [
			this.showLL
				? _('Showing %d neighbour(s) known only by an IPv6 link-local address.').format(ll)
				: _('%d neighbour(s) known only by an IPv6 link-local address (no IPv4, lease or name) are not counted as devices.').format(ll),
			' ',
			E('button', { 'class': 'u-link', 'type': 'button', 'click': () => { this.showLL = !this.showLL; this.draw(); } },
				[ this.showLL ? _('Hide') : _('Show') ])
		] : []);
	},

	selectClient(mac) {
		const hash = `#client=${mac}`;
		if (this.panel.isOpen)
			history.replaceState(history.state, '', hash);
		else
			history.pushState({ ...history.state, cortexClientPanel: true }, '', hash);
		this.open(mac);
	},

	open(mac, refresh) {
		const c = this.snap.clients.concat(this.snap.llonly || []).find((client) => client.mac == mac);

		if (!c) {
			this.panel.close();
			return;
		}

		this.table.select(mac);

		const tabs = [
			{ id: 'overview', icon: 'binoculars', label: _('Overview'), render: () => [ this.head(c), ...this.overview(c) ] },
			{ id: 'insights', icon: 'chart-column', label: _('Insights'), render: () => [ this.head(c), ...this.insights(c) ] }
		];
		if (settingsWritable)
			tabs.push({ id: 'settings', icon: 'settings', label: _('Settings'), render: () => [ this.head(c), ...this.settings(c) ] });

		this.panel.open(c.display, tabs, refresh ? this.panel.active : 'overview');
	},

	closed() {
		this.table.select(null);
		if (history.state?.cortexClientPanel)
			history.back();
		else if (location.hash.startsWith('#client='))
			history.replaceState(history.state, '', location.pathname + location.search);
	},

	/*
	 * The panel's head on every tab, after Lookout's device page (MIT,
	 * credited in this repo): picture, name, maker and model, and the live
	 * facts (rates, signal, link rate); facts the router lacks are left out.
	 */
	head(c) {
		const w = c.wireless;
		const picture = cui.client(c, 80, 'cx-icon u-glyph u-dimg-l');
		const canEdit = this.snap.identify && clientWritable && !c.gateway && c.mac != '00:00:00:00:00:00';
		const model = c.model || c.dev?.name;
		const maker = c.vendor && !(model && model.toLowerCase().includes(c.vendor.toLowerCase())) ? c.vendor : null;
		const level = w ? data.signalLevel(c.signal) : null;
		const facts = [
			[ _('Download'), rate(c.down, 'u-down', '↓') ],
			[ _('Upload'), rate(c.up, 'u-up', '↑') ],
			[ _('Signal'), w ? (level ? E('span', { 'class': `u-${level.tone}`, 'title': level.word }, [ `${c.signal} dBm` ]) : _('Not available')) : wired(c) ? _('Wired') : '—' ],
			[ _('Link rate'), w ? (c.rxrate > 0 ? `${data.fmtBitRate(c.rxrate)} / ${data.fmtBitRate(c.txrate)}` : null) : c.tech ]
		].filter(([ , v ]) => v != null && v !== '');

		const protectedWhy = c.gateway ? _('This is the upstream gateway.') : c.mac == '00:00:00:00:00:00' ? _('Not a real device.') : null;
		const canKick = c.wireless && !c.ap && !protectedWhy;
		const controls = settingsWritable && !protectedWhy ? E('div', { 'class': 'u-acts-row u-mt8' }, [
			E('button', { 'type': 'button', 'class': 'btn', 'disabled': canKick ? null : '',
				'title': c.ap ? _('Manage this client on its access point.') : !c.wireless ? _('Only WiFi clients can be disconnected.') : null,
				'click': () => this.kickModal(c, () => this.refreshClient(c.mac)) }, [ _('Disconnect') ]),
			E('button', { 'type': 'button', 'class': 'btn cbi-button-negative', 'click': () => this.blockModal(c, () => {
				return uci.load('firewall').then(() => uci.save()).then(() => ui.changes?.init?.()).then(() => {
					this.actMsg = [ _('Block rule staged. Review and apply it under Unsaved Changes.'), 'u-ok' ];
					this.open(c.mac, true);
				}, (e) => { this.actMsg = [ e.message || String(e), 'u-bad' ]; this.open(c.mac, true); });
			}) }, [ _('Block') ])
		]) : '';

		return cui.section(null, [
			E('div', { 'class': 'u-chead' }, [
				E('span', { 'class': `u-tile${c.online ? '' : ' off'}` }, [ canEdit ? E('button', {
					'type': 'button', 'class': 'u-icon-edit', 'aria-label': _('Change Icon'),
					'data-tip': _('Change Icon'), 'click': (ev) => this.iconPicker(c, ev.currentTarget)
				}, [ picture, E('span', { 'class': 'u-icon-edit-badge' }, [ data.icon('pencil') ]) ]) : picture ]),
				E('div', { 'class': 'u-chead-t' }, [
					E('strong', {}, [ c.display ]),
					E('span', { 'class': 'u-muted' }, [ [ maker, model ].filter(Boolean).join(' ') || _('Unknown device') ]),
					c.online ? '' : E('span', {}, [ _('Offline') ])
				])
			]),
			facts.length ? E('dl', { 'class': 'u-cfacts' }, facts.map(([ k, v ]) => E('div', {}, [ E('dt', {}, [ k ]), E('dd', {}, [ v ]) ]))) : '',
			controls
		]);
	},

	/* device -> radio or port -> access point -> router -> Internet */
	path(c) {
		if (c.gateway)
			return '';

		const w = c.wireless, r = w?.iface?.radio || {};
		const width = /(\d+)$/.exec(r.htmode || '')?.[1];
		const href = c.ap ? (apModule ? 'admin/settings/accesspoints' : null) : w ? (wifiRoute ? 'admin/wifi' : null) : (wired(c) && portsRoute ? 'admin/ports' : null);
		const link = w
			? [ r.band ? _('%s radio').format(r.band) : _('WiFi'), r.channel ? [ _('Ch. %s').format(r.channel), width ? `${width} MHz` : '' ].filter(Boolean).join(', ') : '' ].filter(Boolean).join(' · ')
			: wired(c) ? [ c.via, c.tech ].filter(Boolean).join(' · ') : c.via || '—';
		const router = this.snap.board?.hostname || _('Router');
		const steps = [
			[ cui.client(c, 20), c.display, [ c.ipaddrs?.[0], c.mac ].filter(Boolean).join(' · ') ],
			[ !c.online ? data.icon('x') : w || wired(c) ? data.icon(w ? 'wifi' : 'ethernet-port') : E('span'), href ? E('a', { 'href': L.url(href) }, [ link ]) : link, w?.iface?.ssid || c.sharedWith ],
			c.ap ? [ data.icon('radio-tower'), c.ap ] : null,
			[ data.icon('router'), router ],
			[ data.icon('globe'), _('Internet') ]
		].filter(Boolean);

		return E('ol', { 'class': c.online ? 'u-cpath' : 'u-cpath is-offline', 'aria-label': c.online ? _('Connected through') : _('Last connected through') }, steps.map(([ icon, main, sub ]) =>
			E('li', {}, [ icon, E('div', {}, [ E('span', {}, [ main ]), sub ? E('span', { 'class': 'u-cl-sub' }, [ sub ]) : '' ]) ])));
	},

	/*
	 * Overview (CL04): the connection path with the key/value rows and
	 * Open Observability (the Insights tab). Diagnostic rows follow in
	 * their own card.
	 */
	overview(c) {
		const w = c.wireless;
		const addrs = (list) => list && list.length ? E('span', { 'class': 'u-addrs' }, list.map((a) => E('span', {}, [ a ]))) : null;
		const usage = c.rx_bytes != null ? data.fmtBytes(c.rx_bytes + c.tx_bytes) : null;

		return [
			cui.section(null, [
				this.path(c),
				...cui.kv([
					[ _('IPv4 Address'), c.gateway || c.ipaddrs?.length > 1 ? addrs(c.ipaddrs) : null ],
					[ _('Network'), c.network ],
					[ _('Connected for'), c.uptime ? data.fmtDuration(c.uptime) : null ],
					[ _('Period Activity'), usage ]
				]),
				cui.cardAction('eye', _('Open Observability'), () => { this.panel.active = 'insights'; this.panel.draw(); })
			]),
			cui.section(_('Details'), cui.kv([
				[ _('Status'), E('span', {}, [ cui.dot(c.online ? 'ok' : ''), ' ', c.online ? _('Online') : _('Offline') ]) ],
				[ _('IPv6 Address'), addrs(c.ip6addrs) ],
				[ _('Hostname'), c.hostname || c.ident?.fqdn ],
				[ _('Model'), c.model || c.dev?.name ],
				[ _('Operating System'), c.os ],
				[ _('Experience'), c.experience ? E('span', { 'class': expTone(c.experience), 'data-tip': EXP_TIP }, [ c.experience ]) : null ],
				[ _('Signal'), w?.sta.signal != null ? `${w.sta.signal} dBm${w.sta.noise ? ` (${_('noise')} ${w.sta.noise} dBm)` : ''}` : null ],
				[ _('Channel'), w ? [ w.iface.radio.band, w.iface.radio.channel ].filter(Boolean).join(' · ') : null ],
				[ _('Rate ↓/↑'), w && !c.ap ? `${data.fmtBitRate(c.rxrate)} / ${data.fmtBitRate(c.txrate)}` : null ],
				[ _('DHCP Lease'), c.lease ? (c.lease.expires > 0 ? `${_('expires in')} ${data.fmtDuration(c.lease.expires)}` : _('static / unlimited')) : null ]
			]), { id: 'client.details', open: false })
		];
	},

	iconPicker(c, trigger) {
		const current = c.ident?.override;
		let selection = current, remote = false, saving = false, timer, request = 0;
		const search = E('input', { type: 'search', class: 'cbi-input-text', maxlength: 96,
			'placeholder': _('Search by name or vendor'), 'aria-label': _('Search by name or vendor') });
		const category = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Category') }, [
			E('option', { value: '' }, [ _('All Categories') ]),
			...ICON_CATEGORIES.map(([ id, title ]) => E('option', { value: id }, [ title ]))
		]);
		const grid = E('div', { 'class': 'u-icon-grid', 'role': 'group', 'aria-label': _('Icons') });
		const status = E('div', { 'class': 'u-acts-msg', 'role': 'status' }, [ _('Loading icons…') ]);
		const same = (a, b) => a?.dev_id == b?.dev_id && (a?.dev_id || a?.glyph == b?.glyph);
		const active = () => grid.isConnected && document.body.classList.contains('modal-overlay-active');
		const close = () => {
			clearTimeout(timer);
			request++;
			ui.hideModal();
			(trigger.isConnected ? trigger : this.panel.node.querySelector('.u-icon-edit'))?.focus();
		};

		const write = async (value) => {
			saving = true;
			form.inert = true;
			cancel.disabled = reset.disabled = save.disabled = true;

			try {
				const r = await data.setIconOverride(c.mac, value);

				if (!r?.ok)
					throw new Error(_('Could not save the icon.'));
			}
			catch (e) {
				saving = false;
				form.inert = false;
				cancel.disabled = false;
				reset.disabled = !current;
				save.disabled = same(selection, current);
				dom.content(status, e.message || _('Could not save the icon.'));
				return;
			}

			close();
			const snap = await snapshot();
			this.snap = snap;
			this.draw();
			this.open(c.mac, true);
			this.panel.node?.querySelector('.u-icon-edit')?.focus();
		};

		const cancel = E('button', { type: 'button', class: 'btn', click: close }, [ _('Cancel') ]);
		const reset = E('button', { type: 'button', class: 'btn', disabled: current ? null : '', click: () => write(null) },
			[ _('Reset to automatic') ]);
		const save = E('button', { type: 'button', class: 'btn cbi-button-positive', disabled: '', click: () => write(selection) }, [ _('Save') ]);
		const form = E('div', {}, [ E('div', { 'class': 'u-icon-filters' }, [ search, category ]), grid ]);

		const render = (r) => {
			dom.content(status, r.more ? _('Refine your search to see more devices.') :
				r.devices.length ? '' : _('No matching devices.'));
			dom.content(grid, r.devices.map((d) => {
				const kind = data.classGlyph(d.icon || d.glyph);
				const b = E('button', {
					'type': 'button', 'aria-pressed': String(!!same(d, selection)),
					'click': () => {
						selection = d;
						grid.querySelectorAll('button').forEach((other) => other.setAttribute('aria-pressed', String(b === other)));
						save.disabled = saving || !!same(selection, current);
					}
				}, [
					cui.client({ kind, dev: d.dev_id ? { id: d.dev_id } : null }, 48),
					E('span', {}, [ d.name ]),
					d.vendor ? E('small', {}, [ d.vendor ]) : ''
				]);
				return b;
			}));
		};

		const glyphs = () => {
			const kinds = category.value ? ICON_CATEGORIES.find(([ id ]) => id == category.value)[2] : data.classes;
			const q = search.value.trim().toLowerCase();

			return { devices: kinds.filter((glyph) => CLASS_NAME[glyph].toLowerCase().includes(q))
				.map((glyph) => ({ glyph, name: CLASS_NAME[glyph] })) };
		};

		const query = async () => {
			const version = ++request;
			const r = remote ? await L.resolveDefault(data.searchDevices(search.value, category.value, 24), null) : null;

			if (version !== request || !active() || saving)
				return;

			remote = !!r?.available;
			render(remote ? r : glyphs());
		};

		search.addEventListener('input', () => {
			clearTimeout(timer);
			request++;
			timer = setTimeout(query, 200);
		});
		category.addEventListener('change', () => { clearTimeout(timer); query(); });
		ui.showModal(_('Change Icon'), [ form, status, E('div', { 'class': 'right u-icon-actions' }, [ cancel, reset, save ]) ],
			'u-icon-picker');
		form.inert = true;

		L.resolveDefault(data.searchDevices('', '', 24), null).then(async (r) => {
			remote = !!r?.available && await canLoadDeviceImages(r.devices);

			if (active()) {
				form.inert = false;
				render(remote ? r : glyphs());
				search.focus();
			}
		});
	},

	/* recorded roaming changes (easywrt.timeline.changes), newest first */
	roamState(reply, mac) {
		const key = String(mac || '').toLowerCase();
		const moves = (Array.isArray(reply?.items) ? reply.items : [])
			.filter((x) => x && x.kind === 'roamed' && String(x.mac || '').toLowerCase() === key)
			.map((x) => ({
				time: Number(x.time), from: roamName(x.from), to: roamName(x.to),
				band: roamBand(x.band),
				signal: x.signal == null || x.signal === '' || !Number.isFinite(Number(x.signal)) ? null : Number(x.signal)
			}))
			.filter((x) => Number.isFinite(x.time) && x.time > 0 && x.from && x.to)
			.sort((a, b) => b.time - a.time)
			.slice(0, 5);
		return {
			moves,
			first: Number(reply?.first), last: Number(reply?.last),
			recording: reply?.recording !== false,
			version: typeof reply?.version === 'string' ? reply.version : ''
		};
	},

	roaming(c) {
		const box = E('div');
		const macKey = String(c.mac || '').toLowerCase();
		this.roamCache ??= new Map();
		this.roamPending ??= new Map();
		const cached = this.roamCache.get(macKey);
		const draw = (state, failed) => {
			if (!state) {
				dom.content(box, [ cui.note(failed ? _('Could not load roaming history.') : _('Loading…')) ]);
				return;
			}
			const first = Number(state.first), last = Number(state.last);
			const period = Number.isFinite(first) && first > 0 && Number.isFinite(last) && last > 0
				? _('Recorded history: %s to %s').format(roamTime(first), roamTime(last)) : '';
			const list = state.moves.length
				? E('ul', { 'class': 'u-plog' }, state.moves.map((m) => E('li', {}, [
					E('span', {}, [ roamTime(m.time), ' · ', m.from, ' → ', m.to ]),
					m.band || m.signal != null
						? E('div', { 'class': 'u-muted' }, [ [ m.band, m.signal != null ? `${m.signal} dBm` : '' ].filter(Boolean).join(' · ') ])
						: ''
				])))
				: cui.note(state.recording ? _('No roaming recorded for this device.')
					: _('History recording is off. Turn on Keep timeline events to record roaming.'));
			dom.content(box, [ list, period ? E('p', { 'class': 'u-muted u-mt8' }, [ period ]) : '' ]);
		};
		draw(cached, false);
		const fresh = cached && Date.now() - cached.at < 30000;
		if (!fresh) {
			let pending = this.roamPending.get(macKey);
			if (!pending) {
				pending = Promise.resolve().then(() => roamHistory(c.mac, cached?.version || '')).then((reply) => {
					if (reply?.same === true && cached) {
						cached.at = Date.now();
						return cached;
					}
					const state = { ...this.roamState(reply, c.mac), at: Date.now() };
					this.roamCache.set(macKey, state);
					return state;
				}).finally(() => {
					if (this.roamPending.get(macKey) === pending) this.roamPending.delete(macKey);
				});
				this.roamPending.set(macKey, pending);
			}
			pending.then((state) => draw(state, false), () => { if (!cached) draw(null, true); });
		}
		return cui.section(_('Roaming History'), [ box ], { id: 'client.roaming' });
	},

	/* per-client traffic history (cortex.clientid, 1 h / 24 h in RAM), kept per client */
	history(c) {
		this.charts ??= {};

		let node = this.charts[c.mac];

		if (node) {
			node.resume();
			return node;
		}

		node = this.charts[c.mac] = chart.card({
			title: _('Traffic Activity'), key: 'client', poll: 60, height: 160, ranges: [ '1h', '1d' ],
			series: [ { label: _('Download'), cls: 'down', arrow: '↓' }, { label: _('Upload'), cls: 'up', arrow: '↑' } ],
			fmt: (v) => data.fmtRate(v),
			empty: [ _('Needs More Data'), _('Sampled every 30 seconds from the bandwidth monitor, which only counts traffic routed through this router.') ],
			load: (range) => L.resolveDefault(clientHistory(c.mac, range), null).then((h) => {
				if (!h || h.start == null || !Array.isArray(h.rx))
					return null;

				const n = h.rx.length;
				const span = (i) => (i == n - 1 && h.span > 0 && h.span < h.step) ? h.span : h.step;
				const rate = (a) => a.map((v, i) => v == null ? null : v * 8 / span(i));

				return {
					times: h.rx.map((v, i) => (h.start + i * h.step + span(i)) * 1000),
					values: [ rate(h.rx), rate(h.tx) ]
				};
			})
		});

		return node;
	},

	/*
	 * Insights (CL05), in the 10.6 order: the connection experience with
	 * live rates, Traffic Activity (history with its ranges) and
	 * Connection Logs (system log lines that name this client).
	 */
	insights(c) {
		const w = c.wireless;
		const logs = E('div', {}, [ E('span', { 'class': 'u-muted' }, [ _('Loading…') ]) ]);

		(typeof cui.logRead == 'function' ? cui.logRead() : Promise.resolve(null)).then((text) => text ?? '').then((text) => {
			const mac = c.mac.toLowerCase();
			const lines = String(text || '').split('\n').filter((l) => l.toLowerCase().indexOf(mac) >= 0).slice(-20).reverse();

			dom.content(logs, lines.length ? E('ul', { 'class': 'u-plog' }, lines.map((l) => E('li', {}, [ l.replace(/^\w{3} \w{3} +\d+ /, '') ])))
				: cui.note(_('No logs for this client in the current system log.')));
		});

		return [
			cui.section(w ? _('WiFi Experience') : wired(c) ? _('Wired Experience') : _('Experience'), [
				...cui.kv([
					[ _('Experience'), c.experience ? E('span', { 'class': expTone(c.experience), 'data-tip': EXP_TIP }, [ c.experience ]) : '-' ],
					[ _('Connected for'), c.uptime ? data.fmtDuration(c.uptime) : null ]
				])
			]),
			this.clientidAvailable ? cui.section(null, [ this.history(c) ]) : '',
			this.roaming(c),
			c.rx_bytes == null ? '' : cui.section(_('Period Totals'), [
				E('div', { 'class': 'u-pair' }, [
					E('div', {}, [ E('span', { 'class': 'u-muted' }, [ _('Download') ]), E('strong', { 'class': 'u-down' }, [ data.fmtBytes(c.rx_bytes) ]) ]),
					E('div', {}, [ E('span', { 'class': 'u-muted' }, [ _('Upload') ]), E('strong', { 'class': 'u-up' }, [ data.fmtBytes(c.tx_bytes) ]) ])
				]),
				...cui.kv([
					[ _('Tracked connection entries'), c.conns != null ? Number(c.conns).toLocaleString() : null ],
					[ _('Period'), _('Since the counters last reset') ]
				])
			]),
			cui.section(_('Connection Logs'), [ logs ], { id: 'client.logs', open: false })
		];
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null,

	/*
	 * Settings (CL05), the 10.6 hierarchy: Name (Alias) / Note,
	 * IP Settings, Quick Actions, then Block and Remove. Fixed IP, its DNS
	 * record and Block are staged as ordinary UCI changes (dhcp host /
	 * firewall rule) and take effect through LuCI's Unsaved Changes ->
	 * Save & Apply, with its rollback; Disconnect is immediate.
	 */
	settings(c) {
		if (!settingsWritable)
			return [ cui.section(null, [ E('p', { 'class': 'u-muted', 'data-readonly-note': '1' }, [ _('Read-only session. Changing client settings requires write access.') ]) ]) ];

		const box = E('div', {}, [ cui.section(null, [ E('span', { 'class': 'u-muted' }, [ _('Loading…') ]) ]) ]);
		const loadCfg = (name) => Promise.resolve().then(() => uci.load(name)).then(() => name, () => null);

		Promise.all([ loadCfg('dhcp'), loadCfg('firewall'), loadCfg('network') ]).then((loaded) => {
			/* all three or none: without them a VPN client's rule or reservation looks like any other */
			if (!loaded.every(Boolean))
				return dom.content(box, cui.section(null, [ E('p', { 'class': 'u-muted' }, [ _('Client network settings are not available for this session.') ]) ]));
			return dom.content(box, this.actions(c));
		}, () => dom.content(box, cui.section(null, [ E('p', { 'class': 'u-muted' }, [ _('Client network settings are not available for this session.') ]) ])));

		const identity = this.identity(c);
		return [ identity.length ? cui.section(null, identity) : '', box ];
	},

	identity(c) {
		if (!this.clientidAvailable)
			return [];
		if (!this.snap.identify)
			return [ E('label', { 'class': 'u-flabel' }, [ _('Name (Alias)') ]),
				E('p', { 'class': 'u-muted' }, [ _('Client identification is unavailable. Check the cortex-clientid service and LuCI permissions.') ]) ];

		const alias = c.ident?.name_source == 'alias';
		const msg = this.idMsg || [ '', '' ];
		const status = E('div', { 'class': `u-acts-msg ${msg[1]}` }, [ msg[0] ]);
		const legacy = c.ident?.alias;
		const nameIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'maxlength': 64, 'value': alias ? c.name : '',
			'placeholder': c.display, 'aria-label': _('Name (Alias)') });
		const noteIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'maxlength': 256, 'value': c.ident?.note || '', 'aria-label': _('Note') });
		/* typed in when detection finds none; the detected value is the
		   placeholder, and what is typed wins over it */
		const detVendor = legacy?.vendor ? '' : (c.vendor || ''), detModel = legacy?.model ? '' : (c.model || c.dev?.name || '');
		const vendorIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'maxlength': 64, 'value': legacy?.vendor || '',
			'placeholder': detVendor || _('Not detected'), 'aria-label': _('Vendor') });
		const modelIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'maxlength': 64, 'value': legacy?.model || '',
			'placeholder': detModel || _('Not detected'), 'aria-label': _('Model') });
		this.idMsg = null;

		const done = (text) => () => {
			this.idMsg = [ text, 'u-ok' ];

			return snapshot().then((s) => { this.snap = s; this.draw(); this.open(c.mac, true); });
		};
		const fail = (e) => { dom.content(status, e.message || String(e)); status.className = 'u-acts-msg u-bad'; };

		return [
			E('label', { 'class': 'u-flabel' }, [ _('Name (Alias)') ]),
			nameIn,
			E('label', { 'class': 'u-flabel' }, [ _('Vendor') ]),
			vendorIn,
			E('label', { 'class': 'u-flabel' }, [ _('Model') ]),
			modelIn,
			E('label', { 'class': 'u-flabel' }, [ _('Note') ]),
			noteIn,
			E('div', { 'class': 'u-acts-row u-mt8' }, [
				E('button', { 'class': 'btn cbi-button-positive', 'click': () =>
					data.setAlias(c.mac, nameIn.value, legacy, noteIn.value.trim(), vendorIn.value.trim(), modelIn.value.trim()).then(done(_('Saved.')), fail) }, [ _('Save') ]),
				alias ? E('button', { 'class': 'btn', 'click': () =>
					data.setAlias(c.mac, '', legacy, noteIn.value.trim()).then(done(_('Detected name restored.')), fail) }, [ _('Use detected') ]) : ''
			]),
			status
		];
	},

	refreshClient(mac) {
		return snapshot().then((s) => { this.snap = s; this.draw(); this.open(mac, true); });
	},

	/* Confirm before disconnecting a WiFi client: it may reconnect straight away. */
	kickModal(c, done) {
		const fail = (text) => done && done(text);
		return ui.showModal(_('Disconnect %s?').format(c.display), [
			E('p', {}, [ c.ap
				? _('The device is disconnected from %s on %s now. It may reconnect straight away.').format(c.wireless.iface.ssid || '-', c.ap)
				: _('The device is disconnected from %s now. It may reconnect straight away.').format(c.wireless.iface.ssid || c.wireless.iface.ifname) ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'class': 'btn cbi-button-negative important', 'click': () => {
					ui.hideModal();

					if (c.ap) {
						return apModule.kickClient(c.apMac, c.mac).then((r) => {
							if (r?.error === 'helper_upgrade') return fail(_('Update device management on this AP in Settings › Access Points to disconnect clients.'));
							if (r?.error === 'not_found') return fail(_('Client is no longer connected to this access point.'));
							if (r?.error) return fail(_('Could not disconnect this client from the access point.'));
							done && done();
						}, (e) => fail(e.message || String(e)));
					}

					return data.kick(c.wireless.iface.ifname, c.mac).then(() => done && done(), (e) => fail(e.message));
				} }, [ _('Disconnect') ])
			])
		]);
	},

	/* Confirm before staging a firewall rule that blocks the device. */
	blockModal(c, done) {
		return ui.showModal(_('Block %s?').format(c.display), [
			E('p', {}, [ _('Adds a firewall rule that rejects traffic this device sends through the router (MAC %s).').format(c.mac) ]),
			E('p', { 'class': 'u-muted' }, [ _('If this is the device you are using, you will lose access once the change is applied.') ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'class': 'btn cbi-button-negative important', 'click': () => {
					const first = uci.sections('firewall', 'rule')[0];
					const sid = uci.add('firewall', 'rule');

					uci.set('firewall', sid, 'name', `Block ${String(c.display).slice(0, 40)}`);
					uci.set('firewall', sid, 'src', '*');
					uci.set('firewall', sid, 'src_mac', c.mac);
					uci.set('firewall', sid, 'dest', '*');
					/* fw4 takes only TCP and UDP when proto is unset */
					uci.set('firewall', sid, 'proto', 'all');
					uci.set('firewall', sid, 'target', 'REJECT');
					/* the first matching rule wins, so go before any that accept */
					if (first)
						uci.move('firewall', sid, first['.name'], false);
					ui.hideModal();

					return done && done();
				} }, [ _('Block') ])
			])
		]);
	},

	actions(c) {
		const macUpper = String(c.mac || '').toUpperCase();
		const hasMac = (sec, key) => !!macUpper && L.toArray(sec[key]).join(' ').toUpperCase().split(/\s+/).indexOf(macUpper) >= 0;
		const safeSections = (conf, type) => { try { return uci.sections(conf, type) || []; } catch (e) { return []; } };
		const hosts = safeSections('dhcp', 'host').filter((h) => hasMac(h, 'mac'));
		const host = hosts[0];
		const hostIps = hosts.map((h) => h.ip).filter(Boolean);
		/* a VPN client's own rules are not a block: removing one would open its kill switch */
		const rule = safeSections('firewall', 'rule').filter((r) => !r.cortex_vpn && hasMac(r, 'src_mac') && /^(REJECT|DROP)$/.test(r.target) && r.enabled != '0')[0];
		const synthetic = c.mac == '00:00:00:00:00:00';
		/* a VPN client's rules use this device's reserved address */
		const vpnClient = uci.sections('network', 'interface').find((s) => s.cortex_vpn === s['.name'] &&
			L.toArray(s.cortex_devices).some((m) => String(m).toUpperCase() == macUpper ||
				L.toArray(host?.mac).join(' ').toUpperCase().split(/\s+/).indexOf(String(m).toUpperCase()) >= 0));
		const vpnWhy = vpnClient ? _('This device uses the VPN client "%s". Remove it there first, under Settings › VPN.').format(vpnClient.cortex_name || vpnClient['.name']) : null;
		const ipIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': host?.ip || c.ip || '', 'placeholder': '192.168.1.100', 'aria-label': _('Fixed IP Address') });
		const dnsIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': host?.name || '', 'placeholder': String(c.hostname || c.name || '').replace(/[^A-Za-z0-9-]/g, '-'), 'aria-label': _('Local DNS Record') });
		const msg = this.actMsg || [ '', '' ];
		const status = E('div', { 'class': `u-acts-msg ${msg[1]}`, 'role': 'status' }, [ msg[0] ]);
		const protectedWhy = c.gateway ? _('This is the upstream gateway.') : synthetic ? _('Not a real device.') : null;

		this.actMsg = null;

		/* Redraw the tab so it reflects the staged state, keeping the message. */
		const stage = (what) => uci.save().then(() => ui.changes.init()).then(() => {
			this.actMsg = [ `${what} ${_('Review and apply it under Unsaved Changes.')}`, 'u-ok' ];
			this.panel.draw();
		}, (e) => { dom.content(status, e.message); status.className = 'u-acts-msg u-bad'; });

		const bad = (text) => { dom.content(status, text); status.className = 'u-acts-msg u-bad'; };

		const saveIp = () => {
			const ip = ipIn.value.trim();
			const dns = dnsOn.checked ? dnsIn.value.trim() : '';

			if (!data.IP4.test(ip))
				return bad(_('Enter a valid IPv4 address.'));

			if (dns && !data.HOSTNAME.test(dns))
				return bad(_('Letters, digits and hyphens; up to 63 characters.'));

			const taken = uci.sections('dhcp', 'host').filter((h) => h.ip == ip && h !== host)[0];

			if (taken)
				return bad(_('%s is already reserved for another device.').format(ip));

			if (host && host.ip != ip && vpnClient)
				return bad(vpnWhy);

			const sid = host ? host['.name'] : uci.add('dhcp', 'host');

			if (!host)
				uci.set('dhcp', sid, 'mac', c.mac);

			uci.set('dhcp', sid, 'name', dns || null);
			uci.set('dhcp', sid, 'ip', ip);

			return stage(_('Fixed IP %s staged.').format(ip));
		};

		/* CL05: Local DNS Record is listed from the start, disabled until
		   Fixed IP is on; its name field opens when it is ticked. */
		const dnsOn = E('input', { 'type': 'checkbox', 'checked': host?.name ? '' : null, 'disabled': host ? null : '', 'change': (ev) => {
			dnsIn.hidden = !ev.target.checked;
			if (ev.target.checked)
				dnsIn.focus();
		} });
		const fixed = E('input', { 'type': 'checkbox', 'checked': host ? '' : null, 'disabled': protectedWhy ? '' : null, 'change': (ev) => {
			if (!ev.target.checked && host && vpnClient) {
				ev.target.checked = true;
				return bad(vpnWhy);
			}
			editor.hidden = save.hidden = !ev.target.checked;
			dnsOn.disabled = !ev.target.checked;
			dnsIn.hidden = !(ev.target.checked && dnsOn.checked);
			if (!ev.target.checked && host) {
				uci.remove('dhcp', host['.name']);
				stage(_('Reservation removal staged.'));
			}
		} });
		const editor = E('div', { 'hidden': host ? null : '' }, [ ipIn ]);
		const save = E('div', { 'class': 'u-acts-row u-mt8', 'hidden': host ? null : '' }, [
			E('button', { 'class': 'btn', 'click': saveIp }, [ host ? _('Update') : _('Reserve') ]) ]);

		dnsIn.hidden = !host?.name;

		const block = () => this.blockModal(c, () => stage(_('Block rule staged.')));

		const remoteKick = !!c.ap && !!apModule && typeof apModule.kickClient == 'function' && apWritable && !!c.apMac && c.apManage && (c.apCtl || 1) >= 2;
		const kickDisabled = !c.wireless || !!protectedWhy || (!!c.ap && !remoteKick);
		const kickWhy = !c.wireless ? _('Only WiFi clients can be disconnected.')
			: protectedWhy ? protectedWhy
			: !c.ap ? null
			: (!apModule || !apWritable || !c.apMac) ? _('Manage this client on its access point.')
			: !c.apManage ? _('Allow device management for this AP in Settings › Access Points.')
			: (c.apCtl || 1) < 2 ? _('Update device management on this AP in Settings › Access Points to disconnect clients.')
			: null;

		const kick = () => this.kickModal(c, (e) => {
			if (e) return bad(e);
			dom.content(status, _('Disconnected.'));
			status.className = 'u-acts-msg u-ok';
		});

		/* Remove: forget what the router stores about this client (its
		   reservation and alias); the neighbour entry itself is live data. */
		const forget = () => {
			const tasks = [];

			if (host && vpnClient)
				return bad(vpnWhy);
			if (host) uci.remove('dhcp', host['.name']);
			if (this.snap.identify && c.ident?.name_source == 'alias') tasks.push(data.setAlias(c.mac, '', null, ''));

			return Promise.all(tasks).then(() => host ? stage(_('Reservation removal staged.')) : this.panel.draw(), (e) => bad(e.message));
		};

		const offline = c.online !== true;
		const wolEligible = this.wolAvailable === true && clientWritable && offline && !c.gateway && validUnicastMac(c.mac);
		const targetIface = wolEligible ? wolIface(c, this.snap, hostIps) : null;
		const canWake = wolEligible && targetIface !== null;
		let waking = false;
		let wakeTile = null;
		const wake = (ev) => {
			if (waking || !canWake)
				return;
			const trigger = ev?.currentTarget || wakeTile;
			const restoreFocus = () => {
				if (trigger && typeof trigger.focus === 'function' && trigger.isConnected !== false)
					trigger.focus();
			};
			const close = () => {
				if (waking)
					return;
				ui.hideModal();
				restoreFocus();
			};
			const cancelBtn = E('button', { 'type': 'button', 'class': 'btn', 'click': close }, [ _('Cancel') ]);
			const confirmBtn = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => {
				if (waking || !canWake)
					return;
				waking = true;
				confirmBtn.disabled = true;
				cancelBtn.disabled = true;
				if (wakeTile)
					wakeTile.disabled = true;

				return wolWake(c.mac, targetIface).then((r) => {
					if (!r || r.ok !== true)
						return bad(r?.error || _('Could not send Wake-on-LAN packet.'));
					dom.content(status, _('Magic packet sent to %s.').format(c.mac));
					status.className = 'u-acts-msg u-ok';
				}, (e) => bad(e?.message || String(e))).finally(() => {
					waking = false;
					confirmBtn.disabled = false;
					cancelBtn.disabled = false;
					if (wakeTile)
						wakeTile.disabled = false;
					ui.hideModal();
					restoreFocus();
				});
			} }, [ _('Send packet') ]);

			ui.showModal(_('Wake %s?').format(c.display || c.mac), [
				E('p', {}, [ targetIface
					? _('Send a Wake-on-LAN magic packet to %s on %s.').format(c.mac, targetIface)
					: _('Send a Wake-on-LAN magic packet to %s.').format(c.mac) ]),
				E('p', { 'class': 'u-muted' }, [ _('The device must have Wake-on-LAN turned on. WiFi devices usually cannot be woken. A sent packet does not confirm that the device is awake.') ]),
				E('div', { 'class': 'right' }, [ cancelBtn, ' ', confirmBtn ])
			]);
		};

		if (canWake)
			wakeTile = cui.quick('power', _('Wake device'), wake);

		const wolMissing = clientWritable && this.wolKnown === true && this.wolAvailable !== true && offline &&
			!c.gateway && validUnicastMac(c.mac) && wolIface(c, this.snap, hostIps) !== null;
		let installing = false;
		const installBtn = E('button', { 'type': 'button', 'class': 'btn', 'click': () => {
			if (installing) return;
			installing = true;
			installBtn.disabled = true;
			return Promise.resolve().then(() => featureinstall.reviewInstall('wol', _('Wake-on-LAN'))).then(async (result) => {
				if (!result?.ok) return;
				const st = await wolStatusAfterInstall();
				this.wolAvailable = st.available === true;
				this.wolKnown = st.known === true;
				this.wolNotice = st.known ? null : { mac: c.mac, text: _('Wake-on-LAN was installed, but the router is not ready yet. Reload the page in a moment.') };
				this.draw();
				if (this.panel?.isOpen && this.table?.selected && String(this.table.selected).toUpperCase() === String(c.mac).toUpperCase())
					this.open(c.mac, true);
			}, () => {}).finally(() => {
				installing = false;
				installBtn.disabled = false;
			});
		} }, [ _('Install Wake-on-LAN support') ]);
		const wolNote = wolMissing ? E('div', { 'class': 'u-acts-row u-mt8' }, [
			E('p', { 'class': 'u-muted' }, [ _('Wake-on-LAN needs the etherwake package on the router.') ]),
			installBtn
		]) : '';
		const wolNotice = this.wolNotice && this.wolNotice.mac === c.mac
			? E('p', { 'class': 'u-muted', 'role': 'status' }, [ this.wolNotice.text ]) : '';

		const quickActions = [
			cui.quick('unplug', _('Disconnect'), kick, kickDisabled, kickWhy),
			wakeTile
		].filter(Boolean);

		return [
			cui.section(_('IP Settings'), [
				E('label', { 'class': 'u-check' }, [ fixed, E('span', {}, [ _('Fixed IP Address') ]) ]),
				editor,
				E('label', { 'class': 'u-check' }, [ dnsOn, E('span', {}, [ _('Local DNS Record') ]) ]),
				dnsIn,
				save,
				host ? E('p', { 'class': 'u-muted' }, [ _('Reserved: %s').format(host.ip || '-') ]) : ''
			], { id: 'client.ip' }),
			cui.section(_('Quick Actions'), [ E('div', { 'class': 'u-qacts' }, quickActions), wolNote, wolNotice ], { id: 'client.quick' }),
			parentalRoute && !synthetic ? E('a', { 'class': 'u-link', href: L.url('admin/settings/parental') + '#device=' + encodeURIComponent(c.mac) }, [ _('Add to parental controls') ]) : '',
			rule ? cui.section(null, [ E('div', { 'class': 'u-acts-row' }, [ E('span', { 'class': 'u-bad' }, [ _('Blocked') ]),
				E('button', { 'class': 'btn', 'click': () => { uci.remove('firewall', rule['.name']); return stage(_('Unblock staged.')); } }, [ _('Unblock') ]) ]) ]) : '',
			cui.danger([
				rule ? null : [ _('Block'), block, !!protectedWhy, protectedWhy ],
				[ _('Remove'), forget, !(host || c.ident?.name_source == 'alias'), _('Nothing stored for this client.') ]
			]),
			status
		];
	}
});
