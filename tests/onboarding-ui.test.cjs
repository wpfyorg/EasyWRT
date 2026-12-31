const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const onboardingSource = fs.readFileSync(require.resolve('../overlay/www/luci-static/resources/view/cortex/onboarding.js'), 'utf8');

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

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

function installedInventory(ids, mode) {
	const inv = defaultInventory({ mode });
	for (const id of ids) {
		const p = inv.packages.find((x) => x.id === id);
		if (p) { p.installed = true; p.action = 'open'; p.state = 'installed'; }
	}
	return inv;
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
		/* like LuCI's dom.append: one level of array, nested arrays become text */
		const add = (item) => {
			if (item == null || item === false) return;
			if (item instanceof window.Node) return el.appendChild(item);
			el.appendChild(document.createTextNode(String(item)));
		};
		if (Array.isArray(children)) children.forEach(add); else add(children);
		return el;
	}

	const calls = { inventory: 0, review: [], apply: [], mode_review: [], mode_apply: [],
		feature_review: [], feature_apply: [], job_status: [], onboarding: 0, saves: [], dependencies: 0,
		uciSaves: [], changesInit: 0, changesApply: [], setPassword: [] };
	let onboarding = opts.onboarding || { state: 'pending', step: null, mode: null, addons: [] };
	let inventory = opts.inventory === undefined ? defaultInventory() : opts.inventory;
	let snapshot = opts.snapshot === undefined
		? { uplink: { iface: { interface: 'wan', up: true }, kind: 'wan', proto: 'dhcp', gateway: '192.168.1.1' },
			wans: [ { '.name': 'wan', proto: 'dhcp', up: true } ] }
		: opts.snapshot;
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
	const findUciRow = (config, section) => {
		for (const list of Object.values(uciData[config] || {})) {
			if (!Array.isArray(list)) continue;
			const row = list.find((r) => r && r['.name'] === section);
			if (row) return row;
		}
		return null;
	};
	const uci = {
		sections: (config, type) => (uciData[config] && uciData[config][type]) || [],
		get: (config, section, option) => {
			const rows = uciData[config] && uciData[config][section];
			if (Array.isArray(rows)) return option ? rows[0]?.[option] : rows[0];
			return rows ? (option ? rows[option] : rows) : null;
		},
		set: (config, section, option, value) => {
			const row = findUciRow(config, section);
			if (row) row[option] = Array.isArray(value) ? value.slice() : value;
		},
		unset: (config, section, option) => {
			const row = findUciRow(config, section);
			if (row) delete row[option];
		},
		save: async () => {
			calls.uciSaves.push(JSON.parse(JSON.stringify(uciData)));
			if (opts.uciSaveFails) throw new Error('save failed');
		},
		changes: async () => opts.uciChanges || {}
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
		declare: ({ object, method, params, reject }) => {
			if (method === 'inventory') return async () => {
				calls.inventory++;
				const raw = opts.inventoryFn ? opts.inventoryFn(inventory) : inventory;
				return raw == null ? raw : JSON.parse(JSON.stringify(raw));
			};
			if (method === 'dependencies') {
				assert.equal(object, 'easywrt');
				return async () => {
					calls.dependencies++;
					return opts.dependenciesFn ? opts.dependenciesFn() : (opts.dependencies || null);
				};
			}
			if (method === 'mode_review') {
				assert.equal(JSON.stringify(params), JSON.stringify([ 'mode' ]));
				return async (mode) => {
					calls.mode_review.push(mode);
					return opts.modeReviewFn ? opts.modeReviewFn(mode, inventory) : null;
				};
			}
			if (method === 'mode_apply') {
				assert.equal(reject, true);
				assert.equal(JSON.stringify(params), JSON.stringify([ 'mode', 'confirm' ]));
				return async (mode, confirm) => {
					calls.mode_apply.push({ mode, confirm });
					return opts.modeApplyFn ? opts.modeApplyFn(mode, confirm, inventory)
						: { ok: false, error: 'unavailable', reason: 'Mode changes are not available.' };
				};
			}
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
				assert.equal(reject, true);
				assert.equal(JSON.stringify(params), JSON.stringify([ 'ids', 'operation', 'confirm' ]));
				return async (ids, operation, confirm) => {
					const args = { ids };
					if (operation !== undefined) args.operation = operation;
					if (confirm !== undefined) args.confirm = confirm;
					calls.apply.push(JSON.parse(JSON.stringify(args)));
					return opts.applyFn ? opts.applyFn(args) : { ok: false, error: 'install_unavailable', reason: 'Signed compatible release metadata is unavailable.' };
				};
			}
			if (method === 'feature_review') {
				assert.equal(JSON.stringify(params), JSON.stringify([ 'feature' ]));
				return async (feature) => {
					calls.feature_review.push(feature);
					if (opts.featureReviewFn) return opts.featureReviewFn(feature);
					return { ok: true, feature, can_apply: false, missing: [], blockers: [], warnings: [],
						reason: 'All required packages are already installed.' };
				};
			}
			if (method === 'feature_apply') {
				assert.equal(reject, true);
				assert.equal(JSON.stringify(params), JSON.stringify([ 'feature', 'confirm' ]));
				return async (feature, confirm) => {
					calls.feature_apply.push({ feature, confirm });
					return opts.featureApplyFn ? opts.featureApplyFn(feature, confirm)
						: { ok: false, error: 'unavailable', reason: 'Feature installs are not available.' };
				};
			}
			if (method === 'job_status') {
				assert.equal(reject, true);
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
		ifaces: async () => opts.ifaces || [ { interface: 'wan', up: true } ],
		load: async () => opts.snapshotFn ? opts.snapshotFn() : snapshot
	};
	const L = { url: (p) => '/' + p, toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [ v ] };
	class Form {
		constructor(onchange) {
			this.onchange = onchange;
			this.rows = [];
			this.node = E('div', { class: 'u-form' });
		}
		head(title) { this.node.append(E('div', { class: 'u-fhead' }, [ title ])); }
		add(f) {
			f.err = E('div', { class: 'u-ferr' });
			f.row = E('div', { class: 'u-frow' }, [
				E('div', { class: 'u-flabel' }, [ f.label ]),
				E('div', { class: 'u-fctl' }, [ f.ctl, f.help ? E('div', { class: 'u-fhelp' }, [ f.help ]) : '', f.err ])
			]);
			this.rows.push(f);
			this.node.append(f.row);
		}
		input(key, label, val, o = {}) {
			const i = E('input', { class: 'cbi-input-text', type: o.password ? 'password' : 'text', 'aria-label': label });
			i.value = val == null ? '' : String(val);
			i.addEventListener('input', () => this.changed());
			const f = { key, label, ctl: i, help: o.help || '', validate: o.validate,
				get: () => o.trim === false ? i.value : i.value.trim(),
				set: (v) => { i.value = v == null ? '' : String(v); } };
			this.add(f);
			return f;
		}
		select(key, label, val, choices, o = {}) {
			const s = E('select', { class: 'cbi-input-select', 'aria-label': label },
				choices.map(([ v, t ]) => E('option', { value: v }, [ t ])));
			s.value = val == null ? '' : String(val);
			s.addEventListener('change', () => this.changed());
			const f = { key, label, ctl: s, help: o.help || '', validate: o.validate,
				get: () => s.value, set: (v) => { s.value = v == null ? '' : String(v); } };
			this.add(f);
			return f;
		}
		changed() { if (this.onchange) this.onchange(); }
		values() {
			const out = {};
			for (const f of this.rows) if (f.key) out[f.key] = f.get();
			return out;
		}
		validate() {
			const v = this.values();
			let ok = true;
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
		wans: () => [ { '.name': 'wan', proto: 'dhcp' } ],
		PROTO_LABEL: { dhcp: 'DHCP', pppoe: 'PPPoE', dhcpv6: 'DHCPv6' },
		ADMIN_PW_MIN: 8,
		vHost: (v, opt) => (opt && !v) || /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(v || '') ? null
			: 'Letters, digits and hyphens (not at the start or end), up to 63 characters.',
		vAdminPw: (v) => String(v ?? '').length >= 8 ? null : 'Use at least 8 characters.',
		timezones: async () => opts.zones || {
			'Asia/Kolkata': { tzstring: 'IST-5:30' },
			'Europe/Berlin': { tzstring: 'CET-1CEST,M3.5.0,M10.5.0/3' },
			'UTC': { tzstring: 'UTC0' }
		},
		put: (conf, sid, opt, val) => {
			const cur = uci.get(conf, sid, opt);
			const empty = val == null || val === '' || (Array.isArray(val) && !val.length);
			if (empty) { if (cur != null) uci.unset(conf, sid, opt); return; }
			if (cur != null && JSON.stringify(L.toArray(cur)) === JSON.stringify(L.toArray(val))) return;
			uci.set(conf, sid, opt, val);
		},
		setPassword: async (user, pw) => {
			calls.setPassword.push([ user, pw ]);
			return opts.passwordFails ? false : true;
		},
		Form
	};
	const location = { href: 'https://router.test/admin/settings/onboarding' };
	const menuFlushes = [];
	const ui = {
		changes: {
			init: async () => { calls.changesInit++; },
			apply: async (rollback) => { calls.changesApply.push(rollback); }
		},
		menu: {
			/* like LuCI, the loaded menu is kept until ui.menu.menu is cleared */
			async load() { if (this.menu == null) this.menu = menuTree(); return this.menu; },
			flushCache: () => menuFlushes.push(1)
		}
	};
	function menuTree() {
		return opts.menuTree || ({ children: { admin: { children: { settings: { children: {
				onboarding: { satisfied: true, readonly: opts.readOnly === true },
				wifi: { satisfied: true, readonly: false },
				accesspoints: { satisfied: true, readonly: false },
				profiles: { satisfied: true, readonly: false },
				protection: { satisfied: true, readonly: false },
				internet: { satisfied: true, readonly: false },
				management: { satisfied: true, readonly: false },
				addons: { satisfied: true, readonly: false }
			} } } } } });
	}
	const env = {
		E, _: (s) => s, view: { extend: (x) => x }, rpc, uci, data, set, location, ui,
		L,
		window
	};
	const load = (name, source) => window.Function(...Object.keys(env), source)(...Object.values(env));
	const view = load('view/cortex/onboarding', onboardingSource);
	const run = async () => {
		if (opts.noPassword && !document.getElementById('u-nopw'))
			document.body.append(E('span', { id: 'u-nopw', hidden: true }));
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
		assert.ok(el, `missing ${sel} "${text}" in: ${document.body.textContent.slice(0, 500)}`);
		el.click();
		await flush();
		await flush();
	};
	const link = (text) => byText('a', text)[0];
	const plugin = (name) => nodes().find((n) => n.matches('label.u-wiz-plugin') && (n.querySelector('strong')?.textContent || '') === name);
	const checkbox = (name) => {
		const row = plugin(name);
		return row ? row.querySelector('input[type=checkbox]') : null;
	};
	const toggle = async (name, checked) => {
		const box = checkbox(name);
		assert.ok(box, `missing plugin checkbox "${name}"`);
		box.checked = checked;
		box.dispatchEvent(new window.Event('change', { bubbles: true }));
		await flush();
	};
	const stepLabels = () => nodes().filter((n) => n.matches('.u-wiz-steps button'))
		.map((n) => n.querySelector('span:last-child').textContent.trim());
	return { window, document, view, root: () => document.body.firstElementChild, run, calls, nodes, byText, click, link,
		uci, E, env, load, location, menuFlushes, plugin, checkbox, toggle, stepLabels,
		get onboarding() { return onboarding; }, setInventory: (v) => { inventory = v; },
		setSnapshot: (v) => { snapshot = v; } };
}

test('fresh pending flow saves non-secret progress, reviews, installs in order, and finishes explicitly', async () => {
	const inv = defaultInventory();
	const h = makeHarness({
		inventory: inv,
		dependencies: { missing: { measurements: [ 'curl' ] } },
		modeReviewFn: (mode) => ({ ok: true, current: 'core', target: mode, can_apply: true,
			items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: null } ],
			install_ids: [ 'wifi' ], remove_ids: [], blockers: [], warnings: [], reason: null }),
		modeApplyFn: (mode) => {
			inv.mode = mode;
			const p = inv.packages.find((x) => x.id === 'wifi');
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, accepted: true, job: { id: 'mode-1' } };
		},
		applyFn: (args) => {
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		},
		featureReviewFn: (feature) => ({ ok: true, feature, can_apply: true, missing: [ 'curl' ], blockers: [], warnings: [], reason: null }),
		featureApplyFn: (feature) => ({ ok: true, feature, packages: [ 'curl' ] }),
		jobStatusFn: () => ({ ok: true, done: true, ok: true, result: { ok: true, reloaded: true } })
	});
	await h.run();
	assert.match(h.document.body.textContent, /Online through WAN \(wan, DHCP\)/);
	assert.match(h.document.body.textContent, /Router name/);
	await h.click('Get started');
	assert.match(h.document.body.textContent, /How will you use this router/);
	assert.equal(h.calls.saves.at(-1).step, 2);
	assert.equal(h.document.activeElement.tagName, 'H2');
	await h.click('Continue');
	assert.match(h.document.body.textContent, /Choose plugins/);
	assert.match(h.document.body.textContent, /OpenWrt packages will be downloaded: curl\./);
	for (const name of [ 'Speed Test', 'AdGuard Home', 'uSteer' ]) assert.equal(h.checkbox(name).checked, false);
	assert.deepEqual(Array.from(h.view.addons), []);
	await h.toggle('Speed Test', true);
	assert.deepEqual(Array.from(h.view.addons), [ 'speedtest' ]);
	await h.click('Continue');
	assert.match(h.document.body.textContent, /Review and install/);
	assert.match(h.document.body.textContent, /OpenWrt packages for Speed Test/);
	await h.click('Install 3 items');
	assert.deepEqual(h.calls.mode_apply, [ { mode: 'single', confirm: true } ]);
	assert.deepEqual(h.calls.apply, [ { ids: [ 'speedtest' ], operation: 'install', confirm: true } ]);
	assert.deepEqual(h.calls.feature_apply, [ { feature: 'measurements', confirm: true } ]);
	assert.ok(h.calls.job_status.includes('mode-1'));
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.doesNotMatch(h.document.body.textContent, /Nothing is installed or changed until you confirm/);
	await h.click('Continue');
	assert.match(h.document.body.textContent, /Configure Wi-Fi/);
	await h.click('Keep current Wi-Fi');
	assert.match(h.document.body.textContent, /Setup is complete/);
	assert.match(h.document.body.textContent, /Settings → Add-ons/);
	assert.equal(h.link('Open Add-ons').getAttribute('href'), '/admin/settings/addons');
	await h.click('Open dashboard');
	assert.equal(h.calls.saves.at(-1).state, 'complete');
	assert.equal(h.location.href, '/admin/dashboard');
});

