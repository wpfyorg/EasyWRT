'use strict';
'require view';
'require dom';
'require ui';
'require rpc';
'require cortex.set as set';
'require cortex.data as data';

/*
 * Admins: administrator accounts, roles, and active LuCI/rpcd sessions.
 * Licensed to the public under the Apache License 2.0.
 */

const callList = rpc.declare({ object: 'easywrt.admins', method: 'list', reject: true });
const callCreate = rpc.declare({ object: 'easywrt.admins', method: 'create', reject: true,
	params: [ 'username', 'password', 'role', 'display_name', 'current_password' ] });
const callUpdate = rpc.declare({ object: 'easywrt.admins', method: 'update', reject: true,
	params: [ 'username', 'role', 'display_name', 'disabled', 'current_password' ] });
const callResetPassword = rpc.declare({ object: 'easywrt.admins', method: 'reset_password', reject: true,
	params: [ 'username', 'new_password', 'current_password' ] });
const callDelete = rpc.declare({ object: 'easywrt.admins', method: 'delete', reject: true,
	params: [ 'username', 'current_password' ] });
const callSessions = rpc.declare({ object: 'easywrt.admins', method: 'sessions', reject: true });
const callRevokeSession = rpc.declare({ object: 'easywrt.admins', method: 'revoke_session', reject: true,
	params: [ 'session_ref', 'allow_current' ] });
const callRevokeOther = rpc.declare({ object: 'easywrt.admins', method: 'revoke_other_sessions', reject: true });
const callSetTimeout = rpc.declare({ object: 'easywrt.admins', method: 'set_timeout', reject: true,
	params: [ 'timeout' ] });
const callSshGet = rpc.declare({ object: 'easywrt.admins', method: 'ssh_get', reject: true });
const callSshKeyAdd = rpc.declare({ object: 'easywrt.admins', method: 'ssh_key_add', reject: true,
	params: [ 'key', 'comment', 'current_password' ] });
const callSshKeyDelete = rpc.declare({ object: 'easywrt.admins', method: 'ssh_key_delete', reject: true,
	params: [ 'fingerprint', 'current_password' ] });
const callSshSettingsSet = rpc.declare({ object: 'easywrt.admins', method: 'ssh_settings_set', reject: true,
	params: [ 'enable', 'password_auth', 'root_password_auth', 'lan_only', 'current_password', 'replace_interface' ] });

const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 128;
const MIN_TIMEOUT_MIN = 5;
const MAX_TIMEOUT_MIN = 1440;
const USERNAME_RE = /^[a-z][a-z0-9_-]{1,31}$/;

const SSH_KEY_TYPES = [
	'ssh-ed25519',
	'ssh-rsa',
	'ecdsa-sha2-nistp256',
	'ecdsa-sha2-nistp384',
	'ecdsa-sha2-nistp521',
	'sk-ssh-ed25519@openssh.com',
	'sk-ecdsa-sha2-nistp256@openssh.com'
];

const TABS = [
	{ id: 'accounts', label: _('Accounts') },
	{ id: 'sessions', label: _('Sessions') },
	{ id: 'ssh', label: _('SSH Access') }
];

const ROLES = [
	{
		id: 'admin',
		label: _('Administrator'),
		icon: 'shield',
		desc: _('Full access to router settings, backups, updates, and accounts.')
	},
	{
		id: 'network_admin',
		label: _('Network Admin'),
		icon: 'network',
		desc: _('Manage networks, Wi-Fi, firewall, and VPN. No system backups, updates, or accounts.')
	},
	{
		id: 'viewer',
		label: _('Viewer'),
		icon: 'eye',
		desc: _('Read-only access to status, clients, and timeline. Can change own password.')
	}
];

const ROLE_RANK = { viewer: 1, network_admin: 2, admin: 3 };

const ERRORS = {
	invalid_password: _('Current password is incorrect.'),
	rate_limited: _('Too many wrong password attempts. Wait 30 seconds and try again.'),
	invalid_username: _('Use 2–32 lowercase letters, digits, hyphens, or underscores, starting with a letter.'),
	reserved_username: _('That username is reserved by the system.'),
	user_exists: _('An account with that username already exists.'),
	password_too_short: _('Password must be at least 8 characters.'),
	password_too_long: _('Password must be 128 characters or fewer.'),
	invalid_role: _('Select a valid role.'),
	root_immutable: _('The root account cannot be deleted, disabled, or demoted.'),
	cannot_delete_self: _('You cannot delete your own account.'),
	cannot_disable_self: _('You cannot disable your own account.'),
	cannot_demote_self: _('You cannot change your own role.'),
	last_admin: _('At least one active Administrator must remain.'),
	forbidden_root_reset: _('Only root can reset the root password.'),
	password_reset_required: _('Reset this account’s password before enabling it.'),
	not_found: _('The account or session was not found.'),
	cannot_revoke_current: _('Use Log out in the user menu to end your current session.'),
	invalid_timeout: _('Enter a timeout between 5 and 1440 minutes.'),
	dropbear_not_installed: _('Dropbear SSH server is not installed on this router.'),
	invalid_ssh_key: _('Enter a valid single-line OpenSSH public key (ed25519, RSA, ECDSA, or security key).'),
	duplicate_key: _('This SSH public key is already authorized.'),
	invalid_fingerprint: _('The SSH key fingerprint is invalid.'),
	ssh_lockout_no_keys: _('Add at least one SSH public key before disabling password authentication.'),
	ssh_lockout_last_key: _('Re-enable password authentication or add another key before removing the last SSH key.'),
	write_failed: _('Could not write authorized keys.'),
	unsafe_authorized_keys: _('The router refused to use /etc/dropbear/authorized_keys. It must be a regular file owned by root that no other user can write to.'),
	lan_interface_missing: _('No LAN network interface was found. Restricting SSH to LAN is not available.'),
	custom_interface_conflict: _('SSH is restricted to a custom interface. Confirm replacing it with LAN only.'),
	reload_failed_restored: _('Dropbear failed to reload. The previous settings were restored and Dropbear reloaded successfully.'),
	reload_failed_not_running: _('Dropbear failed to reload. The previous settings were restored on disk, but Dropbear still did not reload. Check SSH access before closing this session.'),
	reload_failed_rollback_failed: _('Dropbear failed to reload and the previous settings could not be saved back. Check /etc/config/dropbear and restart Dropbear immediately.'),
	commit_failed: _('Could not save configuration.'),
	ssh_busy: _('Another SSH change is still finishing. Wait a moment and try again.'),
	ssh_disabled: _('Enable SSH access before changing password or LAN settings.'),
	unsupported_ssh_key: _('This SSH key type is not supported by the installed Dropbear server.'),
	session_list_failed: _('The change was saved, but the router could not check active sessions. Some sessions may still be signed in.'),
	session_destroy_failed: _('The change was saved, but some sessions could not be signed out and may still be signed in.'),
	request_failed: _('The router did not answer. Try again.'),
	unauthenticated: _('Session expired. Sign in again.'),
	forbidden: _('Administrator access is required.')
};

