"""Exercise lifecycle hooks for the expanded optional pilot modules."""
from pathlib import Path
import json
import os
import runpy
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
PILOT = ROOT / 'packaging/pilot'
HOOKS = {
    'traffic': PILOT / 'traffic-hook.sh',
    'latency': PILOT / 'latency-hook.sh',
    'clientid': PILOT / 'clientid-hook.sh',
    'chanai': PILOT / 'chanai-hook.sh',
    'dns-activity': PILOT / 'dns-activity-hook.sh',
    'history': PILOT / 'history-hook.sh',
    'analytics': PILOT / 'analytics-hook.sh',
    'cloud': PILOT / 'cloud-hook.sh',
    'storage': PILOT / 'storage-hook.sh',
    'sqm': PILOT / 'sqm-hook.sh',
    'parental': PILOT / 'parental-hook.sh',
    'vpn': PILOT / 'vpn-hook.sh',
    'multiwan': PILOT / 'multiwan-hook.sh',
    'notify': PILOT / 'notify-hook.sh',
    'admins': PILOT / 'admins-hook.sh',
}


class ModuleHookBase(unittest.TestCase):
    def make_root(self, key, init_names=(), extra_commands=()):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        root = base / 'root'
        log = base / 'log'
        root.mkdir()
        log.mkdir()
        for directory in ('etc/config', 'etc/init.d', 'tmp/luci-modulecache',
                          'var/lock', 'etc/rc.d', 'usr/libexec', 'usr/sbin',
                          'usr/lib/ucode', 'proc'):
            (root / directory).mkdir(parents=True, exist_ok=True)
        for name in ('rm', 'cp', 'mv', 'mkdir', 'chmod', 'cat', 'stat', 'date',
                     'grep', 'sed', 'head', 'awk', 'sleep'):
            path = shutil.which(name)
            self.assertIsNotNone(path, name)
            # Commands are real host tools; hooks only pass paths under ROOT.
        rpcd = root / 'etc/init.d/rpcd'
        rpcd.write_text('#!/bin/sh\necho "rpcd $*" >> "$PILOT_TEST_LOG/rpcd.log"\n')
        rpcd.chmod(0o755)
        for name in init_names:
            script = root / 'etc/init.d' / name
            script.write_text(
                '#!/bin/sh\n'
                f'echo "{name} $*" >> "$PILOT_TEST_LOG/init.log"\n'
                'exit 0\n')
            script.chmod(0o755)
        for name in extra_commands:
            script = root / 'etc/init.d' / name
            script.write_text(
                '#!/bin/sh\n'
                f'echo "{name} $*" >> "$PILOT_TEST_LOG/mutation.log"\n'
                'exit 1\n')
            script.chmod(0o755)
        env = os.environ.copy()
        env.update({
            'EASYWRT_ROOT': str(root),
            'PILOT_TEST_LOG': str(log),
            'EASYWRT_PILOT_LIB': str(PILOT / 'hook-lib.sh'),
        })
        env.pop('IPKG_INSTROOT', None)
        env.pop('EASYWRT_RPCD_DEFER', None)
        env.pop('EASYWRT_PILOT_ACTION', None)
        return root, log, env, base

    def run_hook(self, key, action, env, root=None):
        env = env.copy()
        env['EASYWRT_PILOT_ACTION'] = action
        result = subprocess.run(['/bin/sh', str(HOOKS[key])], env=env,
                                capture_output=True, text=True)
        return result

    def add_ucode(self, env, base):
        bins = [p / 'ucode' for p in [*sorted((ROOT / '.work').glob('ctest*')),
                                     ROOT / '.work/ucode-src/build']
                if (p / 'ucode').is_file() and (p / 'fs.so').is_file()]
        if not bins:
            self.skipTest('requires local ucode with fs.so')
        binary = bins[-1]
        bindir = base / 'bin'
        bindir.mkdir()
        wrapper = bindir / 'ucode'
        wrapper.write_text(f'#!/bin/sh\nexec "{binary}" -L "{binary.parent}/*.so" "$@"\n')
        wrapper.chmod(0o755)
        env['PATH'] = f'{bindir}:{env.get("PATH", "")}'
        return env

    def read_log(self, log, name):
        path = log / name
        return path.read_text() if path.exists() else ''

    def snapshot(self, root, names):
        return {name: ((root / name).read_bytes(), (root / name).stat().st_mode & 0o777)
                for name in names if (root / name).is_file()}


