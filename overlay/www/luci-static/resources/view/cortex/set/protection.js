'use strict';
'require view';
'require fs';
'require rpc';
'require dom';
'require cortex.set as set';
'require cortex.activity as dnsActivity';
'require cortex.data as network';
'require cortex.recognition as recognition';
'require cortex.ui as cui';

const engine = rpc.declare({ object: 'easywrt.protection', method: 'engine' });
const toggle = rpc.declare({ object: 'easywrt.protection', method: 'toggle', params: ['enabled'], nobatch: true });
const pair = rpc.declare({ object: 'easywrt.protection', method: 'pair', params: ['user', 'password'], nobatch: true });
const unpair = rpc.declare({ object: 'easywrt.protection', method: 'unpair', nobatch: true });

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
const reasons = {
	FilteredBlackList: _('Block rule'), FilteredSafeBrowsing: _('Safe browsing'),
	FilteredParental: _('Parental controls'), FilteredInvalid: _('Invalid request'),
	FilteredBlockedService: _('Blocked service')
};
const errors = {
	invalid: _('Check the name and address, then try again.'),
	listener: _('EasyWRT can’t find the AdGuard Home settings page on this router. If you just installed it, finish AdGuard Home setup first. Otherwise check its web address and port, then refresh.'),
	offline: _('AdGuard Home isn’t responding. Check that it’s running, then refresh.'),
	auth: _('AdGuard Home didn’t accept that login. Check the username and password.'),
	credentials: _('Enter a valid AdGuard Home username and password.'), limited: _('Too many requests. Wait before retrying.'),
	rejected: _('AdGuard Home rejected the request. Check its settings and API version.'),
	response: _('Incomplete, oversized or invalid AdGuard Home response. Refresh before retrying.'),
	unsupported: _('This API feature is unavailable. Use AdGuard Home directly.'),
	domain: _('Enter a domain or an HTTP(S) URL, not an IP address or a filter expression.'),
	duplicate: _('That entry already exists.'), missing: _('Entry no longer exists. Refresh this page.'),
	upstream: _('Enter up to eight HTTPS resolver URLs with a hostname and path, one per line, without credentials or query strings.')
};
function publicURL(value) {
	if (typeof value !== 'string' || !/^https:\/\/[^/?#]+\//i.test(value) || /[\s\\@?#]/.test(value)) return false;
	try {
		const url = new URL(value);
		return !url.username && !url.password && !!url.hostname;
	} catch (_) { return false; }
}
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
function listControls(lists, refresh) {
	if (!Array.isArray(lists)) return [note(errors.unsupported)];
	const name = E('input', { placeholder: _('List name'), maxlength: 128 });
	const url = E('input', { type: 'url', placeholder: _('Public HTTPS URL'), autocomplete: 'off', style: 'flex:1' });
	const error = E('p', { role: 'alert' });
	const rows = [
		note(_('Use a public HTTPS address without credentials or query strings. To change an address, add a new list.')),
		line(name, url, button(_('Add list'), () => {
			if (!name.value.trim() || !publicURL(url.value.trim())) {
				error.textContent = _('Enter a list name and a public HTTPS URL.');
				return;
			}
			return refresh('list_add', JSON.stringify({ name: name.value.trim(), url: url.value.trim(), enabled: true }),
				_('Add and enable %s?').format(name.value.trim()) + '\n' + url.value.trim());
		})), error,
		button(_('Refresh lists'), () => refresh('list_refresh', '', _('Download updates for all enabled block lists?')))
	];
	for (const list of lists) {
		if (!/^list:-?\d+$/.test(list.url)) {
			rows.push(line(label(list.name), note(_('Manage this list in AdGuard Home.'))));
			continue;
		}
		const title = E('input', { value: list.name, maxlength: 128, 'aria-label': _('List name') });
		const toggle = list.enabled ? _('Disable') : _('Enable');
		const save = (action, question, name = list.name, enabled = list.enabled) =>
			refresh(action, JSON.stringify({ name, url: list.url, enabled }), question);
		rows.push(line(E('div', { style: 'flex:1;min-width:12em' }, [
			title, note(_('%d rules').format(list.count))
		]), button(_('Rename'), () => {
			if (!title.value.trim()) return title.focus();
			return save('list_set', _('Rename %s to %s?').format(list.name, title.value.trim()), title.value.trim());
		}), button(toggle, () => save('list_set', toggle + ' ' + list.name + '?', list.name, !list.enabled)),
		button(_('Remove'), () => save('list_remove', _('Remove %s from block lists?').format(list.name)))));
	}
	return rows;
}
// Match only identifiers explicitly reported by AdGuard. Never attribute
// network-wide or subnet queries to a device based on a similar name.
function clientBlocks(client, blocks) {
	if (!Array.isArray(blocks)) return [note(_('Block history unavailable.'))];
	const ids = new Set(client.ids || []);
	const hits = blocks.filter(b => (b.client && ids.has(b.client)) || (b.clientId && ids.has(b.clientId)));
	if (!hits.length) return [note(_('No exact matches in recent blocks.'))];
	return hits.map(b => E('p', {}, [[b.domain, b.time, b.filter || reasons[b.reason] || b.reason].filter(Boolean).join(' · ')]));
}
function overview(state, activity, clients) {
	const traffic = (clients || []).filter(c => c.online).map(c => ({
		name: c.display, device: c, bytes: (c.rx_bytes || 0) + (c.tx_bytes || 0)
	})).filter(c => c.bytes > 0).sort((a, b) => b.bytes - a.bytes);
	const current = activity?.available && !activity.stale && !activity.unavailable ? activity : null;
	const source = current?.source === 'adguard' ? _('AdGuard Home log') : _('dnsmasq log');
	const guard = current?.source === 'adguard' && current.guard;
	const stats = state?.stats || guard;
	function ranking(rows, caption, empty, apps = false) {
		if (!rows?.length) return [note(empty)];
		return [note(caption), ...rows.slice(0, 5).map(row => {
			const device = row.device || (!apps && clients?.find(c => c.online && (c.ip === row.name ||
				c.ipaddrs?.includes(row.name) || c.ip6addrs?.includes(row.name))));
			const mark = apps ? recognition.app(row.app || row.name, 20) :
				device ? recognition.device(device, current) || cui.client(device, 20) : cui.icon('monitor-smartphone');
			return E('div', { class: 'ew-protection-row' }, [
				E('span', { class: 'ew-protection-mark' }, [mark]), E('span', {}, [device?.display || row.name]),
				E('strong', {}, [row.bytes != null ? network.fmtBytes(row.bytes) : row.queries.toLocaleString()])
			]);
		})];
	}
	function count(value, caption) {
		return Number.isFinite(value) ? [E('strong', { class: 'ew-protection-count' }, [value.toLocaleString()]), note(caption)] :
			[note(_('No count available.'))];
	}
	const caption = state?.stats ? _('AdGuard Home statistics') : source;
	return E('div', { class: 'ew-protection-grid' }, [
		set.box(_('Top Apps'), 'grid-2x2', ranking(current?.apps, _('Queries · %s').format(source), dnsActivity.message(activity, 'apps'), true)),
		set.box(_('Top Devices'), 'monitor-smartphone', !state?.topClients?.length && traffic.length ?
			ranking(traffic, _('Traffic · online devices')) : ranking(state?.topClients, _('Queries · AdGuard Home'),
			state?.topClients ? _('No client queries yet.') : _('No per-device query counts available.'))),
		set.box(_('DNS queries'), 'globe', count(stats?.queries ?? current?.total, caption)),
		set.box(_('Blocked'), 'shield', count(stats?.blocked, caption))
	]);
}

async function readPanel(args) {
	const info = await engine().catch(() => null);
	const [state, activity, devices] = await Promise.all([
		!info?.profile || info.profile === 'adguardhome' ? snapshot(...args).catch(() => null) : null,
		dnsActivity.snapshot().catch(() => null),
		network.load(true).catch(() => null)
	]);
	return [state, info, activity, devices?.clients];
}

return view.extend({
	load() { return Promise.all([set.useStyles(), readPanel(['', ''])]).then(([styles, data]) => [styles, ...data]); },
	render([, initial, initialInfo, initialActivity, initialClients]) {
		const root = E('div', { class: 'u-set u-ov' }), body = E('div'), message = E('p', { role: 'status' });
		const user = E('input', { placeholder: _('Username'), autocomplete: 'off' });
		const password = E('input', { type: 'password', placeholder: _('Password'), autocomplete: 'off' });
		const header = E('div'), grid = E('div');
		let busy = false, expanded = false, temporary = null;
		const report = code => { message.textContent = errors[code] || _('Cannot connect. Check permissions.'); };
		async function refresh(action, value, question, operation) {
			if (busy || (action && !window.confirm(question))) return;
			busy = true;
			header.inert = body.inert = true;
			message.textContent = _('Refreshing protection…');
			const args = operation === pair ? [user.value, password.value] : temporary || ['', ''];
			if ((operation === pair || args[0] || args[1]) && !window.isSecureContext) { busy = false; header.inert = body.inert = false; message.textContent = _('Open this page over HTTPS or a local SSH tunnel to sign in.'); return; }
			try {
				if (action) {
					const result = operation ? await operation(...args) : await configure(...args, action, value);
					if (!result?.ok) return report(result?.error);
				}
				if (operation === pair || operation === unpair) {
					temporary = null;
					user.value = password.value = '';
				}
				draw(...await readPanel(temporary || ['', '']));
			} catch (_) { report(); }
			finally { busy = false; header.inert = body.inert = false; }
		}
		for (const node of [header, message, grid, body]) root.appendChild(node);
		async function install(packages) {
			const result = await fs.exec_direct('/usr/libexec/package-manager-call', ['install', ...packages], 'json');
			if (result?.code !== 0) throw new Error();
		}
		async function setup(mode) {
			const question = mode === 'install' ?
				_('Install AdGuard Home and its dependencies? Review the DNS settings before using it.') :
				mode === 'create' ? _('Create a separate AdGuard Home administrator for EasyWRT? This installs required tools (Python, bcrypt, stat and curl), saves access on the router and restarts AdGuard Home. DNS will pause briefly. Your existing account stays unchanged.') :
				_('Remove the EasyWRT administrator and saved access? AdGuard Home will restart and DNS will pause briefly.');
			if (busy || !window.confirm(question)) return;
			busy = header.inert = body.inert = true;
			message.textContent = mode === 'install' ? _('Installing AdGuard Home…') : _('Updating AdGuard Home access…');
			try {
				if (mode === 'install') await install(['adguardhome']);
				else {
					if (mode === 'create') await install(['python3-light','python3-bcrypt','coreutils-stat','curl']);
					const result = await fs.exec_direct('/usr/libexec/easywrt-adguard-account', [mode], 'text');
					if (result?.trim() !== 'ok') throw new Error();
				}
				temporary = null;
				user.value = password.value = '';
				draw(...await readPanel(['', '']));
			} catch (err) {
				message.textContent = _('Could not finish setup. Check the service, free space, package lists and permissions.');
			} finally { busy = header.inert = body.inert = false; }
		}
		function draw(state, info, usage, clients) {
			dom.content(body, []);
			dom.content(grid, []);
			message.textContent = '';
			const adguard = !info?.profile || info.profile === 'adguardhome';
			const fast = ['adblock-fast', 'dnsproxy', 'https-dns-proxy'].includes(info?.profile);
			const title = adguard || info.installed === false ? _('AdGuard Home') : fast ? (info.profile === 'adblock-fast' ?
				_('Ad blocking (adblock-fast)') : info.profile + ' + adblock-fast') : _('DNS protection');
			const enabled = adguard ? state?.protection : info.enabled;
			const quick = [label(title)];
			if (typeof enabled === 'boolean' && (adguard || (info.available && fast))) {
				const action = enabled ? _('Turn off') : _('Turn on');
				quick.push(set.status(enabled, enabled ? _('On') : _('Off')), button(action, () =>
					refresh('protection', enabled ? 'off' : 'on', fast && enabled ?
						_('Pause blocking until resumed, lists refresh, or the router restarts?') : action + ' ' + title + '?',
						adguard ? null : () => toggle(!enabled))));
			} else if (fast) quick.push(note(_('Ad blocking unavailable.')));
			quick.push(button(_('Refresh'), () => refresh()));
			const rows = [line(...quick)];
			if (info?.profile === 'none' && info.installed === false) {
				rows.push(note(_('Install AdGuard Home to block ads and trackers. You’ll choose how to use it after installation.')),
					button(_('Install AdGuard Home'), () => setup('install')));
			} else if (adguard && info?.running === false) {
				rows.push(note(_('AdGuard Home is installed but stopped. Start it under Advanced (LuCI) → System → Startup, then refresh.')));
			} else if (adguard && state?.error === 'setup') {
				rows.push(note(_('Finish setting up AdGuard Home first. Create your administrator account there, then come back here and refresh.')));
				const host = window.location.hostname;
				if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) && /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
					rows.push(E('a', { class: 'btn', href: 'http://' + host + ':3000/install.html', target: '_blank', rel: 'noopener noreferrer' }, [_('Open AdGuard Home setup')]),
						note(_('Setup uses unencrypted HTTP. Only continue on a trusted home network.')));
				} else rows.push(note(_('On your home network, open the router’s address on port 3000 to finish setup.')));
			} else if (adguard) {
				if (!info?.saved && state?.error === 'auth') {
					rows.push(note(_('AdGuard Home is ready to connect. EasyWRT can create its own login and remember it on this router. You won’t need to enter your password.')),
						button(_('Connect using router access'), () => setup('create')));
				}
				if (!info?.saved && (state?.error === 'auth' || temporary)) {
					rows.push(E('details', { class: 'ew-protection-login' }, [
						E('summary', {}, [_('Use an existing AdGuard Home account')]),
						...(window.isSecureContext ? [
							line(user, password),
							line(button(_('Sign in once'), () => { temporary = [user.value, password.value]; return refresh(); }), button(_('Save login on router'), () => refresh('pair', '', _('Save this AdGuard Home login on the router?'), pair)),
								button(_('Clear login'), () => { temporary = null; user.value = password.value = ''; return refresh(); }))
						] : [note(_('Open EasyWRT over HTTPS to enter a password.'))])
					]));
				}
				if (info?.managed) rows.push(button(_('Disconnect EasyWRT'), () => setup('remove')));
				else if (info?.saved) rows.push(button(_('Forget saved login'), () =>
					refresh('unpair', '', _('Forget this login on the router? Your AdGuard Home account won’t be deleted.'), unpair)));
			}
			dom.content(header, rows);
			if (fast || (adguard && info?.running !== false && typeof enabled === 'boolean')) dom.content(grid, [overview(state, usage, clients)]);
			if (!adguard || info?.running === false || state?.error === 'setup') return;
			if (state?.error === 'auth') {
				if (info?.saved) message.textContent = _('The saved login no longer works. Check the account in AdGuard Home before reconnecting.');
				else if (temporary) { temporary = null; report('auth'); }
				return;
			}
			if (typeof enabled !== 'boolean') return report(state?.error);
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
			const allow = name => refresh('allow', name, _('Allow %s and its subdomains for all devices? This can override block lists.').format(name));
			const activity = [];
			if (!Array.isArray(state.blocks)) activity.push(note(errors.unsupported));
			else if (!state.blocks.length) activity.push(note(state.logging === false ? _('Query logging is off.') : _('No recent blocks.')));
			else {
				const entries = E('div');
				function showBlocks() {
					const rows = (expanded ? state.blocks : state.blocks.slice(0, 5)).map(block => {
						const name = hostname(block.domain || '');
						const details = E('details', { style: 'flex:1;min-width:12em;overflow-wrap:anywhere' }, [
							E('summary', { style: 'cursor:pointer' }, [block.domain, ' · ', block.client || _('Unknown device')]),
							...[[ _('Time'), block.time ], [ _('Reason'), reasons[block.reason] || block.reason ], [ _('Rule'), block.rule ], [ _('Filter'), block.filter ]]
								.map(([key, value]) => note(key + ': ' + (value || _('Unknown'))))
						]);
						details.open = expanded;
						return line(details, name && Array.isArray(state.allowed) && !state.allowed.includes(name)
							? button(_('Allow'), () => allow(name)) : '');
					});
					dom.content(entries, [button(expanded ? _('Show summary') : _('Show all details'), () => {
						expanded = !expanded;
						showBlocks();
					}), ...rows]);
				}
				showBlocks();
				activity.push(entries);
			}
			body.appendChild(set.box(_('Recent blocks'), null, activity));

			for (const allowed of [false, true]) {
				const names = allowed ? state.allowed : state.domains;
				const input = E('input', { placeholder: _('Domain or URL'), style: 'flex:1' });
				const explain = _('Rules cover the domain and its subdomains, not individual pages. Advanced rules are hidden.');
				const rules = [note(explain)];
				if (!state.protection || !state.filtering) rules.push(note(_('Enable both DNS protection and ad blocking for rules to apply.')));
				if (Array.isArray(names)) {
					rules.push(line(input, button(allowed ? _('Allow') : _('Block'), () => {
						const name = hostname(input.value);
						if (!name) return report('domain');
						return allowed ? allow(name) : refresh('add', name, _('Block %s?').format(name) + '\n' + explain);
					})));
					for (const name of new Set(names)) rules.push(line(label(name), button(_('Remove'), () =>
						allowed ? refresh('unallow', name, _('Remove the exception for %s? Filters may block it again.').format(name))
							: refresh('remove', name, _('Remove all exact copies of ||%s^? Other filters may still block it.').format(name)))));
				} else rules.push(note(errors.unsupported));
				body.appendChild(set.box(allowed ? _('Allowed domains') : _('Blocked domains'), null, rules));
			}
			body.appendChild(set.box(_('Block lists'), null, listControls(state.lists, refresh)));
			const devices = [];
			if (!Array.isArray(state.clients)) devices.push(note(errors.unsupported));
			else {
				if (!state.clients.length) devices.push(note(_('Add a persistent client in AdGuard Home to control filtering for a device.')));
				for (const client of state.clients) {
					const action = client.paused ? _('Resume') : _('Pause');
					const hint = client.paused ? _('Paused until you resume filtering.') :
						client.global ? _('Uses global settings.') : _('Uses custom settings.');
					devices.push(line(E('div', { style: 'flex:1;overflow-wrap:anywhere' }, [
						E('strong', {}, [client.name]), note(hint),
						E('details', { class: 'ew-client-zoom' }, [
							E('summary', { style: 'cursor:pointer' }, [_('Device details')]),
							note((client.ids || []).join(', ')),
							...clientBlocks(client, state.blocks)
						])
					]), !client.paused && client.ids?.some(id => id.includes('/')) ? note(_('Network range · manage in AdGuard Home')) : button(action, () => refresh(client.paused ? 'resume' : 'pause', client.name,
						client.paused ? _('Resume filtering for %s?').format(client.name) :
							_('Pause filtering, Safe Search, parental controls, safe browsing and service blocks for %s until you manually resume protection?').format(client.name)))));
				}
			}
			body.appendChild(set.box(_('Device filtering'), null, devices));
			const urls = E('textarea', { rows: 3, placeholder: 'https://dns.quad9.net/dns-query', style: 'width:100%' });
			const picker = E('select', { change: ev => { urls.value = ev.target.value; } }, [
				E('option', { value: '' }, [_('Custom provider')]), ...Object.entries(providers).map(([name, host]) => E('option', { value: `https://${host}/dns-query` }, [name]))
			]);
			body.appendChild(set.box(_('DNS over HTTPS upstreams'), null, typeof state.upstream !== 'number' ?
				[note(_('Unavailable or managed by an upstream file.'))] : [
					note(_('%d upstreams configured. Enter one HTTPS URL per line.').format(state.upstream)),
					line(picker), urls, line(button(_('Replace upstreams'), () => {
						const value = urls.value.trim();
						if (!value.split(/\r?\n/).every(item => publicURL(item.trim()))) return report('upstream');
						refresh('upstream', value, _('Replace all upstreams, including domain-specific routes? This can interrupt DNS.'));
					}))
				]));
		}
		draw(initial, initialInfo, initialActivity, initialClients);
		return root;
	},
	handleSave: null, handleSaveApply: null, handleReset: null
});
