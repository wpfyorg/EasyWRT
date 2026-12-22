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

async function mount(route, optional = true, tree = menu(optional), probe = async () => ({ apk: true })) {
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
  window.HTMLElement.prototype.scrollIntoView = () => {};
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
  const module = window.Function('baseclass', 'ui', 'L', 'E', '_', source)(
    { extend: obj => obj }, ui, L, E, s => s);
  await module.__init__();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, []);
  const $ = css => document.querySelector(css);
  const routes = css => Array.from(document.querySelectorAll(css), a => {
    assert.ok(a.pathname.startsWith(prefix), a.href);
    return a.pathname.slice(prefix.length);
  });
  return { $, routes, window, ui, L, E };
}

const side = '#u-snav-list';
test('native settings links follow the dispatcher in the sidebar and overview', async () => {
  const config = JSON.parse(read('usr/share/luci/menu.d/easywrt.json'));
  const titles = { accesspoints: 'Access Points', activity: 'DNS Activity', protection: 'AdGuard Home',
    profiles: 'Wi-Fi Optimization', storage: 'Log Storage' };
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
  assert.match(search('INTERFACES').join(''), /Networks/);
  assert.doesNotMatch(search('no-such-page').join(''), /Software|Networks/);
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
  const open = () => $('body').classList.contains('u-side-open');
  assert.equal(open(), false);
  $('.u-setbar').click();
  assert.ok(open());
  $('#u-scrim').click();
  assert.equal(open(), false);
  $('.u-setbar').click();
  assert.ok(open());
  $('body').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(open(), false);
});
