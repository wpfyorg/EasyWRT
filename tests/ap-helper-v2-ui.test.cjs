// NODE_PATH=.work/tests/node_modules node --test tests/ap-helper-v2-ui.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const format = function (...args) {
  let i = 0;
  return this.replace(/%[sd]/g, () => args[i++]);
};
String.prototype.format ||= format;

function makeDom(url = 'https://router.test/admin/devices') {
  const dom = new JSDOM('<!doctype html><body></body>', { url });
  const { window } = dom;
  const { document } = window;
  window.String.prototype.format = format;
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null) el.setAttribute(key, val);
    }
    el.append(...[children].flat(Infinity).filter(x => x != null && x !== false));
    return el;
  }
  return { window, document, E };
}

async function loadDevices({ withAp = true, writable = true, ap = null, deployApply = null, deployConfirm = null, wifiSave = null, prepare = null } = {}) {
  const { window, document, E } = makeDom();
  const kicked = [];
  let snapshots = 0;
  let modal = null;
  const apMod = withAp ? {
    snapshot: async () => { snapshots++; return { aps: ap ? [ap] : [], ready: true, inventory: true }; },
    kickClient: async (apMac, clientMac) => { kicked.push([apMac, clientMac]); return { ok: true, kicked: true }; },
    ...(deployApply ? { deployApply } : {}),
    ...(deployConfirm ? { deployConfirm } : {}),
    ...(wifiSave ? { wifiSave } : {}),
    ...(prepare ? { prepare } : {})
  } : null;
  const ui = {
    menu: { load: async () => ({ children: { admin: { children: { settings: { children:
      withAp ? { accesspoints: { satisfied: true, readonly: !writable } } : {} } } } } }) },
    showModal: (title, body) => { modal = E('div', { 'data-title': title }, body); },
    hideModal: () => { modal = null; }
  };
  const L = {
    url: s => '/' + s,
    require: async (name) => name === 'cortex.accesspoints' ? apMod : null
  };
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    BAND: { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' },
    useStyles: async () => {},
    load: async () => ({ board: { hostname: 'Gateway' }, clients: [], radios: [], ports: [], devices: {} }),
    fmtBytes: String, fmtDuration: String, linkSpeed: n => n ? `${n} Mb/s` : null,
    ago: t => `${t}s ago`, signalLevel: () => ({ word: 'Good', tone: 'ok' })
  };
  const cui = {
    section: (title, body) => E('section', {}, [title ? E('h3', {}, [title]) : '', body]),
    kv: rows => rows.filter(r => r[1] != null).map(([k, v]) => E('div', {}, [k, ': ', v])),
    note: t => E('p', {}, [t])
  };
  const source = fs.readFileSync(path.join(resources, 'view/cortex/devices.js'), 'utf8');
  const view = Function('view', 'ui', 'releases', 'dom', 'data', 'cui', 'chart', 'uci', 'set', 'vui', '_', 'L', 'E', 'window', 'document', source)(
    { extend: x => x }, ui, {}, { content: (el, c) => el.replaceChildren(...[c].flat(Infinity).filter(Boolean)) },
    data, cui, {}, {}, { canWrite: async () => true }, {}, s => s, L, E, window, document);
  const snap = await view.load();
  view.snap = snap;
  return { view, snap, kicked, getSnapshots: () => snapshots, getModal: () => modal };
}

