'use strict';
'require baseclass';
'require ui';
'require uci';
'require rpc';

const list = v => v == null ? [] : Array.isArray(v) ? v : [v];
let liveCalls;
function calls() {
	if (!liveCalls) {
		const call = (object, method, params = []) => rpc.declare({ object, method, params, reject: true });
		liveCalls = {
			remotes: call('usteer', 'remote_info'),
			local: call('usteer', 'local_info'),
			config: call('usteer', 'get_config'),
			stations: call('usteer', 'get_clients'),
			hints: call('luci-rpc', 'getHostHints'),
			roams: call('easywrt.usteer', 'roams'),
			status: call('easywrt.usteer', 'status'),
			serviceState: call('easywrt.addons', 'usteer_service_state', []),
			serviceReview: call('easywrt.addons', 'usteer_service_review', ['action', 'choice', 'options']),
			serviceApply: call('easywrt.addons', 'usteer_service_apply', ['action', 'choice', 'options', 'confirm']),
			jobStatus: call('easywrt.addons', 'usteer_job_status', ['id'])
		};
	}
	return liveCalls;
}
let readOnly = false;
function setReadOnly(value) { readOnly = !!value; }
async function serviceState() {
	try {
		const result = await calls().serviceState();
		return result && typeof result == 'object' ? result : null;
	} catch (err) { return null; }
}
async function serviceReview(action, choice, options) {
	try { return await calls().serviceReview(action, choice ?? null, options ?? {}); }
	catch (err) { return null; }
}
async function serviceApply(action, choice, options) {
	try { return await calls().serviceApply(action, choice ?? null, options ?? {}, true); }
	catch (err) { return null; }
}
async function jobStatus(id) {
	try { return await calls().jobStatus(id); }
	catch (err) { return null; }
}
async function followJob(id, onProgress) {
	for (let i = 0; i < 300; i++) {
		const job = await jobStatus(id);
		if (!job || typeof job != 'object') return { done: true, ok: false, reason: _('Could not check whether the change finished. Refresh this page before trying again.') };
		if (job.error === 'not_found' || job.error === 'invalid_id') return { ...job, done: true, ok: false };
		if (onProgress) onProgress(job);
		if (job.done === true) return job;
		await new Promise(resolve => setTimeout(resolve, 800));
	}
	return { done: true, ok: false, reason: _('The change is still running. Refresh this page to check the result.') };
}
async function applyService(host, action, choice, options, busyText) {
	const status = host?.querySelector ? host.querySelector('[role=status]') : null;
	if (readOnly) {
		if (status) status.textContent = _('Read-only access. Changing steering settings requires administrator write access.');
		return { ok: false, reason: _('Read-only access. Changing steering settings requires administrator write access.') };
	}
	if (status && busyText) status.textContent = busyText;
	const res = await serviceApply(action, choice, options);
	if (!res || res.ok !== true)
		return { ok: false, reason: res?.reason || res?.blockers?.[0] || _('The router did not allow this change.') };
	if (res.accepted === true) {
		const job = res.job && typeof res.job == 'object' ? res.job : null;
		if (!job || !job.id) return { ok: false, reason: _('The router accepted the change but did not return a job to follow. Refresh this page to check the result.') };
		const final = await followJob(job.id, j => {
			if (!status) return;
			const steps = Array.isArray(j?.steps) ? j.steps : [];
			const active = steps.find(s => s && s.status === 'running') || steps.find(s => s && s.status === 'pending');
			const progress = active ? (active.text || active.detail || '') : '';
			if (progress) status.textContent = progress;
		});
		if (!final || final.done !== true || final.ok !== true || final.result?.applied === false)
			return { ok: false, reason: final?.reason || final?.blockers?.[0] || _('The router did not finish this change.') };
	}
	if (status) status.textContent = _('Changes applied.');
	return { ok: true };
}
async function consentFlow(host, action, choice, options, title, paragraphs, confirmLabel, onDone) {
	const status = host?.querySelector ? host.querySelector('[role=status]') : null;
	if (readOnly) {
		if (status) status.textContent = _('Read-only access. Changing steering settings requires administrator write access.');
		return;
	}
	const pre = await serviceReview(action, choice, options);
	if (!pre || pre.ok !== true || pre.can_apply !== true) {
		if (status) status.textContent = pre?.reason || pre?.blockers?.[0] || _('The router did not allow this change.');
		return;
	}
	const note = s => E('p', { class: 'ew-guard-note' }, [document.createTextNode(s)]);
	const extras = [];
	if (Array.isArray(pre.warnings) && pre.warnings.length) extras.push(note(pre.warnings.join(' ')));
	if (Array.isArray(pre.steps) && pre.steps.length) {
		const steps = pre.steps.map(s => typeof s == 'string' ? s : (s?.detail || s?.text || '')).filter(Boolean);
		if (steps.length) extras.push(note(steps.join(' ')));
	}
	const confirm = E('button', { type: 'button', class: 'btn primary' }, [confirmLabel || _('Continue')]);
	confirm.onclick = async () => {
		if (confirm.disabled) return;
		confirm.disabled = true;
		ui.hideModal();
		const result = await applyService(host, action, choice, options, confirmLabel ? _('Applying changes…') : null);
		if (!result.ok) {
			if (status) status.textContent = result.reason;
			return;
		}
		if (onDone) await onDone();
	};
	ui.showModal(title, [
		...(paragraphs || []).map(note),
		...extras,
		E('div', { class: 'button-row' }, [E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [_('Cancel')]), confirm])
	], 'ew-guard-modal');
}
let usteerPresent = null, usteerChecked = 0;
const USTEER_CHECK_MS = 60000;
function usteerAbsent(err) {
	const code = err?.code ?? err?.status ?? err?.data?.code;
	return code === -32000 || /object not found/i.test(String(err?.message ?? err ?? ''));
}
async function usteerReady() {
	const now = Date.now();
	if (usteerPresent === null || now - usteerChecked >= USTEER_CHECK_MS) {
		if (typeof rpc.list != 'function') return true;
		try {
			const objects = await rpc.list();
			if (objects && typeof objects == 'object') {
				usteerPresent = !!objects.usteer;
				usteerChecked = now;
			}
		} catch { return true; }
	}
	return usteerPresent !== false;
}
async function usteerCall(fn) {
	try {
		const value = await fn();
		usteerPresent = true;
		return value;
	} catch (err) {
		if (usteerAbsent(err)) {
			usteerPresent = false;
			usteerChecked = Date.now();
		}
		return null;
	}
}
async function steering() {
	const c = calls();
	const ready = usteerReady();
	const status = L.resolveDefault(c.status(), null);
	const hosts = L.resolveDefault(c.hints(), null);
	if (!(await ready)) {
		const [s, h] = await Promise.all([status, hosts]);
		return { here: null, peers: null, clients: null, hosts: h, live: null, status: s, conflict: s?.conflict || null };
	}
	const [peers, s, h] = await Promise.all([usteerCall(c.remotes), status, hosts]);
	if (!(await usteerReady()))
		return { here: null, peers: null, clients: null, hosts: h, live: null, status: s, conflict: s?.conflict || null };
	const [here, clients, config] = await Promise.all([usteerCall(c.local), usteerCall(c.stations), usteerCall(c.config)]);
	return { here, peers, clients, hosts: h, live: config, status: s, conflict: s?.conflict || null };
}
async function apData() {
	const c = calls();
	if (!(await usteerReady())) return { radios: null, clients: null };
	const radios = await usteerCall(c.remotes);
	if (!(await usteerReady())) return { radios: null, clients: null };
	const clients = await usteerCall(c.stations);
	return { radios, clients };
}
const roams = () => calls().roams().then(r => r && typeof r == 'object'
	? { ...r, moves: Array.isArray(r.moves) ? r.moves : [] } : { moves: [] });
