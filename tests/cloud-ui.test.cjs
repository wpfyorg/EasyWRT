// NODE_PATH=.work/tests/node_modules node --test tests/cloud-ui.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const cloudSrc = fs.readFileSync('overlay/www/luci-static/resources/cortex/cloud.js', 'utf8');

function render(info, { state = { mode: 'cloud' }, responses = {}, approveAnswer = true, fastTimers = false } = {}) {
  const { window } = new JSDOM('', { url: 'https://router.test/' });
  if (fastTimers) window.setTimeout = fn => { setImmediate(fn); return 0; };
  const { document } = window;
  window.isSecureContext = true;
  const calls = [];
  const approvals = [];
  const commits = [];
  const rpc = { declare: ({ object, method }) => async (...args) => {
    calls.push([object, method, ...args]);
    if (`${object}.${method}` in responses) {
      const value = responses[`${object}.${method}`];
      return typeof value === 'function' ? value(...args) : value;
    }
    if (method === 'backups') return { ok: true, backups: [], available: true, reason: null };
    if (method === 'backup_install') return { ok: true, available: true };
    if (method === 'backup_install_status') return { ok: true, available: true, reason: null, job: { done: true, ok: true } };
    if (method === 'history') return { days: args[0], windows: 0, total: 0, dropped: 0, domains: [] };
    return { ok: true };
  }};
  function E(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (typeof v === 'function') node.addEventListener(k, v);
      else if (v != null) node.setAttribute(k, v);
    }
    node.append(...[].concat(children).filter(v => v != null && v !== false));
    return node;
  }
  const translate = x => ({ toString: () => x, format: (...args) => {
    let i = 0;
    return x.replace(/%s/g, () => String(args[i++]));
  } });
  const data = { icon: name => E('i', { 'data-icon': name }), loadCss: async () => {}, repoUrl: p => 'https://github.com/wp' + p };
  const loader = { url: r => r, env: {}, require: () => null };
  const el = (tag, className, children) => E(tag, { class: className }, children);
  const button = (label, click, extraClass = '') => E('button', { type: 'button', class: 'btn ' + extraClass, click }, [label]);
  const note = text => el('p', 'ew-muted', [text]);
  const warn = (text, isError = false) => E('div', { class: isError ? 'ew-notice ew-error' : 'ew-notice', role: isError ? 'alert' : 'status' }, [data.icon('triangle-alert'), E('span', {}, [text])]);
  const time = seconds => 'T' + seconds;
  const ranking = rows => el('div', 'ew-ranking', rows.map(r => el('div', 'ew-row', [r[0], String(r[1])])));
  const primary = 'cbi-button-positive';
  const choice = (group, value, title, hint, checked, change, marker) => {
    const input = E('input', { type: 'radio', name: group, value, change });
    input.checked = checked;
    const name = E('strong', {}, [title]);
    if (marker) name.append(E('small', {}, [marker]));
    return el('label', 'ew-location', [input, E('span', {}, [name, E('span', {}, [hint])])]);
  };
  const approve = async (title, content, action, danger) => {
    approvals.push({ title, content, action, danger: !!danger });
    return approveAnswer;
  };
  const set = {
    box(title, _icon, body) {
      return E('section', { class: 'u-sbox' }, [
        E('div', { class: 'u-sbox-h' }, [E('span', {}, [title])]),
        E('div', { class: 'u-sbox-b' }, body)
      ]);
    },
    openModal(title, children, cls, _onClose) {
      const modal = E('div', { class: 'modal ' + (cls || '') }, [E('h3', {}, [title]), ...children]);
      modal.showModal = () => {};
      document.body.append(modal);
      window.__modal = modal;
      const click = label => {
        const b = [...modal.querySelectorAll('button')].find(x => String(x.textContent) === label);
        if (b) b.click();
      };
      if (window.__modalAnswer === false) click('Cancel');
      else if (window.__modalAnswer === true) click('Install');
    }
  };
  const ui = { hideModal: () => { window.__modal?.remove(); window.__modal = null; } };
  const h = { E, el, button, note, warn, choice, approve, time, ranking, primary, consequence: () => '', data };
  const mod = Function('baseclass', 'rpc', 'data', 'window', 'E', '_', 'L', 'set', 'ui', cloudSrc)(
    { extend: x => x }, rpc, data, window, E, translate, loader, set, ui);
  const commit = fn => { commits.push(fn()); return Promise.resolve(); };
  const retry = () => { calls.push(['retry']); };
  const node = mod.render(state, info, commit, retry, h);
  document.body.append(node);
  return { window, document, node, calls, h, approvals, commits };
}