const SCOPED_CSS = `
.ew-adm { max-width: 960px; margin: 0 auto; padding: 8px 16px 24px; }
.ew-adm-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
.ew-adm-head h1 { margin: 0; color: var(--u-t1); font-size: 20px; font-weight: 600; line-height: 28px; }
.ew-adm-tabs { margin-bottom: 16px; }
.ew-adm .u-sbox { margin-inline: 0; }
.ew-adm .u-stbl td { height: 48px; vertical-align: middle; }
.ew-adm .u-stbl th:last-child, .ew-adm .u-stbl td.ew-adm-act { text-align: right; }
.ew-adm .u-chip { gap: 4px; color: var(--u-t1); }
.ew-adm .u-chip .cx-icon { flex: none; width: 12px; height: 12px; }
.ew-adm .u-slinks .u-link, .ew-adm-dialog .u-slinks .u-link { display: inline-flex; align-items: center; gap: 4px; }
.ew-adm .u-slinks .cx-icon, .ew-adm-dialog .u-slinks .cx-icon { flex: none; width: 14px; height: 14px; }
.ew-adm .u-link.u-bad, .ew-adm-dialog .u-link.u-bad { color: var(--u-t1); }
.ew-adm .u-link.u-bad .cx-icon, .ew-adm-dialog .u-link.u-bad .cx-icon { color: var(--u-red); }
.ew-adm-user { display: inline-flex; align-items: center; gap: 6px; }
.ew-adm-user strong { color: var(--u-t1); font-weight: 500; }
.ew-adm .u-two small { color: var(--u-t2); }
.ew-adm-you { color: var(--u-t2); font-size: 12px; }
.ew-adm-role { display: inline-flex; align-items: center; gap: 6px; color: var(--u-t1); }
.ew-adm-role .cx-icon { flex: none; width: 14px; height: 14px; color: var(--u-t2); }
.ew-adm-num { font-variant-numeric: tabular-nums; }
.ew-adm-act .u-slinks { margin: 0; justify-content: flex-end; gap: 0; }
.ew-adm-act .u-link:disabled { color: var(--u-t4); cursor: not-allowed; }
.ew-adm-timeout { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.ew-adm-timeout input[type="number"] { width: 96px; height: 32px; }
.ew-adm-timeout-unit { color: var(--u-t2); font-size: 13px; }
.ew-adm-timeout-msg { font-size: 12px; color: var(--u-t3); }
.ew-adm-timeout-msg.u-ok { color: var(--u-green); }
.ew-adm-timeout-msg.u-bad { color: var(--u-red); }
.ew-adm-role-desc, .ew-adm-note { margin: 2px 0 0; color: var(--u-t2); font-size: 12px; line-height: 17px; }
.ew-adm-static { color: var(--u-t1); font-size: 13px; font-weight: 500; }
.ew-adm-check { display: inline-flex; align-items: center; gap: 8px; min-height: 28px; color: var(--u-t1); font-size: 13px; cursor: pointer; }
.ew-adm-check.dis { color: var(--u-t3); cursor: default; }
.ew-adm-confirm { margin: 0; color: var(--u-t2); font-size: 13px; line-height: 20px; }
.ew-adm-status { margin-bottom: 12px; font-size: 13px; color: var(--u-red); }
.ew-adm-status:empty { display: none; }
.ew-adm-fp { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; color: var(--u-t2); word-break: break-all; }
.ew-adm-key-input { width: 100%; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; resize: vertical; }
.ew-adm-ssh-form { display: flex; flex-direction: column; gap: 10px; }
.ew-adm-ssh-stepup { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding-top: 8px; border-top: 1px solid var(--u-border, rgba(128,128,128,.2)); }
.ew-adm-ssh-stepup input[type="password"] { min-width: 200px; height: 32px; }
@media (max-width: 768px) {
	.ew-adm { padding-inline: 12px; }
	.ew-adm .u-stbl-wrap { overflow-x: visible; }
	.ew-adm .u-stbl { display: block; min-width: 0; width: 100%; }
	.ew-adm .u-stbl thead { display: none; }
	.ew-adm .u-stbl tbody { display: block; }
	.ew-adm .u-stbl tr { display: flex; flex-wrap: wrap; gap: 4px 12px; padding: 12px 0; border-bottom: 1px solid var(--u-div); }
	.ew-adm .u-stbl tr:last-child { border-bottom: 0; }
	.ew-adm .u-stbl td { display: flex; flex-wrap: wrap; gap: 4px; height: auto; padding: 0; border: 0; white-space: normal; text-align: left; }
	.ew-adm .u-stbl td::before { content: attr(data-label) ':'; color: var(--u-t3); }
	.ew-adm .u-stbl td:first-child, .ew-adm .u-stbl td.ew-adm-act { flex-basis: 100%; }
	.ew-adm .u-stbl td:first-child::before, .ew-adm .u-stbl td.ew-adm-act::before { display: none; }
	.ew-adm-act .u-slinks { display: grid; grid-template-columns: 1fr 1fr; width: 100%; gap: 0 16px; }
	.ew-adm-act .u-slinks > * { margin: 0; justify-content: flex-start; }
	.ew-adm-act .u-link { min-height: 44px; }
	.ew-adm-check { min-height: 44px; }
	.ew-adm-ssh-stepup input[type="password"] { min-height: 44px; }
	.ew-adm-dialog input:not([type="checkbox"]):not([type="radio"]),
	.ew-adm-dialog select,
	.ew-adm-dialog textarea,
	.ew-adm-dialog button,
	.ew-adm-dialog .btn { min-height: 44px; }
}
`;

function injectStyles() {
	if (typeof document == 'undefined' || !document.head || document.getElementById('ew-admins-css'))
		return;
	const el = document.createElement('style');
	el.id = 'ew-admins-css';
	el.textContent = SCOPED_CSS;
	document.head.appendChild(el);
}

function roleInfo(role) {
	return ROLES.find((r) => r.id == role) || { id: role, label: role || '-', desc: '' };
}

function roleBadge(role, fallbackLabel) {
	const info = roleInfo(role);
	return E('span', { 'class': 'ew-adm-role' }, [
		info.icon ? data.icon(info.icon) : '', info.label || fallbackLabel || role
	]);
}

function errorText(res, fallback) {
	if (res && typeof res.error == 'string' && ERRORS[res.error])
		return ERRORS[res.error];
	return fallback || _('The request could not be completed.');
}

function fmtRemaining(sec) {
	const n = Number(sec);
	if (!Number.isFinite(n) || n <= 0)
		return _('Expired');
	const total = Math.floor(n);
	if (total < 60)
		return _('%ds').format(total);
	if (total < 3600) {
		const m = Math.floor(total / 60);
		const s = total % 60;
		return s ? _('%dm %ds').format(m, s) : _('%dm').format(m);
	}
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	return _('%dh %02dm').format(h, m);
}

function sshPasswordLoginAvailable(s) {
	const sections = Array.isArray(s?.sections) ? s.sections : [];
	if (!sections.length)
		return !!(s?.enable && s?.password_auth && s?.root_password_auth && s?.root_login !== false);
	return sections.some((sec) => sec.enable && sec.password_auth && sec.root_password_auth && sec.root_login !== false);
}

function sshRootLoginAvailable(s) {
	const sections = Array.isArray(s?.sections) ? s.sections : [];
	if (!sections.length)
		return !!(s?.enable && s?.root_login !== false);
	return sections.some((sec) => sec.enable && sec.root_login !== false);
}

function sshLoginSummary(s, keys, typesKnown) {
	if (!s || typeof s != 'object')
		return '';
	if (!sshRootLoginAvailable(s))
		return _('Nobody can log in over SSH.');
	const password = sshPasswordLoginAvailable(s);
	const keyUnknown = typesKnown === false && keys.length > 0;
	const key = keys.some((k) => k && k.usable !== false);
	if (!password && keyUnknown)
		return '';
	if (password && key)
		return _('Root can log in over SSH with a password or an SSH key.');
	if (password)
		return _('Root can log in over SSH with a password.');
	if (key)
		return _('Root can log in over SSH with an SSH key.');
	return _('Nobody can log in over SSH.');
}

function sshKeyUsable(k) {
	return k?.usable !== false && !k?.restricted;
}

// The backend refuses to delete the last key that can still open a root login.
function sshDeleteLocked(keys, key, s, typesKnown) {
	if (!s?.enable || s.root_login === false || sshPasswordLoginAvailable(s))
		return false;
	const isLast = (list) => list.length > 0 && list.every((k) => k.fingerprint == key.fingerprint);
	return isLast(keys.filter(sshKeyUsable)) || isLast(keys.filter((k) => typesKnown === false || k.usable !== false));
}

function activeAdminCount(accounts) {
	return (accounts || []).filter((a) => a.role == 'admin' && !a.disabled).length;
}

function readErrorText(res, fallback) {
	if (res && (res.error == 'session_list_failed' || res.error == 'session_destroy_failed'))
		return fallback;
	return errorText(res, fallback);
}

function isPartialSessionError(res) {
	return !!(res && (res.error == 'session_list_failed' || res.error == 'session_destroy_failed'));
}

function stepUpErrorText(res, fallback, isRoot) {
	let text = errorText(res, fallback);
	if (isRoot && res?.error == 'invalid_password')
		text += ' ' + _('If root has no password yet, set one first under System.');
	return text;
}

function clearPasswordFields(scope, currentOnly) {
	if (!scope || typeof scope.querySelectorAll != 'function')
		return;
	const selector = currentOnly ? 'input[name="current_password"]' : 'input[type="password"]';
	scope.querySelectorAll(selector).forEach((el) => { el.value = ''; });
}

function applyStepUpError(setErr, res, fallback, isRoot, form) {
	if (res?.error == 'invalid_password')
		clearPasswordFields(form, true);
	setErr(stepUpErrorText(res, fallback, isRoot));
}

function sessionErrorText(res, signOut) {
	if (signOut) {
		if (res?.error == 'session_destroy_failed')
			return _('Some sessions could not be signed out.');
		return _('The router could not check active sessions, so some sessions may not have been signed out.');
	}
	if (res?.saved === true)
		return errorText(res);
	return _('The router could not check active sessions. Nothing was changed.');
}

function readTabHash() {
	const raw = (typeof window != 'undefined' && window.location?.hash || '').replace(/^#/, '');
	return TABS.some((t) => t.id == raw) ? raw : TABS[0].id;
}

function encodeURIComponentBytes(s) {
	return encodeURIComponent(s).replace(/%[0-9A-F]{2}|./g, 'x').length;
}

function passwordBytes(s) {
	return typeof TextEncoder == 'function'
		? new TextEncoder().encode(s).length
		: encodeURIComponentBytes(s);
}

function readFailure() {
	return { ok: false, error: 'request_failed' };
}

function loadErrorBox(message, onRetry) {
	return E('div', { 'class': 'u-sinfo warn', 'role': 'alert' }, [
		E('span', {}, [ message ]),
		E('button', { 'type': 'button', 'class': 'u-link', 'data-action': 'retry', 'click': onRetry }, [ _('Retry') ])
	]);
}

let fieldSeq = 0;
function fieldId(prefix) {
	return `ew-adm-${prefix}-${++fieldSeq}`;
}

let dialogSeq = 0;
let activeModalCleanup = null;
function showOwnedModal(title, content, opts = {}) {
	const seq = ++dialogSeq;
	const opener = typeof document != 'undefined' ? document.activeElement : null;
	if (activeModalCleanup) {
		activeModalCleanup();
		activeModalCleanup = null;
	}
	const nodes = Array.isArray(content) ? content : [ content ];
	const form = nodes.find((n) => n && n.tagName == 'FORM') || nodes[0] || null;
	ui.showModal(title, content);
	const modal = document.querySelector('#modal_overlay .modal') || document.querySelector('.modal');
	modal?.classList.add('ew-adm-dialog');
	const current = () => seq === dialogSeq && !!form && form.isConnected === true;
	const restoreFocus = () => {
		let target = opener && opener.isConnected ? opener : null;
		if (!target || target === document.body) {
			target = document.querySelector('.ew-adm-head h1') || document.querySelector('#maincontent h2') || document.querySelector('h2');
			if (target && !target.hasAttribute('tabindex'))
				target.setAttribute('tabindex', '-1');
		}
		if (target && target.isConnected)
			target.focus?.();
	};
	const dlg = {
		current: current,
		close: () => {
			if (!current())
				return;
			dialogSeq++;
			if (activeModalCleanup) {
				activeModalCleanup();
				activeModalCleanup = null;
			}
			clearPasswordFields(form);
			ui.hideModal?.();
			restoreFocus();
		}
	};
	if (modal && typeof set.modalKeys == 'function')
		activeModalCleanup = set.modalKeys(modal, { isBusy: opts.isBusy, onClose: () => dlg.close() });
	const focusTarget = opts.focus || (form && form.querySelector && form.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])'));
	focusTarget?.focus?.();
	return dlg;
}

