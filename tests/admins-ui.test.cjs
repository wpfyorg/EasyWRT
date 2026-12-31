// NODE_PATH=.work/tests/node_modules node --test tests/admins-ui.test.cjs
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const OVERLAY = path.join(__dirname, '../overlay');
const ADMINS_VIEW_SRC = fs.readFileSync(path.join(OVERLAY, 'www/luci-static/resources/view/cortex/admins.js'), 'utf8');
const SET_SRC = fs.readFileSync(path.join(OVERLAY, 'www/luci-static/resources/cortex/set.js'), 'utf8');
const MENU_SRC = fs.readFileSync(path.join(OVERLAY, 'www/luci-static/resources/menu-easywrt.js'), 'utf8');
const HEADER_SRC = fs.readFileSync(path.join(OVERLAY, 'usr/share/ucode/luci/template/themes/easywrt/header.ut'), 'utf8');

const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise(setImmediate); };
const confirmSshChange = async (h) => {
	const modal = h.getModal();
	assert.ok(modal, 'expected SSH confirmation modal');
	const btn = [...modal.querySelectorAll('button')].find((b) => b.textContent === 'Continue');
	assert.ok(btn, 'expected Continue button');
	btn.click();
	await flush();
};

function makeE(document, window) {
	return function E(tag, attrs, children = []) {
		if (attrs != null && (typeof attrs !== 'object' || Array.isArray(attrs) || attrs instanceof window.Node)) {
			children = attrs;
			attrs = {};
		}
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (typeof val === 'function') el.addEventListener(key, val);
			else if (val != null && val !== false) {
				el.setAttribute(key, val === true ? '' : val);
				if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'hidden')
					el[key] = true;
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
	};
}

function makeMenuTree(routePaths, leafProps = {}) {
	const root = { children: {} };
	for (const route of routePaths) {
		const parts = Array.isArray(route) ? route : String(route).split('/');
		let cur = root;
		for (let i = 0; i < parts.length; i++) {
			const isLeaf = i === parts.length - 1;
			if (!cur.children[parts[i]]) {
				cur.children[parts[i]] = isLeaf
					? Object.assign({ satisfied: true, readonly: false }, leafProps)
					: { children: {} };
			}
			cur = cur.children[parts[i]];
		}
	}
	return root;
}

async function mountAdminsView({
	url = 'https://router.test/cgi-bin/luci/admin/admins',
	readonly = false,
	accounts,
	sessions,
	ssh,
	currentUser = 'root',
	sessionTimeout = 3600,
	handlers = {},
	canWrite
} = {}) {
	const { window } = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
		url,
		runScripts: 'outside-only'
	});
	const { document } = window;
	window.String.prototype.format = function (...args) {
		return this.replace(/%0?(\d*)([sd])/g, (_, width, type) => {
			let v = String(args.shift());
			if (type === 'd' && width) v = v.padStart(Number(width), '0');
			return v;
		});
	};
	const E = makeE(document, window);

	const state = {
		accounts: accounts || [
			{ username: 'root', role: 'admin', role_label: 'Administrator', display_name: 'Primary', disabled: false, is_root: true, is_current: currentUser === 'root', active_sessions: 1, last_admin: false },
			{ username: 'alice', role: 'network_admin', role_label: 'Network Admin', display_name: 'Alice Ops', disabled: false, is_root: false, is_current: currentUser === 'alice', active_sessions: 2, last_admin: false },
			{ username: 'bob', role: 'viewer', role_label: 'Viewer', display_name: '', disabled: true, is_root: false, is_current: currentUser === 'bob', active_sessions: 0, last_admin: false }
		],
		sessions: sessions || [
			{ session_ref: 's_0123456789abcdef', username: currentUser, role: 'admin', role_label: 'Administrator', timeout: sessionTimeout, expires: 3540, is_current: true },
			{ session_ref: 's_fedcba9876543210', username: 'alice', role: 'network_admin', role_label: 'Network Admin', timeout: sessionTimeout, expires: 725, is_current: false }
		],
		ssh: ssh || {
			installed: true,
			available: true,
			keys: [],
			settings: {
				enable: true,
				password_auth: true,
				root_password_auth: true,
				lan_only: false,
				interface: '',
				port: 22
			}
		},
		currentUser,
		sessionTimeout
	};

	const rpcCalls = [];
	const notifications = [];
	let modal = null;

	const ui = {
		menu: {
			load: async () => makeMenuTree(['admin/admins'], { satisfied: true, readonly })
		},
		addNotification: (_, node, kind) => {
			notifications.push({ text: node ? node.textContent : '', kind });
		},
		showModal: (title, children) => {
			if (modal) modal.remove();
			modal = E('div', { class: 'modal', 'data-title': title }, children || []);
			document.body.appendChild(modal);
			document.body.classList.add('modal-overlay-active');
			return modal;
		},
		hideModal: () => {
			document.body.classList.remove('modal-overlay-active');
			if (modal) {
				modal.remove();
				modal = null;
			}
		}
	};

	const RPC_ARGS = {
		whoami: {},
		change_my_password: { current_password: '', new_password: '' },
		list: {},
		create: { username: '', password: '', role: '', display_name: '', current_password: '' },
		update: { username: '', role: '', display_name: '', disabled: false, current_password: '' },
		reset_password: { username: '', new_password: '', current_password: '' },
		delete: { username: '', current_password: '' },
		sessions: {},
		revoke_session: { session_ref: '', allow_current: false },
		revoke_other_sessions: {},
		set_timeout: { timeout: 0 }
	};
	const rpc = {
		declare: ({ object, method, params = [] }) => async (...args) => {
			const sent = {};
			const spec = RPC_ARGS[method];
			if (spec) {
				params.forEach((name, i) => {
					const value = args[i];
					if (value === undefined)
						return;
					if (value === null)
						throw new Error(`rpc ${method}.${name}: null is invalid`);
					if (!(name in spec))
						throw new Error(`rpc ${method}: unexpected argument ${name}`);
					const expected = typeof spec[name];
					if (typeof value !== expected || (expected === 'number' && !Number.isInteger(value)))
						throw new Error(`rpc ${method}.${name}: expected ${expected}`);
					sent[name] = value;
				});
			}
			rpcCalls.push({ object, method, args, sent });
			if (handlers[method]) return handlers[method](args, state);
			if (method === 'list') {
				return {
					ok: true,
					current_user: state.currentUser,
					session_timeout: state.sessionTimeout,
					accounts: state.accounts
				};
			}
			if (method === 'sessions') {
				return {
					ok: true,
					session_timeout: state.sessionTimeout,
					sessions: state.sessions
				};
			}
			if (method === 'ssh_get') {
				return Object.assign({ ok: true }, state.ssh);
			}
			return { ok: true };
		}
	};

	const dom = {
		content: (el, children) => {
			el.replaceChildren();
			const add = (item) => {
				if (item == null || item === false) return;
				if (Array.isArray(item)) return item.forEach(add);
				if (item instanceof window.Node) return el.appendChild(item);
				el.appendChild(document.createTextNode(String(item)));
			};
			add(children);
		}
	};

	const L = {
		env: { cgi_base: '/cgi-bin' },
		url: (...parts) => '/' + parts.flat().filter(Boolean).join('/'),
		resolveDefault: (p, fb) => Promise.resolve(p).catch(() => fb),
		toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [ v ]
	};

	const baseEnv = {
		E,
		_: (s) => s,
		view: { extend: (x) => x },
		baseclass: { extend: (x) => x },
		dom,
		ui,
		rpc,
		uci: { load: async () => {}, sections: () => [], get: () => null },
		fs: { read: async () => '' },
		data: {
			useStyles: async () => {},
			loadCss: async () => {},
			icon: () => E('span'),
			chip: (t, c) => E('span', { class: 'u-chip ' + (c || '') }, t)
		},
		cui: { drawer: () => E('div'), close: () => {} },
		L
	};

	const set = window.Function(...Object.keys(baseEnv), SET_SRC)(...Object.values(baseEnv));
	if (canWrite !== undefined) {
		if (canWrite === null)
			delete set.canWrite;
		else
			set.canWrite = canWrite;
	}
	const viewEnv = Object.assign({}, baseEnv, { set });
	const mod = window.Function(...Object.keys(viewEnv), ADMINS_VIEW_SRC)(...Object.values(viewEnv));

	const loaded = await mod.load();
	const root = mod.render(loaded);
	document.body.appendChild(root);
	await flush();

	return {
		window,
		document,
		root,
		mod,
		state,
		rpcCalls,
		notifications,
		ui,
		getModal: () => modal
	};
}

test('Accounts tab renders accounts, display names, roles, status, session counts, and You chip', async () => {
	const { root, mod } = await mountAdminsView();
	assert.equal(mod.handleSave, null);
	assert.equal(mod.handleSaveApply, null);
	assert.equal(mod.handleReset, null);

	const rows = [...root.querySelectorAll('tbody tr')];
	assert.equal(rows.length, 3);
	assert.match(rows[0].textContent, /root/);
	assert.match(rows[0].textContent, /Primary/);
	assert.match(rows[0].textContent, /You/);
	assert.match(rows[0].textContent, /Administrator/);
	assert.match(rows[0].textContent, /Active/);

	assert.match(rows[1].textContent, /alice/);
	assert.match(rows[1].textContent, /Alice Ops/);
	assert.match(rows[1].textContent, /Network Admin/);

	assert.match(rows[2].textContent, /bob/);
	assert.match(rows[2].textContent, /Viewer/);
	assert.match(rows[2].textContent, /Disabled/);

	// Calm UI: no KPI cards, no emojis, no raw secrets.
	assert.equal(root.querySelectorAll('.u-kpi').length, 0);
	assert.ok(root.querySelector('[data-action="add-admin"]'));
});

test('an administrator without a password is told why changes are refused', async () => {
	const reply = (set) => ({ handlers: { list: (args, state) => ({
		ok: true, current_user: 'root', can_confirm: set, session_timeout: 3600, accounts: state.accounts }) } });
	const missing = (await mountAdminsView(reply(false))).root.querySelector('[data-password-missing]');
	assert.match(missing.textContent, /This account has no password/);
	assert.equal(missing.querySelector('a').getAttribute('href'), '/admin/settings/management#password');
	assert.equal((await mountAdminsView(reply(true))).root.querySelector('[data-password-missing]'), null);
	assert.equal((await mountAdminsView({ ...reply(false), readonly: true, canWrite: false })).root.querySelector('[data-password-missing]'), null);
});
test('Admins view renders HTML-like display names as text without injecting markup', async () => {
	const evil = '<img src=x onerror="window.__xss=1">';
	const h = await mountAdminsView({
		accounts: [
			{ username: 'root', role: 'admin', role_label: 'Administrator', display_name: '', disabled: false, is_root: true, is_current: true, active_sessions: 1 },
			{ username: 'alice', role: 'viewer', role_label: 'Viewer', display_name: evil, disabled: false, is_root: false, is_current: false, active_sessions: 0 }
		]
	});
	assert.equal(h.root.querySelector('img'), null);
	assert.equal(h.window.__xss, undefined);
	assert.ok(h.root.textContent.includes(evil));
});

