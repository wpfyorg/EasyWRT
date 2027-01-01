'use strict';
'require baseclass';
'require cortex.models as models';
'require rpc';
'require poll';
'require uci';
// Modified by EasyWRT on 2026-12-28; based on luci-cortex by dtechterminal.

/*
 * Shared data layer for the Cortex views. Everything comes from rpc calls
 * LuCI already exposes: system, network.interface, network.device,
 * luci-rpc (radios, devices, host hints, DHCP leases), luci
 * (built-in ports), iwinfo (radio state and association lists of active
 * interfaces) and rpcd's file object (bridge forwarding table, to tell
 * which port a wired client sits behind).
 *
 * Everything a page needs first goes out in one batched ubus request, so
 * a page costs one round trip for its data (two with Wi-Fi clients).
 * Licensed to the public under the Apache License 2.0.
 */

/* One request at a time per key: a caller that asks while the same
 * request is on its way gets its answer. A page's load asks for the
 * interfaces, ports and radios from several modules at once (set.js,
 * wanform.js and data.load()), which used to be one request each. */
const inflight = {};
const shared = (key, fn) => inflight[key] ??= Promise.resolve().then(fn).finally(() => { delete inflight[key]; });

/* The last full clientid list and the token it was fetched at. Polls ask
   only for rates + token and reuse the list until the token changes. */
let identCache = null, identEpoch = 0, identChecked = false;
const identFetchEpoch = new WeakMap();
const identCurrent = (r) => r != null && identFetchEpoch.get(r) === identEpoch;

function invalidateIdent() {
	identEpoch++;
	identCache = null;
	identChecked = false;
}

function fetchIdent() {
	const epoch = identEpoch;
	identChecked = true;

	return quiet(shared('ident:' + epoch, callIdent), null).then((r) => {
		if (r && typeof r === 'object')
			identFetchEpoch.set(r, epoch);
		if (r && r.clients && epoch == identEpoch)
			identCache = { token: r.token, data: r };

		return r;
	});
}

function loadIdent(polling) {
	if (!polling || !identCache)
		return fetchIdent();

	const cache = identCache;

	return quiet(shared('ident.lite:' + identEpoch, () => callIdentLite(1)), null).then((lite) => {
		if (!lite || lite.token == null || lite.token !== cache.token || identCache !== cache)
			return fetchIdent();

		const data = { ...cache.data, rates: lite.rates, now: lite.now };
		const epoch = identFetchEpoch.get(cache.data);
		if (epoch != null) identFetchEpoch.set(data, epoch);
		return data;
	});
}

/* one light rates-only call while a page is visible; no client list */
function loadLiveRates() {
	return quiet(shared('ident.live:' + identEpoch, () => callIdentLite(1)), null);
}

const boardInfo = rpc.declare({ object: 'system', method: 'board' });
const callBoard = () => boardInfo().then((b) => ({
	...b, model: b?.model || b?.board_name || b?.system || b?.release?.target || _('Router')
}));
const callInfo = rpc.declare({ object: 'system', method: 'info' });
const callIfaces = rpc.declare({ object: 'network.interface', method: 'dump', expect: { 'interface': [] } });
const callDevStatus = rpc.declare({ object: 'network.device', method: 'status', params: [ 'name' ] });
const callDevices = rpc.declare({ object: 'luci-rpc', method: 'getNetworkDevices', expect: { '': {} } });
/*
 * The radios, as LuCI's own views get them: luci-rpc getWirelessDevices
 * (netifd's status plus iwinfo per radio, ~150 ms here), which lists them
 * while they are disabled too. netifd's network.wireless status is faster
 * but rejects the ubus_rpc_session argument the HTTP gateway adds to every
 * call ("Invalid argument"), so it is only the fallback. iwinfo per
 * interface is asked only for running interfaces.
 */
const callWireless = rpc.declare({ object: 'luci-rpc', method: 'getWirelessDevices', expect: { '': {} } });
const callWirelessSafe = rpc.declare({ object: 'easywrt.wireless', method: 'status', expect: { '': {} } });
function readWireless() {
	return sharedField('wireless', 'wireless', callWireless).catch(() => ({})).then((w) =>
		Object.keys(w || {}).length ? w : sharedField('wireless', 'wireless-safe', callWirelessSafe));
}
const callIwinfo = rpc.declare({ object: 'iwinfo', method: 'info', params: [ 'device' ], expect: { '': {} } });
const callHints = rpc.declare({ object: 'luci-rpc', method: 'getHostHints', expect: { '': {} } });
const callLeases = rpc.declare({ object: 'luci-rpc', method: 'getDHCPLeases', expect: { '': {} } });
const callPortsRaw = rpc.declare({ object: 'luci', method: 'getBuiltinEthernetPorts', expect: { 'result': [] } });
/* the built-in ports in name order everywhere (eth0 before eth1, lan2 before lan10) */
const callPorts = () => callPortsRaw().then((l) => (Array.isArray(l) ? l : []).slice().sort((a, b) =>
	String(a?.device ?? "").localeCompare(String(b?.device ?? ""), undefined, { numeric: true })));
const callAssoc = rpc.declare({ object: 'iwinfo', method: 'assoclist', params: [ 'device' ], expect: { 'results': [] } });
const callList = rpc.declare({ object: 'file', method: 'list', params: [ 'path' ], expect: { 'entries': [] } });
const callUci = rpc.declare({ object: 'uci', method: 'get', params: [ 'config' ], expect: { 'values': {} } });
const callRead = rpc.declare({ object: 'file', method: 'read', params: [ 'path', 'base64' ], expect: { 'data': '' } });
const callExec = rpc.declare({ object: 'file', method: 'exec', params: [ 'command', 'params' ] });
/* the ISP behind the WAN address (cortex.isp, package luci-app-cortex) */
const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: { '': {} } });

/* Client identification (package cortex-clientid), when installed. */
const callIdent = rpc.declare({ object: 'cortex.clientid', method: 'list', expect: { '': {} } });
const callIdentLite = rpc.declare({ object: 'cortex.clientid', method: 'list', params: [ 'lite' ], expect: { '': {} } });
const callIdentSet = rpc.declare({ object: 'cortex.clientid', method: 'set_alias', params: [ 'mac', 'name', 'icon', 'class', 'note', 'vendor', 'model' ] });
const callIdentDel = rpc.declare({ object: 'cortex.clientid', method: 'del_alias', params: [ 'mac' ] });
const callIdentRefresh = rpc.declare({ object: 'cortex.clientid', method: 'refresh', params: [ 'mac' ] });
const callIdentSetSet = rpc.declare({ object: 'cortex.clientid', method: 'set_settings', params: [ 'device_icons' ], expect: { '': {} }, reject: true });
const callIdentSearch = rpc.declare({ object: 'cortex.clientid', method: 'search_devices', params: [ 'q', 'category', 'limit' ], reject: true });
const callIdentOverride = rpc.declare({ object: 'cortex.clientid', method: 'set_override', params: [ 'mac', 'dev_id', 'glyph' ], reject: true });
const callAccess = rpc.declare({ object: 'session', method: 'access', params: [ 'scope', 'object', 'function' ], expect: { access: false }, reject: true });
const callUciGet = rpc.declare({ object: 'uci', method: 'get', params: [ 'config' ], reject: false });

/* Optional modules are checked through their files or ACL; absent ones get no RPC/file calls. */
function optionalLoader() {
	if (typeof L != 'undefined' && L && typeof L.require == 'function') return L;
	if (typeof window != 'undefined' && window.L && typeof window.L.require == 'function') return window.L;
	return null;
}
const moduleChecks = {};
function hasModule(name) {
	if (!Object.prototype.hasOwnProperty.call(moduleChecks, name)) {
		const L = optionalLoader();
		if (!L) {
			moduleChecks[name] = Promise.resolve(false);
		}
		else {
			let pending;
			try { pending = L.require(name); } catch (e) { pending = null; }
			moduleChecks[name] = Promise.resolve(pending).then((mod) => !!mod, () => false);
		}
	}
	return moduleChecks[name];
}
let clientidAccess = null, clientidAccessP = null, clientidSetAccess = null, clientidSetAccessP = null;
function hasClientid() {
	if (clientidAccess != null) return Promise.resolve(clientidAccess);
	if (clientidAccessP) return clientidAccessP;
	clientidAccessP = Promise.resolve().then(() => callAccess('ubus', 'cortex.clientid', 'list'))
		.then((res) => {
			const ok = res === true || res?.access === true;
			clientidAccess = ok;
			return ok;
		}, () => false)
		.finally(() => { clientidAccessP = null; });
	return clientidAccessP;
}

/*
 * Device images, as the UniFi Network app shows them: cortex-clientid
 * matches each client to a device of Ubiquiti's public device list
 * (dev_id) or at least to a vendor (dev_vendor_id), and the browser loads
 * the PNG straight from Ubiquiti's server. Sizes the server has: 25, 51,
 * 101, 129 and 257 px square. The "Device pictures from Ubiquiti" switch
 * under Client Devices > Visibility turns this on; it is off by default and
 * saved on the router for every browser. The theme's glyphs are the fallback.
 */
const FP_BASE = 'https://static.ui.com/fingerprint/0/';
const FP_SIZES = [ 25, 51, 101, 129, 257 ];
let devIcons = false, devIconsReady = false, devIconsSeq = 0;

/* Device class (or icon key) -> device glyph in the theme sprite. */
const CLASS_GLYPH = {
	phone: 'phone', tablet: 'tablet', laptop: 'laptop', desktop: 'desktop', tv: 'tv', streaming: 'streaming',
	speaker: 'speaker', console: 'console', printer: 'printer', camera: 'camera', iot: 'iot', network: 'switch',
	server: 'server', watch: 'watch', router: 'router', switch: 'switch', ap: 'ap', generic: 'generic'
};

/* Device kind -> picture in devices.svg (p-*); kinds without one keep the glyph. */
const DEVICE_ART = {
	phone: 'phone', tablet: 'tablet', laptop: 'laptop', desktop: 'desktop', tv: 'tv', streaming: 'streaming',
	speaker: 'speaker', console: 'console', printer: 'printer', camera: 'camera', iot: 'iot', server: 'nas',
	watch: 'watch', router: 'router', gateway: 'router', ap: 'ap', switch: 'switch', generic: 'unknown'
};

/* Phone backs by brand mark (or the model or name where the brand has no mark, as realme). */
const ART_PHONE = [
	[ /\b(apple|iphone)/, 'iphone' ], [ /\b(xiaomi|redmi|poco)/, 'phone-xiaomi' ], [ /\b(huawei|honor)/, 'phone-huawei' ],
	[ /\b(samsung|galaxy)/, 'phone-samsung' ], [ /\b(oppo|oneplus|realme)/, 'phone-oppo' ], [ /\b(vivo|iqoo)\b/, 'phone-vivo' ],
	[ /\b(google|pixel)/, 'phone-pixel' ]
];

/* Words in the vendor, model or name -> a closer picture. Without a list of
   pictures the word refines only smart-home ones; unknown and iot always. */
