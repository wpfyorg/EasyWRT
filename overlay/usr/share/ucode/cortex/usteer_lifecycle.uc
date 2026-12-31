// usteer_lifecycle.uc: safe uSteer lifecycle decisions for the EasyWRT panel.
//
// New installations may become managed only after explicit consent. Existing
// services and configurations stay external until the user chooses Import and
// manage or Connect only. All mutations are gated by ownership and snapshots.
'use strict';

import { stat, access, readfile, writefile, unlink, popen } from 'fs';
import { cursor } from 'uci';
import {
	detect_usteer, service, set_service, effective_mode,
	snapshot, verify_snapshot, restore_snapshot, delete_snapshot,
	begin_tx, update_tx, finish_tx, read_tx
} from 'cortex.service_ownership';

const SERVICE = 'usteer';
const USTEER_CONFIG = '/etc/config/usteer';
const WIRELESS_CONFIG = '/etc/config/wireless';
const CONFIG_DIR = '/etc/config';
const USTEER_INIT = '/etc/init.d/usteer';
const WIFI_BIN = '/sbin/wifi';
const OFFLINE_FLAG = '/etc/easywrt/offline';
const STORAGE_PATH = '/overlay';
const TMP_PATH = '/tmp';
const USTEER_PKG = 'usteer';
const APK_PATHS = [ '/usr/bin/apk', '/bin/apk' ];
const OPKG_PATHS = [ '/bin/opkg', '/usr/bin/opkg' ];
const DF_PATHS = [ '/bin/df', '/usr/bin/df' ];
const SHA_PATHS = [
	[ '/sbin/sha256sum', '' ],
	[ '/usr/bin/sha256sum', '' ],
	[ '/bin/sha256sum', '' ],
	[ '/usr/bin/shasum', '-a 256 ' ]
];
const ACTIONS = [ 'install', 'reinstall', 'import', 'connect', 'disconnect', 'remove', 'configure', 'restore' ];
const OPTION_KEYS = [ 'confirm', 'network', 'confirm_coordination', 'settings', 'neighbors', 'transitions', 'purge', 'confirm_purge' ];
const BOOL_OPTIONS = [ 'confirm', 'confirm_coordination', 'neighbors', 'transitions', 'purge', 'confirm_purge' ];
const SETTING_RANGES = {
	roam_scan_snr: [ -95, -30 ], signal_diff_threshold: [ 0, 30 ], roam_trigger_snr: [ -95, -30 ],
	roam_kick_delay: [ 1000, 600000 ], min_snr: [ -95, 0 ], band_steering_min_snr: [ -95, -30 ],
	band_steering_interval: [ 0, 600000 ]
};
const MIN_FREE_KB = 2048;

function sh(cmd) {
	let p = popen(cmd, 'r');
	if (!p) return { rc: -1, out: '' };
	let out = p.read('all') ?? '';
	let rc = p.close();
	return { rc: type(rc) == 'int' ? rc : -1, out: out };
}

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function find_tool(paths) {
	for (let p in paths)
		if (access(p, 'x')) return p;
	return null;
}

function manager() {
	let apk = find_tool(APK_PATHS);
	if (apk) return { kind: 'apk', path: apk };
	let opkg = find_tool(OPKG_PATHS);
	if (opkg) return { kind: 'opkg', path: opkg };
	return null;
}

function parse_df(out) {
	let found = null;
	for (let raw in split(out ?? '', '\n')) {
		let line = trim(replace(raw, /\r$/, ''));
		if (!line || match(line, /^Filesystem\s/)) continue;
		let cols = split(line, /\s+/);
		if (length(cols) < 4 || !match(cols[3], /^[0-9]+$/)) continue;
		found = +cols[3];
	}
	return found != null && found >= 0 ? found : null;
}

function free_kb(path) {
	let df = find_tool(DF_PATHS);
	if (!df) return null;
	let r = sh(shq(df) + ' -Pk ' + shq(path) + ' 2>/dev/null');
	return r.rc == 0 ? parse_df(r.out) : null;
}

function storage_path() {
	return stat(STORAGE_PATH) ? STORAGE_PATH : '/';
}

function file_hash(path) {
	if (!stat(path)) return null;
	for (let tool in SHA_PATHS) {
		if (!access(tool[0], 'x')) continue;
		let r = sh(shq(tool[0]) + ' ' + tool[1] + shq(path) + ' 2>/dev/null');
		if (r.rc != 0) continue;
		let token = split(trim(r.out), /\s+/)[0];
		if (token && match(token, /^[0-9a-f]{64}$/)) return token;
	}
	return null;
}

function snapshot_paths() {
	let paths = [];
	if (stat(USTEER_CONFIG)) push(paths, USTEER_CONFIG);
	if (stat(WIRELESS_CONFIG)) push(paths, WIRELESS_CONFIG);
	return paths;
}

function hash_paths(paths) {
	let out = {};
	for (let p in paths) {
		let h = file_hash(p);
		if (h) out[p] = h;
	}
	return out;
}

function current_matches_owned(owned) {
	for (let p in keys(owned ?? {})) {
		let h = file_hash(p);
		if (!h || h != owned[p]) return false;
	}
	return true;
}

function package_installed(mgr) {
	if (!mgr) return false;
	if (mgr.kind == 'apk') return sh(shq(mgr.path) + ' info -e ' + USTEER_PKG + ' 2>/dev/null').rc == 0;
	let r = sh(shq(mgr.path) + ' status ' + USTEER_PKG + ' 2>/dev/null');
	if (!r.out) return false;
	for (let raw in split(r.out, '\n')) {
		let m = match(trim(replace(raw, /\r$/, '')), /^Status:\s*(.+)$/);
		if (!m) continue;
		let cols = split(trim(m[1]), /\s+/);
		return length(cols) >= 3 && cols[length(cols) - 1] == 'installed';
	}
	return false;
}

function init_run(action) {
	if (!access(USTEER_INIT, 'x')) return { ok: false, skipped: true };
	let r = sh(shq(USTEER_INIT) + ' ' + action + ' >/dev/null 2>&1');
	return { ok: r.rc == 0, skipped: false };
}

function service_running() {
	if (!access(USTEER_INIT, 'x')) return false;
	return sh(shq(USTEER_INIT) + ' running >/dev/null 2>&1').rc == 0;
}

function service_enabled() {
	return sh('ls /etc/rc.d/S*usteer >/dev/null 2>&1').rc == 0;
}

