"""Run the backend against fake procd/UCI and real disposable servers files."""
import pathlib
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
MODULE = ROOT / 'overlay/usr/share/ucode/cortex/blocking.uc'

MOCK = r'''
const real = require('fs');
let tools = true, busy = false, failed = false, signals = 0;
const fs = {
    access: () => tools,
    lstat: (p) => { let s = real.lstat(p); if (s) s.uid = 0; return s; },
    open: () => ({ lock: () => !busy, close: () => true }),
    unlink: (p) => real.unlink(p)
};
'''
CASES = r'''
let rules = 'server=/ads.example/\nserver=/ok.ads.example/#\n';
real.writefile(file, rules);
let d = { serversfile: file }, ad = { enabled:'1', dns:'dnsmasq.servers', force_dns:'0' };
let cursor = {
    foreach: (p,t,fn) => fn(p == 'dhcp' ? d : { listen_port:'5053' }),
    get_all: () => ad,
    get: (p,n,k) => ({ enabled:'1', listen_port:['5354'], listen_addr:'127.0.0.1', dnsmasq_config_update:'*' })[k]
};
let resolver = { instances: { cfg: { running:true } } };
let data = { status:'statusSuccess', dns:ad.dns, outputFile:file };
let services = { dnsmasq:resolver, 'adblock-fast':{ data } };
let connection = {
    call: (obj, method, args) => {
        if (method == 'list') return services;
        assert(method == 'signal' && args.name == 'dnsmasq' && args.instance == 'cfg' && args.signal == 1);
        signals++;
    }, error: () => failed ? 'failed' : null, disconnect: () => true
};
assert(blocking('engine').profile == fast);
assert(blocking('toggle','0').error == 'invalid');
busy = true;
assert(blocking('toggle',false).error == 'busy');
busy = false; tools = false;
assert(!blocking('engine').available);
tools = true; data.status = 'statusProcessing';
assert(blocking('toggle',false).error);
data.status = 'statusSuccess';
d.noresolv = '1'; d.server = ['127.0.0.1#5354'];
assert(!blocking('engine').available);
services.dnsproxy = resolver;
assert(blocking('engine').profile == 'dnsproxy');
services[https] = resolver;
assert(!blocking('engine').available);
delete services.dnsproxy;
d.server = ['127.0.0.1#5053'];
assert(blocking('engine').profile == https);
assert(blocking('toggle',true).ok && signals == 0);
assert(blocking('toggle',false).ok && signals == 1);
assert(blocking('engine').enabled === false && real.stat(file).size == 0);
assert(blocking('toggle',true).ok && signals == 2 && real.readfile(file) == rules);
real.writefile(file, rules + 'server=/custom.example/1.1.1.1\n');
assert(blocking('toggle',false).error == 'unsupported' && signals == 2);
real.writefile(file, rules);
failed = true;
assert(blocking('toggle',false).error && real.readfile(file) == rules);
'''


class Blocking(unittest.TestCase):
    def test_backends(self):
        builds = [p for p in (ROOT / '.work/ctest', ROOT / '.work/ctest25') if (p / 'ucode').is_file()]
        if not builds:
            self.skipTest('local ucode builds not found')
        for build in builds:
            with self.subTest(build=build), tempfile.TemporaryDirectory() as tmp:
                run = [build / 'ucode', '-L', build, '-e']
                subprocess.run(run + [f'import {{blocking}} from "{MODULE}";'], check=True)
                src = MODULE.read_text().replace("const fs = require('fs');", MOCK)
                src = src.replace('/var/run/adblock-fast/', tmp + '/').replace('/bin/grep', shutil.which('grep'))
                src = src.replace("require('uci').cursor()", 'cursor').replace("require('ubus').connect()", 'connection')
                src = src.replace('export function', 'function').replace('function inspect(', 'let cursor, connection;\nfunction inspect(')
                subprocess.run(run + [src + CASES.replace('let cursor =', 'cursor =').replace('let connection =', 'connection =')], check=True)
