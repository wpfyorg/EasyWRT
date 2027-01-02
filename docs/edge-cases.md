# Edge cases

These are the situations that broke EasyWRT, nearly broke it, or are common enough on OpenWrt that a change has to survive them. The short checklist is in the [measure-twice skill](../.agents/skills/measure-twice/SKILL.md#edge-cases). This page has the details: what happens, what we do about it, and how to check.

You don't need to test all of it for every change. Pick the groups your change touches. Don't add code for a case a home user can't reach.

"Seen" means it happened in this project, with the pull request or issue where there is one. "Known gap" means today's code doesn't handle it; those are collected [at the end](#known-gaps).

## Traffic and counters

### Flow offloading hides or multiplies traffic

- **What happens:** with hardware offloading, the switch forwards packets without the CPU. On a MediaTek router, a 50 MB download moved the kernel's WAN counter by 0.6 MB and the switch port's counter by 57 MB. Connection tracking went wrong the other way: nlbwmon added about 7,500 MB for one device. The kernel bug is [openwrt/openwrt#26107](https://github.com/openwrt/openwrt/issues/26107).
- **Where it shows:** live graph, Live Rate, Total Traffic, Top Devices, Data Usage, and every history made from them.
- **Check:** download a known amount with offloading off, software and hardware. Compare the page with `/sys/class/net/<wan>/statistics/rx_bytes` and `ethtool -S <port>`.
- **Also:** Parental Controls can't be switched on while offloading is on ([#174](https://github.com/wpfyorg/EasyWRT/issues/174)). The page has to say that.

### Counters that restart or change source

- **What happens:** counters start at zero after a reboot or when an interface is created again. Switching from one counter to another gives a jump that looks like a huge download.
- **Check:** restart the router, reconnect the WAN, and toggle offloading while the graph is open. No spike, no negative value.

### A failed read shown as live data

- **Seen:** Top Devices kept old speeds on screen as if they were current after a failed read (#165).
- **Check:** stop the helper service while the page is open. The value should go away or be marked as old.

## WAN and network layout

### The WAN isn't always a port called `wan`

- **What happens:** it can be a VLAN, PPPoE on top of a VLAN, a Wi-Fi client, a modem, or several links with failover. DS-Lite and CGNAT have no public IPv4 address. IPv6 may come from prefix delegation.
- **Seen:** the throughput backup skipped `pppoe-wan` (#157).
- **Today:** DHCP, static, PPPoE, VLAN and IPv6 can be edited. DS-Lite and MAP are shown with a link to LuCI.
- **Check:** find the WAN from the default route, never from its name.

### Access points and mesh nodes

- **What happens:** a dumb access point has no WAN. Its gateway is the main router, reached through the LAN.
- **Seen:** access points listed as clients, and multi-hop mesh links missing.
- **Check:** open the Dashboard on a router without a `wan` interface. Nothing crashes, and every feature that needs a WAN explains itself.

### Changing the address you're connected through

- **What happens:** you change the LAN address, VLAN or Wi-Fi, and the browser loses the router. Without a confirmation the change must undo itself. LuCI's own undo timer lives in memory, so it's gone if the router restarts in those 90 seconds.
- **Today:** LAN, repeater, VLAN and Wi-Fi WAN changes follow the new address, and a copy on flash restores the old settings after a restart (#160).
- **Check:** apply a wrong address on a spare router and wait. Then do it again and pull the power during the wait.

### Cutting off yourself

- **Seen:** a parent could block their own phone (#172). Checks for the last admin ignored that Dropbear had root login off, and a damaged SSH key counted as a working one (#99).
- **Check:** try to block or remove the device, account and key you're using right now. Also try the router itself and an enrolled access point.

## DNS, blocking and firewall

### AdGuard Home behind dnsmasq

- **What happens:** every query then comes from the router, so AdGuard Home can't tell devices apart. Per-device site and app blocks do nothing and give no error.
- **Check:** look at who answers on port 53. Test a block from a real client device, not from the router.

### Blocks that only exist on the page

- **Seen:** an unknown service ID blocked nothing. The page could say "Blocked" after the firewall update had failed. A person with site blocks only has no firewall rule, so "Not working" was wrong too (#172).
- **Check:** after saving, open the blocked site from the device over IPv4 and IPv6. Then make the update fail and read what the page says.

### Settings made by hand or by other apps

- **What happens:** people have their own nftables rules, WireGuard, SQM, AdGuard Home clients and LuCI edits.
- **Today:** we write single fields, and keep options we don't know.
- **Check:** add a custom option and a rule by hand, save on our page, and compare the config files.

## Saving settings

### Someone else's unsaved changes

- **What happens:** LuCI collects changes from all pages and applies them together. Apply on one page can switch on a half-finished change from another page.
- **Today:** the Wi-Fi switch refuses to run while other changes are waiting. The general editors don't (known gap).
- **Check:** choose Save for Later on one page, then apply on another.

### Two tabs, a double click, a late answer

- **Seen:** the older tab overwrote the Speed Test schedule. Two SSH saves at once could undo an accepted one (#99).
- **Check:** open the page twice, save in the first tab, then in the second. Click twice. Make the first answer arrive after the second.

### Anonymous UCI sections

- **What happens:** `@rule[3]` is a different rule after someone deletes `@rule[1]`.
- **Check:** use the section's name from `uci.sections()`, never its position. The automatic names (`cfg186e2a`) can change too when sections are added, deleted or moved, so load the config again and look the section up before you write to it later.

## Flash, RAM, power and time

### Full or worn flash

- **What happens:** a write to a full `/overlay` can fail late, and `uci commit` reports that only if you check it.
- **Today:** the installer and add-on installs check free space first. Logs, history and tables have size limits.
- **Check:** check the result of every commit. Don't write every few seconds.

### Little RAM

- **Seen:** the kernel killed AdGuard Home when memory ran out.
- **Check:** watch `free` while the page is open and during an install. `/tmp` is RAM too, so files left there use memory.

### Power loss and restart

- **What happens:** power can fail during any write. Write to a temporary file, then rename. That prevents half a file, but the new data can still be lost until it's synced to flash.
- **Seen:** after a restart without a USB drive, the router had only new events, and the next upload replaced the fuller cloud copy (#167).
- **Check:** restart in the middle of the action, then look at the data on both sides. A USB drive can also be missing or appear late.

### A wrong clock

- **What happens:** many routers have no clock battery. Time is wrong until NTP works, which breaks TLS, graphs and schedules.
- **Seen:** Clear history missed newer events after the clock had changed (#148).
- **Check:** set the clock back, then forward. Test a schedule that passes midnight.

### Two changes within one second

- **Seen:** file times only have whole seconds here, so the Add-ons page kept an old version on screen (#171). It first looked like a flaky test.
- **Check:** don't decide "nothing changed" from the file time alone.

### Failsafe and initramfs

- **What happens:** nothing you save survives a restart.
- **Today:** the installer refuses to run there.

## Installing and upgrading

### Old data in a new version

- **Seen:** a switched-off control was never upgraded, so its page stayed locked. A paused rule was shown as "Off". Editing an upgraded rule dropped its limit to one network (#172).
- **Check:** upgrade from the version people run now, with a feature on, off, paused and half saved. Restart, go back to the old version, then forward again.

### OpenWrt upgrades

- **What happens:** `sysupgrade` keeps settings but not added packages. The config can then name a theme that is gone. LuCI falls back to another installed theme.
- **Today:** the README says to remove EasyWRT first, and removal restores the previous theme.
- **Check:** classic LuCI must stay usable with and without EasyWRT.

### APK, OPKG and no internet

- **What happens:** OpenWrt 25.12 uses `apk`, older releases use `opkg`. The package feed can be down.
- **Today:** both package types are built, and the installer compares checksums.
- **Check:** install with the feed blocked. The base panel must work, and the page names what is missing.

### Missing commands and modules

- **Seen:** OpenWrt 25.12 images have no `timeout`, which would have broken every SSH save (#99). BusyBox `tar` handles `-C` differently from GNU `tar`.
- **Check:** run `command -v` on a release image. Hide or explain a feature when its package or ubus object is missing.

### Missing hardware

- **What happens:** no Wi-Fi, no 6 GHz, no temperature sensor, no LEDs, or an older switch without DSA.
- **Check:** detect the feature, never the model name. Show nothing or a short note, not an error.

### Old files in the browser

- **What happens:** the version in our file links changes when a package is installed. If you copy files by hand, the browser keeps the old ones.
- **Check:** use a fresh browser session after a manual copy. There's no need to ship `.gz` files: `uhttpd` doesn't look for them.

## Speed and page loading

### One slow call blocks everything

- **What happens:** `rpcd` handles one call at a time, and LuCI puts calls made together into one request. `uhttpd` runs 3 scripts at once by default, each for up to 60 seconds.
- **Seen:** hung traffic helpers held all 3 slots and pages took 10 to 60 seconds. With the fix they opened in under a second (#166).
- **Check:** make the helper hang, then open another page. Send slow calls with `nobatch`, and don't start a poll while the last one runs. Putting more calls in one batch makes this worse.

### Hidden tabs

- **Today:** most pages stop asking when the tab is hidden. That and less polling took the visible Dashboard from 83 to 51 calls a minute (#153).
- **Check:** use `data.poll`, hide the tab, and count requests in the browser's network panel.

### Session ends while a page is open

- **What happens:** LuCI shows its login message and stops polling. An open page that keeps asking also keeps the session alive.
- **Check:** delete the session on the router and wait for the next poll. There should be one message, not a row of errors.

## Accounts and private data

### Missing permissions

- **What happens:** a call without an ACL entry is refused, and the page may just stay empty.
- **Check:** open the page with a read-only account and with a limited role. Buttons are off, and the backend refuses the call as well. If permissions can't be read, lock the action.

### Secrets through a side door

- **Seen:** a read-only account could read Wi-Fi passwords in a status answer, and could write files as root through an option of `logread` (#92). Passwords in JSON or in quotes got past the log filter.
- **Check:** look for a known test password in every answer, log and export. Raw `network` config contains WireGuard keys.

### Cloud copies

- **Seen:** Clear and restore each worked alone, but a restore after Clear never could. A late failed upload could also undo a waiting Clear (#167).
- **Check:** do the whole sequence: save, clear, go offline, restart, restore. Repeat it with a changed passphrase.

## Devices

### Who is online

- **What happens:** a DHCP lease can outlive the visit, and a device with a static address has no lease.
- **Today:** leases only give names. Wi-Fi stations, the bridge table and traffic decide who is online.
- **Check:** use a device with a static address, and one that left without saying goodbye. Phones also change their MAC address.

## Known gaps

Read from the code, not yet reproduced on a router. Fix one when a change touches it, or open an issue if it hits you. Check that it still exists first.

| Gap | Where | Smallest fix |
| --- | --- | --- |
| Apply in a general editor also applies changes waiting from other pages | `cortex/set.js`, `editor()` | Use the check the Wi-Fi switch has |
| The second tab can overwrite a field the first one just saved | `cortex/set.js`, `editor()` | Read again before saving, as Speed Test does |
| A failed config save for device names goes unnoticed | `cortex-clientid.uc`, calls to `c.commit` | Check the result, as one of the calls does |
| Three polls don't stop when the tab is hidden | Access Points, DNS Activity, latency | Use `data.poll` |
| Changing the LAN's IPv6 address isn't followed by the page | `set/networks.js`, `pending.js` | Accept IPv6 addresses |
| An older swconfig switch gets a general "LAN is not on a bridge" message | `cortex/vlanui.js` | Say so and link to LuCI |
| An access point without a gateway is shown as "Offline" | `view/cortex/dashboard.js` | Say that it has no WAN |

Not tested so far: pulling the power for real during a save, routers with 64 or 128 MB RAM, and every OpenWrt release from 22.03 on.

## Add a case

Found a new kind of bug? Add it here in the same pull request: what happens, what we do today, how to check. Add one line to the skill if everyone should think of it.
