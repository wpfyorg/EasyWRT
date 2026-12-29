'use strict';
'require view';
'require dom';
'require uci';
'require cortex.set as set';
'require cortex.profiles as profiles';
'require cortex.data as data';
'require cortex.ui as cui';
'require ui';

let chanaiModule = null;
let apModule = null;
let apAvailable = false;
let wifiAvailable = true;
let readOnly = false;
let serviceOwnership = null;

async function optionalModule(name, has) {
	if (typeof L == 'undefined' || !L.require) return null;
	const mod = await L.require(name).catch(() => null);
	return mod && has(mod) ? mod : null;
}

async function routeAllowed(path) {
	if (typeof ui == 'undefined' || !ui.menu?.load) return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false;
	} catch (e) { return false; }
}

async function routeWritable(path) {
	if (typeof ui == 'undefined' || !ui.menu?.load) return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false && node.readonly !== true;
	} catch (e) { return false; }
}

async function loadSnapshot() {
	const saved = apAvailable && apModule?.snapshot ? await L.resolveDefault(apModule.snapshot(true), null) : null;
	return { ...(await profiles.steering()), saved };
}

const note = s => E('p', { class: 'ew-guard-note' }, [s]);
const button = (label, click, primary) => E('button', { type: 'button', class: primary ? 'btn primary' : 'btn', click }, [label]);
const field = (label, input) => E('label', { class: 'ew-setting' }, [E('span', { class: 'ew-grow' }, [label]), input]);
const toggle = checked => E('input', { type: 'checkbox', role: 'switch', class: 'u-toggle', checked: checked ? '' : null });
const bands = freq => freq >= 5925 ? '6 GHz' : freq >= 4900 ? '5 GHz' : freq >= 2400 && freq < 2500 ? '2.4 GHz' : '';
const locationLabel = c => [c.ap, c.band || c.channel].filter(Boolean).join(' · ');
const stamp = ts => new Date(ts * 1000).toLocaleString();
const loadClients = () => L.resolveDefault(data.load(true, { bandwidth: false }), null);
const labels = { normal: _('Normal'), dense: _('Dense'), custom: _('Custom') };

function observed(snapshot, localClients, ssid) {
	const { here, peers, clients, saved } = snapshot;
	const radios = new Map(), devices = new Map(), hosts = new Map();
	for (const ap of saved?.aps || []) if (ap.online) {
		const hints = snapshot.hosts?.[ap.mac];
		for (const ip of [ap.address, ...(hints?.ip6addrs || [])]) hosts.set(ip, hosts.has(ip) ? null : ap);
	}
	for (const [key, r] of Object.entries({ ...here, ...peers })) {
		if (!ssid || r.ssid !== ssid) continue;
		const host = key.includes('#') ? key.split('#')[0] : '';
		const peer = hosts.get(host);
		radios.set(key, { id: peer?.id || host || 'self', ap: host ? peer?.name || host : _('This router'),
			band: bands(r.freq), freq: r.freq, count: r.n_assoc, arrivals: r.roam_events?.target, departures: r.roam_events?.source });
	}
	// Multiple simultaneous reports are not evidence of a move.
	for (const [addr, links] of Object.entries(clients || {})) {
		const active = Object.keys(links).filter(k => links[k].connected === true && radios.has(k));
		const mac = addr.toUpperCase();
		if (active.length) devices.set(mac, active.length === 1 ? { ...radios.get(active[0]), mac, signal: links[active[0]].signal } : null);
	}
	for (const c of localClients) {
		const w = c.wireless, mac = c.mac?.toUpperCase();
		if (!mac || !ssid || w?.iface?.ssid !== ssid || w.iface.mode !== 'ap') continue;
		if (devices.has(mac) && devices.get(mac)?.id !== 'self') devices.set(mac, null);
		else devices.set(mac, { id: 'self', ap: _('This router'), mac, band: w.iface.radio?.band || devices.get(mac)?.band, signal: w.sta?.signal });
	}
	for (const ap of saved?.aps || []) if (ap.online) for (const c of ap.clients || []) {
		const mac = c.mac.toUpperCase();
		if (!ssid || c.ssid !== ssid) continue;
		if (devices.has(mac)) {
			if (devices.get(mac)?.id !== ap.id) devices.set(mac, null);
		} else devices.set(mac, { id: ap.id, ap: ap.name, mac, signal: c.signal, channel: c.channel ? _('Ch %d').format(c.channel) : '' });
	}
	return { radios: [...radios.values()], devices: [...devices.values()].filter(Boolean) };
}

function changes(previous, current, ts) {
	const moves = [];
	for (const c of current) {
		const old = previous.find(d => d.mac === c.mac);
		if (!old || (old.id === c.id && (!old.band || !c.band || old.band === c.band))) continue;
		moves.push({ mac: c.mac, ts, from: locationLabel(old), to: locationLabel(c), live: true });
	}
	return moves;
}

