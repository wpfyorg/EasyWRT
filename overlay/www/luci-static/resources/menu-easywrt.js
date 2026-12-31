'use strict';
'require baseclass';
'require ui';
'require rpc';
// Modified by EasyWRT on 2026-12-25; based on luci-cortex by dtechterminal.
/*
 * Cortex theme navigation: the icon rail (Cortex views, Settings, Logs),
 * the settings navigation that groups every other LuCI page, capsule tabs
 * for the third menu level, the user menu and the phone side sheet.
 * Licensed to the public under the Apache License 2.0.
 */

/* [ menu node under admin, icon, label, group ]. The rail order:
   Dashboard, Topology, Client Devices, Devices, WiFi, Parental Controls,
   Timeline, Insights, then Settings and Logs below the divider. */
const callUpdateStatus = rpc.declare({ object: 'easywrt.update', method: 'status', params: [ 'badge' ] });
const callOnboarding = rpc.declare({ object: 'easywrt.addons', method: 'onboarding' });
const callWhoami = rpc.declare({ object: 'easywrt.admins', method: 'whoami' });
const callWireless = rpc.declare({ object: 'luci-rpc', method: 'getWirelessDevices', expect: { '': {} } });
function encodeURIComponentBytes(s) {
	return encodeURIComponent(s).replace(/%[0-9A-F]{2}|./g, 'x').length;
}
function clearPasswordFields(scope, currentOnly) {
	if (!scope || typeof scope.querySelectorAll != 'function')
		return;
	const selector = currentOnly ? 'input[name="current_password"]' : 'input[type="password"]';
	scope.querySelectorAll(selector).forEach((el) => { el.value = ''; });
}

const callChangeMyPassword = rpc.declare({ object: 'easywrt.admins', method: 'change_my_password', params: [ 'current_password', 'new_password' ] });

const RAIL = [
	[ 'dashboard', 'gauge', _('Dashboard'), 0 ],
	[ 'topology', 'waypoints', _('Topology'), 0 ],
	[ 'clients', 'monitor-smartphone', _('Client Devices'), 0 ],
	[ 'devices', 'router', _('Devices'), 0 ],
	[ 'wifi', 'wifi', _('WiFi'), 0 ],
	[ 'parental', 'users-round', _('Parental Controls'), 0 ],
	[ 'timeline', 'history', _('Timeline'), 0 ],
	[ 'insights', 'chart-column', _('Insights'), 0 ],
	[ 'settings', 'settings', _('Settings'), 1 ],
	[ 'status/logs', 'scroll-text', _('Logs'), 1 ]
];

/* Nodes that are not settings pages. Parental Controls lives in the rail;
   WiFi is in the rail too but stays searchable from Settings. */
const RAIL_ALIAS = {};

/* Nodes that are not settings pages. */
const NOT_SETTINGS = { dashboard: 1, topology: 1, devices: 1, clients: 1, timeline: 1, insights: 1, logout: 1, wifi: 1, 'settings/parental': 1 };

/* Extra words people search for, by installed page key. */
const KEYWORDS = {
	'settings/parental': [ 'dns filter', 'adult', 'kids', 'block', 'parental', 'family', 'content', 'person', 'people', 'child', 'bedtime', 'screen time', 'block device' ],
	'settings/protection': [ 'dns filter', 'adult', 'kids', 'block', 'adguard', 'ads', 'tracking' ],
	'settings/internet': [ 'sqm', 'smart queue', 'smart queues', 'qos', 'cake', 'autorate', 'auto rate', 'bufferbloat', 'lag', 'wan' ],
	'settings/storage': [ 'cloud', 'usb', 'drive', 'backup to cloud', 'easywrt cloud', 'log storage', 'logs' ],
	'settings/management': [ 'backup', 'restore', 'password', 'setup wizard', 'router name', 'hostname', 'management' ],
	'settings/policy': [ 'firewall', 'port forward', 'port forwarding', 'rules', 'zones', 'security', 'policy engine', 'policy table', 'routing table' ],
	'settings/profiles': [ 'roaming', 'usteer', 'band steering', 'wifi optimization', 'wi-fi optimization' ],
	'admin/wifi': [ 'guest wifi', 'guest wi-fi', 'guest network', 'wireless', 'ssid', 'channels', 'channel analysis', 'channel ai' ],
	'settings/management': [ 'backup', 'restore', 'password', 'setup wizard', 'router name', 'hostname', 'management', 'hardware', 'admins' ]
};

function pageHit(q, p) {
	return !q || ((p.title || '') + ' ' + (KEYWORDS[p.key] || []).join(' ')).toLowerCase().indexOf(q) >= 0;
}

/*
 * Settings groups. A page goes to the first group listing its exact path
 * ("cat/page"); failing that, to the first group listing its category
 * ("cat"); failing that, to Other, so no installed page is ever hidden.
 */
