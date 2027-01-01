'use strict';
const fs = require('fs'), path = require('path'), test = require('node:test'), assert = require('node:assert');
const { JSDOM } = require('jsdom');
const root = path.join(__dirname, '..', 'overlay/www/luci-static/resources');

function loadData() {
	const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/cortex/devices' });
	const { window } = dom, { document } = window;
	let now = 0;
	class FakeDate extends Date {
		constructor(...a) { super(...(a.length ? a : [ now ])); }
		static now() { return now; }
	}
	const calls = [];
	const devices = {
		wlan0: { wireless: true, up: true }, wlan1: { wireless: true, up: true },
		wlan2: { wireless: true, up: true }, wlan3: { wireless: true, up: true },
		eth0: { up: true }
	};
	const makeWireless = () => ({
		radio0: { up: true, config: { channel: '6' }, iwinfo: { txpower: 20, channel: 6, hwmodes_text: '802.11n', htmodes: [ 'HT20' ] }, interfaces: [
			{ section: 'r0a', ifname: 'wlan0', config: { ssid: 'LAN', mode: 'ap', network: [ 'lan' ] }, iwinfo: { ssid: 'LAN', mode: 'Master', channel: 6, frequency: 2437, txpower: 18, hwmodes_text: '802.11n' } },
			{ section: 'r0b', ifname: 'wlan1', config: { mode: 'ap', network: [ 'guest' ] }, iwinfo: { ssid: 'Guest', mode: 'Master', channel: 6, frequency: 2437, txpower: 18, hwmodes_text: '802.11n' } }
		] },
		radio1: { up: true, config: { channel: '36' }, iwinfo: { txpower: 20, channel: 36, hwmodes_text: '802.11ac', htmodes: [ 'VHT80' ] }, interfaces: [
			{ section: 'r1a', ifname: 'wlan2', config: { ssid: 'LAN-5G', mode: 'ap', network: [ 'lan' ] }, iwinfo: { ssid: 'LAN-5G', mode: 'Master', channel: 36, frequency: 5180, txpower: 20, hwmodes_text: '802.11ac' } },
			{ section: 'r1b', ifname: 'wlan3', config: { ssid: 'LAN-5G2', mode: 'ap', network: [ 'lan' ] }, iwinfo: { ssid: 'LAN-5G2', mode: 'Master', channel: 36, frequency: 5180, txpower: 20, hwmodes_text: '802.11ac' } }
		] }
	});
	let wireless = makeWireless();
	let wirelessError = null;
	const infoByIf = {};
	for (const r of Object.values(wireless)) for (const wi of r.interfaces) infoByIf[wi.ifname] = wi.iwinfo;
	const rpc = { declare: (spec) => async (...args) => {
		const params = {};
		(spec.params || []).forEach((p, i) => { params[p] = args[i]; });
		const m = `${spec.object}.${spec.method}`;
		calls.push({ m, params });
		if (m === 'luci-rpc.getWirelessDevices') { if (wirelessError) throw wirelessError; return JSON.parse(JSON.stringify(wireless)); }
		if (m === 'luci-rpc.getNetworkDevices') return JSON.parse(JSON.stringify(devices));
		if (m === 'iwinfo.info') return JSON.parse(JSON.stringify(infoByIf[params.device] || {}));
		if (m === 'iwinfo.assoclist') return { results: [] };
		if (m === 'network.wireless.status') return {};
		if (m === 'easywrt.wireless.status') { if (wirelessError) throw wirelessError; return {}; }
		if (m === 'system.board') return {};
		if (m === 'system.info') return {};
		if (m === 'network.interface.dump') return { interface: [] };
		if (m === 'luci-rpc.getHostHints') return {};
		if (m === 'luci-rpc.getDHCPLeases') return { dhcp_leases: [], dhcp6_leases: [] };
		if (m === 'luci.getBuiltinEthernetPorts') return { result: [] };
		if (m === 'uci.get') return { values: {} };
		if (m === 'file.list') return { entries: [] };
		if (m === 'file.read') return { data: '' };
		if (m === 'file.exec') return { code: 0, stdout: '{"columns":[],"data":[]}' };
		if (m === 'cortex.clientid.list') return { clients: {}, rates: {}, now: 0 };
		if (m === 'cortex.clientid.get_settings') return { device_icons: false };
		return {};
	} };
	const baseclass = { extend: (obj) => { const C = function () { return obj; }; Object.assign(C, obj); return C; } };
	const L = { env: { resource: '/resources', resource_version: '1' }, require: () => Promise.reject(new Error('optional')) };
	const storage = new Map();
	const ls = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) };
	Object.defineProperty(window, 'localStorage', { value: ls });
	Object.defineProperty(window, 'sessionStorage', { value: ls });
	const env = { baseclass, rpc, poll: { add() {}, remove() {}, active: () => true }, uci: {}, L, window, document, Date: FakeDate,
		_: (s) => s, localStorage: ls, sessionStorage: ls, setTimeout, clearTimeout, setInterval, clearInterval,
		requestAnimationFrame: () => 0, getComputedStyle: () => ({ getPropertyValue: () => '' }), confirm: () => false,
		Intl, Math, JSON, Object, Array, String, Number, RegExp, Promise, Set, Map, Error, isNaN, parseInt, parseFloat,
		ReadableStream: window.ReadableStream, AbortController: window.AbortController, TextDecoder: window.TextDecoder };
	const src = fs.readFileSync(path.join(root, 'cortex/data.js'), 'utf8')
		.replace(/^'require [^']+';$/gm, '')
		.replace(/^'require ([^']+) as ([^']+)';$/gm, '');
	const names = Object.keys(env), vals = Object.values(env);
	const data = Function(...names, src)(...vals);
	return { data, calls, devices, makeWireless, setWireless: (w) => { wireless = w; }, setWirelessError: (e) => { wirelessError = e; }, setNow: (t) => { now = t; }, dom,
		count: (m) => calls.filter((c) => c.m === m).length };
}

