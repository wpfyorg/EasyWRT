'use strict';
'require view';
'require dom';
'require ui';
'require poll';
'require cortex.activity as activity';
'require cortex.recognition as recognition';
'require cortex.set as set';

const labels = { apps: _('Top Apps'), sites: _('Top Websites'), domains: _('Top Domains') };
const date = t => t ? new Date(t * 1000).toLocaleString() : '—';
const sources = { adguard: _('AdGuard Home'), dnsmasq: _('dnsmasq') };
function allowedRoutes() {
	const none = { protection: false, storage: false };
	if (typeof ui == 'undefined' || !ui.menu?.load) return Promise.resolve(none);
	return Promise.resolve(ui.menu.load()).then((tree) => {
		const node = name => [ 'admin', 'settings', name ].reduce((n, key) => n?.children?.[key], tree);
		const protection = node('protection'), storage = node('storage');
		return {
			protection: !!protection && protection.satisfied !== false,
			storage: !!storage && storage.satisfied !== false
		};
	}).catch(() => none);
}
return view.extend({
	load() { return Promise.all([set.useStyles(), activity.snapshot(), allowedRoutes()]); },
	render([, state, routes]) {
		routes = routes || { protection: false, storage: false };
		const root = E('div', { class: 'u-set u-ov ew-activity' });
		let tab = Object.keys(labels).includes(location.hash.slice(1)) ? location.hash.slice(1) : 'apps';
		let revision = 0;
		const refresh = async () => {
			const id = ++revision, next = await activity.snapshot();
			if (revision === id) { state = next; draw(); }
		};
		const configure = source => {
			const title = source === 'clear' ? _('Reset EasyWRT counts') : source === 'off' ? _('Stop and clear activity') : _('Collect from %s').format(sources[source]);
			const details = source === 'clear' ? _('Start new counters. This does not delete the original DNS log.') : source === 'off' ?
				_('Stop the collector and remove its RAM database. Your DNS resolver and its logs will not change.') :
				_('Activity includes private domain names for the whole network. Changing sources clears current counts.');
			const submit = E('button', { type: 'button', class: 'btn cbi-button-positive', click: async () => {
				submit.disabled = true;
				try {
					const reply = await activity.configure(source);
					if (!reply?.ok) throw new Error(_('Could not change the collector. Check source availability and permissions.'));
					ui.hideModal(); await refresh();
				} catch (e) { ui.addNotification(null, E('p', {}, [e.message]), 'error'); }
				finally { submit.disabled = false; }
			} }, [title]);
			ui.showModal(title, [E('p', {}, [details]), E('div', { class: 'right' }, [
				E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [_('Cancel')]), ' ', submit ])]);
		};
		const draw = () => {
			const s = state;
			if (!s) return dom.content(root, [set.box(_('DNS Activity'), 'globe', activity.message(s), [[_('Refresh'), refresh]])]);
			const rows = recognition.ranking(s, tab);
			const ok = s.available && !s.stale && !s.unavailable;
			const status = !s.enabled ? _('Off') : ok ? sources[s.source] : activity.message(s);
			const sourceInfo = [set.status(ok, status),
				E('p', {}, [s.source === 'adguard' ? _('Counts update when AdGuard Home writes its log.') : _('Enable dnsmasq query logging in DHCP and DNS. This logs addresses and domains.')]),
				E('p', {}, [_('Counts include background queries, not visits. They reset daily.')])];
			if (s.source === 'adguard' && s.updated) sourceInfo.push(E('p', {}, [_('Last log write: '), date(s.updated)]));
			if (s.dropped || s.partial) sourceInfo.push(E('p', {}, [_('Partial data: the log or 2,000-domain memory limit was reached.')]));
			const actions = [routes.storage && [_('Log Storage'), L.url('admin/settings/storage')], s.adguard && routes.protection && [_('AdGuard Home'), L.url('admin/settings/protection')],
				s.adguard && s.source !== 'adguard' && [_('Use AdGuard Home'), () => configure('adguard')],
				s.source !== 'dnsmasq' && [_('Use dnsmasq'), () => configure('dnsmasq')],
				s.enabled && [_('Reset counts'), () => configure('clear')], s.enabled && [_('Stop and clear'), () => configure('off')]];
			const content = [set.box(_('DNS Activity'), null, sourceInfo, actions)];
			if (s.enabled) {
				const cols = [[_('Name'), r => E('span', { class: 'ew-activity-name' }, [
					E('span', { class: 'ew-activity-icon', 'aria-hidden': 'true' }, [recognition.app(r.app || r.name, 18)]),
					E('span', {}, [r.name]) ])],
					[tab === 'apps' ? _('Category') : _('Service'), r => (tab === 'apps' ? r.category : r.app) || '—'],
					[_('DNS queries'), r => r.queries.toLocaleString()], [_('Share'), r => (100 * r.queries / s.total).toFixed(1) + '%']];
				const links = Object.keys(labels).filter(k => k !== tab).map(k => [labels[k], () => { tab = k; history.replaceState(null, '', '#' + k); draw(); }]);
				content.unshift(set.box(labels[tab], null, [
					E('p', {}, [ok ? _('%d queries · %d domains · since %s').format(s.total, s.unique, date(s.since)) : status]),
					E('p', {}, [tab === 'sites' ? _('Grouped by website, excluding known ads and shared services.') : tab === 'domains' ? _('All queried hostnames, including ads.') : _('Grouped by app, excluding known ads and shared services.')]),
					set.table(cols, rows, null, activity.message(s, tab)) ], [...links, [_('Refresh'), refresh]]));
			}
			dom.content(root, content);
		};
		draw(); poll.add(refresh, 20); return root;
	},
	handleSave: null, handleSaveApply: null, handleReset: null
});
