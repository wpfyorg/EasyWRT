'use strict';
'require view';
'require dom';
'require fs';
'require ui';
'require cortex.data as data';
'require cortex.ui as cui';
// Modified by EasyWRT on 2026-12-20; based on luci-cortex by dtechterminal.

/*
 * Cortex events: the system log (logread) as a dense table with a
 * category, the reporting program, the message, a four-step severity bar
 * and the time. The plain System Log and Kernel Log tabs stay next to it.
 * Licensed to the public under the Apache License 2.0.
 */

const MAX = 500;

/* syslog priority -> 1 (info) .. 4 (error and worse) */
const LEVEL = { emerg: 4, alert: 4, crit: 4, err: 4, warn: 3, warning: 3, notice: 2, info: 1, debug: 1 };
const LEVEL_NAME = [ null, _('Info'), _('Notice'), _('Warning'), _('Error') ];

const CATEGORY = {
	kern: _('System'), user: _('Programs'), daemon: _('Services'), auth: _('Security'), authpriv: _('Security'),
	cron: _('Scheduler'), syslog: _('Logging'), mail: _('Services'), news: _('Services'), lpr: _('Services')
};

const WINDOWS = [ [ 0, _('All retained') ], [ 1, _('Last hour') ], [ 24, _('Last 24 hours') ] ];

function eventType(program, msg) {
	if (program === 'netifd') {
		if (/link is down/i.test(msg)) return _('Network link down');
		if (/link is up/i.test(msg)) return _('Network link up');
		return _('Network interface');
	}
	if (program === 'hostapd') return _('WiFi access point');
	if (program === 'dnsmasq-dhcp' || program === 'odhcpd') return _('Address assignment');
	if (program === 'dropbear') return _('SSH');
	return program;
}

function parse(text) {
	const out = [];

	String(text || '').split('\n').forEach((l, i) => {
		/* the logread line format: cortex/ui.js parseLog() */
		const m = cui.parseLog(l);

		if (!m)
			return;

		const program = m.tag.replace(/\[\d+\]$/, '');

		out.push({
			id: i,
			t: m.t,
			facility: m.fac,
			cat: CATEGORY[m.fac] || m.fac,
			level: LEVEL[m.prio] || 1,
			prog: program,
			event: eventType(program, m.msg),
			msg: m.msg
		});
	});

	return out.reverse();
}

function sevBar(n) {
	return E('span', { 'class': `u-sev s${n}`, 'data-tip': LEVEL_NAME[n], 'role': 'img', 'aria-label': LEVEL_NAME[n] }, [ E('i'), E('i'), E('i'), E('i') ]);
}

