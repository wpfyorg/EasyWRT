import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BUILDS = sorted(ROOT.glob('.work/ctest*/ucode'))

# No fs module or real subprocesses in the ucode under test.
MOCK = r'''
let scenario = '', calls = [], wiped = false, closed = false, formatted = false;
const uuid = 'f27b61aa-01a2-47e7-9608-2ed062d56519';
const basePath = '/sys/devices/platform/usb1/1-1/1-1:1.0/host0/block/sda';
function fsRead(p) {
    if (p == '/proc/self/mountinfo') {
        if (scenario == 'unknown') return null;
        let dev = scenario == 'root' ? '8:0' : '0:1';
        let line = `1 2 ${dev} / / rw - overlay overlay rw\n`;
        if (scenario == 'mounted' || (scenario == 'race' && wiped))
            line += '3 1 ' + (wiped ? '8:0' : '8:1') + ' / /mnt rw - ext4 /dev/root rw\n';
        return line;
    }
    if (p == '/proc/swaps') return 'Filename\tType\tSize Used Priority\n' +
        (scenario == 'swap' ? '/dev/sda1 partition 1024 0 -2\n' : '/dev/zram0 partition 1024 0 -2\n');
    if (p == '/proc/sys/kernel/random/boot_id' || p == '/proc/sys/kernel/random/uuid') return uuid;
    let child = index(p, '/sda1/') >= 0;
    return ({ type: '0', diskseq: scenario == 'stale' || (wiped && scenario == 'replace') ? '43' : '42',
        dev: child ? '8:1' : '8:0', size: '200000', partition: '1', start: '1',
        ro: scenario == 'readonly' && child ? '1' : '0' })[split(p, '/')[-1]];
}
const fs = {
    readfile: fsRead, basename: p => split(p, '/')[-1],
    realpath: p => (scenario == 'internal' ? '/sys/devices/internal/block/sda' : basePath) +
        (match(p, /(sda1|8:1)$/) ? '/sda1' : ''),
    lsdir: p => {
        if (match(p, /holders$/)) return scenario == 'held' && match(p, /sda1/) ? ['dm-0'] : [];
        if (p == '/sys/class/block') return wiped ? ['sda'] : ['sda','sda1','../sdb'];
        return wiped ? [] : ['sda1'];
    },
    access: p => scenario != 'missing', lstat: p => ({type:'block'}), stat: p => ({type:'block'}),
    readlink: p => '123', open: (p, m) => {
        if (p == '/proc/123/fd/7') return {
            seek: off => off == 1024, close: () => true,
            read: n => formatted ? sprintf('%056d', 0) + hexdec('53ef') + sprintf('%046d', 0) + hexdec(replace(uuid, /-/g, '')) : sprintf('%0120d', 0)
        };
        assert(p == '/dev/sda' && (m == 'r+' || m == 'r')); closed = false;
        return { fileno: () => 7, lock: m => scenario != 'locked', close: () => { closed = true; } };
    },
    popen: cmd => {
        assert(cmd == "/sbin/stat -L -c '%t:%T' /proc/123/fd/7");
        return { read: n => scenario == 'alias' ? '8:2\n' : '8:0\n', close: () => 0 };
    }
};
function simulate(argv) {
    assert(!closed && argv[-1] == '/proc/123/fd/7');
    push(calls, argv[0]);
    if (argv[0] == '/sbin/wipefs') { wiped = true; return scenario == 'wipe' ? 1 : 0; }
    assert(wiped && join(' ', argv) == '/sbin/mkfs.ext4 -q -F -U ' + uuid + ' -L EasyWRT /proc/123/fd/7');
    formatted = scenario == '';
    return scenario == 'format' ? 1 : 0;
}
'''
CASES = r'''
let listing = preparation();
assert(!listing.toolsMissing && length(listing.disks) == 1, sprintf('%J', listing));
let disk = listing.disks[0], token = disk.token;
assert(disk.name == 'sda' && disk.bytes == 102400000);
for (let wrong in [null, '', 'ERASE sda ', 'erase sda', 'ERASE sda1', 'ERASE sdb'])
    assert(prepare(token, wrong).error == 'approval');
assert(prepare('../../sda:xx', 'ERASE sda').error == 'approval');
for (let bad in ['missing','unknown','internal','root','mounted','swap','held','readonly','alias','stale','locked']) {
    scenario = bad;
    if (bad != 'stale' && bad != 'locked') assert(!length(preparation().disks), bad);
    if (bad == 'missing') assert(preparation().toolsMissing);
    assert(prepare(token, 'ERASE sda').error && !length(calls), bad);
}
for (let bad in ['wipe','race','replace','format','bad_uuid','']) {
    scenario = bad; wiped = false; calls = [];
    let result = prepare(token, 'ERASE sda');
    assert(closed && length(calls) == (bad == 'format' || bad == 'bad_uuid' || !bad ? 2 : 1), bad + sprintf('%J', result));
    assert(bad ? !!result.error : result.ok && result.id == uuid);
}
'''


@unittest.skipUnless(BUILDS, 'requires local ucode')
class PrepareTest(unittest.TestCase):
    def test_mock_only(self):
        code = (ROOT / 'overlay/usr/share/ucode/cortex/prepare.uc').read_text()
        code = code.replace("import * as fs from 'fs';", MOCK).replace('export function', 'function')
        code = code.replace('system(', 'simulate(')
        self.assertNotIn('system(', code)
        self.assertNotIn('import ', code)
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / 'mock.uc'
            script.write_text(code + CASES)
            for binary in BUILDS:
                with self.subTest(binary=binary):
                    subprocess.run([binary, script], timeout=5, check=True)