function activityLog(events, names) {
	if (!events.length) return [note(_('No switches observed.'))];
	const today = new Date(), yesterday = new Date();
	yesterday.setDate(today.getDate() - 1);
	const rows = [];
	let day;
	for (const e of events) {
		const date = new Date(e.ts * 1000);
		if (day !== date.toDateString()) {
			day = date.toDateString();
			rows.push(E('h4', {}, [day === today.toDateString() ? _('Today') : day === yesterday.toDateString() ? _('Yesterday') : date.toLocaleDateString()]));
		}
		const name = names.get(e.mac) || e.mac;
		const message = _('%s switched from %s to %s.').format(name, e.from, e.to);
		rows.push(E('div', { class: 'ew-event' }, [
			E('time', { datetime: date.toISOString(), title: stamp(e.ts) }, [date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })]),
			E('span', {}, [E('span', { class: 'ew-compact' }, [document.createTextNode(`${name} · ${e.from} → ${e.to}`)]),
				E('span', { class: 'ew-long' }, [document.createTextNode(message)]), e.live ? E('small', {}, [_('This session')]) : ''])
		]));
	}
	return rows;
}

function radioTable(radios, group) {
	const aps = new Map();
	for (const r of radios) {
		if (!aps.has(r.id)) aps.set(r.id, []);
		aps.get(r.id).push(r);
	}
	const sum = (rows, key) => rows.every(r => Number.isFinite(r[key])) ? String(rows.reduce((n,r) => n + r[key], 0)) : '—';
	const columns = ['2.4 GHz', '5 GHz', '6 GHz'].filter(b => b !== '6 GHz' || radios.some(r => r.band === b) || group?.some(x => x.band === '6g'));
	function channel(rows, band) {
		const channels = rows.filter(r => r.band === band).map(({ freq }) => {
			const n = freq === 2484 ? 14 : freq === 5935 ? 2 : (freq - (freq < 2500 ? 2407 : freq < 5925 ? 5000 : 5950)) / 5;
			return n > 0 && Number.isInteger(n) ? _('Ch %d').format(n) : `${freq} MHz`;
		});
		if (channels.length) return channels.join(', ');
		return rows[0].id === 'self' && group.some(x => x.off && data.BAND[x.band] === band) ? _('Off') : '—';
	}
	return set.table([
		[_('Access point'), ([r]) => E('div', {}, [E('strong', {}, [r.ap]), r.id === 'self' ? E('small', {}, [_('Controller')]) : ''])],
		...columns.map(b => [b, rows => {
			const value = channel(rows, b);
			return E('span', { class: rows.some(r => r.band === b) ? 'ew-channel' : '' }, [E('span', { class: 'ew-long' }, [b + ' ']), value]);
		}]),
		[_('Devices'), rows => E('span', {}, [sum(rows, 'count'), E('span', { class: 'ew-long' }, [_(' devices')])])],
		[_('Roams in / out'), rows => E('span', {}, [`${sum(rows, 'arrivals')} / ${sum(rows, 'departures')}`, E('span', { class: 'ew-long' }, [_(' roams')])]), 'ew-roams']
	], [...aps.values()], null, _('No steering radios reporting for this network.'));
}

const reading = c => Number.isFinite(c.signal) && c.signal < 0 ? c.signal : null;

function meter(dbm) {
	if (dbm == null) return '';
	const width = Math.max(2, Math.min(100, (dbm + 90) * 100 / 70));
	const tone = dbm >= -60 ? 'excellent' : data.signalLevel(dbm).tone;
	return E('div', { class: `ew-meter ${tone}`, 'aria-hidden': 'true' }, [E('div', { style: `width:${width}%` })]);
}

function deviceTable(devices, clients, names) {
	const remote = document.querySelector('meta[name="cx-remote"]')?.content;
	const matches = remote ? clients.filter(c => [c.ip, ...(c.ipaddrs || []), ...(c.ip6addrs || [])].includes(remote)) : [];
	const you = matches.length === 1 ? matches[0].mac?.toUpperCase() : null;
	const byMac = new Map(clients.map(c => [c.mac?.toUpperCase(), c]));
	function identity(c) {
		const client = byMac.get(c.mac);
		return E('div', { class: 'ew-identity' }, [
			E('span', { class: 'ew-device-icon' }, [client ? cui.client(client, 18) : data.icon('monitor')]),
			E('div', {}, [E('div', { class: 'ew-name' }, [names.get(c.mac) || c.mac, c.mac === you ? E('span', {}, [_('You')]) : '']),
				E('small', {}, [locationLabel(c)])]), meter(reading(c))
		]);
	}
	function signal(c) {
		const dbm = reading(c);
		if (dbm == null) return '—';
		const { tone } = data.signalLevel(dbm);
		return E('div', { class: `ew-signal ${tone}` }, [
			meter(dbm),
			E('span', {}, [`−${-dbm} `, E('small', {}, ['dBm'])]),
			tone === 'ok' ? '' : E('span', { class: 'ew-quality' }, [tone === 'bad' ? _('Poor') : _('Weak')])
		]);
	}
	devices.sort((a,b) => (reading(a) ?? 0) - (reading(b) ?? 0));
	return set.table([[_('Device'), identity], [_('Access point'), c => c.ap, 'ew-ap'], [_('Band'), c => c.band || c.channel || '—', 'ew-band'], [_('RSSI'), signal, 'ew-rssi']],
		devices, null, _('No devices reported on this network.'));
}

