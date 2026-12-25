# Phase 0 — bundled panel inventory and baseline

[Modular panel plan](modular-panel-plan.md) · Source: `329054a` · Release: `1.1.0-r19`

**Status: source and host checks complete; router measurements and migration rehearsal pending.** No router was accessed. This is an inventory, not a change to package ownership.

## Decision for the pilot

Keep Speed Test first. It has seven dedicated files, no standalone menu route and no permanent daemon. Its value as a pilot is testing optional imports, file ownership, permissions and cron cleanup, **not** saving significant RAM. The first likely idle-process saving is moving AP polling out of Single AP. Measure it before claiming a benefit.

Keep the public installer and updater on the bundled build during the pilot. Build the split only for isolated testing. Do not try to install the pilot on top of r19: the existing package owns all seven files.

## Verified host baseline

| Measurement | Result |
|---|---:|
| Published APK archive | 1,061,753 bytes |
| Published IPK archive | 1,063,813 bytes |
| IPK regular files | 175 |
| IPK regular-file bytes, uncompressed | 2,986,337 |
| Dedicated Speed Test files | 43,300 bytes (1.45% of payload) |
| Python host suite | 35 passed |
| Node host suite including cloud worker | 130 passed, 0 skipped |

Both archive SHA-256 values match [the repository checksums](../packages/SHA256SUMS). Compared every regular file in the IPK's `data.tar.gz` against [overlay/](../overlay/) by path and content: no additions, omissions or changes. APK contents were not independently unpacked. Both builders use the same overlay archive. These are **not** flash-use figures: filesystem compression, metadata, dependencies and generated files affect real installations.

Host checks run from the repository root:

```sh
python3 -m unittest discover -s tests -p 'test_*.py'
NODE_PATH=.work/tests/node_modules node --test tests/*.test.cjs cloudflare/worker.test.mjs
```

No new packages were installed. Existing local r19 verification logs report a detached r19 → r20 test upgrade and rollback after a failed r21 health check on both APK and OPKG. Those are historical bundled-package results, not a new run or evidence of a safe file transfer between packages.

## Ownership inventory

Paths are relative to [overlay/](../overlay/). Views are under `www/luci-static/resources/view/cortex/`, helpers and styles under `www/luci-static/resources/cortex/`. Settings views use `set/<name>.js` and normally map to `admin/settings/<name>`. RPC handlers and ACLs are under `usr/share/rpcd/{ucode,acl.d}/`; backend libraries are under `usr/share/ucode/cortex/`. Service names refer to `etc/init.d/`. Owners below are **proposed**, not current packages.

### Core and deployment modes

| Owner | Views, helpers and routes | Backend, permissions, state and dependencies |
|---|---|---|
| Core shell and management | Theme assets/templates, `menu-easywrt.js`, `ui.js`, `data.js`, `set.js`, shared `app.css`, `set.css`, `dashboard.js`, `dashw.js`, `dash.css`, overview, management, logs | Keep `luci-app-cortex` for shared access. `easywrt.uc` reports dependencies and health. Keep update RPC, `update.uc`, release key, `etc/config/easywrt` and `easywrt-update` service in core. Automatic checks default on; installation requires confirmation. |
| Core networking | Internet, networks, ports, policy, zones, objects, routing; `wan.js`, `wanform.js`, `vlan*.js`, `fw.js` | `cortex-wan.uc`, `cortex-hw.uc`, `netdev.uc`; network, DHCP, firewall and optional SQM/DDNS/UPnP settings currently share the core ACL. Keep manual WAN and SQM configuration usable without test history or Wi-Fi. |
| Core clients and devices | Clients, devices, local topology, `recognition.js`, models and brand assets | `cortex-clientid` RPC, ACL, service, executable and `clientid/*.uc`; socket, uloop, rtnl and digest modules. Keep local views usable without remote APs. Preserve identity history, overrides and attribution notices. |
| Core telemetry for now | Dashboard throughput, health and ISP, shared charts | `cortex-live` uses uloop and exposes the live stream; health and ISP use RPCs, libexec helpers and corresponding libraries. Keep `common.uc` shared. ISP metadata is not a Speed Test package dependency. |
| Wi-Fi | `set/wifi.js`, `radio.js`, `wifiwan*.js`, `repeater*.js`; wireless sections of Internet, Devices and Dashboard | Local wireless UCI, iwinfo and network wireless calls currently share `luci-app-cortex`. No dedicated EasyWRT Wi-Fi daemon. Keep read-only client visibility separate from editing rights. `radio.js` and `wifiwanui.js` currently import Channel AI. |
| Multi AP | `set/accesspoints.js`, `accesspoints.js`, AP sections of dashboard, clients, devices, ports, topology and profiles | `easywrt-aps` RPC, ACL and service; `easywrt-ap-poll`, `easywrt-ap-report.uc`, `ap-enroll.sh`, `ap-revoke.sh`. OpenSSH client and keygen for pairing. Preserve `/etc/easywrt-aps` trust and inventory; runtime cache under `/tmp/easywrt-aps`. The original poll loop slept 10 seconds between passes; r24 uses 15 seconds. |