const easyInfo = overrides => ({
  configured: true, provider: 'easywrt', origin: 'https://easywrt.bricksgenius.com', curl: true,
  options: { checkin: true, dns: true, devices: true, backups: true }, dns: true,
  backup_available: true, backup_reason: null, passphrase: true, lastError: null, lastUpload: null,
  ...overrides
});

test('DNS upload failure explains what failed and whether it retries', () => {
  const cases = [
    ['transport', /Could not send DNS activity.*internet connection.*retry automatically/i, false],
    ['unauthorized', /no longer accepts this router.*Disconnect and connect again/i, true],
    ['rejected', /dropped the last DNS activity batch/i, true],
    ['too_large', /too large/i, true],
    ['invalid_snapshot', /not valid/i, true],
    ['http', /problem receiving DNS activity.*retry automatically/i, false],
    ['invalid_response', /problem receiving DNS activity.*retry automatically/i, false],
    ['upload', /Could not send DNS activity.*retry automatically/i, false]
  ];
  for (const [reason, pattern, errorStyle] of cases) {
    const { document } = render(easyInfo({ lastError: reason, lastUpload: 1700000000 }));
    const notice = document.querySelector('.ew-notice');
    assert.ok(notice, reason);
    assert.match(notice.textContent, pattern, reason);
    assert.equal(notice.classList.contains('ew-error'), errorStyle, reason);
    assert.match(document.body.textContent, /Last successful DNS upload: T1700000000/, reason);
  }
});

test('non-EasyWRT provider failure wording is unchanged', () => {
  const { document } = render({ configured: true, provider: 'cloudflare', origin: 'https://x.workers.dev', curl: true, active: true, lastError: 'http', lastUpload: 1 }, { state: { mode: 'cloud' } });
  assert.match(document.body.textContent, /The last upload failed\. Check the Cloudflare address and token/);
});

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

test('missing openssl says which package is needed and offers install; old keeps update advice', async () => {
  const missing = render(easyInfo({ backup_available: false, backup_reason: 'missing', passphrase: false }));
  await flush();
  assert.match(missing.document.body.textContent, /Encrypted backups need the openssl-util package/);
  assert.doesNotMatch(missing.document.body.textContent, /OpenSSL 3/);
  assert.ok(missing.node.querySelector('a[href="admin/system/software"]'));
  assert.ok([...missing.node.querySelectorAll('button')].some(b => /Install backup tool/.test(b.textContent)));
  const old = render(easyInfo({ backup_available: false, backup_reason: 'old' }));
  await flush();
  assert.match(old.document.body.textContent, /Encrypted backups need OpenSSL 3, which is included in OpenWrt 23\.05 and newer/);
  assert.ok([...old.node.querySelectorAll('input[type=checkbox]')].some(i => i.disabled));
});

test('backups are one section with toggle, status, passphrase, backup now and list', async () => {
  const { node, document } = render(easyInfo({ passphrase: true }));
  await flush();
  const boxes = [...node.querySelectorAll('section.u-sbox')].filter(s => /Encrypted backups/.test(s.querySelector('.u-sbox-h')?.textContent || ''));
  assert.equal(boxes.length, 1);
  const box = boxes[0];
  assert.ok(box.querySelector('input[type=checkbox]'));
  assert.match(box.textContent, /Backups ready/);
  assert.ok(box.querySelector('input[type=password]'));
  assert.ok([...box.querySelectorAll('button')].some(b => /Back up now/.test(b.textContent)));
  assert.match(box.textContent, /No backups uploaded yet/);
  assert.ok(document.querySelector('.u-chip.ok'));
});

