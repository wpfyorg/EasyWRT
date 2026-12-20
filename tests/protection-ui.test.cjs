const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('../overlay/www/luci-static/resources/view/cortex/set/protection.js'), 'utf8');

function panel(overrides = {}, info = { profile: "adguardhome" }, usage = null) {
	const state = {
		protection: true, filtering: true, domains: [], allowed: ['allowed.example'],
		stats: { queries: 20, blocked: 6 },
		blocks: Array.from({ length: 6 }, () => ({ domain: 'ad.example', client: 'TV', rule: '||ad.example^', reason: 'Filtered', filter: 'Ads' })),
		lists: [{ name: 'Ads', url: 'list:42', enabled: true, count: 42 }],
		clients: [{ name: 'TV', ids: ['192.0.2.1'], global: true, paused: false }], ...overrides
	};
	const writes = [], prompts = [];
	const window = { location: {hostname:'192.168.1.1'}, isSecureContext: true, confirm: text => { prompts.push(text); return true; } };
	function E(tag, attrs = {}, children = []) {
		return { tag, attrs, children, value: attrs.value || '', appendChild(item) { children.push(item); } };
	}
	const view = vm.runInNewContext(`String.prototype.format = function(...args) { return this.replace(/%[ds]/g, () => args.shift()); }; (function(){${source}})()`, {
		window, URL, E, recognition: { app: () => '', device: () => '' }, cui: { icon: () => '', client: () => '' }, network: { load: async () => null, fmtBytes: n => n + " B" }, dnsActivity: { snapshot: async () => usage, message: () => 'No apps' }, _: x => x, view: { extend: x => x },
		dom: { content(node, items) { node.children.splice(0, node.children.length, ...items); } },
		set: { box: (title, icon, items) => E('section', {}, [title, ...items]), status: (_, text) => text },
		rpc: { declare: ({ method }) => method === 'snapshot' ? async () => state : method === 'engine' ? async () => info :  async (...args) => { writes.push(args); return { ok: true }; } }
	});
	const root = view.render([null, info.profile === 'adguardhome' ? state : null, info, usage, [{ display: "Laptop", online: true, rx_bytes: 80 }]]);
	function walk(node) { return [node, ...(node.children || []).flatMap(walk)]; }
	const nodes = () => walk(root);
	const input = placeholder => nodes().find(n => n.attrs?.placeholder === placeholder);
	const click = (title, index = 0) => nodes().filter(n => n.tag === 'button' && n.children[0] === title)[index].attrs.click();
	return { window, nodes, click, input, writes, prompts };
}

test('lightweight protection uses logged totals and confirms before toggling', async () => {
	const p = panel({}, { profile: 'adblock-fast', enabled: false, available: true },
		{ available: true, source: 'dnsmasq', total: 123, apps: [{ name: 'Music', queries: 50 }] });
	for (const text of ['Top Apps', 'Top Devices', 'DNS queries', 'Blocked', 'Music', '123', 'Laptop', '80 B', 'No count available.'])
		assert.ok(p.nodes().includes(text));
	await p.click('Turn on');
	assert.deepEqual(p.writes, [[true]]);
	assert.equal(p.prompts.length, 1);
});

test('both encrypted resolver profiles use the adblock-fast switch', async () => {
	for (const profile of ['dnsproxy','https-dns-proxy']) {
		const p = panel({}, {profile,enabled:true,available:true});
		await p.click('Turn off');
		assert.deepEqual(p.writes, [[false]]);
		assert.match(p.prompts[0], /Pause blocking/);
	}
});
test('missing and protected installs show distinct opt-in actions', async () => {
	const missing = panel({}, {profile:'none',installed:false});
	missing.window.confirm = () => false;
	await missing.click('Install AdGuard Home');
	assert.deepEqual(missing.writes, []);
	const p = panel({error:'auth',protection:null}, {profile:'adguardhome',running:true,configured:true});
	assert.ok(!p.nodes().includes('Top Devices'));
	p.window.confirm = () => false;
	await p.click('Connect using router access');
	assert.deepEqual(p.writes, []);
});

