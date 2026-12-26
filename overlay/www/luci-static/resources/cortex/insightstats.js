'use strict';
'require baseclass';
'require rpc';
'require dom';
'require cortex.data as data';
'require cortex.chart as chart';

/*
 * Insights summary below Regions: live upload/download throughput from
 * cortex.live history, top DNS domains from the optional activity
 * snapshot, and active client traffic from the router snapshot.
 * Styles: cortex/app.css. Licensed to the public under the Apache License 2.0.
 */

const liveHistory = rpc.declare({
	object: 'cortex.live', method: 'history', params: [ 'uplink', 'source' ], nobatch: true, reject: true
});
const readActivity = rpc.declare({
	object: 'easywrt.activity', method: 'snapshot', reject: true
});

function getLoader() {
	if (typeof L != 'undefined' && L && typeof L.require == 'function') return L;
	if (typeof window != 'undefined' && window.L && typeof window.L.require == 'function') return window.L;
	return null;
}

function fmtRate(v) {
	if (data && typeof data.fmtRate === 'function') return data.fmtRate(v);
	return String(Math.round(v || 0)) + ' bps';
}

function fmtBytes(v) {
	if (data && typeof data.fmtBytes === 'function') return data.fmtBytes(v);
	return String(Math.round(v || 0)) + ' B';
}

function number(v) {
	if (v == null || v === '') return null;
	const n = Number(v);
	return Number.isFinite(n) ? n : null;
}

function counter(v) {
	return (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v))) &&
		Number.isSafeInteger(+v) && +v >= 0;
}

function validPair(pair) {
	return Array.isArray(pair) && counter(pair[0]) && counter(pair[1]);
}

function wanDev(i) {
	const name = [ i?.device, i?.l3_device ].find((n) => n && !String(n).startsWith('@'));
	return name && { name, facing: false };
}

/* The same interface choice as the dashboard's Internet source. */
function uplinkDev(s) {
	const u = s?.uplink;
	const active = u?.kind != 'lan' && u?.iface;
	const rank = (i) => {
		const primary = i === active || (active && i.interface === active.interface);
		const routes = (i.route || []).filter((r) => r.mask == 0 && [ '0.0.0.0', '::' ].includes(r.target));
		const route = routes.find((r) => r.target == '0.0.0.0') || routes[0];
		return [ primary ? 0 : 1, route ? (route.target == '::' ? 1 : 0) : 2,
			+(route?.metric ?? i.metric ?? 0), i.interface == 'wan' ? 0 : 1 ];
	};
	const list = [ active, ...(Array.isArray(s?.wans) ? s.wans : []) ]
		.filter((i) => i?.up && i.interface != 'lan' &&
			![ i.proto, s.netcfg?.[i.interface]?.proto ].some((p) => [ 'wireguard', 'openvpn', 'tun' ].includes(p)) &&
			!/^(?:tun|wg|tap)\d+$/.test(i.l3_device || i.device) && wanDev(i))
		.sort((a, b) => {
			const x = rank(a), y = rank(b);
			return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3] - y[3];
		}).map(wanDev);

	if (list[0]) return list[0];
	if (u?.kind != 'lan' || !s?.lan) {
		const fallback = u?.name || u?.device || u?.l3_device ||
			u?.iface?.device || u?.iface?.l3_device || u?.iface?.interface;
		return fallback ? { name: fallback, facing: !!u.facing } : null;
	}
	const up = (Array.isArray(s.ports) ? s.ports : []).filter((p) => p.up && p.device);
	if (up.length == 1) return { name: up[0].device, facing: false };
	const name = s.lan.l3_device || s.lan.device;
	return name ? { name, facing: true } : null;
}

function historyRates(reply, facing) {
	const rows = Array.isArray(reply?.rows) ? reply.rows : [];
	const times = [], downs = [], ups = [];
	if (!counter(reply?.t)) return { times, values: [ downs, ups ] };
	const end = +reply.t, offset = Date.now() - end;
	let prev = null;

	rows.forEach((row) => {
		if (!Array.isArray(row)) return;
		const t = Number(row[0]);
		if (!Number.isFinite(t) || t < 0 || t > end) return;
		if (!validPair(row[1])) {
			prev = null;
			return;
		}
		if (prev && t <= prev.t) return;
		const rx = +row[1][0], tx = +row[1][1];
		let down = null, up = null;

		if (prev && t - prev.t <= 5000 && rx >= prev.rx && tx >= prev.tx) {
			const dt = (t - prev.t) / 1000;
			down = (facing ? tx - prev.tx : rx - prev.rx) * 8 / dt;
			up = (facing ? rx - prev.rx : tx - prev.tx) * 8 / dt;
		}
		times.push(t + offset);
		downs.push(down);
		ups.push(up);
		prev = { t, rx, tx };
	});

	return { times, values: [ downs, ups ] };
}

