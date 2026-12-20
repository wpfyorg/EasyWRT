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
  return { $, routes, window };
}

const side = '#u-snav-list';
test('Jio APK Software and logout use dispatcher URLs; optional apps respect visibility', async () => {
  const { routes, $ } = await mount('admin/system/package-manager');
  assert.deepEqual(routes(`${side} .active:is(a), ${side} .active a`), ['admin/system/package-manager']);
  assert.equal($(`${side} a[href$="/package-manager"]`).textContent.trim(), 'SoftwareAPK');
  assert.ok($('#u-railtop a[href$="/package-manager"]'));
  assert.deepEqual(routes('#u-railbot a'), ['admin/logout']);
  const required = ['admin/status/overview', 'admin/status/logs', 'admin/system/admin',
    'admin/system/flash', 'admin/network/network', 'admin/logout'];
  assert.deepEqual(routes(`${side} a`).sort(), [...required, 'admin/system/package-manager',
    'admin/system/attendedsysupgrade', 'admin/network/wireless', 'admin/network/firewall'].sort());
  const limited = await mount('admin/status/overview', false);
  assert.deepEqual(limited.routes(`${side} a`).sort(), required.sort());
  assert.deepEqual(limited.routes('#u-railtop a'), ['admin/status/overview', 'admin/system/admin', 'admin/network/network']);
});

test('failed feature probe leaves Software and subsequent navigation usable', async () => {
  const { $ } = await mount('admin/status/overview', true, menu(true), async () => { throw Error('not ready'); });
  assert.ok($('#u-snav-list a[href$="/package-manager"]'));
  assert.ok($('#u-snav-list a[href$="/firewall"]'));
  assert.ok($('#u-railbot a[href$="/logout"]'));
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
  assert.deepEqual(search('  SoFt  '), ['System', 'SoftwareAPK']);
  assert.deepEqual(search('NETWORK'), ['Network', 'Interfaces', 'Wireless', 'Firewall']);
  assert.deepEqual(search('no-such-page'), ['No results']);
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
  assert.deepEqual(routes(`${side} a.active, ${side} .active a`), ['admin/network/firewall']);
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
