# Installation and recovery

Start with the [SSH installer](../README.md#install-or-upgrade). These instructions cover the [published testing release](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r26), not a development build.

## Requirements and upgrades

Requires a persistent writable OpenWrt installation, APK or OPKG, modern ucode LuCI, `luci-base`, `luci-mod-status`, `luci-app-package-manager`, `rpcd-mod-ucode`, `uhttpd-mod-ubus` and normal LuCI/UCI tools. Use standard network, firewall and DHCP configurations for the corresponding editors. No board or release whitelist. The installer repairs or installs `luci-theme-bootstrap` for recovery if needed. Do not install over an existing Cortex installation. Recovery/initramfs systems are refused.

The r26 installer supports only: a fresh install, the published bundled 1.1.0-r19, and an existing complete split r23–r25 install. Other versions, a core-only install and incomplete or mismatched split sets stop without installing r26. It downloads `easywrt-1.1.0-r26-apk.tar.gz` or `easywrt-1.1.0-r26-ipk.tar.gz` (the tagged raw `install.sh` is the entry point; `SHA256SUMS` and `install.sh` are also release assets) and verifies the archive and its packages against SHA-256 before installing. The packages are **unsigned**; the checksum protects against a mismatched download, not compromise of the installer itself. Modular r23 and r24 can instead use [signed in-app updates](updates.md) to upgrade only their installed packages.

The installer also provisions missing lightweight core runtime packages from the configured OpenWrt feeds: `ucode-mod-uloop`, `ucode-mod-socket`, `ucode-mod-rtnl`, `ucode-mod-digest`, `ucode-mod-nl80211`, `curl` and `ca-bundle`. They enable live traffic, client identification, speed tests/latency and Channel AI; the AdGuard Home rpcd plugin also imports `ucode-mod-socket` when loaded. Only missing packages are installed, and feeds are refreshed only when something is missing. If the feed refresh or a package install fails, core installation still continues and the final feature summary lists each unavailable optional feature with its exact missing package names and a recovery command. Core provisioning never restarts network, Wi-Fi or other services; it reloads rpcd and clears LuCI caches only when a ucode module was installed. If rpcd cannot be reloaded, installation continues and prints a manual recovery instruction: `Run /etc/init.d/rpcd reload or restart the router, then refresh`.

The core package name is still `luci-theme-easywrt`, now installed with the other 16 modular packages (see below) as one complete set. You do not need to remove a supported earlier version first. `EASYWRT_FULL=1` is unchanged and additionally installs `nlbwmon` and `luci-app-nlbwmon` for Activity and Data Usage, and `rrdtool1`, `luci-app-statistics`, `collectd-mod-interface` and `collectd-mod-rrdtool` for Historical throughput. It does not install AdGuard Home: managed connections and router sign-in use the optional `adguardhome`, `python3-light`, `python3-bcrypt`, `coreutils-stat` and `curl` packages (with `ucode-mod-socket`). If the optional feed refresh fails, check the feed errors and retry with `EASYWRT_FULL=1`; core stays installed. Do not force incompatible kernel packages.

After installation, the installer queries `ubus call easywrt dependencies` (or checks known packages/files when that report is unavailable) and prints each unavailable optional feature with its missing package names, including Activity and Data Usage, Historical throughput, AdGuard Home connection and router sign-in, plus recovery. Install missing packages from **Settings → Management → Feature dependencies** or the OpenWrt package manager, or re-run with `EASYWRT_FULL=1` for the optional monitoring packages. A reboot or service restart may still be needed before an installed package is active.

## Modular r26 packages

The r26 installer installs the complete set of 17 packages: `luci-theme-easywrt` (core), `easywrt-wifi`, `easywrt-multiap`, `easywrt-addon-speedtest`, `easywrt-addon-adguard`, `easywrt-addon-usteer`, `easywrt-addon-traffic`, `easywrt-addon-latency`, `easywrt-addon-clientid`, `easywrt-addon-chanai`, `easywrt-addon-dns-activity`, `easywrt-addon-history`, `easywrt-addon-analytics`, `easywrt-addon-cloud`, `easywrt-addon-storage`, `easywrt-addon-sqm` and `easywrt-pilot-catalog`. Removing an add-on hides its controls. Refresh other open LuCI tabs to update their menus. Reinstalling DNS Activity resumes a previously enabled, running collector only if the saved source still matches. Add-on install/remove actions use the signed catalog, verified with `usign` against `/etc/easywrt/addons.pub`; without a valid catalog they stay disabled. Optional system packages (runtime modules, `nlbwmon`, collectd and similar) are separate from this set — see above.

Migrating from bundled r19 goes through the installer’s guarded staging: it records the r19 package as the rollback stage under `/tmp` (kept until reboot), snapshots targeted managed configuration and pre-existing sidecars, and preserves service enabled/running state. Do not use a direct package-manager downgrade or a core-only install over a bundled install. Keep a wired SSH session and a settings backup before migrating.

- **Ownership and data:** new installations are managed by default only after explicit review and confirmation. Existing services are never adopted, modified or removed silently; they require **Import and manage** or **Connect only**, and a saved EasyWRT account is not proof of ownership. Ownership, transaction and root-only backup metadata live under `/etc/easywrt/`. Settings and history are retained by default; purge is a separate confirmation and only applies to EasyWRT-owned data. Connect-only disconnect leaves the external service, DNS and configuration unchanged. Removing an imported AdGuard Home setup with no known prior DNS requires a verified fallback resolver first.
- **Safe recovery:** standard LuCI and SSH remain available. Remove an add-on through the signed add-on action, not a direct `apk del` or `opkg remove`. On APK, package removal ignores a failing `pre-deinstall` hook, so the uSteer and AdGuard Home removal checks are advisory there and do not block a direct package-manager removal. Add-on removal keeps its config; core removal restores Bootstrap. Before removal, revoke AP reporting keys and disconnect cloud storage as described above.
- **Limitations:** some paths — real `procd`/`ubus` detached job execution, real OPKG `lockf` contention and live-router service states — are host/unit verified only, pending guest validation. The staged wrapper refuses missing, duplicate, unsafe or low-space sets before mutation, refuses ambiguous or conflicting sidecar recovery instead of deleting data, and recovers interrupted transactions. Direct native downgrades and unguarded native core-only installs remain unsupported and can re-enable services or temporarily move conffiles to package-manager backup sidecars.

## Offline installation and recovery

Download `easywrt-1.1.0-r26-apk.tar.gz` or `easywrt-1.1.0-r26-ipk.tar.gz` (matching your package manager), plus `SHA256SUMS` and `install.sh`, from the [r26 release](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r26) on another machine and copy them to the router. Each archive’s root holds `stage-install.sh`, the 17 package files and `SHA256SUMS`. Ensure prerequisites including Bootstrap are installed and registered first, verify the archive against `SHA256SUMS`, then unpack it and stage, apply and — if needed — roll back with the bundled helper:

```sh
set -e
dir=$(mktemp -d /tmp/easywrt.XXXXXX)
tar -xzf /tmp/easywrt-1.1.0-r26-apk.tar.gz -C "$dir"  # or the -ipk archive
cd "$dir"
sha256sum -c SHA256SUMS
sh stage-install.sh stage --artifacts "$dir" --stage "$dir/stage" --mode full
sh stage-install.sh apply --stage "$dir/stage" --confirm
```

For a bundled r19 migration, add `--bundled <r19 package file>` to the `stage` command (the online installer does this for you). To return to bundled r19, run `sh stage-install.sh rollback-bundled --stage "$dir/stage" --confirm` in the same shell. This rollback does not apply to split installs. The stage lives in `/tmp` and is cleared on reboot — copy the r19 package somewhere persistent first if you still need it after a reboot. Do not delete or edit the stage while rolling back.

Optional system dependencies are not in the archive. The online installer provisions the lightweight runtime packages (`ucode-mod-uloop`, `ucode-mod-socket`, `ucode-mod-rtnl`, `ucode-mod-digest`, `ucode-mod-nl80211`, `curl`, `ca-bundle`) from the configured feeds and warns if it cannot; offline, install them from your local package cache or feed mirror first. Optional `EASYWRT_FULL=1` packages are skipped offline too; install them later from **Settings → Management** or the package manager. Recovery: run `EASYWRT_FULL=1 sh /tmp/easywrt-install.sh` when online, or install the named missing packages from **Settings → Management → Feature dependencies** or the OpenWrt package manager.

To remove EasyWRT, first remove optional add-ons in **Settings → Add-ons** (Cloud History before Log Storage). Revoke AP trust and switch to Router only to remove Multi AP and Wi-Fi. Then remove the catalog and core to restore your prior theme (Bootstrap if unavailable):

```sh
apk del easywrt-pilot-catalog luci-theme-easywrt
# OR
opkg remove easywrt-pilot-catalog luci-theme-easywrt
```

Optional feed packages and saved user data are not purged. Before removal, [revoke AP reporting keys](features.md#access-points) and disconnect any configured cloud storage. Protect backups containing keys and tokens.

If LuCI is inaccessible, [select Bootstrap over SSH](../README.md#help-and-recovery).
