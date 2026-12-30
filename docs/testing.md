# Building and testing EasyWRT

Run commands from the repository root on a development computer, not on the router. The host tests use local fixtures. They do not apply network settings, format a USB drive or upload DNS history.

## r25 pilot checks

The full development pilot includes 18 packages. Rebuild the overlay before `tests.test_overlay` and move aside cached `.work/update-fixture/split-r{19,20,21}` directories before `runtime/update-fixtures.sh split` when source files change. Fixture revision numbers are not public release versions.

`tests.test_analytics_runtime` exercises the actual ucode imports, event checkpoint/restore and sampled regional counters against isolated files. `tests.test_analyticsstore_r25` checks USB identity, replacement and missing storage support. The pilot guests also verify that installation leaves collection off, then enable events through rpcd, check the checkpoint and Timeline response, and turn collection off again. These tests do not confirm live radio measurements, client attribution or a physical USB reboot.

## Host checks

Use Python 3, a POSIX shell, Node.js with `node:sqlite` (tested with 22.23.5), and jsdom 26.1.0. If jsdom is missing, the existing test setup command is `npm install --prefix .work/tests --no-save jsdom@26.1.0`. No npm packages are installed on the router.

```sh
python3 packaging/activity_catalog.py --check
python3 build.py
python3 -m unittest discover -s tests -p 'test_*.py' -v
NODE_PATH=.work/tests/node_modules node --test tests/*.test.cjs cloudflare/worker.test.mjs
```

Rebuild `dist/easywrt-files.tar.gz` after editing `overlay/`. The overlay test compares every file, including modes, with this archive. No donor firmware is needed.

