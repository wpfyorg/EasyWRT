'use strict';

const _ = text => text === 'ISP Speed Test' ? 'Simulate Speed Test' : text;
String.prototype.format = function (...args) {
  return this.replace(/%[sd]/g, () => args.shift());
};
const L = {
  env: { resource: './resources', resource_version: 'demo' },
  resource: path => './' + path,
  require: name => Promise.resolve(modules[name] || null),
  resolveDefault: (promise, fallback) => promise.catch(() => fallback),
  toArray: value => Array.isArray(value) ? value : value == null ? [] : [value],
  hasSystemFeature: name => name === 'hostapd',
  url(...parts) {
    const path = parts.join('/').replace(/^admin\//, '');
    if (path === 'settings') return '?settings/overview';
    return Object.hasOwn(pages, path) ? '?' + path : '#unavailable';
  }
};

function content(node, children) {
  node.replaceChildren(...[children].flat(Infinity).filter(c => c != null && c !== false));
  return node;
}
function E(tag, attrs, children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (typeof value === 'function') el.addEventListener(key, value);
    else if (value != null && value !== false) el.setAttribute(key, value);
  }
  content(el, children);
  if (tag === 'a' && (el.getAttribute('href')?.startsWith('#unavailable') || el.hash === '#new') && !attrs.click) {
    el.removeAttribute('href');
    el.setAttribute('aria-disabled', 'true');
  }
  if (tag === 'button') {
    const label = el.textContent.trim();
    const action = el.matches('.btn:not(.u-st-btn), .u-link, .u-icon-edit, .u-icon-btn, .u-cp-tog, .u-qact, .u-pdanger-i, .u-lat-ebtn, [role=switch], [role=radio]');
    if (action && !browse.test(label)) {
      el.disabled = true;
      el.dataset.readonly = '';
      el.title = 'Read-only demo';
    }
  }
  return el;
}

// Action buttons default to disabled; navigation, table filters and chart tabs stay usable.
const browse = /^(Refresh|Close|Cancel|Back|Done|Restore|View \(\d+\)|Top (Apps|Domains|Websites)|Show (all details|summary)|Clear filters|Customize Columns|Download (activity CSV|CSV|JSON)|Open JSON file|Dashboard Widgets|Manage access points|Feature dependencies|DNS Activity|Traffic insights|[25](\.4)? GHz.*)$/i;
function lockFields(root) {
  const controls = 'input, textarea, select, button[data-readonly]';
  for (const field of root.matches(controls) ? [root] : root.querySelectorAll(controls)) {
    if (field.disabled || field.matches('[type=search], [type=file]')) continue;
    if (field.hasAttribute('data-readonly') || (field.closest('.u-set, .u-pnl, dialog') && !field.closest('.u-pt-side, .u-pfilt')))
      field.disabled = true;
  }
}
function unavailable() {
  alert('This action needs a router and is unavailable in the demo.');
}