test('Anti-lockout UI guards protect root, self, non-root root-reset, and last active admin', async () => {
	// Case 1: non-root admin (admin2) viewing root, self, and alice.
	const h = await mountAdminsView({
		currentUser: 'admin2',
		accounts: [
			{ username: 'root', role: 'admin', role_label: 'Administrator', display_name: '', disabled: false, is_root: true, is_current: false, active_sessions: 0 },
			{ username: 'admin2', role: 'admin', role_label: 'Administrator', display_name: 'Ops Admin', disabled: false, is_root: false, is_current: true, active_sessions: 1 },
			{ username: 'alice', role: 'network_admin', role_label: 'Network Admin', display_name: '', disabled: false, is_root: false, is_current: false, active_sessions: 1 }
		]
	});

	// root: delete, disable, and reset-password (for non-root caller) are disabled with explanatory titles.
	const rootDel = h.root.querySelector('[data-action="delete"][data-user="root"]');
	const rootToggle = h.root.querySelector('[data-action="toggle-status"][data-user="root"]');
	const rootReset = h.root.querySelector('[data-action="reset-password"][data-user="root"]');
	assert.equal(rootDel.disabled, true);
	assert.match(rootDel.title, /root/i);
	assert.equal(rootToggle.disabled, true);
	assert.match(rootToggle.title, /root/i);
	assert.equal(rootReset.disabled, true);
	assert.match(rootReset.title, /Only root/i);

	// Edit modal for root disables role select & enabled checkbox with explanatory notes.
	h.root.querySelector('[data-action="edit"][data-user="root"]').click();
	let modal = h.getModal();
	assert.ok(modal);
	assert.equal(modal.querySelector('select[name="role"]').disabled, true);
	assert.equal(modal.querySelector('input[name="enabled"]').disabled, true);
	assert.match(modal.textContent, /root account always has the Administrator role/);
	modal.querySelector('button[type="button"]').click();

	// Self (admin2): delete & disable disabled, Edit disables role & enabled.
	assert.equal(h.root.querySelector('[data-action="delete"][data-user="admin2"]').disabled, true);
	assert.equal(h.root.querySelector('[data-action="toggle-status"][data-user="admin2"]').disabled, true);
	h.root.querySelector('[data-action="edit"][data-user="admin2"]').click();
	modal = h.getModal();
	assert.equal(modal.querySelector('select[name="role"]').disabled, true);
	assert.equal(modal.querySelector('input[name="enabled"]').disabled, true);
	assert.match(modal.textContent, /cannot change your own role/);
	modal.querySelector('button[type="button"]').click();

	// alice (non-root, non-self): delete, disable, reset-password are all enabled.
	assert.equal(h.root.querySelector('[data-action="delete"][data-user="alice"]').disabled, false);
	assert.equal(h.root.querySelector('[data-action="toggle-status"][data-user="alice"]').disabled, false);
	assert.equal(h.root.querySelector('[data-action="reset-password"][data-user="alice"]').disabled, false);

	// Case 2: sole active Administrator (even when not self) is protected against delete/disable/demote.
	const h2 = await mountAdminsView({
		currentUser: 'root',
		accounts: [
			{ username: 'soleadmin', role: 'admin', role_label: 'Administrator', display_name: '', disabled: false, is_root: false, is_current: false, active_sessions: 1, last_admin: true },
			{ username: 'viewer1', role: 'viewer', role_label: 'Viewer', display_name: '', disabled: false, is_root: false, is_current: false, active_sessions: 0, last_admin: false }
		]
	});
	const soleDel = h2.root.querySelector('[data-action="delete"][data-user="soleadmin"]');
	const soleToggle = h2.root.querySelector('[data-action="toggle-status"][data-user="soleadmin"]');
	assert.equal(soleDel.disabled, true);
	assert.match(soleDel.title, /last active Administrator/i);
	assert.equal(soleToggle.disabled, true);
	assert.match(soleToggle.title, /At least one active Administrator/i);
	h2.root.querySelector('[data-action="edit"][data-user="soleadmin"]').click();
	const soleModal = h2.getModal();
	assert.equal(soleModal.querySelector('select[name="role"]').disabled, true);
	assert.equal(soleModal.querySelector('input[name="enabled"]').disabled, true);
});

test('Account create, edit, disable, reset password, and delete require step-up password and handle errors honestly', async () => {
	const h = await mountAdminsView({
		handlers: {
			create: (args, state) => {
				if (args[4] === 'WrongPass!') return { ok: false, error: 'invalid_password' };
				if (args[4] === 'RateLimited!') return { ok: false, error: 'rate_limited' };
				if (args[0] === 'alice') return { ok: false, error: 'user_exists' };
				state.accounts.push({
					username: args[0],
					role: args[2],
					role_label: args[2] === 'viewer' ? 'Viewer' : 'Network Admin',
					display_name: args[3],
					disabled: false,
					is_root: false,
					is_current: false,
					active_sessions: 0
				});
				return { ok: true };
			},
			update: (args, state) => {
				const acc = state.accounts.find((a) => a.username === args[0]);
				if (acc) {
					if (args[1] !== undefined && args[1] != null && args[1] !== '')
						acc.role = args[1];
					if (typeof args[2] === 'string')
						acc.display_name = args[2];
					if (args[3] !== undefined)
						acc.disabled = args[3];
				}
				return { ok: true };
			},
			reset_password: () => ({ ok: true, revoked_sessions: 1 }),
			delete: (args, state) => {
				state.accounts = state.accounts.filter((a) => a.username !== args[0]);
				return { ok: true, revoked_sessions: 0 };
			}
		}
	});

	const submit = (form) => form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));

	// 1. Add administrator validation + error + success.
	h.root.querySelector('[data-action="add-admin"]').click();
	let modal = h.getModal();
	let form = modal.querySelector('form');
	let err = modal.querySelector('.u-pw-err');

	modal.querySelector('input[name="username"]').value = 'Bad User!';
	modal.querySelector('input[name="password"]').value = 'CharPass123!';
	modal.querySelector('input[name="confirm_password"]').value = 'CharPass123!';
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(form);
	assert.equal(err.hidden, false);
	assert.match(err.textContent, /lowercase letters/i);
	assert.equal(h.rpcCalls.filter((c) => c.method === 'create').length, 0);

	// Wrong step-up password shows backend error and keeps modal open.
	modal.querySelector('input[name="username"]').value = 'charlie';
	modal.querySelector('input[name="display_name"]').value = 'Charlie';
	modal.querySelector('select[name="role"]').value = 'viewer';
	modal.querySelector('input[name="current_password"]').value = 'WrongPass!';
	submit(form);
	await flush();
	assert.ok(h.getModal());
	assert.match(err.textContent, /Current password is incorrect\./);
	assert.match(err.textContent, /If root has no password yet, set one first under System\./);

	// Rate-limited step-up shows a clear wait message and keeps the modal open.
	modal.querySelector('input[name="current_password"]').value = 'RateLimited!';
	submit(form);
	await flush();
	assert.ok(h.getModal());
	assert.match(err.textContent, /Too many wrong password attempts/);

	// Valid step-up creates charlie and refreshes list.
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(form);
	await flush();
	assert.equal(h.getModal(), null);
	assert.ok(h.root.textContent.includes('charlie'));
	const createCalls = h.rpcCalls.filter((c) => c.method === 'create');
	assert.deepEqual(createCalls[createCalls.length - 1].args, ['charlie', 'CharPass123!', 'viewer', 'Charlie', 'RootPass123!']);

	// 2. Edit alice role and display name.
	h.root.querySelector('[data-action="edit"][data-user="alice"]').click();
	modal = h.getModal();
	modal.querySelector('input[name="display_name"]').value = 'Alice Net';
	modal.querySelector('select[name="role"]').value = 'viewer';
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	await flush();
	assert.equal(h.getModal(), null);
	const editCall = h.rpcCalls.find((c) => c.method === 'update');
	assert.deepEqual(editCall.sent, { username: 'alice', role: 'viewer', display_name: 'Alice Net', current_password: 'RootPass123!' });
	assert.equal(editCall.args[3], undefined);

	// 3. Disable alice via row action modal.
	h.root.querySelector('[data-action="toggle-status"][data-user="alice"]').click();
	modal = h.getModal();
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	await flush();
	assert.equal(h.getModal(), null);
	const toggleCall = h.rpcCalls.filter((c) => c.method === 'update')[1];
	assert.equal(toggleCall.args[0], 'alice');
	assert.equal(toggleCall.args[1], undefined);
	assert.equal(toggleCall.args[2], undefined);
	assert.equal('role' in toggleCall.sent, false);
	assert.equal('display_name' in toggleCall.sent, false);
	assert.equal(toggleCall.args[3], true);

	// 4. Reset password for alice.
	h.root.querySelector('[data-action="reset-password"][data-user="alice"]').click();
	modal = h.getModal();
	modal.querySelector('input[name="new_password"]').value = 'short';
	modal.querySelector('input[name="confirm_password"]').value = 'short';
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	assert.match(modal.querySelector('.u-pw-err').textContent, /at least 8 characters/);
	assert.equal(h.rpcCalls.filter((c) => c.method === 'reset_password').length, 0);

	modal.querySelector('input[name="new_password"]').value = 'ResetPass123!';
	modal.querySelector('input[name="confirm_password"]').value = 'ResetPass123!';
	submit(modal.querySelector('form'));
	await flush();
	assert.equal(h.getModal(), null);
	assert.deepEqual(
		h.rpcCalls.find((c) => c.method === 'reset_password').args,
		['alice', 'ResetPass123!', 'RootPass123!']
	);

	// 5. Delete charlie.
	h.root.querySelector('[data-action="delete"][data-user="charlie"]').click();
	modal = h.getModal();
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	await flush();
	assert.equal(h.getModal(), null);
	assert.deepEqual(h.rpcCalls.find((c) => c.method === 'delete').args, ['charlie', 'RootPass123!']);
	assert.equal(h.root.textContent.includes('charlie'), false);
});

