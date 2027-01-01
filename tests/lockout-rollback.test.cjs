// NODE_PATH=/tmp/ewrt-kit/nm/node_modules node --test tests/lockout-rollback.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const format = function (...args) {
	return this.replace(/%(?:\.\d+)?[sd]|%\.\d+f/g, (m) => {
		const v = args.shift();
		if (m.endsWith('f')) return Number(v).toFixed(Number(m.match(/\.(\d+)f/)[1]));
		return v;
	});
};
String.prototype.format ||= format;
const _ = (s) => s;
const delay = (ms) => new Promise((ok) => setTimeout(ok, ms));

function makeDom() {
	const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://192.168.1.1/cgi-bin/luci/admin/network/network' });
	const { window } = dom;
	const { document } = window;
	window.String.prototype.format = format;
	function E(tag, attrs, children = []) {
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (typeof val === 'function') el.addEventListener(key, val);
			else if (val != null && val !== false) el.setAttribute(key, val);
		}
		for (const c of [children].flat(Infinity)) {
			if (c == null || c === false) continue;
			el.append(c.nodeType ? c : document.createTextNode(String(c)));
		}
		return el;
	}
	return { window, document, E };
}

function textOf(node) {
	if (Array.isArray(node)) return node.map(textOf).join(' ');
	if (typeof node === 'string') return node;
	return node ? node.textContent || '' : '';
}

function findButton(node, label) {
	if (Array.isArray(node)) {
		for (const n of node) {
			const b = findButton(n, label);
			if (b) return b;
		}
		return null;
	}
	return Array.from(node?.querySelectorAll?.('button') || []).find((b) => textOf(b).trim() === label);
}

function loadModule(file, env) {
	return Function(...Object.keys(env), fs.readFileSync(path.join(resources, file), 'utf8'))(...Object.values(env));
}

function loadSet(opts = {}) {
	const { window, document, E } = makeDom();
	const calls = { request: [], modals: [], apply: 0 };
	const ui = Object.assign({
		showModal(title, children) { calls.modals.push({ title, children }); return children; },
		hideModal() {},
		pingDevice() { return Promise.resolve(); },
		changes: { init: async () => {}, apply: async () => { calls.apply++; } },
		addNotification() {}
	}, opts.ui || {});
	const location = Object.assign({
		host: '192.168.1.1', hostname: '192.168.1.1', protocol: 'http:',
		pathname: '/cgi-bin/luci/admin/network/network', search: '', hash: '',
		assign(url) { this.href = url; }
	}, opts.location || {});
	const env = {
		window, document, location, E, _,
		fetch: opts.fetch || (() => Promise.reject(new Error('offline'))),
		baseclass: { extend: (o) => o },
		dom: { content(el, v) { el.textContent = ''; if (v != null && v !== '') el.append(v.nodeType ? v : document.createTextNode(String(v))); } },
		uci: { save: async () => {}, get() {}, sections: () => [], unload() {}, load: async () => {} },
		ui,
		rpc: { declare: () => async () => ({}) },
		data: { IP4: /^[\d.]+$/, ip2n: () => 0, n2ip: () => '0.0.0.0', v6expand: (x) => x, icon: () => E('i') },
		L: {
			env: Object.assign({ sessionid: 'sid', token: 'tok', apply_rollback: 2 }, opts.env || {}),
			url: (p) => `/cgi-bin/luci/${p}`,
			Request: { request: opts.request || (async () => ({ status: 204 })) }
		}
	};
	const set = loadModule('cortex/set.js', env);
	return { set, E, calls, ui, location, document, env, window };
}

const applyOk = (calls, token = 'rb') => async (url, options) => {
	calls.request.push({ url, options });
	if (url.endsWith('admin/uci/apply_rollback')) return { status: 200, json: () => ({ token }) };
	return { status: 204 };
};

test('applyRollback confirms a same-origin change at the current address and stays on it', async () => {
	const h = loadSet({ request: applyOk({ request: [] }) });
	const ok = await h.set.applyRollback();
	assert.equal(ok, true);
	assert.equal(h.location.href, 'http://192.168.1.1/cgi-bin/luci/admin/network/network');
});

test('applyRollback follows the new address, confirms there, and opens it', async () => {
	const requests = [];
	const fetches = [];
	const h = loadSet({
		location: { hash: '#networks' },
		request: async (url, options) => {
			requests.push({ url, options });
			assert.match(url, /admin\/uci\/apply_rollback$/);
			return { status: 200, json: () => ({ token: 'rb-token' }) };
		},
		fetch: async (url, options) => { fetches.push({ url, options }); return { type: 'opaque' }; }
	});
	const ok = await h.set.applyRollback('192.168.2.1');
	assert.equal(ok, true);
	assert.equal(fetches.length, 1);
	assert.equal(fetches[0].url, 'http://192.168.2.1/cgi-bin/luci/admin/uci/confirm?token=rb-token');
	assert.equal(fetches[0].options.method, 'POST');
	assert.equal(fetches[0].options.mode, 'no-cors');
	assert.equal(fetches[0].options.body, 'token=rb-token');
	assert.equal(h.location.href, 'http://192.168.2.1/cgi-bin/luci/admin/network/network#networks');
	assert.match(textOf(h.calls.modals[0].children), /192\.168\.2\.1/);
});

