const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const code = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/cortex/releases.js'), 'utf8');
const api = new Function('baseclass',code)({extend: x => x});
const sha = 'a'.repeat(64);
const sums = `${sha}  luci-theme-easywrt-1.1.0-r10.apk\n${sha}  luci-theme-easywrt_1.1.0-r10_all.ipk\n`;
test('only newer same-series OpenWrt releases with a matching sysupgrade image are offered', async () => {
  const requests = [];
  const target = 'mediatek/filogic', board = 'vendor,ap';
  const fetch = async (url, options) => {
    requests.push(url);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    const body = url.endsWith('.versions.json') ? {stable_version:'25.12.10',oldstable_version:'24.10.8'} : {
      version_number: url.split('/')[4], target, profiles: {
        router: { supported_devices: [board], images: [{type: 'sysupgrade'}] },
        bad: { supported_devices: ['factory'], images: [{type: 'factory'}] }
      }
    };
    return {ok: !url.includes('/missing/'), arrayBuffer: () => Buffer.from(JSON.stringify(body))};
  };
  const api = new Function('baseclass','fetch',code)({extend: x => x}, fetch);
  const devices = ['25.12.9', '24.10.1', '23.05.1', '25.12.10', '25.12.11', 'SNAPSHOT', '25.12.0-rc1']
    .map((current,id) => ({ current, id, board, target }));
  const {updates, failed} = await api.openwrt([...devices, {...devices[0],id:7,board:'factory'},
    {...devices[0],id:8,board:'unknown'}, {...devices[0],id:9,target:'../other'}, {...devices[0],id:10,target:'missing/generic'}]);
  assert.deepEqual([...updates.keys()].sort(), [0,1]);
  assert.equal(updates.get(0).latest, '25.12.10');
  assert.equal(updates.get(1).latest, '24.10.8');
  assert.equal(failed, true);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(url => url.startsWith('https://downloads.openwrt.org/') && !url.includes(board)));
});
test('read installed package versions from both native package manager formats', () => {
  assert.equal(api.installed('[{"name":"luci-theme-easywrt","version":"1.1.0-r4"}]'), '1.1.0-r4');
  assert.equal(api.installed('Package: unrelated\nVersion: 9\n\nPackage: luci-theme-easywrt\nVersion: 1.1.0-r2\n'), '1.1.0-r2');
});
test('only a newer project package with a single unambiguous digest can be offered', () => {
  assert.equal(api.release(sums,true,'1.1.0-r9').newer, true);
  assert.equal(api.release(sums,false,'1.1.0-r11').newer, false);
  assert.equal(api.release(sums,false,'1.1.0-r10').newer, false);
  assert.equal(api.release(sums,false,'1.0.0-r4').url, 'https://raw.githubusercontent.com/wpfyorg/EasyWRT/v1.1.0-r10/packages/luci-theme-easywrt_1.1.0-r10_all.ipk');
  for (const bad of [sums+sums, sums.replace(sha,'invalid'), sums.replace('-1.1.0','-../1.1.0')]) assert.throws(() => api.release(bad,true,'1.1.0-r4'));
  assert.throws(() => api.release(sums,true,'unknown'));
});
