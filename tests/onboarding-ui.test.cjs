const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const onboardingSource = fs.readFileSync(require.resolve('../overlay/www/luci-static/resources/view/cortex/onboarding.js'), 'utf8');
const managementSource = fs.readFileSync(require.resolve('../overlay/www/luci-static/resources/view/cortex/set/management.js'), 'utf8');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function defaultInventory(overrides = {}) {
	const base = {
		mode: 'core',
		capabilities: { package_manager: true, manager: 'apk', install: true, reason: null, writable: true,
			free_kb: 168000, tmp_kb: 56000, offline: false },
		packages: [
			[ 'multiap', 'Multi AP', 'Manage access points from one controller.' ],
			[ 'wifi', 'Wi-Fi', 'Local Wi-Fi settings and guest networks.' ],
			[ 'speedtest', 'Speed Test', 'Run internet speed tests and schedule them.' ],
			[ 'adguard', 'AdGuard Home', 'Filter DNS with AdGuard Home.' ],
			[ 'usteer', 'uSteer', 'Coordinate Wi-Fi roaming with uSteer.' ]
		].map(([ id, name, summary ]) => ({
			id, name, summary, installed: false, available: true, state: 'available', version: null,
			update_available: false, action: 'install', route: id === 'adguard' ? 'admin/settings/protection'
				: id === 'usteer' ? 'admin/settings/profiles' : id === 'multiap' ? 'admin/settings/accesspoints'
				: id === 'wifi' ? 'admin/settings/wifi' : 'admin/settings/internet#speedtest',
			reason: null, dependencies: id === 'multiap' || id === 'usteer' ? [ 'wifi' ] : []
		}))
	};
	return Object.assign(base, overrides, {
		capabilities: Object.assign(base.capabilities, overrides.capabilities || {})
	});
}