### Add-ons and later candidates

| Feature | UI and entry points | Backend, state, dependencies and ownership issues |
|---|---|---|
| Speed Test | Dashboard and Internet → Advanced; no standalone route | See exact pilot manifest below. |
| AdGuard Home | `set/protection.js` imports `activity.js` and recognition | `easywrt-protection` RPC/ACL, `blocking.uc`, `easywrt-adguard-account`, private `/etc/easywrt-protection` and AdGuard settings. External AdGuard Home service, not a bundled daemon. Keep the query-log collector with DNS Activity. See [account prerequisites and disconnect rules](adguard.md). |
| uSteer | `set/profiles.js`, `profiles.js`, `steering-form.css`, shared `optimization.css` | External `usteer` service. `easywrt-profiles` grants wireless and usteer UCI access, but live reads are in `accesspoints.js` and the AP ACL. Separate those reads without granting adoption or deployment rights. See [steering rules](profiles.md). |
| Channel AI | `set/chanai.js`, route `admin/settings/wifi/chanai`, `chanai.js`, `chanai.css`, optimization tab and dashboard | `cortex-chanai` RPC, ACL, UCI, service and executable; `chanai.uc`, `chanai/{sys,engine}.uc`, shared `common.uc`; uloop and nl80211. Disabled by default. Remote channel calls use the AP RPC. Preserve the separate satellite archive built by [build.py](../build.py). |
| Latency | Dashboard and Internet, `latency.js` | `cortex-latency` RPC, ACL, UCI, service and executable, `latency.uc`; socket and curl activation check. Monitoring defaults off. Runtime in `/tmp/cortex-latency`, icon cache in `/etc/cortex/latency-icons`. No dependency on speed tests. |
| Traffic analytics and history | Insights, dashboard, `nlbw.js`, charts | External `nlbwmon` and `luci-app-nlbwmon` helper; statistics/rrdtool and collectd interface/RRD plugins for history. File access currently in core ACL. The dependency report calls nlbwmon “activity”; this is not DNS Activity. |
| DNS Activity | `set/activity.js`, `activity.js`, dashboard widgets, AdGuard links | `easywrt-activity` RPC, ACL, service and collector, `easywrt-adguard.uc`, `easywrt-dns-control`, activity catalog and notices. Marker `/etc/easywrt-activity/enabled` selects dnsmasq or AdGuard; without it no collector runs. Collectors also read storage preferences and can trigger cloud sealing. |
| Log storage | `set/storage.js`, `storage.js`, `storage.css`, dashboard and Activity links | `easywrt-storage` RPC/ACL, `storage.uc`, `usb.uc`, `prepare.uc`, `easywrt-storage.uc` helper and `easywrt-usb-prepare`. Preferences under `/etc/easywrt-activity`. USB operations depend on device support. No dedicated idle storage daemon. |
| Cloud sync | Storage page, not a separate route | Storage RPC owns cloud operations. `storage.uc` imports `cloud.uc` and `sync.uc`; `easywrt-cloud.uc` imports storage. `easywrt-cloud` starts only with `/etc/easywrt-cloud/config.json`. Keep together until that dependency is removed. |
| Advanced topology | `admin/topology`, `topology.js` | Uses AP inventory, recognition and VLAN UI. No separate service or ACL. Keep local topology in core initially; omit remote data when Multi AP is absent. |

### RPC permission map

From [the ACL files](../overlay/usr/share/rpcd/acl.d/). These are granted methods, not a guarantee that the object is running. Standard LuCI/system objects and file permissions are omitted here. Every current panel route includes the base ACL; feature routes may require additional ACLs in [easywrt.json](../overlay/usr/share/luci/menu.d/easywrt.json).

