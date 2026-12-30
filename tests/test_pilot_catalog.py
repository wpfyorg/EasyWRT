"""Verify the signed pilot catalog and its core activation wiring."""
from io import BytesIO
from pathlib import Path
import base64
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


def read_ipk(path):
    with tarfile.open(path, 'r:gz') as outer:
        files = {}
        for member in outer:
            if member.isfile():
                name = member.name[2:] if member.name.startswith('./') else member.name
                files[name] = outer.extractfile(member).read()
    meta, data = {}, {}
    with tarfile.open(fileobj=BytesIO(files['control.tar.gz']), mode='r:gz') as tar:
        for member in tar:
            if member.isfile():
                name = member.name[2:] if member.name.startswith('./') else member.name
                meta[name] = tar.extractfile(member).read()
    with tarfile.open(fileobj=BytesIO(files['data.tar.gz']), mode='r:gz') as tar:
        for member in tar:
            if member.isfile():
                name = member.name[2:] if member.name.startswith('./') else member.name
                data[name] = tar.extractfile(member).read()
    return meta, data


class PilotCatalogTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.out = Path(cls.tmp.name) / 'out'
        env = os.environ.copy()
        env.pop('APK', None)
        result = subprocess.run(
            [sys.executable, 'packaging/build-pilot.py', '--output', str(cls.out)],
            cwd=ROOT, env=env, capture_output=True, text=True)
        if result.returncode:
            raise AssertionError(result.stderr)
        cls.version = subprocess.check_output(
            ['sh', ROOT / 'install.sh', '--version'], text=True).strip()
        cls.openssl = shutil.which('openssl')
        if cls.openssl:
            cls.catalog_meta, cls.catalog_data = read_ipk(
                cls.out / f'easywrt-pilot-catalog_{cls.version}_all.ipk')
        cls.core_meta, cls.core_data = read_ipk(
            cls.out / f'luci-theme-easywrt_{cls.version}_all.ipk')

    def test_catalog_signature_and_artifact_digests(self):
        if not self.openssl:
            self.skipTest('openssl unavailable for Ed25519 verification')
        doc = json.loads(self.catalog_data['etc/easywrt/addons-catalog.json'])
        self.assertEqual(doc['schema'], 1)
        self.assertEqual(doc['core'], self.version)
        expected = {
            'speedtest': ('easywrt-addon-speedtest', ['luci-theme-easywrt']),
            'adguard': ('easywrt-addon-adguard', ['luci-theme-easywrt']),
            'usteer': ('easywrt-addon-usteer', ['luci-theme-easywrt', 'easywrt-wifi']),
            'wifi': ('easywrt-wifi', ['luci-theme-easywrt']),
            'multiap': ('easywrt-multiap', ['luci-theme-easywrt', 'easywrt-wifi']),
            'traffic': ('easywrt-addon-traffic', ['luci-theme-easywrt']),
            'latency': ('easywrt-addon-latency', ['luci-theme-easywrt']),
            'clientid': ('easywrt-addon-clientid', ['luci-theme-easywrt']),
            'chanai': ('easywrt-addon-chanai', ['luci-theme-easywrt', 'easywrt-wifi']),
            'dns-activity': ('easywrt-addon-dns-activity', ['luci-theme-easywrt']),
            'history': ('easywrt-addon-history', ['luci-theme-easywrt']),
            'analytics': ('easywrt-addon-analytics', ['luci-theme-easywrt']),
            'cloud': ('easywrt-addon-cloud', ['luci-theme-easywrt', 'easywrt-addon-storage']),
            'storage': ('easywrt-addon-storage', ['luci-theme-easywrt']),
            'sqm': ('easywrt-addon-sqm', ['luci-theme-easywrt']),
            'parental': ('easywrt-addon-parental', ['luci-theme-easywrt']),
        }
        self.assertEqual(set(doc['packages']), set(expected))
        for key, (pkg, depends) in expected.items():
            entry = doc['packages'][key]
            self.assertEqual(entry['package'], pkg)
            self.assertEqual(entry['version'], self.version)
            self.assertEqual(entry['depends'], depends)
            for kind, name in (('ipk', f'{pkg}_{self.version}_all.ipk'),):
                fmt = entry[kind]
                self.assertEqual(fmt['file'], name)
                raw = self.catalog_data[f'etc/easywrt/addons/{name}']
                self.assertEqual(fmt['size'], len(raw))
                self.assertEqual(fmt['sha256'], hashlib.sha256(raw).hexdigest())
                self.assertEqual(fmt['arch'], 'all')
        recovery = doc['recovery']
        self.assertEqual(recovery['package'], 'luci-theme-easywrt')
        raw = self.catalog_data[
            f'etc/easywrt/addons/luci-theme-easywrt_{self.version}_all.ipk']
        self.assertEqual(recovery['ipk']['size'], len(raw))
        self.assertEqual(recovery['ipk']['sha256'], hashlib.sha256(raw).hexdigest())

        pub_blob = base64.b64decode(
            self.catalog_data['etc/easywrt/addons.pub'].decode().splitlines()[1])
        sig_blob = base64.b64decode(
            self.catalog_data['etc/easywrt/addons-catalog.json.sig'].decode().splitlines()[1])
        self.assertEqual(pub_blob[:2], b'Ed')
        self.assertEqual(sig_blob[:2], b'Ed')
        self.assertEqual(pub_blob[2:10], sig_blob[2:10])
        self.assertEqual(len(pub_blob), 42)
        self.assertEqual(len(sig_blob), 74)
        openssl = self.openssl
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            der = tmp / 'pub.der'
            der.write_bytes(bytes.fromhex('302a300506032b6570032100') + pub_blob[10:])
            msg = tmp / 'catalog.json'
            msg.write_bytes(self.catalog_data['etc/easywrt/addons-catalog.json'])
            sig = tmp / 'sig.bin'
            sig.write_bytes(sig_blob[10:])
            result = subprocess.run(
                [openssl, 'pkeyutl', '-verify', '-pubin', '-inkey', str(der),
                 '-keyform', 'DER', '-rawin', '-in', str(msg), '-sigfile', str(sig)],
                capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_addon_allowlist_covers_new_optional_modules(self):
        source = (ROOT / 'overlay/usr/share/rpcd/ucode/easywrt-addons.uc').read_text()
        def values(name):
            match = re.search(r'const ' + name + r'\s*=\s*\[([^]]*)\]', source)
            self.assertIsNotNone(match, name)
            return set(re.findall(r"'([^']+)'", match.group(1)))
        new_ids = {'traffic', 'latency', 'clientid', 'chanai', 'dns-activity',
                   'history', 'analytics', 'cloud', 'storage', 'sqm', 'parental'}
        existing_optional = {'speedtest', 'adguard', 'usteer'}
        onboarding = {'wifi', 'multiap'}
        catalog_ids = values('CATALOG_IDS')
        known_ids = values('KNOWN_IDS')
        optional_ids = values('OPTIONAL_IDS')
        all_ids = new_ids | existing_optional | onboarding
        self.assertTrue(all_ids <= catalog_ids, all_ids - catalog_ids)
        self.assertTrue(all_ids <= known_ids, all_ids - known_ids)
        self.assertTrue((new_ids | existing_optional) <= optional_ids,
                        (new_ids | existing_optional) - optional_ids)
        self.assertTrue(onboarding <= known_ids)
        self.assertFalse(onboarding & optional_ids,
                         'wifi/multiap removal stays onboarding-owned, not optional removal')
        defs = set(re.findall(r"id:\s*'([^']+)'", source))
        self.assertTrue(all_ids <= defs, all_ids - defs)

    def make_root(self, existing=False):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        root = base / 'root'
        log = base / 'log'
        log.mkdir()
        for directory in ('etc/config', 'etc/uci-defaults', 'etc/init.d',
                          'sbin', 'tmp/luci-modulecache'):
            (root / directory).mkdir(parents=True)
        (root / 'sbin/uci').write_text('#!/bin/sh\nexit 0\n')
        (root / 'sbin/uci').chmod(0o755)
        defaults = root / 'etc/uci-defaults/99-easywrt'
        defaults.write_text(f'#!/bin/sh\necho defaults >> {shlex.quote(str(log / "defaults.log"))}\n')
        defaults.chmod(0o755)
        rpcd = root / 'etc/init.d/rpcd'
        rpcd.write_text(f'#!/bin/sh\necho rpcd >> {shlex.quote(str(log / "rpcd.log"))}\n')
        rpcd.chmod(0o755)
        if existing:
            (root / 'etc/config/easywrt').write_text(
                "config update 'update'\n\toption auto '1'\n")
        env = os.environ.copy()
        env['EASYWRT_ROOT'] = str(root)
        env.pop('IPKG_INSTROOT', None)
        return root, log, env

    def write_script(self, data, name):
        folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder, True)
        path = folder / name
        path.write_bytes(data)
        path.chmod(0o755)
        return path

    def test_fresh_core_hooks_mark_pending_once_and_upgrade_does_not(self):
        preinst = self.write_script(self.core_meta['preinst'], 'preinst')
        postinst = self.write_script(self.core_meta['postinst'], 'postinst')
        root, log, env = self.make_root()
        # Pre-install must see no EasyWRT config/state before package files exist.
        result = subprocess.run(['/bin/sh', str(preinst), 'install'], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((root / 'tmp/.easywrt-pilot-fresh').is_file())
        # Package extraction supplies the default config before postinst.
        (root / 'etc/config/easywrt').write_text(
            "config update 'update'\n\toption auto '1'\n")
        result = subprocess.run(['/bin/sh', str(postinst), 'configure'], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        text = (root / 'etc/config/easywrt').read_text()
        self.assertEqual(text.count("config onboarding 'onboarding'"), 1)
        self.assertIn("\toption state 'pending'", text)
        self.assertFalse((root / 'tmp/.easywrt-pilot-fresh').exists())
        self.assertIn('defaults', (log / 'defaults.log').read_text())
        self.assertIn('rpcd', (log / 'rpcd.log').read_text())

        # Upgrade with existing onboarding state never rewrites it.
        root2, log2, env2 = self.make_root(existing=True)
        config = root2 / 'etc/config/easywrt'
        config.write_text(config.read_text() +
                          "\nconfig onboarding 'onboarding'\n\toption state 'complete'\n")
        before = config.read_bytes()
        result = subprocess.run(['/bin/sh', str(preinst), 'upgrade'], env=env2,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((root2 / 'tmp/.easywrt-pilot-fresh').exists())
        result = subprocess.run(['/bin/sh', str(postinst), 'upgrade'], env=env2,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(config.read_bytes(), before)

    def test_existing_state_or_offline_root_never_marks_fresh(self):
        preinst = self.write_script(self.core_meta['preinst'], 'preinst')
        postinst = self.write_script(self.core_meta['postinst'], 'postinst')
        root, log, env = self.make_root(existing=True)
        result = subprocess.run(['/bin/sh', str(preinst), 'install'], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((root / 'tmp/.easywrt-pilot-fresh').exists())
        result = subprocess.run(['/bin/sh', str(postinst), 'install'], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('onboarding', (root / 'etc/config/easywrt').read_text())

        root, log, env = self.make_root()
        env['IPKG_INSTROOT'] = str(root.parent / 'offline')
        result = subprocess.run(['/bin/sh', str(preinst), 'install'], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((root / 'tmp/.easywrt-pilot-fresh').exists())
        result = subprocess.run(['/bin/sh', str(postinst), 'install'], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((root / 'etc/uci-defaults/99-easywrt').exists())
        self.assertFalse((log / 'defaults.log').exists())


if __name__ == '__main__':
    unittest.main()