test('read-only sessions render setup state without mutation actions', async () => {
	const h = makeHarness({ readOnly: true });
	await h.run();
	assert.match(h.document.body.textContent, /Changing setup requires administrator write access/);
	assert.equal(h.byText('button', 'Get started').length, 0);
	assert.equal(h.byText('button', 'Skip setup').length, 0);
	assert.equal(h.document.querySelectorAll('input, select').length, 0);
	assert.equal(h.calls.saves.length, 0);
	await h.view.runApply();
	assert.equal(h.calls.apply.length, 0);
	assert.ok(h.link('Open dashboard'));
});

test('skip saves skipped with no draft fields and offers the dashboard without redirecting', async () => {
	const h = makeHarness();
	await h.run();
	await h.click('Skip setup');
	assert.deepEqual(h.calls.saves.at(-1), { state: 'skipped' });
	assert.match(h.document.body.textContent, /Setup skipped/);
	assert.equal(h.location.href, 'https://router.test/admin/settings/onboarding');
});

test('restores saved selection, ignores unknown and broken ids, and defaults to empty selection', async () => {
	const inv = defaultInventory();
	inv.packages.push({ id: 'broken', name: 'Broken Tool', summary: 'Broken.', installed: false, available: false,
		state: 'broken', broken: true, action: 'unavailable', reason: 'Broken package.', dependencies: [] });
	inv.mode = 'single';
	const wifi = inv.packages.find((p) => p.id === 'wifi');
	wifi.installed = true; wifi.state = 'installed'; wifi.action = 'open';
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest', 'nope', 'broken', 'adguard' ] }
	});
	await h.run();
	assert.equal(h.checkbox('Speed Test').checked, true);
	assert.equal(h.checkbox('AdGuard Home').checked, true);
	assert.equal(h.checkbox('uSteer').checked, false);
	assert.deepEqual(Array.from(h.view.addons), [ 'speedtest', 'adguard' ]);
	assert.match(h.plugin('Broken Tool').textContent, /Needs repair/);
	assert.equal(h.plugin('Broken Tool').querySelector('input'), null);

	const fresh = makeHarness({ inventory: inv, onboarding: { state: 'pending', step: null, mode: null, addons: [] } });
	await fresh.run();
	await fresh.click('Get started');
	await fresh.click('Continue');
	assert.deepEqual(Array.from(fresh.view.addons), []);
	for (const name of [ 'Speed Test', 'AdGuard Home', 'uSteer' ]) assert.equal(fresh.checkbox(name).checked, false);
});

