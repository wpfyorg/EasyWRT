// cortex.sqm: bounded Smart Queue (sqm-scripts + CAKE) inventory, reviewed
// ownership writes and live tc verification for the EasyWRT panel.
//
// Upstream sqm-scripts owns tc, IFB and its init/hotplug lifecycle. This
// module only edits owned sections of /etc/config/sqm, snapshots first and
// verifies the live root/ingress queues afterwards. External queues stay
// read-only. Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';
import { cursor } from 'uci';
import { autorate_state, ifb_name, autorate_for_iface } from 'cortex.autorate_scan';
import { has_linebreak } from 'cortex.common';
import { review as review_autorate, apply_unlocked as apply_autorate_unlocked } from 'cortex.sqm_autorate';
import { job_status } from 'cortex.sqm_job';
import {
	service, set_service, snapshot, delete_snapshot, verify_snapshot, sha256_file, sha256_text,
	restore_snapshot, begin_tx, update_tx, finish_tx, read_tx, TX_DIR
} from 'cortex.service_ownership';

const SERVICE = 'sqm';
const CONFIG_DIR = '/etc/config';
const RPCD_UCI_DIR = '/var/run/rpcd';
const TX_UCI_DIR = TX_DIR + '/sqm-uci';
const SQM_CONFIG = '/etc/config/sqm';
const NETWORK_CONFIG = '/etc/config/network';
const FIREWALL_CONFIG = '/etc/config/firewall';
const SQM_INIT = '/etc/init.d/sqm';
const INIT = '/etc/init.d/easywrt-cake-autorate';
const RC_DIR = '/etc/rc.d';
const TC_PATHS = [ '/sbin/tc', '/usr/sbin/tc', '/usr/bin/tc', '/bin/tc' ];
const WAN_RE = /^[A-Za-z0-9_]{1,32}$/;
const IFACE_RE = /^[A-Za-z0-9_.:@-]{1,32}$/;
const ID_RE = /^[A-Za-z0-9_]{1,64}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const ACTIONS = [ 'enable', 'update', 'disable' ];
const MAX_RATE_KBIT = 10000000;
const MAX_QUEUES = 32;

let config_lock_fd = null;

function sh(cmd) {
	let prefix = config_lock_fd != null ? 'exec ' + config_lock_fd + '>&-; ' : '';
	let p = fs.popen(prefix + cmd, 'r');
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
		if (fs.access(p, 'x')) return p;
	return null;
}

function file_state(path) {
	let st = fs.lstat(path);
	if (!st) return 'absent';
	if (st.type != 'file') return 'notfile';
	let h = sha256_file(path);
	return h ? 'file:' + h : 'unreadable';
}

function scalar(v) {
	if (type(v) == 'array') return v[0] ?? '';
	return v ?? '';
}

function load_sections(config, kind) {
	let c = cursor(CONFIG_DIR);
	let out = [];
	if (!c.load(config)) return out;
	c.foreach(config, kind, (s) => push(out, s));
	return out;
}

function read_queues() {
	return load_sections('sqm', 'queue');
}

function section_digest(s) {
	let keys_list = [];
	for (let k in keys(s)) {
		if (k == '.name' || k == '.type' || k == '.index' || k == '.anonymous') continue;
		push(keys_list, k);
	}
	sort(keys_list);
	let text = '';
	for (let k in keys_list)
		text += k + '=' + sprintf('%J', s[k]) + '\n';
	return sha256_text(text);
}

function ownership_entry() {
	let e = null;
	try { e = service(SERVICE); } catch (err) { e = null; }
	if (type(e) != 'object') e = {};
	let queues = {};
	if (type(e.queues) == 'object') {
		for (let k, v in e.queues)
			if (!has_linebreak(k) && match(k, ID_RE) && type(v) == 'string' &&
			    !has_linebreak(v) && match(v, SHA_RE))
				queues[k] = v;
	}
	return {
		mode: e.mode ?? 'unknown',
		origin: e.origin ?? null,
		queues: queues,
		enabled_by_us: e.enabled_by_us === true,
		raw: e
	};
}

function clone_entry(entry) {
	let out = {};
	for (let k, v in (entry?.raw ?? {}))
		out[k] = v;
	return out;
}

function save_ownership(entry, queues, enabled_by_us, origin) {
	let next = clone_entry(entry);
	next.mode = 'managed';
	next.origin = origin ?? entry.origin ?? 'new';
	next.queues = queues;
	next.enabled_by_us = enabled_by_us === true;
	let r;
	try { r = set_service(SERVICE, next); } catch (err) { r = { ok: false, error: 'write' }; }
	return !!(r && r.ok === true);
}

function queue_view(s, owned_map) {
	let sid = s['.name'];
	let digest = owned_map?.[sid] ? section_digest(s) : null;
	let owned = type(owned_map) == 'object' && type(owned_map[sid]) == 'string';
	let drifted = owned && owned_map[sid] != digest;
	return {
		id: sid,
		interface: scalar(s.interface),
		enabled: scalar(s.enabled) == '1',
		download: scalar(s.download),
		upload: scalar(s.upload),
		qdisc: scalar(s.qdisc),
		script: scalar(s.script),
		owned: owned,
		drifted: drifted,
		external: !owned,
		digest: digest
	};
}

function queue_views(owned_map) {
	let out = [];
	for (let s in read_queues()) push(out, queue_view(s, owned_map));
	return out;
}