function domainRows(snapshot) {
	if (!snapshot || typeof snapshot !== 'object') return [];
	if (snapshot.error || snapshot.enabled === false || snapshot.available === false ||
	    snapshot.stale === true || snapshot.unavailable === true) return [];

	const list = Array.isArray(snapshot.domains) ? snapshot.domains : [];
	const rows = [];

	list.forEach((d) => {
		if (!d || typeof d !== 'object') return;
		const name = typeof d.name === 'string' ? d.name.trim() : '';
		const queries = number(d.queries);
		if (!name || queries == null || queries <= 0) return;
		rows.push({ name, queries: Math.round(queries) });
	});
	rows.sort((a, b) => b.queries - a.queries || a.name.localeCompare(b.name));
	return rows.slice(0, 8);
}

function clientRows(snap) {
	const list = Array.isArray(snap?.clients) ? snap.clients : [];
	const bytes = [], rates = [];

	list.forEach((c) => {
		if (!c || typeof c !== 'object' || c.online === false) return;
		const name = c.display || c.name || c.hostname || c.ip || c.mac;
		if (!name) return;

		const rx = number(c.rx_bytes), tx = number(c.tx_bytes);
		const totalBytes = (rx || 0) + (tx || 0);
		if ((rx != null || tx != null) && totalBytes > 0) {
			bytes.push({ name: String(name), value: totalBytes });
			return;
		}

		const down = number(c.down), up = number(c.up), activity = number(c.activity);
		const rate = (down != null || up != null) ? (down || 0) + (up || 0) : activity;
		if (rate != null && rate > 0) rates.push({ name: String(name), value: rate });
	});

	if (bytes.length) {
		bytes.sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
		return { bytes: true, rows: bytes.slice(0, 8) };
	}
	rates.sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
	return { bytes: false, rows: rates.slice(0, 8) };
}

function table(headers, rows) {
	return E('div', { class: 'u-tbl-viewport', style: 'overflow-x:auto' }, [
		E('table', { class: 'u-tbl' }, [
			E('thead', {}, [ E('tr', {}, headers.map((h) => E('th', {}, [ h ]))) ]),
			E('tbody', {}, rows.map((cells) => E('tr', {}, cells.map((cell) => E('td', {}, [ cell ])))))
		])
	]);
}