test('Sessions tab shows only truthful fields, never leaks session_ref, revokes sessions, and updates timeout', async () => {
	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#sessions',
		handlers: {
			revoke_session: (args, state) => {
				state.sessions = state.sessions.filter((s) => s.session_ref !== args[0]);
				return { ok: true, revoked: 1 };
			},
			revoke_other_sessions: (_, state) => {
				const before = state.sessions.length;
				state.sessions = state.sessions.filter((s) => s.is_current);
				return { ok: true, revoked: before - state.sessions.length };
			},
			set_timeout: (args, state) => {
				state.sessionTimeout = args[0];
				return { ok: true, timeout: args[0] };
			}
		}
	});

	// No opaque session_ref or raw token text anywhere in DOM!
	assert.equal(h.root.innerHTML.includes('s_0123456789abcdef'), false);
	assert.equal(h.root.innerHTML.includes('s_fedcba9876543210'), false);
	assert.match(h.root.textContent, /Current session/);
	assert.match(h.root.textContent, /59m/);
	assert.match(h.root.textContent, /12m 5s/);

	// Current session Sign out button is disabled; alice Sign out button works.
	const curBtn = h.root.querySelector('[data-action="revoke-session"][data-user="root"]');
	const aliceBtn = h.root.querySelector('[data-action="revoke-session"][data-user="alice"]');
	assert.equal(curBtn.disabled, true);
	assert.equal(aliceBtn.disabled, false);

	aliceBtn.click();
	await flush();
	assert.deepEqual(
		h.rpcCalls.find((c) => c.method === 'revoke_session').args,
		['s_fedcba9876543210', false]
	);

	// With only current session remaining, "Sign out other sessions" is disabled.
	const revokeOthersBtn = h.root.querySelector('[data-action="revoke-others"]');
	assert.equal(revokeOthersBtn.disabled, true);

	// Add another session back and test "Sign out other sessions".
	h.state.sessions.push({
		session_ref: 's_1111222233334444',
		username: 'bob',
		role: 'viewer',
		role_label: 'Viewer',
		timeout: 3600,
		expires: 400,
		is_current: false
	});
	await h.mod.refresh();
	const revokeOthersEnabled = h.root.querySelector('[data-action="revoke-others"]');
	assert.equal(revokeOthersEnabled.disabled, false);
	revokeOthersEnabled.click();
	await flush();
	assert.ok(h.rpcCalls.some((c) => c.method === 'revoke_other_sessions'));
	assert.equal(h.root.querySelector('[data-action="revoke-others"]').disabled, true);

	// Session timeout validation and valid update (45 min -> 2700 s).
	const timeoutForm = h.root.querySelector('form.ew-adm-timeout');
	const timeoutInput = timeoutForm.querySelector('input[name="timeout_minutes"]');
	const timeoutMsg = timeoutForm.querySelector('.ew-adm-timeout-msg');
	assert.equal(timeoutInput.value, '60');

	timeoutInput.value = '2';
	timeoutForm.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	assert.match(timeoutMsg.textContent, /5 and 1440/);
	assert.equal(h.rpcCalls.filter((c) => c.method === 'set_timeout').length, 0);

	timeoutInput.value = '45';
	timeoutForm.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.deepEqual(h.rpcCalls.find((c) => c.method === 'set_timeout').args, [2700]);
	assert.equal(timeoutMsg.textContent, 'Saved.');
});

test('SSH Access tab renders unavailable notice with zero broken buttons when Dropbear is not installed', async () => {
	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		ssh: { installed: false, available: false, keys: [], settings: null }
	});
	const notice = h.root.querySelector('[data-ssh-unavailable="1"]');
	assert.ok(notice);
	assert.match(notice.textContent, /Dropbear SSH server is not installed on this router\./);
	assert.equal(h.root.querySelector('[data-action="add-ssh-key"]'), null);
	assert.equal(h.root.querySelector('[data-action="save-ssh-settings"]'), null);
	assert.equal(h.root.querySelector('[data-action="delete-ssh-key"]'), null);
});

test('SSH Access tab manages keys, enforces 0-key and last-key anti-lockout guards, and saves hardening settings with step-up', async () => {
	const fp1 = 'SHA256:0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';
	const fp2 = 'SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/ABCDE';
	const sampleKey1 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8= work@laptop';
	const sampleKey2 = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA backup@host';

	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		handlers: {
			ssh_key_add: (args, state) => {
				if (args[2] !== 'RootPass123!') return { ok: false, error: 'invalid_password' };
				const isFirst = args[0].startsWith('ssh-ed25519');
				const entry = isFirst
					? { type: 'ssh-ed25519', comment: args[1] || 'work@laptop', fingerprint: fp1 }
					: { type: 'ssh-rsa', comment: args[1] || '', fingerprint: fp2 };
				state.ssh.keys.push(entry);
				return { ok: true, key: entry, count: state.ssh.keys.length };
			},
			ssh_key_delete: (args, state) => {
				if (args[1] !== 'RootPass123!') return { ok: false, error: 'invalid_password' };
				state.ssh.keys = state.ssh.keys.filter((k) => k.fingerprint !== args[0]);
				return { ok: true, deleted: args[0], count: state.ssh.keys.length };
			},
			ssh_settings_set: (args, state) => {
				if (args[4] !== 'RootPass123!') return { ok: false, error: 'invalid_password' };
				const cur = state.ssh.settings || {};
				const lanOnly = args[3] !== undefined ? args[3] : cur.lan_only;
				state.ssh.settings = {
					enable: args[0] !== undefined ? args[0] : cur.enable,
					password_auth: args[1] !== undefined ? args[1] : cur.password_auth,
					root_password_auth: args[2] !== undefined ? args[2] : cur.root_password_auth,
					lan_only: lanOnly,
					interface: lanOnly ? 'lan' : '',
					port: cur.port || 22
				};
				return { ok: true, settings: state.ssh.settings };
			}
		}
	});

	const submit = (form) => form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));

	// With 0 keys: password_auth and root_password_auth cannot be unchecked and inline notice is shown.
	assert.match(h.root.textContent, /No authorized SSH keys/);
	const noKeysNote = h.root.querySelector('[data-lockout-note="no-keys"]');
	assert.ok(noKeysNote);
	assert.match(noKeysNote.textContent, /Add at least one SSH public key before disabling password authentication/);
	assert.equal(h.root.querySelector('input[name="password_auth"]').disabled, true);
	assert.equal(h.root.querySelector('input[name="root_password_auth"]').disabled, true);
	assert.equal(h.root.querySelector('input[name="enable"]').disabled, false);
	assert.equal(h.root.querySelector('input[name="lan_only"]').disabled, false);

	// Add SSH key modal: reject invalid key client-side, then wrong password, then succeed.
	h.root.querySelector('[data-action="add-ssh-key"]').click();
	let modal = h.getModal();
	assert.ok(modal);
	modal.querySelector('textarea[name="key"]').value = 'command="/bin/sh" ' + sampleKey1;
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	assert.equal(modal.querySelector('.u-pw-err').hidden, false);
	assert.equal(h.rpcCalls.filter((c) => c.method === 'ssh_key_add').length, 0);

	modal.querySelector('textarea[name="key"]').value = sampleKey1;
	modal.querySelector('input[name="current_password"]').value = 'WrongPass!';
	submit(modal.querySelector('form'));
	await flush();
	assert.ok(h.getModal());
	assert.match(modal.querySelector('.u-pw-err').textContent, /Current password is incorrect/);

	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	await flush();
	assert.equal(h.getModal(), null);
	assert.ok(h.root.textContent.includes('ssh-ed25519'));
	assert.ok(h.root.textContent.includes('work@laptop'));
	assert.ok(h.root.textContent.includes(fp1));
	assert.equal(h.root.querySelector('[data-lockout-note="no-keys"]'), null);

	// With 1 key: password auth checkboxes are enabled -> disable both + enable LAN only and save.
	const sshForm = h.root.querySelector('form[data-form="ssh-settings"]');
	assert.equal(sshForm.querySelector('input[name="password_auth"]').disabled, false);
	assert.equal(sshForm.querySelector('input[name="root_password_auth"]').disabled, false);
	sshForm.querySelector('input[name="password_auth"]').checked = false;
	sshForm.querySelector('input[name="root_password_auth"]').checked = false;
	sshForm.querySelector('input[name="lan_only"]').checked = true;
	sshForm.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(sshForm);
	await confirmSshChange(h);
	const setCall = h.rpcCalls.find((c) => c.method === 'ssh_settings_set');
	assert.deepEqual(setCall.args, [undefined, false, false, true, 'RootPass123!', false]);

	// Now with 1 key + password auth off: Remove button is disabled with anti-lockout note!
	const delBtnLocked = h.root.querySelector(`[data-action="delete-ssh-key"][data-fp="${fp1}"]`);
	assert.equal(delBtnLocked.disabled, true);
	assert.ok(h.root.querySelector('[data-lockout-note="last-key"]'));

	// Add a 2nd key (with empty comment -> shows '—') -> Remove becomes enabled!
	h.root.querySelector('[data-action="add-ssh-key"]').click();
	modal = h.getModal();
	modal.querySelector('textarea[name="key"]').value = sampleKey2;
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	await flush();
	assert.ok(h.root.textContent.includes(fp2));
	assert.ok(h.root.textContent.includes('—'));

	const delBtn1 = h.root.querySelector(`[data-action="delete-ssh-key"][data-fp="${fp1}"]`);
	assert.equal(delBtn1.disabled, false);
	delBtn1.click();
	modal = h.getModal();
	assert.ok(modal);
	assert.ok(modal.textContent.includes(fp1));
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	await flush();
	assert.equal(h.getModal(), null);
	assert.deepEqual(h.rpcCalls.find((c) => c.method === 'ssh_key_delete').args, [fp1, 'RootPass123!']);
	assert.equal(h.root.textContent.includes(fp1), false);
});