function makeHarness(opts = {}) {
	const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/onboarding', runScripts: 'outside-only' });
	const { document } = window;
	window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
	function E(tag, attrs, children = []) {
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (typeof val === 'function') el.addEventListener(key, val);
			else if (val != null && val !== false) {
				el.setAttribute(key, val === true ? '' : val);
				if (key === 'checked' || key === 'disabled' || key === 'selected') el[key] = val !== false && val != null;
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

	const calls = { inventory: 0, review: [], apply: [], mode_review: [], mode_apply: [], job_status: [], onboarding: 0, saves: [] };
	const menuFlushes = [];
	let onboarding = opts.onboarding || { state: 'pending', step: null, mode: null, addons: [] };
	let inventory = opts.inventory === undefined ? defaultInventory() : opts.inventory;
	const uciData = Object.assign({
		system: { system: [{ '.name': 'system', hostname: 'OpenWrt', zonename: 'Asia/Kolkata', timezone: 'IST-5:30' }], ntp: [{ '.name': 'ntp' }] },
		network: { interface: [{ '.name': 'wan', proto: 'dhcp' }, { '.name': 'lan', proto: 'static' }] },
		wireless: {
			'wifi-device': [ { '.name': 'radio0', band: '2g', country: 'IN', channel: '6' }, { '.name': 'radio1', band: '5g', country: 'IN', channel: '36' } ],
			'wifi-iface': [
				{ '.name': 'default_radio0', device: 'radio0', ssid: 'Home Wi-Fi', encryption: 'psk2' },
				{ '.name': 'default_radio1', device: 'radio1', ssid: 'Home Wi-Fi', encryption: 'psk2' }
			]
		},
		firewall: { zone: [ { '.name': 'wan', name: 'wan', network: [ 'wan' ] } ] }
	}, opts.uci || {});
	const uci = {
		sections: (config, type) => (uciData[config] && uciData[config][type]) || [],
		get: (config, section, option) => {
			const rows = uciData[config] && uciData[config][section];
			if (Array.isArray(rows)) return option ? rows[0]?.[option] : rows[0];
			return rows ? (option ? rows[option] : rows) : null;
		}
	};

	const saveResult = (args, record = true) => {
		if (record) calls.saves.push(JSON.parse(JSON.stringify(args)));
		if (opts.saveFails) return { ok: false, error: 'save' };
		if (args.state === 'complete' || args.state === 'skipped')
			onboarding = { state: args.state, step: null, mode: null, addons: [] };
		else
			onboarding = { state: args.state, step: args.step ?? null, mode: args.mode ?? null, addons: Array.isArray(args.addons) ? args.addons.slice() : [] };
		return { ok: true, onboarding };
	};

	const rpc = {
		declare: ({ method, params }) => {
			if (method === 'inventory') return async () => {
				calls.inventory++;
				const raw = opts.inventoryFn ? opts.inventoryFn(inventory) : inventory;
				return raw == null ? raw : JSON.parse(JSON.stringify(raw));
			};
			if (method === 'mode_review') return async (mode) => {
				calls.mode_review.push(mode);
				return opts.modeReviewFn ? opts.modeReviewFn(mode, inventory) : null;
			};
			if (method === 'mode_apply') return async (mode, confirm) => {
				calls.mode_apply.push({ mode, confirm });
				return opts.modeApplyFn ? opts.modeApplyFn(mode, confirm, inventory)
					: { ok: false, error: 'unavailable', reason: 'Mode changes are not available.' };
			};
			if (method === 'review') {
				assert.equal(JSON.stringify(params), JSON.stringify([ 'ids', 'operation' ]));
				return async (ids, operation) => {
					const args = { ids };
					if (operation !== undefined) args.operation = operation;
					calls.review.push(JSON.parse(JSON.stringify(args)));
					return opts.reviewFn ? opts.reviewFn(args, inventory) : {
						ok: true, ids: args.ids, operation: 'install', items: args.ids.map((id) => ({ id, name: id, action: 'install', reason: null })),
						blockers: [], warnings: [], can_apply: true, reason: null
					};
				};
			}
			if (method === 'apply') {
				assert.equal(JSON.stringify(params), JSON.stringify([ 'ids', 'operation', 'confirm' ]));
				return async (ids, operation, confirm) => {
					const args = { ids };
					if (operation !== undefined) args.operation = operation;
					if (confirm !== undefined) args.confirm = confirm;
					calls.apply.push(JSON.parse(JSON.stringify(args)));
					return opts.applyFn ? opts.applyFn(args) : { ok: false, error: 'install_unavailable', reason: 'Signed compatible release metadata is unavailable.' };
				};
			}
			if (method === 'job_status') {
				assert.equal(JSON.stringify(params), JSON.stringify([ 'id' ]));
				return async (id) => {
					calls.job_status.push(id);
					return opts.jobStatusFn ? opts.jobStatusFn(id) : { ok: false, error: 'missing', reason: 'No job status.' };
				};
			}
			if (method === 'onboarding') return async () => { calls.onboarding++; return onboarding; };
			if (method === 'onboarding_save') {
				assert.equal(JSON.stringify(params), JSON.stringify([ 'state', 'step', 'mode', 'addons' ]));
				return async (state, step, mode, addons) => {
					const args = { state };
					if (step !== undefined) args.step = step;
					if (mode !== undefined) args.mode = mode;
					if (addons !== undefined) args.addons = addons;
					if (opts.saveFn) {
						calls.saves.push(JSON.parse(JSON.stringify(args)));
						return opts.saveFn(args, () => saveResult(args, false));
					}
					return saveResult(args);
				};
			}
			return async () => null;
		}
	};

	const data = {
		icon: () => '',
		fmtBytes: (n) => `${Math.round((+n || 0) / 1024)} KB`,
		info: async () => opts.info || { memory: { total: 512 * 1024 * 1024 }, root: { total: 224 * 1024, avail: 168 * 1024 }, ports: 4 },
		board: async () => opts.board || { model: 'JioRouter AX6000', release: { description: 'OpenWrt 25.12.6' } },
		radios: async () => opts.radios || { radio0: {}, radio1: {} },
		ifaces: async () => opts.ifaces || [ { interface: 'wan', up: true } ]
	};
	const set = {
		useStyles: async () => null,
		loadOpt: async () => opts.configs || [ 'system', 'network', 'wireless', 'firewall' ],
		wans: () => [ { '.name': 'wan', proto: 'dhcp' } ],
		PROTO_LABEL: { dhcp: 'DHCP' }
	};
	const location = { href: 'https://router.test/admin/settings/onboarding' };
	const ui = {
		menu: {
			load: async () => opts.menuTree || ({ children: { admin: { children: { settings: { children: {
				onboarding: { satisfied: true, readonly: opts.readOnly === true },
				wifi: { satisfied: true, readonly: false },
				accesspoints: { satisfied: true, readonly: false },
				profiles: { satisfied: true, readonly: false },
				protection: { satisfied: true, readonly: false },
				internet: { satisfied: true, readonly: false }
			} } } } } }),
			flushCache: () => menuFlushes.push(1)
		}
	};
	const env = {
		E, _: (s) => s, view: { extend: (x) => x }, rpc, uci, data, set, location, ui,
		L: { url: (p) => '/' + p, toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [ v ] },
		window
	};
	const load = (name, source) => window.Function(...Object.keys(env), source)(...Object.values(env));
	const view = load('view/cortex/onboarding', onboardingSource);
	const run = async () => {
		if (opts.jobPollMs != null) view.jobPollMs = opts.jobPollMs;
		if (opts.jobTimeoutMs != null) view.jobTimeoutMs = opts.jobTimeoutMs;
		const loaded = await view.load();
		const root = view.render(loaded);
		document.body.append(root);
		await flush();
		return root;
	};
	const nodes = () => [...document.querySelectorAll('*')];
	const byText = (sel, text) => nodes().filter((n) => n.matches(sel) && n.textContent.trim() === text);
	const click = async (text, sel = 'button') => {
		const el = byText(sel, text)[0];
		assert.ok(el, `missing ${sel} "${text}" in: ${document.body.textContent.slice(0, 400)}`);
		el.click();
		await flush();
		await flush();
	};
	const link = (text) => byText('a', text)[0];
	return { window, document, view, root: () => document.body.firstElementChild, run, calls, nodes, byText, click, link, uci, E, env, load, location, menuFlushes, get onboarding() { return onboarding; }, setInventory: (v) => { inventory = v; } };
}

test('fresh pending flow saves only non-secret progress, reviews, reports unavailable install honestly, and finishes on explicit action', async () => {
	const h = makeHarness();
	await h.run();
	assert.match(h.document.body.textContent, /Set up EasyWRT on this router/);
	assert.match(h.document.body.textContent, /JioRouter AX6000/);
	assert.match(h.document.body.textContent, /2 Wi-Fi radios/);
	assert.equal(h.calls.saves.length, 0);
	assert.equal(h.calls.apply.length, 0);

	await h.click('Get started');
	assert.deepEqual(h.calls.saves[0], { state: 'in_progress', step: 2, mode: 'single', addons: [] });
	assert.match(h.document.body.textContent, /How will you use this router\?/);
	assert.equal(h.document.activeElement.tagName, 'H2');
	assert.match(h.document.activeElement.textContent, /How will you use this router/);
	assert.match(h.document.body.textContent, /Recommended for this router/);

	await h.click('Continue');
	assert.equal(h.calls.saves.at(-1).step, 3);
	assert.match(h.document.body.textContent, /Check basic settings/);
	assert.match(h.document.body.textContent, /OpenWrt/);
	assert.match(h.document.body.textContent, /Asia\/Kolkata/);
	assert.match(h.document.body.textContent, /Connected \(DHCP\)/);
	assert.ok(h.link('Change internet settings').getAttribute('href') === '/admin/settings/internet');
	assert.equal(h.nodes().some((n) => n.getAttribute && n.getAttribute('type') === 'password'), false);

	await h.click('Continue');
	assert.equal(h.calls.saves.at(-1).step, 4);
	const speed = h.nodes().find((n) => n.matches('input[type=checkbox]') && n.closest('label')?.textContent.includes('Speed Test'));
	assert.ok(speed);
	speed.checked = true;
	speed.dispatchEvent(new h.window.Event('change'));
	await h.click('Continue');
	assert.equal(h.calls.saves.at(-1).step, 5);
	assert.deepEqual(h.calls.saves.at(-1).addons, [ 'speedtest' ]);
	assert.deepEqual(h.calls.review.at(-1), { ids: [ 'wifi', 'speedtest' ] });
	assert.match(h.document.body.textContent, /Review before installing/);
	assert.match(h.document.body.textContent, /Nothing is installed or changed until you confirm/);

	await h.click('Install 2 items');
	assert.equal(h.calls.saves.at(-1).step, 6);
	assert.deepEqual(h.calls.apply, [ { ids: [ 'wifi' ], operation: 'install', confirm: true } ]);
	assert.match(h.document.body.textContent, /Installation did not start/);
	assert.match(h.document.body.textContent, /Signed compatible release metadata is unavailable/);
	assert.doesNotMatch(h.document.body.textContent, /Installed/);

	await h.click('Continue with installed features');
	assert.equal(h.calls.saves.at(-1).step, 9);
	assert.match(h.document.body.textContent, /Summary/);
	assert.match(h.document.body.textContent, /Not installed/);

	await h.click('Open dashboard');
	assert.deepEqual(h.calls.saves.at(-1), { state: 'complete' });
	assert.equal(h.onboarding.state, 'complete');
	assert.equal(h.location.href, '/admin/dashboard');

	for (const save of h.calls.saves) {
		assert.ok(Object.keys(save).every((k) => [ 'state', 'step', 'mode', 'addons' ].includes(k)));
		assert.doesNotMatch(JSON.stringify(save), /password|token|secret|pairing|private.?key/i);
	}
	assert.equal(h.window.location.href, 'https://router.test/admin/settings/onboarding');
	assert.equal(h.window.localStorage.length, 0);
	assert.equal(h.window.sessionStorage.length, 0);
});

test('absent marker on an existing install does not force or redirect, and manual view still works without reset', async () => {
	const h = makeHarness({ onboarding: { state: 'none', step: null, mode: null, addons: [] } });
	await h.run();
	assert.match(h.document.body.textContent, /Set up EasyWRT on this router/);
	assert.equal(h.calls.saves.length, 0);
	assert.equal(h.calls.onboarding, 1);
	assert.equal(h.window.location.href, 'https://router.test/admin/settings/onboarding');
	assert.equal(h.window.localStorage.length, 0);
	await h.click('Get started');
	assert.deepEqual(h.calls.saves[0], { state: 'in_progress', step: 2, mode: 'single', addons: [] });
	assert.equal(h.calls.saves.some((s) => s.state === 'skipped' || s.state === 'complete'), false);
});

test('skip saves skipped with no draft fields and offers the dashboard without redirecting', async () => {
	const h = makeHarness();
	await h.run();
	await h.click('Skip setup');
	assert.deepEqual(h.calls.saves, [ { state: 'skipped' } ]);
	assert.equal(h.onboarding.state, 'skipped');
	assert.match(h.document.body.textContent, /Setup skipped/);
	assert.equal(h.link('Open dashboard').getAttribute('href'), '/admin/dashboard');
	assert.equal(h.window.location.href, 'https://router.test/admin/settings/onboarding');
});

test('resume in_progress re-reads live settings and inventory and restores saved choices', async () => {
	const inv = defaultInventory();
	inv.packages.find((p) => p.id === 'wifi').installed = true;
	inv.packages.find((p) => p.id === 'multiap').installed = true;
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 4, mode: 'multiap', addons: [ 'adguard' ] },
		inventory: inv
	});
	await h.run();
	assert.equal(h.calls.inventory, 1);
	assert.match(h.document.body.textContent, /Add optional features/);
	const adguard = h.nodes().find((n) => n.matches('input[type=checkbox]') && n.closest('label')?.textContent.includes('AdGuard Home'));
	assert.ok(adguard);
	assert.equal(adguard.checked, true);
	await h.click('Continue');
	assert.deepEqual(h.calls.saves.at(-1), { state: 'in_progress', step: 5, mode: 'multiap', addons: [ 'adguard' ] });
	assert.deepEqual(h.calls.review.at(-1), { ids: [ 'adguard' ] });
});

