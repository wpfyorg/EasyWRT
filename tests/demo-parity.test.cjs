const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
execFileSync('python3', ['demo/build.py'], { cwd: root });
const dist = path.join(root, 'dist/demo');
const htmlSource = fs.readFileSync(path.join(root, 'demo/index.html'), 'utf8')
  .replace(/<script[^>]*src="(theme|demo)\.js"[^>]*><\/script>/g, '');
const bundle = fs.readFileSync(path.join(dist, 'demo.js'), 'utf8');
const theme = fs.readFileSync(path.join(dist, 'theme.js'), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function open(page, opts = {}) {
  const dom = new JSDOM(htmlSource, { url: `https://demo.test/?${page}`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const errors = [];
  w.console.error = (...args) => errors.push(args.join(' '));
  w.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
  const append = w.document.head.appendChild.bind(w.document.head);
  w.document.head.appendChild = el => {
    const result = append(el);
    if (el.tagName === 'LINK') setTimeout(() => el.onload && el.onload(), 0);
    return result;
  };
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new w.Event('close'));
  };
  if (opts.dark) w.localStorage.setItem('demo.dark', 'true');
  w.eval(theme);
  w.eval(`${bundle}\nwindow.__demo = { modules, L, pages };`);
  await sleep(opts.wait ?? 400);
  return { dom, w, d: w.document, errors };
}

test('demo exposes every route with clean, populated read-only fixtures', async () => {
  const first = await open('dashboard');
  try {
    assert.deepEqual(first.errors, []);
    const pages = Object.keys(first.w.__demo.pages);
    for (const route of ['wifi', 'wifi/chanai', 'settings/accesspoints', 'settings/addons', 'settings/protection',
      'settings/activity', 'settings/policy/table', 'settings/management', 'settings/onboarding', 'status/logs/events',
      'status/logs/syslog', 'status/logs/dmesg', 'insights'])
      assert.ok(pages.includes(route), `missing route ${route}`);
    assert.match(fs.readFileSync(path.join(root, 'demo/index.html'), 'utf8'), /\.u-country-flag \{ display: none; \}/);
  } finally { first.w.close(); }

  const devices = await open('devices');
  try {
    const text = devices.d.querySelector('#view').textContent.replace(/\s+/g, ' ');
    assert.match(text, /OpenWrt 25\.12\.6/);
    assert.doesNotMatch(text, /undefined/);
  } finally { devices.w.close(); }

  const clients = await open('clients');
  try {
    const text = clients.d.querySelector('#view').textContent.replace(/\s+/g, ' ');
    assert.match(text, /5 GHz\s*3/);
    assert.match(text, /2\.4 GHz\s*3/);
    assert.match(text, /Wired\s*2/);
  } finally { clients.w.close(); }

  const management = await open('settings/management');
  try {
    const text = management.d.querySelector('#view').textContent.replace(/\s+/g, ' ');
    assert.match(text, /Installed\s*25\.12\.6-r29/);
    assert.match(text, /Latest\s*25\.12\.6-r26/);
    assert.match(text, /newer than the release/);
    assert.doesNotMatch(text, /Up to date/);
  } finally { management.w.close(); }

  const internet = await open('settings/internet');
  try {
    const text = internet.d.querySelector('#view').textContent.replace(/\s+/g, ' ');
    assert.match(text, /Speed Test/);
    assert.match(text, /Internet Latency/);
    assert.equal(internet.w.__demo.L.url('admin/network/diagnostics'), '?settings/internet#latency');
  } finally { internet.w.close(); }

  const insights = await open('insights', { wait: 600 });
  try {
    assert.deepEqual(insights.errors, []);
    const text = insights.d.querySelector('#view').textContent.replace(/\s+/g, ' ');
    assert.match(text, /56\.6 GB/);
    assert.doesNotMatch(text, /Loading connections/);
    assert.match(text, /Live connections/);
    assert.match(text, /Studio Mac/);
  } finally { insights.w.close(); }

  const ports = await open('ports', { wait: 600 });
  try {
    assert.deepEqual(ports.errors, []);
    const text = ports.d.querySelector('#view').textContent.replace(/\s+/g, ' ');
    assert.match(text, /Top services/);
    assert.match(text, /Wi-Fi access point/);
    assert.match(text, /Load average 0\.42, 0\.31, 0\.27 · 4 cores/);
    assert.match(text, /Download\s*\d+(?:\.\d+)? [KMG]B\/s/);
    assert.doesNotMatch(text, /No programs reported/);
  } finally { ports.w.close(); }
});

test('closing a device panel keeps the demo route query', async () => {
  const { w, d } = await open('devices');
  try {
    const row = d.querySelector('#view tr.u-click');
    assert.ok(row);
    row.click();
    await sleep(50);
    assert.equal(w.location.hash, '#device=self');
    d.querySelector('.u-pnl-x').click();
    await sleep(50);
    assert.equal(w.location.search, '?devices');
    assert.equal(w.location.hash, '');
  } finally { w.close(); }
});

test('demo routes preserve hashes and stubs reject writes', async () => {
  const { w } = await open('dashboard');
  try {
    const { L, modules } = w.__demo;
    assert.equal(L.url('admin/network/network', '#lan'), '?settings/networks#lan');
    assert.equal(L.url('admin/network/wireless'), '?wifi');
    assert.equal(L.url('admin/status/channel_analysis'), '?wifi/chanai');
    assert.equal(L.url('admin/devices', '#client=02%3A00'), '?devices#client=02%3A00');
    assert.equal(L.url('admin/not-a-route'), '?dashboard#unavailable');
    const rpc = (object, method, ...args) => modules.rpc.declare({ object, method })(...args);
    assert.equal((await rpc('easywrt.update', 'install')).ok, false);
    assert.equal((await rpc('easywrt.addons', 'install', 'wifi')).ok, false);
    assert.equal((await rpc('easywrt.addons', 'onboarding', 'skip')).ok, false);
    assert.equal((await rpc('easywrt.storage', 'clear')).ok, false);
    assert.equal((await rpc('cortex.speedtest', 'set_schedule', { enabled: true })).ok, false);
    const status = await rpc('easywrt.update', 'status');
    assert.equal(status.current, '25.12.6-r29');
    assert.equal(status.latest, '25.12.6-r26');
  } finally { w.close(); }
});

test('demo dialogs, labels, side sheet and theme menu stay accessible', async () => {
  const events = await open('status/logs/events');
  try {
    const { d } = events;
    const text = d.querySelector('#view').textContent.replace(/\s+/g, ' ');
    assert.match(text, /Warning/);
    assert.match(text, /Error/);
    const row = d.querySelector('#view tr.u-click');
    assert.ok(row, 'event rows should be clickable');
    row.dispatchEvent(new events.w.MouseEvent('click', { bubbles: true }));
    const dialog = d.querySelector('dialog.modal');
    assert.ok(dialog, 'event detail should use a modal dialog');
    assert.equal(dialog.open, true);
    d.dispatchEvent(new events.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(d.querySelector('dialog.modal'), null);
    for (const select of d.querySelectorAll('select'))
      assert.ok(select.getAttribute('aria-label'), 'selects need accessible names');
  } finally { events.w.close(); }

  const timeline = await open('timeline');
  try {
    const links = [...timeline.d.querySelectorAll('#view a[data-focus-id^="event:"]')];
    assert.ok(links.length > 1);
    const labels = links.map(link => link.getAttribute('aria-label'));
    assert.ok(labels.every(Boolean));
    assert.equal(new Set(labels).size, labels.length);
  } finally { timeline.w.close(); }

  const settings = await open('settings/overview');
  try {
    const { d, w } = settings;
    assert.ok(d.querySelectorAll('#u-side .u-snav-cap').length >= 3, 'settings groups missing');
    assert.ok(d.querySelectorAll('#demo-settings optgroup').length >= 3, 'settings select groups missing');
    const bar = d.querySelector('.u-setbar');
    assert.ok(bar, 'mobile settings button missing');
    bar.click();
    assert.equal(d.body.classList.contains('u-side-open'), true);
    d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(d.body.classList.contains('u-side-open'), false);
    assert.equal(d.activeElement, bar);
  } finally { settings.w.close(); }

  const dark = await open('dashboard', { dark: true });
  try {
    const { d, w } = dark;
    const toggle = d.querySelector('#indicators button[aria-pressed]');
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    assert.equal(toggle.getAttribute('aria-label'), 'Switch to light mode');
    const user = d.querySelector('#u-user'), menu = d.querySelector('#u-usermenu');
    user.click();
    assert.equal(menu.hidden, false);
    assert.equal(user.getAttribute('aria-expanded'), 'true');
    menu.querySelector('[data-mode="light"]').click();
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(toggle.getAttribute('aria-label'), 'Switch to dark mode');
    assert.equal(menu.hidden, true);
    assert.equal(d.activeElement, user);
    user.click();
    d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(menu.hidden, true);
    assert.equal(d.activeElement, user);
  } finally { dark.w.close(); }
});
