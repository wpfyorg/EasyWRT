'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const overlay = path.join(__dirname, '../overlay');
const resources = path.join(overlay, 'www/luci-static/resources');
const read = file => fs.readFileSync(path.join(resources, file), 'utf8');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const until = async (fn, label) => {
	for (let i = 0; i < 80; i++) {
		if (fn()) return;
		await tick();
	}
	assert.fail(label || 'condition not reached');
};

const defaultState = { ok: true, ownership: { mode: 'external', origin: null }, detected: { present: true }, setup: false };
const managedState = { ok: true, ownership: { mode: 'managed', origin: 'import' }, detected: { present: true }, setup: false };

function makeEnv({ state, review, apply, job, menu, readOnly = false, service = {}, kv = true } = {}) {
	const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/profiles' });
	const { window } = dom, { document } = window;
	window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
	function E(tag, attrs, children = []) {
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (typeof val === 'function') el.addEventListener(key, val);
			else if (val != null) el.setAttribute(key, val);
		}
		el.append(...[children].flat(Infinity).filter(x => x != null && x !== false));
		return el;
	}
	const calls = [], pollers = [];
	let current = state || defaultState;
	const serviceCfg = service === null ? null : { '.name': 'main', network: 'lan', enabled: '1', band_steering_interval: '120000', ...service };
	const handlers = {
		usteer_service_state: async () => { calls.push(['easywrt.addons', 'usteer_service_state']); return current; },
		usteer_service_review: async (...args) => {
			calls.push(['easywrt.addons', 'usteer_service_review', ...args]);
			return review ? review(...args) : { ok: true, can_apply: true, steps: ['Scope steering'], warnings: [] };
		},
		usteer_service_apply: async (...args) => {
			calls.push(['easywrt.addons', 'usteer_service_apply', ...args]);
			return apply ? apply(...args) : { ok: true, accepted: true, job: { id: 'job-1', done: false } };
		},
		usteer_job_status: async (...args) => {
			calls.push(['easywrt.addons', 'usteer_job_status', ...args]);
			return job ? job(...args) : { id: 'job-1', done: true, ok: true, result: { applied: true } };
		}
	};
	const rpc = {
		declare: ({ object, method }) => async (...args) => {
			if (object === 'easywrt.addons') {
				if (handlers[method]) return handlers[method](...args);
				calls.push([object, method, ...args]);
				return null;
			}
			if (method === 'status') return { config: true, service: true, conflict: null };
			if (method === 'roams') return {};
			if (method === 'getHostHints') return {};
			if (method === 'get_config') return null;
			return {};
		}
	};
	const L = {
		url: s => '/' + s,
		resolveDefault: (p, f) => Promise.resolve(p).catch(() => f),
		require: () => Promise.reject(new Error('HTTP error 404'))
	};
	const ui = {
		menu: { load: async () => ({ children: { admin: { children: { settings: { children: menu || { profiles: { satisfied: true, readonly: readOnly } } } } } } }) },
		showModal(title, body) {
			document.querySelector('[role=modal]')?.remove();
			const modal = E('div', { role: 'modal' }, [E('strong', {}, [title]), ...body]);
			document.body.append(modal);
		},
		hideModal() { document.querySelector('[role=modal]')?.remove(); }
	};
	const uci = {
		unload() {},
		sections: (c, t) => {
			if (c === 'usteer' && t === 'usteer') return serviceCfg ? [serviceCfg] : [];
			if (c === 'wireless' && t === 'wifi-device') return [
				{ '.name': 'radio0', band: '2g' },
				{ '.name': 'radio1', band: '5g' }
			];
			if (c === 'wireless' && t === 'wifi-iface') return [
				{ '.name': 'ap0', device: 'radio0', band: '2g', mode: 'ap', network: 'lan', ssid: 'home', encryption: 'sae', key: 'secret', ieee80211k: kv ? '1' : '0', bss_transition: kv ? '1' : '0' },
				{ '.name': 'ap1', device: 'radio1', band: '5g', mode: 'ap', network: 'lan', ssid: 'home', encryption: 'sae', key: 'secret', ieee80211k: kv ? '1' : '0', bss_transition: kv ? '1' : '0' }
			];
			return [];
		},
		set() { throw new Error('direct UCI write'); },
		save() { throw new Error('direct UCI save'); },
		commit() { throw new Error('direct UCI commit'); }
	};
	const settings = {
		useStyles: async () => {}, loadOpt: async () => [],
		status: (live, text) => E('span', {}, [text]),
		box: (title, icon, body) => E('section', { class: 'u-sbox' }, [E('div', { class: 'u-sbox-h' }, [E('span', {}, [title])]), ...body]),
		table: (cols, rows, foot, empty) => E('div', { class: 'u-table' }, rows.length ? rows.map(r => E('div', {}, cols.map(([, fn]) => fn(r)))) : [E('div', {}, [empty || ''])])
	};
	const data = {
		BAND: {}, loadCss: async () => {}, load: async () => ({ clients: [] }), poll: fn => pollers.push(fn),
		bandLabel: b => b || '', icon: () => E('span'), signalLevel: () => ({ tone: 'ok', word: 'Good' })
	};
	const cui = { client: c => E('span', {}, [c.display || c.mac]) };
	const env = {
		view: { extend: o => o }, dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
		ui, uci, set: settings, data, cui, L, E, _: s => s, window, document, location: window.location, history: window.history,
		rpc, baseclass: { extend: o => o }
	};
	const profiles = Function('baseclass', 'ui', 'uci', 'rpc', 'L', '_', 'E', 'document', read('cortex/profiles.js'))(
		env.baseclass, env.ui, env.uci, env.rpc, env.L, env._, env.E, env.document);
	const view = Function(...Object.keys({ ...env, profiles }), read('view/cortex/set/profiles.js'))(...Object.values({ ...env, profiles }));
	return { view, profiles, calls, pollers, document, window, ui, E, current: () => current, setCurrent: value => { current = value; }, serviceCfg };
}

