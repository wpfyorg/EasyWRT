#!/usr/bin/ucode
'use strict';
import { storage } from 'cortex.storage';
if (ARGV[0] != 'restore' && ARGV[0] != 'checkpoint' && ARGV[0] != 'clear' && ARGV[0] != 'seal' && ARGV[0] != 'approveReattach') exit(1);
let result = storage(ARGV[0]);
if (result.error) {
	if (ARGV[0] == 'approveReattach') warn('USB approval failed: ' + result.error + '\n');
	exit(1);
}
