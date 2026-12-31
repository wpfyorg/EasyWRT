// npm install --prefix .work/tests --no-save jsdom@26.1.0
// NODE_PATH=.work/tests/node_modules node --test tests/navigation.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { JSDOM } = require('jsdom');
const read = file => readFileSync(`${__dirname}/../overlay/${file}`, 'utf8');
const source = read('www/luci-static/resources/menu-easywrt.js');
const header = read('usr/share/ucode/luci/template/themes/easywrt/header.ut');
const prefix = '/router/cgi-bin/luci/';

// Representative titled entries from JIDU6J01 25.12.6 /usr/share/luci/menu.d.
// LuCI filters unsatisfied nodes before returning children to the theme.
function menu(optional) {
  const node = (name, title, children = [], satisfied = true) => ({ name, title, children, satisfied });
  return node('', '', [node('admin', 'Administration', [
    node('status', 'Status', [node('overview', 'Overview'), node('logs', 'System Log', [
      node('syslog', 'System Log'), node('dmesg', 'Kernel Log')])]),
    node('system', 'System', [node('admin', 'Administration', [node('password', 'Router Password'),
      node('dropbear', 'SSH Access')]), node('package-manager', 'Software', [], optional),
      node('attendedsysupgrade', 'Attended Sysupgrade', [node('overview', 'Overview'),
        node('configuration', 'Configuration')], optional), node('flash', 'Backup / Flash Firmware')]),
    node('network', 'Network', [node('network', 'Interfaces'), node('wireless', 'Wireless', [], optional),
      node('firewall', 'Firewall', [node('zones', 'General Settings'), node('forwards', 'Port Forwards'),
        node('rules', 'Traffic Rules'), node('custom', 'Custom Rules', [], false)], optional)]),
    node('logout', 'Log out')
  ])]);
}

async function mount(route, optional = true, tree = menu(optional), probe = async () => ({ apk: true }), updateStatus = { newer: true, latest: '1.1.0-r19' }, onboardingState = 'none', radios = { radio0: {} }, requireFn = null) {
  function index(node) {
    for (const child of node.children) {
      node.children[child.name] = child;
      index(child);
    }
  }
  index(tree);
  const { window } = new JSDOM(header.replace(/{[%#{][\s\S]*?[%#}]}/g, ''), {
    url: `https://router.test${prefix}${route}`, runScripts: 'outside-only'
  });
  const { document } = window;
  window.matchMedia = () => ({ matches: true, addEventListener() {} });
  window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
  const scrolled = [];
  window.HTMLElement.prototype.scrollIntoView = function (opts) { scrolled.push({ el: this, opts }); };
  const errors = [];
  const ui = { menu: { load: async () => tree,
    getChildren: (n = tree) => n.children.filter(c => c.satisfied && c.title) },
    addNotification: (_, msg) => errors.push(msg.textContent) };
  function E(tag, attrs = {}, content = []) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (typeof value === 'function') el.addEventListener(key, value);
      else if (value != null) el.setAttribute(key, value);
    }
    el.append(...[content].flat());
    return el;
  }
  const L = { env: { dispatchpath: route.split('/'), media: '/luci-static/easywrt' },
    probeSystemFeatures: probe,
    url: (...parts) => prefix + parts.join('/') };
  if (requireFn) L.require = requireFn;
  const onboardingCalls = [];
  const rpc = { declare: ({ method }) => method === 'status' ? async () => updateStatus
    : method === 'onboarding' ? async () => { onboardingCalls.push(1); return { state: onboardingState }; }
    : method === 'getWirelessDevices' ? async () => radios : null };
  const module = window.Function('baseclass', 'ui', 'L', 'E', '_', 'rpc', source)(
    { extend: obj => obj }, ui, L, E, s => s, rpc);
  await module.__init__();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, []);
  const $ = css => document.querySelector(css);
  const routes = css => Array.from(document.querySelectorAll(css), a => {
    assert.ok(a.pathname.startsWith(prefix), a.href);
    return a.pathname.slice(prefix.length);
  });
  return { $, routes, window, ui, L, E, module, onboardingCalls, scrolled };
}

test('EasyWRT header notification appears only for a newer signed release and needs Software access', async () => {
  const { $ } = await mount('admin/devices');
  const button = $('#u-user').previousElementSibling;
  assert.equal(button.getAttribute('aria-label'), 'EasyWRT 1.1.0-r19 is available');
  assert.ok(button.classList.contains('u-upd-note'));
  const upToDate = await mount('admin/devices', true, menu(true), undefined, { newer: false });
  assert.equal(upToDate.$('.u-upd-note'), null);
  const restricted = await mount('admin/devices', false);
  assert.equal(restricted.$('.u-upd-note'), null);
});

