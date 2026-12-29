'use strict';
'require view';
'require ui';
'require dom';
'require poll';
'require cortex.set as set';
'require cortex.accesspoints as accesspoints';

function explain(code) {
	return ({
		waiting: _('Waiting for the first report'), stale: _('No recent report'),
		ssh: _('Check SSH access, the reporting key and the pinned host key.'),
		timeout: _('AP did not respond in time.'), malformed: _('Invalid hostapd report.'),
		no_openssh: _('Install the OpenSSH client on this controller.'),
		duplicate: _('This address and SSH port are already registered.'),
		adopted: _('This MAC is already adopted.'), limit: _('The controller supports up to 32 APs.'),
		mac: _('Could not find this IP on the LAN. Check the address or enter the management MAC.'),
		verify: _('Could not verify this AP. Check its address and SSH port, then run the setup command again.'),
		pending: _('This setup is no longer pending. Refresh the access points list.'),
		dependencies: _('Install the OpenSSH client and key generator on this router.'),
		keygen: _('Could not generate a reporting key.'), write: _('Could not save the pairing.'),
		confirm: _('Confirm this action first.'), invalid: _('Enter valid values.'), not_found: _('Not found. Refresh and try again.'),
		unavailable: _('This access point is offline or has not allowed device management.'),
		save: _('Could not save the change.'), key: _('Enter a valid Wi-Fi password.'), limit: _('Too many entries.'),
		too_large: _('The Wi-Fi configuration is too large.'), backup: _('Could not back up the AP first. Nothing was changed.'),
		apply: _('The AP did not confirm the change. Use Rollback if needed.'), no_bands: _('No matching radio band on this AP.'),
		keep: _('The AP did not confirm the new Wi-Fi settings and will roll back automatically.'),
		helper_upgrade: _('Update device management on this AP first.'),
		ssh: _('The AP did not answer over SSH.')
	})[code] || code;
}