test('setup, unreachable and saved connections never request a password', async () => {
	for (const error of ['setup','listener','offline']) {
		const p = panel({error,protection:null});
		assert.equal(p.input('Password'), undefined);
		assert.ok(!p.nodes().includes('Top Apps'));
		assert.equal(p.nodes().some(n => n.attrs?.href === 'http://192.168.1.1:3000/install.html'), error === 'setup');
		assert.equal(p.writes.length, 0);
	}
	const p = panel({}, {profile:'adguardhome',saved:true,managed:true});
	assert.equal(p.input('Password'), undefined);
	assert.ok(p.nodes().includes('Disconnect EasyWRT'));
});

test('AdGuard client counts and pairing', async () => {
	const p = panel({ topClients: [{ name: 'Office', queries: 18 }] });
	assert.ok(p.nodes().includes('Office'));
	assert.ok(p.nodes().includes('18'));
	const auth = panel({error:'auth',protection:null});
	auth.input('Username').value = 'admin';
	auth.input('Password').value = 'secret';
	await auth.click('Save login on router');
	assert.deepEqual(auth.writes, [['admin', 'secret']]);
	assert.equal(auth.input('Password').value, '');
});

test('block details, exceptions and manual device filtering require confirmation', async () => {
	const p = panel();
	assert.equal(p.nodes().filter(n => n.tag === 'details' && !n.attrs.class).length, 5);
	assert.ok(p.nodes().includes('Device details'));
	assert.ok(p.nodes().includes('No exact matches in recent blocks.'));
	const zoom = panel({ blocks: [{ domain: 'ads.example', client: '192.0.2.1', filter: 'My list' }] });
	assert.ok(zoom.nodes().includes('ads.example · My list'));
	p.click('Show all details');
	assert.equal(p.nodes().filter(n => n.open).length, 6);
	assert.ok(p.nodes().includes('Rule: ||ad.example^'));
	await p.click('Allow');
	await p.click('Remove');
	await p.click('Pause');
	assert.deepEqual(p.writes.map(a => a.slice(2)), [['allow', 'ad.example'], ['unallow', 'allowed.example'], ['pause', 'TV']]);
	assert.match(p.prompts.at(-1), /manually/);
	const range = panel({clients:[{name:'LAN',ids:['192.0.2.0/24']}]});
	assert.ok(!range.nodes().includes('Pause'));
	const paused = panel({ clients: [{ name: 'TV', paused: true }] });
	await paused.click('Resume');
	assert.deepEqual(paused.writes[0].slice(2), ['resume', 'TV']);
	assert.ok(panel({ clients: [] }).nodes().some(n => typeof n === 'string' && n.includes('persistent client')));
});

test('list actions preserve opaque references and do not submit private URLs', async () => {
	const p = panel();
	p.input('List name').value = 'New';
	p.input('Public HTTPS URL').value = 'https://user:secret@example.org/list';
	await p.click('Add list');
	assert.equal(p.prompts.length, 0);
	p.input('Public HTTPS URL').value = 'https://example.org/new';
	await p.click('Add list');
	p.nodes().find(n => n.attrs?.value === 'Ads').value = 'Renamed';
	await p.click('Rename');
	await p.click('Disable', 2);
	await p.click('Remove', 1);
	await p.click('Refresh lists');
	assert.deepEqual(p.writes.map(a => a[2]), ['list_add', 'list_set', 'list_set', 'list_remove', 'list_refresh']);
	assert.deepEqual(JSON.parse(p.writes[1][3]), { name: 'Renamed', url: 'list:42', enabled: true });
	assert.equal(JSON.parse(p.writes[2][3]).enabled, false);
	assert.equal(p.prompts.length, 5);
});

test('cancelled or insecure changes do not send credentials', async () => {
	const p = panel({error:'auth',protection:null});
	p.input('Password').value = 'secret';
	p.window.isSecureContext = false;
	await p.click('Save login on router');
	assert.ok(!p.prompts.join('').includes('secret'));
	p.window.isSecureContext = true;
	p.window.confirm = () => false;
	await p.click('Save login on router');
	assert.equal(p.writes.length, 0);
});
