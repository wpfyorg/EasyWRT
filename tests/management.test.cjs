const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

function setup(first = false, hash = '#password', saveIsp, routes, opts = {}) {
	const { window } = new JSDOM(first ? '<header id="u-header"><span id="u-nopw"></span><a class="u-setpw"></a></header>' : '',
		{ url: 'https://router.test/management' + hash, runScripts: 'outside-only' });
	const { document } = window;
	window.HTMLElement.prototype.scrollIntoView = () => {};
	window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
	function E(tag, attrs, children = []) {
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (typeof val === 'function') el.addEventListener(key, val);
			else if (val != null) el.setAttribute(key, val);
		}
		el.append(...[children].flat());
		return el;
	}
	const modal = document.createElement('dialog');
	const calls = { dependencies: 0, feature_review: [], feature_apply: [], job_status: [] };
	const handlers = opts.handlers || {};
	let missing = opts.missing || {};
	const rpcDeclare = ({ object, method }) => {
		if (method === 'set_settings') return saveIsp;
		if (object === 'easywrt' && method === 'dependencies') return async () => {
			calls.dependencies++;
			if (handlers.dependencies) return handlers.dependencies(missing, calls.dependencies);
			return { missing };
		};
		if (object === 'easywrt.addons' && method === 'feature_review') return async (...args) => {
			calls.feature_review.push(args);
			if (handlers.feature_review) return handlers.feature_review(...args);
			return { ok: false, can_apply: false, reason: 'Feature review unavailable.' };
		};
		if (object === 'easywrt.addons' && method === 'feature_apply') return async (...args) => {
			calls.feature_apply.push(args);
			if (handlers.feature_apply) return handlers.feature_apply(...args);
			return { ok: false, error: 'unavailable' };
		};
		if (object === 'easywrt.addons' && method === 'job_status') return async (...args) => {
			calls.job_status.push(args);
			if (handlers.job_status) return handlers.job_status(...args);
			return { id: args[0], done: true, ok: true, steps: [] };
		};
		if (object === 'easywrt.addons' && method === 'inventory') return async () => opts.inventory || { mode: 'core', capabilities: {}, packages: [] };
		return null;
	};
	const env = {
		E, _: s => s, view: { extend: x => x }, rpc: { declare: rpcDeclare, getSessionID: () => 'test-session' },
		ui: { addNotification: (_, node) => document.body.append(node),
			showModal: (title, children) => { modal.replaceChildren(title, ...children); document.body.append(modal); }, hideModal: () => modal.remove() },
		baseclass: { extend: x => x.__init__ ? Object.assign(function (...args) { x.__init__.apply(this, args); }, { prototype: x }) : x },
		dom: { content: (el, children) => el.replaceChildren(...[children].flat()) },
		data: { icon: () => '', store: () => null, fmtBytes: n => `${n} B` },
		uci: { sections: () => [], get: () => null },
		L: { env: { cgi_base: '/cgi-bin' }, resolveDefault: (p, fallback) => p.catch(() => fallback), url: s => '/' + s, toArray: value => value == null ? [] : Array.isArray(value) ? value : [ value ] },
		requestAnimationFrame: fn => window.queueMicrotask(fn)
	};
	const load = name => window.Function(...Object.keys(env), fs.readFileSync(`overlay/www/luci-static/resources/${name}.js`, 'utf8'))(...Object.values(env));
	env.set = load('cortex/set');
	const view = load('view/cortex/set/management');
	const loaded = [null, null, {}, [], {}, {}, saveIsp ? { enabled: true } : null, missing, opts.updates || null,
		routes?.wifi !== false, routes?.onboarding !== false, opts.inventory || { mode: 'core', capabilities: {}, packages: [] }, routes?.management !== false];
	document.body.append(view.render(loaded));
	return { window, document, view, uci: env.uci, set: env.set, form: document.querySelector('.u-mgmt-pw'), calls, setMissing: m => { missing = m; } };
}

const tick = () => new Promise(setImmediate);
function confirmInstall({ view, document }) {
	const apply = view.applyFeature.bind(view);
	let completion;
	view.applyFeature = id => (completion = apply(id));
	[...document.querySelector('dialog').querySelectorAll('button')].find(b => b.textContent === 'Install packages').click();
	assert.ok(completion);
	return completion;
}

test('Management shows router settings, preferences, backups and maintenance even without optional services', () => {
	const { view, form } = setup(false, '');
	assert.ok(form.hidden);
	assert.equal(view.root.querySelector('.u-mgmt-meter'), null);
	assert.doesNotMatch(view.root.textContent, /Country or region|Allow SSH|ISP lookup/);
	assert.match(view.root.textContent, /Theme/);
	assert.ok(view.root.querySelector('[data-sec="backups"] a[href="/admin/system/flash"]'));
	assert.ok(view.root.querySelector('[data-sec="controls"] .u-danger'));
	assert.ok(!setup(true, '').form.hidden);
});

