'use strict';
'require baseclass';
'require rpc';
'require cortex.data as data';

const call = (object, method, params = [], extra = {}) => rpc.declare({ object, method, params, reject: true, ...extra });
const inventory = call('easywrt.aps', 'list');
const valid = m => /^[\da-f][02468ace](:[\da-f]{2}){5}$/i.test(m);

const BAND = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' };
// The channel ranges match devicestate.uc, for reports without a frequency.
const bandOf = (freq, ch) => freq > 0 ? (freq < 3000 ? '2g' : freq < 5930 ? '5g' : '6g')
	: ch >= 1 && ch <= 14 ? '2g' : ch >= 32 && ch <= 177 ? '5g' : null;
const inBand = (band, ch) => ch == null || (band === '2g' ? ch >= 1 && ch <= 14
	: band === '5g' ? ch >= 32 && ch <= 177
	: band === '6g' ? ch >= 1 && ch <= 233 && ((ch - 1) % 4 === 0 || ch === 2) : false);
const hasSsid = (r, ssid) => !ssid || (r.ssids || []).some(w => !w.disabled && w.ssid === ssid);

// Prefer an unambiguous active radio match and keep the band unknown when
// several candidate bands can use that channel (e.g. 2.4 GHz + 6 GHz ch 5,
// or a 6 GHz radio on Auto with no live channel).
function clientBand(radios, c) {
	if (c.band) return c.band;
	const enabled = (radios || []).filter(r => !r.disabled && r.band);
	const bySsid = enabled.filter(r => hasSsid(r, c.ssid));
	const active = bySsid.length ? bySsid : enabled.filter(r => !r.ssids?.length && c.channel != null);
	const ch = c.channel != null ? +c.channel : null;
	if (!enabled.length) return bandOf(null, ch);
	if (!active.length && ch == null) return null;
	const match = ch != null ? active.filter(r => r.channel != null ? +r.channel === ch : inBand(r.band, ch)) : active;
	const bands = [...new Set(match.map(r => r.band))];
	if (bands.length === 1) return bands[0];
	if (bands.length > 1) return null;
	const candidates = active.length ? active : enabled;
	const possible = [...new Set(candidates.filter(r => inBand(r.band, ch)).map(r => r.band))];
	return possible.length === 1 ? possible[0] : null;
}

// A radio on Auto has no configured channel. Use the live one, unless the
// band has several radios and the report cannot tell which is which.
function liveChannel(ap, r) {
	if (r.channel || r.disabled) return r.channel;
	const live = (ap.hardware?.radios || []).filter(x => x.band === BAND[r.band]);
	const same = ap.radios.filter(x => !x.disabled && x.band === r.band);
	return live.length === 1 && same.length === 1 ? live[0].channel ?? null : null;
}

async function steeringData() {
	if (typeof L == 'undefined' || !L.require) return {};
	let mod = await L.require('cortex.profiles').catch(() => null);
	if (!mod && typeof profiles != 'undefined') mod = profiles;
	return mod && typeof mod.apData == 'function' ? L.resolveDefault(mod.apData(), {}) : {};
}

