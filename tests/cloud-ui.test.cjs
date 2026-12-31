// NODE_PATH=.work/tests/node_modules node --test tests/cloud-ui.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const cloudSrc = fs.readFileSync('overlay/www/luci-static/resources/cortex/cloud.js', 'utf8');

function render(info, { state = { mode: 'cloud' }, responses = {} } = {}) {
  const { window } = new JSDOM('', { url: 'https://router.test/' });
  const { document } = window;
  window.isSecureContext = true;
  const calls = [];
  const rpc = { declare: ({ object, method }) => async (...args) => {
    calls.push([object, method, ...args]);
    if (`${object}.${method}` in responses) {
      const value = responses[`${object}.${method}`];
      return typeof value === 'function' ? value(...args) : value;
    }
    if (method === 'backups') return { ok: true, backups: [], available: true, reason: null };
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
  const loader = { url: r => r, require: () => null };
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
    const dialog = E('dialog', { class: 'ew-confirm', 'data-title': title, 'data-danger': String(!!danger) }, [E('h3', {}, [title]), ...content, button(action, () => dialog.close('yes'), danger ? 'cbi-button-negative important' : primary)]);
    dialog.showModal = () => {};
    dialog.close = value => { dialog.returnValue = value; dialog.dispatchEvent(new window.Event('close')); };
    dialog.remove = () => {};
    document.body.append(dialog);
    const answer = window.__approve === undefined ? true : window.__approve;
    return answer;
  };
  const h = { E, el, button, note, warn, choice, approve, time, ranking, primary, consequence: () => '', data };
  const mod = Function('baseclass', 'rpc', 'data', 'window', 'E', '_', 'L', cloudSrc)(
    { extend: x => x }, rpc, data, window, E, translate, loader);
  const commit = fn => { fn(); return Promise.resolve(); };
  const retry = () => {};
  const node = mod.render(state, info, commit, retry, h);
  document.body.append(node);
  return { window, document, node, calls, h };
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