test('memory includes reclaimable cache, storage uses KiB, missing packages differ from unknown', () => {
	const { view } = setup();
	view.info = { memory: { total: 100, available: 40, cached: 30 }, root: { total: 4, avail: 1 } };
	const [ram, storage] = view.memory().querySelectorAll('.u-mgmt-meter');
	assert.match(ram.textContent, /60 B of 100 B/);
	assert.equal(ram.querySelector('.u-mem-cache').style.width, '30%');
	assert.match(storage.textContent, /3072 B of 4096 B/);
	view.missing = { history: ['luci-app-statistics'], clients: [] };
	const features = view.features().textContent;
	for (const text of ['Unknown', 'Packages installed', 'Needs extra packages']) assert.ok(features.includes(text));
});

test('mixed radio countries, optional SSH and conditional time servers use the same staged editor', () => {
	const { view, uci, window } = setup();
	uci.sections = (_, type) => ({ 'wifi-device': [{ country: 'IN' }, { country: 'DE' }], dropbear: [{}] })[type] || [];
	uci.get = (_, section) => section === 'ntp' ? { server: ['a.example.org', 'b.example.org'] } : null;
	view.countries = [{ iso3166: 'IN', country: 'India' }];
	const general = view.general();
	view.root.querySelector('.u-editor').replaceWith(general);
	assert.equal(general.querySelector('[aria-label="Country or region"]').value, '*');
	assert.match(general.textContent, /Allow SSH access/);
	const sync = general.querySelector('[role=switch]');
	const field = general.querySelector('[aria-label="Time servers"]');
	assert.equal(field.value, 'a.example.org\nb.example.org');
	const servers = field.closest('.u-frow');
	const bar = general.querySelector('.u-ebar');
	assert.ok(bar.hidden && !servers.hidden);
	sync.click();
	assert.ok(!bar.hidden && servers.hidden);
	sync.click();
	assert.ok(bar.hidden && !servers.hidden);
	field.value += '\nc.example.org';
	field.dispatchEvent(new window.Event('input'));
	assert.ok(!bar.hidden);
});

test('ISP lookup reverts a failed save and can be retried without staging general settings', async () => {
	let attempts = 0;
	const { view } = setup(false, '', async enabled => {
		if (!attempts++) throw Error('offline');
		return { enabled };
	});
	const input = view.root.querySelector('.u-mgmt-settings > section:last-child input[type=checkbox]');
	input.click();
	assert.ok(input.disabled);
	await tick();
	assert.ok(input.checked && !input.disabled);
	input.click();
	await tick();
	assert.equal(view.isp.enabled, false);
	assert.ok(view.root.querySelector('.u-ebar').hidden);
});

test('cancelling restart returns focus without rebooting', () => {
	const { document, set } = setup(false, '#backups');
	let reboots = 0;
	set.reboot = async () => ++reboots;
	const restart = document.querySelector('[data-sec="controls"] .u-danger');
	restart.click();
	const cancel = document.querySelector('dialog button');
	assert.equal(cancel.textContent, 'Cancel');
	cancel.click();
	assert.equal(document.activeElement, restart);
	assert.equal(reboots, 0);
});

test('inline password validation, independent reveal and cancel preserve only Management edits', async () => {
	const { window, document, view, set, form } = setup();
	let calls = 0;
	set.setPassword = async () => ++calls;
	await tick();
	const [pw, confirm] = form.querySelectorAll('input');
	assert.equal(document.activeElement, pw);
	assert.ok(!view.root.hidden && !form.hidden);
	const draft = view.root.querySelector('[aria-label="Router name"]');
	draft.value = 'office';
	pw.value = 'short';
	confirm.value = 'other';
	const reveal = form.querySelector('.u-pw-reveal');
	reveal.click();
	assert.equal(reveal.getAttribute('aria-label'), 'Hide password');
	assert.equal(confirm.type, 'password');
	form.requestSubmit();
	assert.equal(form.querySelectorAll('.u-invalid').length, 2);
	assert.equal(calls, 0);
	view.pwToggle.click();
	assert.ok(form.hidden && !view.root.hidden);
	assert.equal(document.activeElement, view.pwToggle);
	assert.equal(window.location.hash, '');
	assert.equal(view.root.querySelector('[aria-label="Router name"]').value, 'office');
	assert.equal(pw.value + confirm.value, '');
	assert.equal(pw.type, 'password');
	assert.equal(form.querySelector('.u-invalid'), null);
});

test('a change requires an exact match and clears both fields on success', async () => {
	const { set, form, document } = setup();
	await tick();
	const [pw, confirm] = form.querySelectorAll('input');
	const calls = [];
	set.setPassword = async (...args) => { calls.push(args); return true; };
	pw.value = 'sample phrase ';
	confirm.value = 'sample phrase';
	form.requestSubmit();
	assert.equal(document.activeElement, confirm);
	assert.equal(confirm.getAttribute('aria-invalid'), 'true');
	assert.equal(calls.length, 0);
	confirm.value = pw.value;
	form.requestSubmit();
	await tick();
	assert.deepEqual(calls, [['root', 'sample phrase ']]);
	assert.match(form.textContent, /Password changed/);
	assert.equal(pw.value + confirm.value, '');
});

