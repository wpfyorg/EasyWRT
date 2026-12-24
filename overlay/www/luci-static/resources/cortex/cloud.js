'use strict';
'require baseclass';
'require rpc';
'require cortex.data as data';

const status = rpc.declare({ object: 'easywrt.cloud', method: 'status' });
const connect = rpc.declare({ object: 'easywrt.cloud', method: 'connect', params: ['origin', 'token', 'scope'], nobatch: true });
const scope = rpc.declare({ object: 'easywrt.cloud', method: 'scope', params: ['scope'], nobatch: true });
const disconnect = rpc.declare({ object: 'easywrt.cloud', method: 'disconnect', nobatch: true });
const history = rpc.declare({ object: 'easywrt.cloud', method: 'history', params: ['days'], nobatch: true });

function cloudHistory(h) {
	const { E, button, note, warn, ranking, primary } = h;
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
	return h.el('div', 'ew-stack', [E('h4', {}, [_('Uploaded history')]), h.el('div', 'ew-row', periods), output]);
}

function cloud(state, info, commit, retry, h) {
	const { E, el, button, note, warn, choice, approve, time, primary } = h;
	const root = el('div', 'ew-stack', []);
	const connected = state.mode === 'cloud';
	const previous = connected && info.scope !== 'totals' ? 'domains' : 'totals';
	let scopeValue = previous;
	const labels = { totals: _('DNS totals only'), domains: _('Domain names and query counts') };
	const privacy = E('div', { class: 'ew-scope', role: 'radiogroup', 'aria-label': _('What to upload') }, [E('h4', {}, [_('What to upload')])]);
	for (const value of Object.keys(labels)) {
		const totals = value === 'totals';
		privacy.append(choice('cloud-scope', value, labels[value], totals ? _('No domain names') : _('Includes private domain names'), value === previous, async () => {
			if (!connected) { scopeValue = value; return; }
			const effect = totals ? _('The next upload will exclude domain names from the current period and queued data.') : _('This includes private domain names already collected in the current reporting period.');
			if (!await approve(totals ? _('Upload totals only?') : _('Upload domain names?'), [note(effect), note(_('Older periods and archives stay on Cloudflare.'))], totals ? _('Use totals only') : _('Include domain names'))) {
				const old = privacy.querySelector('[value="' + previous + '"]');
				old.checked = true;
				old.focus();
				return;
			}
			commit(() => scope(value), _('Changing upload settings…'), _('Could not confirm the change. Check what will be uploaded.'));
		}));
	}
	if (connected || info.configured) {
		const disconnectLabel = connected ? _('Disconnect Cloudflare') : _('Remove token');
		const stop = button(disconnectLabel, async () => {
			const message = connected ? _('Stop uploads, remove the Worker token and use temporary memory.') : _('This will not change your current storage location.');
			if (await approve(connected ? _('Disconnect Cloudflare?') : _('Remove the Worker token?'), [note(message), note(_('Uploaded history stays on Cloudflare.'))], disconnectLabel))
				commit(() => disconnect(), _('Removing the Worker token…'), _('Could not confirm disconnection. Check Cloudflare settings.'));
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
		if (info.configured && info.curl) root.append(cloudHistory(h));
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
		const consent = [E('strong', {}, [labels[scopeValue]]), note(url),
			note(state.collecting === false ? _('Uploads start when DNS Activity is on and repeat every 5 minutes.') : _('Send counts now and every 5 minutes while DNS Activity is on.')),
			note(scopeValue === 'totals' ? _('No domain names are sent.') : _('Includes private domain names.')),
			note(_('Client addresses are not included. Cloudflare can see the router’s public IP.'))];
		consent.push(note(_('Unsent counts are lost on restart. No new copies will be saved to internal storage or USB.')));
		const warning = h.consequence(state, 'cloud');
		if (warning) consent.push(warn(warning));
		const secret = token.value;
		token.value = '';
		if (!await approve(_('Enable Cloudflare uploads?'), consent, _('Enable uploads'))) return token.focus();
		commit(() => connect(url, secret, scopeValue), _('Connecting to Cloudflare…'), _('Could not connect. Check the Worker address, token and current storage location.'), { preview: 'cloud' });
	}, primary));
	return root;
}

function render(state, info, commit, retry, h) {
	return cloud(state, info, commit, retry, h);
}

return baseclass.extend({ status, connect, scope, disconnect, history, render });
