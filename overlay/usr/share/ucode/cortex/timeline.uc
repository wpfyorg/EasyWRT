// cortex.timeline: recent device, network and system events from logread,
// plus optional persistent history supplied by cortex.eventhistory.
// Every field is built from an allowlist; raw log messages never leave here.
'use strict';

import * as fs from 'fs';

const LOGREAD = '/sbin/logread';
const HISTORY = '/usr/share/ucode/cortex/eventhistory.uc';
const MARKER = '/etc/easywrt-analytics/events.enabled';
const MAX_EVENTS = 400;
const MAX_LINE = 4096;
const MAX_TEXT = 160;

const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
	Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
const CATEGORIES = { device: true, wifi: true, internet: true, vpn: true, system: true, port: true };
const SERVICES = { procd: true, dnsmasq: true, odhcpd: true, firewall: true, uhttpd: true,
	rpcd: true, dropbear: true, cron: true, nlbwmon: true, adguardhome: true, ubusd: true };

function ev(t, category, device, action, detail, signal, source) {
	return { time: int(t), category, device, action, detail: detail || '',
		signal: type(signal) == 'int' ? signal : null, source };
};

function label(s) {
	return type(s) == 'string' && length(s) <= 32 && match(s, /^[A-Za-z0-9_.-]+$/) ? s : null;
};

function mac(s) {
	return type(s) == 'string' && length(s) == 17 && match(s, /^[0-9a-fA-F][0-9a-fA-F](:[0-9a-fA-F][0-9a-fA-F])+$/) ? lc(s) : null;
};

function ip(s) {
	if (type(s) != 'string' || length(s) > 64) return null;
	const a = iptoarr(s);
	return a ? arrtoip(a) : null;
};

function clean(s, max) {
	if (type(s) != 'string') return '';
	s = trim(replace(s, /[[:cntrl:]]/g, ' '));
	return length(s) > max ? substr(s, 0, max) : s;
};

function header(line) {
	let m = match(line, /^\w{3} +(\w{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4}) \S+ ([^:]+): ?(.*)$/);
	if (m) {
		const mon = MONTHS[m[1]];
		const day = +m[2], hour = +m[3], min = +m[4], sec = +m[5], year = +m[6];
		if (mon == null || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59 || year < 2000 || year > 2100) return null;
		const t = timelocal({ year, mon, mday: day, hour, min, sec, isdst: -1 });
		if (type(t) != 'int' || t <= 0) return null;
		return { t, tag: replace(m[7], /\[\d+\]$/, ''), msg: m[8] };
	}
	m = match(line, /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.[0-9]+)?Z \S+ ([^:]+): ?(.*)$/);
	if (!m) return null;
	const year = +m[1], mon = +m[2], day = +m[3], hour = +m[4], min = +m[5], sec = +m[6];
	if (mon < 1 || mon > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59 || year < 2000 || year > 2100) return null;
	const t = timegm({ year, mon, mday: day, hour, min, sec });
	if (type(t) != 'int' || t <= 0) return null;
	return { t, tag: replace(m[8], /\[\d+\]$/, ''), msg: m[9] };
};

function rssi(msg) {
	const m = match(msg, /(signal|rssi)[ =:]+(-?[0-9]{1,3})([ \t]*dBm)?/i);
	if (!m) return null;
	const n = +m[2];
	return n <= 0 && n >= -120 ? n : null;
};

function iface_category(iface) {
	const l = lc(iface);
	if (l == 'wan' || l == 'wan6' || match(l, /^wan[0-9_]*$/) || match(l, /^pppoe-wan/) || match(l, /^wwan/)) return 'internet';
	if (match(l, /^(wg|tun|tap|ovpn|vpn|wireguard|openvpn)[0-9_.-]*$/)) return 'vpn';
	return 'system';
};