function network_wan(name) {
	if (type(name) != 'string' || has_linebreak(name) || !match(name, WAN_RE)) return { error: 'wan' };
	let internet = false;
	for (let zone in load_sections('firewall', 'zone')) {
		if (zone.name != 'wan') continue;
		let nets = type(zone.network) == 'array' ? zone.network : split(zone.network ?? '', /\s+/);
		if (index(nets, name) >= 0) internet = true;
	}
	if (!internet) return { error: 'zone' };
	let c = cursor(CONFIG_DIR);
	if (!c.load('network')) return { error: 'wan' };
	let sec = null;
	c.foreach('network', 'interface', (s) => { if (s['.name'] == name) sec = s; });
	if (!sec) return { error: 'wan' };
	let proto = scalar(sec.proto);
	if (index([ 'dhcp', 'static', 'pppoe' ], proto) < 0) return { error: 'proto' };
	let iface;
	if (proto == 'pppoe') {
		iface = 'pppoe-' + name;
	} else {
		let dev = sec.device ?? sec.ifname ?? '';
		if (type(dev) == 'array') dev = dev[0] ?? '';
		iface = '' + dev;
	}
	if (!iface || has_linebreak(iface) || length(iface) > 15 || !match(iface, /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/)) return { error: 'device' };
	return { name: name, proto: proto, device: scalar(sec.device ?? sec.ifname), iface: iface };
}

function parse_rate_mbit(v) {
	if (type(v) != 'string' || has_linebreak(v) || !match(v, /^[0-9]{1,5}(\.[0-9]{1,3})?$/)) return null;
	let parts = split(v, '.');
	let whole = int(parts[0], 10);
	if (whole > 10000) return null;
	let frac = parts[1] ?? '';
	while (length(frac) < 3) frac += '0';
	let kbit = whole * 1000 + int(frac, 10);
	if (kbit > MAX_RATE_KBIT) return null;
	return { kbit: kbit, text: sprintf('%d', kbit) };
}

function valid_iface(v) {
	return type(v) == 'string' && !has_linebreak(v) && !!match(v, IFACE_RE);
}

function ingress_ifb(iface, tc) {
	if (!tc || !valid_iface(iface)) return null;
	let f = sh(shq(tc) + ' filter show dev ' + shq(iface) + ' ingress 2>/dev/null').out;
	let m = match(f, /(Redirect to device|to device)\s+([A-Za-z0-9_.:@-]+)/);
	return (m && valid_iface(m[2])) ? m[2] : null;
}

function autorate_restart_conflict(ar, queues, tc, by_id) {
	if (!ar || !length(ar.instances)) return null;
	for (let q in queues) {
		if (!q.enabled) continue;
		let obs_ifb = by_id?.[q.id]?.ifb ?? (tc ? ingress_ifb(q.interface, tc) : null);
		let m = autorate_for_iface(ar, q.interface, obs_ifb);
		/* managed instances are restarted after SQM reloads; stopped ones have no live rates */
		if (m?.running && !m.managed) return { queue: q, autorate: m };
	}
	return null;
}

function tx_autorate_match(ar, tx, tc, by_id) {
	if (!ar || !length(ar.instances) || !tx) return null;
	let ifaces = [];
	if (tx.after?.interface) push(ifaces, tx.after.interface);
	if (tx.before?.interface && tx.before.interface != tx.after?.interface) push(ifaces, tx.before.interface);
	for (let tif in ifaces) {
		let obs_ifb = null;
		if (by_id) {
			if (tx.section && by_id[tx.section]?.interface == tif && by_id[tx.section]?.ifb) {
				obs_ifb = by_id[tx.section].ifb;
			} else {
				for (let sid, o in by_id) {
					if (o?.interface == tif && o?.ifb) { obs_ifb = o.ifb; break; }
				}
			}
		}
		if (!obs_ifb && tc) obs_ifb = ingress_ifb(tif, tc);
		let ar_match = autorate_for_iface(ar, tif, obs_ifb);
		if (ar_match) return { iface: tif, autorate: ar_match };
	}
	return null;
}

function service_enabled() {
	let names = fs.lsdir(RC_DIR) ?? [];
	for (let n in names)
		if (match(n, /^S[0-9]+sqm$/)) return true;
	return false;
}

function init_call(action) {
	if (!fs.access(SQM_INIT, 'x')) return { ok: false, missing: true };
	let r = sh(shq(SQM_INIT) + ' ' + action + ' >/dev/null 2>&1');
	return { ok: r.rc == 0 };
}

function set_service_enabled(want) {
	if (!fs.access(SQM_INIT, 'x')) return false;
	if (service_enabled() == want) return true;
	let r = init_call(want ? 'enable' : 'disable');
	return r.ok && service_enabled() == want;
}

function offload_state() {
	let defaults = null;
	try {
		let c = cursor(CONFIG_DIR);
		if (c.load('firewall'))
			c.foreach('firewall', 'defaults', (s) => { if (!defaults) defaults = s; });
	} catch (err) { defaults = null; }
	let sw = scalar(defaults?.flow_offloading) == '1';
	let hw = scalar(defaults?.flow_offloading_hw) == '1';
	let nft = find_tool([ '/usr/sbin/nft', '/sbin/nft' ]);
	let live = nft && match(sh(shq(nft) + ' list flowtables 2>/dev/null').out, /flowtable/);
	return { sw, hw, live: !!live, risk: sw || hw || !!live };
}

