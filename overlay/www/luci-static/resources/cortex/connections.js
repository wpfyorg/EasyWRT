'use strict';
'require baseclass';
'require dom';
'require cortex.data as data';
'require cortex.serviceicons as icons';

/*
 * Read-only live connections for Insights. Rows come from the parent's
 * conntrack snapshot; a null snapshot means the source is unavailable.
 * Styles: cortex/connections.css. Licensed to the public under the Apache
 * License 2.0.
 */

const PAGE_SIZE = 25;

const ROUTES = [
	{ id: 'all', label: _('All routes'), short: _('All') },
	{ id: 'direct', label: _('Direct'), short: _('Direct') },
	{ id: 'vpn', label: _('VPN'), short: _('VPN') },
	{ id: 'unknown', label: _('Unknown'), short: _('Unknown') }
];

const COLS = [
	{ key: 'source', title: _('Device'), cls: 'ew-conn-c-device', value: sourceText },
	{ key: 'destination', title: _('Destination'), cls: 'ew-conn-c-dest', value: destinationText },
	{ key: 'country', title: _('Country'), cls: 'ew-conn-c-country', value: (r) => known(r.country) ? text(r.country) : null },
	{ key: 'protocol', title: _('Protocol'), cls: 'ew-conn-c-proto', value: (r) => protocolText(r) || null },
	{ key: 'route', title: _('Route'), cls: 'ew-conn-c-route', value: (r) => routeKind(r) == 'unknown' ? null : routeKind(r) },
	{ key: 'bytes', title: _('Transfer'), cls: 'ew-conn-c-bytes ew-conn-num', numeric: true, value: (r) => number(r.bytes) },
	{ key: 'packets', title: _('Packets'), cls: 'ew-conn-c-packets ew-conn-num', numeric: true, value: (r) => number(r.packets) }
];

function text(value) {
	return value == null ? '' : String(value).trim();
}

function known(value) {
	const s = text(value);
	return s !== '' && !/^unknown$/i.test(s);
}

