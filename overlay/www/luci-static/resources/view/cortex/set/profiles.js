'use strict';
'require view';
'require ui';
'require uci';
'require cortex.set as set';

// Plan first. No UCI writes until the user reviews a complete, supported plan.
const fast = 'adblock-fast', https = 'https-dns-proxy';
const configs = [ 'dhcp', fast, 'dnsproxy', https, 'adguardhome', 'wireless', 'usteer', 'firewall' ];
const list = v => v == null ? [] : Array.isArray(v) ? v : [v];
const sections = (c, t) => uci.sections(c, t);
const one = (c, t) => sections(c, t).length === 1 ? sections(c, t)[0] : null;
const sid = s => s['.name'];
const check = (ok, message) => { if (!ok) throw new Error(message); };
const text = s => document.createTextNode(String(s));

function networks() {
	const radios = new Map(sections('wireless', 'wifi-device').map(r => [sid(r), r]));
	const groups = new Map();
	for (const ap of sections('wireless', 'wifi-iface')) {
		const r = radios.get(ap.device);
		if (!ap.ssid || ap.mode !== 'ap' || ap.disabled === '1' || !r || r.disabled === '1') continue;
		if (!groups.has(ap.ssid)) groups.set(ap.ssid, []);
		groups.get(ap.ssid).push({ ap, band: r.band });
	}
	return Array.from(groups.values()).filter(group => {
		const first = group[0].ap;
		return new Set(group.map(x => x.band)).size === group.length && group.length >= 2 &&
			group.every(({ ap, band }) => ['2g','5g','6g'].includes(band) && String(ap.network) === 'lan' &&
				['sae', 'sae-mixed', 'psk2'].includes(ap.encryption) && ap.encryption === first.encryption &&
				ap.key && ap.key === first.key && ap.ieee80211w === first.ieee80211w);
	});
}

