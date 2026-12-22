#!/usr/bin/ucode
'use strict';

import * as upd from 'cortex.update';
import * as fs from 'fs';

let cmd = ARGV[0] ?? '';

if (cmd == 'version') {
	let a = ARGV[1], b = ARGV[2];
	print(sprintf('%J\n', { a: upd.parse_version(a), b: upd.parse_version(b), cmp: upd.cmp_version(a, b), newer: upd.is_newer(a, b) }));
}
else if (cmd == 'validate') {
	let raw = null;
	try { raw = json(fs.readfile('/dev/stdin') ?? ''); } catch (e) {}
	print(sprintf('%J\n', upd.validate_metadata(raw)));
}
else if (cmd == 'notes') {
	let text = fs.readfile('/dev/stdin') ?? '';
	let p = upd.parse_notes(text, ARGV[1] == '-' ? null : ARGV[1], ARGV[2] == '-' ? null : ARGV[2], ARGV[3] == '1');
	print(sprintf('%J\n', p));
}
else if (cmd == 'config') {
	print(sprintf('%J\n', upd.config()));
}
else if (cmd == 'view') {
	print(sprintf('%J\n', upd.view(upd.config())));
}
else if (cmd == 'check') {
	print(sprintf('%J\n', upd.run_check(upd.config())));
}
else if (cmd == 'check-state') {
	print(sprintf('%J\n', upd.read_state(upd.config())));
}
else {
	exit(2);
}
