const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const root = `${__dirname}/../overlay/www/luci-static/resources`;
const code = fs.readFileSync(root + '/view/cortex/dashboard.js', 'utf8');

function dashboard(facing) {
  const mod = Function('view', 'rpc', 'dom', '_', code)(
    { extend: obj => obj }, { declare: () => () => {} }, { content() {} }, s => s);
  return Object.assign(mod, { last: {}, samples: [], tail: [], testing: true,
    dev: { name: 'uplink', facing }, drawChart() {}, rate2: r => r });
}

test('live counters track elapsed time, direction and counter resets', () => {
  for (const facing of [false, true]) {
    const d = dashboard(facing);
    const sample = (time, rx, tx) => d.count('uplink', time, rx, tx, time, d.dev);
    sample(1000, 100, 20);
    assert.equal(d.samples.length, 0);
    sample(1500, 200, 30);
    assert.deepEqual(d.live, facing ? [160, 1600] : [1600, 160]);
    assert.deepEqual(d.tail, d.samples);
    sample(1500, 220, 35);
    sample(2000, 0, 0);
    assert.equal(d.samples.length, 1);
    sample(30000, 300, 100);
    assert.equal(d.samples.length, 1);
    assert.equal(d.tail.length, 2);
  }
});

test('Cortex views compile and every local module import resolves', () => {
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
  for (const path of walk(root).filter(p => p.endsWith('.js'))) {
    const source = fs.readFileSync(path, 'utf8');
    assert.doesNotThrow(() => Function(source), path);
    for (const [, name] of source.matchAll(/'require cortex\.(\w+)/g))
      assert.ok(fs.existsSync(`${root}/cortex/${name}.js`), `${path} imports ${name}`);
  }
});
