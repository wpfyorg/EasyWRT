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
		hostkey: _('Check the public host key printed by the AP.'),
		keygen: _('Could not generate a reporting key.'), write: _('Could not save the pairing.')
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
	return E('p', {}, [E('label', { style: 'display:block' }, [label, E('br'), input])]);
}

function commandBox(command) {
	const area = E('textarea', { readonly: '', rows: 6, spellcheck: 'false', style: 'width:100%;box-sizing:border-box;font-family:monospace' });
	area.value = command;
	const copy = button(_('Copy command'), async () => {
		area.focus();
		area.select();
		try {
			await navigator.clipboard.writeText(command);
			copy.textContent = _('Copied');
		} catch { copy.textContent = _('Copy manually (Ctrl/Cmd+C)'); }
	}, 'btn');
	return E('div', {}, [area, copy]);
}

function checked(result, key) {
	if (!result?.[key] || result.error) throw new Error(explain(result?.error) || _('No response from the controller.'));
	return result[key];
}

function dialog(title, body, action, run, negative = false) {
	const error = E('p', { role: 'alert', class: 'alert-message error', style: 'display:none' });
	const cancel = button(_('Cancel'), () => ui.hideModal(), 'btn');
	const submit = button(action, async () => {
		cancel.disabled = submit.disabled = true;
		error.style.display = 'none';
		try { await run(); }
		catch (e) {
			error.textContent = e.message || String(e);
			error.style.display = 'block';
		} finally { cancel.disabled = submit.disabled = false; }
	}, 'btn ' + (negative ? 'cbi-button-negative' : 'cbi-button-positive'));
	ui.showModal(title, [...body, error, E('div', { class: 'right' }, [cancel, ' ', submit])]);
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
		const pin = (mac, address, command) => {
			const key = E('textarea', { rows: 4, spellcheck: 'false', placeholder: 'ssh-ed25519 AAAA…', style: 'width:100%;box-sizing:border-box' });
			dialog(_('2 of 2 · Verify the access point'), [
				E('p', {}, [_('Open a trusted SSH session to the OpenWrt AP at '), E('strong', {}, [address]), ' (', mac, '). ', _('Run this one-time command as root on the AP, not on this controller.')]),
				commandBox(command),
				E('p', {}, [_('Paste the public key printed by the command. Never paste a private key.')]),
				field(_('SSH host public key'), key)
			], _('Pin key and adopt'), async () => {
				const line = key.value.trim();
				if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))[ \t]+[A-Za-z0-9+/]+={0,2}(?:[ \t]+[^\r\n]*)?$/.test(line))
					throw new Error(_('Enter a single Ed25519, ECDSA or RSA host public key line.'));
				checked(await accesspoints.confirm(mac, line.split(/[ \t]+/).slice(0, 2).join(' ')), 'ok');
				ui.hideModal();
				await refresh();
			});
		};
		const adopt = (ap = {}, saved = false) => {
			const input = (value, placeholder, maxlength) => E('input', { type: 'text', value: value || '', placeholder, maxlength, style: 'width:100%;box-sizing:border-box' });
			const mac = input(ap.mac, '02:11:22:33:44:55', 17);
			mac.readOnly = saved;
			const name = input(ap.name, _('Office'), 64);
			const address = input(ap.address, '192.168.1.2', 15);
			const port = input(ap.port || 22, '22', 5);
			dialog(_('1 of 2 · Adopt access point'), [
				E('p', {}, [_('Use the AP’s stable LAN address and SSH port.')]),
				field(_('Management MAC'), mac), field(_('Name'), name), field(_('Private IPv4 address'), address), field(_('SSH port'), port)
			], _('Prepare command'), async () => {
				const id = mac.value.trim().toLowerCase(), host = address.value.trim(), label = name.value.trim(), ssh = port.value.trim();
				if (!/^[\da-f][02468ace](?::[\da-f]{2}){5}$/.test(id) || id === '00:00:00:00:00:00') throw new Error(_('Enter a unicast management MAC such as 02:11:22:33:44:55.'));
				if (!label || new TextEncoder().encode(label).length > 64) throw new Error(_('Enter a name of up to 64 bytes.'));
				if (!privateAddress(host)) throw new Error(_('Use a private IPv4 address in 10/8, 172.16/12 or 192.168/16.'));
				if (!/^\d+$/.test(ssh) || +ssh < 1 || +ssh > 65535) throw new Error(_('SSH port must be between 1 and 65535.'));
				const command = checked(await accesspoints.prepare(id, label, host, +ssh), 'command');
				pin(id, host, command);
				refresh();
			});
		};
		const update = async ap => {
			try {
				const result = await accesspoints.prepare(ap.mac, ap.name, ap.address, ap.port);
				const command = checked(result, 'command');
				if (!result.paired) return pin(ap.mac, ap.address, command);
				ui.showModal(_('Update reporting command'), [
					E('p', {}, [_('Run as root over trusted SSH on '), ap.address, _(' to enable port reporting. Your pairing and pinned host key stay unchanged. No need to paste the printed key again.')]),
					commandBox(command),
					E('div', { class: 'right' }, [button(_('Close'), () => ui.hideModal(), 'btn')])
				]);
			} catch (e) { notify(e); }
		};
		const clients = ap => ui.showModal(ap.name || ap.mac, [
			set.table([[_('Client'), c => c.name || '—'], [_('MAC'), c => c.mac], [_('SSID'), c => c.ssid],
				[_('Channel'), c => String(c.channel ?? '—')], [_('Signal'), c => c.signal == null ? '—' : `${c.signal} dBm`]], ap.clients),
			E('div', { class: 'right' }, [button(_('Close'), () => ui.hideModal(), 'btn')])
		]);
		const draw = s => {
			if (!s) return dom.content(page, [set.box(_('Access Points'), 'wifi', [_('Could not load access points.')], [[_('Retry'), refresh]])]);
			const enabled = s.inventory && s.ready;
			const rows = set.table([
				[_('Access point'), ap => E('div', {}, [ap.name || ap.mac || ap.id, E('br'), E('small', {}, [ap.mac || '—'])])],
				[_('Address'), ap => ap.address ? `${ap.address}:${ap.port || 22}` : '—'],
				[_('Source'), ap => ap.pending || ap.source === 'native' ? _('SSH') : ap.source === 'usteer' ? 'usteer' : _('Label')],
				[_('Status'), ap => E('div', {}, [set.status(ap.online, ap.pending ? _('Pending verification') : ap.error === 'waiting' ? _('Connecting') : ap.online ? _('Online') : ap.source === 'inventory' ? _('Not adopted') : _('Offline')), ap.error ? E('div', {}, [explain(ap.error)]) : ''])],
				[_('Clients'), ap => ap.clients?.length ? button(_('View') + ` (${ap.clients.length})`, () => clients(ap)) : ap.online ? '0' : '—'],
				['', ap => !s.inventory || !ap.mac || ap.source === 'usteer' ? '' : set.links([
					enabled && ap.source === 'native' && !ap.pending && [_('Update reporting'), () => update(ap)],
					enabled && (ap.pending || ap.source === 'inventory') && [ap.pending ? _('Resume') : _('Adopt'), () => adopt(ap, true)],
					[ap.source === 'inventory' && !ap.pending && !ap.address ? _('Forget label') : _('Remove'), () => forget(ap)]
				])]
			], s.aps, null, _('No remote access points yet.'));
			const guide = [E('p', {}, [_('Adopt an OpenWrt access point to see its clients and ports.')])];
			if (!s.inventory) guide.push(E('p', { role: 'alert' }, [_('Cannot load access points. Check permissions.')]));
			else if (!s.ready) guide.push(E('p', {}, [_('Install OpenSSH on this router, then refresh. This changes the default SSH client.')]),
				...['apk add', 'opkg install'].map(cmd => E('p', {}, [E('code', { style: 'overflow-wrap:anywhere' }, [cmd + ' openssh-client openssh-keygen'])])));
			else if (s.candidates?.length) guide.push(E('p', {}, [_('Verify the device before adoption.')]),
				set.table([[_('Device'), c => c.name || '—'], [_('Management MAC'), c => c.mac], [_('Address'), c => c.address], ['', c => button(_('Adopt'), () => adopt(c))]], s.candidates));
			dom.content(page, [set.box(_('Access Points'), 'wifi', rows, [enabled && [_('Adopt access point'), () => adopt()], [_('Refresh'), refresh], [_('View topology'), L.url('admin/topology')]]),
				set.box(_('Connect an access point'), 'network', guide)]);
		};
		draw(state);
		if (typeof poll !== 'undefined') poll.add(refresh, 15);
		return page;
	},
	handleSave: null, handleSaveApply: null, handleReset: null
});
