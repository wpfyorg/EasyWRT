'use strict';
'require view';
'require ui';
'require rpc';
'require cortex.set as set';
'require cortex.data as data';
'require cortex.ui as cui';

/*
 * Settings > Parental Controls.
 * Network pause policy and per-profile DNS filtering; firewall settings are not edited here.
 * Licensed under the GNU General Public License v2.0 only.
 */

const callStatus = rpc.declare({ object: 'easywrt.parental', method: 'status' });
const callReview = rpc.declare({ object: 'easywrt.parental', method: 'review', params: [ 'config', 'enabled', 'caller_ip' ] });
const callApply = rpc.declare({ object: 'easywrt.parental', method: 'apply', params: [ 'config', 'enabled', 'confirm', 'fingerprint', 'caller_ip' ] });
const callPause = rpc.declare({ object: 'easywrt.parental', method: 'pause', params: [ 'profile', 'minutes', 'confirm', 'caller_ip' ] });
const callResume = rpc.declare({ object: 'easywrt.parental', method: 'resume', params: [ 'profile', 'confirm', 'minutes' ] });
const callAllow = rpc.declare({ object: 'easywrt.parental', method: 'allow', params: [ 'profile', 'minutes', 'confirm', 'caller_ip' ] });
const callDisable = rpc.declare({ object: 'easywrt.parental', method: 'disable', params: [ 'confirm' ] });
const callRecover = rpc.declare({ object: 'easywrt.parental', method: 'recover' });

/* the address this page was served to, so the router can refuse to block it */
const callerIp = () => document.querySelector('meta[name="cx-remote"]')?.content || undefined;

const DAYS = [ 'sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat' ];
const DAY_LABEL = { sun: _('Sun'), mon: _('Mon'), tue: _('Tue'), wed: _('Wed'), thu: _('Thu'), fri: _('Fri'), sat: _('Sat') };
const DAY_NAMES = [ _('Sunday'), _('Monday'), _('Tuesday'), _('Wednesday'), _('Thursday'), _('Friday'), _('Saturday') ];
const DAY_CHOICES = DAYS.map((d) => [ d, DAY_LABEL[d] ]);
const PAUSE_CHOICES = [ 30, 60, 120, 240, 480, 720, 1440 ];
const DNS_HELP = {
	off: _('No DNS filter for this profile. AdGuard Home\'s own settings still apply.'),
	standard: _('Blocks known malware and phishing sites.'),
	kids: _('Blocks adult content, turns on Safe Search and blocks malware and phishing.'),
	strict: _('Kids filtering plus social media and video services such as TikTok, Instagram, Snapchat, Twitch, Discord, Reddit and Roblox.')
};
const DNS_DELAY = _('Changes apply within about a minute; a device needs an IP address first.');
const SCOPE_ICONS = { network: 'network', devices: 'monitor-smartphone', person: 'circle-user-round' };
let nextId = 0;

const ERROR_TEXT = {
	drift: _('Saved profiles changed outside EasyWRT. Restore the original settings before making changes.'),
	recovery: _('A previous change did not finish. Repair parental controls before continuing.'),
	startup: _('Could not update startup settings.'),
	nft_read: _('Could not check the router’s access rules.'),
	confirm: _('Confirm this change before continuing.'),
	lock: _('Another parental controls change is in progress. Try again.'),
	stale: _('The configuration changed. Review the changes again before applying.'),
	offload: _('Turn off flow offloading in Firewall settings before using parental controls.'),
	nft_missing: _('The firewall tool is not available on this router.'),
	collision: _('A different firewall table uses the parental controls name. It was left unchanged.'),
	nft_validate: _('The router rejected the generated firewall rules. The previous rules were kept.'),
	nft_apply: _('The router could not apply the firewall rules. The previous rules were kept.'),
	cron: _('The router could not update the schedule entry.'),
	not_enabled: _('Turn on parental controls before pausing a network.'),
	not_found: _('That profile no longer exists. Refresh the page.'),
	minutes: _('Choose a pause length between 1 minute and 24 hours.'),
	not_configured: _('Set up parental controls first.'),
	write: _('The router could not save the configuration.'),
	snapshot: _('The router could not save a recovery copy of the configuration.'),
	state: _('The router could not save the feature state.'),
	runtime: _('The router could not save temporary pause state.'),
	hash: _('The router cannot verify file changes right now.')
};

function text(v) { return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim(); }
function plural(n, one, many) { return n === 1 ? one : many; }

function errorText(r) {
	if (r && Array.isArray(r.blockers) && r.blockers.length)
		return r.blockers.map((b) => text(b.message || b.code)).filter(Boolean).join(' ');
	const code = text(r && r.error);
	return ERROR_TEXT[code] || (code ? _('The router did not complete the change (%s).').format(code) : _('The router did not complete the change.'));
}

async function routeWritable() {
	if (typeof L !== 'undefined' && typeof L.hasViewPermission === 'function' && L.hasViewPermission() === false)
		return false;
	if (typeof ui === 'undefined' || !ui.menu || typeof ui.menu.load !== 'function') return false;
	try {
		const tree = await ui.menu.load();
		const node = [ 'admin', 'settings', 'parental' ].reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false && node.readonly !== true;
	} catch (e) { return false; }
}

function cloneWindow(w) {
	return {
		id: w.id || '', profile: w.profile || '',
		days: Array.isArray(w.days) ? w.days.slice() : [],
		start: w.start || '22:00', end: w.end || '07:00', enabled: w.enabled !== false
	};
}

function configFromStatus(s) {
	return {
		profiles: (s?.config?.profiles || []).map((p) => ({
			id: p.id, name: p.name || '', network: p.network || '',
			scope: p.scope || 'network', macs: (p.macs || []).slice(), dns: p.dns || ''
		})),
		windows: (s?.config?.windows || []).map(cloneWindow)
	};
}