const check = (ok, message) => { if (!ok) throw new Error(message); };
// UCI key, label, minimum, maximum, Normal, Dense, units per displayed unit.
const tuning = [
	['roam_scan_snr', _('Scan below (dBm)'), -95, -30, -68, -60],
	['signal_diff_threshold', _('Signal improvement (dB)'), 0, 30, 8, 6],
	['roam_trigger_snr', _('Trigger roaming below (dBm)'), -95, -30, -72, -67],
	['roam_kick_delay', _('Roam timeout (seconds)'), 1, 600, 10, 3, 1000],
	['min_snr', _('Disconnect below (dBm, 0 to disable)'), -95, -30, 0, -80],
	['band_steering_min_snr', _('Higher-band minimum (dBm)'), -95, -30, -60, -50],
	['band_steering_interval', _('Higher-band interval (seconds)'), 5, 600, 120, 30, 1000]
];
const preset = name => Object.fromEntries(tuning.map(([key,,,,normal,dense]) => [key, String(name === 'dense' ? dense : normal)]));

function steeringState(saved, live) {
	const config = live || saved || {};
	const values = {};
	for (const [key,,,,,,scale = 1] of tuning)
		if (config[key] != null) values[key] = String(+config[key] / scale);
	const matches = name => Object.entries(preset(name)).every(([key, value]) => {
		if (key === 'band_steering_interval' && values[key] === '0') return true;
		// The Normal image sets only the three roaming thresholds at first boot.
		if (!live && name === 'normal' && values[key] == null && !['roam_scan_snr','signal_diff_threshold','roam_trigger_snr'].includes(key)) return true;
		return values[key] === value;
	});
	return { values, preset: matches('normal') ? 'normal' : matches('dense') ? 'dense' : 'custom',
		peers: !['1', true, 1].includes(config.local_mode), scope: list(config.ssid_list ?? saved?.ssid_list) };
}

