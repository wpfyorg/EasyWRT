// NODE_PATH=.work/tests/node_modules node --test tests/wan-ddns.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const format = function (...args) {
  return this.replace(/%(?:\.\d+)?[sd]|%\.\d+f/g, (m) => {
    const v = args.shift();
    if (m.endsWith('f')) return Number(v).toFixed(Number(m.match(/\.(\d+)f/)[1]));
    return v;
  });
};
String.prototype.format ||= format;

function makeDom() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/settings/internet' });
  const { window } = dom;
  const { document } = window;
  window.matchMedia = () => ({ matches: true, addEventListener() {} });
  window.requestAnimationFrame = () => 0;
  window.String.prototype.format = format;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null && val !== false) el.setAttribute(key, val);
    }
    el.append(...[children].flat(Infinity).filter((x) => x != null && x !== false));
    return el;
  }
  return { window, document, E };
}

function loadModule(file, env) {
  return Function(...Object.keys(env), fs.readFileSync(path.join(resources, file), 'utf8'))(...Object.values(env));
}

function makeHarness({
  ddnsInstalled = true,
  ddnsSections = [],
  networkSections = [{ '.name': 'wan', '.type': 'interface', proto: 'dhcp', device: 'eth0' }],
  defaultProviders = ['cloudflare.com-v4.json', 'duckdns.org.json', 'no-ip.com.json'],
  customProviders = [],
  providerListFile = null,
  ddnsStatus = null,
  ddnsStatusError = false,
  ifaces = [{ interface: 'wan', up: true, 'ipv4-address': [{ address: '203.0.113.10', mask: 24 }] }]
} = {}) {
  const { window, document, E } = makeDom();
  const calls = {
    uciLoad: [], uciSet: [], uciUnset: [], uciAdd: [], uciRemove: [],
    fsList: [], fsRead: [], rpc: [], wanSave: [], modals: []
  };

  const configs = {
    network: Object.fromEntries(networkSections.map((s) => [s['.name'], { ...s }])),
    ddns: Object.fromEntries(ddnsSections.map((s) => [s['.name'], { '.type': 'service', ...s }])),
    system: { cfg0: { '.name': 'cfg0', '.type': 'system', hostname: 'OpenWrt' } },
    firewall: {}
  };

  const uci = {
    async load(pkg) {
      calls.uciLoad.push(pkg);
      if (pkg === 'ddns' && !ddnsInstalled)
        throw new Error('RPC call to uci/get failed with ubus code 4: Object not found');
      return Array.isArray(pkg) ? pkg : [pkg];
    },
    async loadPackage(pkg) {
      if (pkg === 'ddns' && !ddnsInstalled) throw new Error('missing');
      return {};
    },
    sections(conf, type) {
      const map = configs[conf] || {};
      return Object.values(map).filter((s) => !type || s['.type'] === type);
    },
    get(conf, sid, opt) {
      const s = configs[conf]?.[sid];
      if (!s) return null;
      return opt !== undefined ? (s[opt] ?? null) : s;
    },
    set(conf, sid, opt, val) {
      calls.uciSet.push([conf, sid, opt, val]);
      configs[conf] ||= {};
      configs[conf][sid] ||= { '.name': sid };
      configs[conf][sid][opt] = val;
    },
    unset(conf, sid, opt) {
      calls.uciUnset.push([conf, sid, opt]);
      if (configs[conf]?.[sid]) delete configs[conf][sid][opt];
    },
    add(conf, type, name) {
      const sid = name || `${type}_${Object.keys(configs[conf] || {}).length + 1}`;
      calls.uciAdd.push([conf, type, sid]);
      configs[conf] ||= {};
      configs[conf][sid] = { '.name': sid, '.type': type };
      return sid;
    },
    remove(conf, sid) {
      calls.uciRemove.push([conf, sid]);
      if (configs[conf]) delete configs[conf][sid];
    }
  };

  const rpc = {
    declare(spec) {
      return async (...args) => {
        calls.rpc.push([spec.object, spec.method, args]);
        if (spec.object === 'luci.ddns' && spec.method === 'get_services_status') {
          if (ddnsStatusError) throw new Error('Object not found');
          return ddnsStatus;
        }
        return null;
      };
    }
  };

  const fsMod = {
    async list(dir) {
      calls.fsList.push(dir);
      if (dir === '/usr/share/ddns/default')
        return defaultProviders.map((name) => ({ name }));
      if (dir === '/usr/share/ddns/custom')
        return customProviders.map((name) => ({ name }));
      throw new Error('ENOENT');
    },
    async read(file) {
      calls.fsRead.push(file);
      if (file === '/usr/share/ddns/list' && providerListFile != null)
        return providerListFile;
      throw new Error('ENOENT');
    }
  };

  let modalNode = null;
  const ui = {
    showModal(title, body) {
      modalNode = E('div', { 'class': 'modal', 'data-title': title }, body);
      document.body.appendChild(modalNode);
      calls.modals.push({ open: true, title, node: modalNode });
    },
    hideModal() {
      if (modalNode) modalNode.remove();
      modalNode = null;
      calls.modals.push({ open: false });
    }
  };

  const L = {
    require(name) {
      return Promise.reject(new Error(`not installed: ${name}`));
    },
    resolveDefault(p, fallback) {
      return Promise.resolve(p).catch(() => fallback);
    },
    toArray(v) {
      if (v == null) return [];
      return Array.isArray(v) ? v : [v];
    },
    url: (s) => '/' + s
  };

  const domHelper = {
    content(el, children) {
      el.replaceChildren(...[children].flat(Infinity).filter((x) => x != null && x !== false));
    }
  };

  const data = {
    IP4: /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/,
    MAC: /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i,
    HOSTNAME: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/,
    isIp6: () => true,
    isIp: () => true,
    ip2n: () => 0,
    n2ip: () => '0.0.0.0',
    v6expand: () => '',
    splitList: (s) => String(s || '').trim() ? String(s).trim().split(/\s+/) : [],
    portLabel: (p) => p,
    netLabel: (n) => n,
    icon: (name) => E('span', { 'class': 'cx-icon', 'data-icon': name }),
    ifaces: async () => ifaces,
    ago: (ts) => `${ts}s`,
    loadOpt: async (names) => names.filter((n) => n !== 'ddns' || ddnsInstalled)
  };

  const setEnv = {
    baseclass: { extend: (o) => {
      function C(...a) { if (this.__init__) this.__init__(...a); }
      Object.assign(C.prototype, o);
      Object.assign(C, o);
      return C;
    } },
    dom: domHelper,
    uci, ui, rpc, data, L,
    E, _: (s) => s, window, document, HTMLElement: window.HTMLElement, Event: window.Event
  };
  const set = loadModule('cortex/set.js', setEnv);

  const wan = {
    PPPOE_MTU: 1492,
    read(s) {
      return {
        proto: s?.proto || 'dhcp', device: s?.device || 'eth0', port: s?.device || 'eth0',
        macaddr: '', mtu1500: true, mtu: '', service: '', ac: '', hostuniq: '', demand: '',
        padiattempts: '', paditimeout: '', pppdopts: '', hostname: '', vendorid: '', clientid: '',
        lcpfail: '5', lcpint: '1', lcpadaptive: true, vlan: '', tagged: false,
        address: '', netmask: '', gateway: '', user: '', pass: '', extraips: [],
        sendopts: [], dns4auto: true, dns1: '', dns2: '', v6mode: 'off', v6opts: [],
        pdauto: true, pdsize: '', dns6auto: true, ip6addr: '', ip6gw: '', ip6prefix: '',
        dns6a: '', dns6b: '', metric: ''
      };
    },
    companion: n => configs.network[n + '6'] ? { ours: configs.network[n + '6'].device === configs.network[n].device } : null,
    wans: () => uci.sections('network', 'interface'),
    shared: () => false,
    freeName: () => 'wan2',
    save(n, w, ports) { calls.wanSave.push([n, w, ports]); }
  };

  const wfEnv = {
    baseclass: { extend: (o) => o },
    dom: domHelper,
    fs: fsMod,
    uci, ui, rpc, data, set, wan, L,
    E, _: (s) => s, window, document, HTMLElement: window.HTMLElement, Event: window.Event
  };
  const wanform = loadModule('cortex/wanform.js', wfEnv);
  const wanSection = configs.network.wan;
  const ctxFor = (overrides = {}) => ({
    ports: ['eth0'],
    br: null,
    up: () => true,
    guarded: () => null,
    live: Object.fromEntries(ifaces.map((i) => [i.interface, i])),
    ...overrides
  });

  return {
    wanform, configs, calls, document, window, wanSection, ctxFor,
    getModal: () => modalNode
  };
}

