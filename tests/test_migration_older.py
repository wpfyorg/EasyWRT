import hashlib
import io
import json
import pathlib
import re
import tarfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
PACKAGES = ROOT / "packages"
SMOKE = ROOT / "runtime" / "migration-smoke.sh"
GUEST = ROOT / "runtime" / "migration-guest.sh"

# Local published artifacts. Only r18/r19 are described by packages/update.json
# and only r19 is listed in packages/SHA256SUMS; older digests are pinned here
# and in migration-smoke.sh so offline rehearsals cannot silently swap bytes.
EXPECTED_SHA256 = {
    "luci-theme-easywrt-1.0.0-r3.apk": "04a2fe4a57c34388e256178d9627812603744741beb2a785037e2d7ae25257dd",
    "luci-theme-easywrt_1.0.0-r3_all.ipk": "829359b1ff905e166d26e441ccd1320f44299716fa6eb96a6f4e59b9bd0f3cca",
    "luci-theme-easywrt-1.1.0-r1.apk": "0ba788310e02c9daa4555a0488248f065a7eb7dfb3738f72e072a27e792c935d",
    "luci-theme-easywrt_1.1.0-r1_all.ipk": "2b35ecdfccd51a327948aa304009a94c087f848dc05dcfde0964a14142ace957",
    "luci-theme-easywrt-1.1.0-r6.apk": "e52d5e8bde324ef3fccd0d5a2e1a7a4f256a8c22187826cdf414322194cda954",
    "luci-theme-easywrt_1.1.0-r6_all.ipk": "968216fc22c2931cc2a08708939007b0c109e00d33eba41c5f797ea78f8d15b3",
    "luci-theme-easywrt-1.1.0-r15.apk": "893d910aa7fe9526156dda4b7ef4efca2e80b94da6983a3403bc66c2b338464d",
    "luci-theme-easywrt_1.1.0-r15_all.ipk": "60930c23bfcf5e7fec29a5aca9f4c95bb35b62ad18a4a57d3470173a85e45e58",
    "luci-theme-easywrt-1.1.0-r16.apk": "0a8673eec440683ab0b51ff2ce7f8c205cedfbc0297fe8f7e5428c37260ddbe4",
    "luci-theme-easywrt_1.1.0-r16_all.ipk": "848abcd4bdf7267e6ae8393656854cc78d62352db938f9766a5eef7d81b3b301",
    "luci-theme-easywrt-1.1.0-r17.apk": "1b07d987f09e9b56ab75b34f3b5b7c4850f02f9630bf8dbf91415e9812d1d692",
    "luci-theme-easywrt_1.1.0-r17_all.ipk": "2041f22d42091eb84bf8235bec68a5b3f798930951faa4f373e63ed85c1afe79",
    "luci-theme-easywrt-1.1.0-r18.apk": "6146fee0ba5ba006702e3673a402dad8f34baaf9399c1d765d2e737c773c3593",
    "luci-theme-easywrt_1.1.0-r18_all.ipk": "1dd3fbcc6b906c16b9eaf40efc433eb9310093752272b09060367e0503f459f5",
    "luci-theme-easywrt-1.1.0-r19.apk": "51f5fd593049ec4c809e165504304ea38616fa220d449ab13aae772c32ac0f4f",
    "luci-theme-easywrt_1.1.0-r19_all.ipk": "63f0a3d992ffffd144ff2de934b25cd4a3a31eca719328bcd6537f33c0e36a9d",
}

SUPPORTED = ("1.1.0-r1", "1.1.0-r6", "1.1.0-r15", "1.1.0-r16", "1.1.0-r17", "1.1.0-r18", "1.1.0-r19")
UNSUPPORTED = ("1.0.0-r3",)


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def ipk_files(path):
    with tarfile.open(path, "r:gz") as outer:
        data = outer.extractfile("./data.tar.gz").read()
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as inner:
        return {member.name.lstrip("./") for member in inner.getmembers() if member.isfile() or member.issym()}


class MigrationOlderArtifactsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.smoke = SMOKE.read_text()
        cls.guest = GUEST.read_text()

    def test_inventory_matches_pinned_hashes_and_metadata(self):
        for name, digest in EXPECTED_SHA256.items():
            path = PACKAGES / name
            self.assertTrue(path.is_file(), name)
            self.assertEqual(sha256(path), digest, name)

        sums = {}
        for line in (PACKAGES / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split()
            sums[name] = digest
        self.assertEqual({k: v for k, v in sums.items() if 'r19' in k}, {"luci-theme-easywrt-1.1.0-r19.apk": EXPECTED_SHA256["luci-theme-easywrt-1.1.0-r19.apk"],
                                "luci-theme-easywrt_1.1.0-r19_all.ipk": EXPECTED_SHA256["luci-theme-easywrt_1.1.0-r19_all.ipk"]})

        update = json.loads((PACKAGES / "update.json").read_text())
        self.assertEqual(update["latest"], "1.1.0-r19")
        self.assertEqual(sorted(update["releases"]), ["1.1.0-r18", "1.1.0-r19"])
        for version, entries in update["releases"].items():
            for key, ext in (("apk", "apk"), ("ipk", "ipk")):
                name = f"luci-theme-easywrt-{version}.{ext}" if key == "apk" else f"luci-theme-easywrt_{version}_all.ipk"
                entry = entries[key]
                self.assertEqual(entry["file"], name)
                self.assertEqual(entry["sha256"], EXPECTED_SHA256[name])
                self.assertEqual(entry["size"], (PACKAGES / name).stat().st_size)

    def test_smoke_stages_and_verifies_older_and_legacy_artifacts(self):
        self.assertIn("for old_rel in 1 6 15 16 17 18; do", self.smoke)
        self.assertIn("stage_old()", self.smoke)
        self.assertIn('luci-theme-easywrt-1.1.0-r$old_rel.apk', self.smoke)
        self.assertIn('luci-theme-easywrt_1.1.0-r${old_rel}_all.ipk', self.smoke)
        self.assertIn("luci-theme-easywrt-1.0.0-r3.apk", self.smoke)
        self.assertIn("luci-theme-easywrt_1.0.0-r3_all.ipk", self.smoke)
        self.assertIn("for old_rel in 1 6 15 16 17 18 3; do", self.smoke)
        for name, digest in EXPECTED_SHA256.items():
            if "1.1.0-r19" in name:
                self.assertIn("$root/packages/SHA256SUMS", self.smoke)
            else:
                self.assertIn(f"{digest}  {name}", self.smoke, name)

    def test_guest_rehearses_supported_older_versions(self):
        self.assertIn("for older_rel in 1 6 15 16 17 18; do", self.guest)
        self.assertIn("bundled_optional_expected=13", self.guest)
        self.assertIn("bundled_optional_expected=27", self.guest)
        self.assertIn("bundled_optional_expected=29", self.guest)
        self.assertIn("bundled_optional_expected=31", self.guest)
        self.assertIn("check_bundled_migration_source", self.guest)
        self.assertIn("EASYWRT_SCENARIO older-r$older_rel PASS", self.guest)

        manifest = self.guest.split("cat > /tmp/optional-manifest <<'EOF'\n")[1].split("\nEOF")[0].splitlines()
        manifest = [tuple(line.split()) for line in manifest]
        split_files = {"usr/share/luci/menu.d/easywrt-multiap.json", "usr/share/luci/menu.d/easywrt-wifi.json",
                       "usr/share/rpcd/acl.d/easywrt-wifi.json", "usr/share/luci/menu.d/easywrt-adguard.json",
                       "usr/share/luci/menu.d/easywrt-usteer.json", "usr/share/rpcd/ucode/easywrt-usteer.uc"}
        new_modules = {"easywrt-addon-traffic", "easywrt-addon-latency", "easywrt-addon-clientid",
                       "easywrt-addon-chanai", "easywrt-addon-dns-activity", "easywrt-addon-history",
                       "easywrt-addon-analytics", "easywrt-addon-cloud", "easywrt-addon-storage", "easywrt-addon-sqm"}
        expected = {"1.1.0-r1": 13, "1.1.0-r6": 27, "1.1.0-r15": 29, "1.1.0-r16": 29, "1.1.0-r17": 29, "1.1.0-r18": 31, "1.1.0-r19": 31}
        for version in SUPPORTED:
            files = ipk_files(PACKAGES / f"luci-theme-easywrt_{version}_all.ipk")
            owned = [rel for pkg, rel in manifest
                     if pkg not in new_modules and rel not in split_files and rel in files]
            self.assertEqual(len(owned), expected[version], version)
        for version in ("1.1.0-r1", "1.1.0-r6"):
            files = ipk_files(PACKAGES / f"luci-theme-easywrt_{version}_all.ipk")
            self.assertIn("etc/config/cortex-speedtest", files)
            self.assertIn("usr/libexec/easywrt-services", files)

    def test_unsupported_legacy_r3_is_staged_and_explicitly_refused(self):
        for ext in ("apk", "ipk"):
            name = "luci-theme-easywrt-1.0.0-r3.apk" if ext == "apk" else "luci-theme-easywrt_1.0.0-r3_all.ipk"
            self.assertTrue((PACKAGES / name).is_file(), name)
        files = ipk_files(PACKAGES / "luci-theme-easywrt_1.0.0-r3_all.ipk")
        self.assertNotIn("etc/config/cortex-speedtest", files)
        self.assertNotIn("usr/libexec/easywrt-services", files)
        self.assertIn("www/luci-static/resources/view/easywrt.js", files)

        for marker in (
            "EASYWRT_SCENARIO unsupported-r3 PASS",
            "EASYWRT_UNSUPPORTED: published bundled 1.0.0-r3",
            "check_bundled_migration_source",
            "legacy r3 migration unexpectedly proceeded",
            "legacy r3 refusal changed existing settings or AP trust",
            "bundled_ver=1.0.0-r3",
            "bundled_pkg=/r3-core.$ext",
            "guarded migration preflight",
            "/tmp/stage-legacy",
        ):
            self.assertIn(marker, self.guest)

    def test_guest_keeps_existing_scenarios_and_uses_guarded_wrapper(self):
        for marker in (
            "EASYWRT_SCENARIO seed PASS",
            "EASYWRT_SCENARIO guards PASS",
            "EASYWRT_SCENARIO migrate PASS",
            "EASYWRT_SCENARIO rollback PASS",
            "EASYWRT_SCENARIO repeat PASS",
            "EASYWRT_SCENARIO partial PASS",
            "EASYWRT_SCENARIO interrupted PASS",
            "EASYWRT_UNGUARDED: direct native OPKG core-only install moved the preserved Speed Test conffile to its -opkg.backup sidecar; guarded migration refuses core-only and rollback recovers settings",
            "rollback-bundled --stage \"$migrate_stage\"",
        ):
            self.assertIn(marker, self.guest)
        self.assertNotIn("EASYWRT_BLOCKER", self.guest)
        self.assertNotIn("restore_disabled_services", self.guest)


if __name__ == "__main__":
    unittest.main()
