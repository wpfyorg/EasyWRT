# Changelog

These are published GitHub prereleases, newest first. Dates are UTC. Local test builds are not listed.

## [1.1.0-r40](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r40) — 2027-01-02

- **Parental Controls and Admins** are optional add-ons installed from **Settings → Add-ons**. Parental Controls adds people, devices, schedules, DNS filter levels and pause controls; it needs hardware offloading off. Admins adds role-based access, SSH keys and session audit.
- **Traffic and usage:** hardware-offloaded traffic now appears in the live dashboard graph and router totals. Per-device usage is labelled approximate when offloading is on. `ethtool` is only requested for hardware-offloaded routers, from **Settings → Management**. Saved traffic totals survive a service restart and upgrade. Cloud History can back up 5-minute throughput and fill gaps in the 1D chart.
- **Settings safety:** applying changes no longer picks up unfinished edits from another page, and saving an editor refuses when the same section changed in another tab. Messages now say when other changes are waiting.
- **Phones and pages:** tables stack as cards without losing sorting, long log lines wrap, the menu button no longer covers LuCI tabs, and first-time pages and empty states are clearer.
- **Installer:** this release contains 22 packages (up from 20). The installer upgrades from r28 as well as fresh installs, bundled r19 and complete split r23–r27 sets. Installing an add-on also installs the OpenWrt packages it needs, and a failed Parental Controls rule reload now warns instead of marking the whole package install failed. The signed in-app feed offers r40 to routers on r28; older releases use the SSH installer.
- **Other additions:** Wake-on-LAN, roaming history and device pictures; Smart Queues CAKE controls and Automatic speed; WireGuard VPN client import with kill switch; speed test server choice and latency under load; Wi-Fi QR sharing; saved configuration snapshot restore; longer timeline history; analytics retention limits; and clearer EasyWRT Cloud setup.

## [1.1.0-r28](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r28) — 2026-12-29

- **VPN Server** adds WireGuard servers for remote devices, installed from **Settings → Add-ons**. It needs `luci-proto-wireguard` and `wireguard-tools` (install from Feature dependencies, then reboot). Client configs and QR codes are shown once at creation because the router does not keep client private keys. Clients join the firewall zone you pick (default LAN), and EasyWRT adds a WAN rule named `Allow-WireGuard-<name>` that stays off while the server is disabled. The tunnel is IPv4-only so client IPv6 is blocked, and the page warns if your WAN address is private or behind CGNAT.
- **WAN Failover** adds IPv4 failover, moving to a backup Internet connection when the main one fails and back when it recovers. It protects routes it did not create and reports setup failures. Install it from **Settings → Add-ons**.
- **Notifications** send selected router events to one webhook you choose: Internet restored, access point offline (needs Multi AP), new device, or failed update. It is off by default and needs `curl` plus CA certificates. HTTPS is required except for plain HTTP on your own network, and tokens are stored root-only. The same event sends at most once every 15 minutes; up to 32 undelivered messages wait in RAM for a day (lost on reboot) and are dropped after eight rejections. **Send test** uses saved settings even while off.
- **Wi-Fi** adds a one-step Guest Network preset, shows access point client bands and live channels, fixes 6 GHz and auto-channel band handling, and improves apply and rollback (pinned AP host, safer automatic rollback, and remote client kick). **WAN settings** add an optional Dynamic DNS editor that keeps provider credentials separate for each WAN.
- **AdGuard Home** adds per-client blocked services. **Policy Table** lets you edit policy-based routes, shows live firewall hit counters (with a toggle), lists read-only active UPnP leases, adds device and network selectors, and explains why a zone pair cannot be blocked by default. On **Clients**, **Block** now ends the device's open connections, alongside presence and DHCP lease fixes.
- The dashboard can upload data usage to the cloud and show earlier segments after a restart. **DNS Activity** shows uploaded Cloudflare history after a restart. **Topology** shows batman-adv mesh uplinks, **Timeline** shows when access points stop and resume reporting, and **Hardware** shows temporary storage, swap, and CPU and memory use by service.
- **Guided setup** is now full screen, lets you edit the router name, time zone and password, offers missing OpenWrt packages for installed plugins, and handles the Wi-Fi step and stale tabs more reliably. Many reliability fixes across AP polling and rollback, firewall, policy routing, Dynamic DNS, storage and cloud sync, client identification, Timeline and auto-channel selection.
- **Installer and Add-ons:** fresh installs add the core theme and catalog first and ask which optional plugins to install (`EASYWRT_PLUGINS=...`; `EASYWRT_FULL=1` remains as a legacy option). The installer stops before downloading when `/tmp` has less than 16 MB free and takes over a stale lock whose owner died. History setup starts `collectd` and checks for samples. Installing an add-on from **Settings → Add-ons** also installs the OpenWrt packages it needs; add-ons required by another installed add-on cannot be removed, and the page reports any add-on whose required add-on was removed outside EasyWRT.
- Use the SSH installer for fresh installs, bundled r19 or complete modular r23–r27 sets. This release has 20 packages (up from 17); VPN Server, WAN Failover and Notifications are installed from **Settings → Add-ons**. Packages are unsigned, with checksums pinned in the installer. The signed in-app feed remains on r26. This release does not flash firmware.

