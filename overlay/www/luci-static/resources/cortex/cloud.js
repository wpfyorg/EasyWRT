'use strict';
'require baseclass';
'require rpc';
'require cortex.data as data';
'require cortex.set as set';
'require ui';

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
const setThroughput = rpc.declare({ object: 'easywrt.cloud', method: 'throughput_opt', params: ['enabled'], nobatch: true });
const setBackupHour = rpc.declare({ object: 'easywrt.cloud', method: 'backup_hour', params: ['hour'], nobatch: true });
const setPassphrase = rpc.declare({ object: 'easywrt.cloud', method: 'set_passphrase', params: ['passphrase'], nobatch: true });
const backupNow = rpc.declare({ object: 'easywrt.cloud', method: 'backup_now', nobatch: true });
const backups = rpc.declare({ object: 'easywrt.cloud', method: 'backups', nobatch: true });
const restore = rpc.declare({ object: 'easywrt.cloud', method: 'restore', params: ['id'], nobatch: true });
const backupInstall = rpc.declare({ object: 'easywrt.cloud', method: 'backup_install', nobatch: true });
const backupInstallStatus = rpc.declare({ object: 'easywrt.cloud', method: 'backup_install_status', nobatch: true });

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

const backupErrors = {
	no_passphrase: () => _('No backup passphrase is saved.'),
	unavailable: () => _('Backups are not available on this router.'),
	missing: () => _('openssl-util is not installed.'),
	old: () => _('OpenSSL 3 is required.'),
	storage: () => _('The router could not save the backup.'),
	no_space: () => _('The router ran out of space.'),
	http: () => _('EasyWRT Cloud did not accept the backup.'),
	transport: () => _('Could not reach EasyWRT Cloud. Check the internet connection.'),
	unauthorized: () => _('This router is no longer connected to EasyWRT Cloud.'),
	curl_missing: () => _('curl is not installed.'),
	turned_off: () => _('Backups were turned off.'),
	invalid_response: () => _('EasyWRT Cloud sent an unexpected reply.')
};
function lastBackupStatus(info, h) {
	const last = info.last_backup;
	if (!last || !Number.isInteger(last.at)) return null;
	if (last.ok) return h.note(_('Last backup succeeded: %s').format(h.time(last.at)));
	const reason = backupErrors[last.error] ? backupErrors[last.error]() : _('The router could not finish the backup.');
	return h.warn(_('Last backup failed on %s: %s').format(h.time(last.at), reason));
}