test('plugin dependencies: Wi-Fi mode for uSteer, auto-included Log Storage for Cloud History', async () => {
	const inv = defaultInventory();
	inv.packages.push(
		{ id: 'storage', name: 'Log Storage', summary: 'Keep logs on a USB disk.', installed: false, available: true,
			state: 'available', action: 'install', dependencies: [], reason: null },
		{ id: 'cloud', name: 'Cloud History', summary: 'Back up history to cloud storage.', installed: false, available: true,
			state: 'available', action: 'install', dependencies: [ 'storage' ], reason: null }
	);
	const router = makeHarness({ inventory: inv, onboarding: { state: 'in_progress', step: 3, mode: 'router', addons: [] } });
	await router.run();
	assert.equal(router.checkbox('uSteer').disabled, true);
	assert.match(router.plugin('uSteer').textContent, /Requires Wi-Fi mode/);

	const h = makeHarness({ inventory: inv, onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] } });
	await h.run();
	assert.equal(h.checkbox('uSteer').disabled, false);
	await h.toggle('Cloud History', true);
	assert.ok(h.view.addons.includes('cloud'));
	assert.ok(h.view.addons.includes('storage'));
	assert.equal(h.checkbox('Log Storage').checked, true);
	assert.match(h.plugin('Cloud History').textContent, /Log Storage is added automatically/);
	await h.toggle('Cloud History', false);
	assert.equal(h.view.addons.includes('cloud'), false);
	assert.equal(h.view.addons.includes('storage'), false);

	const brokenInv = defaultInventory();
	brokenInv.packages.push(
		{ id: 'storage', name: 'Log Storage', summary: 'Keep logs on a USB disk.', installed: false, available: false,
			state: 'broken', broken: true, action: 'unavailable', dependencies: [], reason: 'Log Storage needs repair.' },
		{ id: 'cloud', name: 'Cloud History', summary: 'Back up history to cloud storage.', installed: false, available: true,
			state: 'available', action: 'install', dependencies: [ 'storage' ], reason: null }
	);
	const blocked = makeHarness({ inventory: brokenInv, onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] } });
	await blocked.run();
	assert.equal(blocked.checkbox('Cloud History').disabled, true);
	assert.match(blocked.plugin('Cloud History').textContent, /Log Storage needs repair/);
});

test('mode change with removals reviews removals and runs mode_apply without installing removed packages', async () => {
	const inv = installedInventory([ 'wifi', 'multiap' ], 'multiap');
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 2, mode: 'multiap', addons: [] },
		modeReviewFn: (mode) => ({ ok: true, current: 'multiap', target: mode, can_apply: true,
			items: [ { id: 'multiap', name: 'Multi AP', action: 'remove', reason: 'Removed with Multi AP mode.' } ],
			install_ids: [], remove_ids: [ 'multiap' ], blockers: [], warnings: [], reason: null }),
		modeApplyFn: (mode) => {
			inv.mode = mode;
			const p = inv.packages.find((x) => x.id === 'multiap');
			p.installed = false; p.action = 'install'; p.state = 'available';
			return { ok: true, job: { id: 'm1' } };
		},
		jobStatusFn: () => ({ ok: true, done: true, ok: true })
	});
	await h.run();
	const router = h.nodes().find((n) => n.matches('input[type=radio][value=router]'));
	router.checked = true;
	router.dispatchEvent(new h.window.Event('change', { bubbles: true }));
	await h.click('Continue');
	await h.click('Continue');
	assert.match(h.document.body.textContent, /Will be removed/);
	await h.click('Remove 1 item');
	assert.deepEqual(h.calls.mode_apply, [ { mode: 'router', confirm: true } ]);
	assert.deepEqual(h.calls.apply, []);
	assert.match(h.document.body.textContent, /Installation finished/);
});

test('job polling success, per-item failure isolation, retry only failed items, and timeout', { timeout: 5000 }, async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	let polls = 0;
	let failSpeed = true;
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] },
		jobPollMs: 1,
		jobTimeoutMs: 50,
		applyFn: (args) => {
			const id = args.ids[0];
			if (id === 'speedtest' && failSpeed)
				return { ok: false, error: 'package_manager_failed', reason: 'The package manager could not install Speed Test.',
					blockers: [ 'The package manager could not install Speed Test.' ] };
			const p = inv.packages.find((x) => x.id === id);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			if (id === 'speedtest') return { ok: true, accepted: true, job: { id: 'job-speed' } };
			return { ok: true, operation: 'install', ids: args.ids };
		},
		jobStatusFn: (id) => {
			polls++;
			if (polls === 1) return { ok: true, job: { id, status: 'running', message: 'Installing Speed Test…' } };
			return { ok: true, done: true, ok: true, job: { id } };
		}
	});
	await h.run();
	await h.toggle('Speed Test', true);
	await h.toggle('AdGuard Home', true);
	await h.click('Continue');
	await h.click('Install 2 items');
	assert.match(h.document.body.textContent, /Installation finished with a problem/);
	assert.deepEqual(h.calls.apply.map((x) => x.ids[0]), [ 'speedtest', 'adguard' ]);
	assert.match(h.document.body.textContent, /Speed Test/);
	assert.match(h.document.body.textContent, /Failed/);
	assert.match(h.document.body.textContent, /AdGuard Home/);
	assert.match(h.document.body.textContent, /Installed/);
	assert.equal(h.document.activeElement.getAttribute('role'), 'alert');
	failSpeed = false;
	await h.click('Retry');
	assert.deepEqual(h.calls.apply.map((x) => x.ids[0]), [ 'speedtest', 'adguard', 'speedtest' ]);
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.doesNotMatch(h.document.body.textContent, /Installation finished with a problem/);

	const timeoutInv = installedInventory([ 'wifi' ], 'single');
	const timeout = makeHarness({
		inventory: timeoutInv,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest' ] },
		jobPollMs: 1,
		jobTimeoutMs: 5,
		applyFn: () => ({ ok: true, accepted: true, job: { id: 'slow' } }),
		jobStatusFn: () => ({ ok: true, job: { id: 'slow', status: 'running', message: 'Still working…' } })
	});
	await timeout.run();
	await timeout.click('Continue');
	await timeout.view.install();
	assert.match(timeout.document.body.textContent, /Installation failed|Installation finished with a problem/);
	assert.match(timeout.document.body.textContent, /still running|Reload this page/);
});

test('stale review responses are ignored after navigating away', async () => {
	let resolveReview;
	const inv = installedInventory([ 'wifi' ], 'single');
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest' ] },
		reviewFn: () => new Promise((resolve) => { resolveReview = resolve; })
	});
	await h.run();
	await h.click('Continue');
	assert.equal(h.view.step, 4);
	await h.view.showStep(2);
	await flush();
	assert.equal(h.view.step, 2);
	resolveReview({ ok: true, ids: [ 'speedtest' ], items: [ { id: 'speedtest', name: 'Speed Test', action: 'install' } ],
		blockers: [], warnings: [], can_apply: true, reason: null, operation: 'install' });
	await flush();
	await flush();
	assert.equal(h.view.step, 2);
	assert.match(h.document.body.textContent, /How will you use this router/);
	assert.equal(h.view.review, null);
});