function service_state() {
	return { enabled: service_enabled(), running: service_running() };
}

function restore_service_state(state) {
	if (!access(USTEER_INIT, 'x')) return;
	if (state.enabled) {
		if (!service_enabled()) init_run('enable');
	} else if (service_enabled()) {
		init_run('disable');
	}
	if (state.running) {
		if (!service_running()) init_run('start');
	} else if (service_running()) {
		init_run('stop');
	}
}

function wireless_reload() {
	if (!access(WIFI_BIN, 'x')) return { ok: false, reason: 'Wireless reload tool is unavailable.' };
	let r = sh(shq(WIFI_BIN) + ' reload >/dev/null 2>&1');
	return { ok: r.rc == 0, reason: r.rc == 0 ? null : 'Wireless reload failed.' };
}

function ownership_state() {
	let entry = service(SERVICE);
	let det = detect_usteer();
	let mode = effective_mode(SERVICE, det);
	return {
		mode: mode,
		origin: entry.origin ?? null,
		config_owned: entry.config_owned === true,
		account_owned: entry.account_owned === true,
		dns_owned: entry.dns_owned === true
	};
}

function ownership_public(own) {
	return { mode: own.mode, origin: own.origin };
}

export function detect() {
	let det = detect_usteer();
	let entry = service(SERVICE);
	let mode = effective_mode(SERVICE, det);
	let conflict = det.dawn_conflict ? 'dawn' : null;
	let ready = !!(det.config && det.service && !conflict && (mode == 'managed' || mode == 'connected'));
	let setup = !det.present || !det.config || !det.service;
	return {
		ownership: { mode: mode, origin: entry.origin ?? null },
		detected: {
			present: !!det.present,
			config: !!det.config,
			service: !!det.service,
			init: !!det.init,
			binary: !!det.binary,
			dawn_conflict: !!det.dawn_conflict
		},
		setup: setup,
		ready: ready,
		config: !!det.config,
		daemon: !!det.service,
		conflict: conflict
	};
};

function validate_options(options) {
	if (options == null) return { ok: true, value: {} };
	if (type(options) != 'object') return { ok: false, reason: 'Invalid options.' };
	let out = {};
	for (let k in keys(options)) {
		if (index(OPTION_KEYS, k) < 0)
			return { ok: false, reason: 'Unsupported option: ' + k + '.' };
		let v = options[k];
		if (index(BOOL_OPTIONS, k) >= 0) {
			if (type(v) != 'bool')
				return { ok: false, reason: 'Option ' + k + ' must be true or false.' };
		} else if (k == 'network') {
			if (type(v) != 'string' || length(v) < 1 || length(v) > 64 || match(v, /[\r\n\t]/))
				return { ok: false, reason: 'Invalid network name.' };
		} else if (k == 'settings') {
			if (type(v) != 'object') return { ok: false, reason: 'Invalid steering settings.' };
			let clean = {};
			for (let sk in keys(v)) {
				let sv = v[sk];
				if (type(sv) == 'int') sv = sprintf('%d', sv);
				if (type(sv) != 'string' || !match(sv, /^-?[0-9]{1,8}$/))
					return { ok: false, reason: 'Invalid steering setting value.' };
				if (sk == 'local_mode') {
					if (sv != '0' && sv != '1') return { ok: false, reason: 'Invalid local mode.' };
				} else {
					let range = SETTING_RANGES[sk];
					if (!range) return { ok: false, reason: 'Unsupported steering setting.' };
					let n = +sv;
					if (!(n >= range[0] && n <= range[1]))
						return { ok: false, reason: 'Steering setting out of range.' };
					if (sk == 'band_steering_interval' && n != 0 && n < 5000)
						return { ok: false, reason: 'Steering setting out of range.' };
				}
				clean[sk] = sv;
			}
			out[k] = clean;
			continue;
		}
		out[k] = v;
	}
	return { ok: true, value: out };
}

function validate_choice(action, choice) {
	if (choice == null || choice === '') return { ok: true, value: null };
	if (type(choice) != 'string') return { ok: false };
	let allowed = {
		install: [ 'managed', 'reinstall' ],
		reinstall: [ 'reinstall', 'managed' ],
		import: [ 'import', 'manage', 'managed' ],
		connect: [ 'connect', 'read_only', 'read-only' ],
		disconnect: [ 'disconnect' ],
		remove: [ 'remove', 'restore', 'managed' ],
		configure: [ 'configure', 'managed' ],
		restore: [ 'restore' ]
	};
	let list = allowed[action];
	if (!list || index(list, choice) < 0) return { ok: false };
	return { ok: true, value: choice };
}

function add_blocker(list, text) {
	if (text && index(list, text) < 0) push(list, text);
}

function eligible_network(network) {
	let c = cursor(CONFIG_DIR);
	if (!c.load('wireless')) return { ok: false, reason: 'No wireless configuration was found.' };
	let devices = {};
	c.foreach('wireless', 'wifi-device', (s) => { devices[s['.name']] = s; });
	let matches = [], reason = null;
	c.foreach('wireless', 'wifi-iface', (s) => {
		if (s.mode != 'ap' || s.ssid != network) return;
		if (s.network != 'lan') { reason = 'Choose a network on the main LAN.'; return; }
		let dev = devices[s.device];
		if (!dev) { reason = 'The selected network has no Wi-Fi radio.'; return; }
		if (s.disabled == '1' || dev.disabled == '1') { reason = 'The selected network is disabled.'; return; }
		push(matches, s['.name']);
	});
	if (!length(matches)) return { ok: false, reason: reason ?? 'Choose an existing Wi-Fi network on the main LAN.' };
	return { ok: true, sections: matches };
}

function base_result(action, choice, options, own, det) {
	return {
		ok: true,
		service: SERVICE,
		action: action,
		choice: choice,
		ownership: ownership_public(own),
		detected: det.detected,
		steps: [],
		blockers: [],
		warnings: [],
		data_retention: { settings: 'preserved', history: 'preserved', owned_purge: false },
		can_apply: false,
		reason: null,
		requires_confirm: true
	};
}