const ART_HOME = 'unknown iot bulb strip light-ceiling lamp fan-ceiling fan purifier ac heater humidifier vacuum washer fridge microwave oven dishwasher kettle coffee cooker plug switch-wall lock doorbell thermostat sensor temp smoke hub garage water-heater';
const ART_WORDS = [
	[ /\b(docker|containers?|portainer|kubernetes|k3s|proxmox|unraid)\b/, 'docker', 'nas desktop' ],
	[ /\b(mac ?mini\w*|nuc|mini ?pc|raspberry ?pi\w*|raspi\w*)\b/, 'mini', 'nas desktop' ],
	[ /\b(tower|workstation|optiplex|thinkcentre|prodesk)\b/, 'tower', 'desktop' ],
	[ /\b(modem|ont|onu|dsl|fritz ?box)\b/, 'modem', 'router' ],
	[ /\b(mesh|deco|orbi|eero|velop)\b/, 'mesh', 'router ap' ],
	[ /\b(network ?switch|poe ?switch|usw\w*|gs\d{3}\w*)\b/, 'switch', 'router ap' ],
	[ /\b(access ?point|uap\w*|eap\d*\w*)\b/, 'ap', 'router' ],
	[ /\b((usb|external|portable) ?(drive|disk|hdd|ssd)|my ?passport)\b/, 'drive', 'nas' ],
	[ /\b(adapter|dongle|usb ?(ethernet|lan))\b/, 'adapter', 'laptop desktop' ],
	[ /\b(projector|beamer)\b/, 'projector', 'tv streaming' ],
	[ /\b(echo ?show|nest ?hub|smart ?display)\b/, 'display', 'speaker streaming' ],
	[ /\bapple ?tv\b/, 'appletv', 'streaming tv' ],
	[ /\b(chromecast|fire ?tv ?stick|firestick|stick)\b/, 'stick', 'streaming tv' ],
	[ /\b(fire ?tv|roku)\b/, 'stick', 'streaming' ],
	[ /\b(tv ?box|mi ?box|android ?box|shield|set ?top ?box)\b/, 'tvbox', 'streaming tv' ],
	[ /\b(kindle|kobo|e ?reader)\b/, 'ereader', 'tablet' ],
	[ /doorbell/, 'doorbell', 'camera' ],
	[ /dish ?washer/, 'dishwasher' ],
	[ /washer|washing|dryer|laundry/, 'washer' ],
	[ /fridge|refrigerator|freezer/, 'fridge' ],
	[ /microwave/, 'microwave' ],
	[ /\b(oven|stove|cooktop|air ?fryer)\b/, 'oven' ],
	[ /kettle/, 'kettle' ],
	[ /coffee|espresso/, 'coffee' ],
	[ /cooker|instant ?pot/, 'cooker' ],
	[ /vacuum|roborock|roomba|irobot|deebot|ecovacs|dreame|\bmop\b/, 'vacuum' ],
	[ /purifier|air ?filter/, 'purifier' ],
	[ /humidifier/, 'humidifier' ],
	[ /water ?heater|boiler|geyser/, 'water-heater' ],
	[ /heater|radiator/, 'heater' ],
	[ /ceiling ?fan/, 'fan-ceiling' ],
	[ /\bfan\b/, 'fan' ],
	[ /\b(air ?con\w*|aircon|hvac|ac)\b/, 'ac' ],
	[ /thermostat|ecobee|\btado\b/, 'thermostat' ],
	[ /\b(smoke|co alarm|nest protect)\b/, 'smoke' ],
	[ /\b(temperature|thermometer|hygrometer|humidity|weather)\b/, 'temp' ],
	[ /\b(sensor|motion|contact|presence)\b/, 'sensor' ],
	[ /\bgarage\b/, 'garage' ],
	[ /\b(smart ?lock|door ?lock|lock|nuki)\b/, 'lock' ],
	[ /\b(hub|bridge|zigbee|conbee|home ?assistant)\b/, 'hub' ],
	[ /\b(plug|socket|outlet|tapo ?p\d+|kasa|hs1\d\d|kp\d{3}|shellyplug\w*)\b/, 'plug' ],
	[ /\b(wall ?switch|light ?switch|dimmer|sonoff|shelly\w*)\b|(?<!nintendo )\bswitch\b/, 'switch-wall' ],
	[ /\b(light ?strip|led ?strip|strip)\b/, 'strip' ],
	[ /\b(ceiling ?light|downlight|panel ?light)\b/, 'light-ceiling' ],
	[ /\blamp\b/, 'lamp' ],
	[ /\b(bulb|yeelight|lifx|wiz|philipshue|hue|tapo ?l\d+|light)\b/, 'bulb' ],
	[ /\btapo\b/, 'plug' ]
];

/* Where a picture carries a brand mark: [ centre x, centre y, size, colour ] in its 40 x 40 box. */
const ART_MARK = {
	iphone: [ 20, 20, 6, '#d9dde2' ], 'phone-xiaomi': [ 20, 24, 6, '#fff' ], 'phone-huawei': [ 20, 24, 6, '#fff' ],
	'phone-samsung': [ 20, 23, 6, '#1c1f24' ], 'phone-oppo': [ 20, 24, 6, '#fff' ], 'phone-vivo': [ 20, 25, 6, '#1c1f24' ],
	'phone-pixel': [ 20, 22, 6, '#1c1f24' ], 'phone-back': [ 20, 22, 6, '#fff' ],
	ipad: [ 20, 19.5, 8, '#6b727c' ], 'tablet-back': [ 20, 19.5, 8, '#fff' ],
	macbook: [ 20, 15.5, 8, '#6b727c' ], 'laptop-lid': [ 20, 15.5, 8, '#fff' ], mini: [ 20, 22.5, 5, '#6b727c' ],
	desktop: [ 20, 15.4, 8, '#fff' ], tower: [ 20, 31.8, 4.5, '#c3c8cf' ], tv: [ 20, 17.7, 8, '#fff' ], display: [ 20, 16.5, 8, '#fff' ],
	watch: [ 20, 20, 5, '#fff' ], streaming: [ 15, 25.3, 5, '#c3c8cf' ], appletv: [ 15, 25.5, 5, '#c3c8cf' ],
	stick: [ 16, 20.75, 4.5, '#c3c8cf' ], tvbox: [ 14, 24.25, 5, '#c3c8cf' ], console: [ 20, 18.3, 4.5, '#c3c8cf' ],
	speaker: [ 20, 17, 7, '#c3c8cf' ], homepod: [ 20, 20.5, 7, '#8b929b' ], camera: [ 20, 32.2, 4, '#5b616b' ],
	printer: [ 14.5, 18.5, 6, '#5b616b' ], nas: [ 21, 31.5, 4, '#c3c8cf' ], router: [ 27, 25, 6, '#5b616b' ],
	modem: [ 20, 23.6, 5, '#5b616b' ], ap: [ 20, 20, 8, '#8b929b' ], mesh: [ 24.5, 21.5, 7, '#5b616b' ],
	drive: [ 17, 17, 6, '#c3c8cf' ], hub: [ 20, 20, 5.5, '#5b616b' ], vacuum: [ 20, 28, 4.5, '#5b616b' ],
	purifier: [ 20, 12, 3.6, '#c3c8cf' ], fridge: [ 21, 8, 5, '#5b616b' ], ac: [ 20, 15, 6, '#5b616b' ],
	doorbell: [ 20, 19.2, 4, '#c3c8cf' ], projector: [ 27.5, 15.5, 4, '#5b616b' ]
};

/* Word marks are wide and short: drawn wider to stay as tall as the others. */
const WIDE_MARK = /^(samsung|honor|oppo|vivo|sony|asus|acer|lenovo|lg|dell|epson|netgear|roku|sonos|garmin|nokia|tplink|bose|jbl|tcl|motorola)$/;

/* nlbwmon readings per MAC, for rates while cortex-clientid is not running */
const fallbackPrev = {};
const NLBW_FALLBACK_TTL = 15000;
const NLBW_FALLBACK_TIMEOUT = 5000;
const NLBW_FALLBACK_LOCK = 7000;
const NLBW_FALLBACK_KEY = 'cortex.nlbwFallback';
let fallbackResult = null, fallbackAt = 0, fallbackPending = null, fallbackStart = null;

function fallbackLocked() {
	try {
		return Number(localStorage?.getItem(NLBW_FALLBACK_KEY) || 0) > Date.now();
	} catch { return false; }
}

function fallbackLock(until) {
	try {
		if (until) localStorage?.setItem(NLBW_FALLBACK_KEY, String(until));
		else localStorage?.removeItem(NLBW_FALLBACK_KEY);
	} catch {}
}

function startNlbwFallback() {
	if (fallbackPending || fallbackLocked()) return;

	const lockUntil = Date.now() + NLBW_FALLBACK_LOCK;

	fallbackLock(lockUntil);
	const finish = (res) => {
		fallbackResult = res;
		fallbackAt = Date.now();
		fallbackPending = null;
		try {
			if (Number(localStorage?.getItem(NLBW_FALLBACK_KEY) || 0) === lockUntil)
				fallbackLock(0);
		} catch {}
	};
	const timer = setTimeout(() => {
		fallbackResult = { map: null, state: 'unavailable', error: 'timeout' };
		fallbackAt = Date.now();
	}, NLBW_FALLBACK_TIMEOUT);
	const cmd = `/usr/sbin/nlbw -c json -g mac > /tmp/cortex-nlbw-fallback.$$ 2>/dev/null & p=$!; i=0; while kill -0 $p 2>/dev/null && [ $i -lt 5 ]; do sleep 1; i=$((i+1)); done; kill -KILL $p 2>/dev/null; wait $p; rc=$?; cat /tmp/cortex-nlbw-fallback.$$ 2>/dev/null; rm -f /tmp/cortex-nlbw-fallback.$$; exit $rc`;

	fallbackPending = Promise.resolve().then(() => callExec('/bin/sh', [ '-c', cmd ])).then((res) => {
		clearTimeout(timer);
		if (!res || res.code != 0) {
			const error = String(res?.stderr || res?.error || '');
			finish({ map: null, state: nlbwDenied(error) ? 'denied' : nlbwAbsent(error) ? 'absent' : 'unavailable', error });
			return;
		}
		let j = null;

		try { j = JSON.parse(res.stdout); }
		catch { j = null; }

		if (!j || !Array.isArray(j.columns)) {
			finish({ map: null, state: 'unavailable', error: 'invalid' });
			return;
		}

		const col = {}, out = {}, now = Date.now();

		j.columns.forEach((c, i) => col[c] = i);
		(j.data || []).forEach((r) => {
			const mac = upper(r[col.mac]);
			const e = { conns: r[col.conns], rx: r[col.rx_bytes], tx: r[col.tx_bytes], down: null, up: null };
			const p = fallbackPrev[mac];

			if (!p || p.rx != e.rx || p.tx != e.tx) {
				if (p && now > p.t)
					p.rate = [ Math.max(0, (e.rx - p.rx) * 8000 / (now - p.t)), Math.max(0, (e.tx - p.tx) * 8000 / (now - p.t)) ];

				fallbackPrev[mac] = { t: now, rx: e.rx, tx: e.tx, rate: p?.rate };
			}

			const q = fallbackPrev[mac];

			if (q.rate && now - q.t < 65000) { e.down = q.rate[0]; e.up = q.rate[1]; }
			else if (p) { e.down = 0; e.up = 0; }

			out[mac] = e;
		});

		Object.keys(fallbackPrev).forEach((m) => { if (!out[m]) delete fallbackPrev[m]; });
		finish({ map: out, state: 'ok', error: '' });
	}, (error) => {
		clearTimeout(timer);
		finish({ map: null, state: nlbwDenied(error) ? 'denied' : nlbwAbsent(error) ? 'absent' : 'unavailable',
			error: String(error?.message ?? error ?? '') });
	});
}

const snapshotCache = new Map(), snapshotEpochs = new Map();
let wirelessUp = null;
const sharedField = (name, key, fn) => shared(key + '@' + (snapshotEpochs.get(name) || 0), fn);

function snapshotField(name, read, polling, fallback, ttl = 60000) {
	const cached = snapshotCache.get(name);
	if (polling && cached && Date.now() - cached.time < ttl)
		return Promise.resolve(cached.value);

	const gen = polling ? (snapshotEpochs.get(name) || 0) : (snapshotEpochs.get(name) || 0) + 1;
	if (!polling) {
		snapshotEpochs.set(name, gen);
		snapshotCache.delete(name);
	}
	return read().then((value) => {
		if (gen === (snapshotEpochs.get(name) || 0)) snapshotCache.set(name, { time: Date.now(), value });
		return value;
	}).catch(() => fallback);
}

/* Per-session memory (bridge names and member port numbers), so the bridge
   lookups need no extra round trips after the first page. */
function memo(key, val) {
	try {
		if (val === undefined)
			return JSON.parse(sessionStorage.getItem(`cortex.${key}`) || 'null');

		sessionStorage.setItem(`cortex.${key}`, JSON.stringify(val));
	}
	catch (e) {}

	return null;
}

function quiet(p, fallback) {
	return Promise.resolve(p).catch(() => fallback);
}

/* How a network (UCI interface or firewall zone) is shown: short names and
 * the WAN/LAN family in capitals (LAN, WAN, WAN6, IPTV, WAN_IP), a few in
 * their usual spelling, longer names as they are. The one place for it:
 * tests/ssot fails on another "length <= 4 ? ... toUpperCase" rule. */