function setFieldValue(modal, labelText, value) {
  const rows = Array.from(modal.querySelectorAll('.u-frow'));
  const row = rows.find((r) => r.querySelector('.u-flabel')?.textContent.trim() === labelText);
  assert.ok(row, `field row "${labelText}" should exist`);
  const input = row.querySelector('input, select');
  assert.ok(input, `control for "${labelText}" should exist`);
  if (input.type === 'checkbox') {
    input.checked = !!value;
    input.dispatchEvent(new input.ownerDocument.defaultView.Event('change', { bubbles: true }));
  } else if (input.type === 'radio') {
    const radio = row.querySelector(`input[type="radio"][value="${value}"]`);
    assert.ok(radio, `radio value "${value}" for "${labelText}" should exist`);
    radio.checked = true;
    radio.dispatchEvent(new input.ownerDocument.defaultView.Event('change', { bubbles: true }));
  } else if (input.tagName === 'SELECT') {
    input.value = value;
    input.dispatchEvent(new input.ownerDocument.defaultView.Event('change', { bubbles: true }));
  } else {
    input.value = value;
    input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true }));
  }
  return row;
}

function clickButton(container, labelText) {
  const btn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent.trim() === labelText);
  assert.ok(btn, `button "${labelText}" should exist`);
  btn.click();
  return btn;
}

test('DDNS section is completely hidden when ddns-scripts / ddns UCI is absent', async () => {
  const h = makeHarness({ ddnsInstalled: false });
  await h.wanform.load();

  assert.equal(h.wanform.have.ddns, false);
  assert.deepEqual(h.wanform.providers, []);
  assert.deepEqual(h.calls.fsList, []);
  assert.deepEqual(h.calls.fsRead, []);
  assert.equal(h.calls.rpc.length, 0);

  const { form, before } = h.wanform.build(h.wanSection, h.ctxFor());
  assert.equal(form.rows.some((r) => r.key === 'ddns'), false);
  assert.equal(form.node.querySelector('.u-wddns'), null);

  h.wanform.save('wan', form.values(), ['eth0'], before);
  h.wanform.removeExtras('wan');
  assert.equal(h.calls.uciSet.some(([c]) => c === 'ddns'), false);
  assert.equal(h.calls.uciAdd.some(([c]) => c === 'ddns'), false);
  assert.equal(h.calls.uciRemove.some(([c]) => c === 'ddns'), false);
});

test('Discovers providers from default/custom directories and falls back to /usr/share/ddns/list', async () => {
  const h1 = makeHarness({
    defaultProviders: ['duckdns.org.json', 'README.txt', 'no-ip.com.json'],
    customProviders: ['mycustom.example.json', 'duckdns.org.json']
  });
  await h1.wanform.load();
  assert.equal(h1.wanform.have.ddns, true);
  assert.deepEqual(h1.wanform.providers, ['duckdns.org', 'mycustom.example', 'no-ip.com']);
  assert.deepEqual(h1.calls.fsRead, []);

  // Cloudflare should not appear in select when cloudflare.com-v4 is not installed
  const { form } = h1.wanform.build(h1.wanSection, h1.ctxFor());
  clickButton(form.node.querySelector('.u-wddns'), 'Create New');
  const opts = Array.from(h1.getModal().querySelectorAll('select option')).map((o) => o.value);
  assert.deepEqual(opts, ['duckdns.org', 'mycustom.example', 'no-ip.com']);

  // Fallback to JSON /usr/share/ddns/list
  const h2 = makeHarness({
    defaultProviders: [],
    customProviders: [],
    providerListFile: JSON.stringify({ 'dynv6.com': { ipv4: 'default/dynv6.com.json' }, 'cloudflare.com-v4': {} })
  });
  await h2.wanform.load();
  assert.deepEqual(h2.wanform.providers, ['cloudflare.com-v4', 'dynv6.com']);

  // Fallback to text /usr/share/ddns/list
  const h3 = makeHarness({
    defaultProviders: [],
    customProviders: [],
    providerListFile: '# comment\n"freedns.afraid.org" "http://..."\n"duckdns.org" "http://..."\n'
  });
  await h3.wanform.load();
  assert.deepEqual(h3.wanform.providers, ['duckdns.org', 'freedns.afraid.org']);
});

