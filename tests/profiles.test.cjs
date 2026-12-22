'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const resources = path.join(__dirname, '../overlay/www/luci-static/resources');
const source = fs.readFileSync(path.join(resources, 'cortex/profiles.js'), 'utf8');
const steering = fs.readFileSync(path.join(resources, 'view/cortex/set/profiles.js'), 'utf8');
const normal = {roam_scan_snr:-68,signal_diff_threshold:8,roam_trigger_snr:-72,roam_kick_delay:10000,min_snr:0,band_steering_interval:120000,band_steering_min_snr:-60,local_mode:false};

function fixture() {
	const { document } = new JSDOM().window;
	const rows = [], writes = [], modal = document.createElement('div');
	const add = (c,t,id,opts={}) => {
		const row = { '.name':id, '.type':t, ...opts };
		rows.push([c,row]); return row;
	};
	const uci = {
		sections: (c,t) => rows.filter(([k,s]) => k === c && s['.type'] === t).map(x => x[1]),
		set(...args) { writes.push(args); },
		save() { writes.push('save'); return Promise.resolve(); }
	};
	const E = (tag, attrs, children) => {
		const node = document.createElement(tag);
		for (const [k,v] of Object.entries(attrs || {})) {
			if (typeof v === 'function') node.addEventListener(k,v);
			else if (v != null) node.setAttribute(k,v);
		}
		node.append(...[children || []].flat());
		return node;
	};
	const ui = {changes:{init(){writes.push('review');}},showModal(title,body){modal.replaceChildren(title,...body);},hideModal(){}};
	const api = Function('uci','ui','_','document','E',source.split('return baseclass.extend')[0] + 'return {plan,networks,issues,hasPeer,tuning,steeringState,preset,review};')(uci,ui,s=>s,document,E);
	const editor = Function('profiles','document','E','_','data','L',steering.split('return view.extend')[0] + 'return editor;')(api,document,E,s=>s,{bandLabel:s=>s},{url:s=>s});
	document.body.append(E('p',{role:'status'}), modal);
	return {...api,add,writes,modal,document,editor,E};
}

test('requires compatible distinct bands and scopes k/v to matching APs', () => {
	const {plan,networks,issues,add} = fixture();
	const service = add('usteer','usteer','main',{network:'lan',enabled:'0'});
	const ap = {mode:'ap',network:'lan',ssid:'home',encryption:'sae',key:'fixture'};
	for (const band of ['2g','5g']) add('wireless','wifi-device',band,{band});
	add('wireless','wifi-iface','a',{...ap,device:'2g'});
	const b = add('wireless','wifi-iface','b',{...ap,device:'2g'});
	const checkBlocked = () => {
		assert.ok(issues(networks()[0]).length);
		assert.throws(() => plan({group:'0',steer:'normal'}), /compatible/);
	};
	checkBlocked();
	b.device='5g'; b.network='guest'; checkBlocked();
	b.network='lan'; b.key='other'; checkBlocked();
	b.key=ap.key; b.disabled='1'; checkBlocked();
	b.disabled='0';
	const edits = plan({group:'0',steer:'dense'});
	assert.deepEqual(edits.map(e=>e.id), ['a','b','main']);
	const delta = Object.fromEntries(edits[2].delta);
	assert.equal(delta.band_steering_min_snr,'-50');
	assert.deepEqual(delta.ssid_list,['home']);
	assert.equal(delta.enabled,'1');
	assert.doesNotMatch(JSON.stringify(edits), /fixture|ieee80211r/);
	const custom = tuning => plan({group:'0',steer:'normal',tuning});
	assert.equal(Object.fromEntries(custom({band_steering_interval:'45'})[2].delta).band_steering_interval,'45000');
	assert.throws(()=>custom({roam_trigger_snr:'-45'}),/threshold/);
	assert.throws(()=>custom({band_steering_interval:'0'}),/seconds/);
	service.ssid_list=['home','office'];
	assert.throws(()=>custom({}),/different networks/);
	service.enabled='1';
	assert.deepEqual(plan({group:'0',enableKV:true}).map(e=>e.config),['wireless','wireless']);
});