function cloudHistory(h, info = {}, auto = false) {
	const { E, el, note, warn, ranking } = h;
	const output = E('div', { role: 'status', class: 'ew-stack' });
	const group = n => Number(n).toLocaleString();
	const periods = [1, 7, 30, 90, 365];
	const buttons = new Map();
	const load = async days => {
		for (const [d, b] of buttons) {
			b.disabled = true;
			b.classList.toggle('active', d === days);
			b.setAttribute('aria-pressed', String(d === days));
		}
		output.textContent = _('Loading uploaded history…');
		try {
			const result = await history(days);
			if (!Array.isArray(result?.domains) || !Number.isSafeInteger(result.windows) || !Number.isSafeInteger(result.total)) throw new Error();
			if (!result.windows) output.replaceChildren(note(_('No DNS activity has been uploaded for this period yet.')));
			else {
				const summary = el('div', 'ew-cloud-history-summary', [
					E('strong', {}, [group(result.total), ' ', result.total === 1 ? _('query') : _('queries')]),
					note(result.windows === 1 ? _('1 reporting period') : _('%s reporting periods').format(group(result.windows)))
				]);
				output.replaceChildren(summary);
			}
			if (result.dropped) output.append(warn(_('Incomplete history. Dropped: %s').format(group(result.dropped))));
			if (result.domains.length) output.append(ranking(result.domains.slice(0, 50).map(row => [String(row.name), row.queries])));
			else if (result.windows) {
				const reason = info.upload_scope === 'totals' || info.options?.scope === 'totals'
					? _('Domain counts are not available because only totals were uploaded for this range.')
					: _('No domain counts were uploaded for this range.');
				output.append(note(reason));
			}
		} catch { output.replaceChildren(warn(_('Could not load cloud history. Choose a range to try again.'), true)); }
		finally { buttons.forEach(b => { b.disabled = false; }); }
	};
	for (const days of periods) {
		const label = days === 1 ? _('1 day') : days === 365 ? _('1 year') : _('%s days').format(days);
		const b = E('button', { type: 'button', class: '', 'aria-pressed': 'false', click: () => load(days) }, [label]);
		buttons.set(days, b);
	}
	const range = el('div', 'u-cap u-cap-sm', [...buttons.values()]);
	range.setAttribute('role', 'group');
	range.setAttribute('aria-label', _('History range'));
	const box = set.box(_('Uploaded history'), 'history', [range, output]);
	if (auto) load(7);
	return box;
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
	const { E, el, button, note, warn, approve, time, primary, data } = h;
	const root = el('div', 'ew-cloud ew-stack', []);
	const entryOk = safeEntry();
	const chip = (label, cls, icon) => E('span', { class: 'u-chip ew-cloud-chip ' + cls }, [data.icon(icon), ' ', label]);
	const stopLabel = _('Disconnect EasyWRT Cloud');
	const stop = button(stopLabel, async () => {
		if (await approve(_('Disconnect EasyWRT Cloud?'), [
			note(_('Stop check-ins and uploads, remove this router’s token, and remove scheduled jobs.')),
			note(_('Backups already in EasyWRT Cloud stay there.'))
		], stopLabel, true))
			commit(() => disconnect(), _('Disconnecting EasyWRT Cloud…'), _('Could not confirm disconnection. Check cloud settings.'));
	}, 'u-link u-bad');
	stop.prepend(data.icon('trash-2'));
	stop.className = 'btn u-link u-bad ew-cloud-disconnect';
	root.append(
		el('div', 'ew-cloud-head ew-between', [
			E('h3', {}, [data.icon('globe'), ' ', providerName('easywrt')]),
			stop
		]),
		note(_('EasyWRT Cloud receives router status, internet health, remote action results, your chosen DNS data, device names, traffic totals and encrypted backups. It can see this router’s public IP.'))
	);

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

	const row = (title, desc, ctl, extra = []) => E('div', { class: 'ew-cloud-row' }, [
		E('div', { class: 'ew-cloud-text' }, [
			E('label', { class: 'u-fcheck u-ftoggle' }, [
				E('span', {}, [E('strong', {}, [title]), desc ? E('span', { class: 'u-fhelp' }, [desc]) : null]),
				ctl
			]),
			...extra
		])
	]);
	const toggle = (key, title, desc, disabled = false) => {
		const input = E('input', {
			type: 'checkbox', class: 'u-toggle', role: 'switch',
			checked: options[key] && !disabled ? '' : null,
			disabled: disabled ? '' : null,
			change: () => saveOptions(key, input.checked)
		});
		return row(title, desc, input);
	};

	const connection = [
		el('div', 'ew-row', [
			chip(_('Connected'), 'ok', 'circle-check'),
			note(info.lastUpload ? _('Last successful upload: %s').format(time(info.lastUpload)) : _('No successful upload yet.'))
		])
	];
	if (info.lastError) connection.push(dnsFailure(info, h));
	if (!info.configured) connection.push(warn(_('The cloud configuration is missing or invalid. Disconnect and connect again.'), true));
	if (!info.curl) connection.push(warn(_('Install curl on the router to resume check-ins and uploads.')));
	root.append(set.box(_('Connection'), 'globe', connection));

	const sends = [
		toggle('checkin', _('Status check-ins'), _('Every minute: router health, internet status and remote actions.')),
		!options.checkin ? note(_('Remote actions and status stop while check-ins are off.')) : null
	].filter(Boolean);
	const dnsOffHint = note(_('Turn on DNS uploads to choose what is sent.'));
	dnsOffHint.hidden = options.dns;
	const privacyBox = E('div', { class: 'ew-cloud-dependent', 'aria-disabled': String(!options.dns) }, [dnsOffHint, privacy]);
	privacyBox.querySelectorAll('input').forEach(input => { input.disabled = !options.dns; });
	const dnsInput = E('input', {
		type: 'checkbox', class: 'u-toggle', role: 'switch', checked: options.dns ? '' : null,
		change: () => {
			const on = dnsInput.checked;
			privacyBox.setAttribute('aria-disabled', String(!on));
			privacyBox.querySelectorAll('input').forEach(input => { input.disabled = !on; });
			dnsOffHint.hidden = on;
			saveOptions('dns', on);
		}
	});
	sends.push(row(_('DNS uploads'), _('Upload DNS activity snapshots while DNS Activity is collecting.'), dnsInput, [privacyBox]));
	const nlbw = info.nlbwmon === false;
	sends.push(toggle('devices', _('Device list'),
		nlbw ? _('Not sent: traffic counting is not installed on this router.')
			: _('Top 20 devices by traffic every five minutes.'),
		nlbw));
	root.append(set.box(_('What this router sends'), 'upload', sends));

	const backupReason = info.backup_reason ?? (info.backup_available === false ? 'old' : null);
	const backupAvailable = info.backup_available !== false && backupReason === null;
	const backupsOn = options.backups !== false;
	const installStatus = E('div', { role: 'status', class: 'ew-stack' });
	let installing = false;
	let installButton = null;

	function confirmInstall() {
		return new Promise(resolve => {
			let answered = false;
			const finish = yes => {
				if (answered) return;
				answered = true;
				resolve(yes);
				ui.hideModal();
			};
			const cancel = button(_('Cancel'), () => finish(false));
			const go = button(_('Install'), () => finish(true), primary);
			set.openModal(_('Install backup tool?'), [
				E('p', {}, [_('openssl-util will be downloaded from the router’s package source.')]),
				note(_('Nothing else will be changed. If the package source would change other packages, installation stops.')),
				E('div', { class: 'button-row' }, [cancel, go])
			], 'ew-cloud-modal', () => { if (!answered) { answered = true; resolve(false); } });
		});
	}

	const installErrors = {
		busy: _('Another installation is already running. Wait for it to finish and try again.'),
		space: _('There is not enough free space on the router to install openssl-util.'),
		source: _('Could not reach the package source. Check the router’s internet connection and try again.'),
		not_offered: _('openssl-util is not available from the router’s package source.'),
		would_change: _('Installing openssl-util would change other packages that are already installed. Nothing was installed.'),
		too_old: _('openssl-util was installed, but its version is still too old.'),
		stopped: _('The installation stopped before it finished.'),
		unsupported: _('This router’s package manager is not supported.'),
		install: _('Could not install openssl-util. Check the router’s internet connection and free space.')
	};

	function setInstalling(on) {
		installing = on;
		if (installButton) installButton.disabled = on;
		if (backupInput) backupInput.disabled = on || (!backupAvailable && backupReason !== 'missing');
	}

	function showInstallError(error, turnOn) {
		setInstalling(false);
		if (turnOn && backupInput) backupInput.checked = false;
		installStatus.replaceChildren(warn(installErrors[error] || installErrors.install, true));
	}

	function finishInstall(available, error, turnOn) {
		if (available) {
			setInstalling(false);
			installStatus.replaceChildren(note(_('Backup tool installed.')));
			if (turnOn) {
				const next = { ...options, backups: true };
				commit(() => setOptions(next.checkin, next.dns, next.devices, next.backups),
					_('Saving cloud settings…'), _('Could not save cloud settings. Check the switches.'));
			} else retry();
		} else showInstallError(error || 'install', turnOn);
	}

	async function followJob(job, turnOn) {
		setInstalling(true);
		installStatus.replaceChildren(note(_('Installing openssl-util…')));
		let misses = 0;
		for (let i = 0; i < 300; i++) {
			await new Promise(resolve => window.setTimeout(resolve, 2000));
			if (!root.isConnected) return;
			let st = null;
			try { st = await backupInstallStatus(); } catch { st = null; }
			if (!st) {
				if (++misses < 5) continue;
				showInstallError('install', turnOn);
				return;
			}
			misses = 0;
			if (st.available) { finishInstall(true, null, turnOn); return; }
			const current = st.job || job;
			if (current?.done) { finishInstall(!!current.ok, current.error || null, turnOn); return; }
			if (i === 5) installStatus.replaceChildren(note(_('Still installing openssl-util…')));
		}
		installStatus.replaceChildren(note(_('Installation is still running. Reload the page to check again.')));
	}

	async function runInstall(turnOn) {
		if (installing) return;
		if (!await confirmInstall()) {
			if (turnOn && backupInput) backupInput.checked = false;
			return;
		}
		setInstalling(true);
		installStatus.replaceChildren(note(_('Installing openssl-util…')));
		let result = null;
		try { result = await backupInstall(); } catch { result = null; }
		if (!result) return showInstallError('install', turnOn);
		if (result.ok && result.available) return finishInstall(true, null, turnOn);
		if (result.error) return showInstallError(result.error, turnOn);
		if (result.job?.done) return finishInstall(!!result.job.ok, result.job.error || null, turnOn);
		if (result.job) return followJob(result.job, turnOn);
		showInstallError('install', turnOn);
	}

	const backupInput = E('input', {
		type: 'checkbox', class: 'u-toggle', role: 'switch',
		checked: backupsOn && backupAvailable ? '' : null,
		disabled: !backupAvailable && backupReason !== 'missing' ? '' : null,
		change: () => {
			if (!backupAvailable) {
				backupInput.checked = false;
				if (backupReason === 'missing') runInstall(true);
				return;
			}
			saveOptions('backups', backupInput.checked);
		}
	});
	const backupBody = [
		row(_('Back up settings'), _('Upload a settings backup once a day when a passphrase is set.'), backupInput)
	];
	if (!backupAvailable) {
		if (backupReason === 'missing') {
			backupBody.push(
				el('div', 'ew-row', [chip(_('Backup tool missing'), 'warn', 'triangle-alert')]),
				note(_('Encrypted backups need the openssl-util package. It is not installed by default.')),
				el('div', 'ew-row', [
					button(_('Install backup tool'), () => runInstall(false), primary),
					E('a', { href: L.url('admin/system/software') }, [_('Open Software')])
				])
			);
			installButton = backupBody[backupBody.length - 1].querySelector('button');
			if (info.install && !info.install.done) followJob(info.install, false);
		} else if (backupReason === 'old') {
			backupBody.push(
				el('div', 'ew-row', [chip(_('Not available'), 'warn', 'triangle-alert')]),
				warn(_('Encrypted backups need OpenSSL 3, which is included in OpenWrt 23.05 and newer. Update this router to use backups.'))
			);
		} else {
			backupBody.push(
				el('div', 'ew-row', [chip(_('Not available'), 'warn', 'triangle-alert')]),
				warn(_('Encrypted backups are not available on this router.'))
			);
		}
		backupBody.push(installStatus);
	} else {
		const ready = backupsOn && info.passphrase;
		backupBody.push(
			el('div', 'ew-row', [
				chip(ready ? _('Backups ready') : (backupsOn ? _('Passphrase needed') : _('Off')),
					ready ? 'ok' : (backupsOn ? 'info' : 'off'), ready ? 'circle-check' : (backupsOn ? 'key-round' : 'circle-dashed'))
			]),
			note(info.passphrase ? _('A backup passphrase is saved on this router. It is not included in backups.') : _('Set a passphrase to encrypt backups before they leave the router.'))
		);
		if (backupsOn || !info.passphrase) {
			if (backupsOn && Number.isInteger(info.backup_hour) && info.backup_hour >= 0 && info.backup_hour <= 23) {
				const minute = String(Number.isInteger(info.backup_minute) ? info.backup_minute : 0).padStart(2, '0');
				const zone = typeof info.timezone === 'string' && info.timezone ? info.timezone : _('router time');
				const select = E('select', { change: () => {
					select.disabled = true;
					commit(() => setBackupHour(Number(select.value)), _('Saving the backup time…'), _('Could not save the backup time. The previous time is still in use.'));
				} }, Array.from({ length: 24 }, (_v, hour) => E('option', { value: String(hour) }, [String(hour).padStart(2, '0') + ':' + minute])));
				select.value = String(info.backup_hour);
				backupBody.push(el('label', 'ew-field', [ _('Back up every day at'), select, note(_('Router time: %s').format(zone)) ]));
			}
			const actions = el('div', 'ew-row', []);
			if (!entryOk) {
				backupBody.push(warn(_('Open settings over HTTPS before entering your backup passphrase.')),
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
						note(_('New backups will use the new passphrase.')),
						note(_('If cloud history is on, its cloud copy is replaced by the history on this router.'))
					], _('Replace passphrase'))) return;
					const secret = value;
					passInput.value = '';
					commit(() => setPassphrase(secret), _('Saving the backup passphrase…'), _('Could not save the backup passphrase. Check the router and try again.'));
				});
				backupBody.push(
					el('label', 'ew-field', [
						_('Backup passphrase'), passInput, passError,
						note(_('Keep this passphrase somewhere safe. Without it, backups cannot be restored.'))
					]),
					actions
				);
				actions.append(savePass);
			}
			if (backupsOn && info.passphrase) {
				if (!backupBody.includes(actions)) backupBody.push(actions);
				actions.append(button(_('Back up now'), () => commit(() => backupNow(),
					_('Creating and uploading an encrypted backup…'),
					_('Could not upload the backup. Check the passphrase and connection.')), primary));
			} else if (backupsOn) {
				backupBody.push(note(_('Set a passphrase before uploading backups.')));
			}
			if (!backupsOn) backupBody.push(note(_('Turn on Encrypted backups to upload settings backups.')));
		} else {
			backupBody.push(note(_('Turn on Encrypted backups to upload settings backups.')));
		}

		const lastBackup = lastBackupStatus(info, h);
		if (lastBackup) backupBody.push(lastBackup);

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
			for (const rowData of rows) {
				const restoreButton = button(_('Restore'), async () => {
					if (!await approve(_('Restore this backup?'), [
						note(_('Router settings will be replaced with this backup. The router will reboot and changes made since the backup are lost.')),
						note(_('Restoring needs the passphrase used when the backup was made.'))
					], _('Restore and reboot'), true)) return;
					restoreButtons.forEach(b => { b.disabled = true; });
					let result;
					const previousTimeout = L.env?.rpctimeout;
					if (L.env) L.env.rpctimeout = Math.max(previousTimeout ?? 20, 120);
					try { result = await restore(rowData.id); } catch { result = null; }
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
				list.append(el('div', 'ew-cloud-backup-row', [
					E('span', {}, [_('%s · %s MB').format(time(rowData.at), (rowData.size / 1e6).toFixed(2))]),
					restoreButton
				]));
			}
		}
		backupBody.push(list, listStatus);
		loadBackups();
	}
	root.append(set.box(_('Encrypted backups'), 'lock', backupBody, null, 'encrypted-backups'));

	if (options.dns && info.configured && info.curl) root.append(cloudHistory(h, info, true));
	return root;
}