/* wwan: a WiFi uplink (cortex/wifiwan.js NET, as LuCI's Join Network names it) */
const NETNAMES = { voip: 'VoIP', iot: 'IoT', wwan: 'WiFi WAN' };

function netLabel(n) {
	const s = String(n ?? '');

	return NETNAMES[s.toLowerCase()] || (s.length <= 4 || /^(wan|lan)/i.test(s) ? s.toUpperCase() : s);
}

/* A WiFi repeater (cortex/repeater.js): relayd's pseudo-bridge, a network
 * of this protocol whose "network" list joins the LAN and the station's
 * network. relayed(netcfg) -> { member network: relay section } over the
 * network config (uci sections, as an array or keyed by name). */
const RELAY_PROTO = 'relay';

function relayed(netcfg) {
	const out = {};

	Object.values(netcfg || {}).forEach((s) => {
		if (s?.proto == RELAY_PROTO && s['.type'] == 'interface')
			L.toArray(s.network).forEach((n) => out[n] = s['.name']);
	});

	return out;
}

/* Bridge mode (cortex/bridge.js): the fibre WAN with proto BRIDGE_PROTO
 * on a bridge device ("config device", type bridge) that joins a LAN port
 * and the fibre (pon0 or a VLAN on it). This router stays the ONT; a router
 * behind that LAN port dials PPPoE itself. bridgeOf(w, devs) is the
 * firmware's rule (in g2425g.voice; its answer comes in cortex.voice status,
 * read by cortex/bridgeui.js), copied for the pages and checked against it
 * by tests/wan: { device, sid, ports } or null. bridgedWan(netcfg) finds the
 * interface (uci sections, an array or keyed by name) whose bridge has a
 * fibre port: { iface, device, sid, ports, lan, pon, vid } or null. */
const BRIDGE_PROTO = 'none';

function bridgeOf(w, devs) {
	if (w?.proto != BRIDGE_PROTO || typeof w.device != 'string' || w.device == '')
		return null;

	const d = Object.values(devs || {}).find((x) => x?.type == 'bridge' && x.name == w.device && (x['.type'] == null || x['.type'] == 'device'));

	return d ? { device: d.name, sid: d['.name'] ?? null, ports: L.toArray(d.ports).filter(Boolean) } : null;
}

function bridgedWan(netcfg) {
	const all = Object.values(netcfg || {});
	const devs = all.filter((s) => s?.['.type'] == 'device');

	for (const s of all) {
		const b = s?.['.type'] == 'interface' ? bridgeOf(s, devs) : null;
		const pon = b?.ports.find((p) => isPon(p));

		if (pon)
			return Object.assign(b, { iface: s['.name'], lan: b.ports.filter((p) => !isPon(p)), pon, vid: (/\.(\d+)$/.exec(pon) || [])[1] || null });
	}

	return null;
}

function upper(mac) {
	return String(mac || '').toUpperCase();
}

/* A managed access point's own MACs (mesh links and wired ports included)
   are network infrastructure, not clients. Client Devices uses this rule. */
function apMacAddresses(ap) {
	return [ ap?.mac, ...(ap?.mesh_macs || []), ...(ap?.ports || []).map((p) => p?.mac) ]
		.filter(Boolean).map(upper);
}

/* Online clients, excluding managed access points. */
function onlineClients(clients, aps) {
	const infra = new Set();
	for (const ap of aps || []) for (const mac of apMacAddresses(ap)) infra.add(mac);
	return (clients || []).filter((c) => c && c.online && !infra.has(upper(c.mac)));
}

/* IPv6 order: global first, then ULA, link-local last. */
function rank6(a) {
	return isLinkLocal(a) ? 2 : isULA(a) ? 1 : 0;
}

/* Adds addresses once. odhcpd's DHCPv6 leases carry them as host routes
   ("2001:db8::5/128") while the neighbour table has them bare, so the
   prefix length goes and IPv6 is compared lower-case. */
function addAddrs(list, addrs) {
	(addrs || []).forEach((a) => {
		a = String(a || '').replace(/\/(32|128)$/, '');
		if (a.indexOf(':') >= 0) a = a.toLowerCase();
		if (a && list.indexOf(a) < 0)
			list.push(a);
	});
}

/* Parse /sys/class/net/<bridge>/brforward (struct __fdb_entry, 16 bytes). */
function parseFdb(b64) {
	const out = [];
	let bin;

	try { bin = atob(b64 || ''); }
	catch (e) { return out; }

	for (let o = 0; o + 16 <= bin.length; o += 16) {
		if (bin.charCodeAt(o + 7))
			continue; /* is_local */

		const mac = [];

		for (let i = 0; i < 6; i++)
			mac.push(('0' + bin.charCodeAt(o + i).toString(16)).slice(-2));

		out.push({
			mac: mac.join(':').toUpperCase(),
			port: bin.charCodeAt(o + 6) | (bin.charCodeAt(o + 12) << 8),
			age: (bin.charCodeAt(o + 8) | (bin.charCodeAt(o + 9) << 8) |
			      (bin.charCodeAt(o + 10) << 16) | (bin.charCodeAt(o + 11) << 24)) / 100
		});
	}

	return out;
}

/* Device glyph (d-* in the theme sprite) guessed from the host name. */
// Whole local identifiers only. Never turn a shared prefix into a retail model.
function localProduct(value) {
	const key = String(value || '').trim().replace(/\.local\.?$/i, '').toLowerCase();
	if (/^(?:vivo[-_ ])?v2321$/.test(key))
		return { maker: 'vivo', model: 'vivo T2 Pro 5G', kind: 'phone' };
	if (/^(?:lg[-_ ]?g8x(?:[-_ ]thinq)?|lm-g850|901lg)$/.test(key))
		return { maker: 'LG', model: 'LG G8X ThinQ', kind: 'phone' };
	if (/^mitv-axs(?:o[012])?$/.test(key))
		return { maker: 'Xiaomi', model: 'Xiaomi Mi TV', kind: 'tv' };
	if (key === 'umbrel' || key === 'umbrelos')
		return { kind: 'server', label: key === 'umbrel' ? 'Umbrel' : 'umbrelOS' };
	const tapo = key.match(/^tapo[-_ ](c200|c210|c220|c310|c320ws|c500|c510w|c520ws|l510e|l530e|p100|p110|h100|h200)(?:[-_][0-9a-f]{4})?$/);
	if (tapo)
		return { maker: 'TP-Link', model: 'Tapo ' + tapo[1].toUpperCase(), kind: tapo[1][0] === 'c' ? 'camera' : 'iot' };
	const exact = models.lookup(key);
	if (exact) return exact;
	// Only strip a manufacturer prefix if the catalog confirms it.
	const parts = key.match(/^([a-z]+)[-_ ](.+)$/);
	if (!parts) return null;
	const product = models.lookup(parts[2]);
	return product?.maker.toLowerCase() === parts[1] ? product : null;
}

function guessKind(name) {
	const n = String(name || '').toLowerCase();

	if (/ipad|tablet|kindle|\btab\b|^sm-t\d/.test(n)) return 'tablet';
	if (/\btv\b|androidtv|appletv|smarttv|chromecast|roku|firestick|shield|bravia/.test(n)) return 'tv';
	if (/iphone|pixel[- ]?\d|galaxy[- ][aszm]\d|phone|^sm-[sag]\d/.test(n)) return 'phone';
	if (/macbook|laptop|notebook|thinkpad/.test(n)) return 'laptop';
	if (/\bpc\b|desktop|imac|mac-?mini|workstation/.test(n)) return 'desktop';
	if (/nas|server|pi\b|raspberry|proxmox|synology|qnap|unraid/.test(n)) return 'server';
	if (/router|gateway|udm|switch|\bap\b|access-?point|mesh/.test(n)) return 'router';

	return 'generic';
}

/* ------------------------------------------------------------------
 * Facts and helpers every module shares, one copy each. data.js is the
 * bottom of the require graph (only baseclass, rpc, poll and uci), so any
 * cortex module can use them; tests/ssot guards the copies.
 * ------------------------------------------------------------------ */

/* IPv4 dotted quad (0-255 each), MAC (either case), host name (one
 * RFC 1123 label); IPv6 is isIp6() below */
const IP4 = /^(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])){3}$/;
const MAC = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
const HOSTNAME = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

/* "192.0.2.1" -> 3221225985, or null: the one IPv4 parser */
function ip2n(ip) {
	return IP4.test(ip) ? String(ip).split('.').reduce((n, o) => n * 256 + +o, 0) : null;
}

function n2ip(n) {
	return [ n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255 ].join('.');
}

/* prefix length -> netmask as a number (0 -> 0) */
const maskOf = (bits) => bits > 0 ? (0xffffffff << (32 - Math.min(32, bits))) >>> 0 : 0;

/* the network number of an address (string or number) at a prefix length, or null */
function netOf(ip, bits) {
	const n = typeof ip == 'number' ? ip : ip2n(ip);

	return n == null ? null : (n & maskOf(bits)) >>> 0;
}

/* is the IPv4 address in "a.b.c.d/n"? (/0 matches everything) */
function inCidr(ip, cidr) {
	const m = /^([0-9.]+)\/([0-9]{1,2})$/.exec(String(cidr || ''));
	const n = typeof ip == 'number' ? ip : ip2n(ip);

	return !!m && n != null && +m[2] <= 32 && ip2n(m[1]) != null && netOf(n, +m[2]) == netOf(m[1], +m[2]);
}

/*
 * A whole IPv6 address (eight groups, or fewer with one "::", an optional
 * IPv4 tail; no zone, no brackets): the one IPv6 check.
 */
function isIp6(a) {
	if (!/^[0-9a-f:.]+$/i.test(a || '') || (a.match(/::/g) || []).length > 1)
		return false;

	const g = a.split(':');
	const v4 = g[g.length - 1].indexOf('.') >= 0 ? g.pop() : null;
	const dbl = a.indexOf('::') >= 0;
	const n = g.filter((x) => x !== '').length + (v4 ? 2 : 0);

	if (v4 && !IP4.test(v4) || !g.every((x) => /^[0-9a-f]{0,4}$/i.test(x)))
		return false;
	if (!dbl && (a[0] == ':' || a[a.length - 1] == ':' || g.some((x) => x === '')))
		return false;
	if (dbl && (/^:[^:]/.test(a) || /[^:]:$/.test(a)))
		return false;

	return dbl ? n <= 7 : n == 8;
}

/* an IPv4 or a whole IPv6 address */
const isIp = (a) => IP4.test(a) || isIp6(a);

/* "2001:db8::1" -> "2001:db8:0:0:0:0:0:1" (eight groups), or '' */
function v6expand(a) {
	const h = String(a || '').split('::');

	if (h.length > 2) return '';

	const l = h[0] ? h[0].split(':') : [], r = h.length == 2 && h[1] ? h[1].split(':') : [];
	const fill = h.length == 2 ? 8 - l.length - r.length : 0;

	if (fill < 0 || l.length + fill + r.length != 8) return '';

	return l.concat(Array(fill).fill('0'), r).join(':');
}

/* IPv6 kinds by prefix: link-local fe80::/10, unique local fc00::/7 */
const isLinkLocal = (a) => /^fe[89ab][0-9a-f]:/i.test(String(a || ''));
const isULA = (a) => /^f[cd][0-9a-f]{2}:/i.test(String(a || ''));

/* IPv4 address (string or number) in 100.64.0.0/10, the shared address
 * space of carrier-grade NAT (and of Tailscale's tailnet) */
const isCGNAT = (ip) => inCidr(ip, '100.64.0.0/10');

/* not reachable from the Internet: this network (0/8), RFC 1918,
 * CGNAT, loopback and link-local */
const PRIVATE4 = [ '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16' ];
const isPrivate4 = (ip) => PRIVATE4.some((c) => inCidr(ip, c));

/* Tailscale's address ranges (its own choice, fixed in tailscaled) */
const TAILNET4 = '100.64.0.0/10';
const TAILNET6 = 'fd7a:115c:a1e0::/48';
function isTailnet(ip) {
	const g = v6expand(ip).split(':').map((x) => parseInt(x, 16));

	return inCidr(ip, TAILNET4) || (g[0] == 0xfd7a && g[1] == 0x115c && g[2] == 0xa1e0);
}