function sameConfig(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

function pauseLabel(m) {
	return m < 60 ? _('%d minutes').format(m) : m === 60 ? _('1 hour') : _('%d hours').format(m / 60);
}

const MORNING_MINUTE = 7 * 60;

function clockLabel(minute) {
	const m = ((minute % 1440) + 1440) % 1440;
	return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function routerMinute(s) {
	const c = s?.clock;
	return c && Number.isInteger(c.hour) && Number.isInteger(c.min) ? c.hour * 60 + c.min : null;
}

// Router clock time a number of minutes from now, or '' when the clock is unknown.
function endsAt(s, minutes) {
	const now = routerMinute(s);
	return now === null ? '' : clockLabel(now + minutes);
}

const WEEK_ORDER = [ 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun' ];

function deviceKind(name) {
	const n = String(name || '').toLowerCase();
	if (/ipad|tablet|kindle|\btab\b/.test(n)) return 'tablet';
	if (/\btv\b|androidtv|appletv|smarttv|chromecast|roku|firestick|shield|bravia/.test(n)) return 'tv';
	if (/iphone|pixel|galaxy|phone/.test(n)) return 'phone';
	if (/macbook|laptop|notebook|thinkpad|\bmac\b/.test(n) && !/imac|mac-?mini/.test(n)) return 'laptop';
	if (/imac|mac-?mini|desktop|\bpc\b|workstation/.test(n)) return 'desktop';
	if (/nas|server|raspberry|proxmox|synology|qnap|unraid/.test(n)) return 'server';
	if (/speaker|echo|homepod|sonos/.test(n)) return 'speaker';
	if (/printer|print/.test(n)) return 'printer';
	if (/doorbell|camera|cam\b|tapo/.test(n)) return 'camera';
	if (/console|playstation|xbox|switch/.test(n)) return 'console';
	if (/watch/.test(n)) return 'watch';
	if (/router|gateway|udm|access-?point|mesh/.test(n)) return 'router';
	return 'generic';
}

function daySummary(days) {
	const set = new Set((days || []).map((d) => text(d).toLowerCase()));
	const picked = WEEK_ORDER.filter((d) => set.has(d));
	if (!picked.length) return _('No days');
	if (picked.length === 7) return _('Every day');
	if (picked.length === 5 && [ 'mon', 'tue', 'wed', 'thu', 'fri' ].every((d) => set.has(d))) return _('Weekdays');
	if (picked.length === 2 && set.has('sat') && set.has('sun')) return _('Weekends');
	const runs = [];
	let start = null, prev = null;
	for (const d of picked) {
		const idx = WEEK_ORDER.indexOf(d);
		if (prev != null && idx === prev + 1) prev = idx;
		else {
			if (start != null) runs.push([ start, prev ]);
			start = prev = idx;
		}
	}
	if (start != null) runs.push([ start, prev ]);
	return runs.map(([ a, b ]) => a === b ? DAY_LABEL[WEEK_ORDER[a]] : `${DAY_LABEL[WEEK_ORDER[a]]}–${DAY_LABEL[WEEK_ORDER[b]]}`).join(', ');
}

function scheduleText(w) {
	const days = daySummary(w.days);
	return w.enabled === false ? _('%s · %s–%s (off)').format(days, w.start, w.end) : `${days} · ${w.start}–${w.end}`;
}

function clockText(s) {
	const c = s?.clock;
	if (!c) return '';
	const hh = String(c.hour).padStart(2, '0'), mm = String(c.min).padStart(2, '0');
	return _('Router time: %s %s:%s').format(DAY_NAMES[c.wday] || '', hh, mm);
}

function pauseText(s, a) {
	if (!a) return _('Not paused');
	const parts = [];
	if (a.reasons.includes('manual')) {
		const exp = s?.pauses?.[a.profile] || a.manual_expires;
		const mins = exp ? Math.max(1, Math.ceil((exp - (s?.time || 0)) / 60)) : 0;
		const end = mins ? endsAt(s, mins) : '';
		parts.push(end ? _('Until %s').format(end) : mins ? _('%d min left').format(mins) : _('Manual pause'));
	}
	if (a.reasons.includes('schedule')) parts.push(_('Paused by schedule'));
	return parts.join('; ');
}

function confirmDialog(title, children, okLabel) {
	if (typeof ui === 'undefined' || typeof ui.showModal !== 'function')
		return Promise.resolve(typeof window !== 'undefined' && typeof window.confirm === 'function' && window.confirm(title));
	return new Promise((resolve) => {
		let done = false;
		const close = (val) => {
			if (done) return;
			done = true;
			ui.hideModal();
			resolve(val);
		};
		set.openModal(title, [
			...children,
			E('div', { class: 'right' }, [
				E('button', { type: 'button', class: 'btn', click: () => close(false) }, [ _('Cancel') ]),
				E('button', { type: 'button', class: 'btn primary', click: () => close(true) }, [ okLabel ])
			])
		], '', () => close(false));
	});
}

function confirmAction(title, message, okLabel) {
	return confirmDialog(title, [ E('p', {}, [ message ]) ], okLabel);
}

function reviewSummary(r, enabled, wasEnabled, okLabel) {
	const draft = r.draft || {};
	const profiles = draft.profiles || [];
	const windows = draft.windows || [];
	const pn = plural(profiles.length, _('profile'), _('profiles'));
	const wn = plural(windows.length, _('schedule'), _('schedules'));
	let question;
	if (enabled && !wasEnabled)
		question = _('Turn on parental controls for %d %s and %d %s?').format(profiles.length, pn, windows.length, wn);
	else if (enabled)
		question = _('Save %d %s and %d %s?').format(profiles.length, pn, windows.length, wn);
	else
		question = _('Save %d %s and %d %s with parental controls off?').format(profiles.length, pn, windows.length, wn);
	const nodes = [ E('p', {}, [ question ]) ];
	const byId = Object.create(null);
	for (const p of profiles) byId[p.id] = p;
	for (const p of profiles)
		nodes.push(E('p', {}, [ p.scope === 'person'
			? _('%s (a person, on any network): %s').format(p.name, (p.macs || []).join(', '))
			: _('%s on %s: %s').format(p.name, p.network,
				p.scope === 'devices' ? (p.macs || []).join(', ') : _('Whole network')) ]));
	for (const w of windows) {
		const p = byId[w.profile];
		nodes.push(E('p', {}, [ _('%s: %s, %s to %s').format(p ? p.name : w.profile,
			(w.days || []).map((d) => DAY_LABEL[d] || d).join(', '), w.start, w.end) ]));
	}
	for (const n of (r.notices || []))
		nodes.push(E('p', { class: 'u-muted' }, [ text(n.message || n.code) ]));
	nodes.push(E('p', { class: 'u-muted' }, [ _('A network pause blocks routed traffic both ways. Device rules only block outgoing requests. Saving ends temporary overrides. Other firewall rules still apply.') ]));
	return confirmDialog(_('Review changes'), [ E('div', { class: 'ew-parental-review' }, nodes) ], okLabel);
}

function pauseDialog(p, mode, status) {
	const title = mode === 'pause' ? _('Pause access?') : _('Allow temporary access?');
	const okLabel = mode === 'pause' ? _('Pause') : _('Allow');
	const detailText = (label) => mode === 'pause'
		? (p.scope === 'person'
			? _('Block requests from %s\'s devices %s? This will not block all incoming traffic.').format(p.name, label)
			: p.scope === 'devices'
			? _('Block requests from %s on %s %s? This will not block all incoming traffic.').format(p.name, p.network, label)
			: _('Pause routed traffic on %s %s? Devices on the same network can still reach each other.').format(p.name, label))
		: _('Skip this schedule for %s %s? Other firewall rules still apply.').format(p.name, label);
	if (typeof ui === 'undefined' || typeof ui.showModal !== 'function') {
		const ok = typeof window !== 'undefined' && typeof window.confirm === 'function' && window.confirm(detailText(_('for %s').format(pauseLabel(60))));
		return Promise.resolve(ok ? 60 : null);
	}
	return new Promise((resolve) => {
		let done = false;
		const id = `ew-parental-pause-${++nextId}`;
		const now = routerMinute(status);
		const choices = PAUSE_CHOICES.map((m) => ({ value: String(m), minutes: m, label: pauseLabel(m), when: _('for %s').format(pauseLabel(m)) }));
		if (now !== null) {
			const morning = clockLabel(MORNING_MINUTE);
			choices.push({ value: 'morning', minutes: 'morning',
				label: _('Until %s (router time)').format(morning), when: _('until %s').format(morning) });
		}
		const select = E('select', { class: 'cbi-input-select', 'aria-label': _('Pause length'), id }, choices.map((c) =>
			E('option', { value: c.value, selected: c.minutes === 60 && c.value !== 'morning' ? '' : null }, [ c.label ])));
		const chosen = () => choices.find((c) => c.value === select.value) || choices[1];
		const detail = E('p', { class: 'ew-parental-pause-detail' }, [ detailText(chosen().when) ]);
		select.addEventListener('change', () => { detail.textContent = detailText(chosen().when); });
		const close = (val) => {
			if (done) return;
			done = true;
			ui.hideModal();
			resolve(val);
		};
		set.openModal('', [
			E('div', { class: 'ew-parental-modal-head' }, [
				E('span', { class: `ew-parental-modal-icon${mode === 'allow' ? ' ew-parental-modal-icon-allow' : ''}` }, [
					data.icon(mode === 'pause' ? 'pause' : 'clock')
				]),
				E('h4', { class: 'ew-parental-modal-title' }, [ title ])
			]),
			detail,
			E('div', { class: 'ew-parental-pause' }, [
				E('label', { for: id }, [ _('Pause length') ]),
				select
			]),
			E('div', { class: 'right ew-parental-modal-actions' }, [
				E('button', { type: 'button', class: 'btn', click: () => close(null) }, [ _('Cancel') ]),
				E('button', { type: 'button', class: 'btn primary', click: () => close(chosen().minutes) }, [
					data.icon(mode === 'pause' ? 'pause' : 'clock'), okLabel
				])
			])
		], 'ew-parental-pause-dialog', () => close(null));
	});
}

return view.extend({
	async load() {
		let status = null, failed = false;
		try { status = await callStatus(); } catch (e) { failed = true; }
		try { await set.useStyles(); } catch (e) {}
		let leases = [];
		try { leases = (await set.leases())?.dhcp_leases || []; } catch (e) {}
		const readOnly = !(await routeWritable());
		return { status, failed, readOnly, leases };
	},

	render(loaded) {
		const state = {
			status: loaded?.status || null,
			failed: loaded?.failed === true,
			readOnly: loaded?.readOnly !== false,
			leases: (loaded?.leases || []).filter((l) => l && l.macaddr),
			busy: false,
			openDrawer: false,
			message: '',
			error: ''
		};
		const root = E('div', { class: 'u-set ew-parental' });
		const fromClient = new URLSearchParams(window.location.hash.slice(1)).get('device');
		const selected = data.MAC.test(fromClient || '') ? fromClient.toLowerCase() : '';

		const READ_ERROR = _('Could not read parental controls state.');
		const refresh = async () => {
			try {
				const s = await callStatus();
				if (!s) throw new Error('empty');
				state.status = s;
				state.failed = false;
				if (state.error === READ_ERROR) state.error = '';
				return true;
			} catch (e) {
				state.error = READ_ERROR;
				if (!state.status) state.failed = true;
				return false;
			}
		};

		const refreshAndPaint = async () => {
			await refresh();
			if (root.isConnected) paint();
		};

		const run = async (fn, okMessage) => {
			if (state.busy || state.readOnly) return;
			state.busy = true;
			state.error = '';
			state.message = '';
			paint();
			try {
				const r = await fn();
				if (r && r.ok === true) {
					state.message = typeof okMessage === 'function' ? okMessage(r) : okMessage;
					await refresh();
				} else {
					state.error = errorText(r);
					await refresh();
				}
			} catch (e) {
				state.error = _('The router did not answer. Check the connection and try again.');
			}
			state.busy = false;
			paint();
		};

		const reviewAndApply = async (config, enabled, opts) => {
			let r;
			try { r = await callReview(config, enabled, callerIp()); }
			catch (e) { throw new Error(_('Could not review these changes.')); }
			if (!r || r.ok !== true) throw new Error(errorText(r));
			if (opts.unchanged && !opts.unchanged()) throw new Error(ERROR_TEXT.stale);
			const ok = await reviewSummary(r, enabled, opts.wasEnabled, opts.okLabel);
			if (!ok) return false;
			let res;
			try { res = await callApply(config, enabled, true, r.fingerprint, callerIp()); }
			catch (e) { throw new Error(_('The router did not answer. Check the connection and try again.')); }
			if (!res || res.ok !== true) throw new Error(errorText(res));
			return true;
		};

		const turnOn = async () => {
			if (state.busy || state.readOnly || !state.status) return;
			const s = state.status;
			const config = configFromStatus(s);
			state.busy = true;
			state.error = '';
			state.message = '';
			paint();
			let r;
			try { r = await callReview(config, true, callerIp()); }
			catch (e) {
				state.error = _('Could not review these changes.');
				state.busy = false;
				paint();
				return;
			}
			if (!r || r.ok !== true) {
				state.error = errorText(r);
				state.busy = false;
				paint();
				return;
			}
			state.busy = false;
			paint();
			if (!sameConfig(config, configFromStatus(state.status)))
				return;
			const ok = await reviewSummary(r, true, false, _('Turn on parental controls'));
			if (!ok) return;
			await run(() => callApply(config, true, true, r.fingerprint, callerIp()), _('Parental controls are on.'));
		};

		const turnOff = async () => {
			if (state.busy || state.readOnly) return;
			const ok = await confirmAction(_('Turn off parental controls?'),
				_('Turn off parental controls? Saved profiles and schedules are kept, but no networks will be paused.'), _('Turn off'));
			if (ok) await run(() => callDisable(true), _('Parental controls are off. Saved profiles and schedules were kept.'));
		};

		// The page's copy of the router clock can be old, so "until morning" asks again.
		// Without an answer nothing is sent: run() reports the error.
		const toMinutes = async (choice) => {
			if (choice !== 'morning') return choice;
			const now = routerMinute(await callStatus());
			if (now === null) throw new Error('no router clock');
			return (MORNING_MINUTE - now + 1440) % 1440 || 1440;
		};

		const pauseProfile = async (p) => {
			const minutes = await pauseDialog(p, 'pause', state.status);
			if (!minutes) return;
			await run(async () => callPause(p.id, await toMinutes(minutes), true, callerIp()), _('Applied the restriction for %s.').format(p.name));
		};

		const allowTemporarily = async (p) => {
			const minutes = await pauseDialog(p, 'allow', state.status);
			if (!minutes) return;
			await run(async () => callAllow(p.id, await toMinutes(minutes), true, callerIp()), _('Temporary access allowed.'));
		};

		const resumeProfile = async (p, allowed) => {
			const ok = await confirmAction(allowed ? _('End temporary access?') : _('Resume access?'),
				_('Use the saved rules for %s? If a schedule is active, the restriction stays in place until the schedule ends.').format(p.name),
				_('Confirm'));
			if (!ok) return;
			await run(() => callResume(p.id, true, 0), (r) => r.still_paused
				? _('%s is still restricted by a schedule.').format(p.name)
				: _('Resumed %s.').format(p.name));
		};

		const edit = (p, prefillMac, addMac, from) => {
			if (state.readOnly || !state.status) return;
			const s = state.status;
			const creating = !p;
			const title = p ? p.name : _('Add person or group');
			const wins = p ? (s.config.windows || []).filter((w) => w.profile === p.id) : [];
			const schedules = wins.map(cloneWindow);
			const known = [];
			const seen = new Set();
			for (const l of state.leases) {
				const mac = text(l.macaddr).toLowerCase();
				if (!data.MAC.test(mac) || seen.has(mac)) continue;
				seen.add(mac);
				const name = text(l.hostname) || text(l.ipaddr) || mac;
				known.push({ mac, name, note: name === mac ? '' : mac });
			}
			const savedMacs = p ? (p.macs || []).map((m) => text(m).toLowerCase()).filter(Boolean) : [];
			for (const mac of savedMacs) {
				if (seen.has(mac)) continue;
				seen.add(mac);
				known.push({ mac, name: mac, note: _('Offline') });
			}
			const initialMacs = savedMacs.slice();
			let offerChanged = false;
			const extraMacs = [ creating ? text(prefillMac).toLowerCase() : '', text(addMac).toLowerCase() ]
				.filter((m) => data.MAC.test(m));
			for (const mac of extraMacs) {
				if (!seen.has(mac)) {
					seen.add(mac);
					known.push({ mac, name: mac, note: _('Selected device') });
				}
				if (!initialMacs.includes(mac)) {
					initialMacs.push(mac);
					if (!creating) offerChanged = true;
				}
			}

			const chosen = (v) => (v.scope === 'devices' || v.scope === 'person')
				? [ ...new Set((v.macs || []).concat(data.splitList(v.more || '')).map((m) => text(m).toLowerCase()).filter(Boolean)) ]
				: [];

			const defaultScope = p ? (p.scope || 'network') : 'person';
			const wordsFor = (scope) => scope === 'person'
				? { placeholder: _('e.g. a child\'s name'), devices: _('Their devices') }
				: { placeholder: scope === 'devices' ? _('e.g. Kids\' tablets') : _('e.g. Kids Wi-Fi'), devices: _('Devices') };
			const words = wordsFor(defaultScope);
			const f = new set.Form();
			const nameField = f.input('name', _('Name'), p?.name || '', { placeholder: words.placeholder, validate: (v) => text(v) ? null : _('Enter a name.') });
			const nets = (s.networks || []).map((n) => [ n.name, n.device ? `${n.name} (${n.device})` : n.name ]);
			if (p?.network && !nets.some(([ v ]) => v === p.network)) nets.push([ p.network, p.network ]);
			f.select('network', _('Network'), p?.network || nets[0]?.[0] || '', nets, {
				show: (v) => v.scope !== 'person',
				validate: (v, all) => all.scope === 'person' || v ? null : _('Choose a network.')
			});
			const scopeField = f.radios('scope', _('Applies to'), defaultScope, [
				[ 'person', _('A person\'s devices') ], [ 'devices', _('Devices on one network') ], [ 'network', _('Whole network') ]
			]);
			if (creating && !s.enabled && !(s.config?.profiles || []).length)
				f.text('', E('p', { class: 'u-muted' }, [ data.icon('info'), ' ', _('Adding the first profile turns parental controls on. You can switch them off at the top of the page.') ]));
			scopeField.ctl.querySelectorAll('label.u-fcheck').forEach((l) => {
				const r = l.querySelector('input[type="radio"]');
				const icon = r && SCOPE_ICONS[r.value];
				if (icon) l.querySelector('span')?.prepend(data.icon(icon));
			});
			const selected = new Set(initialMacs);
			const people = p && addMac && !from ? (s.config?.profiles || []).filter((x) => x.scope === 'person' && x.id !== p.id) : [];
			if (from || people.length) {
				/* a device belongs to one profile, and a device profile cannot be empty */
				const only = !from && savedMacs.length === 1;
				f.add({
					key: 'offer', label: '', ctl: E('div', {}, [
						E('p', { class: 'u-muted' }, [ data.icon('info'), ' ',
							from ? _('Saving moves this device from %s to %s.').format(from.name, p.name)
								: only ? _('This is the only device in %s. To give it to someone else, add another device here or remove %s first.').format(p.name, p.name)
									: _('This device is in %s. To move it to a person instead:').format(p.name) ]),
						from || only ? '' : E('div', { class: 'u-acts-row' }, people.map((person) => E('button', {
							type: 'button', class: 'btn', click: () => edit(person, null, addMac, p)
						}, [ data.icon('user'), _('Move to %s').format(person.name) ])))
					]),
					get: () => '', validate: () => null
				});
			}
			const pickerTitle = E('strong', {}, [ words.devices ]);
			const picker = E('div', { class: 'ew-parental-picker', role: 'group', 'aria-label': words.devices });
			const search = E('input', { type: 'search', class: 'cbi-input-text', placeholder: _('Search devices'), 'aria-label': _('Search devices') });
			const list = E('div', { class: 'ew-parental-device-list' });
			const count = E('span', { class: 'ew-parental-picker-count' });
			const paintPicker = () => {
				const q = text(search.value).toLowerCase();
				const items = known.filter((d) => !q || d.name.toLowerCase().includes(q) || d.mac.includes(q) || text(d.note).toLowerCase().includes(q));
				list.replaceChildren(...(items.length ? items.map((d) => {
					const on = selected.has(d.mac);
					const box = E('input', { type: 'checkbox', checked: on ? '' : null, change: (ev) => {
						const label = ev.currentTarget.closest('label');
						if (ev.target.checked) selected.add(d.mac); else selected.delete(d.mac);
						if (label) label.classList.toggle('sel', ev.target.checked);
						count.textContent = selected.size ? _('%d selected').format(selected.size) : _('None selected');
						f.changed();
					} });
					const priv = (parseInt(d.mac.slice(0, 2), 16) & 2) !== 0;
					return E('label', { class: `ew-parental-device${on ? ' sel' : ''}` }, [
						box,
						data.icon(`d-${deviceKind(d.name)}`, 'cx-icon u-glyph'),
						E('span', { class: 'ew-parental-device-text' }, [
							E('strong', {}, [ d.name ]),
							d.note ? E('small', {}, [ d.note ]) : '',
							priv ? E('small', {}, [ _('Private address — this device may change it.') ]) : ''
						])
					]);
				}) : [ E('p', { class: 'u-muted' }, [ _('No matching devices.') ]) ]));
				count.textContent = selected.size ? _('%d selected').format(selected.size) : _('None selected');
			};
			search.addEventListener('input', paintPicker);
			paintPicker();
			const pickerHelp = E('p', { class: 'u-muted ew-parental-picker-help' });
			const syncPickerHelp = () => {
				const scope = f.values().scope;
				pickerHelp.textContent = scope === 'person'
					? _('Blocks this person\'s devices on whichever network they use. Only outgoing requests are blocked; incoming traffic may still get through. Private addresses may change.')
					: _('Only requests sent from these devices are blocked. Incoming traffic and devices using a different address may still get through.');
			};
			picker.append(
				E('div', { class: 'ew-parental-picker-head' }, [ pickerTitle, count ]),
				search, list, pickerHelp
			);
			const syncScopeWording = () => {
				const scope = f.values().scope;
				const w = wordsFor(scope);
				nameField.ctl.placeholder = w.placeholder;
				pickerTitle.textContent = w.devices;
				picker.setAttribute('aria-label', w.devices);
				syncPickerHelp();
			};
			scopeField.ctl.addEventListener('change', syncScopeWording);
			f.add({
				key: 'macs', label: '', cls: 'ew-parental-devices-row', ctl: picker,
				show: (v) => v.scope === 'devices' || v.scope === 'person',
				get: () => known.filter((d) => selected.has(d.mac)).map((d) => d.mac),
				validate: (v, all) => (all.scope !== 'devices' && all.scope !== 'person') || chosen(all).length ? null : _('Select at least one device.')
			});
			f.input('more', _('Other MAC addresses'), '', {
				show: (v) => v.scope === 'devices' || v.scope === 'person', placeholder: '02:00:00:00:00:01',
				help: _('Use this only if the device is not listed. Separate addresses with spaces.'),
				validate: (v) => data.splitList(v).every((m) => data.MAC.test(m)) ? null : _('Enter valid MAC addresses separated by spaces.')
			});
			const dnsField = f.select('dns', _('DNS filter'), p?.dns || 'off', [
				[ 'off', _('Off') ],
				[ 'standard', _('Standard') ],
				[ 'kids', _('Kids') ],
				[ 'strict', _('Strict') ]
			], {
				show: (v) => v.scope === 'devices' || v.scope === 'person'
			});
			const DNS_ICONS = { off: 'circle-dashed', standard: 'shield', kids: 'users', strict: 'lock' };
			const dnsText = (v) => (DNS_HELP[v] || DNS_HELP.off) + ' ' + DNS_DELAY;
			const dnsState = s.dns || {};
			const dnsUnavailable = !dnsState.installed || !dnsState.paired || dnsState.available === false;
			const dnsHelp = E('p', { class: 'u-fhelp ew-parental-dns-hint' });
			const syncDnsHelp = () => {
				if (dnsUnavailable) {
					dnsHelp.className = 'u-fhelp ew-parental-dns-hint ew-parental-dns-warn';
					dnsHelp.replaceChildren(data.icon('triangle-alert'), E('span', {}, [
						_('The saved DNS filter level is not applied now. It needs AdGuard Home. '),
						E('a', { href: L.url('admin/settings/protection') }, [ _('Open Protection') ])
					]));
					return;
				}
				const v = dnsField.ctl.value in DNS_ICONS ? dnsField.ctl.value : 'off';
				dnsHelp.className = `u-fhelp ew-parental-dns-hint ew-parental-dns-${v}`;
				dnsHelp.replaceChildren(data.icon(DNS_ICONS[v]), E('span', {}, [ dnsText(v) ]));
			};
			syncDnsHelp();
			dnsField.row.querySelector('.u-fctl').appendChild(dnsHelp);
			dnsField.ctl.addEventListener('change', syncDnsHelp);
			if (dnsUnavailable) dnsField.ctl.disabled = true;

			const schedBox = E('div', { class: 'ew-parental-schedules' });
			const paintSchedules = () => {
				const blocks = schedules.map((w, idx) => {
					const sf = new set.Form(() => {
						const sv = sf.values();
						w.days = sv.days || [];
						w.enabled = sv.enabled !== false;
						f.changed();
					});
					const dayBox = E('div', { class: 'ew-parental-days', role: 'group', 'aria-label': _('Days') });
					const paintDays = () => {
						const on = new Set(w.days || []);
						dayBox.replaceChildren(...DAY_CHOICES.map(([ d, label ]) => E('button', {
							type: 'button', class: 'ew-parental-day', 'aria-pressed': on.has(d) ? 'true' : 'false',
							click: () => {
								if (on.has(d)) on.delete(d); else on.add(d);
								w.days = DAYS.filter((x) => on.has(x));
								paintDays();
								sf.changed();
							}
						}, [ label ])));
					};
					sf.add({
						key: 'days', ctl: dayBox,
						get: () => (w.days || []).slice(),
						validate: (v) => v && v.length ? null : _('Choose at least one day.')
					}, _('Days'));
					paintDays();
					const startForm = new set.Form(() => {
						w.start = startForm.values().start;
						f.changed();
					});
					startForm.input('start', _('Pause at'), w.start, { type: 'time', validate: data.vHHMM, cls: 'ew-parental-time' });
					const endForm = new set.Form(() => {
						w.end = endForm.values().end;
						f.changed();
					});
					endForm.input('end', _('Resume at'), w.end, { type: 'time', validate: data.vHHMM, cls: 'ew-parental-time' });
					sf.add({
						key: 'times', label: '', cls: 'ew-parental-times-row',
						ctl: E('div', { class: 'ew-parental-times' }, [ startForm.node, endForm.node ]),
						get: () => [ w.start, w.end ]
					});
					sf.check('enabled', '', w.enabled !== false, _('Enabled'));
					return E('div', { class: 'ew-parental-schedule' }, [
						E('div', { class: 'ew-parental-schedule-head' }, [
							E('strong', {}, [ data.icon('clock'), _('Schedule %d').format(idx + 1) ]),
							E('button', { type: 'button', class: 'btn u-bad', 'aria-label': _('Remove schedule %d').format(idx + 1), click: () => {
								schedules.splice(idx, 1);
								paintSchedules();
								f.changed();
							} }, [ data.icon('trash-2'), _('Remove') ])
						]),
						sf.node
					]);
				});
				const add = E('button', { type: 'button', class: 'btn', 'aria-label': _('Add schedule'), click: () => {
					schedules.push({ id: '', profile: p?.id || '', days: [ 'mon', 'tue', 'wed', 'thu', 'fri' ], start: '22:00', end: '07:00', enabled: true });
					paintSchedules();
					f.changed();
				} }, [ data.icon('plus'), _('Add') ]);
				schedBox.replaceChildren(
					E('div', { class: 'ew-parental-schedules-head' }, [ E('strong', {}, [ data.icon('calendar-days'), _('Schedules') ]), add ]),
					...(schedules.length ? blocks : [ E('p', { class: 'u-muted' }, [ _('No schedules. Access stays allowed until paused.') ]) ])
				);
			};
			f.add({
				key: 'schedules', label: '', cls: 'ew-parental-sched-row', ctl: schedBox,
				get: () => schedules.map((w) => ({
					id: w.id || '', days: (w.days || []).slice(), start: w.start, end: w.end, enabled: w.enabled !== false
				})),
				validate: (v) => {
					for (const w of v || []) {
						if (!w.days || !w.days.length) return _('Choose at least one day for each schedule.');
						if (data.vHHMM(w.start) || data.vHHMM(w.end)) return _('Enter a time (HH:MM) for each schedule.');
						if (w.start === w.end) return _('Start and end times must differ.');
					}
					return null;
				}
			});
			paintSchedules();

			const buildConfig = (v) => {
				const base = configFromStatus(state.status);
				let id = p ? p.id : '';
				if (!id) {
					const prefix = v.scope === 'person' ? 'p_person' : 'p_' + text(v.network).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 24);
					id = prefix;
					let n = 2;
					while (base.profiles.some((x) => x.id === id)) { id = prefix + '_' + n; n++; }
				}
				const profile = {
					id, name: text(v.name), network: v.scope === 'person' ? '' : text(v.network), scope: v.scope,
					macs: (v.scope === 'devices' || v.scope === 'person') ? chosen(v) : [],
					dns: (v.scope === 'devices' || v.scope === 'person') ? text(v.dns) : ''
				};
				const windows = (v.schedules || []).map((w) => ({
					id: w.id || '', profile: id, days: (w.days || []).slice(),
					start: text(w.start), end: text(w.end), enabled: w.enabled !== false
				}));
				if (from && profile.macs.includes(text(addMac).toLowerCase()))
					base.profiles = base.profiles.map((x) => x.id !== from.id ? x
						: { ...x, macs: x.macs.filter((m) => text(m).toLowerCase() !== text(addMac).toLowerCase()) });
				if (p) {
					base.profiles = base.profiles.map((x) => x.id === p.id ? profile : x);
					base.windows = base.windows.filter((w) => w.profile !== p.id).concat(windows);
				} else {
					base.profiles.push(profile);
					base.windows = base.windows.concat(windows);
				}
				return base;
			};

			syncScopeWording();
			state.openDrawer = true;
			cui.drawer(title, (close) => {
				const done = () => {
					state.openDrawer = false;
					close();
					refreshAndPaint();
				};
				const editor = set.editor({
					title, form: f, creating, applyLabel: creating ? _('Add profile') : null,
					back: done, saved: done,
					save: async (v) => {
						const config = buildConfig(v);
						const enabled = creating ? true : state.status.enabled === true;
						const wasEnabled = state.status.enabled === true;
						const ok = await reviewAndApply(config, enabled, {
							okLabel: creating ? _('Add profile') : _('Save changes'), wasEnabled,
							unchanged: () => sameConfig(config, buildConfig(f.values()))
						});
						if (!ok) throw new Error(_('Changes were not saved.'));
						state.message = creating ? _('Added %s.').format(text(v.name))
							: enabled && !wasEnabled ? _('Parental controls are on.') : _('Changes saved.');
						return false;
					},
					remove: p ? async () => {
						const config = configFromStatus(state.status);
						config.profiles = config.profiles.filter((x) => x.id !== p.id);
						config.windows = config.windows.filter((w) => w.profile !== p.id);
						// Controls need a profile, so removing the last one also turns them off.
						const enabled = state.status.enabled === true && config.profiles.length > 0;
						let r;
						try { r = await callReview(config, enabled, callerIp()); }
						catch (e) { throw new Error(_('Could not review these changes.')); }
						if (!r || r.ok !== true) throw new Error(errorText(r));
						let res;
						try { res = await callApply(config, enabled, true, r.fingerprint, callerIp()); }
						catch (e) { throw new Error(_('The router did not answer. Check the connection and try again.')); }
						if (!res || res.ok !== true) throw new Error(errorText(res));
						state.message = _('Removed %s.').format(p.name);
						return false;
					} : null,
					removeLabel: _('Remove Profile'),
					removeText: p ? (() => {
						const n = wins.length;
						const ask = n ? _('Remove %s? Its %d %s will also be removed.').format(p.name, n, plural(n, _('schedule'), _('schedules')))
							: _('Remove %s? This cannot be undone.').format(p.name);
						const last = state.status.enabled === true && configFromStatus(state.status).profiles.length === 1;
						return last ? `${ask} ${_('It is the last profile, so parental controls will turn off.')}` : ask;
					})() : null
				});
				editor.classList.add('ew-parental-editor');
				if (offerChanged) {
					f.markClean({ ...f.values(), macs: savedMacs });
					f.changed();
				}
				const removeBtn = editor.querySelector('.u-frow .u-link.u-bad');
				if (removeBtn) removeBtn.prepend(data.icon('trash-2'));
				return editor;
			}, () => {
				if (!state.openDrawer) return;
				state.openDrawer = false;
				if (root.isConnected) paint();
			});
		};

		const rowButton = (label, icon, fn, cls) => E('button', {
			type: 'button', class: `btn${cls ? ' ' + cls : ''}`, disabled: state.busy ? '' : null,
			keydown: (ev) => ev.stopPropagation(),
			click: (ev) => { ev.stopPropagation(); if (!state.busy) fn(); }
		}, [ icon ? data.icon(icon) : '', label ]);

		const paint = () => {
			const s = state.status;
			const nodes = [];
			if (state.failed && !s) {
				nodes.push(E('header', { class: 'ew-parental-head' }, [ E('h2', {}, [ _('Parental Controls') ]) ]));
				nodes.push(E('p', { class: 'alert-message error', role: 'alert' }, [ state.error || READ_ERROR ]));
				nodes.push(E('button', { type: 'button', class: 'btn', click: () => refreshAndPaint() }, [ _('Refresh') ]));
				root.replaceChildren(...nodes);
				return;
			}
			if (!s) {
				nodes.push(E('header', { class: 'ew-parental-head' }, [ E('h2', {}, [ _('Parental Controls') ]) ]));
				nodes.push(E('p', { class: 'u-muted' }, [ _('Parental controls are not available on this router.') ]));
				root.replaceChildren(...nodes);
				return;
			}
			const profiles = s.config?.profiles || [];
			const windows = s.config?.windows || [];
			const pausedCount = (s.active || []).length;
			const pnoun = plural(profiles.length, _('profile'), _('profiles'));
			const summary = s.enabled
				? _('%d %s · %d paused').format(profiles.length, pnoun, pausedCount)
				: _('%d %s saved').format(profiles.length, pnoun);

			const statusActions = [];
			if (!state.readOnly) {
				const sw = E('input', { type: 'checkbox', class: 'u-toggle', role: 'switch', 'aria-label': _('Parental controls'),
					checked: s.enabled ? '' : null, disabled: state.busy ? '' : null,
					change: async (ev) => {
						if (ev.target.checked) {
							await turnOn();
							if (!state.status?.enabled) ev.target.checked = false;
						} else {
							await turnOff();
							if (state.status?.enabled) ev.target.checked = true;
						}
					} });
				statusActions.push(E('label', { class: 'u-fcheck ew-parental-switch' }, [ sw ]));
				statusActions.push(E('button', { type: 'button', class: 'btn', disabled: state.busy ? '' : null,
					click: () => edit(null) }, [ data.icon('plus'), _('Add person or group') ]));
				if (s.recovery || (s.enabled && s.boot !== false && (s.runtime?.last_error || !s.checked || !s.cron?.present)))
					statusActions.push(E('button', { type: 'button', class: 'btn', disabled: state.busy ? '' : null,
						click: () => run(() => callRecover(), _('Parental controls were refreshed.')) }, [ data.icon('refresh-cw'), _('Repair') ]));
			}
			const clk = clockText(s);
			nodes.push(E('header', { class: 'ew-parental-head' }, [ E('h2', {}, [ _('Parental Controls') ]) ]));
			nodes.push(set.box(null, null, E('div', { class: 'ew-parental-status-card' }, [
				E('div', { class: 'ew-parental-status-text' }, [
					E('strong', {}, [ s.enabled ? _('Parental controls are on') : _('Parental controls are off') ]),
					E('div', { class: 'ew-parental-status-meta' }, [
						E('span', {}, [ summary ]),
						clk ? E('span', { class: 'ew-parental-line-sub' }, [ '· ' + clk ]) : ''
					])
				]),
				statusActions.length ? E('div', { class: 'ew-parental-status-actions' }, statusActions) : ''
			])));

			if (s.drift || s.recovery || (s.enabled && (!s.cron?.present || s.checked === false))) {
				nodes.push(E('p', { class: 'alert-message warning', role: 'alert' }, [
					s.drift ? ERROR_TEXT.drift : s.recovery ? ERROR_TEXT.recovery : s.boot === false
						? _('Saved profiles are inactive. Review them before turning controls back on.')
						: _('Access rules could not be verified. Check the network and schedule service.')
				]));
			}
			for (const w of (s.warnings || []))
				nodes.push(E('p', { class: 'alert-message warning', role: 'alert' }, [ text(w.message || w.code) ]));
			if (s.table?.error === 'nft_missing') {
				nodes.push(E('p', { class: 'alert-message warning', role: 'alert' }, [ _('Install nftables before turning on parental controls.') ]));
			}
			if (s.offload?.active) {
				nodes.push(E('p', { class: 'alert-message warning', role: 'alert' }, [
					_('Flow offloading is on. Turn off software and hardware flow offloading in '),
					E('a', { href: L.url('admin/network/firewall') }, [ _('Firewall settings') ]),
					_(' before using parental controls.')
				]));
			}
			if (s.dns && !s.dns.applied && s.dns.message) {
				const link = s.dns.state === 'not_installed' || s.dns.state === 'not_paired';
				nodes.push(E('p', { class: 'alert-message warning', role: 'alert' }, [
					s.dns.message,
					link ? ' ' : '',
					link ? E('a', { href: L.url('admin/settings/protection') }, [ _('Open Protection') ]) : ''
				]));
			}
			if (state.error) nodes.push(E('p', { class: 'alert-message error', role: 'alert' }, [ state.error ]));
			if (state.message) nodes.push(E('p', { class: 'alert-message success', role: 'status' }, [ state.message ]));
			if (state.readOnly)
				nodes.push(E('p', { class: 'u-muted' }, [ _('Read-only access. Changing parental controls requires administrator write access.') ]));

			const activeBy = Object.create(null);
			for (const a of (s.active || [])) activeBy[a.profile] = a;
			const netLabel = (name) => {
				const n = (s.networks || []).find((x) => x.name === name);
				return n?.device ? `${n.name} (${n.device})` : name;
			};
			const deviceLabel = (mac) => {
				const lower = text(mac).toLowerCase();
				const lease = state.leases.find((l) => text(l.macaddr).toLowerCase() === lower);
				return lease ? (text(lease.hostname) || text(lease.ipaddr) || lower) : lower;
			};
			const scopeLabel = (p) => {
				if (p.scope !== 'devices' && p.scope !== 'person') return _('Whole network');
				const names = (p.macs || []).map(deviceLabel).filter(Boolean);
				if (!names.length) return p.scope === 'person' ? _('Person\'s devices') : _('Selected devices');
				return names.length <= 2 ? names.join(', ') : _('%s +%d').format(names[0], names.length - 1);
			};
			const statusCell = (p) => {
				const active = activeBy[p.id];
				const allowed = s.allows?.[p.id] > s.time;
				let label, cls = '', icon = '';
				if (allowed) {
					const mins = Math.max(1, Math.ceil((s.allows[p.id] - s.time) / 60)), end = endsAt(s, mins);
					label = end ? _('Allowed until %s').format(end) : _('Allowed for %d more minutes').format(mins);
					cls = 'info'; icon = 'clock';
				}
				else if (active) {
					if (s.checked === false) { label = _('Pause not verified'); cls = 'warn'; icon = 'triangle-alert'; }
					else if (p.scope === 'devices' || p.scope === 'person') { label = _('Outgoing requests restricted'); cls = 'warn'; icon = 'ban'; }
					else { label = _('Paused'); cls = 'warn'; icon = 'pause'; }
				} else label = _('Active');
				const main = cls ? E('span', { class: `u-chip ${cls}` }, [ data.icon(icon), label ])
					: E('span', { class: 'ew-parental-active' }, [ data.icon('circle-check'), label ]);
				const detail = active ? pauseText(s, active) : '';
				return detail ? E('div', { class: 'u-two' }, [ main, E('small', {}, [ detail ]) ]) : main;
			};
			const actionCell = (p) => {
				if (state.readOnly || !s.enabled || s.boot === false) return '';
				const active = activeBy[p.id];
				const manual = active && active.reasons.includes('manual');
				const allowed = s.allows?.[p.id] > s.time;
				const actions = [];
				if (manual || allowed) {
					actions.push(rowButton(allowed ? _('End temporary access') : _('Resume'),
						allowed ? 'rotate-ccw' : 'play', () => resumeProfile(p, allowed),
						allowed ? 'ew-parental-btn-pause' : 'ew-parental-btn-resume'));
				} else {
					actions.push(rowButton(_('Pause'), 'pause', () => pauseProfile(p), 'ew-parental-btn-pause'));
					if (active?.schedule) actions.push(rowButton(_('Allow temporarily'), 'clock', () => allowTemporarily(p), 'ew-parental-btn-allow'));
				}
				return E('div', { class: 'ew-parental-actions' }, actions);
			};
			const scheduleCell = (p) => {
				const ws = windows.filter((w) => w.profile === p.id);
				return ws.length ? E('div', { class: 'u-two' }, ws.map((w) => E('span', { class: 'ew-parental-line' }, [
					data.icon('clock'), scheduleText(w)
				]))) : _('No schedule');
			};
			const cols = [
				[ _('Name'), (p) => E('strong', {}, [ p.name ]), 'ew-p-name' ],
				[ _('Status'), statusCell, 'ew-p-status' ],
				[ _('Network'), (p) => E('div', { class: 'u-two' }, [
					E('span', { class: 'ew-parental-line' }, [ data.icon('network'), p.scope === 'person' ? _('Any network') : netLabel(p.network) ]),
					E('small', { class: 'ew-parental-line ew-parental-line-sub' }, [
						SCOPE_ICONS[p.scope] && p.scope !== 'network' ? data.icon(SCOPE_ICONS[p.scope]) : '', scopeLabel(p)
					])
				]), 'ew-p-net' ],
				[ _('Schedule'), scheduleCell, 'ew-p-sched' ]
			];
			if (!state.readOnly) cols.push([ '', actionCell, 'ew-p-action' ]);
			const table = set.table(cols, profiles, !state.readOnly ? (p) => edit(p) : null,
				_('No profiles yet. Add a person, a group of devices, or a whole network.'));

			nodes.push(set.box(_('Profiles'), null, table, null));
			root.replaceChildren(...nodes);
		};

		let observedTimer = null;
		let observedDirty = false;
		const updateObserved = async () => {
			try {
				const s = await callStatus();
				if (!s) return;
				if (!root.isConnected) {
					if (observedTimer) { window.clearInterval(observedTimer); observedTimer = null; }
					return;
				}
				state.status = s;
				if (state.openDrawer || state.busy) return;
				if (root.contains(document.activeElement)) { observedDirty = true; return; }
				observedDirty = false;
				paint();
			} catch (e) {}
		};
		root.addEventListener('focusout', () => {
			if (!observedDirty) return;
			window.setTimeout(() => {
				if (!root.contains(document.activeElement) && !state.openDrawer && !state.busy) {
					observedDirty = false;
					paint();
				}
			}, 0);
		});
		observedTimer = window.setInterval(updateObserved, 30000);

		paint();
		if (selected && !state.readOnly && state.status) {
			const owner = (state.status.config?.profiles || []).find((p) =>
				(p.macs || []).some((m) => text(m).toLowerCase() === selected));
			if (owner) edit(owner, null, selected);
			else edit(null, selected);
		}
		return root;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
