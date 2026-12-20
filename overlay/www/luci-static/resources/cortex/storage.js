'use strict';
'require baseclass';
'require rpc';
'require ui';

const status = rpc.declare({ object: 'easywrt.storage', method: 'status' });
const save = rpc.declare({ object: 'easywrt.storage', method: 'save', params: ['mode'] });
const attach = rpc.declare({ object: 'easywrt.storage', method: 'attach', params: ['token', 'approved'] });
const disconnect = rpc.declare({ object: 'easywrt.storage', method: 'disconnect', params: ['token'] });
const download = rpc.declare({ object: 'easywrt.storage', method: 'download' });
const button = (label, click) => E('button', { type: 'button', class: 'btn', click }, [label]);
const error = msg => ui.addNotification(null, E('p', {}, [msg]), 'error');
const actions = items => E('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:12px' }, items);

function usb(state) {
	const rows = [];
	if (state.blockMissing) rows.push(E('p', {}, [
		_('USB setup requires block-mount. '),
		E('a', { href: L.url('admin/system/package-manager') + '?query=block-mount' }, [_('Open Software')])
	]));
	async function change(btn, question, request) {
		if (!window.confirm(question)) return;
		btn.disabled = true;
		try {
			const result = await request();
			if (!result?.ok) {
				if (result?.error === 'busy') return error(_('Could not unmount. Leave the drive connected and try again.'));
				return error(_('Could not attach this volume. Check the drive and its permissions, then refresh.'));
			}
			location.reload();
		} catch (err) { error(_('Drive status unknown. Refresh before unplugging.')); }
		finally { btn.disabled = false; }
	}
	for (const v of state.volumes || []) {
		const details = [v.name, v.kind || _('Unknown format'), (v.bytes / 1e9).toFixed(2) + ' GB', v.id].filter(Boolean).join(' · ');
		const row = E('div', { style: 'margin-bottom:12px;overflow-wrap:anywhere' }, [details]);
		if (v.token) {
			const btn = button(_('Attach'), () => change(btn,
				_('Mount this trusted volume for reading and writing? It will not be formatted. If already selected, hourly saves will resume.').toString() + '\n\n' + details,
				() => attach(v.token, true)));
			row.appendChild(actions([btn]));
		} else {
			const hint = v.mounted ? (state.choices?.[v.id] ? (state.mode === v.id ? _('Selected for DNS history.') : _('Mounted. Select this volume under DNS history to save counts.')) : _('Mounted but unavailable for logs.'))
				: state.managed ? _('Disconnect the current volume first.') : _('Unavailable. Use a writable ext2, ext3, ext4 or F2FS volume with a unique ID.');
			row.appendChild(E('p', { class: 'u-muted' }, [hint]));
		}
		rows.push(row);
	}
	if (!rows.length) rows.push(E('p', {}, [_('Connect a USB drive, then refresh.')]));
	const controls = [button(_('Refresh'), () => location.reload())];
	if (state.managed) {
		const btn = button(_('Disconnect log volume'), () => change(btn,
			_('Unmount the log volume? Saved counts stay on the drive. Check other volumes before unplugging.'),
			() => disconnect(state.managed)));
		controls.unshift(btn);
	}
	return E('div', {}, [...rows, actions(controls)]);
}