function parse_tc_qdisc(out) {
	let root_kind = null, ingress = false, traffic = false, in_cake = false;
	for (let raw in split(out ?? '', '\n')) {
		let line = trim(raw);
		if (!line) continue;
		let toks = split(line, /\s+/);
		if (toks[0] == 'qdisc' && length(toks) >= 3) {
			in_cake = toks[1] == 'cake';
			let kind = toks[1];
			if (kind == 'ingress' || kind == 'clsact') ingress = true;
			let rest = join(' ', slice(toks, 2));
			if (match(rest, /(^|\s)root(\s|$)/)) root_kind = kind;
		}
		let m = match(line, /^Sent\s+([0-9]+)\s+bytes/);
		if (in_cake && m && int(m[1], 10) > 0) traffic = true;
	}
	return { root_kind: root_kind, ingress: ingress, traffic: traffic };
}

function observe_queue(q, tc) {
	let base = { id: q.id, interface: q.interface, root: false, ingress: false, ifb: null, ifb_live: false, live: false, traffic: false };
	if (!q.enabled || !tc || !valid_iface(q.interface)) return base;
	let root = parse_tc_qdisc(sh(shq(tc) + ' -s qdisc show dev ' + shq(q.interface) + ' 2>/dev/null').out);
	base.root = root.root_kind == 'cake';
	base.ingress = root.ingress;
	base.traffic = root.traffic;
	if (root.ingress) {
		let f = sh(shq(tc) + ' filter show dev ' + shq(q.interface) + ' ingress 2>/dev/null').out;
		let m = match(f, /(Redirect to device|to device)\s+([A-Za-z0-9_.:@-]+)/);
		if (m && match(m[2], IFACE_RE)) {
			base.ifb = m[2];
			let ifb = parse_tc_qdisc(sh(shq(tc) + ' -s qdisc show dev ' + shq(m[2]) + ' 2>/dev/null').out);
			base.ifb_live = ifb.root_kind == 'cake';
			base.traffic = base.traffic || ifb.traffic;
		}
	}
	let need_ifb = int(q.download || '0', 10) > 0;
	let need_root = int(q.upload ?? '1', 10) > 0;
	base.live = (need_root || need_ifb) && (!need_root || base.root) && (!need_ifb || base.ifb_live);
	return base;
}

function current_base(entry, action, wan, after) {
	return sha256_text(sprintf('%J', {
		sqm: file_state(SQM_CONFIG), network: file_state(NETWORK_CONFIG), firewall: file_state(FIREWALL_CONFIG),
		owned: entry.queues, enabled: service_enabled(), action, wan, after
	}));
}

function recovery_matches(tx, hash) {
	return !!tx && (hash === tx.after_hash || (tx.state != 'applied' && hash === tx.before_hash));
}

export const status = function() {
	let entry = ownership_entry();
	let queues = queue_views(entry.queues);
	let tc = find_tool(TC_PATHS);
	let offload = offload_state();
	let ar = autorate_state();
	let observed = [];
	let by_id = {};
	for (let q in queues) {
		let o = observe_queue(q, tc);
		push(observed, o);
		by_id[q.id] = o;
	}
	let owned = [], external = [], drifted = [], orphans = [];
	for (let q in queues) {
		if (q.owned) push(owned, q);
		else push(external, q);
		if (q.drifted) push(drifted, q);
	}
	for (let sid in keys(entry.queues)) {
		let found = false;
		for (let q in queues) if (q.id == sid) found = true;
		if (!found) push(orphans, sid);
	}
	let problem = null;
	if (length(orphans) || length(drifted)) problem = 'drift';
	else if (length(filter(external, (q) => q.enabled))) problem = 'external';
	else if (length(queues) && !tc) problem = 'tc_unavailable';
	else if (length(owned)) {
		for (let q in owned)
			if (q.enabled && !by_id[q.id]?.live) { problem = 'not_running'; break; }
	}
	let tx = read_tx(SERVICE);
	let recoverable = !!(tx && (tx.snapshot || tx.had_config === false) && recovery_matches(tx, file_state(SQM_CONFIG)));
	if (recoverable && (tx_autorate_match(ar, tx, tc, by_id) || autorate_restart_conflict(ar, queues, tc, by_id)))
		recoverable = false;
	let mode = entry.mode == 'managed' || length(owned) ? 'managed' : (length(queues) ? 'external' : 'unknown');
	let j = job_status();
	let out_queues = [];
	for (let q in queues) {
		let o = by_id[q.id] ?? { id: q.id, interface: q.interface, root: false, ingress: false, ifb: null, ifb_live: false, live: false, traffic: false };
		let copy = {};
		for (let k, v in q) copy[k] = v;
		copy.observed = o;
		copy.autorate = autorate_for_iface(ar, q.interface, o?.ifb);
		push(out_queues, copy);
	}
	return {
		ok: true,
		available: fs.lstat(SQM_CONFIG) != null || !!fs.access(SQM_INIT, 'x'),
		/* the settings file stays behind when the package is removed */
		installed: !!fs.access(SQM_INIT, 'x'),
		service_enabled: service_enabled(),
		autorate: ar,
		configured: {
			queues: out_queues,
			owned: length(owned) > 0,
			external: length(external) > 0,
			mixed: length(owned) > 0 && length(external) > 0,
			orphans: orphans
		},
		ownership: { mode: mode, origin: entry.origin ?? null, enabled_by_us: entry.enabled_by_us === true },
		observed: { tc: !!tc, offload: offload, queues: observed },
		problem: problem,
		recoverable: recoverable,
		base: current_base(entry), restore_wan: recoverable ? tx.wan : null,
		busy: j.busy,
		job: j.job
	};
};

