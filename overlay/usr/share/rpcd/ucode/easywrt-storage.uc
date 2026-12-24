'use strict';
import { access } from 'fs';
import { storage } from 'cortex.storage';
import { preparation } from 'cortex.prepare';
const service = '/etc/init.d/easywrt-cloud';
function select(action, args) {
	let result = storage(action, args);
	if (result.ok && result.stopped && access(service, 'x')) system([service, 'stop']);
	return result;
}
return { 'easywrt.storage': {
	usbOptions: { call: () => preparation() },
	status: { call: () => storage('status') },
	checkpoint: { call: () => storage('checkpoint') },
	save: { args: { mode: '' }, call: req => select('save', req.args.mode) },
	usbApply: { args: { token: '', id: '' }, call: req => select('usbApply', req.args) },
	attach: { args: { token: '', approved: false }, call: req => (req.args.approved === true || req.args.approved === 1) ? storage('attach', req.args.token) : { error: 'approval' } },
	disconnect: { args: { token: '' }, call: req => storage('disconnect', req.args.token) },
	download: { call: () => storage('export') }
} };