function cloud(state, info, commit, retry, h) {
	const { E, el, button, note, warn, choice, approve, time, primary } = h;
	const root = el('div', 'ew-stack', []);
	const connected = state.mode === 'cloud';
	const currentProvider = info.provider === 'turso' ? 'turso' : info.provider === 'easywrt' ? 'easywrt' : 'cloudflare';
	const requestedProvider = (() => { try { return new URLSearchParams(window.location.search).get('provider'); } catch { return null; } })();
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
	if (connected) root.classList.add('ew-cloud');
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
		if (connected && currentProvider === 'cloudflare' && info.configured) {
			const tpInput = E('input', {
				type: 'checkbox', class: 'u-toggle', role: 'switch',
				checked: info.throughput ? '' : null,
				change: () => {
					tpInput.disabled = true;
					commit(() => setThroughput(tpInput.checked), _('Saving throughput backup setting…'),
						_('Could not save the throughput backup setting. Check the router and try again.'));
				}
			});
			const tpBody = [
				el('div', 'ew-cloud-row', [
					el('div', 'ew-cloud-text', [
						E('label', { class: 'u-fcheck u-ftoggle' }, [
							E('span', {}, [
								E('strong', {}, [_('Back up 1D throughput history')]),
								E('span', { class: 'u-fhelp' }, [_('Save interface names and 5-minute average receive and transmit rates so the 1D chart can be restored after a restart.')])
							]),
							tpInput
						])
					])
				])
			];
			if (info.throughput && info.throughputUpgrade)
				tpBody.push(warn(_('Your Cloudflare Worker needs the throughput table update before 1D history can sync. Update the Worker database schema and redeploy, then wait for the next sync.')));
			root.append(set.box(_('Throughput backup'), 'history', tpBody));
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

	let providerValue = !connected && !info.configured && [ 'cloudflare', 'turso', 'easywrt' ].includes(requestedProvider) ? requestedProvider : currentProvider;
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
		if (!turso)
			fields.append(note(_('Optional interface names and 5-minute average receive and transmit rates can be enabled after connecting to restore the 1D chart across restarts.')));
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
