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

test('read ACL cannot write', () => {
	const acl = JSON.parse(read('overlay/usr/share/rpcd/acl.d/easywrt-protection.json'))['easywrt-protection'];
	assert.deepEqual(acl.read.ubus['easywrt.protection'], ['snapshot']);
	assert.deepEqual(acl.write.ubus['easywrt.protection'], ['configure']);
});

const lib = path.join(root, '.work/ctest25');
const uc = process.env.UCODE || (fs.existsSync(path.join(lib, 'ucode')) ? path.join(lib, 'ucode') : 'ucode');
test('offline ucode API fixtures and validation', t => {
	const fixtures = `
assert(listener('http:\\n  address: 0.0.0.0:3000\\ndns:\\n  port: 53').port == 3000);
assert(!listener('http:\\n  address: 192.168.1.1:80'));
assert(!listener('dns:\\n  port: 53'));
let writes = [];
function mock(path, data, method) {
 if (data != null) { push(writes, [path, data, method]); return true; }
 switch (path) {
 case 'status': return { protection_enabled: true };
 case 'filtering/status': return { enabled: false, interval: 12, user_rules: ['! note', '@@||allow.example^', '||ad.example^', '||other.example^$important'] };
 case 'dns_info': return { upstream_dns: ['private'] };
 case 'querylog/config': return { enabled: true, interval: 123, ignored: ['x'] };
 case 'safesearch/status': return { enabled: false, bing: true, google: false };
 }
}
let state = inspect(mock);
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
`;
	const source = rpc.replace(/fs\.readfile\([^)]*\)/, "'http:\\n  address: 0.0.0.0:3000'")
		.replace('socket.connect(', 'fakeSocket.connect(')
		.replace('function client(args)', 'let fakeSocket; function client(args)')
		.replace("return { 'easywrt.protection':", fixtures.replace('let fakeSocket =', 'fakeSocket =') + "return { 'easywrt.protection':");
	assert.doesNotMatch(source, /socket\.connect\(|fs\.readfile\(/);
	const result = spawnSync(uc, ['-L', lib, '-e', source], { encoding: 'utf8' });
	if (result.error?.code === 'ENOENT') return t.skip('ucode unavailable');
	assert.equal(result.status, 0, result.stderr);
});
