# Building and testing EasyWRT

Run commands from the repository root on a development computer, not on the router. The host tests use local fixtures. They do not apply network settings, format a USB drive or upload DNS history.

## Host checks

Use Python 3, a POSIX shell, Node.js with `node:sqlite` (tested with 22.23.5), and jsdom 26.1.0. If jsdom is missing, the existing test setup command is `npm install --prefix .work/tests --no-save jsdom@26.1.0`. No npm packages are installed on the router.

```sh
python3 packaging/activity_catalog.py --check
python3 build.py
python3 -m unittest discover -s tests -p 'test_*.py' -v
NODE_PATH=.work/tests/node_modules node --test tests/*.test.cjs cloudflare/worker.test.mjs
```

Rebuild `dist/easywrt-files.tar.gz` after editing `overlay/`. The overlay test compares every file, including modes, with this archive. No donor firmware is needed.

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
| Protection | `profiles.test.cjs`, `protection.test.cjs`, `protection-ui.test.cjs`, `test_adguard_account.py`, `test_blocking.py` | Profile staging, API validation, confirmations, account rollback and simulated filtering engines |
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

For the updater, `runtime/update-smoke.sh apk` and `runtime/update-smoke.sh opkg` boot isolated OpenWrt 25.12.6 and 24.10.5 VMs with local r18/r19 packages and local signed r19→r20→r21 fixtures. They check the r18→r19 package upgrade, RPC registration, signed metadata acceptance, tampered-signature rejection, a detached update surviving an rpcd reload, health checks and automatic rollback after a deliberately broken r21 package. The fixtures live under `.work/update-fixture/` and use a throwaway usign key generated inside the VM; nothing is published or run on a real router.

## Target and hardware checks

`python3 verification/target.py` verifies the official JioRouter AX6000 JIDU6J01 OpenWrt 25.12.7 initramfs and sysupgrade binaries in `.work/fresh/`, checks dependencies and compares LuCI files with the 25.12.7 ARM64 rootfs cached by the VM. It requires `PySquashfsImage` and a `tar` that reads compressed cpio. It does not flash anything.

See [the validation plan](../PLAN.md) for release evidence and manual tests. Host and VM passes do not demonstrate physical radio switching, VLAN rollback, WAN failover, USB erasure, live cloud uploads or long-term monitoring. Use spare hardware, a backup and wired recovery access for disruptive tests.
