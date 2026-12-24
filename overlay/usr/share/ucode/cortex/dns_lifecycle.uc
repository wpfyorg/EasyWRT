// DNS lifecycle for the managed AdGuard Home DNS path.
//
// Only fixed paths and fixed commands are used. The caller never supplies a
// path, host or command. The durable prior configuration is stored through
// cortex.service_ownership before any dnsmasq write.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';
import {
	service, set_service, snapshot, verify_snapshot, restore_snapshot,
	begin_tx, update_tx, finish_tx, read_tx
} from 'cortex.service_ownership';

const DHCP_CONFIG = '/etc/config/dhcp';
const ADGUARD_CONFIG = '/etc/adguardhome/adguardhome.yaml';
const UCI = '/sbin/uci';
const DNSMASQ_INIT = '/etc/init.d/dnsmasq';
const PROBE = '/usr/libexec/easywrt-dns-probe';
const SNAPSHOT_NAME = 'dns';
const TX_NAME = 'dns';
const DNSMASQ_PORT = 53;
const DEFAULT_ADGUARD_PORT = 3053;
const DHCP_PATHS = [ DHCP_CONFIG ];

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function run(args) {
	let cmd = '';
	for (let arg in args)
		cmd += (length(cmd) ? ' ' : '') + shq(arg);
	let p = fs.popen(cmd, 'r');
	if (!p) return { rc: 127, out: '' };
	let out = p.read('all') ?? '';
	let rc = p.close();
	return { rc: rc ?? 1, out: out };
}

function hash(text) {
	let h1 = 2166136261, h2 = 5381;
	for (let i = 0; i < length(text); i++) {
		let c = ord(text, i);
		h1 = ((h1 ^ c) * 16777619) & 0xffffffff;
		h2 = ((h2 * 33) ^ c) & 0xffffffff;
	}
	return sprintf('%08x%08x', h1 & 0xffffffff, h2 & 0xffffffff);
}

function config_text() {
	let st = fs.lstat(DHCP_CONFIG);
	if (!st || st.type != 'file') return null;
	try { return fs.readfile(DHCP_CONFIG, 1048576); } catch (e) { return null; }
}

function digest(text) {
	return hash(text ?? '');
}

function uci_get(option) {
	let target = 'dhcp.@dnsmasq[0]' + (option ? '.' + option : '');
	let r = run([ UCI, '-q', 'get', target ]);
	return r.rc == 0 ? trim(r.out) : null;
}

function uci_index(index) {
	let r = run([ UCI, '-q', 'get', 'dhcp.@dnsmasq[' + index + ']' ]);
	return r.rc == 0;
}

function list_value(raw) {
	if (raw == null) return [];
	let out = [];
	for (let item in split(raw, /\s+/))
		if (length(item)) push(out, item);
	return out;
}

function loopback(host) {
	return host == '127.0.0.1' || host == '::1' || host == 'localhost' || host == '0.0.0.0';
}