test('Devices filters by OpenWrt availability and submits just the confirmed APs', async () => {
  const tree = menu(true);
  tree.children[0].children.push({ name: 'settings', satisfied: true, title: 'Settings', children: [
    {name:'accesspoints', satisfied:true, title:'Access Points', children:[]}] });
  const { $, window, ui, L, E } = await mount('admin/devices', true, tree);
  window.String.prototype.format = function(...args) { return this.replace(/%[ds]/g, () => args.shift()); };
  const dom = {content: (node, children) => node.replaceChildren(...[children].flat())};
  const data = { icon: () => E('i'), deviceArt: () => E('i'), store() {}, useStyles() {}, poll() {}, BAND: {}, load: async () => ({
    board: {hostname:'Gateway', board_name:'vendor,ap', release:{distribution:'OpenWrt', version:'25.12.6', target:'mediatek/filogic'}},
    clients: [], radios: [] }) };
  const extend = obj => obj.__init__ ? class { constructor(...args) { Object.assign(this, obj); this.__init__(...args); } } : obj;
  const cui = window.Function('baseclass','dom','data','E','_', read('www/luci-static/resources/cortex/ui.js'))({extend},dom,data,E,s=>s);
  const aps = ['Hall', 'Study', 'Office', 'Current', 'Legacy'].map((name, i) => ({id:name, name, mac:`a${i}`, address:`10.1.1.${i + 2}`,
    source:'native', online:true, clients:[], upgrade:i === 4 ? 'readonly' : 'ready', version:i === 3 ? '25.12.7' : '25.12.6'}));
  const calls = [];
  const accesspoints = { snapshot: async () => ({ready:true, aps}), upgrade: async (...args) => { calls.push(args); return {ok:args[0] === 'a0'}; } };
  const releases = {openwrt: async rows => ({updates: new Map(rows.filter(d => d.current === '25.12.6').map(d => [d.id, {...d,latest:'25.12.7'}]))})};
  const view = window.Function('view','ui','L','dom','data','cui','E','_','accesspoints','releases','set', read('www/luci-static/resources/view/cortex/devices.js'))(
    {extend},ui,L,dom,data,cui,E,s=>s,accesspoints,releases,{ canWrite: async () => true });
  window.document.body.append(view.render(await view.load()));
  await new Promise(resolve => setImmediate(resolve));
  const labels = () => [...view.groupsBox.querySelectorAll('label')];
  assert.doesNotMatch(view.groupsBox.textContent, /Eligible for updates|Update EasyWRT|Update OpenWrt/);
  const filter = labels().find(l => l.textContent.startsWith('OpenWrt update available'));
  assert.match(filter.textContent, /\(5\)/);
  filter.querySelector('input').click();
  assert.equal(view.table.rows.length, 5);
  assert.equal($('tbody').querySelectorAll('input').length, 3);
  $('input[aria-label="Select Hall"]').click();
  assert.ok(view.selectAll.indeterminate);
  assert.ok(!view.panel.isOpen);
  view.selectAll.click();
  assert.equal(view.selection.size, 3);
  view.query = 'hall';
  view.draw();
  assert.equal(view.selection.size, 1);
  view.query = '';
  view.draw();
  view.selectAll.click();
  const modal = E('div');
  ui.showModal = (_, body) => modal.replaceChildren(...body);
  view.updateButton.click();
  assert.deepEqual(calls, []);
  assert.doesNotMatch(modal.textContent, /Gateway|Legacy|Current/);
  assert.match(modal.textContent, /25.12.6 → 25.12.7/);
  aps[1].online = false;
  view.draw();
  const submit = modal.querySelector('.cbi-button-action');
  submit.click();
  submit.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['a0','25.12.6','25.12.7'], ['a2','25.12.6','25.12.7']]);
  assert.match(modal.textContent, /Started.*Skipped.*not confirmed/);
  assert.equal(view.selection.size, 0);
  releases.openwrt = async () => { throw Error('offline'); };
  await view.checkOpenWrt();
  assert.match(view.checkStatus.textContent, /Could not check/);
  assert.equal(view.selection.size, 0);
  assert.ok(view.bulk.hidden);
});

