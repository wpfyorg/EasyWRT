const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const src = fs.readFileSync('overlay/www/luci-static/resources/cortex/storage.js', 'utf8');
function setup(responses = {}, url = 'https://router.test/') {
  const { window } = new JSDOM('', { url });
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
    if (method in responses) return responses[method];
    return { counts: { domains: { 'example.org': 1 } }, ok: true };
  } };
  const mod = new Function('baseclass','rpc','window','E','_','ui','fetch','location','L','fs',src)(
    {extend: x => x}, rpc, window, E, x => ({toString: () => x, format: s => x.replace('%s', s)}),
    {hideModal() {}, addNotification() {}}, async (...args) => { calls.push(args); return {ok:true}; }, {reload() {}}, {url: route => route},
    {exec_direct: async (...args) => { calls.push(args); return responses.install; }});
  return {mod, window, calls};
}
test('Cloudflare loads inline in the dashboard and replaces legacy online setup', async () => {
  for (const mode of ['ram','online']) {
    const {mod, calls, window} = setup({cloudStatus:{curl:true}});
    window.isSecureContext = true;
    const form = mod.editor({mode}, mode === 'ram');
    window.document.body.append(form);
    assert.ok(form.querySelector('[value=usb]'));
    const radio = form.querySelector('[value=cloud]');
    radio.click();
    await tick();
    assert.ok(radio.checked && form.querySelector('[value=totals]').checked);
    assert.ok(form.querySelector('[type=password]'));
    assert.doesNotMatch(form.textContent, /Sync enabled|Manual upload/);
    assert.ok([...form.querySelectorAll('button')].find(b => b.classList.contains('cbi-button-positive')).hidden);
    assert.deepEqual(calls, [['cloudStatus']]);
  }
});
const tick = () => new Promise(setImmediate);
const disk = {name:'sda1', kind:'ext4', id:'disk-id', bytes:8000000000, token:'identity'};
const click = (form, label) => [...form.querySelectorAll('button')].find(b => b.textContent.includes(label)).click();
async function selectUSB(responses) {
  const ctx = setup(responses);
  const form = ctx.mod.editor({mode:'ram', volumes:[disk]}, true);
  ctx.window.document.body.append(form);
  form.querySelector('[value=usb]').click();
  await tick();
  return {...ctx, form};
}
test('fresh detection requires a device before offering installation', async () => {
  const responses = {status:{blockMissing:true, volumes:[]}, install:{code:0}};
  const {form, window, calls} = await selectUSB(responses);
  assert.match(form.textContent, /No USB drive/);
  assert.doesNotMatch(form.textContent, /Install/);
  responses.status.volumes.push({name:'sda1'});
  click(form, 'Check again');
  await tick();
  window.confirm = () => false;
  click(form, 'Install');
  assert.deepEqual(calls, [['status'], ['status']]);
  responses.status = {mode:'flash', volumes:[disk]};
  window.confirm = () => true;
  click(form, 'Install');
  await tick();
  assert.deepEqual(calls.slice(2), [['/usr/libexec/package-manager-call',['install','block-mount'],'json'], ['status']]);
  assert.match(form.textContent, /sda1 · ext4 · 8.00 GB/);
  assert.match(form.textContent, /hourly.*not be formatted.*previous saved copy/);
  window.confirm = () => false;
  click(form, 'Apply');
  assert.equal(calls.length, 4);
  window.confirm = msg => msg.includes('sda1 · ext4 · 8.00 GB');
  click(form, 'Apply');
  click(form, 'Apply');
  await tick();
  assert.deepEqual(calls.slice(4), [['usbApply','identity','disk-id']]);
});
test('USB class detection can request a missing driver before the first disk appears', async () => {
  const responses = {status:{attached:true, storageMissing:true, blockMissing:true, volumes:[]}, install:{code:0}};
  const {form, window, calls} = await selectUSB(responses);
  window.confirm = msg => msg.includes('kmod-usb-storage') && msg.includes('block-mount');
  responses.status = {mode:'ram',volumes:[disk]};
  click(form,'Install');
  await tick();
  assert.deepEqual(calls[1][1], ['install','block-mount','kmod-usb-storage']);
  assert.match(form.textContent,/Apply to sda1/);
});
test('USB format shows complete drive, requires correct typed confirmation and final approval', async () => {
  const responses = {status:{mode:'online',volumes:[{name:'sda1',bytes:792723456,kind:'iso9660'}, {name:'sda2',bytes:3768320,kind:'vfat'}]},
    usbOptions:{toolsMissing:true,disks:[{name:'sda',bytes:62474158080,token:'sda:fixture'}]},install:{code:0}};
  const {form, window, calls} = await selectUSB(responses);
  assert.match(form.textContent,/Read-only ISO/);
  assert.match(form.textContent,/3.77 MB/);
  assert.match(form.textContent,/62.47 GB/);
  assert.doesNotMatch(form.textContent,/Erase drive and apply/);
  window.confirm = () => false;
  click(form,'Install formatting tools');
  assert.deepEqual(calls,[['status'],['usbOptions']]);
  responses.usbOptions.toolsMissing=false;
  window.confirm = () => true;
  click(form,'Install formatting tools');await tick();
  assert.deepEqual(calls[2][1],['install','e2fsprogs','wipefs','coreutils-stat']);
  const input=form.querySelector('details input');
  const type = text => {input.value=text; input.dispatchEvent(new window.Event('input'));};
  type('ERASE sdb');click(form,'Erase drive');
  assert.equal(calls.length,5);
  type('ERASE sda');window.confirm=()=>false;click(form,'Erase drive');
  assert.equal(calls.length,5);
  window.confirm=msg=>msg.includes('sda1, sda2') && msg.includes('every partition');
  responses.install={ok:true};click(form,'Erase drive');await tick();
  assert.deepEqual(calls[5],['/usr/libexec/easywrt-usb-prepare',[window.btoa('sda:fixture'),window.btoa('ERASE sda')],'json']);
});
test('failed installation refreshes without applying', async () => {
  const {form, window, calls} = await selectUSB({status:{blockMissing:true,volumes:[disk]},install:{code:1}});
  window.confirm = () => true;
  click(form, 'Install');
  await tick();
  assert.deepEqual(calls.at(-1), ['status']);
  assert.match(form.textContent, /Install/);
  assert.doesNotMatch(form.textContent, /Apply/);
});
test('mounted storage shows the active destination, not a new setup request', async () => {
  const state = {mode:disk.id, managed:'m', volumes:[{...disk,mounted:true}], choices:{[disk.id]:'/tmp/private'}};
  const {mod,calls}=setup({status:state});
  const form=mod.editor(state,false);
  assert.match(form.textContent,/USB drive · 8.00 GB · ext4 · sda1/);
  assert.doesNotMatch(form.textContent,/Apply to|private|disk-id/);
  assert.equal(form.querySelector('details').open,false);
  assert.match(form.textContent,/No copy saved yet/);
  assert.deepEqual(calls,[]);
  click(form,'Save current counts');await tick();
  assert.deepEqual(calls,[['checkpoint']]);
  const saved=mod.editor({...state,saved:1720000000},false);
  assert.match(saved.textContent,/Last saved/);
  assert.doesNotMatch(saved.textContent,/Save current counts/);
});
test('saved USB preference remains selected and rescans without mounting', async () => {
  const {mod,calls} = setup({status:{mode:disk.id, volumes:[disk]}});
  const form = mod.editor({mode:disk.id, choices:{}},false);
  await tick();
  assert.equal(form.querySelector('[value=usb]').checked,true);
  assert.match(form.textContent,/USB disconnected/);
  assert.match(form.textContent,/Apply to sda1/);
  assert.deepEqual(calls,[['status']]);
});
test('mounted USB uses its id without mounting and disconnect requires approval', async () => {
  const {form, mod, window, calls} = await selectUSB({status:{mode:'ram',volumes:[{...disk,mounted:true}],choices:{'disk-id':'/mnt/log'}}});
  window.confirm = () => true;
  click(form, 'Apply');
  await tick();
  const mounted = mod.usb({managed:'mount-id'});
  window.confirm = () => false;
  click(mounted, 'Disconnect');
  assert.deepEqual(calls, [['status'], ['usbApply','','disk-id']]);
  window.confirm = () => true;
  click(mounted, 'Disconnect');
  assert.deepEqual(calls.at(-1), ['disconnect','mount-id']);
});
test('private router addresses allow HTTP setup with a warning, not public or lookalike hosts', () => {
  for (const host of ['10.23.45.67','192.168.1.1','172.31.255.1','172.32.0.1','10.23.45.67.example.org']) {
    const {mod} = setup({}, 'http://' + host + '/');
    const form = mod.cloud({mode:'ram'}, {curl:true});
    const allowed = ['10.23.45.67','192.168.1.1','172.31.255.1'].includes(host);
    assert.equal(!!form.querySelector('[type=password]'), allowed);
    assert.equal(form.textContent.includes('unencrypted'), allowed);
  }
});
test('HTTP shows privacy settings and a secure router link but blocks tokens', () => {
  const {mod} = setup({}, 'http://router.test:8080/');
  const form = mod.cloud({mode:'ram'}, {curl:true});
  assert.equal(form.querySelector('[type=password]'), null);
  assert.ok(form.querySelector('[value=totals]').checked);
  assert.equal(form.querySelector('a').href, 'https://router.test/admin/settings/storage');
  assert.equal(form.querySelector('button'), null);
  const secure = setup();
  secure.window.isSecureContext = true;
  assert.equal(secure.mod.cloud({mode:'ram'}, {curl:false}).querySelector('[type=password]'), null);
});

