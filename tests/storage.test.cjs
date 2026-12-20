const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const src = fs.readFileSync('overlay/www/luci-static/resources/cortex/storage.js', 'utf8');
function setup() {
  const { window } = new JSDOM('', { url: 'https://router.test/' });
  const { document } = window;
  function E(tag, attrs = {}, children = []) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) typeof v === 'function' ? el.addEventListener(k, v) : el.setAttribute(k, v);
    el.append(...children);
    return el;
  }
  const calls = [];
  const rpc = { declare: ({ method }) => async (...args) => {
    calls.push([method, ...args]);
    return { counts: { domains: { 'example.org': 1 } }, ok: true };
  } };
  const mod = new Function('baseclass','rpc','window','E','_','ui','fetch','location','L',src)(
    {extend: x => x}, rpc, window, E, x => ({toString: () => x, format: s => x.replace('%s', s)}),
    {hideModal() {}, addNotification() {}}, async (...args) => { calls.push(args); return {ok:true}; }, {reload() {}}, {url: route => route});
  return {mod, window, calls};
}
test('only mounted USB choices appear; saving online never uploads', async () => {
  const {mod, calls, window} = setup();
  const form = mod.editor({ mode: 'ram', choices: { disk: '/mnt/drive' } }, true);
  assert.deepEqual([...form.querySelectorAll('input')].map(i => i.value), ['flash','disk','online']);
  window.document.body.append(form);
  form.querySelector('[value=online]').click();
  form.querySelector('button').click();
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['save','online']]);
  assert.equal(mod.editor({ mode: 'ram' }, true).querySelectorAll('input').length, 2);
});
test('USB attach requires approval and sends only the detected identity', async () => {
  const {mod, window, calls} = setup();
  const volume = {name:'sda1', kind:'ext4', id:'disk-id', bytes:8000000000, token:'identity'};
  const form = mod.usb({volumes:[volume, {name:'sdb1', kind:'ntfs', bytes:1000}]});
  assert.match(form.textContent, /sda1 · ext4 · 8.00 GB · disk-id/);
  assert.equal(form.querySelectorAll('button').length, 2);
  window.confirm = () => false;
  form.querySelector('button').click();
  assert.deepEqual(calls, []);
  window.confirm = msg => String(msg).includes('disk-id');
  form.querySelector('button').click();
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['attach','identity',true]]);
  const mounted = mod.usb({managed:'mount-id', volumes:[]});
  window.confirm = () => true;
  mounted.querySelector('button').click();
  await new Promise(setImmediate);
  assert.deepEqual(calls[1], ['disconnect','mount-id']);
});
test('online transfer requires HTTPS, explicit consent and no redirects or credentials', async () => {
  const {mod, window, calls} = setup();
  for (const url of ['http://example.org/file','https://u:p@example.org/file','https://example.org/','/local']) assert.throws(() => mod.destination(url));
  const form = mod.online(), input = form.querySelector('input'), submit = form.querySelector('button');
  input.value = 'https://storage.example.org/counts?signature=mock';
  window.confirm = () => false;
  submit.click();
  assert.deepEqual(calls, []);
  window.confirm = msg => msg.includes('storage.example.org') && !msg.includes('signature');
  submit.click();
  await new Promise(setImmediate);
  assert.equal(calls.length, 2);
  const [, request] = calls[1];
  assert.equal(request.method, 'PUT');
  assert.equal(request.redirect, 'error');
  assert.equal(request.credentials, 'omit');
  assert.equal(request.referrerPolicy, 'no-referrer');
  assert.equal(input.value, '');
});