## [1.1.0-r27](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r27) — 2026-12-26

- **Log Storage** adds Turso alongside Cloudflare, with 1–60 minute upload intervals, early uploads after 2,000 queries, a 4 MB RAM queue, and history ranges up to 1 year. Cloud retention is 365 days.
- Faster panel startup and Insights loading. Mobile traffic tables fit smaller screens. Insights shows local service icons, country flags and app rankings where matching data is available.
- Timeline and Topology show historical device states, including changes after clock adjustments. Improved AP placement, roaming rates and device identification. Some repeated DHCP and wired/Wi-Fi events can still appear.
- Hardware adds live performance readings and port activity. Downloads are green and uploads blue.
- Use the SSH installer for fresh installations, bundled r19 or complete modular r23–r26 sets. The signed in-app feed remains on r26. This release does not flash firmware.

## [1.1.0-r26](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r26) — 2026-12-25

- Hardware shows local and enrolled AP telemetry alongside port controls. Timeline brings router events together. Insights adds live connections and optional local regional accounting. Persistent event collection and regional sampling start off.
- Wi-Fi settings now work without Channel AI. Reinstalling DNS Activity resumes an active collector only when its saved source still matches.

### Installer and modular packages

- The public SSH installer moves from r19 to r26. It installs the full modular set of 17 EasyWRT packages (core plus Wi-Fi, Multi AP, Speed Test, AdGuard Home, uSteer, Traffic, Latency, Client ID, Channel AI, DNS Activity, History, Analytics, Cloud, Storage, SQM and the signed add-on catalog). Optional system packages are separate; `EASYWRT_FULL=1` is unchanged.
- Release assets are `easywrt-1.1.0-r26-apk.tar.gz` and `easywrt-1.1.0-r26-ipk.tar.gz`, plus `SHA256SUMS` and `install.sh`. Each archive holds `stage-install.sh`, the 17 package files and `SHA256SUMS` at its root, for offline staging and rollback; the tagged raw `install.sh` is the online entry point.
- Supported starting points: a fresh install, the published bundled r19 (its rollback package is preserved in a stage under `/tmp` until reboot), and an existing complete split r23–r25 install. Other versions and incomplete split sets stop without installing r26.
- Modular r23 and r24: use **Settings → Management → Updates** to update the installed set. Network Analytics remains optional in Add-ons.
- Bundled r19: use the SSH installer to migrate. The old in-app updater cannot safely install a modular release.

## [1.1.0-r19](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r19) — 2026-12-22

### Updates

- **Settings → Management → Updates** shows the installed and latest version, the changelog and a manual **Check now** button. Automatic checks are optional and run every 6 hours.
- A notification appears in the header when a newer signed release is available. EasyWRT only installs when you choose **Update now** and confirm it.
- EasyWRT verifies the signed release information and downloads both versions before making changes. If the new version fails to start, EasyWRT tries to restore the previous version without needing an internet connection.
- Updating EasyWRT does not flash OpenWrt firmware.