test('Lists WAN/WAN6/WAN_6 DDNS entries and renders live status only when luci.ddns RPC returns data', async () => {
  const ddnsSections = [
    { '.name': 'wan_v4', enabled: '1', service_name: 'cloudflare.com-v4', domain: 'home@example.com', lookup_host: 'home.example.com', username: 'Bearer', password: 'tok', interface: 'wan', ip_network: 'wan', ip_source: 'network' },
    { '.name': 'wan_v6', enabled: '1', service_name: 'duckdns.org', domain: 'v6.duckdns.org', lookup_host: 'v6.duckdns.org', password: 'duck', interface: 'wan6', ip_network: 'wan6', use_ipv6: '1', ip_source: 'network' },
    { '.name': 'wan_p6', enabled: '0', service_name: 'no-ip.com', domain: 'p6.ddns.net', lookup_host: 'p6.ddns.net', username: 'u', password: 'p', ip_network: 'wan_6', use_ipv6: '1', ip_source: 'network' },
    { '.name': 'other_wan', enabled: '1', service_name: 'duckdns.org', domain: 'other.duckdns.org', interface: 'wan2', ip_network: 'wan2' }
  ];

  // Case 1: luci.ddns RPC absent (rejects) -> Status column omitted cleanly
  const noRpc = makeHarness({ ddnsSections, ddnsStatusError: true });
  await noRpc.wanform.load();
  const f1 = noRpc.wanform.build(noRpc.wanSection, noRpc.ctxFor()).form;
  const headers1 = Array.from(f1.node.querySelectorAll('.u-wddns th')).map((th) => th.textContent);
  assert.deepEqual(headers1, ['Service', 'Hostname', 'Address']);
  const rows1 = Array.from(f1.node.querySelectorAll('.u-wddns tbody tr')).map((tr) => tr.textContent);
  assert.equal(rows1.length, 3);
  assert.ok(rows1.some((t) => t.includes('Cloudflare') && t.includes('home.example.com')));
  assert.ok(rows1.some((t) => t.includes('duckdns.org') && t.includes('v6.duckdns.org') && t.includes('IPv6')));
  assert.ok(rows1.some((t) => t.includes('no-ip.com') && t.includes('p6.ddns.net') && t.includes('Off')));
  assert.equal(rows1.some((t) => t.includes('other.duckdns.org')), false);

  // Case 2: luci.ddns RPC present -> Status column shown with IP, running state & tooltip
  const withRpc = makeHarness({
    ddnsSections,
    ddnsStatus: {
      wan_v4: { pid: 4321, ip: '203.0.113.10', last_update: 1700000000 },
      wan_v6: { pid: 0, ip: '2001:db8::1', last_update: '2026-12-28 12:00' }
    }
  });
  await withRpc.wanform.load();
  const f2 = withRpc.wanform.build(withRpc.wanSection, withRpc.ctxFor()).form;
  const headers2 = Array.from(f2.node.querySelectorAll('.u-wddns th')).map((th) => th.textContent);
  assert.deepEqual(headers2, ['Service', 'Hostname', 'Address', 'Status']);
  const statusCells = Array.from(f2.node.querySelectorAll('.u-wddns tbody tr td:nth-child(4)'));
  assert.match(statusCells[0].textContent, /203\.0\.113\.10/);
  assert.match(statusCells[0].querySelector('.u-stat').dataset.tip, /Last update:/);
  assert.match(statusCells[1].textContent, /Stopped · 2001:db8::1/);
  assert.match(statusCells[1].querySelector('.u-stat').dataset.tip, /2026-12-28 12:00/);
  assert.equal(statusCells[2].textContent, 'Off');
});

test('CRUD for Cloudflare (IPv4, apex, IPv4+IPv6) stages proper UCI options with unique section IDs', async () => {
  const h = makeHarness({
    networkSections: [
      { '.name': 'wan', '.type': 'interface', proto: 'dhcp', device: 'eth0' },
      { '.name': 'wan6', '.type': 'interface', proto: 'dhcpv6', device: 'eth0' }
    ]
  });
  await h.wanform.load();
  const { form, before } = h.wanform.build(h.wanSection, h.ctxFor());
  const wrap = form.node.querySelector('.u-wddns');

  // 1. Add IPv4 Cloudflare subdomain
  clickButton(wrap, 'Create New');
  const m1 = h.getModal();
  const tokRow = setFieldValue(m1, 'API Token', 'cf-secret-token');
  assert.match(tokRow.textContent, /\/etc\/config\/ddns/);
  setFieldValue(m1, 'Hostname', 'home.example.com');
  setFieldValue(m1, 'Zone Name', 'example.com');
  setFieldValue(m1, 'Address', '4');
  clickButton(m1, 'Create');
  assert.equal(h.getModal(), null);

  // 2. Add apex IPv4+IPv6 Cloudflare entry
  clickButton(wrap, 'Create New');
  const m2 = h.getModal();
  setFieldValue(m2, 'Hostname', 'example.com');
  setFieldValue(m2, 'Zone Name', 'example.com');
  setFieldValue(m2, 'API Token', 'cf-apex-token');
  setFieldValue(m2, 'Address', 'both');
  clickButton(m2, 'Create');
  assert.equal(h.getModal(), null);

  assert.equal(form.dirty(), true);
  h.wanform.save('wan', form.values(), ['eth0'], before);

  // Verify unique section IDs: wan_ddns, wan_ddns2, wan_ddns6
  assert.deepEqual(h.calls.uciAdd.map(([, , sid]) => sid), ['wan_ddns', 'wan_ddns2', 'wan_ddns6']);
  assert.equal(h.configs.ddns.wan_ddns.service_name, 'cloudflare.com-v4');
  assert.equal(h.configs.ddns.wan_ddns.domain, 'home@example.com');
  assert.equal(h.configs.ddns.wan_ddns.lookup_host, 'home.example.com');
  assert.equal(h.configs.ddns.wan_ddns.username, 'Bearer');
  assert.equal(h.configs.ddns.wan_ddns.password, 'cf-secret-token');
  assert.equal(h.configs.ddns.wan_ddns.ip_source, 'network');
  assert.equal(h.configs.ddns.wan_ddns.interface, 'wan');
  assert.equal(h.configs.ddns.wan_ddns.ip_network, 'wan');
  assert.equal(h.configs.ddns.wan_ddns.enabled, '1');

  assert.equal(h.configs.ddns.wan_ddns2.domain, '@example.com');
  assert.equal(h.configs.ddns.wan_ddns2.lookup_host, 'example.com');

  assert.equal(h.configs.ddns.wan_ddns6.use_ipv6, '1');
  assert.equal(h.configs.ddns.wan_ddns6.interface, 'wan6');
  assert.equal(h.configs.ddns.wan_ddns6.ip_network, 'wan6');
  // ddns field must not leak into wan.save
  assert.equal('ddns' in h.calls.wanSave[0][1], false);
});