function plan(choice) {
	const edits = [];
	function update(config, section, values, create) {
		const delta = Object.entries(values).filter(([key, v]) => JSON.stringify(section[key]) !== JSON.stringify(v));
		if (delta.length) edits.push({ config, id: sid(section), delta, create });
	}
	if (choice.dns) {
		const d = one('dhcp', 'dnsmasq'), block = uci.get(fast, 'config');
		check(d && (d.port || '53') === '53', _('Requires one dnsmasq on port 53.'));
		const managed = sections(https, https);
		const proxy = uci.get('dnsproxy', 'global');
		const agh = sections('adguardhome', 'adguardhome').length;
		const upstream = list(d.server);
		const packageOwned = choice.dns === https && upstream.every(v => managed.some(s =>
				v === '127.0.0.1#' + s.listen_port && (s.listen_addr || '127.0.0.1') === '127.0.0.1'));
		check(packageOwned || (!upstream.length ? !['1','true'].includes(d.noresolv) : upstream.every(v => /^(127\.0\.0\.1|::1)#5354$/.test(v)) && d.noresolv === '1' && (agh || proxy)),
			_('Custom, split or externally managed DNS: use the native resolver settings instead.'));
		check(!managed.length || choice.dns === https, _('Disable automatic https-dns-proxy management first.'));
		const filter = [fast, https, 'dnsproxy'].includes(choice.dns);
		if (filter) {
			check(block && block.dns === 'dnsmasq.servers' && sections(fast, 'file_url').some(s => s.enabled === '1' && s.action === 'block' && s.url),
				_('Install adblock-fast, select dnsmasq.servers and enable a block source first.'));
		}
		if (block) update(fast, block, filter ? { enabled: '1', force_dns: '0' } : { enabled: '0' });
		if (choice.dns === https) {
			const main = uci.get(https, 'config');
			check(packageOwned && main && main.dnsmasq_config_update === '*' && main.force_dns === '0' && managed.length &&
				managed.every(s => /^https:\/\//.test(s.resolver_url) && s.enabled !== '0'),
				_('Requires configured HTTPS instances, automatic dnsmasq updates (*) and package force DNS off. The package owns forwarding.'));
		} else if (choice.dns === 'dnsproxy' || choice.dns === 'adguardhome') {
			if (choice.dns === 'dnsproxy') {
				const servers = list(uci.get('dnsproxy', 'servers', 'upstream'));
				check(!agh && proxy && proxy.enabled === '1' && list(proxy.listen_port).includes('5354') && list(proxy.listen_addr).includes('127.0.0.1') && servers.length && servers.every(s => /^https:\/\//.test(s)),
					_('Requires dnsproxy with HTTPS upstreams enabled on 127.0.0.1:5354 and no AdGuard Home.'));
			} else check(agh && !proxy, _('Requires configured AdGuard Home without dnsproxy. Main DNS mode is unsupported.'));
			if (!upstream.includes('127.0.0.1#5354')) update('dhcp', d, { noresolv: '1', server: ['127.0.0.1#5354'] });
		} else if (upstream.length) update('dhcp', d, { noresolv: '0', server: undefined });
	}
	if (choice.steer) {
		const u = one('usteer', 'usteer'), group = networks()[choice.group];
		check(u && group && String(u.network) === 'lan', _('Requires one LAN usteer configuration and a matching multi-band LAN network.'));
		const ssid = group[0].ap.ssid;
		check(list(u.ssid_list).every(v => v === ssid), _('Existing usteer SSID scope differs. Review it first.'));
		for (const { ap } of group) update('wireless', ap, { ieee80211k: '1', bss_transition: '1' });
		const dense = choice.steer === 'dense';
		update('usteer', u, { enabled: '1', ssid_list: [ssid], band_steering_interval: '30000',
			band_steering_min_snr: dense ? '-50' : '-60', roam_scan_snr: dense ? '-60' : '-68',
			signal_diff_threshold: dense ? '6' : '8', roam_trigger_snr: dense ? '-67' : '-72' });
	}
	for (const kind of ['redirect', 'rule']) {
		if (!choice[kind]) continue;
		const zone = choice.zone, redirect = kind === 'redirect';
		check(['lan','guest','iot'].includes(zone) && sections('firewall', 'zone').filter(s => s.name === zone).length === 1,
			_('Choose one trusted client zone.'));
		const id = 'easywrt_dns_' + kind + '_' + zone, name = 'EasyWRT ' + zone + (redirect ? ' DNS' : ' DoT/DoQ');
		const existing = uci.get('firewall', id);
		check(!existing || (existing['.type'] === kind && existing.name === name && existing.src === zone), _('Firewall section name collision.'));
		if (existing) {
			check(redirect ? existing.src_dport === '53' && existing.dest_port === '53' && existing.target === 'DNAT' && !existing.dest_ip && !existing.dest && existing.family === 'ipv4'
				: existing.dest_port === '853' && existing.dest === '*' && existing.target === 'REJECT' && existing.family === 'any', _('Existing EasyWRT rule has been customized. Review Firewall instead.'));
			update('firewall', existing, { enabled: choice[kind] });
		}
		else if (choice[kind] === '1') {
			const port = redirect ? '53' : '853';
			check(!sections('firewall', kind).some(s => [zone,'*'].includes(s.src) && list(s.src_dport || s.dest_port).some(p => String(p).split(/\s+/).includes(port))),
				_('Existing port policy found. Review Firewall before adding another rule.'));
			update('firewall', { '.name': id }, { name, src: zone, proto: ['tcp','udp'], enabled: '1',
				...(redirect ? { family: 'ipv4', src_dport: '53', dest_port: '53', target: 'DNAT' }
					: { family: 'any', dest: '*', dest_port: '853', target: 'REJECT' }) }, kind);
		}
	}
	return edits;
}

function stage(edits) {
	for (const { config, id, delta, create } of edits) {
		const section = create ? uci.add(config, create, id) : id;
		for (const [key, value] of delta) {
			if (value === undefined) uci.unset(config, section, key);
			else uci.set(config, section, key, value);
		}
	}
	return uci.save().then(() => ui.changes.init());
}

return view.extend({
	load() { return Promise.all([set.useStyles(), ...configs.map(c => uci.load(c).catch(() => null))]); },
	render() {
		const fields = {}, keep = ['', _('Leave unchanged')];
		function select(key, label, options) {
			fields[key] = E('select', { style: 'max-width:100%' }, options.map(([value, title]) => E('option', { value }, text(title))));
			return E('p', {}, E('label', {}, [text(label), E('br'), fields[key]]));
		}
		const zones = sections('firewall','zone').filter(s => ['lan','guest','iot'].includes(s.name)).map(s => [s.name,s.name]);
		const groups = networks().map((g,i) => [String(i), g[0].ap.ssid + ' · ' + g.map(x => x.band).join(' + ')]);
		const toggle = [keep, ['1', _('Enable')], ['0', _('Disable EasyWRT rule')]];
		const preview = E('div', { style: 'white-space:pre-wrap;overflow-wrap:anywhere', role: 'status' });
		const confirm = E('input', { type: 'checkbox' });
		const button = E('button', { type: 'button', 'class': 'btn cbi-button-action' }, _('Stage changes'));
		const read = () => Object.fromEntries(Object.entries(fields).map(([k, el]) => [k, el.value]));
		function review() {
			confirm.checked = false;
			button.disabled = true;
			try {
				const edits = plan(read());
				preview.textContent = edits.map(e => e.config + ' · ' + e.delta.map(([k,v]) => k.replace(/_/g, ' ') + ': ' + (v ?? _('remove'))).join(', ')).join('\n') || _('No changes to stage.');
				button.disabled = !edits.length;
			} catch (err) { preview.textContent = err.message; }
		}
		button.onclick = async () => {
			if (!confirm.checked) return ui.addNotification(null, E('p', {}, _('Confirm the prerequisites first.')));
			button.disabled = true;
			for (const field of Object.values(fields)) field.disabled = true;
			try {
				await stage(plan(read()));
				preview.textContent = _('Review and apply or revert pending changes.');
			} catch (err) { preview.textContent = err.message + ' ' + _('Check pending changes for partial saves and reload.'); }
		};
		const root = E('div', { 'class': 'u-set' }, [
			E('h2', {}, _('Resolver profile')),
			select('dns', _('Use existing services'), [keep, ['adguardhome','AdGuard Home'], ['dnsproxy','dnsproxy + adblock-fast'], [https,'https-dns-proxy + adblock-fast'], [fast,'adblock-fast'], ['plain',_('dnsmasq only')]]),
			E('p', {}, [E('a', { class: 'u-link', href: L.url('admin/settings/protection') }, [_('Manage AdGuard Home')])]),
			E('h2', {}, _('Client DNS policy')),
			select('zone', _('Network zone'), [['',_('Select a zone')], ...zones]),
			select('redirect', _('Redirect IPv4 TCP/UDP 53 to router'), toggle), select('rule', _('Reject forwarded TCP/UDP 853 · IPv4 and IPv6'), toggle),
			E('p', {}, _('Check that this zone can reach router DNS. HTTPS traffic is unaffected.')),
			E('h2', {}, _('Band steering')),
			select('group', _('Wi-Fi network'), [['', groups.length ? _('Choose an SSID') : _('No eligible multi-band SSID')], ...groups]),
			select('steer', _('usteer preset'), [keep, ['normal',_('Balanced')], ['dense',_('Dense · stronger signal required')]]),
			E('p', {}, _('Steering changes may reconnect Wi-Fi.')),
			E('h2', {}, _('Review proposed settings')), preview,
			E('p', {}, E('label', {}, [confirm, text(_(' I’ve checked the affected networks.'))])), button
		]);
		for (const field of Object.values(fields)) field.onchange = review;
		review();
		return root;
	},
	handleSave: null, handleSaveApply: null, handleReset: null
});