test('privacy sentence is near the top and DNS detail depends on DNS uploads', async () => {
  const { node, document } = render(easyInfo({ options: { checkin: true, dns: false, devices: true, backups: true } }));
  await flush();
  const text = document.body.textContent;
  assert.ok(text.indexOf('EasyWRT Cloud receives router status') < text.indexOf('Connection'));
  assert.match(text, /It can see this router’s public IP/);
  const radios = [...node.querySelectorAll('input[name="cloud-scope"]')];
  assert.equal(radios.length, 2);
  assert.ok(radios.every(r => r.disabled));
  const dependent = node.querySelector('.ew-cloud-dependent');
  assert.equal(dependent.getAttribute('aria-disabled'), 'true');
  const offHint = [...node.querySelectorAll('.ew-cloud-dependent p')].find(p => /Turn on DNS uploads to choose what is sent/.test(p.textContent));
  assert.ok(offHint && !offHint.hidden);
  const on = render(easyInfo());
  await flush();
  assert.ok([...on.node.querySelectorAll('input[name="cloud-scope"]')].every(r => !r.disabled));
  const onHint = [...on.node.querySelectorAll('.ew-cloud-dependent p')].find(p => /Turn on DNS uploads to choose what is sent/.test(p.textContent));
  assert.ok(onHint && onHint.hidden);
});

test('device list consequence only shows when traffic counting is missing', async () => {
  const missing = render(easyInfo({ nlbwmon: false }));
  await flush();
  assert.match(missing.document.body.textContent, /Not sent: traffic counting is not installed on this router/);
  assert.doesNotMatch(missing.document.body.textContent, /when nlbwmon is installed/);
  const installed = render(easyInfo({ nlbwmon: true }));
  await flush();
  assert.doesNotMatch(installed.document.body.textContent, /Not sent: traffic counting/);
  assert.doesNotMatch(installed.document.body.textContent, /nlbwmon/);
});

test('history loads seven days by default, groups numbers, uses singular and explains totals-only', async () => {
  const responses = { 'easywrt.cloud.history': days => ({ days, windows: 1, total: 15982, dropped: 0, domains: [] }) };
  const { node, calls } = render(easyInfo({ upload_scope: 'totals' }), { responses });
  await flush();
  assert.deepEqual(calls.find(c => c[1] === 'history')?.slice(2), [7]);
  const pressed = [...node.querySelectorAll('.u-cap button')];
  assert.equal(pressed.find(b => b.getAttribute('aria-pressed') === 'true')?.textContent, '7 days');
  assert.ok(pressed.every(b => b.classList.contains('active') === (b.getAttribute('aria-pressed') === 'true')));
  assert.match(node.textContent, /15,982 queries/);
  assert.match(node.textContent, /1 reporting period/);
  assert.match(node.textContent, /only totals were uploaded for this range/);
  pressed.find(b => b.textContent === '30 days').click();
  await flush();
  assert.deepEqual(calls.filter(c => c[1] === 'history').at(-1).slice(2), [30]);
  assert.equal(pressed.find(b => b.getAttribute('aria-pressed') === 'true')?.textContent, '30 days');
  const domains = render(easyInfo(), { responses: { 'easywrt.cloud.history': days => ({ days, windows: 1, total: 7, dropped: 0, domains: [{ name: 'example.com', queries: 7 }] }) } });
  await flush();
  domains.node.querySelector('.u-cap button:nth-child(3)').click();
  await flush();
  assert.match(domains.node.textContent, /example\.com/);
  assert.doesNotMatch(domains.node.textContent, /undefined/);
  const plural = render(easyInfo(), { responses: { 'easywrt.cloud.history': days => ({ days, windows: 3, total: 15982, dropped: 0, domains: [] }) } });
  await flush();
  plural.node.querySelector('.u-cap button:nth-child(3)').click();
  await flush();
  assert.match(plural.node.textContent, /3 reporting periods/);
  assert.doesNotMatch(plural.node.textContent, /only totals were uploaded/);
  const empty = render(easyInfo(), { responses: { 'easywrt.cloud.history': () => ({ days: 7, windows: 0, total: 0, dropped: 0, domains: [] }) } });
  await flush();
  assert.match(empty.node.textContent, /No DNS activity has been uploaded for this period yet\./);
});