test('first password: retry failed saves, block duplicates, keep spaces and clear warnings only on success', async () => {
	const { set, form, document } = setup(true);
	const [pw, confirm] = form.querySelectorAll('input');
	const button = form.querySelector('[type=submit]');
	const status = form.querySelector('[role=status]');
	pw.value = confirm.value = '  a test  ';
	for (const fail of [async () => false, async () => { throw Error('offline'); }]) {
		set.setPassword = fail;
		form.requestSubmit();
		await tick();
		assert.match(status.textContent, /Try again/);
		assert.ok(!button.disabled && document.querySelector('#u-nopw'));
	}
	const calls = [];
	set.setPassword = async (...args) => { calls.push(args); return true; };
	form.requestSubmit();
	form.requestSubmit();
	assert.ok(button.disabled && pw.disabled && confirm.disabled);
	await tick();
	assert.deepEqual(calls, [['root', '  a test  ']]);
	assert.equal(pw.value + confirm.value, '');
	assert.equal(document.querySelector('#u-nopw, .u-setpw, .u-sinfo.warn'), null);
	assert.equal(button.textContent, 'Change Password');
	assert.match(status.textContent, /Password set/);
});

test('WiFi country is shown and saved only with a writable WiFi route', () => {
	const radios = [{ '.name': 'radio0', country: 'IN' }, { '.name': 'radio1', country: 'DE' }];
	const configure = (routes) => {
		const { view, uci, set, document } = setup(false, '', undefined, routes);
		const writes = [];
		uci.sections = (conf, type) => {
			if (conf === 'wireless' && type === 'wifi-device') return radios;
			if (conf === 'system' && type === 'system') return [{ '.name': 'cfg01', hostname: 'Router', zonename: 'UTC' }];
			return [];
		};
		uci.get = (conf, sid, opt) => conf === 'system' && sid === 'cfg01' ? (opt ? { hostname: 'Router', zonename: 'UTC' }[opt] : { hostname: 'Router' }) : null;
		uci.set = (...args) => writes.push(['set', ...args]);
		uci.unset = (...args) => writes.push(['unset', ...args]);
		uci.add = (...args) => writes.push(['add', ...args]);
		view.countries = [{ iso3166: 'IN', country: 'India' }, { iso3166: 'DE', country: 'Germany' }];
		return { view, set, document, writes };
	};
	const values = { hostname: 'Router', zonename: 'UTC', country: 'DE', ntp: true, servers: ['a.example.org'], ntpd: false };

	const denied = configure({ wifi: false, onboarding: true });
	const deniedGeneral = denied.view.general();
	assert.equal(deniedGeneral.querySelector('[aria-label="Country or region"]'), null);
	let saved;
	denied.set.editor = (o) => { saved = o; return denied.document.createElement('div'); };
	denied.view.general();
	saved.save(values);
	assert.equal(denied.writes.some(([op, conf]) => op === 'set' && conf === 'wireless'), false);

	const allowed = configure({ wifi: true, onboarding: true });
	const allowedGeneral = allowed.view.general();
	assert.ok(allowedGeneral.querySelector('[aria-label="Country or region"]'));
	allowed.set.editor = (o) => { saved = o; return allowed.document.createElement('div'); };
	allowed.view.general();
	saved.save(values);
	assert.deepEqual(allowed.writes.filter(([op, conf, sid, opt]) => op === 'set' && conf === 'wireless' && opt === 'country').map(([, , sid, , val]) => [sid, val]),
		[['radio0', 'DE'], ['radio1', 'DE']]);
});

test('Guided setup link requires a writable onboarding route', () => {
	const linkFor = (routes) => {
		const { view } = setup(false, '', undefined, routes);
		return [...view.root.querySelectorAll('[data-sec="controls"] a')].map(a => a.getAttribute('href'));
	};
	assert.ok(linkFor({ wifi: true, onboarding: true }).includes('/admin/settings/onboarding'));
	assert.equal(linkFor({ wifi: true, onboarding: false }).includes('/admin/settings/onboarding'), false);
});

test('read-only Management hides password, settings, update and restart mutations', () => {
	const { view, document } = setup(false, '', async enabled => ({ enabled }), { wifi: true, onboarding: true, management: false });
	assert.equal(view.managementWritable, false);
	assert.match(view.root.textContent, /Changing the password requires administrator write access/);
	assert.equal(view.root.querySelector('#u-admin-password'), null);
	assert.equal(view.root.querySelector('.u-mgmt-toggle'), null);
	assert.match(view.root.textContent, /Changing router settings requires administrator write access/);
	assert.doesNotMatch(view.root.textContent, /ISP lookup/);
	assert.equal(view.root.querySelector('[data-sec="controls"] .u-danger'), null);
	assert.ok(view.root.querySelector('[data-sec="controls"] a[href="/admin/settings/onboarding"]'));
	assert.equal(document.querySelector('.u-mgmt-pw'), null);
});

