# EasyWRT 1.0.0-r1 — Jio AX6000 JIDU6J01 release plan

**Release objective:** a reversible APK that turns the stock OpenWrt 25.12.6 interface into EasyWRT, plus a reproducible overlay for image builds. No second panel or new network listener. This is a LuCI frontend replacement, not a fork of the router OS. The Nokia G-2425G image is a design and asset source only.

## Workstreams and handoffs

1. **Baseline (integration lead).** Pin the supplied sysupgrade and initramfs to the OpenWrt release hashes, inspect the target filesystem for LuCI’s actual dispatcher, APK backend, menus, views, ACLs and architecture. Verify that `/` routes into LuCI. This was the initial test target. From r2, check UI capabilities rather than rejecting other boards; keep firmware builds profile-specific. Never reuse Nokia boot, networking, update logic or compiled templates.
2. **Shell and login (templates agent).** Port to Jio’s ucode runtime. Route unauthenticated users through the stock session flow. Retain password and RAM-boot warnings, CSRF/rollback handling, changes indicator, responsive navigation and a recoverable Bootstrap configuration. Registration must survive reboot; do not replace the Jio UCI database.
3. **Navigation and APK UI (navigation agent).** Build links from the authenticated menu, not a fixed list. Preserve nested tabs, extension apps, mobile navigation, search and logout. Surface Software only when `admin/system/package-manager` is available. Use the existing LuCI package manager and its rpcd permissions for list/update/install/remove. No new command execution endpoint or global signature exceptions.
4. **Live dashboard (dashboard agent).** Add a read-only view before Status → Overview. Use existing board, network, radio and resource data, degrade gracefully if unavailable, retain the full stock Overview, and use LuCI polling so navigation stops refreshes. Never invent telemetry.
5. **Distribution (APK agent + lead).** Assemble the static asset allowlist and overlay; build an architecture-independent APK using apk-tools. Include the software manager dependency and uninstall recovery. Verify metadata, paths and package integrity. Provide checksums, a reproducible ImageBuilder option and instructions for installation and rollback. Keep local test packages distinct from trusted feed updates.
6. **Regression checks (test agent).** Exercise real menu behavior with simulated DOM and Jio-shaped data: extension pages, denied routes, Software, tabs, filter, mobile drawer and logout. Check overlay safety. Repeat on the final archive, not just source files.
7. **Runtime checks (runtime agent).** Compile/render against a matching ucode environment where possible. Separate native template tests from actual Jio device results. Feed failures back into the shell/dashboard before packaging.
8. **Integration gate (lead).** Rebuild from the final sources, validate the real target contract, run all available tests, inspect the package and publish reproducible artifacts. Report untested paths explicitly. No automatic router writes or flashing.

## Hardware acceptance gate

Use a spare JIDU6J01 on wired LAN, verified backup, independent SSH, console recovery and the exact stock firmware. Record the running board, release, free overlay and stock menu before installation. Install only the verified package. Confirm login failure and success, `/` and `/cgi-bin/luci/` landing, no other listener, accurate status, responsive navigation and keyboard access. Compare every visible route with the stock menu under the same account. Check the restricted account cannot gain Software access. Refresh signed feeds, install a harmless optional LuCI app, re-login and verify menu discovery, then remove it. Verify interface, Wi-Fi, firewall and DHCP views, apply/revert of a non-connectivity change, timed rollback, reboot persistence, backup download, logout and fallback after removal. Preserve logs for failures. Do not run sysupgrade merely to test the UI.

## Boundaries

The first release targets installed LuCI functionality, not Nokia-only services such as optical diagnostics, proprietary updates, NAS or topology daemons. Device testing and signed release distribution are separate gates; a built APK or simulated test does not imply either. An OpenWrt configuration backup does not preserve installed APK files across stock firmware upgrades.
