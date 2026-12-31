'use strict';
'require view';
'require ui';
'require rpc';
'require dom';
'require cortex.set as set';
'require cortex.data as network';
'require cortex.recognition as recognition';
'require cortex.ui as cui';

const engine = rpc.declare({ object: 'easywrt.protection', method: 'engine' });
const toggle = rpc.declare({ object: 'easywrt.protection', method: 'toggle', params: ['enabled'], nobatch: true });
const pair = rpc.declare({ object: 'easywrt.protection', method: 'pair', params: ['user', 'password'], nobatch: true });
const unpair = rpc.declare({ object: 'easywrt.protection', method: 'unpair', nobatch: true });

const snapshot = rpc.declare({ object: 'easywrt.protection', method: 'snapshot', params: ['user', 'password'], nobatch: true });
const services = rpc.declare({ object: 'easywrt.protection', method: 'services', params: ['user', 'password'], nobatch: true });
const configure = rpc.declare({ object: 'easywrt.protection', method: 'configure', params: ['user', 'password', 'action', 'value'], nobatch: true });
const adguardState = rpc.declare({ object: 'easywrt.addons', method: 'adguard_service_state' });
const adguardReview = rpc.declare({ object: 'easywrt.addons', method: 'adguard_service_review', params: ['action', 'choice', 'options'] });
const adguardApply = rpc.declare({ object: 'easywrt.addons', method: 'adguard_service_apply', params: ['action', 'choice', 'options', 'confirm'] });
const adguardJobStatus = rpc.declare({ object: 'easywrt.addons', method: 'adguard_job_status', params: ['id'] });
const dependencies = rpc.declare({ object: 'easywrt', method: 'dependencies' });
const featureReview = rpc.declare({ object: 'easywrt.addons', method: 'feature_review', params: ['feature'] });
const featureApply = rpc.declare({ object: 'easywrt.addons', method: 'feature_apply', params: ['feature', 'confirm'] });
const jobStatus = rpc.declare({ object: 'easywrt.addons', method: 'job_status', params: ['id'] });
let activityModule = null;
let activityResolved = false;
let activityRouteAllowed = true;

function getLoader() {
	if (typeof L != 'undefined' && L && typeof L.require == 'function') return L;
	if (typeof window != 'undefined' && window.L && typeof window.L.require == 'function') return window.L;
	return null;
}

async function optionalActivity() {
	const L = getLoader();
	if (!L) return null;
	let pending;
	try { pending = L.require('cortex.activity'); } catch (e) { return null; }
	const mod = await Promise.resolve(pending).catch(() => null);
	return mod && typeof mod.snapshot == 'function' && typeof mod.guardTotals == 'function' &&
		typeof mod.message == 'function' && typeof mod.share == 'function' ? mod : null;
}

async function routeAllowed(path) {
	if (typeof ui == 'undefined' || !ui.menu || typeof ui.menu.load != 'function') return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false;
	} catch (e) { return false; }
}

async function resolveActivity() {
	if (activityResolved) return activityModule;
	activityResolved = true;
	activityRouteAllowed = await routeAllowed([ 'admin', 'settings', 'activity' ]);
	if (!activityRouteAllowed) return activityModule = null;
	const L = getLoader();
	if (L) {
		activityModule = await optionalActivity();
		return activityModule;
	}
	const injected = typeof dnsActivity != 'undefined' ? dnsActivity : null;
	if (injected && typeof injected.snapshot == 'function' && typeof injected.guardTotals == 'function' &&
		typeof injected.message == 'function' && typeof injected.share == 'function') {
		activityModule = injected;
		return activityModule;
	}
	return activityModule = null;
}

function activityShare(value, total) {
	if (activityModule && typeof activityModule.share == 'function') return activityModule.share(value, total);
	return total > 0 && Number.isFinite(value) ? Math.round(value / total * 100) + '%' : '';
}

function activityMessage(s, key) {
	if (activityModule && typeof activityModule.message == 'function') return activityModule.message(s, key);
	if (!activityModule) return _('DNS Activity is not installed.');
	if (!s) return _('DNS activity unavailable');
	if (s.error) return _('Check the local activity database');
	if (!s.enabled) return _('Set up DNS activity');
	if (s.stale || s.unavailable) return _('Check the DNS source');
	if (!s.available) return _('Starting collector…');
	if (!s.total) return s.source === 'adguard' ? _('Waiting for AdGuard Home to write queries') : _('Waiting for dnsmasq query logs');
	return key === 'apps' ? _('No recognized services yet') : _('No matching queries yet');
}

function activityTotals(stats, adguard) {
	if (activityModule && typeof activityModule.guardTotals == 'function') return activityModule.guardTotals(stats, adguard);
	function metric(key, title) {
		const value = stats[key], series = stats.history?.[key];
		const peak = series?.length ? Math.max(1, ...series) : 1;
		return E('div', { class: 'ew-total ' + key }, [
			E('div', { class: 'ew-total-value' }, [
				E('strong', {}, [Number.isFinite(value) ? value.toLocaleString() : '—']),
				key !== 'queries' ? E('span', { class: value ? 'ew-rate' : null }, [activityShare(value, stats.queries)]) : ''
			]),
			E('span', {}, [title]),
			series?.length ? E('div', { class: 'ew-spark', 'aria-hidden': 'true' }, series.map(n =>
				E('span', n ? { style: 'height:' + (n / peak * 100) + '%' } : { class: 'empty' }))) : ''
		]);
	}
	const totals = [metric('queries', _('DNS queries')), metric('blocked', adguard ? _('Blocked ads') : _('Blocked'))];
	if (adguard) totals.push(metric('threats', _('Blocked threats')), metric('adult', _('Blocked adult websites')));
	return E('div', { class: 'ew-totals' }, totals);
}

const POLL_MS = 800;
const POLL_MAX = 225;
let readOnly = false;
const providers = {
	Cloudflare: 'cloudflare-dns.com', 'Cloudflare Security': 'security.cloudflare-dns.com',
	Google: 'dns.google', Quad9: 'dns.quad9.net', AdGuard: 'dns.adguard-dns.com',
	'AdGuard Family': 'family.adguard-dns.com', Mullvad: 'dns.mullvad.net',
	'Mullvad Adblock': 'adblock.dns.mullvad.net', DNS4EU: 'protective.joindns4.eu',
	OpenDNS: 'doh.opendns.com', Wikimedia: 'wikimedia-dns.org', AliDNS: 'dns.alidns.com',
	'Tencent DNSPod': 'doh.pub'
};
const serviceGroups = {
	ai: _('AI'), cdn: _('Content delivery'), dating: _('Dating'), gambling: _('Gambling'), gaming: _('Gaming'),
	hosting: _('Hosting'), messenger: _('Messaging'), privacy: _('Privacy'), shopping: _('Shopping'),
	social_network: _('Social networks'), software: _('Software'), streaming: _('Streaming')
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
	rejected: _('AdGuard Home rejected the request. Check its settings, then try again.'),
	response: _('AdGuard Home sent an unexpected reply. Refresh before retrying.'),
	unsupported: _('This option is not available here. Use AdGuard Home directly.'),
	domain: _('Enter a domain or an HTTP(S) URL, not an IP address or a filter expression.'),
	duplicate: _('That entry already exists.'), missing: _('Entry no longer exists. Refresh this page.'),
	managed: _('Parental controls manages this entry. Change its DNS filter level there.'),
	paused: _('Filtering is paused for this device. Resume it before changing blocked services.'),
	service: _('AdGuard Home no longer offers one of these services. Refresh this page, then try again.'),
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
const text = v => typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
const textList = v => Array.isArray(v) ? v.map(text).filter(Boolean) : [];
const RELOAD_HINT = _('Run /etc/init.d/rpcd reload in a router terminal, or restart the router, then refresh this page.');
function reloadFailed(error, reason, job) {
	return error === 'reload_failed' || job?.reloaded === false || job?.result?.reloaded === false ||
		/rpcd|reload/i.test(text(reason) || '');
}
const button = (title, click, cls = 'btn', keep = false, ic = '') => {
	if (readOnly && !keep) return '';
	const mark = ic ? icon(ic) : '';
	return E('button', { type: 'button', class: cls, click }, [ ...(mark ? [ mark ] : []), title ]);
};
const actions = (...items) => E('div', { class: 'ew-actions' }, items.filter(Boolean));
const line = (...items) => E('div', { class: 'ew-setting' }, items);
const icon = (name) => (typeof network.icon === 'function' ? network.icon(name) : '');
const note = text => E('p', { class: 'ew-guard-note' }, [text]);
const label = text => E('span', { class: 'ew-grow' }, [text]);

async function routeWritable(path) {
	if (typeof ui == 'undefined' || !ui.menu || typeof ui.menu.load != 'function') return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false && node.readonly !== true;
	} catch (_) { return false; }
}

