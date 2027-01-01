// NODE_PATH=.work/tests/node_modules node --test tests/addons-ui.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const source = fs.readFileSync('overlay/www/luci-static/resources/view/cortex/set/addons.js', 'utf8');
const setSource = fs.readFileSync('overlay/www/luci-static/resources/cortex/set.js', 'utf8');
const tick = () => new Promise(setImmediate);

if (!String.prototype.format)
	String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

const baseCaps = { package_manager: true, manager: 'apk', install: true, reason: '', writable: true, free_kb: 4096, tmp_kb: 2048, offline: false };

function fixture(packages, caps = {}) {
	return { mode: 'core', capabilities: { ...baseCaps, ...caps }, packages };
}

async function mount(handlers = {}, inventoryResult, options = {}) {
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
				calls.push([method, ...args]);
				if (handlers[method]) return handlers[method](...args);
				if (method === 'inventory') return inventoryResult !== undefined ? inventoryResult : fixture([]);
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
		for (const child of [children].flat(Infinity)) {
			if (child == null || child === false) continue;
			if (typeof child === 'string' || typeof child === 'number') el.append(String(child));
			else el.append(child);
		}
		return el;
	}
	const ui = {
		menu: { load: async () => ({ children: { admin: { children: { settings: { children: {
			addons: { satisfied: options.menuSatisfied !== false, readonly: options.readOnly === true }
		} } } } } }), flushCache() { menuFlushes.push(1); } },
		showModal(title, children) {
			const host = document.createElement('div');
			host.id = 'test-modal';
			host.className = 'modal';
			const heading = document.createElement('h4');
			heading.textContent = title;
			host.append(heading, ...[children].flat(Infinity));
			document.body.classList.add('modal-overlay-active');
			document.body.append(host);
		},
		hideModal() {
			document.body.classList.remove('modal-overlay-active');
			document.getElementById('test-modal')?.remove();
		}
	};
	const injectedWindow = {
		location: { reload: () => reloads.push(1) },
		sessionStorage: window.sessionStorage,
		setTimeout: (fn) => setImmediate(fn),
		clearTimeout: () => {}
	};
	const shared = window.Function('baseclass', 'dom', 'uci', 'ui', 'rpc', 'data', 'document', '_', 'E', setSource)(
		{ extend: (x) => x }, {}, {}, ui, { declare: () => async () => ({}) }, {}, document, (s) => s, E);
	const featureinstall = options.featureinstall || {
		reviewInstall: async (feature, label) => { calls.push(['reviewInstall', feature, label]); return { ok: false }; }
	};
	const view = window.Function('view', 'rpc', 'set', 'data', 'ui', 'E', '_', 'L', 'document', 'window', 'requestAnimationFrame', 'featureinstall', source)(
		{ extend: (x) => x }, rpc, { useStyles: async () => {}, modalKeys: shared.modalKeys },
		{ icon: () => document.createElement('span'), loadCss: async () => {} },
		ui, E, (s) => s, { url: (...parts) => '/luci/' + parts.join('/') },
		document, injectedWindow, (fn) => window.queueMicrotask(fn), featureinstall
	);
	const result = await view.load();
	const root = view.render(result);
	document.body.append(root);
	await tick();
	return { window, document, view, calls, root, menuFlushes, reloads, injectedWindow };
}

const button = (scope, text) => [...scope.querySelectorAll('button')].find((b) => b.textContent.includes(text));
const filter = (scope, id) => scope.querySelector(`[data-filter="${id}"]`);

const packages = () => [
	{ id: 'speed', name: 'Speed Test', summary: 'Measure download and upload speed.', installed: true, available: true, state: 'installed',
		version: '1.2.0', action: 'open', route: 'admin/settings/internet#speedtest', can_remove: true },
	{ id: 'adguard', name: 'AdGuard Home', summary: 'Block ads and trackers.', installed: true, available: true, state: 'installed',
		version: '2.0.0', action: 'setup', route: 'admin/settings/protection' },
	{ id: 'usteer', name: 'uSteer', summary: 'Keep devices on the best access point.', installed: true, available: true, state: 'installed',
		version: '1.1.0-r19', update_available: true, action: 'open', route: 'admin/settings/profiles' },
	{ id: 'newtool', name: 'New Tool', summary: 'An optional extra.', installed: false, available: true, state: 'available',
		version: '0.1', action: 'install' },
	{ id: 'noradio', name: 'Radio Tool', summary: 'Needs a radio.', installed: false, available: false, state: 'unavailable',
		action: 'unavailable', reason: 'No Wi-Fi radios on this router' }
];

test('renders only live inventory from easywrt.addons, never hardcoded demo entries', async () => {
	const { document, calls } = await mount({ inventory: async () => fixture([
		{ id: 'field-tool', name: 'Field Tool', summary: 'Only from RPC.', installed: true, available: true,
			state: 'installed', version: '9.9', action: 'open', route: 'admin/settings/field' }
	]) });
	assert.deepEqual(calls[0], ['inventory']);
	assert.match(document.body.textContent, /Field Tool/);
	assert.match(document.body.textContent, /Only from RPC\./);
	assert.doesNotMatch(document.body.textContent, /Speed Test|AdGuard Home|uSteer/);
	assert.doesNotMatch(source, /Speed Test|AdGuard Home|uSteer/);
});

test('filters show real counts and list the matching entries', async () => {
	const { document, root, window } = await mount({}, fixture(packages()));
	const texts = (id) => [...filter(root, id).querySelectorAll('span')].map((s) => s.textContent);
	assert.deepEqual(texts('installed'), ['Installed', '3']);
	assert.deepEqual(texts('available'), ['Available', '2']);
	assert.deepEqual(texts('updates'), ['Updates', '1']);
	assert.equal(filter(root, 'installed').getAttribute('aria-pressed'), 'true');
	assert.equal(root.querySelectorAll('.ew-addon').length, 3);

	filter(root, 'available').click();
	assert.equal(filter(root, 'available').getAttribute('aria-pressed'), 'true');
	assert.equal(document.activeElement, filter(root, 'available'));
	let names = [...root.querySelectorAll('.ew-addon strong')].map((n) => n.textContent);
	assert.deepEqual(names, ['New Tool', 'Radio Tool']);

	filter(root, 'updates').click();
	names = [...root.querySelectorAll('.ew-addon strong')].map((n) => n.textContent);
	assert.deepEqual(names, ['uSteer']);
	assert.match(root.textContent, /1\.1\.0-r19/);
	assert.match(root.textContent, /Updating add-ons is unavailable on this router/);
	assert.equal(button(root.querySelector('.ew-addon'), 'Update'), undefined);

	filter(root, 'installed').click();
	assert.equal(root.querySelectorAll('.ew-addon').length, 3);
});

test('installed entries link to Open and Set up routes and keep hash fragments', async () => {
	const { root, document } = await mount({}, fixture(packages()));
	const open = root.querySelector('a[data-action="open"]');
	const setup = root.querySelector('a[data-action="setup"]');
	assert.equal(open.textContent, 'Open');
	assert.equal(open.getAttribute('href'), '/luci/admin/settings/internet#speedtest');
	assert.equal(setup.textContent, 'Set up');
	assert.equal(setup.getAttribute('href'), '/luci/admin/settings/protection');
	assert.ok(open.href.includes('/luci/admin/settings/internet#speedtest'));
});

test('installed Admins add-on Open button reaches admin/admins', async () => {
	const { root } = await mount({}, fixture([
		{ id: 'admins', name: 'Admins', summary: 'Manage administrators.', installed: true, available: true,
			state: 'installed', version: '1.1.0', action: 'open', route: 'admin/admins', can_remove: true }
	]));
	const open = root.querySelector('[data-addon="admins"] a[data-action="open"]');
	assert.ok(open);
	assert.equal(open.textContent, 'Open');
	assert.equal(open.getAttribute('href'), '/luci/admin/admins');
});

test('unavailable entries show the router reason and no fake install action', async () => {
	const { root } = await mount({}, fixture(packages()));
	filter(root, 'available').click();
	const radio = root.querySelector('[data-addon="noradio"]');
	assert.ok(radio);
	assert.match(radio.textContent, /Unavailable · No Wi-Fi radios on this router/);
	assert.equal(radio.querySelector('button'), null);
	const newTool = root.querySelector('[data-addon="newtool"]');
	assert.match(newTool.textContent, /Not installed · 0\.1 · Ready to install/);
	assert.ok(button(newTool, 'Install'));
});