function add_blocker(list, text) {
	if (text && index(list, text) < 0) push(list, text);
}

function fail_result(action, options, blockers, warnings, steps, extra) {
	let out = {
		ok: false,
		service: SERVICE,
		action: action ?? null,
		wan: options?.wan ?? null,
		blockers: blockers ?? [],
		warnings: warnings ?? [],
		steps: steps ?? [],
		can_apply: false,
		reason: (blockers && blockers[0]) || null,
		error: extra?.error ?? 'blocked',
		requires_confirm: true
	};
	for (let k, v in (extra ?? {})) out[k] = v;
	return out;
}

function staged() {
	for (let name in [ 'sqm', 'network', 'firewall' ])
		if (fs.lstat('/tmp/.uci/' + name)?.size) return true;
	let entries = [];
	try { entries = fs.lsdir(RPCD_UCI_DIR) ?? []; } catch (e) { entries = []; }
	for (let entry in entries) {
		if (substr(entry, 0, 4) != 'uci-') continue;
		for (let name in [ 'sqm', 'network', 'firewall' ]) {
			let st = fs.lstat(RPCD_UCI_DIR + '/' + entry + '/' + name);
			if (st && st.type == 'file' && st.size > 0) return true;
		}
	}
	return false;
}

function config_mode() {
	let st = fs.lstat(SQM_CONFIG);
	if (!st) return 0o600;
	if (st.type != 'file' || st.nlink != 1) return null;
	return st.mode & 0o777;
}

