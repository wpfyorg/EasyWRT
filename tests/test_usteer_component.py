"""uSteer pilot component files, least-privilege ACL and backend behavior."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_usteer_lifecycle import BIN, Fixture

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
SHARE = OVERLAY / 'usr/share'

USTEER_FILES = (
    'usr/share/luci/menu.d/easywrt-usteer.json',
    'usr/share/rpcd/acl.d/easywrt-profiles.json',
    'usr/share/rpcd/ucode/easywrt-usteer.uc',
    'usr/share/ucode/cortex/usteer_lifecycle.uc',
    'www/luci-static/resources/cortex/profiles.js',
    'www/luci-static/resources/cortex/steering-form.css',
    'www/luci-static/resources/view/cortex/set/profiles.js',
)


class UsteerComponentTest(unittest.TestCase):
    def test_component_files_menu_and_acl(self):
        for rel in USTEER_FILES:
            self.assertTrue((OVERLAY / rel).is_file(), rel)
        hook = ROOT / 'packaging/pilot/usteer-hook.sh'
        self.assertTrue(hook.is_file())
        self.assertTrue(hook.stat().st_mode & 0o111)

        core = json.loads((SHARE / 'luci/menu.d/easywrt.json').read_text())
        self.assertNotIn('admin/settings/profiles', core)
        menu = json.loads((SHARE / 'luci/menu.d/easywrt-usteer.json').read_text())
        self.assertEqual(list(menu), ['admin/settings/profiles'])
        route = menu['admin/settings/profiles']
        self.assertEqual(route['title'], 'Wi-Fi Optimization')
        self.assertEqual(route['action'], {'type': 'view', 'path': 'cortex/set/profiles'})
        self.assertEqual(route['depends']['acl'], ['luci-app-cortex', 'easywrt-profiles'])

        acl = json.loads((SHARE / 'rpcd/acl.d/easywrt-profiles.json').read_text())['easywrt-profiles']
        self.assertEqual(acl['read']['ubus'], {
            'usteer': ['local_info', 'remote_info', 'get_clients', 'get_config'],
            'easywrt.usteer': ['status', 'roams'],
            'luci-rpc': ['getHostHints'],
            'easywrt.addons': ['usteer_service_state', 'usteer_service_review', 'usteer_job_status'],
        })
        self.assertEqual(acl['read']['uci'], ['wireless', 'usteer'])
        self.assertEqual(acl['write'], {'ubus': {'easywrt.addons': ['usteer_service_apply']}})
        self.assertNotIn('easywrt.aps', json.dumps(acl))

        helper = (OVERLAY / 'www/luci-static/resources/cortex/profiles.js').read_text()
        self.assertNotIn("call('easywrt', 'roams')", helper)
        self.assertIn("call('easywrt.usteer', 'status')", helper)
        self.assertIn("call('easywrt.usteer', 'roams')", helper)

        rpc = (SHARE / 'rpcd/ucode/easywrt-usteer.uc').read_text()
        for method in ('review', 'apply'):
            self.assertIn(f"{method}: {{ args: {{ action: '', choice: '', options: {{}} }}, call:", rpc)


@unittest.skipUnless(BIN, 'requires a local ucode build with fs.so')
class UsteerBackendTest(unittest.TestCase):
    def rpc_script(self, fx, source=None):
        source = source if source is not None else (SHARE / 'rpcd/ucode/easywrt-usteer.uc').read_text()
        source = source.replace("return { 'easywrt.usteer': {", "const obj = { 'easywrt.usteer': {")
        script = fx.root / 'usteer_rpc.uc'
        script.write_text(source + "\nprint(obj['easywrt.usteer'][ARGV[0]].call({args: json(ARGV[1] ?? '{}')}));\n")
        return script

    def call(self, fx, method='status', args='{}'):
        script = self.rpc_script(fx)
        return json.loads(subprocess.check_output(
            [str(BIN), '-L', str(BIN.parent / '*.so'), '-L', str(fx.mod / '*.uc'),
             str(script), method, args]))

    def test_status_exposes_ownership_detected_setup_ready_and_legacy_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = Fixture(tmp)
            s = self.call(fx)
            self.assertIs(s['config'], False)
            self.assertIs(s['service'], False)
            self.assertIsNone(s['conflict'])
            self.assertEqual(s['ownership'], {'mode': 'unknown', 'origin': None})
            self.assertIs(s['detected']['present'], False)
            self.assertIs(s['setup'], True)
            self.assertIs(s['ready'], False)

        with tempfile.TemporaryDirectory() as tmp:
            fx = Fixture(tmp, external=True)
            s = self.call(fx)
            self.assertIs(s['config'], True)
            self.assertIs(s['service'], True)
            self.assertIsNone(s['conflict'])
            self.assertEqual(s['ownership'], {'mode': 'external', 'origin': None})
            self.assertIs(s['detected']['present'], True)
            self.assertIs(s['setup'], False)
            self.assertIs(s['ready'], False)

            self.assertTrue(fx.apply('import', 'import', {'confirm': True})['ok'])
            s = self.call(fx)
            self.assertEqual(s['ownership'], {'mode': 'managed', 'origin': 'import'})
            self.assertIs(s['ready'], True)
            self.assertIs(s['setup'], False)

        with tempfile.TemporaryDirectory() as tmp:
            fx = Fixture(tmp, external=True, dawn=True)
            s = self.call(fx)
            self.assertEqual(s['conflict'], 'dawn')
            self.assertIs(s['ready'], False)

        with tempfile.TemporaryDirectory() as tmp:
            fx = Fixture(tmp, external=True)
            self.assertTrue(fx.apply('connect', 'connect', {'confirm': True})['ok'])
            s = self.call(fx)
            self.assertEqual(s['ownership'], {'mode': 'connected', 'origin': 'connect'})
            self.assertIs(s['ready'], True)

    def test_roams_reads_only_lookout_moves(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            source = (SHARE / 'rpcd/ucode/easywrt-usteer.uc').read_text()
            source = source.replace('/tmp/lookout/state.json', str(tmp / 'state.json'))
            source = source.replace("import { detect, review, apply } from 'cortex.usteer_lifecycle';",
                "function detect() { return {}; } function review() { return {}; } function apply() { return {}; }")
            source = source.replace("return { 'easywrt.usteer': {", "const obj = { 'easywrt.usteer': {")
            script = tmp / 'usteer.uc'
            script.write_text(source + "\nprint(obj['easywrt.usteer'][ARGV[0]].call({args: json(ARGV[1])}));")

            def run(method='roams'):
                return json.loads(subprocess.check_output(
                    [str(BIN), '-L', str(BIN.parent / '*.so'), script, method, '{}']))

            self.assertEqual(run(), {})
            mac = '02:aa:bb:cc:dd:ee'
            (tmp / 'state.json').write_text(json.dumps({
                'ts': 20,
                'nodes': [{'id': 'a', 'name': 'Office'}, {'id': 'b', 'name': 'Den'}],
                'devices': [{'mac': mac, 'dns': 'private', 'roams': [[15, 'a', 'b'], [17, 'a', 'a'], [21, 'b', 'a']]}],
            }))
            self.assertEqual(run(), {'ts': 20, 'moves': [
                {'ts': 15, 'mac': mac.upper(), 'from': 'Office', 'to': 'Den'}]})


if __name__ == '__main__':
    unittest.main()
