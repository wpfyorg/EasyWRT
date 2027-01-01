// SPDX-License-Identifier: GPL-2.0-only
// cortex.wifischedule: pure helpers for local Wi-Fi pause schedules.
//
// Each schedule pauses local AP interfaces matching `ssid` during the
// configured window (same-day or overnight) on the selected weekdays
// (0 = Sunday .. 6 = Saturday). Needs only fs and cortex.common so it
// can be unit-tested directly on the build host.
'use strict';

import * as common from 'cortex.common';
import * as fs from 'fs';

export const TAG = '# easywrt-wifi-schedule';
export const CONF = 'easywrt-wifi';
export const CRONTAB = common.CRONTAB;
export const CRONTAB_LOCK = common.CRONTAB_LOCK;
export const CMD = '/usr/sbin/easywrt-wifi-schedule apply >/dev/null 2>&1';
export const MAX_SCHEDULES = 32;
export const MIN_VALID_TIME = 1577836800; /* 2020-01-01T00:00:00Z */

export function acquire_lock() {
	const path = '/var/lock/easywrt-wifi.lock';
	const lock = fs.open(path, 'ae', 0600);
	if (!lock || !lock.lock('xn') || fs.access(path + '.removing'))
		return null;
	return lock;
};

export function pending_changes(c) {
	return length(c.changes('wireless') ?? {}) || length(c.changes(CONF) ?? {});
};

/* True when Unix timestamp `ts` looks like a valid wall-clock time (>= 2020) */
export function clock_valid(ts) {
	return type(ts) == 'int' && ts >= MIN_VALID_TIME;
};

/* Strict 24-hour HH:MM -> [ hour, minute ], else null */
export function parse_time(t) {
	if (type(t) != 'string' || common.has_linebreak(t))
		return null;

	const m = match(t, /^([01][0-9]|2[0-3]):([0-5][0-9])$/);

	return m ? [ +m[1], +m[2] ] : null;
};

/* Non-empty sorted deduplicated subset of 0..6 (Sun..Sat), else null */
export function parse_days(raw) {
	let items;

	if (type(raw) == 'array')
		items = raw;
	else if (type(raw) == 'string')
		items = filter(split(trim(raw), /[ \t\r\n,]+/), (x) => x != '');
	else
		return null;

	if (!length(items))
		return null;

	const seen = {};
	const out = [];

	for (let item in items) {
		let d;

		if (type(item) == 'int')
			d = item;
		else if (type(item) == 'string' && match(item, /^[0-6]$/))
			d = +item;
		else
			return null;

		if (d < 0 || d > 6)
			return null;

		if (!seen[d]) {
			seen[d] = true;
			push(out, d);
		}
	}

	return sort(out, (a, b) => a - b);
};

/* Wi-Fi SSID: 1..32 bytes without ASCII control characters */
export function valid_ssid(ssid) {
	if (type(ssid) != 'string')
		return false;

	const n = length(ssid);
	if (n < 1 || n > 32)
		return false;

	for (let i = 0; i < n; i++) {
		const b = ord(ssid, i);
		if (b < 0x20 || b == 0x7f)
			return false;
	}

	return true;
};

/* Deterministic UCI-safe section id for an SSID */
export function section_id(ssid) {
	let h1 = 5381;
	let h2 = 2166136261;

	for (let i = 0; i < length(ssid ?? ''); i++) {
		const b = ord(ssid, i);
		h1 = ((h1 * 33) ^ b) & 0x7fffffff;
		h2 = ((h2 ^ b) * 16777619) & 0x7fffffff;
	}

	return sprintf('sched_%08x%08x', h1, h2);
};

/* Validate and normalize { enabled, ssid, days, pause_start, pause_end } */
export function check_schedule(s) {
	if (type(s) != 'object')
		return { error: 'schedule', message: 'schedule must be an object' };

	const enabled = s.enabled === true || s.enabled == 1 || s.enabled == '1';
	const ssid = s.ssid;

	if (!valid_ssid(ssid))
		return { error: 'ssid', message: 'ssid must be 1 to 32 bytes without control characters' };

	const days = parse_days(s.days);

	if (!days)
		return { error: 'days', message: 'days must be a non-empty list of weekdays 0 (Sunday) to 6' };

	const start = parse_time(s.pause_start);

	if (!start)
		return { error: 'pause_start', message: 'pause_start must be HH:MM (24h)' };

	const end = parse_time(s.pause_end);

	if (!end)
		return { error: 'pause_end', message: 'pause_end must be HH:MM (24h)' };

	if (start[0] == end[0] && start[1] == end[1])
		return { error: 'pause_end', message: 'pause_start and pause_end must differ' };

	return {
		enabled: enabled,
		ssid: ssid,
		days: days,
		pause_start: sprintf('%02d:%02d', start[0], start[1]),
		pause_end: sprintf('%02d:%02d', end[0], end[1])
	};
};

/*
 * Pure evaluation: should `schedule` be paused at `now_tm` ({ wday, hour, min })?
 * Same-day windows (pause_start < pause_end) apply on `days` in [start, end).
 * Overnight windows (pause_start > pause_end) start on `days` at pause_start
 * and end on (d + 1) % 7 at pause_end.
 */