function create(snap, liveChart = true) {
	let currentSnap = snap || {};
	let domains = null;
	let historyId = 0, activityId = 0;
	let chartMod = null, chartObj = null, chartChecked = false;
	const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

	const root = E('div', { class: 'u-ins' });
	const legendHost = E('span');
	const chartHost = E('div');
	const chartNote = E('p', { class: 'u-note', role: 'status', hidden: '' });
	const chartBar = E('div', { class: 'u-chart-bar' }, [
		E('div', { class: 'u-chart-title' }, [ E('strong', {}, [ _('Throughput') ]) ]),
		legendHost
	]);
	const throughputCard = E('section', { class: 'u-ins u-card' }, [ chartBar, chartHost, chartNote ]);
	const rankingsHost = E('div');
	if (liveChart) root.appendChild(throughputCard);
	root.appendChild(rankingsHost);

	function setNote(text) {
		dom.content(chartNote, text ? [ text ] : []);
		chartNote.hidden = !text;
	}

	function initChart(mod) {
		if (!mod || chartObj) return chartObj;
		chartMod = mod;
		chartObj = mod.create({
			title: _('Throughput'),
			height: 160,
			curve: 'linear',
			values: true,
			series: [
				{ label: _('Download'), cls: 'down', arrow: '↓' },
				{ label: _('Upload'), cls: 'up', arrow: '↑' }
			],
			fmt: (v) => fmtRate(v)
		});
		if (chartObj?.legend) dom.content(legendHost, chartObj.legend);
		return chartObj;
	}

	function ensureChart() {
		if (chartObj) return Promise.resolve(chartMod);
		const direct = typeof chart !== 'undefined' && chart && typeof chart.create === 'function' ? chart : null;
		if (direct) {
			initChart(direct);
			return Promise.resolve(chartMod);
		}
		if (chartChecked) return Promise.resolve(null);
		const L = getLoader();
		if (!L) { chartChecked = true; return Promise.resolve(null); }
		let pending;
		try { pending = L.require('cortex.chart'); } catch (e) { chartChecked = true; return Promise.resolve(null); }
		return Promise.resolve(pending).catch(() => null).then((mod) => {
			chartChecked = true;
			if (mod && typeof mod.create === 'function') initChart(mod);
			return chartMod;
		});
	}

	function drawRankings() {
		const kids = [];
		if (domains && domains.length) {
			kids.push(E('section', { class: 'u-ins u-card' }, [
				E('h3', { class: 'u-card-t' }, [ _('Top domains') ]),
				table([ _('Domain'), _('DNS queries') ], domains.map((d) => [
					d.name, d.queries.toLocaleString()
				]))
			]));
		}
		const clients = clientRows(currentSnap);
		if (clients.rows.length) {
			kids.push(E('section', { class: 'u-ins u-card' }, [
				E('h3', { class: 'u-card-t' }, [ _('Active clients') ]),
				table([ _('Client'), clients.bytes ? _('Traffic') : _('Current rate') ], clients.rows.map((c) => [
					c.name, clients.bytes ? fmtBytes(c.value) : fmtRate(c.value)
				]))
			]));
		}
		dom.content(rankingsHost, kids);
	}

	function loadHistory() {
		const id = ++historyId;
		const dev = uplinkDev(currentSnap);
		if (!dev) {
			setNote(_('No active Internet interface was detected.'));
			chartHost.hidden = true;
			legendHost.hidden = true;
			return Promise.resolve();
		}
		return Promise.resolve().then(() => liveHistory(dev.name, '')).then(async (reply) => {
			if (id !== historyId) return;
			const mod = await ensureChart();
			if (id !== historyId) return;
			if (!reply || typeof reply !== 'object') {
				chartHost.hidden = true;
				legendHost.hidden = true;
				setNote(_('Throughput history is unavailable.'));
				return;
			}
			const dataPoints = historyRates(reply, dev.facing);
			const rates = dataPoints.values[0].filter((v) => v != null).length +
				dataPoints.values[1].filter((v) => v != null).length;
			if (!rates) {
				chartHost.hidden = true;
				legendHost.hidden = true;
				setNote(_('Waiting for live traffic.'));
				return;
			}
			if (!mod || !chartObj) {
				chartHost.hidden = true;
				legendHost.hidden = true;
				setNote(_('Throughput chart unavailable.'));
				return;
			}
			let labels = [];
			if (typeof mod.labels === 'function') {
				try { labels = mod.labels(dataPoints.times, 60, clock); } catch (e) { labels = []; }
			}
			try {
				chartObj.update({ times: dataPoints.times, values: dataPoints.values, labels });
			} catch (e) {
				chartHost.hidden = true;
				legendHost.hidden = true;
				setNote(_('Throughput chart unavailable.'));
				return;
			}
			setNote('');
			chartHost.hidden = false;
			legendHost.hidden = false;
			if (chartObj.node && chartHost.firstChild !== chartObj.node)
				dom.content(chartHost, chartObj.node);
		}, () => {
			if (id !== historyId) return;
			chartHost.hidden = true;
			legendHost.hidden = true;
			setNote(_('Throughput history is unavailable.'));
		});
	}

	function loadActivity() {
		const id = ++activityId;
		return Promise.resolve().then(() => readActivity()).then((reply) => {
			if (id !== activityId) return;
			domains = domainRows(reply);
			drawRankings();
		}, () => {
			if (id !== activityId) return;
			domains = [];
			drawRankings();
		});
	}

	function refresh(nextSnap) {
		if (nextSnap !== undefined) {
			currentSnap = nextSnap || {};
			drawRankings();
		}
		return Promise.all([ liveChart ? loadHistory() : null, loadActivity() ]);
	}

	drawRankings();
	refresh();
	return { node: root, chart: throughputCard, lists: rankingsHost, refresh };
}

return baseclass.extend({ create });