test('resuming an interrupted install shows installed items and continues without repeating them', async () => {
	const inv = defaultInventory();
	inv.packages.find((p) => p.id === 'wifi').installed = true;
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 6, mode: 'single', addons: [ 'speedtest' ] },
		inventory: inv,
		reviewFn: (args) => ({ ok: true, ids: args.ids, items: args.ids.map((id) => ({ id, name: id, action: id === 'wifi' ? 'open' : 'unavailable', reason: id === 'speedtest' ? 'Signed compatible release metadata is unavailable.' : null })),
			blockers: [ 'Signed compatible release metadata is unavailable.' ], warnings: [], can_apply: false, reason: 'Signed compatible release metadata is unavailable.' })
	});
	await h.run();
	assert.match(h.document.body.textContent, /Install packages/);
	assert.match(h.document.body.textContent, /Installed/);
	assert.match(h.document.body.textContent, /Signed compatible release metadata is unavailable/);
	await h.click('Retry');
	assert.equal(h.calls.inventory, 2);
	assert.equal(h.calls.apply.length, 0);
	assert.match(h.document.body.textContent, /Review before installing/);
	await h.click('Continue');
	await h.click('Continue with installed features');
	assert.equal(h.calls.saves.at(-1).step, 7); // Wi-Fi controls are installed and radios exist.
	assert.match(h.document.body.textContent, /Configure Wi-Fi/);
});

test('offline add-ons stay disabled, allow continuing offline, and never promise automatic installs', async () => {
	const inv = defaultInventory({ capabilities: { install: false, offline: true, reason: 'Signed compatible release metadata is unavailable.' } });
	for (const p of inv.packages) { p.available = false; p.reason = 'Signed compatible release metadata is unavailable.'; }
	const h = makeHarness({ onboarding: { state: 'in_progress', step: 4, mode: 'single', addons: [] }, inventory: inv });
	await h.run();
	assert.match(h.document.body.textContent, /No connection to the package server/);
	assert.match(h.document.body.textContent, /Nothing will install on its own/);
	const boxes = h.nodes().filter((n) => n.matches('input[type=checkbox]'));
	assert.ok(boxes.length > 0);
	assert.ok(boxes.every((b) => b.disabled));
	await h.click('Continue offline');
	assert.deepEqual(h.calls.saves.at(-1), { state: 'in_progress', step: 5, mode: 'single', addons: [] });
});


test('low storage disables optional downloads without deleting user data', async () => {
	const inv = defaultInventory({ capabilities: { free_kb: 0, tmp_kb: 0 } });
	for (const p of inv.packages) p.available = true;
	const h = makeHarness({ onboarding: { state: 'in_progress', step: 4, mode: 'single', addons: [] }, inventory: inv });
	await h.run();
	assert.match(h.document.body.textContent, /There isn't enough free storage/);
	assert.match(h.document.body.textContent, /setup won't delete your files/);
	const boxes = h.nodes().filter((n) => n.matches('input[type=checkbox]'));
	assert.ok(boxes.length > 0 && boxes.every((b) => b.disabled));
	assert.equal(h.calls.apply.length, 0);
});

test('review blockers are shown honestly and unavailable install cannot claim success', async () => {
	const inv = defaultInventory({ capabilities: { install: false, reason: 'Signed compatible release metadata is unavailable.' } });
	for (const p of inv.packages) { p.available = false; p.reason = 'Signed compatible release metadata is unavailable.'; }
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		inventory: inv,
		reviewFn: (args) => ({ ok: false, ids: args.ids, items: args.ids.map((id) => ({ id, name: id, action: 'unavailable', reason: 'Signed compatible release metadata is unavailable.' })),
			blockers: [ 'Signed compatible release metadata is unavailable.' ], warnings: [], can_apply: false, reason: 'Signed compatible release metadata is unavailable.' })
	});
	await h.run();
	assert.match(h.document.body.textContent, /Review before installing/);
	assert.match(h.document.body.textContent, /Signed compatible release metadata is unavailable/);
	assert.equal(h.byText('button', 'Install 1 item').length, 0);
	await h.click('Continue');
	assert.match(h.document.body.textContent, /Install packages/);
	assert.match(h.document.body.textContent, /Signed compatible release metadata is unavailable/);
	await h.click('Retry');
	assert.equal(h.calls.apply.length, 0);
	assert.equal(h.calls.inventory, 2);
});

test('finish marks complete only on explicit action and links installed add-ons with setup routes', async () => {
	const inv = defaultInventory();
	inv.packages.find((p) => p.id === 'wifi').installed = true;
	inv.packages.find((p) => p.id === 'adguard').installed = true;
	inv.packages.find((p) => p.id === 'adguard').action = 'setup';
	inv.packages.find((p) => p.id === 'adguard').route = 'admin/settings/protection';
	inv.packages.find((p) => p.id === 'usteer').installed = true;
	inv.packages.find((p) => p.id === 'usteer').action = 'open';
	inv.packages.find((p) => p.id === 'usteer').route = 'admin/settings/profiles';
	const h = makeHarness({ onboarding: { state: 'in_progress', step: 9, mode: 'single', addons: [] }, inventory: inv });
	await h.run();
	assert.match(h.document.body.textContent, /Summary/);
	assert.match(h.document.body.textContent, /Needs setup/);
	assert.equal(h.link('Open AdGuard Home').getAttribute('href'), '/admin/settings/protection');
	assert.equal(h.link('Open uSteer').getAttribute('href'), '/admin/settings/profiles');
	assert.equal(h.calls.saves.length, 0);
	await h.click('Open dashboard');
	assert.deepEqual(h.calls.saves, [ { state: 'complete' } ]);
	assert.equal(h.onboarding.state, 'complete');
	assert.equal(h.location.href, '/admin/dashboard');
});

test('apply sends confirm only after explicit review confirmation and handles blocker-shaped failures', async () => {
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		applyFn: () => ({ ok: false, error: 'busy', ids: [ 'wifi' ], items: [], blockers: [ 'Another package operation is running.' ],
			warnings: [ 'Wait for the current operation to finish.' ], can_apply: false, reason: null, operation: 'install' })
	});
	await h.run();
	assert.equal(h.calls.apply.length, 0);
	await h.view.runApply();
	assert.equal(h.calls.apply.length, 0);
	assert.match(h.document.body.textContent, /Review the changes and confirm before installing/);
	await h.click('Install 1 item');
	assert.deepEqual(h.calls.apply.at(-1), { ids: [ 'wifi' ], operation: 'install', confirm: true });
	assert.match(h.document.body.textContent, /Another package operation is running/);
	assert.match(h.document.body.textContent, /Wait for the current operation to finish/);
	assert.equal(h.document.activeElement.getAttribute('role'), 'alert');
	assert.equal(h.calls.inventory, 2);
	await h.click('Retry');
	assert.equal(h.calls.apply.length, 1);
	assert.match(h.document.body.textContent, /Review before installing/);
});

test('successful apply refreshes inventory, reports confirmed installs, and retry re-reviews remaining changes', async () => {
	const inv = defaultInventory();
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [ 'speedtest' ] },
		inventory: inv,
		reviewFn: (args) => ({ ok: true, ids: args.ids, operation: 'install',
			items: args.ids.map((id) => ({ id, name: id, action: 'install', reason: null })),
			blockers: [], warnings: [], can_apply: true, reason: null }),
		applyFn: (args) => {
			for (const id of args.ids) {
				const p = inv.packages.find((x) => x.id === id);
				p.installed = true; p.action = 'open'; p.state = 'installed';
			}
			return { ok: true, ids: args.ids, operation: 'install', items: args.ids.map((id) => ({ id, action: 'install', status: 'installed' })),
				blockers: [], warnings: [], can_apply: false, reason: null };
		}
	});
	await h.run();
	await h.click('Install 2 items');
	assert.deepEqual(h.calls.apply, [
		{ ids: [ 'wifi' ], operation: 'install', confirm: true },
		{ ids: [ 'speedtest' ], operation: 'install', confirm: true }
	]);
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.match(h.document.body.textContent, /Installed/);
	await h.click('Continue with installed features');
	assert.equal(h.calls.saves.at(-1).step, 7);
	assert.match(h.document.body.textContent, /Configure Wi-Fi/);
});

