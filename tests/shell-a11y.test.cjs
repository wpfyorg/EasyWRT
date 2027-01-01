// NODE_PATH=.work/tests/node_modules node --test tests/shell-a11y.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { JSDOM } = require('jsdom');
const read = file => readFileSync(`${__dirname}/../overlay/${file}`, 'utf8');
const source = read('www/luci-static/resources/menu-easywrt.js');
const header = read('usr/share/ucode/luci/template/themes/easywrt/header.ut');
const appCss = read('www/luci-static/resources/cortex/app.css');
const setCss = read('www/luci-static/resources/cortex/set.css');
const prefix = '/router/cgi-bin/luci/';

function menu() {
  const node = (name, title, children = []) => ({ name, title, children, satisfied: true });
  return node('', '', [node('admin', 'Administration', [])]);
}

async function mount(mainHtml = '') {
  const { window } = new JSDOM(header.replace(/{[%#{][\s\S]*?[%#}]}/g, ''), {
    url: `https://router.test${prefix}admin/network/network`, runScripts: 'outside-only'
  });
  const { document } = window;
  document.getElementById('maincontent').innerHTML = mainHtml;
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const timers = [];
  window.setTimeout = (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; };
  window.clearTimeout = id => { if (timers[id - 1]) timers[id - 1].cleared = true; };
  const tree = menu();
  function index(node) {
    for (const child of node.children) { node.children[child.name] = child; index(child); }
  }
  index(tree);
  const ui = {
    menu: { load: async () => tree, getChildren: n => n.children.filter(c => c.satisfied && c.title) },
    addNotification() {}
  };
  function E(tag, attrs = {}, content = []) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (typeof value === 'function') el.addEventListener(key, value);
      else if (value != null) el.setAttribute(key, value);
    }
    el.append(...[content].flat());
    return el;
  }
  const L = { env: { dispatchpath: ['admin', 'network', 'network'], media: '/luci-static/easywrt' },
    url: (...parts) => prefix + parts.join('/') };
  const rpc = { declare: () => async () => null };
  const module = window.Function('baseclass', 'ui', 'L', 'E', '_', 'rpc', source)(
    { extend: obj => obj }, ui, L, E, s => s, rpc);
  await module.__init__();
  await new Promise(resolve => setImmediate(resolve));
  const runWatchdog = () => {
    for (const timer of timers.filter(t => t.ms >= 1000 && !t.cleared))
      timer.fn();
  };
  return { window, document, module, timers, runWatchdog };
}

test('shell has a skip link and the user menu exposes aria-controls', async () => {
  const { document } = await mount();
  const skip = document.querySelector('a.u-skip');
  assert.ok(skip);
  assert.equal(skip.getAttribute('href'), '#maincontent');
  assert.match(header, /class="u-skip" href="#maincontent">\{\{ _\('Skip to main content'\) \}\}/);
  assert.equal(document.getElementById('u-user').getAttribute('aria-controls'), 'u-usermenu');
  assert.match(appCss, /\.u-skip\s*\{[\s\S]*?min-height:\s*44px/);
});

test('Escape closes the user menu and returns focus to #u-user', async () => {
  const { document, window, module } = await mount();
  const user = document.getElementById('u-user');
  const menuEl = document.getElementById('u-usermenu');
  user.click();
  assert.equal(menuEl.hidden, false);
  assert.equal(user.getAttribute('aria-expanded'), 'true');
  for (const button of menuEl.querySelectorAll('[data-mode]'))
    assert.equal(button.getAttribute('aria-pressed'), String(button.getAttribute('data-mode') === 'auto'));
  document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(menuEl.hidden, true);
  assert.equal(user.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, user);
  assert.ok(module);
});

test('a stuck Loading view placeholder is replaced with retry and dashboard links', async () => {
  const { document, runWatchdog } = await mount('<form id="keep"><input name="q" value="x"></form><div class="spinning">Loading view…</div>');
  assert.equal(document.querySelector('.u-stall'), null);
  runWatchdog();
  const alert = document.querySelector('#maincontent .u-stall');
  assert.ok(alert);
  assert.equal(alert.getAttribute('role'), 'alert');
  assert.ok(document.querySelector('#keep input'), 'unrelated content is kept');
  const buttons = [...alert.querySelectorAll('button, a')];
  const retry = buttons.find(b => b.textContent === 'Retry');
  assert.ok(retry);
  assert.equal(retry.tagName, 'A');
  assert.ok(retry.getAttribute('href').includes('/router/cgi-bin/luci/admin/network/network'));
  const dashboard = buttons.find(b => b.tagName === 'A' && b.textContent === 'Go to Dashboard');
  assert.equal(dashboard.textContent, 'Go to Dashboard');
  assert.ok(dashboard.getAttribute('href').endsWith('/admin/dashboard'));
  assert.doesNotMatch(source, /location\.reload/);
});

test('the watchdog clears when real content arrives', async () => {
  const { document, timers, runWatchdog } = await mount('<div class="spinning">Loading view…</div>');
  assert.equal(timers.length, 1);
  document.getElementById('maincontent').innerHTML = '<p>Real page content</p>';
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers[0].cleared, true);
  runWatchdog();
  assert.equal(document.querySelector('.u-stall'), null);
  assert.match(document.getElementById('maincontent').textContent, /Real page content/);
});

test('unrelated text mentioning loading or scan is never treated as a placeholder', async () => {
  const { document, timers, runWatchdog } = await mount(
    '<form id="keep"><input name="q" value="x"></form>' +
    '<pre>Loading view…</pre><pre>Starting wireless scan...</pre>' +
    '<span class="spinning">Loading view… failed earlier</span>' +
    '<div class="spinning" hidden>Loading view…</div>');
  assert.equal(timers.length, 0);
  runWatchdog();
  assert.equal(document.querySelector('.u-stall'), null);
  assert.ok(document.querySelector('#keep input'));
});

test('a stalled stock wireless scan offers Retry and Back to WiFi without starting a scan', async () => {
  const { document, runWatchdog } = await mount('<em class="spinning">Starting wireless scan...</em>');
  runWatchdog();
  const alert = document.querySelector('#maincontent .u-stall');
  assert.ok(alert);
  assert.ok([...alert.querySelectorAll('a')].some(b => b.textContent === 'Retry'));
  const back = [...alert.querySelectorAll('a')].find(a => a.textContent !== 'Retry');
  assert.equal(back.textContent, 'Back to WiFi');
  assert.ok(back.getAttribute('href').endsWith('/admin/wifi'));
});

test('responsive CSS keeps tap targets, table scrolling and focus outlines', () => {
  assert.match(appCss, /\.u-tbl-viewport,\s*\.u-stbl-wrap,\s*\.u-cp\s*\{[\s\S]*?overflow-x:\s*auto/);
  assert.match(appCss, /@media \(max-width: 768px\) \{[\s\S]*?min-height:\s*44px/);
  assert.match(appCss, /:focus-visible\s*\{[\s\S]*?outline:\s*2px solid/);
  assert.match(appCss, /#u-usermenu \.u-cap > \[aria-pressed="true"\]/);
  assert.match(setCss, /button\.u-fold\s*\{/);
  assert.match(setCss, /button\.u-fold:hover/);
  assert.doesNotMatch(setCss, /^\.u-fold\s*\{/m);
});