test('existing connections default to domains and change scope only with approval', async () => {
  const {mod, window, calls} = setup();
  const form = mod.cloud({mode:'cloud'}, {configured:true});
  window.document.body.append(form);
  const totals = form.querySelector('[value=totals]');
  window.confirm = () => false;
  totals.click();
  assert.ok(form.querySelector('[value=domains]').checked);
  assert.deepEqual(calls, []);
  window.confirm = msg => msg.includes('no domain names');
  totals.click();
  await tick();
  assert.ok(totals.checked);
  assert.deepEqual(calls, [['cloudScope','totals']]);
});

test('connect validates the Worker and token, requires approval and clears the secret', async () => {
  const {mod, window, calls} = setup({connect:{error:'auth'}});
  window.isSecureContext = true;
  const form = mod.cloud({mode:'flash'}, {curl:true});
  const [origin, token] = form.querySelectorAll('input:not([type=radio])');
  const start = form.querySelector('button');
  const secret = 'a1'.repeat(32), url = 'https://dns.account.workers.dev';
  window.confirm = () => true;
  for (const bad of ['http://x.workers.dev', url + '.evil.org', url + '/file', url + '?q', 'https://x@y.workers.dev']) {
    origin.value = bad;
    token.value = secret;
    start.click();
  }
  origin.value = url + '/';
  for (const bad of [secret.toUpperCase(), secret.slice(1), secret + '0']) {
    token.value = bad;
    start.click();
  }
  token.value = secret;
  window.confirm = () => false;
  start.click();
  assert.deepEqual(calls, []);
  token.value = secret;
  window.confirm = msg => msg.includes(url) && msg.includes('5 minutes') && msg.includes('Client addresses are not included') && msg.includes('flash or USB') && !msg.includes(secret);
  start.click();
  assert.equal(token.value, '');
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['connect',url,secret,'totals']]);
  assert.equal(start.disabled, false);
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0);
});