test('SSH Access tab says who can log in over SSH from the loaded settings and keys', async () => {
	const base = { enable: true, password_auth: true, root_password_auth: true, root_login: true, lan_only: false, interface: '', port: 22 };
	const summary = async (ssh) => {
		const h = await mountAdminsView({ url: 'https://router.test/cgi-bin/luci/admin/admins#ssh', ssh: Object.assign({ installed: true, available: true, keys: [] }, ssh) });
		return h.root.querySelector('[data-ssh-summary="1"]')?.textContent || '';
	};
	assert.match(await summary({ settings: base }), /Root can log in over SSH with a password\./);
	const key = { type: 'ssh-ed25519', comment: 'work', fingerprint: 'SHA256:key', usable: true };
	assert.match(await summary({ settings: base, keys: [ key ] }), /with a password or an SSH key\./);
	assert.match(await summary({ settings: { ...base, password_auth: false, root_password_auth: false }, keys: [ key ] }), /with an SSH key\./);
	assert.match(await summary({ settings: { ...base, password_auth: false, root_password_auth: false } }), /Nobody can log in over SSH\./);
	assert.match(await summary({ settings: { ...base, enable: false } }), /Nobody can log in over SSH\./);
	assert.match(await summary({ settings: { ...base, root_login: false }, keys: [ key ] }), /Nobody can log in over SSH\./);
	assert.equal(await summary({ settings: null }), '');
	assert.equal(await summary({ settings: { ...base, password_auth: false, root_password_auth: false }, keys: [ { ...key, usable: false } ], key_types_known: false }), '');
});

test('SSH Access tab sends only changed settings and skips the backend when nothing changed', async () => {
	const fp1 = 'SHA256:0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';
	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		handlers: {
			ssh_get: () => ({
				ok: true, installed: true, available: true,
				keys: [ { type: 'ssh-ed25519', comment: 'work@laptop', fingerprint: fp1 } ],
				settings: { enable: true, password_auth: true, root_password_auth: true, lan_only: false, interface: '', port: 22 }
			}),
			ssh_settings_set: (args, state) => {
				const cur = state.ssh.settings || {};
				state.ssh.settings = Object.assign({}, cur, {
					enable: args[0] !== undefined ? args[0] : cur.enable
				});
				return { ok: true, settings: state.ssh.settings };
			}
		}
	});
	const form = h.root.querySelector('form[data-form="ssh-settings"]');
	form.querySelector('input[name="current_password"]').value = 'RootPass123!';
	form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.equal(h.rpcCalls.filter((c) => c.method === 'ssh_settings_set').length, 0);
	assert.match(form.querySelector('.ew-adm-timeout-msg').textContent, /Nothing to save/);

	form.querySelector('input[name="enable"]').checked = false;
	form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await confirmSshChange(h);
	const call = h.rpcCalls.find((c) => c.method === 'ssh_settings_set');
	assert.deepEqual(call.args, [false, undefined, undefined, undefined, 'RootPass123!', undefined]);
});

test('SSH Access tab does not send aggregate password or LAN values for mixed sections', async () => {
	const fp1 = 'SHA256:0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';
	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		handlers: {
			ssh_get: () => ({
				ok: true, installed: true, available: true,
				keys: [ { type: 'ssh-ed25519', comment: 'work@laptop', fingerprint: fp1 } ],
				settings: {
					enable: true, password_auth: true, root_password_auth: true,
					lan_only: true, interface: 'lan', port: 22,
					sections: [
						{ name: 'db0', enable: true, password_auth: false, root_password_auth: false, lan_only: true, interface: 'lan', port: 22 },
						{ name: 'db1', enable: true, password_auth: true, root_password_auth: true, lan_only: false, interface: '', port: 22 }
					]
				}
			}),
			ssh_settings_set: (args) => {
				if (args[1] === true) return { ok: false, error: 'password_auth_not_allowed' };
				if (args[3] === true) return { ok: false, error: 'lan_interface_missing' };
				return { ok: true };
			}
		}
	});
	const note = h.root.querySelector('[data-ssh-sections="1"]');
	assert.ok(note.querySelector('[data-ssh-sections-combined="1"]'));
	assert.match(note.textContent, /db0/);
	assert.match(note.textContent, /db1/);
	assert.match(note.textContent, /password login off/);
	assert.match(note.textContent, /password login on/);
	const form = h.root.querySelector('form[data-form="ssh-settings"]');
	form.querySelector('input[name="enable"]').checked = false;
	form.querySelector('input[name="current_password"]').value = 'RootPass123!';
	form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await confirmSshChange(h);
	const call = h.rpcCalls.find((c) => c.method === 'ssh_settings_set');
	assert.deepEqual(call.args, [false, undefined, undefined, undefined, 'RootPass123!', undefined]);
	assert.doesNotMatch(form.querySelector('.ew-adm-timeout-msg').textContent, /Could not update/);
});

test('SSH Access tab allows enabling SSH without keys when password login stays on', async () => {
	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		ssh: {
			installed: true, available: true, keys: [],
			settings: { enable: false, password_auth: true, root_password_auth: true, lan_only: false, interface: '', port: 22 }
		}
	});
	const form = h.root.querySelector('form[data-form="ssh-settings"]');
	form.querySelector('input[name="enable"]').checked = true;
	form.querySelector('input[name="current_password"]').value = 'RootPass123!';
	form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	const call = h.rpcCalls.find((c) => c.method === 'ssh_settings_set');
	assert.ok(call);
	assert.deepEqual(call.args, [true, undefined, undefined, undefined, 'RootPass123!', undefined]);

	const blocked = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		ssh: {
			installed: true, available: true, keys: [],
			settings: { enable: false, password_auth: false, root_password_auth: true, lan_only: false, interface: '', port: 22 }
		}
	});
	const blockedForm = blocked.root.querySelector('form[data-form="ssh-settings"]');
	blockedForm.querySelector('input[name="enable"]').checked = true;
	blockedForm.querySelector('input[name="current_password"]').value = 'RootPass123!';
	blockedForm.dispatchEvent(new blocked.window.Event('submit', { cancelable: true }));
	await flush();
	assert.equal(blocked.rpcCalls.filter((c) => c.method === 'ssh_settings_set').length, 0);
	assert.match(blockedForm.querySelector('.ew-adm-timeout-msg').textContent, /Add at least one SSH public key/);

	for (const field of ['password_auth', 'root_password_auth']) {
		const pwOff = await mountAdminsView({
			url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
			ssh: {
				installed: true, available: true, keys: [],
				settings: { enable: true, password_auth: true, root_password_auth: true, lan_only: false, interface: '', port: 22 }
			}
		});
		const pwForm = pwOff.root.querySelector('form[data-form="ssh-settings"]');
		pwForm.querySelector(`input[name="${field}"]`).checked = false;
		pwForm.querySelector('input[name="current_password"]').value = 'RootPass123!';
		pwForm.dispatchEvent(new pwOff.window.Event('submit', { cancelable: true }));
		await flush();
		assert.equal(pwOff.rpcCalls.filter((c) => c.method === 'ssh_settings_set').length, 0);
		assert.match(pwForm.querySelector('.ew-adm-timeout-msg').textContent, /Add at least one SSH public key/);
	}

	const mixed = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		ssh: {
			installed: true, available: true, keys: [],
			settings: {
				enable: false, password_auth: true, root_password_auth: true,
				lan_only: false, interface: '', port: 22,
				sections: [
					{ name: 'db0', enable: false, password_auth: true, root_password_auth: false, lan_only: false, interface: '', port: 22 },
					{ name: 'db1', enable: false, password_auth: false, root_password_auth: true, lan_only: false, interface: '', port: 22 }
				]
			}
		},
		handlers: { ssh_settings_set: () => ({ ok: false, error: 'ssh_lockout_no_keys' }) }
	});
	const mixedForm = mixed.root.querySelector('form[data-form="ssh-settings"]');
	mixedForm.querySelector('input[name="enable"]').checked = true;
	mixedForm.querySelector('input[name="current_password"]').value = 'RootPass123!';
	mixedForm.dispatchEvent(new mixed.window.Event('submit', { cancelable: true }));
	await flush();
	assert.ok(mixed.rpcCalls.find((c) => c.method === 'ssh_settings_set'));
	assert.match(mixedForm.querySelector('.ew-adm-timeout-msg').textContent, /Add at least one SSH public key/);
});

test('SSH Access tab does not offer to delete the only key when it has options and passwords are off', async () => {
	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		ssh: {
			installed: true, available: true,
			keys: [ { type: 'ssh-ed25519', comment: 'only', fingerprint: 'SHA256:only', restricted: true, usable: true } ],
			settings: { enable: true, password_auth: false, root_password_auth: false, root_login: true, lan_only: false, interface: '', port: 22 }
		}
	});
	assert.equal(h.root.querySelector('[data-action="delete-ssh-key"]').disabled, true);
	assert.ok(h.root.querySelector('[data-lockout-note="last-key"]'));
});

test('SSH Access tab keeps the only key locked when the supported key types are unknown', async () => {
	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		ssh: {
			installed: true, available: true, key_types_known: false,
			keys: [ { type: 'ssh-ed25519', comment: 'only', fingerprint: 'SHA256:only', restricted: false, usable: false } ],
			settings: { enable: true, password_auth: false, root_password_auth: false, root_login: true, lan_only: false, interface: '', port: 22 }
		}
	});
	assert.equal(h.root.querySelector('[data-action="delete-ssh-key"]').disabled, true);
});

test('SSH Access tab reports unsafe authorized keys and missing LAN interface errors honestly', async () => {
	const unsafe = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		handlers: { ssh_get: () => ({ ok: false, error: 'unsafe_authorized_keys' }) }
	});
	const notice = unsafe.root.querySelector('.u-sinfo.warn');
	assert.ok(notice);
	assert.match(notice.textContent, /regular file owned by root/);
	assert.equal(unsafe.root.querySelector('[data-ssh-unavailable="1"]'), null);
	const reads = unsafe.rpcCalls.filter((c) => c.method === 'ssh_get').length;
	notice.querySelector('[data-action="retry"]').click();
	await flush();
	assert.equal(unsafe.rpcCalls.filter((c) => c.method === 'ssh_get').length, reads + 1);

	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		handlers: {
			ssh_get: () => ({
				ok: true, installed: true, available: true,
				keys: [ { type: 'ssh-ed25519', comment: 'work@laptop', fingerprint: 'SHA256:0123456789abcdefghijklmnopqrstuvwxyzABCDEFG' } ],
				settings: { enable: true, password_auth: true, root_password_auth: true, lan_only: false, interface: '', port: 22 }
			}),
			ssh_settings_set: () => ({ ok: false, error: 'lan_interface_missing' })
		}
	});
	const form = h.root.querySelector('form[data-form="ssh-settings"]');
	form.querySelector('input[name="lan_only"]').checked = true;
	form.querySelector('input[name="current_password"]').value = 'RootPass123!';
	form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await confirmSshChange(h);
	assert.match(form.querySelector('.ew-adm-timeout-msg').textContent, /No LAN network interface was found/);
});

