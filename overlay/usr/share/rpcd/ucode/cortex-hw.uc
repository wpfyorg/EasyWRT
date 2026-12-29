// Modified by EasyWRT on 2026-12-25; based on luci-cortex by dtechterminal.
// cortex.hw: read-only local hardware and flow offload telemetry.
// Driver capability is unknown until an actual hardware flow is observed.
'use strict';

import { readfile, open, access, lsdir, popen } from 'fs';
import { valid_netdev } from 'cortex.netdev';
import { query_lldp } from 'cortex.lldp';

const LLDPCLI_PATHS = [ '/usr/sbin/lldpcli', '/usr/bin/lldpcli' ];

const CT_MAX_LINES = 65536;
const MODEL_PATHS = [ '/tmp/sysinfo/model', '/proc/device-tree/model' ];
const STAT_PATH = '/proc/stat';
const MEMINFO_PATH = '/proc/meminfo';
const RELEASE_PATHS = [ '/etc/openwrt_release', '/etc/os-release' ];
const OSRELEASE_PATH = '/proc/sys/kernel/osrelease';
const THERMAL_PATH = '/sys/class/thermal';
const HWMON_PATH = '/sys/class/hwmon';
const NET_PATH = '/sys/class/net';
const OVERLAY_PATH = '/overlay';
const PROC_PATH = '/proc';
const LOADAVG_PATH = '/proc/loadavg';
const SWAPS_PATH = '/proc/swaps';
const PROC_MAX = 400;
const PROC_TOP = 6;

// Previous processes sample, kept between calls so CPU use is a difference.
let proc_prev = null;

function unquote(s) {
	s = trim(s ?? '');
	if (length(s) >= 2 && ((substr(s, 0, 1) == "'" && substr(s, -1) == "'") ||
	    (substr(s, 0, 1) == '"' && substr(s, -1) == '"')))
		return substr(s, 1, length(s) - 2);
	return s;
}

function sh(cmd, max_lines) {
	let p = null;
	try {
		p = popen(cmd + ' 2>/dev/null', 'r');
		if (!p) return null;
		let out = '', l, n = 0, truncated = false;
		while (n < max_lines && length(l = p.read('line'))) {
			n++;
			out += l;
			if (length(out) > 262144) {
				truncated = true;
				break;
			}
		}
		if (!truncated && n >= max_lines && length(p.read('line'))) truncated = true;
		const rc = p.close();
		return { rc: type(rc) == 'int' ? rc : -1, out, truncated };
	} catch (e) {
		try { if (p) p.close(); } catch (e2) {}
		return null;
	}
}

function model_name() {
	for (let path in MODEL_PATHS) {
		const raw = readfile(path, 512);
		if (raw == null) continue;
		const name = trim(split(raw, '\x00')[0]);
		if (name) return name;
	}
	return null;
}

function cpu_ticks(raw) {
	const line = split(raw ?? '', '\n')[0];
	if (!match(line, /^cpu\s/)) return null;
	const f = split(trim(line), /\s+/);
	let total = 0, idle = 0;
	for (let i = 1; i <= 8; i++) {
		const v = +(f[i] ?? 0);
		if (!(v >= 0)) return null;
		total += v;
		if (i == 4 || i == 5) idle += v;
	}
	return total > 0 ? { total, idle } : null;
}

function cpu_percent() {
	const first = cpu_ticks(readfile(STAT_PATH, 4096));
	if (!first) return null;
	sleep(100);
	const second = cpu_ticks(readfile(STAT_PATH, 4096)) ?? first;
	const dt = second.total - first.total, di = second.idle - first.idle;
	const total = dt > 0 ? dt : second.total;
	const idle = dt > 0 ? di : second.idle;
	if (!(total > 0)) return null;
	const pct = int((total - idle) * 100 / total + 0.5);
	return pct < 0 ? 0 : pct > 100 ? 100 : pct;
}

