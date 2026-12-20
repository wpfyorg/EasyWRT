'use strict';
'require baseclass';
'require rpc';
'require fs';
'require ui';

const status = rpc.declare({ object: 'easywrt.storage', method: 'status' });
const save = rpc.declare({ object: 'easywrt.storage', method: 'save', params: ['mode'] });
const checkpoint = rpc.declare({ object: 'easywrt.storage', method: 'checkpoint', nobatch: true });
const usbOptions = rpc.declare({ object: 'easywrt.storage', method: 'usbOptions', nobatch: true });
const usbApply = rpc.declare({ object: 'easywrt.storage', method: 'usbApply', params: ['token', 'id'], nobatch: true });
const disconnect = rpc.declare({ object: 'easywrt.storage', method: 'disconnect', params: ['token'] });
const cloudStatus = rpc.declare({ object: 'easywrt.storage', method: 'cloudStatus' });
const connect = rpc.declare({ object: 'easywrt.storage', method: 'connect', params: ['origin', 'token', 'scope'], nobatch: true });
const cloudScope = rpc.declare({ object: 'easywrt.storage', method: 'cloudScope', params: ['scope'], nobatch: true });
const disconnectCloud = rpc.declare({ object: 'easywrt.storage', method: 'cloudDisconnect', nobatch: true });
const history = rpc.declare({ object: 'easywrt.storage', method: 'history', params: ['days'], nobatch: true });
const download = rpc.declare({ object: 'easywrt.storage', method: 'download' });
const button = (label, click) => E('button', { type: 'button', class: 'btn', click }, [label]);
const error = msg => ui.addNotification(null, E('p', {}, [msg]), 'error');
const actions = items => E('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:12px' }, items);

function usb(state) {
	const btn = button(_('Disconnect USB drive'), async () => {
		if (!window.confirm(_('Disconnect this USB volume? Saved history stays on the drive. New counts stay in memory until you reconnect. Check other volumes before unplugging.'))) return;
		btn.disabled = true;
		try {
			if (!(await disconnect(state.managed))?.ok)
				return error(_('Could not unmount. Leave the drive connected and try again.'));
			location.reload();
		} catch (err) { error(_('Drive status unknown. Refresh before unplugging.')); }
		finally { btn.disabled = false; }
	});
	return actions([btn]);
}