const side = '#u-snav-list';
function readDirMenu() {
  return require('node:fs').readdirSync(`${__dirname}/../overlay/usr/share/luci/menu.d`).filter(f => f.endsWith('.json'));
}
test('native settings links follow the dispatcher in the sidebar and overview', async () => {
  const config = {};
  for (const file of readDirMenu()) Object.assign(config, JSON.parse(read(`usr/share/luci/menu.d/${file}`)));
  const titles = { accesspoints: 'Access Points', activity: 'DNS Activity', protection: 'AdGuard Home',
    profiles: 'WiFi Optimization', storage: 'Storage & Cloud' };
  for (const allowed of [true, false]) {
    const tree = menu(true);
    const children = ['overview', ...Object.keys(titles)].map(name => {
      const entry = config['admin/settings/' + name];
      assert.equal(entry.action.path, 'cortex/set/' + name);
      return { name, title: entry.title, children: [], satisfied: allowed || name === 'overview' };
    });
    tree.children[0].children.push({ name: 'settings', title: 'Settings', satisfied: true, children });
    const { $, window, ui, L, E } = await mount('admin/settings/overview', true, tree);
    const overview = window.Function('view', 'ui', 'L', 'E', '_', 'uci', 'set', 'data', 'vlanui',
      read('www/luci-static/resources/view/cortex/set/overview.js'))(
      { extend: v => v }, ui, L, E, s => s, { get() {}, sections: () => [] },
      { table() {}, box() {}, lans: () => [] }, {}, { model() {} });
    const page = overview.render([null, null, [], {}, null, null, tree]);
    for (const [name, title] of Object.entries(titles)) {
      const selector = `a[href="${prefix}admin/settings/${name}"]`;
      assert.equal($(side + ' ' + selector)?.textContent.trim(), allowed ? title : undefined);
      assert.equal(page.querySelector(selector)?.textContent, allowed ? title : undefined);
    }
    if (allowed) {
      const input = $('#u-snav-q');
      input.value = 'ad blocking';
      input.dispatchEvent(new window.Event('input'));
      assert.match($(side).textContent, /AdGuard Home/);
    }
  }
});
test('dashboard onboarding redirect requires a satisfied writable onboarding route', async () => {
  const cases = [
    { node: null, calls: 0 },
    { node: { name: 'onboarding', title: '', children: [], satisfied: false }, calls: 0 },
    { node: { name: 'onboarding', title: '', children: [], satisfied: true, readonly: true }, calls: 0 },
    { node: { name: 'onboarding', title: '', children: [], satisfied: true, readonly: false }, calls: 1 }
  ];
  for (const entry of cases) {
    const tree = menu(true);
    const children = entry.node ? [ entry.node ] : [];
    tree.children[0].children.push({ name: 'settings', title: 'Settings', satisfied: true, children });
    const { onboardingCalls } = await mount('admin/dashboard', true, tree, undefined,
      { newer: false }, 'pending');
    assert.equal(onboardingCalls.length, entry.calls);
  }
});

test('overview hides Wi-Fi links without the Wi-Fi route or wireless config and omits chanai children when absent', async () => {
  const tree = menu(true);
  tree.children[0].children.push({ name: 'wifi', title: 'WiFi', satisfied: true, readonly: false, children: [
    { name: 'chanai', title: '', satisfied: true, children: [] }
  ] });
  const { window, ui, L, E } = await mount('admin/settings/overview', true, tree);
  const make = (hasWireless, wifiSatisfied) => {
    const t = tree;
    const wifiNode = t.children[0].children.find(n => n.name === 'wifi');
    wifiNode.satisfied = wifiSatisfied;
    const overview = window.Function('view', 'ui', 'L', 'E', '_', 'uci', 'set', 'data', 'vlanui',
      read('www/luci-static/resources/view/cortex/set/overview.js'))(
      { extend: v => v }, ui, L, E, s => s,
      { get() {}, sections: () => [] },
      { table: () => E('table'), box: (title, icon, body, actions, cls) => E('section', { class: cls || '' },
        [ title, body, ...(actions || []).filter(Boolean).map(a => Array.isArray(a) ? E('a', { href: a[1] }, [ a[0] ]) : a) ]), lans: () => [], ifaces: async () => [], leases: async () => ({ dhcp_leases: [] }) },
      { netLabel: s => s, wireless: async () => ({ wifaces: [] }), BAND: {} },
      { model() { return { vidOfNet: () => null }; } });
    return overview.render([null, null, [], { dhcp_leases: [] }, null, hasWireless, t]);
  };
  const shown = make(true, true);
  assert.ok(shown.querySelector('.ov-wifi'));
  assert.ok(shown.querySelector('a[href="/router/cgi-bin/luci/admin/wifi"]'));
  assert.equal(shown.querySelector('.ov-wifi a[href*="chanai"]'), null);
  const noRoute = make(true, false);
  assert.equal(noRoute.querySelector('.ov-wifi'), null);
  assert.equal(noRoute.querySelector('a[href="/router/cgi-bin/luci/admin/wifi"]'), null);
  const wired = make(false, true);
  assert.equal(wired.querySelector('.ov-wifi'), null);
  assert.equal(wired.querySelector('a[href="/router/cgi-bin/luci/admin/wifi"]'), null);
});

