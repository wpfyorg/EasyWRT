const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const source = fs.readFileSync('overlay/www/luci-static/resources/view/cortex/set/chanai.js', 'utf8');

function fixture(fail = false) {
	const calls = [], last = {};
	const status = id => ({ running: true, enabled: true, radios: [{ name: 'radio0', up: true, enabled_ai: true, last_request: last[id] },
		{ name: 'radio1', up: true, enabled_ai: true, plan: {} }] });
	const queue = (id, radio) => {
		calls.push([id, radio]);
		last[id] = { id, ok: !fail };
		return { queued: true, id };
	};
	const rpc = { declare: ({ method }) => async (id, action, radio) => method === 'channel_read' ? status(id) : queue(id, radio) };
	const chanai = { fmt: {}, BAND: {}, status: async () => status('local'), optimize: radio => queue('local', radio), radio: st => st.radios[0] };
	const page = Function('view', 'rpc', 'chanai', '_', 'setTimeout', source)({ extend: x => x }, rpc, chanai, s => ({ format: () => s }), fn => fn());
	Object.assign(page, { aps: [{ mac: 'office', chanai: true }, { mac: 'readonly' }], progress: {}, root: { isConnected: true }, drawLive() {} });
	return { page, calls };
}

test('network scan waits for each result, skips reporting-only APs and pending proposals', async () => {
	const { page, calls } = fixture();
	await page.scanNetwork({}, {});
	assert.deepEqual(calls, [['local', 'radio0'], ['office', 'radio0']]);
	assert.equal(page.scanning, false);
});

test('a failed radio stops the scan before the next AP', async () => {
	const { page, calls } = fixture(true);
	await page.scanNetwork({}, {});
	assert.deepEqual(calls, [['local', 'radio0']]);
});

test('overlap excludes self and distinguishes adjacent 2.4 GHz from 5 GHz primaries', () => {
	const conflicts = Function(source.slice(source.indexOf('function conflicts'), source.indexOf('return view.extend')) + 'return conflicts')();
	const nodes = [{ id: 'a', name: 'A', channels: [1, 36] }, { id: 'b', name: 'B', channels: [4, 40] }];
	assert.deepEqual(conflicts(nodes, 'a', 1), ['B']);
	assert.deepEqual(conflicts(nodes, 'a', 36), []);
	assert.deepEqual(conflicts(nodes, 'a', 40), ['B']);
});
