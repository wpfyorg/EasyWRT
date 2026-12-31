// NODE_PATH=.work/tests/node_modules node --test tests/browser-qa.test.cjs
// Fixture/jsdom browser QA for onboarding and add-on flows. No network, no router.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const overlay = path.join(__dirname, '../overlay');
const resources = path.join(overlay, 'www/luci-static/resources');
const onboardingSource = fs.readFileSync(path.join(resources, 'view/cortex/onboarding.js'), 'utf8');
const setSource = fs.readFileSync(path.join(resources, 'cortex/set.js'), 'utf8');
const addonsSource = fs.readFileSync(path.join(resources, 'view/cortex/set/addons.js'), 'utf8');
const setCss = fs.readFileSync(path.join(resources, 'cortex/set.css'), 'utf8');

const tick = () => new Promise(setImmediate);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

if (!String.prototype.format)
	String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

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
			update_available: false, action: 'install',
			route: id === 'adguard' ? 'admin/settings/protection'
				: id === 'usteer' ? 'admin/settings/profiles'
					: id === 'multiap' ? 'admin/settings/accesspoints'
						: id === 'wifi' ? 'admin/settings/wifi' : 'admin/settings/internet#speedtest',
			reason: null, dependencies: id === 'multiap' || id === 'usteer' ? [ 'wifi' ] : []
		}))
	};
	return Object.assign(base, overrides, {
		capabilities: Object.assign(base.capabilities, overrides.capabilities || {})
	});
}

function installedInventory(ids, mode) {
	const inv = defaultInventory({ mode });
	for (const id of ids) {
		const p = inv.packages.find((x) => x.id === id);
		p.installed = true; p.action = 'open'; p.state = 'installed';
	}
	return inv;
}

