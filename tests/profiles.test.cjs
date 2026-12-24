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

function fixture(options = {}) {
	const { document } = new JSDOM().window;
	const rows = [], writes = [], modal = document.createElement('div'), calls = [];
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
	const handlers = {
		usteer_service_state: async () => options.state || { ok: true, ownership: { mode: 'managed', origin: 'import' }, detected: { present: true } },
		usteer_service_review: async (...args) => { calls.push(['usteer_service_review', ...args]); return options.review || { ok: true, can_apply: true, steps: ['Scope uSteer to the selected network'], warnings: [] }; },
		usteer_service_apply: async (...args) => { calls.push(['usteer_service_apply', ...args]); return options.apply || { ok: true, accepted: true, job: { id: 'job-1', done: false } }; },
		usteer_job_status: async (...args) => { calls.push(['usteer_job_status', ...args]); return options.job || { id: 'job-1', done: true, ok: true, result: { applied: true } }; }
	};
	const rpc = { declare: ({ object, method }) => async (...args) => object === 'easywrt.addons' && handlers[method] ? handlers[method](...args) : null };
	const L = { resolveDefault: (promise, fallback) => Promise.resolve(promise).catch(() => fallback), url: s => s };
	const api = Function('uci','ui','_','document','E','rpc','L', source.split('return baseclass.extend')[0] + 'return {plan,networks,issues,hasPeer,tuning,steeringState,preset,review,setReadOnly};')(uci,ui,s=>s,document,E,rpc,L);
	const editor = Function('profiles','document','E','_','data','L', steering.split('return view.extend')[0] + 'return editor;')(api,document,E,s=>s,{bandLabel:s=>s},{url:s=>s});
	document.body.append(E('p',{role:'status'}), modal);
	return {...api,add,writes,modal,document,editor,E,calls};
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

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
	const edits = plan({group:'0',steer:'dense',neighbors:true,transitions:true});
	assert.deepEqual(edits.map(e=>e.id), ['a','b','main']);
	const delta = Object.fromEntries(edits[2].delta);
	assert.equal(delta.band_steering_min_snr,'-50');
	assert.deepEqual(delta.ssid_list,['home']);
	assert.equal(delta.enabled,'1');
	assert.doesNotMatch(JSON.stringify(edits), /fixture|ieee80211r/);
	const custom = tuning => plan({group:'0',steer:'normal',tuning});
	const customEdits = custom({band_steering_interval:'45'});
	assert.deepEqual(customEdits.map(e=>e.config),['usteer']);
	assert.equal(Object.fromEntries(customEdits[0].delta).band_steering_interval,'45000');
	assert.throws(()=>custom({roam_trigger_snr:'-45'}),/threshold/);
	assert.throws(()=>custom({band_steering_interval:'0'}),/seconds/);
	service.ssid_list=['home','office'];
	assert.throws(()=>custom({}),/different networks/);
	service.enabled='1';
	assert.deepEqual(plan({group:'0',enableKV:true,neighbors:true,transitions:true}).map(e=>e.config),['wireless','wireless']);
	assert.deepEqual(plan({group:'0',enableKV:true}).map(e=>e.config),[]);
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
	const {plan,add,review,writes,modal,document,calls} = fixture();
	add('usteer','usteer','main',{network:'lan',local_mode:'0'});
	assert.deepEqual(plan({peers:false})[0].delta,[['local_mode','1']]);
	assert.deepEqual(plan({steer:'off'})[0].delta,[['band_steering_interval','0']]);
	const open = () => review(document.body,{network:'home',peers:false},'Review',['Only peer coordination']);
	await open();
	const save = modal.querySelector('.primary');
	assert.ok(save.disabled);
	modal.querySelector('.button-row button').click();
	await open();
	const save2 = modal.querySelector('.primary');
	modal.querySelector('input').click();
	await save2.onclick();
	assert.deepEqual(writes,[]);
	assert.deepEqual(calls.filter(([name]) => name === 'usteer_service_apply'), [['usteer_service_apply','configure','configure',{network:'home',confirm_coordination:true,settings:{local_mode:'1'}},true]]);
	assert.ok(calls.some(([name, id]) => name === 'usteer_job_status' && id === 'job-1'));
});

test('read-only sessions and external or connected ownership cannot mutate steering', async () => {
	const {review,setReadOnly,document,calls,writes} = fixture();
	setReadOnly(true);
	await review(document.body,{network:'home'},'Review',[]);
	assert.match(document.querySelector('[role=status]').textContent,/Read-only/);
	assert.deepEqual(calls,[]);
	assert.deepEqual(writes,[]);
});