function parse_server(value) {
	let s = trim(value ?? '');
	if (!length(s)) return null;
	if (match(s, /^\//)) return { raw: s, domain: true };
	if (match(s, /^(https?|tls|quic|h3|sdns):\/\//)) return { raw: s, remote: true };
	let m = match(s, /^\[([0-9a-fA-F:]+)\]([#:]?)([0-9]*)$/);
	if (m) {
		let port = m[3] ? int(m[3], 10) : (m[2] ? null : 53);
		return { raw: s, host: m[1], port: port != null && port > 0 && port <= 65535 ? port : null };
	}
	if (index(s, '#') >= 0) {
		let parts = split(s, '#');
		let port = int(parts[1], 10);
		return { raw: s, host: parts[0], port: port > 0 && port <= 65535 ? port : null };
	}
	m = match(s, /^([0-9.]+):([0-9]+)$/);
	if (m) {
		let port = int(m[2], 10);
		return { raw: s, host: m[1], port: port > 0 && port <= 65535 ? port : null };
	}
	return { raw: s, host: s, port: 53 };
}

function parse_adguard() {
	let text = null;
	let st = fs.lstat(ADGUARD_CONFIG);
	if (st && st.type == 'file') {
		try { text = fs.readfile(ADGUARD_CONFIG, 524288); } catch (e) { text = null; }
	}
	if (text == null) return { present: false, port: null, upstreams: [], upstream_file: false };
	let in_dns = false, in_upstream = false, port = null, upstreams = [], upstream_file = false;
	for (let raw in split(text, '\n')) {
		let line = replace(raw, /\r$/, '');
		if (length(line) && !match(line, /^[ \t]/) && !match(trim(line), /^#/)) {
			in_dns = !!match(trim(line), /^dns:\s*(#.*)?$/);
			in_upstream = false;
			continue;
		}
		if (!in_dns) continue;
		if (match(trim(line), /^#/)) continue;
		let item = match(line, /^[ \t]+-[ \t]+(.+)\s*$/);
		if (item && in_upstream) {
			let value = item[1];
			if (length(value) >= 2 && ((substr(value, 0, 1) == "'" && substr(value, -1) == "'") ||
			    (substr(value, 0, 1) == '"' && substr(value, -1) == '"')))
				value = substr(value, 1, length(value) - 2);
			push(upstreams, value);
			continue;
		}
		if (match(line, /^[ \t]+port:\s*/)) {
			let m = match(line, /^[ \t]+port:\s*['"]?([0-9]+)['"]?\s*(#.*)?$/);
			if (m) port = int(m[1], 10);
			in_upstream = false;
			continue;
		}
		if (match(line, /^[ \t]+upstream_dns:\s*(#.*)?$/)) {
			in_upstream = true;
			continue;
		}
		if (match(line, /^[ \t]+upstream_dns_file:\s*/)) {
			let m = match(line, /^[ \t]+upstream_dns_file:\s*['"]?([^'"#]+)['"]?\s*(#.*)?$/);
			if (m && length(trim(m[1]))) upstream_file = true;
			in_upstream = false;
			continue;
		}
		if (match(line, /^[ \t]+[A-Za-z0-9_]+:/)) in_upstream = false;
	}
	return { present: true, port: port == null ? 53 : port, upstreams: upstreams, upstream_file: upstream_file };
}

function probe_ok(args) {
	let full = [ PROBE ];
	for (let a in args) push(full, a);
	let r = run(full);
	return r.rc == 0;
}

function helper_running(name) {
	return probe_ok([ 'running', name ]);
}

function probe_local() { return probe_ok([ 'local' ]); }
function probe_lan() { return probe_ok([ 'lan' ]); }
function probe_filtering() { return probe_ok([ 'filtering' ]); }

function reload_dnsmasq() {
	let r = run([ DNSMASQ_INIT, 'reload' ]);
	return r.rc == 0;
}

function tx() {
	return read_tx(TX_NAME);
}

function backup_id_from_tx(record) {
	return type(record) == 'object' && type(record.backup_id) == 'string' ? record.backup_id : null;
}

function backup_available(record) {
	let id = backup_id_from_tx(record);
	if (!id) return false;
	return verify_snapshot(SNAPSHOT_NAME, id).ok === true;
}

function analyze() {
	let cfg = config_text();
	let present = uci_get(null) != null;
	let port_raw = present ? uci_get('port') : null;
	let port = port_raw == null || trim(port_raw) == '' ? DNSMASQ_PORT : int(trim(port_raw), 10);
	let servers = present ? list_value(uci_get('server')) : [];
	let serversfile = present ? (uci_get('serversfile') ?? '') : '';
	let noresolv = present ? (uci_get('noresolv') ?? '0') : '0';
	let adguard = parse_adguard();
	let adguard_active = helper_running('adguardhome');
	let dnsmasq_running = helper_running('dnsmasq');
	let reasons = [];
	if (present && uci_index(1)) push(reasons, 'multiple_dnsmasq');
	if (present && (port < 1 || port > 65535 || port != DNSMASQ_PORT)) push(reasons, 'custom_port');
	if (present && length(trim(serversfile))) push(reasons, 'serversfile');
	for (let s in servers) {
		let parsed = parse_server(s);
		if (parsed && parsed.domain) { push(reasons, 'domain_forwarding'); break; }
	}
	if (adguard_active && !adguard.present) push(reasons, 'adguard_config');
	if (adguard.present && (adguard.port == null || adguard.port < 1 || adguard.port > 65535)) push(reasons, 'adguard_port');
	if (adguard.upstream_file) push(reasons, 'upstream_file');
	let adguard_port = adguard.present ? adguard.port : DEFAULT_ADGUARD_PORT;

	let loop = false, points_to_adguard = false;
	for (let s in servers) {
		let parsed = parse_server(s);
		if (!parsed || parsed.remote || parsed.domain || !parsed.host) continue;
		if (loopback(parsed.host) && parsed.port == port) loop = true;
		if (loopback(parsed.host) && parsed.port == adguard_port) points_to_adguard = true;
	}
	for (let upstream in adguard.upstreams) {
		let parsed = parse_server(upstream);
		if (!parsed || parsed.remote || parsed.domain || !parsed.host) continue;
		if (loopback(parsed.host) && (parsed.port == adguard_port || (points_to_adguard && parsed.port == port)))
			loop = true;
	}

	let current_digest = digest(cfg);
	let owned_entry = service('adguard');
	let owned = owned_entry?.dns_owned === true;
	let record = tx();
	let external_changes = false;
	if (owned) {
		if (!record || type(record.applied_digest) != 'string') external_changes = true;
		else external_changes = record.applied_digest != current_digest;
	}
	let unsupported = length(reasons) > 0;
	let summary;
	if (!present) summary = 'dnsmasq is not configured';
	else if (loop) summary = 'DNS forwarding loops back to the router';
	else if (unsupported) summary = 'Custom DNS setup is not supported';
	else if (!adguard_active) summary = 'AdGuard Home is not running';
	else summary = sprintf('dnsmasq is on port %d with %d upstream server(s)', port, length(servers));
	return {
		ok: present,
		dnsmasq_present: present,
		dnsmasq_running: dnsmasq_running,
		servers: servers,
		port: port,
		adguard_active: adguard_active,
		loop: loop,
		unsupported: unsupported,
		external_changes: external_changes,
		current_digest: current_digest,
		summary: summary,
		// internal fields used by the plan/apply helpers
		_adguard_port: adguard_port,
		_adguard_present: adguard.present,
		_noresolv: noresolv,
		_serversfile: serversfile,
		_unsupported_reasons: reasons,
		_points_to_adguard: points_to_adguard,
		_owned: owned,
		_tx: record
	};
}

function public_detect(info) {
	return {
		ok: info.ok,
		dnsmasq_present: info.dnsmasq_present,
		dnsmasq_running: info.dnsmasq_running,
		servers: info.servers,
		port: info.port,
		adguard_active: info.adguard_active,
		loop: info.loop,
		unsupported: info.unsupported,
		external_changes: info.external_changes,
		current_digest: info.current_digest,
		summary: info.summary
	};
}

function target_server(info) {
	return '127.0.0.1#' + info._adguard_port;
}

function managed(info) {
	let target = target_server(info);
	return length(info.servers) == 1 && info.servers[0] == target && info._noresolv == '1' &&
		info.port == DNSMASQ_PORT && !length(trim(info._serversfile));
}

function plan(info) {
	let blockers = [], warnings = [], changes = [];
	if (!info.dnsmasq_present) push(blockers, 'dnsmasq_missing');
	if (!info.dnsmasq_running) push(blockers, 'dnsmasq_not_running');
	if (!info.adguard_active) push(blockers, 'adguard_inactive');
	if (!info._adguard_present) push(blockers, 'adguard_config');
	if (info._adguard_port == info.port) push(blockers, 'port_conflict');
	if (info.loop) push(blockers, 'loop');
	if (info.unsupported) push(blockers, 'unsupported');
	if (info.external_changes) push(blockers, 'external_changes');
	let target = target_server(info);
	let already = managed(info);
	if (!already) {
		push(changes, { key: 'dhcp.@dnsmasq[0].server', from: info.servers, to: [ target ] });
		if (info._noresolv != '1') push(changes, { key: 'dhcp.@dnsmasq[0].noresolv', from: info._noresolv, to: '1' });
		if (length(info.servers) && !(length(info.servers) == 1 && info.servers[0] == target))
			push(warnings, 'existing_upstream');
	}
	let record = info._tx;
	let restore_available = backup_available(record);
	let ok = length(blockers) == 0;
	let reason = ok ? null : blockers[0];
	return {
		ok: ok,
		blockers: blockers,
		warnings: warnings,
		changes: changes,
		dns_impact: sprintf('DNS queries from the router and LAN clients use AdGuard Home on 127.0.0.1#%d. DHCP stays unchanged.', info._adguard_port),
		restore_available: restore_available,
		reason: reason,
		_already: already
	};
}

function verify_result() {
	let local = probe_local(), lan = probe_lan(), filtering = probe_filtering();
	let failed = [];
	if (!local) push(failed, 'local');
	if (!lan) push(failed, 'lan');
	if (!filtering) push(failed, 'filtering');
	let ok = local && lan && filtering;
	return {
		ok: ok,
		local_resolution: local,
		lan_resolution: lan,
		filtering: filtering,
		detail: ok ? 'ok' : join(',', failed)
	};
}

function basic_verify() {
	let local = probe_local(), lan = probe_lan();
	let ok = local && lan;
	return { ok: ok, local_resolution: local, lan_resolution: lan };
}

function rollback_to(backup_id, steps) {
	push(steps, 'rollback');
	let restored = restore_snapshot(SNAPSHOT_NAME, backup_id);
	if (!restored.ok) {
		push(steps, 'rollback_failed');
		return { ok: false, error: 'rollback' };
	}
	push(steps, 'restored');
	if (!reload_dnsmasq()) {
		push(steps, 'reload_restored_failed');
		return { ok: false, error: 'reload_rollback' };
	}
	push(steps, 'reloaded');
	let check = basic_verify();
	push(steps, check.ok ? 'rollback_verified' : 'rollback_unverified');
	return { ok: true };
}

function connect_only(options) {
	if (type(options) != 'object') options = {};
	return options.connect_only === true || options.mode == 'connect-only' || options.mode == 'connect_only';
}

function fallback_requested(options) {
	if (type(options) != 'object') return false;
	return options.fallback === true || type(options.fallback) == 'object';
}

function restore_plan(options) {
	if (connect_only(options)) {
		return {
			ok: true, blockers: [], warnings: [], restore_available: false,
			external_changes: false, fallback_required: false,
			reason: null, _noop: true
		};
	}
	let info = analyze();
	let record = info._tx;
	let owned = info._owned;
	// Only a transaction that currently owns DNS may restore its backup.
	let backup_ok = owned && backup_available(record);
	let external = info.external_changes;
	let fallback_required = !backup_ok || external;
	let blockers = [], warnings = [];
	if (external) push(warnings, 'external_changes');
	if (!backup_ok) push(warnings, 'no_prior_dns');
	let fallback_ok = false;
	let independent = !info._points_to_adguard;
	if (fallback_required) {
		if (!fallback_requested(options)) {
			push(blockers, external ? 'external_changes' : 'no_prior_dns');
			push(blockers, 'fallback_required');
		} else {
			let check = basic_verify();
			fallback_ok = independent && check.ok;
			if (!fallback_ok) {
				push(blockers, 'fallback_unverified');
				if (!independent) push(blockers, 'fallback_points_to_adguard');
			}
		}
	}
	let ok = length(blockers) == 0;
	return {
		ok: ok,
		blockers: blockers,
		warnings: warnings,
		restore_available: backup_ok,
		external_changes: external,
		fallback_required: fallback_required,
		reason: ok ? null : blockers[0],
		_fallback_ok: fallback_ok,
		_backup_id: backup_id_from_tx(record),
		_owned: info._owned,
		_noop: false
	};
}

export function detect() {
	return public_detect(analyze());
};

export function plan_enable() {
	let info = analyze();
	let p = plan(info);
	return {
		ok: p.ok,
		blockers: p.blockers,
		warnings: p.warnings,
		changes: p.changes,
		dns_impact: p.dns_impact,
		restore_available: p.restore_available,
		reason: p.reason
	};
};

export function verify() {
	return verify_result();
};

export function verify_resolution() {
	return basic_verify();
};

function write_managed(info) {
	let target = target_server(info);
	let delete_r = run([ UCI, '-q', 'delete', 'dhcp.@dnsmasq[0].server' ]);
	if (delete_r.rc != 0 && delete_r.rc != 1) return false;
	if (run([ UCI, '-q', 'add_list', 'dhcp.@dnsmasq[0].server=' + target ]).rc != 0) return false;
	if (run([ UCI, '-q', 'set', 'dhcp.@dnsmasq[0].noresolv=1' ]).rc != 0) return false;
	if (run([ UCI, '-q', 'commit', 'dhcp' ]).rc != 0) return false;
	return true;
}

function set_dns_owned(owned) {
	let entry = service('adguard');
	if (type(entry) != 'object') entry = {};
	let next = {
		mode: entry.mode,
		origin: entry.origin,
		account_owned: entry.account_owned === true,
		config_owned: entry.config_owned === true,
		dns_owned: owned
	};
	return set_service('adguard', next).ok === true;
}

function settle_failed_attempt(reconfigure, prior_tx, backup_id, rolled) {
	if (reconfigure) {
		if (prior_tx) begin_tx(TX_NAME, prior_tx);
		return;
	}
	update_tx(TX_NAME, { state: 'rolled_back', backup_id: backup_id, rolled_back_at: time() });
	if (rolled.ok) finish_tx(TX_NAME);
}

export function capture_and_apply() {
	let steps = [];
	let info = analyze();
	let p = plan(info);
	if (!p.ok) {
		return {
			ok: false, error: p.blockers[0], reason: p.reason,
			backup_id: backup_id_from_tx(info._tx), verified: false, steps: steps
		};
	}
	if (p._already && info._owned) {
		let existing_id = backup_id_from_tx(info._tx);
		let check = verify_result();
		if (check.ok) {
			push(steps, 'already_managed');
			return { ok: true, error: null, reason: null, backup_id: existing_id, verified: true, steps: steps, verification: check };
		}
		if (!existing_id || !backup_available(info._tx)) {
			return { ok: false, error: 'verify', reason: 'DNS verification failed and no backup is available', backup_id: existing_id, verified: false, steps: steps, verification: check };
		}
		let rolled = rollback_to(existing_id, steps);
		let cleared = false;
		if (rolled.ok) {
			cleared = set_dns_owned(false);
			if (cleared) {
				update_tx(TX_NAME, { state: 'rolled_back', backup_id: existing_id, rolled_back_at: time() });
				finish_tx(TX_NAME);
			} else {
				push(steps, 'ownership_rollback_failed');
				update_tx(TX_NAME, { state: 'rolled_back', backup_id: existing_id, rolled_back_at: time(), ownership_failed: true });
			}
		}
		return { ok: false, error: 'verify', reason: 'DNS verification failed; prior DNS restored', backup_id: existing_id, verified: false, steps: steps, verification: check, rolled_back: rolled.ok && cleared };
	}
	if (p._already && !info._owned) {
		return { ok: false, error: 'external_changes', reason: 'DNS already points to AdGuard without EasyWRT ownership', backup_id: null, verified: false, steps: steps };
	}

	let reconfigure = info._owned === true;
	let prior_tx = info._tx;
	let safety_id = null;
	if (reconfigure) {
		let safety = snapshot(SNAPSHOT_NAME, 'dnsmasq before reconfiguration', DHCP_PATHS);
		if (!safety.ok) {
			return { ok: false, error: 'backup', reason: 'Could not save the current DNS settings', backup_id: backup_id_from_tx(info._tx), verified: false, steps: steps };
		}
		safety_id = safety.id;
		push(steps, 'safety');
	}
	// Keep an existing verified pre-change backup across interrupted attempts.
	let backup_id = backup_id_from_tx(info._tx);
	let reusable = info._tx && (info._tx.state == 'applying' ||
		(info._tx.state == 'applied' && info._owned));
	let backup_ok = reusable && backup_id && backup_available(info._tx);
	if (!backup_ok && !reconfigure) {
		let snap = snapshot(SNAPSHOT_NAME, 'dnsmasq prior DNS', DHCP_PATHS);
		if (!snap.ok) {
			return { ok: false, error: 'backup', reason: 'Could not save the current DNS settings', backup_id: null, verified: false, steps: steps };
		}
		backup_id = snap.id;
		let verified_backup = verify_snapshot(SNAPSHOT_NAME, backup_id);
		if (!verified_backup.ok) {
			return { ok: false, error: 'backup_verify', reason: 'Saved DNS settings could not be verified', backup_id: backup_id, verified: false, steps: steps };
		}
	}
	push(steps, 'backup');
	let rollback_id = reconfigure ? safety_id : backup_id;
	let started = begin_tx(TX_NAME, {
		state: 'applying', backup_id: backup_id,
		started: time(), target: target_server(info), adguard_port: info._adguard_port
	});
	if (!started.ok) {
		return { ok: false, error: 'transaction', reason: 'Could not record the DNS change', backup_id: backup_id, verified: false, steps: steps };
	}

	if (!write_managed(info)) {
		push(steps, 'write_failed');
		let rolled = rollback_to(rollback_id, steps);
		settle_failed_attempt(reconfigure, prior_tx, backup_id, rolled);
		return { ok: false, error: 'write', reason: 'Could not save dnsmasq settings', backup_id: backup_id, verified: false, steps: steps, rolled_back: rolled.ok };
	}
	push(steps, 'write');
	if (!reload_dnsmasq()) {
		push(steps, 'reload_failed');
		let rolled = rollback_to(rollback_id, steps);
		settle_failed_attempt(reconfigure, prior_tx, backup_id, rolled);
		return { ok: false, error: 'reload', reason: 'dnsmasq did not reload', backup_id: backup_id, verified: false, steps: steps, rolled_back: rolled.ok };
	}
	push(steps, 'reload');

	let check = verify_result();
	if (!check.ok) {
		push(steps, 'verify_failed');
		let rolled = rollback_to(rollback_id, steps);
		settle_failed_attempt(reconfigure, prior_tx, backup_id, rolled);
		return {
			ok: false, error: 'verify', reason: 'DNS verification failed; prior DNS restored',
			backup_id: backup_id, verified: false, steps: steps, verification: check, rolled_back: rolled.ok
		};
	}
	push(steps, 'verify');
	if (!set_dns_owned(true)) {
		push(steps, 'ownership_failed');
		let rolled = rollback_to(rollback_id, steps);
		settle_failed_attempt(reconfigure, prior_tx, backup_id, rolled);
		return { ok: false, error: 'ownership', reason: 'Could not record DNS ownership', backup_id: backup_id, verified: false, steps: steps, rolled_back: rolled.ok };
	}
	let after = analyze();
	let updated = update_tx(TX_NAME, {
		state: 'applied', backup_id: backup_id, applied_digest: after.current_digest,
		applied_at: time(), target: target_server(info)
	});
	if (!updated.ok) {
		push(steps, 'transaction_update_failed');
		let rolled = rollback_to(rollback_id, steps);
		if (reconfigure) {
			settle_failed_attempt(true, prior_tx, backup_id, rolled);
			return { ok: false, error: 'transaction', reason: 'Could not finish recording the DNS change', backup_id: backup_id, verified: false, steps: steps, rolled_back: rolled.ok };
		}
		let cleared = rolled.ok ? set_dns_owned(false) : false;
		if (rolled.ok && cleared) finish_tx(TX_NAME);
		else if (rolled.ok) push(steps, 'ownership_rollback_failed');
		return { ok: false, error: 'transaction', reason: 'Could not finish recording the DNS change', backup_id: backup_id, verified: false, steps: steps, rolled_back: rolled.ok && cleared };
	}
	push(steps, 'applied');
	return { ok: true, error: null, reason: null, backup_id: backup_id, verified: true, steps: steps, verification: check };
};

export function plan_restore(options) {
	let p = restore_plan(options);
	return {
		ok: p.ok,
		blockers: p.blockers,
		warnings: p.warnings,
		restore_available: p.restore_available,
		external_changes: p.external_changes,
		fallback_required: p.fallback_required,
		reason: p.reason
	};
};

function restore_failed_after_restore(safety_id, error, reason) {
	let recovered = restore_snapshot(SNAPSHOT_NAME, safety_id);
	let reloaded = reload_dnsmasq();
	if (recovered.ok && reloaded)
		return {
			ok: false, error: error, reason: reason,
			restored: false, verified: false, preserved_external: false,
			partial: false, recovery: null
		};
	let recovery = [];
	if (!recovered.ok) {
		if (type(recovered.recovery) == 'array' && length(recovered.recovery))
			for (let item in recovered.recovery) push(recovery, item);
		else
			push(recovery, { target: DHCP_CONFIG, error: recovered.error || 'restore' });
	}
	if (!reloaded) push(recovery, { target: DHCP_CONFIG, error: 'reload' });
	return {
		ok: false, error: error,
		reason: reason + '; the previous DNS settings could not be fully restored',
		restored: false, verified: false, preserved_external: false,
		partial: true, recovery: recovery
	};
}

export function restore_prior(options) {
	if (connect_only(options)) {
		return {
			ok: true, error: null, reason: 'connect-only does not change DNS',
			restored: false, verified: true, preserved_external: false, noop: true
		};
	}
	let p = restore_plan(options);
	if (!p.ok) {
		return {
			ok: false, error: p.blockers[0], reason: p.reason,
			restored: false, verified: false, preserved_external: false
		};
	}
	// Explicit verified fallback: keep the current (external or imported) DNS
	// untouched after confirming it resolves locally and from the LAN.
	if (p.fallback_required) {
		let check = basic_verify();
		let info = analyze();
		if (!check.ok || info._points_to_adguard) {
			return {
				ok: false, error: 'fallback_unverified',
				reason: info._points_to_adguard ? 'Current DNS still points to AdGuard Home' : 'Current DNS does not resolve',
				restored: false, verified: false, preserved_external: true
			};
		}
		if (p._owned && !set_dns_owned(false)) {
			return {
				ok: false, error: 'ownership', reason: 'Could not clear DNS ownership',
				restored: false, verified: true, preserved_external: true
			};
		}
		let record = tx();
		if (record && type(record) == 'object') {
			update_tx(TX_NAME, { state: 'released_external', released_at: time(), backup_id: null });
		}
		return {
			ok: true, error: null, reason: 'External DNS preserved with verified fallback',
			restored: false, verified: true, preserved_external: true, fallback: true
		};
	}

	let backup_id = p._backup_id;
	if (!backup_id) {
		return { ok: false, error: 'no_prior_dns', reason: 'No saved prior DNS configuration', restored: false, verified: false, preserved_external: false };
	}
	// Keep the working managed configuration so a failed restore does not strand DNS.
	let safety = snapshot(SNAPSHOT_NAME, 'dnsmasq before restore', DHCP_PATHS);
	if (!safety.ok) {
		return { ok: false, error: 'safety', reason: 'Could not save the current DNS settings before restore', restored: false, verified: false, preserved_external: false };
	}
	let restored = restore_snapshot(SNAPSHOT_NAME, backup_id);
	if (!restored.ok) {
		return {
			ok: false, error: 'restore', reason: 'Saved DNS settings could not be restored',
			restored: false, verified: false, preserved_external: false,
			partial: restored.partial === true,
			recovery: type(restored.recovery) == 'array' ? restored.recovery : null
		};
	}
	if (!reload_dnsmasq())
		return restore_failed_after_restore(safety.id, 'reload', 'dnsmasq did not reload after restore');
	let check = basic_verify();
	if (!check.ok)
		return restore_failed_after_restore(safety.id, 'verify', 'Prior DNS did not resolve; restored previous settings');
	if (!set_dns_owned(false))
		return restore_failed_after_restore(safety.id, 'ownership', 'Could not clear DNS ownership; previous settings restored');
	update_tx(TX_NAME, { state: 'restored', backup_id: null, restored_at: time() });
	return {
		ok: true, error: null, reason: null,
		restored: true, verified: true, preserved_external: false
	};
};
