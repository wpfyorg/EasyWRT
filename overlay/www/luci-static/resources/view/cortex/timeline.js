'use strict';
'require view';
'require rpc';
'require dom';
'require ui';
'require cortex.data as data';
'require cortex.ui as cui';

/*
 * Cortex timeline: one day of device, Wi-Fi, Internet, VPN, system and
 * port events. The side column filters by event type and device; the
 * main column shows a time ruler back to the oldest recorded state and
 * the event list. Choosing a time on the ruler lists the devices as they
 * were then. Licensed to the public under the Apache License 2.0.
 */

const callEvents = rpc.declare({ object: 'easywrt.timeline', method: 'events', expect: { '': {} } });
const callState = rpc.declare({ object: 'easywrt.timeline', method: 'state', params: [ 'time' ], expect: { '': {} } });
const callChanges = rpc.declare({ object: 'easywrt.timeline', method: 'changes', params: [ 'from', 'to' ], expect: { '': {} } });

/* Recorded device changes: label, tone, chip icon, category. */
const CHANGE = {
	online: [ _('Online'), 'ok', 'power', 'device' ],
	offline: [ _('Offline'), 'warn', 'power', 'device' ],
	roamed: [ _('Roamed'), 'info', 'wifi', 'wifi' ],
	band: [ _('Band changed'), 'info', 'wifi', 'wifi' ],
	ip: [ _('IP changed'), 'muted', 'network', 'device' ]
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
	} catch (e) {
		return key;
	}
};
const timeOf = (sec) => {
	const d = new Date(sec * 1000);
	try {
		return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
	} catch (e) {
		return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
	}
};
const eventDay = (sec) => dateKey(new Date(sec * 1000));
const dayStart = (key) => Math.floor((parseDateKey(key) || new Date()).getTime() / 1000);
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
		let detail = where || uplink;
		if (raw.kind === 'roamed' && nameOf(raw.from) && nameOf(raw.to)) detail = `${nameOf(raw.from)} → ${nameOf(raw.to)}`;
		if (raw.kind === 'ip') detail = nameOf(raw.from) && nameOf(raw.to) ? `${nameOf(raw.from)} → ${nameOf(raw.to)}` : cleanText(raw.ip);
		const session = Number(raw.session);
		const meta = [
			detail.indexOf(uplink) < 0 ? uplink : '',
			raw.kind === 'offline' && session > 0 ? _('Online for %s').format(data.fmtDuration(session)) : '',
			raw.kind !== 'ip' ? cleanText(raw.ip) : ''
		].filter(Boolean).join(' · ');
		events.push({
			time, category: spec[3], device: mac, name: cleanText(raw.name), action: spec[0], tone: spec[1], chip: spec[2],
			detail, meta, signal: raw.signal == null ? '' : cleanText(raw.signal), source: '', change: true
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
	if (/connect|link up|joined|restored|recovered|online|started|assigned/.test(action)) return 'ok';
	return 'muted';
}

function countLabel(n) {
	return n === 1 ? _('1 event') : _('%d events').format(n);
}

return view.extend({
	async load() {
		const today = dateKey(new Date());
		const [ , , snap, reply, changes ] = await Promise.all([
			data.useStyles(),
			data.loadCss('timeline'),
			data.load(false, { bandwidth: false }).catch(() => null),
			callEvents().catch(() => null),
			Promise.resolve().then(() => callChanges(dayStart(today), nowSec())).catch(() => null)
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
		this.changes = new Map();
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
		this.deviceItems = [];
		this.refreshing = false;

		if (loaded?.reply && Array.isArray(loaded.reply.events)) this.applyReply(loaded.reply);
		else this.error = true;
		this.applyChanges(loaded?.today, loaded?.changes);

		this.build(loaded?.reply);
		this.readHash();
		this.draw();

		window.addEventListener('hashchange', () => {
			if (this.readHash()) this.draw();
		});

		data.poll(() => this.refresh(), 15);

		return this.root;
	},

	applyReply(reply) {
		const next = sanitize(reply);
		this.events = next.events;
		this.persistent = next.persistent;
		this.truncated = next.truncated;
		this.error = false;
	},

	/* A missing method or a failed call keeps what is known; no first
	   timestamp means nothing is recorded. */
	applyChanges(day, reply) {
		if (!reply || !Array.isArray(reply.items)) return;
		const first = reply.first == null ? NaN : Number(reply.first);
		this.first = Number.isFinite(first) && first > 0 ? first : null;
		if (day) this.changes.set(day, changeEvents(reply));
	},

	async loadDay(day) {
		if (this.first == null || (this.changes.has(day) && day !== dateKey(new Date()))) return;
		const from = dayStart(day);
		const reply = await Promise.resolve().then(() => callChanges(from, Math.min(nowSec(), from + 86399))).catch(() => null);
		this.applyChanges(day, reply);
		this.draw();
	},

	/* Devices as recorded at one time; null returns to live. */
	async setAt(time) {
		if (time == null || this.first == null) {
			this.at = null;
			this.atState = null;
			this.draw();
			return;
		}
		const t = Math.round(Math.max(this.first, Math.min(nowSec(), time)));
		const seq = ++this.atSeq;
		const day = eventDay(t);
		this.at = t;
		if (day !== this.date) {
			this.date = day;
			this.loadDay(day);
		}
		this.draw();
		const reply = await Promise.resolve().then(() => callState(t)).catch(() => null);
		if (seq !== this.atSeq) return;
		this.atState = reply && Array.isArray(reply.clients) ? reply : { clients: [] };
		this.drawAt();
	},

	async refresh() {
		if (this.refreshing) return;
		this.refreshing = true;
		let reply = null;
		let snap = null;

		try {
			const today = dateKey(new Date());
			const jobs = [
				Promise.resolve().then(() => callEvents()).catch(() => null),
				Promise.resolve().then(() => callChanges(dayStart(today), nowSec())).catch(() => null)
			];
			if (Date.now() - this.snapAt > 60000) jobs.push(data.load(true, { bandwidth: false }).catch(() => null));
			const result = await Promise.all(jobs);
			reply = result[0];
			this.applyChanges(today, result[1]);
			snap = result[2] || null;
			if (jobs.length > 2 && !Array.isArray(snap?.clients)) this.clients = [];
		} finally {
			this.refreshing = false;
		}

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
			this.applyReply(reply);
		} else if (!this.events.length) {
			this.error = true;
		}
		this.draw();
	},

	findPort(raw) {
		const s = cleanText(raw);
		if (!s) return null;
		const low = s.toLowerCase();
		return this.ports.find((p) => String(p.device || '').toLowerCase() === low) ||
			this.ports.find((p) => String(p.label || '').toLowerCase() === low) ||
			this.ports.find((p) => String(p.label || '') === data.portLabel(s)) || null;
	},

	addressKey(raw) {
		const s = String(raw || '').toLowerCase();
		return data.isIp6?.(s) ? data.v6expand(s).replace(/(^|:)0+(?=[0-9a-f])/g, '$1') || s : s;
	},

	findClient(raw) {
		const s = cleanText(raw);
		if (!s) return null;
		const up = s.toUpperCase();
		const low = this.addressKey(s);
		return this.clients.find((c) => String(c.mac || '').toUpperCase() === up) ||
			this.clients.find((c) => (c.ipaddrs || []).concat(c.ip6addrs || [], c.ip ? [ c.ip ] : [])
				.some((a) => this.addressKey(a) === low)) || null;
	},

	keyOf(raw, category) {
		const s = cleanText(raw);
		if (!s) return '';
		const port = this.findPort(s);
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
		const port = this.findPort(s);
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
			key: this.keyOf(s),
			label: s,
			href: null,
			icon: CAT_ICON[category] || 'monitor-smartphone',
			port: null,
			client: null
		};
	},

	infoForEvent(event) {
		const info = this.infoForRaw(event.device, event.category);
		if (event.name && !info.client && !info.port) info.label = event.name;
		return info;
	},

	/* One day of log events and recorded changes. A log line that repeats a
	   recorded change for the same device within a minute is dropped. */
	dayEvents(day = this.date) {
		const logs = this.events.filter((e) => eventDay(e.time) === day);
		const changes = this.changes.get(day) || [];
		if (!changes.length) return logs;
		const kept = logs.filter((e) => {
			const key = this.eventKey(e);
			const tone = toneOf(e);
			return !key.startsWith('mac:') || !changes.some((c) => 'mac:' + c.device === key && c.tone === tone && Math.abs(c.time - e.time) <= 60);
		});
		return changes.concat(kept).sort((a, b) => b.time - a.time);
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
		} catch (e) {}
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
		this.draw();
		this.loadDay(this.date);
		this.rail.querySelector(`[data-day="${this.date}"]`)?.scrollIntoView?.({ block: 'nearest' });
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

		const side = E('div', { class: 'ew-tl-side' }, [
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
				const [ h, m, s ] = String(ev.target.value).split(':').map(Number);
				if (Number.isFinite(h)) this.setAt(dayStart(this.date) + h * 3600 + (m || 0) * 60 + (s || 0));
			}
		});

		const mobile = E('div', { class: 'ew-tl-mobile' }, [
			E('div', { class: 'ew-tl-mobile-head' }, [
				E('h1', {}, [ _('Timeline') ]),
				E('a', { class: 'ew-tl-allports', href: L.url('admin/ports') + '#ports' }, [ data.icon('ethernet-port'), _('All ports') ])
			]),
			E('div', { class: 'ew-tl-mfilters' }, [ this.mCat, this.mDev ]),
			E('div', { class: 'ew-tl-mdate' }, [
				E('label', { class: 'ew-tl-mdate-pick' }, [ data.icon('calendar-days'), this.mDateLabel, this.mDateInput ]),
				this.mTime,
				this.mCount
			])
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
			dateControl
		]);

		this.rail = E('aside', {
			class: 'ew-tl-rail',
			'aria-label': _('Events by hour'),
			click: (ev) => this.railClick(ev),
			keydown: (ev) => this.railKey(ev)
		});
		this.atBox = E('section', { class: 'ew-tl-at', hidden: '' });
		this.noHistory = E('p', { class: 'ew-tl-nohistory', hidden: '' }, [
			_('To see past device states, turn on Keep timeline events in '),
			E('a', { href: L.url('admin/insights') }, [ _('Insights › Collection settings') ]), '.'
		]);
		this.eventsBox = E('div', { class: 'ew-tl-events', role: 'list' });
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
		const list = E('div', { class: 'ew-tl-list' }, [ this.noHistory, this.atBox, cols, this.eventsBox, this.stateBox, this.foot ]);
		const body = E('div', { class: 'ew-tl-body' }, [ this.rail, list ]);
		const main = E('section', { class: 'ew-tl-main' }, [ head, body ]);

		this.root = E('div', { class: 'ew-timeline' }, [ phonebar, mobile, main ]);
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

	draw() {
		const today = dateKey(new Date());
		const dateEvents = this.dayEvents();
		const devFiltered = this.deviceKey ? dateEvents.filter((e) => this.eventKey(e) === this.deviceKey) : dateEvents;
		const shown = this.category ? devFiltered.filter((e) => e.category === this.category) : devFiltered;
		const counts = { all: devFiltered.length };
		CATS.forEach(([ id ]) => counts[id] = 0);
		devFiltered.forEach((e) => { counts[e.category] = (counts[e.category] || 0) + 1; });

		const selectedInfo = this.deviceKey ? this.infoForRaw(this.deviceKey.replace(/^[^:]+:/, ''), this.category) : null;
		const title = selectedInfo ? selectedInfo.label :
			this.category ? (CATS.find(([ id ]) => id === this.category) || [ null, _('Today’s events') ])[1] :
			this.date === today ? _('Today’s events') : dateShort(this.date);
		const dateText = this.date === today ? _('Today, %s').format(dateShort(this.date)) :
			this.date === shiftDate(today, -1) ? _('Yesterday, %s').format(dateShort(this.date)) :
			dateShort(this.date);

		dom.content(this.title, [ title ]);
		this.count.textContent = countLabel(shown.length);
		this.mCount.textContent = countLabel(shown.length);
		dom.content(this.dateLabel, [ dateText ]);
		dom.content(this.mDateLabel, [ dateText ]);
		this.dateInput.value = this.date;
		this.mDateInput.value = this.date;
		this.dateInput.max = today;
		this.mDateInput.max = today;
		this.mCat.value = this.category || '';
		this.noHistory.hidden = this.first != null;
		this.mTime.hidden = this.first == null;
		this.mTime.value = this.at ? clockOf(this.at) : '';

		this.drawFilters(counts);
		this.drawDevices(dateEvents);
		this.drawRail();
		this.drawAt();
		this.drawEvents(shown, dateEvents);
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
		if (!Array.isArray(dateEvents)) dateEvents = this.dayEvents();
		const map = new Map();
		for (const event of dateEvents) {
			if (this.category && event.category !== this.category) continue;
			const info = this.infoForEvent(event);
			if (!info.key) continue;
			if (!map.has(info.key)) map.set(info.key, Object.assign({ raw: event.device }, info));
		}
		if (this.deviceKey && !map.has(this.deviceKey)) {
			const raw = this.deviceKey.replace(/^[^:]+:/, '');
			const info = this.infoForRaw(raw, this.category);
			map.set(this.deviceKey, Object.assign({ raw, key: this.deviceKey, label: info.label || raw }, info));
		}
		const all = Array.from(map.values()).sort((a, b) => String(a.label).localeCompare(String(b.label), undefined, { numeric: true }));
		const q = this.query;
		const visible = all.filter((item) => !q || item.key === this.deviceKey ||
			[ item.label, item.raw, item.key ].some((v) => String(v || '').toLowerCase().indexOf(q) >= 0));
		this.deviceItems = all;

		const button = (key, label, icon, raw) => E('button', {
			type: 'button',
			class: 'ew-tl-device',
			'aria-pressed': String((this.deviceKey || null) === key),
			'data-focus-id': 'device:' + (key || ''),
			click: () => this.setDevice(key, raw)
		}, [ data.icon(icon), E('span', {}, [ label ]) ]);

		this.replaceContent(this.sideDevices, [
			button(null, _('All devices'), 'monitor-smartphone', ''),
			...visible.map((item) => button(item.key, item.label, item.icon, item.raw))
		]);

		const option = (key, label) => E('option', { value: key }, [ label ]);
		dom.content(this.mDev, [
			option('', _('All devices')),
			...all.map((item) => option(item.key, item.label))
		]);
		this.mDev.value = this.deviceKey || '';
	},

	/* The time ruler: every recorded day, newest first, one row per hour
	   with its events grouped by icon and tone. With history, a click or
	   the arrow keys choose a time. */
	drawRail() {
		const history = this.first != null;
		const now = nowSec();
		const today = dateKey(new Date());
		const days = [];
		if (history) {
			for (let key = today, oldest = eventDay(Math.min(this.first, dayStart(this.date))); days.length < 3660; key = shiftDate(key, -1)) {
				days.push(key);
				if (key <= oldest) break;
			}
		} else {
			days.push(this.date);
		}

		const nodes = [ E('div', { class: 'ew-tl-rail-h' }, [ _('Time') ]) ];
		for (const day of days) {
			let list = this.dayEvents(day);
			if (this.deviceKey) list = list.filter((e) => this.eventKey(e) === this.deviceKey);
			if (this.category) list = list.filter((e) => e.category === this.category);
			const d = parseDateKey(day);
			const prefix = day === today ? _('Today') : day === shiftDate(today, -1) ? _('Yesterday') :
				d.toLocaleDateString(undefined, { weekday: 'short' });
			nodes.push(E('div', { class: 'ew-tl-day-h', 'data-day': day }, [ `${prefix} ${pad(d.getMonth() + 1)}-${pad(d.getDate())}` ]));

			for (let h = day === today ? new Date().getHours() : 23, top = h; h >= 0; h--) {
				const start = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate(), h).getTime() / 1000);
				const groups = new Map();
				for (const e of list) {
					if (e.time < start || e.time >= start + 3600) continue;
					const tone = toneOf(e);
					const icon = e.chip || CAT_ICON[e.category] || 'settings';
					const g = groups.get(icon + '|' + tone) || { icon, tone, n: 0, time: e.time };
					g.n++;
					g.time = Math.max(g.time, e.time);
					groups.set(icon + '|' + tone, g);
				}
				const chips = Array.from(groups.values()).sort((a, b) => TONE_RANK[a.tone] - TONE_RANK[b.tone]).map((g) =>
					E(history ? 'button' : 'span', {
						class: `ew-tl-chip ${g.tone}`, type: history ? 'button' : null, tabindex: history ? '-1' : null,
						'data-time': String(g.time), title: countLabel(g.n)
					}, [ data.icon(g.icon), String(g.n) ]));
				const marker = this.at != null && this.at >= start && this.at < start + 3600 ?
					E('div', { class: 'ew-tl-marker', style: `top:${((1 - (this.at - start) / 3600) * 100).toFixed(1)}%` },
						[ E('span', { class: 'ew-tl-pill' }, [ clockOf(this.at) ]) ]) : '';
				nodes.push(E('div', { class: 'ew-tl-rail-row', 'data-start': String(start) }, [
					E('span', { class: 'ew-tl-hour' }, [ (h % 2 === 0 || h === top) ? `${pad(h)}:00` : '' ]),
					E('span', { class: 'ew-tl-rmark', 'aria-hidden': 'true' }),
					E('span', { class: 'ew-tl-chips' }, chips),
					marker
				]));
			}
		}
		dom.content(this.rail, nodes);

		const at = this.at ?? now;
		const attrs = history ? {
			role: 'slider', tabindex: '0', 'aria-orientation': 'vertical', 'aria-valuemin': String(this.first),
			'aria-valuemax': String(now), 'aria-valuenow': String(at),
			'aria-valuetext': this.at == null ? _('Now') : `${dateShort(eventDay(at))} ${clockOf(at)}`
		} : { role: null, tabindex: null, 'aria-orientation': null, 'aria-valuemin': null, 'aria-valuemax': null, 'aria-valuenow': null, 'aria-valuetext': null };
		for (const [ k, v ] of Object.entries(attrs)) v == null ? this.rail.removeAttribute(k) : this.rail.setAttribute(k, v);
		this.rail.classList.toggle('pick', history);
	},

	railClick(ev) {
		if (this.first == null) return;
		const chip = ev.target.closest('.ew-tl-chip');
		if (chip) return this.setAt(Number(chip.getAttribute('data-time')));
		const row = ev.target.closest('.ew-tl-rail-row');
		if (!row) return;
		const start = Number(row.getAttribute('data-start'));
		const r = row.getBoundingClientRect();
		const frac = r.height ? Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height)) : 1;
		this.setAt(start + Math.min(3599, Math.round((1 - frac) * 3600)));
	},

	railKey(ev) {
		if (this.first == null) return;
		const step = { ArrowUp: 60, ArrowRight: 60, ArrowDown: -60, ArrowLeft: -60, PageUp: 3600, PageDown: -3600 }[ev.key];
		if (ev.key === 'Escape' || ev.key === 'End') {
			ev.preventDefault();
			return this.setAt(null);
		}
		if (!step) return;
		ev.preventDefault();
		const next = (this.at ?? nowSec()) + step;
		if (step > 0 && next >= nowSec()) return this.setAt(null);
		this.setAt(next);
	},

	/* Devices at the chosen time, from the recorded state. */
	drawAt() {
		if (this.at == null) {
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
			const img = data.devImage?.(live?.dev, 32)?.src;
			const sig = c.online ? fmtSignal(c.signal) : '';
			return E('div', { class: 'ew-tl-atrow' + (c.online ? '' : ' off'), role: 'listitem' }, [
				E('span', { class: 'ew-tl-aticon', 'aria-hidden': 'true' }, [ img ? E('img', { src: img, alt: '' }) : data.icon('d-' + (live?.kind || 'generic')) ]),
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
				E('h2', {}, [ _('Devices at %s').format(timeOf(this.at)) ]),
				E('button', { type: 'button', class: 'ew-tl-now', 'data-focus-id': 'at:now', click: () => this.setAt(null) }, [ _('Now') ])
			]),
			!state ? E('p', { class: 'ew-tl-note' }, [ _('Loading…') ]) :
				rows.length ? E('div', { role: 'list' }, rows) : E('p', { class: 'ew-tl-note' }, [ _('No devices recorded at this time.') ])
		]);
	},

	drawEvents(shown, dateEvents) {
		if (!shown.length) {
			const title = this.error && !this.events.length ? _('Timeline unavailable') :
				this.error ? _('Could not refresh events') :
				this.category || this.deviceKey ? _('No events match these filters') : _('No events recorded');
			const text = this.error && !this.events.length ? _('Could not load events. Try again.') :
				this.category || this.deviceKey ? _('Try another event type or device.') :
				this.date !== dateKey(new Date()) ? _('No events recorded for this day.') : _('Events appear here as devices and services change state.');
			this.replaceContent(this.eventsBox, [ E('div', { class: 'ew-tl-empty' }, [ E('strong', {}, [ title ]), E('span', {}, [ text ]) ]) ]);
			return;
		}

		const rows = shown.map((event) => {
			const info = this.infoForEvent(event);
			const tone = toneOf(event);
			const source = /^hostapd$/i.test(event.source) ? '' : event.source;
			const sig = fmtSignal(event.signal);
			const signal = sig || source || this.hostname || '';
			const detail = this.eventDetail(event);
			const focusId = 'event:' + [ event.time, event.category, info.key, event.action, event.detail ].join('|');
			const label = info.href ? E('a', { href: info.href, 'data-focus-id': focusId }, [ info.label ]) : info.label;
			return E('div', { class: 'ew-tl-ev', role: 'listitem', 'data-category': event.category }, [
				E('span', { class: 'ew-tl-time' }, [ timeOf(event.time) ]),
				E('span', { class: 'ew-tl-icon', 'aria-hidden': 'true' }, [ data.icon(info.icon) ]),
				E('span', { class: 'ew-tl-dev' }, [ label ]),
				E('span', { class: `ew-tl-act ${tone}` }, [ event.action || '-' ]),
				E('span', { class: 'ew-tl-detail' }, event.meta ?
					[ E('span', {}, [ detail ]), E('span', { class: 'ew-tl-meta' }, [ event.meta ]) ] : [ detail ]),
				E('span', { class: 'ew-tl-signal' + (sig ? ' ' + signalTone(event.signal) : '') }, [ signal ])
			]);
		});
		this.replaceContent(this.eventsBox, rows);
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
		nodes.push(E('button', {
			type: 'button',
			class: 'ew-tl-more',
			'data-focus-id': 'foot:previous',
			click: () => this.setDate(shiftDate(this.date, -1))
		}, [ _('Previous day') ]));
		this.replaceContent(this.foot, nodes);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
