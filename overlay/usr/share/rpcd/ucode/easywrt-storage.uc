'use strict';
import { storage } from 'cortex.storage';
return { 'easywrt.storage': {
	status: { call: () => storage('status') },
	save: { args: { mode: '' }, call: req => storage('save', req.args.mode) },
	attach: { args: { token: '', approved: false }, call: req => (req.args.approved === true || req.args.approved === 1) ? storage('attach', req.args.token) : { error: 'approval' } },
	disconnect: { args: { token: '' }, call: req => storage('disconnect', req.args.token) },
	download: { call: () => storage('export') }
} };
