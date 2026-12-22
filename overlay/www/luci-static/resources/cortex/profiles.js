'use strict';
'require baseclass';
'require ui';
'require uci';

const list = v => v == null ? [] : Array.isArray(v) ? v : [v];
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
		for (const { ap, off } of group) if (!off) update('wireless', ap, {
			ieee80211k: choice.neighbors === false ? '0' : '1', bss_transition: choice.transitions === false ? '0' : '1'
		});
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
	for (const [key,label,min,max,,,scale = 1] of tuning) {
		if (values.band_steering_interval === '0' && key === 'band_steering_interval') continue;
		const v = requested[key];
		if (v == null) continue;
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

function review(host, choice, title, summary) {
	const status = host.querySelector('[role=status]');
	let edits;
	try { edits = plan(choice); }
	catch (err) { status.textContent = err.message; return; }
	if (!edits.length) { status.textContent = _('These settings are already in place.'); return; }
	const confirm = E('input', { type: 'checkbox' });
	const save = E('button', { type: 'button', class: 'btn primary', disabled: '' }, [_('Save for review')]);
	confirm.onchange = () => { save.disabled = !confirm.checked; };
	save.onclick = async () => {
		if (!confirm.checked || save.disabled) return;
		save.disabled = true;
		ui.hideModal();
		for (const el of host.querySelectorAll('.u-ap-head button,.ew-editor button,.ew-editor input,.ew-editor select')) el.disabled = true;
		try {
			for (const { config, id, delta } of edits)
				for (const [key, value] of delta) uci.set(config, id, key, value);
			await uci.save();
			await ui.changes.init();
			status.textContent = _('Saved for review. Choose Save & Apply to use these changes or Revert to cancel.');
		} catch (err) { status.textContent = err.message + ' ' + _('Check pending changes before reloading.'); }
	};
	const note = s => E('p', { class: 'ew-guard-note' }, [document.createTextNode(s)]);
	const row = ([label, value]) => E('div', { class: 'ew-review-row' }, [E('span', {}, [label]), E('strong', {}, [document.createTextNode(value)])]);
	ui.showModal(title, [
		note(_('Saving stages these settings. Nothing changes until you choose Save & Apply.')),
		...(Array.isArray(summary) ? summary.map(note) : [E('div', { class: 'ew-review-values' }, [
			E('strong', {}, [_('Settings to save')]), ...summary.rows.map(row)
		]), row([_('Affected networks'), summary.scope])]),
		E('details', {}, [E('summary', {}, [_('Technical details')]),
			...edits.map(e => note(e.id + ': ' + e.delta.map(([k,v]) => k + ' = ' + v).join(', ')))]),
		E('p', { class: 'ew-review-warning' }, [_('Applying may briefly interrupt Wi-Fi. Network names, credentials and 802.11r stay unchanged. Other access points keep their own settings.')]),
		E('label', {}, [confirm, _(' I understand these changes may interrupt my connection.')]),
		E('div', { class: 'button-row' }, [E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [_('Cancel')]), save])
	], 'ew-steering-review');
}

return baseclass.extend({ networks, issues, hasPeer, tuning, preset, steeringState, review });
