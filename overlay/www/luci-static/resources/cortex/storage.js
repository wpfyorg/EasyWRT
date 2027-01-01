'use strict';
'require baseclass';
'require rpc';
'require fs';
'require ui';
'require cortex.data as data';
'require cortex.set as set';

const status = rpc.declare({ object: 'easywrt.storage', method: 'status' });
const save = rpc.declare({ object: 'easywrt.storage', method: 'save', params: ['mode'] });
const checkpoint = rpc.declare({ object: 'easywrt.storage', method: 'checkpoint', nobatch: true });
const usbOptions = rpc.declare({ object: 'easywrt.storage', method: 'usbOptions', nobatch: true });
const usbApply = rpc.declare({ object: 'easywrt.storage', method: 'usbApply', params: ['token', 'id'], nobatch: true });
const disconnect = rpc.declare({ object: 'easywrt.storage', method: 'disconnect', params: ['token'] });
const download = rpc.declare({ object: 'easywrt.storage', method: 'download' });

let cloudModule = null;
let cloudPromise = null;
function loadCloud() {
	if (!cloudPromise) {
		const loader = typeof L != 'undefined' && L && typeof L.require == 'function' ? L :
			typeof window != 'undefined' && window.L && typeof window.L.require == 'function' ? window.L : null;
		if (!loader) cloudPromise = Promise.resolve(null);
		else {
			let pending;
			try { pending = loader.require('cortex.cloud'); } catch { pending = Promise.reject(); }
			cloudPromise = Promise.resolve(pending).catch(() => null).then(mod => {
				cloudModule = mod && typeof mod.render == 'function' && typeof mod.status == 'function' ? mod : null;
				return cloudModule;
			});
		}
	}
	return cloudPromise;
}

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
	if (current.mode === 'cloud') return _('Uploads will stop and the cloud token will be removed. Uploaded history stays in the cloud.');
	if (modeOf(current) === 'usb' && !current.choices?.[current.mode])
		return _('The old copy may remain on the disconnected drive. Delete it before reusing that drive.');
	return current.saved ? _('This removes the previous saved copy. Current counts stay in memory.') : '';
}

