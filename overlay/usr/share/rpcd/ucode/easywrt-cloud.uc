'use strict';
import { access } from 'fs';
import { storage } from 'cortex.storage';
const service = '/etc/init.d/easywrt-cloud';
function select(action, args) {
	let result = storage(action, args);
	if (result.ok && action == 'connect') {
		if (system([service, 'start']) != 0) {
			storage('cloudDisconnect');
			return { error: 'service' };
		}
	} else if (result.ok && (result.stopped || action == 'disconnect') && access(service, 'x')) system([service, 'stop']);
	return result;
}
return { 'easywrt.cloud': {
	status: { call: () => storage('cloudStatus') },
	connect: { args: { origin: '', token: '', scope: '' }, call: req => select('connect', req.args) },
	disconnect: { call: () => select('cloudDisconnect') },
	scope: { args: { scope: '' }, call: req => storage('cloudScope', req.args.scope) },
	history: { args: { days: 0 }, call: req => storage('history', { days: req.args.days }) }
} };
