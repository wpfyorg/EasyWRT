import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BINS = [p / 'ucode' for p in sorted((ROOT / '.work').glob('ctest*'))
        if (p / 'ucode').is_file() and (p / 'fs.so').is_file() and (p / 'socket.so').is_file()]
BIN = BINS[-1] if BINS else None


class SpeedtestBufferbloatTest(unittest.TestCase):
    @unittest.skipIf(BIN is None, 'no native ucode build with socket.so in .work/ctest*')
    def test_bufferbloat_helpers(self):
        assert BIN is not None
        d = BIN.parent
        r = subprocess.run([
            str(BIN), '-L', f'{d}/*.so', '-L', f'{ROOT}/overlay/usr/share/ucode/*.uc',
            str(ROOT / 'tests/speedtest-bufferbloat.uc'),
        ], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('Speedtest bufferbloat fixtures passed', r.stdout)

    @unittest.skipIf(BIN is None, 'no native ucode build with socket.so in .work/ctest*')
    def test_start_rejects_line_breaks_in_server(self):
        assert BIN is not None
        src = (ROOT / 'overlay/usr/share/rpcd/ucode/cortex-speedtest.uc').read_text()
        src = src.replace("import { connect } from 'ubus';",
                          "function connect() { return { call: function() { return null; }, disconnect: function() {} }; }")
        src = src.replace("import { cursor } from 'uci';",
                          "function cursor() { return { load: function() { return true; }, get: function() { return null; }, "
                          "get_all: function() { return {}; }, foreach: function() {}, set: function() { return true; }, "
                          "save: function() { return true; }, commit: function() { return true; } }; }")
        src = src.replace("import * as st from 'cortex.speedtest';",
                          "const st = { RUN_DIR: '/tmp/speedtest-test', HISTORY: '/tmp/speedtest-history.json' };")
        src = src.replace("import { private_dir } from 'cortex.common';",
                          "function private_dir(path) { return true; }")
        src = src.replace("import { readfile, writefile, access, popen, unlink, open } from 'fs';",
                          "import { readfile, writefile, access } from 'fs';\nlet lastCmd = '';\n"
                          "function popen(cmd) { lastCmd = cmd; return { read: function() { return sprintf('%J', { ok: true }); }, close: function() { return 0; } }; }")
        src = src.replace("return { 'cortex.speedtest': methods };",
                          "const r = methods.start.call({ args: { server: json(ARGV[0]) } });\nprint(sprintf('%J', { cmd: lastCmd, res: r }));")
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / 'speedtest-rpcd.uc'
            script.write_text(src)
            for v in ['123\nx', '123\n', '\n123']:
                r = subprocess.run([str(BIN), '-L', f'{BIN.parent}/*.so', str(script), json.dumps(v)],
                                   capture_output=True, text=True, timeout=30)
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                out = json.loads(r.stdout)
                self.assertEqual(out['res'], {'ok': False, 'error': 'server must be a speedtest.net server id'})
                self.assertEqual(out['cmd'], '')
            r = subprocess.run([str(BIN), '-L', f'{BIN.parent}/*.so', str(script), json.dumps('123')],
                               capture_output=True, text=True, timeout=30)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            out = json.loads(r.stdout)
            self.assertEqual(out['res'], {'ok': True})
            self.assertEqual(out['cmd'], "/usr/sbin/cortex-speedtest start --trigger manual --server '123'")

    @unittest.skipIf(BIN is None, 'no native ucode build with socket.so in .work/ctest*')
    def test_egress_lookup_uses_the_source_address(self):
        # OpenWrt's IPv6 default route is "from <prefix>": without a source, ip finds no route.
        assert BIN is not None
        src = (ROOT / 'overlay/usr/sbin/cortex-speedtest').read_text()
        parts = [src[(a := src.index(f'function {n}(')):src.index('\n}\n', a) + 3] for n in ('shq', 'route')]
        with tempfile.TemporaryDirectory() as tmp:
            ip = Path(tmp) / 'ip'
            ip.write_text('#!/bin/sh\n[ "$5" = from ] || exit 2\n'
                          'echo "$4 from $6 via fe80::1 dev wan proto static"\n')
            ip.chmod(0o755)
            script = Path(tmp) / 'route.uc'
            script.write_text("import * as fs from 'fs';\n" + '\n'.join(parts) +
                              "\nprintf('%J', route('2001:db8::1', '2001:db8:1::2'));\n")
            r = subprocess.run([str(BIN), '-L', f'{BIN.parent}/*.so', str(script)], capture_output=True,
                               text=True, timeout=30, env={**os.environ, 'PATH': f"{tmp}:{os.environ['PATH']}"})
        self.assertEqual(json.loads(r.stdout), {'iface': 'wan', 'gateway': 'fe80::1', 'src': '2001:db8:1::2'}, r.stderr)


class SpeedtestServerChoiceTest(unittest.TestCase):
    def test_server_choice_is_validated_and_has_no_shell_input(self):
        config = (ROOT / 'overlay/etc/config/cortex-speedtest').read_text()
        self.assertIn("option server ''", config)
        helper = (ROOT / 'overlay/usr/share/ucode/cortex/speedtest.uc').read_text()
        self.assertIn('server: s?.server == null', helper)
        self.assertIn("match(out.server, /^[0-9]+$/)", helper)
        cli = (ROOT / 'overlay/usr/sbin/cortex-speedtest').read_text()
        self.assertIn("cmd == 'servers'", cli)
        self.assertIn('const server = o.server ?? sched.server;', cli)
        self.assertIn('match(server, /^[0-9]+$/)', cli)
        self.assertIn('S.serverFallback', cli)
        rpcd = (ROOT / 'overlay/usr/share/rpcd/ucode/cortex-speedtest.uc').read_text()
        self.assertIn('servers: {', rpcd)
        self.assertIn("a.server == null || a.server == '-' ? curServer : a.server", rpcd)

    @unittest.skipIf(BIN is None, 'no native ucode build with socket.so in .work/ctest*')
    def test_schedule_and_server_parsing(self):
        assert BIN is not None
        d = BIN.parent
        script = Path(tempfile.mkdtemp()) / 'check.uc'
        script.write_text(r'''
import * as st from 'cortex.speedtest';
const ok = st.check_schedule({ enabled: true, server: '15525' });
assert(ok.server == '15525');
const auto = st.check_schedule({ enabled: true });
assert(auto.server == '');
const bad = st.check_schedule({ enabled: true, server: '1;rm' });
assert(bad.error == 'server');
for (let v in [ '1\n;rm', '1\n', '\n1', '1\r' ])
	assert(st.check_schedule({ enabled: true, server: v }).error == 'server');
const list = st.parse_servers('[{"id":"15525","host":"a.example:8080","name":"City","sponsor":"ISP","distance":2}]');
assert(length(list) == 1 && list[0].id == '15525' && list[0].distance == 2);
print('ok');
''')
        r = subprocess.run([
            str(BIN), '-L', f'{d}/*.so', '-L', f'{ROOT}/overlay/usr/share/ucode/*.uc', str(script),
        ], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('ok', r.stdout)


if __name__ == '__main__':
    unittest.main()