test('VPN packages are listed only when the VPN add-on reports them', () => {
	const row = (missing) => setup(false, '', undefined, undefined, { missing }).view.root.querySelector('[data-feature="vpn"]');
	assert.equal(row({ live: [] }), null);
	const shown = row({ live: [], vpn: [ 'luci-proto-wireguard', 'wireguard-tools' ] });
	assert.equal(shown.textContent, 'VPN serverNeeds extra packagesPackages: luci-proto-wireguard, wireguard-tools');
});

test('feature dependencies say packages installed instead of implying AdGuard Home itself is installed', () => {
	const h = setup(false, '', undefined, undefined, {
		missing: { protection: [], protection_pairing: [] },
		inventory: { mode: 'core', capabilities: {}, packages: [ { id: 'adguard', installed: false, state: 'available' } ] }
	});
	const row = h.view.root.querySelector('[data-feature="protection"]');
	assert.equal(row.textContent, 'AdGuard Home connection packagesPackages installed');
	assert.doesNotMatch(h.view.root.textContent, /AdGuard Home connectionInstalled/);
	assert.match(h.view.root.querySelector('[data-feature="protection_pairing"]').textContent, /Packages installed/);
});

test('feature dependencies show protection names and install missing packages only after confirmation', async () => {
	let h;
	h = setup(false, '', undefined, undefined, {
		missing: { live: ['ucode-mod-uloop'], protection: ['ucode-mod-socket'], protection_pairing: ['ucode-mod-socket'] },
		handlers: {
			feature_review: (feature) => {
				assert.equal(feature, 'live');
				return { ok: true, feature, name: 'Live traffic stream', packages: ['ucode-mod-uloop'],
					missing: ['ucode-mod-uloop'], blockers: [], warnings: [], can_apply: true, reason: null, steps: [] };
			},
			feature_apply: (feature, confirm) => {
				assert.equal(feature, 'live');
				assert.equal(confirm, true);
				h.setMissing({ live: [], protection: ['ucode-mod-socket'], protection_pairing: ['ucode-mod-socket'] });
				return { ok: true, accepted: true, job: { id: 'job-live', done: false } };
			},
			job_status: (id) => ({ id, done: true, ok: true, steps: [] })
		}
	});
	h.view.jobPollMs = 0;
	const row = (id) => h.view.root.querySelector(`[data-feature="${id}"]`);
	for (const id of ['live', 'protection', 'protection_pairing']) assert.ok(row(id), id);
	assert.equal(row('live').textContent, 'Live traffic streamNeeds extra packagesPackages: ucode-mod-uloop');
	assert.equal(row('protection').textContent, 'AdGuard Home connection packagesNeeds extra packagesPackages: ucode-mod-socket');
	assert.equal(row('protection_pairing').textContent, 'AdGuard Home router sign-in packagesNeeds extra packagesPackages: ucode-mod-socket');
	assert.doesNotMatch(row('protection_pairing').textContent, /Packages installed/);
	assert.equal(h.calls.feature_review.length, 0);
	const button = h.view.root.querySelector('[data-feature-action="install"][data-feature="live"]');
	assert.ok(button);
	assert.equal(button.textContent, 'Install required packages');
	button.click();
	await tick(); await tick();
	assert.deepEqual(h.calls.feature_review, [ [ 'live' ] ]);
	const dialog = h.document.querySelector('dialog');
	assert.ok(dialog);
	assert.match(dialog.textContent, /Only these packages will be installed: ucode-mod-uloop/);
	assert.match(dialog.textContent, /No settings or services will be changed/);
	assert.deepEqual([...dialog.querySelectorAll('button')].map(b => b.textContent), ['Cancel', 'Install packages']);
	assert.equal(h.calls.feature_apply.length, 0);
	[...dialog.querySelectorAll('button')].find(b => b.textContent === 'Install packages').click();
	await tick(); await tick(); await tick();
	assert.deepEqual(h.calls.feature_apply, [ [ 'live', true ] ]);
	assert.deepEqual(h.calls.job_status, [ [ 'job-live' ] ]);
	assert.equal(h.calls.dependencies, 1);
	const notice = h.view.root.querySelector('.u-feat-body [role="status"]');
	assert.equal(notice.textContent, 'Required packages installed.');
	assert.equal(row('live').textContent, 'Live traffic streamPackages installed');
	assert.equal(h.view.root.querySelector('[data-feature-action="install"][data-feature="live"]'), null);
	assert.equal(row('protection').textContent, 'AdGuard Home connection packagesNeeds extra packagesPackages: ucode-mod-socket');
	assert.equal(row('protection_pairing').textContent, 'AdGuard Home router sign-in packagesNeeds extra packagesPackages: ucode-mod-socket');
});

