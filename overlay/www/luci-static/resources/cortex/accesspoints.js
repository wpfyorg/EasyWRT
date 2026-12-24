'use strict';
'require baseclass';
'require rpc';

const call = (object, method, params = []) => rpc.declare({ object, method, params, reject: true });
const inventory = call('easywrt.aps', 'list');
const hints = call('luci-rpc', 'getHostHints');
const valid = m => /^[\da-f][02468ace](:[\da-f]{2}){5}$/i.test(m);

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
		aps.set(ap.mac, { ...ap, id: ap.id || ap.mac, source: ap.source || 'inventory', online: !!ap.online,
			clients: ap.online ? ap.clients.map(c => ({ ...c, name: hosts?.[c.mac]?.name || c.name || c.mac })) : [] });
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
				ssid: radio.ssid, signal: link.signal, channel: radio.channel });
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
	for (const ap of aps.values()) ap.clients = ap.clients.filter(c => seen.get(c.mac) === ap.id && !aps.has(c.mac));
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
	wifiList: call('easywrt.aps', 'wifi_list'),
	wifiSave: call('easywrt.aps', 'wifi_save', ['id', 'name', 'ssid', 'encryption', 'key', 'network', 'bands']),
	wifiRemove: call('easywrt.aps', 'wifi_remove', ['id']),
	groupsList: call('easywrt.aps', 'groups_list'),
	groupSave: call('easywrt.aps', 'group_save', ['id', 'name', 'members']),
	groupRemove: call('easywrt.aps', 'group_remove', ['id']),
	deployPreview: call('easywrt.aps', 'deploy_preview', ['defs', 'groups', 'aps']),
	deployApply: call('easywrt.aps', 'deploy_apply', ['defs', 'groups', 'aps', 'confirm']),
	async snapshot() {
		const optional = fn => L.resolveDefault(fn(), null);
		const [saved, hosts] = await Promise.all([inventory, hints].map(optional));
		const steering = await L.resolveDefault(steeringData(), {});
		return merge(saved, steering.radios, steering.clients, hosts);
	}
});
