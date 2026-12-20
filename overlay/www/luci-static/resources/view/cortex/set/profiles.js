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
		check(d && (d.port || '53') === '53', _('Another service already handles DNS. Keep the current setup and manage filtering in that service.'));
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
		check(u && group && String(u.network) === 'lan', _('Choose a Wi-Fi network that uses more than one band.'));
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
			_('Choose the network these rules should apply to.'));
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
		const fields = {}, keep = ['', _('Keep current settings')];
		function select(key, label, options) {
			fields[key] = E('select', { style: 'width:100%;max-width:28rem' }, options.map(([value, title]) => E('option', { value }, text(title))));
			return E('p', {}, E('label', {}, [text(label), E('br'), fields[key]]));
		}
		function section(title, hint, controls) {
			return E('details', { class: 'ew-choice' }, [
				E('summary', {}, [E('strong', {}, [title])]), E('p', {}, [hint]), ...controls
			]);
		}
		const names = { lan: _('Main network (LAN)'), guest: _('Guest network'), iot: _('Smart devices (IoT)') };
		const zones = sections('firewall','zone').filter(s => Object.hasOwn(names, s.name)).map(s => [s.name, names[s.name]]);
		const resolver = one('dhcp', 'dnsmasq');
		const groups = networks().map((g,i) => [String(i), g[0].ap.ssid]);
		const toggle = [keep, ['1', _('Turn on')], ['0', _('Turn off the EasyWRT rule')]];
		const services = [keep, ['plain', _('Standard DNS (dnsmasq)')]];
		if (sections('adguardhome', 'adguardhome').length) services.push(['adguardhome','AdGuard Home']);
		if (uci.get(fast, 'config')) {
			services.push([fast, _('Block ads (adblock-fast)')]);
			if (uci.get('dnsproxy', 'global')) services.push(['dnsproxy', _('Block ads and encrypt DNS (dnsproxy)')]);
			if (sections(https, https).length) services.push([https, _('Block ads and encrypt DNS (https-dns-proxy)')]);
		}
		const dnsHint = E('p');
		const preview = E('p', { style: 'white-space:pre-line;overflow-wrap:anywhere', role: 'status' });
		const details = E('pre', { style: 'white-space:pre-wrap;overflow-wrap:anywhere' });
		const confirm = E('input', { type: 'checkbox' });
		const button = E('button', { type: 'button', 'class': 'btn cbi-button-action' }, _('Save for review'));
		const actions = E('div', {}, [
			E('details', {}, [E('summary', {}, [_('Technical details')]), details]),
			E('p', {}, E('label', {}, [confirm, text(_(' I understand these changes may interrupt my connection.'))])), button
		]);
		const read = () => Object.fromEntries(Object.entries(fields).map(([k, el]) => [k, el.value]));
		const selected = key => fields[key].selectedOptions[0].textContent;
		function review() {
			confirm.checked = false;
			button.disabled = actions.hidden = true;
			const choice = read();
			preview.textContent = '';
			dnsHint.textContent = choice.dns === 'plain' ? _('Switching back to standard DNS can turn off ad blocking.') :
				['adguardhome', 'dnsproxy'].includes(choice.dns) ? _('Only continue if the service is already listening on 127.0.0.1:5354. Otherwise websites may stop loading.') : '';
			if (!choice.dns && !choice.redirect && !choice.rule && !choice.steer) return;
			try {
				const edits = plan(choice);
				if (!edits.length) { preview.textContent = _('These settings are already in place.'); return; }
				const summary = [];
				if (choice.dns && edits.some(e => e.config === 'dhcp' || e.config === fast)) summary.push(_('DNS service: ') + selected('dns'));
				if (choice.redirect && edits.some(e => e.id === 'easywrt_dns_redirect_' + choice.zone)) summary.push(selected('zone') + ' · ' + _('Use router DNS: ') + selected('redirect'));
				if (choice.rule && edits.some(e => e.id === 'easywrt_dns_rule_' + choice.zone)) summary.push(selected('zone') + ' · ' + _('Block private DNS on port 853: ') + selected('rule'));
				if (choice.steer && edits.some(e => e.config === 'usteer' || e.config === 'wireless')) summary.push(selected('group') + ' · ' + selected('steer'));
				preview.textContent = summary.join('\n') + '\n' + _('Nothing changes until you choose Save & Apply.');
				details.textContent = edits.map(e => e.config + ' · ' + e.id + ' · ' + e.delta.map(([k,v]) => k + ': ' + (v ?? _('remove'))).join(', ')).join('\n');
				actions.hidden = false;
			} catch (err) { preview.textContent = err.message; }
		}
		confirm.onchange = () => { button.disabled = !confirm.checked; };
		button.onclick = async () => {
			if (!confirm.checked || actions.hidden || button.disabled) return;
			button.disabled = confirm.disabled = true;
			for (const field of Object.values(fields)) field.disabled = true;
			try {
				await stage(plan(read()));
				preview.textContent = _('Changes saved for review. Choose Save & Apply to use them or Revert to cancel.');
			} catch (err) { preview.textContent = err.message + ' ' + _('Check pending changes before reloading.'); }
			actions.hidden = true;
		};
		const root = E('div', { class: 'u-set ew-profiles' }, [
			E('h2', {}, [_('DNS and Wi-Fi')]),
			E('p', {}, [_('Want to block ads or allow a website? '), E('a', { class: 'u-link', href: L.url('admin/settings/protection') }, [_('Open AdGuard Home')])]),
			section(_('Choose how the router looks up websites'), _('DNS turns website names into addresses. Keep your current service unless you’ve set up a replacement.'), [
				resolver && (resolver.port || '53') === '53' ?
					select('dns', _('DNS service'), services) :
					E('p', {}, [_('Another service handles DNS on this router. Use its settings to make changes.')]),
				dnsHint
			]),
			zones.length ? section(_('Keep devices from bypassing your DNS settings'), _('Use this only on a network that can already use the router for DNS. Some devices may lose internet access.'), [
				select('zone', _('Apply to'), [['', _('Choose a network')], ...zones]),
				select('redirect', _('Send ordinary DNS requests to the router'), toggle),
				select('rule', _('Block private DNS on port 853'), toggle),
				E('p', {}, [_('Some apps and VPNs can still use their own DNS.')]),
				E('details', {}, [E('summary', {}, [_('Which requests do these rules cover?')]),
					E('p', {}, [_('The first rule covers IPv4 on port 53. The second blocks TCP and UDP on port 853 for IPv4 and IPv6. Neither blocks DNS over HTTPS or a VPN.')])])
			]) : '',
			section(_('Help devices switch Wi-Fi bands'), _('Suggest a better band when a device moves. Each device decides whether to switch.'), groups.length && one('usteer','usteer')?.network === 'lan' ? [
				select('group', _('Wi-Fi network'), [['', _('Choose a network')], ...groups]),
				select('steer', _('When to suggest a switch'), [keep, ['normal',_('Balanced')], ['dense',_('Only with a stronger signal')]]),
				E('p', {}, [_('Devices may briefly disconnect when you apply this change.')])
			] : [E('p', {}, [_('This needs usteer and a main Wi-Fi network with the same name, password and security on two bands. '), E('a', { class: 'u-link', href: L.url('admin/settings/wifi') }, [_('Check Wi-Fi settings')])])]),
			preview, actions
		]);
		for (const field of Object.values(fields)) field.onchange = review;
		review();
		return root;
	},
	handleSave: null, handleSaveApply: null, handleReset: null
});