test('advanced navigation respects dispatcher visibility and retains installed apps', async () => {
  const { routes } = await mount('admin/system/package-manager');
  const pages = routes(side + ' a');
  for (const name of ['system/package-manager', 'system/attendedsysupgrade', 'system/flash', 'network/firewall',
    'status/overview', 'status/logs', 'network/network', 'network/wireless'])
    assert.ok(pages.includes('admin/' + name), name);
  const restricted = await mount('admin/status/overview', false);
  for (const name of ['system/package-manager', 'system/attendedsysupgrade', 'network/firewall', 'network/wireless'])
    assert.ok(!restricted.routes(side + ' a').includes('admin/' + name));
  assert.ok(header.includes("url('admin/logout')"));
});

test('search matches page or section, hides empty sections and resets', async () => {
  const { $, window } = await mount('admin/status/overview');
  function search(value) {
    const input = $('#u-snav-q');
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    return [...$(side).children].filter(li => !li.hidden && li.style.display !== 'none').map(li => li.textContent.trim()).filter(Boolean);
  }
  const all = search('');
  assert.match(search('  SoFt  ').join(''), /Software/);
  assert.match(search('INTERFACES').join(''), /Network/);
  assert.doesNotMatch(search('no-such-page').join(''), /Software|Network/);
  assert.deepEqual(search('  '), all);
});

test('firewall tabs follow dispatch path recursively, excluding hidden and sibling branches', async () => {
  const tree = menu(true);
  const base = 'admin/network/firewall/';
  // Synthetic plugin sub-tabs below a real Jio tab.
  const tabs = tree.children[0].children.find(n => n.name === 'network').children.find(n => n.name === 'firewall').children;
  for (const tab of tabs) tab.children = ['list', 'edit'].map(name => ({ name, title: name, satisfied: true, children: [] }));
  const { $, routes } = await mount(base + 'rules/edit', true, tree);
  assert.notEqual($('#tabmenu').style.display, 'none');
  assert.deepEqual(routes('#tabmenu a'), ['zones', 'forwards', 'rules', 'rules/list', 'rules/edit'].map(p => base + p));
  assert.deepEqual(routes('#tabmenu .active a, #tabmenu a.active'), [base + 'rules', base + 'rules/edit']);
  assert.ok(routes(`${side} a.active`).includes('admin/network/firewall'));
});

test('mobile drawer closes via scrim and Escape and can reopen', async () => {
  const { $, window } = await mount('admin/network/network');
  const document = window.document;
  const open = () => $('body').classList.contains('u-side-open');
  assert.equal(open(), false);
  $('.u-setbar').click();
  assert.ok(open());
  assert.equal(document.activeElement.id, 'u-snav-q');
  assert.equal($('.u-setbar').getAttribute('aria-expanded'), 'true');
  $('#u-scrim').click();
  assert.equal(open(), false);
  assert.equal(document.activeElement, $('.u-setbar'));
  $('.u-setbar').click();
  assert.ok(open());
  $('body').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(open(), false);
  assert.equal(document.activeElement, $('.u-setbar'));
});

test('mobile drawer keeps Tab focus inside the open sheet', async () => {
  const { $, window } = await mount('admin/network/network');
  const document = window.document;
  $('.u-setbar').click();
  const side = document.getElementById('u-side');
  const items = [...side.querySelectorAll('a[href], button:not([disabled]), input:not([disabled])')];
  assert.ok(items.length > 1);
  const first = items[0], last = items[items.length - 1];
  last.focus();
  last.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, first);
  first.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, last);
});

test('mobile settings pages leave room for the fixed menu button', () => {
  const css = readFileSync(`${__dirname}/../overlay/www/luci-static/resources/cortex/set.css`, 'utf8');
  const mobile = css.match(/@media \(max-width: 768px\) \{([\s\S]*?)\n\}/);
  assert.ok(mobile);
  const rule = mobile[1].match(/\.u-set, \.u-set\.ew-protection \{ padding: ([^;]+); \}/);
  assert.ok(rule);
  // Management resets its padding later in the file, so its phone rule must come after that.
  assert.ok(css.lastIndexOf(`.u-set.u-mgmt { padding: ${rule[1]}; }`) > css.indexOf('.u-set.u-mgmt { container-type'));
  const top = Number((rule[1].match(/^(\d+)px/) || [])[1]);
  assert.ok(top >= 48, `expected top padding >= 48px, got ${rule[1]}`);
});

test('mobile drawer focus trap skips links inside a collapsed settings section', async () => {
  const tree = menu(true);
  tree.children[0].children.push({ name: 'settings', title: 'Settings', satisfied: true, children: [
    { name: 'overview', title: 'Overview', satisfied: true, children: [] },
    { name: 'policy', title: 'Policy Engine', satisfied: true, children: [
      { name: 'zones', title: 'Zones', satisfied: true, children: [] },
      { name: 'objects', title: 'Objects', satisfied: true, children: [] }
    ] }
  ] });
  const { $, window } = await mount('admin/settings/overview', true, tree);
  const document = window.document;
  const parent = document.querySelector('button[aria-controls="u-snav-policy"]');
  assert.ok(parent);
  parent.click();
  assert.equal(document.getElementById('u-snav-policy').hidden, true);
  assert.ok(document.querySelector('#u-snav-policy a'));
  $('.u-setbar').click();
  const side = document.getElementById('u-side');
  const items = [...side.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter((el) => !el.closest('[hidden], [aria-hidden="true"]'));
  const first = items[0], last = items[items.length - 1];
  assert.equal(document.activeElement, first);
  first.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, last);
  assert.equal(last.closest('[hidden]'), null);
  last.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, first);
});