const GROUPS = [
	[ 'overview', 'layout-grid', _('Overview'), [ 'status/overview' ] ],
	[ 'network', 'network', _('Network'), [ 'network/network', 'network/switch-vlan', 'network/switch', 'network/dhcp', 'network/dns', 'network/routes', 'network/diagnostics', 'services/ddns', 'network/wireless', 'status/channel_analysis', 'network' ] ],
	[ 'security', 'shield', _('Security'), [ 'network/firewall', 'services/adblock-fast', 'services/adblock', 'services/banip', 'status/wireguard', 'vpn' ] ],
	[ 'system', 'server-cog', _('System'), [ 'network/sqm', 'services/nlbw', 'status/realtime', 'statistics', 'system', 'status' ] ],
	[ 'other', 'puzzle', _('Other'), [] ]
];

/* A divider follows these groups. */
const SEP_AFTER = { overview: 1, traffic: 1 };

/* Native EasyWRT sections precede the installed LuCI pages. */
const NATIVE_SECTION = {
	overview: 0,
	internet: 1, networks: 1, accesspoints: 1, multiwan: 1, profiles: 1,
	protection: 2, activity: 2, vpn: 2, policy: 2,
	management: 3, admins: 3, notify: 3, storage: 3, ports: 3, addons: 3
};
const NATIVE_SECTION_TITLES = [ '', _('Network'), _('Security'), _('System') ];
const NATIVE_ORDER = [
	[ 'overview' ],
	[ 'internet', 'networks', 'accesspoints', 'multiwan', 'profiles' ],
	[ 'protection', 'activity', 'vpn', 'policy' ],
	[ 'management', 'admins', 'notify', 'storage', 'ports', 'addons' ]
];
const NATIVE_ICON = { overview: 'binoculars', ports: 'cpu', wifi: 'wifi', accesspoints: 'radio-tower', multiwan: 'split', activity: 'chart-line', protection: 'shield', storage: 'hard-drive', profiles: 'wand-sparkles', networks: 'network', internet: 'globe', vpn: 'lock',
	policy: 'list', zones: 'grid-2x2', objects: 'box', table: 'list-checks', routing: 'route',
	management: 'server-cog', addons: 'puzzle', admins: 'key-round', notify: 'info' };

function media() {
	return L.env.media || document.body.getAttribute('data-media');
}

function icon(name, cls) {
	const ns = 'http://www.w3.org/2000/svg';
	const svg = document.createElementNS(ns, 'svg');
	const use = document.createElementNS(ns, 'use');

	svg.setAttribute('class', cls || 'cx-icon');
	svg.setAttribute('aria-hidden', 'true');
	use.setAttribute('href', `${media()}/icons.svg?v=${L.env.resource_version || 0}#i-${name}`);
	svg.appendChild(use);

	return svg;
}

function byId(id) {
	return document.getElementById(id);
}

function store(k, v) {
	try {
		if (v === undefined)
			return localStorage.getItem(k);
		localStorage.setItem(k, v);
	}
	catch {}
	return null;
}