test('optional Wi-Fi and Access Points links and steps stay hidden when routes are unavailable', async () => {
	const inv = defaultInventory();
	for (const id of [ 'wifi', 'multiap' ]) {
		const p = inv.packages.find((x) => x.id === id);
		p.installed = true; p.action = 'open'; p.route = null;
	}
	const h = makeHarness({ onboarding: { state: 'in_progress', step: 9, mode: 'multiap', addons: [] }, inventory: inv });
	await h.run();
	assert.match(h.document.body.textContent, /Summary/);
	assert.equal(h.link('Open Access Points'), undefined);
	assert.equal(h.nodes().some((n) => n.matches('.u-wiz-steps button') && /Configure Wi-Fi|Connect APs/.test(n.textContent)), false);
});

test('review errors are announced, focused, and do not claim there is nothing to install', async () => {
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		reviewFn: () => { throw new Error('RPC failed'); }
	});
	await h.run();
	assert.match(h.document.body.textContent, /Could not check what will be installed/);
	assert.doesNotMatch(h.document.body.textContent, /Nothing new needs to be installed/);
	assert.match(h.document.body.textContent, /The installation plan could not be checked/);
	assert.equal(h.document.activeElement.getAttribute('role'), 'alert');
	assert.equal(h.byText('button', 'Install 1 item').length, 0);
});

test('a failed review check can be retried from the review step', async () => {
	let fail = true;
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		reviewFn: (args) => {
			if (fail) throw new Error('RPC failed');
			return { ok: true, ids: args.ids, operation: 'install', items: args.ids.map((id) => ({ id, name: id, action: 'install', reason: null })),
				blockers: [], warnings: [], can_apply: true, reason: null };
		}
	});
	await h.run();
	assert.match(h.document.body.textContent, /Could not check what will be installed\. Try again/);
	fail = false;
	await h.click('Try again');
	assert.doesNotMatch(h.document.body.textContent, /Could not check what will be installed/);
	assert.equal(h.byText('button', 'Try again').length, 0);
	assert.equal(h.byText('button', 'Install 1 item').length, 1);
});

test('apply busy state disables navigation and reports nothing installed until the router answers', async () => {
	let resolveApply;
	const inv = defaultInventory();
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		inventory: inv,
		applyFn: () => new Promise((resolve) => { resolveApply = resolve; })
	});
	await h.run();
	await h.click('Install 1 item');
	assert.match(h.document.body.textContent, /Installing packages\. This can take a few minutes/);
	assert.equal(h.byText('button', 'Back')[0].disabled, true);
	assert.equal(h.nodes().some((n) => n.matches('button') && /Install 1 item/.test(n.textContent)), false);
	resolveApply({ ok: true, ids: [ 'wifi' ], operation: 'install', items: [ { id: 'wifi', action: 'install', status: 'installed' } ],
		blockers: [], warnings: [], can_apply: false, reason: null });
	inv.packages.find((p) => p.id === 'wifi').installed = true;
	await flush();
	await flush();
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.equal(h.byText('button', 'Back')[0].disabled, false);
});

test('review loading shows a checking state and disables continue until the plan arrives', async () => {
	let resolveReview;
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		reviewFn: () => new Promise((resolve) => { resolveReview = resolve; })
	});
	await h.run();
	assert.match(h.document.body.textContent, /Checking what will change/);
	assert.doesNotMatch(h.document.body.textContent, /Installation is unavailable right now/);
	assert.equal(h.byText('button', 'Continue')[0].disabled, true);
	resolveReview({ ok: false, ids: [ 'wifi' ], operation: 'install', items: [], blockers: [ 'Signed compatible release metadata is unavailable.' ],
		warnings: [], can_apply: false, reason: 'Signed compatible release metadata is unavailable.' });
	await flush();
	await flush();
	assert.doesNotMatch(h.document.body.textContent, /Checking what will change/);
	assert.equal(h.byText('button', 'Continue')[0].disabled, false);
});

test('read-only sessions see setup state without any mutation actions', async () => {
	const h = makeHarness({ readOnly: true });
	await h.run();
	assert.match(h.document.body.textContent, /Changing setup requires administrator write access/);
	assert.equal(h.byText('button', 'Get started').length, 0);
	assert.equal(h.byText('button', 'Skip setup').length, 0);
	assert.equal(h.calls.saves.length, 0);
	assert.equal(h.calls.apply.length, 0);
	await h.view.runApply();
	assert.equal(h.calls.apply.length, 0);
});

test('wired routers without a wireless config are treated as having no local radios', async () => {
	const h = makeHarness({
		configs: [ 'system', 'network', 'firewall' ],
		radios: {},
		uci: { wireless: {} }
	});
	await h.run();
	assert.match(h.document.body.textContent, /No Wi-Fi radios found/);
	await h.click('Get started');
	assert.match(h.document.body.textContent, /Router only/);
	assert.match(h.document.body.textContent, /Recommended for this router/);
	const single = h.nodes().find((n) => n.matches('input[type=radio][value=single]'));
	assert.equal(single.disabled, true);
});

test('switching to Router only clears a previously selected uSteer and never blocks when nothing is missing', async () => {
	const inv = defaultInventory({ capabilities: { install: false, reason: 'Signed compatible release metadata is unavailable.' } });
	inv.packages.find((p) => p.id === 'wifi').installed = true;
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 4, mode: 'router', addons: [ 'usteer' ] },
		inventory: inv
	});
	await h.run();
	const usteer = h.nodes().find((n) => n.matches('input[type=checkbox]') && n.closest('label')?.textContent.includes('uSteer'));
	assert.ok(usteer);
	assert.equal(usteer.checked, false);
	await h.click('Continue');
	assert.equal(h.calls.saves.at(-1).addons.includes('usteer'), false);
	assert.equal(h.calls.review.length, 0, 'nothing missing skips package review');
	assert.match(h.document.body.textContent, /Nothing new needs to be installed/);
	assert.doesNotMatch(h.document.body.textContent, /Signed compatible release metadata is unavailable/);
	await h.click('Continue');
	assert.match(h.document.body.textContent, /Summary/);
	assert.equal(h.calls.saves.at(-1).step, 9);
});

test('fresh Wi-Fi setup allows selecting uSteer while its Wi-Fi dependency is planned', async () => {
	const inv = defaultInventory();
	const usteer = inv.packages.find((p) => p.id === 'usteer');
	usteer.available = false;
	usteer.action = 'unavailable';
	usteer.reason = 'Missing dependency: easywrt-wifi.';
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 4, mode: 'single', addons: [] },
		inventory: inv
	});
	await h.run();
	const input = h.nodes().find((n) => n.matches('input[type=checkbox]') && n.closest('label')?.textContent.includes('uSteer'));
	assert.ok(input);
	assert.equal(input.disabled, false);
	input.checked = true;
	input.dispatchEvent(new h.window.Event('change', { bubbles: true }));
	assert.ok(h.view.addons.includes('usteer'));
});

test('Change password keeps its fragment after L.url', async () => {
	const h = makeHarness({ onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] } });
	await h.run();
	assert.equal(h.link('Change password').getAttribute('href'), '/admin/settings/management#password');
});

test('multi-id apply reviews all selected ids once, then installs one id at a time with minimal success responses', async () => {
	const inv = defaultInventory();
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [ 'speedtest' ] },
		inventory: inv,
		applyFn: (args) => {
			assert.equal(args.ids.length, 1, 'each apply call carries exactly one id');
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		}
	});
	await h.run();
	assert.deepEqual(h.calls.review, [ { ids: [ 'wifi', 'speedtest' ] } ]);
	await h.click('Install 2 items');
	assert.deepEqual(h.calls.apply, [
		{ ids: [ 'wifi' ], operation: 'install', confirm: true },
		{ ids: [ 'speedtest' ], operation: 'install', confirm: true }
	]);
	assert.equal(h.calls.review.length, 1, 'combined preflight runs once before mutation');
	assert.equal(h.calls.inventory, 3, 'inventory reconciled after each install');
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.match(h.document.body.textContent, /Installed/);
	await h.click('Continue with installed features');
	assert.equal(h.calls.saves.at(-1).step, 7);
});