test('CRUD for generic provider (add, edit, disable, delete) and wan_6 fallback when wan6 is absent', async () => {
  const h = makeHarness({
    defaultProviders: ['duckdns.org.json', 'no-ip.com.json'],
    ddnsSections: [
      { '.name': 'existing_noip', enabled: '1', service_name: 'no-ip.com', domain: 'old.ddns.net', lookup_host: 'old.ddns.net', username: 'alice', password: 'oldpw', interface: 'wan', ip_network: 'wan', ip_source: 'network' }
    ]
  });
  await h.wanform.load();
  const { form, before } = h.wanform.build(h.wanSection, h.ctxFor());
  const wrap = form.node.querySelector('.u-wddns');

  // 1. Add generic IPv6 DuckDNS entry with custom lookup_host
  clickButton(wrap, 'Create New');
  const m1 = h.getModal();
  setFieldValue(m1, 'Service', 'duckdns.org');
  setFieldValue(m1, 'Hostname', 'myhost');
  setFieldValue(m1, 'Lookup Hostname', 'myhost.duckdns.org');
  setFieldValue(m1, 'Username', 'ignored-user');
  const pwRow = setFieldValue(m1, 'Password / Token', 'duck-token-99');
  assert.match(pwRow.textContent, /\/etc\/config\/ddns/);
  setFieldValue(m1, 'Address', '6');
  clickButton(m1, 'Create');

  // 2. Edit existing no-ip entry: change hostname, password, and disable
  wrap.querySelector('tbody tr').click();
  const m2 = h.getModal();
  setFieldValue(m2, 'Hostname', 'new.ddns.net');
  setFieldValue(m2, 'Password / Token', 'newpw');
  setFieldValue(m2, 'Status', false);
  clickButton(m2, 'Done');

  h.wanform.save('wan', form.values(), ['eth0'], before);

  assert.equal(h.configs.ddns.wan_ddns6.service_name, 'duckdns.org');
  assert.equal(h.configs.ddns.wan_ddns6.domain, 'myhost');
  assert.equal(h.configs.ddns.wan_ddns6.lookup_host, 'myhost.duckdns.org');
  assert.equal(h.configs.ddns.wan_ddns6.username, 'ignored-user');
  assert.equal(h.configs.ddns.wan_ddns6.password, 'duck-token-99');
  assert.equal(h.configs.ddns.wan_ddns6.use_ipv6, '1');
  assert.equal(h.configs.ddns.wan_ddns6.interface, 'wan_6');

  assert.equal(h.configs.ddns.existing_noip.domain, 'new.ddns.net');
  assert.equal(h.configs.ddns.existing_noip.lookup_host, 'new.ddns.net');
  assert.equal(h.configs.ddns.existing_noip.password, 'newpw');
  assert.equal(h.configs.ddns.existing_noip.enabled, '0');

  // 3. Delete existing entry
  const hDel = makeHarness({ ddnsSections: [h.configs.ddns.existing_noip] });
  await hDel.wanform.load();
  const fDel = hDel.wanform.build(hDel.wanSection, hDel.ctxFor());
  fDel.form.node.querySelector('.u-wddns tbody tr').click();
  clickButton(hDel.getModal(), 'Remove');
  hDel.wanform.save('wan', fDel.form.values(), ['eth0'], fDel.before);
  assert.deepEqual(hDel.calls.uciRemove, [['ddns', 'existing_noip']]);
  assert.equal(hDel.configs.ddns.existing_noip, undefined);
});

test('Preserves untouched UCI options on existing ddns sections and stages nothing when unchanged', async () => {
  const existing = {
    '.name': 'custom_ddns',
    enabled: '1',
    service_name: 'cloudflare.com-v4',
    domain: 'home@example.com',
    lookup_host: 'home.example.com',
    username: 'Bearer',
    password: 'keep-password',
    interface: 'wan',
    ip_source: 'web',
    ip_url: 'https://checkip.example.com',
    use_https: '1',
    cacert: '/etc/ssl/certs',
    check_interval: '10',
    check_unit: 'minutes'
  };

  // Case A: Untouched DDNS -> zero ddns UCI writes
  const h0 = makeHarness({ ddnsSections: [existing] });
  await h0.wanform.load();
  const b0 = h0.wanform.build(h0.wanSection, h0.ctxFor());
  assert.equal(b0.form.dirty(), false);
  h0.wanform.save('wan', b0.form.values(), ['eth0'], b0.before);
  assert.equal(h0.calls.uciSet.some(([c]) => c === 'ddns'), false);
  assert.equal(h0.calls.uciUnset.some(([c]) => c === 'ddns'), false);

  // Case B: Disable only -> stages ONLY enabled='0'; preserves use_https, cacert, check_interval, ip_url, ip_source
  const h1 = makeHarness({ ddnsSections: [existing] });
  await h1.wanform.load();
  const b1 = h1.wanform.build(h1.wanSection, h1.ctxFor());
  b1.form.node.querySelector('.u-wddns tbody tr').click();
  setFieldValue(h1.getModal(), 'Status', false);
  clickButton(h1.getModal(), 'Done');
  h1.wanform.save('wan', b1.form.values(), ['eth0'], b1.before);

  const ddnsWrites = h1.calls.uciSet.filter(([c]) => c === 'ddns');
  assert.deepEqual(ddnsWrites, [['ddns', 'custom_ddns', 'enabled', '0']]);
  assert.equal(h1.calls.uciUnset.some(([c]) => c === 'ddns'), false);
  assert.equal(h1.configs.ddns.custom_ddns.use_https, '1');
  assert.equal(h1.configs.ddns.custom_ddns.cacert, '/etc/ssl/certs');
  assert.equal(h1.configs.ddns.custom_ddns.check_interval, '10');
  assert.equal(h1.configs.ddns.custom_ddns.ip_url, 'https://checkip.example.com');
  assert.equal(h1.configs.ddns.custom_ddns.ip_source, 'web');
  assert.equal(h1.configs.ddns.custom_ddns.ip_network, undefined);
});

