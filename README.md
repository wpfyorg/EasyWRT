# <img src="overlay/www/luci-static/easywrt/logo.svg" width="36" height="36" align="absmiddle" alt=""> EasyWRT

EasyWRT is a web interface for OpenWrt. It runs inside LuCI, so you keep your login, permissions and installed apps.

If your connection slows down, check the live graph on the dashboard. Open **Client Devices** and sort by **Download** to see which device is using the bandwidth. **Topology** shows whether it’s on Wi-Fi or plugged into a LAN port.

[Install or upgrade](#install-or-upgrade) · [Download APK or IPK](https://github.com/wpfyorg/EasyWRT/releases/tag/v1.1.0-r19) · [Changelog](CHANGELOG.md) · [Recovery](#help-and-recovery)

![EasyWRT dashboard with live download and upload rates, router health, access points, apps and blocked DNS queries](docs/screens/dashboard.png)

## Try the demo

[Open the read-only demo](https://easywrt-demo.bricksgenius.com/) to explore a sample network, inspect settings, or simulate a speed test. No router or login is needed. The speed test doesn’t measure your connection.

To run it locally:

```sh
python3 demo/build.py
node demo/check.cjs
python3 -m http.server 8080 --bind 127.0.0.1 --directory dist/demo
```

Open [localhost:8080](http://localhost:8080). To publish the demo, serve `dist/demo/` as a static site.

## Screenshots

[View all 41 screenshots by feature](docs/screens/README.md)

These are sample networks. The screenshots don’t show real device names or IP addresses. Click an image to open it full size.

| [![Network map showing wired and wireless connections](docs/screens/topology.png)](docs/screens/topology.png) | [![Client list showing connection type, traffic and usage](docs/screens/clients.png)](docs/screens/clients.png) |
| --- | --- |
| **Topology** shows the LAN ports and radios your devices use. You can also [add another OpenWrt access point](docs/features.md#access-points). | **Client Devices** lets you filter by network, access point or vendor. [How device identification works](docs/identity.md) |
| [![Multi-WAN priorities and Ethernet link speeds](docs/screens/internet.png)](docs/screens/internet.png) | [![AdGuard Home protection, DNS totals and filtering controls](docs/screens/protection.png)](docs/screens/protection.png) |
| **Internet** shows the default WAN. A lower route priority number wins for matching routes in the same table. That alone won’t detect an ISP outage. | **[AdGuard Home](docs/adguard.md)** shows which rule blocked a domain. You can allow it or pause filtering for a saved client. |
| [![Apps ranked by DNS query count](docs/screens/activity.png)](docs/screens/activity.png) | [![DNS history storage choices and JSON export](docs/screens/storage.png)](docs/screens/storage.png) |
| **[DNS Activity](docs/features.md#dns-activity)** counts DNS requests. An app can make hundreds of requests in the background without you opening it. | **[Log Storage](docs/storage.md)** keeps counts in memory by default. You can save an hourly copy to internal storage or USB. |

DNS collection is off by default. If you turn it on, EasyWRT reads an existing AdGuard Home or dnsmasq log. You don’t need a cloud account. [Cloudflare uploads](cloudflare/README.md) are optional and send totals only unless you choose to include domain names. Local JSON exports include domain names.

## Will it work on my router?

**1.1.0-r19 is a testing release.** Your router needs to be running OpenWrt already. The installer adds a LuCI package. It won’t flash firmware. After r19 is installed, EasyWRT can update its own web interface from **Settings → Management → Updates**; see [EasyWRT updates](docs/updates.md).

The installer checks for writable storage and [the LuCI packages it needs](docs/installation.md#requirements-and-upgrades). It supports APK and OPKG. Wi-Fi and switch features depend on your hardware.

## Install or upgrade

Back up your settings, set a root password and keep a wired SSH connection open. If the web interface stops loading, you’ll need SSH to [switch back to Bootstrap](#help-and-recovery).

Check free space with `df -h /overlay /tmp`. The core package takes about 2.7 MB unpacked. Apply or revert pending LuCI changes before you start.

The packages are unsigned. The [installer](https://github.com/wpfyorg/EasyWRT/blob/v1.1.0-r19/install.sh) checks the download against the SHA-256 it ships with, so make sure you trust the script before running it as root.

Run this over SSH for a fresh install or an upgrade:

```sh
wget -O /tmp/easywrt-install.sh https://raw.githubusercontent.com/wpfyorg/EasyWRT/v1.1.0-r19/install.sh && sh /tmp/easywrt-install.sh
```

Sign out, hard-refresh the router page and sign back in. You should see the EasyWRT dashboard. Your other apps are under **Settings → Advanced (LuCI)**.

If you get `Persistent storage required. Do not install in recovery mode.`, boot into your installed copy of OpenWrt first. If the router can’t reach GitHub, [install the package offline](docs/installation.md#offline-installation-and-recovery).

### The dashboard loads, but the graphs are empty

Live traffic and historical graphs use different data. For history, check **Settings → Management → EasyWRT feature dependencies**. You’ll need collectd recording the right interface and a few samples before the graph fills in.

On a router with limited flash or RAM, install only [the packages you need](docs/features.md#missing-readings-or-controls). To install all the optional monitoring packages instead, run this before the next reboot clears `/tmp`:

```sh
EASYWRT_FULL=1 sh /tmp/easywrt-install.sh
```

Some packages start services, including local traffic accounting. If a package isn’t available in your OpenWrt feeds, the core stays installed.

## Help and recovery

If you can’t open LuCI, run these commands over SSH to switch back to Bootstrap:

```sh
uci set luci.main.mediaurlbase='/luci-static/bootstrap' && uci commit luci
rm -f /tmp/luci-indexcache.*.json
/etc/init.d/rpcd reload
```

[Remove EasyWRT](docs/installation.md#offline-installation-and-recovery) before upgrading firmware. A settings backup doesn’t include installed packages.

If something breaks, [file a router report](https://github.com/wpfyorg/EasyWRT/issues/new?template=router-test.yml). Include the router model, OpenWrt build, EasyWRT version and the exact error. Remove addresses, names and credentials first.

## Contributing and licensing

[How to contribute](CONTRIBUTING.md) · [Build and test](docs/testing.md) · [Original code: GPL-2.0-only](LICENSE.md) · [Third-party notices](THIRD-PARTY.txt)

Device recognition and icons are based on [lookout by Rohit Meshram](https://github.com/TheRohit/lookout), with [Arnab’s changes in PR #76](https://github.com/TheRohit/lookout/pull/76) adapted for EasyWRT.