test('applyRollback puts the old settings back by itself when the new address never confirms', async () => {
	let pings = 0;
	const h = loadSet({
		env: { apply_rollback: 1 },
		request: async () => ({ status: 200, json: () => ({ token: 'rb' }) }),
		fetch: async () => { throw new Error('unreachable'); },
		ui: { pingDevice: async () => { pings++; if (pings < 2) throw new Error('down'); } }
	});
	const ok = await h.set.applyRollback('192.168.2.1');
	assert.equal(ok, false);
	assert.deepEqual(h.calls.modals.map((m) => m.title), [ 'Moving to the new address', 'Putting the old settings back', 'Old settings restored' ]);
	const last = h.calls.modals[2].children;
	assert.match(textOf(last), /did not answer at http:\/\/192\.168\.2\.1\/ within 1 seconds/);
	assert.match(textOf(last), /old settings are back/);
	const button = findButton(last, 'Open http://192.168.1.1/');
	assert.ok(button);
	button.dispatchEvent(new h.document.defaultView.Event('click'));
	assert.equal(h.location.href, 'http://192.168.1.1/cgi-bin/luci/admin/network/network');
});

test('applyRollback reports a refused apply and does not pretend to wait', async () => {
	const h = loadSet({ request: async () => ({ status: 403 }) });
	await assert.rejects(() => h.set.applyRollback('192.168.2.1'), /did not accept the changes \(403\)/);
	assert.equal(h.calls.modals.length, 0);
});

test('set.editor uses the page apply hook instead of LuCI apply when given', async () => {
	const h = loadSet();
	let applied = 0;
	const form = {
		node: h.E('div'), dirty: () => true, validate: () => true, values: () => ({}),
		markClean() {}, refresh() {}, addEventListener() {}
	};
	const panel = h.set.editor({ form, back() {}, save: async () => {}, apply: () => { applied++; } });
	findButton(panel, 'Apply Changes').dispatchEvent(new h.window.Event('click'));
	await delay(10);
	assert.equal(applied, 1);
	assert.equal(h.calls.apply, 0);

	const plain = h.set.editor({ form, back() {}, save: async () => {} });
	findButton(plain, 'Apply Changes').dispatchEvent(new h.window.Event('click'));
	await delay(10);
	assert.equal(applied, 1);
	assert.equal(h.calls.apply, 1);
});