test('feature install failures refresh dependencies and report the router reason without fake success', async () => {
	const h = setup(false, '', undefined, undefined, {
		missing: { history: [ 'luci-app-statistics', 'rrdtool1' ] },
		handlers: {
			feature_review: () => ({ ok: true, can_apply: true, missing: [ 'luci-app-statistics', 'rrdtool1' ],
				packages: [ 'luci-app-statistics', 'rrdtool1' ], blockers: [], warnings: [], steps: [] }),
			feature_apply: () => ({ ok: false, reason: 'Package feeds are offline.', blockers: [ 'Package feeds are offline.' ] })
		}
	});
	h.view.root.querySelector('[data-feature-action="install"][data-feature="history"]').click();
	await tick(); await tick();
	const dialog = h.document.querySelector('dialog');
	[...dialog.querySelectorAll('button')].find(b => b.textContent === 'Install packages').click();
	await tick(); await tick();
	assert.equal(h.calls.dependencies, 1);
	const notice = h.view.root.querySelector('.u-feat-body [role="alert"]');
	assert.ok(notice);
	assert.match(notice.textContent, /Package feeds are offline\./);
	assert.match(h.view.root.textContent, /Settings > Software/);
	assert.match(h.view.root.textContent, /standard package manager/);
	assert.doesNotMatch(h.view.root.textContent, /Required packages installed\./);
	assert.equal(h.view.root.querySelector('[data-feature="history"]').textContent, 'Historical throughputNeeds extra packagesPackages: luci-app-statistics, rrdtool1');
	assert.ok(h.view.root.querySelector('[data-feature-action="install"][data-feature="history"]'));

	const jobFailure = setup(false, '', undefined, undefined, {
		missing: { activity: [ 'nlbwmon' ] },
		handlers: {
			feature_review: () => ({ ok: true, can_apply: true, missing: [ 'nlbwmon' ], packages: [ 'nlbwmon' ],
				blockers: [], warnings: [], steps: [] }),
			feature_apply: () => ({ ok: true, accepted: true, job: { id: 'job-fail', done: false } }),
			job_status: () => ({ id: 'job-fail', done: true, ok: false, reason: 'Disk full.', steps: [] })
		}
	});
	jobFailure.view.jobPollMs = 0;
	jobFailure.view.root.querySelector('[data-feature-action="install"][data-feature="activity"]').click();
	await tick(); await tick();
	const failDialog = jobFailure.document.querySelector('dialog');
	[...failDialog.querySelectorAll('button')].find(b => b.textContent === 'Install packages').click();
	await tick(); await tick(); await tick();
	const jobNotice = jobFailure.view.root.querySelector('.u-feat-body [role="alert"]');
	assert.ok(jobNotice);
	assert.match(jobNotice.textContent, /Disk full\./);
	assert.doesNotMatch(jobFailure.view.root.textContent, /Required packages installed\./);
	assert.equal(jobFailure.view.root.querySelector('[data-feature="activity"]').textContent, 'Traffic accountingNeeds extra packagesPackages: nlbwmon');
	assert.ok(jobFailure.view.root.querySelector('[data-feature-action="install"][data-feature="activity"]'));
});

test('feature install review blockers and read-only sessions show manual alternatives without controls', async () => {
	const blocked = setup(false, '', undefined, undefined, {
		missing: { activity: [ 'nlbwmon' ] },
		handlers: {
			feature_review: () => ({ ok: false, can_apply: false, reason: 'Package list is unavailable.',
				blockers: [ 'Package list is unavailable.' ], warnings: [], steps: [] })
		}
	});
	blocked.view.root.querySelector('[data-feature-action="install"][data-feature="activity"]').click();
	await tick(); await tick();
	assert.equal(blocked.calls.feature_review.length, 1);
	assert.equal(blocked.calls.feature_apply.length, 0);
	assert.equal(blocked.document.querySelector('dialog'), null);
	const text = blocked.view.root.textContent;
	assert.match(text, /Package list is unavailable\./);
	assert.match(text, /Settings > Software/);
	assert.match(text, /standard package manager/);
	assert.equal(blocked.view.root.querySelector('[data-feature-action="install"][data-feature="activity"]'), null);

	const readOnly = setup(false, '', undefined, { wifi: true, onboarding: true, management: false }, {
		missing: { activity: [ 'nlbwmon' ], protection: [ 'ucode-mod-socket' ], protection_pairing: [ 'ucode-mod-socket' ] }
	});
	assert.equal(readOnly.view.root.querySelectorAll('[data-feature-action]').length, 0);
	assert.equal(readOnly.view.root.querySelector('[data-feature="activity"]').textContent, 'Traffic accountingNeeds extra packagesPackages: nlbwmon');
	assert.equal(readOnly.view.root.querySelector('[data-feature="protection"]').textContent, 'AdGuard Home connection packagesNeeds extra packagesPackages: ucode-mod-socket');
	assert.equal(readOnly.view.root.querySelector('[data-feature="protection_pairing"]').textContent, 'AdGuard Home router sign-in packagesNeeds extra packagesPackages: ucode-mod-socket');
	assert.doesNotMatch(readOnly.view.root.querySelector('[data-feature="protection_pairing"]').textContent, /Packages installed/);
	assert.match(readOnly.view.root.textContent, /Settings > Software/);
	assert.ok(readOnly.view.root.querySelector('.u-feat-body a[href="/admin/system/package-manager"]'));
	assert.equal(readOnly.calls.feature_review.length, 0);
});