For [Smart Queues and parental controls](features.md#smart-queues-development-build), run `python3 -m unittest tests.test_sqm_rpc tests.test_parental` and `NODE_PATH=.work/tests/node_modules node --test tests/sqm-optional.test.cjs tests/parental.test.cjs`. These use fixtures. Verify CAKE performance and actual IPv4/IPv6 traffic, including existing connections and bypass paths, on a separate test network.

**Check skipped tests.** For full coverage, provide native ucode builds in `.work/ctest/` and `.work/ctest25/`, each with `ucode` and its matching `fs.so` and `socket.so`. Some fixtures only search these directories, even if `ucode` is on `PATH`. AP pairing also needs `/usr/bin/ssh-keygen`. The protection RPC test accepts `UCODE` or looks for `.work/ctest25/ucode` then `ucode` on `PATH`.

The standalone device identity fixture is not part of either runner. Run it against each available build:

```sh
for d in .work/ctest .work/ctest25; do
  "$d/ucode" -L "$PWD/$d/*.so" -L "$PWD/overlay/usr/share/ucode/*.uc" tests/identity.uc || exit 1
done
```

### What each suite covers

Files are under `tests/` unless noted. Run a single file by replacing the Node glob with its path or the Python discovery pattern with its filename.

| Area | Tests | Checks |
| --- | --- | --- |
| Installation | `test_installer.py`, `test_overlay.py` | Optional feed packages, Bootstrap recovery, archive contents, menu and ACL references |
| EasyWRT updates | `test_update.py`, `updates.test.cjs` | Version/revision ordering, signed metadata schema, changelog parsing, check state, release signing tool, Management updates UI |
| LuCI | `navigation.test.cjs`, `releases.test.cjs` | Navigation, native tabs, update eligibility and review |
| Dashboard | `dashboard.test.cjs`, `dashboard-tiles.test.cjs` | Module imports, WAN counters, sampling and fallback, chart labels, widgets and protection switches |
| APs | `test_adoption.py`, `test_ap_poll.py`, `test_ap_controller.py`, `ap-inventory.test.cjs`, `apview.test.cjs` | Pairing, permissions, polling, inventory, AP details/actions, Wi-Fi provisioning, groups, backups and rollback |
| Clients | `clients.test.cjs`, `topology.test.cjs` | Association filters, placement, missing data and pagination |
| Recognition | `identity.uc`, `brands.test.cjs`, `recognition.test.cjs` | Identity conflicts, device models, local marks and domain grouping |
| DNS activity | `test_activity.py`, `test_activity_collector.py` | Catalog, ACLs, source parsing, counts, reset and collector fixtures |
| nlbwmon watchdog | `test_nlbwmon_watchdog.py` | Bounded probes, stall detection/recovery, idle/disabled/changed-PID safety, cooldown, no orphan clients, lifecycle and pilot packaging |
| Protection | `profiles.test.cjs`, `protection.test.cjs`, `protection-ui.test.cjs`, `test_adguard_account.py`, `test_blocking.py`, `test_adguard_lifecycle.py`, `test_dns_lifecycle.py` | Profile staging, API validation, confirmations, account rollback, simulated filtering engines, AdGuard ownership choices, DNS snapshot/verify/rollback/fallback and connect-only no-op |
| Issue #1 regressions | `test_issue1_regression.py` | Exact `easywrt.dependencies` feature keys and packages, missing `socket.so` plugin registration/degradation with real `.work/ctest25` socket module, real fixture HTTP 401 auth vs dependency errors, unpair, fake empty `socket.so` rejection, and feature repair preflight checks for missing/empty feeds and the offline marker |
| Service ownership and uSteer | `test_service_ownership.py`, `test_usteer_lifecycle.py` | Durable root-only ownership/transaction/snapshot state, no-secret records, explicit import/connect, DAWN conflict, eligible network and coordination consent, 802.11r preservation, retain/purge |
| Add-on jobs and staging | `test_addons_jobs.py`, `test_pilot_stage_set.py`, `test_timeout_safety.py` | Detached job progress/terminal results/replay/stale recovery, single-command staged set apply/rollback and guards, fixture timeout cleanup |
| Split updater | `test_update_split.py` | Signed matching sets, journal recovery, whole-set rollback, core-only update blocking, release metadata preservation |
| Routing | `routing.test.cjs` | WAN metric staging, rule order and actions, VPN versus main-table routes |
| Storage | `storage.test.cjs`, `test_storage.py`, `test_prepare.py` | Destination selection, USB identity and consent, checkpoint and recovery fixtures |
| Cloudflare | `test_cloud.py`, `cloudflare/worker.test.mjs` | Mock transport, privacy scope, retries, history and archiving with in-memory SQLite and simulated object storage |

For catalog changes, see [catalog maintenance](../catalog/README.md). Optional: `python3 packaging/activity_coverage.py india.txt global.txt` checks coverage against local benchmark files, one domain per line. These lists are not shipped.

## Package builds

After `python3 build.py`, run `python3 packaging/build-ipk.py` for OPKG or `./packaging/build-apk.sh` for APK. The APK script uses macOS command-line tools, Python, pkg-config and OpenSSL 3. It downloads pinned apk-tools, installs Meson and Ninja in a temporary environment, verifies the package and compares the extracted files. Both builders write to `dist/` and default to the release reported by `sh install.sh --version`. Set `VERSION` for a development build. Never publish different bytes under an existing release version.

## OpenWrt smoke tests

On Apple Silicon with Swift and macOS virtualization available, run one VM at a time. The host downloads checksum-pinned ARM64 images and shares `.work/runtime/` between runs. The guest has no external network or persistent disk. **Never run the guest scripts on a real router.** They change passwords, packages and settings.

- `OPENWRT_RELEASE=25.12.7 runtime/smoke.sh` checks the unpacked overlay, login, session, native status page and assets via `runtime/guest.sh`.
- For installer tests, use the **published** package pair from `packages/` matching the version and hashes in `install.sh`. Copy them into `dist/` in a clean checkout. A new local build or `VERSION` alone will not satisfy the pinned checks.

```sh
OPENWRT_RELEASE=24.10.5 runtime/smoke.sh opkg
OPENWRT_RELEASE=25.12.6 runtime/smoke.sh apk
OPENWRT_RELEASE=25.12.7 runtime/smoke.sh apk
```

Run without the `1.0.0-r3` package in `dist/` for fresh installation. Repeat with its matching APK or IPK there for upgrade coverage. The guest checks refusal on temporary storage, simulates persistent mounts and downloads, then exercises real package installation, LuCI authentication, native pages, removal and theme restoration. Look for `EASYWRT_PASS` in `.work/runtime/console.log` before the next run.

Optional APK fixtures: `EASYWRT_FEED` points to an absolute signed feed tree for `verification/load-feed.sh`; `TEST_FEED` supplies `packages.adb` and `luci-i18n-base-fr-*.apk` for a package-manager install/remove check. Neither exercises the full online optional-package transaction.

For the split pilot packages, build staged r19/r20 artifact directories and run the offline cached-image lifecycle smoke (no downloads, no persistent disk, no production credentials). `runtime/pilot-smoke.sh` uses the cached OpenWrt 25.12.6 APK and 24.10.5 OPKG VM images and stages `runtime/pilot-guest.sh`:

```sh
APK=/path/to/apk-tools-3 python3 packaging/build-pilot.py --output /tmp/easywrt-int-r19
# Build r20 from a temp checkout copy with install.sh version set to 1.1.0-r20.
./runtime/pilot-smoke.sh apk  /tmp/easywrt-int-r19 /tmp/easywrt-int-r20
./runtime/pilot-smoke.sh opkg /tmp/easywrt-int-r19 /tmp/easywrt-int-r20
```

Look for `EASYWRT_PASS EASYWRT_PILOT_PASS` in the output. The test installs core-only fresh and checks that no optional module files, menus, ACLs or rpcd objects are present, then installs all 16 feature packages (including `traffic`, `latency`, `clientid`, `chanai`, `dns-activity`, `history`, `cloud`, `storage`, `sqm`, `parental`) plus the signed catalog. It verifies native package ownership, menus/ACL JSON, dependency metadata and real rpcd registration/calls, upgrades r19→r20 preserving config/module data/AP trust/onboarding state, exercises OPKG rollback, removes all add-ons preserving config and data, reinstalls the full set over preserved config, removes add-ons again, removes core restoring Bootstrap, and reinstalls core over existing config. For native Speed Test and Latency RPC coverage, place a trusted, release-matched AArch64 `socket.so` at `.work/runtime/openwrt-<release>-armsr-armv8-ucode/socket.so` (25.12.6 for APK, 24.10.5 for OPKG). The pilot test stages it only in the disposable guest and requires both status calls. Without that file the minimal guest reports the missing module; keep the separate lifecycle tests for missing dependencies.

Both pilot runs passed with the matching socket modules. On the AX6000, an isolated temporary APK root installed the 16 pilot packages with package scripts disabled and a private ubus/rpcd instance. Both status calls passed. This checks package contents and RPC registration, not live service activation, WAN throughput, a reboot or a downgrade of the gateway.

For the updater, `runtime/update-smoke.sh apk` and `runtime/update-smoke.sh opkg` boot isolated OpenWrt 25.12.6 and 24.10.5 VMs with local r18/r19 packages and local signed r19→r20→r21 fixtures. They check the r18→r19 package upgrade, RPC registration, signed metadata acceptance, tampered-signature rejection, a detached update surviving an rpcd reload, health checks and automatic rollback after a deliberately broken r21 package. The fixtures live under `.work/update-fixture/` and use a throwaway usign key generated inside the VM; nothing is published or run on a real router.

For split-package updater coverage, `runtime/update-smoke.sh split-apk` and `runtime/update-smoke.sh split-opkg` build local full 16-package split r19/r20/r21 sets and verify signed matching-set updates, core-only mismatch blocking, tampered metadata/artifact rejection, journal recovery and whole-set rollback. Both pass in isolated guests.

Additional offline pilot rehearsals (cached images, no network/downloads, unique temp workdirs):

```sh
./runtime/lifecycle-smoke.sh opkg
APK=/tmp/easywrt-d-apk/build/src/apk ./runtime/lifecycle-smoke.sh apk
./runtime/migration-smoke.sh apk
./runtime/migration-smoke.sh opkg
./runtime/image-smoke.sh 25.12.6
./runtime/image-smoke.sh 24.10.5
```

- `runtime/lifecycle-smoke.sh` exercises signed install/remove and guards for Speed Test, AdGuard Home and uSteer through real rpcd/UCI/BusyBox/usign/native package managers, with fixture configs and procd stub processes because real AdGuard Home/uSteer binaries are absent from the minimal guest. It also checks ACL/session enforcement, lock/space/update-job blockers, DAWN conflicts and same-guest rpcd reload/restart persistence. When the minimal guest lacks ucode `socket.so`, protection coverage is not skipped: it verifies `easywrt.protection` registration, the structured dependency/missing `['ucode-mod-socket']` result with installed/running/saved/ownership/status preserved, dependency errors (not auth) from snapshot/configure/pair, working unpair, accurate `easywrt.dependencies` missing names for socket/activity/history/protection pairing, and that an empty fake `socket.so` does not fool runtime import checks. Feature repair `feature_review`/`feature_apply` no longer requires the signed pilot catalog (add-on installs remain catalog-gated); it checks missing/empty feeds and the offline marker, refreshes feeds before installing the fixed allowlist packages, and uses detached jobs with postchecks. Restricted ACL sessions are also checked. Real present-module HTTP 401 auth and repaired-vs-unavailable behavior are covered by host fixture tests in `test_issue1_regression.py` with `.work/ctest25`'s real `socket.so`; the guest does not claim real AdGuard Home daemon or real socket-module auth coverage. Direct `apk del` ignores pre-deinstall hook failures (signed RPC guard blocks first, reported as blocker).
- `runtime/migration-smoke.sh` stages published bundled r1/r6/r15–r19 artifacts and a temporary full 16-package r20 split build, verifies preflight guards/full-set catalog entries/ownership/config/AP trust/recovery theme, full-set rollback, repeated/interrupted migration and older r1/r6/r15–r18 paths; legacy 1.0.0-r3 is staged only to verify explicit refusal as an unsupported pre-cortex layout. Migration and bundled rollback exercise the guarded `packaging/pilot/stage-install.sh` wrapper with `--bundled`: it refuses core-only migration from a bundled install, snapshots service enabled/running state and existing configuration (including sidecars), records a transaction journal, restores them after package-manager mutation (including OPKG obsolete-conffile `-opkg.backup` sidecars), and recovers an interrupted transaction on the next invocation. Direct native downgrades and unguarded native core-only installs remain explicitly unsupported and unguarded. A run with findings still prints `EASYWRT_MIGRATION_FINDINGS` and fails rather than claiming pass. OPKG runs do not require apk-tools; APK runs use the local cached tool.

Current guarded-wrapper migration verification: `runtime/migration-smoke.sh apk` and `runtime/migration-smoke.sh opkg` both complete all scenarios with zero findings (`EASYWRT_PASS EASYWRT_MIGRATION_PASS`). Focused host regression tests in `tests/test_pilot_migration_safeguards.py` cover core-only refusal, pre-cortex refusal, disabled/running service restoration, sidecar preservation/cleanup, OPKG backup recovery and SIGKILL interruption recovery. Historical runs below recorded 9 findings before the guarded wrapper existed.
- `runtime/image-smoke.sh <release>` stages the opt-in factory marker/helper from `packaging/pilot/image-stage.sh` into cached OpenWrt 25.12.6/24.10.5 images and checks factory first boot, repeat boot, restored `/overlay/upper` config preservation, unmarked image no-op, interrupted reconciliation and non-secret markers. Default `packaging/imagebuilder.sh` behavior is unchanged unless `--pilot` or `EASYWRT_PILOT_IMAGE=1` is passed.

Latest integrated local verification (Wave 3 P0–P2 expansion): `python3 build.py` and `APK=/tmp/easywrt-d-apk/build/src/apk python3 packaging/build-pilot.py` succeed, emitting 16 native packages. Full Python host suite **565 passed, 1 skipped** (~926s); full Node suite including cloud worker **484 passed, 0 skipped** (~4.6s); `git diff --check` clean. Offline disposable-guest smokes pass: lifecycle OPKG **291 pass / 0 fail / 0 skip / 4 blockers**, lifecycle APK **288 pass / 0 fail / 0 skip / 10 blockers**; pilot OPKG/APK pass (`EASYWRT_PASS EASYWRT_PILOT_PASS`); image 25.12.6/24.10.5 pass (`EASYWRT_PASS EASYWRT_IMAGE_PASS`); split updater OPKG/APK pass (`EASYWRT_UPDATE_SPLIT_PASS EASYWRT_UPDATE_PASS EASYWRT_PASS`). Migration rehearsals at that time ran all scenarios and reported the then-open **9 findings** (published bundled rollback re-enabled `easywrt-aps`; OPKG core-only conffile sidecar); these are now handled by the guarded wrapper described above. New focused host tests cover the new module boundaries (`core-optional`, `shared-optional`, `traffic-optional`, `latency-optional`, `clientid-optional`, `chanai-optional`, `dns-activity-optional`, `storage-cloud-optional`, `sqm-optional`, `history-optional`, `test_multiap_polling`, `test_pilot_module_hooks`, `test_chanai_component`, `test_latency`). The Wave 3 guest smokes above exercised the earlier seven-package split set; the follow-up full-set coverage below now exercises all 16 packages. At Wave 3, the 16-package install and live daemon checks had not yet been run. Pencil/new-screen work remains gated.


Latest full-set guest coverage (P0–P2 modules): built fresh full 16-package r19/r20 APK+IPK artifact sets and ran all offline disposable-guest checks serially (cached OpenWrt 25.12.6 APK and 24.10.5 OPKG images, no network, no persistent disk, no production credentials). `runtime/pilot-smoke.sh` passes for **both APK and OPKG** (`EASYWRT_PASS EASYWRT_PILOT_PASS`): fresh core-only install confirms all 9 new modules' files/menus/ACLs/configs are absent and module rpcd objects are unregistered; full-set r19 install exercises `easywrt-addon-traffic`, `easywrt-addon-latency`, `easywrt-addon-clientid`, `easywrt-addon-chanai`, `easywrt-addon-dns-activity`, `easywrt-addon-history`, `easywrt-addon-cloud`, `easywrt-addon-storage` and `easywrt-addon-sqm` through real native package installs, checks every package file exists, representative native ownership, valid menu/ACL JSON, package dependency metadata, catalog signature/digests, and real rpcd registration plus status/list/snapshot calls (`cortex.clientid`, `cortex.chanai`, `easywrt.activity`, `easywrt.storage`, `easywrt.cloud` and existing objects). `cortex.speedtest`/`cortex.latency` registration is conditionally required only when `socket.so` is present; the minimal guest lacks `ucode-mod-socket`, so those two rpcd objects are not claimed as registered there (same known blocker as lifecycle). Staged r19→r20 full-set upgrade, OPKG rollback, add-on removal, full-set reinstall over preserved config, second removal, core removal restoring Bootstrap and restored-state reinstall all pass, preserving `cortex-speedtest`/`cortex-latency`/`cortex-chanai` configs, client-id cache/history, DNS-activity marker, storage user data and AP trust. `runtime/update-smoke.sh split-apk` and `split-opkg` pass (`EASYWRT_UPDATE_SPLIT_PASS EASYWRT_UPDATE_PASS EASYWRT_PASS`) with signed full 16-package matching-set r19→r20 upgrade, core-only metadata block, tampered metadata/artifact rejection, OPKG version-mismatch block, and r21 health-failure whole-set rollback to r20. `runtime/migration-smoke.sh apk` and `opkg` execute all scenarios (r19→full split r20→rollback, repeated, core-only partial, interrupted/recovery, older r1/r6/r15–r18 and legacy r3 refusal) with full-set catalog/ownership checks; the earlier run reported the then-open 9 findings (bundled rollback re-enabled `easywrt-aps`; OPKG core-only changed the Speed Test conffile until rollback), now resolved by the guarded staged wrapper described above. Focused host tests for the staging helper/full fixtures pass (25 tests including `test_migration_scripts`, `test_pilot_smoke`, `test_pilot_installer`, `test_pilot_stage_set`); no physical router, real daemon binary, real cloud call, USB drive or real `socket.so` guest validation is claimed.

Latest integrated local verification (Round 3): `python3 build.py` and `APK=/tmp/easywrt-d-apk/build/src/apk python3 packaging/build-pilot.py` succeed; full Python host suite **480 passed, 1 skipped** in **~681s**; full Node suite including cloud worker **421 passed, 0 skipped** (~4s); `git diff --check` clean. Offline disposable-guest lifecycle smokes pass: APK **288 pass / 0 fail / 0 skip / 10 blockers** and OPKG **291 pass / 0 fail / 0 skip / 4 blockers** (`EASYWRT_PASS EASYWRT_LIFECYCLE_PASS`), including issue #1 missing-socket registration/degradation/repair preflight/ACL checks. The guest still lacks real AdGuard Home/uSteer daemons and a real native socket module; present-socket HTTP 401 auth and repaired dependency report are host fixture tests using `.work/ctest25`'s real `socket.so`, and real router/daemon states remain unverified. AdGuard lifecycle review fixes are covered by host fixtures (sleep units, lock guard, managed connect guard, account rollback, post-lock review, listener reload, DNS rollback failure, enable checks, restore port coordination and purge ownership ordering), but no real daemon or guest is certified. Local guest assets contain no real AdGuard Home or uSteer daemon binaries, so real daemon config schema/startup, real-daemon retained reinstall and live-router states remain unverified; host tests cover retained reinstall, fail-closed account removal, strict listener preflight, tuning-only no-Wi-Fi-reload and reload-state rollback with fixture configs. DNS helper filtering proof covers configured AdGuard blocking addresses, sinkhole/hosts-style replies and NXDOMAIN; arbitrary rewrite IPs are not treated as filtering proof. Snapshot restore preserves original file uid/gid for AdGuard configs, bracketed IPv6 `[::1]#port` DNS targets are treated as loopback/AdGuard for fallback gates, and managed userless AdGuard setup stops the service and bootstraps an administrator instead of failing the online helper gate. This round did not rerun the updater, pilot, image or migration smokes; earlier results remain fixture/guest-only and not physical-router certification. Two updater-owned findings remain open for that separate track: cleanup failure after a successful set install can be mislabeled in Management UI and a partial cleanup_recovery deletion can strand the journal; update.uc/management.js and recovery tests were not edited here.

UI gating: the Pencil MCP is blocked by the pen.dev plan usage limit, so new native service screens and redesigns are paused. Existing-screen wiring and bug fixes are allowed. Browser QA remains fixture/jsdom-only (actual overlay JS/CSS with mocked LuCI RPC/shell); it does not verify real browser layout, real keyboard/screen-reader behavior or live LuCI modal behavior.

Later 16-package hardware check: the AX6000 retained all 16 r22 packages after reboot. Both radios, AdGuard, uSteer, nlbwmon and collectd were running. One mesh peer required manual reconnection, the USB log volume did not remount, and bandwidth data was explicitly carried across this reboot. This does not verify unattended recovery, cloud uploads or managed-daemon installation and removal.

Earlier seven-package hardware check: on OpenWrt 25.12.6 AX6000, bundled r19 → staged r20 → r21 full APK set retained both radios and DNS. Signed Speed Test removal and reinstall worked through authenticated LuCI; Multi AP wizard mode and AdGuard setup status were verified, and an actual AdGuard reconnect succeeded. This is not a real reboot-persistence test; no physical reboot-persistence claim is made. Remaining open paths: live-router `rpcd`/UCI persistence, real AdGuard Home/uSteer daemon states, real OpenWrt `procd`/`ubus` detached job execution and real OPKG `lockf` contention (host/unit only pending guest validation), direct `apk del` hook behavior, imported fallback requirements, public SSH installer/image defaults, public migration, public channel/rollout and update-channel integration, and real Linux imagebuilder execution (r1/r6 migration paths and guarded bundled migration/rollback are covered in the offline rehearsal; legacy 1.0.0-r3 and direct native downgrades remain unsupported/unguarded).

Integrated pilot artifact sizes (local r19 `dist/pilot/`, compressed package files, not installed flash footprint): core APK 1,031,506 / IPK 1,034,855 bytes; Wi-Fi 33,533 / 33,816; Multi AP 26,668 / 26,960; Speed Test 17,954 / 18,232; AdGuard Home 40,561 / 40,941; uSteer 26,228 / 26,542; signed catalog 2,360,252 / 2,361,761. Installed flash footprint is not yet measured and needs router measurement of extracted files and free `/overlay`.

## Target and hardware checks

`python3 verification/target.py` verifies the official JioRouter AX6000 JIDU6J01 OpenWrt 25.12.7 initramfs and sysupgrade binaries in `.work/fresh/`, checks dependencies and compares LuCI files with the 25.12.7 ARM64 rootfs cached by the VM. It requires `PySquashfsImage` and a `tar` that reads compressed cpio. It does not flash anything.

See [the validation plan](../PLAN.md) for release evidence and manual tests. Host and VM passes do not demonstrate physical radio switching, VLAN rollback, WAN failover, USB erasure, live cloud uploads or long-term monitoring. Use spare hardware, a backup and wired recovery access for disruptive tests.