/* "a, b c" / [ 'a b', 'c' ] -> [ 'a', 'b', 'c' ] (UCI lists and typed fields) */
const splitList = (v) => L.toArray(v).join(' ').split(/[ \t\r\n,]+/).filter(Boolean);

/* a routing table that is the main one: unset, 'main' or 254 */
const isMainTable = (t) => t == null || t === '' || [ 'main', '254' ].indexOf(String(t)) >= 0;

/* Wi-Fi bands: id -> label. The labels are not translated: the dashboard
 * stores the label as a preference and setup builds SSID suffixes from it. */
const BAND = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz', '60g': '60 GHz' };

/* frequency in MHz -> band id, with the cut-offs of cortex-chanai's
 * band_of() (chanai.uc): below 3000 MHz 2.4 GHz, below 5930 5 GHz */
function freqBand(mhz) {
	const f = +mhz;

	if (!(f > 0)) return null;
	if (f > 45000) return '60g';

	return f < 3000 ? '2g' : f < 5930 ? '5g' : '6g';
}

/* a UCI wifi-device's band id: its band option, else what luci-rpc
 * getWirelessDevices (rinfo) says, else 11a hwmode = 5 GHz */
function bandOf(d, rinfo) {
	return d?.band || rinfo?.[d?.['.name']]?.config?.band || (/^11a/.test(d?.hwmode || '') ? '5g' : '2g');
}

/* a getWirelessDevices radio's band id: the config band or the frequency */
function radioBand(radio) {
	const band = radio?.config?.band;
	const f = freqBand(radio?.iwinfo?.frequency);

	if (band == '6g' || f == '6g') return '6g';
	if (band == '5g' || f == '5g') return '5g';
	if (band == '60g') return '60g';

	return '2g';
}

/* 5 GHz bonding blocks: the first channel of each block per width, as
 * cortex-chanai's BLOCKS_5G (chanai.uc); a fallback when it is not sent */
const CH5_BLOCKS = {
	40: [ 36, 44, 52, 60, 100, 108, 116, 124, 132, 140, 149, 157, 165, 173 ],
	80: [ 36, 52, 100, 116, 132, 149, 165 ],
	160: [ 36, 100, 149 ]
};

/* the [ first, last ] channel of the block a 5 GHz channel is in at a width, or null */
function block5(ch, width, blocks) {
	const n = (+width || 20) / 20;

	if (n == 1) return [ +ch, +ch ];

	const s = ((blocks || CH5_BLOCKS)[width] || []).filter((x) => ch >= x && ch <= x + 4 * (n - 1) && (ch - x) % 4 == 0)[0];

	return s != null ? [ s, s + 4 * (n - 1) ] : null;
}

/* Wi-Fi signal grades: [ at least dBm, word, tone ]; below the last is Poor */
const SIGNAL_TIERS = [ [ -60, _('Excellent'), 'ok' ], [ -70, _('Good'), 'ok' ], [ -80, _('Fair'), 'warn' ] ];

function signalLevel(dbm) {
	if (dbm == null || dbm === '' || !isFinite(+dbm)) return null;

	const t = SIGNAL_TIERS.filter(([ min ]) => +dbm >= min)[0];

	return t ? { word: t[1], tone: t[2] } : { word: _('Poor'), tone: 'bad' };
}

const isPon = (dev) => /^pon[0-9]*$/.test(String(dev || '').split('.')[0]);

/* "HH:MM" or "H:MM", 00:00-23:59: the rule of cortex-common parse_time() */
const HHMM = /^([01]?[0-9]|2[0-3]):[0-5][0-9]$/;
const vHHMM = (v) => HHMM.test(String(v ?? '').trim()) ? null : _('Enter a time (HH:MM).');

/* how long ago a Unix time was, in words; `empty` when there is none */
function ago(t, empty) {
	if (!t) return empty === undefined ? null : empty;

	const s = Math.max(0, Date.now() / 1000 - t);
	const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

	/* the unit comes from the rounded value: 59.5 minutes is "1 hour ago",
	   not "60 minutes ago" */
	const m = Math.round(s / 60), h = Math.round(s / 3600);

	if (s < 60) return _('just now');
	if (m < 60) return rtf.format(-m, 'minute');
	if (h < 24) return rtf.format(-h, 'hour');

	return rtf.format(-Math.round(s / 86400), 'day');
}

/* a latency: one decimal under 10 ms */
const fmtMs = (v, empty) => v == null || v === '' ? (empty ?? '-') : `${+v < 10 ? (+v).toFixed(1) : Math.round(+v)} ms`;

/* a call's length: m:ss, h:mm:ss from an hour */
function fmtCallDur(s) {
	s = Math.max(0, Math.floor(+s || 0));
	const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, '0');

	return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/* call log: the phone a call was on (g2425g-voice call records: device) */
const PHONE_NAMES = { webphone: _('Web Phone'), softphone: _('LAN softphone') };

function phoneLabel(dev) {
	const m = /^line([0-9]+)$/.exec(String(dev || ''));

	if (m) return +m[1] > 0 ? `${_('Phone port')} ${+m[1] + 1}` : _('Phone port');

	return PHONE_NAMES[dev] || dev;
}

/* call log: direction -> icon (missed: an incoming call not answered) */
const CALL_DIR = { in: 'phone-incoming', missed: 'phone-missed', out: 'phone-outgoing', internal: 'phone' };
const callIcon = (c) => c?.direction == 'in' ? (c.answered ? CALL_DIR.in : CALL_DIR.missed) :
	c?.direction == 'internal' ? CALL_DIR.internal : CALL_DIR.out;

/* date and time formats: in the browser's time zone, or in router time
 * with tz = the router's offset from UTC in seconds */
const DATETIME = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
const TIMEOFDAY = { hour: 'numeric', minute: '2-digit' };
const dtfCache = {};

function fmtDateTime(sec, o) {
	if (sec == null || sec === '' || !isFinite(+sec)) return '';

	const tz = o?.tz;
	const opts = Object.assign({}, o?.format || DATETIME, tz != null ? { timeZone: 'UTC' } : {});
	const key = JSON.stringify(opts);
	const dtf = dtfCache[key] ??= new Intl.DateTimeFormat(undefined, opts);

	return dtf.format(new Date((+sec + (tz ?? 0)) * 1000));
}

/* a link speed in Mbit/s, the owner's way: "1 GbE", "2.5 GbE", "100 Mbps" */
function linkSpeed(mbps) {
	if (!(mbps > 0)) return null;
	if (mbps >= 1000) return `${+(mbps / 1000).toFixed(3)} GbE`;

	return `${mbps} Mbps`;
}

/* Device classes: the names (picker order), and the icon group of each,
 * as cortex-clientid's fingerprint.uc GROUP has them */
const CLASS_NAME = {
	phone: _('Phone'), tablet: _('Tablet'), laptop: _('Laptop'), desktop: _('Desktop'), tv: _('TV'), streaming: _('Streaming'),
	speaker: _('Speaker'), console: _('Game Console'), printer: _('Printer'), camera: _('Camera'), iot: _('Smart Home'),
	watch: _('Watch'), server: _('Server'), network: _('Network Device')
};
const KIND = Object.assign({}, CLASS_NAME, { router: _('Router'), generic: _('Device') });
const CLASS_GROUP = {
	phone: 'handheld', tablet: 'handheld', watch: 'watch', laptop: 'computer', desktop: 'computer', server: 'computer',
	tv: 'media', streaming: 'media', speaker: 'media', console: 'console', printer: 'printer', camera: 'camera',
	network: 'network', iot: 'iot'
};

/* ISP logos (by AS number), as the UniFi app shows them */
const ASN_LOGO = 'https://static.ui.com/asn/';
const ispLogo = (asn) => +asn > 0 ? `${ASN_LOGO}${+asn}_101x101.png` : null;

/* collectd's RAM-backed RRD files */
const RRD_DIR = '/tmp/rrd';
const rrdPath = (host, dev, plugin, file) => `${RRD_DIR}/${host}/${plugin || 'interface'}-${dev}/${file || 'if_octets'}.rrd`;

/* The project's GitHub repository (owner/name). The updater's repo
 * (cortex.update status: repo) can point at a fork; documentation links
 * leave it out so they stay on the project's own pages. */
const REPO_FALLBACK = 'wpfyorg/EasyWRT';
const repoUrl = (path, st) => `https://github.com/${st?.repo || REPO_FALLBACK}${path || ''}`;

/* the Phone settings page (Settings > Hardware > Phone) */
const PHONE_PAGE = 'admin/settings/hardware/phone';

/* a stylesheet of cortex/, once per page: resolves once it has loaded */
function loadCss(name) {
	const have = document.querySelector(`link[data-cortex-${name}]`);

	if (have)
		return have.cxReady || Promise.resolve();

	const link = E('link', { 'rel': 'stylesheet', 'href': `${L.resource(`cortex/${name}.css`)}?v=${L.env.resource_version}`, [`data-cortex-${name}`]: '' });

	link.cxReady = new Promise((resolve) => {
		link.onload = link.onerror = () => resolve();
	});
	document.head.appendChild(link);

	return link.cxReady;
}

/* SVG elements and browser-wide settings (localStorage, JSON) */
const SVG_NS = 'http://www.w3.org/2000/svg';

function clientProduct(id, name) {
	if (id?.identity_conflict || id?.override || id?.dev_match === 'override' || id?.alias?.vendor || id?.alias?.model) return null;
	return localProduct(id?.model || (!id?.alias?.name && name));
}

function clientDisplay(id, name, product, address) {
	if (id?.alias?.name) return id.alias.name;
	if (product && (!name || localProduct(name))) return product.label || product.model;
	const label = name || clientModel(id);
	if (label) return label;
	if (!id?.class_conflict && (id?.class === 'phone' || id?.class === 'tablet') && id.os)
		return `${id.os} ${CLASS_NAME[id.class]} · ${address}`;
	return address;
}

function clientModel(id) {
	if (id?.override || id?.dev_match === 'override') return id.dev_name;
	return id?.alias?.model || (id?.dev_match === 'model' && id.dev_name) || id?.model;
}

function svgEl(tag, attrs) {
	const el = document.createElementNS(SVG_NS, tag);

	Object.keys(attrs || {}).forEach((k) => el.setAttribute(k, attrs[k]));

	return el;
}

function store(key, val) {
	try {
		if (val === undefined)
			return JSON.parse(localStorage.getItem(key));

		localStorage.setItem(key, JSON.stringify(val));
	}
	catch (e) {}

	return null;
}

/* Remember labels only, never presence. Avoid storage I/O on unchanged polls. */
const uplinks = new Map();
function clientUplink(mac, label, transit = null, wifi = false) {
	const key = `cortex.uplink.${upper(mac)}`;
	if (!uplinks.has(key)) {
		const saved = store(key);
		uplinks.set(key, saved && typeof saved === 'object' && typeof saved.label === 'string'
			? { label: saved.label, transit: saved.transit ?? null, wifi: saved.wifi === true }
			: { label: typeof saved === 'string' && saved || '—', transit: null, wifi: false });
	}
	const last = uplinks.get(key);
	if (label && (last.label !== label || last.transit !== transit || last.wifi !== !!wifi)) {
		uplinks.set(key, { label, transit, wifi: !!wifi });
		store(key, uplinks.get(key));
	}
	return uplinks.get(key);
}

/* a status chip: cls off, info, ok, warn or bad (styles: app.css .u-chip);
   attrs: more attributes, e.g. { title } (not 'class') */
const chip = (t, cls, attrs) => E('span', Object.assign({}, attrs, { 'class': `u-chip${cls ? ` ${cls}` : ''}` }), [ t ]);

const uciAccess = new Map();
function uciAllowed(name) {
	if (!uciAccess.has(name))
		uciAccess.set(name, Promise.resolve().then(() => callUciGet(name))
			.then((res) => {
				if (res !== null && typeof res == 'object') return true;
				/* 4 = not found, 6 = permission denied: stable for this session */
				if (res === 4 || res === 6) return false;
				/* any other status is transient: allow a later retry */
				uciAccess.delete(name);
				return false;
			}, () => { uciAccess.delete(name); return false; }));
	return uciAccess.get(name);
}

