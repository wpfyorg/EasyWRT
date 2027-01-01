// NODE_PATH=.work/tests/node_modules node --test tests/traffic-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '../overlay');
const resources = path.join(root, 'www/luci-static/resources');
const nlbwSource = fs.readFileSync(path.join(resources, 'cortex/nlbw.js'), 'utf8');

function loadNlbw({ rpcHandlers = {}, exec = async () => null, read = async () => '' } = {}) {
	const calls = [];
	const specs = [];
	const rpc = {
		declare: spec => { specs.push(spec); return async (...args) => {
			calls.push({ object: spec.object, method: spec.method, args });
			const fn = rpcHandlers[spec.method];
			if (fn) return fn(...args);
			throw new Error(`Unexpected RPC ${spec.object}.${spec.method}`);
		}; }
	};
	const fsMock = {
		exec_direct: async (action, args, mode) => {
			let timeout = null;
			if (action === '/usr/bin/timeout') {
				const at = args.indexOf('/usr/libexec/nlbwmon-action');
				timeout = args.slice(0, at);
				action = args[at];
				args = args.slice(at + 1);
			}
			calls.push({ method: 'exec', action, args, mode, timeout });
			return exec(action, args);
		},
		read: async (file) => {
			calls.push({ method: 'read', file });
			return read(file);
		}
	};
	const L = { resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback) };
	const mod = Function('baseclass', 'rpc', 'fs', 'L', '_', nlbwSource)(
		{ extend: obj => obj }, rpc, fsMock, L, s => s);
	return { mod, calls, specs };
}

test('Traffic payload files exist and nlbw.js only depends on core modules', () => {
	for (const file of [
		'www/luci-static/resources/cortex/nlbw.js',
		'etc/init.d/easywrt-nlbwmon-watchdog',
		'usr/libexec/easywrt-nlbwmon-watchdog'
	]) {
		const stat = fs.statSync(path.join(root, file));
		assert.ok(stat.isFile(), file);
		if (!file.endsWith('nlbw.js')) assert.ok(stat.mode & 0o111, `${file} is executable`);
	}
	for (const file of ['etc/init.d/easywrt-nlbwmon-watchdog', 'usr/libexec/easywrt-nlbwmon-watchdog']) {
		const text = fs.readFileSync(path.join(root, file), 'utf8');
		assert.doesNotMatch(text, /\/etc\/config\/nlbwmon|\/var\/lib\/nlbwmon/, file);
		assert.doesNotMatch(text, /\.apk-new/, `${file} must not move or delete user .apk-new files`);
	}
	const requires = [...nlbwSource.matchAll(/^'require ([^']+)'/gm)].map(m => m[1]);
	assert.deepEqual(requires.sort(), ['baseclass', 'fs', 'rpc']);
	assert.doesNotMatch(nlbwSource, /\/etc\/config\/nlbwmon|\/var\/lib\/nlbwmon|\/etc\/init\.d\/nlbwmon/);
	assert.doesNotMatch(nlbwSource, /uci\.|service_ownership|nlbwmon-action.*(?:commit|restart)/);
});

test('nlbw.js reports absent helper, denied helper and unavailable helper distinctly', async () => {
	let loaded = loadNlbw({ exec: async () => { throw new Error('ENOENT: no such file or directory'); } });
	let state = await loaded.mod.runState(['periods']);
	assert.equal(state.ok, false);
	assert.equal(state.absent, true);
	assert.equal(state.denied, false);
	assert.equal(state.timeout, false);
	assert.equal(await loaded.mod.run(['periods']), null);
	assert.equal((await loaded.mod.periodsState()).absent, true);
	assert.equal(await loaded.mod.periods(), null);

	loaded = loadNlbw({ exec: async () => { throw new Error('Access denied'); } });
	state = await loaded.mod.runState(['download']);
	assert.equal(state.denied, true);
	assert.equal(state.absent, false);

	loaded = loadNlbw({ exec: async () => { throw new Error('I/O error'); } });
	state = await loaded.mod.runState(['download']);
	assert.equal(state.ok, false);
	assert.equal(state.denied, false);
	assert.equal(state.absent, false);
	assert.match(state.error, /I\/O error/);

	loaded = loadNlbw({ exec: async () => null });
	state = await loaded.mod.runState(['download']);
	assert.equal(state.ok, false);
	assert.equal(state.error, 'empty');

	loaded = loadNlbw({ exec: async () => ({ periods: ['2026-01-02', '2026-01-01'] }) });
	state = await loaded.mod.periodsState();
	assert.equal(state.ok, true);
	assert.deepEqual(state.data.periods, ['2026-01-02', '2026-01-01']);
});

test('nlbw.js keeps protocol file absent, denied, empty and valid states distinct', async () => {
	let loaded = loadNlbw({ read: async () => { throw new Error('ENOENT: no such file'); } });
	let state = await loaded.mod.namesState();
	assert.equal(state.state, 'absent');
	assert.equal(state.absent, true);
	assert.equal((await loaded.mod.names()).state, 'absent');

	loaded = loadNlbw({ read: async () => { throw new Error('Permission denied'); } });
	state = await loaded.mod.namesState();
	assert.equal(state.state, 'denied');
	assert.equal(state.denied, true);

	loaded = loadNlbw({ read: async () => { throw new Error('Input/output error'); } });
	state = await loaded.mod.namesState();
	assert.equal(state.state, 'unavailable');

	loaded = loadNlbw({ read: async () => '' });
	state = await loaded.mod.namesState();
	assert.equal(state.ok, true);
	assert.equal(state.state, 'empty');

	loaded = loadNlbw({ read: async () => '6 443 HTTPS\n' });
	const names = await loaded.mod.names();
	assert.equal(names.state, 'ok');
	assert.equal(names['6 443'], 'HTTPS');
});