function editor(root, state, select, setup, cancel, snapshot, onDone) {
	const groups = profiles.networks(), network = select.cloneNode(true);
	network.value = select.value;
	network.disabled = network.hidden = false;
	network.setAttribute('aria-label', _('Main Wi-Fi network'));
	const scope = state.scope.join(', ') || _('All networks');
	const peers = toggle(state.peers), higher = toggle(setup || state.values.band_steering_interval !== '0');
	const neighbors = toggle(true), transitions = toggle(true);
	const fields = {}, presets = {};
	const initial = setup ? profiles.preset('normal') : { ...(state.preset === 'custom' ? {} : profiles.preset(state.preset)), ...state.values };
	const advanced = E('details', { open: state.preset === 'custom' && !setup ? '' : null }, [E('summary', {}, [
		E('strong', {}, [_('Advanced settings')]), E('small', { class: 'ew-grow' }, [_('Scan, timeout, minimum signal, higher-band limits')]),
		E('span', {}, [_('Show 7 values')]), E('span', {}, [_('Hide values')])
	])]);
	const choices = E('div', { class: 'ew-steer-options', role: 'radiogroup', 'aria-label': _('Roaming preset') });
	const setting = (label, hint, control) => field(E('span', {}, [E('strong', {}, [label]), E('small', {}, [hint])]), control);
	const higherRow = setting(_('Higher-band requests'), _('Ask devices to move to a higher band when the signal is strong.'), higher);
	const checks = E('div', { class: 'ew-steer-checks', 'aria-live': 'polite' });
	const submit = button(_('Review changes'), review, true);
	function sync() {
		for (const [name, input] of Object.entries(presets)) input.checked = Object.entries(profiles.preset(name)).every(([key,v]) => (key === 'band_steering_interval' && fields[key].disabled) || fields[key].value === v);
	}
	for (const [key,label,min,max] of profiles.tuning) {
		const value = key === 'band_steering_interval' && initial[key] === '0' ? profiles.preset(state.preset)[key] : initial[key];
		fields[key] = E('input', { type: 'number', value: value ?? '', min, max: key === 'min_snr' ? 0 : max, placeholder: _('Default'), input: sync });
		advanced.appendChild(field(label, fields[key]));
	}
	for (const [name, hint, limits] of [
		['normal', _('Most homes and multi-AP setups.'), _('Scan −68 dBm · Roam −72 dBm · 8 dB gain · 10 s timeout')],
		['dense', _('Closely spaced access points with overlap.'), _('Scan −60 dBm · Roam −67 dBm · 6 dB gain · 3 s timeout · Min −80 dBm')]
	]) {
		const input = presets[name] = E('input', { type: 'radio', name: 'steering' });
		input.onchange = () => { for (const [key,v] of Object.entries(profiles.preset(name))) fields[key].value = v; };
		choices.appendChild(E('label', {}, [input, E('span', {}, [
			E('strong', {}, [labels[name]]), !setup && state.preset === name ? E('small', { class: 'ew-current' }, [_('Current')]) : '',
			E('small', {}, [hint]), E('small', {}, [limits, setup ? '' : name === 'normal' ? _(' · Higher band −60 dBm / 120 s') : _(' · Higher band −50 dBm / 30 s')]),
			name === 'dense' ? E('small', { class: 'ew-steer-risk' }, [_('Weak devices may drop before another access point reaches them.')]) : ''
		])]));
	}
	higher.onchange = () => {
		fields.band_steering_interval.disabled = fields.band_steering_min_snr.disabled = !higher.checked;
		sync();
	};
	function compatibility() {
		const group = groups[select.value] || [], ssid = group[0]?.ap.ssid;
		const active = group.filter(x => !x.off), peer = profiles.hasPeer(snapshot, ssid);
		const local = !profiles.issues(group).length;
		if (higherRow.hidden || !local) higher.checked = local;
		higherRow.hidden = !local;
		higher.onchange();
		const problems = profiles.issues(group, peers.checked && peer);
		if (state.scope.some(name => name !== ssid)) problems.push(_('Existing steering settings cover different networks.'));
		if (snapshot?.conflict) problems.push(snapshot.conflict === 'dawn' ? _('DAWN is active. Disable DAWN before changing uSteer settings.') : _('Another steering service is active. Disable it before changing uSteer settings.'));
		submit.disabled = !!problems.length;
		function check(ok, title, hint) {
			return E('div', { class: ok ? 'ok' : 'warn' }, [E('span', { 'aria-hidden': 'true' }, [ok ? '✓' : '!']),
				E('div', {}, [E('strong', {}, [document.createTextNode(title)]), E('small', {}, [hint])])]);
		}
		checks.replaceChildren(E('strong', {}, [_('Compatibility check')]),
			check(!!active.length, active.length ? active.map(x => data.bandLabel(x.band)).join(' · ') : _('No active bands'),
				peer ? _('Another access point reports this network. Check that its security and password match.') : _('No other access point confirmed for this network.')),
			...problems.map(problem => check(false, problem, wifiAvailable ? E('a', { class: 'u-link', href: L.url('admin/settings/wifi') }, [_('Edit Wi-Fi')]) : '')),
			...(!problems.length ? [check(local, local ? _('Local security and passwords match') : _('Local band switching is unavailable'),
				local ? _('This router can request band changes.') : E('span', {}, [_('Only multi-AP roaming is available. Higher-band requests will be off. '),
					wifiAvailable ? E('a', { class: 'u-link', href: L.url('admin/settings/wifi') }, [_('Edit Wi-Fi')]) : '']))] : []),
			check(true, _('802.11r stays unchanged'), _('Fast roaming keys stay as they are.')));
	}
	if (setup) {
		network.onchange = () => { select.value = network.value; select.onchange?.(); compatibility(); };
		peers.onchange = compatibility;
		compatibility();
	} else {
		if (!higher.checked) higher.disabled = !groups.some(g => (!state.scope.length || state.scope.includes(g[0].ap.ssid)) && !profiles.issues(g).length);
		higher.onchange();
	}
	function review() {
		const choice = { tuning: {}, current: state.values, conflict: snapshot?.conflict }, onOff = input => input.checked ? _('On') : _('Off');
		const rows = [[_('Multi-AP roaming'), onOff(peers)], [_('Higher-band requests'), onOff(higher)],
			[_('Roaming preset'), presets.normal.checked ? labels.normal : presets.dense.checked ? labels.dense : labels.custom]];
		const selectedGroup = groups[select.value] || groups[0];
		const networkName = setup ? (groups[select.value]?.[0]?.ap.ssid || network.selectedOptions?.[0]?.textContent) : (state.scope[0] || selectedGroup?.[0]?.ap.ssid);
		if (networkName) choice.network = networkName;
		if (setup) {
			Object.assign(choice, { steer: presets.dense.checked ? 'dense' : 'normal', group: select.value, snapshot,
				higher: higher.checked, neighbors: neighbors.checked, transitions: transitions.checked });
			rows.push([_('Neighbor reports (802.11k)'), onOff(neighbors)], [_('Transition requests (802.11v)'), onOff(transitions)]);
		} else if (!higher.checked && initial.band_steering_interval !== '0') choice.steer = 'off';
		if (setup || state.peers !== peers.checked) choice.peers = peers.checked;
		for (const [key,label] of profiles.tuning) {
			const input = fields[key];
			if (key === 'band_steering_interval' && input.disabled) {
				rows.push([label, _('Disabled')]);
				continue;
			}
			rows.push([label, key === 'min_snr' && input.value === '0' ? _('Disabled') : input.value || _('Default')]);
			if (setup || input.value !== (initial[key] ?? '')) choice.tuning[key] = input.value;
		}
		profiles.review(root, choice, _('Review steering changes'), { rows, scope: (setup ? network.selectedOptions[0].textContent : scope) + ' · ' + _('This router') }, onDone);
	}
	return E('div', { class: 'ew-editor ew-steering-form' + (setup ? ' setup' : '') }, [
		E('div', { class: 'ew-steer-head' }, [E('strong', {}, [setup ? _('Set up band steering') : _('Edit steering settings')]),
			E('small', {}, [document.createTextNode(setup ? _('Detected from Wi-Fi and access point settings') : scope + ' · ' + _('This router'))])]),
		setup ? setting(_('Main Wi-Fi network'), _('Steering will manage this network on this router.'), network) : '', setup ? checks : '',
		setting(_('Multi-AP roaming'), _('Share device and radio information with other access points only on a trusted LAN.'), peers), higherRow,
		E('div', { class: 'ew-steer-presets' }, [E('strong', {}, [_('Roaming preset')]),
			E('small', {}, [_('Thresholds for scanning and moving devices. Higher-band requests use their own.')]), choices]),
		setup ? setting(_('Neighbor reports (802.11k)'), _('Help devices find nearby access points.'), neighbors) : '',
		setup ? setting(_('Transition requests (802.11v)'), _('Ask a device to move when another access point is better.'), transitions) : '', advanced,
		E('div', { class: 'ew-steer-footer' }, [E('small', {}, [setup ? _('Review every value before saving.') : _('SSID, Wi-Fi credentials and 802.11r stay unchanged.')]),
			E('div', { class: 'ew-actions' }, [button(_('Cancel'), cancel), submit])])
	]);
}