function makeOnboarding(opts = {}) {
	const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/onboarding', runScripts: 'outside-only' });
	const { document } = window;
	window.String.prototype.format = String.prototype.format;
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

	const calls = { inventory: 0, review: [], apply: [], mode_review: [], mode_apply: [], feature_review: [], feature_apply: [], job_status: [], onboarding: 0, saves: [] };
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
		},
		set: () => {},
		unset: () => {},
		save: async () => {}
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
				return opts.inventoryFn ? opts.inventoryFn(inventory) : inventory;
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
			if (method === 'dependencies') return async () => opts.dependencies || null;
			if (method === 'mode_review') {
				assert.equal(JSON.stringify(params), JSON.stringify([ 'mode' ]));
				return async (mode) => { calls.mode_review.push(mode); return opts.modeReviewFn ? opts.modeReviewFn(mode, inventory) : null; };
			}
			if (method === 'mode_apply') {
				assert.equal(JSON.stringify(params), JSON.stringify([ 'mode', 'confirm' ]));
				return async (mode, confirm) => {
					calls.mode_apply.push({ mode, confirm });
					return opts.modeApplyFn ? opts.modeApplyFn(mode, confirm, inventory)
						: { ok: false, error: 'unavailable', reason: 'Mode changes are not available.' };
				};
			}
			if (method === 'feature_review') {
				assert.equal(JSON.stringify(params), JSON.stringify([ 'feature' ]));
				return async (feature) => {
					calls.feature_review.push(feature);
					if (opts.featureReviewFn) return opts.featureReviewFn(feature);
					return { ok: true, feature, can_apply: false, missing: [], blockers: [], warnings: [], reason: 'All required packages are already installed.' };
				};
			}
			if (method === 'feature_apply') {
				assert.equal(JSON.stringify(params), JSON.stringify([ 'feature', 'confirm' ]));
				return async (feature, confirm) => {
					calls.feature_apply.push({ feature, confirm });
					return opts.featureApplyFn ? opts.featureApplyFn(feature, confirm)
						: { ok: false, error: 'unavailable', reason: 'Feature installs are not available.' };
				};
			}
			if (method === 'job_status') {
				assert.equal(JSON.stringify(params), JSON.stringify([ 'id' ]));
				return async (id) => { calls.job_status.push(id); return opts.jobStatusFn ? opts.jobStatusFn(id) : { ok: false, error: 'missing', reason: 'No job status.' }; };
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
		ifaces: async () => opts.ifaces || [ { interface: 'wan', up: true } ],
		load: async () => opts.snapshot || { uplink: { iface: { interface: 'wan', up: true }, kind: 'wan', proto: 'dhcp', gateway: '192.168.1.1' },
			wans: [ { '.name': 'wan', proto: 'dhcp', up: true } ] }
	};
	class Form {
		constructor(onchange) { this.onchange = onchange; this.rows = []; this.node = E('div', { class: 'u-form' }); }
		head(title) { this.node.append(E('div', { class: 'u-fhead' }, [ title ])); }
		add(f) {
			f.err = E('div', { class: 'u-ferr' });
			f.row = E('div', { class: 'u-frow' }, [
				E('div', { class: 'u-flabel' }, [ f.label ]),
				E('div', { class: 'u-fctl' }, [ f.ctl, f.help ? E('div', { class: 'u-fhelp' }, [ f.help ]) : '', f.err ])
			]);
			this.rows.push(f); this.node.append(f.row);
		}
		input(key, label, val, o = {}) {
			const i = E('input', { class: 'cbi-input-text', type: o.password ? 'password' : 'text', 'aria-label': label });
			i.value = val == null ? '' : String(val);
			i.addEventListener('input', () => this.changed());
			const f = { key, label, ctl: i, help: o.help || '', validate: o.validate,
				get: () => o.trim === false ? i.value : i.value.trim(),
				set: (v) => { i.value = v == null ? '' : String(v); } };
			this.add(f); return f;
		}
		select(key, label, val, choices, o = {}) {
			const s = E('select', { class: 'cbi-input-select', 'aria-label': label },
				choices.map(([ v, t ]) => E('option', { value: v }, [ t ])));
			s.value = val == null ? '' : String(val);
			s.addEventListener('change', () => this.changed());
			const f = { key, label, ctl: s, help: o.help || '', validate: o.validate,
				get: () => s.value, set: (v) => { s.value = v == null ? '' : String(v); } };
			this.add(f); return f;
		}
		changed() { if (this.onchange) this.onchange(); }
		values() { const out = {}; for (const f of this.rows) if (f.key) out[f.key] = f.get(); return out; }
		validate() {
			const v = this.values(); let ok = true;
			for (const f of this.rows) {
				if (!f.key || !f.validate) continue;
				const msg = f.validate(v[f.key], v) || '';
				f.err.textContent = msg;
				f.row.classList.toggle('u-invalid', !!msg);
				if (msg) ok = false;
			}
			return ok;
		}
	}
	const set = {
		useStyles: async () => null,
		loadOpt: async () => opts.configs || [ 'system', 'network', 'wireless', 'firewall' ],
		timezones: async () => ({ 'Asia/Kolkata': { tzstring: 'IST-5:30' }, 'UTC': { tzstring: 'UTC0' } }),
		wans: () => [ { '.name': 'wan', proto: 'dhcp' } ],
		PROTO_LABEL: { dhcp: 'DHCP' },
		ADMIN_PW_MIN: 8,
		vHost: (v, opt) => (opt && !v) || /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(v || '') ? null
			: 'Letters, digits and hyphens (not at the start or end), up to 63 characters.',
		vAdminPw: (v) => String(v ?? '').length >= 8 ? null : 'Use at least 8 characters.',
		put: () => {},
		setPassword: async () => true,
		Form
	};
	const location = { href: 'https://router.test/admin/settings/onboarding' };
	const menuFlushes = [];
	const ui = {
		changes: { init: async () => {}, apply: async () => {} },
		menu: {
			load: async () => opts.menuTree || ({ children: { admin: { children: { settings: { children: {
				onboarding: { satisfied: opts.menuSatisfied !== false, readonly: opts.readOnly === true },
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
	const stepLabels = () => nodes().filter((n) => n.matches('.u-wiz-steps button')).map((n) => n.querySelector('span:last-child').textContent.trim());
	return { window, document, view, run, calls, nodes, byText, click, link, stepLabels, menuFlushes,
		env, load, location, get onboarding() { return onboarding; }, setInventory: (v) => { inventory = v; } };
}

async function makeAddons(handlers = {}, inventoryResult, options = {}) {
	const { window } = new JSDOM('<!doctype html><html><body></body></html>', {
		url: 'https://router.test/cgi-bin/luci/admin/settings/addons', runScripts: 'outside-only'
	});
	const { document } = window;
	window.String.prototype.format = String.prototype.format;
	const calls = [];
	const menuFlushes = [];
	const reloads = [];
	const rpc = {
		declare: ({ object, method }) => {
			assert.equal(object, 'easywrt.addons');
			return async (...args) => {
				calls.push([ method, ...args ]);
				if (handlers[method]) return handlers[method](...args);
				if (method === 'inventory') return inventoryResult !== undefined ? inventoryResult : addonFixture([]);
				if (method === 'review') return { ok: true, ids: args[0] || [], items: [], blockers: [], warnings: [], can_apply: false, reason: '' };
				return { ok: false, error: 'install_unavailable', reason: 'Not available.' };
			};
		}
	};
	function E(tag, attrs = {}, children = []) {
		const el = document.createElement(tag);
		for (const [k, v] of Object.entries(attrs || {})) {
			if (typeof v === 'function') el.addEventListener(k, v);
			else if (v != null) el.setAttribute(k, v);
		}
		for (const child of [ children ].flat(Infinity)) {
			if (child == null || child === false) continue;
			if (typeof child === 'string' || typeof child === 'number') el.append(String(child));
			else el.append(child);
		}
		return el;
	}
	const ui = {
		changes: { init: async () => {}, apply: async () => {} },
		menu: { load: async () => ({ children: { admin: { children: { settings: { children: {
			addons: { satisfied: options.menuSatisfied !== false, readonly: options.readOnly === true }
		} } } } } }), flushCache() { menuFlushes.push(1); } },
		showModal(title, children) {
			const overlay = document.createElement('div');
			overlay.id = 'modal_overlay';
			const host = document.createElement('div');
			host.id = 'test-modal';
			host.className = 'modal';
			const heading = document.createElement('h4');
			heading.textContent = title;
			host.append(heading, ...[ children ].flat(Infinity));
			overlay.append(host);
			document.body.classList.add('modal-overlay-active');
			document.body.append(overlay);
		},
		hideModal() {
			document.body.classList.remove('modal-overlay-active');
			document.getElementById('modal_overlay')?.remove();
		}
	};
	const injectedWindow = {
		location: { reload: () => reloads.push(1) },
		sessionStorage: window.sessionStorage
	};
	const shared = window.Function('baseclass', 'dom', 'uci', 'ui', 'rpc', 'data', 'document', '_', 'E', setSource)(
		{ extend: (x) => x }, {}, {}, ui, { declare: () => async () => ({}) }, {}, document, (s) => s, E);
	const view = window.Function('view', 'rpc', 'set', 'data', 'ui', 'E', '_', 'L', 'document', 'window', 'requestAnimationFrame', addonsSource)(
		{ extend: (x) => x }, rpc, { useStyles: async () => {}, modalKeys: shared.modalKeys },
		{ icon: () => document.createElement('span'), loadCss: async () => {} },
		ui, E, (s) => s, { url: (...parts) => '/luci/' + parts.join('/') },
		document, injectedWindow, (fn) => window.queueMicrotask(fn)
	);
	const result = await view.load();
	const root = view.render(result);
	document.body.append(root);
	await tick();
	return { window, document, view, calls, root, menuFlushes, reloads, injectedWindow };
}

function addonFixture(packages, caps = {}) {
	return {
		mode: 'core',
		capabilities: { package_manager: true, manager: 'apk', install: true, reason: '', writable: true, free_kb: 4096, tmp_kb: 2048, offline: false, ...caps },
		packages
	};
}

function addonPackages() {
	return [
		{ id: 'speed', name: 'Speed Test', summary: 'Measure download and upload speed.', installed: true, available: true, state: 'installed',
			version: '1.2.0', action: 'open', route: 'admin/settings/internet#speedtest', can_remove: true },
		{ id: 'adguard', name: 'AdGuard Home', summary: 'Block ads and trackers.', installed: true, available: true, state: 'installed',
			version: '2.0.0', action: 'setup', route: 'admin/settings/protection' },
		{ id: 'newtool', name: 'New Tool', summary: 'An optional extra.', installed: false, available: true, state: 'available',
			version: '0.1', action: 'install' }
	];
}

const addonButton = (scope, text) => [...scope.querySelectorAll('button')].find((b) => b.textContent.includes(text));
const addonFilter = (scope, id) => scope.querySelector(`[data-filter="${id}"]`);

test('layout CSS keeps the onboarding desktop grid, mobile single-column shell and reduced motion', () => {
	assert.match(setCss, /\.u-wiz\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(220px,\s*1fr\)\s+minmax\(0,\s*728px\)/);
	const wizardStart = setCss.indexOf('.u-wiz-page');
	const mobileStart = setCss.indexOf('@media (max-width: 768px)', wizardStart);
	const mobileBlock = setCss.slice(mobileStart, setCss.indexOf('\n}', mobileStart) + 2);
	assert.match(mobileBlock, /\.u-wiz\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
	assert.match(mobileBlock, /\.u-wiz-side\s*\{\s*display:\s*none;\s*\}/);
	assert.match(mobileBlock, /\.u-wiz-main\s*\{[^}]*max-width:\s*345px/);
	assert.match(mobileBlock, /\.u-wiz-skip-sm\s*\{\s*display:\s*inline;\s*\}/);
	assert.match(setCss, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.u-wiz-bar > i\s*\{\s*transition:\s*none;\s*\}\s*\}/);
});

test('onboarding markup exposes a labelled step rail, progress, mobile skip and heading focus target', async () => {
	const h = makeOnboarding();
	await h.run();
	await h.click('Get started');
	assert.ok(h.document.querySelector('.u-wiz-side .u-wiz-steps[aria-label="Setup steps"]'));
	assert.ok(h.document.querySelector('.u-wiz-prog .u-wiz-bar[aria-hidden="true"]'));
	assert.ok(h.document.querySelector('.u-wiz-prog .u-wiz-skip-sm'));
	assert.ok(h.document.querySelector('.u-wiz-side .u-wiz-skip'));
	assert.equal(h.document.querySelector('.u-wiz-head h2').getAttribute('tabindex'), '-1');
	assert.equal(h.document.querySelector('[role="radiogroup"]').getAttribute('aria-label'), 'How will you use this router?');
	assert.equal(h.document.activeElement.tagName, 'H2');
	assert.match(h.document.activeElement.textContent, /How will you use this router/);
	const buttons = [...h.document.querySelectorAll('.u-wiz button')];
	assert.ok(buttons.length > 0 && buttons.every((b) => b.getAttribute('type') === 'button'));
});

test('add-ons markup keeps labelled filters, responsive rows and mobile heading clearance only on small screens', async () => {
	const { document, root } = await makeAddons({}, addonFixture(addonPackages()));
	const style = document.getElementById('ew-addons-mobile-style');
	assert.ok(style);
	assert.match(style.textContent, /@media \(max-width: 768px\) \{ \.ew-addons \{ padding-top: 60px; \} \}/);
	assert.doesNotMatch(style.textContent, /padding-top: 60px; \}\s*$/);
	assert.equal(root.querySelector('[role="group"]').getAttribute('aria-label'), 'Filter add-ons');
	assert.equal(addonFilter(root, 'installed').getAttribute('aria-pressed'), 'true');
	assert.equal(addonFilter(root, 'available').getAttribute('aria-pressed'), 'false');
	const row = root.querySelector('.ew-addon');
	assert.ok(row);
	assert.match(row.getAttribute('style'), /flex-wrap:\s*wrap/);
	assert.ok([...root.querySelectorAll('button')].every((b) => b.getAttribute('type') === 'button'));
});

test('onboarding focus moves to each step heading, then to a review error alert without losing state', async () => {
	const h = makeOnboarding();
	await h.run();
	await h.click('Get started');
	assert.match(h.document.activeElement.textContent, /How will you use this router/);
	await h.click('Continue');
	assert.match(h.document.activeElement.textContent, /Choose plugins/);
	await h.click('Continue');
	assert.match(h.document.activeElement.textContent, /Review and install/);

	const err = makeOnboarding({
		onboarding: { state: 'in_progress', step: 4, mode: 'single', addons: [] },
		reviewFn: () => { throw new Error('RPC failed'); }
	});
	await err.run();
	assert.match(err.document.body.textContent, /Could not check what will be installed/);
	assert.equal(err.document.activeElement.getAttribute('role'), 'alert');
	assert.equal(err.byText('button', 'Install 1 item').length, 0);
});

test('restricted onboarding and add-ons sessions render read-only views without mutation calls', async () => {
	for (const opts of [ { readOnly: true }, { menuSatisfied: false } ]) {
		const h = makeOnboarding(opts);
		await h.run();
		assert.match(h.document.body.textContent, /Changing setup requires administrator write access/);
		assert.equal(h.byText('button', 'Get started').length, 0);
		assert.equal(h.byText('button', 'Skip setup').length, 0);
		assert.equal(h.calls.saves.length, 0);
		assert.equal(h.calls.apply.length, 0);
		await h.view.runApply();
		assert.equal(h.calls.apply.length, 0);
		assert.ok(h.link('Open dashboard'));
	}

	for (const opts of [ { readOnly: true }, { menuSatisfied: false } ]) {
		const { root, document, calls, window } = await makeAddons({}, addonFixture(addonPackages()), opts);
		assert.match(document.body.textContent, /Read-only access/);
		assert.equal(addonButton(root.querySelector('[data-addon="speed"]'), 'Remove'), undefined);
		addonFilter(root, 'available').click();
		assert.equal(addonButton(root.querySelector('[data-addon="newtool"]'), 'Install'), undefined);
		assert.equal(calls.some(([ m ]) => m === 'review' || m === 'apply'), false);
		assert.equal(window.sessionStorage.length, 0);
	}
});

test('wired Multi AP controller onboarding keeps Connect APs, skips Configure Wi-Fi and can finish unpaired', async () => {
	const inv = installedInventory([ 'wifi', 'multiap' ], 'multiap');
	const h = makeOnboarding({
		onboarding: { state: 'in_progress', step: 6, mode: 'multiap', addons: [] },
		inventory: inv,
		configs: [ 'system', 'network', 'firewall' ],
		radios: {},
		uci: { wireless: {} }
	});
	await h.run();
	const labels = h.stepLabels();
	assert.ok(labels.includes('Connect APs'));
	assert.equal(labels.includes('Configure Wi-Fi'), false);
	assert.match(h.document.body.textContent, /Connect access points/);
	assert.match(h.document.body.textContent, /Pairing is optional/);
	assert.equal(h.link('Open Access Points').getAttribute('href'), '/admin/settings/accesspoints');
	assert.equal(h.document.querySelector('.u-wiz-head h2').getAttribute('tabindex'), '-1');
	await h.click('Skip for now');
	assert.equal(h.calls.saves.at(-1).step, 7);
	assert.match(h.document.body.textContent, /Selected mode: Multi AP/);
	assert.match(h.document.body.textContent, /Multi AP/);
	assert.equal(h.calls.apply.length, 0);

	const fresh = makeOnboarding({
		configs: [ 'system', 'network', 'firewall' ],
		radios: {},
		uci: { wireless: {} }
	});
	await fresh.run();
	await fresh.click('Get started');
	assert.match(fresh.document.body.textContent, /No local Wi-Fi radios were found/);
	const checked = fresh.nodes().find((n) => n.matches('input[type=radio]:checked'));
	assert.equal(checked.value, 'router');
	const multi = fresh.nodes().find((n) => n.matches('input[type=radio][value=multiap]'));
	const single = fresh.nodes().find((n) => n.matches('input[type=radio][value=single]'));
	assert.equal(single.disabled, true);
	multi.checked = true;
	multi.dispatchEvent(new fresh.window.Event('change', { bubbles: true }));
	assert.match(fresh.document.body.textContent, /Controller only; local Wi-Fi controls stay hidden/);
	await fresh.click('Continue');
	assert.equal(fresh.calls.saves.at(-1).mode, 'multiap');
	assert.equal(fresh.stepLabels().includes('Configure Wi-Fi'), false);
});

test('Single AP onboarding recommends local Wi-Fi, installs only Wi-Fi and never offers controller steps', async () => {
	const inv = defaultInventory();
	const h = makeOnboarding({
		onboarding: { state: 'pending', step: null, mode: null, addons: [] },
		inventory: inv,
		applyFn: (args) => {
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		}
	});
	await h.run();
	assert.match(h.document.body.textContent, /Online through WAN/);
	await h.click('Get started');
	const checked = h.nodes().find((n) => n.matches('input[type=radio]:checked'));
	assert.equal(checked.value, 'single');
	assert.match(h.document.body.textContent, /Recommended for this router/);
	assert.equal(h.stepLabels().includes('Connect APs'), false);
	await h.click('Continue');
	await h.click('Continue');
	assert.deepEqual(h.calls.review.at(-1), { ids: [ 'wifi' ] });
	assert.match(h.document.body.textContent, /Review and install/);
	await h.click('Install 1 item');
	assert.deepEqual(h.calls.apply, [ { ids: [ 'wifi' ], operation: 'install', confirm: true } ]);
	await h.click('Continue');
	assert.equal(h.calls.saves.at(-1).step, 5);
	assert.match(h.document.body.textContent, /Configure Wi-Fi/);
	assert.equal(h.stepLabels().includes('Connect APs'), false);
	await h.click('Keep current Wi-Fi');
	assert.equal(h.calls.saves.at(-1).step, 7);
	assert.match(h.document.body.textContent, /Selected mode: Single AP/);
	assert.equal(h.link('Open Access Points'), undefined);
});

test('denied onboarding transitions clear incompatible add-ons and blocked reviews never apply', async () => {
	const wired = makeOnboarding({
		onboarding: { state: 'in_progress', step: 3, mode: 'router', addons: [ 'usteer' ] },
		inventory: installedInventory([ 'wifi' ], 'wifi'),
		configs: [ 'system', 'network', 'firewall' ],
		radios: {},
		uci: { wireless: {} }
	});
	await wired.run();
	const usteer = wired.nodes().find((n) => n.matches('input[type=checkbox]') && n.closest('label')?.textContent.includes('uSteer'));
	assert.ok(usteer);
	assert.equal(usteer.checked, false);
	await wired.click('Continue');
	assert.equal(wired.calls.saves.at(-1).addons.includes('usteer'), false);
	assert.equal(wired.calls.review.length, 0);

	const invalid = makeOnboarding({
		onboarding: { state: 'in_progress', step: 2, mode: 'single', addons: [] },
		configs: [ 'system', 'network', 'firewall' ],
		radios: {},
		uci: { wireless: {} }
	});
	await invalid.run();
	assert.equal(invalid.nodes().find((n) => n.matches('input[type=radio]:checked')).value, 'router');

	const blocked = makeOnboarding({
		onboarding: { state: 'in_progress', step: 4, mode: 'single', addons: [] },
		reviewFn: (args) => ({ ok: false, ids: args.ids, operation: 'install',
			items: args.ids.map((id) => ({ id, name: id, action: 'unavailable', reason: 'Blocked by policy.' })),
			blockers: [ 'Blocked by policy.' ], warnings: [], can_apply: false, reason: 'Blocked by policy.' })
	});
	await blocked.run();
	assert.match(blocked.document.body.textContent, /Blocked by policy/);
	assert.equal(blocked.byText('button', 'Install 1 item').length, 0);
	const reviews = blocked.calls.review.length;
	await blocked.click('Retry');
	assert.equal(blocked.calls.apply.length, 0);
	assert.ok(blocked.calls.review.length > reviews);
	await blocked.click('Continue');
	assert.equal(blocked.calls.apply.length, 0);
	assert.match(blocked.document.body.textContent, /Blocked by policy/);
});

test('onboarding partial install reports installed and failed items, stops before later add-ons and retries only missing ids', async () => {
	const inv = defaultInventory();
	const seen = [];
	let failSpeed = true;
	const h = makeOnboarding({
		onboarding: { state: 'in_progress', step: 4, mode: 'single', addons: [ 'speedtest', 'adguard' ] },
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
	assert.deepEqual(seen, [ 'wifi', 'speedtest', 'adguard' ]);
	assert.match(h.document.body.textContent, /Installation finished with a problem/);
	assert.match(h.document.body.textContent, /Finished Wi-Fi, AdGuard Home\. Speed Test failed/);
	assert.ok(h.nodes().some((n) => n.matches('.u-chip') && n.textContent.trim() === 'Installed'));
	assert.ok(h.nodes().some((n) => n.matches('.u-chip') && n.textContent.trim() === 'Failed'));
	assert.equal(h.document.activeElement.getAttribute('role'), 'alert');
	assert.equal(h.window.localStorage.length, 0);
	assert.equal(h.window.sessionStorage.length, 0);
	const reviews = h.calls.review.length;
	failSpeed = false;
	await h.click('Retry');
	assert.equal(h.calls.review.length, reviews);
	assert.deepEqual(seen, [ 'wifi', 'speedtest', 'adguard', 'speedtest' ]);
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.doesNotMatch(h.document.body.textContent, /Installation finished with a problem/);
});

test('add-ons review modal traps Tab, refuses Escape while applying, keeps failure in the modal and restores focus', async () => {
	let resolveApply;
	const applyPromise = new Promise((resolve) => { resolveApply = resolve; });
	const { root, document, window, calls, menuFlushes, reloads, injectedWindow } = await makeAddons({
		review: async () => ({ ok: true, ids: [ 'newtool' ], items: [], blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: () => applyPromise
	}, addonFixture(addonPackages()));
	addonFilter(root, 'available').click();
	const opener = addonButton(root.querySelector('[data-addon="newtool"]'), 'Install');
	opener.focus();
	opener.click();
	await tick(); await tick(); await tick();
	const modal = document.getElementById('test-modal');
	const confirm = addonButton(modal, 'Install New Tool');
	const cancel = addonButton(modal, 'Cancel');
	assert.equal(document.activeElement, confirm);
	confirm.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
	assert.equal(document.activeElement, cancel);
	cancel.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
	assert.equal(document.activeElement, confirm);

	confirm.click();
	document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	assert.ok(document.getElementById('test-modal'));
	assert.match(modal.textContent, /Installing New Tool…/);
	assert.equal(confirm.disabled, true);
	resolveApply({ ok: false, error: 'install_unavailable', reason: 'Verified metadata is unavailable.' });
	await tick(); await tick(); await tick();
	assert.ok(document.getElementById('test-modal'));
	const alert = modal.querySelector('[role="alert"]');
	assert.ok(alert);
	assert.match(alert.textContent, /Verified metadata is unavailable/);
	assert.equal(document.activeElement, alert);
	assert.equal(confirm.disabled, false);
	assert.doesNotMatch(root.textContent, /New Tool installed/);
	assert.equal(injectedWindow.sessionStorage.length, 0);
	assert.equal(calls.filter(([ m ]) => m === 'apply').length, 1);
	assert.equal(menuFlushes.length, 0);
	assert.equal(reloads.length, 0);

	document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	assert.equal(document.getElementById('test-modal'), null);
	assert.equal(document.body.classList.contains('modal-overlay-active'), false);
	const currentOpener = addonButton(root.querySelector('[data-addon="newtool"]'), 'Install');
	assert.equal(document.activeElement, currentOpener);
});

test('blocked add-on removal review disables confirm, never applies and returns focus on Escape', async () => {
	const guidance = 'Open Settings -> AdGuard Home and disconnect EasyWRT, then remove this add-on again.';
	const { root, document, window, calls } = await makeAddons({
		review: async () => ({ ok: false, ids: [ 'adguard' ], operation: 'remove',
			items: [ { id: 'adguard', name: 'AdGuard Home', action: 'unavailable', reason: guidance } ],
			blockers: [ guidance ], warnings: [], can_apply: false, reason: guidance }),
		apply: async () => { throw new Error('apply must not be called'); }
	}, addonFixture([
		{ id: 'adguard', name: 'AdGuard Home', summary: 'Block ads.', installed: true, available: true, state: 'installed',
			version: '2.0.0', action: 'open', route: 'admin/settings/protection', can_remove: true }
	]));
	const opener = addonButton(root.querySelector('[data-addon="adguard"]'), 'Remove');
	opener.focus();
	opener.click();
	await tick(); await tick(); await tick();
	const modal = document.getElementById('test-modal');
	assert.ok(modal);
	assert.match(modal.textContent, /Review removal/);
	assert.match(modal.textContent, /disconnect EasyWRT/);
	const confirm = addonButton(modal, 'Remove AdGuard Home');
	const cancel = addonButton(modal, 'Cancel');
	assert.equal(confirm.disabled, true);
	assert.equal(document.activeElement, cancel);
	confirm.removeAttribute('disabled');
	confirm.click();
	await tick();
	assert.equal(calls.some(([ m ]) => m === 'apply'), false);
	document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	assert.equal(document.getElementById('test-modal'), null);
	const currentOpener = addonButton(root.querySelector('[data-addon="adguard"]'), 'Remove');
	assert.equal(document.activeElement, currentOpener);
});

test('r21 successful add-on install closes the modal, clears the overlay, restores focus and records the outcome', async () => {
	let inventoryCalls = 0;
	const available = { id: 'speedtest', name: 'Speed Test', summary: 'Run internet speed tests.', installed: false,
		available: true, state: 'available', version: '1.2.0', action: 'install' };
	const installed = { ...available, installed: true, state: 'installed', action: 'open', route: 'admin/settings/internet#speedtest', can_remove: true };
	const { root, document, window, menuFlushes, reloads, injectedWindow } = await makeAddons({
		inventory: async () => addonFixture(++inventoryCalls === 1 ? [ available ] : [ installed ]),
		review: async () => ({ ok: true, ids: [ 'speedtest' ], operation: 'install',
			items: [ { id: 'speedtest', name: 'Speed Test', action: 'install' } ],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, ids: [ 'speedtest' ], operation: 'install' })
	});
	addonFilter(root, 'available').click();
	addonButton(root.querySelector('[data-addon="speedtest"]'), 'Install').click();
	await tick(); await tick(); await tick();
	const modal = document.getElementById('test-modal');
	assert.ok(modal);
	addonButton(modal, 'Install Speed Test').click();
	await tick(); await tick(); await tick(); await tick();
	assert.equal(document.getElementById('test-modal'), null);
	assert.equal(document.getElementById('modal_overlay'), null);
	assert.equal(document.body.classList.contains('modal-overlay-active'), false);
	assert.match(root.textContent, /Speed Test installed/);
	assert.doesNotMatch(root.textContent, /Speed Test installed on the router/);
	assert.equal(root.querySelector('[data-addon="speedtest"]'), null);
	assert.equal(inventoryCalls, 2);
	assert.ok(root.contains(document.activeElement));
	assert.ok(document.activeElement && document.activeElement !== document.body);
	assert.equal(menuFlushes.length, 1);
	assert.equal(reloads.length, 1);
	assert.match(injectedWindow.sessionStorage.getItem('easywrt.addons.outcome'), /Speed Test installed/);

	const focused = document.activeElement;
	document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
	assert.equal(document.activeElement, focused, 'stale review key handler must be unbound');
	assert.equal(document.getElementById('test-modal'), null);
	addonFilter(root, 'installed').click();
	assert.match(root.querySelector('[data-addon="speedtest"]').textContent, /Installed · 1\.2\.0/);
});

test('successful add-on install without route changes still closes the modal, focuses a replacement control and shows outcome', async () => {
	let inventoryCalls = 0;
	const pkg = { id: 'local', name: 'Local Tool', summary: 'Local only.', installed: false,
		available: true, state: 'available', version: '1.0', action: 'install' };
	const installed = { ...pkg, installed: true, state: 'installed', action: 'open' };
	const { root, document, menuFlushes, reloads, injectedWindow } = await makeAddons({
		inventory: async () => addonFixture(++inventoryCalls === 1 ? [ pkg ] : [ installed ]),
		review: async () => ({ ok: true, ids: [ 'local' ], operation: 'install',
			items: [ { id: 'local', name: 'Local Tool', action: 'install' } ],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, ids: [ 'local' ], operation: 'install' })
	});
	addonFilter(root, 'available').click();
	addonButton(root.querySelector('[data-addon="local"]'), 'Install').click();
	await tick(); await tick(); await tick();
	addonButton(document.getElementById('test-modal'), 'Install Local Tool').click();
	await tick(); await tick(); await tick(); await tick();
	assert.equal(document.getElementById('test-modal'), null);
	assert.equal(document.body.classList.contains('modal-overlay-active'), false);
	assert.match(root.textContent, /Local Tool installed/);
	assert.ok(root.contains(document.activeElement));
	assert.equal(menuFlushes.length, 0);
	assert.equal(reloads.length, 0);
	assert.equal(injectedWindow.sessionStorage.length, 0);
});


test('Settings pages share mobile heading clearance below the settings menu button', () => {
	assert.ok(setCss.includes('.u-set, .u-set.ew-protection { padding: 68px 12px 0 16px; }'));
	assert.ok(setCss.includes('.u-set.u-mgmt { padding: 68px 12px 0 16px; }'));
	assert.doesNotMatch(setCss, /\.u-set\.u-mgmt \{ padding: 4px/);
	assert.doesNotMatch(setCss, /\.u-mgmt-title \{[^}]*padding-left: 44px/);
});

test('QA regression: broken onboarding packages need repair, hide broken links and partial installs never say did not run', async () => {
	const inv = defaultInventory();
	const adguard = inv.packages.find((x) => x.id === 'adguard');
	adguard.installed = true; adguard.available = false; adguard.state = 'broken';
	adguard.action = 'unavailable'; adguard.route = null; adguard.reason = 'Integration files are missing.';
	const h = makeOnboarding({
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest', 'usteer', 'adguard' ] },
		inventory: inv,
		applyFn: (args) => {
			const id = args.ids[0];
			if (id === 'speedtest')
				return { ok: false, error: 'package_manager_failed', reason: 'Speed Test could not be installed.' };
			const p = inv.packages.find((x) => x.id === id);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		}
	});
	await h.run();
	const adguardRow = h.nodes().find((n) => n.matches('label.u-wiz-plugin') && n.textContent.includes('AdGuard Home'));
	assert.match(adguardRow.textContent, /Needs repair/);
	assert.equal(adguardRow.querySelector('input'), null);
	await h.click('Continue');
	await h.click('Install 3 items');
	assert.match(h.document.body.textContent, /Installation finished with a problem/);
	assert.match(h.document.body.textContent, /uSteer/);
	await h.click('Continue');
	await h.click('Keep current Wi-Fi');
	assert.match(h.document.body.textContent, /Speed Test.*Failed/);
	assert.equal(h.link('Open AdGuard Home'), undefined);
	assert.doesNotMatch(h.document.body.textContent, /Installation did not run/);
});
