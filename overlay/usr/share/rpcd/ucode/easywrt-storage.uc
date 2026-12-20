'use strict';
import { storage } from 'cortex.storage';
import { preparation } from 'cortex.prepare';
const service = '/etc/init.d/easywrt-cloud';
function select(action, args) {
	let result = storage(action, args);
	if (result.ok && action == 'connect') {
		if (system([service, 'start']) != 0) {
			storage('cloudDisconnect');
			return { error: 'service' };
		}
	} else if (result.ok && result.stopped) system([service, 'stop']);
	return result;
}
return { 'easywrt.storage': {
	cloudStatus: { call: () => storage('cloudStatus') },
	cloudScope: { args: { scope: '' }, call: req => storage('cloudScope', req.args.scope) },
	connect: { args: { origin: '', token: '', scope: '' }, call: req => select('connect', req.args) },
	cloudDisconnect: { call: () => select('cloudDisconnect') },
	history: { args: { days: 0 }, call: req => storage('history', { days: req.args.days }) },
	usbOptions: { call: () => preparation() },
	status: { call: () => storage('status') },
	checkpoint: { call: () => storage('checkpoint') },
	save: { args: { mode: '' }, call: req => select('save', req.args.mode) },
	usbApply: { args: { token: '', id: '' }, call: req => select('usbApply', req.args) },
	attach: { args: { token: '', approved: false }, call: req => (req.args.approved === true || req.args.approved === 1) ? storage('attach', req.args.token) : { error: 'approval' } },
	disconnect: { args: { token: '' }, call: req => storage('disconnect', req.args.token) },
	download: { call: () => storage('export') }
} };