test('devices.js enables Disconnect on CTL 2 AP, calls kickClient and refreshes view', async () => {
  const ap = {
    id: '02aabbccddee', mac: '02:AA:BB:CC:DD:EE', name: 'Office AP', address: '192.168.1.5', port: 22,
    source: 'native', online: true, manage: true, ctl: 2, radios: [], ports: [],
    clients: [{ mac: '02:11:22:33:44:55', name: 'Phone', ssid: 'Office', channel: 6, signal: -55 }]
  };
  const { view, kicked, getSnapshots, getModal } = await loadDevices({ withAp: true, writable: true, ap });
  let drawn = 0;
  const reopened = [];
  view.table = { selected: 'ap:' + ap.id };
  view.panel = { isOpen: true };
  view.draw = () => { drawn++; };
  view.open = (id, refresh) => { reopened.push([id, refresh]); };
  const beforeSnapshots = getSnapshots();

  const sections = view.apOverview({ id: 'ap:' + ap.id, ap, online: true, name: ap.name, ip: ap.address });
  const clientsSection = sections[2];
  const btn = [...clientsSection.querySelectorAll('button')].find(b => b.textContent === 'Disconnect');
  assert.ok(btn, 'Disconnect button missing on CTL 2 AP');
  assert.equal(btn.disabled, false);
  assert.equal(clientsSection.textContent.includes('Update device management'), false);

  btn.click();
  const modal = getModal();
  assert.ok(modal);
  assert.match(modal.getAttribute('data-title'), /Disconnect Phone/);
  const confirmBtn = [...modal.querySelectorAll('button')].find(b => b.textContent === 'Disconnect');
  confirmBtn.click();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(kicked, [['02:AA:BB:CC:DD:EE', '02:11:22:33:44:55']]);
  assert.equal(ap.clients.length, 0);
  assert.ok(drawn >= 1, 'devices table should refresh after client disconnect');
  assert.ok(reopened.some(([id, r]) => id === 'ap:' + ap.id && r === true), 'open AP panel should refresh after client disconnect');
  assert.equal(getSnapshots(), beforeSnapshots + 1);
});

test('devices.js disables Disconnect on CTL 1 AP with single user-facing prompt', async () => {
  const ap = {
    id: '02aabbccddee', mac: '02:AA:BB:CC:DD:EE', name: 'Legacy AP', address: '192.168.1.6', port: 22,
    source: 'native', online: true, manage: true, ctl: 1, radios: [], ports: [],
    clients: [{ mac: '02:11:22:33:44:55', name: 'Phone', ssid: 'Office', channel: 6, signal: -55 }]
  };
  const { view, kicked } = await loadDevices({ withAp: true, writable: true, ap });
  const sections = view.apOverview({ id: 'ap:' + ap.id, ap, online: true, name: ap.name, ip: ap.address });
  const clientsSection = sections[2];
  const btn = [...clientsSection.querySelectorAll('button')].find(b => b.textContent === 'Disconnect');
  assert.ok(btn, 'Disabled Disconnect button missing on CTL 1 AP');
  assert.equal(btn.disabled, true);
  assert.equal(btn.getAttribute('title'), null, 'must not duplicate prompt in button tooltip and paragraph');
  assert.match(clientsSection.textContent, /Update device management on this AP/);
  assert.doesNotMatch(clientsSection.textContent, /helper \(v2\)|Helper v2/i);
  btn.click();
  assert.deepEqual(kicked, []);
});

