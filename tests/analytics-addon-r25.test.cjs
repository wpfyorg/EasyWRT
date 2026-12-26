// NODE_PATH=.work/tests/node_modules node --test tests/analytics-addon-r25.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BUILD = process.env.UCODE_BUILD || '.work/ctest25';
const UCODE = path.join(ROOT, BUILD, 'ucode');
const SO = path.join(ROOT, BUILD, '*.so');
const EVENTHISTORY = path.join(ROOT, 'overlay/usr/share/ucode/cortex/eventhistory.uc');
const SERVICE = path.join(ROOT, 'overlay/usr/libexec/easywrt-analytics.uc');
const INIT = path.join(ROOT, 'overlay/etc/init.d/easywrt-analytics');

function setup() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-analytics-'));
	const cortex = path.join(dir, 'cortex');
	fs.mkdirSync(cortex);
	fs.writeFileSync(path.join(cortex, 'eventhistory.uc'), fs.readFileSync(EVENTHISTORY));
	fs.writeFileSync(path.join(dir, 'state.json'), 'null');
	fs.writeFileSync(path.join(dir, 'recent.json'), '[]');
	fs.writeFileSync(path.join(dir, 'calls.log'), '');
	fs.writeFileSync(path.join(cortex, 'analyticsstore.uc'), `
import * as fs from 'fs';
const state = ${JSON.stringify(path.join(dir, 'state.json'))};
const calls = ${JSON.stringify(path.join(dir, 'calls.log'))};
const fail = ${JSON.stringify(path.join(dir, 'write.fail'))};
function log(s) {
	let f = fs.open(calls, 'a');
	if (!f) return;
	f.write(s + '\\n');
	f.close();
}
export function read(key) {
	let raw;
	try { raw = json(fs.readfile(state)); } catch (e) { raw = null; }
	return type(raw) == 'array' ? raw : null;
};
export function write(key, value) {
	log('write:' + key);
	if (key != 'events' || type(value) != 'array') return false;
	if (fs.lstat(fail)) return false;
	fs.unlink(state); fs.writefile(state, sprintf('%J', value));
	return true;
};
export function restore() { log('restore'); return { ok: true }; };
export function checkpoint(force) { log('checkpoint:' + (force ? 'force' : 'soft')); };
`);
	fs.writeFileSync(path.join(cortex, 'timeline.uc'), `
import * as fs from 'fs';
export function recent() {
	let raw = json(fs.readfile(${JSON.stringify(path.join(dir, 'recent.json'))}) || '[]');
	if (type(raw) != 'array') die('bad');
	return raw;
};
`);
	fs.writeFileSync(path.join(cortex, 'regional.uc'), `
import * as fs from 'fs';
export function sample() {
	if (fs.lstat(${JSON.stringify(path.join(dir, 'sample.fail'))})) die('secret-region-error');
	let file = ${JSON.stringify(path.join(dir, 'calls.log'))};
	let f = fs.open(file, 'a');
	if (f) { f.write('sample\\n'); f.close(); }
};
`);
	fs.writeFileSync(path.join(cortex, 'devicestate.uc'), `
export function capture() {};
`);
	return { dir, cortex, state: path.join(dir, 'state.json'), recent: path.join(dir, 'recent.json'), calls: path.join(dir, 'calls.log') };
}

function run(dir, expr) {
	const r = spawnSync(UCODE, [ '-L', SO, '-L', path.join(dir, '*.uc'), '-e', expr ], { encoding: 'utf8', timeout: 10000 });
	assert.equal(r.status, 0, r.stderr);
	return r.stdout;
}

function event(n, extra = {}) {
	return { time: n, category: 'link', device: 'eth0', action: 'up', detail: 'link', signal: 'up', source: 'netifd', ...extra };
}

