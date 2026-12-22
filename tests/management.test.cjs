const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

function setup(first = false, hash = '#password', saveIsp) {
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
	const env = {
		E, _: s => s, view: { extend: x => x }, rpc: { declare: ({ method }) => method === 'set_settings' ? saveIsp : null, getSessionID: () => 'test-session' },
		ui: { addNotification: (_, node) => document.body.append(node),
			showModal: (title, children) => { modal.replaceChildren(title, ...children); document.body.append(modal); }, hideModal: () => modal.remove() },
		baseclass: { extend: x => x.__init__ ? Object.assign(function (...args) { x.__init__.apply(this, args); }, { prototype: x }) : x },
		dom: { content: (el, children) => el.replaceChildren(...[children].flat()) },
		data: { icon: () => '', store: () => null, fmtBytes: n => `${n} B` },
		uci: { sections: () => [], get: () => null },
		L: { env: { cgi_base: '/cgi-bin' }, resolveDefault: (p, fallback) => p.catch(() => fallback), url: s => '/' + s, toArray: value => value ?? [] },
		requestAnimationFrame: fn => window.queueMicrotask(fn)
	};
	const load = name => window.Function(...Object.keys(env), fs.readFileSync(`overlay/www/luci-static/resources/${name}.js`, 'utf8'))(...Object.values(env));
	env.set = load('cortex/set');
	const view = load('view/cortex/set/management');
	document.body.append(view.render([null, null, {}, [], {}, {}, saveIsp ? { enabled: true } : null, {}]));
	return { window, document, view, uci: env.uci, set: env.set, form: document.querySelector('.u-mgmt-pw') };
}

const tick = () => new Promise(setImmediate);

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
	for (const text of ['Unknown', 'Installed', 'Missing: luci-app-statistics']) assert.ok(features.includes(text));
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

test('backup posts to the router and cancelling restart returns focus without rebooting', () => {
	const { document, window, set } = setup(false, '#backups');
	let post, reboots = 0;
	window.HTMLFormElement.prototype.submit = function () { post = [this.method, this.action, this.elements.sessionid.value]; };
	document.querySelector('[data-sec="backups"] button').click();
	assert.deepEqual(post, ['post', 'https://router.test/cgi-bin/cgi-backup', 'test-session']);
	assert.equal(document.querySelector('input[name=sessionid]'), null);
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