const buttonWith = (root, label) => [...root.querySelectorAll('button')].find(b => b.textContent === label);
const modalButton = (document, label) => [...document.querySelectorAll('[role=modal] button')].find(b => b.textContent === label);
const applyCalls = calls => calls.filter(c => c[1] === 'usteer_service_apply');
const reviewCalls = calls => calls.filter(c => c[1] === 'usteer_service_review');
const jobCalls = calls => calls.filter(c => c[1] === 'usteer_job_status');

test('profiles UI and ACL have no direct UCI write bypass and use only uSteer-scoped RPCs', () => {
	const profiles = read('cortex/profiles.js');
	const view = read('view/cortex/set/profiles.js');
	assert.doesNotMatch(profiles, /uci\.set\s*\(|uci\.save\s*\(|uci\.commit\s*\(/);
	assert.doesNotMatch(view, /uci\.set\s*\(|uci\.save\s*\(|uci\.commit\s*\(/);
	assert.doesNotMatch(profiles, /'(service_state|service_review|service_apply|job_status)'/);
	assert.match(profiles, /'usteer_service_state'/);
	assert.match(profiles, /'usteer_service_review'/);
	assert.match(profiles, /'usteer_service_apply'/);
	assert.match(profiles, /'usteer_job_status'/);
	const acl = JSON.parse(fs.readFileSync(path.join(overlay, 'usr/share/rpcd/acl.d/easywrt-profiles.json'), 'utf8'))['easywrt-profiles'];
	assert.equal(acl.write.uci, undefined);
	assert.deepEqual(acl.write.ubus['easywrt.addons'], ['usteer_service_apply']);
	assert.deepEqual(acl.read.ubus['easywrt.addons'].sort(), ['usteer_job_status', 'usteer_service_review', 'usteer_service_state']);
});

test('external uSteer refuses editing until explicit Import and manage consent', async () => {
	const env = makeEnv({ state: { ok: true, ownership: { mode: 'external', origin: null }, detected: { present: true }, setup: false } });
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	const edit = [...root.querySelectorAll('button')].find(b => /Edit settings|Set up/.test(b.textContent));
	assert.ok(edit);
	assert.equal(edit.disabled, true);
	const importButton = buttonWith(root, 'Import and manage');
	const connectButton = buttonWith(root, 'Connect only');
	assert.ok(importButton, 'import consent action is offered');
	assert.ok(connectButton, 'connect-only action is offered');
	importButton.click();
	await until(() => env.document.querySelector('[role=modal]'), 'import confirmation modal');
	assert.deepEqual(reviewCalls(env.calls).at(-1).slice(2), ['import', 'import', {}]);
	assert.equal(applyCalls(env.calls).length, 0, 'no import before explicit consent');
	const confirm = env.document.querySelector('[role=modal] .primary');
	env.setCurrent({ ok: true, ownership: { mode: 'managed', origin: 'import' }, detected: { present: true }, setup: false });
	confirm.click();
	await until(() => applyCalls(env.calls).length === 1, 'import apply');
	assert.deepEqual(applyCalls(env.calls)[0].slice(2), ['import', 'import', {}, true]);
	await until(() => jobCalls(env.calls).length >= 1, 'job polling');
	await tick();
	const stateCalls = env.calls.filter(c => c[1] === 'usteer_service_state').length;
	assert.ok(stateCalls >= 2, 'ownership refreshed after success');
	const updated = env.view.render(await env.view.load());
	const enabled = [...updated.querySelectorAll('button')].find(b => /Edit settings|Set up/.test(b.textContent));
	assert.equal(enabled.disabled, false);
});

test('802.11k/v action follows edit eligibility and stays available for managed steering', async () => {
	const managed = makeEnv({ state: managedState, kv: false });
	const managedRoot = managed.view.render(await managed.view.load());
	const enable = buttonWith(managedRoot, 'Enable 802.11k/v');
	assert.ok(enable);
	enable.click();
	await until(() => managed.document.querySelector('[role=modal]'), '802.11k/v confirmation modal');
	assert.deepEqual(reviewCalls(managed.calls).at(-1).slice(2), ['configure', 'configure', {
		network: 'home', confirm_coordination: true, neighbors: true, transitions: true, settings: {}
	}]);

	for (const options of [
		{ state: defaultState, kv: false },
		{ state: { ok: true, ownership: { mode: 'connected', origin: 'connect' }, detected: { present: true }, setup: false }, kv: false },
		{ state: managedState, kv: false, readOnly: true }
	]) {
		const env = makeEnv(options);
		const root = env.view.render(await env.view.load());
		assert.equal(buttonWith(root, 'Enable 802.11k/v'), undefined);
	}
});

test('connected uSteer is read-only and Disconnect uses the canonical lifecycle payload', async () => {
	const env = makeEnv({ state: { ok: true, ownership: { mode: 'connected', origin: 'connect' }, detected: { present: true }, setup: false } });
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	const edit = [...root.querySelectorAll('button')].find(b => /Edit settings|Set up/.test(b.textContent));
	assert.equal(edit.disabled, true);
	assert.ok(root.textContent.includes('Connected read-only'));
	const disconnect = buttonWith(root, 'Disconnect');
	assert.ok(disconnect);
	assert.equal(buttonWith(root, 'Import and manage'), undefined);
	disconnect.click();
	await until(() => env.document.querySelector('[role=modal]'), 'disconnect confirmation modal');
	assert.deepEqual(reviewCalls(env.calls).at(-1).slice(2), ['disconnect', 'disconnect', {}]);
	assert.equal(applyCalls(env.calls).length, 0);
	env.setCurrent({ ok: true, ownership: { mode: 'external', origin: null }, detected: { present: true }, setup: false });
	env.document.querySelector('[role=modal] .primary').click();
	await until(() => applyCalls(env.calls).length === 1, 'disconnect apply');
	assert.deepEqual(applyCalls(env.calls)[0].slice(2), ['disconnect', 'disconnect', {}, true]);
	await until(() => jobCalls(env.calls).length >= 1, 'disconnect job polling');
	assert.equal(env.calls.some(c => /^service_|^job_status$/.test(c[1])), false);
});

test('read-only sessions cannot mutate even for managed uSteer', async () => {
	const env = makeEnv({ state: { ok: true, ownership: { mode: 'managed', origin: 'import' }, detected: { present: true } }, readOnly: true });
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	const edit = [...root.querySelectorAll('button')].find(b => /Edit settings|Set up/.test(b.textContent));
	assert.equal(edit.disabled, true);
	assert.equal([...root.querySelectorAll('button')].some(b => b.textContent === 'Import and manage' || b.textContent === 'Connect only'), false);
	assert.equal(buttonWith(root, 'Remove'), undefined);
	assert.ok(root.textContent.includes('Read-only access'));
	edit.click();
	assert.equal(applyCalls(env.calls).length, 0);
});

test('absent uSteer offers Install and manage and sends the canonical install payload', async () => {
	const env = makeEnv({ state: { ok: true, ownership: { mode: 'unknown', origin: null }, detected: { present: false, config: false, service: false }, setup: true, ready: false } });
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	const install = buttonWith(root, 'Install and manage');
	assert.ok(install, 'install action is offered for an absent daemon');
	assert.equal(applyCalls(env.calls).length, 0, 'no automatic install');
	install.click();
	await until(() => env.document.querySelector('[role=modal]'), 'install confirmation modal');
	assert.deepEqual(reviewCalls(env.calls).at(-1).slice(2), ['install', 'managed', {}]);
	assert.equal(applyCalls(env.calls).length, 0, 'no install before consent');
	env.setCurrent({ ok: true, ownership: { mode: 'managed', origin: 'install' }, detected: { present: true, config: true, service: true }, setup: false });
	env.document.querySelector('[role=modal] .primary').click();
	await until(() => applyCalls(env.calls).length === 1, 'install apply');
	assert.deepEqual(applyCalls(env.calls)[0].slice(2), ['install', 'managed', {}, true]);
	await until(() => jobCalls(env.calls).length >= 1, 'install job polling');
	await tick();
	assert.ok(env.calls.filter(c => c[1] === 'usteer_service_state').length >= 2, 'ownership refreshed after install');
});

test('managed remove keeps settings by default and requires a separate purge choice', async () => {
	const env = makeEnv({ state: { ok: true, ownership: { mode: 'managed', origin: 'install' }, detected: { present: true }, setup: false } });
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	const remove = buttonWith(root, 'Remove');
	assert.ok(remove, 'managed remove action is offered');
	remove.click();
	await until(() => env.document.querySelector('[role=modal]'), 'remove confirmation modal');
	assert.match(env.document.querySelector('[role=modal]').textContent, /Settings and history are kept by default/);
	assert.deepEqual(reviewCalls(env.calls).at(-1).slice(2), ['remove', null, { purge: false, confirm_purge: false }]);
	assert.equal(applyCalls(env.calls).length, 0);
	env.setCurrent({ ok: true, ownership: { mode: 'external', origin: null }, detected: { present: false }, setup: true });
	env.document.querySelector('[role=modal] .primary').click();
	await until(() => applyCalls(env.calls).length === 1, 'remove apply');
	assert.deepEqual(applyCalls(env.calls)[0].slice(2), ['remove', null, { purge: false, confirm_purge: false }, true]);
	await until(() => jobCalls(env.calls).length >= 1, 'remove job polling');

	const purgeEnv = makeEnv({ state: { ok: true, ownership: { mode: 'managed', origin: 'install' }, detected: { present: true }, setup: false } });
	const purgeRoot = purgeEnv.view.render(await purgeEnv.view.load());
	buttonWith(purgeRoot, 'Remove').click();
	await until(() => purgeEnv.document.querySelector('[role=modal]'), 'purge remove modal');
	const purgeBox = purgeEnv.document.querySelector('[role=modal] input[type=checkbox]');
	assert.ok(purgeBox, 'purge is a separate explicit option');
	purgeBox.click();
	purgeEnv.document.querySelector('[role=modal] .primary').click();
	await until(() => applyCalls(purgeEnv.calls).length === 1, 'purge remove apply');
	assert.deepEqual(applyCalls(purgeEnv.calls)[0].slice(2), ['remove', null, { purge: true, confirm_purge: true }, true]);
});

test('managed restore uses the canonical restore payload when a snapshot is available', async () => {
	const env = makeEnv({ state: { ok: true, ownership: { mode: 'managed', origin: 'import' }, detected: { present: true }, setup: false, transaction: { snapshot: 'snap-1' } } });
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	const restore = buttonWith(root, 'Restore saved settings');
	assert.ok(restore, 'restore action is offered when a baseline snapshot exists');
	restore.click();
	await until(() => env.document.querySelector('[role=modal]'), 'restore confirmation modal');
	assert.deepEqual(reviewCalls(env.calls).at(-1).slice(2), ['restore', null, {}]);
	env.document.querySelector('[role=modal] .primary').click();
	await until(() => applyCalls(env.calls).length === 1, 'restore apply');
	assert.deepEqual(applyCalls(env.calls)[0].slice(2), ['restore', null, {}, true]);
	await until(() => jobCalls(env.calls).length >= 1, 'restore job polling');
});

test('managed configure runs through lifecycle review, detached job and polling', async () => {
	const env = makeEnv({ state: managedState });
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	buttonWith(root, 'Edit settings').click();
	await until(() => root.querySelector('.ew-editor'), 'editor rendered');
	assert.equal(applyCalls(env.calls).length, 0);
	buttonWith(root, 'Review changes').click();
	await until(() => env.document.querySelector('[role=modal]'), 'review modal shown');
	assert.equal(applyCalls(env.calls).length, 0);
	const modal = env.document.querySelector('[role=modal]');
	modal.querySelector('input[type=checkbox]').click();
	const pending = modal.querySelector('.primary').onclick();
	await until(() => jobCalls(env.calls).length >= 1, 'job polling completed');
	await pending;
	assert.deepEqual(reviewCalls(env.calls).at(-1).slice(2), ['configure', 'configure', {
		network: 'home', confirm_coordination: true, settings: {}
	}]);
	assert.deepEqual(applyCalls(env.calls)[0].slice(2), ['configure', 'configure', {
		network: 'home', confirm_coordination: true, settings: {}
	}, true]);
	assert.ok(jobCalls(env.calls).length >= 1);
	assert.equal(env.calls.some(c => /^service_|^job_status$/.test(c[1])), false);
	assert.equal(root.querySelector('.ew-editor'), null, 'editor closed after refresh');
	assert.ok(env.calls.filter(c => c[1] === 'usteer_service_state').length >= 2, 'ownership refreshed after configure');
	assert.equal(buttonWith(root, 'Edit settings').disabled, false);
});

test('configure failure re-enables controls without unlocking ones that were already disabled', async () => {
	const env = makeEnv({
		state: managedState,
		apply: async () => ({ ok: false, reason: 'uSteer reload failed; EasyWRT restored the previous configuration.' })
	});
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	env.document.body.append(root);
	buttonWith(root, 'Edit settings').click();
	await until(() => root.querySelector('.ew-editor'), 'editor rendered');
	const higher = root.querySelectorAll('[role=switch]')[1];
	higher.click();
	const interval = [...root.querySelectorAll('label.ew-setting')].find(l => l.textContent.includes('Higher-band interval')).querySelector('input');
	assert.equal(interval.disabled, true);
	buttonWith(root, 'Review changes').click();
	await until(() => env.document.querySelector('[role=modal]'), 'review modal shown');
	const modal = env.document.querySelector('[role=modal]');
	modal.querySelector('input[type=checkbox]').click();
	await modal.querySelector('.primary').onclick();
	const reviewButton = buttonWith(root, 'Review changes');
	assert.equal(reviewButton.disabled, false, 'review button re-enabled after failure');
	assert.equal(higher.disabled, false, 'toggle re-enabled after failure');
	assert.equal(interval.disabled, true, 'disabled optional field stays disabled');
	assert.match(root.querySelector('[role=status]').textContent, /uSteer reload failed/);
});

test('rendered editor resets a cleared optional value to an explicit default the lifecycle accepts', async () => {
	const env = makeEnv({
		state: managedState,
		service: { roam_scan_snr: '-68', signal_diff_threshold: '8', roam_trigger_snr: '-72', roam_kick_delay: '5000', band_steering_interval: '120000' }
	});
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	buttonWith(root, 'Edit settings').click();
	await until(() => root.querySelector('.ew-editor'), 'editor rendered');
	const timeout = [...root.querySelectorAll('label.ew-setting')].find(l => l.textContent.includes('Roam timeout')).querySelector('input');
	assert.equal(timeout.value, '5');
	timeout.value = '';
	timeout.dispatchEvent(new env.window.Event('input'));
	buttonWith(root, 'Review changes').click();
	await until(() => env.document.querySelector('[role=modal]'), 'review modal shown');
	const modal = env.document.querySelector('[role=modal]');
	modal.querySelector('input[type=checkbox]').click();
	await modal.querySelector('.primary').onclick();
	await until(() => applyCalls(env.calls).length === 1, 'configure apply');
	const settings = applyCalls(env.calls)[0][4].settings;
	assert.equal(settings.roam_kick_delay, '10000');
	for (const value of Object.values(settings)) assert.match(value, /^-?[0-9]+$/);
});

test('blocked lifecycle review refuses external configure without calling apply', async () => {
	const env = makeEnv({
		state: defaultState,
		review: async () => ({ ok: false, can_apply: false, reason: 'Import and manage uSteer before configuring steering.', blockers: ['Import and manage uSteer before configuring steering.'] })
	});
	const host = env.document.createElement('div');
	const status = env.document.createElement('p');
	status.setAttribute('role', 'status');
	host.append(status);
	env.document.body.append(host);
	await env.profiles.review(host, { network: 'home' }, 'Review steering changes', []);
	assert.match(status.textContent, /Import and manage/);
	assert.equal(applyCalls(env.calls).length, 0);
});

test('threshold-only edits omit hidden 802.11k/v switches and keep the active scope', async () => {
	const env = makeEnv({
		state: managedState,
		service: { ssid_list: ['home'], roam_scan_snr: '-68', signal_diff_threshold: '8', roam_trigger_snr: '-72', roam_kick_delay: '10000' }
	});
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	buttonWith(root, 'Edit settings').click();
	await until(() => root.querySelector('.ew-editor'), 'editor rendered');
	assert.equal(root.querySelectorAll('.ew-editor [role=switch]').length, 2, 'only multi-AP roaming and higher-band switches are shown in edit mode');
	assert.doesNotMatch(root.querySelector('.ew-editor').textContent, /Neighbor reports \(802\.11k\)|Transition requests \(802\.11v\)/);
	const timeout = [...root.querySelectorAll('label.ew-setting')].find(l => l.textContent.includes('Roam timeout')).querySelector('input');
	timeout.value = '8';
	timeout.dispatchEvent(new env.window.Event('input'));
	buttonWith(root, 'Review changes').click();
	await until(() => env.document.querySelector('[role=modal]'), 'review modal shown');
	const modal = env.document.querySelector('[role=modal]');
	modal.querySelector('input[type=checkbox]').click();
	await modal.querySelector('.primary').onclick();
	await until(() => applyCalls(env.calls).length === 1, 'configure apply');
	const options = applyCalls(env.calls)[0][4];
	assert.equal(options.network, 'home');
	assert.equal('neighbors' in options, false);
	assert.equal('transitions' in options, false);
	assert.equal('steer' in options, false);
	assert.deepEqual(options.settings, { roam_kick_delay: '8000' });
});

test('multi-SSID steering scope disables editing instead of overwriting it', async () => {
	const env = makeEnv({ state: managedState, service: { ssid_list: ['home', 'office'] } });
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	const edit = buttonWith(root, 'Edit settings');
	assert.equal(edit.disabled, true);
	assert.match(root.textContent, /different networks/);
	edit.click();
	assert.equal(root.querySelector('.ew-editor'), null);
	assert.equal(applyCalls(env.calls).length, 0);
});

test('imported uSteer with a missing section can still set up on the main LAN', async () => {
	const env = makeEnv({ state: managedState, service: null });
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	const edit = [...root.querySelectorAll('button')].find(b => /Edit settings|Set up/.test(b.textContent));
	assert.ok(edit);
	assert.equal(edit.textContent, 'Set up');
	assert.equal(edit.disabled, false);
	assert.ok(root.querySelector('.ew-editor.setup'), 'setup editor opens for the missing section');
	assert.equal(applyCalls(env.calls).length, 0);
});

test('non-LAN uSteer configuration is refused instead of silently converted', async () => {
	const env = makeEnv({ state: managedState, service: { network: 'guest', enabled: '0' } });
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	const edit = [...root.querySelectorAll('button')].find(b => /Edit settings|Set up/.test(b.textContent));
	assert.ok(edit);
	assert.equal(edit.disabled, true);
	assert.equal(root.querySelector('.ew-editor'), null);
	assert.match(root.textContent, /configured for another network/);
	edit.click();
	assert.equal(applyCalls(env.calls).length, 0);
});

test('retained uSteer settings after removal offer a safe reinstall instead of import or connect', async () => {
	const env = makeEnv({
		state: { ok: true, ownership: { mode: 'external', origin: null }, detected: { present: true, config: true, service: false }, setup: true, ready: false }
	});
	const loaded = await env.view.load();
	const root = env.view.render(loaded);
	assert.equal(buttonWith(root, 'Import and manage'), undefined);
	assert.equal(buttonWith(root, 'Connect only'), undefined);
	const reinstall = buttonWith(root, 'Reinstall and manage');
	assert.ok(reinstall, 'retained settings can be reinstalled');
	assert.equal(applyCalls(env.calls).length, 0);
	reinstall.click();
	await until(() => env.document.querySelector('[role=modal]'), 'reinstall confirmation modal');
	assert.deepEqual(reviewCalls(env.calls).at(-1).slice(2), ['reinstall', 'reinstall', {}]);
	assert.equal(applyCalls(env.calls).length, 0);
	env.setCurrent({ ok: true, ownership: { mode: 'managed', origin: 'install' }, detected: { present: true, config: true, service: true }, setup: false });
	env.document.querySelector('[role=modal] .primary').click();
	await until(() => applyCalls(env.calls).length === 1, 'reinstall apply');
	assert.deepEqual(applyCalls(env.calls)[0].slice(2), ['reinstall', 'reinstall', {}, true]);
	await until(() => jobCalls(env.calls).length >= 1, 'reinstall job polling');
});
