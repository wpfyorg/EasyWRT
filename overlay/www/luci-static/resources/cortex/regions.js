'use strict';
'require baseclass';
'require rpc';
'require cortex.data as data';
'require cortex.regionmap as regionmap';
'require cortex.serviceicons as icons';
'require cortex.set as set';
'require cortex.ui as cui';
'require ui';

/*
 * Traffic by region for Insights: route totals (direct, VPN, unknown) from
 * the router's sampled analytics, a destination map when cortex.regionmap
 * provides one, the region table and the per-client drill-down. All values
 * come from easywrt.analytics summary; nothing is estimated in the browser.
 * Styles: cortex/regions.css. Licensed to the public under the Apache
 * License 2.0.
 */

const callSummary = rpc.declare({
	object: 'easywrt.analytics', method: 'summary', params: [ 'days' ], nobatch: true, reject: true
});

const RANGES = [
	{ days: 1, label: _('24 h'), long: _('Last 24 hours') },
	{ days: 7, label: _('7 days'), long: _('7 days') },
	{ days: 30, label: _('30 days'), long: _('30 days') },
	{ days: 90, label: _('90 days'), long: _('90 days') }
];

const bytes = (v) => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? n : 0;
};
const count = (v) => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};
const sumBy = (list, key) => list.reduce((n, r) => n + r[key], 0);
const routeText = (v) => v > 0 ? data.fmtBytes(v) : '—';

function pctText(n, total) {
	if (!(total > 0) || !(n > 0)) return '0%';
	const p = n / total * 100;
	if (p < 0.1) return '<0.1%';
	if (n < total && p >= 99.5) return '>99%';
	return `${p >= 10 ? Math.round(p) : p.toFixed(1).replace(/\.0$/, '')}%`;
}

let displayNames;
function regionName(code) {
	if (code === 'ZZ') return _('Unknown');
	try {
		displayNames ??= new Intl.DisplayNames(undefined, { type: 'region' });
		const name = displayNames.of(code);
		if (name && name !== code) return name;
	} catch {}
	return code;
}

function cleanDevice(d) {
	if (!d || typeof d !== 'object') return null;
	const direct = bytes(d.direct), vpn = bytes(d.vpn), unknown = bytes(d.unknown);
	return {
		device: typeof d.device === 'string' && d.device.trim() ? d.device.trim() : _('Unknown device'),
		direct, vpn, unknown, connections: count(d.connections),
		total: direct + vpn + unknown
	};
}

function cleanRegions(reply) {
	const rows = [];
	const input = reply && Array.isArray(reply.regions) ? reply.regions : [];
	input.forEach((r) => {
		if (!r || typeof r !== 'object') return;
		const raw = typeof r.code === 'string' ? r.code.trim() : '';
		if (!/^[A-Za-z]{2}$/.test(raw)) return;
		const code = raw.toUpperCase();
		const direct = bytes(r.direct), vpn = bytes(r.vpn), unknown = bytes(r.unknown);
		const devices = (Array.isArray(r.devices) ? r.devices : []).map(cleanDevice).filter(Boolean)
			.sort((a, b) => b.total - a.total || a.device.localeCompare(b.device));
		rows.push({
			code, direct, vpn, unknown, connections: count(r.connections), devices, providers: r.providers, apps: r.apps,
			total: direct + vpn + unknown
		});
	});
	rows.sort((a, b) => b.total - a.total || regionName(a.code).localeCompare(regionName(b.code)));
	return rows;
}

const access = rpc.declare({ object: 'session', method: 'access', params: [ 'scope', 'object', 'function' ], reject: true });
const configure = rpc.declare({ object: 'easywrt.analytics', method: 'configure', params: [ 'events', 'regions', 'usb', 'days' ], reject: true });
const clearHistory = rpc.declare({ object: 'easywrt.analytics', method: 'clear', reject: true });
const approveDrive = rpc.declare({ object: 'easywrt.analytics', method: 'approve_drive', reject: true });
const geoStatus = rpc.declare({ object: 'easywrt.analytics', method: 'geoip_status', reject: true });
const geoDownload = rpc.declare({ object: 'easywrt.analytics', method: 'geoip_download', reject: true });
const trafficStatus = rpc.declare({ object: 'easywrt.analytics', method: 'traffic_status', reject: true });
const trafficSwitch = rpc.declare({ object: 'easywrt.analytics', method: 'traffic_switch', params: [ 'on' ], reject: true });

// Collection changes stop and start the sampler, which can take longer than
// LuCI's default RPC timeout. Give these calls room without retrying them.
// Overlapping calls share one counter so the first to finish cannot lower the
// timeout while another is still waiting.
const longCalls = new WeakMap();
function longCall(fn) {
	const env = typeof L != 'undefined' ? L.env : null;
	let state = env ? longCalls.get(env) : null;
	if (env && !state) {
		state = { count: 0, previous: env.rpctimeout };
		longCalls.set(env, state);
	}
	if (env) {
		state.count++;
		env.rpctimeout = Math.max(state.previous ?? 20, 120);
	}
	const restore = () => {
		if (!env || --state.count > 0) return;
		if (state.previous === undefined) delete env.rpctimeout;
		else env.rpctimeout = state.previous;
		longCalls.delete(env);
	};
	let out;
	try { out = fn(); } catch (e) { restore(); throw e; }
	return Promise.resolve(out).finally(restore);
}

function geoError(job) {
	const size = (n) => data.fmtBytes(Number(n) || 0);
	if (job?.error === 'space') return _('Not enough free storage. Country data needs %s, %s is free.').format(size(job.need), size(job.free));
	if (job?.error === 'memory') return _('Not enough free memory. The download needs %s, %s is free.').format(size(job.need), size(job.free));
	if (job?.error === 'download') return _('Could not download country data. Check the internet connection and try again.');
	if (job?.error === 'checksum' || job?.error === 'invalid') return _('The downloaded country data was damaged. Try again later.');
	return _('Could not install country data.');
}

