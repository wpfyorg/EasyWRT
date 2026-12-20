const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const code = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/cortex/releases.js'), 'utf8');
const api = new Function('baseclass',code)({extend: x => x});
const sha = 'a'.repeat(64);
const sums = `${sha}  luci-theme-easywrt-1.1.0-r10.apk\n${sha}  luci-theme-easywrt_1.1.0-r10_all.ipk\n`;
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