function preflight(action, choice, options, is_apply) {
	let own = ownership_state();
	let det = detect();
	let result = base_result(action, choice, options, own, det);
	let blockers = result.blockers;
	let warnings = result.warnings;
	let steps = result.steps;

	if (type(action) != 'string' || index(ACTIONS, action) < 0) {
		add_blocker(blockers, 'Unsupported uSteer action.');
		result.error = 'invalid_action';
		result.can_apply = false;
		result.reason = blockers[0];
		return result;
	}
	let cv = validate_choice(action, choice);
	if (!cv.ok) {
		add_blocker(blockers, 'Unsupported choice for this uSteer action.');
		result.error = 'invalid_choice';
		result.can_apply = false;
		result.reason = blockers[0];
		return result;
	}
	let ov = validate_options(options);
	if (!ov.ok) {
		add_blocker(blockers, ov.reason);
		result.error = 'invalid_options';
		result.can_apply = false;
		result.reason = blockers[0];
		return result;
	}
	result.options = ov.value;
	let opts = ov.value;
	let tx = read_tx(SERVICE);

	if (action == 'install' || action == 'reinstall') {
		let reinstall = action == 'reinstall' || cv.value == 'reinstall';
		push(steps, 'Check the package manager and available storage');
		if (reinstall) {
			push(steps, 'Install the fixed uSteer package while keeping retained settings');
			push(steps, 'Snapshot the retained configuration and record managed ownership');
			if (!det.detected.present || !det.detected.config)
				add_blocker(blockers, 'No retained uSteer settings were found to reinstall.');
			if (det.detected.service || det.detected.init || det.detected.binary)
				add_blocker(blockers, 'An existing uSteer service or configuration was found. Choose Import and manage or Connect only.');
			let mgr_check = manager();
			if (mgr_check && package_installed(mgr_check))
				add_blocker(blockers, 'An existing uSteer package is installed. Choose Import and manage or Connect only.');
			if (!tx || tx.action != 'removed' || type(tx.retained_hash) != 'string')
				add_blocker(blockers, 'No EasyWRT-retained uSteer settings were found. Choose Import and manage or Connect only.');
			else if (file_hash(USTEER_CONFIG) != tx.retained_hash)
				add_blocker(blockers, 'The retained uSteer configuration changed outside EasyWRT. Choose Import and manage or Connect only.');
		} else {
			push(steps, 'Install the fixed uSteer package from configured feeds');
			push(steps, 'Snapshot the new configuration and record managed ownership');
			if (det.detected.present)
				add_blocker(blockers, 'An existing uSteer service or configuration was found. Choose Import and manage or Connect only.');
		}
		if (own.mode == 'managed' && det.detected.present)
			add_blocker(blockers, 'uSteer is already managed by EasyWRT.');
		if (det.conflict)
			add_blocker(blockers, 'DAWN is configured and conflicts with uSteer. Disable or remove DAWN before installing uSteer.');
		let mgr = manager();
		if (!mgr) add_blocker(blockers, 'No supported package manager was found.');
		if (stat(OFFLINE_FLAG)) add_blocker(blockers, 'Router is offline.');
		if (!access(CONFIG_DIR, 'w') && !access(STORAGE_PATH, 'w'))
			add_blocker(blockers, 'Router storage is not writable.');
		let ov_kb = free_kb(storage_path());
		let tmp_kb = free_kb(TMP_PATH);
		if (ov_kb == null) add_blocker(blockers, 'Free space on the writable storage could not be determined.');
		else if (ov_kb < MIN_FREE_KB) add_blocker(blockers, 'Not enough free space to install uSteer.');
		if (tmp_kb == null) add_blocker(blockers, 'Free space on /tmp could not be determined.');
		else if (tmp_kb < MIN_FREE_KB) add_blocker(blockers, 'Not enough free space in /tmp.');
	} else if (action == 'import') {
		push(steps, 'Snapshot the existing uSteer configuration');
		push(steps, 'Record managed ownership without changing the service or its settings');
		if (!det.detected.present)
			add_blocker(blockers, 'No existing uSteer service or configuration was found.');
		if (own.mode == 'managed')
			add_blocker(blockers, 'uSteer is already managed by EasyWRT.');
		if (det.conflict)
			push(warnings, 'DAWN is active. Resolve the steering conflict before configuring uSteer.');
	} else if (action == 'connect') {
		push(steps, 'Record read-only connection state for status and roaming history');
		if (!det.detected.present)
			add_blocker(blockers, 'No existing uSteer service or configuration was found to connect to.');
		if (own.mode == 'managed')
			add_blocker(blockers, 'uSteer is already managed by EasyWRT.');
		if (det.conflict)
			push(warnings, 'DAWN is active. This read-only connection does not change steering.');
	} else if (action == 'disconnect') {
		push(steps, 'Forget the EasyWRT read-only connection without changing uSteer');
		if (own.mode == 'managed')
			add_blocker(blockers, 'uSteer is managed by EasyWRT. Use Remove to restore owned changes.');
		else if (own.mode != 'connected')
			add_blocker(blockers, 'No EasyWRT read-only connection is recorded.');
	} else if (action == 'remove') {
		push(steps, 'Restore owned configuration changes');
		push(steps, 'Preserve external changes and history');
		push(steps, 'Release EasyWRT ownership');
		if (own.mode == 'unknown' || own.mode == 'external') {
			add_blocker(blockers, 'uSteer is not managed by EasyWRT. External service and configuration are left untouched.');
		} else if (own.mode == 'managed') {
			if (opts.purge === true && opts.confirm_purge !== true)
				add_blocker(blockers, 'Confirm permanent removal of EasyWRT-owned uSteer data.');
			if (opts.purge === true && opts.confirm_purge === true) {
				result.data_retention.owned_purge = true;
				result.data_retention.settings = 'owned purge requested';
				if (own.origin == 'install') push(steps, 'Remove EasyWRT-owned configuration data');
			}
			if (own.config_owned && (!tx || !tx.snapshot))
				add_blocker(blockers, 'The saved baseline snapshot is unavailable. Owned changes cannot be restored safely.');
			else if (tx && tx.snapshot) {
				let v = verify_snapshot(SERVICE, tx.snapshot);
				if (!v.ok) add_blocker(blockers, 'The saved baseline snapshot is unavailable or damaged.');
			}
			if (own.origin == 'install') {
				push(steps, 'Stop and disable the EasyWRT-installed uSteer service');
				push(steps, 'Remove the EasyWRT-installed uSteer package');
			}
		}
	} else if (action == 'configure') {
		let flags = opts.neighbors != null || opts.transitions != null;
		push(steps, 'Snapshot current configuration');
		if (flags) {
			push(steps, 'Update 802.11k/v on the selected network without changing 802.11r');
			push(steps, 'Reload Wi-Fi to activate 802.11k/v changes');
		}
		push(steps, 'Scope uSteer steering to the selected network');
		push(steps, 'Reload the owned uSteer service');
		if (own.mode == 'connected')
			add_blocker(blockers, 'Read-only connection cannot change steering settings.');
		else if (own.mode == 'external')
			add_blocker(blockers, 'Import and manage uSteer before configuring steering.');
		else if (own.mode != 'managed')
			add_blocker(blockers, 'Install or import uSteer before configuring steering.');
		if (tx && !current_matches_owned(tx.owned))
			add_blocker(blockers, 'uSteer configuration changed outside EasyWRT. External changes were preserved.');
		if (det.conflict)
			add_blocker(blockers, 'DAWN is configured and conflicts with uSteer. Disable or remove DAWN before configuring uSteer.');
		if (!det.detected.service)
			add_blocker(blockers, 'The uSteer service is not installed.');
		let c = cursor(CONFIG_DIR);
		c.load('usteer');
		let usteer = null;
		c.foreach('usteer', 'usteer', (s) => { if (!usteer) usteer = s; });
		if (opts.network == null) {
			add_blocker(blockers, 'Choose an eligible Wi-Fi network on the main LAN.');
		} else {
			let net = eligible_network(opts.network);
			if (!net.ok) add_blocker(blockers, net.reason);
			else {
				result.network_sections = net.sections;
				let scope = usteer?.ssid_list;
				let scoped = scope != null &&
					(type(scope) == 'array' ? length(scope) > 0 : ('' + scope) !== '');
				if (scoped) {
					let allowed = type(scope) == 'array' ? scope : [ scope ];
					if (index(allowed, opts.network) < 0)
						add_blocker(blockers, 'The selected network is outside the current uSteer scope.');
				}
			}
		}
		if (opts.confirm_coordination !== true)
			add_blocker(blockers, 'Confirm that uSteer may coordinate with other access points on the trusted LAN.');
		if (opts.settings && (opts.settings.roam_scan_snr != null || opts.settings.roam_trigger_snr != null)) {
			let scan = opts.settings.roam_scan_snr != null ? opts.settings.roam_scan_snr : usteer?.roam_scan_snr;
			let trigger = opts.settings.roam_trigger_snr != null ? opts.settings.roam_trigger_snr : usteer?.roam_trigger_snr;
			if (scan != null && trigger != null && +trigger > +scan)
				add_blocker(blockers, 'The roam trigger must not be stronger than the scan threshold.');
		}
	} else if (action == 'restore') {
		push(steps, 'Check owned configuration is unchanged');
		push(steps, 'Restore the saved EasyWRT baseline');
		if (own.mode != 'managed')
			add_blocker(blockers, 'No managed uSteer installation to restore.');
		else if (!tx || !tx.snapshot)
			add_blocker(blockers, 'No saved baseline snapshot is available.');
		else {
			let v = verify_snapshot(SERVICE, tx.snapshot);
			if (!v.ok) add_blocker(blockers, 'The saved baseline snapshot is unavailable or damaged.');
			else if (!current_matches_owned(tx.owned))
				add_blocker(blockers, 'uSteer configuration changed outside EasyWRT. External changes were preserved.');
		}
	}

	result.can_apply = length(blockers) == 0;
	result.ok = length(blockers) == 0;
	result.reason = length(blockers) ? blockers[0] : null;
	result.action = action;
	result.choice = cv.value;
	result.ownership = ownership_public(own);
	result.detected = det.detected;
	return result;
}

