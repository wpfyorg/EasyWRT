'use strict';
'require baseclass';
'require rpc';
'require fs';
'require ui';
'require cortex.data as data';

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

const styles = () => data.loadCss('storage');
const el = (tag, className, children) => E(tag, { class: className }, children);
const button = (label, click, extraClass = '') => E('button', { type: 'button', class: 'btn ' + extraClass, click }, [label]);
const note = text => el('p', 'ew-muted', [text]);
const warn = (text, isError = false) => E('div', { class: isError ? 'ew-notice ew-error' : 'ew-notice', role: isError ? 'alert' : 'status' }, [data.icon('triangle-alert'), E('span', {}, [text])]);
const capacity = n => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : (n / 1e6).toFixed(2) + ' MB';
const volumeLabel = v => [v.name, v.kind || _('Unknown format'), capacity(v.bytes)].join(' · ');
const time = seconds => new Date(seconds * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const activityLink = () => E('a', { href: L.url('admin/settings/activity') }, [_('Open DNS Activity')]);
const primary = 'cbi-button-positive';

function approve(title, content, action, danger = false) {
	return new Promise(resolve => {
		const cancel = button(_('Cancel'), () => dialog.close());
		cancel.autofocus = true;
		const dialog = E('dialog', { class: 'ew-confirm', 'aria-label': title }, [
			E('h3', {}, [title]), ...content,
			el('div', 'ew-row', [cancel, button(action, () => dialog.close('yes'), danger ? 'cbi-button-negative important' : primary)])
		]);
		dialog.addEventListener('close', () => {
			dialog.remove();
			resolve(dialog.returnValue === 'yes');
		});
		window.document.body.appendChild(dialog);
		dialog.showModal();
	});
}

function choice(group, value, title, hint, checked, change, marker) {
	const input = E('input', { type: 'radio', name: group, value, change });
	input.checked = checked;
	const name = E('strong', {}, [title]);
	if (marker) name.appendChild(E('small', {}, [marker]));
	return el('label', 'ew-location', [input, E('span', {}, [name, E('span', {}, [hint])])]);
}

function modeOf(state) {
	if (state.mode === 'online') return 'ram';
	return ['ram', 'flash', 'cloud'].includes(state.mode) ? state.mode : 'usb';
}

function consequence(current, nextMode) {
	if (current.mode === nextMode) return '';
	if (current.mode === 'cloud') return _('Uploads will stop and the Worker token will be removed. Uploaded history stays on Cloudflare.');
	if (modeOf(current) === 'usb' && !current.choices?.[current.mode])
		return _('The old copy may remain on the disconnected drive. Delete it before reusing that drive.');
	return current.saved ? _('This removes the previous saved copy. Current counts stay in memory.') : '';
}

function editor(state, modal = false) {
	const root = el('div', 'ew-storage-editor' + (modal ? ' ew-compact' : ''), []);
	const options = E('div', { class: 'ew-options', role: 'radiogroup', 'aria-label': _('Storage location') });
	const panel = E('div', { class: 'ew-detail', 'aria-live': 'polite' });
	const form = E('fieldset', { class: 'ew-locations' }, [options, panel]);
	const progress = E('div', { role: 'status' });
	const destinations = [
		['ram', _('Temporary memory'), _('Lost on restart')],
		['flash', _('Internal storage'), _('Saved hourly on the router')],
		['usb', _('USB drive'), _('Saved hourly while connected')],
		['cloud', _('Cloudflare'), _('Uploaded every 5 minutes')]
	];
	let scan = 0;

	function closePrompt() {
		++scan;
		root.replaceChildren();
		ui.hideModal();
	}
	const dismiss = () => el('div', 'button-row', [button(state?.first ? _('Not now') : _('Close'), closePrompt, 'ew-link')]);

	async function refresh(message, rescan = false) {
		const generation = ++scan;
		root.replaceChildren(note(_('Checking storage settings…')));
		const updated = await status().catch(() => null);
		if (generation !== scan) return;
		state = updated;
		if (!state?.mode || state.error) {
			root.replaceChildren(warn(_('Could not read storage settings. Check your connection and permissions.'), true),
				button(_('Try again'), () => refresh(message, rescan)));
			if (message) root.prepend(message);
			if (modal) root.append(dismiss());
			return;
		}
		render(message, rescan);
	}

	function busy(pending) {
		form.disabled = !!pending;
		root.querySelectorAll(':scope > .button-row button, :scope > .ew-between button').forEach(b => b.disabled = !!pending);
		form.setAttribute('aria-busy', String(!!pending));
		progress.textContent = pending;
	}

	async function commit(request, pending, failure, { rescan = false, format = false, preview } = {}) {
		if (form.disabled) return;
		++scan;
		busy(pending);
		let result;
		try { result = await request(); }
		catch {
			if (format) failure = _('Drive status unknown. Keep it connected and check its contents before taking any further action.');
		}
		if (result?.error === 'empty') failure = _('Nothing new to save. Check the latest copy before trying again.');
		if (format) {
			if (result?.error === 'formatted') failure = _('The drive was formatted, but setup did not finish. Select the new ext4 volume. Do not format the drive again.');
			else if (['busy', 'changed'].includes(result?.error)) failure = _('The drive changed or is busy. Check its contents and verify the drive again.');
			else if (result?.error && !['wipe', 'format'].includes(result.error)) failure = _('Check the drive, formatting tools and ext4 support before starting another scan.');
		} else if (rescan && result?.error === 'changed') failure = _('The drive changed during setup. Check its name, format and size before applying.');
		if (result?.error === 'credentials') failure = _('The location changed, but the Worker token could not be removed. Check Cloudflare settings.');
		if (result?.error === 'service') failure = _('Uploads could not start. The previous saved copy may have been removed. Check the current location.');
		const cleanup = result?.orphan ? warn(_('Your new location is saved. Delete the old copy from the previous drive before reusing it.')) : null;
		const previous = state.mode;
		await refresh(result?.ok ? cleanup : warn(failure, true), !result?.ok && rescan);
		if (result?.ok && modal && !result.orphan && state?.mode && !state.first && !state.error) return closePrompt();
		if (preview && !result?.ok && state?.mode === previous && !state.error) {
			options.querySelector(`[value="${preview}"]`).checked = true;
			select(preview);
		}
	}

	function render(message, rescan) {
		const current = modeOf(state);
		const first = state.first || state.mode === 'online';
		const selected = rescan ? 'usb' : current;
		form.disabled = false;
		form.removeAttribute('aria-busy');
		progress.textContent = '';
		root.replaceChildren();
		if (message) root.append(message);
		if (state.collecting === false) {
			const paused = warn(_('DNS collection is off. No new counts are being recorded.'));
			paused.append(activityLink());
			root.append(paused);
		}
		if (state.mode === 'online') root.append(warn(_('Manual uploads have ended. Counts stay in memory until you choose a location.')));
		if (current === 'usb' && !state.choices?.[state.mode]) root.append(warn(_('USB drive disconnected. New counts stay in memory until you reconnect. Nothing is saved to internal storage.')));
		if (state.managed && !activeMount())
			root.append(el('div', 'ew-between', [note(_('A USB drive is still mounted. Disconnect it before unplugging.')), disconnectButton()]));
		options.replaceChildren(...destinations.map(([mode, title, hint]) => choice('activity-storage', mode, title, hint,
			mode === selected, () => select(mode), mode === current ? first ? _('Default') : _('Current') : '')));
		root.append(progress, form);
		if (modal) root.append(dismiss());
		select(selected, rescan);
	}

	function activeMount() {
		return state.managed && state.choices?.[state.mode] === '/tmp/easywrt-log-drive/volume';
	}

	function disconnectButton() {
		return button(_('Disconnect drive'), async () => {
			const effect = activeMount() ? _('The saved copy and your choice of drive stay intact. New counts stay in memory until you reconnect.') : _('Your current storage location will not change. Files on the drive stay intact.');
			if (await approve(_('Disconnect this drive?'), [note(effect), note(_('Unmount any other partitions separately before unplugging.'))], _('Disconnect drive')))
				commit(() => disconnect(state.managed), _('Disconnecting… Keep the drive connected.'), _('Could not confirm disconnection. Leave the drive connected, close anything using it and check again.'));
		}, 'ew-link');
	}

	function savedCopy(usb) {
		if (state.saved) {
			const fact = (key, value) => E('div', {}, [E('small', {}, [key]), E('strong', {}, [value])]);
			const facts = el('div', 'ew-facts', [fact(_('Last saved'), time(state.saved))]);
			if (state.collecting !== false) facts.append(fact(_('Schedule'), _('Every hour')));
			panel.append(facts);
		} else if (state.collecting !== false) {
			panel.append(note(_('No copy saved yet. The router saves counts every hour.')), button(_('Save current counts'), () => commit(async () => {
				const result = await checkpoint();
				if (result && !result.error && result.ok == null) return { error: 'empty' };
				return result;
			}, _('Saving the current DNS counts…'), _('Could not confirm the save. Check storage before trying again.')), primary));
		}
		if (!state.saved && state.collecting === false) panel.append(note(_('Saving starts when you enable DNS Activity.')));
		panel.append(note(usb ? _('Each save replaces the last copy. Domain names on this drive are not encrypted.') : _('Each save replaces the last copy. Domain names are not encrypted. Frequent writes wear out flash memory.')));
	}

	function select(mode, rescan = false) {
		const generation = ++scan;
		panel.replaceChildren();
		if (mode === 'cloud') {
			panel.append(note(_('Checking Cloudflare settings…')));
			cloudStatus().catch(() => null).then(info => {
				if (generation !== scan) return;
				if (!info || info.error) {
					panel.replaceChildren(warn(_('Could not check Cloudflare settings.'), true), button(_('Try again'), () => select(mode)));
					return;
				}
				panel.replaceChildren(cloud(state, info, commit, () => select(mode)));
			});
			return;
		}
		const active = modeOf(state) === mode;
		if (mode === 'usb') {
			const offline = active && !state.choices?.[state.mode];
			if (!active || offline || rescan) return detect();
			const drive = state.volumes?.find(v => v.id === state.mode && v.mounted);
			const heading = el('div', 'ew-stack', [E('h3', {}, [_('USB drive')])]);
			if (drive) heading.append(note(volumeLabel(drive)));
			panel.append(el('div', 'ew-row', [data.icon('hard-drive'), heading]));
			savedCopy(true);
			const check = button(_('Check drives'), () => detect());
			check.prepend(data.icon('refresh-cw'));
			const actions = el('div', 'ew-row', [check]);
			if (activeMount()) actions.append(disconnectButton());
			panel.append(actions);
			return;
		}
		const ram = mode === 'ram';
		panel.append(E('h3', {}, [ram ? _('Temporary memory') : _('Internal storage')]));
		if (ram) panel.append(note(active ? _('Counts stay in memory until the router restarts. Nothing is saved to a file or uploaded.') : _('Keep current counts in memory only. They will be lost when the router restarts.')));
		else if (active) savedCopy(false);
		else panel.append(note(_('Save one copy of your counts and domain names on the router every hour. The file is not encrypted.')),
			warn(_('Frequent writes wear out the router’s flash memory.')));
		if (active && !state.first && state.mode !== 'online') return;
		const label = ram ? _('Use temporary memory') : _('Use internal storage');
		panel.append(button(label, async () => {
			const warning = consequence(state, mode);
			const title = state.mode === 'cloud' ? _('Stop Cloudflare uploads?') : state.saved ? _('Delete the previous saved copy?') : _('Change storage location?');
			if (warning && !await approve(title, [warn(warning)], label, !!state.saved)) return;
			commit(() => save(mode), _('Saving your choice…'), _('Could not confirm the change. Check your permissions and available storage.'));
		}, primary));
	}

	let usbInstallError = '';

	const scanHeading = text => el('strong', '', [text]);

	function installButton(generation, packages) {
		const tools = !packages;
		const names = packages || ['e2fsprogs', 'wipefs', 'coreutils-stat'];
		const label = tools ? _('Install formatting tools') : _('Install USB support');
		return button(label, async () => {
			const effect = tools ? _('This does not format or erase any drive.') : _('Existing rules may automatically mount connected drives.');
			if (!await approve(label, [note(_('Install %s and their dependencies on the router?').format(names.join(', '))), note(effect)], label)) return;
			if (generation !== scan || form.disabled) return;
			busy(tools ? _('Installing formatting tools. No drive is being erased.') : _('Installing USB support…'));
			let installed = false;
			try {
				const result = await fs.exec_direct('/usr/libexec/package-manager-call', ['install', ...names], 'json');
				installed = result?.code === 0;
			} catch { /* Rescan even if the router did not confirm installation. */ }
			if (!installed) usbInstallError = _('Could not confirm installation. Check software permissions, package lists and free space.');
			busy('');
			await detect(installed && !tools ? 6 : 0);
		}, primary);
	}

	async function showFormatting(current, generation, slot) {
		const info = await usbOptions().catch(() => null);
		if (generation !== scan) return;
		slot.replaceChildren();
		if (!info || !Array.isArray(info.disks)) {
			slot.append(
				scanHeading(_('Format options unavailable')),
				warn(_('Could not verify the drive. Check it again before continuing.'), true)
			);
			return;
		}
		const parts = disk => current.volumes.filter(v =>
			v && typeof v.name === 'string' && v.name.replace(/\d+$/, '') === disk.name);
		const disks = info.disks.filter(disk => {
			if (!disk || typeof disk.name !== 'string' || !/^sd[a-z]+$/.test(disk.name) ||
				typeof disk.token !== 'string' || !disk.token || !Number.isFinite(disk.bytes) || disk.bytes <= 0) return false;
			const list = parts(disk);
			return list.length && !list.some(v => v.mounted || v.token);
		});
		if (!info.statMissing && !disks.length) {
			slot.append(
				scanHeading(_('No drive can be formatted safely')),
				warn(_('Check for mounted volumes or use a different writable drive.'))
			);
			return;
		}
		if (info.statMissing) {
			slot.append(el('div', 'ew-stack', [
				scanHeading(_('Check the whole drive')),
				note(_('The router needs additional tools to verify the disk and its size. Installing them will not format the drive.')),
				installButton(generation)
			]));
			return;
		}
		if (info.toolsMissing) {
			const nodes = [scanHeading(_('Format and set up USB storage'))];
			for (const disk of disks) {
				const names = parts(disk).map(v => v.name).join(', ');
				nodes.push(el('div', 'ew-stack', [
					note(_('Whole drive')),
					el('strong', '', [disk.name + ' · ' + capacity(disk.bytes)]),
					note(_('Partitions: %s').format(names))
				]));
			}
			nodes.push(
				note(_('Install the formatting tools first. This does not erase anything.')),
				installButton(generation)
			);
			slot.append(el('div', 'ew-stack', nodes));
			return;
		}
		const warning = _('This deletes every partition and file on the entire drive, including boot files. Back up anything you need first.');
		const plan = _('Create one ext4 volume for hourly DNS history saves. This is not secure erasure.');
		const effect = consequence(current, null);
		for (const disk of disks) {
			const names = parts(disk).map(v => v.name).join(', ');
			const title = disk.name + ' · ' + capacity(disk.bytes) + ' (' + names + ')';
			const phrase = 'ERASE ' + disk.name;
			const input = E('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: phrase });
			const mismatch = E('p', { class: 'ew-error', role: 'alert' });
			mismatch.hidden = true;
			const erase = button(_('Erase drive and apply'), async () => {
				if (input.value !== phrase || generation !== scan || form.disabled) return;
				if (!(await approve(_('Erase the entire drive?'), [
					el('div', 'ew-stack', [
						el('strong', '', [disk.name + ' · ' + capacity(disk.bytes)]),
						note(_('Partitions: %s').format(names))
					]),
					warn(warning, true),
					note(plan),
					...(effect ? [warn(effect)] : []),
					note(_('Domain names will not be encrypted. Keep the drive connected during setup.'))
				], _('Erase drive and apply'), true))) return;
				if (input.value !== phrase || generation !== scan || form.disabled) return;
				await commit(
					() => fs.exec_direct('/usr/libexec/easywrt-usb-prepare', [window.btoa(disk.token), window.btoa(input.value)], 'json'),
					_('Formatting %s. Keep the drive connected. Do not restart the router.').format(disk.name + ' · ' + capacity(disk.bytes)),
					_('Setup did not finish. Some files may already be gone. Keep the drive connected and check its contents before continuing.'),
					{ rescan: true, format: true }
				);
			}, 'cbi-button-negative important');
			erase.disabled = true;
			input.addEventListener('input', () => {
				const wrong = input.value !== '' && input.value !== phrase;
				erase.disabled = input.value !== phrase;
				input.setAttribute('aria-invalid', String(wrong));
				mismatch.hidden = !wrong;
				mismatch.textContent = wrong ? _('The phrase must match %s exactly.').format(phrase) : '';
			});
			slot.append(E('details', {}, [
				el('summary', '', [_('Format and set up %s').format(title)]),
				el('div', 'ew-stack', [
					el('div', 'ew-stack', [
						el('strong', '', [_('Whole drive')]),
						el('strong', '', [disk.name + ' · ' + capacity(disk.bytes)]),
						note(_('Partitions: %s').format(names))
					]),
					warn(warning, true),
					note(plan),
					...(effect ? [warn(effect)] : []),
					el('label', 'ew-field', [_('Type %s to confirm').format(phrase), input]),
					mismatch,
					erase
				])
			]));
		}
	}

	async function detect(retries = 0) {
		const generation = ++scan;
		panel.replaceChildren(el('div', 'ew-stack', [
			scanHeading(_('USB drives')),
			note(_('Checking USB drives…'))
		]));
		let current;
		try { current = await status(); } catch { /* Offer another scan below. */ }
		if (generation !== scan) return;
		if (current?.mode && (current.mode !== state.mode || (current.managed || null) !== (state.managed || null) ||
			!!current.choices?.[current.mode] !== !!state.choices?.[state.mode])) {
			state = current;
			return render();
		}
		if (retries > 0 && current?.attached && !current.volumes?.length) {
			await new Promise(resolve => window.setTimeout(resolve, 800));
			if (generation === scan) return detect(retries - 1);
			return;
		}
		const root = el('div', 'ew-stack', []);
		panel.replaceChildren(root);
		if (usbInstallError) {
			root.append(warn(usbInstallError, true));
			usbInstallError = '';
		}
		if (!Array.isArray(current?.volumes)) {
			root.append(
				scanHeading(_('Could not check drives')),
				warn(_('Check your connection to the router, then scan again.'), true)
			);
		} else if (!current.volumes.length && !current.attached) {
			root.append(
				scanHeading(_('No USB drive detected')),
				note(_('Connect a drive to the router, then check again.'))
			);
		} else if (current.blockMissing || (!current.volumes.length && (current.storageMissing || current.uasMissing))) {
			const packages = [];
			if (current.blockMissing) packages.push('block-mount');
			if (!current.volumes.length && current.storageMissing) packages.push('kmod-usb-storage');
			if (!current.volumes.length && current.uasMissing) packages.push('kmod-usb-storage-uas');
			const names = packages.join(', ');
			root.append(el('div', 'ew-stack', [
				scanHeading(_('USB support')),
				note(_('USB storage detected')),
				note(_('Install support on the router to read the drive’s partitions.')),
				note(names),
				installButton(generation, packages)
			]));
		} else if (!current.volumes.length) {
			root.append(
				scanHeading(_('Waiting for the drive')),
				note(_('The router detected USB storage but the disk isn’t ready yet.'))
			);
		} else {
			root.append(scanHeading(_('USB drives')));
			let usable = false;
			for (const v of current.volumes) {
				if (!v || typeof v !== 'object') continue;
				if (v.mounted && v.id && current.mode === v.id && current.choices?.[v.id]) {
					root.append(el('div', 'ew-stack', [
						el('strong', '', [volumeLabel(v)]),
						note(_('Already in use.')),
						...(activeMount() ? [disconnectButton()] : [])
					]));
					continue;
				}
				if (!v.id || !(v.mounted ? current.choices?.[v.id] : !current.managed && v.token)) {
					root.append(el('div', 'ew-stack', [
						el('strong', '', [volumeLabel(v)]),
						note(current.managed && !v.mounted ? _('Disconnect the current volume first.') :
							v.mounted ? _('This mounted volume can’t be used. Check its permissions, mount location and unique ID.') :
							v.kind === 'iso9660' ? _('This ISO disk image is read-only.') :
							v.kind === 'vfat' ? _('FAT cannot protect the file with the required permissions.') :
							_('Use a writable ext2, ext3, ext4 or F2FS volume with a unique ID.'))
					]));
					continue;
				}
				usable = true;
				const description = v.mounted ? _('Already mounted.') :
					v.id === current.mode ? _('Previously selected. Existing history will not be merged.') :
					_('Mount for reading and writing.');
				root.append(el('div', 'ew-between ew-row', [
					el('div', 'ew-stack', [
						el('strong', '', [volumeLabel(v)]),
						note(description)
					]),
					button(_('Apply to %s').format(v.name), async () => {
						if (generation !== scan || form.disabled) return;
						const plan = v.mounted ?
							_('Use %s for hourly DNS history saves? The partition will not be formatted.').format(v.name) :
							_('Mount %s for reading and writing and save DNS history hourly. Mounting can replay the filesystem journal. The partition will not be formatted.').format(v.name);
						const effect = consequence(current, v.id);
						if (!(await approve(_('Use this USB partition?'), [
							el('strong', '', [volumeLabel(v)]),
							note(plan),
							note(_('The drive will store domain names without encryption.')),
							...(effect ? [warn(effect)] : [])
						], _('Apply to %s').format(v.name)))) return;
						if (generation !== scan || form.disabled) return;
						await commit(
							() => usbApply(v.mounted ? '' : v.token, v.id),
							_('Setting up USB storage. Keep the drive connected.'),
							_('Could not confirm USB setup. Keep the drive connected. Check which location is in use before trying again.'),
							{ rescan: true }
						);
					}, 'cbi-button-positive')
				]));
			}
			if (usable) root.append(note(_('Only use drives you trust. Hourly copies include unencrypted domain names.')));
			if (!current.blockMissing && !current.managed &&
				current.volumes.some(v => v && !v.mounted && !v.token)) {
				const slot = el('div', 'ew-stack', [note(_('Checking which drives can be formatted…'))]);
				root.append(slot);
				await showFormatting(current, generation, slot);
			}
		}
		if (generation !== scan) return;
		root.append(el('div', 'ew-row', [
			button(_('Check again'), () => { if (!form.disabled) detect(); }, 'ew-link')
		]));
	}

	if (state?.mode && !state.error) render();
	else refresh();
	return root;
}

function ranking(rows) {
	const tr = (tag, host, count) => E('tr', {}, [E(tag, {}, [host]), E(tag, {}, [typeof count === 'number' ? count.toLocaleString() : String(count)])]);
	return E('div', { class: 'ew-results', tabindex: '0' }, [E('table', {}, [
		E('thead', {}, [tr('th', _('Domain'), _('Queries'))]),
		E('tbody', {}, rows.map(([name, count]) => tr('td', name, count)))
	])]);
}

function cloudHistory() {
	const output = E('div', { role: 'status', class: 'ew-stack' });
	const periods = [1, 7, 30].map(days => button(days === 1 ? _('1 day') : _('%s days').format(days), async ev => {
		const selected = ev.currentTarget;
		periods.forEach(b => {
			b.disabled = true;
			b.classList.toggle(primary, b === selected);
			b.setAttribute('aria-pressed', String(b === selected));
		});
		output.textContent = _('Loading uploaded history…');
		try {
			const result = await history(days);
			if (!Array.isArray(result?.domains) || !Number.isSafeInteger(result.windows) || !Number.isSafeInteger(result.total)) throw new Error();
			output.replaceChildren(result.windows ? E('strong', {}, [_('%s queries').format(result.total), ' · ', _('%s reporting periods').format(result.windows)]) : note(_('No uploaded history for this period.')));
			if (result.dropped) output.append(warn(_('Incomplete history. Dropped: %s').format(result.dropped)));
			if (result.domains.length) output.append(ranking(result.domains.slice(0, 50).map(row => [String(row.name), row.queries])));
			else if (result.windows) output.append(note(_('No domain counts are available for this range.')));
		} catch { output.replaceChildren(warn(_('Could not load Cloudflare history. Choose a range to try again.'), true)); }
		finally { periods.forEach(b => b.disabled = false); }
	}));
	return el('div', 'ew-stack', [E('h4', {}, [_('Uploaded history')]), el('div', 'ew-row', periods), output]);
}

function cloud(state, info, commit, retry) {
	const root = el('div', 'ew-stack', []);
	const connected = state.mode === 'cloud';
	const previous = connected && info.scope !== 'totals' ? 'domains' : 'totals';
	let scope = previous;
	const labels = { totals: _('DNS totals only'), domains: _('Domain names and query counts') };
	const privacy = E('div', { class: 'ew-scope', role: 'radiogroup', 'aria-label': _('What to upload') }, [E('h4', {}, [_('What to upload')])]);
	for (const value of Object.keys(labels)) {
		const totals = value === 'totals';
		privacy.append(choice('cloud-scope', value, labels[value], totals ? _('No domain names') : _('Includes private domain names'), value === previous, async () => {
			if (!connected) { scope = value; return; }
			const effect = totals ? _('The next upload will exclude domain names from the current period and queued data.') : _('This includes private domain names already collected in the current reporting period.');
			if (!await approve(totals ? _('Upload totals only?') : _('Upload domain names?'), [note(effect), note(_('Older periods and archives stay on Cloudflare.'))], totals ? _('Use totals only') : _('Include domain names'))) {
				const old = privacy.querySelector('[value="' + previous + '"]');
				old.checked = true;
				old.focus();
				return;
			}
			commit(() => cloudScope(value), _('Changing upload settings…'), _('Could not confirm the change. Check what will be uploaded.'));
		}));
	}
	if (connected || info.configured) {
		const disconnectLabel = connected ? _('Disconnect Cloudflare') : _('Remove token');
		const stop = button(disconnectLabel, async () => {
			const message = connected ? _('Stop uploads, remove the Worker token and use temporary memory.') : _('This will not change your current storage location.');
			if (await approve(connected ? _('Disconnect Cloudflare?') : _('Remove the Worker token?'), [note(message), note(_('Uploaded history stays on Cloudflare.'))], disconnectLabel))
				commit(() => disconnectCloud(), _('Removing the Worker token…'), _('Could not confirm disconnection. Check Cloudflare settings.'));
		}, 'ew-link');
		root.append(el('div', 'ew-between', [E('h3', {}, [_('Cloudflare')]), stop]));
		if (info.origin) root.append(note(info.origin));
		if (!connected) {
			root.append(warn(_('This router still has a Worker token. Remove it before connecting another Worker.')));
			return root;
		}
		if (!info.configured) root.append(warn(_('The Worker configuration is missing or invalid. Disconnect and set up Cloudflare again.'), true));
		else if (!info.curl) root.append(warn(_('Install curl on the router to resume uploads and view history.')));
		if (!info.active) root.append(note(_('Uploads are paused.')));
		if (info.lastError) root.append(warn(_('The last upload failed. Check your Worker address and token. Unsent counts can be lost during an outage.'), true));
		root.append(note(info.lastUpload ? _('Last upload: %s').format(time(info.lastUpload)) : _('No confirmed uploads yet.')));
		if (info.active) root.append(note(_('Uploads every 5 minutes. Unsent counts are lost on restart.')));
		if (info.configured) root.append(privacy);
		if (info.configured && info.curl) root.append(cloudHistory());
		return root;
	}
	root.append(E('h3', {}, [_('Connect Cloudflare')]));
	if (!info.curl) {
		root.append(note(_('Install curl on the router to use Cloudflare.')), button(_('Check again'), retry));
		return root;
	}
	const { protocol, hostname } = window.location;
	const local = protocol === 'http:' && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(hostname) && /^\d+\.\d+\.\d+\.\d+$/.test(hostname);
	const secure = window.isSecureContext && (protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(hostname));
	if (!secure && !local) {
		const url = new URL(L.url('admin/settings/storage'), window.location.origin);
		url.protocol = 'https:';
		url.port = '';
		root.append(warn(_('Open settings over HTTPS before entering your Worker token.')), privacy, E('a', { href: url.href }, [_('Open settings over HTTPS')]));
		return root;
	}
	root.append(E('a', {
		href: data.repoUrl('/blob/main/cloudflare/README.md#operator-setup'),
		target: '_blank', rel: 'noopener noreferrer'
	}, [_('How to set up Cloudflare')]));
	const origin = E('input', { type: 'url', placeholder: 'https://worker.account.workers.dev', spellcheck: 'false' });
	const token = E('input', { type: 'password', autocomplete: 'off', spellcheck: 'false' });
	const invalidAddress = E('span', { class: 'ew-error', role: 'alert' });
	const invalidToken = E('span', { class: 'ew-error', role: 'alert' });
	root.append(el('label', 'ew-field', [_('Worker address'), origin, invalidAddress]),
		el('label', 'ew-field', [_('Worker token'), token, invalidToken, note(_('Use your EasyWRT Worker token, not your Cloudflare account token.'))]), privacy);
	root.append(button(_('Connect and enable uploads'), async () => {
		const url = origin.value.trim().replace(/\/$/, '');
		const valid = url.length <= 261 && /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}workers\.dev$/.test(url);
		const validToken = /^[a-f0-9]{64}$/.test(token.value);
		invalidAddress.textContent = valid ? '' : _('Enter an HTTPS workers.dev address without a path.');
		invalidToken.textContent = validToken ? '' : _('Enter 64 characters using digits and lowercase a–f.');
		origin.setAttribute('aria-invalid', String(!valid));
		token.setAttribute('aria-invalid', String(!validToken));
		if (!valid || !validToken) return (valid ? token : origin).focus();
		const consent = [E('strong', {}, [labels[scope]]), note(url),
			note(state.collecting === false ? _('Uploads start when DNS Activity is on and repeat every 5 minutes.') : _('Send counts now and every 5 minutes while DNS Activity is on.')),
			note(scope === 'totals' ? _('No domain names are sent.') : _('Includes private domain names.')),
			note(_('Client addresses are not included. Cloudflare can see the router’s public IP.'))];
		consent.push(note(_('Unsent counts are lost on restart. No new copies will be saved to internal storage or USB.')));
		const warning = consequence(state, 'cloud');
		if (warning) consent.push(warn(warning));
		const secret = token.value;
		token.value = '';
		if (!await approve(_('Enable Cloudflare uploads?'), consent, _('Enable uploads'))) return token.focus();
		commit(() => connect(url, secret, scope), _('Connecting to Cloudflare…'), _('Could not connect. Check the Worker address, token and current storage location.'), { preview: 'cloud' });
	}, primary));
	return root;
}

function transfer() {
	const downloadStatus = E('div', { role: 'status' });
	const output = E('div', { role: 'status', class: 'ew-stack' });
	const saveFile = button(_('Download JSON'), async () => {
		saveFile.disabled = true;
		downloadStatus.textContent = _('Preparing JSON…');
		try {
			const { counts } = await download();
			if (!counts?.domains || typeof counts.domains !== 'object' || Array.isArray(counts.domains)) {
				downloadStatus.textContent = _('No counts available. Check DNS Activity.');
				return;
			}
			const url = URL.createObjectURL(new Blob([JSON.stringify(counts)], { type: 'application/json' }));
			E('a', { href: url, download: 'easywrt-counts.json' }).click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
			downloadStatus.textContent = _('Download started: easywrt-counts.json. Keep this file private.');
		} catch { downloadStatus.replaceChildren(warn(_('Could not prepare the download. Check your connection and try again.'), true)); }
		finally { saveFile.disabled = false; }
	});
	saveFile.prepend(data.icon('download'));
	const openFile = button(_('Open JSON file'), () => file.click());
	openFile.prepend(data.icon('file'));
	const file = E('input', { type: 'file', accept: '.json', hidden: '', change: async () => {
		const f = file.files[0];
		if (!f) return;
		file.value = '';
		openFile.disabled = true;
		output.textContent = _('Reading the file in this browser…');
		const invalid = message => output.replaceChildren(warn(message, true));
		try {
			if (f.size > 600000) return invalid(_('Choose a file no larger than 600 KB.'));
			const domains = JSON.parse(await f.text())?.domains;
			if (!domains || typeof domains !== 'object' || Array.isArray(domains)) return invalid(_('Invalid DNS history file. Choose an EasyWRT JSON export.'));
			const rows = Object.entries(domains);
			if (rows.length > 2000) return invalid(_('This file contains more than 2,000 domains.'));
			if (rows.some(([h, n]) => h.length > 253 || !/^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(h) || !Number.isSafeInteger(n) || n < 1))
				return invalid(_('Invalid domain or query count. No rows were loaded.'));
			output.replaceChildren(E('h4', {}, [f.name]), note(_('File preview only. The router’s counts have not changed.')), rows.length ? ranking(rows.sort((a,b) => b[1] - a[1])) : note(_('There are no domain counts in this file.')));
		} catch (err) { invalid(err instanceof SyntaxError ? _('Invalid DNS history file. Choose an EasyWRT JSON export.') : _('Could not read this file. Try again.')); }
		finally { openFile.disabled = false; }
	} });
	const row = (title, hint, action) => el('div', 'ew-file-row', [E('div', {}, [E('strong', {}, [title]), E('span', {}, [hint])]), action]);
	return el('div', 'ew-files', [E('h3', {}, [_('History files')]),
		row(_('Current counts'), _('The download includes private domain names.'), saveFile), downloadStatus,
		row(_('View a saved file'), _('Preview a file in this browser. Nothing is uploaded or restored.'), openFile), file, output]);
}

return baseclass.extend({ status, cloudStatus, styles, editor, transfer,
	async prompt() {
		try {
			if (window.sessionStorage.getItem('easywrt-storage-prompt')) return;
			const state = await status();
			if (!state?.first) return;
			await styles();
			if (window.document.body.classList.contains('modal-overlay-active')) return;
			window.sessionStorage.setItem('easywrt-storage-prompt', '1');
			ui.showModal(_('Where should DNS history be saved?'), [editor(state, true)]);
		} catch { /* Optional; never block dashboard startup. */ }
	}
});