// Download button for the country data; calls done() once it is installed.
function countryDownload(done) {
	const msg = E('span', { role: 'status' });
	const btn = E('button', { type: 'button', class: 'btn', click: () => {
		btn.disabled = true;
		msg.textContent = _('Downloading country data…');
		geoDownload().then((r) => r?.ok || r?.error === 'running' ? poll() : fail(r))
			.catch(() => fail({ error: 'denied' }));
	} }, [ _('Download country data') ]);
	function fail(job) {
		btn.disabled = false;
		msg.textContent = job?.error === 'denied' ? _('This account cannot download country data.') : geoError(job);
	}
	function poll() {
		setTimeout(() => geoStatus().then((s) => {
			if (s?.job?.state === 'running') return poll();
			if (s?.present) { btn.remove(); msg.textContent = _('Country data installed.'); done(); }
			else fail(s?.job);
		}).catch(() => fail(null)), 2000);
	}
	geoStatus().then((s) => {
		if (s?.download > 0) btn.textContent = _('Download country data (%s)').format(data.fmtBytes(s.download));
		if (s?.job?.state === 'running') { btn.disabled = true; msg.textContent = _('Downloading country data…'); poll(); }
	}).catch(() => {});
	return E('span', {}, [ btn, ' ', msg ]);
}

function trafficError(detail) {
	const d = String(detail || '');
	if (/Another (migration|switch) is running/.test(d)) return _('Another change to traffic history is running. Wait a moment and try again.');
	if (/Save or discard pending nlbwmon changes/.test(d)) return _('Save or discard pending traffic settings first.');
	if (/Nonstandard commit interval/.test(d)) return _('The traffic save interval is not standard. Set it to 6h, 12h, 24h or 1d first.');
	if (/External database directory/.test(d)) return _('Traffic history is stored in a custom folder. This switch cannot change it.');
	if (/nlbwmon must be enabled and running/.test(d)) return _('Turn on traffic activity first.');
	if (/Could not commit the current history/.test(d)) return _('Could not save the current traffic totals. Try again.');
	if (/History too large or insufficient space/.test(d)) return _('Not enough free space to save the traffic history.');
	if (/Multiple database files for one period/.test(d)) return _('There are two traffic history files for the same month. Nothing was changed, and traffic history is still being counted.');
	if (/Unsafe database entry|Unexpected database file|Invalid compressed database/.test(d)) return _('The traffic history files look damaged or unsafe. Nothing was changed.');
	if (/No history to migrate/.test(d)) return _('There is no traffic history to save yet.');
	if (/Traffic history is not saved on the router/.test(d)) return _('Traffic history is not currently saved on the router.');
	if (/Saved history folder is missing or unsafe/.test(d)) return _('The saved history folder is missing or unsafe. Nothing was changed.');
	if (/Check nlbwmon; automatic recovery failed/.test(d)) return _('Traffic activity did not recover automatically. Check Traffic activity and saved traffic history before trying again.');
	if (/Persistent database did not start|RAM database did not start|Check nlbwmon/.test(d)) return _('Traffic activity did not restart correctly. The previous setting was restored; check Traffic activity before trying again.');
	if (/Missing or unsafe|Unsafe configuration|Missing nlbwmon section|Multiple nlbwmon sections|Expected RAM database/.test(d)) return _('The traffic settings are not in the expected state. Nothing was changed.');
	return _('Could not change saved traffic history. Check Traffic activity and try again.');
}

