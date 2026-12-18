const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { JSDOM } = require('jsdom');
const code = readFileSync(`${__dirname}/../overlay/www/luci-static/resources/view/easywrt.js`, 'utf8');

test('dashboard refreshes, treats SSIDs as text, handles inaccessible radios and RPC loss', async () => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  const { document } = window;
  window.String.prototype.format = function (...args) {
    return this.replace(/%(?:\.1)?[dstf]/g, () => args.shift());
  };
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    el.append(...[children].flat());
    return el;
  }
  const data = {
    board: { hostname: 'lab', model: 'JIDU6J01', release: { description: 'OpenWrt' } },
    info: { uptime: 600, load: [65536, 0, 0], memory: { total: 200, available: 70 } },
    dump: { interface: [{ interface: 'wan', up: true, 'ipv4-address': [{ address: '192.0.2.1', mask: 24 }] }] },
    getWirelessDevices: { radio0: { up: true, interfaces: [{ config: { ssid: '<img src=x>' } }] } }
  };
  let refresh;
  const view = window.Function('view', 'rpc', 'poll', 'E', 'L', '_', code)(
    { extend: obj => obj },
    { declare: ({ method }) => async () => { if (!data[method]) throw Error('denied'); return data[method]; } },
    { add(fn, interval) { refresh = fn; assert.equal(interval, 5); } }, E,
    { media: name => '/luci-static/easywrt/' + name, resolveDefault: (p, d) => p.catch(() => d) }, s => s);
  const page = view.render();
  await refresh();
  for (const text of ['JIDU6J01', '65%', '192.0.2.1/24', '<img src=x>']) assert.ok(page.textContent.includes(text));
  assert.equal(page.querySelector('img'), null);
  delete data.getWirelessDevices;
  await refresh();
  assert.match(page.textContent, /Wi-FiUnavailable/);
  assert.match(page.textContent, /JIDU6J01/);
  delete data.info;
  await refresh();
  assert.match(page.textContent, /System status unavailable/);
  assert.doesNotMatch(page.textContent, /65%/);
});
