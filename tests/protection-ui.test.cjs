const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('../overlay/www/luci-static/resources/view/cortex/set/protection.js'), 'utf8');

const activity = require('node:fs').readFileSync(require.resolve('../overlay/www/luci-static/resources/cortex/activity.js'), 'utf8');

async function panel(overrides = {}, info = { profile: "adguardhome" }, usage = null) {
	const state = {
		protection: true, filtering: true, domains: [], allowed: ['allowed.example'],
		stats: { queries: 20, blocked: 6 },
		blocks: Array.from({ length: 6 }, () => ({ domain: 'ad.example', client: 'TV', rule: '||ad.example^', reason: 'Filtered', filter: 'Ads' })),
		lists: [{ name: 'Ads', url: 'list:42', enabled: true, count: 42 }],
		clients: [{ name: 'TV', ids: ['192.0.2.1'], global: true, paused: false }], ...overrides
	};
	const writes = [], prompts = [], dialog = E('div');
	const ui = {
		showModal(title, children) { dialog.children = [title, ...children]; },
		hideModal() { dialog.children = []; }
	};
	const fs = { exec_direct: async (file, args, type) => { writes.push(Array.from(args)); return type === 'json' ? { code: 0 } : 'ok'; } };
	const window = { location: {hostname:'192.168.1.1'}, isSecureContext: true, confirm: text => { prompts.push(text); return true; } };
	function E(tag, attrs = {}, children = []) {
		return { tag, attrs, children, value: attrs.value || '', select() {}, appendChild(item) { children.push(item); } };
	}
	const view = vm.runInNewContext(`String.prototype.format = function(...args) { return this.replace(/%[ds]/g, () => args.shift()); }; (function(){${source}})()`, {
		window, URL, E, ui, fs, recognition: { app: () => '', device: () => '' }, cui: { icon: () => '', client: () => '' }, network: { load: async () => ({ clients: [{ display: 'Laptop', online: true, rx_bytes: 80 }] }), fmtBytes: n => n + " B" }, dnsActivity: { ...Function('baseclass', 'rpc', 'E', '_', activity)({extend: x => x}, {declare() {}}, E, x => x), snapshot: async () => usage }, _: x => x, view: { extend: x => x },
		dom: { content(node, items) { node.children.splice(0, node.children.length, ...items); } },
		set: { box: (title, icon, items) => E('section', {}, [title, ...items]), status: (_, text) => text },
		rpc: { declare: ({ method }) => method === 'snapshot' ?
			async (user, password) => user === 'admin' && password === 'secret' ? { ...state, error: null, protection: true } : state : method === 'engine' ? async () => info :  async (...args) => { writes.push(args); return { ok: true }; } }
	});
	const root = view.render();
	await new Promise(setImmediate);
	function walk(node) { return [node, ...(node.children || []).flatMap(walk)]; }
	const nodes = () => [...walk(root), ...walk(dialog)];
	const input = placeholder => nodes().find(n => n.attrs?.placeholder === placeholder);
	const click = (title, index = 0) => nodes().filter(n => n.tag === 'button' && n.children[0] === title)[index].attrs.click();
	return { window, nodes, click, input, writes, prompts };
}

test('lightweight protection uses logged totals and confirms before toggling', async () => {
	const p = await panel({}, { profile: 'adblock-fast', enabled: false, available: true },
		{ available: true, source: 'dnsmasq', total: 123, apps: [{ name: 'Music', queries: 50 }] });
	for (const text of ['Top apps', 'Top devices', 'DNS queries', 'Blocked', 'Music', '123', 'Laptop', '80 B', '—'])
		assert.ok(p.nodes().includes(text));
	await p.click('Turn on');
	assert.deepEqual(p.writes, [[true]]);
	assert.equal(p.prompts.length, 1);
});