test('partial apply stops at the failed id, reports installed and failed items honestly, and retry reviews only missing ids', async () => {
	const inv = defaultInventory();
	const seen = [];
	let failSpeed = true;
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [ 'speedtest', 'adguard' ] },
		inventory: inv,
		applyFn: (args) => {
			const id = args.ids[0];
			seen.push(id);
			if (id === 'speedtest' && failSpeed)
				return { ok: false, error: 'package_manager_failed', reason: 'The package manager could not install Speed Test.',
					blockers: [ 'The package manager could not install Speed Test.' ] };
			const p = inv.packages.find((x) => x.id === id);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		}
	});
	await h.run();
	await h.click('Install 3 items');
	assert.deepEqual(seen, [ 'wifi', 'speedtest' ], 'adguard is not attempted after the failure');
	assert.equal(h.calls.apply.length, 2);
	assert.equal(h.calls.inventory, 3, 'inventory reconciled after each attempt');
	assert.match(h.document.body.textContent, /Installation finished with a problem/);
	assert.match(h.document.body.textContent, /Installed Wi-Fi\. Speed Test could not be installed: The package manager could not install Speed Test\./);
	assert.ok(h.nodes().some((n) => n.matches('.u-chip') && n.textContent.trim() === 'Installed'));
	assert.ok(h.nodes().some((n) => n.matches('.u-chip') && n.textContent.trim() === 'Failed'));
	assert.equal(h.document.activeElement.getAttribute('role'), 'alert');

	await h.click('Retry');
	assert.deepEqual(h.calls.review.at(-1), { ids: [ 'speedtest', 'adguard' ] }, 'retry reviews only missing ids');
	assert.equal(h.calls.inventory, 4);
	failSpeed = false;
	await h.click('Install 2 items');
	assert.deepEqual(seen, [ 'wifi', 'speedtest', 'speedtest', 'adguard' ], 'installed Wi-Fi is never retried');
	assert.match(h.document.body.textContent, /Installation finished/);
});

test('inventory reconciliation skips an id that became installed between sequential applies', async () => {
	const inv = defaultInventory();
	const seen = [];
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [ 'speedtest' ] },
		inventory: inv,
		applyFn: (args) => {
			const id = args.ids[0];
			seen.push(id);
			inv.packages.find((x) => x.id === 'wifi').installed = true;
			inv.packages.find((x) => x.id === 'speedtest').installed = true;
			return { ok: true, operation: 'install', ids: args.ids };
		}
	});
	await h.run();
	await h.click('Install 2 items');
	assert.deepEqual(seen, [ 'wifi' ]);
	assert.equal(h.calls.apply.length, 1);
	assert.equal(h.calls.inventory, 2);
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.match(h.document.body.textContent, /Installed/);
});

test('blocked review never applies, even if apply is invoked directly', async () => {
	const inv = defaultInventory();
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		inventory: inv,
		reviewFn: (args) => ({ ok: false, ids: args.ids,
			items: args.ids.map((id) => ({ id, name: id, action: 'unavailable', reason: 'Blocked by policy.' })),
			blockers: [ 'Blocked by policy.' ], warnings: [], can_apply: false, reason: 'Blocked by policy.' })
	});
	await h.run();
	assert.equal(h.byText('button', 'Install 1 item').length, 0);
	await h.click('Continue');
	assert.equal(h.calls.apply.length, 0);
	assert.match(h.document.body.textContent, /Blocked by policy/);
	h.view.applyConfirmed = true;
	h.view.applyIds = [ 'wifi' ];
	await h.view.runApply();
	assert.equal(h.calls.apply.length, 0);
});

test('navigation, skip, sidebar, and direct step calls are blocked while apply is running', async () => {
	let resolveApply;
	const inv = defaultInventory();
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		inventory: inv,
		applyFn: () => new Promise((resolve) => { resolveApply = resolve; })
	});
	await h.run();
	await h.click('Install 1 item');
	assert.match(h.document.body.textContent, /Installing packages/);
	const stepBefore = h.view.step;
	const savesBefore = h.calls.saves.length;
	const stepButtons = h.nodes().filter((n) => n.matches('.u-wiz-steps button'));
	assert.ok(stepButtons.length > 0);
	assert.ok(stepButtons.every((b) => b.disabled));
	await h.view.showStep(2);
	await h.view.back();
	await h.view.advance();
	await h.view.skip();
	await h.view.start();
	await h.view.retryInstall();
	await h.view.finish();
	assert.equal(h.view.step, stepBefore);
	assert.equal(h.view.applying, true);
	assert.equal(h.calls.saves.length, savesBefore);
	assert.equal(h.view.skipped, false);
	assert.equal(h.view.completed, false);
	assert.equal(h.location.href, 'https://router.test/admin/settings/onboarding');
	assert.match(h.document.body.textContent, /Installing packages/);
	resolveApply({ ok: true, operation: 'install', ids: [ 'wifi' ] });
	inv.packages.find((p) => p.id === 'wifi').installed = true;
	await flush();
	await flush();
	assert.equal(h.view.applying, false);
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.equal(h.byText('button', 'Back')[0].disabled, false);
});

test('stale review responses are ignored after leaving review or changing selection', async () => {
	let resolveOld;
	const inv = defaultInventory();
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		inventory: inv,
		reviewFn: (args) => {
			if (args.ids.length === 1 && args.ids[0] === 'wifi')
				return new Promise((resolve) => { resolveOld = resolve; });
			return { ok: true, ids: args.ids, operation: 'install',
				items: args.ids.map((id) => ({ id, name: id, action: 'install', reason: null })),
				blockers: [], warnings: [], can_apply: true, reason: null };
		}
	});
	await h.run();
	assert.equal(h.view.step, 5);
	assert.equal(h.calls.review.length, 1);
	await h.click('Back');
	assert.equal(h.view.step, 4);
	const speed = h.nodes().find((n) => n.matches('input[type=checkbox]') && n.closest('label')?.textContent.includes('Speed Test'));
	speed.checked = true;
	speed.dispatchEvent(new h.window.Event('change'));
	resolveOld({ ok: true, ids: [ 'wifi' ], operation: 'install',
		items: [ { id: 'wifi', name: 'wifi', action: 'install', reason: null } ],
		blockers: [], warnings: [], can_apply: true, reason: null });
	await flush();
	await flush();
	assert.equal(h.view.step, 4);
	assert.equal(h.view.review, null);
	await h.click('Continue');
	assert.deepEqual(h.calls.review.at(-1), { ids: [ 'wifi', 'speedtest' ] });
	assert.equal(h.view.review.can_apply, true);
});


test('progress saves block other actions and cannot overwrite a final skip state', async () => {
	let release;
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 2, mode: 'single', addons: [] },
		saveFn: (args, commit) => {
			if (args.state === 'in_progress' && args.step === 3 && !release) {
				return new Promise((resolve) => { release = () => resolve(commit()); });
			}
			return commit();
		}
	});
	await h.run();
	await h.click('Continue');
	assert.equal(h.view.saving, true);
	assert.equal(h.calls.saves.length, 1);
	await h.view.skip();
	await h.view.finish();
	await h.view.advance();
	await h.view.start();
	await h.view.retryInstall();
	await h.view.showStep(2);
	await h.view.back();
	assert.equal(h.calls.saves.length, 1);
	assert.equal(h.view.step, 2);
	assert.equal(h.onboarding.state, 'in_progress');
	release();
	await flush();
	await flush();
	assert.equal(h.view.saving, false);
	assert.equal(h.view.step, 3);
	await h.click('Skip setup');
	assert.deepEqual(h.calls.saves.at(-1), { state: 'skipped' });
	assert.equal(h.onboarding.state, 'skipped');
	await flush();
	await flush();
	assert.equal(h.onboarding.state, 'skipped');
	assert.equal(h.view.saving, false);
});

