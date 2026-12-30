'use strict';
'require view';
'require rpc';
'require ui';
'require cortex.set as set';

/*
 * Settings > Parental Controls.
 * Network pause policy only; DNS and firewall settings are not edited here.
 * Licensed under the GNU General Public License v2.0 only.
 */

const callStatus = rpc.declare({ object: 'easywrt.parental', method: 'status' });
const callReview = rpc.declare({ object: 'easywrt.parental', method: 'review', params: ['config', 'enabled'] });
const callApply = rpc.declare({ object: 'easywrt.parental', method: 'apply', params: ['config', 'enabled', 'confirm', 'fingerprint'] });
const callPause = rpc.declare({ object: 'easywrt.parental', method: 'pause', params: ['profile', 'minutes', 'confirm'] });
const callResume = rpc.declare({ object: 'easywrt.parental', method: 'resume', params: ['profile', 'confirm', 'minutes'] });
const callDisable = rpc.declare({ object: 'easywrt.parental', method: 'disable', params: ['confirm'] });
const callRecover = rpc.declare({ object: 'easywrt.parental', method: 'recover' });

const DAYS = [ 'sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat' ];
const DAY_LABEL = { sun: _('Sun'), mon: _('Mon'), tue: _('Tue'), wed: _('Wed'), thu: _('Thu'), fri: _('Fri'), sat: _('Sat') };
const DAY_NAMES = [ _('Sunday'), _('Monday'), _('Tuesday'), _('Wednesday'), _('Thursday'), _('Friday'), _('Saturday') ];
const PAUSE_CHOICES = [ 30, 60, 120, 240 ];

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

function errorText(r) {
	if (r && Array.isArray(r.blockers) && r.blockers.length)
		return r.blockers.map((b) => text(b.message || b.code)).filter(Boolean).join(' ');
	const code = text(r && r.error);
	return ERROR_TEXT[code] || (code ? _('The router did not complete the change (%s).').format(code) : _('The router did not complete the change.'));
}

async function routeWritable() {
	if (typeof ui === 'undefined' || !ui.menu || typeof ui.menu.load !== 'function') return false;
	try {
		const tree = await ui.menu.load();
		const node = [ 'admin', 'settings', 'parental' ].reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false && node.readonly !== true;
	} catch (e) { return false; }
}

function draftFromStatus(s) {
	return {
		enabled: s?.enabled === true,
		profiles: (s?.config?.profiles || []).map((p) => ({ id: p.id, name: p.name || '', network: p.network || '', scope: p.scope || 'network', macs: (p.macs || []).join(', ') })),
		windows: (s?.config?.windows || []).map((w) => ({
			id: w.id || '', profile: w.profile || '',
			days: Array.isArray(w.days) ? w.days.slice() : [],
			start: w.start || '22:00', end: w.end || '07:00', enabled: w.enabled !== false
		}))
	};
}

function draftConfig(d) {
	return {
		profiles: d.profiles.map((p) => ({ id: p.id, name: text(p.name), network: text(p.network), scope: p.scope,
			macs: p.scope === 'devices' ? p.macs.split(/[,\s]+/).filter(Boolean) : [] })),
		windows: d.windows.map((w) => ({ id: w.id, profile: w.profile, days: w.days.slice(),
			start: text(w.start), end: text(w.end), enabled: w.enabled !== false }))
	};
}

function sameDraft(a, b) { return JSON.stringify(draftConfig(a)) === JSON.stringify(draftConfig(b)); }

function memberFields(profile, state, paint) {
	const devices = profile.scope === 'devices';
	return [
		E('label', {}, [ _('Applies to'), E('select', { class: 'cbi-input-select', 'aria-label': _('Applies to'),
			disabled: state.readOnly ? '' : null, change: (ev) => {
				profile.scope = ev.target.value;
				state.review = null;
				paint();
			} }, [
				E('option', { value: 'network', selected: devices ? null : '' }, [ _('Whole network') ]),
				E('option', { value: 'devices', selected: devices ? '' : null }, [ _('Selected devices') ])
			]) ]),
		devices ? E('label', {}, [ _('Device MAC addresses'), E('input', { class: 'cbi-input-text', type: 'text',
			value: profile.macs, disabled: state.readOnly ? '' : null, 'aria-label': _('Device MAC addresses'),
			placeholder: _('Separate addresses with commas'), input: (ev) => { profile.macs = ev.target.value; state.review = null; }
		}) ]) : '',
		devices ? E('p', { class: 'u-warn' }, [ _('Device coverage is limited. Only requests sent from these MAC addresses are blocked. Incoming traffic and devices using a different address may still get through.') ]) : ''
	];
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
		parts.push(mins ? _('Manual pause, about %d min left').format(mins) : _('Manual pause'));
	}
	if (a.reasons.includes('schedule')) parts.push(_('Paused by schedule'));
	return parts.join('; ');
}

