// NODE_PATH=.work/tests/node_modules node --test tests/storage-cloud-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const overlay = 'overlay';
const read = file => fs.readFileSync(`${overlay}/${file}`, 'utf8');
const storageSrc = fs.readFileSync('overlay/www/luci-static/resources/cortex/storage.js', 'utf8');
const cloudSrc = fs.readFileSync('overlay/www/luci-static/resources/cortex/cloud.js', 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function ui(cloudAvailable = true, responses = {}) {
  const { window } = new JSDOM('', { url: 'https://router.test/' });
  const { document } = window;
  window.isSecureContext = true;
  window.HTMLDialogElement.prototype.showModal = function() { this.open = true; };
  window.HTMLDialogElement.prototype.close = function(value) {
    this.returnValue = value;
    this.dispatchEvent(new window.Event('close'));
  };
  function E(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) typeof v === 'function' ? node.addEventListener(k, v) : node.setAttribute(k, v);
    node.append(...children);
    return node;
  }
  const calls = [];
  const rpc = { declare: ({ object, method }) => async (...args) => {
    calls.push([object, method, ...args]);
    if (`${object}.${method}` in responses) return responses[`${object}.${method}`];
    if (method === 'status' && object === 'easywrt.storage') return { mode: 'ram', volumes: [] };
    if (method === 'status' && object === 'easywrt.cloud') return { curl: true };
    return { ok: true };
  }};
  const data = { icon: () => E('i'), loadCss: async () => {}, repoUrl: path => 'https://github.com/wpfyorg/EasyWRT' + path };
  const translate = x => ({ toString: () => x, format: s => x.replace('%s', s) });
  const loader = {
    url: route => route,
    require: name => name === 'cortex.cloud' && cloudAvailable
      ? Promise.resolve(Function('baseclass', 'rpc', 'data', 'window', 'E', '_', 'L', 'set', 'ui', cloudSrc)(
        { extend: x => x }, rpc, data, window, E, translate, loader,
        { box: (title, _icon, body) => E('section', { class: 'u-sbox' }, body), openModal() {} },
        { hideModal() {} }))
      : Promise.reject(new Error('HTTP error 404'))
  };
  const mod = Function('baseclass', 'rpc', 'window', 'E', '_', 'ui', 'L', 'fs', 'data', storageSrc)(
    { extend: x => x }, rpc, window, E, translate, { showModal() {}, hideModal() {} }, loader,
    { exec_direct: async () => ({ code: 0 }) }, data);
  return { window, document, calls, mod };
}

