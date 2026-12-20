# EasyWRT — a board-independent LuCI interface for OpenWrt

**1.0.0-r2 is a community test build for APK-based OpenWrt, not stock ISP firmware.** Install the APK on an existing OpenWrt system. Do not flash the APK or the overlay. No Nokia firmware, kernel, optical service, update client or hardware settings are installed.

EasyWRT replaces the visible LuCI shell and login with a Cortex-based interface. `/` and `/cgi-bin/luci/` use the same session and theme. The new dashboard reads router, memory, load, interfaces and Wi-Fi status. Overview remains available. Search, mobile navigation and nested tabs use the logged-in user's installed menu. **Software** opens the real `luci-app-package-manager` with APK feeds, install, upgrade and removal, subject to the original access controls. No second administration panel or new RPC permissions. Bootstrap remains installed for recovery.

## Community testing

[Download the APK and checksums](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.0.0-r2) · [Report test results](https://github.com/wpfyorg/EasyWRT/issues/new?template=router-test.yml) · [Known issues](https://github.com/wpfyorg/EasyWRT/issues)

Both successful tests and bugs are useful. The package has passed VM tests, **not physical router validation**. Use a spare device, not your only internet connection. This is an independent project, not an official Jio, Nokia or OpenWrt release. Never share passwords, keys, session cookies, configuration backups or unredacted screenshots in public issues.

## One-command install

The same `noarch` APK works across CPU architectures. The installer checks capabilities, not board IDs, target names, or an OpenWrt version number. Compatible systems need APK, modern ucode LuCI, Bootstrap as the active fallback, Status, Software and writable persistent storage. It does not support opkg-only installations, RAM recovery or stock Jio firmware. Rerunning the command upgrades active r1 installations to r2.

- **VM tested:** OpenWrt 25.12.6 and 25.12.7 ARM64.
- **Firmware inspected:** Jio AX6000 JIDU6101 and JIDU6J01 on 25.12.7, plus [JIDU6J11 snapshot-20261219](https://github.com/SahilB69/jidu6j11-openwrt/releases/tag/snapshot-20261219) samples JIDU6111 standard and JIDU6711 minimal. These contain the required packages. No physical board testing yet.
- **Other boards and snapshots:** eligible if the checks pass; API compatibility can vary. Never flash a firmware image for another model.

Set a root password, back up settings and run this as root over wired SSH. This downloads and executes the [installer](install.sh) from this repository. Only the EasyWRT artifact and its SHA-256 are pinned, not the router OS. The installer does not use a dated manifest or fetch dependencies. No firmware flash or reboot is needed.

```sh
wget -O- https://raw.githubusercontent.com/wpfyorg/EasyWRT/main/install.sh | sh
```

Sign out of the router UI and reload. To undo: `apk del luci-theme-easywrt`. If you prefer not to execute a downloaded script, use the manual steps below.

## Install the test package

1. On a spare router, confirm the prerequisites above, persistent storage and working wired SSH. Back up configuration and keep the SSH session open. Review `ubus call system board`, `df -h /` and `uci get luci.main.mediaurlbase`. The tested starting theme is Bootstrap. Finish pending LuCI configuration changes before installing.
2. Download the APK and `SHA256SUMS` from the prerelease. Check the APK against the published SHA-256 below. The package is locally built and **unsigned**. The checksum catches accidental changes; it is not a publisher signature. Transfer `dist/luci-theme-easywrt-1.0.0-r2.apk` to `/tmp/` on the router and compare `sha256sum` there before installation.
   ```text
   161b03d9ad96e3cccad4735a9044815b54bfe0f4f717b02cc9c9b306a90b367f  luci-theme-easywrt-1.0.0-r2.apk
   ```

3. In the router's SSH session, run:

```sh
apk add --allow-untrusted /tmp/luci-theme-easywrt-1.0.0-r2.apk
uci get luci.main.mediaurlbase    # /luci-static/easywrt
```

Use `--allow-untrusted` **only** for this verified local file, never as a global setting. All dependencies are present in the supplied Jio OpenWrt image. If the router reports volatile storage or missing dependencies, stop and check the running image. Do not force installation. Sign out and reload the web interface with a fresh session to refresh browser caches. See `PLAN.md` for hardware acceptance checks.

### Rollback via SSH

```sh
apk del luci-theme-easywrt
uci get luci.main.mediaurlbase    # /luci-static/bootstrap
```

If the package is damaged or you used the raw overlay instead, select the fallback manually:

```sh
uci set luci.main.mediaurlbase='/luci-static/bootstrap'
uci commit luci
/etc/init.d/uhttpd restart
```

Do not rely on a stock firmware upgrade to keep third-party APKs. Switch back to Bootstrap before upgrading, and rebuild or reinstall for the new release.

## Rebuild and verify

The local build uses Python 3, Node 22/npm, macOS command-line tools, pkg-config and Homebrew OpenSSL 3. Firmware is not included. Obtain the JIDU6J01 initramfs and sysupgrade from the [OpenWrt 25.12.6 target directory](https://downloads.openwrt.org/releases/25.12.6/targets/mediatek/filogic/) and supply your own matching Nokia `openwrt-econet-en7528-nokia_g-2425g-squashfs-sysupgrade.bin` (digest pinned in `build.py`) in the project root. Testers using the prebuilt APK do not need these inputs. The builder checks the donor hash and copies only allowlisted CSS, font and icons. It includes the Apache license, icon notices and font OFL. See [third-party notices](THIRD-PARTY.txt) for icon licensing.

```sh
python3 -m venv .work/env
.work/env/bin/pip install PySquashfsImage==0.9.0
npm install --prefix .work/tests --no-save jsdom@26.1.0
.work/env/bin/python build.py
.work/env/bin/python tests/test_overlay.py
NODE_PATH=.work/tests/node_modules node --test tests/*.test.cjs
./packaging/build-apk.sh
# Apple Silicon: two disposable VMs, no NIC, disk or host shares
./runtime/smoke.sh
./runtime/smoke.sh apk
OPENWRT_RELEASE=25.12.7 ./runtime/smoke.sh apk
.work/env/bin/python verification/target.py
(cd dist && shasum -a 256 *.apk *.tar.gz > SHA256SUMS)
```

`packaging/build-apk.sh` builds pinned apk-tools in a temporary directory, normalizes ownership to root, validates metadata and compares extracted files to the overlay. `runtime/smoke.sh apk` verifies recovery refusal, then simulates persistent mounts and a local download, using the real APK and a RAM-only flag **inside the VM only**. If the previous r1 APK is in `dist/`, it also tests the upgrade path. To exercise the package-manager helper offline, set `TEST_FEED` to an absolute directory containing `packages.adb` and the matching `luci-i18n-base-fr-*.apk` from the official OpenWrt 25.12.6 `aarch64_generic/luci` feed. The VM verifies the feed index using its installed keys and installs/removes the translation through the LuCI helper.

## What was verified

- Both supplied Jio firmware hashes match OpenWrt's published SHA-256 list. All four package dependencies are present. Eleven key Jio LuCI, Bootstrap and APK integration files match the OpenWrt 25.12.6 ARM64 VM byte for byte.
- In the VM: first-boot overlay activation, APK installation, login rejection and success, authenticated dashboard, Overview, Software, interfaces and firewall CGI routes, static file serving, installed-package listing, local feed refresh and translation install/removal, EasyWRT removal and Bootstrap recovery.
- Node/jsdom tests cover navigation, permission-filtered entries, mobile controls, search, nested tabs and simulated dashboard refresh/error handling. These are not a visual browser test or physical radio/network tests.

**Not verified:** physical Jio operation, configuration persistence across a hardware reboot, every optional LuCI extension, or a flashable firmware build. `packaging/imagebuilder.sh` is an optional, untested Linux x86-64 recipe only for the original JIDU6J01 25.12.6 profile using `dist/easywrt-files.tar.gz`. That alternative embeds files directly, not as a removable APK. Do not combine the two installation methods. No new firmware image is included.
