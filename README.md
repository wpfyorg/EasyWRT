# EasyWRT 1.1.0-r1 · testing release

EasyWRT brings the [Cortex](https://github.com/dtechterminal/luci-cortex) router interface and portable services to OpenWrt. It uses the existing LuCI login, dispatcher, permissions and configuration system. Installed LuCI applications stay inside **Settings → Advanced (LuCI)**. There is no second web server or separate login. The package keeps the name `luci-theme-easywrt` so earlier installations can upgrade in place.

## Install over SSH

Back up your settings, set a root password, finish pending changes and keep wired SSH available. Use a spare router first. Check free space with `df -h /overlay /tmp`; the core files unpack to about 1.7 MB, and optional packages need additional flash and RAM. Review [install.sh](install.sh) before running it as root.

**With optional features** (requests supporting packages from the router's configured feeds):

```sh
wget -O /tmp/easywrt-install.sh https://raw.githubusercontent.com/wpfyorg/EasyWRT/v1.1.0-r1/install.sh && EASYWRT_FULL=1 sh /tmp/easywrt-install.sh
```

**Core only** (use existing modules, no optional package installation):

```sh
wget -O /tmp/easywrt-install.sh https://raw.githubusercontent.com/wpfyorg/EasyWRT/v1.1.0-r1/install.sh && sh /tmp/easywrt-install.sh
```

Sign out and hard-refresh your normal router URL. Open **Settings → Management → EasyWRT feature dependencies** to check missing packages. The full command can be run again to retry optional groups. It does not force kernel dependencies, enable recurring speed tests, change radio channels or flash firmware. Adding OpenWrt packages may start their own services and local traffic accounting. Review feed errors; the core can work when optional packages are missing.

Requires a persistent writable OpenWrt installation, APK or OPKG, modern ucode LuCI, `luci-base`, `luci-mod-status`, `luci-app-package-manager`, `rpcd-mod-ucode`, `uhttpd-mod-ubus` and normal LuCI/UCI tools. Use standard network, firewall and DHCP configurations for the corresponding editors. No board or release whitelist. The installer repairs or installs `luci-theme-bootstrap` for recovery if needed. Do not install over an existing Cortex installation. Recovery/initramfs systems are refused.

The installer upgrades EasyWRT 1.0.0-r1 through r3, tries the tagged raw GitHub mirror first and GitHub Releases second, then verifies the package against a pinned SHA-256. These are **unsigned packages**. The checksum protects against a mismatched download, not compromise of the installer itself.

## What works and what it needs

- **Dashboard:** light/dark/system appearance, reorderable widgets, live traffic and resource usage. `ucode-mod-uloop` enables the live stream. Polling is the fallback. Historical charts need `rrdtool1`, `luci-app-statistics`, collectd interface and RRD plugins. Enable collection for the appropriate devices under Advanced; the chart reads `/tmp/rrd/<hostname>/interface-<device>/if_octets.rrd`. Allow several samples to accumulate.
- **Topology, devices, clients and ports:** live OpenWrt network state, filters, client aliases, link and VLAN information where available. Passive client identification needs `ucode-mod-socket`, `ucode-mod-uloop`, `ucode-mod-rtnl` and `ucode-mod-digest`. No bundled IEEE OUI database. Third-party client images are opt-in.
- **Insights and logs:** connection flows require LuCI conntrack support. Traffic activity, protocol totals and CSV export need `nlbwmon` and `luci-app-nlbwmon`. Configure the monitored subnets and check that the service is running. Protocol/port classification is not deep packet inspection.
- **WiFi and Channel AI:** radio, channel and spectrum controls depend on driver capabilities. Channel AI needs `ucode-mod-nl80211`, `ucode-mod-uloop` and compatible radios. Monitoring, nightly optimization and automatic switching start off. Unsupported hostapd channel switches are excluded.
- **Internet:** WAN settings, speed tests with history/scheduling, latency targets and optional ISP identification. Measurements need `curl`, CA certificates and `ucode-mod-socket`. Tests consume bandwidth; schedules need cron. Latency probes, ISP lookup and scheduling are off by default. Manual `/usr/libexec/cortex-health` probes Cloudflare 1.1.1.1 for the WAN health line; no hourly job is installed automatically.
- **Settings:** networks, zones, objects, firewall policies, routes, password, backups, management and native applications. Changing network, VLAN or firewall settings can disconnect you. No Nokia kernel, GPON, phone, vendor updater or firmware image is included. This is not a port of every upstream package.

After manually installing modules, reboot or run `/usr/libexec/easywrt-services start && /etc/init.d/rpcd reload`. Missing hardware or a stopped collector can still prevent readings even if the files are installed.

## Offline installation and recovery

Download the [APK or IPK and SHA256SUMS](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r1) on another machine and copy them to `/tmp` if the router cannot reach GitHub. Ensure prerequisites including Bootstrap are installed and registered first. Compare `sha256sum` with the trusted digest for your file, then use **only the command matching your package manager**:

```sh
apk --no-network add --allow-untrusted /tmp/luci-theme-easywrt-1.1.0-r1.apk
# OR
opkg install /tmp/luci-theme-easywrt_1.1.0-r1_all.ipk
```

To remove EasyWRT and restore your prior theme (Bootstrap if unavailable):

```sh
apk del luci-theme-easywrt
# OR
opkg remove luci-theme-easywrt
```

Optional feed packages and saved user data are not purged. If needed, select Bootstrap manually over SSH:

```sh
uci set luci.main.mediaurlbase='/luci-static/bootstrap' && uci commit luci
rm -f /tmp/luci-indexcache.*.json
/etc/init.d/rpcd reload
```

Remove EasyWRT before a firmware upgrade. A configuration backup is not a backup of installed packages.

## Build and verification

The vendored source is in `overlay/`. No donor firmware is needed. See [third-party notices](THIRD-PARTY.txt). The APK build uses macOS CLI tools, Python 3, pkg-config and OpenSSL 3; it downloads pinned apk-tools and validates the extracted payload. The IPK builder uses Python 3.

```sh
python3 build.py
python3 packaging/build-ipk.py
./packaging/build-apk.sh
python3 tests/test_installer.py
python3 tests/test_overlay.py
npm install --prefix .work/tests --no-save jsdom@26.1.0
NODE_PATH=.work/tests/node_modules node --test tests/*.test.cjs
```

Apple Silicon VM checks:

```sh
OPENWRT_RELEASE=24.10.5 runtime/smoke.sh opkg
OPENWRT_RELEASE=25.12.6 runtime/smoke.sh apk
OPENWRT_RELEASE=25.12.7 runtime/smoke.sh apk
```

These use real OpenWrt package managers and dispatchers but simulate persistent mounts and downloads in RAM. Place the earlier r3 package in `dist/` to exercise upgrades. `EASYWRT_FEED` can point to a local signed APK feed tree for `verification/load-feed.sh`. The 25.12.7 run included additional modules and authenticated DOM checks. The full online optional-package transaction, physical radios, production VLAN changes and physical router storage have **not** been validated. See [test plan](PLAN.md). No affiliation with Nokia, Jio or OpenWrt.