test('failed progress save resets the guard, shows an error, and allows retrying', async () => {
	let failFirst = true;
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 2, mode: 'single', addons: [] },
		saveFn: (args, commit) => {
			if (failFirst) { failFirst = false; return { ok: false, error: 'save' }; }
			return commit();
		}
	});
	await h.run();
	await h.click('Continue');
	assert.equal(h.view.saving, false);
	assert.equal(h.view.step, 2);
	assert.match(h.document.body.textContent, /Could not save setup progress/);
	await h.click('Continue');
	assert.equal(h.calls.saves.at(-1).step, 3);
	assert.equal(h.view.step, 3);
});

test('successful apply keeps confirmed installs when the post-apply inventory refresh fails', async () => {
	const inv = defaultInventory();
	let inventoryCalls = 0;
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [ 'speedtest' ] },
		inventory: inv,
		inventoryFn: (current) => {
			inventoryCalls++;
			if (inventoryCalls > 1) throw new Error('inventory failed');
			return JSON.parse(JSON.stringify(current));
		},
		applyFn: (args) => {
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		}
	});
	await h.run();
	await h.click('Install 2 items');
	assert.equal(h.calls.inventory, 3, 'inventory refresh was attempted after each apply');
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.ok(h.nodes().some((n) => n.matches('.u-chip') && n.textContent.trim() === 'Installed'));
	assert.equal(h.byText('button', 'Continue with installed features').length, 1);
	await h.click('Continue with installed features');
	assert.equal(h.calls.saves.at(-1).step, 7);
	assert.match(h.document.body.textContent, /Configure Wi-Fi/);
	await h.click('Keep current Wi-Fi');
	assert.equal(h.calls.saves.at(-1).step, 9);
	assert.match(h.document.body.textContent, /Summary/);
	assert.doesNotMatch(h.document.body.textContent, /Selected but not installed/);
});

test('retry after a partial failure with a failed inventory refresh only reviews missing ids', async () => {
	const inv = defaultInventory();
	let inventoryCalls = 0;
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [ 'speedtest' ] },
		inventory: inv,
		inventoryFn: (current) => {
			inventoryCalls++;
			if (inventoryCalls > 1) throw new Error('inventory failed');
			return JSON.parse(JSON.stringify(current));
		},
		applyFn: (args) => {
			if (args.ids[0] === 'wifi') {
				inv.packages.find((x) => x.id === 'wifi').installed = true;
				return { ok: true, operation: 'install', ids: args.ids };
			}
			return { ok: false, error: 'install_failed', reason: 'Package metadata is missing.' };
		}
	});
	await h.run();
	await h.click('Install 2 items');
	assert.match(h.document.body.textContent, /Installation finished with a problem/);
	assert.equal(h.calls.apply.length, 2);
	await h.click('Retry');
	assert.deepEqual(h.calls.review.at(-1), { ids: [ 'speedtest' ] });
	assert.equal(h.calls.apply.length, 2);
});

function installedInventory(ids, mode) {
	const inv = defaultInventory({ mode });
	for (const id of ids) {
		const p = inv.packages.find((x) => x.id === id);
		p.installed = true; p.action = 'open'; p.state = 'installed';
	}
	return inv;
}

function stepLabels(h) {
	return h.nodes().filter((n) => n.matches('.u-wiz-steps button')).map((n) => n.querySelector('span:last-child').textContent.trim());
}

test('fresh core inventory with radios defaults to Single AP and seven visible steps', async () => {
	const h = makeHarness();
	await h.run();
	assert.deepEqual(stepLabels(h), [ 'Welcome', 'Network setup', 'Basic settings', 'Add-ons', 'Review', 'Install', 'Finish' ]);
	await h.click('Get started');
	const checked = h.nodes().find((n) => n.matches('input[type=radio]:checked'));
	assert.equal(checked.value, 'single');
	assert.equal(h.calls.saves[0].mode, 'single');
});

test('installed Multi AP active mode is selected by default and shows all nine steps', async () => {
	const inv = installedInventory([ 'wifi', 'multiap' ], 'multiap');
	const h = makeHarness({ onboarding: { state: 'none', step: null, mode: null, addons: [] }, inventory: inv });
	await h.run();
	assert.equal(stepLabels(h).length, 9);
	assert.ok(stepLabels(h).includes('Configure Wi-Fi'));
	assert.ok(stepLabels(h).includes('Connect APs'));
	await h.click('Get started');
	const checked = h.nodes().find((n) => n.matches('input[type=radio]:checked'));
	assert.equal(checked.value, 'multiap');
	assert.equal(h.calls.saves[0].mode, 'multiap');
});

test('installed Wi-Fi only active mode defaults to Single AP', async () => {
	const inv = installedInventory([ 'wifi' ], 'wifi');
	const h = makeHarness({ onboarding: { state: 'none', step: null, mode: null, addons: [] }, inventory: inv });
	await h.run();
	assert.deepEqual(stepLabels(h), [ 'Welcome', 'Network setup', 'Basic settings', 'Add-ons', 'Review', 'Install', 'Configure Wi-Fi', 'Finish' ]);
	await h.click('Get started');
	const checked = h.nodes().find((n) => n.matches('input[type=radio]:checked'));
	assert.equal(checked.value, 'single');
});

test('valid persisted draft wins over installed active mode and controls visible steps', async () => {
	const inv = installedInventory([ 'wifi', 'multiap' ], 'multiap');
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 2, mode: 'single', addons: [] },
		inventory: inv
	});
	await h.run();
	const checked = h.nodes().find((n) => n.matches('input[type=radio]:checked'));
	assert.equal(checked.value, 'single');
	assert.equal(stepLabels(h).length, 8);
	assert.equal(stepLabels(h).includes('Connect APs'), false);
	await h.click('Continue');
	assert.equal(h.calls.saves.at(-1).mode, 'single');
});

test('resuming without a saved mode falls back to installed Multi AP mode', async () => {
	const inv = installedInventory([ 'wifi', 'multiap' ], 'multiap');
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 4, mode: null, addons: [] },
		inventory: inv
	});
	await h.run();
	assert.match(h.document.body.textContent, /Add optional features/);
	assert.equal(stepLabels(h).length, 9);
	await h.click('Continue');
	assert.equal(h.calls.saves.at(-1).mode, 'multiap');
});

test('wired Multi AP controller keeps Multi AP mode and Connect APs without Configure Wi-Fi', async () => {
	const inv = installedInventory([ 'wifi', 'multiap' ], 'multiap');
	const h = makeHarness({
		onboarding: { state: 'none', step: null, mode: null, addons: [] },
		configs: [ 'system', 'network', 'firewall' ],
		radios: {},
		uci: { wireless: {} },
		inventory: inv
	});
	await h.run();
	await h.click('Get started');
	const checked = h.nodes().find((n) => n.matches('input[type=radio]:checked'));
	assert.equal(checked.value, 'multiap');
	assert.match(h.document.body.textContent, /Controller only/);
	const labels = stepLabels(h);
	assert.ok(labels.includes('Connect APs'));
	assert.equal(labels.includes('Configure Wi-Fi'), false);
});

test('invalid persisted Single AP draft on a wired router falls back to Router only', async () => {
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 2, mode: 'single', addons: [] },
		configs: [ 'system', 'network', 'firewall' ],
		radios: {},
		uci: { wireless: {} }
	});
	await h.run();
	const checked = h.nodes().find((n) => n.matches('input[type=radio]:checked'));
	assert.equal(checked.value, 'router');
});

test('explicit mode choice overrides the default and persists with updated visible steps', async () => {
	const h = makeHarness();
	await h.run();
	await h.click('Get started');
	const router = h.nodes().find((n) => n.matches('input[type=radio][value=router]'));
	router.checked = true;
	router.dispatchEvent(new h.window.Event('change'));
	await h.click('Continue');
	assert.equal(h.calls.saves.at(-1).mode, 'router');
	assert.equal(h.calls.saves.at(-1).step, 3);
	const labels = stepLabels(h);
	assert.equal(labels.length, 7);
	assert.equal(labels.includes('Configure Wi-Fi'), false);
	assert.equal(labels.includes('Connect APs'), false);
});