function parse(line) {
	const h = header(line);
	if (!h) return null;
	const t = h.t, tag = lc(h.tag), msg = h.msg;

	// Reboot and boot completion.
	if (tag == 'reboot' || (index(msg, 'eboot:') >= 0 && match(msg, /(^|[ \t])reboot:[ \t]*(Restarting system|Power down)/i)) || match(substr(msg, 0, 17), /^Restarting system/i))
		return ev(t, 'system', 'router', 'Rebooting', '', null, 'system');
	if (tag == 'procd' && match(msg, /^- init complete -$/))
		return ev(t, 'system', 'router', 'System ready', '', null, 'procd');

	// netifd link, interface and WAN/VPN state.
	let m;
	if (tag == 'netifd') {
		if ((m = match(msg, /^Network device '([A-Za-z0-9_.-]{1,32})' link is (up|down)/)))
			return ev(t, 'port', m[1], m[2] == 'up' ? 'Link up' : 'Link down', '', null, 'netifd');
		if ((m = match(msg, /^Interface '([A-Za-z0-9_.-]{1,32})' (is (now )?(up|down)|has lost the connection)/))) {
			const cat = iface_category(m[1]), up = m[4] == 'up';
			const action = cat == 'internet' ? (up ? 'WAN up' : 'WAN down') :
				cat == 'vpn' ? (up ? 'VPN up' : 'VPN down') : (up ? 'Interface up' : 'Interface down');
			return ev(t, cat, m[1], action, '', null, 'netifd');
		}
		if ((m = match(msg, /^Interface '([A-Za-z0-9_.-]{1,32})' (has link connectivity|lost link connectivity)/))) {
			const cat = iface_category(m[1]), up = m[2] == 'has link connectivity';
			const action = cat == 'internet' ? (up ? 'WAN link up' : 'WAN link down') :
				cat == 'vpn' ? (up ? 'VPN link up' : 'VPN link down') : (up ? 'Link connected' : 'Link disconnected');
			return ev(t, cat, m[1], action, '', null, 'netifd');
		}
	}

	// Kernel port / link messages.
	if (tag == 'kernel') {
		if ((m = match(msg, /(^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,32}): port [0-9]+\(([A-Za-z0-9_.-]{1,32})\) entered (forwarding|blocking|learning|disabled) state/))) {
			const up = m[4] == 'forwarding' || m[4] == 'learning';
			return ev(t, 'port', m[3], up ? 'Port enabled' : 'Port disabled', m[2], null, 'kernel');
		}
		if ((m = match(msg, /(^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,32}): [Ll]ink is (Up|Down)( - ([0-9]{1,4}(Mbps|Gbps)\/[A-Za-z]+))?/))) {
			const detail = m[5] || '';
			return ev(t, 'port', m[2], m[3] == 'Up' ? 'Link up' : 'Link down', detail, null, 'kernel');
		}
	}

	// hostapd station events. Bounded repeats such as {1,32} are slow in
	// the system regex engine (about 10 ms a line), so match loosely and
	// validate with label() and mac().
	if (tag == 'hostapd') {
		if (index(msg, 'IEEE 802.11: ') >= 0 &&
		    (m = match(msg, /^(([^ :]+):[ \t]*)?STA ([0-9a-fA-F:]+) IEEE 802\.11: (authenticated|associated|deauthenticated|disassociated|disconnected)/)) &&
		    (m[2] == null || label(m[2]))) {
			const action = m[4] == 'authenticated' ? 'Authenticated' : m[4] == 'associated' ? 'Associated' : 'Disconnected';
			const device = mac(m[3]);
			if (device) return ev(t, 'wifi', device, action, label(m[2]) || '', rssi(msg), 'hostapd');
		}
		if (index(msg, 'AP-STA-') >= 0 &&
		    (m = match(msg, /^(([^ :]+):[ \t]*)?(AP-STA-CONNECTED|AP-STA-DISCONNECTED|AP-STA-POSSIBLE-PSK-MISMATCH) ([0-9a-fA-F:]+)/)) &&
		    (m[2] == null || label(m[2]))) {
			const action = m[3] == 'AP-STA-CONNECTED' ? 'Connected' :
				m[3] == 'AP-STA-DISCONNECTED' ? 'Disconnected' : 'Authentication failed';
			const device = mac(m[4]);
			if (device) return ev(t, 'wifi', device, action, label(m[2]) || '', rssi(msg), 'hostapd');
		}
	}

	// dnsmasq DHCP leases.
	if (tag == 'dnsmasq-dhcp' || (tag == 'dnsmasq' && index(msg, 'DHCP') >= 0)) {
		if ((m = match(msg, /^DHCP(ACK|OFFER|REQUEST|RELEASE|NAK)\(([A-Za-z0-9_.-]{1,32})\)( ([0-9.]+))? ([0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5})([ \t]|$)/))) {
			const kind = m[1], iface = label(m[2]), addr = m[4] ? ip(m[4]) : null, device = mac(m[5]);
			if (iface && device && (kind == 'REQUEST' || addr)) {
				const action = kind == 'ACK' ? 'Address assigned' : kind == 'OFFER' ? 'Address offered' :
					kind == 'REQUEST' ? 'Address requested' : kind == 'RELEASE' ? 'Address released' : 'Address refused';
				const detail = addr ? (iface ? `${addr} on ${iface}` : addr) : '';
				return ev(t, 'device', device, action, detail, null, 'dhcp');
			}
		}
		if ((m = match(msg, /^DHCPDISCOVER\(([A-Za-z0-9_.-]{1,32})\) ([0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5})([ \t]|$)/))) {
			const iface = label(m[1]), device = mac(m[2]);
			if (iface && device) return ev(t, 'device', device, 'Address requested', '', null, 'dhcp');
		}
	}

	// WireGuard / VPN health checks.
	if (tag == 'wg-check' || substr(tag, 0, 9) == 'wg-check-') {
		const im = match(msg, /(^|[^A-Za-z0-9_.-])((wg|tun|vpn|wireguard|ovpn)[A-Za-z0-9_.-]{0,31})/);
		const device = im && label(im[2]) ? im[2] : 'VPN';
		let action = null;
		if (match(msg, /(^|[^A-Za-z0-9_])(restart(ing|ed)?|reconnect(ing|ed)?)([^A-Za-z0-9_]|$)/i)) action = 'VPN restarted';
		else if (match(msg, /(^|[^A-Za-z0-9_])(down|fail(ed|ure)?|stale|timeout|unreachable|lost|dead|disconnected|offline)([^A-Za-z0-9_]|$)/i)) action = 'VPN down';
		else if (match(msg, /(^|[^A-Za-z0-9_])(up|ok|healthy|connected|online|restored|reachable|handshake)([^A-Za-z0-9_]|$)/i)) action = 'VPN up';
		if (action) return ev(t, 'vpn', device, action, '', null, 'wg-check');
	}
	if (tag == 'openvpn' || (substr(tag, 0, 8) == 'openvpn(' && label(substr(tag, 8, -1)) && substr(tag, -1) == ')')) {
		if (match(msg, /Initialization Sequence Completed/i))
			return ev(t, 'vpn', 'openvpn', 'VPN up', '', null, 'openvpn');
		if (match(msg, /process exiting|SIGTERM|connection reset|TLS Error/i))
			return ev(t, 'vpn', 'openvpn', 'VPN down', '', null, 'openvpn');
		if (match(msg, /Restarting|reconnecting/i))
			return ev(t, 'vpn', 'openvpn', 'VPN restarted', '', null, 'openvpn');
	}

	// EasyWRT mesh recovery.
	if (tag == 'easywrt-mesh-recover') {
		if ((m = match(msg, /^No stations on ([A-Za-z0-9_.-]{1,32}) after boot; requesting mesh reconnect$/)))
			return ev(t, 'wifi', m[1], 'Mesh reconnect requested', 'No stations after boot', null, 'mesh');
		if ((m = match(msg, /^Reconnect failed on ([A-Za-z0-9_.-]{1,32})$/)))
			return ev(t, 'wifi', m[1], 'Mesh reconnect failed', '', null, 'mesh');
	}

	// Service lifecycle and EasyWRT watchdog notices.
	if (tag == 'easywrt-nlbwmon-watchdog') {
		let action = null;
		if (match(msg, /recovered before restart|responsive after restart/i)) action = 'Service recovered';
		else if (match(msg, /restarting service/i)) action = 'Service restarted';
		else if (match(msg, /restart timed out/i)) action = 'Restart timed out';
		else if (match(msg, /not responsive.*cooldown|unresponsive/i)) action = 'Service unresponsive';
		if (action) return ev(t, 'system', 'nlbwmon', action, '', null, 'service');
	}
	if (tag == 'procd' && (m = match(msg, /^(Instance|Service) ([A-Za-z0-9_.-]{1,32}) (started|stopped|restarted|exited|failed)/))) {
		const action = m[3] == 'started' ? 'Service started' : m[3] == 'stopped' ? 'Service stopped' :
			m[3] == 'restarted' ? 'Service restarted' : m[3] == 'exited' ? 'Service exited' : 'Service failed';
		return ev(t, 'system', m[2], action, '', null, 'service');
	}
	if (SERVICES[tag] || substr(tag, 0, 8) == 'easywrt-' || substr(tag, 0, 7) == 'cortex-') {
		if (label(tag) && (m = match(msg, /^(service[ \t]+)?(started|starting|stopped|stopping|restarted|restarting|reloaded|reloading|exiting)/i))) {
			const verb = lc(m[2]);
			const action = verb == 'started' || verb == 'starting' ? 'Service started' :
				verb == 'stopped' || verb == 'stopping' || verb == 'exiting' ? 'Service stopped' :
				verb == 'restarted' || verb == 'restarting' ? 'Service restarted' : 'Service reloaded';
			return ev(t, 'system', tag, action, '', null, 'service');
		}
	}

	// WAN DHCP client notices.
	if (tag == 'udhcpc') {
		if ((m = match(msg, /lease of ([0-9.]+) obtained/))) {
			const addr = ip(m[1]);
			if (addr) return ev(t, 'internet', addr, 'WAN lease obtained', '', null, 'udhcpc');
		}
		if (match(msg, /entering released state/i))
			return ev(t, 'internet', 'wan', 'WAN lease released', '', null, 'udhcpc');
	}
	if (tag == 'pppd') {
		if ((m = match(msg, /local[ \t]+IP address[ \t]+([0-9.]+)/))) {
			const addr = ip(m[1]);
			if (addr) return ev(t, 'internet', addr, 'WAN connected', '', null, 'pppd');
		}
		if (match(msg, /peer.*disconnect|Link terminated|Connection terminated/i))
			return ev(t, 'internet', 'wan', 'WAN disconnected', '', null, 'pppd');
	}

	return null;
};