test('mobile drawer retries focus after the sheet becomes visible', async () => {
  const { $, window } = await mount('admin/network/network');
  const document = window.document;
  window.requestAnimationFrame = (fn) => { fn(); return 1; };
  const q = $('#u-snav-q');
  const orig = q.focus.bind(q);
  let attempts = 0;
  q.focus = () => { attempts++; if (attempts > 1) orig(); };
  $('.u-setbar').click();
  assert.equal(attempts, 2);
  assert.equal(document.activeElement, q);
});

test('Devices only loads and calls Channel AI when the wifi/chanai routes are permitted', async () => {
  const make = async (hasChanai) => {
    const tree = menu(true);
    const wifi = { name: 'wifi', title: 'WiFi', satisfied: true, readonly: false, children: hasChanai
      ? [ { name: 'chanai', title: 'Channel AI', satisfied: true, children: [] } ] : [] };
    tree.children[0].children.push(wifi);
    const { window, ui, L, E } = await mount('admin/devices', true, tree);
    const dom = { content: (node, children) => node.replaceChildren(...[children].flat()) };
    const data = { icon: () => E('i'), deviceArt: () => E('i'), store() {}, useStyles: async () => {}, poll() {}, BAND: {}, loadOpt: async () => [],
      load: async () => ({ board: { hostname: 'Gateway' }, clients: [], radios: [] }) };
    const set = { useStyles: async () => null, radios: async () => ({}), canWrite: async () => true };
    const uci = { load: async () => null, sections: () => [], get: () => null };
    const extend = obj => obj.__init__ ? class { constructor(...args) { Object.assign(this, obj); this.__init__(...args); } } : obj;
    const cui = window.Function('baseclass','dom','data','E','_', read('www/luci-static/resources/cortex/ui.js'))({extend},dom,data,E,s=>s);
    const chanaiCalls = [];
    const chanai = { status: async (...args) => { chanaiCalls.push(args); return null; } };
    const radio = { devices: () => ({}), load: async () => ({}), rows: () => {} };
    const releases = { openwrt: async () => ({ updates: new Map() }) };
    const view = window.Function('view','ui','L','dom','data','cui','E','_','accesspoints','releases','chanai','radio','set','uci',
      read('www/luci-static/resources/view/cortex/devices.js'))(
      { extend }, ui, L, dom, data, cui, E, s => s, undefined, releases, chanai, radio, set, uci);
    const root = view.render(await view.load());
    window.document.body.append(root);
    await new Promise(resolve => setImmediate(resolve));
    view.settingsForm = () => E('div');
    view.settings();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    return { view, chanaiCalls };
  };
  const absent = await make(false);
  assert.equal(absent.view.chanaiRoute, false);
  assert.equal(absent.chanaiCalls.length, 0);
  const present = await make(true);
  assert.equal(present.view.chanaiRoute, true);
  assert.equal(present.chanaiCalls.length, 1);
});

test('Devices settings show unavailable when the network config fails to load', async () => {
  const { window, ui, L, E } = await mount('admin/devices', true, menu(true));
  const dom = { content: (node, children) => node.replaceChildren(...[children].flat()) };
  const data = { icon: () => E('i'), deviceArt: () => E('i'), store() {}, useStyles: async () => {}, poll() {}, BAND: {}, loadOpt: async () => [],
    load: async () => ({ board: { hostname: 'Gateway' }, clients: [], radios: [] }) };
  const set = { useStyles: async () => null, radios: async () => ({}), canWrite: async () => true };
  const uci = { load: async (config) => { if (config === 'network') throw new Error('denied'); return null; }, sections: () => [], get: () => null };
  const extend = obj => obj.__init__ ? class { constructor(...args) { Object.assign(this, obj); this.__init__(...args); } } : obj;
  const cui = window.Function('baseclass','dom','data','E','_', read('www/luci-static/resources/cortex/ui.js'))({extend},dom,data,E,s=>s);
  const releases = { openwrt: async () => ({ updates: new Map() }) };
  const view = window.Function('view','ui','L','dom','data','cui','E','_','accesspoints','releases','chanai','radio','set','uci',
    read('www/luci-static/resources/view/cortex/devices.js'))(
    { extend }, ui, L, dom, data, cui, E, s => s, undefined, releases, undefined, undefined, set, uci);
  const root = view.render(await view.load());
  window.document.body.append(root);
  await new Promise(resolve => setImmediate(resolve));
  let formCalls = 0;
  view.settingsForm = () => { formCalls++; return E('div'); };
  const box = view.settings();
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(formCalls, 0);
  assert.match(box.textContent, /not available/i);
  assert.doesNotMatch(box.textContent, /Static/);
});

