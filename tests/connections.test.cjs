'use strict';
// NODE_PATH=.work/tests/node_modules node --test tests/connections.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const source = fs.readFileSync(path.join(resources, 'cortex/connections.js'), 'utf8');
const css = fs.readFileSync(path.join(resources, 'cortex/connections.css'), 'utf8');

if (!String.prototype.format)
	String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

function makeDom() {
	const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/' });
	const { document } = window;
	function E(tag, attrs = {}, children = []) {
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (val == null || val === false) continue;
			if (typeof val === 'function') el.addEventListener(key, val);
			else {
				el.setAttribute(key, val === true ? '' : val);
				if (key === 'checked' || key === 'disabled' || key === 'selected') el[key] = val !== false && val != null;
				if (key === 'value') el.value = val;
			}
		}
		const add = (item) => {
			if (item == null || item === false) return;
			if (Array.isArray(item)) return item.forEach(add);
			if (item instanceof window.Node) return el.appendChild(item);
			el.appendChild(document.createTextNode(String(item)));
		};
		add(children);
		return el;
	}
	const content = (el, children) => {
		const list = [];
		const add = (item) => {
			if (item == null || item === false || item === '') return;
			if (Array.isArray(item)) return item.forEach(add);
			list.push(item instanceof window.Node ? item : document.createTextNode(String(item)));
		};
		add(children);
		el.replaceChildren(...list);
	};
	return { window, document, E, content };
}

