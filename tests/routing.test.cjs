const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

function load(file, sections = {}, deps = {}) {
  const { window } = new JSDOM('');
  window.String.prototype.format = function (value) { return this.replace('%s', value); };
  const base = { extend: x => x };
  const env = {view:base, baseclass:base, _:s=>s, fw:{PROTO:[]}, rpc:{declare:()=>{}},
    set:{VPN_PROTO:/wireguard/}, uci:{sections:(_,type)=>sections[type] || []},
    data:{netLabel:n=>n, splitList:v=>v?[v]:[], isMainTable:t=>t == null || ['main','254'].includes(String(t))}, ...deps};
  return window.Function(...Object.keys(env),fs.readFileSync('overlay/www/luci-static/resources/'+file+'.js','utf8'))(...Object.values(env));
}

test('policy rules retain priority, family, direction and prohibit actions', () => {
  const p = load('view/cortex/set/policytable', {rule:[{priority:'991', action:'prohibit', in:'lan'},
    {priority:'990', lookup:'20', in:'iot'}, {priority:'989', lookup:'254'}], rule6:[{action:'blackhole',disabled:'1'}]});
  p.m = {policies:()=>[],zones:()=>[]};
  const rows = p.rows();
  assert.deepEqual(Array.from(rows,r=>r.action),['Main table','Table 20','Prohibit','blackhole']);
  assert.equal(rows[1].iface,'From iot');
  assert.equal(rows[3].sub,'IPv6 rule');
  assert.equal(rows[3].enabled,false);
});

test('a VPN default does not make a main-table static route look installed', () => {
  const r = load('view/cortex/set/routing',{route:[{'.name':'home',target:'0.0.0.0/0',gateway:'192.0.2.2'}]});
  r.ifaces = [{interface:'vpn',device:'vpn',proto:'wireguard'}];
  r.live = r.parse('default dev vpn table 20 proto static\ndefault via 192.0.2.1 dev wan metric 0',false);
  const rows = r.rows();
  assert.equal(rows[0].table,'20');
  assert.equal(rows[0].type,'vpn');
  assert.equal(rows[0].pbr,true);
  assert.equal(rows[1].type,'gateway');
  assert.equal(rows[1].table,'Main');
  assert.equal(rows[2].installed,false);
});

test('WAN edits stage only an explicitly changed route metric', () => {
  const writes=[];
  const f = load('cortex/wanform',{}, {wan:{save(){}},uci:{get:()=> '4'},set:{put:(...args)=>writes.push(args)}});
  f.saveExtras=()=>{};
  for (const metric of [undefined,'4','0','']) f.save('usb0',{metric},[],{});
  assert.deepEqual(writes,[['network','usb0','metric','0'],['network','usb0','metric',null]]);
});