function confirmAction(title, message, okLabel) {
	if (typeof ui === 'undefined' || typeof ui.showModal !== 'function') {
		return Promise.resolve(typeof window !== 'undefined' && typeof window.confirm === 'function' && window.confirm(message));
	}
	return new Promise((resolve) => {
		let done = false;
		const close = (val) => {
			if (done) return;
			done = true;
			ui.hideModal();
			resolve(val);
		};
		ui.showModal(title, [
			E('p', {}, [ message ]),
			E('div', { class: 'right' }, [
				E('button', { type: 'button', class: 'btn', click: () => close(false) }, [ _('Cancel') ]),
				E('button', { type: 'button', class: 'btn primary', click: () => close(true) }, [ okLabel ])
			])
		]);
	});
}

function scheduleRow(s, state, w, paint) {
	const row = E('div', { class: 'ew-setting' });
	const days = E('div', { class: 'ew-actions ew-days', role: 'group', 'aria-label': _('Days') }, DAYS.map((d) => {
		const box = E('input', { type: 'checkbox', disabled: state.readOnly ? '' : null, checked: w.days.includes(d) ? '' : null,
			change: (ev) => {
				if (ev.target.checked) { if (!w.days.includes(d)) w.days.push(d); }
				else w.days = w.days.filter((x) => x !== d);
				state.review = null;
			} });
		return E('label', { class: 'u-fcheck' }, [ box, E('span', {}, [ DAY_LABEL[d] ]) ]);
	}));
	const start = E('input', { type: 'text', class: 'cbi-input-text', value: w.start, placeholder: '22:00',
		'aria-label': _('Start time'), disabled: state.readOnly ? '' : null, input: (ev) => { w.start = ev.target.value; state.review = null; } });
	const end = E('input', { type: 'text', class: 'cbi-input-text', value: w.end, placeholder: '07:00',
		'aria-label': _('End time'), disabled: state.readOnly ? '' : null, input: (ev) => { w.end = ev.target.value; state.review = null; } });
	row.append(
		E('div', { class: 'ew-actions ew-schedule-times' }, [
			E('label', {}, [ _('From'), start ]),
			E('label', {}, [ _('To'), end ]),
			E('span', { class: 'u-muted' }, [ _('Overnight times end on the next day.') ])
		]),
		days
	);
	if (!state.readOnly) {
		row.append(E('button', { type: 'button', class: 'btn', click: () => {
			state.draft.windows = state.draft.windows.filter((x) => x !== w);
			state.review = null;
			paint();
		} }, [ _('Remove schedule') ]));
	}
	return row;
}

