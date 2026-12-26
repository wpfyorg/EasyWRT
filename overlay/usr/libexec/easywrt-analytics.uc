#!/usr/bin/ucode
// Optional analytics sampler. Does nothing unless a marker file opts in,
// samples every 30 seconds, and exits as soon as both markers disappear.
'use strict';

import * as fs from 'fs';
import * as store from 'cortex.analyticsstore';
import * as history from 'cortex.eventhistory';
import * as regional from 'cortex.regional';
import * as devicestate from 'cortex.devicestate';

const EVENTS = '/etc/easywrt-analytics/events.enabled';
const REGIONS = '/etc/easywrt-analytics/regions.enabled';
const USB = '/etc/easywrt-analytics/usb.enabled';
const INTERVAL = 30;
const LOCK = '/etc/easywrt-analytics/.sampler.lock';

let stopping = false;
const failed = {};
signal('TERM', () => { stopping = true; });
signal('INT', () => { stopping = true; });

function attempt(name, fn) {
	let ok = false;
	try { ok = fn() !== false; } catch (e) { ok = false; }
	if (ok) { failed[name] = false; return true; }
	if (failed[name]) return false;
	failed[name] = true;
	warn('easywrt-analytics: ' + name + ' failed');
	return false;
}

function on(path) {
	return fs.lstat(path)?.type == 'file';
}
function events_on() { return on(EVENTS); }
function regions_on() { return on(REGIONS); }
function enabled() { return events_on() || regions_on(); }
function mode() { return on(USB) ? 'usb' : 'flash'; }

if (!enabled()) exit(0);
// Hold through the final checkpoint; the settings RPC waits for process exit.
const samplerLock = fs.open(LOCK, 'a', 0o600);
if (!samplerLock || !samplerLock.lock('xn')) exit(1);

// Pin the storage mode this process started with. If a switch changes the
// marker before an asynchronous stop completes, never checkpoint to the new one.
let storageMode = type(store.pin) == 'function' ? store.pin() : mode();

// The approved USB volume may mount after this service starts. Never
// replace its history with an empty boot sample while waiting for it.
while (!stopping && enabled()) {
	if (attempt('restore', () => {
		let r = store.restore();
		return type(r) == 'object' && r && r.ok === true;
	})) break;
	for (let n = 0; n < INTERVAL && !stopping && enabled(); n++)
		sleep(1000);
}
if (stopping || !enabled()) exit(0);

while (!stopping && enabled()) {
	if (regions_on()) attempt('regions', () => regional.sample());
	if (events_on()) {
		attempt('events', () => history.capture());
		attempt('states', () => devicestate.capture());
	}
	attempt('checkpoint', () => {
		let r = store.checkpoint();
		return !(type(r) == 'object' && r && r.error);
	});

	for (let n = 0; n < INTERVAL && !stopping && enabled(); n++)
		sleep(1000);
}

try {
	if (mode() == storageMode) store.checkpoint(true);
} catch (e) {}