test('CGNAT and RFC 1918 WAN IP warning shows only when applicable and hides on public IP, IPv6, or ip_source=web', async () => {
  const netEntry = {
    '.name': 'wan_ddns', enabled: '1', service_name: 'duckdns.org',
    domain: 'home.duckdns.org', lookup_host: 'home.duckdns.org', password: 'tok',
    interface: 'wan', ip_network: 'wan', ip_source: 'network'
  };

  for (const privIp of ['10.0.0.5', '172.16.10.2', '192.168.1.50', '100.64.20.3']) {
    const h = makeHarness({
      ddnsSections: [netEntry],
      ifaces: [{ interface: 'wan', up: true, 'ipv4-address': [{ address: privIp, mask: 24 }] }]
    });
    await h.wanform.load();
    const { form } = h.wanform.build(h.wanSection, h.ctxFor());
    const warn = form.node.querySelector('.u-wddns-cgnat');
    assert.ok(warn, `warning should render for private/CGNAT WAN IP ${privIp}`);
    assert.match(warn.textContent, new RegExp(privIp.replace(/\./g, '\\.')));
    assert.match(warn.textContent, /private or CGNAT/i);
    assert.match(warn.textContent, /skips private IPv4/i);
    assert.doesNotMatch(warn.textContent, /non-routable IP|external IP detection/i);

    // Modal also shows warning for IPv4 and hides it when switched to IPv6
    clickButton(form.node.querySelector('.u-wddns'), 'Create New');
    const modal = h.getModal();
    const modalWarnRow = modal.querySelector('.u-wddns-cgnat').closest('.u-frow');
    assert.equal(modalWarnRow.hidden, false);
    setFieldValue(modal, 'Address', '6');
    assert.equal(modalWarnRow.hidden, true);
    clickButton(modal, 'Cancel');
  }

  // Hidden on public WAN IP (including boundary IPs outside RFC 1918 / CGNAT)
  for (const pubIp of ['203.0.113.10', '172.32.0.1', '100.128.0.1', '192.167.1.1']) {
    const h = makeHarness({
      ddnsSections: [netEntry],
      ifaces: [{ interface: 'wan', up: true, 'ipv4-address': [{ address: pubIp, mask: 24 }] }]
    });
    await h.wanform.load();
    const { form } = h.wanform.build(h.wanSection, h.ctxFor());
    assert.equal(form.node.querySelector('.u-wddns-cgnat'), null, `warning must hide on public WAN IP ${pubIp}`);
  }

  // Hidden on CGNAT WAN when IPv4 entry uses ip_source='web'
  const hWeb = makeHarness({
    ddnsSections: [{ ...netEntry, ip_source: 'web' }],
    ifaces: [{ interface: 'wan', up: true, 'ipv4-address': [{ address: '100.64.5.5', mask: 10 }] }]
  });
  await hWeb.wanform.load();
  assert.equal(hWeb.wanform.build(hWeb.wanSection, hWeb.ctxFor()).form.node.querySelector('.u-wddns-cgnat'), null);

  // Hidden on CGNAT WAN when only IPv6 DDNS entry exists
  const hV6 = makeHarness({
    ddnsSections: [{ ...netEntry, use_ipv6: '1', interface: 'wan6', ip_network: 'wan6' }],
    ifaces: [{ interface: 'wan', up: true, 'ipv4-address': [{ address: '100.64.5.5', mask: 10 }] }]
  });
  await hV6.wanform.load();
  assert.equal(hV6.wanform.build(hV6.wanSection, hV6.ctxFor()).form.node.querySelector('.u-wddns-cgnat'), null);
});

test('Validation rejects invalid hostnames, Cloudflare wildcards, mismatched zones, and missing credentials', async () => {
  const h = makeHarness();
  await h.wanform.load();
  const { form, before } = h.wanform.build(h.wanSection, h.ctxFor());
  const wrap = form.node.querySelector('.u-wddns');

  // 1. Cloudflare: invalid hostname, mismatched zone, missing API token
  clickButton(wrap, 'Create New');
  const m1 = h.getModal();
  setFieldValue(m1, 'Hostname', 'not a host');
  setFieldValue(m1, 'Zone Name', 'example.com');
  setFieldValue(m1, 'API Token', '');
  clickButton(m1, 'Create');
  assert.ok(h.getModal(), 'modal must stay open on invalid Cloudflare input');
  assert.ok(m1.querySelectorAll('.u-frow.u-invalid').length >= 2);

  // Fix hostname to valid FQDN, but wrong zone
  setFieldValue(m1, 'Hostname', 'home.other.com');
  setFieldValue(m1, 'Zone Name', 'example.com');
  setFieldValue(m1, 'API Token', 'tok');
  clickButton(m1, 'Create');
  assert.ok(h.getModal(), 'modal must reject hostname outside Cloudflare zone');

  // 2. Generic: single label without lookup_host, invalid lookup_host, empty password
  setFieldValue(m1, 'Service', 'duckdns.org');
  setFieldValue(m1, 'Hostname', 'singlelabel');
  setFieldValue(m1, 'Lookup Hostname', '');
  setFieldValue(m1, 'Password / Token', '');
  clickButton(m1, 'Create');
  assert.ok(h.getModal(), 'modal must reject single-label host without lookup_host and empty password');

  setFieldValue(m1, 'Hostname', 'home.duckdns.org');
  setFieldValue(m1, 'Lookup Hostname', 'http://bad');
  setFieldValue(m1, 'Password / Token', 'tok');
  clickButton(m1, 'Create');
  assert.ok(h.getModal(), 'modal must reject invalid lookup_host');
  clickButton(m1, 'Cancel');

  // 3. Cloudflare wildcard hostname is rejected
  clickButton(wrap, 'Create New');
  const mWild = h.getModal();
  setFieldValue(mWild, 'Service', 'cloudflare.com-v4');
  setFieldValue(mWild, 'Hostname', '*.example.com');
  setFieldValue(mWild, 'Zone Name', 'example.com');
  setFieldValue(mWild, 'API Token', 'tok');
  clickButton(mWild, 'Create');
  assert.ok(h.getModal(), 'modal must reject wildcard hostname for Cloudflare');
  assert.ok(mWild.querySelectorAll('.u-frow.u-invalid').length >= 1);
  clickButton(mWild, 'Cancel');

  // Nothing staged on invalid attempts
  h.wanform.save('wan', form.values(), ['eth0'], before);
  assert.equal(h.calls.uciAdd.length, 0);
  assert.equal(h.calls.uciSet.length, 0);
});