function when(d) {
	const now = new Date();
	const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
	const diff = Math.round((day(now) - day(d)) / 86400000);
	const time = data.fmtDateTime(d.getTime() / 1000, { format: Object.assign({ second: '2-digit' }, data.TIMEOFDAY) });

	if (diff == 0) return `${_('Today at')} ${time}`;
	if (diff == 1) return `${_('Yesterday at')} ${time}`;

	return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${time}`;
}

const GROUPS = [
	[ 'cat', _('Category'), (r) => r.cat ],
	[ 'event', _('Events'), (r) => r.event ]
];

return view.extend({
	load() {
		return Promise.all([
			data.useStyles(),
			L.resolveDefault(fs.exec_direct('/sbin/logread'), null)
		]).then((r) => r[1]);
	},

	render(text) {
		this.rows = parse(text);
		this.ok = text != null;
		this.query = '';
		this.filters = {};
		this.minLevel = 0;
		this.hours = 0;

		this.table = new cui.Table([
			{ key: 'cat', title: _('Category'), cls: 'u-c-cat' },
			{ key: 'event', title: _('Event'), cls: 'u-c-prog' },
			/* LG05: one dense line per event on every width; the list scrolls sideways */
			{ key: 'msg', title: _('Description'), fixed: true, phone: true, action: true, cls: 'u-c-msg' },
			{ key: 'level', title: _('Severity'), phone: true, render: (r) => sevBar(r.level) },
			{ key: 't', title: _('Date / Time'), value: (r) => r.t.getTime(), render: (r) => when(r.t) }
		], { id: 'logs', rowKey: 'id', noun: _('Events'), onclick: (r) => this.detail(r),
			noData: [ _('No events yet'), _('The system log is empty.') ],
			unavailable: () => this.ok ? null : [ _('Log unavailable'), _('The system log could not be read.') ] });

		this.groupsBox = E('div');
		this.note = E('p', { 'class': 'u-tbl-note' });
		const resetPage = () => { this.table.page = 0; this.draw(); };
		const search = cui.search(_('Search events'), q => { this.query = q; resetPage(); });
		const severity = E('select', { class: 'cbi-input-select', 'aria-label': _('Severity'),
			change: ev => { this.minLevel = +ev.target.value; resetPage(); }
		}, [_('All severities'), _('Notice and higher'), _('Warnings and errors'), _('Errors only')].map((label, i) =>
			E('option', { value: String(i ? i + 1 : 0) }, [label])));
		const range = E('select', { class: 'cbi-input-select', 'aria-label': _('Time range'),
			change: ev => { this.hours = +ev.target.value; resetPage(); }
		}, WINDOWS.map(([value, label]) => E('option', { value: String(value) }, [label])));
		this.clear = E('button', { type: 'button', class: 'u-link', click: () => {
			search.querySelector('input').value = this.query = '';
			this.filters = {};
			this.minLevel = this.hours = 0;
			range.value = severity.value = '0';
			resetPage();
		} }, [_('Clear filters')]);
		this.reload = E('button', { type: 'button', class: 'btn', click: () => this.refresh() }, [_('Refresh')]);
		this.export = E('button', { type: 'button', class: 'btn', click: () => this.download() }, [_('Download CSV')]);
		this.summary = E('span', { role: 'status' });
		const phonebar = cui.side([
			E('div', { class: 'u-log-actions' }, [range, severity]),
			this.groupsBox,
			cui.links([
				[ _('Customize Columns'), () => this.table.customize() ],
				[ _('System Log'), () => { location.href = L.url('admin/status/logs/syslog'); } ],
				[ _('Kernel Log'), () => { location.href = L.url('admin/status/logs/dmesg'); } ],
				[ _('DNS Activity'), () => { location.href = L.url('admin/settings/activity'); } ],
				[ _('Traffic insights'), () => { location.href = L.url('admin/insights'); } ]
			])
		]);
		this.draw();
		data.poll(() => this.refresh(), 15);
		return E('div', { class: 'u-list u-logs' }, [phonebar,
			E('div', { class: 'u-log-actions' }, [search, this.clear, this.reload, this.export]),
			this.summary, this.table.node, E('div', { class: 'u-tbl-bar' }, [this.table.foot, this.note])]);
	},

	detail(event) {
		ui.showModal(event.event, [
			...cui.kv([ [ _('Program'), event.prog ], [ _('Facility'), event.facility ], [ _('Severity'), LEVEL_NAME[event.level] ],
				[ _('Date / Time'), event.t.toLocaleString() ] ]),
			E('pre', {}, [ event.msg ]),
			E('div', { 'class': 'button-row' }, [ E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Close') ]) ])
		]);
	},

	download() {
		const header = [ _('Date / Time'), _('Category'), _('Event'), _('Program'), _('Severity'), _('Description') ];
		const rows = (this.filteredRows || []).map((r) => [ r.t.toISOString(), r.cat, r.event, r.prog, LEVEL_NAME[r.level], r.msg ]);
		cui.downloadCSV('cortex-events.csv', [ header, ...rows ]);
	},

	refresh() {
		if (this.reload.disabled) return Promise.resolve();
		this.reload.disabled = true;
		return L.resolveDefault(fs.exec_direct('/sbin/logread'), null).then(text => {
			this.ok = text != null;
			if (this.ok) this.rows = parse(text);
			this.draw();
		}).finally(() => { this.reload.disabled = false; });
	},

	draw() {
		const q = this.query;
		const earliest = this.hours ? Date.now() - this.hours * 3600000 : 0;
		const available = this.rows;
		const searched = available.filter((r) => r.t.getTime() >= earliest && r.level >= this.minLevel &&
			(!q || [ r.msg, r.prog, r.cat, r.event ].some((v) => String(v).toLowerCase().indexOf(q) >= 0)));
		const rows = searched.filter((r) => GROUPS.every(([ id, , fn ]) => !this.filters[id] || this.filters[id].indexOf(fn(r)) >= 0));

		const filtered = !!(q || this.hours || this.minLevel || Object.keys(this.filters).length);
		this.clear.hidden = !filtered;
		this.export.disabled = !rows.length;
		this.summary.textContent = !this.ok ? (available.length ? _('Refresh failed. Showing the last available events.') : _('Unable to read events. Try Refresh.')) :
			_('%d of %d retained events').format(rows.length, available.length) + ' · ' + _('Refreshes every 15 seconds');

		dom.content(this.groupsBox, GROUPS.map(([ id, title, fn ]) => {
			const counts = Object.create(null);

			searched.forEach((r) => { const v = fn(r); if (v != null) counts[v] = (counts[v] || 0) + 1; });

			const keys = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);

			const visible = [...new Set([...(this.filters[id] || []), ...keys.slice(0, 15)])];
			return visible.length ? cui.group(`logs.${id}`, title, visible.map((k) => cui.check(k, counts[k] || 0, (this.filters[id] || []).indexOf(k) >= 0, (on) => {
				const f = (this.filters[id] || []).filter((x) => x != k);

				if (on) f.push(k);
				if (f.length) this.filters[id] = f; else delete this.filters[id];

				this.table.page = 0;
				this.draw();
			}))) : '';
		}));

		this.filteredRows = rows;
		this.table.update(rows.slice(0, MAX), filtered);

		this.note.textContent = rows.length > MAX ? _('Newest %d of %d shown').format(MAX, rows.length) : '';
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