function jobOf(raw) {
	return raw && typeof raw === 'object' && raw.job && typeof raw.job === 'object' ? raw.job : raw;
}

function jobProgress(job) {
	const steps = Array.isArray(job?.steps) ? job.steps : [];
	const active = steps.find(s => s && s.status === 'running') || steps.find(s => s && s.status === 'pending');
	return active ? text(active.text) || text(active.detail) : '';
}

function jobFailure(job) {
	const steps = Array.isArray(job?.steps) ? job.steps : [];
	const failed = steps.find(s => s && (s.status === 'failed' || s.ok === false));
	const blockers = Array.isArray(job?.blockers) ? job.blockers.map(text).filter(Boolean) : [];
	let reason = text(job?.reason) || blockers[0] || text(failed?.detail) || text(job?.error) ||
		_('The router did not finish this change.');
	const partial = job?.partial === true || job?.result?.partial === true;
	if (partial && !/^Only part/i.test(reason)) reason = _('Only part of the change was applied. ') + reason;
	return reason;
}

async function followJob(id, onProgress, poll = adguardJobStatus) {
	let pollFailures = 0;
	for (let i = 0; i < POLL_MAX; i++) {
		let raw;
		try {
			raw = await poll(id);
			pollFailures = 0;
		}
		catch (e) {
			if (pollFailures < 2) {
				pollFailures++;
				await new Promise(resolve => window.setTimeout(resolve, POLL_MS));
				continue;
			}
			return { done: true, ok: false, error: 'progress',
				reason: _('Could not check whether the change finished. Refresh this page before trying again.') };
		}
		const job = jobOf(raw);
		if (!job || typeof job !== 'object' || (!text(job.id) && job.done !== true))
			return { done: true, ok: false, error: 'not_found',
				reason: _('The router could not find this change. Refresh this page to check the result.') };
		if (job.error === 'not_found' || job.error === 'invalid_id')
			return { ...job, done: true, ok: false };
		if (onProgress) onProgress(job);
		if (job.done === true) return job;
		await new Promise(resolve => window.setTimeout(resolve, POLL_MS));
	}
	return { done: true, ok: false, error: 'timeout',
		reason: _('The change is still running. Refresh this page to check the result.') };
}
function listControls(lists, refresh) {
	if (!Array.isArray(lists)) return [note(errors.unsupported)];
	const name = E('input', { placeholder: _('List name'), 'aria-label': _('List name'), maxlength: 128 });
	const url = E('input', { type: 'url', placeholder: _('Public HTTPS URL'), 'aria-label': _('Public HTTPS URL'), autocomplete: 'off', class: 'ew-grow' });
	const error = E('p', { role: 'alert' });
	const rows = [note(_('Use a public HTTPS address without credentials or query strings. To change an address, add a new list.'))];
	if (!readOnly) rows.push(E('div', { class: 'ew-actions ew-list-add' }, [name, url, button(_('Add list'), () => {
		if (!name.value.trim() || !publicURL(url.value.trim())) {
			error.textContent = _('Enter a list name and a public HTTPS URL.');
			return;
		}
		return refresh('list_add', JSON.stringify({ name: name.value.trim(), url: url.value.trim(), enabled: true }),
			_('Add and enable %s?').format(name.value.trim()) + '\n' + url.value.trim());
	})]), error);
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
				button(_('Cancel'), () => ui.hideModal(), 'btn', true),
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
			typeof list.enabled === 'boolean' ? (list.enabled ? _('Active') : _('Inactive')) : _('Unavailable'),
			E('div', { class: 'ew-list-links' }, [
				button(_('Rename'), rename, 'u-link'),
				button(toggle, () => save('list_set', toggle + ' ' + list.name + '?', list.name, !list.enabled), 'u-link'),
				button(_('Remove'), () => save('list_remove', _('Remove %s from block lists?').format(list.name)), 'u-link u-bad', false, 'trash-2')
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
				device ? cui.client(device, 20, null, current) : cui.icon('monitor-smartphone');
			const percent = activityShare(row.bytes ?? row.queries, total);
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
	/* the router itself asking AdGuard Home */
	const topClients = state?.topClients?.filter(c => c.name !== '::1' && !/^127\./.test(c.name));
	const caption = stats.history?.queries?.length === 24 ? _('AdGuard Home statistics · last 24 hours') :
		state?.stats ? _('AdGuard Home statistics') : current ? source : _('Statistics unavailable');
	return [
		activityTotals(stats, !!state), note(caption),
		E('div', { class: 'ew-protection-grid' }, [
			set.box(_('Top apps'), null, ranking(current?.apps, _('Queries · %s').format(source), activityMessage(activity, 'apps'), current?.total, true)),
			set.box(_('Top devices'), null, !topClients?.length && traffic.length ?
				ranking(traffic, _('Traffic · online devices'), '', traffic.reduce((sum, item) => sum + item.bytes, 0)) :
				ranking(topClients, _('Queries · AdGuard Home'), topClients ? _('No client queries yet.') :
					_('No per-device query counts available.'), state?.stats?.queries))
		]),
		note(_('DNS requests are not visits or time spent online.'))
	];
}

const banipStatuses = {
	active: _('Active'), paused: _('Paused'), stopped: _('Stopped'),
	disabled: _('Disabled'), processing: _('Updating'), error: _('Error'),
	unavailable: _('Unavailable')
};
function banipStatusLabel(status) {
	if (typeof status !== 'string' || !status) return _('Unavailable');
	return banipStatuses[status] || (status.charAt(0).toUpperCase() + status.slice(1));
}
function banipBox(banip, allowed) {
	if (!banip || banip.installed !== true) return '';
	const luciHref = typeof L !== 'undefined' && L && typeof L.url === 'function'
		? L.url('admin/services/banip') : '/cgi-bin/luci/admin/services/banip';
	const title = allowed && banip.luci === true
		? E('div', { class: 'ew-actions' }, [label(_('banIP')), E('a', { class: 'u-link', href: luciHref }, [_('Open in LuCI')])])
		: _('banIP');
	if (banip.available !== true || banip.status === 'unavailable') {
		return set.box(title, null, [
			line(E('div', { class: 'ew-grow' }, [E('strong', {}, [_('Status')])]), _('Unavailable')),
			note(_('banIP is installed, but its runtime status is unavailable. Start or reload banIP, then refresh.'))
		]);
	}
	const entries = Number.isFinite(banip.entries) ? banip.entries.toLocaleString() : _('Unavailable');
	const feeds = Array.isArray(banip.feeds) ? banip.feeds : null;
	const localLists = Array.isArray(banip.local_lists) ? banip.local_lists : [];
	let feedCount = _('Unavailable'), feedHint = '';
	if (feeds) {
		feedCount = String(feeds.length);
		if (feeds.length) {
			feedHint = feeds.join(', ');
			if (localLists.length) feedHint += ' · ' + _('local: %s').format(localLists.join(', '));
		} else if (localLists.length) {
			feedHint = _('Local lists only: %s').format(localLists.join(', '));
		} else {
			feedHint = _('No external feeds active.');
		}
	}
	const lr = banip.last_run && typeof banip.last_run === 'object' ? banip.last_run : null;
	const lastRun = lr ? [text(lr.at), text(lr.mode), text(lr.duration)].filter(Boolean).join(' · ') : '';
	return set.box(title, null, [
		line(E('div', { class: 'ew-grow' }, [E('strong', {}, [_('Status')])]), banipStatusLabel(banip.status)),
		line(E('div', { class: 'ew-grow' }, [
			E('strong', {}, [_('Loaded entries')]),
			note(_('Loaded entries in banIP sets, not blocked connections.'))
		]), entries),
		line(E('div', { class: 'ew-grow' }, [
			E('strong', {}, [_('Active feeds')]),
			feedHint ? note(feedHint) : ''
		].filter(Boolean)), feedCount),
		line(E('div', { class: 'ew-grow' }, [E('strong', {}, [_('Last run')])]), lastRun || _('Unavailable'))
	]);
}

async function readPanel(args) {
	const [info, service, deps] = await Promise.all([
		engine().catch(() => null),
		adguardState().catch(() => null),
		(typeof dependencies === 'function' ? dependencies() : Promise.resolve(null)).catch(() => null)
	]);
	const state = readOnly ? null :
		!info?.profile || (info.profile === 'adguardhome' && info.running !== false) ?
			await snapshot(...args).catch(() => null) : null;
	if (typeof state?.protection !== 'boolean' && !lightweight.includes(info?.profile))
		return [state, info, null, null, service, deps];
	const dns = await resolveActivity();
	const [activity, devices] = await Promise.all([
		dns ? Promise.resolve().then(() => dns.snapshot()).catch(() => null) : Promise.resolve(null),
		network.load(true).catch(() => null)
	]);
	return [state, info, activity, devices?.clients, service, deps];
}

return view.extend({
	async load() {
		await set.useStyles();
		await resolveActivity();
	},
	render() {
		readOnly = false;
		const root = E('div', { class: 'u-set ew-protection' });
		const header = E('div', { class: 'ew-protection-head' }, [E('h2', {}, [_('AdGuard Home')])]);
		const body = E('div'), message = E('p', { role: 'status' });
		const user = E('input', { placeholder: _('Username'), autocomplete: 'off' });
		const password = E('input', { type: 'password', placeholder: _('Password'), autocomplete: 'off' });
		let busy = false, expanded = false, temporary = null;
		const featureState = {};
		const report = code => { message.textContent = errors[code] || _('Cannot connect. Check permissions.'); };
		async function refresh(action, value, question, operation) {
			if (busy || (question && !window.confirm(question))) return;
			busy = header.inert = body.inert = true;
			message.textContent = action ? _('Applying changes…') : _('Checking AdGuard Home…');
			const args = operation === pair ? [user.value, password.value] : temporary || ['', ''];
			try {
				if ((operation === pair || args[0] || args[1]) && !window.isSecureContext) {
					message.textContent = _('Open this page over HTTPS or a local SSH tunnel to sign in.');
					return;
				}
				if (action) {
					const result = operation ? await operation(...args) : await configure(...args, action, value);
					if (!result?.ok) return report(result?.error);
				}
				if (operation === pair) {
					temporary = null;
					user.value = password.value = '';
				}
				draw(...await readPanel(temporary || ['', '']));
			} catch (_) { report(); }
			finally { busy = header.inert = body.inert = false; }
		}
		for (const node of [header, message, body]) root.appendChild(node);
		async function editServices(client, protection) {
			if (busy || readOnly) return;
			busy = header.inert = body.inert = true;
			message.textContent = _('Loading services…');
			const result = await services(...(temporary || ['', ''])).catch(() => null);
			busy = header.inert = body.inert = false;
			if (!Array.isArray(result?.services)) return report(result?.error);
			message.textContent = '';
			const chosen = new Set(result.services.map(s => s.id).filter(id => client.services?.includes(id)));
			const groups = new Map();
			for (const service of result.services) {
				const box = E('input', { type: 'checkbox', style: 'width:16px;min-width:16px;flex:0 0 16px;margin:0', checked: chosen.has(service.id) ? '' : null,
					change: ev => ev.target.checked ? chosen.add(service.id) : chosen.delete(service.id) });
				const title = serviceGroups[service.group] || _('Other');
				if (!groups.has(title)) groups.set(title, []);
				groups.get(title).push({ name: service.name, node: E('label', { style: 'display:flex;align-items:center;gap:8px;padding:4px 0' }, [box, service.name]) });
			}
			const sections = [...groups].map(([title, items]) => ({ items,
				node: E('fieldset', { style: 'border:0;margin:0 0 12px;padding:0' }, [groups.size > 1 ? E('legend', {}, [title]) : '', ...items.map(i => i.node)]) }));
			const none = E('p', { style: sections.length ? 'display:none' : 'display:block' }, [sections.length ? _('No matching services.') : _('No services available.')]);
			const show = (node, visible, display = 'block') => { node.style.display = visible ? display : 'none'; };
			const search = E('input', { type: 'search', placeholder: _('Search services'), 'aria-label': _('Search services'), input: () => {
				const query = search.value.trim().toLowerCase();
				let found = false;
				for (const section of sections) {
					let any = false;
					for (const item of section.items) {
						const match = item.name.toLowerCase().includes(query);
						show(item.node, match, 'flex');
						any ||= match;
					}
					show(section.node, any);
					found ||= any;
				}
				show(none, !found);
			} });
			const custom = E('div', {}, [note(_('This replaces the global list for this device. Leave everything clear to block no services.')), search,
				E('div', { style: 'max-height:40vh;overflow:auto;margin:12px 0' }, [none, ...sections.map(s => s.node)])]);
			const incomplete = !sections.length || client.services?.some(id => !chosen.has(id));
			if (sections.length && incomplete) custom.appendChild(note(_('Some blocked services are missing. Reload the list before saving.')));
			const save = button(_('Save'), () => {
				const global = mode.value === 'global';
				ui.hideModal();
				return refresh('client_services', JSON.stringify(global ? { name: client.name, global } :
					{ name: client.name, global, services: [...chosen] }));
			}, 'btn primary');
			const updateMode = () => {
				show(custom, mode.value === 'custom');
				save.disabled = mode.value === 'custom' && incomplete;
			};
			const mode = E('select', { 'aria-label': _('Service list'), change: updateMode }, [
				E('option', { value: 'global' }, [_('Use the global list')]), E('option', { value: 'custom' }, [_('Choose for this device')])
			]);
			mode.value = client.globalServices ? 'global' : 'custom';
			updateMode();
			ui.showModal(_('Blocked services for %s').format(client.name), [
				note(_('DNS-based service blocking (AdGuard Home). Apps that use a VPN, encrypted DNS or fixed IP addresses can bypass it.')),
				protection ? '' : note(_('AdGuard Home protection is off, so nothing is blocked until you turn it on.')),
				mode, custom,
				E('div', { class: 'button-row' }, [
					button(_('Cancel'), () => ui.hideModal(), 'btn', true),
					save
				])
			], 'ew-guard-modal');
		}
		async function reviewService(action, choice, options) {
			try { return await adguardReview(action, choice, options || {}); }
			catch (_) { return null; }
		}
		function reviewFailure(review) {
			const blockers = Array.isArray(review?.blockers) ? review.blockers.map(text) : [];
			if (blockers.includes('fallback_points_to_adguard'))
				return _('DNS still points to AdGuard Home, so a fallback resolver cannot be verified. Change DNS away from AdGuard Home before removing it.');
			if (blockers.includes('fallback_unverified'))
				return _('The fallback DNS resolver could not be verified. Check that DNS resolves, then try again.');
			return text(review?.reason) || blockers.find(b => b && !/^[a-z_]+$/.test(b)) || blockers[0] ||
				_('The router did not allow this change. Refresh and check the service, then try again.');
		}
		async function serviceFlow(action, choice, options, title, paragraphs, confirmLabel, busyText, opts = {}) {
			if (busy || readOnly) return;
			const baseOptions = options || {};
			busy = header.inert = body.inert = true;
			message.textContent = _('Checking what will change…');
			let review = await reviewService(action, choice, baseOptions);
			busy = header.inert = body.inert = false;
			let applyOptions = baseOptions;
			let modalTitle = title, modalParagraphs = paragraphs, modalConfirm = confirmLabel;
			if ((!review || review.ok === false || review.can_apply !== true) &&
				opts.allowFallback && baseOptions.fallback !== true) {
				const fallbackOptions = { ...baseOptions, fallback: true };
				busy = header.inert = body.inert = true;
				const fallbackReview = await reviewService(action, choice, fallbackOptions);
				busy = header.inert = body.inert = false;
				if (fallbackReview && fallbackReview.ok !== false && fallbackReview.can_apply === true) {
					review = fallbackReview;
					applyOptions = fallbackOptions;
					modalTitle = opts.fallbackTitle || _('Use fallback DNS?');
					modalParagraphs = [
						_('This imported setup has no known previous DNS configuration. Continue with a verified fallback DNS resolver so clients can still resolve names.'),
						...paragraphs
					];
					modalConfirm = opts.fallbackConfirm || confirmLabel;
				} else {
					message.textContent = reviewFailure(fallbackReview || review);
					return;
				}
			} else if (!review || review.ok === false || review.can_apply !== true) {
				message.textContent = reviewFailure(review);
				return;
			}
			const extras = [];
			if (Array.isArray(review.warnings) && review.warnings.length)
				extras.push(note(review.warnings.map(text).filter(Boolean).join(' ')));
			if (Array.isArray(review.steps) && review.steps.length) {
				const steps = review.steps.map(s => text(s?.detail)).filter(Boolean);
				if (steps.length) extras.push(note(steps.join(' ')));
			}
			ui.showModal(modalTitle, [
				...modalParagraphs.map(note),
				...extras,
				E('div', { class: 'button-row' }, [
					button(_('Cancel'), () => ui.hideModal(), 'btn', true),
					button(modalConfirm, () => { ui.hideModal(); return applyService(action, choice, applyOptions, busyText, opts.success); }, 'btn primary')
				])
			], 'ew-guard-modal');
		}
		async function applyService(action, choice, options, busyText, successText) {
			if (busy || readOnly) return;
			busy = header.inert = body.inert = true;
			message.textContent = busyText || _('Applying changes…');
			let failure = null, succeeded = false;
			try {
				const res = await adguardApply(action, choice, options || {}, true);
				if (!res || res.ok !== true) {
					failure = text(res?.reason) || text(res?.error) || _('The router did not apply this change.');
				} else if (res.accepted === true) {
					const job = res.job && typeof res.job === 'object' ? res.job : null;
					if (!job || !text(job.id)) {
						failure = _('The router accepted the change but did not return a job to follow. Refresh this page to check the result.');
					} else {
						const final = await followJob(job.id, j => {
							const progress = jobProgress(j);
							if (progress) message.textContent = progress;
						});
						if (!final || final.done !== true)
							failure = _('Could not check whether the change finished. Refresh this page before trying again.');
						else if (final.ok !== true || final.result?.applied === false)
							failure = jobFailure(final);
						else succeeded = true;
					}
				} else succeeded = true;
			} catch (e) {
				failure = _('Could not apply this change. Check the router connection and try again.');
			}
			if (succeeded) { temporary = null; user.value = password.value = ''; }
			try { draw(...await readPanel(temporary || ['', ''])); } catch (_) {}
			busy = header.inert = body.inert = false;
			if (failure) message.textContent = failure;
			else if (succeeded) message.textContent = successText || _('Change applied.');
		}
		function ownershipOf(info, service) {
			const mode = service && service.ok !== false ? service.ownership?.mode : null;
			if (mode) return mode;
			const fallback = info?.ownership?.mode;
			if (fallback) return fallback;
			return info?.installed ? 'external' : 'none';
		}
		function savedLogin(info, service) {
			return !!(info?.saved || info?.status?.saved || service?.detected?.saved_account ||
				service?.account?.saved || service?.detected?.account?.saved);
		}
		function savedManaged(info, service) {
			return !!(info?.managed || info?.status?.managed || service?.account?.managed ||
				service?.detected?.account?.managed);
		}
		function dnsActive(info, service) {
			return info?.ownership?.dns_owned === true || service?.ownership?.dns_owned === true ||
				service?.dns_owned === true;
		}
		function configPresent(info, service) {
			return !!(service?.config === true || service?.detected?.config === true ||
				info?.config === true || info?.status?.config === true);
		}
		function installedOf(info, service) {
			if (service?.ok !== false && typeof service?.installed === 'boolean') return service.installed === true;
			if (info?.installed === true) return true;
			if (info?.profile && info.profile !== 'none') return true;
			return service?.ok !== false && (configPresent(info, service) || service?.detected?.present === true);
		}
		function needsManagedSetup(info, service) {
			return info?.setup === true || !(service?.ok !== false && service?.ready === true && service?.setup !== true);
		}
		function canImport(info, service) {
			if (service?.ok === false) return false;
			if (service) {
				if (service.installed === false && !configPresent(info, service) &&
					service.detected?.present !== true) return false;
				return service.installed === true || configPresent(info, service) ||
					service.detected?.present === true || info?.installed !== false;
			}
			return info?.installed !== false;
		}
		function importRows(info, service, primary = true) {
			if (!canImport(info, service)) return [];
			return [
				note(_('EasyWRT will back up the existing AdGuard Home configuration and manage it from this router. Existing accounts, settings and DNS stay unchanged.')),
				button(_('Import and manage'), () => serviceFlow('import', 'import', {}, _('Import and manage AdGuard Home?'), [
					_('EasyWRT records that it manages this existing AdGuard Home service. It keeps the existing configuration and accounts and does not change DNS.')
				], _('Import and manage'), _('Importing AdGuard Home…'), { success: _('AdGuard Home is now managed by EasyWRT.') }), primary ? 'btn primary' : 'btn')
			];
		}
		function reinstallButton() {
			return button(_('Reinstall AdGuard Home'), () => serviceFlow('reinstall', 'reinstall', {}, _('Reinstall AdGuard Home?'), [
				_('EasyWRT reinstalls the AdGuard Home package, keeps the retained settings and history, creates a new EasyWRT login and routes DNS through it again.')
			], _('Reinstall'), _('Reinstalling AdGuard Home…'), { success: _('AdGuard Home reinstalled.') }), 'btn primary');
		}
		function snapshotsOf(service) {
			const out = [];
			const add = (raw) => {
				if (typeof raw === 'string' && raw && !out.some(s => s.id === raw))
					out.push({ id: raw, label: raw });
				else if (raw && typeof raw === 'object' && typeof raw.id === 'string' && raw.id &&
					!out.some(s => s.id === raw.id)) {
					const created = raw.created ? ' · ' + new Date(raw.created * 1000).toLocaleString() : '';
					out.push({ id: raw.id, label: (text(raw.label) || raw.id) + created });
				}
			};
			if (Array.isArray(service?.snapshots)) for (const item of service.snapshots) add(item);
			if (service?.transaction && typeof service.transaction.snapshot === 'string')
				add({ id: service.transaction.snapshot, label: _('Latest backup') });
			return out;
		}
		function account() {
			if (readOnly) return '';
			return set.box(_('Connect only'), null, window.isSecureContext ? [
				note(_('Sign in once for this page, or save the login on the router. Connect only leaves the service unmanaged.')),
				E('label', {}, [_('Username'), user]), E('label', {}, [_('Password'), password]),
				actions(button(_('Sign in once'), () => {
					if (!user.value || !password.value) return report('credentials');
					temporary = [user.value, password.value];
					return refresh();
				}, 'btn', true), button(_('Save login on router'), () => refresh('pair', '', _('Save this AdGuard Home login on the router?'), pair)))
			] : [note(_('Open EasyWRT over HTTPS or a local SSH tunnel to enter a password.'))]);
		}
		function ownershipBox(info, service) {
			if (readOnly) return '';
			const mode = ownershipOf(info, service);
			const saved = savedLogin(info, service);
			const managedAccount = savedManaged(info, service);
			const activeDns = dnsActive(info, service);
			const recovery = activeDns || managedAccount;
			const rows = [];
			if (mode === 'managed') {
				const origin = service?.ownership?.origin || info?.ownership?.origin || null;
				rows.push(note(_('EasyWRT manages this AdGuard Home service.')));
				if (info?.setup === true || needsManagedSetup(info, service)) {
					rows.push(actions(button(_('Set up EasyWRT access'), () => serviceFlow('setup', 'managed', {}, _('Set up EasyWRT access?'), [
						_('This creates a separate EasyWRT administrator, starts AdGuard Home if needed and routes DNS through it.')
					], _('Set up'), _('Setting up AdGuard Home…'), { success: _('AdGuard Home setup finished.') }), 'btn primary')));
				}
				const snaps = snapshotsOf(service);
				if (snaps.length) {
					const select = E('select', { 'aria-label': _('Configuration snapshot') },
						snaps.map(s => E('option', { value: s.id }, [s.label])));
					select.value = snaps[0].id;
					rows.push(line(label(_('Restore configuration')), select, button(_('Restore'), () => {
						const id = select.value || snaps[0].id;
						if (!id) return;
						return serviceFlow('restore', null, { snapshot: id }, _('Restore configuration?'), [
							_('This restores the saved AdGuard Home configuration files. AdGuard Home may restart.')
						], _('Restore'), _('Restoring configuration…'), { success: _('Configuration restored.') });
					})));
				}
				const removeText = origin === 'import'
					? _('This restores DNS if EasyWRT changed it, removes the EasyWRT account and login, and releases management. The existing AdGuard Home service, settings and history stay installed.')
					: _('This restores DNS, removes the EasyWRT account and login, and removes the AdGuard Home package while keeping settings and history.');
				const controls = [button(_('Remove AdGuard Home'), () => serviceFlow('remove', null, {}, _('Remove AdGuard Home?'), [removeText], _('Remove'), _('Removing AdGuard Home…'), {
					allowFallback: true,
					fallbackTitle: _('Use fallback DNS and remove?'),
					fallbackConfirm: _('Use fallback and remove'),
					success: _('AdGuard Home removal finished.')
				}))];
				if (origin === 'new')
					controls.push(button(_('Purge data'), () => serviceFlow('purge', null, { confirm_purge: true }, _('Purge AdGuard Home data?'), [
						_('This removes AdGuard Home and permanently deletes settings and history installed by EasyWRT. Imported services are not purged. This cannot be undone.')
					], _('Purge data'), _('Purging AdGuard Home data…'), {
						success: _('AdGuard Home data purged.')
					})));
				rows.push(actions(...controls));
				return set.box(_('EasyWRT access'), null, rows);
			}
			if (mode === 'connected') {
				if (recovery) {
					rows.push(note(_('EasyWRT is connected to AdGuard Home without managing the service, but DNS or an EasyWRT-created account still depends on it. Disconnecting here could leave DNS pointing to AdGuard Home.')));
					const importControls = importRows(info, service);
					if (importControls.length) {
						rows.push(...importControls);
						rows.push(note(_('After importing, Remove AdGuard Home restores or verifies DNS before releasing the service.')));
					} else rows.push(note(_('The service lifecycle is unavailable. Refresh and check the service before changing this connection.')));
				} else {
					rows.push(note(_('EasyWRT is connected to AdGuard Home without managing the service.')));
					rows.push(actions(button(_('Disconnect EasyWRT'), () => serviceFlow('disconnect', null, {}, _('Disconnect EasyWRT?'), [
						_('This removes the saved EasyWRT login and connection. The existing AdGuard Home service, accounts and DNS stay unchanged.')
					], _('Disconnect'), _('Disconnecting EasyWRT…'), { success: _('Disconnected from AdGuard Home.') }))));
				}
				return set.box(_('EasyWRT access'), null, rows);
			}
			if (saved) {
				rows.push(note(managedAccount
					? _('A saved EasyWRT login exists on this router, but it is not proof that EasyWRT owns the service. DNS or the EasyWRT-created account may still depend on AdGuard Home.')
					: _('A saved AdGuard Home login exists on this router, but EasyWRT does not manage the service.')));
				if (recovery) {
					const importControls = importRows(info, service);
					if (importControls.length) {
						rows.push(...importControls);
						rows.push(note(_('After importing, Remove AdGuard Home restores or verifies DNS and removes the EasyWRT-created account without deleting the existing service.')));
					} else rows.push(note(_('The service lifecycle is unavailable. Refresh and check the service before changing this connection.')));
				} else {
					const controls = [];
					if (service?.installed !== false)
						controls.push(button(_('Connect without managing'), () => serviceFlow('connect', 'connect', {}, _('Connect without managing?'), [
							_('This records the connection only. The service, configuration, accounts and DNS stay unchanged.')
						], _('Connect'), _('Connecting to AdGuard Home…'), { success: _('Connected without managing the service.') }), 'btn primary'));
					controls.push(button(_('Forget saved login'), () => serviceFlow('disconnect', null, {}, _('Forget saved login?'), [
						_('This removes the saved login from this router. Your AdGuard Home account stays unchanged.')
					], _('Forget login'), _('Forgetting saved login…'), { success: _('Saved login removed.') })));
					rows.push(actions(...controls));
				}
				return set.box(_('EasyWRT access'), null, rows);
			}
			if (temporary) return set.box(_('EasyWRT access'), null, [
				note(_('Signed in for this page only.')),
				actions(button(_('Save login on router'), () => refresh('pair', '', _('Save this AdGuard Home login on the router?'), pair)),
					button(_('Clear login'), () => { temporary = null; user.value = password.value = ''; return refresh(); }, 'btn', true))
			]);
			if (recovery) {
				const importControls = importRows(info, service);
				if (importControls.length) return set.box(_('EasyWRT access'), null, importControls);
			}
			return '';
		}
		function connect(info, service) {
			const managed = ownershipOf(info, service) === 'managed';
			const managedSetup = managed && needsManagedSetup(info, service);
			const importControls = managed ? [] : importRows(info, service);
			const primary = managed ? set.box(_('EasyWRT access'), null, managedSetup ? [
				note(_('This AdGuard Home service is managed by EasyWRT. Set up EasyWRT access to sign in and route DNS through it.')),
				button(_('Set up EasyWRT access'), () => serviceFlow('setup', 'managed', {}, _('Set up EasyWRT access?'), [
					_('This creates a separate EasyWRT administrator, starts AdGuard Home if needed and routes DNS through it.')
				], _('Set up'), _('Setting up AdGuard Home…'), { success: _('AdGuard Home setup finished.') }), 'btn primary')
			] : [
				note(_('EasyWRT manages this AdGuard Home service. Sign in below to reconnect.')),
				button(_('Refresh'), () => refresh(), 'btn', true)
			]) : (importControls.length ? set.box(_('Import and manage'), null, importControls) : null);
			const boxes = [primary, account()].filter(Boolean);
			return [
				E('h2', {}, [managed && !managedSetup ? _('Reconnect to AdGuard Home') : _('Connect AdGuard Home')]),
				note(managed && !managedSetup ? _('EasyWRT manages this AdGuard Home service. Sign in to reconnect.') :
					_('AdGuard Home is running on this router, but EasyWRT isn’t connected to it. Choose how EasyWRT should sign in.')),
				E('div', { class: 'ew-protection-grid' }, boxes),
				note(_('Your OpenWrt password and AdGuard Home password are separate.'))
			];
		}
		function featurePackages(raw, fallback) {
			const list = [];
			if (Array.isArray(raw?.missing)) list.push(...raw.missing);
			if (Array.isArray(raw?.packages)) list.push(...raw.packages);
			const names = list.map(p => typeof p === 'string' ? text(p)
				: text(p?.name || p?.package || p?.id)).filter(Boolean);
			const unique = [...new Set(names)];
			return unique.length ? unique : (Array.isArray(fallback) ? fallback.map(text).filter(Boolean) : []);
		}

		function featureReason(raw, fallback) {
			const blockers = Array.isArray(raw?.blockers) ? raw.blockers.map(text).filter(Boolean) : [];
			const reason = text(raw?.reason) || blockers[0] || text(raw?.error) || fallback;
			return [reason, ...blockers.filter(b => b !== reason)].filter(Boolean).join(' ');
		}

		async function reviewFeatureInstall(feature, fallbackPackages) {
			if (busy || readOnly) return;
			busy = header.inert = body.inert = true;
			message.textContent = _('Checking what packages are needed…');
			let raw = null;
			const missing = typeof featureReview !== 'function';
			let failed = false;
			if (!missing) {
				try { raw = await featureReview(feature); } catch (_) { failed = true; }
			}
			busy = header.inert = body.inert = false;
			if (missing || failed || !raw || typeof raw !== 'object') {
				const reason = missing ? _('Installing packages from this page is not available on this router.')
					: failed ? _('Could not check the required packages. Check the router connection and try again.')
					: _('Could not check the required packages. Try again.');
				featureState[feature] = missing ? { blocked: true, reason } : { error: reason };
				let panel = null;
				try { panel = await readPanel(temporary || ['', '']); } catch (_) {}
				if (panel) draw(...panel);
				return;
			}
			if (raw.ok === false || raw.can_apply !== true) {
				const blockers = Array.isArray(raw.blockers) ? raw.blockers.map(text).filter(Boolean) : [];
				featureState[feature] = { blocked: true,
					reason: text(raw.reason) || blockers[0] || _('The router did not allow installing these packages right now.'),
					blockers: blockers.filter(b => b !== text(raw.reason)) };
				let panel = null;
				try { panel = await readPanel(temporary || ['', '']); } catch (_) {}
				if (panel) draw(...panel);
				return;
			}
			const packages = featurePackages(raw, fallbackPackages);
			const warnings = Array.isArray(raw.warnings) ? raw.warnings.map(text).filter(Boolean) : [];
			const steps = Array.isArray(raw.steps) ? raw.steps.map(s => text(s?.detail)).filter(Boolean) : [];
			ui.showModal(_('Install required packages?'), [
				note(packages.length ? _('Only these packages will be installed: %s.').format(packages.join(', '))
					: _('Only the missing packages will be installed.')),
				note(_('No settings or services will be changed.')),
				...warnings.map(w => note(w)),
				...(steps.length ? [note(steps.join(' '))] : []),
				E('div', { class: 'button-row' }, [
					button(_('Cancel'), () => ui.hideModal(), 'btn', true),
					button(_('Install packages'), () => { ui.hideModal(); return applyFeatureInstall(feature); }, 'btn primary')
				])
			], 'ew-guard-modal');
		}

		async function applyFeatureInstall(feature) {
			if (busy || readOnly) return;
			busy = header.inert = body.inert = true;
			message.textContent = _('Installing packages…');
			featureState[feature] = {};
			let failure = null, succeeded = false, reloadNeeded = false;
			try {
				const res = await featureApply(feature, true);
				if (!res || res.ok !== true) {
					failure = featureReason(res, _('The router did not install these packages.'));
					if (reloadFailed(res?.error, failure, res)) reloadNeeded = true;
				} else if (res.accepted === true) {
					const job = res.job && typeof res.job === 'object' ? res.job : null;
					if (!job || !text(job.id)) {
						failure = _('The router accepted the change but did not return a job to follow. Refresh this page to check the result.');
					} else {
						const final = await followJob(text(job.id), j => {
							const progress = jobProgress(j);
							if (progress) message.textContent = progress;
						}, jobStatus);
						if (!final || final.done !== true)
							failure = _('Could not check whether the change finished. Refresh this page before trying again.');
						else if (final.ok !== true || final.result?.applied === false) {
							failure = jobFailure(final);
							if (reloadFailed(final.error, failure, final)) reloadNeeded = true;
						} else {
							succeeded = true;
							if (reloadFailed(null, null, final)) reloadNeeded = true;
						}
					}
				} else if (res.applied === true) {
					succeeded = true;
				} else {
					failure = _('The router did not confirm that the packages were installed.');
				}
			} catch (_) {
				failure = _('Could not install these packages. Check the router connection and try again.');
			}
			let panel = null;
			try { panel = await readPanel(temporary || ['', '']); } catch (_) {}
			const freshMissing = feature === 'protection' ? textList(panel?.[5]?.missing?.protection)
				: feature === 'protection_pairing' ? textList(panel?.[5]?.missing?.protection_pairing) : [];
			const engineDependency = feature === 'protection' &&
				(panel?.[1]?.error === 'dependency' || (Array.isArray(panel?.[1]?.missing) && panel[1].missing.length > 0));
			if (succeeded && freshMissing.length) {
				failure = _('Install finished, but these packages are still missing: %s.').format(freshMissing.join(', '));
				succeeded = false;
				reloadNeeded = true;
			}
			if (engineDependency) reloadNeeded = true;
			if (failure) featureState[feature] = { error: failure, reload: reloadNeeded };
			else if (reloadNeeded) featureState[feature] = { reload: true };
			else delete featureState[feature];
			if (panel) draw(...panel);
			busy = header.inert = body.inert = false;
			if (failure) message.textContent = reloadNeeded ? failure + ' ' + RELOAD_HINT : failure;
			else if (reloadNeeded) message.textContent = _('Required packages installed.') + ' ' + RELOAD_HINT;
			else message.textContent = _('Required packages installed.');
		}

		function featureRequirementRows(feature, packages, explanation) {
			const st = featureState[feature] || {};
			const rows = [note(explanation)];
			if (packages.length) rows.push(note(_('Missing packages: %s.').format(packages.join(', '))));
			if (st.blocked) {
				const reason = [text(st.reason), ...(Array.isArray(st.blockers) ? st.blockers : [])].filter(Boolean).join(' ');
				rows.push(note(reason || _('Installing these packages is not available right now.')));
				rows.push(note(_('Use Settings > Software (Advanced (LuCI) → System → Software) or the standard package manager to install these packages, then refresh.')));
			} else if (st.error) {
				rows.push(note(st.error));
				rows.push(note(_('Use Settings > Software (Advanced (LuCI) → System → Software) or the standard package manager to install these packages, then refresh.')));
			}
			if (st.reload) rows.push(note(RELOAD_HINT));
			if (readOnly) {
				rows.push(note(_('Read-only access. Install missing packages under Advanced (LuCI) → System → Software, then refresh.')));
			} else if (!st.blocked) {
				rows.push(actions(E('button', { type: 'button', class: 'btn primary', 'data-feature-action': 'install', 'data-feature': feature,
					click: () => reviewFeatureInstall(feature, packages) }, [_('Install required packages')])));
			}
			return rows;
		}

		function dependencyBox(packages) {
			const rows = featureRequirementRows('protection', packages,
				_('EasyWRT can’t control AdGuard Home because required router packages are missing.'));
			rows.push(note(_('This is a missing router package, not an AdGuard Home login or service problem.')));
			return set.box(_('AdGuard Home needs router packages'), null, rows);
		}

		function pairingBox(packages, info, service, mode, retained) {
			const relevant = packages.length && (
				info?.installed === true || info?.profile === 'adguardhome' || retained || mode === 'managed' ||
				service?.installed === true || service?.detected?.config === true
			);
			if (!relevant) return '';
			const rows = featureRequirementRows('protection_pairing', packages,
				_('Saving the router sign-in from EasyWRT needs these router helper packages. AdGuard Home and connect-only sign-in work without them.'));
			return set.box(_('Router sign-in helper packages'), null, rows);
		}

		function drawContent(state, info, usage, clients, service, deps) {
			message.textContent = readOnly ? _('Read-only access. Changing protection settings requires administrator write access.') : '';
			const fast = lightweight.includes(info?.profile);
			const title = fast ? (info.profile === 'adblock-fast' ? _('Ad blocking (adblock-fast)') : info.profile + ' + adblock-fast') : _('AdGuard Home');
			const enabled = fast ? info.enabled : state?.protection;
			const quick = [E('h2', {}, [title])];
			if (typeof enabled === 'boolean' && (!fast || info.available)) {
				const action = enabled ? _('Turn off') : _('Turn on');
				quick.push(enabled ? _('On') : _('Off'), button(action, () =>
					refresh('protection', enabled ? 'off' : 'on', fast && enabled ?
						_('Pause blocking until resumed, lists refresh, or the router restarts?') : action + ' ' + title + '?',
						fast ? () => toggle(!enabled) : null)));
			} else if (fast) quick.push(note(_('Ad blocking unavailable.')));
			quick.push(button(_('Refresh'), () => refresh(), 'btn', true));
			dom.content(header, quick);
			if (fast) return dom.content(body, overview(null, usage, clients));
			const mode = ownershipOf(info, service);
			const missing = info?.profile === 'none' && info.installed === false && !installedOf(info, service);
			const retained = missing && configPresent(info, service);
			const depsMissing = deps && typeof deps === 'object' && deps.missing && typeof deps.missing === 'object' ? deps.missing : {};
			const protectionMissing = [...new Set([...textList(info?.missing), ...textList(depsMissing.protection)])];
			const pairingMissing = textList(depsMissing.protection_pairing);
			const dependencyError = info?.error === 'dependency' || (Array.isArray(info?.missing) && info.missing.length > 0);
			const pairing = pairingBox(pairingMissing, info, service, mode, retained);
			if (dependencyError || protectionMissing.length) {
				return dom.content(body, [dependencyBox(protectionMissing), ownershipBox(info, service), pairing].filter(Boolean));
			}
			if (missing && mode !== 'managed' && mode !== 'connected') {
				if (retained) {
					const rows = [note(_('Your previous AdGuard Home settings and history are kept on this router.')), reinstallButton()];
					rows.push(...importRows(info, service, false));
					return dom.content(body, [set.box(_('AdGuard Home isn’t installed'), null, rows), pairing].filter(Boolean));
				}
				return dom.content(body, [set.box(_('Block ads and trackers on this network'), null, [
					note(_('AdGuard Home filters DNS requests for devices that use it. Install it on this router, then finish setup in your browser.')),
					button(_('Install AdGuard Home'), () => serviceFlow('install', 'managed', {}, _('Install AdGuard Home?'), [
						_('This installs AdGuard Home and its dependencies, sets up EasyWRT access and routes DNS through it.')
					], _('Install'), _('Installing AdGuard Home…'), { success: _('AdGuard Home installed.') }), 'btn primary'),
					note(_('You’ll choose how to route DNS after setup.'))
				]), pairing].filter(Boolean));
			}
			if (missing) {
				return dom.content(body, [set.box(_('AdGuard Home isn’t installed'), null, [
					note(_('The AdGuard Home service or package is missing.')),
					ownershipBox(info, service)
				]), pairing].filter(Boolean));
			}
			if (info?.running === false) return dom.content(body, [set.box(_('AdGuard Home is stopped'), null, [
				note(_('Start it under Advanced (LuCI) → System → Startup, then refresh.')),
				ownershipBox(info, service)
			]), pairing].filter(Boolean));
			if (state?.error === 'setup') {
				const rows = [note(_('Create your administrator account in the setup wizard, then return here and refresh.'))];
				const host = window.location.hostname;
				if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) && /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
					rows.push(E('a', { class: 'btn primary', href: 'http://' + host + ':3000/install.html', target: '_blank', rel: 'noopener noreferrer' }, [_('Open AdGuard Home setup')]),
						note(_('Setup uses unencrypted HTTP. Only continue on a trusted home network.')));
				} else rows.push(note(_('On your home network, open the router’s address on port 3000 to finish setup.')));
				return dom.content(body, [set.box(_('Finish setting up AdGuard Home'), null, rows), pairing].filter(Boolean));
			}
			if (!readOnly && state?.error === 'auth' && !savedLogin(info, service) && mode !== 'connected' &&
				(canImport(info, service) || info?.installed !== false)) {
				if (temporary) { temporary = null; password.value = ''; report('auth'); }
				return dom.content(body, [...connect(info, service), pairing].filter(Boolean));
			}
			if (typeof enabled !== 'boolean') {
				if (readOnly && !state) {
					const rows = [note(_('Read-only access. Protection details are only available to administrators with write access.'))];
					if (info?.running === false) rows.push(note(_('AdGuard Home is stopped.')));
					else if (info?.profile === 'adguardhome' || info?.installed === true) rows.push(note(_('AdGuard Home is running.')));
					return dom.content(body, [set.box(_('AdGuard Home'), null, rows), ownershipBox(info, service), pairing].filter(Boolean));
				}
				const rejected = state?.error === 'auth';
				const heading = rejected ? _('Saved login no longer works') : _('Can’t connect to AdGuard Home');
				const hint = rejected ? _('Check the account in AdGuard Home before reconnecting.') :
					errors[state?.error] || _('Check the service and your permissions, then refresh.');
				return dom.content(body, [set.box(heading, null, [note(hint)]), ownershipBox(info, service), pairing].filter(Boolean));
			}
			dom.content(body, overview(state, usage, clients));
			const own = ownershipBox(info, service);
			if (own) body.appendChild(own);
			if (pairing) body.appendChild(pairing);
			const controls = [
				['filtering', _('Ad blocking'), _('Use filter lists and custom rules.'), 'shield'],
				['search', _('Safe Search'), _('Use existing search engine selections.'), 'search'],
				['logging', _('Query log'), _('Records private DNS activity.'), 'scroll-text']
			].map(([key, title, hint, glyph]) => {
				const on = state[key], action = on ? _('Disable') : _('Enable');
				return line(E('div', { class: 'ew-grow' }, [E('strong', {}, [icon(glyph), title]), note(hint)]),
					typeof on !== 'boolean' ? note(_('Unavailable')) : set.status(on, on ? _('On') : _('Off')),
					typeof on !== 'boolean' ? '' : button(action, () => refresh(key, on ? 'off' : 'on', `${action} ${title}?\n${hint}`)));
			});
			body.appendChild(set.box(_('Protection'), 'shield', [note(_('Changes take effect immediately.')), ...controls]));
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
					}, 'btn', true)]);
				}
				showBlocks();
				activity.push(note(_('Expand a block to see the matching filter and rule.')), entries);
			}
			body.appendChild(set.box(_('Recent blocks'), 'ban', activity));

			const explain = _('Rules cover the domain and its subdomains, not individual pages. Advanced rules are hidden.');
			const columns = E('div', { class: 'ew-protection-grid' });
			const custom = [note(explain)];
			if (!state.protection || !state.filtering) custom.push(note(_('Enable both DNS protection and ad blocking for rules to apply.')));
			for (const allowed of [false, true]) {
				const names = allowed ? state.allowed : state.domains;
				const title = allowed ? _('Allowed domains') : _('Blocked domains');
				const input = E('input', { placeholder: _('Domain or URL'), 'aria-label': title, class: 'ew-grow' });
				const rules = [E('strong', {}, [icon(allowed ? 'circle-check' : 'ban'), title])];
				if (Array.isArray(names)) {
					rules.push(actions(input, button(allowed ? _('Allow') : _('Block'), () => {
						const name = hostname(input.value);
						if (!name) return report('domain');
						return allowed ? allow(name) : refresh('add', name, _('Block %s?').format(name) + '\n' + explain);
					})));
					for (const name of new Set(names)) rules.push(line(label(name), button(_('Remove'), () =>
						allowed ? refresh('unallow', name, _('Remove the exception for %s? Filters may block it again.').format(name))
							: refresh('remove', name, _('Remove all exact copies of ||%s^? Other filters may still block it.').format(name)), 'btn u-bad', false, 'trash-2')));
				} else rules.push(note(errors.unsupported));
				columns.appendChild(E('div', {}, rules));
			}
			body.appendChild(set.box(_('Custom rules'), 'list-checks', [...custom, columns]));
			const listTitle = E('div', { class: 'ew-actions' }, [label(_('Block lists')),
				Array.isArray(state.lists) ? button(_('Refresh lists'), () => refresh('list_refresh', '', _('Download updates for all enabled block lists?')), 'u-link') : '']);
			body.appendChild(set.box(listTitle, 'list', listControls(state.lists, refresh)));
			const devices = [];
			if (!Array.isArray(state.clients)) devices.push(note(errors.unsupported));
			else {
				if (!state.clients.length) devices.push(note(_('Add a persistent client in AdGuard Home to control filtering for a device.')));
				else devices.push(note(_('Pausing stops filtering, Safe Search and service blocks until you resume. DNS and logging keep running.')), note(_('Only devices saved as clients in AdGuard Home are listed.')));
				for (const client of state.clients) {
					const action = client.paused ? _('Resume') : _('Pause');
					const range = client.ids?.some(id => id.includes('/'));
					const managed = client.name.startsWith('easywrt-parental:');
					const editable = !managed && !client.paused && !range && typeof client.globalServices === 'boolean';
					const hint = client.paused ? _('Paused until you resume filtering. Blocked services can’t be changed while paused.') :
						[client.global ? _('Uses global settings.') : _('Uses custom settings.'),
							client.globalServices === false ? _('Blocked services: %d.').format((client.services || []).length) : ''].filter(Boolean).join(' ');
					devices.push(line(E('div', { class: 'ew-grow' }, [
						E('strong', {}, [icon('monitor-smartphone'), client.name]), note(hint),
						E('details', {}, [
							E('summary', {}, [_('Device details')]),
							note((client.ids || []).join(', ')),
							...clientBlocks(client, state.blocks)
						])
					]), client.paused ? E('span', { class: 'u-chip warn' }, [icon('pause'), _('Paused')]) : '', editable ? button(_('Blocked services'), () => editServices(client, state.protection)) : '', managed ? note(_('Managed by Parental controls')) : !client.paused && range ? note(_('Network range · manage in AdGuard Home')) : button(action, () => refresh(client.paused ? 'resume' : 'pause', client.name,
						client.paused ? _('Resume filtering for %s?').format(client.name) :
							_('Pause filtering, Safe Search, parental controls, safe browsing and service blocks for %s until you manually resume protection?').format(client.name)))));
				}
			}
			body.appendChild(set.box(_('Device filtering'), 'monitor-smartphone', devices));
			const urls = E('textarea', { rows: 3, 'aria-label': _('DNS over HTTPS upstreams'), placeholder: 'https://dns.quad9.net/dns-query', style: 'width:100%' });
			const picker = E('select', { 'aria-label': _('DNS provider'), change: ev => { urls.value = ev.target.value; } }, [
				E('option', { value: '' }, [_('Custom provider')]), ...Object.entries(providers).map(([name, host]) => E('option', { value: `https://${host}/dns-query` }, [name]))
			]);
			body.appendChild(set.box(_('DNS over HTTPS upstreams'), 'globe', typeof state.upstream !== 'number' ?
				[note(_('Unavailable or managed by an upstream file.'))] : [
					note(_('%d upstreams configured. Enter one HTTPS URL per line.').format(state.upstream)),
					actions(picker), urls, actions(button(_('Replace upstreams'), () => {
						const value = urls.value.trim();
						if (!value.split(/\r?\n/).every(item => publicURL(item.trim()))) return report('upstream');
						refresh('upstream', value, _('Replace all upstreams, including domain-specific routes? This can interrupt DNS.'));
					}))
				]));
		}
		let banipAllowed = false;
		function draw(state, info, usage, clients, service, deps) {
			drawContent(state, info, usage, clients, service, deps);
			const banip = banipBox(info?.banip, banipAllowed);
			if (banip) body.appendChild(banip);
		}
		Promise.all([
			routeWritable([ 'admin', 'settings', 'protection' ]),
			routeAllowed([ 'admin', 'services', 'banip' ])
		]).then(([w, allowed]) => {
			banipAllowed = allowed;
			if (!w) readOnly = true;
			return refresh();
		}).catch(() => refresh());
		return root;
	},
	handleSave: null, handleSaveApply: null, handleReset: null
});