function number(value) {
	if (value == null || value === '') return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

function endpoint(ip, port) {
	const host = text(ip);
	if (!host) return '';
	if (port == null || port === '') return host;
	return (host.indexOf(':') >= 0 ? '[' + host + ']' : host) + ':' + port;
}

function sourceText(r) {
	if (known(r.source)) return text(r.source);
	return endpoint(r.src, r.sport) || _('Unknown');
}

function destinationText(r) {
	if (known(r.destination)) return text(r.destination);
	return endpoint(r.dst, r.dport) || _('Unknown');
}

function protocolText(r) {
	return known(r.protocol) ? text(r.protocol).toUpperCase() : '';
}

function routeKind(r) {
	const s = text(r.route);
	if (!s || /^unknown$/i.test(s)) return 'unknown';
	if (/\bdirect\b/i.test(s)) return 'direct';
	if (/\bvpn\b/i.test(s)) return 'vpn';
	return 'unknown';
}

function routeLabel(r) {
	const kind = routeKind(r);
	if (kind == 'direct') return _('Direct');
	if (kind == 'vpn') return _('VPN');
	return known(r.route) ? text(r.route) : _('Unknown');
}

function routeFilter(value) {
	const s = text(value).toLowerCase();
	return s == 'direct' || s == 'vpn' || s == 'unknown' ? s : 'all';
}

function formatLatency(value) {
	if (value == null || value === '') return null;
	if (typeof value === 'number') return Number.isFinite(value) ? `${value} ms` : null;
	const s = text(value);
	if (!s) return null;
	return /^\d+(?:\.\d+)?$/.test(s) ? `${s} ms` : s;
}

function formatBytes(value) {
	const n = number(value);
	return n == null ? '-' : data.fmtBytes(n);
}

function formatPackets(value) {
	const n = number(value);
	return n == null ? '-' : n.toLocaleString();
}

function icon(name, cls) {
	return data && typeof data.icon === 'function' ? data.icon(name, cls) : '';
}

function searchable(r) {
	return [
		r.source, r.destination, r.src, r.dst, r.sport, r.dport, r.country, r.countryCode, r.provider, r.app,
		r.protocol, r.route, r.rule, r.exit, r.domain, sourceText(r), destinationText(r)
	].filter((v) => v != null && v !== '').join(' ').toLowerCase();
}

function baseKey(r) {
	if (r.key != null && r.key !== '') return 'k:' + String(r.key);
	return [ 'c', r.protocol, r.src, r.sport, r.dst, r.dport, r.source, r.destination ]
		.map((v) => v == null ? '' : String(v)).join('\u0001');
}

function deviceId(r) {
	for (const key of [ 'deviceId', 'device_id', 'mac', 'device' ]) {
		const value = text(r[key]);
		if (value && !/^unknown$/i.test(value) && !/^00(?::00){5}$/i.test(value)) return value;
	}
	return known(r.src) ? text(r.src) : null;
}

function timelineUrl(id) {
	const base = typeof L !== 'undefined' && L && typeof L.url === 'function'
		? L.url('admin/timeline') : 'admin/timeline';
	return base + '#device=' + encodeURIComponent(id);
}

return baseclass.extend({
	create(renderDevice, onSearch, countryNote) {
		if (data && typeof data.loadCss === 'function') {
			try { Promise.resolve(data.loadCss('connections')).catch(() => {}); } catch (e) {}
		}

		const state = {
			rows: [], keyed: [], status: 'loading',
			search: '', route: 'all',
			sort: { key: 'bytes', dir: -1 },
			page: 0, selected: null, meta: null
		};
		let lastQuery;

		function applyQuery(query) {
			if (query == null) return;
			if (typeof query === 'string') {
				if (query !== lastQuery) {
					state.search = query;
					state.page = 0;
					lastQuery = query;
				}
				return;
			}
			if (typeof query !== 'object') return;
			if ('search' in query || 'q' in query) {
				const q = String(query.search ?? query.q ?? '');
				if (q !== lastQuery) {
					state.search = q;
					state.page = 0;
					lastQuery = q;
				}
			}
			if (query.route != null) {
				const route = routeFilter(query.route);
				if (route !== state.route) {
					state.route = route;
					state.page = 0;
				}
			}
		}

		const routesHost = E('div', { class: 'ew-conn-routes-host' });
		const protoHost = E('div');
		const exitHost = E('div');
		const extra = E('div', { class: 'ew-conn-side-extra' }, [ protoHost, exitHost ]);
		const side = E('aside', { class: 'ew-conn-side' }, [ routesHost, extra ]);
		const searchInput = E('input', {
			type: 'search',
			'aria-label': _('Search connections'),
			placeholder: _('Search device, provider, domain, IP or country'),
			'input': (ev) => {
				state.search = ev.target.value;
				state.page = 0;
				render();
				if (onSearch) onSearch(state.search);
			}
		});
		const head = E('div', { class: 'ew-conn-head' }, [
			E('h2', { class: 'ew-conn-title' }, [ _('Live connections') ]),
			E('label', { class: 'ew-conn-search' }, [ icon('search'), searchInput ])
		]);
		const sortSelect = E('select', {
			class: 'ew-conn-sort-select',
			'data-conn-focus': 'sort-select',
			'aria-label': _('Sort by'),
			'change': (ev) => {
				const col = COLS.filter((c) => c.key === ev.target.value)[0];
				if (col && state.sort.key !== col.key) sortBy(col);
			}
		}, COLS.map((col) => E('option', { value: col.key }, [ col.title ])));
		const sortDirBtn = E('button', {
			type: 'button', class: 'ew-conn-sort-dir', 'data-conn-focus': 'sort-dir',
			'click': () => {
				const col = COLS.filter((c) => c.key === state.sort.key)[0] || COLS[5];
				sortBy(col);
			}
		}, []);
		const sortBar = E('div', { class: 'ew-conn-sortbar', hidden: true }, [ sortSelect, sortDirBtn ]);
		const listHost = E('div');
		const footHost = E('div');
		const main = E('section', { class: 'ew-conn-main' }, [
			head, sortBar, listHost, footHost,
			E('p', { class: 'ew-conn-note' }, [ _('Refreshes every 10 seconds.'), ' ', countryNote ? countryNote + ' ' : '',
				E('a', { href: 'https://db-ip.com', target: '_blank', rel: 'noopener' }, [ _('IP Geolocation by DB-IP') ])
			])
		]);
		const root = E('div', { class: 'ew-conn' }, [ side, main ]);

		function toggle(key) {
			state.selected = state.selected === key ? null : key;
			render();
		}

		function sortBy(col) {
			if (state.sort.key === col.key) {
				state.sort = { key: col.key, dir: -state.sort.dir };
			} else {
				state.sort = { key: col.key, dir: col.numeric ? -1 : 1 };
			}
			state.page = 0;
			render();
		}

		function renderRoutes(counts) {
			dom.content(routesHost, [
				E('div', { class: 'ew-conn-side-title' }, [ _('Route') ]),
				E('div', { class: 'ew-conn-routes', role: 'group', 'aria-label': _('Route') }, ROUTES.map((route) => {
					const active = state.route === route.id;
					return E('button', {
						type: 'button',
						class: 'ew-conn-route',
						'data-route': route.id,
						'data-conn-focus': 'route:' + route.id,
						'aria-label': route.label,
						'aria-pressed': active ? 'true' : 'false',
						'click': () => {
							if (state.route === route.id) return;
							state.route = route.id;
							state.page = 0;
							render();
						}
					}, [
						E('span', { class: 'ew-conn-dot', 'aria-hidden': 'true' }),
						E('span', { class: 'ew-conn-rlabel' }, [ route.label ]),
						E('span', { class: 'ew-conn-rshort', 'aria-hidden': 'true' }, [ route.short ]),
						E('span', { class: 'ew-conn-count' }, [ String(counts[route.id] || 0) ])
					]);
				}))
			]);
		}

		function renderProtocols(counts) {
			const names = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b));
			if (!names.length) {
				dom.content(protoHost, '');
				return;
			}
			const total = names.reduce((n, name) => n + counts[name], 0);
			dom.content(protoHost, [
				E('div', { class: 'ew-conn-side-title' }, [ _('Protocols') ]),
				E('div', { class: 'ew-conn-split-bar', 'aria-hidden': 'true' }, names.map((name, i) =>
					E('span', {
						class: `ew-conn-seg ew-conn-seg-${Math.min(i, 3)}`,
						style: `width:${total ? (counts[name] / total * 100).toFixed(1) : 0}%`
					}))),
				E('div', { class: 'ew-conn-proto-list' }, names.map((name) =>
					E('span', { class: 'ew-conn-proto-item' }, [
						E('span', {}, [ name ]), E('b', {}, [ String(counts[name]) ])
					])))
			]);
		}

		function renderExit() {
			let pick = null;
			for (const item of state.keyed) {
				if (routeKind(item.row) !== 'vpn') continue;
				const exit = known(item.row.exit) ? text(item.row.exit) : '';
				const latency = formatLatency(item.row.latency);
				if (exit || latency) {
					pick = { exit, latency };
					break;
				}
			}
			if (!pick) {
				dom.content(exitHost, '');
				return;
			}
			dom.content(exitHost, [
				E('div', { class: 'ew-conn-side-title' }, [ _('VPN exit') ]),
				pick.exit ? E('div', { class: 'ew-conn-exit-val' }, [ pick.exit ]) : '',
				pick.latency ? E('div', { class: 'ew-conn-exit-lat' }, [ pick.latency ]) : ''
			]);
		}

		function detailRow(r) {
			const facts = [];
			const add = (label, value) => {
				if (value == null || value === '') return;
				facts.push(E('div', { class: 'ew-conn-fact' }, [
					E('dt', {}, [ label ]), E('dd', {}, [ value ])
				]));
			};
			const source = sourceText(r);
			if (source !== _('Unknown')) add(_('Source'), source);
			if (known(r.app)) add(_('Detected service'), r.app);
			if (known(r.provider)) add(_('Network provider'), r.provider);
			if (known(r.dst)) add(_('Destination IP'), text(r.dst));
			if (known(r.country)) add(_('Country'), text(r.country));
			if (known(r.route)) add(_('Route'), text(r.route));
			if (known(r.rule)) add(_('Matched rule'), text(r.rule));
			if (known(r.exit)) add(_('Exit interface'), text(r.exit));
			const latency = formatLatency(r.latency);
			if (latency) add(_('Exit latency'), latency);
			if (number(r.packets) != null) add(_('Packets'), formatPackets(r.packets));
			if (number(r.bytes) != null) add(_('Transferred'), formatBytes(r.bytes));
			if (known(r.domain)) add(_('Domain'), text(r.domain));

			const foot = [];
			if (known(r.domain))
				foot.push(E('p', { class: 'ew-conn-domain' }, [ _('Domain estimated from DNS activity.') ]));
			const id = deviceId(r);
			if (id)
				foot.push(E('a', { class: 'u-link ew-conn-timeline', 'data-conn-focus': 'timeline', href: timelineUrl(id) }, [
					icon('history'), _('Device timeline')
				]));

			return E('tr', { class: 'ew-conn-detail' }, [
				E('td', { colspan: String(COLS.length + 1) }, [
					E('div', { class: 'ew-conn-detail-in' }, [
						facts.length ? E('dl', { class: 'ew-conn-facts' }, facts) : '',
						foot.length ? E('div', { class: 'ew-conn-detail-foot' }, foot) : ''
					])
				])
			]);
		}

		function renderList(list) {
			if (state.status !== 'ok' || !list.length) sortBar.hidden = true;
			if (state.status !== 'ok') {
				const title = state.status === 'loading'
					? _('Loading connections…') : _('Connection tracking unavailable');
				const message = state.status === 'loading'
					? '' : _('Check LuCI permissions and kernel conntrack support.');
				dom.content(listHost, E('div', { class: 'ew-conn-card ew-conn-empty' }, [
					E('div', { class: 'ew-conn-state', role: 'status' }, [
						E('strong', {}, [ title ]), message ? E('span', {}, [ message ]) : ''
					])
				]));
				return;
			}
			if (!list.length) {
				const noRows = !state.rows.length;
				const title = noRows ? _('No tracked connections') : _('No matching connections');
				const message = noRows ? '' : _('Try a different search or route.');
				dom.content(listHost, E('div', { class: 'ew-conn-card ew-conn-empty' }, [
					E('div', { class: 'ew-conn-state', role: 'status' }, [
						E('strong', {}, [ title ]), message ? E('span', {}, [ message ]) : ''
					])
				]));
				return;
			}

			sortBar.hidden = false;
			sortSelect.value = state.sort.key;
			sortDirBtn.setAttribute('aria-label', state.sort.dir > 0 ? _('Sort descending') : _('Sort ascending'));
			dom.content(sortDirBtn, [ icon(state.sort.dir > 0 ? 'arrow-up' : 'arrow-down') ]);

			const start = state.page * PAGE_SIZE;
			const end = Math.min(start + PAGE_SIZE, list.length);
			const pageItems = list.slice(start, end);
			const headRow = E('tr', {}, COLS.map((col) => {
				const active = state.sort.key === col.key;
				return E('th', {
					class: col.cls + (active ? ' sorted' : ''),
					scope: 'col',
					'aria-sort': active ? (state.sort.dir > 0 ? 'ascending' : 'descending') : null
				}, [
					E('button', {
						type: 'button', class: 'ew-conn-sort', 'data-sort': col.key, 'data-conn-focus': 'sort:' + col.key,
						'click': () => sortBy(col)
					}, [
						col.title,
						active ? icon(state.sort.dir > 0 ? 'arrow-up' : 'arrow-down') : ''
					])
				]);
			}).concat([ E('th', { class: 'ew-conn-c-chev', 'aria-hidden': 'true' }, []) ]));

			const body = [];
			pageItems.forEach((item) => {
				const r = item.row;
				const selected = item.key === state.selected;
				const proto = protocolText(r);
				const kind = routeKind(r);
				body.push(E('tr', {
					class: 'ew-conn-row' + (selected ? ' sel' : ''),
					'data-key': item.key,
					'aria-expanded': selected ? 'true' : 'false',
					'click': () => toggle(item.key)
				}, [
					E('td', { class: 'ew-conn-c-device', 'data-proto': proto, title: sourceText(r) }, [
						renderDevice ? E('span', { class: 'ew-conn-art', 'aria-hidden': 'true' }, [ renderDevice(r.client) ]) : '',
						sourceText(r)
					]),
					E('td', { class: 'ew-conn-c-dest', title: destinationText(r) }, known(r.app) || known(r.provider) ? [
						E('span', { class: 'ew-conn-provider' }, known(r.app) ? [ icons.app(r.app), r.app ] : [ icons.provider(r.provider), r.provider ]),
						E('span', { class: 'ew-conn-ip' }, [ destinationText(r) ])
					] : [ destinationText(r) ]),
					E('td', { class: 'ew-conn-c-country', title: text(r.country) }, [ r.countryCode ? icons.flag(r.countryCode) : '', known(r.country) ? text(r.country) : _('Unknown') ]),
					E('td', { class: 'ew-conn-c-proto' }, [ proto || _('Unknown') ]),
					E('td', { class: 'ew-conn-c-route ew-conn-route-' + kind }, [ routeLabel(r) ]),
					E('td', { class: 'ew-conn-c-bytes ew-conn-num' }, [ formatBytes(r.bytes) ]),
					E('td', { class: 'ew-conn-c-packets ew-conn-num' }, [ formatPackets(r.packets) ]),
					E('td', { class: 'ew-conn-c-chev' }, [
						E('button', {
							type: 'button', class: 'ew-conn-chev', 'data-conn-focus': 'chev:' + item.key,
							'aria-expanded': selected ? 'true' : 'false',
							'aria-label': selected
								? _('Hide details for %s').format(sourceText(r))
								: _('Show details for %s').format(sourceText(r)),
							'click': (ev) => {
								if (ev && ev.stopPropagation) ev.stopPropagation();
								toggle(item.key);
							}
						}, [ icon('chevron-down') ])
					])
				]));
				if (selected) body.push(detailRow(r));
			});

			dom.content(listHost, E('div', { class: 'ew-conn-card' }, [
				E('table', { class: 'ew-conn-table' }, [
					E('thead', {}, [ headRow ]),
					E('tbody', {}, body)
				])
			]));
		}

		function renderFoot(total) {
			if (state.status !== 'ok') {
				dom.content(footHost, '');
				return;
			}
			const fmt = (n) => Number(n).toLocaleString();
			const capped = !!(state.meta && state.meta.capped);
			const start = state.page * PAGE_SIZE;
			const end = Math.min(start + PAGE_SIZE, total);
			const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
			const range = end - start > 1 ? `${fmt(start + 1)}–${fmt(end)}` : fmt(end);
			const rows = state.rows.length;
			let status;
			if (capped) {
				const tracked = state.meta.total, matched = state.meta.matched ?? tracked;
				const filtered = state.route !== 'all' || !!state.search.trim();
				// The router searches all connections first, so the cap then applies to the matches.
				const pool = matched < tracked ? _('%s search matches').format(fmt(matched)) : fmt(tracked);
				status = !filtered ? _('%s of the %s busiest · %s in total').format(range, fmt(rows), fmt(tracked))
					: total ? _('%s of %s matching · from the %s busiest of %s').format(range, fmt(total), fmt(rows), pool)
						: _('No matches in the %s busiest of %s').format(fmt(rows), pool);
			} else if (!total) {
				status = rows ? _('No matching connections') : _('No connections');
			} else if (total > PAGE_SIZE) {
				status = _('%s of %s connections').format(range, fmt(total));
			} else if (total === rows) {
				status = total === 1 ? _('1 connection') : _('All %s connections').format(fmt(total));
			} else {
				status = _('%s of %s connections').format(fmt(total), fmt(rows));
			}
			const pager = total <= PAGE_SIZE ? '' : E('div', { class: 'ew-conn-pager' }, [
				E('button', {
					type: 'button', class: 'ew-conn-pager-btn', 'data-conn-focus': 'pager:prev',
					disabled: state.page <= 0 ? '' : null,
					'click': () => {
						if (state.page <= 0) return;
						state.page--;
						render();
					}
				}, [ _('Previous') ]),
				E('span', { class: 'ew-conn-pageinfo' }, [ _('Page %s of %s').format(state.page + 1, pages) ]),
				E('button', {
					type: 'button', class: 'ew-conn-pager-btn', 'data-conn-focus': 'pager:next',
					disabled: state.page >= pages - 1 ? '' : null,
					'click': () => {
						if (state.page >= pages - 1) return;
						state.page++;
						render();
					}
				}, [ _('Next') ])
			]);
			dom.content(footHost, E('div', { class: 'ew-conn-foot' }, [
				E('span', { role: 'status' }, [ status ]), pager || ''
			]));
		}

		function restoreFocus(key) {
			if (!key) return;
			const nodes = root.querySelectorAll('[data-conn-focus]');
			let match = null;
			for (const node of nodes)
				if (node.getAttribute('data-conn-focus') === key) { match = node; break; }
			if (match && !match.disabled) { match.focus(); return; }
			if ((!match || match.disabled) && key.indexOf('pager:') === 0) {
				for (const node of nodes)
					if (node.getAttribute('data-conn-focus').indexOf('pager:') === 0 && !node.disabled) { node.focus(); return; }
			}
		}

		function render() {
			const doc = root.ownerDocument;
			const active = doc && doc.activeElement;
			const focusKey = active && root.contains(active) ? active.getAttribute('data-conn-focus') : null;
			if (searchInput.value !== state.search) searchInput.value = state.search;
			searchInput.disabled = state.status !== 'ok';

			if (state.status !== 'ok') {
				side.hidden = true;
				dom.content(routesHost, '');
				dom.content(protoHost, '');
				dom.content(exitHost, '');
				renderList([]);
				renderFoot(0);
				restoreFocus(focusKey);
				return;
			}
			side.hidden = false;

			const query = text(state.search).toLowerCase();
			const terms = query ? query.split(/\s+/).filter(Boolean) : [];
			const searched = state.keyed.filter((item) => {
				if (!terms.length) return true;
				const hay = searchable(item.row);
				return terms.every((term) => hay.indexOf(term) >= 0);
			});

			const capped = !!(state.meta && state.meta.capped);
			const routeCounts = capped
				? state.meta.routeCounts || { all: 0, direct: 0, vpn: 0, unknown: 0 }
				: { all: searched.length, direct: 0, vpn: 0, unknown: 0 };
			if (!capped) searched.forEach((item) => { routeCounts[routeKind(item.row)]++; });

			const routed = state.route === 'all'
				? searched : searched.filter((item) => routeKind(item.row) === state.route);

			const protocolCounts = {};
			if (capped) {
				Object.assign(protocolCounts, (state.meta.protocolsByRoute || {})[state.route] || {});
			} else {
				routed.forEach((item) => {
					const name = protocolText(item.row) || _('Unknown');
					protocolCounts[name] = (protocolCounts[name] || 0) + 1;
				});
			}

			const col = COLS.filter((c) => c.key === state.sort.key)[0] || COLS[5];
			const sorted = routed.slice().sort((a, b) => {
				const x = col.value(a.row), y = col.value(b.row);
				if (x == null && y == null) return 0;
				if (x == null) return 1;
				if (y == null) return -1;
				const cmp = typeof x === 'number' && typeof y === 'number'
					? x - y
					: String(x).localeCompare(String(y), undefined, { numeric: true });
				return state.sort.dir * cmp;
			});

			const lastPage = Math.max(0, Math.ceil(sorted.length / PAGE_SIZE) - 1);
			state.page = Math.max(0, Math.min(state.page, lastPage));

			renderRoutes(routeCounts);
			renderProtocols(protocolCounts);
			renderExit();
			renderList(sorted);
			renderFoot(sorted.length);
			restoreFocus(focusKey);
		}

		function update(rows, query, meta) {
			applyQuery(query);
			state.meta = meta || null;
			if (rows === null) {
				state.status = 'unavailable';
				state.rows = [];
				state.keyed = [];
			} else if (Array.isArray(rows)) {
				const clean = rows.filter((r) => r && typeof r === 'object');
				const seen = Object.create(null);
				state.rows = clean;
				state.status = 'ok';
				state.keyed = clean.map((row) => {
					const base = baseKey(row);
					const n = seen[base] = (seen[base] || 0) + 1;
					return { row, key: base + '\u0002' + n };
				});
				if (state.selected && !state.keyed.some((item) => item.key === state.selected))
					state.selected = null;
			} else {
				state.status = 'unavailable';
				state.rows = [];
				state.keyed = [];
			}
			render();
		}

		render();
		return { node: root, update, getSearch: () => state.search };
	}
});