test('storage and cloud own separate files, RPCs and ACL grants', () => {
  for (const file of [
    'etc/hotplug.d/block/90-easywrt-storage',
    'usr/libexec/easywrt-storage.uc',
    'usr/libexec/easywrt-usb-prepare',
    'usr/share/rpcd/ucode/easywrt-storage.uc',
    'usr/share/rpcd/acl.d/easywrt-storage.json',
    'usr/share/ucode/cortex/storage.uc',
    'usr/share/ucode/cortex/usb.uc',
    'usr/share/ucode/cortex/prepare.uc',
    'www/luci-static/resources/cortex/storage.js',
    'www/luci-static/resources/cortex/storage.css',
    'www/luci-static/resources/view/cortex/set/storage.js'
  ]) assert.ok(fs.existsSync(`${overlay}/${file}`), file);
  for (const file of [
    'etc/init.d/easywrt-cloud',
    'usr/libexec/easywrt-cloud.uc',
    'usr/share/ucode/cortex/cloud.uc',
    'usr/share/ucode/cortex/historystore.uc',
    'usr/share/ucode/cortex/sync.uc',
    'www/luci-static/resources/cortex/cloud.js',
    'usr/share/rpcd/ucode/easywrt-cloud.uc',
    'usr/share/rpcd/acl.d/easywrt-cloud.json'
  ]) assert.ok(fs.existsSync(`${overlay}/${file}`), file);

  const storageAcl = JSON.parse(read('usr/share/rpcd/acl.d/easywrt-storage.json'))['easywrt-storage'];
  assert.deepEqual(storageAcl.read, { ubus: { 'easywrt.storage': ['status'] } });
  assert.deepEqual(storageAcl.write.ubus['easywrt.storage'],
    ['save', 'checkpoint', 'usbOptions', 'usbApply', 'attach', 'disconnect', 'download']);
  assert.deepEqual(storageAcl.write.file, { '/usr/libexec/easywrt-usb-prepare *': ['exec'] });
  const cloudAcl = JSON.parse(read('usr/share/rpcd/acl.d/easywrt-cloud.json'))['easywrt-cloud'];
  assert.deepEqual(cloudAcl.read, { ubus: { 'easywrt.cloud': ['status', 'summary', 'throughput', 'history_status'] } });
  assert.deepEqual(cloudAcl.write, { ubus: { 'easywrt.cloud': ['connect', 'disconnect', 'scope', 'interval', 'history', 'usage', 'throughput_opt', 'pair_start', 'pair_poll', 'options', 'backup_hour', 'set_passphrase', 'backup_now', 'backups', 'restore', 'backup_install', 'backup_install_status', 'history_settings', 'history_delete', 'history_restore'] } });

  const storageRpc = read('usr/share/rpcd/ucode/easywrt-storage.uc');
  assert.doesNotMatch(storageRpc, /easywrt\.cloud|cloudStatus|cloudScope|cloudDisconnect|\bconnect:/);
  const cloudRpc = read('usr/share/rpcd/ucode/easywrt-cloud.uc');
  for (const method of ['status', 'connect', 'disconnect', 'scope', 'history', 'interval', 'usage', 'throughput', 'throughput_opt', 'pair_start', 'pair_poll', 'options', 'backup_hour', 'set_passphrase', 'backup_now', 'backups', 'restore', 'backup_install', 'backup_install_status', 'history_status', 'history_settings', 'history_delete', 'history_restore'])
    assert.match(cloudRpc, new RegExp(`\\b${method}:`), method);
  assert.match(cloudRpc, /'easywrt\.cloud'/);

  const storage = read('usr/share/ucode/cortex/storage.uc');
  assert.doesNotMatch(storage, /^import .*cortex\.(cloud|sync)/m);
  assert.doesNotMatch(storage, /\/etc\/easywrt-cloud/);
  const cloud = read('usr/share/ucode/cortex/cloud.uc');
  assert.doesNotMatch(cloudSrc, /\bsetInterval\b/);
  for (const line of cloud.split('\n'))
    if (line.includes('https://') && !line.includes('workers.dev') && !line.includes("'https://'")) assert.fail(line);
  assert.doesNotMatch(cloud, /\bfetch\(/);

  const init = read('etc/init.d/easywrt-cloud');
  assert.match(init, /\[ -s \/etc\/easywrt-cloud\/config\.json \] \|\| return 0/);
  assert.match(read('usr/libexec/easywrt-cloud.uc'), /config\.json/);
});

test('storage UI hides the Cloudflare destination and makes no cloud RPCs when cloud.js is absent', async () => {
  const c = ui(false);
  c.document.body.append(c.mod.editor({ mode: 'ram', volumes: [] }));
  await tick(); await tick();
  assert.equal(c.document.querySelector('[value=cloud]'), null);
  assert.ok(c.document.querySelector('[value=ram]'));
  assert.ok(c.document.querySelector('[value=flash]'));
  assert.ok(c.document.querySelector('[value=usb]'));
  assert.equal(c.calls.some(([object]) => object === 'easywrt.cloud'), false);
  c.document.querySelector('[value=flash]').click();
  await tick();
  assert.match(c.document.body.textContent, /Use internal storage/);
  assert.equal(c.calls.some(([object]) => object === 'easywrt.cloud'), false);

  const stale = ui(false);
  stale.document.body.append(stale.mod.editor({ mode: 'cloud', volumes: [] }));
  await tick(); await tick();
  assert.equal(stale.document.querySelector('[value=cloud]'), null);
  assert.equal(stale.calls.some(([object]) => object === 'easywrt.cloud'), false);
});

test('storage UI loads the optional cloud helper and uses the easywrt.cloud RPC', async () => {
  const c = ui(true, { 'easywrt.cloud.status': { curl: true } });
  c.document.body.append(c.mod.editor({ mode: 'ram', volumes: [] }));
  await tick(); await tick();
  const cloud = c.document.querySelector('[value=cloud]');
  assert.ok(cloud);
  cloud.click();
  await tick(); await tick();
  assert.ok(c.calls.some(([object, method]) => object === 'easywrt.cloud' && method === 'status'));
  assert.match(c.document.body.textContent, /Connect Cloudflare/);
  assert.equal(c.document.querySelector('[type=password]').value, '');
  assert.doesNotMatch(c.document.body.textContent, /Bearer|Worker token:/);
});


test('late cloud module load adds the option even after the user selected another location', async () => {
  const { window } = new JSDOM('', { url: 'https://router.test/' });
  const { document } = window;
  function E(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) typeof v === 'function' ? node.addEventListener(k, v) : node.setAttribute(k, v);
    node.append(...children);
    return node;
  }
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const rpc = { declare: ({ method }) => async () => method === 'status' ? { mode: 'ram', volumes: [] } : { ok: true } };
  const data = { icon: () => E('i'), loadCss: async () => {}, repoUrl: path => path };
  const translate = x => ({ toString: () => x, format: s => x.replace('%s', s) });
  const loader = {
    url: route => route,
    require: name => name === 'cortex.cloud' ? pending : Promise.reject(new Error('HTTP error 404'))
  };
  const mod = Function('baseclass', 'rpc', 'window', 'E', '_', 'ui', 'L', 'fs', 'data', storageSrc)(
    { extend: x => x }, rpc, window, E, translate, { showModal() {}, hideModal() {} }, loader,
    { exec_direct: async () => ({ code: 0 }) }, data);
  document.body.append(mod.editor({ mode: 'ram', volumes: [] }));
  document.querySelector('[value=flash]').click();
  await tick();
  release({ render() {}, status: async () => ({}) });
  await tick(); await tick();
  assert.ok(document.querySelector('[value=cloud]'));
  assert.equal(document.querySelector('[value=flash]').checked, true);
});

test('stale Cloud mode is reported as unavailable instead of current memory', async () => {
  const stale = ui(false);
  stale.document.body.append(stale.mod.editor({ mode: 'cloud', volumes: [] }));
  await tick(); await tick();
  assert.equal(stale.document.querySelector('[value=cloud]'), null);
  assert.equal(stale.document.querySelector('[value=ram]').checked, false);
  assert.match(stale.document.body.textContent, /Cloud module is unavailable|Cloud module is not installed/);
  assert.equal(stale.calls.some(([object]) => object === 'easywrt.cloud'), false);
});