test('a single local band does not hide running Normal steering or restrict the service to one SSID', () => {
	const {add,plan,steeringState,preset,networks,issues,writes} = fixture();
	const saved = add('usteer','usteer','main',{network:'lan',roam_scan_snr:'-68',signal_diff_threshold:'8',roam_trigger_snr:'-72'});
	for (const band of ['2g','5g']) {
		add('wireless','wifi-device',band,{band});
		add('wireless','wifi-iface','ap'+band,{device:band,ssid:'home',network:'lan',mode:'ap',disabled:band==='2g'?'1':'0',encryption:band==='2g'?'psk2':'sae-mixed',key:'test'});
	}
	assert.ok(issues(networks()[0]).length);
	assert.equal(steeringState(saved,null).preset,'normal');
	const state = steeringState(saved,normal);
	assert.equal(state.preset,'normal');
	assert.deepEqual(state.values,preset('normal'));
	assert.equal(state.peers,true);
	assert.deepEqual(state.scope,[]);
	const dense = plan({tuning:preset('dense')});
	assert.deepEqual(dense.map(e=>e.config),['usteer']);
	const delta = Object.fromEntries(dense[0].delta);
	assert.deepEqual(delta,{roam_scan_snr:'-60',signal_diff_threshold:'6',roam_trigger_snr:'-67',roam_kick_delay:'3000',min_snr:'-80',band_steering_min_snr:'-50',band_steering_interval:'30000'});
	Object.assign(saved,delta,{ssid_list:['home','office']});
	assert.equal(steeringState(saved,null).preset,'dense');
	assert.equal(steeringState(saved,{...normal,min_snr:-84}).preset,'custom');
	assert.equal(steeringState(saved,{...normal,band_steering_interval:0}).values.band_steering_interval,'0');
	assert.deepEqual(plan({tuning:{roam_kick_delay:'8'}})[0].delta,[['roam_kick_delay','8000']]);
	assert.throws(()=>plan({tuning:{min_snr:'-1'}}));
	assert.throws(()=>plan({tuning:{roam_trigger_snr:'-50'}}));
	assert.deepEqual(Object.fromEntries(plan({tuning:preset('normal')})[0].delta),Object.fromEntries(Object.entries(normal).filter(([k])=>k!=='local_mode').map(([k,v])=>[k,String(v)])));
	assert.deepEqual(writes,[]);
});

test('peer coordination and band requests are independent and require fresh confirmation', async () => {
	const {plan,add,review,writes,modal,document} = fixture();
	add('usteer','usteer','main',{network:'lan',local_mode:'0'});
	assert.deepEqual(plan({peers:false})[0].delta,[['local_mode','1']]);
	assert.deepEqual(plan({steer:'off'})[0].delta,[['band_steering_interval','0']]);
	const open = () => review(document.body,{peers:false},'Review',['Only peer coordination']);
	open();
	modal.querySelector('input').click();
	modal.querySelector('.button-row button').click();
	open();
	const save = modal.querySelector('.primary');
	assert.ok(save.disabled);
	await save.onclick();
	assert.deepEqual(writes,[]);
	modal.querySelector('input').click();
	await save.onclick();
	assert.deepEqual(writes,[['usteer','main','local_mode','1'],'save','review']);
});

