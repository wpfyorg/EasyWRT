const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function page(name) {
	const code = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/view/cortex', name + '.js'), 'utf8');
	const identity = x => x;
	const env = {
		ui: { showModal: (_, body) => { env.location.modal = body; }, hideModal() {} },
		releases: { check: () => null }, view: { extend: identity }, _: identity, L: { url: identity },
		E: (tag, attrs, children) => ({ tag, attrs, children }),
		dom: { content: (node, children) => { node.children = children; } },
		cui: { section: (title, rows) => ({ title, rows }), kv: identity },
		data: { fmtBytes: String }, location: { pathname: '/ports', hash: '' },
		history: { replaceState: (_, __, hash) => { env.location.hash = hash; } }
	};
	const view = new Function(...Object.keys(env), code)(...Object.values(env));
	return Object.assign(view, {
		snap: { aps: [{ id: 'a:1', name: 'Office', online: true, clients: [{}],
			ports: [{ device: 'lan1', up: true, rx_bytes: 14 }], uplink: { peer: 'maybe', confirmed: false } }] },
		panel: { open(title, tabs) { this.tabs = tabs; }, close() { this.tabs = []; } },
		table: { select(id) { this.selected = id; }, opts: {} }, location: env.location,
		selector: {}, notice: {}, timeline: { node: { style: {} } }, localPorts: [{ device: 'lan1' }]
	});
}

test('only available router workflows can navigate after explicit review', () => {
	const v = page('devices');
	const router = { id: 'self', online: true };
	v.row = () => router;
	v.systemPages = { flash: { readonly: true }, 'package-manager': {} };
	assert.deepEqual(v.updatePaths(router), ['package-manager']);
	assert.deepEqual(v.updatePaths({ ...router, ap: {} }), []);
	assert.deepEqual(v.updatePaths(v.inventory()[1]), []);
	v.reviewUpdate('flash');
	assert.equal(v.location.modal, undefined);
	v.reviewUpdate('package-manager');
	assert.equal(v.location.href, undefined);
	const proceed = () => v.location.modal.at(-1).children.at(-1).attrs.click();
	router.online = false;
	proceed();
	assert.equal(v.location.href, undefined);
	router.online = true;
	proceed();
	assert.equal(v.location.href, 'admin/system/package-manager?query=luci-theme-easywrt');
	v.systemPages.flash = {};
	v.reviewUpdate('flash');
	proceed();
	assert.equal(v.location.href, 'admin/system/flash');
});

test('device inventory keeps AP overview separate from router settings across refresh', () => {
	const v = page('devices');
	v.row = () => ({ id: 'self' });
	const rows = v.inventory();
	assert.deepEqual(rows.map(d => d.id), ['self', 'ap:a:1']);
	assert.equal(rows[1].clients, '1');
	assert.equal(rows[1].parent, null);
	v.open(rows[1].id);
	assert.equal(v.location.hash, '#device=ap%3Aa%3A1');
	v.open(v.table.selected, true);
	assert.deepEqual(v.panel.tabs.map(t => t.id), ['overview']);
	v.snap.aps = [];
	v.open(v.table.selected, true);
	assert.deepEqual(v.panel.tabs, []);
	v.open('self');
	assert.ok(v.panel.tabs.some(t => t.id === 'settings'));
});

test('identically named AP port cannot expose router stats or settings', () => {
	const v = page('ports');
	v.scope = 'a:1';
	v.scopePorts();
	assert.equal(v.selector.children[1].children[0], 'Office (1)');
	assert.equal(v.rate(v.ports[0], 0), null);
	v.open('lan1');
	assert.equal(v.location.hash, '#ap=a%3A1&port=lan1');
	assert.deepEqual(v.panel.tabs.map(t => t.id), ['overview']);
	assert.match(JSON.stringify(v.panel.tabs[0].render()), /Received.*14/);
	delete v.snap.aps[0].ports;
	v.scopePorts();
	assert.match(JSON.stringify(v.notice), /admin\/settings\/accesspoints/);
	v.snap.aps = [];
	v.scopePorts();
	v.open('lan1', true);
	assert.deepEqual(v.panel.tabs, []);
	v.scope = null;
	v.scopePorts();
	v.open('lan1');
	assert.equal(v.panel.tabs[0].id, 'settings');
});