test('single-band setup requires a matching peer and never stages local band requests', async () => {
	const {plan,add,editor,E,document,modal,writes,steeringState,calls} = fixture();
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
	await tick();
	assert.deepEqual(writes,[]);
	assert.match(modal.textContent,/Higher-band requestsOff/);
	assert.match(modal.textContent,/home · This router/);
	assert.doesNotMatch(modal.textContent,/private/);
	modal.querySelector('input').click();
	await modal.querySelector('.primary').onclick();
	assert.deepEqual(writes,[]);
	const applied = calls.filter(([name]) => name === 'usteer_service_apply');
	assert.equal(applied.length,1);
	assert.deepEqual(applied[0].slice(1), ['configure','configure',{network:'home',confirm_coordination:true,neighbors:false,transitions:true,settings:{roam_scan_snr:'-68',signal_diff_threshold:'8',roam_trigger_snr:'-72',roam_kick_delay:'10000',min_snr:'0',band_steering_min_snr:'-60',band_steering_interval:'0',local_mode:'0'}},true]);
});

test('editing keeps the active scope and refuses multi-SSID overwrite or saving outside it', async () => {
	const {add,editor,E,document,modal,writes,steeringState,calls} = fixture();
	const service = add('usteer','usteer','main',{network:'lan',ssid_list:['home'],band_steering_interval:'0'});
	const state = steeringState(service,{...normal,band_steering_interval:0});
	const form = editor(document.body,state,E('select'),false,()=>{});
	document.body.append(form);
	assert.ok(form.querySelector('input[type=radio]').checked);
	form.querySelectorAll('input[type=radio]')[1].click();
	form.querySelector('.primary').click();
	await tick();
	assert.match(modal.textContent,/home · This router/);
	assert.match(modal.textContent,/Roaming presetDense/);
	assert.deepEqual(writes,[]);
	modal.querySelector('input').click();
	await modal.querySelector('.primary').onclick();
	assert.deepEqual(writes,[]);
	const applied = calls.filter(([name]) => name === 'usteer_service_apply');
	assert.equal(applied.length,1);
	const options = applied[0][3];
	assert.equal(options.network,'home');
	assert.equal('neighbors' in options,false);
	assert.equal('transitions' in options,false);
	assert.equal('steer' in options,false);

	const multi = fixture();
	const multiService = multi.add('usteer','usteer','main',{network:'lan',ssid_list:['home','office'],band_steering_interval:'0'});
	const multiState = multi.steeringState(multiService,{...normal,band_steering_interval:0});
	const multiForm = multi.editor(multi.document.body,multiState,multi.E('select'),false,()=>{});
	multi.document.body.append(multiForm);
	multiForm.querySelector('.primary').click();
	await tick();
	assert.equal(multi.modal.querySelector('.ew-steering-review'), null);
	assert.match(multi.document.querySelector('[role=status]').textContent,/different networks/);
	assert.equal(multi.calls.filter(([name]) => name === 'usteer_service_apply').length,0);

	const outside = fixture();
	outside.add('usteer','usteer','main',{network:'lan',ssid_list:['office'],band_steering_interval:'120000'});
	outside.review(outside.document.body,{network:'home'},'Review',[]);
	assert.match(outside.document.querySelector('[role=status]').textContent,/outside the current steering settings/);
	assert.equal(outside.calls.length,0);
});

test('threshold-only review omits hidden switches and validates explicit flags', async () => {
	const {add,review,document,calls} = fixture();
	add('usteer','usteer','main',{network:'lan',ssid_list:['home'],roam_scan_snr:'-68',roam_trigger_snr:'-72'});
	await review(document.body,{network:'home',tuning:{roam_kick_delay:'8'}},'Review',[]);
	assert.deepEqual(calls.filter(([name]) => name === 'usteer_service_review'), [['usteer_service_review','configure','configure',{
		network:'home',confirm_coordination:true,settings:{roam_kick_delay:'8000'}
	}]]);
	await review(document.body,{network:'home',neighbors:'yes'},'Review',[]);
	assert.match(document.querySelector('[role=status]').textContent,/Invalid steering setting/);
	assert.equal(calls.filter(([name]) => name === 'usteer_service_review').length,1);
});

test('saved AP inventory confirms a peer only when online with a client on that network', () => {
	const {hasPeer} = fixture();
	assert.equal(hasPeer({saved:{aps:[{online:true,clients:[{ssid:'home'}]}]}},'home'), true);
	assert.equal(hasPeer({saved:{aps:[{online:false,clients:[{ssid:'home'}]}]}},'home'), false);
	assert.equal(hasPeer({saved:{aps:[{online:true,clients:[{ssid:'other'}]}]}},'home'), false);
	assert.equal(hasPeer({peers:{remote:{ssid:'home'}}},'home'), true);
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
