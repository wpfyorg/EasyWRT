'use strict';
'require baseclass';
'require rpc';

const read = rpc.declare({ object: 'easywrt.activity', method: 'snapshot', reject: true });
const write = rpc.declare({ object: 'easywrt.activity', method: 'configure', params: ['source'], reject: true });
return baseclass.extend({
	snapshot() { return L.resolveDefault(read(), null); },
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