function temperature_c() {
	let hottest = null;
	const take = (raw) => {
		const s = trim(raw ?? '');
		if (!match(s, /^-?[0-9]{1,6}$/)) return;
		let v = +s;
		if (v <= -1000 || v >= 1000) v /= 1000;
		if (v < -50 || v > 150) return;
		if (hottest == null || v > hottest) hottest = v;
	};
	try {
		for (let zone in slice(lsdir(THERMAL_PATH) ?? [], 0, 32))
			take(readfile(`${THERMAL_PATH}/${zone}/temp`, 64));
	} catch (e) {}
	try {
		for (let hw in slice(lsdir(HWMON_PATH) ?? [], 0, 32)) {
			let files = [];
			try { files = lsdir(`${HWMON_PATH}/${hw}`) ?? []; } catch (e) { continue; }
			for (let file in files)
				if (match(file, /^temp[0-9]+_input$/))
					take(readfile(`${HWMON_PATH}/${hw}/${file}`, 64));
		}
	} catch (e) {}
	if (hottest == null) return null;
	return (hottest < 0 ? int(hottest * 10 - 0.5) : int(hottest * 10 + 0.5)) / 10;
}

function memory_info() {
	const raw = readfile(MEMINFO_PATH, 65536);
	if (!raw) return {};
	const fields = {};
	for (let line in split(raw, '\n')) {
		const m = match(line, /^([A-Za-z0-9_()]+):\s+([0-9]+)\s+kB/);
		if (m) fields[m[1]] = +m[2];
	}
	const total = fields.MemTotal;
	if (!(total > 0)) return {};
	let avail = fields.MemAvailable;
	if (avail == null && fields.MemFree != null)
		avail = fields.MemFree + (fields.Buffers ?? 0) + (fields.Cached ?? 0);
	const out = { memoryTotal: total * 1024 };
	if (avail != null && avail >= 0)
		out.memoryUsed = (total > avail ? total - avail : 0) * 1024;
	return out;
}

// True only when every active swap device is zram.
function swap_zram() {
	const rows = slice(split(trim(readfile(SWAPS_PATH, 4096) ?? ''), '\n'), 1);
	return length(rows) > 0 && !length(filter(rows, (l) => !match(l, /^\/dev\/(block\/)?zram[0-9]+\s/)));
}

function overlay_free() {
	const path = access(OVERLAY_PATH) ? OVERLAY_PATH : '/';
	const r = sh(`df -Pk '${path}'`, 8);
	if (!r || r.rc != 0 || r.truncated) return null;
	let free = null;
	for (let line in split(r.out, '\n')) {
		if (!line || match(line, /^Filesystem\s/)) continue;
		const cols = split(trim(line), /\s+/);
		if (length(cols) >= 4 && match(cols[3], /^[0-9]+$/))
			free = +cols[3] * 1024;
	}
	return free;
}

function release_name() {
	for (let path in RELEASE_PATHS) {
		const raw = readfile(path, 8192);
		if (!raw) continue;
		let desc = null, pretty = null, version = null;
		for (let line in split(raw, '\n')) {
			let m = match(line, /^([A-Za-z0-9_]+)=(.*)$/);
			if (!m) continue;
			const key = m[1], val = unquote(m[2]);
			if (key == 'DISTRIB_DESCRIPTION') desc = val;
			else if (key == 'PRETTY_NAME') pretty = val;
			else if (key == 'DISTRIB_RELEASE') version = val;
		}
		const name = desc || pretty || (version ? `OpenWrt ${version}` : null);
		if (name) return name;
	}
	return null;
}

function kernel_name() {
	const s = trim(readfile(OSRELEASE_PATH, 256) ?? '');
	return s || null;
}

function band_name(band, freq) {
	if (band == '2g') return '2.4 GHz';
	if (band == '5g') return '5 GHz';
	if (band == '6g') return '6 GHz';
	if (band == '2.4 GHz' || band == '5 GHz' || band == '6 GHz') return band;
	if (freq >= 5925) return '6 GHz';
	if (freq >= 4900) return '5 GHz';
	if (freq >= 2400 && freq < 2500) return '2.4 GHz';
	return null;
}