return baseclass.extend({
	localProduct, clientDisplay, cached: (name, read, polling, fallback, ttl) => snapshotField(name, read, polling, fallback, ttl),
	/* shared facts and helpers (see the block above) */
	IP4, isIp6, isIp, MAC, HOSTNAME, MAC_RE: MAC,
	apMacAddresses, onlineClients,
	ip2n, ip4num: ip2n, n2ip, maskOf, netOf, inCidr, v6expand,
	isLinkLocal, isULA, isCGNAT, isPrivate4, TAILNET4, TAILNET6, isTailnet,
	splitList, isMainTable, RELAY_PROTO, relayed, BRIDGE_PROTO, bridgeOf, bridgedWan,
	BAND, freqBand, bandOf, bandLabel: (id) => BAND[id] || id, CH5_BLOCKS, block5,
	SIGNAL_TIERS, signalLevel,
	isPon,
	HHMM, vHHMM, ago, fmtMs, fmtCallDur, phoneLabel, CALL_DIR, callIcon,
	DATETIME, TIMEOFDAY, fmtDateTime, linkSpeed, speedName: linkSpeed,
	FP_CDN: FP_BASE, ispLogo, RRD_DIR, rrdPath,
	REPO_FALLBACK, repoUrl, PHONE_PAGE,
	svgEl, store, chip, clientUplink, liveRates: loadLiveRates,

	fmtBytes(n) {
		n = +n || 0;
		const u = [ 'B', 'KB', 'MB', 'GB', 'TB' ];
		let i = 0;

		while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }

		return `${n >= 100 || i == 0 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
	},

	/* a link rate given in Mbit/s or kbit/s; '-' when unknown or 0 */
	fmtMbit(m) { return +m > 0 ? this.fmtBitRate(+m * 1e6) : '-'; },
	fmtKbit(k) { return +k > 0 ? this.fmtBitRate(+k * 1e3) : '-'; },

	/* link rates: bits per second */
	fmtBitRate(bps) {
		bps = +bps || 0;
		const u = [ 'bps', 'Kbps', 'Mbps', 'Gbps' ];
		let i = 0;

		while (bps >= 1000 && i < u.length - 1) { bps /= 1000; i++; }

		return `${bps >= 100 || i == 0 ? bps.toFixed(0) : bps.toFixed(1)} ${u[i]}`;
	},

	/* live traffic rates: bytes per second (1 KB = 1000 B), input in bit/s */
	fmtRate(bps) {
		let v = (+bps || 0) / 8;
		const u = [ 'B/s', 'KB/s', 'MB/s', 'GB/s' ];
		let i = 0;

		while (v >= 1000 && i < u.length - 1) { v /= 1000; i++; }

		return `${v >= 100 || i == 0 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
	},

	/* "3d 4h", "2h 5m", "7m", "40s"; o.long: every part, "3d 4h 5m 6s" */
	fmtDuration(s, o) {
		s = Math.max(0, Math.floor(+s || 0));
		const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;

		if (o?.long) return `${d ? `${d}d ` : ''}${d || h ? `${h}h ` : ''}${m}m ${s % 60}s`;
		if (d) return `${d}d ${h}h`;
		if (h) return `${h}h ${m}m`;
		if (m) return `${m}m`;

		return `${s}s`;
	},

	/* poll.add, minus the run it makes at once when it starts the poller:
	   the view has just loaded the same data, so that run only doubled the
	   page's first requests. Hidden tabs do not poll; becoming visible runs
	   one refresh at once. LuCI's poll already skips a tick while the same
	   poller is still running. */
	poll(fn, interval) {
		const t0 = Date.now();
		let busy = false, stopped = false;
		const run = () => {
			if (stopped || busy || document.hidden || Date.now() - t0 < 2000) return Promise.resolve();
			busy = true;
			return Promise.resolve().then(fn).finally(() => { busy = false; });
		};
		const onVisible = () => {
			if (!document.hidden && !stopped && (typeof poll.active != 'function' || poll.active())) run();
		};

		document.addEventListener('visibilitychange', onVisible);
		const timer = poll.add(run, interval);

		return {
			stop() {
				if (stopped) return;
				stopped = true;
				document.removeEventListener('visibilitychange', onVisible);
				if (typeof poll.remove == 'function') poll.remove(run);
				else if (typeof timer == 'number') clearInterval(timer);
				else if (typeof timer == 'function') timer();
			}
		};
	},

	board() { return quiet(callBoard(), {}); },

	/* netifd's interface dump, the built-in ports (in name order) and
	   luci-rpc getWirelessDevices, shared with data.load() (set.js and
	   wanform.js use these, not requests of their own) */
	/* UCI configs, any of them optional, loaded together; resolves the names
	 * that exist. LuCI asks for its unsaved-changes count (uci changes) after
	 * every uci.load() that loads something, so a load per config was one
	 * more request each (14 on the setup wizard). The requests still go out
	 * at once (uci.loadPackage); one uci.load() then takes them all. */
	loadOpt(names) {
		return Promise.all(names.map((n) => uciAllowed(n))).then((ok) => {
			const have = names.filter((n, i) => ok[i]);

			return (have.length ? uci.load(have) : Promise.resolve()).then(() => have);
		});
	},

	ifaces: () => quiet(shared('ifaces', callIfaces), []),
	ports: () => quiet(sharedField('ports', 'ports', callPorts), []),
	radios: () => quiet(readWireless(), {}),
	info: () => quiet(shared('info', callInfo), {}),
	devStatus(name) { return quiet(callDevStatus(name), null); },
	/* luci-rpc network devices and DHCP leases, file.exec (raw: the caller handles errors) */
	netDevices: () => quiet(shared('devices', callDevices), {}),
	leases: (polling = false) => snapshotField('leases', () => sharedField('leases', 'leases', callLeases), polling, {}),
	hints: (polling = false) => snapshotField('hints', () => sharedField('hints', 'hints', callHints), polling, {}),
	exec: (cmd, args) => callExec(cmd, args),
	/* cortex.isp status, or dflt when it fails */
	isp: (dflt) => quiet(callIsp(), dflt),

	kick(ifname, mac) {
		return rpc.declare({
			object: `hostapd.${ifname}`,
			method: 'del_client',
			params: [ 'addr', 'deauth', 'reason', 'ban_time' ]
		})(mac, true, 5, 0);
	},

	/* Bridge forwarding tables: { MAC: { port: 'lan1', bridge: 'br-lan', age } } */
	loadFdb(bridges, cache = {}) {
		const once = (key, fn) => cache[key] ??= fn();

		return Promise.all(bridges.map((br) => {
			const base = `/sys/class/net/${br}`;

			return Promise.all([
				quiet(once(`${base}/brforward`, () => callRead(`${base}/brforward`, true)), ''),
				quiet(once(`${base}/brif`, () => callList(`${base}/brif`)), [])
			]).then(([ fdb, ports ]) => {
				const names = ports.map((p) => p.name).sort().join(' ');
				const known = memo(`brif.${br}`);

				return (known?.names == names ? Promise.resolve(known.byNo) : Promise.all(ports.map((p) =>
					quiet(once(`${base}/brif/${p.name}/port_no`, () => callRead(`${base}/brif/${p.name}/port_no`, false)), '').then((no) => [ parseInt(no, 16), p.name ])
				)).then((pairs) => {
					const byNo = {};
					pairs.forEach(([ no, name ]) => { if (!isNaN(no)) byNo[no] = name; });
					memo(`brif.${br}`, { names, byNo });

					return byNo;
				})).then((byNo) => parseFdb(fdb).map((e) => ({ mac: e.mac, port: byNo[e.port], bridge: br, age: e.age })));
			});
		})).then((lists) => {
			const map = {};

			lists.forEach((l) => l.forEach((e) => {
				if (e.port && (!map[e.mac] || map[e.mac].age > e.age))
					map[e.mac] = e;
			}));

			return map;
		});
	},

	/*
	 * nlbwmon per-MAC counters for the current accounting period and the
	 * live rate per MAC: { conns, rx, tx, down, up } (bytes, bit/s). The
	 * client collector samples nlbwmon and serves the rates in the identity
	 * snapshot (cortex.clientid list -> rates). Without collector rates it
	 * reports unavailable so the page paints; when the collector is absent or
	 * stopped, one bounded background nlbw read fills the numbers in later.
	 */
	loadNlbwState(ident, collectorOnly = false) {
		const rates = ident?.rates;

		if (rates && typeof rates == 'object') {
			const out = {};

			Object.keys(rates).forEach((m) => out[upper(m)] = rates[m]);

			return Promise.resolve({ map: out, state: 'ok', error: '' });
		}

		if (collectorOnly) return Promise.resolve(null);
		return hasModule('cortex.nlbw').then((ok) => {
			if (!ok) return { map: null, state: 'absent', error: '' };
			if (ident && ident.running === true)
				return { map: null, state: 'unavailable', error: '' };

			if (!fallbackPending && !fallbackStart && !fallbackLocked()
				&& (!fallbackResult || Date.now() - fallbackAt >= NLBW_FALLBACK_TTL))
				fallbackStart = setTimeout(() => {
					fallbackStart = null;
					if (!fallbackPending && !fallbackLocked()
						&& (!fallbackResult || Date.now() - fallbackAt >= NLBW_FALLBACK_TTL))
						startNlbwFallback();
				}, 0);

			return fallbackResult || { map: null, state: 'unavailable', error: '' };
		});
	},

	loadNlbw(ident) {
		return this.loadNlbwState(ident).then((res) => res.map);
	},

	/* Radio and association data, also used by Settings without client details. */
	wireless(polling = false, devicesP = null) {
		const read = () => readWireless();
		const upP = devicesP ? Promise.resolve(devicesP).then((devices) => Object.keys(devices || {})
			.filter((d) => devices[d]?.wireless && devices[d]?.up).sort().join(',')) : Promise.resolve(null);

		let raw;
		if (polling) {
			raw = upP.then((up) => {
				if (up !== null && wirelessUp !== up) {
					snapshotCache.delete('wireless');
					snapshotEpochs.set('wireless', (snapshotEpochs.get('wireless') || 0) + 1);
					wirelessUp = up;
				}
				return snapshotField('wireless', read, true, {});
			});
		}
		else {
			raw = snapshotField('wireless', read, false, {});
			upP.then((up) => { if (up !== null) wirelessUp = up; });
		}

		return quiet(raw, {}).then((w) => Object.keys(w || {}).length ? w : quiet(callWirelessSafe(), {})).then((wireless) => {
			const radios = [];
			const wifaces = [];
			const iwinfo = [];

			Object.keys(wireless || {}).sort().forEach((name) => {
				const r = wireless[name] || {};
				const radio = {
					name: name,
					up: !!r.up,
					disabled: !!r.disabled || !!r.config?.disabled,
					band: BAND[radioBand(r)],
					bandId: radioBand(r),
					channel: r.config?.channel,
					htmode: r.config?.htmode,
					txpower: r.iwinfo?.txpower ?? null,
					hwmodes: r.iwinfo?.hwmodes_text ?? null,
					htmodes: r.iwinfo?.htmodes ?? null,
					ifaces: []
				};

				(r.interfaces || []).forEach((wi) => {
					const w = {
						radio: radio,
						section: wi.section,
						ifname: wi.ifname,
						ssid: wi.config?.ssid,
						mode: wi.config?.mode,
						sta: wi.config?.mode == 'sta',
						network: (wi.config?.network || [])[0],
						up: !!wi.ifname && radio.up,
						clients: []
					};

					radio.ifaces.push(w);
					wifaces.push(w);
					iwinfo.push(wi.iwinfo ?? null);
				});

				radios.push(radio);
			});

			return Promise.all([
				Promise.all(wifaces.map((w) => w.up ? quiet(callAssoc(w.ifname), []) : [])),
				/* a Wi-Fi uplink's signal and bitrate change all the time: ask for them every tick */
				Promise.all(wifaces.map((w, i) => w.up ? (iwinfo[i] != null && !w.sta ? Promise.resolve(iwinfo[i]) : quiet(callIwinfo(w.ifname), {})) : {}))
			]).then(([ assocs, iw ]) => {
				/* a station (WiFi uplink) lists the access point it joined:
				   that is its link, not a client of this router */
				assocs.forEach((list, i) => {
					const w = wifaces[i];

					if (w.sta) w.link = (list || [])[0] || null;
					else w.clients = list || [];
				});
				iw.forEach((x, i) => {
					const w = wifaces[i];

					if (x.ssid) w.ssid = x.ssid;
					/* the configured mode stays ('ap', 'sta'); iwinfo's word
					   for it ("Master", "Client") goes beside it */
					if (x.mode) w.iwmode = x.mode;
					if (w.sta) Object.assign(w, { channel: x.channel ?? null, signal: x.signal ?? null, bitrate: x.bitrate ?? null });
					if (x.channel) w.radio.channel = x.channel;
					if (x.txpower != null) w.radio.txpower = x.txpower;
					if (x.hwmodes_text) w.radio.hwmodes = x.hwmodes_text;
					/* no band in the config: the channel's frequency tells */
					const fb = freqBand(x.frequency);
					if (fb && fb != '2g' && w.radio.bandId == '2g') { w.radio.bandId = fb; w.radio.band = BAND[fb]; }
				});

				return { radios, wifaces };
			});
		});
	},

	/*
	 * One snapshot of everything the views draw. Each call degrades to an
	 * empty value on error, so a box without Wi-Fi, WAN or DHCP still renders.
	 */
	async load(polling = false, { bandwidth = true, slow = false } = {}) {
		// Devices reads interface counters and does not display per-client rates.
		/* the bridge tables go out with the first batch, for the bridges seen last time */
		const guess = memo('bridges') || [ 'br-lan' ];
		const fdbCache = {};
		const fdbGuess = quiet(this.loadFdb(guess, fdbCache), {});
		const [ trafficOk, clientidOk ] = await Promise.all([ hasModule('cortex.nlbw'), hasClientid() ]);
		/* the client list carries the collector's nlbwmon rates */
		const identP = clientidOk ? loadIdent(polling) : Promise.resolve(null);
		const devicesP = this.netDevices();

		return Promise.all([
			snapshotField('board', callBoard, polling, {}),
			slow ? snapshotField('info', callInfo, polling, {}, 15000) : this.info(),
			slow ? snapshotField('ifaces', callIfaces, polling, [], 15000) : quiet(shared('ifaces', callIfaces), []),
			devicesP,
			this.wireless(polling, devicesP),
			this.hints(polling),
			this.leases(polling),
			snapshotField('ports', () => sharedField('ports', 'ports', callPorts), polling, []),
			snapshotField('netcfg', () => callUci('network'), polling, {}),
			bandwidth && trafficOk ? identP.then((ident) => this.loadNlbwState(ident, bandwidth === 'collector')) : null,
			identP
		]).then(([ board, info, ifaces, devices, { radios, wifaces }, hints, leases, ports, netcfg, nlbwInfo, ident ]) => {
			if (identCurrent(ident) && Object.prototype.hasOwnProperty.call(ident, 'device_icons')) {
				devIcons = ident.device_icons === true;
				devIconsReady = ident.fp_ok === true;
			}
			const bridges = Object.keys(devices).filter((d) => devices[d].bridge || devices[d].devtype == 'bridge');

			const same = bridges.slice().sort().join() == guess.slice().sort().join();

			if (!same) memo('bridges', bridges);

			return (same ? fdbGuess : quiet(this.loadFdb(bridges, fdbCache), {})).then((fdb) =>
				this.build({ board, info, ifaces, devices, radios, wifaces, hints, leases, ports, fdb, netcfg,
					nlbw: nlbwInfo?.map || null, nlbwState: nlbwInfo, ident,
					clientidAvailable: clientidOk }));
		});
	},

	/* The known clients, named and filtered as on the Clients page, without
	 * the radio, bridge and traffic requests of load(). */
	async knownClients() {
		const [ ifaces, devices, hints, leases, netcfg, ident ] = await Promise.all([ this.ifaces(), this.netDevices(),
			this.hints(), this.leases(), snapshotField('netcfg', () => callUci('network'), false, {}),
			hasClientid().then((ok) => ok ? fetchIdent() : null) ]);

		return this.build({ ifaces, devices, hints, leases, netcfg, ident, wifaces: [], fdb: {} }).clients;
	},

	build(d) {
		const own = {};
		const clients = {};

		Object.keys(d.devices).forEach((n) => {
			const mac = upper(d.devices[n].mac);
			if (mac) own[mac] = true;
		});

		/* Default route: the one the kernel uses (lowest metric; a WAN
		 * wins a tie over a LAN gateway kept as fallback). */
		let uplink = null;
		const wans = [];
		const cands = [];
		const relay = relayed(d.netcfg);
		/* a WAN in bridge mode has no address of its own: neither a WAN nor the uplink */
		const brw = bridgedWan(d.netcfg);

		d.ifaces.forEach((i) => {
			if (i.interface == 'loopback' || i.interface == brw?.iface)
				return;

			const cfg = (d.netcfg || {})[i.interface] || {};
			/* an interface with its own routing table (ip4table/ip6table,
			 * e.g. a fibre ISP's voice VLAN) is never the uplink: netifd
			 * lists its default route, but only traffic from its own
			 * address uses it */
			const own = (t) => !isMainTable(t);
			const routes = own(cfg.ip4table) ? [] : (i.route || []).filter((r) => r.target == '0.0.0.0' && r.mask == 0 && isMainTable(r.table));

			/* netifd does not list a static interface's gateway as a route */
			if (!routes.length && !own(cfg.ip4table) && i.up && cfg.proto == 'static' && cfg.gateway && cfg.gateway != '0.0.0.0')
				routes.push({ target: '0.0.0.0', mask: 0, nexthop: cfg.gateway, static: true });

			if (!(i['dns-server'] || []).length && cfg.dns)
				i = { ...i, 'dns-server': Array.isArray(cfg.dns) ? cfg.dns : String(cfg.dns).split(/\s+/) };

			const routes6 = own(cfg.ip6table) ? [] : (i.route || []).filter((r) => r.target == '::' && r.mask == 0 && isMainTable(r.table));
			/* a repeater's station network (or its IPv6 companion on "@net")
			 * is the LAN's own network, not a WAN */
			const rel = relay[i.interface] || relay[(/^@(.+)$/.exec(cfg.device || '') || [])[1]];
			const isWan = !rel && (/^wan|^wwan|^pppoe|^gpon|^modem/.test(i.interface) || routes.length || routes6.length);

			if (isWan && i.interface != 'lan')
				wans.push(i);

			if (i.up && (routes.length || routes6.length))
				cands.push({ iface: i, gateway: (routes[0] || routes6[0]).nexthop, v4: routes.length > 0, v6: routes6.length > 0,
					metric: +((routes[0] || routes6[0]).metric ?? i.metric ?? 0), wan: isWan && i.interface != 'lan', relay: !!rel });
		});
		/* IPv4 routes first (the dashboard's address and gateway are IPv4),
		 * then metric, then a WAN before the LAN */
		cands.sort((a, b) => (b.v4 - a.v4) || (a.metric - b.metric) || (b.wan - a.wan));
		if (cands[0]?.iface.proto == '464xlat') {
			/* CLAT only counts translated IPv4. Show the WAN carrying both families. */
			const link = d.netcfg?.[cands[0].iface.interface]?.tunlink;
			const parent = cands.find((c) => c.wan && c.v6 && c.iface.interface == link)?.iface;
			const dev = parent?.l3_device || parent?.device;
			if (dev) {
				const index = cands.findIndex((c) => c.wan && c.iface.proto != '464xlat' && (c.iface.l3_device || c.iface.device) == dev);
				if (index > 0) cands.unshift(cands.splice(index, 1)[0]);
			}
		}
		if (cands.length) {
			const c = cands[0], i = c.iface;
			/* an additional PPPoE session sits on a macvlan of the port/VLAN */
			const mv = Object.values(d.netcfg || {}).find((s) => s?.['.type'] == 'device' && s.type == 'macvlan' && s.name == i.device);
			const dev = String(mv?.ifname || i.device || '');
			const cfg = (d.netcfg || {})[i.interface] || {};
			/* a WiFi uplink: this router is a client of another WiFi network */
			const sta = (d.wifaces || []).find((w) => w.sta && w.ifname && w.ifname == (i.l3_device || dev));

			uplink = { iface: i, gateway: c.gateway, metric: c.metric,
				/* repeater: a WiFi station relayed into the LAN (cortex/repeater.js) */
				kind: c.relay ? 'repeater' : sta && c.wan ? 'wifi' : c.wan ? 'wan' : 'lan',
				wifi: sta || null,
				device: i.l3_device || dev, port: dev.split('.')[0],
				vlan: (/\.(\d+)$/.exec(dev) || [])[1] || null, proto: cfg.proto || i.proto,
				fallback: cands.slice(1).map((x) => x.iface.interface) };
		}

		/* the IPv4 subnets of the WAN interfaces: [ network, prefix length ] */
		const inNet = (a, net, bits) => bits > 0 && net != null && netOf(a, bits) === netOf(net, bits);
		const wanNets = wans.flatMap((i) => (i['ipv4-address'] || []).map((x) => [ ip2n(x.address), +x.mask ]))
			.filter(([ , bits ]) => bits >= 8 && bits < 32);

		const touch = (mac) => {
			mac = upper(mac);

			/* One device per MAC; entries without a usable MAC (incomplete
			 * neighbours, blank leases) never create a device. */
			if (!MAC.test(mac) || own[mac] || mac == '00:00:00:00:00:00' || mac == 'FF:FF:FF:FF:FF:FF')
				return null;

			return (clients[mac] ??= { mac: mac, ipaddrs: [], ip6addrs: [], wireless: null, lease: null });
		};

		/* A dotted FQDN returned by getHostHints for multiple distinct MACs
		 * is a shared wildcard reverse-DNS PTR (e.g. an ISP IPv6 prefix PTR),
		 * not a unique host name. */
		const hintFqdns = {};
		Object.keys(d.hints || {}).forEach((mac) => {
			const n = String(d.hints[mac]?.name || '').trim().toLowerCase();
			if (n.indexOf('.') > 0) (hintFqdns[n] ??= new Set()).add(upper(mac));
		});

		Object.keys(d.hints || {}).forEach((mac) => {
			const h = d.hints[mac];
			const c = touch(mac);

			if (!c) return;

			const hn = String(h.name || '').trim();
			const sharedPtr = hn.indexOf('.') > 0 && hintFqdns[hn.toLowerCase()]?.size > 1;
			if (hn && !sharedPtr) c.name = c.name || hn;
			addAddrs(c.ipaddrs, h.ipaddrs);
			addAddrs(c.ip6addrs, h.ip6addrs);
			/* A static DHCP host entry is a hint with a name and no
			   address: it says the device is known, not that it is here. */
			if ((h.ipaddrs || []).length || (h.ip6addrs || []).length)
				c.seen = true;
		});

		(d.leases.dhcp_leases || []).forEach((l) => {
			const c = touch(l.macaddr);

			if (!c) return;

			c.lease = l;
			// Don't overwrite a real hint with an Android identifier discarded below.
			if (l.hostname && !/^android[-_][a-f0-9]{16,}$/i.test(l.hostname)) c.name = l.hostname;

			if (l.ipaddr && c.ipaddrs.indexOf(l.ipaddr) < 0)
				c.ipaddrs.unshift(l.ipaddr);
		});

		(d.leases.dhcp6_leases || []).forEach((l) => {
			const c = touch(l.macaddr);

			if (!c) return;

			c.lease6 = l;
			c.name = c.name || l.hostname;
			addAddrs(c.ip6addrs, l.ip6addrs || (l.ip6addr ? [ l.ip6addr ] : []));
		});

		d.wifaces.forEach((w) => {
			w.clients.forEach((s) => {
				const c = touch(s.mac);

				if (!c) return;

				c.wireless = { iface: w, sta: s };
				c.seen = true;
			});
		});

		/* a client is the upstream gateway only when the route goes through it */
		const gw = uplink?.kind == 'lan' || uplink?.kind == 'repeater' ? uplink.gateway : null;
		const hidden = [];

		/* Match the longest prefix, including IPv6 prefixes assigned by netifd. */
		const subnets = [];
		const addressBits = (ip) => {
			const v4 = ip2n(ip);
			if (v4 != null) return v4.toString(2).padStart(32, '0');
			const v6 = v6expand(ip);
			if (!v6 || !isIp6(ip)) return '';
			return v6.split(':').map((h) => parseInt(h, 16).toString(2).padStart(16, '0')).join('');
		};
		for (const i of d.ifaces) {
			if (i.interface == 'loopback') continue;
			const dev = d.devices[(i.l3_device || i.device || '').split('.')[0]];
			const routed = dev && !dev.bridge && dev.devtype != 'bridge';
			for (const a of (i['ipv4-address'] || []).concat(i['ipv6-address'] || [], i['ipv6-prefix-assignment'] || [])) {
				const bits = addressBits(a.address);
				if (+a.mask > 0 && +a.mask <= bits.length)
					subnets.push({ name: i.interface, width: bits.length, prefix: bits.slice(0, +a.mask), routed });
			}
		}
		subnets.sort((a, b) => b.prefix.length - a.prefix.length);
		const subnetFor = (ip) => {
			const bits = addressBits(ip);
			return subnets.find((s) => s.width == bits.length && bits.startsWith(s.prefix));
		};
		const hasIPv4 = subnets.some((s) => s.width == 32);
		const idents = {};
		const fdbKnown = Object.keys(d.fdb || {}).length > 0;
		const CLIENT_GRACE = 300;
		/* last_seen is the router's epoch seconds; ident.now keeps the
		   comparison on that clock even when the browser clock differs. */
		const nowSec = Number.isFinite(+d.ident?.now) ? +d.ident.now : Date.now() / 1000;

		Object.keys(d.ident?.clients || {}).forEach((m) => idents[upper(m)] = d.ident.clients[m]);

		const list = Object.keys(clients).map((mac) => {
			const c = clients[mac];
			const port = d.fdb[mac];

			c.ip6addrs.sort((a, b) => rank6(a) - rank6(b));
			c.ip = c.ipaddrs[0] || c.ip6addrs.filter((a) => !isLinkLocal(a))[0] || c.ip6addrs[0] || '';

			/* A MAC known only by an IPv6 link-local address, with no IPv4,
			 * lease, hostname or Wi-Fi association, says nothing about which
			 * device it is: often another interface or randomised MAC of a
			 * host that is already listed. Keep it out of the device list. */
			c.llonly = !c.ipaddrs.length && !c.lease && !c.lease6 && !c.name && !c.wireless &&
				c.ip6addrs.every((a) => isLinkLocal(a));
			c.port = c.wireless ? null : port?.port;
			c.gateway = !!(gw && c.ipaddrs.indexOf(gw) >= 0);

			/* Name: alias > identified name > lease hostname > IP. The
			   backend's name already prefers the alias. */
			const id = idents[mac];
			const network = subnetFor(c.ip);

			// Don't resurrect generated Android identifiers discarded by clientid.
			if (/^android[-_][a-f0-9]{16,}$/i.test(c.name || '')) c.name = null;
			c.hostname = c.name;
			c.ident = id || null;
			const rh = d.ident?.rate_history?.[mac];
			if (Array.isArray(rh) && rh.length) c.rate_history = rh.slice(-40);
			c.name = id?.alias?.name || id?.name || c.name;
			const product = clientProduct(id, c.name);
			c.kind = c.gateway ? 'router' : CLASS_GLYPH[id?.icon] || CLASS_GLYPH[id?.class] || (id?.class_conflict ? 'generic' : product?.kind || guessKind(c.name));
			c.os = id?.os || null;
			c.model = id?.alias?.model || product?.model || id?.model || null;
			c.dev = c.gateway ? null : this.devOf(id);
			/* Local model evidence is available even with remote images disabled. */
			c.display = clientDisplay(id, c.name, product, c.ipaddrs[0] || mac);
			/* Live evidence only: Wi-Fi association, a fresh bridge FDB entry,
			   or collector activity in the last 300 s. A lease or host hint
			   alone does not mean an unplugged adapter is still here. Routed
			   clients have no L2 presence to observe, so keep a leased or
			   addressed one online rather than guess. */
			const fdbActive = !!port && !(port.age > CLIENT_GRACE);
			const seenAt = +id?.last_seen;
			const recent = seenAt > 0 && nowSec >= seenAt && nowSec - seenAt <= CLIENT_GRACE;
			const leaseValid = !!(c.lease && (c.lease.expires == null || c.lease.expires > 0));
			const addresses = c.ipaddrs.concat(c.ip6addrs.filter((a) => !isLinkLocal(a)));
			const routed = addresses.length && addresses.every((a) => {
				const subnet = subnetFor(a);
				return subnet ? subnet.routed : hasIPv4 && ip2n(a) != null;
			});
			c.online = !!(c.wireless || fdbActive || recent || (routed && (leaseValid || c.seen)));

			if (c.wireless) {
				const s = c.wireless.sta;
				c.signal = s.signal;
				c.rxrate = (s.rx?.rate || 0) * 1000;
				c.txrate = (s.tx?.rate || 0) * 1000;
				c.rxbytes = s.rx?.bytes;
				c.txbytes = s.tx?.bytes;
				c.uptime = s.connected_time;
			}
			// A remote station's FDB entry can outlive its association. Ignore
			// that transit port until the entry expires, disappears or moves.
			const last = clientUplink(mac);
			const transit = c.port && c.port === last.transit && fdbActive;
			c.stalePort = !!c.port && (!fdbActive || transit);
			c.via = c.wireless ? `${c.wireless.iface.ssid || '?'} · ${c.wireless.iface.radio.band}`
				: c.port && (!c.stalePort || last.label === '—') ? this.portLabel(c.port) : last.label;
			if (!transit && c.via !== '—') clientUplink(mac, c.via, null,
				/* only an active port proves a cable; a phone that just left WiFi still counts as online */
				c.wireless ? true : c.port && !c.stalePort ? false : last.wifi === true);

			const pdev = c.port ? d.devices[c.port]?.link : null;
			const nl = d.nlbw ? d.nlbw[mac] : null;

			c.vendor = this.vendorOf(id, mac, product);
			c.network = network ? netLabel(network.name) : null;
			c.tech = c.wireless ? c.wireless.iface.radio.band : linkSpeed(pdev?.speed);
			c.experience = this.experience(c, pdev);
			c.rx_bytes = nl ? nl.rx : null;
			c.tx_bytes = nl ? nl.tx : null;
			c.down = nl ? nl.down : null;
			c.up = nl ? nl.up : null;
			c.activity = (c.down != null) ? c.down + c.up : null;
			c.conns = nl ? nl.conns : null;

			return c;
		}).filter((c) => {
			if (c.llonly)
				hidden.push(c);

			/* Clients are the LAN's: hosts seen only on a WAN (the upstream
			 * gateway, other devices of the network the WAN is plugged into)
			 * are not listed. A wired host counts as WAN-side when every
			 * IPv4 address it has lies in a WAN interface's subnet. */
			const wanSide = !c.wireless && !c.lease && c.ipaddrs.length > 0 &&
				c.ipaddrs.every((a) => wanNets.some(([ net, bits ]) => inNet(a, net, bits)));

			/* Neither are nameless hosts that no LAN bridge has seen, such
			 * as the peer of a router-internal link (a VoLTE veth): with
			 * no lease, name, Wi-Fi association or bridge port they are
			 * not a device on the network. */
			const internal = fdbKnown && !c.wireless && !c.lease && !c.lease6 && !c.name && !d.fdb[c.mac];

			return !c.llonly && !wanSide && !internal;
		}).sort((a, b) => (b.gateway - a.gateway) || (b.online - a.online) ||
			String(a.display).localeCompare(String(b.display), undefined, { numeric: true }));

		/* Devices seen earlier in this browser session stay listed as
		   offline after they drop out of the neighbour table. */
		let seen = {};

		try { seen = JSON.parse(sessionStorage.getItem('cortex.seen')) || {}; }
		catch (e) { seen = {}; }

		list.forEach((c) => {
			if (c.online)
				seen[c.mac] = { name: c.name, ip: c.ip, kind: c.kind };
		});

		Object.keys(seen).forEach((mac) => {
			if (clients[mac])
				return;

			const o = seen[mac];
			const id = idents[mac];
			const name = id?.alias?.name || id?.name || o.name;
			const product = clientProduct(id, name);

			list.push({
				mac: mac, ipaddrs: o.ip && o.ip.indexOf(':') < 0 ? [ o.ip ] : [], ip6addrs: [], ip: o.ip || '',
				name: name, display: clientDisplay(id, name, product, o.ip || mac), kind: CLASS_GLYPH[id?.icon] || CLASS_GLYPH[id?.class] || (id?.class_conflict ? 'generic' : product?.kind || o.kind || 'generic'),
				ident: id || null, os: id?.os || null, model: id?.alias?.model || product?.model || id?.model || null, dev: this.devOf(id),
				online: false, stale: true, via: clientUplink(mac).label, vendor: this.vendorOf(id, mac, product)
			});
		});

		try { sessionStorage.setItem('cortex.seen', JSON.stringify(seen)); }
		catch (e) {}

		/* Physical ports (LAN/WAN), in a stable order. The board's role is
		 * the factory default; a port that carries an Internet interface
		 * (PPPoE, DHCP, ... on the port or a VLAN of it) is a WAN port. */
		const wanPorts = this.wanPorts(d.netcfg);
		/* Generic x86/VM images may not provide a board port map. Prefer
		 * DSA ports over their Ethernet master; never invent an uplink. */
		let physical = (d.ports || []).filter((p) => p?.device);
		if (!physical.length) {
			const names = Object.keys(d.devices);
			const dsa = names.filter((n) => /^(?:lan|wan)\d*$/.test(n));
			physical = (dsa.length ? dsa : names.filter((n) => /^(?:eth\d+|en[opsx]\w+)$/.test(n)))
				.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
				.map((device) => ({ device, role: /^wan/.test(device) ? 'wan' : 'lan' }));
		}
		const ports = physical.map((p) => {
			const dev = d.devices[p.device] || {};
			const link = dev.link || {};
			const role = wanPorts.has(p.device) ? 'wan' : p.role;

			return {
				device: p.device,
				role: role,
				label: this.portLabel(p.device, role),
				up: !!(link.carrier ?? dev.carrier),
				speed: link.speed > 0 ? link.speed : null,
				duplex: link.duplex,
				stats: dev.stats || {},
				clients: list.filter((c) => c.port == p.device)
			};
		});

		return {
			board: d.board,
			info: d.info,
			ifaces: d.ifaces,
			devices: d.devices,
			radios: d.radios,
			wifaces: d.wifaces,
			uplink: uplink,
			wans: wans,
			/* bridgedWan() and whether netifd has it up */
			bridge: brw ? Object.assign({ up: !!d.ifaces.find((i) => i.interface == brw.iface)?.up }, brw) : null,
			lan: d.ifaces.filter((i) => i.interface == 'lan')[0] || null,
			ports: ports,
			clients: list,
			llonly: hidden,
			nlbwState: d.nlbwState || (d.nlbw ? { map: d.nlbw, state: 'ok', error: '' } : null),
			identify: d.ident != null,
			clientidAvailable: d.clientidAvailable === true,
			/* raw `uci get network` (session view): port VLAN profiles, cortex/vlanui.js */
			netcfg: d.netcfg || {}
		};
	},

	/* Glyph names a client can be given, in picker order. */
	classes: Object.keys(CLASS_NAME),
	classGlyph: (cls) => CLASS_GLYPH[cls] || 'generic',
	CLASS_NAME: CLASS_NAME,
	CLASS_GROUP: CLASS_GROUP,
	KIND: KIND,
	/* a class or glyph id -> its name (Device when unknown) */
	kindName: (id) => KIND[id] || KIND.generic,

	/* A note, vendor and model (strings, '' clears them) are kept across
	   updates that omit them; vendor and model left undefined keep the
	   alias's own. */
	setAlias(mac, name, alias, note, vendor, model) {
		return hasClientid().then((ok) => {
			if (!ok) return { ok: false };

			const n = String(name || '').trim();
			const v = vendor === undefined ? alias?.vendor : vendor;
			const m = model === undefined ? alias?.model : model;

			if (!n && !alias?.icon && !alias?.class && !note && !v && !m)
				return (note === undefined ? callIdentDel(mac) : callIdentSet(mac, undefined, undefined, undefined, '', '', '')).then((r) => { invalidateIdent(); return r; });

			/* undefined keys are left out of the request */
			return callIdentSet(mac, n || undefined, alias?.icon || undefined, alias?.class || undefined, note, vendor, model)
				.then((r) => { invalidateIdent(); return r; });
		});
	},

	refreshIdent: (mac) => hasClientid().then((ok) => ok ? quiet(callIdentRefresh(mac), null) : null),
	searchDevices: (q, category, limit) => hasClientid().then((ok) => ok ? callIdentSearch(q, category, limit) : null),
	setIconOverride: (mac, selection) => hasClientid().then((ok) => ok
		? callIdentOverride(mac, selection?.dev_id ?? undefined, selection?.dev_id ? undefined : selection?.glyph)
			.then((r) => { invalidateIdent(); return r; })
		: { ok: false }),

	/* "Device pictures from Ubiquiti": opt-in, read fresh with the client list
	   on every page load (cortex-clientid missing: off). */
	deviceIconsInfo() {
		return hasClientid().then((ok) => {
			if (!ok) return null;
			if (identCache?.data && Object.prototype.hasOwnProperty.call(identCache.data, 'device_icons'))
				return identCache.data;
			if (identChecked) return null;
			return fetchIdent();
		}).then((r) => {
			if (identCurrent(r) && Object.prototype.hasOwnProperty.call(r, 'device_icons')) {
				devIcons = r.device_icons === true;
				devIconsReady = r.fp_ok === true;
			}
			return { on: devIcons, ready: devIconsReady };
		});
	},

	deviceIcons() {
		return this.deviceIconsInfo().then((info) => info.on);
	},

	canSetDeviceIcons() {
		if (clientidSetAccess != null)
			return Promise.resolve(clientidSetAccess);
		if (clientidSetAccessP)
			return clientidSetAccessP;
		return clientidSetAccessP = hasClientid().then((ok) => {
			if (!ok) return false;
			return callAccess('ubus', 'cortex.clientid', 'set_settings').then((res) => {
				const allowed = res === true || res?.access === true;
				clientidSetAccess = allowed;
				return allowed;
			}, () => false);
		}).finally(() => { clientidSetAccessP = null; });
	},

	setDeviceIcons(on) {
		const seq = ++devIconsSeq;
		return hasClientid().then((ok) => ok ? callIdentSetSet(!!on) : { device_icons: false }).then((r) => {
			if (seq !== devIconsSeq) return devIcons;
			devIcons = r?.device_icons === true;
			invalidateIdent();
			return devIcons;
		});
	},

	/* The matched device of a cortex-clientid entry: { id, vid, name, vendor } */
	devOf(id) {
		const ok = (n) => Number.isInteger(n) && n > 0;

		return id && (ok(id.dev_id) || ok(id.dev_vendor_id))
			? { id: ok(id.dev_id) ? id.dev_id : null, vid: ok(id.dev_vendor_id) ? id.dev_vendor_id : null, name: id.dev_name || null, vendor: id.dev_vendor || null }
			: null;
	},

	/* Image URLs of a client's device for a box of px CSS pixels:
	   { src, srcset } or null (no match, or device icons turned off). */
	devImage(dev, px) {
		if (!devIcons || !dev || !(dev.id || dev.vid))
			return null;

		const pick = (n) => FP_SIZES.filter((s) => s >= n)[0] || FP_SIZES[FP_SIZES.length - 1];
		const url = (n) => dev.id ? `${FP_BASE}${dev.id}_${n}x${n}.png` : `${FP_BASE}vendors/${dev.vid}_${n}x${n}.png`;
		const a = pick(px), b = pick(px * 2);

		return { src: url(a), srcset: b != a ? `${url(a)} 1x, ${url(b)} 2x` : null };
	},

	/* Ports an upstream interface sits on: any interface but the LAN and
	 * loopback with an upstream protocol, on the port itself, a dotted
	 * VLAN (lan4.100), an 802.1q device section on the port, or a macvlan
	 * (an additional PPPoE session) on either. */
	wanPorts(netcfg) {
		const cfg = netcfg || {};
		const set = new Set();
		const devOf = (name) => Object.values(cfg).find((s) => s?.['.type'] == 'device' && s.name == name);

		Object.keys(cfg).forEach((n) => {
			const s = cfg[n];

			if (s?.['.type'] != 'interface' || n == 'lan' || n == 'loopback' || s.disabled == '1')
				return;
			if (s.proto == 'static' && !s.gateway && !s.ip6gw && !/^wan/.test(n))
				return;
			if (![ 'pppoe', 'dhcp', 'dhcpv6', 'static', 'pppoa', 'l2tp', 'pptp' ].includes(s.proto))
				return;

			let dev = String(s.device || (Array.isArray(s.ifname) ? s.ifname[0] : s.ifname) || '');
			const vd = devOf(dev);
			if (vd && /^8021ad|^8021q|^macvlan/.test(vd.type || '') && vd.ifname)
				dev = String(vd.ifname);
			if (dev && !/^(br-|@)/.test(dev))
				set.add(dev.split('.')[0]);
		});

		return set;
	},

	netLabel: netLabel,

	/* How a port's device is shown: lan1 -> LAN 1 (as on the router's back
	 * panel), the fibre (pon0), the USB internet backup (cortex-multiwan's
	 * usbwan), the WAN port; anything else as it is. The one place for it. */
	portLabel(dev, role) {
		const d = String(dev || '');
		const m = d.match(/^(lan|wan)(\d+)$/i);

		if (m) return `${m[1].toUpperCase()} ${m[2]}`;
		if (/^pon\d*$/.test(d)) return d.toUpperCase();
		if (/^usbwan/.test(d)) return _('USB');
		if (/^wan/i.test(d) || role == 'wan') return _('WAN');

		return d;
	},

	/* bridge mode b (bridgedWan(), snap.bridge) in words: "LAN 4 ↔ Fibre (VLAN 100)" */
	bridgeText(b) {
		const lan = (b?.lan || []).map((p) => this.portLabel(p)).join(', ') || '-';

		return b?.vid ? _('%s ↔ Fibre (VLAN %s)').format(lan, b.vid) : _('%s ↔ Fibre (all VLANs)').format(lan);
	},

	/* The device whose counters represent "internet" traffic. */
	trafficDevice(snap) {
		const w = snap.uplink?.kind != 'lan' && snap.uplink?.iface || snap.wans.filter((i) => i.up)[0] || (snap.uplink && snap.uplink.iface);

		if (w)
			return { name: w.l3_device || w.device, label: netLabel(w.interface) };

		if (snap.lan)
			return { name: snap.lan.l3_device || snap.lan.device, label: 'LAN' };

		return null;
	},

	vendorOf(id, mac, product) {
		const local = id?.private_mac || (parseInt(String(mac).slice(0, 2), 16) & 2);
		if (id?.identity_conflict && !id.alias?.vendor) return local ? _('Private') : null;
		const vendor = !local || id?.vendor_source === 'fingerprint' ? id?.vendor : null;
		return id?.alias?.vendor || product?.maker || (id?.dev_match === 'model' && id.dev_vendor) ||
			vendor || (local ? _('Private') : null);
	},

	/*
	 * A heuristic, not a measurement: wired clients on a full-duplex port
	 * are Excellent; Wi-Fi clients are graded by signal.
	 */
	experience(c, link) {
		if (c.wireless) {
			return signalLevel(c.signal)?.word ?? null;
		}

		if (link && link.carrier !== false && link.speed > 0)
			return link.duplex == 'half' ? _('Fair') : _('Excellent');

		return null;
	},

	/* Icons come from the theme sprite (luci-theme-cortex is a dependency). */
	icon(name, cls) {
		const svg = document.createElementNS(SVG_NS, 'svg');
		const use = document.createElementNS(SVG_NS, 'use');
		const base = L.env.resource.replace(/\/resources\/?$/, '/easywrt');

		svg.setAttribute('class', cls || 'cx-icon');
		svg.setAttribute('aria-hidden', 'true');
		const key = /^[idp]-/.test(name) ? name : `i-${name}`;
		const inline = document.getElementById(key);
		const sprite = inline?.namespaceURI === SVG_NS && inline.localName === 'symbol'
			? '' : `${base}/${key[0] == 'p' ? 'devices' : 'icons'}.svg?v=${L.env.resource_version || 0}`;
		use.setAttribute('href', `${sprite}#${key}`);
		svg.appendChild(use);

		return svg;
	},

	/* The picture of a device kind (devices.svg), or null. c (vendor, model,
	   names) and brand (a brands.path key) pick a closer one: a phone back
	   by brand, a MacBook, a robot vacuum. */
	artName(kind, c, brand) {
		let n = DEVICE_ART[kind];
		if (!n) return null;
		const id = c?.ident || {};
		const text = [ brand, c?.vendor, c?.model, id.model, id.alias?.model, id.icon, c?.name, c?.hostname ]
			.filter((s) => typeof s == 'string').join(' ').toLowerCase().replace(/[^a-z0-9]+/g, ' ');
		const apple = brand == 'apple';
		if (n == 'phone') return (ART_PHONE.find((r) => r[0].test(brand || text)) || [])[1] || (brand ? 'phone-back' : 'phone');
		if (n == 'tablet' && !/\b(kindle|kobo|e ?reader)\b/.test(text)) return apple ? 'ipad' : brand ? 'tablet-back' : 'tablet';
		if (n == 'laptop') return apple ? 'macbook' : brand ? 'laptop-lid' : /windows/i.test(c?.os || '') ? 'laptop-windows' : 'laptop';
		if (n == 'streaming' && apple) return 'appletv';
		if (n == 'speaker' && apple) return 'homepod';
		const w = ART_WORDS.find((r) => r[0].test(text) && (n == 'unknown' || n == 'iot' || (r[2] ? r[2].split(' ').includes(n) : ART_HOME.split(' ').includes(n))));
		return w ? w[1] : n;
	},

	/* A brand mark (brands.path) drawn on picture n, as a nested <svg> to
	   add to the picture's <svg>; null where n carries no mark. */
	artMark(n, mark) {
		const a = ART_MARK[n];
		if (!a || !mark?.d) return null;
		const s = a[2] * (WIDE_MARK.test(mark.key) ? 1.8 : 1);
		const svg = svgEl('svg', { viewBox: '0 0 40 40', width: '100%', height: '100%' });
		const g = svgEl('g', { transform: `translate(${a[0] - s / 2} ${a[1] - s / 2}) scale(${s / (mark.box || 24)})`, fill: a[3], stroke: 'none' });
		mark.d.forEach((d) => g.appendChild(svgEl('path', { d })));
		svg.appendChild(g);
		return svg;
	},

	/* Picture n (artName) with mark (brands.path) on it where it has a place for one. */
	deviceArt(n, mark, cls) {
		if (!n) return null;
		const svg = this.icon(`p-${n}`, `${cls || 'cx-icon u-glyph'} u-art`);
		const m = this.artMark(n, mark);
		if (m) svg.appendChild(m);
		return svg;
	},

	/* The views' stylesheet; resolves once it has loaded, so views do not
	   flash unstyled. */
	useStyles() {
		/* Another theme is active: use the light fallback tokens. */
		if (!document.querySelector('link[data-cortex-app]') && !getComputedStyle(document.documentElement).getPropertyValue('--u-blue'))
			document.body.classList.add('u-fallback');

		return loadCss('app');
	},

	loadCss: loadCss,

	/* a separate scale from SIGNAL_TIERS on purpose: four bars, not words */
	signalBars(dbm) {
		const q = (dbm == null) ? 0 : (dbm >= -55 ? 4 : dbm >= -65 ? 3 : dbm >= -73 ? 2 : dbm >= -82 ? 1 : 0);

		return E('span', { 'class': `cx-bars q${q}`, 'title': (dbm != null) ? `${dbm} dBm` : '' }, [
			E('i'), E('i'), E('i'), E('i')
		]);
	}
});
