#!/usr/bin/ucode
'use strict';
import { storage } from 'cortex.storage';

// Independent of the reader: a slow HTTPS request never stalls log ingestion.
let stopping = false;
signal('TERM', () => { stopping = true; });
signal('INT', () => { stopping = true; });
while (!stopping) {
	let result = storage('sync');
	if (result.ok && result.pending && !stopping) storage('sync');
	for (let n = 0; n < 300 && !stopping; n++) sleep(1000);
}