| ACL | Object | Read | Write |
|---|---|---|---|
| `cortex-speedtest` | `cortex.speedtest` | status, history, get_schedule | start, cancel, set_schedule |
| `easywrt-aps` | `easywrt.aps` | list, roams, ping, backups, wifi_list, groups_list, deploy_preview | prepare, confirm, upgrade, revoke, remove, log, reboot, backup, rollback, wifi_save, wifi_remove, group_save, group_remove, deploy_apply |
| `easywrt-aps` | `usteer` | local_info, remote_info, get_clients, get_config | — |
| `cortex-chanai` | `easywrt.aps` | channel_read | channel_write |
| `cortex-chanai` | `cortex.chanai` | status, history, get_settings, environment | set_settings, optimize, apply, dismiss, set_plan |
| `easywrt-protection` | `easywrt.protection` | engine | snapshot, configure, toggle, pair, unpair |
| `easywrt-activity` | `easywrt.activity` | snapshot | configure |
| `easywrt-storage` | `easywrt.storage` | status | save, checkpoint, usbOptions, usbApply, attach, disconnect, download, cloudStatus, cloudScope, connect, cloudDisconnect, history |
| `cortex-latency` | `cortex.latency` | status, history, icons | set_targets, refresh_icon |
| `cortex-clientid` | `cortex.clientid` | list, schema, history, get_settings, get_override, search_devices | refresh, set_alias, del_alias, set_settings, set_override |
| `luci-app-cortex` | `easywrt.update` | status | check, install, set_auto |
| `luci-app-cortex` | `cortex.live` | :subscribe, sample, history | — |
| `luci-app-cortex` | `cortex.isp` | status, wans | set_settings |
| `luci-app-cortex` | `cortex.hw` | offload | — |
| `luci-app-cortex` | `cortex.health` | status | — |
| `luci-app-cortex` | `easywrt` | dependencies, health | — |
| `luci-app-cortex` | `cortex.wan` | certs | mtu_probe |

**Mode blockers:** Single AP plus uSteer must work without `easywrt.aps`. Multi AP must work without `usteer`. The profiles view also imports Channel AI. Test all three independently with files absent and with a non-root ACL fixture. Moving only menu entries will not fix top-level imports.

## Speed Test pilot manifest

| Current file | Bytes |
|---|---:|
| `etc/config/cortex-speedtest` | 611 |
| `etc/init.d/cortex-speedtest` | 390 |
| `usr/sbin/cortex-speedtest` | 9,997 |
| `usr/share/rpcd/acl.d/cortex-speedtest.json` | 387 |
| `usr/share/rpcd/ucode/cortex-speedtest.uc` | 5,132 |
| `usr/share/ucode/cortex/speedtest.uc` | 13,828 |
| `www/luci-static/resources/cortex/speedtest.js` | 12,955 |

**Shared files that must not move wholesale:**

- `dashboard.js` imports the helper, builds the widget and reads its node unconditionally. Initial widget load calls status and history. Skip both calls and the widget when absent. Preserve live throughput and its sparkline.
- `set/internet.js` imports the helper and fetches schedule and 20 results. Handle the missing module before loading, remove stale links and tips, and preserve manual SQM rates and peak-traffic fallback. `wanform.js` uses the latest result when available.
- `app.css` and `dash.css` contain embedded test styles. Leave shared CSS and chart code in place for the pilot. `set/management.js` and the dependency report combine latency and speed tests under measurements; socket and curl alone do not prove the add-on is installed.
- `usr/libexec/easywrt-services` currently enables the init script when curl and the ucode socket module exist. The script synchronizes cron, **not a daemon**. Move this responsibility and tagged cleanup to the pilot hooks. Keep `cortex.common` in core. Check HTTPS trust and cron availability on target.
- Scheduling defaults off. Preserve `/etc/config/cortex-speedtest` and `/etc/cortex/speedtest.jsonl`; temporary status lives in `/tmp/cortex-speedtest`. On removal, handle an active test first and remove only the line ending in `# cortex-speedtest` from root's crontab. Never disable system cron or remove other jobs.

**Pilot acceptance:** core-only dashboard and Internet render with all seven files missing and no test RPC calls. Installing restores manual and scheduled tests; upgrading preserves history and creates no duplicate job. Removal leaves unrelated cron entries, latency, ISP, WAN and SQM intact. Add explicit absent-module and cron lifecycle coverage; the existing overlay allowlist is not a lifecycle test.

## Installation and migration baseline

Both native packages declare `luci-base`, `luci-mod-status`, `luci-theme-bootstrap`, `luci-app-package-manager`, `rpcd-mod-ucode`, `uhttpd-mod-ubus` and `usign`. [install.sh](../install.sh) checks persistent writable storage, LuCI files, pending LuCI edits and conflicting Cortex packages. It repairs Bootstrap and verifies the pinned package digest. `EASYWRT_FULL=1` adds optional feed groups, not independent EasyWRT modules. A writable filesystem check is not a free-space estimate.