test('wireless() reuses per-interface iwinfo from getWirelessDevices', async () => {
	const h = loadData();
	const res = await h.data.wireless(false, Promise.resolve(h.devices));
	assert.equal(h.count('luci-rpc.getWirelessDevices'), 1);
	assert.equal(h.count('iwinfo.info'), 0, 'no duplicate iwinfo info');
	assert.equal(h.count('iwinfo.assoclist'), 4, 'assoclist per running interface');
	const w0 = res.wifaces.find((w) => w.ifname === 'wlan0');
	const w1 = res.wifaces.find((w) => w.ifname === 'wlan1');
	assert.equal(w0.ssid, 'LAN');
	assert.equal(w0.iwmode, 'Master');
	assert.equal(w0.radio.channel, 6);
	assert.equal(w0.radio.txpower, 18);
	assert.equal(w0.radio.hwmodes, '802.11n');
	assert.equal(w1.ssid, 'Guest', 'ssid filled from iwinfo when config omits it');
	assert.equal(w1.radio.bandId, '2g');
	h.dom.window.close();
});

test('wireless() falls back to iwinfo.info only when an interface has no iwinfo', async () => {
	const h = loadData();
	const w = h.makeWireless();
	delete w.radio0.interfaces[0].iwinfo;
	h.setWireless(w);
	// make the fallback reply distinct from the cached one
	h.calls.length = 0;
	const res = await h.data.wireless(false, Promise.resolve(h.devices));
	assert.equal(h.count('iwinfo.info'), 1, 'only the missing interface asks iwinfo.info');
	assert.equal(h.calls.find((c) => c.m === 'iwinfo.info').params.device, 'wlan0');
	assert.equal(res.wifaces.find((x) => x.ifname === 'wlan0').ssid, 'LAN');
	h.dom.window.close();
});

test('polling reuses getWirelessDevices within 30 s, keeps assoclist fresh, refetches when an interface changes up', async () => {
	const h = loadData();
	const tick = async (t) => { h.setNow(t); return h.data.wireless(true, Promise.resolve(h.devices)); };
	await tick(0);
	assert.equal(h.count('luci-rpc.getWirelessDevices'), 1);
	assert.equal(h.count('iwinfo.info'), 0);
	for (const t of [ 5000, 10000, 15000, 20000, 25000 ]) await tick(t);
	assert.equal(h.count('luci-rpc.getWirelessDevices'), 1, 'cached for 30 s of polling');
	assert.equal(h.count('iwinfo.assoclist'), 4 * 6, 'assoclist runs every tick');
	await tick(30000);
	assert.equal(h.count('luci-rpc.getWirelessDevices'), 2, 'refetched after TTL');

	// interface goes down: next tick refetches at once
	h.devices.wlan0.up = false;
	const w = h.makeWireless();
	w.radio0.interfaces = w.radio0.interfaces.filter((x) => x.ifname !== 'wlan0');
	h.setWireless(w);
	await tick(35000);
	assert.equal(h.count('luci-rpc.getWirelessDevices'), 3, 'up-set change bypasses TTL');
	const assocAfterDown = h.count('iwinfo.assoclist');
	assert.equal(assocAfterDown, 4 * 7 + 3, 'down interface gets no assoclist');

	// interface comes back up: next tick refetches again
	h.devices.wlan0.up = true;
	h.setWireless(h.makeWireless());
	await tick(40000);
	assert.equal(h.count('luci-rpc.getWirelessDevices'), 4, 'up-set change back bypasses TTL');
	assert.equal(h.count('iwinfo.assoclist'), assocAfterDown + 4);

	// non-polling load (page open / after saving Wi-Fi settings) always refetches
	h.setNow(41000);
	await h.data.wireless(false, Promise.resolve(h.devices));
	assert.equal(h.count('luci-rpc.getWirelessDevices'), 5, 'non-polling load stays fresh');
	h.dom.window.close();
});

test('a failed wireless answer is not cached', async () => {
	const h = loadData();
	h.setWirelessError(new Error('rpcd busy'));
	const failed = await h.data.wireless(true, Promise.resolve(h.devices));
	assert.equal(failed.radios.length, 0, 'failed poll falls back empty');
	h.setWirelessError(null);
	const ok = await h.data.wireless(true, Promise.resolve(h.devices));
	assert.equal(ok.radios.length, 2, 'next poll retries and gets the radios');
	assert.equal(h.count('luci-rpc.getWirelessDevices'), 2, 'failure was not cached');
	h.dom.window.close();
});
