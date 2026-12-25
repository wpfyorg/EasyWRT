// The same sample network backs the monitoring views and the settings tables.
const snap = network();
const now = Math.floor(Date.now() / 1000);
const section = (type, name, options) => ({ '.type': type, '.name': name, ...options });
const config = {
  system: [section('system', 'main', { hostname: snap.board.hostname, zonename: 'UTC', timezone: 'UTC' })],
  network: [
    section('device', 'bridge', { type: 'bridge', name: 'br-lan', ports: ['lan1', 'lan2', 'lan3'] }),
    section('interface', 'lan', { device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' }),
    section('interface', 'wan', { device: 'wan', proto: 'dhcp', metric: '10' })
  ],
  dhcp: [section('dnsmasq', 'dns', { domain: 'lan' }),
    section('dhcp', 'lan', { interface: 'lan', start: '20', limit: '150', leasetime: '12h' }),
    section('host', 'media', { name: 'media', mac: snap.clients[1].mac, ip: snap.clients[1].ip })],
  wireless: snap.radios.flatMap((radio, i) => [
    section('wifi-device', radio.name, { type: 'mac80211', band: i ? '2g' : '5g', country: 'US', htmode: radio.htmode, channel: String(radio.channel) }),
    section('wifi-iface', radio.ifaces[0].section, { device: radio.name, network: 'lan', mode: 'ap', ssid: 'Home', encryption: 'sae-mixed' })
  ]),
  firewall: [
    section('defaults', 'defaults', { input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }),
    section('zone', 'home', { name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' }),
    section('zone', 'internet', { name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT', masq: '1' }),
    section('forwarding', 'outbound', { src: 'lan', dest: 'wan' }),
    section('rule', 'renew', { name: 'Allow DHCP renewal', src: 'wan', proto: 'udp', dest_port: '68', target: 'ACCEPT', family: 'ipv4' }),
    section('rule', 'ping', { name: 'Allow ping', src: 'wan', proto: 'icmp', icmp_type: 'echo-request', target: 'ACCEPT', family: 'ipv4' }),
    section('ipset', 'servers', { name: 'Home servers', match: ['src_ip'], entry: ['192.168.1.21'] })
  ],
  adguardhome: [section('adguardhome', 'config', { enabled: '1' })],
  dropbear: [section('dropbear', 'ssh', { Port: '22', Interface: 'lan' })]
};

const wifi = Object.fromEntries(snap.radios.map(r => [r.name, { up: true, interfaces: r.ifaces,
  iwinfo: { channel: r.channel, noise: -94, country: 'US', txpower: 20 } }]));
const activity = {
  enabled: true, available: true, adguard: true, source: 'adguard', since: now - 43200, updated: now - 6,
  total: 26382, unique: 1452, guard: { queries: 26382, blocked: 3218, since: now - 43200 },
  apps: ['YouTube', 'Google', 'Netflix', 'Spotify', 'GitHub', 'WhatsApp'].map((name, i) => ({ name,
    category: ['Video', 'Search', 'Video', 'Music', 'Development', 'Messaging'][i], queries: 4800 - i * 875 }))
};
activity.sites = activity.apps.map(({ name, queries }) => ({ name: name.toLowerCase() + '.com', app: name, queries }));
activity.domains = activity.sites.map(site => ({ ...site, name: 'www.' + site.name }));
const hourly = {
  queries: [819, 734, 602, 486, 412, 510, 830, 1390, 2130, 1930, 2010, 2652, 2340, 1860, 1940, 2220, 2530, 2960, 3710, 4020, 3270, 3120, 1530, 1200],
  blocked: [128, 144, 83, 67, 63, 54, 110, 181, 360, 420, 451, 388, 290, 238, 216, 235, 362, 580, 542, 732, 620, 576, 330, 202],
  threats: Array(24).fill(0), adult: Array(24).fill(0)
};
const protection = {
  stats: { queries: hourly.queries.reduce((a, b) => a + b), blocked: hourly.blocked.reduce((a, b) => a + b),
    threats: 0, adult: 0, history: hourly },
  topClients: [14580, 8970, 6238, 5310, 3480].map((queries, i) => ({ name: snap.clients[i].ip, queries })),
  protection: true, filtering: true, logging: true, search: false, upstream: 2,
  allowed: ['docs.example.org'], domains: ['ads.example.org'], lists: [
    { name: 'AdGuard DNS filter', url: 'list:1', count: 208290, enabled: true },
    { name: 'AdAway Default Blocklist', url: 'list:2', count: 6540, enabled: true },
    { name: 'HaGeZi Threat Intelligence Feeds Mini', url: 'list:3', count: 0, enabled: false },
    { name: '1Hosts (Xtra)', url: 'list:4', count: 0, enabled: false }
  ],
  clients: snap.clients.slice(0, 3).map(c => ({ name: c.display, ids: [c.ip], filtering: true })),
  blocks: ['ads', 'telemetry', 'metrics', 'banner', 'tracking', 'pixel'].map((label, i) => ({
    domain: label + '.example.org', client: snap.clients[i].ip, time: new Date((now - 93 * i) * 1000).toISOString(),
    reason: 'Blocked by filter', rule: `||${label}.example.org^`, filter: 'AdGuard DNS filter' }))
};
const speedTests = [318, 296, 311].map((down, i) => ({ time: now - 3600 - 86400 * i, down, up: 87 + i,
  latency: 9 + i, server: { name: 'Metro', sponsor: 'Example Fiber' } }));
let testStart = null;
function speedStatus(time) {
  if (testStart == null) return { state: 'idle' };
  const elapsed = time - testStart;
  if (elapsed < 1200) return { state: 'running', phase: 'latency' };
  const latency = 8 + Math.floor(noise(testStart) * 5);
  const down = 298 + Math.round(noise(testStart + 1) * 27);
  const up = 82 + Math.round(noise(testStart + 2) * 11);
  const server = { name: 'Simulation' };
  if (elapsed >= 9200) return { state: 'done', time: Math.floor(time / 1000), server, latency, down, up };
  const upload = elapsed >= 5200, phase = upload ? 'upload' : 'download';
  const progress = (elapsed - (upload ? 5200 : 1200)) / 4000;
  const mbps = (upload ? up : down) * (1 - .65 * Math.exp(-8 * progress) + .04 * (noise(Math.floor(time / 400)) - .5));
  return { state: 'running', phase, server, latency, mbps, down: upload ? down : mbps, up: upload ? mbps : null };
}

const targets = ['1.1.1.1', '8.8.8.8'].map((host, i) => {
  const spark = Array.from({ length: 120 }, (_, j) => [now - (119 - j) * 5, Math.round(8 + 6 * i + 9 * noise(j + i * 527) ** 4)]);
  return { id: `dns${i}`, name: i ? 'Google' : 'Cloudflare', host, enabled: true, method: 'ping', spark,
    current: spark.at(-1)[1], last: now, avg: 10 + 6 * i, jitter: 2, loss: 0, samples: spark.length };
});
const channels = { enabled: true, running: true, radios: snap.radios.map((r, i) => ({ name: r.name,
  band: i ? '2g' : '5g', channel: r.channel, width: i ? 20 : 80, up: true, state: 'idle',
  dfs: { available: true }, width160: { available: false }, last_scan: now - 240, last_sample: now - 10,
  score: 82, ext_busy: 13, noise: -94, stations: r.ifaces[0].clients.length })) };
const events = snap.clients.map((c, i) => {
  const [day, month, date, year, time] = new Date((now - c.uptime) * 1000).toString().split(' ');
  const message = i % 2 ? `daemon.info dnsmasq-dhcp[812]: DHCPACK(br-lan) ${c.ip} ${c.mac} ${c.display}` :
    c.wireless ? `daemon.notice hostapd: ${c.wireless.iface.ifname}: AP-STA-CONNECTED ${c.mac}` : 'daemon.notice netifd: Network device lan1 link is up';
  return `${day} ${month} ${date} ${time} ${year} ${message}`;
}).join('\n');
const ap = { name: 'Upstairs', mac: '02:00:00:00:01:01', id: 'upstairs', address: '192.168.1.2',
  source: 'native', online: true, model: 'OpenWrt One',
  ports: [ { device: 'lan1', label: 'LAN 1', up: true, speed: 1000, duplex: 'full',
    mac: '02:00:00:00:01:03', rx_bytes: 123456789, tx_bytes: 98765432 } ],
  uplink: { device: 'lan1', kind: 'ethernet', peer: '02:00:00:00:00:01', confirmed: true },
  radios: [], clients: [
    { name: 'Office laptop', mac: '02:00:00:00:01:02', ssid: 'Home', signal: -52, channel: 44 }
  ] };

const hardware = {
  model: snap.board.model, cpu: 19, temperature: 52,
  memoryTotal: snap.info.memory.total, memoryUsed: snap.info.memory.total - snap.info.memory.available,
  overlayFree: snap.info.root.free * 1024, release: 'OpenWrt ' + snap.board.release.version, kernel: '6.12.122',
  radios: snap.radios.map((r, i) => ({ device: r.name, band: r.band, channel: r.channel,
    width: i ? 20 : 80, noise: i ? -92 : -94, busy: i ? 27 : 18, clients: r.ifaces[0].clients.length })),
  crc: Object.fromEntries(snap.ports.map(p => [p.device, 0]))
};
ap.hardware = { ...hardware, model: ap.model, cpu: 'ARMv8 Processor rev 4', temperature: 48,
  memoryTotal: 1073741824, memoryUsed: 420000000, overlayFree: 78000000, release: '25.12.6', kernel: '6.12.122', crc: { lan1: 0 } };
ap.stats = { uptime: 7200, memory: { total: 1073741824, available: 780000000 }, load: [0.08, 0.11, 0.15],
  root: { used: 20000, total: 98304 }, tmp: { used: 512, total: 65536 } };
const timelineEvents = (() => {
  const at = s => Math.floor(now - s);
  const tv = snap.clients[2], speaker = snap.clients[3], phone = snap.clients[4];
  return [
    { time: at(10), category: 'system', device: 'adguardhome', action: 'Service started', detail: '', signal: null, source: 'service' },
    { time: at(15), category: 'wifi', device: phone.mac, action: 'Connected', detail: 'Home · 5 GHz', signal: -54, source: 'hostapd' },
    { time: at(30), category: 'wifi', device: tv.mac, action: 'Disconnected', detail: 'Home · 5 GHz', signal: -78, source: 'hostapd' },
    { time: at(45), category: 'wifi', device: speaker.mac, action: 'Roamed', detail: 'Home · 2.4 GHz', signal: -61, source: 'hostapd' },
    { time: at(70), category: 'device', device: speaker.mac, action: 'Address assigned', detail: speaker.ip + ' on br-lan', signal: null, source: 'dhcp' },
    { time: at(90), category: 'wifi', device: tv.mac, action: 'Connected', detail: 'Home · 5 GHz', signal: -57, source: 'hostapd' },
    { time: at(120), category: 'vpn', device: 'WireGuard', action: 'VPN up', detail: 'Tunnel restarted', signal: null, source: 'wg-check' },
    { time: at(160), category: 'internet', device: 'wan', action: 'WAN up', detail: 'IPv4 and IPv6', signal: null, source: 'netifd' },
    { time: at(180), category: 'port', device: 'lan1', action: 'Link up', detail: '1000Mb/s/full', signal: null, source: 'netifd' },
    { time: at(240), category: 'system', device: 'router', action: 'System ready', detail: 'OpenWrt ' + snap.board.release.version, signal: null, source: 'procd' }
  ].sort((a, b) => b.time - a.time);
})();
const analytics = {
  status: { events: true, regions: true, usb: false, geoip: true, running: true },
  summary: { days: 1, available: true, since: now - 86400, truncated: false,
    regions: [
      { code: 'IN', direct: 36000000000, vpn: 4000000000, unknown: 0, connections: 326, devices: [
        { device: 'Living Room TV', direct: 18000000000, vpn: 0, unknown: 0, connections: 120 },
        { device: 'Kitchen speaker', direct: 6000000000, vpn: 0, unknown: 0, connections: 80 } ] },
      { code: 'US', direct: 6000000000, vpn: 20000000000, unknown: 0, connections: 214, devices: [
        { device: 'Studio Mac', direct: 2000000000, vpn: 12000000000, unknown: 0, connections: 89 },
        { device: 'Media server', direct: 0, vpn: 6000000000, unknown: 0, connections: 53 },
        { device: 'Pixel 9', direct: 2000000000, vpn: 2000000000, unknown: 0, connections: 44 },
        { device: 'Office printer', direct: 2000000000, vpn: 0, unknown: 0, connections: 28 } ] },
      { code: 'SG', direct: 4000000000, vpn: 10000000000, unknown: 0, connections: 97, devices: [] },
      { code: 'DE', direct: 2000000000, vpn: 6000000000, unknown: 0, connections: 65, devices: [] },
      { code: 'JP', direct: 1000000000, vpn: 4000000000, unknown: 0, connections: 48, devices: [] },
      { code: 'GB', direct: 0, vpn: 3000000000, unknown: 0, connections: 29, devices: [] },
      { code: 'AU', direct: 2000000000, vpn: 0, unknown: 0, connections: 18, devices: [] },
      { code: 'ZZ', direct: 0, vpn: 0, unknown: 2000000000, connections: 11, devices: [] }
    ] }
};
