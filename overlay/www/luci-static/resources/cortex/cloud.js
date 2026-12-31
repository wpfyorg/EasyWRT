'use strict';
'require baseclass';
'require rpc';
'require cortex.data as data';

const status = rpc.declare({ object: 'easywrt.cloud', method: 'status' });
const summary = rpc.declare({ object: 'easywrt.cloud', method: 'summary' });
const connect = rpc.declare({ object: 'easywrt.cloud', method: 'connect', params: ['provider', 'origin', 'url', 'token', 'interval', 'scope'], nobatch: true });
const scope = rpc.declare({ object: 'easywrt.cloud', method: 'scope', params: ['scope'], nobatch: true });
const callInterval = rpc.declare({ object: 'easywrt.cloud', method: 'interval', params: ['interval'], nobatch: true });
const disconnect = rpc.declare({ object: 'easywrt.cloud', method: 'disconnect', nobatch: true });
const history = rpc.declare({ object: 'easywrt.cloud', method: 'history', params: ['days'], nobatch: true });
const pairStart = rpc.declare({ object: 'easywrt.cloud', method: 'pair_start', nobatch: true });
const pairPoll = rpc.declare({ object: 'easywrt.cloud', method: 'pair_poll', nobatch: true });
const setOptions = rpc.declare({ object: 'easywrt.cloud', method: 'options', params: ['checkin', 'dns', 'devices', 'backups'], nobatch: true });
const setPassphrase = rpc.declare({ object: 'easywrt.cloud', method: 'set_passphrase', params: ['passphrase'], nobatch: true });
const backupNow = rpc.declare({ object: 'easywrt.cloud', method: 'backup_now', nobatch: true });
const backups = rpc.declare({ object: 'easywrt.cloud', method: 'backups', nobatch: true });
const restore = rpc.declare({ object: 'easywrt.cloud', method: 'restore', params: ['id'], nobatch: true });

const intervals = [1, 5, 15, 30, 60];
const providerName = value => value === 'turso' ? 'Turso' : value === 'easywrt' ? 'EasyWRT Cloud' : 'Cloudflare';
const minutes = n => n === 1 ? _('1 minute') : _('%s minutes').format(n);
const validInterval = value => intervals.includes(Number(value));
const tursoUrl = value => {
	const m = /^(?:libsql|https):\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.turso\.io)$/.exec(value);
	return !!m && m[1].length <= 253;
};
const tursoToken = value => value.length <= 2048 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
const safeEntry = () => {
	const { protocol, hostname } = window.location;
	const local = protocol === 'http:' && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(hostname) && /^\d+\.\d+\.\d+\.\d+$/.test(hostname);
	const secure = window.isSecureContext && (protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(hostname));
	return secure || local;
};
const insecureLink = () => {
	const secureUrl = new URL(L.url('admin/settings/storage'), window.location.origin);
	secureUrl.protocol = 'https:';
	secureUrl.port = '';
	return secureUrl;
};

const dnsErrors = {
	transport: () => _('Could not send DNS activity to EasyWRT Cloud. Check the router’s internet connection. It will retry automatically.'),
	unauthorized: () => _('EasyWRT Cloud no longer accepts this router. Disconnect and connect again.'),
	rejected: () => _('EasyWRT Cloud dropped the last DNS activity batch. That batch will not be sent again.'),
	too_large: () => _('EasyWRT Cloud dropped the last DNS activity batch because it was too large. That batch will not be sent again.'),
	invalid_snapshot: () => _('EasyWRT Cloud dropped the last DNS activity batch because it was not valid. That batch will not be sent again.'),
	http: () => _('EasyWRT Cloud had a problem receiving DNS activity. It will retry automatically.'),
	invalid_response: () => _('EasyWRT Cloud had a problem receiving DNS activity. It will retry automatically.')
};
function dnsFailure(info, h) {
	const { note, warn, time } = h;
	const reason = info.lastError;
	const dropped = reason === 'rejected' || reason === 'too_large' || reason === 'invalid_snapshot';
	const unauthorized = reason === 'unauthorized';
	const text = dnsErrors[reason] ? dnsErrors[reason]() : _('Could not send DNS activity to EasyWRT Cloud. It will retry automatically.');
	return h.el('div', 'ew-stack', [
		warn(text, dropped || unauthorized),
		info.lastUpload ? note(_('Last successful DNS upload: %s').format(time(info.lastUpload))) : null
	].filter(Boolean));
}