export function review(action, choice, options) {
	let pre = preflight(action, choice, options, false);
	let out = {
		ok: pre.ok,
		service: SERVICE,
		action: action,
		choice: pre.choice,
		ownership: pre.ownership,
		detected: pre.detected,
		steps: pre.steps,
		blockers: pre.blockers,
		warnings: pre.warnings,
		data_retention: pre.data_retention,
		can_apply: pre.can_apply,
		reason: pre.reason,
		requires_confirm: true
	};
	if (pre.error) out.error = pre.error;
	return out;
};

function failure(error, reason, own, steps, partial) {
	return {
		ok: false,
		error: error,
		reason: reason,
		blockers: reason ? [ reason ] : [],
		ownership: own ? ownership_public(own) : { mode: 'unknown', origin: null },
		result: null,
		steps: steps ?? [],
		partial: partial === true
	};
}

function restore_failure(error, reason, own, steps, rr, partial) {
	let out = failure(error, reason, own, steps, partial === true || rr?.partial === true);
	if (rr?.recovery != null) out.recovery = rr.recovery;
	return out;
}

function success(own, result, steps) {
	return {
		ok: true,
		error: null,
		reason: null,
		blockers: [],
		ownership: own ? ownership_public(own) : ownership_public(ownership_state()),
		result: result,
		steps: steps ?? [],
		partial: false
	};
}

function tx_begin(data) {
	let r = begin_tx(SERVICE, data);
	return !!(r && r.ok);
}

function tx_update(patch) {
	let r = update_tx(SERVICE, patch);
	return !!(r && r.ok);
}

function tx_finish() {
	let r = finish_tx(SERVICE);
	return !!(r && r.ok);
}

function clear_ownership() {
	return set_service(SERVICE, {
		mode: 'unknown', origin: null,
		account_owned: false, config_owned: false, dns_owned: false
	});
}

function rollback_text(remaining) {
	let names = '';
	for (let i = 0; i < length(remaining); i++) names += (i ? ', ' : '') + remaining[i];
	return 'Rollback was incomplete; remaining: ' + names + '. Check the router before retrying.';
}

function cleanup_failure(error, reason, steps, partial, cleanup) {
	let out = failure(error, reason, ownership_state(), steps, partial);
	out.cleanup = cleanup;
	if (cleanup && !cleanup.ok) {
		out.cleanup_failed = true;
		out.recovery = cleanup.recovery;
		out.reason = reason + ' ' + cleanup.recovery;
		out.blockers = [ out.reason ];
	} else if (cleanup) {
		out.cleanup_failed = false;
		out.recovery = null;
	}
	return out;
}

function record_retained(retained_cfg) {
	let h = file_hash(USTEER_CONFIG);
	if (!h) return false;
	return tx_begin({
		action: 'removed', origin: 'install', snapshot: null, owned: null,
		rollback: null, retained_hash: h
	});
}