test('history revalidates stored events and capture dedups, sorts and bounds', () => {
	const env = setup();
	try {
		const good = event(100);
		const good2 = event(200, { signal: -42 });
		const stored = [
			good,
			null,
			{ ...event(1), time: -5 },
			{ ...event(1), time: '10' },
			{ ...event(1), category: '' },
			{ ...event(1), device: 7 },
			{ ...event(1), detail: { bad: true } },
			{ ...event(1), signal: {} },
			event(3, { detail: 'a\tb\nc', source: 'x'.repeat(100) }),
			good2
		];
		const inf = JSON.stringify(event(4)).replace('"signal":"up"', '"signal":1e400');
		const ninf = JSON.stringify(event(5)).replace('"signal":"up"', '"signal":-1e400');
		fs.writeFileSync(env.state, JSON.stringify(stored).slice(0, -1) + ',' + inf + ',' + ninf + ']');
		let out = JSON.parse(run(env.dir, 'import * as h from "cortex.eventhistory"; print(sprintf("%J", h.history()));'));
		assert.equal(out.length, 3);
		assert.deepEqual(out[0], good);
		assert.equal(out[1].detail, 'a b c');
		assert.equal(out[1].source.length, 32);
		assert.deepEqual(out[2], good2);

		fs.writeFileSync(env.state, JSON.stringify([ good ]));
		fs.writeFileSync(env.recent, JSON.stringify([ good, event(150), event(150), event(50) ]));
		out = JSON.parse(run(env.dir, 'import * as h from "cortex.eventhistory"; print(sprintf("%J", h.capture()));'));
		assert.deepEqual(out.map(e => e.time), [ 50, 100, 150 ]);
		assert.deepEqual(JSON.parse(fs.readFileSync(env.state, 'utf8')), out);

		const finite = event(250);
		fs.writeFileSync(env.state, JSON.stringify([]));
		const rawInf = JSON.stringify(event(260)).replace('"signal":"up"', '"signal":1e400');
		const rawNegInf = JSON.stringify(event(270)).replace('"signal":"up"', '"signal":-1e400');
		fs.writeFileSync(env.recent, '[' + JSON.stringify(finite) + ',' + rawInf + ',' + rawNegInf + ']');
		out = JSON.parse(run(env.dir, 'import * as h from "cortex.eventhistory"; print(sprintf("%J", h.capture()));'));
		assert.deepEqual(out, [ finite ]);

		fs.writeFileSync(env.state, JSON.stringify([]));
		const many = Array.from({ length: 620 }, (_, i) => event(1000 + i));
		fs.writeFileSync(env.recent, JSON.stringify(many));
		out = JSON.parse(run(env.dir, 'import * as h from "cortex.eventhistory"; print(sprintf("%J", h.capture()));'));
		assert.equal(out.length, 500);
		assert.equal(out[0].time, 1120);
		assert.equal(out.at(-1).time, 1619);
	} finally {
		fs.rmSync(env.dir, { recursive: true, force: true });
	}
});

test('history and capture handle malformed storage and timeline failures', () => {
	const env = setup();
	try {
		fs.writeFileSync(env.state, '{not json');
		fs.writeFileSync(env.recent, '"not-an-array"');
		let out = JSON.parse(run(env.dir, 'import * as h from "cortex.eventhistory"; print(sprintf("%J", h.history()));'));
		assert.deepEqual(out, []);
		out = JSON.parse(run(env.dir, 'import * as h from "cortex.eventhistory"; print(sprintf("%J", h.capture()));'));
		assert.deepEqual(out, []);
	} finally {
		fs.rmSync(env.dir, { recursive: true, force: true });
	}
});

function serviceCopy(env) {
	const src = fs.readFileSync(SERVICE, 'utf8').replaceAll('/etc/easywrt-analytics', env.dir);
	const file = path.join(env.dir, 'service.uc');
	fs.writeFileSync(file, src);
	return file;
}

function waitFor(fn, ms = 4000) {
	const end = Date.now() + ms;
	return new Promise((resolve, reject) => {
		const check = () => {
			if (fn()) return resolve();
			if (Date.now() > end) return reject(new Error('timeout'));
			setTimeout(check, 25);
		};
		check();
	});
}

function runService(env) {
	return spawn(UCODE, [ '-L', SO, '-L', path.join(env.dir, '*.uc'), serviceCopy(env) ], { stdio: 'ignore' });
}

