"""Channel AI optional component: files, service guards and malformed status."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
SHARE = OVERLAY / 'usr/share'

BINS = [p / 'ucode' for p in sorted((ROOT / '.work').glob('ctest*'))
        if (p / 'ucode').is_file() and (p / 'fs.so').is_file()]
candidate = shutil.which('ucode')
if candidate and Path(candidate).with_name('fs.so').is_file():
    BINS.append(Path(candidate))
BIN = sorted(set(BINS), key=lambda p: p.parent.name)[-1] if BINS else None

CHANAI_FILES = (
    'etc/config/cortex-chanai',
    'etc/init.d/cortex-chanai',
    'usr/sbin/cortex-chanai',
    'usr/share/rpcd/acl.d/cortex-chanai.json',
    'usr/share/rpcd/ucode/cortex-chanai.uc',
    'usr/share/ucode/cortex/chanai.uc',
    'usr/share/ucode/cortex/chanai/engine.uc',
    'usr/share/ucode/cortex/chanai/sys.uc',
    'www/luci-static/resources/cortex/chanai.js',
    'www/luci-static/resources/cortex/chanai.css',
    'www/luci-static/resources/view/cortex/set/chanai.js',
)

FAKE_UCI = '''export function cursor() {
	return {
		get_all: function(conf, sec) { return { enabled: '0' }; },
		get: function(conf, sec, opt) { return null; },
		foreach: function() {}
	};
}
'''

FAKE_UBUS = '''export function connect() {
	return { event: function() {}, defer: function() {}, call: function() { return {}; } };
}
'''


class ChanaiComponentTest(unittest.TestCase):
    def test_owned_files_and_service_guards(self):
        for rel in CHANAI_FILES:
            self.assertTrue((OVERLAY / rel).is_file(), rel)
        for rel in ('etc/init.d/cortex-chanai', 'usr/sbin/cortex-chanai'):
            self.assertTrue((OVERLAY / rel).stat().st_mode & 0o111, rel)
        init = (OVERLAY / 'etc/init.d/cortex-chanai').read_text()
        self.assertIn('uloop', init)
        self.assertIn('nl80211', init)
        self.assertIn('/usr/lib/ucode/$mod.so', init)
        self.assertNotIn('rm ', init)
        sys = (SHARE / 'ucode/cortex/chanai/sys.uc').read_text()
        self.assertNotIn("import * as nl80211 from 'nl80211'", sys)
        self.assertIn("require('nl80211')", sys)
        daemon = (OVERLAY / 'usr/sbin/cortex-chanai').read_text()
        self.assertNotIn("import * as uloop from 'uloop'", daemon)
        self.assertIn("require('uloop')", daemon)
        self.assertIn('sys.available()', daemon)
        acl = json.loads((SHARE / 'rpcd/acl.d/cortex-chanai.json').read_text())['cortex-chanai']
        self.assertIn('cortex.chanai', acl['read']['ubus'])
        self.assertIn('cortex.chanai', acl['write']['ubus'])
        self.assertNotIn('network', json.dumps(acl))

    @unittest.skipUnless(BIN, 'requires a local ucode build with fs.so')
    def test_rpc_handles_absent_and_malformed_status(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            mod = tmp / 'mod'
            (mod / 'cortex/chanai').mkdir(parents=True)
            shutil.copy(SHARE / 'ucode/cortex/chanai.uc', mod / 'cortex/chanai.uc')
            common = (SHARE / 'ucode/cortex/common.uc').read_text()
            common = common.replace('st.uid == 0', f'st.uid == {os.getuid()}').replace('st.uid != 0', f'st.uid != {os.getuid()}')
            (mod / 'cortex/common.uc').write_text(common)
            (mod / 'uci.uc').write_text(FAKE_UCI)
            (mod / 'ubus.uc').write_text(FAKE_UBUS)
            run = tmp / 'run'
            run.mkdir()
            source = (SHARE / 'rpcd/ucode/cortex-chanai.uc').read_text()
            source = source.replace("const RUN = global.CHANAI_RUN ?? ai.RUN;", f"const RUN = {str(run)!r};")
            source = source.replace("const PERSIST = global.CHANAI_PERSIST ?? ai.PERSIST;", f"const PERSIST = {str(run / 'history.jsonl')!r};")
            source = source.replace('st.uid == 0', f'st.uid == {os.getuid()}').replace('st.uid != 0', f'st.uid != {os.getuid()}')
            source = source.replace("return { 'cortex.chanai': methods };", "const obj = { 'cortex.chanai': methods };")
            script = tmp / 'plugin.uc'
            script.write_text(source + "\nprint(sprintf('%J', obj['cortex.chanai'][ARGV[0]].call({ args: json(ARGV[1] ?? '{}') })));")

            assert BIN is not None
            b = BIN

            def call(method, args='{}'):
                out = subprocess.check_output(
                    [str(b), '-L', str(b.parent / '*.so'), '-L', str(mod / '*.uc'),
                     str(script), method, args], text=True)
                return json.loads(out)

            absent = call('status')
            self.assertFalse(absent['running'])
            self.assertEqual(absent['radios'], [])
            self.assertEqual(absent['enabled'], False)

            (run / 'status.json').write_text('{bad json')
            broken = call('status')
            self.assertFalse(broken['running'])
            self.assertEqual(broken['radios'], [])

            (run / 'status.json').write_text(json.dumps({
                'updated': int(time.time()), 'radios': 'not-a-list', 'enabled': True,
            }))
            malformed = call('status')
            self.assertEqual(malformed['radios'], [])
            self.assertTrue(malformed['running'])
            settings = call('get_settings')
            self.assertIn('limits', settings)
            self.assertEqual(settings['radios'], {})

            (run / 'status.json').write_text(json.dumps({
                'updated': int(time.time()), 'radios': [None, {'name': 'radio0', 'up': True, 'enabled_ai': True}],
            }))
            filtered = call('status')
            self.assertEqual([r['name'] for r in filtered['radios']], ['radio0'])

    @unittest.skipUnless(BIN, 'requires a local ucode build with fs.so')
    def test_cli_status_works_without_uloop_or_nl80211_and_daemon_reports_missing(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            mod = tmp / 'mod'
            (mod / 'cortex/chanai').mkdir(parents=True)
            for rel in ('chanai.uc', 'common.uc', 'chanai/sys.uc', 'chanai/engine.uc'):
                text = (SHARE / 'ucode/cortex' / rel).read_text()
                if rel == 'common.uc':
                    text = text.replace('st.uid == 0', f'st.uid == {os.getuid()}').replace('st.uid != 0', f'st.uid != {os.getuid()}')
                (mod / 'cortex' / rel).write_text(text)
            (mod / 'uci.uc').write_text(FAKE_UCI)
            run = tmp / 'run'
            run.mkdir()
            (run / 'status.json').write_text('{bad json')
            lib = tmp / 'lib'
            lib.mkdir()
            assert BIN is not None
            b = BIN
            for so in b.parent.glob('*.so'):
                if so.name != 'uloop.so':
                    (lib / so.name).symlink_to(so)
            base = [str(b), '-L', str(lib / '*.so'), '-L', str(mod / '*.uc'),
                    str(OVERLAY / 'usr/sbin/cortex-chanai')]
            out = subprocess.check_output(base + ['status', '--run', str(run)], text=True)
            self.assertEqual(json.loads(out), {'running': False})

            daemon = subprocess.run(base + ['daemon', '--run', str(run)],
                                    capture_output=True, text=True, timeout=20)
            self.assertNotEqual(daemon.returncode, 0)
            self.assertIn('uloop module is not installed', daemon.stderr)


if __name__ == '__main__':
    unittest.main()
