"""Check the optional analytics package lifecycle hook and backend catalogs."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / 'packaging/pilot/analytics-hook.sh'


class AnalyticsHookTest(unittest.TestCase):
    def make_root(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        root = base / 'root'
        log = base / 'log'
        log.mkdir()
        for rel in ('etc/init.d', 'etc/easywrt-analytics', 'etc/config',
                    'tmp/luci-modulecache', 'var/lock', 'etc/rc.d'):
            (root / rel).mkdir(parents=True, exist_ok=True)
        for name in ('easywrt-analytics', 'rpcd'):
            script = root / 'etc/init.d' / name
            script.write_text(
                '#!/bin/sh\n'
                f'echo "{name} $*" >> "$PILOT_TEST_LOG/init.log"\n'
                'exit 0\n')
            script.chmod(0o755)
        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(root),
            'PILOT_TEST_LOG': str(log),
            'EASYWRT_PILOT_LIB': str(ROOT / 'packaging/pilot/hook-lib.sh'),
        })
        env.pop('IPKG_INSTROOT', None)
        env.pop('EASYWRT_PILOT_ACTION', None)
        return root, log, env

    def run_hook(self, action, env):
        env = env.copy()
        env['EASYWRT_PILOT_ACTION'] = action
        return subprocess.run(['/bin/sh', str(HOOK)], env=env,
                              capture_output=True, text=True)

    def test_install_does_not_enable_without_markers(self):
        root, log, env = self.make_root()
        for action in ('install', 'upgrade', 'pre-upgrade'):
            result = self.run_hook(action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('easywrt-analytics enable', (log / 'init.log').read_text())
        self.assertNotIn('easywrt-analytics restart', (log / 'init.log').read_text())
        self.assertFalse((root / 'etc/easywrt-analytics/events.enabled').exists())
        self.assertFalse((root / 'etc/easywrt-analytics/regions.enabled').exists())
        self.assertIn('rpcd reload', (log / 'init.log').read_text())

    def test_existing_marker_enables_and_removal_stops_keeps_state(self):
        root, log, env = self.make_root()
        state = root / 'etc/easywrt-analytics'
        marker = state / 'events.enabled'
        marker.write_text('1\n')
        (state / 'events.json').write_text('[{"time":1}]\n')
        before = {p.name: p.read_bytes() for p in state.iterdir()}
        result = self.run_hook('install', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        text = (log / 'init.log').read_text()
        self.assertIn('easywrt-analytics enable', text)
        self.assertIn('easywrt-analytics restart', text)
        result = self.run_hook('remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        text = (log / 'init.log').read_text()
        self.assertIn('easywrt-analytics stop', text)
        self.assertIn('easywrt-analytics disable', text)
        self.assertEqual({p.name: p.read_bytes() for p in state.iterdir()}, before)
        result = self.run_hook('post-remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_symlink_marker_never_opts_in(self):
        root, log, env = self.make_root()
        outside = root / 'outside'
        outside.write_text('1\n')
        (root / 'etc/easywrt-analytics/regions.enabled').symlink_to(outside)
        result = self.run_hook('install', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((log / 'init.log').read_text().count('easywrt-analytics enable'))


class AnalyticsCatalogTest(unittest.TestCase):
    def test_backend_catalogs_include_analytics(self):
        addons = (ROOT / 'overlay/usr/share/rpcd/ucode/easywrt-addons.uc').read_text()
        for name in ('CATALOG_IDS', 'KNOWN_IDS', 'OPTIONAL_IDS'):
            match = re.search(r'const ' + name + r'\s*=\s*\[([^]]*)\]', addons)
            self.assertIsNotNone(match, name)
            self.assertIn("'analytics'", match.group(1))
        self.assertIn("pkg: 'easywrt-addon-analytics'", addons)
        update = (ROOT / 'overlay/usr/share/ucode/cortex/update.uc').read_text()
        self.assertRegex(update, r"id:\s*'analytics',\s*pkg:\s*'easywrt-addon-analytics'")
        release = (ROOT / 'packaging/release-update.py').read_text()
        self.assertRegex(release, r"'analytics':\s*\('easywrt-addon-analytics',\s*\[NAME\]\)")
        builder = (ROOT / 'packaging/build-pilot.py').read_text()
        self.assertIn("ANALYTICS_NAME = 'easywrt-addon-analytics'", builder)
        self.assertIn("ANALYTICS_HOOK = ROOT / 'packaging/pilot/analytics-hook.sh'", builder)
        self.assertIn("('analytics', ANALYTICS_NAME", builder)
        stage = (ROOT / 'packaging/pilot/stage-install.sh').read_text()
        self.assertIn('analytics) echo easywrt-addon-analytics', stage)
        self.assertIn('easywrt-addon-analytics', stage)


if __name__ == '__main__':
    unittest.main()