function htmode_width(htmode) {
	const m = match(htmode ?? '', /^(HT|VHT|HE|EHT)?(20|40|80|160|320)$/i);
	return m ? +m[2] : null;
}

function iface_up(i, radio_up) {
	if (!radio_up) return false;
	if (i?.disabled === true || i?.config?.disabled === '1' || i?.config?.disabled === true) return false;
	return valid_netdev(i?.ifname ?? i?.config?.ifname);
}

function iw_info(ifname) {
	const r = sh(`iw dev '${ifname}' info`, 64);
	if (!r || r.rc != 0 || r.truncated) return {};
	const out = {};
	for (let line in split(r.out, '\n')) {
		let m = match(line, /^\s*channel:?\s+([0-9]+)\s+\(([0-9]+)\s*MHz\)/);
		if (m) {
			out.channel = +m[1];
			out.freq = +m[2];
		}
		m = match(line, /(^|[,\t ])width:[ \t]*([^,\t ]+)[ \t]*MHz/);
		if (m) out.width = match(m[2], /^[0-9]+$/) ? +m[2] : 0;
	}
	return out;
}

function iw_survey(ifname, want_freq) {
	const r = sh(`iw dev '${ifname}' survey dump`, 512);
	if (!r || r.rc != 0 || r.truncated) return {};
	const blocks = [];
	let cur = null;
	for (let line in split(r.out, '\n')) {
		if (match(line, /^Survey data from/)) {
			cur = {};
			push(blocks, cur);
			continue;
		}
		if (!cur) continue;
		let m = match(line, /^\s*frequency:\s*([0-9]+)\s*MHz(.*)$/);
		if (m) { cur.freq = +m[1]; cur.inuse = index(m[2], '[in use]') >= 0; continue; }
		m = match(line, /^\s*noise:\s*(-?[0-9]+)\s*dBm/);
		if (m) { cur.noise = +m[1]; continue; }
		m = match(line, /^\s*channel active time:\s*([0-9]+)\s*ms/);
		if (m) { cur.active = +m[1]; continue; }
		m = match(line, /^\s*channel busy time:\s*([0-9]+)\s*ms/);
		if (m) cur.busy = +m[1];
	}
	let pick = null;
	if (want_freq)
		for (let b in blocks)
			if (b.freq == want_freq) { pick = b; break; }
	if (!pick)
		for (let b in blocks)
			if (b.inuse) { pick = b; break; }
	if (!pick) pick = blocks[0];
	if (!pick) return {};
	const out = {};
	if (pick.noise != null && pick.noise >= -200 && pick.noise <= 50) out.noise = pick.noise;
	if (pick.active > 0 && pick.busy != null && pick.busy >= 0) {
		let pct = int(pick.busy * 100 / pick.active + 0.5);
		out.busy = pct < 0 ? 0 : pct > 100 ? 100 : pct;
	}
	return out;
}

function iw_stations(ifname) {
	const r = sh(`iw dev '${ifname}' station dump`, 1024);
	if (!r || r.rc != 0 || r.truncated) return null;
	const stations = [];
	let cur = null;
	const finish = () => { if (cur) push(stations, cur); cur = null; };
	for (let line in split(r.out, '\n')) {
		if (match(line, /^Station\s+/)) { finish(); cur = {}; continue; }
		if (!cur) continue;
		let m = match(line, /^\s*signal:\s*(-?[0-9]+)/);
		if (m) cur.signal = +m[1];
		m = match(line, /^\s*mesh plink:\s*(\S+)/);
		if (m) cur.plink = m[1];
	}
	finish();
	return stations;
}

function wireless_status() {
	const r = sh('ubus -t 2 call network.wireless status', 2048);
	if (!r || r.rc != 0 || r.truncated) return null;
	try {
		const v = json(r.out);
		return type(v) == 'object' ? v : null;
	} catch (e) {
		return null;
	}
}