function networks() {
	const radios = new Map(uci.sections('wireless', 'wifi-device').map(r => [r['.name'], r]));
	const groups = new Map();
	for (const ap of uci.sections('wireless', 'wifi-iface')) {
		const r = radios.get(ap.device);
		if (!ap.ssid || ap.mode !== 'ap' || !r) continue;
		if (!groups.has(ap.ssid)) groups.set(ap.ssid, []);
		groups.get(ap.ssid).push({ ap, band: r.band, off: ap.disabled === '1' || r.disabled === '1' });
	}
	return [...groups.values()].filter(g => g.some(x => String(x.ap.network) === 'lan'));
}

function hasPeer(snapshot, ssid) {
	return Object.values(snapshot?.peers || {}).some(r => r?.ssid === ssid) ||
		snapshot?.saved?.aps?.some(ap => ap.online && ap.clients?.some(c => c.ssid === ssid)) === true;
}

function issues(group, allowSingle = false) {
	const active = group.filter(x => !x.off), first = active[0]?.ap, problems = [];
	if (active.length < (allowSingle ? 1 : 2) || new Set(active.map(x => x.band)).size !== active.length)
		problems.push(_('Local band switching needs two active bands with the same Wi-Fi name.'));
	if (group.some(x => !['2g','5g','6g'].includes(x.band) || String(x.ap.network) !== 'lan'))
		problems.push(_('Use this name only on the main network.'));
	if (!first) return problems;
	if (!['sae','sae-mixed','psk2'].includes(first.encryption) || active.some(x => x.ap.encryption !== first.encryption || x.ap.ieee80211w !== first.ieee80211w))
		problems.push(_('Match security and management frame protection on active bands.'));
	if (!first.key || active.some(x => x.ap.key !== first.key)) problems.push(_('Use the same Wi-Fi password on active bands.'));
	return problems;
}