test('management exposes the manual Guided setup link', () => {
	const h = makeHarness();
	const env = Object.assign({}, h.env, {
		view: { extend: (x) => x },
		uci: { sections: () => [], get: () => null },
		ui: { showModal: () => {}, hideModal: () => {} },
		data: { icon: () => '', store: () => null },
		set: { box: (title, icon, body) => h.E('section', {}, [ title, ...body ]) },
		L: { env: { cgi_base: '/cgi-bin' }, url: (s) => '/' + s, toArray: (v) => v ?? [] }
	});
	const mgmt = h.window.Function(...Object.keys(env), managementSource)(...Object.values(env));
	const box = mgmt.controls();
	h.document.body.append(box);
	const link = [...h.document.querySelectorAll('a')].find((a) => a.textContent.trim() === 'Guided setup');
	assert.ok(link, 'missing Guided setup link');
	assert.equal(link.getAttribute('href'), '/admin/settings/onboarding');
});

test('broken packages show Needs repair, are not counted as installed and never enable broken links or steps', async () => {
	const inv = defaultInventory();
	for (const id of [ 'wifi', 'adguard' ]) {
		const p = inv.packages.find((x) => x.id === id);
		p.installed = true; p.available = false; p.state = 'broken'; p.action = 'unavailable';
		p.route = null; p.reason = 'Integration files are incomplete. Repair or reinstall the add-on.';
	}
	const h = makeHarness({ onboarding: { state: 'in_progress', step: 4, mode: 'single', addons: [] }, inventory: inv });
	await h.run();
	const adguard = h.nodes().find((n) => n.matches('input[type=checkbox]') && n.closest('label')?.textContent.includes('AdGuard Home'));
	assert.ok(adguard);
	assert.equal(adguard.checked, false);
	assert.equal(adguard.disabled, true);
	assert.match(adguard.closest('label').textContent, /Needs repair/);
	await h.view.showStep(9);
	await flush();
	assert.equal(stepLabels(h).includes('Configure Wi-Fi'), false);
	const summary = h.document.body.textContent;
	assert.match(summary, /Wi-Fi.*Needs repair/);
	assert.match(summary, /AdGuard Home.*Needs repair/);
	assert.equal(h.link('Open AdGuard Home'), undefined);
	assert.equal(h.view.isInstalled('wifi'), false);
	assert.equal(h.view.isInstalled('adguard'), false);
});

test('partial install wording stays honest on install and finish steps and names skipped add-ons', async () => {
	const inv = defaultInventory();
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [ 'speedtest', 'adguard' ] },
		inventory: inv,
		applyFn: (args) => {
			const id = args.ids[0];
			if (id === 'speedtest')
				return { ok: false, error: 'package_manager_failed', reason: 'The package manager could not install Speed Test.',
					blockers: [ 'The package manager could not install Speed Test.' ] };
			const p = inv.packages.find((x) => x.id === id);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		}
	});
	await h.run();
	await h.click('Install 3 items');
	assert.match(h.document.body.textContent, /Installation finished with a problem/);
	assert.match(h.document.body.textContent, /Not attempted: AdGuard Home\./);
	await h.click('Continue with installed features');
	await h.click('Keep current Wi-Fi');
	assert.match(h.document.body.textContent, /Installation finished with a problem/);
	assert.doesNotMatch(h.document.body.textContent, /Installation did not run/);
});

test('a delayed review load cannot supersede newer navigation to another step', async () => {
	let resolveReview;
	const pending = new Promise((resolve) => { resolveReview = resolve; });
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 4, mode: 'single', addons: [] },
		reviewFn: () => pending
	});
	await h.run();
	const delayed = h.view.showStep(5);
	await flush();
	await h.view.showStep(3);
	assert.equal(h.view.step, 3);
	resolveReview({ ok: true, ids: [ 'wifi' ], operation: 'install',
		items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: null } ],
		blockers: [], warnings: [], can_apply: true, reason: null });
	await delayed;
	await flush();
	assert.equal(h.view.step, 3);
	assert.match(h.document.body.textContent, /Check basic settings/);
	assert.doesNotMatch(h.document.body.textContent, /Review before installing/);
});

test('review step shows loading immediately and pending review cannot overwrite add-on changes', async () => {
	let resolveReview;
	const pending = new Promise((resolve) => { resolveReview = resolve; });
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 4, mode: 'router', addons: [ 'speedtest' ] },
		reviewFn: () => pending
	});
	await h.run();
	const transition = h.view.showStep(5);
	await flush();
	assert.equal(h.view.step, 5);
	assert.equal(h.view.reviewLoading, true);
	assert.match(h.document.body.textContent, /Checking what will change/);
	assert.match(h.document.body.textContent, /Review before installing/);
	await h.view.showStep(4);
	const adguard = h.nodes().find((n) => n.matches('input[type=checkbox]') && n.closest('label')?.textContent.includes('AdGuard Home'));
	assert.ok(adguard);
	adguard.checked = true;
	adguard.dispatchEvent(new h.window.Event('change'));
	assert.deepEqual(h.view.addons, [ 'speedtest', 'adguard' ]);
	resolveReview({ ok: true, ids: [ 'speedtest' ], operation: 'install',
		items: [ { id: 'speedtest', name: 'Speed Test', action: 'install', reason: null } ],
		blockers: [], warnings: [], can_apply: true, reason: null });
	await transition;
	await flush();
	assert.equal(h.view.step, 4);
	assert.deepEqual(h.view.addons, [ 'speedtest', 'adguard' ]);
	assert.equal(h.view.review, null);
	assert.match(h.document.body.textContent, /Add optional features/);
});

test('delayed review render from the initial load does not draw over a later step', async () => {
	let resolveReview;
	const pending = new Promise((resolve) => { resolveReview = resolve; });
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		reviewFn: () => pending
	});
	const loaded = await h.view.load();
	const root = h.view.render(loaded);
	h.document.body.append(root);
	await flush();
	await h.view.showStep(3);
	resolveReview({ ok: true, ids: [ 'wifi' ], operation: 'install',
		items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: null } ],
		blockers: [], warnings: [], can_apply: true, reason: null });
	await flush();
	await flush();
	assert.equal(h.view.step, 3);
	assert.match(h.document.body.textContent, /Check basic settings/);
});

test('successful install invalidates the menu route cache and verifies refreshed permissions', async () => {
	const inv = defaultInventory();
	const menuTree = { children: { admin: { children: { settings: { children: {
		onboarding: { satisfied: true, readonly: false },
		wifi: { satisfied: true, readonly: false }
	} } } } } };
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		inventory: inv,
		menuTree,
		applyFn: (args) => {
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			menuTree.children.admin.children.settings.children.wifi.satisfied = false;
			return { ok: true, operation: 'install', ids: args.ids };
		}
	});
	await h.run();
	await h.click('Install 1 item');
	assert.equal(h.menuFlushes.length, 1);
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.equal(h.view.routeUsable('admin/settings/wifi'), false);
	await h.click('Continue with installed features');
	assert.equal(stepLabels(h).includes('Configure Wi-Fi'), false);
});

test('successful mode change refreshes permissions even when no add-on was installed', async () => {
	const inv = defaultInventory();
	const menuTree = { children: { admin: { children: { settings: { children: {
		onboarding: { satisfied: true, readonly: false },
		wifi: { satisfied: true, readonly: false }
	} } } } } };
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		inventory: inv,
		menuTree,
		modeReviewFn: (mode) => ({ ok: true, current: 'router', target: mode,
			items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: 'Adds local Wi-Fi settings.' } ],
			install_ids: [ 'wifi' ], remove_ids: [], blockers: [], warnings: [], can_apply: true,
			reason: null, operation: 'mode' }),
		modeApplyFn: (mode, confirm) => {
			assert.equal(mode, 'single');
			assert.equal(confirm, true);
			inv.mode = 'wifi';
			const p = inv.packages.find((x) => x.id === 'wifi');
			p.installed = true; p.action = 'open'; p.state = 'installed';
			menuTree.children.admin.children.settings.children.wifi.satisfied = false;
			return { ok: true, mode: 'single', applied: [ 'wifi' ] };
		}
	});
	await h.run();
	await h.click('Install 1 item');
	assert.equal(h.menuFlushes.length, 1);
	assert.equal(h.view.routeUsable('admin/settings/wifi'), false);
	assert.match(h.document.body.textContent, /Installation finished/);
});

