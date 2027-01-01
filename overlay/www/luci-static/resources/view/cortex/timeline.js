'use strict';
'require view';
'require rpc';
'require dom';
'require ui';
'require cortex.data as data';
'require cortex.ui as cui';

/*
 * Cortex timeline: device, Wi-Fi, Internet, VPN, system and port events,
 * newest day first, earlier days below. The side column filters by event
 * type and device; the main column shows an hour ruler and the event list.
 * Moving the ruler's marker scrolls the list to that time, and scrolling
 * the list moves the marker. With recorded history, the devices as they
 * were at the marker can be listed. Licensed under the Apache License 2.0.
 */

const callEvents = rpc.declare({ object: 'easywrt.timeline', method: 'events', expect: { '': {} } });
const callEventRange = rpc.declare({ object: 'easywrt.timeline', method: 'events', params: [ 'from', 'to' ], expect: { '': {} } });
const callState = rpc.declare({ object: 'easywrt.timeline', method: 'state', params: [ 'time' ], expect: { '': {} } });
const callChanges = rpc.declare({ object: 'easywrt.timeline', method: 'changes', params: [ 'from', 'to', 'version' ], expect: { '': {} } });
const callAnalytics = rpc.declare({ object: 'easywrt.analytics', method: 'status', expect: { '': {} } });
const callHistory = rpc.declare({ object: 'easywrt.cloud', method: 'history_status', expect: { '': {} } });

/* Recorded device changes: label, tone, chip icon, category. */
const CHANGE = {
	online: [ _('Online'), 'ok', 'power', 'device' ],
	offline: [ _('Offline'), 'warn', 'power', 'device' ],
	roamed: [ _('Roamed'), 'info', 'arrow-down-up', 'wifi' ],
	band: [ _('Band changed'), 'info', 'radio-tower', 'wifi' ],
	ip: [ _('IP changed'), 'muted', 'network', 'device' ],
	ap_offline: [ _('Stopped reporting'), 'warn', 'router', 'device' ],
	ap_online: [ _('Reporting again'), 'ok', 'router', 'device' ]
};
const TONE_RANK = { warn: 0, info: 1, ok: 2, muted: 3 };

const CATS = [
	[ 'device', _('Devices') ],
	[ 'wifi', _('Wi-Fi & mesh') ],
	[ 'internet', _('Internet') ],
	[ 'vpn', _('VPN & routing') ],
	[ 'system', _('System & services') ],
	[ 'port', _('Ethernet ports') ]
];

const CAT_ICON = { device: 'monitor-smartphone', wifi: 'wifi', internet: 'globe', vpn: 'lock', system: 'settings', port: 'ethernet-port' };

