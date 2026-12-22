# Installation and recovery

Start with the [SSH installer](../README.md#install-or-upgrade). These instructions cover the [published testing release](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r19), not a development build.

## Requirements and upgrades

Requires a persistent writable OpenWrt installation, APK or OPKG, modern ucode LuCI, `luci-base`, `luci-mod-status`, `luci-app-package-manager`, `rpcd-mod-ucode`, `uhttpd-mod-ubus` and normal LuCI/UCI tools. Use standard network, firewall and DHCP configurations for the corresponding editors. No board or release whitelist. The installer repairs or installs `luci-theme-bootstrap` for recovery if needed. Do not install over an existing Cortex installation. Recovery/initramfs systems are refused.

The installer upgrades EasyWRT 1.0.0-r1 through r3 and 1.1.0-r1 through r18, tries the tagged raw GitHub mirror first and GitHub Releases second, then verifies the package against a pinned SHA-256. The packages are **unsigned**. The checksum protects against a mismatched download, not compromise of the installer itself. From r19, the in-app updater verifies signed release metadata with OpenWrt `usign` and checks package SHA-256 hashes before installing; see [EasyWRT updates](updates.md).

The package name is still `luci-theme-easywrt`. You do not need to remove a supported earlier version first. If the optional feed refresh fails, check the feed errors and retry with `EASYWRT_FULL=1`. Do not force incompatible kernel packages.

## Offline installation and recovery

Download the [APK or IPK and SHA256SUMS](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r19) on another machine and copy them to `/tmp` if the router cannot reach GitHub. Ensure prerequisites including Bootstrap are installed and registered first. Compare `sha256sum` with the trusted digest for your file, then use **only the command matching your package manager**:

```sh
apk --no-network add --allow-untrusted /tmp/luci-theme-easywrt-1.1.0-r19.apk
# OR
opkg install /tmp/luci-theme-easywrt_1.1.0-r19_all.ipk
```

To remove EasyWRT and restore your prior theme (Bootstrap if unavailable):

```sh
apk del luci-theme-easywrt
# OR
opkg remove luci-theme-easywrt
```

Optional feed packages and saved user data are not purged. Before removal, [revoke AP reporting keys](features.md#access-points) and disconnect any configured cloud storage. Protect backups containing keys and tokens.

If LuCI is inaccessible, [select Bootstrap over SSH](../README.md#help-and-recovery).