test('feature review transport failures keep retry available and retrying clears the failure', async () => {
	let attempts = 0;
	const h = setup(false, '', undefined, undefined, {
		missing: { live: [ 'ucode-mod-uloop' ] },
		handlers: {
			feature_review: () => {
				attempts++;
				if (attempts === 1) throw new Error('offline');
				return { ok: true, can_apply: true, missing: [ 'ucode-mod-uloop' ], packages: [ 'ucode-mod-uloop' ],
					blockers: [], warnings: [], steps: [] };
			}
		}
	});
	h.view.root.querySelector('[data-feature-action="install"][data-feature="live"]').click();
	await tick(); await tick();
	assert.equal(attempts, 1);
	assert.equal(h.view.featureState.live.blocked, false);
	assert.match(h.view.root.textContent, /Could not check the required packages\. Check the router connection and try again\./);
	assert.match(h.view.root.textContent, /Settings > Software/);
	const retry = h.view.root.querySelector('[data-feature-action="install"][data-feature="live"]');
	assert.ok(retry);
	retry.click();
	await tick(); await tick();
	assert.equal(attempts, 2);
	assert.equal(h.view.featureState.live.blocked, false);
	assert.doesNotMatch(h.view.root.textContent, /Could not check the required packages/);
	assert.ok(h.document.querySelector('dialog'));
});

test('protection package installs that still need rpcd reload show the manual reload instruction', async () => {
	const stillMissing = setup(false, '', undefined, undefined, {
		missing: { protection: [ 'ucode-mod-socket' ] },
		handlers: {
			feature_review: () => ({ ok: true, can_apply: true, missing: [ 'ucode-mod-socket' ], packages: [ 'ucode-mod-socket' ], blockers: [], warnings: [], steps: [] }),
			feature_apply: () => ({ ok: true, accepted: true, job: { id: 'job-still', done: false } }),
			job_status: (id) => ({ id, done: true, ok: true, applied: true, reloaded: false, steps: [] })
		}
	});
	stillMissing.view.jobPollMs = 0;
	stillMissing.view.root.querySelector('[data-feature-action="install"][data-feature="protection"]').click();
	await tick(); await tick();
	await confirmInstall(stillMissing);
	const stillNotice = stillMissing.view.root.querySelector('.u-feat-body [role="alert"]');
	assert.ok(stillNotice);
	assert.match(stillNotice.textContent, /still missing: ucode-mod-socket/);
	assert.match(stillNotice.textContent, /\/etc\/init\.d\/rpcd reload/);
	assert.match(stillNotice.textContent, /restart the router/);
	assert.match(stillNotice.textContent, /then refresh/);
	assert.doesNotMatch(stillNotice.textContent, /Required packages installed\./);
	assert.equal(stillMissing.view.root.querySelector('[data-feature="protection"]').textContent, 'AdGuard Home connection packagesNeeds extra packagesPackages: ucode-mod-socket');

	const reloadFailed = setup(false, '', undefined, undefined, {
		missing: { protection_pairing: [ 'ucode-mod-socket' ] },
		handlers: {
			feature_review: () => ({ ok: true, can_apply: true, missing: [ 'ucode-mod-socket' ], packages: [ 'ucode-mod-socket' ], blockers: [], warnings: [], steps: [] }),
			feature_apply: () => ({ ok: true, accepted: true, job: { id: 'job-reload', done: false } }),
			job_status: (id) => ({ id, done: true, ok: false, error: 'reload_failed', reason: 'Could not reload rpcd after installing packages.', steps: [] })
		}
	});
	reloadFailed.view.jobPollMs = 0;
	reloadFailed.view.root.querySelector('[data-feature-action="install"][data-feature="protection_pairing"]').click();
	await tick(); await tick();
	await confirmInstall(reloadFailed);
	const failedNotice = reloadFailed.view.root.querySelector('.u-feat-body [role="alert"]');
	assert.ok(failedNotice);
	assert.match(failedNotice.textContent, /Could not reload rpcd after installing packages\./);
	assert.match(failedNotice.textContent, /\/etc\/init\.d\/rpcd reload/);
	assert.match(failedNotice.textContent, /restart the router/);
	assert.doesNotMatch(failedNotice.textContent, /Required packages installed\./);
	assert.equal(reloadFailed.view.root.querySelector('[data-feature="protection_pairing"]').textContent, 'AdGuard Home router sign-in packagesNeeds extra packagesPackages: ucode-mod-socket');

	const unsupported = setup(false, '', undefined, undefined, {
		missing: { protection_pairing: [ 'ucode-mod-socket' ] },
		handlers: {
			feature_review: () => ({ ok: true, can_apply: true, missing: [ 'ucode-mod-socket' ], packages: [ 'ucode-mod-socket' ], blockers: [], warnings: [], steps: [] }),
			feature_apply: () => { unsupported.setMissing({}); return { ok: true, accepted: true, job: { id: 'job-unsupported', done: false } }; },
			job_status: (id) => ({ id, done: true, ok: true, applied: true, reloaded: false, steps: [] })
		}
	});
	unsupported.view.jobPollMs = 0;
	unsupported.view.root.querySelector('[data-feature-action="install"][data-feature="protection_pairing"]').click();
	await tick(); await tick();
	await confirmInstall(unsupported);
	const unsupportedNotice = unsupported.view.root.querySelector('.u-feat-body [role="alert"]');
	assert.ok(unsupportedNotice);
	assert.match(unsupportedNotice.textContent, /Required packages installed\./);
	assert.match(unsupportedNotice.textContent, /\/etc\/init\.d\/rpcd reload/);
	assert.match(unsupportedNotice.textContent, /restart the router/);
});

