// EasyWRT dependency report. No caller-supplied filesystem paths or commands.
'use strict';
import { stat, readfile } from 'fs';

const packages = {
    'ucode-mod-uloop': '/usr/lib/ucode/uloop.so',
    'ucode-mod-socket': '/usr/lib/ucode/socket.so',
    'ucode-mod-rtnl': '/usr/lib/ucode/rtnl.so',
    'ucode-mod-digest': '/usr/lib/ucode/digest.so',
    'ucode-mod-nl80211': '/usr/lib/ucode/nl80211.so',
    'curl': '/usr/bin/curl',
    'nlbwmon': '/usr/sbin/nlbwmon',
    'luci-app-nlbwmon': '/usr/libexec/nlbwmon-action',
    'rrdtool1': '/usr/bin/rrdtool',
    'luci-app-statistics': '/etc/config/luci_statistics'
};
const features = {
    live: ['ucode-mod-uloop'],
    clients: ['ucode-mod-socket', 'ucode-mod-uloop', 'ucode-mod-rtnl', 'ucode-mod-digest'],
    activity: ['nlbwmon', 'luci-app-nlbwmon'],
    history: ['luci-app-statistics', 'rrdtool1'],
    measurements: ['ucode-mod-socket', 'curl'],
    channels: ['ucode-mod-uloop', 'ucode-mod-nl80211']
};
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
    dependencies: { call: function() {
        const missing = {};
        for (let feature, names in features)
            missing[feature] = filter(names, (name) => !stat(packages[name]));
        return { missing };
    } }
} };
