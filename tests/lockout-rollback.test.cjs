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
	const calls = { request: [], modals: [], apply: 0, arm: [], changes: 0 };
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
		rpc: { declare: (def) => def.method === 'rollback_arm'
			? async (timeout) => { calls.arm.push(timeout); return opts.arm ? opts.arm(timeout) : { ok: true }; }
			: async () => ({}) },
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
		fetch: async (url, options) => { fetches.push({ url, options }); return { status: 200 }; }
	});
	const ok = await h.set.applyRollback('192.168.2.1');
	assert.equal(ok, true);
	assert.equal(fetches.length, 1);
	assert.equal(fetches[0].url, 'http://192.168.2.1/cgi-bin/luci/admin/uci/confirm?token=rb-token');
	assert.equal(fetches[0].options.method, 'POST');
	assert.equal(fetches[0].options.mode, 'cors');
	assert.equal(fetches[0].options.credentials, 'omit');
	assert.equal(h.location.href, 'http://192.168.2.1/cgi-bin/luci/admin/network/network#networks');
	assert.match(textOf(h.calls.modals[0].children), /192\.168\.2\.1/);
});

test('applyRollback puts the old settings back by itself when the new address never confirms', async () => {
	let pings = 0;
	const requests = [];
	const h = loadSet({
		env: { apply_rollback: 1 },
		request: async (url) => {
			requests.push(url);
			return { status: 200, json: () => ({ token: 'rb' }) };
		},
		fetch: async () => { throw new Error('unreachable'); },
		ui: { pingDevice: async () => { pings++; if (pings < 2) throw new Error('down'); } }
	});
	const ok = await h.set.applyRollback('192.168.2.1');
	assert.equal(ok, false);
	assert.deepEqual(h.calls.modals.map((m) => m.title), [ 'Moving to the new address', 'Putting the old settings back', 'Old settings restored' ]);
	const last = h.calls.modals[2].children;
	assert.match(textOf(last), /did not answer at http:\/\/192\.168\.2\.1\/ within 1 seconds/);
	assert.match(textOf(last), /old settings are back/);
	assert.equal(requests.filter((u) => u.endsWith('admin/uci/confirm')).length, 0, 'never confirms after the deadline');
	assert.equal(h.calls.arm[0], 1);
	assert.ok(h.calls.changes > 0, 'refreshes the Unsaved Changes header');
	const button = findButton(last, 'Open http://192.168.1.1/');
	assert.ok(button);
	button.dispatchEvent(new h.document.defaultView.Event('click'));
	assert.equal(h.location.href, 'http://192.168.1.1/cgi-bin/luci/admin/network/network');
});

test('applyRollback keeps the current port when following a new LAN address', async () => {
	const fetches = [];
	const h = loadSet({
		location: { host: '192.168.1.1:8080', hostname: '192.168.1.1', port: '8080' },
		request: async () => ({ status: 200, json: () => ({ token: 'rb' }) }),
		fetch: async (url, options) => { fetches.push({ url, options }); return { status: 200 }; }
	});
	const ok = await h.set.applyRollback('192.168.2.1');
	assert.equal(ok, true);
	assert.equal(fetches[0].url, 'http://192.168.2.1:8080/cgi-bin/luci/admin/uci/confirm?token=rb');
	assert.equal(h.location.href, 'http://192.168.2.1:8080/cgi-bin/luci/admin/network/network');
});

test('applyRollback does not count a refused or unreadable cross-origin answer as confirmed', async () => {
	for (const answer of [ { status: 403 }, { status: 204 }, { type: 'opaque' }, null ]) {
		const h = loadSet({
			env: { apply_rollback: 1 },
			request: async () => ({ status: 200, json: () => ({ token: 'rb' }) }),
			fetch: async () => {
				if (answer === null) throw new Error('network');
				return answer;
			},
			ui: { pingDevice: async () => {} }
		});
		const ok = await h.set.applyRollback('192.168.2.1');
		assert.equal(ok, false, JSON.stringify(answer));
		assert.deepEqual(h.calls.modals.map((m) => m.title), [ 'Moving to the new address', 'Putting the old settings back', 'Old settings restored' ]);
	}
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

test('applyRollback warning says closing the page or a restart still rolls back', async () => {
	const h = loadSet({
		env: { apply_rollback: 1 },
		request: async () => ({ status: 200, json: () => ({ token: 'rb' }) }),
		fetch: async () => { throw new Error('unreachable'); },
		ui: { pingDevice: async () => {} }
	});
	await h.set.applyRollback('192.168.2.1');
	assert.match(textOf(h.calls.modals[0].children), /router restarts/);
	assert.match(textOf(h.calls.modals[0].children), /close this page/);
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
	assert.match(wan, /prev\[1\] == boot/);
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