function editor(state, modal = false, opts = {}) {
	const readonly = !!opts?.readonly;
	const root = el('div', 'ew-storage-editor' + (modal ? ' ew-compact' : ''), []);
	const options = E('div', { class: 'ew-options', role: 'radiogroup', 'aria-label': _('Storage location') });
	const panel = E('div', { class: 'ew-detail', 'aria-live': 'polite' });
	const form = E('fieldset', { class: 'ew-locations' }, [options, panel]);
	const progress = E('div', { role: 'status' });
	let scan = 0;
	let touched = false;
	let rendered = false;

	function closePrompt() {
		++scan;
		root.replaceChildren();
		if (state?.first) opts.onNotNow?.();
		ui.hideModal();
	}
	const dismiss = () => el('div', 'button-row', [button(state?.first ? _('Not now') : _('Close'), closePrompt, 'ew-link')]);

	async function refresh(message, rescan = false) {
		const generation = ++scan;
		root.replaceChildren(note(_('Checking storage settings…')));
		const [updated] = await Promise.all([status().catch(() => null), loadCloud()]);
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
		if (readonly || form.disabled) return;
		touched = true;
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
		if (result?.error === 'credentials') failure = _('The location changed, but the cloud token could not be removed. Check cloud settings.');
		if (result?.error === 'service') failure = _('Uploads could not start. The previous saved copy may have been removed. Check the current location.');
		const adguard = Array.isArray(result?.resume_failures) && result.resume_failures.length
			? warn(_('Couldn\'t turn AdGuard protection back on. Turn it on in Protection.')) : null;
		const cleanup = result?.orphan ? warn(_('Your new location is saved. Delete the old copy from the previous drive before reusing it.'))
			: result?.ok ? adguard : null;
		const previous = state.mode;
		const message = result?.ok ? cleanup : adguard ? el('div', 'ew-stack', [warn(failure, true), adguard]) : warn(failure, true);
		await refresh(message, !result?.ok && rescan);
		if (result?.ok && modal && !result.orphan && !adguard && state?.mode && !state.first && !state.error) return closePrompt();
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
		rendered = true;
		const destinations = [
			['ram', _('Temporary memory'), _('Lost on restart')],
			['flash', _('Internal storage'), _('Saved hourly on the router')],
			['usb', _('USB drive'), _('Saved hourly while connected')],
			...(cloudModule ? [['cloud', _('Cloud'), _('Uploaded on a schedule')]] : [])
		];
		root.replaceChildren();
		if (message) root.append(message);
		if (state.collecting === false) {
			const paused = warn(_('DNS collection is off. No new counts are being recorded.'));
			paused.append(activityLink());
			root.append(paused);
		}
		if (state.mode === 'online') root.append(warn(_('Manual uploads have ended. Counts stay in memory until you choose a location.')));
		if (current === 'cloud' && !cloudModule) root.append(warn(_('Cloud is the current destination, but the Cloud module is unavailable.')));
		if (current === 'usb' && !state.choices?.[state.mode]) root.append(warn(_('USB drive disconnected. New counts stay in memory until you reconnect. Nothing is saved to internal storage.')));
		if (state.managed && !activeMount())
			root.append(el('div', 'ew-between', [note(_('A USB drive is still mounted. Disconnect it before unplugging.')), readonly ? '' : disconnectButton()]));
		options.replaceChildren(...destinations.map(([mode, title, hint]) => choice('activity-storage', mode, title, hint,
			mode === selected, () => { if (readonly) return; touched = true; select(mode); }, mode === current ? first ? _('Default') : _('Current') : '')));
		if (readonly)
			options.querySelectorAll('input').forEach((inp) => { inp.disabled = true; });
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
			panel.append(note(_('No copy saved yet. The router saves counts every hour.')));
			if (!readonly) panel.append(button(_('Save current counts'), () => commit(async () => {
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
			if (!cloudModule) {
				panel.append(warn(_('Cloud controls are unavailable because the Cloud module is not installed.')));
				return;
			}
			if (readonly) {
				const head = E('div', {}, [E('h3', {}, [_('Cloud')]), note(_('Changing cloud settings requires write access.'))]);
				panel.append(head);
				cloudModule.summary().catch(() => null).then(info => {
					if (generation !== scan) return;
					const lines = [];
					if (!info || info.error) lines.push(warn(_('Could not check cloud settings.'), true));
					else {
						if (!info.configured) lines.push(warn(_('The cloud configuration is missing or invalid.'), true));
						const every = [1, 5, 15, 30, 60].includes(Number(info.interval)) ? Number(info.interval) : 30;
						lines.push(note(_('Upload every %s minutes.').format(every)));
						if (info.lastError) lines.push(warn(_('The last upload failed. Check the cloud address and token.'), true));
						lines.push(note(info.lastUpload ? _('Last upload: %s').format(time(info.lastUpload)) : _('No confirmed uploads yet.')));
					}
					panel.append(...lines);
				});
				return;
			}
			panel.append(note(_('Checking cloud settings…')));
			cloudModule.status().catch(() => null).then(info => {
				if (generation !== scan) return;
				if (!info || info.error) {
					panel.replaceChildren(warn(_('Could not check cloud settings.'), true), button(_('Try again'), () => select(mode)));
					return;
				}
				panel.replaceChildren(cloudModule.render(state, info, commit, info.curl ? refresh : () => select(mode), {
					E, el, button, note, warn, choice, approve, time, ranking, primary, consequence, data
				}));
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
			if (activeMount() && !readonly) actions.append(disconnectButton());
			panel.append(actions);
			return;
		}
		const ram = mode === 'ram';
		panel.append(E('h3', {}, [ram ? _('Temporary memory') : _('Internal storage')]));
		if (ram) panel.append(note(active ? _('Counts stay in memory until the router restarts. Nothing is saved to a file or uploaded.') : _('Keep current counts in memory only. They will be lost when the router restarts.')));
		else if (active) savedCopy(false);
		else panel.append(note(_('Save one copy of your counts and domain names on the router every hour. The file is not encrypted.')),
			warn(_('Frequent writes wear out the router’s flash memory.')));
		if (readonly || (active && !state.first && state.mode !== 'online')) return;
		const label = ram ? _('Use temporary memory') : _('Use internal storage');
		panel.append(button(label, async () => {
			const warning = consequence(state, mode);
			const title = state.mode === 'cloud' ? _('Stop cloud uploads?') : state.saved ? _('Delete the previous saved copy?') : _('Change storage location?');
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
				readonly ? '' : installButton(generation, packages)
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
						...(activeMount() && !readonly ? [disconnectButton()] : [])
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
					readonly ? '' : button(_('Apply to %s').format(v.name), async () => {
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
			if (!readonly && !current.blockMissing && !current.managed &&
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

	if (state?.mode && !state.error && state.mode !== 'cloud') {
		render();
		loadCloud().then(() => {
			if (rendered && cloudModule && !options.querySelector('[value="cloud"]')) {
				const c = choice('activity-storage', 'cloud', _('Cloud'), _('Uploaded on a schedule'), false,
					() => { if (readonly) return; touched = true; select('cloud'); }, '');
				if (readonly) c.querySelector('input').disabled = true;
				options.append(c);
			}
		});
	} else if (state?.mode && !state.error) {
		root.replaceChildren(note(_('Checking storage settings…')));
		loadCloud().then(() => { if (!touched) render(); });
	} else refresh();
	return root;
}

function ranking(rows) {
	const tr = (tag, host, count) => E('tr', {}, [E(tag, {}, [host]), E(tag, {}, [typeof count === 'number' ? count.toLocaleString() : String(count)])]);
	return E('div', { class: 'ew-results', tabindex: '0' }, [E('table', {}, [
		E('thead', {}, [tr('th', _('Domain'), _('Queries'))]),
		E('tbody', {}, rows.map(([name, count]) => tr('td', name, count)))
	])]);
}

function transfer(opts = {}) {
	const readonly = !!opts?.readonly;
	const downloadStatus = E('div', { role: 'status' });
	const output = E('div', { role: 'status', class: 'ew-stack' });
	const saveFile = button(_('Download JSON'), async () => {
		if (readonly) return;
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
	saveFile.setAttribute('data-tip', _('Saves your DNS history as a file you can open again later.'));
	const openFile = button(_('Open JSON file'), () => file.click());
	openFile.setAttribute('data-tip', _('Opens a DNS history file saved earlier from this page.'));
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
		readonly ? '' : row(_('Current counts'), _('The download includes private domain names.'), saveFile),
		readonly ? '' : downloadStatus,
		row(_('View a saved file'), _('Preview a file in this browser. Nothing is uploaded or restored.'), openFile), file, output]);
}

return baseclass.extend({ status, styles, editor, transfer,
	async prompt() {
		try {
			const key = 'easywrt-storage-prompt';
			const remembered = (() => { try { return window.localStorage.getItem(key) === '1'; } catch { return false; } })();
			if (remembered || window.sessionStorage.getItem(key)) return;
			if (ui.menu && typeof ui.menu.load == 'function') {
				const tree = await ui.menu.load();
				const node = [ 'admin', 'settings', 'storage' ].reduce((n, k) => n?.children?.[k], tree);
				if (!node || node.satisfied === false || node.readonly === true) return;
			}
			const [state] = await Promise.all([status(), loadCloud()]);
			if (!state?.first) return;
			await styles();
			if (window.document.body.classList.contains('modal-overlay-active')) return;
			window.sessionStorage.setItem(key, '1');
			const notNow = () => { try { window.localStorage.setItem(key, '1'); } catch { /* The session guard still applies. */ } };
			set.openModal(_('Keep a copy of your browsing history?'), [
				note(_('The router can keep a list of websites visited on your network. Choose where to save it. You can change this later.')),
				editor(state, true, { onNotNow: notNow })
			], null, () => { notNow(); ui.hideModal(); });
		} catch { /* Optional; never block dashboard startup. */ }
	}
});
