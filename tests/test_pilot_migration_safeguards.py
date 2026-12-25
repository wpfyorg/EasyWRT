"""Guarded bundled migration/rollback safeguards in stage-install.sh."""
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import unittest

from tests.test_pilot_installer import (
    BASE_PACKAGES, JSONFILTER, PACKAGES, USIGN, VERSION_NEW, VERSION_OLD,
)
from tests.test_pilot_stage_set import make_opkg_fixture

ROOT = Path(__file__).resolve().parents[1]
HELPER = ROOT / 'packaging/pilot/stage-install.sh'

FAKE_OPKG = r'''#!@PYTHON@
import os, pathlib, re, shutil, signal, sys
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
    state.write_text(''.join(f'{k} {v}\n' for k, v in sorted(data.items())))
if args and args[0] == 'status':
    data = read()
    pkg = args[1]
    if pkg not in data:
        sys.exit(1)
    print(f'Package: {pkg}\nStatus: install user installed\nVersion: {data[pkg]}')
    sys.exit(0)
with log.open('a') as handle:
    handle.write(' '.join(args) + '\n')
if args and args[0] in ('install', '--force-downgrade'):
    if os.environ.get('FAKE_OPKG_SIDECAR') == '1':
        cfg = root / 'etc/config/cortex-speedtest'
        if cfg.exists():
            cfg.rename(root / 'etc/config/cortex-speedtest-opkg.backup')
        (root / 'etc/config/easywrt-opkg').write_text('new-default\n')
    if os.environ.get('FAKE_OPKG_CONFLICT_BACKUP') == '1':
        cfg = root / 'etc/config/cortex-speedtest'
        if cfg.exists():
            cfg.rename(root / 'etc/config/cortex-speedtest-opkg.backup')
        (root / 'etc/config/cortex-speedtest-opkg.backup').write_text('different user data\n')
    for svc in os.environ.get('FAKE_OPKG_DISABLE_SERVICE', '').split(','):
        if not svc:
            continue
        for link in (root / 'etc/rc.d').glob('S*' + svc):
            link.unlink()
        for marker in ('.running-', '.procd-running-'):
            path = root / (marker + svc)
            if path.exists():
                path.unlink()
    for svc in os.environ.get('FAKE_OPKG_ENABLE_SERVICE', '').split(','):
        if not svc:
            continue
        (root / 'etc/rc.d').mkdir(parents=True, exist_ok=True)
        link = root / 'etc/rc.d' / f'S96{svc}'
        if not link.exists():
            link.symlink_to('../init.d/' + svc)
        (root / f'.running-{svc}').write_text('1\n')
        (root / f'.procd-running-{svc}').write_text('1\n')
    svc = os.environ.get('FAKE_OPKG_CREATE_SERVICE')
    if svc:
        init = root / 'etc/init.d' / svc
        shutil.copyfile(root / '.new-service-init', init)
        init.chmod(0o755)
        (root / 'etc/rc.d').mkdir(parents=True, exist_ok=True)
        link = root / 'etc/rc.d' / f'S96{svc}'
        if not link.exists():
            link.symlink_to('../init.d/' + svc)
        (root / f'.running-{svc}').write_text('1\n')
        (root / f'.procd-running-{svc}').write_text('1\n')
    if os.environ.get('FAKE_OPKG_KILL_PARENT') == '1':
        os.kill(os.getppid(), signal.SIGKILL)
        os._exit(137)
    data = read()
    limit = int(os.environ.get('FAKE_OPKG_FAIL_AFTER', '0') or '0')
    done = 0
    for arg in args:
        match = re.match(r'(.+)_(.+)_all\.ipk$', pathlib.Path(arg).name)
        if arg.endswith('_all.ipk') and match:
            data[match.group(1)] = match.group(2)
            done += 1
            if limit and done >= limit:
                write(data)
                sys.exit(1)
    write(data)
elif args and args[0] == 'remove':
    data = read()
    for arg in args[1:]:
        data.pop(arg, None)
    write(data)
else:
    sys.exit(2)
'''