function editor(state, modal) {
	if (!state?.mode) return E('p', {}, [_('Storage unavailable.')]);
	const options = [
		['ram', _('Temporary memory'), _('Counts are lost on restart.')],
		['flash', _('Internal storage'), _('Save hourly on the router. Frequent writes wear out flash memory.')],
		['usb', _('USB drive'), _('Save hourly while connected.')],
		['cloud', _('Cloudflare'), _('Upload counts to your Cloudflare account every 5 minutes.')]
	];
	const panel = E('div', { role: 'status', style: 'overflow-wrap:anywhere' });
	const form = E('fieldset', { style: 'border:0;padding:0;margin:0;min-width:0' });
	const usbMode = !['ram', 'cloud', 'online', 'flash'].includes(state.mode);
	const currentMode = usbMode ? 'usb' : state.mode === 'online' ? 'ram' : state.mode;
	let selected = currentMode, scan = 0;
	async function showCloud() {
		const generation = ++scan;
		panel.textContent = _('Checking Cloudflare settings…');
		const info = await cloudStatus().catch(() => null);
		if (generation !== scan) return;
		panel.textContent = '';
		panel.appendChild(cloud(state, info));
	}
	const capacity = n => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : (n / 1e6).toFixed(2) + ' MB';
	async function offerFormat(current, generation) {
		const info = await usbOptions().catch(() => null);
		if (generation !== scan || !info?.disks) return;
		const parts = d => current.volumes.filter(v => v.name.replace(/\d+$/, '') === d.name);
		const disks = info.disks.filter(d => parts(d).length && !parts(d).some(v => v.mounted || v.token));
		if (!disks.length && !info.statMissing) {
			panel.appendChild(E('p', {}, [_('No drive can be formatted safely. Check for mounted volumes or use another writable drive.')]));
			return;
		}
		const title = d => d.name + ' · ' + capacity(d.bytes) + ' (' + parts(d).map(v => v.name).join(', ') + ')';
		if (info.toolsMissing) {
			panel.appendChild(E('p', {}, [E('strong', {}, [_('Format and set up USB storage')]), E('br'), disks.map(title).join(', '), E('br'),
				_('Install the formatting tools first. You will be asked before any data is erased.')]));
			panel.appendChild(button(_('Install formatting tools'), async () => {
				if (!window.confirm(_('Install e2fsprogs, wipefs and coreutils-stat? This will not format the drive.'))) return;
				form.disabled = true;
				try {
					const r = await fs.exec_direct('/usr/libexec/package-manager-call', ['install','e2fsprogs','wipefs','coreutils-stat'], 'json');
					if (r?.code !== 0) throw new Error();
				} catch (err) { error(_('Could not install formatting tools. Check Software and free space.')); }
				finally { form.disabled = false; await detect(); }
			}));
			return;
		}
		for (const d of disks) {
			const phrase = 'ERASE ' + d.name;
			const warning = _('This deletes every partition and file on the entire drive, including boot files. Back up anything you need first.');
			const plan = _('Create one ext4 volume and save DNS history hourly.') + ' ' + (current.mode === 'cloud' ?
				_('Uploads will stop and the token will be removed. Cloudflare history will remain.') : current.saved ? _('The previous checkpoint will be removed.') : '');
			const input = E('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: phrase });
			const apply = button(_('Erase drive and apply'), async () => {
				if (input.value !== phrase || generation !== scan || form.disabled) return;
				if (!window.confirm(title(d) + '\n\n' + warning + '\n' + plan + '\n\n' + _('Erase this drive now?'))) return;
				form.disabled = true;
				panel.textContent = _('Formatting the drive. Keep it connected.');
				try {
					const r = await fs.exec_direct('/usr/libexec/easywrt-usb-prepare', [window.btoa(d.token), window.btoa(input.value)], 'json');
					if (r?.ok) {
						if (r.orphan) window.alert(_('Delete the old copy from the disconnected drive.'));
						if (modal) ui.hideModal(); else location.reload();
						return;
					}
					error(r?.error === 'formatted' ? _('The drive was formatted. Select the new ext4 volume to finish setup.') :
						_('Setup did not finish. Check the drive and its contents before trying again.'));
				} catch (err) { error(_('Drive status unknown. Keep it connected and check again before retrying.')); }
				form.disabled = false;
				await detect();
			});
			apply.disabled = true;
			input.addEventListener('input', () => { apply.disabled = input.value !== phrase; });
			panel.appendChild(E('details', {}, [E('summary', { style:'cursor:pointer' }, [_('Format and set up %s').format(title(d))]),
				E('p', {}, [E('strong', {}, [warning])]), E('p', {}, [plan]),
				E('label', {}, [_('Type %s to confirm').format(phrase), ' ', input]), actions([apply])]));
		}
	}
	async function detect(retries = 0) {
		const generation = ++scan;
		panel.textContent = _('Checking USB drives…');
		let current;
		try { current = await status(); } catch (err) { /* Offer another scan below. */ }
		if (generation !== scan) return;
		if (retries > 0 && current?.attached && !current.volumes?.length) {
			await new Promise(resolve => window.setTimeout(resolve, 800));
			if (generation === scan) return detect(retries - 1);
			return;
		}
		panel.textContent = '';
		const note = text => panel.appendChild(E('p', {}, [text]));
		if (!Array.isArray(current?.volumes)) {
			note(_('Could not check USB drives. Try again.'));
		} else if (!current.volumes.length && !current.attached) {
			note(_('No USB drive detected. Connect a drive to the router, then check again.'));
		} else if (current.blockMissing || (!current.volumes.length && (current.storageMissing || current.uasMissing))) {
			const packages = [];
			if (current.blockMissing) packages.push('block-mount');
			if (!current.volumes.length && current.storageMissing) packages.push('kmod-usb-storage');
			if (!current.volumes.length && current.uasMissing) packages.push('kmod-usb-storage-uas');
			const names = packages.join(', ');
			note(_('USB storage detected. Install %s to read its partitions.').format(names));
			panel.appendChild(button(_('Install USB support'), async () => {
				if (!window.confirm(_('Install %s and required dependencies on the router?').format(names))) return;
				form.disabled = true;
				panel.textContent = _('Installing USB support…');
				let installed = false;
				try {
					const result = await fs.exec_direct('/usr/libexec/package-manager-call', ['install', ...packages], 'json');
					if (result?.code !== 0) throw new Error();
					installed = true;
				} catch (err) {
					error(_('Could not confirm installation. Check software permissions, package lists and available space.'));
				} finally {
					form.disabled = false;
					await detect(installed ? 6 : 0);
				}
			}));
		} else if (!current.volumes.length) {
			note(_('USB storage detected. Wait for the disk to become ready, then check again.'));
		} else {
			for (const v of current.volumes) {
				const details = [v.name, v.kind || _('Unknown format'), capacity(v.bytes)].join(' · ');
				if (v.mounted && v.id && current.mode === v.id && current.choices?.[v.id]) {
					note(_('Already in use: %s').format(details));
					continue;
				}
				note(details);
				if (!v.id || !(v.mounted ? current.choices?.[v.id] : v.token)) {
					note(current.managed && !v.mounted ? _('Disconnect the current volume first.') :
						v.kind === 'iso9660' ? _('Read-only ISO image. DNS history needs a writable volume.') :
						v.kind === 'vfat' ? _('FAT does not support the required file permissions.') :
						_('Use a writable ext2, ext3, ext4 or F2FS volume with a unique ID.'));
					continue;
				}
				const plan = (v.mounted ? _('Use this USB partition for hourly DNS history saves?') :
					_('Mount this USB partition for reading and writing and save DNS history hourly?')) +
					' ' + _('The partition will not be formatted.') +
					(current.mode === 'cloud' ? ' ' + _('Cloudflare uploads will stop and the token will be removed. Uploaded history stays on Cloudflare.') :
						current.mode !== v.id ? ' ' + _('Any previous saved copy will be removed.') : '');
				note(plan);
				panel.appendChild(button(_('Apply to %s').format(v.name), async () => {
					if (!window.confirm(details + '\n\n' + plan)) return;
					form.disabled = true;
					try {
						const result = await usbApply(v.mounted ? '' : v.token, v.id);
						if (!result?.ok) throw new Error();
						if (result.orphan) window.alert(_('Delete the old copy from the disconnected drive.'));
						if (modal) ui.hideModal();
						else location.reload();
					} catch (err) {
						error(_('Could not confirm USB setup. Check the drive before trying again.'));
						form.disabled = false;
						await detect();
					}
				}));
			}
		}
		if (current?.volumes?.length && !current.blockMissing && !current.managed &&
			current.volumes.some(v => !v.mounted && !v.token)) await offerFormat(current, generation);
		if (generation === scan) panel.appendChild(actions([button(_('Check again'), () => detect())]));
	}
	const choices = options.map(([id, name, hint]) => {
		const input = E('input', { type: 'radio', name: 'activity-storage', value: id, change: () => {
			selected = id;
			scan++;
			panel.textContent = '';
			submit.hidden = submit.disabled = id === 'cloud' || id === 'usb' || (!modal && currentMode === id);
			submit.style.display = submit.hidden ? 'none' : '';
			submit.textContent = id === 'ram' ? _('Use temporary memory') : _('Use internal storage');
			if (id === 'cloud' && state.mode !== 'cloud') showCloud();
			if (id === 'usb') detect();
		} });
		input.checked = selected === id;
		return E('label', { style: 'display:flex;gap:12px;align-items:center;padding:10px 0;cursor:pointer' }, [input,
			E('span', {}, [E('strong', {}, [name]), E('br'), E('span', { class: 'u-muted' }, [hint])])]);
	});
	async function choose(mode) {
		if (state.mode === 'cloud' && !window.confirm(_('Stop Cloudflare uploads and remove the token? Previously uploaded history stays on Cloudflare.'))) return;
		if (state.mode !== 'cloud' && state.saved && state.mode !== mode && !window.confirm(_('Delete the previous saved copy?'))) return;
		submit.disabled = true;
		try {
			const r = await save(mode);
			if (!r?.ok) throw new Error();
			if (modal) ui.hideModal();
			if (r.orphan) error(_('Delete the old copy from the disconnected drive.'));
			else if (!modal) location.reload();
		} catch (err) { error(_('Could not save. Check permissions and storage.')); }
		finally { submit.disabled = false; }
	}
	const submit = button(_('Use temporary memory'), () => choose(selected));
	submit.classList.add('cbi-button-positive');
	submit.hidden = submit.disabled = !modal;
	submit.style.display = submit.hidden ? 'none' : '';
	const offline = usbMode && !state.choices?.[state.mode];
	const volume = state.volumes?.find(v => v.id === state.mode);
	const heading = options.find(([id]) => id === currentMode)[1];
	const destination = volume ? [heading, capacity(volume.bytes), volume.kind, volume.name].join(' · ') : heading;
	const picker = E('div', {}, [...choices, panel, actions([submit])]);
	if (modal) {
		form.appendChild(picker);
		return form;
	}
	const note = text => form.appendChild(E('p', {}, [text]));
	form.appendChild(E('strong', {}, [destination]));
	if (offline) note(_('USB disconnected. New counts stay in memory until you reconnect the drive.'));
	else if (currentMode === 'ram') note(_('Counts are kept in memory only. No files are saved or uploaded.'));
	if (state.collecting === false) note(_('Collection is off. Enable DNS Activity to start recording counts.'));
	if (!offline && (usbMode || currentMode === 'flash')) {
		if (state.saved) note(_('Last saved: %s').format(new Date(state.saved * 1000).toLocaleString()));
		else if (state.collecting !== false) {
			const first = button(_('Save current counts'), async () => {
				first.disabled = true;
				try {
					const result = await checkpoint();
					if (result?.ok) return location.reload();
					error(result?.error || result?.ok === false ? _('Could not save. Check storage and try again.') :
						_('No new counts to save. Refresh to check the latest copy.'));
				} catch (err) { error(_('Could not confirm the save. Refresh to check storage.')); }
				first.disabled = false;
			});
			note(_('No copy saved yet. Counts are saved hourly when available.'));
			form.appendChild(first);
		}
		if (state.saved && state.collecting !== false) note(_('The latest copy is updated hourly.'));
	}
	if (state.managed) form.appendChild(usb(state));
	if (currentMode === 'cloud') {
		const details = E('div', {}, [_('Checking Cloudflare settings…')]);
		form.appendChild(details);
		cloudStatus().catch(() => null).then(info => details.replaceChildren(cloud(state, info)));
	}
	const change = E('details', {}, [E('summary', { style:'cursor:pointer;padding:12px 0' }, [_('Change storage location')]), picker]);
	form.appendChild(change);
	if (offline || state.mode === 'online' || state.first) change.open = true;
	if (offline) detect();
	else if (usbMode) change.addEventListener('toggle', () => {
		if (change.open && selected === 'usb') detect();
	});
	return form;
}

function cloudHistory() {
	const output = E('div', { role: 'status', style: 'max-height:18rem;overflow:auto;overflow-wrap:anywhere' });
	const periods = [1, 7, 30].map(days => button(days === 1 ? _('1 day') : _('%s days').format(days), async () => {
		periods.forEach(b => b.disabled = true);
		output.textContent = _('Loading history…');
		try {
			const data = await history(days);
			if (!Array.isArray(data?.domains)) throw new Error();
			output.textContent = _('%s queries').format(data.total) + ' · ' + _('%s reporting periods').format(data.windows);
			if (data.dropped) output.appendChild(E('p', {}, [_('Incomplete history. Dropped: %s').format(data.dropped)]));
			for (const row of data.domains) {
				const line = E('div');
				line.textContent = row.name + ' · ' + row.queries;
				output.appendChild(line);
			}
		} catch (err) { output.textContent = _('Could not load Cloudflare history.'); }
		finally { periods.forEach(b => b.disabled = false); }
	}));
	return E('div', {}, [E('p', {}, [_('View uploaded history')]), actions(periods), output]);
}

function cloud(state, info) {
	const root = E('div', { id: 'cloud' });
	const note = text => root.appendChild(E('p', {}, [text]));
	if (!info || info.error) {
		note(_('Could not check Cloudflare settings. Refresh to try again.'));
		return root;
	}
	note(_('Unsent counts are lost on restart. Uploaded history stays on Cloudflare.'));
	const connected = info.configured || state.mode === 'cloud';
	let scope = connected && info.scope !== 'totals' ? 'domains' : 'totals';
	const labels = {
		totals: _('DNS totals only (no domain names)'),
		domains: _('Domain names and query counts')
	};
	const privacy = E('fieldset', { style: 'border:0;padding:0;margin:0' }, [E('legend', {}, [_('What to upload')])]);
	for (const value of Object.keys(labels)) {
		const radio = E('input', { type: 'radio', name: 'cloud-scope', value, change: async () => {
			if (!connected) { scope = value; return; }
			const previous = privacy.querySelector('[value="' + scope + '"]');
			if (!window.confirm(_('Change uploads to: %s? This includes the current reporting window. Older windows and archives stay on Cloudflare.').format(labels[value]))) {
				previous.checked = true;
				return;
			}
			privacy.disabled = true;
			try {
				if (!(await cloudScope(value))?.ok) throw new Error();
				scope = value;
			} catch (err) {
				previous.checked = true;
				error(_('Could not confirm the change. Refresh to check your upload settings.'));
			} finally { privacy.disabled = false; }
		} });
		radio.checked = scope === value;
		privacy.appendChild(E('label', { style: 'display:block;padding:4px 0' }, [radio, ' ', labels[value]]));
	}
	root.appendChild(privacy);
	if (connected) {
		note(info.active ? _('Sync enabled for %s').format(info.origin) : _('Cloudflare uploads are inactive.'));
		if (info.collecting === false) root.appendChild(E('a', { href: L.url('admin/settings/activity') }, [_('Enable DNS activity')]));
		note(info.lastUpload ? _('Last upload: %s').format(new Date(info.lastUpload * 1000).toLocaleString()) : _('No confirmed uploads yet.'));
		if (info.lastError) note(_('The last upload failed. Check the Worker and its token.'));
		const stop = button(_('Disconnect Cloudflare'), async () => {
			if (!window.confirm(_('Disconnect and use temporary memory? Uploaded history stays on Cloudflare.'))) return;
			stop.disabled = true;
			try {
				if (!(await disconnectCloud())?.ok) throw new Error();
				location.reload();
			} catch (err) { error(_('Could not disconnect Cloudflare. Refresh and try again.')); }
			finally { stop.disabled = false; }
		});
		root.appendChild(actions([stop]));
		if (info.configured && info.curl) root.appendChild(cloudHistory());
	}
	if (!info.curl) note(_('Install curl on the router to use Cloudflare.'));
	if (connected || !info.curl) return root;
	const local = window.location.protocol === 'http:' && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(window.location.hostname) && /^\d+\.\d+\.\d+\.\d+$/.test(window.location.hostname);
	const secure = window.isSecureContext && (window.location.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname));
	if (!secure && !local) {
		const url = new URL(L.url('admin/settings/storage'), window.location.origin);
		url.protocol = 'https:';
		url.port = '';
		root.appendChild(E('a', { href: url.href }, [_('Open settings over HTTPS to enter your token')]));
		return root;
	}
	note(_('Use your EasyWRT Worker token, not your Cloudflare account token.'));
	if (!secure) note(_('HTTP sends the token unencrypted. Use only on a trusted network.'));
	const origin = E('input', { type: 'url', placeholder: 'https://worker.account.workers.dev', style: 'width:100%' });
	const token = E('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', style: 'width:100%' });
	for (const [label, input] of [[_('Worker address'), origin], [_('Worker token'), token]])
		root.appendChild(E('label', { style: 'display:block;margin-top:8px' }, [label, input]));
	const start = button(_('Connect and enable uploads'), async () => {
		const url = origin.value.trim().replace(/\/$/, '');
		if (url.length > 261 || !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}workers\.dev$/.test(url))
			return error(_('Enter an HTTPS workers.dev address without a path.'));
		if (!/^[a-f0-9]{64}$/.test(token.value))
			return error(_('Enter a 64-character token using digits and lowercase letters a–f.'));
		const consent = labels[scope] + '\n' + _('Send this data to %s now and every 5 minutes while collection is enabled? Client addresses are not included. This removes any existing flash or USB checkpoint.').format(url);
		if (!window.confirm(consent)) {
			token.value = '';
			return;
		}
		start.disabled = true;
		try {
			const request = connect(url, token.value, scope);
			token.value = '';
			const r = await request;
			if (!r?.ok) throw new Error();
			if (r.orphan) window.alert(_('Delete the old copy from the disconnected drive.'));
			location.reload();
		} catch (err) { error(_('Could not connect. Check the Worker address and token.')); }
		finally { token.value = ''; start.disabled = false; }
	});
	root.appendChild(actions([start]));
	return root;
}