function editor(state, modal) {
	if (!state?.mode) return E('p', {}, [_('Storage unavailable.')]);
	const options = [['flash', _('Internal flash (NAND)'), _('Save hourly. Writing to flash causes wear.')]];
	for (const [id, path] of Object.entries(state.choices || {})) {
		const volume = state.volumes?.find(v => v.id === id);
		options.push([id, 'USB · ' + (volume?.name || path), _('Save hourly while connected.')]);
	}
	options.push(['online', _('Online service'), _('Upload manually to a private HTTPS link. No automatic transfers.')]);
	let selected = state.mode;
	const choices = options.map(([id, name, hint]) => {
		const input = E('input', { type: 'radio', name: 'activity-storage', value: id, change: () => { selected = id; submit.disabled = false; } });
		input.checked = selected === id;
		return E('label', { style: 'display:flex;gap:12px;align-items:center;padding:10px 0;cursor:pointer' }, [input,
			E('span', {}, [E('strong', {}, [name]), E('br'), E('span', { class: 'u-muted' }, [hint])])]);
	});
	async function choose(mode) {
		if (state.saved && state.mode !== mode && !window.confirm(_('Delete the previous saved copy?'))) return;
		submit.disabled = true;
		try {
			const r = await save(mode);
			if (!r?.ok) throw new Error();
			if (modal) ui.hideModal();
			if (r.orphan) error(_('Delete the old copy from the disconnected drive.'));
			else if (modal && mode === 'online') location.href = L.url('admin/settings/storage');
			else if (!modal) location.reload();
		} catch (err) { error(_('Could not save. Check permissions and storage.')); }
		finally { submit.disabled = false; }
	}
	const submit = button(_('Save'), () => choose(selected));
	submit.classList.add('cbi-button-positive');
	submit.disabled = !options.some(([id]) => id === selected);
	const offline = state.mode !== 'ram' && submit.disabled;
	return E('div', {}, [
		...choices,
		modal ? E('p', {}, [E('a', { href: L.url('admin/settings/storage') + '#usb' }, [_('Set up a USB drive')])]) : '',
		offline ? E('p', {}, [_('USB disconnected. Using temporary memory.')]) : '',
		state.saved ? E('p', {}, [_('Last saved: %s').format(new Date(state.saved * 1000).toLocaleString())]) : '',
		!modal && state.mode === 'ram' ? E('p', {}, [_('Temporary memory only. Counts reset on reboot.')]) : '',
		actions([submit, button(modal ? _('Skip · use RAM') : _('Use RAM only'), () => choose('ram'))])
	]);
}

function destination(text) {
	const url = new URL(text.trim());
	if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.pathname === '/') throw new Error();
	return url;
}
async function getCounts() {
	const { counts } = await download();
	if (!counts?.domains) throw new Error();
	return new Blob([JSON.stringify(counts)], { type: 'application/json' });
}
function online() {
	const link = E('input', { type: 'password', autocomplete: 'off', placeholder: _('HTTPS upload link'), 'aria-label': _('HTTPS upload link'), style: 'width:100%' });
	const result = E('p', { role: 'status' });
	const upload = button(_('Upload counts'), async () => {
		let url;
		try { url = destination(link.value); } catch (err) { return error(_('Enter an HTTPS file upload link.')); }
		if (!window.confirm(_('Send private DNS names and counts to %s? This may replace an existing file.').format(url.origin))) return;
		upload.disabled = true;
		const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 30000);
		try {
			const body = await getCounts();
			const response = await fetch(url.href, { method: 'PUT', body, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: controller.signal });
			if (!response.ok) throw new Error();
			result.textContent = _('Uploaded to %s.').format(url.origin);
		} catch (err) { result.textContent = _('Upload not confirmed. Check the file and link permissions.'); }
		finally { clearTimeout(timer); link.value = ''; upload.disabled = false; }
	});
	return E('div', {}, [E('p', {}, [_('Use a signed link that accepts browser PUT requests. Counts stay in RAM until you upload.')]), link, actions([upload]), result]);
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
	return E('div', {}, [E('p', {}, [_('Exports include private domain names.')]), actions([
		button(_('Download counts'), async () => {
			try {
				const url = URL.createObjectURL(await getCounts());
				E('a', { href: url, download: 'easywrt-counts.json' }).click();
				setTimeout(() => URL.revokeObjectURL(url), 1000);
			} catch (err) { error(_('No counts available.')); }
		}), button(_('View saved file'), () => file.click()), file ]), output]);
}
return baseclass.extend({ status, usb, editor, transfer, online, destination,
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
