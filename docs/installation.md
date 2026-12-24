# Installation and recovery

Start with the [SSH installer](../README.md#install-or-upgrade). These instructions cover the [published testing release](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r19), not a development build.

## Requirements and upgrades

Requires a persistent writable OpenWrt installation, APK or OPKG, modern ucode LuCI, `luci-base`, `luci-mod-status`, `luci-app-package-manager`, `rpcd-mod-ucode`, `uhttpd-mod-ubus` and normal LuCI/UCI tools. Use standard network, firewall and DHCP configurations for the corresponding editors. No board or release whitelist. The installer repairs or installs `luci-theme-bootstrap` for recovery if needed. Do not install over an existing Cortex installation. Recovery/initramfs systems are refused.

The installer upgrades EasyWRT 1.0.0-r1 through r3 and 1.1.0-r1 through r18, tries the tagged raw GitHub mirror first and GitHub Releases second, then verifies the package against a pinned SHA-256. The packages are **unsigned**. The checksum protects against a mismatched download, not compromise of the installer itself. From r19, the in-app updater verifies signed release metadata with OpenWrt `usign` and checks package SHA-256 hashes before installing; see [EasyWRT updates](updates.md).

The installer also provisions missing lightweight core runtime packages from the configured OpenWrt feeds: `ucode-mod-uloop`, `ucode-mod-socket`, `ucode-mod-rtnl`, `ucode-mod-digest`, `ucode-mod-nl80211`, `curl` and `ca-bundle`. They enable live traffic, client identification, speed tests/latency and Channel AI; the AdGuard Home rpcd plugin also imports `ucode-mod-socket` when loaded. Only missing packages are installed, and feeds are refreshed only when something is missing. If the feed refresh or a package install fails, core installation still continues and the final feature summary lists each unavailable optional feature with its exact missing package names and a recovery command. Core provisioning never restarts network, Wi-Fi or other services; it reloads rpcd and clears LuCI caches only when a ucode module was installed. If rpcd cannot be reloaded, installation continues and prints a manual recovery instruction: `Run /etc/init.d/rpcd reload or restart the router, then refresh`.

The package name is still `luci-theme-easywrt`. You do not need to remove a supported earlier version first. `EASYWRT_FULL=1` additionally installs `nlbwmon` and `luci-app-nlbwmon` for Activity and Data Usage, and `rrdtool1`, `luci-app-statistics`, `collectd-mod-interface` and `collectd-mod-rrdtool` for Historical throughput. It does not install AdGuard Home: managed connections and router sign-in use the optional `adguardhome`, `python3-light`, `python3-bcrypt`, `coreutils-stat` and `curl` packages (with `ucode-mod-socket`). If the optional feed refresh fails, check the feed errors and retry with `EASYWRT_FULL=1`; core stays installed. Do not force incompatible kernel packages.

After installation, the installer queries `ubus call easywrt dependencies` (or checks known packages/files when that report is unavailable) and prints each unavailable optional feature with its missing package names, including Activity and Data Usage, Historical throughput, AdGuard Home connection and router sign-in, plus recovery. Install missing packages from **Settings → Management → Feature dependencies** or the OpenWrt package manager, or re-run with `EASYWRT_FULL=1` for the optional monitoring packages. A reboot or service restart may still be needed before an installed package is active.

## Pilot packages (not publicly available)

The published installer, packages and update channel above stay on the bundled release. The opt-in split pilot is **not publicly available**: its packages are built locally or staged from local artifacts, and add-on actions stay disabled until the signed `easywrt-pilot-catalog` package is installed and verified with `usign` against `/etc/easywrt/addons.pub`.

Do not install pilot packages over the published bundled r19 package; the bundled package owns all overlay files. Public migration from a bundled install is not enabled yet. Use a disposable guest or a router you can recover with a backup and wired access.

- **Ownership and data:** new installations are managed by default only after explicit review and confirmation. Existing services, including upgraded r21 installations, are never adopted, modified or removed silently; they require **Import and manage** or **Connect only**, and a saved EasyWRT account is not proof of ownership. Ownership, transaction and root-only backup metadata live under `/etc/easywrt/`. Settings and history are retained by default; purge is a separate confirmation and only applies to EasyWRT-owned data. Connect-only disconnect leaves the external service, DNS and configuration unchanged. Removing an imported AdGuard Home setup with no known prior DNS requires a verified fallback resolver first.
- **Safe recovery:** standard LuCI and SSH remain available. Remove an add-on through the signed add-on action, not a direct `apk del` or `opkg remove`. On APK, package removal ignores a failing `pre-deinstall` hook, so the uSteer and AdGuard Home removal checks are advisory there and do not block a direct package-manager removal. Add-on removal keeps its config; core removal restores Bootstrap. Before removal, revoke AP reporting keys and disconnect cloud storage as described above.
- **Limitations:** offline guests use fixture daemons and procd stubs; real AdGuard Home/uSteer binaries and live-router service states remain unverified. The minimal guest lacks ucode `socket.so`, so some protection engine checks are skipped. Real OpenWrt `procd`/`ubus` detached job execution and real OPKG `lockf` contention are host/unit verified only pending guest validation. The guarded staged wrapper (`packaging/pilot/stage-install.sh`) refuses core-only migration from a bundled install, snapshots only targeted managed EasyWRT configuration, preserves pre-existing sidecars, refuses ambiguous or conflicting sidecar recovery instead of deleting data, restores service enabled/running state for previously installed managed services, and recovers interrupted transactions; direct native downgrades and unguarded native core-only installs remain unsupported and can re-enable services or temporarily move conffiles to package-manager backup sidecars. Real reboot persistence is not claimed; guest restarts are disposable-VM checks. Pencil design and new native service screens are paused by the pen.dev plan usage limit; existing-screen wiring and bug fixes are allowed. Public rollout and the public channel remain unchanged.
- **Measured hardware check:** on OpenWrt 25.12.6 AX6000, bundled r19 → staged r20 → r21 full APK set retained both radios and DNS. Signed Speed Test removal and reinstall worked through authenticated LuCI; Multi AP wizard mode and AdGuard setup status were verified, and an actual AdGuard reconnect succeeded. No physical reboot-persistence test was performed.

### Measured pilot artifact sizes

From the integrated local r19 `dist/pilot/` artifacts (bytes, package files only, not installed flash footprint):

| Package | APK | IPK |
| --- | ---: | ---: |
| `luci-theme-easywrt` (core) | 1,031,506 | 1,034,855 |
| `easywrt-wifi` | 33,533 | 33,816 |
| `easywrt-multiap` | 26,668 | 26,960 |
| `easywrt-addon-speedtest` | 17,954 | 18,232 |
| `easywrt-addon-adguard` | 40,561 | 40,941 |
| `easywrt-addon-usteer` | 26,228 | 26,542 |
| `easywrt-pilot-catalog` | 2,360,252 | 2,361,761 |

These are compressed package artifact sizes, not installed flash usage. Flash footprint requires measuring extracted overlay bytes and free `/overlay` space on a router, including shared dependencies and recovery files; that measurement is still open. Sizes are from the integrated local build; refresh them from `dist/pilot/` if artifacts change.

## Offline installation and recovery

Download the [APK or IPK and SHA256SUMS](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r19) on another machine and copy them to `/tmp` if the router cannot reach GitHub. Ensure prerequisites including Bootstrap are installed and registered first. Compare `sha256sum` with the trusted digest for your file, then use **only the command matching your package manager**:

```sh
apk --no-network add --allow-untrusted /tmp/luci-theme-easywrt-1.1.0-r19.apk
# OR
opkg install /tmp/luci-theme-easywrt_1.1.0-r19_all.ipk
```

Core runtime dependencies are not bundled in the package. The online installer provisions them from the configured feeds and warns if it cannot. For a fully offline install, install the lightweight runtime packages (`ucode-mod-uloop`, `ucode-mod-socket`, `ucode-mod-rtnl`, `ucode-mod-digest`, `ucode-mod-nl80211`, `curl`, `ca-bundle`) from your local package cache or feed mirror first; `ucode-mod-socket` and `ucode-mod-uloop` are needed for AdGuard/protection and live modules. When feeds or downloads are unreachable, the installer skips dependency provisioning with a warning, still installs the core package where the package file is available, and lists unavailable features and recovery commands. Optional `EASYWRT_FULL=1` packages are skipped offline too; install them later from **Settings → Management** or the package manager. The manual commands above do not install runtime dependencies; add them separately if needed. Recovery: run `EASYWRT_FULL=1 sh /tmp/easywrt-install.sh` when online, or install the named missing packages from **Settings → Management → Feature dependencies** or the OpenWrt package manager.

To remove EasyWRT and restore your prior theme (Bootstrap if unavailable):

```sh
apk del luci-theme-easywrt
# OR
opkg remove luci-theme-easywrt
```

Optional feed packages and saved user data are not purged. Before removal, [revoke AP reporting keys](features.md#access-points) and disconnect any configured cloud storage. Protect backups containing keys and tokens.

If LuCI is inaccessible, [select Bootstrap over SSH](../README.md#help-and-recovery).
