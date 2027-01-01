// NODE_PATH=.work/tests/node_modules node --test tests/history-optional.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const resources = path.join(__dirname, '../overlay/www/luci-static/resources');

function makeDom() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://router.test/admin/dashboard' });
  const { window } = dom;
  const { document } = window;
  window.matchMedia = () => ({ matches: true, addEventListener() {} });
  window.requestAnimationFrame = () => 0;
  function E(tag, attrs, children = []) {
    const el = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (typeof val === 'function') el.addEventListener(key, val);
      else if (val != null && val !== false) el.setAttribute(key, val);
    }
    el.append(...[children].flat(Infinity).filter(x => x != null && x !== false));
    return el;
  }
  return { window, document, E };
}

function loadModule(sourceOrFile, env) {
  const source = sourceOrFile.startsWith('//') || sourceOrFile.includes('\n')
    ? sourceOrFile
    : fs.readFileSync(sourceOrFile, 'utf8');
  return Function(...Object.keys(env), source)(...Object.values(env));
}

function makeHistory({ execResult = { code: 0, stdout: '' }, execReject = false } = {}) {
  const calls = { exec: [] };
  const data = {
    exec: async (cmd, args) => {
      calls.exec.push([cmd, args]);
      if (execReject) throw new Error('rpc failed');
      return execResult;
    }
  };
  const env = {
    baseclass: { extend: (o) => o },
    data,
    L: { resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback) }
  };
  const mod = loadModule(path.join(resources, 'cortex/history.js'), env);
  return { mod, calls, env };
}

function makeChart(options = {}) {
  const { historyPresent = false, historyMod = null, source = null } = options;
  const { window, document, E } = makeDom();
  const calls = { required: [], exec: 0 };
  const data = {
    store: () => null,
    TIMEOFDAY: {}, DATETIME: {},
    svgEl: (name, attrs) => {
      const el = document.createElementNS('http://www.w3.org/2000/svg', name);
      for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
      return el;
    },
    exec: async () => { calls.exec++; return null; }
  };
  const L = {
    require(name) {
      calls.required.push(name);
      if (name !== 'cortex.history') return Promise.reject(new Error(`missing ${name}`));
      if (historyPresent) return Promise.resolve(historyMod);
      return Promise.reject(new Error(`HTTP error 404 while loading class file "${name}"`));
    },
    resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
    url: (s) => '/' + s,
    toArray: (v) => v ?? []
  };
  const baseclass = {
    extend(o) {
      if (!o.__init__) return o;
      function C(...args) { if (this.__init__) this.__init__(...args); }
      Object.assign(C, o);
      Object.assign(C.prototype, o);
      return C;
    }
  };
  const env = {
    baseclass,
    dom: { content: (el, children) => el.replaceChildren(...[children].flat(Infinity).filter(x => x != null && x !== false)) },
    poll: { add() {}, remove() {} },
    data, E, _: (s) => s, window, document, Intl,
    L: Object.prototype.hasOwnProperty.call(options, 'LOverride') ? options.LOverride : L
  };
  const chart = loadModule(source || path.join(resources, 'cortex/chart.js'), env);
  return { chart, calls, env };
}

