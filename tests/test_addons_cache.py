"""Package inventory and catalog caches stay fresh and avoid repeated spawns."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import time
import unittest

from tests.test_addons_ops import BINS, Fixture, _SHARED_TOOL

SPAWN_PREFIXES = ('info ', 'list -I ', 'status ', 'pmc ', 'usign ')


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class PackageInventoryCacheTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.exe = BINS[-1]
        self.tick = 0
        self.fx = Fixture(self.tmp / 'initial')

    def tearDown(self):
        self.fx.close()
        self.folder.cleanup()

    def fresh(self, manager):
        self.fx.close()
        sub = self.tmp / manager
        sub.mkdir(parents=True, exist_ok=True)
        self.fx = Fixture(sub)
        self.fx.df_tool()
        doc = self.fx.build_catalog(packages=('speedtest',))
        self.fx.write_catalog(doc)
        for path in (self.fx.catalog, self.fx.catalog_sig, self.fx.pubkey):
            self.touch_old(path)
        self.fx.set_packages({'luci-theme-easywrt': '1.1.0-r19'})
        self.fx.apk_lock.write_text('')
        self.setup_manager(manager)

    def touch_old(self, path):
        self.tick += 1
        stamp = time.time() - 30 + self.tick
        os.utime(path, (stamp, stamp))

    def write_aged(self, path, text):
        path.write_text(text)
        self.touch_old(path)

    def setup_manager(self, manager):
        if manager == 'opkg':
            self.fx.apk.unlink()
        real = self.fx.tmp / 'real-usign'
        real.mkdir()
        (real / 'usign').symlink_to(_SHARED_TOOL)
        self.fx.usign.unlink()
        self.fx.usign.write_text(
            '#!/bin/sh\n'
            f"printf 'usign %s\\n' \"$*\" >> {shlex.quote(str(self.fx.calls))}\n"
            f'exec {shlex.quote(str(real / "usign"))} "$@"\n')
        self.fx.usign.chmod(0o700)
        self.output = self.fx.tmp / 'pmc-output'
        self.db = self.fx.apk_db if manager == 'apk' else self.fx.opkg_db
        self.fx.pmc.write_text(
            '#!/bin/sh\n'
            f"printf 'pmc %s\\n' \"$*\" >> {shlex.quote(str(self.fx.calls))}\n"
            f'cat {shlex.quote(str(self.output))}\n')
        self.fx.pmc.chmod(0o700)

    def db_text(self, packages):
        return json.dumps([{'name': name, 'version': version}
                           for name, version in packages.items()])

    def write_db(self, text):
        self.output.write_text(text)
        self.db.write_text(text)
        self.touch_old(self.db)

    def spawns(self):
        if not self.fx.calls.exists():
            return []
        return [line for line in self.fx.calls.read_text().splitlines()
                if line.startswith(SPAWN_PREFIXES)]

    def run_sequence(self, steps):
        calls = self.fx.tmp / 'calls.json'
        calls.write_text(json.dumps(steps))
        driver = (
            f"let reqs = json(readfile({json.dumps(str(calls))}) ?? '[]');\n"
            "let out = [];\n"
            "for (let r in reqs) {\n"
            "  if (r[0] == 'write') { writefile(r[1], r[2]); continue; }\n"
            "  push(out, methods[r[0]].call({args: r[1]}));\n"
            "}\n"
            "print(sprintf('%J', out));\n")
        script = self.fx.tmp / 'addons-multi.uc'
        script.write_text(self.fx.source(driver))
        cmd = [str(self.exe), '-L', str(self.exe.parent / '*.so'), str(script)]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_repeated_inventory_is_cached_and_db_changes_are_seen(self):
        for manager in ('apk', 'opkg'):
            with self.subTest(manager=manager):
                self.fresh(manager)
                base = {'luci-theme-easywrt': '1.1.0-r19'}
                installed = dict(base, **{'easywrt-addon-speedtest': '1.1.0-r19'})
                upgraded = dict(base, **{'easywrt-addon-speedtest': '1.1.0-r20'})
                self.write_db(self.db_text(base))
                if self.fx.calls.exists():
                    self.fx.calls.unlink()
                # Both files get the same content; the second write is the pmc output.
                steps = [
                    ['inventory', {}],
                    ['inventory', {}],
                    ['write', str(self.db), self.db_text(installed)],
                    ['write', str(self.output), self.db_text(installed)],
                    ['inventory', {}],
                    ['write', str(self.db), self.db_text(upgraded)],
                    ['write', str(self.output), self.db_text(upgraded)],
                    ['inventory', {}],
                    ['write', str(self.db), self.db_text(base)],
                    ['write', str(self.output), self.db_text(base)],
                    ['inventory', {}],
                ]
                invs = self.run_sequence(steps)
                self.assertEqual(len(invs), 5)
                self.assertEqual(invs[0], invs[1])
                self.assertTrue(invs[0]['capabilities']['install'])
                pkg = {p['id']: p for p in invs[0]['packages']}['speedtest']
                self.assertFalse(pkg['installed'])
                spawns = self.spawns()
                self.assertEqual(spawns.count('pmc list-installed'), 4, spawns)
                self.assertEqual(sum(1 for s in spawns if s.startswith('usign ')), 1, spawns)
                self.assertFalse(any(s.startswith(('info ', 'list -I ', 'status ')) for s in spawns), spawns)

                pkg = {p['id']: p for p in invs[2]['packages']}['speedtest']
                self.assertTrue(pkg['installed'])
                self.assertEqual(pkg['version'], '1.1.0-r19')
                # Same-size upgrade in the same stat second must still be seen.
                pkg = {p['id']: p for p in invs[3]['packages']}['speedtest']
                self.assertEqual(pkg['version'], '1.1.0-r20')
                pkg = {p['id']: p for p in invs[4]['packages']}['speedtest']
                self.assertFalse(pkg['installed'])

    def test_change_in_the_second_of_the_read_is_seen_later(self):
        self.fresh('apk')
        texts = [self.db_text({'easywrt-addon-speedtest': version}) for version in ('1.1.0-r19', '1.1.0-r20')]
        self.write_db(texts[0])
        script = self.fx.tmp / 'addons-second.uc'
        script.write_text(self.fx.source(f"""
