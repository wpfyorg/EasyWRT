# Settings → DNS and Wi-Fi

For ad blocking or website exceptions, open [AdGuard Home](adguard.md). You don’t need to change DNS here to connect an existing account.

Open the section for the task you want. Choose **Save for review** to see your pending changes in LuCI. **Save & Apply** activates them, and **Revert** cancels them.

This is a UCI planner, not an installer. Start with a backup and no unrelated pending changes. Configure, start and test the chosen services separately. Confirm the proposed changes, stage, then inspect LuCI’s pending changes before applying or reverting. A failed save may leave partial pending changes. After applying, reverting to an exact prior configuration requires the backup. No package install, daemon command, YAML edit, commit or apply is issued by this view.

## Resolver prerequisites

- One dnsmasq on port 53. Custom upstreams, split DNS, multiple instances and AdGuard Home as the port-53 server are outside this planner. None disables adblock-fast and removes recognized loopback forwarding, **not** other filters, service autostart, DHCP options, firewall policies or custom system resolver files.
- AdGuard Home and dnsproxy are alternatives, not a stack. Independently test `127.0.0.1:5354`, including cold-start bootstrap and loop avoidance. The planner cannot verify listeners, process health, YAML, fallback privacy or upstream reachability. A bad listener can break DNS. For dnsproxy configure HTTPS upstreams first.
- Filtering profiles require adblock-fast with `dnsmasq.servers` and an enabled block URL. They turn off its built-in force DNS. For https-dns-proxy configure HTTPS instances, automatic dnsmasq updates and force DNS off in the package first. That service, not Profiles, sets the upstreams. To leave it, remove its managed instances and restore normal dnsmasq forwarding first.
- DNS enforcement is independent and opt-in for one named client zone per staging operation. Verify the zone actually contains trusted clients, DNS input is allowed and no prior firewall rule overrides or conflicts with the new one. IPv4 port 53 redirects locally; forwarded IPv4/IPv6 port 853 is rejected for TCP and UDP. No DoH, tunnel or alternate-port protection. Disable targets only the named EasyWRT rule. Existing package rules are not removed.

## Steering prerequisites

One boot-enabled usteer instance on LAN and hostapd with k/v support. Select a shared LAN SSID on distinct enabled 2g/5g/6g AP radios with matching personal security, key and PMF. This is a UCI consistency check, not proof of hardware support. It limits steering to the selected SSID and preserves the current local or peer coordination mode. It does not configure other APs. Clients decide whether to move. Dense changes signal thresholds but does not copy aggressive kick/minimum-signal settings. Existing unrelated tuning remains. 802.11r is deliberately separate.

## Offline image evidence

All five supplied SquashFS roots at offset 4347904 identify OpenWrt **25.12.6 r33311-981c978eff** in `/usr/lib/os-release`. Compared package configs, init/boot entries and the conditional first-boot script `/etc/uci-defaults/99-asu-defaults`, not running routers. Stock configs alone are misleading: all share the same basic usteer config; adblock-fast and dnsproxy ship disabled in their package configs.

| Attachment prefix | Intended first-boot variant |
|---|---|
| ef51e9f4 | No added resolver/filter; only image with `DENSE_ENV=1` |
| 55cdfa91 | adblock-fast |
| 56cbd81d | https-dns-proxy + adblock-fast |
| 6ecf6228 | dnsproxy + adblock-fast |
| 9e8b9c3e | AdGuard Home behind dnsmasq |

All request single-instance dnsmasq, forced port 53 for LAN and configured guest/IoT zones, and k/v plus **802.11r Fast Transition** (`DOT11R`, SSID-derived mobility domain). No distinct “TR config” or TR-069/CWMP package was identified; do not assume that ambiguous label means remote management. Normal usteer scan/difference/trigger values are −68/8/−72; dense uses −60/6/−67, 30 s band attempts, −50 minimum band signal, 3 s kick delay and −80 minimum signal. Profiles uses a 30 s interval even for balanced mode, rather than claiming to clone the images.

The script targets loopback port 5354 for AdGuard Home or dnsproxy, using noresolv and zero dnsmasq cache. AdGuard Home defaults to Quad9, Cloudflare and Google DoH; dnsproxy and https-dns-proxy default to AdGuard DoH. dnsproxy also configures bootstrap addresses as fallback, so encryption is not guaranteed. Package force DNS is disabled in favor of firewall policy. Enabling adblock-fast does not prove an active list or successful download. These images contain private provisioning material: do not redistribute them or import first-boot scripts. Review and rotate embedded credentials if shared outside the trusted group.

Offline tests: `node --test tests/profiles.test.cjs`. No live routing, roaming or firewall behavior was tested.