test('chart has no top-level history import or rrdtool fetch of its own', () => {
  const chartSource = fs.readFileSync(path.join(resources, 'cortex/chart.js'), 'utf8');
  const historySource = fs.readFileSync(path.join(resources, 'cortex/history.js'), 'utf8');
  assert.doesNotMatch(chartSource, /^'require cortex\.history\b/m);
  assert.doesNotMatch(chartSource, /\/usr\/bin\/rrdtool/);
  assert.doesNotMatch(chartSource, /data\.exec/);
  assert.match(chartSource, /L\.require\('cortex\.history'\)/);
  assert.match(historySource, /\/usr\/bin\/rrdtool/);
  assert.match(historySource, /rrd\(file, range, consolidation = 'AVERAGE'\)/);
});

test('chart.rrd resolves null and makes no rrdtool calls without cortex.history', async () => {
  const { chart, calls } = makeChart({ historyPresent: false });
  assert.equal(await chart.rrd('/tmp/rrd/r/if_octets.rrd', '1h'), null);
  assert.deepEqual(calls.required, ['cortex.history']);
  assert.equal(calls.exec, 0);

  for (const L of [null, undefined]) {
    const ctx = makeChart({ historyPresent: false, LOverride: L });
    assert.equal(await ctx.chart.rrd('/tmp/rrd/r/if_octets.rrd', '1d'), null);
    assert.equal(ctx.calls.exec, 0);
  }

  const ctx = makeChart({ historyPresent: false });
  ctx.env.L.require = () => { throw new Error('loader failed'); };
  assert.equal(await ctx.chart.rrd('/tmp/rrd/r/if_octets.rrd', '1d'), null);
  assert.equal(ctx.calls.exec, 0);

  const malformed = makeChart({ historyPresent: true, historyMod: { rrd: 'nope' } });
  assert.equal(await malformed.chart.rrd('/tmp/rrd/r/if_octets.rrd', '1w'), null);
  assert.equal(malformed.calls.exec, 0);
});

test('chart drawing works when history.js is physically absent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easywrt-history-'));
  try {
    const copy = path.join(dir, 'resources');
    fs.cpSync(resources, copy, { recursive: true });
    fs.rmSync(path.join(copy, 'cortex/history.js'), { force: true });
    assert.equal(fs.existsSync(path.join(copy, 'cortex/history.js')), false);

    const source = fs.readFileSync(path.join(copy, 'cortex/chart.js'), 'utf8');
    const { chart, calls } = makeChart({ historyPresent: false, source });
    const c = chart.create({ series: [{ label: 'Down', cls: 'down' }], fmt: (v) => String(v), height: 120 });
    c.update({ times: [ 0, 1000, 2000 ], values: [[ 1, 2, 3 ]], labels: [] });
    assert.ok(c.node.querySelector('svg'));
    assert.ok(c.node.querySelectorAll('path.u-line').length >= 1);
    assert.equal(await chart.rrd('/tmp/rrd/r/if_octets.rrd', '1h'), null);
    assert.equal(calls.exec, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live scale rounds in the shown unit and falls only after the hold', () => {
  const { chart } = makeChart();
  /* rates are bit/s: 1 KB/s is 8000 bit/s */
  assert.equal(chart.unitTop(0, 4, 250000 * 8, 8000), 400000 * 8);
  assert.equal(chart.unitTop(75000 * 8, 4, 250000 * 8, 8000), 400000 * 8);
  assert.equal(chart.unitTop(20000000 * 8, 4, 250000 * 8, 8000), 20000000 * 8);
  assert.equal(chart.unitTop(20400000 * 8, 4, 250000 * 8, 8000), 40000000 * 8);
  let s = chart.holdTop(null, 20000000 * 8, 0);
  s = chart.holdTop(s, 10000000 * 8, 1000);
  assert.equal(s.top, 20000000 * 8);
  s = chart.holdTop(s, 10000000 * 8, 30999);
  assert.equal(s.top, 20000000 * 8);
  s = chart.holdTop(s, 10000000 * 8, 31000);
  assert.equal(s.top, 10000000 * 8);
  s = chart.holdTop(s, 40000000 * 8, 32000);
  assert.equal(s.top, 40000000 * 8);
});