test('guided setup gets the full-screen kind and no settings sidebar', () => {
  assert.match(header, /else if \(p1 == 'settings' && p2 == 'onboarding'\)\s*\n\s*kind = 'wiz';/);
  assert.match(header, /\{% if \(kind != 'wiz'\): %\}\s*\n\s*<nav id="u-rail"/);
  assert.match(header, /\{% if \(kind == 'set'\): %\}\s*\n\s*<aside id="u-side" class="u-snav"/);
  assert.doesNotMatch(header, /kind == 'wiz'.*u-snav/);
  const css = read('www/luci-static/easywrt/cascade.css');
  assert.match(css, /body\.u-k-wiz \{[^}]*--u-rail-w: 0px;[^}]*--u-side-w: 0px;/);
  assert.match(css, /body\.u-k-wiz #maincontent \{ padding: 0; \}/);
});

test('WiFi sidebar entry follows add-on and radio presence and marks its pages active', async () => {
  const tree = menu(true);
  tree.children[0].children.push({ name: 'wifi', title: 'WiFi', satisfied: true, readonly: false, children: [
    { name: 'chanai', title: 'Channel AI', satisfied: true, children: [] }
  ] });
  for (const route of ['admin/wifi', 'admin/wifi/chanai', 'admin/settings/wifi', 'admin/settings/wifi/chanai']) {
    const { $ } = await mount(route, true, tree);
    const link = $('#u-railtop a[data-label="WiFi"]');
    assert.ok(link, route);
    assert.ok(link.classList.contains('active'), route);
    assert.equal($('#u-railbot a.active'), null, route);
  }
  const missing = await mount('admin/dashboard', true, menu(true));
  assert.equal(missing.$('#u-railtop a[data-label="WiFi"]'), null);
  const noRadio = await mount('admin/dashboard', true, tree, undefined, undefined, undefined, {});
  assert.equal(noRadio.$('#u-railtop a[data-label="WiFi"]'), null);

  const search = async (t) => {
    const { $, window } = await mount('admin/settings/overview', true, t);
    const q = $('#u-snav-q');
    q.value = 'wifi';
    q.dispatchEvent(new window.Event('input', { bubbles: true }));
    return $('#u-snav-list a[href$="/admin/wifi"]');
  };
  assert.ok(await search(tree));
  assert.equal(await search(menu(true)), null);
});

test('Parental Controls and Admins are placed without duplicates', async () => {
  const tree = menu(true);
  tree.children[0].children.push({ name: 'admins', title: 'Admins', satisfied: true, children: [] });
  tree.children[0].children.push({ name: 'settings', title: 'Settings', satisfied: true, children: [
    { name: 'overview', title: 'Overview', satisfied: true, children: [] },
    { name: 'parental', title: 'Parental Controls', satisfied: true, children: [] }
  ] });
  const { $, routes } = await mount('admin/settings/parental', true, tree);
  const parental = $('#u-railtop a[data-label="Parental Controls"]');
  assert.ok(parental);
  assert.ok(parental.classList.contains('active'));
  assert.equal($('#u-railtop a[data-label="Admins"]'), null);
  assert.equal(routes('#u-snav-list a').includes('admin/settings/parental'), false);
  assert.ok(routes('#u-snav-list a').includes('admin/admins'));

  const plain = menu(true);
  for (const [ name, title ] of [ ['dashboard', 'Dashboard'], ['topology', 'Topology'], ['devices', 'Devices'], ['clients', 'Client Devices'], ['timeline', 'Timeline'], ['insights', 'Insights'] ])
    plain.children[0].children.push({ name, title, satisfied: true, children: [] });
  const absent = await mount('admin/dashboard', true, plain);
  assert.equal(absent.$('#u-railtop a[data-label="Parental Controls"]'), null);
  const labels = [...absent.window.document.querySelectorAll('#u-railtop a')].map((a) => a.getAttribute('data-label'));
  assert.deepEqual(labels, ['Dashboard', 'Topology', 'Client Devices', 'Devices', 'Timeline', 'Insights']);
});