export function is_paused(schedule, now_tm) {
	const s = check_schedule(schedule);

	if (s.error || !s.enabled)
		return false;

	const tm = now_tm ?? localtime();

	if (type(tm) != 'object')
		return false;

	let wday = tm.wday;
	const hour = tm.hour;
	const min = tm.min;

	/* ucode localtime() reports Sunday as 7 (ISO weekday); normalize to 0 */
	if (type(wday) == 'int' && wday == 7)
		wday = 0;

	if (type(wday) != 'int' || wday < 0 || wday > 6 ||
	    type(hour) != 'int' || hour < 0 || hour > 23 ||
	    type(min) != 'int' || min < 0 || min > 59)
		return false;

	const st = parse_time(s.pause_start);
	const en = parse_time(s.pause_end);
	const start_m = st[0] * 60 + st[1];
	const end_m = en[0] * 60 + en[1];
	const now_m = hour * 60 + min;

	if (start_m < end_m)
		return (wday in s.days) && now_m >= start_m && now_m < end_m;

	const prev_wday = (wday + 6) % 7;

	return ((wday in s.days) && now_m >= start_m) ||
	       ((prev_wday in s.days) && now_m < end_m);
};

/*
 * Deterministic tagged crontab lines for all enabled schedules, grouped
 * and deduplicated by transition minute (HH:MM) with overnight day wrap.
 */
export function cron_lines(schedules, cmd) {
	cmd ??= CMD;
	const slots = {};

	for (let raw in (type(schedules) == 'array' ? schedules : [])) {
		const s = check_schedule(raw);

		if (s.error || !s.enabled)
			continue;

		const st = parse_time(s.pause_start);
		const en = parse_time(s.pause_end);
		const overnight = (st[0] * 60 + st[1]) > (en[0] * 60 + en[1]);

		const add_slot = (h, m, days) => {
			const key = sprintf('%02d:%02d', h, m);

			if (!slots[key])
				slots[key] = { h: h, m: m, days: {} };

			for (let d in days)
				slots[key].days[d] = true;
		};

		add_slot(st[0], st[1], s.days);
		add_slot(en[0], en[1], overnight ? map(s.days, (d) => (d + 1) % 7) : s.days);
	}

	const out = [];

	for (let key in sort(keys(slots))) {
		const slot = slots[key];
		const ds = sort(map(keys(slot.days), (k) => +k), (a, b) => a - b);
		const dow = length(ds) == 7 ? '*' : join(',', ds);

		push(out, `${slot.m} ${slot.h} * * ${dow} ${cmd} ${TAG}`);
	}

	return out;
};

function cron_block(lines) {
	if (type(lines) == 'array')
		return length(lines) ? join('\n', lines) : null;

	return type(lines) == 'string' && length(lines) ? lines : null;
}

/* Replace (or remove when empty/null) all lines tagged TAG in crontab text */
export function crontab_merge(text, lines) {
	return common.crontab_merge(text, cron_block(lines), TAG);
};

/* Locked rewrite of root's crontab with our tagged lines (or removal) */
export function crontab_update(lines, path, install, lockdir) {
	return common.crontab_update(cron_block(lines), TAG, path, install, lockdir);
};

/* Parse space/comma-separated UCI section names -> sorted deduplicated array */
export function parse_iface_list(raw) {
	let items;

	if (type(raw) == 'array')
		items = raw;
	else if (type(raw) == 'string')
		items = filter(split(trim(raw), /[ \t\r\n,]+/), (x) => x != '');
	else
		return [];

	const seen = {};
	const out = [];

	for (let item in items) {
		if (type(item) != 'string' || !length(item) || seen[item])
			continue;

		seen[item] = true;
		push(out, item);
	}

	return sort(out);
};

/*
 * Pure diff for `apply`: given local wifi-iface records ({ name, mode, ssid,
 * disabled }), schedules, and the section names currently paused by the
 * scheduler (`paused_ifaces`), return `{ changes, paused }`.
 *
 * Only AP sections that the scheduler itself paused are resumed when a window
 * ends or a schedule is disabled/deleted; manually disabled AP sections,
 * unscheduled SSIDs and non-AP sections are never touched. When `resume_only`
 * is true, previously scheduler-paused sections are resumed/pruned without
 * newly pausing any enabled section.
 */
export function plan_apply(ifaces, schedules, now_tm, paused_ifaces, resume_only) {
	const desired = {};

	for (let raw in (type(schedules) == 'array' ? schedules : [])) {
		const s = check_schedule(raw);

		if (s.error || !s.enabled)
			continue;

		if (!exists(desired, s.ssid))
			desired[s.ssid] = now_tm == null || is_paused(s, now_tm);
	}

	const tracked = {};

	for (let name in parse_iface_list(paused_ifaces))
		tracked[name] = true;

	const changes = [];
	const next_paused = {};

	for (let iface in (type(ifaces) == 'array' ? ifaces : [])) {
		if (type(iface) != 'object' || iface.mode != 'ap' || !iface.name)
			continue;

		const cur = iface.disabled === true || iface.disabled == 1 || iface.disabled == '1';
		const was_paused = !!tracked[iface.name];
		const want_pause = iface.ssid && exists(desired, iface.ssid) ? desired[iface.ssid] : false;

		if (want_pause) {
			if (!cur) {
				if (!resume_only) {
					push(changes, { name: iface.name, ssid: iface.ssid, disabled: true });
					next_paused[iface.name] = true;
				}
			}
			else if (was_paused) {
				next_paused[iface.name] = true;
			}
		}
		else if (was_paused && cur) {
			push(changes, { name: iface.name, ssid: iface.ssid ?? '', disabled: false });
		}
	}

	return {
		changes: changes,
		paused: sort(keys(next_paused))
	};
};

/* Convenience wrapper returning only the diff list for `apply` */
export function plan_changes(ifaces, schedules, now_tm, paused_ifaces) {
	return plan_apply(ifaces, schedules, now_tm, paused_ifaces, false).changes;
};
