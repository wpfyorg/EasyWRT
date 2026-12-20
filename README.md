# EasyWRT

EasyWRT is a web interface for OpenWrt. See which devices are using your connection, check Wi-Fi signal and manage your router from the same LuCI login you already use.

[Install or upgrade](#install-or-upgrade) · [Download APK or IPK](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r15) · [What changed](CHANGELOG.md) · [Recovery](#help-and-recovery)

![EasyWRT dashboard with live download and upload rates, router health, access points, apps and blocked DNS queries](docs/screens/dashboard.png)

The screenshots use sample data. IP addresses and real device names are hidden. Select any image to see it full size.

## Around the router

| [![Network map showing wired and wireless connections](docs/screens/topology.png)](docs/screens/topology.png) | [![Client list showing connection type, traffic and usage](docs/screens/clients.png)](docs/screens/clients.png) |
| --- | --- |
| **Topology** — Follow a connection from the router to a LAN port or Wi-Fi radio. [Add an OpenWrt access point](docs/features.md#access-points) to see its clients and ports. | **Client Devices** — Filter by network, access point or vendor. Sort by download rate to see who’s using the connection right now. |
| [![Multi-WAN priorities and Ethernet link speeds](docs/screens/internet.png)](docs/screens/internet.png) | [![AdGuard Home protection, DNS totals and filtering controls](docs/screens/protection.png)](docs/screens/protection.png) |
| **Internet** — Check the default WAN, compare route priorities and open the routing rules. Priority alone won’t detect an ISP outage. | **[AdGuard Home](docs/adguard.md)** — Find out which rule blocked a domain, change a block list or pause filtering for a saved client. |
| [![Apps ranked by DNS query count](docs/screens/activity.png)](docs/screens/activity.png) | [![DNS history storage choices and JSON export](docs/screens/storage.png)](docs/screens/storage.png) |
| **[DNS Activity](docs/features.md#dns-activity)** — Compare apps, websites and domains by DNS requests. Background apps make requests too, so these counts don’t tell you how often someone visited a site. | **[Log Storage](docs/storage.md)** — Keep counts in memory, save an hourly copy on the router or a USB drive, or send totals to your own Cloudflare account. |

## Install or upgrade

**1.1.0-r15 is a testing release.** It installs a LuCI package, not firmware. It needs a writable OpenWrt installation with modern ucode LuCI and either APK or OPKG. Don’t install over Cortex or from recovery mode.

Back up your settings, set a root password and finish any pending changes. Keep a wired SSH connection available. Check `df -h /overlay /tmp` for space. The core files take about 2.7 MB unpacked.

Review the [installer](install.sh), then run this over SSH as root:

```sh
wget -O /tmp/easywrt-install.sh https://raw.githubusercontent.com/wpfyorg/EasyWRT/v1.1.0-r15/install.sh && sh /tmp/easywrt-install.sh
```

The installer chooses the package, checks its SHA-256 and sets up Bootstrap as a fallback. The packages are unsigned. A checksum catches a bad download but can’t protect you if the installer itself has been tampered with.

Sign out, hard-refresh your usual router address and sign back in. Your installed LuCI apps are under **Settings → Advanced (LuCI)**.

### Optional monitoring

For a smaller install, start with the core package. **Settings → Management → EasyWRT feature dependencies** lists what’s missing for each feature. Historical charts need a few samples before they show data.

To request all optional monitoring packages, run this while the installer is still in `/tmp`:

```sh
EASYWRT_FULL=1 sh /tmp/easywrt-install.sh
```

Extra packages use more storage and memory. Some start services such as local traffic accounting. If a package is unavailable, the core stays installed. See [feature setup and troubleshooting](docs/features.md).

## Privacy

DNS activity starts off. If you enable it, EasyWRT reads an existing AdGuard Home or dnsmasq log. Counts stay in memory by default. You don’t need a cloud account.

[Cloudflare history](cloudflare/README.md) is optional. New connections send totals only unless you choose to include domain names. Local JSON exports contain domain names. Keep them private.

## Help and recovery

- [Install offline, upgrade or uninstall](docs/installation.md)
- [How EasyWRT identifies devices](docs/identity.md) · [Check for updates](docs/device-updates.md)
- [Build and test](docs/testing.md) · [Report a router issue](https://github.com/wpfyorg/EasyWRT/issues/new?template=router-test.yml)

If LuCI stops loading, switch back to Bootstrap over SSH:

```sh
uci set luci.main.mediaurlbase='/luci-static/bootstrap' && uci commit luci
rm -f /tmp/luci-indexcache.*.json
/etc/init.d/rpcd reload
```

Remove EasyWRT before upgrading firmware. A settings backup doesn’t include installed packages.

## Credits

EasyWRT ports the [Cortex](https://github.com/dtechterminal/luci-cortex) interface and portable services to OpenWrt. Local device recognition and marks are based on [Lookout by Rohit Meshram, PR #76](https://github.com/TheRohit/lookout/pull/76). EasyWRT uses its own DNS catalog and collector. It doesn’t require Lookout.

[Third-party notices](THIRD-PARTY.txt) · EasyWRT is not affiliated with Nokia, Jio or OpenWrt.
