# EasyWRT 1.1.0-r6 · testing release

EasyWRT brings the [Cortex](https://github.com/dtechterminal/luci-cortex) router interface and portable services to OpenWrt. It uses the existing LuCI login, dispatcher, permissions and configuration system. Installed LuCI applications stay inside **Settings → Advanced (LuCI)**. There is no second web server or separate login. The package keeps the name `luci-theme-easywrt` so earlier installations can upgrade in place.

## Device recognition and access points

Based on lookout by Rohit Meshram (https://github.com/TheRohit/lookout). EasyWRT adapts [PR #76](https://github.com/TheRohit/lookout/pull/76)'s local device recognition rules and bundled marks. App and domain recognition uses EasyWRT’s own catalog and local collector, not Lookout’s data or app mappings. The r6 catalog includes 212 offline brand and platform marks and 2,507 Android model identifiers.

### Native OpenWrt AP adoption

**No Lookout, usteer, agent or additional web service is required for adoption.** Use a trusted HTTPS or SSH-forwarded LuCI session. On the controller only, install `openssh-client openssh-keygen` with APK or OPKG. This can switch the system's default SSH/SCP clients; EasyWRT never does this automatically.

1. In **Settings → Access Points**, choose **Adopt** beside a known LAN device or enter the AP's management MAC, stable private IPv4 address, SSH port and name. LAN hints are suggestions, not proof a device is an AP.
2. Run the generated command over an already trusted root SSH session **on that AP**. It requires stock OpenWrt Dropbear with a nonblank root password or locked password field. It appends one restricted reporting key, not an unrestricted admin key.
3. Paste the AP's printed **public host key** into EasyWRT. Once pinned, the controller polls for Wi-Fi associations about every 10 seconds plus collection time, four APs at a time (32 maximum). Refresh the list or open **Topology**. Only current, unambiguous associations are shown. For APs paired before r4, use **Update reporting** to add Ethernet port and uplink data. This does not provision SSIDs, steer clients, or identify wired clients behind an AP.
4. **Remove** shows a revocation command. Run it on the AP before forgetting the controller entry or uninstalling. If the host key or address changes, verify the AP independently and pair again. Key mismatches fail closed. Protect the controller's root-only `/etc/easywrt-aps/` directory and any backups containing it; package removal stops polling but does not erase pairing state.

Already configured usteer radios can also report independently. No scanning or steering is enabled by EasyWRT.

### Native DNS activity

**Settings → DNS Activity** enables EasyWRT's local, network-wide counters. No Lookout install, snapshot, cloud classification or external domain lookup is used. Collection is off by default. Choose an already configured source:

- **AdGuard Home**: consumes the existing OpenWrt RAM query log at `/tmp/lib/adguardhome/data/querylog.json`. AdGuard must already log to this file. Batching can delay updates; the UI reports the last write. The first read is capped at the last 4 MiB. Reset skips already-written entries. Disabling or clearing EasyWRT does not change AdGuard's log.
- **dnsmasq**: reads new A, AAAA and HTTPS queries for private/local clients from the system log. Enable query logging separately in DHCP and DNS if appropriate. That setting exposes addresses and names to system log readers and any configured remote log server. EasyWRT never enables it automatically.

**Top Apps** groups service domains. **Top Websites** uses registrable domains under Public Suffix List rules. Both exclude recognized ads and shared infrastructure. **Top Domains** includes individual queried hosts. These are DNS requests, not proof of visits, time spent or bytes. Background services can dominate. DNS caches and clients bypassing the router's resolver can hide activity. Unrecognized domains still appear by name. Protocol accounting stays separate.

Dashboard tiles show Top APs, Top Clients and Top Apps. Open DNS Activity for up to 50 entries per ranking. Counts and source offsets live in private RAM by default. [Log Storage](docs/storage.md) supports hourly internal flash or mounted USB checkpoints and manual online backups using a signed HTTPS upload link. No upload happens on setup. [DNS and steering](docs/profiles.md) stages changes for review. AdGuard Home controls use its separate login and change settings directly after confirmation. See [device recognition](docs/identity.md) and [updating from Devices](docs/device-updates.md). Counters reset after 24 hours, on source changes or manually; after reboot AdGuard may replay its current file. New names beyond 2,000 distinct hosts are dropped and flagged. Grant `easywrt-activity` read only to accounts trusted with aggregate domain names; reserve write and `easywrt-aps` write access for administrators.

Edit `catalog/services.tsv` and run `python3 packaging/activity_catalog.py` before packaging. Use `python3 packaging/activity_coverage.py india.txt global.txt` with local, one-domain-per-line benchmark files. No benchmark lists are shipped. See [catalog notes](catalog/README.md).

## Install over SSH

Back up your settings, set a root password, finish pending changes and keep wired SSH available. Use a spare router first. Check free space with `df -h /overlay /tmp`; the core files unpack to about 2.7 MB, and optional packages need additional flash and RAM. Review [install.sh](install.sh) before running it as root.

**With optional features** (requests supporting packages from the router's configured feeds):

```sh
wget -O /tmp/easywrt-install.sh https://raw.githubusercontent.com/wpfyorg/EasyWRT/v1.1.0-r6/install.sh && EASYWRT_FULL=1 sh /tmp/easywrt-install.sh
```

**Core only** (use existing modules, no optional package installation):

```sh
wget -O /tmp/easywrt-install.sh https://raw.githubusercontent.com/wpfyorg/EasyWRT/v1.1.0-r6/install.sh && sh /tmp/easywrt-install.sh
```

Sign out and hard-refresh your normal router URL. Open **Settings → Management → EasyWRT feature dependencies** to check missing packages. The full command can be run again to retry optional groups. It does not force kernel dependencies, enable recurring speed tests, change radio channels or flash firmware. Adding OpenWrt packages may start their own services and local traffic accounting. Review feed errors; the core can work when optional packages are missing.

Requires a persistent writable OpenWrt installation, APK or OPKG, modern ucode LuCI, `luci-base`, `luci-mod-status`, `luci-app-package-manager`, `rpcd-mod-ucode`, `uhttpd-mod-ubus` and normal LuCI/UCI tools. Use standard network, firewall and DHCP configurations for the corresponding editors. No board or release whitelist. The installer repairs or installs `luci-theme-bootstrap` for recovery if needed. Do not install over an existing Cortex installation. Recovery/initramfs systems are refused.

The installer upgrades EasyWRT 1.0.0-r1 through r3 and 1.1.0-r1 through r5, tries the tagged raw GitHub mirror first and GitHub Releases second, then verifies the package against a pinned SHA-256. These are **unsigned packages**. The checksum protects against a mismatched download, not compromise of the installer itself.

## What works and what it needs

- **Dashboard:** light/dark/system appearance, reorderable widgets, live traffic and resource usage. `ucode-mod-uloop` enables the live stream. Polling is the fallback. Historical charts need `rrdtool1`, `luci-app-statistics`, collectd interface and RRD plugins. Enable collection for the appropriate devices under Advanced; the chart reads `/tmp/rrd/<hostname>/interface-<device>/if_octets.rrd`. Allow several samples to accumulate.
- **Topology, devices, clients and ports:** live OpenWrt network state, filters, client aliases, link and VLAN information where available. Passive client identification needs `ucode-mod-socket`, `ucode-mod-uloop`, `ucode-mod-rtnl` and `ucode-mod-digest`. No bundled IEEE OUI database. Third-party client images are opt-in.
- **Insights and logs:** connection flows require LuCI conntrack support. Traffic activity, protocol totals and CSV export need `nlbwmon` and `luci-app-nlbwmon`. Configure the monitored subnets and check that the service is running. Protocol/port classification is not deep packet inspection.
- **WiFi and Channel AI:** radio, channel and spectrum controls depend on driver capabilities. Channel AI needs `ucode-mod-nl80211`, `ucode-mod-uloop` and compatible radios. Monitoring, nightly optimization and automatic switching start off. Unsupported hostapd channel switches are excluded.
- **Internet:** WAN settings, speed tests with history/scheduling, latency targets and optional ISP identification. Measurements need `curl`, CA certificates and `ucode-mod-socket`. Tests consume bandwidth; schedules need cron. Latency probes, ISP lookup and scheduling are off by default. Manual `/usr/libexec/cortex-health` probes Cloudflare 1.1.1.1 for the WAN health line; no hourly job is installed automatically.
- **Settings:** networks, zones, objects, firewall policies, routes, password, backups, management and native applications. Changing network, VLAN or firewall settings can disconnect you. No Nokia kernel, GPON, phone, vendor updater or firmware image is included. This is not a port of every upstream package.

After manually installing modules, reboot or run `/usr/libexec/easywrt-services start && /etc/init.d/rpcd reload`. Missing hardware or a stopped collector can still prevent readings even if the files are installed.

## Offline installation and recovery

Download the [APK or IPK and SHA256SUMS](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r6) on another machine and copy them to `/tmp` if the router cannot reach GitHub. Ensure prerequisites including Bootstrap are installed and registered first. Compare `sha256sum` with the trusted digest for your file, then use **only the command matching your package manager**:

```sh
apk --no-network add --allow-untrusted /tmp/luci-theme-easywrt-1.1.0-r6.apk
# OR
opkg install /tmp/luci-theme-easywrt_1.1.0-r6_all.ipk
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

These use real OpenWrt package managers and dispatchers but simulate persistent mounts and downloads in RAM. Place the earlier 1.0.0-r3 package in `dist/` to exercise upgrades. `EASYWRT_FEED` can point to a local signed APK feed tree for `verification/load-feed.sh`. The 25.12.7 run included additional modules and authenticated DOM checks. The full online optional-package transaction, physical radios, production VLAN changes and physical router storage have **not** been validated. See [test plan](PLAN.md). No affiliation with Nokia, Jio or OpenWrt.