function rollback_install(mgr, before, snap_id, retained_cfg) {
	let cleanup = {
		attempted: true, ok: true,
		package: 'not-installed', config: 'not-created', init: 'not-created',
		snapshot: 'not-created', transaction: 'removed',
		remaining: [], recovery: null
	};
	if (snap_id) {
		let d = delete_snapshot(SERVICE, snap_id);
		if (d && (d.ok || d.error == 'missing')) cleanup.snapshot = 'removed';
		else { cleanup.snapshot = 'cleanup_failed'; push(cleanup.remaining, 'saved snapshot'); }
	}
	let pkg_remaining = false;
	if (before.package) {
		cleanup.package = 'preserved';
	} else if (mgr && package_installed(mgr)) {
		if (access(USTEER_INIT, 'x')) { init_run('stop'); init_run('disable'); }
		let cmd = mgr.kind == 'apk'
			? shq(mgr.path) + ' del ' + USTEER_PKG + ' 2>&1'
			: shq(mgr.path) + ' remove ' + USTEER_PKG + ' 2>&1';
		let r = sh(cmd);
		if (r.rc == 0 && !package_installed(mgr)) cleanup.package = 'removed';
		else {
			cleanup.package = 'cleanup_failed';
			pkg_remaining = true;
			push(cleanup.remaining, 'uSteer package');
		}
	}
	if (!before.init && access(USTEER_INIT, 'x')) {
		if (pkg_remaining) {
			cleanup.init = 'remaining';
			push(cleanup.remaining, 'uSteer service script');
		} else {
			let ok = unlink(USTEER_INIT);
			if (ok || !access(USTEER_INIT, 'x')) cleanup.init = 'removed';
			else { cleanup.init = 'cleanup_failed'; push(cleanup.remaining, 'uSteer service script'); }
		}
	} else if (!before.init) cleanup.init = 'removed';
	else cleanup.init = 'preserved';
	if (!before.config && stat(USTEER_CONFIG)) {
		let ok = unlink(USTEER_CONFIG);
		if (ok || !stat(USTEER_CONFIG)) cleanup.config = 'removed';
		else { cleanup.config = 'cleanup_failed'; push(cleanup.remaining, 'uSteer configuration'); }
	} else if (before.config) {
		if (retained_cfg == null) {
			cleanup.config = 'preserved';
		} else {
			let current = null;
			try { current = readfile(USTEER_CONFIG, 65536); } catch (e) { current = null; }
			if (current == retained_cfg) {
				cleanup.config = 'preserved';
			} else if (writefile(USTEER_CONFIG, retained_cfg) != null) {
				cleanup.config = 'restored';
			} else {
				cleanup.config = 'cleanup_failed';
				push(cleanup.remaining, 'uSteer configuration');
			}
		}
	}
	if (before.config && retained_cfg != null) {
		if (record_retained(retained_cfg)) cleanup.transaction = 'preserved';
		else { cleanup.transaction = 'cleanup_failed'; push(cleanup.remaining, 'retained settings record'); }
	} else if (!tx_finish()) { cleanup.transaction = 'cleanup_failed'; push(cleanup.remaining, 'operation record'); }
	cleanup.ok = length(cleanup.remaining) == 0;
	if (!cleanup.ok) cleanup.recovery = rollback_text(cleanup.remaining);
	return cleanup;
}

function rollback_import(snap_id) {
	let cleanup = {
		attempted: true, ok: true,
		snapshot: 'not-created', transaction: 'removed',
		remaining: [], recovery: null
	};
	if (snap_id) {
		let d = delete_snapshot(SERVICE, snap_id);
		if (d && (d.ok || d.error == 'missing')) cleanup.snapshot = 'removed';
		else { cleanup.snapshot = 'cleanup_failed'; push(cleanup.remaining, 'saved snapshot'); }
	}
	if (!tx_finish()) { cleanup.transaction = 'cleanup_failed'; push(cleanup.remaining, 'operation record'); }
	cleanup.ok = length(cleanup.remaining) == 0;
	if (!cleanup.ok) cleanup.recovery = rollback_text(cleanup.remaining);
	return cleanup;
}

function apply_install(opts, own, steps, reinstall) {
	let det = detect();
	let mgr = manager();
	if (!mgr) return failure('blocked', 'No supported package manager was found.', own, steps, false);
	let before = {
		package: package_installed(mgr),
		config: !!stat(USTEER_CONFIG),
		init: !!access(USTEER_INIT, 'x')
	};
	let retained_cfg = null;
	if (reinstall) {
		try { retained_cfg = readfile(USTEER_CONFIG, 65536); } catch (e) { retained_cfg = null; }
		if (retained_cfg == null)
			return failure('blocked', 'No retained uSteer settings were found to reinstall.', own, steps, false);
	}
	if (!tx_begin({ action: reinstall ? 'reinstall' : 'install', origin: 'install' }))
		return failure('transaction_failed', 'The operation record could not be created.', own, steps, false);
	let cmd = mgr.kind == 'apk'
		? shq(mgr.path) + ' add ' + USTEER_PKG + ' 2>&1'
		: shq(mgr.path) + ' install ' + USTEER_PKG + ' 2>&1';
	let r = sh(cmd);
	if (r.rc != 0) {
		if (reinstall && retained_cfg != null) {
			let current = null;
			try { current = readfile(USTEER_CONFIG, 65536); } catch (e) { current = null; }
			if (current != retained_cfg) writefile(USTEER_CONFIG, retained_cfg);
			if (!record_retained(retained_cfg)) tx_finish();
		} else tx_finish();
		return failure('package_manager_failed', 'The package manager could not install uSteer.', own, steps, true);
	}
	push(steps, reinstall ? 'Installed the fixed uSteer package while keeping retained settings'
		: 'Installed the fixed uSteer package from configured feeds');
	let after = detect_usteer();
	let error = null, reason = null, snap_id = null;
	if (!after.present) {
		error = 'postcondition_failed';
		reason = 'uSteer did not install correctly.';
	} else {
		if (reinstall) {
			let current = null;
			try { current = readfile(USTEER_CONFIG, 65536); } catch (e) { current = null; }
			if (current != retained_cfg && writefile(USTEER_CONFIG, retained_cfg) == null) {
				error = 'postcondition_failed';
				reason = 'The retained uSteer configuration could not be preserved.';
			}
			after = detect_usteer();
		}
		if (!error && !after.config) {
			let c = cursor(CONFIG_DIR);
			let ok = c.set('usteer', 'usteer', 'usteer');
			ok = ok && c.set('usteer', 'usteer', 'enabled', '0');
			ok = ok && c.set('usteer', 'usteer', 'network', 'lan');
			ok = ok && c.commit('usteer');
			after = detect_usteer();
			if (!ok || !after.config) {
				error = 'postcondition_failed';
				reason = 'The uSteer configuration could not be created.';
			}
		}
		if (!error) {
			let paths = snapshot_paths();
			if (length(paths)) {
				let snap = snapshot(SERVICE, reinstall ? 'reinstall' : 'install', paths);
				if (!snap || !snap.ok) {
					error = 'snapshot_failed';
					reason = 'The new uSteer configuration could not be saved.';
				} else snap_id = snap.id;
			}
			if (!error) {
				let owned = hash_paths(paths);
				if (!tx_update({ snapshot: snap_id, owned: owned })) {
					error = 'ownership_failed';
					reason = 'Managed ownership could not be recorded.';
				} else {
					let saved = set_service(SERVICE, {
						mode: 'managed', origin: 'install',
						account_owned: false, config_owned: !!after.config, dns_owned: false
					});
					if (!saved || !saved.ok) {
						error = 'ownership_failed';
						reason = 'Managed ownership could not be recorded.';
					} else {
						tx_update({ completed: true });
					}
				}
			}
		}
	}
	if (error) {
		let cleanup = rollback_install(mgr, before, snap_id, retained_cfg);
		return cleanup_failure(error, reason, steps, true, cleanup);
	}
	push(steps, 'Snapshotted the new configuration and recorded managed ownership');
	return success(ownership_state(), { origin: 'install', reinstalled: reinstall === true, package: USTEER_PKG, snapshot: snap_id }, steps);
}

