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

function ipv4(s) {
	if (type(s) != 'string' || length(s) > 15) return null;
	const a = iptoarr(s);
	return length(a) == 4 && (a[0] | a[1] | a[2] | a[3]) != 0 ? arrtoip(a) : null;
};

function ip6_cidr(addr, plen) {
	if (type(addr) != 'string' || length(addr) > 64 || type(plen) != 'string' || length(plen) > 3 || !match(plen, /^[1-9][0-9]*$/)) return null;
	const a = iptoarr(addr);
	if (length(a) != 16 || a[0] == 0xff || (a[0] == 0xfe && (a[1] & 0xc0) == 0x80)) return null;
	const s = arrtoip(a), n = +plen;
	if (s == '::' || s == '::1' || substr(s, 0, 7) == '::ffff:') return null;
	return n >= 1 && n <= 128 ? `${s}/${n}` : null;
};

function parse_udhcpc(t, iface, msg) {
	const low = lc(msg);
	let m;
	if (index(low, 'lease of ') >= 0 &&
	    (m = match(low, /lease of ([0-9.]+) obtained([ \t]+from[ \t]+[^, \t]+)?(,[ \t]*lease time[ \t]+([0-9]+)([ \t,;)]|$))?/))) {
		const addr = ipv4(m[1]);
		if (!addr) return null;
		const sec = m[4] && length(m[4]) <= 9 && +m[4] > 0 && +m[4] <= 315360000 ? +m[4] : null;
		const detail = sec ? `${addr} (${sec}s)` : addr;
		return ev(t, 'internet', iface, 'WAN lease obtained', detail, null, 'udhcpc');
	}
	if (index(low, 'deconfiguring') >= 0 || index(low, 'lease lost') >= 0 ||
	    (index(low, 'no lease,') >= 0 && match(low, /no lease,[ \t]*failing/)))
		return ev(t, 'internet', iface, 'WAN lease lost', '', null, 'udhcpc');
	if (index(low, 'entering released state') >= 0)
		return ev(t, 'internet', iface, 'WAN lease released', '', null, 'udhcpc');
	return null;
};

const V6_REJECT = /(^|[^a-z0-9_])(fail(ed|ing|ure)?|error|unable|cannot|can't|denied|refused|rejected|invalid|remov(e|ed|ing)|delet(e|ed|ing)|drop(ped|ping)?|withdraw(n|ing)?|releas(e|ed|ing)|lost|expired|not)([^a-z0-9_]|$)/;

function parse_ipv6_wan(t, iface, msg, source) {
	const low = lc(msg);
	let m;
	if (source == 'odhcp6c' && (m = match(low, /^([0-9a-f:]+)(\/([0-9]+))? preferred (-1|[0-9]+) valid (-1|[1-9][0-9]*)$/))) {
		const cidr = ip6_cidr(m[1], m[3] || '128');
		return cidr ? ev(t, 'internet', iface, m[3] ? 'IPv6 prefix delegated' : 'WAN IPv6 assigned', cidr, null, source) : null;
	}
	if (index(low, 'prefix') < 0 && index(low, 'address') < 0 && index(low, 'dhcpv6') < 0)
		return null;
	const expired = index(low, 'expired') >= 0 && match(low, /(^|[^a-z0-9_])prefix[ \t]+.*expired([^a-z0-9_]|$)/);
	if (expired || ((index(low, 'lost') >= 0 || index(low, 'no usable') >= 0) &&
	    match(low, /(^|[^a-z0-9_])(lost ((ipv6|delegated) )?prefix|dhcpv6:? lease lost|no usable ipv6 prefix)([^a-z0-9_]|$)/))) {
		const cm = index(low, '/') >= 0 ? match(low, /(^|[ \t,(])([0-9a-f:]+)\/([0-9]+)([ \t,;)]|\.[ \t]|\.$|$)/) : null;
		const cidr = cm ? ip6_cidr(cm[2], cm[3]) : null;
		if (expired && !cidr && match(low, /\/[0-9]+/)) return null;
		return ev(t, 'internet', iface, 'IPv6 prefix lost', cidr || '', null, source);
	}
	if (index(low, '/') < 0) return null;
	if (index(low, 'prefix') >= 0 &&
	    (m = match(low, /(^|[ \t])((got|assigning|assigned|delegated|delegating|adding|added|updating|updated|received|new)[ \t]+)?prefix:?[ \t]+([0-9a-f:]+)\/([0-9]+)([ \t,;)]|\.[ \t]|\.$|$)/)) &&
	    (m[1] == '' || m[3] != null)) {
		const cidr = ip6_cidr(m[4], m[5]);
		return cidr && !match(low, V6_REJECT) ? ev(t, 'internet', iface, 'IPv6 prefix delegated', cidr, null, source) : null;
	}
	if (index(low, 'address') >= 0 &&
	    (m = match(low, /(^|[ \t])((got|assigning|assigned|bound|adding|added|acquired)[ \t]+)?address:?[ \t]+([0-9a-f:]+)\/([0-9]+)([ \t,;)]|\.[ \t]|\.$|$)/)) &&
	    (m[1] == '' || m[3] != null)) {
		const cidr = ip6_cidr(m[4], m[5]);
		return cidr && !match(low, V6_REJECT) ? ev(t, 'internet', iface, 'WAN IPv6 assigned', cidr, null, source) : null;
	}
	return null;
};

