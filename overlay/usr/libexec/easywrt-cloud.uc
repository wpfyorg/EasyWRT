#!/usr/bin/ucode
'use strict';
import * as fs from 'fs';
import { storage } from 'cortex.storage';

// Independent of the reader: a slow HTTPS request never stalls log ingestion.
let stopping = false;
signal('TERM', () => { stopping = true; });
signal('INT', () => { stopping = true; });
if (!fs.access('/etc/easywrt-cloud/config.json')) exit(0);
while (!stopping && fs.access('/etc/easywrt-cloud/config.json')) {
	let result = storage('sync');
	if (result.ok && result.pending && !stopping) storage('sync');
	for (let n = 0; n < 300 && !stopping && fs.access('/etc/easywrt-cloud/config.json'); n++) sleep(1000);
}