export const review = function(action, options) {
	options = (type(options) == 'object' && options) ? options : {};
	let blockers = [], warnings = [], steps = [];
	if (type(action) != 'string' || index(ACTIONS, action) < 0)
		return fail_result(action, options, [ 'Unsupported Smart Queue action.' ], warnings, steps, { error: 'invalid_action' });
	let entry = ownership_entry();
	let queues = queue_views(entry.queues);
	let current = read_tx(SERVICE);
	if (current && current.state != 'applied') add_blocker(blockers, 'Recover the previous change before editing Smart Queues.');
	let config = cursor(CONFIG_DIR);
	if (fs.lstat(SQM_CONFIG) && (config_mode() == null || !config.load('sqm')))
		add_blocker(blockers, 'The existing Smart Queue configuration is not readable.');
	if (staged())
		add_blocker(blockers, 'Apply or revert pending network, firewall or SQM settings first.');
	if (length(queues) >= MAX_QUEUES && action == 'enable') add_blocker(blockers, 'Too many queues to manage here.');
	let wanName = options.wan;
	let net = network_wan(wanName);
	if (net.error) add_blocker(blockers, 'Choose an existing Internet connection with a supported protocol.');
	if (!fs.access(SQM_INIT, 'x')) add_blocker(blockers, 'SQM is not installed.');
	let tc = find_tool(TC_PATHS);
	if (!tc) add_blocker(blockers, 'Traffic control (tc) is not available.');
	let external = [], drifted = [];
	for (let q in queues) {
		if (q.external) push(external, q);
		if (q.owned && q.drifted) push(drifted, q);
	}
	let orphans = [];
	for (let sid in keys(entry.queues)) {
		let found = false;
		for (let q in queues) if (q.id == sid) found = true;
		if (!found) push(orphans, sid);
	}
	if (length(filter(external, (q) => q.enabled))) add_blocker(blockers, 'Existing Smart Queue settings are managed outside EasyWRT. Use LuCI\'s SQM page or remove them first.');
	if (length(drifted) || length(orphans)) add_blocker(blockers, 'Smart Queue settings changed outside EasyWRT. Recover or review them in native LuCI first.');
	let offload = offload_state();
	if (offload.risk) push(warnings, 'Firewall offloading is on. Offloaded traffic may skip the Smart Queue; change offloading separately in Firewall settings if every packet must be shaped.');
	let ar = autorate_state();
	let restart_conflict = autorate_restart_conflict(ar, queues, tc, null);
	let sid = null, iface = null, before = null, after = null;
	let rates = null;
	if (!net.error) {
		sid = 'ew_' + wanName;
		iface = net.iface;
		for (let q in queues)
			if (q.id == sid && q.owned) before = q;
		if (length(ar.instances)) {
			let obs_ifb = tc ? ingress_ifb(iface, tc) : null;
			let ar_match = autorate_for_iface(ar, iface, obs_ifb);
			let matchIface = iface;
			if (!ar_match && before?.interface && before.interface != iface) {
				let before_ifb = tc ? ingress_ifb(before.interface, tc) : null;
				ar_match = autorate_for_iface(ar, before.interface, before_ifb);
				matchIface = before.interface;
			}
			if (ar_match?.managed) {
				let can_off = action == 'disable' && type(options.wan) == 'string' &&
					review_autorate('disable', { wan: options.wan })?.can_apply === true;
				if (!can_off)
					add_blocker(blockers, 'Automatic speed is on for ' + matchIface + '. Turn off Automatic speed before changing or turning off its Smart Queue.');
			} else if (ar_match)
				add_blocker(blockers, 'The Smart Queue on ' + matchIface + ' is dynamically managed by cake-autorate (' + ar_match.instance + '). Manage rate bounds in cake-autorate instead of setting fixed rates here.');
			else if (restart_conflict)
				add_blocker(blockers, 'The Smart Queue on ' + restart_conflict.queue.interface + ' is dynamically managed by cake-autorate (' + restart_conflict.autorate.instance + '). Changing Smart Queues restarts SQM and would reset its dynamic rates. Stop cake-autorate first, then start it again afterwards.');
		}
	}
	if (action == 'enable' || action == 'update') {
		let d = parse_rate_mbit(options.download);
		let u = parse_rate_mbit(options.upload);
		if (!d) add_blocker(blockers, 'Enter a download rate from 0 to 10000 Mbit/s with up to three decimals.');
		if (!u) add_blocker(blockers, 'Enter an upload rate from 0 to 10000 Mbit/s with up to three decimals.');
		if (d && u && d.kbit == 0 && u.kbit == 0)
			add_blocker(blockers, 'Set at least one rate above 0.');
		if (d && u) rates = { download: d.text, upload: u.text };
		if (action == 'update' && !before)
			add_blocker(blockers, 'No EasyWRT-managed Smart Queue exists for this connection.');
		if (action == 'enable' && before && before.enabled)
			add_blocker(blockers, 'Smart Queues are already on for this connection.');
		if (!net.error) {
			for (let q in queues) {
				if (q.id == sid) continue;
				if (q.enabled && q.interface == iface)
					add_blocker(blockers, 'Another Smart Queue already uses ' + iface + '.');
			}
			if (config.get('sqm', sid) && !before)
				add_blocker(blockers, 'The queue name is already in use.');
			if (tc && (!before?.enabled || before.interface != iface)) {
				let run = sh(shq(tc) + ' qdisc show dev ' + shq(iface) + ' 2>/dev/null');
				if (run.rc != 0) add_blocker(blockers, 'The Internet interface is not ready.');
				else if (match(run.out, /qdisc (ingress|clsact|cake|htb|hfsc) |qdisc \S+ [1-9a-f][0-9a-f]*: root/))
					add_blocker(blockers, 'Another traffic controller is already attached to this interface.');
			}
			if (rates) {
				after = { id: sid, interface: iface, enabled: true, download: rates.download, upload: rates.upload, qdisc: 'cake', script: 'piece_of_cake.qos' };
				push(steps, 'Save the Smart Queue settings for ' + wanName + ' on ' + iface);
				push(steps, 'Reload the SQM service');
				push(steps, 'Check the live queue on ' + iface);
			}
		}
	} else if (action == 'disable') {
		if (!before)
			add_blocker(blockers, 'No EasyWRT-managed Smart Queue exists for this connection.');
		else if (!before.enabled)
			add_blocker(blockers, 'Smart Queues are already off for this connection.');
		else {
			after = { id: sid, interface: before.interface, enabled: false, download: before.download, upload: before.upload, qdisc: before.qdisc, script: before.script };
			push(steps, 'Turn off the Smart Queue for ' + wanName);
			push(steps, 'Reload the SQM service');
			push(steps, 'Check that the live queue on ' + before.interface + ' is gone');
		}
	}
	let base = !length(blockers) ? current_base(entry, action, wanName, after) : null;
	if (!base && !length(blockers)) add_blocker(blockers, 'Could not verify the settings.');
	let out = {
		ok: length(blockers) == 0,
		service: SERVICE,
		action: action,
		wan: wanName ?? null,
		interface: iface,
		section: sid,
		base: base,
		before: before ? { id: before.id, interface: before.interface, enabled: before.enabled, download: before.download, upload: before.upload, qdisc: before.qdisc, script: before.script } : null,
		after: after,
		blockers: blockers,
		warnings: warnings,
		steps: steps,
		can_apply: length(blockers) == 0,
		reason: length(blockers) ? blockers[0] : null,
		requires_confirm: true
	};
	return out;
};

function private_uci_dir() {
	let st = fs.lstat(TX_UCI_DIR);
	if (!st) return !!(fs.mkdir(TX_UCI_DIR, 0o700) && fs.chmod(TX_UCI_DIR, 0o700));
	return st.type == 'directory' && !(st.mode & 0o077);
}

// Commit to a private copy so the exact new digest is durable before the live rename.
function write_queue(tx, fields, mode) {
	let path = TX_DIR + '/sqm';
	let raw = tx.had_config ? fs.readfile(SQM_CONFIG) : '';
	if (raw == null || fs.lstat(path) || fs.writefile(path, raw) !== length(raw)) return false;
	if (!private_uci_dir()) return false;
	fs.unlink(TX_UCI_DIR + '/sqm');
	let c = cursor(TX_DIR, TX_UCI_DIR);
	let ok = c.load('sqm');
	if (!tx.before) ok = ok && c.set('sqm', tx.section, 'queue');
	for (let k in keys(fields)) ok = ok && c.set('sqm', tx.section, k, fields[k]);
	if (!ok || !c.commit('sqm') || !fs.chmod(path, mode)) {
		fs.unlink(TX_UCI_DIR + '/sqm');
		return false;
	}
	tx.after_hash = file_state(path);
	return substr(tx.after_hash, 0, 5) == 'file:' && update_tx(SERVICE, { after_hash: tx.after_hash }).ok &&
		!staged() && config_mode() == mode && file_state(SQM_CONFIG) == tx.before_hash && fs.rename(path, SQM_CONFIG);
}