// Only the LuCI helpers used by these views. No router transport or credentials.
let ticks = 0, idle = 0, cancelled = false;
function health() {
  const time = Date.now(), step = Math.floor(time / 3000);
  const [down, up] = interfaceRates('wan', time / 1000);
  const load = Math.min(1, (down + up * 1.5) / 320e6);
  const cpu = Math.round(7 + 12 * noise(step) + 64 * load);
  const ram = .36 + .045 * noise(Math.floor(step / 6)) + .018 * noise(step + 27) + .045 * load;
  snap.info.memory.available = Math.round(snap.info.memory.total * (1 - ram));
  ticks += 100;
  idle += 100 - cpu;
  return { total: ticks, idle, connections: Math.round(350 + load * 280 + noise(step) * 30), limit: 16384 };
}
const modules = {
  view: { extend: view => view },
  baseclass: { extend(methods) {
    if (!methods.__init__) return methods;
    function Widget(...args) { this.__init__(...args); }
    Widget.prototype = methods;
    return Widget;
  } },
  dom: { content },
  poll: { add: (fn, seconds) => setInterval(fn, seconds * 1000) },
  fs: { read: async () => '', exec_direct: async file => file === '/sbin/logread' ? events : '',
    exec: async (file, args) => file === '/sbin/ip' && args[0] === '-4' ?
      { code: 0, stdout: 'default via 203.0.113.1 dev wan metric 10\n192.168.1.0/24 dev br-lan proto kernel scope link src 192.168.1.1' } : { code: 1 } },
  uci: {
    load: async () => [],
    sections: (name, type) => (config[name] || []).filter(s => !type || s['.type'] === type),
    get(name, id, key) {
      const index = /^@(.+)\[(\d+)\]$/.exec(id);
      const row = index ? this.sections(name, index[1])[+index[2]] : this.sections(name).find(s => s['.name'] === id);
      return key ? row?.[key] : row;
    },
    get_first(name, type, key) { return this.get(name, `@${type}[0]`, key); }
  },
  ui: { addNotification: unavailable, menu: { load: async () => menu, getChildren: node => Object.values(node.children) },
    showModal(title, body) {
      const dialog = E('dialog', {}, [E('h3', {}, title), body]);
      document.body.append(dialog);
      dialog.onclose = () => dialog.remove();
      dialog.showModal();
    },
    hideModal: () => document.querySelector('dialog')?.close()
  },
  rpc: { declare: ({ object, method, expect }) => async (mac, range) => {
    if (object === 'cortex.live' && method === 'history') {
      const t = Date.now(), totals = [[0, 0], [0, 0]];
      const rows = Array.from({ length: 151 }, (_, i) => {
        const time = t - (150 - i) * 2000;
        return [time, ...[mac, range].map((name, k) => name ? interfaceRates(name, time / 1000)
          .map((rate, j) => totals[k][j] += Math.round(rate / 4)) : null)];
      });
      return { t, rows };
    }
    if (method === 'dependencies') return { live: [], clients: [], activity: [], history: [], measurements: [], channels: [] };
    if (method === 'countrylist') return [{ iso3166: 'US', country: 'United States' }];
    if (method === 'freqlist') return mac === 'radio0'
      ? [36, 40, 44, 48, 52, 56, 60, 64, 149, 153, 157, 161].map(channel => ({ channel, mhz: 5000 + channel * 5 }))
      : Array.from({ length: 11 }, (_, i) => ({ channel: i + 1, mhz: 2412 + i * 5 }));
    if (object === 'easywrt.protection' && method === 'engine')
      return { profile: 'adguardhome', running: true, enabled: true, available: true, managed: true, saved: true, stats: protection.stats };
    if (object === 'easywrt.protection' && method === 'snapshot') return protection;
    if (object === 'easywrt.storage' && method === 'status') return { mode: 'ram', collecting: true, volumes: [] };
    if (object === 'easywrt.activity' && method === 'snapshot') return activity;
    if (object === 'easywrt.timeline' && method === 'events') return { events: timelineEvents, persistent: false, truncated: false };
    if (object === 'cortex.hw' && method === 'hardware') return hardware;
    if (object === 'cortex.hw' && method === 'offload') return { software: true, hardware: false, hardware_driver: false, flows: { total: 412, software: 118, hardware: 0 } };
    if (object === 'easywrt.analytics') {
      if (method === 'status') return analytics.status;
      if (method === 'summary') return { ...analytics.summary, days: Number(mac) || analytics.summary.days };
      if (method === 'lookup') return { countries: { '198.51.100.10': 'US', '198.51.100.11': 'IN', '198.51.100.12': 'SG', '198.51.100.13': 'DE', '198.51.100.14': 'JP', '198.51.100.15': 'GB', '198.51.100.16': 'AU' } };
    }
    if (object === 'cortex.chanai' && method === 'status') return channels;
    if (object === 'cortex.chanai' && method === 'get_settings') return { enabled: true, mode: 'manual' };
    if (method === 'getConntrackList') return { result: snap.clients.map((c, i) => ({ src: c.ip, sport: 53600 + i,
      dst: '198.51.100.' + (10 + i), dport: 443, layer4: i % 2 ? 'udp' : 'tcp', bytes: c.down, packets: Math.ceil(c.down / 1300) })) };
    if (object === 'easywrt.storage' && method === 'download') return { counts: { domains: Object.fromEntries(activity.domains.map(d => [d.name, d.queries])) } };
    if (object === 'cortex.speedtest') {
      if (method === 'history') return speedTests.slice(0, mac);
      if (method === 'get_schedule') return { enabled: true, interval: 'daily', time: '04:00' };
      if (method === 'start') { cancelled = false; testStart = Date.now(); return { ok: true }; }
      if (method === 'cancel') { cancelled = true; testStart = null; return { ok: true }; }
      if (method === 'status') {
        if (cancelled) return { state: 'cancelled' };
        const result = speedStatus(Date.now());
        if (result.state === 'done') {
          speedTests.unshift(result);
          testStart = null;
        }
        return result;
      }
    }
    if (object === 'cortex.latency' && method === 'status') {
      const time = Math.floor(Date.now() / 1000);
      const [down, up] = interfaceRates('wan', time);
      targets.forEach((target, i) => {
        if (target.last === time) return;
        target.last = time;
        target.current = Math.round(8 + i * 6 + 4 * noise(time + i) + down / 25e6 + up / 6e6);
        target.spark.shift();
        target.spark.push([time, target.current]);
      });
      return { running: true, enabled: true, interval: 5, targets };
    }
    if (object === 'cortex.latency' && method === 'history') {
      const target = targets.find(t => t.id === mac);
      const step = range === '1h' ? 30 : 720;
      return { host: target.host, points: target.spark.map(([, ms], i) => [now - (119 - i) * step, ms, ms - 1, ms + 3, 0]) };
    }
    if (object === 'cortex.clientid' && method === 'history') {
      const step = range === '1h' ? 60 : 1440;
      const start = now - step * 60, weight = 1 / (1 + Number(mac.slice(-1))) ** 2;
      const [rx, tx] = [0, 1].map(k => Array.from({ length: 60 }, (_, i) => rates(start + i * step)[k] * step * weight / 12));
      return { start, step, rx, tx };
    }
    if (method === 'engine') return { profile: 'adguardhome', configured: true, running: true, available: true, enabled: true };
    if (method === 'health') return health();
    return expect ? Object.values(expect)[0] : { ok: false, error: 'Read-only demo' };
  } }
};