test('offline connection warns and skips OpenWrt feed packages without blocking local plugins', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	inv.capabilities.offline = true;
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 1, mode: 'single', addons: [] },
		dependencies: { missing: { measurements: [ 'curl' ] } },
		applyFn: (args) => {
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		},
		featureReviewFn: () => { throw new Error('feature_review should not run offline'); }
	});
	await h.run();
	assert.match(h.document.body.textContent, /Plugins that need OpenWrt packages will be skipped/);
	await h.click('Get started');
	await h.click('Continue');
	assert.match(h.document.body.textContent, /OpenWrt packages will be skipped while offline/);
	assert.match(h.document.body.textContent, /Settings → Management/);
	assert.equal(h.checkbox('Speed Test').disabled, false);
	await h.toggle('Speed Test', true);
	await h.click('Continue');
	assert.match(h.document.body.textContent, /Will be skipped/);
	await h.click('Install 1 item');
	assert.deepEqual(h.calls.apply, [ { ids: [ 'speedtest' ], operation: 'install', confirm: true } ]);
	assert.deepEqual(h.calls.feature_apply, []);
	assert.match(h.document.body.textContent, /Skipped/);
});

test('connection status covers wan, Wi-Fi WAN, PPPoE, LAN gateway, and no uplink', async () => {
	const cases = [
		{ name: 'wan up', snapshot: { uplink: { iface: { interface: 'wan', up: true }, kind: 'wan', proto: 'dhcp' },
			wans: [ { '.name': 'wan', proto: 'dhcp', up: true } ] },
			expect: /Online through WAN \(wan, DHCP\)/ },
		{ name: 'wwan up while wan down', ifaces: [ { interface: 'wan', up: false }, { interface: 'wwan', up: true } ],
			snapshot: { uplink: { iface: { interface: 'wwan', up: true }, kind: 'wifi', proto: 'dhcp' },
				wans: [ { '.name': 'wan', proto: 'dhcp', up: false }, { '.name': 'wwan', proto: 'dhcp', up: true } ] },
			expect: /Online through Wi-Fi \(wwan\)/ },
		{ name: 'PPPoE', snapshot: { uplink: { iface: { interface: 'wan', up: true }, kind: 'wan', proto: 'pppoe' },
			wans: [ { '.name': 'wan', proto: 'pppoe', up: true } ] },
			expect: /Online through PPPoE \(wan\)/ },
		{ name: 'LAN gateway', snapshot: { uplink: { iface: { interface: 'lan', up: true }, kind: 'lan', gateway: '192.168.1.1' },
			wans: [] },
			expect: /Online through the LAN gateway 192\.168\.1\.1/ }
	];
	for (const c of cases) {
		const h = makeHarness({ onboarding: { state: 'pending', step: null, mode: null, addons: [] },
			snapshot: c.snapshot, ifaces: c.ifaces });
		await h.run();
		assert.match(h.document.body.textContent, c.expect, c.name);
		assert.doesNotMatch(h.document.body.textContent, /Not online/, c.name);
	}
	const down = makeHarness({ onboarding: { state: 'pending', step: null, mode: null, addons: [] },
		snapshot: { uplink: null, wans: [ { '.name': 'wan', proto: 'dhcp', up: false } ] },
		ifaces: [ { interface: 'wan', up: false } ] });
	await down.run();
	assert.match(down.document.body.textContent, /Not online/);
	assert.match(down.document.body.textContent, /Configured but not connected \(dhcp\)/);
	assert.equal(down.link('Change internet settings').getAttribute('href'), '/admin/settings/internet');
});

test('blocked review never applies, shows the reason, and can be retried', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest' ] },
		reviewFn: (args) => ({ ok: false, ids: args.ids, operation: 'install',
			items: args.ids.map((id) => ({ id, name: id, action: 'unavailable', reason: 'Blocked by policy.' })),
			blockers: [ 'Blocked by policy.' ], warnings: [], can_apply: false, reason: 'Blocked by policy.' })
	});
	await h.run();
	await h.click('Continue');
	assert.match(h.document.body.textContent, /Blocked by policy/);
	assert.equal(h.byText('button', 'Install 1 item').length, 0);
	const before = h.calls.review.length;
	await h.click('Retry');
	assert.equal(h.calls.apply.length, 0);
	assert.ok(h.calls.review.length > before);
});

test('permission downgrade after install switches to the safe read-only view', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	let writable = true;
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest' ] },
		menuTree: { children: { admin: { children: { settings: { children: {
			onboarding: { get satisfied() { return writable; }, get readonly() { return !writable; } },
			wifi: { satisfied: true }, accesspoints: { satisfied: true }, profiles: { satisfied: true },
			protection: { satisfied: true }, internet: { satisfied: true }, management: { satisfied: true }, addons: { satisfied: true }
		} } } } } },
		applyFn: (args) => {
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			writable = false;
			return { ok: true, operation: 'install', ids: args.ids };
		}
	});
	await h.run();
	await h.click('Continue');
	await h.click('Install 1 item');
	assert.match(h.document.body.textContent, /Changing setup requires administrator write access/);
	assert.equal(h.byText('button', 'Open dashboard').length, 0);
});

test('review fixes: dependency order, Wi-Fi from the mode change, kept Log Storage, deselect, consumer-gated packages', async () => {
	const withStorage = () => {
		const inv = defaultInventory();
		inv.packages.push(
			{ id: 'storage', name: 'Log Storage', summary: 'Keep logs on a USB disk.', installed: false, available: true,
				state: 'available', action: 'install', dependencies: [], reason: null },
			{ id: 'cloud', name: 'Cloud History', summary: 'Back up history to cloud storage.', installed: false, available: true,
				state: 'available', action: 'install', dependencies: [ 'storage' ], reason: null }
		);
		return inv;
	};

	// Log Storage is installed before Cloud History even though Cloud History was picked first.
	const inv = withStorage();
	const order = makeHarness({ inventory: inv, onboarding: { state: 'in_progress', step: 3, mode: 'router', addons: [] },
		applyFn: (args) => {
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		} });
	await order.run();
	await order.toggle('Cloud History', true);
	assert.deepEqual(Array.from(order.view.addons), [ 'cloud', 'storage' ]);
	await order.click('Continue');
	await order.click('Install 2 items');
	assert.deepEqual(order.calls.apply.map((x) => x.ids[0]), [ 'storage', 'cloud' ]);

	// Switching to Router only keeps the Log Storage that Cloud History needs.
	const mode = makeHarness({ inventory: withStorage(), onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] } });
	await mode.run();
	await mode.toggle('Cloud History', true);
	await mode.click('Back');
	const router = mode.nodes().find((n) => n.matches('input[type=radio]') && n.value === 'router');
	router.checked = true;
	router.dispatchEvent(new mode.window.Event('change', { bubbles: true }));
	await flush();
	assert.ok(mode.view.addons.includes('cloud'));
	assert.ok(mode.view.addons.includes('storage'));

	// The add-on review includes Wi-Fi from the planned mode change, and Wi-Fi rows stay out of the add-on list.
	const wifi = makeHarness({ onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] },
		modeReviewFn: (m) => ({ ok: true, current: 'core', target: m, can_apply: true,
			items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: null } ],
			install_ids: [ 'wifi' ], remove_ids: [], blockers: [], warnings: [], reason: null }) });
	await wifi.run();
	await wifi.toggle('uSteer', true);
	await wifi.click('Continue');
	assert.deepEqual(wifi.calls.review.at(-1).ids, [ 'wifi', 'usteer' ]);
	assert.equal(wifi.view.plan.filter((it) => it.kind === 'addon' && it.id === 'wifi').length, 0);

	// A saved plugin that became unavailable can still be deselected.
	const gone = defaultInventory();
	gone.packages.find((x) => x.id === 'speedtest').available = false;
	gone.packages.find((x) => x.id === 'speedtest').reason = 'Not in this release.';
	const deselect = makeHarness({ inventory: gone, onboarding: { state: 'in_progress', step: 3, mode: 'router', addons: [] } });
	await deselect.run();
	deselect.view.addons = [ 'speedtest' ];
	deselect.view.draw();
	assert.equal(deselect.checkbox('Speed Test').disabled, false);
	await deselect.toggle('Speed Test', false);
	assert.deepEqual(Array.from(deselect.view.addons), []);

	// OpenWrt packages wait for an installed plugin that needs them, then install on retry.
	const finv = installedInventory([ 'wifi' ], 'single');
	let failSpeed = true;
	const feat = makeHarness({ inventory: finv, onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] },
		dependencies: { missing: { measurements: [ 'curl' ] } },
		featureReviewFn: (feature) => ({ ok: true, feature, can_apply: true, missing: [ 'curl' ], blockers: [], warnings: [], reason: null }),
		featureApplyFn: (feature) => ({ ok: true, feature, packages: [ 'curl' ] }),
		applyFn: (args) => {
			if (failSpeed) return { ok: false, error: 'package_manager_failed', reason: 'Could not install Speed Test.' };
			const p = finv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		} });
	await feat.run();
	await feat.toggle('Speed Test', true);
	await feat.click('Continue');
	await feat.click('Install 2 items');
	assert.deepEqual(feat.calls.feature_apply, []);
	failSpeed = false;
	await feat.click('Retry');
	assert.deepEqual(feat.calls.feature_apply, [ { feature: 'measurements', confirm: true } ]);
});