test('devices.js reviewDeploy waits settle, retries deployConfirm on recovery, and handles failure and CTL 1', async () => {
  const ap = { id: '02aabbccddee', mac: '02:AA:BB:CC:DD:EE', name: 'Mesh AP', address: '192.168.1.5', port: 22, source: 'native', online: true, manage: true, ctl: 2 };
  const order = [];
  const confirmCalls = [];
  let applyAt = 0;
  const ctx = await loadDevices({
    withAp: true, writable: true, ap,
    deployApply: async (_, groups, [mac]) => {
      order.push(mac);
      if (mac === 'second') return { results: [] };
      applyAt = Date.now();
      return { ok: true, results: [{ id: ap.id, mac: ap.mac, name: ap.name, ok: true, pending_confirm: true, deployment: 'A', ctl: 2, settle: 0.04, backup: 123 }] };
    },
    deployConfirm: async (mac, deployment) => {
      order.push(deployment);
      confirmCalls.push({ mac, elapsed: Date.now() - applyAt });
      if (confirmCalls.length === 1) return { ok: false, error: 'keep' };
      return { ok: true, confirmed: true };
    }
  });
  ctx.view.deployConfirmRetryMs = 15;
  ctx.view.deployConfirmWindowMs = 200;
  let reloaded = 0;
  ctx.view.reviewDeploy({ ap }, { plan: { definitions: [{}], targets: [{ ...ap, eligible: true, sections: [{}] }, { mac: 'second', eligible: true }] } }, [['wifi1'], [], [ap.mac]], () => { reloaded++; });
  const modal = ctx.getModal();
  const deployBtn = [...modal.querySelectorAll('button')].find(b => /Deploy/.test(b.textContent));
  deployBtn.click();
  await new Promise(r => setTimeout(r, 120));
  assert.equal(confirmCalls.length, 2);
  assert.deepEqual(order, [ap.mac, 'A', 'A', 'second']);
  assert.ok(confirmCalls[0].elapsed >= 30, `expected settle wait before first confirm, got ${confirmCalls[0].elapsed}ms`);
  assert.match(modal.textContent, /Applied and confirmed/);
  assert.equal(reloaded, 1);
  const closeBtn = [...modal.querySelectorAll('button')].find(b => b.textContent === 'Close');
  assert.ok(closeBtn && !closeBtn.disabled);

  // Unreachable AP reports rollback error after bounded retry window.
  let failCalls = 0;
  const ctxFail = await loadDevices({
    withAp: true, writable: true, ap,
    deployApply: async () => ({ ok: true, results: [{ id: ap.id, mac: ap.mac, name: ap.name, ok: true, pending_confirm: true, ctl: 2, settle: 0.01, backup: 123 }] }),
    deployConfirm: async () => { failCalls++; return { ok: false, error: 'keep' }; }
  });
  ctxFail.view.deployConfirmRetryMs = 15;
  ctxFail.view.deployConfirmWindowMs = 50;
  ctxFail.view.reviewDeploy({ ap }, { plan: { definitions: [{}], targets: [{ name: ap.name, address: ap.address, eligible: true, sections: [{}] }] } }, [['wifi1'], [], [ap.mac]], () => {});
  const failModal = ctxFail.getModal();
  [...failModal.querySelectorAll('button')].find(b => /Deploy/.test(b.textContent)).click();
  await new Promise(r => setTimeout(r, 100));
  assert.ok(failCalls >= 2, 'should retry deployConfirm over bounded window');
  assert.match(failModal.textContent, /roll back automatically/);

  // CTL 1 AP completes immediately without calling deployConfirm.
  let v1ConfirmCalls = 0;
  const ctxV1 = await loadDevices({
    withAp: true, writable: true, ap: { ...ap, ctl: 1 },
    deployApply: async () => ({ ok: true, results: [{ id: ap.id, mac: ap.mac, name: ap.name, ok: true, ctl: 1, backup: 123 }] }),
    deployConfirm: async () => { v1ConfirmCalls++; return { ok: true, confirmed: true }; }
  });
  ctxV1.view.reviewDeploy({ ap: { ...ap, ctl: 1 } }, { plan: { definitions: [{}], targets: [{ name: ap.name, address: ap.address, eligible: true, sections: [{}] }] } }, [['wifi1'], [], [ap.mac]], () => {});
  const v1Modal = ctxV1.getModal();
  [...v1Modal.querySelectorAll('button')].find(b => /Deploy/.test(b.textContent)).click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(v1ConfirmCalls, 0);
  assert.match(v1Modal.textContent, /Applied · backup saved/);
});

test('cortex/accesspoints.js declares deployConfirm with nobatch and wifiSave with isolate and 802.11k/v', () => {
  const specs = [];
  const src = fs.readFileSync(path.join(resources, 'cortex/accesspoints.js'), 'utf8');
  Function('baseclass', 'rpc', 'L', src)(
    { extend: x => x },
    { declare: spec => { specs.push(spec); return () => {}; } },
    { resolveDefault: p => p }
  );
  const confirmSpec = specs.find(s => s.object === 'easywrt.aps' && s.method === 'deploy_confirm');
  assert.ok(confirmSpec, 'deploy_confirm RPC spec missing');
  assert.equal(confirmSpec.nobatch, true);
  assert.equal(confirmSpec.reject, true);
  const saveSpec = specs.find(s => s.object === 'easywrt.aps' && s.method === 'wifi_save');
  assert.ok(saveSpec, 'wifi_save RPC spec missing');
  assert.deepEqual(saveSpec.params, ['id', 'name', 'ssid', 'encryption', 'key', 'network', 'bands', 'isolate', 'ieee80211k', 'bss_transition']);
});

