'use strict';
'require view';
'require ui';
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
const lightweight = ['adblock-fast', 'dnsproxy', 'https-dns-proxy'];
const reasons = {
	FilteredBlackList: _('Block rule'), FilteredSafeBrowsing: _('Safe browsing'),
	FilteredParental: _('Parental controls'), FilteredInvalid: _('Invalid request'),
	FilteredBlockedService: _('Blocked service')
};
const errors = {
	install: _('Could not install the packages. Check free space, package lists and permissions, then refresh.'),
	create: _('Could not create the EasyWRT administrator. Check the service and permissions, or use an existing account.'),
	remove: _('Could not confirm disconnection. Refresh and check the EasyWRT account in AdGuard Home.'),
	storage: _('Could not update the saved login. Check free space and permissions.'),
	busy: _('Access has changed or another request is running. Refresh before retrying.'),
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
const button = (title, click, cls = 'btn') => E('button', { type: 'button', class: cls, click }, [title]);
const actions = (...items) => E('div', { class: 'ew-actions' }, items);
const line = (...items) => E('div', { class: 'ew-setting' }, items);
const note = text => E('p', { class: 'ew-guard-note' }, [text]);
const label = text => E('span', { class: 'ew-grow' }, [text]);
function listControls(lists, refresh) {
	if (!Array.isArray(lists)) return [note(errors.unsupported)];
	const name = E('input', { placeholder: _('List name'), 'aria-label': _('List name'), maxlength: 128 });
	const url = E('input', { type: 'url', placeholder: _('Public HTTPS URL'), 'aria-label': _('Public HTTPS URL'), autocomplete: 'off', class: 'ew-grow' });
	const error = E('p', { role: 'alert' });
	const rows = [
		note(_('Use a public HTTPS address without credentials or query strings. To change an address, add a new list.')),
		E('div', { class: 'ew-actions ew-list-add' }, [name, url, button(_('Add list'), () => {
			if (!name.value.trim() || !publicURL(url.value.trim())) {
				error.textContent = _('Enter a list name and a public HTTPS URL.');
				return;
			}
			return refresh('list_add', JSON.stringify({ name: name.value.trim(), url: url.value.trim(), enabled: true }),
				_('Add and enable %s?').format(name.value.trim()) + '\n' + url.value.trim());
		})]), error
	];
	for (const list of lists) {
		if (!/^list:-?\d+$/.test(list.url)) {
			rows.push(line(label(list.name), note(_('Manage this list in AdGuard Home.'))));
			continue;
		}
		const toggle = list.enabled ? _('Disable') : _('Enable');
		const save = (action, question, name = list.name, enabled = list.enabled) =>
			refresh(action, JSON.stringify({ name, url: list.url, enabled }), question);
		function rename() {
			const title = E('input', { value: list.name, maxlength: 128, 'aria-label': _('List name') });
			ui.showModal(_('Rename %s').format(list.name), [title, E('div', { class: 'button-row' }, [
				button(_('Cancel'), () => ui.hideModal()),
				button(_('Save'), () => {
					const name = title.value.trim();
					if (!name) return title.focus();
					ui.hideModal();
					if (name !== list.name) return save('list_set', null, name);
				}, 'btn primary')
			])], 'ew-guard-modal');
			title.select();
		}
		rows.push(line(E('div', { class: 'ew-grow ew-list-name' }, [
			E('strong', { class: list.enabled ? '' : 'inactive' }, [list.name]),
			note(Number.isFinite(list.count) ? _('%s rules').format(list.count.toLocaleString()) : _('Rule count unavailable'))
		]), E('div', { class: 'ew-list-controls' }, [
			typeof list.enabled === 'boolean' ? set.status(list.enabled, list.enabled ? _('Active') : _('Inactive')) : _('Unavailable'),
			E('div', { class: 'ew-list-links' }, [
				button(_('Rename'), rename, 'u-link'),
				button(toggle, () => save('list_set', toggle + ' ' + list.name + '?', list.name, !list.enabled), 'u-link'),
				button(_('Remove'), () => save('list_remove', _('Remove %s from block lists?').format(list.name)), 'u-link')
			])
		])));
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
function deviceFor(name, clients) {
	return clients?.find(c => c.online && (c.ip === name || c.ipaddrs?.includes(name) || c.ip6addrs?.includes(name)));
}

function overview(state, activity, clients) {
	const current = activity?.available && !activity.stale && !activity.unavailable ? activity : null;
	const source = current?.source === 'adguard' ? _('AdGuard Home log') : _('dnsmasq log');
	const stats = state?.stats || (current?.source === 'adguard' && current.guard) || { queries: current?.total };
	function ranking(rows, caption, empty, total, apps = false) {
		if (!rows?.length) return [note(empty)];
		return [note(caption), ...rows.slice(0, 5).map(row => {
			const device = row.device || (!apps && deviceFor(row.name, clients));
			const mark = apps ? recognition.app(row.app || row.name, 20) :
				device ? recognition.device(device, current) || cui.client(device, 20) : cui.icon('monitor-smartphone');
			const percent = dnsActivity.share(row.bytes ?? row.queries, total);
			return E('div', { class: 'ew-protection-row' }, [
				E('span', { class: 'ew-protection-mark' }, [mark]), E('span', {}, [device?.display || row.name]),
				E('strong', {}, [row.bytes != null ? network.fmtBytes(row.bytes) : row.queries.toLocaleString()]),
				percent ? E('span', { class: 'ew-share' }, [percent]) : '',
				percent ? E('span', { class: 'ew-track', 'aria-hidden': 'true' }, [E('span', { style: 'width:' + percent })]) : ''
			]);
		})];
	}
	const traffic = (clients || []).filter(c => c.online).map(c => ({
		name: c.display, device: c, bytes: (c.rx_bytes || 0) + (c.tx_bytes || 0)
	})).filter(c => c.bytes > 0).sort((a, b) => b.bytes - a.bytes);
	const caption = stats.history?.queries?.length === 24 ? _('AdGuard Home statistics · last 24 hours') :
		state?.stats ? _('AdGuard Home statistics') : current ? source : _('Statistics unavailable');
	return [
		dnsActivity.guardTotals(stats, !!state), note(caption),
		E('div', { class: 'ew-protection-grid' }, [
			set.box(_('Top apps'), null, ranking(current?.apps, _('Queries · %s').format(source), dnsActivity.message(activity, 'apps'), current?.total, true)),
			set.box(_('Top devices'), null, !state?.topClients?.length && traffic.length ?
				ranking(traffic, _('Traffic · online devices'), '', traffic.reduce((sum, item) => sum + item.bytes, 0)) :
				ranking(state?.topClients, _('Queries · AdGuard Home'), state?.topClients ? _('No client queries yet.') :
					_('No per-device query counts available.'), state?.stats?.queries))
		]),
		note(_('DNS requests are not visits or time spent online.'))
	];
}

async function readPanel(args) {
	const info = await engine().catch(() => null);
	const state = !info?.profile || (info.profile === 'adguardhome' && info.running !== false) ?
		await snapshot(...args).catch(() => null) : null;
	if (typeof state?.protection !== 'boolean' && !lightweight.includes(info?.profile))
		return [state, info];
	const [activity, devices] = await Promise.all([dnsActivity.snapshot().catch(() => null), network.load(true).catch(() => null)]);
	return [state, info, activity, devices?.clients];
}

function confirmAccess(title, paragraphs, action, accept) {
	ui.showModal(title, [
		...paragraphs.map(note),
		E('div', { class: 'button-row' }, [
			button(_('Cancel'), () => ui.hideModal()),
			button(action, () => { ui.hideModal(); return accept(); }, 'btn primary')
		])
	], 'ew-guard-modal');
}

return view.extend({
	load() { return set.useStyles(); },
	render() {
		const root = E('div', { class: 'u-set ew-protection' });
		const header = E('div', { class: 'ew-protection-head' }, [E('h2', {}, [_('AdGuard Home')])]);
		const body = E('div'), message = E('p', { role: 'status' });
		const user = E('input', { placeholder: _('Username'), autocomplete: 'off' });
		const password = E('input', { type: 'password', placeholder: _('Password'), autocomplete: 'off' });
		let busy = false, expanded = false, temporary = null;
		const report = code => { message.textContent = errors[code] || _('Cannot connect. Check permissions.'); };
		async function refresh(action, value, question, operation) {
			if (busy || (question && !window.confirm(question))) return;
			busy = header.inert = body.inert = true;
			message.textContent = action === 'install' ? _('Installing AdGuard Home…') :
				action ? _('Applying changes…') : _('Checking AdGuard Home…');
			const args = operation === pair ? [user.value, password.value] : temporary || ['', ''];
			try {
				if ((operation === pair || args[0] || args[1]) && !window.isSecureContext) {
					message.textContent = _('Open this page over HTTPS or a local SSH tunnel to sign in.');
					return;
				}
				if (action) {
					let result;
					if (operation === setup) result = await setup(action);
					else if (operation) result = await operation(...args);
					else result = await configure(...args, action, value);
					if (!result?.ok) return report(result?.error);
				}
				if (operation === pair || operation === unpair || operation === setup) {
					temporary = null;
					user.value = password.value = '';
				}
				draw(...await readPanel(temporary || ['', '']));
			} catch (_) { report(); }
			finally { busy = header.inert = body.inert = false; }
		}
		for (const node of [header, message, body]) root.appendChild(node);
		async function setup(mode) {
			if (mode !== 'remove') {
				const packages = mode === 'install' ? ['adguardhome'] : ['python3-light', 'python3-bcrypt', 'coreutils-stat', 'curl'];
				const result = await fs.exec_direct('/usr/libexec/package-manager-call', ['install', ...packages], 'json').catch(() => null);
				if (result?.code !== 0) return { error: 'install' };
			}
			if (mode === 'install') return { ok: true };
			const result = await fs.exec_direct('/usr/libexec/easywrt-adguard-account', [mode], 'text').catch(() => null);
			return result?.trim() === 'ok' ? { ok: true } : { error: mode };
		}
		function account() {
			return set.box(_('Use an existing AdGuard Home account'), null, window.isSecureContext ? [
				note(_('Sign in once for this page, or save the login on the router.')),
				E('label', {}, [_('Username'), user]), E('label', {}, [_('Password'), password]),
				actions(button(_('Sign in once'), () => {
					if (!user.value || !password.value) return report('credentials');
					temporary = [user.value, password.value];
					return refresh();
				}), button(_('Save login on router'), () => refresh('pair', '', _('Save this AdGuard Home login on the router?'), pair)))
			] : [note(_('Open EasyWRT over HTTPS or a local SSH tunnel to enter a password.'))]);
		}
		function access(info) {
			if (info?.managed) return set.box(_('EasyWRT access'), null, [
				note(_('EasyWRT manages a separate AdGuard Home administrator on this router.')),
				button(_('Disconnect EasyWRT'), () => confirmAccess(_('Disconnect EasyWRT?'), [
					_('This removes the EasyWRT administrator and saved access. AdGuard Home restarts and DNS pauses briefly. Your other accounts stay unchanged.'),
					_('Disconnect before uninstalling EasyWRT.')
				], _('Disconnect'), () => refresh('remove', '', null, setup)))
			]);
			if (info?.saved) return set.box(_('EasyWRT access'), null, [
				note(_('EasyWRT uses a saved AdGuard Home login on this router.')),
				button(_('Forget saved login'), () => confirmAccess(_('Forget saved login?'), [
					_('This removes the saved login from this router. Your AdGuard Home account stays unchanged.')
				], _('Forget login'), () => refresh('unpair', '', null, unpair)))
			]);
			if (temporary) return set.box(_('EasyWRT access'), null, [
				note(_('Signed in for this page only.')),
				actions(button(_('Save login on router'), () => refresh('pair', '', _('Save this AdGuard Home login on the router?'), pair)),
					button(_('Clear login'), () => { temporary = null; user.value = password.value = ''; return refresh(); }))
			]);
			return '';
		}
		function connect() {
			const intro = _('EasyWRT creates a separate AdGuard Home administrator and saves its login on this router. Existing accounts stay unchanged.');
			const restart = _('This installs Python, bcrypt, curl and stat. AdGuard Home restarts, so DNS pauses briefly.');
			return [
				E('h2', {}, [_('Connect AdGuard Home')]), note(_('AdGuard Home is running on this router. Choose how EasyWRT should sign in.')),
				E('div', { class: 'ew-protection-grid' }, [
					set.box(_('Connect using router access'), null, [
						note(intro), note(restart),
						button(_('Connect using router access'), () => confirmAccess(_('Connect using router access?'), [
							intro, restart, _('A private backup is kept during setup for rollback.')
						], _('Connect'), () => refresh('create', '', null, setup)), 'btn primary')
					]), account()
				]),
				note(_('Your OpenWrt password and AdGuard Home password are separate.'))
			];
		}
		function draw(state, info, usage, clients) {
			message.textContent = '';
			const fast = lightweight.includes(info?.profile);
			const title = fast ? (info.profile === 'adblock-fast' ? _('Ad blocking (adblock-fast)') : info.profile + ' + adblock-fast') : _('AdGuard Home');
			const enabled = fast ? info.enabled : state?.protection;
			const quick = [E('h2', {}, [title])];
			if (typeof enabled === 'boolean' && (!fast || info.available)) {
				const action = enabled ? _('Turn off') : _('Turn on');
				quick.push(set.status(enabled, enabled ? _('On') : _('Off')), button(action, () =>
					refresh('protection', enabled ? 'off' : 'on', fast && enabled ?
						_('Pause blocking until resumed, lists refresh, or the router restarts?') : action + ' ' + title + '?',
						fast ? () => toggle(!enabled) : null)));
			} else if (fast) quick.push(note(_('Ad blocking unavailable.')));
			quick.push(button(_('Refresh'), () => refresh()));
			dom.content(header, quick);
			if (fast) return dom.content(body, overview(null, usage, clients));
			if (info?.profile === 'none' && info.installed === false) {
				return dom.content(body, [set.box(_('Block ads and trackers on this network'), null, [
					note(_('AdGuard Home filters DNS requests for devices that use it. Install it on this router, then finish setup in your browser.')),
					button(_('Install AdGuard Home'), () => confirmAccess(_('Install AdGuard Home?'), [
						_('This installs AdGuard Home and its dependencies on the router. Installation alone does not change your DNS settings.')
					], _('Install'), () => refresh('install', '', null, setup)), 'btn primary'),
					note(_('You’ll choose how to route DNS after setup.'))
				])]);
			}
			if (info?.running === false) return dom.content(body, [set.box(_('AdGuard Home is stopped'), null, [
				note(_('Start it under Advanced (LuCI) → System → Startup, then refresh.'))
			])]);
			if (state?.error === 'setup') {
				const rows = [note(_('Create your administrator account in the setup wizard, then return here and refresh.'))];
				const host = window.location.hostname;
				if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) && /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
					rows.push(E('a', { class: 'btn primary', href: 'http://' + host + ':3000/install.html', target: '_blank', rel: 'noopener noreferrer' }, [_('Open AdGuard Home setup')]),
						note(_('Setup uses unencrypted HTTP. Only continue on a trusted home network.')));
				} else rows.push(note(_('On your home network, open the router’s address on port 3000 to finish setup.')));
				return dom.content(body, [set.box(_('Finish setting up AdGuard Home'), null, rows)]);
			}
			if (state?.error === 'auth' && !info?.saved) {
				if (temporary) { temporary = null; password.value = ''; report('auth'); }
				return dom.content(body, connect());
			}
			if (typeof enabled !== 'boolean') {
				const rejected = state?.error === 'auth';
				const heading = rejected ? _('Saved login no longer works') : _('Can’t connect to AdGuard Home');
				const hint = rejected ? _('Check the account in AdGuard Home before reconnecting.') :
					errors[state?.error] || _('Check the service and your permissions, then refresh.');
				return dom.content(body, [set.box(heading, null, [note(hint)]), access(info)]);
			}
			dom.content(body, overview(state, usage, clients));
			const controls = [
				['filtering', _('Ad blocking'), _('Use filter lists and custom rules.')],
				['search', _('Safe Search'), _('Use existing search engine selections.')],
				['logging', _('Query log'), _('Records private DNS activity.')]
			].map(([key, title, hint]) => {
				const on = state[key], action = on ? _('Disable') : _('Enable');
				return line(E('div', { class: 'ew-grow' }, [E('strong', {}, [title]), note(hint)]),
					typeof on !== 'boolean' ? note(_('Unavailable')) : set.status(on, on ? _('On') : _('Off')),
					typeof on !== 'boolean' ? '' : button(action, () => refresh(key, on ? 'off' : 'on', `${action} ${title}?\n${hint}`)));
			});
			body.appendChild(set.box(_('Protection'), null, [note(_('Changes take effect immediately.')), ...controls]));
			const allow = name => refresh('allow', name, _('Allow %s and its subdomains for all devices? This can override block lists.').format(name));
			const activity = [];
			if (state.logging === false) activity.push(note(_('Query logging is off.')));
			else if (!Array.isArray(state.blocks)) activity.push(note(errors.unsupported));
			else if (!state.blocks.length) activity.push(note(_('No recent blocks.')));
			else {
				const entries = E('div');
				function showBlocks() {
					const rows = (expanded ? state.blocks : state.blocks.slice(0, 5)).map(block => {
						const name = hostname(block.domain || '');
						const client = block.client || block.clientId || _('Unknown device');
						const device = deviceFor(client, clients)?.display || client;
						const reason = reasons[block.reason] || block.reason;
						const date = new Date(block.time);
						const dated = block.time && Number.isFinite(date.getTime());
						const details = E('details', { class: 'ew-grow' }, [
							E('summary', {}, [
								E('strong', {}, [block.domain || _('Unknown domain')]),
								note([device, dated && date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), reason].filter(Boolean).join(' · '))
							]),
							...[[ _('Time'), dated ? date.toLocaleString() : block.time ], [ _('Reason'), reason ], [ _('Client'), client ],
								[ _('Filter'), block.filter ], [ _('Rule'), block.rule ]]
								.map(([key, value]) => note(key + ': ' + (value || _('Unknown'))))
						]);
						details.open = expanded;
						return line(details, name && Array.isArray(state.allowed) && !state.allowed.includes(name)
							? button(_('Allow'), () => allow(name)) : '');
					});
					dom.content(entries, [...rows, button(expanded ? _('Show summary') : _('Show all details'), () => {
						expanded = !expanded;
						showBlocks();
					})]);
				}
				showBlocks();
				activity.push(note(_('Expand a block to see the matching filter and rule.')), entries);
			}
			body.appendChild(set.box(_('Recent blocks'), null, activity));

			const explain = _('Rules cover the domain and its subdomains, not individual pages. Advanced rules are hidden.');
			const columns = E('div', { class: 'ew-protection-grid' });
			const custom = [note(explain)];
			if (!state.protection || !state.filtering) custom.push(note(_('Enable both DNS protection and ad blocking for rules to apply.')));
			for (const allowed of [false, true]) {
				const names = allowed ? state.allowed : state.domains;
				const title = allowed ? _('Allowed domains') : _('Blocked domains');
				const input = E('input', { placeholder: _('Domain or URL'), 'aria-label': title, class: 'ew-grow' });
				const rules = [E('strong', {}, [title])];
				if (Array.isArray(names)) {
					rules.push(actions(input, button(allowed ? _('Allow') : _('Block'), () => {
						const name = hostname(input.value);
						if (!name) return report('domain');
						return allowed ? allow(name) : refresh('add', name, _('Block %s?').format(name) + '\n' + explain);
					})));
					for (const name of new Set(names)) rules.push(line(label(name), button(_('Remove'), () =>
						allowed ? refresh('unallow', name, _('Remove the exception for %s? Filters may block it again.').format(name))
							: refresh('remove', name, _('Remove all exact copies of ||%s^? Other filters may still block it.').format(name)))));
				} else rules.push(note(errors.unsupported));
				columns.appendChild(E('div', {}, rules));
			}
			body.appendChild(set.box(_('Custom rules'), null, [...custom, columns]));
			const listTitle = E('div', { class: 'ew-actions' }, [label(_('Block lists')),
				Array.isArray(state.lists) ? button(_('Refresh lists'), () => refresh('list_refresh', '', _('Download updates for all enabled block lists?')), 'u-link') : '']);
			body.appendChild(set.box(listTitle, null, listControls(state.lists, refresh)));
			const devices = [];
			if (!Array.isArray(state.clients)) devices.push(note(errors.unsupported));
			else {
				if (!state.clients.length) devices.push(note(_('Add a persistent client in AdGuard Home to control filtering for a device.')));
				else devices.push(note(_('Pausing stops filtering, Safe Search and service blocks until you resume. DNS and logging keep running.')));
				for (const client of state.clients) {
					const action = client.paused ? _('Resume') : _('Pause');
					const hint = client.paused ? _('Paused until you resume filtering.') :
						client.global ? _('Uses global settings.') : _('Uses custom settings.');
					devices.push(line(E('div', { class: 'ew-grow' }, [
						E('strong', {}, [client.name]), note(hint),
						E('details', { class: 'ew-client-zoom' }, [
							E('summary', {}, [_('Device details')]),
							note((client.ids || []).join(', ')),
							...clientBlocks(client, state.blocks)
						])
					]), !client.paused && client.ids?.some(id => id.includes('/')) ? note(_('Network range · manage in AdGuard Home')) : button(action, () => refresh(client.paused ? 'resume' : 'pause', client.name,
						client.paused ? _('Resume filtering for %s?').format(client.name) :
							_('Pause filtering, Safe Search, parental controls, safe browsing and service blocks for %s until you manually resume protection?').format(client.name)))));
				}
			}
			body.appendChild(set.box(_('Device filtering'), null, devices));
			const urls = E('textarea', { rows: 3, 'aria-label': _('DNS over HTTPS upstreams'), placeholder: 'https://dns.quad9.net/dns-query', style: 'width:100%' });
			const picker = E('select', { 'aria-label': _('DNS provider'), change: ev => { urls.value = ev.target.value; } }, [
				E('option', { value: '' }, [_('Custom provider')]), ...Object.entries(providers).map(([name, host]) => E('option', { value: `https://${host}/dns-query` }, [name]))
			]);
			body.appendChild(set.box(_('DNS over HTTPS upstreams'), null, typeof state.upstream !== 'number' ?
				[note(_('Unavailable or managed by an upstream file.'))] : [
					note(_('%d upstreams configured. Enter one HTTPS URL per line.').format(state.upstream)),
					actions(picker), urls, actions(button(_('Replace upstreams'), () => {
						const value = urls.value.trim();
						if (!value.split(/\r?\n/).every(item => publicURL(item.trim()))) return report('upstream');
						refresh('upstream', value, _('Replace all upstreams, including domain-specific routes? This can interrupt DNS.'));
					}))
				]));
			if (info?.saved || temporary) body.appendChild(access(info));
		}
		refresh();
		return root;
	},
	handleSave: null, handleSaveApply: null, handleReset: null
});