test('reviewed offline skip is honored even if the router comes back online', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	const h = makeHarness({ inventory: inv, onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] },
		applyFn: (args) => {
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		},
		dependencies: { missing: { measurements: [ 'curl' ] } },
		featureReviewFn: (feature) => ({ ok: true, feature, can_apply: true, missing: [ 'curl' ], blockers: [], warnings: [], reason: null }),
		featureApplyFn: (feature) => ({ ok: true, feature, packages: [ 'curl' ] }) });
	await h.run();
	await h.toggle('Speed Test', true);
	await h.click('Continue');
	const item = h.view.plan.find((it) => it.kind === 'feature');
	assert.ok(item);
	item.skippedOffline = true;
	await h.view.executePlan(h.view.plan);
	assert.deepEqual(h.calls.feature_apply, []);
});

const setField = (h, label, value) => {
	const el = h.document.querySelector(`[aria-label="${label}"]`);
	assert.ok(el, `missing field "${label}"`);
	el.value = value;
	el.dispatchEvent(new h.window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
};

test('connection step prefills router basics and saves nothing when unchanged', async () => {
	const h = makeHarness();
	await h.run();
	const host = h.document.querySelector('input[aria-label="Router name"]');
	const zone = h.document.querySelector('select[aria-label="Time zone"]');
	assert.equal(host.value, 'OpenWrt');
	assert.equal(zone.value, 'Asia/Kolkata');
	await h.click('Get started');
	assert.equal(h.calls.uciSaves.length, 0);
	assert.equal(h.calls.changesInit, 0);
	assert.equal(h.calls.changesApply.length, 0);
	assert.equal(h.calls.setPassword.length, 0);
	assert.equal(h.calls.saves.at(-1).step, 2);
});

test('changed router name and time zone are saved as system uci values', async () => {
	const h = makeHarness();
	await h.run();
	setField(h, 'Router name', 'HomeRouter');
	setField(h, 'Time zone', 'Europe/Berlin');
	await h.click('Get started');
	assert.equal(h.calls.uciSaves.length, 1);
	const saved = h.calls.uciSaves[0].system.system[0];
	assert.equal(saved.hostname, 'HomeRouter');
	assert.equal(saved.zonename, 'Europe/Berlin');
	assert.equal(saved.timezone, 'CET-1CEST,M3.5.0,M10.5.0/3');
	assert.equal(h.calls.changesInit, 1);
	assert.deepEqual(h.calls.changesApply, [ true ]);
	assert.equal(h.calls.saves.at(-1).step, 2);
});

test('invalid router name blocks continuing and shows an inline error', async () => {
	const h = makeHarness();
	await h.run();
	setField(h, 'Router name', '-bad-');
	await h.click('Get started');
	assert.equal(h.calls.uciSaves.length, 0);
	assert.equal(h.calls.saves.length, 0);
	assert.match(h.document.body.textContent, /Letters, digits and hyphens/);
	assert.ok(h.document.querySelector('input[aria-label="Router name"]'));
});

test('failed router basics save stays on connection step with the error', async () => {
	const h = makeHarness({ uciSaveFails: true });
	await h.run();
	setField(h, 'Router name', 'HomeRouter');
	await h.click('Get started');
	assert.match(h.document.body.textContent, /Could not save these settings/);
	assert.equal(h.document.querySelector('input[aria-label="Router name"]').value, 'HomeRouter');
	assert.equal(h.calls.saves.length, 0);
});

test('password mismatch blocks continuing and shows an inline error', async () => {
	const h = makeHarness();
	await h.run();
	setField(h, 'New password', 'secret123');
	setField(h, 'Confirm password', 'secret124');
	await h.click('Get started');
	assert.equal(h.calls.setPassword.length, 0);
	assert.equal(h.calls.saves.length, 0);
	assert.match(h.document.body.textContent, /The passwords do not match/);
});

test('successful password change calls setPassword once and never stores the password', async () => {
	const h = makeHarness({ noPassword: true });
	await h.run();
	assert.match(h.document.body.textContent, /has no administrator password/);
	setField(h, 'New password', 'newpass123');
	setField(h, 'Confirm password', 'newpass123');
	await h.click('Get started');
	assert.deepEqual(h.calls.setPassword, [ [ 'root', 'newpass123' ] ]);
	assert.equal(h.calls.uciSaves.length, 0);
	assert.equal(h.calls.saves.every((s) => !JSON.stringify(s).includes('newpass123')), true);
	assert.equal(h.document.getElementById('u-nopw'), null);
	assert.equal(h.calls.saves.at(-1).step, 2);
	assert.equal(h.view.pwForm.values().pw, '');
	assert.equal(h.view.pwForm.values().pw2, '');
});

test('hung job_status RPC still times out and reports the existing timeout message', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest' ] },
		jobPollMs: 2,
		jobTimeoutMs: 20,
		applyFn: () => ({ ok: true, accepted: true, job: { id: 'hung' } }),
		jobStatusFn: () => new Promise(() => {})
	});
	await h.run();
	await h.click('Continue');
	let timer;
	const result = await Promise.race([
		h.view.install().then(() => 'resolved'),
		new Promise((resolve) => { timer = setTimeout(() => resolve('hung'), 500); })
	]);
	clearTimeout(timer);
	assert.equal(result, 'resolved');
	assert.match(h.document.body.textContent, /still running|Reload this page/);
	assert.equal(h.view.applying, false);
});

test('old 9-step saved progress resumes safely with and without pending installs', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	for (const step of [ 5, 6, 7, 8, 9 ]) {
		const pending = makeHarness({
			inventory: inv,
			onboarding: { state: 'in_progress', step, mode: 'single', addons: [ 'speedtest' ] }
		});
		await pending.run();
		assert.equal(pending.view.step, 4, `step ${step} with pending installs should resume at review`);
	}
	const expected = { 5: 5, 6: 5, 7: 7, 8: 7, 9: 7 };
	for (const step of [ 5, 6, 7, 8, 9 ]) {
		const settled = makeHarness({
			inventory: inv,
			onboarding: { state: 'in_progress', step, mode: 'single', addons: [] }
		});
		await settled.run();
		assert.equal(settled.view.step, expected[step], `step ${step} without pending installs`);
	}
});

test('password failure stages nothing and retry saves and applies hostname once', async () => {
	const h = makeHarness({ noPassword: true, passwordFails: true });
	await h.run();
	setField(h, 'Router name', 'HomeRouter');
	setField(h, 'New password', 'newpass123');
	setField(h, 'Confirm password', 'newpass123');
	await h.click('Get started');
	assert.match(h.document.body.textContent, /The password could not be set/);
	assert.equal(h.calls.uciSaves.length, 0);
	assert.equal(h.calls.changesInit, 0);
	assert.equal(h.calls.changesApply.length, 0);
	assert.equal(h.document.querySelector('input[aria-label="Router name"]').value, 'HomeRouter');
	h.env.set.setPassword = async (user, pw) => { h.calls.setPassword.push([ user, pw ]); return true; };
	setField(h, 'New password', 'newpass123');
	setField(h, 'Confirm password', 'newpass123');
	await h.click('Get started');
	assert.equal(h.calls.uciSaves.length, 1);
	assert.equal(h.calls.uciSaves[0].system.system[0].hostname, 'HomeRouter');
	assert.equal(h.calls.changesInit, 1);
	assert.deepEqual(h.calls.changesApply, [ true ]);
	assert.equal(h.calls.saves.at(-1).step, 2);
});