async function getCounts() {
	const { counts } = await download();
	if (!counts?.domains) throw new Error();
	return new Blob([JSON.stringify(counts)], { type: 'application/json' });
}
function transfer() {
	const output = E('div', { style: 'max-height:18rem;overflow:auto;overflow-wrap:anywhere' });
	const file = E('input', { type: 'file', accept: '.json', hidden: '', change: async ev => {
		output.textContent = '';
		try {
			const f = ev.target.files[0];
			if (!f || f.size > 600000) throw new Error();
			const domains = JSON.parse(await f.text()).domains;
			if (!domains || typeof domains !== 'object' || Array.isArray(domains)) throw new Error();
			const rows = Object.entries(domains);
			if (rows.length > 2000 || rows.some(([h, n]) => h.length > 253 || !/^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(h) || !Number.isSafeInteger(n) || n < 1)) throw new Error();
			for (const [host, count] of rows.sort((a,b) => b[1] - a[1])) output.appendChild(E('div', {}, [host, ' · ', String(count)]));
		} catch (err) { error(_('Invalid DNS history file.')); }
	} });
	return E('div', {}, [E('p', {}, [_('Download the current DNS counts, including private domain names. Opening a JSON file only displays it here.')]), actions([
		button(_('Download JSON'), async () => {
			try {
				const url = URL.createObjectURL(await getCounts());
				E('a', { href: url, download: 'easywrt-counts.json' }).click();
				setTimeout(() => URL.revokeObjectURL(url), 1000);
			} catch (err) { error(_('No counts available.')); }
		}), button(_('Open JSON file'), () => file.click()), file ]), output]);
}
return baseclass.extend({ status, cloudStatus, cloud, usb, editor, transfer,
	async prompt() {
		try {
			if (sessionStorage.getItem('easywrt-storage-prompt')) return;
			const s = await status();
			if (!s?.first || document.body.classList.contains('modal-overlay-active')) return;
			sessionStorage.setItem('easywrt-storage-prompt', '1');
			ui.showModal(_('Where should DNS history be saved?'), [editor(s, true)]);
		} catch (err) { /* Optional; never block dashboard startup. */ }
	}
});
