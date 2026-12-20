'use strict';
'require view';
'require rpc';
'require dom';
'require cortex.set as set';

const snapshot = rpc.declare({ object: 'easywrt.protection', method: 'snapshot', params: ['user', 'password'], nobatch: true });
const configure = rpc.declare({ object: 'easywrt.protection', method: 'configure', params: ['user', 'password', 'action', 'value'], nobatch: true });
const providers = {
	Cloudflare: 'cloudflare-dns.com', 'Cloudflare Security': 'security.cloudflare-dns.com',
	Google: 'dns.google', Quad9: 'dns.quad9.net', AdGuard: 'dns.adguard-dns.com',
	'AdGuard Family': 'family.adguard-dns.com', Mullvad: 'dns.mullvad.net',
	'Mullvad Adblock': 'adblock.dns.mullvad.net', DNS4EU: 'protective.joindns4.eu',
	OpenDNS: 'doh.opendns.com', Wikimedia: 'wikimedia-dns.org', AliDNS: 'dns.alidns.com',
	'Tencent DNSPod': 'doh.pub'
};
const errors = {
	listener: _('AdGuard Home needs a local HTTP listener.'),
	offline: _('Cannot reach AdGuard Home on loopback. Check its service and HTTP listener.'),
	auth: _('AdGuard Home requires valid credentials. Use HTTPS to your router when signing in.'),
	credentials: _('Enter a valid AdGuard Home username and password.'), limited: _('Too many requests. Wait before retrying.'),
	rejected: _('AdGuard Home rejected the request. Check its settings and API version.'),
	response: _('Incomplete, oversized or invalid AdGuard Home response. Refresh before retrying.'),
	unsupported: _('This API feature is unavailable. Use AdGuard Home directly.'),
	domain: _('Enter a domain or an HTTP(S) URL, not an IP address or a filter expression.'),
	duplicate: _('That exact block rule already exists.'), missing: _('Rule no longer exists. Refresh this page.'),
	upstream: _('Enter up to eight HTTPS resolver URLs with a hostname and path, one per line, without credentials or query strings.')
};
function hostname(input) {
	const value = input.trim();
	if (!value || /[\s\\]/.test(value)) return null;
	try {
		const url = new URL(/^https?:\/\//i.test(value) ? value : 'https://' + value);
		const name = url.hostname.replace(/\.$/, '');
		if (url.username || url.password || name.length > 253 || !name.includes('.') || /\.\d+$/.test(name)) return null;
		return name.split('.').every(label => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ? name : null;
	} catch (_) { return null; }
}
const button = (title, click) => E('button', { type: 'button', class: 'btn', click }, [title]);
const line = (...items) => E('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 0;border-top:1px solid var(--u-div)' }, items);
const note = text => E('p', { style: 'color:var(--u-t2);margin:6px 0;overflow-wrap:anywhere' }, [text]);
const label = text => E('span', { style: 'flex:1;min-width:10em;overflow-wrap:anywhere' }, [text]);
return view.extend({
	load() { return Promise.all([set.useStyles(), snapshot('', '').catch(() => null)]); },
	render([, initial]) {
		const root = E('div', { class: 'u-set u-ov' }), body = E('div'), message = E('p', { role: 'status' });
		const user = E('input', { placeholder: _('Username'), autocomplete: 'off' });
		const password = E('input', { type: 'password', placeholder: _('Password'), autocomplete: 'off' });
		let busy = false;
		const report = code => { message.textContent = errors[code] || _('Cannot connect. Check permissions.'); };
		async function refresh(action, value, question) {
			if (busy || (action && !window.confirm(question))) return;
			busy = true;
			body.inert = true;
			message.textContent = _('Contacting AdGuard Home…');
			const args = [user.value, password.value];
			if (args[1] && !window.isSecureContext) { busy = false; body.inert = false; message.textContent = _('Open this page over HTTPS or a local SSH tunnel to sign in.'); return; }
			try {
				if (action) {
					const result = await configure(...args, action, value);
					if (!result?.ok) return report(result?.error);
				}
				draw(await snapshot(...args));
			} catch (_) { draw(null); }
			finally { busy = false; body.inert = false; }
		}
		root.appendChild(set.box(_('AdGuard Home'), 'globe', [
			note(_('Use HTTPS or a trusted tunnel to sign in.')),
			line(user, password, button(_('Refresh'), () => refresh()), button(_('Clear credentials'), () => {
				if (!busy) { user.value = password.value = ''; dom.content(body, []); message.textContent = ''; }
			})), message
		]));
		root.appendChild(body);
		function draw(state) {
			dom.content(body, []);
			if (typeof state?.protection !== 'boolean') return report(state?.error);
			message.textContent = '';
			const controls = [
				['protection', _('DNS protection'), _('Turns all protection on or off.')],
				['filtering', _('Ad blocking'), _('Use filter lists and custom rules.')],
				['search', _('Safe Search'), _('Use existing search engine selections.')],
				['logging', _('Query log'), _('Records private DNS activity.')]
			].map(([key, title, hint]) => {
				const on = state[key], action = on ? _('Disable') : _('Enable');
				return line(E('div', { style: 'flex:1' }, [E('strong', {}, [title]), note(hint)]),
					typeof on !== 'boolean' ? note(_('Unavailable')) : set.status(on, on ? _('On') : _('Off')),
					typeof on !== 'boolean' ? '' : button(action, () => refresh(key, on ? 'off' : 'on', `${action} ${title}?\n${hint}`)));
			});
			body.appendChild(set.box(_('Protection settings'), null, controls));
			const input = E('input', { placeholder: _('Domain or URL'), style: 'flex:1' });
			const explain = _('Blocks the entire domain and its subdomains, not individual pages.');
			const rules = [note(explain), note(_('Advanced rules are hidden.'))];
			if (!state.protection || !state.filtering) rules.push(note(_('Enable both DNS protection and ad blocking for rules to apply.')));
			if (Array.isArray(state.domains)) {
				rules.push(line(input, button(_('Block'), () => {
					const name = hostname(input.value);
					if (!name) return report('domain');
					refresh('add', name, `${_('Block')} ${name}?\n${explain}`);
				})));
				for (const name of new Set(state.domains)) rules.push(line(label(name), button(_('Remove'), () =>
					refresh('remove', name, _('Remove all exact copies of ||%s^? Other filters may still block it.').format(name)))));
			} else rules.push(note(errors.unsupported));
			body.appendChild(set.box(_('Blocked domains'), null, rules));
			const urls = E('textarea', { rows: 3, placeholder: 'https://dns.quad9.net/dns-query', style: 'width:100%' });
			const picker = E('select', { change: ev => { urls.value = ev.target.value; } }, [
				E('option', { value: '' }, [_('Custom provider')]), ...Object.entries(providers).map(([name, host]) => E('option', { value: `https://${host}/dns-query` }, [name]))
			]);
			body.appendChild(set.box(_('DNS over HTTPS upstreams'), null, typeof state.upstream !== 'number' ?
				[note(_('Unavailable or managed by an upstream file.'))] : [
					note(_('%d upstreams configured. Enter one HTTPS URL per line.').format(state.upstream)),
					line(picker), urls, line(button(_('Replace upstreams'), () => {
						const value = urls.value.trim();
						if (!value) return report('upstream');
						refresh('upstream', value, _('Replace all upstreams, including domain-specific routes? This can interrupt DNS.') + '\n' + value);
					}))
				]));
		}
		draw(initial);
		return root;
	},
	handleSave: null, handleSaveApply: null, handleReset: null
});