function plan(choice) {
	const edits = [];
	function update(config, section, values) {
		const delta = Object.entries(values).filter(([key, v]) => JSON.stringify(section[key]) !== JSON.stringify(v));
		if (delta.length) edits.push({ config, id: section['.name'], delta });
	}
	check(!choice.conflict, choice.conflict === 'dawn' ? _('DAWN is active. Disable DAWN before changing uSteer settings.') : _('Another steering service is active. Disable it before changing uSteer settings.'));
	const services = uci.sections('usteer', 'usteer'), u = services[0];
	const setup = ['normal','dense'].includes(choice.steer);
	check(services.length === 1 && String(u.network) === 'lan' && (setup || u.enabled !== '0'), _('Check the steering service on the main network.'));
	const values = {};
	// Tuning an existing service never changes its SSID list or Wi-Fi interfaces.
	if (setup || choice.enableKV) {
		const group = networks()[choice.group];
		const ssid = group?.[0].ap.ssid;
		const single = group?.filter(x => !x.off).length === 1;
		const peer = choice.peers === true && hasPeer(choice.snapshot, ssid);
		check(group && !issues(group, peer).length, _('Choose a compatible Wi-Fi network and preset.'));
		check(!setup || u.enabled === '0', _('Steering is already configured.'));
		check(!single || (choice.higher !== true && choice.tuning?.band_steering_interval == null), _('Higher-band requests need two compatible bands.'));
		const scope = list(u.ssid_list);
		check(!scope.length || (setup ? scope.every(v => v === ssid) : scope.includes(ssid)), _('Existing steering settings cover different networks. Review them first.'));
		const flags = {};
		if (choice.neighbors != null) {
			check(typeof choice.neighbors === 'boolean', _('Invalid neighbor report setting.'));
			flags.ieee80211k = choice.neighbors ? '1' : '0';
		}
		if (choice.transitions != null) {
			check(typeof choice.transitions === 'boolean', _('Invalid transition request setting.'));
			flags.bss_transition = choice.transitions ? '1' : '0';
		}
		if (Object.keys(flags).length)
			for (const { ap, off } of group) if (!off) update('wireless', ap, flags);
		if (setup) {
			values.enabled = '1';
			if (!scope.length) values.ssid_list = [ssid];
			if (single || choice.higher === false) values.band_steering_interval = '0';
		}
	}
	if (choice.peers != null) {
		check(typeof choice.peers === 'boolean', _('Invalid roaming setting.'));
		values.local_mode = choice.peers ? '0' : '1';
	}
	const requested = { ...(setup ? preset(choice.steer) : {}), ...choice.tuning };
	for (const [key,label,min,max,normal,,scale = 1] of tuning) {
		if (values.band_steering_interval === '0' && key === 'band_steering_interval') continue;
		let v = requested[key];
		if (v == null) continue;
		if (v === '' || v === 'default') v = String(normal);
		check(/^-?\d+$/.test(v) && ((+v >= min && +v <= max) || (key === 'min_snr' && +v === 0)), `${label}: ${min} – ${max}`);
		values[key] = String(+v * scale);
	}
	const scan = +(values.roam_scan_snr ?? choice.current?.roam_scan_snr ?? u.roam_scan_snr);
	const trigger = +(values.roam_trigger_snr ?? choice.current?.roam_trigger_snr ?? u.roam_trigger_snr);
	if (scan && trigger && (values.roam_trigger_snr || values.roam_scan_snr))
		check(trigger <= scan, _('The roam trigger must not be stronger than the scan threshold.'));
	if (choice.steer === 'off') values.band_steering_interval = '0';
	update('usteer', u, values);
	return edits;
}

