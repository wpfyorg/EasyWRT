const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const view = read('overlay/www/luci-static/resources/view/cortex/set/protection.js');
const rpc = read('overlay/usr/share/rpcd/ucode/easywrt-protection.uc');

test('only normalized hostnames reach rule configuration', () => {
	const host = Function('rpc', 'view', '_', view.replace('return view.extend', 'return hostname; return view.extend'))({ declare() {} }, {}, x => x);
	assert.equal(host('https://WWW.Example.COM:443/a?token=abc#x'), 'www.example.com');
	assert.equal(host('bücher.example/path'), 'xn--bcher-kva.example');
	for (const input of ['https://user:secret@example.com/', '127.0.0.1', '||evil.example^', 'a.b\nfoo.bar', 'ftp://example.com', 'localhost']) assert.equal(host(input), null);
});

test('read ACL cannot write and direct helper exec grants are removed', () => {
	const acl = JSON.parse(read('overlay/usr/share/rpcd/acl.d/easywrt-protection.json'))['easywrt-protection'];
	assert.deepEqual(acl.read.ubus['easywrt.protection'], ['engine']);
	assert.deepEqual(acl.write.ubus['easywrt.protection'], ['snapshot','configure','toggle','pair','unpair']);
	assert.equal(acl.read.file, undefined);
	assert.equal(acl.write.file, undefined);
});