test('wifiwanui move warns about the new address and applies with rollback', async () => {
	const { window, document, E } = makeDom();
	const calls = { move: [], save: 0, rollback: [], modals: [] };
	let network = { '.name': 'lan', ipaddr: '192.168.1.1', netmask: '255.255.255.0' };
	const ui = {
		showModal(title, children) { calls.modals.push({ title, children }); },
		hideModal() {}
	};
	const wifiwan = {
		radios: () => [], uplink: () => null, isUplink: () => false, remove() {},
		clashBoxes: () => [],
		stageMove(lan, t) { calls.move.push({ lan, t }); }
	};
	const set = {
		cidr: (s) => s?.ipaddr ? `${s.ipaddr}/24` : '',
		pending: async () => 0,
		applyRollback: async (to) => { calls.rollback.push(to); return false; }
	};
	const env = {
		window, document, E, _,
		L: { env: { apply_rollback: 90 } },
		baseclass: { extend: (o) => o },
		dom: { content(el, text) { el.textContent = text; } },
		uci: { get: () => network, save: async () => { calls.save++; } },
		ui, set, wifiwan, repeater: {}, radio: {},
		data: { icon: () => E('i'), netLabel: (x) => x.toUpperCase(), BAND: {}, bandOf: () => '2g' }
	};
	const wwui = loadModule('cortex/wifiwanui.js', env);
	const t = { cidr: '192.168.2.1/24', address: '192.168.2.1' };
	wwui.move('lan', t);
	const warning = calls.modals[0];
	assert.equal(warning.title, 'Move LAN');
	assert.match(textOf(warning.children), /http:\/\/192\.168\.2\.1\//);
	assert.match(textOf(warning.children), /old settings come back by themselves/);
	findButton(warning.children, 'Move').dispatchEvent(new window.Event('click'));
	await delay(10);
	assert.equal(calls.save, 1);
	assert.deepEqual(calls.move, [ { lan: 'lan', t } ]);
	assert.deepEqual(calls.rollback, [ '192.168.2.1' ]);
});

test('repeaterui undo applies with rollback and confirms at the LAN address', async () => {
	const { window, document, E } = makeDom();
	const calls = { unstage: 0, rollback: [], modals: [], changes: 0 };
	const ui = {
		showModal(title, children) { calls.modals.push({ title, children }); },
		hideModal() {},
		changes: { init: async () => {}, apply: async () => { calls.changes++; } }
	};
	const lan = { '.name': 'lan', ipaddr: '192.168.1.1', netmask: '255.255.255.0' };
	const set = {
		cidr: (s) => `${s.ipaddr}/24`,
		pending: async () => 0,
		applyRollback: async (to) => { calls.rollback.push(to); return false; }
	};
	const repeater = { unstage() { calls.unstage++; } };
	const env = {
		window, document, location: { hostname: '10.1.1.138', host: '10.1.1.138', protocol: 'http:' },
		E, _,
		L: { env: { apply_rollback: 90 } },
		baseclass: { extend: (o) => o },
		dom: { content(el, text) { el.textContent = text; } },
		uci: { get: (c, s) => c === 'network' && s === 'lan' ? lan : null, sections: () => [], save: async () => {} },
		ui, set, repeater,
		data: { icon: () => E('i'), netLabel: (x) => x.toUpperCase(), BAND: {}, bandOf: () => '2g' }
	};
	const rpui = loadModule('cortex/repeaterui.js', env);
	const r = { lan: 'lan', net: 'wwan', s: { ssid: 'Main' }, radio: 'radio0' };
	const live = [ { interface: 'wwan', 'ipv4-address': [ { address: '10.1.1.138' } ] } ];
	rpui.undo(r, live, true);
	const warning = calls.modals[0];
	assert.equal(warning.title, 'Stop Extending Main');
	assert.match(textOf(warning.children), /automatic rollback/);
	assert.match(textOf(warning.children), /http:\/\/192\.168\.1\.1\//);
	assert.doesNotMatch(textOf(warning.children), /without the automatic rollback/);
	findButton(warning.children, 'Stop Extending').dispatchEvent(new window.Event('click'));
	await delay(10);
	assert.equal(calls.unstage, 1);
	assert.deepEqual(calls.rollback, [ '192.168.1.1' ]);
	assert.equal(calls.changes, 0);
});

test('networks LAN address change is wired to applyRollback with the new IPv4 address', () => {
	const src = fs.readFileSync(path.join(resources, 'view/cortex/set/networks.js'), 'utf8');
	assert.match(src, /const moves = !!\(n && \(n == sess \|\| n == 'lan'\)\);/);
	assert.match(src, /if \(moves && ip && ip != oldIp\)\s+return set\.applyRollback\(ip\);/);
	assert.match(src, /If its address changes, this page follows the new address and confirms it there/);
});

test('applyRollback keeps a rollback copy on the router and clears it after the timeout', async () => {
	const requests = [];
	let pings = 0;
	const h = loadSet({
		env: { apply_rollback: 1 },
		request: async (url, options) => {
			requests.push({ url, options });
			if (url.endsWith('admin/uci/apply_rollback'))
				return { status: 200, json: () => ({ token: 'rb' }) };
			return { status: 204 };
		},
		fetch: async () => { throw new Error('unreachable'); },
		ui: { pingDevice: async () => { pings++; if (pings < 2) throw new Error('down'); } }
	});
	const ok = await h.set.applyRollback('192.168.2.1');
	assert.equal(ok, false);
	const apply = requests.find((r) => r.url.endsWith('admin/uci/apply_rollback'));
	assert.equal(apply.options.query.persist, 1);
	const clears = requests.filter((r) => r.url.endsWith('admin/uci/confirm') && r.options.query.token === 'rb');
	assert.ok(clears.length >= 1, 'sends confirm after the deadline to clear the saved copy');
	assert.match(textOf(h.calls.modals[0].children), /router restarts/);
});

test('the LuCI rollback hook keeps its copy and cron timer on flash', () => {
	const fs = require('node:fs');
	const path = require('node:path');
	const uci = fs.readFileSync(path.join(__dirname, '../overlay/usr/share/ucode/luci/controller/admin/uci.uc'), 'utf8');
	assert.match(uci, /mkdir\(ROLLBACK_DIR, 0o700\)/);
	assert.match(uci, /\/bin\/tar/);
	assert.match(uci, /\/usr\/share\/easywrt\/cortex-rollback\.sh/);
	assert.match(uci, /crontab_update\(/);
	assert.match(uci, /pending\.token == token && time\(\) >= pending\.deadline/);
	assert.match(uci, /rollback_arm\(token, time\(\) \+ wait\)/);
	const scriptPath = path.join(__dirname, '../overlay/usr/share/easywrt/cortex-rollback.sh');
	const sh = fs.readFileSync(scriptPath, 'utf8');
	assert.ok(fs.statSync(scriptPath).mode & 0o111);
	assert.match(sh, /tar -xf "\$BACKUP" -C \//);
	assert.match(sh, /reload_config/);
	assert.match(sh, /cortex-lockout/);
	assert.match(sh, /"\$\(date \+%s\)" -ge "\$DEADLINE"/);
});
