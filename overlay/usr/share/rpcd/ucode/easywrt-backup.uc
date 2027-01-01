// SPDX-License-Identifier: GPL-2.0-only
// rpcd ucode plugin: object "easywrt.backup", on-router configuration snapshots.
'use strict';

import { list, clean_note, download, remove, restore_status, start_restore } from 'cortex.backup';

let bus;
function create(req) {
	bus ??= require('ubus').connect();
	const failure = { ok: false, error: 'sysupgrade_failed' };
	return bus?.defer('file', 'exec', {
		command: '/usr/libexec/easywrt-backup', params: [ 'create', clean_note(req.args?.note) ]
	}, (rc, res) => {
		let result;
		if (!rc && res?.code === 0) {
			try { result = json(res.stdout); } catch (e) {}
		}
		req.reply(result ?? failure);
	}) ?? failure;
}

function inspect_snapshot(req) {
	bus ??= require('ubus').connect();
	const failure = { ok: false, error: 'inspect_failed' };
	return bus?.defer('file', 'exec', {
		command: '/usr/libexec/easywrt-backup', params: [ 'inspect', req.args?.id ?? '' ]
	}, (rc, res) => {
		let result;
		if (!rc && res?.code === 0) {
			try { result = json(res.stdout); } catch (e) {}
		}
		req.reply(result ?? failure);
	}) ?? failure;
}

return { 'easywrt.backup': {
	list: {
		call: () => {
			let res = list();
			if (res?.ok === true) {
				let job = restore_status();
				if (job) res.restore = job;
			}
			return res;
		}
	},
	create: {
		args: { note: '' },
		call: create
	},
	download: {
		args: { id: '' },
		call: (req) => download(req.args ?? {})
	},
	delete: {
		args: { id: '' },
		call: (req) => remove(req.args ?? {})
	},
	inspect: {
		args: { id: '' },
		call: inspect_snapshot
	},
	restore: {
		args: { id: '' },
		call: (req) => start_restore(req.args ?? {})
	}
} };