| Path | Current behavior | Risk at the split |
|---|---|---|
| APK | [Builder](../packaging/build-apk.sh) uses the same activation script for post-install and post-upgrade, then separate pre/post-deinstall hooks. | Distinguish fresh from upgrade before shared activation. Verify configuration preservation and ownership on a guest. |
| OPKG | [Builder](../packaging/build-ipk.py) registers `postinst`, `prerm`, `postrm` and lists all `etc/config/` files as conffiles. | Do not assume postinst means fresh. Observe upgrade hook order and conffile handling before moving configuration. |
| Activation | [activate.sh](../packaging/activate.sh) skips offline roots, runs [99-easywrt](../overlay/etc/uci-defaults/99-easywrt), clears caches and reloads rpcd. Defaults validate Bootstrap, preserve the previous theme and start the bundled service helper. | Core activation must no longer restart every installed add-on. Failed setup must not strand the user without Bootstrap. |
| Upgrade | SSH installer recognizes 1.0.0-r1–r3 and 1.1.0-r1–r18 as upgrades to r19. In-app updates verify signed metadata and retain a previous package for recovery. | Existing recovery is for one package. Stage and verify the entire compatible set before any public migration. |
| Removal | [deactivate.sh](../packaging/deactivate.sh) stops/disables bundled services, removes the tagged test cron line and restores the previous valid theme or Bootstrap. [removed.sh](../packaging/removed.sh) clears caches and reloads rpcd. | Removing one add-on must not run the theme deactivation path. Verify orphaned jobs and external service state separately. |
| Image first boot | [imagebuilder.sh](../packaging/imagebuilder.sh) injects the archive via `FILES`, not an installed EasyWRT package. Defaults run on boot. | Package database absence does **not** prove a fresh install. Do not infer Router only or auto-migrate an unmanaged image. |

### Proposed fresh-install rule

Set onboarding pending only with positive evidence of a new install. The SSH installer can check package state **before** installation and also check for a pre-existing EasyWRT overlay, configuration or restored state. Persist the decision only after successful activation. Preserve existing setup state on retries. Never use missing wizard state by itself.

For direct APK/OPKG installs, verify clean-install versus upgrade hooks on guests before enabling automatic onboarding. For image builds, require an explicit factory-provisioning signal and check for restored settings. Until these paths can be distinguished safely, default ambiguous installs to manual setup in Settings. Keep the old bundled update channel for users without a verified migration path.

## Remaining baseline on a representative router

Use a spare router with a restorable backup and an independent recovery connection. Record model, firmware, package manager, installed optional dependencies, AP count and enabled features. Follow [installation and recovery](installation.md); confirm Bootstrap access and store the backup privately off-device. Do not uninstall a working production panel to get a before measurement.

1. On the same test image before and after installing r19, wait five minutes after boot with no dashboard open. Record three samples 30 seconds apart. Use the writable root instead of `/overlay` where applicable.
2. Record `df -k /overlay /tmp`, `grep -E '^(MemTotal|MemAvailable|MemFree|Cached):' /proc/meminfo` and `ps w` locally. Count actual EasyWRT workers, not enabled init scripts. Record only process names and memory totals, not arguments or credentials.
3. In a clean browser session, open Dashboard once with cache disabled. Count first-load requests until settled, then requests over 60 seconds. Count batched RPC methods separately from HTTP requests and note live stream versus fallback. Do not export session cookies or raw request bodies.
4. Repeat with the pilot absent and installed on the same firmware. Keep dashboard layout, client count, network state and optional dependencies constant. Record deltas, not inferred savings.

| Baseline to fill | Before install | Bundled r19 | Split core | Core + Speed Test |
|---|---|---|---|---|
| Writable storage used / temporary space used (KiB) | Pending | Pending | Later | Later |
| Median available RAM (KiB) | Pending | Pending | Later | Later |
| Idle EasyWRT workers | Pending | Pending | Later | Later |
| Dashboard initial / next 60 s HTTP and RPC counts | N/A | Pending | Later | Later |

For comparison, the dashboard source schedules health refresh at 3 s, DNS/AP snapshots at 20 s, general data at 30 s, history at 60 s, protocols at 120 s and latency/ISP at 300 s, plus the live stream or fallback. These timers are not observed network counts.

**Phase 0 exit:** capture the first two measurement columns, confirm recovery access, verify fresh/upgrade detection for each supported installation path and agree on the seven-file pilot. Do not change the release installer or migrate users on this evidence alone.
