'use strict';
'require view';
'require dom';
'require ui';
'require rpc';
'require cortex.set as set';
'require cortex.data as data';
'require poll';
'require cortex.ui as cui';
'require cortex.marks as marks';

const callStatus = rpc.declare({ object: 'easywrt.parental', method: 'status', params: [], expect: {} });
const callReview = rpc.declare({ object: 'easywrt.parental', method: 'review', params: [ 'config', 'enabled', 'caller_ip' ], expect: {} });
const callApply = rpc.declare({ object: 'easywrt.parental', method: 'apply', params: [ 'config', 'enabled', 'confirm', 'fingerprint', 'caller_ip', 'replace_legacy' ], expect: {} });
const callPause = rpc.declare({ object: 'easywrt.parental', method: 'pause', params: [ 'target', 'minutes', 'confirm', 'caller_ip' ], expect: {} });
const callResume = rpc.declare({ object: 'easywrt.parental', method: 'resume', params: [ 'target', 'confirm' ], expect: {} });
const callAllow = rpc.declare({ object: 'easywrt.parental', method: 'allow', params: [ 'target', 'minutes', 'confirm', 'caller_ip' ], expect: {} });

const DAYS = [ 'sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat' ];
const WEEK = [ 'mon', 'tue', 'wed', 'thu', 'fri' ];
const DAY_SHORT = { sun: _('Sun'), mon: _('Mon'), tue: _('Tue'), wed: _('Wed'), thu: _('Thu'), fri: _('Fri'), sat: _('Sat') };

const PRESETS = [
	{ id: 'social', title: _('Social media'), desc: _('Instagram, TikTok, Snapchat, Reddit, Discord and Facebook'), icon: 'users', apps: [ 'instagram', 'tiktok', 'snapchat', 'reddit', 'discord', 'facebook' ] },
	{ id: 'video', title: _('Video'), desc: _('YouTube, Twitch, Netflix and TikTok'), icon: 'video', apps: [ 'youtube', 'twitch', 'netflix', 'tiktok' ] },
	{ id: 'gaming', title: _('Games'), desc: _('Roblox, Steam, Epic Games and Minecraft'), icon: 'gamepad-2', apps: [ 'roblox', 'steam', 'epic_games', 'minecraft' ] },
	{ id: 'shopping', title: _('Shopping'), desc: _('Amazon and eBay'), icon: 'tag', apps: [ 'amazon', 'ebay' ] },
	{ id: 'adult', title: _('Dating apps'), desc: _('Tinder, Grindr, Plenty of Fish and Wizz'), icon: 'ban', apps: [ 'tinder', 'grindr', 'plenty_of_fish', 'wizz' ] }
];

const APP_NAMES = {};
Object.keys((marks && marks.apps) || {}).forEach((name) => {
	const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
	if (id && !APP_NAMES[id]) APP_NAMES[id] = name;
});

function appLabel(id) {
	const key = String(id || '');
	if (APP_NAMES[key]) return APP_NAMES[key];
	const words = key.split(/[-_\s]+/).filter(Boolean);
	return words.length ? words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') : key;
}

const APP_CHOICES = (() => {
	const seen = {}, out = [];
	PRESETS.forEach((p) => p.apps.forEach((a) => { if (!seen[a]) { seen[a] = true; out.push([ a, appLabel(a) ]); } }));
	return out;
})();

const ERROR_TEXT = {
	invalid: _('Some of the details are not valid. Check the form and try again.'),
	exception: _('The router could not finish the change. Nothing was saved.'),
	rollback: _('The change failed and the previous settings were restored.'),
	tx: _('The router was busy and did not save the change. Try again.'),
	verify: _('The new settings did not start correctly. The previous settings were restored.'),
	v2_config: _('The saved settings could not be read. Nothing was changed.'),
	target: _('That person or rule no longer exists. Refresh and try again.'),
	minutes: _('Choose a time between 1 minute and 24 hours.'),
	protected_device: _('This device is protected by another rule and cannot be paused.'),
	config_size: _('There are too many entries to save. Remove something first.'),
	batch_write: _('The router could not save the settings. Nothing was changed.'),
	drift: _('The settings were changed elsewhere. Refresh and try again.'),
	lock: _('Another change is still running. Wait a moment and try again.'),
	offload: _('Turn off flow offloading in Firewall settings first.'),
	stale: _('The settings were changed elsewhere. Refresh and try again.'),
	not_found: _('That item was not found. Refresh and try again.'),
	not_enabled: _('Parental controls are off. Turn them on first.'),
	recovery: _('The saved settings need repair. Refresh and check the message at the top.'),
	snapshot: _('The router could not make a backup before saving. Nothing was changed.'),
	write: _('The router could not save the settings. Nothing was changed.'),
	state: _('The router could not save its state. Try again.'),
	startup: _('The startup script could not be updated. Nothing was changed.'),
	cron: _('The schedule could not be updated. Nothing was changed.'),
	nft_validate: _('The firewall rules are not valid. Nothing was changed.'),
	nft_apply: _('The firewall rules could not be started. The previous rules were restored.'),
	nft_delete: _('The old firewall rules could not be removed. Try again.'),
	nft_missing: _('The firewall is not ready. Try again in a moment.'),
	nft_read: _('The firewall rules could not be read. Try again.'),
	collision: _('A rule name is already in use. Choose another name.'),
	confirm: _('Please confirm the change before saving.'),
	timeout: _('The router took too long to answer. Refresh to see what happened.')
};

const MIGRATION_ERROR_TEXT = {
	network_required: _('An old profile has no valid network.'),
	unknown_network: _('An old profile uses a network that no longer exists.'),
	network_device: _('An old profile uses a network that has no usable interface.'),
	invalid_config: _('The old settings could not be read.'),
	no_profiles: _('The old settings have no profiles to import.'),
	duplicate_network: _('Two old profiles overlap on the same network.'),
	device: _('An old profile has an invalid device address.'),
	invalid: _('The old settings are not valid.'),
	unsupported_option: _('An old setting is not supported.'),
	config_size: _('The old settings are too large to import.')
};

function migrationReason(code) {
	const c = String(code || '');
	if (ERROR_TEXT[c]) return ERROR_TEXT[c];
	if (MIGRATION_ERROR_TEXT[c]) return MIGRATION_ERROR_TEXT[c];
	return _('The old settings could not be imported.');
}

function callerIp() {
	const m = document.querySelector('meta[name="cx-remote"]');
	return m ? m.getAttribute('content') || '' : '';
}

async function routeWritable() {
	if (typeof L != 'undefined' && typeof L.hasViewPermission == 'function' && L.hasViewPermission() === false)
		return false;
	if (typeof set?.canWrite == 'function') return set.canWrite('admin/settings/parental');
	if (typeof ui == 'undefined' || !ui.menu || typeof ui.menu.load != 'function') return true;
	try {
		const tree = await ui.menu.load();
		let node = null;
		const walk = (n, key) => {
			if (!n || typeof n !== 'object' || node) return;
			const p = Array.isArray(n.path) ? n.path.join('/') : n.path;
			if (key === 'parental' || p === 'admin/settings/parental') { node = n; return; }
			const kids = Array.isArray(n.children) ? n.children : Object.values(n.children || {});
			kids.forEach((k, i) => walk(k, Array.isArray(n.children) ? null : Object.keys(n.children || {})[i]));
		};
		walk(tree, null);
		return !!node && node.satisfied !== false && node.readonly !== true;
	} catch {
		return false;
	}
}
const FIREWALL_SETTINGS_URL = 'admin/network/firewall/zones';

function saveError(r) {
	const code = r && (r.error || r.code);
	let text = '', outCode = code || '';
	if (r && (r.rollback === 'failed' || r.rollback === 'unverified'))
		text = _('The change failed and the router could not confirm the previous settings. Check the settings before continuing.');
	else {
		const blocker = r && Array.isArray(r.blockers) ? r.blockers[0] : null;
		const blockerMsg = blocker && (blocker.message || blocker.detail || blocker.reason);
		if (typeof blockerMsg === 'string' && blockerMsg) {
			text = blockerMsg;
			outCode = (blocker.code || blocker.reason) || outCode;
		} else if (!code) text = ERROR_TEXT.exception;
		else {
			const msg = r && (r.message || r.detail);
			text = (typeof msg === 'string' && msg && !ERROR_TEXT[code]) ? msg :
				(ERROR_TEXT[code] || _('Something went wrong. Nothing was changed.'));
		}
	}
	const e = new Error(text);
	e.code = outCode;
	return e;
}

function errorText(r) {
	return saveError(r).message;
}

function errorNode(msg, code) {
	const node = E('span', {}, [ msg || ERROR_TEXT.exception ]);
	if (code === 'offload')
		node.append(' ', E('a', { href: L.url(FIREWALL_SETTINGS_URL) }, [ _('Open Firewall settings') ]));
	return node;
}

function statusChip(t, cls, icon) {
	return E('span', { 'class': 'u-chip' + (cls ? ' ' + cls : '') }, [ icon ? data.icon(icon) : '', t ]);
}

function textOf(n) {
	if (!n) return '';
	if (typeof n === 'string') return n;
	return n.message || n.detail || n.code || '';
}

function toMin(hhmm) {
	const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
	if (!m) return null;
	const h = +m[1], mi = +m[2];
	if (h > 23 || mi > 59) return null;
	return h * 60 + mi;
}

function routerMinute(s) {
	const c = s && s.clock;
	if (!c || c.hour == null) {
		const d = new Date();
		return d.getHours() * 60 + d.getMinutes();
	}
	return c.hour * 60 + c.min;
}