test('SSH Access tab shows custom restrictions, requires explicit replacement, and reports reload recovery states', async () => {
	const fp1 = 'SHA256:0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';
	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		ssh: {
			installed: true,
			available: true,
			keys: [ { type: 'ssh-ed25519', comment: 'work@laptop', fingerprint: fp1 } ],
			settings: { enable: true, password_auth: true, root_password_auth: true, lan_only: false, interface: 'wan', port: 22 }
		},
		handlers: {
			ssh_settings_set: (args) => ({ ok: false, error: args[5] ? 'reload_failed_not_running' : 'custom_interface_conflict' })
		}
	});
	const note = h.root.querySelector('[data-custom-restriction="1"]');
	assert.ok(note);
	assert.match(note.textContent, /Custom restriction.*wan/);
	const form = h.root.querySelector('form[data-form="ssh-settings"]');
	const lanCb = form.querySelector('input[name="lan_only"]');
	const replaceWrap = form.querySelector('[data-replace-interface="1"]');
	const replaceCb = form.querySelector('input[name="replace_interface"]');
	assert.equal(lanCb.checked, false);
	assert.equal(replaceWrap.hidden, true);
	lanCb.checked = true;
	lanCb.dispatchEvent(new h.window.Event('change'));
	assert.equal(replaceWrap.hidden, false);
	form.querySelector('input[name="current_password"]').value = 'RootPass123!';
	form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.equal(h.rpcCalls.filter((c) => c.method === 'ssh_settings_set').length, 0);
	assert.match(form.querySelector('.ew-adm-timeout-msg').textContent, /custom interface/i);
	replaceCb.checked = true;
	form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await confirmSshChange(h);
	const call = h.rpcCalls.find((c) => c.method === 'ssh_settings_set');
	assert.deepEqual(call.args, [undefined, undefined, undefined, true, 'RootPass123!', true]);
	const msg = form.querySelector('.ew-adm-timeout-msg').textContent;
	assert.match(msg, /restored on disk/);
	assert.match(msg, /still did not reload/);
	assert.doesNotMatch(msg, /reloaded successfully/);
});

test('SSH Access tab clears stale keys and settings when a refresh read fails', async () => {
	const fp1 = 'SHA256:0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';
	const fp2 = 'SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/ABCDE';
	const sampleKey2 = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA backup@host';
	let reads = 0;
	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		handlers: {
			ssh_get: () => {
				reads++;
				if (reads > 1) return { ok: false, error: 'unsafe_authorized_keys' };
				return {
					ok: true, installed: true, available: true,
					keys: [ { type: 'ssh-ed25519', comment: 'work@laptop', fingerprint: fp1 } ],
					settings: { enable: true, password_auth: true, root_password_auth: true, lan_only: false, interface: '', port: 22 }
				};
			},
			ssh_key_add: (args, state) => {
				const entry = { type: 'ssh-rsa', comment: args[1] || '', fingerprint: fp2 };
				state.ssh.keys.push(entry);
				return { ok: true, key: entry, count: state.ssh.keys.length };
			}
		}
	});
	const submit = (form) => form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	assert.ok(h.root.textContent.includes(fp1));
	h.root.querySelector('[data-action="add-ssh-key"]').click();
	const modal = h.getModal();
	modal.querySelector('textarea[name="key"]').value = sampleKey2;
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	await flush();
	await flush();
	assert.ok(h.root.querySelector('[data-action="retry"]'));
	assert.equal(h.root.textContent.includes(fp1), false);
	assert.equal(h.root.querySelector('form[data-form="ssh-settings"]'), null);
});

test('SSH Access tab shows every Dropbear section and locks deletion only for the last key that can log in', async () => {
	const fp1 = 'SHA256:0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';
	const fp2 = 'SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/ABCDE';
	const h = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#ssh',
		handlers: {
			ssh_get: () => ({
				ok: true, installed: true, available: true,
				keys: [
					{ type: 'ecdsa-sha2-nistp256', comment: 'old@host', fingerprint: fp1, usable: false },
					{ type: 'sk-ssh-ed25519@openssh.com', comment: 'sk@host', fingerprint: fp2, usable: false },
					{ type: 'ssh-ed25519', comment: 'restricted@host', fingerprint: 'SHA256:restrictedrestrictedrestrictedrestrictedres', usable: true, restricted: true }
				],
				settings: {
					enable: true, password_auth: false, root_password_auth: false,
					lan_only: true, interface: 'lan', port: 22,
					sections: [
						{ name: 'db0', enable: true, password_auth: false, root_password_auth: false, lan_only: true, interface: 'lan', port: 22 },
						{ name: 'db1', enable: false, password_auth: true, root_password_auth: true, lan_only: false, interface: 'wan', port: 2222 }
					]
				}
			})
		}
	});
	const sectionsNote = h.root.querySelector('[data-ssh-sections="1"]');
	assert.ok(sectionsNote);
	assert.match(sectionsNote.textContent, /db0/);
	assert.match(sectionsNote.textContent, /db1/);
	assert.match(sectionsNote.textContent, /disabled/);
	assert.match(sectionsNote.textContent, /wan/);
	assert.ok(h.root.querySelector('[data-ssh-sections-combined="1"]'));
	assert.match(sectionsNote.textContent, /password login off/);
	assert.match(sectionsNote.textContent, /password login on/);
	assert.ok(h.root.querySelector('[data-custom-restriction="1"]'));
	assert.match(h.root.querySelector('[data-custom-restriction="1"]').textContent, /wan/);
	assert.ok(h.root.querySelector('[data-lockout-note="no-keys"]'));
	for (const fp of [fp1, fp2]) {
		const btn = h.root.querySelector(`[data-action="delete-ssh-key"][data-fp="${fp}"]`);
		assert.ok(btn);
		assert.equal(btn.disabled, false);
	}
	assert.match(h.root.textContent, /\(restricted\)/);
	assert.ok(h.root.querySelector('[data-ssh-key-restricted="1"]'));
	const restrictedBtn = h.root.querySelector('[data-action="delete-ssh-key"][data-fp="SHA256:restrictedrestrictedrestrictedrestrictedres"]');
	assert.ok(restrictedBtn);
	assert.equal(restrictedBtn.disabled, true);
});

test('Read-only ACL mode shows read-only notice and hides all mutators across Accounts, Sessions, and SSH Access tabs', async () => {
	const fp1 = 'SHA256:0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';
	const h = await mountAdminsView({
		readonly: true,
		ssh: {
			installed: true,
			available: true,
			keys: [ { type: 'ssh-ed25519', comment: 'work@laptop', fingerprint: fp1 } ],
			settings: { enable: true, password_auth: false, root_password_auth: false, lan_only: true, interface: 'lan', port: 22 }
		}
	});
	assert.ok(h.root.querySelector('[data-readonly-note="1"]'));
	assert.equal(h.root.querySelector('[data-action="add-admin"]'), null);
	assert.equal(h.root.querySelector('[data-action="edit"]'), null);
	assert.equal(h.root.querySelector('[data-action="delete"]'), null);
	assert.equal(h.root.querySelector('[data-action="reset-password"]'), null);
	assert.equal(h.root.querySelector('[data-action="toggle-status"]'), null);

	h.root.querySelector('[data-tab="sessions"]').click();
	await flush();
	assert.equal(h.root.querySelector('[data-action="revoke-others"]'), null);
	assert.equal(h.root.querySelector('[data-action="revoke-session"]'), null);
	assert.equal(h.root.querySelector('[data-action="save-timeout"]'), null);
	assert.equal(h.root.querySelector('input[name="timeout_minutes"]').disabled, true);

	h.root.querySelector('[data-tab="ssh"]').click();
	await flush();
	assert.ok(h.root.textContent.includes(fp1));
	assert.equal(h.root.querySelector('[data-action="add-ssh-key"]'), null);
	assert.equal(h.root.querySelector('[data-action="delete-ssh-key"]'), null);
	assert.equal(h.root.querySelector('[data-action="save-ssh-settings"]'), null);
	assert.equal(h.root.querySelector('input[name="current_password"]'), null);
	for (const name of ['enable', 'password_auth', 'root_password_auth', 'lan_only', 'replace_interface'])
		assert.equal(h.root.querySelector(`input[name="${name}"]`).disabled, true);
});

test('Enable/disable sends only enabled state and cannot restore a stale role or display name', async () => {
	const h = await mountAdminsView({
		accounts: [
			{ username: 'root', role: 'admin', role_label: 'Administrator', display_name: 'Primary', disabled: false, is_root: true, is_current: true, active_sessions: 1 },
			{ username: 'bob', role: 'admin', role_label: 'Administrator', display_name: 'Old Name', disabled: true, is_root: false, is_current: false, active_sessions: 0 }
		],
		handlers: {
			update: (args, state) => {
				const acc = state.accounts.find((a) => a.username === args[0]);
				if (acc) {
					if (args[1] != null && args[1] !== '')
						acc.role = args[1];
					if (typeof args[2] === 'string')
						acc.display_name = args[2];
					acc.disabled = args[3];
				}
				return { ok: true };
			}
		}
	});
	// Another admin demoted bob while this page was open.
	h.state.accounts = h.state.accounts.map((a) => a.username == 'bob'
		? Object.assign({}, a, { role: 'viewer', role_label: 'Viewer', display_name: 'New Name' })
		: a);
	h.root.querySelector('[data-action="toggle-status"][data-user="bob"]').click();
	const modal = h.getModal();
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	const call = h.rpcCalls.find((c) => c.method === 'update');
	assert.deepEqual(call.sent, { username: 'bob', disabled: false, current_password: 'RootPass123!' });
	assert.equal('role' in call.sent, false);
	assert.equal('display_name' in call.sent, false);
	const bob = h.state.accounts.find((a) => a.username === 'bob');
	assert.equal(bob.role, 'viewer');
	assert.equal(bob.display_name, 'New Name');
	assert.equal(bob.disabled, false);
});