return baseclass.extend({
	__init__() {
		this.bindChrome();
		this.watchStalledView();
		return ui.menu.load().then((tree) => this.render(tree));
	},

	/* A view whose script or RPC never finishes leaves a loading line in
	   #maincontent forever. After a generous wait, offer GET navigation
	   only: no writes are replayed and nothing reloads on its own. */
	watchStalledView() {
		const main = byId('maincontent');
		if (!main)
			return;

		const scanText = _('Starting wireless scan...');
		const viewText = _('Loading view…');
		let timer = null;
		let pending = null;
		let failed = false;

		const visible = (el) => {
			for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
				if (n.hidden || n.getAttribute('aria-hidden') === 'true')
					return false;
				const style = typeof window.getComputedStyle == 'function' ? window.getComputedStyle(n) : null;
				if (style && (style.display == 'none' || style.visibility == 'hidden'))
					return false;
			}
			return true;
		};
		const placeholder = () => {
			for (const el of main.querySelectorAll('.spinning')) {
				if (!visible(el))
					continue;
				const text = (el.textContent || '').trim();
				if (text === scanText)
					return { el, kind: 'scan' };
				if (text === viewText)
					return { el, kind: 'view' };
			}
			return null;
		};
		const clear = () => {
			if (timer != null) {
				clearTimeout(timer);
				timer = null;
			}
			pending = null;
		};
		const fail = (found) => {
			if (failed)
				return;
			failed = true;
			clear();
			obs?.disconnect();

			const scan = found.kind == 'scan';
			const here = location.pathname + (location.search || '') + (location.hash || '');
			const retry = E('a', { class: 'btn cbi-button cbi-button-action u-stall-btn', href: here }, [ _('Retry') ]);
			const back = E('a', { class: 'btn cbi-button u-stall-btn', href: scan ? L.url('admin/wifi') : L.url('admin/dashboard') }, [ scan ? _('Back to WiFi') : _('Go to Dashboard') ]);

			const alert = E('div', { class: 'u-stall', role: 'alert' }, [
				E('strong', {}, [ scan ? _('Wireless scan is taking too long') : _('This page did not finish loading') ]),
				E('p', {}, [ scan
					? _('The scan has not finished after 15 seconds. Reload to try again, or go back to WiFi.')
					: _('The page has not loaded after 15 seconds. Reload to try again, or go to the dashboard.') ]),
				E('div', { class: 'u-stall-actions' }, [ retry, back ])
			]);
			if (found.el.isConnected)
				found.el.replaceWith(alert);
			else
				main.append(alert);
		};
		const check = () => {
			if (failed)
				return;
			const found = placeholder();
			if (!found) {
				clear();
				return;
			}
			if (timer != null && pending?.el === found.el && pending.kind === found.kind)
				return;
			clear();
			pending = found;
			timer = setTimeout(() => {
				timer = null;
				const stuck = placeholder();
				if (stuck && stuck.el === found.el && stuck.kind === found.kind)
					fail(stuck);
			}, 15000);
		};
		const obs = typeof MutationObserver == 'function' ? new MutationObserver(check) : null;
		obs?.observe(main, { childList: true, subtree: true, characterData: true });
		check();
	},

	bindChrome() {
		const body = document.body;
		const user = byId('u-user');
		const menu = byId('u-usermenu');
		const scrim = byId('u-scrim');
		const root = document.documentElement;

		const closeMenu = (restoreFocus) => {
			if (!menu || menu.hidden)
				return false;

			menu.hidden = true;
			user?.setAttribute('aria-expanded', 'false');
			if (restoreFocus === true)
				user?.focus();
			return true;
		};

		const syncMode = () => {
			const m = root.getAttribute('data-cx-mode') || 'auto';

			menu?.querySelectorAll('[data-mode]').forEach((b) =>
				b.setAttribute('aria-pressed', String(b.getAttribute('data-mode') == m)));
		};

		syncMode();

		user?.addEventListener('click', (ev) => {
			ev.stopPropagation();
			menu.hidden = !menu.hidden;
			user.setAttribute('aria-expanded', String(!menu.hidden));
			syncMode();
		});

		menu?.addEventListener('click', (ev) => {
			const b = ev.target.closest('[data-mode]');

			ev.stopPropagation();

			if (b && typeof window.cortexSetMode == 'function') {
				window.cortexSetMode(b.getAttribute('data-mode'));
				syncMode();
			}
		});

		document.addEventListener('click', closeMenu);
		scrim?.addEventListener('click', () => this.setSideOpen(false));
		document.addEventListener('keydown', (ev) => {
			if (ev.key == 'Escape') {
				const hadMenu = closeMenu(true);
				this.setSideOpen(false, !hadMenu);
				return;
			}
			if (ev.key != 'Tab' || !body.classList.contains('u-side-open'))
				return;
			const side = byId('u-side');
			if (!side)
				return;
			const items = Array.from(side.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
				.filter((el) => !el.closest('[hidden], [aria-hidden="true"]'));
			if (!items.length) {
				ev.preventDefault();
				return;
			}
			const first = items[0], last = items[items.length - 1];
			if (ev.shiftKey && (document.activeElement == first || !side.contains(document.activeElement))) {
				ev.preventDefault();
				last.focus();
			}
			else if (!ev.shiftKey && (document.activeElement == last || !side.contains(document.activeElement))) {
				ev.preventDefault();
				first.focus();
			}
		});

		this.loadIdentity(menu, closeMenu);
	},

	loadIdentity(menu, closeMenu) {
		if (!menu || typeof callWhoami != 'function')
			return;

		Promise.resolve().then(() => callWhoami()).then((who) => {
			if (!who || !who.ok || typeof who.username != 'string' || !who.username)
				return;

			const roleMap = { admin: _('Administrator'), network_admin: _('Network Admin'), viewer: _('Viewer') };
			const roleLabel = roleMap[who.role] || who.role_label || '';
			const head = menu.querySelector('.u-um-head');
			if (head && !head.querySelector('.u-um-user')) {
				const text = roleLabel ? `${who.username} · ${roleLabel}` : who.username;
				head.appendChild(E('span', {
					'class': 'u-um-user',
					'title': who.display_name || null
				}, [ text ]));
			}

			if (typeof callChangeMyPassword != 'function' || menu.querySelector('.u-um-pw'))
				return;

			const pwItem = E('button', {
				'type': 'button',
				'class': 'u-um-item u-um-pw',
				'role': 'menuitem',
				'click': () => {
					closeMenu();
					this.openPasswordModal(who);
				}
			}, [ icon('key-round'), _('Change password') ]);

			const anchor = menu.querySelector('.u-um-logout') || menu.querySelector('.u-um-ver');
			if (anchor)
				anchor.before(pwItem);
			else
				menu.appendChild(pwItem);
		}).catch(() => {});
	},

	openPasswordModal(who) {
		if (typeof ui.showModal != 'function')
			return;

		const curInput = E('input', { 'type': 'password', 'id': 'u-pw-cur', 'name': 'current_password', 'autocomplete': 'current-password', 'required': '' });
		const newInput = E('input', { 'type': 'password', 'id': 'u-pw-new', 'name': 'new_password', 'autocomplete': 'new-password', 'maxlength': '128', 'required': '' });
		const cfmInput = E('input', { 'type': 'password', 'id': 'u-pw-confirm', 'name': 'confirm_password', 'autocomplete': 'new-password', 'maxlength': '128', 'required': '' });
		const errEl = E('p', { 'class': 'u-pw-err', 'role': 'alert', 'hidden': '' });

		const setErr = (msg) => {
			errEl.textContent = msg || '';
			errEl.hidden = !msg;
		};

		let active = true;
		const saveBtn = E('button', { 'type': 'submit', 'class': 'btn cbi-button-action' }, [ _('Save') ]);
		const cancelBtn = E('button', { 'type': 'button', 'class': 'btn', 'click': () => { active = false; clearPasswordFields(form); ui.hideModal?.(); } }, [ _('Cancel') ]);

		const errMessages = {
			invalid_password: _('Current password is incorrect.'),
			rate_limited: _('Too many wrong password attempts. Wait 30 seconds and try again.'),
			password_too_short: _('New password must be at least 8 characters.'),
			password_too_long: _('New password must be 128 characters or fewer.'),
			unauthenticated: _('Session expired. Sign in again.')
		};

		const form = E('form', {
			'class': 'u-pw-form',
			'submit': (ev) => {
				ev.preventDefault();
				if (saveBtn.disabled) return;
				const cur = curInput.value;
				const next = newInput.value;
				const cfm = cfmInput.value;
				if (!cur)
					return setErr(_('Enter your current password.'));
				const nextBytes = typeof TextEncoder == 'function'
					? new TextEncoder().encode(next).length
					: encodeURIComponentBytes(next);
				if (nextBytes < 8)
					return setErr(_('New password must be at least 8 characters.'));
				if (nextBytes > 128)
					return setErr(_('New password must be 128 characters or fewer.'));
				if (next != cfm)
					return setErr(_('New passwords do not match.'));

				setErr('');
				saveBtn.disabled = true;
				Promise.resolve().then(() => callChangeMyPassword(cur, next)).then((res) => {
					if (res?.ok) {
						clearPasswordFields(form);
						if (active) {
							active = false;
							if (form.isConnected)
								ui.hideModal?.();
							if (typeof ui.addNotification == 'function')
								ui.addNotification(null, E('p', {}, [ _('Password updated.') ]), 'info');
						}
						return;
					}
					if (res?.saved === true && (res.error === 'session_list_failed' || res.error === 'session_destroy_failed')) {
						clearPasswordFields(form);
						if (active) {
							active = false;
							if (form.isConnected)
								ui.hideModal?.();
							if (typeof ui.addNotification == 'function')
								ui.addNotification(null, E('p', {}, [ _('Password changed, but some sessions may still be signed in.') ]), 'warning');
						}
						return;
					}
					if (!active)
						return;
					saveBtn.disabled = false;
					if (res?.error === 'invalid_password')
						clearPasswordFields(form, true);
					setErr(errMessages[res?.error] || _('Could not update password.'));
				}).catch(() => {
					if (!active)
						return;
					saveBtn.disabled = false;
					setErr(_('Could not update password.'));
				});
			}
		}, [
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': 'u-pw-cur' }, [ _('Current password') ]), curInput ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': 'u-pw-new' }, [ _('New password') ]), newInput ]),
			E('div', { 'class': 'u-pw-field' }, [ E('label', { 'for': 'u-pw-confirm' }, [ _('Confirm new password') ]), cfmInput ]),
			errEl,
			E('div', { 'class': 'right' }, [ cancelBtn, ' ', saveBtn ])
		]);

		ui.showModal(who?.username ? `${_('Change password')} — ${who.username}` : _('Change password'), [ form ]);
		curInput.focus?.();
	},

	setSideOpen(open, restoreFocus = true) {
		const body = document.body;
		const was = body.classList.contains('u-side-open');
		body.classList.toggle('u-side-open', open);
		const btn = document.querySelector('.u-setbar');
		if (btn)
			btn.setAttribute('aria-expanded', String(open));
		if (open) {
			const side = byId('u-side');
			const target = byId('u-snav-q') ||
				side?.querySelector('a[href], button:not([disabled]), input:not([disabled])');
			void side?.offsetWidth;
			target?.focus();
			if (typeof requestAnimationFrame == 'function' && target && document.activeElement !== target)
				requestAnimationFrame(() => { if (target.isConnected) target.focus(); });
		}
		else if (was && restoreFocus && btn)
			btn.focus();
	},

	async render(tree) {
		const admin = ui.menu.getChildren(tree).filter((m) => m.name == 'admin')[0];

		if (!admin)
			return;

		const radios = typeof callWireless == 'function' ? await Promise.resolve().then(() => callWireless()).catch(() => null) : null;
		this.hasRadio = !!(radios && Object.keys(radios).length);
		this.wifiNode = admin.children?.wifi && admin.children.wifi.satisfied !== false && admin.children.wifi.title ? admin.children.wifi : null;
		this.parentalNode = admin.children?.settings?.children?.parental && admin.children.settings.children.parental.satisfied !== false && admin.children.settings.children.parental.title ? admin.children.settings.children.parental : null;
		this.hasMultiwan = true;
		if (typeof L.require === 'function') {
			try {
				const mw = await Promise.resolve(L.require('cortex/multiwan')).catch(() => null);
				this.hasMultiwan = !!(mw && typeof mw.status === 'function' && typeof mw.settings === 'function');
			}
			catch (e) { this.hasMultiwan = false; }
		}

		const path = L.env.dispatchpath || [];
		const cats = ui.menu.getChildren(admin);
		const pages = this.settingsPages(cats);
		const native = pages.filter((p) => p.cat == 'settings');
		const groups = this.groupPages(pages.filter((p) => p.cat != 'settings'));
		const first = native[0] || (groups.length ? groups[0].pages[0] : null);

		const software = admin.children?.system?.children?.['package-manager'];
		if (software && !software.readonly && software.satisfied !== false) {
			Promise.resolve().then(() => callUpdateStatus(true)).then((st) => {
				if (!st?.newer) return;
				const label = _('EasyWRT %s is available').format(st.latest);
				byId('u-user')?.before(E('button', {
					type: 'button', class: 'u-iconbtn u-upd-note', title: label, 'aria-label': label,
					click: () => { location.href = L.url('admin/settings/management') + '#updates'; }
				}, [ icon('hard-drive-download') ]));
			}).catch(() => {});
		}

		this.renderRail(cats, path, first, admin);

		if (byId('u-snav-list'))
			this.renderSettingsNav(groups, path, native);

		this.renderTabs(tree, path);
		this.checkOnboarding(path, admin.children?.settings?.children?.onboarding);
	},

	/* Only a stored fresh-install marker opens setup, and only on the
	   dashboard with a satisfied writable setup route; manual LuCI,
	   recovery, read-only sessions and upgrade landings stay put. */
	checkOnboarding(path, node) {
		if (typeof callOnboarding != 'function' || path[1] != 'dashboard')
			return;
		if (!node || node.satisfied === false || node.readonly === true)
			return;

		Promise.resolve().then(() => callOnboarding()).then((st) => {
			if (st?.state != 'pending')
				return;
			const target = L.url('admin/settings/onboarding');
			if (location.pathname != target)
				location.href = target;
		}).catch(() => {});
	},

	/* Every LuCI page that belongs under Settings, as { key, url, title }. */
	settingsPages(cats) {
		const out = [];

		cats.forEach((cat) => {
			if (NOT_SETTINGS[cat.name])
				return;

			const kids = ui.menu.getChildren(cat);

			if (!kids.length) {
				out.push({ key: cat.name, cat: cat.name == 'ports' || cat.name == 'admins' ? 'settings' : cat.name, url: L.url('admin', cat.name), title: _(cat.title) });
				return;
			}

			kids.forEach((kid) => {
				const key = `${cat.name}/${kid.name}`;
				/* a native section with pages of its own (Policy Engine) */
				const sub = cat.name == 'settings' ? ui.menu.getChildren(kid).map((k) => ({
					key: `${key}/${k.name}`, name: k.name, url: L.url('admin', cat.name, kid.name, k.name), title: _(k.title) })) : [];

				if (!NOT_SETTINGS[key])
					out.push({ key: key, cat: cat.name, url: L.url('admin', cat.name, kid.name), title: _(kid.title), kids: sub.length ? sub : null });
			});
		});

		return out;
	},

	groupPages(pages) {
		const groups = GROUPS.map(([ name, ic, title, keys ]) => ({ name, icon: ic, title, keys, pages: [] }));
		const byGroup = (p) =>
			groups.filter((g) => g.keys.indexOf(p.key) >= 0)[0] ||
			groups.filter((g) => g.keys.indexOf(p.cat) >= 0)[0] ||
			groups[groups.length - 1];

		pages.forEach((p) => byGroup(p).pages.push(p));

		/* Keep the order of the group's list, then the menu order. */
		groups.forEach((g) => {
			const rank = (p) => { const i = g.keys.indexOf(p.key); return i < 0 ? 999 : i; };
			g.pages = g.pages.map((p, i) => [ rank(p), i, p ]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
		});

		return groups.filter((g) => g.pages.length);
	},

	renderRail(cats, path, firstSettings, admin) {
		const top = byId('u-railtop');
		const bot = byId('u-railbot');
		const has = Object.create(null);

		if (!top || !bot)
			return;

		cats.forEach((c) => {
			has[c.name] = c;

			const logs = c.name == 'status' ? ui.menu.getChildren(c).filter((k) => k.name == 'logs')[0] : null;

			/* The Cortex event list, when installed, is the Logs landing tab. */
			if (logs)
				has['status/logs'] = ui.menu.getChildren(c.children?.logs || logs).some((k) => k.name == 'events') ? 'status/logs/events' : 'status/logs';
		});

		const node = (key) => key.split('/').reduce((n, k) => n && ui.menu.getChildren(n).find((c) => c.name == k), admin);

		const parental = admin.children?.settings?.children?.parental;
		const hasParental = parental && parental.satisfied !== false;

		RAIL.forEach(([ name, ic, label, group ]) => {
			let href, active;

			if (name == 'wifi' && (!this.hasRadio || !this.wifiNode))
				return;

			if (name == 'parental') {
				if (!hasParental)
					return;

				href = L.url('admin', 'settings', 'parental');
				active = path[1] == 'settings' && path[2] == 'parental';
			}
			else if (has[name] && name != 'settings') {
				const parts = name.split('/');

				href = L.url.apply(L, [ 'admin' ].concat(typeof has[name] == 'string' ? has[name].split('/') : parts));
				active = parts.every((p, i) => path[i + 1] == p) ||
					(name == 'wifi' && path[1] == 'settings' && (path[2] == 'wifi'));
			}
			else if (RAIL_ALIAS[name]) {
				const to = RAIL_ALIAS[name].find((k) => node(k.split('#')[0]));

				if (!to)
					return;

				const [ key, frag ] = to.split('#');

				href = L.url.apply(L, [ 'admin' ].concat(key.split('/'))) + (frag ? `#${frag}` : '');
				active = !frag && key.split('/').every((p, i) => path[i + 1] == p);
			}
			else if (name == 'settings') {
				if (!firstSettings)
					return;

				href = firstSettings.url;
				active = document.body.classList.contains('u-k-set') &&
					!(path[1] == 'settings' && path[2] == 'wifi') &&
					!(path[1] == 'settings' && path[2] == 'parental');
			}
			else {
				return;
			}

			(group ? bot : top).appendChild(E('li', {}, E('a', {
				'class': `u-rail-i${active ? ' active' : ''}`,
				'href': href,
				'data-label': label,
				'aria-label': label,
				'aria-current': active ? 'page' : null
			}, [ icon(ic) ])));
		});
	},

	renderSettingsNav(groups, path, native) {
		const list = byId('u-snav-list');
		const query = byId('u-snav-q');
		const cur = (p) => (p.key == path[1] && path.length <= 3) || p.key == `${path[1]}/${path[2]}` || p.key == path.slice(1, 4).join('/');
		let current = null;

		if (!list)
			return;

		const draw = (q) => {
			const nodes = [];

			q = (q || '').trim().toLowerCase();
			const wifiHit = q && this.wifiNode && this.hasRadio && /wi-?fi/.test(q)
				? E('li', {}, E('a', { 'class': 'u-snav-i', 'href': L.url('admin/wifi') }, [ icon('wifi'), E('span', {}, [ _(this.wifiNode.title) ]) ]))
				: null;
			const parental = this.parentalNode;
			const parentalHit = q && parental && pageHit(q, { key: 'settings/parental', title: parental.title })
				? E('li', {}, E('a', { 'class': 'u-snav-i', 'href': L.url('admin/settings/parental') }, [ icon('users-round'), E('span', {}, [ _(parental.title) ]) ]))
				: null;

			if (native.length) {
				const hits = this.nativeNav(groups, native, cur, q, (c) => current = current || c);
				if (parentalHit)
					hits.unshift(parentalHit);
				if (wifiHit)
					hits.unshift(wifiHit);
				list.replaceChildren(...hits);
				const empty = byId('u-snav-empty');
				if (empty) empty.textContent = q && !list.children.length ? _('No settings found') : '';
				return;
			}

			groups.forEach((g) => {
				const hit = (p) => pageHit(q, p) || (q && g.title.toLowerCase().indexOf(q) >= 0);
				const shown = g.pages.filter(hit);
				const isCur = g.pages.some(cur);

				if (!shown.length)
					return;

				if (isCur && !current)
					current = { group: g, page: g.pages.filter(cur)[0] };

				const subs = g.pages.length > 1;

				nodes.push(E('li', {}, [
					E('a', {
						'class': `u-snav-i${isCur ? ' active' : ''}`,
						'href': shown[0].url
					}, [ icon(g.icon), E('span', {}, [ g.title ]) ]),
					subs ? E('ul', { 'class': 'u-snav-sub' }, shown.map((p) => E('li', {}, E('a', {
						'class': cur(p) ? 'active' : null,
						'href': p.url
					}, [ p.title ])))) : ''
				]));

				if (SEP_AFTER[g.name] && !q)
					nodes.push(E('li', { 'class': 'u-snav-sep', 'role': 'separator' }));
			});

			if (parentalHit)
				nodes.unshift(parentalHit);
			if (wifiHit)
				nodes.unshift(wifiHit);
			list.replaceChildren(...nodes);
			const empty = byId('u-snav-empty');
			if (empty) empty.textContent = q && !nodes.length ? _('No settings found') : '';
		};

		draw('');
		const active = list.querySelector('a.active');
		if (active && typeof active.scrollIntoView === 'function')
			active.scrollIntoView({ block: 'nearest' });
		query?.addEventListener('input', () => draw(query.value));

		/* Phone (10.6 web at 412 px): no bar above the page; a 48 px menu
		   button in the content's top-left corner opens the navigation as
		   a sheet over the page. */
		const main = byId('maincontent');

		if (main) {
			const crumbs = current ? [ current.group.title ].concat(current.page && current.group.pages.length > 1 ? [ current.page.title ] : []) : [];

			main.insertBefore(E('button', {
				'type': 'button',
				'class': 'u-setbar',
				'aria-label': crumbs.length ? `${_('Settings')} › ${crumbs.join(' › ')}` : _('Settings'),
				'aria-controls': 'u-side',
				'aria-expanded': 'false',
				'click': () => this.setSideOpen(true)
			}, [ icon('menu') ]), main.firstChild);
		}

		list.addEventListener('click', (ev) => {
			if (ev.target.closest('a'))
				this.setSideOpen(false, false);
		});
	},

	/* Native pages in their 11.1 sections, then "Advanced (LuCI)" holding
	   the grouped LuCI pages. */
	nativeNav(groups, native, cur, q, setCur) {
		const path = L.env.dispatchpath || [];
		const hash = typeof location !== 'undefined' ? location.hash : '';
		const hit = (t) => !q || t.toLowerCase().indexOf(q) >= 0;
		const nodes = [];
		const advCur = groups.some((g) => g.pages.some(cur));
		const sections = [ [], [], [], [] ];
		const sep = () => E('li', { 'class': 'u-snav-sep', 'role': 'separator' });
		const row = (p, name, crumb) => {
			let c = cur(p);

			if (name == 'multiwan')
				c = path[1] == 'settings' && path[2] == 'internet' && hash == '#multiwan';
			else if (name == 'internet' && hash == '#multiwan')
				c = false;

			if (c)
				setCur({ group: crumb, page: p });

			return E('li', {}, E('a', { 'class': `u-snav-i${c ? ' active' : ''}`, 'href': p.url, 'aria-current': c ? 'page' : null },
				[ icon(NATIVE_ICON[name] || 'settings'), E('span', {}, [ p.title ]) ]));
		};

		native.forEach((p) => {
			const name = p.key.split('/')[1] || p.key;

			sections[NATIVE_SECTION[name] ?? 1].push(Object.assign({ name }, p));
		});

		if (this.hasMultiwan && native.some((p) => p.key == 'settings/internet'))
			sections[1].push({ name: 'multiwan', key: 'settings/internet', url: L.url('admin/settings/internet') + '#multiwan', title: _('WAN Failover') });

		sections.forEach((sec, i) => {
			const order = NATIVE_ORDER[i] || [];
			sec.sort((a, b) => {
				const ai = order.indexOf(a.name), bi = order.indexOf(b.name);
				return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
			});
			const items = [];

			sec.forEach((p) => {
				const kids = (p.kids || []).filter((k) => hit(k.title) || pageHit(q, p));

				if (p.kids && i == 3)
					return kids.forEach((k) => items.push(row(k, k.name, { title: k.title, pages: [ k ] })));

				if (!p.kids)
					return (pageHit(q, p) || (p.name == 'protection' && hit(_('Ad Blocking'))) ||
						(p.name == 'profiles' && (hit(_('Steering & Roaming')) || hit(_('Band Steering'))))) ? items.push(row(p, p.name, { title: p.title, pages: [ p ] })) : null;

				if (!kids.length)
					return;

				/* a collapsible parent (Policy Engine); searching or one of
				   its pages being open shows its pages */
				const id = `u-snav-${p.name}`;
				let shut = !q && !p.kids.some(cur) && store(`easywrt.snav.${p.name}`) == '1';
				const sub = E('ul', { 'class': 'u-snav-kids', 'id': id, 'hidden': shut ? '' : null },
					kids.map((k) => row(k, k.name, { title: p.title, pages: p.kids })));
				const btn = E('button', { 'type': 'button', 'class': 'u-snav-i u-snav-par', 'aria-expanded': String(!shut), 'aria-controls': id, 'click': () => {
					shut = !shut;
					sub.hidden = shut;
					btn.setAttribute('aria-expanded', String(!shut));
					store(`easywrt.snav.${p.name}`, shut ? '1' : '');
				} }, [ icon(NATIVE_ICON[p.name] || 'list'), E('span', {}, [ p.title ]), icon('chevron-up', 'cx-icon u-snav-chev') ]);

				items.push(E('li', {}, [ btn, sub ]));
			});

			if (!items.length)
				return;

			if (nodes.length)
				nodes.push(sep());

			if (!q && NATIVE_SECTION_TITLES[i])
				nodes.push(E('li', { 'class': 'u-snav-cap' }, [ NATIVE_SECTION_TITLES[i] ]));

			nodes.push(...items);
		});

		const adv = groups.map((g) => {
			const shown = g.pages.filter((p) => pageHit(q, p) || hit(g.title) || hit(_('Advanced (LuCI)')));
			const isCur = g.pages.some(cur);

			if (!shown.length)
				return '';

			if (isCur)
				setCur({ group: { title: `${_('Advanced')} › ${g.title}`, pages: g.pages }, page: g.pages.filter(cur)[0] });

			return E('li', {}, [
				E('a', { 'class': isCur ? 'cur' : null, 'href': shown[0].url }, [ g.title ]),
				shown.length > 1 || shown[0].title != g.title ? E('ul', { 'class': 'u-snav-sub' }, shown.map((p) => E('li', {}, E('a', {
					'class': cur(p) ? 'active' : null, 'href': p.url }, [ p.title ])))) : ''
			]);
		}).filter(Boolean);

		if (adv.length) {
			if (nodes.length && !nodes[nodes.length - 1].classList.contains('u-snav-sep'))
				nodes.push(E('li', { 'class': 'u-snav-sep', 'role': 'separator' }));

			nodes.push(E('li', {}, [
				E('a', { 'class': `u-snav-i${advCur ? ' active' : ''}`, 'href': groups[0].pages[0].url },
					[ icon('layers'), E('span', {}, [ _('Advanced (LuCI)') ]) ]),
				advCur || q ? E('ul', { 'class': 'u-snav-sub u-snav-adv' }, adv) : ''
			]));
		}

		return nodes;
	},

	/* Third menu level and deeper: capsule tabs above the page. */
	/* Walks the raw tree: getChildren() swaps an alias node's children for
	   its target's, which would hide e.g. System Log | Kernel Log. */
	renderTabs(tree, path) {
		let node = tree;

		for (let i = 0; node && i < 3; i++)
			node = node.children?.[path[i]];

		/* native settings sections list their pages in the settings navigation;
		   LG01: the Cortex Logs page has no tab strip (10.6), its System Log
		   and Kernel Log stay reachable from the page's advanced links */
		const events = path[1] == 'status' && path[2] == 'logs' && path[3] == 'events';

		if (node && path.length >= 3 && path[1] != 'settings' && !events)
			this.renderTabMenu(node, path.slice(0, 3).join('/'), 0);
	},

	renderTabMenu(node, url, level) {
		const container = byId('tabmenu');
		const children = ui.menu.getChildren(node);
		const ul = E('ul', { 'class': 'tabs' });
		let activeNode = null;

		if (!container)
			return;

		children.forEach((child) => {
			const isActive = (L.env.dispatchpath[3 + level] == child.name);

			ul.appendChild(E('li', { 'class': `tabmenu-item-${child.name}${isActive ? ' active' : ''}` }, [
				E('a', { 'href': L.url(...url.split('/'), child.name) }, [ _(child.title) ])
			]));

			if (isActive)
				activeNode = child;
		});

		if (!ul.children.length)
			return;

		container.appendChild(ul);
		container.style.display = '';

		if (activeNode)
			this.renderTabMenu(activeNode, `${url}/${activeNode.name}`, level + 1);
	}
});
