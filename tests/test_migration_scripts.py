import hashlib
import pathlib
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SMOKE = ROOT / "runtime" / "migration-smoke.sh"
GUEST = ROOT / "runtime" / "migration-guest.sh"
UPDATE_SMOKE = ROOT / "runtime" / "update-smoke.sh"


class MigrationScriptsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.smoke = SMOKE.read_text()
        cls.guest = GUEST.read_text()
        cls.update_smoke = UPDATE_SMOKE.read_text()

    def test_shell_syntax(self):
        subprocess.run(["bash", "-n", str(SMOKE)], check=True)
        subprocess.run(["sh", "-n", str(GUEST)], check=True)

    def test_smoke_uses_isolated_workdir_and_long_boot_timeout(self):
        self.assertIn('work=$(mktemp -d /tmp/easywrt-migration.XXXXXX)', self.smoke)
        self.assertIn('boot_timeout=${MIGRATION_BOOT_TIMEOUT:-600}', self.smoke)
        self.assertIn('sed "s/now() + 120/now() + $boot_timeout/" "$root/runtime/boot.swift" > "$work/boot.swift"', self.smoke)
        self.assertIn('codesign -s - --entitlements "$work/entitlements.plist" -f "$work/boot"', self.smoke)
        self.assertNotIn('.work/runtime/ram', self.smoke)
        self.assertNotIn('.work/runtime/console.log', self.smoke)

    def test_smoke_rewrites_version_line_in_temp_copy_regardless_of_public_version(self):
        # The staged target stays the historical r20 fixture, but the source
        # version in the temporary copy is matched by pattern, not pinned to
        # r19, so bumping the public install.sh version cannot break this.
        self.assertIn('python3 - "$work/src/install.sh" 1.1.0-r20', self.smoke)
        self.assertIn("re.subn(r'^version=.*$', 'version=' + sys.argv[2]", self.smoke)
        self.assertNotIn("version=1.1.0-r19", self.smoke)
        self.assertIn("grep -qx 'version=1.1.0-r20' \"$work/src/install.sh\"", self.smoke)

    def test_update_smoke_takes_historical_r19_from_packages_not_dist(self):
        self.assertIn('cp "$root/packages/luci-theme-easywrt-1.1.0-r19.apk" r19.apk', self.update_smoke)
        self.assertIn('cp "$root/packages/luci-theme-easywrt_1.1.0-r19_all.ipk" r19.ipk', self.update_smoke)
        self.assertNotIn("$root/dist/luci-theme-easywrt-1.1.0-r19", self.update_smoke)
        self.assertNotIn("$root/dist/luci-theme-easywrt_1.1.0-r19", self.update_smoke)

    def test_smoke_stages_all_local_older_release_artifacts(self):
        self.assertIn('for old_rel in 1 6 15 16 17 18; do', self.smoke)
        self.assertIn('luci-theme-easywrt-1.1.0-r$old_rel.apk', self.smoke)
        self.assertIn('luci-theme-easywrt_1.1.0-r${old_rel}_all.ipk', self.smoke)
        self.assertIn('staged packages/$old_file sha256', self.smoke)
        for rel in (15, 16, 17, 18, 19):
            for name in (
                f"luci-theme-easywrt-1.1.0-r{rel}.apk",
                f"luci-theme-easywrt_1.1.0-r{rel}_all.ipk",
            ):
                self.assertTrue((ROOT / "packages" / name).is_file(), name)
        sums = (ROOT / "packages" / "SHA256SUMS").read_text().splitlines()
        for line in sums:
            digest, name = line.split()
            actual = hashlib.sha256((ROOT / "packages" / name).read_bytes()).hexdigest()
            self.assertEqual(actual, digest, name)

    def test_guest_rehearses_interruption_and_older_releases(self):
        for marker in (
            "EASYWRT_MIGRATION_START",
            "EASYWRT_SCENARIO seed PASS",
            "EASYWRT_SCENARIO guards PASS",
            "EASYWRT_SCENARIO migrate PASS",
            "EASYWRT_SCENARIO rollback PASS",
            "EASYWRT_SCENARIO repeat PASS",
            "EASYWRT_SCENARIO partial PASS",
            "EASYWRT_SCENARIO interrupted PASS",
            "EASYWRT_INTERRUPTED: unguarded native core-only install left an interrupted partial split state",
            "EASYWRT_INTERRUPTED: rollback interrupted after removing easywrt-addon-usteer",
            "EASYWRT_UNGUARDED: direct native OPKG core-only install moved the preserved Speed Test conffile to its -opkg.backup sidecar; guarded migration refuses core-only and rollback recovers settings",
            'EASYWRT_SCENARIO older-r$older_rel PASS',
            "EASYWRT_PASS EASYWRT_MIGRATION_PASS",
        ):
            self.assertIn(marker, self.guest)
        self.assertIn("for older_rel in 1 6 15 16 17 18; do", self.guest)
        self.assertIn("analytics:easywrt-addon-analytics", self.smoke)
        self.assertIn("easywrt-addon-analytics", self.guest)
        self.assertIn("verify_ownership split-partial", self.guest)
        self.assertIn("prepare_migration_stage", self.guest)
        self.assertIn("rollback-bundled --stage \"$migrate_stage\"", self.guest)
        self.assertIn("--bundled \"$bundled_pkg\"", self.guest)
        self.assertIn("guarded migration refused core-only from bundled before mutation", self.guest)
        self.assertIn("supported rollback used guarded staged wrapper", self.guest)
        self.assertNotIn("restore_disabled_services", self.guest)
        self.assertNotIn("EASYWRT_BLOCKER", self.guest)
        self.assertIn("--force-downgrade", self.guest)
        self.assertIn("direct native downgrades are unguarded", self.guest)
        self.assertNotIn("--force-overwrite", self.guest)
        self.assertNotIn("--force-overwrite", self.smoke)
        self.assertIn("/etc/easywrt-aps/trust-test", self.guest)
        self.assertIn("sha256sum -c /tmp/state.sha256", self.guest)
        self.assertIn('grep -q \'^EASYWRT_MIGRATION_FINDINGS \'', self.smoke)
        self.assertIn("grep -q 'EASYWRT_FAIL'", self.smoke)
        self.assertIn('cp "$root/packaging/pilot/stage-install.sh" "$work/stage/stage-install.sh"', self.smoke)
        self.assertIn('cp "$work/r20/$pkg-1.1.0-r20.apk" "$work/stage/r20/$pkg-1.1.0-r20.apk"', self.smoke)
        self.assertIn('cp "$work/r20/${pkg}_1.1.0-r20_all.ipk" "$work/stage/r20/${pkg}_1.1.0-r20_all.ipk"', self.smoke)


if __name__ == "__main__":
    unittest.main()