function apply_import(opts, own, steps) {
	let det = detect_usteer();
	if (!det.present) return failure('blocked', 'No existing uSteer service or configuration was found.', own, steps, false);
	if (!tx_begin({ action: 'import', origin: 'import' }))
		return failure('transaction_failed', 'The operation record could not be created.', own, steps, false);
	let paths = snapshot_paths();
	let snap_id = null;
	if (length(paths)) {
		let snap = snapshot(SERVICE, 'import', paths);
		if (!snap || !snap.ok) {
			let cleanup = rollback_import(null);
			return cleanup_failure('snapshot_failed', 'The existing uSteer configuration could not be saved.', steps, false, cleanup);
		}
		snap_id = snap.id;
	}
	let owned = hash_paths(paths);
	if (!tx_update({ snapshot: snap_id, owned: owned })) {
		let cleanup = rollback_import(snap_id);
		return cleanup_failure('ownership_failed', 'Managed ownership could not be recorded.', steps, false, cleanup);
	}
	let saved = set_service(SERVICE, {
		mode: 'managed', origin: 'import',
		account_owned: false, config_owned: !!det.config, dns_owned: false
	});
	if (!saved || !saved.ok) {
		let cleanup = rollback_import(snap_id);
		return cleanup_failure('ownership_failed', 'Managed ownership could not be recorded.', steps, false, cleanup);
	}
	tx_update({ completed: true });
	push(steps, 'Snapshotted the existing configuration');
	push(steps, 'Recorded managed ownership without changing the service or its settings');
	return success(ownership_state(), { origin: 'import', snapshot: snap_id }, steps);
}

function apply_connect(opts, own, steps) {
	let det = detect_usteer();
	if (!det.present) return failure('blocked', 'No existing uSteer service or configuration was found to connect to.', own, steps, false);
	let saved = set_service(SERVICE, {
		mode: 'connected', origin: 'connect',
		account_owned: false, config_owned: false, dns_owned: false
	});
	if (!saved || !saved.ok)
		return failure('ownership_failed', 'The read-only connection could not be recorded.', own, steps, false);
	tx_finish();
	push(steps, 'Recorded read-only connection state for status and roaming history');
	return success(ownership_state(), { mode: 'connected', read_only: true }, steps);
}

function apply_disconnect(opts, own, steps) {
	let saved = clear_ownership();
	if (!saved || !saved.ok)
		return failure('ownership_failed', 'The read-only connection could not be removed.', own, steps, false);
	tx_finish();
	push(steps, 'Forgot the EasyWRT read-only connection without changing uSteer');
	return success(ownership_state(), { mode: 'unknown', disconnected: true }, steps);
}