test('Failed account and session reads show errors with retry instead of empty or stale rows', async () => {
	let failList = true;
	let failSessions = true;
	const handlers = {
		list: (_, state) => failList ? { ok: false, error: 'request_failed' }
			: { ok: true, current_user: state.currentUser, session_timeout: state.sessionTimeout, session_timeout: state.sessionTimeout, accounts: state.accounts },
		sessions: (_, state) => failSessions ? { ok: false, error: 'request_failed' }
			: { ok: true, session_timeout: state.sessionTimeout, sessions: state.sessions }
	};
	const h = await mountAdminsView({ handlers });
	let box = h.root.querySelector('.u-sinfo.warn[role="alert"]');
	assert.ok(box);
	assert.match(box.textContent, /did not answer/i);
	assert.equal(h.root.querySelector('[data-action="add-admin"]'), null);
	assert.equal(h.root.textContent.includes('No administrator accounts found'), false);
	failList = false;
	failSessions = false;
	box.querySelector('[data-action="retry"]').click();
	await flush();
	assert.equal(h.root.querySelector('.u-sinfo.warn[role="alert"]'), null);
	assert.ok(h.root.textContent.includes('alice'));

	h.root.querySelector('[data-tab="sessions"]').click();
	failSessions = true;
	await h.mod.refresh();
	box = h.root.querySelector('.u-sinfo.warn[role="alert"]');
	assert.ok(box);
	assert.match(box.textContent, /did not answer/i);
	assert.equal(h.root.textContent.includes('No active sessions'), false);
	assert.equal(h.root.querySelector('[data-action="revoke-session"]'), null);
	assert.equal(h.root.querySelector('[data-action="revoke-others"]'), null);

	failSessions = false;
	failList = true;
	h.root.querySelector('[data-tab="accounts"]').click();
	await h.mod.refresh();
	assert.ok(h.root.querySelector('.u-sinfo.warn[role="alert"]'));
	assert.equal(h.root.textContent.includes('Alice Ops'), false);
	assert.equal(h.root.querySelector('[data-action="edit"]'), null);
});

test('Write controls fail closed when the write check is missing, undefined or rejects', async () => {
	for (const canWrite of [null, () => undefined, () => Promise.reject(new Error('denied'))]) {
		const h = await mountAdminsView({ canWrite });
		assert.ok(h.root.querySelector('[data-readonly-note="1"]'));
		assert.equal(h.root.querySelector('[data-action="add-admin"]'), null);
		assert.equal(h.root.querySelector('[data-action="edit"]'), null);
		assert.equal(h.root.querySelector('[data-action="delete"]'), null);
		assert.equal(h.root.querySelector('[data-action="toggle-status"]'), null);
	}
});

test('Password length is checked in UTF-8 bytes and password inputs have no minlength', async () => {
	let creates = 0;
	const h = await mountAdminsView({
		handlers: {
			create: () => {
				creates++;
				return { ok: true };
			}
		}
	});
	h.root.querySelector('[data-action="add-admin"]').click();
	let modal = h.getModal();
	let pw = modal.querySelector('input[name="password"]');
	assert.equal(pw.hasAttribute('minlength'), false);
	assert.equal(modal.querySelector('input[name="confirm_password"]').hasAttribute('minlength'), false);
	// Four emoji are 4 characters but 16 UTF-8 bytes, so the server accepts them.
	modal.querySelector('input[name="username"]').value = 'charlie';
	pw.value = '😀'.repeat(4);
	modal.querySelector('input[name="confirm_password"]').value = '😀'.repeat(4);
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.equal(creates, 1);
	assert.equal(h.getModal(), null);

	// 33 emoji are 33 characters but 132 UTF-8 bytes, so the server rejects them.
	h.root.querySelector('[data-action="add-admin"]').click();
	modal = h.getModal();
	modal.querySelector('input[name="username"]').value = 'dave';
	pw = modal.querySelector('input[name="password"]');
	pw.value = '😀'.repeat(33);
	modal.querySelector('input[name="confirm_password"]').value = '😀'.repeat(33);
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.equal(creates, 1);
	assert.match(modal.querySelector('.u-pw-err').textContent, /128/);
	modal.querySelector('button[type="button"]').click();

	h.root.querySelector('[data-action="reset-password"][data-user="alice"]').click();
	modal = h.getModal();
	assert.equal(modal.querySelector('input[name="new_password"]').hasAttribute('minlength'), false);
	assert.equal(modal.querySelector('input[name="confirm_password"]').hasAttribute('minlength'), false);
});

test('Edit sends only changed fields, keeps locked or stale fields untouched, and reports nothing to save', async () => {
	const h = await mountAdminsView({
		accounts: [
			{ username: 'root', role: 'admin', role_label: 'Administrator', display_name: 'Primary', disabled: false, is_root: true, is_current: true, active_sessions: 1, last_admin: false },
			{ username: 'alice', role: 'admin', role_label: 'Administrator', display_name: 'Old Name', disabled: false, is_root: false, is_current: false, active_sessions: 1, last_admin: false }
		],
		handlers: {
			update: (args, state) => {
				const acc = state.accounts.find((a) => a.username === args[0]);
				if (acc) {
					if (args[1] !== undefined && args[1] !== '') acc.role = args[1];
					if (typeof args[2] === 'string') acc.display_name = args[2];
					if (args[3] !== undefined) acc.disabled = args[3];
				}
				return { ok: true };
			}
		}
	});
	const submit = (form) => form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	// Nothing changed: no RPC and a clear message.
	h.root.querySelector('[data-action="edit"][data-user="alice"]').click();
	let modal = h.getModal();
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	await flush();
	assert.equal(h.rpcCalls.filter((c) => c.method === 'update').length, 0);
	assert.equal(modal.querySelector('.u-pw-err').textContent, 'Nothing to save.');
	modal.querySelector('button[type="button"]').click();

	// Another admin demoted and disabled alice; saving only display_name must not restore them.
	h.state.accounts = h.state.accounts.map((a) => a.username == 'alice'
		? Object.assign({}, a, { role: 'viewer', role_label: 'Viewer', disabled: true })
		: a);
	h.root.querySelector('[data-action="edit"][data-user="alice"]').click();
	modal = h.getModal();
	modal.querySelector('input[name="display_name"]').value = 'New Name';
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	await flush();
	const edit = h.rpcCalls.find((c) => c.method === 'update');
	assert.deepEqual(edit.sent, { username: 'alice', display_name: 'New Name', current_password: 'RootPass123!' });
	assert.equal('role' in edit.sent, false);
	assert.equal('disabled' in edit.sent, false);
	const alice = h.state.accounts.find((a) => a.username === 'alice');
	assert.equal(alice.role, 'viewer');
	assert.equal(alice.disabled, true);
	assert.equal(alice.display_name, 'New Name');

	// Locked fields are never sent when editing root's display name.
	h.root.querySelector('[data-action="edit"][data-user="root"]').click();
	modal = h.getModal();
	modal.querySelector('input[name="display_name"]').value = 'Renamed Root';
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	submit(modal.querySelector('form'));
	await flush();
	const rootEdit = h.rpcCalls.filter((c) => c.method === 'update')[1];
	assert.deepEqual(rootEdit.sent, { username: 'root', display_name: 'Renamed Root', current_password: 'RootPass123!' });
});

test('Edit and Reset password dialogs warn before signing out active sessions', async () => {
	const h = await mountAdminsView();
	h.root.querySelector('[data-action="edit"][data-user="alice"]').click();
	let modal = h.getModal();
	let warn = modal.querySelector('[data-session-warning]');
	assert.ok(warn);
	assert.equal(warn.hidden, true);
	const roleSel = modal.querySelector('select[name="role"]');
	roleSel.value = 'viewer';
	roleSel.dispatchEvent(new h.window.Event('change'));
	assert.equal(warn.hidden, false);
	assert.match(warn.textContent, /active sessions for this account will be signed out/i);
	roleSel.value = 'network_admin';
	roleSel.dispatchEvent(new h.window.Event('change'));
	assert.equal(warn.hidden, true);
	const enabled = modal.querySelector('input[name="enabled"]');
	enabled.checked = false;
	enabled.dispatchEvent(new h.window.Event('change'));
	assert.equal(warn.hidden, false);
	enabled.checked = true;
	enabled.dispatchEvent(new h.window.Event('change'));
	assert.equal(warn.hidden, true);
	modal.querySelector('button[type="button"]').click();

	h.root.querySelector('[data-action="reset-password"][data-user="alice"]').click();
	modal = h.getModal();
	warn = modal.querySelector('[data-session-warning]');
	assert.ok(warn);
	assert.equal(warn.hidden, false);
	assert.equal(warn.textContent, 'Active sessions for this account will be signed out.');
	modal.querySelector('button[type="button"]').click();

	h.root.querySelector('[data-action="reset-password"][data-user="root"]').click();
	modal = h.getModal();
	warn = modal.querySelector('[data-session-warning]');
	assert.ok(warn);
	assert.equal(warn.hidden, false);
	assert.equal(warn.textContent, 'Active sessions for this account will be signed out, except your current session.');
	modal.querySelector('button[type="button"]').click();
});

test('Account dialogs label their controls, tab focus survives, and stale success does not close a newer dialog', async () => {
	const h = await mountAdminsView();
	// Every control in all five dialogs has a programmatic label.
	const checkLabels = (modal) => {
		for (const el of modal.querySelectorAll('input, select')) {
			const labelled = el.closest('label') || (el.id && modal.querySelector(`label[for="${el.id}"]`));
			assert.ok(labelled, `${el.name || el.type} has no label`);
		}
	};
	h.root.querySelector('[data-action="add-admin"]').click();
	checkLabels(h.getModal());
	h.getModal().querySelector('button[type="button"]').click();

	for (const action of ['edit', 'toggle-status', 'reset-password', 'delete']) {
		const btn = h.root.querySelector(`[data-action="${action}"][data-user="alice"]`);
		if (!btn || btn.disabled)
			continue;
		btn.click();
		checkLabels(h.getModal());
		h.getModal().querySelector('button[type="button"]').click();
	}
	// root reset is available to root; also covers its dialog.
	h.root.querySelector('[data-action="reset-password"][data-user="root"]').click();
	checkLabels(h.getModal());
	h.getModal().querySelector('button[type="button"]').click();

	// Focus moves to the newly selected tab button.
	const accountsTab = h.root.querySelector('[data-tab="accounts"]');
	accountsTab.focus();
	const sessionsTab = h.root.querySelector('[data-tab="sessions"]');
	sessionsTab.focus();
	sessionsTab.click();
	await flush();
	assert.equal(h.document.activeElement, h.root.querySelector('[data-tab="sessions"]'));
	h.root.querySelector('[data-tab="accounts"]').click();
	await flush();

	// A late Create success must not close an Edit dialog opened after cancelling Create.
	let release;
	const h2 = await mountAdminsView({
		handlers: {
			create: () => new Promise((resolve) => { release = resolve; })
		}
	});
	h2.root.querySelector('[data-action="add-admin"]').click();
	let modal = h2.getModal();
	modal.querySelector('input[name="username"]').value = 'charlie';
	modal.querySelector('input[name="password"]').value = 'CharPass123!';
	modal.querySelector('input[name="confirm_password"]').value = 'CharPass123!';
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	modal.querySelector('form').dispatchEvent(new h2.window.Event('submit', { cancelable: true }));
	await flush();
	modal.querySelector('button[type="button"]').click();
	assert.equal(h2.getModal(), null);
	h2.root.querySelector('[data-action="edit"][data-user="alice"]').click();
	const editModal = h2.getModal();
	assert.match(editModal.dataset.title, /Edit account/);
	release({ ok: true });
	await flush();
	assert.equal(h2.getModal(), editModal);
	assert.match(h2.getModal().dataset.title, /Edit account/);
});