test('uci.save failure retries the staged hostname save and apply', async () => {
	const h = makeHarness({ uciSaveFails: true });
	await h.run();
	setField(h, 'Router name', 'HomeRouter');
	await h.click('Get started');
	assert.match(h.document.body.textContent, /Could not save these settings/);
	assert.equal(h.view.step, 1);
	const failedSaves = h.calls.uciSaves.length;
	let retrySaves = 0;
	h.uci.save = async () => { retrySaves++; h.calls.uciSaves.push('retry'); };
	await h.click('Get started');
	assert.equal(retrySaves, 1);
	assert.equal(h.calls.uciSaves.length, failedSaves + 1);
	assert.equal(h.calls.changesInit, 1);
	assert.deepEqual(h.calls.changesApply, [ true ]);
	assert.equal(h.calls.saves.at(-1).step, 2);
});

test('review with empty items does not claim nothing to install while missing plugins exist', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest' ] },
		reviewFn: () => ({ ok: true, can_apply: true, items: [], blockers: [], warnings: [] })
	});
	await h.run();
	await h.click('Continue');
	assert.doesNotMatch(h.document.body.textContent, /Nothing new needs to be installed/);
	assert.match(h.document.body.textContent, /Speed Test/);
	assert.ok(h.byText('button', 'Install 1 item')[0]);
});

test('failed snapshot shows unknown connection instead of offline', async () => {
	const h = makeHarness({
		onboarding: { state: 'pending', step: null, mode: null, addons: [] },
		snapshotFn: () => { throw new Error('rpc failed'); }
	});
	await h.run();
	assert.match(h.document.body.textContent, /Could not check the Internet connection\./);
	assert.doesNotMatch(h.document.body.textContent, /Not online/);
	assert.doesNotMatch(h.document.body.textContent, /The router is not online/);
	assert.equal(h.document.querySelector('.u-chip.bad'), null);
	await h.click('Get started');
	await h.click('Continue');
	assert.doesNotMatch(h.document.body.textContent, /router is offline|router is not online/i);
});

test('passwordless warning renders at the top of the step before router fields', async () => {
	const h = makeHarness({ noPassword: true });
	await h.run();
	const body = h.document.querySelector('.u-wiz-body');
	const warning = body.firstElementChild;
	assert.ok(warning);
	assert.match(warning.textContent, /has no administrator password yet/);
	const nodes = h.nodes();
	assert.ok(nodes.indexOf(warning) < nodes.indexOf(h.document.querySelector('input[aria-label="Router name"]')));
	assert.ok(nodes.indexOf(warning) < nodes.indexOf(h.document.querySelector('select[aria-label="Time zone"]')));
});

test('failed install uses a subtitle that matches the result', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest' ] },
		applyFn: () => ({ ok: false, error: 'failed', reason: 'Install failed.' })
	});
	await h.run();
	await h.click('Continue');
	await h.click('Install 1 item');
	assert.match(h.document.body.textContent, /Some items were not installed\. Retry them or continue\./);
	assert.doesNotMatch(h.document.body.textContent, /Nothing is installed or changed until you confirm/);
});

test('online connection has no default-state badge but offline keeps its badge', async () => {
	const up = makeHarness();
	await up.run();
	assert.match(up.document.body.textContent, /Online through WAN/);
	assert.equal(up.byText('.u-chip', 'Online').length, 0);
	const down = makeHarness({
		onboarding: { state: 'pending', step: null, mode: null, addons: [] },
		snapshot: { uplink: null, wans: [ { '.name': 'wan', proto: 'dhcp', up: false } ] },
		ifaces: [ { interface: 'wan', up: false } ]
	});
	await down.run();
	assert.equal(down.byText('.u-chip', 'Not online').length, 1);
});

test('dead body.u-wizard CSS rules are removed', () => {
	const setCss = fs.readFileSync(require.resolve('../overlay/www/luci-static/resources/cortex/set.css'), 'utf8');
	const cascadeCss = fs.readFileSync(require.resolve('../overlay/www/luci-static/easywrt/cascade.css'), 'utf8');
	assert.doesNotMatch(setCss, /body\.u-wizard\b/);
	assert.doesNotMatch(cascadeCss, /body\.u-wizard\b/);
});

test('plugin rows render their notes as text, never as [object ...]', async () => {
	const h = makeHarness({ onboarding: { state: 'in_progress', step: 3, mode: 'router', addons: [] },
		dependencies: { missing: { measurements: [ 'curl' ] } } });
	await h.run();
	assert.match(h.plugin('Speed Test').textContent, /OpenWrt packages will be downloaded: curl\./);
	assert.doesNotMatch(h.document.body.textContent, /\[object /);
});

test('a few failed job status calls during the end-of-job rpcd reload do not fail the install', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	let calls = 0;
	const h = makeHarness({ inventory: inv, onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] }, jobPollMs: 1,
		applyFn: () => ({ ok: true, accepted: true, job: { id: 'job-1' } }),
		jobStatusFn: (id) => {
			if (++calls <= 3) throw new Error('Not found');
			const p = inv.packages.find((x) => x.id === 'speedtest');
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, done: true, job: { id } };
		} });
	await h.run();
	await h.toggle('Speed Test', true);
	await h.click('Continue');
	await h.click('Install 1 item');
	for (let i = 0; i < 20 && !/Installation finished/.test(h.document.body.textContent); i++) await flush();
	assert.equal(calls, 4);
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.doesNotMatch(h.document.body.textContent, /Could not check the installation progress/);
});

test('missing OpenWrt packages of installed plugins are offered, can be unticked, and install after review', async () => {
	const inv = installedInventory([ 'wifi', 'speedtest', 'adguard' ], 'single');
	const deps = { missing: { measurements: [ 'curl' ], protection_pairing: [ 'python3-light', 'python3-bcrypt' ], activity: [ 'nlbwmon' ] } };
	const h = makeHarness({ inventory: inv, onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] }, dependencies: deps,
		featureReviewFn: (feature) => ({ ok: true, feature, can_apply: true, missing: deps.missing[feature], blockers: [], warnings: [], reason: null }),
		featureApplyFn: (feature) => ({ ok: true, feature, packages: deps.missing[feature] }) });
	await h.run();
	const text = h.document.body.textContent;
	assert.match(text, /Missing OpenWrt packages/);
	assert.match(text, /Speed tests and latency/);
	assert.match(text, /Needed by Speed Test: curl\./);
	assert.match(text, /AdGuard Home router sign-in packages/);
	assert.match(text, /Needed by AdGuard Home: python3-light, python3-bcrypt\./);
	/* Traffic is not installed, so its packages are not offered here */
	assert.doesNotMatch(text, /Traffic accounting/);
	const box = (f) => h.document.querySelector(`input[data-feature="${f}"]`);
	assert.equal(box('measurements').checked, true);
	box('protection_pairing').checked = false;
	box('protection_pairing').dispatchEvent(new h.window.Event('change', { bubbles: true }));
	await flush();
	await h.click('Continue');
	await h.click('Install 1 item');
	assert.deepEqual(h.calls.feature_apply, [ { feature: 'measurements', confirm: true } ]);
});

test('no missing-packages section when every installed plugin has its packages, or offline shows them disabled', async () => {
	const inv = installedInventory([ 'wifi', 'speedtest' ], 'single');
	const ok = makeHarness({ inventory: inv, onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] },
		dependencies: { missing: { measurements: [] } } });
	await ok.run();
	assert.doesNotMatch(ok.document.body.textContent, /Missing OpenWrt packages/);
	const offInv = installedInventory([ 'wifi', 'speedtest' ], 'single');
	offInv.capabilities.offline = true;
	const off = makeHarness({ inventory: offInv, onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] },
		dependencies: { missing: { measurements: [ 'curl' ] } } });
	await off.run();
	assert.match(off.document.body.textContent, /can be installed when the router is online/);
	assert.equal(off.document.querySelector('input[data-feature="measurements"]').disabled, true);
	assert.equal(off.view.featureIds().length, 0);
	/* a newly selected AdGuard Home also brings its router sign-in packages */
	const ag = makeHarness({ onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'adguard' ] } });
	await ag.run();
	assert.ok(ag.view.featureIds().includes('protection_pairing'), ag.view.featureIds().join());
});

