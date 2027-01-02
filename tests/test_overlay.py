"""Check the exact build payload and the LuCI route/ACL contract."""
import json
from pathlib import Path
import tarfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'


class OverlayTest(unittest.TestCase):
    def test_files_overlay(self):
        with tarfile.open(ROOT / 'dist/easywrt-files.tar.gz') as archive:
            self.assertCountEqual(archive.getnames(), [str(p.relative_to(OVERLAY)) for p in OVERLAY.rglob('*') if p.is_file()])
            for entry in archive:
                with self.subTest(path=entry.name):
                    self.assertEqual(entry.type, tarfile.REGTYPE)
                    self.assertFalse(entry.linkname)
                    self.assertGreater(entry.size, 0)
                    self.assertEqual(entry.mode & 0o7022, 0)
                    executable = entry.name.startswith(('etc/uci-defaults/', 'etc/init.d/', 'usr/sbin/', 'usr/libexec/'))
                    self.assertEqual(entry.mode & 0o111, 0o111 if executable else 0)
                    data = archive.extractfile(entry).read()
                    self.assertFalse(data.startswith(b'\x7fELF'))
                    self.assertEqual(data, (OVERLAY / entry.name).read_bytes())
                    if entry.name.startswith('etc/config/'):
                        self.assertIn(Path(entry.name).name, ['cortex-speedtest', 'cortex-chanai', 'cortex-latency', 'cortex-multiwan', 'easywrt', 'easywrt-admins', 'easywrt-notify', 'easywrt-wifi'])

    def test_routes(self):
        menu = {}
        for path in sorted((OVERLAY / 'usr/share/luci/menu.d').glob('*.json')):
            menu.update(json.loads(path.read_text()))
        acl = set()
        for path in (OVERLAY / 'usr/share/rpcd/acl.d').glob('*.json'):
            acl.update(json.loads(path.read_text()))
        for name in ('dashboard', 'topology', 'devices', 'clients', 'ports', 'insights', 'wifi', 'wifi/chanai', 'settings/wifi', 'settings/management'):
            self.assertIn('admin/' + name, menu)
        for name, route in menu.items():
            action = route.get('action', {})
            if action.get('type') == 'view':
                self.assertTrue((OVERLAY / 'www/luci-static/resources/view' / (action['path'] + '.js')).is_file(), name)
            for group in route.get('depends', {}).get('acl', []):
                self.assertIn(group, acl, name)

    def test_module_owned_routes_acls_and_core_services(self):
        menu_dir = OVERLAY / 'usr/share/luci/menu.d'
        core = json.loads((menu_dir / 'easywrt.json').read_text())
        for route in ('admin/settings/storage', 'admin/settings/activity',
                      'admin/settings/wifi/chanai', 'admin/settings/notify',
                      'admin/admins'):
            self.assertNotIn(route, core)
        wifi = json.loads((menu_dir / 'easywrt-wifi.json').read_text())
        self.assertEqual(list(wifi), ['admin/wifi', 'admin/settings/wifi', 'admin/channels'])
        self.assertEqual(wifi['admin/wifi']['action'], {'type': 'view', 'path': 'cortex/set/wifi'})
        self.assertEqual(wifi['admin/settings/wifi']['action'], {'type': 'alias', 'path': 'admin/wifi'})
        self.assertEqual(wifi['admin/settings/wifi']['depends']['acl'], ['easywrt-wifi'])

        activity = json.loads((menu_dir / 'easywrt-dns-activity.json').read_text())
        self.assertEqual(activity['admin/settings/activity']['depends']['acl'],
                         ['easywrt-activity'])
        storage = json.loads((menu_dir / 'easywrt-storage.json').read_text())
        self.assertEqual(storage['admin/settings/storage']['depends']['acl'],
                         ['easywrt-storage'])
        notify = json.loads((menu_dir / 'easywrt-notify.json').read_text())
        self.assertEqual(notify['admin/settings/notify']['depends']['acl'],
                         ['easywrt-notify'])
        admins_menu = json.loads((menu_dir / 'easywrt-admins.json').read_text())
        self.assertEqual(list(admins_menu), ['admin/admins'])
        self.assertEqual(admins_menu['admin/admins']['action'],
                         {'type': 'view', 'path': 'cortex/admins'})
        self.assertEqual(admins_menu['admin/admins']['depends']['acl'],
                         ['easywrt-admins'])
        chanai = json.loads((menu_dir / 'easywrt-chanai.json').read_text())
        route = chanai['admin/wifi/chanai']
        self.assertEqual(route['depends']['acl'],
                         ['easywrt-wifi', 'cortex-chanai'])
        self.assertEqual(route['depends']['fs'],
                         {'/usr/sbin/cortex-chanai': 'executable'})
        old = chanai['admin/settings/wifi/chanai']
        self.assertEqual(old['action'], {'type': 'alias', 'path': 'admin/wifi/chanai'})
        self.assertEqual(old['depends'], route['depends'])

        acl_dir = OVERLAY / 'usr/share/rpcd/acl.d'
        core_acl = json.loads((acl_dir / 'luci-app-cortex.json').read_text())['luci-app-cortex']
        for path in core_acl['read']['file']:
            self.assertNotIn('nlbwmon', path)
            self.assertNotIn('/usr/sbin/nlbw ', path)
            self.assertNotIn('/usr/share/nlbwmon/', path)
            self.assertNotIn('/usr/bin/rrdtool', path)
        self.assertNotIn('sqm', core_acl['read']['uci'])
        self.assertNotIn('sqm', core_acl['write']['uci'])
        self.assertNotIn('cortex-multiwan', core_acl['read']['uci'])
        self.assertNotIn('cortex-multiwan', core_acl['write']['uci'])
        self.assertNotIn('cortex.multiwan', core_acl['read']['ubus'])
        self.assertNotIn('cortex.multiwan', core_acl['write']['ubus'])

        traffic = json.loads((acl_dir / 'easywrt-traffic.json').read_text())['easywrt-traffic']
        self.assertTrue(any('nlbw ' in p for p in traffic['read']['file']))
        self.assertTrue(any('nlbwmon-action' in p for p in traffic['read']['file']))
        self.assertIn('/usr/share/nlbwmon/protocols', traffic['read']['file'])
        history = json.loads((acl_dir / 'easywrt-history.json').read_text())['easywrt-history']
        self.assertEqual(len(history['read']['file']), 8)
        self.assertTrue(all('rrdtool fetch' in p for p in history['read']['file']))
        sqm = json.loads((acl_dir / 'easywrt-sqm.json').read_text())['easywrt-sqm']
        self.assertEqual(sqm['read'], {'ubus': {'easywrt.sqm': ['status']}, 'uci': ['sqm']})
        self.assertEqual(sqm['write'], {'ubus': {'easywrt.sqm': ['review', 'apply', 'disable', 'recover']},
                                        'uci': ['sqm']})
        vpn_menu = json.loads((menu_dir / 'easywrt-vpn.json').read_text())
        self.assertNotIn('admin/settings/vpn', core)
        self.assertEqual(vpn_menu['admin/settings/vpn']['depends']['acl'],
                         ['easywrt-vpn'])
        vpn = json.loads((acl_dir / 'easywrt-vpn.json').read_text())['easywrt-vpn']
        self.assertEqual(vpn['read']['ubus'], {'luci.wireguard': ['getWgInstances'], 'network': ['get_proto_handlers'], 'uci': ['get', 'changes']})
        self.assertEqual(vpn['read']['file'], {'/etc/iproute2/rt_tables': ['read']})
        self.assertEqual(set(vpn['write']['ubus']['luci.wireguard']),
                         {'generateKeyPair', 'generatePsk', 'getPublicAndPrivateKeyFromPrivate'})
        self.assertNotIn('luci.wireguard', json.dumps(core_acl))
        storage_acl = json.loads((acl_dir / 'easywrt-storage.json').read_text())['easywrt-storage']
        cloud = json.loads((acl_dir / 'easywrt-cloud.json').read_text())['easywrt-cloud']
        storage_methods = storage_acl['write']['ubus']['easywrt.storage']
        for method in ('cloudStatus', 'cloudScope', 'connect', 'cloudDisconnect', 'history'):
            self.assertNotIn(method, storage_methods)
        self.assertIn('status', storage_acl['read']['ubus']['easywrt.storage'])
        self.assertEqual(cloud['read']['ubus']['easywrt.cloud'], ['status', 'summary', 'throughput', 'history_status'])
        self.assertEqual(cloud['write']['ubus']['easywrt.cloud'],
                         ['connect', 'disconnect', 'scope', 'interval', 'history', 'usage', 'throughput_opt', 'pair_start',
                          'pair_poll', 'options', 'backup_hour', 'set_passphrase', 'backup_now', 'backups', 'restore',
                          'backup_install', 'backup_install_status', 'history_settings', 'history_delete',
                          'history_restore'])

        notify_acl = json.loads((acl_dir / 'easywrt-notify.json').read_text())['easywrt-notify']
        self.assertEqual(notify_acl['read'], {'ubus': {'easywrt.notify': ['status']}})
        self.assertEqual(notify_acl['write'], {'ubus': {'easywrt.notify': ['save', 'test']}})

        admins_acl = json.loads((acl_dir / 'easywrt-admins.json').read_text())['easywrt-admins']
        self.assertEqual(admins_acl['read'], {'ubus': {'easywrt.admins': ['list', 'sessions', 'ssh_get']}, 'uci': ['easywrt-admins']})
        self.assertEqual(set(admins_acl['write']['ubus']['easywrt.admins']),
                         {'create', 'update', 'reset_password', 'delete',
                          'revoke_session', 'revoke_other_sessions', 'set_timeout',
                          'ssh_key_add', 'ssh_key_delete', 'ssh_settings_set'})
        self.assertEqual(admins_acl['write']['uci'], ['easywrt-admins'])

        services = (OVERLAY / 'usr/libexec/easywrt-services').read_text()
        for token in ('easywrt-cloud', 'easywrt-activity', 'easywrt-aps',
                      'easywrt-nlbwmon-watchdog', 'clientid', 'latency',
                      'speedtest', 'chanai', 'multiwan', 'notify', 'admins'):
            self.assertNotIn(token, services)
        self.assertIn('easywrt-update', services)
        self.assertIn('start_one live', services)
        self.assertIn('start_one block', services)


if __name__ == '__main__':
    unittest.main()