function key(e) {
	return sprintf('%d|%s|%s|%s|%s', e.time, e.category, e.device, e.action, e.detail);
};

let logCache = null;

function read_log_full() {
	const out = [], offsets = [];
	let truncated = false, p = null, bytes = 0, count = 0;
	let first = null, firstStart = 0, anchor = null, anchorStart = 0, ok = true;
	try {
		p = fs.popen(LOGREAD, 'r');
		if (!p) { logCache = null; return { events: out, truncated }; }
		let line;
		while ((line = p.read('line')) != null) {
			const start = bytes;
			bytes += length(line);
			if (count == 0) { first = line; firstStart = start; }
			anchor = line;
			anchorStart = start;
			count++;
			if (length(line) > MAX_LINE) continue;
			const e = parse(replace(line, /[\r\n]+$/, ''));
			if (!e) continue;
			push(out, e);
			push(offsets, start);
			if (length(out) > MAX_EVENTS) {
				shift(out);
				shift(offsets);
				truncated = true;
			}
		}
	} catch (e) { truncated = true; ok = false; }
	try { if (p) p.close(); } catch (e) {}
	// Keep only parsed events from the last 4 MiB, never a copy of the raw logs.
	let cutoff = bytes - 4 * 1024 * 1024;
	while (length(offsets) && offsets[0] < cutoff) {
		shift(out);
		shift(offsets);
	}
	const res = { events: out, truncated: truncated || cutoff > 0 };
	if (ok) logCache = { count, first, firstStart, anchor, anchorStart,
		events: slice(out, 0), offsets: slice(offsets, 0), truncated: res.truncated };
	else logCache = null;
	return res;
};