test('Configure Wi-Fi shows after a mode install even when the menu lags behind the rpcd reload', async () => {
	/* BUG-A12-1: the first menu loads after the job still lack the new Wi-Fi page */
	const inv = defaultInventory();
	let installed = false, loadsAfter = 0;
	const base = { onboarding: { satisfied: true }, internet: { satisfied: true }, management: { satisfied: true }, addons: { satisfied: true } };
	const opts = { inventory: inv, jobPollMs: 1, onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] },
		modeReviewFn: (mode) => ({ ok: true, current: 'core', target: mode, can_apply: true,
			items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: null } ], install_ids: [ 'wifi' ], remove_ids: [], blockers: [], warnings: [], reason: null }),
		modeApplyFn: (mode) => {
			inv.mode = mode;
			const p = inv.packages.find((x) => x.id === 'wifi');
			p.installed = true; p.action = 'open'; p.state = 'installed';
			installed = true;
			return { ok: true };
		} };
	Object.defineProperty(opts, 'menuTree', { get() {
		const ready = installed && ++loadsAfter > 3;
		return { children: { admin: { children: { settings: { children: ready ? { ...base, wifi: { satisfied: true } } : base } } } } };
	} });
	const h = makeHarness(opts);
	await h.run();
	await h.click('Continue');
	await h.click('Install 1 item');
	for (let i = 0; i < 40 && !/Installation finished/.test(h.document.body.textContent); i++) await flush();
	for (let i = 0; i < 20 && !h.stepLabels().includes('Configure Wi-Fi'); i++) await flush();
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.ok(h.stepLabels().includes('Configure Wi-Fi'), h.stepLabels().join());
});

test('QA2 fixes: retry through the rpcd reload, plain session message, Wi-Fi step after a mode install, stale tab', async () => {
	/* BUG-A2-3: the add-on call right after the mode job fails while rpcd reloads, then works */
	const inv = defaultInventory();
	let applyCalls = 0;
	const menu = { children: { admin: { children: { settings: { children: {
		onboarding: { satisfied: true }, internet: { satisfied: true }, management: { satisfied: true }, addons: { satisfied: true } } } } } } };
	const h = makeHarness({ inventory: inv, menuTree: menu, jobPollMs: 1, onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] },
		modeReviewFn: (mode) => ({ ok: true, current: 'core', target: mode, can_apply: true,
			items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: null } ], install_ids: [ 'wifi' ], remove_ids: [], blockers: [], warnings: [], reason: null }),
		modeApplyFn: (mode) => {
			inv.mode = mode;
			const p = inv.packages.find((x) => x.id === 'wifi');
			p.installed = true; p.action = 'open'; p.state = 'installed';
			menu.children.admin.children.settings.children.wifi = { satisfied: true };
			return { ok: true };
		},
		applyFn: (args) => {
			if (++applyCalls <= 2) throw new Error('Object not found');
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		} });
	await h.run();
	await h.toggle('Speed Test', true);
	await h.click('Continue');
	await h.click('Install 2 items');
	for (let i = 0; i < 20 && !/Installation finished/.test(h.document.body.textContent); i++) await flush();
	assert.equal(applyCalls, 3);
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.doesNotMatch(h.document.body.textContent, /Object not found/);
	/* BUG-A2-2: the Wi-Fi page became reachable, so Configure Wi-Fi is the next step without a reload */
	assert.ok(h.stepLabels().includes('Configure Wi-Fi'), h.stepLabels().join());

	/* BUG-A2-1: a session error is explained in plain words, never as a raw error */
	const s = makeHarness({ inventory: installedInventory([ 'wifi' ], 'single'), onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] },
		applyFn: () => { throw new Error('Login session is expired\n    at RPC.handleCallReply (rpc.js:1:1)'); } });
	await s.run();
	await s.toggle('Speed Test', true);
	await s.click('Continue');
	await s.click('Install 1 item');
	assert.match(s.document.body.textContent, /Your login expired\. Reload the page and sign in again/);
	assert.doesNotMatch(s.document.body.textContent, /handleCallReply/);

	/* BUG-A2-4: setup finished in another tab is not reopened by this one */
	const t = makeHarness({ inventory: installedInventory([ 'wifi' ], 'single'), onboarding: { state: 'in_progress', step: 2, mode: 'single', addons: [] } });
	await t.run();
	t.calls.saves.length = 0;
	/* the other tab completes setup */
	await t.view.saveOnboarding({ state: 'complete' });
	t.view.state = 'in_progress';
	t.calls.saves.length = 0;
	await t.view.advance();
	await flush();
	assert.equal(t.calls.saves.length, 0);
	assert.equal(t.onboarding.state, 'complete');
	assert.match(t.document.body.textContent, /Setup was finished in another tab or window/);
});


test('blocked review reason survives the Wi-Fi step and shows on Done', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest' ] },
		reviewFn: (args) => ({ ok: false, ids: args.ids, operation: 'install',
			items: args.ids.map((id) => ({ id, name: id, action: 'unavailable', reason: 'Blocked by policy.' })),
			blockers: [ 'Blocked by policy.' ], warnings: [], can_apply: false, reason: 'Blocked by policy.' })
	});
	await h.run();
	await h.click('Continue');
	await h.click('Continue');
	assert.ok(h.stepLabels().includes('Configure Wi-Fi'));
	await h.click('Keep current Wi-Fi');
	assert.match(h.document.body.textContent, /Nothing was installed: Blocked by policy/);
});

test('a failed review check explains why nothing was installed on Done', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	const h = makeHarness({
		inventory: inv,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest' ] },
		reviewFn: () => { throw new Error('Object not found'); }
	});
	await h.run();
	await h.click('Continue');
	assert.match(h.document.body.textContent, /Could not check what will be installed/);
	await h.click('Continue');
	await h.click('Keep current Wi-Fi');
	assert.match(h.document.body.textContent, /Nothing was installed: Could not check what will be installed/);
});

test('staged system changes from an earlier run are applied when Get started is pressed with unchanged fields', async () => {
	const h = makeHarness({ uciChanges: { system: [ { '.name': 'system', hostname: 'Staged' } ] } });
	await h.run();
	await h.click('Get started');
	assert.equal(h.calls.uciSaves.length, 0);
	assert.equal(h.calls.changesInit, 1);
	assert.deepEqual(h.calls.changesApply, [ true ]);
	assert.equal(h.view.step, 2);
});

test('a failed progress save still applies staged router basics on retry', async () => {
	let failSave = true;
	const h = makeHarness({
		saveFn: (args, save) => {
			if (failSave) { failSave = false; return { ok: false, error: 'save' }; }
			return save();
		}
	});
	await h.run();
	setField(h, 'Router name', 'HomeRouter');
	await h.click('Get started');
	assert.equal(h.calls.uciSaves.length, 1);
	assert.equal(h.calls.changesInit, 0);
	assert.equal(h.calls.changesApply.length, 0);
	assert.equal(h.view.step, 1);
	await h.click('Get started');
	assert.equal(h.calls.uciSaves.length, 1);
	assert.equal(h.calls.changesInit, 1);
	assert.deepEqual(h.calls.changesApply, [ true ]);
	assert.equal(h.calls.saves.at(-1).step, 2);
	assert.equal(h.view.step, 2);
});

test('a transient menu miss after install does not make setup read-only, and a later check clears it', async () => {
	const inv = installedInventory([ 'wifi' ], 'single');
	let installed = false, misses = 0;
	const opts = {
		inventory: inv,
		jobPollMs: 1,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest' ] },
		applyFn: (args) => {
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			installed = true;
			return { ok: true, operation: 'install', ids: args.ids };
		}
	};
	Object.defineProperty(opts, 'menuTree', { get() {
		const satisfied = !installed || ++misses > 2;
		return { children: { admin: { children: { settings: { children: {
			onboarding: { satisfied }, wifi: { satisfied: true }, internet: { satisfied: true },
			management: { satisfied: true }, addons: { satisfied: true }
		} } } } } };
	} });
	const h = makeHarness(opts);
	await h.run();
	await h.click('Continue');
	await h.click('Install 1 item');
	for (let i = 0; i < 40 && !/Installation finished/.test(h.document.body.textContent); i++) await flush();
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.doesNotMatch(h.document.body.textContent, /Changing setup requires administrator write access/);
	assert.equal(h.view.readOnly, false);
	assert.ok(h.stepLabels().includes('Configure Wi-Fi'));

	let writable = false;
	const menu = { children: { admin: { children: { settings: { children: {
		onboarding: { get satisfied() { return writable; } },
		wifi: { satisfied: true }, internet: { satisfied: true }, management: { satisfied: true }, addons: { satisfied: true }
	} } } } } };
	const g = makeHarness({ menuTree: menu, jobPollMs: 1 });
	await g.run();
	assert.equal(g.view.readOnly, true);
	writable = true;
	await g.view.refreshPermissions(2);
	assert.equal(g.view.readOnly, false);
	g.view.draw();
	assert.doesNotMatch(g.document.body.textContent, /Changing setup requires administrator write access/);
});