test('review shows blockers, warnings and combined requirements before confirmation', async () => {
	let reviewArgs;
	const { root, document, calls } = await mount({
		review: async (...args) => {
			reviewArgs = args;
			return {
				ok: true, ids: ['newtool'],
				items: [
					{ id: 'newtool', name: 'New Tool', action: 'install', reason: 'EasyWRT panel integration' },
					{ id: 'newtool-helper', name: 'newtool-helper', action: 'install', reason: 'Command line helper' }
				],
				blockers: ['Not enough free space on the router.'],
				warnings: ['The service will restart after installation.'],
				can_apply: false,
				reason: 'Verified package metadata is not available.'
			};
		}
	}, fixture(packages()));
	filter(root, 'available').click();
	button(root.querySelector('[data-addon="newtool"]'), 'Install').click();
	await tick();
	assert.equal(JSON.stringify(calls.at(-1)), JSON.stringify(['review', ['newtool'], 'install']));
	assert.equal(JSON.stringify(reviewArgs), JSON.stringify([['newtool'], 'install']));
	const modal = document.getElementById('test-modal');
	assert.ok(modal);
	assert.match(modal.textContent, /Review install/);
	assert.match(modal.textContent, /New Tool · EasyWRT add-on/);
	assert.match(modal.textContent, /Packages to install/);
	assert.match(modal.textContent, /EasyWRT panel integration/);
	assert.match(modal.textContent, /newtool-helper/);
	assert.match(modal.textContent, /Blockers/);
	assert.match(modal.textContent, /Not enough free space on the router\./);
	assert.match(modal.textContent, /Warnings/);
	assert.match(modal.textContent, /The service will restart after installation\./);
	assert.match(modal.textContent, /Requirements/);
	assert.doesNotMatch(modal.textContent, /Package manager:/);
	assert.match(modal.textContent, /4\.0 MB free on flash/);
	assert.match(modal.textContent, /2\.0 MB free in temporary storage/);
	assert.match(modal.textContent, /Verified package metadata is not available\./);
	const confirm = button(modal, 'Install New Tool');
	assert.ok(confirm);
	assert.equal(confirm.disabled, true);
});

test('confirm calls apply and shows the returned failure without claiming success', async () => {
	const { root, document, calls } = await mount({
		review: async () => ({ ok: true, ids: ['newtool'], items: [{ id: 'newtool', name: 'New Tool', action: 'install' }],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: false, error: 'install_unavailable', reason: 'Verified package metadata is not available.' })
	}, fixture(packages()));
	filter(root, 'available').click();
	button(root.querySelector('[data-addon="newtool"]'), 'Install').click();
	await tick();
	const modal = document.getElementById('test-modal');
	const confirm = button(modal, 'Install New Tool');
	confirm.click();
	await tick();
	await tick();
	assert.deepEqual(calls.at(-1), ['apply', ['newtool'], 'install', true]);
	const status = modal.querySelector('[role="alert"]');
	assert.ok(status);
	assert.match(status.textContent, /Verified package metadata is not available\./);
	assert.doesNotMatch(status.textContent, /installed|applied/i);
	assert.equal(document.activeElement, status);
	assert.equal(confirm.disabled, false);
	assert.equal(document.querySelector('[role="status"] .u-bad'), null);
});

