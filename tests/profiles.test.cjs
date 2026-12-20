'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../overlay/www/luci-static/resources/view/cortex/set/profiles.js'), 'utf8');
function fixture() {
	const rows = [], writes = [];
	const add = (c,t,id,opts={}) => {
		const row = { '.name':id, '.type':t, ...opts };
		rows.push([c,row]); return row;
	};
	const uci = {
		sections: (c,t) => rows.filter(([k,s]) => k === c && s['.type'] === t).map(x => x[1]),
		get(c,id,opt) { const s = rows.find(([k,s]) => k === c && s['.name'] === id)?.[1]; return opt ? s?.[opt] : s; },
		add(c,t,id) { writes.push([c,t,id]); return id; },
		set(...args) { writes.push(args); }, unset(...args) { writes.push(args); },
		save() { writes.push('save'); return Promise.resolve(); }
	};
	const api = new Function('uci','ui','_',source.split('return view.extend')[0] + 'return {plan,stage,networks};')(uci, {changes:{init(){writes.push('review');}}}, s=>s);
	return {...api,add,writes};
}
test('resolver prerequisites, split DNS protection, explicit staging and reverse', async () => {
	const {plan,stage,add,writes} = fixture();
	assert.deepEqual(plan({}), []);
	const d = add('dhcp','dnsmasq','main');
	const dns = {dns:'dnsproxy'};
	assert.throws(()=>plan(dns), /adblock-fast/);
	add('adblock-fast','adblock-fast','config',{dns:'dnsmasq.servers'});
	add('adblock-fast','file_url','list',{enabled:'1',action:'block',url:'https://example.org'});
	add('dnsproxy','dnsproxy','global',{enabled:'1',listen_port:['5354'],listen_addr:['127.0.0.1']});
	const servers = add('dnsproxy','dnsproxy','servers',{upstream:['127.0.0.1:53']});
	assert.throws(()=>plan(dns), /dnsproxy/);
	servers.upstream = ['https://example.org/dns-query'];
	d.server = ['/local/10.0.0.1'];
	assert.throws(()=>plan(dns), /split/);
	delete d.server;
	const edits = plan(dns);
	assert.deepEqual(writes, []);
	await stage(edits);
	assert.deepEqual(writes.slice(-3), [['dhcp','main','server',['127.0.0.1#5354']], 'save','review']);
	d.server = ['127.0.0.1#5354']; d.noresolv = '1';
	assert.deepEqual(plan({dns:'plain'}).at(-1).delta, [['noresolv','0'],['server',undefined]]);
});
test('standalone adblock-fast stages only filtering and rejects a missing source', () => {
	const {add,plan,writes} = fixture();
	add('dhcp','dnsmasq','main');
	add('adblock-fast','adblock-fast','config',{dns:'dnsmasq.servers',enabled:'0'});
	assert.throws(() => plan({dns:'adblock-fast'}));
	add('adblock-fast','file_url','list',{enabled:'1',action:'block',url:'https://example.org/hosts'});
	const edits = plan({dns:'adblock-fast'});
	assert.deepEqual(edits.map(e => e.config), ['adblock-fast']);
	assert.equal(Object.fromEntries(edits[0].delta).enabled, '1');
	assert.deepEqual(writes, []);
});
test('requires compatible distinct bands and scopes k/v to matching APs', () => {
	const {plan,networks,add} = fixture();
	add('usteer','usteer','main',{network:'lan'});
	const ap = {mode:'ap',network:'lan',ssid:'home',encryption:'sae',key:'fixture'};
	for (const band of ['2g','5g']) add('wireless','wifi-device',band,{band});
	add('wireless','wifi-iface','a',{...ap,device:'2g'});
	const b = add('wireless','wifi-iface','b',{...ap,device:'2g'});
	assert.equal(networks().length,0);
	b.device='5g'; b.network='guest'; assert.equal(networks().length,0);
	b.network='lan'; b.key='other'; assert.equal(networks().length,0);
	b.key=ap.key;
	const edits = plan({group:'0',steer:'dense'});
	assert.deepEqual(edits.map(e=>e.id), ['a','b','main']);
	assert.equal(Object.fromEntries(edits[2].delta).band_steering_min_snr,'-50');
	assert.doesNotMatch(JSON.stringify(edits), /fixture|ieee80211r/);
});
test('firewall requires a selected client zone and will not overwrite existing policy', () => {
	const {add,plan} = fixture();
	const choice = {redirect:'1',rule:'1',zone:'wan'};
	add('firewall','zone','wan',{name:'wan'});
	assert.throws(()=>plan(choice));
	add('firewall','zone','guest',{name:'guest'}); choice.zone='guest';
	const [redirect,rule] = plan(choice).map(e=>Object.fromEntries(e.delta));
	assert.equal(redirect.family,'ipv4'); assert.equal(redirect.src,'guest'); assert.equal(redirect.src_dport,'53');
	assert.equal(rule.dest_port,'853'); assert.equal(rule.dest,'*'); assert.equal(rule.target,'REJECT');
	add('firewall','redirect','custom',{src:'guest',src_dport:'53'});
	assert.throws(()=>plan(choice), /Existing port/);
});
test('AdGuard requires existing configuration; HTTPS package retains forwarding control', () => {
	const {add,plan} = fixture(); add('dhcp','dnsmasq','main');
	assert.throws(()=>plan({dns:'adguardhome'}));
	add('adguardhome','adguardhome','config');
	assert.equal(plan({dns:'adguardhome'})[0].config,'dhcp');
	const h='https-dns-proxy';
	add(h,h,'one',{resolver_url:'https://example.org/dns-query'});
	assert.throws(()=>plan({dns:'plain'}));
	add(h,'main','config',{dnsmasq_config_update:'*',force_dns:'0'});
	add('adblock-fast','adblock-fast','config',{dns:'dnsmasq.servers'});
	add('adblock-fast','file_url','list',{enabled:'1',action:'block',url:'https://example.org'});
	assert.deepEqual(plan({dns:h}).map(e=>e.config),['adblock-fast']);
});