test('service stays idle without markers and exits when disabled', async () => {
	const env = setup();
	try {
		const r = spawnSync(UCODE, [ '-L', SO, '-L', path.join(env.dir, '*.uc'), serviceCopy(env) ], { timeout: 3000 });
		assert.equal(r.status, 0);
		assert.equal(fs.readFileSync(env.calls, 'utf8'), '');

		fs.writeFileSync(path.join(env.dir, 'events.enabled'), '');
		const child = runService(env);
		await waitFor(() => fs.readFileSync(env.calls, 'utf8').includes('write:events'));
		fs.unlinkSync(path.join(env.dir, 'events.enabled'));
		await new Promise(resolve => child.once('exit', resolve));
		const calls = fs.readFileSync(env.calls, 'utf8');
		assert.match(calls, /restore/);
		assert.match(calls, /checkpoint:force/);
		assert.doesNotMatch(calls, /sample/);
	} finally {
		fs.rmSync(env.dir, { recursive: true, force: true });
	}
});

test('service samples opted-in regions and events and checkpoints on stop', async () => {
	const env = setup();
	try {
		fs.writeFileSync(path.join(env.dir, 'events.enabled'), '');
		fs.writeFileSync(path.join(env.dir, 'regions.enabled'), '');
		fs.writeFileSync(env.recent, JSON.stringify([ event(10) ]));
		const child = runService(env);
		await waitFor(() => {
			const c = fs.readFileSync(env.calls, 'utf8');
			return c.includes('sample') && c.includes('write:events');
		});
		child.kill('SIGTERM');
		await new Promise(resolve => child.once('exit', resolve));
		const calls = fs.readFileSync(env.calls, 'utf8');
		assert.equal((calls.match(/restore/g) || []).length, 1);
		assert.match(calls, /sample/);
		assert.match(calls, /checkpoint:force/);
		const stored = JSON.parse(fs.readFileSync(env.state, 'utf8'));
		assert.deepEqual(stored, [ event(10) ]);
	} finally {
		fs.rmSync(env.dir, { recursive: true, force: true });
	}
});

test('capture surfaces a history write failure', () => {
	const env = setup();
	try {
		fs.writeFileSync(env.state, JSON.stringify([ event(10) ]));
		fs.writeFileSync(path.join(env.dir, 'write.fail'), '');
		const r = spawnSync(UCODE, [ '-L', SO, '-L', path.join(env.dir, '*.uc'), '-e', 'import * as h from "cortex.eventhistory"; h.capture();' ], { encoding: 'utf8', timeout: 10000 });
		assert.notEqual(r.status, 0);
		assert.match(r.stderr, /event history write failed/);
		assert.deepEqual(JSON.parse(fs.readFileSync(env.state, 'utf8')), [ event(10) ]);
	} finally {
		fs.rmSync(env.dir, { recursive: true, force: true });
	}
});

test('service reports sampler failures once without leaking details', async () => {
	const env = setup();
	try {
		fs.writeFileSync(path.join(env.dir, 'events.enabled'), '');
		fs.writeFileSync(path.join(env.dir, 'regions.enabled'), '');
		fs.writeFileSync(path.join(env.dir, 'write.fail'), '');
		fs.writeFileSync(path.join(env.dir, 'sample.fail'), '');
		const child = spawn(UCODE, [ '-L', SO, '-L', path.join(env.dir, '*.uc'), serviceCopy(env) ], { stdio: [ 'ignore', 'ignore', 'pipe' ] });
		let err = '';
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', chunk => { err += chunk; });
		await waitFor(() => fs.readFileSync(env.calls, 'utf8').includes('checkpoint:soft'));
		child.kill('SIGTERM');
		await new Promise(resolve => child.once('exit', resolve));
		assert.equal((err.match(/easywrt-analytics: regions failed/g) || []).length, 1);
		assert.equal((err.match(/easywrt-analytics: events failed/g) || []).length, 1);
		assert.doesNotMatch(err, /secret/);
	} finally {
		fs.rmSync(env.dir, { recursive: true, force: true });
	}
});

