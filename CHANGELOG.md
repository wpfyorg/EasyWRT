# Changelog

These are published GitHub prereleases, newest first. Dates are UTC. Local test builds are not listed.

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