function cloudHistory(h) {
	const { E, button, note, warn, ranking, primary } = h;
	const output = E('div', { role: 'status', class: 'ew-stack' });
	const periods = [1, 7, 30, 90, 365].map(days => button(days === 1 ? _('1 day') : days === 365 ? _('1 year') : _('%s days').format(days), async ev => {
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
		} catch { output.replaceChildren(warn(_('Could not load cloud history. Choose a range to try again.'), true)); }
		finally { periods.forEach(b => b.disabled = false); }
	}));
	return h.el('div', 'ew-stack', [E('h4', {}, [_('Uploaded history')]), h.el('div', 'ew-row', periods), output]);
}

function pairPanel(info, retry, h, state) {
	const { E, el, button, note, warn, approve, primary } = h;
	const root = el('div', 'ew-stack', []);
	const expired = _('The pairing code expired. Start again to get a new code.');
	function waitForPair(start) {
		const box = el('div', 'ew-stack', []);
		const status = E('div', { role: 'status' });
		const deadline = start.absolute ? Number(start.expires) * 1000 : Date.now() + (Number(start.expires) || 600) * 1000;
		function giveUp(message) {
			const again = button(_('Start pairing again'), () => beginPairing(again), primary);
			status.replaceChildren(warn(message), again);
		}
		const link = 'https://easywrt.bricksgenius.com/pair?code=' + encodeURIComponent(start.code);
		box.append(
			note(_('Enter this code on the EasyWRT Cloud pairing page:')),
			E('strong', {}, [start.code]),
			note(_('Open EasyWRT Cloud, sign in or create an account, and approve this router. The code is already filled in.')),
			E('a', { href: link, target: '_blank', rel: 'noopener noreferrer', class: 'btn ' + primary }, [_('Open EasyWRT Cloud')]),
			status
		);
		async function poll() {
			if (!window.document.body.contains(box)) return;
			if (Date.now() >= deadline) { giveUp(expired); return; }
			let result = null;
			try { result = await pairPoll(); } catch { result = null; }
			if (!window.document.body.contains(box)) return;
			if (result && result.ok && result.status === 'ok') {
				const orphan = result.orphan
					? warn(_('Your new location is saved. Delete the old copy from the previous drive before reusing it.')) : null;
				status.replaceChildren(note(_('Connected. Loading cloud settings…')), ...(orphan ? [orphan] : []));
				retry(orphan);
			} else if (result && !result.ok && result.error === 'already_configured') {
				status.replaceChildren(note(_('Connected. Loading cloud settings…')));
				retry();
			} else if (result && result.ok && result.status === 'pending') {
				status.replaceChildren(note(_('Waiting for pairing…')));
				window.setTimeout(poll, 3000);
			} else if (result && result.ok && result.status === 'expired') {
				giveUp(expired);
			} else if (result && !result.ok && result.error === 'service') {
				giveUp(_('Could not start EasyWRT Cloud on the router. Try again.'));
			} else if (Date.now() >= deadline) {
				giveUp(expired);
			} else {
				status.replaceChildren(warn(_('Could not check pairing. Retrying…')));
				window.setTimeout(poll, 3000);
			}
		}
		if (Date.now() >= deadline) giveUp(expired);
		else {
			status.replaceChildren(note(_('Waiting for pairing…')));
			window.setTimeout(poll, 3000);
		}
		return box;
	}
	async function beginPairing(trigger) {
		const consequence = h.consequence(state, 'cloud');
		const consent = [note(_('Pairing changes storage to EasyWRT Cloud. Check-ins, uploads and encrypted backups can then leave this router.')),
			note(_('Unsent counts are lost on restart. No new copies will be saved to internal storage or USB.'))];
		if (consequence) consent.push(warn(consequence));
		if (!await approve(_('Connect EasyWRT Cloud?'), consent, _('Connect EasyWRT Cloud'))) return;
		const clicked = trigger || startButton;
		clicked.disabled = true;
		let result;
		try { result = await pairStart(); } catch { result = null; }
		if (!result || !result.ok) {
			clicked.disabled = false;
			startButton.disabled = false;
			root.replaceChildren(warn(_('Could not start pairing. Check that the router can reach EasyWRT Cloud.'), true), startButton);
			return;
		}
		root.replaceChildren(waitForPair({ code: result.code, url: result.url, expires: result.expires }));
	}
	const startButton = button(_('Connect EasyWRT Cloud'), () => beginPairing(), primary);
	if (info.pairing && Date.now() < Number(info.pairing.expires) * 1000) {
		root.append(waitForPair({ ...info.pairing, absolute: true }));
		return root;
	}
	root.append(
		note(_('Pair this router with your EasyWRT Cloud account. Check-ins and uploads start after pairing.')),
		startButton
	);
	return root;
}