function network() {
  const wan = { interface: 'wan', device: 'wan', up: true, proto: 'dhcp', uptime: 321400,
    'ipv4-address': [{ address: '203.0.113.42', mask: 24 }] };
  const lan = { interface: 'lan', device: 'br-lan', up: true, 'ipv4-address': [{ address: '192.168.1.1', mask: 24 }] };
  const radios = ['5 GHz', '2.4 GHz'].map((band, i) => {
    const radio = { name: 'radio' + i, band, channel: i ? 6 : 36, htmode: i ? 'HE20' : 'HE80' };
    radio.ifaces = [{ radio, section: 'home' + i, up: true, ssid: 'Home', ifname: `phy${i}-ap0`, mode: 'ap', clients: [] }];
    return radio;
  });
  const clients = [
    ['Studio Mac', 'laptop', 'Apple'], ['Media server', 'server', 'Synology'],
    ['Living Room TV', 'tv', 'Samsung'], ['Kitchen speaker', 'speaker', 'Google'],
    ['Pixel 9', 'phone', 'Google'], ['Office printer', 'printer', 'HP'],
    ['iPad Air', 'tablet', 'Apple'], ['Doorbell', 'camera', 'Ring']
  ].map(([display, kind, vendor], i) => {
    const ip = '192.168.1.' + (20 + i), mac = '02:00:00:00:00:0' + i;
    const iface = i >= 2 && radios[i % 2].ifaces[0], signal = -39 - i * 4;
    const down = Math.round(24000000 / (i + 1) ** 2), up = Math.round(down / 7);
    const client = { display, name: display, kind, vendor, ident: { vendor, vendor_source: 'fingerprint' },
      ip, mac, ipaddrs: [ip], ip6addrs: [], online: true,
      down, up, activity: down + up, rx_bytes: down * 1350, tx_bytes: up * 1350, uptime: 84530 - i * 9500,
      network: 'lan', via: iface ? 'Home · ' + iface.radio.band : 'LAN ' + (i + 1), tech: iface ? 'WiFi 6' : 'GbE',
      experience: signal < -65 ? 'Good' : 'Excellent' };
    if (iface) {
      client.wireless = { iface, sta: { signal, mac, he: true } };
      client.signal = signal;
      iface.clients.push(client);
    } else client.port = 'lan' + (i + 1);
    return client;
  });
  const ports = ['wan', 'lan1', 'lan2', 'lan3'].map((device, i) => {
    const up = i < 3;
    return { device, label: device.toUpperCase(), role: i ? 'lan' : 'wan', up,
      speed: up ? 1000 : null, duplex: up ? 'full' : null, mac: '02:00:00:00:10:0' + i,
      stats: up ? { tx_bytes: Math.round(4.3e9 / (i + 1)), rx_bytes: Math.round(7.8e8 / (i + 1)),
        tx_packets: Math.round(3200000 / (i + 1)), rx_packets: Math.round(810000 / (i + 1)),
        tx_errors: 0, rx_errors: 0, tx_dropped: 0, rx_dropped: 0 } : {},
      clients: clients.filter(c => c.port === device) };
  });
  return { board: { hostname: 'Home', model: 'OpenWrt One', release: { version: '25.12.6' } },
    info: { uptime: 321400, memory: { total: 1073741824, available: 681574400 }, root: { total: 98304, free: 64000 } },
    uplink: { kind: 'wan', iface: wan }, wans: [wan], lan, ifaces: [wan, lan], devices: {}, netcfg: {},
    ports, clients, identify: true, llonly: [], radios, wifaces: radios.flatMap(r => r.ifaces) };
}

