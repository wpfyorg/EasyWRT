'use strict';
'require baseclass';
'require rpc';

const read = rpc.declare({ object: 'easywrt.activity', method: 'snapshot', reject: true });
const write = rpc.declare({ object: 'easywrt.activity', method: 'configure', params: ['source'], reject: true });
const share = (value, total) => total > 0 && Number.isFinite(value) ? Math.round(value / total * 100) + '%' : '';
return baseclass.extend({
	share,
	guardTotals(stats, adguard) {
		function metric(key, title) {
			const value = stats[key], series = stats.history?.[key];
			const peak = series?.length ? Math.max(1, ...series) : 1;
			return E('div', { class: 'ew-total ' + key }, [
				E('div', { class: 'ew-total-value' }, [
					E('strong', {}, [Number.isFinite(value) ? value.toLocaleString() : '—']),
					key !== 'queries' ? E('span', { class: value ? 'ew-rate' : null }, [share(value, stats.queries)]) : ''
				]),
				E('span', {}, [title]),
				series?.length ? E('div', { class: 'ew-spark', 'aria-hidden': 'true' }, series.map(n =>
					E('span', n ? { style: 'height:' + (n / peak * 100) + '%' } : { class: 'empty' }))) : ''
			]);
		}
		const totals = [metric('queries', _('DNS queries')), metric('blocked', adguard ? _('Blocked ads') : _('Blocked'))];
		if (adguard) totals.push(metric('threats', _('Blocked threats')), metric('adult', _('Blocked adult websites')));
		return E('div', { class: 'ew-totals' }, totals);
	},
	snapshot() { return Promise.resolve().then(read).catch(() => null); },
	configure: write,
	message(s, key) {
		if (!s) return _('DNS activity unavailable');
		if (s.error) return _('Check the local activity database');
		if (!s.enabled) return _('Set up DNS activity');
		if (s.stale || s.unavailable) return _('Check the DNS source');
		if (!s.available) return _('Starting collector…');
		if (!s.total) return s.source === 'adguard' ? _('Waiting for AdGuard Home to write queries') : _('Waiting for dnsmasq query logs');
		return key === 'apps' ? _('No recognized services yet') : _('No matching queries yet');
	}
});