test('settings search finds parental controls and AdGuard Home by keyword and reports no results', async () => {
  const tree = menu(true);
  tree.children[0].children.push({ name: 'settings', title: 'Settings', satisfied: true, children: [
    { name: 'parental', title: 'Parental Controls', satisfied: true, children: [] },
    { name: 'protection', title: 'AdGuard Home', satisfied: true, children: [] }
  ] });
  const { $, window } = await mount('admin/settings/overview', true, tree);
  const input = $('#u-snav-q');
  const search = value => {
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    return $(side).textContent;
  };
  for (const term of ['dns filter', 'adult', 'kids', 'block']) {
    const text = search(term);
    assert.match(text, /Parental Controls/, term);
    assert.match(text, /AdGuard Home/, term);
  }
  const none = search('no-such-page');
  assert.doesNotMatch(none, /Parental Controls|AdGuard Home/);
  assert.equal($('#u-snav-empty').textContent, 'No settings found');
  assert.equal($('#u-snav-empty').getAttribute('role'), 'status');
  assert.equal($('#u-snav-empty').getAttribute('aria-live'), 'polite');
  search('');
  assert.equal($('#u-snav-empty').textContent, '');
});

test('settings search keywords lead to the right installed pages and skip missing ones', async () => {
  const tree = menu(true);
  tree.children[0].children.push({ name: 'settings', title: 'Settings', satisfied: true, children: [
    { name: 'parental', title: 'Parental Controls', satisfied: true, children: [] },
    { name: 'protection', title: 'AdGuard Home', satisfied: true, children: [] },
    { name: 'internet', title: 'Internet', satisfied: true, children: [] },
    { name: 'storage', title: 'Log Storage', satisfied: true, children: [] },
    { name: 'management', title: 'Management', satisfied: true, children: [] },
    { name: 'policy', title: 'Policy Engine', satisfied: true, children: [] },
    { name: 'profiles', title: 'Wi-Fi Optimization', satisfied: true, children: [] }
  ] });
  tree.children[0].children.push({ name: 'wifi', title: 'WiFi', satisfied: true, children: [] });
  const { $, window } = await mount('admin/settings/overview', true, tree);
  const input = $('#u-snav-q');
  const search = value => {
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    return $(side).textContent;
  };
  const cases = [
    [ 'Parental Controls', ['person', 'people', 'child', 'kids', 'family', 'bedtime', 'screen time', 'block device'] ],
    [ 'Internet', ['sqm', 'smart queue', 'smart queues', 'qos', 'cake', 'autorate', 'auto rate', 'bufferbloat', 'lag'] ],
    [ 'Log Storage', ['cloud', 'usb', 'drive', 'backup to cloud'] ],
    [ 'Management', ['backup', 'restore', 'password', 'setup wizard', 'router name'] ],
    [ 'Policy Engine', ['firewall', 'port forward'] ],
    [ 'Wi-Fi Optimization', ['roaming', 'usteer'] ],
    [ 'WiFi', ['guest wifi'] ]
  ];
  for (const [ title, terms ] of cases) {
    for (const term of terms)
      assert.match(search(term), new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), term);
  }
  search('no-such-page');
  assert.equal($('#u-snav-empty').textContent, 'No settings found');

  const partial = menu(true);
  partial.children[0].children.push({ name: 'settings', title: 'Settings', satisfied: true, children: [
    { name: 'overview', title: 'Overview', satisfied: true, children: [] }
  ] });
  const missing = await mount('admin/settings/overview', true, partial);
  const missingInput = missing.$('#u-snav-q');
  missingInput.value = 'adult';
  missingInput.dispatchEvent(new missing.window.Event('input', { bubbles: true }));
  assert.equal(missing.$('#u-snav-empty').textContent, 'No settings found');
});

function fullSettingsTree() {
  const tree = menu(true);
  const admin = tree.children[0];
  admin.children.push({ name: 'admins', title: 'Admins', satisfied: true, children: [] });
  admin.children.push({ name: 'ports', title: 'Hardware', satisfied: true, children: [] });
  admin.children.push({ name: 'wifi', title: 'WiFi', satisfied: true, readonly: false, children: [
    { name: 'chanai', title: 'Channel AI', satisfied: true, children: [] }
  ] });
  admin.children.push({ name: 'settings', title: 'Settings', satisfied: true, children: [
    { name: 'overview', title: 'Overview', satisfied: true, children: [] },
    { name: 'networks', title: 'Networks', satisfied: true, children: [] },
    { name: 'internet', title: 'Internet', satisfied: true, children: [] },
    { name: 'policy', title: 'Firewall', satisfied: true, children: [
      { name: 'zones', title: 'Zones', satisfied: true, children: [] },
      { name: 'objects', title: 'Objects', satisfied: true, children: [] },
      { name: 'table', title: 'Rules', satisfied: true, children: [] },
      { name: 'routing', title: 'Routes', satisfied: true, children: [] }
    ] },
    { name: 'management', title: 'Management', satisfied: true, children: [] },
    { name: 'accesspoints', title: 'Access Points', satisfied: true, children: [] },
    { name: 'activity', title: 'DNS Activity', satisfied: true, children: [] },
    { name: 'protection', title: 'AdGuard Home', satisfied: true, children: [] },
    { name: 'storage', title: 'Storage & Cloud', satisfied: true, children: [] },
    { name: 'profiles', title: 'WiFi Optimization', satisfied: true, children: [] },
    { name: 'vpn', title: 'VPN', satisfied: true, children: [] },
    { name: 'addons', title: 'Add-ons', satisfied: true, children: [] },
    { name: 'notify', title: 'Notifications', satisfied: true, children: [] },
    { name: 'parental', title: 'Parental Controls', satisfied: true, children: [] }
  ] });
  return tree;
}