test('removeExtras leaves a separately configured wan6 alone', async () => {
  const h = makeHarness({ networkSections: [
    { '.name': 'wan', '.type': 'interface', device: 'eth0' },
    { '.name': 'wan6', '.type': 'interface', device: 'eth1' }
  ], ddnsSections: [{ '.name': 'other', enabled: '1', interface: 'wan6', ip_network: 'wan6' }] });
  await h.wanform.load();
  h.wanform.removeExtras('wan');
  assert.equal(h.configs.ddns.other.enabled, '1');
});

test('removeExtras disables active DDNS services bound to removed WAN', async () => {
  const h = makeHarness({
    ddnsSections: [
      { '.name': 'w1', enabled: '1', interface: 'wan', ip_network: 'wan' },
      { '.name': 'w1_6', enabled: '1', interface: 'wan6', ip_network: 'wan6', use_ipv6: '1' },
      { '.name': 'w2', enabled: '1', interface: 'wan2', ip_network: 'wan2' }
    ]
  });
  await h.wanform.load();
  h.wanform.removeExtras('wan');
  assert.equal(h.configs.ddns.w1.enabled, '0');
  assert.equal(h.configs.ddns.w1_6.enabled, '0');
  assert.equal(h.configs.ddns.w2.enabled, '1');
});

test('Disabling a custom update_script service keeps Custom provider and does not write service_name', async () => {
  const h = makeHarness({
    ddnsSections: [
      {
        '.name': 'custom_script',
        enabled: '1',
        update_script: '/usr/local/bin/my-ddns.sh',
        domain: 'script.example.com',
        lookup_host: 'script.example.com',
        interface: 'wan',
        ip_network: 'wan',
        ip_source: 'network'
      }
    ]
  });
  await h.wanform.load();
  const { form, before } = h.wanform.build(h.wanSection, h.ctxFor());
  const wrap = form.node.querySelector('.u-wddns');
  assert.match(wrap.querySelector('tbody tr td:first-child').textContent, /Custom/);

  wrap.querySelector('tbody tr').click();
  const modal = h.getModal();
  const select = modal.querySelector('select');
  assert.equal(select.value, '');
  assert.equal(select.options[0].value, '');
  assert.equal(select.options[0].textContent, 'Custom');

  setFieldValue(modal, 'Status', false);
  clickButton(modal, 'Done');
  assert.equal(h.getModal(), null);

  h.wanform.save('wan', form.values(), ['eth0'], before);
  assert.deepEqual(h.calls.uciSet.filter(([c]) => c === 'ddns'), [['ddns', 'custom_script', 'enabled', '0']]);
  assert.equal(h.configs.ddns.custom_script.service_name, undefined);
  assert.equal(h.configs.ddns.custom_script.update_script, '/usr/local/bin/my-ddns.sh');
});

test('Cloudflare global-key row preserves email when token unchanged and switches username to Bearer when token changes', async () => {
  const globalKeySection = {
    '.name': 'cf_global',
    enabled: '1',
    service_name: 'cloudflare.com-v4',
    domain: 'home@example.com',
    lookup_host: 'home.example.com',
    username: 'admin@example.com',
    password: 'legacy-global-api-key',
    interface: 'wan',
    ip_network: 'wan',
    ip_source: 'network'
  };

  // Unchanged token (disable only): preserve email username
  const hKeep = makeHarness({ ddnsSections: [globalKeySection] });
  await hKeep.wanform.load();
  const bKeep = hKeep.wanform.build(hKeep.wanSection, hKeep.ctxFor());
  bKeep.form.node.querySelector('.u-wddns tbody tr').click();
  setFieldValue(hKeep.getModal(), 'Status', false);
  clickButton(hKeep.getModal(), 'Done');
  hKeep.wanform.save('wan', bKeep.form.values(), ['eth0'], bKeep.before);
  assert.equal(hKeep.configs.ddns.cf_global.username, 'admin@example.com');
  assert.equal(hKeep.configs.ddns.cf_global.password, 'legacy-global-api-key');
  assert.equal(hKeep.configs.ddns.cf_global.enabled, '0');

  // Updated token: switch username to Bearer and write new token
  const hTok = makeHarness({ ddnsSections: [globalKeySection] });
  await hTok.wanform.load();
  const bTok = hTok.wanform.build(hTok.wanSection, hTok.ctxFor());
  bTok.form.node.querySelector('.u-wddns tbody tr').click();
  setFieldValue(hTok.getModal(), 'API Token', 'scoped-cf-api-token');
  clickButton(hTok.getModal(), 'Done');
  hTok.wanform.save('wan', bTok.form.values(), ['eth0'], bTok.before);
  assert.equal(hTok.configs.ddns.cf_global.username, 'Bearer');
  assert.equal(hTok.configs.ddns.cf_global.password, 'scoped-cf-api-token');
});