test('devices.js definitionDialog saves and displays client isolation and 802.11k/v cleanly', async () => {
  const saved = [];
  const ap = { id: '02aabbccddee', mac: '02:AA:BB:CC:DD:EE', name: 'Office AP', address: '192.168.1.5', port: 22, source: 'native', online: true, manage: true, ctl: 2 };
  const ctx = await loadDevices({
    withAp: true, writable: true, ap,
    wifiSave: async (...args) => { saved.push(args); return { ok: true }; }
  });
  ctx.view.wifiDefs = [
    { id: 'wifi1', name: 'Office', ssid: 'Office', encryption: 'psk2', bands: ['2g', '5g'], network: 'lan', has_key: true },
    { id: 'wifi2', name: 'Guest', ssid: 'Guest', encryption: 'none', bands: ['2g'], network: 'guest', has_key: false, isolate: true, ieee80211k: true, bss_transition: true }
  ];
  ctx.view.groups = [];
  const nodes = ctx.view.apWifiView({ ap }, () => {});
  const text = nodes.map(n => n?.textContent || '').join(' ');
  assert.match(text, /Client isolation · 802\.11k\/v/);

  // New definition with both toggles checked sends true for isolate, ieee80211k, bss_transition.
  ctx.view.definitionDialog(null, () => {});
  let modal = ctx.getModal();
  assert.match(modal.textContent, /same band of this AP\. Other bands may still be reachable/);
  const inputs = [...modal.querySelectorAll('input')];
  inputs[0].value = 'Guest';
  inputs[1].value = 'Guest';
  inputs[2].value = 'password1';
  inputs[3].value = 'guest';
  const checks = inputs.filter(i => i.type === 'checkbox');
  assert.equal(checks.length, 5, 'expected 3 band checkboxes + isolate + 802.11k/v');
  assert.equal(checks[3].checked, false);
  assert.equal(checks[4].checked, false);
  checks[3].checked = true;
  checks[4].checked = true;
  [...modal.querySelectorAll('button')].find(b => b.textContent === 'Save definition').click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(saved[0].slice(7), [true, true, true]);

  // Editing an existing v2 definition pre-checks both toggles and allows clearing them.
  ctx.view.definitionDialog(ctx.view.wifiDefs[1], () => {});
  modal = ctx.getModal();
  const editChecks = [...modal.querySelectorAll('input[type="checkbox"]')];
  assert.equal(editChecks[3].checked, true);
  assert.equal(editChecks[4].checked, true);
  editChecks[3].checked = false;
  editChecks[4].checked = false;
  [...modal.querySelectorAll('button')].find(b => b.textContent === 'Save definition').click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(saved[1].slice(7), [false, false, false]);

  // Renaming a definition with asymmetric 802.11k / 802.11v preserves the original pair unless toggled.
  for (const [k, v] of [[true, false], [false, true]]) {
    const asym = { id: 'wifi3', name: 'Roam', ssid: 'Roam', encryption: 'none', bands: ['5g'], network: 'lan', has_key: false, isolate: false, ieee80211k: k, bss_transition: v };
    ctx.view.definitionDialog(asym, () => {});
    modal = ctx.getModal();
    const asymInputs = [...modal.querySelectorAll('input')];
    asymInputs[0].value = 'Roam Renamed';
    const asymChecks = asymInputs.filter(i => i.type === 'checkbox');
    assert.equal(asymChecks[4].checked, true);
    [...modal.querySelectorAll('button')].find(b => b.textContent === 'Save definition').click();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(saved.at(-1).slice(7), [false, k, v]);
  }

  // Toggling off and back on via change event explicitly enables both 802.11k and 802.11v.
  const asymToggle = { id: 'wifi4', name: 'Toggle', ssid: 'Toggle', encryption: 'none', bands: ['5g'], network: 'lan', has_key: false, isolate: false, ieee80211k: true, bss_transition: false };
  ctx.view.definitionDialog(asymToggle, () => {});
  modal = ctx.getModal();
  const toggleKv = [...modal.querySelectorAll('input[type="checkbox"]')][4];
  toggleKv.checked = false;
  toggleKv.dispatchEvent(new modal.ownerDocument.defaultView.Event('change'));
  toggleKv.checked = true;
  toggleKv.dispatchEvent(new modal.ownerDocument.defaultView.Event('change'));
  [...modal.querySelectorAll('button')].find(b => b.textContent === 'Save definition').click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(saved.at(-1).slice(7), [false, true, true]);
});