async function review(host, choice, title, summary, onDone) {
	const status = host.querySelector('[role=status]');
	if (choice?.conflict) {
		status.textContent = choice.conflict === 'dawn' ? _('DAWN is active. Disable DAWN before changing uSteer settings.') : _('Another steering service is active. Disable it before changing uSteer settings.');
		return;
	}
	if (readOnly) {
		status.textContent = _('Read-only access. Changing steering settings requires administrator write access.');
		return;
	}
	const network = choice?.network;
	if (!network) {
		status.textContent = _('Choose a Wi-Fi network first.');
		return;
	}
	const settings = {};
	const setup = ['normal', 'dense'].includes(choice?.steer);
	const requested = { ...(setup ? preset(choice.steer) : {}), ...(choice?.tuning || {}) };
	for (const [key,label,min,max,normal,,scale = 1] of tuning) {
		let value = requested[key];
		if (value == null) continue;
		if (value === '' || value === 'default') value = String(normal);
		if (!/^-?\d+$/.test(String(value)) || (!(+value >= min && +value <= max) && !(key === 'min_snr' && +value === 0))) {
			status.textContent = `${label}: ${min} – ${max}`;
			return;
		}
		settings[key] = String(+value * scale);
	}
	if (choice?.steer === 'off' || choice?.higher === false) settings.band_steering_interval = '0';
	if (choice?.peers != null) settings.local_mode = choice.peers ? '0' : '1';
	const services = uci.sections('usteer', 'usteer');
	if (services.length === 1) {
		const scope = list(services[0].ssid_list);
		if (scope.length > 1) {
			status.textContent = _('Existing steering settings cover different networks. Review them first.');
			return;
		}
		if (scope.length === 1 && scope[0] !== network) {
			status.textContent = _('This network is outside the current steering settings.');
			return;
		}
	}
	const options = { network, confirm_coordination: true };
	for (const key of ['neighbors', 'transitions']) {
		if (choice?.[key] == null) continue;
		if (typeof choice[key] !== 'boolean') {
			status.textContent = _('Invalid steering setting.');
			return;
		}
		options[key] = choice[key];
	}
	options.settings = settings;
	let pre;
	try { pre = await serviceReview('configure', 'configure', options); }
	catch (err) { pre = null; }
	if (!pre || pre.ok !== true || pre.can_apply !== true) {
		status.textContent = pre?.reason || pre?.blockers?.[0] || _('The router did not allow this change.');
		return;
	}
	const confirm = E('input', { type: 'checkbox' });
	const save = E('button', { type: 'button', class: 'btn primary', disabled: '' }, [_('Apply changes')]);
	confirm.onchange = () => { save.disabled = !confirm.checked; };
	save.onclick = async () => {
		if (!confirm.checked || save.disabled) return;
		save.disabled = true;
		ui.hideModal();
		const locked = [];
		for (const el of host.querySelectorAll('.u-ap-head button,.ew-editor button,.ew-editor input,.ew-editor select')) {
			if (el.disabled) continue;
			el.disabled = true;
			locked.push(el);
		}
		const unlock = () => { for (const el of locked) el.disabled = false; };
		let result;
		try { result = await applyService(host, 'configure', 'configure', options, _('Applying steering changes…')); }
		catch (err) { result = { ok: false, reason: _('Could not apply steering changes.') }; }
		if (!result.ok) {
			unlock();
			status.textContent = result.reason + ' ' + _('Check the steering service before reloading.');
			return;
		}
		status.textContent = _('Steering changes applied.');
		if (onDone) await onDone();
	};
	const note = s => E('p', { class: 'ew-guard-note' }, [document.createTextNode(s)]);
	const row = ([label, value]) => E('div', { class: 'ew-review-row' }, [E('span', {}, [label]), E('strong', {}, [document.createTextNode(value)])]);
	const extras = [];
	if (Array.isArray(pre.warnings) && pre.warnings.length) extras.push(note(pre.warnings.join(' ')));
	if (Array.isArray(pre.steps) && pre.steps.length) {
		const steps = pre.steps.map(s => typeof s == 'string' ? s : (s?.detail || s?.text || '')).filter(Boolean);
		if (steps.length) extras.push(note(steps.join(' ')));
	}
	ui.showModal(title, [
		note(_('You can undo this change later from EasyWRT.')),
		...(Array.isArray(summary) ? summary.map(note) : [E('div', { class: 'ew-review-values' }, [
			E('strong', {}, [_('Settings to apply')]), ...(summary?.rows || []).map(row)
		]), summary?.scope ? row([_('Affected networks'), summary.scope]) : '']),
		...extras,
		E('p', { class: 'ew-review-warning' }, [_('Applying may briefly interrupt Wi-Fi. Network names, credentials and 802.11r stay unchanged. Other access points keep their own settings.')]),
		E('label', {}, [confirm, _(' I understand these changes may interrupt my connection.')]),
		E('div', { class: 'button-row' }, [E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [_('Cancel')]), save])
	], 'ew-steering-review');
}
return baseclass.extend({ networks, issues, hasPeer, tuning, preset, steeringState, review, steering, apData, roams, serviceState, serviceReview, serviceApply, jobStatus, followJob, applyService, consentFlow, setReadOnly });
