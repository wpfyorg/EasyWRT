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
                        self.assertIn(Path(entry.name).name, ['cortex-speedtest', 'cortex-chanai', 'cortex-latency', 'easywrt'])

    def test_routes(self):
        menu = json.loads((OVERLAY / 'usr/share/luci/menu.d/easywrt.json').read_text())
        acl = set()
        for path in (OVERLAY / 'usr/share/rpcd/acl.d').glob('*.json'):
            acl.update(json.loads(path.read_text()))
        for name in ('dashboard', 'topology', 'devices', 'clients', 'ports', 'insights', 'settings/wifi', 'settings/management'):
            self.assertIn('admin/' + name, menu)
        for name, route in menu.items():
            action = route.get('action', {})
            if action.get('type') == 'view':
                self.assertTrue((OVERLAY / 'www/luci-static/resources/view' / (action['path'] + '.js')).is_file(), name)
            for group in route.get('depends', {}).get('acl', []):
                self.assertIn(group, acl, name)


if __name__ == '__main__':
    unittest.main()