function clockLabel(m) {
	m = ((Math.round(m) % 1440) + 1440) % 1440;
	const h = Math.floor(m / 60), mi = m % 60;
	return (h < 10 ? '0' : '') + h + ':' + (mi < 10 ? '0' : '') + mi;
}

function untilLabel(exp, s) {
	const mins = Math.max(1, Math.ceil((exp - (s.time || Math.floor(Date.now() / 1000))) / 60));
	return clockLabel(routerMinute(s) + mins);
}

function dayList(days) {
	const d = days || [];
	if (d.length === 7) return _('Every day');
	if (d.length === 5 && WEEK.every((x) => d.indexOf(x) >= 0)) return _('Mon to Fri');
	return d.map((x) => DAY_SHORT[x] || x).join(', ');
}

function allDay(r) {
	return r.start === '00:00' && r.end === '23:59';
}

function scheduleText(r) {
	if (r.always) return _('All the time');
	if (allDay(r)) return _('%s, all day').format(dayList(r.days));
	return _('%s, %s to %s').format(dayList(r.days), r.start, r.end);
}

function newId(prefix) {
	return prefix + Math.random().toString(36).slice(2, 8);
}

function cloneModel(s) {
	const m = (s && s.model) || {};
	const copy = (o) => (o && typeof o === 'object') ? JSON.parse(JSON.stringify(o)) : {};
	return {
		schema: 2,
		enabled: s && s.enabled === true,
		people: (m.people || []).map((p) => ({ id: p.id, name: p.name || '', macs: (p.macs || []).slice() })),
		lists: (m.lists || []).map((l) => ({ id: l.id, name: l.name || '', builtin: l.builtin || '', preset: l.preset || '', apps: (l.apps || []).slice(), domains: (l.domains || []).slice() })),
		rules: (m.rules || []).map((r) => ({
			id: r.id, name: r.name || '', who: r.who || 'person', person: r.person || '',
			macs: (r.macs || []).slice(), network: r.network || '', what: r.what || 'internet',
			lists: (r.lists || []).slice(), always: !!r.always, days: (r.days || []).slice(),
			start: r.start || '', end: r.end || '', enabled: r.enabled !== false
		})),
		pauses: copy(m.pauses), allows: copy(m.allows), pause_set: copy(m.pause_set),
		pause_boot: copy(m.pause_boot), pause_uptime: copy(m.pause_uptime)
	};
}

function cleanTarget(cfg, key) {
	[ cfg.pauses, cfg.allows, cfg.pause_set, cfg.pause_boot, cfg.pause_uptime ].forEach((m) => {
		if (m && typeof m === 'object') delete m[key];
	});
}

