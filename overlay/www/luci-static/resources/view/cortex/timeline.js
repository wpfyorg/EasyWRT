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
 * main column shows the day on an hour rail and the event list.
 * Licensed to the public under the Apache License 2.0.
 */

const callEvents = rpc.declare({ object: 'easywrt.timeline', method: 'events', expect: { '': {} } });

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

function fmtSignal(value) {
	const s = cleanText(value);
	if (!s) return '';
	if (/^-?\d+(\.\d+)?$/.test(s)) return `${s.replace('-', '−')} dBm`;
	return s;
}

function toneOf(event) {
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
		const [ , , snap, reply ] = await Promise.all([
			data.useStyles(),
			data.loadCss('timeline'),
			data.load(false, { bandwidth: false }).catch(() => null),
			callEvents().catch(() => null)
		]);
		return { snap, reply };
	},

	render(loaded) {
		const snap = loaded?.snap || {};
		this.clients = Array.isArray(snap.clients) ? snap.clients : [];
		this.ports = Array.isArray(snap.ports) ? snap.ports : [];
		this.hostname = snap.board?.hostname || '';
		this.snapAt = Date.now();
		this.events = [];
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

	async refresh() {
		if (this.refreshing) return;
		this.refreshing = true;
		let reply = null;
		let snap = null;

		try {
			const jobs = [ Promise.resolve().then(() => callEvents()).catch(() => null) ];
			if (Date.now() - this.snapAt > 60000) jobs.push(data.load(true, { bandwidth: false }).catch(() => null));
			const result = await Promise.all(jobs);
			reply = result[0];
			snap = result[1] || null;
			if (jobs.length > 1 && !Array.isArray(snap?.clients)) this.clients = [];
		} finally {
			this.refreshing = false;
		}

		if (snap) {
			this.clients = Array.isArray(snap.clients) ? snap.clients : this.clients;
			this.ports = Array.isArray(snap.ports) ? snap.ports : this.ports;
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
		return this.infoForRaw(event.device, event.category);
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

		const mobile = E('div', { class: 'ew-tl-mobile' }, [
			E('div', { class: 'ew-tl-mobile-head' }, [
				E('h1', {}, [ _('Timeline') ]),
				E('a', { class: 'ew-tl-allports', href: L.url('admin/ports') + '#ports' }, [ data.icon('ethernet-port'), _('All ports') ])
			]),
			E('div', { class: 'ew-tl-mfilters' }, [ this.mCat, this.mDev ]),
			E('div', { class: 'ew-tl-mdate' }, [
				E('label', { class: 'ew-tl-mdate-pick' }, [ data.icon('calendar-days'), this.mDateLabel, this.mDateInput ]),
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

		this.rail = E('aside', { class: 'ew-tl-rail', 'aria-label': _('Events by hour') });
		this.eventsBox = E('div', { class: 'ew-tl-events', role: 'list' });
		this.stateBox = E('div', { class: 'ew-tl-state', hidden: '' });
		this.foot = E('div', { class: 'ew-tl-foot' });
		const cols = E('div', { class: 'ew-tl-cols', 'aria-hidden': 'true' }, [
			E('span', {}, [ _('Time') ]),
			E('span', {}, [ _('Device or service') ]),
			E('span', {}, [ _('Event') ]),
			E('span', {}, [ _('Connection') ]),
			E('span', {}, [ _('Signal or router') ])
		]);
		const list = E('div', { class: 'ew-tl-list' }, [ cols, this.eventsBox, this.stateBox, this.foot ]);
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
		const dateEvents = this.events.filter((e) => eventDay(e.time) === this.date);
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

		this.drawFilters(counts);
		this.drawDevices(dateEvents);
		this.drawRail(shown);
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
		if (!Array.isArray(dateEvents)) dateEvents = this.events.filter((e) => eventDay(e.time) === this.date);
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

	drawRail(shown) {
		const byHour = Array.from({ length: 24 }, () => []);
		shown.forEach((event) => byHour[new Date(event.time * 1000).getHours()].push(event));
		const rows = [];
		for (let h = 23; h >= 0; h--) {
			const list = byHour[h];
			rows.push(E('div', { class: 'ew-tl-rail-row' }, [
				E('span', { class: 'ew-tl-hour' }, [ (h % 2 === 0 || h === 23) ? `${pad(h)}:00` : '' ]),
				E('span', { class: 'ew-tl-rmark', 'aria-hidden': 'true' }),
				E('span', { class: 'ew-tl-dots', 'aria-hidden': 'true' },
					list.slice(0, 6).map((event) => E('i', { class: `ew-tl-dot ${toneOf(event)}` }))),
				E('span', { class: 'ew-tl-rcount' }, [ list.length ? String(list.length) : '' ])
			]));
		}
		dom.content(this.rail, [ E('div', { class: 'ew-tl-rail-h' }, [ _('Time') ]), ...rows ]);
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
			const signal = fmtSignal(event.signal) || event.source || this.hostname || '';
			const focusId = 'event:' + [ event.time, event.category, info.key, event.action, event.detail ].join('|');
			const label = info.href ? E('a', { href: info.href, 'data-focus-id': focusId }, [ info.label ]) : info.label;
			return E('div', { class: 'ew-tl-ev', role: 'listitem', 'data-category': event.category }, [
				E('span', { class: 'ew-tl-time' }, [ timeOf(event.time) ]),
				E('span', { class: 'ew-tl-icon', 'aria-hidden': 'true' }, [ data.icon(info.icon) ]),
				E('span', { class: 'ew-tl-dev' }, [ label ]),
				E('span', { class: `ew-tl-act ${tone}` }, [ event.action || '-' ]),
				E('span', { class: 'ew-tl-detail' }, [ event.detail || '' ]),
				E('span', { class: 'ew-tl-signal' }, [ signal ])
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