test('a menu miss during install does not switch setup to read-only', async () => {
	let unsatisfied = false;
	const opts = { jobPollMs: 1 };
	Object.defineProperty(opts, 'menuTree', { get() {
		return { children: { admin: { children: { settings: { children: {
			onboarding: { satisfied: !unsatisfied }, wifi: { satisfied: true }, internet: { satisfied: true },
			management: { satisfied: true }, addons: { satisfied: true }
		} } } } } };
	} });
	const h = makeHarness(opts);
	await h.run();
	unsatisfied = true;
	h.view.applying = true;
	await h.view.refreshPermissions(1);
	assert.equal(h.view.readOnly, false);
	assert.doesNotMatch(h.document.body.textContent, /Changing setup requires administrator write access/);
});

test('a mode install retries inventory refresh before showing Configure Wi-Fi and reports a lasting failure', async () => {
	const inv = defaultInventory();
	let installed = false, fails = 0;
	const h = makeHarness({
		inventory: inv,
		jobPollMs: 1,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] },
		modeReviewFn: (mode) => ({ ok: true, current: 'core', target: mode, can_apply: true,
			items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: null } ],
			install_ids: [ 'wifi' ], remove_ids: [], blockers: [], warnings: [], reason: null }),
		inventoryFn: (current) => {
			if (installed && ++fails <= 2) throw new Error('Object not found');
			return current;
		},
		modeApplyFn: (mode) => {
			inv.mode = mode;
			const p = inv.packages.find((x) => x.id === 'wifi');
			p.installed = true; p.action = 'open'; p.state = 'installed';
			installed = true;
			return { ok: true };
		}
	});
	await h.run();
	await h.click('Continue');
	await h.click('Install 1 item');
	for (let i = 0; i < 40 && !/Installation finished/.test(h.document.body.textContent); i++) await flush();
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.ok(h.stepLabels().includes('Configure Wi-Fi'), h.stepLabels().join());

	const inv2 = defaultInventory();
	let installed2 = false;
	const bad = makeHarness({
		inventory: inv2,
		jobPollMs: 1,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [] },
		modeReviewFn: (mode) => ({ ok: true, current: 'core', target: mode, can_apply: true,
			items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: null } ],
			install_ids: [ 'wifi' ], remove_ids: [], blockers: [], warnings: [], reason: null }),
		inventoryFn: (current) => {
			if (installed2) throw new Error('Object not found');
			return current;
		},
		modeApplyFn: (mode) => {
			inv2.mode = mode;
			const p = inv2.packages.find((x) => x.id === 'wifi');
			p.installed = true; p.action = 'open'; p.state = 'installed';
			installed2 = true;
			return { ok: true };
		}
	});
	await bad.run();
	await bad.click('Continue');
	await bad.click('Install 1 item');
	for (let i = 0; i < 40 && !/Installation failed/.test(bad.document.body.textContent); i++) await flush();
	assert.match(bad.document.body.textContent, /did not report the new setup state/);
});

test('retry after a timeout refreshes inventory and treats a mode no_change as finished', async () => {
	const inv = installedInventory([], 'core');
	const h = makeHarness({
		inventory: inv,
		jobPollMs: 1,
		jobTimeoutMs: 10,
		onboarding: { state: 'in_progress', step: 3, mode: 'single', addons: [ 'speedtest' ] },
		modeReviewFn: (mode) => ({ ok: true, current: 'core', target: mode, can_apply: true,
			items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: null } ],
			install_ids: [ 'wifi' ], remove_ids: [], blockers: [], warnings: [], reason: null }),
		modeApplyFn: () => {
			return h.calls.mode_apply.length === 1
				? { ok: true, accepted: true, job: { id: 'mode-1' } }
				: { ok: false, error: 'no_change', reason: 'Already in single mode.' };
		},
		applyFn: (args) => {
			if (h.calls.apply.length === 1) return { ok: true, accepted: true, job: { id: 'addon-1' } };
			const p = inv.packages.find((x) => x.id === args.ids[0]);
			p.installed = true; p.action = 'open'; p.state = 'installed';
			return { ok: true, operation: 'install', ids: args.ids };
		},
		jobStatusFn: () => ({ ok: true, done: false, job: { id: 'pending' } })
	});
	await h.run();
	await h.click('Continue');
	await h.click('Install 2 items');
	for (let i = 0; i < 60 && !/Installation failed/.test(h.document.body.textContent); i++) await flush();
	assert.equal(h.calls.mode_apply.length, 1);
	assert.equal(h.calls.apply.length, 1);
	/* the router jobs finish after the poll timed out */
	const wifi = inv.packages.find((x) => x.id === 'wifi');
	wifi.installed = true; wifi.action = 'open'; wifi.state = 'installed';
	const speed = inv.packages.find((x) => x.id === 'speedtest');
	speed.installed = true; speed.action = 'open'; speed.state = 'installed';
	inv.mode = 'single';
	await h.click('Retry');
	for (let i = 0; i < 60 && !/Installation finished/.test(h.document.body.textContent); i++) await flush();
	assert.equal(h.calls.mode_apply.length, 2);
	assert.equal(h.calls.apply.length, 1);
	assert.match(h.document.body.textContent, /Installation finished/);
	assert.equal(h.view.applyResult.ok, true);
});

test('Guided setup menu route is hidden and welcome heading matches', async () => {
	const menu = JSON.parse(fs.readFileSync(require.resolve('../overlay/usr/share/luci/menu.d/easywrt-manage.json'), 'utf8'));
	assert.equal('title' in menu['admin/settings/onboarding'], false);
	const h = makeHarness();
	await h.run();
	assert.match(h.document.body.textContent, /Welcome to Guided setup/);
	assert.equal(h.byText('.u-wiz-head h2', 'Welcome to Guided setup').length, 1);
});

test('narrow-screen step list and skip control stay visible', () => {
	assert.match(onboardingSource, /\.u-wiz-side\{display:block/);
	assert.match(onboardingSource, /\.u-wiz-prog button\.u-wiz-skip-sm\{min-height:40px/);
	const h = makeHarness();
	assert.ok(h);
});

test('Multi AP selected shows Single AP as hardware default, not recommended', async () => {
	const inv = installedInventory([ 'wifi', 'multiap' ], 'multiap');
	const h = makeHarness({ onboarding: { state: 'none', step: null, mode: null, addons: [] }, inventory: inv });
	await h.run();
	await h.click('Get started');
	const checked = h.nodes().find((n) => n.matches('input[type=radio]:checked'));
	assert.equal(checked.value, 'multiap');
	const single = h.nodes().find((n) => n.matches('input[type=radio][value=single]'));
	const label = single.closest('label').textContent;
	assert.match(label, /Hardware default/);
	assert.doesNotMatch(label, /Recommended for this router/);
});

test('Add-ons summary distinguishes required items and hides package names', async () => {
	const h = makeHarness({
		onboarding: { state: 'in_progress', step: 4, mode: 'single', addons: [] },
		reviewFn: () => ({ ok: true, ids: [], items: [], blockers: [ 'Install easywrt-wifi first.' ], warnings: [], can_apply: false, reason: null })
	});
	await h.run();
	const text = h.document.body.textContent;
	assert.match(text, /No optional add-ons selected\./);
	assert.match(text, /Required for Single AP: Wi-Fi controls\./);
	assert.doesNotMatch(text, /No add-ons selected/);
	assert.doesNotMatch(text, /easywrt-/);
});