function privateAddress(value) {
	const parts = value.split('.');
	if (parts.length !== 4 || parts.some(p => !/^(0|[1-9]\d{0,2})$/.test(p) || +p > 255)) return false;
	const [a, b] = parts.map(Number);
	return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function button(label, click, cls = 'u-link') {
	return E('button', { type: 'button', class: cls, click }, [label]);
}

function field(label, input) {
	return E('label', { class: 'u-ap-field' }, [label, input]);
}

function copyButton(label, area, details) {
	const copy = button(label, async () => {
		try {
			await navigator.clipboard.writeText(area.value);
		} catch {
			if (details) details.open = true;
			area.focus();
			area.select();
			if (!document.execCommand?.('copy')) {
				copy.textContent = _('Copy selected text');
				return;
			}
		}
		copy.textContent = _('Copied');
	}, details ? 'btn' : 'u-link');
	return copy;
}

function commandBox(command) {
	const area = E('textarea', { readonly: '', rows: 6, spellcheck: 'false', 'aria-label': _('Command') });
	area.value = command;
	const details = E('details', {}, [E('summary', {}, [_('Show command')]), area]);
	return E('div', { class: 'u-ap-command' }, [copyButton(_('Copy command'), area, details), details]);
}

function checked(result, key) {
	if (!result?.[key] || result.error) throw new Error(explain(result?.error) || _('No response from the controller.'));
	return result[key];
}

function dialog(title, body, action, run, negative = false, busy) {
	const error = E('p', { role: 'alert', class: 'alert-message error', style: 'display:none' });
	const cancel = button(_('Cancel'), () => ui.hideModal(), 'btn');
	const submit = button(action, async () => {
		cancel.disabled = submit.disabled = true;
		if (busy) submit.textContent = busy;
		error.style.display = 'none';
		try { await run(); }
		catch (e) {
			error.textContent = e.message || String(e);
			error.style.display = 'block';
		} finally {
			cancel.disabled = submit.disabled = false;
			if (busy) submit.textContent = action;
		}
	}, 'btn ' + (negative ? 'cbi-button-negative' : 'cbi-button-positive'));
	ui.showModal(title, [E('div', { class: 'u-ap-body' }, body), error, E('div', { class: 'button-row' }, [cancel, submit])], 'u-ap-modal');
}

return view.extend({
	load() { return Promise.all([set.useStyles(), accesspoints.snapshot().catch(() => null)]); },
	render([, state]) {
		const page = E('div', { class: 'u-set u-ov' });
		const notify = e => ui.addNotification(null, E('p', {}, [e.message || String(e)]), 'error');
		let revision = 0;
		const refresh = async () => {
			const request = ++revision;
			try {
				const snapshot = await accesspoints.snapshot();
				if (request === revision) draw(snapshot);
			} catch (e) { notify(e); }
		};
		const finish = async mac => {
			checked(await accesspoints.remove(mac), 'ok');
			ui.hideModal();
			await refresh();
		};
		const forget = async ap => {
			const label = ap.source === 'inventory' && !ap.pending && !ap.address;
			const body = [E('p', {}, [ap.name, ' · ', ap.mac])];
			if (!label) {
				try {
					const command = checked(await accesspoints.revoke(ap.mac), 'remove');
					body.push(E('p', {}, [_('Run this command over trusted SSH on the AP first. Removing the controller entry alone does not revoke SSH access.')]), commandBox(command));
				} catch (e) { notify(e); return; }
			}
			const title = label ? _('Forget label') : _('Remove access point');
			dialog(title, body, title, () => finish(ap.mac), true);
		};
		const pair = (ap, command) => {
			const ssh = E('input', { readonly: '', 'aria-label': _('SSH command'), value: 'ssh ' + (ap.port === 22 ? '' : '-p ' + ap.port + ' ') + 'root@' + ap.address });
			dialog(_('Pair access point'), [
				E('div', { class: 'u-ap-target' }, [E('strong', {}, [ap.name]), ap.address, ' · ', ap.mac]),
				E('div', {}, [
					E('strong', {}, [_('1. Sign in to the AP over trusted SSH')]),
					E('div', { class: 'u-ap-ssh' }, [ssh, copyButton(_('Copy'), ssh)])
				]),
				E('div', {}, [
					E('strong', {}, [_('2. Run the setup command on the AP')]),
					ap.manage ? _('Run on the AP as root. Grants reporting, Wi-Fi provisioning, backups, logs and restart. Keep the command private.') : ap.chanai ? _('Run on the AP as root. Grants reporting, scans and channel proposal control. Keep the command private.') : _('Run it as root, not on this router. It grants read-only access to firmware, client and port reports. Keep the command private.'),
					commandBox(command)
				]),
				E('div', {}, [_('When the AP prints “Ready to pair”, verify the connection.')])
			], _('Verify and add'), async () => {
				checked(await accesspoints.confirm(ap.mac), 'ok');
				ui.hideModal();
				await refresh();
			}, false, _('Verifying…'));
		};
		const adopt = (ap = {}, saved = false) => {
			const input = (value, placeholder, maxlength) => E('input', { type: 'text', value: String(value || ''), placeholder, maxlength, spellcheck: 'false' });
			const mac = input(ap.mac, '02:11:22:33:44:55', 17);
			mac.readOnly = saved;
			const name = input(ap.name, _('Office'), 64);
			const address = input(ap.address, '192.168.1.2', 15);
			const port = input(ap.port || 22, '22', 5);
			port.inputMode = 'numeric';
			const ai = E('input', { type: 'checkbox' });
			const manage = E('input', { type: 'checkbox' });
			const macField = field(_('Management MAC'), mac);
			const manual = !ap.mac && E('details', {}, [E('summary', {}, [_('Enter MAC manually')]), macField]);
			dialog(ap.mac ? _('Add access point') : _('Add by IP'), [
				E('div', { class: 'u-ap-address' }, [field(_('Private IPv4 address'), address), field(_('SSH port'), port)]),
				field(_('Name (optional)'), name),
				E('label', {}, [ai, _(' Allow Channel AI to read scans, scan radios and apply or dismiss proposals. Requires Channel AI on this AP.')]),
				E('label', {}, [manage, _(' Allow device management: Wi-Fi provisioning, backups, logs and restart.')]),
				ap.mac ? macField : E('div', {}, [_('EasyWRT looks up the management MAC on your LAN.'), manual])
			], _('Continue'), async () => {
				const id = mac.value.trim().toLowerCase(), host = address.value.trim(), label = name.value.trim() || host, ssh = port.value.trim();
				if (!privateAddress(host)) throw new Error(_('Use a private IPv4 address in 10/8, 172.16/12 or 192.168/16.'));
				if (!/^\d+$/.test(ssh) || +ssh < 1 || +ssh > 65535) throw new Error(_('SSH port must be between 1 and 65535.'));
				if (new TextEncoder().encode(label).length > 64) throw new Error(_('Enter a name of up to 64 bytes.'));
				if ((ap.mac || id) && (!/^[\da-f][02468ace](?::[\da-f]{2}){5}$/.test(id) || id === '00:00:00:00:00:00')) throw new Error(_('Enter a unicast management MAC such as 02:11:22:33:44:55.'));
				const result = await accesspoints.prepare(id, label, host, +ssh, false, ai.checked, manage.checked);
				if (manual && result?.error === 'mac') manual.open = true;
				if (result?.paired) throw new Error(explain('adopted'));
				const command = checked(result, 'command');
				pair({ mac: result.mac || id, name: label, address: host, port: +ssh, chanai: ai.checked, manage: manage.checked }, command);
				refresh();
			});
		};
		const choose = candidates => {
			const results = E('div', { class: 'u-ap-results' });
			const search = E('input', { type: 'search', placeholder: _('Search by name, IP or MAC'), 'aria-label': _('Search connected devices'), input: show });
			function show() {
				const q = search.value.trim().toLowerCase();
				const matches = candidates.filter(c => [c.name, c.address, c.mac].some(s => s?.toLowerCase().includes(q)));
				dom.content(results, matches.length ? matches.map(c => E('button', { type: 'button', click: () => adopt(c) }, [
					E('span', {}, [E('strong', {}, [c.name || c.address]), E('small', {}, [c.mac])]),
					c.name ? c.address : '', E('span', {}, [_('Select')])
				])) : [E('p', { role: 'status' }, [_('No matching devices. Try adding by IP.')])]);
			}
			show();
			ui.showModal(_('Connected devices'), [
				E('div', { class: 'u-ap-body' }, [E('div', {}, [_('Choose an OpenWrt access point on your LAN.')]), search, results]),
				E('div', { class: 'button-row' }, [button(_('Cancel'), () => ui.hideModal(), 'btn'), button(_('Add by IP'), () => adopt())])
			], 'u-ap-modal');
			search.focus();
		};
		const update = async (ap, updates = false, ai = false, manage = false) => {
			try {
				const result = await accesspoints.prepare(ap.mac, ap.name, ap.address, ap.port, updates, ai, manage);
				const command = checked(result, 'command');
				if (!result.paired) return pair({ ...ap, chanai: ai, manage }, command);
				const permissions = [manage && _('Device management'), ai && _('Channel AI'), updates && _('OpenWrt updates')].filter(Boolean);
				ui.showModal(_('Update access'), [
					E('div', { class: 'u-ap-body' }, [
						E('div', { class: 'u-ap-target' }, [E('strong', {}, [ap.name || ap.address]), permissions.join(' · ') || _('Reporting only')]),
						updates ? E('div', {}, [_('OpenWrt updates require owut on the AP. Install it first if needed: '),
							E('code', {}, ['apk --update-cache add owut']), ' ', _('or'), ' ', E('code', {}, ['opkg update && opkg install owut'])]) : '',
						E('div', {}, [_('Connect as root over SSH to '), ap.address, _('. Paste only the copied command into the terminal.'), commandBox(command)])
					]),
					E('div', { class: 'button-row' }, [button(_('Close'), () => ui.hideModal(), 'btn')])
				], 'u-ap-modal');
			} catch (e) { notify(e); }
		};
		const manage = (ap, enabled) => {
			const management = E('input', { type: 'checkbox' });
			const ai = E('input', { type: 'checkbox' });
			const updates = E('input', { type: 'checkbox' });
			management.checked = !!ap.manage;
			ai.checked = !!ap.chanai;
			updates.checked = !!ap.upgrade && ap.upgrade !== 'readonly';
			const permission = (box, title, note) => E('label', { class: 'u-ap-permission' }, [
				box, E('span', {}, [E('strong', {}, [title]), note])
			]);
			ui.showModal(ap.name || ap.mac, [
				E('div', { class: 'u-ap-body' }, [
					E('div', { class: 'u-ap-target' }, [ap.address, ' · ', ap.mac]),
					enabled ? permission(management, _('Device management'), _('Manage Wi-Fi, read logs, back up settings, restart and disconnect clients.')) : '',
					enabled && ap.manage && (ap.ctl || 1) < 2 ? E('p', { class: 'u-muted' }, [_('Update device management on this AP to add automatic Wi-Fi rollback, client disconnect, 802.11k/v roaming and client isolation. Click Get command and run it on this AP.')]) : '',
					enabled ? permission(ai, _('Channel AI'), _('Scan radios and apply channel changes.')) : '',
					enabled ? permission(updates, _('OpenWrt updates'), _('Install firmware and restart the AP. Requires owut.')) : '',
					enabled ? E('div', {}, [_('Clear all for reporting only. Changes take effect when you run the command on the AP.')]) : ''
				]),
				E('div', { class: 'button-row' }, [
					button(_('Remove'), () => forget(ap), 'btn cbi-button-negative'),
					button(_('Close'), () => ui.hideModal(), 'btn'),
					enabled ? button(_('Get command'), () => update(ap, updates.checked, ai.checked, management.checked), 'btn cbi-button-positive') : ''
				])
			], 'u-ap-modal');
		};
		const clients = ap => ui.showModal([ap.name || ap.mac], [
			set.table([[_('Client'), c => c.name || '—'], [_('MAC'), c => c.mac], [_('SSID'), c => c.ssid],
				[_('Channel'), c => String(c.channel ?? '—')], [_('Signal'), c => c.signal == null ? '—' : `${c.signal} dBm`]], ap.clients),
			E('div', { class: 'right' }, [button(_('Close'), () => ui.hideModal(), 'btn')])
		]);
		const draw = s => {
			if (!s) return dom.content(page, [set.box(_('Access Points'), 'wifi', [_('Could not load access points.')], [[_('Retry'), refresh]])]);
			const enabled = s.inventory && s.ready;
			const online = s.aps.filter(ap => ap.online).length, pending = s.aps.filter(ap => ap.pending).length;
			const header = E('div', { class: 'u-ap-head' }, [
				E('div', {}, [E('h2', {}, [_('Access points')]), online + ' ' + _('online'), pending ? ' · ' + pending + ' ' + _('pending') : '']),
				enabled ? E('div', { class: 'u-sact' }, [
					button(_('Connected devices'), () => choose(s.candidates || []), 'btn'),
					button(_('Add by IP'), () => adopt(), 'btn primary')
				]) : ''
			]);
			const rows = set.table([
				[_('Access point'), ap => E('div', { class: 'u-two' }, [E('strong', {}, [ap.name || ap.mac || ap.id]), E('small', {}, [ap.mac || '—'])])],
				[_('Connection'), ap => ap.address ? ap.address + (ap.port && ap.port !== 22 ? ':' + ap.port : '') + ' · SSH' : ap.source === 'usteer' ? 'usteer' : _('Label')],
				[_('Status'), ap => E('div', { class: ap.pending ? 'u-ap-pending' : '' }, [
					set.status(ap.online, ap.pending ? _('Pending') : ap.error === 'waiting' ? _('Connecting') : ap.online ? _('Online') : ap.source === 'inventory' ? _('Not adopted') : _('Offline')),
					ap.error && ap.error !== 'waiting' ? E('div', {}, [explain(ap.error)]) : ''
				])],
				[_('Clients'), ap => ap.clients?.length ? button(ap.clients.length + ' ' + (ap.clients.length === 1 ? _('client') : _('clients')), () => clients(ap)) : ap.online ? _('0 clients') : E('span', { class: 'u-ap-none' }, ['—'])],
				['', ap => !s.inventory || !ap.mac || ap.source === 'usteer' ? '' : ap.source === 'native' && !ap.pending
					? button(_('Manage'), () => manage(ap, enabled)) : set.links([
						enabled && [ap.pending ? _('Resume') : _('Adopt'), () => adopt(ap, true)],
						[ap.source === 'inventory' && !ap.pending && !ap.address ? _('Forget label') : _('Remove'), () => forget(ap)]
					])]
			], s.aps, null, _('No remote access points yet.'));
			const body = [header];
			if (!s.inventory) body.push(E('p', { role: 'alert' }, [_('Cannot load access points. Check permissions.')]));
			else if (!s.ready) body.push(E('p', {}, [_('Install OpenSSH on this router, then refresh. This changes the default SSH client.')]),
				...['apk add', 'opkg install'].map(cmd => E('p', {}, [E('code', { style: 'overflow-wrap:anywhere' }, [cmd + ' openssh-client openssh-keygen'])])));
			body.push(rows, set.links([[_('Refresh'), refresh], [_('View topology'), L.url('admin/topology')]]));
			dom.content(page, [E('section', { class: 'u-aps' }, body)]);
		};
		draw(state);
		if (typeof poll !== 'undefined') poll.add(refresh, 15);
		return page;
	},
	handleSave: null, handleSaveApply: null, handleReset: null
});