function merge(saved, radios, clients, hosts) {
	const byIP = new Map(), aps = new Map(), seen = new Map(), candidates = [];
	for (const [mac, h] of Object.entries(hosts || {})) {
		if (!valid(mac)) continue;
		for (const ip of [...(h.ipaddrs || []), ...(h.ip6addrs || [])])
			byIP.set(ip, byIP.has(ip) ? null : mac.toUpperCase());
	}
	for (const ap of saved?.aps || []) {
		if (!valid(ap.mac)) continue;
		const apRadios = ap.radios && ap.radios.map(r => ({ ...r, channel: liveChannel(ap, r) }));
		aps.set(ap.mac.toUpperCase(), { ...ap, id: ap.id || ap.mac, source: ap.source || 'inventory', online: !!ap.online,
			...(apRadios && { radios: apRadios }),
			clients: ap.online ? ap.clients.map(c => ({ ...c, name: hosts?.[c.mac]?.name || c.name || c.mac,
				band: clientBand(apRadios, c) })) : [] });
	}
	for (const [key, radio] of Object.entries(radios || {})) {
		const pos = key.indexOf('#');
		if (pos < 1 || !radio) continue;
		const host = key.slice(0, pos), mac = byIP.get(host) || '', id = mac || `usteer:${host}`;
		// Never let an unverified announcement mask a failed native SSH check.
		if ([...aps.values()].some(a => a.source === 'native' && (a.mac === mac || a.address === host))) continue;
		if (!aps.has(id)) aps.set(id, { id, mac, name: hosts?.[mac]?.name || host, source: 'usteer', clients: [] });
		const ap = aps.get(id);
		ap.online = true;
		for (const [addr, links] of Object.entries(clients || {})) {
			if (!valid(addr) || links?.[key]?.connected !== true) continue;
			const m = addr.toUpperCase(), link = links[key];
			if (!ap.clients.some(c => c.mac === m)) ap.clients.push({ mac: m, name: hosts?.[m]?.name || m,
				ssid: radio.ssid, signal: link.signal, channel: radio.channel, band: bandOf(radio.freq, radio.channel) });
		}
	}
	for (const [address, mac] of byIP) {
		if (!mac || aps.has(mac) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)) continue;
		candidates.push({ mac, address, name: hosts?.[mac]?.name || '' });
	}
	// During a roam, two simultaneous reports are not proof of either parent.
	for (const ap of aps.values()) for (const c of ap.clients) {
		if (seen.has(c.mac) && seen.get(c.mac) !== ap.id) seen.set(c.mac, null);
		else seen.set(c.mac, ap.id);
	}
	const ownerByMac = new Map();
	for (const ap of aps.values()) {
		for (const m of [ ap.mac, ...(ap.mesh_macs || []), ...(ap.ports || []).map(p => p.mac) ]) {
			const u = m?.toUpperCase();
			if (u && !ownerByMac.has(u)) ownerByMac.set(u, ap.id);
		}
	}
	for (const ap of aps.values()) {
		// Keep AP sightings for topology without counting them as clients.
		ap.apPeers = ap.clients.map(c => c.mac?.toUpperCase()).filter(mac => ownerByMac.has(mac));
		ap.clients = ap.clients.filter(c => seen.get(c.mac) === ap.id && !ownerByMac.has(c.mac?.toUpperCase()));
	}
	return { aps: [...aps.values()], inventory: !!saved, ready: !!saved?.ready, candidates };
}

return baseclass.extend({
	merge,
	roams: call('easywrt.aps', 'roams'),
	prepare: call('easywrt.aps', 'prepare', ['mac', 'name', 'address', 'port', 'updates', 'chanai', 'manage']),
	upgrade: call('easywrt.aps', 'upgrade', ['mac', 'current', 'target']),
	confirm: call('easywrt.aps', 'confirm', ['mac']),
	revoke: call('easywrt.aps', 'revoke', ['mac']),
	remove: call('easywrt.aps', 'remove', ['mac']),
	ping: call('easywrt.aps', 'ping', ['mac']),
	log: call('easywrt.aps', 'log', ['mac']),
	reboot: call('easywrt.aps', 'reboot', ['mac', 'confirm']),
	backup: call('easywrt.aps', 'backup', ['mac']),
	backups: call('easywrt.aps', 'backups', ['mac']),
	rollback: call('easywrt.aps', 'rollback', ['mac', 'ts', 'confirm']),
	kickClient: call('easywrt.aps', 'kick_client', ['mac', 'client']),
	wifiList: call('easywrt.aps', 'wifi_list'),
	wifiSave: call('easywrt.aps', 'wifi_save', ['id', 'name', 'ssid', 'encryption', 'key', 'network', 'bands', 'isolate', 'ieee80211k', 'bss_transition']),
	wifiRemove: call('easywrt.aps', 'wifi_remove', ['id']),
	groupsList: call('easywrt.aps', 'groups_list'),
	groupSave: call('easywrt.aps', 'group_save', ['id', 'name', 'members']),
	groupRemove: call('easywrt.aps', 'group_remove', ['id']),
	deployPreview: call('easywrt.aps', 'deploy_preview', ['defs', 'groups', 'aps']),
	deployApply: call('easywrt.aps', 'deploy_apply', ['defs', 'groups', 'aps', 'confirm']),
	deployConfirm: call('easywrt.aps', 'deploy_confirm', ['mac', 'deployment'], { nobatch: true }),
	async snapshot(polling = false, slow = false) {
		const read = (name, fn, fallback) => slow ? data.cached(name, fn, polling, fallback, 15000) : L.resolveDefault(fn(), fallback);
		const [saved, hosts, steering] = await Promise.all([
			read('aps-inventory', inventory, null),
			data.hints(polling),
			read('aps-steering', steeringData, {})
		]);
		return merge(saved, steering.radios, steering.clients, hosts);
	}
});