test('offline inventory keeps installed entries usable and hides install actions', async () => {
	const { root } = await mount({}, fixture([
		{ id: 'speed', name: 'Speed Test', summary: 'Measure speed.', installed: true, available: true, state: 'installed',
			version: '1.2.0', action: 'open', route: 'admin/settings/internet#speedtest' },
		{ id: 'newtool', name: 'New Tool', summary: 'Optional.', installed: false, available: true, state: 'available',
			action: 'install' }
	], { offline: true, install: false, reason: 'No network connection' }));
	assert.match(root.textContent, /Can't reach software sources/);
	assert.match(root.textContent, /No network connection/);
	assert.ok(root.querySelector('[data-addon="speed"] a[href="/luci/admin/settings/internet#speedtest"]'));
	filter(root, 'available').click();
	const tool = root.querySelector('[data-addon="newtool"]');
	assert.match(tool.textContent, /Unavailable/);
	assert.match(tool.textContent, /No network connection/);
	assert.equal(tool.querySelector('button'), null);
});

test('RPC failure shows an error with retry and focus, then recovers', async () => {
	let fail = true;
	const { root, document } = await mount({
		inventory: async () => {
			if (fail) throw new Error('rpc offline');
			return fixture([{ id: 'ok', name: 'Recovered Tool', installed: true, available: true, state: 'installed',
				version: '1.0', action: 'open', route: 'admin/settings/ok' }]);
		}
	});
	const alert = root.querySelector('[role="alert"]');
	assert.ok(alert);
	assert.match(alert.textContent, /Could not load add-ons/);
	assert.match(alert.textContent, /Check the router connection and try again\./);
	assert.equal(document.activeElement, alert);
	const retry = button(root, 'Retry');
	assert.ok(retry);
	fail = false;
	retry.click();
	await tick();
	await tick();
	assert.doesNotMatch(root.textContent, /Could not load add-ons/);
	assert.match(root.textContent, /Recovered Tool/);
});

test('malformed inventory and review payloads render safely', async () => {
	const { root, document, calls } = await mount({
		inventory: async () => ({
			capabilities: null,
			packages: [
				null, {}, { id: 'odd', name: 42, summary: {}, state: 'weird', route: 'javascript:alert(1)', action: 'install' },
				{ id: 'unsafe', name: 'Unsafe', installed: true, state: 'installed', action: 'open', route: 'javascript:alert(1)' },
				{ id: 'ok', name: 'Ok', installed: true, state: 'installed', action: 'open', route: 'admin/settings/internet#speedtest' }
			]
		}),
		review: async () => null,
		apply: async () => null
	});
	assert.equal(root.querySelector('a[href^="javascript"]'), null);
	assert.equal(root.querySelector('[data-addon="unsafe"]').querySelector('a'), null);
	assert.ok(root.querySelector('[data-addon="ok"] a[href="/luci/admin/settings/internet#speedtest"]'));
	filter(root, 'available').click();
	const odd = root.querySelector('[data-addon="odd"]');
	assert.ok(odd);
	assert.match(odd.textContent, /42/);
	button(odd, 'Install').click();
	await tick();
	const modal = document.getElementById('test-modal');
	assert.ok(modal);
	assert.match(modal.textContent, /Review install/);
	const blockedConfirm = button(modal, 'Install 42');
	assert.equal(blockedConfirm.disabled, true);
	blockedConfirm.click();
	await tick();
	assert.equal(calls.some(([m]) => m === 'apply'), false);
	assert.equal(modal.querySelector('[role="alert"]'), null);

	const empty = await mount({ inventory: async () => null });
	assert.match(empty.root.textContent, /No add-ons are available on this router\./);
	const list = await mount({ inventory: async () => 'not an object' });
	assert.match(list.root.textContent, /No add-ons are available on this router\./);
});

test('busy states disable actions while review and apply are in progress', async () => {
	let resolveReview;
	const reviewPromise = new Promise((resolve) => { resolveReview = resolve; });
	let resolveApply;
	const applyPromise = new Promise((resolve) => { resolveApply = resolve; });
	const { root, document } = await mount({
		review: () => reviewPromise,
		apply: () => applyPromise
	}, fixture(packages()));
	filter(root, 'available').click();
	button(root.querySelector('[data-addon="newtool"]'), 'Install').click();
	assert.match(root.textContent, /Checking New Tool/);
	assert.match(root.textContent, /Reading package requirements before anything is changed\./);
	assert.ok([...root.querySelectorAll('button')].every((b) => b.disabled));
	resolveReview({ ok: true, ids: ['newtool'], items: [], blockers: [], warnings: [], can_apply: true, reason: '' });
	await tick();
	const modal = document.getElementById('test-modal');
	const confirm = button(modal, 'Install New Tool');
	confirm.click();
	assert.match(modal.textContent, /Installing New Tool…/);
	assert.equal(confirm.disabled, true);
	assert.match(root.textContent, /Installing New Tool/);
	assert.match(root.textContent, /Other add-on changes are unavailable until it finishes\./);
	resolveApply({ ok: false, error: 'install_unavailable', reason: 'Still unavailable.' });
	await tick();
	await tick();
	assert.match(modal.querySelector('[role="alert"]').textContent, /Still unavailable\./);
	assert.equal(confirm.disabled, false);
	assert.doesNotMatch(root.textContent, /Installing New Tool/);
});


test('Speed Test can be installed when the router marks it available', async () => {
	const { root, document, calls } = await mount({
		review: async () => ({ ok: true, ids: ['speedtest'], operation: 'install',
			items: [{ id: 'speedtest', name: 'Speed Test', action: 'install', reason: 'EasyWRT panel integration' }],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: false, error: 'install_unavailable', reason: 'Not ready.' })
	}, fixture([
		{ id: 'speedtest', name: 'Speed Test', summary: 'Run internet speed tests and schedule them.', installed: false,
			available: true, state: 'available', version: '1.2.0', action: 'install' }
	]));
	filter(root, 'available').click();
	const row = root.querySelector('[data-addon="speedtest"]');
	assert.match(row.textContent, /Not installed · 1\.2\.0 · Ready to install/);
	assert.equal(row.querySelector('button')?.textContent, 'Install');
	button(row, 'Install').click();
	await tick();
	await tick();
	assert.equal(JSON.stringify(calls.at(-1)), JSON.stringify(['review', ['speedtest'], 'install']));
	const modal = document.getElementById('test-modal');
	assert.match(modal.textContent, /Review install/);
	button(modal, 'Install Speed Test').click();
	await tick();
	await tick();
	assert.equal(JSON.stringify(calls.at(-1)), JSON.stringify(['apply', ['speedtest'], 'install', true]));
});

test('safe remove is shown only when can_remove is true and reviews removal explicitly', async () => {
	const { root, document, calls } = await mount({
		review: async () => ({ ok: true, ids: ['speed'], operation: 'remove',
			items: [{ id: 'speed', name: 'Speed Test', action: 'remove', reason: 'Removes the panel integration and Speed Test tool' }],
			blockers: [], warnings: ['Scheduled tests will be removed. Test history is kept.'], can_apply: true, reason: '' }),
		apply: async () => ({ ok: false, error: 'remove_unavailable', reason: 'Busy with another change.' })
	}, fixture(packages()));
	const speed = root.querySelector('[data-addon="speed"]');
	const adguard = root.querySelector('[data-addon="adguard"]');
	assert.ok(button(speed, 'Remove'));
	assert.equal(button(adguard, 'Remove'), undefined);
	button(speed, 'Remove').click();
	await tick();
	await tick();
	assert.equal(JSON.stringify(calls.at(-1)), JSON.stringify(['review', ['speed'], 'remove']));
	const modal = document.getElementById('test-modal');
	assert.ok(modal);
	assert.match(modal.textContent, /Review removal/);
	assert.match(modal.textContent, /Packages to remove/);
	assert.match(modal.textContent, /Removes the panel integration and Speed Test tool/);
	assert.match(modal.textContent, /Scheduled tests will be removed\. Test history is kept\./);
	assert.doesNotMatch(modal.textContent, /free on flash|Package manager:/);
	const confirm = button(modal, 'Remove Speed Test');
	assert.ok(confirm);
	confirm.click();
	await tick();
	await tick();
	assert.equal(JSON.stringify(calls.at(-1)), JSON.stringify(['apply', ['speed'], 'remove', true]));
	assert.match(modal.querySelector('[role="alert"]').textContent, /Busy with another change\./);
});

test('accepted removal closes the review, restores focus, shows the outcome and refreshes navigation', async () => {
	let inventoryCalls = 0;
	const { root, document, menuFlushes, reloads, injectedWindow } = await mount({
		inventory: async () => {
			inventoryCalls++;
			if (inventoryCalls === 1) return fixture(packages());
			return fixture(packages().filter((p) => p.id !== 'speed'));
		},
		review: async () => ({ ok: true, ids: ['speed'], operation: 'remove', items: [], blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, ids: ['speed'], operation: 'remove' })
	});
	button(root.querySelector('[data-addon="speed"]'), 'Remove').click();
	await tick();
	await tick();
	const modal = document.getElementById('test-modal');
	const confirm = button(modal, 'Remove Speed Test');
	confirm.click();
	await tick();
	await tick();
	await tick();
	await tick();
	assert.equal(document.getElementById('test-modal'), null);
	assert.equal(document.body.classList.contains('modal-overlay-active'), false);
	assert.match(root.textContent, /Speed Test removed/);
	assert.doesNotMatch(root.textContent, /accepted the request/);
	assert.equal(root.querySelector('[data-addon="speed"]'), null);
	assert.equal(inventoryCalls, 2);
	assert.ok(root.contains(document.activeElement));
	assert.equal(menuFlushes.length, 1);
	assert.equal(reloads.length, 1);
	assert.match(injectedWindow.sessionStorage.getItem('easywrt.addons.outcome'), /Speed Test removed/);
});

test('a warning from a finished removal is shown with the outcome', async () => {
	const { root, document } = await mount({
		inventory: async () => fixture(packages()),
		review: async () => ({ ok: true, ids: ['speed'], operation: 'remove', items: [], blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, accepted: true, job: { id: 'job-w', done: false } }),
		job_status: async () => ({ ok: true, id: 'job-w', done: true, warnings: ['Delete its clients by hand.'] })
	});
	button(root.querySelector('[data-addon="speed"]'), 'Remove').click();
	await tick();
	await tick();
	button(document.getElementById('test-modal'), 'Remove Speed Test').click();
	for (let i = 0; i < 12; i++) await tick();
	assert.match(root.textContent, /Speed Test removed/);
	assert.match(root.textContent, /Delete its clients by hand\./);
});

test('review modal focuses confirm and returns focus to the opener on cancel', async () => {
	const { root, document } = await mount({
		review: async () => ({ ok: true, ids: ['newtool'], items: [], blockers: [], warnings: [], can_apply: true, reason: '' })
	}, fixture(packages()));
	filter(root, 'available').click();
	const opener = button(root.querySelector('[data-addon="newtool"]'), 'Install');
	opener.focus();
	opener.click();
	await tick();
	await tick();
	await tick();
	const modal = document.getElementById('test-modal');
	const confirm = button(modal, 'Install New Tool');
	assert.equal(document.activeElement, confirm);
	button(modal, 'Cancel').click();
	const currentOpener = button(root.querySelector('[data-addon="newtool"]'), 'Install');
	assert.notEqual(currentOpener, opener);
	assert.equal(document.activeElement, currentOpener);
});

test('read-only sessions can view add-ons but get no mutation actions', async () => {
	const { root, document, calls } = await mount({}, fixture(packages()), { readOnly: true });
	assert.match(document.body.textContent, /Read-only access/);
	assert.equal(button(root.querySelector('[data-addon="speed"]'), 'Remove'), undefined);
	assert.equal(button(root.querySelector('[data-addon="usteer"]'), 'Update'), undefined);
	assert.ok(root.querySelector('[data-addon="speed"] a[href]'));
	filter(root, 'available').click();
	assert.equal(button(root.querySelector('[data-addon="newtool"]'), 'Install'), undefined);
	assert.deepEqual(calls.map(([m]) => m), ['inventory', 'adguard_service_state']);
});

test('successful removal after the row is gone closes the review and focuses a replacement control', async () => {
	let inventoryCalls = 0;
	const { root, document } = await mount({
		inventory: async () => {
			inventoryCalls++;
			if (inventoryCalls === 1) return fixture(packages());
			return fixture(packages().filter((p) => p.id !== 'speed'));
		},
		review: async () => ({ ok: true, ids: ['speed'], operation: 'remove', items: [], blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, ids: ['speed'], operation: 'remove' })
	});
	button(root.querySelector('[data-addon="speed"]'), 'Remove').click();
	await tick();
	await tick();
	const modal = document.getElementById('test-modal');
	button(modal, 'Remove Speed Test').click();
	await tick();
	await tick();
	await tick();
	await tick();
	assert.equal(document.getElementById('test-modal'), null);
	assert.ok(document.activeElement && document.activeElement !== document.body);
	assert.ok(root.contains(document.activeElement));
});

test('add-on rows never hand a nested list to LuCI, which would print it as text', () => {
	assert.match(source, /\.\.\.\(p\.installed && p\.missing\.length \? \[/);
});

test('mobile heading clears the settings menu button without changing desktop layout', async () => {
	const { document } = await mount({}, fixture(packages()));
	const style = document.getElementById('ew-addons-mobile-style');
	assert.ok(style);
	assert.match(style.textContent, /@media \(max-width: 768px\) \{ \.ew-addons \{ padding-top: 60px; \} /);
	assert.match(style.textContent, /\.ew-addons \.btn \{[^}]*white-space: normal;/, 'long button labels wrap on phones');
});


test('review modal traps Tab inside the dialog and Escape closes it back to the opener', async () => {
	const { root, document, window } = await mount({
		review: async () => ({ ok: true, ids: ['newtool'], items: [], blockers: [], warnings: [], can_apply: true, reason: '' })
	}, fixture(packages()));
	filter(root, 'available').click();
	const opener = button(root.querySelector('[data-addon="newtool"]'), 'Install');
	opener.focus();
	opener.click();
	await tick();
	await tick();
	await tick();
	const modal = document.getElementById('test-modal');
	const confirm = button(modal, 'Install New Tool');
	const cancel = button(modal, 'Cancel');
	assert.equal(document.activeElement, confirm);
	confirm.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
	assert.equal(document.activeElement, cancel);
	cancel.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
	assert.equal(document.activeElement, confirm);
	confirm.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	assert.equal(document.getElementById('test-modal'), null);
	assert.equal(document.body.classList.contains('modal-overlay-active'), false);
	const currentOpener = button(root.querySelector('[data-addon="newtool"]'), 'Install');
	assert.equal(document.activeElement, currentOpener);
});

test('Escape does not dismiss an install review while the router is applying it', async () => {
	let resolveApply;
	const applyPromise = new Promise((resolve) => { resolveApply = resolve; });
	const { root, document, window } = await mount({
		review: async () => ({ ok: true, ids: ['newtool'], items: [], blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: () => applyPromise
	}, fixture(packages()));
	filter(root, 'available').click();
	button(root.querySelector('[data-addon="newtool"]'), 'Install').click();
	await tick();
	await tick();
	const modal = document.getElementById('test-modal');
	button(modal, 'Install New Tool').click();
	document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	assert.ok(document.getElementById('test-modal'));
	assert.match(modal.textContent, /Installing New Tool…/);
	resolveApply({ ok: false, error: 'install_unavailable', reason: 'Still unavailable.' });
	await tick();
	await tick();
	assert.ok(document.getElementById('test-modal'));
});


test('blocked review disables confirm, never calls apply and focuses the dismiss control', async () => {
	const { root, document, window, calls, view } = await mount({
		review: async () => ({ ok: true, ids: ['newtool'], items: [{ id: 'newtool', name: 'New Tool', action: 'unavailable' }],
			blockers: ['Not enough free space on /overlay.'], warnings: [], can_apply: false, reason: 'Not enough free space on /overlay.' })
	}, fixture(packages()));
	filter(root, 'available').click();
	const opener = button(root.querySelector('[data-addon="newtool"]'), 'Install');
	opener.focus();
	opener.click();
	await tick();
	await tick();
	await tick();
	const modal = document.getElementById('test-modal');
	assert.ok(modal);
	assert.match(modal.textContent, /Not enough free space on \/overlay\./);
	const confirm = button(modal, 'Install New Tool');
	const cancel = button(modal, 'Cancel');
	assert.equal(confirm.disabled, true);
	assert.equal(document.activeElement, cancel);
	// Even if the disabled attribute is bypassed, the handler must refuse to apply.
	confirm.removeAttribute('disabled');
	confirm.click();
	await tick();
	assert.equal(calls.some(([m]) => m === 'apply'), false);
	confirm.setAttribute('disabled', '');
	// Escape closes the blocked dialog and returns focus to the opener.
	document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	assert.equal(document.getElementById('test-modal'), null);
	const currentOpener = button(root.querySelector('[data-addon="newtool"]'), 'Install');
	assert.equal(document.activeElement, currentOpener);
});

test('AdGuard removal guidance stays visible in the row and blocked removal review', async () => {
	const guidance = 'Open Settings -> AdGuard Home and disconnect EasyWRT, then remove this add-on again.';
	const inventory = fixture([
		{ id: 'adguard', name: 'AdGuard Home', summary: 'Block ads.', installed: true, available: true, state: 'installed',
			version: '2.0.0', action: 'open', route: 'admin/settings/protection', can_remove: false, remove_reason: guidance }
	]);
	const rowMount = await mount({}, inventory);
	const row = rowMount.root.querySelector('[data-addon="adguard"]');
	assert.match(row.textContent, /disconnect EasyWRT/);
	assert.equal(button(row, 'Remove'), undefined);
	assert.equal(rowMount.calls.some(([m]) => m === 'apply' || m === 'review'), false);

	const reviewMount = await mount({
		review: async () => ({ ok: false, ids: ['adguard'], operation: 'remove',
			items: [{ id: 'adguard', name: 'AdGuard Home', action: 'unavailable', reason: guidance }],
			blockers: [ guidance ], warnings: [], can_apply: false, reason: guidance }),
		apply: async () => { throw new Error('apply must not be called'); }
	}, fixture([
		{ id: 'adguard', name: 'AdGuard Home', summary: 'Block ads.', installed: true, available: true, state: 'installed',
			version: '2.0.0', action: 'open', route: 'admin/settings/protection', can_remove: true }
	]));
	button(reviewMount.root.querySelector('[data-addon="adguard"]'), 'Remove').click();
	await tick();
	await tick();
	await tick();
	const modal = reviewMount.document.getElementById('test-modal');
	assert.ok(modal);
	assert.match(modal.textContent, /disconnect EasyWRT/);
	const confirm = button(modal, 'Remove AdGuard Home');
	assert.equal(confirm.disabled, true);
	assert.equal(reviewMount.document.activeElement, button(modal, 'Cancel'));
	assert.equal(reviewMount.calls.some(([m]) => m === 'apply'), false);
});

test('broken integrations show plain recovery guidance and an existing Repair action', async () => {
	const reason = 'Integration files are incomplete. Choose Repair to restore the add-on.';
	const { root, calls } = await mount({}, fixture([
		{ id: 'speed', name: 'Speed Test', summary: 'Measure speed.', installed: true, available: true, state: 'broken',
			version: '1.2.0', action: 'unavailable', route: 'admin/settings/internet#speedtest', can_remove: true, reason,
			package: 'easywrt-addon-speedtest' }
	]));
	const row = root.querySelector('[data-addon="speed"]');
	assert.ok(row);
	assert.match(row.textContent, /Needs repair/);
	assert.match(row.textContent, /Choose Repair to restore the add-on\./);
	assert.equal(row.textContent.includes('easywrt-addon-speedtest'), false);
	assert.match(row.querySelector('[data-tip]').getAttribute('data-tip'), /easywrt-addon-speedtest/);
	assert.equal(row.querySelector('a[href]'), null);
	assert.equal(button(row, 'Remove'), undefined);
	assert.equal(button(row, 'Open'), undefined);
	const repair = button(row, 'Repair');
	assert.ok(repair);
	assert.equal(calls.some(([m]) => m === 'review' || m === 'apply'), false);
	repair.click();
	await tick();
	assert.equal(calls.at(-1)[0], 'review');
	assert.deepEqual([...calls.at(-1)[1]], ['speed']);
	assert.equal(calls.at(-1)[2], 'repair');
});

test('repair wording matches the available action and says each sentence once', async () => {
	const brokenReason = 'Integration files are missing. Choose Repair to restore the add-on.';
	const admin = await mount({}, fixture([
		{ id: 'sqm', name: 'Smart Queue', summary: 'Limit delays.', installed: true, available: true, state: 'broken',
			version: '1.0', action: 'unavailable', reason: brokenReason, remove_blocker: brokenReason }
	]));
	const adminRow = admin.root.querySelector('[data-addon="sqm"]');
	assert.equal((adminRow.textContent.match(/Choose Repair to restore the add-on\./g) || []).length, 1);
	assert.ok(button(adminRow, 'Repair'));

	const readOnly = await mount({}, fixture([
		{ id: 'sqm', name: 'Smart Queue', summary: 'Limit delays.', installed: true, available: true, state: 'broken',
			version: '1.0', action: 'unavailable', reason: brokenReason, remove_blocker: brokenReason }
	]), { readOnly: true });
	const roRow = readOnly.root.querySelector('[data-addon="sqm"]');
	assert.match(roRow.textContent, /Ask an admin to repair it\./);
	assert.doesNotMatch(roRow.textContent, /Choose Repair/);
	assert.equal(button(roRow, 'Repair'), undefined);

	const legacy = await mount({}, fixture([
		{ id: 'wifi', name: 'Wi-Fi', summary: 'WiFi tools.', installed: true, available: true, state: 'installed',
			version: '1.0', action: 'unavailable', reason: 'Files are missing. Update EasyWRT to restore them.',
			remove_blocker: 'Files are missing. Update EasyWRT to restore them.' }
	]));
	const legacyRow = legacy.root.querySelector('[data-addon="wifi"]');
	assert.equal((legacyRow.textContent.match(/Files are missing\. Update EasyWRT to restore them\./g) || []).length, 1);
	assert.doesNotMatch(legacyRow.textContent, /Choose Repair/);
	assert.equal(button(legacyRow, 'Repair'), undefined);
});

test('update actions stay hidden and unsupported updates never fake a successful install', async () => {
	const { root, document, calls } = await mount({
		review: async () => { throw new Error('review must not be called'); },
		apply: async () => { throw new Error('apply must not be called'); }
	}, fixture([
		{ id: 'usteer', name: 'uSteer', summary: 'Steer clients.', installed: true, available: true, state: 'installed',
			version: '1.1.0-r19', update_available: true, action: 'open', route: 'admin/settings/profiles' },
		{ id: 'odd', name: 'Odd Update', summary: 'Advertises an update action.', installed: true, available: true, state: 'installed',
			version: '0.9', update_available: true, action: 'update', route: 'admin/settings/odd' }
	]));
	assert.equal(button(root.querySelector('[data-addon="usteer"]'), 'Update'), undefined);
	assert.ok(root.querySelector('[data-addon="usteer"] a[data-action="open"]'));
	const odd = root.querySelector('[data-addon="odd"]');
	assert.equal(odd.querySelector('a[href]'), null);
	assert.equal(odd.querySelector('button'), null);
	filter(root, 'updates').click();
	assert.equal(root.querySelectorAll('.ew-addon').length, 2);
	assert.match(root.textContent, /Updating add-ons is unavailable on this router/);
	assert.equal(calls.some(([m]) => m === 'review' || m === 'apply'), false);
	assert.equal(document.querySelector('[role="alert"]'), null);
});

test('Updates tab empty state does not claim add-ons are up to date', async () => {
	const { root } = await mount({}, fixture(packages().map((p) => ({ ...p, update_available: false }))));
	filter(root, 'updates').click();
	assert.equal(root.querySelectorAll('.ew-addon').length, 0);
	assert.match(root.textContent, /Add-on updates are not available on this router yet\./);
	assert.doesNotMatch(root.textContent, /up to date/i);
});

test('AdGuard removal guidance consumes the backend remove_blocker field', async () => {
	const guidance = 'Open Settings -> AdGuard Home and disconnect EasyWRT, then remove this add-on again.';
	const { root } = await mount({}, fixture([
		{ id: 'adguard', name: 'AdGuard Home', summary: 'Block ads.', installed: true, available: true, state: 'installed',
			version: '2.0.0', action: 'open', route: 'admin/settings/protection', can_remove: false, remove_blocker: guidance }
	]));
	const row = root.querySelector('[data-addon="adguard"]');
	assert.match(row.textContent, /disconnect EasyWRT/);
	assert.equal(button(row, 'Remove'), undefined);
});


test('successful Speed Test install closes the review, updates counts, shows outcome and refreshes navigation', async () => {
	let inventoryCalls = 0;
	const available = { id: 'speedtest', name: 'Speed Test', summary: 'Run internet speed tests.', installed: false,
		available: true, state: 'available', version: '1.2.0', action: 'install' };
	const installed = { ...available, installed: true, state: 'installed', action: 'open', route: 'admin/settings/internet#speedtest', can_remove: true };
	const { root, document, menuFlushes, reloads } = await mount({
		inventory: async () => fixture(++inventoryCalls === 1 ? [ available ] : [ installed ]),
		review: async () => ({ ok: true, ids: ['speedtest'], operation: 'install',
			items: [{ id: 'speedtest', name: 'Speed Test', action: 'install' }],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, ids: ['speedtest'], operation: 'install' })
	});
	filter(root, 'available').click();
	button(root.querySelector('[data-addon="speedtest"]'), 'Install').click();
	await tick();
	await tick();
	const modal = document.getElementById('test-modal');
	button(modal, 'Install Speed Test').click();
	await tick();
	await tick();
	await tick();
	await tick();
	assert.equal(document.getElementById('test-modal'), null);
	assert.match(root.textContent, /Speed Test installed/);
	assert.equal(root.querySelector('[data-addon="speedtest"]'), null);
	filter(root, 'installed').click();
	assert.match(root.querySelector('[data-addon="speedtest"]').textContent, /Installed · 1\.2\.0/);
	assert.ok(root.contains(document.activeElement));
	assert.equal(menuFlushes.length, 1);
	assert.equal(reloads.length, 1);
});

test('successful change without route changes keeps navigation and still shows the outcome', async () => {
	let inventoryCalls = 0;
	const pkg = { id: 'local', name: 'Local Tool', summary: 'Local only.', installed: true, available: true,
		state: 'installed', action: 'open', can_remove: true };
	const { root, document, menuFlushes, reloads } = await mount({
		inventory: async () => fixture(++inventoryCalls === 1 ? [ pkg ] : []),
		review: async () => ({ ok: true, ids: ['local'], operation: 'remove', items: [], blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, ids: ['local'], operation: 'remove' })
	});
	button(root.querySelector('[data-addon="local"]'), 'Remove').click();
	await tick();
	await tick();
	button(document.getElementById('test-modal'), 'Remove Local Tool').click();
	await tick();
	await tick();
	await tick();
	await tick();
	assert.equal(document.getElementById('test-modal'), null);
	assert.match(root.textContent, /Local Tool removed/);
	assert.ok(root.contains(document.activeElement));
	assert.equal(menuFlushes.length, 0);
	assert.equal(reloads.length, 0);
});

test('normal Wi-Fi and Multi AP hide the generic removal warning but keep actionable blockers', async () => {
	const generic = 'Only Speed Test, AdGuard Home and uSteer can be removed here.';
	const { root } = await mount({}, fixture([
		{ id: 'wifi', name: 'Wi-Fi', summary: 'Local Wi-Fi.', installed: true, available: true, state: 'installed',
			version: '1.1.0', action: 'open', route: 'admin/settings/wifi', can_remove: false, remove_blocker: generic },
		{ id: 'multiap', name: 'Multi AP', summary: 'Access points.', installed: true, available: true, state: 'installed',
			version: '1.1.0', action: 'open', route: 'admin/settings/accesspoints', can_remove: false, remove_blocker: generic }
	]));
	for (const id of ['wifi', 'multiap']) {
		const row = root.querySelector(`[data-addon="${id}"]`);
		assert.ok(row);
		assert.doesNotMatch(row.textContent, /Only Speed Test/);
		assert.equal(button(row, 'Remove'), undefined);
	}
});

test('Wi-Fi and Multi AP keep genuine removal blockers visible', async () => {
	const { root } = await mount({}, fixture([
		{ id: 'wifi', name: 'Wi-Fi', summary: 'Local Wi-Fi.', installed: true, available: true, state: 'installed',
			version: '1.1.0', action: 'unavailable', route: 'admin/settings/wifi', can_remove: false,
			remove_blocker: 'Integration files are missing.' },
		{ id: 'multiap', name: 'Multi AP', summary: 'Access points.', installed: true, available: true, state: 'broken',
			version: '1.1.0', action: 'unavailable', route: 'admin/settings/accesspoints', can_remove: false,
			remove_blocker: 'Integration files are incomplete.' },
		{ id: 'multiap', name: 'Busy Multi AP', summary: 'Access points.', installed: true, available: true, state: 'installed',
			version: '1.1.0', action: 'open', route: 'admin/settings/accesspoints', can_remove: false,
			remove_blocker: 'The package manager is busy.' }
	]));
	const rows = [...root.querySelectorAll('.ew-addon')].map((row) => row.textContent);
	assert.match(rows[0], /Integration files are missing\./);
	assert.match(rows[1], /Integration files are incomplete\./);
	assert.match(rows[2], /The package manager is busy\./);
});


test('detached apply polls job_status with progress until done, then closes the modal and reports the outcome', async () => {
	let inventoryCalls = 0, statusCalls = 0;
	const available = { id: 'speedtest', name: 'Speed Test', summary: 'Run internet speed tests.', installed: false,
		available: true, state: 'available', version: '1.2.0', action: 'install' };
	const installed = { ...available, installed: true, state: 'installed', action: 'open', route: 'admin/settings/internet#speedtest', can_remove: true };
	const { root, document, calls, menuFlushes, reloads } = await mount({
		inventory: async () => fixture(++inventoryCalls === 1 ? [ available ] : [ installed ]),
		review: async () => ({ ok: true, ids: ['speedtest'], operation: 'install',
			items: [{ id: 'speedtest', name: 'Speed Test', action: 'install' }],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, accepted: true, job: { id: 'job-1', done: false, operation: 'install',
			steps: [{ id: 'speedtest', text: 'Install Speed Test', status: 'pending' }] } }),
		job_status: async (id) => {
			assert.equal(id, 'job-1');
			statusCalls++;
			if (statusCalls === 1) return { id: 'job-1', done: false, ok: null,
				steps: [{ id: 'speedtest', text: 'Install Speed Test', status: 'running' }] };
			return { id: 'job-1', done: true, ok: true, error: null, reason: null, blockers: [], warnings: [],
				steps: [{ id: 'speedtest', text: 'Install Speed Test', status: 'ok' }],
				result: { applied: true, results: [{ id: 'speedtest', action: 'install', ok: true }] } };
		}
	}, fixture([ available ]));
	filter(root, 'available').click();
	button(root.querySelector('[data-addon="speedtest"]'), 'Install').click();
	await tick();
	await tick();
	const modal = document.getElementById('test-modal');
	const confirm = button(modal, 'Install Speed Test');
	confirm.click();
	await tick();
	assert.match(modal.textContent, /Installing Speed Test… Install Speed Test/);
	assert.ok(document.getElementById('test-modal'));
	for (let i = 0; i < 8 && document.getElementById('test-modal'); i++) await tick();
	assert.equal(document.getElementById('test-modal'), null);
	assert.equal(document.body.classList.contains('modal-overlay-active'), false);
	assert.equal(statusCalls, 2);
	assert.ok(calls.some((c) => c[0] === 'job_status' && c[1] === 'job-1'));
	assert.match(root.textContent, /Speed Test installed/);
	assert.doesNotMatch(root.textContent, /accepted the request/);
	assert.ok(root.contains(document.activeElement));
	assert.equal(menuFlushes.length, 1);
	assert.equal(reloads.length, 1);
});

test('failed detached add-on job refreshes inventory, reports the reason and requires a fresh review', async () => {
	let inventoryCalls = 0;
	const { root, document, calls } = await mount({
		inventory: async () => { inventoryCalls++; return fixture(packages()); },
		review: async () => ({ ok: true, ids: ['newtool'], operation: 'install', items: [],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, accepted: true, job: { id: 'job-2', done: false } }),
		job_status: async () => ({ id: 'job-2', done: true, ok: false, error: 'package_manager_failed',
			reason: 'The package manager could not install New Tool.',
			blockers: ['The package manager could not install New Tool.'],
			steps: [{ id: 'newtool', text: 'Install New Tool', status: 'failed', detail: 'Disk full.' }],
			result: { applied: false, results: [{ id: 'newtool', action: 'install', ok: false, error: 'Disk full.' }] } })
	}, fixture(packages()));
	filter(root, 'available').click();
	button(root.querySelector('[data-addon="newtool"]'), 'Install').click();
	await tick();
	await tick();
	const modal = document.getElementById('test-modal');
	const confirm = button(modal, 'Install New Tool');
	confirm.click();
	await tick();
	await tick();
	await tick();
	const alert = modal.querySelector('[role="alert"]');
	assert.ok(alert);
	assert.match(alert.textContent, /could not install New Tool/);
	assert.doesNotMatch(alert.textContent, /installed on the router|removed from the router/i);
	assert.equal(document.activeElement, alert);
	assert.equal(confirm.disabled, true);
	assert.equal(inventoryCalls, 2);
	assert.equal(calls.filter((c) => c[0] === 'inventory').length, 2);
	confirm.removeAttribute('disabled');
	confirm.click();
	await tick();
	assert.equal(calls.filter((c) => c[0] === 'apply').length, 1, 'stale review must not be applied again');
});

test('partial detached job and missing or timed-out job status are reported honestly without a stuck modal', async () => {
	const review = async () => ({ ok: true, ids: ['newtool'], operation: 'install', items: [],
		blockers: [], warnings: [], can_apply: true, reason: '' });
	const apply = async () => ({ ok: true, accepted: true, job: { id: 'job-3', done: false } });

	const partial = await mount({ review, apply,
		job_status: async () => ({ id: 'job-3', done: true, ok: false, partial: true,
			reason: 'Some packages could not be configured.', steps: [] })
	}, fixture(packages()));
	filter(partial.root, 'available').click();
	button(partial.root.querySelector('[data-addon="newtool"]'), 'Install').click();
	await tick(); await tick();
	let modal = partial.document.getElementById('test-modal');
	let confirm = button(modal, 'Install New Tool');
	confirm.click();
	await tick(); await tick();
	assert.match(modal.querySelector('[role="alert"]').textContent, /Only part of the change was applied\. Some packages could not be configured\./);
	assert.equal(confirm.disabled, true);

	const missing = await mount({ review, apply,
		job_status: async () => ({ id: 'job-3', done: true, ok: false, error: 'not_found', reason: 'No matching add-on job was found.' })
	}, fixture(packages()));
	filter(missing.root, 'available').click();
	button(missing.root.querySelector('[data-addon="newtool"]'), 'Install').click();
	await tick(); await tick();
	modal = missing.document.getElementById('test-modal');
	confirm = button(modal, 'Install New Tool');
	confirm.click();
	await tick(); await tick();
	assert.match(modal.querySelector('[role="alert"]').textContent, /No matching add-on job was found\./);
	assert.equal(confirm.disabled, true);
	assert.equal(missing.root.querySelector('[role="alert"]'), null);

	const broken = await mount({ review, apply,
		job_status: async () => { throw new Error('rpc offline'); }
	}, fixture(packages()));
	filter(broken.root, 'available').click();
	button(broken.root.querySelector('[data-addon="newtool"]'), 'Install').click();
	await tick(); await tick();
	modal = broken.document.getElementById('test-modal');
	confirm = button(modal, 'Install New Tool');
	confirm.click();
	/* a few failed status calls are retried (rpcd reloads at the end of a job) before giving up */
	for (let i = 0; i < 80 && !modal.querySelector('[role="alert"]'); i++) await new Promise((r) => setTimeout(r, 100));
	assert.match(modal.querySelector('[role="alert"]').textContent, /Could not check whether the change finished\./);
	assert.equal(confirm.disabled, true);

	let flaky = 0;
	const transient = await mount({ review, apply,
		job_status: async () => {
			if (++flaky <= 2) throw new Error('Not found');
			return { id: 'job-3', done: true, ok: true, steps: [{ id: 'newtool', text: 'Install New Tool', status: 'ok' }] };
		}
	}, fixture(packages()));
	filter(transient.root, 'available').click();
	button(transient.root.querySelector('[data-addon="newtool"]'), 'Install').click();
	await tick(); await tick();
	modal = transient.document.getElementById('test-modal');
	button(modal, 'Install New Tool').click();
	for (let i = 0; i < 40 && flaky < 3; i++) await new Promise((r) => setTimeout(r, 100));
	await tick(); await tick();
	assert.equal(flaky, 3);
	assert.doesNotMatch(transient.document.body.textContent, /Could not check whether the change finished/);

	const pending = await mount({ review, apply,
		job_status: async () => ({ id: 'job-3', done: false, ok: null, steps: [{ id: 'newtool', text: 'Install New Tool', status: 'running' }] })
	}, fixture(packages()));
	filter(pending.root, 'available').click();
	button(pending.root.querySelector('[data-addon="newtool"]'), 'Install').click();
	await tick(); await tick();
	modal = pending.document.getElementById('test-modal');
	confirm = button(modal, 'Install New Tool');
	confirm.click();
	for (let i = 0; i < 400; i++) {
		await tick();
		if (modal.querySelector('[role="alert"]')) break;
	}
	assert.match(modal.querySelector('[role="alert"]').textContent, /The change is still running\. Refresh the add-ons list to check the result\./);
	assert.equal(confirm.disabled, true);
	assert.equal(pending.root.querySelector('[role="alert"]'), null);
});

test('Add-ons AdGuard actions follow service ownership instead of saved login', async () => {
	const base = { id: 'adguard', name: 'AdGuard Home', summary: 'Filter DNS.', installed: true, available: true,
		state: 'installed', version: '2.0.0', action: 'open', route: 'admin/settings/protection',
		can_remove: false, remove_blocker: 'Backend guidance from saved login.' };
	const external = await mount({ adguard_service_state: async () => ({ ok: true, ownership: { mode: 'external' }, installed: true, ready: true, setup: false }) }, fixture([ base ]));
	let row = external.root.querySelector('[data-addon="adguard"]');
	assert.equal(row.querySelector('a[data-action="setup"]')?.textContent, 'Set up');
	assert.equal(row.querySelector('a[data-action="open"]'), null);
	assert.match(row.textContent, /Setup needed/);
	assert.match(row.textContent, /Setup needed/);

	const managed = await mount({ adguard_service_state: async () => ({ ok: true, ownership: { mode: 'managed' }, installed: true, ready: true, setup: false }) }, fixture([ base ]));
	row = managed.root.querySelector('[data-addon="adguard"]');
	assert.equal(row.querySelector('a[data-action="open"]')?.textContent, 'Open');
	assert.equal(button(row, 'Remove'), undefined);
	assert.match(row.textContent, /Remove AdGuard Home on its page first\./);

	const connected = await mount({ adguard_service_state: async () => ({ ok: true, ownership: { mode: 'connected' }, installed: true, ready: true, setup: false }) }, fixture([ base ]));
	row = connected.root.querySelector('[data-addon="adguard"]');
	assert.equal(row.querySelector('a[data-action="open"]')?.textContent, 'Open');
	assert.equal(button(row, 'Remove'), undefined);
	assert.match(row.textContent, /Disconnect EasyWRT from AdGuard Home on its page first\./);

	const needsSetup = await mount({ adguard_service_state: async () => ({ ok: true, ownership: { mode: 'managed' }, installed: true, ready: false, setup: true }) }, fixture([ base ]));
	row = needsSetup.root.querySelector('[data-addon="adguard"]');
	assert.equal(row.querySelector('a[data-action="setup"]')?.textContent, 'Set up');
	assert.match(row.textContent, /Setup needed/);
});

test('AdGuard integration install and remove use real package payloads and honest outcomes', async () => {
	let installCalls = 0;
	const available = { id: 'adguard', name: 'AdGuard Home', summary: 'Filter DNS.', installed: false,
		available: true, state: 'available', version: '2.0.0', action: 'install' };
	const installed = { ...available, installed: true, state: 'installed', action: 'setup', route: 'admin/settings/protection' };
	const install = await mount({
		inventory: async () => fixture(++installCalls === 1 ? [ available ] : [ installed ]),
		review: async () => ({ ok: true, ids: ['adguard'], operation: 'install',
			items: [{ id: 'adguard', name: 'AdGuard Home', action: 'install' }],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, ids: ['adguard'], operation: 'install' }),
		adguard_service_state: async () => ({ ok: true, ownership: { mode: 'none' }, installed: false, ready: false, setup: true })
	}, fixture([ available ]));
	filter(install.root, 'available').click();
	button(install.root.querySelector('[data-addon="adguard"]'), 'Install').click();
	await tick(); await tick();
	button(install.document.getElementById('test-modal'), 'Install AdGuard Home').click();
	await tick(); await tick(); await tick(); await tick();
	assert.equal(JSON.stringify(install.calls.find((c) => c[0] === 'review')), JSON.stringify(['review', ['adguard'], 'install']));
	assert.equal(JSON.stringify(install.calls.find((c) => c[0] === 'apply')), JSON.stringify(['apply', ['adguard'], 'install', true]));
	assert.match(install.root.textContent, /AdGuard Home integration installed/);
	assert.doesNotMatch(install.root.textContent, /AdGuard Home installed(?! on| to)/);
	assert.match(install.root.textContent, /Open AdGuard Home to install or set up the service\./);
	filter(install.root, 'installed').click();
	assert.ok(install.root.querySelector('[data-addon="adguard"] a[data-action="setup"]'));

	let removeCalls = 0;
	const remove = await mount({
		inventory: async () => fixture(++removeCalls === 1 ? [ { ...installed, can_remove: true, action: 'open' } ] : []),
		review: async () => ({ ok: true, ids: ['adguard'], operation: 'remove',
			items: [{ id: 'adguard', name: 'AdGuard Home', action: 'remove' }],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, ids: ['adguard'], operation: 'remove' }),
		adguard_service_state: async () => ({ ok: true, ownership: { mode: 'external' }, installed: true, ready: true, setup: false })
	}, fixture([ { ...installed, can_remove: true, action: 'open' } ]));
	button(remove.root.querySelector('[data-addon="adguard"]'), 'Remove').click();
	await tick(); await tick();
	button(remove.document.getElementById('test-modal'), 'Remove AdGuard Home').click();
	await tick(); await tick(); await tick(); await tick();
	assert.equal(JSON.stringify(remove.calls.find((c) => c[0] === 'review')), JSON.stringify(['review', ['adguard'], 'remove']));
	assert.equal(JSON.stringify(remove.calls.find((c) => c[0] === 'apply')), JSON.stringify(['apply', ['adguard'], 'remove', true]));
	assert.match(remove.root.textContent, /AdGuard Home integration removed/);
	assert.match(remove.root.textContent, /Any existing service and its settings were left unchanged\./);
});

test('installing an add-on also installs the OpenWrt packages it needs, and a package failure leaves the add-on installed', async () => {
	const inv = () => fixture([ { id: 'traffic', name: 'Traffic Analytics', summary: 'Usage by device.', installed: false, available: true,
		state: 'available', version: '1.1.0-r27', action: 'install' } ]);
	const review = async () => ({ ok: true, ids: ['traffic'], items: [{ id: 'traffic', name: 'Traffic Analytics', action: 'install' }],
		blockers: [], warnings: [], can_apply: true, reason: '' });
	const apply = async () => ({ ok: true, operation: 'install', ids: ['traffic'], applied: true });
	let seen = 0, document_ = null;
	const run = async (handlers) => {
		const m = await mount(Object.assign({ review, apply }, handlers), inv());
		document_ = m.document;
		filter(m.root, 'available').click();
		button(m.root.querySelector('[data-addon="traffic"]'), 'Install').click();
		await tick();
		button(m.document.getElementById('test-modal'), 'Install Traffic Analytics').click();
		for (let i = 0; i < 20; i++) await tick();
		return m;
	};
	const ok = await run({
		feature_review: async (f) => ({ ok: true, feature: f, can_apply: true, missing: ['nlbwmon'] }),
		feature_apply: async () => ({ ok: true, accepted: true, job: { id: 'f1' } }),
		job_status: (() => { let n = 0; return async (id) => {
			/* progress text is rebuilt each poll, not appended to */
			const status = document_?.getElementById('test-modal')?.querySelector('[role="status"]');
			if (status) seen = Math.max(seen, (status.textContent.match(/Refresh package feeds/g) || []).length);
			return { id, done: ++n > 3, ok: n > 3, steps: [ { id: 'feeds', text: 'Refresh package feeds', status: n > 3 ? 'ok' : 'running' } ] };
		}; })()
	});
	assert.equal(seen, 1);
	/* once for the dialog, once again after the add-on itself was installed */
	assert.deepEqual(ok.calls.filter((c) => c[0].startsWith('feature_')), [ [ 'feature_review', 'activity' ], [ 'feature_review', 'activity' ], [ 'feature_apply', 'activity', true ] ]);
	assert.doesNotMatch(ok.document.body.textContent, /OpenWrt packages were not installed/);

	const offline = await run({ feature_review: async () => ({ ok: false, reason: 'Router is offline.', blockers: ['Router is offline.'] }) });
	assert.equal(offline.calls.some((c) => c[0] === 'feature_apply'), false);
	assert.match(offline.document.body.textContent, /Its OpenWrt packages were not installed: Router is offline\. Install them later in Settings → Management\./);
});


test('add-on install reports when its OpenWrt packages could not be checked', async () => {
	const inv = () => fixture([ { id: 'traffic', name: 'Traffic Analytics', summary: 'Usage by device.', installed: false, available: true,
		state: 'available', version: '1.1.0-r27', action: 'install' } ]);
	const review = async () => ({ ok: true, ids: ['traffic'], items: [{ id: 'traffic', name: 'Traffic Analytics', action: 'install' }],
		blockers: [], warnings: [], can_apply: true, reason: '' });
	const apply = async () => ({ ok: true, operation: 'install', ids: ['traffic'], applied: true });
	for (const featureReview of [ async () => { throw new Error('rpc failed'); }, async () => null ]) {
		const m = await mount({ review, apply, feature_review: featureReview }, inv());
		filter(m.root, 'available').click();
		button(m.root.querySelector('[data-addon="traffic"]'), 'Install').click();
		await tick();
		button(m.document.getElementById('test-modal'), 'Install Traffic Analytics').click();
		for (let i = 0; i < 20; i++) await tick();
		assert.match(m.root.textContent, /Traffic Analytics installed/);
		assert.match(m.root.textContent, /Its OpenWrt packages were not installed: They could not be checked\./);
	}
});

test('add-on install retries the feature review and apply after the rpcd reload', async () => {
	const inv = () => fixture([ { id: 'traffic', name: 'Traffic Analytics', summary: 'Usage by device.', installed: false, available: true,
		state: 'available', version: '1.1.0-r27', action: 'install' } ]);
	let reviewCalls = 0, applyCalls = 0;
	const m = await mount({
		review: async () => ({ ok: true, ids: ['traffic'], items: [{ id: 'traffic', name: 'Traffic Analytics', action: 'install' }],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, operation: 'install', ids: ['traffic'], applied: true }),
		feature_review: async (f) => {
			reviewCalls++;
			if (reviewCalls <= 2) throw new Error('rpc failed');
			return { ok: true, feature: f, can_apply: true, missing: ['nlbwmon'] };
		},
		feature_apply: async () => {
			applyCalls++;
			if (applyCalls <= 2) throw new Error('rpc failed');
			return { ok: true, accepted: true, job: { id: 'f1' } };
		},
		job_status: async (id) => ({ id, done: true, ok: true })
	}, inv());
	filter(m.root, 'available').click();
	button(m.root.querySelector('[data-addon="traffic"]'), 'Install').click();
	await tick();
	button(m.document.getElementById('test-modal'), 'Install Traffic Analytics').click();
	for (let i = 0; i < 40; i++) await tick();
	assert.match(m.root.textContent, /Traffic Analytics installed/);
	assert.doesNotMatch(m.root.textContent, /could not be checked/i);
	assert.doesNotMatch(m.root.textContent, /OpenWrt packages were not installed/);
	assert.equal(reviewCalls, 3);
	assert.equal(applyCalls, 3);
});

test('add-on install does not call packages "not installed" when only the reload after them failed', async () => {
	const inv = () => fixture([ { id: 'history', name: 'History', summary: 'Long-term history.', installed: false, available: true,
		state: 'available', version: '1.1.0-r27', action: 'install' } ]);
	const m = await mount({
		review: async () => ({ ok: true, ids: ['history'], items: [{ id: 'history', name: 'History', action: 'install' }],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, operation: 'install', ids: ['history'], applied: true }),
		feature_review: async (f) => ({ ok: true, feature: f, can_apply: true, missing: [ 'collectd' ] }),
		feature_apply: async () => ({ ok: true, accepted: true, job: { id: 'f1' } }),
		job_status: async (id) => ({ id, done: true, ok: false, error: 'reload_failed', reason: 'rpcd did not reload.' })
	}, inv());
	filter(m.root, 'available').click();
	button(m.root.querySelector('[data-addon="history"]'), 'Install').click();
	await tick();
	button(m.document.getElementById('test-modal'), 'Install History').click();
	for (let i = 0; i < 20; i++) await tick();
	assert.match(m.root.textContent, /were installed, but the router did not reload them: rpcd did not reload\./);
	assert.doesNotMatch(m.root.textContent, /were not installed/);
});

test('add-on install keeps warnings from a successful OpenWrt package job', async () => {
	const inv = () => fixture([ { id: 'history', name: 'History', summary: 'Long-term history.', installed: false, available: true,
		state: 'available', version: '1.1.0-r27', action: 'install' } ]);
	const m = await mount({
		review: async () => ({ ok: true, ids: ['history'], items: [{ id: 'history', name: 'History', action: 'install' }],
			blockers: [], warnings: [], can_apply: true, reason: '' }),
		apply: async () => ({ ok: true, operation: 'install', ids: ['history'], applied: true }),
		feature_review: async (f) => ({ ok: true, feature: f, can_apply: true, missing: [] }),
		feature_apply: async () => ({ ok: true, accepted: true, job: { id: 'f1' } }),
		job_status: async (id) => ({ id, done: true, ok: true, warnings: ['History setup could not be verified.'] })
	}, inv());
	filter(m.root, 'available').click();
	button(m.root.querySelector('[data-addon="history"]'), 'Install').click();
	await tick();
	button(m.document.getElementById('test-modal'), 'Install History').click();
	for (let i = 0; i < 20; i++) await tick();
	assert.match(m.root.textContent, /History installed/);
	assert.match(m.root.textContent, /History setup could not be verified\./);
	assert.doesNotMatch(m.root.textContent, /OpenWrt packages were not installed/);
});


test('installed add-on with a missing OpenWrt package says what it needs and opens the review', async () => {
	const { root, calls } = await mount({}, fixture([
		{ id: 'sqm', name: 'Smart Queue', summary: 'Limit traffic to reduce delays.', installed: true,
			available: true, state: 'installed', version: '1.0', action: 'open', route: 'admin/settings/internet', missing: ['sqm-scripts'] }
	]));
	const row = root.querySelector('[data-addon="sqm"]');
	assert.match(row.textContent, /Needs extra packages to work\./);
	assert.match(row.textContent, /Packages: sqm-scripts/);
	assert.equal(row.querySelector('[data-tip]'), null);
	const btn = button(row, 'Install sqm-scripts');
	assert.ok(btn);
	btn.click();
	await tick();
	assert.deepEqual(calls.at(-1), ['reviewInstall', 'sqm', 'sqm-scripts']);
});

test('package review lists every required package and only installs optional extras when ticked', async () => {
	const inv = () => fixture([ { id: 'traffic', name: 'Traffic Analytics', summary: 'Usage by device.', installed: false, available: true,
		state: 'available', version: '1.1.0-r27', action: 'install' } ]);
	const review = async () => ({ ok: true, ids: ['traffic'], items: [{ id: 'traffic', name: 'Traffic Analytics', action: 'install' }],
		blockers: [], warnings: [], can_apply: true, reason: '',
		packages: [ { name: 'nlbwmon', size_kb: 256 }, { name: 'luci-app-nlbwmon', size_kb: 128 } ],
		optional: [ { name: 'etherwake', label: 'Wake-on-LAN', size_kb: 64 } ] });
	const apply = async () => ({ ok: true, operation: 'install', ids: ['traffic'], applied: true });
	const open = async () => {
		const m = await mount({ review, apply }, inv());
		filter(m.root, 'available').click();
		button(m.root.querySelector('[data-addon="traffic"]'), 'Install').click();
		await tick();
		await tick();
		return m;
	};
	const first = await open();
	const modal = first.document.getElementById('test-modal');
	assert.match(modal.textContent, /nlbwmon/);
	assert.match(modal.textContent, /256 KB/);
	assert.match(modal.textContent, /luci-app-nlbwmon/);
	assert.match(modal.textContent, /etherwake/);
	assert.match(modal.textContent, /Adds Wake-on-LAN/);
	const box = modal.querySelector('input[type="checkbox"]');
	assert.equal(box.checked, false);
	button(modal, 'Install Traffic Analytics').click();
	await tick();
	await tick();
	assert.equal(JSON.stringify(first.calls.filter((c) => c[0] === 'apply').at(-1)), JSON.stringify([ 'apply', ['traffic'], 'install', true, [] ]));

	const second = await open();
	const modal2 = second.document.getElementById('test-modal');
	modal2.querySelector('input[type="checkbox"]').checked = true;
	button(modal2, 'Install Traffic Analytics').click();
	await tick();
	await tick();
	assert.equal(JSON.stringify(second.calls.filter((c) => c[0] === 'apply').at(-1)), JSON.stringify([ 'apply', ['traffic'], 'install', true, [ 'etherwake' ] ]));
});

test('blocked package review disables install and shows the reason', async () => {
	const inv = () => fixture([ { id: 'traffic', name: 'Traffic Analytics', summary: 'Usage by device.', installed: false, available: true,
		state: 'available', version: '1.1.0-r27', action: 'install' } ]);
	const review = async () => ({ ok: false, ids: ['traffic'], items: [], blockers: [ 'Installing these packages would also change packages already on the router.' ],
		warnings: [], can_apply: false, reason: 'Installing these packages would also change packages already on the router.',
		packages: [ { name: 'nlbwmon', size_kb: 256 } ], optional: [] });
	const m = await mount({ review }, inv());
	filter(m.root, 'available').click();
	button(m.root.querySelector('[data-addon="traffic"]'), 'Install').click();
	await tick();
	await tick();
	const modal = m.document.getElementById('test-modal');
	assert.match(modal.textContent, /would also change packages/);
	assert.equal(button(modal, 'Install Traffic Analytics').disabled, true);
	assert.equal(m.calls.some((c) => c[0] === 'apply'), false);
});
