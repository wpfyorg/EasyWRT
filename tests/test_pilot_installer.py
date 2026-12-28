"""Exercise the opt-in pilot preflight/staging helper on isolated roots."""
from pathlib import Path
import base64
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
HELPER = ROOT / 'packaging/pilot/stage-install.sh'
VERSION_OLD = '1.1.0-r19'
VERSION_NEW = '1.1.0-r20'
BASE_PACKAGES = {
    'luci-base': '25.12.0',
    'luci-mod-status': '25.12.0',
    'usign': '2020.05.26',
}
PACKAGES = (
    ('luci-theme-easywrt', 'luci-base, usign'),
    ('easywrt-wifi', 'luci-theme-easywrt'),
    ('easywrt-multiap', 'luci-theme-easywrt, easywrt-wifi'),
    ('easywrt-addon-speedtest', 'luci-theme-easywrt'),
    ('easywrt-addon-adguard', 'luci-theme-easywrt'),
    ('easywrt-addon-usteer', 'luci-theme-easywrt, easywrt-wifi'),
    ('easywrt-addon-traffic', 'luci-theme-easywrt'),
    ('easywrt-addon-latency', 'luci-theme-easywrt'),
    ('easywrt-addon-clientid', 'luci-theme-easywrt'),
    ('easywrt-addon-chanai', 'luci-theme-easywrt, easywrt-wifi'),
    ('easywrt-addon-dns-activity', 'luci-theme-easywrt'),
    ('easywrt-addon-history', 'luci-theme-easywrt'),
    ('easywrt-addon-analytics', 'luci-theme-easywrt'),
    ('easywrt-addon-cloud', 'luci-theme-easywrt, easywrt-addon-storage'),
    ('easywrt-addon-storage', 'luci-theme-easywrt'),
    ('easywrt-addon-sqm', 'luci-theme-easywrt'),
    ('easywrt-addon-vpn', 'luci-theme-easywrt'),
    ('easywrt-addon-multiwan', 'luci-theme-easywrt'),
    ('easywrt-addon-notify', 'luci-theme-easywrt'),
    ('easywrt-pilot-catalog', 'luci-theme-easywrt'),
)
NOOP = b'#!/bin/sh\nexit 0\n'
JSONFILTER = r'''#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
path = args[args.index('-i') + 1]
expr = args[args.index('-e') + 1]
doc = json.load(open(path))
cur = doc
rest = expr[1:]
for match in __import__('re').finditer(r"\.([A-Za-z0-9_-]+)|\[['\"]([^'\"]+)['\"]\]", rest):
    key = match.group(1) or match.group(2)
    cur = cur[key]
if isinstance(cur, bool):
    print('true' if cur else 'false')
elif isinstance(cur, (dict, list)):
    print(json.dumps(cur))
else:
    print(cur)
'''
# A full catalog check starts jsonfilter nearly 100 times. Avoid a Python startup per field.
if shutil.which('jq'):
    JSONFILTER = '''#!/bin/sh
[ "$1" = -i ] && [ "$3" = -e ] || exit 1
exec jq -r --arg expr "$4" '
    getpath([$expr | scan("[A-Za-z0-9_-]+")]) |
    if . == null then error("missing field") else . end
' "$2"
'''
USIGN = '''#!/usr/bin/env python3
import base64, pathlib, subprocess, sys, tempfile
args = sys.argv[1:]
pub = pathlib.Path(args[args.index('-p') + 1])
msg = pathlib.Path(args[args.index('-m') + 1])
sig = pathlib.Path(args[args.index('-x') + 1])
pub_blob = base64.b64decode(pub.read_text().splitlines()[1])
sig_blob = base64.b64decode(sig.read_text().splitlines()[1])
if pub_blob[:2] != b'Ed' or sig_blob[:2] != b'Ed' or pub_blob[2:10] != sig_blob[2:10]:
    sys.exit(1)
with tempfile.TemporaryDirectory() as tmp:
    tmp = pathlib.Path(tmp)
    der = tmp / 'pub.der'
    der.write_bytes(bytes.fromhex('302a300506032b6570032100') + pub_blob[10:])
    raw = tmp / 'sig.bin'
    raw.write_bytes(sig_blob[10:])
    result = subprocess.run(
        ['openssl', 'pkeyutl', '-verify', '-pubin', '-inkey', str(der),
         '-keyform', 'DER', '-rawin', '-in', str(msg), '-sigfile', str(raw)],
        capture_output=True)
    sys.exit(result.returncode)
'''
OPKG = '''#!/usr/bin/env python3
import os, pathlib, re, sys
root = pathlib.Path(os.environ['EASYWRT_ROOT'])
state = root / '.test-installed'
log = pathlib.Path(os.environ['TEST_LOG']) / 'opkg.log'
args = sys.argv[1:]
def read():
    data = {}
    if state.exists():
        for line in state.read_text().splitlines():
            if line.strip():
                name, ver = line.split()
                data[name] = ver
    return data
def write(data):
    state.write_text(''.join(f'{k} {v}\\n' for k, v in sorted(data.items())))
if args and args[0] == 'status':
    data = read()
    pkg = args[1]
    if pkg not in data:
        sys.exit(1)
    print(f'Package: {pkg}\\nStatus: install user installed\\nVersion: {data[pkg]}')
    sys.exit(0)
with log.open('a') as handle:
    handle.write(' '.join(args) + '\\n')
data = read()
for arg in args:
    if arg in ('install', '--force-downgrade'):
        continue
    match = re.match(r'(.+)_(.+)_all\\.ipk$', pathlib.Path(arg).name)
    if not match:
        sys.exit(2)
    data[match.group(1)] = match.group(2)
write(data)
'''