function apply_remove(opts, own, steps) {
	if (own.mode == 'connected') {
		let saved = clear_ownership();
		if (!saved || !saved.ok)
			return failure('ownership_failed', 'The read-only connection could not be removed.', own, steps, false);
		tx_finish();
		push(steps, 'Forgot the read-only connection; external service and configuration were untouched');
		return success(ownership_state(), { disconnected: true, restored: false, preserved_external: false, purged: false }, steps);
	}
	if (own.mode != 'managed')
		return failure('blocked', 'uSteer is not managed by EasyWRT. External service and configuration are left untouched.', own, steps, false);
	let tx = read_tx(SERVICE) ?? {};
	let snap_id = tx.snapshot ?? null;
	let owned = tx.owned ?? {};
	if (snap_id) {
		let v = verify_snapshot(SERVICE, snap_id);
		if (!v.ok) return failure('snapshot_invalid', 'The saved baseline snapshot is unavailable or damaged.', own, steps, false);
	}
	let external = !current_matches_owned(owned);
	let result = { restored: false, preserved_external: external, purged: false };
	if (snap_id && !external) {
		let rr = restore_snapshot(SERVICE, snap_id);
		if (!rr || !rr.ok)
			return restore_failure('restore_failed', 'Owned configuration changes could not be restored.', own, steps, rr, false);
		result.restored = true;
		push(steps, 'Restored owned configuration changes');
		let wr = wireless_reload();
		push(steps, wr.ok ? 'Reloaded Wi-Fi after restoring owned configuration' : 'Wi-Fi reload after restore reported an error');
		if (!wr.ok)
			return failure('wireless_reload', 'Owned configuration was restored but Wi-Fi reload failed. Check the Wi-Fi service before continuing.', own, steps, true);
	} else if (external) {
		push(steps, 'Preserved configuration changed outside EasyWRT');
	} else {
		push(steps, 'No owned configuration changes needed restoring');
	}
	let purge = opts.purge === true && opts.confirm_purge === true;
	let retained_cfg = null;
	if (!purge) {
		try { retained_cfg = readfile(USTEER_CONFIG, 65536); } catch (e) { retained_cfg = null; }
	}
	if (own.origin == 'install') {
		if (access(USTEER_INIT, 'x')) {
			let stopped = init_run('stop');
			let disabled = init_run('disable');
			if (!stopped.ok || !disabled.ok)
				return failure('service_stop_failed', 'The EasyWRT-installed uSteer service could not be stopped and disabled.', ownership_state(), steps, true);
			push(steps, 'Stopped and disabled the EasyWRT-installed uSteer service');
		}
		let mgr = manager();
		if (mgr && package_installed(mgr)) {
			let cmd = mgr.kind == 'apk'
				? shq(mgr.path) + ' del ' + USTEER_PKG + ' 2>&1'
				: shq(mgr.path) + ' remove ' + USTEER_PKG + ' 2>&1';
			let r = sh(cmd);
			if (r.rc != 0)
				return failure('package_manager_failed', 'The EasyWRT-installed uSteer package could not be removed.', ownership_state(), steps, true);
			push(steps, 'Removed the EasyWRT-installed uSteer package');
		}
	}
	if (!purge && retained_cfg != null && !stat(USTEER_CONFIG)) {
		if (writefile(USTEER_CONFIG, retained_cfg) == null)
			return failure('retain_config', 'Retained uSteer settings could not be restored after package removal.', ownership_state(), steps, true);
		push(steps, 'Restored retained uSteer configuration after package removal');
	}
	if (purge && own.origin == 'install' && own.config_owned && !external) {
		let removed_cfg = !stat(USTEER_CONFIG) || !!unlink(USTEER_CONFIG);
		if (!removed_cfg)
			return failure('purge_failed', 'EasyWRT-owned uSteer configuration could not be removed.', ownership_state(), steps, true);
		result.purged = true;
		push(steps, 'Removed EasyWRT-owned uSteer configuration');
	} else if (purge && external) {
		push(steps, 'Preserved externally changed configuration instead of purging');
	}
	let saved = clear_ownership();
	if (!saved || !saved.ok)
		return failure('ownership_failed', 'EasyWRT ownership could not be released.', own, steps, true);
	let retained_hash = (!purge && stat(USTEER_CONFIG)) ? file_hash(USTEER_CONFIG) : null;
	if (own.origin == 'install' && retained_hash) {
		let record = {
			action: 'removed', origin: 'install', snapshot: null, owned: null,
			rollback: null, retained_hash: retained_hash
		};
		if (!tx_begin(record)) tx_finish();
	} else {
		tx_finish();
	}
	push(steps, 'Released EasyWRT ownership');
	return success(ownership_state(), result, steps);
}

function apply_restore(opts, own, steps) {
	let tx = read_tx(SERVICE) ?? {};
	if (!tx.snapshot) return failure('blocked', 'No saved baseline snapshot is available.', own, steps, false);
	let v = verify_snapshot(SERVICE, tx.snapshot);
	if (!v.ok) return failure('snapshot_invalid', 'The saved baseline snapshot is unavailable or damaged.', own, steps, false);
	if (!current_matches_owned(tx.owned))
		return failure('external_changes', 'uSteer configuration changed outside EasyWRT. External changes were preserved.', own, steps, false);
	let before_service = service_state();
	let rr = restore_snapshot(SERVICE, tx.snapshot);
	if (!rr || !rr.ok)
		return restore_failure('restore_failed', 'The saved baseline could not be restored.', own, steps, rr, false);
	tx_update({ owned: hash_paths(snapshot_paths()), completed: true });
	push(steps, 'Restored the saved EasyWRT baseline');
	let wr = wireless_reload();
	push(steps, wr.ok ? 'Reloaded Wi-Fi after restoring the baseline' : 'Wi-Fi reload reported an error');
	if (!wr.ok)
		return failure('wireless_reload', 'The saved baseline was restored but Wi-Fi reload failed.', own, steps, false);
	if (access(USTEER_INIT, 'x')) {
		let r = init_run('reload');
		push(steps, r.ok ? 'Reloaded the owned uSteer service' : 'uSteer service reload reported an error');
		if (!r.ok) {
			restore_service_state(before_service);
			return failure('service_reload', 'The saved baseline was restored but uSteer reload failed.', own, steps, false);
		}
	}
	return success(ownership_state(), { restored: true, reloaded: true }, steps);
}