const pad = (n) => String(n).padStart(2, '0');
const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDateKey = (s) => {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
	if (!m) return null;
	const d = new Date(+m[1], +m[2] - 1, +m[3]);
	return Number.isNaN(d.getTime()) ? null : d;
};
const shiftDate = (key, days) => {
	const d = parseDateKey(key) || new Date();
	d.setDate(d.getDate() + days);
	return dateKey(d);
};
const dateShort = (key) => {
	const d = parseDateKey(key);
	if (!d) return key;
	try {
		return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }).format(d);
	} catch {
		return key;
	}
};
const timeOf = (sec) => {
	const d = new Date(sec * 1000);
	try {
		return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
	} catch {
		return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
	}
};
const eventDay = (sec) => dateKey(new Date(sec * 1000));
const dayStart = (key) => Math.floor((parseDateKey(key) || new Date()).getTime() / 1000);
const dayEnd = (key) => dayStart(shiftDate(key, 1)) - 1;
const nowSec = () => Math.floor(Date.now() / 1000);
const clockOf = (sec) => {
	const d = new Date(sec * 1000);
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const bandOf = (v) => /^wired$/i.test(cleanText(v)) ? '' : cleanText(v);
const nameOf = (v) => cleanText(v && typeof v === 'object' ? v.name || v.id : v);

function cleanText(v) {
	return v == null ? '' : String(v).trim();
}

function sanitize(reply) {
	const list = Array.isArray(reply?.events) ? reply.events : [];
	const events = [];

	for (const raw of list) {
		if (!raw || typeof raw !== 'object') continue;
		let time = Number(raw.time);
		if (!Number.isFinite(time) || time <= 0) continue;
		if (time > 1e12) time = time / 1000;
		const category = CATS.some(([ id ]) => id === raw.category) ? raw.category : 'system';
		const device = cleanText(raw.device);
		const action = cleanText(raw.action);
		if (!device && !action) continue;
		events.push({
			time,
			category,
			device,
			action,
			detail: cleanText(raw.detail),
			signal: cleanText(raw.signal),
			source: cleanText(raw.source)
		});
	}

	events.sort((a, b) => b.time - a.time);

	return { events, persistent: reply?.persistent === true, truncated: reply?.truncated === true };
}

/* Recorded changes as timeline events, so filters and device lists apply. */
function changeEvents(reply) {
	const items = Array.isArray(reply?.items) ? reply.items : [];
	const events = [];

	for (const raw of items) {
		const spec = raw && CHANGE[raw.kind];
		const time = Number(raw?.time);
		const mac = cleanText(raw?.mac).toUpperCase();
		if (!spec || !Number.isFinite(time) || time <= 0 || !mac) continue;
		const where = [ cleanText(raw.ssid), bandOf(raw.band) ].filter(Boolean).join(' ');
		const uplink = nameOf(raw.uplink);
		const ap = raw.kind.startsWith('ap_');
		let detail = ap ? _('Access Point') : where || uplink;
		if (raw.kind === 'roamed' && nameOf(raw.from) && nameOf(raw.to)) detail = `${nameOf(raw.from)} → ${nameOf(raw.to)}`;
		if (raw.kind === 'ip') detail = nameOf(raw.from) && nameOf(raw.to) ? `${nameOf(raw.from)} → ${nameOf(raw.to)}` : cleanText(raw.ip);
		const roamFrom = raw.kind === 'roamed' ? nameOf(raw.from) : '';
		const roamTo = raw.kind === 'roamed' ? nameOf(raw.to) : '';
		const session = Number(raw.session);
		const meta = [
			detail.indexOf(uplink) < 0 ? uplink : '',
			raw.kind === 'offline' && session > 0 ? _('Online for %s').format(data.fmtDuration(session)) : '',
			raw.kind !== 'ip' ? cleanText(raw.ip) : ''
		].filter(Boolean).join(' · ');
		events.push({
			time, kind: raw.kind, category: spec[3], device: mac, name: cleanText(raw.name), action: spec[0], tone: spec[1], chip: spec[2],
			detail, meta, signal: raw.signal == null ? '' : cleanText(raw.signal), source: '', change: true, ap,
			roamFrom, roamTo, network: raw.kind === 'roamed' ? cleanText(raw.ssid) : ''
		});
	}

	return events;
}

function signalTone(value) {
	const n = Number(cleanText(value));
	if (!cleanText(value) || !Number.isFinite(n)) return '';
	return n >= -65 ? 'good' : n >= -75 ? 'fair' : 'weak';
}

function fmtSignal(value) {
	const s = cleanText(value);
	if (!s) return '';
	if (/^-?\d+(\.\d+)?$/.test(s)) return `${s.replace('-', '−')} dBm`;
	return s;
}

function toneOf(event) {
	if (event.tone) return event.tone;
	const action = String(event.action || '').toLowerCase();
	if (/disconnect|\bdown\b|no response|fail|lost|error|offline|unreachable|unavailable/.test(action)) return 'warn';
	if (/roam|switch|handover|moved/.test(action)) return 'info';
	if (/connect|link up|joined|restored|recovered|online|started|assigned|obtained|delegated/.test(action)) return 'ok';
	return 'muted';
}

// The log RPC sorts equal timestamps alphabetically, not in handshake order.
const STEP = { Disconnected: 1, Authenticated: 2, Associated: 3, Connected: 4, Roamed: 5,
	'Address requested': 6, 'Address offered': 7, 'Address assigned': 8 };
const STEP_ICON = {
	'Authentication failed': 'circle-x', 'VPN down': 'lock',
	Disconnected: 'wifi-off', Authenticated: 'key-round', Associated: 'plug', Connected: 'wifi', Roamed: 'arrow-down-up',
	'Address requested': 'arrow-up', 'Address offered': 'arrow-down', 'Address assigned': 'circle-check'
};
// Match a roam to the previous disconnect before attaching its simultaneous band change.
const stepOf = e => e.kind === 'band' ? 10 : e.change ? 9 : Object.hasOwn(STEP, e.action) ? STEP[e.action] : 0;
const hasCategory = (e, id) => e.category === id || e.steps?.some(step => step.category === id);

function connectionRows(events) {
	const rows = [], pending = new Map(), retries = new Map();
	// DHCP retries back off far past the short Wi-Fi handshake window.
	function repeat(repeats, key, steps) {
		const last = steps[steps.length - 1];
		let row = repeats.get(key);
		if (!row || row.detail !== last.detail || last.time - row.steps[0].time > 180 ||
			steps[0].time - row.time > 65) {
			repeats.set(key, row = { ...last, steps: [], attempts: 0 });
			rows.push(row);
		}
		row.steps.push(...steps);
		row.time = last.time;
		row.attempts += steps.filter(e => e.action === 'Address offered').length;
		if (row.attempts < 2) return;
		const start = timeOf(row.steps[0].time), end = timeOf(row.time);
		row.meta = _('%d attempts').format(row.attempts) + (start !== end ? ` · ${start}–${end}` : '');
		Object.assign(row, { action: _('DHCP retries'), tone: 'warn' });
	}
	function finish(group) {
		const { steps, change, connected, roam, down } = group;
		const last = steps[steps.length - 1];
		if (group.failed && steps.length > 1) {
			rows.push({ ...last, steps, meta: _('%d attempts').format(steps.length) });
			return;
		}
		if (group.lease) {
			const mac = last.device.toUpperCase();
			const requested = steps.some(e => e.action === 'Address requested');
			const offered = steps.some(e => e.action === 'Address offered' && e.detail === last.detail);
			if (requested && last.detail && last.action === 'Address offered') return repeat(retries, mac, steps);
			retries.delete(mac);
			if (requested && group.assigned && last.detail) {
				if (offered) return rows.push({ ...last, steps });
				if (steps.length === 2 && steps[0].detail === last.detail)
					return rows.push({ ...last, steps, action: _('Address renewed'), tone: 'ok' });
			}
			return rows.push(...steps);
		}
		const anchor = change || roam || connected || down;
		if (!anchor || steps.length === 1) return rows.push(...steps);
		// An unsuccessful attempt is not part of the preceding disconnect.
		if (anchor === down) {
			const end = steps.findIndex(e => e.action !== 'Disconnected');
			if (end >= 0) rows.push(...steps.splice(end));
			if (steps.length === 1) return rows.push(down);
		}
		const row = { ...anchor, steps };
		if (connected && !roam && (!change || change.kind === 'online')) {
			row.action = down ? _('Reconnected') : _('Connected');
			row.kind = 'online';
		}
		row.signal ||= steps.find(e => e.signal && e.action !== 'Disconnected')?.signal;
		row.detail ||= connected?.detail || steps.find(e => e.category === 'wifi' && e.detail)?.detail;
		rows.push(row);
	}

	for (const e of events.sort((a, b) => a.time - b.time || stepOf(a) - stepOf(b))) {
		if (e.category === 'vpn' && e.device) {
			rows.push(e);
			continue;
		}
		if (e.ap || !['wifi', 'device'].includes(e.category) || !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(e.device)) {
			rows.push(e);
			continue;
		}
		const mac = e.device.toUpperCase();
		let group = pending.get(mac);
		const dhcp = !e.change && stepOf(e) >= STEP['Address requested'];
		const recorded = ['online', 'offline', 'roamed', 'band'].includes(e.kind);
		const failed = e.action === 'Authentication failed';
		const routine = failed || (e.change ? recorded : stepOf(e) > 0);
		if (group) {
			const { steps, down, connected, roam, change, joining, assigned } = group;
			// Keep the existing 60s tolerance only for delayed history samples.
			const matches = recorded && !change && (e.kind === 'offline' ? down && !joining && !connected && !roam : connected || roam);
			// One AP transition can produce both changes in the same snapshot.
			if (change?.kind === 'roamed' && change.time === e.time && e.kind === 'band') {
				steps.push(e);
				continue;
			}
			const leaving = down && !change && e.kind === 'roamed';
			const boundary = !routine || e.time - steps[0].time > (matches ? 60 : 10) ||
				(failed !== group.failed || (failed && steps[0].detail !== e.detail)) ||
				(group.lease && (!dhcp || (e.detail && group.address && group.address !== e.detail))) ||
				(recorded && !matches && !leaving && !(joining && !change && e.kind !== 'offline')) ||
				(change?.kind === 'offline' && e.action !== 'Disconnected') ||
				(dhcp && (assigned || (!group.lease && !connected && !roam && !joining))) ||
				(!recorded && !dhcp && group.dhcp) ||
				(e.action === 'Disconnected' && (joining || connected || roam || (change && change.kind !== 'offline'))) ||
				(e.action === 'Connected' && connected) || (!recorded && e.action === 'Roamed' && roam);
			if (boundary) {
				finish(group);
				pending.delete(mac);
				group = null;
			}
		}
		// A radio disconnect can occur between DHCP retries; a new join or ACK ends them.
		if ((!dhcp && e.action !== 'Disconnected') || e.action === 'Address assigned') retries.delete(mac);
		if (!routine || (dhcp && !group && e.action === 'Address assigned')) {
			rows.push(e);
			continue;
		}
		if (!group) pending.set(mac, group = { steps: [], failed, lease: dhcp });
		group.steps.push(e);
		if (failed) continue;
		if (recorded) group.change = e;
		else if (e.action === 'Disconnected') group.down = e;
		else if (e.action === 'Connected') group.connected = e;
		else if (e.action === 'Roamed') group.roam = e;
		else if (dhcp) {
			group.dhcp = true;
			group.address ||= e.detail;
			group.assigned = e.action === 'Address assigned';
		} else group.joining = true;
	}
	pending.forEach(finish);
	// A single attempt keeps its original rows.
	return rows.flatMap(r => r.attempts === 1 ? r.steps : r).sort((a, b) => b.time - a.time);
}

const PRESENCE_ON = new Set([ 'Reporting again', 'Connected', 'Reconnected', 'Online' ]);
const PRESENCE_OFF = new Set([ 'Stopped reporting', 'Disconnected', 'Offline' ]);
const eventKeyOf = (e) => [ e.time, e.category, e.device, e.action, e.detail ].join('|');

// Recorded changes carry translated actions, so their kind decides.
const isRoam = (row) => row.kind ? row.kind === 'roamed' : row.action === 'Roamed';

function presenceKind(row) {
	if (!row || row.folded) return '';
	if (row.kind) return /^(ap_)?online$/.test(row.kind) ? 'on' : /^(ap_)?offline$/.test(row.kind) ? 'off' : '';
	if (PRESENCE_ON.has(row.action)) return 'on';
	if (PRESENCE_OFF.has(row.action)) return 'off';
	return '';
}

function foldChip(row) {
	if (row.chip) return row.chip;
	if (STEP_ICON[row.action]) return STEP_ICON[row.action];
	if (row.category === 'vpn') return 'lock';
	if (row.category === 'port') return 'ethernet-port';
	if (row.category === 'system') return 'settings';
	return presenceKind(row) === 'on' ? 'wifi' : 'wifi-off';
}
const foldStep = (row) => row.chip ? row : { ...row, chip: foldChip(row) };
const foldSteps = (items) => items.flatMap(row => Array.isArray(row.steps) && row.steps.length ? row.steps : [ row ])
	.map(foldStep).sort((a, b) => a.time - b.time || stepOf(a) - stepOf(b));

const changeCount = (n) => n === 1 ? _('1 change') : _('%d changes').format(n);
const groupCount = (n) => n === 1 ? _('1 group') : _('%d groups').format(n);
const rangeText = (start, end) => `${timeOf(start)}–${timeOf(end)}`;
// A group can be hours old, so say how it ended, not what is true now.
// A silent access point may still be running, so never call it offline.
const presenceState = (row) => presenceKind(row) === 'on'
	? row.ap ? _('ended reporting') : _('ended online')
	: row.ap ? _('ended silent') : _('ended offline');

/* Replace each cluster's rows by its one summary row, in place. */
function mergeClusters(rows, marked) {
	if (!marked.size) return rows;
	const out = [];
	for (const row of rows) {
		const cluster = marked.get(row);
		if (!cluster) { out.push(row); continue; }
		if (!cluster.done) { cluster.done = true; out.push(cluster.row); }
	}
	return out;
}

const OUTAGE_UP = {
	vpn: [ 'VPN up', 'VPN link up', 'VPN restarted' ],
	service: [ 'Service started', 'Service recovered', 'Service restarted' ]
};

function outageKind(row) {
	if (!row || !cleanText(row.device)) return '';
	if (row.action === 'VPN down') return 'vpn';
	if (row.category === 'system' && [ 'Service failed', 'Service unresponsive' ].includes(row.action)) return 'service';
	return '';
}

/* One outage per VPN or service until it recovers, or until the day ends. */
function foldOutages(rows) {
	const sorted = rows.slice().sort((a, b) => a.time - b.time);
	const open = new Map();
	const clusters = [];
	const close = (key) => {
		const cluster = open.get(key);
		if (cluster) { open.delete(key); clusters.push(cluster); }
	};
	for (const row of sorted) {
		const kind = outageKind(row);
		if (kind) {
			const key = kind + ':' + cleanText(row.device).toUpperCase();
			let cluster = open.get(key);
			if (!cluster || eventDay(cluster.start.time) !== eventDay(row.time)) {
				close(key);
				cluster = { kind, items: [], start: row };
				open.set(key, cluster);
			}
			cluster.items.push(row);
			continue;
		}
		const device = cleanText(row.device).toUpperCase();
		for (const id of Object.keys(OUTAGE_UP)) {
			const key = id + ':' + device;
			const cluster = open.get(key);
			if (cluster && OUTAGE_UP[id].includes(row.action) && eventDay(cluster.start.time) === eventDay(row.time)) {
				cluster.items.push(row);
				close(key);
			}
		}
	}
	for (const key of Array.from(open.keys())) close(key);
	const marked = new Map();
	for (const cluster of clusters) {
		const { items, kind } = cluster;
		const downs = items.filter(outageKind);
		const recovery = items.find((item) => !outageKind(item));
		if (items.length === 1 && !recovery) continue;
		const first = items[0], last = items[items.length - 1];
		const ended = !!recovery;
		const row = {
			...last,
			action: kind === 'vpn' ? ended ? _('VPN was down') : _('VPN down') : ended ? _('Service was down') : _('Service down'),
			tone: 'warn',
			chip: kind === 'vpn' ? 'lock' : 'settings',
			detail: ended ? rangeText(first.time, recovery.time) : _('Since %s').format(timeOf(first.time)),
			meta: [ ended ? _('Lasted %s').format(data.fmtDuration(recovery.time - first.time)) : '',
				downs.length > 1 ? _('%d occurrences').format(downs.length) : '' ].filter(Boolean).join(' · '),
			signal: recovery?.signal || last.signal || '',
			source: first.source || '',
			steps: foldSteps(items),
			folded: 'outage',
			time: last.time
		};
		const entry = { items, row };
		for (const item of items) marked.set(item, entry);
	}
	return mergeClusters(rows, marked);
}

function relatedDisconnect(off, roam) {
	const detail = cleanText(off.detail).toLowerCase();
	if (!detail) return false;
	const parts = cleanText(roam.detail).split('→').map((part) => cleanText(part).toLowerCase());
	const names = [ roam.roamFrom, roam.roamTo, roam.network, ...parts ]
		.map((name) => cleanText(name).toLowerCase()).filter(Boolean);
	return names.some((name) => detail === name || detail.startsWith(name + ' ') ||
		detail.endsWith(' ' + name) || detail.includes(' ' + name + ' '));
}

/* A roam and the disconnect that came with it are one move, not two rows. */
function foldRoams(rows) {
	const byDevice = new Map();
	for (const row of rows) {
		if (!row.device || (!isRoam(row) && row.action !== 'Disconnected')) continue;
		const key = cleanText(row.device).toUpperCase();
		const list = byDevice.get(key) || [];
		list.push(row);
		byDevice.set(key, list);
	}
	const marked = new Map();
	for (const list of byDevice.values()) {
		list.sort((a, b) => a.time - b.time);
		const used = new Set();
		for (const roam of list) {
			if (!isRoam(roam)) continue;
			let match = null, best = Infinity;
			for (const other of list) {
				if (other.action !== 'Disconnected' || used.has(other)) continue;
				if (eventDay(other.time) !== eventDay(roam.time)) continue;
				if (!relatedDisconnect(other, roam)) continue;
				const gap = Math.abs(other.time - roam.time);
				if (gap <= 60 && gap < best) { best = gap; match = other; }
			}
			if (!match) continue;
			used.add(match);
			const items = [ match, roam ].sort((a, b) => a.time - b.time);
			const entry = { items, row: {
				...roam,
				detail: roam.detail || match.detail,
				meta: roam.meta || match.meta,
				signal: roam.signal || match.signal,
				steps: foldSteps(items),
				folded: 'roam',
				time: items[items.length - 1].time
			} };
			for (const item of items) marked.set(item, entry);
		}
	}
	return mergeClusters(rows, marked);
}

/* Offline then online within a few minutes is one short dropout. */
function foldDropouts(rows) {
	const byDevice = new Map();
	for (const row of rows) {
		if (!presenceKind(row) || !row.device) continue;
		const key = (row.ap ? 'ap:' : '') + cleanText(row.device).toUpperCase();
		const list = byDevice.get(key) || [];
		list.push(row);
		byDevice.set(key, list);
	}
	const marked = new Map();
	for (const list of byDevice.values()) {
		list.sort((a, b) => a.time - b.time);
		for (let i = 0; i + 1 < list.length; i++) {
			const off = list[i], on = list[i + 1];
			if (presenceKind(off) !== 'off' || presenceKind(on) !== 'on') continue;
			if (eventDay(off.time) !== eventDay(on.time)) continue;
			const gap = on.time - off.time;
			if (gap < 0 || gap > 300) continue;
			const mins = Math.max(1, Math.round(gap / 60));
			const items = [ off, on ];
			const entry = { items, row: {
				...on,
				action: on.ap ? _('Reporting again after %d min').format(mins)
					: mins === 1 ? _('Back online after 1 min') : _('Back online after %d min').format(mins),
				tone: 'warn',
				chip: 'power',
				detail: on.detail || off.detail || '',
				meta: rangeText(off.time, on.time),
				signal: on.signal || off.signal || '',
				source: on.source || off.source || '',
				steps: foldSteps(items),
				folded: 'dropout',
				time: on.time
			} };
			for (const item of items) marked.set(item, entry);
			i++;
		}
	}
	return mergeClusters(rows, marked);
}

/* Collapse a burst of connection changes for the same device into one row. */
function foldFlaps(rows) {
	const byDevice = new Map();
	for (const row of rows) {
		const kind = presenceKind(row);
		if (!kind || !row.device) continue;
		const key = (row.ap ? 'ap:' : '') + cleanText(row.device).toUpperCase();
		const list = byDevice.get(key) || [];
		list.push(row);
		byDevice.set(key, list);
	}
	const marked = new Map();
	for (const list of byDevice.values()) {
		list.sort((a, b) => a.time - b.time);
		let start = 0;
		for (let i = 1; i <= list.length; i++) {
			const hasNext = i < list.length;
			const gap = hasNext ? list[i].time - list[i - 1].time : Infinity;
			const day = hasNext && eventDay(list[i].time) === eventDay(list[i - 1].time);
			// Keep extending while the next change is close, up to a long evening.
			const within = hasNext && day && gap <= 3600 && list[i].time - list[start].time <= 6 * 3600;
			if (!within) {
				if (i - start >= 3) {
					const items = list.slice(start, i);
					const first = items[0], newest = items[items.length - 1];
					const cluster = { items, row: {
						...newest,
						action: newest.ap ? _('Reports keep stopping') : _('Frequent reconnects'),
						tone: 'warn',
						chip: 'triangle-alert',
						detail: rangeText(first.time, newest.time),
						signal: '',
						source: '',
						meta: `${changeCount(items.length)} · ${presenceState(newest)}`,
						steps: foldSteps(items),
						folded: 'flap'
					} };
					for (const item of items) marked.set(item, cluster);
				}
				start = i;
			}
		}
	}
	return mergeClusters(rows, marked);
}

const PORT_DOWN = new Set([ 'Link down', 'Port disabled' ]);
const PORT_UP = new Set([ 'Link up', 'Port enabled' ]);

/* Every bounce of a cable logs several lines, so show one row per port. */
function foldPorts(rows) {
	const byPort = new Map();
	for (const row of rows) {
		if (row.category !== 'port' || !row.device || !PORT_DOWN.has(row.action) && !PORT_UP.has(row.action)) continue;
		const key = cleanText(row.device).toUpperCase();
		if (!byPort.has(key)) byPort.set(key, []);
		byPort.get(key).push(row);
	}
	const marked = new Map();
	for (const list of byPort.values()) {
		list.sort((a, b) => a.time - b.time);
		let start = 0;
		for (let i = 1; i <= list.length; i++) {
			if (i < list.length && list[i].time - list[i - 1].time <= 600 &&
				eventDay(list[i].time) === eventDay(list[i - 1].time)) continue;
			const items = list.slice(start, i);
			start = i;
			if (items.length < 2) continue;
			let drops = 0, down = false;
			for (const item of items) {
				const now = PORT_DOWN.has(item.action);
				if (now && !down) drops++;
				down = now;
			}
			const first = items[0], last = items[items.length - 1];
			const speed = items.filter((item) => /bps/i.test(item.detail || '')).pop();
			const cluster = { items, row: {
				...last,
				action: drops > 1 ? _('Link dropped %d times').format(drops) : down ? _('Link down') : drops ? _('Link back up') : _('Link up'),
				tone: down || drops > 1 ? 'warn' : 'ok',
				chip: drops > 1 ? 'triangle-alert' : 'ethernet-port',
				detail: down ? '' : speed?.detail || '',
				meta: [ timeOf(first.time) !== timeOf(last.time) ? rangeText(first.time, last.time) : '',
					drops > 1 ? down ? _('ended down') : _('ended up') : '' ].filter(Boolean).join(' · '),
				source: '',
				steps: foldSteps(items),
				folded: 'port'
			} };
			for (const item of items) marked.set(item, cluster);
		}
	}
	return mergeClusters(rows, marked);
}

/* Collapse five or more devices changing the same way inside one minute.
   A silent access point is not a disconnected device, so it keeps its row. */
function foldMass(rows) {
	const out = [];
	const sorted = rows.slice().sort((a, b) => a.time - b.time);
	const clusters = [];
	for (const kind of [ 'off', 'on' ]) {
		const list = sorted.filter((row) => !row.ap && presenceKind(row) === kind && cleanText(row.device));
		let i = 0;
		while (i < list.length) {
			const start = list[i];
			const devices = new Set();
			let j = i;
			while (j < list.length && list[j].time - start.time <= 60 &&
				eventDay(list[j].time) === eventDay(start.time)) {
				devices.add(cleanText(list[j].device).toUpperCase());
				j++;
			}
			if (devices.size >= 5) {
				const items = list.slice(i, j);
				const newest = items[items.length - 1];
				clusters.push({ items, row: {
					...newest,
					name: _('Network'),
					device: '',
					action: kind === 'off' ? _('Many devices disconnected') : _('Many devices connected'),
					tone: kind === 'off' ? 'warn' : 'ok',
					detail: '',
					signal: '',
					source: '',
					meta: _('%d devices').format(devices.size),
					steps: foldSteps(items.slice().sort((a, b) => a.time - b.time)),
					folded: 'mass'
				} });
				i = j;
			} else i++;
		}
	}
	if (!clusters.length) return rows;
	const marked = new Map();
	for (const cluster of clusters)
		for (const item of cluster.items) marked.set(item, cluster);
	for (const row of rows) {
		const cluster = marked.get(row);
		if (!cluster) { out.push(row); continue; }
		if (!cluster.done) { cluster.done = true; out.push(cluster.row); }
	}
	return out;
}

function countLabel(n) {
	return n === 1 ? _('1 event') : _('%d events').format(n);
}

function dayLabel(day) {
	const today = dateKey(new Date());
	const d = parseDateKey(day);
	const prefix = day === today ? _('Today') : day === shiftDate(today, -1) ? _('Yesterday') :
		d.toLocaleDateString(undefined, { weekday: 'short' });
	return `${prefix} ${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const PIC = 'cx-icon u-glyph ew-tl-pic';

return view.extend({
	async load() {
		const today = dateKey(new Date());
		const [ , , snap, reply, changes ] = await Promise.all([
			data.useStyles(),
			data.loadCss('timeline'),
			data.load(false, { bandwidth: false }).catch(() => null),
			callEvents().catch(() => null),
			Promise.resolve().then(() => callChanges(dayStart(today), dayEnd(today), '')).catch(() => null)
		]);
		return { snap, reply, changes, today };
	},

	render(loaded) {
		const snap = loaded?.snap || {};
		this.clients = Array.isArray(snap.clients) ? snap.clients : [];
		this.ports = Array.isArray(snap.ports) ? snap.ports : [];
		this.wifaces = Array.isArray(snap.wifaces) ? snap.wifaces : [];
		this.hostname = snap.board?.hostname || '';
		this.snapAt = Date.now();
		this.events = [];
		this.eventDays = new Set();
		this.lastEventsAt = nowSec();
		this.changes = new Map();
		this.changesVersion = '';
		this.first = null;
		this.at = null;
		this.atState = null;
		this.atSeq = 0;
		this.truncated = false;
		this.persistent = false;
		this.error = false;
		this.query = '';
		this.category = null;
		this.deviceKey = null;
		this.deviceValue = '';
		this.date = dateKey(new Date());
		this.days = [ this.date ];
		this.showAt = false;
		this.atTime = null;
		this.hlKey = null;
		this.dragging = false;
		this.tapTime = null;
		this.syncUntil = 0;
		this.deviceItems = [];
		this.refreshing = false;

		if (loaded?.reply && Array.isArray(loaded.reply.events)) {
			this.applyReply(loaded.reply);
			this.lastEventsAt = Number(loaded.reply.time) || nowSec();
		} else this.error = true;
		this.applyChanges(loaded?.today, loaded?.changes);
		if (loaded?.changes?.version) this.changesVersion = loaded.changes.version;

		this.build(loaded?.reply);
		this.readHash();
		this.draw();
		this.refreshAnalytics();
		if (this.truncated) this.loadDayEvents(this.date).then(() => this.draw()).catch(() => {});

		window.addEventListener('hashchange', () => {
			if (this.readHash()) this.draw();
		});

		data.poll(() => this.refresh(), 15);

		return this.root;
	},

	applyReply(reply, merge = false) {
		const next = sanitize(reply);
		if (merge) {
			const map = new Map(this.events.map((e) => [ eventKeyOf(e), e ]));
			for (const e of next.events) map.set(eventKeyOf(e), e);
			this.events = Array.from(map.values()).sort((a, b) => b.time - a.time);
			this.persistent = next.persistent;
		} else {
			this.events = next.events;
			this.persistent = next.persistent;
			this.truncated = next.truncated;
		}
		this.error = false;
	},

	/* A missing method or a failed call keeps what is known; no first
	   timestamp means nothing is recorded. */
	applyChanges(day, reply) {
		if (!reply || reply.same === true || !Array.isArray(reply.items)) return;
		const first = reply.first == null ? NaN : Number(reply.first);
		this.first = Number.isFinite(first) && first > 0 ? first : null;
		if (day) this.changes.set(day, changeEvents(reply));
	},

	async fetchRange(from, to, merge = true) {
		let cursor = to;
		let last = null;
		for (let page = 0; page < 50; page++) {
			const reply = await Promise.resolve().then(() => callEventRange(from, cursor)).catch(() => null);
			if (!reply || !Array.isArray(reply.events)) return last ? { ...last, complete: false } : null;
			last = reply;
			this.applyReply(reply, merge);
			if (!reply.truncated || reply.oldest == null) return { ...reply, complete: true };
			const next = Number(reply.oldest) - 1;
			if (!Number.isFinite(next) || (cursor !== 0 && next >= cursor)) return { ...reply, complete: false };
			if (next < from) return { ...reply, complete: true };
			cursor = next;
		}
		return last ? { ...last, complete: false } : null;
	},

	async loadDayEvents(day) {
		if (this.eventDays.has(day)) return true;
		const reply = await this.fetchRange(dayStart(day), dayEnd(day));
		if (!reply || !reply.complete) return false;
		this.eventDays.add(day);
		if (day === this.date) this.truncated = false;
		return true;
	},

	async loadDay(day) {
		const today = dateKey(new Date());
		const jobs = [ this.loadDayEvents(day) ];
		if (this.first != null && !(this.changes.has(day) && day !== today)) {
			const from = dayStart(day);
			jobs.push(Promise.resolve().then(() => callChanges(from, Math.min(nowSec(), dayEnd(day)))).catch(() => null)
				.then((reply) => this.applyChanges(day, reply)));
		}
		await Promise.all(jobs);
	},

	/* The oldest known event or recorded change is before this day. */
	hasBefore(day) {
		const oldest = Math.min(this.first ?? Infinity, this.events.length ? this.events[this.events.length - 1].time : Infinity);
		return Number.isFinite(oldest) && shiftDate(day, -1) >= eventDay(oldest);
	},

	/* Adds the day before the last listed one to the list. */
	async moreDay() {
		const last = this.days[this.days.length - 1];
		if (this.loadingMore || !this.hasBefore(last)) return;
		const day = shiftDate(last, -1);
		this.loadingMore = true;
		this.days.push(day);
		try {
			await this.loadDay(day);
		} finally {
			this.loadingMore = false;
		}
		this.draw();
		/* Observing again reports the end of the list if it is still in view. */
		this.io?.unobserve(this.foot);
		this.io?.observe(this.foot);
	},

	/* Moves the ruler marker; null is now. scroll: bring the nearest event
	   into view and highlight it. fetch: refresh the open device list. */
	setAt(time, { scroll = true, fetch = true } = {}) {
		if (time == null) {
			this.at = null;
			this.hlKey = null;
		} else {
			const lo = dayStart(this.days[this.days.length - 1]);
			this.at = Math.round(Math.max(lo, Math.min(nowSec(), dayEnd(this.days[0]), time)));
		}
		this.drawTime();
		if (scroll) this.scrollToTime(this.at);
		if (!this.dragging) this.railToMarker();
		if (fetch) this.fetchState();
	},

	/* Devices as recorded at the marker (or now). */
	async fetchState() {
		if (!this.showAt || this.first == null) return;
		const t = this.at ?? nowSec();
		const seq = ++this.atSeq;
		const reply = await Promise.resolve().then(() => callState(t)).catch(() => null);
		if (seq !== this.atSeq || !this.showAt) return;
		this.atState = reply && Array.isArray(reply.clients) ? reply : { clients: [] };
		this.atTime = t;
		this.drawAt();
	},

	openAt() {
		this.showAt = true;
		this.atState = null;
		this.atTime = this.at ?? nowSec();
		this.drawAt();
		this.drawTime();
		if (!this.innerScroll()) {
			this.syncUntil = Date.now() + 300;
			this.atBox.scrollIntoView?.({ block: 'start' });
		}
		this.fetchState();
	},

	closeAt() {
		this.showAt = false;
		this.atSeq++;
		this.drawAt();
		this.drawTime();
	},

	/* The list scrolls inside its column on wide screens, with the page on phones. */
	innerScroll() {
		return window.getComputedStyle(this.scroller).overflowY !== 'visible';
	},

	scrollToTime(t) {
		const box = this.scroller;
		this.syncUntil = Date.now() + 300;
		if (t == null) {
			this.markRow(null);
			if (this.innerScroll()) box.scrollTop = 0;
			else window.scrollTo(0, 0);
			return;
		}
		let best = null;
		for (const row of box.querySelectorAll('.ew-tl-ev')) {
			if (!best || Math.abs(Number(row.getAttribute('data-time')) - t) < Math.abs(Number(best.getAttribute('data-time')) - t)) best = row;
		}
		this.markRow(best);
		if (!best) return;
		if (this.innerScroll()) box.scrollTop = Math.max(0, best.offsetTop - box.clientHeight / 3);
		else best.scrollIntoView?.({ block: 'center' });
	},

	markRow(row) {
		this.hlKey = row ? row.getAttribute('data-key') : null;
		for (const r of this.scroller.querySelectorAll('.ew-tl-ev.at')) {
			r.classList.remove('at');
			r.removeAttribute('aria-current');
		}
		if (!row) return;
		row.classList.add('at');
		row.setAttribute('aria-current', 'true');
	},

	/* Scrolling the list moves the marker to the top visible event. */
	listScroll() {
		if (this.dragging || Date.now() < this.syncUntil) return;
		const box = this.scroller;
		let at = null;
		const inner = this.innerScroll();
		let row = null;
		if ((inner ? box.scrollTop > 0 : box.getBoundingClientRect().top < 0) || this.days[0] !== dateKey(new Date())) {
			row = Array.from(box.querySelectorAll('.ew-tl-ev')).find((r) =>
				inner ? r.offsetTop + r.offsetHeight > box.scrollTop : r.getBoundingClientRect().bottom > 0);
			if (!row) return;
			at = Number(row.getAttribute('data-time'));
		}
		if (this.hlKey !== (row?.getAttribute('data-key') ?? null)) this.markRow(row);
		if (at === this.at) return;
		this.at = at;
		this.drawTime();
		this.railToMarker();
		if (this.showAt) {
			clearTimeout(this.atTimer);
			this.atTimer = setTimeout(() => this.fetchState(), 300);
		}
	},

	railToMarker() {
		const row = this.rail.querySelector('.ew-tl-marker')?.parentNode;
		const rail = this.rail;
		if (!row) return;
		if (row.offsetTop < rail.scrollTop + 24 || row.offsetTop > rail.scrollTop + rail.clientHeight - 48)
			rail.scrollTop = Math.max(0, row.offsetTop - rail.clientHeight / 2);
	},

	async refreshAnalytics() {
		if (this.analyticsBusy) return;
		this.analyticsBusy = true;
		let reply = null, hist = null;
		try { [ reply, hist ] = await Promise.all([ callAnalytics().catch(() => null), callHistory().catch(() => null) ]); } catch { /* the add-on is optional */ }
		this.analyticsBusy = false;
		this.applyAnalytics(reply, hist);
	},

	applyAnalytics(reply, hist) {
		if (!this.usbNote) return;
		const show = !!reply && reply.events === true && reply.running === true &&
			reply.usb === true && reply.usbReady === false && typeof reply.pending === 'boolean';
		if (show) {
			const local = ' ' + (hist && hist.enabled === true
				? _('Timeline history is sent to EasyWRT Cloud because cloud history is turned on.')
				: hist && hist.enabled === false
					? _('Timeline history is never sent to EasyWRT Cloud.')
					: _('Timeline history is only sent to EasyWRT Cloud when cloud history is turned on.'));
			const settings = E('a', { href: L.url('admin/insights') }, [ _('Insights › Collection settings') ]);
			if (reply.usbState === 'unapproved')
				dom.content(this.usbNote, [ _('Your history drive needs your approval again. Until then, new history stays in memory and is lost if the router restarts. Choose Use this drive again in '), settings, '.', local ]);
			else if (reply.usbState === 'unusable')
				dom.content(this.usbNote, [ _('Your history drive cannot be written to. Unplug it and plug it back in. New history may be lost if the router restarts.'), local ]);
			else
				dom.content(this.usbNote, [ _('The approved drive is missing. New history is kept on the router, if there is room, and saved to the drive when it returns. A power cut before then can lose a day or more of it.'), local ]);
		}
		this.usbNote.hidden = !show;
		this.noHistory.hidden = show || this.first != null;
	},

	async refresh() {
		if (this.refreshing) return;
		this.refreshing = true;
		let reply = null;
		let snap = null;
		const now = nowSec();

		try {
			const today = dateKey(new Date());
			const from = Math.max(0, (this.lastEventsAt || now) - 120);
			const jobs = [
				this.fetchRange(from, 0),
				Promise.resolve().then(() => callChanges(dayStart(today), dayEnd(today), this.changesVersion || '')).catch(() => null)
			];
			if (Date.now() - this.snapAt > 60000) jobs.push(data.load(true, { bandwidth: false }).catch(() => null));
			const result = await Promise.all(jobs);
			reply = result[0];
			const changesReply = result[1];
			if (changesReply && changesReply.same !== true) {
				this.applyChanges(today, changesReply);
				this.changesVersion = changesReply.version || '';
			}
			snap = result[2] || null;
			if (jobs.length > 2 && !Array.isArray(snap?.clients)) this.clients = [];
		} finally {
			this.refreshing = false;
		}
		this.refreshAnalytics();

		if (snap) {
			this.clients = Array.isArray(snap.clients) ? snap.clients : this.clients;
			this.ports = Array.isArray(snap.ports) ? snap.ports : this.ports;
			this.wifaces = Array.isArray(snap.wifaces) ? snap.wifaces : this.wifaces;
			this.hostname = snap.board?.hostname || this.hostname;
			this.snapAt = Date.now();
			if (this.deviceKey?.startsWith('ip:')) {
				this.deviceKey = this.keyOf(this.deviceKey.slice(3));
				if (this.deviceKey.startsWith('mac:')) this.syncHash();
			}
		}
		if (reply && Array.isArray(reply.events)) {
			if (reply.complete) this.lastEventsAt = Number(reply.time) || now;
			this.error = false;
		} else if (!this.events.length) {
			this.error = true;
		}
		this.draw();
	},

	portIndex() {
		if (this._portIx?.src === this.ports) return this._portIx;
		const dev = new Map(), label = new Map(), exact = new Map();
		for (const p of this.ports) {
			const d = String(p.device || '').toLowerCase();
			if (!dev.has(d)) dev.set(d, p);
			const l = String(p.label || '').toLowerCase();
			if (!label.has(l)) label.set(l, p);
			const e = String(p.label || '');
			if (!exact.has(e)) exact.set(e, p);
		}
		return this._portIx = { src: this.ports, dev, label, exact };
	},

	findPort(raw) {
		const s = cleanText(raw);
		if (!s) return null;
		const low = s.toLowerCase();
		const ix = this.portIndex();
		return ix.dev.get(low) || ix.label.get(low) || ix.exact.get(data.portLabel(s)) || null;
	},

	addressKey(raw) {
		const s = String(raw || '').toLowerCase();
		return data.isIp6?.(s) ? data.v6expand(s).replace(/(^|:)0+(?=[0-9a-f])/g, '$1') || s : s;
	},

	macIndex() {
		if (this._macIx?.src === this.clients) return this._macIx;
		const mac = new Map();
		for (const c of this.clients) {
			const k = String(c.mac || '').toUpperCase();
			if (!mac.has(k)) mac.set(k, c);
		}
		return this._macIx = { src: this.clients, mac };
	},

	addrIndex() {
		if (this._addrIx?.src === this.clients) return this._addrIx;
		const addr = new Map();
		for (const c of this.clients) {
			for (const a of (c.ipaddrs || []).concat(c.ip6addrs || [], c.ip ? [ c.ip ] : [])) {
				const k = this.addressKey(a);
				if (!addr.has(k)) addr.set(k, c);
			}
		}
		return this._addrIx = { src: this.clients, addr };
	},

	findClient(raw) {
		const s = cleanText(raw);
		if (!s) return null;
		const mac = this.macIndex().mac.get(s.toUpperCase());
		if (mac) return mac;
		return this.addrIndex().addr.get(this.addressKey(s)) || null;
	},

	keyOf(raw, category) {
		const s = cleanText(raw);
		if (!s) return '';
		const port = category === 'port' ? this.findPort(s) : null;
		if (port) return 'port:' + port.device;
		if (category === 'port') return 'port:' + s;
		const client = this.findClient(s);
		if (client) return 'mac:' + String(client.mac || '').toUpperCase();
		if (/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(s)) return 'mac:' + s.toUpperCase();
		if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s) || s.indexOf(':') >= 0) return 'ip:' + this.addressKey(s);
		return 'name:' + s;
	},

	eventKey(event) {
		return this.keyOf(event?.device, event?.category);
	},

	infoForRaw(raw, category) {
		const s = cleanText(raw);
		const port = category === 'port' ? this.findPort(s) : null;
		if (port) {
			return {
				key: 'port:' + port.device,
				label: port.label || port.device,
				href: L.url('admin/ports') + '#port=' + encodeURIComponent(port.device),
				icon: 'ethernet-port',
				port,
				client: null
			};
		}
		if (category === 'port' && s) {
			return {
				key: 'port:' + s,
				label: s,
				href: L.url('admin/ports') + '#port=' + encodeURIComponent(s),
				icon: 'ethernet-port',
				port: null,
				client: null
			};
		}
		const client = this.findClient(s);
		if (client) {
			const mac = String(client.mac || '').toUpperCase();
			return {
				key: mac ? 'mac:' + mac : this.keyOf(s),
				label: client.display || client.name || s,
				href: mac ? L.url('admin/clients') + '#client=' + encodeURIComponent(mac) : null,
				icon: 'd-' + (client.kind || 'generic'),
				port: null,
				client
			};
		}
		return {
			key: this.keyOf(s, category),
			label: s,
			href: null,
			icon: CAT_ICON[category] || 'monitor-smartphone',
			port: null,
			client: null
		};
	},

	infoForEvent(event) {
		const info = this.infoForRaw(event.device, event.category);
		if (event.name && (event.ap || !info.client && !info.port)) info.label = event.name;
		if (this.deviceLabels?.has(info.key)) info.label = this.deviceLabels.get(info.key);
		if (event.ap) {
			info.kind = 'ap';
			info.href = null;
		}
		return info;
	},

	dayEvents(day = this.date) {
		const changes = this.changes.get(day);
		if (this.groupedSource !== this.events) {
			this.groupedSource = this.events;
			this.groupedDays = new Map();
		}
		const cached = this.groupedDays.get(day);
		if (cached && cached.changes === changes) return cached.rows;
		const logs = this.events.filter(e => eventDay(e.time) === day);
		const rows = connectionRows(logs.concat(changes || []));
		this.groupedDays.set(day, { changes, rows });
		return rows;
	},

	/* hostapd names a radio interface (phy1-ap0); show its network instead. */
	eventDetail(event) {
		const detail = event.detail || '';
		return detail.replace(/\bphy\d+-[a-z]+\d+\b/g, (ifname) => {
			const w = this.wifaces.find((x) => x.ifname === ifname);
			return w?.ssid ? [ w.ssid, w.radio?.band ].filter(Boolean).join(' ') : ifname;
		});
	},

	readHash() {
		const raw = window.location.hash.slice(1);
		if (!raw) {
			this.category = null;
			this.deviceKey = null;
			this.deviceValue = '';
			return true;
		}
		if (raw === 'ports') {
			this.category = 'port';
			this.deviceKey = null;
			this.deviceValue = '';
			return true;
		}
		const params = new URLSearchParams(raw);
		if (params.has('port')) {
			const value = cleanText(params.get('port'));
			const port = this.findPort(value);
			this.category = 'port';
			this.deviceKey = value ? 'port:' + (port?.device || value) : null;
			this.deviceValue = value;
			return true;
		}
		if (params.has('device')) {
			const value = params.get('device') || '';
			this.category = null;
			this.deviceValue = value;
			this.deviceKey = this.keyOf(value);
			return true;
		}
		return false;
	},

	syncHash() {
		let hash = '';
		if (this.deviceKey && this.deviceKey.startsWith('port:')) {
			hash = '#port=' + encodeURIComponent(this.deviceKey.slice(5));
		} else if (this.deviceKey) {
			hash = '#device=' + encodeURIComponent(this.deviceKey.startsWith('mac:') ? this.deviceKey.slice(4) : this.deviceValue || this.deviceKey.replace(/^[^:]+:/, ''));
		} else if (this.category === 'port') {
			hash = '#ports';
		}
		try {
			window.history.replaceState(null, '', window.location.pathname + window.location.search + hash);
		} catch {}
	},

	setCategory(category) {
		this.category = category || null;
		if (this.deviceKey && this.deviceKey.startsWith('port:') && this.category !== 'port') {
			this.deviceKey = null;
			this.deviceValue = '';
		}
		this.syncHash();
		this.draw();
	},

	setDevice(key, value) {
		this.deviceKey = key || null;
		this.deviceValue = value || '';
		if (key && key.startsWith('port:')) this.category = 'port';
		this.syncHash();
		this.draw();
	},

	setDate(value) {
		const d = parseDateKey(value);
		if (!d) return;
		this.date = dateKey(d);
		this.days = [ this.date ];
		clearTimeout(this.atTimer);
		this.showAt = false;
		this.atSeq++;
		this.atState = this.atTime = null;
		this.at = null;
		this.hlKey = null;
		this.truncated = false;
		this.draw();
		this.scroller.scrollTop = 0;
		this.rail.scrollTop = 0;
		this.loadDay(this.date).then(() => this.draw());
	},

	build() {
		this.sideFilters = E('div', { class: 'ew-tl-filters', role: 'group', 'aria-label': _('Event type') });
		this.sideDevices = E('div', { class: 'ew-tl-devices', role: 'group', 'aria-label': _('Device') });
		this.search = E('input', {
			type: 'search',
			placeholder: _('Find a device'),
			'aria-label': _('Find a device'),
			value: this.query,
			input: (ev) => {
				this.query = ev.target.value.trim().toLowerCase();
				this.drawDevices();
			}
		});

		const side = E('div', {}, [
			E('h2', { class: 'ew-tl-side-title' }, [ _('Timeline') ]),
			E('hr', { class: 'ew-tl-sep' }),
			E('h3', { class: 'ew-tl-side-h' }, [ _('Event type') ]),
			this.sideFilters,
			E('hr', { class: 'ew-tl-sep' }),
			E('h3', { class: 'ew-tl-side-h' }, [ _('Device') ]),
			E('label', { class: 'u-search ew-tl-search' }, [ data.icon('search'), this.search ]),
			this.sideDevices,
			E('div', { class: 'ew-tl-side-links' }, [
				E('a', { href: L.url('admin/ports') + '#ports' }, [ data.icon('ethernet-port'), _('Manage ports') ])
			])
		]);

		const phonebar = cui.side([ side ]);

		this.mCat = E('select', {
			class: 'cbi-input-select',
			'aria-label': _('Event type'),
			change: (ev) => this.setCategory(ev.target.value || null)
		}, [ E('option', { value: '' }, [ _('All events') ]) ].concat(CATS.map(([ id, label ]) =>
			E('option', { value: id }, [ label ]))));

		this.mDev = E('select', {
			class: 'cbi-input-select',
			'aria-label': _('Device'),
			change: (ev) => {
				const key = ev.target.value;
				if (!key) return this.setDevice(null, '');
				const item = this.deviceItems.find((x) => x.key === key);
				this.setDevice(key, item ? item.raw : key.replace(/^[^:]+:/, ''));
			}
		});

		this.mDateLabel = E('span', { class: 'ew-tl-date-label' });
		this.mDateInput = E('input', {
			type: 'date',
			class: 'ew-tl-date-input',
			'aria-label': _('Date'),
			change: (ev) => this.setDate(ev.target.value)
		});
		this.mCount = E('span', { class: 'ew-tl-count' });
		this.mTime = E('input', {
			type: 'time',
			step: '1',
			class: 'ew-tl-mtime',
			'aria-label': _('Time'),
			change: (ev) => {
				if (!ev.target.value) return this.setAt(null);
				const [ h, m, s ] = String(ev.target.value).split(':').map(Number);
				if (Number.isFinite(h)) this.setAt(parseDateKey(this.at == null ? this.date : eventDay(this.at)).setHours(h, m || 0, s || 0) / 1000);
			}
		});
		const atButton = () => E('button', { type: 'button', class: 'ew-tl-atbtn', hidden: '', click: () => this.openAt() });
		this.atBtn = atButton();
		this.mAtBtn = atButton();

		const mobile = E('div', { class: 'ew-tl-mobile' }, [
			E('div', { class: 'ew-tl-mobile-head' }, [
				E('h1', {}, [ _('Timeline') ]),
				E('a', { class: 'ew-tl-allports', href: L.url('admin/ports') + '#ports' }, [ data.icon('ethernet-port'), _('All ports') ])
			]),
			E('div', { class: 'ew-tl-mfilters' }, [ this.mCat, this.mDev ]),
			E('div', { class: 'ew-tl-mdate' }, [
				E('label', { class: 'ew-tl-mdate-pick' }, [ data.icon('calendar-days'), this.mDateLabel, this.mDateInput ]),
				this.mCount
			]),
			E('div', { class: 'ew-tl-mtimebar' }, [ this.mTime, this.mAtBtn ])
		]);

		this.title = E('h1');
		this.count = E('span', { class: 'ew-tl-count', role: 'status' });
		this.dateLabel = E('span', { class: 'ew-tl-date-label' });
		this.dateInput = E('input', {
			type: 'date',
			class: 'ew-tl-date-input',
			'aria-label': _('Date'),
			change: (ev) => this.setDate(ev.target.value)
		});
		const dateControl = E('div', { class: 'ew-tl-date' }, [
			E('button', {
				type: 'button',
				class: 'ew-tl-date-btn',
				'aria-label': _('Previous day'),
				click: () => this.setDate(shiftDate(this.date, -1))
			}, [ data.icon('chevron-left') ]),
			E('label', { class: 'ew-tl-date-pick' }, [ this.dateLabel, this.dateInput ]),
			data.icon('calendar-days')
		]);

		const head = E('header', { class: 'ew-tl-head' }, [
			E('div', { class: 'ew-tl-title' }, [ this.title, this.count ]),
			E('div', { class: 'ew-tl-tools' }, [ this.atBtn, dateControl ])
		]);

		this.rail = E('div', {
			class: 'ew-tl-rail',
			'aria-label': _('Events by hour'),
			pointerdown: (ev) => this.railDown(ev),
			pointermove: (ev) => this.railMove(ev),
			pointerup: (ev) => this.railUp(ev),
			pointercancel: (ev) => this.railUp(ev),
			keydown: (ev) => this.railKey(ev)
		});
		this.nowBtn = E('button', { type: 'button', class: 'ew-tl-now', hidden: '', click: () => this.setAt(null) }, [ _('Now') ]);
		const railCol = E('aside', { class: 'ew-tl-railcol' }, [
			E('div', { class: 'ew-tl-rail-h' }, [ E('span', {}, [ _('Time') ]), this.nowBtn ]),
			this.rail
		]);
		this.atBox = E('section', { class: 'ew-tl-at', hidden: '' });
		this.usbNote = E('p', { class: 'ew-tl-nohistory', role: 'status', hidden: '' });
		this.noHistory = E('p', { class: 'ew-tl-nohistory', hidden: '' }, [
			_('To see past device states, turn on Keep timeline events in '),
			E('a', { href: L.url('admin/insights') }, [ _('Insights › Collection settings') ]), '.'
		]);
		this.eventsBox = E('div', { class: 'ew-tl-events' });
		this.stateBox = E('div', { class: 'ew-tl-state', hidden: '' });
		this.foot = E('div', { class: 'ew-tl-foot' });
		const cols = E('div', { class: 'ew-tl-cols', 'aria-hidden': 'true' }, [
			E('span', {}, [ _('Time') ]),
			E('span'),
			E('span', {}, [ _('Device or service') ]),
			E('span', {}, [ _('Event') ]),
			E('span', {}, [ _('Connection') ]),
			E('span', {}, [ _('Signal or router') ])
		]);
		this.scroller = E('div', { class: 'ew-tl-scroll', scroll: () => this.listScroll() }, [ this.eventsBox, this.stateBox, this.foot ]);
		window.addEventListener('scroll', () => {
			if (!this.innerScroll()) this.listScroll();
		}, { passive: true });
		const list = E('div', { class: 'ew-tl-list' }, [ this.noHistory, this.usbNote, this.atBox, cols, this.scroller ]);
		const body = E('div', { class: 'ew-tl-body' }, [ railCol, list ]);
		const main = E('section', {}, [ head, body ]);

		this.root = E('div', { class: 'ew-timeline' }, [ phonebar, mobile, main ]);

		/* Reaching the end of the list adds the day before. */
		if (window.IntersectionObserver) {
			this.io = new window.IntersectionObserver((entries) => {
				if (entries.some((e) => e.isIntersecting) && this.foot.querySelector('.ew-tl-more')) this.moreDay();
			});
			this.io.observe(this.foot);
		}
	},

	replaceContent(container, nodes) {
		const active = this.root.ownerDocument.activeElement;
		const target = active && container.contains(active) ? active.closest('[data-focus-id]') : null;
		const id = target ? target.getAttribute('data-focus-id') : null;
		dom.content(container, nodes);
		if (!id) return;
		const next = Array.from(container.querySelectorAll('[data-focus-id]'))
			.find((el) => el.getAttribute('data-focus-id') === id);
		if (next) next.focus();
	},

	foldRows(rows) {
		if (!Array.isArray(rows) || !rows.length) return rows || [];
		return foldDropouts(foldFlaps(foldRoams(foldOutages(foldPorts(foldMass(rows))))));
	},
	foldMass,
	foldPorts,
	foldOutages,
	foldRoams,
	foldFlaps,
	foldDropouts,

	draw() {
		const today = dateKey(new Date());
		const dateEvents = this.days.flatMap((day) => this.dayEvents(day));
		const devFiltered = this.deviceKey ? dateEvents.filter((e) => this.eventKey(e) === this.deviceKey) : dateEvents;
		const shown = this.category ? devFiltered.filter((e) => hasCategory(e, this.category)) : devFiltered;
		const folded = this.folded = this.foldRows(shown);
		const counts = { all: devFiltered.length };
		CATS.forEach(([ id ]) => counts[id] = 0);
		for (const e of devFiltered) {
			counts[e.category]++;
			if (e.steps) {
				const other = e.category === 'wifi' ? 'device' : 'wifi';
				if (hasCategory(e, other)) counts[other]++;
			}
		}

		const selectedCat = this.deviceKey?.startsWith('port:') ? 'port' : (this.category === 'port' ? null : this.category);
		const selectedInfo = this.deviceKey ? this.infoForRaw(this.deviceKey.replace(/^[^:]+:/, ''), selectedCat) : null;
		const title = selectedInfo ? selectedInfo.label :
			this.category ? (CATS.find(([ id ]) => id === this.category) || [ null, _('Today’s events') ])[1] :
			this.date === today ? _('Today’s events') : dateShort(this.date);
		const dateText = this.date === today ? _('Today, %s').format(dateShort(this.date)) :
			this.date === shiftDate(today, -1) ? _('Yesterday, %s').format(dateShort(this.date)) :
			dateShort(this.date);

		dom.content(this.title, [ title ]);
		const firstDay = folded.filter((e) => eventDay(e.time) === this.date).length;
		this.count.textContent = groupCount(firstDay);
		this.mCount.textContent = groupCount(firstDay);
		dom.content(this.dateLabel, [ dateText ]);
		dom.content(this.mDateLabel, [ dateText ]);
		this.dateInput.value = this.date;
		this.mDateInput.value = this.date;
		this.dateInput.max = today;
		this.mDateInput.max = today;
		this.mCat.value = this.category || '';
		this.noHistory.hidden = this.first != null || !this.usbNote.hidden;

		this.drawFilters(counts);
		this.drawDevices(dateEvents);
		this.drawTime();
		this.drawAt();
		this.drawEvents(folded);
		this.drawState();
		this.drawFoot();
	},

	drawFilters(counts) {
		const item = (id, label, count) => E('button', {
			type: 'button',
			class: 'ew-tl-filter',
			'aria-pressed': String((this.category || null) === id),
			'data-focus-id': 'filter:' + (id || ''),
			click: () => this.setCategory(id)
		}, [ E('span', {}, [ label ]), E('span', { class: 'ew-tl-fcount' }, [ String(count) ]) ]);

		this.replaceContent(this.sideFilters, [
			item(null, _('All events'), counts.all),
			...CATS.map(([ id, label ]) => item(id, label, counts[id] || 0))
		]);
	},

	drawDevices(dateEvents) {
		if (!Array.isArray(dateEvents)) dateEvents = this.days.flatMap((day) => this.dayEvents(day));
		this.deviceLabels = null;
		const map = new Map();
		for (const event of dateEvents) {
			if (this.category && !hasCategory(event, this.category)) continue;
			const info = this.infoForEvent(event);
			if (!info.key) continue;
			const prev = map.get(info.key);
			if (!prev) {
				map.set(info.key, Object.assign({ raw: event.device, labels: info.label ? [ info.label ] : [] }, info));
			} else {
				if (info.label && !prev.labels.includes(info.label)) prev.labels.push(info.label);
				if (event.ap && prev.kind !== 'ap') {
					if (info.label) prev.label = info.label;
					prev.kind = 'ap';
				}
			}
		}
		if (this.deviceKey && !map.has(this.deviceKey)) {
			const raw = this.deviceKey.replace(/^[^:]+:/, '');
			const cat = this.deviceKey.startsWith('port:') ? 'port' : (this.category === 'port' ? null : this.category);
			const info = this.infoForRaw(raw, cat);
			map.set(this.deviceKey, Object.assign({ raw, label: info.label || raw, labels: [] }, info, { key: this.deviceKey }));
		}
		const all = Array.from(map.values());
		const originals = new Map(all.map((item) => [ item, item.label ]));
		const labelCounts = new Map();
		for (const item of all) labelCounts.set(item.label, (labelCounts.get(item.label) || 0) + 1);
		const kindOf = (item) => {
			const client = item.client;
			if (!client) return '';
			return client.wireless ? _('Wi-Fi') : _('Wired');
		};
		const suffixCounts = new Map();
		for (const item of all) {
			if (labelCounts.get(item.label) <= 1) continue;
			const key = item.label + '|' + kindOf(item);
			suffixCounts.set(key, (suffixCounts.get(key) || 0) + 1);
		}
		this.deviceLabels = new Map();
		for (const item of all) {
			const original = item.label;
			let label = original;
			if (labelCounts.get(original) > 1) {
				const kind = kindOf(item);
				let suffix = kind;
				if (suffixCounts.get(original + '|' + kind) > 1) {
					const client = item.client;
					const addr = cleanText(client?.ip || client?.ipaddrs?.[0] || client?.mac || item.raw);
					suffix = [ suffix, addr ].filter(Boolean).join(' · ');
				}
				if (suffix) label = `${original} · ${suffix}`;
			}
			item.label = label;
		}
		const finalCounts = new Map();
		for (const item of all) finalCounts.set(item.label, (finalCounts.get(item.label) || 0) + 1);
		for (const item of all) {
			const mac = cleanText(item.client?.mac);
			if (finalCounts.get(item.label) > 1 && mac && !item.label.endsWith(mac)) item.label += ` · ${mac}`;
			if (item.label !== originals.get(item)) this.deviceLabels.set(item.key, item.label);
		}
		all.sort((a, b) => String(a.label).localeCompare(String(b.label), undefined, { numeric: true }));
		const q = this.query;
		const visible = all.filter((item) => !q || item.key === this.deviceKey ||
			[ item.label, ...(item.labels || []), item.raw, item.key ].some((v) => String(v || '').toLowerCase().indexOf(q) >= 0));
		this.deviceItems = all;

		const button = (key, label, picture, raw) => E('button', {
			type: 'button',
			class: 'ew-tl-device',
			'aria-pressed': String((this.deviceKey || null) === key),
			'data-focus-id': 'device:' + (key || ''),
			click: () => this.setDevice(key, raw)
		}, [ picture, E('span', {}, [ label ]) ]);

		this.replaceContent(this.sideDevices, [
			button(null, _('All devices'), data.icon('monitor-smartphone'), ''),
			...visible.map((item) => button(item.key, item.label, this.eventPicture({ name: item.label }, item), item.raw))
		]);

		const option = (key, label) => E('option', { value: key }, [ label ]);
		dom.content(this.mDev, [
			option('', _('All devices')),
			...all.map((item) => option(item.key, item.label))
		]);
		this.mDev.value = this.deviceKey || '';
	},

	/* The marker's time on the ruler, the buttons that follow it and the
	   phone time picker. */
	drawTime() {
		this.drawRail();
		const label = _('Show devices at %s').format(timeOf(this.at ?? nowSec()));
		for (const btn of [ this.atBtn, this.mAtBtn ]) {
			btn.hidden = this.first == null || this.showAt;
			btn.textContent = label;
		}
		this.nowBtn.hidden = this.at == null;
		this.mTime.value = this.at ? clockOf(this.at) : '';
	},

	/* The time ruler: the listed days, newest hour at the top, one evenly
	   spaced row per hour with its events grouped by icon and tone. */
	drawRail() {
		const now = nowSec();
		const nodes = [];
		for (const day of this.days) {
			// The same rows as the list, so a chip always leads to its own row.
			const list = this.folded.filter((e) => eventDay(e.time) === day);
			const midnight = dayStart(day);
			nodes.push(E('div', { class: 'ew-tl-day-h', 'data-day': day }, [ dayLabel(day) ]));

			const last = Math.min(now, dayEnd(day));
			for (let start = midnight + Math.floor((last - midnight) / 3600) * 3600; start >= midnight; start -= 3600) {
				const h = new Date(start * 1000).getHours();
				const inHour = list.filter((e) => e.time >= start && e.time < start + 3600);
				let chip = '';
				if (inHour.length) {
					let worst = inHour[0], worstTone = toneOf(worst);
					for (const e of inHour) {
						const tone = toneOf(e);
						if (TONE_RANK[tone] < TONE_RANK[worstTone]) { worst = e; worstTone = tone; }
					}
					const hour = `${pad(h)}:00`;
					const label = `${hour}: ${groupCount(inHour.length)}`;
					const icon = worst.chip || STEP_ICON[worst.action] || CAT_ICON[worst.category] || 'settings';
					chip = E('span', { class: `ew-tl-chip ${worstTone}`, 'data-time': String(worst.time), role: 'img',
						'aria-label': label, title: label }, [ data.icon(icon), String(inHour.length) ]);
				}
				const chips = chip ? [ chip ] : [];
				const marker = this.at != null && this.at >= start && this.at < start + 3600 ?
					E('div', { class: 'ew-tl-marker', style: `top:${((1 - (this.at - start) / 3600) * 100).toFixed(1)}%` }, [
						E('span', { class: 'ew-tl-pill' }, [
							clockOf(this.at),
							E('span', { class: 'ew-tl-grab', 'aria-hidden': 'true' }, [ data.icon('chevron-up'), data.icon('chevron-down') ])
						])
					]) : '';
				nodes.push(E('div', { class: 'ew-tl-rail-row', 'data-start': String(start) }, [
					E('span', { class: 'ew-tl-hour' }, [ `${pad(h)}:00` ]),
					E('span', { class: 'ew-tl-rmark', 'aria-hidden': 'true' }),
					E('span', { class: 'ew-tl-chips' }, chips),
					marker
				]));
			}
		}
		dom.content(this.rail, nodes);

		const max = Math.min(now, dayEnd(this.days[0]));
		const at = this.at ?? max;
		const attrs = {
			role: 'slider', tabindex: '0', 'aria-orientation': 'vertical',
			'aria-valuemin': String(dayStart(this.days[this.days.length - 1])),
			'aria-valuemax': String(max), 'aria-valuenow': String(at),
			'aria-valuetext': this.at == null ? _('Now') : `${dateShort(eventDay(at))} ${clockOf(at)}`
		};
		for (const [ k, v ] of Object.entries(attrs)) this.rail.setAttribute(k, v);
	},

	/* The time under the pointer: a chip's newest event, else the place in
	   the hour row. down: the pointer went down on ev.target. */
	railTime(ev, down) {
		const chip = down && ev.target.closest?.('.ew-tl-chip');
		if (chip) return Number(chip.getAttribute('data-time'));
		const rows = Array.from(this.rail.querySelectorAll('.ew-tl-rail-row'));
		const row = (down && ev.target.closest?.('.ew-tl-rail-row')) ||
			rows.find((r) => ev.clientY < r.getBoundingClientRect().bottom) || rows[rows.length - 1];
		if (!row) return null;
		const start = Number(row.getAttribute('data-start'));
		const r = row.getBoundingClientRect();
		const frac = r.height ? Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height)) : 1;
		return start + Math.min(3599, Math.round((1 - frac) * 3600));
	},

	/* Mouse and pen drag anywhere on the ruler; touch drags the marker and
	   taps elsewhere, so a touch swipe still scrolls the ruler. */
	railDown(ev) {
		if (ev.button > 0) return;
		const t = this.railTime(ev, true);
		if (t == null) return;
		if (ev.pointerType === 'touch' && !ev.target.closest?.('.ew-tl-pill')) {
			this.tapTime = t;
			return;
		}
		ev.preventDefault();
		this.rail.focus?.({ preventScroll: true });
		this.dragging = true;
		try { this.rail.setPointerCapture?.(ev.pointerId); } catch {}
		this.setAt(t, { fetch: false });
	},

	railMove(ev) {
		if (!this.dragging) return;
		const t = this.railTime(ev, false);
		if (t != null) this.setAt(t, { fetch: false });
	},

	railUp(ev) {
		const tap = ev.type === 'pointerup' ? this.tapTime : null;
		const dragged = this.dragging;
		this.tapTime = null;
		this.dragging = false;
		if (tap != null) this.setAt(tap);
		else if (dragged) {
			this.railToMarker();
			this.fetchState();
		}
	},

	railKey(ev) {
		const step = { ArrowUp: 60, ArrowRight: 60, ArrowDown: -60, ArrowLeft: -60, PageUp: 3600, PageDown: -3600 }[ev.key];
		if (ev.key === 'Escape' || ev.key === 'End') {
			ev.preventDefault();
			return this.setAt(null);
		}
		if (!step) return;
		ev.preventDefault();
		const next = (this.at ?? Math.min(nowSec(), dayEnd(this.days[0]))) + step;
		if (step > 0 && next >= nowSec() && this.days[0] === dateKey(new Date())) return this.setAt(null);
		this.setAt(next);
	},

	/* Devices at the marker, from the recorded state. */
	drawAt() {
		if (!this.showAt) {
			this.atBox.hidden = true;
			this.replaceContent(this.atBox, []);
			return;
		}
		const state = this.atState;
		let clients = state && Array.isArray(state.clients) ? state.clients.filter((c) => c && c.mac) : [];
		if (this.deviceKey?.startsWith('mac:')) clients = clients.filter((c) => String(c.mac).toUpperCase() === this.deviceKey.slice(4));
		clients = clients.slice().sort((a, b) => (b.online === true) - (a.online === true) ||
			String(a.name || a.mac).localeCompare(String(b.name || b.mac), undefined, { numeric: true }));

		const rows = clients.map((c) => {
			const mac = String(c.mac).toUpperCase();
			const live = this.clients.find((x) => String(x.mac || '').toUpperCase() === mac);
			const sig = c.online ? fmtSignal(c.signal) : '';
			return E('div', { class: 'ew-tl-atrow' + (c.online ? '' : ' off'), role: 'listitem' }, [
				E('span', { class: 'ew-tl-aticon', 'aria-hidden': 'true' }, [ cui.client(live || c, 28, PIC) ]),
				E('span', { class: 'ew-tl-dev' }, [ E('a', { href: L.url('admin/clients') + '#client=' + encodeURIComponent(mac), 'data-focus-id': 'at:' + mac },
					[ live?.display || cleanText(c.name) || mac ]) ]),
				E('span', { class: 'ew-tl-act ' + (c.online ? 'ok' : 'warn') }, [ c.online ? _('Online') : _('Offline') ]),
				E('span', { class: 'ew-tl-detail' }, [
					E('span', {}, [ c.online ? [ nameOf(c.uplink), [ cleanText(c.ssid), bandOf(c.band) ].filter(Boolean).join(' ') ].filter(Boolean).join(' · ') : '' ]),
					E('span', { class: 'ew-tl-meta' }, [ cleanText(c.ip) ])
				]),
				E('span', { class: 'ew-tl-signal ' + (sig ? signalTone(c.signal) : '') }, [ sig ])
			]);
		});

		this.atBox.hidden = false;
		this.replaceContent(this.atBox, [
			E('div', { class: 'ew-tl-at-head' }, [
				E('h2', {}, [ _('Devices at %s').format(timeOf(this.atTime ?? this.at ?? nowSec())) ]),
				E('button', { type: 'button', class: 'ew-tl-close', 'data-focus-id': 'at:close', click: () => this.closeAt() }, [ _('Hide') ])
			]),
			!state ? E('p', { class: 'ew-tl-note' }, [ _('Loading…') ]) :
				rows.length ? E('div', { role: 'list' }, rows) : E('p', { class: 'ew-tl-note' }, [ _('No devices recorded at this time.') ])
		]);
	},

	emptyBlock() {
		const title = this.error && !this.events.length ? _('Timeline unavailable') :
			this.error ? _('Could not refresh events') :
			this.category || this.deviceKey ? _('No events match these filters') : _('No events recorded');
		const text = this.error && !this.events.length ? _('Could not load events. Try again.') :
			this.category || this.deviceKey ? _('Try another event type or device.') :
			this.date !== dateKey(new Date()) ? _('No events recorded for this day.') : _('Events appear here as devices and services change state.');
		return E('div', { class: 'ew-tl-empty' }, [ E('strong', {}, [ title ]), E('span', {}, [ text ]) ]);
	},

	/* A device's picture where the event names a device; a line icon for
	   ports and services. */
	eventPicture(event, info) {
		if (info.kind === 'ap' && info.key.startsWith('mac:'))
			return cui.client({ mac: info.key.slice(4), name: event.name || info.label, kind: 'ap' }, 28, PIC);
		if (info.client) return cui.client(info.client, 28, PIC);
		if (info.key.startsWith('mac:')) return cui.client({ mac: info.key.slice(4), name: event.name, kind: info.kind }, 28, PIC);
		return data.icon(info.icon);
	},

	/* The listed days, each under its own header after the first. */
	drawEvents(shown) {
		// Keep open groups open across filters and refreshes, even while filtered out.
		const expanded = this._open || (this._open = new Set());
		let detailIndex = 0;
		const row = (event) => {
			const info = this.infoForEvent(event);
			const tone = toneOf(event);
			const source = /^hostapd$/i.test(event.source) ? '' : event.source;
			const sig = fmtSignal(event.signal);
			const signal = sig || source || this.hostname || '';
			const detail = this.eventDetail(event);
			const focusId = 'event:' + [ event.time, event.category, info.key, event.action, event.detail ].join('|');
			const label = info.href ? E('a', { href: info.href, 'data-focus-id': focusId }, [ info.label ]) : info.label;
			const hl = focusId === this.hlKey;
			let toggle, details;
			if (event.steps) {
				// A delayed history sample can change the summary without changing the session.
				const first = event.steps.find(step => !step.change) || event.steps[0];
				const id = 'steps:' + [ info.key, first.time, first.action, first.detail ].join('|');
				const detailId = 'ew-tl-steps-' + detailIndex++;
				details = E('div', { class: 'ew-tl-steps', id: detailId, role: 'list' });
				const show = open => {
					if (open) expanded.add(id); else expanded.delete(id);
					toggle.setAttribute('aria-expanded', String(open));
					details.hidden = !open;
					if (open && !details.childNodes.length) dom.content(details, event.steps.map(step => {
						const stepInfo = event.folded === 'mass' ? this.infoForEvent(step) : null;
						const stepText = [ stepInfo?.label, this.eventDetail(step), step.meta, fmtSignal(step.signal), step.source ].filter(Boolean).join(' · ');
						return E('div', { role: 'listitem' }, [ E('span', {}, [ clockOf(step.time) ]),
							E('span', { class: 'ew-tl-step-action' }, [ data.icon(step.chip || STEP_ICON[step.action], 'cx-icon ' + toneOf(step)), step.action ]),
							E('span', {}, [ stepText ]) ]);
					}));
				};
				toggle = E('button', { type: 'button', class: 'ew-tl-toggle', 'data-focus-id': id, 'aria-controls': detailId,
					'aria-label': _('%s: %s at %s, %s').format(info.label, event.action, clockOf(event.time), countLabel(event.steps.length)),
					click: () => show(details.hidden)
				}, [ timeOf(event.time), data.icon('chevron-down') ]);
				show(expanded.has(id));
			}
			return E('div', {
				class: 'ew-tl-ev' + (hl ? ' at' : ''), role: 'listitem', 'data-category': event.category,
				'data-time': String(event.time), 'data-key': focusId, 'aria-current': hl ? 'true' : null
			}, [
				E('span', { class: 'ew-tl-time' }, [ toggle || timeOf(event.time) ]),
				E('span', { class: 'ew-tl-icon', 'aria-hidden': 'true' }, [ this.eventPicture(event, info) ]),
				E('span', { class: 'ew-tl-dev' }, [ label ]),
				E('span', { class: `ew-tl-act ${tone}` }, [
					data.icon(event.chip || STEP_ICON[event.action] || CAT_ICON[event.category] || 'settings', 'cx-icon'),
					E('span', {}, [ event.action || '-' ])
				]),
				E('span', { class: 'ew-tl-detail' }, event.meta ?
					[ E('span', {}, [ detail ]), E('span', { class: 'ew-tl-meta' }, [ event.meta ]) ] : [ detail ]),
				E('span', { class: 'ew-tl-signal' + (sig ? ' ' + signalTone(event.signal) : '') }, [ signal ]),
				details || ''
			]);
		};

		if (!shown.length) {
			this.replaceContent(this.eventsBox, [ this.emptyBlock() ]);
			return;
		}
		const nodes = [];
		this.days.forEach((day, i) => {
			const list = shown.filter((e) => eventDay(e.time) === day);
			if (i > 0) nodes.push(E('h3', { class: 'ew-tl-dayrow' }, [ dayLabel(day), E('span', {}, [ ' · ' + groupCount(list.length) ]) ]));
			if (!list.length && i === 0) nodes.push(this.emptyBlock());
			if (list.length) nodes.push(E('div', { role: 'list', 'aria-label': dayLabel(day) }, list.map(row)));
		});
		this.replaceContent(this.eventsBox, nodes);
	},

	drawState() {
		let nodes = [];
		const key = this.deviceKey;
		if (key && key.startsWith('mac:')) {
			const mac = key.slice(4);
			const client = this.clients.find((c) => String(c.mac || '').toUpperCase() === mac);
			if (client) {
				const ssid = client.wireless?.iface?.ssid;
				const title = client.online ? (ssid ? _('Connected to %s').format(ssid) : _('Connected')) : _('Disconnected');
				let detail = '';
				if (client.wireless) {
					const band = client.wireless.iface?.radio?.band || client.tech || '';
					const signal = client.signal != null ? fmtSignal(client.signal) : '';
					detail = [ band, signal ].filter(Boolean).join(' · ');
				} else {
					detail = client.via || client.ip || '';
				}
				const href = L.url('admin/clients') + '#client=' + encodeURIComponent(client.mac);
				nodes = [
					E('strong', {}, [ title ]),
					E('span', { class: 'ew-tl-state-detail' }, [ detail ]),
					E('a', { href, 'data-focus-id': 'state:' + href }, [ _('Device details') ])
				];
			}
		} else if (key && key.startsWith('port:')) {
			const dev = key.slice(5);
			const port = this.ports.find((p) => p.device === dev);
			if (port) {
				const title = port.up ? _('Link up') : _('Not connected');
				const detail = [ port.label || port.device, port.up && port.speed ? data.linkSpeed(port.speed) : '' ].filter(Boolean).join(' · ');
				const href = L.url('admin/ports') + '#port=' + encodeURIComponent(port.device);
				nodes = [
					E('strong', {}, [ title ]),
					E('span', { class: 'ew-tl-state-detail' }, [ detail ]),
					E('a', { href, 'data-focus-id': 'state:' + href }, [ _('Manage ports') ])
				];
			}
		}
		this.replaceContent(this.stateBox, nodes);
		this.stateBox.hidden = !nodes.length;
	},

	drawFoot() {
		const nodes = [];
		if (this.truncated) nodes.push(E('p', { class: 'ew-tl-note' }, [ _('Showing the most recent events only.') ]));
		const last = this.days[this.days.length - 1];
		if (this.hasBefore(last)) nodes.push(E('button', {
			type: 'button',
			class: 'ew-tl-more',
			'data-focus-id': 'foot:previous',
			click: () => this.moreDay()
		}, [ _('Show %s').format(dayLabel(shiftDate(last, -1))) ]));
		this.replaceContent(this.foot, nodes);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