test('disconnect is a destructive link with confirmation', async () => {
  const { node, approvals } = render(easyInfo());
  await flush();
  const stop = [...node.querySelectorAll('button')].find(b => /Disconnect EasyWRT Cloud/.test(b.textContent));
  assert.ok(stop.classList.contains('u-link') && stop.classList.contains('u-bad'));
  assert.ok(stop.querySelector('[data-icon="trash-2"]'));
  stop.click();
  await flush();
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].danger, true);
});

test('turning backups on with openssl missing asks, installs, then saves backups on', async () => {
  const { node, window, calls } = render(easyInfo({
    backup_available: false, backup_reason: 'missing',
    options: { checkin: true, dns: true, devices: true, backups: false }
  }));
  await flush();
  const box = [...node.querySelectorAll('section.u-sbox')].find(s => /Encrypted backups/.test(s.textContent));
  const toggle = [...box.querySelectorAll('input[type=checkbox]')].pop();
  window.__modalAnswer = true;
  toggle.click();
  await new Promise(r => window.setTimeout(r, 0));
  await flush();
  assert.ok(calls.some(c => c[1] === 'backup_install'));
  assert.ok(calls.some(c => c[1] === 'options' && c[5] === true), 'backups option saved on');
  assert.match(box.textContent, /Backup tool installed/);
});

test('cancelling or failing install never saves backups on', async () => {
  const cancel = render(easyInfo({
    backup_available: false, backup_reason: 'missing',
    options: { checkin: true, dns: true, devices: true, backups: false }
  }));
  await flush();
  const box = [...cancel.node.querySelectorAll('section.u-sbox')].find(s => /Encrypted backups/.test(s.textContent));
  const toggle = [...box.querySelectorAll('input[type=checkbox]')].pop();
  cancel.window.__modalAnswer = false;
  toggle.click();
  await flush();
  assert.ok(!cancel.calls.some(c => c[1] === 'backup_install'));
  assert.ok(!cancel.calls.some(c => c[1] === 'options'));

  const fail = render(easyInfo({
    backup_available: false, backup_reason: 'missing',
    options: { checkin: true, dns: true, devices: true, backups: false }
  }), { responses: { 'easywrt.cloud.backup_install': { ok: true, available: false, job: { done: true, ok: false, error: 'space' } } } });
  await flush();
  const fbox = [...fail.node.querySelectorAll('section.u-sbox')].find(s => /Encrypted backups/.test(s.textContent));
  const ftoggle = [...fbox.querySelectorAll('input[type=checkbox]')].pop();
  fail.window.__modalAnswer = true;
  ftoggle.click();
  await new Promise(r => fail.window.setTimeout(r, 0));
  await flush();
  assert.match(fbox.textContent, /not enough free space/i);
  assert.ok(!fail.calls.some(c => c[1] === 'options'));
  assert.equal(ftoggle.checked, false);
});

test('already-on missing backups offer Install backup tool without saving a change', async () => {
  const { node, window, calls } = render(easyInfo({ backup_available: false, backup_reason: 'missing', options: { checkin: true, dns: true, devices: true, backups: true } }));
  await flush();
  const install = [...node.querySelectorAll('button')].find(b => /Install backup tool/.test(b.textContent));
  assert.ok(install);
  window.__modalAnswer = true;
  install.click();
  await new Promise(r => window.setTimeout(r, 0));
  await flush();
  assert.ok(calls.some(c => c[1] === 'backup_install'));
  assert.ok(calls.some(c => c[0] === 'retry'));
  assert.ok(!calls.some(c => c[1] === 'options'));
});

