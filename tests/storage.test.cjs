const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const src = fs.readFileSync('overlay/www/luci-static/resources/cortex/storage.js', 'utf8');
const cloudSrc = fs.readFileSync('overlay/www/luci-static/resources/cortex/cloud.js', 'utf8');
const tick = () => new Promise(setImmediate);
const disk = {name:'sda1', kind:'ext4', id:'disk-id', bytes:8000000000, token:'identity'};
const mounted = {mode:disk.id, managed:'mount-id', volumes:[{...disk,mounted:true}], choices:{[disk.id]:'/tmp/easywrt-log-drive/volume'}};
const memory = {mode:'ram', volumes:[]};
const connected = {configured:true, active:true, curl:true, origin:'https://dns.account.workers.dev'};

function setup(responses = {}, url = 'https://router.test/') {
  const { window } = new JSDOM('', { url });
  const { document } = window;
  window.isSecureContext = url.startsWith('https:');
  window.HTMLDialogElement.prototype.showModal = function() { this.open = true; };
  window.HTMLDialogElement.prototype.close = function(value) {
    this.returnValue = value;
    this.dispatchEvent(new window.Event('close'));
  };
  function E(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (typeof v === 'function') node.addEventListener(k, v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    node.append(...children);
    return node;
  }
  const calls = [];
  const rpc = { declare: ({ object, method }) => async (...args) => {
    const name = object === 'easywrt.cloud' ? ({status:'cloudStatus',scope:'cloudScope',disconnect:'cloudDisconnect'}[method] || method) : method;
    calls.push([name, ...args]);
    if (name in responses) return responses[name];
    return name === 'status' ? memory : {ok:true};
  }};
  const ui = {showModal(title, children) { document.body.append(...children); }, hideModal() { document.body.replaceChildren(); }};
  const data = {icon: () => E('i'), loadCss: async () => {}, repoUrl: path => 'https://github.com/wpfyorg/EasyWRT' + path};
  const translate = x => ({toString: () => x, format: s => x.replace('%s', s)});
  const loader = {url: route => route, require: name => name === 'cortex.cloud' ? Promise.resolve(cloud) : Promise.reject(new Error(name))};
  const set = { box: (title, _icon, body) => E('section', {class:'u-sbox'}, body), openModal(title, children, cls, onClose) {
    ui.showModal(title, children);
    const onKey = ev => { if (ev.key === 'Escape') { ev.preventDefault(); document.removeEventListener('keydown', onKey, true); (onClose || ui.hideModal)(); } };
    document.addEventListener('keydown', onKey, true);
  } };
  const cloud = Function('baseclass','rpc','data','window','E','_','L','set','ui',cloudSrc)(
    {extend: x => x}, rpc, data, window, E, translate, loader, set, ui);
  const mod = Function('baseclass','rpc','window','E','_','ui','L','fs','data','set',src)(
    {extend: x => x}, rpc, window, E, translate,
    ui, loader, {exec_direct: async (...args) => { calls.push(args); return responses.install; }}, data, set);
  const show = state => document.body.append(mod.editor(state));
  const find = selector => document.querySelector(selector);
  const click = label => {
    const parent = find('dialog') || document;
    const btn = [...parent.querySelectorAll('button')].find(b => b.textContent.includes(label));
    assert.ok(btn, `Missing ${label} in ${parent.textContent || document.body.textContent}`);
    btn.click();
  };
  const select = async mode => { find(`[value=${mode}]`).click(); await tick(); };
  const approve = async () => { find('dialog button:last-child').click(); await tick(); };
  return {mod, window, document, calls, show, find, click, select, approve, text: () => document.body.textContent};
}

test('status failure blocks writes; retry and preview preserve the committed location', async () => {
  const responses = {status:{error:'config'}};
  const c = setup(responses);
  c.show(); await tick();
  assert.equal(c.find('input'), null);
  responses.status = {...mounted, saved:1720000000};
  c.click('Try again'); await tick();
  await c.select('flash');
  assert.match(c.find('[value=usb]').parentNode.textContent, /Current/);
  assert.match(c.text(), /wear out/);
  c.click('Use internal');
  assert.match(c.find('dialog').textContent, /previous saved copy/);
  c.click('Cancel'); await tick();
  assert.deepEqual(c.calls, [['status'], ['status']]);
  responses.status = {mode:'flash'};
  c.click('Use internal'); await c.approve();
  assert.deepEqual(c.calls.slice(2), [['save','flash'], ['status']]);
  assert.ok(c.find('[value=flash]').checked);
  assert.doesNotMatch(c.text(), /Use internal storage/);
});

test('first-run dashboard remembers dismissal, can commit memory, and does not replace an open modal', async () => {
  const responses = {status:{...memory, first:true}};
  const c = setup(responses);
  c.document.body.classList.add('modal-overlay-active');
  await c.mod.prompt(); assert.equal(c.find('fieldset'), null);
  c.document.body.classList.remove('modal-overlay-active');
  await c.mod.prompt(); c.click('Not now'); await c.mod.prompt();
  assert.equal(c.find('fieldset'), null);
  assert.deepEqual(c.calls, [['status'],['status']]);
  const other = setup(responses);
  await other.mod.prompt(); await other.select('cloud'); await other.select('ram');
  responses.status = memory;
  other.click('Use temporary'); await tick();
  assert.deepEqual(other.calls.slice(-2), [['save','ram'], ['status']]);
  assert.equal(other.find('fieldset'), null);
});

test('first-run prompt uses plain words, Escape means Not now, and dismissal survives a new session', async () => {
  const c = setup({status:{...memory, first:true}});
  await c.mod.prompt();
  assert.ok(c.find('fieldset'));
  assert.match(c.text(), /websites visited/);
  assert.doesNotMatch(c.text(), /DNS history/);
  c.window.sessionStorage.clear();
  c.document.dispatchEvent(new c.window.KeyboardEvent('keydown', { key:'Escape', bubbles:true, cancelable:true }));
  assert.equal(c.find('fieldset'), null);
  assert.equal(c.window.localStorage.getItem('easywrt-storage-prompt'), '1');
  await c.mod.prompt();
  assert.equal(c.find('fieldset'), null);
});

test('retired manual uploads and collection off are independent of destination selection', async () => {
  const c = setup({status:{mode:'flash',collecting:false}});
  c.show({mode:'online',collecting:false});
  assert.match(c.text(), /Manual uploads have ended/);
  assert.ok(c.find('[value=ram]').checked);
  await c.select('flash'); c.click('Use internal'); await tick();
  assert.match(c.text(), /collection is off/);
  assert.doesNotMatch(c.text(), /Save current counts/);
});

test('failed commit reads actual destination and orphan success does not repeat a write', async () => {
  for (const save of [{error:'credentials'}, {ok:true,orphan:true}]) {
    const responses = {save, status:{mode:disk.id,choices:{},volumes:[]}};
    const c = setup(responses);
    c.show(responses.status); await tick();
    responses.status=memory;
    await c.select('ram'); c.click('Use temporary');
    assert.match(c.find('dialog').textContent, /disconnected drive/);
    await c.approve();
    assert.ok(c.find('[value=ram]').checked);
    assert.match(c.text(), save.ok ? /Delete the old copy/ : /token could not be removed/);
    assert.deepEqual(c.calls, [['status'], ['save','ram'], ['status']]);
  }
});

test('active USB displays the save time or first save, never disk identity or internal paths', async () => {
  for (const checkpoint of [{ok:true}, {}, {error:'failed'}]) {
    const c = setup({checkpoint, status:checkpoint.ok ? {...mounted,saved:1720000000} : mounted});
    c.show(mounted);
    assert.match(c.text(), /sda1 · ext4 · 8.00 GB/);
    assert.doesNotMatch(c.text(), /Apply to|easywrt-log-drive|disk-id/);
    assert.deepEqual(c.calls,[]);
    c.click('Save current counts'); c.click('Save current counts'); await tick();
    assert.deepEqual(c.calls, [['checkpoint'],['status']]);
    assert.match(c.text(), checkpoint.ok ? /Last saved/ : checkpoint.error ? /Could not confirm/ : /Nothing new/);
    if (checkpoint.ok) assert.doesNotMatch(c.text(), /Save current counts/);
  }
});

async function usb(responses) {
  const c = setup(responses);
  c.show(responses.status); await c.select('usb');
  return c;
}

test('offline USB stays selected, never claims no saved copy and mounts only with approval', async () => {
  const state = {mode:disk.id,choices:{},volumes:[disk]};
  const c = setup({status:state});
  c.show(state); await tick();
  assert.ok(c.find('[value=usb]').checked);
  assert.match(c.text(), /USB drive disconnected/);
  assert.doesNotMatch(c.text(), /No copy|Save current counts/);
  c.click('Apply to'); c.click('Cancel'); await tick();
  assert.deepEqual(c.calls, [['status']]);
  c.click('Apply to');
  assert.match(c.find('dialog').textContent, /not be formatted/);
  await c.approve();
  assert.deepEqual(c.calls[1], ['usbApply','identity','disk-id']);
});

test('USB scan ignores stale responses and does not offer installation without a device', async () => {
  const responses = {status:{...memory,blockMissing:true}};
  const c = await usb(responses);
  assert.match(c.text(), /No USB drive/);
  assert.doesNotMatch(c.text(), /Install/);
  let finish;
  responses.status = new Promise(resolve => {finish=resolve;});
  c.click('Check again'); await c.select('flash');
  finish({mode:'ram',volumes:[disk]}); await tick();
  assert.doesNotMatch(c.text(), /sda1/);
  assert.match(c.text(), /Use internal storage/);
});

test('USB support lists only required packages, rescans after success or failure, never applies', async () => {
  for (const code of [0,1]) {
    const responses = {status:{...memory,attached:true,storageMissing:true,blockMissing:true},install:{code}};
    const c = await usb(responses);
    c.click('Install USB');
    assert.match(c.find('dialog').textContent, /kmod-usb-storage/);
    c.click('Cancel'); await tick(); assert.deepEqual(c.calls,[['status']]);
    if (!code) responses.status = {mode:'ram', volumes:[disk]};
    c.click('Install USB'); await c.approve();
    assert.deepEqual(c.calls.slice(1), [['/usr/libexec/package-manager-call',['install','block-mount','kmod-usb-storage'],'json'], ['status']]);
    assert.match(c.text(), code ? /Install USB/ : /Apply to sda1/);
  }
});

test('mounted drive is not mounted again and disconnect requires separate approval', async () => {
  const responses = {status:{...mounted,mode:'ram',managed:null}};
  const c = await usb(responses);
  c.click('Apply'); responses.status = mounted; await c.approve();
  assert.deepEqual(c.calls[1], ['usbApply','','disk-id']);
  c.click('Disconnect'); c.click('Cancel'); await tick();
  assert.equal(c.calls.length,3);
  c.click('Disconnect'); await c.approve();
  assert.deepEqual(c.calls[3], ['disconnect','mount-id']);
});

const media = {mode:'online',volumes:[{name:'sda1',bytes:792723456,kind:'iso9660'}, {name:'sda2',bytes:3768320,kind:'vfat'}]};
const candidate = {name:'sda',bytes:62474158080,token:'sda:fixture'};
test('mixed mounts keep the active drive distinct from a leftover managed mount', async () => {
  const external = {...mounted,choices:{[disk.id]:'/mnt/usb'}};
  const c = setup({status:external}); c.show(external);
  assert.ok(c.find('.ew-between button'));
  assert.doesNotMatch(c.find('.ew-detail').textContent,/Disconnect/);
  c.click('Disconnect drive');
  assert.match(c.find('dialog').textContent,/current storage location will not change/);
});

test('rescanning a removed drive updates the page without a write', async () => {
  const c = setup({status:{mode:disk.id, choices:{}, volumes:[]}});
  c.show(mounted); c.click('Check drives'); await tick();
  assert.match(c.text(), /USB drive disconnected/);
  assert.doesNotMatch(c.text(), /Save current counts|Disconnect drive/);
  assert.ok(c.calls.every(([method]) => method === 'status'));
});

test('format never offered for a mounted partition or an empty verified list', async () => {
  for (const disks of [[], [candidate]]) {
    const c = await usb({status:{...media,volumes:[...media.volumes,{...disk,name:'sda3',mounted:true}]},usbOptions:{toolsMissing:true,disks}});
    assert.doesNotMatch(c.text(), /Install formatting tools|Erase drive/);
  }
});
test('whole drive requires tools, exact phrase and final consent; partial success never repeats erase', async () => {
  const responses = {status:media,usbOptions:{toolsMissing:true,disks:[candidate]},install:{code:0}};
  const c = await usb(responses);
  assert.match(c.text(), /ISO/i); assert.match(c.text(), /3.77 MB/); assert.match(c.text(), /62.47 GB/);
  assert.doesNotMatch(c.text(), /Erase drive and apply/);
  c.click('Install formatting tools'); c.click('Cancel'); await tick();
  assert.deepEqual(c.calls,[['status'],['usbOptions']]);
  responses.usbOptions.toolsMissing=false;
  c.click('Install formatting tools'); await c.approve();
  assert.deepEqual(c.calls[2][1],['install','e2fsprogs','wipefs','coreutils-stat']);
  const input=c.find('details input');
  const type = text => {input.value=text; input.dispatchEvent(new c.window.Event('input'));};
  type('ERASE sdb'); c.click('Erase drive'); assert.equal(c.find('dialog'), null);
  type('ERASE sda'); c.click('Erase drive'); c.click('Cancel'); await tick();
  assert.equal(c.calls.length,5);
  c.click('Erase drive');
  assert.match(c.find('dialog').textContent, /sda1, sda2/);
  assert.match(c.find('dialog').textContent, /every partition/);
  responses.install={error:'formatted'}; responses.status={...memory,volumes:[disk]}; await c.approve();
  assert.deepEqual(c.calls[5],['/usr/libexec/easywrt-usb-prepare',[c.window.btoa('sda:fixture'),c.window.btoa('ERASE sda')],'json']);
  assert.match(c.text(), /Do not format/);
  assert.match(c.text(), /Apply to sda1/);
  assert.equal(c.calls.filter(([name]) => name.includes('prepare')).length,1);
});

async function setupCloud(responses = {}, url, state = memory) {
  const c = setup({cloudStatus:{curl:true}, ...responses}, url);
  c.show(state);
  await tick();
  if (state.mode !== 'cloud') await c.select('cloud');
  await tick(); return c;
}
test('Cloudflare setup links directly to the Worker guide on HTTPS and private HTTP', async () => {
  for (const url of ['https://router.test/', 'http://10.1.1.1/']) {
    const c = await setupCloud({}, url);
    const link = c.find('.ew-detail a');
    assert.equal(link.href, 'https://github.com/wpfyorg/EasyWRT/blob/main/cloudflare/README.md#operator-setup');
    assert.equal(link.textContent, 'How to set up Cloudflare');
    assert.equal(link.rel, 'noopener noreferrer');
    assert.doesNotMatch(c.text(), /HTTP sends the token/);
  }
});

test('only private IPv4 HTTP hosts can enter tokens, not public or lookalike hosts', async () => {
  for (const host of ['10.23.45.67','192.168.1.1','172.31.255.1','172.32.0.1','10.23.45.67.example.org','router.test']) {
    const c = await setupCloud({}, 'http://' + host + ':8080/');
    const allowed = ['10.23.45.67','192.168.1.1','172.31.255.1'].includes(host);
    assert.equal(!!c.find('[type=password]'), allowed);
    if (!allowed) {
      assert.equal(c.find('a').href, `https://${host}/admin/settings/storage`);
      assert.ok(c.find('[value=totals]').checked);
    }
  }
  for (const cloudStatus of [{curl:false},{error:'denied'}]) {
    const c = await setupCloud({cloudStatus}); assert.equal(c.find('[type=password]'),null);
  }
});

test('Check again retries curl without leaving Cloud setup', async () => {
  for (const mode of ['ram', 'flash']) {
    const cloudStatus = {curl:false};
    const c = await setupCloud({cloudStatus}, undefined, {mode});
    cloudStatus.curl = true;
    c.click('Check again'); await tick();
    assert.deepEqual(c.calls, [['cloudStatus'], ['cloudStatus']]);
    assert.ok(c.find('[value=cloud]').checked);
    assert.ok(c.find('[value=easywrt]'));
  }
});

test('pairing refreshes storage and shows connected controls even without a notice', async () => {
  for (const pair_poll of [{ok:true,status:'ok'}, {error:'already_configured'}]) {
    const cloudStatus = {curl:true, provider:'easywrt', pairing:{code:'ABCD-EFGH', expires:Date.now()/1000 + 600}};
    const c = setup({cloudStatus, pair_poll, status:{mode:'cloud'}});
    let poll;
    c.window.setTimeout = fn => { poll = fn; };
    c.show(memory); await tick(); await c.select('cloud');
    cloudStatus.configured = true;
    await poll(); await tick();
    assert.deepEqual(c.calls.slice(0,4), [['cloudStatus'], ['pair_poll'], ['status'], ['cloudStatus']]);
    assert.match(c.text(), /Disconnect EasyWRT Cloud/);
  }
});

test('connect validates the Worker and token, confirms disclosure and clears secrets on cancel and submit', async () => {
  const c = await setupCloud({connect:{error:'auth'}}, undefined, {mode:'flash',saved:1});
  assert.ok(c.find('[value=totals]').checked);
  const origin=c.find('[type=url]'), token=c.find('[type=password]');
  const secret = 'a1'.repeat(32), url = connected.origin;
  for (const bad of ['http://x.workers.dev',url+'.evil.org',url+'/file',url+'?q','https://x@y.workers.dev']) {
    origin.value=bad; token.value=secret; c.click('Connect and enable'); assert.equal(c.find('dialog'),null);
  }
  origin.value=url+'/';
  for (const bad of [secret.toUpperCase(),secret.slice(1),secret+'0']) {
    token.value=bad; c.click('Connect and enable'); assert.equal(c.find('dialog'),null);
  }
  token.value=secret; c.click('Connect and enable'); c.click('Cancel'); await tick();
  assert.equal(token.value,''); assert.deepEqual(c.calls,[['cloudStatus']]);
  token.value=secret; c.click('Connect and enable');
  const consent = c.find('dialog').textContent;
  for (const phrase of [url,'30 minutes','Client addresses are not included','previous saved copy']) assert.ok(consent.includes(phrase));
  assert.ok(!c.text().includes(secret)); assert.equal(token.value,'');
  await c.approve();
  assert.deepEqual(c.calls.slice(1),[['connect','cloudflare',url,'',secret,30,'totals'],['status']]);
  assert.equal(c.window.localStorage.length+c.window.sessionStorage.length,0);
  assert.match(c.text(), /Could not connect/);
});

test('legacy scope defaults to domains; cancellation and failed scope changes keep previous scope', async () => {
  const c = await setupCloud({cloudStatus:connected,cloudScope:{error:'save'},status:{mode:'cloud'}},undefined,{mode:'cloud'});
  assert.ok(c.find('[value=domains]').checked);
  await c.select('totals'); c.click('Cancel'); await tick();
  assert.ok(c.find('[value=domains]').checked); assert.deepEqual(c.calls,[['cloudStatus']]);
  await c.select('totals'); await c.approve();
  assert.deepEqual(c.calls[1],['cloudScope','totals']);
  assert.ok(c.find('[value=domains]').checked);
  assert.match(c.text(), /Could not confirm/);
});

test('removing a leftover token is separate from switching destinations', async () => {
  const c = await setupCloud({cloudStatus:{...connected,active:false}});
  assert.equal(c.find('[type=password]'),null);
  c.click('Remove token'); c.click('Cancel'); await tick();
  assert.deepEqual(c.calls,[['cloudStatus']]);
  c.click('Remove token'); await c.approve();
  assert.deepEqual(c.calls,[['cloudStatus'],['cloudDisconnect'],['status']]);
  assert.ok(c.find('[value=ram]').checked);
});

test('cloud history is on demand and text-only; both disconnect and switching require consent', async () => {
  const c = await setupCloud({cloudStatus:connected,history:{windows:3,total:7,dropped:1,domains:[{name:'<img>',queries:7}]}},undefined,{mode:'cloud'});
  assert.equal(c.find('[type=password]'),null);
  for (const label of ['1 day','7 days','30 days','90 days','1 year']) { c.click(label); await tick(); }
  assert.equal(c.find('td').textContent,'<img>'); assert.equal(c.find('img'),null);
  assert.match(c.text(), /Incomplete history/);
  c.click('Disconnect'); c.click('Cancel'); await tick();
  assert.deepEqual(c.calls,[['cloudStatus'],['history',1],['history',7],['history',30],['history',90],['history',365]]);
  await c.select('ram'); c.click('Use temporary');
  assert.match(c.find('dialog').textContent, /Uploaded history stays in the cloud/);
  c.click('Cancel'); await tick(); await c.select('cloud');
  c.click('Disconnect'); await c.approve(); assert.deepEqual(c.calls.at(-2), ['cloudDisconnect']);
});

test('Turso setup validates URL and token, sends provider fields and saves the chosen interval', async () => {
  const c = await setupCloud({}, 'https://router.test/');
  c.find('[value=turso]').click();
  await tick();
  assert.equal(c.find('.ew-detail a').href, 'https://github.com/wpfyorg/EasyWRT/blob/main/docs/storage.md#turso');
  assert.equal(c.find('.ew-detail a').textContent, 'How to set up Turso');
  const url = c.find('[type=url]'), token = c.find('[type=password]'), interval = c.find('select');
  const secret = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature';
  for (const bad of ['https://db.turso.io/path', 'https://db.example.org', 'https://db.turso.io?x=1', 'libsql://db.turso.io/']) {
    url.value = bad; token.value = secret; c.click('Connect and enable uploads'); assert.equal(c.find('dialog'), null);
  }
  url.value = 'libsql://db-test.turso.io';
  for (const bad of ['', 'abc', 'a.b', 'a.b.c.d', `${secret}!`]) {
    token.value = bad; c.click('Connect and enable uploads'); assert.equal(c.find('dialog'), null);
  }
  token.value = secret;
  interval.value = '15';
  c.click('Connect and enable uploads');
  const consent = c.find('dialog').textContent;
  for (const phrase of ['libsql://db-test.turso.io', '15 minutes', 'Turso can see the router’s public IP']) assert.ok(consent.includes(phrase));
  assert.equal(token.value, '');
  await c.approve();
  assert.deepEqual(c.calls.slice(1), [['connect', 'turso', '', 'libsql://db-test.turso.io', secret, 15, 'totals'], ['status']]);
});

test('connected cloud status shows provider and interval and saves interval changes', async () => {
  const c = await setupCloud({cloudStatus: {configured: true, active: true, curl: true, provider: 'turso', url: 'https://db-test.turso.io', interval: 15}}, undefined, {mode: 'cloud'});
  assert.match(c.text(), /Turso/);
  assert.match(c.text(), /https:\/\/db-test\.turso\.io/);
  assert.match(c.text(), /Uploads every 15 minutes/);
  const select = c.find('select');
  assert.equal(select.value, '15');
  select.value = '60';
  select.dispatchEvent(new c.window.Event('change'));
  await tick();
  assert.deepEqual(c.calls, [['cloudStatus'], ['interval', 60], ['status']]);
});

test('JSON preview is local, sorted, rejects invalid files in full and allows reselection', async () => {
  const c = setup(); c.document.body.append(c.mod.transfer());
  const file = c.find('[type=file]');
  const open = async (text,size=20) => {
    Object.defineProperty(file,'files',{configurable:true,value:[{name:'<img>',size,text:async () => text}]});
    file.dispatchEvent(new c.window.Event('change')); await tick();
  };
  const valid = JSON.stringify({domains:{'one.example':1,'two.example':2}});
  await open(valid); assert.equal(c.find('td').textContent,'two.example'); assert.equal(c.find('img'),null);
  for (const text of ['bad','{}','{"domains":[]}','{"domains":{"one.example":1,"<img>":2}}','{"domains":{"a.test":0}}',
    JSON.stringify({domains:Object.fromEntries(Array.from({length:2001},(_,i) => [i+'.example',1]))})]) {
    await open(text); assert.equal(c.find('td'),null); assert.ok(c.find('.ew-error'));
  }
  await open(valid,600001); assert.match(c.text(),/600 KB/);
  await open(valid); assert.equal(c.find('td').textContent,'two.example'); assert.deepEqual(c.calls,[]);
});

test('download reports unavailable counts and permits retry', async () => {
  const c=setup({download:{counts:null}}); c.document.body.append(c.mod.transfer());
  c.click('Download JSON'); await tick(); assert.match(c.text(), /No counts available/);
  assert.deepEqual(c.calls,[['download']]); assert.equal(c.find('button').disabled,false);
});

function historySetup(status, opts = {}, responses = {}) {
  const c = setup({ history_status: status, ...responses });
  const timers = [];
  global.setTimeout = fn => { timers.push(fn); return 0; };
  global.clearTimeout = () => {};
  c.document.body.append(c.mod.history(opts));
  c.timers = timers;
  return c;
}

test('cloud history page shows every state and links to the fix', async () => {
  const base = { enabled: false, days: 30, state: 'off', passphrase: true, backup_available: true,
    paired: true, last_attempt: 0, last_ok: 0, last_error: null, keep_days: 90, size: 0, pieces: 0 };
  const off = historySetup(base);
  await tick();
  assert.match(off.text(), /Off\. Nothing from this router is uploaded/);
  assert.equal(off.find('input[role=switch]').checked, false);
  assert.equal(off.find('input[role=switch]').disabled, false);
  const noPass = historySetup({ ...base, enabled: true, state: 'needs_passphrase', passphrase: false });
  await tick();
  assert.match(noPass.text(), /No backup passphrase yet/);
  assert.match(noPass.text(), /On hold\. Nothing is uploaded/);
  assert.match(noPass.find('a').getAttribute('href'), /\?cloud=1&provider=easywrt$/);
  const noEnc = historySetup({ ...base, enabled: true, state: 'needs_encryption', backup_available: false });
  await tick();
  assert.match(noEnc.text(), /Encryption is missing/);
  assert.match(noEnc.find('a').getAttribute('href'), /admin\/system\/software/);
  const unpaired = historySetup({ ...base, enabled: true, state: 'not_paired', paired: false, backup_available: false, passphrase: false });
  await tick();
  assert.match(unpaired.text(), /Not connected to EasyWRT Cloud/);
  assert.match(unpaired.find('a').getAttribute('href'), /\?cloud=1&provider=easywrt$/);
  assert.doesNotMatch(unpaired.text(), /No backup passphrase yet|Encryption is missing/);
  const staleOrder = historySetup({ ...base, enabled: true, state: 'needs_passphrase', paired: false, backup_available: false, passphrase: false });
  await tick();
  assert.match(staleOrder.text(), /Not connected to EasyWRT Cloud/);
  assert.doesNotMatch(staleOrder.text(), /No backup passphrase yet/);
  const missingEnc = historySetup({ ...base, enabled: true, state: 'needs_encryption', paired: true, backup_available: false, passphrase: false });
  await tick();
  assert.match(missingEnc.text(), /Encryption is missing/);
  assert.doesNotMatch(missingEnc.text(), /No backup passphrase yet/);
  const old = historySetup({ ...base, enabled: true, state: 'unavailable' });
  await tick();
  assert.match(old.text(), /Cloud history is not available on this server/);
  assert.match(old.text(), /Local history is unchanged/);
  const restoring = historySetup({ ...base, enabled: true, state: 'restoring' });
  await tick();
  assert.match(restoring.text(), /Restoring history from EasyWRT Cloud/);
  const failing = historySetup({ ...base, enabled: true, state: 'failing', last_error: 'wrong_passphrase' });
  await tick();
  assert.match(failing.text(), /Last copy failed/);
  assert.match(failing.text(), /passphrase/i);
  const on = historySetup({ ...base, enabled: true, state: 'on', last_ok: 1700000000, size: 2048, keep_days: 7, days: 30 });
  await tick();
  assert.match(on.text(), /Last copy:/);
  assert.match(on.text(), /Cloud copy holds up to 7 days/);
  assert.match(on.text(), /Your plan keeps 7 days/);
  assert.equal(on.find('input[role=switch]').checked, true);
  assert.equal(on.find('input[role=switch]').disabled, false);
  const ro = historySetup({ ...base, enabled: true, state: 'on' }, { readonly: true });
  await tick();
  assert.equal(ro.find('input[role=switch]').disabled, true);
  const roFail = historySetup({ ...base, enabled: true, state: 'failing', last_error: 'network' }, { readonly: true });
  await tick();
  assert.match(roFail.text(), /Last copy failed/);
  assert.equal(roFail.find('input[role=switch]').disabled, true);
  assert.doesNotMatch(roFail.text(), /Try again/);
});

test('cloud history refreshes prerequisites before turning on', async () => {
  const status = { enabled: false, days: 30, state: 'off', passphrase: false, backup_available: true,
    paired: true, last_attempt: 0, last_ok: 0, last_error: null, keep_days: 90, size: 0, pieces: 0 };
  const c = historySetup(status);
  await tick();
  status.passphrase = true;
  const toggle = c.find('input[role=switch]');
  toggle.checked = true;
  toggle.dispatchEvent(new c.window.Event('change'));
  await tick(); await tick();
  assert.ok(c.calls.some(x => x[0] === 'history_status'));
  assert.ok(c.calls.some(x => x[0] === 'history_settings'));
});

test('cloud history error removes the retained switch', async () => {
  const status = { enabled: true, days: 30, state: 'on', passphrase: true, backup_available: true,
    paired: true, last_attempt: 1, last_ok: 1, last_error: null, keep_days: 30, size: 10, pieces: 1 };
  const c = historySetup(status);
  await tick();
  assert.ok(c.find('input[role=switch]'));
  Object.assign(status, { error: 'rpc' });
  const next = c.timers.pop();
  next();
  await tick(); await tick();
  assert.equal(c.find('input[role=switch]'), null);
  assert.match(c.text(), /Could not read cloud history settings/);
});

test('cloud history retry failure clears busy and shows the reason', async () => {
  const status = { enabled: true, days: 30, state: 'failing', passphrase: true, backup_available: true,
    paired: true, last_attempt: 1, last_ok: 0, last_error: 'network', keep_days: 30, size: 0, pieces: 0 };
  const c = historySetup(status, {}, { history_settings: { then(_ok, fail) { fail(new Error('down')); } } });
  await tick();
  c.click('Try again');
  await tick(); await tick();
  assert.match(c.text(), /Cloud history could not finish/);
  assert.equal(c.find('input[role=switch]').disabled, false);
});

test('cloud history delete asks first and restore calls its own method', async () => {
  const status = { enabled: true, days: 30, state: 'on', passphrase: true, backup_available: true,
    paired: true, last_attempt: 1, last_ok: 1, last_error: null, keep_days: 30, size: 10, pieces: 1 };
  const c = historySetup(status, {}, { history_delete: { ok: true }, history_restore: { ok: true } });
  await tick();
  c.click('Delete cloud copy');
  assert.match(c.find('dialog').textContent, /Delete the cloud copy\?/);
  c.click('Cancel');
  await tick();
  assert.ok(!c.calls.some(x => x[0] === 'history_delete'));
  c.click('Delete cloud copy');
  c.find('dialog button:last-child').click();
  await tick();
  assert.ok(c.calls.some(x => x[0] === 'history_delete'));
  c.click('Restore from EasyWRT Cloud');
  await tick();
  assert.ok(c.calls.some(x => x[0] === 'history_restore'));
});

test('cloud history ignores an older completed job for a new restore or delete', async () => {
  const status = { enabled: true, days: 30, state: 'on', passphrase: true, backup_available: true,
    paired: true, last_attempt: 1, last_ok: 1, last_error: null, keep_days: 30, size: 10, pieces: 1,
    job: { op: 'restore', running: false, started: 90, ok: true, error: null } };
  const c = historySetup(status, {}, { history_delete: { ok: true, started: 100 } });
  await tick();
  c.click('Delete cloud copy');
  c.find('dialog button:last-child').click();
  await tick();
  c.timers.pop()();
  await tick(); await tick();
  assert.doesNotMatch(c.text(), /Cloud copy deleted/);
  status.job = { op: 'delete', running: false, started: 100, ok: true, error: null };
  c.timers.pop()();
  await tick(); await tick();
  assert.match(c.text(), /Cloud copy deleted/);
});

test('cloud history switch refuses to turn on without passphrase and points to Backup', async () => {
  const status = { enabled: false, days: 30, state: 'off', passphrase: false, backup_available: true,
    paired: true, last_attempt: 0, last_ok: 0, last_error: null, keep_days: 90, size: 0, pieces: 0 };
  const c = historySetup(status);
  await tick();
  const toggle = c.find('input[role=switch]');
  toggle.checked = true;
  toggle.dispatchEvent(new c.window.Event('change'));
  await tick();
  assert.ok(!c.calls.some(x => x[0] === 'history_settings'));
  assert.match(c.text(), /No backup passphrase yet/);
});


test('timeline and docs describe when history is sent to cloud', () => {
  const timeline = fs.readFileSync('overlay/www/luci-static/resources/view/cortex/timeline.js', 'utf8');
  assert.match(timeline, /only sent to EasyWRT Cloud when cloud history is turned on/);
  const docs = fs.readFileSync('docs/storage.md', 'utf8');
  assert.match(docs, /Keep history in EasyWRT Cloud/);
  const regions = fs.readFileSync('overlay/www/luci-static/resources/cortex/regions.js', 'utf8');
  assert.match(regions, /EasyWRT Cloud copy/);
});

test('cloud history connect and passphrase links open EasyWRT Cloud settings where each step can be done', async () => {
  const c = await setupCloud({ cloudStatus: { curl: true } }, 'https://router.test/?cloud=1&provider=easywrt');
  assert.match(c.text(), /Connect EasyWRT Cloud/);
  assert.ok(c.find('[value=easywrt]').checked);
  const pass = setup({ cloudStatus: {
    configured: true, provider: 'easywrt', origin: 'https://easywrt.bricksgenius.com', curl: true,
    options: { checkin: true, dns: true, devices: true, backups: false },
    backup_available: true, backup_reason: null, passphrase: false
  }, status: { mode: 'cloud' } });
  pass.show({ mode: 'cloud' }); await tick(); await pass.select('cloud');
  assert.ok(pass.find('[type=password]'));
  assert.ok([ ...pass.document.querySelectorAll('button') ].some((b) => /Save passphrase/.test(b.textContent)));
});