test('both encrypted resolver profiles use the adblock-fast switch', async () => {
	for (const profile of ['dnsproxy','https-dns-proxy']) {
		const p = await panel({}, {profile,enabled:true,available:true});
		await p.click('Turn off');
		assert.deepEqual(p.writes, [[false]]);
		assert.match(p.prompts[0], /Pause blocking/);
	}
});
test('missing and protected installs show distinct opt-in actions', async () => {
	const missing = await panel({}, {profile:'none',installed:false});
	await missing.click('Install AdGuard Home');
	await missing.click('Cancel');
	assert.deepEqual(missing.writes, []);
	await missing.click('Install AdGuard Home');
	await missing.click('Install');
	assert.deepEqual(missing.writes, [['install', 'adguardhome']]);
	const p = await panel({error:'auth',protection:null}, {profile:'adguardhome',running:true,configured:true});
	assert.ok(!p.nodes().includes('Top devices'));
	await p.click('Connect using router access');
	await p.click('Cancel');
	assert.deepEqual(p.writes, []);
	await p.click('Connect using router access');
	await p.click('Connect');
	assert.deepEqual(p.writes.map(a => a[0]), ['install', 'create']);
});

test('setup, unreachable and saved connections never request a password', async () => {
	const stopped = await panel({}, { profile: 'adguardhome', running: false });
	assert.ok(stopped.nodes().includes('AdGuard Home is stopped'));
	assert.equal(stopped.input('Password'), undefined);
	for (const error of ['setup','listener','offline']) {
		const p = await panel({error,protection:null});
		assert.equal(p.input('Password'), undefined);
		assert.ok(!p.nodes().includes('Top apps'));
		assert.equal(p.nodes().some(n => n.attrs?.href === 'http://192.168.1.1:3000/install.html'), error === 'setup');
		assert.equal(p.writes.length, 0);
	}
	const p = await panel({}, {profile:'adguardhome',saved:true,managed:true});
	assert.equal(p.input('Password'), undefined);
	await p.click('Disconnect EasyWRT');
	await p.click('Disconnect');
	assert.deepEqual(p.writes, [['remove']]);
	const stale = await panel({ error: 'auth', protection: null }, { profile: 'adguardhome', saved: true });
	assert.ok(stale.nodes().includes('Saved login no longer works'));
	assert.equal(stale.input('Password'), undefined);
	await stale.click('Forget saved login');
	await stale.click('Forget login');
	assert.equal(stale.writes.length, 1);
});

test('one-time sign-in can be cleared without saving credentials', async () => {
	const p = await panel({error:'auth',protection:null});
	p.input('Username').value = 'admin';
	p.input('Password').value = 'secret';
	await p.click('Sign in once');
	assert.ok(p.nodes().includes('DNS queries'));
	await p.click('Clear login');
	assert.equal(p.input('Password').value, '');
	assert.deepEqual(p.writes, []);
});

test('AdGuard client counts and pairing', async () => {
	const p = await panel({ topClients: [{ name: 'Office', queries: 18 }] });
	assert.ok(p.nodes().includes('Office'));
	assert.ok(p.nodes().includes('18'));
	const auth = await panel({error:'auth',protection:null});
	auth.input('Username').value = 'admin';
	auth.input('Password').value = 'secret';
	await auth.click('Save login on router');
	assert.deepEqual(auth.writes, [['admin', 'secret']]);
	assert.equal(auth.input('Password').value, '');
});

test('totals lead the dashboard, with hourly history and source-specific shares', async () => {
	const hours = Array(24).fill(10);
	const p = await panel({
		stats: { queries: 240, blocked: 60, threats: 0, adult: null, history: { queries: hours, threats: hours.map(() => 0) } },
		topClients: [{ name: 'Desk', queries: 120 }]
	}, undefined, { available: true, total: 100, apps: [{ name: 'Music', queries: 33 }] });
	const nodes = p.nodes();
	assert.ok(nodes.indexOf('DNS queries') < nodes.indexOf('Top apps'));
	for (const item of ['Blocked ads', 'Blocked threats', 'Blocked adult websites', '25%', '50%', '33%', '0%', '—', 'AdGuard Home statistics · last 24 hours'])
		assert.ok(nodes.includes(item), item);
	assert.deepEqual(nodes.filter(n => n.attrs?.class === 'ew-spark').map(n => n.children.length), [24, 24]);
	const empty = await panel({ stats: { queries: 0, blocked: 0 }, blocks: [{ domain: null }] });
	assert.ok(empty.nodes().includes('Unknown domain'));
	assert.ok(!empty.nodes().some(n => n.attrs?.class === 'ew-spark' || /NaN|Infinity|last 24 hours/.test(n)));
});