function collectionSettings(status, refresh) {
	if (typeof set.useStyles === 'function') {
		try { Promise.resolve(set.useStyles()).catch(() => {}); } catch {}
	}
	const note = E('p', { class: 'u-reg-note', role: 'status' });
	const stored = E('p', { class: 'u-reg-stored' });
	const actionRow = E('div', {});
	const settings = E('div', { class: 'u-reg-settings' });
	const trafficBox = E('div', { class: 'u-traffic-persist' });
	let trafficSection = null;
	const clearArea = E('div', { class: 'u-reg-clear-area', hidden: true });
	const clearSection = cui.section(_('Clear history'), [ clearArea ]);
	const box = E('div', { class: 'u-reg-collect' }, [ note, actionRow, stored, settings, trafficBox ]);
	if (typeof status?.events !== 'boolean') {
		note.textContent = _('Collection settings are unavailable.');
		return box;
	}
	let canApprove = false, canClear = false, clearBusy = false, escGuard = null;
	const notifyRefresh = (s) => {
		if (typeof refresh !== 'function') return;
		const attempt = (left) => {
			try {
				const p = refresh(s);
				if (p && typeof p.then === 'function')
					p.catch(() => { if (left > 0) setTimeout(() => attempt(left - 1), 500); });
			} catch {
				if (left > 0) setTimeout(() => attempt(left - 1), 500);
			}
		};
		attempt(1);
	};
	const clearDesc = E('p', { class: 'u-reg-note' });
	const clearMsg = E('p', { class: 'u-reg-note u-reg-clear-msg', role: 'status' });
	const setClearMsg = (text, kind) => {
		clearMsg.className = 'u-reg-note u-reg-clear-msg' + (kind ? ' u-reg-' + kind : '');
		clearMsg.textContent = text;
	};
	const clearButton = E('button', { type: 'button', class: 'btn u-danger', click: () => {
		if (clearBusy) return;
		clearConfirm.hidden = false;
		clearButton.hidden = true;
		setClearMsg('');
	} }, [ data.icon('trash-2'), _('Clear history') ]);
	const clearCancel = E('button', { type: 'button', class: 'btn', click: () => {
		if (clearBusy) return;
		clearConfirm.hidden = true;
		clearButton.hidden = false;
		setClearMsg('');
	} }, [ _('Cancel') ]);
	const clearGo = E('button', { type: 'button', class: 'btn u-danger', click: () => runClear() }, [ data.icon('trash-2'), _('Clear history') ]);
	const clearConfirm = E('div', { class: 'u-reg-clear-confirm', hidden: true }, [
		E('p', { class: 'u-reg-note' }, [ _('This cannot be undone.') ]),
		E('div', { class: 'button-row' }, [ clearCancel, clearGo ])
	]);
	clearArea.append(clearDesc, clearButton, clearConfirm, clearMsg);
	function renderStored(s) {
		const u = s?.stored;
		if (!u || typeof u !== 'object') { stored.textContent = ''; return; }
		const parts = [];
		const add = (label, v) => {
			if (typeof v === 'number' && Number.isFinite(v) && v >= 0) parts.push(_('%s %s').format(data.fmtBytes(v), label));
		};
		add(_('in router memory'), u.ram);
		add(_('in router storage'), u.flash);
		if (typeof u.usb === 'number') add(_('on the USB drive'), u.usb);
		stored.textContent = parts.length ? _('Stored now: %s.').format(parts.join(' · ')) : '';
	}
	function describe(s) {
		const collecting = s.events || s.regions;
		const missing = s.usb && s.usbReady === false;
		let message;
		if (!collecting) {
			message = _('Nothing is being recorded. Turn on Keep timeline events or Sample regional traffic.');
		} else if (missing) {
			if (s.usbState === 'unapproved')
				message = s.running
					? _('This drive needs your approval again. Until then, new history stays in memory and is lost if the router restarts.')
					: _('This drive needs your approval again. Nothing is being recorded.');
			else if (s.usbState === 'unusable')
				message = _('The drive is plugged in but cannot be written to. Unplug it and plug it back in. New history may be lost if the router restarts.');
			else if (!s.running) message = _('The approved drive is missing and nothing is being recorded.');
			else if (typeof s.pending !== 'boolean') message = _('The approved drive is missing. History is not being saved.');
			else message = _('The approved drive is missing. New history is kept on the router, if there is room, and saved to the drive when it returns. A power cut before then can lose a day or more of it.');
		} else if (s.running && s.usb && s.pending === true) {
			message = _('Waiting to add history kept in memory to the drive.');
		} else if (s.running) {
			const saved = Number.isFinite(Number(s.saved)) && Number(s.saved) > 0 && typeof data.ago === 'function'
				? ' ' + _('Last saved %s.').format(data.ago(Number(s.saved))) : '';
			message = _('Collection is running.') + saved;
		} else {
			message = _('Collection is starting or stopped.');
		}
		note.textContent = [ message,
			!s.geoip ? _('Country data is not installed, so regions cannot be shown.') : ''
		].filter(Boolean).join(' ');
		renderStored(s);
	}
	function renderAction(s) {
		renderClear(s);
		while (actionRow.firstChild) actionRow.removeChild(actionRow.firstChild);
		if (!canApprove || !(s.usb && s.usbReady === false && s.usbState === 'unapproved')) return;
		const btn = E('button', { type: 'button', class: 'btn', click: async () => {
			btn.disabled = true;
			try {
				const result = await approveDrive();
				if (result && typeof result.events === 'boolean') {
					status = result;
					describe(status);
					renderAction(status);
					notifyRefresh(status);
				} else {
					const err = result?.error;
					if (err === 'disk' || err === 'changed') note.textContent = _('The drive could not be found or used. Check that it is plugged in, then try again.');
					else if (err === 'conflict') note.textContent = _('This drive already holds different history, so it was not approved. Use an empty drive, or move that history off it first.');
					else if (err === 'approved') note.textContent = _('Another drive is already approved. Disconnect it in Log Storage first.');
					else if (err === 'service') note.textContent = _('The drive was approved, but collection could not be restarted. Reload to check it.');
					else if (err === 'unused') note.textContent = _('Turn on Use the approved USB drive before approving a drive.');
					else note.textContent = _('Could not use this drive again. Try again.');
					btn.disabled = false;
				}
			} catch (e) {
				note.textContent = _('Could not verify the change. Reload before retrying.');
				btn.disabled = false;
			}
		} }, [ _('Use this drive again') ]);
		actionRow.append(btn);
	}
	function clearError(code, untouched) {
		if (code === 'usb') return untouched
			? _('Connect the drive first. Nothing was deleted.')
			: _('Clearing history is incomplete. Connect the drive and check stored history before trying again.');
		if (code === 'restart') return _('History was cleared, but collection could not be restarted. Reload to check that recording runs.');
		if (code === 'service') return _('Collection could not be stopped, so history was not cleared. Try again.');
		if (code === 'lock' || code === 'busy') return _('Another settings change is in progress. Try again.');
		if (code === 'unavailable') return _('Clearing history is not available on this router.');
		return _('Could not clear all history. Check router storage and try again.');
	}
	function guardEscape(on) {
		const win = box.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
		if (!win) return;
		if (on && !escGuard) {
			escGuard = (ev) => {
				if (ev.key !== 'Escape') return;
				ev.preventDefault();
				ev.stopImmediatePropagation?.();
				ev.stopPropagation();
			};
			win.addEventListener('keydown', escGuard, true);
		} else if (!on && escGuard) {
			win.removeEventListener('keydown', escGuard, true);
			escGuard = null;
		}
	}
	function setClearBusy(busy) {
		clearBusy = busy;
		if (busy) box.dataset.busy = '1'; else delete box.dataset.busy;
		clearButton.disabled = busy;
		clearGo.disabled = busy;
		clearCancel.disabled = busy;
		guardEscape(busy);
	}
	function renderClear(s) {
		if (!canClear) { clearArea.hidden = true; return; }
		clearArea.hidden = false;
		const usb = s?.usb === true;
		const missing = usb && s.usbReady === false;
		let text = usb
			? _('This deletes recorded timeline events, regional traffic history, device states, history on the approved USB drive and any EasyWRT Cloud copy, and keeps collection settings, country data, drive approval and traffic totals.')
			: _('This deletes recorded timeline events, regional traffic history, device states and any EasyWRT Cloud copy, and keeps collection settings, country data, drive approval and traffic totals.');
		if (usb && missing) text += ' ' + _('Connect the drive first.');
		else if (!usb && s?.driveApproved === true) text += ' ' + _('History on the approved USB drive is not deleted.');
		clearDesc.textContent = text;
	}
	async function runClear() {
		if (clearBusy) return;
		setClearBusy(true);
		setClearMsg(_('Clearing history…'));
		try {
			const result = await longCall(clearHistory);
			if (result && typeof result.events === 'boolean') {
				status = result;
				describe(status);
				renderAction(status);
				renderClear(status);
						clearConfirm.hidden = true;
				clearButton.hidden = false;
				setClearMsg(_('History cleared.'), 'ok');
				notifyRefresh(status);
			} else {
				setClearMsg(clearError(result?.error, result?.untouched === true), 'error');
				if (result?.error === 'restart') {
								clearConfirm.hidden = true;
					clearButton.hidden = false;
				}
			}
		} catch {
			setClearMsg(clearError(null), 'error');
		} finally {
			setClearBusy(false);
		}
	}
	describe(status);
	renderClear(status);
	access('ubus', 'easywrt.analytics', 'configure').then(reply => {
		if (reply !== true && reply?.access !== true) return;
		canApprove = true;
		renderAction(status);
		if (!status.geoip) settings.append(E('p', {}, [ countryDownload(() => {
			status = { ...status, geoip: true };
			describe(status);
			notifyRefresh(status);
		}) ]));
		const savedDays = [ 7, 30, 90 ].includes(Number(status.days)) ? Number(status.days) : 90;
		const saved = { events: status.events === true, regions: status.regions === true, usb: status.usb === true, days: savedDays };
		const form = new set.Form();
		const evRow = form.check('events', '', saved.events, _('Keep timeline events'), { toggle: true, help: _('Records device addresses and connection times in the timeline.') });
		const regRow = form.check('regions', '', saved.regions, _('Sample regional traffic'), { toggle: true, help: _('Adds traffic totals by country and service.') });
		const usbRow = form.check('usb', '', saved.usb, _('Use the approved USB drive instead of router storage'), { toggle: true, help: _('Keeps history on the drive instead of router flash.') });
		const dayRow = form.select('days', _('Keep history for'), String(saved.days), [
			[ '7', _('7 days') ], [ '30', _('30 days') ], [ '90', _('90 days') ]
		], { help: _('7 and 30 days delete older history when you save. At 90 days, events and device states are limited by size, not age.') });
		const daySelect = dayRow.ctl?.tagName === 'SELECT' ? dayRow.ctl : dayRow.ctl?.querySelector?.('select');
		const dayWarn = E('div', { class: 'u-fhelp u-reg-warn', role: 'status' });
		const updateDayWarn = () => {
			const days = Number(daySelect?.value ?? saved.days);
			const text = days < saved.days
				? _('Saving will delete history older than %s days. This cannot be undone.').format(days) : '';
			dayWarn.replaceChildren(...(text ? [
				E('span', { class: 'u-reg-warn-mark', 'aria-hidden': 'true' }, [ data.icon('triangle-alert') ]),
				E('span', {}, [ text ])
			] : []));
		};
		daySelect?.addEventListener('change', updateDayWarn);
		updateDayWarn();
		const rowNode = (row) => row.row || row.ctl;
		const recordCard = cui.section(_('What to record'), [
			rowNode(evRow), rowNode(regRow), rowNode(usbRow),
			E('p', { class: 'u-reg-note' }, [ _('History can include device addresses and connection times. Turning collection off does not erase previous records.') ])
		]);
		const historyCard = cui.section(_('History to keep'), [ rowNode(dayRow), dayWarn ]);
		settings.append(recordCard, historyCard);
		const setCheck = (row, v) => { const input = row.ctl?.querySelector?.('input'); if (input) input.checked = !!v; };
		const revert = () => {
			setCheck(evRow, saved.events);
			setCheck(regRow, saved.regions);
			setCheck(usbRow, saved.usb);
			if (daySelect) daySelect.value = String(saved.days);
			updateDayWarn();
		};
		const save = E('button', { type: 'button', class: 'btn cbi-button-positive important', click: async () => {
			save.disabled = true;
			settings.querySelectorAll('input, select').forEach(el => { el.disabled = true; });
			const vals = form.values();
			try {
				const result = await longCall(() => configure(vals.events, vals.regions, vals.usb, Number(vals.days)));
				if (result?.error === 'usb') { revert(); note.textContent = _('Connect and approve a drive in Storage & Cloud first.'); }
				else if (result?.error === 'conflict') { revert(); note.textContent = _('That location has different history. Storage was not changed. Stop both collectors and back up the destination history before moving it aside.'); }
				else if (result?.error === 'rollback') { revert(); note.textContent = _('Could not restore the previous settings. Reload to check what changed.'); }
				else if (typeof result?.events !== 'boolean') { revert(); note.textContent = _('Could not save collection settings.'); }
				else {
					status = result;
					saved.events = !!vals.events;
					saved.regions = !!vals.regions;
					saved.usb = !!vals.usb;
					saved.days = Number(vals.days);
					updateDayWarn();
					describe(status); renderAction(status); notifyRefresh(status);
				}
			} catch (e) { revert(); note.textContent = _('Could not verify the change. Reload before retrying.'); }
			finally { save.disabled = false; settings.querySelectorAll('input, select').forEach(el => { el.disabled = false; }); }
		} }, [ _('Save settings') ]);
		settings.append(E('div', { class: 'u-reg-save' }, [
			save,
			E('p', { class: 'u-reg-note' }, [ _('Saves What to record and History to keep.') ])
		]));
	}).catch(() => {});
	access('ubus', 'easywrt.analytics', 'clear').then(reply => {
		if (reply !== true && reply?.access !== true) return;
		canClear = true;
		if (!clearSection.parentNode) box.appendChild(clearSection);
		renderClear(status);
	}).catch(() => {});

	function drawTraffic(t, notice) {
		trafficBox.replaceChildren();
		if (!t || typeof t.enabled !== 'boolean') return;
		if (!trafficSection) {
			const next = trafficBox.nextSibling;
			trafficSection = cui.section(_('Traffic history'), []);
			trafficSection.querySelector('.u-psec-b').appendChild(trafficBox);
			box.insertBefore(trafficSection, next);
		}
		const size = t.present && Number.isFinite(Number(t.size)) ? data.fmtBytes(Number(t.size)) : null;
		const state = E('p', { class: `u-traffic-state ${t.enabled ? 'on' : 'off'}`, role: 'status' });
		const mark = E('span', { class: 'u-traffic-mark', 'aria-hidden': 'true' }, [ data.icon(t.enabled ? 'check' : 'info') ]);
		let line;
		if (t.enabled) line = size ? _('On. Saved on router storage (%s).').format(size) : _('On. Saved on router storage.');
		else if (t.present) line = size ? _('Off. Saved copy on router storage (%s) is kept.').format(size) : _('Off. Saved copy on router storage is kept.');
		else line = _('Off. No saved traffic history on the router.');
		state.append(mark, E('span', {}, [ line ]));
		const tradeoff = E('p', { class: 'u-reg-note' }, [ _('Keeping history on router flash means regular writes, which wear the flash memory over time.') ]);
		const wd = t.lastRestart ? E('p', { class: 'u-reg-note' }, [ t.watchdog
			? _('Watchdog is running. It last restarted traffic accounting on %s.').format(t.lastRestart)
			: _('Watchdog is not running. It last restarted traffic accounting on %s.').format(t.lastRestart) ]) : null;
		const msg = E('p', { class: 'u-reg-note u-traffic-msg', role: 'status' });
		const setMsg = (text, kind) => {
			msg.className = 'u-reg-note u-traffic-msg' + (kind ? ' ' + kind : '');
			msg.replaceChildren(...(text ? [
				E('span', { class: 'u-traffic-mark', 'aria-hidden': 'true' }, [ data.icon(kind === 'error' ? 'triangle-alert' : 'refresh-cw') ]),
				E('span', {}, [ text ])
			] : []));
		};
		const confirm = E('div', { class: 'u-traffic-confirm', hidden: true });
		let pending = false;
		let toggle = null;
		const setBusy = (busy) => {
			pending = busy;
			if (toggle) toggle.disabled = busy;
			[ ...confirm.querySelectorAll('button') ].forEach(b => { b.disabled = busy; });
		};
		const apply = (on) => {
			if (pending) return;
			setBusy(true);
			setMsg(on ? _('Saving traffic history…') : _('Turning off saved traffic history…'), 'busy');
			trafficSwitch(on).then((result) => {
				if (result && typeof result.traffic?.enabled === 'boolean') {
					drawTraffic(result.traffic, result.notice === 'ram_not_merged'
						? _('Traffic counted since the restart was not added to this month.')
						: '');
					if (typeof refresh === 'function') refresh(result);
				} else {
					if (toggle) toggle.checked = t.enabled;
					setBusy(false);
					setMsg(trafficError(result?.detail || result?.error), 'error');
				}
			}).catch(() => {
				if (toggle) toggle.checked = t.enabled;
				setBusy(false);
				setMsg(trafficError(''), 'error');
			});
		};
		confirm.append(
			E('p', {}, [ _('Turning this off keeps new traffic history in memory, so it is lost when the router restarts. The saved copy on router storage stays on the router and is not deleted.') ]),
			E('div', { class: 'button-row' }, [
				E('button', { type: 'button', class: 'btn', click: () => apply(false) }, [ _('Turn off') ]),
				E('button', { type: 'button', class: 'btn', click: () => { confirm.hidden = true; if (toggle) toggle.checked = true; } }, [ _('Cancel') ])
			])
		);
		access('ubus', 'easywrt.analytics', 'traffic_switch').then(reply => {
			if (reply === true || reply?.access === true) {
				toggle = E('input', { type: 'checkbox', class: 'u-toggle', role: 'switch' });
				toggle.checked = t.enabled;
				toggle.addEventListener('change', () => {
					if (pending) return;
					if (toggle.checked) { confirm.hidden = true; apply(true); }
					else { toggle.checked = true; confirm.hidden = false; }
				});
				trafficBox.insertBefore(E('label', { class: 'u-traffic-switch' }, [
					E('span', { class: 'u-traffic-switch-text' }, [
						E('span', { class: 'u-traffic-switch-title' }, [ _('Keep traffic history after restart') ]),
						E('span', { class: 'u-reg-note' }, [ _('Changes take effect immediately.') ])
					]),
					toggle
				]), trafficBox.firstChild);
			}
		}).catch(() => {});
		trafficBox.append(...[ state, tradeoff, wd, msg, confirm ].filter(Boolean));
		if (notice) setMsg(notice);
	}
	trafficStatus().then((t) => { if (t && typeof t.enabled === 'boolean') drawTraffic(t); }).catch(() => {});
	return box;
}