function finish_change(tx) {
	if (!finish_tx(SERVICE).ok) return false;
	if (tx.snapshot) delete_snapshot(SERVICE, tx.snapshot);
	fs.unlink(TX_DIR + '/sqm');
	fs.unlink(TX_UCI_DIR + '/sqm');
	return true;
}

function snapshot_before(label) {
	let st = fs.lstat(SQM_CONFIG);
	if (!st) return { ok: true, id: null, had_config: false };
	if (st.type != 'file') return { ok: false, error: 'file' };
	let r = snapshot(SERVICE, label, [ SQM_CONFIG ]);
	if (!r || r.ok !== true) return { ok: false, error: r?.error ?? 'snapshot' };
	return { ok: true, id: r.id, had_config: true };
}

function restart_managed_autorate() {
	if (!fs.access(INIT, 'x')) return true;
	let enabled = false;
	for (let n in (fs.lsdir(RC_DIR) ?? []))
		if (match(n, /^S[0-9]+easywrt-cake-autorate$/)) enabled = true;
	if (!enabled) return true;
	return sh(shq(INIT) + ' restart >/dev/null 2>&1').rc == 0;
}

function reload_service() {
	let r = init_call('restart');
	if (!r.ok) return false;
	return restart_managed_autorate();
}

function verify_after(action, sid, iface, download) {
	let tc = find_tool(TC_PATHS);
	if (!tc) return { ok: false, error: 'tc_unavailable' };
	let queues = queue_views({});
	let q = null;
	for (let x in queues) if (x.id == sid) { q = x; break; }
	if (!q) return { ok: false, error: 'missing' };
	if (action == 'disable') {
		let o = observe_queue({ id: sid, interface: iface, enabled: true, download: q.download }, tc);
		return (o.root || o.ifb_live) ? { ok: false, error: 'still_running' } : { ok: true };
	}
	let o = observe_queue({ id: sid, interface: iface, enabled: true, upload: q.upload, download: download ?? q.download }, tc);
	if (int(q.upload, 10) > 0 && !o.root) return { ok: false, error: 'root_missing' };
	if (int(download ?? q.download ?? '0', 10) > 0 && !(o.ifb && o.ifb_live)) return { ok: false, error: 'ingress_missing' };
	return { ok: true };
}

function restore_previous(tx, expected_hash) {
	if (file_state(SQM_CONFIG) != expected_hash) return { ok: false, error: 'drift' };
	let ar = autorate_state();
	if (length(ar.instances)) {
		let tc = find_tool(TC_PATHS);
		if (autorate_restart_conflict(ar, queue_views(ownership_entry().queues), tc, null))
			return { ok: false, error: 'autorate' };
	}
	if (!update_tx(SERVICE, { state: 'restoring' }).ok) return { ok: false, error: 'transaction' };
	let restored = expected_hash === tx.before_hash;
	if (!restored && tx.snapshot) {
		let v = verify_snapshot(SERVICE, tx.snapshot);
		if (!v || v.ok !== true) return { ok: false, error: 'snapshot' };
		let r = restore_snapshot(SERVICE, tx.snapshot);
		restored = !!(r && r.ok === true);
	} else if (!restored && tx.had_config === false) {
		let st = fs.lstat(SQM_CONFIG);
		restored = !st || (st.type == 'file' && fs.unlink(SQM_CONFIG));
	}
	if (!restored || (tx.before_hash && file_state(SQM_CONFIG) !== tx.before_hash)) return { ok: false, error: 'restore' };
	if (type(tx.prev_ownership) == 'object' && !set_service(SERVICE, tx.prev_ownership).ok)
		return { ok: false, error: 'ownership' };
	if (!set_service_enabled(tx.prev_service_enabled) || !reload_service()) return { ok: false, error: 'service' };
	if (tx.before?.enabled && !verify_after('enable', tx.section, tx.before.interface, tx.before.download).ok)
		return { ok: false, error: 'verify' };
	return { ok: true };
}

function section_for(list, sid) {
	for (let s in list) if (s['.name'] == sid) return s;
	return null;
}

function with_lock(fn) {
	let lock = fs.open(CONFIG_DIR, 'r');
	if (!lock || !lock.lock('xn')) {
		if (lock) lock.close();
		return { ok: false, error: 'lock', reason: 'Could not lock Smart Queue settings.' };
	}
	let prev = config_lock_fd;
	config_lock_fd = lock.fileno ? lock.fileno() : null;
	let result;
	try { result = fn(); }
	catch (e) { result = { ok: false, error: 'unexpected', reason: 'Check the queue and restore the previous settings if needed.' }; }
	config_lock_fd = prev;
	lock.close();
	return result;
}

