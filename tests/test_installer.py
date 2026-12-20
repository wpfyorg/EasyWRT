"""Run the installer's actual feed/registration logic against stubbed router tools."""
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
SOURCE = (ROOT / 'install.sh').read_text().removesuffix('install_easywrt\n')
STUBS = '''
installed() { [ "$present" = yes ]; }
bootstrap_files() { [ "$complete" = yes ]; }
uci() {
    case "$*" in
        '-q get luci.themes.Bootstrap') echo "$registered" ;;
        '-q get luci.themes') echo internal ;;
        *) echo "uci $*" ;;
    esac
}
feed() {
    echo "$pm $*"
    if [ "$1" = update ]; then [ "$online" = yes ]; return; fi
    present=yes
    complete=yes
}
apk() { feed "$@"; }
opkg() { feed "$@"; }
ensure_bootstrap
'''


class Bootstrap(unittest.TestCase):
    def check_feed(self, pm, present='yes', complete='yes', registered='/luci-static/bootstrap', online='yes'):
        setup = f'pm={pm}; present={present}; complete={complete}; registered={registered}; online={online}\n'
        return subprocess.run(['sh'], input=SOURCE + setup + STUBS, capture_output=True, text=True)

    def test_fallback(self):
        for pm, add, repair in [('apk', 'add', 'fix --reinstall'), ('opkg', 'install', '--force-reinstall install')]:
            with self.subTest(pm=pm):
                result = self.check_feed(pm)
                self.assertEqual((result.returncode, result.stdout), (0, ''))
                result = self.check_feed(pm, registered='')
                self.assertEqual(result.stdout, 'uci set luci.themes.Bootstrap=/luci-static/bootstrap\nuci commit luci\n')
                result = self.check_feed(pm, present='no', complete='no')
                self.assertEqual(result.returncode, 0)
                self.assertIn(f'{pm} update\n{pm} {add} luci-theme-bootstrap', result.stdout)
                result = self.check_feed(pm, complete='no')
                self.assertIn(f'{pm} {repair} luci-theme-bootstrap', result.stdout)
                result = self.check_feed(pm, present='no', online='no')
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('uci set', result.stdout)


if __name__ == '__main__':
    unittest.main()
