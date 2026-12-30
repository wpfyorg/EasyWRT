"""Exercise single-command set staging, rollback and preflight guards."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

from tests.test_pilot_installer import (
    BASE_PACKAGES, BUILDER, JSONFILTER, OPKG, PACKAGES, USIGN,
    VERSION_NEW, VERSION_OLD,
)

ROOT = Path(__file__).resolve().parents[1]
HELPER = ROOT / 'packaging/pilot/stage-install.sh'
NOOP = b'#!/bin/sh\nexit 0\n'


def make_opkg_fixture(base, version, *, tag='ok', overlap=False, bad_file=None):
    out = base / f'opkg-{version}-{tag}'
    out.mkdir(parents=True)
    packages = {}
    for name, depends in PACKAGES:
        files = {f'usr/share/easywrt-fixture/{name}': f'{name} {version}\n'.encode()}
        if overlap and name in ('easywrt-wifi', 'easywrt-addon-speedtest'):
            files['usr/share/easywrt-fixture/shared'] = b'shared\n'
        path = out / f'{name}_{version}_all.ipk'
        BUILDER.build_ipk(path, name, version, depends, f'Fixture {name}',
                          files, {'postinst': NOOP, 'prerm': NOOP, 'postrm': NOOP})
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
        'parental': ('easywrt-addon-parental', ['luci-theme-easywrt']),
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
    if bad_file is not None:
        catalog['packages']['speedtest']['ipk']['file'] = bad_file
    catalog_bytes = (json.dumps(catalog, indent=2, sort_keys=True) + '\n').encode()
    signed = BUILDER.sign_catalog(catalog_bytes, base / f'sign-{version}-{tag}')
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
    return out


def make_apk_fixture(base, version, *, tag='ok'):
    out = base / f'apk-{version}-{tag}'
    out.mkdir(parents=True)
    packages = {}
    for name, depends in PACKAGES:
        meta = {
            'name': name,
            'version': version,
            'depends': [d.strip() for d in depends.split(',')],
            'files': {f'usr/share/easywrt-fixture/{name}': f'{name} {version}\n'},
        }
        path = out / f'{name}-{version}.apk'
        path.write_text(json.dumps(meta))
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
        'parental': ('easywrt-addon-parental', ['luci-theme-easywrt']),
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
            'apk': BUILDER.format_entry(path),
        }
    catalog['recovery']['apk'] = BUILDER.format_entry(packages['luci-theme-easywrt'])
    catalog_bytes = (json.dumps(catalog, indent=2, sort_keys=True) + '\n').encode()
    signed = BUILDER.sign_catalog(catalog_bytes, base / f'sign-apk-{version}-{tag}')
    if signed is None:
        raise unittest.SkipTest('openssl unavailable for fixture signing')
    pub, sig = signed
    catalog_files = {
        'etc/easywrt/addons-catalog.json': catalog_bytes.decode(),
        'etc/easywrt/addons-catalog.json.sig': sig.decode(),
        'etc/easywrt/addons.pub': pub.decode(),
    }
    catalog_meta = {
        'name': 'easywrt-pilot-catalog',
        'version': version,
        'depends': ['luci-theme-easywrt'],
        'files': catalog_files,
    }
    (out / f'easywrt-pilot-catalog-{version}.apk').write_text(json.dumps(catalog_meta))
    return out


FAKE_APK = '''#!{python}
import json, os, pathlib, sys
args = sys.argv[1:]
root = pathlib.Path(os.environ['EASYWRT_ROOT'])
state_path = root / '.test-installed'
log = pathlib.Path(os.environ['TEST_LOG']) / 'apk.log'
def read_state():
    data = {{}}
    if state_path.exists():
        for line in state_path.read_text().splitlines():
            if line.strip():
                name, ver = line.split()
                data[name] = ver
    return data
def write_state(data):
    state_path.write_text(''.join(f'{{k}} {{v}}\\n' for k, v in sorted(data.items())))
def log_args():
    with log.open('a') as handle:
        handle.write(' '.join(args) + '\\n')
def meta(path):
    return json.loads(pathlib.Path(path).read_text())
def dump(path):
    doc = meta(path)
    owner = '1000' if os.environ.get('FAKE_APK_BAD_OWNER') == '1' else doc.get('owner', 'root')
    print('info:')
    print('  name: ' + doc['name'])
    print('  version: ' + doc['version'])
    print('  arch: noarch')
    deps = doc.get('depends', [])
    if deps:
        print('  depends: # %d items' % len(deps))
        for dep in deps:
            print('    - ' + dep)
    print('paths:')
    print('  - acl:')
    print('      mode: 0644')
    print('      user: ' + owner)
    print('      group: root')
if args and args[0] == 'info' and len(args) >= 3 and args[1] == '-e':
    spec = args[2]
    if '=' in spec:
        name, ver = spec.split('=', 1)
    else:
        name, ver = spec, None
    data = read_state()
    if name not in data or (ver is not None and data[name] != ver):
        sys.exit(1)
    print(name)
    sys.exit(0)
if args and args[0] == 'adbdump':
    dump(args[1])
    sys.exit(0)
if len(args) >= 2 and args[0] == '--allow-untrusted' and args[1] == 'extract':
    dest = pathlib.Path(args[args.index('--destination') + 1])
    doc = meta(args[-1])
    for rel, content in doc.get('files', {{}}).items():
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
    sys.exit(0)
if args and args[0] == '--no-network' and len(args) >= 2 and args[1] == 'add':
    log_args()
    data = read_state()
    for arg in args:
        if arg.endswith('.apk') and pathlib.Path(arg).is_file():
            doc = meta(arg)
            data[doc['name']] = doc['version']
    write_state(data)
    sys.exit(0)
if args and args[0] == 'del':
    log_args()
    data = read_state()
    for name in args[1:]:
        data.pop(name, None)
    write_state(data)
    sys.exit(0)
sys.exit(2)
'''


class PilotStageSetTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix='pilot-stage-set ')
        cls.addClassCleanup(cls.tmp.cleanup)
        base = Path(cls.tmp.name)
        cls.old = make_opkg_fixture(base, VERSION_OLD, tag='old')
        cls.new = make_opkg_fixture(base, VERSION_NEW, tag='new')
        cls.apk_old = make_apk_fixture(base, VERSION_OLD, tag='old')
        cls.apk_new = make_apk_fixture(base, VERSION_NEW, tag='new')

    def make_root(self, pm='opkg', *, installed=None, config=None, trust=False,
                  low_space=False, bad_apk_owner=False):
        tmp = tempfile.TemporaryDirectory(prefix='pilot stage root ')
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        root = base / 'root'
        bin_dir = base / 'bin'
        log = base / 'log'
        root.mkdir()
        bin_dir.mkdir()
        log.mkdir()
        for directory in ('etc/config', 'tmp'):
            (root / directory).mkdir(parents=True)
        for name, script in (('jsonfilter', JSONFILTER), ('usign', USIGN),
                             ('opkg', OPKG)):
            path = bin_dir / name
            path.write_text(script)
            path.chmod(0o755)
        apk = bin_dir / 'apk'
        apk.write_text(FAKE_APK.format(python=sys.executable))
        apk.chmod(0o755)
        avail = 1 if low_space else 100000
        df = bin_dir / 'df'
        df.write_text(
            '#!/bin/sh\n'
            'echo "Filesystem 1024-blocks Used Available Capacity Mounted on"\n'
            f'echo "test 0 0 {avail} 0% /"\n')
        df.chmod(0o755)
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
        if bad_apk_owner:
            env['FAKE_APK_BAD_OWNER'] = '1'
        env.pop('EASYWRT_PM', None)
        return root, log, env

    def run_helper(self, action, pm, *args, env):
        return subprocess.run(
            ['/bin/sh', str(HELPER), action, '--pm', pm, *args],
            env=env, capture_output=True, text=True)

    def installed_state(self, root):
        data = {}
        for line in (root / '.test-installed').read_text().splitlines():
            if line.strip():
                name, ver = line.split()
                data[name] = ver
        return data

    def log_lines(self, log, pm):
        name = 'apk.log' if pm == 'apk' else 'opkg.log'
        path = log / name
        return path.read_text().splitlines() if path.exists() else []

    def test_opkg_apply_and_rollback_use_single_command_for_full_set(self):
        config = "config onboarding 'onboarding'\n\toption state 'complete'\n"
        root, log, env = self.make_root(
            'opkg', installed={name: VERSION_OLD for name, _ in PACKAGES},
            config=config, trust=True)
        old_stage = Path(root).parent / 'old-stage'
        new_stage = Path(root).parent / 'new-stage'
        for source, stage in ((self.old, old_stage), (self.new, new_stage)):
            result = self.run_helper(
                'stage', 'opkg', '--artifacts', str(source), '--stage', str(stage),
                '--mode', 'full', env=env)
            self.assertEqual(result.returncode, 0, result.stderr)
        result = self.run_helper('apply', 'opkg', '--stage', str(new_stage),
                                 '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = self.log_lines(log, 'opkg')
        self.assertEqual(len(lines), 1, lines)
        self.assertIn('install ', lines[0])
        self.assertNotIn('--force-downgrade', lines[0])
        for name, _ in PACKAGES:
            self.assertIn(f'{name}_{VERSION_NEW}_all.ipk', lines[0])
        for name, _ in PACKAGES:
            self.assertEqual(self.installed_state(root)[name], VERSION_NEW)
        self.assertEqual((root / 'etc/config/easywrt').read_text(), config)
        self.assertEqual((root / 'etc/easywrt-aps/trust-test').read_text(),
                         'trusted-ap\n')

        result = self.run_helper('rollback', 'opkg', '--stage', str(old_stage),
                                 '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = self.log_lines(log, 'opkg')
        self.assertEqual(len(lines), 2, lines)
        self.assertIn('--force-downgrade install', lines[1])
        for name, _ in PACKAGES:
            self.assertIn(f'{name}_{VERSION_OLD}_all.ipk', lines[1])
            self.assertEqual(self.installed_state(root)[name], VERSION_OLD)
        self.assertEqual((root / 'etc/config/easywrt').read_text(), config)
        self.assertEqual((root / 'etc/easywrt-aps/trust-test').read_text(),
                         'trusted-ap\n')

    def test_apk_apply_and_rollback_use_single_command_for_full_set(self):
        config = "config onboarding 'onboarding'\n\toption state 'complete'\n"
        root, log, env = self.make_root(
            'apk', installed={name: VERSION_OLD for name, _ in PACKAGES},
            config=config, trust=True)
        old_stage = Path(root).parent / 'old-stage'
        new_stage = Path(root).parent / 'new-stage'
        for source, stage in ((self.apk_old, old_stage), (self.apk_new, new_stage)):
            result = self.run_helper(
                'stage', 'apk', '--artifacts', str(source), '--stage', str(stage),
                '--mode', 'full', env=env)
            self.assertEqual(result.returncode, 0, result.stderr)
        result = self.run_helper('apply', 'apk', '--stage', str(new_stage),
                                 '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = self.log_lines(log, 'apk')
        self.assertEqual(len(lines), 1, lines)
        self.assertIn('--no-network add', lines[0])
        for name, _ in PACKAGES:
            self.assertIn(f'{name}-{VERSION_NEW}.apk', lines[0])
        for name, _ in PACKAGES:
            self.assertEqual(self.installed_state(root)[name], VERSION_NEW)

        result = self.run_helper('rollback', 'apk', '--stage', str(old_stage),
                                 '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = self.log_lines(log, 'apk')
        self.assertEqual(len(lines), 2, lines)
        self.assertNotIn('--force-downgrade', lines[1])
        for name, _ in PACKAGES:
            self.assertIn(f'{name}-{VERSION_OLD}.apk', lines[1])
            self.assertEqual(self.installed_state(root)[name], VERSION_OLD)
        self.assertEqual((root / 'etc/config/easywrt').read_text(), config)
        self.assertEqual((root / 'etc/easywrt-aps/trust-test').read_text(),
                         'trusted-ap\n')

    def test_preflight_refuses_low_space_before_mutation(self):
        root, log, env = self.make_root('opkg', low_space=True)
        result = self.run_helper('preflight', 'opkg', '--artifacts', str(self.new),
                                 '--mode', 'full', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('not enough free space', result.stderr)
        self.assertEqual(self.log_lines(log, 'opkg'), [])
        stage = Path(root).parent / 'stage'
        result = self.run_helper('stage', 'opkg', '--artifacts', str(self.new),
                                 '--stage', str(stage), '--mode', 'full', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('not enough free space', result.stderr)
        self.assertFalse(stage.exists())
        self.assertEqual(self.log_lines(log, 'opkg'), [])
        self.assertFalse((root / 'etc/config/easywrt').exists())

    def test_preflight_refuses_invalid_artifact_paths_and_urls(self):
        for bad in ('../escape.ipk', 'https://example.invalid/pkg.ipk',
                    'subdir/pkg.ipk'):
            with self.subTest(bad=bad):
                with tempfile.TemporaryDirectory() as tmp:
                    base = Path(tmp)
                    artifacts = make_opkg_fixture(
                        base, VERSION_NEW, tag='bad', bad_file=bad)
                    root, log, env = self.make_root('opkg')
                    result = self.run_helper(
                        'preflight', 'opkg', '--artifacts', str(artifacts),
                        '--mode', 'full', env=env)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('artifact filename is invalid', result.stderr)
                    self.assertEqual(self.log_lines(log, 'opkg'), [])
                    self.assertFalse((root / 'etc/config/easywrt').exists())

    def test_preflight_refuses_duplicate_ownership_and_unsafe_apk_owner(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            artifacts = make_opkg_fixture(
                base, VERSION_NEW, tag='overlap', overlap=True)
            root, log, env = self.make_root('opkg')
            result = self.run_helper(
                'preflight', 'opkg', '--artifacts', str(artifacts),
                '--mode', 'full', env=env)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('multiple packages own', result.stderr)
            self.assertIn('shared', result.stderr)
            self.assertEqual(self.log_lines(log, 'opkg'), [])
            self.assertFalse((root / 'etc/config/easywrt').exists())

        root, log, env = self.make_root('apk', bad_apk_owner=True)
        result = self.run_helper('preflight', 'apk', '--artifacts', str(self.apk_new),
                                 '--mode', 'full', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('unsafe package ownership', result.stderr)
        self.assertEqual(self.log_lines(log, 'apk'), [])

    def test_partial_staging_refused_without_mutation(self):
        root, log, env = self.make_root('opkg')
        partial = Path(root).parent / 'partial'
        (partial / 'packages').mkdir(parents=True)
        result = self.run_helper('apply', 'opkg', '--stage', str(partial),
                                 '--confirm', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('partial staging refused', result.stderr)
        result = self.run_helper(
            'stage', 'opkg', '--artifacts', str(self.new), '--stage', str(partial),
            '--mode', 'full', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('partial staging directory exists', result.stderr)
        self.assertEqual(self.log_lines(log, 'opkg'), [])
        self.assertFalse((root / 'etc/config/easywrt').exists())

    def test_adguard_pre_deinstall_guard_is_not_bypassed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'root'
            (root / 'etc/easywrt-protection').mkdir(parents=True)
            access = root / 'etc/easywrt-protection/access.json'
            access.write_text('{"user":"fixture"}\n')
            env = os.environ.copy()
            env['EASYWRT_ROOT'] = str(root)
            env['EASYWRT_PILOT_ACTION'] = 'remove'
            env.pop('IPKG_INSTROOT', None)
            result = subprocess.run(
                ['/bin/sh', str(ROOT / 'packaging/pilot/adguard-hook.sh')],
                env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('cannot remove the AdGuard Home integration', result.stderr)
            self.assertEqual(access.read_text(), '{"user":"fixture"}\n')


if __name__ == '__main__':
    unittest.main()
