#!/usr/bin/ucode
'use strict';
import * as fs from 'fs';
import { cloud } from 'cortex.cloud';
import { storage } from 'cortex.storage';
import { usage_sync, throughput_sync, backup_install_run, history_run } from 'cortex.cloud';

if (ARGV[0] == 'install-backup') {
	backup_install_run({ id: ARGV[1] });
	exit(0);
}

if (ARGV[0] == 'history') {
	if (!fs.access('/etc/easywrt-cloud/config.json')) exit(0);
	let result = history_run(ARGV[1]);
	exit(result?.ok ? 0 : 1);
}

if (ARGV[0] == 'checkin' || ARGV[0] == 'backup') {
	if (!fs.access('/etc/easywrt-cloud/config.json')) exit(0);
	let result = cloud(ARGV[0]);
	exit(result.ok ? 0 : 1);
}

// Independent of the reader: a slow HTTPS request never stalls log ingestion.
let stopping = false;
signal('TERM', () => { stopping = true; });
signal('INT', () => { stopping = true; });
if (!fs.access('/etc/easywrt-cloud/config.json')) exit(0);
while (!stopping && fs.access('/etc/easywrt-cloud/config.json')) {
	let result = storage('sync');
	if (result.ok && result.pending && !stopping) storage('sync');
	if (!stopping) usage_sync();
	if (!stopping) throughput_sync();
	if (!stopping) history_run('sync');
	for (let n = 0; n < 60 && !stopping && fs.access('/etc/easywrt-cloud/config.json'); n++) sleep(1000);
}