test('Existing valid services (custom URL without password, Cloudflare apex without @, GoDaddy @ forms) can be disabled and edited', async () => {
  const ddnsSections = [
    {
      '.name': 'url_key',
      enabled: '1',
      update_url: 'https://ddns.example/update?key=embedded&ip=[IP]',
      domain: 'home.example.com',
      lookup_host: 'home.example.com',
      interface: 'wan',
      ip_network: 'wan',
      ip_source: 'network'
    },
    {
      '.name': 'cf_apex',
      enabled: '1',
      service_name: 'cloudflare.com-v4',
      domain: 'example.com',
      username: 'Bearer',
      password: 'cf-tok',
      interface: 'wan',
      ip_network: 'wan',
      ip_source: 'network'
    },
    {
      '.name': 'gd_apex',
      enabled: '1',
      service_name: 'godaddy.com-v1',
      domain: '@example.com',
      lookup_host: 'example.com',
      username: 'gdkey',
      password: 'gdsecret',
      interface: 'wan',
      ip_network: 'wan',
      ip_source: 'network'
    },
    {
      '.name': 'gd_sub',
      enabled: '1',
      service_name: 'godaddy.com-v1',
      domain: 'a.b@example.com',
      lookup_host: 'a.b.example.com',
      username: 'gdkey',
      password: 'gdsecret',
      interface: 'wan',
      ip_network: 'wan',
      ip_source: 'network'
    }
  ];

  const h = makeHarness({ ddnsSections });
  await h.wanform.load();
  const { form, before } = h.wanform.build(h.wanSection, h.ctxFor());
  const wrap = form.node.querySelector('.u-wddns');

  // Verify Cloudflare apex without @ parsed host & zone as example.com
  const rows = () => Array.from(wrap.querySelectorAll('tbody tr'));
  assert.equal(rows().length, 4);

  // 1. Disable custom URL with empty password
  rows()[0].click();
  setFieldValue(h.getModal(), 'Status', false);
  clickButton(h.getModal(), 'Done');
  assert.equal(h.getModal(), null);

  // 2. Check Cloudflare apex without @ has Zone Name = example.com and Hostname = example.com, and can be disabled
  rows()[1].click();
  const mCf = h.getModal();
  const cfRows = Array.from(mCf.querySelectorAll('.u-frow'));
  const cfHostVal = cfRows.find((r) => r.querySelector('.u-flabel')?.textContent.trim() === 'Hostname').querySelector('input').value;
  const cfZoneVal = cfRows.find((r) => r.querySelector('.u-flabel')?.textContent.trim() === 'Zone Name').querySelector('input').value;
  assert.equal(cfHostVal, 'example.com');
  assert.equal(cfZoneVal, 'example.com');
  // Editing Cloudflare host to wildcard is still rejected
  setFieldValue(mCf, 'Hostname', '*.example.com');
  clickButton(mCf, 'Done');
  assert.ok(h.getModal(), 'Cloudflare wildcard edit must be rejected');
  // Restoring example.com and disabling succeeds
  setFieldValue(mCf, 'Hostname', 'example.com');
  setFieldValue(mCf, 'Status', false);
  clickButton(mCf, 'Done');
  assert.equal(h.getModal(), null);

  // 3. Disable GoDaddy @example.com
  rows()[2].click();
  setFieldValue(h.getModal(), 'Status', false);
  clickButton(h.getModal(), 'Done');
  assert.equal(h.getModal(), null);

  // 4. Edit password on GoDaddy a.b@example.com without touching domain
  rows()[3].click();
  setFieldValue(h.getModal(), 'Password / Token', 'gdsecret2');
  clickButton(h.getModal(), 'Done');
  assert.equal(h.getModal(), null);

  h.wanform.save('wan', form.values(), ['eth0'], before);
  assert.equal(h.configs.ddns.url_key.enabled, '0');
  assert.equal(h.configs.ddns.url_key.service_name, undefined);
  assert.equal(h.configs.ddns.cf_apex.enabled, '0');
  assert.equal(h.configs.ddns.cf_apex.domain, 'example.com');
  assert.equal(h.configs.ddns.gd_apex.enabled, '0');
  assert.equal(h.configs.ddns.gd_sub.password, 'gdsecret2');
  assert.equal(h.configs.ddns.gd_sub.domain, 'a.b@example.com');
});

test('Leftover /etc/config/ddns with no installed providers hides DDNS UI and writes nothing', async () => {
  const h = makeHarness({
    ddnsInstalled: true,
    defaultProviders: [],
    customProviders: [],
    providerListFile: '',
    ddnsSections: [
      { '.name': 'leftover', enabled: '1', service_name: 'duckdns.org', domain: 'old.duckdns.org', password: 'tok', interface: 'wan', ip_network: 'wan', ip_source: 'network' }
    ]
  });
  await h.wanform.load();

  assert.equal(h.wanform.have.ddns, false);
  assert.deepEqual(h.wanform.providers, []);

  const { form, before } = h.wanform.build(h.wanSection, h.ctxFor());
  assert.equal(form.rows.some((r) => r.key === 'ddns'), false);
  assert.equal(form.node.querySelector('.u-wddns'), null);

  h.wanform.save('wan', form.values(), ['eth0'], before);
  h.wanform.removeExtras('wan');
  assert.equal(h.calls.uciSet.some(([c]) => c === 'ddns'), false);
  assert.equal(h.calls.uciAdd.some(([c]) => c === 'ddns'), false);
  assert.equal(h.calls.uciRemove.some(([c]) => c === 'ddns'), false);
  assert.equal(h.configs.ddns.leftover.enabled, '1');
});