return view.extend({
	async load() {
		let ap = await optionalModule('cortex.accesspoints', () => true);
		if (!ap && (typeof L == 'undefined' || !L.require) && typeof accesspoints != 'undefined') ap = accesspoints;
		apModule = ap;
		apAvailable = !!ap && await routeAllowed([ 'admin', 'settings', 'accesspoints' ]);
		wifiAvailable = await routeAllowed([ 'admin', 'settings', 'wifi' ]);
		readOnly = !(await routeWritable([ 'admin', 'settings', 'profiles' ]));
		if (profiles.setReadOnly) profiles.setReadOnly(readOnly);
		serviceOwnership = profiles.serviceState ? await L.resolveDefault(profiles.serviceState(), null) : null;
		chanaiModule = await optionalModule('cortex.chanai', (m) => typeof m.available == 'function' || typeof m.tabs == 'function');
		if (!chanaiModule && (typeof L == 'undefined' || !L.require) && typeof chanai != 'undefined') chanaiModule = chanai;
		return Promise.all([set.useStyles(), Promise.all([data.loadCss('optimization'), data.loadCss('steering-form')]), set.loadOpt(['wireless', 'usteer']),
			chanaiModule?.available ? chanaiModule.available() : false,
			L.resolveDefault(profiles.roams(), {}), loadClients(), loadSnapshot()]);
	},
	render([,,, available, history, network, snapshot]) {
		history = history && typeof history == 'object' ? history : {};
		const recorded = Array.isArray(history.moves) ? history.moves : [];
		const root = E('div', { class: 'u-set ew-opt' });
		let groups = profiles.networks(), services = uci.sections('usteer','usteer');
		let serviceCount = services.length;
		let service = services.length === 1 ? services[0] : null;
		const select = E('select', { 'aria-label': _('Wi-Fi network') }, groups.map(([x], i) => E('option', { value: i }, [document.createTextNode(x.ap.ssid)])));
		const saved = profiles.steeringState(service, snapshot.live);
		const preferred = groups.findIndex(g => g.some(x => !x.off) && (!saved.scope.length || saved.scope.includes(g[0].ap.ssid)));
		if (preferred >= 0) select.selectedIndex = preferred;
		const summary = E('div'), status = E('div'), form = E('div'), peers = E('div'), advice = E('div'), devices = E('div', { class: 'ew-devices' });
		const log = E('div', { class: 'ew-log', role: 'region', 'aria-label': _('Steering events'), tabindex: 0 });
		const updated = E('small'), count = E('small', { class: 'ew-count' }), weak = E('small', { class: 'ew-weak' });
		const recommendation = E('section', { class: 'u-sbox ew-recommend' });
		const filter = E('select', { 'aria-label': _('Filter by device') }, [E('option', { value: '' }, [_('All devices')])]);
		const names = new Map(), options = new Set();
		let previous = [], moves = [], last = 0;
		const group = () => groups[select.value];
		const usable = () => serviceCount === 0 || (serviceCount === 1 && !!service && String(service.network) === 'lan');
		const nonLan = () => serviceCount === 1 && !!service && String(service.network) !== 'lan';
		const isSetup = () => serviceCount === 0 || (serviceCount === 1 && !!service && String(service.network) === 'lan' && service.enabled === '0');
		const ownershipBox = E('div', { class: 'ew-actions ew-ownership' });
		function closeEditor() {
			form.replaceChildren();
			select.disabled = select.hidden = edit.hidden = overview.hidden = false;
		}
		const edit = button(isSetup() ? _('Set up') : _('Edit settings'), () => {
			if (readOnly || !isManaged()) return;
			const setup = isSetup();
			const cancel = () => {
				closeEditor();
				panel.querySelector('[role=status]').textContent = '';
				draw();
				edit.focus();
			};
			dom.content(form, editor(root, profiles.steeringState(service, snapshot.live), select, setup, cancel, snapshot, refreshAll));
			select.disabled = edit.hidden = overview.hidden = true;
			select.hidden = setup;
			drawSummary();
			form.querySelector('select, input')?.focus();
		});
		const panel = E('section', {}, [E('div', { class: 'u-ap-head' }, [
			E('div', { class: 'ew-grow' }, [status, summary]), E('div', { class: 'ew-actions' }, [groups.length ? select : '', edit])
		]), ownershipBox, form, E('p', { role: 'status' })]);
		function ownershipMode() {
			const own = serviceOwnership && typeof serviceOwnership == 'object' ? serviceOwnership : null;
			return { own, mode: own?.ownership?.mode || null, detected: own?.detected || null };
		}
		function isManaged() { return ownershipMode().mode === 'managed'; }
		async function refreshAll() {
			closeEditor();
			if (typeof uci.unload === 'function') uci.unload([ 'wireless', 'usteer' ]);
			try { if (set.loadOpt) await set.loadOpt([ 'wireless', 'usteer' ]); } catch (err) {}
			const services = uci.sections('usteer', 'usteer');
			serviceCount = services.length;
			service = services.length === 1 ? services[0] : null;
			serviceOwnership = profiles.serviceState ? await L.resolveDefault(profiles.serviceState(), null) : null;
			const previousSsid = groups[Number(select.value)]?.[0]?.ap.ssid;
			groups = profiles.networks();
			dom.content(select, groups.map(([x], i) => E('option', { value: i }, [document.createTextNode(x.ap.ssid)])));
			const keep = groups.findIndex(g => g[0]?.ap.ssid === previousSsid);
			if (keep >= 0) select.value = String(keep);
			else if (groups.length) select.value = '0';
			[network, snapshot] = await Promise.all([loadClients(), loadSnapshot()]);
			draw();
			if (!readOnly) edit.focus?.();
		}
		async function removeFlow() {
			const { own } = ownershipMode();
			const installed = own?.ownership?.origin === 'install';
			const purge = E('input', { type: 'checkbox' });
			const status = panel.querySelector('[role=status]');
			let pre;
			try { pre = await profiles.serviceReview('remove', null, { purge: false, confirm_purge: false }); }
			catch (err) { pre = null; }
			if (!pre || pre.ok !== true || pre.can_apply !== true) {
				if (status) status.textContent = pre?.reason || pre?.blockers?.[0] || _('The router did not allow this change.');
				return;
			}
			const confirm = button(_('Remove'), async () => {
				if (confirm.disabled) return;
				confirm.disabled = true;
				const purgeWanted = installed && purge.checked;
				const options = { purge: purgeWanted, confirm_purge: purgeWanted };
				let check;
				try { check = await profiles.serviceReview('remove', null, options); }
				catch (err) { check = null; }
				if (!check || check.ok !== true || check.can_apply !== true) {
					confirm.disabled = false;
					if (status) status.textContent = check?.reason || check?.blockers?.[0] || _('The router did not allow this change.');
					return;
				}
				ui.hideModal();
				const result = await profiles.applyService(panel, 'remove', null, options, _('Removing uSteer…'));
				if (!result.ok) {
					if (status) status.textContent = result.reason;
					return;
				}
				await refreshAll();
			}, true);
			const steps = Array.isArray(pre.steps) ? pre.steps.map(s => typeof s == 'string' ? s : (s?.detail || s?.text || '')).filter(Boolean).join(' ') : '';
			const warnings = Array.isArray(pre.warnings) ? pre.warnings.join(' ') : '';
			ui.showModal(_('Remove uSteer from EasyWRT?'), [
				note(_('Removing restores configuration changes owned by EasyWRT. Settings and history are kept by default. Only a uSteer package installed by EasyWRT is stopped, disabled and removed.')),
				warnings ? note(warnings) : '',
				steps ? note(steps) : '',
				installed ? E('label', {}, [purge, _(' Also permanently delete EasyWRT-owned uSteer settings')]) : '',
				installed ? note(_('Deleted settings cannot be restored. Configuration changed outside EasyWRT is kept.')) : '',
				E('div', { class: 'button-row' }, [button(_('Cancel'), () => ui.hideModal()), confirm])
			], 'ew-guard-modal');
		}
		function drawOwnership() {
			const { own, mode, detected } = ownershipMode();
			const present = !!(own && (detected?.present || own.config || own.daemon || own.setup === false));
			const retained = !!(own && detected?.config === true && detected?.service === false);
			const rows = [];
			if (readOnly) rows.push(note(_('Read-only access. Changing steering settings requires administrator write access.')));
			else if (mode === 'connected') {
				rows.push(note(_('Connected read-only. Import and manage uSteer before changing settings.')),
					button(_('Disconnect'), () => profiles.consentFlow(panel, 'disconnect', 'disconnect', {}, _('Disconnect uSteer?'), [
						_('This forgets the EasyWRT connection. The external uSteer service, settings and history stay unchanged.')
					], _('Disconnect'), refreshAll)));
			} else if (mode !== 'managed' && retained) {
				rows.push(note(_('uSteer is not installed, but its settings are kept. Reinstall the package and manage it without discarding those settings.')),
					button(_('Reinstall and manage'), () => profiles.consentFlow(panel, 'reinstall', 'reinstall', {}, _('Reinstall and manage uSteer?'), [
						_('EasyWRT installs the fixed uSteer package from configured feeds, keeps the existing uSteer settings and records managed ownership. The service stays off until you set it up.')
					], _('Reinstall and manage'), refreshAll), true));
			} else if (mode !== 'managed' && present) {
				rows.push(note(_('uSteer is running outside EasyWRT. Import and manage it before changing settings, or connect read-only.')),
					button(_('Import and manage'), () => profiles.consentFlow(panel, 'import', 'import', {}, _('Import and manage uSteer?'), [
						_('EasyWRT snapshots the existing uSteer configuration and records managed ownership. The service and its settings stay unchanged.')
					], _('Import and manage'), refreshAll), true),
					button(_('Connect only'), () => profiles.consentFlow(panel, 'connect', 'connect', {}, _('Connect uSteer read-only?'), [
						_('EasyWRT records a read-only connection for status and roaming history. It does not change the service or its settings.')
					], _('Connect only'), refreshAll)));
			} else if (mode !== 'managed' && own && own.ok !== false && !present) {
				rows.push(note(_('uSteer is not installed. EasyWRT can install the fixed package and manage it.')),
					button(_('Install and manage'), () => profiles.consentFlow(panel, 'install', 'managed', {}, _('Install and manage uSteer?'), [
						_('EasyWRT installs the fixed uSteer package from configured feeds and records managed ownership. The service stays off until you set it up. Settings and history are kept unless you remove them separately.')
					], _('Install uSteer'), refreshAll), true));
			} else if (mode === 'managed') {
				if (own?.transaction?.snapshot) rows.push(button(_('Restore saved settings'), () => profiles.consentFlow(panel, 'restore', null, {}, _('Restore saved settings?'), [
					_('This restores the configuration snapshot saved by EasyWRT and reloads Wi-Fi and uSteer. Configuration changed outside EasyWRT is not overwritten.')
				], _('Restore'), refreshAll)));
				rows.push(button(_('Remove'), removeFlow));
			}
			dom.content(ownershipBox, rows);
		}
		const access = E('section', { class: 'u-sbox ew-peers' }, [
			E('div', { class: 'u-sbox-h' }, [E('span', {}, [_('Access points')]),
				apAvailable ? E('a', { class: 'u-link', href: L.url('admin/settings/accesspoints') }, [_('Manage')]) : '',
				wifiAvailable ? E('a', { class: 'u-link', href: L.url('admin/settings/wifi') }, [_('Edit Wi-Fi')]) : '']),
			peers, advice
		]);
		function drawSummary() {
			const setup = isSetup(), ok = usable();
			const state = profiles.steeringState(service, snapshot.live);
			const interval = state.values.band_steering_interval;
			const live = !!snapshot.live;
			const selected = group();
			const problems = selected ? profiles.issues(selected) : [_('Create a Wi-Fi network on the main LAN first.')];
			const active = selected?.filter(x => !x.off), off = selected?.find(x => x.off);
			if (active?.length === 1 && off && active[0].band !== off.band)
				problems[0] = _('Only %s is active. %s is off.').format(data.bandLabel(active[0].band), data.bandLabel(off.band));
			if (state.scope.length && !state.scope.includes(selected?.[0].ap.ssid)) problems.unshift(_('This network is outside the current steering settings.'));
			if (state.scope.length > 1) problems.unshift(_('Existing steering settings cover different networks. Review them first.'));
			edit.textContent = setup ? _('Set up') : _('Edit settings');
			edit.disabled = readOnly || !isManaged() || !ok || state.scope.length > 1 || !!snapshot.conflict || (setup && (!groups.length || live)) || root.inert;
			drawOwnership();
			const missing = active?.some(({ ap }) => ap.ieee80211k !== '1' || ap.bss_transition !== '1');
			const enable = () => profiles.review(root, { enableKV: true, neighbors: true, transitions: true, network: state.scope[0] || selected?.[0]?.ap.ssid, group: select.value, conflict: snapshot.conflict }, _('Enable 802.11k/v?'), [
				_('Enable neighbor reports and transition requests for %s. Wi-Fi may reload.').format(select.selectedOptions[0].textContent)
			], refreshAll);
			dom.content(status, live ? _('Steering is on') : setup ? _('Steering is off') : _('Live status unavailable'));
			const details = [state.preset === 'custom' ? _('Custom settings') : _('%s preset').format(labels[state.preset]),
				state.peers ? _('Multi-AP roaming') : _('Multi-AP roaming off'), state.scope.join(', '),
				interval === '0' ? _('Higher-band requests off') : ''].filter(Boolean).join(' · ');
			const conflictText = snapshot.conflict === 'dawn' ? _('DAWN is active. Disable DAWN before changing uSteer settings.') : _('Another steering service is active. Disable it before changing uSteer settings.');
			summary.textContent = nonLan() ? _('uSteer is configured for another network. EasyWRT will not change it.') :
				!ok ? _('Set up one steering service on the main LAN to edit these settings.') :
				snapshot.conflict ? conflictText :
				live && setup ? _('Running now, but disabled in the saved settings. Check pending changes.') :
				live ? details : setup ? (problems.length ? problems.join(' ') : _('Select a network to set up roaming.')) : _('Saved settings: %s').format(details);
			dom.content(advice, !setup && problems.length ? note(_('On this router: %s').format(problems.join(' '))) :
				missing && !setup && !select.disabled && !edit.disabled ? [note(_('Neighbor reports or transition requests are off on this router.')), button(_('Enable 802.11k/v'), enable)] : '');
		}
		function drawLog() {
			const events = [...moves, ...recorded].sort((a,b) => b.ts - a.ts);
			for (const { mac } of events) if (!options.has(mac)) {
				options.add(mac);
				filter.appendChild(E('option', { value: mac }, [document.createTextNode(names.get(mac) || mac)]));
			}
			const top = log.scrollTop;
			dom.content(log, activityLog(events.filter(e => !filter.value || e.mac === filter.value), names));
			log.scrollTop = top;
		}
		function draw() {
			drawSummary();
			const clients = network?.clients || [];
			for (const [mac,h] of Object.entries(snapshot.hosts || {})) if (h.name) names.set(mac.toUpperCase(), h.name);
			for (const c of clients) if (c.mac && c.display) names.set(c.mac.toUpperCase(), c.display);
			const state = observed(snapshot, clients, group()?.[0].ap.ssid);
			const now = Date.now() / 1000;
			const weakCount = state.devices.filter(c => reading(c) != null && data.signalLevel(c.signal).tone !== 'ok').length;
			count.textContent = String(state.devices.length);
			weak.textContent = weakCount ? _('%d weak').format(weakCount) : '';
			updated.textContent = snapshot.here && snapshot.peers && snapshot.clients ? _('Updated %s').format(new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) : _('Device data may be incomplete.');
			if (now - last < 25) moves = [...changes(previous, state.devices, now), ...moves].slice(0, 100);
			previous = state.devices;
			last = now;
			dom.content(peers, radioTable(state.radios, group()));
			const other = new Set(state.radios.map(r => r.id).filter(id => id !== 'self')).size;
			const config = profiles.steeringState(service, snapshot.live);
			recommendation.hidden = !snapshot.live || !other || !config.peers || !state.devices.length || !snapshot.clients || !snapshot.here || !state.radios.some(r => r.id === 'self') ||
				(config.scope.length > 0 && !config.scope.includes(group()?.[0].ap.ssid));
			if (!recommendation.hidden) {
				const normal = config.preset === 'normal';
				const recent = history.ts && recorded.length && Math.abs(now - history.ts) < 600;
				const evidence = [weakCount === 1 ? _('1 weak device') : _('%d weak devices').format(weakCount), _('Other access points: %d').format(other)];
				if (recent) evidence.push(_('Recorded switches across all networks in 24 h: %d').format(recorded.filter(e => e.ts > now - 86400).length));
				recommendation.classList.toggle('ew-keep', normal);
				dom.content(recommendation, [E('div', { class: 'u-sbox-h' }, [E('span', {}, [_('Recommendation')])]),
					E('div', { class: 'ew-between' }, [E('div', {}, [E('strong', {}, [normal ? _('Keep Normal') : _('Not enough data to suggest a change')]),
						E('p', {}, [weakCount ? _('A weak signal alone doesn’t show that another access point has better coverage.') : _('No weak signals reported on this network.')]),
						E('small', {}, [evidence.join(' · ')])]), review])]);
				review.disabled = edit.disabled;
			}
			const top = devices.firstChild?.scrollTop || 0;
			dom.content(devices, deviceTable(state.devices, clients, names));
			devices.firstChild.scrollTop = top;
			drawLog();
		}
		select.onchange = () => { previous = []; draw(); };
		filter.onchange = () => { log.scrollTop = 0; drawLog(); };
		const list = set.box(_('Devices'), null, [devices]);
		list.querySelector('.u-sbox-h').append(count, weak, updated);
		const activity = set.box(_('Steering log'), null, [log, E('small', { class: 'ew-source' }, [history.ts ?
			_('All networks · Saved history: %s').format(stamp(history.ts)) : _('Only switches observed while this page is open.')])]);
		const heading = activity.querySelector('.u-sbox-h');
		dom.content(heading.querySelector('span'), [E('b', { class: 'ew-compact' }, [_('Activity')]), E('b', { class: 'ew-long' }, [_('Steering log')])]);
		heading.appendChild(filter);
		const review = button(_('Review settings'), () => edit.click());
		const overview = E('div', {}, [E('div', { class: 'ew-activity-grid' }, [list, activity]), recommendation, access]);
		const tabs = chanaiModule?.tabs ? chanaiModule.tabs('steering', available) :
			E('div', { class: 'ew-opt-head' }, [E('h2', {}, [_('Wi-Fi Optimization')])]);
		dom.content(root, [tabs, panel, overview]);
		draw();
		if (isSetup() && !edit.disabled) edit.click();
		data.poll(async () => {
			[network, snapshot] = await Promise.all([loadClients(), loadSnapshot()]);
			draw();
		}, 10);
		return root;
	},
	handleSave: null, handleSaveApply: null, handleReset: null
});