function easywrtConnected(state, info, privacy, commit, retry, h) {
	const { E, el, button, note, warn, approve, time, primary } = h;
	const root = el('div', 'ew-stack', []);
	const entryOk = safeEntry();
	const stopLabel = _('Disconnect EasyWRT Cloud');
	const stop = button(stopLabel, async () => {
		if (await approve(_('Disconnect EasyWRT Cloud?'), [
			note(_('Stop check-ins and uploads, remove this router’s token, and remove scheduled jobs.')),
			note(_('Backups already in EasyWRT Cloud stay there.'))
		], stopLabel))
			commit(() => disconnect(), _('Disconnecting EasyWRT Cloud…'), _('Could not confirm disconnection. Check cloud settings.'));
	}, 'ew-link');
	root.append(
		el('div', 'ew-between', [E('h3', {}, [providerName('easywrt')]), stop]),
		note(_('This router is connected to easywrt.bricksgenius.com.'))
	);
	if (!info.configured) root.append(warn(_('The cloud configuration is missing or invalid. Disconnect and connect again.'), true));
	if (!info.curl) root.append(warn(_('Install curl on the router to resume check-ins and uploads.')));
	if (info.lastError) root.append(dnsFailure(info, h));

	const options = {
		checkin: info.options?.checkin !== false,
		dns: info.options?.dns !== false,
		devices: info.options?.devices !== false,
		backups: info.options?.backups !== false
	};
	const saveOptions = (key, value) => {
		const next = { ...options, [key]: value };
		commit(() => setOptions(next.checkin, next.dns, next.devices, next.backups),
			_('Saving cloud settings…'), _('Could not save cloud settings. Check the switches.'));
	};
	const toggle = (key, title, hint) => {
		const input = E('input', {
			type: 'checkbox', class: 'u-toggle', role: 'switch', checked: options[key] ? '' : null,
			change: () => saveOptions(key, input.checked)
		});
		return el('div', 'ew-stack', [
			E('label', { class: 'u-fcheck u-ftoggle' }, [E('span', {}, [title]), input]),
			note(hint)
		]);
	};

	root.append(E('h4', {}, [_('What this router sends')]));
	root.append(toggle('checkin', _('Status check-ins'), _('Every minute: router health, internet status and remote actions.')));
	if (!options.checkin) root.append(note(_('Remote actions and status stop while check-ins are off.')));
	root.append(toggle('dns', _('DNS uploads'), _('Upload DNS activity snapshots while DNS Activity is collecting.')));
	if (options.dns) root.append(privacy);
	root.append(note(_('EasyWRT Cloud receives router status, internet health, remote action results, your chosen DNS data, device names and traffic totals, and encrypted backups when enabled.')));
	root.append(toggle('devices', _('Device list'), _('Top 20 devices by traffic every five minutes when nlbwmon is installed.')));
	root.append(toggle('backups', _('Encrypted backups'), _('Upload a settings backup once a day when a passphrase is set.')));

	if (info.options?.dns !== false && info.lastUpload) root.append(note(_('Last DNS upload: %s').format(time(info.lastUpload))));

	root.append(E('h4', {}, [_('Encrypted backups')]));
	if (info.backup_available === false) {
		root.append(warn(_('Encrypted backups need OpenSSL 3, which is included in OpenWrt 23.05 and newer. Update this router to use backups.')));
	} else {
		root.append(note(info.passphrase ? _('A backup passphrase is saved on this router. It is not included in backups.') : _('Set a passphrase to encrypt backups before they leave the router.')));
		if (!entryOk) {
			root.append(warn(_('Open settings over HTTPS before entering your backup passphrase.')),
				E('a', { href: insecureLink().href }, [_('Open settings over HTTPS')]));
		} else {
			const passInput = E('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', maxlength: 128, placeholder: info.passphrase ? _('New passphrase') : _('At least 8 characters') });
			const passError = E('span', { class: 'ew-error', role: 'alert' });
			const savePass = button(_('Save passphrase'), async () => {
				const value = passInput.value;
				if (value.length < 8 || value.length > 128 || !value.trim()) {
					passError.textContent = _('Enter a passphrase between 8 and 128 characters.');
					passInput.setAttribute('aria-invalid', 'true');
					passInput.focus();
					return;
				}
				passError.textContent = '';
				passInput.removeAttribute('aria-invalid');
				if (info.passphrase && !await approve(_('Replace the backup passphrase?'), [
					note(_('Existing backups stay encrypted with the old passphrase. You need the old passphrase to restore them.')),
					note(_('New backups will use the new passphrase.'))
				], _('Replace passphrase'))) return;
				const secret = value;
				passInput.value = '';
				commit(() => setPassphrase(secret), _('Saving the backup passphrase…'), _('Could not save the backup passphrase. Check the router and try again.'));
			});
			root.append(
				el('label', 'ew-field', [
					_('Backup passphrase'), passInput, passError,
					note(_('Keep this passphrase somewhere safe. Without it, backups cannot be restored.'))
				]),
				savePass
			);
		}

		const list = el('div', 'ew-stack', []);
		const listStatus = E('div', { role: 'status' });
		const restoreButtons = [];
		async function loadBackups() {
			listStatus.replaceChildren(note(_('Loading backups…')));
			let result;
			try { result = await backups(); } catch { result = null; }
			if (!result || !result.ok) {
				listStatus.replaceChildren(warn(_('Could not load backups. Check the connection and try again.'), true));
				return;
			}
			listStatus.replaceChildren();
			list.replaceChildren();
			const rows = Array.isArray(result.backups) ? result.backups : [];
			if (!rows.length) { list.append(note(_('No backups uploaded yet.'))); return; }
			for (const row of rows) {
				const restoreButton = button(_('Restore'), async () => {
					if (!await approve(_('Restore this backup?'), [
						note(_('Router settings will be replaced with this backup. The router will reboot and changes made since the backup are lost.')),
						note(_('Restoring needs the passphrase used when the backup was made.'))
					], _('Restore and reboot'))) return;
					restoreButtons.forEach(b => { b.disabled = true; });
					let result;
					const previousTimeout = L.env?.rpctimeout;
					if (L.env) L.env.rpctimeout = Math.max(previousTimeout ?? 20, 120);
					try { result = await restore(row.id); } catch { result = null; }
					finally {
						if (L.env) {
							if (previousTimeout === undefined) delete L.env.rpctimeout;
							else L.env.rpctimeout = previousTimeout;
						}
					}
					if (result && result.ok) {
						listStatus.replaceChildren(note(_('Backup restored. The router is rebooting…')));
					} else {
						restoreButtons.forEach(b => { b.disabled = false; });
						const messages = {
							no_passphrase: _('Set a backup passphrase before restoring.'),
							invalid_mac: _('The passphrase is wrong or the backup cannot be read.'),
							invalid_backup: _('This backup is damaged or not a valid EasyWRT backup.'),
							http: _('Could not download the backup. Check the connection and try again.'),
							transport: _('Could not reach EasyWRT Cloud. Check the internet connection.'),
							unauthorized: _('This router is not authorized. Connect it to EasyWRT Cloud again.'),
							unavailable: _('Restoring is not available on this router.')
						};
						listStatus.replaceChildren(warn(messages[result?.error] || _('Could not restore the backup. Check the passphrase and try again.'), true));
					}
				});
				restoreButtons.push(restoreButton);
				list.append(el('div', 'ew-between', [
					E('span', {}, [_('%s · %s MB').format(time(row.at), (row.size / 1e6).toFixed(2))]),
					restoreButton
				]));
			}
		}
		if (info.passphrase) {
			root.append(button(_('Back up now'), () => commit(() => backupNow(),
				_('Creating and uploading an encrypted backup…'),
				_('Could not upload the backup. Check the passphrase and connection.')), primary));
		} else {
			root.append(note(_('Set a passphrase before uploading backups.')));
		}
		root.append(list, listStatus);
		loadBackups();
	}

	if (info.options?.dns !== false && info.configured && info.curl) root.append(cloudHistory(h));
	return root;
}