function radios_and_mesh() {
	const status = wireless_status();
	if (!status) return {};
	const radios = [], mesh = [];
	for (let name, radio in status) {
		if (type(radio) != 'object') continue;
		const cfg = type(radio.config) == 'object' ? radio.config : {};
		const ifaces = type(radio.interfaces) == 'array' ? radio.interfaces : [];
		const radio_off = radio.disabled === true || cfg.disabled === '1' || cfg.disabled === true;
		const radio_up = radio.up === true && !radio_off;
		const active = [];
		for (let i in ifaces) {
			if (type(i) != 'object' || !iface_up(i, radio_up)) continue;
			const ifname = i.ifname ?? i.config?.ifname;
			push(active, { ifname, mode: i.config?.mode ?? 'ap', cfg: i });
		}
		let primary = active[0] ?? null;
		for (let a in active) if (a.mode == 'ap') { primary = a; break; }
		const info = primary ? iw_info(primary.ifname) : {};
		const entry = { device: name };
		if (radio_off) entry.disabled = true;
		const band = band_name(cfg.band ?? cfg.hwmode, info.freq);
		if (band) entry.band = band;
		if (radio_up) {
			const channel = info.channel ?? (match(cfg.channel ?? '', /^[0-9]{1,3}$/) ? +cfg.channel : null);
			if (channel >= 1 && channel <= 255) entry.channel = channel;
			const width = info.width ?? htmode_width(cfg.htmode);
			if (width >= 1 && width <= 320) entry.width = width;
		}
		if (primary) {
			const survey = iw_survey(primary.ifname, info.freq);
			if (survey.noise != null) entry.noise = survey.noise;
			if (survey.busy != null) entry.busy = survey.busy;
			let clients = null, complete = true;
			for (let a in active) {
				if (a.mode != 'ap') continue;
				const stations = iw_stations(a.ifname);
				if (!stations) {
					complete = false;
					break;
				}
				clients = (clients ?? 0) + length(stations);
			}
			if (complete && clients != null) entry.clients = clients;
		}
		push(radios, entry);

		for (let a in active) {
			if (a.mode != 'mesh') continue;
			const stations = iw_stations(a.ifname);
			if (!stations) continue;
			let best = null;
			for (let s in stations) {
				if (s.plink && s.plink != 'ESTAB') continue;
				if (s.signal == null || s.signal < -150 || s.signal > 0) continue;
				if (best == null || s.signal > best) best = s.signal;
			}
			if (best != null) push(mesh, { device: a.ifname, signal: best });
		}
	}
	const out = { radios };
	if (length(mesh)) out.mesh = mesh;
	return out;
}

function crc_errors() {
	let names = [];
	try { names = lsdir(NET_PATH) ?? []; } catch (e) { return null; }
	const out = {};
	for (let name in names) {
		if (!match(name, /^(lan|wan|eth|swp)[0-9a-z]*$/i) || !valid_netdev(name)) continue;
		const raw = readfile(`${NET_PATH}/${name}/statistics/rx_crc_errors`, 64);
		const s = trim(raw ?? '');
		if (match(s, /^[0-9]{1,20}$/)) out[name] = +s;
	}
	return length(out) ? out : null;
}

function hardware_metrics() {
	const out = {};
	const model = model_name();
	if (model) out.model = model;
	const cpu = cpu_percent();
	if (cpu != null) out.cpu = cpu;
	const temp = temperature_c();
	if (temp != null) out.temperature = temp;
	for (let k, v in memory_info()) out[k] = v;
	if (swap_zram()) out.swapZram = true;
	const free = overlay_free();
	if (free != null) out.overlayFree = free;
	const release = release_name();
	if (release) out.release = release;
	const kernel = kernel_name();
	if (kernel) out.kernel = kernel;
	for (let k, v in radios_and_mesh()) out[k] = v;
	const crc = crc_errors();
	if (crc) out.crc = crc;
	return out;
}

