const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function page(name) {
	const code = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/view/cortex', name + '.js'), 'utf8');
	const identity = x => x;
	const env = {
		ui: { showModal: (_, body) => { env.location.modal = body; }, hideModal() {} },
		view: { extend: identity }, _: identity, L: { url: identity },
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

test('gateway flashing stays separate and requires permission and explicit review', () => {
	const v = page('devices');
	const router = { id: 'self', online: true };
	v.row = () => router;
	v.flash = { readonly: true };
	v.reviewFirmware();
	assert.equal(v.location.modal, undefined);
	v.flash = {};
	v.reviewFirmware();
	assert.equal(v.location.href, undefined);
	const proceed = () => v.location.modal.at(-1).children.at(-1).attrs.click();
	router.online = false;
	proceed();
	assert.equal(v.location.href, undefined);
	router.online = true;
	proceed();
	assert.equal(v.location.href, 'admin/system/flash');
});

test('only verified, writable, online APs with unchanged firmware can be selected', () => {
	const v = page('devices');
	const release = { current: '25.12.6', board: 'vendor,ap', target: 'mediatek/filogic', latest: '25.12.7' };
	v.row = () => ({ id: 'self', online: true, ...release });
	v.updates = new Map([['self', release], ['ap:a:1', release]]);
	const ap = { ...v.snap.aps[0], source: 'native', version: release.current, target: release.target, board: release.board, upgrade: 'ready' };
	v.snap.aps = [ap];
	v.snap.sshReady = true;
	assert.ok(!v.inventory()[1].selectable);
	v.manageAPs = true;
	assert.ok(!v.inventory()[0].selectable);
	assert.equal(v.inventory()[1].selectable, true);
	for (const change of [{online:false}, {pending:true}, {source:'usteer'}, {board:'other'}, {target:'other'},
		{version:'25.12.7'}, {upgrade:'running'}, {upgrade:'readonly'}]) {
		v.snap.aps = [{...ap, ...change}];
		assert.ok(!v.inventory()[1].selectable);
	}
	v.snap.aps = [ap];
	v.stale = true;
	assert.ok(v.inventory().every(row => !row.selectable));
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
