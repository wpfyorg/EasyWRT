"""Verify runtime/pilot-smoke.sh requires guest success markers."""
from pathlib import Path
import gzip
import os
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SMOKE = ROOT / 'runtime/pilot-smoke.sh'
APK_PACKAGES = (
    'luci-theme-easywrt',
    'easywrt-wifi',
    'easywrt-multiap',
    'easywrt-addon-speedtest',
    'easywrt-addon-adguard',
    'easywrt-addon-usteer',
    'easywrt-addon-traffic',
    'easywrt-addon-latency',
    'easywrt-addon-clientid',
    'easywrt-addon-chanai',
    'easywrt-addon-dns-activity',
    'easywrt-addon-history',
    'easywrt-addon-analytics',
    'easywrt-addon-cloud',
    'easywrt-addon-storage',
    'easywrt-addon-sqm',
    'easywrt-addon-parental',
    'easywrt-pilot-catalog',
)


class PilotSmokeTest(unittest.TestCase):
    def make_tree(self, pm='apk'):
        tmp = tempfile.TemporaryDirectory(prefix='pilot smoke ')
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        repo = base / 'repo'
        runtime = repo / 'runtime'
        runtime.mkdir(parents=True)
        shutil.copy2(SMOKE, runtime / 'pilot-smoke.sh')
        shutil.copy2(SMOKE.with_name('build-boot.sh'), runtime)
        os.chmod(runtime / 'pilot-smoke.sh', 0o755)
        (runtime / 'pilot-guest.sh').write_text('#!/bin/sh\nexit 0\n')
        helper = repo / 'packaging/pilot/stage-install.sh'
        helper.parent.mkdir(parents=True)
        shutil.copy2(ROOT / 'packaging/pilot/stage-install.sh', helper)
        os.chmod(helper, 0o755)
        vm = repo / '.work/runtime'
        vm.mkdir(parents=True)
        release = '25.12.6' if pm == 'apk' else '24.10.5'
        (vm / f'openwrt-{release}-armsr-armv8-generic-kernel.bin').write_bytes(b'kernel')
        (vm / f'openwrt-{release}-armsr-armv8-rootfs.cpio.gz').write_bytes(
            gzip.compress(b''))
        boot = vm / 'boot'
        boot.write_text(
            '#!/bin/sh\n'
            'printf "%s\\n" "$FAKE_BOOT_OUTPUT"\n'
            'exit "${FAKE_BOOT_STATUS:-0}"\n')
        os.chmod(boot, 0o755)
        artifacts = []
        for ver in ('r19', 'r20'):
            folder = base / ver
            folder.mkdir()
            for pkg in APK_PACKAGES:
                if pm == 'apk':
                    (folder / f'{pkg}-1.1.0-{ver}.apk').write_bytes(b'apk')
                else:
                    (folder / f'{pkg}_1.1.0-{ver}_all.ipk').write_bytes(b'ipk')
            artifacts.append(folder)
        return repo, artifacts

    def run_smoke(self, output, status=0, pm='apk'):
        repo, (r19, r20) = self.make_tree(pm=pm)
        env = os.environ.copy()
        env['FAKE_BOOT_OUTPUT'] = output
        env['FAKE_BOOT_STATUS'] = str(status)
        return subprocess.run(
            ['bash', str(repo / 'runtime/pilot-smoke.sh'), pm, str(r19), str(r20)],
            cwd=repo, env=env, capture_output=True, text=True)

    def test_success_markers_and_zero_exit_pass(self):
        result = self.run_smoke('EASYWRT_PASS EASYWRT_PILOT_PASS')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('EASYWRT_PASS EASYWRT_PILOT_PASS', result.stdout)

    def test_stages_matching_socket_module(self):
        repo, (r19, r20) = self.make_tree()
        vm = repo / '.work/runtime'
        modules = vm / 'openwrt-25.12.6-armsr-armv8-ucode'
        modules.mkdir()
        (modules / 'socket.so').write_bytes(b'fixture')
        (vm / 'boot').write_text(
            '#!/bin/sh\n'
            'cpio -it < "$2" 2>/dev/null | grep -q "usr/lib/ucode/socket.so" || exit 1\n'
            'echo EASYWRT_PASS EASYWRT_PILOT_PASS\n')
        subprocess.run(['bash', str(repo / 'runtime/pilot-smoke.sh'), 'apk', r19, r20],
                       cwd=repo, check=True, capture_output=True)

    def test_missing_markers_fail_even_with_zero_exit(self):
        for output in ('EASYWRT_PASS', 'EASYWRT_PILOT_PASS', ''):
            with self.subTest(output=output):
                result = self.run_smoke(output)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('missing EASYWRT_PASS EASYWRT_PILOT_PASS', result.stderr)

    def test_explicit_fail_marker_overrides_pass_markers(self):
        result = self.run_smoke(
            'EASYWRT_FAIL EASYWRT_PILOT_FAIL\nEASYWRT_PASS EASYWRT_PILOT_PASS')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('EASYWRT_FAIL', result.stderr)

    def test_nonzero_boot_exit_fails_even_with_markers(self):
        result = self.run_smoke('EASYWRT_PASS EASYWRT_PILOT_PASS', status=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('guest boot exited 1', result.stderr)

    def test_stages_helper_and_canonical_artifact_directories(self):
        repo, (r19, r20) = self.make_tree()
        boot = repo / '.work/runtime/boot'
        boot.write_text(
            '#!/bin/sh\n'
            'list=$(cpio -it < "$2" 2>/dev/null)\n'
            'for want in stage-install.sh \\\n'
            '    r19/luci-theme-easywrt-1.1.0-r19.apk \\\n'
            '    r19/easywrt-addon-sqm-1.1.0-r19.apk \\\n'
            '    r19/easywrt-addon-parental-1.1.0-r19.apk \\\n'
            '    r20/easywrt-addon-analytics-1.1.0-r20.apk \\\n'
            '    r20/easywrt-addon-cloud-1.1.0-r20.apk \\\n'
            '    r20/easywrt-pilot-catalog-1.1.0-r20.apk; do\n'
            '    printf "%s\\n" "$list" | grep -q "$want" || { echo "missing $want"; exit 1; }\n'
            'done\n'
            'echo EASYWRT_PASS EASYWRT_PILOT_PASS\n')
        os.chmod(boot, 0o755)
        env = os.environ.copy()
        env.pop('FAKE_BOOT_OUTPUT', None)
        result = subprocess.run(
            ['bash', str(repo / 'runtime/pilot-smoke.sh'), 'apk', str(r19), str(r20)],
            cwd=repo, env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('EASYWRT_PASS EASYWRT_PILOT_PASS', result.stdout)


    def test_resolves_relative_script_and_artifact_paths_before_cd(self):
        repo, (r19, r20) = self.make_tree()
        caller = repo.parent / 'caller'
        caller.mkdir()
        boot = repo / '.work/runtime/boot'
        boot.write_text(
            '#!/bin/sh\n'
            'list=$(cpio -it < "$2" 2>/dev/null)\n'
            'for want in r19/luci-theme-easywrt-1.1.0-r19.apk \\\n'
            '    r19/easywrt-addon-traffic-1.1.0-r19.apk \\\n'
            '    r20/easywrt-addon-storage-1.1.0-r20.apk \\\n'
            '    r20/easywrt-pilot-catalog-1.1.0-r20.apk; do\n'
            '    printf "%s\\n" "$list" | grep -q "$want" || { echo "missing $want"; exit 1; }\n'
            'done\n'
            'echo EASYWRT_PASS EASYWRT_PILOT_PASS\n')
        os.chmod(boot, 0o755)
        env = os.environ.copy()
        env.pop('FAKE_BOOT_OUTPUT', None)
        result = subprocess.run(
            ['bash', '../repo/runtime/pilot-smoke.sh', 'apk', '../r19', '../r20'],
            cwd=caller, env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('EASYWRT_PASS EASYWRT_PILOT_PASS', result.stdout)

    def test_opkg_only_artifact_directories(self):
        repo, (r19, r20) = self.make_tree(pm='opkg')
        self.assertFalse(list(r19.glob('*.apk')))
        self.assertFalse(list(r20.glob('*.apk')))
        boot = repo / '.work/runtime/boot'
        boot.write_text(
            '#!/bin/sh\n'
            'list=$(cpio -it < "$2" 2>/dev/null)\n'
            'for want in r19/luci-theme-easywrt_1.1.0-r19_all.ipk \\\n'
            '    r19/easywrt-addon-chanai_1.1.0-r19_all.ipk \\\n'
            '    r20/easywrt-addon-dns-activity_1.1.0-r20_all.ipk \\\n'
            '    r20/easywrt-addon-analytics_1.1.0-r20_all.ipk \\\n'
            '    r20/easywrt-pilot-catalog_1.1.0-r20_all.ipk; do\n'
            '    printf "%s\\n" "$list" | grep -q "$want" || { echo "missing $want"; exit 1; }\n'
            'done\n'
            'if printf "%s\\n" "$list" | grep -q "\\.apk$"; then echo "unexpected apk"; exit 1; fi\n'
            'echo EASYWRT_PASS EASYWRT_PILOT_PASS\n')
        os.chmod(boot, 0o755)
        env = os.environ.copy()
        env.pop('FAKE_BOOT_OUTPUT', None)
        result = subprocess.run(
            ['bash', str(repo / 'runtime/pilot-smoke.sh'), 'opkg',
             str(r19), str(r20)],
            cwd=repo, env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('EASYWRT_PASS EASYWRT_PILOT_PASS', result.stdout)
        guest = (ROOT / 'runtime/pilot-guest.sh').read_text()
        self.assertIn('catalog_file()', guest)
        self.assertNotIn('addons/luci-theme-easywrt-1.1.0-r19.apk', guest)


if __name__ == '__main__':
    unittest.main()