const lib = path.join(root, '.work/ctest25');
const uc = process.env.UCODE || (fs.existsSync(path.join(lib, 'ucode')) ? path.join(lib, 'ucode') : 'ucode');
test('offline ucode API fixtures and validation', t => {
	const fixtures = `
assert(listener('http:\\n  address: 0.0.0.0:3000\\ndns:\\n  port: 53').port == 3000);
assert(!listener('http:\\n  address: 203.0.113.1:80'));
assert(!listener('http:\\n  address: 192.168.254.253:80'));
assert(!listener('dns:\\n  port: 53'));
let writes = [], device = { name: 'Phone', ids: ['phone','192.0.2.1'], use_global_settings: true,
 filtering_enabled: true, parental_enabled: false, safebrowsing_enabled: true, safe_search: { enabled: true, bing: true },
 use_global_blocked_services: false, blocked_services: ['youtube'], upstreams: ['secret'] };
let url = 'https://list.example/secret?key=secret';
function mock(path, data, method) {
 if (data != null) { push(writes, [path, data, method]); return true; }
 switch (path) {
 case 'status': return { protection_enabled: true };
 case 'clients': return { clients: [json(sprintf('%J', device))] };
 case 'stats': return { num_dns_queries: 100, num_blocked_filtering: 4, num_replaced_safebrowsing: 2, num_replaced_parental: 1,
  time_units: 'hours', dns_queries: [1, 2, 3], blocked_filtering: [0, 1], replaced_safebrowsing: [1], replaced_parental: [0, 0],
  top_clients: ['secret', {'office.example': 17}, {'invalid': -1}] };
 case 'querylog?limit=30&reason=FilteredBlackList&reason=FilteredSafeBrowsing&reason=FilteredParental&reason=FilteredBlockedService':
  return { data: [{ reason: 'NotFilteredWhiteList' }, { reason: 'FilteredBlackList', question: { host: 'ad.example' },
   client: '192.0.2.1', time: 'now', upstream: 'secret', rules: [{ filter_list_id: 42, text: '||ad.example^' }] },
   { reason: 'FilteredBlackList', question: { name: 'current.example' }, client: '192.0.2.1', time: 'now' },
   { reason: 'FilteredBlackList', question: { name: 123, host: 'legacy.example' }, client: '192.0.2.1', time: 'now' },
   { reason: 'FilteredBlackList', question: { name: {}, host: null }, client: '192.0.2.1', time: 'now' }] };
 case 'filtering/status': return { filters: [{ id: 42, name: 'Ads', url, rules_count: 30, enabled: true }], enabled: false, interval: 12, user_rules: ['! note', '@@||allow.example^', '||ad.example^', '||other.example^$important'] };
 case 'dns_info': return { upstream_dns: ['private'] };
 case 'querylog/config': return { enabled: true, interval: 123, ignored: ['x'] };
 case 'safesearch/status': return { enabled: false, bing: true, google: false };
 }
}
assert(length(devices({clients:null,auto_clients:[{}]})) == 0);
assert(devices({}) == null);
let state = inspect(mock);
assert(length(state.topClients) == 1 && state.topClients[0].queries == 17);
assert(state.protection && state.logging && !state.filtering && !state.search && state.upstream == 1);
assert(length(state.domains) == 1 && state.domains[0] == 'ad.example');
change(mock, 'remove', 'ad.example');
assert(join(',', writes[0][1].rules) == '! note,@@||allow.example^,||other.example^$important');
change(mock, 'add', 'new.example');
assert(writes[1][1].rules[4] == '||new.example^');
change(mock, 'filtering', 'on'); assert(writes[2][1].interval == 12 && writes[2][1].enabled);
change(mock, 'logging', 'off'); assert(writes[3][0] == 'querylog/config/update' && writes[3][2] == 'PUT' && writes[3][1].ignored[0] == 'x' && !writes[3][1].enabled);
change(mock, 'search', 'on'); assert(writes[4][1].bing && !writes[4][1].google && writes[4][1].enabled);
change(mock, 'upstream', 'https://dns.example/dns-query'); assert(length(keys(writes[5][1])) == 1);
change(mock, 'protection', 'off'); assert(writes[6][0] == 'protection' && !writes[6][1].enabled);
for (let pair in [['add','ad.example'],['add','bad.example^'],['remove','none.example'],['add','127.0.0.1'],['upstream','http://evil.com/'],['upstream','https://name:pw@evil.com/'],['anything','on']]) {
 let failed = false;
 try { change(mock, pair[0], pair[1]); } catch(e) { failed = true; }
 assert(failed);
}
assert(length(writes) == 7);
assert(state.allowed[0] == 'allow.example' && state.stats.queries == 100 && state.stats.blocked == 4);
assert(state.stats.threats == 2 && state.stats.adult == 1);
assert(index(sprintf('%J', totals(mock('stats'))), 'office.example') < 0);
assert(sprintf('%J', state.stats.history) == sprintf('%J', { queries: [1, 2, 3], blocked: [0, 1], threats: [1], adult: [0, 0] }));
assert(length(state.blocks) == 4 && state.blocks[0].filter == 'Ads' && state.blocks[0].domain == 'ad.example');
assert(state.blocks[1].domain == 'current.example' && state.blocks[2].domain == 'legacy.example' && state.blocks[3].domain == null);
function inspectStats(data) {
 return inspect(path => path == 'stats' ? data : mock(path));
}
let emptyStats = inspectStats({ num_dns_queries: -1, num_blocked_filtering: '4', num_replaced_safebrowsing: null }).stats;
assert(emptyStats.queries == null && emptyStats.blocked == null && emptyStats.threats == null && emptyStats.adult == null && emptyStats.history == null);
let days = inspectStats({ time_units: 'days', dns_queries: [1], blocked_filtering: [1], replaced_safebrowsing: [1], replaced_parental: [1] }).stats;
assert(days.history == null);
let badSeries = inspectStats({ time_units: 'hours', dns_queries: [1, 2], blocked_filtering: [], replaced_safebrowsing: [-1], replaced_parental: ['1'] }).stats;
assert(sprintf('%J', badSeries.history) == sprintf('%J', { queries: [1, 2], blocked: null, threats: null, adult: null }));
let long = [];
for (let i = 0; i < 25; i++) push(long, i);
let oversized = inspectStats({ time_units: 'hours', dns_queries: long, blocked_filtering: long, replaced_safebrowsing: long, replaced_parental: long }).stats;
assert(oversized.history.queries == null && oversized.history.blocked == null && oversized.history.threats == null && oversized.history.adult == null);
let exact = inspectStats({ time_units: 'hours', dns_queries: slice(long, 0, 24), blocked_filtering: [0], replaced_safebrowsing: [0], replaced_parental: [0] }).stats;
assert(length(exact.history.queries) == 24 && length(exact.history.blocked) == 1);
assert(state.lists[0].count == 30 && index(sprintf('%J',state), 'secret') < 0);
change(mock, 'allow', 'new.example'); assert(writes[7][1].rules[4] == '@@||new.example^');
change(mock, 'unallow', 'allow.example'); assert(writes[8][1].rules[1] == '||ad.example^');
change(mock, 'list_add', sprintf('%J', { name: 'Ads', url, enabled: true }));
assert(writes[9][0] == 'filtering/add_url' && !writes[9][1].whitelist);
let ref = sprintf('%J', { url: state.lists[0].url, enabled: false });
change(mock, 'list_set', ref); assert(writes[10][1].data.url == url && !writes[10][1].data.enabled);
change(mock, 'list_remove', ref); assert(writes[11][1].url == url);
change(mock, 'list_refresh', ''); assert(writes[12][0] == 'filtering/refresh');
for (let bad in ['/etc/passwd','http://example.com','https://127.0.0.1/a','https://user:pw@example.com/a']) {
 let failed = false;
 try { change(mock, 'list_add', sprintf('%J', { url: bad, name: 'Ads' })); } catch(e) { failed = true; }
 assert(failed);
}
let before = sprintf('%J', device);
change(mock, 'pause', 'Phone'); assert(writes[13][0] == 'clients/update');
device = writes[13][1].data;
assert(!device.use_global_settings && !device.filtering_enabled && !device.safe_search.enabled && !length(device.blocked_services));
assert(inspect(mock).clients[0].paused && index(sprintf('%J', pauses()), 'secret') < 0);
change(mock, 'resume', 'Phone'); assert(writes[14][0] == 'clients/update');
assert(sprintf('%J', writes[14][1].data) == before && !length(pauses()));
change(mock, 'list_set', sprintf('%J', { url: 'list:42', name: 'New title', enabled: true }));
assert(writes[15][1].data.name == 'New title');
function privateList(path, data) {
 if (data) return mock(path, data);
 return { filters: [{ id: 42, name: url, url }] };
}
change(privateList, 'list_set', sprintf('%J', { url: 'list:42', name: 'List 42', enabled: false }));
assert(writes[16][1].data.name == url);
function rejected(path, data) {
 if (data) die('rejected');
 return mock(path);
}
let failure;
try { change(rejected, 'pause', 'Phone'); } catch(e) { failure = e.message; }
assert(failure == 'rejected' && !length(pauses()));
let partial = inspect(path => path == 'status' ? { protection_enabled: false } : null);
assert(partial.domains == null && partial.logging == null && partial.upstream == null);
let sent = '', responses = ['HTTP/1.0 401 Unauthorized\\r\\n\\r\\nsensitive detail', ''];
let fakeSocket = { connect: function(host, port) {
 assert(host == '127.0.0.1' && port == 3000);
 return { setopt: () => true, send: function(data) { sent += data; return length(data); }, recv: () => shift(responses), close: () => true };
} };
assert(run({user: 'admin', password: 'dummy'}, false).error == 'auth');
assert(index(sent, 'GET /control/status HTTP/1.0') == 0 && index(sent, 'Authorization: Basic ' + b64enc('admin:dummy')) > 0);
assert(index(sent, 'dummy') < 0);
responses = ['HTTP/1.0 200 OK\\r\\n\\r\\n{"protection_enabled":true}', ''];
assert(client({})('status').protection_enabled);
responses = ['HTTP/1.0 200 OK\\r\\n\\r\\n{"protection_enabled":true}', ''];
assert(pair({user:'admin',password:'dummy'}).ok);
assert(saved().user == 'admin' && saved().port == 3000);
assert(unpair().ok && saved() == null);
sent = '';
responses = ['HTTP/1.0 200 OK\\r\\n\\r\\n{"dns_port":53,"web_port":80}', ''];
assert(setupPending());
assert(index(sent, 'GET /control/install/get_addresses ') == 0 && index(sent, 'Authorization') < 0);
responses = ['HTTP/1.0 200 OK\\r\\n\\r\\n{}', ''];
assert(!setupPending());
`;
	const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'easywrt-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const source = rpc.replace("import { blocking } from 'cortex.blocking';", "function blocking() { return {}; }")
		.replace("import { service as service_ownership, set_service } from 'cortex.service_ownership';",
			"function service_ownership() { return {}; } function set_service() { return { ok: true }; }")
		.replace('/etc/adguardhome/adguardhome.yaml', path.join(dir,'config'))
		.replace('/etc/easywrt-protection', path.join(dir,'private'))
		.replace(/st\.uid (==|!=) 0/g, `st.uid $1 ${process.getuid()}`)
		.replace('/etc/adguardhome/.easywrt-pauses.json', path.join(dir, 'state')).replace(/fs\.readfile\([^)]*\)/, "'http:\\n  address: 0.0.0.0:3000'")
		.replaceAll('socket.connect(', 'fakeSocket.connect(')
		.replace('function client(args)', 'let fakeSocket; function client(args)')
		.replace("return { 'easywrt.protection':", fixtures.replace('let fakeSocket =', 'fakeSocket =') + "return { 'easywrt.protection':");
	assert.doesNotMatch(source, /socket\.connect\(|\/etc\/adguardhome/);
	const result = spawnSync(uc, ['-L', lib, '-e', source], { encoding: 'utf8' });
	if (result.error?.code === 'ENOENT') return t.skip('ucode unavailable');
	assert.equal(result.status, 0, result.stderr);
});