const WAN_NON_IFACE = { prefix: true, address: true, dhcpv6: true, ipv6: true,
	ra: true, error: true, warning: true, notice: true, info: true };

function wan_prefix_iface(msg, fallback) {
	const m = match(msg, /^([^ :]+):[ \t]+(.*)$/);
	if (!m || !label(m[1])) return { iface: fallback, msg };
	const k = lc(m[1]);
	if (k == 'udhcpc' || k == 'odhcp6c') return { iface: fallback, msg: m[2] };
	if (WAN_NON_IFACE[k]) return { iface: fallback, msg };
	return { iface: m[1], msg: m[2] };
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

function wan_lease_iface(iface) {
	return match(lc(iface), /^(wan|wwan|pppoe-wan)[0-9_]*$/) != null;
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
		if ((m = match(msg, /^Interface '([^']+)'[ \t]+(.*)$/)) && label(m[1]) && wan_lease_iface(m[1])) {
			const e6 = parse_ipv6_wan(t, m[1], m[2], 'netifd');
			if (e6) return e6;
		}
		if ((m = match(msg, /^([^ (]+) \([0-9]+\):[ \t]*(.*)$/)) && label(m[1])) {
			const iface = m[1], rest = m[2];
			if (!wan_lease_iface(iface)) return null;
			let sm;
			if ((sm = match(rest, /^udhcpc:[ \t]*(.*)$/i)))
				return parse_udhcpc(t, iface, sm[1]);
			if ((sm = match(rest, /^odhcp6c:[ \t]*(.*)$/i)))
				return parse_ipv6_wan(t, iface, sm[1], 'odhcp6c');
			const e6 = parse_ipv6_wan(t, iface, rest, 'netifd');
			if (e6) return e6;
			return parse_udhcpc(t, iface, rest);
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

	// WAN DHCPv4, DHCPv6/PD, and PPP/PPPoE notices.
	if (tag == 'udhcpc') {
		const p = wan_prefix_iface(msg, 'wan');
		if (!wan_lease_iface(p.iface)) return null;
		return parse_udhcpc(t, p.iface, p.msg);
	}
	if (tag == 'odhcp6c') {
		const p = wan_prefix_iface(msg, 'wan6');
		if (!wan_lease_iface(p.iface)) return null;
		return parse_ipv6_wan(t, p.iface, p.msg, 'odhcp6c');
	}
	if (tag == 'pppd') {
		const low = lc(msg);
		const pppoe = (index(low, 'pppoe') >= 0 && match(low, /(^|[ \t-])pppoe([0-9]*([ \t:\/.-]|$))/) != null) ||
			(index(low, 'pad') >= 0 && match(low, /(^|[^a-z0-9_])(pado|pads|padt)([^a-z0-9_]|$)/) != null);
		const dev = pppoe ? 'pppoe' : 'ppp';
		const proto = pppoe ? 'PPPoE' : 'PPP';
		if (index(msg, 'IP address') >= 0 &&
		    (m = match(msg, /(^|[ \t])local[ \t]+IP address[ \t]+([0-9.]+)([ \t]|$)/))) {
			const addr = ipv4(m[2]);
			const wan = match(low, /^(pppoe-|ppp-)?wan[0-9_]*:/);
			if (addr) return ev(t, 'internet', dev, wan ? 'WAN IP assigned' : `${proto} IP assigned`, addr, null, 'pppd');
		}
		if (index(low, 'authentication failed') >= 0 &&
		    match(low, /(^|[^a-z0-9_])(pap|chap|pppoe)[ \t]+authentication failed([^a-z0-9_]|$)/))
			return ev(t, 'internet', dev, `${proto} authentication failed`, '', null, 'pppd');
		if ((index(low, 'pado') >= 0 && match(low, /timeout waiting for pado packets/)) ||
		    (index(low, 'pppoe discovery') >= 0 && match(low, /unable to complete pppoe discovery/)))
			return ev(t, 'internet', 'pppoe', 'PPPoE discovery failed', '', null, 'pppd');
		if (index(low, 'connection terminated') >= 0 || index(low, 'lcp terminated by peer') >= 0 ||
		    index(low, 'link terminated') >= 0 ||
		    (index(low, 'padt') >= 0 && match(low, /(^|[^a-z0-9_])((received|sent)[ \t]+padt|padt[ \t]+(received|sent))([^a-z0-9_]|$)/)) ||
		    (pppoe && index(low, 'disconnect') >= 0 && match(low, /(^|[^a-z0-9_])disconnect(ed|ing)([^a-z0-9_]|$)/)) ||
		    (index(low, 'echo-requests') >= 0 && match(low, /no response to [0-9]+ echo-requests/)) ||
		    (index(low, 'peer') >= 0 && index(low, 'disconnect') >= 0 && match(low, /peer.*disconnect/)))
			return ev(t, 'internet', dev, `${proto} disconnected`, '', null, 'pppd');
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