function read_log_incremental(prev) {
	const out = [], offsets = [];
	let truncated = prev.truncated, p = null, bytes = 0, i = 0, reused = false, valid = true;
	let first = prev.first, firstStart = prev.firstStart, anchor = null, anchorStart = 0;
	try {
		p = fs.popen(LOGREAD, 'r');
		if (!p) return null;
		let line;
		while ((line = p.read('line')) != null) {
			const start = bytes;
			bytes += length(line);
			if (i == 0) { first = line; firstStart = start; }
			if (i < prev.count) {
				if ((i == 0 && (line !== prev.first || start !== prev.firstStart)) ||
				    (i == prev.count - 1 && (line !== prev.anchor || start !== prev.anchorStart))) {
					valid = false;
					break;
				}
			} else {
				if (!reused) {
					for (let e in prev.events) push(out, e);
					for (let o in prev.offsets) push(offsets, o);
					reused = true;
				}
				if (length(line) <= MAX_LINE) {
					const e = parse(replace(line, /[\r\n]+$/, ''));
					if (e) {
						push(out, e);
						push(offsets, start);
						if (length(out) > MAX_EVENTS) {
							shift(out);
							shift(offsets);
							truncated = true;
						}
					}
				}
			}
			anchor = line;
			anchorStart = start;
			i++;
		}
	} catch (e) { valid = false; }
	try { if (p) p.close(); } catch (e) {}
	if (!valid || i < prev.count) return null;
	if (!reused) {
		for (let e in prev.events) push(out, e);
		for (let o in prev.offsets) push(offsets, o);
	}
	let cutoff = bytes - 4 * 1024 * 1024;
	while (length(offsets) && offsets[0] < cutoff) {
		shift(out);
		shift(offsets);
	}
	const res = { events: out, truncated: truncated || cutoff > 0 };
	logCache = { count: i, first, firstStart, anchor: i ? anchor : null, anchorStart: i ? anchorStart : 0,
		events: slice(out, 0), offsets: slice(offsets, 0), truncated: res.truncated };
	return res;
};