**Upgrading from r18 or earlier?** Use the [SSH installer](https://github.com/wpfyorg/EasyWRT/blob/v1.1.0-r19/README.md#install-or-upgrade) once. Future updates will be available from the web interface.

## [1.1.0-r18](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r18) — 2026-12-22

### Access points and Wi-Fi

- Add an access point by IP address or pick it from the connected devices list. You no longer need to copy SSH keys back and forth.
- Open **Devices** to see who’s connected to each access point, spot weak signals and check radio channels, wired ports and uptime. You can also ping an access point, read its logs or restart it.
- Set up a Wi-Fi network once and send it to one access point or a group. Review the changes before applying them. EasyWRT backs up each access point’s Wi-Fi settings first so you can restore them if needed.
- **Wi-Fi Optimization** brings band steering and Channel AI together. You can review channel suggestions across paired access points and choose which changes to apply.
- Check for OpenWrt updates in **Devices**. Firmware updates are a separate permission, so managing Wi-Fi doesn’t give the controller permission to upgrade an access point.

**Already paired?** Your current permissions stay the same. For the new reports and controls, go to **Settings → Access Points → Manage**, choose the permissions you want and select **Get command**. Run the command over SSH on each access point, not on the main router. Applying Wi-Fi changes may briefly disconnect clients.

### Around the router

- The dashboard shows the last five minutes of traffic as soon as you open it, including on mobile.
- AdGuard Home setup and statistics are easier to follow. When you disconnect it, EasyWRT waits for the service to stop.
- **Log Storage** shows where logs will go before you save, adds safeguards for USB drives and walks you through Cloudflare setup.
- **Management** lets you set the router password on the page. Router settings and system controls now fit smaller screens.

## [1.1.0-r17](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r17) — 2026-12-20

- Internet Latency now uses bundled Google, Microsoft and Cloudflare icons for known targets, even without a cached favicon.
- Restored opted-in device images in client views, with a fallback when the image fails. Topology can show recognized brands without a model number.
- Added a [read-only demo](https://easywrt-demo.bricksgenius.com/) covering all 22 EasyWRT screens, with simulated traffic, CPU, memory, latency and speed tests. The demo is separate from the router packages.

## [1.1.0-r16](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r16) — 2026-12-20

- Updated live dashboard throughput and the five-minute graph to refresh once every second across both live streaming and polling, keeping graph samples aligned with the numbers.
- Simplified **DNS and Wi-Fi** into three expandable task-based sections with plain-language explanations and explicit review before applying changes.
- Improved **AdGuard Home** connection handling to separate unfinished setup from login errors, support router-owned private HTTP addresses, use saved credentials automatically, offer router-managed pairing behind confirmation and hide stats when disconnected.
- Added the full 41-screenshot feature gallery and updated project licensing (`GPL-2.0-only` for original EasyWRT code) and contribution docs.

## [1.1.0-r15](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r15) — 2026-12-20

- Added dashboard protection controls, AdGuard Home pairing, block details, list management and per-client filtering controls.
- Added guided USB setup and optional Cloudflare history. Cloudflare replaces manual uploads. Existing manual upload settings do not enable automatic transfers.
- Made WAN priorities, VPN routes and policy rule actions visible. Corrected live traffic readings and excluded router-generated DNS requests from app rankings.
- Simplified the event log, storage settings, client filters and port controls. Added screenshots, setup guides and test instructions.

## [1.1.0-r6](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r6) — 2026-12-20

Added OpenWrt AP adoption, client associations and Ethernet port monitoring. Improved device and app recognition, added DNS activity and log storage, and added update review from Devices.

## [1.1.0-r1](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r1) — 2026-12-20

Ported the Cortex dashboard, topology, clients, ports, insights, Wi-Fi, Internet, policies and router services. Kept existing LuCI applications accessible from EasyWRT.

## [1.0.0-r3](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.0.0-r3) — 2026-12-20

Added IPK packages for OPKG alongside APK. The installer now sets up Bootstrap when missing and tries a checksum-verified mirror before GitHub Releases. Removal restores the previous supported theme.

## [1.0.0-r2](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.0.0-r2) — 2026-12-20

Replaced board and release checks with LuCI and persistent-storage checks. Added upgrades from r1 and fixed an early APK feature check that could interrupt navigation.

## [1.0.0-r1](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.0.0-r1) — 2026-12-18

First APK test build for the Jio AX6000 JIDU6J01 already running OpenWrt 25.12.6. Tested in an ARM64 VM, not on physical hardware at release.