test('live chart keeps gaps and the monotone curve never overshoots', () => {
  const { chart } = makeChart();
  const pts = [ [ 0, 0 ], [ 10, 50 ], [ 20, 20 ], [ 30, 20 ], [ 40, 10 ], [ 50, 0 ] ];
  const d = chart.smooth(pts);
  const seg = [...d.matchAll(/C([\d.-]+),([\d.-]+),([\d.-]+),([\d.-]+),([\d.-]+),([\d.-]+)/g)];
  assert.equal(seg.length, pts.length - 1);
  seg.forEach((m, j) => {
    const [ y0, y1 ] = [ pts[j][1], pts[j + 1][1] ];
    const [ , , c1y, , c2y, , ey ] = m;
    for (let t = 0; t <= 1; t += 0.05) {
      const y = (1 - t) ** 3 * y0 + 3 * (1 - t) ** 2 * t * +c1y + 3 * (1 - t) * t ** 2 * +c2y + t ** 3 * +ey;
      assert.ok(y >= Math.min(y0, y1) - 1e-6 && y <= Math.max(y0, y1) + 1e-6, `overshoot at segment ${j}, t=${t}: ${y}`);
    }
  });
  const c = chart.create({ series: [ { label: 'Down', cls: 'down' } ], fmt: String, height: 120 });
  c.update({ times: [ 0, 1000, 2000 ], values: [ [ 1, null, 3 ] ], labels: [], gaps: true });
  assert.equal(c.node.querySelectorAll('path.u-line').length, 2);
  c.update({ times: [ 0, 1000, 2000 ], values: [ [ 1, null, 3 ] ], labels: [] });
  assert.equal(c.node.querySelectorAll('path.u-line').length, 1);
  c.update({ times: [ 0, 1000, 2000 ], values: [ [ 1000000000, null, 1000000000 ] ], labels: [] });
  assert.equal(c.yax.firstChild.textContent, String(chart.scaleTop(1000000000, 4, 1)));
  const lc = chart.create({ series: [ { label: 'Down', cls: 'down' } ], curve: 'linear', fmt: String, height: 120 });
  lc.update({ times: [ 0, 1000, 2000 ], values: [ [ 1, 2, 3 ] ], plot: [ [ 1, 2, 3 ] ], scale: { min: 2000000, unit: 8000 }, labels: [] });
  assert.ok(lc.svg.querySelector('path.u-line').getAttribute('d').includes('C'));
  lc.update({ times: [ 0, 1000, 2000 ], values: [ [ 1, 2, 3 ] ], labels: [] });
  assert.ok(!lc.svg.querySelector('path.u-line').getAttribute('d').includes('C'));
});

test('history.rrd fetches, parses null samples and returns null on failure', async () => {
  const ok = makeHistory({ execResult: { code: 0, stdout: '1700000000: 10 20\n1700000300: nan 30\n' } });
  const parsed = await ok.mod.rrd('/tmp/rrd/r/if_octets.rrd', '1d', 'MAX');
  assert.deepEqual(parsed, {
    times: [ 1700000000000, 1700000300000 ],
    cols: [[ 10, null ], [ 20, 30 ]]
  });
  assert.deepEqual(ok.calls.exec, [
    ['/usr/bin/rrdtool', ['fetch', '/tmp/rrd/r/if_octets.rrd', 'MAX', '-s', '-1d', '-r', '300']]
  ]);

  const avg = makeHistory({ execResult: { code: 0, stdout: '1700000000: 1 2\n' } });
  await avg.mod.rrd('/tmp/rrd/r/if_octets.rrd', '1h');
  assert.deepEqual(avg.calls.exec[0][1], ['fetch', '/tmp/rrd/r/if_octets.rrd', 'AVERAGE', '-s', '-1h', '-r', '60']);

  const failed = makeHistory({ execResult: { code: 1, stdout: '' } });
  assert.equal(await failed.mod.rrd('/tmp/rrd/r/if_octets.rrd', '1w'), null);

  const rejected = makeHistory({ execReject: true });
  assert.equal(await rejected.mod.rrd('/tmp/rrd/r/if_octets.rrd', '1m'), null);

  const badRange = makeHistory({ execResult: { code: 0, stdout: '' } });
  assert.equal(await badRange.mod.rrd('/tmp/rrd/r/if_octets.rrd', 'bogus'), null);
  assert.deepEqual(badRange.calls.exec, []);
});

test('chart.rrd delegates to present history.js with range and consolidation', async () => {
  const history = makeHistory({ execResult: { code: 0, stdout: '1700000000: 5 6\n' } });
  const { chart, calls } = makeChart({ historyPresent: true, historyMod: history.mod });
  const parsed = await chart.rrd('/tmp/rrd/r/if_octets.rrd', '1w', 'MAX');
  assert.deepEqual(parsed, { times: [ 1700000000000 ], cols: [[ 5 ], [ 6 ]] });
  assert.deepEqual(calls.required, ['cortex.history']);
  assert.equal(calls.exec, 0, 'chart itself never executes rrdtool');
  assert.deepEqual(history.calls.exec, [
    ['/usr/bin/rrdtool', ['fetch', '/tmp/rrd/r/if_octets.rrd', 'MAX', '-s', '-1w', '-r', '2100']]
  ]);

  history.calls.exec.length = 0;
  await chart.rrd('/tmp/rrd/r/if_octets.rrd', '1m');
  assert.deepEqual(history.calls.exec[0][1], ['fetch', '/tmp/rrd/r/if_octets.rrd', 'AVERAGE', '-s', '-30d', '-r', '2100']);
});