// Time-keyed samples keep the chart continuous across reloads and range changes.
function noise(seed) {
  let x = Math.imul(seed ^ (seed >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}
function rates(t) {
  // A transfer starts at a random offset and lasts part of a time window.
  function burst(seconds, seed, mbps) {
    const slot = Math.floor(t / seconds) + seed;
    const elapsed = t % seconds - noise(slot) * seconds * .45;
    const duration = seconds * (.08 + .45 * noise(slot + 913));
    const envelope = Math.max(0, Math.min(1, elapsed, duration - elapsed));
    return envelope * mbps * noise(slot + 415) * (.75 + .5 * noise(Math.floor(t) + seed));
  }
  const down = .6 + noise(Math.floor(t)) * 1.8 + burst(9, 302, 18) + burst(41, 17, 58) + burst(143, 91, 105);
  const up = .25 + down * .026 + burst(14, 217, 4) + burst(67, 752, 21);
  return [down * 1e6, up * 1e6];
}

function interfaceRates(name, t) {
  const [down, up] = rates(t);
  // On a Wi-Fi AP, transmitted bytes are downloads for the client.
  if (name.includes('phy0')) return [up * .38, down * .55];
  if (name.includes('phy1')) return [up * .16, down * .08];
  if (testStart != null && t * 1000 >= testStart) {
    const test = speedStatus(t * 1000);
    if (test.phase === 'download') return [test.mbps * 1e6, up];
    if (test.phase === 'upload') return [down, test.mbps * 1e6];
  }
  return [down, up];
}

const menu = { children: {} };
function navigation(page) {
  const ui = modules['cortex.ui'];
  const theme = E('button', { type: 'button', class: 'u-iconbtn', 'aria-label': 'Dark mode' });
  function darkMode(on) {
    document.documentElement.dataset.darkmode = String(on);
    theme.setAttribute('aria-pressed', String(on));
    theme.replaceChildren(ui.icon(on ? 'sun' : 'moon'));
  }
  darkMode(document.documentElement.dataset.darkmode === 'true');
  theme.onclick = () => {
    const on = theme.getAttribute('aria-pressed') !== 'true';
    ui.store('demo.dark', on);
    darkMode(on);
  };
  document.querySelector('#indicators').append(theme);
  const icons = { dashboard: 'gauge', topology: 'waypoints', devices: 'router', clients: 'monitor', timeline: 'history',
    insights: 'chart-column', 'status/logs/events': 'scroll-text', 'settings/overview': 'settings' };
  const settings = page.startsWith('settings/') || page === 'ports';
  document.body.classList.add(settings ? 'u-k-set' : page === 'dashboard' ? 'u-k-app' : 'u-k-side');
  const side = document.querySelector('#u-side'), select = document.querySelector('#demo-settings');
  const list = E('ul', { class: 'u-snav-list' });
  if (settings) {
    side.className = 'u-snav';
    side.setAttribute('aria-label', 'Settings');
    side.append(list);
    select.onchange = () => { location.href = '?' + select.value; };
  }
  for (const [id, [title]] of Object.entries(pages)) {
    let node = menu;
    for (const name of ['admin', ...id.split('/')]) node = node.children[name] ??= { name, children: {} };
    node.title = title;
    if (!settings || !(id === 'ports' || id.startsWith('settings/'))) continue;
    list.append(E('li', {}, E('a', { class: 'u-snav-i' + (id === page ? ' active' : ''), href: '?' + id,
      'aria-current': id === page ? 'page' : null }, title)));
    select.append(E('option', { value: id, selected: id === page }, title));
  }
  const admin = menu.children.admin;
  admin.children.settings ??= { name: 'settings', children: {} };
  admin.children.settings.children.accesspoints ??= { name: 'accesspoints', title: 'Access Points' };
  for (const [id, icon] of Object.entries(icons)) {
    const label = icon === 'settings' ? 'Settings' : pages[id][0];
    const active = id === page || (settings && icon === 'settings');
    const link = E('a', { href: '?' + id, class: 'u-rail-i' + (active ? ' active' : ''),
      'aria-current': active ? 'page' : null, 'aria-label': label, 'data-label': label }, ui.icon(icon));
    document.querySelector('#u-railtop').append(E('li', {}, link));
  }
}

async function start() {
  const key = location.search.slice(1);
  const page = Object.hasOwn(pages, key) ? key : 'dashboard';
  document.title = pages[page][0] + ' · EasyWRT demo';
  // Insights uses app.css cards, not the horizontal Settings action buttons.
  if (page === 'insights') document.querySelector('link[data-cortex-set]')?.remove();
  navigation(page);
  // Editors can replace fields or re-enable their save buttons after validation.
  new MutationObserver(records => {
    for (const change of records) {
      if (change.type === 'attributes' && !change.target.disabled) lockFields(change.target);
      for (const node of change.addedNodes) {
        if (node.nodeType === 1 && node.isConnected) lockFields(node);
      }
    }
  }).observe(document.body, { subtree: true, childList: true, attributeFilter: ['disabled'] });
  const data = modules['cortex.data'];
  window.addEventListener('hashchange', () => {
    if (!location.hash.startsWith('#unavailable')) return;
    history.replaceState(null, '', location.pathname + location.search);
    unavailable();
  });
  const counters = {};
  Object.assign(data, {
    load: async () => snap, loadOpt: async names => names.filter(name => config[name]), info: async () => snap.info,
    board: async () => snap.board, ifaces: async () => snap.ifaces, ports: async () => snap.ports,
    radios: async () => wifi, wireless: async () => snap, netDevices: async () => snap.devices,
    leases: async () => ({ dhcp_leases: snap.clients.map(c => ({ hostname: c.name, ipaddr: c.ip, macaddr: c.mac, expires: 3600 })) }),
    isp: async () => ({ enabled: true, name: 'Example Fiber' }),
    devStatus: async name => {
      const now = Date.now(), c = counters[name] ??= { time: now, rx_bytes: 0, tx_bytes: 0 };
      const [down, up] = interfaceRates(name, now / 1000);
      c.rx_bytes += Math.round(down * (now - c.time) / 8000);
      c.tx_bytes += Math.round(up * (now - c.time) / 8000);
      c.time = now;
      return { statistics: c };
    }
  });
  modules['cortex.activity'].snapshot = async () => activity;
  modules['cortex.accesspoints'].snapshot = async () => ({ inventory: true, ready: true, aps: [ap], candidates: [] });
  modules['cortex.nlbw'].periods = async () => [];
  modules['cortex.nlbw'].names = async () => ({ 'HTTPS 0': 'HTTPS', 'QUIC 0': 'QUIC', 'Other 0': 'Other' });
  modules['cortex.nlbw'].runState = async () => ({ ok: true, data: await modules['cortex.nlbw'].run() });
  modules['cortex.nlbw'].run = async () => ({ columns: ['mac', 'proto', 'port', 'rx_bytes', 'tx_bytes', 'conns'],
    data: snap.clients.map((c, i) => [c.mac, ['HTTPS', 'QUIC', 'Other'][i % 3], 0, c.rx_bytes, c.tx_bytes, 342 - i * 39]) });
  modules['cortex.chart'].rrd = async (file, range, mode) => {
    const span = { '1h': 3600, '1d': 86400, '1w': 604800, '1m': 2592000 }[range];
    const end = Math.floor(Date.now() / 60000) * 60000;
    const times = Array.from({ length: 121 }, (_, i) => end - span * 1000 * (120 - i) / 120);
    const samples = times.map(time => Array.from({ length: 12 }, (_, i) => interfaceRates(file, time / 1000 - i * span / 1440)));
    const cols = [0, 1].map(k => samples.map(bucket => {
      const values = bucket.map(pair => pair[k] / 8);
      return mode === 'MAX' ? Math.max(...values) : values.reduce((a, b) => a + b) / values.length;
    }));
    return { times, cols };
  };
  const view = modules[pages[page][1]];
  if (page === 'dashboard') view.cpuTicks = { total: 0, idle: 0 };
  content(document.querySelector('#view'), await view.render(await view.load()));
  if (page === 'dashboard') modules.poll.add(() => view.latency.refresh(), 3);
}
