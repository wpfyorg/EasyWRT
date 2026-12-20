# EasyWRT — a board-independent LuCI interface for OpenWrt

**1.0.0-r3 · Community test build for APK and OPKG.** Not firmware. Do not flash these packages. EasyWRT provides a Cortex-based login and dashboard, live router statistics, responsive search and navigation, and the existing LuCI Software manager with the router's native permissions. It does not install Nokia firmware or change network settings.

[Downloads and checksums](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.0.0-r3) · [Report results](https://github.com/wpfyorg/EasyWRT/issues/new?template=router-test.yml) · [Issues](https://github.com/wpfyorg/EasyWRT/issues)

## One-command install

Set a root password, back up settings, apply or discard pending LuCI changes and keep wired SSH available. Review [install.sh](install.sh) before running as root. Prefer a spare router for testing.

```sh
wget -O- https://raw.githubusercontent.com/wpfyorg/EasyWRT/main/install.sh | sh
```

The installer detects APK or OPKG. **You do not need to switch to Bootstrap.** It checks Bootstrap's package, files and registration, installs or repairs it through the configured feeds when necessary, and selects EasyWRT. An active alternative theme is remembered for removal. Run the same command to upgrade r1/r2. Sign out and reload after installation.

The installer tries the tagged package on raw.githubusercontent.com first, then GitHub Releases if the download fails. Both use the same pinned SHA-256. If the old r2 installer is cached, replace `main` in the command with `v1.0.0-r3`.

### Requirements

- Existing OpenWrt with writable persistent storage, ucode LuCI, `luci-base`, `luci-mod-status`, and `luci-app-package-manager`. Not stock ISP firmware, recovery mode or legacy Lua/OPKG-only LuCI with `luci-app-opkg`.
- ARM64 VM tests: OpenWrt 24.10.5 (OPKG), 25.12.6 and 25.12.7 (APK). Other platforms are eligible if the checks pass; not every snapshot is compatible.
- Jio AX6000 JIDU6101 and JIDU6J01 25.12.7 and [JIDU6J11 snapshot](https://github.com/SahilB69/jidu6j11-openwrt/releases/tag/snapshot-20261219) JIDU6111 standard and JIDU6711 minimal were inspected for required packages, not tested on hardware. Never flash firmware for another model.

## Manual install

If GitHub is inaccessible from the router, download the appropriate file on another computer and transfer it to `/tmp/`. Confirm Bootstrap is installed and registered for manual installation. Check `sha256sum` on the router against the trusted values below. Both files are unsigned. Checksums detect corruption, not publisher identity.

- [APK](https://raw.githubusercontent.com/wpfyorg/EasyWRT/v1.0.0-r3/packages/luci-theme-easywrt-1.0.0-r3.apk): `04a2fe4a57c34388e256178d9627812603744741beb2a785037e2d7ae25257dd`
- [OPKG](https://raw.githubusercontent.com/wpfyorg/EasyWRT/v1.0.0-r3/packages/luci-theme-easywrt_1.0.0-r3_all.ipk): `829359b1ff905e166d26e441ccd1320f44299716fa6eb96a6f4e59b9bd0f3cca`

Run only the matching command:

```sh
# APK
apk --no-network add --allow-untrusted /tmp/luci-theme-easywrt-1.0.0-r3.apk
# OPKG
opkg install /tmp/luci-theme-easywrt_1.0.0-r3_all.ipk
```

## Rollback

Use `apk del luci-theme-easywrt` or `opkg remove luci-theme-easywrt`. Removal restores the previous theme if still available, otherwise Bootstrap. For manual recovery with Bootstrap installed:

```sh
uci set luci.main.mediaurlbase='/luci-static/bootstrap'
uci commit luci
/etc/init.d/uhttpd restart
```

Remove EasyWRT before upgrading firmware; configuration backups do not preserve installed packages. Report successes and failures without passwords, keys, cookies, configuration backups or unredacted logs. This project is not affiliated with Jio, Nokia or OpenWrt.

## Rebuild and verify

The local build uses Python 3, Node 22/npm, macOS command-line tools, pkg-config and Homebrew OpenSSL 3. Firmware is not included. Obtain the JIDU6J01 initramfs and sysupgrade from the [OpenWrt 25.12.6 target directory](https://downloads.openwrt.org/releases/25.12.6/targets/mediatek/filogic/) and supply your own matching Nokia `openwrt-econet-en7528-nokia_g-2425g-squashfs-sysupgrade.bin` (digest pinned in `build.py`) in the project root. Testers using a prebuilt package do not need these inputs. The builder checks the donor hash and copies only allowlisted CSS, font and icons. It includes the Apache license, icon notices and font OFL. See [third-party notices](THIRD-PARTY.txt) for icon licensing.

```sh
python3 -m venv .work/env
.work/env/bin/pip install PySquashfsImage==0.9.0
npm install --prefix .work/tests --no-save jsdom@26.1.0
.work/env/bin/python build.py
.work/env/bin/python tests/test_overlay.py
NODE_PATH=.work/tests/node_modules node --test tests/*.test.cjs
./packaging/build-apk.sh
python3 packaging/build-ipk.py
python3 tests/test_installer.py
# Apple Silicon: disposable VMs, no NIC, disk or host shares
./runtime/smoke.sh
./runtime/smoke.sh apk
OPENWRT_RELEASE=24.10.5 ./runtime/smoke.sh opkg
OPENWRT_RELEASE=25.12.7 ./runtime/smoke.sh apk
.work/env/bin/python verification/target.py
(cd dist && shasum -a 256 *r3.apk *r3_all.ipk *.tar.gz > SHA256SUMS)
```

`packaging/build-apk.sh` builds pinned apk-tools in a temporary directory, normalizes ownership to root, validates metadata and compares extracted files to the overlay. `runtime/smoke.sh apk` verifies recovery refusal, then simulates persistent mounts and a local download, using the real APK and a RAM-only flag **inside the VM only**. If the previous r1 APK is in `dist/`, it also tests the upgrade path. To exercise the package-manager helper offline, set `TEST_FEED` to an absolute directory containing `packages.adb` and the matching `luci-i18n-base-fr-*.apk` from the official OpenWrt 25.12.6 `aarch64_generic/luci` feed. The VM verifies the feed index using its installed keys and installs/removes the translation through the LuCI helper.

## What was verified

- Both supplied Jio firmware hashes match OpenWrt's published SHA-256 list. All four package dependencies are present. Eleven key Jio LuCI, Bootstrap and APK integration files match the OpenWrt 25.12.6 ARM64 VM byte for byte.
- In the VM: first-boot overlay activation, APK and OPKG installation, alternate-theme rollback, Bootstrap registration repair, login rejection and success, authenticated dashboard, Overview, Software, interfaces and firewall CGI routes, static file serving, installed-package listing, local feed refresh and translation install/removal, EasyWRT removal and Bootstrap recovery.
- Node/jsdom tests cover navigation, permission-filtered entries, mobile controls, search, nested tabs and simulated dashboard refresh/error handling. These are not a visual browser test or physical radio/network tests.

**Not verified:** physical Jio operation, configuration persistence across a hardware reboot, every optional LuCI extension, or a flashable firmware build. `packaging/imagebuilder.sh` is an optional, untested Linux x86-64 recipe only for the original JIDU6J01 25.12.6 profile using `dist/easywrt-files.tar.gz`. That alternative embeds files directly, not as a removable APK. Do not combine the two installation methods. No new firmware image is included.
