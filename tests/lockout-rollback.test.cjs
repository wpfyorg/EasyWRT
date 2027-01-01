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
	const calls = { request: [], modals: [], apply: 0, arm: [], applyCalls: [], changes: 0 };
	const ui = Object.assign({
		showModal(title, children) { calls.modals.push({ title, children }); return children; },
		hideModal() {},
		pingDevice() { return Promise.resolve(); },
		changes: { init: async () => { calls.changes++; }, apply: async () => { calls.apply++; } },
		addNotification() {}
	}, opts.ui || {});
	const location = Object.assign({
		host: '192.168.1.1', hostname: '192.168.1.1', port: '', protocol: 'http:',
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
		rpc: { declare: (def) => {
			if (def.method === 'rollback_arm')
				return async (timeout, from) => {
					calls.arm.push(from ? { timeout, from } : timeout);
					return opts.arm ? opts.arm(timeout, from) : { ok: true };
				};
			if (def.method === 'rollback_apply')
				return async (sid, timeout) => {
					calls.applyCalls.push({ sid, timeout });
					return opts.applyRollback ? opts.applyRollback(sid, timeout) : { ok: true };
				};
			return async () => ({});
		} },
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
	return { status: 200 };
};

test('applyRollback arms before apply_rollback and confirms a same-origin change', async () => {
	const h = loadSet({ request: applyOk({ request: [] }) });
	const ok = await h.set.applyRollback();
	assert.equal(ok, true);
	assert.deepEqual(h.calls.arm, [ 2 ]);
	assert.equal(h.location.href, 'http://192.168.1.1/cgi-bin/luci/admin/network/network');
	assert.equal(h.calls.changes, 0);
});

test('applyRollback does not apply when arming the rollback copy fails', async () => {
	const requests = [];
	const h = loadSet({
		arm: () => ({ ok: false, error: 'Could not save the current settings. Nothing was changed.' }),
		request: async (url) => { requests.push(url); return { status: 200, json: () => ({ token: 'rb' }) }; }
	});
	await assert.rejects(() => h.set.applyRollback('192.168.2.1'), /Nothing was changed/);
	assert.equal(requests.length, 0);
	assert.equal(h.calls.modals.length, 0);
});

test('applyRollback arms before calling apply_rollback, not after', async () => {
	const events = [];
	const h = loadSet({
		arm: () => { events.push('arm'); return { ok: true }; },
		request: async (url) => {
			events.push(url.endsWith('admin/uci/apply_rollback') ? 'apply' : url);
			return url.endsWith('admin/uci/apply_rollback') ? { status: 200, json: () => ({ token: 'rb' }) } : { status: 200 };
		}
	});
	await h.set.applyRollback();
	assert.deepEqual(events.slice(0, 2), [ 'arm', 'apply' ]);
});

function fastClock(h) {
	const realNow = Date.now;
	let now = realNow();
	Date.now = () => now;
	h.window.setTimeout = (fn, ms) => { now += Math.max(ms || 0, 1); return setTimeout(fn, 0); };
	return () => { Date.now = realNow; };
}

test('applyRollback address change opens the new address and lets the user confirm there', async () => {
	const pings = [];
	const h = loadSet({
		location: { hash: '#networks' },
		applyRollback: async () => ({ ok: true }),
		ui: { pingDevice: async (proto, host) => { pings.push(host); } }
	});
	const restore = fastClock(h);
	try {
		const ok = await h.set.applyRollback('192.168.2.1');
		assert.equal(ok, true);
	} finally { restore(); }
	assert.deepEqual(h.calls.arm[0], { timeout: 185, from: '192.168.1.1' });
	assert.deepEqual(h.calls.applyCalls, [ { sid: 'sid', timeout: 180 } ]);
	assert.equal(h.calls.request.length, 0, 'never confirms from the old address');
	assert.deepEqual(pings, [ '192.168.2.1' ]);
	assert.equal(h.location.href, 'http://192.168.2.1/cgi-bin/luci/admin/network/network#networks');
	assert.equal(h.calls.modals[0].title, 'Moving to the new address');
	assert.match(textOf(h.calls.modals[0].children), /192\.168\.2\.1\/cgi-bin\/luci\/admin\/network\/network/);
	assert.match(textOf(h.calls.modals[0].children), /180 seconds/);
});

test('applyRollback address change keeps trying the new address before opening it', async () => {
	let pings = 0;
	const h = loadSet({
		applyRollback: async () => ({ ok: true }),
		ui: { pingDevice: async () => { pings++; if (pings < 3) throw new Error('down'); } }
	});
	const restore = fastClock(h);
	try {
		const ok = await h.set.applyRollback('192.168.2.1');
		assert.equal(ok, true);
	} finally { restore(); }
	assert.equal(pings, 3);
	assert.equal(h.location.href, 'http://192.168.2.1/cgi-bin/luci/admin/network/network');
});

test('applyRollback address change puts the old settings back by itself when the new address never opens', async () => {
	const pings = [];
	const h = loadSet({
		applyRollback: async () => ({ ok: true }),
		ui: { pingDevice: async (proto, host) => { pings.push(host); if (host === '192.168.2.1') throw new Error('unreachable'); } }
	});
	const restore = fastClock(h);
	try {
		const ok = await h.set.applyRollback('192.168.2.1');
		assert.equal(ok, false);
	} finally { restore(); }
	assert.deepEqual(h.calls.modals.map((m) => m.title), [ 'Moving to the new address', 'Putting the old settings back', 'Old settings restored' ]);
	const last = h.calls.modals[2].children;
	assert.match(textOf(last), /did not answer at http:\/\/192\.168\.2\.1\/ within 180 seconds/);
	assert.match(textOf(last), /old settings are back/);
	assert.equal(h.calls.request.length, 0, 'never confirms after the deadline');
	assert.deepEqual(h.calls.arm[0], { timeout: 185, from: '192.168.1.1' });
	assert.deepEqual(h.calls.applyCalls, [ { sid: 'sid', timeout: 180 } ]);
	assert.ok(h.calls.changes > 0, 'refreshes the Unsaved Changes header');
	const button = findButton(last, 'Open http://192.168.1.1/');
	assert.ok(button);
	button.dispatchEvent(new h.document.defaultView.Event('click'));
	assert.equal(h.location.href, 'http://192.168.1.1/cgi-bin/luci/admin/network/network');
});

test('applyRollback keeps the current port when following a new LAN address', async () => {
	const pings = [];
	const h = loadSet({
		location: { host: '192.168.1.1:8080', hostname: '192.168.1.1', port: '8080' },
		applyRollback: async () => ({ ok: true }),
		ui: { pingDevice: async (proto, host) => { pings.push(host); } }
	});
	const restore = fastClock(h);
	try {
		const ok = await h.set.applyRollback('192.168.2.1');
		assert.equal(ok, true);
	} finally { restore(); }
	assert.deepEqual(pings, [ '192.168.2.1:8080' ]);
	assert.equal(h.location.href, 'http://192.168.2.1:8080/cgi-bin/luci/admin/network/network');
});

test('applyRollback same-address change puts the old settings back when it is never confirmed', async () => {
	const h = loadSet({
		env: { apply_rollback: 1 },
		request: async (url) => ({ status: url.endsWith('admin/uci/apply_rollback') ? 200 : 403, json: () => ({ token: 'rb' }) }),
		ui: { pingDevice: async () => {} }
	});
	const restore = fastClock(h);
	try {
		const ok = await h.set.applyRollback();
		assert.equal(ok, false);
	} finally { restore(); }
	assert.deepEqual(h.calls.modals.map((m) => m.title), [ 'Applying changes', 'Putting the old settings back', 'Old settings restored' ]);
	assert.equal(h.calls.arm[0], 1);
});

test('applyRollback reports a refused address change and does not pretend to wait', async () => {
	const h = loadSet({ applyRollback: async () => ({ ok: false, error: 'The router did not accept the changes.' }) });
	await assert.rejects(() => h.set.applyRollback('192.168.2.1'), /did not accept the changes/);
	assert.equal(h.calls.modals.length, 0);
	assert.deepEqual(h.calls.applyCalls, [ { sid: 'sid', timeout: 180 } ]);
	assert.equal(h.calls.request.length, 0);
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

test('address-change warning says closing the page or a restart still rolls back', async () => {
	const h = loadSet({
		applyRollback: async () => ({ ok: true }),
		ui: { pingDevice: async () => {} }
	});
	const restore = fastClock(h);
	try {
		await h.set.applyRollback('192.168.2.1');
	} finally { restore(); }
	assert.match(textOf(h.calls.modals[0].children), /router restarts/);
	assert.match(textOf(h.calls.modals[0].children), /close this page/);
	assert.match(textOf(h.calls.modals[0].children), /180 seconds/);
});

test('the panel does not override LuCI and uses the saved rollback copy', () => {
	assert.ok(!fs.existsSync(path.join(__dirname, '../overlay/usr/share/ucode/luci/controller/admin/uci.uc')));
	const wan = fs.readFileSync(path.join(__dirname, '../overlay/usr/share/rpcd/ucode/cortex-wan.uc'), 'utf8');
	assert.match(wan, /rollback_arm:/);
	assert.match(wan, /const RB_DIR = '\/etc\/cortex-rollback';/);
	assert.match(wan, /const RB_ARCHIVE = RB_DIR \+ '\/config\.tar\.gz';/);
	assert.match(wan, /mkdir\(RB_DIR, 0o700\)/);
	assert.match(wan, /chmod\(tmp, 0o600\)/);
	assert.match(wan, /system\('sync'\)/);
	assert.match(wan, /rename\(tmp, RB_ARCHIVE\)/);
	assert.match(wan, /RB_BOOT_ID = '\/proc\/sys\/kernel\/random\/boot_id'/);
	assert.match(wan, /p\.boot != boot/);
	assert.match(wan, /rollback_apply:/);
	assert.match(wan, /rollback_status:/);
	assert.match(wan, /rollback_undo:/);
	assert.match(wan, /rb_call\('uci', 'rollback'/);
	assert.match(wan, /keys: \[ 'rollback' \]/);
	assert.match(wan, /unlink\(RB_ARCHIVE\); unlink\(RB_PENDING\)/);
	assert.match(wan, /token \+ '\\n' \+ boot/);
	assert.match(wan, /const RB_START = '\/usr\/share\/easywrt\/cortex-rollback\.sh'/);
	assert.match(wan, /'-czf', tmp, '-C', '\/', 'etc\/config'/);
	assert.doesNotMatch(wan, /crontab_update|cron/);
});

test('boot hook and packaging are wired for the saved rollback copy', () => {
	const initPath = path.join(__dirname, '../overlay/etc/init.d/easywrt-lockout-rollback');
	const init = fs.readFileSync(initPath, 'utf8');
	assert.ok(fs.statSync(initPath).mode & 0o111);
	assert.match(init, /\nSTART=13\n/);
	assert.match(init, /\.restore-pending/);
	assert.match(init, /cortex-restore-config\.sh/);
	assert.match(init, /BOOT_ID=\/proc\/sys\/kernel\/random\/boot_id/);
	assert.match(init, /"\$P_BOOT" = "\$current_boot"/);
	assert.match(init, /"\$now" -gt "\$P_END"/);
	assert.match(init, /restore_config_archive "\$backup" \/etc\/config "\$tmp"/);
	const activate = fs.readFileSync(path.join(__dirname, '../packaging/activate.sh'), 'utf8');
	assert.match(activate, /easywrt-lockout-rollback enable/);
	const deactivate = fs.readFileSync(path.join(__dirname, '../packaging/deactivate.sh'), 'utf8');
	assert.match(deactivate, /easywrt-lockout-rollback disable/);
	assert.match(deactivate, /easywrt-lockout-rollback.*disable/s);
	const removed = fs.readFileSync(path.join(__dirname, '../packaging/removed.sh'), 'utf8');
	assert.match(removed, /S09easywrt-lockout-rollback/);
	assert.match(removed, /rm -rf \/etc\/cortex-rollback/);
	const watcher = fs.readFileSync(path.join(__dirname, '../overlay/usr/share/easywrt/cortex-rollback.sh'), 'utf8');
	assert.match(watcher, /\/var\/run\/rpcd\/snapshot-files/);
	assert.match(watcher, /pidof rpcd/);
	assert.match(watcher, /lost=1/);
	assert.match(watcher, /restore_config_archive "\$ARCHIVE"/);
	assert.doesNotMatch(watcher, /-lt 20/);
	assert.doesNotMatch(watcher, /cron/);
	const backup = fs.readFileSync(path.join(__dirname, '../overlay/usr/share/ucode/cortex/backup.uc'), 'utf8');
	assert.match(backup, /\/etc\/cortex-rollback\/pending/);
	const helper = fs.readFileSync(path.join(__dirname, '../overlay/usr/share/easywrt/cortex-restore-config.sh'), 'utf8');
	assert.match(helper, /return 2/);
	assert.match(helper, /old="\$\{target\}\.old"/);
});

function loadPending(opts = {}) {
	const url = opts.url || 'http://192.168.2.1/cgi-bin/luci/admin/network/network';
	const dom = new JSDOM('<!doctype html><body><main id="u-main"><div id="maincontent"></div></main></body>', { url });
	const { window } = dom;
	const { document } = window;
	window.String.prototype.format = format;
	Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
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
	const calls = { status: 0, undo: 0, request: [] };
	const location = Object.assign({
		host: window.location.host, hostname: window.location.hostname, port: window.location.port,
		protocol: window.location.protocol, pathname: window.location.pathname,
		search: window.location.search, hash: window.location.hash,
		assign(u) { this.href = u; }
	}, opts.location || {});
	const env = {
		window, document, location, E, _,
		baseclass: { extend: (o) => o },
		dom: { content(el, v) { el.textContent = ''; if (v != null && v !== '') el.append(v.nodeType ? v : document.createTextNode(String(v))); } },
		ui: Object.assign({ pingDevice: async () => {}, showModal() {}, hideModal() {} }, opts.ui || {}),
		L: {
			env: { sessionid: 'sid', token: 't' },
			url: (p) => `/cgi-bin/luci/${p}`,
			Request: { request: opts.request || (async (url) => { calls.request.push({ url }); return { status: 200 }; }) }
		},
		rpc: { declare: (def) => {
			if (def.method === 'rollback_status')
				return async () => {
					calls.status++;
					if (opts.statusError) throw new Error(opts.statusError);
					return typeof opts.status == 'function' ? opts.status() : (opts.status || { ok: true, active: false });
				};
			if (def.method === 'rollback_undo')
				return async () => {
					calls.undo++;
					return typeof opts.undo == 'function' ? opts.undo() : (opts.undo || { ok: true, from: '192.168.1.1' });
				};
			return async () => ({});
		} }
	};
	const pending = loadModule('cortex/pending.js', env);
	return { window, document, E, calls, location, env, pending };
}

test('every themed page loads the pending-change bar', () => {
	const footer = fs.readFileSync(path.join(__dirname, '../overlay/usr/share/ucode/luci/template/themes/easywrt/footer.ut'), 'utf8');
	assert.match(footer, /L\.require\('cortex\.pending'\)/);
});

test('pending bar appears on the new address with countdown and both choices', async () => {
	const h = loadPending({ status: { ok: true, active: true, from: '192.168.1.1', remaining: 180, token: 'tok' } });
	await delay(20);
	const text = textOf(h.document.body);
	assert.match(text, /Keep the new address\?/);
	assert.match(text, /192\.168\.2\.1\//);
	assert.match(text, /192\.168\.1\.1\//);
	assert.match(text, /180 seconds left/);
	assert.ok(findButton(h.document.body, 'Keep this address'));
	assert.ok(findButton(h.document.body, 'Undo'));
	h.pending.clearTimer();
});

test('pending bar stays hidden on the old address, on inactivity and without permission', async () => {
	for (const opts of [
		{ status: { ok: true, active: true, from: '192.168.2.1', remaining: 180, token: 'tok' } },
		{ status: { ok: true, active: false } },
		{ statusError: 'Permission denied' }
	]) {
		const h = loadPending(opts);
		await delay(20);
		assert.equal(h.document.querySelector('.u-keepbar'), null);
		h.pending.clearTimer();
	}
});

test('Keep confirms the new address with the admin token and confirms success', async () => {
	const requests = [];
	const h = loadPending({
		status: { ok: true, active: true, from: '192.168.1.1', remaining: 180, token: 'tok' },
		request: async (url, options) => { requests.push({ url, options }); return { status: 200 }; }
	});
	await delay(20);
	findButton(h.document.body, 'Keep this address').dispatchEvent(new h.window.Event('click'));
	await delay(20);
	assert.equal(requests.length, 1);
	assert.match(requests[0].url, /admin\/uci\/confirm$/);
	assert.equal(requests[0].options.method, 'post');
	assert.equal(requests[0].options.query.token, 'tok');
	assert.match(textOf(h.document.body), /New address kept\./);
	const actions = h.document.querySelector('.u-keepbar-actions');
	assert.equal(actions.hidden, true);
	h.pending.clearTimer();
});

test('Keep failure explains that the user can try again or undo', async () => {
	const h = loadPending({
		status: { ok: true, active: true, from: '192.168.1.1', remaining: 180, token: 'tok' },
		request: async () => ({ status: 403 })
	});
	await delay(20);
	findButton(h.document.body, 'Keep this address').dispatchEvent(new h.window.Event('click'));
	await delay(20);
	assert.match(textOf(h.document.body), /Could not keep the change/);
	assert.equal(findButton(h.document.body, 'Keep this address').disabled, false);
	assert.equal(findButton(h.document.body, 'Undo').disabled, false);
	h.pending.clearTimer();
});

test('Undo puts the old settings back and opens the old address', async () => {
	const h = loadPending({
		url: 'http://192.168.2.1/cgi-bin/luci/admin/network/network?x=1#top',
		status: { ok: true, active: true, from: '192.168.1.1', remaining: 180, token: 'tok' },
		undo: { ok: true, from: '192.168.1.1' },
		ui: { pingDevice: async () => {} }
	});
	await delay(20);
	findButton(h.document.body, 'Undo').dispatchEvent(new h.window.Event('click'));
	await delay(20);
	assert.equal(h.calls.undo, 1);
	assert.equal(h.location.href, 'http://192.168.1.1/cgi-bin/luci/admin/network/network?x=1#top');
	h.pending.clearTimer();
});

test('Undo reports when the old settings could not be restored', async () => {
	const h = loadPending({
		status: { ok: true, active: true, from: '192.168.1.1', remaining: 180, token: 'tok' },
		undo: { ok: false, error: 'Could not put the old settings back. They will return when the time runs out.' },
		ui: { pingDevice: async () => { throw new Error('down'); } }
	});
	const restore = fastClock(h);
	try {
		await delay(20);
		findButton(h.document.body, 'Undo').dispatchEvent(new h.window.Event('click'));
		await delay(50);
		assert.match(textOf(h.document.body), /Could not put the old settings back/);
	} finally { restore(); }
	h.pending.clearTimer();
});

test('pending bar disappears when the confirmation window runs out', async () => {
	let calls = 0;
	const h = loadPending({
		status: () => {
			calls++;
			return calls === 1
				? { ok: true, active: true, from: '192.168.1.1', remaining: 1, token: 'tok' }
				: { ok: true, active: false };
		}
	});
	await delay(20);
	assert.ok(h.document.querySelector('.u-keepbar'));
	await delay(2400);
	assert.equal(h.document.querySelector('.u-keepbar'), null);
	h.pending.clearTimer();
});