test('IPv6 DDNS binds to static WAN directly when ip6addr is configured inline without wan6', async () => {
  const h = makeHarness({
    networkSections: [
      { '.name': 'wan', '.type': 'interface', proto: 'static', device: 'eth0', ipaddr: '203.0.113.10', netmask: '255.255.255.0', ip6addr: '2001:db8::2/64' }
    ]
  });
  await h.wanform.load();
  const { form, before } = h.wanform.build(h.wanSection, h.ctxFor());
  clickButton(form.node.querySelector('.u-wddns'), 'Create New');
  const modal = h.getModal();
  setFieldValue(modal, 'Service', 'duckdns.org');
  setFieldValue(modal, 'Hostname', 'v6inline.duckdns.org');
  setFieldValue(modal, 'Password / Token', 'tok');
  setFieldValue(modal, 'Address', '6');
  clickButton(modal, 'Create');

  h.wanform.save('wan', form.values(), ['eth0'], before);
  assert.equal(h.configs.ddns.wan_ddns6.use_ipv6, '1');
  assert.equal(h.configs.ddns.wan_ddns6.interface, 'wan');
  assert.equal(h.configs.ddns.wan_ddns6.ip_network, 'wan');
});

test('WAN removal prioritizes ip_network when ip_source is network so removing wan preserves wan2 rows', async () => {
  const h = makeHarness({
    ddnsSections: [
      { '.name': 'w1', enabled: '1', ip_source: 'network', interface: 'wan', ip_network: 'wan' },
      { '.name': 'w2_via_ipnet', enabled: '1', ip_source: 'network', interface: 'wan', ip_network: 'wan2' },
      { '.name': 'w1_web', enabled: '1', ip_source: 'web', interface: 'wan', ip_network: 'wan2' }
    ]
  });
  await h.wanform.load();

  // wan editor should list w1 and w1_web, not w2_via_ipnet
  const { form } = h.wanform.build(h.wanSection, h.ctxFor());
  assert.equal(form.node.querySelectorAll('.u-wddns tbody tr').length, 2);

  h.wanform.removeExtras('wan');
  assert.equal(h.configs.ddns.w1.enabled, '0');
  assert.equal(h.configs.ddns.w1_web.enabled, '0');
  assert.equal(h.configs.ddns.w2_via_ipnet.enabled, '1');

  h.wanform.removeExtras('wan2');
  assert.equal(h.configs.ddns.w2_via_ipnet.enabled, '0');
});

test('Switching a custom update_script/update_url service to a named provider clears custom fields', async () => {
  const h = makeHarness({
    ddnsSections: [
      {
        '.name': 'custom_svc',
        enabled: '1',
        password: 'previous-secret',
        username: 'previous-user',
        update_url: 'https://ddns.example/update?ip=[IP]',
        update_script: '/usr/local/bin/my-ddns.sh',
        domain: 'home.example.com',
        lookup_host: 'home.example.com',
        interface: 'wan',
        ip_network: 'wan',
        ip_source: 'network'
      }
    ]
  });
  await h.wanform.load();
  const { form, before } = h.wanform.build(h.wanSection, h.ctxFor());
  form.node.querySelector('.u-wddns tbody tr').click();
  const modal = h.getModal();
  setFieldValue(modal, 'Service', 'duckdns.org');
  clickButton(modal, 'Done');
  assert.ok(h.getModal());
  assert.equal(modal.querySelector('[aria-label="Username"]').value, '');
  setFieldValue(modal, 'Password / Token', 'duck-tok');
  clickButton(modal, 'Done');
  assert.equal(h.getModal(), null);

  h.wanform.save('wan', form.values(), ['eth0'], before);
  assert.equal(h.configs.ddns.custom_svc.service_name, 'duckdns.org');
  assert.equal(h.configs.ddns.custom_svc.update_url, undefined);
  assert.equal(h.configs.ddns.custom_svc.update_script, undefined);
  assert.equal(h.configs.ddns.custom_svc.password, 'duck-tok');
});

test('Renders DDNS hostnames and live status text safely without HTML injection and ignores non-object status keys', async () => {
  const payload = '<img src=x onerror=alert(1)>';
  const h = makeHarness({
    ddnsSections: [
      { '.name': 'xss_row', enabled: '1', service_name: 'duckdns.org', domain: payload, lookup_host: payload, password: 'tok', interface: 'wan', ip_network: 'wan', ip_source: 'network' }
    ],
    ddnsStatus: {
      _enabled: 1,
      xss_row: { pid: 99, ip: payload, last_update: payload }
    }
  });
  await h.wanform.load();
  const { form } = h.wanform.build(h.wanSection, h.ctxFor());
  const wrap = form.node.querySelector('.u-wddns');
  assert.equal(wrap.querySelector('img'), null, 'must not inject HTML elements from hostname or status');
  assert.equal(wrap.querySelector('.u-wddns-host').textContent, payload);
  assert.match(wrap.querySelector('.u-stat').textContent, /<img src=x onerror=alert\(1\)>/);
  assert.match(wrap.querySelector('.u-stat').dataset.tip, /<img src=x onerror=alert\(1\)>/);

  // Non-object status entries (e.g. _enabled: 1) must not trigger a Status column
  const hPrim = makeHarness({
    ddnsSections: [
      { '.name': '_enabled', enabled: '1', service_name: 'duckdns.org', domain: 'a.example.com', password: 'tok', interface: 'wan', ip_network: 'wan', ip_source: 'network' }
    ],
    ddnsStatus: { _enabled: 1 }
  });
  await hPrim.wanform.load();
  const headers = Array.from(hPrim.wanform.build(hPrim.wanSection, hPrim.ctxFor()).form.node.querySelectorAll('.u-wddns th')).map((th) => th.textContent);
  assert.deepEqual(headers, ['Service', 'Hostname', 'Address']);
});

test('Ships OpenWrt 24.10 ucitrack descriptor for ddns apply restarts and reloads ucitrack in package hooks', () => {
  const ucitrackPath = path.join(__dirname, '../overlay/usr/share/ucitrack/easywrt-ddns.json');
  assert.ok(fs.existsSync(ucitrackPath), 'overlay/usr/share/ucitrack/easywrt-ddns.json must exist');
  const parsed = JSON.parse(fs.readFileSync(ucitrackPath, 'utf8'));
  assert.deepEqual(parsed, {
    config: 'ddns',
    exec: '/etc/init.d/ddns restart'
  });
  for (const rel of ['../packaging/activate.sh', '../packaging/pilot/activate.sh', '../packaging/removed.sh']) {
    const script = fs.readFileSync(path.join(__dirname, rel), 'utf8');
    assert.match(script, /\/etc\/init\.d\/ucitrack.*reload/, `${rel} should reload ucitrack when present`);
  }
});
