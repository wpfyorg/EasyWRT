# Feature setup and troubleshooting

The r40 release contains 22 modular packages: core (dashboard, network settings and recovery pages) plus Wi-Fi, Multi AP, Speed Test, AdGuard Home, uSteer, Traffic, Latency, Client ID, Channel AI, DNS Activity, History, Analytics, Cloud, Storage, SQM, VPN Server, WAN Failover, Notifications, Parental Controls, Admins and the signed add-on catalog. Fresh installs install the core theme and catalog first; optional plugins are chosen in the installer menu or later in **Settings → Add-ons** or **Settings → Management → Guided setup**. Add-ons can be removed or reinstalled from **Settings → Add-ons**; pages and controls for a removed package are hidden, and a valid signed catalog is required before the Add-ons page can install or remove anything. Optional system packages are separate. See [installation](installation.md#modular-r40-packages).

Check **Settings → Management → EasyWRT feature dependencies** first. Install only the optional services you need. See [installation](../README.md#install-or-upgrade) for the installer.

AdGuard Home and uSteer follow the same ownership rules. New installations are managed by default only after explicit review and confirmation. Existing services are never silently adopted, modified or removed; choose **Import and manage** or **Connect only** explicitly, and treat a saved EasyWRT account as a detected fact rather than proof of ownership. Settings and history are kept by default; purge is a separate confirmation only for EasyWRT-owned data. Connect-only disconnect leaves the external service, DNS and configuration unchanged. AdGuard DNS changes are backed up, verified and rolled back on failure, and removing an imported setup with no known prior DNS requires a verified fallback first. Ownership and root-only backup metadata live under `/etc/easywrt/`. See [AdGuard Home](adguard.md) and [Wi-Fi Optimization](profiles.md).

## Missing readings or controls

- **Dashboard:** light/dark/system appearance, reorderable widgets, live traffic and resource usage. With `ucode-mod-uloop`, the router keeps five minutes of traffic samples in RAM, even with the dashboard closed. Both live graphs refresh every two seconds. After a restart, they show only the samples collected so far. Without the service, the dashboard polls while visible. Historical charts need `rrdtool1`, `luci-app-statistics`, collectd interface and RRD plugins. The History plugin installs the statistics packages when chosen. Both `install.sh` and the History plugin install `/etc/hotplug.d/iface/95-easywrt-history` to add default-route uplinks, including when you install the plugin later from **Settings → Add-ons**. The installer checks for three recent samples, and the dashboard shows live traffic while the selected range collects them. For manual setup, enable collection under Advanced → Statistics. The chart reads `/tmp/rrd/<router name>/interface-<device>/if_octets.rrd`, so it needs the default collectd `DataDir` and `Hostname`. Allow several samples to accumulate.
- **Topology, devices, clients and ports:** live OpenWrt network state, filters, client aliases, link and VLAN information where available. Passive client identification needs `ucode-mod-socket`, `ucode-mod-uloop`, `ucode-mod-rtnl` and `ucode-mod-digest`. No bundled IEEE OUI database. Third-party client images are opt-in.
- **Hardware:** open Settings → Hardware (the existing `admin/ports` URL) for available CPU, temperature, memory, storage, radio, mesh and Ethernet readings. Select **All ports** for the port table, history and VLAN controls. Remote access points are read-only; older reports may lack hardware readings.
- **Timeline:** filter recent local log events by date, device or event type. Open **Insights → Regions → Collection settings** with the optional [Analytics add-on](analytics.md) to retain events or collect regional traffic. Neither collector runs by default.
- **Insights and logs:** connection flows require LuCI conntrack support. Traffic activity, protocol totals and CSV export need `nlbwmon` and `luci-app-nlbwmon`. Configure the monitored subnets and check that the service is running. Protocol/port classification is not deep packet inspection. The separate `easywrt-nlbwmon-watchdog` service restarts an enabled `nlbwmon` daemon only after repeated bounded query timeouts; see [nlbwmon watchdog](nlbwmon-watchdog.md) for operation, disable and removal.
- **WiFi and Channel AI:** radio, channel and spectrum controls depend on driver capabilities. Channel AI needs `ucode-mod-nl80211`, `ucode-mod-uloop` and compatible radios. Monitoring, nightly optimization and automatic switching start off. Unsupported hostapd channel switches are excluded.
- **Internet:** WAN settings, speed tests with history/scheduling, latency targets and optional ISP identification. Measurements need `curl`, CA certificates and `ucode-mod-socket`. Tests consume bandwidth; schedules need cron. Latency probes, ISP lookup and scheduling are off by default. Manual `/usr/libexec/cortex-health` probes Cloudflare 1.1.1.1 for the WAN health line; no hourly job is installed automatically.
- **Settings:** networks, zones, objects, firewall policies, routes, password, backups, management, EasyWRT package updates and native applications. Changing network, VLAN or firewall settings can disconnect you. No Nokia kernel, GPON, phone, vendor updater or firmware image is included. This is not a port of every upstream package.

After manually installing modules, reboot or run `/usr/libexec/easywrt-services start && /etc/init.d/rpcd reload`. Missing hardware or a stopped collector can still prevent readings even if the files are installed.

## Smart Queues (development build)

Install the Smart Queue add-on and OpenWrt’s **sqm-scripts** for your exact firmware. Use **Settings → Internet**, edit an existing connection and choose **Manual**. Apply any pending connection changes first. Enter download and upload in Mbit/s. A zero leaves that direction unshaped; both cannot be zero. A matching speed test can suggest 90% of the measured rates. Start with an unshaped wired test and check latency under load before adjusting.

**Review Smart Queues changes** shows the interface and rates. Confirm separately from saving the connection. EasyWRT uses CAKE with `piece_of_cake.qos`. It checks for the upload queue and the redirected download queue where requested. Seeing queues or counters does not prove that every flow passes through them. Offloading may bypass shaping.

Active external queues and changed EasyWRT queues are read-only. Turn off an owned queue before removing its connection; removing a connection whose queue is managed by cake-autorate leaves that queue as it is. Turning an owned queue off keeps its rates. **Restore previous settings** undoes the last change if the saved configuration still matches. Removing the add-on leaves SQM running as configured. If **cake-autorate** is configured for a WAN interface, EasyWRT detects its service state and min/base/max bounds read-only and blocks fixed-rate edits or recovery overwrites on that interface. While cake-autorate is running on any enabled queue, EasyWRT also blocks changing other queues because reloading SQM would reset its dynamic rates. Stop cake-autorate to change them, then start it again.

A speed test also probes latency while downloading and uploading, on the same path as its idle latency. The history shows idle, download and upload latency and the added delay (the slower loaded direction minus idle): under 10 ms is **Low**, 10 to under 30 ms is **Some**, and 30 ms or more is **High**. High added delay points to Smart Queues with the 90% rate suggestion when the add-on is installed, but never changes settings. It says when Smart Queues is already on for that connection, and warns that firewall offloading may let traffic skip Smart Queues. Router CPU can also add delay on slow devices, so check CPU load as well as the line.

## Parental controls (development build)

Install the Parental controls add-on on the routing gateway. It needs firewall4, nftables and cron. Check the router’s time and time zone. Turn off software and hardware flow offloading before enabling controls. Installing the add-on does not activate any rules.

In **Settings → Parental controls**, add a profile, pick its network and choose a whole network or selected devices. **Client Devices → Parental controls** prefills a device address. Add weekly schedules in router time; an overnight window belongs to its starting day. Review the scope and times, then confirm.

- A whole-network pause blocks IPv4 and IPv6 forwarding **both ways**, including traffic between routed networks. It does not isolate peers on the same bridge or cut off the router’s own services.
- A device rule matches outgoing traffic by source MAC on that network. It cannot block all incoming traffic. A changed address, a routed access point or another gateway can bypass it. Use a dedicated network for stronger coverage.
- **Pause** adds a timer. **Resume** clears it without cancelling a schedule. **Allow temporarily** skips the profile’s schedule for the selected time, not other firewall rules. Saving profiles or rebooting clears timers.
- Rules refresh every minute. If refresh stops, restrictions expire within three minutes. Turning controls off or removing the add-on keeps profiles and schedules. Review retained profiles to reactivate them after reinstallation.

These controls do not change DNS, web filtering or the separate **Block** and **Disconnect** actions.

## VPN server

Settings → VPN runs WireGuard servers for remote devices. It is the `easywrt-addon-vpn` add-on, added in r28 and installed from **Settings → Add-ons**. It needs `luci-proto-wireguard` and `wireguard-tools`: install them from **Settings → Management → Feature dependencies**, then restart the router so OpenWrt loads the protocol.

- A server joins the firewall zone you choose. Clients get the same access as devices in that zone; the default is LAN. EasyWRT adds a rule named `Allow-WireGuard-<name>` that opens the server's UDP port on the WAN, and turns it off while the server is disabled.
- A client's configuration and QR code are shown once, when you create it. The router does not keep the client's private key. If a device loses its configuration, remove the client and create it again.
- Clients send all their traffic through the VPN. The tunnel is IPv4 only, so their IPv6 traffic is blocked rather than sent outside it.
- If the WAN address is private or behind CGNAT, the page says so and asks for a public address or host name.
- Removing the add-on hides the page. Existing servers keep running and can be managed in LuCI under Network → Interfaces.

### VPN client and kill switch

**Import VPN** in Settings → VPN accepts a provider's WireGuard `.conf` (paste or file) and sends chosen local networks and known devices through that tunnel. The router and unselected clients keep using the WAN.

- Only one peer is accepted. Provider commands (`PostUp`, `PreDown`, and similar) are rejected and never run. Private and preshared keys are stored only in the tunnel and peer and are never shown again.
- The tunnel does not become the router's default route. EasyWRT uses its own routing table and rules, marked `cortex_vpn`, and leaves existing policy routes and WAN failover rules alone.
- The kill switch is on by default. When the tunnel is down, disabled or missing, an unreachable rule and a firewall reject to the WAN keep selected clients off the WAN. IPv6 Internet traffic from selected clients is blocked while the client or its kill switch is on, because the tunnel is IPv4 only.
- To change the reserved address of a selected device, remove the device from the VPN client first. The Clients page asks for this. If you change the reservation in LuCI instead, remove the device from the VPN client, save, and add it again. If it is the VPN client's only selection, remove the VPN client and import it again, so keep the `.conf` file.
- Selected devices need a stable IPv4 address. EasyWRT creates a DHCP reservation when one is missing and reuses an existing one without changing it. A device with no known IPv4 address cannot be selected.
- After the WireGuard packages are installed for the first time, restart the router. Tunnels stay down until then, and the page says so.
- Selected devices get the VPN's DNS server through DHCP when EasyWRT creates their reservation. A device keeps its old DNS server until it reconnects or renews its address. Whole-network selection and existing reservations do not change the router's DNS, so dnsmasq still forwards DNS over the WAN. Browser DNS-over-HTTPS and AdGuard are separate.
- Restarting the firewall by hand (`/etc/init.d/firewall restart`) clears its rules for a moment, so IPv6 from individually selected devices can use the WAN until it is back. Selected networks stay blocked, and **Save & Apply** reloads the firewall without this gap.
- Port forwards from the WAN to devices using the VPN may stop working, because their replies leave through the tunnel.
- Removing a VPN client deletes only the sections it created and returns its networks and devices to the WAN.


## Wi-Fi QR codes

Open a saved network in **Settings → WiFi** and choose **Show QR Code**. Guests scan it to join. Anyone who can see the code can read the password. It needs `luci-lib-uqr`, which is installed with the Wi-Fi add-on from **Settings → Add-ons**. If it's missing, install it from **Settings → Management → Feature dependencies**. Enterprise, WEP and older WPA networks have no code.

## Access points

**No Lookout, usteer, agent or additional web service is required for adoption.** Use a trusted HTTPS or SSH-forwarded LuCI session. On the controller only, install `openssh-client openssh-keygen` with APK or OPKG. This can switch the system's default SSH/SCP clients; EasyWRT never does this automatically.

1. In **Settings → Access Points**, choose **Add by IP** or search **Connected devices** by name, IP or MAC. Use a stable private IPv4 address. EasyWRT looks up the management MAC on the local LAN; enter it manually if the AP is behind another router. LAN hints are not proof of identity.
2. Run the setup command over an already trusted root SSH session **on that AP**. It requires stock OpenWrt Dropbear with a nonblank root password or locked password field. The command installs the controller’s restricted reporting public key and a random pairing code. Keep the command private.
3. When the AP prints **Ready to pair**, choose **Verify and add**. The controller pins the SSH host key only if the AP returns the matching code over that connection. No key needs to be pasted back. Once pinned, the controller polls for Wi-Fi associations about every 15 seconds plus collection time, four APs at a time (32 maximum). Refresh the list or open **Topology**. Only current, unambiguous associations are shown. For APs paired before r4 (or before batman-adv uplink reporting was added), use **Manage → Get command** to update Ethernet port and uplink reporting. This does not provision SSIDs, steer clients, or identify wired clients behind an AP.
4. **Remove** shows a revocation command. Run it on the AP before forgetting the controller entry or uninstalling. If the host key or address changes, verify the AP independently and pair again. Key mismatches fail closed. Protect the controller's root-only `/etc/easywrt-aps/` directory and any backups containing it; package removal stops polling but does not erase pairing state.

For an enrolled controller with a named mesh interface, r24 offers a boot-only reconnect. Put the **wireless UCI section name** (not the network password or mesh ID) in `/etc/easywrt-aps/recover-mesh`, one line ending in a newline. The section must have an explicit `ifname`. Recovery requires a wpa_supplicant build that publishes the `control` ubus method on `wpa_supplicant.<ifname>` (OpenWrt main after 30 October 2025; not OpenWrt 24.10). After the five-minute authentication backoff, the controller requests a reconnect only if the configured mesh still has no stations. A previously connected mesh, a disabled radio, missing status or a normal service restart does not trigger recovery. If the supplicant lacks `control`, the helper logs that recovery is unavailable and exits with an error instead of accepting the marker silently. Remove the marker to opt out.

Already configured usteer radios can also report independently. No scanning or steering is enabled by EasyWRT.

**Devices → access point details** show reported model, IP, uptime, memory, load, storage, firmware, radios (band, channel, width, SSIDs and client count), connected clients with weak count, signal and link speed when reported, wired ports, uplink, connection mode and last report. **Ping** runs from this router. **Logs, Restart, Wi-Fi and Backups** need the separate opt-in **Device management** permission (Settings → Access Points → Manage, select the permission, choose **Get command**, then run it on the AP). The restricted reporting key never grants a shell; management uses fixed commands with strict validation.

**Wi-Fi definitions and deployment:** save SSIDs, security, network and bands under Devices → access point → Wi-Fi, group APs, then preview a deployment before confirming. Deployment backs up each AP's wireless configuration first and updates only the selected EasyWRT-managed `ew_*` interfaces on that AP; it never deletes unselected or unrelated interfaces and leaves radio settings alone. The target logical network must already exist on the AP. Applying or restoring a config runs `wifi reload` and restores the previous config automatically if it fails. Saved backups stay in root-only controller storage; rollback only accepts a config whose digest matches a backup the AP generated itself. Removing a definition or group does not change APs and leaves existing AP interfaces in place; use rollback to restore an earlier config. Definition IDs are never reused. Wi-Fi passwords are never returned to the browser or shown in previews.

## DNS activity

**Settings → DNS Activity** enables EasyWRT's local, network-wide counters. No Lookout install, snapshot, cloud classification or external domain lookup is used. Collection is off by default. Choose an already configured source:

- **AdGuard Home**: consumes the existing OpenWrt RAM query log at `/tmp/lib/adguardhome/data/querylog.json`. AdGuard must already log to this file. Batching can delay updates; the UI reports the last write. The first read is capped at the last 4 MiB. Reset skips already-written entries. Disabling or clearing EasyWRT does not change AdGuard's log.
- **dnsmasq**: reads new A, AAAA and HTTPS queries for private/local clients from the system log. Enable query logging separately in DHCP and DNS if appropriate. That setting exposes addresses and names to system log readers and any configured remote log server. EasyWRT never enables it automatically.

**Top Apps** groups service domains. **Top Websites** uses registrable domains under Public Suffix List rules. Both exclude recognized ads and shared infrastructure. **Top Domains** includes individual queried hosts. These are DNS requests, not proof of visits, time spent or bytes. Background services can dominate. DNS caches and clients bypassing the router's resolver can hide activity. Unrecognized domains still appear by name. Protocol accounting stays separate.

Open DNS Activity for up to 50 entries per ranking. Counters and source offsets live in private RAM by default. Counters reset after 24 hours, on source changes or manually. After reboot AdGuard may replay its current file. New names beyond 2,000 distinct hosts are dropped and flagged.

Grant `easywrt-activity` read access only to users trusted with aggregate domain names. Reserve write access to `easywrt-activity` and `easywrt-aps` for administrators.

- [DNS protection](adguard.md): AdGuard Home can use a router-managed account. Confirmed changes take effect directly.
- [Wi-Fi Optimization](profiles.md): set up band steering, check roaming across access points and review Channel AI recommendations.
- [Notifications](notifications.md): send selected router events to a webhook.
- [Log Storage](storage.md): keep hourly copies on flash or USB, or set up [Cloudflare](../cloudflare/README.md) with explicit consent. Upload totals only or include domain names.
- [Latency and DNS](latency.md): how router probes affect counts.
- [Device recognition](identity.md) and [updates](device-updates.md).

For catalog changes and coverage checks, see the [catalog notes](../catalog/README.md) and [test guide](testing.md).