test('install polls through transient status failures and saves backups on when done', async () => {
  let statusCalls = 0;
  const { node, window, calls } = render(easyInfo({
    backup_available: false, backup_reason: 'missing',
    options: { checkin: true, dns: true, devices: true, backups: false }
  }), {
    fastTimers: true,
    responses: {
      'easywrt.cloud.backup_install': { ok: true, available: false, job: { done: false } },
      'easywrt.cloud.backup_install_status': () => {
        statusCalls++;
        if (statusCalls <= 2) throw new Error('temporary');
        if (statusCalls <= 22) return { ok: true, available: false, job: { done: false } };
        return { ok: true, available: true, job: { done: true, ok: true } };
      }
    }
  });
  const box = [...node.querySelectorAll('section.u-sbox')].find(s => /Encrypted backups/.test(s.textContent));
  const toggle = [...box.querySelectorAll('input[type=checkbox]')].pop();
  window.__modalAnswer = true;
  toggle.click();
  for (let i = 0; i < 80 && !calls.some(c => c[1] === 'options'); i++) await new Promise(r => setImmediate(r));
  assert.ok(statusCalls >= 22);
  assert.match(box.textContent, /Backup tool installed/);
  assert.ok(calls.some(c => c[1] === 'options' && c[5] === true));
});

test('running install resumes after reload and disables the switch while working', async () => {
  let resolveStatus;
  const { node, calls } = render(easyInfo({
    backup_available: false, backup_reason: 'missing', install: { done: false },
    options: { checkin: true, dns: true, devices: true, backups: true }
  }), {
    fastTimers: true,
    responses: {
      'easywrt.cloud.backup_install_status': () => new Promise(resolve => { resolveStatus = resolve; })
    }
  });
  const box = [...node.querySelectorAll('section.u-sbox')].find(s => /Encrypted backups/.test(s.textContent));
  const toggle = [...box.querySelectorAll('input[type=checkbox]')].pop();
  assert.equal(toggle.disabled, true);
  assert.match(box.textContent, /Installing openssl-util/);
  for (let i = 0; i < 20 && !resolveStatus; i++) await new Promise(r => setImmediate(r));
  resolveStatus({ ok: true, available: true, job: { done: true, ok: true } });
  for (let i = 0; i < 20 && !calls.some(c => c[0] === 'retry'); i++) await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c[0] === 'retry'));
  assert.ok(!calls.some(c => c[1] === 'options'));
});

test('package not offered shows a clear error and leaves backups off', async () => {
  const { node, window, calls } = render(easyInfo({
    backup_available: false, backup_reason: 'missing',
    options: { checkin: true, dns: true, devices: true, backups: false }
  }), {
    responses: { 'easywrt.cloud.backup_install': { error: 'not_offered' } }
  });
  const box = [...node.querySelectorAll('section.u-sbox')].find(s => /Encrypted backups/.test(s.textContent));
  const toggle = [...box.querySelectorAll('input[type=checkbox]')].pop();
  window.__modalAnswer = true;
  toggle.click();
  await flush();
  assert.match(box.textContent, /openssl-util is not available from the router’s package source/);
  assert.equal(toggle.checked, false);
  assert.ok(!calls.some(c => c[1] === 'options'));
});