test('devices.js reviewDeploy shows Get command prompt for CTL 1 helper_upgrade and fetches command preserving permissions', async () => {
  const prepared = [];
  const ap = {
    id: '02aabbccddee', mac: '02:AA:BB:CC:DD:EE', name: 'Legacy AP', address: '192.168.1.6', port: 2222,
    source: 'native', online: true, manage: true, ctl: 1, chanai: true, upgrade: 'ready'
  };
  const ctx = await loadDevices({
    withAp: true, writable: true, ap,
    prepare: async (...args) => { prepared.push(args); return { command: 'upgrade-helper-cmd', paired: true }; }
  });
  ctx.view.reviewDeploy({ ap }, {
    plan: {
      definitions: [{ id: 'wifi2', isolate: true }],
      targets: [{ id: ap.id, mac: ap.mac, name: ap.name, address: ap.address, eligible: false, reason: 'helper_upgrade', ctl: 1, sections: [] }]
    }
  }, [['wifi2'], [], [ap.mac]], () => {});
  const modal = ctx.getModal();
  assert.match(modal.textContent, /Update device management on this AP/);
  assert.doesNotMatch(modal.textContent, /CTL 1|CTL 2|helper \(v2\)|Helper v2/i);
  const deployBtn = [...modal.querySelectorAll('button')].find(b => /^Deploy/.test(b.textContent));
  assert.equal(deployBtn.disabled, true);
  const getCmd = [...modal.querySelectorAll('button')].find(b => b.textContent === 'Get command');
  assert.ok(getCmd, 'Get command button missing for CTL 1 helper_upgrade target');
  getCmd.click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(prepared, [['02:AA:BB:CC:DD:EE', 'Legacy AP', '192.168.1.6', 2222, true, true, true]]);
  const cmdModal = ctx.getModal();
  assert.equal(cmdModal.getAttribute('data-title'), 'Update device management');
  assert.equal(cmdModal.querySelector('textarea').value, 'upgrade-helper-cmd');
});

test('devices.js reviewDeploy offers Get command when earlier CTL 2 helper rejects v2 Wi-Fi options', async () => {
  const prepared = [];
  const ap = {
    id: '02aabbccddee', mac: '02:AA:BB:CC:DD:EE', name: 'Office AP', address: '192.168.1.5', port: 22,
    source: 'native', online: true, manage: true, ctl: 2, chanai: false, upgrade: 'ready'
  };
  const ctx = await loadDevices({
    withAp: true, writable: true, ap,
    deployApply: async () => ({
      ok: false,
      results: [{ id: ap.id, mac: ap.mac, name: ap.name, ok: false, error: 'apply', backup: 123, helper_refresh: true }]
    }),
    prepare: async (...args) => { prepared.push(args); return { command: 'refresh-ctl2-cmd', paired: true }; }
  });
  ctx.view.reviewDeploy({ ap }, {
    plan: {
      definitions: [{ id: 'wifi2', isolate: true }],
      targets: [{ id: ap.id, mac: ap.mac, name: ap.name, address: ap.address, eligible: true, ctl: 2, sections: [{ section: 'ew_wifi2_2g', isolate: true }] }]
    }
  }, [['wifi2'], [], [ap.mac]], () => {});
  const modal = ctx.getModal();
  [...modal.querySelectorAll('button')].find(b => /Deploy/.test(b.textContent)).click();
  await new Promise(r => setTimeout(r, 20));
  assert.match(modal.textContent, /Earlier device management installs must be updated/);
  assert.doesNotMatch(modal.textContent, /CTL 2|helper \(v2\)|Helper v2/i);
  const getCmd = [...modal.querySelectorAll('button')].find(b => b.textContent === 'Get command');
  assert.ok(getCmd, 'Get command button missing on earlier CTL 2 apply failure');
  getCmd.click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(prepared, [['02:AA:BB:CC:DD:EE', 'Office AP', '192.168.1.5', 22, true, false, true]]);
  assert.equal(ctx.getModal().querySelector('textarea').value, 'refresh-ctl2-cmd');

  // Plain non-v2 apply failure does not show the v2 helper refresh prompt.
  const plainCtx = await loadDevices({
    withAp: true, writable: true, ap,
    deployApply: async () => ({
      ok: false,
      results: [{ id: ap.id, mac: ap.mac, name: ap.name, ok: false, error: 'apply', backup: 123 }]
    }),
    prepare: async () => ({ command: 'should-not-be-offered' })
  });
  plainCtx.view.reviewDeploy({ ap }, {
    plan: {
      definitions: [{ id: 'wifi1' }],
      targets: [{ id: ap.id, mac: ap.mac, name: ap.name, address: ap.address, eligible: true, ctl: 2, sections: [{ section: 'ew_wifi1_2g' }] }]
    }
  }, [['wifi1'], [], [ap.mac]], () => {});
  const plainModal = plainCtx.getModal();
  [...plainModal.querySelectorAll('button')].find(b => /Deploy/.test(b.textContent)).click();
  await new Promise(r => setTimeout(r, 20));
  assert.doesNotMatch(plainModal.textContent, /Earlier device management installs/);
  assert.equal([...plainModal.querySelectorAll('button')].find(b => b.textContent === 'Get command'), undefined);
});