test('stalled nlbw reads time out as unavailable instead of hanging', async () => {
	const loaded = loadNlbw({
		exec: () => new Promise(() => {}),
		read: () => new Promise(() => {})
	});
	const started = Date.now();
	const state = await loaded.mod.runState(['download'], 25);
	assert.equal(state.ok, false);
	assert.equal(state.timeout, true);
	assert.equal(state.denied, false);
	assert.equal(state.absent, false);
	assert.match(state.error, /timed out/i);
	assert.equal(await loaded.mod.run(['download'], 25), null);
	assert.equal(loaded.calls.filter(c => c.method === 'exec').length, 1, 'timeout is cached instead of starting another helper');
	assert.equal((await loaded.mod.periodsState(25)).timeout, true);
	assert.equal(loaded.calls.filter(c => c.method === 'exec').length, 2);

	const names = await loaded.mod.namesState(25);
	assert.equal(names.state, 'unavailable');
	assert.equal(names.timeout, true);
	assert.ok(Date.now() - started < 1000, 'bounded reads must not wait for the default timeout');
});

test('nlbw runs its helper directly with the granted action', async () => {
	const loaded = loadNlbw({ exec: async () => ({ columns: [], data: [] }) });
	await loaded.mod.runState(['download'], 1000);
	const call = loaded.calls.find(c => c.method === 'exec');
	assert.ok(call, 'helper was started');
	assert.equal(call.action, '/usr/libexec/nlbwmon-action');
	assert.deepEqual(call.args, [ 'download' ]);
});

test('nlbw RPC declarations reject non-zero ubus statuses', () => {
	const { specs } = loadNlbw();
	const byMethod = Object.fromEntries(specs.map(spec => [ spec.method, spec ]));
	for (const method of [ 'dependencies', 'feature_review', 'feature_apply', 'job_status' ]) {
		assert.ok(byMethod[method], method);
		assert.equal(byMethod[method].reject, true, method);
	}
});

test('dependencies reports missing nlbwmon packages honestly and never mutates nlbwmon', async () => {
	let loaded = loadNlbw({
		rpcHandlers: {
			dependencies: async () => ({ missing: {
				activity: ['nlbwmon', 'luci-app-nlbwmon'],
				history: []
			} })
		}
	});
	let deps = await loaded.mod.dependencies();
	assert.equal(deps.ok, true);
	assert.deepEqual(deps.missing.activity, ['nlbwmon', 'luci-app-nlbwmon']);
	assert.deepEqual(loaded.calls.map(c => `${c.object}.${c.method}`), ['easywrt.dependencies']);

	loaded = loadNlbw({
		rpcHandlers: {
			dependencies: async () => ({ missing: { activity: ['luci-app-nlbwmon'] } })
		}
	});
	deps = await loaded.mod.dependencies();
	assert.equal(deps.ok, true);
	assert.deepEqual(deps.missing.activity, ['luci-app-nlbwmon']);

	loaded = loadNlbw({
		rpcHandlers: {
			dependencies: async () => { throw new Error('Access denied'); }
		}
	});
	deps = await loaded.mod.dependencies();
	assert.equal(deps.ok, false);
	assert.equal(deps.denied, true);
	assert.deepEqual(deps.missing, {});
});

test('feature review and apply keep the Issue #1 activity feature contract', async () => {
	const reviewCalls = [];
	const loaded = loadNlbw({
		rpcHandlers: {
			feature_review: async (feature) => {
				reviewCalls.push(feature);
				return { ok: true, feature, packages: ['nlbwmon', 'luci-app-nlbwmon'],
					missing: ['nlbwmon', 'luci-app-nlbwmon'], blockers: [], warnings: [], can_apply: true };
			},
			feature_apply: async (feature, confirm) => {
				reviewCalls.push([feature, confirm]);
				return { ok: false, error: 'blocked', reason: 'Router is offline.', blockers: ['Router is offline.'] };
			}
		}
	});
	const review = await loaded.mod.reviewFeature('activity');
	assert.equal(review.ok, true);
	assert.equal(review.review.feature, 'activity');
	assert.deepEqual(review.review.packages, ['nlbwmon', 'luci-app-nlbwmon']);
	const apply = await loaded.mod.applyFeature('activity');
	assert.equal(apply.ok, false);
	assert.equal(apply.reason, 'Router is offline.');
	assert.deepEqual(reviewCalls, ['activity', ['activity', true]]);
});


test('nlbw dependencies preserves the response envelope for the missing map', async () => {
	let spec;
	const rpc = { declare: options => { if (options.method === 'dependencies') spec = options; return async () => ({ missing: { activity: ['nlbwmon'] } }); } };
	const mod = Function('baseclass', 'rpc', 'fs', 'L', '_', nlbwSource)(
		{ extend: obj => obj }, rpc, { exec_direct: async () => null, read: async () => '' },
		{ resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback) }, s => s);
	const deps = await mod.dependencies();
	assert.deepEqual(spec.expect, { '': {} });
	assert.deepEqual(spec.params, [ 'pairing' ]);
	assert.deepEqual(deps.missing.activity, ['nlbwmon']);
});

test('nlbw dependencies opts out of protection pairing checks', async () => {
	const calls = [];
	const rpc = { declare: () => async (...args) => { calls.push(args); return { missing: { activity: [] } }; } };
	const mod = Function('baseclass', 'rpc', 'fs', 'L', '_', nlbwSource)(
		{ extend: obj => obj }, rpc, { exec_direct: async () => null, read: async () => '' },
		{ resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback) }, s => s);
	await mod.dependencies();
	assert.deepEqual(calls, [ [ false ] ]);
});