function apply_locked(action, options) {
	options = (type(options) == 'object' && options) ? options : {};
	if (options.confirm !== true)
		return fail_result(action, options, [ 'Confirm the reviewed Smart Queue changes.' ], [], [], { error: 'confirmation_required' });
	let rv = review(action, options);
	if (!rv.can_apply)
		return fail_result(action, options, rv.blockers, rv.warnings, rv.steps, { error: 'blocked', base: rv.base });
	if (!rv.base || options.base !== rv.base)
		return fail_result(action, options, [ 'The Smart Queue state changed. Review the changes again.' ], rv.warnings, rv.steps, { error: 'stale' });
	let entry = ownership_entry();
	let prev_service = service_enabled();
	let previous = read_tx(SERVICE);
	let snap = snapshot_before('before-' + action);
	if (!snap.ok)
		return fail_result(action, options, [ 'The current Smart Queue configuration could not be saved for rollback.' ], rv.warnings, rv.steps, { error: 'snapshot' });
	let tx = {
		state: 'applying', action: action, wan: options.wan, section: rv.section,
		snapshot: snap.id, had_config: snap.had_config, before_hash: file_state(SQM_CONFIG),
		prev_ownership: clone_entry(entry), prev_service_enabled: prev_service,
		before: rv.before, after: rv.after
	};
	if (current_base(entry, action, options.wan, rv.after) !== rv.base || !begin_tx(SERVICE, tx).ok) {
		if (snap.id) delete_snapshot(SERVICE, snap.id);
		return fail_result(action, options, [ 'Could not save a recovery record. Review the change again.' ], [], [], { error: 'transaction' });
	}
	if (previous?.snapshot) delete_snapshot(SERVICE, previous.snapshot);
	let mode = config_mode();
	let failed = function(code, hash) {
		let undo = hash && restore_previous(tx, hash);
		if (undo?.ok) undo.ok = finish_change(tx);
		else update_tx(SERVICE, { state: 'failed' });
		let msg = undo?.ok ? 'Smart Queues could not be applied. The previous settings were restored.' :
			'Smart Queues could not be verified. Check the router before retrying.';
		return fail_result(action, options, [ msg ], rv.warnings, rv.steps, { error: code, partial: !undo?.ok });
	};
	let fields;
	if (action == 'disable') {
		fields = { enabled: '0' };
	} else {
		fields = {
			interface: rv.after.interface,
			enabled: '1',
			download: rv.after.download,
			upload: rv.after.upload,
			qdisc: 'cake',
			script: 'piece_of_cake.qos'
		};
	}
	if (mode == null || staged() || !write_queue(tx, fields, mode)) {
		let clean = finish_change(tx);
		return fail_result(action, options, [ clean ? 'Could not save the queue. No settings changed.' :
			'Could not clear the recovery record. Restore the previous settings before retrying.' ],
			rv.warnings, rv.steps, { error: clean ? 'config' : 'transaction', partial: !clean });
	}
	let after_hash = tx.after_hash;
	let new_queues = {};
	for (let k, v in entry.queues) new_queues[k] = v;
	let queues = read_queues(), saved = section_for(queues, rv.section);
	if (!saved) return failed('verify', after_hash);
	for (let k, v in fields) if (saved[k] !== v) return failed('verify', after_hash);
	new_queues[rv.section] = section_digest(saved);
	if (!new_queues[rv.section] || file_state(SQM_CONFIG) != after_hash) return failed('verify', after_hash);
	let active = length(filter(queues, (q) => q.enabled == '1')) > 0;
	let enabled_by_us = active && (entry.enabled_by_us || !prev_service);
	if (!update_tx(SERVICE, { after_queues: new_queues }).ok) return failed('transaction', after_hash);
	if (!save_ownership(entry, new_queues, enabled_by_us, entry.origin ?? 'new')) return failed('ownership', after_hash);
	if (!set_service_enabled(active || (prev_service && !entry.enabled_by_us)) || !reload_service())
		return failed('service', after_hash);
	let verify = verify_after(action, rv.section, rv.after.interface, rv.after.download);
	if (!verify.ok) return failed(verify.error, after_hash);
	if (!update_tx(SERVICE, { state: 'applied' }).ok) return failed('transaction', after_hash);
	let st = status();
	return {
		ok: true,
		service: SERVICE,
		action: action,
		wan: options.wan,
		section: rv.section,
		interface: rv.interface ?? rv.before?.interface,
		base: st.base,
		before: rv.before,
		after: rv.after,
		blockers: [],
		warnings: rv.warnings,
		steps: rv.steps,
		can_apply: false,
		reason: null,
		requires_confirm: false,
		snapshot: snap.id,
		status: st
	};
};

function kbit_to_mbit(v) {
	let n = int(v ?? '0', 10);
	let whole = int(n / 1000);
	let rem = n % 1000;
	if (!rem) return sprintf('%d', whole);
	return sprintf('%d.%s', whole, replace(sprintf('%03d', rem), /0+$/, ''));
}

function restore_autorate(wan, before) {
	let rates = {
		wan: wan,
		download_min: kbit_to_mbit(before.download_min), download_base: kbit_to_mbit(before.download_base), download_max: kbit_to_mbit(before.download_max),
		upload_min: kbit_to_mbit(before.upload_min), upload_base: kbit_to_mbit(before.upload_base), upload_max: kbit_to_mbit(before.upload_max)
	};
	let rv = review_autorate('enable', rates);
	if (!rv?.can_apply) return false;
	let r = apply_autorate_unlocked('enable', { wan: wan, download_min: rates.download_min, download_base: rates.download_base, download_max: rates.download_max, upload_min: rates.upload_min, upload_base: rates.upload_base, upload_max: rates.upload_max, base: rv.base, confirm: true });
	return r?.ok === true;
}