class TrafficHookTest(ModuleHookBase):
    def make_traffic(self):
        root, log, env, base = self.make_root(
            'traffic', init_names=('easywrt-nlbwmon-watchdog',),
            extra_commands=('nlbwmon',))
        watchdog = root / 'usr/libexec/easywrt-nlbwmon-watchdog'
        watchdog.write_text('#!/bin/sh\nexit 0\n')
        watchdog.chmod(0o755)
        (root / 'etc/config/nlbwmon').write_text("config nlbwmon 'nlbwmon'\n\toption database_directory '/var/lib/nlbwmon'\n")
        db = root / 'var/lib/nlbwmon'
        db.mkdir(parents=True)
        (db / 'db.sqlite').write_bytes(b'database')
        return root, log, env, base

    def test_install_upgrade_remove_only_manage_watchdog(self):
        root, log, env, _ = self.make_traffic()
        before = self.snapshot(root, ('etc/config/nlbwmon', 'var/lib/nlbwmon/db.sqlite'))
        result = self.run_hook('traffic', 'install', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('easywrt-nlbwmon-watchdog enable', self.read_log(log, 'init.log'))
        self.assertIn('easywrt-nlbwmon-watchdog restart', self.read_log(log, 'init.log'))
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))
        self.assertFalse((log / 'mutation.log').exists())
        self.assertEqual(self.snapshot(root, before.keys()), before)

        result = self.run_hook('traffic', 'upgrade', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('updated', result.stderr)
        self.assertIn('easywrt-nlbwmon-watchdog enable', self.read_log(log, 'init.log'))

        result = self.run_hook('traffic', 'pre-upgrade', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.read_log(log, 'init.log').count('enable'), 2)
        self.assertFalse((log / 'mutation.log').exists())

        result = self.run_hook('traffic', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('easywrt-nlbwmon-watchdog stop', self.read_log(log, 'init.log'))
        self.assertIn('easywrt-nlbwmon-watchdog disable', self.read_log(log, 'init.log'))
        self.assertFalse((log / 'mutation.log').exists())
        self.assertEqual(self.snapshot(root, before.keys()), before)
        result = self.run_hook('traffic', 'post-remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.snapshot(root, before.keys()), before)

    def test_side_loaded_collision_never_deletes_unknown_files(self):
        root, log, env, _ = self.make_traffic()
        init = root / 'etc/init.d/easywrt-nlbwmon-watchdog'
        new = root / 'etc/init.d/easywrt-nlbwmon-watchdog.apk-new'
        init.write_text('#!/bin/sh\n# side-loaded r21\n')
        new.write_text('#!/bin/sh\n# packaged\n')
        for action in ('install', 'upgrade', 'remove'):
            result = self.run_hook('traffic', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('collide', result.stderr)
            self.assertEqual(init.read_text(), '#!/bin/sh\n# side-loaded r21\n')
            self.assertEqual(new.read_text(), '#!/bin/sh\n# packaged\n')
            self.assertFalse((log / 'init.log').exists())
            self.assertFalse((log / 'mutation.log').exists())

    def test_orphaned_apk_new_is_moved_into_place(self):
        root, log, env, _ = self.make_traffic()
        init = root / 'etc/init.d/easywrt-nlbwmon-watchdog'
        init.unlink()
        new = root / 'etc/init.d/easywrt-nlbwmon-watchdog.apk-new'
        new.write_text('#!/bin/sh\nexit 0\n')
        result = self.run_hook('traffic', 'install', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(init.is_file())
        self.assertFalse(new.exists())
        self.assertEqual(init.stat().st_mode & 0o777, 0o755)
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))


class LatencyChanaiHookTest(ModuleHookBase):
    def check_config_module(self, key, service, config_name, extra_files):
        root, log, env, _ = self.make_root(key, init_names=(service,))
        config = root / 'etc/config' / config_name
        config.write_text("# keep me\nconfig settings 'settings'\n\toption enabled '0'\n")
        config.chmod(0o600)
        files = {'etc/config/' + config_name: (config.read_bytes(), 0o600)}
        for name, content in extra_files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
            files[name] = (content.encode(), 0o644)
        (root / 'etc/config/wireless').write_text("config wifi-device 'radio0'\n")
        files['etc/config/wireless'] = ((root / 'etc/config/wireless').read_bytes(), 0o644)
        before = self.snapshot(root, files)

        result = self.run_hook(key, 'install', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f'{service} enable', self.read_log(log, 'init.log'))
        self.assertIn(f'{service} restart', self.read_log(log, 'init.log'))
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))
        self.assertEqual(self.snapshot(root, files), before)

        result = self.run_hook(key, 'upgrade', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('updated', result.stderr)
        self.assertEqual(self.snapshot(root, files), before)

        result = self.run_hook(key, 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f'{service} stop', self.read_log(log, 'init.log'))
        self.assertIn(f'{service} disable', self.read_log(log, 'init.log'))
        backup = root / 'var/run/easywrt' / f'.easywrt-{key}-config'
        self.assertEqual(backup.read_bytes(), before[f'etc/config/{config_name}'][0])
        self.assertEqual(self.snapshot(root, files), before)

        # Package removal may drop the conffile; post-remove restores it.
        config.unlink()
        result = self.run_hook(key, 'post-remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(config.read_bytes(), before[f'etc/config/{config_name}'][0])
        self.assertEqual(config.stat().st_mode & 0o777, 0o644)
        self.assertFalse(backup.exists())
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))

    def test_latency_lifecycle_preserves_config_and_history(self):
        self.check_config_module('latency', 'cortex-latency', 'cortex-latency', {
            'tmp/cortex-latency/hist/google': '{"ms":10}\n',
            'etc/cortex/latency-icons/google': 'icon',
            'etc/cortex/unknown-user-file': 'keep',
        })

    def test_chanai_lifecycle_preserves_config_history_and_wireless(self):
        self.check_config_module('chanai', 'cortex-chanai', 'cortex-chanai', {
            'var/run/cortex-chanai/status.json': '{"radio0":{}}\n',
            'etc/cortex/chanai-user-file': 'keep',
        })

    def test_restore_failure_keeps_backup_and_removes_temp(self):
        for key, service, config_name in (
                ('latency', 'cortex-latency', 'cortex-latency'),
                ('chanai', 'cortex-chanai', 'cortex-chanai')):
            with self.subTest(key=key):
                root, log, env, base = self.make_root(key, init_names=(service,))
                config = root / 'etc/config' / config_name
                original = b"config settings 'settings'\n\toption enabled '0'\n"
                config.write_bytes(original)
                result = self.run_hook(key, 'remove', env)
                self.assertEqual(result.returncode, 0, result.stderr)
                backup = root / 'var/run/easywrt' / f'.easywrt-{key}-config'
                self.assertEqual(backup.read_bytes(), original)
                config.unlink()
                bin_dir = base / 'bin'
                bin_dir.mkdir()
                cp = bin_dir / 'cp'
                cp.write_text('#!/bin/sh\nfor last; do :; done\nprintf partial > "$last"\nexit 1\n')
                cp.chmod(0o755)
                fail_env = env.copy()
                fail_env['PATH'] = f'{bin_dir}:{fail_env["PATH"]}'
                result = self.run_hook(key, 'post-remove', fail_env)
                self.assertIn('could not restore', result.stderr)
                self.assertEqual(backup.read_bytes(), original)
                self.assertFalse(config.exists())
                self.assertEqual(list(config.parent.glob(config_name + '.easywrt.*')), [])

                cp.unlink()
                os.symlink(shutil.which('cp'), cp)
                result = self.run_hook(key, 'post-remove', fail_env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(config.read_bytes(), original)
                self.assertFalse(backup.exists())


class ClientIdHookTest(ModuleHookBase):
    def test_lifecycle_preserves_cache_history_and_user_files(self):
        root, log, env, _ = self.make_root('clientid', init_names=('cortex-clientid',))
        cache = root / 'etc/cortex-clientid/cache.json'
        cache.parent.mkdir(parents=True)
        cache.write_text('{"clients":{}}\n')
        (root / 'tmp/cortex-clientid').mkdir(parents=True)
        (root / 'tmp/cortex-clientid/clients.json').write_text('{}\n')
        (root / 'etc/cortex').mkdir(parents=True)
        (root / 'etc/cortex/clientid-note').write_text('keep\n')
        names = ('etc/cortex-clientid/cache.json', 'tmp/cortex-clientid/clients.json',
                 'etc/cortex/clientid-note')
        before = self.snapshot(root, names)
        for action in ('install', 'upgrade'):
            result = self.run_hook('clientid', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.snapshot(root, names), before)
        self.assertEqual(self.read_log(log, 'init.log').count('enable'), 2)
        self.assertEqual(self.read_log(log, 'init.log').count('restart'), 2)
        result = self.run_hook('clientid', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('cortex-clientid stop', self.read_log(log, 'init.log'))
        self.assertIn('cortex-clientid disable', self.read_log(log, 'init.log'))
        self.assertEqual(self.snapshot(root, names), before)
        result = self.run_hook('clientid', 'pre-upgrade', env)
        self.assertEqual(result.returncode, 0, result.stderr)


class DnsActivityHookTest(ModuleHookBase):
    def test_install_does_not_enable_collection_or_touch_dns(self):
        root, log, env, _ = self.make_root(
            'dns-activity', init_names=('easywrt-activity',),
            extra_commands=('dnsmasq', 'adguardhome'))
        marker = root / 'etc/easywrt-activity/enabled'
        marker.parent.mkdir(parents=True)
        marker.write_text('dnsmasq\n')
        dhcp = root / 'etc/config/dhcp'
        dhcp.write_text("config dnsmasq 'main'\n\toption port '53'\n")
        names = ('etc/easywrt-activity/enabled', 'etc/config/dhcp')
        before = self.snapshot(root, names)
        for action in ('install', 'upgrade'):
            result = self.run_hook('dns-activity', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.snapshot(root, names), before)
            self.assertFalse((log / 'init.log').exists())
            self.assertFalse((log / 'mutation.log').exists())
        result = self.run_hook('dns-activity', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('easywrt-activity stop', self.read_log(log, 'init.log'))
        self.assertIn('easywrt-activity disable', self.read_log(log, 'init.log'))
        self.assertFalse((log / 'mutation.log').exists())
        self.assertEqual(self.snapshot(root, names), before)
        result = self.run_hook('dns-activity', 'post-remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))

    def test_reinstall_resumes_only_the_previously_active_source(self):
        root, log, env, _ = self.make_root('dns-activity', init_names=('easywrt-activity',))
        marker = root / 'etc/easywrt-activity/enabled'
        marker.parent.mkdir(parents=True)
        marker.write_text('adguard\n')
        for source, resume in [('adguard', True), ('dnsmasq', False)]:
            self.assertEqual(self.run_hook('dns-activity', 'remove', env).returncode, 0)
            marker.write_text(source + '\n')
            (log / 'init.log').unlink()
            self.assertEqual(self.run_hook('dns-activity', 'install', env).returncode, 0)
            self.assertEqual('easywrt-activity start' in self.read_log(log, 'init.log'), resume)
            self.assertFalse((marker.parent / 'resume').exists())

    def test_install_never_creates_collection_marker(self):
        root, log, env, _ = self.make_root('dns-activity', init_names=('easywrt-activity',))
        result = self.run_hook('dns-activity', 'install', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((root / 'etc/easywrt-activity/enabled').exists())


class ReloadOnlyHookTest(ModuleHookBase):
    def test_history_packages_install_the_same_guarded_uplink_hook_as_the_installer(self):
        build = runpy.run_path(str(ROOT / 'packaging/build-pilot.py'))
        scripts = (build['ipk_hook']('install', 'upgrade', HOOKS['history']),
                   build['fixed_hook']('upgrade', HOOKS['history']))
        expected = (ROOT / 'install.sh').read_text().split("<<'HISTORY' || return 1\n")[1].split('\nHISTORY\n')[0] + '\n'
        for script in scripts:
            root, _, env, _ = self.make_root('history')
            hook = root / 'etc/hotplug.d/iface/95-easywrt-history'
            subprocess.run(['sh'], input=script, env=dict(env, IPKG_INSTROOT=str(root)), check=True)
            self.assertFalse(hook.exists())
            subprocess.run(['sh'], input=script, env=env, check=True)
            self.assertEqual(hook.read_text(), expected)
            hook.write_text('# local hook\n')
            subprocess.run(['sh'], input=script, env=env, check=True)
            self.assertEqual(hook.read_text(), '# local hook\n')

    def test_history_never_takes_over_collectd_or_rrdtool(self):
        root, log, env, _ = self.make_root(
            'history', extra_commands=('collectd', 'rrdtool'))
        rrd = root / 'usr/share/collectd/rrd/wan.rrd'
        rrd.parent.mkdir(parents=True)
        rrd.write_bytes(b'rrd-data')
        collectd_cfg = root / 'etc/config/luci_statistics'
        collectd_cfg.write_text("config statistics 'collectd'\n\toption Enable '1'\n")
        names = ('usr/share/collectd/rrd/wan.rrd', 'etc/config/luci_statistics')
        before = self.snapshot(root, names)
        for action in ('install', 'upgrade', 'remove', 'post-remove'):
            result = self.run_hook('history', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.snapshot(root, names), before)
            self.assertFalse((log / 'init.log').exists())
            self.assertFalse((log / 'mutation.log').exists())
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))

    def test_storage_only_reloads_luci(self):
        root, log, env, _ = self.make_root(
            'storage', extra_commands=('block', 'mount'))
        config = root / 'etc/config/easywrt'
        config.write_text("config storage 'storage'\n\toption path '/mnt/data'\n")
        (root / 'mnt/data').mkdir(parents=True)
        (root / 'mnt/data/history').write_text('keep\n')
        names = ('etc/config/easywrt', 'mnt/data/history')
        before = self.snapshot(root, names)
        for action in ('install', 'upgrade', 'remove', 'post-remove'):
            result = self.run_hook('storage', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.snapshot(root, names), before)
            self.assertFalse((log / 'init.log').exists())
            self.assertFalse((log / 'mutation.log').exists())
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))

    def test_parental_only_stops_on_removal_and_retains_profiles(self):
        root, log, env, _ = self.make_root('parental', init_names=('easywrt-parental',))
        (root / 'usr/libexec/easywrt-parental').symlink_to(root / 'etc/init.d/easywrt-parental')
        config = root / 'etc/config/easywrt_parental'
        config.write_text("config profile 'homework'\n")
        for action in ('install', 'pre-upgrade', 'upgrade'):
            self.assertEqual(self.run_hook('parental', action, env).returncode, 0)
        self.assertNotIn('easywrt-parental enable', self.read_log(log, 'init.log').splitlines())
        self.assertEqual(self.read_log(log, 'init.log').count('easywrt-parental reload'), 2)
        self.assertEqual(self.run_hook('parental', 'remove', env).returncode, 0)
        self.assertIn('easywrt-parental stop', self.read_log(log, 'init.log'))
        self.assertIn('easywrt-parental disable', self.read_log(log, 'init.log'))
        self.assertEqual(config.read_text(), "config profile 'homework'\n")

    def test_parental_failed_reload_still_refreshes_luci(self):
        root, log, env, _ = self.make_root('parental', init_names=('easywrt-parental',))
        init = root / 'etc/init.d/easywrt-parental'
        init.write_text('#!/bin/sh\n'
                        'echo "easywrt-parental $*" >> "$PILOT_TEST_LOG/init.log"\n'
                        'case "$1" in enabled) exit 0;; reload) exit 1;; esac\n')
        init.chmod(0o755)
        result = self.run_hook('parental', 'upgrade', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('rules could not be applied', result.stderr)
        self.assertIn('easywrt-parental reload', self.read_log(log, 'init.log'))
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))

    def test_parental_disabled_service_still_reconciles_on_upgrade(self):
        root, log, env, _ = self.make_root('parental', init_names=('easywrt-parental',))
        init = root / 'etc/init.d/easywrt-parental'
        init.write_text('#!/bin/sh\n'
                        'echo "easywrt-parental $*" >> "$PILOT_TEST_LOG/init.log"\n'
                        'case "$1" in enabled) exit 1;; esac\n'
                        'exit 0\n')
        init.chmod(0o755)
        helper = root / 'usr/libexec/easywrt-parental'
        helper.write_text('#!/bin/sh\necho "helper $*" >> "$PILOT_TEST_LOG/helper.log"\n')
        helper.chmod(0o755)
        for action in ('install', 'upgrade'):
            result = self.run_hook('parental', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.read_log(log, 'helper.log').splitlines(), ['helper reconcile', 'helper reconcile'])
        self.assertNotIn('easywrt-parental reload', self.read_log(log, 'init.log'))
        self.assertNotIn('easywrt-parental enable', self.read_log(log, 'init.log').splitlines())

    def test_parental_disabled_service_warns_when_reconcile_fails(self):
        root, log, env, _ = self.make_root('parental', init_names=('easywrt-parental',))
        init = root / 'etc/init.d/easywrt-parental'
        init.write_text('#!/bin/sh\n'
                        'echo "easywrt-parental $*" >> "$PILOT_TEST_LOG/init.log"\n'
                        'case "$1" in enabled) exit 1;; esac\n'
                        'exit 0\n')
        init.chmod(0o755)
        helper = root / 'usr/libexec/easywrt-parental'
        helper.write_text('#!/bin/sh\necho "helper $*" >> "$PILOT_TEST_LOG/helper.log"\nexit 1\n')
        helper.chmod(0o755)
        result = self.run_hook('parental', 'upgrade', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Parental controls could not be imported', result.stderr)
        self.assertEqual(self.read_log(log, 'helper.log').splitlines(), ['helper reconcile'])
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))

    def test_sqm_stops_service_and_restores_fixed_on_remove(self):
        root, log, env, base = self.make_root(
            'sqm', init_names=('easywrt-cake-autorate', 'sqm'))
        env = self.add_ucode(env, base)
        config = root / 'etc/config/sqm'
        config.write_text("config queue 'wan'\n\toption enabled '1'\n")
        before = self.snapshot(root, ('etc/config/sqm',))
        hand_dir = root / 'etc/cake-autorate'
        hand_dir.mkdir(parents=True)
        hand = hand_dir / 'config.hand.sh'
        hand.write_text("ul_if='eth0'\n")
        hand_uci = root / 'etc/config/cake-autorate'
        hand_uci.write_text("config autorate 'hand'\n")
        ours_uci = root / 'etc/config/easywrt-autorate'
        ours_uci.write_text(
            "config autorate 'wan'\n"
            "\toption enabled '1'\n"
            "\toption down_mbit '250'\n"
            "\toption up_mbit '25'\n")
        gen_dir = root / 'etc/easywrt-cake-autorate'
        gen_dir.mkdir(parents=True)
        gen = gen_dir / 'config.ew_wan.sh'
        gen.write_text("ul_if='eth0'\n")
        easywrt = root / 'etc/easywrt'
        tx = easywrt / 'transactions/autorate.json'
        tx.parent.mkdir(parents=True, exist_ok=True)
        tx.write_text('{}')
        backups = easywrt / 'backups/autorate/snap1'
        backups.mkdir(parents=True)
        state = easywrt / 'service-ownership.json'
        state.write_text(
            '{"schema":1,"services":{"sqm":{"mode":"managed","wans":{}},'
            '"autorate":{"mode":"managed","wans":{"ew_wan":"' + 'a' * 64 + '"}}}}')

        result = self.run_hook('sqm', 'install', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((log / 'init.log').exists())
        self.assertEqual(
            ours_uci.read_text(),
            "config autorate 'wan'\n\toption enabled '1'\n"
            "\toption down_mbit '250'\n\toption up_mbit '25'\n")

        result = self.run_hook('sqm', 'upgrade', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('easywrt-cake-autorate restart', self.read_log(log, 'init.log'))
        self.assertEqual(
            ours_uci.read_text(),
            "config autorate 'wan'\n\toption enabled '1'\n"
            "\toption down_mbit '250'\n\toption up_mbit '25'\n")

        result = self.run_hook('sqm', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        init_log = self.read_log(log, 'init.log')
        self.assertIn('easywrt-cake-autorate stop', init_log)
        self.assertIn('easywrt-cake-autorate disable', init_log)
        self.assertIn('sqm restart', init_log)
        self.assertFalse(gen.exists())
        self.assertFalse(gen_dir.exists())
        self.assertEqual(
            ours_uci.read_text(),
            "config autorate 'wan'\n\toption enabled '0'\n"
            "\toption down_mbit '250'\n\toption up_mbit '25'\n"
            "\toption easywrt_kept '1'\n")
        self.assertFalse(tx.exists())
        self.assertFalse((easywrt / 'backups/autorate').exists())
        ownership = json.loads(state.read_text())
        self.assertNotIn('autorate', ownership['services'])
        self.assertEqual(ownership['services']['sqm'], {'mode': 'managed', 'wans': {}})
        self.assertTrue(hand.exists())
        self.assertTrue(hand_uci.exists())
        self.assertEqual(self.snapshot(root, ('etc/config/sqm',)), before)
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))

        result = self.run_hook('sqm', 'post-remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(gen.exists())
        self.assertFalse(gen_dir.exists())
        self.assertIn("option enabled '0'", ours_uci.read_text())
        self.assertIn("option down_mbit '250'", ours_uci.read_text())
        self.assertTrue(hand.exists())
        self.assertTrue(hand_uci.exists())
        self.assertEqual(self.snapshot(root, ('etc/config/sqm',)), before)

    def test_sqm_remove_turns_off_quoted_autorate_sections(self):
        root, _, env, _ = self.make_root(
            'sqm', init_names=('easywrt-cake-autorate', 'sqm'))
        ours_uci = root / 'etc/config/easywrt-autorate'
        ours_uci.write_text(
            "config 'autorate' 'wan'\n"
            "\toption 'enabled' '1'\n"
            "\toption 'down_mbit' '250'\n"
            "\toption enabled '1'\n")
        result = self.run_hook('sqm', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            ours_uci.read_text(),
            "config 'autorate' 'wan'\n"
            "\toption enabled '0'\n"
            "\toption 'down_mbit' '250'\n"
            "\toption easywrt_kept '1'\n")

    def test_sqm_remove_keeps_default_config_off_without_section(self):
        root, _, env, _ = self.make_root(
            'sqm', init_names=('easywrt-cake-autorate', 'sqm'))
        ours_uci = root / 'etc/config/easywrt-autorate'
        ours_uci.write_text('# Automatic speed settings.\n')
        result = self.run_hook('sqm', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(ours_uci.read_text(), '# Automatic speed settings.\n')

    def test_sqm_remove_deletes_config_when_rewrite_fails(self):
        root, _, env, base = self.make_root(
            'sqm', init_names=('easywrt-cake-autorate', 'sqm'))
        ours_uci = root / 'etc/config/easywrt-autorate'
        ours_uci.write_text(
            "config autorate 'wan'\n"
            "\toption enabled '1'\n"
            "\toption down_mbit '250'\n")
        bindir = base / 'bin'
        bindir.mkdir()
        mv = bindir / 'mv'
        mv.write_text('#!/bin/sh\nexit 1\n')
        mv.chmod(0o755)
        env['PATH'] = f'{bindir}:{env.get("PATH", "")}'
        result = self.run_hook('sqm', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(ours_uci.exists())
        self.assertEqual(list(ours_uci.parent.glob('easywrt-autorate.easywrt.*')), [])
        self.assertIn('Could not save Automatic speed settings', result.stderr)

    def test_sqm_remove_does_not_restart_sqm_when_nothing_was_active(self):
        root, log, env, _ = self.make_root(
            'sqm', init_names=('easywrt-cake-autorate', 'sqm'))
        for name in ('easywrt-cake-autorate', 'sqm'):
            script = root / 'etc/init.d' / name
            script.write_text(
                '#!/bin/sh\n'
                f'echo "{name} $*" >> "$PILOT_TEST_LOG/init.log"\n'
                '[ "$1" = enabled ] && exit 1\n'
                'exit 0\n')
            script.chmod(0o755)
        result = self.run_hook('sqm', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        init_log = self.read_log(log, 'init.log')
        self.assertIn('easywrt-cake-autorate stop', init_log)
        self.assertNotIn('sqm restart', init_log)

    def test_sqm_remove_restarts_sqm_when_generated_config_existed(self):
        root, log, env, _ = self.make_root(
            'sqm', init_names=('easywrt-cake-autorate', 'sqm'))
        for name in ('easywrt-cake-autorate', 'sqm'):
            script = root / 'etc/init.d' / name
            script.write_text(
                '#!/bin/sh\n'
                f'echo "{name} $*" >> "$PILOT_TEST_LOG/init.log"\n'
                '[ "$1" = enabled ] && exit 1\n'
                'exit 0\n')
            script.chmod(0o755)
        gen_dir = root / 'etc/easywrt-cake-autorate'
        gen_dir.mkdir(parents=True)
        (gen_dir / 'config.ew_wan.sh').write_text("ul_if='eth0'\n")
        result = self.run_hook('sqm', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('sqm restart', self.read_log(log, 'init.log'))
        self.assertFalse(gen_dir.exists())

    def test_sqm_remove_ignores_job_with_reused_pid(self):
        import os
        root, log, env, _ = self.make_root(
            'sqm', init_names=('easywrt-cake-autorate', 'sqm'))
        for name in ('easywrt-cake-autorate', 'sqm'):
            script = root / 'etc/init.d' / name
            script.write_text(
                '#!/bin/sh\n'
                f'echo "{name} $*" >> "$PILOT_TEST_LOG/init.log"\n'
                '[ "$1" = enabled ] && exit 1\n'
                'exit 0\n')
            script.chmod(0o755)
        jobs = root / 'tmp/easywrt-sqm-jobs'
        jobs.mkdir(parents=True)
        try:
            with open('/proc/self/stat') as f:
                start = int(f.read().rsplit(') ', 1)[1].split()[19])
            mismatch = start + 12345
        except OSError:
            mismatch = 999999999
        (jobs / 'job.json').write_text(json.dumps({
            'state': 'running', 'pid': os.getpid(), 'starttime': mismatch,
            't0': 9999999999}))
        result = self.run_hook('sqm', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('still running', result.stderr)
        self.assertIn('easywrt-cake-autorate stop', self.read_log(log, 'init.log'))

    def test_sqm_upgrade_and_remove_refuse_while_a_job_is_active(self):
        root, log, env, base = self.make_root(
            'sqm', init_names=('easywrt-cake-autorate', 'sqm'))
        jobs = root / 'tmp/easywrt-sqm-jobs'
        jobs.mkdir(parents=True)
        job = jobs / 'job.json'
        job.write_text('{"state":"running","pid":0,"t0":9999999999}')
        bindir = base / 'bin'
        bindir.mkdir()
        for name in ('sleep', 'ucode'):
            stub = bindir / name
            stub.write_text('#!/bin/sh\nexit 0\n')
            stub.chmod(0o755)
        env['PATH'] = f'{bindir}:{env["PATH"]}'
        for action in ('upgrade', 'remove', 'post-remove'):
            result = self.run_hook('sqm', action, env)
            self.assertNotEqual(result.returncode, 0, (action, result.stderr))
            self.assertIn('still running', result.stderr)
            self.assertTrue(job.exists(), action)
            self.assertEqual(self.read_log(log, 'init.log'), '', action)
            self.assertEqual(self.read_log(log, 'rpcd.log'), '', action)

    def test_vpn_leaves_wireguard_settings_alone(self):
        root, log, env, _ = self.make_root('vpn', extra_commands=('wg',))
        config = root / 'etc/config/network'
        config.write_text("config interface 'wg0'\n\toption proto 'wireguard'\n")
        names = ('etc/config/network',)
        before = self.snapshot(root, names)
        for action in ('install', 'upgrade', 'remove', 'post-remove'):
            result = self.run_hook('vpn', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.snapshot(root, names), before)
            self.assertFalse((log / 'init.log').exists())
            self.assertFalse((log / 'mutation.log').exists())
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))


class CloudHookTest(ModuleHookBase):
    def make_cloud(self):
        return self.make_root('cloud', init_names=('easywrt-cloud',))

    def test_no_config_never_starts_or_creates_config(self):
        root, log, env, _ = self.make_cloud()
        config = root / 'etc/easywrt-cloud/config.json'
        for action in ('install', 'upgrade'):
            result = self.run_hook('cloud', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(config.exists())
            self.assertFalse((log / 'init.log').exists())
            self.assertIn('reload', self.read_log(log, 'rpcd.log'))
        result = self.run_hook('cloud', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('easywrt-cloud stop', self.read_log(log, 'init.log'))
        self.assertIn('easywrt-cloud disable', self.read_log(log, 'init.log'))
        self.assertFalse(config.exists())

    def test_existing_config_enables_and_credentials_are_preserved(self):
        root, log, env, _ = self.make_cloud()
        config = root / 'etc/easywrt-cloud/config.json'
        config.parent.mkdir(parents=True)
        config.write_text('{"token":"secret","destination":"r2"}\n')
        config.chmod(0o600)
        before = self.snapshot(root, ('etc/easywrt-cloud/config.json',))
        for action in ('install', 'upgrade'):
            result = self.run_hook('cloud', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.snapshot(root, ('etc/easywrt-cloud/config.json',)), before)
        self.assertEqual(self.read_log(log, 'init.log').count('enable'), 2)
        self.assertEqual(self.read_log(log, 'init.log').count('restart'), 2)
        for action in ('remove', 'post-remove'):
            result = self.run_hook('cloud', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.snapshot(root, ('etc/easywrt-cloud/config.json',)), before)
        self.assertIn('easywrt-cloud stop', self.read_log(log, 'init.log'))
        self.assertIn('easywrt-cloud disable', self.read_log(log, 'init.log'))


class AnalyticsHookTest(ModuleHookBase):
    def make_analytics(self, marker=None, regions=False):
        root, log, env, _ = self.make_root(
            'analytics', init_names=('easywrt-analytics',),
            extra_commands=('dnsmasq', 'nlbwmon'))
        state = root / 'etc/easywrt-analytics'
        state.mkdir(parents=True)
        if marker is not None:
            (state / (marker + '.enabled')).write_text('1\n')
        if regions:
            (state / 'regions.enabled').write_text('1\n')
        (state / 'regions.json').write_text('{"v":1,"hourly":{},"daily":{}}\n')
        return root, log, env

    def test_install_without_markers_does_not_enable_or_create_state(self):
        root, log, env = self.make_analytics()
        for action in ('install', 'upgrade'):
            result = self.run_hook('analytics', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse((log / 'init.log').exists())
            self.assertFalse((log / 'mutation.log').exists())
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))
        self.assertEqual((root / 'etc/easywrt-analytics/regions.json').read_text(),
                         '{"v":1,"hourly":{},"daily":{}}\n')

    def test_marker_enables_and_removal_preserves_markers_and_state(self):
        root, log, env = self.make_analytics(marker='events', regions=True)
        names = ('etc/easywrt-analytics/events.enabled',
                 'etc/easywrt-analytics/regions.enabled',
                 'etc/easywrt-analytics/regions.json')
        before = self.snapshot(root, names)
        for action in ('install', 'upgrade'):
            result = self.run_hook('analytics', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.snapshot(root, names), before)
        self.assertEqual(self.read_log(log, 'init.log').count('enable'), 2)
        self.assertEqual(self.read_log(log, 'init.log').count('restart'), 2)
        for action in ('remove', 'post-remove'):
            result = self.run_hook('analytics', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.snapshot(root, names), before)
        self.assertIn('easywrt-analytics stop', self.read_log(log, 'init.log'))
        self.assertIn('easywrt-analytics disable', self.read_log(log, 'init.log'))

    def test_symlink_marker_never_enables_collection(self):
        root, log, env = self.make_analytics()
        outside = root / 'outside'
        outside.write_text('1\n')
        (root / 'etc/easywrt-analytics/events.enabled').symlink_to(outside)
        result = self.run_hook('analytics', 'install', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((log / 'init.log').exists())


class NotifyHookTest(ModuleHookBase):
    def make_notify(self, enabled):
        root, log, env, _ = self.make_root('notify', init_names=('easywrt-notify',))
        config = root / 'etc/config/easywrt-notify'
        config.write_text(f"config notify 'main'\n\toption enabled '{enabled}'\n"
                          "\toption url 'https://hooks.example/key'\n")
        config.chmod(0o600)
        secret = root / 'etc/easywrt-notify.secret'
        secret.write_text('token')
        secret.chmod(0o600)
        names = ('etc/config/easywrt-notify', 'etc/easywrt-notify.secret')
        return root, log, env, config, names

    def test_disabled_config_never_enables_or_starts(self):
        root, log, env, _, names = self.make_notify(0)
        before = self.snapshot(root, names)
        for action in ('install', 'upgrade', 'pre-upgrade'):
            result = self.run_hook('notify', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.read_log(log, 'init.log'), '')
        self.assertIn('reload', self.read_log(log, 'rpcd.log'))
        self.assertEqual(self.snapshot(root, names), before)

    def test_enabled_config_resumes_and_removal_keeps_private_settings(self):
        root, log, env, config, names = self.make_notify(1)
        before = self.snapshot(root, names)
        state = root / 'var/run/easywrt-notify'
        state.mkdir(parents=True)
        (state / 'state.json').write_text('{}')
        for action in ('install', 'upgrade'):
            result = self.run_hook('notify', action, env)
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.read_log(log, 'init.log').count('enable'), 2)
        self.assertEqual(self.read_log(log, 'init.log').count('restart'), 2)

        result = self.run_hook('notify', 'remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('easywrt-notify stop', self.read_log(log, 'init.log'))
        self.assertIn('easywrt-notify disable', self.read_log(log, 'init.log'))
        self.assertFalse(state.exists())
        backup = root / 'var/run/easywrt/.easywrt-notify-config'
        self.assertEqual(backup.stat().st_mode & 0o777, 0o600)

        config.unlink()
        result = self.run_hook('notify', 'post-remove', env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.snapshot(root, names), before)
        self.assertFalse(backup.exists())


class CommonHookContractTest(ModuleHookBase):
    def test_all_hooks_skip_ipkg_instroot_sourced_and_executed(self):
        for key, hook in HOOKS.items():
            with self.subTest(hook=key):
                root, log, env, base = self.make_root(key)
                config = root / 'etc/config/keep'
                config.write_text('keep\n')
                before = config.read_bytes()
                env['IPKG_INSTROOT'] = str(base / 'offline')
                direct = subprocess.run(['/bin/sh', str(hook), 'install'], env=env,
                                        capture_output=True, text=True)
                self.assertEqual(direct.returncode, 0, direct.stderr)
                wrapper = base / 'wrapper.sh'
                wrapper.write_text(
                    '#!/bin/sh\n'
                    '. "$EASYWRT_PILOT_LIB"\n'
                    '. "$EASYWRT_PILOT_HOOK"\n')
                wrapper.chmod(0o755)
                sourced_env = env.copy()
                sourced_env['EASYWRT_PILOT_HOOK'] = str(hook)
                sourced_env['EASYWRT_PILOT_ACTION'] = 'remove'
                sourced = subprocess.run(['/bin/sh', str(wrapper)], env=sourced_env,
                                         capture_output=True, text=True)
                self.assertEqual(sourced.returncode, 0, sourced.stderr)
                self.assertEqual(list(log.iterdir()), [])
                self.assertEqual(config.read_bytes(), before)

    def test_all_hooks_reject_unknown_actions(self):
        for key in HOOKS:
            with self.subTest(hook=key):
                root, log, env, _ = self.make_root(key)
                result = self.run_hook(key, 'bogus', env)
                self.assertEqual(result.returncode, 2)
                self.assertIn('unknown action', result.stderr)
                self.assertEqual(list(log.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