def load_builder():
    spec = importlib.util.spec_from_file_location(
        'build_pilot_installer_test', ROOT / 'packaging/build-pilot.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


BUILDER = load_builder()


def make_fixture(base, version, *, missing_dep=False):
    out = base / f'fixture-{version}' / ('baddep' if missing_dep else 'ok')
    out.mkdir(parents=True)
    packages = {}
    for name, depends in PACKAGES:
        if missing_dep and name == 'easywrt-wifi':
            depends += ', missing-easywrt-test-dep'
        path = out / f'{name}_{version}_all.ipk'
        BUILDER.build_ipk(
            path, name, version, depends, f'Fixture {name}', {
                f'usr/share/easywrt-fixture/{name}': f'{name} {version}\n'.encode(),
            }, {'postinst': NOOP, 'prerm': NOOP, 'postrm': NOOP})
        packages[name] = path
    entries = {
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
        'vpn': ('easywrt-addon-vpn', ['luci-theme-easywrt']),
        'multiwan': ('easywrt-addon-multiwan', ['luci-theme-easywrt']),
        'notify': ('easywrt-addon-notify', ['luci-theme-easywrt']),
    }
    catalog = {
        'schema': 1,
        'core': version,
        'packages': {},
        'recovery': {'package': 'luci-theme-easywrt'},
    }
    for key, (name, depends) in entries.items():
        path = packages[name]
        catalog['packages'][key] = {
            'package': name,
            'version': version,
            'depends': depends,
            'ipk': BUILDER.format_entry(path),
        }
    catalog['recovery']['ipk'] = BUILDER.format_entry(packages['luci-theme-easywrt'])
    catalog_bytes = (json.dumps(catalog, indent=2, sort_keys=True) + '\n').encode()
    signed = BUILDER.sign_catalog(catalog_bytes, base / f'sign-{version}-{missing_dep}')
    if signed is None:
        raise unittest.SkipTest('openssl unavailable for fixture signing')
    pub, sig = signed
    catalog_files = {
        'etc/easywrt/addons-catalog.json': catalog_bytes,
        'etc/easywrt/addons-catalog.json.sig': sig,
        'etc/easywrt/addons.pub': pub,
    }
    BUILDER.build_ipk(
        out / f'easywrt-pilot-catalog_{version}_all.ipk',
        'easywrt-pilot-catalog', version, 'luci-theme-easywrt',
        'Fixture catalog', catalog_files,
        {'postinst': NOOP, 'prerm': NOOP, 'postrm': NOOP})
    return out, catalog_files


def rewrite_catalog_pkg(directory, version, files):
    BUILDER.build_ipk(
        directory / f'easywrt-pilot-catalog_{version}_all.ipk',
        'easywrt-pilot-catalog', version, 'luci-theme-easywrt',
        'Fixture catalog', files,
        {'postinst': NOOP, 'prerm': NOOP, 'postrm': NOOP})


class PilotInstallerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix='pilot-installer ')
        cls.addClassCleanup(cls.tmp.cleanup)
        base = Path(cls.tmp.name)
        cls.old, cls.old_catalog = make_fixture(base, VERSION_OLD)
        cls.new, cls.new_catalog = make_fixture(base, VERSION_NEW)
        cls.baddep, _ = make_fixture(base, VERSION_NEW, missing_dep=True)

    def copy_artifacts(self, source):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        target = Path(tmp.name) / 'artifacts'
        shutil.copytree(source, target)
        return target

    def make_root(self, installed=None, config=None, trust=False):
        tmp = tempfile.TemporaryDirectory(prefix='pilot root ')
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        root = base / 'root'
        bin_dir = base / 'bin'
        log = base / 'log'
        for directory in ('etc/config', 'tmp'):
            (root / directory).mkdir(parents=True)
        bin_dir.mkdir()
        log.mkdir()
        for name, script in (('jsonfilter', JSONFILTER), ('usign', USIGN),
                             ('opkg', OPKG)):
            path = bin_dir / name
            path.write_text(script)
            os.chmod(path, 0o755)
        state = dict(BASE_PACKAGES)
        if installed:
            state.update(installed)
        (root / '.test-installed').write_text(
            ''.join(f'{k} {v}\n' for k, v in sorted(state.items())))
        if config is not None:
            (root / 'etc/config/easywrt').write_text(config)
        if trust:
            (root / 'etc/easywrt-aps').mkdir()
            (root / 'etc/easywrt-aps/trust-test').write_text('trusted-ap\n')
        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(root),
            'TEST_LOG': str(log),
            'PATH': f'{bin_dir}:{env["PATH"]}',
        })
        env.pop('EASYWRT_PM', None)
        return root, log, env

    def run_helper(self, action, *args, env):
        return subprocess.run(
            ['/bin/sh', str(HELPER), action, '--pm', 'opkg', *args],
            env=env, capture_output=True, text=True)

    def installed_state(self, root):
        data = {}
        for line in (root / '.test-installed').read_text().splitlines():
            if line.strip():
                name, ver = line.split()
                data[name] = ver
        return data

    def log_lines(self, log):
        path = log / 'opkg.log'
        return path.read_text().splitlines() if path.exists() else []

    def test_preflight_classifies_fresh_upgrade_restored_without_mutation(self):
        fresh_root, fresh_log, fresh_env = self.make_root()
        result = self.run_helper('preflight', '--artifacts', str(self.new),
                                 '--mode', 'full', env=fresh_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('state: fresh', result.stdout)
        self.assertIn(f'version: {VERSION_NEW}', result.stdout)
        self.assertFalse((fresh_root / 'etc/config/easywrt').exists())
        self.assertEqual(self.log_lines(fresh_log), [])

        upgrade_root, upgrade_log, upgrade_env = self.make_root(
            installed={'luci-theme-easywrt': VERSION_OLD},
            config="config onboarding 'onboarding'\n\toption state 'complete'\n",
            trust=True)
        before = (upgrade_root / 'etc/config/easywrt').read_bytes()
        result = self.run_helper('preflight', '--artifacts', str(self.new),
                                 '--mode', 'full', env=upgrade_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('state: upgrade', result.stdout)
        self.assertEqual((upgrade_root / 'etc/config/easywrt').read_bytes(), before)
        self.assertEqual(self.log_lines(upgrade_log), [])

        restored_root, restored_log, restored_env = self.make_root(
            config="config onboarding 'onboarding'\n\toption state 'skipped'\n",
            trust=True)
        before = (restored_root / 'etc/config/easywrt').read_bytes()
        result = self.run_helper('preflight', '--artifacts', str(self.new),
                                 '--mode', 'core', env=restored_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('state: restored', result.stdout)
        self.assertEqual((restored_root / 'etc/config/easywrt').read_bytes(), before)
        self.assertEqual(self.log_lines(restored_log), [])

    def test_checksum_mismatch_refused_before_mutation(self):
        artifacts = self.copy_artifacts(self.new)
        speedtest = artifacts / f'easywrt-addon-speedtest_{VERSION_NEW}_all.ipk'
        speedtest.write_bytes(speedtest.read_bytes() + b'tamper')
        root, log, env = self.make_root(
            installed={'luci-theme-easywrt': VERSION_OLD},
            config="config onboarding 'onboarding'\n\toption state 'complete'\n",
            trust=True)
        before = (root / 'etc/config/easywrt').read_bytes()
        result = self.run_helper('preflight', '--artifacts', str(artifacts),
                                 '--mode', 'full', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('checksum mismatch', result.stderr)
        self.assertEqual(self.log_lines(log), [])
        self.assertEqual((root / 'etc/config/easywrt').read_bytes(), before)
        stage = Path(root).parent / 'stage'
        result = self.run_helper('stage', '--artifacts', str(artifacts),
                                 '--stage', str(stage), '--mode', 'full', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(stage.exists())
        self.assertEqual(self.log_lines(log), [])

    def test_tampered_catalog_and_signature_refused(self):
        artifacts = self.copy_artifacts(self.new)
        files = dict(self.new_catalog)
        files['etc/easywrt/addons-catalog.json'] += b'\n'
        rewrite_catalog_pkg(artifacts, VERSION_NEW, files)
        root, log, env = self.make_root()
        result = self.run_helper('preflight', '--artifacts', str(artifacts),
                                 '--mode', 'full', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('catalog signature invalid', result.stderr)
        self.assertEqual(self.log_lines(log), [])

        artifacts = self.copy_artifacts(self.new)
        files = dict(self.new_catalog)
        lines = files['etc/easywrt/addons-catalog.json.sig'].decode().splitlines()
        blob = bytearray(base64.b64decode(lines[1]))
        blob[-1] ^= 0x01
        files['etc/easywrt/addons-catalog.json.sig'] = (
            lines[0] + '\n' + base64.b64encode(bytes(blob)).decode() + '\n').encode()
        rewrite_catalog_pkg(artifacts, VERSION_NEW, files)
        result = self.run_helper('preflight', '--artifacts', str(artifacts),
                                 '--mode', 'full', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('catalog signature invalid', result.stderr)
        self.assertEqual(self.log_lines(log), [])

    def test_missing_artifact_and_missing_dependency_refused(self):
        artifacts = self.copy_artifacts(self.new)
        (artifacts / f'easywrt-wifi_{VERSION_NEW}_all.ipk').unlink()
        root, log, env = self.make_root()
        result = self.run_helper('preflight', '--artifacts', str(artifacts),
                                 '--mode', 'full', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('missing artifact', result.stderr)
        self.assertEqual(self.log_lines(log), [])

        result = self.run_helper('preflight', '--artifacts', str(self.baddep),
                                 '--mode', 'full', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('missing dependency missing-easywrt-test-dep', result.stderr)
        self.assertEqual(self.log_lines(log), [])
        self.assertFalse((root / 'etc/config/easywrt').exists())

    def test_no_mutation_before_confirmation_and_partial_staging_refused(self):
        root, log, env = self.make_root(
            installed={'luci-theme-easywrt': VERSION_OLD},
            config="config onboarding 'onboarding'\n\toption state 'complete'\n",
            trust=True)
        before = (root / 'etc/config/easywrt').read_bytes()
        stage = Path(root).parent / 'stage'
        result = self.run_helper('stage', '--artifacts', str(self.new),
                                 '--stage', str(stage), '--mode', 'full', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.log_lines(log), [])
        self.assertEqual((root / 'etc/config/easywrt').read_bytes(), before)

        result = self.run_helper('apply', '--stage', str(stage), env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('--confirm', result.stderr)
        self.assertEqual(self.log_lines(log), [])

        partial = Path(root).parent / 'partial'
        (partial / 'packages').mkdir(parents=True)
        result = self.run_helper('apply', '--stage', str(partial), '--confirm', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('partial staging refused', result.stderr)
        result = self.run_helper('stage', '--artifacts', str(self.new),
                                 '--stage', str(partial), '--mode', 'full', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('partial staging directory exists', result.stderr)
        self.assertTrue(partial.is_dir())
        self.assertEqual(self.log_lines(log), [])

        corrupt = Path(root).parent / 'corrupt'
        shutil.copytree(stage, corrupt)
        staged = corrupt / 'packages' / f'easywrt-addon-adguard_{VERSION_NEW}_all.ipk'
        staged.write_bytes(staged.read_bytes() + b'tamper')
        result = self.run_helper('apply', '--stage', str(corrupt), '--confirm', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('checksum mismatch', result.stderr)
        self.assertEqual(self.log_lines(log), [])
        self.assertEqual((root / 'etc/config/easywrt').read_bytes(), before)

        stale_root, stale_log, stale_env = self.make_root()
        stale_stage = Path(stale_root).parent / 'stale-stage'
        result = self.run_helper('stage', '--artifacts', str(self.new),
                                 '--stage', str(stale_stage), '--mode', 'full',
                                 env=stale_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        # Simulate another installer changing the target after staging.
        (stale_root / '.test-installed').write_text(
            ''.join(f'{k} {v}\n' for k, v in sorted({
                **BASE_PACKAGES, 'luci-theme-easywrt': VERSION_OLD,
            }.items())))
        result = self.run_helper('apply', '--stage', str(stale_stage),
                                 '--confirm', env=stale_env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('stale', result.stderr)
        self.assertEqual(self.log_lines(stale_log), [])

    def test_fresh_upgrade_restored_apply_preserves_state(self):
        fresh_root, fresh_log, fresh_env = self.make_root()
        stage = Path(fresh_root).parent / 'fresh-stage'
        result = self.run_helper('stage', '--artifacts', str(self.new),
                                 '--stage', str(stage), '--mode', 'core', env=fresh_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=fresh_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.installed_state(fresh_root)['luci-theme-easywrt'],
                         VERSION_NEW)
        self.assertEqual(len(self.log_lines(fresh_log)), 1)
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=fresh_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('already installed', result.stdout)
        self.assertEqual(len(self.log_lines(fresh_log)), 1)

        for state in ('complete', 'skipped'):
            with self.subTest(upgrade_state=state):
                config = (f"config onboarding 'onboarding'\n"
                          f"\toption state '{state}'\n\toption step '7'\n")
                root, log, env = self.make_root(
                    installed={'luci-theme-easywrt': VERSION_OLD},
                    config=config, trust=True)
                stage = Path(root).parent / 'upgrade-stage'
                result = self.run_helper('stage', '--artifacts', str(self.new),
                                         '--stage', str(stage), '--mode', 'full', env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                result = self.run_helper('apply', '--stage', str(stage),
                                         '--confirm', env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                installed = self.installed_state(root)
                for name, _ in PACKAGES:
                    self.assertEqual(installed.get(name), VERSION_NEW, name)
                self.assertEqual((root / 'etc/config/easywrt').read_text(), config)
                self.assertEqual((root / 'etc/easywrt-aps/trust-test').read_text(),
                                 'trusted-ap\n')
                self.assertNotIn('pending', (root / 'etc/config/easywrt').read_text())

        config = "config onboarding 'onboarding'\n\toption state 'skipped'\n"
        root, log, env = self.make_root(config=config, trust=True)
        stage = Path(root).parent / 'restored-stage'
        result = self.run_helper('stage', '--artifacts', str(self.new),
                                 '--stage', str(stage), '--mode', 'core', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('(restored)', result.stdout)
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.installed_state(root)['luci-theme-easywrt'], VERSION_NEW)
        self.assertEqual((root / 'etc/config/easywrt').read_text(), config)
        self.assertEqual((root / 'etc/easywrt-aps/trust-test').read_text(),
                         'trusted-ap\n')
        self.assertNotIn('pending', (root / 'etc/config/easywrt').read_text())

    def test_core_only_refuses_mixed_split_versions_before_mutation(self):
        config = "config onboarding 'onboarding'\n\toption state 'complete'\n"
        root, log, env = self.make_root(
            installed={'luci-theme-easywrt': VERSION_OLD,
                       'easywrt-wifi': VERSION_OLD},
            config=config, trust=True)
        result = self.run_helper('preflight', '--artifacts', str(self.new),
                                 '--mode', 'core', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('core-only set', result.stderr)
        self.assertIn('easywrt-wifi', result.stderr)
        self.assertIn('--mode full', result.stderr)
        self.assertEqual(self.log_lines(log), [])

        stage = Path(root).parent / 'mixed-stage'
        result = self.run_helper('stage', '--artifacts', str(self.new),
                                 '--stage', str(stage), '--mode', 'core', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('--mode full', result.stderr)
        self.assertFalse(stage.exists())
        self.assertEqual(self.log_lines(log), [])

        clean_root, clean_log, clean_env = self.make_root(
            installed={'luci-theme-easywrt': VERSION_OLD},
            config=config, trust=True)
        clean_stage = Path(clean_root).parent / 'clean-stage'
        result = self.run_helper('stage', '--artifacts', str(self.new),
                                 '--stage', str(clean_stage), '--mode', 'core',
                                 env=clean_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        (clean_root / '.test-installed').write_text(
            ''.join(f'{k} {v}\n' for k, v in sorted({
                **BASE_PACKAGES,
                'luci-theme-easywrt': VERSION_OLD,
                'easywrt-wifi': VERSION_OLD,
            }.items())))
        result = self.run_helper('apply', '--stage', str(clean_stage),
                                 '--confirm', env=clean_env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('core-only set', result.stderr)
        self.assertEqual(self.log_lines(clean_log), [])

        only_root, only_log, only_env = self.make_root(
            installed={'luci-theme-easywrt': VERSION_OLD},
            config=config, trust=True)
        only_stage = Path(only_root).parent / 'only-stage'
        result = self.run_helper('stage', '--artifacts', str(self.new),
                                 '--stage', str(only_stage), '--mode', 'core',
                                 env=only_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.run_helper('apply', '--stage', str(only_stage),
                                 '--confirm', env=only_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.installed_state(only_root)['luci-theme-easywrt'],
                         VERSION_NEW)

    def test_rollback_path_uses_previous_staged_signed_set(self):
        root, log, env = self.make_root(
            installed={name: VERSION_OLD for name, _ in PACKAGES},
            config="config onboarding 'onboarding'\n\toption state 'complete'\n",
            trust=True)
        config = (root / 'etc/config/easywrt').read_bytes()
        old_stage = Path(root).parent / 'old-stage'
        new_stage = Path(root).parent / 'new-stage'
        for source, stage, mode in ((self.old, old_stage, 'full'),
                                    (self.new, new_stage, 'full')):
            result = self.run_helper('stage', '--artifacts', str(source),
                                     '--stage', str(stage), '--mode', mode, env=env)
            self.assertEqual(result.returncode, 0, result.stderr)
        result = self.run_helper('apply', '--stage', str(new_stage),
                                 '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.installed_state(root)['luci-theme-easywrt'], VERSION_NEW)

        result = self.run_helper('rollback', '--stage', str(old_stage), env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('--confirm', result.stderr)
        before_lines = len(self.log_lines(log))
        result = self.run_helper('rollback', '--stage', str(old_stage),
                                 '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(any('--force-downgrade install' in line
                            for line in self.log_lines(log)[before_lines:]))
        installed = self.installed_state(root)
        for name, _ in PACKAGES:
            self.assertEqual(installed.get(name), VERSION_OLD, name)
        self.assertEqual((root / 'etc/config/easywrt').read_bytes(), config)
        self.assertEqual((root / 'etc/easywrt-aps/trust-test').read_text(),
                         'trusted-ap\n')


if __name__ == '__main__':
    unittest.main()