function normalizeDomain(raw) {
	let s = String(raw || '').trim().toLowerCase();
	s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
	s = s.replace(/^\/\//, '');
	s = s.split(/[\/?#]/)[0];
	s = s.replace(/^www\./, '');
	return s;
}

function validDomain(d) {
	return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(d);
}

return view.extend({
	load() {
		return Promise.all([
			set.useStyles().catch(() => null),
			callStatus().catch(() => null),
			set.leases().catch(() => ({ dhcp_leases: [] })),
			routeWritable().catch(() => false)
		]).then(([ , status, leases, writable ]) => ({ status, leases: (leases && leases.dhcp_leases) || [], writable }));
	},

	render(loaded) {
		const { status: initial, leases, writable } = loaded || {};
		const state = {
			status: initial,
			leases: leases || [],
			writable: writable !== false,
			tab: 'people',
			error: '',
			errorCode: '',
			info: '',
			startFresh: false
		};
		const root = E('div', { 'class': 'u-set ew-parental' });


		const model = () => (state.status && state.status.model) || {};
		const people = () => model().people || [];
		const lists = () => model().lists || [];
		const rules = () => model().rules || [];
		const dns = () => (state.status && state.status.dns) || {};
		const dnsReady = () => {
			const d = dns();
			return d.applied === true && (!d.state || d.state === 'ok' || d.state === 'off');
		};
		const dnsProblem = (fallback) => dns().message || fallback;
		const now = () => (state.status && state.status.time) || Math.floor(Date.now() / 1000);

		const personName = (id) => (people().find((p) => p.id === id) || {}).name || _('Someone');
		const listName = (id) => (lists().find((l) => l.id === id) || {}).name || id;

		function whatPhrase(r) {
			if (r.what === 'internet') return _('the internet');
			const names = (r.lists || []).map(listName);
			return names.length ? names.join(_(' or ')) : _('blocked apps and websites');
		}

		function listLevel(l) {
			const v = (l && (l.builtin || l.preset)) || '';
			return v === 'standard' || v === 'kids' || v === 'strict' ? v : '';
		}

		function ruleLevel(r) {
			if (!r || r.what !== 'lists' || !(r.lists || []).length) return '';
			const levels = r.lists.map((id) => listLevel(lists().find((l) => l.id === id)));
			return levels.every((lv) => lv && lv === levels[0]) ? levels[0] : '';
		}

		function levelLabel(level) {
			if (level === 'kids') return _('family-safe filter (kids level)');
			if (level === 'strict') return _('strict filter (strict level)');
			return _('standard filter (standard level)');
		}

		function ruleNeedsAdguard(r) {
			return !!r && r.what === 'lists';
		}

		function whoPhrase(r) {
			if (r.who === 'network') return _('Everyone');
			if (r.who === 'devices') {
				const known = knownDevices();
				const names = (r.macs || []).map((m) => (known[m] || {}).name || m);
				return names.length ? names.join(', ') : _('Chosen devices');
			}
			return personName(r.person);
		}

		function ruleSentence(r) {
			if (r.who === 'network')
				return _('All internet is blocked for everyone on the network.');
			const who = whoPhrase(r);
			const level = ruleLevel(r);
			if (level) return _('%s uses the %s.').format(who, levelLabel(level));
			return _('%s can\'t use %s.').format(who, whatPhrase(r));
		}

		function ruleActive(r) {
			if (!r || r.enabled === false) return false;
			if (r.always) return true;
			const c = state.status && state.status.clock;
			if (!c || c.wday == null) return false;
			if (allDay(r)) return (r.days || []).indexOf(DAYS[c.wday]) >= 0;
			const t = c.hour * 60 + c.min;
			const st = toMin(r.start), en = toMin(r.end);
			if (st == null || en == null || st === en) return false;
			const days = r.days || [];
			const today = DAYS[c.wday], yest = DAYS[(c.wday + 6) % 7];
			const onToday = days.indexOf(today) >= 0, onYest = days.indexOf(yest) >= 0;
			if (st < en) return onToday && t >= st && t < en;
			return (onToday && t >= st) || (onYest && t < en);
		}

		function ruleRemaining(r) {
			if (!r || r.always || allDay(r)) return null;
			const c = state.status && state.status.clock;
			if (!c || c.wday == null) return null;
			const t = c.hour * 60 + c.min;
			const st = toMin(r.start), en = toMin(r.end);
			if (st == null || en == null || st === en) return null;
			const days = r.days || [];
			const today = DAYS[c.wday], yest = DAYS[(c.wday + 6) % 7];
			if (st < en)
				return (days.indexOf(today) >= 0 && t >= st && t < en) ? en - t : null;
			if (days.indexOf(today) >= 0 && t >= st) return en + 1440 - t;
			if (days.indexOf(yest) >= 0 && t < en) return en - t;
			return null;
		}

		function pauseOf(p) {
			const m = state.status.pauses || {};
			return m['person:' + p.id] != null ? m['person:' + p.id] : m[p.id];
		}

		function allowOf(p) {
			const m = state.status.allows || {};
			return m['person:' + p.id] != null ? m['person:' + p.id] : m[p.id];
		}

		function ruleAppliesToPerson(r, p) {
			if (r.who === 'person') return r.person === p.id;
			if (r.who === 'devices') {
				const macs = (p.macs || []).map((m) => String(m).toLowerCase());
				return (r.macs || []).some((m) => macs.indexOf(String(m).toLowerCase()) >= 0);
			}
			return false;
		}

		function ruleAllowedNow(r, p) {
			if (r.always) return false;
			const s = state.status, t = now();
			if (((s.allows || {})['rule:' + r.id] || 0) > t) return true;
			if (r.who === 'person' && p && r.person === p.id && ((s.allows || {})['person:' + p.id] || 0) > t) return true;
			return false;
		}

		function knownDevices() {
			const map = {};
			(state.leases || []).forEach((l) => {
				const mac = String(l.macaddr || l.mac || '').toLowerCase();
				if (!mac) return;
				map[mac] = { mac: mac, name: l.hostname || l.ipaddr || mac };
			});
			people().forEach((p) => {
				(p.macs || []).forEach((m) => {
					const mac = String(m).toLowerCase();
					if (!map[mac]) map[mac] = { mac: mac, name: mac };
				});
			});
			return map;
		}

		function enforcementProblem() {
			const s = state.status;
			if (!s) return _('the settings could not be loaded.');
			if (s.drift) return _('the settings were changed elsewhere.');
			if (s.runtime && s.runtime.last_error) {
				const code = s.runtime.last_error;
				return ERROR_TEXT[code] || MIGRATION_ERROR_TEXT[code] || _('the last update failed.');
			}
			if (!s.boot) return _('the service is off.');
			if (s.table && (!s.table.exists || !s.table.owned)) return _('the firewall rules are not active.');
			if (s.offload && s.offload.active) return ERROR_TEXT.offload;
			if (!s.checked) return _('the firewall rules have not been confirmed.');
			return '';
		}

		function personChip(p) {
			const s = state.status;
			const t = now();
			if (!s.enabled) return statusChip(_('Off'), 'off');
			const pv = pauseOf(p);
			if (pv && pv > t) return statusChip(_('Paused until %s').format(untilLabel(pv, s)), 'warn', 'pause');
			const av = allowOf(p);
			const allowed = av && av > t;
			const active = rules().filter((r) => ruleAppliesToPerson(r, p) && ruleActive(r) && !ruleAllowedNow(r, p));
			const r = active.find((x) => !ruleNeedsAdguard(x) || dnsReady());
			if (r) {
				const bad = enforcementProblem();
				if (bad) return statusChip(_('Not working: %s').format(bad), 'warn', 'triangle-alert');
				const rem = ruleRemaining(r);
				if (rem == null) return statusChip(_('Blocked now'), 'bad', 'lock');
				const endAt = routerMinute(s) + rem;
				return statusChip(_('Blocked until %s').format(clockLabel(endAt)), 'bad', 'lock');
			}
			if (active.length) return statusChip(_('Not working: %s').format(dnsProblem(_('needs AdGuard Home'))), 'warn', 'triangle-alert');
			const netRule = rules().find((x) => x.who === 'network' && ruleActive(x) && !ruleAllowedNow(x, p));
			if (netRule) {
				const bad = enforcementProblem();
				if (bad) return statusChip(_('Not working: %s').format(bad), 'warn', 'triangle-alert');
				return statusChip(_('Network rule active'), 'off');
			}
			if (allowed) return statusChip(_('Allowed until %s').format(untilLabel(av, s)), 'ok', 'play');
			const next = rules().find((x) => x.enabled !== false && ruleAppliesToPerson(x, p) && !x.always);
			if (next) return statusChip(_('Free · %s starts at %s').format(next.name || _('a rule'), next.start), 'off');
			return statusChip(_('Free'), 'off');
		}

		function ruleChip(r) {
			const s = state.status;
			if (!s.enabled) return statusChip(_('Off'), 'off');
			const t = now();
			const pause = (s.pauses || {})['rule:' + r.id];
			if (pause && pause > t) return statusChip(_('Paused'), 'warn', 'pause');
			if (!r.enabled) return statusChip(_('Off'), 'off');
			if (ruleNeedsAdguard(r) && !dnsReady())
				return statusChip(_('Not working: %s').format(dnsProblem(_('needs AdGuard Home'))), 'warn', 'triangle-alert');
			let allow = (s.allows || {})['rule:' + r.id];
			if (!allow && r.who === 'person' && !r.always) allow = (s.allows || {})['person:' + r.person];
			if (!r.always && allow && allow > t) return statusChip(_('Allowed until %s').format(untilLabel(allow, s)), 'ok', 'play');
			if (ruleActive(r)) {
				const bad = enforcementProblem();
				if (bad) return statusChip(_('Not working: %s').format(bad), 'warn', 'triangle-alert');
				const rem = ruleRemaining(r);
				if (rem == null) return statusChip(_('Blocking now'), 'bad', 'lock');
				return statusChip(_('Blocking until %s').format(clockLabel(routerMinute(s) + rem)), 'bad', 'lock');
			}
			if (!r.always && r.start) return statusChip(_('Next %s').format(r.start), 'off');
			return statusChip(_('Ready'), 'off');
		}

		function topStatus() {
			const s = state.status;
			if (!s) return _('Could not load the settings.');
			if (!people().length && !rules().length) return s.enabled ? _('On — add a person to begin.') : _('Off — add a person to begin.');
			if (!s.enabled) return _('Off — nothing is blocked.');
			const t = now();
			for (let i = 0; i < people().length; i++) {
				const p = people()[i], pv = pauseOf(p);
				if (pv && pv > t) return _('%s is paused until %s.').format(p.name, untilLabel(pv, s));
			}
			let failing = '';
			for (let i = 0; i < people().length; i++) {
				const p = people()[i];
				const active = rules().filter((r) => ruleAppliesToPerson(r, p) && ruleActive(r) && !ruleAllowedNow(r, p));
				const working = active.find((r) => !ruleNeedsAdguard(r) || dnsReady());
				if (working) {
					const bad = enforcementProblem();
					if (bad) return _('%s is not blocked: %s').format(p.name, bad);
					const what = working.what === 'internet' ? _('internet') : whatPhrase(working);
					return working.name ? _('%s: %s blocked by the rule %s.').format(p.name, what, working.name) :
						_('%s: %s blocked by a rule.').format(p.name, what);
				}
				if (active.length && !failing) failing = p.name;
			}
			if (failing) {
				let why = dnsProblem(_('a rule needs AdGuard Home.'));
				if (!/[.!?]$/.test(why)) why += '.';
				return _('%s is not blocked: %s').format(failing, why);
			}
			const netRule = rules().find((r) => r.who === 'network' && ruleActive(r) && !ruleAllowedNow(r, null));
			if (netRule) {
				const bad = enforcementProblem();
				if (bad) return _('Network rule is not working: %s').format(bad);
				return _('Network rule active: %s.').format(netRule.name || _('a rule'));
			}
			return _('Everything is allowed right now.');
		}

		function showError(msg, code) {
			state.error = msg || '';
			state.errorCode = code || '';
			state.info = '';
			paint();
		}

		async function saveConfig(config, enabled, opts) {
			const opts2 = opts || {};
			let r;
			try {
				r = await callReview(config, enabled === true, callerIp());
			} catch {
				throw new Error(errorText(null));
			}
			if (!r || r.ok !== true) throw saveError(r);
			const notes = []
				.concat(r.notices || [], r.warnings || [], r.blockers || [])
				.map(textOf).filter(Boolean);
			if (notes.length) {
				const ok = await confirmModal(_('Check before saving'), notes, _('Save anyway'));
				if (!ok) return false;
			}
			let res;
			try {
				res = await callApply(config, enabled === true, true, r.fingerprint, callerIp(), state.startFresh === true);
			} catch {
				throw new Error(errorText(null));
			}
			if (!res || res.ok !== true) throw saveError(res);
			state.status = res;
			state.startFresh = false;
			state.error = '';
			state.errorCode = '';
			state.info = opts2.info || '';
			return true;
		}

		function confirmModal(title, lines, okLabel) {
			return new Promise((resolve) => {
				let done = false;
				const finish = (v) => {
					if (done) return;
					done = true;
					ui.hideModal();
					resolve(v);
				};
				const body = E('div', { 'class': 'ew-parental-modal' }, [
					E('div', { 'class': 'ew-parental-modal-body' }, lines.map((t) => E('p', {}, [ t ]))),
					E('div', { 'class': 'ew-parental-modal-actions' }, [
						E('button', { 'type': 'button', 'class': 'btn', 'click': () => finish(false) }, [ _('Cancel') ]),
						E('button', { 'type': 'button', 'class': 'btn primary', 'click': () => finish(true) }, [ okLabel || _('Continue') ])
					])
				]);
				set.openModal(title, body, 'ew-parental-confirm-dialog', () => finish(false));
			});
		}

		function pauseModal(p, mode) {
			const s = state.status;
			const isPause = mode === 'pause';
			const title = isPause ? _('Pause %s').format(p.name) : _('Allow %s').format(p.name);
			const choices = [
				[ '30', _('30 minutes') ],
				[ '60', _('1 hour') ],
				[ '120', _('2 hours') ],
				[ '240', _('4 hours') ]
			];
			if (!isPause) choices.push([ '480', _('8 hours') ]);
			if (isPause) {
				let best = null;
				rules().forEach((r) => {
					if (r.who === 'person' && r.person === p.id) {
						const rem = ruleRemaining(r);
						if (rem != null && rem > 0 && rem <= 1440 && (best == null || rem < best)) best = rem;
					}
				});
				if (best != null && choices.every((c) => +c[0] !== Math.max(1, Math.round(best))))
					choices.push([ String(Math.max(1, Math.round(best))), _('Until the current block ends (%s)').format(clockLabel(routerMinute(s) + Math.round(best))) ]);
			}
			return new Promise((resolve) => {
				let done = false;
				const finish = (v) => {
					if (done) return;
					done = true;
					ui.hideModal();
					resolve(v);
				};
				const err = E('div', { 'class': 'ew-parental-formerr', 'role': 'alert' });
				const f = new set.Form();
				f.select('minutes', _('For how long'), '60', choices, { validate: (v) => (+v >= 1 && +v <= 1440) ? null : _('Choose a time between 1 minute and 24 hours.') });
				let pv = null;
				if (isPause) pv = _('All internet stops for %s\'s devices right away, even outside a schedule.').format(p.name);
				else if ((pauseOf(p) || 0) > now())
					pv = _('%s is paused right now. Allow skips schedules only; Resume ends the pause.').format(p.name);
				else
					pv = _('%s\'s scheduled rules are skipped for a while. Always-on rules stay on.').format(p.name);
				const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': () => finish(null) }, [ _('Cancel') ]);
				const ok = E('button', { 'type': 'button', 'class': 'btn primary', 'click': async () => {
					if (!f.validate()) return;
					const minutes = +f.values().minutes;
					ok.disabled = true; cancel.disabled = true;
					err.textContent = '';
					try {
						const res = isPause
							? await callPause('person:' + p.id, minutes, true, callerIp())
							: await callAllow('person:' + p.id, minutes, true, callerIp());
						if (!res || res.ok !== true) throw saveError(res);
						state.status = res;
						state.error = '';
						state.errorCode = '';
						state.info = '';
						finish(true);
						paint();
					} catch (e) {
						err.replaceChildren(errorNode(e && e.message, e && e.code));
						ok.disabled = false; cancel.disabled = false;
					}
				} }, [ isPause ? _('Pause now') : _('Allow now') ]);
				const body = E('div', { 'class': 'ew-parental-modal ew-parental-pause-dialog' }, [
					E('p', {}, [ pv ]),
					f.node,
					err,
					E('div', { 'class': 'ew-parental-modal-actions' }, [ cancel, ok ])
				]);
				set.openModal(title, body, 'ew-parental-pause-dialog', () => finish(null));
			});
		}

		async function resumeTarget(target) {
			try {
				const res = await callResume(target, true);
				if (!res || res.ok !== true) throw saveError(res);
				state.status = res;
				state.error = '';
				state.errorCode = '';
				state.info = '';
				paint();
			} catch (e) {
				showError(e.message || errorText(null), e.code);
			}
		}

		function resumePerson(p) {
			return resumeTarget('person:' + p.id);
		}

		function resumeRule(r) {
			return resumeTarget('rule:' + r.id);
		}

		function devicePicker(initial, opts) {
			const o = opts || {};
			const known = {};
			(state.leases || []).forEach((l) => {
				const mac = String(l.macaddr || l.mac || '').toLowerCase();
				if (mac) known[mac] = { mac: mac, name: l.hostname || l.ipaddr || mac };
			});
			people().forEach((p) => (p.macs || []).forEach((m) => {
				const mac = String(m).toLowerCase();
				if (!known[mac]) known[mac] = { mac: mac, name: mac };
			}));
			(initial || []).forEach((m) => {
				const mac = String(m).toLowerCase();
				if (!known[mac]) known[mac] = { mac: mac, name: mac };
			});
			const selected = {};
			(initial || []).forEach((m) => { selected[String(m).toLowerCase()] = true; });
			const owners = {};
			if (o.ownerOf) {
				people().forEach((p) => (p.macs || []).forEach((m) => {
					owners[String(m).toLowerCase()] = { id: p.id, name: p.name, count: (p.macs || []).length };
				}));
			}
			const list = E('div', { 'class': 'ew-parental-picker' });
			const note = E('div', { 'class': 'ew-parental-move' });
			const manualErr = E('div', { 'class': 'ew-parental-formerr', 'role': 'alert' });
			const onChange = o.onChange || (() => {});
			let manualInput = null;

			function updateNote() {
				const moving = [];
				Object.keys(selected).forEach((mac) => {
					const own = owners[mac];
					if (selected[mac] && own && own.id !== o.selfId && moving.indexOf(own.name) < 0) moving.push(own.name);
				});
				note.textContent = moving.length ? _('Moving from %s.').format(moving.join(', ')) : '';
			}

			function render() {
				dom.content(list, Object.keys(known).sort().map((mac) => {
					const d = known[mac];
					const own = owners[mac];
					const foreign = own && own.id !== o.selfId;
					const blocked = foreign && own.count <= 1;
					const cb = E('input', {
						'type': 'checkbox', 'checked': selected[mac] ? '' : null, 'disabled': blocked ? '' : null,
						'change': (ev) => {
							selected[mac] = ev.target.checked;
							if (!ev.target.checked) delete selected[mac];
							updateNote();
							onChange();
						}
					});
					const sub = blocked
						? _('Only device for %s — add another device there first.').format(own.name)
						: (foreign ? _('Belongs to %s — moving from them.').format(own.name) : mac);
					return E('label', { 'class': 'ew-parental-device' + (blocked ? ' u-fdis' : '') }, [
						cb, data.icon('d-generic', 'cx-icon u-glyph'),
						E('span', { 'class': 'ew-parental-device-txt' }, [ E('strong', {}, [ d.name ]), E('small', {}, [ sub ]) ])
					]);
				}));
				if (manualInput) list.appendChild(manualInput);
				updateNote();
			}

			const box = E('div', { 'class': 'ew-parental-picker-wrap' }, [ list, note, manualErr ]);
			if (o.allowManual) {
				manualInput = E('div', { 'class': 'ew-parental-manual' }, [
					E('input', { 'type': 'text', 'class': 'u-input', 'placeholder': 'aa:bb:cc:dd:ee:ff', 'aria-label': _('MAC address'), 'spellcheck': 'false', 'autocapitalize': 'off' }),
					E('button', { 'type': 'button', 'class': 'btn sm', 'click': () => {
						const inp = manualInput.querySelector('input');
						const mac = String(inp.value || '').trim().toLowerCase();
						if (!data.MAC.test(mac)) { manualErr.textContent = _('Enter a MAC address like aa:bb:cc:dd:ee:ff.'); return; }
						manualErr.textContent = '';
						if (!known[mac]) known[mac] = { mac: mac, name: mac };
						selected[mac] = true;
						inp.value = '';
						render();
						onChange();
					} }, [ _('Add by hand') ])
				]);
				manualInput.querySelector('input').addEventListener('keydown', (ev) => {
					if (ev.key === 'Enter') { ev.preventDefault(); manualInput.querySelector('button').click(); }
				});
			}
			render();
			return {
				node: box,
				get: () => Object.keys(known).filter((m) => selected[m]),
				validate: () => Object.keys(selected).length ? null : _('Pick at least one device.')
			};
		}

		function openPersonDrawer(person) {
			const editing = person || null;
			const draft = editing
				? { id: editing.id, name: editing.name || '', macs: (editing.macs || []).slice() }
				: { id: newId('p'), name: '', macs: [] };
			let closeDrawer = null;
			let busy = false;
			const err = E('div', { 'class': 'ew-parental-formerr', 'role': 'alert' });
			const f = new set.Form();
			f.input('name', _('Name'), draft.name, {
				placeholder: _('For example, Ram'),
				validate: (v) => {
					v = String(v || '').trim();
					if (!v) return _('Enter a name.');
					if (v.length > 64) return _('Use 64 characters or fewer.');
					return null;
				}
			});
			const picker = devicePicker(draft.macs, {
				allowManual: true,
				ownerOf: true,
				selfId: editing ? editing.id : null,
				onChange: () => f.changed()
			});
			f.add({ key: 'macs', label: _('Devices'), ctl: picker.node, get: picker.get, validate: picker.validate }, _('Devices'));
			const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': () => closeDrawer && closeDrawer() }, [ _('Cancel') ]);
			const save = E('button', { 'type': 'button', 'class': 'btn primary', 'click': async () => {
				if (busy) return;
				if (!f.validate()) return;
				const vals = f.values();
				const name = String(vals.name || '').trim();
				const macs = (vals.macs || []).map((m) => String(m).toLowerCase());
				const config = cloneModel(state.status);
				const old = config.people.find((p) => p.id === draft.id);
				for (let i = 0; i < macs.length; i++) {
					const mac = macs[i];
					for (let j = 0; j < config.people.length; j++) {
						const other = config.people[j];
						if (other.id === draft.id) continue;
						const idx = other.macs.indexOf(mac);
						if (idx >= 0) {
							if (other.macs.length <= 1) {
								err.textContent = _('Moving this device would leave %s with no devices. Add another device to %s first.').format(other.name, other.name);
								return;
							}
							other.macs.splice(idx, 1);
						}
					}
				}
				if (old) { old.name = name; old.macs = macs; }
				else config.people.push({ id: draft.id, name: name, macs: macs });
				const enable = config.enabled || (!old && config.people.length === 1);
				config.enabled = enable;
				busy = true; save.disabled = true; cancel.disabled = true; err.textContent = '';
				try {
					const ok = await saveConfig(config, enable);
					if (!ok) { busy = false; save.disabled = false; cancel.disabled = false; return; }
					busy = false;
					if (closeDrawer) closeDrawer();
					paint();
				} catch (e) {
					busy = false; save.disabled = false; cancel.disabled = false;
					err.replaceChildren(errorNode(e && e.message, e && e.code));
				}
			} }, [ _('Save person') ]);

			const title = editing ? _('Edit person') : _('Add a person');
			const body = E('div', { 'class': 'ew-parental-drawer' }, [
				E('p', { 'class': 'ew-parental-lead' }, [ _('Each device belongs to one person. Tick the devices that belong to %s.').format(editing ? editing.name : _('this person')) ]),
				f.node,
				err,
				E('div', { 'class': 'ew-parental-drawer-foot' }, [
					E('div', { 'class': 'ew-parental-drawer-foot-l' }, [
						editing && state.writable ? E('button', { 'type': 'button', 'class': 'btn ew-parental-danger', 'click': async () => {
							if (busy) return;
							const ok = await confirmModal(_('Remove %s?').format(editing.name), [
								_('Their devices become free to add to someone else.'),
								_('Any rules for %s are deleted too.').format(editing.name)
							], _('Remove person'));
							if (!ok) return;
							const config = cloneModel(state.status);
							config.people = config.people.filter((p) => p.id !== editing.id);
							const removed = config.rules.filter((r) => r.who === 'person' && r.person === editing.id).map((r) => r.id);
							config.rules = config.rules.filter((r) => !(r.who === 'person' && r.person === editing.id));
							cleanTarget(config, 'person:' + editing.id);
							removed.forEach((id) => cleanTarget(config, 'rule:' + id));
							busy = true; save.disabled = true; cancel.disabled = true; err.textContent = '';
							try {
								const done = await saveConfig(config, config.enabled);
								if (!done) { busy = false; save.disabled = false; cancel.disabled = false; return; }
								busy = false;
								if (closeDrawer) closeDrawer();
								paint();
							} catch (e) {
								busy = false; save.disabled = false; cancel.disabled = false;
								err.replaceChildren(errorNode(e && e.message, e && e.code));
							}
						} }, [ _('Remove person') ]) : ''
					]),
					E('div', { 'class': 'ew-parental-drawer-foot-r' }, [ cancel, state.writable ? save : '' ])
				])
			]);
			cui.drawer(title, (close) => {
				closeDrawer = close;
				return body;
			}, () => {});
		}

		function openListDrawer(list, onSaved) {
			const editing = list || null;
			const draft = editing
				? { id: editing.id, name: editing.name || '', preset: editing.preset || 'social', apps: (editing.apps || []).slice(), domains: (editing.domains || []).slice() }
				: { id: newId('l'), name: '', preset: 'social', apps: (PRESETS[0].apps || []).slice(), domains: [] };
			if (!PRESETS.some((p) => p.id === draft.preset)) draft.preset = PRESETS[0].id;
			let closeDrawer = null;
			let busy = false;
			const err = E('div', { 'class': 'ew-parental-formerr', 'role': 'alert' });
			const domainErr = E('div', { 'class': 'ew-parental-formerr', 'role': 'alert' });
			const appsBox = E('div', { 'class': 'ew-parental-apps' });
			const chips = E('div', { 'class': 'ew-parental-domains' });
			const domInput = E('input', { 'type': 'text', 'class': 'u-input', 'placeholder': 'example.com', 'aria-label': _('Website or link'), 'spellcheck': 'false', 'autocapitalize': 'off' });

			function renderApps() {
				dom.content(appsBox, APP_CHOICES.map(([ id, label ]) => {
					const cb = E('input', { 'type': 'checkbox', 'checked': draft.apps.indexOf(id) >= 0 ? '' : null, 'change': (ev) => {
						if (ev.target.checked) { if (draft.apps.indexOf(id) < 0) draft.apps.push(id); }
						else draft.apps = draft.apps.filter((a) => a !== id);
						f.changed();
					} });
					return E('label', { 'class': 'ew-parental-app' }, [ cb, E('span', {}, [ label ]) ]);
				}));
			}

			function renderDomains() {
				if (!draft.domains.length) {
					dom.content(chips, [ E('span', { 'class': 'u-muted' }, [ _('No websites yet.') ]) ]);
					return;
				}
				dom.content(chips, draft.domains.map((d) => E('span', { 'class': 'u-chip ew-parental-chip' }, [
					E('span', {}, [ d ]),
					E('button', { 'type': 'button', 'class': 'ew-parental-chip-x', 'aria-label': _('Remove %s').format(d), 'click': () => {
						draft.domains = draft.domains.filter((x) => x !== d);
						renderDomains();
						f.changed();
					} }, [ data.icon('x') ])
				])));
			}

			function addDomain() {
				const d = normalizeDomain(domInput.value);
				if (!d) { domainErr.textContent = _('Type a website or a link.'); return; }
				if (!validDomain(d)) { domainErr.textContent = _('That does not look like a website. Try example.com.'); return; }
				domainErr.textContent = '';
				if (draft.domains.indexOf(d) < 0) draft.domains.push(d);
				domInput.value = '';
				renderDomains();
				f.changed();
			}

			let lastPreset = draft.preset;
			const f = new set.Form(() => {
				const p = f.values().preset;
				if (p && p !== lastPreset) {
					lastPreset = p;
					const preset = PRESETS.find((x) => x.id === p) || PRESETS[0];
					draft.preset = p;
					draft.apps = (preset.apps || []).slice();
					renderApps();
				}
			});
			f.input('name', _('List name'), draft.name, {
				placeholder: _('For example, Games after school'),
				validate: (v) => {
					v = String(v || '').trim();
					if (!v) return _('Enter a name for the list.');
					if (v.length > 64) return _('Use 64 characters or fewer.');
					return null;
				}
			});
			f.cards('preset', _('Start from a preset'), draft.preset, PRESETS.map((p) => [ p.id, p.title, p.desc, p.icon ]));
			f.add({ key: 'apps', label: _('Apps'), ctl: appsBox, get: () => draft.apps.slice() }, _('Apps'));
			f.add({
				key: 'domains', label: _('Websites'),
				ctl: E('div', {}, [
					E('div', { 'class': 'ew-parental-domain-add' }, [ domInput, E('button', { 'type': 'button', 'class': 'btn sm', 'click': addDomain }, [ _('Add website') ]) ]),
					domainErr, chips
				]),
				get: () => draft.domains.slice()
			}, _('Websites'));
			domInput.addEventListener('keydown', (ev) => {
				if (ev.key === 'Enter') { ev.preventDefault(); addDomain(); }
			});
			renderApps();
			renderDomains();

			const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': () => closeDrawer && closeDrawer() }, [ _('Cancel') ]);
			const save = E('button', { 'type': 'button', 'class': 'btn primary', 'click': async () => {
				if (busy) return;
				if (!f.validate()) return;
				const vals = f.values();
				const config = cloneModel(state.status);
				const item = { id: draft.id, name: String(vals.name || '').trim(), builtin: '', preset: draft.preset, apps: draft.apps.slice(), domains: draft.domains.slice() };
				const idx = config.lists.findIndex((l) => l.id === draft.id);
				if (idx >= 0) config.lists[idx] = item;
				else config.lists.push(item);
				busy = true; save.disabled = true; cancel.disabled = true; err.textContent = '';
				try {
					const ok = await saveConfig(config, config.enabled);
					if (!ok) { busy = false; save.disabled = false; cancel.disabled = false; return; }
					busy = false;
					if (closeDrawer) closeDrawer();
					paint();
					if (onSaved) onSaved(draft.id);
				} catch (e) {
					busy = false; save.disabled = false; cancel.disabled = false;
					err.replaceChildren(errorNode(e && e.message, e && e.code));
				}
			} }, [ _('Save list') ]);

			const usedBy = () => rules().filter((r) => (r.lists || []).indexOf(draft.id) >= 0).map((r) => r.id);
			const title = editing ? _('Edit block list') : _('Make a block list');
			const body = E('div', { 'class': 'ew-parental-drawer' }, [
				E('p', { 'class': 'ew-parental-lead' }, [ _('Pick a preset to start, then add or remove apps and websites.') ]),
				f.node,
				err,
				E('div', { 'class': 'ew-parental-drawer-foot' }, [
					E('div', { 'class': 'ew-parental-drawer-foot-l' }, [
						editing && state.writable ? E('button', { 'type': 'button', 'class': 'btn ew-parental-danger', 'click': async () => {
							if (busy) return;
							const used = usedBy();
							const lines = used.length
								? [ _('This list is used by %d rule(s). Those rules will be deleted too.').format(used.length) ]
								: [ _('The list and its apps and websites will be removed.') ];
							const ok = await confirmModal(_('Delete %s?').format(editing.name), lines, _('Delete list'));
							if (!ok) return;
							const config = cloneModel(state.status);
							config.lists = config.lists.filter((l) => l.id !== editing.id);
							const removed = config.rules.filter((r) => (r.lists || []).indexOf(editing.id) >= 0).map((r) => r.id);
							config.rules = config.rules.filter((r) => (r.lists || []).indexOf(editing.id) < 0);
							removed.forEach((id) => cleanTarget(config, 'rule:' + id));
							busy = true; save.disabled = true; cancel.disabled = true; err.textContent = '';
							try {
								const done = await saveConfig(config, config.enabled);
								if (!done) { busy = false; save.disabled = false; cancel.disabled = false; return; }
								busy = false;
								if (closeDrawer) closeDrawer();
								paint();
							} catch (e) {
								busy = false; save.disabled = false; cancel.disabled = false;
								err.replaceChildren(errorNode(e && e.message, e && e.code));
							}
						} }, [ _('Delete list') ]) : ''
					]),
					E('div', { 'class': 'ew-parental-drawer-foot-r' }, [ cancel, state.writable ? save : '' ])
				])
			]);
			cui.drawer(title, (close) => {
				closeDrawer = close;
				return body;
			}, () => {});
		}

		function openRuleDrawer(rule, startStep) {
			const editing = rule || null;
			const savedWho = editing ? editing.who : '';
			const savedNetwork = editing ? (editing.network || '') : '';
			const draft = editing ? JSON.parse(JSON.stringify(editing)) : {
				id: newId('r'), name: '', who: people().length ? 'person' : (Object.keys(knownDevices()).length ? 'devices' : 'network'),
				person: (people()[0] || {}).id || '', macs: [], network: ((state.status.networks || [])[0] || {}).name || '',
				what: 'internet', lists: [], always: true, days: [ 'mon', 'tue', 'wed', 'thu', 'fri' ], start: '21:00', end: '07:00', enabled: true
			};
			if (!draft.who) draft.who = 'person';
			if (!draft.what) draft.what = 'internet';
			if (!draft.days || !draft.days.length) draft.days = [ 'mon', 'tue', 'wed', 'thu', 'fri' ];
			if (!draft.start) draft.start = '21:00';
			if (!draft.end) draft.end = '07:00';
			let step = startStep || 1;
			let closeDrawer = null;
			let busy = false;
			const err = E('div', { 'class': 'ew-parental-formerr', 'role': 'alert' });
			const body = E('div', { 'class': 'ew-parental-drawer' });

			function listChoices() {
				const builtin = lists().filter((l) => l.builtin);
				const own = lists().filter((l) => !l.builtin);
				return { builtin: builtin, own: own };
			}

			function stepWho() {
				const f = new set.Form(() => {
					const v = f.values().who;
					if (v && v !== draft.who) { draft.who = v; renderStep(); }
				});
				const devs = Object.keys(knownDevices()).length;
				const net = (state.status.networks || [])[0];
				const choices = [
					[ 'person', _('A person'), _('Everything that belongs to them'), 'circle-user-round', !people().length ],
					[ 'devices', _('Chosen devices'), _('Only the devices you pick'), 'monitor-smartphone', !devs ],
					[ 'network', _('Whole network'), _('All internet, for everyone'), 'globe', !net ]
				];
				f.cards('who', _('Who is this rule for?'), draft.who, choices);
				if (draft.who === 'person') {
					if (!people().length)
						f.text(_('People'), E('p', { 'class': 'u-muted' }, [ _('Add a person first, then make a rule for them.') ]));
					else
						f.select('person', _('Person'), draft.person || people()[0].id, people().map((p) => [ p.id, p.name ]), {
							validate: (v) => v ? null : _('Choose a person.')
						});
				}
				else if (draft.who === 'devices') {
					const picker = devicePicker(draft.macs, { onChange: () => f.changed() });
					f.add({ key: 'macs', label: _('Devices'), ctl: picker.node, get: picker.get, validate: picker.validate }, _('Devices'));
				}
				else if (draft.who === 'network') {
					const nets = state.status.networks || [];
					f.select('network', _('Network'), draft.network || (nets[0] || {}).name || '', nets.map((n) => [ n.name, n.device ? '%s (%s)'.format(n.name, n.device) : n.name ]), {
						validate: (v) => v ? null : _('Choose a network.')
					});
				}
				return f;
			}

			function stepWhat() {
				const f = new set.Form(() => {
					const v = draft.who === 'network' ? 'internet' : f.values().what;
					if (v && v !== draft.what) { draft.what = v; renderStep(); }
				});
				const available = dns().available === true;
				const listsDisabled = draft.who === 'network' || (!available && draft.what !== 'lists');
				const choices = [
					[ 'internet', _('All internet'), _('Blocks every connection, including apps that ignore DNS.'), 'wifi-off' ],
					[ 'lists', _('Block lists'), _('Blocks apps and websites through AdGuard Home.'), 'list', listsDisabled ]
				];
				f.cards('what', _('What should be blocked?'), draft.who === 'network' ? 'internet' : draft.what, choices);
				if (draft.who === 'network') {
					f.text(_('Note'), E('p', { 'class': 'u-muted' }, [ _('A whole-network rule always blocks all internet. It never uses block lists.') ]));
				}
				else {
					if (!available) {
						f.text(_('Note'), E('p', { 'class': 'ew-parental-inline-note' }, [
							_('Block lists need AdGuard Home with DNS filtering on this router. If it is not set up, only All internet works. '),
							E('a', { 'href': L.url('admin/settings/protection') }, [ _('Open Protection') ])
						]));
					}
					if (draft.what !== 'lists') return f;
					const all = listChoices();
					const allLists = all.builtin.concat(all.own);
					if (!allLists.length) {
						f.text(_('Your lists'), E('div', {}, [
							E('p', { 'class': 'u-muted' }, [ _('No block lists yet.') ]),
							E('button', { 'type': 'button', 'class': 'btn sm', 'click': () => {
								if (f) copyStep(2, f.values(), false);
								openListDrawer(null, (id) => {
									if (draft.lists.indexOf(id) < 0) draft.lists.push(id);
									openRuleDrawer(draft, 2);
								});
							} }, [ _('Make a block list') ])
						]));
					}
					else {
						const choices2 = allLists.map((l) => [ l.id, l.name ]);
						f.multi('lists', _('Block lists'), draft.lists.filter((id) => allLists.some((l) => l.id === id)), choices2, {
							validate: (v) => (v && v.length) ? null : _('Pick at least one block list.')
						});
						f.text(_('Need another list?'), E('div', {}, [
							E('button', { 'type': 'button', 'class': 'btn sm', 'click': () => {
								if (f) copyStep(2, f.values(), false);
								openListDrawer(null, (id) => {
									if (draft.lists.indexOf(id) < 0) draft.lists.push(id);
									openRuleDrawer(draft, 2);
								});
							} }, [ _('Make a block list') ])
						]));
					}
				}
				return f;
			}

			function stepWhen() {
				const f = new set.Form(() => {
					const v = f.values().always === 'always';
					if (v !== draft.always) { draft.always = v; renderStep(); }
				});
				f.cards('always', _('When?'), draft.always ? 'always' : 'schedule', [
					[ 'always', _('All the time'), _('Stays on until you turn the rule off.'), 'clock' ],
					[ 'schedule', _('On a schedule'), _('Choose days and times.'), 'calendar-days' ]
				]);
				if (!draft.always) {
					const daysBox = E('div', { 'class': 'ew-parental-days', 'role': 'group', 'aria-label': _('Days') });
					const renderDays = () => {
						dom.content(daysBox, DAYS.slice(1).concat([ 'sun' ]).map((d) => {
							const on = draft.days.indexOf(d) >= 0;
							return E('button', {
								'type': 'button', 'class': 'ew-parental-day' + (on ? ' on' : ''), 'aria-pressed': String(on),
								'click': () => {
									if (draft.days.indexOf(d) >= 0) draft.days = draft.days.filter((x) => x !== d);
									else draft.days.push(d);
									renderDays();
									f.changed();
								}
							}, [ DAY_SHORT[d] ]);
						}));
					};
					renderDays();
					f.add({ key: 'days', label: _('Days'), ctl: daysBox, get: () => draft.days.slice(), validate: (v) => (v && v.length) ? null : _('Pick at least one day.') }, _('Days'));
					f.input('start', _('Starts'), draft.start, { type: 'time', validate: (v) => toMin(v) != null ? null : _('Enter a start time.') });
					f.input('end', _('Ends'), draft.end, { type: 'time', validate: (v) => toMin(v) != null ? null : _('Enter an end time.') });
					f.input('name', _('Name this time (optional)'), draft.name || '', {
						placeholder: _('For example, school nights'),
						validate: (v) => (String(v || '').trim().length <= 64) ? null : _('Use 64 characters or fewer.')
					});
				}
				return f;
			}

			function stepSummary() {
				const rows = [
					[ _('Who'), whoPhrase(draft) ],
					[ _('What'), draft.who === 'network' ? _('All internet') : (draft.what === 'internet' ? _('All internet') : (ruleLevel(draft) ? levelLabel(ruleLevel(draft)) : whatPhrase(draft))) ],
					[ _('When'), scheduleText(draft) ]
				];
				return E('div', { 'class': 'ew-parental-summary' }, [
					E('p', { 'class': 'ew-parental-sentence' }, [ ruleSentence(draft) ]),
					E('dl', { 'class': 'ew-parental-summary-list' }, rows.flatMap(([ k, v ]) => [ E('dt', {}, [ k ]), E('dd', {}, [ v ]) ]))
				]);
			}

			function copyStep(stepNo, vals, checkTimes) {
				if (stepNo === 1) {
					draft.who = vals.who;
					if (draft.who === 'person') {
						draft.person = vals.person || (people()[0] || {}).id || '';
						draft.macs = []; draft.network = '';
					}
					else if (draft.who === 'devices') {
						draft.macs = (vals.macs || []).slice();
						draft.person = ''; draft.network = savedWho === 'devices' ? savedNetwork : '';
					}
					else {
						draft.network = vals.network || ((state.status.networks || [])[0] || {}).name || '';
						draft.person = ''; draft.macs = [];
						draft.what = 'internet'; draft.lists = [];
					}
				}
				else if (stepNo === 2) {
					draft.what = draft.who === 'network' ? 'internet' : vals.what;
					draft.lists = draft.what === 'lists' ? (vals.lists || []).slice() : [];
				}
				else if (stepNo === 3) {
					draft.always = vals.always === 'always';
					if (!draft.always) {
						draft.days = (vals.days || []).slice();
						draft.start = vals.start || '';
						draft.end = vals.end || '';
						if (checkTimes && toMin(draft.start) === toMin(draft.end)) return false;
						draft.name = String(vals.name || '').trim();
					}
					else {
						draft.days = []; draft.start = ''; draft.end = ''; draft.name = '';
					}
				}
				return true;
			}

			function renderStep() {
				let f = null;
				if (step === 1) f = stepWho();
				else if (step === 2) f = stepWhat();
				else if (step === 3) f = stepWhen();
				const titles = [ _('Who'), _('What'), _('When'), _('Check and save') ];
				const content = E('div', { 'class': 'ew-parental-wizard-body' }, [
					E('ol', { 'class': 'ew-parental-steps', 'aria-label': _('Steps') }, titles.map((t, i) => E('li', {
						'class': (i + 1 === step ? 'on' : '') + (i + 1 < step ? ' done' : ''),
						'aria-current': i + 1 === step ? 'step' : null
					}, [ E('span', {}, [ String(i + 1) ]), E('span', {}, [ t ]) ]))),
					step === 4 ? stepSummary() : (f ? f.node : ''),
					err
				]);
				const back = E('button', { 'type': 'button', 'class': 'btn', 'click': () => {
					if (busy) return;
					if (step > 1) {
						if (f) copyStep(step, f.values(), false);
						step--;
						renderStep();
					}
					else if (closeDrawer) closeDrawer();
				} }, [ step > 1 ? _('Back') : _('Cancel') ]);
				const next = E('button', { 'type': 'button', 'class': 'btn primary', 'click': async () => {
					if (busy) return;
					err.textContent = '';
					if (step < 4) {
						if (f && !f.validate()) return;
						const vals = f ? f.values() : {};
						if (!copyStep(step, vals, true)) {
							err.textContent = _('The start and end times must be different.');
							return;
						}
						step++;
						renderStep();
						return;
					}
					const config = cloneModel(state.status);
					const item = {
						id: draft.id, name: draft.name || '', who: draft.who, person: draft.person || '',
						macs: (draft.macs || []).slice(), network: draft.network || '', what: draft.what,
						lists: (draft.lists || []).slice(), always: !!draft.always, days: (draft.days || []).slice(),
						start: draft.start || '', end: draft.end || '', enabled: draft.enabled !== false
					};
					const idx = config.rules.findIndex((r) => r.id === draft.id);
					if (idx >= 0) config.rules[idx] = item;
					else config.rules.push(item);
					busy = true; next.disabled = true; back.disabled = true; err.textContent = '';
					try {
						const ok = await saveConfig(config, config.enabled);
						if (!ok) { busy = false; next.disabled = false; back.disabled = false; return; }
						busy = false;
						if (closeDrawer) closeDrawer();
						paint();
					} catch (e) {
						busy = false; next.disabled = false; back.disabled = false;
						err.replaceChildren(errorNode(e && e.message, e && e.code));
					}
				} }, [ step < 4 ? _('Next') : _('Save rule') ]);
				dom.content(body, [
					content,
					E('div', { 'class': 'ew-parental-drawer-foot' }, [
						E('div', { 'class': 'ew-parental-drawer-foot-l' }, [
							step === 4 && editing && state.writable ? E('button', { 'type': 'button', 'class': 'btn ew-parental-danger', 'click': async () => {
								if (busy) return;
								const ok = await confirmModal(_('Delete this rule?'), [ _('The rule is removed. Pauses and allows for it end too.') ], _('Delete rule'));
								if (!ok) return;
								const config = cloneModel(state.status);
								config.rules = config.rules.filter((r) => r.id !== draft.id);
								cleanTarget(config, 'rule:' + draft.id);
								busy = true; next.disabled = true; back.disabled = true; err.textContent = '';
								try {
									const done = await saveConfig(config, config.enabled);
									if (!done) { busy = false; next.disabled = false; back.disabled = false; return; }
									busy = false;
									if (closeDrawer) closeDrawer();
									paint();
								} catch (e) {
									busy = false; next.disabled = false; back.disabled = false;
									err.replaceChildren(errorNode(e && e.message, e && e.code));
								}
							} }, [ _('Delete rule') ]) : ''
						]),
						E('div', { 'class': 'ew-parental-drawer-foot-r' }, [ back, (state.writable || step < 4) ? next : '' ])
					])
				]);
			}
			renderStep();
			const title = editing ? _('Edit rule') : _('Make a rule');
			cui.drawer(title, (close) => {
				closeDrawer = close;
				return body;
			}, () => {});
		}

		async function toggleRule(r, enabled) {
			const config = cloneModel(state.status);
			const item = config.rules.find((x) => x.id === r.id);
			if (!item) return;
			item.enabled = enabled;
			try {
				const ok = await saveConfig(config, config.enabled);
				if (ok) paint();
				else paint();
			} catch (e) {
				showError(e.message || errorText(null), e.code);
			}
		}

		async function toggleMaster(on) {
			if (!state.status) return;
			const config = cloneModel(state.status);
			config.enabled = on;
			try {
				const ok = await saveConfig(config, on);
				if (ok) paint();
				else paint();
			} catch (e) {
				showError(e.message || errorText(null), e.code);
			}
		}

		function switchEl(checked, label, disabled, onChange) {
			const input = E('input', {
				'type': 'checkbox', 'class': 'u-toggle', 'role': 'switch', 'aria-label': label,
				'checked': checked ? '' : null, 'disabled': disabled ? '' : null,
				'change': (ev) => onChange(ev.target.checked)
			});
			return input;
		}

		function peopleTab() {
			const rows = people();
			const actions = (p) => {
				if (!state.writable) return E('span', { 'class': 'u-muted' }, [ _('Read only') ]);
				const t = now();
				const pv = pauseOf(p), av = allowOf(p);
				const paused = pv && pv > t;
				const allowed = av && av > t;
				const out = [];
				if (paused) {
					out.push(E('button', { 'type': 'button', 'class': 'btn sm primary', 'click': () => resumePerson(p) }, [ data.icon('play'), _('Resume') ]));
				}
				else {
					out.push(E('button', { 'type': 'button', 'class': 'btn sm', 'click': () => pauseModal(p, 'pause') }, [ data.icon('pause'), _('Pause') ]));
					if (allowed)
						out.push(E('button', { 'type': 'button', 'class': 'btn sm', 'click': () => resumePerson(p) }, [ data.icon('rotate-ccw'), _('Stop allowing') ]));
					else
						out.push(E('button', { 'type': 'button', 'class': 'btn sm', 'click': () => pauseModal(p, 'allow') }, [ data.icon('play'), _('Allow') ]));
				}
				return E('div', { 'class': 'ew-parental-actions' }, out);
			};
			const table = set.table([
				[ _('Person'), (p) => E('button', { 'type': 'button', 'class': 'u-link ew-parental-name', 'aria-label': _('Edit %s').format(p.name), 'click': () => openPersonDrawer(p) }, [ p.name ]), 'ew-parental-col-name' ],
				[ _('Devices'), (p) => {
					const known = knownDevices();
					return E('span', { 'class': 'ew-parental-devlist' }, (p.macs || []).map((m) => {
						const d = known[String(m).toLowerCase()] || { name: m };
						return E('span', { 'class': 'u-chip' }, [ d.name ]);
					}));
				}, 'ew-parental-col-devs' ],
				[ _('Status'), (p) => personChip(p), 'ew-parental-col-status' ],
				[ _('Actions'), actions, 'ew-parental-col-actions' ]
			], rows, null, _('No people yet.'));
			const body = [
				table,
				E('div', { 'class': 'ew-parental-foot' }, [
					E('p', { 'class': 'u-muted' }, [ _('Pause stops all internet now. Allow skips schedules but never ends a manual Pause.') ]),
					state.writable ? E('button', { 'type': 'button', 'class': 'btn primary', 'click': () => openPersonDrawer(null) }, [ data.icon('plus'), _('Add a person') ]) : ''
				])
			];
			return set.box(_('People'), 'circle-user-round', body);
		}

		function listsTab() {
			const userLists = lists().filter((l) => !l.builtin);
			const dnsInfo = dns();
			const available = dnsInfo.available === true;
			const note = available ? '' : E('div', { 'class': 'ew-parental-note', 'role': 'note' }, [
				data.icon('info'),
				E('span', {}, [
					_('Block lists need AdGuard Home. '),
					E('a', { 'href': L.url('admin/settings/protection') }, [ _('Open Protection') ]),
					_(' to set it up. Internet blocking works without it.')
				])
			]);
			const countUse = (id) => rules().filter((r) => (r.lists || []).indexOf(id) >= 0).length;
			const table = set.table([
				[ _('List'), (l) => E('button', { 'type': 'button', 'class': 'u-link ew-parental-name', 'aria-label': _('Edit %s').format(l.name), 'click': () => openListDrawer(l) }, [ l.name ]), 'ew-parental-col-name' ],
				[ _('Blocks'), (l) => {
					const parts = [];
					if ((l.apps || []).length) parts.push(_('%d apps').format(l.apps.length));
					if ((l.domains || []).length) parts.push(_('%d websites').format(l.domains.length));
					const chips = [];
					(l.apps || []).slice(0, 2).forEach((a) => chips.push(E('span', { 'class': 'u-chip' }, [ appLabel(a) ])));
					(l.domains || []).slice(0, 2).forEach((d) => chips.push(E('span', { 'class': 'u-chip' }, [ d ])));
					const more = (l.apps || []).length + (l.domains || []).length - chips.length;
					if (more > 0) chips.push(E('span', { 'class': 'u-chip' }, [ '+%d'.format(more) ]));
					return E('div', { 'class': 'ew-parental-listblocks' }, [ E('div', { 'class': 'u-chips' }, chips), E('small', { 'class': 'u-muted' }, [ parts.length ? parts.join(', ') : _('No apps or websites yet') ]) ]);
				}, 'ew-parental-col-blocks' ],
				[ _('Used in'), (l) => { const n = countUse(l.id); return n ? _('%d rule(s)').format(n) : _('Not used'); }, 'ew-parental-col-used' ]
			], userLists, null, _('No block lists yet.'));
			const body = [
				note,
				table,
				E('div', { 'class': 'ew-parental-foot' }, [
					E('p', { 'class': 'u-muted' }, [ _('Pick a preset, then add or remove apps and websites. A list can be used by many rules.') ]),
					state.writable ? E('button', { 'type': 'button', 'class': 'btn primary', 'click': () => openListDrawer(null) }, [ data.icon('plus'), _('Make a block list') ]) : ''
				])
			];
			return set.box(_('Block lists'), 'list', body);
		}

		function rulesTab() {
			const table = set.table([
				[ _('Rule'), (r) => E('div', { 'class': 'ew-parental-rulecell' }, [
					E('button', { 'type': 'button', 'class': 'u-link ew-parental-name', 'aria-label': _('Edit rule: %s').format(ruleSentence(r)), 'click': () => openRuleDrawer(r, 1) }, [ ruleSentence(r) ]),
					E('small', { 'class': 'u-muted' }, [ scheduleText(r) ])
				]), 'ew-parental-col-rule' ],
				[ _('Status'), (r) => ruleChip(r), 'ew-parental-col-status' ],
				[ _('Actions'), (r) => E('div', { 'class': 'ew-parental-actions' }, [
					state.writable && ((state.status.pauses || {})['rule:' + r.id] || 0) > now()
						? E('button', { 'type': 'button', 'class': 'btn sm primary', 'click': () => resumeRule(r) }, [ data.icon('play'), _('Resume') ])
						: '',
					switchEl(r.enabled !== false, _('Turn rule on or off'), !state.writable, (v) => toggleRule(r, v)),
					state.writable ? E('button', { 'type': 'button', 'class': 'ew-parental-iconbtn', 'aria-label': _('Edit rule'), 'title': _('Edit rule'), 'click': () => openRuleDrawer(r, 1) }, [ data.icon('pencil') ]) : '',
					state.writable ? E('button', { 'type': 'button', 'class': 'ew-parental-iconbtn ew-parental-danger', 'aria-label': _('Delete rule'), 'title': _('Delete rule'), 'click': async () => {
						const ok = await confirmModal(_('Delete this rule?'), [ _('The rule is removed. Pauses and allows for it end too.') ], _('Delete rule'));
						if (!ok) return;
						const config = cloneModel(state.status);
						config.rules = config.rules.filter((x) => x.id !== r.id);
						cleanTarget(config, 'rule:' + r.id);
						try {
							const done = await saveConfig(config, config.enabled);
							if (done) paint();
						} catch (e) { showError(e.message || errorText(null), e.code); }
					} }, [ data.icon('trash-2') ]) : ''
				]), 'ew-parental-col-actions' ]
			], rules(), null, _('No rules yet.'));
			const body = [
				table,
				E('div', { 'class': 'ew-parental-foot' }, [
					E('p', { 'class': 'u-muted' }, [ _('A rule says who is blocked from what, and when. Pause still works on top of rules.') ]),
					state.writable ? E('button', { 'type': 'button', 'class': 'btn primary', 'click': () => openRuleDrawer(null, 1) }, [ data.icon('plus'), _('Make a rule') ]) : ''
				])
			];
			return set.box(_('Rules'), 'list-checks', body);
		}

		function emptyFirst() {
			return set.box(null, null, E('div', { 'class': 'ew-parental-empty' }, [
				E('span', { 'class': 'ew-parental-empty-ic' }, [ data.icon('shield') ]),
				E('h3', {}, [ _('No one is set up yet') ]),
				E('p', {}, [ _('Add a person and tick their devices. Then choose what to block and when.') ]),
				state.writable ? E('button', { 'type': 'button', 'class': 'btn primary', 'click': () => openPersonDrawer(null) }, [ data.icon('plus'), _('Add a person') ]) : ''
			]));
		}

		function tabsBar() {
			const tabs = [
				[ 'people', _('People'), people().length ],
				[ 'lists', _('Block lists'), lists().filter((l) => !l.builtin).length ],
				[ 'rules', _('Rules'), rules().length ]
			];
			return E('div', { 'class': 'ew-parental-tabs', 'role': 'tablist', 'aria-label': _('Parental controls sections') }, tabs.map(([ id, label, count ]) => E('button', {
				'type': 'button', 'role': 'tab', 'id': 'ew-parental-tab-' + id, 'aria-controls': 'ew-parental-panel-' + id,
				'aria-selected': String(state.tab === id), 'tabindex': state.tab === id ? 0 : -1,
				'class': 'ew-parental-tab' + (state.tab === id ? ' on' : ''),
				'click': () => { state.tab = id; state.error = ''; state.errorCode = ''; state.info = ''; paint(); },
				'keydown': (ev) => {
					const idx = tabs.findIndex((t) => t[0] === id);
					let n = -1;
					if (ev.key === 'ArrowRight') n = (idx + 1) % tabs.length;
					else if (ev.key === 'ArrowLeft') n = (idx + tabs.length - 1) % tabs.length;
					else if (ev.key === 'Home') n = 0;
					else if (ev.key === 'End') n = tabs.length - 1;
					if (n >= 0) {
						ev.preventDefault();
						state.tab = tabs[n][0];
						paint();
						const el = root.querySelector('#ew-parental-tab-' + state.tab);
						if (el) el.focus();
					}
				}
			}, [ E('span', {}, [ label ]), count ? E('span', { 'class': 'ew-parental-count' }, [ String(count) ]) : '' ])));
		}

		function build() {
			const s = state.status;
			const legacyPending = !!(s && s.migration && s.migration.needed) && !state.startFresh;
			const writable = state.writable && !legacyPending;
			const hasAny = people().length || rules().length || lists().filter((l) => !l.builtin).length;
			const head = E('div', { 'class': 'ew-parental-head' }, [
				E('div', { 'class': 'ew-parental-title' }, [
					E('h2', {}, [ _('Parental Controls') ]),
					E('p', { 'class': 'ew-parental-sub' }, [ topStatus() ])
				]),
				s ? E('label', { 'class': 'ew-parental-switch' }, [
					E('span', { 'class': 'ew-parental-switch-txt' }, [ s.enabled ? _('On') : _('Off') ]),
					switchEl(!!s.enabled, _('Parental controls on or off'), !writable, toggleMaster)
				]) : ''
			]);
			const out = [ head ];
			if (!state.writable) out.push(set.readOnlyNote());
			if (!s) {
				out.push(E('div', { 'class': 'u-sinfo warn', 'role': 'alert' }, [ _('Could not load the parental controls settings.') ]));
				out.push(E('div', { 'class': 'ew-parental-foot' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': () => loadAll() }, [ _('Try again') ]) ]));
				return out;
			}
			if (state.error) out.push(E('div', { 'class': 'u-sinfo warn ew-parental-alert', 'role': 'alert' }, [ errorNode(state.error, state.errorCode) ]));
			if (state.info) out.push(E('div', { 'class': 'u-sinfo', 'role': 'status' }, [ state.info ]));
			if (s.failed) out.push(E('div', { 'class': 'u-sinfo warn ew-parental-alert', 'role': 'alert' }, [ _('Could not refresh the settings. ') + (textOf(s.failed) || '') ]));
			const notes = []
				.concat(s.blockers || [], s.warnings || [], s.notices || [])
				.map(textOf).filter(Boolean);
			const unique = [];
			notes.forEach((n) => { if (unique.indexOf(n) < 0) unique.push(n); });
			unique.forEach((n) => out.push(E('div', { 'class': 'u-sinfo warn ew-parental-alert', 'role': 'status' }, [ n ])));
			const mig = s.migration;
			if (legacyPending && mig) {
				const mlines = []
					.concat(mig.notes || [], mig.blockers || [])
					.map(textOf).filter(Boolean);
				if (mig.error) mlines.push(migrationReason(mig.error));
				if (s.runtime && s.runtime.last_error) mlines.push(migrationReason(s.runtime.last_error));
				const uniqueMig = [];
				mlines.forEach((n) => { if (uniqueMig.indexOf(n) < 0) uniqueMig.push(n); });
				if (uniqueMig.length) out.push(E('div', { 'class': 'u-sinfo warn', 'role': 'status' }, [ uniqueMig.join(' ') ]));
			}
			if (s.offload && s.offload.active && s.enabled)
				out.push(E('div', { 'class': 'u-sinfo warn', 'role': 'alert' }, [ _('Flow offloading is on. Turn it off in Firewall settings so blocking works for every device.') ]));
			if (!hasAny) {
				if (legacyPending) {
					out.push(set.box(null, null, E('div', { 'class': 'ew-parental-empty' }, [
						E('span', { 'class': 'ew-parental-empty-ic' }, [ data.icon('shield') ]),
						E('h3', {}, [ _('Saved controls need an upgrade') ]),
						E('p', {}, [ _('The old settings are still on the router. They are not shown here until the router finishes upgrading them.') ]),
						state.writable ? E('button', { 'type': 'button', 'class': 'btn primary', 'click': () => {
							state.startFresh = true;
							state.error = '';
							state.errorCode = '';
							state.info = '';
							paint();
						} }, [ _('Start with new rules') ]) : ''
					])));
					return out;
				}
				out.push(emptyFirst());
				return out;
			}
			out.push(tabsBar());
			out.push(E('div', {
				'role': 'tabpanel', 'id': 'ew-parental-panel-' + state.tab,
				'aria-labelledby': 'ew-parental-tab-' + state.tab
			}, [ state.tab === 'lists' ? listsTab() : (state.tab === 'rules' ? rulesTab() : peopleTab()) ]));
			return out;
		}

		function paint() {
			dom.content(root, build());
		}

		async function loadAll() {
			try {
				const s = await callStatus();
				state.status = s;
				state.error = '';
				state.errorCode = '';
				paint();
			} catch {
				showError(errorText(null));
			}
		}

		paint();
		poll.add(() => {
			if (document.hidden || !state.writable) return;
			if (root.querySelector('.ew-parental-drawer')) return;
			return callStatus().then((s) => {
				if (!s) return;
				const view = (x) => JSON.stringify(x && {
					model: x.model, enabled: x.enabled, pauses: x.pauses, allows: x.allows,
					active: x.active, paused: x.paused, clock: x.clock, dns: x.dns,
					runtime: x.runtime, migration: x.migration, recovery: x.recovery,
					blockers: x.blockers, warnings: x.warnings, notices: x.notices
				});
				if (view(state.status) !== view(s)) { state.status = s; paint(); }
			}).catch(() => {});
		}, 5);

		return root;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