function create() {
	let origin;
	let days = 1;
	let selected = null;
	let lastRegion = null;
	let focusBack = false;
	let state = { status: 'loading', data: null, error: '' };
	let requestId = 0;

	const node = E('div', { 'class': 'u-reg' });

	if (typeof data.loadCss === 'function') {
		try { Promise.resolve(data.loadCss('regions')).catch(() => {}); } catch {}
	}

	function rangeBar() {
		return E('div', { 'class': 'u-reg-range', 'role': 'group', 'aria-label': _('Date range') },
			RANGES.map((r) => E('button', {
				type: 'button',
				'class': r.days === days ? 'active' : null,
				'aria-pressed': r.days === days ? 'true' : 'false',
				title: r.long,
				click: () => {
					if (days === r.days) return;
					days = r.days;
					selected = null;
					state = { status: 'loading', data: null, error: '' };
					load();
				}
			}, [ r.label ])));
	}

	function rangeLong() {
		const r = RANGES.find((x) => x.days === days) || RANGES[0];
		return r.long;
	}

	function legend(totals) {
		return E('div', { 'class': 'u-reg-legend' }, [
			[ 'direct', _('Direct') ],
			[ 'vpn', _('VPN') ],
			[ 'unknown', _('Unknown') ]
		].filter(([ key ]) => totals[key] > 0).map(([ key, label ]) => E('span', { 'class': 'u-reg-key' }, [
			E('i', { 'class': `u-reg-dot ${key}`, 'aria-hidden': 'true' }),
			E('span', {}, [ label ]),
			E('span', { 'class': `u-reg-val ${key}` }, [ data.fmtBytes(totals[key] || 0) ])
		])));
	}

	function notes(d) {
		const out = [];
		const unknown = sumBy(d.regions, 'unknown');
		if (unknown > 0)
			out.push(E('p', { 'class': 'u-reg-note' }, [
				_('Unknown includes %s without a verified route or location.').format(data.fmtBytes(unknown))
			]));
		out.push(E('p', { 'class': 'u-reg-note' }, [
			E('a', { href: 'https://db-ip.com', target: '_blank', rel: 'noopener' }, [ _('IP Geolocation by DB-IP') ])
		]));
		return E('div', { 'class': 'u-reg-notes' }, out);
	}

	function select(code) {
		if (!state.data || !state.data.regions.some((r) => r.code === code)) return;
		selected = code;
		lastRegion = code;
		focusBack = true;
		draw();
	}

	function regionLabel(region) {
		return [
			icons.flag(region.code), E('span', {}, [ regionName(region.code) ])
		];
	}

	function regionTable(d, grand) {
		const head = E('tr', {}, [
			E('th', {}, [ _('Country') ]),
			E('th', { class: 'u-reg-share' }, [ _('Share') ]),
			E('th', { class: 'u-reg-col-total' }, [ _('Total') ]),
			E('th', { 'class': 'u-reg-dev-conns' }, [ _('Connections') ]),
			E('th', { 'class': 'u-reg-chev', 'aria-hidden': 'true' }, [ '' ])
		]);
		const rows = d.regions.map((r) => E('tr', { 'data-code': r.code }, [
			E('td', {}, [ E('button', {
				type: 'button', 'class': 'u-reg-link',
				'aria-label': _('View traffic for %s').format(regionName(r.code)),
				click: () => select(r.code)
			}, [ ...regionLabel(r), icons.group(r.apps) ]) ]),
			E('td', { class: 'u-reg-share' }, [ E('span', { class: 'u-rank-share' }, [
				E('span', { class: 'u-share-track' }, [ E('i', { style: 'width:' + (grand ? r.total * 100 / grand : 0) + '%' }) ]),
				pctText(r.total, grand)
			]) ]),
			E('td', { class: 'u-reg-col-total' }, [ data.fmtBytes(r.total) ]),
			E('td', { 'class': 'u-reg-dev-conns' }, [ r.connections.toLocaleString() ]),
			E('td', { 'class': 'u-reg-chev' }, [ data.icon('chevron-right') ])
		]));
		return E('table', { 'class': 'u-reg-tbl' }, [ E('thead', {}, [ head ]), E('tbody', {}, rows) ]);
	}

	function routeBar(region) {
		const total = region.total;
		const label = _('Direct %s, VPN %s, Unknown %s').format(
			data.fmtBytes(region.direct), data.fmtBytes(region.vpn), data.fmtBytes(region.unknown));
		const segs = total > 0 ? [ [ 'direct', region.direct ], [ 'vpn', region.vpn ], [ 'unknown', region.unknown ] ]
			.filter(([, v ]) => v > 0)
			.map(([ key, v ]) => E('i', {
				'class': `u-reg-seg ${key}`,
				'style': `width:${(v / total * 100).toFixed(2)}%`
			})) : [];
		return E('div', { 'class': 'u-reg-routebar', 'role': 'img', 'aria-label': label }, segs);
	}

	function deviceTable(region) {
		if (!region.devices.length)
			return E('p', { 'class': 'u-reg-note' }, [ _('No device breakdown is available for this region.') ]);
		const hasUnknown = region.unknown > 0 || region.devices.some((d) => d.unknown > 0);
		const head = E('tr', {}, [
			E('th', {}, [ _('Device') ]),
			E('th', {}, [ _('Direct') ]),
			E('th', {}, [ _('VPN') ]),
			hasUnknown ? E('th', {}, [ _('Unknown') ]) : '',
			E('th', {}, [ _('Total') ]),
			E('th', { 'class': 'u-reg-dev-conns' }, [ _('Connections') ])
		]);
		const rows = region.devices.map((d) => E('tr', {}, [
			E('td', {}, [
				E('div', { 'class': 'u-reg-devname' }, [ d.device ]),
				E('div', { 'class': 'u-reg-devmeta' }, [ _('%s connections').format(d.connections) ])
			]),
			E('td', { 'class': d.direct > 0 ? 'u-reg-val direct' : 'u-reg-zero' }, [ routeText(d.direct) ]),
			E('td', { 'class': d.vpn > 0 ? 'u-reg-val vpn' : 'u-reg-zero' }, [ routeText(d.vpn) ]),
			hasUnknown ? E('td', { 'class': d.unknown > 0 ? 'u-reg-val unknown' : 'u-reg-zero' }, [ routeText(d.unknown) ]) : '',
			E('td', {}, [ data.fmtBytes(d.total) ]),
			E('td', { 'class': 'u-reg-dev-conns' }, [ String(d.connections) ])
		]));
		return E('div', { 'class': 'u-reg-tbl-wrap' }, [
			E('table', { 'class': 'u-reg-tbl u-reg-devtbl' }, [ E('thead', {}, [ head ]), E('tbody', {}, rows) ])
		]);
	}

	function mapView(d) {
		if (typeof regionmap === 'undefined' || !regionmap || typeof regionmap.render !== 'function') return null;
		let map = null;
		try { map = regionmap.render(d.regions, select, origin); } catch (e) { map = null; }
		return map ? E('div', { 'class': 'u-reg-map' }, [
			map, origin && map.querySelector('g path') ? E('span', { class: 'u-reg-meta' }, [
				_('ISP country: %s').format(regionName(origin))
			]) : ''
		]) : null;
	}

	function listView(d) {
		const grand = sumBy(d.regions, 'total');
		const totals = {
			direct: sumBy(d.regions, 'direct'),
			vpn: sumBy(d.regions, 'vpn'),
			unknown: sumBy(d.regions, 'unknown')
		};
		const kids = [
			E('div', { 'class': 'u-reg-head' }, [
				E('h3', { 'class': 'u-reg-title' }, [ _('Traffic by region') ]),
				E('span', { 'class': 'u-reg-total' }, [ data.fmtBytes(grand) ]),
				rangeBar()
			]),
			totals.vpn || totals.unknown ? legend(totals) : ''
		];
		if (!d.regions.length) {
			kids.push(E('p', { 'class': 'u-reg-line', role: 'status' }, [ _('No regional traffic recorded for this period.') ]));
		} else {
			const map = mapView(d);
			kids.push(E('div', { 'class': `u-reg-body${map ? '' : ' no-map'}` }, [
				map || '',
				E('div', { 'class': 'u-reg-tbl-wrap' }, [ regionTable(d, grand) ])
			]));
		}
		kids.push(notes(d));
		return kids;
	}

	function networkBreakdown(d, region, grand) {
		const providers = Object.entries(region.providers || {})
			.map(([name, n]) => ({ name, total: bytes(n) }))
			.filter(p => p.total).sort((a, b) => b.total - a.total);
		const rest = region.total - sumBy(providers, 'total');
		if (rest > 0) providers.push({ name: _('Unattributed'), total: rest, muted: true });
		const row = (label, amount, total, cls) => E('div', { class: 'u-net-row ' + cls }, [
			label, E('span', { class: 'u-share-track' }, [
				E('i', { style: 'width:' + (total ? Math.min(100, amount * 100 / total) : 0) + '%' })
			]), E('span', {}, [ pctText(amount, total) ])
		]);
		return E('div', { class: 'u-net-grid' }, [
			E('div', { class: 'u-net-countries' }, [
				E('h4', { class: 'u-reg-sub' }, [ _('Countries'), E('span', {}, [ data.fmtBytes(grand) ]) ]),
				...d.regions.map(r => row(E('button', {
					type: 'button', class: 'u-net-select', 'aria-pressed': r.code === region.code ? 'true' : 'false',
					click: () => { selected = r.code; draw(); }
				}, regionLabel(r)), r.total, grand, r.code === region.code ? 'active' : ''))
			]),
			E('div', { class: 'u-net-providers' }, [
				E('h4', { class: 'u-reg-sub' }, [
					region.code === 'ZZ' ? _('Network providers') : _('Networks in %s').format(regionName(region.code)),
					E('span', {}, [ data.fmtBytes(region.total) ])
				]),
				...providers.map(p => row(E('span', {}, [ icons.provider(p.name), p.name, E('small', {}, [ data.fmtBytes(p.total) ]) ]),
					p.total, region.total, p.muted ? 'muted' : ''))
			])
		]);
	}

	function detailView(d, region) {
		const grand = sumBy(d.regions, 'total');
		const share = pctText(region.total, grand);
		return [
			E('button', { type: 'button', 'class': 'u-reg-back', click: () => { lastRegion = selected; selected = null; draw(); } }, [
				data.icon('chevron-left'),
				E('span', {}, [ _('All regions') ])
			]),
			E('div', {}, [
				E('div', { 'class': 'u-reg-dtitle' }, [
					E('h3', { 'class': 'u-reg-title' }, regionLabel(region)),
					E('span', { 'class': 'u-reg-dperiod' }, [ rangeLong() ])
				])
			]),
			E('div', { 'class': 'u-reg-dsum' }, [
				E('strong', { 'class': 'u-reg-big' }, [ data.fmtBytes(region.total) ]),
				E('span', { 'class': 'u-reg-meta' }, [
					_('%s of traffic').format(share), ' · ', _('%s connections').format(region.connections)
				])
			]),
			region.providers ? networkBreakdown(d, region, grand) : '',
			routeBar(region),
			legend(region),
			E('h4', { 'class': 'u-reg-sub' }, [ _('Devices') ]),
			deviceTable(region),
			notes(d)
		];
	}

	function loadingView() {
		return [
			E('div', { 'class': 'u-reg-head' }, [ E('h3', { 'class': 'u-reg-title' }, [ _('Traffic by region') ]) ]),
			rangeBar(),
			E('p', { 'class': 'u-reg-note', role: 'status' }, [ _('Loading regional traffic…') ])
		];
	}

	function unavailableDetail(error) {
		if (error === 'invalid') return _('This date range is not supported.');
		if (error === 'geoip') return _('Country data is not installed, so regions cannot be shown.');
		if (error === 'unavailable') return _('Regional traffic collection is not available on this router.');
		if (error && /denied|permission|not authori[sz]ed|forbidden/i.test(error))
			return _('This account cannot read regional traffic.');
		return _('The router could not provide regional traffic data for this period.');
	}

	function unavailableView(error) {
		return [
			E('div', { 'class': 'u-reg-head' }, [ E('h3', { 'class': 'u-reg-title' }, [ _('Traffic by region') ]) ]),
			error === 'invalid' ? rangeBar() : '',
			E('p', { 'class': 'u-reg-line', role: 'alert' }, [
				unavailableDetail(error), ' ',
				error === 'geoip' ? countryDownload(() => load()) : '',
				E('button', { type: 'button', 'class': 'u-reg-retry btn', click: () => load() }, [ _('Try again') ])
			])
		];
	}

	function draw() {
		const scroll = node.querySelector('.u-net-countries')?.scrollTop || 0;
		const active = node.ownerDocument && node.ownerDocument.activeElement;
		const activeInNode = active && node.contains(active);
		let restore = null;
		if (activeInNode) {
			if (active.matches('.u-reg-range button')) {
				const buttons = Array.from(node.querySelectorAll('.u-reg-range button'));
				restore = { range: RANGES[buttons.indexOf(active)]?.days };
			} else if (active.matches('.u-reg-link')) {
				restore = { region: active.closest('[data-code]')?.getAttribute('data-code') };
			} else if (active.matches('.u-net-select')) {
				restore = { network: true };
			} else if (active.matches('.u-reg-back')) {
				restore = { back: true };
			} else if (active.matches('.u-reg-retry')) {
				restore = { retry: true };
			}
		}
		let kids;
		if (state.status === 'loading') {
			kids = loadingView();
		} else if (state.status !== 'ok' || !state.data) {
			kids = unavailableView(state.error);
		} else {
			const region = selected ? state.data.regions.find((r) => r.code === selected) : null;
			if (selected && !region) selected = null;
			kids = region ? detailView(state.data, region) : listView(state.data);
		}
		while (node.firstChild) node.removeChild(node.firstChild);
		kids.forEach((k) => { if (k) node.appendChild(k); });

		const countries = node.querySelector('.u-net-countries');
		if (countries) countries.scrollTop = scroll;
		const back = node.querySelector('.u-reg-back');
		const regionButton = (code) => {
			if (!code) return null;
			return Array.from(node.querySelectorAll('.u-reg-link'))
				.find((b) => b.closest('[data-code]')?.getAttribute('data-code') === code) || null;
		};
		let target = null;
		if (focusBack && back) target = back;
		else if (restore?.range != null)
			target = Array.from(node.querySelectorAll('.u-reg-range button'))
				.find((_, i) => RANGES[i]?.days === restore.range) || back;
		else if (restore?.region) target = back || regionButton(restore.region);
		else if (restore?.network) target = node.querySelector('.u-net-select[aria-pressed="true"]') || back;
		else if (restore?.back) target = back || regionButton(lastRegion);
		else if (restore?.retry) target = node.querySelector('.u-reg-retry')
			|| Array.from(node.querySelectorAll('.u-reg-range button')).find((b) => b.classList.contains('active'));
		focusBack = false;
		if (target) target.focus();
		else if ((restore?.region || restore?.back) && node.querySelector('.u-reg-link'))
			node.querySelector('.u-reg-link').focus();
	}

	function load() {
		const id = ++requestId;
		if (!state.data) {
			state = { status: 'loading', data: null, error: '' };
			draw();
		}
		return Promise.resolve().then(() => callSummary(days)).then((reply) => {
			if (id !== requestId) return;
			if (!reply || typeof reply !== 'object') {
				state = { status: 'unavailable', data: null, error: '' };
				draw();
				return;
			}
			if (reply.error) {
				state = { status: 'unavailable', data: null, error: String(reply.error) };
				draw();
				return;
			}
			if (reply.available === false) {
				state = { status: 'unavailable', data: null, error: 'geoip' };
				draw();
				return;
			}
			const regions = cleanRegions(reply);
			const since = Number(reply.since);
			state = {
				status: 'ok',
				data: {
					regions,
					since: Number.isFinite(since) && since > 0 ? since : null,
					truncated: reply.truncated === true
				},
				error: ''
			};
			if (selected && !regions.some((r) => r.code === selected)) selected = null;
			draw();
		}, (err) => {
			if (id !== requestId) return;
			state = { status: 'unavailable', data: null, error: err && err.message ? String(err.message) : '' };
			draw();
		});
	}

	if (data.isp) data.isp(null).then(isp => {
		if (!/^[A-Z]{2}$/.test(isp?.country)) return;
		origin = isp.country;
		if (state.data && !selected) draw();
	});
	load();
	return { node, refresh: load };
}

return baseclass.extend({ create, collectionSettings, regionName });
