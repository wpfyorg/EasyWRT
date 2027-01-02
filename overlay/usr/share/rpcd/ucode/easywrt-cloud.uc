'use strict';
import { access } from 'fs';
import { cloud } from 'cortex.cloud';
import { storage } from 'cortex.storage';
import { usage_extra } from 'cortex.cloud';
const service = '/etc/init.d/easywrt-cloud';
function select(action, args) {
	let result = storage(action, args);
	if (result.ok && action == 'connect') {
		let enabled = system([service, 'enabled']) == 0;
		let ready = enabled || system([service, 'enable']) == 0;
		if (!ready || system([service, 'start']) != 0) {
			if (ready && !enabled) system([service, 'disable']);
			let rollback = storage('cloudDisconnect');
			if (!rollback.ok) cloud('disconnect');
			return rollback.ok ? { error: 'service' } : rollback;
		}
	} else if (result.ok && action == 'cloudDisconnect' && access(service, 'x')) {
		let stopped = system([service, 'stop']) == 0;
		if (system([service, 'disable']) != 0 || !stopped) return { error: 'service_stop' };
	}
	return result;
}
/* each read is a request to the cloud; the router uploads at the configured interval */
let usage_cache;
function usage_value(fetch) {
	if (fetch && (!usage_cache || time() - usage_cache.at >= 300 || time() < usage_cache.at))
		usage_cache = { at: time(), value: usage_extra() };
	return usage_cache ? usage_cache.value : { error: 'not_ready' };
}
let bus;
function session_bus(sid) {
	if (type(sid) != 'string' || !length(sid))
		return false;
	try {
		bus ??= require('ubus').connect();
		if (!bus)
			return false;
	} catch (e) {
		return false;
	}
	return bus;
}
function usage(req) {
	let sid = req?.args?.ubus_rpc_session;
	let b = session_bus(sid);
	if (!b)
		return usage_value(false);
	return b.defer('session', 'access', {
		ubus_rpc_session: sid, scope: 'access-group', object: 'luci-app-cortex', function: 'read'
	}, (rc, got) => {
		let admin = rc == 0 && type(got) == 'object' && got.access === true;
		req.reply(usage_value(admin));
	});
}
function summary() {
	const info = storage('cloudStatus');
	if (!info || info.error) return info && info.error ? { error: info.error } : {
		configured: false, provider: 'cloudflare', interval: 30, active: false, lastUpload: null, lastError: false
	};
	return {
		configured: !!info.configured,
		provider: info.provider == 'turso' || info.provider == 'easywrt' ? info.provider : 'cloudflare',
		interval: info.interval,
		active: !!info.active,
		lastUpload: +info.lastUpload || null,
		lastError: !!info.lastError
	};
}
function pairPoll() {
	let result = cloud('pair_poll');
	if (result.ok && result.status == 'ok') {
		let saved = storage('cloudPaired');
		if (!saved.ok || (access(service, 'x') && system([service, 'start']) != 0)) {
			if (!storage('cloudDisconnect').ok) cloud('disconnect');
			return { error: 'service' };
		}
		if (saved.orphan) result.orphan = true;
	}
	return result;
}
return { 'easywrt.cloud': {
	status: { call: () => storage('cloudStatus') },
	summary: { call: summary },
	connect: { args: { provider: 'cloudflare', origin: '', url: '', token: '', interval: 30, scope: '' }, call: req => select('connect', req.args) },
	disconnect: { call: () => select('cloudDisconnect') },
	scope: { args: { scope: '' }, call: req => storage('cloudScope', req.args.scope) },
	interval: { args: { interval: 0 }, call: req => storage('cloudInterval', req.args) },
	history: { args: { days: 0 }, call: req => storage('history', { days: req.args.days }) },
	usage: { call: usage },
	pair_start: { call: () => cloud('pair_start') },
	pair_poll: { call: () => pairPoll() },
	options: {
		args: { checkin: true, dns: true, devices: true, backups: true },
		call: req => {
			let a = req.args ?? {};
			if (type(a) == 'object') {
				let out = {};
				for (let k in keys(a)) if (k != 'ubus_rpc_session') out[k] = a[k];
				a = out;
			}
			return cloud('options', a);
		}
	},
	backup_hour: {
		args: { hour: 0 },
		call: req => {
			let a = req.args ?? {};
			if (type(a) == 'object') {
				let out = {};
				for (let k in keys(a)) if (k != 'ubus_rpc_session') out[k] = a[k];
				a = out;
			}
			return cloud('backup_hour', a);
		}
	},
	set_passphrase: { args: { passphrase: '' }, call: req => cloud('set_passphrase', req.args) },
	backup_now: { call: () => cloud('backup_now') },
	backups: { call: () => cloud('backups') },
	backup_install: { call: () => cloud('backup_install') },
	backup_install_status: { call: () => cloud('backup_install_status') },
	restore: { args: { id: 0 }, call: req => cloud('restore', req.args) },
	history_status: { call: () => cloud('history_status') },
	history_settings: { args: { enabled: false, days: 0 }, call: req => cloud('history_settings', req.args) },
	history_delete: { call: () => cloud('history_delete') },
	history_restore: { call: () => cloud('history_restore') }
} };
