// Copyright 2022 Jo-Philipp Wich <jo@mein.io>
// Licensed to the public under the Apache License 2.0.

import { STATUS_NO_DATA, STATUS_PERMISSION_DENIED } from 'ubus';
import { readfile, writefile, mkdir, unlink, rename } from 'fs';
import { crontab_update } from 'cortex.common';

const ROLLBACK_DIR = '/etc/cortex-rollback';
const ROLLBACK_PENDING = ROLLBACK_DIR + '/pending';
const ROLLBACK_BACKUP = ROLLBACK_DIR + '/config.tar';
const ROLLBACK_CRON = '# cortex-lockout';

let last_ubus_error;

const ubus_error_map = [
	200, 'OK',
	400, 'Invalid command',
	400, 'Invalid argument',
	404, 'Method not found',
	404, 'Not found',
	204, 'No data',
	403, 'Permission denied',
	504, 'Timeout',
	500, 'Not supported',
	500, 'Unknown error',
	503, 'Connection failed',
	500, 'Out of memory',
	400, 'Parse error',
	500, 'System error',
];

function ubus_call(object, method, args) {
	ubus.error(); // clear previous error

	let res = ubus.call(object, method, args);

	last_ubus_error = ubus.error(true);

	return res ?? !last_ubus_error;
}

function ubus_state_to_http(err) {
	let code = ubus_error_map[(err << 1) + 0] ?? 200;
	let msg  = ubus_error_map[(err << 1) + 1] ?? 'OK';

	http.status(code, msg);

	if (code != 204) {
		http.prepare_content('text/plain');
		http.write(msg);
	}
}

function rollback_read() {
	const text = readfile(ROLLBACK_PENDING);

	if (type(text) != 'string') return null;
	const m = match(text, /^([0-9a-f]+) ([0-9]+)\n?$/);
	return m ? { token: m[1], deadline: +m[2] } : null;
}

function rollback_clear() {
	unlink(ROLLBACK_PENDING);
	unlink(ROLLBACK_BACKUP);
	crontab_update(null, ROLLBACK_CRON);
}

function rollback_arm(token, deadline) {
	mkdir(ROLLBACK_DIR, 0o700);
	const tmp = ROLLBACK_BACKUP + '.tmp';
	if (system(['/bin/tar', '-cf', tmp, '-C', '/', 'etc/config']) != 0) {
		unlink(tmp);
		return false;
	}
	if (!rename(tmp, ROLLBACK_BACKUP)) { unlink(tmp); return false; }
	const pending = ROLLBACK_PENDING + '.tmp';
	if (writefile(pending, sprintf('%s %d\n', token, deadline)) == null || !rename(pending, ROLLBACK_PENDING)) {
		unlink(pending);
		rollback_clear();
		return false;
	}
	if (!crontab_update('* * * * * /bin/sh /usr/share/easywrt/cortex-rollback.sh ' + ROLLBACK_CRON, ROLLBACK_CRON).ok) {
		rollback_clear();
		return false;
	}
	return true;
}

function uci_apply(rollback, persist) {
	if (rollback) {
		const timeout = +(config?.apply?.rollback ?? 90) || 0;
		const wait = max(timeout, 90);
		const token = dispatcher.randomid(16);

		if (persist && !rollback_arm(token, time() + wait)) {
			last_ubus_error = 7;
			return null;
		}

		const success = ubus_call('uci', 'apply', {
			ubus_rpc_session: ctx.authsession,
			timeout: wait,
			rollback: true
		});

		if (success) {
			ubus.call('session', 'set', {
				ubus_rpc_session: '00000000000000000000000000000000',
				values: {
					rollback: {
						token,
						session: ctx.authsession,
						timeout: time() + wait
					}
				}
			});

			return token;
		}

		if (persist) rollback_clear();
		return null;
	}
	else {
		let changes = ubus_call('uci', 'changes', { ubus_rpc_session: ctx.authsession })?.changes;

		for (let config in changes)
			if (!ubus_call('uci', 'commit', { ubus_rpc_session: ctx.authsession, config }))
				return false;

		return ubus_call('uci', 'apply', {
			ubus_rpc_session: ctx.authsession,
			rollback: false
		});
	}
}

function uci_confirm(token) {
	const data = ubus.call('session', 'get', {
		ubus_rpc_session: '00000000000000000000000000000000',
		keys: [ 'rollback' ]
	})?.values?.rollback;

	if (type(data?.token) != 'string' || type(data?.session) != 'string' ||
	    type(data?.timeout) != 'int' || data.timeout < time()) {
		const pending = rollback_read();
		if (pending && pending.token == token && time() >= pending.deadline)
			rollback_clear();
		last_ubus_error = STATUS_NO_DATA;

		return false;
	}

	if (token != data.token) {
		last_ubus_error = STATUS_PERMISSION_DENIED;

		return false;
	}

	if (!ubus_call('uci', 'confirm', { ubus_rpc_session: data.session }))
		return false;

	const pending = rollback_read();
	if (pending && pending.token == token) rollback_clear();

	ubus_call('session', 'set', {
		ubus_rpc_session: '00000000000000000000000000000000',
		values: { rollback: {} }
	});

	return true;
}


return {
	action_apply_rollback: function() {
		const token = uci_apply(true, http.formvalue('persist') == '1');

		if (token) {
			http.prepare_content('application/json; charset=UTF-8');
			http.write_json({ token });
		}
		else {
			ubus_state_to_http(last_ubus_error);
		}
	},

	action_apply_unchecked: function() {
		uci_apply(false);
		ubus_state_to_http(last_ubus_error);
	},

	action_confirm: function() {
		uci_confirm(http.formvalue('token'));
		ubus_state_to_http(last_ubus_error);
	},

	action_revert: function() {
		for (let config in ubus_call('uci', 'changes', { ubus_rpc_session: ctx.authsession })?.changes)
			if (!ubus_call('uci', 'revert', { ubus_rpc_session: ctx.authsession, config }))
				break;

		ubus_state_to_http(last_ubus_error);
	}
};