function fmtBytes(n) {
	n = +n || 0;
	const u = [ 'B', 'KB', 'MB', 'GB', 'TB' ];
	let i = 0;
	while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
	return `${n >= 100 || i == 0 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
}

function load() {
	const env = makeDom();
	const data = {
		fmtBytes,
		loadCss: () => Promise.resolve(),
		icon: (name) => env.E('span', { class: 'cx-icon', 'data-icon': name }, [])
	};
	const L = { url: (s) => '/luci/' + s };
	const mod = Function('baseclass', 'dom', 'data', 'E', '_', 'L', source)(
		{ extend: (obj) => obj }, { content: env.content }, data, env.E, (s) => s, L);
	return { ...env, mod };
}

const sample = () => [
	{ source: 'Work laptop', destination: 'cdn.example.org:443', protocol: 'tcp', bytes: 42800000, packets: 32416,
		src: '192.168.1.10', dst: '203.0.113.42', sport: 54321, dport: 443, country: 'United States',
		route: 'VPN · WireGuard', rule: 'Work devices → VPN', exit: 'WireGuard · vpn', latency: 48,
		domain: 'cdn.example.org', mac: 'AA:BB:CC:DD:EE:01' },
	{ source: 'Living room TV', destination: 'video.example.net:443', protocol: 'udp', bytes: 36100000, packets: 28200,
		src: '192.168.1.20', dst: '198.51.100.20', sport: 50000, dport: 443, country: 'India', route: 'Direct' },
	{ source: 'Phone', destination: 'photos.example.org:443', protocol: 'tcp', bytes: 24300000, packets: 19086,
		src: '192.168.1.30', dst: '198.51.100.30', sport: 50001, dport: 443, country: 'Singapore', route: 'VPN' },
	{ source: 'Home NAS', destination: 'backup.example.net:443', protocol: 'tcp', bytes: 17200000, packets: 13231,
		src: '192.168.1.40', dst: '198.51.100.40', sport: 50002, dport: 443, country: 'Germany', route: 'VPN' },
	{ source: 'Tablet', destination: 'media.example.org:443', protocol: 'udp', bytes: 8600000, packets: 6209,
		src: '192.168.1.50', dst: '198.51.100.50', sport: 50003, dport: 443, country: 'India', route: 'Direct' },
	{ source: 'Console', destination: 'play.example.net:443', protocol: 'udp', bytes: 3700000, packets: 2940,
		src: '192.168.1.60', dst: '198.51.100.60', sport: 50004, dport: 443, country: 'Japan', route: 'Direct' },
	{ source: 'Desktop', destination: '192.0.2.46:5228', protocol: 'tcp', bytes: 1200000, packets: 984,
		src: '192.168.1.70', dst: '192.0.2.46', sport: 50005, dport: 5228, country: null, route: null },
	{ source: 'Solar inverter', destination: 'data.example.net:8883', protocol: 'tcp', bytes: 62000, packets: 108,
		src: '192.168.1.80', dst: '198.51.100.80', sport: 50006, dport: 8883, country: 'India', route: 'Direct' }
];

const rowsOf = (root) => [...root.querySelectorAll('tbody tr.ew-conn-row')];
const routeButton = (root, id) => root.querySelector(`.ew-conn-route[data-route="${id}"]`);
const text = (node) => node ? node.textContent.replace(/\s+/g, ' ').trim() : '';

test('renders route counts, protocol split, sorted rows and no disconnect action', () => {
	const { mod, document } = load();
	const view = mod.create();
	document.body.appendChild(view.node);
	view.update(sample());

	const routes = [...view.node.querySelectorAll('.ew-conn-route')].map((b) => [
		b.getAttribute('data-route'), text(b.querySelector('.ew-conn-count'))
	]);
	assert.deepEqual(routes, [ [ 'all', '8' ], [ 'direct', '4' ], [ 'vpn', '3' ], [ 'unknown', '1' ] ]);

	const protos = [...view.node.querySelectorAll('.ew-conn-proto-item')].map((p) => text(p));
	assert.deepEqual(protos, [ 'TCP5', 'UDP3' ]);

	const rows = rowsOf(view.node);
	assert.equal(rows.length, 8);
	assert.equal(text(rows[0].querySelector('.ew-conn-c-device')), 'Work laptop');
	assert.equal(text(rows[0].querySelector('.ew-conn-c-dest')), 'cdn.example.org:443');
	assert.equal(text(rows[0].querySelector('.ew-conn-c-route')), 'VPN');
	assert.equal(text(rows[0].querySelector('.ew-conn-c-bytes')), '42.8 MB');
	assert.equal(text(rows[0].querySelector('.ew-conn-c-packets')), (32416).toLocaleString());
	const unknown = rows.find((r) => text(r.querySelector('.ew-conn-c-device')) == 'Desktop');
	assert.equal(text(unknown.querySelector('.ew-conn-c-country')), 'Unknown');
	assert.equal(text(unknown.querySelector('.ew-conn-c-route')), 'Unknown');
	assert.doesNotMatch(view.node.textContent, /disconnect/i);
	assert.equal(view.node.querySelector('button[aria-label*="disconnect" i]'), null);
	assert.equal(text(view.node.querySelector('.ew-conn-foot')), 'All 8 connections');
});

test('search, route filters and refresh keep their state', () => {
	const { mod, window, document } = load();
	const view = mod.create();
	document.body.appendChild(view.node);
	view.update(sample());

	routeButton(view.node, 'vpn').click();
	assert.deepEqual(rowsOf(view.node).map((r) => text(r.querySelector('.ew-conn-c-route'))), [ 'VPN', 'VPN', 'VPN' ]);
	assert.equal(text(routeButton(view.node, 'all').querySelector('.ew-conn-count')), '8');

	routeButton(view.node, 'all').click();
	const input = view.node.querySelector('input[type="search"]');
	input.value = '192.0.2.46';
	input.dispatchEvent(new window.Event('input', { bubbles: true }));
	assert.equal(rowsOf(view.node).length, 1);
	assert.equal(text(rowsOf(view.node)[0].querySelector('.ew-conn-c-device')), 'Desktop');

	input.value = 'India';
	input.dispatchEvent(new window.Event('input', { bubbles: true }));
	assert.equal(rowsOf(view.node).length, 3);
	assert.equal(text(routeButton(view.node, 'all').querySelector('.ew-conn-count')), '3');

	view.update(sample());
	assert.equal(input.value, 'India');
	assert.equal(rowsOf(view.node).length, 3);

	input.value = '';
	input.dispatchEvent(new window.Event('input', { bubbles: true }));
	view.update(sample(), 'photos');
	assert.equal(input.value, 'photos');
	assert.deepEqual(rowsOf(view.node).map((r) => text(r.querySelector('.ew-conn-c-device'))), [ 'Phone' ]);
});

test('sorting toggles columns and nulls stay last', () => {
	const { mod, document } = load();
	const view = mod.create();
	document.body.appendChild(view.node);
	view.update(sample());

	const sortButton = (key) => view.node.querySelector(`.ew-conn-sort[data-sort="${key}"]`);
	sortButton('destination').click();
	let rows = rowsOf(view.node);
	assert.deepEqual(rows.map((r) => text(r.querySelector('.ew-conn-c-dest'))), [
		'192.0.2.46:5228', 'backup.example.net:443', 'cdn.example.org:443', 'data.example.net:8883',
		'media.example.org:443', 'photos.example.org:443', 'play.example.net:443', 'video.example.net:443'
	]);
	sortButton('destination').click();
	rows = rowsOf(view.node);
	assert.equal(text(rows[0].querySelector('.ew-conn-c-dest')), 'video.example.net:443');
	assert.equal(view.node.querySelector('th[aria-sort="descending"] .ew-conn-sort').getAttribute('data-sort'), 'destination');

	sortButton('country').click();
	rows = rowsOf(view.node);
	assert.equal(text(rows[rows.length - 1].querySelector('.ew-conn-c-device')), 'Desktop');
});

test('narrow layout sort control covers every column and stays in sync with the header', () => {
	const { mod, window, document } = load();
	const view = mod.create();
	document.body.appendChild(view.node);
	view.update(sample());

	const sortBar = view.node.querySelector('.ew-conn-sortbar');
	const select = view.node.querySelector('.ew-conn-sort-select');
	const dir = view.node.querySelector('.ew-conn-sort-dir');
	assert.equal(sortBar.hidden, false);
	assert.deepEqual([...select.options].map((o) => o.value), [
		'source', 'destination', 'country', 'protocol', 'route', 'bytes', 'packets'
	]);
	assert.equal(select.value, 'bytes');
	assert.equal(dir.getAttribute('aria-label'), 'Sort ascending');

	select.focus();
	select.value = 'destination';
	select.dispatchEvent(new window.Event('change', { bubbles: true }));
	assert.equal(document.activeElement, select);
	assert.equal(select.value, 'destination');
	assert.equal(dir.getAttribute('aria-label'), 'Sort descending');
	assert.equal(view.node.querySelector('th[aria-sort="ascending"] .ew-conn-sort').getAttribute('data-sort'), 'destination');
	assert.equal(text(rowsOf(view.node)[0].querySelector('.ew-conn-c-dest')), '192.0.2.46:5228');

	dir.focus();
	dir.click();
	assert.equal(document.activeElement, dir);
	assert.equal(dir.getAttribute('aria-label'), 'Sort ascending');
	assert.equal(view.node.querySelector('th[aria-sort="descending"] .ew-conn-sort').getAttribute('data-sort'), 'destination');
	assert.equal(text(rowsOf(view.node)[0].querySelector('.ew-conn-c-dest')), 'video.example.net:443');

	for (const key of [ 'source', 'country', 'protocol', 'route', 'packets' ]) {
		select.value = key;
		select.dispatchEvent(new window.Event('change', { bubbles: true }));
		assert.equal(view.node.querySelector('th.sorted .ew-conn-sort').getAttribute('data-sort'), key);
		assert.equal(select.value, key);
	}

	view.update(null);
	assert.equal(sortBar.hidden, true);
});

test('pagination is bounded and moves between pages', () => {
	const { mod, document } = load();
	const view = mod.create();
	document.body.appendChild(view.node);
	const many = Array.from({ length: 30 }, (_, i) => ({
		source: `Device ${i + 1}`, destination: `host${i + 1}.example:443`, protocol: i % 2 ? 'udp' : 'tcp',
		bytes: (30 - i) * 1000, packets: i, src: `192.168.1.${i + 1}`, dst: `198.51.100.${i + 1}`,
		sport: 40000 + i, dport: 443, country: 'India', route: 'Direct'
	}));
	view.update(many);
	assert.equal(rowsOf(view.node).length, 25);
	assert.match(text(view.node.querySelector('.ew-conn-foot')), /1–25 of 30 connections/);
	const next = [...view.node.querySelectorAll('.ew-conn-pager-btn')].find((b) => b.textContent.trim() == 'Next');
	assert.equal(next.disabled, false);
	next.click();
	assert.equal(rowsOf(view.node).length, 5);
	assert.match(text(view.node.querySelector('.ew-conn-foot')), /26–30 of 30 connections/);
	assert.match(text(view.node.querySelector('.ew-conn-pageinfo')), /Page 2 of 2/);
	const prev = [...view.node.querySelectorAll('.ew-conn-pager-btn')].find((b) => b.textContent.trim() == 'Previous');
	prev.click();
	assert.equal(rowsOf(view.node).length, 25);
});

test('details show only known data and link to the device timeline', () => {
	const { mod, document } = load();
	const view = mod.create();
	document.body.appendChild(view.node);
	view.update(sample());

	rowsOf(view.node)[0].click();
	let detail = view.node.querySelector('.ew-conn-detail');
	assert.ok(detail);
	const labels = [...detail.querySelectorAll('dt')].map(text);
	assert.deepEqual(labels, [
		'Source', 'Destination IP', 'Country', 'Route', 'Matched rule', 'Exit interface',
		'Exit latency', 'Packets', 'Transferred', 'Domain'
	]);
	assert.match(text(detail), /203\.0\.113\.42/);
	assert.match(text(detail), /48 ms/);
	assert.match(text(detail), /Domain estimated from DNS activity\./);
	const link = detail.querySelector('.ew-conn-timeline');
	assert.equal(link.getAttribute('href'), '/luci/admin/timeline#device=AA%3ABB%3ACC%3ADD%3AEE%3A01');

	rowsOf(view.node)[0].click();
	assert.equal(view.node.querySelector('.ew-conn-detail'), null);

	const unknownRow = rowsOf(view.node).find((r) => text(r.querySelector('.ew-conn-c-device')) == 'Desktop');
	unknownRow.click();
	detail = view.node.querySelector('.ew-conn-detail');
	assert.deepEqual([...detail.querySelectorAll('dt')].map(text), [
		'Source', 'Destination IP', 'Packets', 'Transferred'
	]);
	assert.doesNotMatch(text(detail), /Unknown|Domain estimated/);
	assert.equal(detail.querySelector('.ew-conn-timeline').getAttribute('href'),
		'/luci/admin/timeline#device=192.168.1.70');
});

test('missing device identity omits the timeline link and missing values are not guessed', () => {
	const { mod, document } = load();
	const view = mod.create();
	document.body.appendChild(view.node);
	view.update([ { source: 'Mystery', destination: 'example.org:443', protocol: 'tcp', bytes: null, packets: null } ]);
	const row = rowsOf(view.node)[0];
	assert.equal(text(row.querySelector('.ew-conn-c-country')), 'Unknown');
	assert.equal(text(row.querySelector('.ew-conn-c-route')), 'Unknown');
	assert.equal(text(row.querySelector('.ew-conn-c-bytes')), '-');
	assert.equal(text(row.querySelector('.ew-conn-c-packets')), '-');
	row.click();
	const detail = view.node.querySelector('.ew-conn-detail');
	assert.equal(detail.querySelector('.ew-conn-timeline'), null);
	assert.equal(detail.querySelector('.ew-conn-domain'), null);
	assert.deepEqual([...detail.querySelectorAll('dt')].map(text), [ 'Source' ]);
	assert.doesNotMatch(text(detail), /\b0(?: B)?\b/);
});

test('null snapshot shows an ACL-friendly unavailable state and refresh preserves selection', () => {
	const { mod, document } = load();
	const view = mod.create();
	document.body.appendChild(view.node);
	view.update(sample());

	rowsOf(view.node)[0].click();
	const selectedKey = view.node.querySelector('.ew-conn-row.sel').getAttribute('data-key');

	view.update(null);
	assert.match(text(view.node.querySelector('.ew-conn-state')), /Connection tracking unavailable/);
	assert.match(text(view.node.querySelector('.ew-conn-state')), /permissions/i);
	assert.equal(view.node.querySelector('input[type="search"]').disabled, true);
	assert.equal(rowsOf(view.node).length, 0);

	const changed = sample().slice().reverse();
	changed.find((r) => r.source === 'Work laptop').bytes = 50000000;
	view.update(changed);
	assert.equal(view.node.querySelector('.ew-conn-row.sel').getAttribute('data-key'), selectedKey);
	assert.ok(view.node.querySelector('.ew-conn-detail'));
	assert.equal(text(view.node.querySelector('.ew-conn-row .ew-conn-c-bytes')), '50.0 MB');
	assert.equal(view.node.querySelector('input[type="search"]').disabled, false);
});

test('route buttons keep an accessible name and wrap counts on narrow screens', () => {
	const { mod, document } = load();
	const view = mod.create();
	document.body.appendChild(view.node);
	const many = Array.from({ length: 128 }, (_, i) => ({
		source: `Device ${i}`, destination: `host${i}.example:443`, protocol: 'tcp',
		bytes: i, packets: i, route: i < 64 ? 'Direct' : 'VPN'
	}));
	view.update(many);
	const names = [...view.node.querySelectorAll('.ew-conn-route')].map((b) => b.getAttribute('aria-label'));
	assert.deepEqual(names, [ 'All routes', 'Direct', 'VPN', 'Unknown' ]);
	assert.equal(text(routeButton(view.node, 'all').querySelector('.ew-conn-count')), '128');
	assert.match(css, /@media\s*\(max-width:\s*900px\)[\s\S]*\.ew-conn-route\s*\{[^}]*flex-wrap:\s*wrap/);
});

test('stylesheet provides responsive layout without decorative gradients', () => {
	assert.match(css, /\.ew-conn\s*\{[^}]*container-type:\s*inline-size/);
	assert.match(css, /@container\s*\(max-width:\s*\d+px\)/);
	assert.match(css, /@container\s*\(max-width:\s*1140px\)[\s\S]*\.ew-conn-sortbar\s*\{[^}]*display:\s*flex/);
	assert.match(css, /@media\s*\(max-width:\s*900px\)/);
	assert.match(css, /@media\s*\(max-width:\s*900px\)[\s\S]*\.ew-conn-sortbar\s*\{[^}]*display:\s*flex/);
	assert.match(css, /\.ew-conn-table tr:not\(\.ew-conn-row\)/);
	assert.doesNotMatch(css, /\.ew-conn-table\s+\.ew-conn-c-[a-z]+\s*\{[^}]*width:\s*\d+%/);
	assert.match(css, /\.ew-conn-table th\.ew-conn-c-(?:country|proto|route|bytes|packets|chev)\s*\{[^}]*width:\s*\d+px/);
	assert.doesNotMatch(css, /gradient\(/i);
	assert.doesNotMatch(css, /disconnect/i);
});

test('focus survives route, sort, detail, pager rebuilds and polls', () => {
	const { mod, document } = load();
	const view = mod.create();
	document.body.appendChild(view.node);
	const many = Array.from({ length: 60 }, (_, i) => ({
		source: `Device ${i + 1}`, destination: `host${i + 1}.example:443`, protocol: 'tcp',
		bytes: (60 - i) * 1000, packets: i, src: `192.168.1.${i + 1}`, dst: `198.51.100.${i + 1}`,
		sport: 40000 + i, dport: 443, country: 'India', route: 'Direct'
	}));
	view.update(many);

	const route = routeButton(view.node, 'direct');
	route.focus();
	route.click();
	assert.equal(document.activeElement.getAttribute('data-route'), 'direct');
	view.update(many);
	assert.equal(document.activeElement.getAttribute('data-route'), 'direct');

	const sort = view.node.querySelector('.ew-conn-sort[data-sort="bytes"]');
	sort.focus();
	sort.click();
	assert.equal(document.activeElement.getAttribute('data-sort'), 'bytes');
	view.update(many);
	assert.equal(document.activeElement.getAttribute('data-sort'), 'bytes');

	const chev = view.node.querySelector('.ew-conn-chev');
	const chevKey = chev.getAttribute('data-conn-focus');
	chev.focus();
	chev.click();
	assert.equal(document.activeElement.getAttribute('data-conn-focus'), chevKey);
	assert.ok(view.node.querySelector('.ew-conn-detail'));
	view.update(many);
	assert.equal(document.activeElement.getAttribute('data-conn-focus'), chevKey);

	const next = view.node.querySelector('.ew-conn-pager-btn[data-conn-focus="pager:next"]');
	next.focus();
	next.click();
	assert.equal(document.activeElement.getAttribute('data-conn-focus'), 'pager:next');
	assert.match(text(view.node.querySelector('.ew-conn-pageinfo')), /Page 2 of 3/);
	view.update(many);
	assert.equal(document.activeElement.getAttribute('data-conn-focus'), 'pager:next');

	const prev = view.node.querySelector('.ew-conn-pager-btn[data-conn-focus="pager:prev"]');
	prev.focus();
	prev.click();
	// On page 1 Previous is disabled, so focus falls back to the enabled pager button.
	assert.equal(document.activeElement.getAttribute('data-conn-focus'), 'pager:next');

	const nextAgain = view.node.querySelector('.ew-conn-pager-btn[data-conn-focus="pager:next"]');
	nextAgain.focus();
	nextAgain.click();
	const nextLast = view.node.querySelector('.ew-conn-pager-btn[data-conn-focus="pager:next"]');
	nextLast.focus();
	nextLast.click();
	assert.match(text(view.node.querySelector('.ew-conn-pageinfo')), /Page 3 of 3/);
	assert.equal(document.activeElement.getAttribute('data-conn-focus'), 'pager:prev');
	view.update(many);
	assert.equal(document.activeElement.getAttribute('data-conn-focus'), 'pager:prev');
});

test('mobile detail cells allow long domains and IPv6 addresses to wrap', () => {
	const mobile = css.slice(css.indexOf('@media (max-width: 900px)'));
	assert.match(mobile, /\.ew-conn-detail\s*>\s*td\s*\{[^}]*white-space:\s*normal/);
	assert.match(mobile, /\.ew-conn-detail\s*>\s*td\s*\{[^}]*padding:/);
});

test('the capped footer separates tracked, searched and filtered counts', () => {
	const { mod, document } = load();
	const view = mod.create();
	document.body.appendChild(view.node);
	const rows = Array.from({ length: 30 }, (_, i) => ({
		source: `Device ${i + 1}`, destination: 'video.example:443', protocol: 'tcp', bytes: (30 - i) * 1000, packets: i,
		src: '192.168.1.2', dst: '198.51.100.1', sport: 40000 + i, dport: 443, country: 'India', route: 'VPN'
	}));
	const meta = (matched) => ({ capped: true, total: 2100, matched, routeCounts: { all: matched, direct: 0, vpn: matched, unknown: 0 },
		protocolsByRoute: { all: { TCP: 30 }, vpn: { TCP: 30 }, direct: {}, unknown: {} } });
	const status = () => text(view.node.querySelector('.ew-conn-foot [role="status"]'));
	const route = (id) => [...view.node.querySelectorAll('.ew-conn-route')].find((b) => b.getAttribute('data-route') === id).click();

	view.update(rows, '', meta(2100));
	assert.equal(status(), '1–25 of the 30 busiest · 2,100 in total');
	// A filter that every kept row passes is still a filter.
	route('vpn');
	assert.equal(status(), '1–25 of 30 matching · from the 30 busiest of 2,100');
	route('direct');
	assert.equal(status(), 'No matches in the 30 busiest of 2,100');
	route('all');
	view.update(rows, 'video', meta(1500));
	assert.equal(status(), '1–25 of 30 matching · from the 30 busiest of 1,500 search matches');
});
