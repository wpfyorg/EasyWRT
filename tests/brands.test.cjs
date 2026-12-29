const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const source = name => fs.readFileSync(path.join(root, 'overlay/www/luci-static/resources/cortex', name + '.js'), 'utf8');
const baseclass = { extend: instance => instance };
const marks = new Function('baseclass', source('marks'))(baseclass);
const node = (tag, attrs) => ({ tag, attrs, children: [], appendChild(child) { this.children.push(child); } });
const brands = new Function('baseclass', 'marks', 'data', 'E', source('brands'))(baseclass, marks, { svgEl: node }, node);
const icons = require('../catalog/brand-icons.json');

test('all bundled marks and new logos resolve locally and round-trip', () => {
  const names = new Set();
  for (const key of [...Object.keys(marks.brands), ...Object.keys(icons)]) {
    const name = brands.match(key);
    assert.ok(name, key);
    assert.equal(brands.match(name), name);
    names.add(name);
    const logo = brands.mark(name, 19);
    assert.notEqual(logo, brands.mark(name));
    assert.equal(logo.attrs.width, 19);
    if (logo.tag === 'img') {
      const src = logo.attrs.src;
      assert.match(src, /^\/luci-static\/easywrt\/marks\/[0-9a-f]{12}\.png$/);
      assert.ok(fs.existsSync(path.join(root, 'overlay/www', src)), src);
      assert.equal(logo.attrs.loading, 'lazy');
      assert.equal(logo.attrs.decoding, 'async');
      assert.equal(typeof logo.onerror, 'function');
    }
    else {
      assert.equal(logo.tag, 'svg');
      assert.equal(logo.children.length, key === 'google' ? 4 : 1);
      for (const child of logo.children) assert.match(child.attrs.d, /^[Mm]/);
    }
    if (icons[key]) {
      assert.match(icons[key].source, /^https?:\/\//);
      assert.equal(logo.children[0].attrs.d, icons[key].path);
    }
  }
  assert.equal(names.size, Object.keys(marks.brands).length + Object.keys(icons).length);
  assert.ok(names.size >= 200);
});

test('aliases, separators, and whole words distinguish products from unrelated hosts', () => {
  for (const [text, name] of [
    ['TP_Link Technologies Co.', 'TP-Link'], ['Pixel8Pro', 'Google'], ['ASUSTeK Computer Inc.', 'ASUS'],
    ['UniFi-AP', 'Ubiquiti'], ['Hewlett-Packard', 'HP'], ['Cisco Systems, Inc.', 'Cisco'],
    ['Intel Corporation', 'Intel'], ['pi-hole.local', 'Pi-hole'], ['desk-ThinkPad', 'Lenovo'],
    ['Skoda', 'ŠKODA'], ['fortigate-60F', 'Fortinet'], ['living_room-ps5', 'PlayStation']
  ]) assert.equal(brands.match(text), name, text);
  for (const label of [null, false, {}, '', 'private', 'printer', 'spring', 'whp', 'appleton', 'incredible', '__proto__']) {
    assert.equal(brands.match(label), null);
    assert.equal(brands.mark(label), null);
  }
});

test('brand module is reproducible offline', () => {
  execFileSync('python3', ['catalog/brands.py', '--check'], { cwd: root });
});
