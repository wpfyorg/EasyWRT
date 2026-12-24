"""Check the AdGuard Home pilot component boundary and core fallback contract."""
import json
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
ADGUARD = {
    'usr/libexec/easywrt-adguard-account',
    'usr/share/luci/menu.d/easywrt-adguard.json',
    'usr/share/rpcd/acl.d/easywrt-protection.json',
    'usr/share/rpcd/ucode/easywrt-protection.uc',
    'usr/share/ucode/cortex/blocking.uc',
    'www/luci-static/resources/view/cortex/set/protection.js',
}


class AdGuardComponentTest(unittest.TestCase):
    def read(self, rel):
        return (OVERLAY / rel).read_text()

    def test_manifest_files_and_owned_route(self):
        for rel in ADGUARD:
            self.assertTrue((OVERLAY / rel).is_file(), rel)
        hook = ROOT / 'packaging/pilot/adguard-hook.sh'
        self.assertTrue(hook.is_file())
        self.assertTrue(hook.stat().st_mode & 0o111)

        core_menu = json.loads(self.read('usr/share/luci/menu.d/easywrt.json'))
        self.assertNotIn('admin/settings/protection', core_menu)
        self.assertNotIn('admin/settings/activity', core_menu)
        activity_menu = json.loads(self.read('usr/share/luci/menu.d/easywrt-dns-activity.json'))
        self.assertIn('admin/settings/activity', activity_menu)
        self.assertIn('admin/settings/overview', core_menu)
        menu = json.loads(self.read('usr/share/luci/menu.d/easywrt-adguard.json'))
        self.assertEqual(list(menu), ['admin/settings/protection'])
        route = menu['admin/settings/protection']
        self.assertEqual(route['title'], 'AdGuard Home')
        self.assertEqual(route['action'], {'type': 'view', 'path': 'cortex/set/protection'})
        self.assertEqual(route['depends'], {'acl': ['luci-app-cortex', 'easywrt-protection']})

        acl = json.loads(self.read('usr/share/rpcd/acl.d/easywrt-protection.json'))
        self.assertEqual(list(acl), ['easywrt-protection'])
        self.assertEqual(acl['easywrt-protection']['read'], {'ubus': {
            'easywrt.protection': ['engine'],
            'easywrt.addons': ['adguard_service_state', 'adguard_service_review', 'adguard_job_status'],
        }})
        self.assertEqual(acl['easywrt-protection']['write'], {
            'ubus': {
                'easywrt.protection': ['snapshot', 'configure', 'toggle', 'pair', 'unpair'],
                'easywrt.addons': ['adguard_service_apply'],
            },
        })
        self.assertNotIn('file', acl['easywrt-protection']['write'])

        # DNS activity is an independent optional module that keeps the AdGuard query-log collector.
        self.assertIn('usr/libexec/easywrt-adguard.uc', {
            p.relative_to(OVERLAY).as_posix() for p in OVERLAY.rglob('*') if p.is_file()
        })
        self.assertTrue((OVERLAY / 'usr/libexec/easywrt-adguard.uc').is_file())
        self.assertTrue((OVERLAY / 'usr/libexec/easywrt-dns-control').is_file())
        self.assertTrue((OVERLAY / 'usr/share/rpcd/ucode/easywrt-activity.uc').is_file())

    def test_core_files_do_not_import_the_optional_protection_files(self):
        for path in sorted((OVERLAY / 'www/luci-static/resources').rglob('*.js')):
            rel = path.relative_to(OVERLAY).as_posix()
            if rel in ADGUARD:
                continue
            source = path.read_text()
            for forbidden in ('cortex.blocking', 'view.cortex.set.protection', 'cortex/protection'):
                self.assertNotIn(forbidden, source, rel)

        for rel in ('usr/share/rpcd/ucode/easywrt-activity.uc',
                    'usr/libexec/easywrt-adguard.uc',
                    'usr/share/rpcd/ucode/easywrt.uc'):
            source = self.read(rel)
            self.assertNotIn('cortex.blocking', source, rel)
        # Core may only check whether the optional protection plugin file exists;
        # it must not import or require the optional backend.
        core = self.read('usr/share/rpcd/ucode/easywrt.uc')
        self.assertNotIn('cortex.blocking', core)
        self.assertNotRegex(core, r"(?:import|require|from)[^\n]*easywrt-protection")

        # The protection view is the only optional view with a top-level
        # dependency on cortex.blocking (through the backend).
        backend = self.read('usr/share/rpcd/ucode/easywrt-protection.uc')
        self.assertIn("import { blocking } from 'cortex.blocking';", backend)

    def test_full_overlay_routes_resolve_to_owned_files(self):
        menu = {}
        for path in sorted((OVERLAY / 'usr/share/luci/menu.d').glob('*.json')):
            menu.update(json.loads(path.read_text()))
        acl = set()
        for path in (OVERLAY / 'usr/share/rpcd/acl.d').glob('*.json'):
            acl.update(json.loads(path.read_text()))
        self.assertIn('admin/settings/protection', menu)
        for name, route in menu.items():
            action = route.get('action', {})
            if action.get('type') == 'view':
                self.assertTrue((OVERLAY / 'www/luci-static/resources/view' / (action['path'] + '.js')).is_file(), name)
            for group in route.get('depends', {}).get('acl', []):
                self.assertIn(group, acl, name)

    def test_adguard_account_cleanup_helper_is_owned_and_safe(self):
        helper = self.read('usr/libexec/easywrt-adguard-account')
        self.assertIn('case "$1" in create|remove)', helper)
        self.assertIn('checkpw', helper)
        self.assertIn('backup', helper)
        self.assertIn('adguardhome', helper)
        self.assertNotIn('rm -rf /etc/adguardhome', helper)

    def test_lifecycle_module_and_protection_rpc_bridge(self):
        lifecycle = self.read('usr/share/ucode/cortex/adguard_lifecycle.uc')
        for name in ('export function detect(', 'export function review(', 'export function apply('):
            self.assertIn(name, lifecycle)
        self.assertIn("from 'cortex.service_ownership'", lifecycle)
        self.assertIn("from 'cortex.dns_lifecycle'", lifecycle)
        backend = self.read('usr/share/rpcd/ucode/easywrt-protection.uc')
        self.assertIn("from 'cortex.adguard_lifecycle'", backend)
        self.assertIn('loadstring(', backend)
        self.assertIn('lifecycle_apply', backend)
        self.assertIn('ownership_info', backend)


if __name__ == '__main__':
    unittest.main()
