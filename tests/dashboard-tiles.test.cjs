const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM} = require('jsdom');
const root = path.join(__dirname, '../overlay/www/luci-static/resources/cortex');
const {window} = new JSDOM('<!doctype html><body></body>');
const {document} = window;
function tag(name, attrs, children=[], ns) {
  const el = ns ? document.createElementNS(ns, name) : document.createElement(name);
  for (const [k,v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  el.append(...children);
  return el;
}
const env = {baseclass: {extend: x=>x}, E:tag, L:{url: x=>x}, _:x=>x,
  data:{BAND:{},svgEl: (name,attrs) => tag(name,attrs,[],'http://www.w3.org/2000/svg')}, cui:{icon: () => tag('svg')}};
function load(name) {
  return new Function(...Object.keys(env), `String.prototype.format ||= function (n) { return this.replace(/%[sd]/, n); };\n` + fs.readFileSync(path.join(root,name+'.js'),'utf8'))(...Object.values(env));
}
env.marks = load('marks');
env.brands = load('brands');
env.recognition = load('recognition');
const widgets = load('dashw');
test('dashboard uses local artwork and actual DNS queries rather than invented device counts', () => {
  const apps = ['Google','GitHub','Microsoft','ChatGPT','YouTube','WhatsApp','Apple'].map((name,i)=>({name,queries:i+1}));
  const card = widgets.topCard({snap:{},activity:{available:true,apps}}, ['apps'], [], widgets.names());
  const tiles = [...card.querySelectorAll('.u-tile-i')];
  assert.equal(tiles.length,7);
  tiles.forEach((tile,i) => {
    assert.ok(tile.querySelector('.ew-mark'));
    assert.equal(tile.querySelector('.u-tile-l').textContent, apps[i].name);
    assert.equal(tile.querySelector('.u-tile-stat').textContent, i ? `${i+1} queries` : '1 query');
    assert.equal(tile.getAttribute('href'),'admin/settings/activity#apps');
    if (tile.querySelector('img')) assert.match(tile.querySelector('img').src,/^data:image\//);
  });
  assert.equal(tiles[0].querySelectorAll('svg path').length,4);
  assert.equal(tiles[4].querySelector('.ew-mark').style.background,'rgb(255, 0, 0)');
});