test('cloud history is on demand, renders names as text and disconnect requires consent', async () => {
  const {mod, window, calls} = setup({history:{windows:3,total:7,dropped:1,domains:[{name:'<img>',queries:7}]}});
  const state = {mode:'cloud'};
  const form = mod.cloud(state, {configured:true, active:true, origin:'https://x.workers.dev', curl:true});
  assert.equal(form.querySelector('[type=password]'), null);
  const [stop, ...periods] = form.querySelectorAll('button');
  window.confirm = () => false;
  stop.click();
  assert.deepEqual(calls, []);
  for (const b of periods) {
    b.click();
    await new Promise(setImmediate);
  }
  assert.match(form.textContent, /<img> · 7/);
  assert.equal(form.querySelector('img'), null);
  window.confirm = () => true;
  stop.click();
  assert.deepEqual(calls, [['history',1],['history',7],['history',30],['cloudDisconnect']]);
  const editor = mod.editor(state, false);
  assert.doesNotMatch(editor.textContent, /USB disconnected/);
  window.document.body.append(editor);
  editor.querySelector('[value=ram]').click();
  const ram = editor.querySelector('.cbi-button-positive');
  window.confirm = () => false;
  ram.click();
  assert.deepEqual(calls.slice(4), [['cloudStatus']]);
  window.confirm = () => true;
  ram.click();
  assert.deepEqual(calls.at(-1), ['save','ram']);
});