function read_log() {
	if (logCache) {
		const r = read_log_incremental(logCache);
		if (r) return r;
		logCache = null;
	}
	return read_log_full();
};

function installed() {
	try { return fs.lstat(HISTORY)?.type == 'file'; } catch (e) { return false; }
};

function marker() {
	try { return fs.lstat(MARKER)?.type == 'file'; } catch (e) { return false; }
};

function history_event(item) {
	if (type(item) != 'object' || !item) return null;
	if (type(item.time) != 'int' && type(item.time) != 'double') return null;
	const t = int(item.time);
	if (t <= 0 || !CATEGORIES[item.category]) return null;
	const action = clean(item.action, 80);
	if (!action) return null;
	return {
		time: t,
		category: item.category,
		device: clean(item.device, 64),
		action,
		detail: clean(item.detail, MAX_TEXT),
		signal: type(item.signal) == 'int' ? item.signal : null,
		source: clean(item.source, 32) || 'history'
	};
};

function read_history() {
	const out = [];
	let truncated = false;
	try {
		const mod = loadstring("import * as mod from 'cortex.eventhistory'; return mod;")();
		if (!mod || type(mod.history) != 'function') return { events: out, truncated };
		const list = mod.history();
		if (type(list) != 'array') return { events: out, truncated };
		for (let item in list) {
			const e = history_event(item);
			if (!e) continue;
			if (length(out) < MAX_EVENTS) { push(out, e); continue; }
			truncated = true;
			let oldest = 0;
			for (let i = 1; i < length(out); i++)
				if (out[i].time < out[oldest].time) oldest = i;
			if (e.time >= out[oldest].time) out[oldest] = e;
		}
	} catch (e) {}
	return { events: out, truncated };
};

function enrich_events(events) {
	try {
		const load = loadstring("import * as mod from 'cortex.devicestate'; return mod;");
		if (type(load) != 'function') return events;
		const mod = load();
		if (mod && type(mod.enrich) == 'function') return mod.enrich(events);
	} catch (e) {}
	return events;
};

function gather() {
	const log = read_log();
	const module = installed();
	const persistent = module && marker();
	let all = [];
	const seen = {};
	for (let e in log.events) {
		const k = key(e);
		if (seen[k]) continue;
		seen[k] = true;
		push(all, e);
	}
	let history_truncated = false;
	if (module) {
		const history = read_history();
		history_truncated = history.truncated;
		for (let e in history.events) {
			const k = key(e);
			if (seen[k]) continue;
			seen[k] = true;
			push(all, e);
		}
	}
	sort(all, (a, b) => b.time - a.time ||
		(a.category < b.category ? -1 : a.category > b.category ? 1 : 0) ||
		(a.device < b.device ? -1 : a.device > b.device ? 1 : 0) ||
		(a.action < b.action ? -1 : a.action > b.action ? 1 : 0));
	let truncated = log.truncated || history_truncated;
	if (length(all) > MAX_EVENTS) {
		all = slice(all, 0, MAX_EVENTS);
		truncated = true;
	}
	all = enrich_events(all);
	return { events: all, persistent, truncated };
};

export function recent() {
	return read_log().events;
};

export function snapshot() {
	return gather();
};