test('Server last_admin flag locks delete, disable and demote, and last_admin errors are shown', async () => {
	const h = await mountAdminsView({
		accounts: [
			{ username: 'root', role: 'admin', role_label: 'Administrator', display_name: '', disabled: true, is_root: true, is_current: true, active_sessions: 0, last_admin: false },
			{ username: 'bob', role: 'admin', role_label: 'Administrator', display_name: '', disabled: false, is_root: false, is_current: false, active_sessions: 1, last_admin: true }
		],
		handlers: {
			update: () => ({ ok: false, error: 'last_admin' })
		}
	});
	const del = h.root.querySelector('[data-action="delete"][data-user="bob"]');
	const toggle = h.root.querySelector('[data-action="toggle-status"][data-user="bob"]');
	assert.equal(del.disabled, true);
	assert.match(del.title, /last active Administrator/i);
	assert.equal(toggle.disabled, true);
	assert.match(toggle.title, /At least one active Administrator/i);
	h.root.querySelector('[data-action="edit"][data-user="bob"]').click();
	const modal = h.getModal();
	assert.equal(modal.querySelector('select[name="role"]').disabled, true);
	assert.equal(modal.querySelector('input[name="enabled"]').disabled, true);
	modal.querySelector('input[name="display_name"]').value = 'Renamed';
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.match(modal.querySelector('.u-pw-err').textContent, /At least one active Administrator must remain/);
});

test('Session errors distinguish saved changes from nothing changed and sign-out failures', async () => {
	let listCalls = 0;
	let mode = 'saved_destroy';
	const h = await mountAdminsView({
		handlers: {
			list: (_, state) => {
				listCalls++;
				return { ok: true, current_user: state.currentUser, session_timeout: state.sessionTimeout, accounts: state.accounts };
			},
			update: () => mode === 'saved_destroy'
				? { ok: false, error: 'session_destroy_failed', revoked_sessions: 1, saved: true }
				: { ok: false, error: 'session_list_failed', revoked_sessions: 0 },
			revoke_other_sessions: () => ({ ok: false, error: 'session_destroy_failed', revoked: 0 }),
			revoke_session: () => ({ ok: false, error: 'session_list_failed', revoked: 0 })
		}
	});
	// Saved change: close dialog, show saved warning, reload list.
	let before = listCalls;
	h.root.querySelector('[data-action="toggle-status"][data-user="alice"]').click();
	let modal = h.getModal();
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.equal(h.getModal(), null);
	assert.match(h.root.querySelector('.ew-adm-status').textContent, /change was saved.*could not be signed out/i);
	assert.ok(listCalls > before);

	// Unsaved error: keep dialog open and say nothing was changed.
	mode = 'unsaved_list';
	before = listCalls;
	h.root.querySelector('[data-action="toggle-status"][data-user="alice"]').click();
	modal = h.getModal();
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.ok(h.getModal());
	assert.equal(modal.querySelector('.u-pw-err').textContent, 'The router could not check active sessions. Nothing was changed.');
	assert.equal(listCalls, before);

	// Sign-out failures never claim an account change was saved.
	h.root.querySelector('[data-tab="sessions"]').click();
	await flush();
	h.root.querySelector('[data-action="revoke-others"]').click();
	await flush();
	assert.match(h.root.querySelector('.ew-adm-status').textContent, /Some sessions could not be signed out\./);
	assert.equal(h.root.textContent.includes('change was saved'), false);

	h.root.querySelector('[data-action="revoke-session"][data-user="alice"]').click();
	await flush();
	assert.match(h.root.querySelector('.ew-adm-status').textContent, /could not check active sessions.*may not have been signed out/i);
});

test('Root step-up password errors mention setting a root password first', async () => {
	const handlers = { create: () => ({ ok: false, error: 'invalid_password' }) };
	const h = await mountAdminsView({ currentUser: 'root', handlers });
	h.root.querySelector('[data-action="add-admin"]').click();
	let modal = h.getModal();
	modal.querySelector('input[name="username"]').value = 'charlie';
	modal.querySelector('input[name="password"]').value = 'CharPass123!';
	modal.querySelector('input[name="confirm_password"]').value = 'CharPass123!';
	modal.querySelector('input[name="current_password"]').value = 'x';
	modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.match(modal.querySelector('.u-pw-err').textContent, /If root has no password yet, set one first under System\./);

	const h2 = await mountAdminsView({
		currentUser: 'alice',
		accounts: [
			{ username: 'root', role: 'admin', role_label: 'Administrator', display_name: '', disabled: false, is_root: true, is_current: false, active_sessions: 1, last_admin: false },
			{ username: 'alice', role: 'admin', role_label: 'Administrator', display_name: '', disabled: false, is_root: false, is_current: true, active_sessions: 1, last_admin: false }
		],
		handlers
	});
	h2.root.querySelector('[data-action="add-admin"]').click();
	modal = h2.getModal();
	modal.querySelector('input[name="username"]').value = 'charlie';
	modal.querySelector('input[name="password"]').value = 'CharPass123!';
	modal.querySelector('input[name="confirm_password"]').value = 'CharPass123!';
	modal.querySelector('input[name="current_password"]').value = 'WrongPass1!';
	modal.querySelector('form').dispatchEvent(new h2.window.Event('submit', { cancelable: true }));
	await flush();
	assert.doesNotMatch(modal.querySelector('.u-pw-err').textContent, /If root has no password yet/);
});

test('Password fields are cleared on close and success, and current password after invalid_password', async () => {
	let createRes = { ok: false, error: 'invalid_password' };
	const h = await mountAdminsView({ handlers: { create: () => createRes } });
	h.root.querySelector('[data-action="add-admin"]').click();
	let modal = h.getModal();
	let pw = modal.querySelector('input[name="password"]');
	let cfm = modal.querySelector('input[name="confirm_password"]');
	let cur = modal.querySelector('input[name="current_password"]');
	pw.value = 'CharPass123!';
	cfm.value = 'CharPass123!';
	cur.value = 'RootPass123!';
	modal.querySelector('button[type="button"]').click();
	assert.equal(h.getModal(), null);
	assert.equal(pw.value, '');
	assert.equal(cfm.value, '');
	assert.equal(cur.value, '');

	h.root.querySelector('[data-action="add-admin"]').click();
	modal = h.getModal();
	modal.querySelector('input[name="username"]').value = 'charlie';
	pw = modal.querySelector('input[name="password"]');
	cfm = modal.querySelector('input[name="confirm_password"]');
	cur = modal.querySelector('input[name="current_password"]');
	pw.value = 'CharPass123!';
	cfm.value = 'CharPass123!';
	cur.value = 'WrongPass1!';
	modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.ok(h.getModal());
	assert.equal(cur.value, '');
	assert.equal(pw.value, 'CharPass123!');
	assert.equal(cfm.value, 'CharPass123!');

	createRes = { ok: true };
	cur.value = 'RootPass123!';
	modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.equal(h.getModal(), null);
	assert.equal(pw.value, '');
	assert.equal(cfm.value, '');
	assert.equal(cur.value, '');
});

test('Requests and Retry show role=status Saving/Loading and clear when done', async () => {
	let release;
	const h = await mountAdminsView({
		handlers: { create: () => new Promise((resolve) => { release = resolve; }) }
	});
	const submitCreate = async (result) => {
		h.root.querySelector('[data-action="add-admin"]').click();
		const modal = h.getModal();
		modal.querySelector('input[name="username"]').value = 'charlie';
		modal.querySelector('input[name="password"]').value = 'CharPass123!';
		modal.querySelector('input[name="confirm_password"]').value = 'CharPass123!';
		modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
		modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
		await flush();
		const status = modal.querySelector('[role="status"]');
		assert.ok(status);
		assert.equal(status.textContent, 'Saving…');
		release(result);
		await flush();
		assert.equal(status.textContent, '');
	};
	await submitCreate({ ok: false, error: 'invalid_password' });
	await submitCreate({ ok: true });

	let fail = true;
	let releaseList;
	let releaseSessions;
	const h2 = await mountAdminsView({
		handlers: {
			list: (_, state) => fail ? { ok: false, error: 'request_failed' }
				: new Promise((resolve) => { releaseList = resolve; }),
			sessions: (_, state) => fail ? { ok: false, error: 'request_failed' }
				: new Promise((resolve) => { releaseSessions = resolve; })
		}
	});
	fail = false;
	h2.root.querySelector('[data-action="retry"]').click();
	await flush();
	const pageStatus = h2.root.querySelector('[data-page-status]');
	assert.ok(pageStatus);
	assert.equal(pageStatus.textContent, 'Loading…');
	releaseList({ ok: true, current_user: 'root', session_timeout: 3600, accounts: h2.state.accounts });
	releaseSessions({ ok: true, session_timeout: 3600, sessions: h2.state.sessions });
	await flush(10);
	assert.equal(pageStatus.textContent, '');

	let releaseRevoke;
	const h3 = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#sessions',
		handlers: { revoke_other_sessions: () => new Promise((resolve) => { releaseRevoke = resolve; }) }
	});
	h3.root.querySelector('[data-action="revoke-others"]').click();
	await flush();
	const revokeStatus = h3.root.querySelector('[data-page-status]');
	assert.equal(revokeStatus.textContent, 'Saving…');
	releaseRevoke({ ok: true, revoked: 1 });
	await flush(10);
	assert.equal(revokeStatus.textContent, '');
});