function disable_locked(options) {
	options = (type(options) == 'object' && options) ? options : {};
	if (options.confirm !== true)
		return fail_result('disable', options, [ 'Confirm the reviewed Smart Queue changes.' ], [], [], { error: 'confirmation_required' });
	let rv = review('disable', options);
	if (!rv.can_apply)
		return fail_result('disable', options, rv.blockers, rv.warnings, rv.steps, { error: 'blocked', base: rv.base });
	if (!rv.base || options.base !== rv.base)
		return fail_result('disable', options, [ 'The Smart Queue state changed. Review the changes again.' ], rv.warnings, rv.steps, { error: 'stale' });
	let arv = null;
	if (type(options.wan) == 'string') {
		arv = review_autorate('disable', { wan: options.wan });
		if (arv?.can_apply) {
			let off = apply_autorate_unlocked('disable', { wan: options.wan, base: arv.base, confirm: true });
			if (!off?.ok)
				return fail_result('disable', options, [ off?.blockers?.[0] ?? 'Automatic speed could not be turned off. Try again.' ], rv.warnings, rv.steps, { error: off?.error ?? 'autorate' });
		} else arv = null;
	}
	let result = apply_locked('disable', options);
	if (result?.ok || !arv) return result;
	if (restore_autorate(options.wan, arv.before)) return result;
	let blockers = type(result?.blockers) == 'array' ? result.blockers : [];
	push(blockers, 'Automatic speed could not be turned back on after Smart Queues failed. Check Automatic speed before retrying.');
	return fail_result('disable', options, blockers, rv.warnings, rv.steps, { error: 'autorate', partial: true });
}

export const apply = function(action, options) {
	if (action == 'disable')
		return with_lock(() => disable_locked(options));
	return with_lock(() => apply_locked(action, options));
};

export const disable = function(options) {
	return with_lock(() => disable_locked(options));
};

function recover_locked(options) {
	options = (type(options) == 'object' && options) ? options : {};
	if (options.confirm !== true)
		return fail_result('recover', options, [ 'Confirm restoring the previous Smart Queue settings.' ], [], [], { error: 'confirmation_required' });
	let tx = read_tx(SERVICE);
	if (!tx || !(tx.snapshot || tx.had_config === false))
		return fail_result('recover', options, [ 'No saved Smart Queue change is available to restore.' ], [], [], { error: 'missing' });
	let ar = autorate_state();
	let tc = length(ar.instances) ? find_tool(TC_PATHS) : null;
	let ar_match = tx_autorate_match(ar, tx, tc, null);
	if (ar_match?.autorate?.managed)
		return fail_result('recover', options, [
			'Automatic speed is on for ' + ar_match.iface + '. Turn off Automatic speed before restoring Smart Queue settings.'
		], [], [], { error: 'autorate' });
	if (ar_match)
		return fail_result('recover', options, [
			'The Smart Queue on ' + ar_match.iface + ' is dynamically managed by cake-autorate (' + ar_match.autorate.instance + '). Recovery was refused so fixed rates do not overwrite dynamic shaping.'
		], [], [], { error: 'autorate' });
	let restart_conflict = autorate_restart_conflict(ar, queue_views(ownership_entry().queues), tc, null);
	if (restart_conflict)
		return fail_result('recover', options, [
			'The Smart Queue on ' + restart_conflict.queue.interface + ' is dynamically managed by cake-autorate (' + restart_conflict.autorate.instance + '). Recovery restarts SQM and would reset its dynamic rates. Stop cake-autorate first, then start it again afterwards.'
		], [], [], { error: 'autorate' });
	let expected = file_state(SQM_CONFIG);
	if (staged() || !recovery_matches(tx, expected))
		return fail_result('recover', options, [ 'Smart Queue settings changed outside EasyWRT. Recovery would overwrite those edits, so nothing was changed.' ], [], [], { error: 'drift' });
	let entry = ownership_entry();
	if (options.base != null && current_base(entry) !== options.base)
		return fail_result('recover', options, [ 'The settings changed. Reload before restoring.' ], [], [], { error: 'stale' });
	let current = sprintf('%J', entry.queues);
	if (current != sprintf('%J', tx.after_queues) &&
	    (tx.state == 'applied' || current != sprintf('%J', tx.prev_ownership?.queues ?? {})))
		return fail_result('recover', options, [ 'Smart Queue ownership changed outside EasyWRT. Nothing was changed.' ], [], [], { error: 'drift' });
	let undo = restore_previous(tx, expected);
	if (!undo.ok)
		return fail_result('recover', options, [ 'The previous Smart Queue settings could not be restored.' ], [], [], { error: undo.error, partial: true, recovery: tx.snapshot ?? null });
	if (!finish_change(tx))
		return fail_result('recover', options, [ 'Settings restored. Retry to clear the recovery record.' ], [], [], { error: 'transaction', partial: true });
	return { ok: true, service: SERVICE, action: 'recover', recovered: true, snapshot: tx.snapshot ?? null, blockers: [], warnings: [], steps: [ 'Restored the previous Smart Queue settings', 'Reloaded the SQM service' ], can_apply: false, reason: null, status: status() };
}

export const recover = function(options) {
	return with_lock(() => recover_locked(options));
};
