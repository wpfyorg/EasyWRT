"""After building: python3 tests/test_overlay.py (no extraction or router needed)."""
from pathlib import Path
import tarfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
DEFAULTS = 'etc/uci-defaults/99-easywrt'
STATIC = 'www/luci-static/'
MEDIA = STATIC + 'easywrt/'
THEME = 'usr/share/ucode/luci/template/themes/easywrt/'
SOURCES = {DEFAULTS, STATIC + 'resources/menu-easywrt.js', STATIC + 'easywrt-license.txt',
           'usr/share/luci/menu.d/easywrt.json', STATIC + 'resources/view/easywrt.js',
           *(THEME + name + '.ut' for name in ('header', 'footer', 'sysauth'))}
SOURCES.update(MEDIA + css.name for css in (ROOT / 'overlay' / MEDIA).glob('*.css') if css.name != 'cascade.css')
ASSETS = {MEDIA + name for name in ('cascade.css', 'icons.svg', 'fonts/GoogleSans-Latin.woff2', 'fonts/OFL.txt')}
ASSETS.update(MEDIA + 'ifc/' + name + '.svg' for name in
              'alias bridge port tunnel vlan vpn vrf wifi-off wifi'.split())


class OverlayTest(unittest.TestCase):
    def test_files_overlay(self):
        with tarfile.open(ROOT / 'dist/easywrt-files.tar.gz', 'r:gz') as archive:
            # Exact relative names reject traversal, firmware, binaries and config overrides.
            self.assertCountEqual(archive.getnames(), SOURCES | ASSETS)
            for entry in archive.getmembers():
                with self.subTest(path=entry.name):
                    self.assertEqual(entry.type, tarfile.REGTYPE)
                    self.assertFalse(entry.linkname)
                    self.assertGreater(entry.size, 0)
                    self.assertEqual(entry.mode & 0o7022, 0, 'special bits or unsafe write access')
                    self.assertEqual(entry.mode & 0o111, 0o111 if entry.name == DEFAULTS else 0)
                    data = archive.extractfile(entry).read()
                    self.assertFalse(data.startswith(b'\x7fELF'))
                    if entry.name in SOURCES:
                        self.assertEqual(data, (ROOT / 'overlay' / entry.name).read_bytes(), 'rebuild archive')
                    elif entry.name.endswith('.woff2'):
                        self.assertEqual(data[:4], b'wOF2')
                    elif entry.name.endswith('.svg'):
                        self.assertIn(b'<svg', data)


if __name__ == '__main__':
    unittest.main()