test('late dialog success cannot close a modal opened by other code', async () => {
	let release;
	const h = await mountAdminsView({
		handlers: { create: () => new Promise((resolve) => { release = resolve; }) }
	});
	h.root.querySelector('[data-action="add-admin"]').click();
	const modal = h.getModal();
	modal.querySelector('input[name="username"]').value = 'charlie';
	modal.querySelector('input[name="password"]').value = 'CharPass123!';
	modal.querySelector('input[name="confirm_password"]').value = 'CharPass123!';
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	const other = h.document.createElement('div');
	h.ui.showModal('Other dialog', [ other ]);
	const otherModal = h.getModal();
	release({ ok: true });
	await flush();
	assert.equal(h.getModal(), otherModal);
});

test('Disabled submit buttons ignore a second Enter submit', async () => {
	let creates = 0;
	let release;
	const h = await mountAdminsView({
		handlers: { create: () => { creates++; return new Promise((resolve) => { release = resolve; }); } }
	});
	h.root.querySelector('[data-action="add-admin"]').click();
	const modal = h.getModal();
	modal.querySelector('input[name="username"]').value = 'charlie';
	modal.querySelector('input[name="password"]').value = 'CharPass123!';
	modal.querySelector('input[name="confirm_password"]').value = 'CharPass123!';
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	const form = modal.querySelector('form');
	form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	form.dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush();
	assert.equal(creates, 1);
	release({ ok: true });
	await flush();

	let timeouts = 0;
	let releaseTimeout;
	const h2 = await mountAdminsView({
		url: 'https://router.test/cgi-bin/luci/admin/admins#sessions',
		handlers: { set_timeout: () => { timeouts++; return new Promise((resolve) => { releaseTimeout = resolve; }); } }
	});
	const timeoutForm = h2.root.querySelector('form.ew-adm-timeout');
	const input = timeoutForm.querySelector('input[name="timeout_minutes"]');
	input.value = '45';
	timeoutForm.dispatchEvent(new h2.window.Event('submit', { cancelable: true }));
	await flush();
	timeoutForm.dispatchEvent(new h2.window.Event('submit', { cancelable: true }));
	await flush();
	assert.equal(timeouts, 1);
	releaseTimeout({ ok: true, timeout: 2700 });
	await flush();
});

test('refresh ignores an older response that finishes after a newer one', async () => {
	let defer = false;
	const pending = [];
	const handlers = {
		list: (_, state) => {
			if (!defer) return { ok: true, current_user: state.currentUser, session_timeout: state.sessionTimeout, accounts: state.accounts };
			return new Promise((resolve) => pending.push({ method: 'list', resolve }));
		},
		sessions: (_, state) => {
			if (!defer) return { ok: true, session_timeout: state.sessionTimeout, sessions: state.sessions };
			return new Promise((resolve) => pending.push({ method: 'sessions', resolve }));
		}
	};
	const h = await mountAdminsView({ handlers });
	defer = true;
	const p1 = h.mod.refresh();
	const p2 = h.mod.refresh();
	await flush();
	const firstList = pending.find((p) => p.method === 'list');
	const firstSessions = pending.filter((p) => p.method === 'sessions')[0];
	const secondList = pending.filter((p) => p.method === 'list')[1];
	const secondSessions = pending.filter((p) => p.method === 'sessions')[1];
	const newerAccounts = [
		{ username: 'root', role: 'admin', role_label: 'Administrator', display_name: 'Newer', disabled: false, is_root: true, is_current: true, active_sessions: 1, last_admin: false }
	];
	const olderAccounts = [
		{ username: 'root', role: 'admin', role_label: 'Administrator', display_name: 'Older', disabled: false, is_root: true, is_current: true, active_sessions: 1, last_admin: false }
	];
	secondList.resolve({ ok: true, current_user: 'root', session_timeout: 3600, accounts: newerAccounts });
	secondSessions.resolve({ ok: true, session_timeout: 3600, sessions: [] });
	await p2;
	assert.match(h.root.textContent, /Newer/);
	firstList.resolve({ ok: true, current_user: 'root', session_timeout: 3600, accounts: olderAccounts });
	firstSessions.resolve({ ok: true, session_timeout: 3600, sessions: [] });
	await p1;
	assert.match(h.root.textContent, /Newer/);
	assert.doesNotMatch(h.root.textContent, /Older/);
});

test('Account dialogs move focus in, trap Tab, close on Escape through the clearing path and restore focus', async () => {
	const h = await mountAdminsView();
	const opener = h.root.querySelector('[data-action="add-admin"]');
	opener.focus();
	opener.click();
	let modal = h.getModal();
	const username = modal.querySelector('input[name="username"]');
	const save = modal.querySelector('button[type="submit"]');
	assert.equal(h.document.activeElement, username);

	// Tab and Shift+Tab wrap inside the dialog.
	save.focus();
	save.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
	assert.equal(h.document.activeElement, username);
	username.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
	assert.equal(h.document.activeElement, save);

	modal.querySelector('input[name="password"]').value = 'Secret123!';
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	h.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	assert.equal(h.getModal(), null);
	assert.equal(modal.querySelector('input[name="password"]').value, '');
	assert.equal(h.document.activeElement, opener);

	// Delete confirms focus Cancel first, and Escape restores the opener or the heading.
	const del = h.root.querySelector('[data-action="delete"][data-user="alice"]');
	del.focus();
	del.click();
	modal = h.getModal();
	assert.equal(h.document.activeElement, modal.querySelector('button[type="button"]'));
	del.remove();
	h.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	assert.equal(h.getModal(), null);
	assert.equal(h.document.activeElement, h.root.querySelector('.ew-adm-head h1'));
});

test('Escape does not dismiss a dialog while its request is running', async () => {
	let release;
	const pending = new Promise((resolve) => { release = resolve; });
	const h = await mountAdminsView({
		handlers: { create: () => pending }
	});
	h.root.querySelector('[data-action="add-admin"]').click();
	const modal = h.getModal();
	modal.querySelector('input[name="username"]').value = 'charlie';
	modal.querySelector('input[name="password"]').value = 'CharPass123!';
	modal.querySelector('input[name="confirm_password"]').value = 'CharPass123!';
	modal.querySelector('input[name="current_password"]').value = 'RootPass123!';
	modal.querySelector('form').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
	await flush(1);
	assert.equal(modal.querySelector('button[type="submit"]').disabled, true);
	h.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	assert.ok(h.getModal(), 'modal stays open while saving');
	release({ ok: true });
	await flush();
	assert.equal(h.getModal(), null);
});

test('Phone layout keeps account actions on screen and gives dialog controls 44px targets', async () => {
	const h = await mountAdminsView();
	const css = h.document.getElementById('ew-admins-css').textContent;
	assert.match(css, /@media \(max-width: 768px\)/);
	assert.match(css, /\.ew-adm-act \.u-slinks \{[^}]*grid-template-columns: 1fr 1fr/);
	assert.match(css, /\.ew-adm-act \.u-link \{[^}]*min-height: 44px/);
	assert.match(css, /\.ew-adm-check \{[^}]*min-height: 44px/);
	assert.match(css, /\.ew-adm-dialog :is\(input|select|button/);
	assert.match(css, /\.ew-adm-dialog button[^{]*\{[^}]*min-height: 44px/);
	assert.equal(h.root.querySelector('td.ew-adm-act').getAttribute('data-label'), 'Actions');
	assert.ok(h.root.querySelector('td[data-label="Account"]'));
});

async function mountMenu({ includeAdminsRoute, dispatchpath = ['admin', 'admins'] }) {
	const node = (name, title, children = [], satisfied = true) => ({ name, title, children, satisfied });
	const adminChildren = [
		node('dashboard', 'Dashboard'),
		node('settings', 'Settings', [
			node('management', 'Management')
		]),
		node('logout', 'Log out')
	];
	if (includeAdminsRoute)
		adminChildren.push(node('admins', 'Admins'));

	const tree = node('', '', [node('admin', 'Administration', adminChildren)]);
	const index = (n) => {
		for (const c of n.children) {
			n.children[c.name] = c;
			index(c);
		}
	};
	index(tree);

	const { window } = new JSDOM(HEADER_SRC.replace(/{[%#{][\s\S]*?[%#}]}/g, ''), {
		url: `https://router.test/cgi-bin/luci/${dispatchpath.join('/')}`,
		runScripts: 'outside-only'
	});
	const { document } = window;
	window.matchMedia = () => ({ matches: false, addEventListener() {} });
	const E = makeE(document, window);

	const ui = {
		menu: {
			load: async () => tree,
			getChildren: (n = tree) => n.children.filter((c) => c.satisfied && c.title)
		}
	};
	const L = {
		env: { dispatchpath, media: '/luci-static/easywrt' },
		url: (...parts) => '/cgi-bin/luci/' + parts.join('/')
	};
	const rpc = { declare: () => async () => { throw new Error('Object not found'); } };

	const mod = window.Function('baseclass', 'ui', 'L', 'E', '_', 'rpc', MENU_SRC)(
		{ extend: (o) => o }, ui, L, E, (s) => s, rpc
	);
	await mod.__init__();
	await flush();
	return { document };
}

test('menu-easywrt routes Admins rail icon directly to admin/admins when installed and falls back cleanly when absent', async () => {
	// Addon installed & ACL satisfied -> direct admin/admins route, active state on Admins, not duplicated in Settings.
	const withAddon = await mountMenu({ includeAdminsRoute: true, dispatchpath: ['admin', 'admins'] });
	const railLinks = [...withAddon.document.querySelectorAll('#u-rail a')];
	const adminsLink = railLinks.find((a) => a.getAttribute('aria-label') === 'Admins');
	const settingsLink = railLinks.find((a) => a.getAttribute('aria-label') === 'Settings');
	assert.ok(adminsLink);
	assert.equal(adminsLink.getAttribute('href'), '/cgi-bin/luci/admin/admins');
	assert.equal(adminsLink.classList.contains('active'), true);
	assert.equal(settingsLink.classList.contains('active'), false);
	const sideLinks = [...withAddon.document.querySelectorAll('#u-snav-list a')].map((a) => a.getAttribute('href'));
	assert.ok(sideLinks.some((h) => h && h.includes('/admin/settings/management')));
	assert.equal(sideLinks.some((h) => h && h.includes('/admin/admins')), false);

	// Addon absent -> preserves fallback to admin/settings/management#password.
	const withoutAddon = await mountMenu({ includeAdminsRoute: false, dispatchpath: ['admin', 'dashboard'] });
	const fallbackLink = [...withoutAddon.document.querySelectorAll('#u-rail a')]
		.find((a) => a.getAttribute('aria-label') === 'Admins');
	assert.ok(fallbackLink);
	assert.equal(fallbackLink.getAttribute('href'), '/cgi-bin/luci/admin/settings/management#password');
});