test('backup time offers whole hours in router time and saves the chosen hour', async () => {
  const { node, window, calls, commits } = render(easyInfo({
    backup_hour: 4, backup_minute: 0, timezone: 'Asia/Kolkata'
  }));
  await flush();
  const box = [...node.querySelectorAll('section.u-sbox')].find(s => /Encrypted backups/.test(s.textContent));
  const select = box.querySelector('select');
  assert.ok(select, 'backup time select');
  assert.match(box.textContent, /Back up at/);
  assert.match(box.textContent, /Router time: Asia\/Kolkata/);
  assert.equal(select.options.length, 24);
  assert.deepEqual([...select.options].map(o => o.value), Array.from({ length: 24 }, (_, i) => String(i)));
  assert.equal(select.value, '4');
  assert.equal(select.options[4].textContent, '04:00');
  select.value = '7';
  select.dispatchEvent(new window.Event('change'));
  await flush();
  assert.deepEqual(calls.filter(c => c[1] === 'backup_hour'), [['easywrt.cloud', 'backup_hour', 7]]);
  assert.equal(commits.length, 1);
});

test('backup time shows a non-whole current schedule and still lets every hour be picked', async () => {
  const { node, window, calls } = render(easyInfo({
    backup_hour: 4, backup_minute: 37, timezone: 'Europe/Berlin'
  }));
  await flush();
  const box = [...node.querySelectorAll('section.u-sbox')].find(s => /Encrypted backups/.test(s.textContent));
  const select = box.querySelector('select');
  assert.equal(select.options.length, 25);
  assert.equal(select.options[0].disabled, true);
  assert.match(select.options[0].textContent, /Currently 04:37/);
  assert.equal(select.value, '');
  assert.match(box.textContent, /Pick an hour to move the backup to the start of that hour/);
  select.value = '4';
  select.dispatchEvent(new window.Event('change'));
  await flush();
  assert.deepEqual(calls.filter(c => c[1] === 'backup_hour'), [['easywrt.cloud', 'backup_hour', 4]]);

  const invalid = render(easyInfo({ backup_hour: 4, backup_minute: 0, timezone: 'UTC' }));
  await flush();
  const ibox = [...invalid.node.querySelectorAll('section.u-sbox')].find(s => /Encrypted backups/.test(s.textContent));
  const iselect = ibox.querySelector('select');
  iselect.append(invalid.document.createElement('option'));
  iselect.options[iselect.options.length - 1].value = '24';
  iselect.value = '24';
  iselect.dispatchEvent(new invalid.window.Event('change'));
  await flush();
  assert.ok(!invalid.calls.some(c => c[1] === 'backup_hour'));
});

test('backup time is hidden when backups are off or not available', async () => {
  const off = render(easyInfo({
    backup_hour: 4, backup_minute: 0, timezone: 'UTC',
    options: { checkin: true, dns: true, devices: true, backups: false }
  }));
  await flush();
  assert.doesNotMatch(off.node.textContent, /Back up at/);
  assert.ok(!off.node.querySelector('section.u-sbox select'));

  const unavailable = render(easyInfo({
    backup_hour: 4, backup_minute: 0, timezone: 'UTC',
    backup_available: false, backup_reason: 'old'
  }));
  await flush();
  assert.doesNotMatch(unavailable.node.textContent, /Back up at/);
  assert.ok(!unavailable.node.querySelector('section.u-sbox select'));
});

test('last backup result is shown when the router knows it', async () => {
  const ok = render(easyInfo({ last_backup: { at: 1700000000, ok: true } }));
  await flush();
  assert.match(ok.node.textContent, /Last backup succeeded: T1700000000/);

  const failed = render(easyInfo({ last_backup: { at: 1700000001, ok: false, error: 'transport' } }));
  await flush();
  assert.match(failed.node.textContent, /Last backup failed on T1700000001: Could not reach EasyWRT Cloud/);

  const none = render(easyInfo({ last_backup: null }));
  await flush();
  assert.doesNotMatch(none.node.textContent, /Last backup/);
});

test('other providers still render their connection and history', async () => {
  const { document } = render({ configured: true, provider: 'cloudflare', origin: 'https://x.workers.dev', curl: true, active: true, lastError: null, lastUpload: 1 }, { state: { mode: 'cloud' } });
  await flush();
  assert.match(document.body.textContent, /Cloudflare/);
  assert.match(document.body.textContent, /Uploaded history/);
});