test('devices.js has zero bleed when easywrt-multiap is absent', async () => {
  const { view, snap } = await loadDevices({ withAp: false });
  assert.equal(view.apRoute, false);
  assert.equal(view.manageAPs, false);
  assert.deepEqual(snap.aps, []);
});

async function loadClientsActions({ withAp = true, apWritable = true, ap = null, localClient = null } = {}) {
  const { window, document, E } = makeDom('https://router.test/admin/clients');
  const kicked = [];
  const localKicked = [];
  let modal = null;
  const apMod = withAp ? {
    snapshot: async () => ({ aps: ap ? [ap] : [], ready: true, inventory: true }),
    kickClient: async (apMac, clientMac) => { kicked.push([apMac, clientMac]); return { ok: true, kicked: true }; }
  } : null;
  const ui = {
    menu: { load: async () => ({ children: { admin: { children: {
      clients: { satisfied: true, readonly: false },
      ports: { satisfied: true },
      network: { children: { dhcp: { satisfied: true, readonly: false } } },
      settings: { children: {
        wifi: { satisfied: true },
        ...(withAp ? { accesspoints: { satisfied: true, readonly: !apWritable } } : {})
      } }
    } } } }) },
    showModal: (title, body) => { modal = E('div', { 'data-title': title }, body); },
    hideModal: () => { modal = null; },
    changes: { init: async () => {} }
  };
  const L = {
    url: s => '/' + s,
    toArray: v => Array.isArray(v) ? v : (v ? [v] : []),
    require: async (name) => name === 'cortex.accesspoints' ? apMod : null
  };
  const data = {
    apMacAddresses: ap => [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(m => String(m).toUpperCase()),
    onlineClients: (clients, aps) => { const infra = new Set(); for (const ap of aps || []) for (const m of [ ap && ap.mac, ...((ap && ap.mesh_macs) || []), ...(((ap && ap.ports) || []).map(p => p && p.mac)) ].filter(Boolean).map(x => String(x).toUpperCase())) infra.add(m); return (clients || []).filter(c => c && c.online && !infra.has(String((c && c.mac) || '').toUpperCase())); },
    CLASS_GROUP: {}, IP4: /^\d+\.\d+\.\d+\.\d+$/, HOSTNAME: /^[a-z0-9-]+$/i,
    useStyles: async () => {}, poll() {}, experience: () => 'Good',
    load: async () => ({ board: { hostname: 'Gateway' }, clients: localClient ? [localClient] : [] }),
    kick: async (ifname, mac) => { localKicked.push([ifname, mac]); }
  };
  const quickCalls = [];
  const cui = {
    section: (title, body) => E('section', {}, [title ? E('h3', {}, [title]) : '', body]),
    quick: (icon, label, fn, disabled, why) => {
      quickCalls.push({ label, fn, disabled, why });
      return E('button', { type: 'button', disabled: disabled ? '' : null, title: why || null, click: () => !disabled && fn() }, [label]);
    },
    danger: () => E('div')
  };
  const uci = { sections: () => [], save: async () => {} };
  const source = fs.readFileSync(path.join(resources, 'view/cortex/clients.js'), 'utf8');
  const view = Function('view', 'dom', 'uci', 'ui', 'data', 'cui', 'rpc', 'fs', 'chart', '_', 'L', 'E', 'window', 'document', source)(
    { extend: x => x }, { content: (el, c) => el.replaceChildren(...[c].flat(Infinity).filter(Boolean)) },
    uci, ui, data, cui, { declare: () => () => {} }, {}, {}, s => s, L, E, window, document);
  const snap = await view.load();
  view.snap = snap;
  return { view, snap, quickCalls, kicked, localKicked, getModal: () => modal };
}

test('clients.js enables remote Disconnect for CTL 2 AP clients and prompts helper v2 for CTL 1', async () => {
  const apV2 = {
    id: '02aabbccddee', mac: '02:AA:BB:CC:DD:EE', name: 'Office AP', online: true, manage: true, ctl: 2,
    clients: [{ mac: '02:11:22:33:44:55', name: 'Phone', ssid: 'Office', channel: 6, signal: -55 }]
  };
  let ctx = await loadClientsActions({ withAp: true, apWritable: true, ap: apV2 });
  ctx.view.actions(ctx.snap.clients[0]);
  assert.equal(ctx.quickCalls[0].disabled, false);
  assert.equal(ctx.quickCalls[0].why, null);
  ctx.quickCalls[0].fn();
  const confirmBtn = [...ctx.getModal().querySelectorAll('button')].find(b => b.textContent === 'Disconnect');
  confirmBtn.click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(ctx.kicked, [['02:AA:BB:CC:DD:EE', '02:11:22:33:44:55']]);

  const apV1 = { ...apV2, ctl: 1 };
  ctx = await loadClientsActions({ withAp: true, apWritable: true, ap: apV1 });
  ctx.view.actions(ctx.snap.clients[0]);
  assert.equal(ctx.quickCalls[0].disabled, true);
  assert.match(ctx.quickCalls[0].why, /Update device management on this AP/);
  assert.doesNotMatch(ctx.quickCalls[0].why, /helper \(v2\)|Helper v2/i);
});

test('clients.js keeps local Disconnect working with zero AP bleed when easywrt-multiap is absent', async () => {
  const local = {
    mac: '02:22:33:44:55:66', display: 'Laptop', online: true,
    wireless: { iface: { ifname: 'wlan0', ssid: 'Home' }, sta: {} }
  };
  const ctx = await loadClientsActions({ withAp: false, localClient: local });
  ctx.view.actions(ctx.snap.clients[0]);
  assert.equal(ctx.quickCalls[0].disabled, false);
  ctx.quickCalls[0].fn();
  const confirmBtn = [...ctx.getModal().querySelectorAll('button')].find(b => b.textContent === 'Disconnect');
  confirmBtn.click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(ctx.localKicked, [['wlan0', '02:22:33:44:55:66']]);
  assert.deepEqual(ctx.kicked, []);
});

test('set/accesspoints.js prompts helper v2 upgrade only for CTL 1 managed APs', () => {
  const source = fs.readFileSync(path.join(resources, 'view/cortex/set/accesspoints.js'), 'utf8');
  const runManage = (ap) => {
    let modal;
    const E = (tag, attrs = {}, children = []) => ({ tag, value: '', checked: false, ...attrs, style: {}, children });
    const set = { links: () => [], box: () => [], status: (_, t) => t,
      table: (cols, rows) => rows.map(row => cols.map(([, render]) => render(row))) };
    const ui = { showModal: (_, body) => { modal = body; }, hideModal: () => { modal = null; } };
    const snap = { inventory: true, ready: true, aps: [ap], candidates: [] };
    const view = Function('view', 'ui', 'dom', 'set', 'accesspoints', 'E', '_', 'L', source)(
      { extend: v => v }, ui, { content: (n, c) => { n.children = c; } }, set, { snapshot: async () => snap }, E, s => s, { url: s => s });
    const page = view.render([null, snap]);
    const walk = n => Array.isArray(n) ? n.flatMap(walk) : [n, ...(n?.children ? walk(n.children) : [])];
    walk(page).find(n => n?.tag === 'button' && n.children?.[0] === 'Manage').click();
    return JSON.stringify(modal);
  };
  const base = { mac: '02:11:22:33:44:55', name: 'Office', address: '192.168.1.2', source: 'native', online: true, manage: true };
  assert.match(runManage({ ...base, ctl: 1 }), /Update device management on this AP/);
  assert.doesNotMatch(runManage({ ...base, ctl: 1 }), /helper \(v2\)|Helper v2/i);
  assert.doesNotMatch(runManage({ ...base, ctl: 2 }), /Update device management on this AP/);
});
