#!/usr/bin/ucode
// Optional analytics sampler. Does nothing unless a marker file opts in,
// samples every 30 seconds, and exits as soon as both markers disappear.
'use strict';

import * as fs from 'fs';
import * as store from 'cortex.analyticsstore';
import * as history from 'cortex.eventhistory';
import * as timeline from 'cortex.timeline';
import * as regional from 'cortex.regional';
import * as devicestate from 'cortex.devicestate';

const EVENTS = '/etc/easywrt-analytics/events.enabled';
const REGIONS = '/etc/easywrt-analytics/regions.enabled';
const USB = '/etc/easywrt-analytics/usb.enabled';
const STORAGE = '/usr/libexec/easywrt-storage.uc';
const APPROVAL = '/etc/easywrt-activity/reattach.json';
const INTERVAL = 30;
const LOCK = '/etc/easywrt-analytics/.sampler.lock';

let stopping = false;
const failed = {};
signal('TERM', () => { stopping = true; });
signal('INT', () => { stopping = true; });

function on(path) {
	return fs.lstat(path)?.type == 'file';
}
function events_on() { return on(EVENTS); }

function attempt(name, fn) {
	let ok = false;
	try { ok = fn() !== false; } catch (e) { ok = false; }
	if (!ok && (name == 'events' || name == 'states') && !events_on()) return false;
	if (ok) {
		if (failed[name]) warn('easywrt-analytics: ' + name + ' recovered');
		failed[name] = false;
		return true;
	}
	if (failed[name]) return false;
	failed[name] = true;
	warn('easywrt-analytics: ' + name + ' failed');
	return false;
}
function regions_on() { return on(REGIONS); }
function enabled() { return events_on() || regions_on(); }
function mode() { return on(USB) ? 'usb' : 'flash'; }
// Backstop for a missed hotplug event.
function reattach() {
	if (mode() == 'usb' && on(APPROVAL) && fs.access(STORAGE, 'x')) system([STORAGE, 'reattach']);
}

if (!enabled()) exit(0);
// Hold through the final checkpoint; the settings RPC waits for process exit.
const samplerLock = fs.open(LOCK, 'a', 0o600);
if (!samplerLock || !samplerLock.lock('xn')) exit(1);

// Pin the storage mode this process started with. If a switch changes the
// marker before an asynchronous stop completes, never checkpoint to the new one.
let storageMode = type(store.pin) == 'function' ? store.pin() : mode();

// The approved USB volume may mount after this service starts. Capture to
// RAM even while it is missing, and merge once the drive returns.
const mergers = {
	events: history.merge,
	regions: regional.merge,
	states: devicestate.merge
};

// Read back history a reboot interrupted, once the clock is set. Retry a failed
// memory write: going on would let the next save remove a copy not read yet.
let loaded = null;
while (!stopping && enabled()) {
	attempt('load', () => {
		loaded = store.loadUnsaved?.(mergers);
		return !loaded?.error || loaded.error == 'clock';
	});
	if (index([ 'clock', 'pending', 'write' ], loaded?.error) < 0) break;
	sleep(1000);
}
let ready = false;
let lastEvents = null;
let lastEventsStamp;

function eventDigest(events) {
	if (type(events) != 'array') return null;
	let n = length(events);
	if (!n) return '0';
	let a = events[0], b = events[n - 1];
	return sprintf('%d|%d|%s|%s|%s|%s|%d|%s|%s|%s|%s', n,
		a.time, a.category, a.device, a.action, a.detail,
		b.time, b.category, b.device, b.action, b.detail);
}

while (!stopping && enabled()) {
	if (!ready) {
		reattach();
		ready = attempt('restore', () => store.restore(mergers)?.ok === true);
		if (!ready && !attempt('pending', () => store.markPending())) {
			for (let n = 0; n < INTERVAL && !stopping && enabled(); n++)
				sleep(1000);
			continue;
		}
	}
	if (regions_on()) attempt('regions', () => regional.sample());
	if (events_on()) {
		let recent = null;
		try { recent = timeline.recent(); } catch (e) {}
		let sig = eventDigest(recent);
		let stamp = type(store.stamp) == 'function' ? store.stamp('events') : null;
		if (sig == null || sig != lastEvents || stamp != lastEventsStamp) {
			if (attempt('events', () => history.capture(recent))) {
				lastEvents = sig;
				lastEventsStamp = type(store.stamp) == 'function' ? store.stamp('events') : null;
			}
		}
		attempt('states', () => devicestate.capture());
	} else {
		lastEvents = null;
		lastEventsStamp = null;
	}
	let saved = ready && attempt('checkpoint', () => {
		let r = store.checkpoint();
		if (r?.error == 'usb') reattach();
		return !(type(r) == 'object' && r && r.error);
	});
	if (!saved) attempt('copy', () => store.keepUnsaved?.());

	for (let n = 0; n < INTERVAL && !stopping && enabled(); n++)
		sleep(1000);
}

try {
	let r = ready && mode() == storageMode ? store.checkpoint(true) : null;
	if (!ready || r?.error) store.keepUnsaved?.(true);
} catch (e) {}