test('single-band setup requires a matching peer and never stages local band requests', async () => {
	const {plan,add,editor,E,document,modal,writes,steeringState} = fixture();
	const service = add('usteer','usteer','main',{network:'lan',enabled:'0',band_steering_interval:'120000'});
	const ap = {network:'lan',mode:'ap',device:'5g',encryption:'sae',key:'private',ieee80211r:'1'};
	add('wireless','wifi-device','5g',{band:'5g'});
	add('wireless','wifi-device','2g',{band:'2g',disabled:'1'});
	add('wireless','wifi-iface','other',{...ap,ssid:'other'});
	add('wireless','wifi-iface','a',{...ap,ssid:'home'});
	add('wireless','wifi-iface','b',{...ap,ssid:'home',device:'2g',encryption:'psk2'});
	const snapshot = {peers:{remote:{ssid:'home'}}};
	const choice = {steer:'normal',group:'1',peers:true,snapshot};
	assert.throws(()=>plan({...choice,peers:false}), /compatible/);
	assert.throws(()=>plan({...choice,group:'0'}), /compatible/);
	assert.throws(()=>plan({...choice,higher:true}), /two compatible/);
	assert.throws(()=>plan({...choice,snapshot:{saved:{aps:[{online:false,clients:[{ssid:'home'}]}]}}}), /compatible/);
	const select = E('select',{},['other','home'].map((name,i)=>E('option',{value:i},[name])));
	const form = editor(document.body,steeringState(service,null),select,true,()=>{},snapshot);
	document.body.append(form);
	const review = form.querySelector('.primary');
	assert.ok(review.disabled);
	const network = form.querySelector('select');
	network.value='1'; network.onchange();
	assert.equal(select.value,'1');
	assert.equal(review.disabled,false);
	const [peers,higher,k] = form.querySelectorAll('[role=switch]');
	assert.equal(higher.checked,false);
	peers.click(); assert.ok(review.disabled); peers.click();
	k.click();
	review.click();
	assert.deepEqual(writes,[]);
	assert.match(modal.textContent,/Higher-band requestsOff/);
	assert.match(modal.textContent,/home · This router/);
	assert.doesNotMatch(modal.textContent,/private/);
	modal.querySelector('input').click();
	await modal.querySelector('.primary').onclick();
	assert.deepEqual(writes.filter(w=>w[0]==='wireless'),[['wireless','a','ieee80211k','0'],['wireless','a','bss_transition','1']]);
	const delta = Object.fromEntries(writes.filter(w=>w[0]==='usteer').map(w=>w.slice(2)));
	assert.equal(delta.band_steering_interval,'0');
	assert.equal(delta.local_mode,'0');
	assert.deepEqual(delta.ssid_list,['home']);
});

test('editing reviews all scoped networks and keeps disabled requests off across preset changes', async () => {
	const {add,editor,E,document,modal,writes,steeringState} = fixture();
	const service = add('usteer','usteer','main',{network:'lan',ssid_list:['home','office'],band_steering_interval:'0'});
	const state = steeringState(service,{...normal,band_steering_interval:0});
	const form = editor(document.body,state,E('select'),false,()=>{});
	document.body.append(form);
	assert.ok(form.querySelector('input[type=radio]').checked);
	form.querySelectorAll('input[type=radio]')[1].click();
	form.querySelector('.primary').click();
	assert.match(modal.textContent,/home, office · This router/);
	assert.match(modal.textContent,/Roaming presetDense/);
	assert.deepEqual(writes,[]);
	modal.querySelector('input').click();
	await modal.querySelector('.primary').onclick();
	assert.doesNotMatch(JSON.stringify(writes),/ssid_list|wireless|band_steering_interval/);
	assert.ok(writes.some(w=>w[2]==='roam_kick_delay' && w[3]==='3000'));
});

test('track observed moves, not ambiguous reports or missing bands', () => {
	const {observed,changes} = Function('_',steering.split('return view.extend')[0] + 'return {observed,changes};')(s=>s);
	const mac = 'AA:11:22:33:44:55', peer = 'fe80::2#radio', ssid = 'home';
	const snapshot = {here:{local:{ssid,freq:2412}}, peers:{[peer]:{ssid,freq:5180}},
		saved:{aps:[{id:'g',name:'Garage',mac:'AP',online:true}]}, hosts:{AP:{ip6addrs:['fe80::2']}},
		clients:{[mac]:{local:{connected:true},[peer]:{connected:false}}}};
	const devices = () => observed(snapshot,[],ssid).devices;
	const start = devices();
	snapshot.clients[mac][peer].connected = true;
	assert.deepEqual(devices(),[]);
	snapshot.clients[mac].local.connected = false;
	assert.deepEqual(changes(start,devices(),42),[{mac,ts:42,from:'This router · 2.4 GHz',to:'Garage · 5 GHz',live:true}]);
	const before = devices();
	snapshot.peers[peer].freq = 0;
	assert.deepEqual(changes(before,devices(),43),[]);
	assert.deepEqual(observed(snapshot,[],'other').devices,[]);
});