return view.extend({
	async load() {
		let status = null;
		try { status = await callStatus(); } catch (e) { status = null; }
		try { await set.useStyles(); } catch (e) {}
		const readOnly = !(await routeWritable());
		return { status, readOnly };
	},

	render(loaded) {
		const state = {
			status: loaded?.status || null,
			readOnly: loaded?.readOnly !== false,
			draft: draftFromStatus(loaded?.status),
			review: null,
			busy: false,
			message: '',
			error: ''
		};
		const root = E('div', { class: 'u-set ew-parental' });
		const fromClient = new URLSearchParams(window.location.hash.slice(1)).get('device');
		let selected = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(fromClient) ? fromClient : '';

		const refresh = async () => {
			try {
				const s = await callStatus();
				state.status = s;
				state.draft = draftFromStatus(s);
				state.review = null;
			} catch (e) { state.error = _('Could not read parental controls state.'); }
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

		const paint = () => {
			const s = state.status;
			const nodes = [];
			nodes.push(E('header', { class: 'ew-head' }, [ E('h2', {}, [ _('Parental Controls') ]) ]));
			if (!s) {
				nodes.push(E('p', { class: 'u-muted' }, [ _('Parental controls are not available on this router.') ]));
				root.replaceChildren(...nodes);
				return;
			}
			nodes.push(E('p', { class: 'u-muted' }, [
				_('Pause routed access for a whole network or restrict requests from selected devices. Devices on the same network can still reach each other. DNS filtering is separate.')
			]));
			if (s.drift || s.recovery || (s.enabled && (!s.cron?.present || s.checked === false)))
				nodes.push(E('p', { class: 'alert-message warning', role: 'alert' }, [
					s.drift ? ERROR_TEXT.drift : s.recovery ? ERROR_TEXT.recovery : s.boot === false ? _('Saved profiles are inactive. Review them before turning controls back on.') : _('Access rules could not be verified. Check the network and schedule service.')
				]));
			if (s.table?.error === 'nft_missing') {
				nodes.push(E('p', { class: 'alert-message warning', role: 'alert' }, [ _('Install nftables before turning on parental controls.') ]));
			} else if (s.offload?.active) {
				nodes.push(E('p', { class: 'alert-message warning', role: 'alert' }, [
					_('Flow offloading is on. Turn off software and hardware flow offloading in '),
					E('a', { href: L.url('admin/network/firewall') }, [ _('Firewall settings') ]),
					_(' before using parental controls.')
				]));
			}
			const clk = clockText(s);
			if (clk) nodes.push(E('p', { class: 'u-muted' }, [ clk ]));
			if (state.error) nodes.push(E('p', { class: 'alert-message error', role: 'alert' }, [ state.error ]));
			if (state.message) nodes.push(E('p', { class: 'alert-message success', role: 'status' }, [ state.message ]));
			if (state.readOnly)
				nodes.push(E('p', { class: 'u-muted' }, [ _('Read-only access. Changing parental controls requires administrator write access.') ]));

			const activeBy = {};
			for (const a of (s.active || [])) activeBy[a.profile] = a;

			nodes.push(E('h3', {}, [ _('Network profiles') ]));
			if (!state.draft.profiles.length)
				nodes.push(E('p', { class: 'u-muted' }, [ _('No network profiles yet. Add a network to pause it.') ]));
			for (const p of state.draft.profiles) {
				const active = activeBy[p.id];
				const manual = active && active.reasons.includes('manual');
				const allowed = s.allows?.[p.id] > s.time;
				const saved = s.config.profiles.find((x) => x.id === p.id);
				const row = E('div', { class: 'ew-setting ew-parental-profile' });
				const nameInput = E('input', { type: 'text', class: 'cbi-input-text', value: p.name, 'aria-label': _('Profile name'),
					disabled: state.readOnly ? '' : null, input: (ev) => { p.name = ev.target.value; state.review = null; } });
				const netSelect = E('select', { class: 'cbi-input-select', 'aria-label': _('Network'),
					disabled: state.readOnly ? '' : null, change: (ev) => { p.network = ev.target.value; state.review = null; } },
					(s.networks || []).map((n) => E('option', { value: n.name, selected: n.name === p.network ? '' : null },
						[ n.device ? `${n.name} (${n.device})` : n.name ])));
				if (!(s.networks || []).some((n) => n.name === p.network) && p.network)
					netSelect.append(E('option', { value: p.network, selected: '' }, [ p.network ]));
				row.append(
					E('div', { class: 'ew-actions ew-parental-fields' }, [
						E('label', {}, [ _('Name'), nameInput ]),
						E('label', {}, [ _('Network'), netSelect ]),
						...memberFields(p, state, paint)
					]),
					E('div', { class: 'ew-parental-state' }, [
						E('strong', {}, [ !saved ? _('Not saved') : allowed ? _('Allowed for %d more minutes').format(Math.ceil((s.allows[p.id] - s.time) / 60)) :
							active ? (s.checked === false ? _('Pause not verified') : saved.scope === 'devices' ? _('Outgoing requests restricted') : _('Paused')) : _('Not paused') ]),
						active ? E('span', { class: 'u-muted' }, [ ' — ' + pauseText(s, active) ]) : ''
					])
				);
				if (!state.readOnly) {
					const actions = E('div', { class: 'ew-actions' });
					if (s.enabled && s.boot !== false && saved) {
						const mins = E('select', { class: 'cbi-input-select', 'aria-label': _('Pause length') },
							PAUSE_CHOICES.map((m) => E('option', { value: String(m), selected: m === 60 ? '' : null },
								[ _('%d minutes').format(m) ])));
						actions.append(mins, E('button', { type: 'button', class: 'btn', disabled: state.busy ? '' : null,
							click: async () => {
								const m = Number(mins.value);
								const ok = await confirmAction(_('Pause access?'),
									saved.scope === 'devices'
										? _('Block requests from %s on %s for %d minutes? This will not block all incoming traffic.').format(saved.name, saved.network, m)
										: _('Pause routed traffic on %s for %d minutes? Devices on the same network can still reach each other.').format(saved.name, m),
									_('Pause'));
								if (!ok) return;
								await run(() => callPause(p.id, m, true), _('Applied the restriction for %s.').format(saved.name));
							} }, [ _('Pause') ]));
						if (active?.schedule && !manual)
							actions.append(E('button', { type: 'button', class: 'btn', disabled: state.busy ? '' : null,
								click: async () => {
									const m = Number(mins.value);
									if (await confirmAction(_('Allow temporary access?'),
										_('Skip this schedule for %s for %d minutes? Other firewall rules still apply.').format(saved.name, m), _('Allow')))
										await run(() => callResume(p.id, true, m), _('Temporary access allowed.'));
								} }, [ _('Allow temporarily') ]));
						if (manual || allowed)
							actions.append(E('button', { type: 'button', class: 'btn', disabled: state.busy ? '' : null,
								click: async () => {
									const ok = await confirmAction(allowed ? _('End temporary access?') : _('Resume access?'),
										_('Use the saved rules for %s? If a schedule is active, the restriction stays in place until the schedule ends.').format(saved.name),
										_('Confirm'));
									if (!ok) return;
									await run(() => callResume(p.id, true, 0), (r) => r.still_paused
										? _('%s is still restricted by a schedule.').format(saved.name)
										: _('Resumed %s.').format(saved.name));
								} }, [ allowed ? _('End temporary access') : _('Resume') ]));
					}
					actions.append(E('button', { type: 'button', class: 'btn', disabled: state.busy ? '' : null,
						click: () => {
							state.draft.profiles = state.draft.profiles.filter((x) => x !== p);
							state.draft.windows = state.draft.windows.filter((w) => w.profile !== p.id);
							state.review = null;
							paint();
						} }, [ _('Remove profile') ]));
					row.append(actions);
				}
				nodes.push(row);

				const wins = state.draft.windows.filter((w) => w.profile === p.id);
				if (wins.length) {
					nodes.push(E('div', { class: 'ew-parental-windows' }, wins.map((w) => scheduleRow(s, state, w, paint))));
				}
				if (!state.readOnly) {
					nodes.push(E('div', { class: 'ew-actions' }, [
						E('button', { type: 'button', class: 'btn', disabled: state.busy ? '' : null,
							click: () => {
								state.draft.windows.push({ id: '', profile: p.id, days: [ 'mon', 'tue', 'wed', 'thu', 'fri' ],
									start: '22:00', end: '07:00', enabled: true });
								state.review = null;
								paint();
							} }, [ _('Add schedule') ])
					]));
				}
			}

			if (!state.readOnly) {
				const newName = E('input', { type: 'text', class: 'cbi-input-text', placeholder: _('e.g. Kids Wi-Fi'), 'aria-label': _('New profile name') });
				const newNet = E('select', { class: 'cbi-input-select', 'aria-label': _('New profile network') },
					(s.networks || []).map((n) => E('option', { value: n.name }, [ n.device ? `${n.name} (${n.device})` : n.name ])));
				nodes.push(E('div', { class: 'ew-setting ew-parental-add' }, [
					selected ? E('p', { class: 'u-muted' }, [ _('New device profile for %s. Choose its network.').format(selected) ]) : '',
					E('label', {}, [ _('Profile name'), newName ]),
					E('label', {}, [ _('Network'), newNet ]),
					E('button', { type: 'button', class: 'btn', disabled: state.busy || !(s.networks || []).length ? '' : null,
						click: () => {
							const name = text(newName.value), network = newNet.value;
							if (!name || !network) { state.error = _('Enter a profile name and choose a network.'); paint(); return; }
							const base = 'p_' + network.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 24);
							let id = base, n = 2;
							while (state.draft.profiles.some((p) => p.id === id)) { id = base + '_' + n; n++; }
							state.draft.profiles.push({ id, name, network, scope: selected ? 'devices' : 'network', macs: selected });
							selected = '';
							state.draft.enabled = true;
							state.review = null;
							paint();
						} }, [ _('Add profile') ])
				]));
			}

			if (!state.readOnly) {
				const dirty = !sameDraft(state.draft, draftFromStatus(s)) || state.draft.enabled !== (s.enabled === true);
				nodes.push(E('h3', {}, [ _('Save changes') ]));
				if (dirty) nodes.push(E('p', { class: 'u-muted' }, [ _('These changes are not saved yet.') ]));
				const on = E('input', { type: 'checkbox', checked: state.draft.enabled ? '' : null,
					change: (ev) => { state.draft.enabled = ev.target.checked; state.review = null; paint(); } });
				nodes.push(E('label', { class: 'u-fcheck' }, [ on, E('span', {}, [ _('Enable parental controls') ]) ]));
				nodes.push(E('div', { class: 'ew-actions' }, [
					E('button', { type: 'button', class: 'btn primary', disabled: state.busy ? '' : null,
						click: async () => {
							if (state.busy) return;
							state.busy = true; state.error = ''; state.message = ''; state.review = null;
							paint();
							try {
								const r = await callReview(draftConfig(state.draft), state.draft.enabled === true);
								if (!r || r.ok !== true) { state.error = errorText(r); state.review = null; }
								else state.review = r;
							} catch (e) { state.error = _('Could not review these changes.'); }
							state.busy = false;
							paint();
						} }, [ _('Review changes') ]),
					s.enabled ? E('button', { type: 'button', class: 'btn', disabled: state.busy ? '' : null,
						click: async () => {
							const ok = await confirmAction(_('Turn off parental controls?'),
								_('Turn off parental controls? Saved profiles and schedules are kept, but no networks will be paused.'), _('Turn off'));
							if (ok) await run(() => callDisable(true), _('Parental controls are off. Saved profiles and schedules were kept.'));
						} }, [ _('Turn off') ]) : '',
					s.recovery || (s.enabled && s.boot !== false && (s.runtime?.last_error || !s.checked || !s.cron?.present)) ? E('button', { type: 'button', class: 'btn', disabled: state.busy ? '' : null,
						click: () => run(() => callRecover(), _('Parental controls were refreshed.')) }, [ _('Repair') ]) : ''
				]));
				if (state.review) {
					const r = state.review;
					const okLabel = state.draft.enabled ? _('Turn on parental controls') : _('Save changes');
					nodes.push(E('div', { class: 'ew-parental-review', role: 'region', 'aria-label': _('Review changes') }, [
						E('h4', {}, [ _('Review') ]),
						E('p', {}, [ state.draft.enabled
							? _('Turn on parental controls for %d network profile(s) and %d schedule(s)?').format(r.changes?.profiles ?? state.draft.profiles.length, r.changes?.windows ?? state.draft.windows.length)
							: _('Save %d network profile(s) and %d schedule(s) with parental controls off?').format(r.changes?.profiles ?? state.draft.profiles.length, r.changes?.windows ?? state.draft.windows.length) ]),
						...r.draft.profiles.map((p) => E('p', {}, [
							_('%s on %s: %s').format(p.name, p.network, p.scope === 'devices' ? p.macs.join(', ') : _('Whole network'))
						])),
						...r.draft.windows.map((w) => E('p', {}, [ _('%s: %s, %s to %s').format(
							r.draft.profiles.find((p) => p.id === w.profile)?.name, w.days.map((d) => DAY_LABEL[d]).join(', '), w.start, w.end)
						])),
						E('p', { class: 'u-muted' }, [ _('A network pause blocks routed traffic both ways. Device rules only block outgoing requests. Saving ends temporary overrides. Other firewall rules still apply.') ]),
						E('div', { class: 'ew-actions' }, [
							E('button', { type: 'button', class: 'btn primary', disabled: state.busy ? '' : null,
								click: () => run(() => callApply(draftConfig(state.draft), state.draft.enabled === true, true, r.fingerprint),
									state.draft.enabled ? _('Parental controls are on.') : _('Changes saved.') ) }, [ okLabel ]),
							E('button', { type: 'button', class: 'btn', disabled: state.busy ? '' : null,
								click: () => { state.review = null; paint(); } }, [ _('Cancel') ])
						])
					]));
				}
			}
			root.replaceChildren(...nodes);
		};

		paint();
		return root;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