test('block details, exceptions and manual device filtering require confirmation', async () => {
	const p = await panel();
	assert.equal(p.nodes().filter(n => n.tag === 'details' && n.attrs.class === 'ew-grow').length, 5);
	assert.ok(p.nodes().includes('Device details'));
	assert.ok(p.nodes().includes('No exact matches in recent blocks.'));
	const zoom = await panel({ blocks: [{ domain: 'ads.example', client: '192.0.2.1', filter: 'My list' }] });
	assert.ok(zoom.nodes().includes('ads.example · My list'));
	p.click('Show all details');
	assert.equal(p.nodes().filter(n => n.open).length, 6);
	assert.ok(p.nodes().includes('Rule: ||ad.example^'));
	await p.click('Allow');
	await p.click('Remove');
	await p.click('Pause');
	assert.deepEqual(p.writes.map(a => a.slice(2)), [['allow', 'ad.example'], ['unallow', 'allowed.example'], ['pause', 'TV']]);
	assert.match(p.prompts.at(-1), /manually/);
	const range = await panel({clients:[{name:'LAN',ids:['192.0.2.0/24']}]});
	assert.ok(!range.nodes().includes('Pause'));
	const paused = await panel({ clients: [{ name: 'TV', paused: true }] });
	await paused.click('Resume');
	assert.deepEqual(paused.writes[0].slice(2), ['resume', 'TV']);
	assert.ok((await panel({ clients: [] })).nodes().some(n => typeof n === 'string' && n.includes('persistent client')));
});

test('list actions preserve opaque references and do not submit private URLs', async () => {
	const p = await panel();
	p.input('List name').value = 'New';
	p.input('Public HTTPS URL').value = 'https://user:secret@example.org/list';
	await p.click('Add list');
	assert.equal(p.prompts.length, 0);
	p.input('Public HTTPS URL').value = 'https://example.org/new';
	await p.click('Add list');
	assert.ok(p.nodes().includes('Active'));
	assert.ok(p.nodes().includes('Ads'));
	assert.ok(!p.nodes().some(n => n.attrs?.value === 'Ads'));
	await p.click('Rename');
	await p.click('Cancel');
	assert.equal(p.writes.length, 1);
	await p.click('Rename');
	p.nodes().find(n => n.attrs?.value === 'Ads').value = 'Renamed';
	await p.click('Save');
	await p.click('Disable', 1);
	await p.click('Remove', 1);
	await p.click('Refresh lists');
	assert.deepEqual(p.writes.map(a => a[2]), ['list_add', 'list_set', 'list_set', 'list_remove', 'list_refresh']);
	assert.deepEqual(JSON.parse(p.writes[1][3]), { name: 'Renamed', url: 'list:42', enabled: true });
	assert.equal(JSON.parse(p.writes[2][3]).enabled, false);
	assert.equal(p.prompts.length, 4);
	const inactive = await panel({ lists: [{ name: 'Off list', url: 'list:2', enabled: false, count: 0 }] });
	assert.ok(inactive.nodes().includes('Inactive'));
	await inactive.click('Enable');
	assert.equal(JSON.parse(inactive.writes[0][3]).enabled, true);
});

test('cancelled or insecure changes do not send credentials', async () => {
	const p = await panel({error:'auth',protection:null});
	p.input('Password').value = 'secret';
	p.window.isSecureContext = false;
	await p.click('Save login on router');
	assert.ok(!p.prompts.join('').includes('secret'));
	p.window.isSecureContext = true;
	p.window.confirm = () => false;
	await p.click('Save login on router');
	assert.equal(p.writes.length, 0);
});