return view.extend({
	load() {
		const list = Promise.resolve().then(() => callList()).catch(() => readFailure());
		const sessions = Promise.resolve().then(() => callSessions()).catch(() => readFailure());
		const ssh = Promise.resolve().then(() => callSshGet()).catch(() => readFailure());
		const writable = typeof set.canWrite == 'function'
			? Promise.resolve().then(() => set.canWrite([ 'admin', 'admins' ])).then((v) => v === true).catch(() => false)
			: Promise.resolve(false);
		return Promise.all([ set.useStyles(), list, sessions, ssh, writable ]);
	},

	applyReads(listRes, sessionsRes) {
		if (listRes?.ok === true) {
			this.accounts = Array.isArray(listRes.accounts) ? listRes.accounts : [];
			this.accountsError = null;
			this.currentUser = typeof listRes.current_user == 'string' ? listRes.current_user : '';
			this.passwordMissing = listRes.can_confirm === false;
			if (Number(listRes.session_timeout))
				this.sessionTimeout = Number(listRes.session_timeout);
		} else {
			this.accounts = null;
			this.accountsError = readErrorText(listRes, _('Could not load administrator accounts.'));
		}
		if (sessionsRes?.ok === true) {
			this.sessions = Array.isArray(sessionsRes.sessions) ? sessionsRes.sessions : [];
			this.sessionsError = null;
			if (Number(sessionsRes.session_timeout))
				this.sessionTimeout = Number(sessionsRes.session_timeout);
		} else {
			this.sessions = null;
			this.sessionsError = readErrorText(sessionsRes, _('Could not load active sessions.'));
		}
	},

	applySshState(sshRes) {
		if (sshRes && sshRes.ok) {
			this.sshInstalled = sshRes.installed !== false && sshRes.available !== false;
			this.sshKeys = Array.isArray(sshRes.keys) ? sshRes.keys : [];
			this.sshKeyTypesKnown = sshRes.key_types_known;
			this.sshSettings = sshRes.settings && typeof sshRes.settings == 'object' ? sshRes.settings : null;
			this.sshError = null;
		} else {
			this.sshInstalled = false;
			this.sshKeys = [];
			this.sshSettings = null;
			this.sshError = readErrorText(sshRes, _('Could not load SSH settings.'));
		}
	},

	render([ , listRes, sessionsRes, sshRes, writable ]) {
		injectStyles();
		this.writable = writable === true;
		this.tab = readTabHash();
		this.sessionTimeout = 3600;
		this.refreshSeq = 0;
		this.applyReads(listRes, sessionsRes);
		this.applySshState(sshRes);

		this.root = E('div', { 'class': 'u-set ew-adm' });
		this.headAction = E('div', {});
		this.tabBar = E('div', { 'class': 'u-cap u-stabs ew-adm-tabs', 'role': 'tablist', 'aria-label': _('Admin sections') });
		this.banner = E('div', { 'class': 'ew-adm-status', 'role': 'alert' });
		this.passwordNote = E('div', {});
		this.panel = E('div', {});

		this.root.appendChild(E('div', { 'class': 'ew-adm-head' }, [
			E('h1', {}, [ _('Admins') ]),
			this.headAction
		]));

		if (!this.writable && typeof set.readOnlyNote == 'function')
			this.root.appendChild(set.readOnlyNote());

		this.pageStatus = E('span', { 'class': 'ew-adm-timeout-msg', 'role': 'status', 'data-page-status': '1' });
		this.root.appendChild(this.tabBar);
		this.root.appendChild(this.passwordNote);
		this.root.appendChild(this.banner);
		this.root.appendChild(this.pageStatus);
		this.root.appendChild(this.panel);

		this.draw();
		return this.root;
	},

	setTab(id) {
		if (!TABS.some((t) => t.id == id) || this.tab == id)
			return;
		this.tab = id;
		dom.content(this.banner, '');
		try {
			if (typeof window != 'undefined' && window.history?.replaceState)
				window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${id}`);
		} catch (e) {}
		this.draw();
		const selected = this.tabBar.querySelector(`[data-tab="${id}"]`);
		if (selected && typeof selected.focus == 'function')
			selected.focus();
	},

	async refresh() {
		const seq = this.refreshSeq = (this.refreshSeq || 0) + 1;
		if (this.pageStatus) this.pageStatus.textContent = _('Loading…');
		const [ listRes, sessionsRes, sshRes ] = await Promise.all([
			Promise.resolve().then(() => callList()).catch(() => readFailure()),
			Promise.resolve().then(() => callSessions()).catch(() => readFailure()),
			Promise.resolve().then(() => callSshGet()).catch(() => readFailure())
		]);
		if (seq !== this.refreshSeq)
			return;
		if (this.pageStatus) this.pageStatus.textContent = '';
		this.applyReads(listRes, sessionsRes);
		this.applySshState(sshRes);
		this.draw();
	},

	draw() {
		dom.content(this.tabBar, TABS.map((t) => E('button', {
			'type': 'button',
			'role': 'tab',
			'class': this.tab == t.id ? 'active' : null,
			'aria-selected': String(this.tab == t.id),
			'data-tab': t.id,
			'click': () => this.setTab(t.id)
		}, [ t.label ])));

		this.drawPasswordNote();
		this.drawHeadAction();
		dom.content(this.panel, this.renderTab(this.tab));
	},

	// Every change here asks for the current password, and a blank one is never accepted.
	drawPasswordNote() {
		dom.content(this.passwordNote, this.writable && this.passwordMissing
			? E('p', { 'class': 'alert-message warning', 'data-password-missing': '1' }, [
				_('This account has no password. Set one before changing accounts, keys or SSH settings.'), ' ',
				E('a', { 'href': `${L.url('admin/settings/management')}#password` }, [ _('Set a password') ])
			])
			: '');
	},

	drawHeadAction() {
		if (!this.writable) {
			dom.content(this.headAction, '');
			return;
		}
		if (this.tab == 'accounts') {
			if (this.accountsError) {
				dom.content(this.headAction, '');
				return;
			}
			dom.content(this.headAction, E('button', {
				'type': 'button',
				'class': 'btn cbi-button-positive important',
				'data-action': 'add-admin',
				'click': () => this.openCreateModal()
			}, [ _('Add administrator') ]));
			return;
		}
		if (this.tab == 'sessions') {
			if (this.sessionsError) {
				dom.content(this.headAction, '');
				return;
			}
			const otherCount = (this.sessions || []).filter((s) => !s.is_current).length;
			const btn = E('button', {
				'type': 'button',
				'class': 'btn',
				'data-action': 'revoke-others',
				'disabled': otherCount == 0 ? '' : null,
				'click': () => this.revokeOtherSessions(btn)
			}, [ _('Sign out other sessions') ]);
			dom.content(this.headAction, btn);
			return;
		}
		if (this.tab == 'ssh') {
			if (!this.sshInstalled) {
				dom.content(this.headAction, '');
				return;
			}
			dom.content(this.headAction, E('button', {
				'type': 'button',
				'class': 'btn cbi-button-positive important',
				'data-action': 'add-ssh-key',
				'click': () => this.openAddSshKeyModal()
			}, [ _('Add SSH key') ]));
			return;
		}
		dom.content(this.headAction, '');
	},

	renderTab(tabId) {
		if (tabId == 'sessions')
			return this.renderSessionsTab();
		if (tabId == 'ssh')
			return this.renderSshTab();
		return this.renderAccountsTab();
	},

	guardReasons(acc) {
		const isLastActiveAdmin = acc.last_admin === true;

		const roleLock = acc.is_root
			? _('The root account always has the Administrator role.')
			: acc.is_current
				? _('You cannot change your own role.')
				: isLastActiveAdmin
					? _('At least one active Administrator is required.')
					: null;

		const disableLock = acc.is_root
			? _('The root account cannot be disabled.')
			: acc.is_current
				? _('You cannot disable your own account.')
				: (!acc.disabled && isLastActiveAdmin)
					? _('At least one active Administrator is required.')
					: null;

		const deleteLock = acc.is_root
			? _('The root account cannot be deleted.')
			: acc.is_current
				? _('You cannot delete your own account.')
				: isLastActiveAdmin
					? _('Cannot delete the last active Administrator.')
					: null;

		const resetLock = (acc.is_root && this.currentUser != 'root')
			? _('Only root can reset the root password.')
			: null;

		return { isLastActiveAdmin, roleLock, disableLock, deleteLock, resetLock };
	},

	renderAccountsTab() {
		if (this.accountsError)
			return set.box(null, null, [ loadErrorBox(this.accountsError, () => this.refresh()) ]);
		const cols = [
			[ _('Account'), (a) => E('div', { 'class': 'u-two' }, [
				E('span', { 'class': 'ew-adm-user' }, [
					E('strong', {}, [ a.username ]),
					a.is_current ? E('span', { 'class': 'ew-adm-you' }, [ _('You') ]) : ''
				]),
				a.display_name ? E('small', {}, [ a.display_name ]) : ''
			]) ],
			[ _('Role'), (a) => roleBadge(a.role, a.role_label) ],
			[ _('Status'), (a) => set.status(!a.disabled, a.disabled ? _('Disabled') : _('Active')) ],
			[ _('Sessions'), (a) => E('span', { 'class': 'ew-adm-num' }, [ String(a.active_sessions || 0) ]) ]
		];

		if (this.writable) {
			cols.push([ _('Actions'), (a) => {
				const g = this.guardReasons(a);
				const editBtn = E('button', {
					'type': 'button', 'class': 'u-link', 'data-action': 'edit', 'data-user': a.username,
					'click': () => this.openEditModal(a)
				}, [ data.icon('pencil'), _('Edit') ]);
				const resetBtn = E('button', {
					'type': 'button', 'class': 'u-link', 'data-action': 'reset-password', 'data-user': a.username,
					'disabled': g.resetLock ? '' : null, 'title': g.resetLock || null,
					'click': () => this.openResetPasswordModal(a)
				}, [ data.icon('key-round'), _('Reset password') ]);
				const toggleBtn = E('button', {
					'type': 'button', 'class': 'u-link', 'data-action': 'toggle-status', 'data-user': a.username,
					'disabled': (!a.disabled && g.disableLock) ? '' : null,
					'title': (!a.disabled && g.disableLock) ? g.disableLock : null,
					'click': () => this.openToggleStatusModal(a)
				}, [ data.icon(a.disabled ? 'circle-check' : 'ban'), a.disabled ? _('Enable') : _('Disable') ]);
				const delBtn = E('button', {
					'type': 'button', 'class': 'u-link u-bad', 'data-action': 'delete', 'data-user': a.username,
					'disabled': g.deleteLock ? '' : null, 'title': g.deleteLock || null,
					'click': () => this.openDeleteModal(a)
				}, [ data.icon('trash-2'), _('Delete') ]);

				return E('div', { 'class': 'u-slinks' }, [ editBtn, resetBtn, toggleBtn, delBtn ]);
			}, 'ew-adm-act' ]);
		}

		return set.box(null, null, [
			set.table(cols, this.accounts, null, _('No administrator accounts found.'))
		]);
	},

	renderSessionsTab() {
		if (this.sessionsError)
			return set.box(null, null, [ loadErrorBox(this.sessionsError, () => this.refresh()) ]);
		const cols = [
			[ _('Account'), (s) => E('span', { 'class': 'ew-adm-user' }, [
				E('strong', {}, [ s.username ]),
				s.is_current ? E('span', { 'class': 'u-chip info' }, [ data.icon('clock'), _('Current session') ]) : ''
			]) ],
			[ _('Role'), (s) => roleBadge(s.role, s.role_label) ],
			[ _('Remaining'), (s) => E('span', { 'class': 'ew-adm-num' }, [ fmtRemaining(s.expires) ]) ]
		];

		if (this.writable) {
			cols.push([ _('Actions'), (s) => {
				const btn = E('button', {
					'type': 'button',
					'class': 'u-link u-bad',
					'data-action': 'revoke-session',
					'data-user': s.username,
					'disabled': s.is_current ? '' : null,
					'title': s.is_current ? _('Current session') : null,
					'click': () => this.revokeSingleSession(s, btn)
				}, [ data.icon('log-out'), _('Sign out') ]);
				return E('div', { 'class': 'u-slinks' }, [ btn ]);
			}, 'ew-adm-act' ]);
		}

		const sessionsBox = set.box(null, null, [
			set.table(cols, this.sessions || [], null, _('No active sessions.'))
		]);

		const mins = Math.max(MIN_TIMEOUT_MIN, Math.min(MAX_TIMEOUT_MIN, Math.round(this.sessionTimeout / 60)));
		const timeoutInput = E('input', {
			'type': 'number',
			'name': 'timeout_minutes',
			'aria-label': _('Session timeout in minutes'),
			'min': String(MIN_TIMEOUT_MIN),
			'max': String(MAX_TIMEOUT_MIN),
			'step': '1',
			'value': String(mins),
			'disabled': this.writable ? null : ''
		});
		const timeoutMsg = E('span', { 'class': 'ew-adm-timeout-msg', 'role': 'status' });
		const saveBtn = E('button', {
			'type': 'submit',
			'class': 'btn cbi-button-action',
			'data-action': 'save-timeout'
		}, [ _('Save') ]);

		const timeoutForm = E('form', {
			'class': 'ew-adm-timeout',
			'submit': (ev) => {
				ev.preventDefault();
				if (!this.writable || saveBtn.disabled) return;
				const raw = String(timeoutInput.value || '').trim();
				if (!/^\d+$/.test(raw)) {
					timeoutMsg.className = 'ew-adm-timeout-msg u-bad';
					timeoutMsg.textContent = ERRORS.invalid_timeout;
					return;
				}
				const m = Number(raw);
				if (m < MIN_TIMEOUT_MIN || m > MAX_TIMEOUT_MIN) {
					timeoutMsg.className = 'ew-adm-timeout-msg u-bad';
					timeoutMsg.textContent = ERRORS.invalid_timeout;
					return;
				}
				timeoutMsg.className = 'ew-adm-timeout-msg';
				timeoutMsg.textContent = _('Saving…');
				saveBtn.disabled = true;
				Promise.resolve().then(() => callSetTimeout(m * 60)).then((res) => {
					saveBtn.disabled = false;
					if (res?.ok) {
						this.sessionTimeout = Number(res.timeout) || (m * 60);
						timeoutMsg.className = 'ew-adm-timeout-msg u-ok';
						timeoutMsg.textContent = _('Saved.');
						return;
					}
					timeoutMsg.className = 'ew-adm-timeout-msg u-bad';
					timeoutMsg.textContent = errorText(res);
				}).catch(() => {
					saveBtn.disabled = false;
					timeoutMsg.className = 'ew-adm-timeout-msg u-bad';
					timeoutMsg.textContent = _('Could not update session timeout.');
				});
			}
		}, [
			timeoutInput,
			E('span', { 'class': 'ew-adm-timeout-unit' }, [ _('minutes (5–1440)') ]),
			this.writable ? saveBtn : '',
			timeoutMsg
		]);

		const timeoutBox = set.box(_('Session timeout'), 'clock', [ timeoutForm ]);

		return E('div', {}, [ sessionsBox, timeoutBox ]);
	},

	renderSshTab() {
		if (this.sshError)
			return set.box(_('SSH Access'), null, [ loadErrorBox(this.sshError, () => this.refresh()) ]);
		if (!this.sshInstalled) {
			return set.box(_('SSH Access'), null, [
				E('p', { 'class': 'ew-adm-confirm', 'data-ssh-unavailable': '1', 'role': 'alert' }, [
					_('Dropbear SSH server is not installed on this router.')
				])
			]);
		}

		const s = this.sshSettings || {
			enable: true,
			password_auth: true,
			root_password_auth: true,
			lan_only: false,
			interface: '',
			port: 22
		};
		const keys = this.sshKeys || [];
		const usableCount = keys.filter(sshKeyUsable).length;
		const noKeys = usableCount === 0;
		const sshOff = !s.enable;
		const rootKeyLogin = s.root_login !== false;
		const deleteLocked = (k) => sshDeleteLocked(keys, k, s, this.sshKeyTypesKnown);
		const anyDeleteLocked = keys.some(deleteLocked);
		const sections = Array.isArray(s.sections) ? s.sections : [];
		const loaded = {
			enable: !!s.enable,
			password_auth: !!s.password_auth,
			root_password_auth: !!s.root_password_auth,
			lan_only: !!s.lan_only
		};
		const sectionsDiffer = sections.length > 1 && sections.some((sec) =>
			!!sec.enable !== !!sections[0].enable ||
			!!sec.password_auth !== !!sections[0].password_auth ||
			!!sec.root_password_auth !== !!sections[0].root_password_auth ||
			!!sec.lan_only !== !!sections[0].lan_only ||
			(sec.interface || '') !== (sections[0].interface || ''));

		const cols = [
			[ _('Key Type'), (k) => E('span', { 'class': 'ew-adm-static' }, [ k.type ]) ],
			[ _('Comment'), (k) => k.restricted
				? E('span', { 'class': 'ew-adm-static', 'data-ssh-key-restricted': '1' }, [
					(k.comment ? k.comment + ' ' : '') + _('(restricted)')
				])
				: (k.comment || '—') ],
			[ _('Fingerprint'), (k) => E('code', { 'class': 'ew-adm-fp' }, [ k.fingerprint ]) ]
		];

		if (this.writable) {
			cols.push([ _('Actions'), (k) => {
				const locked = deleteLocked(k);
				return E('div', { 'class': 'u-slinks' }, [
					E('button', {
						'type': 'button',
						'class': 'u-link u-bad',
						'data-action': 'delete-ssh-key',
						'data-fp': k.fingerprint,
						'disabled': locked ? '' : null,
						'title': locked ? ERRORS.ssh_lockout_last_key : null,
						'click': () => this.openDeleteSshKeyModal(k)
					}, [ data.icon('trash-2'), _('Remove') ])
				]);
			}, 'ew-adm-act' ]);
		}

		const summary = sshLoginSummary(this.sshSettings, keys, this.sshKeyTypesKnown);
		const keysBox = set.box(_('Authorized SSH Keys'), 'key-round', [
			set.table(cols, keys, null, _('No authorized SSH keys.')),
			(this.writable && anyDeleteLocked) ? E('p', { 'class': 'ew-adm-note', 'data-lockout-note': 'last-key' }, [
				ERRORS.ssh_lockout_last_key
			]) : ''
		]);

		const enableCb = E('input', {
			'type': 'checkbox',
			'name': 'enable',
			'checked': s.enable ? '' : null,
			'disabled': this.writable ? null : ''
		});
		const pwDisabled = !this.writable || sshOff || (noKeys && !!s.password_auth);
		const pwCb = E('input', {
			'type': 'checkbox',
			'name': 'password_auth',
			'checked': s.password_auth ? '' : null,
			'disabled': pwDisabled ? '' : null
		});
		const rootPwDisabled = !this.writable || sshOff || (noKeys && !!s.root_password_auth);
		const rootPwCb = E('input', {
			'type': 'checkbox',
			'name': 'root_password_auth',
			'checked': s.root_password_auth ? '' : null,
			'disabled': rootPwDisabled ? '' : null
		});
		const customSection = sections.find((sec) => sec.interface && !sec.lan_only);
		const customRestriction = !!customSection || !!(s.interface && !s.lan_only);
		const customInterface = customSection ? customSection.interface : s.interface;
		const lanOnlyCb = E('input', {
			'type': 'checkbox',
			'name': 'lan_only',
			'checked': s.lan_only ? '' : null,
			'disabled': (this.writable && !sshOff) ? null : ''
		});
		const replaceCb = E('input', {
			'type': 'checkbox',
			'name': 'replace_interface',
			'checked': null,
			'disabled': (this.writable && !sshOff) ? null : ''
		});
		const replaceWrap = E('label', {
			'class': `ew-adm-check${!this.writable ? ' dis' : ''}`,
			'data-replace-interface': '1',
			'hidden': ''
		}, [ replaceCb, E('span', {}, [ _('Replace custom restriction with LAN only') ]) ]);
		lanOnlyCb.addEventListener('change', () => {
			const show = customRestriction && !!lanOnlyCb.checked;
			replaceWrap.hidden = !show;
			if (!show)
				replaceCb.checked = false;
		});

		const curPwIn = E('input', {
			'type': 'password',
			'name': 'current_password',
			'autocomplete': 'current-password',
			'placeholder': _('Your current password'),
			'aria-label': _('Your current password')
		});
		const saveBtn = E('button', {
			'type': 'submit',
			'class': 'btn cbi-button-action',
			'data-action': 'save-ssh-settings'
		}, [ _('Save SSH settings') ]);
		const msgEl = E('span', { 'class': 'ew-adm-timeout-msg', 'role': 'status' });

		const hardeningForm = E('form', {
			'class': 'ew-adm-ssh-form',
			'data-form': 'ssh-settings',
			'submit': (ev) => {
				ev.preventDefault();
				if (!this.writable)
					return;
				const nextEnable = !!enableCb.checked;
				const nextPw = !!pwCb.checked;
				const nextRootPw = !!rootPwCb.checked;
				const nextLanOnly = !!lanOnlyCb.checked;
				const enableChanged = nextEnable !== loaded.enable;
				const pwChanged = nextPw !== loaded.password_auth;
				const rootPwChanged = nextRootPw !== loaded.root_password_auth;
				const lanChanged = nextLanOnly !== loaded.lan_only;
				if (!enableChanged && !pwChanged && !rootPwChanged && !lanChanged) {
					msgEl.className = 'ew-adm-timeout-msg';
					msgEl.textContent = _('Nothing to save.');
					return;
				}
				const replaceInterface = customRestriction && lanChanged && nextLanOnly && !!replaceCb.checked;
				if (customRestriction && lanChanged && nextLanOnly && !replaceInterface) {
					msgEl.className = 'ew-adm-timeout-msg u-bad';
					msgEl.textContent = ERRORS.custom_interface_conflict;
					return;
				}
				const leavesEnabled = enableChanged ? nextEnable : loaded.enable;
				const turnsPwOff = (pwChanged && !nextPw) || (rootPwChanged && !nextRootPw);
				const turnsSshOn = enableChanged && nextEnable;
				const enableWithoutLogin = turnsSshOn && (!nextPw || !nextRootPw);
				if (leavesEnabled && rootKeyLogin && noKeys && (turnsPwOff || enableWithoutLogin)) {
					msgEl.className = 'ew-adm-timeout-msg u-bad';
					msgEl.textContent = ERRORS.ssh_lockout_no_keys;
					return;
				}
				const currentPw = curPwIn.value;
				if (!currentPw) {
					msgEl.className = 'ew-adm-timeout-msg u-bad';
					msgEl.textContent = _('Enter your current password to confirm.');
					return;
				}

				const sendEnable = enableChanged ? nextEnable : undefined;
				const sendPw = pwChanged ? nextPw : undefined;
				const sendRootPw = rootPwChanged ? nextRootPw : undefined;
				const sendLanOnly = lanChanged ? nextLanOnly : undefined;
				const sendReplace = (lanChanged && nextLanOnly) ? replaceInterface : undefined;
				const proceed = () => {
					msgEl.className = 'ew-adm-timeout-msg';
					msgEl.textContent = _('Saving…');
					saveBtn.disabled = true;
					Promise.resolve().then(() => callSshSettingsSet(sendEnable, sendPw, sendRootPw, sendLanOnly, currentPw, sendReplace)).then((res) => {
						saveBtn.disabled = false;
						if (res?.ok) {
							curPwIn.value = '';
							this.notify(_('SSH settings updated.'));
							return this.refresh();
						}
						msgEl.className = 'ew-adm-timeout-msg u-bad';
						if (res?.error == 'invalid_password')
							curPwIn.value = '';
						msgEl.textContent = stepUpErrorText(res, _('Could not update SSH settings.'), this.currentUser == 'root');
					}).catch(() => {
						saveBtn.disabled = false;
						msgEl.className = 'ew-adm-timeout-msg u-bad';
						msgEl.textContent = _('Could not update SSH settings.');
					});
				};
				const turningOffSsh = enableChanged && !nextEnable;
				const turningOffPw = (pwChanged && !nextPw) || (rootPwChanged && !nextRootPw);
				const restrictingLan = lanChanged && nextLanOnly;
				if ((turningOffSsh || turningOffPw || restrictingLan) && typeof ui.showModal == 'function') {
					let dlg = null;
					const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': () => dlg?.close() }, [ _('Cancel') ]);
					const ok = E('button', { 'type': 'button', 'class': 'btn cbi-button-action important', 'click': () => {
						if (dlg?.current())
							dlg.close();
						proceed();
					} }, [ _('Continue') ]);
					const parts = [];
					if (turningOffSsh)
						parts.push(_('This turns SSH access off.'));
					if (turningOffPw)
						parts.push(_('This turns password login off.'));
					if (restrictingLan)
						parts.push(_('This restricts SSH to the LAN.'));
					dlg = showOwnedModal(_('Confirm SSH change'), [
						E('p', { 'class': 'ew-adm-confirm' }, [ parts.join(' ') ]),
						E('div', { 'class': 'right' }, [ cancel, ' ', ok ])
					], { focus: cancel });
					return;
				}
				proceed();
			}
		}, [
			E('label', { 'class': `ew-adm-check${!this.writable ? ' dis' : ''}` }, [
				enableCb, E('span', {}, [ _('Enable SSH access') ])
			]),
			E('label', { 'class': `ew-adm-check${pwDisabled ? ' dis' : ''}` }, [
				pwCb, E('span', {}, [ _('Allow password authentication') ])
			]),
			E('label', { 'class': `ew-adm-check${rootPwDisabled ? ' dis' : ''}` }, [
				rootPwCb, E('span', {}, [ _('Allow root password authentication') ])
			]),
			sshOff ? E('p', { 'class': 'ew-adm-note', 'data-ssh-disabled-controls': '1' }, [
				_('Enable SSH access before changing password or LAN settings.')
			]) : '',
			noKeys ? E('p', { 'class': 'ew-adm-note', 'data-lockout-note': 'no-keys' }, [
				ERRORS.ssh_lockout_no_keys
			]) : '',
			E('label', { 'class': `ew-adm-check${!this.writable ? ' dis' : ''}` }, [
				lanOnlyCb, E('span', {}, [ _('Restrict SSH to LAN only') ])
			]),
			replaceWrap,
			customRestriction ? E('p', { 'class': 'ew-adm-note', 'data-custom-restriction': '1' }, [
				_('Custom restriction: SSH is bound to interface “%s”. Saving other settings keeps it.').format(customInterface)
			]) : (s.lan_only && s.interface && s.interface != 'lan') ? E('p', { 'class': 'ew-adm-note' }, [
				_('Restricted to LAN interface “%s”.').format(s.interface)
			]) : '',
			sections.length > 1 ? E('div', { 'class': 'ew-adm-note', 'data-ssh-sections': '1' }, [
				sectionsDiffer ? E('p', { 'data-ssh-sections-combined': '1' }, [
					_('The switches show the combined state; each section has its own state below.')
				]) : '',
				...sections.map((sec) => E('p', {}, [
					_('Section %s: %s, %s, %s.').format(
						sec.name || '?',
						sec.enable ? _('enabled') : _('disabled'),
						sec.interface ? _('interface %s').format(sec.interface) : _('all interfaces'),
						(sec.password_auth && sec.root_password_auth && sec.root_login !== false) ? _('password login on') : _('password login off')
					)
				]))
			]) : '',
			E('p', { 'class': 'ew-adm-note' }, [
				_('Listening on port %d.').format(Number(s.port) || 22)
			]),
			this.writable ? E('div', { 'class': 'ew-adm-ssh-stepup' }, [ curPwIn, saveBtn, msgEl ]) : ''
		]);

		const hardeningBox = set.box(_('SSH Hardening'), 'lock', [ hardeningForm ]);

		return E('div', {}, [
			summary ? E('p', { 'class': 'ew-adm-note', 'data-ssh-summary': '1' }, [ summary ]) : '',
			keysBox, hardeningBox
		]);
	},

	openAddSshKeyModal() {
		if (!this.writable || !this.sshInstalled || typeof ui.showModal != 'function')
			return;

		const ids = {
			key: fieldId('ssh-key'),
			comment: fieldId('ssh-key-comment'),
			current: fieldId('ssh-key-pw')
		};
		const keyIn = E('textarea', {
			'id': ids.key,
			'name': 'key',
			'rows': '4',
			'class': 'ew-adm-key-input',
			'placeholder': 'ssh-ed25519 AAAA... user@host',
			'required': ''
		});
		const commentIn = E('input', {
			'id': ids.comment,
			'type': 'text',
			'name': 'comment',
			'maxlength': '128',
			'autocomplete': 'off',
			'placeholder': _('Optional comment')
		});
		const previewEl = E('p', { 'class': 'ew-adm-note', 'hidden': '' });
		const curIn = E('input', { 'id': ids.current, 'type': 'password', 'name': 'current_password', 'autocomplete': 'current-password', 'required': '' });
		const errEl = E('p', { 'class': 'u-pw-err', 'role': 'alert', 'hidden': '' });
		const saveBtn = E('button', { 'type': 'submit', 'class': 'btn cbi-button-positive important' }, [ _('Add SSH key') ]);
		let dlg = null;
		const cancelBtn = E('button', { 'type': 'button', 'class': 'btn', 'click': () => dlg?.close() }, [ _('Cancel') ]);
		const setErr = (msg) => { errEl.textContent = msg || ''; errEl.hidden = !msg; };

		keyIn.addEventListener('input', () => {
			const cleaned = String(keyIn.value || '').replace(/[\r\n]+$/, '').trim();
			const first = cleaned.split(/ +/)[0];
			if (cleaned && !/[\r\n]/.test(cleaned) && SSH_KEY_TYPES.includes(first)) {
				previewEl.textContent = _('Detected key type: %s').format(first);
				previewEl.hidden = false;
			} else {
				previewEl.textContent = '';
				previewEl.hidden = true;
			}
		});

		const form = E('form', {
			'class': 'u-pw-form',
			'submit': (ev) => {
				ev.preventDefault();
				if (saveBtn.disabled) return;
				const rawKey = String(keyIn.value || '').replace(/[\r\n]+$/, '').trim();
				const comment = String(commentIn.value || '').trim();
				const currentPw = curIn.value;

				if (!rawKey || /[\r\n\x00-\x1f\x7f]/.test(rawKey))
					return setErr(ERRORS.invalid_ssh_key);
				const firstToken = rawKey.split(/ +/)[0];
				if (!SSH_KEY_TYPES.includes(firstToken))
					return setErr(ERRORS.invalid_ssh_key);
				if (!currentPw)
					return setErr(_('Enter your current password to confirm.'));

				setErr('');
				saveBtn.disabled = true;
				Promise.resolve().then(() => callSshKeyAdd(rawKey, comment, currentPw)).then((res) => {
					if (res?.ok) {
						clearPasswordFields(form);
						if (dlg?.current())
							dlg.close();
						this.notify(_('SSH key added.'));
						return this.refresh();
					}
					saveBtn.disabled = false;
					applyStepUpError(setErr, res, _('Could not add SSH key.'), this.currentUser == 'root', form);
				}).catch(() => {
					saveBtn.disabled = false;
					setErr(_('Could not add SSH key.'));
				});
			}
		}, [
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.key }, [ _('SSH public key') ]), keyIn, previewEl ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.comment }, [ _('Comment (optional)') ]), commentIn ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.current }, [ _('Your current password') ]), curIn ]),
			errEl,
			E('div', { 'class': 'right' }, [ cancelBtn, ' ', saveBtn ])
		]);

		dlg = showOwnedModal(_('Add SSH key'), [ form ], { isBusy: () => saveBtn.disabled });
	},

	openDeleteSshKeyModal(keyObj) {
		if (!this.writable || !this.sshInstalled || !keyObj || typeof ui.showModal != 'function')
			return;
		if (sshDeleteLocked(this.sshKeys || [], keyObj, this.sshSettings, this.sshKeyTypesKnown))
			return;

		const curId = fieldId('ssh-delete-pw');
		const curIn = E('input', { 'id': curId, 'type': 'password', 'name': 'current_password', 'autocomplete': 'current-password', 'required': '' });
		const errEl = E('p', { 'class': 'u-pw-err', 'role': 'alert', 'hidden': '' });
		const delBtn = E('button', { 'type': 'submit', 'class': 'btn cbi-button-negative important' }, [ _('Remove SSH key') ]);
		let dlg = null;
		const cancelBtn = E('button', { 'type': 'button', 'class': 'btn', 'click': () => dlg?.close() }, [ _('Cancel') ]);
		const setErr = (msg) => { errEl.textContent = msg || ''; errEl.hidden = !msg; };

		const form = E('form', {
			'class': 'u-pw-form',
			'submit': (ev) => {
				ev.preventDefault();
				if (delBtn.disabled) return;
				const currentPw = curIn.value;
				if (!currentPw)
					return setErr(_('Enter your current password to confirm.'));

				setErr('');
				delBtn.disabled = true;
				Promise.resolve().then(() => callSshKeyDelete(keyObj.fingerprint, currentPw)).then((res) => {
					if (res?.ok) {
						clearPasswordFields(form);
						if (dlg?.current())
							dlg.close();
						this.notify(_('SSH key removed.'));
						return this.refresh();
					}
					delBtn.disabled = false;
					applyStepUpError(setErr, res, _('Could not remove SSH key.'), this.currentUser == 'root', form);
				}).catch(() => {
					delBtn.disabled = false;
					setErr(_('Could not remove SSH key.'));
				});
			}
		}, [
			E('p', { 'class': 'ew-adm-confirm' }, [
				keyObj.comment
					? _('Remove %s key “%s”?').format(keyObj.type, keyObj.comment)
					: _('Remove %s key?').format(keyObj.type)
			]),
			E('p', { 'class': 'ew-adm-note' }, [ E('code', { 'class': 'ew-adm-fp' }, [ keyObj.fingerprint ]) ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': curId }, [ _('Your current password') ]), curIn ]),
			errEl,
			E('div', { 'class': 'right' }, [ cancelBtn, ' ', delBtn ])
		]);

		dlg = showOwnedModal(_('Remove SSH key'), [ form ], { isBusy: () => delBtn.disabled, focus: cancelBtn });
	},

	revokeSingleSession(sess, btn) {
		if (!this.writable || !sess || sess.is_current)
			return;
		dom.content(this.banner, '');
		if (this.pageStatus) this.pageStatus.textContent = _('Saving…');
		if (btn) btn.disabled = true;
		return Promise.resolve().then(() => callRevokeSession(sess.session_ref, false)).then((res) => {
			if (this.pageStatus) this.pageStatus.textContent = '';
			if (res?.ok) {
				this.notify(_('Session signed out.'));
				return this.refresh();
			}
			if (isPartialSessionError(res)) {
				this.showBanner(sessionErrorText(res, true));
				return this.refresh();
			}
			if (btn) btn.disabled = false;
			this.showBanner(errorText(res));
		}).catch(() => {
			if (this.pageStatus) this.pageStatus.textContent = '';
			if (btn) btn.disabled = false;
			dom.content(this.banner, _('Could not sign out session.'));
		});
	},

	revokeOtherSessions(btn) {
		if (!this.writable)
			return;
		dom.content(this.banner, '');
		if (this.pageStatus) this.pageStatus.textContent = _('Saving…');
		if (btn) btn.disabled = true;
		return Promise.resolve().then(() => callRevokeOther()).then((res) => {
			if (this.pageStatus) this.pageStatus.textContent = '';
			if (res?.ok) {
				const n = Number(res.revoked) || 0;
				this.notify(n == 1 ? _('Signed out 1 other session.') : _('Signed out %d other sessions.').format(n));
				return this.refresh();
			}
			if (isPartialSessionError(res)) {
				this.showBanner(sessionErrorText(res, true));
				return this.refresh();
			}
			if (btn) btn.disabled = false;
			this.showBanner(errorText(res));
		}).catch(() => {
			if (this.pageStatus) this.pageStatus.textContent = '';
			if (btn) btn.disabled = false;
			dom.content(this.banner, _('Could not sign out other sessions.'));
		});
	},

	notify(text) {
		if (typeof ui.addNotification == 'function')
			ui.addNotification(null, E('p', {}, [ text ]), 'info');
	},

	showBanner(text) {
		if (this.banner)
			dom.content(this.banner, text || '');
	},

	roleSelect(selected, disabled, id) {
		const desc = E('p', { 'class': 'ew-adm-role-desc' }, [ roleInfo(selected).desc ]);
		const sel = E('select', {
			'id': id || null,
			'name': 'role',
			'class': 'cbi-input-select',
			'disabled': disabled ? '' : null,
			'change': () => { desc.textContent = roleInfo(sel.value).desc; }
		}, ROLES.map((r) => E('option', { 'value': r.id, 'selected': r.id == selected ? '' : null }, [ r.label ])));
		return { sel, desc };
	},

	openCreateModal() {
		if (!this.writable || typeof ui.showModal != 'function')
			return;

		const ids = {
			username: fieldId('create-username'),
			display: fieldId('create-display'),
			role: fieldId('create-role'),
			password: fieldId('create-password'),
			confirm: fieldId('create-confirm'),
			current: fieldId('create-current')
		};
		const userIn = E('input', { 'id': ids.username, 'type': 'text', 'name': 'username', 'autocomplete': 'off', 'required': '' });
		const nameIn = E('input', { 'id': ids.display, 'type': 'text', 'name': 'display_name', 'maxlength': '64', 'autocomplete': 'off' });
		const { sel: roleSel, desc: roleDesc } = this.roleSelect('network_admin', false, ids.role);
		const pwIn = E('input', { 'id': ids.password, 'type': 'password', 'name': 'password', 'autocomplete': 'new-password', 'maxlength': String(MAX_PASSWORD_LEN), 'required': '' });
		const cfmIn = E('input', { 'id': ids.confirm, 'type': 'password', 'name': 'confirm_password', 'autocomplete': 'new-password', 'maxlength': String(MAX_PASSWORD_LEN), 'required': '' });
		const curIn = E('input', { 'id': ids.current, 'type': 'password', 'name': 'current_password', 'autocomplete': 'current-password', 'required': '' });
		const errEl = E('p', { 'class': 'u-pw-err', 'role': 'alert', 'hidden': '' });
		const statusEl = E('span', { 'class': 'ew-adm-timeout-msg', 'role': 'status', 'data-dialog-status': '1' });
		const saveBtn = E('button', { 'type': 'submit', 'class': 'btn cbi-button-positive important' }, [ _('Create administrator') ]);
		let dlg = null;
		const cancelBtn = E('button', { 'type': 'button', 'class': 'btn', 'click': () => dlg?.close() }, [ _('Cancel') ]);

		const setErr = (msg) => { errEl.textContent = msg || ''; errEl.hidden = !msg; };

		const form = E('form', {
			'class': 'u-pw-form',
			'submit': (ev) => {
				ev.preventDefault();
				if (saveBtn.disabled) return;
				const username = String(userIn.value || '').trim();
				const displayName = String(nameIn.value || '').trim();
				const role = roleSel.value;
				const password = pwIn.value;
				const confirm = cfmIn.value;
				const currentPw = curIn.value;

				if (username == 'root')
					return setErr(ERRORS.reserved_username);
				if (!USERNAME_RE.test(username))
					return setErr(ERRORS.invalid_username);
				if (passwordBytes(password) < MIN_PASSWORD_LEN)
					return setErr(ERRORS.password_too_short);
				if (passwordBytes(password) > MAX_PASSWORD_LEN)
					return setErr(ERRORS.password_too_long);
				if (password != confirm)
					return setErr(_('Passwords do not match.'));
				if (!currentPw)
					return setErr(_('Enter your current password to confirm.'));

				setErr('');
				statusEl.textContent = _('Saving…');
				saveBtn.disabled = true;
				Promise.resolve().then(() => callCreate(username, password, role, displayName, currentPw)).then((res) => {
					if (res?.ok) {
						statusEl.textContent = '';
						clearPasswordFields(form);
						if (dlg?.current())
							dlg.close();
						this.notify(_('Account created.'));
						return this.refresh();
					}
					if (isPartialSessionError(res)) {
						if (res.saved === true) {
							statusEl.textContent = '';
							clearPasswordFields(form);
							if (dlg?.current())
								dlg.close();
							this.showBanner(errorText(res));
							return this.refresh();
						}
						saveBtn.disabled = false;
						statusEl.textContent = '';
						setErr(sessionErrorText(res, false));
						return;
					}
					saveBtn.disabled = false;
					statusEl.textContent = '';
					applyStepUpError(setErr, res, _('Could not create account.'), this.currentUser == 'root', form);
				}).catch(() => {
					saveBtn.disabled = false;
					statusEl.textContent = '';
					setErr(_('Could not create account.'));
				});
			}
		}, [
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.username }, [ _('Username') ]), userIn ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.display }, [ _('Display name (optional)') ]), nameIn ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.role }, [ _('Role') ]), roleSel, roleDesc ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.password }, [ _('Password') ]), pwIn ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.confirm }, [ _('Confirm password') ]), cfmIn ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.current }, [ _('Your current password') ]), curIn ]),
			statusEl,
			errEl,
			E('div', { 'class': 'right' }, [ cancelBtn, ' ', saveBtn ])
		]);

		dlg = showOwnedModal(_('Add administrator'), [ form ], { isBusy: () => saveBtn.disabled });
	},

	openEditModal(acc) {
		if (!this.writable || !acc || typeof ui.showModal != 'function')
			return;

		const g = this.guardReasons(acc);
		const ids = {
			display: fieldId('edit-display'),
			role: fieldId('edit-role'),
			enabled: fieldId('edit-enabled'),
			current: fieldId('edit-current')
		};
		const nameIn = E('input', { 'id': ids.display, 'type': 'text', 'name': 'display_name', 'maxlength': '64', 'value': acc.display_name || '', 'autocomplete': 'off' });
		const { sel: roleSel, desc: roleDesc } = this.roleSelect(acc.role, !!g.roleLock, ids.role);
		const enabledDisabled = !acc.disabled && !!g.disableLock;
		const enabledCb = E('input', {
			'id': ids.enabled,
			'type': 'checkbox',
			'name': 'enabled',
			'checked': acc.disabled ? null : '',
			'disabled': enabledDisabled ? '' : null
		});
		const curIn = E('input', { 'id': ids.current, 'type': 'password', 'name': 'current_password', 'autocomplete': 'current-password', 'required': '' });
		const sessionNote = E('p', { 'class': 'ew-adm-note', 'data-session-warning': '1', 'hidden': '' }, [
			_('Active sessions for this account will be signed out.')
		]);
		const updateSessionNote = () => {
			const nextRole = g.roleLock ? acc.role : roleSel.value;
			const nextDisabled = enabledDisabled ? acc.disabled : !enabledCb.checked;
			const lowers = (ROLE_RANK[nextRole] || 0) < (ROLE_RANK[acc.role] || 0);
			const disables = !acc.disabled && nextDisabled;
			sessionNote.hidden = !(lowers || disables);
		};
		roleSel.addEventListener('change', updateSessionNote);
		enabledCb.addEventListener('change', updateSessionNote);
		updateSessionNote();
		const errEl = E('p', { 'class': 'u-pw-err', 'role': 'alert', 'hidden': '' });
		const statusEl = E('span', { 'class': 'ew-adm-timeout-msg', 'role': 'status', 'data-dialog-status': '1' });
		const saveBtn = E('button', { 'type': 'submit', 'class': 'btn cbi-button-positive important' }, [ _('Save changes') ]);
		let dlg = null;
		const cancelBtn = E('button', { 'type': 'button', 'class': 'btn', 'click': () => dlg?.close() }, [ _('Cancel') ]);

		const setErr = (msg) => { errEl.textContent = msg || ''; errEl.hidden = !msg; };

		const form = E('form', {
			'class': 'u-pw-form',
			'submit': (ev) => {
				ev.preventDefault();
				if (saveBtn.disabled) return;
				const nextDisplay = String(nameIn.value || '').trim();
				const roleArg = (!g.roleLock && roleSel.value !== acc.role) ? roleSel.value : undefined;
				const disabledArg = (!enabledDisabled && (!enabledCb.checked) !== !!acc.disabled) ? !enabledCb.checked : undefined;
				const displayArg = nextDisplay !== (acc.display_name || '') ? nextDisplay : undefined;
				if (roleArg === undefined && disabledArg === undefined && displayArg === undefined)
					return setErr(_('Nothing to save.'));
				const currentPw = curIn.value;
				if (!currentPw)
					return setErr(_('Enter your current password to confirm.'));

				setErr('');
				statusEl.textContent = _('Saving…');
				saveBtn.disabled = true;
				Promise.resolve().then(() => callUpdate(acc.username, roleArg, displayArg, disabledArg, currentPw)).then((res) => {
					if (res?.ok) {
						statusEl.textContent = '';
						clearPasswordFields(form);
						if (dlg?.current())
							dlg.close();
						this.notify(_('Account updated.'));
						return this.refresh();
					}
					if (isPartialSessionError(res)) {
						if (res.saved === true) {
							statusEl.textContent = '';
							clearPasswordFields(form);
							if (dlg?.current())
								dlg.close();
							this.showBanner(errorText(res));
							return this.refresh();
						}
						saveBtn.disabled = false;
						statusEl.textContent = '';
						setErr(sessionErrorText(res, false));
						return;
					}
					saveBtn.disabled = false;
					statusEl.textContent = '';
					applyStepUpError(setErr, res, _('Could not update account.'), this.currentUser == 'root', form);
				}).catch(() => {
					saveBtn.disabled = false;
					statusEl.textContent = '';
					setErr(_('Could not update account.'));
				});
			}
		}, [
			E('div', { 'class': 'u-pw-field' }, [ E('label', {}, [ _('Account') ]), E('span', { 'class': 'ew-adm-static' }, [ acc.username ]) ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.display }, [ _('Display name (optional)') ]), nameIn ]),
			E('div', { 'class': 'u-pw-field' }, [
				E('label', { 'for': ids.role }, [ _('Role') ]),
				roleSel,
				roleDesc,
				g.roleLock ? E('p', { 'class': 'ew-adm-note' }, [ g.roleLock ]) : ''
			]),
			E('div', { 'class': 'u-pw-field' }, [
				E('label', { 'for': ids.enabled, 'class': `ew-adm-check${enabledDisabled ? ' dis' : ''}` }, [ enabledCb, E('span', {}, [ _('Account enabled') ]) ]),
				enabledDisabled ? E('p', { 'class': 'ew-adm-note' }, [ g.disableLock ]) : ''
			]),
			sessionNote,
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.current }, [ _('Your current password') ]), curIn ]),
			statusEl,
			errEl,
			E('div', { 'class': 'right' }, [ cancelBtn, ' ', saveBtn ])
		]);

		dlg = showOwnedModal(`${_('Edit account')} — ${acc.username}`, [ form ], { isBusy: () => saveBtn.disabled });
	},

	openToggleStatusModal(acc) {
		if (!this.writable || !acc || typeof ui.showModal != 'function')
			return;
		const g = this.guardReasons(acc);
		const disabling = !acc.disabled;
		if (disabling && g.disableLock)
			return;

		const currentId = fieldId('toggle-current');
		const curIn = E('input', { 'id': currentId, 'type': 'password', 'name': 'current_password', 'autocomplete': 'current-password', 'required': '' });
		const errEl = E('p', { 'class': 'u-pw-err', 'role': 'alert', 'hidden': '' });
		const statusEl = E('span', { 'class': 'ew-adm-timeout-msg', 'role': 'status', 'data-dialog-status': '1' });
		const actionBtn = E('button', {
			'type': 'submit',
			'class': disabling ? 'btn cbi-button-negative important' : 'btn cbi-button-positive important'
		}, [ disabling ? _('Disable account') : _('Enable account') ]);
		let dlg = null;
		const cancelBtn = E('button', { 'type': 'button', 'class': 'btn', 'click': () => dlg?.close() }, [ _('Cancel') ]);
		const setErr = (msg) => { errEl.textContent = msg || ''; errEl.hidden = !msg; };

		const form = E('form', {
			'class': 'u-pw-form',
			'submit': (ev) => {
				ev.preventDefault();
				if (actionBtn.disabled) return;
				const currentPw = curIn.value;
				if (!currentPw)
					return setErr(_('Enter your current password to confirm.'));
				setErr('');
				statusEl.textContent = _('Saving…');
				actionBtn.disabled = true;
				Promise.resolve().then(() => callUpdate(acc.username, undefined, undefined, disabling, currentPw)).then((res) => {
					if (res?.ok) {
						statusEl.textContent = '';
						clearPasswordFields(form);
						if (dlg?.current())
							dlg.close();
						this.notify(disabling ? _('Account disabled.') : _('Account enabled.'));
						return this.refresh();
					}
					if (isPartialSessionError(res)) {
						if (res.saved === true) {
							statusEl.textContent = '';
							clearPasswordFields(form);
							if (dlg?.current())
								dlg.close();
							this.showBanner(errorText(res));
							return this.refresh();
						}
						actionBtn.disabled = false;
						statusEl.textContent = '';
						setErr(sessionErrorText(res, false));
						return;
					}
					actionBtn.disabled = false;
					statusEl.textContent = '';
					applyStepUpError(setErr, res, _('Could not update account.'), this.currentUser == 'root', form);
				}).catch(() => {
					actionBtn.disabled = false;
					statusEl.textContent = '';
					setErr(_('Could not update account.'));
				});
			}
		}, [
			E('p', { 'class': 'ew-adm-confirm' }, [
				disabling
					? _('Disable %s? Active sessions for this account will be signed out immediately.').format(acc.username)
					: _('Enable %s so this account can sign in again?').format(acc.username)
			]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': currentId }, [ _('Your current password') ]), curIn ]),
			statusEl,
			errEl,
			E('div', { 'class': 'right' }, [ cancelBtn, ' ', actionBtn ])
		]);

		dlg = showOwnedModal(`${disabling ? _('Disable account') : _('Enable account')} — ${acc.username}`, [ form ], { isBusy: () => actionBtn.disabled });
	},

	openResetPasswordModal(acc) {
		if (!this.writable || !acc || typeof ui.showModal != 'function')
			return;
		const g = this.guardReasons(acc);
		if (g.resetLock)
			return;

		const ids = {
			newPassword: fieldId('reset-new'),
			confirm: fieldId('reset-confirm'),
			current: fieldId('reset-current')
		};
		const newIn = E('input', { 'id': ids.newPassword, 'type': 'password', 'name': 'new_password', 'autocomplete': 'new-password', 'maxlength': String(MAX_PASSWORD_LEN), 'required': '' });
		const cfmIn = E('input', { 'id': ids.confirm, 'type': 'password', 'name': 'confirm_password', 'autocomplete': 'new-password', 'maxlength': String(MAX_PASSWORD_LEN), 'required': '' });
		const curIn = E('input', { 'id': ids.current, 'type': 'password', 'name': 'current_password', 'autocomplete': 'current-password', 'required': '' });
		const sessionNote = E('p', { 'class': 'ew-adm-note', 'data-session-warning': '1' }, [
			acc.is_current
				? _('Active sessions for this account will be signed out, except your current session.')
				: _('Active sessions for this account will be signed out.')
		]);
		const errEl = E('p', { 'class': 'u-pw-err', 'role': 'alert', 'hidden': '' });
		const statusEl = E('span', { 'class': 'ew-adm-timeout-msg', 'role': 'status', 'data-dialog-status': '1' });
		const saveBtn = E('button', { 'type': 'submit', 'class': 'btn cbi-button-positive important' }, [ _('Reset password') ]);
		let dlg = null;
		const cancelBtn = E('button', { 'type': 'button', 'class': 'btn', 'click': () => dlg?.close() }, [ _('Cancel') ]);
		const setErr = (msg) => { errEl.textContent = msg || ''; errEl.hidden = !msg; };

		const form = E('form', {
			'class': 'u-pw-form',
			'submit': (ev) => {
				ev.preventDefault();
				if (saveBtn.disabled) return;
				const next = newIn.value;
				const confirm = cfmIn.value;
				const currentPw = curIn.value;

				if (passwordBytes(next) < MIN_PASSWORD_LEN)
					return setErr(ERRORS.password_too_short);
				if (passwordBytes(next) > MAX_PASSWORD_LEN)
					return setErr(ERRORS.password_too_long);
				if (next != confirm)
					return setErr(_('Passwords do not match.'));
				if (!currentPw)
					return setErr(_('Enter your current password to confirm.'));

				setErr('');
				statusEl.textContent = _('Saving…');
				saveBtn.disabled = true;
				Promise.resolve().then(() => callResetPassword(acc.username, next, currentPw)).then((res) => {
					if (res?.ok) {
						statusEl.textContent = '';
						clearPasswordFields(form);
						if (dlg?.current())
							dlg.close();
						this.notify(_('Password updated.'));
						return this.refresh();
					}
					if (isPartialSessionError(res)) {
						if (res.saved === true) {
							statusEl.textContent = '';
							clearPasswordFields(form);
							if (dlg?.current())
								dlg.close();
							this.showBanner(errorText(res));
							return this.refresh();
						}
						saveBtn.disabled = false;
						statusEl.textContent = '';
						setErr(sessionErrorText(res, false));
						return;
					}
					saveBtn.disabled = false;
					statusEl.textContent = '';
					applyStepUpError(setErr, res, _('Could not reset password.'), this.currentUser == 'root', form);
				}).catch(() => {
					saveBtn.disabled = false;
					statusEl.textContent = '';
					setErr(_('Could not reset password.'));
				});
			}
		}, [
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.newPassword }, [ _('New password') ]), newIn ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.confirm }, [ _('Confirm new password') ]), cfmIn ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': ids.current }, [ _('Your current password') ]), curIn ]),
			sessionNote,
			statusEl,
			errEl,
			E('div', { 'class': 'right' }, [ cancelBtn, ' ', saveBtn ])
		]);

		dlg = showOwnedModal(`${_('Reset password')} — ${acc.username}`, [ form ], { isBusy: () => saveBtn.disabled });
	},

	openDeleteModal(acc) {
		if (!this.writable || !acc || typeof ui.showModal != 'function')
			return;
		const g = this.guardReasons(acc);
		if (g.deleteLock)
			return;

		const currentId = fieldId('delete-current');
		const curIn = E('input', { 'id': currentId, 'type': 'password', 'name': 'current_password', 'autocomplete': 'current-password', 'required': '' });
		const errEl = E('p', { 'class': 'u-pw-err', 'role': 'alert', 'hidden': '' });
		const statusEl = E('span', { 'class': 'ew-adm-timeout-msg', 'role': 'status', 'data-dialog-status': '1' });
		const delBtn = E('button', { 'type': 'submit', 'class': 'btn cbi-button-negative important' }, [ _('Delete account') ]);
		let dlg = null;
		const cancelBtn = E('button', { 'type': 'button', 'class': 'btn', 'click': () => dlg?.close() }, [ _('Cancel') ]);
		const setErr = (msg) => { errEl.textContent = msg || ''; errEl.hidden = !msg; };

		const form = E('form', {
			'class': 'u-pw-form',
			'submit': (ev) => {
				ev.preventDefault();
				if (delBtn.disabled) return;
				const currentPw = curIn.value;
				if (!currentPw)
					return setErr(_('Enter your current password to confirm.'));

				setErr('');
				statusEl.textContent = _('Saving…');
				delBtn.disabled = true;
				Promise.resolve().then(() => callDelete(acc.username, currentPw)).then((res) => {
					if (res?.ok) {
						statusEl.textContent = '';
						clearPasswordFields(form);
						if (dlg?.current())
							dlg.close();
						this.notify(_('Account deleted.'));
						return this.refresh();
					}
					if (isPartialSessionError(res)) {
						if (res.saved === true) {
							statusEl.textContent = '';
							clearPasswordFields(form);
							if (dlg?.current())
								dlg.close();
							this.showBanner(errorText(res));
							return this.refresh();
						}
						delBtn.disabled = false;
						statusEl.textContent = '';
						setErr(sessionErrorText(res, false));
						return;
					}
					delBtn.disabled = false;
					statusEl.textContent = '';
					applyStepUpError(setErr, res, _('Could not delete account.'), this.currentUser == 'root', form);
				}).catch(() => {
					delBtn.disabled = false;
					statusEl.textContent = '';
					setErr(_('Could not delete account.'));
				});
			}
		}, [
			E('p', { 'class': 'ew-adm-confirm' }, [
				_('Delete account “%s”? This removes the account and signs out its active sessions.').format(acc.username)
			]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': currentId }, [ _('Your current password') ]), curIn ]),
			statusEl,
			errEl,
			E('div', { 'class': 'right' }, [ cancelBtn, ' ', delBtn ])
		]);

		dlg = showOwnedModal(`${_('Delete account')} — ${acc.username}`, [ form ], { isBusy: () => delBtn.disabled, focus: cancelBtn });
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