function cloud(state, info, commit, retry, h) {
	const { E, el, button, note, warn, choice, approve, time, primary } = h;
	const root = el('div', 'ew-stack', []);
	const connected = state.mode === 'cloud';
	const currentProvider = info.provider === 'turso' ? 'turso' : info.provider === 'easywrt' ? 'easywrt' : 'cloudflare';
	const currentName = providerName(currentProvider);
	const currentInterval = validInterval(info.interval) ? Number(info.interval) : 30;
	const previous = connected && info.scope !== 'totals' ? 'domains' : 'totals';
	let scopeValue = previous;
	const labels = { totals: _('DNS totals only'), domains: _('Domain names and query counts') };
	const privacy = E('div', { class: 'ew-scope', role: 'radiogroup', 'aria-label': _('What to upload') }, [E('h4', {}, [_('What to upload')])]);
	for (const value of Object.keys(labels)) {
		const totals = value === 'totals';
		privacy.append(choice('cloud-scope', value, labels[value], totals ? _('No domain names') : _('Includes private domain names'), value === previous, async () => {
			if (!connected) { scopeValue = value; return; }
			const effect = totals ? _('The next upload will exclude domain names from the current period and queued data.') : _('This includes private domain names already collected in the current reporting period.');
			if (!await approve(totals ? _('Upload totals only?') : _('Upload domain names?'), [note(effect), note(_('Older periods stay in uploaded history.'))], totals ? _('Use totals only') : _('Include domain names'))) {
				const old = privacy.querySelector('[value="' + previous + '"]');
				old.checked = true;
				old.focus();
				return;
			}
			commit(() => scope(value), _('Changing upload settings…'), _('Could not confirm the change. Check what will be uploaded.'));
		}));
	}
	if (connected && currentProvider === 'easywrt') return easywrtConnected(state, info, privacy, commit, retry, h);
	const intervalOptions = intervals.map(n => E('option', { value: n }, [minutes(n)]));
	if (connected || info.configured) {
		const disconnectLabel = connected ? _('Disconnect %s').format(currentName) : _('Remove token');
		const stop = button(disconnectLabel, async () => {
			const message = connected ? _('Stop uploads, remove the cloud token and use temporary memory.') : _('This will not change your current storage location.');
			if (await approve(connected ? _('Disconnect %s?').format(currentName) : _('Remove the token?'), [note(message), note(_('Uploaded history stays in the cloud.'))], disconnectLabel))
				commit(() => disconnect(), _('Removing the cloud token…'), _('Could not confirm disconnection. Check cloud settings.'));
		}, 'ew-link');
		root.append(el('div', 'ew-between', [E('h3', {}, [currentName]), stop]));
		if (info.origin) root.append(note(info.origin));
		if (info.url) root.append(note(info.url));
		if (!connected) {
			root.append(warn(_('This router still has a cloud token. Remove it before connecting again.')));
			return root;
		}
		if (!info.configured) root.append(warn(_('The cloud configuration is missing or invalid. Disconnect and set it up again.'), true));
		else if (!info.curl) root.append(warn(_('Install curl on the router to resume uploads and view history.')));
		if (!info.active) root.append(note(_('Uploads are paused.')));
		if (info.lastError) root.append(warn(_('The last upload failed. Check the %s address and token. Unsent counts can be lost during an outage.').format(currentName), true));
		root.append(note(info.lastUpload ? _('Last upload: %s').format(time(info.lastUpload)) : _('No confirmed uploads yet.')));
		root.append(note(_('Uploads every %s. Unsent counts are lost on restart.').format(minutes(currentInterval))));
		if (info.configured) {
			const select = E('select', { change: async () => {
				const next = Number(select.value);
				if (!validInterval(next)) return;
				commit(() => callInterval(next), _('Saving the upload interval…'), _('Could not confirm the upload interval. Check the current setting.'));
			} }, intervalOptions);
			select.value = String(currentInterval);
			root.append(el('label', 'ew-field', [_('Upload every'), select]));
			root.append(privacy);
		}
		if (info.configured && info.curl) root.append(cloudHistory(h));
		return root;
	}

	const heading = E('h3', {}, [_('Connect Cloudflare')]);
	root.append(heading);
	if (!info.curl) {
		root.append(note(_('Install curl on the router to use cloud storage.')), button(_('Check again'), () => retry()));
		return root;
	}

	let providerValue = currentProvider;
	const providerGroup = E('div', { class: 'ew-scope', role: 'radiogroup', 'aria-label': _('Provider') }, [E('h4', {}, [_('Provider')])]);
	for (const [value, title, hint] of [
		['cloudflare', _('Cloudflare'), _('Worker with D1 and R2')],
		['turso', _('Turso'), _('Hosted SQLite database')],
		['easywrt', _('EasyWRT Cloud'), _('Managed service at easywrt.bricksgenius.com')]
	]) {
		providerGroup.append(choice('cloud-provider', value, title, hint, value === providerValue, () => {
			providerValue = value;
			renderFields();
		}));
	}
	root.append(providerGroup);
	const fields = el('div', 'ew-stack', []);
	const standard = el('div', 'ew-stack', []);
	root.append(fields, standard);

	let origin, url, token, addressInput, invalidAddress, invalidToken;
	function renderFields() {
		const easy = providerValue === 'easywrt';
		const turso = providerValue === 'turso';
		const name = providerName(providerValue);
		heading.textContent = _('Connect %s').format(name);
		fields.replaceChildren();
		standard.replaceChildren();
		if (easy) {
			fields.append(pairPanel(info, retry, h, state));
			return;
		}
		if (!safeEntry()) {
			fields.append(warn(_('Open settings over HTTPS before entering your cloud token.')), privacy,
				E('a', { href: insecureLink().href }, [_('Open settings over HTTPS')]));
			return;
		}
		fields.append(E('a', {
			href: turso ? data.repoUrl('/blob/main/docs/storage.md#turso') : data.repoUrl('/blob/main/cloudflare/README.md#operator-setup'),
			target: '_blank', rel: 'noopener noreferrer'
		}, [turso ? _('How to set up Turso') : _('How to set up Cloudflare')]));
		invalidAddress = E('span', { class: 'ew-error', role: 'alert' });
		invalidToken = E('span', { class: 'ew-error', role: 'alert' });
		token = E('input', { type: 'password', autocomplete: 'off', spellcheck: 'false' });
		if (turso) {
			url = addressInput = E('input', { type: 'url', placeholder: 'https://database-name.turso.io', spellcheck: 'false' });
			fields.append(
				el('label', 'ew-field', [_('Database URL'), url, invalidAddress, note(_('Use the libSQL or HTTPS address from Turso.'))]),
				el('label', 'ew-field', [_('Database token'), token, invalidToken, note(_('Create a token for this database in Turso.'))])
			);
		} else {
			origin = addressInput = E('input', { type: 'url', placeholder: 'https://worker.account.workers.dev', spellcheck: 'false' });
			fields.append(
				el('label', 'ew-field', [_('Worker address'), origin, invalidAddress]),
				el('label', 'ew-field', [_('Worker token'), token, invalidToken, note(_('Use your EasyWRT Worker token, not your Cloudflare account token.'))])
			);
		}
		const intervalSelect = E('select', {}, intervalOptions);
		intervalSelect.value = String(currentInterval);
		standard.append(el('label', 'ew-field', [_('Upload every'), intervalSelect]), privacy);
		standard.append(button(_('Connect and enable uploads'), async () => {
			const address = turso ? url.value.trim() : addressInput.value.trim().replace(/\/$/, '');
			const valid = turso ? tursoUrl(address) : address.length <= 261 && /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}workers\.dev$/.test(address);
			const validToken = turso ? tursoToken(token.value) : /^[a-f0-9]{64}$/.test(token.value);
			invalidAddress.textContent = valid ? '' : turso ? _('Enter a Turso database address without a path.') : _('Enter an HTTPS workers.dev address without a path.');
			invalidToken.textContent = validToken ? '' : turso ? _('Enter the Turso database token.') : _('Enter 64 characters using digits and lowercase a–f.');
			addressInput.setAttribute('aria-invalid', String(!valid));
			token.setAttribute('aria-invalid', String(!validToken));
			if (!valid || !validToken) return (valid ? token : addressInput).focus();
			const interval = Number(intervalSelect.value);
			if (!validInterval(interval)) return intervalSelect.focus();
			const consent = [E('strong', {}, [labels[scopeValue]]), note(address),
				note(state.collecting === false ? _('Uploads start when DNS Activity is on and repeat every %s.').format(minutes(interval)) : _('Send counts now and every %s while DNS Activity is on.').format(minutes(interval))),
				note(scopeValue === 'totals' ? _('No domain names are sent.') : _('Includes private domain names.')),
				note(_('Client addresses are not included. %s can see the router’s public IP.').format(name))];
			consent.push(note(_('Unsent counts are lost on restart. No new copies will be saved to internal storage or USB.')));
			const warning = h.consequence(state, 'cloud');
			if (warning) consent.push(warn(warning));
			const secret = token.value;
			token.value = '';
			if (!await approve(_('Enable %s uploads?').format(name), consent, _('Enable uploads'))) return token.focus();
			commit(() => connect(providerValue, turso ? '' : address, turso ? address : '', secret, interval, scopeValue), _('Connecting to %s…').format(name), _('Could not connect. Check the %s address, token and current storage location.').format(name), { preview: 'cloud' });
		}, primary));
	}
	renderFields();
	return root;
}

function render(state, info, commit, retry, h) {
	return cloud(state, info, commit, retry, h);
}

return baseclass.extend({ status, summary, connect, scope, interval: callInterval, disconnect, history, render });