FAKE_PS = r'''#!@PYTHON@
import os, pathlib
root = pathlib.Path(os.environ['EASYWRT_ROOT'])
for path in sorted(root.glob('.running-*')):
    svc = path.name[len('.running-'):]
    command = '/usr/libexec/' + svc
    if svc == 'easywrt-aps':
        command = '/usr/libexec/easywrt-ap-poll'
    if svc == 'easywrt-activity':
        command = '/usr/bin/ucode /usr/libexec/easywrt-adguard.uc'
    print(f'1 root 1 S {{{svc}}} {command}')
'''

FAKE_UBUS = r'''#!@PYTHON@
import json, os, pathlib, sys
root = pathlib.Path(os.environ['EASYWRT_ROOT'])
request = json.loads(sys.argv[-1])
name = request.get('name', '')
if (root / f'.procd-running-{name}').exists():
    print(json.dumps({name: {'instances': {'instance1': {'running': True}}}}))
else:
    print(json.dumps({name: {'instances': {}}}))
'''

INIT = r'''#!/bin/sh
echo "$0 $1" >> "$TEST_LOG/init.log"
root=${EASYWRT_ROOT:-}
[ ! -f "$root/.fail-$1" ] || exit 1
case "$1" in
    enable)
        mkdir -p "$root/etc/rc.d"
        ln -sf ../init.d/@SVC@ "$root/etc/rc.d/S96@SVC@" ;;
    disable) rm -f "$root"/etc/rc.d/S*@SVC@ ;;
    stop) rm -f "$root/.running-@SVC@" "$root/.procd-running-@SVC@" ;;
    start|restart) : > "$root/.running-@SVC@"; : > "$root/.procd-running-@SVC@" ;;
esac
exit 0
'''


class PilotMigrationSafeguardsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix='pilot-migration-safeguards ')
        cls.addClassCleanup(cls.tmp.cleanup)
        base = Path(cls.tmp.name)
        cls.old = make_opkg_fixture(base, VERSION_OLD, tag='old')
        cls.new = make_opkg_fixture(base, VERSION_NEW, tag='new')
        cls.old_core = cls.old / f'luci-theme-easywrt_{VERSION_OLD}_all.ipk'

    def make_root(self, *, layout=True, installed=None, config=None,
                  inits=('easywrt-aps', 'cortex-speedtest'), with_ubus=False):
        tmp = tempfile.TemporaryDirectory(prefix='pilot migration root ')
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        root = base / 'root'
        bin_dir = base / 'bin'
        log = base / 'log'
        for directory in ('etc/config', 'etc/init.d', 'etc/rc.d', 'tmp'):
            (root / directory).mkdir(parents=True)
        bin_dir.mkdir()
        log.mkdir()
        tools = [
            ('jsonfilter', JSONFILTER),
            ('usign', USIGN),
            ('opkg', FAKE_OPKG.replace('@PYTHON@', sys.executable)),
            ('ps', FAKE_PS.replace('@PYTHON@', sys.executable)),
        ]
        if with_ubus:
            tools.append(('ubus', FAKE_UBUS.replace('@PYTHON@', sys.executable)))
        for name, script in tools:
            path = bin_dir / name
            path.write_text(script)
            path.chmod(0o755)
        for svc in inits:
            path = root / 'etc/init.d' / svc
            path.write_text(INIT.replace('@SVC@', svc))
            path.chmod(0o755)
        if layout:
            services = root / 'usr/libexec/easywrt-services'
            services.parent.mkdir(parents=True)
            services.write_text('#!/bin/sh\nexit 0\n')
            services.chmod(0o755)
            (root / 'etc/config/easywrt').write_text("config update 'update'\n")
            (root / 'etc/config/cortex-speedtest').write_text(
                config if config is not None else
                "config schedule 'schedule'\n\toption enabled '0'\n# keep-me\n")
        state = dict(BASE_PACKAGES)
        if installed is not None:
            state.update(installed)
        else:
            state['luci-theme-easywrt'] = VERSION_OLD
        (root / '.test-installed').write_text(
            ''.join(f'{k} {v}\n' for k, v in sorted(state.items())))
        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(root),
            'TEST_LOG': str(log),
            'PATH': f'{bin_dir}:{env["PATH"]}',
        })
        for key in list(env):
            if key.startswith('FAKE_OPKG_'):
                env.pop(key)
        return root, log, env

    def run_helper(self, action, *args, env):
        return subprocess.run(
            ['/bin/sh', str(HELPER), action, '--pm', 'opkg', *args],
            env=env, capture_output=True, text=True)

    def stage_migration(self, root, env):
        stage = Path(root).parent / 'stage'
        result = self.run_helper(
            'stage', '--artifacts', str(self.new), '--stage', str(stage),
            '--mode', 'full', '--bundled', str(self.old_core), env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        return stage

    def state(self, root):
        data = {}
        for line in (root / '.test-installed').read_text().splitlines():
            if line.strip():
                name, ver = line.split()
                data[name] = ver
        return data

    def opkg_log(self, log):
        path = log / 'opkg.log'
        return path.read_text().splitlines() if path.exists() else []

    def init_log(self, log):
        path = log / 'init.log'
        return path.read_text().splitlines() if path.exists() else []

    def enable_service(self, root, svc):
        (root / 'etc/rc.d' / f'S96{svc}').symlink_to(f'../init.d/{svc}')
        (root / f'.running-{svc}').write_text('1\n')
        (root / f'.procd-running-{svc}').write_text('1\n')

    def test_migration_requires_full_set_and_supported_bundled_layout(self):
        root, log, env = self.make_root()
        stage = Path(root).parent / 'core-stage'
        result = self.run_helper(
            'stage', '--artifacts', str(self.new), '--stage', str(stage),
            '--mode', 'core', '--bundled', str(self.old_core), env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('requires --mode full', result.stderr)
        self.assertFalse(stage.exists())
        self.assertEqual(self.opkg_log(log), [])

        legacy, legacy_log, legacy_env = self.make_root(layout=False)
        legacy_stage = Path(legacy).parent / 'legacy-stage'
        result = self.run_helper(
            'stage', '--artifacts', str(self.new), '--stage', str(legacy_stage),
            '--mode', 'full', '--bundled', str(self.old_core), env=legacy_env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('pre-cortex 1.0.0 layout', result.stderr)
        self.assertIn('not a supported migration source', result.stderr)
        self.assertFalse(legacy_stage.exists())
        self.assertEqual(self.opkg_log(legacy_log), [])

        valid_stage = self.stage_migration(root, env)
        metadata = (valid_stage / 'state').read_text()
        self.assertIn(f'bundled_version={VERSION_OLD}', metadata)
        self.assertTrue((valid_stage / 'bundled' / self.old_core.name).is_file())
        self.assertEqual(self.opkg_log(log), [])

    def test_migration_retry_after_partial_target_install(self):
        root, log, env = self.make_root()
        config = (root / 'etc/config/cortex-speedtest').read_text()
        stage = self.stage_migration(root, env)
        fail_env = env.copy()
        fail_env['FAKE_OPKG_FAIL_AFTER'] = '1'
        result = self.run_helper('apply', '--stage', str(stage),
                                 '--confirm', env=fail_env)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.state(root)['luci-theme-easywrt'], VERSION_NEW)
        self.assertNotIn('easywrt-wifi', self.state(root))

        result = self.run_helper('apply', '--stage', str(stage),
                                 '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        for name, _ in PACKAGES:
            self.assertEqual(self.state(root)[name], VERSION_NEW, name)
        self.assertEqual((root / 'etc/config/cortex-speedtest').read_text(), config)

    def test_migration_retry_rejects_unrelated_installed_versions(self):
        cases = (
            ('core', {'luci-theme-easywrt': '1.1.0-r18'},
             'staged migration expects bundled'),
            ('module', {'luci-theme-easywrt': VERSION_NEW,
                        'easywrt-wifi': '1.1.0-r18'},
             'unexpected version'),
        )
        for label, installed, expected in cases:
            with self.subTest(label=label):
                root, log, env = self.make_root()
                stage = self.stage_migration(root, env)
                (root / '.test-installed').write_text(
                    ''.join(f'{k} {v}\n' for k, v in sorted({
                        **BASE_PACKAGES, **installed,
                    }.items())))
                result = self.run_helper('apply', '--stage', str(stage),
                                         '--confirm', env=env)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(expected, result.stderr)
                self.assertEqual(self.opkg_log(log), [])

    def test_rollback_bundled_restores_disabled_service_and_preserves_sidecars(self):
        root, log, env = self.make_root()
        stage = self.stage_migration(root, env)
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        config = "config schedule 'schedule'\n\toption enabled '0'\n# keep-me\n"
        (root / 'etc/config/cortex-speedtest').write_text(config)
        (root / 'etc/config/cortex-speedtest-opkg').write_text('user sidecar\n')
        self.assertEqual(self.opkg_log(log)[0].split()[0], 'install')
        rollback_env = env.copy()
        rollback_env['FAKE_OPKG_ENABLE_SERVICE'] = 'easywrt-aps'
        rollback_env['FAKE_OPKG_SIDECAR'] = '1'
        result = self.run_helper(
            'rollback-bundled', '--stage', str(stage), '--confirm', env=rollback_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = self.opkg_log(log)
        self.assertIn('--force-downgrade install', lines[-1])
        self.assertEqual(self.state(root).get('luci-theme-easywrt'), VERSION_OLD)
        self.assertNotIn('easywrt-addon-speedtest', self.state(root))
        self.assertEqual((root / 'etc/config/cortex-speedtest').read_text(), config)
        self.assertEqual((root / 'etc/config/cortex-speedtest-opkg').read_text(),
                         'user sidecar\n')
        self.assertFalse((root / 'etc/config/cortex-speedtest-opkg.backup').exists())
        self.assertFalse((root / 'etc/config/easywrt-opkg').exists())
        self.assertFalse(list((root / 'etc/rc.d').glob('S*easywrt-aps')))
        self.assertFalse((root / '.running-easywrt-aps').exists())
        self.assertFalse((stage / 'transaction').exists())
        init_log = self.init_log(log)
        self.assertIn(str(root / 'etc/init.d/easywrt-aps') + ' stop', init_log)
        self.assertIn(str(root / 'etc/init.d/easywrt-aps') + ' disable', init_log)

    def test_migration_does_not_restart_unenrolled_bundled_polling(self):
        root, log, env = self.make_root()
        self.enable_service(root, 'easywrt-aps')
        stage = self.stage_migration(root, env)
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((root / '.running-easywrt-aps').exists())
        self.assertFalse(list((root / 'etc/rc.d').glob('S*easywrt-aps')))

    def test_apply_restores_enabled_running_service_and_recovers_opkg_sidecar(self):
        root, log, env = self.make_root()
        config = "config schedule 'schedule'\n\toption enabled '0'\n# keep-me\n"
        self.enable_service(root, 'cortex-speedtest')
        stage = self.stage_migration(root, env)
        apply_env = env.copy()
        apply_env['FAKE_OPKG_SIDECAR'] = '1'
        apply_env['FAKE_OPKG_DISABLE_SERVICE'] = 'cortex-speedtest'
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=apply_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.state(root)['luci-theme-easywrt'], VERSION_NEW)
        self.assertEqual((root / 'etc/config/cortex-speedtest').read_text(), config)
        self.assertFalse((root / 'etc/config/cortex-speedtest-opkg.backup').exists())
        self.assertFalse((root / 'etc/config/easywrt-opkg').exists())
        self.assertTrue(list((root / 'etc/rc.d').glob('S*cortex-speedtest')))
        self.assertTrue((root / '.running-cortex-speedtest').exists())
        init_log = self.init_log(log)
        self.assertIn(str(root / 'etc/init.d/cortex-speedtest') + ' enable', init_log)
        self.assertIn(str(root / 'etc/init.d/cortex-speedtest') + ' start', init_log)

    def test_interrupted_apply_recovers_on_next_invocation(self):
        root, log, env = self.make_root()
        config = (root / 'etc/config/cortex-speedtest').read_text()
        self.enable_service(root, 'cortex-speedtest')
        stage = self.stage_migration(root, env)
        kill_env = env.copy()
        kill_env['FAKE_OPKG_SIDECAR'] = '1'
        kill_env['FAKE_OPKG_DISABLE_SERVICE'] = 'cortex-speedtest'
        kill_env['FAKE_OPKG_KILL_PARENT'] = '1'
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=kill_env)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((root / 'etc/config/cortex-speedtest').exists())
        self.assertTrue((root / 'etc/config/cortex-speedtest-opkg.backup').exists())
        self.assertFalse(list((root / 'etc/rc.d').glob('S*cortex-speedtest')))
        self.assertTrue((stage / 'transaction' / 'active').exists())

        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('recovering interrupted package transaction', result.stderr)
        self.assertEqual(self.state(root)['luci-theme-easywrt'], VERSION_NEW)
        self.assertEqual((root / 'etc/config/cortex-speedtest').read_text(), config)
        self.assertFalse((root / 'etc/config/cortex-speedtest-opkg.backup').exists())
        self.assertFalse((root / 'etc/config/easywrt-opkg').exists())
        self.assertTrue(list((root / 'etc/rc.d').glob('S*cortex-speedtest')))
        self.assertTrue((root / '.running-cortex-speedtest').exists())
        self.assertFalse((stage / 'transaction').exists())

    def test_rollback_bundled_recovers_orphan_opkg_backup_sidecar(self):
        root, log, env = self.make_root()
        stage = self.stage_migration(root, env)
        config = (root / 'etc/config/cortex-speedtest').read_text()
        state = {name: VERSION_NEW for name, _ in PACKAGES}
        state.update(BASE_PACKAGES)
        (root / '.test-installed').write_text(
            ''.join(f'{k} {v}\n' for k, v in sorted(state.items())))
        (root / 'etc/config/cortex-speedtest').unlink()
        (root / 'etc/config/cortex-speedtest-opkg.backup').write_text(config)
        result = self.run_helper(
            'rollback-bundled', '--stage', str(stage), '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((root / 'etc/config/cortex-speedtest').read_text(), config)
        self.assertTrue((root / 'etc/config/cortex-speedtest-opkg.backup').exists())
        self.assertEqual((root / 'etc/config/cortex-speedtest-opkg.backup').read_text(), config)
        self.assertEqual(self.state(root).get('luci-theme-easywrt'), VERSION_OLD)

    def test_unrelated_config_and_preexisting_sidecars_are_untouched(self):
        root, log, env = self.make_root()
        sentinels = {
            'etc/config/unrelated': 'unrelated user config\n',
            'etc/config/unrelated-opkg': 'unrelated opkg sidecar\n',
            'etc/config/unrelated-opkg.backup': 'unrelated backup\n',
            'etc/config/unrelated.apk-new': 'unrelated apk sidecar\n',
            'etc/config/other-opkg.backup': 'other backup\n',
            'etc/config/cortex-speedtest-opkg': 'preexisting managed sidecar\n',
            'etc/config/cortex-speedtest-opkg.backup': 'preexisting managed backup\n',
            'etc/config/easywrt-opkg': 'preexisting easywrt sidecar\n',
        }
        for rel, text in sentinels.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        (root / 'etc/config/easywrt').write_text("config update 'update'\n")
        config = (root / 'etc/config/cortex-speedtest').read_text()
        stage = self.stage_migration(root, env)
        apply_env = env.copy()
        apply_env['FAKE_OPKG_SIDECAR'] = '1'
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=apply_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((root / 'etc/config/cortex-speedtest').read_text(), config)
        self.assertEqual((root / 'etc/config/easywrt').read_text(), "config update 'update'\n")
        for rel, text in sentinels.items():
            self.assertEqual((root / rel).read_text(), text, rel)

    def test_newly_installed_service_is_not_stopped_or_disabled(self):
        root, log, env = self.make_root(layout=False, installed={}, inits=())
        (root / '.new-service-init').write_text(
            INIT.replace('@SVC@', 'easywrt-activity'))
        stage = Path(root).parent / 'fresh-stage'
        result = self.run_helper(
            'stage', '--artifacts', str(self.new), '--stage', str(stage),
            '--mode', 'core', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        apply_env = env.copy()
        apply_env['FAKE_OPKG_CREATE_SERVICE'] = 'easywrt-activity'
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=apply_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.state(root)['luci-theme-easywrt'], VERSION_NEW)
        self.assertTrue((root / 'etc/init.d/easywrt-activity').exists())
        self.assertTrue(list((root / 'etc/rc.d').glob('S*easywrt-activity')))
        self.assertTrue((root / '.running-easywrt-activity').exists())
        init_log = self.init_log(log)
        self.assertNotIn(str(root / 'etc/init.d/easywrt-activity') + ' stop', init_log)
        self.assertNotIn(str(root / 'etc/init.d/easywrt-activity') + ' disable', init_log)

    def test_unrelated_external_services_are_not_mutated(self):
        root, log, env = self.make_root(
            inits=('easywrt-aps', 'cortex-speedtest', 'adguardhome', 'usteer'))
        self.enable_service(root, 'adguardhome')
        self.enable_service(root, 'usteer')
        stage = self.stage_migration(root, env)
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(list((root / 'etc/rc.d').glob('S*adguardhome')))
        self.assertTrue((root / '.running-adguardhome').exists())
        self.assertTrue(list((root / 'etc/rc.d').glob('S*usteer')))
        self.assertTrue((root / '.running-usteer').exists())
        log_text = self.init_log(log)
        self.assertFalse(any('adguardhome' in line or 'usteer' in line for line in log_text))

    def test_activity_adguard_collector_running_state_is_restored(self):
        root, log, env = self.make_root(
            inits=('easywrt-aps', 'cortex-speedtest', 'easywrt-activity'))
        self.enable_service(root, 'easywrt-activity')
        stage = self.stage_migration(root, env)
        apply_env = env.copy()
        apply_env['FAKE_OPKG_DISABLE_SERVICE'] = 'easywrt-activity'
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=apply_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(list((root / 'etc/rc.d').glob('S*easywrt-activity')))
        self.assertTrue((root / '.running-easywrt-activity').exists())
        self.assertIn(str(root / 'etc/init.d/easywrt-activity') + ' start',
                      self.init_log(log))

    def test_procd_exact_running_state_is_preferred(self):
        root, log, env = self.make_root(
            inits=('easywrt-aps', 'cortex-speedtest', 'easywrt-activity'), with_ubus=True)
        (root / 'etc/rc.d' / 'S96easywrt-activity').symlink_to('../init.d/easywrt-activity')
        (root / '.procd-running-easywrt-activity').write_text('1\n')
        stage = self.stage_migration(root, env)
        apply_env = env.copy()
        apply_env['FAKE_OPKG_DISABLE_SERVICE'] = 'easywrt-activity'
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=apply_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((root / '.procd-running-easywrt-activity').exists())
        self.assertTrue(list((root / 'etc/rc.d').glob('S*easywrt-activity')))

    def test_ambiguous_sidecars_fail_without_mutation(self):
        root, log, env = self.make_root()
        stage = self.stage_migration(root, env)
        state = {name: VERSION_NEW for name, _ in PACKAGES}
        state.update(BASE_PACKAGES)
        (root / '.test-installed').write_text(
            ''.join(f'{k} {v}\n' for k, v in sorted(state.items())))
        (root / 'etc/config/cortex-speedtest').unlink()
        (root / 'etc/config/cortex-speedtest-opkg.backup').write_text('backup data\n')
        (root / 'etc/config/cortex-speedtest-opkg').write_text('new default\n')
        result = self.run_helper(
            'rollback-bundled', '--stage', str(stage), '--confirm', env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('ambiguous package-manager sidecars', result.stderr)
        self.assertEqual(self.opkg_log(log), [])
        self.assertEqual((root / 'etc/config/cortex-speedtest-opkg.backup').read_text(),
                         'backup data\n')
        self.assertEqual((root / 'etc/config/cortex-speedtest-opkg').read_text(),
                         'new default\n')
        self.assertFalse((root / 'etc/config/cortex-speedtest').exists())

    def test_conflicting_generated_backup_is_preserved_and_fails(self):
        root, log, env = self.make_root()
        config = (root / 'etc/config/cortex-speedtest').read_text()
        stage = self.stage_migration(root, env)
        apply_env = env.copy()
        apply_env['FAKE_OPKG_CONFLICT_BACKUP'] = '1'
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=apply_env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('conflicting package-manager backup sidecar', result.stderr)
        self.assertEqual((root / 'etc/config/cortex-speedtest').read_text(), config)
        self.assertEqual((root / 'etc/config/cortex-speedtest-opkg.backup').read_text(),
                         'different user data\n')
        self.assertTrue((stage / 'transaction' / 'active').exists())

    def test_analytics_markers_and_state_survive_apply_and_rollback(self):
        root, log, env = self.make_root()
        state_dir = root / 'etc/easywrt-analytics'
        state_dir.mkdir(parents=True)
        files = {
            'events.enabled': b'1\n',
            'regions.enabled': b'1\n',
            'usb.enabled': b'1\n',
            'state.json': b'{"keep":true}\n',
        }
        for name, data in files.items():
            (state_dir / name).write_bytes(data)
        stage = self.stage_migration(root, env)
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        for name, data in files.items():
            self.assertEqual((state_dir / name).read_bytes(), data, name)
        self.assertFalse(list((root / 'etc/rc.d').glob('S*easywrt-analytics')))
        result = self.run_helper(
            'rollback-bundled', '--stage', str(stage), '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        for name, data in files.items():
            self.assertEqual((state_dir / name).read_bytes(), data, name)
        self.assertFalse(list((root / 'etc/rc.d').glob('S*easywrt-analytics')))

    def test_service_restoration_failure_is_reported_and_recoverable(self):
        root, log, env = self.make_root()
        stage = self.stage_migration(root, env)
        result = self.run_helper('apply', '--stage', str(stage), '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        (root / '.fail-disable').write_text('1\n')
        rollback_env = env.copy()
        rollback_env['FAKE_OPKG_ENABLE_SERVICE'] = 'easywrt-aps'
        result = self.run_helper(
            'rollback-bundled', '--stage', str(stage), '--confirm', env=rollback_env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('could not disable easywrt-aps', result.stderr)
        self.assertTrue((stage / 'transaction' / 'active').exists())
        self.assertTrue(list((root / 'etc/rc.d').glob('S*easywrt-aps')))

        (root / '.fail-disable').unlink()
        result = self.run_helper(
            'rollback-bundled', '--stage', str(stage), '--confirm', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((stage / 'transaction').exists())
        self.assertFalse(list((root / 'etc/rc.d').glob('S*easywrt-aps')))
        self.assertFalse((root / '.running-easywrt-aps').exists())


if __name__ == '__main__':
    unittest.main()