test('permission downgrade after installation switches to the safe read-only view', async () => {
	const inv = defaultInventory();
	const menuTree = { children: { admin: { children: { settings: { children: {
		onboarding: { satisfied: true, readonly: false },
		wifi: { satisfied: true, readonly: false }
	} } } } } };
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		inventory: inv,
		menuTree,
		applyFn: (args) => {
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			menuTree.children.admin.children.settings.children.onboarding.readonly = true;
			return { ok: true, operation: 'install', ids: args.ids };
		}
	});
	await h.run();
	await h.click('Install 1 item');
	assert.equal(h.menuFlushes.length, 1);
	assert.match(h.document.body.textContent, /Changing setup requires administrator write access/);
	assert.ok(h.link('Open dashboard'));
	assert.equal(h.byText('button', 'Continue with installed features').length, 0);
});

test('detached onboarding apply polls job progress and treats missing status honestly', async () => {
	let polls = 0;
	const inv = defaultInventory();
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		inventory: inv,
		jobPollMs: 1,
		applyFn: () => ({ ok: true, accepted: true, job: { id: 'j1', done: false, steps: [] } }),
		jobStatusFn: (id) => {
			polls++;
			if (polls === 1) return { ok: true, job: { id, done: false, progress: 'Installing Wi-Fi', steps: [] } };
			inv.packages.find((x) => x.id === 'wifi').installed = true;
			return { ok: true, job: { id, done: true, ok: true, results: [ { id: 'wifi', action: 'install', ok: true } ] } };
		}
	});
	await h.run();
	await h.click('Install 1 item');
	await new Promise((r) => setTimeout(r, 20));
	await flush();
	assert.ok(h.calls.job_status.length >= 2);
	assert.equal(h.calls.inventory, 2);
	assert.match(h.document.body.textContent, /Installation finished/);

	const failed = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		applyFn: () => ({ ok: true, accepted: true, job: { id: 'j2', done: false, steps: [] } })
	});
	await failed.run();
	await failed.click('Install 1 item');
	assert.match(failed.document.body.textContent, /No job status/);
	assert.doesNotMatch(failed.document.body.textContent, /Installed/);
	assert.ok(failed.nodes().some((n) => n.matches('.u-chip') && n.textContent.trim() === 'Failed'));
});


test('restores saved selections from supported optional inventory ids', async () => {
	const inv = defaultInventory();
	inv.packages.push({ id: 'cloud', name: 'Cloud Backup', summary: 'Save settings off-router.', installed: false,
		available: true, state: 'available', version: '1.0', update_available: false, action: 'install',
		route: null, reason: null, dependencies: [] });
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 4, mode: 'single', addons: [ 'cloud' ] },
		inventory: inv
	});
	await h.run();
	const input = h.nodes().find((n) => n.matches('input[type=checkbox]') && n.closest('label')?.textContent.includes('Cloud Backup'));
	assert.ok(input);
	assert.equal(input.checked, true);
	assert.deepEqual(h.view.addons, [ 'cloud' ]);
});

test('reviews and applies mode removals when the installed mode differs', async () => {
	const inv = installedInventory([ 'wifi', 'multiap' ], 'multiap');
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [] },
		inventory: inv,
		modeReviewFn: (mode) => {
			assert.equal(mode, 'single');
			return { ok: true, current: 'multiap', target: 'single',
				items: [ { id: 'multiap', name: 'Multi AP', action: 'remove', reason: 'Removes access point management.' },
					{ id: 'wifi', name: 'Wi-Fi', action: 'keep', reason: 'Already installed.' } ],
				install_ids: [], remove_ids: [ 'multiap' ], blockers: [], warnings: [], can_apply: true,
				reason: null, operation: 'mode' };
		},
		modeApplyFn: (mode, confirm) => {
			assert.equal(mode, 'single');
			assert.equal(confirm, true);
			inv.mode = 'wifi';
			inv.packages.find((p) => p.id === 'multiap').installed = false;
			return { ok: true, mode: 'single', applied: [ 'multiap' ] };
		}
	});
	await h.run();
	assert.deepEqual(h.calls.mode_review, [ 'single' ]);
	assert.match(h.document.body.textContent, /Will be removed/);
	assert.match(h.document.body.textContent, /Multi AP/);
	await h.click('Remove 1 item');
	assert.deepEqual(h.calls.mode_apply, [ { mode: 'single', confirm: true } ]);
	assert.equal(h.calls.apply.length, 0);
	assert.equal(h.calls.inventory, 2);
	assert.match(h.document.body.textContent, /Installation finished/);
});

test('does not skip a mode downgrade when no packages are missing', async () => {
	const inv = installedInventory([ 'wifi' ], 'wifi');
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'router', addons: [] },
		inventory: inv,
		modeReviewFn: (mode) => ({ ok: true, current: 'single', target: mode,
			items: [ { id: 'wifi', name: 'Wi-Fi', action: 'remove', reason: 'Removes local Wi-Fi settings.' } ],
			install_ids: [], remove_ids: [ 'wifi' ], blockers: [], warnings: [], can_apply: true,
			reason: null, operation: 'mode' }),
		modeApplyFn: (mode, confirm) => {
			assert.equal(mode, 'router');
			assert.equal(confirm, true);
			inv.mode = 'core';
			inv.packages.find((p) => p.id === 'wifi').installed = false;
			return { ok: true, mode: 'router', applied: [ 'wifi' ] };
		}
	});
	await h.run();
	assert.deepEqual(h.calls.mode_review, [ 'router' ]);
	assert.match(h.document.body.textContent, /Review before installing/);
	await h.click('Remove 1 item');
	assert.deepEqual(h.calls.mode_apply, [ { mode: 'router', confirm: true } ]);
	assert.equal(h.calls.apply.length, 0);
	assert.equal(h.calls.inventory, 2);
	assert.match(h.document.body.textContent, /Installation finished/);
});

test('reviews and applies mode installs through the mode RPC and combines optional add-ons', async () => {
	const inv = defaultInventory();
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 5, mode: 'single', addons: [ 'speedtest' ] },
		inventory: inv,
		modeReviewFn: (mode) => ({ ok: true, current: 'router', target: mode,
			items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: 'Adds local Wi-Fi settings.' } ],
			install_ids: [ 'wifi' ], remove_ids: [], blockers: [], warnings: [], can_apply: true,
			reason: null, operation: 'mode' }),
		modeApplyFn: (mode, confirm) => {
			assert.equal(mode, 'single');
			assert.equal(confirm, true);
			inv.mode = 'wifi';
			const p = inv.packages.find((x) => x.id === 'wifi');
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, mode: 'single', applied: [ 'wifi' ] };
		},
		applyFn: (args) => {
			assert.deepEqual(args, { ids: [ 'speedtest' ], operation: 'install', confirm: true });
			const p = inv.packages.find((x) => x.id === 'speedtest');
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, ids: args.ids, operation: 'install' };
		}
	});
	await h.run();
	assert.deepEqual(h.calls.mode_review, [ 'single' ]);
	assert.deepEqual(h.calls.review, [ { ids: [ 'speedtest' ] } ]);
	assert.match(h.document.body.textContent, /Install 2 items/);
	await h.click('Install 2 items');
	assert.deepEqual(h.calls.mode_apply, [ { mode: 'single', confirm: true } ]);
	assert.deepEqual(h.calls.apply, [ { ids: [ 'speedtest' ], operation: 'install', confirm: true } ]);
	assert.equal(h.calls.inventory, 3);
	assert.match(h.document.body.textContent, /Installation finished/);
});
