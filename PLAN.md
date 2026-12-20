# EasyWRT validation plan

## 1.1.0-r6 evidence

- Upgraded a physical OpenWrt 25.12.6 gateway from r4. Verified 45 configuration and pairing file checksums, no pending UCI changes, WAN, firewall syntax, telemetry, DNS counts, and two online APs with five Ethernet ports each and distinct Ethernet and mesh uplinks.
- Tested authenticated LuCI pages using jsdom over a local SSH tunnel, including update reviews (cancelled), local logos, and switching between remote port tables. This tests the rendered DOM, not visual fidelity or every interaction.
- OpenWrt 24.10.5 OPKG, 25.12.6 APK and 25.12.7 APK passed installation, upgrade, native page and recovery smoke tests. USB attachment and cloud transfer used offline fixtures only. No firmware, steering, firewall or resolver changes were applied.
- Before a stable release: test a real USB drive and restore, AdGuard Home with a dedicated login, physical multi-client roaming, and long-running traffic history.

## 1.1.0-r1 evidence

- OpenWrt armsr/armv8 VMs: 24.10.5 OPKG, 25.12.6 APK and 25.12.7 APK. Checked recovery refusal, simulated persistent storage, r3 upgrade, package listing, repeat installation, failed and successful login, authenticated routes, removal, alternate theme, Bootstrap registration and fallback.
- 25.12.7: installed signed offline packages for client identification, live counters, accounting, speed tests, latency and Channel AI. Confirmed RPC registration. Used authenticated jsdom against uHTTPd for dashboard, topology, devices, clients, ports, insights, events, WiFi, Channel AI, internet, networks, overview, management, policy pages, Software, status, interfaces and firewall. No physical radio or switch was simulated. These checks verify rendering, not every edit or chart interaction.
- Host tests: source and package parity, menu/ACL references, JavaScript dependencies, throughput calculations, navigation, nested native tabs and Bootstrap installation/repair.

## Before stable release

1. Test the full installer on persistent APK and OPKG systems with working and incomplete feeds. Record free storage and memory before/after. Check reboot, module changes, package removal and upgrades with user-edited configuration.
2. On spare wired hardware, check LAN/WAN direction, DSA port mapping, clients, tagged VLANs, multiple SSIDs, country restrictions, Channel AI recommendations and supported hostapd switches. Verify rollback with a disconnected browser.
3. Validate SSE versus polling, multi-hour collectd history, nlbwmon periods and flow counters under traffic. Run speed tests and periodic latency only with the owner's permission. Verify opt-out and cleanup.
4. Compare light/dark and mobile layouts with the reference screens. Test non-root access, third-party applications, disabled components and low-memory routers. Keep unsupported combinations documented.

Do not publish router credentials, cookies, private configuration, raw client lists or unredacted logs.
