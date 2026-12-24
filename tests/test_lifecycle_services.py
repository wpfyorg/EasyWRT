"""Check lifecycle script isolation, evidence markers and real-service gates."""
from pathlib import Path
import gzip
import os
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SMOKE = ROOT / 'runtime/lifecycle-smoke.sh'
GUEST = ROOT / 'runtime/lifecycle-guest.sh'
PACKAGES = (
    'luci-theme-easywrt',
    'easywrt-wifi',
    'easywrt-multiap',
    'easywrt-addon-speedtest',
    'easywrt-addon-adguard',
    'easywrt-addon-usteer',
    'easywrt-pilot-catalog',
)


class LifecycleScriptsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.smoke = SMOKE.read_text()
        cls.guest = GUEST.read_text()

    def test_shell_syntax(self):
        subprocess.run(['bash', '-n', str(SMOKE)], check=True)
        subprocess.run(['sh', '-n', str(GUEST)], check=True)

    def test_smoke_uses_unique_workdir_and_never_mutates_shared_runtime(self):
        self.assertIn('work=$(mktemp -d "${TMPDIR:-/tmp}/easywrt-lifecycle.XXXXXX")', self.smoke)
        self.assertIn('trap \'rm -rf "$work"\' EXIT', self.smoke)
        self.assertNotIn('.work/runtime/ram', self.smoke)
        self.assertNotIn('.work/runtime/console.log', self.smoke)
        self.assertIn('EASYWRT_PASS EASYWRT_LIFECYCLE_PASS', self.smoke)
        self.assertIn('EASYWRT_FAIL', self.smoke)
        self.assertIn('LIFECYCLE_SUMMARY', self.smoke)

    def test_guest_busybox_safe_and_reports_missing_real_dependencies(self):
        self.assertNotIn('grep -a', self.guest)
        self.assertNotIn('easywrt.protection engine checks are skipped', self.guest)
        self.assertIn("grep -o 'BusyBox v[0-9][0-9.]*' /bin/busybox", self.guest)
        for marker in (
            'LIFECYCLE_TOOL ucode_socket=absent',
            'for realbin in /usr/bin/AdGuardHome /usr/sbin/usteer; do',
            'echo "LIFECYCLE_TOOL real_daemon $realbin=present"',
            'echo "LIFECYCLE_TOOL real_daemon $realbin=absent"',
            'real AdGuard Home daemon binary is absent; AdGuard service states use fixture config and procd stub, not the real daemon',
            'real uSteer daemon binary is absent; uSteer service states use fixture config and procd stub, not the real daemon',
            'ucode socket.so is absent; protection dependency-missing branch is tested and present-module/auth branch cannot run in this minimal guest',
            'LIFECYCLE_TOOL dependency_bin',
            '[real-rpcd] easywrt.protection object is registered without relying on socket.so',
            '[issue1-protection] engine returns dependency/missing ucode-mod-socket with socket.so absent',
            '[issue1-protection] snapshot returns dependency error not auth',
            '[issue1-protection] configure returns dependency error not auth',
            '[issue1-protection] pair returns dependency error not credentials/auth',
            '[issue1-protection] unpair works without socket.so',
            '[issue1-fake-socket] empty fake socket.so does not fool runtime import dependency check',
            '[issue1-deps] easywrt.dependencies reports exact feature keys and contract package names',
            '[issue1-deps] protection_pairing python3-bcrypt matches guest',
            '[real-rpcd] feature_review works without signed catalog',
            '[real-rpcd] feature_apply without confirmation is not blocked by missing catalog',
            '[real-rpcd] feature_review blocked by missing package feeds',
            '[real-rpcd] feature_apply rejected by missing package feeds',
            '[real-rpcd] feature_review blocked by empty package feeds',
            '[real-rpcd] feature_apply rejected by empty package feeds',
            '[real-rpcd] feature_review blocked by offline marker',
            '[real-rpcd] feature_apply rejected by offline marker',
            '[real-acl] read-only addons viewer reads feature_review',
            '[real-acl] read-only addons viewer cannot feature_apply',
            '[fixture-adguard-auth] HTTP 401 auth fixture requires native ucode socket.so',
            '[fixture-procd-stub]',
            'LIFECYCLE_SUMMARY pass=$pass_count fail=$fail_count skip=$skip_count blockers=$blocker_count',
        ):
            self.assertIn(marker, self.guest)

    def test_guest_checks_missing_disabled_running_and_setup_ready_states(self):
        for marker in (
            "option enabled '0'",
            'uSteer missing service reports action=setup',
            'uSteer existing config/service reports action=open',
            'uSteer fixture stub service is running under procd',
            'AdGuard missing service reports action=setup',
            'AdGuard config with users but no saved access reports action=setup',
            'AdGuard saved access reports action=open (ready)',
            'AdGuard running service without saved access still reports action=setup',
            'AdGuard running external state with saved access reports action=open (ready)',
            'AdGuard fixture stub service is running under procd',
        ):
            self.assertIn(marker, self.guest)

    def test_guest_preserves_external_config_and_documents_no_bypass(self):
        for marker in (
            'AdGuard install left external config/DNS unchanged',
            'AdGuard disabled-state removal left config/init untouched',
            'AdGuard install left running external config/DNS unchanged',
            'AdGuard install left external service running (pid unchanged)',
            'uSteer install left external config unchanged',
            'uSteer removal left external config unchanged',
            'uSteer removal left external service running (pid unchanged)',
            'AdGuard removal left external config/DNS/init untouched',
            'AdGuard removal left external service running',
            'signed RPC guard blocks first',
            'hook refused but package manager ignored pre-deinstall failure',
            'ensure_adguard_installed',
            'read-only addons viewer cannot apply',
            'read-only addons viewer cannot save onboarding',
            'read-only protection viewer cannot toggle',
            'read-only profiles viewer reads easywrt.usteer status',
            'profiles viewer cannot write protection',
            '/etc/init.d/usteer stop',
            '/etc/init.d/adguardhome stop',
            'Speed Test remove succeeded with partial integration files',
            'Speed Test remove failed with partial integration files',
            'Speed Test partial integration removal executed',
            '[fixture-lock] native package lock fixture holds',
            '[fixture-lock] unlocked package lock file is not reported busy',
            '[rpc] package-manager lock held test skipped: native flock fixture unavailable',
        ):
            self.assertIn(marker, self.guest)


