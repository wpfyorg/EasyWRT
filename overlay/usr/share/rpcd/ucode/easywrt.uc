// EasyWRT dependency report. No caller-supplied filesystem paths or commands.
'use strict';
import { stat, readfile, access, popen } from 'fs';

const features = {
    live: ['ucode-mod-uloop'],
    clients: ['ucode-mod-socket', 'ucode-mod-uloop', 'ucode-mod-rtnl', 'ucode-mod-digest'],
    activity: ['nlbwmon', 'luci-app-nlbwmon'],
    history: ['luci-app-statistics', 'rrdtool1', 'collectd-mod-interface', 'collectd-mod-rrdtool'],
    measurements: ['ucode-mod-socket', 'curl'],
    channels: ['ucode-mod-uloop', 'ucode-mod-nl80211'],
    protection: ['ucode-mod-socket'],
    protection_pairing: ['python3-light', 'python3-bcrypt', 'coreutils-stat', 'curl']
};
const modules = {
    'ucode-mod-uloop': 'uloop',
    'ucode-mod-socket': 'socket',
    'ucode-mod-rtnl': 'rtnl',
    'ucode-mod-digest': 'digest',
    'ucode-mod-nl80211': 'nl80211'
};
const optional_modules = {
    traffic: { marker: '/www/luci-static/resources/cortex/nlbw.js',
        packages: ['nlbwmon', 'luci-app-nlbwmon'] },
    latency: { marker: '/usr/sbin/cortex-latency',
        packages: ['ucode-mod-socket', 'curl'] },
    clientid: { marker: '/usr/sbin/cortex-clientid',
        packages: ['ucode-mod-socket', 'ucode-mod-uloop', 'ucode-mod-rtnl', 'ucode-mod-digest'] },
    chanai: { marker: '/usr/sbin/cortex-chanai',
        packages: ['ucode-mod-uloop', 'ucode-mod-nl80211'] },
    'dns-activity': { marker: '/usr/share/rpcd/ucode/easywrt-activity.uc',
        packages: [] },
    history: { marker: '/www/luci-static/resources/cortex/history.js',
        packages: ['luci-app-statistics', 'rrdtool1', 'collectd-mod-interface', 'collectd-mod-rrdtool'] },
    cloud: { marker: '/usr/share/rpcd/ucode/easywrt-cloud.uc',
        packages: ['curl'] },
    storage: { marker: '/usr/share/rpcd/ucode/easywrt-storage.uc',
        packages: [] },
    sqm: { marker: '/www/luci-static/resources/cortex/sqm.js',
        packages: ['sqm-scripts'] },
    parental: { marker: '/usr/share/rpcd/ucode/easywrt-parental.uc',
        packages: ['firewall4', 'nftables'] },
    vpn: { marker: '/www/luci-static/resources/cortex/wg.js',
        packages: ['luci-proto-wireguard', 'wireguard-tools'] }
};
const PROTECTION = '/usr/share/rpcd/ucode/easywrt-protection.uc';
const WIFI_VIEW = '/www/luci-static/resources/view/cortex/set/wifi.js';
function executable(path) {
    try {
        const st = stat(path);
        return !!st && st.type == 'file' && !!access(path, 'x');
    } catch (e) { return false; }
}
function present(path) {
    try {
        const st = stat(path);
        return !!st && st.type == 'file';
    } catch (e) { return false; }
}
function run_ok(cmd) {
    let p = null;
    try {
        p = popen(cmd, 'r');
        if (!p) return false;
        p.read('all');
        const rc = p.close();
        return type(rc) == 'int' && rc == 0;
    } catch (e) {
        try { if (p) p.close(); } catch (e2) {}
        return false;
    }
}
function module_ok(name) {
    try {
        const load = loadstring("import * as m from '" + name + "'; return m;");
        const mod = type(load) == 'function' ? load() : null;
        return type(mod) == 'object';
    } catch (e) { return false; }
}
function bcrypt_ok() {
    return executable('/usr/bin/python3') &&
        run_ok("/usr/bin/python3 -I -c 'import bcrypt' >/dev/null 2>&1");
}
function stat_ok() {
    for (let path in [ '/usr/bin/stat', '/bin/stat' ])
        if (executable(path) && run_ok("'" + path + "' -c '%u:%a' / >/dev/null 2>&1")) return true;
    return false;
}
function package_ok(name) {
    if (name in modules) return module_ok(modules[name]);
    if (name == 'curl') return executable('/usr/bin/curl');
    if (name == 'ethtool') return executable('/usr/sbin/ethtool') || executable('/sbin/ethtool');
    if (name == 'python3-light') return executable('/usr/bin/python3');
    if (name == 'python3-bcrypt') return bcrypt_ok();
    if (name == 'coreutils-stat') return stat_ok();
    if (name == 'sqm-scripts') return executable('/etc/init.d/sqm') && present('/usr/lib/sqm/piece_of_cake.qos');
    if (name == 'firewall4') return executable('/sbin/fw4');
    if (name == 'nftables') return executable('/usr/sbin/nft') || executable('/sbin/nft');
    if (name == 'nlbwmon') return executable('/usr/sbin/nlbwmon');
    if (name == 'luci-app-nlbwmon') return present('/usr/libexec/nlbwmon-action');
    if (name == 'luci-app-statistics') return present('/etc/config/luci_statistics') ||
        present('/usr/share/luci/menu.d/luci-app-statistics.json');
    if (name == 'rrdtool1') return executable('/usr/bin/rrdtool');
    if (name == 'collectd-mod-interface') return present('/usr/lib/collectd/interface.so');
    if (name == 'collectd-mod-rrdtool') return present('/usr/lib/collectd/rrdtool.so');
    if (name == 'luci-proto-wireguard') return present('/www/luci-static/resources/protocol/wireguard.js');
    if (name == 'luci-lib-uqr') return present('/www/luci-static/resources/uqr.js');
    if (name == 'wireguard-tools') return executable('/usr/bin/wg');
    return false;
}
function package_checked(name, cache) {
    if (cache[name] != null) return cache[name];
    let ok = false;
    try { ok = !!package_ok(name); } catch (e) { ok = false; }
    cache[name] = ok;
    return ok;
}
function protection_installed() {
    try { return !!stat(PROTECTION); } catch (e) { return true; }
}
function idof(mac) {
	if (!match(mac ?? '', /^[0-9a-fA-F][02468aAcCeE](:[0-9a-fA-F]{2}){5}$/) || mac == '00:00:00:00:00:00') return null;
	return lc(join('', split(mac, ':')));
}
// Lookout is optional. Never send its full snapshot (DNS, flows, etc.) to LuCI.
function roams() {
	try {
		let raw = readfile('/tmp/lookout/state.json', 2097152);
		if (!raw) return {};
		let state = json(raw), names = {}, moves = [];
		if (type(state.ts) != 'int' || state.ts > time() + 5 || type(state.devices) != 'array') return {};
		for (let n in state.nodes) {
			if (type(n.id) == 'string' && type(n.name) == 'string') names[n.id] = substr(n.name, 0, 64);
		}
		for (let d in state.devices) {
			if (type(d.mac) != 'string' || !idof(d.mac) || type(d.roams) != 'array') continue;
			for (let r in slice(d.roams, -50)) {
				if (type(r) != 'array' || type(r[0]) != 'int' || r[0] <= 0 || r[0] > state.ts ||
				    type(r[1]) != 'string' || type(r[2]) != 'string' || r[1] == r[2] || !names[r[1]] || !names[r[2]]) continue;
				push(moves, { ts: r[0], mac: uc(d.mac), from: names[r[1]], to: names[r[2]] });
			}
		}
		sort(moves, (a, b) => b.ts - a.ts);
		return { ts: state.ts, moves: slice(moves, 0, 100) };
	} catch (e) { return {}; }
}
let wol_mod = null;
function load_wol() {
    if (wol_mod) return wol_mod;
    try {
        const load = loadstring("import * as m from 'cortex.wol'; return m;");
        const mod = type(load) == 'function' ? load() : null;
        if (type(mod) == 'object' && type(mod.status) == 'function' && type(mod.wake) == 'function')
            wol_mod = mod;
    } catch (e) {}
    return wol_mod;
}
function hw_offload() {
    try {
        const d = require('uci').cursor().get_all('firewall', '@defaults[0]');
        return d?.flow_offloading == '1' && d?.flow_offloading_hw == '1';
    } catch (e) { return false; }
}
return { 'easywrt': {
    health: { call: function() {
        const line = split(readfile('/proc/stat') ?? '', '\n')[0];
        const cpu = split(trim(line), /\s+/);
        let total = 0;
        // Guest ticks are already accounted for in user and nice.
        for (let i = 1; i <= 8; i++) total += +(cpu[i] ?? 0);
        const count = readfile('/proc/sys/net/netfilter/nf_conntrack_count');
        const max = readfile('/proc/sys/net/netfilter/nf_conntrack_max');
        return { total, idle: +cpu[4] + +(cpu[5] ?? 0),
            connections: count == null ? null : +trim(count), limit: max == null ? null : +trim(max) };
    } },
    roams: { call: roams },
    wol_status: { call: function() {
        const mod = load_wol();
        if (!mod) return { available: false };
        try { return mod.status(); }
        catch (e) { return { available: false }; }
    } },
    wake: {
        args: { mac: '', iface: '' },
        call: function(req) {
            const mod = load_wol();
            if (!mod) return { ok: false, error: 'Wake-on-LAN module unavailable.' };
            try { return mod.wake(req?.args ?? {}); }
            catch (e) { return { ok: false, error: 'Failed to send Wake-on-LAN packet.' }; }
        }
    },
    dependencies: { args: { pairing: true }, call: function(req) {
        const pairing = !(req && req.args && req.args.pairing === false);
        const cache = {};
        const missing = {};
        for (let feature, names in features) {
            if (feature == 'protection' || feature == 'protection_pairing') continue;
            missing[feature] = filter(names, (name) => !package_checked(name, cache));
        }
        missing.protection = [];
        missing.protection_pairing = [];
        if (protection_installed()) {
            missing.protection = filter(features.protection, (name) => !package_checked(name, cache));
            if (pairing)
                missing.protection_pairing = filter(features.protection_pairing, (name) => !package_checked(name, cache));
        }
        const module_status = {};
        for (let id, def in optional_modules) {
            const installed = present(def.marker);
            const gaps = installed ? filter(def.packages, (name) => !package_checked(name, cache)) : [];
            module_status[id] = { installed, healthy: installed && length(gaps) == 0, missing: gaps };
        }
        if (module_status.vpn.installed) missing.vpn = module_status.vpn.missing;
        // Only the QR code needs this: Wi-Fi itself works without it.
        if (present(WIFI_VIEW)) missing.wifi_qr = filter(['luci-lib-uqr'], (name) => !package_checked(name, cache));
        // Only hardware offloading hides traffic from the normal counters.
        if (hw_offload()) missing.offload = filter(['ethtool'], (name) => !package_checked(name, cache));
        return { missing, modules: module_status };
    } }
} };