test('settings navigation follows the decided groups and order, with Overview alone', async () => {
  const { $ } = await mount('admin/settings/overview', true, fullSettingsTree(), undefined, undefined, undefined, undefined,
    () => Promise.reject(new Error('missing')));
  const list = $(side);
  assert.equal(list.children[0].textContent.trim(), 'Overview');
  assert.equal(list.children[0].classList.contains('u-snav-cap'), false);
  const labels = [...list.querySelectorAll('a, button')].map((el) => el.textContent.trim()).filter(Boolean);
  assert.deepEqual(labels, [ 'Overview', 'Internet', 'Networks', 'Access Points', 'WiFi Optimization', 'AdGuard Home',
    'DNS Activity', 'VPN', 'Firewall', 'Zones', 'Objects', 'Rules', 'Routes', 'Management', 'Admins', 'Notifications',
    'Storage & Cloud', 'Hardware', 'Add-ons', 'Advanced (LuCI)' ]);
  const caps = [...list.querySelectorAll('.u-snav-cap')].map((el) => el.textContent.trim());
  assert.deepEqual(caps, [ 'Network', 'Security', 'System' ]);
});

test('WAN Failover sits under Network only when the add-on is installed', async () => {
  const absent = await mount('admin/settings/overview', true, fullSettingsTree(), undefined, undefined, undefined, undefined,
    () => Promise.reject(new Error('missing')));
  assert.equal(absent.routes(side + ' a').includes('admin/settings/internet#multiwan'), false);
  const mw = { status: async () => ({}), settings: async () => '' };
  const present = await mount('admin/settings/overview', true, fullSettingsTree(), undefined, undefined, undefined, undefined,
    (name) => name == 'cortex/multiwan' ? Promise.resolve(mw) : Promise.reject(new Error('missing')));
  const links = [...present.$(side).querySelectorAll('a')];
  const wan = links.find((a) => a.textContent.trim() == 'WAN Failover');
  assert.ok(wan);
  assert.match(wan.getAttribute('href'), /admin\/settings\/internet#multiwan$/);
  const labels = [...present.$(side).children].map((li) => li.textContent.trim()).filter(Boolean);
  assert.ok(labels.indexOf('WAN Failover') > labels.indexOf('Access Points'));
  assert.ok(labels.indexOf('WAN Failover') < labels.indexOf('WiFi Optimization'));
});

test('every sidebar and settings entry has its own icon', async () => {
  const mw = { status: async () => ({}), settings: async () => '' };
  const { window } = await mount('admin/settings/overview', true, fullSettingsTree(), undefined, undefined, undefined, undefined,
    (name) => name == 'cortex/multiwan' ? Promise.resolve(mw) : Promise.reject(new Error('missing')));
  const hrefs = [...window.document.querySelectorAll('#u-railtop a use, #u-snav-list a use')]
    .map((u) => u.getAttribute('href').split('#i-')[1]);
  assert.ok(hrefs.length > 15);
  assert.equal(new Set(hrefs).size, hrefs.length, hrefs.join(', '));
});

test('Firewall children are indented, footer has model and version, and the active page scrolls into view', async () => {
  const css = read('www/luci-static/easywrt/cascade.css');
  assert.match(css, /\.u-snav-kids \.u-snav-i \{ padding-left: 28px; \}/);
  assert.match(header, /u-snav-model[^>]*>\{\{ entityencode\(boardinfo\.model/);
  const { $, scrolled } = await mount('admin/settings/addons', true, fullSettingsTree());
  const active = $(side + ' a.active');
  assert.equal(active.textContent.trim(), 'Add-ons');
  assert.ok(scrolled.some((s) => s.el === active));
  assert.equal($(side + ' .u-snav-model'), null);
});

test('empty groups and their headings are hidden', async () => {
  const tree = menu(true);
  tree.children[0].children.push({ name: 'settings', title: 'Settings', satisfied: true, children: [
    { name: 'overview', title: 'Overview', satisfied: true, children: [] },
    { name: 'internet', title: 'Internet', satisfied: true, children: [] }
  ] });
  const { $ } = await mount('admin/settings/overview', true, tree);
  const text = $(side).textContent;
  assert.match(text, /Network/);
  assert.doesNotMatch(text, /Security|System/);
});