class LifecycleSmokeIsolationTest(unittest.TestCase):
    def make_tree(self):
        tmp = tempfile.TemporaryDirectory(prefix='lifecycle smoke ')
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        repo = base / 'repo'
        runtime = repo / 'runtime'
        runtime.mkdir(parents=True)
        shutil.copy2(SMOKE, runtime / 'lifecycle-smoke.sh')
        shutil.copy2(SMOKE.with_name('build-boot.sh'), runtime)
        os.chmod(runtime / 'lifecycle-smoke.sh', 0o755)
        (runtime / 'lifecycle-guest.sh').write_text('#!/bin/sh\nexit 0\n')
        (repo / 'overlay').mkdir()
        (repo / 'overlay/dummy').write_text('dummy\n')
        packaging = repo / 'packaging'
        packaging.mkdir()
        builder = packaging / 'build-pilot.py'
        builder.write_text(
            '#!/usr/bin/env python3\n'
            'import pathlib, sys\n'
            'out = pathlib.Path(sys.argv[sys.argv.index("--output") + 1])\n'
            'out.mkdir(parents=True, exist_ok=True)\n'
            'for pkg in ' + repr(PACKAGES) + ':\n'
            '    (out / (pkg + "-1.1.0-r99.apk")).write_bytes(b"apk")\n'
            '    (out / (pkg + "_1.1.0-r99_all.ipk")).write_bytes(b"ipk")\n')
        os.chmod(builder, 0o755)
        install = repo / 'install.sh'
        install.write_text('#!/bin/sh\n[ "${1:-}" = "--version" ] && echo 1.1.0-r99\n')
        os.chmod(install, 0o755)
        vm = repo / '.work/runtime'
        vm.mkdir(parents=True)
        (vm / 'openwrt-24.10.5-armsr-armv8-generic-kernel.bin').write_bytes(b'kernel')
        (vm / 'openwrt-24.10.5-armsr-armv8-rootfs.cpio.gz').write_bytes(gzip.compress(b''))
        boot = vm / 'boot'
        boot.write_text(
            '#!/bin/sh\n'
            'printf "%s\\n" "$FAKE_BOOT_OUTPUT"\n'
            'exit "${FAKE_BOOT_STATUS:-0}"\n')
        os.chmod(boot, 0o755)
        worktmp = base / 'tmp'
        worktmp.mkdir()
        return repo, worktmp

    def run_smoke(self, output, status=0):
        repo, worktmp = self.make_tree()
        env = os.environ.copy()
        env.update({
            'FAKE_BOOT_OUTPUT': output,
            'FAKE_BOOT_STATUS': str(status),
            'TMPDIR': str(worktmp),
        })
        result = subprocess.run(
            ['bash', str(repo / 'runtime/lifecycle-smoke.sh'), 'opkg'],
            cwd=repo, env=env, capture_output=True, text=True)
        return result, repo, worktmp

    def test_success_markers_summary_and_cleanup(self):
        output = ('LIFECYCLE_SUMMARY pass=3 fail=0 skip=1 blockers=2\n'
                  'EASYWRT_PASS EASYWRT_LIFECYCLE_PASS')
        result, repo, worktmp = self.run_smoke(output)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('LIFECYCLE_SUMMARY pass=3 fail=0 skip=1 blockers=2', result.stdout)
        self.assertEqual(list(worktmp.iterdir()), [])
        self.assertFalse((repo / '.work/runtime/ram').exists())
        self.assertFalse((repo / '.work/runtime/console.log').exists())

    def test_missing_markers_or_summary_fail_even_with_zero_exit(self):
        summary = 'LIFECYCLE_SUMMARY pass=1 fail=0 skip=0 blockers=0'
        for output in (
            'EASYWRT_PASS EASYWRT_LIFECYCLE_PASS',
            summary + '\nEASYWRT_PASS',
            summary + '\nEASYWRT_LIFECYCLE_PASS',
            summary,
            '',
        ):
            with self.subTest(output=output):
                result, _, worktmp = self.run_smoke(output)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('guest failed', result.stderr)
                self.assertEqual(list(worktmp.iterdir()), [])

    def test_explicit_fail_marker_overrides_pass_markers(self):
        output = ('EASYWRT_FAIL EASYWRT_LIFECYCLE_FAIL\n'
                  'LIFECYCLE_SUMMARY pass=1 fail=1 skip=0 blockers=0\n'
                  'EASYWRT_PASS EASYWRT_LIFECYCLE_PASS')
        result, _, worktmp = self.run_smoke(output)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('EASYWRT_FAIL', result.stderr)
        self.assertEqual(list(worktmp.iterdir()), [])

    def test_nonzero_boot_exit_fails_even_with_markers(self):
        output = ('LIFECYCLE_SUMMARY pass=1 fail=0 skip=0 blockers=0\n'
                  'EASYWRT_PASS EASYWRT_LIFECYCLE_PASS')
        result, _, _ = self.run_smoke(output, status=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('boot exit 1', result.stderr)


if __name__ == '__main__':
    unittest.main()