function apply_configure(opts, own, steps) {
	let det = detect_usteer();
	let old = read_tx(SERVICE) ?? {};
	let baseline = old.snapshot ?? null;
	let base_owned = old.owned ?? {};
	if (!tx_begin({
		action: 'configure', origin: old.origin ?? own.origin,
		snapshot: baseline, owned: base_owned, rollback: null, completed: false
	}))
		return failure('transaction_failed', 'The operation record could not be created.', own, steps, false);
	let current_paths = snapshot_paths();
	let rollback_id = null;
	if (length(current_paths)) {
		let rb = snapshot(SERVICE, 'configure', current_paths);
		if (!rb || !rb.ok) {
			tx_update({ action: old.action ?? 'baseline', rollback: null, completed: true });
			return failure('snapshot_failed', 'Current uSteer configuration could not be saved for rollback.', own, steps, false);
		}
		rollback_id = rb.id;
		if (baseline == null) baseline = rollback_id;
		tx_update({ snapshot: baseline, rollback: rollback_id });
	}
	let network = opts.network;
	let c = cursor(CONFIG_DIR);
	c.load('wireless');
	c.load('usteer');
	let sid = null;
	c.foreach('usteer', 'usteer', (s) => { if (!sid) sid = s['.name']; });
	let created = false;
	if (!sid) {
		sid = 'usteer';
		created = true;
	}
	let existing_scope = c.get('usteer', sid, 'ssid_list');
	let has_scope = existing_scope != null &&
		(type(existing_scope) == 'array' ? length(existing_scope) > 0 : ('' + existing_scope) !== '');
	let ok = true;
	let net = eligible_network(network);
	let flags = opts.neighbors != null || opts.transitions != null;
	let wireless_dirty = false;
	if (flags) {
		for (let section in (net.ok ? net.sections : [])) {
			if (opts.neighbors != null) {
				let want = opts.neighbors ? '1' : '0';
				if (c.get('wireless', section, 'ieee80211k') != want) {
					ok = ok && c.set('wireless', section, 'ieee80211k', want);
					wireless_dirty = true;
				}
			}
			if (opts.transitions != null) {
				let want = opts.transitions ? '1' : '0';
				if (c.get('wireless', section, 'bss_transition') != want) {
					ok = ok && c.set('wireless', section, 'bss_transition', want);
					wireless_dirty = true;
				}
			}
		}
	}
	if (created) ok = ok && c.set('usteer', sid, 'usteer');
	if (c.get('usteer', sid, 'enabled') != '1')
		ok = ok && c.set('usteer', sid, 'enabled', '1');
	if (c.get('usteer', sid, 'network') != 'lan')
		ok = ok && c.set('usteer', sid, 'network', 'lan');
	if (!has_scope)
		ok = ok && c.set('usteer', sid, 'ssid_list', [ network ]);
	if (type(opts.settings) == 'object')
		for (let key in keys(opts.settings))
			ok = ok && c.set('usteer', sid, key, opts.settings[key]);
	let committed = ok && (!wireless_dirty || c.commit('wireless')) && c.commit('usteer');
	if (!committed) {
		let rr = rollback_id ? restore_snapshot(SERVICE, rollback_id) : null;
		let restored = !rollback_id || rr?.ok === true;
		tx_update({ action: old.action ?? 'baseline', rollback: null, completed: restored });
		return restore_failure('config_failed', restored
			? 'The uSteer steering configuration could not be saved; the previous configuration was restored.'
			: 'The uSteer steering configuration could not be saved and the previous configuration could not be restored.',
			own, steps, rr, !restored);
	}
	if (flags) push(steps, 'Updated 802.11k/v on the selected network without changing 802.11r');
	if (!has_scope) push(steps, 'Scoped uSteer steering to the selected network');
	let wireless_reloaded = false;
	if (wireless_dirty) {
		let wr = wireless_reload();
		push(steps, wr.ok ? 'Reloaded Wi-Fi to activate 802.11k/v changes' : 'Wi-Fi reload reported an error');
		if (!wr.ok) {
			let rr = rollback_id ? restore_snapshot(SERVICE, rollback_id) : null;
			let restored = !rollback_id || rr?.ok === true;
			if (restored) wireless_reload();
			tx_update({ action: old.action ?? 'baseline', rollback: null, completed: restored });
			return restore_failure('wireless_reload', restored
				? 'Wi-Fi reload failed; EasyWRT restored the previous configuration.'
				: 'Wi-Fi reload failed and the previous configuration could not be restored.',
				own, steps, rr, !restored);
		}
		wireless_reloaded = true;
	}
	let reload_ok = false;
	let before_service = service_state();
	if (access(USTEER_INIT, 'x')) {
		if (own.origin == 'install' && !before_service.enabled) init_run('enable');
		let r = init_run('reload');
		if (!r.ok) r = init_run('start');
		reload_ok = r.ok;
		if (!reload_ok) {
			let rr = rollback_id ? restore_snapshot(SERVICE, rollback_id) : null;
			let restored = !rollback_id || rr?.ok === true;
			if (restored) {
				if (wireless_dirty) wireless_reload();
				restore_service_state(before_service);
			}
			tx_update({ action: old.action ?? 'baseline', rollback: null, completed: restored });
			return restore_failure('service_reload', restored
				? 'uSteer reload failed; EasyWRT restored the previous configuration.'
				: 'uSteer reload failed and the previous configuration could not be restored.',
				own, steps, rr, !restored);
		}
		push(steps, 'Reloaded the owned uSteer service');
	} else {
		let rr = rollback_id ? restore_snapshot(SERVICE, rollback_id) : null;
		let restored = !rollback_id || rr?.ok === true;
		if (restored && wireless_dirty) wireless_reload();
		tx_update({ action: old.action ?? 'baseline', rollback: null, completed: restored });
		return restore_failure('service_reload', restored
			? 'The uSteer service is unavailable; EasyWRT restored the previous configuration.'
			: 'The uSteer service is unavailable and the previous configuration could not be restored.',
			own, steps, rr, !restored);
	}
	let owned = hash_paths(snapshot_paths());
	let saved_tx = tx_update({ action: 'configure', origin: own.origin, snapshot: baseline, owned: owned, rollback: null, completed: true });
	if (!saved_tx) {
		let rr = rollback_id ? restore_snapshot(SERVICE, rollback_id) : null;
		let restored = !rollback_id || rr?.ok === true;
		if (restored) {
			if (wireless_dirty) wireless_reload();
			restore_service_state(before_service);
			if (reload_ok && before_service.running) init_run('reload');
		}
		tx_update({ action: old.action ?? 'baseline', rollback: null, completed: restored });
		return restore_failure('ownership_failed', restored
			? 'The steering baseline could not be recorded; the previous configuration was restored.'
			: 'The steering baseline could not be recorded and the previous configuration could not be restored.',
			own, steps, rr, !restored);
	}
	return success(ownership_state(), {
		configured: true, network: network, reloaded: reload_ok, wireless_reloaded: wireless_reloaded
	}, steps);
}
export function apply(action, choice, options) {
	let pre = preflight(action, choice, options, true);
	let own = ownership_state();
	if (pre.error) {
		return failure(pre.error, pre.reason, own, [], false);
	}
	if (type(options) != 'object' || options?.confirm !== true) {
		return failure('confirmation_required', 'Confirm the uSteer change before applying.', own, [], false);
	}
	if (!pre.can_apply)
		return failure('blocked', pre.reason, own, [], false);
	let opts = pre.options ?? {};
	let steps = [];
	if (action == 'install' || action == 'reinstall') {
		let reinstall = action == 'reinstall' || pre.choice == 'reinstall';
		return apply_install(opts, own, steps, reinstall);
	}
	if (action == 'import') return apply_import(opts, own, steps);
	if (action == 'connect') return apply_connect(opts, own, steps);
	if (action == 'disconnect') return apply_disconnect(opts, own, steps);
	if (action == 'remove') return apply_remove(opts, own, steps);
	if (action == 'configure') return apply_configure(opts, own, steps);
	if (action == 'restore') return apply_restore(opts, own, steps);
	return failure('invalid_action', 'Unsupported uSteer action.', own, steps, false);
};