function load_average() {
	const f = split(trim(readfile(LOADAVG_PATH, 256) ?? ''), ' ');
	const out = [];
	for (let i = 0; i < 3; i++) {
		if (!match(f[i] ?? '', /^[0-9]+(\.[0-9]+)?$/)) return null;
		push(out, +f[i]);
	}
	return out;
}

function pct1(part, whole) {
	const v = int(part * 1000.0 / whole + 0.5) / 10.0;
	return v < 0 ? 0 : v > 100 ? 100 : v;
}

// Processor and memory use per program name, from /proc without a shell.
function processes() {
	const raw = readfile(STAT_PATH, 8192);
	const ticks = cpu_ticks(raw);
	let cores = 0;
	for (let line in split(raw ?? '', '\n'))
		if (match(line, /^cpu[0-9]+\s/)) cores++;

	let names = [];
	try { names = lsdir(PROC_PATH) ?? []; } catch (e) {}
	names = slice(filter(names, (n) => match(n, /^[0-9]+$/)), 0, PROC_MAX);

	const prev = proc_prev, seen = {}, groups = {};
	const dt = ticks && prev && ticks.total > prev.total ? ticks.total - prev.total : 0;
	for (let pid in names) {
		const m = match(trim(readfile(`${PROC_PATH}/${pid}/stat`, 1024) ?? ''), /^[0-9]+ \((.*)\) (.*)$/);
		if (!m) continue;
		const rss = match(readfile(`${PROC_PATH}/${pid}/status`, 4096) ?? '', /\nVmRSS:\s+([0-9]+) kB/);
		if (!rss) continue; // kernel threads have no memory of their own
		const f = split(m[2], ' ');
		const t = +f[11] + +f[12], start = f[19];
		if (!(t >= 0)) continue;
		seen[pid] = { t, start };
		if (!groups[m[1]]) groups[m[1]] = { name: m[1], memory: 0, ticks: 0 };
		const g = groups[m[1]];
		g.memory += +rss[1] * 1024;
		const was = prev?.procs[pid];
		if (dt && was && was.start == start && t > was.t)
			g.ticks += t - was.t;
	}
	proc_prev = ticks ? { total: ticks.total, idle: ticks.idle, procs: seen } : null;

	const list = values(groups);
	for (let g in list) {
		if (dt) g.cpu = pct1(g.ticks, dt);
		delete g.ticks;
	}
	const top = {};
	for (let g in slice(sort([ ...list ], (a, b) => b.memory - a.memory), 0, PROC_TOP)) top[g.name] = g;
	if (dt)
		for (let g in slice(sort([ ...list ], (a, b) => b.cpu - a.cpu), 0, PROC_TOP)) top[g.name] = g;

	const out = { processes: values(top) };
	if (dt) out.cpu = int(pct1(dt - (ticks.idle - prev.idle), dt) + 0.5);
	if (cores) out.cores = cores;
	const load = load_average();
	if (load) out.load = load;
	for (let k, v in memory_info()) out[k] = v;
	return out;
}

const methods = {
	offload: {
		call: function() {
			const out = {
				software: !!(access('/sys/module/nf_flow_table') || access('/sys/module/nft_flow_offload')),
				hardware: false,
				hardware_driver: false,
				flows: { total: +trim(readfile('/proc/sys/net/netfilter/nf_conntrack_count') ?? '0') || 0, software: 0, hardware: 0 }
			};
			const ct = open('/proc/net/nf_conntrack', 'r');

			if (ct) {
				let n = 0, l;

				while (n++ < CT_MAX_LINES && length(l = ct.read('line'))) {
					if (index(l, '[HW_OFFLOAD]') >= 0)
						out.flows.hardware++;
					else if (index(l, '[OFFLOAD]') >= 0)
						out.flows.software++;
				}

				ct.close();
			}

			out.hardware_driver = out.hardware = out.flows.hardware > 0;
			return out;
		}
	},
	hardware: {
		call: hardware_metrics
	},
	processes: {
		call: processes
	},
	lldp: {
		call: function() {
			return query_lldp(LLDPCLI_PATHS);
		}
	}
};

return { 'cortex.hw': methods };