test('service skips final checkpoint when storage mode changed before exit', async () => {
	const env = setup();
	try {
		fs.writeFileSync(path.join(env.dir, 'events.enabled'), '');
		const child = runService(env);
		await waitFor(() => fs.readFileSync(env.calls, 'utf8').includes('checkpoint:soft'));
		fs.writeFileSync(path.join(env.dir, 'usb.enabled'), '');
		child.kill('SIGTERM');
		await new Promise(resolve => child.once('exit', resolve));
		const calls = fs.readFileSync(env.calls, 'utf8');
		assert.doesNotMatch(calls, /checkpoint:force/);
	} finally {
		fs.rmSync(env.dir, { recursive: true, force: true });
	}
});

test('init script opts in only through regular marker files', () => {
	const text = fs.readFileSync(INIT, 'utf8');
	assert.match(text, /events\.enabled/);
	assert.match(text, /regions\.enabled/);
	assert.match(text, /USE_PROCD=1/);
	assert.match(text, /procd_set_param command \/usr\/bin\/ucode \/usr\/libexec\/easywrt-analytics\.uc/);
	assert.equal(spawnSync('sh', [ '-n', INIT ]).status, 0);
});

test('service reports restore failure once while waiting', async () => {
	const env = setup();
	try {
		fs.writeFileSync(path.join(env.cortex, 'analyticsstore.uc'), `
import * as fs from 'fs';
const calls = ${JSON.stringify(path.join(env.dir, 'calls.log'))};
export function read() { return null; };
export function write() { return false; };
export function restore() {
	let f = fs.open(calls, 'a');
	if (f) { f.write('restore\\n'); f.close(); }
	return { ok: false, error: 'usb' };
};
export function checkpoint() { return { ok: true }; };
`);
		fs.writeFileSync(path.join(env.dir, 'events.enabled'), '');
		const child = spawn(UCODE, [ '-L', SO, '-L', path.join(env.dir, '*.uc'), serviceCopy(env) ], { stdio: [ 'ignore', 'ignore', 'pipe' ] });
		let err = '';
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', chunk => { err += chunk; });
		await waitFor(() => fs.readFileSync(env.calls, 'utf8').includes('restore'));
		await new Promise(resolve => setTimeout(resolve, 200));
		child.kill('SIGTERM');
		await new Promise(resolve => child.once('exit', resolve));
		assert.equal((err.match(/easywrt-analytics: restore failed/g) || []).length, 1);
		assert.doesNotMatch(err, /secret/);
	} finally {
		fs.rmSync(env.dir, { recursive: true, force: true });
	}
});


test('service holds its sampler lock until final checkpoint and exit', async () => {
	const env = setup();
	try {
		fs.writeFileSync(path.join(env.dir, 'events.enabled'), '');
		fs.writeFileSync(env.recent, JSON.stringify([ event(10) ]));
		const child = runService(env);
		await waitFor(() => fs.readFileSync(env.calls, 'utf8').includes('write:events'));
		const probe = (mode) => spawnSync(UCODE, [ '-L', SO, '-L', path.join(env.dir, '*.uc'), '-e',
			`import * as fs from 'fs'; let f = fs.open('${env.dir}/.sampler.lock', '${mode}', 0o600); ` +
			`if (!f) exit(3); let ok = false; try { ok = f.lock('xn') === true; } catch (e) {} f.close(); ` +
			`print(ok ? 'free' : 'busy');` ], { encoding: 'utf8', timeout: 3000 });
		assert.equal(probe('r').stdout.trim(), 'busy');

		const duplicate = spawnSync(UCODE, [ '-L', SO, '-L', path.join(env.dir, '*.uc'), serviceCopy(env) ], { timeout: 3000 });
		assert.notEqual(duplicate.status, 0);
		assert.equal(fs.readFileSync(env.calls, 'utf8').match(/write:events/g).length, 1);

		child.kill('SIGTERM');
		await new Promise(resolve => child.once('exit', resolve));
		assert.match(fs.readFileSync(env.calls, 'utf8'), /checkpoint:force/);
		assert.equal(fs.existsSync(path.join(env.dir, '.sampler.lock')), true);
		assert.equal(probe('r').stdout.trim(), 'free');
	} finally {
		fs.rmSync(env.dir, { recursive: true, force: true });
	}
});