test('feature job polling retries transient RPC errors and keeps not_found, persistent failure and timeout behavior', async () => {
	let polls = 0;
	const transient = setup(false, '', undefined, undefined, {
		missing: { history: [ 'luci-app-statistics' ] },
		handlers: {
			feature_review: () => ({ ok: true, can_apply: true, missing: [ 'luci-app-statistics' ], packages: [ 'luci-app-statistics' ], blockers: [], warnings: [], steps: [] }),
			feature_apply: () => { transient.setMissing({ history: [] }); return { ok: true, accepted: true, job: { id: 'job-transient', done: false } }; },
			job_status: async (id) => {
				polls++;
				if (polls < 3) throw new Error('rpc temporarily unavailable');
				return { id, done: true, ok: true, steps: [] };
			}
		}
	});
	transient.view.jobPollMs = 0;
	transient.view.root.querySelector('[data-feature-action="install"][data-feature="history"]').click();
	await tick(); await tick();
	await confirmInstall(transient);
	assert.equal(polls, 3);
	assert.deepEqual(transient.calls.job_status, [ [ 'job-transient' ], [ 'job-transient' ], [ 'job-transient' ] ]);
	assert.equal(transient.view.root.querySelector('.u-feat-body [role="status"]').textContent, 'Required packages installed.');
	assert.equal(transient.view.root.querySelector('[data-feature="history"]').textContent, 'Historical throughputPackages installed');
	assert.doesNotMatch(transient.view.root.textContent, /Could not check the progress/);

	let persistentPolls = 0;
	const persistent = setup(false, '', undefined, undefined, {
		missing: { history: [ 'luci-app-statistics' ] },
		handlers: {
			feature_review: () => ({ ok: true, can_apply: true, missing: [ 'luci-app-statistics' ], packages: [ 'luci-app-statistics' ], blockers: [], warnings: [], steps: [] }),
			feature_apply: () => ({ ok: true, accepted: true, job: { id: 'job-persistent', done: false } }),
			job_status: async () => { persistentPolls++; throw new Error('rpc offline'); }
		}
	});
	persistent.view.jobPollMs = 0;
	persistent.view.root.querySelector('[data-feature-action="install"][data-feature="history"]').click();
	await tick(); await tick();
	await confirmInstall(persistent);
	assert.equal(persistentPolls, 3);
	const persistentNotice = persistent.view.root.querySelector('.u-feat-body [role="alert"]');
	assert.ok(persistentNotice);
	assert.match(persistentNotice.textContent, /Could not check the progress of this change\. Check the router connection\./);
	assert.doesNotMatch(persistent.view.root.textContent, /Required packages installed\./);
	assert.equal(persistent.view.root.querySelector('[data-feature="history"]').textContent, 'Historical throughputNeeds extra packagesPackages: luci-app-statistics');

	const notFound = setup(false, '', undefined, undefined, {
		missing: { history: [ 'luci-app-statistics' ] },
		handlers: {
			feature_review: () => ({ ok: true, can_apply: true, missing: [ 'luci-app-statistics' ], packages: [ 'luci-app-statistics' ], blockers: [], warnings: [], steps: [] }),
			feature_apply: () => ({ ok: true, accepted: true, job: { id: 'job-not-found', done: false } }),
			job_status: () => ({ ok: false, error: 'not_found', reason: 'No matching job was found.' })
		}
	});
	notFound.view.jobPollMs = 0;
	notFound.view.root.querySelector('[data-feature-action="install"][data-feature="history"]').click();
	await tick(); await tick();
	await confirmInstall(notFound);
	assert.equal(notFound.calls.job_status.length, 1);
	assert.match(notFound.view.root.querySelector('.u-feat-body [role="alert"]').textContent, /No matching job was found\./);
	assert.doesNotMatch(notFound.view.root.textContent, /Required packages installed\./);

	const timedOut = setup(false, '', undefined, undefined, {
		missing: { history: [ 'luci-app-statistics' ] },
		handlers: {
			feature_review: () => ({ ok: true, can_apply: true, missing: [ 'luci-app-statistics' ], packages: [ 'luci-app-statistics' ], blockers: [], warnings: [], steps: [] }),
			feature_apply: () => ({ ok: true, accepted: true, job: { id: 'job-timeout', done: false } }),
			job_status: (id) => ({ id, done: false, ok: null, steps: [] })
		}
	});
	timedOut.view.jobTimeoutMs = 0;
	timedOut.view.jobPollMs = 0;
	timedOut.view.root.querySelector('[data-feature-action="install"][data-feature="history"]').click();
	await tick(); await tick();
	await confirmInstall(timedOut);
	assert.equal(timedOut.calls.job_status.length, 1);
	assert.match(timedOut.view.root.querySelector('.u-feat-body [role="alert"]').textContent, /The change is still running\. Reload this page to check the result\./);
});


