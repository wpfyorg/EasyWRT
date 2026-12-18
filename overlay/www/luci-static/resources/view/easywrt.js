'use strict';
'require view';
'require rpc';
'require poll';

const board = rpc.declare({ object: 'system', method: 'board', reject: true });
const info = rpc.declare({ object: 'system', method: 'info', reject: true });
const interfaces = rpc.declare({ object: 'network.interface', method: 'dump', reject: true });
const radios = rpc.declare({ object: 'luci-rpc', method: 'getWirelessDevices', reject: true });

function label(value, style = '') {
	return E('span', { class: style }, document.createTextNode(String(value ?? '—')));
}

function state(up) {
	if (typeof up !== 'boolean') return label(_('Unknown'));
	return label(up ? _('Up') : _('Down'), 'ew-state ' + (up ? 'ew-up' : 'ew-down'));
}

function row(name, value, detail) {
	return E('div', { class: 'ew-row' }, [
		E('div', {}, [label(name, 'ew-name'), detail ? label(detail, 'ew-detail') : '']), value
	]);
}

function card(title, rows, empty) {
	return E('section', { class: 'ew-card' }, [
		label(title, 'ew-title'), ...(rows.length ? rows : [label(empty, 'ew-detail')])
	]);
}

function memory(mem) {
	const available = mem?.available ?? mem?.free;
	if (!(mem?.total > 0 && available >= 0 && available <= mem.total))
		return row(_('Memory'), label(_('Unavailable')));
	const percent = Math.round(100 * (1 - available / mem.total));
	return E('div', {}, [
		row(_('Memory'), label(percent + '%', 'ew-number'),
			'%.1f / %.1f MiB'.format((mem.total - available) / 1048576, mem.total / 1048576)),
		E('div', { class: 'ew-track' }, E('div', { style: 'width:' + percent + '%' }))
	]);
}

function networkRows(dump) {
	return (dump?.interface || []).filter(net => net.interface !== 'loopback').map(net => {
		const addresses = [...(net['ipv4-address'] || []), ...(net['ipv6-address'] || [])];
		const route = net.route?.some(r => r.mask === 0 && !r.table);
		return row(net.interface, state(net.up), [route && _('Default route'), net.proto,
			...addresses.map(a => a.address + '/' + a.mask)].filter(Boolean).join(' · '));
	});
}

function wifiRows(devices) {
	return Object.entries(devices || {}).map(([name, radio]) => {
		const nets = radio.interfaces || [];
		const channel = nets.find(n => n.iwinfo?.channel)?.iwinfo.channel;
		const names = nets.map(n => n.config?.ssid || n.config?.mesh_id || n.ifname).filter(Boolean);
		return row(names.join(', ') || name, state(radio.up), [names.length && name,
			radio.config?.band, channel && _('Channel %d').format(channel)].filter(Boolean).join(' · '));
	});
}

function dashboard([device, system, dump, wireless]) {
	const load = system?.load?.map(n => (n / 65536).toFixed(2)).join('  /  ');
	const available = system?.uptime != null;
	return [
		E('div', { class: 'ew-heading' }, [label(_('Dashboard'), 'ew-title'),
			label(available ? _('Updated %s').format(new Date().toLocaleTimeString()) : _('System status unavailable'), 'ew-detail')]),
		E('div', { class: 'ew-grid' }, [
			card(_('Router'), [
				row(device?.hostname, label(available ? '%t'.format(system.uptime) : '—'), _('Uptime')),
				row(_('Model'), label(device?.model)),
				row(_('Firmware'), label(device?.release?.description))
			]),
			card(_('Resources'), [memory(system?.memory),
				row(_('Load average'), label(load), _('1 / 5 / 15 minutes')),
				row(_('Kernel'), label(device?.kernel))]),
			card(_('Network'), networkRows(dump), dump?.interface ? _('No interfaces') : _('Unavailable')),
			card(_('Wi-Fi'), wifiRows(wireless), wireless ? _('No radios') : _('Unavailable'))
		])
	];
}

return view.extend({
	render() {
		const root = E('div', { class: 'ew-dashboard' }, label(_('Loading…')));
		poll.add(() => Promise.all([board, info, interfaces, radios].map(call =>
			L.resolveDefault(call(), null))).then(data => {
			root.replaceChildren(...dashboard(data));
		}), 5);
		return E('div', {}, [E('link', { rel: 'stylesheet', href: L.media('dashboard.css') }), root]);
	},
	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