let texts = {json.dumps(texts)};
function put(text) {{ writefile({json.dumps(str(self.db))}, text); writefile({json.dumps(str(self.output))}, text); }}
function tick() {{ let t = time(); while (time() == t); }}
let mgr = manager();
tick();
put(texts[0]);
installed_pkg_map(mgr);
put(texts[1]);
tick();
for (let p in build_inventory().packages) if (p.id == 'speedtest') print(p.version);
"""))
        result = subprocess.run([str(self.exe), '-L', str(self.exe.parent / '*.so'), str(script)],
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.stdout, '1.1.0-r20', result.stderr)

    def test_catalog_signature_change_is_reverified_and_bad_one_rejected(self):
        self.fresh('apk')
        self.write_db(self.db_text({'luci-theme-easywrt': '1.1.0-r19'}))
        good_sig = self.fx.catalog_sig.read_text()
        if self.fx.calls.exists():
            self.fx.calls.unlink()

        first, second = self.run_sequence([['inventory', {}], ['inventory', {}]])
        self.assertTrue(first['capabilities']['install'])
        self.assertEqual(second, first)
        self.assertEqual(sum(1 for s in self.spawns() if s.startswith('usign ')), 1, self.spawns())

        self.write_aged(self.fx.catalog_sig, 'bad-signature')
        self.fx.calls.unlink()
        bad1, bad2 = self.run_sequence([['inventory', {}], ['inventory', {}]])
        for inv in (bad1, bad2):
            self.assertFalse(inv['capabilities']['install'])
            pkg = {p['id']: p for p in inv['packages']}['speedtest']
            self.assertFalse(pkg['available'])
        # A failed verification is not cached: both calls verify again.
        self.assertEqual(sum(1 for s in self.spawns() if s.startswith('usign ')), 2, self.spawns())

        self.write_aged(self.fx.catalog_sig, good_sig)
        self.fx.calls.unlink()
        restored, _ = self.run_sequence([['inventory', {}], ['inventory', {}]])
        self.assertTrue(restored['capabilities']['install'])
        self.assertEqual(sum(1 for s in self.spawns() if s.startswith('usign ')), 1, self.spawns())

        # A changed catalog is verified again and the new catalog is used.
        doc = self.fx.build_catalog(version='1.1.0-r20', packages=('speedtest',))
        self.fx.write_catalog(doc)
        for path in (self.fx.catalog, self.fx.catalog_sig, self.fx.pubkey):
            self.touch_old(path)
        self.fx.calls.unlink()
        changed, _ = self.run_sequence([['inventory', {}], ['inventory', {}]])
        self.assertTrue(changed['capabilities']['install'])
        self.assertEqual(sum(1 for s in self.spawns() if s.startswith('usign ')), 1, self.spawns())
        pkg = {p['id']: p for p in changed['packages']}['speedtest']
        self.assertTrue(pkg['available'])


if __name__ == '__main__':
    unittest.main()