test('dependency refresh accepts an unwrapped map and replaces the old missing list', async () => {
	const h = setup(false, '', undefined, undefined, {
		missing: { history: [ 'old-package' ] },
		handlers: { dependencies: () => ({ history: [], live: [ 'new-package' ] }) }
	});
	assert.equal(await h.view.refreshDependencies(), true);
	assert.deepEqual(h.view.missing, { history: [], live: [ 'new-package' ] });
	h.view.drawFeatures();
	assert.match(h.view.featureBody.textContent, /Needs extra packages/);
	assert.match(h.view.featureBody.textContent, /Packages: new-package/);
	assert.doesNotMatch(h.view.featureBody.textContent, /old-package/);
	assert.equal(h.view.featureBody.querySelector('[data-feature="live"] [data-tip]'), null);
});

test('read-only Management keeps the password notice visible and skips missing form focus', () => {
	const { view, document, window } = setup(false, '#password', async (enabled) => ({ enabled }),
		{ wifi: true, onboarding: true, management: false });
	assert.equal(view.managementWritable, false);
	const notice = [...view.root.querySelectorAll('[data-sec="password"] p')]
		.find((p) => /Changing the password requires administrator write access/.test(p.textContent));
	assert.ok(notice);
	assert.equal(notice.hidden, false);
	assert.equal(view.root.querySelector('#u-admin-password'), null);
	assert.equal(view.root.querySelector('.u-mgmt-toggle'), null);
	window.location.hash = '#backups';
	view.jump();
	assert.equal(notice.hidden, false);
});

test('read-only preferences ignore changes without an ISP field', () => {
	let saves = 0;
	const { view } = setup(false, '', async () => { saves++; return { enabled: false }; },
		{ wifi: true, onboarding: true, management: false });
	const chip = view.root.querySelector('.u-chips [role="radio"][aria-checked="false"]');
	assert.ok(chip);
	chip.click();
	assert.equal(saves, 0);
});

test('Updates explains when the installed version is newer than the release channel', () => {
	const base = { status: 'ok', newer: false, notes: [], checked: 100, auto: true, key_configured: true, can_install: false, why: null, job: null };
	const { document } = setup(false, '', undefined, undefined, { updates: { ...base, current: '1.1.0-r29', latest: '1.1.0-r26' } });
	const text = document.querySelector('[data-sec="updates"]').textContent;
	assert.match(text, /Installed version is newer than the release channel \(1\.1\.0-r29 > 1\.1\.0-r26\)\./);
	assert.doesNotMatch(text, /Up to date/);

	const unknown = setup(false, '', undefined, undefined, { updates: { ...base, current: null, latest: '1.1.0-r26' } });
	const unknownText = unknown.document.querySelector('[data-sec="updates"]').textContent;
	assert.match(unknownText, /Unknown/);
	assert.doesNotMatch(unknownText, /Installed version is newer/);
	assert.doesNotMatch(unknownText, /Up to date/);
});

test('Guided setup is a top-level Management action gated by onboarding access', () => {
	const writable = setup(false, '', undefined, { wifi: true, onboarding: true });
	const header = writable.view.root.querySelector('.u-mgmt-title .u-mgmt-setup');
	assert.ok(header);
	assert.equal(header.getAttribute('href'), '/admin/settings/onboarding');
	assert.equal(header.textContent, 'Guided setup');

	const denied = setup(false, '', undefined, { wifi: true, onboarding: false });
	assert.equal(denied.view.root.querySelector('.u-mgmt-title .u-mgmt-setup'), null);
	assert.equal(denied.view.root.querySelector('[data-sec="controls"] a[href="/admin/settings/onboarding"]'), null);
});
